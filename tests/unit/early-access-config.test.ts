/**
 * R16.1 (released in SUAS-specs 0.11.0), R21.2 (SUAS-specs 0.14.0): SUAS_EARLY_ACCESS is accepted
 * on STAGING, refused in PRODUCTION, and accepts only "enabled" or "disabled". The retired
 * SUAS_PUBLIC_DEMO names stop startup.
 */

import { describe, expect, it } from 'vitest';
import { startApp } from '../../src/app.js';
import { loadConfig, tryLoadConfig } from '../../src/config/index.js';
import { validEnv } from '../helpers/env.js';

function issuesFor(env: Record<string, string | undefined>): string {
  const result = tryLoadConfig(env);
  expect(result.ok, 'expected configuration to be rejected').toBe(false);
  return result.ok ? '' : result.issues.join('\n');
}

describe('SUAS_EARLY_ACCESS startup validation', () => {
  it('accepts enabled on STAGING and defaults to off', () => {
    expect(
      loadConfig(validEnv({ SUAS_ENV: 'STAGING', SUAS_EARLY_ACCESS: 'enabled' })).earlyAccess,
    ).toBe(true);
    expect(loadConfig(validEnv({ SUAS_ENV: 'STAGING' })).earlyAccess).toBe(false);
  });

  // R21.5 (SUAS-specs 0.14.0): fixtures are retired, so early access no longer needs a registry.
  it('accepts enabled on STAGING with an empty or absent fixture registry', () => {
    for (const registry of [undefined, '']) {
      const config = loadConfig(
        validEnv({
          SUAS_ENV: 'STAGING',
          SUAS_EARLY_ACCESS: 'enabled',
          SUAS_STAGING_FIXTURE_REGISTRY: registry,
        }),
      );
      expect(config.earlyAccess).toBe(true);
      expect(config.stagingFixturePrincipals).toEqual([]);
    }
  });

  it('refuses enabled in PRODUCTION', () => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'PRODUCTION', SUAS_EARLY_ACCESS: 'enabled' }))).toContain(
      'SUAS_EARLY_ACCESS=enabled is refused in PRODUCTION.',
    );
  });

  // Owner review on #363: the caps are settings, positive integers, failing closed.
  it('reads the caps as settings with defaults and refuses an invalid one', () => {
    expect(loadConfig(validEnv({ SUAS_ENV: 'STAGING' })).earlyAccessLimits).toEqual({
      dailySignUpCap: 200,
      addressDailyCap: 5,
      routeLimitPerMinute: 120,
    });
    const set = loadConfig(
      validEnv({
        SUAS_ENV: 'STAGING',
        SUAS_EARLY_ACCESS_DAILY_SIGNUP_CAP: '10',
        SUAS_EARLY_ACCESS_ADDRESS_DAILY_CAP: '2',
        SUAS_EARLY_ACCESS_ROUTE_LIMIT_PER_MINUTE: '30',
      }),
    );
    expect(set.earlyAccessLimits).toEqual({
      dailySignUpCap: 10,
      addressDailyCap: 2,
      routeLimitPerMinute: 30,
    });
    for (const value of ['0', '-1', '2.5', 'many']) {
      expect(
        issuesFor(validEnv({ SUAS_ENV: 'STAGING', SUAS_EARLY_ACCESS_ADDRESS_DAILY_CAP: value })),
      ).toContain('SUAS_EARLY_ACCESS_ADDRESS_DAILY_CAP');
    }
  });

  // R21.2 (SUAS-specs 0.14.0): no alias, so a deployment still on the old names fails closed.
  it.each([
    ['SUAS_PUBLIC_DEMO', 'enabled', 'SUAS_EARLY_ACCESS'],
    ['SUAS_PUBLIC_DEMO', 'disabled', 'SUAS_EARLY_ACCESS'],
    ['SUAS_PUBLIC_DEMO', '', 'SUAS_EARLY_ACCESS'],
    ['SUAS_PUBLIC_DEMO_DAILY_SIGNUP_CAP', '10', 'SUAS_EARLY_ACCESS_DAILY_SIGNUP_CAP'],
    ['SUAS_PUBLIC_DEMO_ADDRESS_DAILY_CAP', '2', 'SUAS_EARLY_ACCESS_ADDRESS_DAILY_CAP'],
    ['SUAS_PUBLIC_DEMO_ROUTE_LIMIT_PER_MINUTE', '30', 'SUAS_EARLY_ACCESS_ROUTE_LIMIT_PER_MINUTE'],
  ])('refuses the old name %s=%s and names %s', (oldName, value, newName) => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'STAGING', [oldName]: value }))).toContain(
      `${oldName} was renamed to ${newName} (R21.2); set ${newName} instead.`,
    );
  });

  // R16.1 (contributor's call, D-065): the refusals hold at app startup, before any database work.
  it('refuses to start the app in PRODUCTION with the flag on or with an old name', async () => {
    const env = validEnv({
      SUAS_ENV: 'PRODUCTION',
      SUAS_SESSION_SECRET: 'a'.repeat(48),
      SUAS_EARLY_ACCESS: 'enabled',
    });
    await expect(startApp({ env, listen: false })).rejects.toThrow(
      'SUAS_EARLY_ACCESS=enabled is refused in PRODUCTION.',
    );
    await expect(
      startApp({ env: validEnv({ SUAS_PUBLIC_DEMO: 'enabled' }), listen: false }),
    ).rejects.toThrow('SUAS_PUBLIC_DEMO was renamed to SUAS_EARLY_ACCESS (R21.2)');
  });

  // R21.6 (SUAS-specs 0.14.0): early-access STAGING runs no VA sandbox and no licence reader.
  it('refuses the VA sandbox, the VA sandbox OAuth and the Scry reader, naming R21.6', () => {
    const early = { SUAS_ENV: 'STAGING', SUAS_EARLY_ACCESS: 'enabled' };
    const sandbox = {
      SUAS_VA_CONFIRMATION_MODE: 'sandbox',
      SUAS_VA_CONFIRMATION_RELAY_FUNCTION: 'suas-va-verify',
      SUAS_AWS_REGION: 'us-west-2',
    };
    const scry = {
      SUAS_LICENCE_READER_MODE: 'scry',
      SUAS_OBJECT_STORAGE_MODE: 'fake',
      SUAS_LICENCE_SYNTHETIC_IIN: '999999',
    };
    expect(issuesFor(validEnv({ ...early, ...sandbox }))).toContain(
      'SUAS_VA_CONFIRMATION_MODE=sandbox is refused with SUAS_EARLY_ACCESS=enabled (R21.6)',
    );
    expect(issuesFor(validEnv({ ...early, ...scry }))).toContain(
      'SUAS_LICENCE_READER_MODE=scry is refused with SUAS_EARLY_ACCESS=enabled (R21.6)',
    );
    expect(issuesFor(validEnv({ ...early, SUAS_VA_SANDBOX_OAUTH_ENABLED: 'true' }))).toContain(
      'SUAS_VA_SANDBOX_OAUTH_ENABLED is refused with SUAS_EARLY_ACCESS=enabled (R21.6)',
    );
    // Synthetic STAGING without early access keeps the sandbox and the reader.
    expect(loadConfig(validEnv({ SUAS_ENV: 'STAGING', ...sandbox })).vaConfirmation.mode).toBe(
      'sandbox',
    );
    expect(loadConfig(validEnv({ SUAS_ENV: 'STAGING', ...scry })).licenceReader.mode).toBe('scry');
  });

  it('refuses a value other than enabled or disabled', () => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'STAGING', SUAS_EARLY_ACCESS: 'true' }))).toContain(
      'SUAS_EARLY_ACCESS must be exactly "enabled" or "disabled" when set.',
    );
  });
});
