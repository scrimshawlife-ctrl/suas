/**
 * Blocks (released in SUAS-specs 0.18.0, R22.12).
 *
 * A person blocks the other party of a request they shared. The block reaches the rest of the
 * system through `blockSql`: the board and the accept guard (`visibleToViewerConditions`) and chat
 * (`resolveChatAccess`, the thread list, the send and its push). It is silent: never shown to the
 * blocked person and not a report. A live hold between them ends at once (./holds.ts); an unblock
 * restores visibility, not a released hold.
 */

import { randomUUID } from 'node:crypto';
import { ResourceNotVisibleError } from '../authz/index.js';
import type { Queryable } from '../db/transaction.js';
import { appendAuditEvent } from '../events/index.js';
import { BLOCK_RELEASE_ACTOR_ID } from './block-sql.js';
import { releaseHoldsBetweenInTx, type ReleasedHold } from './holds.js';
import { sharesRequest } from './parties.js';

/** "People you blocked" is a short list; this bounds it without paging. */
const MAX_LISTED_BLOCKS = 200;

export interface BlockUserInput {
  readonly tenantId: string;
  readonly blockerId: string;
  readonly blockedId: string;
  readonly correlationId?: string;
}

export interface BlockUserResult {
  readonly blockId: string;
  /** False when the block already existed; no second block or audit was written. */
  readonly created: boolean;
  /** Holds the block ended; the caller sends the requesters' notices after the commit. */
  readonly released: readonly ReleasedHold[];
}

/**
 * Block `blockedId` for `blockerId` inside `tx`. Not a party of a shared request is a 404.
 *
 * Locks, in the order accepts and releases take them: both people's Support Cases, so an accept
 * between them in flight either commits first (and its hold is released here) or waits and then
 * sees the block; the requests being released; then the live threads between them, so a chat send
 * in flight either lands first or waits and then sees the block.
 */
export async function blockUser(tx: Queryable, input: BlockUserInput): Promise<BlockUserResult> {
  const { tenantId, blockerId, blockedId } = input;
  if (!(await sharesRequest(tx, tenantId, blockerId, blockedId))) {
    throw new ResourceNotVisibleError();
  }
  await tx.query(
    `SELECT 1 FROM support_cases
      WHERE tenant_id = $1 AND veteran_user_id = ANY($2::uuid[])
      ORDER BY case_id
      FOR UPDATE`,
    [tenantId, [blockerId, blockedId]],
  );

  const inserted = await tx.query<{ block_id: string }>(
    `INSERT INTO user_blocks (block_id, tenant_id, blocker_user_id, blocked_user_id)
     VALUES ($4, $1, $2, $3)
     ON CONFLICT (blocker_user_id, blocked_user_id) DO NOTHING
     RETURNING block_id`,
    [tenantId, blockerId, blockedId, randomUUID()],
  );
  const blockId = inserted.rows[0]?.block_id;
  if (blockId === undefined) {
    const existing = await tx.query<{ block_id: string }>(
      `SELECT block_id FROM user_blocks WHERE blocker_user_id = $1 AND blocked_user_id = $2`,
      [blockerId, blockedId],
    );
    const found = existing.rows[0]?.block_id;
    if (found === undefined) throw new Error('The existing block could not be read back.');
    // A repeat still re-asserts that no live hold is left between the two.
    const released = await endHoldsBetweenInTx(tx, tenantId, blockerId, blockedId);
    return { blockId: found, created: false, released };
  }

  await appendAuditEvent(tx, {
    eventType: 'USER_BLOCKED',
    action: 'BLOCK',
    targetType: 'user',
    targetId: blockedId,
    // The blocker's own record: the blocked person's export never shows it.
    aggregateType: 'User',
    aggregateId: blockerId,
    tenantId,
    actorType: 'USER',
    actorId: blockerId,
    payload: { block_id: blockId, blocked_user_id: blockedId },
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });

  const released = await endHoldsBetweenInTx(tx, tenantId, blockerId, blockedId);
  return { blockId, created: true, released };
}

/** Release the live holds between the two, then lock the threads that stay open. */
async function endHoldsBetweenInTx(
  tx: Queryable,
  tenantId: string,
  blockerId: string,
  blockedId: string,
): Promise<ReleasedHold[]> {
  const released = await releaseHoldsBetweenInTx(
    tx,
    tenantId,
    [blockerId, blockedId],
    BLOCK_RELEASE_ACTOR_ID,
  );
  // A request at FULFILLED or later keeps its thread open; lock it so a send in flight serializes.
  await tx.query(
    `SELECT 1 FROM chat_threads
      WHERE tenant_id = $1 AND released_at IS NULL
        AND ((requester_user_id = $2 AND accepted_by_user_id = $3)
          OR (requester_user_id = $3 AND accepted_by_user_id = $2))
      ORDER BY chat_thread_id
      FOR UPDATE`,
    [tenantId, blockerId, blockedId],
  );
  return released;
}

/** Remove the caller's own block. False when it is not theirs or is already gone. */
export async function unblockUser(
  tx: Queryable,
  input: {
    readonly tenantId: string;
    readonly blockerId: string;
    readonly blockId: string;
    readonly correlationId?: string;
  },
): Promise<boolean> {
  const removed = await tx.query<{ blocked_user_id: string }>(
    `DELETE FROM user_blocks
      WHERE tenant_id = $1 AND blocker_user_id = $2 AND block_id = $3
      RETURNING blocked_user_id`,
    [input.tenantId, input.blockerId, input.blockId],
  );
  const blockedId = removed.rows[0]?.blocked_user_id;
  if (blockedId === undefined) return false;
  await appendAuditEvent(tx, {
    eventType: 'USER_UNBLOCKED',
    action: 'UNBLOCK',
    targetType: 'user',
    targetId: blockedId,
    aggregateType: 'User',
    aggregateId: input.blockerId,
    tenantId: input.tenantId,
    actorType: 'USER',
    actorId: input.blockerId,
    payload: { block_id: input.blockId, blocked_user_id: blockedId },
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });
  return true;
}

export interface BlockSummary {
  readonly blockId: string;
  /** Null unless the blocker could see the name: always as requester, as helper once approved. */
  readonly displayName: string | null;
  readonly createdAt: Date;
}

/** The caller's blocks, newest first: display names only, no other data about the person. */
export async function listBlocks(
  db: Queryable,
  tenantId: string,
  userId: string,
): Promise<BlockSummary[]> {
  const result = await db.query<{
    block_id: string;
    display_name: string | null;
    created_at: Date;
  }>(
    `SELECT b.block_id, b.created_at,
            CASE WHEN EXISTS (SELECT 1 FROM chat_threads t
                               WHERE t.tenant_id = b.tenant_id
                                 AND t.requester_user_id = b.blocker_user_id
                                 AND t.accepted_by_user_id = b.blocked_user_id)
                   OR EXISTS (SELECT 1 FROM service_requests r
                                JOIN support_cases c
                                  ON c.tenant_id = r.tenant_id AND c.case_id = r.case_id
                               WHERE r.tenant_id = b.tenant_id
                                 AND ((c.veteran_user_id = b.blocker_user_id
                                       AND r.accepted_by_user_id = b.blocked_user_id)
                                   OR (c.veteran_user_id = b.blocked_user_id
                                       AND r.accepted_by_user_id = b.blocker_user_id
                                       AND r.helper_approved_at IS NOT NULL)))
                 THEN u.display_name END AS display_name
       FROM user_blocks b
       JOIN users u ON u.tenant_id = b.tenant_id AND u.user_id = b.blocked_user_id
      WHERE b.tenant_id = $1 AND b.blocker_user_id = $2
      ORDER BY b.created_at DESC, b.block_id DESC
      LIMIT $3`,
    [tenantId, userId, MAX_LISTED_BLOCKS],
  );
  return result.rows.map((row) => ({
    blockId: row.block_id,
    displayName: row.display_name,
    createdAt: row.created_at,
  }));
}
