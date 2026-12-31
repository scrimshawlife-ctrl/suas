import { useParams, useSearchParams } from 'react-router';
import { useChatThreads } from '../../api/chat';
import { useMe } from '../../api/me';
import { Page } from '../../components/Page';
import { cn } from '../../lib/cn';
import { Conversation } from './Conversation';
import { ThreadList } from './ThreadList';
import { allThreads, pickThread, THREAD_PARAM, threadKey } from './threads';
import { useChatRealtime } from './useChatRealtime';

/**
 * Chat at /chat and /chat/:serviceRequestId (`?thread=` opens an earlier thread). Two panes from
 * 861 px up, else one column with a back link; phones fill the screen above the tab bar (R23 U1).
 */
export default function ChatPage() {
  const { serviceRequestId } = useParams();
  const threadParam = useSearchParams()[0].get(THREAD_PARAM);
  const me = useMe();
  const threads = useChatThreads();
  useChatRealtime();
  const list = allThreads(threads.data);
  const thread = pickThread(list, serviceRequestId, threadParam);

  return (
    <Page className="max-sm:w-full max-sm:flex-1 max-sm:gap-4 max-sm:pt-4 max-sm:pb-4">
      <title>Chat · SUAS</title>
      <h1
        className={cn(
          'heading text-40 max-sm:text-32',
          serviceRequestId !== undefined && 'max-sm:sr-only',
        )}
      >
        Chat
      </h1>
      <div className="grid h-[clamp(480px,calc(100dvh-20rem),720px)] grid-cols-[340px_minmax(0,1fr)] overflow-hidden rounded-12 border border-line bg-white max-[860px]:h-[clamp(360px,calc(100dvh-26rem),720px)] max-[860px]:grid-cols-1 max-sm:h-auto max-sm:min-h-min max-sm:flex-1 max-sm:basis-0">
        <ThreadList
          threads={list}
          more={threads}
          selectedKey={thread === undefined ? undefined : threadKey(thread)}
          isError={threads.isError}
          onRetry={() => void threads.refetch()}
          className={cn(serviceRequestId !== undefined && 'max-[860px]:hidden')}
        />
        <section
          aria-labelledby={serviceRequestId !== undefined ? 'chat-with' : undefined}
          aria-label={serviceRequestId === undefined ? 'Conversation' : undefined}
          className={cn(
            'flex min-h-0 min-w-0 flex-col',
            serviceRequestId === undefined && 'max-[860px]:hidden',
          )}
        >
          {serviceRequestId !== undefined ? (
            <Conversation
              key={`${serviceRequestId}:${threadParam ?? ''}`}
              serviceRequestId={serviceRequestId}
              threadId={threadParam ?? undefined}
              thread={thread}
              meUserId={me.data?.user_id}
            />
          ) : (
            <p className="p-6 text-slate">Choose a conversation to read it.</p>
          )}
        </section>
      </div>
    </Page>
  );
}
