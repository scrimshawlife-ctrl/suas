/**
 * Released write surfaces: service-request create/submit, follow-ups, notifications.
 *
 * SUAS-specs APIS.md; DISPATCH.md; FOLLOWUP.md; NOTIFICATIONS.md; API.md §4 / §7.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { createSession } from '../../src/auth/index.js';
import { createUser } from '../../src/identity/index.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool, approveHelper, openRedCase } from '../helpers/actors.js';
import { TEST_SESSION_SECRET, testDatabaseUrl, validEnv } from '../helpers/env.js';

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

/** A signed-in person in the launch county who can accept requests. */
async function accepterFor(tenantId: string) {
  const pool = appPool(app);
  const accepter = await createUser(pool, {
    tenantId,
    email: syntheticEmail(`acc-${randomUUID().slice(0, 8)}`),
    status: 'ACTIVE',
    county: 'SANTA_CLARA',
  });
  const session = await createSession(pool, TEST_SESSION_SECRET, {
    tenantId,
    userId: accepter.userId,
  });
  return {
    accepter,
    headers: { authorization: `Bearer ${session.credential}` },
  };
}

/** The accepter takes the case by accepting the Veteran's submitted request. */
async function acceptRequest(headers: Record<string, string>, srId: string) {
  return app.server.inject({
    method: 'POST',
    url: `/api/v0/service-requests/${srId}/accept`,
    headers,
  });
}

describe('Service Request create + SUBMIT', () => {
  it('creates and submits for the veteran owner with idempotent replay', async () => {
    const { headers, supportCase } = await openRedCase(app);
    const key = `sr-create-${randomUUID()}`;
    const created = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...headers, 'idempotency-key': key },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(created.statusCode).toBe(201);
    const srId = created.json().service_request_id as string;
    expect(created.json()).toMatchObject({
      case_id: supportCase.caseId,
      category: 'FOOD',
      status: 'CREATED',
      replayed: false,
    });

    const replay = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...headers, 'idempotency-key': key },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      service_request_id: srId,
      replayed: true,
    });

    const submitted = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${srId}/commands/SUBMIT`,
      headers: { ...headers, 'idempotency-key': `sr-submit-${randomUUID()}` },
      payload: {},
    });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json()).toMatchObject({
      service_request_id: srId,
      status: 'SUBMITTED',
    });
  });

  it('rejects a 4000-char key with 400 (Round 23 S4)', async () => {
    const { headers, supportCase } = await openRedCase(app);
    const create = (key: string) =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
        headers: { ...headers, 'idempotency-key': key },
        payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
      });
    for (const [label, key] of [
      ['4000 characters', 'k'.repeat(4000)],
      ['129 characters', 'k'.repeat(129)],
      ['a space', 'two words'],
      ['a non-ASCII character', 'café-key'],
    ] as const) {
      const refused = await create(key);
      expect(refused.statusCode, label).toBe(400);
      expect(refused.json().error.code, label).toBe('VALIDATION_FAILED');
    }
    expect((await create(`sr-${'k'.repeat(125)}`)).statusCode).toBe(201);
  });

  it('hides create against another tenant case', async () => {
    const a = await openRedCase(app);
    const b = await openRedCase(app);
    const response = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${a.supportCase.caseId}/service-requests`,
      headers: { ...b.headers, 'idempotency-key': `sr-leak-${randomUUID()}` },
      payload: { category: 'SHELTER', details: { meeting_place: 'Main Street library' } },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('DISPATCH.md §4 — accepter commands need the person who accepted', () => {
  async function command(
    srId: string,
    name: string,
    headers: Record<string, string>,
  ): Promise<{ statusCode: number; json: () => { status?: string; error?: { code: string } } }> {
    return app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${srId}/commands/${name}`,
      headers: { ...headers, 'idempotency-key': `sr-${name}-${randomUUID()}` },
      payload: {},
    });
  }

  async function submittedRequest() {
    const opened = await openRedCase(app);
    const created = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${opened.supportCase.caseId}/service-requests`,
      headers: { ...opened.headers, 'idempotency-key': `sr-create-${randomUUID()}` },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(created.statusCode).toBe(201);
    const srId = created.json().service_request_id as string;
    expect((await command(srId, 'SUBMIT', opened.headers)).statusCode).toBe(200);
    return { ...opened, srId };
  }

  it('refuses someone who did not accept and leaves the request unchanged', async () => {
    const { tenantId, srId, headers } = await submittedRequest();
    const outsider = await accepterFor(tenantId);
    const refused = await command(srId, 'TRIAGE', outsider.headers);
    // A person with no relationship to the request cannot tell it exists.
    expect(refused.statusCode).toBe(404);
    expect(refused.json().error?.code).toBe('NOT_FOUND');
    const read = await app.server.inject({
      method: 'GET',
      url: `/api/v0/service-requests/${srId}`,
      headers,
    });
    expect(read.json()).toMatchObject({ status: 'SUBMITTED' });
  });

  it('lets the person who accepted the request run the command', async () => {
    const { tenantId, srId, headers } = await submittedRequest();
    const assigned = await accepterFor(tenantId);
    expect((await acceptRequest(assigned.headers, srId)).statusCode).toBe(200);
    await approveHelper(app, { headers }, srId);
    // Accepting moved the request to ACCEPTED, so the accepter's next command is START.
    const started = await command(srId, 'START', assigned.headers);
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ status: 'IN_PROGRESS' });
  });

  it('answers 400 to a RELEASE with a 4000-char key and releases on a UUID key (Round 23 S4)', async () => {
    const { tenantId, srId, headers } = await submittedRequest();
    const helper = await accepterFor(tenantId);
    expect((await acceptRequest(helper.headers, srId)).statusCode).toBe(200);
    const release = (key: string) =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${srId}/commands/RELEASE`,
        headers: { ...helper.headers, 'idempotency-key': key },
        payload: { reason: 'cannot make it' },
      });

    const refused = await release('k'.repeat(4000));
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain('Idempotency-Key');
    const read = await app.server.inject({
      method: 'GET',
      url: `/api/v0/service-requests/${srId}`,
      headers,
    });
    expect(read.json()).toMatchObject({ status: 'ACCEPTED' });

    const released = await release(randomUUID());
    expect(released.statusCode).toBe(200);
    expect(released.json()).toMatchObject({ status: 'SUBMITTED' });
  });

  it('refuses a helper creating a request on the case, so SUBMIT stays with the requester', async () => {
    const { tenantId, supportCase, headers } = await openRedCase(app);
    const first = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...headers, 'idempotency-key': `sr-create-${randomUUID()}` },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    const firstId = first.json().service_request_id as string;
    expect((await command(firstId, 'SUBMIT', headers)).statusCode).toBe(200);
    const creator = await accepterFor(tenantId);
    const other = await accepterFor(tenantId);
    expect((await acceptRequest(creator.headers, firstId)).statusCode).toBe(200);

    // R8.3: only the requester adds a need to the case.
    const refused = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...creator.headers, 'idempotency-key': `sr-create-${randomUUID()}` },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(refused.statusCode).toBe(403);

    const created = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...headers, 'idempotency-key': `sr-create-${randomUUID()}` },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    expect(created.statusCode).toBe(201);
    const srId = created.json().service_request_id as string;
    expect((await command(srId, 'SUBMIT', other.headers)).statusCode).toBe(404);
    // The helper holds a different request of the case, so has no standing on this one.
    expect((await command(srId, 'SUBMIT', creator.headers)).statusCode).toBe(404);
    const submitted = await command(srId, 'SUBMIT', headers);
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json()).toMatchObject({ status: 'SUBMITTED' });
  });
});

describe('Follow-Ups', () => {
  it('lets the accepter create and complete a follow-up', async () => {
    const { tenantId, supportCase, headers: veteranHeaders } = await openRedCase(app);
    const { accepter: responder, headers } = await accepterFor(tenantId);
    const sr = await app.server.inject({
      method: 'POST',
      url: `/api/v0/cases/${supportCase.caseId}/service-requests`,
      headers: { ...veteranHeaders, 'idempotency-key': `sr-${randomUUID()}` },
      payload: { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    });
    const srId = sr.json().service_request_id as string;
    await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${srId}/commands/SUBMIT`,
      headers: { ...veteranHeaders, 'idempotency-key': `sub-${randomUUID()}` },
      payload: {},
    });
    expect((await acceptRequest(headers, srId)).statusCode).toBe(200);
    const dueAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/v0/follow-ups',
      headers: { ...headers, 'idempotency-key': `fu-${randomUUID()}` },
      payload: {
        case_id: supportCase.caseId,
        due_at: dueAt,
        responsible_type: 'USER',
        responsible_id: responder.userId,
        resolution_disposition: 'CARRIED_FORWARD',
      },
    });
    expect(created.statusCode).toBe(201);
    const followUpId = created.json().follow_up_id as string;
    expect(created.json()).toMatchObject({
      case_id: supportCase.caseId,
      status: 'SCHEDULED',
      responsible_id: responder.userId,
    });

    const listed = await app.server.inject({
      method: 'GET',
      url: `/api/v0/cases/${supportCase.caseId}/follow-ups`,
      headers,
    });
    expect(listed.statusCode).toBe(200);
    const listedBody: { follow_ups: { follow_up_id: string }[] } = listed.json();
    expect(listedBody.follow_ups.map((row) => row.follow_up_id)).toEqual([followUpId]);

    const completed = await app.server.inject({
      method: 'POST',
      url: `/api/v0/follow-ups/${followUpId}/commands/complete`,
      headers: { ...headers, 'idempotency-key': `fu-complete-${randomUUID()}` },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({
      follow_up_id: followUpId,
      status: 'COMPLETED',
      already_completed: false,
    });
  });

  it('forbids the requester from creating follow-ups', async () => {
    const { headers, supportCase, veteran: user } = await openRedCase(app);
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/v0/follow-ups',
      headers: { ...headers, 'idempotency-key': `fu-vet-${randomUUID()}` },
      payload: {
        case_id: supportCase.caseId,
        due_at: new Date(Date.now() + 3_600_000).toISOString(),
        responsible_type: 'VETERAN',
        responsible_id: user.userId,
      },
    });
    expect(response.statusCode).toBe(403);
  });

  // R12.8: the documented 404 for a Case the caller cannot reach, same as a missing one.
  it('answers 404 to someone who has not accepted, and for a missing Case', async () => {
    const { tenantId, supportCase } = await openRedCase(app);
    const { accepter: outsider, headers } = await accepterFor(tenantId);
    for (const caseId of [supportCase.caseId, randomUUID()]) {
      const response = await app.server.inject({
        method: 'POST',
        url: '/api/v0/follow-ups',
        headers: { ...headers, 'idempotency-key': `fu-out-${randomUUID()}` },
        payload: {
          case_id: caseId,
          due_at: new Date(Date.now() + 3_600_000).toISOString(),
          responsible_type: 'USER',
          responsible_id: outsider.userId,
        },
      });
      expect(response.statusCode, caseId).toBe(404);
    }
  });
});

describe('Notifications', () => {
  it('lists an empty inbox and sets channel preferences', async () => {
    const { headers } = await openRedCase(app);
    const listed = await app.server.inject({
      method: 'GET',
      url: '/api/v0/notifications',
      headers,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ notifications: [], limit: 20, next_cursor: null });
    expect(listed.body).not.toContain('destination');
    expect(listed.body).not.toContain('consent_basis');

    const preferred = await app.server.inject({
      method: 'PUT',
      url: '/api/v0/notifications/preferences',
      headers,
      payload: { channel: 'SMS', enabled: false },
    });
    expect(preferred.statusCode).toBe(200);
    expect(preferred.json()).toEqual({ channel: 'SMS', enabled: false });
  });

  it('requires authentication', async () => {
    const response = await app.server.inject({
      method: 'GET',
      url: '/api/v0/notifications',
    });
    expect(response.statusCode).toBe(401);
  });
});
