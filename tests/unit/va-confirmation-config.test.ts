/**
 * Config guards for VA Veteran Confirmation (suas-specs #72 R9.1, released in 0.10.0;
 * D035_VA_CONFIRMATION_ADAPTER.md §5, §6, §14 items 2-4, 7, 9-10). Keys are synthetic.
 */

import { describe, expect, it } from 'vitest';
import { describeConfig, loadConfig, tryLoadConfig } from '../../src/config/index.js';
import { createVeteranConfirmationPort } from '../../src/identity/va-confirmation-factory.js';
import {
  VA_CONFIRMATION_PRODUCTION_BASE_URL,
  VA_CONFIRMATION_SANDBOX_BASE_URL,
} from '../../src/identity/va-confirmation.js';
import { startApp } from '../../src/app.js';
import { principalListed } from '../../src/auth/staging-access.js';
import { TEST_FINGERPRINT_KEY, TEST_FINGERPRINT_KEY_ID, validEnv } from '../helpers/env.js';
import { approvedVaProjection } from '../helpers/va-projection.js';

const KEY = 'synthetic-sandbox-key-1111';
const sandbox = (overrides: Record<string, string | undefined> = {}) =>
  validEnv({
    SUAS_ENV: 'LOCAL',
    SUAS_VA_CONFIRMATION_MODE: 'sandbox',
    SUAS_VA_CONFIRMATION_BASE_URL: VA_CONFIRMATION_SANDBOX_BASE_URL,
    SUAS_VA_CONFIRMATION_API_KEY: KEY,
    ...overrides,
  });

// STAGING reaches VA only through the outside-VPC verify function (W9 item 4).
const viaRelay = (overrides: Record<string, string | undefined> = {}) =>
  sandbox({
    SUAS_ENV: 'STAGING',
    SUAS_VA_CONFIRMATION_BASE_URL: undefined,
    SUAS_VA_CONFIRMATION_API_KEY: undefined,
    SUAS_VA_CONFIRMATION_RELAY_FUNCTION: 'suas-va-verify',
    SUAS_AWS_REGION: 'us-west-2',
    ...overrides,
  });

const ALLOWED = '00000000-0000-4000-8000-000000000001:11111111-1111-4111-8111-111111111111';

// R21.6 (SUAS-specs 0.14.0): VA production only on early-access STAGING, through the relay.
const production = (overrides: Record<string, string | undefined> = {}) =>
  validEnv({
    SUAS_ENV: 'STAGING',
    SUAS_EARLY_ACCESS: 'enabled',
    SUAS_VA_CONFIRMATION_MODE: 'production',
    SUAS_VA_CONFIRMATION_BASE_URL: VA_CONFIRMATION_PRODUCTION_BASE_URL,
    SUAS_VA_CONFIRMATION_RELAY_FUNCTION: 'suas-va-verify',
    SUAS_AWS_REGION: 'us-west-2',
    SUAS_VA_PRODUCTION_ALLOWLIST: ALLOWED,
    ...overrides,
  });

function issuesFor(env: Record<string, string | undefined>): string {
  const result = tryLoadConfig(env);
  expect(result.ok, 'expected configuration to be rejected').toBe(false);
  return result.ok ? '' : result.issues.join('\n');
}

describe('VA confirmation config', () => {
  it('fails startup closed when VA confirmation is on without a fingerprint key', async () => {
    const fixture = { SUAS_VA_CONFIRMATION_MODE: 'fixture' };
    const missing = validEnv({ ...fixture, SUAS_FINGERPRINT_KEY: undefined });
    expect(issuesFor(missing)).toContain(
      'SUAS_FINGERPRINT_KEY is required when SUAS_VA_CONFIRMATION_MODE is not disabled',
    );
    await expect(startApp({ env: missing, listen: false })).rejects.toThrow(/SUAS_FINGERPRINT_KEY/);
    expect(issuesFor(validEnv({ ...fixture, SUAS_FINGERPRINT_KEY_ID: undefined }))).toContain(
      'SUAS_FINGERPRINT_KEY_ID is required with its key',
    );
    // Disabled needs no key.
    expect(
      loadConfig(validEnv({ SUAS_FINGERPRINT_KEY: undefined, SUAS_FINGERPRINT_KEY_ID: undefined }))
        .fingerprintKeys,
    ).toBeUndefined();
  });

  it('needs base64 of at least 32 bytes, not the session secret, and never shows a key', () => {
    const fixture = { SUAS_VA_CONFIRMATION_MODE: 'fixture' };
    const short = Buffer.alloc(16, 1).toString('base64');
    expect(issuesFor(validEnv({ ...fixture, SUAS_FINGERPRINT_KEY: short }))).toContain(
      'SUAS_FINGERPRINT_KEY is malformed',
    );
    const reused = Buffer.alloc(32, 2).toString('base64');
    expect(
      issuesFor(
        validEnv({ ...fixture, SUAS_FINGERPRINT_KEY: reused, SUAS_SESSION_SECRET: reused }),
      ),
    ).toContain('SUAS_FINGERPRINT_KEY must differ from SUAS_SESSION_SECRET');
    const described = JSON.stringify(describeConfig(loadConfig(validEnv(fixture))));
    expect(described).not.toContain(TEST_FINGERPRINT_KEY);
    expect(described).toContain(TEST_FINGERPRINT_KEY_ID);
  });

  it('takes a verify-only previous key with its own id during a rotation', () => {
    const previous = Buffer.alloc(32, 3).toString('base64');
    const rotating = validEnv({
      SUAS_FINGERPRINT_KEY_PREVIOUS: previous,
      SUAS_FINGERPRINT_KEY_PREVIOUS_ID: 'old-k0',
    });
    expect(loadConfig(rotating).fingerprintKeys).toEqual({
      current: { id: TEST_FINGERPRINT_KEY_ID, secret: TEST_FINGERPRINT_KEY },
      previous: { id: 'old-k0', secret: previous },
    });
    expect(issuesFor(validEnv({ SUAS_FINGERPRINT_KEY_PREVIOUS: previous }))).toContain(
      'SUAS_FINGERPRINT_KEY_PREVIOUS_ID is required with its key',
    );
    expect(
      issuesFor(
        validEnv({
          SUAS_FINGERPRINT_KEY_PREVIOUS: previous,
          SUAS_FINGERPRINT_KEY_PREVIOUS_ID: TEST_FINGERPRINT_KEY_ID,
        }),
      ),
    ).toContain('SUAS_FINGERPRINT_KEY_PREVIOUS_ID must differ from SUAS_FINGERPRINT_KEY_ID');
  });

  it('defaults to disabled, which builds no port', () => {
    const config = loadConfig(validEnv());
    expect(config.vaConfirmation.mode).toBe('disabled');
    expect(createVeteranConfirmationPort(config)).toBeUndefined();
  });

  it('allows the fixture in LOCAL and TEST only', () => {
    for (const env of ['LOCAL', 'TEST']) {
      const config = loadConfig(validEnv({ SUAS_ENV: env, SUAS_VA_CONFIRMATION_MODE: 'fixture' }));
      expect(createVeteranConfirmationPort(config)?.providerEnvironment).toBe('NONE');
    }
    for (const env of ['STAGING', 'PRODUCTION']) {
      expect(
        issuesFor(validEnv({ SUAS_ENV: env, SUAS_VA_CONFIRMATION_MODE: 'fixture' })),
      ).toContain('SUAS_VA_CONFIRMATION_MODE=fixture is allowed only in LOCAL and TEST');
    }
    const local = loadConfig(validEnv({ SUAS_VA_CONFIRMATION_MODE: 'fixture' }));
    expect(() => createVeteranConfirmationPort({ ...local, environment: 'STAGING' })).toThrow(
      /refused outside LOCAL and TEST/,
    );
  });

  it('allows the sandbox in STAGING and LOCAL only', () => {
    for (const env of [viaRelay(), sandbox({ SUAS_ENV: 'LOCAL' })]) {
      const port = createVeteranConfirmationPort(loadConfig(env), {
        projection: approvedVaProjection(),
      });
      expect(port?.providerEnvironment).toBe('SANDBOX');
    }
    expect(issuesFor(sandbox({ SUAS_ENV: 'PRODUCTION' }))).toContain(
      'SUAS_VA_CONFIRMATION_MODE=sandbox is forbidden in PRODUCTION',
    );
    expect(issuesFor(sandbox({ SUAS_ENV: 'TEST' }))).toContain(
      'SUAS_VA_CONFIRMATION_MODE=sandbox is allowed only in STAGING and LOCAL, not TEST',
    );
    const staging = loadConfig(viaRelay());
    for (const environment of ['PRODUCTION', 'TEST'] as const) {
      expect(() => createVeteranConfirmationPort({ ...staging, environment })).toThrow(
        `allowed only in STAGING and LOCAL, not ${environment}`,
      );
    }
  });

  it('refuses any base URL but the sandbox one, including the production host', () => {
    for (const url of [
      undefined,
      'https://api.va.gov/services/veteran-confirmation/v1',
      'https://attacker.example.invalid/services/veteran-confirmation/v1',
      `${VA_CONFIRMATION_SANDBOX_BASE_URL}/../x`,
      'http://sandbox-api.va.gov/services/veteran-confirmation/v1',
    ]) {
      expect(issuesFor(sandbox({ SUAS_VA_CONFIRMATION_BASE_URL: url }))).toContain(
        'SUAS_VA_CONFIRMATION_BASE_URL must be exactly',
      );
    }
  });

  it('refuses a missing or malformed key without echoing it', () => {
    expect(issuesFor(sandbox({ SUAS_VA_CONFIRMATION_API_KEY: undefined }))).toContain(
      'SUAS_VA_CONFIRMATION_API_KEY is required',
    );
    const malformed = issuesFor(sandbox({ SUAS_VA_CONFIRMATION_API_KEY: 'two words\nheader' }));
    expect(malformed).toContain('SUAS_VA_CONFIRMATION_API_KEY is malformed');
    expect(malformed).not.toContain('two words');
  });

  it('accepts only the released projection id', () => {
    expect(
      loadConfig(
        sandbox({ SUAS_VA_CONFIRMATION_PROJECTION_ID: 'VA_CONFIRMATION_V1_REQUIRED_ONLY' }),
      ).vaConfirmation.mode,
    ).toBe('sandbox');
    expect(issuesFor(sandbox({ SUAS_VA_CONFIRMATION_PROJECTION_ID: 'WITH_SSN' }))).toContain(
      'SUAS_VA_CONFIRMATION_PROJECTION_ID must be VA_CONFIRMATION_V1_REQUIRED_ONLY',
    );
  });

  describe('through the verify function (W9 item 4)', () => {
    it('selects the relay with no key or base URL in this process; LOCAL stays direct', () => {
      const config = loadConfig(viaRelay());
      expect(config.vaConfirmation.relayFunction).toBe('suas-va-verify');
      expect(config.vaConfirmation.apiKey).toBeUndefined();
      expect(describeConfig(config).va_confirmation_relay_configured).toBe(true);
      const options = { projection: approvedVaProjection() };
      expect(createVeteranConfirmationPort(config, options)?.implementation).toBe(
        'va-confirmation-lambda-relay',
      );
      expect(createVeteranConfirmationPort(loadConfig(sandbox()), options)?.implementation).toBe(
        'va-confirmation-http',
      );
    });

    it('refuses a direct VA call from STAGING', () => {
      expect(issuesFor(sandbox({ SUAS_ENV: 'STAGING' }))).toContain(
        'SUAS_VA_CONFIRMATION_MODE=sandbox in STAGING requires SUAS_VA_CONFIRMATION_RELAY_FUNCTION',
      );
    });

    it('refuses the key beside the relay, a wrong base URL, no region, or a bad name', () => {
      const issues = issuesFor(
        viaRelay({
          SUAS_VA_CONFIRMATION_API_KEY: KEY,
          SUAS_VA_CONFIRMATION_BASE_URL: 'https://api.va.gov/services/veteran-confirmation/v1',
          SUAS_AWS_REGION: undefined,
        }),
      );
      expect(issues).toContain(
        'SUAS_VA_CONFIRMATION_API_KEY must not be set with SUAS_VA_CONFIRMATION_RELAY_FUNCTION',
      );
      expect(issues).not.toContain(KEY);
      expect(issues).toContain('SUAS_VA_CONFIRMATION_BASE_URL must be exactly');
      expect(issues).toContain('SUAS_AWS_REGION is required');
      expect(issuesFor(viaRelay({ SUAS_VA_CONFIRMATION_RELAY_FUNCTION: 'not a name' }))).toContain(
        'SUAS_VA_CONFIRMATION_RELAY_FUNCTION must be a Lambda function name or ARN',
      );
    });

    it('accepts the relay only with sandbox mode', () => {
      for (const mode of ['disabled', 'fixture']) {
        expect(
          issuesFor(
            validEnv({
              SUAS_VA_CONFIRMATION_MODE: mode,
              SUAS_VA_CONFIRMATION_RELAY_FUNCTION: 'suas-va-verify',
              SUAS_AWS_REGION: 'us-west-2',
            }),
          ),
        ).toContain(
          'SUAS_VA_CONFIRMATION_RELAY_FUNCTION is allowed only with SUAS_VA_CONFIRMATION_MODE=sandbox',
        );
      }
    });
  });

  describe('production mode (R21.6, SUAS-specs 0.14.0)', () => {
    const ONLY_EARLY_ACCESS =
      'SUAS_VA_CONFIRMATION_MODE=production is allowed only on STAGING with SUAS_EARLY_ACCESS=enabled (R21.6)';

    // Security review (D035 §7): an approval counts only for the targets it names; the vendored
    // record names none, so it is the released STAGING and sandbox approval only.
    const productionApproval = approvedVaProjection({ approved_targets: ['PRODUCTION'] });

    it('refuses to start until a projection approval names the PRODUCTION target', () => {
      const config = loadConfig(production());
      for (const projection of [undefined, approvedVaProjection()]) {
        expect(() =>
          createVeteranConfirmationPort(config, projection === undefined ? {} : { projection }),
        ).toThrow(
          'SUAS_VA_CONFIRMATION_MODE=production refused: the VA projection is not approved for the PRODUCTION target (D035 §7).',
        );
      }
      // And a production-only approval does not open the sandbox.
      expect(() =>
        createVeteranConfirmationPort(loadConfig(viaRelay()), { projection: productionApproval }),
      ).toThrow('not approved for the SANDBOX target');
    });

    it('starts on early-access STAGING through the relay and records PRODUCTION', () => {
      const port = createVeteranConfirmationPort(loadConfig(production()), {
        projection: productionApproval,
      });
      expect(port?.implementation).toBe('va-confirmation-lambda-relay');
      expect(port?.providerEnvironment).toBe('PRODUCTION');
    });

    it('is refused in PRODUCTION, on STAGING without early access, and in LOCAL and TEST', () => {
      expect(
        issuesFor(production({ SUAS_ENV: 'PRODUCTION', SUAS_EARLY_ACCESS: undefined })),
      ).toContain('SUAS_VA_CONFIRMATION_MODE=production is forbidden in PRODUCTION');
      for (const env of [
        production({ SUAS_EARLY_ACCESS: undefined }),
        production({ SUAS_EARLY_ACCESS: 'disabled' }),
        production({ SUAS_ENV: 'LOCAL' }),
        production({ SUAS_ENV: 'TEST' }),
      ]) {
        expect(issuesFor(env)).toContain(ONLY_EARLY_ACCESS);
      }
      const config = loadConfig(production());
      for (const changed of [
        { ...config, earlyAccess: false },
        { ...config, environment: 'PRODUCTION' as const },
        { ...config, environment: 'LOCAL' as const },
      ]) {
        expect(() =>
          createVeteranConfirmationPort(changed, { projection: productionApproval }),
        ).toThrow(/allowed only on STAGING with early access/);
      }
    });

    // Security review: a tenant-wide daily cap on VA production calls, shaped like the early-access caps.
    it('reads the tenant (200) and account (5) daily caps and refuses an invalid one', () => {
      expect(loadConfig(production()).vaConfirmation.dailyCap).toBe(200);
      expect(
        loadConfig(production({ SUAS_VA_CONFIRMATION_DAILY_CAP: '25' })).vaConfirmation.dailyCap,
      ).toBe(25);
      for (const value of ['0', '-1', '1.5', 'many', '1000001']) {
        expect(issuesFor(production({ SUAS_VA_CONFIRMATION_DAILY_CAP: value }))).toContain(
          'SUAS_VA_CONFIRMATION_DAILY_CAP',
        );
        expect(issuesFor(production({ SUAS_VA_CONFIRMATION_ACCOUNT_DAILY_CAP: value }))).toContain(
          'SUAS_VA_CONFIRMATION_ACCOUNT_DAILY_CAP',
        );
      }
      expect(loadConfig(production()).vaConfirmation.accountDailyCap).toBe(5);
    });

    // Coordinator's ruling on the R21.6 security review: until a possession factor exists, VA
    // production serves only accounts an operator lists.
    it('needs a non-empty SUAS_VA_PRODUCTION_ALLOWLIST of tenant:user pairs, at most 50', () => {
      expect(loadConfig(production()).vaConfirmation.productionAllowlist).toEqual([
        {
          tenantId: '00000000-0000-4000-8000-000000000001',
          userId: '11111111-1111-4111-8111-111111111111',
        },
      ]);
      for (const absent of [undefined, '']) {
        expect(issuesFor(production({ SUAS_VA_PRODUCTION_ALLOWLIST: absent }))).toContain(
          'VA production needs SUAS_VA_PRODUCTION_ALLOWLIST until a possession factor exists (R21.6).',
        );
      }
      expect(issuesFor(production({ SUAS_VA_PRODUCTION_ALLOWLIST: 'someone' }))).toContain(
        'SUAS_VA_PRODUCTION_ALLOWLIST entries must be tenant-id:user-id pairs.',
      );
      const many = Array.from(
        { length: 51 },
        (_, i) =>
          `00000000-0000-4000-8000-000000000001:11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
      ).join(',');
      expect(issuesFor(production({ SUAS_VA_PRODUCTION_ALLOWLIST: many }))).toContain(
        'SUAS_VA_PRODUCTION_ALLOWLIST must contain at most 50 principals.',
      );
    });

    // Review of #408 (MEDIUM): ids are uuid columns, which Postgres prints in lower case, so a
    // mixed-case or repeated entry names the same one account; an empty list refuses to start.
    it('reads mixed-case and repeated allowlist entries as one account, and needs a list to start', async () => {
      const account = {
        tenantId: 'aaaaaaaa-0000-4000-8000-00000000000b',
        userId: 'cccccccc-1111-4111-8111-11111111111d',
      };
      const entry = `${account.tenantId}:${account.userId}`;
      const allowlist = loadConfig(
        production({ SUAS_VA_PRODUCTION_ALLOWLIST: `${entry.toUpperCase()}, ${entry},${entry}` }),
      ).vaConfirmation.productionAllowlist;
      // Repeats of the same text collapse; a case variant stays a second, identical entry.
      expect(allowlist).toEqual([account, account]);
      expect(principalListed(allowlist, account)).toBe(true);
      expect(
        principalListed(allowlist, { ...account, userId: '11111111-1111-4111-8111-111111111112' }),
      ).toBe(false);
      await expect(
        startApp({ env: production({ SUAS_VA_PRODUCTION_ALLOWLIST: '' }), listen: false }),
      ).rejects.toThrow(/SUAS_VA_PRODUCTION_ALLOWLIST/);
    });

    it('needs exactly the production base URL and the relay, with no key on the API', () => {
      for (const url of [
        undefined,
        VA_CONFIRMATION_SANDBOX_BASE_URL,
        'http://api.va.gov/services/veteran-confirmation/v1',
        `${VA_CONFIRMATION_PRODUCTION_BASE_URL}/`,
      ]) {
        expect(issuesFor(production({ SUAS_VA_CONFIRMATION_BASE_URL: url }))).toContain(
          `SUAS_VA_CONFIRMATION_BASE_URL must be exactly ${VA_CONFIRMATION_PRODUCTION_BASE_URL} when SUAS_VA_CONFIRMATION_MODE=production`,
        );
      }
      expect(issuesFor(production({ SUAS_VA_CONFIRMATION_RELAY_FUNCTION: undefined }))).toContain(
        'SUAS_VA_CONFIRMATION_MODE=production requires SUAS_VA_CONFIRMATION_RELAY_FUNCTION',
      );
      const keyed = issuesFor(production({ SUAS_VA_CONFIRMATION_API_KEY: KEY }));
      expect(keyed).toContain(
        'SUAS_VA_CONFIRMATION_API_KEY must not be set with SUAS_VA_CONFIRMATION_RELAY_FUNCTION',
      );
      expect(keyed).not.toContain(KEY);
    });
  });

  it('shows the key only as a configured flag', () => {
    const described = describeConfig(loadConfig(sandbox()));
    expect(described.va_confirmation_mode).toBe('sandbox');
    expect(described.va_confirmation_api_key_configured).toBe(true);
    expect(JSON.stringify(described)).not.toContain(KEY);
  });
});
