/**
 * R21.4 (SUAS-specs 0.14.0): the STAGING account retention sweep is retired, so a worker pass
 * leaves every account alone; its sign-in housekeeping (unlinked challenges, elapsed windows) stays.
 */

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createSession } from '../../src/auth/index.js';
import { loadConfig } from '../../src/config/index.js';
import { createUser } from '../../src/identity/users.js';
import { runJobWorker } from '../../src/jobs/worker.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { createTestPool, resetKernelTables } from '../helpers/db.js';
import { TEST_SESSION_SECRET, validEnv } from '../helpers/env.js';

const pool: Pool = createTestPool();
const TENANT = randomUUID();
const FIXTURE = randomUUID();

beforeEach(() => resetKernelTables(pool));
afterAll(async () => {
  await resetKernelTables(pool);
  await pool.end();
});

const stagingConfig = (earlyAccess: 'enabled' | 'disabled') =>
  loadConfig(
    validEnv({
      SUAS_ENV: 'STAGING',
      SUAS_PUBLIC_SIGN_UP: 'disabled',
      SUAS_ID_VERIFICATION_MODE: 'disabled',
      SUAS_STAGING_FIXTURE_REGISTRY: `${TENANT}:${FIXTURE}`,
      SUAS_EARLY_ACCESS: earlyAccess,
    }),
  );

/** A signed-in, non-fixture account created `daysOld` days ago. */
async function account(daysOld: number) {
  const userId = randomUUID();
  const email = syntheticEmail(`kept-${userId.slice(0, 8)}`).toLowerCase();
  await createUser(pool, { userId, tenantId: TENANT, email, status: 'ACTIVE' });
  await pool.query(
    `UPDATE users SET created_at = now() - make_interval(days => $2), display_name = 'Kept K.'
      WHERE user_id = $1`,
    [userId, daysOld],
  );
  await createSession(pool, TEST_SESSION_SECRET, { tenantId: TENANT, userId });
  return { userId, email };
}

/** A sign-in challenge `daysOld` days old, linked to `userId` or unlinked (null). */
async function challenge(userId: string | null, daysOld: number): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO auth_challenges (auth_challenge_id, tenant_id, user_id, method,
        destination, secret_hash, max_attempts, issued_at, expires_at)
      VALUES ($1, $2, $3, 'EMAIL_OTP', $4, 'hash', 5,
              now() - make_interval(days => $5), now())`,
    [id, TENANT, userId, syntheticEmail(`code-${id.slice(0, 8)}`), daysOld],
  );
  return id;
}

/** A rate-limit window in a bucket no policy registers, so only housekeeping can remove it. */
async function window(subject: string, daysOld: number): Promise<void> {
  await pool.query(
    `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
     VALUES ('unregistered.bucket', $1, now() - make_interval(days => $2), 1)`,
    [subject, daysOld],
  );
}

const ids = async (sql: string) => (await pool.query<{ id: string }>(sql)).rows.map((r) => r.id);

describe('STAGING worker pass after R21.4', () => {
  for (const earlyAccess of ['enabled', 'disabled'] as const) {
    it(`keeps every account and cleans old sign-in rows (early access ${earlyAccess})`, async () => {
      const old = await account(30);
      const fresh = await account(0);
      await challenge(null, 8);
      const recentUnlinked = await challenge(null, 1);
      const oldLinked = await challenge(old.userId, 8);
      await window('elapsed', 3);
      await window('current', 0);

      await runJobWorker({
        pool,
        config: stagingConfig(earlyAccess),
        owner: 'housekeeping-test',
        once: true,
        limit: 10,
      });

      for (const kept of [old, fresh]) {
        const row = await pool.query<{ deleted_at: Date | null; email: string; name: string }>(
          'SELECT deleted_at, email, display_name AS name FROM users WHERE user_id = $1',
          [kept.userId],
        );
        expect(row.rows[0]).toEqual({ deleted_at: null, email: kept.email, name: 'Kept K.' });
        const live = await pool.query(
          'SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL',
          [kept.userId],
        );
        expect(live.rowCount).toBe(1);
      }
      const challenges = await ids('SELECT auth_challenge_id AS id FROM auth_challenges');
      expect(challenges.sort()).toEqual([recentUnlinked, oldLinked].sort());
      expect(await ids('SELECT subject AS id FROM auth_rate_limits')).toEqual(['current']);
      const deletions = await pool.query(
        `SELECT 1 FROM audit_events WHERE event_type = 'DELETION_REQUEST'`,
      );
      expect(deletions.rowCount).toBe(0);
    });
  }
});
