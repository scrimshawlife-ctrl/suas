/**
 * Operator actions on reports (R22.14, SUAS-specs 0.18.0; requires PostgreSQL).
 *
 * The migrate Lambda's moderation actions list, show and dismiss reports and suspend or unsuspend
 * an account. Each names its operator, is audited with that name as the actor id (actor type
 * SYSTEM) and is safe to repeat.
 * `show` returns the report's own note and message copy, and nothing else of the chat.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { handler, type MigrateLambdaEvent } from '../../src/aws/migrate-lambda.js';
import { suspendAccountInTx } from '../../src/moderation/operator.js';
import { appPool, approveHelper, createPerson, keyed } from '../helpers/actors.js';
import { resetKernelTables } from '../helpers/db.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;

const OPERATOR = 'ops.alice';
/** How every moderation Audit Event names the operator, so a name never passes for another actor. */
const OPERATOR_ACTOR = `operator:${OPERATOR}`;
/** A moderation action invoked by {@link OPERATOR}. */
const act = (event: MigrateLambdaEvent) => handler({ operator: OPERATOR, ...event });

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
  for (const [key, value] of Object.entries(validEnv({ DATABASE_URL: testDatabaseUrl() }))) {
    if (value !== undefined) vi.stubEnv(key, value);
  }
});

beforeEach(() => resetKernelTables(appPool(app)));

afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

interface Person {
  readonly tenantId: string;
  readonly userId: string;
  readonly headers: Record<string, string>;
}

const person = (tenantId: string, label: string) =>
  createPerson(app, { tenantId, label, county: 'SANTA_CLARA', verified: true });

const post = (who: Person, url: string, payload: object) =>
  app.server.inject({ method: 'POST', url: `/api/v0${url}`, headers: keyed(who), payload });

const get = (who: Person, url: string) =>
  app.server.inject({ method: 'GET', url: `/api/v0${url}`, headers: who.headers });

async function submittedRequest(requester: Person): Promise<string> {
  const opened = await post(requester, '/cases', {});
  const created = await post(requester, `/cases/${opened.json().case_id}/service-requests`, {
    category: 'FOOD',
    details: { meeting_place: 'Main Street library' },
  });
  const id: string = created.json().service_request_id;
  expect((await post(requester, `/service-requests/${id}/commands/SUBMIT`, {})).statusCode).toBe(
    200,
  );
  return id;
}

async function accepted(requester: Person, helper: Person): Promise<string> {
  const id = await submittedRequest(requester);
  const response = await app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/accept`,
    headers: helper.headers,
  });
  expect(response.statusCode).toBe(200);
  await approveHelper(app, requester, id);
  return id;
}

async function filedReport() {
  const tenantId = randomUUID();
  const requester = await person(tenantId, 'requester');
  const helper = await person(tenantId, 'helper');
  const id = await accepted(requester, helper);
  await post(helper, `/service-requests/${id}/chat/messages`, { body: 'other chat text' });
  const cited = await post(helper, `/service-requests/${id}/chat/messages`, {
    body: 'the cited message',
  });
  await post(requester, `/service-requests/${id}/chat/messages`, { body: 'my own reply' });
  const filed = await post(requester, '/reports', {
    service_request_id: id,
    reason: 'THREAT',
    note: 'They threatened me',
    chat_message_id: cited.json().chat_message_id,
  });
  expect(filed.statusCode, filed.body).toBe(201);
  return { tenantId, requester, helper, id, reportId: filed.json().report_id as string };
}

async function operatorAudits(eventType: string) {
  const result = await appPool(app).query<{
    actor_type: string;
    actor_id: string;
    target_id: string;
    payload: object;
  }>(
    `SELECT actor_type, actor_id, target_id, payload FROM audit_events
      WHERE event_type = $1 ORDER BY recorded_at`,
    [eventType],
  );
  return result.rows;
}

describe('moderation-list and moderation-show', () => {
  it('lists open reports newest first with ids, reason and time, audited per report', async () => {
    const first = await filedReport();
    const second = await filedReport();

    const listed = await act({ action: 'moderation-list' });
    expect(listed).toEqual({
      action: 'moderation-list',
      environment: 'TEST',
      reports: [
        { report_id: second.reportId, reason: 'THREAT', created_at: expect.any(String) },
        { report_id: first.reportId, reason: 'THREAT', created_at: expect.any(String) },
      ],
    });
    expect((await operatorAudits('USER_REPORT_LISTED')).map((row) => row.target_id).sort()).toEqual(
      [first.reportId, second.reportId].sort(),
    );
  });

  it('shows the note and the message copy, and nothing else of the chat', async () => {
    const { requester, helper, id, reportId } = await filedReport();
    const shown = await act({ action: 'moderation-show', report_id: reportId });
    expect(shown).toEqual({
      action: 'moderation-show',
      environment: 'TEST',
      report: {
        report_id: reportId,
        status: 'OPEN',
        reason: 'THREAT',
        note: 'They threatened me',
        message_copy: 'the cited message',
        message_sender_user_id: helper.userId,
        reporter_user_id: requester.userId,
        reported_user_id: helper.userId,
        service_request_id: id,
        created_at: expect.any(String),
      },
    });
    const text = JSON.stringify(shown);
    expect(text).not.toContain('other chat text');
    expect(text).not.toContain('my own reply');
    expect(await operatorAudits('USER_REPORT_VIEWED')).toEqual([
      {
        actor_type: 'SYSTEM',
        actor_id: OPERATOR_ACTOR,
        target_id: reportId,
        payload: { report_id: reportId, operator: OPERATOR },
      },
    ]);
    await expect(act({ action: 'moderation-show', report_id: randomUUID() })).rejects.toThrow(
      /No report/,
    );
    await expect(act({ action: 'moderation-show', report_id: 'nope' })).rejects.toThrow(
      /report_id/,
    );
  });
});

describe('moderation-dismiss', () => {
  it('dismisses once, audited, and a repeat changes nothing', async () => {
    const { reportId } = await filedReport();
    expect(await act({ action: 'moderation-dismiss', report_id: reportId })).toEqual({
      action: 'moderation-dismiss',
      environment: 'TEST',
      report_id: reportId,
      changed: true,
    });
    expect(await act({ action: 'moderation-dismiss', report_id: reportId })).toMatchObject({
      changed: false,
    });
    expect(await operatorAudits('USER_REPORT_DISMISSED')).toEqual([
      {
        actor_type: 'SYSTEM',
        actor_id: OPERATOR_ACTOR,
        target_id: reportId,
        payload: { report_id: reportId, operator: OPERATOR },
      },
    ]);
    expect(await act({ action: 'moderation-list' })).toMatchObject({ reports: [] });
  });
});

describe('moderation-suspend and moderation-unsuspend (Review Focus 5)', () => {
  it('releases both of a suspended helper’s holds, ends their sessions, and audits every step', async () => {
    const tenantId = randomUUID();
    const helper = await person(tenantId, 'helper');
    const first = await person(tenantId, 'first');
    const second = await person(tenantId, 'second');
    const bystander = await person(tenantId, 'bystander');
    const one = await accepted(first, helper);
    const two = await accepted(second, helper);
    // R22.14 (b): a started (IN_PROGRESS) hold is released as well.
    expect((await post(helper, `/service-requests/${two}/commands/START`, {})).statusCode).toBe(
      200,
    );

    const suspended = await act({ action: 'moderation-suspend', user_id: helper.userId });
    expect(suspended).toEqual({
      action: 'moderation-suspend',
      environment: 'TEST',
      user_id: helper.userId,
      changed: true,
      status: 'SUSPENDED',
      released_service_request_ids: [one, two].sort(),
      notice_failures: 0,
    });

    const board = await get(bystander, '/service-requests?ownership=open');
    const ids = (board.json().service_requests as { service_request_id: string }[]).map(
      (row) => row.service_request_id,
    );
    expect(ids).toEqual(expect.arrayContaining([one, two]));
    expect((await get(helper, '/service-requests?ownership=mine')).statusCode).toBe(401);

    expect(await operatorAudits('USER_SUSPENDED')).toEqual([
      {
        actor_type: 'SYSTEM',
        actor_id: OPERATOR_ACTOR,
        target_id: helper.userId,
        payload: { user_id: helper.userId, operator: OPERATOR },
      },
    ]);
    const releases = await operatorAudits('SERVICE_REQUEST_RELEASED');
    expect(releases.map((row) => [row.actor_type, row.actor_id, row.target_id]).sort()).toEqual(
      [
        ['SYSTEM', OPERATOR_ACTOR, one],
        ['SYSTEM', OPERATOR_ACTOR, two],
      ].sort(),
    );
    const notices = await appPool(app).query<{ recipient_user_id: string }>(
      `SELECT recipient_user_id FROM notifications
        WHERE reason = 'service_request_released' AND subject_id = ANY($1::uuid[])`,
      [[one, two]],
    );
    expect(notices.rows.map((row) => row.recipient_user_id).sort()).toEqual(
      [first.userId, second.userId].sort(),
    );

    // A repeat changes nothing and writes no second audit.
    expect(await act({ action: 'moderation-suspend', user_id: helper.userId })).toMatchObject({
      changed: false,
      released_service_request_ids: [],
    });
    expect(await operatorAudits('USER_SUSPENDED')).toHaveLength(1);

    expect(await act({ action: 'moderation-unsuspend', user_id: helper.userId })).toEqual({
      action: 'moderation-unsuspend',
      environment: 'TEST',
      user_id: helper.userId,
      changed: true,
      status: 'ACTIVE',
    });
    expect(await act({ action: 'moderation-unsuspend', user_id: helper.userId })).toMatchObject({
      changed: false,
    });
    expect(await operatorAudits('USER_UNSUSPENDED')).toHaveLength(1);
    const status = await appPool(app).query<{ status: string }>(
      'SELECT status FROM users WHERE user_id = $1',
      [helper.userId],
    );
    expect(status.rows[0]?.status).toBe('ACTIVE');
    // Unsuspending restores the account, not the released holds.
    const held = await appPool(app).query(
      'SELECT 1 FROM service_requests WHERE accepted_by_user_id = $1',
      [helper.userId],
    );
    expect(held.rowCount).toBe(0);
  });

  it('refuses an unknown or malformed account id', async () => {
    await expect(act({ action: 'moderation-suspend', user_id: randomUUID() })).rejects.toThrow(
      /No account/,
    );
    await expect(act({ action: 'moderation-unsuspend', user_id: 'nope' })).rejects.toThrow(
      /user_id/,
    );
  });
});

describe('which accounts suspend and unsuspend apply to', () => {
  const setAccount = (userId: string, set: string) =>
    appPool(app).query(`UPDATE users SET ${set} WHERE user_id = $1`, [userId]);
  async function accountStatus(userId: string) {
    const result = await appPool(app).query<{ status: string }>(
      'SELECT status FROM users WHERE user_id = $1',
      [userId],
    );
    return result.rows[0]?.status;
  }
  const suspendAudits = async (userId: string) =>
    (await operatorAudits('USER_SUSPENDED')).filter((row) => row.target_id === userId);

  it('never suspends an INVITED account, so unsuspend cannot make it ACTIVE', async () => {
    const invited = await person(randomUUID(), 'invited');
    await setAccount(invited.userId, `status = 'INVITED'`);

    expect(await act({ action: 'moderation-suspend', user_id: invited.userId })).toMatchObject({
      changed: false,
      status: 'INVITED',
      released_service_request_ids: [],
    });
    expect(await act({ action: 'moderation-unsuspend', user_id: invited.userId })).toMatchObject({
      changed: false,
      status: 'INVITED',
    });
    expect(await accountStatus(invited.userId)).toBe('INVITED');
    expect(await suspendAudits(invited.userId)).toEqual([]);
  });

  it('neither suspends nor unsuspends a REVOKED or deleted account', async () => {
    const tenantId = randomUUID();
    const revoked = await person(tenantId, 'revoked');
    await setAccount(revoked.userId, `status = 'REVOKED'`);
    const deleted = await person(tenantId, 'deleted');
    await setAccount(deleted.userId, 'deleted_at = now()');

    for (const [who, status] of [
      [revoked, 'REVOKED'],
      [deleted, 'ACTIVE'],
    ] as const) {
      for (const action of ['moderation-suspend', 'moderation-unsuspend'] as const) {
        expect(await act({ action, user_id: who.userId })).toMatchObject({
          changed: false,
          status,
        });
      }
      expect(await accountStatus(who.userId)).toBe(status);
      expect(await suspendAudits(who.userId)).toEqual([]);
    }
  });

  it('ends every session at suspend, so one from before still fails after unsuspend', async () => {
    const helper = await person(randomUUID(), 'helper');
    expect((await get(helper, '/service-requests?ownership=mine')).statusCode).toBe(200);

    await act({ action: 'moderation-suspend', user_id: helper.userId });
    const revoked = await appPool(app).query(
      'SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [helper.userId],
    );
    expect(revoked.rowCount).toBe(0);
    expect(await act({ action: 'moderation-unsuspend', user_id: helper.userId })).toMatchObject({
      changed: true,
      status: 'ACTIVE',
    });
    expect((await get(helper, '/service-requests?ownership=mine')).statusCode).toBe(401);
  });

  it('does not unsuspend an account suspended outside this flow', async () => {
    const other = await person(randomUUID(), 'other');
    await setAccount(other.userId, `status = 'SUSPENDED'`);

    expect(await act({ action: 'moderation-unsuspend', user_id: other.userId })).toMatchObject({
      changed: false,
      status: 'SUSPENDED',
    });
    expect(await accountStatus(other.userId)).toBe('SUSPENDED');
    expect(await operatorAudits('USER_UNSUSPENDED')).toEqual([]);
  });
});

describe('the operator’s name', () => {
  it('is required on every action, and must be a short plain name', async () => {
    const { reportId } = await filedReport();
    for (const operator of [undefined, '', ' ', 'ops alice', 'ops/alice', 'x'.repeat(65), 42]) {
      await expect(
        handler({ action: 'moderation-dismiss', report_id: reportId, operator }),
      ).rejects.toThrow(/operator/);
    }
    expect(await operatorAudits('USER_REPORT_DISMISSED')).toEqual([]);
    expect(await act({ action: 'moderation-list' })).toMatchObject({
      reports: [{ report_id: reportId }],
    });
    const listed = await operatorAudits('USER_REPORT_LISTED');
    expect(listed.map((row) => [row.actor_id, row.payload])).toEqual([
      [OPERATOR_ACTOR, { report_id: reportId, operator: OPERATOR }],
    ]);
    await expect(
      handler({ action: 'moderation-list', operator: 'o'.repeat(64) }),
    ).resolves.toMatchObject({ action: 'moderation-list' });
  });
});

describe('an operator name shaped like another actor', () => {
  it('is recorded as operator:<name>, never as a user id or a job actor id', async () => {
    const tenantId = randomUUID();
    const helper = await person(tenantId, 'helper');
    const requester = await person(tenantId, 'requester');
    const id = await accepted(requester, helper);
    const { reportId } = await filedReport();

    // A name equal to a real user's id, and one equal to the expiry job's actor id.
    await handler({
      action: 'moderation-suspend',
      user_id: helper.userId,
      operator: helper.userId,
    });
    await handler({
      action: 'moderation-dismiss',
      report_id: reportId,
      operator: 'request-expiry-job',
    });

    const rows = await appPool(app).query<{
      event_type: string;
      actor_id: string;
      payload: object;
    }>(
      `SELECT event_type, actor_id, payload FROM audit_events
        WHERE actor_id LIKE 'operator:%' ORDER BY event_type`,
    );
    expect(rows.rows.map((row) => [row.event_type, row.actor_id])).toEqual([
      ['SERVICE_REQUEST_RELEASED', `operator:${helper.userId}`],
      ['USER_REPORT_DISMISSED', 'operator:request-expiry-job'],
      ['USER_SUSPENDED', `operator:${helper.userId}`],
    ]);
    expect(rows.rows.find((row) => row.event_type === 'USER_SUSPENDED')?.payload).toEqual({
      user_id: helper.userId,
      operator: helper.userId,
    });
    const release = await appPool(app).query(
      `SELECT 1 FROM domain_events
        WHERE event_type = 'SERVICE_REQUEST_RELEASED' AND aggregate_id = $1 AND actor_id = $2`,
      [id, `operator:${helper.userId}`],
    );
    expect(release.rowCount).toBe(1);
    // No System row (all an operator writes) carries the bare name; the helper's own rows are USER.
    const collisions = await appPool(app).query(
      `SELECT 1 FROM audit_events
        WHERE actor_type = 'SYSTEM' AND actor_id IN ($1, 'request-expiry-job')
       UNION ALL
       SELECT 1 FROM domain_events
        WHERE actor_type = 'SYSTEM' AND actor_id IN ($1, 'request-expiry-job')`,
      [helper.userId],
    );
    expect(collisions.rowCount).toBe(0);
  });
});

describe('a suspension while the helper’s accept is in flight', () => {
  it('fails the accept that waited on the suspension, leaving no hold', async () => {
    const tenantId = randomUUID();
    const helper = await person(tenantId, 'helper');
    const requester = await person(tenantId, 'requester');
    const id = await submittedRequest(requester);
    const pool = appPool(app);

    const acceptAs = () =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/accept`,
        headers: helper.headers,
      });
    const client = await pool.connect();
    let accept: ReturnType<typeof acceptAs> | undefined;
    try {
      await client.query('BEGIN');
      await suspendAccountInTx(client, helper.userId, OPERATOR);
      // The session check passed before the suspension commits; the accept then waits on the lock.
      accept = acceptAs();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const refused = await accept;
    expect(refused?.statusCode).toBe(401);
    expect(refused?.json().error.code).toBe('UNAUTHENTICATED');
    const held = await pool.query('SELECT 1 FROM service_requests WHERE accepted_by_user_id = $1', [
      helper.userId,
    ]);
    expect(held.rowCount).toBe(0);
    const threads = await pool.query('SELECT 1 FROM chat_threads WHERE service_request_id = $1', [
      id,
    ]);
    expect(threads.rowCount).toBe(0);
    const status = await pool.query<{ status: string }>(
      'SELECT status FROM users WHERE user_id = $1',
      [helper.userId],
    );
    expect(status.rows[0]?.status).toBe('SUSPENDED');
  });
});
