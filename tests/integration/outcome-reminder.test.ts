/**
 * The outcome reminder sweep (requires PostgreSQL; Round 22 F3, plan Task 2).
 *
 * A request left FULFILLED for 24 hours with no answer gets one in-app reminder to its
 * requester, once per fulfil: a mark-done again after a No starts its own 24 hours. The sweep
 * only writes a notice; it never confirms a request (FULFILLMENT.md §6).
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { remindPendingOutcomes } from '../../src/coordination/outcome-reminder.js';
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

const HOUR = 3_600_000;
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * HOUR);

const person = (tenantId: string, label: string) =>
  createPerson(app, { tenantId, label, county: 'SANTA_CLARA', verified: true });

const post = (who: Actor, url: string, payload: object = {}) =>
  app.server.inject({ method: 'POST', url: `/api/v0${url}`, headers: keyed(who), payload });

const command = (who: Actor, id: string, name: string) =>
  post(who, `/service-requests/${id}/commands/${name}`);

const answer = (who: Actor, id: string, value: string) =>
  post(who, `/service-requests/${id}/commands/answer-outcome`, { answer: value });

async function fulfilledRequest() {
  const tenantId = randomUUID();
  const requester = await person(tenantId, 'requester');
  const helper = await person(tenantId, 'helper');
  const opened = await post(requester, '/cases');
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
  return { requester, helper, id };
}

async function reminders(id: string) {
  const result = await appPool(app).query<{ recipient_user_id: string; channel: string }>(
    `SELECT recipient_user_id, channel FROM notifications
      WHERE subject_id = $1 AND reason = 'service_request_outcome_pending'`,
    [id],
  );
  return result.rows;
}

const status = async (id: string) =>
  (
    await appPool(app).query<{ status: string }>(
      `SELECT status FROM service_requests WHERE service_request_id = $1`,
      [id],
    )
  ).rows[0]?.status;

describe('outcome reminder', () => {
  it('reminds the requester once, 24 hours after the fulfil, and never confirms', async () => {
    const { requester, id } = await fulfilledRequest();

    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(23) });
    expect(await reminders(id)).toEqual([]);

    const sent = await remindPendingOutcomes(appPool(app), { now: hoursFromNow(25) });
    expect(sent.reminded.map((item) => item.serviceRequestId)).toContain(id);
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(26) });
    expect(await reminders(id)).toEqual([
      { recipient_user_id: requester.userId, channel: 'IN_APP' },
    ]);
    expect(await status(id)).toBe('FULFILLED');
  });

  it('reminds again for a new fulfil after a No, on its own 24 hours', async () => {
    const { requester, helper, id } = await fulfilledRequest();
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(25) });
    expect(await reminders(id)).toHaveLength(1);

    expect((await answer(requester, id, 'NO')).statusCode).toBe(200);
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(25) });
    expect(await reminders(id)).toHaveLength(1);

    expect((await command(helper, id, 'FULFILL')).statusCode).toBe(200);
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(23) });
    expect(await reminders(id)).toHaveLength(1);
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(25) });
    expect(await reminders(id)).toHaveLength(2);
  });

  it('never reminds about a confirmed request', async () => {
    const { requester, id } = await fulfilledRequest();
    expect((await answer(requester, id, 'YES')).statusCode).toBe(200);
    await remindPendingOutcomes(appPool(app), { now: hoursFromNow(48) });
    expect(await reminders(id)).toEqual([]);
  });
});
