/**
 * The two sweeps around helper approval (R19.3, released in SUAS-specs 0.12.0): the 24-hour timeout
 * that releases an unapproved accept, and the notice repair, which must not turn a decline or a
 * timeout into a "your helper released you" notice. Synthetic people only.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { decideHelperInTx } from '../../src/coordination/helper-approval.js';
import { releaseUnapprovedHelpers } from '../../src/coordination/helper-approval-timeout.js';
import { repairMissedRequestNotices } from '../../src/coordination/request-notices.js';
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

const HOUR_MS = 3_600_000;
const OFFERED = 'service_request_helper_offered';
const DECLINED = 'service_request_helper_declined';
const EXPIRED = 'service_request_helper_approval_expired';
const RELEASED = 'service_request_released';

/** A verified Santa Clara Veteran with an open case, and a helper in the same county. */
async function veteranAndHelper() {
  const tenantId = randomUUID();
  const vet = await createPerson(app, { tenantId, label: 'vet', verified: true });
  const opened = await app.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(vet),
  });
  expect(opened.statusCode).toBe(201);
  const holder = await createPerson(app, { tenantId, label: 'helper', county: 'SANTA_CLARA' });
  return { vet: { ...vet, caseId: opened.json().case_id as string }, holder };
}

/** A submitted ride from `vet`, accepted by `holder`; returns its id. */
async function acceptedRide(vet: Actor & { caseId: string }, holder: Actor): Promise<string> {
  const created = await app.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${vet.caseId}/service-requests`,
    headers: keyed(vet),
    payload: {
      category: 'TRANSPORTATION',
      details: { summary: 'Synthetic ride', meeting_place: 'Synthetic library steps' },
    },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().service_request_id as string;
  expect((await command(vet, id, 'SUBMIT')).statusCode).toBe(200);
  expect((await accept(holder, id)).statusCode).toBe(200);
  return id;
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

/** Moves the accept back in time; the sweep compares accepted_at with its cutoff. */
async function acceptedHoursAgo(id: string, hours: number): Promise<void> {
  await appPool(app).query(
    `UPDATE service_requests SET accepted_at = now() - make_interval(mins => $2)
      WHERE service_request_id = $1`,
    [id, Math.round(hours * 60)],
  );
}

async function sweptIds(now?: Date): Promise<string[]> {
  const { released } = await releaseUnapprovedHelpers(appPool(app), now ? { now } : {});
  return released.map((item) => item.serviceRequestId);
}

async function reasons(userId: string, id: string): Promise<string[]> {
  const rows = await appPool(app).query<{ reason: string }>(
    `SELECT reason FROM notifications
      WHERE recipient_user_id = $1 AND subject_id = $2 ORDER BY created_at`,
    [userId, id],
  );
  return rows.rows.map((row) => row.reason);
}

async function requestRow(id: string) {
  const rows = await appPool(app).query<{
    status: string;
    holder: string | null;
    accepted_at: Date | null;
    approved: boolean;
    thread_released: boolean;
  }>(
    `SELECT r.status, r.accepted_by_user_id AS holder, r.accepted_at,
            r.helper_approved_at IS NOT NULL AS approved,
            EXISTS (SELECT 1 FROM chat_threads t WHERE t.service_request_id = r.service_request_id
                       AND t.released_at IS NOT NULL) AS thread_released
       FROM service_requests r WHERE r.service_request_id = $1`,
    [id],
  );
  return rows.rows[0];
}

// The worker's own pass (`job-worker --once`) is covered in job-worker.test.ts; these call the
// sweep directly so its injected clock and its per-accept notice key can be driven.
describe('helper approval timeout sweep (R19.3, answer 3d)', () => {
  it('releases an unapproved accept once the clock passes 24 hours, tells only the helper, once', async () => {
    const { vet, holder } = await veteranAndHelper();
    const lapsing = await acceptedRide(vet, holder);
    const fresh = await acceptedRide(vet, holder);
    const approved = await acceptedRide(vet, holder);
    await approveHelper(app, vet, approved);
    await acceptedHoursAgo(lapsing, 23.5);
    await acceptedHoursAgo(approved, 23.5);

    // 23.5 hours on the real clock: not yet due.
    expect(await sweptIds()).not.toContain(lapsing);
    expect(await requestRow(lapsing)).toMatchObject({ status: 'ACCEPTED', holder: holder.userId });

    // An hour later on the injected clock, only the unapproved 24.5-hour accept is due.
    const later = new Date(Date.now() + HOUR_MS);
    const swept = await sweptIds(later);
    expect(swept).toContain(lapsing);
    expect(swept).not.toContain(fresh);
    expect(swept).not.toContain(approved);

    expect(await requestRow(lapsing)).toEqual({
      status: 'SUBMITTED',
      holder: null,
      accepted_at: null,
      approved: false,
      thread_released: true,
    });
    for (const kept of [fresh, approved]) {
      expect(await requestRow(kept)).toMatchObject({ status: 'ACCEPTED', holder: holder.userId });
    }
    expect(await requestRow(approved)).toMatchObject({ approved: true });
    const helperView = await app.server.inject({
      method: 'GET',
      url: `/api/v0/service-requests/${lapsing}`,
      headers: holder.headers,
    });
    expect(helperView.statusCode).toBe(404);

    expect(await reasons(holder.userId, lapsing)).toEqual([EXPIRED]);
    expect(await reasons(vet.userId, lapsing)).toEqual([OFFERED]);

    // A rerun at the same clock finds nothing due and sends nothing more.
    expect(await sweptIds(later)).not.toContain(lapsing);
    expect(await reasons(holder.userId, lapsing)).toEqual([EXPIRED]);
  });

  it('tells a helper again when they re-accept and time out again: one notice per accept', async () => {
    const { vet, holder } = await veteranAndHelper();
    const id = await acceptedRide(vet, holder);
    await acceptedHoursAgo(id, 25);
    expect(await sweptIds()).toContain(id);

    expect((await accept(holder, id)).statusCode).toBe(200);
    await acceptedHoursAgo(id, 25);
    expect(await sweptIds()).toContain(id);

    expect(await reasons(holder.userId, id)).toEqual([EXPIRED, EXPIRED]);
    expect(await reasons(vet.userId, id)).toEqual([OFFERED, OFFERED]);
  });

  /** Wait until another session is queued on a lock that the session `pid` holds. */
  async function waitUntilBlockedBy(pid: number): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await appPool(app).query(
        `SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`,
        [pid],
      );
      if ((waiting.rowCount ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`No session queued behind ${pid}.`);
  }

  it('leaves an approval that commits while the sweep waits on the row lock', async () => {
    const { vet, holder } = await veteranAndHelper();
    const id = await acceptedRide(vet, holder);
    await acceptedHoursAgo(id, 25);
    const approveTx = await appPool(app).connect();
    let committed = false;
    try {
      await approveTx.query('BEGIN');
      await decideHelperInTx(approveTx, {
        tenantId: vet.tenantId,
        serviceRequestId: id,
        veteranUserId: vet.userId,
        decision: 'APPROVE',
      });
      const { pid } = (await approveTx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!;
      // The sweep's candidate read still sees the committed, unapproved accept, so it queues.
      const sweep = releaseUnapprovedHelpers(appPool(app), { now: new Date(Date.now() + HOUR_MS) });
      await waitUntilBlockedBy(pid);
      await approveTx.query('COMMIT');
      committed = true;

      const { released } = await sweep;
      expect(released.filter((item) => item.tenantId === vet.tenantId)).toEqual([]);
    } finally {
      if (!committed) await approveTx.query('ROLLBACK');
      approveTx.release();
    }
    expect(await requestRow(id)).toMatchObject({
      status: 'ACCEPTED',
      holder: holder.userId,
      approved: true,
    });
    expect(await reasons(holder.userId, id)).toEqual([]);
  });

  it('releases every due accept across batches', async () => {
    const { vet, holder } = await veteranAndHelper();
    const ids = [
      await acceptedRide(vet, holder),
      await acceptedRide(vet, holder),
      await acceptedRide(vet, holder),
    ];
    for (const id of ids) await acceptedHoursAgo(id, 25);

    const { released } = await releaseUnapprovedHelpers(appPool(app), { batchSize: 1 });

    expect(released.map((item) => item.serviceRequestId)).toEqual(expect.arrayContaining(ids));
    for (const id of ids) expect(await reasons(holder.userId, id)).toEqual([EXPIRED]);
  });
});

describe('request notice repair around helper approval (R19.3)', () => {
  // Past the 5-minute grace in which a route's own notice may still be in flight.
  const afterGrace = () => new Date(Date.now() + 10 * 60_000);

  it('sends the requester one helper-offered notice, not again on a replayed accept or a repair', async () => {
    const { vet, holder } = await veteranAndHelper();
    const id = await acceptedRide(vet, holder);
    expect((await accept(holder, id)).statusCode).toBe(200);
    expect(await reasons(vet.userId, id)).toEqual([OFFERED]);

    await repairMissedRequestNotices(appPool(app), { now: afterGrace() });
    expect(await reasons(vet.userId, id)).toEqual([OFFERED]);
    expect(await reasons(holder.userId, id)).toEqual([]);
  });

  it('writes nothing for a decline or a timeout, while it does repair a helper’s lost release', async () => {
    const { vet, holder } = await veteranAndHelper();
    const declined = await acceptedRide(vet, holder);
    const decline = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${declined}/helper-approval`,
      headers: keyed(vet),
      payload: { decision: 'DECLINE' },
    });
    expect(decline.statusCode).toBe(200);
    const timedOut = await acceptedRide(vet, holder);
    await acceptedHoursAgo(timedOut, 25);
    expect(await sweptIds()).toContain(timedOut);
    // Control: the helper's own release, whose post-commit notice was lost.
    const released = await acceptedRide(vet, holder);
    expect((await command(holder, released, 'RELEASE', { reason: 'busy' })).statusCode).toBe(200);
    await appPool(app).query('DELETE FROM notifications WHERE subject_id = $1 AND reason = $2', [
      released,
      RELEASED,
    ]);

    const now = afterGrace();
    await repairMissedRequestNotices(appPool(app), { now });
    await repairMissedRequestNotices(appPool(app), { now });

    expect(await reasons(vet.userId, declined)).toEqual([OFFERED]);
    expect(await reasons(holder.userId, declined)).toEqual([DECLINED]);
    expect(await reasons(vet.userId, timedOut)).toEqual([OFFERED]);
    expect(await reasons(holder.userId, timedOut)).toEqual([EXPIRED]);
    expect(await reasons(vet.userId, released)).toEqual([OFFERED, RELEASED]);
  });

  /** Simulates a post-commit helper notice that was never written. */
  async function loseNotice(id: string, reason: string): Promise<void> {
    await appPool(app).query('DELETE FROM notifications WHERE subject_id = $1 AND reason = $2', [
      id,
      reason,
    ]);
  }

  it('repairs a lost helper_approval_expired notice once, and never a requester release notice', async () => {
    const { vet, holder } = await veteranAndHelper();
    const id = await acceptedRide(vet, holder);
    await acceptedHoursAgo(id, 25);
    expect(await sweptIds()).toContain(id);
    await loseNotice(id, EXPIRED);

    const now = afterGrace();
    await repairMissedRequestNotices(appPool(app), { now });
    await repairMissedRequestNotices(appPool(app), { now });

    expect(await reasons(holder.userId, id)).toEqual([EXPIRED]);
    expect(await reasons(vet.userId, id)).toEqual([OFFERED]);
  });

  it('repairs a lost helper_declined notice once', async () => {
    const { vet, holder } = await veteranAndHelper();
    const lost = await acceptedRide(vet, holder);
    // Control: a decline whose notice arrived gets no second one.
    const kept = await acceptedRide(vet, holder);
    for (const id of [lost, kept]) {
      const decline = await app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/helper-approval`,
        headers: keyed(vet),
        payload: { decision: 'DECLINE' },
      });
      expect(decline.statusCode).toBe(200);
    }
    await loseNotice(lost, DECLINED);

    const now = afterGrace();
    await repairMissedRequestNotices(appPool(app), { now });
    await repairMissedRequestNotices(appPool(app), { now });

    for (const id of [lost, kept]) {
      expect(await reasons(holder.userId, id)).toEqual([DECLINED]);
      expect(await reasons(vet.userId, id)).toEqual([OFFERED]);
    }
  });
});
