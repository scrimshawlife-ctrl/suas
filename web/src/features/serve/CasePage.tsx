import { useEffect, useState, type ReactNode } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import { hasApiCode, isMissingRecord } from '../../api/errors';
import { useInfiniteServiceRequests, useServiceRequest } from '../../api/service-requests';
import type { ServiceRequestDetail } from '../../api/types';
import { paths } from '../../app/paths';
import { BackLink } from '../../components/BackLink';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { ChatIcon, MapPinIcon } from '../../components/icons';
import { NEEDS } from '../../components/needs';
import { Page } from '../../components/Page';
import { ShowMoreButton, type PagedList } from '../../components/ShowMoreButton';
import { StatusChip } from '../../components/StatusChip';
import { formatDateTime } from '../../lib/format-date';
import { firstName } from '../../lib/people';
import { useSingleFlight } from '../../lib/single-flight';
import { ReportOrBlockLink } from '../safety/SafetyDialogs';
import { useCaseServiceRequests, useContactAttempts, useRunStep, useSupportCase } from './api';
import { summaryOrCategory } from './board';
import {
  AWAITING_APPROVAL_MESSAGE,
  DISPUTED_MESSAGE,
  NOT_FOUND_MESSAGE,
  attemptLabel,
  attemptsOldestFirst,
  awaitingApproval,
  type ContactAttempt,
  canRelease,
  commandErrorMessage,
  isNotHelperError,
  nextStep,
  outcomeHeading,
  pollWhileAwaitingApproval,
  statusKind,
  statusLabel,
} from './case-logic';
import { ContactLog } from './ContactLog';
import { ReleaseDialog } from './ReleaseDialog';
import { WrapUpCard } from './WrapUpCard';
import { uniqueBy } from '../../lib/unique-by';

export default function CasePage() {
  const { id } = useParams();
  const request = useServiceRequest(id, { refetchInterval: pollWhileAwaitingApproval });
  const caseId = request.data?.case_id;
  const attempts = useContactAttempts(caseId);

  if (hasApiCode(request.error, 'COUNTY_REQUIRED')) return <Navigate to={paths.welcome} replace />;
  if (id !== undefined && isMissingRecord(request.error)) return <CancelledOrNotFound id={id} />;
  // Only the accepter may read the contact log, so a 403 there means this is not their case.
  if (isNotHelperError(request.error) || isNotHelperError(attempts.error)) return <NotFound />;
  // A failed "Show more" keeps the attempts already loaded.
  if (request.isError || (attempts.isError && !attempts.data)) {
    return (
      <Shell>
        <Card className="flex flex-col items-start gap-3">
          <p role="alert" className="font-bold">
            We couldn't load this request.
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              void request.refetch();
              void attempts.refetch();
            }}
          >
            Try again
          </Button>
        </Card>
      </Shell>
    );
  }
  if (!request.data || !attempts.data) {
    return (
      <Shell>
        <p role="status" className="text-slate">
          Loading the request…
        </p>
      </Shell>
    );
  }

  return (
    <CaseView
      request={request.data}
      attempts={attempts.data.pages.flatMap((page) => page.contact_attempts)}
      moreAttempts={attempts}
    />
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <Page className="gap-6 pt-8">
      <title>Case · SUAS</title>
      <BackLink to={paths.serve}>Back to Serve</BackLink>
      {children}
    </Page>
  );
}

function NotFound() {
  return (
    <Shell>
      <h1 className="heading text-32">{NOT_FOUND_MESSAGE}</h1>
      <p className="text-slate">
        It may have been taken by someone else, or it isn't yours to see.
      </p>
      <Button href={paths.serve} className="self-start">
        Back to Serve
      </Button>
    </Shell>
  );
}

/** The most `mine` pages a not-found lookup reads; a URL that is not the helper's stops here. */
const CANCELLED_SEARCH_PAGES = 10;

/**
 * R19.1 (released in SUAS-specs 0.12.0): a cancel ends the helper's read of the request (404) but
 * not their case standing. Its case id comes from the helper's own `mine` list, refetched because a
 * cached copy can predate the cancel; anything else, a failed page, or one past the search bound,
 * is not found.
 */
function CancelledOrNotFound({ id }: { id: string }) {
  const mine = useInfiniteServiceRequests('mine', { refetchOnMount: 'always' });
  const cancelled = mine.data?.pages
    .flatMap((page) => page.service_requests)
    .find((item) => item.service_request_id === id && item.status === 'CANCELLED');
  const { isFetching, isError, fetchNextPage } = mine;
  // Keyed on the page count too: a fast page can land without a visible isFetching change.
  const loadedPages = mine.data?.pages.length ?? 0;
  const hasNextPage = mine.hasNextPage && loadedPages < CANCELLED_SEARCH_PAGES;
  const searching = cancelled === undefined && !isError && (isFetching || hasNextPage);
  useEffect(() => {
    if (cancelled === undefined && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [cancelled, hasNextPage, isFetching, isError, fetchNextPage, loadedPages]);

  if (cancelled?.case_id) return <CancelledCase caseId={cancelled.case_id} />;
  if (searching) {
    return (
      <Shell>
        <p role="status" className="text-slate">
          Loading the request…
        </p>
      </Shell>
    );
  }
  return <NotFound />;
}

/** The wrap-up of a case whose request the Veteran cancelled; no request details remain. */
function CancelledCase({ caseId }: { caseId: string }) {
  const supportCase = useSupportCase(caseId);
  if (supportCase.isError) return <NotFound />;
  if (!supportCase.data) {
    return (
      <Shell>
        <p role="status" className="text-slate">
          Loading the request…
        </p>
      </Shell>
    );
  }
  return (
    <Shell>
      <h1 className="heading text-32">This request was cancelled</h1>
      <p className="text-slate">
        The person you were helping cancelled it, so its details and chat are closed.
      </p>
      <WrapUpCard caseId={caseId} />
    </Shell>
  );
}

function CaseView({
  request,
  attempts,
  moreAttempts,
}: {
  request: ServiceRequestDetail;
  attempts: ContactAttempt[];
  moreAttempts: PagedList;
}) {
  const need = NEEDS[request.category];
  const requester = firstName(request.counterpart_display_name);
  const title = summaryOrCategory(request.summary, request.category);

  return (
    <Page className="gap-6 pt-8">
      <title>{`${title} · SUAS`}</title>
      <BackLink to={paths.serve}>Back to Serve</BackLink>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <span
              className={`inline-flex min-h-8 items-center rounded-pill px-3.5 py-0.5 text-16 font-bold text-white ${need.fill}`}
            >
              {need.label}
            </span>
            {/* Role-based: this is the accepter's view. History below is the timed fact and is
                omitted when no accept time is recorded (accepted_at null). */}
            <StatusChip kind="ok">You accepted</StatusChip>
          </div>
          <h1 className="heading text-48 [overflow-wrap:anywhere] max-sm:text-32">{title}</h1>
        </div>
        {/* R19.3: chat opens once the requester approves this helper. */}
        {request.helper_approved ? (
          <Button href={paths.chatThread(request.service_request_id)} icon={<ChatIcon />}>
            {requester ? `Open chat with ${requester}` : 'Open chat'}
          </Button>
        ) : null}
      </div>

      {/* grid-cols-1 bounds the phone column: WebKit sizes an implicit track to the text's
          min-content, which ignores overflow-wrap:anywhere there, so long text widened the page. */}
      <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <OutcomeCard request={request} />
          <WhatsNeeded request={request} />
          {request.viewer_role === 'ACCEPTER' ? <WrapUpCard caseId={request.case_id} /> : null}
          <ContactLog caseId={request.case_id} />
        </div>
        <aside className="flex min-w-0 flex-col gap-4">
          <Progress request={request} />
          <History
            request={request}
            attempts={attempts}
            moreAttempts={moreAttempts}
            requester={requester}
          />
          <CaseRequests request={request} />
          <ReportOrBlockLink serviceRequestId={request.service_request_id} />
        </aside>
      </div>
    </Page>
  );
}

/**
 * R22.10: the requester's Yes or Partly, and their thank-you if they left one, in a quiet card.
 * A No is shown in Progress instead, where the helper's next steps are.
 */
function OutcomeCard({ request }: { request: ServiceRequestDetail }) {
  const outcome = request.outcome;
  if (!outcome || outcome.answer === 'NO') return null;
  return (
    <Card aria-labelledby="outcome" padding="lg" className="flex flex-col gap-3 max-sm:p-5">
      <h2 id="outcome" className="text-20 font-bold">
        {outcomeHeading(outcome.answer)}
      </h2>
      {outcome.thanks ? (
        <p className="text-18 [overflow-wrap:anywhere]">“{outcome.thanks}”</p>
      ) : null}
    </Card>
  );
}

function WhatsNeeded({ request }: { request: ServiceRequestDetail }) {
  const rows: { label: string; value: string | null; pin?: boolean }[] = [
    { label: 'Requested by', value: request.counterpart_display_name },
    { label: 'When', value: request.timing },
    { label: 'Where to meet', value: request.meeting_place, pin: true },
    { label: 'Going to', value: request.destination ?? null },
  ];
  return (
    <Card aria-labelledby="details" padding="lg" className="flex flex-col gap-5 max-sm:p-5">
      <h2 id="details" className="text-22 font-bold">
        What's needed
      </h2>
      {request.summary ? (
        <p className="text-20 leading-[1.55] [overflow-wrap:anywhere] [word-break:break-word]">
          “{request.summary}”
        </p>
      ) : null}
      <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-5 gap-y-3.5 max-sm:grid-cols-1 max-sm:gap-y-0.5">
        {rows
          .filter((row) => row.value !== null && row.value !== '')
          .map((row) => (
            <div key={row.label} className="contents">
              <dt className="font-bold text-slate">{row.label}</dt>
              <dd className="flex gap-2 max-sm:mb-2.5">
                {row.pin ? <MapPinIcon className="mt-0.5 shrink-0" /> : null}
                <span className="min-w-0 [overflow-wrap:anywhere] [word-break:break-word]">
                  {row.value}
                </span>
              </dd>
            </div>
          ))}
      </dl>
    </Card>
  );
}

function Progress({ request }: { request: ServiceRequestDetail }) {
  const step = nextStep(request.status, request.helper_approved);
  const run = useRunStep(request.service_request_id);
  const flight = useSingleFlight();
  const navigate = useNavigate();
  const [releasing, setReleasing] = useState(false);
  return (
    <Card aria-labelledby="progress" padding="lg" className="flex flex-col gap-3 max-sm:p-5">
      <h2 id="progress" className="text-20 font-bold">
        Progress
      </h2>
      <p role="status" className="flex items-center gap-2 font-bold">
        <StatusChip kind={statusKind(request.status)}>{statusLabel(request.status)}</StatusChip>
      </p>
      {request.status === 'IN_PROGRESS' && request.outcome?.answer === 'NO' ? (
        <p className="rounded-8 bg-mist px-4.5 py-4">{DISPUTED_MESSAGE}</p>
      ) : null}
      {step ? (
        <Button
          className="self-start"
          disabled={run.isPending}
          onClick={() => flight(() => run.mutateAsync(step))}
        >
          {run.isPending ? 'Saving…' : step.label}
        </Button>
      ) : null}
      {canRelease(request.status) ? (
        <Button
          variant="secondary"
          className="self-start"
          onClick={() => {
            setReleasing(true);
          }}
        >
          Release this request
        </Button>
      ) : null}
      {releasing ? (
        <ReleaseDialog
          serviceRequestId={request.service_request_id}
          onClose={() => {
            setReleasing(false);
          }}
          // The URL changes before a transition renders the next screen; render /serve at once
          // so Back right after a release cannot keep this released case mounted.
          onReleased={() => void navigate(paths.serve, { flushSync: true })}
        />
      ) : null}
      {awaitingApproval(request) ? <p className="text-slate">{AWAITING_APPROVAL_MESSAGE}</p> : null}
      {request.status === 'FULFILLED' ? (
        <p className="text-slate">
          Waiting for {request.counterpart_display_name ?? 'the person you helped'} to say whether
          they got the help.
        </p>
      ) : null}
      {run.isError ? (
        <p role="alert" className="font-bold">
          {commandErrorMessage(run.error)}
        </p>
      ) : null}
    </Card>
  );
}

function History({
  request,
  attempts,
  moreAttempts,
  requester,
}: {
  request: ServiceRequestDetail;
  attempts: ContactAttempt[];
  moreAttempts: PagedList;
  requester: string;
}) {
  const events = [
    { key: 'opened', label: 'Request opened', when: request.created_at },
    ...(request.accepted_at
      ? [{ key: 'accepted', label: 'You accepted', when: request.accepted_at }]
      : []),
    ...attemptsOldestFirst(attempts).map((attempt) => ({
      key: attempt.contact_attempt_id,
      label: attemptLabel(attempt, requester),
      when: attempt.attempted_at,
    })),
  ].sort((a, b) => Date.parse(a.when) - Date.parse(b.when));
  return (
    <Card aria-labelledby="history" padding="lg" className="max-sm:p-5">
      <h2 id="history" className="mb-4 text-20 font-bold">
        History
      </h2>
      <ol>
        {events.map((event) => (
          <li
            key={event.key}
            className="relative pb-4.5 pl-7 before:absolute before:top-2.5 before:-bottom-2 before:left-1.5 before:w-0.5 before:bg-line last:pb-0 last:before:hidden"
          >
            <span
              aria-hidden="true"
              className="absolute top-1.5 left-0 size-3.5 rounded-full bg-harbor"
            />
            <span className="block font-bold">{event.label}</span>
            <span className="text-16 text-slate">{formatDateTime(event.when)}</span>
          </li>
        ))}
      </ol>
      <ShowMoreButton list={moreAttempts} className="mt-4" />
    </Card>
  );
}

function CaseRequests({ request }: { request: ServiceRequestDetail }) {
  const list = useCaseServiceRequests(request.case_id);
  const items = uniqueBy(
    list.data?.pages.flatMap((page) => page.service_requests) ?? [],
    (item) => item.service_request_id,
  );
  return (
    <Card aria-labelledby="sr" padding="lg" className="flex flex-col gap-3 max-sm:p-5">
      <h2 id="sr" className="text-20 font-bold">
        Service requests
      </h2>
      {list.isPending ? (
        <p role="status" className="text-slate">
          Loading…
        </p>
      ) : null}
      {list.isError && !list.data ? (
        <p role="alert" className="text-slate">
          We couldn't load this list.
        </p>
      ) : null}
      <ul className="flex flex-col gap-3">
        {items.map((item) => (
          <li
            key={item.service_request_id}
            className="flex flex-wrap items-center justify-between gap-2.5"
          >
            <span>{NEEDS[item.category].label}</span>
            <StatusChip kind={statusKind(item.status)}>{statusLabel(item.status)}</StatusChip>
          </li>
        ))}
      </ul>
      <ShowMoreButton list={list} />
    </Card>
  );
}
