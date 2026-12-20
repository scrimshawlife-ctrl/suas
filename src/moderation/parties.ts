/**
 * Who may block or report whom (R22.12 (a), R22.13 (a)): only the other party of a request
 * both people shared, the requester and anyone recorded as having accepted it in any cycle. Each
 * accept opens a chat thread, so the threads are the record of past holders; the request's holder
 * column covers a hold from before threads existed. A deleted account is nobody's party.
 */

import type { Queryable } from '../db/transaction.js';

/** The pair (`$2`, `$3`) were requester and accepter of one request, either way round. */
const SHARED_REQUEST_SQL = `
  EXISTS (SELECT 1 FROM chat_threads t
           WHERE t.tenant_id = $1
             AND ((t.requester_user_id = $2::uuid AND t.accepted_by_user_id = $3::uuid)
               OR (t.requester_user_id = $3::uuid AND t.accepted_by_user_id = $2::uuid)))
  OR EXISTS (SELECT 1 FROM service_requests r
               JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
              WHERE r.tenant_id = $1
                AND ((c.veteran_user_id = $2::uuid AND r.accepted_by_user_id = $3::uuid)
                  OR (c.veteran_user_id = $3::uuid AND r.accepted_by_user_id = $2::uuid)))`;

/** True when `otherId` is a live account that shared a request with `callerId`. */
export async function sharesRequest(
  db: Queryable,
  tenantId: string,
  callerId: string,
  otherId: string,
): Promise<boolean> {
  if (callerId === otherId) return false;
  const result = await db.query<{ shared: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM users
                     WHERE tenant_id = $1 AND user_id = $3::uuid AND deleted_at IS NULL)
            AND (${SHARED_REQUEST_SQL}) AS shared`,
    [tenantId, callerId, otherId],
  );
  return result.rows[0]?.shared === true;
}

/**
 * The caller's other party on one request: the requester for an accepter (current or past), and
 * for the requester the current holder, else the most recent past one. Undefined when the caller
 * is neither, or nobody has accepted yet.
 */
export async function resolveOtherParty(
  db: Queryable,
  tenantId: string,
  callerId: string,
  serviceRequestId: string,
): Promise<string | undefined> {
  const result = await db.query<{
    requester: string;
    holder: string | null;
    last_accepter: string | null;
    caller_accepted: boolean;
  }>(
    `SELECT c.veteran_user_id AS requester, r.accepted_by_user_id AS holder,
            (SELECT t.accepted_by_user_id FROM chat_threads t
              WHERE t.tenant_id = r.tenant_id AND t.service_request_id = r.service_request_id
              ORDER BY t.created_at DESC LIMIT 1) AS last_accepter,
            EXISTS (SELECT 1 FROM chat_threads t
                     WHERE t.tenant_id = r.tenant_id
                       AND t.service_request_id = r.service_request_id
                       AND t.accepted_by_user_id = $3::uuid) AS caller_accepted
       FROM service_requests r
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE r.tenant_id = $1 AND r.service_request_id = $2`,
    [tenantId, serviceRequestId, callerId],
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  let other: string | null;
  if (row.requester === callerId) other = row.holder ?? row.last_accepter;
  else if (row.holder === callerId || row.caller_accepted) other = row.requester;
  else return undefined;
  if (other === null) return undefined;
  return (await sharesRequest(db, tenantId, callerId, other)) ? other : undefined;
}

export interface CitedMessage {
  /** The other participant of the message's thread: the person reported, and its sender. */
  readonly otherUserId: string;
  readonly body: string;
}

/**
 * One chat message the caller may cite in a report on `serviceRequestId`: it must be in a thread
 * of that request that the caller was a participant of, and sent by the other participant, the
 * person reported. Undefined otherwise, so the caller's own message, a message of another
 * request's thread, or of a thread the caller was not in, reads as not found.
 */
export async function findCitedMessage(
  db: Queryable,
  tenantId: string,
  callerId: string,
  serviceRequestId: string,
  chatMessageId: string,
): Promise<CitedMessage | undefined> {
  const result = await db.query<{ other_user_id: string; body: string }>(
    `SELECT CASE WHEN t.requester_user_id = $3::uuid
                 THEN t.accepted_by_user_id ELSE t.requester_user_id END AS other_user_id,
            m.body
       FROM chat_messages m
       JOIN chat_threads t ON t.tenant_id = m.tenant_id AND t.chat_thread_id = m.chat_thread_id
       JOIN users o ON o.tenant_id = t.tenant_id AND o.deleted_at IS NULL
                   AND o.user_id = CASE WHEN t.requester_user_id = $3::uuid
                                        THEN t.accepted_by_user_id ELSE t.requester_user_id END
      WHERE m.tenant_id = $1 AND t.service_request_id = $2 AND m.chat_message_id = $4
        AND $3::uuid IN (t.requester_user_id, t.accepted_by_user_id)
        AND m.sender_user_id = o.user_id`,
    [tenantId, serviceRequestId, callerId, chatMessageId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : { otherUserId: row.other_user_id, body: row.body };
}
