/**
 * R21.5 (SUAS-specs 0.14.0): the test MFA factor is not acceptable with real users, so
 * early-access STAGING offers no factor (Round 23 S1). Admin routes then stay closed.
 * Synthetic data only. Requires PostgreSQL.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { API_PREFIX } from '../../src/release/pins.js';
import { createPerson } from '../helpers/actors.js';
import { validEnv } from '../helpers/env.js';

let app: StartedApp;

beforeAll(async () => {
  const tenantId = randomUUID();
  // STAGING as infra/lib/backend-stack.ts sets it for early access, with fake email.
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

const post = (headers: Record<string, string>, url: string, payload: object = {}) =>
  app.server.inject({ method: 'POST', url: `${API_PREFIX}${url}`, headers, payload });

describe('MFA on early-access STAGING', () => {
  it('refuses the test factor under early access, and admin routes then answer MFA_REQUIRED', async () => {
    const admin = await createPerson(app, { label: 'ea-admin', admin: true, elevate: false });

    const begun = await post(admin.headers, '/auth/mfa/challenges');
    expect(begun.statusCode).toBe(503);
    expect(begun.json().error.code).toBe('MFA_UNAVAILABLE');

    // The test factor's answer shape still elevates nothing.
    const challengeId = `mfa-test-${randomUUID()}`;
    const verified = await post(admin.headers, '/auth/mfa/challenges/commands/verify', {
      challenge_id: challengeId,
      response: `ok-${challengeId}`,
    });
    expect(verified.statusCode).toBe(503);
    expect(verified.json().error.code).toBe('MFA_UNAVAILABLE');

    const buildInfo = await app.server.inject({
      method: 'GET',
      url: `${API_PREFIX}/admin/build-info`,
      headers: admin.headers,
    });
    expect(buildInfo.statusCode).toBe(403);
    expect(buildInfo.json().error.code).toBe('MFA_REQUIRED');
  });
});
