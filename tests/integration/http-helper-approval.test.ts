/**
 * The Veteran approves the helper who accepted (R19.3 / D-069, released in SUAS-specs 0.12.0): the
 * helper sees no meeting place, destination or Veteran's name until then, cannot START or FULFILL,
 * and a decline works like a release. Synthetic people only.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  executeServiceRequestCommand,
  MAX_ACTIVE_HELPER_ACCEPTS,
} from '../../src/coordination/index.js';
import { countActiveHelperSlots } from '../../src/coordination/accept-limits.js';
import { repairMissedRequestNotices } from '../../src/coordination/request-notices.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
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

const MEETING_PLACE = 'Synthetic library steps';
const DESTINATION = 'Synthetic clinic';

/** A verified Santa Clara Veteran with an open case. */
async function veteranWithCase(tenantId: string): Promise<Actor & { caseId: string }> {
  const vet = await createPerson(app, {
    tenantId,
    label: 'vet',
    county: 'SANTA_CLARA',
    verified: true,
    displayName: 'Synthetic Vet',
  });
  const opened = await app.server.inject({
    method: 'POST',
    url: '/api/v0/cases',
    headers: keyed(vet),
  });
  expect(opened.statusCode).toBe(201);
  return { ...vet, caseId: opened.json().case_id as string };
}

/** A submitted ride request with a meeting place and destination; returns its id. */
async function submittedRide(vet: Actor & { caseId: string }): Promise<string> {
  const created = await app.server.inject({
    method: 'POST',
    url: `/api/v0/cases/${vet.caseId}/service-requests`,
    headers: keyed(vet),
    payload: {
      category: 'TRANSPORTATION',
      details: {
        summary: 'Synthetic ride',
        meeting_place: MEETING_PLACE,
        destination: DESTINATION,
      },
    },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().service_request_id as string;
  expect((await command(vet, id, 'SUBMIT')).statusCode).toBe(200);
  return id;
}

function helper(tenantId: string, label = 'helper'): Promise<Actor> {
  return createPerson(app, {
    tenantId,
    label,
    county: 'SANTA_CLARA',
    displayName: `Synthetic ${label}`,
  });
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

function decide(who: Actor, id: string, decision: 'APPROVE' | 'DECLINE', key?: string) {
  return app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${id}/helper-approval`,
    headers: keyed(who, key),
    payload: { decision },
  });
}

function detail(who: Actor, id: string) {
  return app.server.inject({
    method: 'GET',
    url: `/api/v0/service-requests/${id}`,
    headers: who.headers,
  });
}

/** A Veteran's submitted ride, accepted by a helper. */
async function acceptedRide() {
  const tenantId = randomUUID();
  const vet = await veteranWithCase(tenantId);
  const holder = await helper(tenantId);
  const id = await submittedRide(vet);
  expect((await accept(holder, id)).statusCode).toBe(200);
  return { tenantId, vet, holder, id };
}

async function inAppReasons(userId: string, id: string): Promise<string[]> {
  const rows = await appPool(app).query<{ reason: string }>(
    `SELECT reason FROM notifications
      WHERE recipient_user_id = $1 AND subject_id = $2 AND channel = 'IN_APP'
      ORDER BY created_at`,
    [userId, id],
  );
  return rows.rows.map((row) => row.reason);
}

describe('helper approval (R19.3)', () => {
  it('hides the meeting place, destination and Veteran name from the helper until approval', async () => {
    const { vet, holder, id } = await acceptedRide();

    const before = (await detail(holder, id)).json();
    expect(before).toMatchObject({
      viewer_role: 'ACCEPTER',
      status: 'ACCEPTED',
      summary: 'Synthetic ride',
      helper_approved: false,
      meeting_place: null,
      destination: null,
      counterpart_display_name: null,
    });
    // The requester sees everything, including who offered, to decide.
    expect((await detail(vet, id)).json()).toMatchObject({
      helper_approved: false,
      meeting_place: MEETING_PLACE,
      counterpart_display_name: 'Synthetic helper',
    });
    const mine = await app.server.inject({
      method: 'GET',
      url: '/api/v0/service-requests?ownership=mine',
      headers: holder.headers,
    });
    expect(mine.json().service_requests[0].counterpart_display_name).toBeNull();
    const threads = await app.server.inject({
      method: 'GET',
      url: '/api/v0/chat/threads',
      headers: holder.headers,
    });
    expect(threads.json().threads[0].counterpart_display_name).toBeNull();
    expect(await inAppReasons(vet.userId, id)).toEqual(['service_request_helper_offered']);

    const approved = await decide(vet, id, 'APPROVE');
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'ACCEPTED', helper_approved: true });
    expect((await detail(holder, id)).json()).toMatchObject({
      helper_approved: true,
      meeting_place: MEETING_PLACE,
      destination: DESTINATION,
      counterpart_display_name: 'Synthetic Vet',
    });
  });

  it('refuses START before approval with 409 HELPER_NOT_APPROVED and allows it after', async () => {
    const { vet, holder, id } = await acceptedRide();
    const early = await command(holder, id, 'START');
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('HELPER_NOT_APPROVED');
    expect((await detail(vet, id)).json().status).toBe('ACCEPTED');

    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await command(holder, id, 'START')).statusCode).toBe(200);
    expect((await command(holder, id, 'FULFILL')).statusCode).toBe(200);
  });

  it('keeps the chat shut to both sides until approval (answer 3b), then opens it', async () => {
    const { vet, holder, id } = await acceptedRide();
    const read = (who: Actor) =>
      app.server.inject({
        method: 'GET',
        url: `/api/v0/service-requests/${id}/chat/messages`,
        headers: who.headers,
      });
    const send = (who: Actor, body: string) =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/chat/messages`,
        headers: keyed(who),
        payload: { body },
      });
    const assist = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${id}/chat/assist`,
      headers: holder.headers,
      payload: { kind: 'SUGGEST_REPLY' },
    });
    for (const refused of [
      await read(holder),
      await send(holder, 'On my way'),
      await read(vet),
      await send(vet, 'Thanks'),
      assist,
    ]) {
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('HELPER_NOT_APPROVED');
    }

    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await send(holder, 'On my way')).statusCode).toBe(201);
    expect((await send(vet, 'Thanks')).statusCode).toBe(201);
    const messages = (await read(holder)).json().messages as { body: string }[];
    expect(messages.map((message) => message.body).sort()).toEqual(['On my way', 'Thanks']);
  });

  it('declining clears the holder, closes the chat, reopens the request and tells the helper', async () => {
    const { vet, holder, id } = await acceptedRide();
    const key = randomUUID();
    const declined = await decide(vet, id, 'DECLINE', key);
    expect(declined.statusCode).toBe(200);
    expect(declined.json()).toMatchObject({ status: 'SUBMITTED', helper_approved: false });
    // A replay answers the same and sends nothing more.
    const replay = await decide(vet, id, 'DECLINE', key);
    expect(replay.json()).toMatchObject({ status: 'SUBMITTED', replayed: true });

    expect((await detail(holder, id)).statusCode).toBe(404);
    expect((await detail(vet, id)).json().counterpart_display_name).toBeNull();
    const chat = await app.server.inject({
      method: 'GET',
      url: `/api/v0/service-requests/${id}/chat/messages`,
      headers: holder.headers,
    });
    expect(chat.statusCode).toBe(404);
    expect(await inAppReasons(holder.userId, id)).toEqual(['service_request_helper_declined']);
    // The Veteran is not told "the helper released your request", not even by the repair pass.
    await repairMissedRequestNotices(appPool(app), { now: new Date(Date.now() + 10 * 60_000) });
    expect(await inAppReasons(vet.userId, id)).toEqual(['service_request_helper_offered']);
  });

  it('re-accept after decline starts unapproved', async () => {
    const { tenantId, vet, holder, id } = await acceptedRide();
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    // Approved, then declined while still ACCEPTED: the approval goes with the holder.
    expect((await decide(vet, id, 'DECLINE')).statusCode).toBe(200);

    expect((await accept(holder, id)).statusCode).toBe(200);
    expect((await detail(holder, id)).json()).toMatchObject({
      helper_approved: false,
      meeting_place: null,
    });
    expect((await command(holder, id, 'RELEASE', { reason: 'busy' })).statusCode).toBe(200);

    const next = await helper(tenantId, 'next');
    expect((await accept(next, id)).statusCode).toBe(200);
    expect((await detail(next, id)).json()).toMatchObject({ helper_approved: false });
    expect((await command(next, id, 'START')).json().error.code).toBe('HELPER_NOT_APPROVED');
  });

  // Review of #391: the helper's own release also takes the approval away with the holder.
  it('re-accept after an approved helper releases starts unapproved', async () => {
    const { vet, holder, id } = await acceptedRide();
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await command(holder, id, 'RELEASE', { reason: 'busy' })).statusCode).toBe(200);

    expect((await accept(holder, id)).statusCode).toBe(200);
    expect((await detail(holder, id)).json()).toMatchObject({
      helper_approved: false,
      meeting_place: null,
    });
    const start = await command(holder, id, 'START');
    expect(start.statusCode).toBe(409);
    expect(start.json().error.code).toBe('HELPER_NOT_APPROVED');
  });

  it('refuses a DECLINE after START with 409 STALE_STATE and changes nothing', async () => {
    const { vet, holder, id } = await acceptedRide();
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await command(holder, id, 'START')).statusCode).toBe(200);

    const late = await decide(vet, id, 'DECLINE');
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('STALE_STATE');
    expect((await detail(holder, id)).json()).toMatchObject({
      status: 'IN_PROGRESS',
      helper_approved: true,
      meeting_place: MEETING_PLACE,
    });
  });

  it('lets only the requester decide, and only while a helper waits', async () => {
    const { tenantId, vet, holder, id } = await acceptedRide();
    const stranger = await helper(tenantId, 'stranger');
    expect((await decide(holder, id, 'APPROVE')).statusCode).toBe(403);
    expect((await decide(stranger, id, 'APPROVE')).statusCode).toBe(404);
    const missingKey = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${id}/helper-approval`,
      headers: vet.headers,
      payload: { decision: 'APPROVE' },
    });
    expect(missingKey.statusCode).toBe(400);

    // Once declined there is no helper waiting, so a second decision is a stale one.
    expect((await decide(vet, id, 'DECLINE')).statusCode).toBe(200);
    const stale = await decide(vet, id, 'APPROVE');
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('STALE_STATE');
  });

  // The audit tells the decisions apart: one approval however often it is sent, and a decline
  // recorded as the requester's release, not the helper's or the System's.
  it('audits one approval for two APPROVEs, and a decline as the requester releasing', async () => {
    const { vet, holder, id } = await acceptedRide();
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    expect((await decide(vet, id, 'DECLINE')).statusCode).toBe(200);

    const audit = await appPool(app).query<{
      event_type: string;
      actor_type: string;
      actor_id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_type, actor_type, actor_id, payload FROM audit_events
        WHERE target_id = $1 AND event_type IN
          ('SERVICE_REQUEST_HELPER_APPROVED', 'SERVICE_REQUEST_RELEASED')
        ORDER BY occurred_at, event_type`,
      [id],
    );
    expect(audit.rows).toMatchObject([
      {
        event_type: 'SERVICE_REQUEST_HELPER_APPROVED',
        actor_type: 'VETERAN',
        actor_id: vet.userId,
        payload: { helper_user_id: holder.userId },
      },
      {
        event_type: 'SERVICE_REQUEST_RELEASED',
        actor_type: 'VETERAN',
        actor_id: vet.userId,
        payload: { released_by_user_id: vet.userId },
      },
    ]);
  });

  // Idempotency contract: the same key and decision replay the stored answer; a new-key APPROVE
  // of an approved helper is 200 and changes nothing; once past ACCEPTED it is 409 STALE_STATE.
  it('replays an APPROVE by its key, approves once for a new key, and refuses one past ACCEPTED', async () => {
    const { vet, holder, id } = await acceptedRide();
    const approvedAt = async () =>
      (
        await appPool(app).query<{ at: Date | null }>(
          'SELECT helper_approved_at AS at FROM service_requests WHERE service_request_id = $1',
          [id],
        )
      ).rows[0]?.at;
    const approvals = async () =>
      (
        await appPool(app).query(
          `SELECT 1 FROM audit_events
            WHERE target_id = $1 AND event_type = 'SERVICE_REQUEST_HELPER_APPROVED'`,
          [id],
        )
      ).rowCount;
    const holderNotices = await inAppReasons(holder.userId, id);
    const key = randomUUID();

    const first = await decide(vet, id, 'APPROVE', key);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ helper_approved: true, replayed: false });
    const at = await approvedAt();
    expect(at).not.toBeNull();

    const replay = await decide(vet, id, 'APPROVE', key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ ...first.json(), replayed: true });

    const again = await decide(vet, id, 'APPROVE');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'ACCEPTED', helper_approved: true });
    expect(again.json().replayed).toBe(false);

    // The key belongs to the APPROVE: a DECLINE under it is a conflict, not a decline.
    const reused = await decide(vet, id, 'DECLINE', key);
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await approvedAt()).toEqual(at);
    expect(await approvals()).toBe(1);
    expect(await inAppReasons(holder.userId, id)).toEqual(holderNotices);
    expect((await detail(holder, id)).json()).toMatchObject({
      status: 'ACCEPTED',
      helper_approved: true,
    });

    expect((await command(holder, id, 'START')).statusCode).toBe(200);
    const late = await decide(vet, id, 'APPROVE');
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('STALE_STATE');
    expect((await decide(vet, id, 'APPROVE', key)).json()).toEqual({
      ...first.json(),
      replayed: true,
    });
    expect(await approvedAt()).toEqual(at);
    expect(await approvals()).toBe(1);
  });

  // The thread list shows an unapproved helper the thread, but not the Veteran's name; the
  // Veteran sees the helper's name to decide. Thread rows carry no meeting place or destination.
  it('lists the thread to an unapproved helper without the Veteran name, then in full after APPROVE', async () => {
    const { vet, holder, id } = await acceptedRide();
    const threadOf = async (who: Actor) => {
      const listed = await app.server.inject({
        method: 'GET',
        url: '/api/v0/chat/threads',
        headers: who.headers,
      });
      expect(listed.statusCode).toBe(200);
      const threads = listed.json().threads as { service_request_id: string }[];
      return threads.find((thread) => thread.service_request_id === id) as Record<string, unknown>;
    };

    const unapproved = await threadOf(holder);
    expect(unapproved).toMatchObject({
      role: 'ACCEPTER',
      category: 'TRANSPORTATION',
      summary: 'Synthetic ride',
      counterpart_display_name: null,
      last_message_body: null,
      released_at: null,
      closed: false,
    });
    const shown = JSON.stringify(unapproved);
    for (const hidden of [MEETING_PLACE, DESTINATION, 'Synthetic Vet']) {
      expect(shown).not.toContain(hidden);
    }
    expect(await threadOf(vet)).toMatchObject({
      role: 'REQUESTER',
      counterpart_display_name: 'Synthetic helper',
      last_message_body: null,
    });

    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    const send = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${id}/chat/messages`,
      headers: keyed(holder),
      payload: { body: 'On my way' },
    });
    expect(send.statusCode).toBe(201);
    expect(await threadOf(holder)).toMatchObject({
      chat_thread_id: unapproved.chat_thread_id,
      counterpart_display_name: 'Synthetic Vet',
      last_message_body: 'On my way',
      last_message_from_me: true,
    });
    expect(await threadOf(vet)).toMatchObject({
      counterpart_display_name: 'Synthetic helper',
      last_message_body: 'On my way',
      last_message_from_me: false,
    });
  });

  // Review of #391: the decision holds the case row, so its owner cannot change under it. No code
  // reassigns a case today; this forces one from a second session to prove the lock and re-check.
  it('approves nothing if the case changes owner while the decision waits on its lock', async () => {
    const { tenantId, vet, holder, id } = await acceptedRide();
    const other = await helper(tenantId, 'other');
    const locker = await appPool(app).connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT 1 FROM support_cases WHERE case_id = $1 FOR UPDATE', [vet.caseId]);
      const pid = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      const decision = decide(vet, id, 'APPROVE');
      await vi.waitFor(async () => {
        const waiting = await appPool(app).query(
          'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
          [pid],
        );
        expect(waiting.rowCount).toBe(1);
      });
      await locker.query('UPDATE support_cases SET veteran_user_id = $2 WHERE case_id = $1', [
        vet.caseId,
        other.userId,
      ]);
      await locker.query('COMMIT');
      expect((await decision).statusCode).toBe(404);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
    const row = await appPool(app).query<{ helper_approved_at: Date | null }>(
      'SELECT helper_approved_at FROM service_requests WHERE service_request_id = $1',
      [id],
    );
    expect(row.rows[0]?.helper_approved_at).toBeNull();
    expect((await detail(holder, id)).json()).toMatchObject({ helper_approved: false });
  });

  // Review of #391: an approval belongs to its hold. Escalation and its return keep the holder,
  // so the request never reopens to someone new while the old approval stands.
  it('keeps an approval with its holder through an escalation and return to matching', async () => {
    const { tenantId, vet, holder, id } = await acceptedRide();
    expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
    const system = { tenantId, serviceRequestId: id, actorId: 'synthetic-system' } as const;
    await executeServiceRequestCommand(appPool(app), {
      ...system,
      command: 'ESCALATE',
      actorType: 'SYSTEM',
      reason: 'synthetic',
    });
    await executeServiceRequestCommand(appPool(app), {
      ...system,
      command: 'RETURN_FROM_ESCALATION',
      actorType: 'SYSTEM',
      to: 'MATCHING',
    });

    const newcomer = await helper(tenantId, 'newcomer');
    const taken = await accept(newcomer, id);
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('ALREADY_CLAIMED');
    expect((await detail(newcomer, id)).statusCode).toBe(404);
    const row = await appPool(app).query<{ holder: string; approved: Date | null }>(
      `SELECT accepted_by_user_id AS holder, helper_approved_at AS approved
         FROM service_requests WHERE service_request_id = $1`,
      [id],
    );
    expect(row.rows[0]?.holder).toBe(holder.userId);
    expect(row.rows[0]?.approved).not.toBeNull();
  });

  it('serializes an APPROVE and a DECLINE sent together: the request always ends declined', async () => {
    const { vet, id } = await acceptedRide();
    // Either order is legal: approve then decline (both 200), or decline then a stale approve.
    const replies = await Promise.all([decide(vet, id, 'APPROVE'), decide(vet, id, 'DECLINE')]);
    for (const reply of replies) {
      if (reply.statusCode !== 200) {
        expect(reply.statusCode).toBe(409);
        expect(reply.json().error.code).toBe('STALE_STATE');
      }
    }
    expect(replies[1]?.statusCode).toBe(200);
    expect((await detail(vet, id)).json()).toMatchObject({
      status: 'SUBMITTED',
      helper_approved: false,
      counterpart_display_name: null,
    });
  });

  it('serializes a START and a DECLINE sent together: one wins and the request matches it', async () => {
    // Both take the request row lock; the loser sees the winner's state, whichever order runs.
    // A START that loses is refused by the access check (404), the holder recheck in its
    // transaction (403) or the state check under the lock (409); none of them changes anything.
    for (let round = 0; round < 4; round += 1) {
      const { vet, holder, id } = await acceptedRide();
      expect((await decide(vet, id, 'APPROVE')).statusCode).toBe(200);
      const [started, declined] = await Promise.all([
        command(holder, id, 'START'),
        decide(vet, id, 'DECLINE'),
      ]);
      expect([started.statusCode, declined.statusCode].filter((code) => code === 200)).toHaveLength(
        1,
      );
      if (started.statusCode === 200) {
        expect(declined.statusCode).toBe(409);
        expect(declined.json().error.code).toBe('STALE_STATE');
        expect((await detail(holder, id)).json()).toMatchObject({
          status: 'IN_PROGRESS',
          helper_approved: true,
        });
      } else {
        expect([403, 404, 409]).toContain(started.statusCode);
        expect((await detail(vet, id)).json()).toMatchObject({
          status: 'SUBMITTED',
          helper_approved: false,
          counterpart_display_name: null,
        });
        expect((await detail(holder, id)).statusCode).toBe(404);
      }
    }
  });

  it('unapproved helper cannot free a cap slot', async () => {
    const tenantId = randomUUID();
    const vet = await veteranWithCase(tenantId);
    const hoarder = await helper(tenantId, 'hoarder');
    const ids: string[] = [];
    for (let index = 0; index <= MAX_ACTIVE_HELPER_ACCEPTS; index += 1) {
      ids.push(await submittedRide(vet));
    }
    for (const id of ids.slice(0, MAX_ACTIVE_HELPER_ACCEPTS)) {
      expect((await accept(hoarder, id)).statusCode).toBe(200);
    }
    const first = ids[0] as string;
    for (const name of ['START', 'FULFILL']) {
      const refused = await command(hoarder, first, name);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('HELPER_NOT_APPROVED');
    }
    expect((await detail(vet, first)).json().status).toBe('ACCEPTED');
    const fourth = await accept(hoarder, ids[MAX_ACTIVE_HELPER_ACCEPTS] as string);
    expect(fourth.statusCode).toBe(409);
    expect(fourth.json().error.code).toBe('HELPER_ACCEPT_LIMIT');
  });
});

/**
 * Option C (the owner's review on #391): 0028 approves no hold that predates it. These rows stand
 * in for one: an accept moved past ACCEPTED without an approval, as it could before 0028. Each
 * one must still have a way to move on.
 */
describe('holds from before 0028, left unapproved (option C)', () => {
  /** An accepted ride moved straight to `status`, with no approval recorded. */
  async function legacyHold(status: 'IN_PROGRESS' | 'FULFILLED') {
    const ride = await acceptedRide();
    await appPool(app).query(
      `UPDATE service_requests SET status = $2::suas_service_request_status
        WHERE service_request_id = $1 AND helper_approved_at IS NULL`,
      [ride.id, status],
    );
    return ride;
  }

  it('IN_PROGRESS: FULFILL waits for an approval that cannot come, and the Veteran can cancel', async () => {
    const { tenantId, vet, holder, id } = await legacyHold('IN_PROGRESS');
    const slots = () => countActiveHelperSlots(appPool(app), tenantId, holder.userId);

    const fulfil = await command(holder, id, 'FULFILL');
    expect(fulfil.statusCode).toBe(409);
    expect(fulfil.json().error.code).toBe('HELPER_NOT_APPROVED');
    // R19.3: the Veteran approves only while ACCEPTED.
    const approve = await decide(vet, id, 'APPROVE');
    expect(approve.statusCode).toBe(409);
    expect(approve.json().error.code).toBe('STALE_STATE');
    // Unapproved, so the helper still sees no meeting place or name, and nobody can chat.
    expect((await detail(holder, id)).json()).toMatchObject({
      status: 'IN_PROGRESS',
      helper_approved: false,
      meeting_place: null,
      destination: null,
      counterpart_display_name: null,
    });
    for (const who of [holder, vet]) {
      const chat = await app.server.inject({
        method: 'GET',
        url: `/api/v0/service-requests/${id}/chat/messages`,
        headers: who.headers,
      });
      expect(chat.statusCode).toBe(409);
      expect(chat.json().error.code).toBe('HELPER_NOT_APPROVED');
    }

    // It uses one of the helper's places (R19.2) until the Veteran cancels it.
    expect(await slots()).toBe(1);

    // The way out: IN_PROGRESS -> CANCELLED is the Veteran's.
    const cancel = await command(vet, id, 'CANCEL', { reason: 'Plans changed' });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('CANCELLED');
    expect(await slots()).toBe(0);
  });

  // Round 22 F3 opened RELEASE from IN_PROGRESS, approved or not: a second way out.
  it('IN_PROGRESS: the holder may release it and free the place', async () => {
    const { tenantId, holder, id } = await legacyHold('IN_PROGRESS');
    const release = await command(holder, id, 'RELEASE', { reason: 'busy' });
    expect(release.statusCode).toBe(200);
    expect(release.json().status).toBe('SUBMITTED');
    expect(await countActiveHelperSlots(appPool(app), tenantId, holder.userId)).toBe(0);
  });

  it('FULFILLED: the Veteran confirms and the holder closes without an approval', async () => {
    const { vet, holder, id } = await legacyHold('FULFILLED');

    const confirm = await command(vet, id, 'CONFIRM');
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().status).toBe('CONFIRMED');
    const close = await command(holder, id, 'CLOSE');
    expect(close.statusCode).toBe(200);
    expect(close.json().status).toBe('CLOSED');
  });
});
