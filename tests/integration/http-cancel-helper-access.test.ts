/**
 * A Veteran's cancel of an accepted request over /api/v0 (requires PostgreSQL).
 *
 * R19.1 / D-067 (contributor proposal, amends D-061): the cancel closes the chat thread and
 * ends the helper's request-level access, while the helper keeps the case wrap-up.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { cancelQrf } from '../../src/ui/commands.js';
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

type Method = 'GET' | 'POST';

async function call(method: Method, url: string, headers: Record<string, string>, body?: object) {
  return app.server.inject({
    method,
    url: `/api/v0${url}`,
    headers,
    ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
  });
}

/** Setup is not under test: a refusal fails loudly with the step and the answer. */
async function step(
  reply: Promise<{ statusCode: number; body: string; json(): unknown }>,
  status: number,
  name: string,
) {
  const answered = await reply;
  if (answered.statusCode !== status) {
    throw new Error(`${name}: expected ${status}, got ${answered.statusCode} ${answered.body}`);
  }
  return answered.json() as Record<string, unknown>;
}

/** A verified Veteran with a case, one submitted request, and the helper who accepted it. */
async function acceptedRequest(category: 'TRANSPORTATION' | 'PEER_SUPPORT' = 'TRANSPORTATION') {
  const tenantId = randomUUID();
  const vet = await createPerson(app, {
    tenantId,
    label: 'vet',
    county: 'SANTA_CLARA',
    verified: true,
    displayName: 'Synthetic Vet',
  });
  const helper = await createPerson(app, {
    tenantId,
    label: 'helper',
    county: 'SANTA_CLARA',
    displayName: 'Synthetic Helper',
  });
  const opened = await step(call('POST', '/cases', keyed(vet)), 201, 'open case');
  const caseId = opened.case_id as string;
  const created = await step(
    call('POST', `/cases/${caseId}/service-requests`, keyed(vet), {
      category,
      details: {
        summary: 'Synthetic summary',
        timing: 'Synthetic timing',
        meeting_place: 'Synthetic meeting place',
        ...(category === 'TRANSPORTATION' ? { destination: 'Synthetic destination' } : {}),
      },
    }),
    201,
    'create request',
  );
  const requestId = created.service_request_id as string;
  await step(
    call('POST', `/service-requests/${requestId}/commands/submit`, keyed(vet), {}),
    200,
    'submit',
  );
  await step(call('POST', `/service-requests/${requestId}/accept`, helper.headers), 200, 'accept');
  await step(
    call('POST', `/service-requests/${requestId}/chat/messages`, keyed(helper), {
      body: 'Synthetic hello',
    }),
    201,
    'first message',
  );
  return { tenantId, vet, helper, caseId, requestId };
}

const cancel = (vet: Actor, requestId: string) =>
  step(
    call('POST', `/service-requests/${requestId}/commands/cancel`, keyed(vet), {
      reason: 'no longer needed',
    }),
    200,
    'cancel',
  );

async function helperThreadIds(helper: Actor): Promise<string[]> {
  const listed = await step(call('GET', '/chat/threads', helper.headers), 200, 'threads');
  return (listed.threads as { service_request_id: string }[]).map((t) => t.service_request_id);
}

describe('Veteran cancel of an accepted request (R19.1)', () => {
  it("ends the helper's request detail and chat, and keeps the case read", async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);

    const detail = await call('GET', `/service-requests/${requestId}`, helper.headers);
    const read = await call('GET', `/service-requests/${requestId}/chat/messages`, helper.headers);
    const send = await call('POST', `/service-requests/${requestId}/chat/messages`, keyed(helper), {
      body: 'Synthetic message after cancel',
    });
    const caseRead = await call('GET', `/cases/${caseId}`, helper.headers);
    expect({
      detail: detail.statusCode,
      read: read.statusCode,
      send: send.statusCode,
      case: caseRead.statusCode,
    }).toEqual({ detail: 404, read: 404, send: 404, case: 200 });
    expect(detail.body).not.toContain('Synthetic meeting place');
    expect(await helperThreadIds(helper)).toEqual([]);

    // The requester still reads the closed thread, and nobody can post to it.
    const requesterRead = await call(
      'GET',
      `/service-requests/${requestId}/chat/messages`,
      vet.headers,
    );
    expect(requesterRead.statusCode).toBe(200);
    const requesterSend = await call(
      'POST',
      `/service-requests/${requestId}/chat/messages`,
      keyed(vet),
      { body: 'Synthetic reply' },
    );
    expect(requesterSend.statusCode).toBe(409);
    expect(requesterSend.json()).toMatchObject({ error: { code: 'CHAT_CLOSED' } });
  });

  it("leaves the helper's lists only the cancelled request's ids and status", async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);

    const mine = await call('GET', '/service-requests?ownership=mine', helper.headers);
    expect(mine.statusCode).toBe(200);
    expect(mine.json().service_requests).toEqual([
      expect.objectContaining({
        service_request_id: requestId,
        case_id: caseId,
        category: 'TRANSPORTATION',
        status: 'CANCELLED',
        summary: null,
        counterpart_display_name: null,
      }),
    ]);
    // The case list carries only ids, category and status, for the owner and the helper alike.
    const caseList = await call('GET', `/cases/${caseId}/service-requests`, helper.headers);
    expect(caseList.statusCode).toBe(200);
    const ref = { service_request_id: requestId, case_id: caseId, category: 'TRANSPORTATION' };
    expect(caseList.json().service_requests).toEqual([{ ...ref, status: 'CANCELLED' }]);
    for (const listed of [mine.body, caseList.body]) {
      expect(listed).not.toContain('Synthetic summary');
      expect(listed).not.toContain('Synthetic meeting place');
      expect(listed).not.toContain('Synthetic Vet');
    }
    const ownerList = await call('GET', `/cases/${caseId}/service-requests`, vet.headers);
    expect(ownerList.json().service_requests).toEqual([{ ...ref, status: 'CANCELLED' }]);
    // The Veteran's own list keeps the text.
    const requested = await call('GET', '/service-requests?ownership=requested', vet.headers);
    expect(requested.body).toContain('Synthetic summary');
  });

  it('writes one SERVICE_REQUEST_CANCELLED Audit Event with ids only', async () => {
    const { tenantId, vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);
    const audit = await appPool(app).query<{ action: string; payload: Record<string, unknown> }>(
      `SELECT action, payload FROM audit_events
        WHERE tenant_id = $1 AND event_type = 'SERVICE_REQUEST_CANCELLED' AND target_id = $2`,
      [tenantId, requestId],
    );
    expect(audit.rows).toEqual([
      {
        action: 'CANCEL_SERVICE_REQUEST',
        payload: {
          case_id: caseId,
          category: 'TRANSPORTATION',
          accepted_by_user_id: helper.userId,
        },
      },
    ]);
  });

  it('cancelled helper can resolve and close the case', async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);

    const caseList = await step(
      call('GET', `/cases/${caseId}/service-requests`, helper.headers),
      200,
      'case requests',
    );
    expect(caseList.service_requests).toEqual([
      expect.objectContaining({ service_request_id: requestId, status: 'CANCELLED' }),
    ]);
    await step(
      call('POST', `/cases/${caseId}/commands/activate`, keyed(helper), {}),
      200,
      'activate',
    );
    await step(
      call('POST', `/cases/${caseId}/commands/resolve`, keyed(helper), {
        requested: { text: 'Synthetic ride' },
        occurred: { text: 'Cancelled by the Veteran' },
        fulfilled: { text: 'Nothing' },
        unresolved: { text: 'Nothing' },
      }),
      200,
      'resolve',
    );
    const closed = await step(
      call('POST', `/cases/${caseId}/commands/close`, keyed(helper), {}),
      200,
      'close',
    );
    expect(closed.status).toBe('CLOSED');
  });

  it('keeps a cancelled request closed to its helper even if its thread was left live', async () => {
    // Cancels made before R19.1 did not close the thread; the status check still holds.
    const { tenantId, vet, helper, requestId } = await acceptedRequest();
    await cancel(vet, requestId);
    await appPool(app).query(
      `UPDATE chat_threads SET released_at = NULL WHERE tenant_id = $1 AND service_request_id = $2`,
      [tenantId, requestId],
    );

    const read = await call('GET', `/service-requests/${requestId}/chat/messages`, helper.headers);
    expect(read.statusCode).toBe(404);
    expect(await helperThreadIds(helper)).toEqual([]);
  });

  it('cancelQrf closes the thread', async () => {
    const { tenantId, vet, helper, requestId } = await acceptedRequest('PEER_SUPPORT');
    const result = await cancelQrf(appPool(app), {
      tenantId,
      veteranUserId: vet.userId,
      correlationId: randomUUID(),
    });
    expect(result).toEqual({ serviceRequestId: requestId, cancelled: true });

    const live = await appPool(app).query(
      `SELECT 1 FROM chat_threads
        WHERE tenant_id = $1 AND service_request_id = $2 AND released_at IS NULL`,
      [tenantId, requestId],
    );
    expect(live.rowCount).toBe(0);
    const read = await call('GET', `/service-requests/${requestId}/chat/messages`, helper.headers);
    expect(read.statusCode).toBe(404);
  });
});
