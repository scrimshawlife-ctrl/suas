/**
 * The migrate Lambda's `publish-check-in-questionnaire` action against a real database.
 * STAGING had no published questionnaire, so every Check-In start answered 422
 * (CHECKINS.md §5). The action publishes the released `qv-001` once, under the
 * synthetic fixture publisher, and refuses outside STAGING.
 */

import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../../src/aws/migrate-lambda.js';
import { loadConfig, type SuasConfig } from '../../src/config/index.js';
import { createUser } from '../../src/identity/index.js';
import { currentPublishedVersion, startCheckIn } from '../../src/signals/check-ins.js';
import { publishStagingCheckInQuestionnaire } from '../../src/staging/check-in-questionnaire.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

const pool = new Pool({ connectionString: testDatabaseUrl(), max: 2 });

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await pool.end();
});

function useEnv(overrides: Record<string, string>): void {
  for (const [key, value] of Object.entries(validEnv(overrides))) {
    if (value !== undefined) vi.stubEnv(key, value);
  }
}

function staging(tenantId: string): void {
  useEnv({
    SUAS_ENV: 'STAGING',
    SUAS_PUBLIC_SIGN_UP: 'disabled',
    SUAS_ID_VERIFICATION_MODE: 'disabled',
    SUAS_STAGING_FIXTURE_REGISTRY: `${tenantId}:${randomUUID()}`,
  });
}

describe('publish-check-in-questionnaire', () => {
  it('publishes the released qv-001 so a Check-In can start, and is a no-op the second time', async () => {
    const tenantId = randomUUID();
    staging(tenantId);

    const first = await handler({ action: 'publish-check-in-questionnaire' });
    expect(first).toMatchObject({
      action: 'publish-check-in-questionnaire',
      environment: 'STAGING',
      questionnaire_version: 'qv-001',
    });
    expect(await currentPublishedVersion(pool)).toMatchObject({
      questionnaireVersion: 'qv-001',
      status: 'PUBLISHED',
    });

    const veteran = await createUser(pool, {
      tenantId,
      email: syntheticEmail(`checkin-${tenantId.slice(0, 8)}`),
      status: 'ACTIVE',
    });
    const checkIn = await startCheckIn(pool, { tenantId, veteranUserId: veteran.userId });
    expect(checkIn.questionnaireVersion).toBe('qv-001');

    const second = await handler({ action: 'publish-check-in-questionnaire' });
    expect(second).toMatchObject({ questionnaire_version: 'qv-001', published_now: false });
    expect(await currentPublishedVersion(pool)).toMatchObject({ questionnaireVersion: 'qv-001' });
  });

  it('refuses in TEST', async () => {
    useEnv({ SUAS_ENV: 'TEST' });
    await expect(handler({ action: 'publish-check-in-questionnaire' })).rejects.toThrow(
      /STAGING only, not TEST/,
    );
  });

  it('refuses a PRODUCTION configuration before touching the database', async () => {
    // A PRODUCTION Lambda never loads this test environment, so call the guard directly.
    useEnv({ SUAS_ENV: 'TEST' });
    const production = { ...loadConfig(process.env), environment: 'PRODUCTION' } as SuasConfig;
    const untouched = { query: vi.fn(), connect: vi.fn() } as unknown as Pool;
    await expect(publishStagingCheckInQuestionnaire(untouched, production)).rejects.toThrow(
      /STAGING only, not PRODUCTION/,
    );
    expect(
      (untouched as unknown as { query: ReturnType<typeof vi.fn> }).query,
    ).not.toHaveBeenCalled();
  });

  it('refuses in STAGING with an empty fixture registry', async () => {
    useEnv({
      SUAS_ENV: 'STAGING',
      SUAS_PUBLIC_SIGN_UP: 'disabled',
      SUAS_ID_VERIFICATION_MODE: 'disabled',
      SUAS_STAGING_FIXTURE_REGISTRY: '',
    });
    await expect(handler({ action: 'publish-check-in-questionnaire' })).rejects.toThrow(
      /FIXTURE_REGISTRY is empty/,
    );
  });

  it('refuses outside STAGING without writing', async () => {
    useEnv({ SUAS_ENV: 'LOCAL' });
    await expect(handler({ action: 'publish-check-in-questionnaire' })).rejects.toThrow(
      /STAGING only/,
    );
  });
});
