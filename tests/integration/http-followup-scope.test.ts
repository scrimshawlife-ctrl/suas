/**
 * R19.4 (D-070, released in SUAS-specs 0.12.0): on a case shared by two helpers, follow-ups and the
 * contact log neither bind nor reveal the other helper or their request. Ported from the DA-1
 * security leads; synthetic people only, LOCAL test database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { createFollowUp } from '../../src/settlement/index.js';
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

type Method = 'GET' | 'POST';

function call(method: Method, url: string, headers: Record<string, string>, payload?: object) {
  return app.server.inject({
    method,
    url: `/api/v0${url}`,
    headers,
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

/** Setup steps must succeed; they are not the behaviour under test. */
async function ok(method: Method, url: string, headers: Record<string, string>, payload?: object) {
  const reply = await call(method, url, headers, payload);
  if (reply.statusCode >= 300)
    throw new Error(`${method} ${url}: ${reply.statusCode} ${reply.body}`);
  return reply;
}

async function submittedRequest(vet: Actor, caseId: string, category: string): Promise<string> {
  const created = await ok('POST', `/cases/${caseId}/service-requests`, keyed(vet), {
    category,
    details: { summary: 'Synthetic summary', meeting_place: 'Synthetic meeting place' },
  });
  const id = created.json().service_request_id as string;
  await ok('POST', `/service-requests/${id}/commands/submit`, keyed(vet), {});
  return id;
}

/** One Veteran's live case with two requests held by two different helpers. */
async function twoHelperCase() {
  const tenantId = randomUUID();
  const vet = await createPerson(app, { tenantId, label: 'vet', verified: true });
  const caseId = (await ok('POST', '/cases', keyed(vet))).json().case_id as string;
  const person = (label: string) =>
    createPerson(app, {
      tenantId,
      label,
      county: 'SANTA_CLARA',
      displayName: `Synthetic ${label}`,
    });
  const [h1, h2, outsider] = [await person('h1'), await person('h2'), await person('outsider')];
  const r1 = await submittedRequest(vet, caseId, 'PEER_SUPPORT');
  const r2 = await submittedRequest(vet, caseId, 'FOOD');
  await ok('POST', `/service-requests/${r1}/accept`, h1.headers);
  await ok('POST', `/service-requests/${r2}/accept`, h2.headers);
  return { vet, caseId, h1, h2, outsider, r1, r2 };
}

const later = () => new Date(Date.now() + 86_400_000).toISOString();

/** The holder runs the request to CLOSED, with the Veteran confirming. */
async function closeRequest(vet: Actor, holder: Actor, requestId: string): Promise<void> {
  // R19.3 (#391): START needs the Veteran's approval first.
  await approveHelper(app, vet, requestId);
  for (const [who, command] of [
    [holder, 'start'],
    [holder, 'fulfill'],
    [vet, 'confirm'],
    [holder, 'close'],
  ] as const) {
    await ok('POST', `/service-requests/${requestId}/commands/${command}`, keyed(who), {});
  }
}

async function resolveCase(holder: Actor, caseId: string): Promise<void> {
  await ok('POST', `/cases/${caseId}/commands/activate`, keyed(holder), {});
  await ok('POST', `/cases/${caseId}/commands/resolve`, keyed(holder), {
    requested: { note: 'synthetic' },
    occurred: { note: 'synthetic' },
    fulfilled: { note: 'synthetic' },
    unresolved: {},
  });
}

function followUp(who: Actor, body: Record<string, unknown>) {
  return call('POST', '/follow-ups', keyed(who), { due_at: later(), ...body });
}

describe('R19.4: follow-ups bind only the caller and the requests they hold', () => {
  it('refuses a follow-up on a request another helper holds', async () => {
    const { vet, caseId, h1, r2 } = await twoHelperCase();
    const created = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'VETERAN',
      responsible_id: vet.userId,
      service_request_id: r2,
    });
    expect(created.statusCode, created.body).toBe(400);
  });

  it('refuses naming anyone but the caller as the responsible USER', async () => {
    const { caseId, h1, h2, outsider } = await twoHelperCase();
    for (const other of [outsider, h2]) {
      const created = await followUp(h1, {
        case_id: caseId,
        responsible_type: 'USER',
        responsible_id: other.userId,
      });
      expect(created.statusCode, created.body).toBe(400);
    }
  });

  it('scopes the Idempotency-Key to the caller, so two helpers never share a replay', async () => {
    const { vet, caseId, h1, h2 } = await twoHelperCase();
    const key = randomUUID();
    // Same key, same body: only the actor differs, so a shared scope would replay h1's row.
    const body = {
      case_id: caseId,
      due_at: later(),
      responsible_type: 'VETERAN',
      responsible_id: vet.userId,
    };
    const first = await call('POST', '/follow-ups', keyed(h1, key), body);
    const second = await call('POST', '/follow-ups', keyed(h2, key), body);
    expect([first.statusCode, second.statusCode], second.body).toEqual([201, 201]);
    expect(second.json().follow_up_id).not.toBe(first.json().follow_up_id);
  });

  it('refuses a SYSTEM-responsible follow-up over HTTP', async () => {
    const { caseId, h1 } = await twoHelperCase();
    const created = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'SYSTEM',
      responsible_id: randomUUID(),
    });
    expect(created.statusCode, created.body).toBe(400);
  });

  it("refuses completing another helper's follow-up on another request", async () => {
    const { caseId, h1, h2, r2 } = await twoHelperCase();
    const own = await followUp(h2, {
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h2.userId,
      service_request_id: r2,
      resolution_disposition: 'BLOCKING',
    });
    expect(own.statusCode, own.body).toBe(201);
    const id = own.json().follow_up_id as string;
    const completed = await call('POST', `/follow-ups/${id}/commands/complete`, keyed(h1), {});
    expect(completed.statusCode, completed.body).toBe(404);
  });

  it('lets a holder bind and complete a follow-up on their own request', async () => {
    const { caseId, h1, r1 } = await twoHelperCase();
    const own = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h1.userId,
      service_request_id: r1,
    });
    expect(own.statusCode, own.body).toBe(201);
    const id = own.json().follow_up_id as string;
    const completed = await call('POST', `/follow-ups/${id}/commands/complete`, keyed(h1), {});
    expect(completed.statusCode, completed.body).toBe(200);
    expect(completed.json()).toMatchObject({ status: 'COMPLETED', responsible_id: h1.userId });
  });

  // HTTP cannot create one; this stands for a row written before R19.4 or by the system.
  it('lets only the holder of its request complete a SYSTEM-responsible follow-up', async () => {
    const { vet, caseId, h1, h2, r1 } = await twoHelperCase();
    const system = await createFollowUp(appPool(app), {
      tenantId: vet.tenantId,
      caseId,
      dueAt: new Date(later()),
      responsibleType: 'SYSTEM',
      responsibleId: 'synthetic-system',
      serviceRequestId: r1,
      actorId: 'synthetic-system',
      actorType: 'SYSTEM',
    });
    const complete = (who: Actor) =>
      call('POST', `/follow-ups/${system.followUpId}/commands/complete`, keyed(who), {});
    expect((await complete(h2)).statusCode).toBe(404);
    expect((await complete(vet)).statusCode).toBe(403);
    const done = await complete(h1);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ status: 'COMPLETED', responsible_id: null });
  });

  // A SYSTEM row with no request is in every helper's list, so 403 reveals nothing new.
  it('answers 403, not 404, for a SYSTEM-responsible follow-up with no request', async () => {
    const { vet, caseId, h1 } = await twoHelperCase();
    const system = await createFollowUp(appPool(app), {
      tenantId: vet.tenantId,
      caseId,
      dueAt: new Date(later()),
      responsibleType: 'SYSTEM',
      responsibleId: 'synthetic-system',
      actorId: 'synthetic-system',
      actorType: 'SYSTEM',
    });
    const completed = await call(
      'POST',
      `/follow-ups/${system.followUpId}/commands/complete`,
      keyed(h1),
      {},
    );
    expect(completed.statusCode, completed.body).toBe(403);
  });

  it("does not let the Veteran complete a helper's follow-up", async () => {
    const { vet, caseId, h1 } = await twoHelperCase();
    const own = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h1.userId,
    });
    const id = own.json().follow_up_id as string;
    const completed = await call('POST', `/follow-ups/${id}/commands/complete`, keyed(vet), {});
    expect(completed.statusCode, completed.body).toBe(403);
  });

  it('lets the Veteran complete a VETERAN-responsible follow-up', async () => {
    const { vet, caseId, h1 } = await twoHelperCase();
    const own = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'VETERAN',
      responsible_id: vet.userId,
    });
    const id = own.json().follow_up_id as string;
    const completed = await call('POST', `/follow-ups/${id}/commands/complete`, keyed(vet), {});
    expect(completed.statusCode, completed.body).toBe(200);
    expect(completed.json()).toMatchObject({ status: 'COMPLETED', responsible_id: vet.userId });
  });

  it('refuses a non-responsible helper (403) and anyone off the case or tenant (404)', async () => {
    const { caseId, h1, h2, outsider } = await twoHelperCase();
    const own = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h1.userId,
    });
    const id = own.json().follow_up_id as string;
    const foreign = await createPerson(app, { label: 'foreign', county: 'SANTA_CLARA' });
    const complete = (who: Actor) =>
      call('POST', `/follow-ups/${id}/commands/complete`, keyed(who), {});
    expect((await complete(h2)).statusCode).toBe(403);
    expect((await complete(outsider)).statusCode).toBe(404);
    expect((await complete(foreign)).statusCode).toBe(404);
    expect((await call('GET', `/cases/${caseId}/follow-ups`, foreign.headers)).statusCode).toBe(
      404,
    );
  });

  // R19.4 (c) lets the Veteran complete only VETERAN-responsible rows. A pre-R19.4 row could
  // name the Veteran as a USER; it stays with the helpers until the owner rules otherwise.
  it('refuses the Veteran a legacy USER-responsible follow-up naming them', async () => {
    const { vet, caseId } = await twoHelperCase();
    const legacy = await createFollowUp(appPool(app), {
      tenantId: vet.tenantId,
      caseId,
      dueAt: new Date(later()),
      responsibleType: 'USER',
      responsibleId: vet.userId,
      actorId: 'synthetic-system',
      actorType: 'SYSTEM',
    });
    const completed = await call(
      'POST',
      `/follow-ups/${legacy.followUpId}/commands/complete`,
      keyed(vet),
      {},
    );
    expect(completed.statusCode, completed.body).toBe(403);
  });

  // Standing follows the request's current holder: a release hands its follow-ups over.
  it('moves a request-bound follow-up to the new holder after a release', async () => {
    const { vet, caseId, h1, h2, r1 } = await twoHelperCase();
    const bound = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'VETERAN',
      responsible_id: vet.userId,
      service_request_id: r1,
    });
    expect(bound.statusCode, bound.body).toBe(201);
    const id = bound.json().follow_up_id as string;
    await ok('POST', `/service-requests/${r1}/commands/release`, keyed(h1), {
      reason: 'synthetic',
    });
    await ok('POST', `/service-requests/${r1}/accept`, h2.headers);

    const complete = (who: Actor) =>
      call('POST', `/follow-ups/${id}/commands/complete`, keyed(who), {});
    expect((await call('GET', `/cases/${caseId}/follow-ups`, h1.headers)).statusCode).toBe(404);
    expect((await complete(h1)).statusCode).toBe(404);
    const listed = await ok('GET', `/cases/${caseId}/follow-ups`, h2.headers);
    const rows: { follow_up_id: string }[] = listed.json().follow_ups;
    expect(rows.map((row) => row.follow_up_id)).toContain(id);
    expect((await complete(h2)).statusCode).toBe(200);
  });

  // The SUAS-admin grant is not case standing: owner means the case's Veteran only.
  it('gives a SUAS admin who holds no request on the case 404', async () => {
    const { vet, caseId, h1 } = await twoHelperCase();
    const own = await followUp(h1, {
      case_id: caseId,
      responsible_type: 'VETERAN',
      responsible_id: vet.userId,
    });
    const id = own.json().follow_up_id as string;
    const admin = await createPerson(app, { tenantId: vet.tenantId, label: 'admin', admin: true });
    expect((await call('GET', `/cases/${caseId}/follow-ups`, admin.headers)).statusCode).toBe(404);
    const completed = await call('POST', `/follow-ups/${id}/commands/complete`, keyed(admin), {});
    expect(completed.statusCode).toBe(404);
  });
});

describe('R19.4: lists do not reveal the other helper on the case', () => {
  it("hides the other helper's follow-up, request id and user id", async () => {
    const { caseId, h1, h2, r2 } = await twoHelperCase();
    await ok('POST', '/follow-ups', keyed(h2), {
      due_at: later(),
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h2.userId,
      service_request_id: r2,
    });
    // An unbound follow-up stays listed, but without h2's id.
    await ok('POST', '/follow-ups', keyed(h2), {
      due_at: later(),
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h2.userId,
    });
    const listed = await ok('GET', `/cases/${caseId}/follow-ups`, h1.headers);
    expect(listed.json().follow_ups).toHaveLength(1);
    expect(listed.json().follow_ups[0]).toMatchObject({
      service_request_id: null,
      responsible_id: null,
    });
    expect(listed.body).not.toContain(r2);
    expect(listed.body).not.toContain(h2.userId);
  });

  it('checks each held request once, however many follow-ups it carries', async () => {
    const { caseId, h1, r1 } = await twoHelperCase();
    const bind = () =>
      ok('POST', '/follow-ups', keyed(h1), {
        due_at: later(),
        case_id: caseId,
        responsible_type: 'USER',
        responsible_id: h1.userId,
        service_request_id: r1,
      });
    const queriesForList = async () => {
      const spy = vi.spyOn(appPool(app), 'query');
      try {
        await ok('GET', `/cases/${caseId}/follow-ups`, h1.headers);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    await bind();
    const one = await queriesForList();
    for (let i = 0; i < 4; i += 1) await bind();
    expect(await queriesForList()).toBe(one);
    const listed = await ok('GET', `/cases/${caseId}/follow-ups`, h1.headers);
    expect(listed.json().follow_ups).toHaveLength(5);
  });

  it("shows a contact attempt's logger only to that logger", async () => {
    const { caseId, h1, h2 } = await twoHelperCase();
    await ok('POST', `/cases/${caseId}/commands/log-contact-attempt`, keyed(h2), {
      channel: 'PHONE',
    });
    const forH1 = await ok('GET', `/cases/${caseId}/contact-attempts`, h1.headers);
    expect(forH1.body).not.toContain(h2.userId);
    expect(forH1.json().contact_attempts[0].logged_by_user_id).toBeNull();
    const forH2 = await ok('GET', `/cases/${caseId}/contact-attempts`, h2.headers);
    expect(forH2.json().contact_attempts[0].logged_by_user_id).toBe(h2.userId);
  });

  it('gives the Veteran a settlement whose remaining follow-ups have no responsible_id', async () => {
    const tenantId = randomUUID();
    const vet = await createPerson(app, { tenantId, label: 'vet', verified: true });
    const caseId = (await ok('POST', '/cases', keyed(vet))).json().case_id as string;
    const h1 = await createPerson(app, { tenantId, label: 'h1', county: 'SANTA_CLARA' });
    const r1 = await submittedRequest(vet, caseId, 'PEER_SUPPORT');
    await ok('POST', `/service-requests/${r1}/accept`, h1.headers);
    await ok('POST', '/follow-ups', keyed(h1), {
      due_at: later(),
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h1.userId,
      resolution_disposition: 'CARRIED_FORWARD',
    });
    await closeRequest(vet, h1, r1);
    await resolveCase(h1, caseId);
    const settlements = (await ok('GET', `/cases/${caseId}/settlements`, vet.headers)).json()
      .settlements as { remaining_follow_ups: Record<string, unknown>[] }[];
    const remaining = settlements.flatMap((settlement) => settlement.remaining_follow_ups);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).not.toHaveProperty('responsible_id');
    expect(JSON.stringify(settlements)).not.toContain(h1.userId);
  });

  it("gives a second helper a settlement without the resolving helper's id", async () => {
    const { vet, caseId, h1, h2, r1, r2 } = await twoHelperCase();
    await ok('POST', '/follow-ups', keyed(h1), {
      due_at: later(),
      case_id: caseId,
      responsible_type: 'USER',
      responsible_id: h1.userId,
      resolution_disposition: 'CARRIED_FORWARD',
    });
    await closeRequest(vet, h1, r1);
    await closeRequest(vet, h2, r2);
    await resolveCase(h1, caseId);

    const forH2 = await ok('GET', `/cases/${caseId}/settlements`, h2.headers);
    const [settlement] = forH2.json().settlements as Record<string, unknown>[];
    expect(settlement).toMatchObject({
      authored_by: null,
      accepted_by_user_id: null,
      remaining_follow_ups: [{ responsible_type: 'USER', responsible_id: null }],
    });
    expect(forH2.body).not.toContain(h1.userId);
    const one = await ok(
      'GET',
      `/cases/${caseId}/settlements/${settlement!.settlement_id as string}`,
      h2.headers,
    );
    expect(one.body).not.toContain(h1.userId);

    // The resolving helper still reads their own ids.
    const forH1 = await ok('GET', `/cases/${caseId}/settlements`, h1.headers);
    expect(forH1.json().settlements[0]).toMatchObject({
      authored_by: h1.userId,
      accepted_by_user_id: h1.userId,
      remaining_follow_ups: [{ responsible_id: h1.userId }],
    });
  });
});
