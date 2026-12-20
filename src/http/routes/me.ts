/**
 * The signed-in user's own account, under `/me`: deletion (R21.4, SUAS-specs 0.14.0; API.md
 * Round 21) and helper preferences (Round 22 F2). Open to any signed-in person in every environment.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../route-context.js';
import { authenticate } from '../authenticate.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { commandScope, fingerprintRequest } from '../../idempotency/fingerprint.js';
import { runIdempotentCommand } from '../../idempotency/run.js';
import {
  helperPreferencesInput,
  readHelperPreferences,
  replaceHelperPreferences,
  type HelperPreferences,
} from '../../coordination/index.js';
import { assertRecentSignInForDeletion, deleteAccount } from '../../privacy/index.js';
import { API_PREFIX } from '../../release/pins.js';

const emptyBody = z.object({}).strict();

/** EVENT_MODEL.md Round 21: no `retention_days`, no `public_demo`, no address. */
const USER_DELETION_PAYLOAD = {
  fulfillment: 'USER_DELETE_ACCOUNT',
  automatic_event_purge: false,
} as const;

function publicHelperPreferences(preferences: HelperPreferences) {
  return {
    categories: preferences.categories,
    slots: preferences.slots,
    updated_at: preferences.updatedAt?.toISOString() ?? null,
  };
}

export function registerMeRoutes(app: FastifyInstance, deps: RouteContext): void {
  /**
   * The caller's own helper preferences, and only theirs: the route takes no user id. Helping
   * needs no ID check, so neither does this. A PUT replaces the whole set.
   */
  app.get(`${API_PREFIX}/me/helper-preferences`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    return publicHelperPreferences(
      await readHelperPreferences(deps.pool, context.tenantId, context.userId),
    );
  });

  app.put(`${API_PREFIX}/me/helper-preferences`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const body = helperPreferencesInput.parse(request.body);
    return publicHelperPreferences(
      await replaceHelperPreferences(deps.pool, context.tenantId, context.userId, body),
    );
  });

  /**
   * Delete the caller's own account (R21.4): one `DELETION_REQUEST` Audit Event and the scrub
   * commit together, and every session ends, this one included. A repeat changes nothing.
   * Refused (409) while a per-user verification limit window is open, and (403) unless the
   * session's sign-in is at most 10 minutes old (R21.10, SUAS-specs 0.14.0).
   */
  app.post(`${API_PREFIX}/me/commands/delete-account`, async (request, reply) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    // Before the idempotency layer, so an old session gets no stored outcome by replaying a key.
    await assertRecentSignInForDeletion(deps.pool, context.session);
    emptyBody.parse(request.body ?? {});
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: commandScope({
          command: 'POST /me/commands/delete-account',
          aggregateType: 'User',
          aggregateId: context.userId,
          actorId: context.userId,
        }),
        idempotencyKey,
        requestFingerprint: fingerprintRequest({ actor_id: context.userId }),
      },
      async (tx) => {
        await deleteAccount(tx, context, {
          actorType: 'USER',
          actorId: context.userId,
          payload: USER_DELETION_PAYLOAD,
          correlationId: String(request.id),
        });
        return { result: {}, aggregateType: 'User', aggregateId: context.userId };
      },
    );
    return reply.status(204).send();
  });
}
