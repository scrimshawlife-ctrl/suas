/**
 * Service Request reads and released write commands over `/api/v0`.
 *
 * Spec citations:
 * - SUAS-specs APIS.md §2.3 / DISPATCH.md §1 / §3 / §4 / §8
 * - SUAS-specs API.md §4 / §7; CASES.md; RESPONDER_WORKFLOWS.md
 * - V1_PROJECT_PLAN.md §2.1: the requester owns a request; the person who accepted it
 *   runs its commands; any signed-in person in the right county can list and accept.
 */

import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { RouteContext } from '../route-context.js';
import { authenticate } from '../authenticate.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { ForbiddenError, ResourceNotVisibleError } from '../../authz/index.js';
import type { AuthContext } from '../../authz/index.js';
import { draftDetailsInput, SUMMARY_MAX, TIMING_MAX } from '../../intake/tools.js';
import { requireCounty, requireVerifiedVeteran } from '../../identity/index.js';
import { resolveCaseAccess, resolveRequestAccess, type RequestAccess } from '../case-access.js';
import { requireDisclosure } from '../../consent/index.js';
import {
  acceptServiceRequest,
  answerOutcome,
  CASE_REFUSED_MESSAGE,
  COMMAND_REFUSED_MESSAGE,
  createServiceRequest,
  decideHelperInTx,
  DEFAULT_PAGE_SIZE,
  DESTINATION_MAX,
  editServiceRequestInTx,
  executeServiceRequestCommandInTx,
  findCase,
  findDisplayName,
  findServiceRequest,
  HELPER_APPROVAL_DECISIONS,
  HELPER_DECLINED_REASON,
  HELPER_OFFERED_REASON,
  HOLDER_COMMANDS,
  listCaseServiceRequestPage,
  MAX_PAGE_SIZE,
  MEETING_PLACE_MAX,
  neededByDateSchema,
  neededByPartSchema,
  notifyHelper,
  notifyRequester,
  OUTCOME_ANSWERS,
  OUTCOME_DISPUTED_REASON,
  OUTCOME_THANKED_REASON,
  readHelperRequestCounts,
  readLatestOutcome,
  readRequestList,
  readServiceRequestDetail,
  REQUEST_RELEASED_REASON,
  requestHeldInCurrentCycle,
  SERVICE_CATEGORIES,
  SERVICE_REQUEST_COMMANDS,
  SERVICE_REQUEST_STATUSES,
  THANKS_MAX,
  type ServiceRequest,
  type ServiceRequestCommand,
} from '../../coordination/index.js';
import type { JsonObject } from '../../jobs/index.js';
import { pageQuery } from '../../db/cursor.js';
import type { Queryable } from '../../db/index.js';
import {
  commandScope,
  fingerprintRequest,
  readCommandRecord,
  runIdempotentCommand,
} from '../../idempotency/index.js';
import { isBlockedEitherWay } from '../../moderation/index.js';
import { API_PREFIX } from '../../release/pins.js';

const idParams = z.object({ id: z.string().uuid() });
const caseIdParams = z.object({ caseId: z.string().uuid() });
/**
 * API.md §8/§18 name the segment in lowercase (`/commands/release`); the UPPERCASE enum value
 * stays an alias for existing clients. Kebab or snake case both map to the enum
 * (`start-matching` → START_MATCHING), so either spelling shares one idempotency scope.
 */
const commandParams = z.object({
  id: z.string().uuid(),
  command: z
    .string()
    .max(64)
    .transform((segment) => segment.toUpperCase().replace(/-/g, '_'))
    .pipe(z.enum(SERVICE_REQUEST_COMMANDS)),
});

const requestStatus = z.enum(SERVICE_REQUEST_STATUSES);

const createBody = z.object({
  category: z.enum(SERVICE_CATEGORIES),
  // The same bounded fields the plain form and drafts use; unknown keys are refused.
  details: draftDetailsInput.partial().optional(),
});

const helperApprovalBody = z.object({ decision: z.enum(HELPER_APPROVAL_DECISIONS) }).strict();

/** Round 22 F3: the thank-you goes only with YES or PARTLY. */
const answerOutcomeBody = z
  .object({
    answer: z.enum(OUTCOME_ANSWERS),
    thanks: z.string().trim().min(1).max(THANKS_MAX).optional(),
    expected_status: z.literal('FULFILLED').optional(),
  })
  .strict()
  .refine((body) => body.thanks === undefined || body.answer !== 'NO', {
    message: 'A thank-you goes only with YES or PARTLY.',
    path: ['thanks'],
  });

const listQuery = z.object({
  ownership: z.enum(['open', 'mine', 'requested']).default('open'),
  // API.md §5: cursor + limit, default 20, maximum 100.
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

const commandBody = z.object({
  reason: z.string().min(1).max(512).optional(),
  // An unknown status is a malformed request (400), not a stale or illegal transition (409).
  to: requestStatus.optional(),
  expected_status: requestStatus.optional(),
  grantee_id: z.string().uuid().optional(),
});

/** Same bounds as the plain form; `null` clears an optional field. */
const editBody = z
  .object({
    summary: z.string().trim().min(1).max(SUMMARY_MAX).optional(),
    timing: z.string().trim().min(1).max(TIMING_MAX).nullable().optional(),
    meeting_place: z.string().trim().min(1).max(MEETING_PLACE_MAX).nullable().optional(),
    destination: z.string().trim().min(1).max(DESTINATION_MAX).nullable().optional(),
    needed_by_date: neededByDateSchema.nullable().optional(),
    needed_by_part: neededByPartSchema.nullable().optional(),
    expected_status: requestStatus.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).some((key) => key !== 'expected_status'), {
    message: 'Provide at least one field to change.',
  });

/**
 * Commands only the requester may issue on their own request: submitting is asking for
 * help, cancelling withdraws the ask, and confirming is the requester saying the need was met.
 * DISPUTE is absent: it runs only through `answer-outcome`, which records the answer with it.
 */
const VETERAN_COMMANDS: readonly ServiceRequestCommand[] = ['SUBMIT', 'CANCEL', 'CONFIRM'];

function publicServiceRequest(request: ServiceRequest) {
  return {
    service_request_id: request.serviceRequestId,
    case_id: request.caseId,
    category: request.category,
    status: request.status,
  };
}

/**
 * DISPATCH.md §4 names the *assigned* actor for every non-requester transition. In v1
 * that is the person who accepted this request.
 *
 * Runs inside the command transaction: CASES.md §5 requires authorization to be
 * re-checked at mutation time, not trusted from an earlier read.
 */
async function assertRequestHolder(db: Queryable, context: AuthContext, requestId: string) {
  if (await requestHeldInCurrentCycle(db, context.tenantId, requestId, context.userId)) {
    return;
  }
  throw new ForbiddenError(COMMAND_REFUSED_MESSAGE);
}

function actorTypeFor(owner: boolean): 'VETERAN' | 'USER' {
  return owner ? 'VETERAN' : 'USER';
}

/** The idempotency scope and fingerprint of one caller's request command. */
function commandIdentity(
  id: string,
  command: ServiceRequestCommand,
  body: z.infer<typeof commandBody>,
  userId: string,
): { fingerprint: string; scope: string } {
  return {
    fingerprint: fingerprintRequest({
      service_request_id: id,
      command,
      reason: body.reason ?? null,
      to: body.to ?? null,
      expected_status: body.expected_status ?? null,
      grantee_id: body.grantee_id ?? null,
      actor_id: userId,
    }),
    scope: commandScope({
      command: `POST /service-requests/{id}/commands/${command}`,
      aggregateType: 'ServiceRequest',
      aggregateId: id,
      actorId: userId,
    }),
  };
}

/**
 * The stored result of an identical, completed command, or undefined. It never throws: a
 * missing key falls through to the normal checks, so it cannot tell an outsider anything.
 */
async function readCompletedReplay(
  db: Queryable,
  input: {
    tenantId: string;
    header: string | string[] | undefined;
    commandScope: string;
    requestFingerprint: string;
  },
): Promise<JsonObject | undefined> {
  const raw = Array.isArray(input.header) ? input.header[0] : input.header;
  const idempotencyKey = raw?.trim();
  if (idempotencyKey === undefined || idempotencyKey === '') return undefined;
  const record = await readCommandRecord(db, {
    tenantId: input.tenantId,
    commandScope: input.commandScope,
    idempotencyKey,
  });
  if (record?.state !== 'COMPLETED' || record.requestFingerprint !== input.requestFingerprint) {
    return undefined;
  }
  return record.result ?? {};
}

/**
 * The whole request for its requester or accepter. Callers pass an access already resolved
 * by `resolveRequestAccess`; the counterpart name is the other person's. Until the requester
 * approves the accepter (R19.3), the accepter gets no meeting place, destination or name.
 */
async function buildRequestDetail(
  pool: Pool,
  tenantId: string,
  serviceRequest: ServiceRequest,
  access: RequestAccess,
) {
  const detail = await readServiceRequestDetail(pool, tenantId, serviceRequest.serviceRequestId);
  if (detail === undefined) throw new ResourceNotVisibleError();
  const counterpartUserId = access.owner
    ? serviceRequest.acceptedByUserId
    : access.supportCase.veteranUserId;
  const hidden = !access.owner && !serviceRequest.helperApproved;
  const counterpartDisplayName =
    counterpartUserId === undefined || hidden
      ? null
      : await findDisplayName(pool, tenantId, counterpartUserId);
  // Round 22 F3: the latest answer, for the requester and the helper who held it at the time.
  const outcome = await readLatestOutcome(pool, tenantId, serviceRequest.serviceRequestId);
  const outcomeVisible =
    outcome !== null && (access.owner || outcome.helperUserId === serviceRequest.acceptedByUserId);
  // R22.12: across a block either way the helper never sees the thank-you; it stays stored.
  const thanksHidden =
    outcomeVisible &&
    !access.owner &&
    outcome.thanks !== null &&
    outcome.helperUserId !== null &&
    (await isBlockedEitherWay(pool, access.supportCase.veteranUserId, outcome.helperUserId));
  return {
    ...publicServiceRequest(serviceRequest),
    viewer_role: access.owner ? 'REQUESTER' : 'ACCEPTER',
    summary: detail.summary,
    timing: detail.timing,
    meeting_place: hidden ? null : detail.meetingPlace,
    destination: hidden ? null : detail.destination,
    needed_by_date: detail.neededBy?.date ?? null,
    needed_by_part: detail.neededBy?.part ?? null,
    created_at: detail.createdAt.toISOString(),
    accepted_at: detail.acceptedAt?.toISOString() ?? null,
    widened: detail.widened,
    county: detail.county,
    counterpart_display_name: counterpartDisplayName,
    helper_approved: serviceRequest.helperApproved,
    outcome: outcomeVisible
      ? {
          answer: outcome.answer,
          thanks: thanksHidden ? null : outcome.thanks,
          answered_at: outcome.answeredAt.toISOString(),
        }
      : null,
  };
}

export function registerServiceRequestRoutes(app: FastifyInstance, deps: RouteContext): void {
  app.get(`${API_PREFIX}/cases/:caseId/service-requests`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    const access = await resolveCaseAccess(deps.pool, context, caseId);
    // A helper sees only the requests they accepted, never the Veteran's other requests.
    const query = pageQuery.parse(request.query);
    const page = await listCaseServiceRequestPage(deps.pool, context.tenantId, caseId, {
      ...query,
      heldBy: access.owner ? undefined : context.userId,
    });
    return {
      service_requests: page.requests.map(publicServiceRequest),
      next_cursor: page.nextCursor ?? null,
    };
  });

  app.post(`${API_PREFIX}/cases/:caseId/service-requests`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { caseId } = caseIdParams.parse(request.params);
    const body = createBody.parse(request.body);
    const access = await resolveCaseAccess(deps.pool, context, caseId);
    // R8.3: only the requester adds needs; a helper on the case is refused.
    if (!access.owner) {
      throw new ForbiddenError(CASE_REFUSED_MESSAGE);
    }
    await requireVerifiedVeteran(deps.pool, context);
    await requireCounty(deps.pool, context);
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const fingerprint = fingerprintRequest({
      case_id: caseId,
      category: body.category,
      details: JSON.stringify(body.details ?? {}),
      actor_id: context.userId,
    });
    const scope = commandScope({
      command: 'POST /cases/{caseId}/service-requests',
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
        const created = await createServiceRequest(tx, {
          tenantId: context.tenantId,
          caseId,
          category: body.category,
          createdBy: context.userId,
          actorType: 'VETERAN',
          ...(body.details !== undefined ? { details: body.details as JsonObject } : {}),
          correlationId: String(request.id),
        });
        return {
          result: publicServiceRequest(created),
          aggregateType: 'ServiceRequest',
          aggregateId: created.serviceRequestId,
        };
      },
    );

    if (!run.replayed) {
      return reply.status(201).send({ ...run.result, replayed: false });
    }
    return { ...run.result, replayed: true };
  });

  /**
   * Three lists (plan F4). `open`: requests the caller could accept, in their county plus
   * bordering counties once widened, with category, county, status, the one-line summary,
   * needed-by (R22.5; never timing or the meeting place) and `fits_preferences` (Round 22 F2). `mine`: requests the caller accepted,
   * with the requester's display name. `requested`: the caller's own requests in any
   * status, newest first. Only `open` and `mine` need a county; `requested` needs only
   * a signed-in person.
   */
  app.get(`${API_PREFIX}/service-requests`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const query = listQuery.parse(request.query);
    const page = await readRequestList(
      deps.pool,
      context.tenantId,
      context.userId,
      { ownership: query.ownership },
      { limit: query.limit, ...(query.cursor !== undefined ? { cursor: query.cursor } : {}) },
    );
    const counts =
      query.ownership === 'mine'
        ? await readHelperRequestCounts(deps.pool, context.tenantId, context.userId)
        : undefined;
    return {
      service_requests: page.requests.map((item) => {
        if (query.ownership === 'requested') {
          return {
            service_request_id: item.serviceRequestId,
            case_id: item.caseId,
            category: item.category,
            status: item.status,
            summary: item.summary,
            needed_by_date: item.neededByDate,
            needed_by_part: item.neededByPart,
            created_at: item.createdAt.toISOString(),
            updated_at: item.updatedAt.toISOString(),
            closed_at: item.closedAt?.toISOString() ?? null,
          };
        }
        // The open list carries no case_id: it would let every helper in the county link one
        // Veteran's requests (DISPATCH.md §13.3 lists category, county and summary; PRIVACY.md §4).
        return {
          service_request_id: item.serviceRequestId,
          category: item.category,
          status: item.status,
          county: item.county,
          widened: item.widened,
          summary: item.summary,
          needed_by_date: item.neededByDate,
          needed_by_part: item.neededByPart,
          created_at: item.createdAt.toISOString(),
          // Only the viewer's own open list carries it; their preferences stay theirs.
          ...(query.ownership === 'open'
            ? { fits_preferences: item.fitsPreferences === true }
            : {}),
          ...(query.ownership === 'mine'
            ? { case_id: item.caseId, counterpart_display_name: item.requesterDisplayName }
            : {}),
        };
      }),
      next_cursor: page.nextCursor ?? null,
      ...(counts !== undefined
        ? {
            counts: {
              helping_now: counts.helpingNow,
              closed_last_30_days: counts.closedLast30Days,
            },
          }
        : {}),
    };
  });

  /**
   * First accept wins (plan F4). The loser gets 409 ALREADY_CLAIMED and writes nothing. After
   * the commit the requester is told someone offered (R19.3); one notice per accept, so a
   * replay by the holder sends nothing new. A failed notice never undoes the accept.
   */
  app.post(`${API_PREFIX}/service-requests/:id/accept`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const result = await acceptServiceRequest(deps.pool, {
      tenantId: context.tenantId,
      serviceRequestId: id,
      acceptedByUserId: context.userId,
      correlationId: String(request.id),
    });
    const acceptedAt = result.serviceRequest.acceptedAt?.toISOString() ?? 'unknown';
    try {
      await notifyRequester(deps.pool, {
        tenantId: context.tenantId,
        requesterUserId: result.supportCase.veteranUserId,
        serviceRequestId: id,
        reason: HELPER_OFFERED_REASON,
        dedupeKey: `helper-offered:${id}:${context.userId}:${acceptedAt}`,
      });
    } catch {
      request.log.warn({ service_request_id: id }, 'helper offered notice could not be queued');
    }
    return {
      service_request_id: id,
      case_id: result.supportCase.caseId,
      case_status: result.supportCase.status,
    };
  });

  /**
   * The whole request, for its requester and the one helper who accepted it (anyone else,
   * including another helper on the same Veteran's case, gets the same 404 as a request
   * that does not exist). The counterpart name is the other person's: the accepter's for
   * the requester (null until someone accepts), the requester's for the accepter.
   */
  app.get(`${API_PREFIX}/service-requests/:id`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const serviceRequest = await findServiceRequest(deps.pool, context.tenantId, id);
    if (serviceRequest === undefined) throw new ResourceNotVisibleError();
    const access = await resolveRequestAccess(deps.pool, context, serviceRequest);
    return buildRequestDetail(deps.pool, context.tenantId, serviceRequest, access);
  });

  /**
   * R8.1: the requester edits a request nobody has accepted yet. Registered as a fixed route
   * so it is not read as a `:command`. Strangers get 404 and the accepter 403, as for the
   * requester-only commands. The stored result holds ids only (the text is never kept in
   * the idempotency table), so the response re-reads the current detail, replay or not.
   */
  app.post(`${API_PREFIX}/service-requests/:id/commands/edit`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const body = editBody.parse(request.body);
    const serviceRequest = await findServiceRequest(deps.pool, context.tenantId, id);
    if (serviceRequest === undefined) throw new ResourceNotVisibleError();
    const access = await resolveRequestAccess(deps.pool, context, serviceRequest);
    if (!access.owner) {
      throw new ForbiddenError(COMMAND_REFUSED_MESSAGE);
    }
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const scope = commandScope({
      command: 'POST /service-requests/{id}/commands/edit',
      aggregateType: 'ServiceRequest',
      aggregateId: id,
      actorId: context.userId,
    });

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        // The edited text is fingerprinted as a hash only, never stored.
        requestFingerprint: fingerprintRequest({
          service_request_id: id,
          changes: JSON.stringify(body),
          actor_id: context.userId,
        }),
      },
      async (tx) => {
        const edited = await editServiceRequestInTx(tx, {
          tenantId: context.tenantId,
          serviceRequestId: id,
          actorId: context.userId,
          changes: {
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...(body.timing !== undefined ? { timing: body.timing } : {}),
            ...(body.meeting_place !== undefined ? { meetingPlace: body.meeting_place } : {}),
            ...(body.destination !== undefined ? { destination: body.destination } : {}),
            ...(body.needed_by_date !== undefined ? { neededByDate: body.needed_by_date } : {}),
            ...(body.needed_by_part !== undefined ? { neededByPart: body.needed_by_part } : {}),
          },
          ...(body.expected_status !== undefined ? { expectedStatus: body.expected_status } : {}),
          correlationId: String(request.id),
        });
        return {
          result: publicServiceRequest(edited),
          aggregateType: 'ServiceRequest',
          aggregateId: edited.serviceRequestId,
        };
      },
    );

    const current = await findServiceRequest(deps.pool, context.tenantId, id);
    if (current === undefined) throw new ResourceNotVisibleError();
    return {
      ...(await buildRequestDetail(deps.pool, context.tenantId, current, access)),
      replayed: run.replayed,
    };
  });

  /**
   * R19.3: the requester approves or declines the person who accepted. Approve shows them the
   * meeting place, destination and name and lets them START; decline is a release run by the
   * requester, and that helper gets an in-app notice. Strangers get 404 and the helper 403.
   */
  app.post(`${API_PREFIX}/service-requests/:id/helper-approval`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const { decision } = helperApprovalBody.parse(request.body);
    const serviceRequest = await findServiceRequest(deps.pool, context.tenantId, id);
    if (serviceRequest === undefined) throw new ResourceNotVisibleError();
    const access = await resolveRequestAccess(deps.pool, context, serviceRequest);
    if (!access.owner) {
      throw new ForbiddenError(COMMAND_REFUSED_MESSAGE);
    }
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    let declinedHelper: string | undefined;
    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: commandScope({
          command: 'POST /service-requests/{id}/helper-approval',
          aggregateType: 'ServiceRequest',
          aggregateId: id,
          actorId: context.userId,
        }),
        idempotencyKey,
        requestFingerprint: fingerprintRequest({
          service_request_id: id,
          decision,
          actor_id: context.userId,
        }),
      },
      async (tx) => {
        const decided = await decideHelperInTx(tx, {
          tenantId: context.tenantId,
          serviceRequestId: id,
          veteranUserId: context.userId,
          decision,
          correlationId: String(request.id),
        });
        if (decision === 'DECLINE') declinedHelper = decided.helperUserId;
        return {
          result: {
            ...publicServiceRequest(decided.serviceRequest),
            helper_approved: decided.serviceRequest.helperApproved,
          },
          aggregateType: 'ServiceRequest',
          aggregateId: id,
        };
      },
    );

    if (declinedHelper !== undefined) {
      try {
        await notifyHelper(deps.pool, {
          tenantId: context.tenantId,
          helperUserId: declinedHelper,
          requesterUserId: context.userId,
          serviceRequestId: id,
          reason: HELPER_DECLINED_REASON,
          dedupeKey: `helper-declined:${id}:${idempotencyKey}`,
        });
      } catch {
        request.log.warn({ service_request_id: id }, 'helper declined notice could not be queued');
      }
    }
    return { ...run.result, replayed: run.replayed };
  });

  /**
   * Round 22 F3: the requester answers "Did you get the help?" on a FULFILLED request. YES and
   * PARTLY confirm it, NO sends it back to the helper. Registered as a fixed route so it is not
   * read as a `:command`. Strangers get 404 and the helper 403, as for the requester commands.
   * After the commit the helper is told of a No or a thank-you; the notice never carries the text.
   */
  app.post(`${API_PREFIX}/service-requests/:id/commands/answer-outcome`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id } = idParams.parse(request.params);
    const body = answerOutcomeBody.parse(request.body ?? {});
    const serviceRequest = await findServiceRequest(deps.pool, context.tenantId, id);
    if (serviceRequest === undefined) throw new ResourceNotVisibleError();
    const access = await resolveRequestAccess(deps.pool, context, serviceRequest);
    if (!access.owner) {
      throw new ForbiddenError(COMMAND_REFUSED_MESSAGE);
    }
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    let helperUserId: string | undefined;
    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: commandScope({
          command: 'POST /service-requests/{id}/commands/answer-outcome',
          aggregateType: 'ServiceRequest',
          aggregateId: id,
          actorId: context.userId,
        }),
        idempotencyKey,
        // The thank-you is fingerprinted as a hash only, never stored with the command.
        requestFingerprint: fingerprintRequest({
          service_request_id: id,
          answer: body.answer,
          thanks: body.thanks ?? null,
          expected_status: body.expected_status ?? null,
          actor_id: context.userId,
        }),
      },
      async (tx) => {
        const answered = await answerOutcome(tx, {
          tenantId: context.tenantId,
          serviceRequestId: id,
          actorId: context.userId,
          answer: body.answer,
          ...(body.thanks !== undefined ? { thanks: body.thanks } : {}),
          ...(body.expected_status !== undefined ? { expectedStatus: body.expected_status } : {}),
          correlationId: String(request.id),
        });
        // Undefined across a block (R22.12): the helper is told nothing.
        helperUserId = answered.notifyHelperUserId;
        return {
          result: publicServiceRequest(answered.request),
          aggregateType: 'ServiceRequest',
          aggregateId: id,
        };
      },
    );

    // A No never carries a thank-you, so at most one notice goes out.
    const reason =
      body.answer === 'NO'
        ? OUTCOME_DISPUTED_REASON
        : body.thanks !== undefined
          ? OUTCOME_THANKED_REASON
          : undefined;
    if (helperUserId !== undefined && reason !== undefined) {
      try {
        await notifyHelper(deps.pool, {
          tenantId: context.tenantId,
          helperUserId,
          requesterUserId: context.userId,
          serviceRequestId: id,
          reason,
          dedupeKey: `${reason}:${id}:${idempotencyKey}`,
        });
      } catch {
        request.log.warn({ service_request_id: id, reason }, 'outcome notice could not be queued');
      }
    }
    return { ...run.result, replayed: run.replayed };
  });

  app.post(`${API_PREFIX}/service-requests/:id/commands/:command`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { id, command } = commandParams.parse(request.params);
    const body = commandBody.parse(request.body ?? {});
    const serviceRequest = await findServiceRequest(deps.pool, context.tenantId, id);
    if (serviceRequest === undefined) throw new ResourceNotVisibleError();
    const { fingerprint, scope } = commandIdentity(id, command, body, context.userId);
    // A release ends the helper's access, so their retry reads the stored result first
    // (API.md §7). Scope and fingerprint carry the caller's id, so it is only ever theirs.
    if (command === 'RELEASE') {
      const replay = await readCompletedReplay(deps.pool, {
        tenantId: context.tenantId,
        header: request.headers['idempotency-key'],
        commandScope: scope,
        requestFingerprint: fingerprint,
      });
      if (replay !== undefined) return { ...replay, replayed: true };
    }
    const access = await resolveRequestAccess(deps.pool, context, serviceRequest);
    // The requester runs VETERAN_COMMANDS and the accepter HOLDER_COMMANDS; nobody runs the
    // rest over HTTP (resolveRequestAccess never makes one person both).
    if (!(access.owner ? VETERAN_COMMANDS : HOLDER_COMMANDS).includes(command)) {
      throw new ForbiddenError(COMMAND_REFUSED_MESSAGE);
    }
    // Submitting is the act of requesting help; cancelling or confirming is not.
    if (access.owner && command === 'SUBMIT') await requireVerifiedVeteran(deps.pool, context);
    const actorType = actorTypeFor(access.owner);
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        requestFingerprint: fingerprint,
      },
      async (tx) => {
        if (actorType === 'USER') {
          await assertRequestHolder(tx, context, id);
        }
        const updated = await executeServiceRequestCommandInTx(
          tx,
          {
            tenantId: context.tenantId,
            serviceRequestId: id,
            command,
            actorId: context.userId,
            actorType,
            // The holder check above can go stale before the row lock; it is repeated under it.
            requireHolder: actorType === 'USER',
            // R19.3: with requireHolder, START and FULFILL also need the requester's approval.
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
            ...(body.to !== undefined ? { to: body.to } : {}),
            ...(body.expected_status !== undefined ? { expectedStatus: body.expected_status } : {}),
            ...(body.grantee_id !== undefined ? { granteeId: body.grantee_id } : {}),
            correlationId: String(request.id),
          },
          {
            disclosureGuard: async ({ tenantId, caseId, granteeId }) => {
              const parent = await findCase(tx, tenantId, caseId);
              if (parent === undefined) throw new ResourceNotVisibleError();
              await requireDisclosure(tx, {
                tenantId,
                veteranUserId: parent.veteranUserId,
                permission: 'can_share',
                scope: 'service_request_fulfillment',
                granteeType: 'SERVICE_PROVIDER',
                granteeId,
                purpose: 'service request assignment',
              });
            },
          },
        );
        return {
          result: publicServiceRequest(updated),
          aggregateType: 'ServiceRequest',
          aggregateId: updated.serviceRequestId,
        };
      },
    );

    // After the commit, tell the requester. A failed notice never undoes the release.
    if (command === 'RELEASE' && !run.replayed) {
      try {
        await notifyRequester(deps.pool, {
          tenantId: context.tenantId,
          requesterUserId: access.supportCase.veteranUserId,
          serviceRequestId: id,
          reason: REQUEST_RELEASED_REASON,
          dedupeKey: `request-released:${id}:${idempotencyKey}`,
        });
      } catch {
        request.log.warn({ service_request_id: id }, 'release notice could not be queued');
      }
    }

    return { ...run.result, replayed: run.replayed };
  });
}
