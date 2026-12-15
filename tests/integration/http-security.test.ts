/**
 * Adversarial HTTP security evidence (requires PostgreSQL).
 *
 * SUAS-specs SECURITY.md §2 / §5; AUTH.md §3; PRIVACY.md; API.md §4 / §6.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  CHALLENGE_ISSUE_LIMIT,
  CHALLENGE_ISSUE_WINDOW_SECONDS,
  createSession,
} from '../../src/auth/index.js';
import { createUser } from '../../src/identity/index.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool } from '../helpers/actors.js';
import { startInOneWindow } from '../helpers/db.js';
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

describe('SECURITY.md §2 — auth challenge abuse controls', () => {
  beforeEach(() => startInOneWindow(appPool(app), CHALLENGE_ISSUE_WINDOW_SECONDS.value));

  it('rate-limits challenge issuance per destination', async () => {
    const pool = appPool(app);
    const tenantId = randomUUID();
    const email = syntheticEmail(`rate-${randomUUID().slice(0, 8)}`);
    await createUser(pool, { tenantId, email, status: 'ACTIVE' });

    let limitedStatus: number | undefined;
    let limitedCode: string | undefined;
    let retryAfter: string | undefined;
    for (let attempt = 0; attempt < CHALLENGE_ISSUE_LIMIT.value + 2; attempt += 1) {
      const response = await app.server.inject({
        method: 'POST',
        url: '/api/v0/auth/challenges',
        payload: { tenant_id: tenantId, destination: email, method: 'EMAIL_OTP' },
      });
      if (response.statusCode === 429) {
        limitedStatus = response.statusCode;
        limitedCode = response.json().error?.code as string;
        retryAfter = response.headers['retry-after'];
        break;
      }
      expect([202, 429]).toContain(response.statusCode);
    }
    expect(limitedStatus).toBe(429);
    expect(limitedCode).toBe('RATE_LIMITED');
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  it('keeps an exhausted pre-keying counter exhausted and leaves no address behind', async () => {
    // Review of #374, 2026-11-25: a legacy plaintext row at the limit still refuses the next ask.
    const pool = appPool(app);
    const email = syntheticEmail(`legacy-${randomUUID().slice(0, 8)}`);
    await pool.query(
      `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
       VALUES ('auth.challenge.issue', $1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), $3)`,
      [email, CHALLENGE_ISSUE_WINDOW_SECONDS.value, CHALLENGE_ISSUE_LIMIT.value],
    );

    const response = await app.server.inject({
      method: 'POST',
      url: '/api/v0/auth/challenges',
      payload: { tenant_id: randomUUID(), destination: email, method: 'EMAIL_OTP' },
    });

    expect(response.statusCode).toBe(429);
    expect(response.json().error?.code).toBe('RATE_LIMITED');
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    const leaked = await pool.query('SELECT 1 FROM auth_rate_limits WHERE subject LIKE $1', [
      `%${email}%`,
    ]);
    expect(leaked.rowCount).toBe(0);
  });
});

describe('SECURITY.md §2 / PRIVACY.md — tenant isolation on self APIs', () => {
  it('does not leak another tenant veteran projection', async () => {
    const pool = appPool(app);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const userA = await createUser(pool, {
      tenantId: tenantA,
      email: syntheticEmail(`a-${randomUUID().slice(0, 8)}`),
      status: 'ACTIVE',
    });
    const userB = await createUser(pool, {
      tenantId: tenantB,
      email: syntheticEmail(`b-${randomUUID().slice(0, 8)}`),
      status: 'ACTIVE',
    });
    const sessionA = await createSession(pool, TEST_SESSION_SECRET, {
      tenantId: tenantA,
      userId: userA.userId,
    });
    const me = await app.server.inject({
      method: 'GET',
      url: '/api/v0/veterans/me',
      headers: { authorization: `Bearer ${sessionA.credential}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user_id).toBe(userA.userId);
    expect(me.json().user_id).not.toBe(userB.userId);
    expect(me.body).not.toContain(userB.email ?? 'missing');
    expect(me.body).not.toContain(userA.email ?? 'missing');
  });
});

describe('ENVIRONMENT.md §6 / §8 — response redaction', () => {
  it('keeps secrets out of health and error bodies', async () => {
    const health = await app.server.inject({ method: 'GET', url: '/api/v0/health' });
    expect(health.statusCode).toBe(200);
    expect(health.body).not.toContain('SESSION_SECRET');
    expect(health.body).not.toContain('suas:suas');
    expect(health.body).not.toContain(TEST_SESSION_SECRET);

    const missing = await app.server.inject({
      method: 'GET',
      url: '/api/v0/resources/not-a-uuid',
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.body).not.toContain(TEST_SESSION_SECRET);
    expect(missing.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  });
});

describe('browser response hardening', () => {
  it('applies fail-closed security and cache headers to the web and API surfaces', async () => {
    const web = await app.server.inject({ method: 'GET', url: '/app' });
    expect(web.statusCode).toBe(200);
    expect(web.headers['content-security-policy']).toContain("script-src 'none'");
    expect(web.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(web.headers['content-security-policy']).toContain("style-src 'sha256-");
    expect(web.headers['content-security-policy']).toContain("font-src 'none'");
    expect(web.headers['content-security-policy']).not.toContain("'unsafe-inline'");
    expect(web.body).not.toContain('fonts.googleapis.com');
    expect(web.body).not.toContain('fonts.gstatic.com');
    expect(web.headers['strict-transport-security']).toContain('max-age=31536000');
    expect(web.headers['x-content-type-options']).toBe('nosniff');
    expect(web.headers['x-frame-options']).toBe('DENY');
    expect(web.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(web.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(web.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(web.headers['origin-agent-cluster']).toBe('?1');
    expect(web.headers['x-permitted-cross-domain-policies']).toBe('none');
    expect(web.headers['referrer-policy']).toBe('no-referrer');
    expect(web.headers['cache-control']).toBe('no-store');

    const api = await app.server.inject({ method: 'GET', url: '/api/v0/health' });
    expect(api.statusCode).toBe(200);
    expect(api.headers['cache-control']).toBe('no-store');
    expect(api.headers['permissions-policy']).toContain('geolocation=()');
  });
});
