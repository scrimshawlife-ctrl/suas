/**
 * R21.9(a) (SUAS-specs 0.14.0): the Lambda runtime secret loader. A fake reader stands in for
 * Secrets Manager; the last block mocks the SDK client to check the per-container cache.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationError } from '../../src/config/index.js';
import { readRuntimeSecrets, type SecretReader } from '../../src/aws/runtime-secrets.js';
import { validEnv } from '../helpers/env.js';

const SESSION = 's'.repeat(64);
const DB_LOGIN = JSON.stringify({ username: 'suas_app', password: 'p@ss:w/rd%' });

function fakeReader(values: Record<string, string | undefined>) {
  return vi.fn<SecretReader>((secretId) => Promise.resolve(values[secretId]));
}

const AWS_ENV = {
  SUAS_SESSION_SECRET_ID: 'arn:session',
  SUAS_FINGERPRINT_KEY_SECRET_ID: 'arn:fingerprint',
  SUAS_SCRY_API_TOKEN_SECRET_ID: 'arn:scry',
  SUAS_DATABASE_SECRET_ID: 'arn:db',
  DATABASE_URL: 'postgresql://db.example.invalid:5432/suas',
};

describe('readRuntimeSecrets', () => {
  it('reads nothing when no secret id is set (LOCAL and TEST keep plain variables)', async () => {
    const read = fakeReader({});
    await expect(
      readRuntimeSecrets({ SUAS_SESSION_SECRET: SESSION, DATABASE_URL: 'postgresql://x/y' }, read),
    ).resolves.toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it('fills each configuration input from its secret, with the login set on DATABASE_URL', async () => {
    const read = fakeReader({
      'arn:session': SESSION,
      'arn:fingerprint': 'f'.repeat(64),
      'arn:scry': 't'.repeat(64),
      'arn:db': DB_LOGIN,
    });
    const filled = await readRuntimeSecrets(AWS_ENV, read);
    expect(filled).toMatchObject({
      SUAS_SESSION_SECRET: SESSION,
      SUAS_FINGERPRINT_KEY: 'f'.repeat(64),
      SUAS_SCRY_API_TOKEN: 't'.repeat(64),
    });
    const url = new URL(String(filled.DATABASE_URL));
    expect(url.host).toBe('db.example.invalid:5432');
    expect(url.pathname).toBe('/suas');
    expect(decodeURIComponent(url.username)).toBe('suas_app');
    expect(decodeURIComponent(url.password)).toBe('p@ss:w/rd%');
    expect(read.mock.calls.map(([id]) => id).sort()).toEqual([
      'arn:db',
      'arn:fingerprint',
      'arn:scry',
      'arn:session',
    ]);
  });

  it('fails closed, naming the id variable but never the value or the SDK message', async () => {
    const read = vi.fn<SecretReader>(() =>
      Promise.reject(Object.assign(new Error('secret value s3cr3t'), { name: 'AccessDenied' })),
    );
    const error = await readRuntimeSecrets({ SUAS_SESSION_SECRET_ID: 'arn:session' }, read).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(String((error as Error).message)).toContain(
      'SUAS_SESSION_SECRET_ID: the secret could not be read (AccessDenied).',
    );
    expect(String((error as Error).message)).not.toContain('s3cr3t');
  });

  it('refuses an empty secret, a malformed database secret and ambiguous settings', async () => {
    const cases: Array<[Record<string, string>, Record<string, string>, RegExp]> = [
      [{ SUAS_SESSION_SECRET_ID: 'a' }, { a: '' }, /SUAS_SESSION_SECRET_ID: the secret is empty/],
      [
        { SUAS_DATABASE_SECRET_ID: 'a', DATABASE_URL: AWS_ENV.DATABASE_URL },
        { a: '{"username":"suas_app"}' },
        /non-empty username and password/,
      ],
      [{ SUAS_DATABASE_SECRET_ID: 'a' }, { a: DB_LOGIN }, /needs a parseable DATABASE_URL/],
      [
        { SUAS_DATABASE_SECRET_ID: 'a', DATABASE_URL: 'postgresql://u:p@db/suas' },
        { a: DB_LOGIN },
        /must carry no credentials/,
      ],
      [
        { SUAS_SESSION_SECRET_ID: 'a', SUAS_SESSION_SECRET: SESSION },
        { a: SESSION },
        /Set SUAS_SESSION_SECRET_ID or SUAS_SESSION_SECRET, not both/,
      ],
    ];
    for (const [env, values, message] of cases) {
      await expect(readRuntimeSecrets(env, fakeReader(values))).rejects.toThrow(message);
    }
  });
});

describe('runtimeConfigSource', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('@aws-sdk/client-secrets-manager');
    vi.doUnmock('../../src/db/index.js');
    vi.resetModules();
  });

  /** Loads the module against a mocked SDK whose client records its options. */
  async function withMockedClient(send: (command: { input: { SecretId: string } }) => unknown) {
    const options: unknown[] = [];
    vi.doMock('@aws-sdk/client-secrets-manager', () => ({
      SecretsManagerClient: class {
        constructor(config: unknown) {
          options.push(config);
        }
        send = send;
      },
      GetSecretValueCommand: class {
        constructor(readonly input: unknown) {}
      },
    }));
    vi.resetModules();
    const { runtimeConfigSource } = await import('../../src/aws/runtime-secrets.js');
    return { runtimeConfigSource, options };
  }

  it('reads once per container, and retries after a failed read', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'Throttling' }))
      .mockResolvedValue({ SecretString: SESSION });
    const { runtimeConfigSource } = await withMockedClient(send);
    const env = { SUAS_SESSION_SECRET_ID: 'arn:session' };

    await expect(runtimeConfigSource(env)).rejects.toThrow(/could not be read \(Throttling\)/);
    await expect(runtimeConfigSource(env)).resolves.toMatchObject({ SUAS_SESSION_SECRET: SESSION });
    await expect(runtimeConfigSource(env)).resolves.toMatchObject({ SUAS_SESSION_SECRET: SESSION });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reads again when the secret ids change, never serving another environment its values', async () => {
    const send = vi.fn((command: { input: { SecretId: string } }) =>
      Promise.resolve({ SecretString: command.input.SecretId.replace('arn:', '').repeat(16) }),
    );
    const { runtimeConfigSource } = await withMockedClient(send);
    await expect(
      runtimeConfigSource({ SUAS_SESSION_SECRET_ID: 'arn:aaaa' }),
    ).resolves.toMatchObject({ SUAS_SESSION_SECRET: 'aaaa'.repeat(16) });
    await expect(
      runtimeConfigSource({ SUAS_SESSION_SECRET_ID: 'arn:bbbb' }),
    ).resolves.toMatchObject({ SUAS_SESSION_SECRET: 'bbbb'.repeat(16) });
    expect(send).toHaveBeenCalledTimes(2);
  });

  // R21.15 (d): the one-zone Secrets Manager endpoint is down. A cold start fails closed with
  // only the id variable named and never falls back to the bare DATABASE_URL; a warm container
  // keeps what it already read.
  it('fails a cold start closed while the endpoint is unreachable, and keeps a warm container', async () => {
    const unreachable = Object.assign(new Error('connect ETIMEDOUT 10.0.0.9:443'), {
      name: 'TimeoutError',
    });
    const send = vi.fn().mockRejectedValue(unreachable);
    const { runtimeConfigSource } = await withMockedClient(send);
    const error = await runtimeConfigSource(AWS_ENV).catch((e: unknown) => e as Error);
    // The module is reloaded per test, so its ConfigurationError is another class instance.
    expect(error.name).toBe('ConfigurationError');
    const message = String(error.message);
    expect(message).toMatch(/SUAS_\w+_SECRET_ID: the secret could not be read \(TimeoutError\)/);
    expect(message).not.toContain('10.0.0.9');

    const values: Record<string, string> = {
      'arn:session': SESSION,
      'arn:fingerprint': 'f'.repeat(64),
      'arn:scry': 't'.repeat(64),
      'arn:db': DB_LOGIN,
    };
    send.mockImplementation((command: { input: { SecretId: string } }) =>
      Promise.resolve({ SecretString: values[command.input.SecretId] }),
    );
    const warm = await runtimeConfigSource(AWS_ENV);
    const reads = send.mock.calls.length;
    send.mockRejectedValue(unreachable);
    await expect(runtimeConfigSource(AWS_ENV)).resolves.toEqual(warm);
    expect(send).toHaveBeenCalledTimes(reads);
  });

  // The handler path, not only the loader. Importing its module graph afresh is slow under load.
  it('stops the job worker before it builds a pool when its secrets cannot be read', async () => {
    const createPool = vi.fn();
    vi.doMock('../../src/db/index.js', () => ({ createPool }));
    await withMockedClient(() =>
      Promise.reject(Object.assign(new Error('unreachable'), { name: 'TimeoutError' })),
    );
    const { handler } = await import('../../src/aws/job-worker-lambda.js');
    // Only the secret ids: the plain values the suite's setup may export are cleared.
    for (const [name, value] of Object.entries(validEnv(AWS_ENV))) vi.stubEnv(name, value);
    for (const name of ['SUAS_SESSION_SECRET', 'SUAS_FINGERPRINT_KEY', 'SUAS_SCRY_API_TOKEN']) {
      vi.stubEnv(name, undefined);
    }
    await expect(handler({})).rejects.toMatchObject({
      name: 'ConfigurationError',
      message: expect.stringContaining('the secret could not be read (TimeoutError)'),
    });
    expect(createPool).not.toHaveBeenCalled();
  }, 90_000);

  // A down endpoint must fail the cold start quickly, not hang until the function times out.
  it('bounds each read with short connect and request timeouts and one retry', async () => {
    const { runtimeConfigSource, options } = await withMockedClient(() =>
      Promise.resolve({ SecretString: SESSION }),
    );
    await runtimeConfigSource({ SUAS_SESSION_SECRET_ID: 'arn:session' });
    expect(options).toEqual([
      { maxAttempts: 2, requestHandler: { connectionTimeout: 3000, requestTimeout: 5000 } },
    ]);
  });
});
