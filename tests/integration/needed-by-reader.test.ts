/**
 * R22.17 (SUAS-specs 0.21.0, D-106) over HTTP (requires PostgreSQL): with the reader on, the
 * draft's needed-by pair is the reader's, never the model's, and it counts as proposed for R22.4.
 * The reader itself is mocked to a fixed answer; its rules have their own unit tests.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { pacificDate } from '../../src/coordination/index.js';
import type { ModelToolCall, ScriptedModelInference } from '../../src/inference/index.js';
import { findOwnedDraft } from '../../src/intake/drafts.js';
import type { ReadNeededBy } from '../../src/intake/needed-by-reader.js';
import { appPool, createPerson } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

const reader = vi.hoisted(() => ({ answer: null as ReadNeededBy | null }));
const readNeededByFromWords = vi.hoisted(() => vi.fn(() => reader.answer));
vi.mock('../../src/intake/needed-by-reader.js', () => ({ readNeededByFromWords }));

/** Calendar arithmetic on the Pacific today, at UTC midnight so DST never shifts the day. */
function daysFromToday(days: number): string {
  const day = new Date(`${pacificDate(new Date())}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

const FOOD = {
  category: 'FOOD',
  summary: 'Groceries for the week',
  meeting_place: 'Front steps of the library',
};
/** A pair the model sends that must never reach the draft while the reader is on. */
const MODEL_PAIR = { needed_by_date: daysFromToday(1), needed_by_part: 'MORNING' };

function startWith(env: Record<string, string>): Promise<StartedApp> {
  return startApp({
    env: validEnv({
      SUAS_MIGRATIONS_MODE: 'apply',
      DATABASE_URL: testDatabaseUrl(),
      SUAS_MODEL_INFERENCE_MODE: 'fake',
      ...env,
    }),
    listen: false,
  });
}

function draftTurn(app: StartedApp, input: Record<string, unknown>): void {
  const call: ModelToolCall = { id: 'd1', name: 'draft_service_request', input };
  (app.modelInference as ScriptedModelInference).enqueue(
    { ok: true, text: '', toolCalls: [call] },
    { ok: true, text: 'I drafted it. Check it before you submit.', toolCalls: [] },
  );
}

/** A verified Veteran's first message, drafted by the scripted model with `input`. */
async function firstDraft(app: StartedApp, input: Record<string, unknown>, text: string) {
  const person = await createPerson(app, { label: 'vet', verified: true });
  draftTurn(app, input);
  const created = await app.server.inject({
    method: 'POST',
    url: '/api/v0/intake/drafts',
    headers: person.headers,
    payload: { text },
  });
  expect(created.statusCode).toBe(201);
  const draft = created.json<{ draft: Record<string, unknown> & { draft_id: string } }>().draft;
  return { ...person, draft };
}

beforeEach(() => {
  readNeededByFromWords.mockClear();
  reader.answer = null;
});

describe('the Intake Assistant with the needed-by reader enabled', () => {
  let app: StartedApp;

  beforeAll(async () => {
    // Extraction is on too, to show the reader wins over the model (R22.17 (e)).
    app = await startWith({
      SUAS_INTAKE_NEEDED_BY_READER: 'enabled',
      SUAS_INTAKE_NEEDED_BY_EXTRACTION: 'enabled',
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it("drafts the reader's pair, ignores the model's and does not ask the model for one", async () => {
    reader.answer = { date: daysFromToday(3), part: 'AFTERNOON' };
    const { draft } = await firstDraft(
      app,
      { ...FOOD, ...MODEL_PAIR },
      'I need groceries Thursday afternoon.',
    );
    expect(draft).toMatchObject({ needed_by_date: daysFromToday(3), needed_by_part: 'AFTERNOON' });
    expect(readNeededByFromWords).toHaveBeenCalledWith(
      'I need groceries Thursday afternoon.',
      pacificDate(new Date()),
    );

    const sent = (app.modelInference as ScriptedModelInference).requests().at(-2);
    const part = sent?.messages[0]?.parts[0];
    expect(part?.type === 'text' ? part.text : '').not.toMatch(/^Today is/);
    const draftTool = sent?.tools.find((tool) => tool.name === 'draft_service_request');
    expect(draftTool?.inputSchema.properties).not.toHaveProperty('needed_by_date');
  });

  it('drops a reader pair outside today to today + 14 without an error', async () => {
    reader.answer = { date: daysFromToday(30), part: 'ANY_TIME' };
    const { draft } = await firstDraft(app, { ...FOOD, ...MODEL_PAIR }, 'Groceries on the 20th.');
    expect(draft).toMatchObject({ needed_by_date: null, needed_by_part: null });
  });

  it('reads the joined messages on a follow-up and records needed_by as kept at submit', async () => {
    const { headers, tenantId, user, draft } = await firstDraft(app, FOOD, 'I need groceries.');
    expect(draft).toMatchObject({ needed_by_date: null, needed_by_part: null });

    reader.answer = { date: daysFromToday(2), part: 'ANY_TIME' };
    draftTurn(app, { ...FOOD, ...MODEL_PAIR });
    const next = await app.server.inject({
      method: 'POST',
      url: `/api/v0/intake/drafts/${draft.draft_id}/messages`,
      headers,
      payload: { text: 'The day after tomorrow.' },
    });
    expect(next.statusCode).toBe(200);
    expect(readNeededByFromWords).toHaveBeenLastCalledWith(
      'I need groceries.\n\nThe day after tomorrow.',
      pacificDate(new Date()),
    );
    const stored = await findOwnedDraft(appPool(app), tenantId, user.userId, draft.draft_id);
    expect(stored.modelFields).toMatchObject({
      neededByDate: daysFromToday(2),
      neededByPart: 'ANY_TIME',
    });

    const submitted = await app.server.inject({
      method: 'POST',
      url: `/api/v0/intake/drafts/${draft.draft_id}/submit`,
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(submitted.statusCode).toBe(201);
    const serviceRequestId = submitted.json<{ service_request: { service_request_id: string } }>()
      .service_request.service_request_id;
    const audit = await appPool(app).query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM audit_events
        WHERE target_id = $1 AND event_type = 'SERVICE_REQUEST_DRAFT_SUBMITTED'`,
      [serviceRequestId],
    );
    expect(audit.rows[0]?.payload).toEqual({
      draft_id: draft.draft_id,
      kept: { category: true, summary: true, meeting_place: true, needed_by: true },
    });
  });
});

describe('the Intake Assistant with the needed-by reader disabled', () => {
  let app: StartedApp;

  beforeAll(async () => {
    app = await startWith({});
  });

  afterAll(async () => {
    await app.close();
  });

  it("never calls the reader and drops the model's pair, as before", async () => {
    reader.answer = { date: daysFromToday(3), part: 'AFTERNOON' };
    const { tenantId, user, draft } = await firstDraft(
      app,
      { ...FOOD, ...MODEL_PAIR },
      'I need groceries Thursday afternoon.',
    );
    expect(readNeededByFromWords).not.toHaveBeenCalled();
    expect(draft).toMatchObject({ needed_by_date: null, needed_by_part: null });
    const stored = await findOwnedDraft(appPool(app), tenantId, user.userId, draft.draft_id);
    expect(stored.modelFields).toMatchObject({ neededByDate: null, neededByPart: null });
  });
});
