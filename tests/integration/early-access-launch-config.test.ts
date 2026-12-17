/**
 * Early-access STAGING with its launch configuration (R21.1, R21.5, R21.6; SUAS-specs 0.14.0):
 * no fixture registry, VA confirmation and the licence reader `disabled`. A self-signed-up
 * account is admitted, VA confirmation and licence review answer 503, and self-attestation works.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { RecordingChallengeDelivery } from '../../src/auth/delivery.js';
import { VA_NOTICE_V2 } from '../../src/identity/index.js';
import { API_PREFIX } from '../../src/release/pins.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool } from '../helpers/actors.js';
import { validEnv } from '../helpers/env.js';

const SIGN_UP_TENANT = randomUUID();
const LICENCE = `${API_PREFIX}/veterans/me/verification/licence`;

let app: StartedApp;
let bearer: { authorization: string };

beforeAll(async () => {
  app = await startApp({
    env: validEnv({
      SUAS_ENV: 'STAGING',
      SUAS_MIGRATIONS_MODE: 'apply',
      SUAS_ID_VERIFICATION_MODE: 'disabled',
      SUAS_EARLY_ACCESS: 'enabled',
      SUAS_BROWSER_TENANT_ID: SIGN_UP_TENANT,
      SUAS_VA_CONFIRMATION_MODE: 'disabled',
      SUAS_LICENCE_READER_MODE: 'disabled',
    }),
    listen: false,
  });
  await appPool(app).query(
    `DELETE FROM auth_rate_limits
      WHERE bucket IN ('auth.signup.daily', 'auth.challenge.address.daily', 'auth.challenge.route')`,
  );

  // Sign up through the API, as a real early-access user would.
  const email = syntheticEmail(`early-${randomUUID().slice(0, 8)}`).toLowerCase();
  const issued = await app.server.inject({
    method: 'POST',
    url: `${API_PREFIX}/auth/challenges`,
    payload: { destination: email, method: 'EMAIL_OTP' },
  });
  expect(issued.statusCode).toBe(202);
  const delivery = app.challengeDelivery;
  if (!(delivery instanceof RecordingChallengeDelivery)) throw new Error('Not recording.');
  const verified = await app.server.inject({
    method: 'POST',
    url: `${API_PREFIX}/auth/challenges/commands/verify`,
    payload: { destination: email, code: delivery.lastFor(email)?.secret ?? '' },
  });
  expect(verified.statusCode).toBe(201);
  bearer = { authorization: `Bearer ${verified.json().session_credential}` };
});

afterAll(async () => {
  await app.close();
});

describe('early-access STAGING launch configuration', () => {
  it('starts with no fixture registry and admits a self-signed-up account', async () => {
    expect(app.config.stagingFixturePrincipals).toEqual([]);
    const me = await app.server.inject({
      method: 'GET',
      url: `${API_PREFIX}/veterans/me`,
      headers: bearer,
    });
    expect(me.statusCode).toBe(200);
  });

  it('answers VA confirmation 503 ID_VERIFICATION_UNAVAILABLE', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: `${API_PREFIX}/veterans/me/verification/va/confirm`,
      headers: { ...bearer, 'idempotency-key': randomUUID() },
      payload: {
        noticeVersion: VA_NOTICE_V2,
        firstName: 'Early',
        lastName: 'Access',
        birthDate: '1960-02-29',
        streetAddressLine1: '1 Example Way',
        city: 'Exampleton',
        state: 'CA',
        zipCode: '00000',
      },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
  });

  it('answers licence review GET, submit and dispute 503 ID_VERIFICATION_UNAVAILABLE', async () => {
    const json = { ...bearer, 'content-type': 'application/json' };
    for (const response of [
      await app.server.inject({ method: 'GET', url: LICENCE, headers: bearer }),
      await app.server.inject({ method: 'POST', url: LICENCE, headers: json, payload: '{}' }),
      await app.server.inject({
        method: 'POST',
        url: `${LICENCE}/${randomUUID()}/commands/dispute`,
        headers: json,
        payload: '{}',
      }),
    ]) {
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('ID_VERIFICATION_UNAVAILABLE');
    }
  });

  // R21.6: with VA confirmation disabled, self-attestation (D-016) still opens the request gate.
  it('lets the account self-attest', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: `${API_PREFIX}/veterans/me/verification/commands/self-attest`,
      headers: { ...bearer, 'idempotency-key': randomUUID() },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ method: 'SELF_ATTESTATION', status: 'VERIFIED' });
  });
});
