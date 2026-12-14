/**
 * Contact-log commands for the person who accepted a case, over `/api/v0`.
 *
 * Spec citations:
 * - SUAS-specs RESPONDER_WORKFLOWS.md §2 / §7
 * - SUAS-specs EVENT_MODEL.md §3.3 (`RESPONDER_CONTACT_LOGGED`)
 * - SUAS-specs API.md §4 / §7
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../route-context.js';
import { authenticate } from '../authenticate.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { assertAccepter, resolveCaseAccess } from '../case-access.js';
import {
  CONTACT_CHANNELS,
  CONTACT_OUTCOMES,
  listContactAttempts,
  recordContactInTx,
  type ContactAttempt,
} from '../../coordination/index.js';
import { pageQuery } from '../../db/cursor.js';
import { commandScope, fingerprintRequest, runIdempotentCommand } from '../../idempotency/index.js';
import { API_PREFIX } from '../../release/pins.js';

const caseIdParams = z.object({ caseId: z.string().uuid() });

const attemptBody = z.object({
  channel: z.enum(CONTACT_CHANNELS),
  outcome: z.enum(['PENDING'] as const).default('PENDING'),
  note: z.string().min(1).max(2000).optional(),
  attempted_at: z.string().datetime().optional(),
});

const settledOutcomes = CONTACT_OUTCOMES.filter((value) => value !== 'PENDING') as [
  Exclude<(typeof CONTACT_OUTCOMES)[number], 'PENDING'>,
  ...Exclude<(typeof CONTACT_OUTCOMES)[number], 'PENDING'>[],
];

const completeBody = z.object({
  channel: z.enum(CONTACT_CHANNELS),
  outcome: z.enum(settledOutcomes),
  note: z.string().min(1).max(2000).optional(),
  attempted_at: z.string().datetime().optional(),
});

/**
 * R19.4 (released in 0.12.0): the logger's id is shown only to that logger, never to another
 * helper.
 */
function publicContactAttempt(attempt: ContactAttempt, viewerId: string) {
  return {
    contact_attempt_id: attempt.contactAttemptId,
    case_id: attempt.caseId,
    logged_by_user_id: attempt.loggedByUserId === viewerId ? attempt.loggedByUserId : null,
    attempted_at: attempt.attemptedAt.toISOString(),
    channel: attempt.channel,
    outcome: attempt.outcome,
  };
}

export function registerContactLogRoutes(app: FastifyInstance, deps: RouteContext): void {
  app.get(`${API_PREFIX}/cases/:caseId/contact-attempts`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    assertAccepter(await resolveCaseAccess(deps.pool, context, caseId), 'The contact log');
    const query = pageQuery.parse(request.query);
    const page = await listContactAttempts(deps.pool, context.tenantId, caseId, query);
    return {
      contact_attempts: page.attempts.map((attempt) =>
        publicContactAttempt(attempt, context.userId),
      ),
      next_cursor: page.nextCursor ?? null,
    };
  });

  app.post(`${API_PREFIX}/cases/:caseId/commands/log-contact-attempt`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    const body = attemptBody.parse(request.body ?? {});
    assertAccepter(await resolveCaseAccess(deps.pool, context, caseId), 'Logging contact');

    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const fingerprint = fingerprintRequest({
      case_id: caseId,
      command: 'log-contact-attempt',
      channel: body.channel,
      outcome: body.outcome,
      note: body.note ?? null,
      attempted_at: body.attempted_at ?? null,
      actor_id: context.userId,
    });
    const scope = commandScope({
      command: 'POST /cases/{caseId}/commands/log-contact-attempt',
      aggregateType: 'SupportCase',
      aggregateId: caseId,
      actorId: context.userId,
    });

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        requestFingerprint: fingerprint,
      },
      async (tx) => {
        // Commits with the idempotency record; the event key is scoped to this case and actor.
        const recorded = await recordContactInTx(tx, {
          tenantId: context.tenantId,
          caseId,
          loggedByUserId: context.userId,
          command: 'log-contact-attempt',
          channel: body.channel,
          outcome: body.outcome,
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(body.attempted_at !== undefined ? { attemptedAt: new Date(body.attempted_at) } : {}),
          idempotencyKey,
          correlationId: String(request.id),
        });
        return {
          result: {
            ...publicContactAttempt(recorded.contactAttempt, context.userId),
            deduplicated: recorded.deduplicated,
          },
          aggregateType: 'SupportCase',
          aggregateId: caseId,
        };
      },
    );

    if (!run.replayed && run.result.deduplicated !== true) {
      return reply.status(201).send({ ...run.result, replayed: false });
    }
    return { ...run.result, replayed: run.replayed || run.result.deduplicated === true };
  });

  app.post(`${API_PREFIX}/cases/:caseId/commands/complete-contact`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    const body = completeBody.parse(request.body);
    assertAccepter(await resolveCaseAccess(deps.pool, context, caseId), 'Logging contact');

    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const fingerprint = fingerprintRequest({
      case_id: caseId,
      command: 'complete-contact',
      channel: body.channel,
      outcome: body.outcome,
      note: body.note ?? null,
      attempted_at: body.attempted_at ?? null,
      actor_id: context.userId,
    });
    const scope = commandScope({
      command: 'POST /cases/{caseId}/commands/complete-contact',
      aggregateType: 'SupportCase',
      aggregateId: caseId,
      actorId: context.userId,
    });

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        requestFingerprint: fingerprint,
      },
      async (tx) => {
        const recorded = await recordContactInTx(tx, {
          tenantId: context.tenantId,
          caseId,
          loggedByUserId: context.userId,
          command: 'complete-contact',
          channel: body.channel,
          outcome: body.outcome,
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(body.attempted_at !== undefined ? { attemptedAt: new Date(body.attempted_at) } : {}),
          idempotencyKey,
          correlationId: String(request.id),
        });
        return {
          result: {
            ...publicContactAttempt(recorded.contactAttempt, context.userId),
            deduplicated: recorded.deduplicated,
          },
          aggregateType: 'SupportCase',
          aggregateId: caseId,
        };
      },
    );

    if (!run.replayed && run.result.deduplicated !== true) {
      return reply.status(201).send({ ...run.result, replayed: false });
    }
    return { ...run.result, replayed: run.replayed || run.result.deduplicated === true };
  });
}
