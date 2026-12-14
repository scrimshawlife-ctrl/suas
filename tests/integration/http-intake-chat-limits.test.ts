/**
 * Per-user limits on intake turns and chat sends (R19.9, D-073, released in SUAS-specs 0.12.0;
 * requires PostgreSQL, fake model only). Ports DA-3 lead 6 with its assertions flipped, and checks
 * that crisis turns, the plain-form fallback and idempotent replays never spend the budget.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { rateLimitSubject } from '../../src/auth/rate-limit.js';
import { CHAT_SEND_RATE_LIMIT } from '../../src/chat/index.js';
import type { ModelToolCall, ScriptedModelInference } from '../../src/inference/index.js';
import { EMPTY_DRAFT_FIELDS, MAX_MODEL_CALLS } from '../../src/intake/assistant.js';
import { createDraft } from '../../src/intake/drafts.js';
import { INTAKE_TURN_RATE_LIMIT } from '../../src/intake/limits.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { TEST_SESSION_SECRET, testDatabaseUrl, validEnv } from '../helpers/env.js';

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

const pool = () => appPool(app);

/** Retry-After is whole seconds, at least 1 and never past the end of the policy's window. */
function expectRetryAfter(header: unknown, windowSeconds: number): void {
  expect(String(header)).toMatch(/^[1-9][0-9]*$/);
  expect(Number(header)).toBeLessThanOrEqual(windowSeconds);
}

/** Fixed windows: start well inside one, so a run of sends never straddles a boundary. */
async function awayFromWindowEnd(windowSeconds: number, marginSeconds = 15): Promise<void> {
  const { rows } = await pool().query<{ left: number }>(
    `SELECT ($1::numeric - mod(extract(epoch FROM now()), $1::numeric))::float AS left`,
    [windowSeconds],
  );
  const left = rows[0]?.left ?? windowSeconds;
  if (left < marginSeconds) await new Promise((resolve) => setTimeout(resolve, left * 1000 + 250));
}

/** Rows the counter holds for `who` in `bucket`; zero means nothing was spent. */
async function counted(bucket: string, who: Actor): Promise<number> {
  const subject = rateLimitSubject(TEST_SESSION_SECRET, bucket, `${who.tenantId}:${who.userId}`);
  const { rows } = await pool().query<{ total: number }>(
    `SELECT COALESCE(sum(count), 0)::int AS total FROM auth_rate_limits
      WHERE bucket = $1 AND subject = $2`,
    [bucket, subject.key],
  );
  return rows[0]?.total ?? 0;
}

const veteran = () => createPerson(app, { label: 'limit-vet', verified: true });

const firstTurn = (who: Actor, text = 'I need food this week') =>
  app.server.inject({
    method: 'POST',
    url: '/api/v0/intake/drafts',
    headers: who.headers,
    payload: { text },
  });

const search: ModelToolCall = { id: 's', name: 'search_resources', input: { category: 'FOOD' } };
const toolTurn = { ok: true as const, text: '', toolCalls: [search] };
const { limit: TURNS } = INTAKE_TURN_RATE_LIMIT;

describe('intake turn limit (R19.9)', () => {
  it(`allows ${TURNS} model turns per Veteran per hour, then 429 with Retry-After and no model call`, async () => {
    await awayFromWindowEnd(INTAKE_TURN_RATE_LIMIT.windowSeconds);
    const vet = await veteran();
    const before = model.requests().length;
    for (let turn = 0; turn < TURNS; turn += 1) {
      // The model keeps calling tools, so each run spends every one of its calls (DA-3 lead 6).
      for (let call = 0; call < MAX_MODEL_CALLS; call += 1) model.enqueue(toolTurn);
      expect([200, 201]).toContain(
        (await firstTurn(vet, `I need food, message ${turn}`)).statusCode,
      );
    }
    expect(model.requests().length - before).toBe(TURNS * MAX_MODEL_CALLS);

    const limited = await firstTurn(vet);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expectRetryAfter(limited.headers['retry-after'], INTAKE_TURN_RATE_LIMIT.windowSeconds);
    expect(model.requests().length - before).toBe(TURNS * MAX_MODEL_CALLS);
    // Another Veteran's budget is their own.
    expect((await firstTurn(await veteran())).statusCode).toBe(200);
  });

  it('counts follow-up messages in the same budget', async () => {
    await awayFromWindowEnd(INTAKE_TURN_RATE_LIMIT.windowSeconds);
    const vet = await veteran();
    const draft = await createDraft(pool(), {
      draftId: randomUUID(),
      tenantId: vet.tenantId,
      userId: vet.userId,
      intakeText: 'I need food',
      fields: EMPTY_DRAFT_FIELDS,
    });
    const followUp = () =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/intake/drafts/${draft.draftId}/messages`,
        headers: vet.headers,
        payload: { text: 'This week, please' },
      });
    // An empty fake queue answers unavailable: the turn falls back but did reach the model.
    for (let turn = 0; turn < TURNS - 1; turn += 1)
      expect((await firstTurn(vet)).statusCode).toBe(200);
    expect((await followUp()).statusCode).toBe(200);
    const limited = await followUp();
    expect(limited.statusCode).toBe(429);
    expectRetryAfter(limited.headers['retry-after'], INTAKE_TURN_RATE_LIMIT.windowSeconds);
  });

  it('still answers crisis language past the limit, without spending the budget', async () => {
    await awayFromWindowEnd(INTAKE_TURN_RATE_LIMIT.windowSeconds);
    const vet = await veteran();
    for (let turn = 0; turn < TURNS; turn += 1) expect((await firstTurn(vet)).statusCode).toBe(200);
    expect((await firstTurn(vet)).statusCode).toBe(429);
    const spent = await counted(INTAKE_TURN_RATE_LIMIT.bucket, vet);

    const crisis = await firstTurn(vet, 'Honestly I want to die');
    expect(crisis.statusCode).toBe(200);
    expect(crisis.json().outcome).toBe('CRISIS_SUPPORT');
    expect(await counted(INTAKE_TURN_RATE_LIMIT.bucket, vet)).toBe(spent);
  });

  it('fallback not throttled: with the assistant unavailable, turns spend nothing', async () => {
    const vet = await veteran();
    const calls = model.requests().length;
    model.isAvailable = () => false;
    try {
      for (let turn = 0; turn < TURNS + 5; turn += 1) {
        const response = await firstTurn(vet);
        expect(response.statusCode).toBe(200);
        expect(response.json().outcome).toBe('FALLBACK_FORM');
      }
    } finally {
      delete (model as { isAvailable?: unknown }).isAvailable;
    }
    expect(model.isAvailable()).toBe(true);
    expect(model.requests()).toHaveLength(calls);
    expect(await counted(INTAKE_TURN_RATE_LIMIT.bucket, vet)).toBe(0);
  });
});

/** A FOOD request with a live thread between its requester and a helper (as DA-3 lead 6). */
async function chatScenario() {
  const tenantId = randomUUID();
  const requester = await createPerson(app, { tenantId, label: 'limit-req', verified: true });
  const helper = await createPerson(app, { tenantId, label: 'limit-help', verified: true });
  const opened = await app.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(requester),
  });
  const created = await app.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${opened.json().case_id as string}/service-requests`,
    headers: keyed(requester),
    payload: { category: 'FOOD' },
  });
  expect(created.statusCode).toBe(201);
  const id: string = created.json().service_request_id;
  await pool().query(
    `INSERT INTO chat_threads
       (chat_thread_id, tenant_id, service_request_id, requester_user_id, accepted_by_user_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), tenantId, id, requester.userId, helper.userId],
  );
  // An approved holder (R19.3, #391): chat is refused before the Veteran approves.
  await pool().query(
    `UPDATE service_requests SET accepted_by_user_id = $2, helper_approved_at = now()
      WHERE tenant_id = $1 AND service_request_id = $3`,
    [tenantId, helper.userId, id],
  );
  return { requester, helper, id };
}

const say = (who: Actor, id: string, body: string, key: string = randomUUID()) =>
  app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/chat/messages`,
    headers: keyed(who, key),
    payload: { body },
  });

const stored = async (id: string) =>
  (
    await pool().query(
      `SELECT 1 FROM chat_messages m JOIN chat_threads t USING (chat_thread_id)
        WHERE t.service_request_id = $1`,
      [id],
    )
  ).rowCount;

const { limit: SENDS } = CHAT_SEND_RATE_LIMIT;

describe('chat send limit (R19.9)', () => {
  it(`allows ${SENDS} sends per sender per minute, then 429 with Retry-After and stores nothing`, async () => {
    await awayFromWindowEnd(CHAT_SEND_RATE_LIMIT.windowSeconds);
    const { requester, helper, id } = await chatScenario();
    for (let i = 0; i < SENDS; i += 1) {
      expect((await say(requester, id, `message ${i}`)).statusCode).toBe(201);
    }
    const limited = await say(requester, id, 'one too many');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expectRetryAfter(limited.headers['retry-after'], CHAT_SEND_RATE_LIMIT.windowSeconds);
    expect(await stored(id)).toBe(SENDS);
    // The other participant sends from their own budget.
    expect((await say(helper, id, 'on my way')).statusCode).toBe(201);
  });

  // Review of #388: the count is the upsert's own RETURNING, under the counter row's lock, so
  // parallel sends cannot all read the same total and all pass.
  it(`lets exactly ${SENDS} of ${SENDS + 1} parallel sends through and stores only those`, async () => {
    await awayFromWindowEnd(CHAT_SEND_RATE_LIMIT.windowSeconds);
    const { requester, id } = await chatScenario();
    const replies = await Promise.all(
      Array.from({ length: SENDS + 1 }, (_, i) => say(requester, id, `parallel ${i}`)),
    );
    const codes = replies.map((reply) => reply.statusCode);
    expect(codes.filter((code) => code === 201)).toHaveLength(SENDS);
    expect(codes.filter((code) => code === 429)).toHaveLength(1);
    expect(await stored(id)).toBe(SENDS);
  });

  // Review of #388: fixed windows allow up to 2x the limit across a boundary (CHANGELOG residual).
  // Pins that a spent previous window does not carry over, so a sliding window is a deliberate change.
  it(`allows a fresh ${SENDS} after a window boundary, whatever the previous window spent`, async () => {
    await awayFromWindowEnd(CHAT_SEND_RATE_LIMIT.windowSeconds);
    const { requester, id } = await chatScenario();
    const subject = rateLimitSubject(
      TEST_SESSION_SECRET,
      CHAT_SEND_RATE_LIMIT.bucket,
      `${requester.tenantId}:${requester.userId}`,
    );
    await pool().query(
      `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
       VALUES ($1, $2, to_timestamp((floor(extract(epoch FROM now()) / $3) - 1) * $3), $4)`,
      [CHAT_SEND_RATE_LIMIT.bucket, subject.key, CHAT_SEND_RATE_LIMIT.windowSeconds, SENDS],
    );
    for (let i = 0; i < SENDS; i += 1) {
      expect((await say(requester, id, `next window ${i}`)).statusCode).toBe(201);
    }
    const limited = await say(requester, id, 'one too many');
    expect(limited.statusCode).toBe(429);
    expectRetryAfter(limited.headers['retry-after'], CHAT_SEND_RATE_LIMIT.windowSeconds);
    expect(await counted(CHAT_SEND_RATE_LIMIT.bucket, requester)).toBe(2 * SENDS);
    expect(await stored(id)).toBe(SENDS);
  });

  it('replay does not consume: a repeated Idempotency-Key replays even past the limit', async () => {
    await awayFromWindowEnd(CHAT_SEND_RATE_LIMIT.windowSeconds);
    const { requester, helper, id } = await chatScenario();
    const key = randomUUID();
    expect((await say(requester, id, 'first', key)).statusCode).toBe(201);
    for (let replay = 0; replay < SENDS + 5; replay += 1) {
      const response = await say(requester, id, 'first', key);
      expect(response.statusCode).toBe(200);
      expect(response.json().replayed).toBe(true);
    }
    expect(await counted(CHAT_SEND_RATE_LIMIT.bucket, requester)).toBe(1);
    // The replay is scoped to its sender: the same key from the other participant is a new send.
    const reused = await say(helper, id, 'first', key);
    expect(reused.statusCode).toBe(201);
    expect(reused.json().replayed).toBe(false);
    expect(await counted(CHAT_SEND_RATE_LIMIT.bucket, helper)).toBe(1);
    for (let i = 1; i < SENDS; i += 1) {
      expect((await say(requester, id, `message ${i}`)).statusCode).toBe(201);
    }
    expect((await say(requester, id, 'one too many')).statusCode).toBe(429);
    expect((await say(requester, id, 'first', key)).statusCode).toBe(200);
    expect(await stored(id)).toBe(SENDS + 1);
  });
});
