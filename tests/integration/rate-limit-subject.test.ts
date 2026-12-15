/**
 * Review of #374, 2026-11-25: shared rate-limit state keeps a keyed, bucket-scoped HMAC of the
 * subject, never the address, and one subject still shares one counter.
 */

import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeRateLimit, rateLimitSubject } from '../../src/auth/rate-limit.js';
import { createTestPool, resetKernelTables, startInOneWindow } from '../helpers/db.js';
import { TEST_SESSION_SECRET } from '../helpers/env.js';

const pool: Pool = createTestPool(10);
const POLICY = { bucket: 'auth.challenge.issue', limit: 2, windowSeconds: 900 };

beforeEach(async () => {
  await resetKernelTables(pool);
  // Day boundaries are 15-minute boundaries too, so this also holds the daily tests in one window.
  await startInOneWindow(pool, POLICY.windowSeconds);
});
afterAll(async () => {
  await resetKernelTables(pool);
  await pool.end();
});

describe('rate-limit subjects', () => {
  it('stores a keyed HMAC of the address, not the address, and counts it once', async () => {
    const address = 'rate-subject@example.invalid';
    const subject = rateLimitSubject(TEST_SESSION_SECRET, POLICY.bucket, address);
    expect((await consumeRateLimit(pool, POLICY, subject)).allowed).toBe(true);
    expect((await consumeRateLimit(pool, POLICY, subject)).allowed).toBe(true);
    expect((await consumeRateLimit(pool, POLICY, subject)).allowed).toBe(false);

    const rows = await pool.query<{ subject: string; count: number }>(
      'SELECT subject, count FROM auth_rate_limits',
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.subject).toMatch(/^hmac1:[0-9a-f]{64}$/);
    expect(rows.rows[0]?.subject).not.toContain(address);
    expect(rows.rows[0]?.count).toBe(3);
  });

  it('folds an exhausted legacy plaintext counter into the keyed row, so it stays exhausted', async () => {
    // Review of #374, 2026-11-25: cutover must not restart a live window at 1.
    const address = 'cutover@example.invalid';
    await pool.query(
      `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
       VALUES ($1, $2, to_timestamp(floor(extract(epoch FROM now()) / $3) * $3), $4)`,
      [POLICY.bucket, address, POLICY.windowSeconds, POLICY.limit],
    );

    const subject = rateLimitSubject(TEST_SESSION_SECRET, POLICY.bucket, address);
    expect((await consumeRateLimit(pool, POLICY, subject)).allowed).toBe(false);

    const rows = await pool.query<{ subject: string; count: number }>(
      'SELECT subject, count FROM auth_rate_limits',
    );
    expect(rows.rows).toEqual([{ subject: subject.key, count: POLICY.limit + 1 }]);
    expect(rows.rows.some((row) => row.subject.includes(address))).toBe(false);
  });

  describe('concurrent cutover under READ COMMITTED (review of #374, 2026-11-30)', () => {
    // A day-long window, so no test straddles a window boundary.
    const DAILY = { bucket: 'auth.challenge.issue', limit: 2, windowSeconds: 86_400 };
    const address = 'race@example.invalid';
    const subject = rateLimitSubject(TEST_SESSION_SECRET, DAILY.bucket, address);

    const seedLegacy = (count: number) =>
      pool.query(
        `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
         VALUES ($1, $2, to_timestamp(floor(extract(epoch FROM now()) / $3) * $3), $4)`,
        [DAILY.bucket, address, DAILY.windowSeconds, count],
      );
    // The pre-keying writer's statement (main before this PR), as an old instance runs it mid-deploy.
    const legacyConsume = (db: PoolClient) =>
      db.query(
        `INSERT INTO auth_rate_limits (bucket, subject, window_start, count)
         SELECT $1, $2, to_timestamp(floor(extract(epoch FROM now()) / $3) * $3), 1
         ON CONFLICT (bucket, subject, window_start)
           DO UPDATE SET count = auth_rate_limits.count + 1, updated_at = now()`,
        [DAILY.bucket, address, DAILY.windowSeconds],
      );
    const rows = async () =>
      (
        await pool.query<{ subject: string; count: number }>(
          'SELECT subject, count FROM auth_rate_limits ORDER BY subject',
        )
      ).rows;
    const waitUntilBlocked = () =>
      vi.waitFor(async () => {
        const waiting = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%WITH window_bounds AS%'",
        );
        expect(waiting.rowCount).toBe(1);
      });

    /** Runs `first` in an open transaction, starts the keyed consume on a second, then ends `first`. */
    async function interleave(first: (db: PoolClient) => Promise<unknown>, end: string) {
      const [a, b] = [await pool.connect(), await pool.connect()];
      try {
        await a.query('BEGIN');
        await b.query('BEGIN');
        await first(a);
        const second = consumeRateLimit(b, DAILY, subject);
        void second.catch(() => undefined);
        await waitUntilBlocked();
        await a.query(end);
        const outcome = await second;
        await b.query('COMMIT');
        return outcome;
      } finally {
        a.release();
        b.release();
      }
    }

    it.each([
      ['commits', 'COMMIT', DAILY.limit + 2],
      ['rolls back', 'ROLLBACK', DAILY.limit + 1],
    ])(
      'folds an exhausted legacy counter exactly once when the first fold %s',
      async (_, end, expected) => {
        await seedLegacy(DAILY.limit);
        const second = await interleave((db) => consumeRateLimit(db, DAILY, subject), end);
        expect(second).toMatchObject({ allowed: false, count: expected });
        expect(await rows()).toEqual([{ subject: subject.key, count: expected }]);
      },
    );

    it('folds in an old writer’s uncommitted increment once it commits', async () => {
      await seedLegacy(DAILY.limit);
      const second = await interleave(legacyConsume, 'COMMIT');
      expect(second).toMatchObject({ allowed: false, count: DAILY.limit + 2 });
      expect(await rows()).toEqual([{ subject: subject.key, count: DAILY.limit + 2 }]);
    });

    it('counts every one of a burst of first uses once, leaving one keyed row', async () => {
      await seedLegacy(1);
      const burst = 8;
      const outcomes = await Promise.all(
        Array.from({ length: burst }, () => consumeRateLimit(pool, DAILY, subject)),
      );
      expect(outcomes.map((o) => o.count).sort((x, y) => x - y)).toEqual(
        Array.from({ length: burst }, (_, n) => n + 2),
      );
      expect(outcomes.filter((o) => o.allowed)).toHaveLength(DAILY.limit - 1);
      expect(await rows()).toEqual([{ subject: subject.key, count: burst + 1 }]);
    });
  });
});
