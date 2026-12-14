/**
 * A helper's accept limit (R19.2 / D-068) and the commands a peer holder may run (R19.5), both
 * contributor proposals in suas-specs Round 19. Ported from the DA-1 security reproductions,
 * with the weakness assertions flipped to the fixed behaviour. Synthetic people only.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  CASE_REFUSED_MESSAGE,
  COMMAND_REFUSED_MESSAGE,
  executeCaseCommand,
  HolderCommandRefusedError,
  MAX_ACTIVE_HELPER_ACCEPTS,
  SERVICE_REQUEST_COMMANDS,
} from '../../src/coordination/index.js';
import { executeServiceRequestCommandInTx } from '../../src/coordination/requests.js';
import { withTransaction } from '../../src/db/transaction.js';
import { appPool, approveHelper, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
});

afterAll(async () => {
  await app.close();
});

/** A verified Santa Clara Veteran with an open case. */
async function veteranWithCase(tenantId: string): Promise<Actor & { caseId: string }> {
  const vet = await createPerson(app, {
    tenantId,
    label: 'vet',
    county: 'SANTA_CLARA',
    verified: true,
  });
  const opened = await app.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(vet),
  });
  expect(opened.statusCode).toBe(201);
  return { ...vet, caseId: opened.json().case_id as string };
}

/** A submitted FOOD request on the Veteran's case; returns its id. */
async function submittedRequest(vet: Actor & { caseId: string }): Promise<string> {
  const created = await app.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${vet.caseId}/service-requests`,
    headers: keyed(vet),
    payload: { category: 'FOOD', details: { meeting_place: 'Synthetic library' } },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().service_request_id as string;
  expect((await command(vet, id, 'SUBMIT')).statusCode).toBe(200);
  return id;
}

function helper(tenantId: string, label = 'helper'): Promise<Actor> {
  return createPerson(app, { tenantId, label, county: 'SANTA_CLARA' });
}

function accept(who: Actor, id: string) {
  return app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/accept`,
    headers: who.headers,
  });
}

function command(who: Actor, id: string, name: string, payload: Record<string, unknown> = {}) {
  return app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/commands/${name}`,
    headers: keyed(who),
    payload,
  });
}

async function statusOf(vet: Actor, id: string): Promise<string> {
  const read = await app.server.inject({
    method: 'GET',
    url: `/api/v0/service-requests/${id}`,
    headers: vet.headers,
  });
  return read.json().status as string;
}

describe('helper accept limit (R19.2)', () => {
  it('holds 3 requests, refuses the 4th with 409 HELPER_ACCEPT_LIMIT, and frees a place on release', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const ids: string[] = [];
    for (let index = 0; index <= MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      ids.push(await submittedRequest(vet));
    }
    const hoarder = await helper(tenantId, 'hoarder');
    const held = ids.slice(0, MAX_ACTIVE_HELPER_ACCEPTS);
    const extra = ids[MAX_ACTIVE_HELPER_ACCEPTS] as string;
    for (const id of held) expect((await accept(hoarder, id)).statusCode).toBe(200);

    const refused = await accept(hoarder, extra);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('HELPER_ACCEPT_LIMIT');
    // The client learns that a limit was hit, not its value (review of #390).
    expect(refused.json().error.message).not.toContain(String(MAX_ACTIVE_HELPER_ACCEPTS));
    // Refused means nothing was written: the request is still open to everyone else.
    expect(await statusOf(vet, extra)).toBe('SUBMITTED');
    // A replay of a held accept is not a new accept and still answers 200.
    expect((await accept(hoarder, held[0] as string)).statusCode).toBe(200);

    expect(
      (await command(hoarder, held[0] as string, 'RELEASE', { reason: 'busy' })).statusCode,
    ).toBe(200);
    expect((await accept(hoarder, extra)).statusCode).toBe(200);
  });

  it('does not count requests waiting on the Veteran: 3 FULFILLED and unconfirmed leave room', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const ids: string[] = [];
    for (let index = 0; index <= MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      ids.push(await submittedRequest(vet));
    }
    const doer = await helper(tenantId, 'doer');
    for (const id of ids.slice(0, MAX_ACTIVE_HELPER_ACCEPTS)) {
      expect((await accept(doer, id)).statusCode).toBe(200);
      await approveHelper(app, vet, id);
      expect((await command(doer, id, 'START')).statusCode).toBe(200);
      expect((await command(doer, id, 'FULFILL')).statusCode).toBe(200);
    }
    // The Veteran never confirms, so the helper can neither CLOSE nor RELEASE these.
    expect((await accept(doer, ids[MAX_ACTIVE_HELPER_ACCEPTS] as string)).statusCode).toBe(200);
  });

  // A request id from another tenant is not found, and the refusal takes nothing from it.
  it('answers 404 to a helper of another tenant and leaves the request open', async () => {
    const vet = await veteranWithCase(randomUUID());
    const id = await submittedRequest(vet);
    const elsewhere = await helper(randomUUID(), 'elsewhere');

    const refused = await accept(elsewhere, id);
    expect(refused.statusCode).toBe(404);
    expect(await statusOf(vet, id)).toBe('SUBMITTED');
    expect((await command(elsewhere, id, 'START')).statusCode).toBe(404);
  });

  // REOPEN keeps closed_at as the cycle boundary, so an earlier cycle's hold never takes a place.
  // The stale ACCEPTED row is forced in SQL: a real close needs every request terminal first.
  it('does not count a hold from before a REOPEN against the limit', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const hoarder = await helper(tenantId, 'hoarder');
    const old = await submittedRequest(vet);
    expect((await accept(hoarder, old)).statusCode).toBe(200);
    await appPool(app).query(
      `UPDATE support_cases SET status = 'CLOSED', closed_at = clock_timestamp() WHERE case_id = $1`,
      [vet.caseId],
    );
    await appPool(app).query(`UPDATE support_cases SET status = 'OPEN' WHERE case_id = $1`, [
      vet.caseId,
    ]);

    for (let index = 0; index < MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      expect((await accept(hoarder, await submittedRequest(vet))).statusCode).toBe(200);
    }
  });

  // The count above relies on REOPEN keeping closed_at; this pins it on the real case commands.
  it('keeps closed_at through a real CLOSE and REOPEN of the case', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);
    // R19.3 (#391): START needs the Veteran's approval first.
    await approveHelper(app, vet, id);
    const step = async (who: Actor, url: string, payload: Record<string, unknown> = {}) =>
      expect((await post(who, url, payload)).statusCode, url).toBe(200);
    await step(holder, `/cases/${vet.caseId}/commands/activate`);
    for (const name of ['START', 'FULFILL'])
      await step(holder, `/service-requests/${id}/commands/${name}`);
    await step(vet, `/service-requests/${id}/commands/CONFIRM`);
    await step(holder, `/service-requests/${id}/commands/CLOSE`);
    await step(holder, `/cases/${vet.caseId}/commands/resolve`, {
      requested: {},
      occurred: {},
      fulfilled: {},
      unresolved: {},
    });
    await step(holder, `/cases/${vet.caseId}/commands/close`);
    const closed = await caseCycle(vet.caseId);
    expect(closed.status).toBe('CLOSED');
    expect(closed.closed_at).not.toBeNull();

    await executeCaseCommand(appPool(app), {
      tenantId,
      caseId: vet.caseId,
      command: 'REOPEN',
      actorId: 'staff',
      actorType: 'SUAS_ADMIN',
      reason: 'synthetic',
    });
    const reopened = await caseCycle(vet.caseId);
    expect(reopened.status).not.toBe('CLOSED');
    expect(reopened.closed_at).toBe(closed.closed_at);
  });

  it('lets exactly one of two parallel accepts through at the limit minus one', async () => {
    const tenantId = randomUUID();
    const racer = await helper(tenantId, 'racer');
    // Separate cases, so only the helper's own row lock can serialize the two accepts.
    const ids: string[] = [];
    for (let index = 0; index <= MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      ids.push(await submittedRequest(await veteranWithCase(tenantId)));
    }
    for (const id of ids.slice(0, MAX_ACTIVE_HELPER_ACCEPTS - 1)) {
      expect((await accept(racer, id)).statusCode).toBe(200);
    }
    // Holding the helper's row parks both accepts together: at the limit's lock, or, were it
    // missing, at the chat thread's key check after both had already counted.
    const blocker = new Client({ connectionString: testDatabaseUrl() });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM users WHERE user_id = $1 FOR UPDATE', [racer.userId]);
      const racing = Promise.all(
        ids.slice(MAX_ACTIVE_HELPER_ACCEPTS - 1).map((id) => accept(racer, id)),
      );
      await waitForLockWaiters(blocker, 2);
      await blocker.query('COMMIT');
      const replies = await racing;
      expect(replies.map((reply) => reply.statusCode).sort()).toEqual([200, 409]);
      const loser = replies.find((reply) => reply.statusCode === 409);
      expect(loser?.json().error.code).toBe('HELPER_ACCEPT_LIMIT');
    } finally {
      await blocker.end();
    }
  });

  // Review of #390: a free that has not committed is still counted, so an accept racing a
  // release can only be refused too early, never let past the limit.
  it('still counts a place whose release has not committed: 409, then 200 after the commit', async () => {
    const tenantId = randomUUID();
    const holder = await helper(tenantId, 'holder');
    // Separate cases, so the uncommitted release holds no lock the accept needs.
    const ids: string[] = [];
    for (let index = 0; index <= MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      ids.push(await submittedRequest(await veteranWithCase(tenantId)));
    }
    const held = ids.slice(0, MAX_ACTIVE_HELPER_ACCEPTS);
    const extra = ids[MAX_ACTIVE_HELPER_ACCEPTS] as string;
    for (const id of held) expect((await accept(holder, id)).statusCode).toBe(200);

    const releaser = new Client({ connectionString: testDatabaseUrl() });
    await releaser.connect();
    try {
      await releaser.query('BEGIN');
      await executeServiceRequestCommandInTx(releaser, {
        tenantId,
        serviceRequestId: held[0] as string,
        command: 'RELEASE',
        actorId: holder.userId,
        actorType: 'USER',
        reason: 'synthetic',
      });
      const early = await accept(holder, extra);
      expect(early.statusCode).toBe(409);
      expect(early.json().error.code).toBe('HELPER_ACCEPT_LIMIT');
      await releaser.query('COMMIT');
    } finally {
      await releaser.end();
    }
    expect((await accept(holder, extra)).statusCode).toBe(200);
  });

  // Each accept's chat thread key-checks the requester's users row, which the other accept holds
  // as its limit lock; a FOR UPDATE limit lock blocked that check and deadlocked the pair.
  it('lets two people accept each other’s requests at the same moment', async () => {
    const tenantId = randomUUID();
    const first = await veteranWithCase(tenantId);
    const second = await veteranWithCase(tenantId);
    const firstRequest = await submittedRequest(first);
    const secondRequest = await submittedRequest(second);
    // Parks both accepts at their limit lock, so they leave it together.
    const blocker = new Client({ connectionString: testDatabaseUrl() });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM users WHERE user_id = ANY($1::uuid[]) FOR NO KEY UPDATE', [
        [first.userId, second.userId],
      ]);
      const crossing = Promise.all([accept(first, secondRequest), accept(second, firstRequest)]);
      await waitForLockWaiters(blocker, 2);
      await blocker.query('COMMIT');
      const replies = await crossing;
      expect(replies.map((reply) => reply.statusCode)).toEqual([200, 200]);
    } finally {
      await blocker.end();
    }
  });
});

function post(who: Actor, url: string, payload: Record<string, unknown> = {}) {
  return app.server.inject({ method: 'POST', url: `/api/v0${url}`, headers: keyed(who), payload });
}

async function caseCycle(caseId: string): Promise<{ status: string; closed_at: string | null }> {
  const read = await appPool(app).query<{ status: string; closed_at: string | null }>(
    'SELECT status, closed_at::text AS closed_at FROM support_cases WHERE case_id = $1',
    [caseId],
  );
  const row = read.rows[0];
  if (row === undefined) throw new Error('case not found');
  return row;
}

/** Polls until `count` backends in this database wait on a row lock (5 s at most). */
async function waitForLockWaiters(client: Client, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    // Inside a transaction the activity view is a cached snapshot until cleared.
    await client.query('SELECT pg_stat_clear_snapshot()');
    const waiting = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (Number(waiting.rows[0]?.n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`fewer than ${String(count)} accepts reached a lock wait`);
}

describe('peer holder command set (R19.5)', () => {
  const HOLDER = ['START', 'FULFILL', 'CLOSE', 'RELEASE'];
  const REQUESTER = ['SUBMIT', 'CANCEL', 'CONFIRM'];
  // Bodies that would pass validation, so a 403 comes from the gate, not a missing field.
  const BODY: Record<string, Record<string, unknown>> = {
    ESCALATE: { reason: 'synthetic' },
    RETURN_FROM_ESCALATION: { to: 'MATCHING' },
    ASSIGN: { grantee_id: randomUUID() },
    MARK_UNFULFILLABLE: { reason: 'synthetic' },
    DECLINE: { reason: 'synthetic' },
  };

  it('refuses every other command to the holder with 403 and leaves the request ACCEPTED', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);

    const refused = SERVICE_REQUEST_COMMANDS.filter(
      (name) => !HOLDER.includes(name) && !REQUESTER.includes(name),
    );
    expect(refused).toEqual(
      expect.arrayContaining([
        'ESCALATE',
        'RETURN_FROM_ESCALATION',
        'MARK_UNFULFILLABLE',
        'DECLINE',
        'REMATCH',
      ]),
    );
    const answers: Record<string, string> = {};
    for (const name of refused) {
      const reply = await command(holder, id, name, BODY[name] ?? {});
      answers[name] = `${String(reply.statusCode)} ${String(reply.json().error?.code)}`;
    }
    expect(answers).toEqual(Object.fromEntries(refused.map((name) => [name, '403 FORBIDDEN'])));
    expect(await statusOf(vet, id)).toBe('ACCEPTED');
  });

  // Review of #390: one text for every role, so a 403 does not tell the caller what they are.
  it('gives the holder and the requester the same 403 text', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);

    const refusals = [
      await command(holder, id, 'ESCALATE', { reason: 'synthetic' }),
      await command(holder, id, 'CANCEL', { reason: 'synthetic' }),
      await command(vet, id, 'START'),
      await command(holder, id, 'edit', { summary: 'synthetic' }),
      await app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/helper-approval`,
        headers: keyed(holder),
        payload: { decision: 'APPROVE' },
      }),
    ];
    for (const reply of refusals) {
      expect(reply.statusCode).toBe(403);
      expect(reply.json().error).toEqual({ code: 'FORBIDDEN', message: COMMAND_REFUSED_MESSAGE });
    }
    // The stale-holder check under the row lock answers the same text.
    const stranger = await helper(tenantId, 'stranger');
    await expect(
      withTransaction(appPool(app), (tx) =>
        executeServiceRequestCommandInTx(tx, {
          tenantId,
          serviceRequestId: id,
          command: 'START',
          actorId: stranger.userId,
          actorType: 'USER',
          requireHolder: true,
        }),
      ),
    ).rejects.toThrow(COMMAND_REFUSED_MESSAGE);
  });

  it('gives the requester and a helper on the case the same case-level 403 text', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);

    const refusals = [
      await app.server.inject({
        method: 'POST',
        url: `/api/v0/cases/${vet.caseId}/service-requests`,
        headers: keyed(holder),
        payload: { category: 'FOOD' },
      }),
      await app.server.inject({
        method: 'POST',
        url: `/api/v0/cases/${vet.caseId}/commands/activate`,
        headers: keyed(vet),
        payload: {},
      }),
      await app.server.inject({
        method: 'GET',
        url: `/api/v0/cases/${vet.caseId}/contact-attempts`,
        headers: vet.headers,
      }),
    ];
    for (const reply of refusals) {
      expect(reply.statusCode).toBe(403);
      expect(reply.json().error).toEqual({ code: 'FORBIDDEN', message: CASE_REFUSED_MESSAGE });
    }
    // The holder re-check inside the case command answers the same text.
    const stranger = await helper(tenantId, 'stranger');
    await expect(
      executeCaseCommand(appPool(app), {
        tenantId,
        caseId: vet.caseId,
        command: 'ACTIVATE',
        actorId: stranger.userId,
        actorType: 'USER',
      }),
    ).rejects.toThrow(CASE_REFUSED_MESSAGE);
  });

  // Review of #390: R19.5 holds inside the executor too, for callers that skip the HTTP route.
  it('refuses a non-holder command from the holder in the executor and still lets the System run it', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);
    const escalate = (actorType: 'USER' | 'SYSTEM') =>
      withTransaction(appPool(app), (tx) =>
        executeServiceRequestCommandInTx(tx, {
          tenantId,
          serviceRequestId: id,
          command: 'ESCALATE',
          actorId: holder.userId,
          actorType,
          reason: 'synthetic',
        }),
      );

    await expect(escalate('USER')).rejects.toBeInstanceOf(HolderCommandRefusedError);
    expect(await statusOf(vet, id)).toBe('ACCEPTED');
    expect((await escalate('SYSTEM')).status).toBe('ESCALATED');
  });

  it('lets the holder START, FULFILL and CLOSE one request and RELEASE another', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const run = await submittedRequest(vet);
    const released = await submittedRequest(vet);
    expect((await accept(holder, run)).statusCode).toBe(200);
    expect((await accept(holder, released)).statusCode).toBe(200);

    await approveHelper(app, vet, run);
    expect((await command(holder, run, 'START')).statusCode).toBe(200);
    expect((await command(holder, run, 'FULFILL')).statusCode).toBe(200);
    expect((await command(vet, run, 'CONFIRM')).statusCode).toBe(200);
    expect((await command(holder, run, 'CLOSE')).statusCode).toBe(200);
    expect(await statusOf(vet, run)).toBe('CLOSED');

    expect((await command(holder, released, 'RELEASE', { reason: 'busy' })).statusCode).toBe(200);
    expect(await statusOf(vet, released)).toBe('SUBMITTED');
  });

  it('moves nothing once the requester cancels: every holder command is refused', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const holder = await helper(tenantId);
    const id = await submittedRequest(vet);
    expect((await accept(holder, id)).statusCode).toBe(200);
    expect((await command(vet, id, 'CANCEL', { reason: 'synthetic' })).statusCode).toBe(200);

    // The status is re-read under the row lock, so a command after the cancel commit cannot
    // act on it: 409 while the holder still stands, 404 once a cancel also ends that (R19.1).
    for (const name of HOLDER) {
      const refused = await command(holder, id, name, { reason: 'synthetic' });
      expect([404, 409]).toContain(refused.statusCode);
    }
    expect(await statusOf(vet, id)).toBe('CANCELLED');
  });
});
