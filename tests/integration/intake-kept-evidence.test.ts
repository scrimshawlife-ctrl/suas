/**
 * R22.4 (SUAS-specs 0.15.0) kept-or-changed evidence over HTTP (requires PostgreSQL): only an
 * assistant turn writes `model_fields`, and the submit records which proposed fields the
 * person kept, as booleans with no text.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { pacificDate } from '../../src/coordination/index.js';
import type { ModelToolCall, ScriptedModelInference } from '../../src/inference/index.js';
import { findOwnedDraft } from '../../src/intake/drafts.js';
import { appPool, createPerson } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;
let model: ScriptedModelInference;

beforeAll(async () => {
  app = await startApp({
    env: validEnv({
      SUAS_MIGRATIONS_MODE: 'apply',
      DATABASE_URL: testDatabaseUrl(),
      SUAS_MODEL_INFERENCE_MODE: 'fake',
    }),
    listen: false,
  });
  model = app.modelInference as ScriptedModelInference;
});

afterAll(async () => {
  await app.close();
});

const draftTurn = (input: Record<string, unknown>) => {
  const call: ModelToolCall = { id: 'd1', name: 'draft_service_request', input };
  model.enqueue(
    { ok: true, text: '', toolCalls: [call] },
    { ok: true, text: 'I drafted it. Check it before you submit.', toolCalls: [] },
  );
};

/** A turn where the model only asks a question and drafts nothing. */
const questionTurn = () => model.enqueue({ ok: true, text: 'When do you need it?', toolCalls: [] });

const GROCERIES = { category: 'FOOD', summary: 'Groceries for the week', timing: 'tomorrow' };
/** FOOD needs a meeting place to submit; the person adds it, so it stays out of `kept`. */
const PLACE = { meeting_place: 'Front steps of the library' };

async function inject(
  method: 'POST' | 'PATCH',
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
) {
  return app.server.inject({ method, url: `/api/v0${url}`, headers, payload });
}

/** A verified Veteran with a draft made by one assistant turn proposing `proposal`. */
async function draftedBy(proposal: Record<string, unknown>) {
  const person = await createPerson(app, { label: 'vet', verified: true });
  draftTurn(proposal);
  const created = await inject('POST', '/intake/drafts', person.headers, { text: 'I need food.' });
  expect(created.statusCode).toBe(201);
  return { ...person, draftId: created.json<{ draft: { draft_id: string } }>().draft.draft_id };
}

async function submit(headers: Record<string, string>, draftId: string): Promise<string> {
  const response = await inject('POST', `/intake/drafts/${draftId}/submit`, headers, {});
  expect(response.statusCode).toBe(201);
  return response.json<{ service_request: { service_request_id: string } }>().service_request
    .service_request_id;
}

async function auditRows(serviceRequestId: string) {
  const result = await appPool(app).query<{
    action: string;
    target_type: string;
    actor_type: string;
    actor_id: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT action, target_type, actor_type, actor_id, payload FROM audit_events
      WHERE target_id = $1 AND event_type = 'SERVICE_REQUEST_DRAFT_SUBMITTED'`,
    [serviceRequestId],
  );
  return result.rows;
}

describe('R22.4 kept-or-changed evidence', () => {
  it('records which proposed fields the person kept, and no text', async () => {
    const { headers, tenantId, user, draftId } = await draftedBy(GROCERIES);
    const edited = await inject('PATCH', `/intake/drafts/${draftId}`, headers, {
      summary: 'Diapers and formula',
      ...PLACE,
    });
    expect(edited.statusCode).toBe(200);

    const serviceRequestId = await submit({ ...headers, 'idempotency-key': randomUUID() }, draftId);
    const rows = await auditRows(serviceRequestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'SUBMIT_DRAFT',
      target_type: 'ServiceRequest',
      actor_type: 'VETERAN',
      actor_id: user.userId,
      payload: { draft_id: draftId, kept: { category: true, summary: false, timing: true } },
    });
    const payload = JSON.stringify(rows[0]?.payload);
    expect(payload).not.toContain('Groceries');
    expect(payload).not.toContain('Diapers');
    expect(payload).not.toContain('tomorrow');
    expect(payload).not.toContain('library');
    expect(await findOwnedDraft(appPool(app), tenantId, user.userId, draftId)).toMatchObject({
      status: 'SUBMITTED',
    });
  });

  it('lets a later assistant turn replace the proposal, and a PATCH leave it', async () => {
    const { headers, tenantId, user, draftId } = await draftedBy(GROCERIES);
    const stored = () => findOwnedDraft(appPool(app), tenantId, user.userId, draftId);
    const first = (await stored()).modelFields;
    expect(first).toMatchObject({ category: 'FOOD', summary: 'Groceries for the week' });

    await inject('PATCH', `/intake/drafts/${draftId}`, headers, { timing: 'Friday', ...PLACE });
    expect((await stored()).modelFields).toEqual(first);

    draftTurn({ category: 'FOOD', summary: 'Groceries and formula', timing: 'Friday', ...PLACE });
    const next = await inject('POST', `/intake/drafts/${draftId}/messages`, headers, {
      text: 'Formula too, on Friday.',
    });
    expect(next.statusCode).toBe(200);
    expect((await stored()).modelFields).toMatchObject({
      summary: 'Groceries and formula',
      timing: 'Friday',
    });

    const serviceRequestId = await submit({ ...headers, 'idempotency-key': randomUUID() }, draftId);
    expect((await auditRows(serviceRequestId))[0]?.payload).toEqual({
      draft_id: draftId,
      kept: { category: true, summary: true, timing: true, meeting_place: true },
    });
  });

  it('records kept as null when no proposal is stored', async () => {
    const { headers, draftId } = await draftedBy(GROCERIES);
    await appPool(app).query(
      'UPDATE service_request_drafts SET model_fields = NULL WHERE draft_id = $1',
      [draftId],
    );
    await inject('PATCH', `/intake/drafts/${draftId}`, headers, PLACE);
    const serviceRequestId = await submit({ ...headers, 'idempotency-key': randomUUID() }, draftId);
    expect((await auditRows(serviceRequestId))[0]?.payload).toEqual({
      draft_id: draftId,
      kept: null,
    });
  });
  it('keeps the proposal through a turn where the model only asks a question', async () => {
    const { headers, tenantId, user, draftId } = await draftedBy(GROCERIES);
    const stored = () => findOwnedDraft(appPool(app), tenantId, user.userId, draftId);
    await inject('PATCH', `/intake/drafts/${draftId}`, headers, { summary: 'Diapers' });
    const before = (await stored()).modelFields;

    questionTurn();
    const next = await inject('POST', `/intake/drafts/${draftId}/messages`, headers, {
      text: 'Can it wait?',
    });
    expect(next.statusCode).toBe(200);
    expect((await stored()).modelFields).toEqual(before);
    expect(before?.summary).toBe('Groceries for the week');
  });

  it('records kept as null when the model never drafted', async () => {
    const { headers, tenantId, user } = await createPerson(app, { label: 'vet', verified: true });
    questionTurn();
    const created = await inject('POST', '/intake/drafts', headers, { text: 'I need help.' });
    expect(created.statusCode).toBe(201);
    const draftId = created.json<{ draft: { draft_id: string } }>().draft.draft_id;
    expect((await findOwnedDraft(appPool(app), tenantId, user.userId, draftId)).modelFields).toBe(
      null,
    );

    await inject('PATCH', `/intake/drafts/${draftId}`, headers, {
      category: 'FOOD',
      summary: 'Groceries',
      ...PLACE,
    });
    const serviceRequestId = await submit({ ...headers, 'idempotency-key': randomUUID() }, draftId);
    expect((await auditRows(serviceRequestId))[0]?.payload).toEqual({
      draft_id: draftId,
      kept: null,
    });
  });

  it('never counts a needed-by the person set as proposed while extraction is off', async () => {
    const { headers, tenantId, user, draftId } = await draftedBy(GROCERIES);
    const today = Date.parse(`${pacificDate(new Date())}T00:00:00Z`);
    const tomorrow = new Date(today + 86_400_000).toISOString().slice(0, 10);
    await inject('PATCH', `/intake/drafts/${draftId}`, headers, {
      needed_by_date: tomorrow,
      needed_by_part: 'MORNING',
      ...PLACE,
    });

    // With extraction off the re-draft keeps the person's date in the draft, not the proposal.
    draftTurn({ ...GROCERIES, ...PLACE });
    await inject('POST', `/intake/drafts/${draftId}/messages`, headers, { text: 'Same please.' });
    const stored = await findOwnedDraft(appPool(app), tenantId, user.userId, draftId);
    expect(stored.fields).toMatchObject({ neededByDate: tomorrow, neededByPart: 'MORNING' });
    expect(stored.modelFields).toMatchObject({ neededByDate: null, neededByPart: null });

    const serviceRequestId = await submit({ ...headers, 'idempotency-key': randomUUID() }, draftId);
    expect((await auditRows(serviceRequestId))[0]?.payload).toEqual({
      draft_id: draftId,
      kept: { category: true, summary: true, timing: true, meeting_place: true },
    });
  });
});
