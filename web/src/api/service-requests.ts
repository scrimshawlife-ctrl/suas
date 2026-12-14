import { queryOptions } from '@tanstack/react-query';
import { api } from './client';
import { queryKeys } from './keys';
import { cursorPages, useSignedInInfiniteQuery, useSignedInQuery } from './queries';
import { requireData } from './require-data';
import type { ServiceRequestDetail } from './types';

/**
 * `open`: requests the caller can accept (their county, plus bordering once widened).
 * `mine`: requests the caller accepted. `requested`: requests the caller made.
 */
export type Ownership = 'open' | 'mine' | 'requested';

export interface ServiceRequestsFilters {
  ownership: Ownership;
  limit?: number;
  cursor?: string;
}

/** GET /api/v0/service-requests. The key is `[..., 'list', filters]`. */
function serviceRequestsQueryOptions(filters: ServiceRequestsFilters) {
  return queryOptions({
    queryKey: queryKeys.serviceRequests.list(filters),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/service-requests', {
        params: { query: filters },
      });
      return requireData(data, 'requests');
    },
  });
}

export function useServiceRequests(
  ownership: Ownership,
  options: { limit?: number; cursor?: string } = {},
) {
  return useSignedInQuery(serviceRequestsQueryOptions({ ownership, ...options }));
}

/** GET /api/v0/service-requests/{id}: requester or accepter only. */
export function serviceRequestQueryOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.serviceRequests.detail(id),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/service-requests/{id}', {
        params: { path: { id } },
      });
      return requireData(data, 'request');
    },
  });
}

/**
 * One request's detail. `refetchInterval` lets a screen poll while the request waits on
 * someone else, since the app does not refetch on window focus. A failed read stops the poll:
 * the last good answer stays cached, so it would otherwise keep asking (a declined helper's 404).
 */
export function useServiceRequest(
  id: string | undefined,
  options: {
    refetchInterval?: (request: ServiceRequestDetail | undefined) => number | false;
  } = {},
) {
  const { refetchInterval } = options;
  return useSignedInQuery({
    ...serviceRequestQueryOptions(id ?? ''),
    enabled: id !== undefined && id !== '',
    refetchInterval: (query) =>
      query.state.status === 'error' ? false : (refetchInterval?.(query.state.data) ?? false),
  });
}

const PAGE_SIZE = 20;

/** Cache key of `useInfiniteServiceRequests`, for mutations that edit the paged list in place. */
export function infiniteServiceRequestsKey(ownership: Ownership) {
  return queryKeys.serviceRequests.list({ ownership, limit: PAGE_SIZE, paged: true });
}

/**
 * The same list as `useServiceRequests`, paged by `next_cursor` for a "Show more" button.
 * `refetchOnMount: 'always'` is for a reader that must not trust a cached, still-fresh copy.
 */
export function useInfiniteServiceRequests(
  ownership: Ownership,
  options: { readonly refetchOnMount?: 'always' } = {},
) {
  return useSignedInInfiniteQuery({
    ...cursorPages({
      queryKey: infiniteServiceRequestsKey(ownership),
      fetchPage: async (page) => {
        const { data } = await api.GET('/api/v0/service-requests', {
          params: { query: { ownership, limit: PAGE_SIZE, ...page } },
        });
        return requireData(data, 'requests');
      },
    }),
    ...options,
  });
}
