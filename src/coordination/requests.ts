/**
 * Service Request commands.
 *
 * Spec citations:
 * - SUAS-specs DISPATCH.md §1 (a Service Request is not a Case), §3 (command
 *   concurrency invariant), §4 (transitions), §5 (provider relationship),
 *   §6 (assignment concurrency), §7 (categories), §8 (consent/privacy)
 * - SUAS-specs EVENT_MODEL.md §3 (`SERVICE_REQUEST_CREATED`, `SERVICE_REQUEST_ASSIGNED`,
 *   `SERVICE_ACCEPTED`, `SERVICE_FULFILLED`, `SERVICE_REQUEST_RELEASED`)
 * - SUAS-specs CONSENT.md §3.8, §3.10-§3.11 (consent is evaluated before each
 *   external mutation that newly discloses data; reroute re-evaluates)
 */

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  decodeTimeIdCursor,
  encodeTimeIdCursor,
  pageSize,
  takePage,
  timestampText,
  type PageRequest,
} from '../db/cursor.js';
import { withTransaction, type Queryable } from '../db/transaction.js';
import { appendAuditEvent, appendDomainEvent, type DomainEventType } from '../events/index.js';
import type { JsonObject } from '../jobs/index.js';
import { findCase, CaseNotFoundError } from './cases.js';
import { closeChatThreadInTx } from './chat-threads.js';
import {
  assertNeededBy,
  NeededByIncompleteError,
  neededByPartSchema,
  pacificDate,
} from './needed-by.js';
import {
  assertServiceCategory,
  resolveRequestTransition,
  StaleRequestStateError,
  TERMINAL_REQUEST_STATUSES,
  type ServiceCategory,
  type ServiceRequestCommand,
  type ServiceRequestStatus,
} from './request-transitions.js';

export interface ServiceRequest {
  readonly serviceRequestId: string;
  readonly tenantId: string;
  readonly caseId: string;
  readonly category: ServiceCategory;
  readonly status: ServiceRequestStatus;
  readonly details: JsonObject;
  /** The user who created the request (DISPATCH.md §4 "creator"). */
  readonly createdBy: string;
  /** The helper holding this request; undefined until someone accepts, and again after a release. */
  readonly acceptedByUserId: string | undefined;
  /** The requester approved the current holder (R19.3); false with no holder. */
  readonly helperApproved: boolean;
  /** When the current holder accepted; undefined with no holder. */
  readonly acceptedAt: Date | undefined;
}

interface RequestRow {
  service_request_id: string;
  tenant_id: string;
  case_id: string;
  category: ServiceCategory;
  status: ServiceRequestStatus;
  details: JsonObject;
  created_by: string;
  accepted_by_user_id: string | null;
  accepted_at: Date | null;
  helper_approved_at: Date | null;
}

const REQUEST_COLUMNS =
  'service_request_id, tenant_id, case_id, category, status, details, created_by, accepted_by_user_id, accepted_at, helper_approved_at';

function toRequest(row: RequestRow): ServiceRequest {
  return {
    serviceRequestId: row.service_request_id,
    tenantId: row.tenant_id,
    caseId: row.case_id,
    category: row.category,
    status: row.status,
    details: row.details,
    createdBy: row.created_by,
    acceptedByUserId: row.accepted_by_user_id ?? undefined,
    helperApproved: row.helper_approved_at !== null,
    acceptedAt: row.accepted_at ?? undefined,
  };
}

export class ServiceRequestNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  readonly httpStatus = 404;

  constructor() {
    super('Resource not found.');
    this.name = 'ServiceRequestNotFoundError';
  }
}

/** Longest meeting place a request may carry. */
export const MEETING_PLACE_MAX = 200;

/** Longest destination ("going to") a ride request may carry. */
export const DESTINATION_MAX = 200;

/** Categories where the helper must know where to meet, so submit refuses without one. */
const MEETING_PLACE_REQUIRED: readonly ServiceCategory[] = ['TRANSPORTATION', 'FOOD', 'SHELTER'];

export function requiresMeetingPlace(category: ServiceCategory): boolean {
  return MEETING_PLACE_REQUIRED.includes(category);
}

/**
 * A free-text field of `details` that is present, a string, and within bounds, else null.
 * `meeting_place` and `destination` are sensitive free text: read here and returned to the
 * request's owner and accepter only. It never goes in a log, event or audit payload.
 */
export function readDetailText(details: JsonObject, key: string, max: number): string | null {
  const value = details[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' || trimmed.length > max ? null : trimmed;
}

export class MeetingPlaceRequiredError extends Error {
  readonly code = 'UNPROCESSABLE';
  readonly httpStatus = 422;

  constructor() {
    super('Say where to meet (meeting_place) before submitting this kind of request.');
    this.name = 'MeetingPlaceRequiredError';
  }
}

/** `destination` belongs to ride requests only (R8.7), so any other category refuses it. */
export class DestinationNotAllowedError extends Error {
  readonly code = 'UNPROCESSABLE';
  readonly httpStatus = 422;

  constructor() {
    super('A destination can only be given for a TRANSPORTATION request.');
    this.name = 'DestinationNotAllowedError';
  }
}

export function assertDestinationAllowed(
  category: string | null,
  destination: string | null | undefined,
): void {
  if (destination !== null && destination !== undefined && category !== 'TRANSPORTATION') {
    throw new DestinationNotAllowedError();
  }
}

/**
 * R22.2: the needed-by keys of `details` are both set or both absent and, unless `range` is
 * false, the date is within today..today + 14 in Pacific time at `now`.
 */
export function assertNeededByDetails(
  details: JsonObject,
  now: Date,
  options: { readonly range?: boolean } = {},
): void {
  const raw = details.needed_by_date;
  const parsedPart = neededByPartSchema.safeParse(details.needed_by_part);
  const date = typeof raw === 'string' ? raw : null;
  const part = parsedPart.success ? parsedPart.data : null;
  if (options.range === false) {
    if ((date === null) !== (part === null)) throw new NeededByIncompleteError();
    return;
  }
  assertNeededBy(date, part, pacificDate(now));
}

export class ClosedCaseError extends Error {
  readonly code = 'UNPROCESSABLE';
  readonly httpStatus = 422;

  constructor() {
    super('A Service Request cannot be created on a closed Case (SUAS-specs DISPATCH.md §4).');
    this.name = 'ClosedCaseError';
  }
}

export interface CreateServiceRequestInput {
  readonly tenantId: string;
  readonly caseId: string;
  readonly category: string;
  readonly createdBy: string;
  readonly actorType: 'VETERAN' | 'USER';
  readonly details?: JsonObject;
  readonly correlationId?: string;
  /** The clock for the needed-by range; tests freeze it, callers leave it out. */
  readonly now?: Date;
}

/**
 * Create a Service Request under an open Case.
 *
 * DISPATCH.md §4 requires the parent Case to exist and not be `CLOSED`, and
 * §7 rejects unknown category codes — including the reserved future ones.
 */
export async function createServiceRequest(
  tx: PoolClient,
  input: CreateServiceRequestInput,
): Promise<ServiceRequest> {
  assertServiceCategory(input.category);
  const destination = input.details?.destination;
  assertDestinationAllowed(input.category, typeof destination === 'string' ? destination : null);
  assertNeededByDetails(input.details ?? {}, input.now ?? new Date());

  const parent = await findCase(tx, input.tenantId, input.caseId);
  if (parent === undefined) throw new CaseNotFoundError();
  if (parent.status === 'CLOSED') throw new ClosedCaseError();

  const serviceRequestId = randomUUID();
  const result = await tx.query<RequestRow>(
    `INSERT INTO service_requests
       (service_request_id, tenant_id, case_id, category, details, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${REQUEST_COLUMNS}`,
    [
      serviceRequestId,
      input.tenantId,
      input.caseId,
      input.category,
      JSON.stringify(input.details ?? {}),
      input.createdBy,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Service request insert returned no row.');

  await appendDomainEvent(tx, {
    eventType: 'SERVICE_REQUEST_CREATED',
    aggregateType: 'ServiceRequest',
    aggregateId: serviceRequestId,
    tenantId: input.tenantId,
    actorType: input.actorType,
    actorId: input.createdBy,
    payload: { case_id: input.caseId, category: input.category },
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });

  return toRequest(row);
}

export async function findServiceRequest(
  db: Queryable,
  tenantId: string,
  serviceRequestId: string,
): Promise<ServiceRequest | undefined> {
  const result = await db.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM service_requests
     WHERE tenant_id = $1 AND service_request_id = $2`,
    [tenantId, serviceRequestId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRequest(row);
}

/**
 * Evaluated before an `ASSIGN` that puts veteran data in front of a third party.
 *
 * DISPATCH.md §8 and CONSENT.md §3.8: the basis is evaluated at call time, and
 * §3.10-§3.11 make a reroute a fresh disclosure decision rather than a reuse of
 * the previous one.
 */
export type DisclosureGuard = (params: {
  tenantId: string;
  serviceRequestId: string;
  caseId: string;
  granteeId: string;
}) => Promise<void>;

export interface ServiceRequestCommandInput {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  readonly command: ServiceRequestCommand;
  readonly actorId: string;
  readonly actorType: 'VETERAN' | 'USER' | 'SERVICE_PROVIDER' | 'SYSTEM';
  readonly reason?: string;
  /** Required when the command has more than one documented target. */
  readonly to?: ServiceRequestStatus;
  readonly expectedStatus?: ServiceRequestStatus;
  /** Grantee receiving the disclosure, for an externally disclosing edge. */
  readonly granteeId?: string;
  /** The actor must be the request's current holder, checked under the row lock (§3 rule 1). */
  readonly requireHolder?: boolean;
  /**
   * RELEASE run by the requester to decline the helper (R19.3, `decideHelperInTx` only): the
   * actor is the Veteran, not the holder. The caller has checked the actor owns the request.
   */
  readonly releasedByRequester?: boolean;
  readonly correlationId?: string;
}

/** Commands a peer holder may run only after the requester approves them (R19.3). */
const APPROVAL_GATED_COMMANDS: readonly ServiceRequestCommand[] = ['START', 'FULFILL'];

/**
 * The requester has not approved the helper yet (R19.3, D-069): the holder ran START or FULFILL,
 * or either side opened the chat, which waits for the approval too.
 */
export class HelperNotApprovedError extends Error {
  readonly code = 'HELPER_NOT_APPROVED';
  readonly httpStatus = 409;

  constructor(message = 'Wait for the person who asked for help to approve you before you start.') {
    super(message);
    this.name = 'HelperNotApprovedError';
  }
}

/** DISPATCH.md §4: commands whose only actor is the System (EXPIRE, §14.6). */
const SYSTEM_ONLY_COMMANDS: readonly ServiceRequestCommand[] = ['EXPIRE'];

/** A user sent a command that only the System runs. */
export class SystemOnlyCommandError extends Error {
  readonly code = 'FORBIDDEN';
  readonly httpStatus = 403;

  constructor(command: ServiceRequestCommand) {
    super(`"${command}" is run only by the System (SUAS-specs DISPATCH.md §4, §14.6).`);
    this.name = 'SystemOnlyCommandError';
  }
}

/**
 * The Domain Event each command emits, per the DISPATCH.md §4 table (EVENT_MODEL.md §3). Edges
 * not listed emit none. Payloads are ids only: request text never enters an event.
 */
const COMMAND_DOMAIN_EVENTS: Partial<Record<ServiceRequestCommand, DomainEventType>> = {
  ASSIGN: 'SERVICE_REQUEST_ASSIGNED',
  ACCEPT: 'SERVICE_ACCEPTED',
  FULFILL: 'SERVICE_FULFILLED',
  RELEASE: 'SERVICE_REQUEST_RELEASED',
};

/**
 * The only commands the person who accepted may run (R19.5, released in 0.12.0). The other
 * assigned-actor edges (ESCALATE, ASSIGN, MARK_UNFULFILLABLE, ...) stay for the System.
 */
export const HOLDER_COMMANDS: readonly ServiceRequestCommand[] = [
  'START',
  'FULFILL',
  'CLOSE',
  'RELEASE',
];

/** One refusal text for every role, so a 403 does not tell the caller which role they have. */
export const COMMAND_REFUSED_MESSAGE = "You can't do that on this request.";

/** The request's holder, acting as anyone but the System, sent a command outside HOLDER_COMMANDS. */
export class HolderCommandRefusedError extends Error {
  readonly code = 'FORBIDDEN';
  readonly httpStatus = 403;

  constructor() {
    super(COMMAND_REFUSED_MESSAGE);
    this.name = 'HolderCommandRefusedError';
  }
}

/** The actor does not hold this request (checked under the request row lock). */
export class NotRequestHolderError extends Error {
  readonly code = 'FORBIDDEN';
  readonly httpStatus = 403;

  constructor() {
    super(COMMAND_REFUSED_MESSAGE);
    this.name = 'NotRequestHolderError';
  }
}

export class DisclosureGuardRequiredError extends Error {
  readonly code = 'CONSENT_DENIED';
  readonly httpStatus = 403;

  constructor() {
    super(
      'This transition discloses veteran data outside SUAS and no consent evaluation was ' +
        'supplied, so it is refused (SUAS-specs DISPATCH.md §8; CONSENT.md §3.8).',
    );
    this.name = 'DisclosureGuardRequiredError';
  }
}

/**
 * Execute a documented Service Request transition inside an existing transaction.
 * Prefer {@link executeServiceRequestCommand} unless the caller already owns a tx
 * (for example HTTP idempotency wrapping).
 */
export async function executeServiceRequestCommandInTx(
  tx: Queryable,
  input: ServiceRequestCommandInput,
  deps: { disclosureGuard?: DisclosureGuard } = {},
): Promise<ServiceRequest> {
  const locked = await tx.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM service_requests
     WHERE tenant_id = $1 AND service_request_id = $2
     FOR UPDATE`,
    [input.tenantId, input.serviceRequestId],
  );
  const row = locked.rows[0];
  if (row === undefined) throw new ServiceRequestNotFoundError();
  const request = toRequest(row);

  if (SYSTEM_ONLY_COMMANDS.includes(input.command) && input.actorType !== 'SYSTEM') {
    throw new SystemOnlyCommandError(input.command);
  }

  // R19.5 for every caller, not only the HTTP route: the holder runs HOLDER_COMMANDS alone.
  // System work (expiry, jobs) is exempt; the requester is never the holder (OwnRequestError).
  if (
    input.actorType !== 'SYSTEM' &&
    request.acceptedByUserId === input.actorId &&
    !HOLDER_COMMANDS.includes(input.command)
  ) {
    throw new HolderCommandRefusedError();
  }

  if (input.expectedStatus !== undefined && request.status !== input.expectedStatus) {
    throw new StaleRequestStateError(input.expectedStatus, request.status);
  }

  // Under the row lock: only the current holder runs a holder command, even if the route's
  // earlier check went stale (a release and re-accept by someone else in between). A System
  // release (the R19.3 approval timeout) and a requester's decline have no holder actor.
  const holderRelease =
    input.command === 'RELEASE' &&
    input.releasedByRequester !== true &&
    input.actorType !== 'SYSTEM';
  if (
    (holderRelease || input.requireHolder === true) &&
    request.acceptedByUserId !== input.actorId
  ) {
    throw new NotRequestHolderError();
  }
  // Under the same lock, so a decline and re-accept cannot slip an old approval through.
  if (
    input.requireHolder === true &&
    APPROVAL_GATED_COMMANDS.includes(input.command) &&
    !request.helperApproved
  ) {
    throw new HelperNotApprovedError();
  }

  const transition = resolveRequestTransition(input.command, request.status, {
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });

  // Submitting puts the request on the helper list, so it needs a meeting place first.
  if (
    input.command === 'SUBMIT' &&
    requiresMeetingPlace(request.category) &&
    readDetailText(request.details, 'meeting_place', MEETING_PLACE_MAX) === null
  ) {
    throw new MeetingPlaceRequiredError();
  }

  // CONSENT.md §3.10: evaluated before the mutation commits, every time — a
  // previous assignment never carries authority forward to a new one.
  if (transition.mayDiscloseExternally) {
    if (deps.disclosureGuard === undefined) {
      throw new DisclosureGuardRequiredError();
    }
    await deps.disclosureGuard({
      tenantId: input.tenantId,
      serviceRequestId: input.serviceRequestId,
      caseId: request.caseId,
      granteeId: input.granteeId ?? 'unspecified',
    });
  }

  // One terminal list for the state machine and the helper counts (DISPATCH.md §4).
  const terminal = TERMINAL_REQUEST_STATUSES.includes(transition.to);
  // A release hands the request back: the holder and the widening go. submitted_at is kept,
  // so the 72-hour expiry clock keeps running from the first submit (R8.4, R8.5, D-061).
  const released = input.command === 'RELEASE';
  const updated = await tx.query<RequestRow>(
    `UPDATE service_requests
       SET status = $3::suas_service_request_status,
           updated_at = now(),
           status_reason = COALESCE($4, status_reason),
           submitted_at = CASE WHEN $3::text = 'SUBMITTED' AND NOT $6::boolean THEN now() ELSE submitted_at END,
           terminal_at = CASE WHEN $5::boolean THEN now() ELSE terminal_at END,
           accepted_by_user_id = CASE WHEN $6::boolean THEN NULL ELSE accepted_by_user_id END,
           accepted_at = CASE WHEN $6::boolean THEN NULL ELSE accepted_at END,
           helper_approved_at = CASE WHEN $6::boolean THEN NULL ELSE helper_approved_at END,
           widened_at = CASE WHEN $6::boolean THEN NULL ELSE widened_at END
     WHERE tenant_id = $1 AND service_request_id = $2
     RETURNING ${REQUEST_COLUMNS}`,
    [
      input.tenantId,
      input.serviceRequestId,
      transition.to,
      input.reason ?? null,
      terminal,
      released,
    ],
  );
  const updatedRow = updated.rows[0];
  if (updatedRow === undefined) throw new ServiceRequestNotFoundError();

  const eventType = COMMAND_DOMAIN_EVENTS[input.command];
  if (eventType !== undefined) {
    await appendDomainEvent(tx, {
      eventType,
      aggregateType: 'ServiceRequest',
      aggregateId: input.serviceRequestId,
      tenantId: input.tenantId,
      actorType: input.actorType,
      actorId: input.actorId,
      payload: {
        case_id: request.caseId,
        category: request.category,
        ...(input.command === 'ASSIGN' && input.granteeId !== undefined
          ? { grantee_id: input.granteeId }
          : {}),
      },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
  }

  if (released) {
    await closeChatThreadInTx(tx, {
      tenantId: input.tenantId,
      serviceRequestId: input.serviceRequestId,
    });
    // The release is also an Audit Event (DISPATCH.md §14.7; EVENT_MODEL.md §4). Ids only:
    // the reason is free text and stays on the request (status_reason).
    await appendAuditEvent(tx, {
      eventType: 'SERVICE_REQUEST_RELEASED',
      action: 'RELEASE_SERVICE_REQUEST',
      targetType: 'ServiceRequest',
      targetId: input.serviceRequestId,
      aggregateType: 'ServiceRequest',
      aggregateId: input.serviceRequestId,
      tenantId: input.tenantId,
      actorType: input.actorType,
      actorId: input.actorId,
      payload: {
        case_id: request.caseId,
        category: request.category,
        // A System actor id names a job, not a user.
        ...(input.actorType === 'SYSTEM' ? {} : { released_by_user_id: input.actorId }),
      },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
  }

  // R19.1 (released in 0.12.0, amends D-061): cancelling a held request ends the helper's chat and
  // request access; the case wrap-up stays theirs. The payload is the case and helper ids only.
  if (input.command === 'CANCEL' && request.acceptedByUserId !== undefined) {
    await closeChatThreadInTx(tx, {
      tenantId: input.tenantId,
      serviceRequestId: input.serviceRequestId,
    });
    await appendAuditEvent(tx, {
      eventType: 'SERVICE_REQUEST_CANCELLED',
      action: 'CANCEL_SERVICE_REQUEST',
      targetType: 'ServiceRequest',
      targetId: input.serviceRequestId,
      aggregateType: 'ServiceRequest',
      aggregateId: input.serviceRequestId,
      tenantId: input.tenantId,
      actorType: input.actorType,
      actorId: input.actorId,
      payload: { case_id: request.caseId, accepted_by_user_id: request.acceptedByUserId },
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
  }

  return toRequest(updatedRow);
}

/** Statuses in which a Service Request is still waiting for someone to accept it. */
export const PEER_ACCEPTABLE: readonly ServiceRequestStatus[] = [
  'SUBMITTED',
  'TRIAGED',
  'MATCHING',
];

/**
 * Peer accept: the one transition that takes a waiting request straight to `ACCEPTED`.
 *
 * V1_PROJECT_PLAN.md §2.1 "Peer flow": the person who accepts is a signed-in peer, not an
 * outside provider. DISPATCH.md §4 reaches `ACCEPTED` only through `ASSIGN`, which
 * discloses the Veteran's data to a SERVICE_PROVIDER and so needs a consent evaluation.
 * A peer accept discloses nothing outside SUAS to a provider, so it is its own explicit path
 * rather than a relaxed `ASSIGN`: the generic command table and its consent guard are
 * untouched, and every other caller of `ASSIGN` is still checked.
 *
 * It records the accepter on the request (`accepted_by_user_id`): the helper holds this
 * one request, not the Veteran's case. Runs in the accept transaction, after the case row
 * lock, so the request, the case and the chat thread move together. It adds an Audit Event
 * with ids only (the released Domain Event catalog has no peer-accept event, and the
 * request text never goes into an event payload). A request that is no longer waiting
 * (cancelled, already accepted, past matching) reads as not found, as an accept always has.
 */
export async function peerAcceptRequestInTx(
  tx: Queryable,
  input: {
    readonly tenantId: string;
    readonly serviceRequestId: string;
    readonly actorId: string;
    readonly correlationId?: string;
  },
): Promise<ServiceRequest> {
  const locked = await tx.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM service_requests
     WHERE tenant_id = $1 AND service_request_id = $2
     FOR UPDATE`,
    [input.tenantId, input.serviceRequestId],
  );
  const row = locked.rows[0];
  if (
    row === undefined ||
    row.accepted_by_user_id !== null ||
    !PEER_ACCEPTABLE.includes(row.status)
  ) {
    throw new ServiceRequestNotFoundError();
  }

  const updated = await tx.query<RequestRow>(
    `UPDATE service_requests
        SET status = 'ACCEPTED', accepted_by_user_id = $3, accepted_at = now(),
            helper_approved_at = NULL, updated_at = now()
      WHERE tenant_id = $1 AND service_request_id = $2
      RETURNING ${REQUEST_COLUMNS}`,
    [input.tenantId, input.serviceRequestId, input.actorId],
  );
  const updatedRow = updated.rows[0];
  if (updatedRow === undefined) throw new ServiceRequestNotFoundError();

  await appendAuditEvent(tx, {
    eventType: 'SERVICE_REQUEST_PEER_ACCEPTED',
    action: 'PEER_ACCEPT_SERVICE_REQUEST',
    targetType: 'ServiceRequest',
    targetId: input.serviceRequestId,
    aggregateType: 'ServiceRequest',
    aggregateId: input.serviceRequestId,
    tenantId: input.tenantId,
    actorType: 'USER',
    actorId: input.actorId,
    payload: { case_id: row.case_id, category: row.category, from_status: row.status },
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });

  return toRequest(updatedRow);
}

/**
 * Execute a documented Service Request transition.
 *
 * DISPATCH.md §3.1: the expected current state is validated inside the same
 * atomic write that performs the transition, so concurrent incompatible commands
 * yield one winner and the loser writes nothing.
 */
export async function executeServiceRequestCommand(
  pool: Pool,
  input: ServiceRequestCommandInput,
  deps: { disclosureGuard?: DisclosureGuard } = {},
): Promise<ServiceRequest> {
  return withTransaction(pool, (tx) => executeServiceRequestCommandInTx(tx, input, deps));
}

/**
 * A case's requests as an API.md §5 keyset page, newest first. `heldBy` narrows the list to
 * the requests that one helper accepted, so a helper never learns about the Veteran's other
 * requests.
 */
export async function listCaseServiceRequestPage(
  db: Queryable,
  tenantId: string,
  caseId: string,
  page: PageRequest & { readonly heldBy?: string | undefined } = {},
): Promise<{ requests: ServiceRequest[]; nextCursor: string | undefined }> {
  const limit = pageSize(page.limit);
  const values: unknown[] = [tenantId, caseId, page.heldBy ?? null];
  let cursorCondition = '';
  if (page.cursor !== undefined) {
    const { at, id } = decodeTimeIdCursor(page.cursor);
    values.push(at, id);
    cursorCondition = 'AND (created_at, service_request_id) < ($4::timestamptz, $5::uuid)';
  }
  values.push(limit + 1);
  const result = await db.query<RequestRow & { created_at_key: string }>(
    `SELECT ${REQUEST_COLUMNS}, ${timestampText('created_at')} AS created_at_key
     FROM service_requests
     WHERE tenant_id = $1 AND case_id = $2
       AND ($3::uuid IS NULL OR accepted_by_user_id = $3::uuid) ${cursorCondition}
     ORDER BY created_at DESC, service_request_id DESC
     LIMIT $${values.length}`,
    values,
  );
  const { rows, nextCursor } = takePage(result.rows, limit, (row) =>
    encodeTimeIdCursor({ at: row.created_at_key, id: row.service_request_id }),
  );
  return { requests: rows.map(toRequest), nextCursor };
}

/** The newest `limit` requests of a case, for the seed CLIs. */
export async function listCaseServiceRequests(
  db: Queryable,
  tenantId: string,
  caseId: string,
  limit = 50,
): Promise<ServiceRequest[]> {
  return (await listCaseServiceRequestPage(db, tenantId, caseId, { limit })).requests;
}

/**
 * When the requester confirmed a request in the case's current resolution cycle, or
 * undefined if they did not. The cycle starts at the latest Settlement, so an old
 * confirmation from before a reopen does not count. A case with no Settlement yet is in
 * its first cycle, so every confirmation counts.
 *
 * `CLOSED` is reachable only from `CONFIRMED` (DISPATCH.md §4) and only the requester runs
 * `CONFIRM`, so either status is the requester's confirmation. No confirmation time is stored,
 * so the time returned is the best one on record: `updated_at` for a request still CONFIRMED
 * (exact), and `terminal_at` for a CLOSED one (when it was closed, never before the
 * confirmation). The earliest such time is returned.
 */
export async function findRequesterConfirmation(
  db: Queryable,
  tenantId: string,
  caseId: string,
): Promise<{ readonly confirmedAt: Date } | undefined> {
  const result = await db.query<{ confirmed_at: Date | null }>(
    `SELECT min(t.at) AS confirmed_at
       FROM (
         SELECT CASE WHEN r.status = 'CONFIRMED' THEN r.updated_at ELSE r.terminal_at END AS at
           FROM service_requests r
          WHERE r.tenant_id = $1 AND r.case_id = $2 AND r.status IN ('CONFIRMED', 'CLOSED')
       ) t
      WHERE t.at > COALESCE(
        (SELECT max(settled_at) FROM settlements WHERE tenant_id = $1 AND case_id = $2),
        '-infinity'::timestamptz)`,
    [tenantId, caseId],
  );
  const confirmedAt = result.rows[0]?.confirmed_at;
  return confirmedAt === null || confirmedAt === undefined ? undefined : { confirmedAt };
}
