/**
 * Ending live holds for a block or a suspension (released in SUAS-specs 0.18.0, R22.12 (b) and
 * R22.14 (b); DISPATCH.md §14.7).
 *
 * Each hold ends as a System RELEASE through the state machine, as the approval timeout does: the
 * holder, approval and widening go, the thread closes and the request returns to the board. A live
 * hold is one in `ACCEPTED` or `IN_PROGRESS`, the two sources of RELEASE since 0.17.0 (R22.10); a
 * request at `FULFILLED` or later keeps its state, and the block still shuts chat between the two.
 * The requester gets the ordinary release notice after the commit, which says nothing of why.
 */

import type { Pool } from 'pg';
import type { Queryable } from '../db/transaction.js';
import { notifyRequester, REQUEST_RELEASED_REASON } from '../coordination/request-notices.js';
import { executeServiceRequestCommandInTx } from '../coordination/requests.js';
import { HOLD_ENDED_BY_BLOCK_REASON } from './block-sql.js';

/** Stored as the request's status_reason; R22.14 sets no text, and neither person sees it. */
export const HOLD_ENDED_BY_SUSPENSION_REASON = 'Ended by an operator';

export interface ReleasedHold {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  readonly requesterUserId: string;
  readonly helperUserId: string;
  readonly acceptedAt: Date;
}

/** The statuses a System RELEASE can end (DISPATCH.md §4, §14.7). */
const LIVE_HOLD_STATUSES = ['ACCEPTED', 'IN_PROGRESS'] as const;

interface HoldRow {
  service_request_id: string;
  status: (typeof LIVE_HOLD_STATUSES)[number];
  accepted_by_user_id: string;
  accepted_at: Date;
  veteran_user_id: string;
}

/** Release every live hold matching `condition` (`$3` onwards are `params`). */
async function releaseWhere(
  tx: Queryable,
  tenantId: string,
  condition: string,
  params: readonly string[],
  actor: { readonly actorId: string; readonly reason: string },
): Promise<ReleasedHold[]> {
  const holds = await tx.query<HoldRow>(
    `SELECT r.service_request_id, r.status, r.accepted_by_user_id, r.accepted_at,
            c.veteran_user_id
       FROM service_requests r
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE r.tenant_id = $1 AND r.status::text = ANY($2::text[])
        AND r.accepted_by_user_id IS NOT NULL
        AND ${condition}
      ORDER BY r.service_request_id
      FOR UPDATE OF r`,
    [tenantId, LIVE_HOLD_STATUSES, ...params],
  );
  const released: ReleasedHold[] = [];
  for (const hold of holds.rows) {
    await executeServiceRequestCommandInTx(tx, {
      tenantId,
      serviceRequestId: hold.service_request_id,
      command: 'RELEASE',
      actorId: actor.actorId,
      actorType: 'SYSTEM',
      expectedStatus: hold.status,
      reason: actor.reason,
    });
    released.push({
      tenantId,
      serviceRequestId: hold.service_request_id,
      requesterUserId: hold.veteran_user_id,
      helperUserId: hold.accepted_by_user_id,
      acceptedAt: hold.accepted_at,
    });
  }
  return released;
}

/** End the live holds between two people, whichever of them is the requester. */
export function releaseHoldsBetweenInTx(
  tx: Queryable,
  tenantId: string,
  pair: readonly [string, string],
  actorId: string,
): Promise<ReleasedHold[]> {
  return releaseWhere(
    tx,
    tenantId,
    `((r.accepted_by_user_id = $3::uuid AND c.veteran_user_id = $4::uuid)
      OR (r.accepted_by_user_id = $4::uuid AND c.veteran_user_id = $3::uuid))`,
    pair,
    { actorId, reason: HOLD_ENDED_BY_BLOCK_REASON },
  );
}

/** End every live hold one person has as the helper (R22.14 (b), `moderation-suspend`). */
export function releaseHoldsOfInTx(
  tx: Queryable,
  tenantId: string,
  helperUserId: string,
  actorId: string,
): Promise<ReleasedHold[]> {
  return releaseWhere(tx, tenantId, `r.accepted_by_user_id = $3::uuid`, [helperUserId], {
    actorId,
    reason: HOLD_ENDED_BY_SUSPENSION_REASON,
  });
}

/**
 * After the commit: the ordinary release notice to each requester, except `skipUserId` (the
 * requester who blocked their own helper already knows). A failed notice never undoes the
 * release; the count of failures is returned for the caller to log.
 */
export async function notifyReleasedRequesters(
  pool: Pool,
  released: readonly ReleasedHold[],
  skipUserId?: string,
): Promise<number> {
  let failed = 0;
  for (const hold of released) {
    if (hold.requesterUserId === skipUserId) continue;
    try {
      await notifyRequester(pool, {
        tenantId: hold.tenantId,
        requesterUserId: hold.requesterUserId,
        serviceRequestId: hold.serviceRequestId,
        reason: REQUEST_RELEASED_REASON,
        // One per accept, as the approval timeout keys its notice.
        dedupeKey: `request-released:${hold.serviceRequestId}:hold-ended:${hold.acceptedAt.toISOString()}`,
      });
    } catch {
      failed += 1;
    }
  }
  return failed;
}
