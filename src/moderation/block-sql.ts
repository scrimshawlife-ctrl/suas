/**
 * The one block check every surface shares (R22.12 (b)): a block works both
 * ways, so each check asks whether either person blocked the other. A leaf module with no domain
 * imports, so the board, accept, chat and the outcome check can use it without an import cycle.
 */

import type { Queryable } from '../db/transaction.js';

/** The System actor of a release a block causes; never shown to either person. */
export const BLOCK_RELEASE_ACTOR_ID = 'user-block';
/** Stored as the request's status_reason; fixed text, never shown to either person. */
export const HOLD_ENDED_BY_BLOCK_REASON = 'Ended by a block';

/** SQL that is true when either of two user-id expressions blocked the other. */
export function blockSql(aParam: string, bParam: string): string {
  return `EXISTS (SELECT 1 FROM user_blocks ub
                   WHERE (ub.blocker_user_id = ${aParam} AND ub.blocked_user_id = ${bParam})
                      OR (ub.blocker_user_id = ${bParam} AND ub.blocked_user_id = ${aParam}))`;
}

export async function isBlockedEitherWay(db: Queryable, a: string, b: string): Promise<boolean> {
  const result = await db.query<{ blocked: boolean }>(
    `SELECT ${blockSql('$1::uuid', '$2::uuid')} AS blocked`,
    [a, b],
  );
  return result.rows[0]?.blocked === true;
}
