/**
 * Passwordless authentication challenges.
 *
 * Spec citations:
 * - SUAS-specs AUTH.md §2 (magic link, email OTP, phone OTP; no veteran password
 *   or social login)
 * - SUAS-specs AUTH.md §3 (challenge contract: single-use, time-bounded, stored
 *   hashed, rate-limited, consumed atomically; two simultaneous verifies produce
 *   at most one successful consumption)
 * - SUAS-specs AUTH.md §8 (audit challenge issuance and verification outcome)
 * - SUAS-specs AUTH.md §9 (an unavailable delivery provider means an unavailable
 *   channel; do not fake success)
 * - SUAS-specs DATA_MODEL.md §2 "auth_challenges", §14 rule 3 (one challenge
 *   consumed at most once)
 */

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTransaction } from '../db/transaction.js';
import type { Queryable } from '../db/transaction.js';
import { appendAuditEvent } from '../events/index.js';
import { createUser, findUserByDestination, type User } from '../identity/users.js';
import {
  CHALLENGE_ISSUE_LIMIT,
  CHALLENGE_ISSUE_WINDOW_SECONDS,
  CHALLENGE_MAX_ATTEMPTS,
  CHALLENGE_TTL_SECONDS,
  CHALLENGE_VERIFY_LIMIT,
  CHALLENGE_VERIFY_WINDOW_SECONDS,
  SIGN_UP_DAILY_WINDOW_SECONDS,
} from './constants.js';
import { DEMO_SHARED_ACCOUNT_LIMIT } from './demo-fixed-code.js';
import {
  channelForMethod,
  ChannelUnavailableError,
  type ChallengeDeliveryPort,
  type ChallengeChannel,
  type ChallengeMethod,
} from './delivery.js';
import {
  consumeRateLimit,
  enforceRateLimit,
  RateLimitExceededError,
  rateLimitSubject,
  readRateLimit,
} from './rate-limit.js';
import {
  generateOpaqueToken,
  generateOtpCode,
  hashCredential,
  matchingCredentialIndex,
  normalizeDestination,
} from './secrets.js';
import type { FixedOtpCodeFor } from './demo-fixed-code.js';
import {
  activePublicDemoLimits,
  publicSignUpPermitted,
  stagingFixturePrincipalRefused,
  type StagingAccess,
} from './staging-access.js';

export type ChallengeStatus = 'ISSUED' | 'CONSUMED' | 'EXPIRED' | 'REVOKED';

export interface IssueChallengeInput {
  readonly tenantId: string;
  readonly destination: string;
  readonly method: ChallengeMethod;
  /**
   * Self sign-up (v1 web): an unknown email address still gets an EMAIL_OTP code, and
   * verifying it creates the user. The caller answers the same 202 either way, so the
   * response reveals nothing about who is enrolled. Ignored for other methods.
   * Refused outside LOCAL and TEST, including when the caller sets it on STAGING (D-052).
   */
  readonly allowSignUp?: boolean;
  readonly correlationId?: string;
}

/** Deliberately loose: enough to keep junk out of `users.email`; the mail provider is the real check. */
const SIGN_UP_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface IssueChallengeResult {
  /**
   * Whether a challenge was actually created and delivered.
   *
   * False when the destination is not enrolled. The caller returns the same
   * response either way so the endpoint cannot be used to enumerate which
   * addresses belong to veterans; the distinction is recorded in the Audit Event
   * rather than in the response.
   */
  readonly issued: boolean;
  readonly challengeId: string | undefined;
  readonly expiresAt: Date | undefined;
}

export class ChallengeVerificationFailedError extends Error {
  readonly code = 'CHALLENGE_INVALID';
  readonly httpStatus = 401;

  constructor() {
    // Deliberately uniform: a caller cannot tell "wrong code" from "expired",
    // "already used", or "no such challenge".
    super('The sign-in code is invalid or has expired.');
    this.name = 'ChallengeVerificationFailedError';
  }
}

export interface ChallengeServiceDeps {
  readonly pool: Pool;
  readonly sessionSecret: string | undefined;
  readonly delivery: ChallengeDeliveryPort;
  /**
   * LOCAL demo only (src/auth/demo-fixed-code.ts): returns a fixed one-time code for
   * the synthetic demo destination. Absent in every other environment class.
   */
  readonly fixedOtpCodeFor?: FixedOtpCodeFor | undefined;
  /** Present on the server. STAGING uses it to refuse a non-fixture account. */
  readonly stagingAccess?: StagingAccess | undefined;
}

/**
 * Issue and deliver a challenge.
 *
 * Order matters: channel availability and rate limits are checked before any
 * record is written, so an unavailable channel produces no challenge at all
 * rather than an undeliverable one.
 */
export async function issueChallenge(
  deps: ChallengeServiceDeps,
  input: IssueChallengeInput,
): Promise<IssueChallengeResult> {
  const destination = normalizeDestination(input.destination);
  const channel = channelForMethod(input.method);
  const fixedCode = input.method === 'EMAIL_OTP' ? deps.fixedOtpCodeFor?.(destination) : undefined;

  // AUTH.md §9: an unavailable channel is reported, never faked.
  if (!deps.delivery.availableChannels().includes(channel)) {
    throw new ChannelUnavailableError(channel);
  }

  // AUTH.md §3: rate limited by destination, in shared persistent state.
  // The shared synthetic demo account uses a higher budget so the public
  // sign-in page is not locked after three visitors.
  const issuePolicy = {
    bucket: 'auth.challenge.issue',
    limit: fixedCode === undefined ? CHALLENGE_ISSUE_LIMIT.value : DEMO_SHARED_ACCOUNT_LIMIT,
    windowSeconds: CHALLENGE_ISSUE_WINDOW_SECONDS.value,
  };
  await enforceRateLimit(
    deps.pool,
    issuePolicy,
    rateLimitSubject(deps.sessionSecret, issuePolicy.bucket, destination),
  );

  const user = await findUserByDestination(deps.pool, input.tenantId, destination);
  const signUpEligible =
    user === undefined &&
    input.allowSignUp === true &&
    publicSignUpPermitted(deps.stagingAccess) &&
    input.method === 'EMAIL_OTP' &&
    SIGN_UP_EMAIL_PATTERN.test(destination);
  const demoCap = await publicDemoCapReached(
    deps,
    input.tenantId,
    channel,
    destination,
    user === undefined,
  );
  const signUp = signUpEligible && demoCap === undefined;
  // A sign-up the environment policy refused (D-052) is answered like any unenrolled address,
  // but the audit marks it so operators can tell a refused sign-up from an unknown address.
  // The flag carries no destination.
  const signUpRefused =
    user === undefined && input.allowSignUp === true && !publicSignUpPermitted(deps.stagingAccess);
  const fixtureRefused =
    deps.stagingAccess !== undefined &&
    stagingFixturePrincipalRefused(
      deps.stagingAccess,
      user === undefined ? undefined : { tenantId: user.tenantId, userId: user.userId },
    );
  if (fixtureRefused) {
    await recordChallengeAudit(deps.pool, {
      tenantId: input.tenantId,
      action: 'AUTH_CHALLENGE_ISSUE_SKIPPED',
      outcome: 'NOT_STAGING_FIXTURE',
      method: input.method,
      actorId: user?.userId ?? 'anonymous',
      ...(signUpRefused ? { signUpRefused: true } : {}),
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
    return { issued: false, challengeId: undefined, expiresAt: undefined };
  }

  // Outside STAGING every branch does the same database work: one challenge row and one audit
  // event in a transaction, and the same hashing. They differ only in whether a code is
  // delivered. The answer (status, body, rate limit) is the same for every address; response
  // time is not yet uniform, because a deliverable address waits for the send below (AUTH.md
  // §9.4 timing parity is a known follow-up, not claimed here). A person who may not receive a
  // code gets a live row whose 256-bit secret is never sent, so it never matches but counts
  // against the verify budget like a real code (D-056 parity under R19.6, released in 0.12.0).
  // A STAGING account that is not an admitted fixture pair is not deliverable. AUTH.md §6:
  // only an ACTIVE user may act, so INVITED is answered the same way as SUSPENDED.
  const deliverable =
    !fixtureRefused &&
    demoCap === undefined &&
    (signUp || (user !== undefined && user.status === 'ACTIVE'));
  const secret =
    !deliverable || input.method === 'MAGIC_LINK'
      ? generateOpaqueToken()
      : (fixedCode ?? generateOtpCode());
  const challengeId = randomUUID();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_SECONDS.value * 1000);

  await withTransaction(deps.pool, async (tx) => {
    await tx.query(
      `INSERT INTO auth_challenges
         (auth_challenge_id, tenant_id, user_id, method, destination, secret_hash,
          max_attempts, expires_at, correlation_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        challengeId,
        input.tenantId,
        user?.userId ?? null,
        input.method,
        destination,
        hashCredential(deps.sessionSecret, secret),
        CHALLENGE_MAX_ATTEMPTS.value,
        expiresAt,
        input.correlationId ?? null,
        'ISSUED',
      ],
    );

    await appendAuditEvent(tx, {
      eventType: deliverable ? 'AUTH_CHALLENGE_ISSUED' : 'AUTH_CHALLENGE_ISSUE_SKIPPED',
      action: deliverable ? 'ISSUE_AUTH_CHALLENGE' : 'AUTH_CHALLENGE_ISSUE_SKIPPED',
      targetType: 'AuthChallenge',
      targetId: challengeId,
      aggregateType: 'User',
      // A sign-up has no user yet; the challenge id stands in as the aggregate.
      aggregateId: user?.userId ?? challengeId,
      tenantId: input.tenantId,
      actorType: 'SYSTEM',
      actorId: deliverable ? 'auth' : (user?.userId ?? 'anonymous'),
      // The destination is a contact identifier; only the method is recorded.
      payload: deliverable
        ? { method: input.method, channel, ...(signUp ? { sign_up: true } : {}) }
        : {
            method: input.method,
            outcome: fixtureRefused
              ? 'NOT_STAGING_FIXTURE'
              : demoCap !== undefined
                ? demoCap
                : user === undefined
                  ? 'NO_ENROLLED_USER'
                  : `USER_${user.status}`,
            ...(signUpRefused ? { sign_up_refused: true } : {}),
          },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
  });

  if (!deliverable) return { issued: false, challengeId: undefined, expiresAt: undefined };

  // Delivery happens after commit: a delivery failure must not leave a phantom
  // challenge, and the challenge must exist before a code can arrive.
  // A failed send (provider outage, or example.invalid is not a mailbox) must not change the
  // answer either: unknown and suspended addresses send nothing and cannot fail, so a failure
  // that surfaced would reveal an enrolled address. It is audited and the answer is unchanged.
  try {
    await deps.delivery.deliver({
      channel,
      destination,
      method: input.method,
      secret,
      expiresAt,
    });
  } catch (error: unknown) {
    const errorName = error instanceof Error ? error.name : 'unknown';
    console.error(
      JSON.stringify({
        level: 'warn',
        msg: 'challenge_delivery_not_accepted',
        error_name: errorName,
      }),
    );
    await withTransaction(deps.pool, (tx) =>
      appendAuditEvent(tx, {
        eventType: 'AUTH_CHALLENGE_DELIVERY_FAILED',
        action: 'DELIVER_AUTH_CHALLENGE',
        targetType: 'AuthChallenge',
        targetId: challengeId,
        aggregateType: 'User',
        aggregateId: user?.userId ?? challengeId,
        tenantId: input.tenantId,
        actorType: 'SYSTEM',
        actorId: 'auth',
        payload: { method: input.method, channel, error_name: errorName },
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      }),
    );
  }

  return { issued: true, challengeId, expiresAt };
}

/**
 * STAGING public demo caps on any email method (R16.2 follow-up and contributor's call 2,
 * released in SUAS-specs 0.11.0). Over a cap: the same 202 and no send. Each counter is its own
 * atomic upsert; the per-address one is checked first, so a spent daily cap still uses one unit.
 */
async function publicDemoCapReached(
  deps: ChallengeServiceDeps,
  tenantId: string,
  channel: ChallengeChannel,
  destination: string,
  newAddress: boolean,
): Promise<'ADDRESS_DAILY_CAP_REACHED' | 'SIGN_UP_CAP_REACHED' | undefined> {
  const limits = activePublicDemoLimits(deps.stagingAccess);
  if (limits === undefined || channel !== 'EMAIL') return undefined;
  // The per-address cap counts every address, known or not, so anonymous requests can block a
  // known demo account's sign-in until the next UTC day (accepted residual, D-065). Only the
  // shared sign-up cap skips known addresses, so a caller near it can tell one has an account.
  const windowSeconds = SIGN_UP_DAILY_WINDOW_SECONDS.value;
  // R16.5 (released in SUAS-specs 0.11.0): the day-long counter keeps a keyed digest of the
  // address, never the address itself.
  const perAddress = await consumeRateLimit(
    deps.pool,
    { bucket: 'auth.challenge.address.daily', limit: limits.addressDailyCap, windowSeconds },
    rateLimitSubject(
      deps.sessionSecret,
      'auth.challenge.address.daily',
      `${tenantId}:${canonicalAddressSubject(destination)}`,
    ),
  );
  if (!perAddress.allowed) return 'ADDRESS_DAILY_CAP_REACHED';
  if (!newAddress) return undefined;
  const signUps = await consumeRateLimit(
    deps.pool,
    { bucket: 'auth.signup.daily', limit: limits.dailySignUpCap, windowSeconds },
    rateLimitSubject(deps.sessionSecret, 'auth.signup.daily', 'global'),
  );
  return signUps.allowed ? undefined : 'SIGN_UP_CAP_REACHED';
}

/**
 * The per-address counter subject only, never a delivery address: lower case with any `+tag`
 * dropped from the local part, so `a+1@x.test` and `a+2@x.test` share one budget.
 */
/** Domains whose mailbox ignores dots in the local part and share one namespace. */
const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function canonicalAddressSubject(address: string): string {
  const normalized = address.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at < 0) return normalized;
  const plus = normalized.indexOf('+');
  const local = normalized.slice(0, plus < 0 || plus > at ? at : plus);
  const domain = normalized.slice(at + 1);
  // R16.2 (contributor's call, D-065, review 2026-11-24): Gmail ignores dots and reads
  // googlemail.com as gmail.com; every other domain keeps its local part as typed. Outlook, Yahoo
  // and iCloud treat dots as significant, so merging them would join different people's budgets.
  if (GMAIL_DOMAINS.has(domain)) return `${local.replaceAll('.', '')}@gmail.com`;
  return `${local}@${domain}`;
}

export interface VerifyChallengeInput {
  readonly tenantId: string;
  readonly destination: string;
  readonly secret: string;
  readonly correlationId?: string;
}

interface ChallengeRow {
  auth_challenge_id: string;
  user_id: string | null;
  secret_hash: string;
  status: ChallengeStatus;
  attempts: number;
  max_attempts: number;
  expires_at: Date;
}

/**
 * Live challenges compared per verify. Three issues per fixed 15-minute window and a 15-minute
 * TTL leave at most six live codes, spread across two windows.
 */
const VERIFY_LIVE_CHALLENGE_SCAN = 6;

/**
 * Verify a challenge and return the authenticated user.
 *
 * Any live code the remaining budget affords verifies, newest first (R19.6, released in SUAS-specs
 * 0.12.0). A miss spends one unit per code compared, so a window allows at most
 * CHALLENGE_VERIFY_LIMIT comparisons and the newest code verifies while any budget remains. Live
 * rows are locked `FOR UPDATE`, so one challenge is consumed at most once (AUTH.md §3); a match
 * revokes the address's other live codes in the same transaction.
 */
export async function verifyChallenge(
  deps: ChallengeServiceDeps,
  input: VerifyChallengeInput,
): Promise<User> {
  const destination = normalizeDestination(input.destination);
  const fixedCode = deps.fixedOtpCodeFor?.(destination);

  // A shared budget of failed verifies per destination, so rotating challenges or app
  // instances does not reset an attacker's attempts (AUTH.md §11). A success spends none.
  const verifyPolicy = {
    bucket: 'auth.challenge.verify',
    limit: fixedCode === undefined ? CHALLENGE_VERIFY_LIMIT.value : DEMO_SHARED_ACCOUNT_LIMIT,
    windowSeconds: CHALLENGE_VERIFY_WINDOW_SECONDS.value,
  };
  const budgetSubject = rateLimitSubject(deps.sessionSecret, verifyPolicy.bucket, destination);

  const outcome = await withTransaction(deps.pool, async (tx) => {
    // Serializes check-and-spend per address, whether or not any code is live.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${verifyPolicy.bucket}:${budgetSubject.key}`,
    ]);
    const result = await tx.query<ChallengeRow>(
      `SELECT auth_challenge_id, user_id, secret_hash, status, attempts, max_attempts, expires_at
       FROM auth_challenges
       WHERE tenant_id = $1 AND destination = $2 AND status = 'ISSUED'
         AND expires_at > now() AND attempts < max_attempts
       ORDER BY issued_at DESC
       LIMIT $3
       FOR UPDATE`,
      [input.tenantId, destination, VERIFY_LIVE_CHALLENGE_SCAN],
    );
    const live = result.rows;

    const budget = await readRateLimit(tx, verifyPolicy, budgetSubject);
    if (!budget.allowed) {
      throw new RateLimitExceededError(verifyPolicy.bucket, budget.retryAfterSeconds);
    }
    // Compare only the newest codes the remaining budget covers; spend one unit with none live.
    const affordable = live.slice(0, budget.limit - budget.count);
    const units = Math.max(affordable.length, 1);

    // STAGING refuses a non-fixture account after the budget check and spends a unit, so fixture
    // and non-fixture addresses both reach 429 alike (ENVIRONMENT.md §3; AUTH.md §9.5).
    if (deps.stagingAccess !== undefined) {
      const enrolled = await findUserByDestination(tx, input.tenantId, destination);
      const principal =
        enrolled === undefined
          ? undefined
          : { tenantId: enrolled.tenantId, userId: enrolled.userId };
      if (stagingFixturePrincipalRefused(deps.stagingAccess, principal)) {
        await consumeRateLimit(tx, verifyPolicy, budgetSubject, units);
        return 'REFUSED' as const;
      }
    }

    // Every affordable code is compared, so response time does not show which one matched.
    const matchIndex = matchingCredentialIndex(
      deps.sessionSecret,
      input.secret,
      affordable.map((row) => row.secret_hash),
    );
    const challenge = matchIndex === -1 ? undefined : affordable[matchIndex];
    if (challenge === undefined) {
      // A miss counts against every compared row (each revoked at max_attempts) and spends a
      // budget unit per code compared.
      await tx.query(
        `UPDATE auth_challenges
           SET attempts = attempts + 1,
               status = CASE WHEN attempts + 1 >= max_attempts THEN 'REVOKED' ELSE status END
         WHERE auth_challenge_id = ANY($1::uuid[])`,
        [affordable.map((row) => row.auth_challenge_id)],
      );
      await consumeRateLimit(tx, verifyPolicy, budgetSubject, units);
      return 'MISS' as const;
    }

    // Single-use consumption. The row lock above already serialized concurrent
    // verifies; the status predicate makes the write itself unambiguous.
    const consumed = await tx.query(
      `UPDATE auth_challenges
         SET status = 'CONSUMED', consumed_at = now(), attempts = attempts + 1
       WHERE auth_challenge_id = $1 AND status = 'ISSUED'`,
      [challenge.auth_challenge_id],
    );
    if ((consumed.rowCount ?? 0) === 0) return 'MISS' as const;
    // The other live codes are revoked under the same per-address lock, so a concurrent verify
    // of a second live code cannot also succeed before sign-in revokes it.
    await revokeLiveChallenges(tx, input.tenantId, destination);

    await appendAuditEvent(tx, {
      eventType: 'AUTH_CHALLENGE_VERIFIED',
      action: 'VERIFY_AUTH_CHALLENGE',
      targetType: 'AuthChallenge',
      targetId: challenge.auth_challenge_id,
      aggregateType: 'User',
      aggregateId: challenge.user_id ?? randomUUID(),
      tenantId: input.tenantId,
      actorType: 'SYSTEM',
      actorId: 'auth',
      payload: { outcome: 'SUCCESS' },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });

    if (challenge.user_id !== null) return { userId: challenge.user_id };

    // A sign-up challenge has no user yet. Proving control of the address creates one,
    // unless the address was enrolled in the meantime, in which case that person signs in.
    const existing = await findUserByDestination(tx, input.tenantId, destination);
    if (existing !== undefined) return { userId: existing.userId };
    // A concurrent sign-up of the same address loses on the unique index. A savepoint keeps
    // the transaction usable so the winner can be re-read; the pg error is dropped here
    // because its detail quotes the email address.
    await tx.query('SAVEPOINT self_sign_up');
    let created: User;
    try {
      created = await createUser(tx, {
        tenantId: input.tenantId,
        email: destination,
        status: 'ACTIVE',
      });
      await tx.query('RELEASE SAVEPOINT self_sign_up');
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== '23505') throw error;
      await tx.query('ROLLBACK TO SAVEPOINT self_sign_up');
      const winner = await findUserByDestination(tx, input.tenantId, destination);
      if (winner === undefined) throw new ChallengeVerificationFailedError();
      return { userId: winner.userId };
    }
    await appendAuditEvent(tx, {
      eventType: 'USER_SELF_SIGNED_UP',
      action: 'CREATE_USER',
      targetType: 'User',
      targetId: created.userId,
      aggregateType: 'User',
      aggregateId: created.userId,
      tenantId: input.tenantId,
      actorType: 'SYSTEM',
      actorId: 'auth',
      // R16.3 (released in SUAS-specs 0.11.0): with the demo flag on, issuance required the
      // acknowledgement.
      payload: {
        method: 'EMAIL_OTP',
        ...(deps.stagingAccess?.publicDemo === true ? { demo_acknowledged: true } : {}),
      },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
    return { userId: created.userId };
  });

  if (outcome === 'REFUSED') throw new ChallengeVerificationFailedError();
  if (outcome === 'MISS') {
    await recordChallengeAudit(deps.pool, {
      tenantId: input.tenantId,
      action: 'AUTH_CHALLENGE_VERIFY_FAILED',
      outcome: 'FAILURE',
      actorId: 'anonymous',
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
    throw new ChallengeVerificationFailedError();
  }

  const user = await findUserByDestination(deps.pool, input.tenantId, destination);
  // AUTH.md §6: User.status = ACTIVE is required to act. A challenge verified by
  // a user who is not active does not produce a session.
  if (user === undefined || user.userId !== outcome.userId || user.status !== 'ACTIVE') {
    throw new ChallengeVerificationFailedError();
  }
  return user;
}

/** Revoke every live challenge for a destination, e.g. after a successful sign-in. */
export async function revokeLiveChallenges(
  db: Queryable,
  tenantId: string,
  destination: string,
): Promise<number> {
  const result = await db.query(
    `UPDATE auth_challenges SET status = 'REVOKED'
     WHERE tenant_id = $1 AND destination = $2 AND status = 'ISSUED'`,
    [tenantId, normalizeDestination(destination)],
  );
  return result.rowCount ?? 0;
}

async function recordChallengeAudit(
  db: Pool,
  input: {
    tenantId: string;
    action: string;
    outcome: string;
    actorId: string;
    method?: ChallengeMethod;
    signUpRefused?: boolean;
    correlationId?: string;
  },
): Promise<void> {
  await withTransaction(db, (tx) =>
    appendAuditEvent(tx, {
      eventType: input.action,
      action: input.action,
      targetType: 'AuthChallenge',
      targetId: 'none',
      aggregateType: 'User',
      aggregateId: randomUUID(),
      tenantId: input.tenantId,
      actorType: 'SYSTEM',
      actorId: input.actorId,
      payload: {
        outcome: input.outcome,
        ...(input.method !== undefined ? { method: input.method } : {}),
        ...(input.signUpRefused === true ? { sign_up_refused: true } : {}),
      },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    }),
  );
}
