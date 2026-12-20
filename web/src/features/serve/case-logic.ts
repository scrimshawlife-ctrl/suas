import { hasApiCode, isApiError, isMissingRecord } from '../../api/errors';
import type { Schemas, ServiceRequestDetail, ServiceRequestStatus } from '../../api/types';
import {
  APPROVAL_POLL_MAX_MS,
  APPROVAL_POLL_STOP_MS,
  REQUEST_POLL_MS,
} from '../../app/poll-intervals';
import type { StatusKind } from '../../components/StatusChip';

export type ContactChannel = Schemas['LogContactAttemptRequest']['channel'];
export type ContactOutcome = Schemas['ContactAttempt']['outcome'];
export type ContactAttempt = Schemas['ContactAttempt'];

/** Channel pills, in the order and words of the Case board. */
export const CHANNEL_OPTIONS: readonly { value: ContactChannel; label: string }[] = [
  { value: 'PHONE', label: 'Phone' },
  { value: 'SMS', label: 'Text' },
  { value: 'IN_APP', label: 'In the app' },
  { value: 'EMAIL', label: 'Email' },
];

/** Outcome pills, in the order and words of the Case board. */
export const OUTCOME_OPTIONS: readonly { value: ContactOutcome; label: string }[] = [
  { value: 'REACHED', label: 'Reached them' },
  { value: 'NO_ANSWER', label: 'No answer' },
  { value: 'LEFT_MESSAGE', label: 'Left a message' },
  { value: 'DECLINED', label: 'They declined' },
  { value: 'UNABLE', label: "Couldn't try" },
  { value: 'PENDING', label: 'Waiting to hear' },
];

export type ContactSave =
  | { route: 'log-contact-attempt'; body: { channel: ContactChannel; outcome: 'PENDING' } }
  | {
      route: 'complete-contact';
      body: { channel: ContactChannel; outcome: Exclude<ContactOutcome, 'PENDING'> };
    };

/**
 * src/http/routes/contact-log.ts: `log-contact-attempt` accepts only the PENDING outcome
 * ("waiting to hear"); `complete-contact` accepts the five settled outcomes.
 */
export function contactSave(channel: ContactChannel, outcome: ContactOutcome): ContactSave {
  if (outcome === 'PENDING') {
    return { route: 'log-contact-attempt', body: { channel, outcome } };
  }
  return { route: 'complete-contact', body: { channel, outcome } };
}

const CHANNEL_HISTORY: Record<ContactChannel, string> = {
  PHONE: 'Phone call',
  SMS: 'Text message',
  IN_APP: 'Message in the app',
  EMAIL: 'Email',
};

/** "Phone call, reached Marcus". `name` is the requester's first name. */
export function attemptLabel(attempt: ContactAttempt, name: string): string {
  const who = name || 'them';
  const outcome: Record<ContactOutcome, string> = {
    REACHED: `reached ${who}`,
    NO_ANSWER: 'no answer',
    LEFT_MESSAGE: 'left a message',
    DECLINED: `${who} declined`,
    UNABLE: "couldn't try",
    PENDING: 'waiting to hear',
  };
  return `${CHANNEL_HISTORY[attempt.channel]}, ${outcome[attempt.outcome]}`;
}

/** Oldest first, as the History card is drawn. */
export function attemptsOldestFirst(attempts: readonly ContactAttempt[]): ContactAttempt[] {
  return [...attempts].sort((a, b) => Date.parse(a.attempted_at) - Date.parse(b.attempted_at));
}

export interface NextStep {
  command: 'ACCEPT' | 'START' | 'FULFILL' | 'CLOSE';
  label: string;
}

/**
 * The one legal forward step the accepter may run (src/coordination/request-transitions.ts,
 * DISPATCH.md §4, §14.2: the accepter closes a CONFIRMED request). CONFIRM and CANCEL belong
 * to the requester; the earlier system steps (TRIAGE, START_MATCHING, ASSIGN) are not offered.
 * START waits for the requester to approve the accepter (R19.3).
 */
export function nextStep(status: ServiceRequestStatus, approved: boolean): NextStep | null {
  if (status === 'ACCEPTED' && !approved) return null;
  switch (status) {
    case 'ASSIGNED':
      return { command: 'ACCEPT', label: "I'll take this one" };
    case 'ACCEPTED':
      return { command: 'START', label: "I've started helping" };
    case 'IN_PROGRESS':
      return { command: 'FULFILL', label: 'Mark as done' };
    case 'CONFIRMED':
      return { command: 'CLOSE', label: 'Close this request' };
    default:
      return null;
  }
}

/**
 * The server accepts RELEASE from ACCEPTED and, since R22.10, IN_PROGRESS (for example after the
 * requester answers No), and only for the accepter (the case page's viewer).
 */
export function canRelease(status: ServiceRequestStatus): boolean {
  return status === 'ACCEPTED' || status === 'IN_PROGRESS';
}

/** What the helper reads after the requester answers No and the request is back with them. */
export const DISPUTED_MESSAGE =
  'They said they did not get the help yet. You can keep helping, mark it done again, or release it.';

/** "They said: Yes" for the helper's quiet outcome card; a No has its own message instead. */
export function outcomeHeading(answer: 'YES' | 'PARTLY'): string {
  return `They said: ${answer === 'YES' ? 'Yes' : 'Partly'}`;
}

/** TERMINAL_REQUEST_STATUSES in src/coordination/request-transitions.ts. */
const FINAL_STATUSES: readonly ServiceRequestStatus[] = [
  'CLOSED',
  'CANCELLED',
  'EXPIRED',
  'UNFULFILLABLE',
];

/** The server resolves a Case only when it has requests and every one is final (CASES.md §7). */
export function allRequestsFinal(statuses: readonly ServiceRequestStatus[]): boolean {
  return statuses.length > 0 && statuses.every((status) => FINAL_STATUSES.includes(status));
}

/** Matches `reason` max(512) in src/http/routes/service-requests.ts. */
export const RELEASE_REASON_MAX = 512;

/**
 * Matches the 2000-character `reason` and contact-log `note` limits on the case routes
 * (src/http/routes/cases.ts, contact-attempts). Settlement text has no documented limit of its own.
 */
export const CASE_TEXT_MAX = 2000;

/** Plain-word status for the chips and the progress line. */
export function statusLabel(status: ServiceRequestStatus): string {
  switch (status) {
    case 'CREATED':
      return 'Not sent yet';
    case 'SUBMITTED':
    case 'TRIAGED':
    case 'MATCHING':
    case 'ASSIGNED':
      return 'Taken, not started';
    case 'ACCEPTED':
      return 'Ready to start';
    case 'IN_PROGRESS':
      return 'In progress';
    case 'FULFILLED':
      return 'Marked as done';
    case 'CONFIRMED':
      return 'Confirmed';
    case 'CLOSED':
      return 'Closed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'DECLINED':
      return 'Declined';
    case 'EXPIRED':
      return 'Expired';
    case 'UNFULFILLABLE':
      return "Couldn't be filled";
    case 'ESCALATED':
      return 'Under review';
  }
}

export function statusKind(status: ServiceRequestStatus): StatusKind {
  switch (status) {
    case 'IN_PROGRESS':
    case 'FULFILLED':
    case 'CONFIRMED':
      return 'ok';
    case 'ACCEPTED':
      return 'info';
    case 'CLOSED':
    case 'CANCELLED':
    case 'EXPIRED':
    case 'UNFULFILLABLE':
    case 'DECLINED':
      return 'off';
    default:
      return 'wait';
  }
}

export const NOT_FOUND_MESSAGE = "We couldn't find that request.";

/**
 * The helper view is a 404 for anyone who is not the accepter (a 403 on the contact log too);
 * a malformed id in the address (400) is just as missing.
 */
export function isNotHelperError(error: unknown): boolean {
  return isMissingRecord(error) || (isApiError(error) && error.status === 403);
}

/** The accepter waits for the requester's approval (R19.3): no START, chat or meeting place yet. */
export function awaitingApproval(
  request: Pick<ServiceRequestDetail, 'status' | 'helper_approved'>,
): boolean {
  return request.status === 'ACCEPTED' && !request.helper_approved;
}

/**
 * Polls a waiting accepter's request, so the approval shows unprompted. Each wait is as long as
 * the time since the accept (15 s, 15 s, 30 s, 60 s, then every 2 min), so it doubles and survives
 * remounts; it stops 24 h after the accept (the server's release), or at once with no accept time.
 */
export function pollWhileAwaitingApproval(
  request: ServiceRequestDetail | undefined,
  now: number = Date.now(),
): number | false {
  if (request === undefined || !awaitingApproval(request) || request.accepted_at === null) {
    return false;
  }
  const acceptedMs = Date.parse(request.accepted_at);
  // An unparseable accept time would make every wait NaN; treat it like no accept time.
  if (!Number.isFinite(acceptedMs)) return false;
  const waited = now - acceptedMs;
  if (waited >= APPROVAL_POLL_STOP_MS) return false;
  return Math.min(APPROVAL_POLL_MAX_MS, Math.max(REQUEST_POLL_MS, waited));
}

/** Plain words for a failed progress command. */
export const AWAITING_APPROVAL_MESSAGE =
  "Waiting for the Veteran to approve you. You'll see where to meet once they do.";

export function commandErrorMessage(error: unknown): string {
  if (hasApiCode(error, 'ILLEGAL_TRANSITION') || hasApiCode(error, 'STALE_STATE')) {
    return "That step isn't available right now. We refreshed the request.";
  }
  if (hasApiCode(error, 'HELPER_NOT_APPROVED')) return AWAITING_APPROVAL_MESSAGE;
  // Never names who may act, so a 403 does not tell the helper what the server thinks they are.
  if (isApiError(error) && error.status === 403) return "You can't do that on this request.";
  return 'That did not go through. Try again.';
}

/** "Tue 7:42 PM" within the last week, otherwise "Nov 3, 7:42 PM". */
export function formatWhen(iso: string, now: number = Date.now()): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const recent = now - date.getTime() < 6 * 24 * 60 * 60 * 1000 && date.getTime() <= now;
  if (recent) return `${date.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
  return `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}
