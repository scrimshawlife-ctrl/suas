/**
 * Intake Assistant, Service Request Drafts and the plain request form.
 *
 * Plan citations: V1_PROJECT_PLAN.md §2.1 (Intake Assistant, Service Request
 * Draft, plain form always available), §4.3 F3, F12. AGENTS.md rule 14: the model
 * only proposes a draft; a Service Request exists only after the Veteran's submit.
 * SUAS-specs API.md §4 (server-derived tenant and actor), §6 (errors), §7
 * (Idempotency-Key on consequential commands).
 *
 * Every route is the Veteran's own, so each calls `requireVerifiedVeteran` right
 * after `authenticate`. Intake text is read from request bodies and handed to the
 * inference port and the draft table only: it is never logged, never put in an
 * idempotency fingerprint or stored result, and never returned except to its owner.
 *
 * The meeting place is different in one way: it is saved on the draft and then in the
 * Service Request's `details` (same database), and the plain form's idempotency
 * fingerprint includes it as a SHA-256 hash. It is not in any stored command result
 * (draft submit stores ids only and re-reads the draft for its response),
 * and it is never logged, listed, or put in an event or audit payload.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SafetyCopyMode } from '../../config/index.js';
import type { RouteContext } from '../route-context.js';
import { authenticate } from '../authenticate.js';
import { enforceRateLimit, rateLimitSubject } from '../../auth/index.js';
import type { AuthContext } from '../../authz/index.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { requireCounty, requireVerifiedVeteran } from '../../identity/veteran-gate.js';
import {
  EMPTY_DRAFT_FIELDS,
  NOT_AVAILABLE_NOTICE,
  runIntakeAssistant,
  type IntakeResource,
  type IntakeRun,
  type NeededBySource,
} from '../../intake/assistant.js';
import {
  createDraft,
  INTAKE_TEXT_TOTAL_MAX,
  draftDetails,
  DraftNotEditableError,
  DraftTooLongError,
  findOwnedDraft,
  saveDraftContent,
  type ServiceRequestDraft,
} from '../../intake/drafts.js';
import { INTAKE_TURN_RATE_LIMIT } from '../../intake/limits.js';
import { createDatabaseIntakeHost } from '../../intake/resource-search.js';
import { createSubmittedRequestInTx, submitDraftInTx } from '../../intake/submit.js';
import {
  assertDestinationAllowed,
  DESTINATION_MAX,
  MEETING_PLACE_MAX,
  NeededByIncompleteError,
  neededByDateSchema,
  neededByPartSchema,
  pacificDate,
} from '../../coordination/index.js';
import {
  draftDetailsInput,
  INTAKE_CATEGORIES,
  SUMMARY_MAX,
  TIMING_MAX,
} from '../../intake/tools.js';
import type { ModelInferencePort } from '../../inference/index.js';
import { commandScope, fingerprintRequest, runIdempotentCommand } from '../../idempotency/index.js';
import { API_PREFIX } from '../../release/pins.js';
import { crisisNotice } from '../../ui/safety.js';

export interface IntakeRouteDeps extends RouteContext {
  readonly modelInference: ModelInferencePort;
  /** Picks the crisis notice, as for `GET /immediate-resources` (D-012). */
  readonly safetyCopyMode: SafetyCopyMode;
  /** `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled`: the model may propose needed-by (R22.3). */
  readonly neededByExtraction: boolean;
  /** `SUAS_INTAKE_NEEDED_BY_READER=enabled`: the reader proposes it instead (R22.17). */
  readonly neededByReader: boolean;
}

/** One Veteran message. The bound keeps a prompt, and a stored draft, small. */
export const INTAKE_MESSAGE_MAX = 2_000;

const idParams = z.object({ id: z.string().uuid() });
const messageBody = z.object({ text: z.string().trim().min(1).max(INTAKE_MESSAGE_MAX) }).strict();
const editBody = z
  .object({
    category: z.enum(INTAKE_CATEGORIES).optional(),
    summary: z.string().trim().min(1).max(SUMMARY_MAX).optional(),
    timing: z.string().trim().min(1).max(TIMING_MAX).nullable().optional(),
    meeting_place: z.string().trim().min(1).max(MEETING_PLACE_MAX).nullable().optional(),
    destination: z.string().trim().min(1).max(DESTINATION_MAX).nullable().optional(),
    needed_by_date: neededByDateSchema.nullable().optional(),
    needed_by_part: neededByPartSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'Provide at least one field.' });
const requestFormBody = draftDetailsInput.extend({ category: z.enum(INTAKE_CATEGORIES) }).strict();

/** Where a client goes when the assistant cannot answer. Always available. */
const REQUEST_FORM = { method: 'POST', path: `${API_PREFIX}/service-requests` } as const;

function draftView(draft: ServiceRequestDraft) {
  return {
    draft_id: draft.draftId,
    status: draft.status,
    category: draft.fields.category,
    summary: draft.fields.summary,
    timing: draft.fields.timing,
    meeting_place: draft.fields.meetingPlace,
    destination: draft.fields.destination,
    needed_by_date: draft.fields.neededByDate,
    needed_by_part: draft.fields.neededByPart,
    service_request_id: draft.serviceRequestId ?? null,
    created_at: draft.createdAt.toISOString(),
    updated_at: draft.updatedAt.toISOString(),
    submitted_at: draft.submittedAt?.toISOString() ?? null,
  };
}

function resourceView(resource: IntakeResource) {
  return {
    resource_id: resource.resourceId,
    service_name: resource.serviceName,
    category: resource.category,
    counties: [...resource.counties],
    hours: resource.hours,
    cost: resource.cost,
    contact_method: resource.contactMethod,
    contact_method_kind: resource.contactMethodKind,
    contacts: resource.contacts.map((contact) => ({ kind: contact.kind, value: contact.value })),
    area: resource.area,
    verified_at: resource.verifiedAt,
    freshness: resource.freshness,
    stale_warning: resource.staleWarning,
  };
}

/** A turn that stores nothing: the model did not answer, or was never asked (crisis). */
function storesNothing(run: IntakeRun): boolean {
  return run.outcome === 'FALLBACK_FORM' || run.outcome === 'CRISIS_SUPPORT';
}

function turnView(run: IntakeRun, draft: ServiceRequestDraft | undefined, mode: SafetyCopyMode) {
  const crisis = run.outcome === 'CRISIS_SUPPORT';
  return {
    outcome: run.outcome,
    assistant_message: storesNothing(run) || run.assistantText === '' ? null : run.assistantText,
    not_available_yet: run.notAvailableYet,
    notice: crisis ? crisisNotice(mode) : run.notAvailableYet ? NOT_AVAILABLE_NOTICE : null,
    draft: draft === undefined ? null : draftView(draft),
    resources: run.resources.map(resourceView),
    request_form: storesNothing(run) ? REQUEST_FORM : null,
  };
}

export function registerIntakeRoutes(app: FastifyInstance, deps: IntakeRouteDeps): void {
  // The reader wins when both are on (R22.17 (e)).
  const source: NeededBySource | undefined = deps.neededByReader
    ? 'reader'
    : deps.neededByExtraction
      ? 'model'
      : undefined;
  // Read per turn, so "today" is the Pacific date when the Veteran writes.
  const neededBy = () =>
    source === undefined ? {} : { neededBy: { today: pacificDate(new Date()), source } };

  // R19.9 (D-073, released in 0.12.0): each turn that reaches the model spends one of the
  // Veteran's own budget; crisis turns and the plain-form fallback never do (see `beforeModel`).
  const spendTurn = (context: AuthContext) => () =>
    enforceRateLimit(
      deps.pool,
      INTAKE_TURN_RATE_LIMIT,
      rateLimitSubject(
        deps.sessionSecret,
        INTAKE_TURN_RATE_LIMIT.bucket,
        `${context.tenantId}:${context.userId}`,
      ),
    );

  /** Whether to show the assistant or go straight to the plain form. */
  app.get(`${API_PREFIX}/intake/status`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    return { assistant_available: deps.modelInference.isAvailable(), request_form: REQUEST_FORM };
  });

  /** First message: runs the assistant and, when it answers, stores a new draft. */
  app.post(`${API_PREFIX}/intake/drafts`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    const body = messageBody.parse(request.body);

    const run = await runIntakeAssistant(
      deps.modelInference,
      createDatabaseIntakeHost(deps.pool, context.tenantId),
      {
        intakeText: body.text,
        draft: EMPTY_DRAFT_FIELDS,
        beforeModel: spendTurn(context),
        ...neededBy(),
      },
    );
    // The model did not answer, or crisis copy comes first: store nothing, offer the form.
    if (storesNothing(run)) return turnView(run, undefined, deps.safetyCopyMode);

    const draft = await createDraft(deps.pool, {
      draftId: randomUUID(),
      tenantId: context.tenantId,
      userId: context.userId,
      intakeText: body.text,
      fields: run.draft,
      lastAssistantMessage: run.assistantText === '' ? null : run.assistantText,
      ...(run.proposal !== null ? { modelFields: run.proposal } : {}),
    });
    return reply.status(201).send(turnView(run, draft, deps.safetyCopyMode));
  });

  /** A follow-up message on a draft that is still open. */
  app.post(`${API_PREFIX}/intake/drafts/:id/messages`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    const { id } = idParams.parse(request.params);
    const body = messageBody.parse(request.body);
    const draft = await findOwnedDraft(deps.pool, context.tenantId, context.userId, id);
    if (draft.status !== 'DRAFT') throw new DraftNotEditableError();
    const intakeText = `${draft.intakeText}\n\n${body.text}`;
    if (intakeText.length > INTAKE_TEXT_TOTAL_MAX) throw new DraftTooLongError();

    const run = await runIntakeAssistant(
      deps.modelInference,
      createDatabaseIntakeHost(deps.pool, context.tenantId),
      {
        intakeText,
        draft: draft.fields,
        beforeModel: spendTurn(context),
        ...neededBy(),
        // R18.4 (released in SUAS-specs 0.11.0): model text only; never returned or logged.
        ...(draft.lastAssistantMessage !== null
          ? { lastAssistantMessage: draft.lastAssistantMessage }
          : {}),
      },
    );
    if (storesNothing(run)) return turnView(run, draft, deps.safetyCopyMode);

    // The model call is slow: save only if no other message or edit landed meanwhile (409).
    const saved = await saveDraftContent(
      deps.pool,
      draft,
      {
        fields: run.draft,
        intakeText,
        lastAssistantMessage: run.assistantText === '' ? null : run.assistantText,
        // R22.4: only a turn that drafted replaces the proposal; the Veteran's PATCH never does.
        ...(run.proposal !== null ? { modelFields: run.proposal } : {}),
      },
      { ifUnchanged: true },
    );
    return turnView(run, saved, deps.safetyCopyMode);
  });

  app.get(`${API_PREFIX}/intake/drafts/:id`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    const { id } = idParams.parse(request.params);
    const draft = await findOwnedDraft(deps.pool, context.tenantId, context.userId, id);
    return { ...draftView(draft), intake_text: draft.intakeText };
  });

  /** The Veteran edits the draft by hand. Only the reviewed fields can change. */
  app.patch(`${API_PREFIX}/intake/drafts/:id`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    const { id } = idParams.parse(request.params);
    const body = editBody.parse(request.body);
    const draft = await findOwnedDraft(deps.pool, context.tenantId, context.userId, id);
    const fields = {
      category: body.category ?? draft.fields.category,
      summary: body.summary ?? draft.fields.summary,
      timing: body.timing === undefined ? draft.fields.timing : body.timing,
      meetingPlace:
        body.meeting_place === undefined ? draft.fields.meetingPlace : body.meeting_place,
      destination: body.destination === undefined ? draft.fields.destination : body.destination,
      neededByDate:
        body.needed_by_date === undefined ? draft.fields.neededByDate : body.needed_by_date,
      neededByPart:
        body.needed_by_part === undefined ? draft.fields.neededByPart : body.needed_by_part,
    };
    assertDestinationAllowed(fields.category, fields.destination);
    // The pair only, not the range: a draft whose date has passed stays correctable (R22.2).
    if ((fields.neededByDate === null) !== (fields.neededByPart === null)) {
      throw new NeededByIncompleteError();
    }
    const saved = await saveDraftContent(deps.pool, draft, { fields });
    return draftView(saved);
  });

  /** Submitting creates the Service Request. The only way a draft becomes one. */
  app.post(`${API_PREFIX}/intake/drafts/:id/submit`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    await requireCounty(deps.pool, context);
    const { id } = idParams.parse(request.params);
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const scope = commandScope({
      command: 'POST /intake/drafts/{id}/submit',
      aggregateType: 'ServiceRequestDraft',
      aggregateId: id,
      actorId: context.userId,
    });

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        // The draft id alone identifies the command; the text is never fingerprinted.
        requestFingerprint: fingerprintRequest({ draft_id: id, actor_id: context.userId }),
      },
      async (tx) => {
        const submitted = await submitDraftInTx(tx, {
          tenantId: context.tenantId,
          userId: context.userId,
          draftId: id,
          correlationId: String(request.id),
        });
        // Ids and status only: the draft text (summary, meeting place, destination) is never
        // stored in the idempotency record (DISPATCH.md §13.4, §14.9), so it is re-read below.
        return {
          result: {
            service_request: {
              service_request_id: submitted.serviceRequest.serviceRequestId,
              case_id: submitted.serviceRequest.caseId,
              category: submitted.serviceRequest.category,
              status: submitted.serviceRequest.status,
            },
          },
          aggregateType: 'ServiceRequest',
          aggregateId: submitted.serviceRequest.serviceRequestId,
        };
      },
    );
    const draft = await findOwnedDraft(deps.pool, context.tenantId, context.userId, id);
    const body = { ...run.result, draft: draftView(draft), replayed: run.replayed };
    return run.replayed ? body : reply.status(201).send(body);
  });

  /**
   * The plain request form: same result as a submitted draft, with no model. The
   * client shows it whenever the assistant is unavailable or fails.
   */
  app.post(`${API_PREFIX}/service-requests`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    await requireVerifiedVeteran(deps.pool, context);
    await requireCounty(deps.pool, context);
    const body = requestFormBody.parse(request.body);
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const details = draftDetails({
      category: body.category,
      summary: body.summary,
      timing: body.timing ?? null,
      meetingPlace: body.meeting_place ?? null,
      destination: body.destination ?? null,
      neededByDate: body.needed_by_date ?? null,
      neededByPart: body.needed_by_part ?? null,
    });
    const scope = commandScope({
      command: 'POST /service-requests',
      aggregateType: 'User',
      aggregateId: context.userId,
      actorId: context.userId,
    });

    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: scope,
        idempotencyKey,
        requestFingerprint: fingerprintRequest({
          category: body.category,
          details: JSON.stringify(details),
          actor_id: context.userId,
        }),
      },
      async (tx) => {
        const created = await createSubmittedRequestInTx(tx, {
          tenantId: context.tenantId,
          veteranUserId: context.userId,
          category: body.category,
          details: details,
          correlationId: String(request.id),
        });
        return {
          result: {
            service_request_id: created.serviceRequestId,
            case_id: created.caseId,
            category: created.category,
            status: created.status,
          },
          aggregateType: 'ServiceRequest',
          aggregateId: created.serviceRequestId,
        };
      },
    );
    if (!run.replayed) return reply.status(201).send({ ...run.result, replayed: false });
    return { ...run.result, replayed: true };
  });
}
