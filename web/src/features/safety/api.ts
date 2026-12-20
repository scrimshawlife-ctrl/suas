import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { useCommandKey, useKeyedIdempotency } from '../../api/idempotency';
import { queryKeys, resourceKeys } from '../../api/keys';
import { useSignedInQuery } from '../../api/queries';
import { refreshAfterWrite } from '../../api/refresh-after-write';
import { requireData } from '../../api/require-data';
import type { paths } from '../../api/schema';
import type { Schemas } from '../../api/types';
import { CHAT_KEY_ROOT } from '../chat/api';

/** Block and report (R22.12, R22.13, SUAS-specs v0.18.0). */
type ReportRequest = paths['/api/v0/reports']['post']['requestBody']['content']['application/json'];
export type ReportReason = ReportRequest['reason'];
/** The web always says whether to also block, so `also_block` is sent every time. */
export type ReportBody = ReportRequest & { also_block: boolean };
export type BlockedPerson = Schemas['BlockList']['blocks'][number];
export interface BlockBody {
  service_request_id: string;
}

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
      const { data } = await api.GET('/api/v0/me/blocks');
      return requireData(data, 'blocks').blocks;
    },
  });
}

/** POST /me/blocks by the shared request; the server resolves the other party. */
export function useBlock() {
  const key = useCommandKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: BlockBody) => {
      await api.POST('/api/v0/me/blocks', { body, headers: key.headers(body) });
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
      // The command takes no body (R22.12 (e)); 204 on success.
      await api.POST('/api/v0/me/blocks/{block_id}/commands/remove', {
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
      const { data } = await api.POST('/api/v0/reports', { body, headers: key.headers(body) });
      return requireData(data, 'report');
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
