/**
 * Approval timeout: an accept the requester leaves unapproved for 24 hours is released, as if
 * they declined (R19.3 / D-069, owner's answer 3d; released in SUAS-specs 0.12.0).
 *
 * The release runs through the state machine as a System RELEASE: the holder, approval and
 * widening go, the chat thread closes and the request returns to the open list. The audit names
 * the System, not the Veteran, who did nothing; the helper gets an in-app notice after the
 * commit. Each request is released in its own transaction that re-checks it is still due under
 * the row lock, so an approval, decline or release in between wins and a rerun does nothing.
 */

import type { Pool } from 'pg';
import { withTransaction } from '../db/transaction.js';
import {
  HELPER_APPROVAL_EXPIRED_REASON,
  HELPER_APPROVAL_TIMEOUT_ACTOR_ID,
  notifyHelper,
} from './request-notices.js';
import { executeServiceRequestCommandInTx } from './requests.js';

/** How long the requester has to approve the person who accepted (owner's answer 3d). */
export const HELPER_APPROVAL_TIMEOUT_HOURS = 24;
const DEFAULT_BATCH_SIZE = 200;
/** Stored as the request's status_reason; fixed so no free text is kept. */
const TIMEOUT_REASON = 'Not approved within 24 hours';

/** `$1` is the cutoff: the clock minus the timeout. */
const DUE_CONDITIONS = `
  r.status = 'ACCEPTED'
  AND r.accepted_by_user_id IS NOT NULL
  AND r.helper_approved_at IS NULL
  AND r.accepted_at <= $1::timestamptz`;

export interface TimedOutApproval {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  readonly helperUserId: string;
  readonly requesterUserId: string;
  readonly acceptedAt: Date;
}

export interface ReleaseUnapprovedHelpersResult {
  readonly released: readonly TimedOutApproval[];
  /** Released requests whose helper notice failed; the sweep does not retry them. */
  readonly noticeFailures: number;
}

interface CandidateRow {
  service_request_id: string;
  tenant_id: string;
}

/** Release one request if it is still due. Returns undefined when it no longer is. */
async function releaseOne(
  pool: Pool,
  candidate: CandidateRow,
  cutoff: Date,
): Promise<TimedOutApproval | undefined> {
  return withTransaction(pool, async (tx) => {
    const due = await tx.query<{
      accepted_by_user_id: string;
      accepted_at: Date;
      veteran_user_id: string;
    }>(
      `SELECT r.accepted_by_user_id, r.accepted_at, c.veteran_user_id
         FROM service_requests r
         JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
        WHERE r.tenant_id = $2 AND r.service_request_id = $3 AND ${DUE_CONDITIONS}
        FOR UPDATE OF r`,
      [cutoff.toISOString(), candidate.tenant_id, candidate.service_request_id],
    );
    const row = due.rows[0];
    if (row === undefined) return undefined;

    await executeServiceRequestCommandInTx(tx, {
      tenantId: candidate.tenant_id,
      serviceRequestId: candidate.service_request_id,
      command: 'RELEASE',
      actorId: HELPER_APPROVAL_TIMEOUT_ACTOR_ID,
      actorType: 'SYSTEM',
      expectedStatus: 'ACCEPTED',
      reason: TIMEOUT_REASON,
    });
    return {
      tenantId: candidate.tenant_id,
      serviceRequestId: candidate.service_request_id,
      helperUserId: row.accepted_by_user_id,
      requesterUserId: row.veteran_user_id,
      acceptedAt: row.accepted_at,
    };
  });
}

/**
 * Release every accept left unapproved past the timeout, then tell each helper. Safe to run on
 * any schedule and from several workers at once. `now` is an injectable clock.
 */
export async function releaseUnapprovedHelpers(
  pool: Pool,
  options: { readonly now?: Date; readonly batchSize?: number } = {},
): Promise<ReleaseUnapprovedHelpersResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const cutoff = new Date(now.getTime() - HELPER_APPROVAL_TIMEOUT_HOURS * 3_600_000);

  const released: TimedOutApproval[] = [];
  let noticeFailures = 0;
  for (;;) {
    const candidates = await pool.query<CandidateRow>(
      `SELECT r.service_request_id, r.tenant_id
         FROM service_requests r
        WHERE ${DUE_CONDITIONS}
        ORDER BY r.accepted_at, r.service_request_id
        LIMIT $2`,
      [cutoff.toISOString(), batchSize],
    );

    let releasedInBatch = 0;
    for (const candidate of candidates.rows) {
      const result = await releaseOne(pool, candidate, cutoff);
      if (result === undefined) continue;
      released.push(result);
      releasedInBatch += 1;
      try {
        await notifyHelper(pool, {
          tenantId: result.tenantId,
          helperUserId: result.helperUserId,
          requesterUserId: result.requesterUserId,
          serviceRequestId: result.serviceRequestId,
          reason: HELPER_APPROVAL_EXPIRED_REASON,
          // One per accept: the same helper may accept again and time out again.
          dedupeKey: `helper-approval-expired:${result.serviceRequestId}:${result.acceptedAt.toISOString()}`,
        });
      } catch {
        noticeFailures += 1;
      }
    }
    // A short batch is the last one; a full batch that released nothing changed under us.
    if (candidates.rows.length < batchSize || releasedInBatch === 0) break;
  }

  return { released, noticeFailures };
}
