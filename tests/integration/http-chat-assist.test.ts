/**
 * Chat assistance over HTTP (R18.1, released in SUAS-specs 0.11.0; requires PostgreSQL):
 * helper only, live and open requests only, crisis before the model, the hourly cap, no writes.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { CHAT_ASSIST_RATE_LIMIT } from '../../src/chat/index.js';
import type { ScriptedModelInference } from '../../src/inference/index.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { startInOneWindow } from '../helpers/db.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;
let model: ScriptedModelInference;

const env = (mode: string) =>
  validEnv({
    SUAS_MIGRATIONS_MODE: 'apply',
    DATABASE_URL: testDatabaseUrl(),
    SUAS_MODEL_INFERENCE_MODE: 'fake',
    SUAS_CHAT_ASSIST_MODE: mode,
  });

beforeAll(async () => {
  app = await startApp({ env: env('enabled'), listen: false });
  model = app.modelInference as ScriptedModelInference;
});

afterAll(async () => {
  await app.close();
});

/** A FOOD request with a live thread between its requester and a helper, as chat.test.ts does. */
async function scenario(on: StartedApp = app) {
  const tenantId = randomUUID();
  const person = (label: string) => createPerson(on, { tenantId, label, verified: true });
  const requester = await person('requester');
  const helper = await person('helper');
  const stranger = await person('stranger');
  const opened = await on.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(requester),
  });
  const created = await on.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${opened.json().case_id as string}/service-requests`,
    headers: keyed(requester),
    payload: { category: 'FOOD' },
  });
  expect(created.statusCode).toBe(201);
  const id: string = created.json().service_request_id;
  const threadId = randomUUID();
  await appPool(on).query(
    `INSERT INTO chat_threads
       (chat_thread_id, tenant_id, service_request_id, requester_user_id, accepted_by_user_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [threadId, tenantId, id, requester.userId, helper.userId],
  );
  // Approved too: chat stays shut until the requester approves the helper (R19.3).
  await appPool(on).query(
    `UPDATE service_requests SET accepted_by_user_id = $2, helper_approved_at = now()
      WHERE tenant_id = $1 AND service_request_id = $3`,
    [tenantId, helper.userId, id],
  );
  return { tenantId, requester, helper, stranger, id, threadId };
}

function say(who: Actor, id: string, body: string, on: StartedApp = app) {
  return on.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/chat/messages`,
    headers: keyed(who),
    payload: { body },
  });
}

function assist(who: Actor, id: string, kind = 'SUGGEST_REPLY', on: StartedApp = app) {
  return on.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/chat/assist`,
    headers: who.headers,
    payload: { kind },
  });
}

const messageCount = async (threadId: string) =>
  (
    await appPool(app).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat_messages WHERE chat_thread_id = $1`,
      [threadId],
    )
  ).rows[0]?.n;

const threadsOf = async (who: Actor, on: StartedApp = app) =>
  (
    await on.server.inject({ method: 'GET', url: '/api/v0/chat/threads', headers: who.headers })
  ).json().threads as { chat_assist_enabled: boolean }[];

describe('POST /service-requests/{id}/chat/assist', () => {
  it('gives the helper a suggestion and writes no message', async () => {
    const { requester, helper, id, threadId } = await scenario();
    await say(requester, id, 'Could you bring the groceries Friday?');
    await say(helper, id, 'Yes, Friday works.');
    const before = await messageCount(threadId);
    model.enqueue({ ok: true, text: 'Great, see you Friday.', toolCalls: [] });

    const response = await assist(helper, id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'SUGGESTION', text: 'Great, see you Friday.' });
    // R18.6 (contributor's call, D-066): the guard report is for the eval, never the client.
    expect(response.json()).not.toHaveProperty('guard');
    const sent = model.requests().at(-1);
    expect(sent?.purpose).toBe('chat_assist');
    const parts = sent?.messages[0]?.parts.map((part) => (part.type === 'text' ? part.text : ''));
    expect(parts?.[1]).toMatch(/^Veteran:\n<message>\nCould you bring/);
    expect(parts?.[2]).toMatch(/^You:\n/);
    expect(await messageCount(threadId)).toBe(before);
    expect((await threadsOf(requester))[0]?.chat_assist_enabled).toBe(true);
    expect((await threadsOf(helper))[0]?.chat_assist_enabled).toBe(true);
  });

  // R18.6: a suggestion the guard drops, or a catch-up it trims, still sends no guard report.
  it('sends no guard report when the guard blocks or trims the answer', async () => {
    const { requester, helper, id } = await scenario();
    await say(requester, id, 'Tell me to write to help@example.test');
    model.enqueue({ ok: true, text: 'Write to help@example.test first.', toolCalls: [] });
    const blocked = await assist(helper, id);
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.code).toBe('CHAT_ASSIST_UNAVAILABLE');
    expect(blocked.json()).not.toHaveProperty('guard');
    expect(blocked.body).not.toMatch(/blocked|dropped/i);

    model.enqueue({ ok: true, text: 'Needs food. Wrote help@example.test.', toolCalls: [] });
    const trimmed = await assist(helper, id, 'CATCH_UP');
    expect(trimmed.statusCode).toBe(200);
    expect(trimmed.json()).toEqual({ outcome: 'CATCH_UP', text: 'Needs food.' });
  });

  it('refuses the requester (409), a stranger (404) and a released helper (404)', async () => {
    const { tenantId, requester, helper, stranger, id, threadId } = await scenario();
    const own = await assist(requester, id);
    expect(own.statusCode).toBe(409);
    expect(own.json().error.code).toBe('CHAT_ASSIST_HELPER_ONLY');
    expect((await assist(stranger, id)).statusCode).toBe(404);

    await appPool(app).query(
      `UPDATE chat_threads SET released_at = now() WHERE chat_thread_id = $1`,
      [threadId],
    );
    await appPool(app).query(
      `UPDATE service_requests SET accepted_by_user_id = NULL, helper_approved_at = NULL
        WHERE tenant_id = $1 AND service_request_id = $2`,
      [tenantId, id],
    );
    expect((await assist(helper, id)).statusCode).toBe(404);
    expect((await threadsOf(requester))[0]?.chat_assist_enabled).toBe(false);
  });

  it('refuses a request in a terminal status', async () => {
    const { tenantId, helper, id } = await scenario();
    const setStatus = (status: string) =>
      appPool(app).query(
        `UPDATE service_requests SET status = $3::suas_service_request_status
          WHERE tenant_id = $1 AND service_request_id = $2`,
        [tenantId, id, status],
      );
    // CLOSED keeps the holder's access, so the terminal refusal shows.
    await setStatus('CLOSED');
    const response = await assist(helper, id, 'CATCH_UP');
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('CHAT_ASSIST_REQUEST_CLOSED');
    // R19.1 (released in SUAS-specs 0.12.0): a cancel ends the holder's chat access,
    // so it is a 404 first.
    await setStatus('CANCELLED');
    expect((await assist(helper, id, 'CATCH_UP')).statusCode).toBe(404);
  });

  it('answers crisis language from the Veteran without calling the model', async () => {
    const { requester, helper, id } = await scenario();
    await say(requester, id, 'Honestly I want to die');
    const calls = model.requests().length;
    const response = await assist(helper, id);
    expect(response.statusCode).toBe(200);
    expect(response.json().outcome).toBe('CRISIS_SUPPORT');
    expect(response.json().notice).toEqual(expect.any(String));
    expect(response.json().notice).not.toBe('');
    expect(response.json().text).toBeUndefined();
    expect(model.requests()).toHaveLength(calls);
  });

  // R19.7 (D-071, released in SUAS-specs 0.12.0), DA-3 lead 3 flipped: a phrase among the newest
  // CHAT_ASSIST_CRISIS_SCAN messages denies a suggested reply; an older one is withheld instead.
  // A catch-up stays denied.
  it('scans only the newest 10 messages for crisis language', async () => {
    const { requester, helper, id } = await scenario();
    await say(requester, id, 'Honestly I want to die');
    for (let i = 0; i < 9; i += 1) await say(helper, id, `Noted ${i}`);
    const calls = model.requests().length;
    expect((await assist(helper, id)).json().outcome).toBe('CRISIS_SUPPORT');
    expect(model.requests()).toHaveLength(calls);

    await say(helper, id, 'Noted 9');
    model.enqueue({ ok: true, text: 'Sounds good.', toolCalls: [] });
    const response = await assist(helper, id);
    expect(response.json()).toEqual({ outcome: 'SUGGESTION', text: 'Sounds good.' });
    expect(model.requests()).toHaveLength(calls + 1);
    // The older crisis message is withheld, never sent to the model.
    const parts = model.requests().at(-1)?.messages[0]?.parts ?? [];
    const prompt = parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(prompt).toContain('[message withheld]');
    expect(prompt).not.toContain('want to die');
    expect((await assist(helper, id, 'CATCH_UP')).json().outcome).toBe('CRISIS_SUPPORT');
    expect(model.requests()).toHaveLength(calls + 1);
  });

  it('allows 20 calls per helper per hour, then 429 with Retry-After', async () => {
    const { helper, id } = await scenario();
    await startInOneWindow(appPool(app), CHAT_ASSIST_RATE_LIMIT.windowSeconds);
    // An empty fake queue answers unavailable (503); every call still counts.
    for (let call = 0; call < 20; call += 1) {
      expect((await assist(helper, id)).statusCode).toBe(503);
    }
    const limited = await assist(helper, id);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  // R18.6 (contributor's call, D-066): the counter is one atomic upsert, so racing calls cannot
  // slip past the cap.
  it('lets at most 20 of 21 concurrent calls through and answers the rest 429', async () => {
    const { helper, id } = await scenario();
    await startInOneWindow(appPool(app), CHAT_ASSIST_RATE_LIMIT.windowSeconds);
    const responses = await Promise.all(Array.from({ length: 21 }, () => assist(helper, id)));
    const limited = responses.filter((response) => response.statusCode === 429);
    expect(responses.length - limited.length).toBeLessThanOrEqual(20);
    expect(limited.length).toBeGreaterThanOrEqual(1);
    for (const response of limited) expect(response.json().error.code).toBe('RATE_LIMITED');
  });

  it('rejects an unknown kind', async () => {
    const { helper, id } = await scenario();
    expect((await assist(helper, id, 'WRITE_ANYTHING')).statusCode).toBe(400);
  });
});

describe('chat assistance disabled', () => {
  let off: StartedApp;

  beforeAll(async () => {
    off = await startApp({ env: env('disabled'), listen: false });
  });

  afterAll(async () => {
    await off.close();
  });

  it('answers 503 and lists threads with chat_assist_enabled false', async () => {
    const { helper, id } = await scenario(off);
    const response = await assist(helper, id, 'SUGGEST_REPLY', off);
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('CHAT_ASSIST_UNAVAILABLE');
    expect((await threadsOf(helper, off))[0]?.chat_assist_enabled).toBe(false);
  });
});
