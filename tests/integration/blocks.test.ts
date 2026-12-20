/**
 * Blocks over /api/v0 (R22.12, SUAS-specs 0.18.0; requires PostgreSQL).
 *
 * A person blocks the other party of a request they shared. The block works both ways and at
 * once: open requests hide, accept and chat answer 404, and a live hold between them ends as an
 * ordinary-looking System release. Nothing tells the blocked person a block exists.
 */

import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { insertChatMessage } from '../../src/chat/messages.js';
import { repairMissedRequestNotices } from '../../src/coordination/request-notices.js';
import { withTransaction } from '../../src/db/index.js';
import { blockUser } from '../../src/moderation/index.js';
import { buildPilotExport, deleteAccount } from '../../src/privacy/index.js';
import { appPool, approveHelper, createPerson, keyed } from '../helpers/actors.js';
import { resetKernelTables } from '../helpers/db.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
});

beforeEach(() => resetKernelTables(appPool(app)));

afterAll(async () => {
  await app.close();
});

interface Person {
  readonly tenantId: string;
  readonly userId: string;
  readonly headers: Record<string, string>;
}

const person = (tenantId: string, label: string) =>
  createPerson(app, {
    tenantId,
    label,
    county: 'SANTA_CLARA',
    verified: true,
    displayName: `${label} name`,
  });

const inject = (method: 'GET' | 'POST' | 'DELETE', who: Person, url: string, payload?: object) =>
  app.server.inject({
    method,
    url: `/api/v0${url}`,
    headers: method === 'GET' ? who.headers : keyed(who),
    ...(payload !== undefined ? { payload } : {}),
  });

const block = (who: Person, payload: object) => inject('POST', who, '/me/blocks', payload);
const unblock = (who: Person, blockId: string) =>
  inject('POST', who, `/me/blocks/${blockId}/commands/remove`, {});
const command = (who: Person, id: string, name: string, payload: object = {}) =>
  inject('POST', who, `/service-requests/${id}/commands/${name}`, payload);
const accept = (who: Person, id: string) =>
  app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/accept`,
    headers: who.headers,
  });
const say = (who: Person, id: string, body: string) =>
  inject('POST', who, `/service-requests/${id}/chat/messages`, { body });

async function submittedRequest(requester: Person): Promise<string> {
  const opened = await inject('POST', requester, '/cases');
  expect([200, 201]).toContain(opened.statusCode);
  const created = await inject(
    'POST',
    requester,
    `/cases/${opened.json().case_id}/service-requests`,
    {
      category: 'FOOD',
      details: { meeting_place: 'Main Street library' },
    },
  );
  expect(created.statusCode).toBe(201);
  const id: string = created.json().service_request_id;
  const submitted = await inject('POST', requester, `/service-requests/${id}/commands/SUBMIT`, {});
  expect(submitted.statusCode).toBe(200);
  return id;
}

async function openIds(who: Person): Promise<string[]> {
  const response = await inject('GET', who, '/service-requests?ownership=open');
  expect(response.statusCode).toBe(200);
  const body: { service_requests: { service_request_id: string }[] } = response.json();
  return body.service_requests.map((item) => item.service_request_id);
}

/** Status, code and message of an error answer, to compare two answers as the caller sees them. */
function errorAnswer(response: Awaited<ReturnType<typeof inject>>) {
  const body: { error?: { code?: string; message?: string } } = response.json();
  return { status: response.statusCode, code: body.error?.code, message: body.error?.message };
}

/** What a requester's chat read and send answer on a request nobody has accepted. */
async function neverAcceptedChat(requester: Person) {
  const id = await submittedRequest(requester);
  return {
    read: errorAnswer(await inject('GET', requester, `/service-requests/${id}/chat/messages`)),
    send: errorAnswer(await say(requester, id, 'hello?')),
  };
}

async function threadIds(who: Person): Promise<string[]> {
  const response = await inject('GET', who, '/chat/threads');
  expect(response.statusCode).toBe(200);
  const body: { threads: { service_request_id: string }[] } = response.json();
  return body.threads.map((thread) => thread.service_request_id);
}

/** A requester and the helper who accepted and was approved, in a fresh tenant. */
async function heldRequest() {
  const tenantId = randomUUID();
  const requester = await person(tenantId, 'requester');
  const helper = await person(tenantId, 'helper');
  const id = await submittedRequest(requester);
  expect((await accept(helper, id)).statusCode).toBe(200);
  await approveHelper(app, requester, id);
  return { tenantId, requester, helper, id };
}

async function requestRow(id: string) {
  const result = await appPool(app).query<{
    status: string;
    accepted_by_user_id: string | null;
    status_reason: string | null;
  }>(
    `SELECT status, accepted_by_user_id, status_reason FROM service_requests
      WHERE service_request_id = $1`,
    [id],
  );
  return result.rows[0];
}

async function noticesFor(id: string) {
  const result = await appPool(app).query<{ recipient_user_id: string; reason: string }>(
    // The accept's own offer notice to the requester is not about the block.
    `SELECT recipient_user_id, reason FROM notifications
      WHERE subject_id = $1 AND reason <> 'service_request_helper_offered'
      ORDER BY created_at`,
    [id],
  );
  return result.rows;
}

/** The D-007 export of one person, decrypted, as parsed JSON files. */
async function exportedFiles(tenantId: string, subjectUserId: string) {
  const key = randomBytes(32);
  const result = await buildPilotExport(appPool(app), {
    tenantId,
    subjectUserId,
    kind: 'EXPORT',
    requestId: `export-${randomUUID()}`,
    verifier: 'test',
    authorizer: 'test',
    affectedSystems: ['system_of_record'],
    actorId: 'test',
    encryptionKey: key,
  });
  const decipher = createDecipheriv('aes-256-gcm', key, result.iv);
  decipher.setAuthTag(result.authTag);
  const plaintext = Buffer.concat([decipher.update(result.ciphertext), decipher.final()]);
  const { files } = JSON.parse(plaintext.toString()) as { files: Record<string, string> };
  return Object.fromEntries(
    Object.entries(files)
      .filter(([name]) => name.endsWith('.json'))
      .map(([name, text]) => [name, JSON.parse(text) as unknown]),
  );
}

describe('who may block', () => {
  it('answers 404 without a shared request, by request id or by user id', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const stranger = await person(tenantId, 'stranger');
    const id = await submittedRequest(requester);

    expect((await block(stranger, { service_request_id: id })).statusCode).toBe(404);
    expect((await block(stranger, { user_id: requester.userId })).statusCode).toBe(404);
    // Nobody has accepted, so the requester has nobody to block either.
    expect((await block(requester, { service_request_id: id })).statusCode).toBe(404);
    expect((await block(requester, { user_id: requester.userId })).statusCode).toBe(404);
    expect((await block(requester, { service_request_id: randomUUID() })).statusCode).toBe(404);
    const both = await block(requester, { service_request_id: id, user_id: stranger.userId });
    expect(both.statusCode).toBe(400);
    const stored = await appPool(app).query('SELECT 1 FROM user_blocks');
    expect(stored.rowCount).toBe(0);
  });

  it('lets a past holder and the requester block each other by request or user id', async () => {
    const { requester, helper, id } = await heldRequest();
    const released = await inject('POST', helper, `/service-requests/${id}/commands/RELEASE`, {
      reason: 'cannot make it',
    });
    expect(released.statusCode).toBe(200);

    const first = await block(requester, { service_request_id: id });
    expect(first.statusCode, first.body).toBe(201);
    const again = await block(requester, { user_id: helper.userId });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect((await block(helper, { user_id: requester.userId })).statusCode).toBe(201);
  });
});

describe('a block ends a live hold', () => {
  it('releases as the System, sends the requester the ordinary notice, and tells the helper nothing', async () => {
    const { requester, helper, id } = await heldRequest();
    const blocked = await block(helper, { service_request_id: id });
    expect(blocked.statusCode, blocked.body).toBe(201);

    expect(await requestRow(id)).toEqual({
      status: 'SUBMITTED',
      accepted_by_user_id: null,
      status_reason: 'Ended by a block',
    });
    const release = await appPool(app).query<{ actor_type: string; payload: object }>(
      `SELECT actor_type, payload FROM audit_events
        WHERE event_type = 'SERVICE_REQUEST_RELEASED' AND target_id = $1`,
      [id],
    );
    expect(release.rows.map((row) => row.actor_type)).toEqual(['SYSTEM']);
    expect(await noticesFor(id)).toEqual([
      { recipient_user_id: requester.userId, reason: 'service_request_released' },
    ]);

    // The repair sweep never sends the helper the approval-timeout notice for this release.
    await repairMissedRequestNotices(appPool(app), { now: new Date(Date.now() + 10 * 60_000) });
    expect(await noticesFor(id)).toEqual([
      { recipient_user_id: requester.userId, reason: 'service_request_released' },
    ]);
    const mine = await inject('GET', helper, '/service-requests?ownership=mine');
    expect(mine.json().service_requests).toEqual([]);
  });

  it('releases a started (IN_PROGRESS) hold the same way (R22.12 (b))', async () => {
    const { requester, helper, id } = await heldRequest();
    expect((await command(helper, id, 'START')).statusCode).toBe(200);
    expect((await block(helper, { service_request_id: id })).statusCode).toBe(201);
    expect(await requestRow(id)).toEqual({
      status: 'SUBMITTED',
      accepted_by_user_id: null,
      status_reason: 'Ended by a block',
    });
    expect(await noticesFor(id)).toEqual([
      { recipient_user_id: requester.userId, reason: 'service_request_released' },
    ]);
  });

  it('keeps a FULFILLED request as it is, and still closes chat between the two', async () => {
    const { requester, helper, id } = await heldRequest();
    expect((await command(helper, id, 'START')).statusCode).toBe(200);
    expect((await command(helper, id, 'FULFILL')).statusCode).toBe(200);
    expect((await say(helper, id, 'Dropped it off')).statusCode).toBe(201);

    expect((await block(requester, { service_request_id: id })).statusCode).toBe(201);
    expect(await requestRow(id)).toMatchObject({
      status: 'FULFILLED',
      accepted_by_user_id: helper.userId,
    });
    const read = await inject('GET', helper, `/service-requests/${id}/chat/messages`);
    expect(read.statusCode).toBe(404);
    expect((await say(helper, id, 'still there?')).statusCode).toBe(404);
    const requesterRead = await inject('GET', requester, `/service-requests/${id}/chat/messages`);
    expect(errorAnswer(requesterRead)).toMatchObject({ status: 409, code: 'CHAT_UNAVAILABLE' });
  });

  it('a repeat block releases a hold that came back between the two', async () => {
    const { helper, id } = await heldRequest();
    const first = await block(helper, { service_request_id: id });
    expect(first.statusCode).toBe(201);
    // Drift: a hold between the two people exists again despite the block.
    await appPool(app).query(
      `UPDATE service_requests
          SET status = 'ACCEPTED', accepted_by_user_id = $2, accepted_at = now(),
              helper_approved_at = now()
        WHERE service_request_id = $1`,
      [id, helper.userId],
    );

    const again = await block(helper, { service_request_id: id });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(await requestRow(id)).toEqual({
      status: 'SUBMITTED',
      accepted_by_user_id: null,
      status_reason: 'Ended by a block',
    });
  });

  it('sends no notice to a requester who blocked their own helper', async () => {
    const { requester, id } = await heldRequest();
    expect((await block(requester, { service_request_id: id })).statusCode).toBe(201);
    expect((await requestRow(id))?.status).toBe('SUBMITTED');
    expect(await noticesFor(id)).toEqual([]);
  });

  it('audits the block with ids only, and is silent to the blocked person', async () => {
    const { requester, helper, id } = await heldRequest();
    const blocked = await block(requester, { service_request_id: id });
    const blockId: string = blocked.json().block_id;

    const audit = await appPool(app).query<{
      actor_type: string;
      actor_id: string;
      aggregate_id: string;
      payload: object;
    }>(
      `SELECT actor_type, actor_id, aggregate_id, payload FROM audit_events
        WHERE event_type = 'USER_BLOCKED'`,
    );
    expect(audit.rows).toEqual([
      {
        actor_type: 'USER',
        actor_id: requester.userId,
        aggregate_id: requester.userId,
        payload: { block_id: blockId, blocked_user_id: helper.userId },
      },
    ]);

    const listed = await inject('GET', requester, '/me/blocks');
    expect(listed.json().blocks).toEqual([
      { block_id: blockId, display_name: 'helper name', created_at: expect.any(String) },
    ]);
    expect((await inject('GET', helper, '/me/blocks')).json().blocks).toEqual([]);
  });
});

describe('what a block stops, both ways', () => {
  it('hides each person’s open requests from the other, and unblock restores them but not the hold', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const other = await submittedRequest(requester);
    const helpersOwn = await submittedRequest(helper);
    expect(await openIds(helper)).toContain(other);
    expect(await openIds(requester)).toContain(helpersOwn);

    const blocked = await block(helper, { service_request_id: id });
    expect(blocked.statusCode).toBe(201);
    expect(await openIds(helper)).not.toContain(other);
    expect(await openIds(helper)).not.toContain(id);
    expect(await openIds(requester)).not.toContain(helpersOwn);
    // A bystander still sees everything.
    const bystander = await person(tenantId, 'bystander');
    expect(await openIds(bystander)).toEqual(expect.arrayContaining([id, other, helpersOwn]));

    // Unblock is a command (R22.12 (e)); no DELETE method exists, and trying one removes nothing.
    const blockId: string = blocked.json().block_id;
    expect((await inject('DELETE', helper, `/me/blocks/${blockId}`)).statusCode).toBe(404);
    expect(await openIds(helper)).not.toContain(other);
    const removed = await unblock(helper, blockId);
    expect(removed.statusCode).toBe(204);
    expect(await openIds(helper)).toEqual(expect.arrayContaining([id, other]));
    expect(await openIds(requester)).toContain(helpersOwn);
    expect((await requestRow(id))?.accepted_by_user_id).toBeNull();
    const audit = await appPool(app).query(
      `SELECT 1 FROM audit_events WHERE event_type = 'USER_UNBLOCKED' AND actor_id = $1`,
      [helper.userId],
    );
    expect(audit.rowCount).toBe(1);

    // Only the blocker can remove their block, and a removed one is gone.
    expect((await unblock(helper, blockId)).statusCode).toBe(404);
  });

  it('refuses another person’s block id', async () => {
    const { requester, helper, id } = await heldRequest();
    const blocked = await block(requester, { service_request_id: id });
    const blockId: string = blocked.json().block_id;
    expect((await unblock(helper, blockId)).statusCode).toBe(404);
    expect((await inject('GET', requester, '/me/blocks')).json().blocks).toHaveLength(1);
  });

  it('gives a blocked helper still on the board page a 404 on accept, never a hint (Review Focus 1)', async () => {
    const { requester, helper, id } = await heldRequest();
    const other = await submittedRequest(requester);
    // The helper's board page was loaded before the block.
    expect(await openIds(helper)).toContain(other);

    expect((await block(requester, { service_request_id: id })).statusCode).toBe(201);
    for (const target of [other, id]) {
      const refused = await accept(helper, target);
      expect(refused.statusCode).toBe(404);
      expect(refused.json().error.code).toBe('NOT_FOUND');
    }
  });

  it('closes chat read, send and the thread list for both people', async () => {
    const { requester, helper, id } = await heldRequest();
    expect((await say(helper, id, 'On my way')).statusCode).toBe(201);
    expect(await threadIds(requester)).toContain(id);

    expect((await block(helper, { service_request_id: id })).statusCode).toBe(201);
    expect((await inject('GET', helper, `/service-requests/${id}/chat/messages`)).statusCode).toBe(
      404,
    );
    expect((await say(helper, id, 'hello?')).statusCode).toBe(404);
    // The requester sees their request as if nobody had accepted it: no 404 that hints at a block.
    const unaccepted = await neverAcceptedChat(requester);
    expect(unaccepted.read).toMatchObject({ status: 409, code: 'CHAT_UNAVAILABLE' });
    expect(
      errorAnswer(await inject('GET', requester, `/service-requests/${id}/chat/messages`)),
    ).toEqual(unaccepted.read);
    expect(errorAnswer(await say(requester, id, 'hello?'))).toEqual(unaccepted.send);
    for (const who of [requester, helper]) expect(await threadIds(who)).not.toContain(id);
  });

  it('answers a requester blocked by their helper as a never-accepted request, and 404 for the named thread', async () => {
    const { requester, helper, id } = await heldRequest();
    const thread = await appPool(app).query<{ chat_thread_id: string }>(
      `SELECT chat_thread_id FROM chat_threads WHERE service_request_id = $1`,
      [id],
    );
    const chatThreadId = thread.rows[0]?.chat_thread_id ?? '';
    expect((await block(helper, { service_request_id: id })).statusCode).toBe(201);

    const unaccepted = await neverAcceptedChat(requester);
    const read = await inject('GET', requester, `/service-requests/${id}/chat/messages`);
    expect(errorAnswer(read)).toEqual(unaccepted.read);
    const named = await inject(
      'GET',
      requester,
      `/service-requests/${id}/chat/messages?thread=${chatThreadId}`,
    );
    expect(named.statusCode).toBe(404);
    expect(named.json().error.code).toBe('NOT_FOUND');
  });
});

describe('the outcome check across a block', () => {
  type Blocker = 'requester' | 'helper';
  /** A FULFILLED request between the two, before any block. */
  async function fulfilled() {
    const held = await heldRequest();
    for (const name of ['START', 'FULFILL']) {
      expect((await command(held.helper, held.id, name)).statusCode).toBe(200);
    }
    return held;
  }
  /** A FULFILLED request, then a block by `blocker` of the other person. */
  async function fulfilledThenBlocked(blocker: Blocker) {
    const held = await fulfilled();
    const [by, of] =
      blocker === 'requester' ? [held.requester, held.helper] : [held.helper, held.requester];
    expect((await block(by, { user_id: of.userId })).statusCode).toBe(201);
    return held;
  }
  const answer = (who: Person, id: string, payload: object) =>
    inject('POST', who, `/service-requests/${id}/commands/answer-outcome`, payload);
  async function helperNotices(id: string, helperId: string) {
    return (await noticesFor(id)).filter((notice) => notice.recipient_user_id === helperId);
  }
  async function storedOutcome(id: string) {
    const result = await appPool(app).query<{
      answer: string;
      thanks: string | null;
      helper_user_id: string | null;
    }>(
      `SELECT answer, thanks, helper_user_id FROM request_outcomes WHERE service_request_id = $1`,
      [id],
    );
    return result.rows;
  }
  /** The fields of the request detail a person sees, without ids or times. */
  async function detailView(who: Person, id: string) {
    const response = await inject('GET', who, `/service-requests/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    const body: Record<string, unknown> & { outcome: Record<string, unknown> | null } =
      response.json();
    return {
      status: body.status,
      viewer_role: body.viewer_role,
      counterpart_display_name: body.counterpart_display_name,
      helper_approved: body.helper_approved,
      outcome:
        body.outcome === null ? null : { answer: body.outcome.answer, thanks: body.outcome.thanks },
    };
  }

  it('sends a No back to the board when the requester blocked, with no disputed notice', async () => {
    const { requester, helper, id } = await fulfilledThenBlocked('requester');
    const answered = await answer(requester, id, { answer: 'NO' });
    expect(answered.statusCode, answered.body).toBe(200);
    expect(answered.json().status).toBe('SUBMITTED');
    expect(await requestRow(id)).toEqual({
      status: 'SUBMITTED',
      accepted_by_user_id: null,
      status_reason: 'Ended by a block',
    });
    const release = await appPool(app).query<{ actor_type: string; actor_id: string }>(
      `SELECT actor_type, actor_id FROM audit_events
        WHERE event_type = 'SERVICE_REQUEST_RELEASED' AND target_id = $1`,
      [id],
    );
    expect(release.rows).toEqual([{ actor_type: 'SYSTEM', actor_id: 'user-block' }]);
    expect(await storedOutcome(id)).toEqual([
      { answer: 'NO', thanks: null, helper_user_id: helper.userId },
    ]);
    expect(await helperNotices(id, helper.userId)).toEqual([]);
  });

  it('runs an ordinary dispute when only the helper blocked, with no disputed notice', async () => {
    const control = await fulfilled();
    expect((await answer(control.requester, control.id, { answer: 'NO' })).statusCode).toBe(200);

    const { requester, helper, id } = await fulfilledThenBlocked('helper');
    const answered = await answer(requester, id, { answer: 'NO' });
    expect(answered.statusCode, answered.body).toBe(200);
    expect(answered.json().status).toBe('IN_PROGRESS');
    expect(await requestRow(id)).toMatchObject({
      status: 'IN_PROGRESS',
      accepted_by_user_id: helper.userId,
    });
    // The requester sees exactly what an unblocked dispute shows.
    expect(await detailView(requester, id)).toEqual(
      await detailView(control.requester, control.id),
    );
    const release = await appPool(app).query(
      `SELECT 1 FROM audit_events WHERE event_type = 'SERVICE_REQUEST_RELEASED' AND target_id = $1`,
      [id],
    );
    expect(release.rowCount).toBe(0);
    expect(await helperNotices(id, helper.userId)).toEqual([]);
    expect(await helperNotices(control.id, control.helper.userId)).toEqual([
      { recipient_user_id: control.helper.userId, reason: 'service_request_disputed' },
    ]);
  });

  for (const blocker of ['requester', 'helper'] as const) {
    it(`keeps a Partly thank-you when the ${blocker} blocked, hides it from the helper and sends no notice`, async () => {
      const { requester, helper, id } = await fulfilledThenBlocked(blocker);
      const answered = await answer(requester, id, { answer: 'PARTLY', thanks: 'Thank you' });
      expect(answered.statusCode, answered.body).toBe(200);
      expect((await requestRow(id))?.status).toBe('CONFIRMED');
      expect(await storedOutcome(id)).toEqual([
        { answer: 'PARTLY', thanks: 'Thank you', helper_user_id: helper.userId },
      ]);
      expect((await detailView(requester, id)).outcome).toEqual({
        answer: 'PARTLY',
        thanks: 'Thank you',
      });
      expect((await detailView(helper, id)).outcome).toEqual({ answer: 'PARTLY', thanks: null });
      expect(await helperNotices(id, helper.userId)).toEqual([]);
    });
  }

  it('sees a block committed while the answer waits for its locks', async () => {
    const { tenantId, requester, helper, id } = await fulfilled();
    const client = await appPool(app).connect();
    let answered: ReturnType<typeof answer> | undefined;
    try {
      await client.query('BEGIN');
      await blockUser(client, { tenantId, blockerId: requester.userId, blockedId: helper.userId });
      answered = answer(requester, id, { answer: 'NO' });
      // Give the answer time to reach the Support Case lock the block holds.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const response = await answered;
    expect(response.statusCode, response.body).toBe(200);
    expect(await requestRow(id)).toEqual({
      status: 'SUBMITTED',
      accepted_by_user_id: null,
      status_reason: 'Ended by a block',
    });
    expect(await helperNotices(id, helper.userId)).toEqual([]);
  });
});

describe('a block while a chat send is in flight (Review Focus 2)', () => {
  it('a send that waits behind the block gets 404 and stores nothing', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const pool = appPool(app);
    const client = await pool.connect();
    let send: ReturnType<typeof say> | undefined;
    try {
      await client.query('BEGIN');
      await blockUser(client, { tenantId, blockerId: requester.userId, blockedId: helper.userId });
      send = say(helper, id, 'sent during the block');
      // Give the send time to reach the thread lock the block holds.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await send).statusCode).toBe(404);
    const stored = await pool.query(
      `SELECT 1 FROM chat_messages m JOIN chat_threads t ON t.chat_thread_id = m.chat_thread_id
        WHERE t.service_request_id = $1`,
      [id],
    );
    expect(stored.rowCount).toBe(0);
  });

  it('a send that holds the thread first lands before the block, which then waits', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const pool = appPool(app);
    const thread = await pool.query<{ chat_thread_id: string }>(
      `SELECT chat_thread_id FROM chat_threads WHERE service_request_id = $1`,
      [id],
    );
    const chatThreadId = thread.rows[0]?.chat_thread_id ?? '';
    const client = await pool.connect();
    let blocked: ReturnType<typeof block> | undefined;
    try {
      await client.query('BEGIN');
      await insertChatMessage(client, {
        tenantId,
        chatThreadId,
        senderUserId: helper.userId,
        body: 'landed first',
      });
      blocked = block(requester, { service_request_id: id });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await blocked).statusCode).toBe(201);
    const order = await pool.query<{ before: boolean }>(
      `SELECT m.created_at <= t.released_at AS before
         FROM chat_messages m JOIN chat_threads t ON t.chat_thread_id = m.chat_thread_id
        WHERE t.chat_thread_id = $1`,
      [chatThreadId],
    );
    expect(order.rows).toEqual([{ before: true }]);
  });
});

describe('account deletion and export', () => {
  it('deletes every block involving a deleted person', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    expect((await block(requester, { service_request_id: id })).statusCode).toBe(201);
    expect((await block(helper, { user_id: requester.userId })).statusCode).toBe(201);

    await withTransaction(appPool(app), (tx) =>
      deleteAccount(
        tx,
        { tenantId, userId: helper.userId },
        { actorType: 'SYSTEM', actorId: 'test', payload: {} },
      ),
    );
    const left = await appPool(app).query('SELECT 1 FROM user_blocks');
    expect(left.rowCount).toBe(0);
  });

  it('exports the blocks a person made, not the blocks against them', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const blockId: string = (await block(requester, { service_request_id: id })).json().block_id;

    const mine = await exportedFiles(tenantId, requester.userId);
    expect(mine['user_blocks.json']).toEqual([expect.objectContaining({ block_id: blockId })]);
    expect((await exportedFiles(tenantId, helper.userId))['user_blocks.json']).toEqual([]);
  });
});
