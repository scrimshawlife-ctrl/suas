/**
 * Migration harness integration evidence (requires PostgreSQL).
 *
 * SUAS-specs ENVIRONMENT.md §3 "Data / persistence", §5, §9;
 * SUAS-specs VERSIONING.md §3.5;
 * SUAS-specs TESTING.md §2 "Migration/restore" layer.
 */

import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AMBIENT_SESSION_ENV_KEYS } from '../../src/config/ambient-connection.js';
import { releaseUnapprovedHelpers } from '../../src/coordination/helper-approval-timeout.js';
import {
  checksumOf,
  databaseNameFromUrl,
  ensureMigrationsTable,
  EXPECTED_SCHEMA_VERSION,
  loadMigrationFiles,
  resolveMigrationsDir,
  MIGRATIONS_TABLE,
  readAppliedMigrations,
  readSchemaVersion,
  resetSyntheticDatabase,
  runMigrations,
  SchemaStateError,
} from '../../src/db/index.js';
import { RELEASE_MANIFEST, SPEC_VERSION } from '../../src/release/pins.js';
import { migrationsTestDatabaseUrl, testDatabaseUrl } from '../helpers/env.js';

const provenance = { specVersion: SPEC_VERSION, releaseManifest: RELEASE_MANIFEST };

/** Every migration version on disk, so these tests stay correct as slices add them. */
async function allMigrationVersions(): Promise<number[]> {
  return (await loadMigrationFiles()).map((file) => file.version);
}
// This suite rebuilds the schema from empty, so it owns a database of its own.
const pool = new Pool({ connectionString: migrationsTestDatabaseUrl(), max: 4 });

/**
 * Return the database to empty. Dropping the whole schema keeps this correct as
 * migrations are added, rather than needing a hand-maintained list of objects.
 */
async function resetDatabase(): Promise<void> {
  await pool.query('DROP SCHEMA public CASCADE');
  await pool.query('CREATE SCHEMA public');
}

const AMBIENT_KEYS = [
  'DATABASE_URL',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGDATABASE',
  ...AMBIENT_SESSION_ENV_KEYS,
] as const;

/** Session and routing variables the reset must see as unset. */
function clearedSession(): Partial<Record<(typeof AMBIENT_KEYS)[number], undefined>> {
  return Object.fromEntries(AMBIENT_SESSION_ENV_KEYS.map((key) => [key, undefined]));
}

async function withAmbient(
  values: Partial<Record<(typeof AMBIENT_KEYS)[number], string | undefined>>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = new Map(AMBIENT_KEYS.map((key) => [key, process.env[key]]));
  for (const key of AMBIENT_KEYS) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const key of AMBIENT_KEYS) {
      if (!Object.hasOwn(values, key)) continue;
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function captureQueries(target: Pool): { queries: string[]; restore: () => void } {
  const queries: string[] = [];
  const originalQuery = target.query.bind(target);
  const originalConnect = target.connect.bind(target);
  const record = (queryConfig: unknown): void => {
    if (typeof queryConfig === 'string') {
      queries.push(queryConfig);
      return;
    }
    if (
      queryConfig !== null &&
      typeof queryConfig === 'object' &&
      'text' in queryConfig &&
      typeof queryConfig.text === 'string'
    ) {
      queries.push(queryConfig.text);
    }
  };

  const wrapClient = (client: PoolClient): PoolClient => {
    const originalClientQuery = client.query.bind(client);
    client.query = function clientQuery(this: PoolClient, ...clientArgs: unknown[]): unknown {
      record(clientArgs[0]);
      return (originalClientQuery as (...queryArgs: unknown[]) => unknown).apply(this, clientArgs);
    } as PoolClient['query'];
    return client;
  };

  target.query = function query(this: Pool, ...args: unknown[]): unknown {
    record(args[0]);
    return (originalQuery as (...queryArgs: unknown[]) => unknown).apply(this, args);
  } as Pool['query'];
  target.connect = function connect(this: Pool, ...args: unknown[]): unknown {
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      const userCallback = last as (error: Error | undefined, client: PoolClient) => void;
      args[args.length - 1] = (error: Error | undefined, client: PoolClient) => {
        if (client !== undefined) wrapClient(client);
        userCallback(error, client);
      };
      return (originalConnect as (...connectArgs: unknown[]) => unknown).apply(this, args);
    }
    const pending = (originalConnect as (...connectArgs: unknown[]) => Promise<PoolClient>).apply(
      this,
      args,
    );
    return pending.then((client) => wrapClient(client));
  } as Pool['connect'];

  return {
    queries,
    restore: () => {
      target.query = originalQuery;
      target.connect = originalConnect;
    },
  };
}

/** Any DDL, not only the statements the reset itself uses. */
const DDL_STATEMENT =
  /\b(create|drop|alter|truncate|grant|revoke|comment|reindex|cluster|vacuum|refresh\s+materialized|security\s+label)\b/i;

function expectNoDdl(queries: readonly string[]): void {
  for (const query of queries) {
    expect(query).not.toMatch(DDL_STATEMENT);
  }
}

async function explicitResetUrl(baseUrl: string, database: string): Promise<string> {
  const observed = await pool.query<{ server_addr: string | null; server_port: number | null }>(
    'SELECT host(inet_server_addr()) AS server_addr, inet_server_port() AS server_port',
  );
  const address = observed.rows[0]?.server_addr ?? '';
  const port = observed.rows[0]?.server_port;
  expect(isIP(address)).not.toBe(0);
  expect(port).toEqual(expect.any(Number));
  const parsed = new URL(baseUrl);
  const host = isIP(address) === 6 ? `[${address}]` : address;
  return `postgresql://${encodeURIComponent(decodeURIComponent(parsed.username))}:${encodeURIComponent(decodeURIComponent(parsed.password))}@${host}:${String(port)}/${database}`;
}

async function preparedSchema(): Promise<number> {
  await runMigrations(pool, { mode: 'apply', provenance });
  await pool.query('DROP TABLE IF EXISTS public.reset_probe');
  await pool.query('CREATE TABLE public.reset_probe (id int)');
  return readSchemaVersion(pool);
}

async function expectSchemaUnchanged(version: number): Promise<void> {
  expect(await readSchemaVersion(pool)).toBe(version);
  const probe = await pool.query<{ present: string | null }>(
    `SELECT to_regclass('public.reset_probe') AS present`,
  );
  expect(probe.rows[0]?.present).not.toBeNull();
}

beforeEach(resetDatabase);
afterAll(async () => {
  await resetDatabase();
  await pool.end();
});

describe('apply mode', () => {
  it('applies pending migrations and records the schema version', async () => {
    const versions = await allMigrationVersions();
    const result = await runMigrations(pool, { mode: 'apply', provenance });
    expect(result.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
    expect(result.appliedNow).toEqual(versions);

    const applied = await readAppliedMigrations(pool);
    expect(applied).toHaveLength(versions.length);
    expect(applied[0]?.name).toBe('baseline');
  });

  it('is idempotent when re-run', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const second = await runMigrations(pool, { mode: 'apply', provenance });
    expect(second.appliedNow).toEqual([]);
    expect(second.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
  });

  it('records the released spec stack the schema was built for', async () => {
    const result = await runMigrations(pool, { mode: 'apply', provenance });
    expect(result.schemaProvenance).toEqual({
      specVersion: SPEC_VERSION,
      releaseManifest: RELEASE_MANIFEST,
    });
    expect(result.specStackDrift).toBe(false);
  });

  it('serializes concurrent runs so a migration is applied once', async () => {
    const results = await Promise.all([
      runMigrations(pool, { mode: 'apply', provenance }),
      runMigrations(pool, { mode: 'apply', provenance }),
    ]);
    // Each migration is applied exactly once across both concurrent runs.
    const totalApplied = results.flatMap((result) => result.appliedNow).sort((a, b) => a - b);
    expect(totalApplied).toEqual(await allMigrationVersions());
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
  });
});

describe('validate mode', () => {
  it('passes against a fully migrated database', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const result = await runMigrations(pool, { mode: 'validate', provenance });
    expect(result.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
    expect(result.appliedNow).toEqual([]);
  });

  it('rejects a database with pending migrations', async () => {
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      SchemaStateError,
    );
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      /migration\(s\) are pending/,
    );
  });

  it('never mutates the schema, not even to create its bookkeeping table (A4-16)', async () => {
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      /migration\(s\) are pending/,
    );
    const table = await pool.query<{ present: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS present`,
      [MIGRATIONS_TABLE],
    );
    expect(table.rows[0]?.present).toBe(false);
  });
});

describe('D-053 — reset only a named synthetic disposable database', () => {
  const url = migrationsTestDatabaseUrl();
  const name = databaseNameFromUrl(url);

  it('refuses an unnamed or non-synthetic target and leaves the schema', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const captured = captureQueries(pool);
    try {
      await expect(
        resetSyntheticDatabase(
          pool,
          {
            environment: 'TEST',
            databaseUrl: url,
            allowlist: [],
            syntheticMarker: name,
          },
          provenance,
        ),
      ).rejects.toThrow(/unnamed target/);
      await expect(
        resetSyntheticDatabase(
          pool,
          {
            environment: 'TEST',
            databaseUrl: url,
            allowlist: name === undefined ? [] : [name],
            syntheticMarker: 'synthetic',
          },
          provenance,
        ),
      ).rejects.toThrow(/does not contain the synthetic marker/);
      await expect(
        resetSyntheticDatabase(
          pool,
          {
            environment: 'PRODUCTION',
            databaseUrl: url,
            allowlist: name === undefined ? [] : [name],
            syntheticMarker: name,
          },
          provenance,
        ),
      ).rejects.toThrow(/PRODUCTION/);
    } finally {
      captured.restore();
    }
    expectNoDdl(captured.queries);
    expect(captured.queries).toEqual([]);
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
  });

  it('resets an allowlisted synthetic database and bootstraps it cleanly', async () => {
    expect(name).toBeDefined();
    await runMigrations(pool, { mode: 'apply', provenance });
    await pool.query('CREATE TABLE public.reset_probe (id int)');
    const explicit = await explicitResetUrl(url, name ?? '');
    await withAmbient(
      {
        DATABASE_URL: explicit,
        PGHOST: undefined,
        PGPORT: undefined,
        PGUSER: undefined,
        PGPASSWORD: undefined,
        PGDATABASE: undefined,
        ...clearedSession(),
      },
      async () => {
        await resetSyntheticDatabase(
          pool,
          {
            environment: 'TEST',
            databaseUrl: explicit,
            allowlist: [name ?? ''],
            syntheticMarker: name,
          },
          provenance,
        );
      },
    );
    const probe = await pool.query<{ present: string | null }>(
      `SELECT to_regclass('public.reset_probe') AS present`,
    );
    expect(probe.rows[0]?.present).toBeNull();
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
    await pool.query(`UPDATE ${MIGRATIONS_TABLE} SET checksum = 'tampered' WHERE version = 1`);
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      /was modified after it was applied/,
    );
  });

  it('uses one real client for the endpoint check, the rebuild, and the baseline, and releases it last', async () => {
    expect(name).toBeDefined();
    await runMigrations(pool, { mode: 'apply', provenance });
    await pool.query('CREATE TABLE public.reset_probe (id int)');
    const explicit = await explicitResetUrl(url, name ?? '');
    const events: string[] = [];
    const clientSql: string[] = [];
    let clients = 0;
    const originalConnect = pool.connect.bind(pool);
    const originalQuery = pool.query.bind(pool);
    pool.query = ((...args: unknown[]) => {
      events.push('pool.query');
      return (originalQuery as (...queryArgs: unknown[]) => unknown).apply(pool, args);
    }) as Pool['query'];
    pool.connect = (async () => {
      clients += 1;
      const id = clients;
      events.push(`connect:${String(id)}`);
      const client = await originalConnect();
      const originalClientQuery = client.query.bind(client);
      const originalRelease = client.release.bind(client);
      client.query = ((...args: unknown[]) => {
        const text = args[0];
        const sql = typeof text === 'string' ? text : '';
        clientSql.push(sql);
        const kind = /inet_server_addr/i.test(sql)
          ? 'observe'
          : /^\s*drop\s+schema\b/i.test(sql)
            ? 'drop'
            : /^\s*create\s+schema\b/i.test(sql)
              ? 'create-schema'
              : 'statement';
        events.push(`query:${String(id)}:${kind}`);
        return (originalClientQuery as (...queryArgs: unknown[]) => unknown).apply(client, args);
      }) as PoolClient['query'];
      client.release = (...args: unknown[]) => {
        events.push(`release:${String(id)}`);
        return (originalRelease as (...releaseArgs: unknown[]) => void).apply(client, args);
      };
      return client;
    }) as Pool['connect'];
    try {
      await withAmbient(
        {
          DATABASE_URL: explicit,
          PGHOST: undefined,
          PGPORT: undefined,
          PGUSER: undefined,
          PGPASSWORD: undefined,
          PGDATABASE: undefined,
          ...clearedSession(),
        },
        async () => {
          await resetSyntheticDatabase(
            pool,
            {
              environment: 'TEST',
              databaseUrl: explicit,
              allowlist: [name ?? ''],
              syntheticMarker: name,
            },
            provenance,
          );
        },
      );
    } finally {
      pool.connect = originalConnect;
      pool.query = originalQuery;
    }
    expect(clients).toBe(1);
    expect(events).not.toContain('pool.query');
    expect(clientSql[0] ?? '').toMatch(/inet_server_addr/i);
    expect(clientSql[1] ?? '').toMatch(/^\s*drop\s+schema\b/i);
    expect(clientSql[2] ?? '').toMatch(/^\s*create\s+schema\b/i);
    expect(clientSql.slice(3).some((sql) => /\bcreate\b/i.test(sql))).toBe(true);
    expect(events.indexOf('query:1:observe')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('query:1:drop')).toBeGreaterThan(events.indexOf('query:1:observe'));
    expect(events.indexOf('query:1:create-schema')).toBeGreaterThan(events.indexOf('query:1:drop'));
    expect(events.indexOf('query:1:statement')).toBeGreaterThan(
      events.indexOf('query:1:create-schema'),
    );
    expect(events.at(-1)).toBe('release:1');
    expect(events.filter((event) => event.startsWith('connect:'))).toEqual(['connect:1']);
    expect(events.filter((event) => event.startsWith('release:'))).toEqual(['release:1']);
    const probe = await pool.query<{ present: string | null }>(
      `SELECT to_regclass('public.reset_probe') AS present`,
    );
    expect(probe.rows[0]?.present).toBeNull();
  });
});

describe('D-053 — destructive reset is refused before any schema change', () => {
  const url = migrationsTestDatabaseUrl();
  const name = databaseNameFromUrl(url) ?? '';

  async function refuseWithoutChange(
    policy: {
      readonly environment: 'LOCAL' | 'TEST' | 'STAGING' | 'PRODUCTION';
      readonly databaseUrl: string | undefined;
      readonly allowlist: readonly string[];
      readonly syntheticMarker: string | undefined;
    },
    message?: RegExp,
  ): Promise<readonly string[]> {
    const version = await preparedSchema();
    const captured = captureQueries(pool);
    try {
      const pending = resetSyntheticDatabase(pool, policy, provenance);
      if (message === undefined) await expect(pending).rejects.toThrow(SchemaStateError);
      else await expect(pending).rejects.toThrow(message);
    } finally {
      captured.restore();
    }
    expectNoDdl(captured.queries);
    await expectSchemaUnchanged(version);
    return captured.queries;
  }

  it('refuses a production-like URL and leaves the schema', async () => {
    const prodUrl = 'postgresql://suas:suas@prod-db.example.invalid:5432/suas_migrations_test';
    const queries = await refuseWithoutChange(
      {
        environment: 'TEST',
        databaseUrl: prodUrl,
        allowlist: ['suas_migrations_test', prodUrl],
        syntheticMarker: 'migrations_test',
      },
      /production marker/,
    );
    expect(queries.some((query) => /current_database/i.test(query))).toBe(false);
  });

  it('refuses a STAGING target and leaves the schema', async () => {
    const queries = await refuseWithoutChange(
      {
        environment: 'STAGING',
        databaseUrl: url,
        allowlist: [name],
        syntheticMarker: name,
      },
      /STAGING/,
    );
    expect(queries.some((query) => /current_database/i.test(query))).toBe(false);
  });

  it('refuses when the pool is not the authorized database and leaves the schema', async () => {
    const other = 'postgresql://suas:suas@192.0.2.1:5432/suas_migrations_test_other';
    let queries: readonly string[] = [];
    await withAmbient(
      {
        DATABASE_URL: other,
        PGHOST: undefined,
        PGPORT: undefined,
        PGUSER: undefined,
        PGPASSWORD: undefined,
        PGDATABASE: undefined,
      },
      async () => {
        queries = await refuseWithoutChange(
          {
            environment: 'TEST',
            databaseUrl: other,
            allowlist: ['suas_migrations_test_other'],
            syntheticMarker: 'migrations_test',
          },
          /checked-out connection/,
        );
      },
    );
    expect(queries.some((query) => /current_database/i.test(query))).toBe(true);
  });

  it('refuses an ambient DATABASE_URL or PGDATABASE override and leaves both schemas', async () => {
    const sharedUrl = testDatabaseUrl();
    const sharedName = databaseNameFromUrl(sharedUrl);
    const sharedPool = new Pool({ connectionString: sharedUrl, max: 1 });
    try {
      const version = await preparedSchema();
      await sharedPool.query('CREATE TABLE public.reset_ambient_probe (id int)');
      const captured = captureQueries(pool);
      const sharedCaptured = captureQueries(sharedPool);
      try {
        await withAmbient({ DATABASE_URL: sharedUrl, PGDATABASE: sharedName }, async () => {
          await expect(
            resetSyntheticDatabase(
              pool,
              {
                environment: 'TEST',
                databaseUrl: url,
                allowlist: [name],
                syntheticMarker: name,
              },
              provenance,
            ),
          ).rejects.toThrow(/DATABASE_URL does not match/);
        });
        expectNoDdl(captured.queries);
        expectNoDdl(sharedCaptured.queries);
        await expectSchemaUnchanged(version);
        const probe = await sharedPool.query<{ present: string | null }>(
          `SELECT to_regclass('public.reset_ambient_probe') AS present`,
        );
        expect(probe.rows[0]?.present).not.toBeNull();
      } finally {
        captured.restore();
        sharedCaptured.restore();
        await sharedPool.query('DROP TABLE IF EXISTS public.reset_ambient_probe');
      }
    } finally {
      await sharedPool.end();
    }
  });

  it('refuses ambient PG* overrides and leaves the schema', async () => {
    const version = await preparedSchema();
    const captured = captureQueries(pool);
    try {
      await withAmbient(
        {
          DATABASE_URL: url,
          PGHOST: 'example.invalid',
          PGPORT: '1',
          PGUSER: 'not-the-reset-user',
          PGPASSWORD: 'not-the-reset-password',
        },
        async () => {
          await expect(
            resetSyntheticDatabase(
              pool,
              {
                environment: 'TEST',
                databaseUrl: url,
                allowlist: [name],
                syntheticMarker: name,
              },
              provenance,
            ),
          ).rejects.toThrow(/PGHOST does not match/);
        },
      );
    } finally {
      captured.restore();
    }
    expectNoDdl(captured.queries);
    await expectSchemaUnchanged(version);
  });

  it('pins reset work to the checked-out client', async () => {
    const version = await preparedSchema();
    const explicit = await explicitResetUrl(url, name);
    const otherHost = explicit.includes('@127.0.0.1:') ? '192.0.2.1' : '127.0.0.1';
    const other = explicit.replace(/@[^/]+/, `@${otherHost}:5432`);
    const queries: string[] = [];
    let checkouts = 0;
    let queriesBeforeRelease = -1;
    const originalConnect = pool.connect.bind(pool);
    const originalQuery = pool.query.bind(pool);
    pool.query = () => {
      throw new Error('pool.query');
    };
    pool.connect = (async () => {
      checkouts += 1;
      if (checkouts > 1) throw new Error('second checkout');
      const client = await originalConnect();
      const originalClientQuery = client.query.bind(client);
      const originalRelease = client.release.bind(client);
      client.query = ((...args: unknown[]) => {
        const text = args[0];
        if (typeof text === 'string') queries.push(text);
        return (originalClientQuery as (...queryArgs: unknown[]) => unknown).apply(client, args);
      }) as PoolClient['query'];
      client.release = (...args: unknown[]) => {
        if (queriesBeforeRelease < 0) queriesBeforeRelease = queries.length;
        return (originalRelease as (...releaseArgs: unknown[]) => void).apply(client, args);
      };
      return client;
    }) as Pool['connect'];
    try {
      await withAmbient(
        {
          DATABASE_URL: other,
          PGHOST: undefined,
          PGPORT: undefined,
          PGUSER: undefined,
          PGPASSWORD: undefined,
          PGDATABASE: undefined,
        },
        async () => {
          await expect(
            resetSyntheticDatabase(
              pool,
              {
                environment: 'TEST',
                databaseUrl: other,
                allowlist: [name],
                syntheticMarker: name,
              },
              provenance,
            ),
          ).rejects.toThrow(/checked-out connection/);
        },
      );
    } finally {
      pool.connect = originalConnect;
      pool.query = originalQuery;
    }
    expect(checkouts).toBe(1);
    expect(queriesBeforeRelease).toBeGreaterThan(0);
    expectNoDdl(queries);
    await expectSchemaUnchanged(version);
  });

  it('refuses the same database name on a different endpoint and leaves the schema', async () => {
    const explicit = await explicitResetUrl(url, name);
    const otherHost = explicit.includes('@127.0.0.1:') ? '192.0.2.1' : '127.0.0.1';
    const other = explicit.replace(/@[^/]+/, `@${otherHost}:5432`);
    let queries: readonly string[] = [];
    await withAmbient(
      {
        DATABASE_URL: other,
        PGHOST: undefined,
        PGPORT: undefined,
        PGUSER: undefined,
        PGPASSWORD: undefined,
        PGDATABASE: undefined,
      },
      async () => {
        queries = await refuseWithoutChange(
          {
            environment: 'TEST',
            databaseUrl: other,
            allowlist: [name],
            syntheticMarker: name,
          },
          /checked-out connection/,
        );
      },
    );
    expect(queries.some((query) => /inet_server_addr/i.test(query))).toBe(true);
    expect(queries.some((query) => /current_database/i.test(query))).toBe(true);
  });

  it('refuses ambiguous reset URLs and leaves the schema', async () => {
    const formatCases = [
      `postgresql://suas:suas@127.0.0.1:5432/${name}#fragment`,
      `postgresql://suas:suas@127.0.0.1:5432/${name}?host=192.0.2.1`,
      `postgresql://suas:suas@127.0.0.1:5432/${name}?port=1`,
      `postgresql://suas:suas@127.0.0.1:5432/${name}?sslmode=disable&sslmode=require`,
      `postgresql://suas:suas@127.0.0.1:5432/${name}?application_name=reset`,
      `postgresql://suas:suas@127.0.0.1/${name}`,
      `postgresql://suas@127.0.0.1:5432/${name}`,
      `postgresql://:suas@127.0.0.1:5432/${name}`,
      `postgresql://suas:suas@:5432/${name}`,
    ];
    for (const databaseUrl of formatCases) {
      await refuseWithoutChange(
        {
          environment: 'TEST',
          databaseUrl,
          allowlist: [name, databaseUrl],
          syntheticMarker: name,
        },
        /malformed/,
      );
    }
    const hostname = `postgresql://suas:suas@localhost:5432/${name}`;
    await withAmbient(
      {
        DATABASE_URL: hostname,
        PGHOST: undefined,
        PGPORT: undefined,
        PGUSER: undefined,
        PGPASSWORD: undefined,
        PGDATABASE: undefined,
      },
      async () => {
        await refuseWithoutChange(
          {
            environment: 'TEST',
            databaseUrl: hostname,
            allowlist: [name],
            syntheticMarker: name,
          },
          /unsupported or ambiguous/,
        );
      },
    );
  });

  it.each([
    ['DATABASE_URL', { DATABASE_URL: 'postgresql://suas:suas@127.0.0.1:5432/suas_test' }],
    ['PGHOST', { PGHOST: '192.0.2.1' }],
    ['PGPORT', { PGPORT: '1' }],
    ['PGUSER', { PGUSER: 'not-the-reset-user' }],
    ['PGPASSWORD', { PGPASSWORD: 'not-the-reset-password' }],
    ['PGDATABASE', { PGDATABASE: 'not_the_reset_database' }],
  ] as const)(
    'refuses an ambient %s override and leaves the schema',
    async (variable, override) => {
      const explicit = await explicitResetUrl(url, name);
      const version = await preparedSchema();
      const captured = captureQueries(pool);
      try {
        await withAmbient(
          {
            DATABASE_URL: explicit,
            PGHOST: undefined,
            PGPORT: undefined,
            PGUSER: undefined,
            PGPASSWORD: undefined,
            PGDATABASE: undefined,
            ...clearedSession(),
            ...override,
          },
          async () => {
            await expect(
              resetSyntheticDatabase(
                pool,
                {
                  environment: 'TEST',
                  databaseUrl: explicit,
                  allowlist: [name],
                  syntheticMarker: name,
                },
                provenance,
              ),
            ).rejects.toThrow(new RegExp(`${variable} does not match`));
          },
        );
      } finally {
        captured.restore();
      }
      expectNoDdl(captured.queries);
      await expectSchemaUnchanged(version);
    },
  );

  it.each(AMBIENT_SESSION_ENV_KEYS)('refuses a set %s and runs no DDL', async (variable) => {
    const explicit = await explicitResetUrl(url, name);
    let queries: readonly string[] = [];
    await withAmbient(
      {
        DATABASE_URL: explicit,
        PGHOST: undefined,
        PGPORT: undefined,
        PGUSER: undefined,
        PGPASSWORD: undefined,
        PGDATABASE: undefined,
        ...clearedSession(),
        [variable]: 'reset-must-not-apply',
      },
      async () => {
        queries = await refuseWithoutChange(
          {
            environment: 'TEST',
            databaseUrl: explicit,
            allowlist: [name],
            syntheticMarker: name,
          },
          new RegExp(`${variable} is set`),
        );
      },
    );
    expect(queries).toEqual([]);
  });

  it('refuses a malformed URL or allowlist entry and leaves the schema', async () => {
    await refuseWithoutChange(
      {
        environment: 'TEST',
        databaseUrl: 'http://example.invalid/suas_migrations_test',
        allowlist: [name],
        syntheticMarker: name,
      },
      /malformed/,
    );
    await refuseWithoutChange(
      {
        environment: 'TEST',
        databaseUrl: url,
        allowlist: [name, 'not a name'],
        syntheticMarker: name,
      },
      /allowlist entry is malformed/,
    );
  });
});

describe('ENVIRONMENT.md §9 — reject unsafe schema states', () => {
  it('rejects a migration edited after it was applied', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    await pool.query(`UPDATE ${MIGRATIONS_TABLE} SET checksum = 'tampered' WHERE version = 1`);
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      /was modified after it was applied/,
    );
  });

  it('rejects a database ahead of this build', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    await pool.query(
      `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES (99, 'future_work', 'x')`,
    );
    await expect(runMigrations(pool, { mode: 'validate', provenance })).rejects.toThrow(
      /has no file on disk/,
    );
  });

  it('rejects a schema version the build does not expect', async () => {
    await expect(
      runMigrations(pool, { mode: 'apply', provenance, expectedSchemaVersion: 99 }),
    ).rejects.toThrow(/this build requires 99/);
  });
});

describe('off mode', () => {
  it('performs no database work', async () => {
    const result = await runMigrations(pool, { mode: 'off', provenance });
    expect(result.schemaVersion).toBe(0);
    expect(result.appliedNow).toEqual([]);

    const exists = await pool.query<{ present: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS present`,
      [MIGRATIONS_TABLE],
    );
    expect(exists.rows[0]?.present).toBe(false);
  });
});

describe('0017 request holder backfill', () => {
  /** A migrations directory holding only versions 1 to 16, to build the old shape first. */
  async function migrationsUpTo16(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'suas-migrations-'));
    const source = resolveMigrationsDir();
    for (const name of await readdir(source)) {
      if (/^\d{4}_/.test(name) && Number.parseInt(name.slice(0, 4), 10) <= 16) {
        await cp(join(source, name), join(dir, name));
      }
    }
    return dir;
  }

  async function insertRequest(
    tenantId: string,
    caseId: string,
    creator: string,
    status: string,
  ): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO service_requests
         (service_request_id, tenant_id, case_id, category, status, created_by)
       VALUES ($1, $2, $3, 'FOOD', $4::suas_service_request_status, $5)`,
      [id, tenantId, caseId, status, creator],
    );
    return id;
  }

  it('gives accepted requests their holder and leaves waiting ones open', async () => {
    const dir = await migrationsUpTo16();
    try {
      await runMigrations(pool, {
        mode: 'apply',
        provenance,
        migrationsDir: dir,
        expectedSchemaVersion: 16,
      });

      const tenantId = randomUUID();
      const person = async (county: string | null = null) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO users (user_id, tenant_id, status, county)
           VALUES ($1, $2, 'ACTIVE', $3::suas_county)`,
          [id, tenantId, county],
        );
        return id;
      };
      const [veteranA, helperA, veteranB, helperB] = await Promise.all([
        person(),
        person(),
        person(),
        person(),
      ]);
      const makeCase = async (veteran: string, status: string) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id, status)
           VALUES ($1, $2, $3, $4::suas_case_status)`,
          [id, tenantId, veteran, status],
        );
        return id;
      };
      const assign = (caseId: string, helper: string, status: string) =>
        pool.query(
          `INSERT INTO case_assignments
             (case_assignment_id, tenant_id, case_id, accepted_by_user_id, status)
           VALUES ($1, $2, $3, $4, $5::suas_case_assignment_status)`,
          [randomUUID(), tenantId, caseId, helper, status],
        );
      const thread = (requestId: string, requester: string, helper: string) =>
        pool.query(
          `INSERT INTO chat_threads
             (chat_thread_id, tenant_id, service_request_id, requester_user_id, accepted_by_user_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), tenantId, requestId, requester, helper],
        );

      // Case A is held. One request was accepted with chat, one moved past matching before
      // chat existed, one is still waiting, one was cancelled without being accepted.
      const caseA = await makeCase(veteranA, 'ACTIVE');
      await assign(caseA, helperA, 'ACTIVE');
      const accepted = await insertRequest(tenantId, caseA, veteranA, 'ACCEPTED');
      await thread(accepted, veteranA, helperA);
      const inProgress = await insertRequest(tenantId, caseA, veteranA, 'IN_PROGRESS');
      const waiting = await insertRequest(tenantId, caseA, veteranA, 'SUBMITTED');
      const cancelled = await insertRequest(tenantId, caseA, veteranA, 'CANCELLED');

      // Case B was closed and its assignment released; the chat thread still names the helper.
      const caseB = await makeCase(veteranB, 'CLOSED');
      await assign(caseB, helperB, 'RELEASED');
      const closedWithChat = await insertRequest(tenantId, caseB, veteranB, 'CLOSED');
      await thread(closedWithChat, veteranB, helperB);
      const closedNoChat = await insertRequest(tenantId, caseB, veteranB, 'CLOSED');

      const result = await runMigrations(pool, { mode: 'apply', provenance });
      expect(result.appliedNow).toEqual([
        17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33,
      ]);
      expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);

      const holders = await pool.query<{ id: string; holder: string | null }>(
        `SELECT service_request_id AS id, accepted_by_user_id AS holder FROM service_requests`,
      );
      const byId = Object.fromEntries(holders.rows.map((row) => [row.id, row.holder]));
      expect(byId).toEqual({
        [accepted]: helperA,
        [inProgress]: helperA,
        [waiting]: null,
        [cancelled]: null,
        [closedWithChat]: helperB,
        [closedNoChat]: null,
      });

      // The holder must be a user of the same tenant, and is indexed for "my requests".
      await expect(
        pool.query(
          `UPDATE service_requests SET accepted_by_user_id = $1 WHERE service_request_id = $2`,
          [randomUUID(), waiting],
        ),
      ).rejects.toThrow(/service_requests_accepted_by_fk/);
      const indexes = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE indexname = 'service_requests_accepted_by_idx'`,
      );
      expect(indexes.rowCount).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('0018 current case index', () => {
  async function insertUser(tenantId: string): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
      id,
      tenantId,
    ]);
    return id;
  }

  const insertCase = (tenantId: string, veteran: string, status: string) =>
    pool.query(
      `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id, status)
       VALUES ($1, $2, $3, $4::suas_case_status)`,
      [randomUUID(), tenantId, veteran, status],
    );

  it('lets a RESOLVED or CLOSED case sit beside a new current case, and refuses two current ones', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const tenantId = randomUUID();
    const veteran = await insertUser(tenantId);

    await insertCase(tenantId, veteran, 'CLOSED');
    await insertCase(tenantId, veteran, 'RESOLVED');
    await insertCase(tenantId, veteran, 'OPEN');

    // Any second current case is refused, in whatever status.
    for (const status of ['OPEN', 'TRIAGED', 'ASSIGNED', 'ACTIVE', 'FOLLOWUP']) {
      await expect(insertCase(tenantId, veteran, status), status).rejects.toThrow(
        /support_cases_one_active_per_veteran/,
      );
    }
    // Another Veteran is unaffected.
    await insertCase(tenantId, await insertUser(tenantId), 'OPEN');
  });
});

describe('0020 request expiry and release', () => {
  /** A migrations directory holding only versions 1 to 19, to build the old shape first. */
  async function migrationsUpTo19(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'suas-migrations-'));
    const source = resolveMigrationsDir();
    for (const name of await readdir(source)) {
      if (/^\d{4}_/.test(name) && Number.parseInt(name.slice(0, 4), 10) <= 19) {
        await cp(join(source, name), join(dir, name));
      }
    }
    return dir;
  }

  it('seeds the TTL, backfills accepted_at, and allows one live thread per request', async () => {
    const dir = await migrationsUpTo19();
    try {
      await runMigrations(pool, {
        mode: 'apply',
        provenance,
        migrationsDir: dir,
        expectedSchemaVersion: 19,
      });

      const tenantId = randomUUID();
      const person = async () => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`,
          [id, tenantId],
        );
        return id;
      };
      const [requester, helper, other] = await Promise.all([person(), person(), person()]);
      const caseId = randomUUID();
      await pool.query(
        `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id, status)
         VALUES ($1, $2, $3, 'ASSIGNED')`,
        [caseId, tenantId, requester],
      );
      const request = async (status: string) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO service_requests
             (service_request_id, tenant_id, case_id, category, status, created_by)
           VALUES ($1, $2, $3, 'FOOD', $4::suas_service_request_status, $5)`,
          [id, tenantId, caseId, status, requester],
        );
        return id;
      };
      const accepted = await request('ACCEPTED');
      const waiting = await request('SUBMITTED');
      const threadId = randomUUID();
      const threadCreatedAt = '2026-01-02T03:04:05.000Z';
      await pool.query(
        `INSERT INTO chat_threads
           (chat_thread_id, tenant_id, service_request_id, requester_user_id,
            accepted_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [threadId, tenantId, accepted, requester, helper, threadCreatedAt],
      );

      const result = await runMigrations(pool, { mode: 'apply', provenance });
      expect(result.appliedNow).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33]);
      expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);

      const setting = await pool.query<{ value: unknown }>(
        `SELECT value FROM app_settings WHERE setting_key = 'request_expiry_hours'`,
      );
      expect(setting.rows[0]?.value).toBe(72);

      const accepts = await pool.query<{ id: string; accepted_at: Date | null }>(
        `SELECT service_request_id AS id, accepted_at FROM service_requests`,
      );
      const byId = Object.fromEntries(accepts.rows.map((row) => [row.id, row.accepted_at]));
      expect(byId[accepted]?.toISOString()).toBe(threadCreatedAt);
      expect(byId[waiting]).toBeNull();

      const insertThread = () =>
        pool.query(
          `INSERT INTO chat_threads
             (chat_thread_id, tenant_id, service_request_id, requester_user_id, accepted_by_user_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), tenantId, accepted, requester, other],
        );
      // A second live thread is refused; once the first is released, a new one is allowed.
      await expect(insertThread()).rejects.toThrow(/chat_threads_one_live_per_request_idx/);
      await pool.query(`UPDATE chat_threads SET released_at = now() WHERE chat_thread_id = $1`, [
        threadId,
      ]);
      await insertThread();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('0021 resource contacts and area', () => {
  /** A migrations directory holding only versions 1 to 20, to build the old shape first. */
  async function migrationsUpTo20(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'suas-migrations-'));
    const source = resolveMigrationsDir();
    for (const name of await readdir(source)) {
      if (/^\d{4}_/.test(name) && Number.parseInt(name.slice(0, 4), 10) <= 20) {
        await cp(join(source, name), join(dir, name));
      }
    }
    return dir;
  }

  it('backfills the list from the single contact and bounds the list and the area', async () => {
    const dir = await migrationsUpTo20();
    try {
      await runMigrations(pool, {
        mode: 'apply',
        provenance,
        migrationsDir: dir,
        expectedSchemaVersion: 20,
      });

      const tenantId = randomUUID();
      const resource = async (contact: string | null, kind: string | null) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO resources
             (resource_id, tenant_id, service_name, category, contact_method, contact_method_kind)
           VALUES ($1, $2, 'Pantry', 'FOOD', $3, $4)`,
          [id, tenantId, contact, kind],
        );
        return id;
      };
      const draft = async (contact: string | null, kind: string | null) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO resource_drafts
             (resource_draft_id, tenant_id, source_url, service_name, category,
              contact_method, contact_method_kind)
           VALUES ($1, $2, 'https://source.example.invalid', 'Pantry', 'FOOD', $3, $4)`,
          [id, tenantId, contact, kind],
        );
        return id;
      };
      const withKind = await resource('408-555-0100', 'PHONE');
      const noKind = await resource('front desk', null);
      const noContact = await resource(null, null);
      const draftWithKind = await draft('help@pantry.example.invalid', 'EMAIL');
      const draftNoContact = await draft(null, null);

      const result = await runMigrations(pool, { mode: 'apply', provenance });
      expect(result.appliedNow).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33]);
      expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);

      const read = async (table: string, key: string, id: string) => {
        const row = await pool.query<{ contacts: unknown; area: string | null }>(
          `SELECT contacts, area FROM ${table} WHERE ${key} = $1`,
          [id],
        );
        return row.rows[0];
      };
      expect(await read('resources', 'resource_id', withKind)).toEqual({
        contacts: [{ kind: 'PHONE', value: '408-555-0100' }],
        area: null,
      });
      expect((await read('resources', 'resource_id', noKind))?.contacts).toEqual([
        { kind: 'FREEFORM', value: 'front desk' },
      ]);
      expect((await read('resources', 'resource_id', noContact))?.contacts).toEqual([]);
      expect((await read('resource_drafts', 'resource_draft_id', draftWithKind))?.contacts).toEqual(
        [{ kind: 'EMAIL', value: 'help@pantry.example.invalid' }],
      );
      expect(
        (await read('resource_drafts', 'resource_draft_id', draftNoContact))?.contacts,
      ).toEqual([]);

      const entry = (n: number) => ({ kind: 'PHONE', value: `408-555-010${n}` });
      const setContacts = (table: string, key: string, id: string, value: unknown) =>
        pool.query(`UPDATE ${table} SET contacts = $2::jsonb WHERE ${key} = $1`, [
          id,
          JSON.stringify(value),
        ]);
      const setArea = (table: string, key: string, id: string, area: string) =>
        pool.query(`UPDATE ${table} SET area = $2 WHERE ${key} = $1`, [id, area]);

      for (const [table, key, id] of [
        ['resources', 'resource_id', withKind],
        ['resource_drafts', 'resource_draft_id', draftWithKind],
      ] as const) {
        await setContacts(table, key, id, [entry(1), entry(2), entry(3)]);
        await expect(setContacts(table, key, id, [1, 2, 3, 4].map(entry))).rejects.toThrow(
          /_contacts_check/,
        );
        await expect(setContacts(table, key, id, { kind: 'PHONE' })).rejects.toThrow(
          /_contacts_check/,
        );
        await setArea(table, key, id, 'x'.repeat(80));
        await expect(setArea(table, key, id, 'x'.repeat(81))).rejects.toThrow(/_area_check/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// suas-specs #72 R9.1 (released in 0.10.0): a VA confirmation row keeps only bounded result fields;
// 0023 adds the review fixes (identity binding, idempotency, one pending attempt).
describe('0022 and 0023 VA veteran confirmation', () => {
  it('admits each confirmation result and bounds the environment and failure class', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const tenantId = randomUUID();
    const userId = randomUUID();
    await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
      userId,
      tenantId,
    ]);
    const insert = (
      status: string,
      reason: string | null,
      environment: string | null,
      failureClass: string | null,
    ) =>
      pool.query(
        `INSERT INTO veteran_verifications
           (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
            verified_at, not_confirmed_reason, provider_environment, projection_id,
            failure_class, settled_at)
         VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', $4::suas_veteran_verification_status, 'VA',
                 'test', CASE WHEN $4 = 'VERIFIED' THEN now() END,
                 $5::suas_va_not_confirmed_reason, $6, 'VA_CONFIRMATION_V1_REQUIRED_ONLY', $7,
                 now())`,
        [randomUUID(), tenantId, userId, status, reason, environment, failureClass],
      );

    await expect(insert('VERIFIED', null, 'SANDBOX', null)).rejects.toThrow(
      /veteran_verifications_verified_identity_check/,
    );
    await insert('NOT_CONFIRMED', 'NOT_TITLE_38', 'NONE', null);
    await insert('NOT_CONFIRMED', 'PERSON_NOT_FOUND', 'SANDBOX', 'REQUEST_INVALID');
    await insert('UNAVAILABLE', 'ERROR', 'SANDBOX', 'PROVIDER_UNAVAILABLE');
    await insert('UNAVAILABLE', null, null, 'TIMEOUT');

    await expect(insert('UNAVAILABLE', null, 'STAGING', null)).rejects.toThrow(
      /veteran_verifications_provider_environment_check/,
    );
    await expect(insert('UNAVAILABLE', null, 'SANDBOX', 'SOMETHING_ELSE')).rejects.toThrow(
      /veteran_verifications_failure_class_check/,
    );
    // A VA NOT_CONFIRMED result still needs its VA reason (0014).
    await expect(insert('NOT_CONFIRMED', null, 'SANDBOX', null)).rejects.toThrow(
      /veteran_verifications_not_confirmed_reason_check/,
    );
  });

  it('pairs each hash with its key id, allows one pending attempt and one verified identity', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const tenantId = randomUUID();
    const person = async () => {
      const userId = randomUUID();
      await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
        userId,
        tenantId,
      ]);
      return userId;
    };
    const insert = (
      userId: string,
      status: string,
      hash: { identity?: [string | null, string | null]; fingerprint?: [string, string | null] },
    ) =>
      pool.query(
        `INSERT INTO veteran_verifications
           (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
            verified_at, not_confirmed_reason, settled_at, identity_hash, identity_key_id,
            request_fingerprint, fingerprint_key_id)
         VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', $4::suas_veteran_verification_status, 'VA',
                 'test', CASE WHEN $4 = 'VERIFIED' THEN now() END,
                 CASE WHEN $4 = 'NOT_CONFIRMED' THEN 'PERSON_NOT_FOUND'::suas_va_not_confirmed_reason END,
                 CASE WHEN $4 <> 'PENDING' THEN now() END, $5, $6, $7, $8)`,
        [
          randomUUID(),
          tenantId,
          userId,
          status,
          hash.identity?.[0] ?? null,
          hash.identity?.[1] ?? null,
          hash.fingerprint?.[0] ?? null,
          hash.fingerprint?.[1] ?? null,
        ],
      );

    const first = await person();
    await expect(insert(first, 'NOT_CONFIRMED', { identity: ['h1', null] })).rejects.toThrow(
      /veteran_verifications_identity_key_check/,
    );
    await expect(insert(first, 'PENDING', { fingerprint: ['f1', null] })).rejects.toThrow(
      /veteran_verifications_fingerprint_key_check/,
    );

    await insert(first, 'PENDING', { fingerprint: ['f1', 'k1'] });
    await expect(insert(first, 'PENDING', { fingerprint: ['f2', 'k1'] })).rejects.toThrow(
      /veteran_verifications_one_pending_va_key/,
    );

    await insert(first, 'VERIFIED', { identity: ['h1', 'k1'] });
    const second = await person();
    // The same identity may be NOT_CONFIRMED on another account, never VERIFIED twice.
    await insert(second, 'NOT_CONFIRMED', { identity: ['h1', 'k1'] });
    await expect(insert(second, 'VERIFIED', { identity: ['h1', 'k1'] })).rejects.toThrow(
      /veteran_verifications_verified_identity_key/,
    );

    // A revocation frees the identity: the hash is cleared and another account may verify it.
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version)
       VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'REVOKED', 'SUAS', 'test')`,
      [randomUUID(), tenantId, first],
    );
    const released = await pool.query<{ identity_hash: string | null; released: boolean }>(
      `SELECT identity_hash, identity_released_at IS NOT NULL AS released
         FROM veteran_verifications
        WHERE user_id = $1 AND status = 'VERIFIED'`,
      [first],
    );
    expect(released.rows).toEqual([{ identity_hash: null, released: true }]);
    await insert(second, 'VERIFIED', { identity: ['h1', 'k1'] });

    // So does deleting the account, which also clears the hash from its other VA rows.
    await insert(second, 'NOT_CONFIRMED', { identity: ['h2', 'k1'] });
    await pool.query(`UPDATE users SET deleted_at = now() WHERE user_id = $1`, [second]);
    const deleted = await pool.query<{ status: string; hashed: boolean; released: boolean }>(
      `SELECT status, identity_hash IS NOT NULL OR identity_key_id IS NOT NULL AS hashed,
              identity_released_at IS NOT NULL AS released
         FROM veteran_verifications WHERE user_id = $1 ORDER BY status`,
      [second],
    );
    expect(deleted.rows).toEqual([
      { status: 'VERIFIED', hashed: false, released: true },
      { status: 'NOT_CONFIRMED', hashed: false, released: true },
      { status: 'NOT_CONFIRMED', hashed: false, released: true },
    ]);
    await insert(await person(), 'VERIFIED', { identity: ['h1', 'k1'] });
  });
});

describe('0028 helper approval, no backfill (option C)', () => {
  /** A migrations directory holding only versions 1 to 27, to build the old shape first. */
  async function migrationsUpTo27(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'suas-migrations-'));
    const source = resolveMigrationsDir();
    for (const name of await readdir(source)) {
      if (/^\d{4}_/.test(name) && Number.parseInt(name.slice(0, 4), 10) <= 27) {
        await cp(join(source, name), join(dir, name));
      }
    }
    return dir;
  }

  const LEGACY_STATUSES = [
    'ACCEPTED',
    'IN_PROGRESS',
    'FULFILLED',
    'CONFIRMED',
    'CLOSED',
    'ESCALATED',
    'CANCELLED',
  ] as const;

  /**
   * One request held in each status at schema 27, accepted `acceptedAt`, plus one released back
   * to SUBMITTED with no holder (UNHELD), then 0028 applied. Returns the request ids by status.
   */
  async function legacyHoldsThroughMigration(
    acceptedAt: string,
  ): Promise<Record<(typeof LEGACY_STATUSES)[number] | 'UNHELD', string>> {
    const dir = await migrationsUpTo27();
    try {
      await runMigrations(pool, {
        mode: 'apply',
        provenance,
        migrationsDir: dir,
        expectedSchemaVersion: 27,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const tenantId = randomUUID();
    const person = async () => {
      const id = randomUUID();
      await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
        id,
        tenantId,
      ]);
      return id;
    };
    const [requester, helper] = [await person(), await person()];
    const caseId = randomUUID();
    await pool.query(
      `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id, status)
       VALUES ($1, $2, $3, 'ASSIGNED')`,
      [caseId, tenantId, requester],
    );
    const ids = {} as Record<(typeof LEGACY_STATUSES)[number] | 'UNHELD', string>;
    const insert = (id: string, status: string, holder: string | null, at: string | null) =>
      pool.query(
        `INSERT INTO service_requests
           (service_request_id, tenant_id, case_id, category, status, created_by,
            accepted_by_user_id, accepted_at)
         VALUES ($1, $2, $3, 'FOOD', $4::suas_service_request_status, $5, $6, $7)`,
        [id, tenantId, caseId, status, requester, holder, at],
      );
    for (const status of LEGACY_STATUSES) {
      ids[status] = randomUUID();
      await insert(ids[status], status, helper, acceptedAt);
    }
    ids.UNHELD = randomUUID();
    await insert(ids.UNHELD, 'SUBMITTED', null, null);

    const result = await runMigrations(pool, { mode: 'apply', provenance });
    expect(result.appliedNow).toEqual([28, 29, 30, 31, 32, 33]);
    return ids;
  }

  // The owner's review on #391 chose option C: no hold that predates 0028 counts as approved.
  it('leaves every hold that predates it unapproved, in every status', async () => {
    const ids = await legacyHoldsThroughMigration('2026-01-02T03:04:05.000Z');

    const rows = await pool.query<{ id: string; approved: Date | null }>(
      `SELECT service_request_id AS id, helper_approved_at AS approved
         FROM service_requests WHERE service_request_id = ANY($1)`,
      [Object.values(ids)],
    );
    expect(rows.rows).toHaveLength(LEGACY_STATUSES.length + 1);
    for (const row of rows.rows) expect(row.approved).toBeNull();
  });

  // The one rule 0028 adds: an approval needs a holder, so clearing the holder must clear it too.
  it('refuses an approval on a request with no holder', async () => {
    const ids = await legacyHoldsThroughMigration('2026-01-02T03:04:05.000Z');
    const setApproval = (id: string, clearHolder: boolean) =>
      pool.query(
        `UPDATE service_requests SET helper_approved_at = now()
           ${clearHolder ? ', accepted_by_user_id = NULL' : ''}
         WHERE service_request_id = $1`,
        [id],
      );
    const refused = { constraint: 'service_requests_helper_approved_needs_holder' };

    await expect(setApproval(ids.UNHELD, false)).rejects.toMatchObject(refused);
    await expect(setApproval(ids.ACCEPTED, false)).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        'UPDATE service_requests SET accepted_by_user_id = NULL WHERE service_request_id = $1',
        [ids.ACCEPTED],
      ),
    ).rejects.toMatchObject(refused);
    await expect(setApproval(ids.IN_PROGRESS, true)).rejects.toMatchObject(refused);
  });

  // A hold accepted long before the deploy is released by the first sweep, not left waiting.
  it('lets the first timeout sweep release a legacy ACCEPTED hold accepted over 24 hours ago', async () => {
    const ids = await legacyHoldsThroughMigration('2026-01-02T03:04:05.000Z');

    const swept = await releaseUnapprovedHelpers(pool);
    expect(swept.released.map((item) => item.serviceRequestId)).toEqual([ids.ACCEPTED]);

    const rows = await pool.query<{ id: string; status: string; holder: string | null }>(
      `SELECT service_request_id AS id, status, accepted_by_user_id AS holder
         FROM service_requests WHERE service_request_id = ANY($1)`,
      [Object.values(ids)],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(ids.ACCEPTED)).toMatchObject({ status: 'SUBMITTED', holder: null });
    // Only ACCEPTED times out; every later hold keeps its status and holder.
    for (const status of LEGACY_STATUSES.filter((each) => each !== 'ACCEPTED')) {
      expect(byId.get(ids[status])).toMatchObject({ status });
      expect(byId.get(ids[status])?.holder).not.toBeNull();
    }
  });
});

describe('0024 licence reviews', () => {
  const setUpPerson = async (tenantId: string) => {
    const userId = randomUUID();
    await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
      userId,
      tenantId,
    ]);
    const attemptId = randomUUID();
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
          not_confirmed_reason, settled_at)
       VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'NOT_CONFIRMED', 'SUAS', 'test',
               'PERSON_NOT_FOUND', now())`,
      [attemptId, tenantId, userId],
    );
    return { userId, attemptId };
  };

  it('keeps fingerprints and images only where §2.3 allows, and two different admins', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const tenantId = randomUUID();
    const person = () => setUpPerson(tenantId);
    const admin = randomUUID();
    const other = randomUUID();
    const insert = (
      who: { userId: string; attemptId: string },
      columns: Record<string, unknown>,
    ) => {
      const names = Object.keys(columns);
      const params = names.map((_, index) => `$${index + 5}`).join(', ');
      return pool.query(
        `INSERT INTO veteran_licence_reviews
           (review_id, tenant_id, user_id, va_attempt_id, notice_version, ${names.join(', ')})
         VALUES ($1, $2, $3, $4, 'licence-notice-v1', ${params})`,
        [randomUUID(), tenantId, who.userId, who.attemptId, ...Object.values(columns)],
      );
    };
    const approved = (fingerprint: string | null, confirmer = other) => ({
      status: 'APPROVED',
      licence_fingerprint: fingerprint,
      licence_fingerprint_key_id: fingerprint === null ? null : 'k1',
      approved_by: admin,
      approved_at: new Date(),
      selfie_matches: true,
      security_features_present: true,
      whole_card: true,
      confirmed_by: confirmer,
      confirmed_at: new Date(),
      confirm_selfie_matches: true,
      confirm_security_features_present: true,
      confirm_whole_card: true,
      decided_at: new Date(),
    });
    const declined = { status: 'DECLINED', decline_reason: 'OTHER', decided_at: new Date() };

    await insert(await person(), approved('fp-1'));
    // One approved licence per tenant, confirmed by a different admin.
    await expect(insert(await person(), approved('fp-1'))).rejects.toThrow(
      /veteran_licence_reviews_fingerprint_approved_key/,
    );
    await expect(insert(await person(), approved('fp-2', admin))).rejects.toThrow(
      /veteran_licence_reviews_two_admins_check/,
    );
    // An approval keeps its fingerprint; a decline does not.
    await expect(insert(await person(), approved(null))).rejects.toThrow(
      /veteran_licence_reviews_approved_fingerprint_check/,
    );
    await expect(
      insert(await person(), {
        ...declined,
        licence_fingerprint: 'fp-3',
        licence_fingerprint_key_id: 'k1',
      }),
    ).rejects.toThrow(/veteran_licence_reviews_closed_fingerprint_check/);
    // A decided row holds no image key; only an UNREADABLE row has a failure class.
    await expect(
      insert(await person(), { ...declined, selfie_key: 'licence-reviews/x/selfie.jpg' }),
    ).rejects.toThrow(/veteran_licence_reviews_decided_cleared_check/);
    await expect(
      insert(await person(), { status: 'READING', failure_class: 'PHOTOS_GONE' }),
    ).rejects.toThrow(/veteran_licence_reviews_failure_class_status_check/);
    // One open review per person.
    const open = await person();
    await insert(open, { status: 'READING' });
    await expect(insert(open, { status: 'AWAITING_REVIEW' })).rejects.toThrow(
      /veteran_licence_reviews_one_open_key/,
    );
  });

  it('closes an open review when the person is revoked or deleted', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    const tenantId = randomUUID();
    const withOpenReview = async () => {
      const who = await setUpPerson(tenantId);
      const reviewId = randomUUID();
      await pool.query(
        `INSERT INTO veteran_licence_reviews
           (review_id, tenant_id, user_id, va_attempt_id, notice_version, status, front_key,
            back_key, selfie_key, licence_fingerprint, licence_fingerprint_key_id)
         VALUES ($1, $2, $3, $4, 'licence-notice-v1', 'READING', 'f', 'b', 's', 'fp', 'k1')`,
        [reviewId, tenantId, who.userId, who.attemptId],
      );
      return { userId: who.userId, reviewId };
    };
    const read = async (reviewId: string) => {
      const result = await pool.query(
        `SELECT status, decline_reason, selfie_key, licence_fingerprint
           FROM veteran_licence_reviews WHERE review_id = $1`,
        [reviewId],
      );
      return result.rows[0] as Record<string, unknown>;
    };
    const closeJobs = async (reviewId: string) =>
      (
        await pool.query(
          `SELECT 1 FROM job_outbox
            WHERE job_type = 'licence.close' AND payload->>'review_id' = $1`,
          [reviewId],
        )
      ).rowCount;

    const revoked = await withOpenReview();
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version)
       VALUES ($1, $2, $3, 'MANUAL_REVIEW', 'REVOKED', 'SUAS', 'test')`,
      [randomUUID(), tenantId, revoked.userId],
    );
    expect(await read(revoked.reviewId)).toEqual({
      status: 'DECLINED',
      decline_reason: 'OTHER',
      selfie_key: null,
      licence_fingerprint: null,
    });
    expect(await closeJobs(revoked.reviewId)).toBe(1);

    const deleted = await withOpenReview();
    await pool.query(`UPDATE users SET deleted_at = now() WHERE user_id = $1`, [deleted.userId]);
    expect((await read(deleted.reviewId)).status).toBe('DECLINED');
    expect(await closeJobs(deleted.reviewId)).toBe(1);

    // A REVIEW_ERROR revoke's MANUAL_REVIEW NOT_CONFIRMED row needs no VA reason.
    await pool.query(
      `INSERT INTO veteran_verifications
         (verification_id, tenant_id, user_id, method, status, source, source_contract_version,
          settled_at)
       VALUES ($1, $2, $3, 'MANUAL_REVIEW', 'NOT_CONFIRMED', 'SUAS', 'test', now())`,
      [randomUUID(), tenantId, revoked.userId],
    );
  });
});

describe('0030 draft model fields and suas_safe_date', () => {
  it('adds a nullable model_fields and reads only a real YYYY-MM-DD date', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
    const column = await pool.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'service_request_drafts' AND column_name = 'model_fields'`,
    );
    expect(column.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES' }]);

    const read = await pool.query<Record<string, string | null>>(
      `SELECT suas_safe_date('2026-12-24')::text AS real, suas_safe_date('2026-02-30') AS impossible,
              suas_safe_date('nonsense') AS words, suas_safe_date('2026-12-24T00:00') AS stamp,
              suas_safe_date(NULL) AS missing`,
    );
    expect(read.rows[0]).toEqual({
      real: '2026-12-24',
      impossible: null,
      words: null,
      stamp: null,
      missing: null,
    });
    // PUBLIC keeps EXECUTE on a new function, so the app role needs no grant (R21.9(b)).
    const execute = await pool.query(
      `SELECT has_function_privilege('public', 'suas_safe_date(text)', 'EXECUTE') AS ok`,
    );
    expect(execute.rows).toEqual([{ ok: true }]);
  });
});

describe('0031 helper preferences', () => {
  it('keeps one row per person, limited to the four categories and the six slots', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
    const tenantId = randomUUID();
    const userId = randomUUID();
    await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
      userId,
      tenantId,
    ]);
    const save = (slots: string[]) =>
      pool.query(
        `INSERT INTO helper_preferences (tenant_id, user_id, categories, slots)
         VALUES ($1, $2, ARRAY['FOOD']::suas_service_category[], $3::text[])`,
        [tenantId, userId, slots],
      );
    await expect(save(['WEEKDAY_NIGHT'])).rejects.toThrow(/helper_preferences_slots_check/);
    await save(['WEEKDAY_EVENING', 'WEEKEND_MORNING']);
    await expect(save([])).rejects.toThrow(/helper_preferences_pkey/);
    // A person who does not exist in this tenant has no preferences.
    await expect(
      pool.query(`INSERT INTO helper_preferences (tenant_id, user_id) VALUES ($1, $2)`, [
        randomUUID(),
        userId,
      ]),
    ).rejects.toThrow(/foreign key/);
    const row = await pool.query(
      `SELECT categories::text[] AS categories, slots, updated_at IS NOT NULL AS stamped
         FROM helper_preferences WHERE user_id = $1`,
      [userId],
    );
    expect(row.rows).toEqual([
      { categories: ['FOOD'], slots: ['WEEKDAY_EVENING', 'WEEKEND_MORNING'], stamped: true },
    ]);
  });
});

describe('0032 request outcomes', () => {
  it('keeps a thank-you only with YES or PARTLY, 1 to 280 characters', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
    const tenantId = randomUUID();
    const [requester, helper, caseId, requestId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    for (const userId of [requester, helper]) {
      await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
        userId,
        tenantId,
      ]);
    }
    await pool.query(
      `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id) VALUES ($1, $2, $3)`,
      [caseId, tenantId, requester],
    );
    await pool.query(
      `INSERT INTO service_requests
         (service_request_id, tenant_id, case_id, category, status, created_by)
       VALUES ($1, $2, $3, 'FOOD', 'FULFILLED', $4)`,
      [requestId, tenantId, caseId, requester],
    );
    const answer = (value: string, thanks: string | null) =>
      pool.query(
        `INSERT INTO request_outcomes
           (outcome_id, tenant_id, service_request_id, answer, thanks, answered_by, helper_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), tenantId, requestId, value, thanks, requester, helper],
      );
    await expect(answer('NO', 'thanks')).rejects.toThrow(/request_outcomes_thanks_check/);
    await expect(answer('YES', '')).rejects.toThrow(/request_outcomes_thanks_check/);
    await expect(answer('YES', 'x'.repeat(281))).rejects.toThrow(/request_outcomes_thanks_check/);
    await expect(answer('MAYBE', null)).rejects.toThrow(/request_outcomes_answer_check/);
    await answer('NO', null);
    await answer('PARTLY', 'x'.repeat(280));
    const rows = await pool.query(
      `SELECT answer, char_length(thanks) AS length FROM request_outcomes
        WHERE service_request_id = $1 ORDER BY answer`,
      [requestId],
    );
    expect(rows.rows).toEqual([
      { answer: 'NO', length: null },
      { answer: 'PARTLY', length: 280 },
    ]);
  });
});

describe('0033 blocks and reports', () => {
  it('keeps one block per pair, never of yourself, and checks the report reason, note and status', async () => {
    await runMigrations(pool, { mode: 'apply', provenance });
    expect(await readSchemaVersion(pool)).toBe(EXPECTED_SCHEMA_VERSION);
    const tenantId = randomUUID();
    const [a, b] = [randomUUID(), randomUUID()];
    for (const userId of [a, b]) {
      await pool.query(`INSERT INTO users (user_id, tenant_id, status) VALUES ($1, $2, 'ACTIVE')`, [
        userId,
        tenantId,
      ]);
    }
    const block = (blocker: string, blocked: string) =>
      pool.query(
        `INSERT INTO user_blocks (block_id, tenant_id, blocker_user_id, blocked_user_id)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), tenantId, blocker, blocked],
      );
    await block(a, b);
    await expect(block(a, b)).rejects.toThrow(/user_blocks_pair_key/);
    await expect(block(a, a)).rejects.toThrow(/user_blocks_not_self/);
    await block(b, a);

    const caseId = randomUUID();
    const requestId = randomUUID();
    await pool.query(
      `INSERT INTO support_cases (case_id, tenant_id, veteran_user_id, status) VALUES ($1, $2, $3, 'OPEN')`,
      [caseId, tenantId, a],
    );
    await pool.query(
      `INSERT INTO service_requests (service_request_id, tenant_id, case_id, category, status, created_by)
       VALUES ($1, $2, $3, 'FOOD', 'SUBMITTED', $4)`,
      [requestId, tenantId, caseId, a],
    );
    const report = (fields: { reason?: string; note?: string | null; copy?: string | null }) =>
      pool.query(
        `INSERT INTO user_reports
           (report_id, tenant_id, reporter_user_id, reported_user_id, service_request_id, reason,
            note, message_copy)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          randomUUID(),
          tenantId,
          b,
          a,
          requestId,
          fields.reason ?? 'OTHER',
          fields.note === undefined ? 'note' : fields.note,
          fields.copy ?? null,
        ],
      );
    await expect(report({ reason: 'RUDE' })).rejects.toThrow(/user_reports_reason_check/);
    await expect(report({ note: '' })).rejects.toThrow(/user_reports_note_check/);
    await expect(report({ note: 'x'.repeat(501) })).rejects.toThrow(/user_reports_note_check/);
    await expect(report({ copy: 'text' })).rejects.toThrow(/user_reports_copy_needs_message/);
    await report({ note: 'x'.repeat(500) });
    // A deleted reporter's note is cleared, so a null note is allowed.
    await report({ note: null });
    await expect(
      pool.query(`UPDATE user_reports SET status = 'DISMISSED' WHERE reporter_user_id = $1`, [b]),
    ).rejects.toThrow(/user_reports_dismissed_at_check/);
  });
});

describe('previous baseline versus this build', () => {
  // migrations/ at 823fc7e5b2933ec0e045e397ad747507e9b805fd, vendored so a
  // depth-1 checkout (actions/checkout default) still has the bytes. git
  // ls-tree of that commit fails there with "fatal: not a tree object".
  const previousBaselineDir = fileURLToPath(
    new URL('../fixtures/old-baseline-823fc7e/migrations', import.meta.url),
  );

  it('stops with SchemaStateError when 0001-0014 from that baseline are already applied, and does not drop the schema', async () => {
    const fileNames = (await readdir(previousBaselineDir))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    expect(fileNames).toEqual([
      '0001_baseline.sql',
      '0002_event_idempotency_kernel.sql',
      '0003_identity_tenancy.sql',
      '0004_consent_privacy.sql',
      '0005_coordination.sql',
      '0006_followup_settlement.sql',
      '0007_resources_fulfillment.sql',
      '0008_notifications.sql',
      '0009_checkins_signals.sql',
      '0010_notification_subject.sql',
      '0011_resource_contact_method_kind.sql',
      '0012_job_outbox.sql',
      '0013_pilot_data_operations.sql',
      '0014_va_sandbox_oauth_evidence.sql',
    ]);
    await ensureMigrationsTable(pool);
    for (const fileName of fileNames) {
      const sql = await readFile(join(previousBaselineDir, fileName), 'utf8');
      await pool.query(sql);
      const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(fileName);
      if (match === null) throw new Error(`unexpected migration name ${fileName}`);
      await pool.query(
        `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
        [Number(match[1]), match[2], checksumOf(sql)],
      );
    }
    await pool.query('CREATE TABLE public.old_baseline_sentinel (id int)');

    const refusal = runMigrations(pool, { mode: 'apply', provenance });
    await expect(refusal).rejects.toBeInstanceOf(SchemaStateError);
    await expect(refusal).rejects.toThrow(/modified after it was applied/);
    const sentinel = await pool.query<{ present: string | null }>(
      `SELECT to_regclass('public.old_baseline_sentinel') AS present`,
    );
    expect(sentinel.rows[0]?.present).not.toBeNull();
  });
});
