/**
 * In-app notices about a request's lifecycle (DISPATCH.md §14.6, §14.7, released in 0.9.0): the
 * request expired, or the helper released it. R19.3 (D-069, released in 0.12.0) adds three: to
 * the requester when someone offers to help, and to that helper when the requester declines them or
 * leaves the offer unanswered until it is released. Round 22 F3 adds the outcome check's three: to
 * the helper on a No or a thank-you, and to the requester once when a done request waits 24 hours.
 *
 * The notice goes only to the requester, so it discloses nothing outside SUAS: the basis
 * is the system's internal processing, as for the other in-app notices. The text lives in
 * the client; the row carries the reason and the request it concerns, never free text.
 */

import type { Pool } from 'pg';
import { ChannelPreferenceDisabledError, enqueueNotification } from '../notifications/index.js';

export const REQUEST_EXPIRED_REASON = 'service_request_expired';
export const REQUEST_RELEASED_REASON = 'service_request_released';
export const HELPER_OFFERED_REASON = 'service_request_helper_offered';
export const HELPER_DECLINED_REASON = 'service_request_helper_declined';
/** The requester did not answer the helper's offer in time, so it was released (R19.3). */
export const HELPER_APPROVAL_EXPIRED_REASON = 'service_request_helper_approval_expired';
/** The requester said they did not get the help yet, so the request is back with the helper. */
export const OUTCOME_DISPUTED_REASON = 'service_request_disputed';
/** The requester left a thank-you; the text stays on the answer, never in the notice. */
export const OUTCOME_THANKED_REASON = 'service_request_thanked';
/** The request has waited 24 hours as FULFILLED with no answer (one per fulfil). */
export const OUTCOME_PENDING_REASON = 'service_request_outcome_pending';
/**
 * The approval timeout's System actor. Blocks and suspensions release as the System too (R22.12,
 * R22.14), so the repair below tells a helper their offer expired only for this actor's releases.
 */
export const HELPER_APPROVAL_TIMEOUT_ACTOR_ID = 'helper-approval-timeout-job';
/** In-app notices render client-side, so no EMAIL catalog entry backs this version. */
export const REQUEST_NOTICE_TEMPLATE_VERSION = 'request-lifecycle@1';

export interface RequestNoticeInput {
  readonly tenantId: string;
  readonly requesterUserId: string;
  readonly serviceRequestId: string;
  readonly reason:
    | typeof REQUEST_EXPIRED_REASON
    | typeof REQUEST_RELEASED_REASON
    | typeof HELPER_OFFERED_REASON
    | typeof OUTCOME_PENDING_REASON;
  /** One logical notice, so a replay or a retry never sends it twice. */
  readonly dedupeKey: string;
}

/**
 * Write one IN_APP notice; it is delivered as it is created. A requester who turned in-app
 * notices off is respected and is not an error; any other failure is thrown for the caller
 * to log, and `repairMissedRequestNotices` writes the expiry and release ones on a later pass.
 */
export function notifyRequester(pool: Pool, input: RequestNoticeInput): Promise<void> {
  return writeRequestNotice(
    pool,
    input.requesterUserId,
    input,
    'Tell the requester what happened to their own request',
  );
}

type HelperNoticeReason =
  | typeof HELPER_DECLINED_REASON
  | typeof HELPER_APPROVAL_EXPIRED_REASON
  | typeof OUTCOME_DISPUTED_REASON
  | typeof OUTCOME_THANKED_REASON;

const HELPER_NOTICE_PURPOSES: Record<HelperNoticeReason, string> = {
  [HELPER_DECLINED_REASON]: 'Tell the helper the requester declined their offer',
  [HELPER_APPROVAL_EXPIRED_REASON]: 'Tell the helper their offer was not approved in time',
  [OUTCOME_DISPUTED_REASON]: 'Tell the helper the requester did not get the help yet',
  [OUTCOME_THANKED_REASON]: 'Tell the helper the requester left a thank-you',
};

/**
 * Tells the helper what happened on a request they held: declined, unapproved in time, a No in
 * the outcome check, or a thank-you. Ids and the reason only.
 */
export function notifyHelper(
  pool: Pool,
  input: Omit<RequestNoticeInput, 'reason'> & {
    readonly helperUserId: string;
    readonly reason: HelperNoticeReason;
  },
): Promise<void> {
  return writeRequestNotice(pool, input.helperUserId, input, HELPER_NOTICE_PURPOSES[input.reason]);
}

async function writeRequestNotice(
  pool: Pool,
  recipientUserId: string,
  input: {
    readonly tenantId: string;
    readonly requesterUserId: string;
    readonly serviceRequestId: string;
    readonly reason: string;
    readonly dedupeKey: string;
  },
  purpose: string,
): Promise<void> {
  try {
    await enqueueNotification(pool, {
      tenantId: input.tenantId,
      recipientUserId,
      reason: input.reason,
      channel: 'IN_APP',
      templateVersion: REQUEST_NOTICE_TEMPLATE_VERSION,
      dedupeKey: input.dedupeKey,
      subjectType: 'ServiceRequest',
      subjectId: input.serviceRequestId,
      disclosure: {
        tenantId: input.tenantId,
        veteranUserId: input.requesterUserId,
        permission: 'can_view',
        scope: 'current_requests',
        granteeType: 'SYSTEM',
        granteeId: 'notifications',
        purpose,
        systemBasis: 'SYSTEM_INTERNAL_PROCESSING',
      },
    });
  } catch (error: unknown) {
    if (!(error instanceof ChannelPreferenceDisabledError)) throw error;
  }
}

/** How long after a release the route's own notice may still be in flight. */
const RELEASE_NOTICE_GRACE_MINUTES = 5;
/** Older transitions are not repaired: the sweep runs every pass, so a day is ample. */
const REPAIR_LOOKBACK_HOURS = 24;
const REPAIR_BATCH_SIZE = 100;

/** A recipient who turned IN_APP off gets no notice, so the repair does not retry them. */
const inAppNotDisabled = (userColumn: string) => `NOT EXISTS (
  SELECT 1 FROM notification_preferences p
   WHERE p.tenant_id = c.tenant_id AND p.user_id = ${userColumn}
     AND p.channel = 'IN_APP' AND NOT p.enabled)`;

interface MissedNoticeRow {
  tenant_id: string;
  service_request_id: string;
  veteran_user_id: string;
  /** Set for a released helper's notice; the requester's notices leave it null. */
  helper_user_id: string | null;
  reason: string;
  dedupe_key: string;
}

/**
 * Queue the expiry and release notices whose post-commit write failed (DISPATCH.md §14.6,
 * §14.7: the requester is told; a failure is lag, not loss). Expiry notices share the
 * expiry job's dedupe key. A release notice counts as sent when one exists for that
 * request within the grace window after the event was recorded (both database clock); a
 * repaired one is keyed by the release event. A declined or timed-out helper's notice is
 * repaired the same way (R19.3), to that helper only.
 * `now` is an injectable clock, as in the expiry job.
 */
export async function repairMissedRequestNotices(
  pool: Pool,
  options: { readonly now?: Date } = {},
): Promise<{ repaired: number; failed: number }> {
  const now = (options.now ?? new Date()).toISOString();
  const missed = await pool.query<MissedNoticeRow>(
    `SELECT r.tenant_id, r.service_request_id, c.veteran_user_id, NULL::uuid AS helper_user_id,
            $6::text AS reason, 'request-expired:' || r.service_request_id AS dedupe_key
       FROM service_requests r
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE r.status = 'EXPIRED'
        AND r.terminal_at > $5::timestamptz - make_interval(hours => $1)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.tenant_id = r.tenant_id
             AND n.dedupe_key = 'request-expired:' || r.service_request_id)
        AND ${inAppNotDisabled('c.veteran_user_id')}
     UNION ALL
     SELECT e.tenant_id, e.aggregate_id, c.veteran_user_id, NULL, $4,
            'request-released:' || e.aggregate_id || ':event:' || e.event_id
       FROM domain_events e
       JOIN service_requests r ON r.tenant_id = e.tenant_id AND r.service_request_id = e.aggregate_id
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE e.event_type = 'SERVICE_REQUEST_RELEASED'
        -- Only a helper's own release: not a requester's decline nor an approval timeout (R19.3).
        AND e.actor_type = 'USER'
        AND e.recorded_at > $5::timestamptz - make_interval(hours => $1)
        AND e.recorded_at <= $5::timestamptz - make_interval(mins => $2)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.tenant_id = e.tenant_id
             AND n.subject_type = 'ServiceRequest' AND n.subject_id = e.aggregate_id
             AND n.reason = $4
             AND (n.dedupe_key = 'request-released:' || e.aggregate_id || ':event:' || e.event_id
                  OR n.created_at BETWEEN e.recorded_at
                                      AND e.recorded_at + make_interval(mins => $2)))
        AND ${inAppNotDisabled('c.veteran_user_id')}
     UNION ALL
     -- The helper of a requester's decline (VETERAN) or an approval timeout (SYSTEM, $9; a block's
     -- or a suspension's System release tells the helper nothing). The release closed their
     -- thread in its own transaction, so released_at = recorded_at names them; any later notice
     -- of that reason counts as sent.
     SELECT e.tenant_id, e.aggregate_id, c.veteran_user_id, t.accepted_by_user_id, k.reason,
            k.reason || ':' || e.aggregate_id || ':event:' || e.event_id
       FROM domain_events e
       CROSS JOIN LATERAL (
         SELECT CASE WHEN e.actor_type = 'SYSTEM' THEN $7 ELSE $8 END AS reason) k
       JOIN chat_threads t ON t.tenant_id = e.tenant_id AND t.service_request_id = e.aggregate_id
                          AND t.released_at = e.recorded_at
       JOIN service_requests r ON r.tenant_id = e.tenant_id AND r.service_request_id = e.aggregate_id
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE e.event_type = 'SERVICE_REQUEST_RELEASED'
        AND (e.actor_type = 'VETERAN' OR (e.actor_type = 'SYSTEM' AND e.actor_id = $9))
        AND e.recorded_at > $5::timestamptz - make_interval(hours => $1)
        AND e.recorded_at <= $5::timestamptz - make_interval(mins => $2)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.tenant_id = e.tenant_id
             AND n.subject_type = 'ServiceRequest' AND n.subject_id = e.aggregate_id
             AND n.recipient_user_id = t.accepted_by_user_id AND n.reason = k.reason
             AND n.created_at >= e.recorded_at)
        AND ${inAppNotDisabled('t.accepted_by_user_id')}
     LIMIT $3`,
    [
      REPAIR_LOOKBACK_HOURS,
      RELEASE_NOTICE_GRACE_MINUTES,
      REPAIR_BATCH_SIZE,
      REQUEST_RELEASED_REASON,
      now,
      REQUEST_EXPIRED_REASON,
      HELPER_APPROVAL_EXPIRED_REASON,
      HELPER_DECLINED_REASON,
      HELPER_APPROVAL_TIMEOUT_ACTOR_ID,
    ],
  );

  let repaired = 0;
  let failed = 0;
  for (const row of missed.rows) {
    const notice = {
      tenantId: row.tenant_id,
      requesterUserId: row.veteran_user_id,
      serviceRequestId: row.service_request_id,
      dedupeKey: row.dedupe_key,
    };
    try {
      await (row.helper_user_id === null
        ? notifyRequester(pool, { ...notice, reason: row.reason as RequestNoticeInput['reason'] })
        : notifyHelper(pool, {
            ...notice,
            helperUserId: row.helper_user_id,
            reason: row.reason as
              typeof HELPER_DECLINED_REASON | typeof HELPER_APPROVAL_EXPIRED_REASON,
          }));
      repaired += 1;
    } catch {
      // One bad row must not block the rest; it is picked up again next pass.
      failed += 1;
    }
  }
  return { repaired, failed };
}
