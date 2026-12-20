/**
 * Reports over /api/v0 (R22.13, SUAS-specs 0.18.0; requires PostgreSQL).
 *
 * A party of a request reports the other party: a reason, a note and optionally one chat message
 * from a thread both were in, copied at filing time. Five a day per reporter. Filing also blocks
 * unless the reporter says not to. The note never enters an event.
 */

import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { withTransaction } from '../../src/db/index.js';
import { buildPilotExport, deleteAccount } from '../../src/privacy/index.js';
import { appPool, approveHelper, createPerson, keyed } from '../helpers/actors.js';
import { resetKernelTables, startInOneWindow } from '../helpers/db.js';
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

const NOTE = 'Private note: asked me for money';

const person = (tenantId: string, label: string) =>
  createPerson(app, { tenantId, label, county: 'SANTA_CLARA', verified: true });

const post = (who: Person, url: string, payload: object, key?: string) =>
  app.server.inject({
    method: 'POST',
    url: `/api/v0${url}`,
    headers: keyed(who, key),
    payload,
  });

const report = (who: Person, payload: object, key?: string) =>
  post(who, '/reports', { reason: 'SCAM_OR_MONEY', note: NOTE, ...payload }, key);

async function submittedRequest(requester: Person): Promise<string> {
  const opened = await post(requester, '/cases', {});
  expect([200, 201]).toContain(opened.statusCode);
  const created = await post(requester, `/cases/${opened.json().case_id}/service-requests`, {
    category: 'FOOD',
    details: { meeting_place: 'Main Street library' },
  });
  expect(created.statusCode).toBe(201);
  const id: string = created.json().service_request_id;
  expect((await post(requester, `/service-requests/${id}/commands/SUBMIT`, {})).statusCode).toBe(
    200,
  );
  return id;
}

async function acceptAndApprove(requester: Person, helper: Person, id: string): Promise<void> {
  const accepted = await app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/accept`,
    headers: helper.headers,
  });
  expect(accepted.statusCode).toBe(200);
  await approveHelper(app, requester, id);
}

async function say(who: Person, id: string, body: string): Promise<string> {
  const sent = await post(who, `/service-requests/${id}/chat/messages`, { body });
  expect(sent.statusCode).toBe(201);
  return sent.json().chat_message_id as string;
}

async function heldRequest() {
  const tenantId = randomUUID();
  const requester = await person(tenantId, 'requester');
  const helper = await person(tenantId, 'helper');
  const id = await submittedRequest(requester);
  await acceptAndApprove(requester, helper, id);
  return { tenantId, requester, helper, id };
}

const reportCount = async () =>
  Number((await appPool(app).query('SELECT count(*) AS n FROM user_reports')).rows[0]?.n);

describe('filing a report', () => {
  it('copies the cited message, blocks by default, and audits ids and reason only', async () => {
    const { requester, helper, id } = await heldRequest();
    const messageId = await say(helper, id, 'Send me $50 first');

    const filed = await report(requester, {
      service_request_id: id,
      chat_message_id: messageId,
    });
    expect(filed.statusCode, filed.body).toBe(201);
    const reportId: string = filed.json().report_id;
    expect(Object.keys(filed.json())).toEqual(['report_id']);

    const row = await appPool(app).query(
      `SELECT reporter_user_id, reported_user_id, service_request_id, reason, note,
              chat_message_id, message_copy, message_sender_user_id, status
         FROM user_reports WHERE report_id = $1`,
      [reportId],
    );
    expect(row.rows).toEqual([
      {
        reporter_user_id: requester.userId,
        reported_user_id: helper.userId,
        service_request_id: id,
        reason: 'SCAM_OR_MONEY',
        note: NOTE,
        chat_message_id: messageId,
        message_copy: 'Send me $50 first',
        message_sender_user_id: helper.userId,
        status: 'OPEN',
      },
    ]);
    // also_block defaults to true.
    const blocks = await appPool(app).query(
      `SELECT 1 FROM user_blocks WHERE blocker_user_id = $1 AND blocked_user_id = $2`,
      [requester.userId, helper.userId],
    );
    expect(blocks.rowCount).toBe(1);

    const audit = await appPool(app).query<{ actor_id: string; payload: object }>(
      `SELECT actor_id, payload FROM audit_events WHERE event_type = 'USER_REPORT_FILED'`,
    );
    expect(audit.rows).toEqual([
      { actor_id: requester.userId, payload: { report_id: reportId, reason: 'SCAM_OR_MONEY' } },
    ]);
    const everywhere = await appPool(app).query(
      `SELECT 1 FROM audit_events WHERE payload::text LIKE '%' || $1 || '%'
       UNION ALL SELECT 1 FROM domain_events WHERE payload::text LIKE '%' || $1 || '%'`,
      ['Private note'],
    );
    expect(everywhere.rowCount).toBe(0);
  });

  it('keeps the message copy after the message is removed', async () => {
    const { requester, helper, id } = await heldRequest();
    const messageId = await say(helper, id, 'evidence text');
    const filed = await report(requester, { service_request_id: id, chat_message_id: messageId });
    expect(filed.statusCode).toBe(201);

    await appPool(app).query('DELETE FROM chat_messages WHERE chat_message_id = $1', [messageId]);
    const row = await appPool(app).query<{ message_copy: string }>(
      'SELECT message_copy FROM user_reports WHERE report_id = $1',
      [filed.json().report_id],
    );
    expect(row.rows[0]?.message_copy).toBe('evidence text');
  });

  it('does not block when also_block is false, and lets a past holder report', async () => {
    const { requester, helper, id } = await heldRequest();
    expect(
      (await post(helper, `/service-requests/${id}/commands/RELEASE`, { reason: 'busy' }))
        .statusCode,
    ).toBe(200);
    const filed = await report(helper, {
      service_request_id: id,
      reason: 'HARASSMENT',
      also_block: false,
    });
    expect(filed.statusCode, filed.body).toBe(201);
    const row = await appPool(app).query(
      'SELECT reported_user_id, message_copy FROM user_reports WHERE report_id = $1',
      [filed.json().report_id],
    );
    expect(row.rows).toEqual([{ reported_user_id: requester.userId, message_copy: null }]);
    expect((await appPool(app).query('SELECT 1 FROM user_blocks')).rowCount).toBe(0);
  });

  it('refuses a bad reason or note, and a stranger, saving nothing', async () => {
    const { tenantId, requester, id } = await heldRequest();
    const stranger = await person(tenantId, 'stranger');
    expect((await report(requester, { service_request_id: id, reason: 'RUDE' })).statusCode).toBe(
      400,
    );
    expect((await report(requester, { service_request_id: id, note: '' })).statusCode).toBe(400);
    expect(
      (await report(requester, { service_request_id: id, note: 'x'.repeat(501) })).statusCode,
    ).toBe(400);
    expect((await report(stranger, { service_request_id: id })).statusCode).toBe(404);
    expect(await reportCount()).toBe(0);
  });

  it('replays the same Idempotency-Key without a second report', async () => {
    const { requester, id } = await heldRequest();
    const key = randomUUID();
    const first = await report(requester, { service_request_id: id }, key);
    const second = await report(requester, { service_request_id: id }, key);
    expect(first.statusCode).toBe(201);
    expect(second.json().report_id).toBe(first.json().report_id);
    expect(await reportCount()).toBe(1);
  });
});

describe('a cited message from elsewhere (Review Focus 3)', () => {
  it('answers 404 for a message of another request’s thread, and saves nothing', async () => {
    const { requester, helper, id } = await heldRequest();
    const other = await submittedRequest(requester);
    await acceptAndApprove(requester, helper, other);
    const elsewhere = await say(helper, other, 'on the other request');

    const refused = await report(requester, { service_request_id: id, chat_message_id: elsewhere });
    expect(refused.statusCode).toBe(404);
    expect(refused.json().error.code).toBe('NOT_FOUND');
    expect(await reportCount()).toBe(0);
    expect((await appPool(app).query('SELECT 1 FROM user_blocks')).rowCount).toBe(0);
  });

  it('answers 404 for a message the reporter sent themselves', async () => {
    const { requester, helper, id } = await heldRequest();
    await say(helper, id, 'a message from the helper');
    const own = await say(requester, id, 'my own words');

    const refused = await report(requester, { service_request_id: id, chat_message_id: own });
    expect(refused.statusCode).toBe(404);
    expect(await reportCount()).toBe(0);
    expect((await appPool(app).query('SELECT 1 FROM user_blocks')).rowCount).toBe(0);
  });

  it('answers 404 for a message of a thread the reporter was not in', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    expect(
      (await post(helper, `/service-requests/${id}/commands/RELEASE`, { reason: 'busy' }))
        .statusCode,
    ).toBe(200);
    const next = await person(tenantId, 'next-helper');
    await acceptAndApprove(requester, next, id);
    const notTheirs = await say(next, id, 'between the requester and the next helper');

    const refused = await report(helper, { service_request_id: id, chat_message_id: notTheirs });
    expect(refused.statusCode).toBe(404);
    expect(
      (await report(helper, { service_request_id: id, chat_message_id: randomUUID() })).statusCode,
    ).toBe(404);
    expect(await reportCount()).toBe(0);
  });
});

describe('the daily limit (Review Focus 4)', () => {
  it('answers the sixth report in a day with the usual 429 and saves nothing', async () => {
    const { requester, id } = await heldRequest();
    await startInOneWindow(appPool(app), 24 * 60 * 60);
    for (let n = 0; n < 5; n += 1) {
      const filed = await report(requester, { service_request_id: id, also_block: false });
      expect(filed.statusCode, filed.body).toBe(201);
    }
    const sixth = await report(requester, { service_request_id: id, also_block: false });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error.code).toBe('RATE_LIMITED');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    expect(await reportCount()).toBe(5);
  });
});

describe('account deletion and export', () => {
  it('clears a deleted reporter’s note, copy and id, and keeps a report about a deleted person', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const messageId = await say(helper, id, 'copied text');
    const byRequester = (
      await report(requester, { service_request_id: id, chat_message_id: messageId })
    ).json().report_id as string;
    const byHelper = (
      await report(helper, { service_request_id: id, also_block: false, reason: 'OTHER' })
    ).json().report_id as string;

    await withTransaction(appPool(app), (tx) =>
      deleteAccount(
        tx,
        { tenantId, userId: requester.userId },
        { actorType: 'SYSTEM', actorId: 'test', payload: {} },
      ),
    );
    const rows = await appPool(app).query(
      `SELECT report_id, reporter_user_id, reported_user_id, note, message_copy, reason
         FROM user_reports ORDER BY created_at`,
    );
    expect(rows.rows).toEqual([
      {
        report_id: byRequester,
        reporter_user_id: null,
        reported_user_id: helper.userId,
        note: null,
        message_copy: null,
        reason: 'SCAM_OR_MONEY',
      },
      {
        report_id: byHelper,
        reporter_user_id: helper.userId,
        reported_user_id: requester.userId,
        note: NOTE,
        message_copy: null,
        reason: 'OTHER',
      },
    ]);
  });

  it('exports the reports a person filed, not the reports about them', async () => {
    const { tenantId, requester, helper, id } = await heldRequest();
    const reportId = (await report(requester, { service_request_id: id })).json()
      .report_id as string;

    const exported = async (subjectUserId: string) => {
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
      const text = Buffer.concat([decipher.update(result.ciphertext), decipher.final()]).toString();
      const { files } = JSON.parse(text) as { files: Record<string, string> };
      return { reports: JSON.parse(files['user_reports.json'] ?? 'null') as unknown, text };
    };
    const mine = await exported(requester.userId);
    expect(mine.reports).toEqual([expect.objectContaining({ report_id: reportId, note: NOTE })]);
    const theirs = await exported(helper.userId);
    expect(theirs.reports).toEqual([]);
    expect(theirs.text).not.toContain('Private note');
  });
});
