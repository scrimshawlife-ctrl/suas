/**
 * Configuration conformance evidence.
 *
 * Each case maps to a released invariant:
 * - SUAS-specs ENVIRONMENT.md §2 (explicit environment class)
 * - SUAS-specs ENVIRONMENT.md §3 rules 1-5 (spec/manifest match, real-effect ban)
 * - SUAS-specs ENVIRONMENT.md §5 (startup validation fails closed)
 * - SUAS-specs ENVIRONMENT.md §6 (secret classes never logged)
 * - SUAS-specs HANDOFF.md §2 (production deployment prohibited)
 */

import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  describeConfig,
  loadConfig,
  productionDataMarkersIn,
  tryLoadConfig,
} from '../../src/config/index.js';
import { validEnv } from '../helpers/env.js';

const STRONG_SECRET = 'a'.repeat(48);

function issuesFor(env: Record<string, string | undefined>): readonly string[] {
  const result = tryLoadConfig(env);
  expect(result.ok, 'expected configuration to be rejected').toBe(false);
  return result.ok ? [] : result.issues;
}

describe('valid configuration', () => {
  it('accepts a released-conformant TEST configuration', () => {
    const config = loadConfig(validEnv());
    expect(config.environment).toBe('TEST');
    expect(config.specVersion).toBe('0.14.0');
    expect(config.releaseManifest).toBe('RELEASE_MANIFEST-0.14.0.md');
    expect(config.allowRealExternalEffects).toBe(false);
    expect(config.adapters.peerSupport).toBe('manual');
    expect(config.supportSignalMode).toBe('fixture');
  });

  it('starts with the default sink email mode and unused Resend slots', () => {
    const config = loadConfig(validEnv({ SUAS_EMAIL_MODE: 'sink' }));
    expect(config.notifications.email).toBe('sink');
    expect(config.notifications.resendApiKey).toBeUndefined();
    expect(config.notifications.emailFrom).toBeUndefined();
    expect(config.allowRealExternalEffects).toBe(false);
  });

  it('accepts STAGING when a session secret is supplied', () => {
    const config = loadConfig(
      validEnv({ SUAS_ENV: 'STAGING', SUAS_SESSION_SECRET: STRONG_SECRET }),
    );
    expect(config.environment).toBe('STAGING');
  });
});

describe('D-035 sandbox OAuth config gate', () => {
  it('keeps the sandbox OAuth route disabled unless explicitly enabled', () => {
    expect(loadConfig(validEnv()).vaSandboxOAuth.enabled).toBe(false);
  });

  it('fails closed when sandbox OAuth is enabled without its complete configuration', () => {
    const issues = issuesFor(validEnv({ SUAS_VA_SANDBOX_OAUTH_ENABLED: 'true' }));
    expect(issues.join('\n')).toContain('SUAS_VA_SANDBOX_OAUTH_CLIENT_ID is required');
    expect(issues.join('\n')).toContain('SUAS_VA_SANDBOX_OAUTH_REDIRECT_URI is required');
  });

  it('rejects non-boolean sandbox OAuth enablement values', () => {
    const issues = issuesFor(validEnv({ SUAS_VA_SANDBOX_OAUTH_ENABLED: 'yes' }));
    expect(issues.join('\n')).toContain('must be exactly "true" or "false"');
  });
});

describe('ENVIRONMENT.md §2 — environment class is explicit', () => {
  it('rejects an unknown SUAS_ENV', () => {
    const issues = issuesFor(validEnv({ SUAS_ENV: 'DEV' }));
    expect(issues.join('\n')).toContain('SUAS_ENV="DEV" is not a released value');
  });

  it('rejects a missing SUAS_ENV rather than inferring it from NODE_ENV', () => {
    const issues = issuesFor(validEnv({ SUAS_ENV: undefined, NODE_ENV: 'production' }));
    expect(issues.join('\n')).toContain('SUAS_ENV is required');
  });

  it('treats a whitespace-only value as absent', () => {
    const issues = issuesFor(validEnv({ SUAS_ENV: '   ' }));
    expect(issues.join('\n')).toContain('SUAS_ENV is required');
  });
});

describe('ENVIRONMENT.md §3 rules 1-2 — spec and manifest must match the build', () => {
  it('rejects a spec version mismatch', () => {
    const issues = issuesFor(validEnv({ SUAS_SPEC_VERSION: '0.1.0' }));
    expect(issues.join('\n')).toContain('SUAS_SPEC_VERSION must equal');
  });

  it('rejects a release manifest mismatch', () => {
    const issues = issuesFor(validEnv({ SUAS_RELEASE_MANIFEST: 'RELEASE_MANIFEST-0.1.0.md' }));
    expect(issues.join('\n')).toContain('SUAS_RELEASE_MANIFEST must identify');
  });
});

describe('ENVIRONMENT.md §3 rules 3-4 — real external effects', () => {
  it.each(['LOCAL', 'TEST', 'STAGING'])('rejects real external effects in %s', (environment) => {
    const issues = issuesFor(
      validEnv({
        SUAS_ENV: environment,
        SUAS_ALLOW_REAL_EXTERNAL_EFFECTS: 'true',
        SUAS_SESSION_SECRET: STRONG_SECRET,
      }),
    );
    expect(issues.join('\n')).toContain('invalid outside PRODUCTION');
  });

  it('rejects real external effects in PRODUCTION until SPEC-018', () => {
    const issues = issuesFor(
      validEnv({
        SUAS_ENV: 'PRODUCTION',
        SUAS_ALLOW_REAL_EXTERNAL_EFFECTS: 'true',
        SUAS_SESSION_SECRET: STRONG_SECRET,
      }),
    );
    expect(issues.join('\n')).toContain('not authorized until SPEC-018');
  });

  it('rejects a non-boolean value rather than coercing it', () => {
    const issues = issuesFor(validEnv({ SUAS_ALLOW_REAL_EXTERNAL_EFFECTS: 'yes' }));
    expect(issues.join('\n')).toContain('must be exactly "true" or "false"');
  });
});

describe('HANDOFF.md §2 — production deployment is prohibited', () => {
  it('refuses to start in PRODUCTION even with real effects disabled', () => {
    const issues = issuesFor(
      validEnv({ SUAS_ENV: 'PRODUCTION', SUAS_SESSION_SECRET: STRONG_SECRET }),
    );
    expect(issues.join('\n')).toContain('production deployment is prohibited until SPEC-018');
  });
});

describe('ENVIRONMENT.md §5 — non-production must not point at production data', () => {
  it.each([
    ['postgresql://u:p@db.production.internal:5432/suas', 'production'],
    ['postgresql://u:p@localhost:5432/suas_prod', 'prod'],
    ['postgresql://u:p@live-db:5432/suas', 'live'],
  ])('rejects %s', (url, marker) => {
    const issues = issuesFor(validEnv({ DATABASE_URL: url }));
    expect(issues.join('\n')).toContain(`"${marker}"`);
    expect(issues.join('\n')).toContain('must not point at production data resources');
  });

  // R21.1 (SUAS-specs 0.14.0): STAGING holds real early-access data but is still not PRODUCTION,
  // so the guard keeps covering it: it must never point at a production database.
  it('refuses a marked database in LOCAL, TEST and early-access STAGING', () => {
    const url = 'postgresql://u:p@localhost:5432/suas_prod';
    for (const environment of ['LOCAL', 'TEST', 'STAGING']) {
      expect(
        issuesFor(
          validEnv({
            SUAS_ENV: environment,
            SUAS_SESSION_SECRET: STRONG_SECRET,
            DATABASE_URL: url,
          }),
        ).join('\n'),
      ).toContain(
        `SUAS_ENV=${environment}. Non-production environments must not point at production data resources`,
      );
    }
  });

  it('accepts an unmarked local database', () => {
    expect(productionDataMarkersIn('postgresql://u:p@localhost:5432/suas_local')).toEqual([]);
  });

  it('never echoes credentials from the connection string', () => {
    const issues = issuesFor(
      validEnv({ DATABASE_URL: 'postgresql://someuser:supersecret@localhost:5432/suas_prod' }),
    );
    expect(issues.join('\n')).not.toContain('supersecret');
    expect(issues.join('\n')).not.toContain('someuser');
  });
});

describe('ENVIRONMENT.md §5 — required configuration for enabled capabilities', () => {
  it('requires DATABASE_URL when migrations are validated', () => {
    const issues = issuesFor(
      validEnv({ DATABASE_URL: undefined, SUAS_MIGRATIONS_MODE: 'validate' }),
    );
    expect(issues.join('\n')).toContain('DATABASE_URL is required');
  });

  it('allows an absent DATABASE_URL when migrations are off', () => {
    const config = loadConfig(validEnv({ DATABASE_URL: undefined, SUAS_MIGRATIONS_MODE: 'off' }));
    expect(config.database.url).toBeUndefined();
  });

  it('rejects a non-postgresql scheme', () => {
    const issues = issuesFor(validEnv({ DATABASE_URL: 'mysql://u:p@localhost:3306/suas' }));
    expect(issues.join('\n')).toContain('must use a postgresql:// scheme');
  });

  it('rejects an out-of-range pool bound', () => {
    const issues = issuesFor(validEnv({ DATABASE_POOL_MAX: '5000' }));
    expect(issues.join('\n')).toContain('out of the accepted range');
  });
});

describe('SECURITY.md — provider endpoint configuration', () => {
  it('rejects cleartext non-loopback Amadeus endpoints', () => {
    const issues = issuesFor(
      validEnv({
        SUAS_AMADEUS_LODGING_TOKEN_URL: 'http://metadata.internal/token',
        SUAS_AMADEUS_LODGING_API_BASE_URL: 'http://example.test',
      }),
    );
    expect(issues.join('\n')).toContain('must use HTTPS');
  });

  it('rejects URL-embedded credentials', () => {
    const issues = issuesFor(
      validEnv({ SUAS_AMADEUS_LODGING_TOKEN_URL: 'https://user:password@auth.example/token' }),
    );
    expect(issues.join('\n')).toContain('must not contain URL-embedded credentials');
    expect(issues.join('\n')).not.toContain('password');
  });

  it('allows loopback HTTP only in LOCAL or TEST', () => {
    expect(() =>
      loadConfig(
        validEnv({
          SUAS_AMADEUS_LODGING_TOKEN_URL: 'http://127.0.0.1:4010/token',
          SUAS_AMADEUS_LODGING_API_BASE_URL: 'http://localhost:4010',
        }),
      ),
    ).not.toThrow();
  });
});

describe('ENVIRONMENT.md §3 — provider surfaces fail closed', () => {
  it('rejects a real fulfillment adapter and cites the owning decisions', () => {
    const issues = issuesFor(validEnv({ SUAS_TRANSPORTATION_ADAPTER_MODE: 'uber' }));
    expect(issues.join('\n')).toContain('D-017–D-020');
  });

  it.each([
    ['SUAS_EMAIL_MODE', 'sendgrid'],
    ['SUAS_SMS_MODE', 'twilio'],
  ])('rejects a production communications vendor in %s', (varName, value) => {
    const issues = issuesFor(validEnv({ [varName]: value }));
    expect(issues.join('\n')).toContain(`${varName}="${value}" is not a released value`);
  });

  it('accepts a display-name sender', () => {
    const config = loadConfig(validEnv({ SUAS_EMAIL_FROM: 'SUAS Auth <auth@example.invalid>' }));
    expect(config.notifications.emailFrom).toBe('SUAS Auth <auth@example.invalid>');
  });

  it('rejects Resend in LOCAL/TEST', () => {
    const testIssues = issuesFor(
      validEnv({
        SUAS_EMAIL_MODE: 'resend',
        RESEND_API_KEY: 'test-resend-key-not-a-secret',
        SUAS_EMAIL_FROM: 'sender@example.invalid',
      }),
    );
    expect(testIssues.join('\n')).toContain('forbidden in TEST');
  });

  // suas #313 review: the STAGING VPC has no egress, so the relay is the only STAGING path.
  it.each([
    ['with the key and sender', 'test-resend-key-not-a-secret', 'sender@example.invalid'],
    ['with nothing set', undefined, undefined],
  ])('refuses direct Resend in STAGING %s', (_label, apiKey, from) => {
    const issues = issuesFor(
      validEnv({
        SUAS_ENV: 'STAGING',
        SUAS_EMAIL_MODE: 'resend',
        RESEND_API_KEY: apiKey,
        SUAS_EMAIL_FROM: from,
      }),
    ).join('\n');
    expect(issues).toContain(
      'SUAS_EMAIL_MODE=resend in STAGING requires SUAS_EMAIL_RELAY_FUNCTION; direct Resend from the VPC is refused.',
    );
    expect(issues).not.toContain('RESEND_API_KEY is required');
  });

  // suas #305: in the VPC, the outside-VPC relay holds the Resend key and the sender.
  describe('Resend through the email relay', () => {
    const viaRelay = (overrides: Record<string, string | undefined> = {}) =>
      validEnv({
        SUAS_ENV: 'STAGING',
        SUAS_EMAIL_MODE: 'resend',
        SUAS_EMAIL_RELAY_FUNCTION: 'suas-email-relay',
        SUAS_AWS_REGION: 'us-west-2',
        ...overrides,
      });

    it('accepts the relay with no key or sender in this process', () => {
      const config = loadConfig(viaRelay());
      expect(config.notifications.relayFunction).toBe('suas-email-relay');
      expect(config.notifications.resendApiKey).toBeUndefined();
      expect(JSON.stringify(describeConfig(config))).toContain('"email_relay_configured":true');
    });

    it('refuses the key or the sender beside the relay, and needs a region and a function name', () => {
      const issues = issuesFor(
        viaRelay({
          RESEND_API_KEY: 'test-resend-key-not-a-secret',
          SUAS_EMAIL_FROM: 'sender@example.invalid',
          SUAS_AWS_REGION: undefined,
        }),
      ).join('\n');
      expect(issues).toContain('RESEND_API_KEY must not be set with SUAS_EMAIL_RELAY_FUNCTION');
      expect(issues).toContain('SUAS_EMAIL_FROM must not be set with SUAS_EMAIL_RELAY_FUNCTION');
      expect(issues).toContain('SUAS_AWS_REGION is required');
      expect(
        issuesFor(viaRelay({ SUAS_EMAIL_RELAY_FUNCTION: 'not a function' })).join('\n'),
      ).toContain('SUAS_EMAIL_RELAY_FUNCTION must be a Lambda function name or ARN');
    });

    it('still refuses resend in LOCAL and TEST', () => {
      expect(issuesFor(viaRelay({ SUAS_ENV: 'TEST' })).join('\n')).toContain('forbidden in TEST');
      expect(issuesFor(viaRelay({ SUAS_ENV: 'LOCAL' })).join('\n')).toContain('forbidden in LOCAL');
    });
  });

  it('requires a fixed tenant for browser EMAIL OTP', () => {
    const issues = issuesFor(validEnv({ SUAS_BROWSER_AUTH_MODE: 'email_otp' }));
    expect(issues.join('\n')).toContain('SUAS_BROWSER_TENANT_ID is required');

    const config = loadConfig(
      validEnv({
        SUAS_BROWSER_AUTH_MODE: 'email_otp',
        SUAS_BROWSER_TENANT_ID: '11111111-1111-4111-8111-111111111111',
      }),
    );
    expect(config.browserAuth.mode).toBe('email_otp');
  });

  it('rejects a malformed SUAS_BROWSER_TENANT_ID even when browser sign-in is off', () => {
    const issues = issuesFor(validEnv({ SUAS_BROWSER_TENANT_ID: 'not-a-uuid' }));
    expect(issues.join('\n')).toContain('SUAS_BROWSER_TENANT_ID must be a UUID');
  });

  it('rejects a malformed SUAS_EMAIL_FROM without requiring the slot', () => {
    const issues = issuesFor(validEnv({ SUAS_EMAIL_FROM: 'not-an-address' }));
    expect(issues.join('\n')).toContain(
      'SUAS_EMAIL_FROM must be an email address or display-name sender when set',
    );
    const unterminated = issuesFor(validEnv({ SUAS_EMAIL_FROM: 'SUAS Auth <auth@example.com' }));
    expect(unterminated.join('\n')).toContain(
      'SUAS_EMAIL_FROM must be an email address or display-name sender when set',
    );
    expect(loadConfig(validEnv()).notifications.emailFrom).toBeUndefined();
  });

  it('rejects production Support Signal scoring and cites D-011', () => {
    const issues = issuesFor(validEnv({ SUAS_SUPPORT_SIGNAL_MODE: 'production' }));
    expect(issues.join('\n')).toContain('D-011');
  });

  it('rejects official safety copy and cites D-012', () => {
    const issues = issuesFor(validEnv({ SUAS_SAFETY_COPY_MODE: 'official' }));
    expect(issues.join('\n')).toContain('D-012');
  });

  it('accepts the released approved safety-copy mode', () => {
    const config = loadConfig(validEnv({ SUAS_SAFETY_COPY_MODE: 'approved' }));
    expect(config.safetyCopyMode).toBe('approved');
  });

  it('rejects enabling sensitive aggregate reporting pending D-025 release evidence', () => {
    const issues = issuesFor(validEnv({ SUAS_SENSITIVE_AGGREGATE_REPORTING: 'enabled' }));
    expect(issues.join('\n')).toContain('D-025 projection');
  });
});

describe('ENVIRONMENT.md §6 — secret handling', () => {
  it('rejects weak session secret material', () => {
    const issues = issuesFor(validEnv({ SUAS_SESSION_SECRET: 'short' }));
    expect(issues.join('\n')).toContain('at least 32 characters');
  });

  it.each(['LOCAL', 'TEST', 'STAGING'])(
    'requires a session secret in %s, because authentication is an enabled capability',
    (environment) => {
      const issues = issuesFor(validEnv({ SUAS_ENV: environment, SUAS_SESSION_SECRET: undefined }));
      expect(issues.join('\n')).toContain(`SUAS_SESSION_SECRET is required in ${environment}`);
    },
  );

  it('never includes secret values in the redacted description', () => {
    const config = loadConfig(
      validEnv({
        SUAS_SESSION_SECRET: STRONG_SECRET,
        RESEND_API_KEY: 'test-resend-key-not-a-secret',
        SUAS_EMAIL_FROM: 'sender@example.invalid',
      }),
    );
    const described = JSON.stringify(describeConfig(config));
    expect(described).not.toContain(STRONG_SECRET);
    expect(described).not.toContain('suas:suas');
    expect(described).not.toContain('test-resend-key-not-a-secret');
    expect(described).not.toContain('sender@example.invalid');
    expect(described).toContain('session_secret_configured');
    expect(described).toContain('"resend_api_key_configured":true');
    expect(described).toContain('"email_from_configured":true');
  });
});

describe('fail-closed reporting', () => {
  it('reports every violated invariant together, not just the first', () => {
    const issues = issuesFor(
      validEnv({
        SUAS_SPEC_VERSION: '0.0.9',
        SUAS_RELEASE_MANIFEST: 'wrong.md',
        SUAS_EMAIL_MODE: 'mailgun',
      }),
    );
    expect(issues.length).toBeGreaterThanOrEqual(3);
  });

  it('throws ConfigurationError from loadConfig', () => {
    expect(() => loadConfig(validEnv({ SUAS_ENV: 'NOPE' }))).toThrow(ConfigurationError);
  });
});
