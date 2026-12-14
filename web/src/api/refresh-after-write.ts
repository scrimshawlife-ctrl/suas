import type { QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Re-reads every query under each key prefix after a write. Invalidating a query whose first
 * read is still in flight joins that read, which may predate the write, so cancel it first;
 * the cancel reverts to the state before that read (never an error) and the refetch is new.
 */
export async function refreshAfterWrite(
  queryClient: QueryClient,
  ...queryKeys: QueryKey[]
): Promise<void> {
  await Promise.all(
    queryKeys.map(async (queryKey) => {
      await queryClient.cancelQueries({ queryKey });
      await queryClient.invalidateQueries({ queryKey });
    }),
  );
}
