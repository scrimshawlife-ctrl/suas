/**
 * The outcome check (Round 22 F3): after the helper marks a request done, the requester answers
 * "Did you get the help?". YES and PARTLY run CONFIRM; NO runs DISPUTE, which hands the request
 * back to the helper. Each answer is one request_outcomes row. Nothing here confirms on its own
 * (FULFILLMENT.md §6), and the thank-you text never enters a log, an event or a notice.
 */

import { randomUUID } from 'node:crypto';
import type { Queryable } from '../db/transaction.js';
import { appendAuditEvent } from '../events/index.js';
import { BLOCK_RELEASE_ACTOR_ID, HOLD_ENDED_BY_BLOCK_REASON } from '../moderation/block-sql.js';
import {
  executeServiceRequestCommandInTx,
  ServiceRequestNotFoundError,
  type ServiceRequest,
} from './requests.js';

export const OUTCOME_ANSWERS = ['YES', 'PARTLY', 'NO'] as const;
export type OutcomeAnswer = (typeof OUTCOME_ANSWERS)[number];

/** Longest thank-you, in characters (the CHECK in migration 0032 holds the same bound). */
export const THANKS_MAX = 280;

/** A thank-you sent with NO, or one that is blank or too long. */
export class OutcomeThanksInvalidError extends Error {
  readonly code = 'VALIDATION_FAILED';
  readonly httpStatus = 400;

  constructor() {
    super(`A thank-you goes only with YES or PARTLY, and is 1 to ${THANKS_MAX} characters.`);
    this.name = 'OutcomeThanksInvalidError';
  }
}

export interface AnswerOutcomeInput {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  /** The requester; anyone else finds no request. */
  readonly actorId: string;
  readonly answer: OutcomeAnswer;
  readonly thanks?: string;
  readonly expectedStatus?: 'FULFILLED';
  readonly correlationId?: string;
}

export interface AnswerOutcomeResult {
  readonly request: ServiceRequest;
  /** The helper to tell after the commit; undefined when nobody should be told. */
  readonly notifyHelperUserId?: string;
}

export interface RequestOutcome {
  readonly answer: OutcomeAnswer;
  /** Null when none was given, or after the requester deleted their account. */
  readonly thanks: string | null;
  readonly answeredAt: Date;
  /** Who held the request when the answer was given: the only helper who may read it. */
  readonly helperUserId: string | null;
}

/**
 * Record the requester's answer and move the request, in the caller's transaction. The owner is
 * checked under the request row lock; any status but FULFILLED is a 409 from the state machine.
 * The caller sends the helper's notice after the commit, to `notifyHelperUserId` only.
 *
 * Across a block (R22.12) the helper is never told. A thank-you is kept, and the request detail
 * hides it from the helper. A No from a requester who blocked hands the request back to the board
 * with a System RELEASE; a No to a helper who blocked is an ordinary dispute, so the requester
 * learns nothing of the block.
 */
export async function answerOutcome(
  tx: Queryable,
  input: AnswerOutcomeInput,
): Promise<AnswerOutcomeResult> {
  const thanks = input.thanks;
  if (
    thanks !== undefined &&
    (input.answer === 'NO' || thanks.trim() === '' || thanks.length > THANKS_MAX)
  ) {
    throw new OutcomeThanksInvalidError();
  }

  const helperUserId = await lockRequestAndPair(tx, input);
  const block = helperUserId === undefined ? NO_BLOCK : await readBlock(tx, input, helperUserId);

  const correlation =
    input.correlationId !== undefined ? { correlationId: input.correlationId } : {};
  let updated = await executeServiceRequestCommandInTx(tx, {
    tenantId: input.tenantId,
    serviceRequestId: input.serviceRequestId,
    command: input.answer === 'NO' ? 'DISPUTE' : 'CONFIRM',
    actorId: input.actorId,
    actorType: 'VETERAN',
    ...(input.expectedStatus !== undefined ? { expectedStatus: input.expectedStatus } : {}),
    ...correlation,
  });
  if (block.byRequester && input.answer === 'NO') {
    updated = await executeServiceRequestCommandInTx(tx, {
      tenantId: input.tenantId,
      serviceRequestId: input.serviceRequestId,
      command: 'RELEASE',
      actorId: BLOCK_RELEASE_ACTOR_ID,
      actorType: 'SYSTEM',
      expectedStatus: 'IN_PROGRESS',
      reason: HOLD_ENDED_BY_BLOCK_REASON,
      ...correlation,
    });
  }
  const blocked = block.byRequester || block.byHelper;

  await tx.query(
    `INSERT INTO request_outcomes
       (outcome_id, tenant_id, service_request_id, answer, thanks, answered_by, helper_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      randomUUID(),
      input.tenantId,
      input.serviceRequestId,
      input.answer,
      thanks ?? null,
      input.actorId,
      helperUserId ?? null,
    ],
  );
  await appendAuditEvent(tx, {
    eventType: 'SERVICE_REQUEST_OUTCOME_ANSWERED',
    action: 'ANSWER_SERVICE_REQUEST_OUTCOME',
    targetType: 'ServiceRequest',
    targetId: input.serviceRequestId,
    aggregateType: 'ServiceRequest',
    aggregateId: input.serviceRequestId,
    tenantId: input.tenantId,
    actorType: 'VETERAN',
    actorId: input.actorId,
    payload: { answer: input.answer, has_thanks: thanks !== undefined },
    ...correlation,
  });
  return {
    request: updated,
    ...(helperUserId !== undefined && !blocked ? { notifyHelperUserId: helperUserId } : {}),
  };
}

interface BlockState {
  readonly byRequester: boolean;
  readonly byHelper: boolean;
}
const NO_BLOCK: BlockState = { byRequester: false, byHelper: false };

/**
 * Lock as `blockUser` does, so a block and an answer serialize: the pair's Support Cases first,
 * by case id, then the request row. Returns the request's holder; a stranger finds no request.
 */
async function lockRequestAndPair(
  tx: Queryable,
  input: AnswerOutcomeInput,
): Promise<string | undefined> {
  const holder = await tx.query<{ helper_user_id: string | null }>(
    `SELECT accepted_by_user_id AS helper_user_id FROM service_requests
      WHERE tenant_id = $1 AND service_request_id = $2`,
    [input.tenantId, input.serviceRequestId],
  );
  const pair = [input.actorId, holder.rows[0]?.helper_user_id ?? input.actorId];
  await tx.query(
    `SELECT 1 FROM support_cases
      WHERE tenant_id = $1 AND veteran_user_id = ANY($2::uuid[])
      ORDER BY case_id
      FOR UPDATE`,
    [input.tenantId, pair],
  );
  const owned = await tx.query<{ helper_user_id: string | null }>(
    `SELECT r.accepted_by_user_id AS helper_user_id
       FROM service_requests r
       JOIN support_cases c ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
      WHERE r.tenant_id = $1 AND r.service_request_id = $2 AND c.veteran_user_id = $3
      FOR UPDATE OF r`,
    [input.tenantId, input.serviceRequestId, input.actorId],
  );
  const row = owned.rows[0];
  if (row === undefined) throw new ServiceRequestNotFoundError();
  return row.helper_user_id ?? undefined;
}

/** Which way a block stands between requester and helper; a fresh statement after the locks. */
async function readBlock(
  tx: Queryable,
  input: AnswerOutcomeInput,
  helperUserId: string,
): Promise<BlockState> {
  const result = await tx.query<{ blocker_user_id: string }>(
    `SELECT blocker_user_id FROM user_blocks
      WHERE tenant_id = $1
        AND ((blocker_user_id = $2 AND blocked_user_id = $3)
          OR (blocker_user_id = $3 AND blocked_user_id = $2))`,
    [input.tenantId, input.actorId, helperUserId],
  );
  const blockers = new Set(result.rows.map((row) => row.blocker_user_id));
  return { byRequester: blockers.has(input.actorId), byHelper: blockers.has(helperUserId) };
}

/** The latest answer on a request, or null before any. The caller decides who may read it. */
export async function readLatestOutcome(
  db: Queryable,
  tenantId: string,
  serviceRequestId: string,
): Promise<RequestOutcome | null> {
  const result = await db.query<{
    answer: OutcomeAnswer;
    thanks: string | null;
    answered_at: Date;
    helper_user_id: string | null;
  }>(
    `SELECT answer, thanks, answered_at, helper_user_id
       FROM request_outcomes
      WHERE tenant_id = $1 AND service_request_id = $2
      ORDER BY answered_at DESC, outcome_id DESC
      LIMIT 1`,
    [tenantId, serviceRequestId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    answer: row.answer,
    thanks: row.thanks,
    answeredAt: row.answered_at,
    helperUserId: row.helper_user_id,
  };
}
