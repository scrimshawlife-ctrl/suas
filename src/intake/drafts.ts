/**
 * Service Request Draft storage (table `service_request_drafts`, migration 0013).
 *
 * V1_PROJECT_PLAN.md §2.1: the Intake Assistant produces a draft; the Veteran
 * reviews, edits and submits it. `intake_text` is what the Veteran typed. It is a
 * plain column protected by database encryption at rest only, so it is read and
 * written here and nowhere else, and must never be logged or copied into a Service
 * Request, an event payload or an error message.
 *
 * `meeting_place` and `destination` (in `details`) are sensitive free text too, but it is meant to move:
 * submit copies it, with the summary and timing, into the Service Request's `details`
 * in the same database, where the requester and the accepter read it. It must still
 * never be logged, listed, or put in an event or audit payload.
 */

import { ResourceNotVisibleError } from '../authz/index.js';
import { readNeededBy } from '../coordination/index.js';
import type { Queryable } from '../db/index.js';
import type { JsonObject } from '../jobs/index.js';
import type { IntakeDraftFields } from './assistant.js';
import { isIntakeCategory, type IntakeCategory } from './tools.js';

export type DraftStatus = 'DRAFT' | 'SUBMITTED' | 'DISCARDED';

export interface ServiceRequestDraft {
  readonly draftId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly status: DraftStatus;
  readonly fields: IntakeDraftFields;
  /** The Intake Assistant's last proposal; null before migration 0030 or any turn (R22.4). */
  readonly modelFields: IntakeDraftFields | null;
  readonly intakeText: string;
  /** What the assistant last told the Veteran, read with the next message (R18.4). */
  readonly lastAssistantMessage: string | null;
  readonly serviceRequestId: string | undefined;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly submittedAt: Date | undefined;
  /** Row version (Postgres `xmin`) for compare-and-set saves. Never sent to a client. */
  readonly rowVersion: string;
}

interface DraftRow {
  draft_id: string;
  tenant_id: string;
  user_id: string;
  status: DraftStatus;
  category: IntakeCategory | null;
  details: JsonObject;
  model_fields: JsonObject | null;
  intake_text: string;
  last_assistant_message: string | null;
  service_request_id: string | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
  row_version: string;
}

const DRAFT_COLUMNS = `draft_id, tenant_id, user_id, status, category, details, model_fields,
  intake_text, last_assistant_message, service_request_id, created_at, updated_at, submitted_at, xmin::text AS row_version`;

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Draft fields from a category and a `details`-shaped object. */
function readFields(category: IntakeCategory | null, details: JsonObject): IntakeDraftFields {
  const neededBy = readNeededBy(details);
  return {
    category,
    summary: text(details.summary),
    timing: text(details.timing),
    meetingPlace: text(details.meeting_place),
    destination: text(details.destination),
    neededByDate: neededBy?.date ?? null,
    neededByPart: neededBy?.part ?? null,
  };
}

function toDraft(row: DraftRow): ServiceRequestDraft {
  const model = row.model_fields;
  return {
    draftId: row.draft_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    status: row.status,
    fields: readFields(row.category, row.details),
    modelFields:
      model === null
        ? null
        : readFields(isIntakeCategory(model.category) ? model.category : null, model),
    intakeText: row.intake_text,
    lastAssistantMessage: row.last_assistant_message,
    serviceRequestId: row.service_request_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at ?? undefined,
    rowVersion: row.row_version,
  };
}

/** The jsonb stored in `details`: only the fields that are set. */
export function draftDetails(fields: IntakeDraftFields): Record<string, string> {
  return {
    ...(fields.summary !== null ? { summary: fields.summary } : {}),
    ...(fields.timing !== null ? { timing: fields.timing } : {}),
    ...(fields.meetingPlace !== null ? { meeting_place: fields.meetingPlace } : {}),
    ...(fields.destination !== null ? { destination: fields.destination } : {}),
    ...(fields.neededByDate !== null ? { needed_by_date: fields.neededByDate } : {}),
    ...(fields.neededByPart !== null ? { needed_by_part: fields.neededByPart } : {}),
  };
}

/** The jsonb stored in `model_fields`: the `details` shape plus the category. */
function modelFieldsJson(fields: IntakeDraftFields): string {
  return JSON.stringify({ category: fields.category, ...draftDetails(fields) });
}

export class DraftNotEditableError extends Error {
  readonly code = 'ILLEGAL_TRANSITION';
  readonly httpStatus = 409;

  constructor() {
    super('This draft was already submitted or discarded and can no longer be changed.');
    this.name = 'DraftNotEditableError';
  }
}

/** Everything the Veteran typed into one draft. Keeps a prompt and a stored row small. */
export const INTAKE_TEXT_TOTAL_MAX = 6_000;

/** The draft changed between this caller's read and its save (another message or edit won). */
export class DraftChangedError extends Error {
  readonly code = 'STALE_STATE';
  readonly httpStatus = 409;

  constructor() {
    super('This draft changed while your message was being read. Send it again.');
    this.name = 'DraftChangedError';
  }
}

export class DraftTooLongError extends Error {
  readonly code = 'UNPROCESSABLE';
  readonly httpStatus = 422;

  constructor() {
    super('This draft has reached its length limit. Edit the draft or start a new one.');
    this.name = 'DraftTooLongError';
  }
}

export class DraftIncompleteError extends Error {
  readonly code = 'UNPROCESSABLE';
  readonly httpStatus = 422;

  constructor() {
    super('Choose a category and describe the need before submitting the draft.');
    this.name = 'DraftIncompleteError';
  }
}

export async function createDraft(
  db: Queryable,
  input: {
    readonly draftId: string;
    readonly tenantId: string;
    readonly userId: string;
    readonly intakeText: string;
    readonly fields: IntakeDraftFields;
    readonly lastAssistantMessage?: string | null;
    /** Set only by an assistant turn in which the model drafted (R22.4). */
    readonly modelFields?: IntakeDraftFields;
  },
): Promise<ServiceRequestDraft> {
  const result = await db.query<DraftRow>(
    `INSERT INTO service_request_drafts
       (draft_id, tenant_id, user_id, category, details, intake_text, last_assistant_message,
        model_fields)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING ${DRAFT_COLUMNS}`,
    [
      input.draftId,
      input.tenantId,
      input.userId,
      input.fields.category,
      JSON.stringify(draftDetails(input.fields)),
      input.intakeText,
      input.lastAssistantMessage ?? null,
      input.modelFields === undefined ? null : modelFieldsJson(input.modelFields),
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Draft insert returned no row.');
  return toDraft(row);
}

/**
 * A draft owned by this Veteran. Someone else's draft, another tenant's, and a
 * missing one are all the same 404 (API.md §4).
 */
export async function findOwnedDraft(
  db: Queryable,
  tenantId: string,
  userId: string,
  draftId: string,
  options: { readonly lock?: boolean } = {},
): Promise<ServiceRequestDraft> {
  const result = await db.query<DraftRow>(
    `SELECT ${DRAFT_COLUMNS} FROM service_request_drafts
     WHERE tenant_id = $1 AND user_id = $2 AND draft_id = $3
     ${options.lock === true ? 'FOR UPDATE' : ''}`,
    [tenantId, userId, draftId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ResourceNotVisibleError();
  return toDraft(row);
}

/**
 * Replace the editable content of a draft that is still `DRAFT`. Used for an
 * assistant turn (new text and fields) and for the Veteran's own edit (fields
 * only). A draft that was submitted or discarded meanwhile is a conflict.
 *
 * `ifUnchanged` saves only if the row is still the version `draft` was read at, so two
 * slow assistant turns on one draft cannot overwrite each other's message (409 instead).
 * An assistant turn also sets `lastAssistantMessage` (null clears it), and `modelFields` when the
 * model drafted, in the same write; the Veteran's edit passes neither, so it never changes the
 * proposal (R22.4).
 */
export async function saveDraftContent(
  db: Queryable,
  draft: ServiceRequestDraft,
  content: {
    readonly fields: IntakeDraftFields;
    readonly intakeText?: string;
    readonly lastAssistantMessage?: string | null;
    readonly modelFields?: IntakeDraftFields;
  },
  options: { readonly ifUnchanged?: boolean } = {},
): Promise<ServiceRequestDraft> {
  const result = await db.query<DraftRow>(
    `UPDATE service_request_drafts
        SET category = $4, details = $5, intake_text = COALESCE($6, intake_text),
            last_assistant_message = CASE WHEN $8::boolean THEN $9::text ELSE last_assistant_message END,
            model_fields = COALESCE($10::jsonb, model_fields),
            updated_at = now()
      WHERE tenant_id = $1 AND user_id = $2 AND draft_id = $3 AND status = 'DRAFT'
        AND ($7::text IS NULL OR xmin::text = $7)
      RETURNING ${DRAFT_COLUMNS}`,
    [
      draft.tenantId,
      draft.userId,
      draft.draftId,
      content.fields.category,
      JSON.stringify(draftDetails(content.fields)),
      content.intakeText ?? null,
      options.ifUnchanged === true ? draft.rowVersion : null,
      content.lastAssistantMessage !== undefined,
      content.lastAssistantMessage ?? null,
      content.modelFields === undefined ? null : modelFieldsJson(content.modelFields),
    ],
  );
  const row = result.rows[0];
  if (row !== undefined) return toDraft(row);
  if (options.ifUnchanged === true) {
    const current = await findOwnedDraft(db, draft.tenantId, draft.userId, draft.draftId);
    if (current.status === 'DRAFT') throw new DraftChangedError();
  }
  throw new DraftNotEditableError();
}

/** Link a draft to the Service Request created from it. Caller holds the row lock. */
export async function markDraftSubmitted(
  db: Queryable,
  draft: ServiceRequestDraft,
  serviceRequestId: string,
): Promise<ServiceRequestDraft> {
  const result = await db.query<DraftRow>(
    `UPDATE service_request_drafts
        SET status = 'SUBMITTED', service_request_id = $4, submitted_at = now(), updated_at = now(),
            last_assistant_message = NULL
      WHERE tenant_id = $1 AND user_id = $2 AND draft_id = $3 AND status = 'DRAFT'
      RETURNING ${DRAFT_COLUMNS}`,
    [draft.tenantId, draft.userId, draft.draftId, serviceRequestId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new DraftNotEditableError();
  return toDraft(row);
}
