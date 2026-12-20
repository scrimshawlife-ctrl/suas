/**
 * The outcome check over /api/v0 (requires PostgreSQL; Round 22 F3, plan Task 1).
 *
 * After the helper marks a request done, the requester answers Yes, Partly or No. Yes and
 * Partly confirm it and may carry a thank-you only the requester and that helper read; No sends
 * it back to IN_PROGRESS, where the helper may continue, mark it done again or release it.
 */

import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { buildPilotExport } from '../../src/privacy/index.js';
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

const THANKS = 'Synthetic thank-you text 7f3a';

const person = (tenantId: string, label: string) =>
  createPerson(app, { tenantId, label, county: 'SANTA_CLARA', verified: true });

const post = (who: Actor, url: string, payload: object = {}, key?: string) =>
  app.server.inject({
    method: 'POST',
    url: `/api/v0${url}`,
    headers: keyed(who, key),
    payload,
  });

const command = (who: Actor, id: string, name: string, payload: object = {}) =>
  post(who, `/service-requests/${id}/commands/${name}`, payload);

const answer = (who: Actor, id: string, payload: object, key?: string) =>
  post(who, `/service-requests/${id}/commands/answer-outcome`, payload, key);

const detail = (who: Actor, id: string) =>
  app.server.inject({
    method: 'GET',
    url: `/api/v0/service-requests/${id}`,
    headers: who.headers,
  });

/** A requester, the approved helper who has marked it done, and a bystander, one tenant. */
async function fulfilledRequest() {
  const tenantId = randomUUID();
  const requester = await person(tenantId, 'requester');
  const helper = await person(tenantId, 'helper');
  const bystander = await person(tenantId, 'bystander');
  const opened = await post(requester, '/cases');
  expect([200, 201]).toContain(opened.statusCode);
  const created = await post(requester, `/cases/${opened.json().case_id}/service-requests`, {
    category: 'FOOD',
    details: { meeting_place: 'Main Street library' },
  });
  expect(created.statusCode).toBe(201);
  const id: string = created.json().service_request_id;
  expect((await command(requester, id, 'SUBMIT')).statusCode).toBe(200);
  expect((await post(helper, `/service-requests/${id}/accept`)).statusCode).toBe(200);
  await approveHelper(app, requester, id);
  expect((await command(helper, id, 'START')).statusCode).toBe(200);
  expect((await command(helper, id, 'FULFILL')).statusCode).toBe(200);
  return { tenantId, requester, helper, bystander, id };
}

async function stored(id: string) {
  const pool = appPool(app);
  const request = await pool.query<{ status: string; accepted_by_user_id: string | null }>(
    `SELECT status, accepted_by_user_id FROM service_requests WHERE service_request_id = $1`,
    [id],
  );
  const outcomes = await pool.query<{
    answer: string;
    thanks: string | null;
    answered_by: string;
    helper_user_id: string;
  }>(
    `SELECT answer, thanks, answered_by, helper_user_id FROM request_outcomes
      WHERE service_request_id = $1 ORDER BY answered_at, outcome_id`,
    [id],
  );
  const notices = await pool.query<{ recipient_user_id: string; reason: string }>(
    `SELECT recipient_user_id, reason FROM notifications
      WHERE subject_id = $1 AND reason IN ('service_request_disputed', 'service_request_thanked')
      ORDER BY created_at`,
    [id],
  );
  return { request: request.rows[0], outcomes: outcomes.rows, notices: notices.rows };
}

describe('Yes and Partly', () => {
  it('confirms on Yes with one answer row and no notice when there is no thank-you', async () => {
    const { requester, helper, id } = await fulfilledRequest();
    const reply = await answer(requester, id, { answer: 'YES', expected_status: 'FULFILLED' });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json()).toMatchObject({ status: 'CONFIRMED', replayed: false });

    const after = await stored(id);
    expect(after.request?.status).toBe('CONFIRMED');
    expect(after.outcomes).toEqual([
      {
        answer: 'YES',
        thanks: null,
        answered_by: requester.userId,
        helper_user_id: helper.userId,
      },
    ]);
    expect(after.notices).toEqual([]);

    const audit = await appPool(app).query<{ payload: unknown }>(
      `SELECT payload FROM audit_events
        WHERE target_id = $1 AND event_type = 'SERVICE_REQUEST_OUTCOME_ANSWERED'`,
      [id],
    );
    expect(audit.rows).toEqual([{ payload: { answer: 'YES', has_thanks: false } }]);
  });

  it('keeps a Partly thank-you for the requester and that helper only, out of every event', async () => {
    const { requester, helper, id } = await fulfilledRequest();
    const reply = await answer(requester, id, { answer: 'PARTLY', thanks: THANKS });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json().status).toBe('CONFIRMED');

    const after = await stored(id);
    expect(after.outcomes).toMatchObject([{ answer: 'PARTLY', thanks: THANKS }]);
    expect(after.notices).toEqual([
      { recipient_user_id: helper.userId, reason: 'service_request_thanked' },
    ]);

    for (const who of [requester, helper]) {
      const read = await detail(who, id);
      expect(read.statusCode).toBe(200);
      expect(read.json().outcome).toEqual({
        answer: 'PARTLY',
        thanks: THANKS,
        answered_at: expect.any(String),
      });
    }

    // The text is never in an event, an audit payload, a notice row or a stored command result.
    const leaks = await appPool(app).query(
      `SELECT 1 FROM audit_events WHERE payload::text LIKE '%' || $1 || '%'
       UNION ALL SELECT 1 FROM domain_events WHERE payload::text LIKE '%' || $1 || '%'
       UNION ALL SELECT 1 FROM notifications WHERE row_to_json(notifications)::text LIKE '%' || $1 || '%'
       UNION ALL SELECT 1 FROM command_idempotency_records
                  WHERE row_to_json(command_idempotency_records)::text LIKE '%' || $1 || '%'`,
      [THANKS],
    );
    expect(leaks.rowCount).toBe(0);
    const audit = await appPool(app).query<{ payload: unknown }>(
      `SELECT payload FROM audit_events
        WHERE target_id = $1 AND event_type = 'SERVICE_REQUEST_OUTCOME_ANSWERED'`,
      [id],
    );
    expect(audit.rows).toEqual([{ payload: { answer: 'PARTLY', has_thanks: true } }]);
  });

  it('keeps the old CONFIRM command working, with no answer row', async () => {
    const { requester, id } = await fulfilledRequest();
    const reply = await command(requester, id, 'CONFIRM');
    expect(reply.statusCode, reply.body).toBe(200);
    const after = await stored(id);
    expect(after.request?.status).toBe('CONFIRMED');
    expect(after.outcomes).toEqual([]);
    expect((await detail(requester, id)).json().outcome).toBeNull();
  });
});

describe('No', () => {
  it('sends the request back to the helper, who marks it done again and is asked again', async () => {
    const { tenantId, requester, helper, id } = await fulfilledRequest();
    const events = async () =>
      (
        await appPool(app).query(
          `SELECT 1 FROM domain_events WHERE tenant_id = $1 AND aggregate_id = $2`,
          [tenantId, id],
        )
      ).rowCount;
    const before = await events();

    const no = await answer(requester, id, { answer: 'NO' });
    expect(no.statusCode, no.body).toBe(200);
    expect(no.json().status).toBe('IN_PROGRESS');
    // DISPUTE emits no Domain Event, as CONFIRM emits none.
    expect(await events()).toBe(before);

    let after = await stored(id);
    expect(after.request).toEqual({ status: 'IN_PROGRESS', accepted_by_user_id: helper.userId });
    expect(after.notices).toEqual([
      { recipient_user_id: helper.userId, reason: 'service_request_disputed' },
    ]);
    expect((await detail(helper, id)).json().outcome).toMatchObject({ answer: 'NO', thanks: null });

    expect((await command(helper, id, 'FULFILL')).statusCode).toBe(200);
    const yes = await answer(requester, id, { answer: 'YES', thanks: THANKS });
    expect(yes.statusCode, yes.body).toBe(200);
    expect(yes.json().status).toBe('CONFIRMED');

    after = await stored(id);
    expect(after.outcomes.map((row) => row.answer)).toEqual(['NO', 'YES']);
    expect((await detail(requester, id)).json().outcome).toMatchObject({
      answer: 'YES',
      thanks: THANKS,
    });
  });

  it('lets the helper release a started request, with a reason, as before', async () => {
    const { requester, helper, bystander, id } = await fulfilledRequest();
    expect((await answer(requester, id, { answer: 'NO' })).statusCode).toBe(200);

    const noReason = await command(helper, id, 'RELEASE');
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json().error.code).toBe('VALIDATION_FAILED');

    const released = await command(helper, id, 'RELEASE', { reason: 'Cannot finish it' });
    expect(released.statusCode, released.body).toBe(200);
    expect(released.json().status).toBe('SUBMITTED');
    expect((await stored(id)).request).toEqual({ status: 'SUBMITTED', accepted_by_user_id: null });

    const pool = appPool(app);
    const thread = await pool.query(
      `SELECT 1 FROM chat_threads WHERE service_request_id = $1 AND released_at IS NULL`,
      [id],
    );
    expect(thread.rowCount).toBe(0);
    const notice = await pool.query(
      `SELECT 1 FROM notifications
        WHERE subject_id = $1 AND recipient_user_id = $2 AND reason = 'service_request_released'`,
      [id, requester.userId],
    );
    expect(notice.rowCount).toBe(1);
    expect((await detail(helper, id)).statusCode).toBe(404);

    // A new helper does not read the answer given to the one before.
    expect((await post(bystander, `/service-requests/${id}/accept`)).statusCode).toBe(200);
    const read = await detail(bystander, id);
    expect(read.statusCode).toBe(200);
    expect(read.json().outcome).toBeNull();
    expect((await detail(requester, id)).json().outcome).toMatchObject({ answer: 'NO' });
  });
});

describe('who may answer, and when', () => {
  it('answers 404 to a third person, 403 to the helper and 409 outside FULFILLED', async () => {
    const { requester, helper, bystander, id } = await fulfilledRequest();
    expect((await answer(bystander, id, { answer: 'YES' })).statusCode).toBe(404);
    const holder = await answer(helper, id, { answer: 'YES' });
    expect(holder.statusCode).toBe(403);
    expect(holder.json().error.code).toBe('FORBIDDEN');
    // DISPUTE runs only through the answer, never as a bare command.
    expect((await command(requester, id, 'DISPUTE')).statusCode).toBe(403);

    expect((await answer(requester, id, { answer: 'NO' })).statusCode).toBe(200);
    const notFulfilled = await answer(requester, id, { answer: 'YES' });
    expect(notFulfilled.statusCode).toBe(409);
    expect(notFulfilled.json().error.code).toBe('ILLEGAL_TRANSITION');
    const stale = await answer(requester, id, { answer: 'YES', expected_status: 'FULFILLED' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('STALE_STATE');
    expect((await stored(id)).outcomes).toHaveLength(1);
  });

  // Review Focus 4.
  it('refuses a thank-you with No, or one over 280 characters, and changes nothing', async () => {
    const { requester, id } = await fulfilledRequest();
    for (const payload of [
      { answer: 'NO', thanks: THANKS },
      { answer: 'YES', thanks: 'x'.repeat(281) },
      { answer: 'YES', thanks: '   ' },
      { answer: 'MAYBE' },
    ]) {
      const reply = await answer(requester, id, payload);
      expect(reply.statusCode, JSON.stringify(payload)).toBe(400);
      expect(reply.json().error.code).toBe('VALIDATION_FAILED');
    }
    const after = await stored(id);
    expect(after.request?.status).toBe('FULFILLED');
    expect(after.outcomes).toEqual([]);
    expect(after.notices).toEqual([]);
  });
});

describe('concurrency', () => {
  // Review Focus 1.
  it('records one CONFIRM and one answer for a double tap on Yes', async () => {
    const { requester, id } = await fulfilledRequest();
    const key = randomUUID();
    const taps = await Promise.all([
      answer(requester, id, { answer: 'YES', thanks: THANKS }, key),
      answer(requester, id, { answer: 'YES', thanks: THANKS }, key),
    ]);
    expect(taps.some((reply) => reply.statusCode === 200)).toBe(true);
    const replay = await answer(requester, id, { answer: 'YES', thanks: THANKS }, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ status: 'CONFIRMED', replayed: true });

    const after = await stored(id);
    expect(after.request?.status).toBe('CONFIRMED');
    expect(after.outcomes).toHaveLength(1);
    expect(after.notices).toHaveLength(1);
  });

  // Review Focus 2. RELEASE has no edge from FULFILLED, so the No always wins the race; the
  // helper's release, sent for the state they saw, is a 409 and writes nothing.
  it('lets one of a No and a simultaneous release win; the other gets 409', async () => {
    const { requester, helper, id } = await fulfilledRequest();
    const [no, release] = await Promise.all([
      answer(requester, id, { answer: 'NO', expected_status: 'FULFILLED' }),
      command(helper, id, 'RELEASE', { reason: 'Cannot finish it', expected_status: 'FULFILLED' }),
    ]);
    expect(no.statusCode, no.body).toBe(200);
    expect(release.statusCode).toBe(409);
    expect(['STALE_STATE', 'ILLEGAL_TRANSITION']).toContain(release.json().error.code);

    const late = await command(helper, id, 'RELEASE', {
      reason: 'Cannot finish it',
      expected_status: 'FULFILLED',
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('STALE_STATE');
    const after = await stored(id);
    expect(after.request).toEqual({ status: 'IN_PROGRESS', accepted_by_user_id: helper.userId });
    expect(after.outcomes).toHaveLength(1);
  });
});

describe('privacy', () => {
  // Review Focus 5.
  it('removes the thank-you from the helper view when the requester deletes their account', async () => {
    const { requester, helper, id } = await fulfilledRequest();
    expect((await answer(requester, id, { answer: 'YES', thanks: THANKS })).statusCode).toBe(200);

    const deleted = await post(requester, '/me/commands/delete-account');
    expect(deleted.statusCode, deleted.body).toBe(204);

    const read = await detail(helper, id);
    expect(read.statusCode).toBe(200);
    expect(read.json().outcome).toEqual({
      answer: 'YES',
      thanks: null,
      answered_at: expect.any(String),
    });
    expect((await stored(id)).outcomes).toMatchObject([{ answer: 'YES', thanks: null }]);
  });

  it('exports the person’s own answers and nobody else’s', async () => {
    const first = await fulfilledRequest();
    const second = await fulfilledRequest();
    expect(
      (await answer(first.requester, first.id, { answer: 'PARTLY', thanks: THANKS })).statusCode,
    ).toBe(200);
    expect(
      (await answer(second.requester, second.id, { answer: 'YES', thanks: 'Other person text' }))
        .statusCode,
    ).toBe(200);

    const key = randomBytes(32);
    const result = await buildPilotExport(appPool(app), {
      tenantId: first.tenantId,
      subjectUserId: first.requester.userId,
      kind: 'EXPORT',
      requestId: `outcome-export-${randomUUID()}`,
      verifier: 'verified-account-channel',
      authorizer: 'privacy-lead',
      affectedSystems: ['system_of_record'],
      actorId: 'privacy-operations',
      encryptionKey: key,
    });
    const decipher = createDecipheriv('aes-256-gcm', key, result.iv);
    decipher.setAuthTag(result.authTag);
    const plaintext = Buffer.concat([
      decipher.update(result.ciphertext),
      decipher.final(),
    ]).toString();
    const { files } = JSON.parse(plaintext) as { files: Record<string, string> };
    const outcomes = JSON.parse(files['request_outcomes.json'] ?? 'null') as unknown;
    expect(outcomes).toEqual([
      expect.objectContaining({
        service_request_id: first.id,
        answer: 'PARTLY',
        thanks: THANKS,
      }),
    ]);
    expect(plaintext).not.toContain('Other person text');
  });
});
