/**
 * R21.5 (SUAS-specs 0.14.0): the migrate Lambda's `retire-staging-fixtures` action removes the
 * seeded fixture Resources and soft-deletes the fixture principals and publisher, once, audited.
 */

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { handler } from '../../src/aws/migrate-lambda.js';
import { createSession } from '../../src/auth/index.js';
import { createUser } from '../../src/identity/users.js';
import { PUBLISHER_EMAIL } from '../../src/staging/fixture-seed.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { createPerson } from '../helpers/actors.js';
import { createTestPool, resetKernelTables } from '../helpers/db.js';
import { TEST_SESSION_SECRET, testDatabaseUrl, validEnv } from '../helpers/env.js';

const pool: Pool = createTestPool();
/** A TEST API on the same database, to read the directory the way a person does. */
let api: StartedApp;

beforeAll(async () => {
  api = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
});

beforeEach(() => resetKernelTables(pool));
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await resetKernelTables(pool);
  await api.close();
  await pool.end();
});

function useEnv(overrides: Record<string, string>): void {
  for (const [key, value] of Object.entries(validEnv(overrides))) {
    if (value !== undefined) vi.stubEnv(key, value);
  }
}

function stagingFor(tenantId: string, userIds: readonly string[], earlyAccess: string): void {
  useEnv({
    SUAS_ENV: 'STAGING',
    SUAS_PUBLIC_SIGN_UP: 'disabled',
    SUAS_ID_VERIFICATION_MODE: 'disabled',
    SUAS_STAGING_FIXTURE_REGISTRY: userIds.map((id) => `${tenantId}:${id}`).join(','),
    SUAS_EARLY_ACCESS: earlyAccess,
  });
}

/** Seed the fixtures the way R11.5 did, then a session for each registry user. */
async function seeded(tenantId: string, userIds: readonly string[]): Promise<void> {
  stagingFor(tenantId, userIds, 'disabled');
  await handler({
    action: 'seed-staging-fixtures',
    fixtures: userIds.map((id) => ({ user_id: id, email: syntheticEmail(`fx-${id.slice(0, 8)}`) })),
  });
  for (const userId of userIds)
    await createSession(pool, TEST_SESSION_SECRET, { tenantId, userId });
}

/** Resource ids a verified person in `tenantId` sees in the list, a filtered search and by id. */
async function visibleResources(tenantId: string, ids: readonly string[]) {
  const person = await createPerson(api, { tenantId, label: 'reader', verified: true });
  const get = (url: string) =>
    api.server.inject({ method: 'GET', url: `/api/v0${url}`, headers: person.headers });
  const listed = (await get('/resources?limit=100')).json().resources as { resource_id: string }[];
  const searched = (await get('/resources?category=FOOD&county=SANTA_CLARA')).json().resources as {
    resource_id: string;
  }[];
  const byId = [];
  for (const id of ids) if ((await get(`/resources/${id}`)).statusCode === 200) byId.push(id);
  return {
    listed: listed.map((row) => row.resource_id),
    searched: searched.map((row) => row.resource_id),
    byId,
  };
}

const count = async (sql: string, values: unknown[] = []) =>
  Number((await pool.query<{ n: string }>(sql, values)).rows[0]?.n);

describe('retire-staging-fixtures', () => {
  it('retires the four Resources, the principals and the publisher once, auditing each', async () => {
    const tenantId = randomUUID();
    const fixtures = [randomUUID(), randomUUID()];
    await seeded(tenantId, fixtures);
    const realUser = randomUUID();
    await createUser(pool, {
      userId: realUser,
      tenantId,
      email: syntheticEmail('early-access-user'),
      status: 'ACTIVE',
    });
    expect(await count('SELECT count(*) AS n FROM resources')).toBe(4);
    const resourceIds = (
      await pool.query<{ id: string }>('SELECT resource_id::text AS id FROM resources')
    ).rows.map((row) => row.id);
    const before = await visibleResources(tenantId, resourceIds);
    expect(before.listed).toHaveLength(4);
    expect(before.searched).toHaveLength(1);
    expect(before.byId).toHaveLength(4);
    const auditsBefore = await count('SELECT count(*) AS n FROM audit_events');

    stagingFor(tenantId, fixtures, 'enabled');
    expect(await handler({ action: 'retire-staging-fixtures' })).toEqual({
      action: 'retire-staging-fixtures',
      environment: 'STAGING',
      resources_retired: 4,
      principals_retired: 3,
    });

    expect(await count('SELECT count(*) AS n FROM resources')).toBe(0);
    expect(await visibleResources(tenantId, resourceIds)).toEqual({
      listed: [],
      searched: [],
      byId: [],
    });
    expect(
      await count(`SELECT count(*) AS n FROM resource_drafts WHERE status = 'PUBLISHED'`),
    ).toBe(0);
    const retired = await pool.query<{ user_id: string; email: string | null; status: string }>(
      `SELECT user_id, email, status FROM users WHERE deleted_at IS NOT NULL ORDER BY user_id`,
    );
    expect(retired.rows).toHaveLength(3);
    for (const row of retired.rows) expect(row).toMatchObject({ email: null, status: 'REVOKED' });
    expect(retired.rows.map((row) => row.user_id)).toEqual(expect.arrayContaining(fixtures));
    expect(retired.rows.map((row) => row.user_id)).not.toContain(realUser);
    expect(
      await count(`SELECT count(*) AS n FROM users WHERE lower(email) = lower($1)`, [
        PUBLISHER_EMAIL,
      ]),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*) AS n FROM sessions WHERE revoked_at IS NULL AND user_id = ANY($1)',
        [fixtures],
      ),
    ).toBe(0);

    const audits = await pool.query<{ event_type: string; target_type: string; actor: string }>(
      `SELECT event_type, target_type, actor_type || ':' || actor_id AS actor FROM audit_events
        ORDER BY occurred_at OFFSET $1`,
      [auditsBefore],
    );
    expect(audits.rows.filter((row) => row.target_type === 'Resource')).toHaveLength(4);
    expect(audits.rows.filter((row) => row.event_type === 'DELETION_REQUEST')).toHaveLength(3);
    expect(audits.rows).toHaveLength(7);
    for (const row of audits.rows) expect(row.actor).toBe('SYSTEM:retire_staging_fixtures');

    const auditsAfter = await count('SELECT count(*) AS n FROM audit_events');
    expect(await handler({ action: 'retire-staging-fixtures' })).toMatchObject({
      resources_retired: 0,
      principals_retired: 0,
    });
    expect(await count('SELECT count(*) AS n FROM audit_events')).toBe(auditsAfter);
  });

  // Early-access STAGING no longer passes the registry to its functions, so the invoke payload
  // carries it (`fixture_registry`), in the variable's format.
  it('takes the registry from the payload when the function has none', async () => {
    const tenantId = randomUUID();
    const fixtures = [randomUUID(), randomUUID()];
    await seeded(tenantId, fixtures);
    vi.unstubAllEnvs();
    useEnv({
      SUAS_ENV: 'STAGING',
      SUAS_PUBLIC_SIGN_UP: 'disabled',
      SUAS_ID_VERIFICATION_MODE: 'disabled',
      SUAS_EARLY_ACCESS: 'enabled',
    });

    await expect(
      handler({ action: 'retire-staging-fixtures', fixture_registry: 'not-a-pair' }),
    ).rejects.toThrow(/fixture_registry/);
    expect(await count('SELECT count(*) AS n FROM users WHERE deleted_at IS NOT NULL')).toBe(0);

    expect(
      await handler({
        action: 'retire-staging-fixtures',
        fixture_registry: fixtures.map((id) => `${tenantId}:${id}`).join(','),
      }),
    ).toMatchObject({ resources_retired: 4, principals_retired: 3 });
    const retired = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM users WHERE deleted_at IS NOT NULL',
    );
    expect(retired.rows.map((row) => row.user_id)).toEqual(expect.arrayContaining(fixtures));
  });

  it('refuses outside STAGING and writes nothing', async () => {
    const tenantId = randomUUID();
    const fixtures = [randomUUID()];
    await seeded(tenantId, fixtures);
    useEnv({ SUAS_STAGING_FIXTURE_REGISTRY: `${tenantId}:${fixtures[0]}` });
    await expect(handler({ action: 'retire-staging-fixtures' })).rejects.toThrow(/STAGING only/);
    expect(await count('SELECT count(*) AS n FROM resources')).toBe(4);
    expect(await count('SELECT count(*) AS n FROM users WHERE deleted_at IS NOT NULL')).toBe(0);
  });
});
