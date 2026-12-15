/**
 * A Veteran's cancel of an accepted request over /api/v0 (requires PostgreSQL).
 *
 * R19.1 / D-067 (amends D-061, released in SUAS-specs 0.12.0): the cancel closes the chat thread
 * and ends the helper's request-level access, while the helper keeps the case wrap-up.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { ChatClosedError, resolveChatAccess } from '../../src/chat/access.js';
import { rateLimitSubject } from '../../src/auth/rate-limit.js';
import { CHAT_SEND_RATE_LIMIT, pushToCounterpart, sendChatMessage } from '../../src/chat/send.js';
import { SERVICE_REQUEST_COMMANDS } from '../../src/coordination/index.js';
import { executeServiceRequestCommandInTx } from '../../src/coordination/requests.js';
import type { ConnectionPushPort } from '../../src/realtime/index.js';
import { cancelQrf } from '../../src/ui/commands.js';
import { registerConnection } from '../../src/chat/index.js';
import { appPool, approveHelper, createPerson, keyed, type Actor } from '../helpers/actors.js';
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

type Method = 'GET' | 'POST' | 'PUT';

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

type Category = 'TRANSPORTATION' | 'PEER_SUPPORT';

/** A verified Veteran with a case, one submitted request, and the helper who accepted it. */
async function acceptedRequest(category: Category = 'TRANSPORTATION') {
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
  const requestId = await acceptInCase(vet, helper, caseId, category);
  return { tenantId, vet, helper, caseId, requestId };
}

/** One more request in the Veteran's case, submitted, accepted by the helper, with a message. */
async function acceptInCase(vet: Actor, helper: Actor, caseId: string, category: Category) {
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
  // R19.3 (#391): chat and START need the Veteran's approval first.
  await approveHelper(app, vet, requestId);
  await step(
    call('POST', `/service-requests/${requestId}/chat/messages`, keyed(helper), {
      body: 'Synthetic hello',
    }),
    201,
    'first message',
  );
  return requestId;
}

const cancel = (vet: Actor, requestId: string) =>
  step(
    call('POST', `/service-requests/${requestId}/commands/cancel`, keyed(vet), {
      reason: 'no longer needed',
    }),
    200,
    'cancel',
  );

/** Wait until another session is queued on a lock that the session `pid` holds. */
async function waitUntilBlockedBy(pid: number) {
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

/** The sender's chat-send bucket, keyed as the route keys it (R19.9). */
const sendSubject = (tenantId: string, userId: string) =>
  rateLimitSubject(TEST_SESSION_SECRET, CHAT_SEND_RATE_LIMIT.bucket, `${tenantId}:${userId}`);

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

  // Review of #389: every command route, not only START, is closed to the helper after a cancel.
  it('answers 404 to the helper for every request command and chat assist after the cancel', async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);
    const helperCommands = SERVICE_REQUEST_COMMANDS.filter(
      (command) => !['SUBMIT', 'CANCEL', 'CONFIRM'].includes(command),
    );
    const statuses: Record<string, number> = {};
    for (const command of helperCommands) {
      const segment = command.toLowerCase().replace(/_/g, '-');
      const reply = await call(
        'POST',
        `/service-requests/${requestId}/commands/${segment}`,
        keyed(helper),
        { reason: 'Synthetic reason' },
      );
      statuses[command] = reply.statusCode;
    }
    const assist = await call(
      'POST',
      `/service-requests/${requestId}/chat/assist`,
      helper.headers,
      {
        kind: 'SUGGEST_REPLY',
      },
    );
    statuses['chat/assist'] = assist.statusCode;
    // The case's request list keeps the wrap-up: ids, category and status, no request text.
    const caseList = await call('GET', `/cases/${caseId}/service-requests`, helper.headers);
    expect(caseList.statusCode).toBe(200);
    expect(caseList.json().service_requests).toEqual([
      {
        service_request_id: requestId,
        case_id: caseId,
        category: expect.any(String),
        status: 'CANCELLED',
      },
    ]);
    expect(
      Object.values(statuses).every((status) => status === 404),
      JSON.stringify(statuses),
    ).toBe(true);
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
        county: null,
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

  it('shows the former helper neither county when the requester changes it after the cancel', async () => {
    const { vet, helper, requestId } = await acceptedRequest();
    await cancel(vet, requestId);
    await step(call('PUT', '/veterans/me/county', keyed(vet), { county: 'MERCED' }), 200, 'county');

    const mine = await call('GET', '/service-requests?ownership=mine', helper.headers);
    expect(mine.statusCode).toBe(200);
    expect(mine.json().service_requests).toEqual([
      expect.objectContaining({ service_request_id: requestId, county: null }),
    ]);
    expect(mine.body).not.toContain('MERCED');
    expect(mine.body).not.toContain('SANTA_CLARA');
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
        payload: { case_id: caseId, accepted_by_user_id: helper.userId },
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
  it('refuses a helper command that waited on the row lock of an uncommitted cancel', async () => {
    const { tenantId, vet, helper, requestId } = await acceptedRequest();
    const cancelTx = await appPool(app).connect();
    let committed = false;
    try {
      await cancelTx.query('BEGIN');
      await executeServiceRequestCommandInTx(cancelTx, {
        tenantId,
        serviceRequestId: requestId,
        command: 'CANCEL',
        actorId: vet.userId,
        actorType: 'VETERAN',
        reason: 'no longer needed',
      });
      const { pid } = (await cancelTx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!;
      // The helper's access checks read the committed ACCEPTED row; the command then queues.
      const start = call(
        'POST',
        `/service-requests/${requestId}/commands/start`,
        keyed(helper),
        {},
      );
      await waitUntilBlockedBy(pid);
      await cancelTx.query('COMMIT');
      committed = true;

      const started = await start;
      expect(started.statusCode).toBe(409);
      expect(started.json()).toMatchObject({ error: { code: 'ILLEGAL_TRANSITION' } });
    } finally {
      if (!committed) await cancelTx.query('ROLLBACK');
      cancelTx.release();
    }
    const status = await appPool(app).query<{ status: string }>(
      `SELECT status FROM service_requests WHERE tenant_id = $1 AND service_request_id = $2`,
      [tenantId, requestId],
    );
    expect(status.rows).toEqual([{ status: 'CANCELLED' }]);
    const after = await call(
      'POST',
      `/service-requests/${requestId}/commands/start`,
      keyed(helper),
      {},
    );
    expect(after.statusCode).toBe(404);
  });

  // The reverse race: IN_PROGRESS → CANCELLED is a legal cancel edge (DISPATCH.md §4), so a
  // cancel queued behind the helper's START runs after it, and the cancel still ends access.
  it("runs a Veteran's cancel that waited on the helper's uncommitted START after it", async () => {
    const { tenantId, vet, helper, requestId } = await acceptedRequest();
    const startTx = await appPool(app).connect();
    let committed = false;
    try {
      await startTx.query('BEGIN');
      await executeServiceRequestCommandInTx(startTx, {
        tenantId,
        serviceRequestId: requestId,
        command: 'START',
        actorId: helper.userId,
        actorType: 'USER',
        requireHolder: true,
      });
      const { pid } = (await startTx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!;
      const cancelled = call('POST', `/service-requests/${requestId}/commands/cancel`, keyed(vet), {
        reason: 'no longer needed',
      });
      await waitUntilBlockedBy(pid);
      await startTx.query('COMMIT');
      committed = true;

      const answered = await cancelled;
      expect(answered.statusCode).toBe(200);
      expect(answered.json()).toMatchObject({ status: 'CANCELLED' });
    } finally {
      if (!committed) await startTx.query('ROLLBACK');
      startTx.release();
    }
    const live = await appPool(app).query(
      `SELECT 1 FROM chat_threads
        WHERE tenant_id = $1 AND service_request_id = $2 AND released_at IS NULL`,
      [tenantId, requestId],
    );
    expect(live.rowCount).toBe(0);
    const detail = await call('GET', `/service-requests/${requestId}`, helper.headers);
    expect(detail.statusCode).toBe(404);
  });

  it("answers 404 to a Veteran's cancel of another tenant's request and changes nothing", async () => {
    const { tenantId, requestId } = await acceptedRequest();
    const outsider = await createPerson(app, {
      tenantId: randomUUID(),
      label: 'vet',
      county: 'SANTA_CLARA',
      verified: true,
      displayName: 'Synthetic Outsider',
    });

    const reply = await call(
      'POST',
      `/service-requests/${requestId}/commands/cancel`,
      keyed(outsider),
      { reason: 'no longer needed' },
    );
    expect(reply.statusCode).toBe(404);
    expect(reply.json().error.code).toBe('NOT_FOUND');
    const status = await appPool(app).query<{ status: string }>(
      `SELECT status FROM service_requests WHERE tenant_id = $1 AND service_request_id = $2`,
      [tenantId, requestId],
    );
    expect(status.rows).toEqual([{ status: 'ACCEPTED' }]);
  });

  it("refuses a helper's chat send whose access was read before cancelQrf committed", async () => {
    const { tenantId, vet, helper, requestId } = await acceptedRequest('PEER_SUPPORT');
    const pool = appPool(app);
    const access = await resolveChatAccess(pool, { tenantId, userId: helper.userId }, requestId);
    await cancelQrf(pool, { tenantId, veteranUserId: vet.userId, correlationId: randomUUID() });

    await expect(
      sendChatMessage(pool, {
        tenantId,
        senderUserId: helper.userId,
        rateLimitSubject: sendSubject(tenantId, helper.userId),
        access,
        body: 'Synthetic late message',
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(ChatClosedError);
  });

  // Two sessions: the cancel's thread close is held uncommitted while the helper's send starts.
  // The send must wait on the thread row, see the committed close, and store and push nothing.
  it("refuses a helper's send that overlaps an uncommitted cancel, storing and pushing nothing", async () => {
    const { tenantId, vet, helper, requestId } = await acceptedRequest();
    const pool = appPool(app);
    await registerConnection(pool, {
      connectionId: 'vet-conn',
      tenantId,
      userId: vet.userId,
      sessionId: vet.sessionId,
    });
    const pushed: string[] = [];
    const recording: ConnectionPushPort = {
      implementation: 'recording',
      connectUrl: () => 'wss://invalid.example',
      send: (connectionId) => {
        pushed.push(connectionId);
        return Promise.resolve('delivered');
      },
    };
    // The helper's access is read while the thread is still live, as the route does.
    const access = await resolveChatAccess(pool, { tenantId, userId: helper.userId }, requestId);

    const cancelTx = await pool.connect();
    let committed = false;
    try {
      await cancelTx.query('BEGIN');
      await executeServiceRequestCommandInTx(cancelTx, {
        tenantId,
        serviceRequestId: requestId,
        command: 'CANCEL',
        actorId: vet.userId,
        actorType: 'VETERAN',
        reason: 'no longer needed',
      });
      const { pid } = (await cancelTx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!;
      // Mirrors the route: store, then push only if the store succeeded.
      const send = sendChatMessage(pool, {
        tenantId,
        senderUserId: helper.userId,
        rateLimitSubject: sendSubject(tenantId, helper.userId),
        access,
        body: 'Synthetic overlapping message',
        idempotencyKey: randomUUID(),
      }).then(async (sent) => {
        await pushToCounterpart(
          { pool, push: recording, log: { warn: () => undefined } },
          tenantId,
          access,
          sent.message,
        );
        return sent;
      });
      const outcome = send.then(
        () => 'sent',
        (error: unknown) => error,
      );
      await waitUntilBlockedBy(pid);
      await cancelTx.query('COMMIT');
      committed = true;

      expect(await outcome).toBeInstanceOf(ChatClosedError);
    } finally {
      if (!committed) await cancelTx.query('ROLLBACK');
      cancelTx.release();
    }
    const stored = await pool.query(
      `SELECT 1 FROM chat_messages WHERE tenant_id = $1 AND chat_thread_id = $2 AND body = $3`,
      [tenantId, access.chatThreadId, 'Synthetic overlapping message'],
    );
    expect(stored.rowCount).toBe(0);
    expect(pushed).toEqual([]);
  });

  it("keeps the helper's other request in the same case readable after one is cancelled", async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    const otherId = await acceptInCase(vet, helper, caseId, 'PEER_SUPPORT');
    await cancel(vet, requestId);

    const cancelled = await call('GET', `/service-requests/${requestId}`, helper.headers);
    const other = await call('GET', `/service-requests/${otherId}`, helper.headers);
    const otherChat = await call(
      'GET',
      `/service-requests/${otherId}/chat/messages`,
      helper.headers,
    );
    expect({
      cancelled: cancelled.statusCode,
      other: other.statusCode,
      otherChat: otherChat.statusCode,
    }).toEqual({ cancelled: 404, other: 200, otherChat: 200 });
    expect(await helperThreadIds(helper)).toEqual([otherId]);
  });

  // The holder's accept replay must not answer 200 for a request the Veteran has cancelled.
  it("answers 404 to the former helper's accept of the cancelled request and changes nothing", async () => {
    const { vet, helper, requestId } = await acceptedRequest();
    await cancel(vet, requestId);

    const again = await call('POST', `/service-requests/${requestId}/accept`, helper.headers);
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe('NOT_FOUND');
    const read = await call('GET', `/service-requests/${requestId}`, vet.headers);
    expect(read.json()).toMatchObject({ status: 'CANCELLED' });
    expect(await helperThreadIds(helper)).toEqual([]);
  });

  // The cancel ends one request's access, not the helper's standing to accept the next one.
  it('lets the helper accept a new request in the same case after a cancel, with a live chat', async () => {
    const { vet, helper, caseId, requestId } = await acceptedRequest();
    await cancel(vet, requestId);
    // acceptInCase checks the accept (200) and the helper's first message (201).
    const nextId = await acceptInCase(vet, helper, caseId, 'PEER_SUPPORT');

    const next = await call('GET', `/service-requests/${nextId}`, helper.headers);
    expect(next.statusCode).toBe(200);
    expect(await helperThreadIds(helper)).toEqual([nextId]);
  });
});
