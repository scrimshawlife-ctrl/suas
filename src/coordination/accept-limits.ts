/**
 * How many requests one helper may hold at once. Proposal R19.2 / D-068 (suas-specs Round 19,
 * not released): a helper holds at most three requests they can still move, so one account
 * cannot take every open request in a county and leave Veterans waiting on someone who never comes.
 */

import type { Queryable } from '../db/transaction.js';
import {
  SERVICE_REQUEST_TRANSITIONS,
  type ServiceRequestCommand,
  type ServiceRequestStatus,
} from './request-transitions.js';

export const MAX_ACTIVE_HELPER_ACCEPTS = 3;

/** The holder commands that move a held request on; R19.2 counts the statuses they leave from. */
const SLOT_CLEARING_COMMANDS: readonly ServiceRequestCommand[] = ['START', 'FULFILL', 'RELEASE'];

/**
 * The statuses that use a place: the helper can still clear them by START, FULFILL or RELEASE.
 * Derived from the transition table (today ACCEPTED and IN_PROGRESS), so a new edge cannot drift;
 * tests/unit/coordination-transitions.test.ts pins the derived list.
 * FULFILLED, CONFIRMED and ESCALATED wait on someone else, so they never lock a helper out.
 * The cap relies on R19.3 approval gating START and FULFILL; without it a helper frees places alone.
 */
export const HELPER_SLOT_STATUSES: readonly ServiceRequestStatus[] = [
  ...new Set(
    SERVICE_REQUEST_TRANSITIONS.filter((transition) =>
      SLOT_CLEARING_COMMANDS.includes(transition.command),
    ).map((transition) => transition.from),
  ),
];

/** The helper already holds `MAX_ACTIVE_HELPER_ACCEPTS` requests in `HELPER_SLOT_STATUSES`. */
export class HelperAcceptLimitError extends Error {
  readonly code = 'HELPER_ACCEPT_LIMIT';
  readonly httpStatus = 409;

  constructor() {
    // No number in the text: the limit is a server rule the client need not learn (review of #390).
    super(
      'You are already helping with as many requests as you can at once. Finish or release one first.',
    );
    this.name = 'HelperAcceptLimitError';
  }
}

/**
 * Requests in `HELPER_SLOT_STATUSES` this helper holds in their case's current cycle, by the same
 * test as `requestHeldInCurrentCycle` (src/coordination/cases.ts). The caller locks the helper's
 * `users` row first, so two accepts cannot both count below the limit. REOPEN never clears
 * `closed_at` (setCaseStatus, cases.ts), so a hold from before a REOPEN stays out of the count.
 */
export async function countActiveHelperSlots(
  db: Queryable,
  tenantId: string,
  helperUserId: string,
): Promise<number> {
  const result = await db.query<{ n: string }>(
    `SELECT count(*) AS n
       FROM service_requests r
       JOIN support_cases c ON c.case_id = r.case_id AND c.tenant_id = r.tenant_id
      WHERE r.tenant_id = $1 AND c.tenant_id = $1 AND r.accepted_by_user_id = $2::uuid
        AND r.status = ANY($3::suas_service_request_status[])
        AND c.status <> 'CLOSED'
        AND (c.closed_at IS NULL OR r.created_at > c.closed_at)`,
    [tenantId, helperUserId, [...HELPER_SLOT_STATUSES]],
  );
  return Number(result.rows[0]?.n ?? 0);
}
