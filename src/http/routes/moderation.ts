/**
 * Blocks over `/api/v0` (released in SUAS-specs 0.18.0, R22.12).
 *
 * `/me/blocks` lists, adds and removes the caller's own blocks. A block takes a request the caller
 * shared, and the server works out the other party, so a client never needs the other person's
 * user id. Anyone who is not a party gets the same 404 as an unknown request.
 */

import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../route-context.js';
import { ResourceNotVisibleError } from '../../authz/index.js';
import { withTransaction } from '../../db/index.js';
import {
  blockUser,
  listBlocks,
  notifyReleasedRequesters,
  resolveOtherParty,
  unblockUser,
  type ReleasedHold,
} from '../../moderation/index.js';
import { API_PREFIX } from '../../release/pins.js';
import { authenticate } from '../authenticate.js';

/** Exactly one of the two: the request shared, or the person themselves. */
const blockBody = z.union([
  z.object({ service_request_id: z.string().uuid() }).strict(),
  z.object({ user_id: z.string().uuid() }).strict(),
]);

const blockParams = z.object({ block_id: z.string().uuid() });

/** After the commit; a failed notice never undoes the block. */
async function noticeReleases(
  deps: RouteContext,
  log: FastifyBaseLogger,
  released: readonly ReleasedHold[],
  blockerId: string,
): Promise<void> {
  if (released.length === 0) return;
  const failed = await notifyReleasedRequesters(deps.pool, released, blockerId);
  if (failed > 0) log.warn({ failed }, 'release notice could not be queued');
}

export function registerModerationRoutes(app: FastifyInstance, deps: RouteContext): void {
  /** People the caller blocked, newest first: display names only. */
  app.get(`${API_PREFIX}/me/blocks`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const blocks = await listBlocks(deps.pool, context.tenantId, context.userId);
    return {
      blocks: blocks.map((block) => ({
        block_id: block.blockId,
        display_name: block.displayName,
        created_at: block.createdAt.toISOString(),
      })),
    };
  });

  /** Block the other party: 201 for a new block, 200 with the same id when it already exists. */
  app.post(`${API_PREFIX}/me/blocks`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const body = blockBody.parse(request.body);
    const result = await withTransaction(deps.pool, async (tx) => {
      const blockedId =
        'user_id' in body
          ? body.user_id
          : await resolveOtherParty(tx, context.tenantId, context.userId, body.service_request_id);
      if (blockedId === undefined) throw new ResourceNotVisibleError();
      return blockUser(tx, {
        tenantId: context.tenantId,
        blockerId: context.userId,
        blockedId,
        correlationId: String(request.id),
      });
    });
    await noticeReleases(deps, request.log, result.released, context.userId);
    return reply.status(result.created ? 201 : 200).send({ block_id: result.blockId });
  });

  /** Unblock: a command, as trusted contacts are removed; no DELETE method (R22.12 (e)). */
  app.post(`${API_PREFIX}/me/blocks/:block_id/commands/remove`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const { block_id: blockId } = blockParams.parse(request.params);
    const removed = await withTransaction(deps.pool, (tx) =>
      unblockUser(tx, {
        tenantId: context.tenantId,
        blockerId: context.userId,
        blockId,
        correlationId: String(request.id),
      }),
    );
    if (!removed) throw new ResourceNotVisibleError();
    return reply.status(204).send();
  });
}
