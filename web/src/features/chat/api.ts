import { useMutation, type QueryClient } from '@tanstack/react-query';
import type { ChatThreadPages } from '../../api/chat';
import { api } from '../../api/client';
import { queryKeys } from '../../api/keys';
import { cursorPages, useSignedInInfiniteQuery } from '../../api/queries';
import { refreshAfterWrite } from '../../api/refresh-after-write';
import { requireData } from '../../api/require-data';
import type { ChatThread, Schemas } from '../../api/types';
import { isReadOnly } from './threads';
import { insertMessage, type ChatMessage, type MessagePage, type MessagesData } from './messages';

/** Prefix of every chat query key (threads and each thread's messages). */
export const CHAT_KEY_ROOT = ['chat'] as const;

/** The thread list shows a 140 character preview, as the server does. */
const PREVIEW_MAX = 140;

/** GET /service-requests/{id}/chat/messages, newest first, paged by `next_cursor`. */
export function chatMessagesQueryOptions(serviceRequestId: string, threadId?: string) {
  return cursorPages({
    queryKey: queryKeys.chatMessages(serviceRequestId, threadId),
    fetchPage: async (page): Promise<MessagePage> => {
      const { data } = await api.GET('/api/v0/service-requests/{id}/chat/messages', {
        params: {
          path: { id: serviceRequestId },
          query: { limit: 50, ...page, ...(threadId !== undefined ? { thread: threadId } : {}) },
        },
      });
      return requireData(data, 'messages');
    },
  });
}

/** Without `threadId` the server returns the request's live thread. */
export function useChatMessages(serviceRequestId: string | undefined, threadId?: string) {
  return useSignedInInfiniteQuery({
    ...chatMessagesQueryOptions(serviceRequestId ?? '', threadId),
    enabled: serviceRequestId !== undefined,
  });
}

/**
 * A stored message, with `notice` when its text had crisis language (R19.7, released in
 * SUAS-specs 0.12.0).
 */
export type SentChatMessage = ChatMessage & { notice?: string | undefined };

/** POST …/chat/messages. The caller owns the key so a retry of the same send reuses it. */
export async function postChatMessage(
  serviceRequestId: string,
  body: string,
  idempotencyKey: string,
): Promise<SentChatMessage> {
  const { data } = await api.POST('/api/v0/service-requests/{id}/chat/messages', {
    params: { path: { id: serviceRequestId }, header: { 'Idempotency-Key': idempotencyKey } },
    body: { body },
  });
  return requireData(data, 'message');
}

export type ChatAssistKind = Schemas['ChatAssistRequest']['kind'];
type ChatAssistReply = Schemas['ChatAssistResult'];

/** POST …/chat/assist: a private suggestion or summary for the helper; it never posts a message. */
export function useChatAssistRequest(serviceRequestId: string) {
  return useMutation({
    mutationFn: async (kind: ChatAssistKind): Promise<ChatAssistReply> => {
      const { data } = await api.POST('/api/v0/service-requests/{id}/chat/assist', {
        params: { path: { id: serviceRequestId } },
        body: { kind },
      });
      return requireData(data, 'assist reply');
    },
  });
}

/** POST /chat/connect-tickets: a one-time ticket and the WebSocket URL to redeem it at. */
export async function issueConnectTicket() {
  const { data } = await api.POST('/api/v0/chat/connect-tickets');
  return requireData(data, 'ticket');
}

/**
 * Puts a message (from a push frame or our own send) into the caches: that thread's
 * messages if they were loaded, and the thread list preview, moved to the top. A message
 * for a thread the list has not seen yet refreshes the list instead. `fromMe` says whether the
 * person sent it (our own send) or the other side did (every push frame).
 */
export function applyMessageToCaches(
  queryClient: QueryClient,
  message: ChatMessage,
  fromMe: boolean,
): void {
  const id = message.service_request_id;
  const messagesKey = queryKeys.chatMessages(id);
  queryClient.setQueryData<MessagesData>(messagesKey, (data) =>
    data === undefined ? data : insertMessage(data, message),
  );
  // A fetch that started before this message was committed may land without it and wipe the
  // insert. Restart it, so data read after the commit wins.
  if (queryClient.isFetching({ queryKey: messagesKey }) > 0) {
    void refreshAfterWrite(queryClient, messagesKey);
  }

  const threads = queryClient.getQueryData<ChatThreadPages>(queryKeys.chatThreads);
  // A push frame belongs to the request's live thread, never to a closed one.
  const thread = threads?.pages
    .flatMap((page) => page.threads)
    .find((t) => t.service_request_id === id && !isReadOnly(t));
  if (threads === undefined || thread === undefined) {
    void refreshAfterWrite(queryClient, queryKeys.chatThreads);
    return;
  }
  // Thread timestamps are millisecond ISO text and message ones have microseconds, so compare as times.
  if (
    thread.last_message_at !== null &&
    Date.parse(thread.last_message_at) > Date.parse(message.created_at)
  ) {
    return;
  }
  const updated: ChatThread = {
    ...thread,
    last_message_body: message.body.slice(0, PREVIEW_MAX),
    last_message_at: message.created_at,
    last_message_from_me: fromMe,
  };
  // Most recent activity first: the thread moves to the top of the first page.
  queryClient.setQueryData<ChatThreadPages>(queryKeys.chatThreads, {
    ...threads,
    pages: threads.pages.map((page, index) => ({
      ...page,
      threads: [...(index === 0 ? [updated] : []), ...page.threads.filter((t) => t !== thread)],
    })),
  });
  if (queryClient.isFetching({ queryKey: queryKeys.chatThreads }) > 0) {
    void refreshAfterWrite(queryClient, queryKeys.chatThreads);
  }
}
