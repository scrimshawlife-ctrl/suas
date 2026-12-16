import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { endSnapshotSession, snapshotSession } from '../app/session';
import { api } from './client';
import { isApiError } from './errors';
import { useCommandKey } from './idempotency';
import { requireData } from './require-data';
import { queryKeys } from './keys';
import { useSignedInQuery } from './queries';

/** GET /api/v0/veterans/me. */
export function meQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.me,
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/veterans/me');
      return requireData(data, 'profile');
    },
    staleTime: 30_000,
  });
}

/** The signed-in person. Idle (no request) while there is no session token. */
export function useMe() {
  return useSignedInQuery(meQueryOptions());
}

/** The command's body is always `{}`; one object, so the kept key matches it on a retry. */
const DELETE_BODY = {};

// Untyped until the server branch's OpenAPI change (route and regenerated schema.d.ts) merges.
type UntypedPost = {
  POST: (path: string, init: { body: object; headers: Record<string, string> }) => Promise<unknown>;
};

/** What a delete attempt ended in: a 204, or a 401 that leaves it unknown. */
export type DeleteOutcome = 'deleted' | 'signed-out';

/**
 * POST /api/v0/me/commands/delete-account (R21.4, SUAS-specs 0.14.0). Only a 204 confirms the
 * deletion. Any 401 resolves as `signed-out`: the session is gone, but whether a lost earlier
 * attempt deleted the account cannot be told. A 403 REAUTHENTICATION_REQUIRED is thrown.
 */
export function useDeleteAccount(leave: (outcome: DeleteOutcome) => Promise<void>) {
  const key = useCommandKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<DeleteOutcome> => {
      try {
        await (api as unknown as UntypedPost).POST('/api/v0/me/commands/delete-account', {
          body: DELETE_BODY,
          headers: key.headers(DELETE_BODY),
        });
        return 'deleted';
      } catch (error) {
        if (isApiError(error) && error.status === 401) return 'signed-out';
        throw error;
      }
    },
    // Captured before sending: a session that replaced this one meanwhile must survive the answer.
    onMutate: () => snapshotSession(queryClient),
    // The session has ended either way. Here, not at the call site, so it runs even after the
    // page unmounts. `leave` moves off the signed-in screens first, before the guards react.
    onSuccess: async (outcome, _variables, started) => {
      key.settle(DELETE_BODY);
      await endSnapshotSession(queryClient, started, () => leave(outcome));
    },
    onError: (error) => key.settle(DELETE_BODY, error),
  });
}
