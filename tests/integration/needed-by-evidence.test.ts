/**
 * F1 live evidence counts (R22.16, SUAS-specs 0.20.0; requires PostgreSQL).
 *
 * The migrate Lambda's `evidence-needed-by-counts` returns whole-window totals for one tenant:
 * M1, per draft field, proposals kept at submit of those proposed; M2, requests submitted with a
 * needed-by date of all submitted. Counts only, and one Audit Event per run.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { handler, type MigrateLambdaEvent } from '../../src/aws/migrate-lambda.js';
import { pacificDate } from '../../src/coordination/index.js';
import { withTransaction } from '../../src/db/index.js';
import { appendAuditEvent } from '../../src/events/index.js';
import { EvidenceRefusedError } from '../../src/evidence/index.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;

const OPERATOR = 'ops.alice';
const ACTION = 'evidence-needed-by-counts';
const count = (event: MigrateLambdaEvent) =>
  handler({ action: ACTION, operator: OPERATOR, ...event });

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
  for (const [key, value] of Object.entries(validEnv({ DATABASE_URL: testDatabaseUrl() }))) {
    if (value !== undefined) vi.stubEnv(key, value);
  }
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

const veteran = () => createPerson(app, { label: 'vet', county: 'SANTA_CLARA', verified: true });

/** A plain-form request, submitted at once, with or without a needed-by date two days out. */
async function request(who: Actor, neededBy: boolean): Promise<void> {
  const day = new Date(`${pacificDate(new Date())}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 2);
  const created = await app.server.inject({
    method: 'POST',
    url: '/api/v0/service-requests',
    headers: keyed(who),
    payload: {
      category: 'FOOD',
      summary: 'Groceries',
      meeting_place: 'Main Street library',
      ...(neededBy
        ? { needed_by_date: day.toISOString().slice(0, 10), needed_by_part: 'MORNING' }
        : {}),
    },
  });
  expect(created.statusCode).toBe(201);
}

/** A `SERVICE_REQUEST_DRAFT_SUBMITTED` Audit Event as R22.4 writes it. */
function submitEvent(tenantId: string, kept: Record<string, boolean> | null, occurredAt: Date) {
  const id = randomUUID();
  return withTransaction(appPool(app), (tx) =>
    appendAuditEvent(tx, {
      eventType: 'SERVICE_REQUEST_DRAFT_SUBMITTED',
      action: 'SUBMIT_DRAFT',
      targetType: 'ServiceRequest',
      targetId: id,
      aggregateType: 'ServiceRequest',
      aggregateId: id,
      tenantId,
      actorType: 'VETERAN',
      actorId: randomUUID(),
      occurredAt,
      payload: { draft_id: randomUUID(), kept },
    }),
  );
}

async function countedEvents(tenantId: string) {
  const result = await appPool(app).query<{
    action: string;
    target_type: string;
    target_id: string;
    actor_type: string;
    actor_id: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT action, target_type, target_id, actor_type, actor_id, payload FROM audit_events
      WHERE tenant_id = $1 AND event_type = 'NEEDED_BY_EVIDENCE_COUNTED'`,
    [tenantId],
  );
  return result.rows;
}

describe('evidence-needed-by-counts (R22.16)', () => {
  it('returns whole-window totals for one tenant, counts only, and audits the run', async () => {
    const vet = await veteran();
    const other = await veteran();
    const start = new Date(Date.now() - 60_000);
    const before = new Date(start.getTime() - 60_000);
    await submitEvent(vet.tenantId, { category: true, summary: false, timing: true }, new Date());
    await submitEvent(vet.tenantId, { category: true, meeting_place: false }, new Date());
    await submitEvent(vet.tenantId, null, new Date());
    await submitEvent(vet.tenantId, { category: false }, before);
    await submitEvent(other.tenantId, { category: true }, new Date());
    await request(vet, true);
    await request(vet, false);
    await request(other, true);

    const result = await handler({
      action: ACTION,
      operator: OPERATOR,
      tenant_id: vet.tenantId,
      window_start: start.toISOString(),
      window_end: new Date().toISOString(),
    });
    expect(result).toMatchObject({
      action: ACTION,
      draft_submits: 3,
      draft_submits_without_proposal: 1,
      kept: {
        category: { kept: 2, proposed: 2 },
        summary: { kept: 0, proposed: 1 },
        timing: { kept: 1, proposed: 1 },
        meeting_place: { kept: 0, proposed: 1 },
        destination: { kept: 0, proposed: 0 },
        needed_by: { kept: 0, proposed: 0 },
      },
      requests_submitted: 2,
      requests_with_needed_by: 1,
    });
    expect(JSON.stringify(result)).not.toContain(vet.tenantId);
    expect(JSON.stringify(result)).not.toContain('Groceries');

    const events = await countedEvents(vet.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'READ',
      target_type: 'tenant',
      target_id: vet.tenantId,
      actor_type: 'SYSTEM',
      actor_id: `operator:${OPERATOR}`,
    });
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual([
      'operator',
      'window_end',
      'window_start',
    ]);
  });

  it('counts nothing outside the window, and a repeat run only audits again', async () => {
    const vet = await veteran();
    await request(vet, true);
    const window = {
      tenant_id: vet.tenantId,
      window_start: '2026-01-01T00:00:00.000Z',
      window_end: '2026-01-02T00:00:00.000Z',
    };
    for (let run = 0; run < 2; run += 1) {
      expect(await count(window)).toMatchObject({
        draft_submits: 0,
        requests_submitted: 0,
        requests_with_needed_by: 0,
      });
    }
    expect(await countedEvents(vet.tenantId)).toHaveLength(2);
  });

  it('refuses a missing operator, a bad tenant and a bad or future window, writing nothing', async () => {
    const vet = await veteran();
    const good = {
      tenant_id: vet.tenantId,
      window_start: '2026-01-01T00:00:00.000Z',
      window_end: '2026-01-02T00:00:00.000Z',
    };
    // Without an operator, or with one that is not a plain name.
    for (const operator of [undefined, 'not a name!']) {
      await expect(handler({ action: ACTION, operator, ...good })).rejects.toThrow(
        new EvidenceRefusedError(
          '`operator` must name who runs the action: 1 to 64 letters, digits, ".", "_" or "-".',
        ),
      );
    }
    const refusals: readonly [MigrateLambdaEvent, string][] = [
      [{ ...good, tenant_id: 'tenant-1' }, '`tenant_id` must be a UUID.'],
      [
        { ...good, window_start: '2026-01-02' },
        '`window_start` must be an ISO 8601 UTC time ending in "Z".',
      ],
      [{ ...good, window_start: good.window_end }, '`window_start` must be before `window_end`.'],
      [
        { ...good, window_end: new Date(Date.now() + 3_600_000).toISOString() },
        '`window_end` must not be in the future.',
      ],
    ];
    for (const [event, message] of refusals) {
      await expect(count(event)).rejects.toThrow(new EvidenceRefusedError(message));
    }
    expect(await countedEvents(vet.tenantId)).toHaveLength(0);
  });
});
