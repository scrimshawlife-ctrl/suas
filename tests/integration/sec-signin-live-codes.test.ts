/**
 * Sign-in with more than one live code (R19.6, released in SUAS-specs 0.12.0): any live code
 * verifies, a miss counts against every live code and the failed-verify budget, a success spends
 * nothing. Ported from the DA-2 security probe (LOCAL TEST database, fake email and SMS only).
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  CHALLENGE_VERIFY_LIMIT,
  CHALLENGE_VERIFY_WINDOW_SECONDS,
  type RecordingChallengeDelivery,
} from '../../src/auth/index.js';
import { createUser } from '../../src/identity/users.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool } from '../helpers/actors.js';
import { startInOneWindow } from '../helpers/db.js';
import { validEnv } from '../helpers/env.js';

const CHALLENGES = '/api/v0/auth/challenges';
const VERIFY = '/api/v0/auth/challenges/commands/verify';
const WRONG = '000000';

const fresh = (label: string) =>
  syntheticEmail(`${label}-${randomUUID().slice(0, 8)}`).toLowerCase();

function post(app: StartedApp, url: string, payload: Record<string, unknown>) {
  return app.server.inject({ method: 'POST', url, payload });
}

function lastCode(app: StartedApp, email: string): string {
  const code = (app.challengeDelivery as RecordingChallengeDelivery).lastFor(email)?.secret ?? '';
  expect(code).not.toBe('');
  return code;
}

describe('TEST: live codes and the failed-verify budget', () => {
  let app: StartedApp;

  beforeAll(async () => {
    app = await startApp({ env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply' }), listen: false });
  });

  afterAll(async () => {
    await app.close();
  });

  // Each test spends the verify budget in one fixed window, so a boundary cannot refill it.
  beforeEach(() => startInOneWindow(appPool(app), CHALLENGE_VERIFY_WINDOW_SECONDS.value));

  async function enrol(): Promise<string> {
    const email = fresh('fx5');
    await createUser(appPool(app), { tenantId: randomUUID(), email, status: 'ACTIVE' });
    return email;
  }

  async function issueCode(email: string): Promise<string> {
    expect(
      (await post(app, CHALLENGES, { destination: email, method: 'EMAIL_OTP' })).statusCode,
    ).toBe(202);
    return lastCode(app, email);
  }

  const verify = (email: string, code: string) => post(app, VERIFY, { destination: email, code });

  it('an older code still verifies after an anonymous re-issue for the same address', async () => {
    const email = await enrol();
    const code = await issueCode(email);
    expect(
      (await post(app, CHALLENGES, { destination: email, method: 'EMAIL_OTP' })).statusCode,
    ).toBe(202);

    expect((await verify(email, code)).statusCode).toBe(201);
    const rows = await appPool(app).query<{ status: string }>(
      'SELECT status FROM auth_challenges WHERE destination = $1 ORDER BY issued_at',
      [email],
    );
    // The used code is consumed and the newer one revoked by the sign-in.
    expect(rows.rows.map((row) => row.status)).toEqual(['CONSUMED', 'REVOKED']);
  });

  it('a successful verify does not spend the failed-attempt budget', async () => {
    const email = await enrol();
    const first = await issueCode(email);
    for (let attempt = 0; attempt < CHALLENGE_VERIFY_LIMIT.value - 1; attempt += 1) {
      expect((await verify(email, WRONG)).statusCode).toBe(401);
    }
    expect((await verify(email, first)).statusCode).toBe(201);

    const second = await issueCode(email);
    expect((await verify(email, second)).statusCode).toBe(201);
  });

  it('a miss adds one attempt to every live code', async () => {
    const email = await enrol();
    await issueCode(email);
    await issueCode(email);
    expect((await verify(email, WRONG)).statusCode).toBe(401);

    const rows = await appPool(app).query<{ attempts: number; status: string }>(
      'SELECT attempts, status FROM auth_challenges WHERE destination = $1',
      [email],
    );
    expect(rows.rows).toEqual([
      { attempts: 1, status: 'ISSUED' },
      { attempts: 1, status: 'ISSUED' },
    ]);
  });

  it('after five failed verifies a correct code still answers 429 (accepted residual, D-036)', async () => {
    const email = await enrol();
    for (let attempt = 0; attempt < CHALLENGE_VERIFY_LIMIT.value; attempt += 1) {
      expect((await verify(email, WRONG)).statusCode).toBe(401);
    }
    const code = await issueCode(email);
    expect((await verify(email, code)).statusCode).toBe(429);
  });

  it('parallel wrong guesses cannot share the last budget unit', async () => {
    const email = await enrol();
    await issueCode(email);
    for (let attempt = 0; attempt < CHALLENGE_VERIFY_LIMIT.value - 1; attempt += 1) {
      expect((await verify(email, WRONG)).statusCode).toBe(401);
    }

    const guesses = await Promise.all(
      ['111111', '222222', '333333', '444444'].map((code) => verify(email, code)),
    );
    expect(guesses.map((response) => response.statusCode).sort()).toEqual([401, 429, 429, 429]);
    const rows = await appPool(app).query<{ attempts: number }>(
      'SELECT attempts FROM auth_challenges WHERE destination = $1',
      [email],
    );
    expect(rows.rows).toEqual([{ attempts: CHALLENGE_VERIFY_LIMIT.value }]);
  });

  /** Issues `count` codes, clearing the issue budget (3 per window) so more can be live. */
  async function issueLiveCodes(email: string, count: number): Promise<string[]> {
    const codes: string[] = [];
    for (let index = 0; index < count; index += 1) {
      await appPool(app).query(
        `DELETE FROM auth_rate_limits WHERE bucket = 'auth.challenge.issue'`,
      );
      codes.push(await issueCode(email));
    }
    return codes;
  }

  const attemptsOf = async (email: string) =>
    (
      await appPool(app).query<{ attempts: number }>(
        'SELECT attempts FROM auth_challenges WHERE destination = $1 ORDER BY issued_at',
        [email],
      )
    ).rows.map((row) => row.attempts);

  it('a miss over three live codes spends three units, the next compares only two', async () => {
    const email = await enrol();
    await issueLiveCodes(email, 3);
    expect((await verify(email, WRONG)).statusCode).toBe(401);
    expect(await attemptsOf(email)).toEqual([1, 1, 1]);
    // 3 of 5 units spent: the next miss compares the two newest codes and spends 2.
    expect((await verify(email, WRONG)).statusCode).toBe(401);
    expect(await attemptsOf(email)).toEqual([1, 2, 2]);
    expect((await verify(email, WRONG)).statusCode).toBe(429);
    expect(await attemptsOf(email)).toEqual([1, 2, 2]);
  });

  it('with six live codes the newest correct code verifies', async () => {
    const email = await enrol();
    const codes = await issueLiveCodes(email, 6);
    expect((await verify(email, codes[5] ?? '')).statusCode).toBe(201);
  });

  it('with six live codes a miss compares the five newest and spends the whole budget', async () => {
    const email = await enrol();
    const codes = await issueLiveCodes(email, 6);
    expect((await verify(email, WRONG)).statusCode).toBe(401);
    expect(await attemptsOf(email)).toEqual([0, 1, 1, 1, 1, 1]);
    expect((await verify(email, codes[5] ?? '')).statusCode).toBe(429);
  });

  it('the oldest live code verifies when the budget covers it', async () => {
    const email = await enrol();
    const codes = await issueLiveCodes(email, 3);
    expect((await verify(email, codes[0] ?? '')).statusCode).toBe(201);
  });

  it('parallel wrong guesses with no live code are serialized per address', async () => {
    const email = await enrol();
    const guesses = await Promise.all(
      Array.from({ length: CHALLENGE_VERIFY_LIMIT.value + 1 }, () => verify(email, WRONG)),
    );
    const statuses = guesses.map((response) => response.statusCode);
    expect(statuses.filter((status) => status === 401)).toHaveLength(CHALLENGE_VERIFY_LIMIT.value);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
  });

  it('enrolled, suspended and unknown addresses reach 429 after the same number of misses', async () => {
    const misses = async (email: string): Promise<number> => {
      for (let request = 0; request < 2; request += 1) {
        expect(
          (await post(app, CHALLENGES, { destination: email, method: 'EMAIL_OTP' })).statusCode,
        ).toBe(202);
      }
      for (let count = 0; count < 10; count += 1) {
        const status = (await verify(email, WRONG)).statusCode;
        if (status === 429) return count;
        expect(status).toBe(401);
      }
      throw new Error('No 429 after 10 misses.');
    };
    const suspended = fresh('fx5-suspended');
    await createUser(appPool(app), {
      tenantId: randomUUID(),
      email: suspended,
      status: 'SUSPENDED',
    });

    const enrolled = await misses(await enrol());
    expect(await misses(suspended)).toBe(enrolled);
    expect(await misses(fresh('fx5-unknown'))).toBe(enrolled);
    // Two live codes: 2 + 2 + 1 units, so the fourth miss is refused.
    expect(enrolled).toBe(3);
    const delivered = app.challengeDelivery as RecordingChallengeDelivery;
    expect(delivered.lastFor(suspended)).toBeUndefined();
  });
});

describe('STAGING early access: a PHONE_OTP issue', () => {
  const tenantId = randomUUID();
  let app: StartedApp;
  const buckets = [
    'auth.signup.daily',
    'auth.challenge.address.daily',
    'auth.challenge.route',
    'auth.challenge.issue',
    'auth.challenge.verify',
  ];

  beforeAll(async () => {
    // STAGING as infra/lib/backend-stack.ts sets it, with fake email and an SMS sink.
    app = await startApp({
      env: validEnv({
        SUAS_ENV: 'STAGING',
        SUAS_MIGRATIONS_MODE: 'apply',
        SUAS_ID_VERIFICATION_MODE: 'disabled',
        SUAS_SMS_MODE: 'sink',
        SUAS_BROWSER_TENANT_ID: tenantId,
        SUAS_STAGING_FIXTURE_REGISTRY: `${tenantId}:${randomUUID()}`,
        SUAS_EARLY_ACCESS: 'enabled',
      }),
      listen: false,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await appPool(app).query('DELETE FROM auth_rate_limits WHERE bucket = ANY($1)', [buckets]);
  });

  const earlyAccessIssue = (destination: string, method = 'EMAIL_OTP') =>
    post(app, CHALLENGES, { destination, method });

  it('does not void the emailed code', async () => {
    const person = fresh('fx5-demo');
    expect((await earlyAccessIssue(person)).statusCode).toBe(202);
    // Sign-up first, so the address is known; then a second code for sign-in.
    expect(
      (await post(app, VERIFY, { destination: person, code: lastCode(app, person) })).statusCode,
    ).toBe(201);
    await appPool(app).query('DELETE FROM auth_rate_limits WHERE bucket = ANY($1)', [buckets]);
    expect((await earlyAccessIssue(person)).statusCode).toBe(202);
    const emailed = lastCode(app, person);

    expect((await earlyAccessIssue(person, 'PHONE_OTP')).statusCode).toBe(202);
    expect((await post(app, VERIFY, { destination: person, code: emailed })).statusCode).toBe(201);
  });
});
