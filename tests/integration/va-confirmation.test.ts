/**
 * POST /veterans/me/verification/va/confirm, the self-attestation fallback and the gate
 * they open (suas-specs #72 R9.1; D035_VA_CONFIRMATION_ADAPTER.md §9, §11, §12, §13). The
 * fixture adapter answers by ZIP; the privacy test uses the HTTP adapter with a fake
 * transport. Synthetic people and keys only. Requires PostgreSQL.
 */

import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { createServer } from '../../src/http/server.js';
import { UnauthenticatedError } from '../../src/authz/policy.js';
import { CommandInProgressError } from '../../src/idempotency/run.js';
import { createPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import { fulfillSyntheticDeletion } from '../../src/privacy/index.js';
import {
  beginVaAttempt,
  changeUserDisplayName,
  confirmVeteranStatus,
  FixtureVeteranConfirmation,
  settleVaAttempt,
  softDeleteUser,
  VA_CONFIRMATION_FINGERPRINT_LABEL,
  VA_CONFIRMATION_FIXTURE_ZIPS,
  VA_CONFIRMATION_MAX_CALLS,
  VA_NOTICE_V2,
  VaIdentityAlreadyVerifiedError,
  VaNameMismatchError,
  VeteranConfirmationAttemptLimitError,
  VeteranConfirmationRevokedError,
  VeteranConfirmationUnavailableError,
  type VeteranConfirmationPort,
  type AskVa,
  type FingerprintKeyring,
  type VaAttemptInput,
  type VeteranConfirmationResult,
} from '../../src/identity/index.js';
import {
  assertDisplayNameChangeAllowed,
  type VaProductionLimits,
} from '../../src/identity/va-confirmation-store.js';
import {
  createVaConfirmationHttpAdapter,
  type VaConfirmationLogRecord,
} from '../../src/identity/va-confirmation-http.js';
import { VaConfirmationLambdaRelay } from '../../src/identity/va-confirmation-lambda-relay.js';
import { VA_CONFIRMATION_SANDBOX_BASE_URL } from '../../src/identity/va-confirmation.js';
import { canonicalize, fingerprintRequest } from '../../src/idempotency/fingerprint.js';
import { appPool, createPerson } from '../helpers/actors.js';
import { closeVaOutageCooldown } from '../helpers/db.js';
import {
  TEST_FINGERPRINT_KEY,
  TEST_FINGERPRINT_KEY_ID,
  testDatabaseUrl,
  validEnv,
} from '../helpers/env.js';

let app: StartedApp;
let disabledApp: StartedApp;

const env = (extra: Record<string, string>) =>
  validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl(), ...extra });

beforeAll(async () => {
  app = await startApp({ env: env({ SUAS_VA_CONFIRMATION_MODE: 'fixture' }), listen: false });
  disabledApp = await startApp({ env: env({}), listen: false });
});

// The VA outage cooldown is one shared row (suas #287); each test starts with VA reachable.
beforeEach(() => closeVaOutageCooldown(appPool(app)));

afterAll(async () => {
  await disabledApp.close();
  await app.close();
});

const KEYRING: FingerprintKeyring = {
  current: { id: TEST_FINGERPRINT_KEY_ID, secret: TEST_FINGERPRINT_KEY },
};
const ROTATED_KEY = { id: 'test-k2', secret: Buffer.alloc(32, 7).toString('base64') };

const projectionFields = (zipCode: string) => ({
  firstName: 'Testfirst',
  lastName: 'Testlast',
  birthDate: '1960-02-29',
  streetAddressLine1: '1 Example Way',
  city: 'Exampleton',
  state: 'CA',
  zipCode,
});
const body = (zipCode: string) => ({ ...projectionFields(zipCode), noticeVersion: VA_NOTICE_V2 });

/** A signed-in person in their own tenant (or `tenantId`), named to match `body`. */
async function person(
  started: StartedApp = app,
  options: { tenantId?: string; displayName?: string | null } = {},
) {
  const pool = appPool(started);
  const displayName = options.displayName === undefined ? 'Testfirst T.' : options.displayName;
  const { tenantId, user, headers } = await createPerson(started, {
    label: 'vac',
    tenantId: options.tenantId,
    displayName: displayName ?? undefined,
  });
  const rows = async () =>
    (
      await pool.query<{
        status: string;
        failure_class: string | null;
        notice_version: string | null;
        identity_hash: string | null;
        identity_key_id: string | null;
        request_fingerprint: string | null;
        fingerprint_key_id: string | null;
      }>(
        `SELECT status, failure_class, notice_version, identity_hash, identity_key_id,
                request_fingerprint, fingerprint_key_id
           FROM veteran_verifications
          WHERE tenant_id = $1 AND user_id = $2 AND method = 'VA_VETERAN_STATUS'
          ORDER BY created_at`,
        [tenantId, user.userId],
      )
    ).rows;
  const attempts = async () => (await rows()).length;
  const input = (zip: string, idempotencyKey: string = randomUUID()): VaAttemptInput => ({
    tenantId,
    userId: user.userId,
    projection: { ...projectionFields(zip), country: 'USA' },
    noticeVersion: VA_NOTICE_V2,
    idempotencyKey,
    providerEnvironment: 'NONE',
  });
  return { pool, tenantId, user, headers, rows, attempts, input };
}

function confirm(
  headers: Record<string, string>,
  payload: object,
  key: string = randomUUID(),
  started: StartedApp = app,
) {
  return started.server.inject({
    method: 'POST',
    url: '/api/v0/veterans/me/verification/va/confirm',
    headers: { ...headers, 'idempotency-key': key },
    payload,
  });
}

function selfAttest(
  headers: Record<string, string>,
  started: StartedApp = app,
  payload?: object,
  key: string = randomUUID(),
) {
  return started.server.inject({
    method: 'POST',
    url: '/api/v0/veterans/me/verification/commands/self-attest',
    headers: { ...headers, 'idempotency-key': key },
    ...(payload !== undefined ? { payload } : {}),
  });
}

const errorCode = (response: { json: <T>() => T }) =>
  response.json<{ error: { code: string } }>().error.code;

/**
 * A pool whose transactions stop before the query `at` matches (COMMIT by default), holding the
 * locks taken so far, until `release()`; `parked` resolves when one gets there.
 */
function gateCommit(pool: Pool, at: (text: string) => boolean = (text) => text === 'COMMIT') {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let park = () => {};
  const parked = new Promise<void>((resolve) => (park = resolve));
  const connect = async () => {
    const client = await pool.connect();
    const query = client.query.bind(client) as (text: string, values?: unknown[]) => unknown;
    return Object.assign(Object.create(client) as typeof client, {
      query: async (text: string, values?: unknown[]) => {
        if (at(text)) {
          park();
          await released;
        }
        return query(text, values);
      },
      release: (destroy?: boolean) => client.release(destroy),
    });
  };
  return { pool: { connect } as unknown as Pool, parked, release };
}

/** A pool whose every query starts after a random pause of up to `ms`, to widen race windows. */
function jittered(pool: Pool, ms = 4): Pool {
  const connect = async () => {
    const client = await pool.connect();
    const query = client.query.bind(client) as (text: string, values?: unknown[]) => unknown;
    return Object.assign(Object.create(client) as typeof client, {
      query: async (text: string, values?: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, Math.random() * ms));
        return query(text, values);
      },
      release: (destroy?: boolean) => client.release(destroy),
    });
  };
  const query = (text: string, values?: unknown[]) => pool.query(text, values);
  return { connect, query } as unknown as Pool;
}

const resources = (headers: Record<string, string>, started: StartedApp = app) =>
  started.server.inject({ method: 'GET', url: '/api/v0/resources', headers });
const me = async (headers: Record<string, string>) =>
  (await app.server.inject({ method: 'GET', url: '/api/v0/veterans/me', headers })).json<{
    id_verification: Record<string, unknown>;
  }>().id_verification;

const fixtureAsk: AskVa = (projection) => new FixtureVeteranConfirmation().confirm(projection);

/** A port call the test answers by hand, to look between the two transactions. */
function heldAsk() {
  let answer: (result: VeteranConfirmationResult) => void = () => undefined;
  let asked: () => void = () => undefined;
  const providerAsked = new Promise<void>((resolve) => (asked = resolve));
  const ask: AskVa = () => {
    asked();
    return new Promise((resolve) => (answer = resolve));
  };
  return { ask, providerAsked, answer: (result: VeteranConfirmationResult) => answer(result) };
}

const revoke = (pool: Pool, tenantId: string, userId: string) =>
  pool.query(
    `INSERT INTO veteran_verifications
       (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
        provider_environment, projection_id, settled_at)
     VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'REVOKED', 'SUAS', 'test', 'NONE',
             'VA_CONFIRMATION_V1_REQUIRED_ONLY', now())`,
    [randomUUID(), tenantId, userId],
  );

describe('confirm and the gate', () => {
  it('blocks before any attempt and opens once VERIFIED', async () => {
    const { headers } = await person();
    expect(await me(headers)).toEqual({
      method: 'VA_VETERAN_STATUS',
      status: 'NOT_STARTED',
      not_confirmed_reason: null,
      verified_at: null,
      failure_class: null,
    });
    expect((await resources(headers)).statusCode).toBe(403);

    const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(response.statusCode).toBe(200);
    const result = response.json<{ status: string; verified_at: string }>();
    expect(result).toMatchObject({ status: 'VERIFIED', not_confirmed_reason: null });
    expect(Date.parse(result.verified_at)).not.toBeNaN();
    expect(await me(headers)).toMatchObject({ method: 'VA_VETERAN_STATUS', status: 'VERIFIED' });
    expect((await resources(headers)).statusCode).toBe(200);
  });

  it.each([
    [VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38, 'NOT_CONFIRMED', 'NOT_TITLE_38', null],
    [VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND, 'NOT_CONFIRMED', 'PERSON_NOT_FOUND', null],
    [
      VA_CONFIRMATION_FIXTURE_ZIPS.UNAVAILABLE_ERROR,
      'UNAVAILABLE',
      'ERROR',
      'PROVIDER_UNAVAILABLE',
    ],
    // A VA 400 is correctable and never NOT_CONFIRMED (owner M2).
    [VA_CONFIRMATION_FIXTURE_ZIPS.REQUEST_INVALID, 'UNAVAILABLE', null, 'REQUEST_INVALID'],
    // An unlisted ZIP fails closed.
    ['95112', 'NOT_CONFIRMED', 'PERSON_NOT_FOUND', null],
  ])('ZIP %s settles %s (%s) and keeps the gate closed', async (zip, status, reason, failure) => {
    const { headers } = await person();
    const response = await confirm(headers, body(zip));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status,
      not_confirmed_reason: reason,
      verified_at: null,
      failure_class: failure,
    });
    expect(await me(headers)).toMatchObject({ status, not_confirmed_reason: reason });
    expect((await resources(headers)).statusCode).toBe(403);
  });

  it('keeps earlier results and lets a corrected retry pass', async () => {
    const { headers, attempts } = await person();
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND));
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(await attempts()).toBe(2);
    expect((await resources(headers)).statusCode).toBe(200);
  });

  it('replays the same Idempotency-Key with the same answer and stores a keyed fingerprint', async () => {
    const { headers, attempts, rows, user } = await person();
    const key = randomUUID();
    const first = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38), key);
    const second = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38), key);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(await attempts()).toBe(1);

    const changed = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED), key);
    expect(changed.statusCode).toBe(409);
    expect(errorCode(changed)).toBe('IDEMPOTENCY_CONFLICT');

    // HMAC under SUAS_FINGERPRINT_KEY, so a plain SHA-256 of a guessed projection misses.
    const canonical = {
      ...projectionFields(VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38),
      country: 'USA',
      notice_version: VA_NOTICE_V2,
      actor_id: user.userId,
    };
    const [stored] = await rows();
    expect(stored?.fingerprint_key_id).toBe(TEST_FINGERPRINT_KEY_ID);
    expect(stored?.request_fingerprint).not.toBe(fingerprintRequest(canonical));
    const purposeKey = createHmac('sha256', Buffer.from(TEST_FINGERPRINT_KEY, 'base64'))
      .update(VA_CONFIRMATION_FINGERPRINT_LABEL)
      .digest();
    expect(stored?.request_fingerprint).toBe(
      createHmac('sha256', purposeKey).update(canonicalize(canonical)).digest('hex'),
    );
  });

  it('treats a retried key after an outage as a new attempt, not a replay', async () => {
    const { headers, attempts } = await person();
    const key = randomUUID();
    const down = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.UNAVAILABLE_ERROR), key);
    expect(down.json()).toMatchObject({ status: 'UNAVAILABLE' });
    const retry = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED), key);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'VERIFIED' });
    expect(await attempts()).toBe(2);
  });

  it('refuses the sixth VA-answered attempt in 24 hours with 429', async () => {
    const { headers, attempts } = await person();
    for (let i = 0; i < 5; i += 1) {
      const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND));
      expect(response.statusCode).toBe(200);
    }
    const sixth = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(sixth.statusCode).toBe(429);
    expect(errorCode(sixth)).toBe('VERIFICATION_ATTEMPT_LIMIT');
    expect(sixth.json<{ error: { message: string } }>().error.message).toContain(
      'in the last 24 hours',
    );
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    expect(await attempts()).toBe(5);
    expect((await resources(headers)).statusCode).toBe(403);
  });

  it('never counts outages or refused requests toward the limit (owner M5)', async () => {
    const { headers, attempts } = await person();
    for (let i = 0; i < 4; i += 1) {
      await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.UNAVAILABLE_ERROR));
      await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.REQUEST_INVALID));
    }
    const passes = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(passes.statusCode).toBe(200);
    expect(passes.json()).toMatchObject({ status: 'VERIFIED' });
    expect(await attempts()).toBe(9);
  });

  it('never counts outages or VA 400s toward the 20-call cap (owner, suas #238)', async () => {
    const { pool, tenantId, user, headers, attempts } = await person();
    // Settled UNAVAILABLE rows of every outage class, more than the cap, written directly.
    const classes = ['PROVIDER_UNAVAILABLE', 'TIMEOUT', 'REQUEST_INVALID', 'NETWORK_ERROR'];
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
          failure_class, idempotency_key, settled_at)
       SELECT gen_random_uuid(), $1, $2, 'VA_VETERAN_STATUS', 'UNAVAILABLE', 'VA', 'test',
              ($3::text[])[1 + i % 4], gen_random_uuid()::text, now()
         FROM generate_series(1, $4::int) AS i`,
      [tenantId, user.userId, classes, VA_CONFIRMATION_MAX_CALLS + 5],
    );
    const passes = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(passes.statusCode).toBe(200);
    expect(passes.json()).toMatchObject({ status: 'VERIFIED' });
    expect(await attempts()).toBe(VA_CONFIRMATION_MAX_CALLS + 6);
  });

  it('refuses at 20 counted VA calls in 24 hours with the cap message', async () => {
    const { pool, tenantId, user, headers, attempts } = await person();
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
          not_confirmed_reason, idempotency_key, settled_at)
       SELECT gen_random_uuid(), $1, $2, 'VA_VETERAN_STATUS', 'NOT_CONFIRMED', 'VA', 'test',
              'PERSON_NOT_FOUND', gen_random_uuid()::text, now()
         FROM generate_series(1, $3::int)`,
      [tenantId, user.userId, VA_CONFIRMATION_MAX_CALLS],
    );
    const capped = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(capped.statusCode).toBe(429);
    expect(errorCode(capped)).toBe('VERIFICATION_ATTEMPT_LIMIT');
    expect(capped.json<{ error: { message: string } }>().error.message).toContain(
      `${VA_CONFIRMATION_MAX_CALLS} VA checks`,
    );
    expect(Number(capped.headers['retry-after'])).toBeGreaterThan(0);
    expect(await attempts()).toBe(VA_CONFIRMATION_MAX_CALLS);
    // Self-attestation stays open.
    expect((await selfAttest(headers)).statusCode).toBe(200);
  });

  it('answers an already VERIFIED person without a new attempt', async () => {
    const { headers, attempts } = await person();
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    const again = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'VERIFIED' });
    expect(await attempts()).toBe(1);
  });

  it("does not show one person's result to another", async () => {
    const a = await person();
    const b = await person();
    await confirm(a.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(await me(b.headers)).toMatchObject({ status: 'NOT_STARTED' });
    expect((await resources(b.headers)).statusCode).toBe(403);
  });
});

describe('no database lock across the VA call (R9.1 D8)', () => {
  it('holds no lock while VA answers, and refuses a second attempt in flight', async () => {
    const { pool, tenantId, user, input, rows, headers } = await person();
    const held = heldAsk();
    const inFlight = confirmVeteranStatus(pool, KEYRING, held.ask, input('00001'));
    await held.providerAsked;

    const lockKey = `va-confirmation:${tenantId}:${user.userId}`;
    const client = await pool.connect();
    try {
      const free = await client.query<{ ok: boolean }>(
        `SELECT pg_try_advisory_lock(hashtext($1)) AS ok`,
        [lockKey],
      );
      expect(free.rows[0]?.ok).toBe(true);
      await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [lockKey]);
    } finally {
      client.release();
    }
    expect((await rows()).map((row) => row.status)).toEqual(['PENDING']);

    await expect(
      confirmVeteranStatus(pool, KEYRING, fixtureAsk, input('00001')),
    ).rejects.toBeInstanceOf(CommandInProgressError);

    held.answer({ status: 'VERIFIED' });
    expect((await inFlight).status).toBe('VERIFIED');
    expect(await me(headers)).toMatchObject({ status: 'VERIFIED' });
  });

  it('stamps the result at settle time, so the attempt that settles last is the standing', async () => {
    const { pool, tenantId, user, input, headers } = await person();
    const held = heldAsk();
    const slow = confirmVeteranStatus(pool, KEYRING, held.ask, input('00002'));
    await held.providerAsked;
    await new Promise((resolve) => setTimeout(resolve, 25));
    held.answer({ status: 'NOT_CONFIRMED', notConfirmedReason: 'PERSON_NOT_FOUND' });
    await slow;
    const stamped = await pool.query<{ waited: boolean }>(
      `SELECT settled_at >= created_at + interval '20 milliseconds' AS waited
         FROM veteran_verifications WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, user.userId],
    );
    expect(stamped.rows).toEqual([{ waited: true }]);

    await confirmVeteranStatus(pool, KEYRING, fixtureAsk, input('00005'));
    expect(await me(headers)).toMatchObject({ status: 'UNAVAILABLE' });
  });

  it('settles an attempt left PENDING by a lost process as a timeout', async () => {
    const { pool, tenantId, user, headers, rows } = await person();
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
          created_at)
       VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'PENDING', 'SUAS', 'test',
               now() - interval '10 minutes')`,
      [randomUUID(), tenantId, user.userId],
    );
    const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(response.json()).toMatchObject({ status: 'VERIFIED' });
    expect((await rows()).map((row) => [row.status, row.failure_class])).toEqual([
      ['UNAVAILABLE', 'TIMEOUT'],
      ['VERIFIED', null],
    ]);
  });
});

describe('fingerprint key rotation (R9.1 D5)', () => {
  it('replays under the previous key, and a retry after the old key is gone is a new attempt', async () => {
    const { pool, input, attempts } = await person();
    const key = randomUUID();
    await confirmVeteranStatus(pool, KEYRING, fixtureAsk, input('00003', key));

    const rotating: FingerprintKeyring = { current: ROTATED_KEY, previous: KEYRING.current };
    const replay = await confirmVeteranStatus(pool, rotating, fixtureAsk, input('00003', key));
    expect(replay).toMatchObject({ status: 'NOT_CONFIRMED', notConfirmedReason: 'NOT_TITLE_38' });
    expect(await attempts()).toBe(1);

    // The old key was dropped: the stored fingerprint cannot be checked, so never a 409.
    const rotated: FingerprintKeyring = { current: ROTATED_KEY };
    const fresh = await confirmVeteranStatus(pool, rotated, fixtureAsk, input('00002', key));
    expect(fresh).toMatchObject({
      status: 'NOT_CONFIRMED',
      notConfirmedReason: 'PERSON_NOT_FOUND',
    });
    expect(await attempts()).toBe(2);
  });

  it('finds an identity verified under the previous key', async () => {
    const tenantId = randomUUID();
    const first = await person(app, { tenantId });
    await confirmVeteranStatus(first.pool, KEYRING, fixtureAsk, first.input('00001'));

    const second = await person(app, { tenantId });
    const rotating: FingerprintKeyring = { current: ROTATED_KEY, previous: KEYRING.current };
    await expect(
      confirmVeteranStatus(second.pool, rotating, fixtureAsk, second.input('00001')),
    ).rejects.toBeInstanceOf(VaIdentityAlreadyVerifiedError);
  });
});

describe('identity binding (owner review of #236, must-fix 1)', () => {
  it.each([
    ['another name', 'Someone Else'],
    ['no display name', null],
    ['the first name only', 'Testfirst'],
  ])(
    'refuses a typed name that does not match the account (%s), with no VA call or count',
    async (_case, displayName) => {
      const { headers, attempts } = await person(app, { displayName });
      const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
      expect(response.statusCode).toBe(409);
      expect(errorCode(response)).toBe('VA_NAME_MISMATCH');
      expect(await attempts()).toBe(0);
    },
  );

  it('accepts the full name or the last-name initial, ignoring case, accents and punctuation', async () => {
    for (const displayName of ['Testfirst Testlast', 'testfirst t', 'Tëstfirst T.']) {
      const { headers } = await person(app, { displayName });
      const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
      expect(response.json(), displayName).toMatchObject({ status: 'VERIFIED' });
    }
  });

  it('keeps an identity hash on answers VA gave, never on outages', async () => {
    const { headers, rows } = await person();
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.UNAVAILABLE_ERROR));
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND));
    const [outage, answered] = await rows();
    expect(outage?.identity_hash).toBeNull();
    expect(answered?.identity_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(answered?.identity_key_id).toBe(TEST_FINGERPRINT_KEY_ID);
  });

  it('refuses a second account with the same identity, generically, and counts it', async () => {
    const tenantId = randomUUID();
    const first = await person(app, { tenantId });
    await confirm(first.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));

    const second = await person(app, { tenantId });
    const response = await confirm(second.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: 'VA_IDENTITY_ALREADY_VERIFIED',
        message: "These details can't be used to verify this account.",
      },
    });
    expect((await second.rows()).map((row) => [row.status, row.failure_class])).toEqual([
      ['UNAVAILABLE', 'IDENTITY_CONFLICT'],
    ]);
    expect(await me(second.headers)).toMatchObject({ status: 'NOT_STARTED' });
    expect((await resources(second.headers)).statusCode).toBe(403);

    // Conflicts count, so probing identities stops at the limit.
    for (let i = 0; i < 4; i += 1) {
      await confirm(second.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    }
    const capped = await confirm(second.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(capped.statusCode).toBe(429);
  });

  it('checks the identity only after VA verifies, so a name and birth date alone reveal nothing', async () => {
    const tenantId = randomUUID();
    const first = await person(app, { tenantId });
    await confirm(first.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));

    // Same name and birth date, but details VA does not confirm: an ordinary answer, no 409.
    const second = await person(app, { tenantId });
    for (const zip of [
      VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND,
      VA_CONFIRMATION_FIXTURE_ZIPS.UNAVAILABLE_ERROR,
    ]) {
      const response = await confirm(second.headers, body(zip));
      expect(response.statusCode).toBe(200);
    }
  });

  it('refuses the later of two accounts verifying the same identity at once', async () => {
    const tenantId = randomUUID();
    const slow = await person(app, { tenantId });
    const quick = await person(app, { tenantId });
    const held = heldAsk();
    const inFlight = confirmVeteranStatus(slow.pool, KEYRING, held.ask, slow.input('00001'));
    await held.providerAsked;
    await confirmVeteranStatus(quick.pool, KEYRING, fixtureAsk, quick.input('00001'));

    held.answer({ status: 'VERIFIED' });
    await expect(inFlight).rejects.toBeInstanceOf(VaIdentityAlreadyVerifiedError);
    expect((await slow.rows()).map((row) => row.failure_class)).toEqual(['IDENTITY_CONFLICT']);
    expect((await resources(slow.headers)).statusCode).toBe(403);
  });

  it('lets the identity verify on another account once the first is revoked', async () => {
    const tenantId = randomUUID();
    const first = await person(app, { tenantId });
    await confirm(first.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    await revoke(first.pool, tenantId, first.user.userId);

    const second = await person(app, { tenantId });
    const response = await confirm(second.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(response.json()).toMatchObject({ status: 'VERIFIED' });
  });
});

// Security review of R21.6: open sign-up makes VA production a lookup service, so production
// attempts are bounded per account, per tenant and per identity, and a confirmed name is fixed.
// Over a cap there is no VA call and no attempt row. D-036 rules out per-IP budgets.
describe('VA production limits', () => {
  type Answer = Awaited<ReturnType<VeteranConfirmationPort['confirm']>>;
  const notFound: Answer = { status: 'NOT_CONFIRMED', notConfirmedReason: 'PERSON_NOT_FOUND' };

  /** A server whose port is labelled PRODUCTION, with the given caps and answer. */
  // Production serves only listed accounts (the coordinator's ruling on the R21.6 review). The
  // route reads this list at request time, so each test adds the people it makes.
  const allowlist: Array<{ tenantId: string; userId: string }> = [];
  const listed = async (options: { tenantId?: string; displayName?: string } = {}) => {
    const made = await person(app, options);
    allowlist.push({ tenantId: made.tenantId, userId: made.user.userId });
    return made;
  };
  const fullName = (tenantId?: string) =>
    listed({ displayName: 'Testfirst Testlast', ...(tenantId ? { tenantId } : {}) });

  function productionServer(
    caps: { dailyCap?: number; accountDailyCap?: number } = {},
    answer: Answer = notFound,
    port?: VeteranConfirmationPort,
  ) {
    const lines: string[] = [];
    let vaCalls = 0;
    const server = createServer({
      config: {
        ...app.config,
        logLevel: 'info',
        vaConfirmation: {
          ...app.config.vaConfirmation,
          ...caps,
          productionAllowlist: allowlist,
        },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      veteranConfirmation: port ?? {
        implementation: 'test-production',
        providerEnvironment: 'PRODUCTION',
        confirm: () => {
          vaCalls += 1;
          return Promise.resolve(answer);
        },
      },
      logStream: { write: (line) => void lines.push(line) },
    });
    const send = (headers: Record<string, string>, payload: object = body('00002')) =>
      server.inject({
        method: 'POST',
        url: '/api/v0/veterans/me/verification/va/confirm',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        payload,
      });
    return { server, send, lines, vaCalls: () => vaCalls };
  }

  it('answers 503 with no VA call once the tenant cap is spent, and logs a warning', async () => {
    const { server, send, lines, vaCalls } = productionServer({ dailyCap: 2 });
    const warnings = (msg: string) =>
      lines
        .map((line) => JSON.parse(line) as { level: number; msg: string; tenant_id?: string })
        .filter((line) => line.msg === msg);
    const tenantId = randomUUID();
    const next = async () => send((await fullName(tenantId)).headers);
    expect((await next()).statusCode).toBe(200);
    expect((await next()).statusCode).toBe(200);
    const over = await next();
    expect(over.statusCode).toBe(503);
    expect(errorCode(over)).toBe('ID_VERIFICATION_UNAVAILABLE');
    expect(vaCalls()).toBe(2);
    // 80% of 2 is reached by the second attempt; the cap by the third.
    expect(warnings('va_production_tenant_cap_near')).toEqual([
      expect.objectContaining({ level: 40, tenant_id: tenantId }),
    ]);
    const warned = warnings('va_production_tenant_cap_reached');
    expect(warned).toEqual([expect.objectContaining({ level: 40, tenant_id: tenantId })]);
    expect(JSON.stringify(warned)).not.toMatch(/Testfirst|Testlast|1960-02-29|Example/);
    // The over-cap 503 is the documented answer, so it is logged at info, not as a failure.
    const parsed = lines.map(
      (line) => JSON.parse(line) as { level: number; msg: string; code?: string },
    );
    expect(parsed.filter((line) => line.msg === 'unhandled request failure')).toEqual([]);
    expect(parsed).toContainEqual(
      expect.objectContaining({
        level: 30,
        msg: 'request refused: not available here',
        code: 'ID_VERIFICATION_UNAVAILABLE',
      }),
    );
    // Another tenant has its own budget.
    expect((await send((await fullName()).headers)).statusCode).toBe(200);
    expect(vaCalls()).toBe(3);
    await server.close();
  });

  it('caps one account per day across every status, outages and refused requests included', async () => {
    const refused: Answer = { status: 'UNAVAILABLE', failureClass: 'REQUEST_INVALID' };
    const { server, send, vaCalls } = productionServer({ accountDailyCap: 2 }, refused);
    const { headers, attempts } = await fullName();
    for (let call = 0; call < 2; call += 1) expect((await send(headers)).statusCode).toBe(200);
    const over = await send(headers);
    expect(over.statusCode).toBe(429);
    expect(errorCode(over)).toBe('VERIFICATION_ATTEMPT_LIMIT');
    expect(vaCalls()).toBe(2);
    expect(await attempts()).toBe(2);
    await server.close();
  });

  const requestInvalid: Answer = { status: 'UNAVAILABLE', failureClass: 'REQUEST_INVALID' };
  const verified: Answer = { status: 'VERIFIED' };
  it.each([
    ['NOT_CONFIRMED', notFound],
    ['UNAVAILABLE', requestInvalid],
    ['an identity conflict', verified],
  ])(
    'queries at most two distinct identities per account, ever (%s answers count)',
    async (_label, answer) => {
      const { server, send, vaCalls } = productionServer({ accountDailyCap: 1000 }, answer);
      // For a conflict, two other accounts in the tenant hold the first two identities.
      const tenantId = randomUUID();
      const { headers, attempts } = await fullName(tenantId);
      const born = (birthDate: string) => ({ ...body('00002'), birthDate });
      if (answer.status === 'VERIFIED') {
        for (const date of ['1960-02-29', '1961-03-01']) {
          await send((await fullName(tenantId)).headers, born(date));
        }
      }
      const before = vaCalls();
      await send(headers, born('1960-02-29'));
      await send(headers, born('1961-03-01'));
      const third = await send(headers, born('1962-04-02'));
      expect(third.statusCode).toBe(503);
      expect(errorCode(third)).toBe('ID_VERIFICATION_UNAVAILABLE');
      expect(vaCalls() - before).toBe(2);
      expect(await attempts()).toBe(2);
      await server.close();
    },
  );

  it('keeps the identity budget when the account is deleted and made again with the same email', async () => {
    const { server, send, vaCalls } = productionServer({ accountDailyCap: 1000 });
    const first = await fullName();
    const born = (birthDate: string) => ({ ...body('00002'), birthDate });
    expect((await send(first.headers, born('1960-02-29'))).statusCode).toBe(200);
    expect((await send(first.headers, born('1961-03-01'))).statusCode).toBe(200);
    await softDeleteUser(first.pool, first.tenantId, first.user.userId);
    const again = await fullName(first.tenantId);
    // The same address in another case and with a +tag is the same account email.
    const [local, domain] = String(first.user.email).split('@');
    await again.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
      `${String(local).toUpperCase()}+again@${String(domain)}`,
      again.user.userId,
    ]);
    const third = await send(again.headers, born('1962-04-02'));
    expect(third.statusCode).toBe(503);
    expect(vaCalls()).toBe(2);
    // An identity the old account already queried is still allowed.
    expect((await send(again.headers, born('1960-02-29'))).statusCode).toBe(200);
    await server.close();
  });

  /** Resolves once some transaction is queued on a lock (advisory or row), so the race is run. */
  async function waitForLockWaiter(pool: Pool): Promise<void> {
    for (let tries = 0; tries < 200; tries += 1) {
      const waiting = await pool.query(`SELECT 1 FROM pg_locks WHERE NOT granted LIMIT 1`);
      if ((waiting.rowCount ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('No transaction waited on a lock.');
  }

  const productionInput = (limits: Partial<VaProductionLimits> = {}) => ({
    providerEnvironment: 'PRODUCTION' as const,
    productionLimits: { tenantDailyCap: 200, accountDailyCap: 1000, ...limits },
  });
  const bornOn = (input: VaAttemptInput, birthDate: string): VaAttemptInput => ({
    ...input,
    projection: { ...input.projection, birthDate },
  });

  // Review of #408: an attempt written between another's cap count and its insert. The person
  // lock is the account's, whatever identity is typed, so the second count waits for the write.
  it('counts the account cap after a concurrent write by the same account commits (429)', async () => {
    const { pool, tenantId, user, input, attempts } = await fullName();
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await assertDisplayNameChangeAllowed(writer, tenantId, user.userId, 'Testfirst Testlast');
      await writer.query(
        `INSERT INTO veteran_verifications
           (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
            provider_environment, failure_class, settled_at)
         VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'UNAVAILABLE', 'VA', 'test', 'PRODUCTION',
                 'REQUEST_INVALID', now())`,
        [randomUUID(), tenantId, user.userId],
      );
      const second = beginVaAttempt(
        pool,
        KEYRING,
        bornOn({ ...input('00002'), ...productionInput({ accountDailyCap: 1 }) }, '1961-03-01'),
      );
      second.catch(() => undefined);
      await waitForLockWaiter(pool);
      await writer.query('COMMIT');
      await expect(second).rejects.toBeInstanceOf(VeteranConfirmationAttemptLimitError);
    } finally {
      writer.release();
    }
    expect(await attempts()).toBe(1);
  });

  // Review of #408 (HIGH #1): accounts whose emails share one canonical address share one budget
  // (R21.13 (b)); an identity the group already checked still proceeds (accepted risk, (k)).
  it('shares the identity budget with another live account of the same canonical address', async () => {
    const { server, send } = productionServer();
    const tenantId = randomUUID();
    const first = await fullName(tenantId);
    const second = await fullName(tenantId);
    const local = `first.last.${randomUUID().slice(0, 8)}`;
    const setEmail = (userId: string, email: string) =>
      first.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [email, userId]);
    // Gmail's rules (dots, googlemail) are what is tested; the address itself is never used.
    const [gmail, googlemail] = [
      ['gmail', 'com'],
      ['googlemail', 'com'],
    ].map((d) => d.join('.'));
    await setEmail(first.user.userId, `${local}+a@${String(gmail)}`);
    await setEmail(
      second.user.userId,
      `${local.replaceAll('.', '').toUpperCase()}@${String(googlemail)}`,
    );
    const born = (birthDate: string) => ({ ...body('00002'), birthDate });
    expect((await send(first.headers, born('1960-02-29'))).statusCode).toBe(200);
    expect((await send(first.headers, born('1961-03-01'))).statusCode).toBe(200);
    const third = await send(second.headers, born('1962-04-02'));
    expect(third.statusCode).toBe(503);
    expect(errorCode(third)).toBe('ID_VERIFICATION_UNAVAILABLE');
    expect((await send(second.headers, born('1960-02-29'))).statusCode).toBe(200);
    await server.close();
  });

  // Review of #408 (MEDIUM): an answer labelled with another environment settles the attempt the
  // API already wrote as the environment it asked for, CONFIGURATION_INVALID (R21.13 (d)).
  it('records a mismatched environment label as the environment asked for, never as an answer', async () => {
    const fromSandbox = { status: 'VERIFIED', provider_environment: 'SANDBOX' };
    const relay = new VaConfirmationLambdaRelay('suas-va-verify', {
      providerEnvironment: 'PRODUCTION',
      client: {
        send: () =>
          Promise.resolve({
            $metadata: {},
            Payload: new TextEncoder().encode(JSON.stringify(fromSandbox)),
          }) as never,
      },
    });
    const { server, send } = productionServer({}, notFound, relay);
    const { headers, user, pool } = await fullName();
    expect((await send(headers)).statusCode).toBe(200);
    const rows = await pool.query(
      `SELECT provider_environment, status, failure_class, identity_hash, verified_at
         FROM veteran_verifications WHERE user_id = $1`,
      [user.userId],
    );
    expect(rows.rows).toEqual([
      {
        provider_environment: 'PRODUCTION',
        status: 'UNAVAILABLE',
        failure_class: 'CONFIGURATION_INVALID',
        identity_hash: null,
        verified_at: null,
      },
    ]);
    await server.close();
  });

  // SUAS-specs #138 (R21.15 (b)): the previous key still links old query hashes; new ones use the
  // current key; once the previous key is retired its hashes are no longer seen (accepted).
  it('keeps the identity budget across a key rotation and lets it go when the old key retires', async () => {
    const rotated: FingerprintKeyring = { current: ROTATED_KEY, previous: KEYRING.current };
    const retired: FingerprintKeyring = { current: ROTATED_KEY };
    const tenantId = randomUUID();
    const group = [await fullName(tenantId), await fullName(tenantId), await fullName(tenantId)];
    const [local, domain] = String(group[0]?.user.email).split('@');
    for (const [n, account] of group.entries()) {
      await account.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
        `${String(local)}+${String(n)}@${String(domain)}`,
        account.user.userId,
      ]);
    }
    const [old, rotatedAccount, later] = group as [
      (typeof group)[number],
      (typeof group)[number],
      (typeof group)[number],
    ];
    const check = async (
      account: (typeof group)[number],
      keyring: FingerprintKeyring,
      birthDate: string,
    ) => {
      const input = bornOn({ ...account.input('00002'), ...productionInput() }, birthDate);
      const start = await beginVaAttempt(account.pool, keyring, input);
      if (start.kind === 'started') {
        await settleVaAttempt(account.pool, keyring, input, start.verificationId, notFound);
      }
      const keys = await account.pool.query<{ query_key_id: string }>(
        `SELECT query_key_id FROM veteran_verifications WHERE user_id = $1
          ORDER BY created_at DESC LIMIT 1`,
        [account.user.userId],
      );
      return keys.rows[0]?.query_key_id;
    };

    expect(await check(old, KEYRING, '1960-02-29')).toBe(TEST_FINGERPRINT_KEY_ID);
    expect(await check(rotatedAccount, rotated, '1961-03-01')).toBe(ROTATED_KEY.id);
    // The old account's hash, made under the previous key, still counts: this is a third.
    await expect(check(rotatedAccount, rotated, '1962-04-02')).rejects.toBeInstanceOf(
      VeteranConfirmationUnavailableError,
    );
    // Retiring that key ends matching for its hashes (R21.15 (b)): only one identity is seen now.
    expect(await check(later, retired, '1962-04-02')).toBe(ROTATED_KEY.id);
  });

  // Review of #408: the stored account hash is keyed by tenant too, so one email in two tenants
  // leaves no linkable hash, while accounts of one tenant still share their budget (R21.13 (b)).
  it('keys the account hash by tenant: one email matches only within its tenant', async () => {
    const [home, other] = [randomUUID(), randomUUID()];
    const first = await fullName(home);
    const sameTenant = await fullName(home);
    const otherTenant = await fullName(other);
    const [local, domain] = String(first.user.email).split('@');
    await first.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
      `${String(local)}+again@${String(domain)}`,
      sameTenant.user.userId,
    ]);
    await first.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
      first.user.email,
      otherTenant.user.userId,
    ]);
    const accountHash = async (account: typeof first) => {
      await beginVaAttempt(account.pool, KEYRING, {
        ...account.input('00002'),
        ...productionInput(),
      });
      const stored = await account.pool.query<{ query_account_hash: string }>(
        `SELECT query_account_hash FROM veteran_verifications WHERE user_id = $1`,
        [account.user.userId],
      );
      return stored.rows[0]?.query_account_hash;
    };
    const [mine, shared, elsewhere] = [
      await accountHash(first),
      await accountHash(sameTenant),
      await accountHash(otherTenant),
    ];
    expect(mine).toMatch(/^[0-9a-f]{64}$/);
    expect(shared).toBe(mine);
    expect(elsewhere).not.toBe(mine);
  });

  it('counts the identity budget two accounts share through one email under one lock', async () => {
    const { server, send } = productionServer();
    const tenantId = randomUUID();
    const first = await fullName(tenantId);
    const second = await fullName(tenantId);
    const [local, domain] = String(first.user.email).split('@');
    await second.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
      `${String(local)}+other@${String(domain)}`,
      second.user.userId,
    ]);
    const firstInput = { ...first.input('00002'), ...productionInput() };
    await beginVaAttempt(first.pool, KEYRING, bornOn(firstInput, '1960-02-29')).then((start) =>
      start.kind === 'started'
        ? settleVaAttempt(first.pool, KEYRING, firstInput, start.verificationId, notFound)
        : undefined,
    );

    // The first account's second identity parks at COMMIT, holding the tenant lock.
    const gate = gateCommit(first.pool);
    let refused;
    try {
      const held = beginVaAttempt(gate.pool, KEYRING, {
        ...bornOn(firstInput, '1961-03-01'),
        idempotencyKey: randomUUID(),
      });
      held.catch(() => undefined);
      await gate.parked;
      const other = send(second.headers, { ...body('00002'), birthDate: '1962-04-02' });
      await waitForLockWaiter(first.pool);
      gate.release();
      expect((await held).kind).toBe('started');
      refused = await other;
    } finally {
      gate.release();
    }
    expect(refused.statusCode).toBe(503);
    // The same answer as an account off the allowlist: the shared budget tells the caller nothing.
    const offList = await send((await person(app)).headers);
    expect(refused.json()).toEqual(offList.json());
    expect(await second.attempts()).toBe(0);
    await server.close();
  });

  // Owner review of #411: the paths that share these locks run at once and both settle. A cycle
  // would end one with 40P01 (deadlock_detected), or hang past the time limit.
  describe('lock order', () => {
    const settles = <T>(work: Promise<T>): Promise<T> =>
      Promise.race([
        work,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('No progress: possible lock cycle.')), 10_000),
        ),
      ]);
    const rename = (pool: Pool, tenantId: string, userId: string, displayName: string) =>
      changeUserDisplayName(pool, {
        before: (tx) => assertDisplayNameChangeAllowed(tx, tenantId, userId, displayName),
        tenantId,
        userId,
        displayName,
      });

    // Where each path stops with only part of its locks held, so the other can take the rest.
    const beforeTenantLock = (text: string) => text.includes('hashtext($1), hashtext($2)');
    const beforeAttemptInsert = (text: string) =>
      text.includes('INSERT INTO veteran_verifications');
    const beforeRowUpdateLock = (text: string) => text.includes('FOR UPDATE');

    /**
     * Deadlocks Postgres has detected in this database (40P01 from any backend, even one whose
     * error was caught). A backend reports its count when it exits, so read this after the pool
     * that ran the work has closed; each statement on the app pool reads a fresh stats snapshot.
     */
    const deadlocksRecorded = async () => {
      const stats = await appPool(app).query<{ deadlocks: number }>(
        `SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()`,
      );
      return stats.rows[0]?.deadlocks;
    };
    /** Resolves once every backend of the pool named `applicationName` has exited. */
    async function backendsGone(applicationName: string): Promise<void> {
      for (let tries = 0; tries < 200; tries += 1) {
        const left = await appPool(app).query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 LIMIT 1`,
          [applicationName],
        );
        if ((left.rowCount ?? 0) === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('The stress pool did not close.');
    }

    /** Parks `first` before `at`, starts `second` until it waits on a lock, then frees `first`. */
    async function race<A, B>(
      pool: Pool,
      at: ((text: string) => boolean) | undefined,
      first: (gated: Pool) => Promise<A>,
      second: () => Promise<B>,
    ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
      const gate = gateCommit(pool, at);
      try {
        const held = first(gate.pool);
        held.catch(() => undefined);
        await settles(gate.parked);
        const behind = second();
        behind.catch(() => undefined);
        await waitForLockWaiter(pool);
        gate.release();
        return await settles(Promise.allSettled([held, behind]));
      } finally {
        gate.release();
      }
    }

    it('an attempt and a rename of the same account, in either order', async () => {
      const { pool, tenantId, user, input } = await fullName();
      const attempt = (on: Pool) =>
        beginVaAttempt(on, KEYRING, { ...input('00002'), ...productionInput() });

      // Rename first, stopped holding the person lock: the attempt waits, then re-checks the new
      // name and refuses.
      const [renamed, refused] = await race(
        pool,
        beforeRowUpdateLock,
        (gated) => rename(gated, tenantId, user.userId, 'Otherfirst O.'),
        () => attempt(pool),
      );
      expect(renamed).toMatchObject({ status: 'fulfilled' });
      expect(refused).toMatchObject({ status: 'rejected' });
      expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(VaNameMismatchError);

      // Attempt first, stopped holding the person lock and the row: the rename waits, then finds
      // the name fixed by the attempt (409).
      await rename(pool, tenantId, user.userId, 'Testfirst Testlast');
      const [started, locked] = await race(pool, beforeTenantLock, attempt, () =>
        rename(pool, tenantId, user.userId, 'Otherfirst O.'),
      );
      expect(started).toMatchObject({ status: 'fulfilled', value: { kind: 'started' } });
      expect(locked).toMatchObject({ status: 'rejected', reason: { code: 'DISPLAY_NAME_LOCKED' } });
    });

    it('an attempt and the deletion of the same account, in either order', async () => {
      const deleteAccount = (on: Pool, tenantId: string, userId: string) =>
        withTransaction(on, (tx) =>
          fulfillSyntheticDeletion(tx, { tenantId, userId, actorId: 'lock-order-test' }),
        );

      // Deletion first, holding the row: the attempt takes the person lock, waits on the row, then
      // answers 401 and writes nothing.
      const gone = await fullName();
      const [deleted, refused] = await race(
        gone.pool,
        undefined,
        (gated) => deleteAccount(gated, gone.tenantId, gone.user.userId),
        () => beginVaAttempt(gone.pool, KEYRING, { ...gone.input('00002'), ...productionInput() }),
      );
      expect(deleted).toMatchObject({ status: 'fulfilled', value: { softDeleted: true } });
      expect(refused).toMatchObject({ status: 'rejected' });
      expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(UnauthenticatedError);
      expect(await gone.attempts()).toBe(0);

      // Attempt first, stopped holding the person lock and the row: the deletion waits, then goes
      // ahead.
      const kept = await fullName();
      const [started, later] = await race(
        kept.pool,
        beforeTenantLock,
        (gated) => beginVaAttempt(gated, KEYRING, { ...kept.input('00002'), ...productionInput() }),
        () => deleteAccount(kept.pool, kept.tenantId, kept.user.userId),
      );
      expect(started).toMatchObject({ status: 'fulfilled', value: { kind: 'started' } });
      expect(later).toMatchObject({ status: 'fulfilled', value: { softDeleted: true } });
    });

    it('two accounts in one tenant with different identities', async () => {
      const tenantId = randomUUID();
      const first = await fullName(tenantId);
      const second = await fullName(tenantId);
      // The first stops holding the tenant lock; the second takes its own locks, then waits.
      const [one, two] = await race(
        first.pool,
        beforeAttemptInsert,
        (gated) =>
          beginVaAttempt(gated, KEYRING, { ...first.input('00002'), ...productionInput() }),
        () =>
          beginVaAttempt(
            second.pool,
            KEYRING,
            bornOn({ ...second.input('00002'), ...productionInput() }, '1961-03-01'),
          ),
      );
      expect(one).toMatchObject({ status: 'fulfilled', value: { kind: 'started' } });
      expect(two).toMatchObject({ status: 'fulfilled', value: { kind: 'started' } });
    });

    // Owner review of #411: no fixed interleaving, every lock taker at once on real connections,
    // in two tenants whose accounts share one email each. A rename that took the row before the
    // person lock made this fail with 40P01 when tried.
    it('survives rounds of concurrent attempts and renames in two tenants with no deadlock', async () => {
      const limits = { tenantDailyCap: 8, accountDailyCap: 4 };
      const dates = ['1960-02-29', '1961-03-01', '1962-04-02'];
      const tenant = async () => {
        const tenantId = randomUUID();
        const accounts = [await fullName(tenantId), await fullName(tenantId)];
        accounts.push(await fullName(tenantId));
        const [local, domain] = String(accounts[0]?.user.email).split('@');
        for (const [n, account] of accounts.entries()) {
          await account.pool.query(`UPDATE users SET email = $1 WHERE user_id = $2`, [
            `${String(local)}+${String(n)}@${String(domain)}`,
            account.user.userId,
          ]);
        }
        return { tenantId, accounts };
      };
      const tenants = [await tenant(), await tenant()];
      const everyone = tenants.flatMap((t) => t.accounts);
      // Enough connections for every task of a round to hold its locks at once, under a name that
      // shows when they have all exited and reported their deadlock counts.
      const applicationName = `lock-order-${randomUUID().slice(0, 8)}`;
      const url = new URL(String(app.config.database.url));
      url.searchParams.set('application_name', applicationName);
      const wide = createPool({
        ...app.config,
        database: { ...app.config.database, url: url.toString(), poolMax: 24 },
      });
      onTestFinished(() => (wide.ending ? undefined : wide.end()));
      const deadlocksBefore = await deadlocksRecorded();
      const pool = jittered(wide, 8);
      const check = (account: (typeof everyone)[number], birthDate: string) =>
        confirmVeteranStatus(pool, KEYRING, () => Promise.resolve(requestInvalid), {
          ...bornOn({ ...account.input('00002'), ...productionInput(limits) }, birthDate),
        });
      // One attempt each first, so every rename to another name is refused (409), not raced.
      for (const account of everyone) await check(account, dates[0] ?? '');

      const refusals = new Map<string, number>();
      for (let round = 0; round < 12; round += 1) {
        const work = everyone.flatMap((account, i) => [
          () => check(account, dates[(round + i) % dates.length] ?? ''),
          () => rename(pool, account.tenantId, account.user.userId, 'Testfirst Testlast'),
          () => rename(pool, account.tenantId, account.user.userId, 'Otherfirst O.'),
        ]);
        work.sort(() => Math.random() - 0.5);
        const settled = await settles(Promise.allSettled(work.map((run) => run())));
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') continue;
          const code = String((outcome.reason as { code?: unknown }).code);
          refusals.set(code, (refusals.get(code) ?? 0) + 1);
        }
      }
      // A cycle would show up here as 40P01 (deadlock_detected); only the rules' refusals remain.
      const allowed = [
        'DISPLAY_NAME_LOCKED',
        'ID_VERIFICATION_UNAVAILABLE',
        'VERIFICATION_ATTEMPT_LIMIT',
      ];
      expect([...refusals.keys()].filter((code) => !allowed.includes(code))).toEqual([]);
      expect(refusals.get('DISPLAY_NAME_LOCKED')).toBe(12 * everyone.length);
      // The server's own count agrees: no deadlock was detected, caught or not.
      await wide.end();
      await backendsGone(applicationName);
      expect(await deadlocksRecorded()).toBe(deadlocksBefore);

      for (const { tenantId, accounts } of tenants) {
        const counts = await appPool(app).query<{
          rows: number;
          identities: number;
          pending: number;
          most: number;
        }>(
          `SELECT count(*)::int AS rows, count(DISTINCT query_identity_hash)::int AS identities,
                  count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
                  (SELECT max(n) FROM (SELECT count(*)::int AS n FROM veteran_verifications
                                        WHERE tenant_id = $1 GROUP BY user_id) per)::int AS most
             FROM veteran_verifications
            WHERE tenant_id = $1 AND provider_environment = 'PRODUCTION'`,
          [tenantId],
        );
        // Each tenant fills its own cap exactly; the shared email never passes 2 identities.
        expect(counts.rows[0]).toMatchObject({ rows: 8, identities: 2, pending: 0 });
        expect(counts.rows[0]?.most).toBeLessThanOrEqual(4);
        const names = await appPool(app).query<{ display_name: string }>(
          `SELECT display_name FROM users WHERE tenant_id = $1`,
          [tenantId],
        );
        expect(names.rows.map((row) => row.display_name)).toEqual(
          accounts.map(() => 'Testfirst Testlast'),
        );
      }
    }, 120_000);
  });

  it('answers an account off the allowlist 503, with no VA call and no attempt', async () => {
    const { server, send, vaCalls } = productionServer();
    const outsider = await person(app);
    const refused = await send(outsider.headers);
    expect(refused.statusCode).toBe(503);
    expect(errorCode(refused)).toBe('ID_VERIFICATION_UNAVAILABLE');
    expect(vaCalls()).toBe(0);
    expect(await outsider.attempts()).toBe(0);
    // The "First L." display name still matches for a listed account.
    const initial = await listed({ displayName: 'Testfirst T.' });
    expect((await send(initial.headers)).statusCode).toBe(200);
    await server.close();
  });

  // The name check runs again under the person lock that also guards a rename.
  it('re-checks the display name under the person lock before writing the attempt', async () => {
    const { pool, user, input } = await fullName();
    await pool.query(`UPDATE users SET display_name = 'Otherfirst Otherlast' WHERE user_id = $1`, [
      user.userId,
    ]);
    await expect(
      beginVaAttempt(pool, KEYRING, {
        ...input('00002'),
        providerEnvironment: 'PRODUCTION',
        productionLimits: { tenantDailyCap: 200, accountDailyCap: 5 },
      }),
    ).rejects.toBeInstanceOf(VaNameMismatchError);
    expect(
      (await pool.query(`SELECT 1 FROM veteran_verifications WHERE user_id = $1`, [user.userId]))
        .rowCount,
    ).toBe(0);
  });

  it('locks the display name once the account has a production attempt', async () => {
    const { server, send } = productionServer();
    const rename = async (headers: Record<string, string>, name: string) =>
      server.inject({
        method: 'PUT',
        url: '/api/v0/veterans/me/profile',
        headers,
        payload: { display_name: name },
      });
    const fixtureOnly = await person(app);
    await confirm(fixtureOnly.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND));
    expect((await rename(fixtureOnly.headers, 'Otherfirst O.')).statusCode).toBe(200);

    const { headers } = await listed();
    expect((await rename(headers, 'Testfirst Testlast')).statusCode).toBe(200);
    expect((await send(headers)).statusCode).toBe(200);
    const locked = await rename(headers, 'Otherfirst O.');
    expect(locked.statusCode).toBe(409);
    expect(errorCode(locked)).toBe('DISPLAY_NAME_LOCKED');
    expect((await rename(headers, 'Testfirst Testlast')).statusCode).toBe(200);
    await server.close();
  });
});

// Account-deletion review: an attempt that waited behind a delete's row lock must not be written
// under the deleted account; it answers like a revoked session.
describe('a deleted account', () => {
  it('writes no attempt and answers UNAUTHENTICATED', async () => {
    const { pool, tenantId, user, input, attempts } = await person();
    await softDeleteUser(pool, tenantId, user.userId);
    await expect(beginVaAttempt(pool, KEYRING, input('00001'))).rejects.toBeInstanceOf(
      UnauthenticatedError,
    );
    expect(await attempts()).toBe(0);
  });
});

describe('pre-call notice (owner M6, R9.1 D6)', () => {
  it('needs the current notice version and stores it on the attempt', async () => {
    const { headers, rows } = await person();
    const { noticeVersion: _omitted, ...withoutNotice } = body(
      VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED,
    );
    // R21.6: v2 drops the test-service sentence; VA_CONFIRMATION_FLOW §4.1 refuses any other version.
    for (const payload of [
      withoutNotice,
      { ...withoutNotice, noticeVersion: 'va-notice-v0' },
      { ...withoutNotice, noticeVersion: 'va-notice-v1' },
    ]) {
      const response = await confirm(headers, payload);
      expect(response.statusCode).toBe(400);
      expect(errorCode(response)).toBe('VA_NOTICE_VERSION_REQUIRED');
    }
    expect(await rows()).toEqual([]);

    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect((await rows()).map((row) => row.notice_version)).toEqual(['va-notice-v2']);
  });
});

// R21.6 acceptance: with VA confirmation disabled, self-attestation still opens the request gate.
describe('with VA confirmation disabled', () => {
  it('lets a Veteran self-attest and then open a request', async () => {
    const { headers } = await person(disabledApp);
    const keyed = () => ({ ...headers, 'idempotency-key': randomUUID() });
    const inject = (method: 'POST' | 'PUT', url: string, payload?: object) =>
      disabledApp.server.inject({ method, url, headers: keyed(), ...(payload ? { payload } : {}) });

    const va = await inject('POST', '/api/v0/veterans/me/verification/va/confirm', body('00001'));
    expect(va.statusCode).toBe(503);
    expect(errorCode(va)).toBe('ID_VERIFICATION_UNAVAILABLE');
    const attested = await inject('POST', '/api/v0/veterans/me/verification/commands/self-attest');
    expect(attested.json()).toMatchObject({ method: 'SELF_ATTESTATION', status: 'VERIFIED' });
    await inject('PUT', '/api/v0/veterans/me/county', { county: 'SANTA_CRUZ' });
    const opened = await inject('POST', '/api/v0/cases');
    expect(opened.statusCode).toBe(201);
    const created = await inject(
      'POST',
      `/api/v0/cases/${opened.json<{ case_id: string }>().case_id}/service-requests`,
      { category: 'FOOD', details: { meeting_place: 'Main Street library' } },
    );
    expect(created.statusCode).toBe(201);
  });
});

describe('self-attestation (D-016 fallback, R9.1 D1)', () => {
  it('opens the gate with no VA call, even when VA confirmation is disabled', async () => {
    for (const started of [app, disabledApp]) {
      const { headers } = await person(started);
      const response = await selfAttest(headers, started);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ method: 'SELF_ATTESTATION', status: 'VERIFIED' });
      expect((await resources(headers, started)).statusCode).toBe(200);
    }
  });

  it('is not limited by VA attempts and is not repeated once VERIFIED', async () => {
    const { headers, pool, tenantId, user } = await person();
    for (let i = 0; i < 5; i += 1) {
      await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.PERSON_NOT_FOUND));
    }
    expect((await selfAttest(headers)).statusCode).toBe(200);
    expect((await selfAttest(headers)).json()).toMatchObject({ method: 'SELF_ATTESTATION' });
    const count = await pool.query(
      `SELECT 1 FROM veteran_verifications
        WHERE tenant_id = $1 AND user_id = $2 AND method = 'SELF_ATTESTATION'`,
      [tenantId, user.userId],
    );
    expect(count.rowCount).toBe(1);
    expect(await me(headers)).toMatchObject({ method: 'SELF_ATTESTATION', status: 'VERIFIED' });
  });

  it('stays open when a later VA attempt is not confirmed', async () => {
    const { headers } = await person();
    await selfAttest(headers);
    const response = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.NOT_TITLE_38));
    expect(response.json()).toMatchObject({ status: 'NOT_CONFIRMED' });
    expect((await resources(headers)).statusCode).toBe(200);
  });

  it('is refused, and closes, under a REVOKED standing', async () => {
    const revokedFirst = await person();
    await revoke(revokedFirst.pool, revokedFirst.tenantId, revokedFirst.user.userId);
    const refused = await selfAttest(revokedFirst.headers);
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused)).toBe('VERIFICATION_REVOKED');

    const attestedFirst = await person();
    await selfAttest(attestedFirst.headers);
    await revoke(attestedFirst.pool, attestedFirst.tenantId, attestedFirst.user.userId);
    expect((await resources(attestedFirst.headers)).statusCode).toBe(403);
    expect(await me(attestedFirst.headers)).toMatchObject({ status: 'REVOKED' });
  });

  it('attests only the signed-in person, whose gate opens while another stays closed', async () => {
    const a = await person();
    const b = await person(app, { tenantId: a.tenantId });
    for (const { headers } of [a, b]) {
      const gated = await resources(headers);
      expect(gated.statusCode).toBe(403);
      expect(errorCode(gated)).toBe('VERIFICATION_REQUIRED');
    }

    const key = randomUUID();
    expect((await selfAttest(a.headers, app, undefined, key)).statusCode).toBe(200);
    expect((await resources(a.headers)).statusCode).toBe(200);
    expect(errorCode(await resources(b.headers))).toBe('VERIFICATION_REQUIRED');
    expect(await me(b.headers)).toMatchObject({ status: 'NOT_STARTED' });

    // The key is scoped to its subject: B reusing it attests B, never replays A's result.
    expect((await selfAttest(b.headers, app, undefined, key)).statusCode).toBe(200);
    const attested = await a.pool.query<{ user_id: string }>(
      `SELECT user_id FROM veteran_verifications
        WHERE tenant_id = $1 AND method = 'SELF_ATTESTATION' ORDER BY user_id`,
      [a.tenantId],
    );
    expect(attested.rows.map((row) => row.user_id)).toEqual([a.user.userId, b.user.userId].sort());
  });

  it('replays a reused Idempotency-Key with the same answer and one attestation', async () => {
    const { headers, pool, tenantId, user } = await person();
    const key = randomUUID();
    const first = await selfAttest(headers, app, undefined, key);
    const replay = await selfAttest(headers, app, undefined, key);

    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    const count = await pool.query(
      `SELECT 1 FROM command_idempotency_records WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenantId, key],
    );
    expect(count.rowCount).toBe(1);
    const rows = await pool.query(
      `SELECT 1 FROM veteran_verifications
        WHERE tenant_id = $1 AND user_id = $2 AND method = 'SELF_ATTESTATION'`,
      [tenantId, user.userId],
    );
    expect(rows.rowCount).toBe(1);
  });

  it('needs an Idempotency-Key and takes no fields', async () => {
    const { headers } = await person();
    const noKey = await app.server.inject({
      method: 'POST',
      url: '/api/v0/veterans/me/verification/commands/self-attest',
      headers,
    });
    expect(noKey.statusCode).toBe(400);
    expect((await selfAttest(headers, app, { served: true })).statusCode).toBe(400);
    expect((await selfAttest(headers, app, {})).statusCode).toBe(200);
  });
});

// No lift path exists in code yet; until then nothing reopens the gate.
describe('a REVOKED standing', () => {
  it('is refused with 403 and takes no attempt', async () => {
    const { headers, pool, tenantId, user, attempts } = await person();
    await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    await revoke(pool, tenantId, user.userId);
    expect((await resources(headers)).statusCode).toBe(403);

    const again = await confirm(headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
    expect(again.statusCode).toBe(403);
    expect(errorCode(again)).toBe('VERIFICATION_REVOKED');
    expect(await attempts()).toBe(2);
    expect(await me(headers)).toMatchObject({ status: 'REVOKED' });
  });

  it('refuses an attempt that passed the route check before the revocation', async () => {
    const { pool, tenantId, user, attempts, input } = await person();
    await revoke(pool, tenantId, user.userId);
    // The route's pre-check already ran; the attempt re-reads the standing under its lock.
    await expect(beginVaAttempt(pool, KEYRING, input('00001'))).rejects.toBeInstanceOf(
      VeteranConfirmationRevokedError,
    );
    expect(await attempts()).toBe(1);
  });

  it.each([
    ['revoked', 'revoke'],
    ['deleted', 'delete'],
  ] as const)(
    'settles without holding the identity when the person is %s during the VA call',
    async (_case, action) => {
      const tenantId = randomUUID();
      const first = await person(app, { tenantId });
      const attempt = first.input('00001');
      const start = await beginVaAttempt(first.pool, KEYRING, attempt);
      if (start.kind !== 'started') throw new Error('expected a started attempt');
      if (action === 'revoke') await revoke(first.pool, tenantId, first.user.userId);
      else await softDeleteUser(first.pool, tenantId, first.user.userId);
      await settleVaAttempt(first.pool, KEYRING, attempt, start.verificationId, {
        status: 'VERIFIED',
      });
      const released = await first.pool.query<{ identity_hash: string | null; released: boolean }>(
        `SELECT identity_hash, identity_released_at IS NOT NULL AS released
           FROM veteran_verifications WHERE verification_id = $1`,
        [start.verificationId],
      );
      expect(released.rows).toEqual([{ identity_hash: null, released: true }]);

      const second = await person(app, { tenantId });
      const response = await confirm(second.headers, body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED));
      expect(response.json()).toMatchObject({ status: 'VERIFIED' });
    },
  );

  it('wins over an attempt that settles VERIFIED after it', async () => {
    const { headers, pool, tenantId, user, input } = await person();
    const attempt = input('00001');
    const start = await beginVaAttempt(pool, KEYRING, attempt);
    if (start.kind !== 'started') throw new Error('expected a started attempt');
    await revoke(pool, tenantId, user.userId);
    await settleVaAttempt(pool, KEYRING, attempt, start.verificationId, { status: 'VERIFIED' });

    expect(await me(headers)).toMatchObject({ status: 'REVOKED' });
    expect((await resources(headers)).statusCode).toBe(403);
  });
});

describe('confirm request checks', () => {
  it('needs a session, an Idempotency-Key and a valid projection', async () => {
    const { headers, attempts } = await person();
    const valid = body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED);
    const unauthenticated = await app.server.inject({
      method: 'POST',
      url: '/api/v0/veterans/me/verification/va/confirm',
      payload: valid,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const noKey = await app.server.inject({
      method: 'POST',
      url: '/api/v0/veterans/me/verification/va/confirm',
      headers,
      payload: valid,
    });
    expect(noKey.statusCode).toBe(400);

    for (const payload of [
      { ...valid, ssn: '000-00-0000' },
      { ...valid, country: 'MEX' },
      { ...valid, birthDate: '2999-01-01' },
      { ...valid, birthDate: '1990-02-30' },
      { ...valid, firstName: 'R2D2' },
      { ...valid, zipCode: '' },
    ]) {
      const response = await confirm(headers, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('VALIDATION_FAILED');
    }
    expect((await confirm(headers, { ...valid, country: 'USA' })).statusCode).toBe(200);
    expect(await attempts()).toBe(1);
  });

  it('answers 503 when confirmation is disabled', async () => {
    const { headers } = await person(disabledApp);
    const response = await confirm(
      headers,
      body(VA_CONFIRMATION_FIXTURE_ZIPS.VERIFIED),
      randomUUID(),
      disabledApp,
    );
    expect(response.statusCode).toBe(503);
    expect(errorCode(response)).toBe('ID_VERIFICATION_UNAVAILABLE');
  });
});

describe('projection values are never kept (R9.1 storage rule, D035 §13)', () => {
  it('leaves no sentinel in logs, rows, events or responses', async () => {
    const sentinel = {
      firstName: 'Zqxsentinelfirst',
      lastName: 'Zqxsentinellast',
      birthDate: '1931-07-13',
      streetAddressLine1: '999 Zqxsentinel Street',
      city: 'Zqxsentinelcity',
      state: 'Zqxsentinelstate',
      zipCode: 'ZQX99',
    };
    const lines: string[] = [];
    const adapterLogs: VaConfirmationLogRecord[] = [];
    let sentToVa = '';
    const port = createVaConfirmationHttpAdapter({
      baseUrl: VA_CONFIRMATION_SANDBOX_BASE_URL,
      apiKey: 'synthetic-key-not-real',
      environment: 'SANDBOX',
      logger: (record) => adapterLogs.push(record),
      transport: {
        fetch(_url, init) {
          sentToVa = init.body as string;
          return Promise.resolve(
            new Response(JSON.stringify({ veteran_status: 'confirmed' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        },
      },
    });
    const server = createServer({
      config: { ...app.config, logLevel: 'trace' },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      veteranConfirmation: port,
      logStream: { write: (line) => void lines.push(line) },
    });
    const consoleLines: unknown[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void consoleLines.push(args)),
    );

    try {
      const { headers, pool, tenantId } = await person(app, {
        displayName: `${sentinel.firstName} ${sentinel.lastName}`,
      });
      const post = (payload: object) =>
        server.inject({
          method: 'POST',
          url: '/api/v0/veterans/me/verification/va/confirm',
          headers: { ...headers, 'idempotency-key': randomUUID() },
          payload: { ...payload, noticeVersion: VA_NOTICE_V2 },
        });
      // A refused body (unknown key) and an accepted one both carry the sentinels.
      const refused = await post({ ...sentinel, extra: sentinel.lastName });
      expect(refused.statusCode).toBe(400);
      const accepted = await post(sentinel);
      expect(accepted.statusCode).toBe(200);
      expect(JSON.parse(sentToVa)).toMatchObject({ firstName: sentinel.firstName });

      const dump = async (table: string, where: string) =>
        JSON.stringify(
          (await pool.query(`SELECT * FROM ${table} WHERE ${where}`, [tenantId])).rows,
        );
      const stored = [
        await dump('veteran_verifications', 'tenant_id = $1'),
        await dump('audit_events', 'tenant_id = $1'),
        await dump('domain_events', 'tenant_id = $1'),
        await dump('command_idempotency_records', 'tenant_id = $1'),
      ];
      expect(stored[0]).toContain('VERIFIED');
      expect(stored[1]).toContain('VETERAN_VERIFICATION_SETTLED');

      const everything = [
        ...lines,
        JSON.stringify(consoleLines),
        JSON.stringify(adapterLogs),
        refused.body,
        accepted.body,
        ...stored,
      ].join('\n');
      expect(lines.length).toBeGreaterThan(0);
      for (const value of Object.values(sentinel)) {
        expect(everything).not.toContain(value);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      await server.close();
    }
  });
});
