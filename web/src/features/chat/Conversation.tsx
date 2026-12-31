import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { ChatThread } from '../../api/types';
import { paths } from '../../app/paths';
import { BackLink } from '../../components/BackLink';
import { Button } from '../../components/Button';
import { SafetyDialogs, type SafetyStep } from '../safety/SafetyDialogs';
import { useChatMessages } from './api';
import { AssistPanel, CatchUpButton } from './ChatAssist';
import { ChatCrisisPanel } from './ChatCrisisPanel';
import { Composer } from './Composer';
import {
  ASSIST_CRISIS_LINE,
  CHECKING_LINE,
  CLOSED_LINE,
  conversationErrorText,
  counterpartName,
  isPermanentConversationError,
  REQUESTER_ASSIST_NOTICE,
  systemLine,
  threadTitle,
} from './copy';
import { isMine, toOldestFirst } from './messages';
import { MessageList } from './MessageList';
import { useOutbox } from './outbox';
import { helperAssist, isReadOnly, requesterAssistNotice, threadKey } from './threads';
import { ThreadMenu } from './ThreadMenu';
import { seenStore } from './unread';
import { useChatAssist } from './useChatAssist';

const NOTE_CLASS = 'border-t border-line px-5 py-4 text-slate max-sm:px-4';

export interface ConversationProps {
  serviceRequestId: string;
  /** A named earlier thread to read; absent means the live thread. */
  threadId?: string | undefined;
  thread: ChatThread | undefined;
  meUserId: string | undefined;
}

/** Header, message column and composer for one request's chat. */
export function Conversation({ serviceRequestId, threadId, thread, meUserId }: ConversationProps) {
  const messagesQuery = useChatMessages(serviceRequestId, threadId);
  const outbox = useOutbox(serviceRequestId);
  const name = counterpartName(thread);
  const messages = toOldestFirst(messagesQuery.data);
  const newest = messages[messages.length - 1];
  const assist = useChatAssist(serviceRequestId);
  // A crisis reply turns assistance off for the rest of this conversation.
  const helperTools = helperAssist(thread) && !assist.crisis;
  // A thread exists only once someone accepted, so there is another party to report or block.
  const [safety, setSafety] = useState<SafetyStep | null>(null);
  const canReport = thread !== undefined;
  // A re-read that now answers 404 or 409 (a block ends chat, R22.12) outranks the messages
  // already on screen, so the conversation shows its closed state instead of a live composer.
  const closedSinceLoad =
    messagesQuery.isRefetchError && isPermanentConversationError(messagesQuery.error);

  // One crisis panel at a time: above the composer after a crisis send (carrying the helper's
  // line too), otherwise under the header when assistance found crisis language.
  const listShown = messagesQuery.data !== undefined && !closedSinceLoad;
  const sendCrisis = outbox.crisis && listShown;
  const assistCrisis = helperAssist(thread) && assist.crisis;
  // Phones (R23 U2): the panel stands in for the message list. "Back to messages" closes it until
  // the next crisis notice (each send counts) and returns focus to the title.
  const crisisKey = `${String(outbox.crisisNotices)}:${String(assistCrisis)}`;
  const [crisisClosedFor, setCrisisClosedFor] = useState<string | null>(null);
  const crisisOnPhone = (sendCrisis || assistCrisis) && crisisClosedFor !== crisisKey;
  const title = useRef<HTMLHeadingElement>(null);
  const phoneCrisis = {
    phoneOpen: crisisOnPhone,
    onBack: () => {
      setCrisisClosedFor(crisisKey);
      title.current?.focus();
    },
  };

  const seenKey = thread === undefined ? serviceRequestId : threadKey(thread);
  // The conversation is on screen, so everything up to its newest message counts as read.
  const newestAt = newest?.created_at;
  useEffect(() => {
    if (newestAt !== undefined) seenStore.markSeen(seenKey, Date.parse(newestAt));
  }, [seenKey, newestAt]);

  // Screen readers hear a new incoming message; the first load and our own sends stay quiet.
  const live = useRef<HTMLParagraphElement>(null);
  const lastSeenId = useRef<string | undefined>(undefined);
  const newestId = newest?.chat_message_id;
  const newestIsMine = newest !== undefined && isMine(newest, meUserId);
  useEffect(() => {
    if (newestId === undefined) return;
    const previous = lastSeenId.current;
    lastSeenId.current = newestId;
    if (live.current !== null) {
      live.current.textContent =
        previous !== undefined && previous !== newestId && !newestIsMine
          ? `New message from ${name.replace(/\.$/, '')}.`
          : '';
    }
  }, [newestId, newestIsMine, name]);

  // The thread says which side the person is on: requesters see /requests/:id, accepters the case.
  const requestHref =
    thread === undefined
      ? undefined
      : thread.role === 'REQUESTER'
        ? paths.requestDetail(serviceRequestId)
        : paths.case(serviceRequestId);

  return (
    <>
      <div className="px-5 pt-1 min-[861px]:hidden max-sm:px-4">
        <BackLink to={paths.chat}>All conversations</BackLink>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4 max-sm:px-4">
        {/* min-w-0 and overflow-wrap let a long unbroken request title wrap in the pane (R23 H1). */}
        <div className="flex min-w-0 flex-1 flex-col">
          <h2
            ref={title}
            id="chat-with"
            data-route-focus
            tabIndex={-1}
            className="text-20 font-bold"
          >
            {name}
          </h2>
          {thread !== undefined ? (
            requestHref !== undefined ? (
              <Link
                to={requestHref}
                className="-my-2.5 inline-flex min-h-11 min-w-0 items-center self-start text-16 font-bold [overflow-wrap:anywhere]"
              >
                {threadTitle(thread)}
              </Link>
            ) : (
              <span className="text-16 text-slate [overflow-wrap:anywhere]">
                {threadTitle(thread)}
              </span>
            )
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {helperTools ? <CatchUpButton assist={assist} /> : null}
          {canReport ? <ThreadMenu onReportOrBlock={() => setSafety({ kind: 'choose' })} /> : null}
        </div>
      </div>
      <SafetyDialogs serviceRequestId={serviceRequestId} step={safety} onStep={setSafety} />
      {assistCrisis && !sendCrisis ? (
        <ChatCrisisPanel lead={ASSIST_CRISIS_LINE} edge="top" {...phoneCrisis} />
      ) : helperAssist(thread) && !assistCrisis ? (
        <AssistPanel assist={assist} />
      ) : null}

      {messagesQuery.data === undefined && !messagesQuery.isError ? (
        <p role="status" className="p-6 text-slate">
          Loading messages
        </p>
      ) : !listShown ? (
        <div className="flex flex-col items-start gap-3 p-6">
          <p role="alert">{conversationErrorText(messagesQuery.error)}</p>
          {isPermanentConversationError(messagesQuery.error) ? null : (
            <Button variant="secondary" size="small" onClick={() => void messagesQuery.refetch()}>
              Try again
            </Button>
          )}
        </div>
      ) : (
        <>
          <MessageList
            messages={messages}
            pending={outbox.pending}
            meUserId={meUserId}
            counterpart={name}
            openingLine={systemLine(thread)}
            noticeLine={requesterAssistNotice(thread) ? REQUESTER_ASSIST_NOTICE : undefined}
            hasEarlier={messagesQuery.hasNextPage}
            loadingEarlier={messagesQuery.isFetchingNextPage}
            earlierFailed={messagesQuery.isFetchNextPageError}
            onLoadEarlier={async () => !(await messagesQuery.fetchNextPage()).isError}
            onRetry={outbox.retry}
            className={crisisOnPhone ? 'max-sm:hidden' : undefined}
            onReport={
              canReport
                ? (message) =>
                    setSafety({
                      kind: 'report',
                      message: { chat_message_id: message.chat_message_id, body: message.body },
                    })
                : undefined
            }
          />
          <p ref={live} role="status" className="sr-only" />
          {/* R19.7 (released in SUAS-specs 0.12.0): a sent message with crisis language brings up
              the released panel above the composer, for the sender only. */}
          {sendCrisis ? (
            <ChatCrisisPanel
              lead={assistCrisis ? ASSIST_CRISIS_LINE : undefined}
              edge="bottom"
              {...phoneCrisis}
            />
          ) : null}
          {/* A post always goes to the live thread, so a named thread gets no composer until the
              list has shown it is live. */}
          {isReadOnly(thread) ? (
            <p className={NOTE_CLASS}>{CLOSED_LINE}</p>
          ) : threadId !== undefined && thread === undefined ? (
            <p role="status" className={NOTE_CLASS}>
              {CHECKING_LINE}
            </p>
          ) : (
            <Composer name={name} onSend={outbox.send} assist={helperTools ? assist : undefined} />
          )}
        </>
      )}
    </>
  );
}
