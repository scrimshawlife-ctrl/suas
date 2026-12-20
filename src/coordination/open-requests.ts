/**
 * Open-request list for people who can accept.
 *
 * Spec citations:
 * - V1_PROJECT_PLAN.md §2.1 "Peer flow", "County", "Widening": a person sees open
 *   requests in their own county, plus requests from bordering counties once the
 *   widening job has opened them. An accepted request leaves everyone else's list.
 * - SUAS-specs CASES.md §9 / API.md §5 (lists are bounded and keyset-paginated).
 * - SUAS-specs PRIVACY.md §4 (minimum necessary): the open list shows category, county,
 *   status and the one-line summary, plus needed-by, a date and part of day only (R22.5,
 *   0.15.0). Timing and the meeting place wait until the person has accepted.
 * - Round 22 F2 (helper preferences): the open list orders by fit to the viewer's own
 *   preferences, then the soonest needed-by (undated last), then newest. A SQL rule, no model;
 *   it reads only the request's category and needed-by date and part. `mine` and `requested`
 *   stay newest first.
 *
 * The list is advisory. `acceptServiceRequest` repeats the same eligibility check
 * under the case row lock, so a stale list can never produce a second winner.
 */

import type { Queryable } from '../db/transaction.js';
import {
  decodeCursor,
  decodeTimeIdCursor,
  encodeCursor,
  encodeTimeIdCursor,
  isUtcTimestamp,
  isUuid,
  pageSize,
  takePage,
  timestampText,
} from '../db/cursor.js';
import type { ServiceCounty } from '../identity/counties.js';
import { blockSql } from '../moderation/block-sql.js';
import { HOLDER_MAY_READ_REQUEST } from './cases.js';
import { preferenceFitSql } from './helper-preferences.js';
import { neededByDateSchema, readableNeededByDateSql, type NeededByPart } from './needed-by.js';
import {
  TERMINAL_REQUEST_STATUSES,
  type ServiceCategory,
  type ServiceRequestStatus,
} from './request-transitions.js';

// Re-exported: the request routes read the API.md §5 bounds and cursor error from here.
export { DEFAULT_PAGE_SIZE, InvalidCursorError, MAX_PAGE_SIZE } from '../db/cursor.js';

export interface OpenRequestSummary {
  readonly serviceRequestId: string;
  readonly caseId: string;
  readonly category: ServiceCategory;
  readonly status: ServiceRequestStatus;
  /** The requester's county; null in a helper's `mine` list once the requester cancelled. */
  readonly county: ServiceCounty | null;
  /** True once the widening job has opened the request to bordering counties. */
  readonly widened: boolean;
  /** The requester's one-line summary; null if the request carries none. */
  readonly summary: string | null;
  /** The requester's display name, for the accepter's own list. */
  readonly requesterDisplayName: string | null;
  /** The needed-by pair (R22.5): both null unless readable, as the summary is. */
  readonly neededByDate: string | null;
  readonly neededByPart: NeededByPart | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** When the request reached a terminal status; null while it is live. */
  readonly closedAt: Date | null;
  /** Open list only: it fits the viewer's helper preferences. Null on the other lists. */
  readonly fitsPreferences: boolean | null;
}

export interface HelperRequestCounts {
  readonly helpingNow: number;
  readonly closedLast30Days: number;
}

export interface RequestListPage {
  readonly requests: readonly OpenRequestSummary[];
  /** Opaque keyset cursor; absent when no further page exists. */
  readonly nextCursor: string | undefined;
}

export class CountyRequiredError extends Error {
  readonly code = 'COUNTY_REQUIRED';
  readonly httpStatus = 422;

  constructor() {
    super('Choose a county before listing or accepting requests.');
    this.name = 'CountyRequiredError';
  }
}

/** The person's own county, or undefined when they have not picked one. */
export async function findUserCounty(
  db: Queryable,
  tenantId: string,
  userId: string,
): Promise<ServiceCounty | undefined> {
  const result = await db.query<{ county: ServiceCounty | null }>(
    `SELECT county FROM users WHERE tenant_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [tenantId, userId],
  );
  return result.rows[0]?.county ?? undefined;
}

/**
 * SQL conditions that make a request open to one viewer. Shared by the list and by
 * the accept guard so the two cannot disagree. Expects the aliases `r`
 * (service_requests), `c` (support_cases) and `u` (the requester's users row).
 *
 * Widening seam: today a request is visible in the requester's county. When the
 * widening job (plan F6) stamps `r.widened_at`, bordering counties see it too; no
 * change is needed here.
 */
export function openToViewerConditions(viewerIdParam: string, viewerCountyParam: string): string[] {
  return [
    ...OPEN_REQUEST_STATE_CONDITIONS,
    ...visibleToViewerConditions(viewerIdParam, viewerCountyParam),
  ];
}

/**
 * The conditions that make a request visible to one viewer by who and where they are,
 * not by what state the request is in. The accept guard runs these first, so a person
 * who could never see a request cannot tell it exists from the answer to an accept.
 */
export function visibleToViewerConditions(
  viewerIdParam: string,
  viewerCountyParam: string,
): string[] {
  return [
    // Never your own request.
    `c.veteran_user_id <> ${viewerIdParam}::uuid`,
    `u.status = 'ACTIVE' AND u.deleted_at IS NULL`,
    // R22.12 (b): a block either way hides the request and makes an accept a 404.
    `NOT ${blockSql(`${viewerIdParam}::uuid`, 'c.veteran_user_id')}`,
    `(u.county = ${viewerCountyParam}::suas_county
      OR (r.widened_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM county_adjacency adj
                       WHERE adj.county = ${viewerCountyParam}::suas_county
                         AND adj.adjacent_county = u.county)))`,
  ];
}

/**
 * The case may still take a new accepter. A case another helper already holds a request
 * of (`ASSIGNED`, `ACTIVE`, `FOLLOWUP`) stays open to others for its other requests:
 * accepting is per request. A `RESOLVED` or `CLOSED` case does not.
 */
export const OPEN_CASE_STATE_CONDITION = `c.status IN ('OPEN', 'TRIAGED', 'ASSIGNED', 'ACTIVE', 'FOLLOWUP')`;

/** The state conditions: the request is still waiting for someone to accept it. */
export const OPEN_REQUEST_STATE_CONDITIONS: readonly string[] = [
  `r.status = ANY(ARRAY['SUBMITTED','TRIAGED','MATCHING']::suas_service_request_status[])`,
  OPEN_CASE_STATE_CONDITION,
  `r.accepted_by_user_id IS NULL`,
];

export const REQUEST_REQUESTER_FROM = `
  service_requests r
  JOIN support_cases c ON c.case_id = r.case_id AND c.tenant_id = r.tenant_id
  JOIN users u ON u.user_id = c.veteran_user_id AND u.tenant_id = c.tenant_id`;

// Both keys are listed only together, and only when the pair is readable (R22.2, R22.5).
const NEEDED_BY_DATE = readableNeededByDateSql('r.details');

interface ListRow {
  service_request_id: string;
  case_id: string;
  category: ServiceCategory;
  status: ServiceRequestStatus;
  county: ServiceCounty | null;
  widened_at: Date | null;
  summary: string | null;
  requester_display_name: string | null;
  needed_by_date: string | null;
  needed_by_part: NeededByPart | null;
  created_at: Date;
  /** `created_at` at full precision, for the keyset cursor. */
  created_at_key: string;
  updated_at: Date;
  terminal_at: Date | null;
  fits_preferences: boolean | null;
  /** The readable needed-by date as `YYYY-MM-DD`, for the open-list cursor. */
  needed_on_key: string | null;
}

/** The open list's sort key: fit, readable needed-by date (null sorts last), time, id. */
interface OpenListKey {
  readonly fits: boolean;
  readonly neededOn: string | null;
  readonly at: string;
  readonly id: string;
}

function encodeOpenListCursor(key: OpenListKey): string {
  return encodeCursor([key.fits ? '1' : '0', key.neededOn ?? '', key.at, key.id]);
}

/** A (time, id) cursor from before the fit order has two parts, so it fails here as invalid. */
function decodeOpenListCursor(cursor: string): OpenListKey {
  const [fits, neededOn, at, id] = decodeCursor(cursor, [
    (part) => part === '1' || part === '0',
    (part) => part === '' || neededByDateSchema.safeParse(part).success,
    isUtcTimestamp,
    isUuid,
  ]) as [string, string, string, string];
  return { fits: fits === '1', neededOn: neededOn === '' ? null : neededOn, at, id };
}

/**
 * Rows after the cursor in `k.fits DESC, k.needed_on ASC NULLS LAST, created_at DESC, id DESC`.
 * Negated fit and the date (a missing one read as 'infinity') both ascend, so one row comparison
 * covers them; the newest-first tiebreak then compares the other way.
 */
function openListAfter(fits: string, neededOn: string, at: string, id: string): string {
  const head = `(NOT k.fits, COALESCE(k.needed_on, 'infinity'::date))`;
  const cursorHead = `(NOT ${fits}::boolean, COALESCE(${neededOn}::date, 'infinity'::date))`;
  return `(${head} > ${cursorHead}
           OR (${head} = ${cursorHead}
               AND (r.created_at, r.service_request_id) < (${at}::timestamptz, ${id}::uuid)))`;
}

export interface ListRequestsFilters {
  /**
   * `open`: requests this person could accept. `mine`: requests they accepted.
   * `requested`: requests they made themselves, in any status.
   */
  readonly ownership: 'open' | 'mine' | 'requested';
}

/**
 * One bounded page of service requests for a viewer.
 *
 * `open` needs the viewer's county; a person with none gets `CountyRequiredError`
 * instead of a silently empty list, so a client can prompt for it. It orders by fit to the
 * viewer's helper preferences, then needed-by, then newest; the other lists newest first.
 */
export async function readRequestList(
  db: Queryable,
  tenantId: string,
  viewerUserId: string,
  filters: ListRequestsFilters,
  page: { cursor?: string; limit?: number } = {},
): Promise<RequestListPage> {
  const limit = pageSize(page.limit);
  const values: unknown[] = [tenantId];
  const conditions: string[] = ['r.tenant_id = $1'];
  const open = filters.ownership === 'open';

  if (open) {
    const county = await findUserCounty(db, tenantId, viewerUserId);
    if (county === undefined) throw new CountyRequiredError();
    values.push(viewerUserId, county);
    conditions.push(...openToViewerConditions('$2', '$3'));
  } else if (filters.ownership === 'requested') {
    values.push(viewerUserId);
    conditions.push(`c.veteran_user_id = $2::uuid`);
  } else {
    values.push(viewerUserId);
    conditions.push(`r.accepted_by_user_id = $2::uuid`);
  }

  if (page.cursor !== undefined && open) {
    const key = decodeOpenListCursor(page.cursor);
    values.push(key.fits, key.neededOn, key.at, key.id);
    const n = values.length;
    conditions.push(openListAfter(`$${n - 3}`, `$${n - 2}`, `$${n - 1}`, `$${n}`));
  } else if (page.cursor !== undefined) {
    const decoded = decodeTimeIdCursor(page.cursor);
    values.push(decoded.at, decoded.id);
    conditions.push(
      `(r.created_at, r.service_request_id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
    );
  }

  // One row over the page size tells us whether another page exists.
  values.push(limit + 1);
  // A holder keeps a cancelled request's ids and status (its case wrap-up), not its text or
  // the requester's live profile: a county changed after the cancel must not reach them.
  const readable = filters.ownership === 'mine' ? HOLDER_MAY_READ_REQUEST : 'true';
  // The open list's fit and readable needed-by date, once per row for select, order and cursor.
  const openKeys = open
    ? `CROSS JOIN LATERAL (SELECT ${preferenceFitSql('$2', '$1')} AS fits,
                                  ${NEEDED_BY_DATE} AS needed_on) k`
    : '';
  const newestFirst = 'r.created_at DESC, r.service_request_id DESC';

  const result = await db.query<ListRow>(
    `SELECT r.service_request_id, r.case_id, r.category, r.status,
            CASE WHEN ${readable} THEN u.county END AS county,
            r.widened_at, CASE WHEN jsonb_typeof(r.details->'summary') = 'string' AND ${readable}
                 THEN left(r.details->>'summary', 280) END AS summary,
            CASE WHEN ${readable}
                  AND (r.helper_approved_at IS NOT NULL OR c.veteran_user_id = $2::uuid)
                 THEN u.display_name END AS requester_display_name,
            CASE WHEN ${readable} AND ${NEEDED_BY_DATE} IS NOT NULL
                 THEN r.details->>'needed_by_date' END AS needed_by_date,
            CASE WHEN ${readable} AND ${NEEDED_BY_DATE} IS NOT NULL
                 THEN r.details->>'needed_by_part' END AS needed_by_part,
            r.created_at, ${timestampText('r.created_at')} AS created_at_key,
            r.updated_at, r.terminal_at,
            ${open ? 'k.fits' : 'NULL::boolean'} AS fits_preferences,
            ${open ? `to_char(k.needed_on, 'YYYY-MM-DD')` : 'NULL'} AS needed_on_key
       FROM ${REQUEST_REQUESTER_FROM} ${openKeys}
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${open ? `k.fits DESC, k.needed_on ASC NULLS LAST, ${newestFirst}` : newestFirst}
      LIMIT $${values.length}`,
    values,
  );

  const { rows, nextCursor } = takePage(result.rows, limit, (row) =>
    open
      ? encodeOpenListCursor({
          fits: row.fits_preferences === true,
          neededOn: row.needed_on_key,
          at: row.created_at_key,
          id: row.service_request_id,
        })
      : encodeTimeIdCursor({ at: row.created_at_key, id: row.service_request_id }),
  );

  return {
    requests: rows.map((row) => ({
      serviceRequestId: row.service_request_id,
      caseId: row.case_id,
      category: row.category,
      status: row.status,
      county: row.county,
      widened: row.widened_at !== null,
      summary: row.summary,
      requesterDisplayName: row.requester_display_name,
      neededByDate: row.needed_by_date,
      neededByPart: row.needed_by_part,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.terminal_at,
      fitsPreferences: row.fits_preferences,
    })),
    nextCursor,
  };
}

/**
 * A helper's summary counts, over the same rows as the `ownership=mine` list (the requests the
 * helper is recorded as having accepted). Proposal: suas-specs #69 Round 7 (D-057), not
 * released.
 * - `helping_now`: not in a terminal status of DISPATCH.md §4 (0.7.0). That includes
 *   CONFIRMED, which waits for the helper's CLOSE, and ESCALATED, which can return.
 * - `closed_last_30_days`: reached CLOSED in a rolling 30 x 24 hours on the database clock,
 *   by `terminal_at`, inclusive. Counted in hours, not days, so no session time zone or DST
 *   change moves the window (DISPATCH.md §14.2). CANCELLED is not counted as closed, and
 *   EXPIRED and UNFULFILLABLE cannot follow an accept.
 */
export async function readHelperRequestCounts(
  db: Queryable,
  tenantId: string,
  helperUserId: string,
): Promise<HelperRequestCounts> {
  const result = await db.query<{ helping_now: string; closed_last_30_days: string }>(
    `WITH held AS (
       SELECT r.status = ANY($3::suas_service_request_status[]) AS terminal,
              r.status = 'CLOSED' AS closed,
              r.terminal_at
         FROM service_requests r
        WHERE r.tenant_id = $1 AND r.accepted_by_user_id = $2::uuid
     )
     SELECT count(*) FILTER (WHERE NOT terminal) AS helping_now,
            count(*) FILTER (
              WHERE closed AND terminal_at >= now() - interval '720 hours'
            ) AS closed_last_30_days
       FROM held`,
    [tenantId, helperUserId, [...TERMINAL_REQUEST_STATUSES]],
  );
  const row = result.rows[0];
  return {
    helpingNow: Number(row?.helping_now ?? 0),
    closedLast30Days: Number(row?.closed_last_30_days ?? 0),
  };
}
