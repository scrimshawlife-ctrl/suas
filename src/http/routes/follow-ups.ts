/**
 * Follow-Up create / list / complete over `/api/v0`.
 *
 * Spec citations:
 * - SUAS-specs APIS.md follow-up rows; FOLLOWUP.md §1 / §3 / §6
 * - SUAS-specs API.md §4 / §7
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../route-context.js';
import { authenticate } from '../authenticate.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { ForbiddenError, ResourceNotVisibleError, type AuthContext } from '../../authz/index.js';
import { assertAccepter, resolveCaseAccess } from '../case-access.js';
import { requestHeldInCurrentCycle } from '../../coordination/index.js';
import type { Queryable } from '../../db/index.js';
import { commandScope, fingerprintRequest, runIdempotentCommand } from '../../idempotency/index.js';
import { API_PREFIX } from '../../release/pins.js';
import {
  completeFollowUpInTx,
  createFollowUpInTx,
  findFollowUp,
  listOpenFollowUps,
  RESOLUTION_DISPOSITIONS,
  RESPONSIBLE_TYPES,
  type FollowUp,
} from '../../settlement/index.js';

const idParams = z.object({ id: z.string().uuid() });
const caseIdParams = z.object({ caseId: z.string().uuid() });

const createBody = z.object({
  case_id: z.string().uuid(),
  due_at: z.string().datetime(),
  responsible_type: z.enum(RESPONSIBLE_TYPES),
  responsible_id: z.string().uuid(),
  service_request_id: z.string().uuid().optional(),
  resolution_disposition: z.enum(RESOLUTION_DISPOSITIONS).optional(),
});

function publicFollowUp(followUp: FollowUp) {
  return {
    follow_up_id: followUp.followUpId,
    case_id: followUp.caseId,
    service_request_id: followUp.serviceRequestId ?? null,
    due_at: followUp.dueAt.toISOString(),
    schedule_version: followUp.scheduleVersion,
    responsible_type: followUp.responsibleType,
    responsible_id: followUp.responsibleId,
    status: followUp.status,
    coordination_attempt_count: followUp.coordinationAttemptCount,
    resolution_disposition: followUp.resolutionDisposition ?? null,
  };
}

/**
 * R19.4 (released in 0.12.0): a helper sees only their own or the Veteran's id as the responsible
 * party, so a SYSTEM id is null for every helper. The Veteran sees every id in this list.
 */
function viewFollowUp(followUp: FollowUp, viewer: { userId: string; owner: boolean }) {
  const shown =
    viewer.owner ||
    followUp.responsibleType === 'VETERAN' ||
    followUp.responsibleId === viewer.userId;
  return { ...publicFollowUp(followUp), responsible_id: shown ? followUp.responsibleId : null };
}

/** Whether the caller holds the request a follow-up is bound to, in the case's current cycle. */
async function holdsFollowUpRequest(
  db: Queryable,
  context: AuthContext,
  followUp: FollowUp,
): Promise<boolean> {
  return (
    followUp.serviceRequestId !== undefined &&
    requestHeldInCurrentCycle(db, context.tenantId, followUp.serviceRequestId, context.userId)
  );
}

/**
 * The requests among these follow-ups that the caller holds in the current cycle. One check
 * per distinct request, not per follow-up, so a long list on few requests stays cheap.
 */
async function heldRequestIds(
  db: Queryable,
  context: AuthContext,
  followUps: readonly FollowUp[],
): Promise<Set<string>> {
  const held = new Set<string>();
  for (const id of new Set(followUps.flatMap((followUp) => followUp.serviceRequestId ?? []))) {
    if (await requestHeldInCurrentCycle(db, context.tenantId, id, context.userId)) held.add(id);
  }
  return held;
}

export function registerFollowUpRoutes(app: FastifyInstance, deps: RouteContext): void {
  app.get(`${API_PREFIX}/cases/:caseId/follow-ups`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    const { owner } = await resolveCaseAccess(deps.pool, context, caseId);
    const open = await listOpenFollowUps(deps.pool, context.tenantId, caseId);
    // R19.4 (released in 0.12.0): a helper lists follow-ups with no request or on a request they
    // hold.
    const held = owner ? new Set<string>() : await heldRequestIds(deps.pool, context, open);
    const visible = open.filter(
      (followUp) =>
        owner || followUp.serviceRequestId === undefined || held.has(followUp.serviceRequestId),
    );
    const viewer = { userId: context.userId, owner };
    return { follow_ups: visible.map((followUp) => viewFollowUp(followUp, viewer)) };
  });

  app.post(`${API_PREFIX}/follow-ups`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const body = createBody.parse(request.body);
    assertAccepter(
      await resolveCaseAccess(deps.pool, context, body.case_id),
      'Creating a Follow-Up',
    );

    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const fingerprint = fingerprintRequest({
      case_id: body.case_id,
      due_at: body.due_at,
      responsible_type: body.responsible_type,
      responsible_id: body.responsible_id,
      service_request_id: body.service_request_id ?? null,
      resolution_disposition: body.resolution_disposition ?? null,
    });
    const scope = commandScope({
      command: 'POST /follow-ups',
      aggregateType: 'SupportCase',
      aggregateId: body.case_id,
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
        const created = await createFollowUpInTx(tx, {
          tenantId: context.tenantId,
          caseId: body.case_id,
          dueAt: new Date(body.due_at),
          responsibleType: body.responsible_type,
          responsibleId: body.responsible_id,
          actorId: context.userId,
          actorType: 'USER',
          ...(body.service_request_id !== undefined
            ? { serviceRequestId: body.service_request_id }
            : {}),
          ...(body.resolution_disposition !== undefined
            ? { resolutionDisposition: body.resolution_disposition }
            : {}),
          correlationId: String(request.id),
        });
        return {
          result: publicFollowUp(created),
          aggregateType: 'FollowUp',
          aggregateId: created.followUpId,
        };
      },
    );

    if (!run.replayed) {
      return reply.status(201).send({ ...run.result, replayed: false });
    }
    return { ...run.result, replayed: true };
  });

  app.post(`${API_PREFIX}/follow-ups/:id/commands/complete`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const followUp = await findFollowUp(deps.pool, context.tenantId, id);
    if (followUp === undefined) throw new ResourceNotVisibleError();
    const { owner } = await resolveCaseAccess(deps.pool, context, followUp.caseId);
    await assertMayComplete(deps.pool, context, followUp, owner);
    const actorType = owner ? 'VETERAN' : 'USER';
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const fingerprint = fingerprintRequest({
      follow_up_id: id,
      command: 'complete',
      actor_id: context.userId,
    });
    const scope = commandScope({
      command: 'POST /follow-ups/{id}/commands/complete',
      aggregateType: 'FollowUp',
      aggregateId: id,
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
        const completed = await completeFollowUpInTx(tx, {
          tenantId: context.tenantId,
          followUpId: id,
          actorId: context.userId,
          actorType,
          correlationId: String(request.id),
        });
        return {
          result: {
            ...viewFollowUp(completed.followUp, { userId: context.userId, owner }),
            already_completed: completed.alreadyCompleted,
          },
          aggregateType: 'FollowUp',
          aggregateId: id,
        };
      },
    );

    return { ...run.result, replayed: run.replayed };
  });
}

/**
 * R19.4 (released in 0.12.0): the Veteran completes only their own follow-ups; a helper completes
 * one they are responsible for or whose request they hold. A follow-up hidden from the list is 404.
 * A legacy USER follow-up naming the Veteran is refused to them; that stays open for the owner.
 */
async function assertMayComplete(
  db: Queryable,
  context: AuthContext,
  followUp: FollowUp,
  owner: boolean,
): Promise<void> {
  if (owner) {
    if (followUp.responsibleType !== 'VETERAN') {
      throw new ForbiddenError('This Follow-Up is completed by the person responsible for it.');
    }
    return;
  }
  const responsible =
    followUp.responsibleType === 'USER' && followUp.responsibleId === context.userId;
  if (responsible || (await holdsFollowUpRequest(db, context, followUp))) return;
  if (followUp.serviceRequestId !== undefined) throw new ResourceNotVisibleError();
  throw new ForbiddenError('This Follow-Up is completed by the person responsible for it.');
}
