import { queryOptions, useMutation } from '@tanstack/react-query';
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
 * attempt deleted the account cannot be told, so the caller ends the session neutrally.
 */
export function useDeleteAccount() {
  const key = useCommandKey();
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
    onSuccess: () => key.settle(DELETE_BODY),
    onError: (error) => key.settle(DELETE_BODY, error),
  });
}
