/**
 * Sign-in housekeeping kept from the retired STAGING account sweep (R21.4, SUAS-specs 0.14.0).
 * It is not account retention: it never reads or changes a user row.
 */

import type { Queryable } from '../db/transaction.js';

/** Refused and over-cap sign-ups leave challenges with no account; they go after this age. */
const UNLINKED_CHALLENGE_DAYS = 7;

/** Rate-limit windows are at most a day long, so a window older than this has fully elapsed. */
const ELAPSED_RATE_LIMIT_WINDOW_DAYS = 2;

export interface ChallengeHousekeepingResult {
  readonly challengesDeleted: number;
  readonly rateLimitWindowsDeleted: number;
}

/** Delete unlinked sign-in challenges past their age and elapsed rate-limit windows. */
export async function runChallengeHousekeeping(
  db: Queryable,
  now: Date = new Date(),
): Promise<ChallengeHousekeepingResult> {
  const challenges = await db.query(
    `DELETE FROM auth_challenges
      WHERE user_id IS NULL AND issued_at < $1::timestamptz - make_interval(days => $2)`,
    [now, UNLINKED_CHALLENGE_DAYS],
  );
  const windows = await db.query(
    `DELETE FROM auth_rate_limits
      WHERE window_start < $1::timestamptz - make_interval(days => $2)`,
    [now, ELAPSED_RATE_LIMIT_WINDOW_DAYS],
  );
  return {
    challengesDeleted: challenges.rowCount ?? 0,
    rateLimitWindowsDeleted: windows.rowCount ?? 0,
  };
}
