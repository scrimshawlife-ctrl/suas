/**
 * R16.1, R16.2 (released in SUAS-specs 0.11.0; owner review on #363), R21.2–R21.3 (SUAS-specs
 * 0.14.0): STAGING early access sign-up. Anyone may sign up, with no acknowledgement, daily caps
 * bound sends without changing the answer (D-056), registered fixture users keep working, and only
 * they reach the licence review, the VA sandbox OAuth and non-production VA confirmation. R21.6:
 * production VA confirmation serves its allowlist instead.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { issueChallenge } from '../../src/auth/challenge.js';
import {
  EARLY_ACCESS_ROUTE_WINDOW_SECONDS,
  SIGN_UP_DAILY_WINDOW_SECONDS,
} from '../../src/auth/constants.js';
import { rateLimitSubject } from '../../src/auth/rate-limit.js';
import { RecordingChallengeDelivery } from '../../src/auth/delivery.js';
import { stagingAccessFromConfig } from '../../src/auth/staging-access.js';
import type { EarlyAccessLimits } from '../../src/config/index.js';
import { LICENCE_BODY_LIMIT_BYTES } from '../../src/http/routes/licence-reviews.js';
import { createServer } from '../../src/http/server.js';
import {
  FixtureVeteranConfirmation,
  VA_NOTICE_V2,
  type VeteranConfirmationPort,
} from '../../src/identity/index.js';
import { FixtureLicenceReader } from '../../src/identity/licence-reader-fixture.js';
import { createSession } from '../../src/auth/index.js';
import { createUser } from '../../src/identity/users.js';
import { API_PREFIX } from '../../src/release/pins.js';
import { InMemoryObjectStorage } from '../../src/storage/memory-object-storage.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool } from '../helpers/actors.js';
import { startInOneWindow } from '../helpers/db.js';
import { TEST_SESSION_SECRET, validEnv } from '../helpers/env.js';

const SIGN_UP_TENANT = randomUUID();
const FIXTURE_USER = randomUUID();
const FIXTURE_EMAIL = syntheticEmail(`demo-fixture-${FIXTURE_USER.slice(0, 8)}`).toLowerCase();

let app: StartedApp;

beforeAll(async () => {
  app = await startApp({
    env: validEnv({
      SUAS_ENV: 'STAGING',
      SUAS_MIGRATIONS_MODE: 'apply',
      SUAS_ID_VERIFICATION_MODE: 'disabled',
      SUAS_EARLY_ACCESS: 'enabled',
      SUAS_BROWSER_TENANT_ID: SIGN_UP_TENANT,
      SUAS_STAGING_FIXTURE_REGISTRY: `${SIGN_UP_TENANT}:${FIXTURE_USER}`,
    }),
    listen: false,
  });
  await createUser(appPool(app), {
    userId: FIXTURE_USER,
    tenantId: SIGN_UP_TENANT,
    email: FIXTURE_EMAIL,
    status: 'ACTIVE',
  });
});

afterAll(async () => {
  await app.close();
});

// The early access counters are shared rows in the TEST database; each test starts from zero.
beforeEach(async () => {
  await appPool(app).query(
    `DELETE FROM auth_rate_limits
      WHERE bucket IN ('auth.signup.daily', 'auth.challenge.address.daily', 'auth.challenge.route')`,
  );
});

function deliveries(): RecordingChallengeDelivery {
  const delivery = app.challengeDelivery;
  if (!(delivery instanceof RecordingChallengeDelivery)) throw new Error('Not recording.');
  return delivery;
}

const newAddress = () => syntheticEmail(`demo-new-${randomUUID().slice(0, 8)}`).toLowerCase();

function issue(destination: string, extra: Record<string, unknown> = {}) {
  return app.server.inject({
    method: 'POST',
    url: `${API_PREFIX}/auth/challenges`,
    payload: { destination, method: 'EMAIL_OTP', ...extra },
  });
}

/** issueChallenge as the route calls it, with the configured limits and `limits` over them. */
function issueWith(
  destination: string,
  limits: Partial<EarlyAccessLimits> = {},
  method: 'EMAIL_OTP' | 'MAGIC_LINK' = 'EMAIL_OTP',
) {
  const access = stagingAccessFromConfig(app.config);
  return issueChallenge(
    {
      pool: appPool(app),
      sessionSecret: TEST_SESSION_SECRET,
      delivery: deliveries(),
      stagingAccess: {
        ...access,
        earlyAccessLimits: { ...app.config.earlyAccessLimits, ...limits },
      },
    },
    { tenantId: SIGN_UP_TENANT, destination, method, allowSignUp: true },
  );
}
const issueCapped = (destination: string) => issueWith(destination, { dailySignUpCap: 1 });

const auditOutcomes = async (destination: string) =>
  (
    await appPool(app).query<{ payload: Record<string, unknown> }>(
      `SELECT a.payload FROM audit_events a
         JOIN auth_challenges c ON a.target_id = c.auth_challenge_id::text
        WHERE c.destination = $1
        ORDER BY a.occurred_at`,
      [destination],
    )
  ).rows.map((row) => row.payload.outcome);

describe('STAGING early access sign-up', () => {
  // The daily caps count in one UTC-day window; each test reaches its cap inside one day.
  beforeEach(() => startInOneWindow(appPool(app), SIGN_UP_DAILY_WINDOW_SECONDS.value));

  it('sends a code to a new address and verifying it creates an ACTIVE user', async () => {
    const email = newAddress();
    const issued = await issue(email);
    expect(issued.statusCode).toBe(202);
    const code = deliveries().lastFor(email)?.secret ?? '';
    expect(code).not.toBe('');

    const verified = await app.server.inject({
      method: 'POST',
      url: `${API_PREFIX}/auth/challenges/commands/verify`,
      payload: { destination: email, code },
    });
    expect(verified.statusCode).toBe(201);
    const user = await appPool(app).query<{ user_id: string; status: string }>(
      'SELECT user_id, status FROM users WHERE tenant_id = $1 AND lower(email) = $2',
      [SIGN_UP_TENANT, email],
    );
    expect(user.rows[0]?.status).toBe('ACTIVE');
    const audit = await appPool(app).query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM audit_events WHERE event_type = 'USER_SELF_SIGNED_UP' AND target_id = $1`,
      [user.rows[0]?.user_id],
    );
    // R21.3 (SUAS-specs 0.14.0): the acknowledgement is no longer recorded.
    expect(audit.rows[0]?.payload).toEqual({ method: 'EMAIL_OTP' });
  });

  // R21.3 (SUAS-specs 0.14.0): demo_acknowledged is deprecated and ignored, never a 400.
  it('answers 202 and sends a code with demo_acknowledged absent, false or true', async () => {
    for (const extra of [{}, { demo_acknowledged: false }, { demo_acknowledged: true }]) {
      const email = newAddress();
      expect((await issue(email, extra)).statusCode).toBe(202);
      expect(deliveries().lastFor(email)).toBeDefined();
    }
    expect((await issue(FIXTURE_EMAIL, { demo_acknowledged: false })).statusCode).toBe(202);
  });

  // Owner review on #363: only an address with no account counts against the shared cap.
  it('counts only new addresses against the daily cap; an existing user still gets a code', async () => {
    expect((await issueCapped(FIXTURE_EMAIL)).issued).toBe(true);
    expect((await issueCapped(newAddress())).issued).toBe(true);
    expect((await issueCapped(newAddress())).issued).toBe(false);
    const before = deliveries().delivered().length;
    expect((await issueCapped(FIXTURE_EMAIL)).issued).toBe(true);
    expect(deliveries().delivered().length).toBe(before + 1);
  });

  // A later 15-minute window for `address`, so only the daily caps apply. Subjects are keyed
  // (AUTH.md §3, released in SUAS-specs 0.11.0), so the row is found by its keyed subject.
  const clearIssueWindow = (address: string) =>
    appPool(app).query(
      `DELETE FROM auth_rate_limits WHERE bucket = 'auth.challenge.issue' AND subject = $1`,
      [rateLimitSubject(TEST_SESSION_SECRET, 'auth.challenge.issue', address).key],
    );

  it('sends no 6th code to a new address in a day and answers the same 202', async () => {
    const email = newAddress();
    for (let sent = 0; sent < 5; sent += 1) {
      await clearIssueWindow(email);
      expect((await issueWith(email)).issued).toBe(true);
    }
    await clearIssueWindow(email);
    const before = deliveries().delivered().length;
    const sixth = await issue(email);
    expect(sixth.statusCode).toBe(202);
    expect(deliveries().delivered().length).toBe(before);
    expect((await auditOutcomes(email)).at(-1)).toBe('ADDRESS_DAILY_CAP_REACHED');
  });

  // R16.2 follow-up and contributor's call 2 (released in SUAS-specs 0.11.0): the per-address cap
  // counts every demo issuance, so a known address is capped too, with the same answer (D-056).
  it('sends no 6th code to a known address in a day and answers it like a new one', async () => {
    const sixthFor = async (address: string) => {
      for (let sent = 0; sent < 5; sent += 1) {
        await clearIssueWindow(address);
        expect((await issueWith(address)).issued).toBe(true);
      }
      await clearIssueWindow(address);
      return issue(address);
    };
    const fresh = await sixthFor(newAddress());
    const before = deliveries().delivered().length;
    const known = await sixthFor(FIXTURE_EMAIL);
    expect(deliveries().delivered().length).toBe(before + 5);
    expect(known.statusCode).toBe(202);
    expect([known.statusCode, known.json()]).toEqual([fresh.statusCode, fresh.json()]);
    expect((await auditOutcomes(FIXTURE_EMAIL)).at(-1)).toBe('ADDRESS_DAILY_CAP_REACHED');
    await clearIssueWindow(FIXTURE_EMAIL);
  });

  // R16.2 (contributor's call, D-065, review 2026-11-24): Gmail ignores dots and treats
  // googlemail.com as gmail.com, so those variants share one per-address budget; other domains
  // keep their dots. Random local parts, and the delivery port is a fake: no mail is sent.
  it('counts Gmail dot and googlemail variants as one address, but not dots elsewhere', async () => {
    const local = `demo${randomUUID().slice(0, 8)}`;
    const dotted = `${local.slice(0, 3)}.${local.slice(3, 6)}.${local.slice(6)}`;
    expect((await issueWith(`${dotted}@gmail.com`, { addressDailyCap: 1 })).issued).toBe(true);
    expect(
      (await issueWith(`${local.toUpperCase()}@googlemail.com`, { addressDailyCap: 1 })).issued,
    ).toBe(false);
    expect((await issueWith(`${dotted}@example.invalid`, { addressDailyCap: 1 })).issued).toBe(
      true,
    );
    expect((await issueWith(`${local}@example.invalid`, { addressDailyCap: 1 })).issued).toBe(true);
  });

  it('counts MAGIC_LINK and +tag variants of one address against one per-address budget', async () => {
    const local = `demo-plus-${randomUUID().slice(0, 8)}`;
    const tagged = (tag: string) => `${local}+${tag}@example.invalid`;
    // MAGIC_LINK to an address with no account sends nothing, but it spends the budget.
    expect((await issueWith(tagged('1'), { addressDailyCap: 2 }, 'MAGIC_LINK')).issued).toBe(false);
    expect((await issueWith(tagged('2'), { addressDailyCap: 2 })).issued).toBe(true);
    expect((await issueWith(`${local}@example.invalid`, { addressDailyCap: 2 })).issued).toBe(
      false,
    );
    expect((await auditOutcomes(`${local}@example.invalid`)).at(-1)).toBe(
      'ADDRESS_DAILY_CAP_REACHED',
    );
    expect(deliveries().lastFor(tagged('2'))).toBeDefined();
  });

  // R16.5 and AUTH.md §3 (released in SUAS-specs 0.11.0): every counter holds a keyed digest.
  it('stores the per-address daily counter, and every other counter, without the address', async () => {
    const email = newAddress();
    expect((await issue(email)).statusCode).toBe(202);
    const daily = await appPool(app).query<{ subject: string }>(
      `SELECT subject FROM auth_rate_limits WHERE bucket = 'auth.challenge.address.daily'`,
    );
    expect(daily.rows.map((row) => row.subject)).toEqual([
      expect.stringMatching(/^hmac1:[0-9a-f]{64}$/),
    ]);
    const plain = await appPool(app).query<{ bucket: string }>(
      `SELECT bucket FROM auth_rate_limits WHERE position($1 IN subject) > 0`,
      [email],
    );
    expect(plain.rows).toEqual([]);
  });

  // R16.2 (contributor's call, D-065): racing requests for one new address share one atomic
  // counter, so no more than the per-address cap is sent at the boundary.
  it('sends at most the per-address cap when requests for one new address race', async () => {
    const server = createServer({
      config: {
        ...app.config,
        earlyAccessLimits: { ...app.config.earlyAccessLimits, addressDailyCap: 1 },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      logger: false,
    });
    const email = newAddress();
    const post = () =>
      server.inject({
        method: 'POST',
        url: `${API_PREFIX}/auth/challenges`,
        payload: { destination: email, method: 'EMAIL_OTP' },
      });
    const responses = await Promise.all([post(), post(), post()]);
    await server.close();
    expect(responses.map((response) => response.statusCode)).toEqual([202, 202, 202]);
    const sent = deliveries()
      .delivered()
      .filter((delivery) => delivery.destination === email);
    expect(sent).toHaveLength(1);
  });

  it('over the daily cap answers a new address the same and sends nothing, but not a known one', async () => {
    expect((await issueCapped(newAddress())).issued).toBe(true);

    const over = newAddress();
    expect((await issueCapped(over)).issued).toBe(false);
    expect(deliveries().lastFor(over)).toBeUndefined();
    const row = await appPool(app).query<{ auth_challenge_id: string; status: string }>(
      'SELECT auth_challenge_id, status FROM auth_challenges WHERE destination = $1',
      [over],
    );
    // A live placeholder whose secret is never sent (R19.6 parity, released in SUAS-specs 0.12.0).
    expect(row.rows.map((r) => r.status)).toEqual(['ISSUED']);
    const audit = await appPool(app).query<{ payload: Record<string, unknown> }>(
      'SELECT payload FROM audit_events WHERE target_id = $1',
      [row.rows[0]?.auth_challenge_id],
    );
    // Exactly these keys: the destination is never recorded.
    expect(audit.rows.map((r) => r.payload)).toEqual([
      { method: 'EMAIL_OTP', outcome: 'SIGN_UP_CAP_REACHED' },
    ]);

    // Over the cap, the same route still answers 202, and a registered fixture user gets a code.
    expect((await issue(newAddress())).statusCode).toBe(202);
    const before = deliveries().delivered().length;
    expect((await issueCapped(FIXTURE_EMAIL)).issued).toBe(true);
    expect(deliveries().delivered().length).toBe(before + 1);
  });
});

describe('STAGING early access auth route guards', () => {
  it('answers 404 to a percent-encoded auth path and sends nothing', async () => {
    const email = newAddress();
    const before = deliveries().delivered().length;
    for (const url of [
      `${API_PREFIX}/auth/%63hallenges`,
      `${API_PREFIX}/%61uth/challenges`,
      '/app/auth/%63hallenges',
      // R16.2 (contributor's call, D-065): reserved and double-encoded escapes too.
      `${API_PREFIX}/auth%2Fchallenges`,
      `${API_PREFIX}/auth/%2563hallenges`,
    ]) {
      const response = await app.server.inject({
        method: 'POST',
        url,
        payload: { destination: email, method: 'EMAIL_OTP' },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NOT_FOUND');
    }
    expect(deliveries().delivered().length).toBe(before);
    const rows = await appPool(app).query('SELECT 1 FROM auth_challenges WHERE destination = $1', [
      email,
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it('leaves an unencoded auth path, and a % only in its query, to the route', async () => {
    for (const url of [`${API_PREFIX}/auth/challenges`, `${API_PREFIX}/auth/challenges?x=%63`]) {
      const response = await app.server.inject({
        method: 'POST',
        url,
        payload: { destination: newAddress(), method: 'EMAIL_OTP' },
      });
      expect(response.statusCode).toBe(202);
    }
  });

  it('answers 429 RATE_LIMITED once the per-minute challenge route limit is spent', async () => {
    const server = createServer({
      config: {
        ...app.config,
        earlyAccessLimits: { ...app.config.earlyAccessLimits, routeLimitPerMinute: 1 },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      logger: false,
    });
    const post = () =>
      server.inject({
        method: 'POST',
        url: `${API_PREFIX}/auth/challenges`,
        payload: { destination: newAddress(), method: 'EMAIL_OTP' },
      });
    await startInOneWindow(appPool(app), EARLY_ACCESS_ROUTE_WINDOW_SECONDS.value);
    expect((await post()).statusCode).toBe(202);
    const over = await post();
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('RATE_LIMITED');
    expect(over.headers['retry-after']).toBeDefined();
    await server.close();
  });
});

// Owner review on #363: the VA sandbox stays fixture-only with early access; self-attestation does not.
describe('STAGING early access VA confirmation', () => {
  // The port's label picks the gate: production uses its allowlist, every other mode the fixtures.
  const labelled = (providerEnvironment: 'SANDBOX' | 'PRODUCTION') => {
    const fixture = new FixtureVeteranConfirmation();
    return {
      implementation: 'test',
      providerEnvironment,
      confirm: fixture.confirm.bind(fixture),
    };
  };
  const confirm = async (
    userId: string,
    options: {
      dropAccess?: boolean;
      port?: VeteranConfirmationPort | null;
      allowlist?: Array<{ tenantId: string; userId: string }>;
    } = {},
  ) => {
    const session = await createSession(appPool(app), TEST_SESSION_SECRET, {
      tenantId: SIGN_UP_TENANT,
      userId,
    });
    const port = options.port === undefined ? new FixtureVeteranConfirmation() : options.port;
    const server = createServer({
      config: {
        ...app.config,
        vaConfirmation: {
          ...app.config.vaConfirmation,
          productionAllowlist: options.allowlist ?? [],
        },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      ...(port === null ? {} : { veteranConfirmation: port }),
      logger: false,
    });
    // Runs after the server's own hook, so the route sees a request without staging access.
    if (options.dropAccess === true) {
      server.addHook('onRequest', (request, _reply, done) => {
        delete request.stagingAccess;
        done();
      });
    }
    // A name that does not match the account: past the gate this is 409, with no VA call.
    const response = await server.inject({
      method: 'POST',
      url: `${API_PREFIX}/veterans/me/verification/va/confirm`,
      headers: { authorization: `Bearer ${session.credential}`, 'idempotency-key': randomUUID() },
      payload: {
        noticeVersion: VA_NOTICE_V2,
        firstName: 'Nomatch',
        lastName: 'Person',
        birthDate: '1960-02-29',
        streetAddressLine1: '1 Example Way',
        city: 'Exampleton',
        state: 'CA',
        zipCode: '00000',
      },
    });
    await server.close();
    return response;
  };
  const newPublicUser = () =>
    createUser(appPool(app), { tenantId: SIGN_UP_TENANT, email: newAddress(), status: 'ACTIVE' });

  // R16.5(a) stays for every mode but production: with VA off or a sandbox port, a public account
  // gets 503 and a registered fixture user passes the gate.
  it('keeps the fixture gate outside production mode', async () => {
    const publicUser = await newPublicUser();
    for (const port of [null, labelled('SANDBOX')]) {
      const refused = await confirm(publicUser.userId, { port });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    }
    const fixture = await confirm(FIXTURE_USER, { port: labelled('SANDBOX') });
    expect(fixture.statusCode).toBe(409);
    expect(fixture.json().error.code).toBe('VA_NAME_MISMATCH');
  });

  // R21.6 and the coordinator's ruling: production replaces the fixture gate with its allowlist.
  it('in production mode, lets an allowlisted account through and answers any other 503', async () => {
    const listed = await newPublicUser();
    const allowlist = [{ tenantId: SIGN_UP_TENANT.toLowerCase(), userId: listed.userId }];
    const allowed = await confirm(listed.userId, { port: labelled('PRODUCTION'), allowlist });
    expect(allowed.statusCode).toBe(409);
    expect(allowed.json().error.code).toBe('VA_NAME_MISMATCH');
    for (const userId of [(await newPublicUser()).userId, FIXTURE_USER]) {
      const refused = await confirm(userId, { port: labelled('PRODUCTION'), allowlist });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    }
  });

  // R16.5 (contributor's call, D-065): a request the server did not mark fails closed.
  it('refuses even a fixture user when the request carries no staging access', async () => {
    const refused = await confirm(FIXTURE_USER, { dropAccess: true });
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.code).toBe('UNAUTHENTICATED');
  });

  // R16.5(a) (D-065): the VA sandbox OAuth routes use the same gate (review of #366, 2026-12-01).
  it('refuses a demo account on the VA sandbox OAuth routes and lets a fixture user in', async () => {
    const server = createServer({
      config: {
        ...app.config,
        vaSandboxOAuth: {
          enabled: true,
          clientId: 'synthetic-client',
          clientSecret: 'synthetic-secret',
          authorizationEndpoint: 'https://va.example.invalid/authorize',
          redirectUri: 'https://suas.example.invalid/auth/va/callback',
          tokenEndpoint: 'https://va.example.invalid/token',
          statusEndpoint: 'https://va.example.invalid/status',
          issuer: 'https://va.example.invalid',
          audience: 'synthetic-audience',
          jwksJson: '[]',
        },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      logger: false,
    });
    const demoUser = await createUser(appPool(app), {
      tenantId: SIGN_UP_TENANT,
      email: newAddress(),
      status: 'ACTIVE',
    });
    const get = async (userId: string, url: string) => {
      const session = await createSession(appPool(app), TEST_SESSION_SECRET, {
        tenantId: SIGN_UP_TENANT,
        userId,
      });
      return server.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${session.credential}` },
      });
    };
    for (const url of ['/auth/va/onboarding', '/auth/va/callback']) {
      const refused = await get(demoUser.userId, url);
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    }
    // Past the gate: the fixture user is sent to the VA, and a bare callback is rejected as such.
    expect((await get(FIXTURE_USER, '/auth/va/onboarding')).statusCode).toBe(302);
    const callback = await get(FIXTURE_USER, '/auth/va/callback');
    expect(callback.statusCode).toBe(400);
    expect(callback.json().error.code).toBe('VA_SANDBOX_CALLBACK_REJECTED');
    await server.close();
  });

  // R16.5(a) (contributor's call, D-065): the gate covers VA confirmation only, not D-016.
  it('lets a demo account self-attest', async () => {
    const demoUser = await createUser(appPool(app), {
      tenantId: SIGN_UP_TENANT,
      email: newAddress(),
      status: 'ACTIVE',
    });
    const session = await createSession(appPool(app), TEST_SESSION_SECRET, {
      tenantId: SIGN_UP_TENANT,
      userId: demoUser.userId,
    });
    const response = await app.server.inject({
      method: 'POST',
      url: `${API_PREFIX}/veterans/me/verification/commands/self-attest`,
      headers: { authorization: `Bearer ${session.credential}`, 'idempotency-key': randomUUID() },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ method: 'SELF_ATTESTATION', status: 'VERIFIED' });
  });
});

// R16.1 (released in SUAS-specs 0.11.0): the licence review is fixture-only like VA confirmation.
describe('STAGING early access licence review', () => {
  const LICENCE = `${API_PREFIX}/veterans/me/verification/licence`;
  let server: ReturnType<typeof createServer>;
  const licenceServer = () =>
    createServer({
      config: app.config,
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      jobQueue: app.jobQueue,
      licenceReader: new FixtureLicenceReader(),
      objectStorage: new InMemoryObjectStorage(),
      logger: false,
    });

  beforeAll(async () => {
    await appPool(app).query(
      `UPDATE licence_reader_breaker SET consecutive_failures = 0, opened_at = NULL`,
    );
    server = licenceServer();
  });

  afterAll(() => server.close());

  const bearer = async (userId: string) => ({
    authorization: `Bearer ${
      (await createSession(appPool(app), TEST_SESSION_SECRET, { tenantId: SIGN_UP_TENANT, userId }))
        .credential
    }`,
  });
  // Malformed JSON: a 503 for it shows the gate answered before the body was parsed.
  const postMalformed = async (userId: string, url: string) =>
    server.inject({
      method: 'POST',
      url,
      headers: { ...(await bearer(userId)), 'content-type': 'application/json' },
      payload: '{not json',
    });

  it('answers a demo account 503 on GET, submit and dispute, before the body is read', async () => {
    const demoUser = await createUser(appPool(app), {
      tenantId: SIGN_UP_TENANT,
      email: newAddress(),
      status: 'ACTIVE',
    });
    const get = await server.inject({
      method: 'GET',
      url: LICENCE,
      headers: await bearer(demoUser.userId),
    });
    for (const response of [
      get,
      await postMalformed(demoUser.userId, LICENCE),
      await postMalformed(demoUser.userId, `${LICENCE}/${randomUUID()}/commands/dispute`),
    ]) {
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    }
  });

  // Review of #369 (2026-11-30): over the 4.5 MB limit a demo account still gets the gate's 503,
  // while a fixture user gets 413, so the gate answers before the body is read.
  it('answers an oversized upload 503 for a demo account and 413 for a fixture user', async () => {
    const demoUser = await createUser(appPool(app), {
      tenantId: SIGN_UP_TENANT,
      email: newAddress(),
      status: 'ACTIVE',
    });
    const oversized = async (userId: string) =>
      server.inject({
        method: 'POST',
        url: LICENCE,
        headers: { ...(await bearer(userId)), 'content-type': 'application/json' },
        payload: 'x'.repeat(LICENCE_BODY_LIMIT_BYTES + 1),
      });
    const demo = await oversized(demoUser.userId);
    expect(demo.statusCode).toBe(503);
    expect(demo.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    expect((await oversized(FIXTURE_USER)).statusCode).toBe(413);
  });

  it('lets a registered fixture user through to the usual answers', async () => {
    const get = await server.inject({
      method: 'GET',
      url: LICENCE,
      headers: await bearer(FIXTURE_USER),
    });
    expect(get.statusCode).toBe(200);
    expect(get.json().offered).toBe(false);
    expect((await postMalformed(FIXTURE_USER, LICENCE)).statusCode).toBe(400);
  });

  // R16.5 (contributor's call, D-065): a request the server did not mark fails closed here too.
  it('refuses even a fixture user when the request carries no staging access', async () => {
    const bare = licenceServer();
    bare.addHook('onRequest', (request, _reply, done) => {
      delete request.stagingAccess;
      done();
    });
    const get = await bare.inject({
      method: 'GET',
      url: LICENCE,
      headers: await bearer(FIXTURE_USER),
    });
    await bare.close();
    expect(get.statusCode).toBe(401);
    expect(get.json().error.code).toBe('UNAUTHENTICATED');
  });
});

// R16.1 (released in SUAS-specs 0.11.0), R21.2 (SUAS-specs 0.14.0): /app sign-in is off while
// STAGING early access is on.
describe('STAGING early access /app sign-in', () => {
  const FORM = 'application/x-www-form-urlencoded';
  const serverWith = (earlyAccess: boolean) =>
    createServer({
      config: {
        ...app.config,
        earlyAccess,
        browserAuth: { mode: 'email_otp', tenantId: SIGN_UP_TENANT },
      },
      buildInfo: () => app.buildInfo,
      pool: appPool(app),
      challengeDelivery: app.challengeDelivery,
      mfa: app.mfa,
      logger: false,
    });
  const post = (server: ReturnType<typeof createServer>, url: string, fields: object) =>
    server.inject({
      method: 'POST',
      url,
      headers: { 'content-type': FORM },
      payload: new URLSearchParams({ role: 'veteran', ...fields }).toString(),
    });
  const challengeRows = async (destination: string) =>
    (
      await appPool(app).query('SELECT 1 FROM auth_challenges WHERE destination = $1', [
        destination,
      ])
    ).rowCount;

  it('answers 503 HTML to challenge and verify and creates no challenge', async () => {
    const server = serverWith(true);
    const email = newAddress();
    const challenge = await post(server, '/app/auth/challenges', { destination: email });
    const verify = await post(server, '/app/auth/verify', { destination: email, code: '000000' });
    for (const response of [challenge, verify]) {
      expect(response.statusCode).toBe(503);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.body).toContain('Sign in on the web app.');
    }
    expect(await challengeRows(email)).toBe(0);
    await server.close();
  });

  it('issues a code to a fixture user as before when early access is off', async () => {
    const server = serverWith(false);
    await appPool(app).query(
      `DELETE FROM auth_rate_limits WHERE bucket = 'auth.challenge.issue' AND subject = $1`,
      [rateLimitSubject(TEST_SESSION_SECRET, 'auth.challenge.issue', FIXTURE_EMAIL).key],
    );
    const before = await challengeRows(FIXTURE_EMAIL);
    const response = await post(server, '/app/auth/challenges', { destination: FIXTURE_EMAIL });
    expect(response.statusCode).toBe(200);
    expect(await challengeRows(FIXTURE_EMAIL)).toBe((before ?? 0) + 1);
    await server.close();
  });
});
