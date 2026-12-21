/**
 * F1 live evidence counts (R22.16, SUAS-specs 0.20.0, D-105): the operator action
 * `evidence-needed-by-counts`.
 *
 * Two internal operations-evidence counts for one tenant and one completed window, as
 * whole-window totals: M1, per draft field, how many submitted drafts kept the Intake
 * Assistant's proposal of those where it proposed that field; M2, how many Service Requests
 * submitted in the window have a needed-by date. It returns counts only (no id, no text), reads
 * nothing else, and writes one `NEEDED_BY_EVIDENCE_COUNTED` Audit Event naming the operator and
 * the window. Not a REPORTING surface: SUAS_SENSITIVE_AGGREGATE_REPORTING stays disabled.
 */

import type { Pool } from 'pg';
import { z } from 'zod';
import { assertExpectedSchemaVersion, withTransaction } from '../db/index.js';
import { appendAuditEvent } from '../events/index.js';
import type { KeptField } from '../intake/kept.js';
import { operatorActorId, operatorName } from '../moderation/index.js';

export const EVIDENCE_ACTIONS = ['evidence-needed-by-counts'] as const;
export type EvidenceAction = (typeof EVIDENCE_ACTIONS)[number];

/** The draft fields R22.4 compares, in the order the counts are returned. */
const KEPT_FIELDS: readonly KeptField[] = [
  'category',
  'summary',
  'timing',
  'meeting_place',
  'destination',
  'needed_by',
];

/** The action's arguments, as the invoke payload passes them. */
export interface EvidenceArguments {
  readonly operator?: unknown;
  readonly tenant_id?: unknown;
  readonly window_start?: unknown;
  readonly window_end?: unknown;
}

/** A refusal before any read or write; the message names the rule. */
export class EvidenceRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceRefusedError';
  }
}

/** M1 for one field: proposals kept at submit, of submits where the model proposed it. */
export interface KeptCount {
  readonly kept: number;
  readonly proposed: number;
}

export interface NeededByEvidenceCounts {
  readonly window_start: string;
  readonly window_end: string;
  /** M1: every `SERVICE_REQUEST_DRAFT_SUBMITTED` in the window, and those with no stored proposal. */
  readonly draft_submits: number;
  readonly draft_submits_without_proposal: number;
  readonly kept: Readonly<Record<KeptField, KeptCount>>;
  /** M2: Service Requests submitted in the window, and those whose current details hold a needed-by date. */
  readonly requests_submitted: number;
  readonly requests_with_needed_by: number;
}

export function isEvidenceAction(action: string): action is EvidenceAction {
  return (EVIDENCE_ACTIONS as readonly string[]).includes(action);
}

function instant(value: unknown, name: 'window_start' | 'window_end'): Date {
  const parsed = z.string().datetime({ offset: false }).safeParse(value);
  if (!parsed.success) {
    throw new EvidenceRefusedError(`\`${name}\` must be an ISO 8601 UTC time ending in "Z".`);
  }
  return new Date(parsed.data);
}

/** The R22.15 operator rule, shared with the moderation actions, refused as this action's error. */
function operatorArgument(value: unknown): string {
  try {
    return operatorName(value);
  } catch (error) {
    throw new EvidenceRefusedError(error instanceof Error ? error.message : String(error));
  }
}

function parseArguments(args: EvidenceArguments, now: Date) {
  const operator = operatorArgument(args.operator);
  const tenant = z.string().uuid().safeParse(args.tenant_id);
  if (!tenant.success) throw new EvidenceRefusedError('`tenant_id` must be a UUID.');
  const start = instant(args.window_start, 'window_start');
  const end = instant(args.window_end, 'window_end');
  if (start >= end) throw new EvidenceRefusedError('`window_start` must be before `window_end`.');
  if (end > now) throw new EvidenceRefusedError('`window_end` must not be in the future.');
  return { operator, tenantId: tenant.data.toLowerCase(), start, end };
}

const asNumber = (value: string | number | null | undefined) => Number(value ?? 0);

/**
 * Runs the counts and audits the run. A repeat run writes another Audit Event and changes
 * nothing else. `now` is injectable so tests can fix "not in the future".
 */
export async function countNeededByEvidence(
  pool: Pool,
  args: EvidenceArguments,
  now: Date = new Date(),
): Promise<NeededByEvidenceCounts> {
  const { operator, tenantId, start, end } = parseArguments(args, now);
  // ENVIRONMENT.md §9: refuse a schema this build cannot operate against.
  await assertExpectedSchemaVersion(pool);
  return withTransaction(pool, async (tx) => {
    // One snapshot for all three reads, so the totals agree with each other.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const window = [tenantId, start, end] as const;
    const submits = await tx.query<{ total: string; without_proposal: string }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE jsonb_typeof(payload->'kept') IS DISTINCT FROM 'object')
                AS without_proposal
         FROM audit_events
        WHERE tenant_id = $1 AND event_type = 'SERVICE_REQUEST_DRAFT_SUBMITTED'
          AND occurred_at >= $2 AND occurred_at < $3`,
      [...window],
    );
    const perField = await tx.query<{ field: KeptField; kept: string; proposed: string }>(
      `SELECT f.field,
              count(*) FILTER (WHERE a.payload->'kept'->f.field = 'true'::jsonb) AS kept,
              count(*) AS proposed
         FROM audit_events a
         CROSS JOIN unnest($4::text[]) AS f(field)
        WHERE a.tenant_id = $1 AND a.event_type = 'SERVICE_REQUEST_DRAFT_SUBMITTED'
          AND a.occurred_at >= $2 AND a.occurred_at < $3
          AND jsonb_typeof(a.payload->'kept') = 'object' AND a.payload->'kept' ? f.field
        GROUP BY f.field`,
      [...window, KEPT_FIELDS],
    );
    const requests = await tx.query<{ submitted: string; with_needed_by: string }>(
      `SELECT count(*) AS submitted,
              count(*) FILTER (WHERE details->>'needed_by_date' IS NOT NULL) AS with_needed_by
         FROM service_requests
        WHERE tenant_id = $1 AND submitted_at >= $2 AND submitted_at < $3`,
      [...window],
    );
    const windowStart = start.toISOString();
    const windowEnd = end.toISOString();
    await appendAuditEvent(tx, {
      eventType: 'NEEDED_BY_EVIDENCE_COUNTED',
      action: 'READ',
      targetType: 'tenant',
      targetId: tenantId,
      aggregateType: 'Tenant',
      aggregateId: tenantId,
      tenantId,
      actorType: 'SYSTEM',
      actorId: operatorActorId(operator),
      payload: { operator, window_start: windowStart, window_end: windowEnd },
    });
    const byField = new Map(perField.rows.map((row) => [row.field, row]));
    const kept = Object.fromEntries(
      KEPT_FIELDS.map((field) => {
        const row = byField.get(field);
        return [field, { kept: asNumber(row?.kept), proposed: asNumber(row?.proposed) }];
      }),
    ) as Record<KeptField, KeptCount>;
    return {
      window_start: windowStart,
      window_end: windowEnd,
      draft_submits: asNumber(submits.rows[0]?.total),
      draft_submits_without_proposal: asNumber(submits.rows[0]?.without_proposal),
      kept,
      requests_submitted: asNumber(requests.rows[0]?.submitted),
      requests_with_needed_by: asNumber(requests.rows[0]?.with_needed_by),
    };
  });
}
