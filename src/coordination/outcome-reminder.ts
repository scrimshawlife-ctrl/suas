/**
 * Outcome reminder (Round 22 F3): a request left FULFILLED for 24 hours with no answer gets one
 * in-app notice to its requester, once per fulfil. The fulfil time is the request's latest
 * SERVICE_FULFILLED Domain Event, which every FULFILL appends, so a FULFILL again after a No
 * starts its own 24 hours. Never a command: an unanswered request stays FULFILLED (FULFILLMENT.md
 * §6). Safe to run on any schedule and from several workers: the dedupe key names the fulfil.
 */

import type { Pool } from 'pg';
import { notifyRequester, OUTCOME_PENDING_REASON } from './request-notices.js';

/** How long a done request waits for the requester's answer before the reminder. */
export const OUTCOME_REMINDER_HOURS = 24;
const DEFAULT_BATCH_SIZE = 200;

export interface OutcomeReminder {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  readonly requesterUserId: string;
}

export interface RemindPendingOutcomesResult {
  readonly reminded: readonly OutcomeReminder[];
  /** Reminders whose write failed; the next pass picks them up again. */
  readonly noticeFailures: number;
}

interface DueRow {
  tenant_id: string;
  service_request_id: string;
  veteran_user_id: string;
  fulfil_event_id: string;
}

/** One reminder per fulfil: the request and the SERVICE_FULFILLED event that started the wait. */
const dedupeKey = (serviceRequestId: string, fulfilEventId: string) =>
  `${OUTCOME_PENDING_REASON}:${serviceRequestId}:${fulfilEventId}`;

/**
 * Due: FULFILLED, the latest fulfil at or before the cutoff, no reminder for that fulfil yet, and
 * a live requester who has not turned in-app notices off (they would never get a row, so the
 * sweep would retry them every pass). `$1` is the cutoff, `$2` the reason, `$3` the batch size.
 */
const DUE_SQL = `
  SELECT r.tenant_id, r.service_request_id, c.veteran_user_id, f.event_id AS fulfil_event_id
    FROM service_requests r
    JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
    JOIN users u ON u.tenant_id = c.tenant_id AND u.user_id = c.veteran_user_id
                AND u.deleted_at IS NULL
   CROSS JOIN LATERAL (
     SELECT e.event_id, e.occurred_at
       FROM domain_events e
      WHERE e.tenant_id = r.tenant_id AND e.aggregate_type = 'ServiceRequest'
        AND e.aggregate_id = r.service_request_id AND e.event_type = 'SERVICE_FULFILLED'
      ORDER BY e.occurred_at DESC, e.event_id DESC
      LIMIT 1) f
   WHERE r.status = 'FULFILLED'
     AND f.occurred_at <= $1::timestamptz
     AND NOT EXISTS (
       SELECT 1 FROM notifications n
        WHERE n.tenant_id = r.tenant_id
          AND n.dedupe_key = $2 || ':' || r.service_request_id || ':' || f.event_id)
     AND NOT EXISTS (
       SELECT 1 FROM notification_preferences p
        WHERE p.tenant_id = c.tenant_id AND p.user_id = c.veteran_user_id
          AND p.channel = 'IN_APP' AND NOT p.enabled)
   ORDER BY f.occurred_at, r.service_request_id
   LIMIT $3`;

/** Send every due reminder. `now` is an injectable clock, as in the other sweeps. */
export async function remindPendingOutcomes(
  pool: Pool,
  options: { readonly now?: Date; readonly batchSize?: number } = {},
): Promise<RemindPendingOutcomesResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const cutoff = new Date(now.getTime() - OUTCOME_REMINDER_HOURS * 3_600_000);

  const reminded: OutcomeReminder[] = [];
  let noticeFailures = 0;
  for (;;) {
    const due = await pool.query<DueRow>(DUE_SQL, [
      cutoff.toISOString(),
      OUTCOME_PENDING_REASON,
      batchSize,
    ]);
    let sentInBatch = 0;
    for (const row of due.rows) {
      try {
        await notifyRequester(pool, {
          tenantId: row.tenant_id,
          requesterUserId: row.veteran_user_id,
          serviceRequestId: row.service_request_id,
          reason: OUTCOME_PENDING_REASON,
          dedupeKey: dedupeKey(row.service_request_id, row.fulfil_event_id),
        });
        reminded.push({
          tenantId: row.tenant_id,
          serviceRequestId: row.service_request_id,
          requesterUserId: row.veteran_user_id,
        });
        sentInBatch += 1;
      } catch {
        noticeFailures += 1;
      }
    }
    // A short batch is the last one; a full batch that sent nothing would only repeat itself.
    if (due.rows.length < batchSize || sentInBatch === 0) break;
  }
  return { reminded, noticeFailures };
}
