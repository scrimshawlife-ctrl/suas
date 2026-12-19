/**
 * 72-hour request expiry (requires PostgreSQL).
 *
 * suas-specs V1_MVP_PROPOSAL.md R8.4: a request nobody accepted within the TTL expires,
 * as System, with an in-app notice to the requester. An accepted or fresh request never
 * expires. AGENTS.md rule 9: the sweep is replay-safe.
 *
 * Requests are aged by backdating `submitted_at` against the real clock, so the sweep
 * never touches other test files' fresh requests in the shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  expireDueRequests,
  InvalidRequestExpiryError,
  readRequestExpiryHours,
} from '../../src/coordination/expiry.js';
import { pacificDate } from '../../src/coordination/needed-by.js';
import { repairMissedRequestNotices } from '../../src/coordination/request-notices.js';
import type { Queryable } from '../../src/db/transaction.js';
import { appPool, createPerson, keyed } from '../helpers/actors.js';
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

interface Person {
  readonly userId: string;
  readonly headers: Record<string, string>;
}

/** A signed-in, verified Veteran in Santa Clara. */
const person = (tenantId: string, label: string) =>
  createPerson(app, { tenantId, label, county: 'SANTA_CLARA', verified: true });

/** A submitted request whose submission was `waitedHours` ago. */
async function submittedRequest(requester: Person, waitedHours: number): Promise<string> {
  const opened = await app.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(requester),
  });
  expect([200, 201]).toContain(opened.statusCode);
  const created = await app.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${opened.json().case_id}/service-requests`,
    headers: keyed(requester),
    payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
  });
  expect(created.statusCode).toBe(201);
  const serviceRequestId: string = created.json().service_request_id;
  const submitted = await app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${serviceRequestId}/commands/SUBMIT`,
    headers: keyed(requester),
    payload: {},
  });
  expect(submitted.statusCode).toBe(200);
  await appPool(app).query(
    `UPDATE service_requests SET submitted_at = now() - make_interval(hours => $2)
      WHERE service_request_id = $1`,
    [serviceRequestId, waitedHours],
  );
  return serviceRequestId;
}

async function statusOf(serviceRequestId: string) {
  const result = await appPool(app).query<{ status: string; terminal_at: Date | null }>(
    `SELECT status, terminal_at FROM service_requests WHERE service_request_id = $1`,
    [serviceRequestId],
  );
  return result.rows[0];
}

async function noticesFor(serviceRequestId: string) {
  const result = await appPool(app).query<{
    recipient_user_id: string;
    channel: string;
    reason: string;
    delivery_status: string;
    sent: boolean;
  }>(
    `SELECT recipient_user_id, channel, reason, delivery_status, sent_at IS NOT NULL AS sent
       FROM notifications WHERE subject_id = $1`,
    [serviceRequestId],
  );
  return result.rows;
}

describe('the 72-hour boundary', () => {
  it('expires a due request as System and tells the requester once', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const due = await submittedRequest(requester, 73);

    const result = await expireDueRequests(appPool(app));
    expect(result.ttlHours).toBe(72);
    expect(result.noticeFailures).toBe(0);
    expect(result.expired.map((item) => item.serviceRequestId)).toContain(due);

    const row = await statusOf(due);
    expect(row?.status).toBe('EXPIRED');
    expect(row?.terminal_at).not.toBeNull();
    expect(await noticesFor(due)).toEqual([
      {
        recipient_user_id: requester.userId,
        channel: 'IN_APP',
        reason: 'service_request_expired',
        // C-01: delivered, not left waiting to send (DISPATCH.md §14.6).
        delivery_status: 'SENT',
        sent: true,
      },
    ]);
    const audit = await appPool(app).query(
      `SELECT actor_type FROM audit_events
        WHERE event_type = 'SERVICE_REQUEST_EXPIRED' AND target_id = $1`,
      [due],
    );
    expect(audit.rows).toEqual([{ actor_type: 'SYSTEM' }]);
  });

  it('leaves a request inside the TTL and an accepted one untouched', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const helper = await person(tenantId, 'helper');
    const fresh = await submittedRequest(requester, 71);
    // A separate requester keeps the accepted request apart from the fresh one.
    const otherRequester = await person(tenantId, 'requester2');
    const accepted = await submittedRequest(otherRequester, 100);
    const accept = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${accepted}/accept`,
      headers: helper.headers,
    });
    expect(accept.statusCode).toBe(200);

    await expireDueRequests(appPool(app));

    expect((await statusOf(fresh))?.status).toBe('SUBMITTED');
    expect((await statusOf(accepted))?.status).toBe('ACCEPTED');
    expect(await noticesFor(fresh)).toEqual([]);
    // The accept's own offer notice (R19.3) is the only one; expiry sent nothing.
    expect((await noticesFor(accepted)).map((notice) => notice.reason)).toEqual([
      'service_request_helper_offered',
    ]);
  });

  it('expires an assigned request nobody accepted, and not a draft with no submit time', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const assigned = await submittedRequest(requester, 73);
    await appPool(app).query(
      `UPDATE service_requests SET status = 'ASSIGNED' WHERE service_request_id = $1`,
      [assigned],
    );

    const opened = await app.server.inject({
      method: 'POST',
      url: '/api/v0/cases',
      headers: keyed(requester),
    });
    expect([200, 201]).toContain(opened.statusCode);
    const draft = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${opened.json().case_id}/service-requests`,
      headers: keyed(requester),
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(draft.statusCode).toBe(201);
    const draftId: string = draft.json().service_request_id;
    await appPool(app).query(
      `UPDATE service_requests SET created_at = now() - interval '10 days'
        WHERE service_request_id = $1`,
      [draftId],
    );

    await expireDueRequests(appPool(app));

    expect((await statusOf(assigned))?.status).toBe('EXPIRED');
    expect((await statusOf(draftId))?.status).toBe('CREATED');
    expect(await noticesFor(draftId)).toEqual([]);
  });

  it('is safe to replay and to run twice at once: one expiry, one notice', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const due = await submittedRequest(requester, 80);

    const runs = await Promise.all([
      expireDueRequests(appPool(app)),
      expireDueRequests(appPool(app)),
    ]);
    const expiredBy = runs.filter((run) =>
      run.expired.some((item) => item.serviceRequestId === due),
    );
    expect(expiredBy).toHaveLength(1);
    const replay = await expireDueRequests(appPool(app));
    expect(replay.expired.map((item) => item.serviceRequestId)).not.toContain(due);

    expect(await noticesFor(due)).toHaveLength(1);
    const audit = await appPool(app).query(
      `SELECT 1 FROM audit_events
        WHERE event_type = 'SERVICE_REQUEST_EXPIRED' AND target_id = $1`,
      [due],
    );
    expect(audit.rowCount).toBe(1);
  });
});

describe('the needed-by day (R22.2 (d))', () => {
  const HOUR = 3_600_000;

  /** Calendar arithmetic on `YYYY-MM-DD`, at UTC midnight so DST never shifts the day. */
  function shiftDate(date: string, days: number): string {
    const day = new Date(`${date}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + days);
    return day.toISOString().slice(0, 10);
  }

  /** Writes the stored keys straight into `details`, bypassing the API checks. */
  async function storeNeededBy(serviceRequestId: string, keys: Record<string, string>) {
    await appPool(app).query(
      `UPDATE service_requests SET details = details || $2::jsonb WHERE service_request_id = $1`,
      [serviceRequestId, JSON.stringify(keys)],
    );
  }

  async function submittedAt(requester: Person, at: Date): Promise<string> {
    const id = await submittedRequest(requester, 0);
    await appPool(app).query(
      `UPDATE service_requests SET submitted_at = $2 WHERE service_request_id = $1`,
      [id, at.toISOString()],
    );
    return id;
  }

  /** The most recent Pacific midnight: the end of yesterday in `America/Los_Angeles`. */
  async function lastPacificMidnight(): Promise<Date> {
    const result = await appPool(app).query<{ at: Date }>(
      `SELECT ((now() AT TIME ZONE 'America/Los_Angeles')::date)::timestamp
                AT TIME ZONE 'America/Los_Angeles' AS at`,
    );
    return result.rows[0]!.at;
  }

  it('waits past the TTL for the end of a later needed-by day', async () => {
    const requester = await person(randomUUID(), 'requester');
    // Submitted about noon Pacific, five days before the day that ended at the last midnight.
    const endOfDay = await lastPacificMidnight();
    const submitted = new Date(endOfDay.getTime() - (5 * 24 + 12) * HOUR);
    const neededBy = shiftDate(pacificDate(submitted), 5);
    expect(neededBy).toBe(shiftDate(pacificDate(new Date()), -1));
    const id = await submittedAt(requester, submitted);
    await storeNeededBy(id, { needed_by_date: neededBy, needed_by_part: 'ANY_TIME' });

    const sweepAt = (now: Date) => expireDueRequests(appPool(app), { now });
    await sweepAt(new Date(submitted.getTime() + 73 * HOUR));
    expect((await statusOf(id))?.status).toBe('SUBMITTED');
    await sweepAt(new Date(endOfDay.getTime() - 60_000));
    expect((await statusOf(id))?.status).toBe('SUBMITTED');
    await sweepAt(endOfDay);
    expect((await statusOf(id))?.status).toBe('EXPIRED');
  });

  it('still expires on the TTL when the needed-by day ends inside it', async () => {
    const requester = await person(randomUUID(), 'requester');
    const submitted = new Date(Date.now() - 80 * HOUR);
    const id = await submittedAt(requester, submitted);
    await storeNeededBy(id, {
      needed_by_date: shiftDate(pacificDate(submitted), 1),
      needed_by_part: 'MORNING',
    });

    const ttlEnd = submitted.getTime() + 72 * HOUR;
    await expireDueRequests(appPool(app), { now: new Date(ttlEnd - 60_000) });
    expect((await statusOf(id))?.status).toBe('SUBMITTED');
    await expireDueRequests(appPool(app), { now: new Date(ttlEnd) });
    expect((await statusOf(id))?.status).toBe('EXPIRED');
  });

  it('ignores an unreadable needed_by_date and still expires the rest of the run', async () => {
    const requester = await person(randomUUID(), 'requester');
    const unreadable = await submittedRequest(requester, 73);
    await storeNeededBy(unreadable, { needed_by_date: '2026-02-30', needed_by_part: 'MORNING' });
    const normal = await submittedRequest(requester, 73);

    const result = await expireDueRequests(appPool(app));

    const expired = result.expired.map((item) => item.serviceRequestId);
    expect(expired).toEqual(expect.arrayContaining([unreadable, normal]));
    expect((await statusOf(unreadable))?.status).toBe('EXPIRED');
    expect((await statusOf(normal))?.status).toBe('EXPIRED');
  });

  it('falls back to the TTL for a date stored without a valid part', async () => {
    const requester = await person(randomUUID(), 'requester');
    const later = shiftDate(pacificDate(new Date()), 10);
    const badPart = await submittedRequest(requester, 73);
    await storeNeededBy(badPart, { needed_by_date: later, needed_by_part: 'NOON' });
    const noPart = await submittedRequest(requester, 73);
    await storeNeededBy(noPart, { needed_by_date: later });

    await expireDueRequests(appPool(app));

    expect((await statusOf(badPart))?.status).toBe('EXPIRED');
    expect((await statusOf(noPart))?.status).toBe('EXPIRED');
  });
});

describe('a lost expiry notice (A2-11)', () => {
  it('is written by the repair sweep, delivered, and only once', async () => {
    const tenantId = randomUUID();
    const requester = await person(tenantId, 'requester');
    const due = await submittedRequest(requester, 74);
    await expireDueRequests(appPool(app));
    // The post-commit notice write failed.
    await appPool(app).query('DELETE FROM notifications WHERE subject_id = $1', [due]);

    await repairMissedRequestNotices(appPool(app));
    await repairMissedRequestNotices(appPool(app));

    expect(await noticesFor(due)).toEqual([
      {
        recipient_user_id: requester.userId,
        channel: 'IN_APP',
        reason: 'service_request_expired',
        delivery_status: 'SENT',
        sent: true,
      },
    ]);
  });
});

describe('the stored TTL', () => {
  const reading = (value: unknown): Queryable =>
    ({ query: () => Promise.resolve({ rows: value === undefined ? [] : [{ value }] }) }) as never;

  it('reads a whole number of hours and fails closed on anything else', async () => {
    expect(await readRequestExpiryHours(reading(72))).toBe(72);
    for (const bad of [undefined, 0, -3, 1.5, '72', null]) {
      await expect(readRequestExpiryHours(reading(bad)), String(bad)).rejects.toBeInstanceOf(
        InvalidRequestExpiryError,
      );
    }
  });
});
