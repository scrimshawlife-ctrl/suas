import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { useCommandKey, useKeyedIdempotency } from '../../api/idempotency';
import { queryKeys, resourceKeys } from '../../api/keys';
import { useSignedInQuery } from '../../api/queries';
import { refreshAfterWrite } from '../../api/refresh-after-write';
import { requireData } from '../../api/require-data';
import { CHAT_KEY_ROOT } from '../chat/api';

/*
 * Block and report (R22.12, R22.13, SUAS-specs v0.18.0). The local shapes below are replaced by
 * generated types once the F4 server lands; until then the routes are called untyped.
 */

/** Replaced by generated types once the F4 server lands. */
export type ReportReason =
  'HARASSMENT' | 'THREAT' | 'SCAM_OR_MONEY' | 'UNSAFE_MEETING' | 'INAPPROPRIATE' | 'OTHER';

/** Replaced by generated types once the F4 server lands. */
export interface ReportBody {
  service_request_id: string;
  reason: ReportReason;
  note: string;
  chat_message_id?: string;
  also_block: boolean;
}

/** Replaced by generated types once the F4 server lands. */
export interface BlockedPerson {
  block_id: string;
  display_name: string | null;
  created_at: string;
}

/** Replaced by generated types once the F4 server lands. */
export interface BlockBody {
  service_request_id: string;
}

interface UntypedInit {
  body?: object;
  headers?: Record<string, string>;
  params?: { path: Record<string, string> };
}
type UntypedApi = Record<
  'GET' | 'POST',
  (path: string, init?: UntypedInit) => Promise<{ data?: unknown }>
>;
const untyped = api as unknown as UntypedApi;

export const safetyKeys = { blocks: resourceKeys('blocks') };

/** A block hides requests and chat both ways, so the board, chat and request reads all change. */
const BLOCK_EFFECT_KEYS = [queryKeys.serviceRequests.all, CHAT_KEY_ROOT, safetyKeys.blocks.all];

/** Re-reads everything a block or unblock changes. */
export function refreshAfterBlockChange(queryClient: QueryClient): Promise<void> {
  return refreshAfterWrite(queryClient, ...BLOCK_EFFECT_KEYS);
}

/** GET /me/blocks: the caller's blocks, display names only. */
export function useBlocks() {
  return useSignedInQuery({
    queryKey: safetyKeys.blocks.list(),
    queryFn: async () => {
      const { data } = await untyped.GET('/api/v0/me/blocks');
      return requireData(data as { blocks: BlockedPerson[] } | undefined, 'blocks').blocks;
    },
  });
}

/** POST /me/blocks by the shared request; the server resolves the other party. */
export function useBlock() {
  const key = useCommandKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: BlockBody) => {
      await untyped.POST('/api/v0/me/blocks', { body, headers: key.headers(body) });
    },
    onSuccess: (_data, body) => {
      key.settle(body);
      void refreshAfterBlockChange(queryClient);
    },
    onError: (error, body) => key.settle(body, error),
  });
}

/** POST /me/blocks/{block_id}/commands/remove: visibility returns, a released hold does not. */
export function useUnblock() {
  const keys = useKeyedIdempotency();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (blockId: string) => {
      await untyped.POST('/api/v0/me/blocks/{block_id}/commands/remove', {
        params: { path: { block_id: blockId } },
        headers: keys.headers(blockId),
      });
    },
    onSuccess: (_data, blockId) => keys.renew(blockId),
    onSettled: () => refreshAfterBlockChange(queryClient),
  });
}

/**
 * POST /reports. A report that also blocked only marks the affected reads stale: the dialog keeps
 * its "Report sent." on screen and re-reads them when it closes (`refreshAfterBlockChange`).
 */
export function useFileReport() {
  const key = useCommandKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: ReportBody) => {
      const { data } = await untyped.POST('/api/v0/reports', { body, headers: key.headers(body) });
      return requireData(data as { report_id: string } | undefined, 'report');
    },
    onSuccess: (_data, body) => {
      key.settle(body);
      if (!body.also_block) return;
      for (const queryKey of BLOCK_EFFECT_KEYS) {
        void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      }
    },
    onError: (error, body) => key.settle(body, error),
  });
}
