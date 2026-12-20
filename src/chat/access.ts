/**
 * Who may read or write a Service Request's chat.
 *
 * Plan citations: V1_PROJECT_PLAN.md §2.1 "Peer flow" (chat is only between the
 * requester and the person who accepted), §4.3 F7; SUAS-specs API.md §4 (no
 * existence leakage).
 *
 * A thread is created when a request is accepted (migration 0013), so "no thread"
 * means "not accepted yet". Only the requester is told chat is unavailable; anyone
 * else gets the same 404 as a request that does not exist. A release or a cancel (R19.1,
 * proposal) closes the thread: the requester can still read it, the helper loses it, and
 * the next accept opens a new live thread, which is the one a request resolves to.
 * A caller may name one thread of the request to read (R8.11): a closed thread opens only
 * for the requester, and any thread that is not this request's, or not theirs, is a 404.
 * The live thread stays shut to both sides until the requester approves the helper (R19.3).
 * A block between the two people (R22.12 (b)) shuts every thread of theirs to both. Without a
 * named thread, a blocked thread is passed over as if it did not exist, so the requester gets the
 * same answer as a request nobody accepted and anyone else a 404; a named blocked thread is a 404.
 */

import { ResourceNotVisibleError } from '../authz/index.js';
import { requestHeldInCurrentCycle } from '../coordination/cases.js';
import { HelperNotApprovedError } from '../coordination/requests.js';
import type { Queryable } from '../db/index.js';
import { blockSql } from '../moderation/block-sql.js';

/** The request has not been accepted, so there is nobody to chat with yet. */
export class ChatUnavailableError extends Error {
  readonly code = 'CHAT_UNAVAILABLE';
  readonly httpStatus = 409;

  constructor() {
    super('Chat opens once someone accepts this request.');
    this.name = 'ChatUnavailableError';
  }
}

/** The thread was closed by a release, so nobody can post to it. */
export class ChatClosedError extends Error {
  readonly code = 'CHAT_CLOSED';
  readonly httpStatus = 409;

  constructor() {
    super('This chat is closed. A new chat opens if someone accepts the request again.');
    this.name = 'ChatClosedError';
  }
}

export interface ChatAccess {
  readonly chatThreadId: string;
  readonly serviceRequestId: string;
  /** The other participant: the one who should receive a push of the caller's message. */
  readonly counterpartUserId: string;
  /**
   * Whether the counterpart is the requester (who can always read the thread) or the
   * person who accepted it (who reads only while holding the current cycle, DISPATCH §14.10).
   */
  readonly counterpartRole: 'REQUESTER' | 'HOLDER';
  /** A release ended this thread (R8.5): it is read-only. */
  readonly released?: boolean;
}

interface ThreadRow {
  chat_thread_id: string;
  requester_user_id: string;
  accepted_by_user_id: string;
  released_at: Date | null;
  helper_approved: boolean;
  blocked: boolean;
}

/**
 * R19.3 / D-069 (owner's answer 3b): no chat, read or send, until the requester approves the
 * helper. Same 409 status as before an accept, with the approval code the START refusal uses.
 */
function chatAwaitingApproval(): HelperNotApprovedError {
  return new HelperNotApprovedError(
    'Chat opens once the person who asked for help approves the helper.',
  );
}

export async function resolveChatAccess(
  db: Queryable,
  caller: { readonly tenantId: string; readonly userId: string },
  serviceRequestId: string,
  chatThreadId?: string,
): Promise<ChatAccess> {
  const thread = await db.query<ThreadRow>(
    `SELECT t.chat_thread_id, t.requester_user_id, t.accepted_by_user_id, t.released_at,
            r.helper_approved_at IS NOT NULL AS helper_approved,
            ${blockSql('t.requester_user_id', 't.accepted_by_user_id')} AS blocked
       FROM chat_threads t
       JOIN service_requests r
         ON r.tenant_id = t.tenant_id AND r.service_request_id = t.service_request_id
      WHERE t.tenant_id = $1 AND t.service_request_id = $2
        AND ($3::uuid IS NULL OR t.chat_thread_id = $3::uuid)
        AND ($3::uuid IS NOT NULL
             OR NOT ${blockSql('t.requester_user_id', 't.accepted_by_user_id')})
      ORDER BY (t.released_at IS NULL) DESC, t.created_at DESC
      LIMIT 1`,
    [caller.tenantId, serviceRequestId, chatThreadId ?? null],
  );
  const row = thread.rows[0];
  if (row === undefined && chatThreadId !== undefined) throw new ResourceNotVisibleError();
  if (row !== undefined) {
    // R22.12 (b): only a thread named by id can be blocked here; it is shut to both.
    if (row.blocked) throw new ResourceNotVisibleError();
    // A live thread's holder is the request's holder, so its approval is this thread's.
    const awaitingApproval = row.released_at === null && !row.helper_approved;
    if (row.requester_user_id === caller.userId) {
      if (awaitingApproval) throw chatAwaitingApproval();
      return access(row, serviceRequestId, row.accepted_by_user_id, 'HOLDER');
    }
    if (row.accepted_by_user_id === caller.userId && row.released_at === null) {
      const stands = await requestHeldInCurrentCycle(
        db,
        caller.tenantId,
        serviceRequestId,
        caller.userId,
        { excludeCancelled: true },
      );
      if (!stands) throw new ResourceNotVisibleError();
      if (awaitingApproval) throw chatAwaitingApproval();
      return access(row, serviceRequestId, row.requester_user_id, 'REQUESTER');
    }
    throw new ResourceNotVisibleError();
  }

  const requester = await db.query<{ veteran_user_id: string }>(
    `SELECT c.veteran_user_id
       FROM service_requests r
       JOIN support_cases c ON c.case_id = r.case_id AND c.tenant_id = r.tenant_id
      WHERE r.tenant_id = $1 AND r.service_request_id = $2`,
    [caller.tenantId, serviceRequestId],
  );
  if (requester.rows[0]?.veteran_user_id === caller.userId) throw new ChatUnavailableError();
  throw new ResourceNotVisibleError();
}

function access(
  row: ThreadRow,
  serviceRequestId: string,
  counterpartUserId: string,
  counterpartRole: ChatAccess['counterpartRole'],
): ChatAccess {
  return {
    chatThreadId: row.chat_thread_id,
    serviceRequestId,
    counterpartUserId,
    counterpartRole,
    released: row.released_at !== null,
  };
}
