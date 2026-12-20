/**
 * Deletes one account: the scrub steps the retired STAGING retention sweep used (PRIVACY.md §10),
 * shared by the user's own delete command and the fixture retirement (R21.4, R21.5, SUAS-specs
 * 0.14.0). Audit and Domain Events are kept, with IDs only.
 */

import { revokeAllUserSessions } from '../auth/index.js';
import type { Queryable } from '../db/transaction.js';
import { appendAuditEvent } from '../events/index.js';
import { softDeleteUser } from '../identity/users.js';
import type { JsonObject } from '../jobs/index.js';
import { DELETION_REQUEST_AUDIT_EVENT_TYPE } from './deletion-drill.js';

/** Who asked for the deletion; becomes the `DELETION_REQUEST` Audit Event. Never an address. */
export interface AccountDeletionRecord {
  readonly actorType: 'USER' | 'SYSTEM';
  readonly actorId: string;
  readonly payload: JsonObject;
  readonly correlationId?: string;
}

/** A user's own deletion needs a session from a sign-in this recent (R21.10, SUAS-specs 0.14.0). */
const ACCOUNT_DELETION_RECENT_AUTH_SECONDS = 600;

/** The session is older than the recent sign-in window; signing in again allows the deletion. */
export class ReauthenticationRequiredError extends Error {
  readonly code = 'REAUTHENTICATION_REQUIRED';
  readonly httpStatus = 403;

  constructor() {
    // Generic on purpose: naming the window would let a stolen session's age be probed.
    super('Sign in again to delete this account.');
    this.name = 'ReauthenticationRequiredError';
  }
}

/**
 * A stolen session alone must not delete the account (R21.10 (d)). The age is read on the database
 * clock that wrote `issued_at` (`createSession`), so instances agree; unknown or future is refused.
 */
export async function assertRecentSignInForDeletion(
  db: Queryable,
  session: { readonly issuedAt: Date | null },
): Promise<void> {
  const result = await db.query<{ now: Date }>('SELECT now() AS now');
  const now = result.rows[0]?.now;
  const ageMs =
    now === undefined || session.issuedAt === null
      ? Number.NaN
      : now.getTime() - session.issuedAt.getTime();
  // NaN fails both comparisons, so an unknown age is refused too.
  if (!(ageMs >= 0 && ageMs <= ACCOUNT_DELETION_RECENT_AUTH_SECONDS * 1000)) {
    throw new ReauthenticationRequiredError();
  }
}

/** Hours a VA try or licence submission counts toward its per-user limit (R9.1 D3, L8.3). */
const VERIFICATION_LIMIT_WINDOW_HOURS = 24;

/** A deletion that would reset a per-user verification limit; Retry-After says when to retry. */
export class AccountDeletionBlockedError extends Error {
  readonly code = 'ACCOUNT_DELETION_BLOCKED';
  readonly httpStatus = 409;

  constructor(readonly retryAfterSeconds: number) {
    const hours = Math.max(1, Math.ceil(retryAfterSeconds / 3600));
    super(
      'This account had an ID check in the last 24 hours, so it cannot be deleted yet. ' +
        `Try again in about ${hours} hour${hours === 1 ? '' : 's'}.`,
    );
    this.name = 'AccountDeletionBlockedError';
  }
}

/**
 * Security review (R21.4 build): VA tries and licence submissions are limited per user id, so a
 * delete and a new sign-up would reset them. Refuse while any of them is inside its window.
 */
async function assertAccountDeletionAllowed(
  db: Queryable,
  { tenantId, userId }: { readonly tenantId: string; readonly userId: string },
): Promise<void> {
  const result = await db.query<{ retry: number | null }>(
    `SELECT ceil(extract(epoch FROM max(created_at) + make_interval(hours => $3) - now()))::int
              AS retry
       FROM (SELECT created_at FROM veteran_verifications
              WHERE tenant_id = $1 AND user_id = $2 AND method = 'VA_VETERAN_STATUS'
                AND idempotency_key IS NOT NULL
             UNION ALL
             SELECT created_at FROM veteran_licence_reviews
              WHERE tenant_id = $1 AND user_id = $2) AS tries
      WHERE created_at > now() - make_interval(hours => $3)`,
    [tenantId, userId, VERIFICATION_LIMIT_WINDOW_HOURS],
  );
  const retry = result.rows[0]?.retry;
  if (retry !== null && retry !== undefined) {
    throw new AccountDeletionBlockedError(Math.max(1, retry));
  }
}

/**
 * Scrub one live account inside `tx`. False when it was already deleted, so a repeat writes
 * nothing; the row lock makes concurrent deletions run once. A USER request may throw 409.
 */
export async function deleteAccount(
  tx: Queryable,
  { tenantId, userId }: { readonly tenantId: string; readonly userId: string },
  record: AccountDeletionRecord,
): Promise<boolean> {
  const locked = await tx.query<{ email: string | null; phone: string | null }>(
    `SELECT email, phone FROM users
      WHERE tenant_id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [tenantId, userId],
  );
  const contact = locked.rows[0];
  if (contact === undefined) return false;
  // Checked under the row lock: a VA try or licence submission being written now holds a key
  // share on this row, so it has committed, and is counted, before this check runs.
  if (record.actorType === 'USER') await assertAccountDeletionAllowed(tx, { tenantId, userId });

  await appendAuditEvent(tx, {
    eventType: DELETION_REQUEST_AUDIT_EVENT_TYPE,
    action: 'RECORD',
    targetType: 'user',
    targetId: userId,
    aggregateType: 'User',
    aggregateId: userId,
    tenantId,
    actorType: record.actorType,
    actorId: record.actorId,
    payload: record.payload,
    ...(record.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
  });
  await softDeleteUser(tx, tenantId, userId);
  await revokeAllUserSessions(tx, userId, 'USER_REVOKED');
  await tx.query(
    `UPDATE users SET email = NULL, phone = NULL, display_name = NULL, updated_at = now()
      WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, userId],
  );

  // Security review (R21.4 build): rows linked to another account stay theirs, such as another
  // Veteran's invitation to this address; unowned challenges and sends for the address go too.
  // Every branch stays in this tenant (review of #369).
  await tx.query(
    `DELETE FROM auth_challenges
      WHERE tenant_id = $1
        AND (user_id = $2 OR (user_id IS NULL AND (lower(destination) = lower($3)
                                                   OR destination = $4)))`,
    [tenantId, userId, contact.email, contact.phone],
  );
  await tx.query(
    `UPDATE notifications SET destination = NULL, updated_at = now()
      WHERE tenant_id = $1 AND destination IS NOT NULL
        AND (recipient_user_id = $2 OR (recipient_user_id IS NULL
                                        AND (lower(destination) = lower($3) OR destination = $4)))`,
    [tenantId, userId, contact.email, contact.phone],
  );
  await tx.query(`DELETE FROM helper_preferences WHERE tenant_id = $1 AND user_id = $2`, [
    tenantId,
    userId,
  ]);
  // Round 22 F3: the requester's thank-you text goes; the answer stays in the request's history.
  await tx.query(
    `UPDATE request_outcomes SET thanks = NULL
      WHERE tenant_id = $1 AND answered_by = $2 AND thanks IS NOT NULL`,
    [tenantId, userId],
  );
  // The CHECK needs an invite channel, so the address becomes a per-row placeholder. The label is
  // free text that may hold a name, so it becomes a fixed placeholder (NOT NULL; R21.15 (g)).
  await tx.query(
    `UPDATE trusted_contacts
        SET invite_email = 'removed-' || trusted_contact_id || '@scrubbed.invalid',
            invite_phone = NULL, relationship_label = 'removed', status = 'REMOVED',
            ended_at = COALESCE(ended_at, now()), updated_at = now()
      WHERE tenant_id = $1 AND (veteran_user_id = $2 OR contact_user_id = $2)`,
    [tenantId, userId],
  );
  // R22.12 (g): every block involving the person goes.
  await tx.query(
    `DELETE FROM user_blocks
      WHERE tenant_id = $1 AND (blocker_user_id = $2 OR blocked_user_id = $2)`,
    [tenantId, userId],
  );
  // R22.13 (i), open owner question 3: the person's own reports lose the note, the message copy
  // and the reporter id; a report about them keeps its text, because it is about safety.
  await tx.query(
    `UPDATE user_reports SET note = NULL, message_copy = NULL, reporter_user_id = NULL
      WHERE tenant_id = $1 AND reporter_user_id = $2`,
    [tenantId, userId],
  );
  return true;
}
