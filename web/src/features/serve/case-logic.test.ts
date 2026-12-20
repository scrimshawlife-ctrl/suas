import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/errors';
import type { ServiceRequestDetail, ServiceRequestStatus } from '../../api/types';
import {
  APPROVAL_POLL_MAX_MS,
  APPROVAL_POLL_STOP_MS,
  REQUEST_POLL_MS,
} from '../../app/poll-intervals';
import {
  attemptLabel,
  awaitingApproval,
  canRelease,
  contactSave,
  isNotHelperError,
  nextStep,
  pollWhileAwaitingApproval,
  statusLabel,
} from './case-logic';

describe('canRelease', () => {
  it('is true only for ACCEPTED and IN_PROGRESS, the statuses with a RELEASE edge', () => {
    expect(canRelease('ACCEPTED')).toBe(true);
    expect(canRelease('IN_PROGRESS')).toBe(true);
    for (const status of ['SUBMITTED', 'ASSIGNED', 'FULFILLED', 'CONFIRMED'] as const) {
      expect(canRelease(status), status).toBe(false);
    }
  });
});

describe('next progress step for the accepter', () => {
  it('offers only the legal forward command', () => {
    expect(nextStep('ACCEPTED', true)).toEqual({ command: 'START', label: "I've started helping" });
    expect(nextStep('IN_PROGRESS', true)).toEqual({ command: 'FULFILL', label: 'Mark as done' });
    expect(nextStep('ASSIGNED', true)?.command).toBe('ACCEPT');
    // DISPATCH.md §14.2: the accepter closes a request the requester confirmed.
    expect(nextStep('CONFIRMED', true)).toEqual({ command: 'CLOSE', label: 'Close this request' });
  });

  it('offers no START until the requester approves the accepter (R19.3)', () => {
    expect(nextStep('ACCEPTED', false)).toBeNull();
  });

  it('offers nothing before or after the helper steps, or for requester-only steps', () => {
    const none: ServiceRequestStatus[] = [
      'CREATED',
      'SUBMITTED',
      'TRIAGED',
      'MATCHING',
      'FULFILLED', // CONFIRM belongs to the requester
      'CLOSED',
      'CANCELLED',
      'DECLINED',
      'EXPIRED',
      'UNFULFILLABLE',
      'ESCALATED',
    ];
    for (const status of none) expect(nextStep(status, true), status).toBeNull();
  });

  it('has a plain label for every status', () => {
    expect(statusLabel('IN_PROGRESS')).toBe('In progress');
    expect(statusLabel('SUBMITTED')).toBe('Taken, not started');
  });
});

describe('contact attempt payloads', () => {
  it('sends "waiting to hear" to log-contact-attempt with a PENDING outcome', () => {
    expect(contactSave('PHONE', 'PENDING')).toEqual({
      route: 'log-contact-attempt',
      body: { channel: 'PHONE', outcome: 'PENDING' },
    });
  });

  it('sends every settled outcome to complete-contact', () => {
    for (const outcome of ['REACHED', 'NO_ANSWER', 'LEFT_MESSAGE', 'DECLINED', 'UNABLE'] as const) {
      expect(contactSave('SMS', outcome)).toEqual({
        route: 'complete-contact',
        body: { channel: 'SMS', outcome },
      });
    }
  });

  it('describes an attempt in plain words', () => {
    const base = {
      contact_attempt_id: 'x',
      case_id: 'c',
      logged_by_user_id: 'u',
      attempted_at: '2026-11-04T12:00:00Z',
    };
    expect(attemptLabel({ ...base, channel: 'PHONE', outcome: 'REACHED' }, 'Marcus')).toBe(
      'Phone call, reached Marcus',
    );
    expect(attemptLabel({ ...base, channel: 'EMAIL', outcome: 'NO_ANSWER' }, '')).toBe(
      'Email, no answer',
    );
  });
});

const ACCEPTED_AT = '2026-11-04T12:00:00Z';
const acceptedAt = Date.parse(ACCEPTED_AT);
const waiting: ServiceRequestDetail = {
  service_request_id: 'r1',
  case_id: 'c1',
  category: 'FOOD',
  status: 'ACCEPTED',
  summary: 'Groceries for two days',
  timing: null,
  meeting_place: null,
  destination: null,
  needed_by_date: null,
  needed_by_part: null,
  created_at: '2026-11-04T11:00:00Z',
  accepted_at: ACCEPTED_AT,
  widened: false,
  county: 'SANTA_CLARA',
  counterpart_display_name: null,
  viewer_role: 'ACCEPTER',
  helper_approved: false,
  outcome: null,
};

describe('awaitingApproval', () => {
  it('is true only for an ACCEPTED request whose accepter is not yet approved', () => {
    expect(awaitingApproval({ status: 'ACCEPTED', helper_approved: false })).toBe(true);
    expect(awaitingApproval({ status: 'ACCEPTED', helper_approved: true })).toBe(false);
    expect(awaitingApproval({ status: 'IN_PROGRESS', helper_approved: false })).toBe(false);
  });
});

describe('pollWhileAwaitingApproval', () => {
  const pollAfter = (ms: number) => pollWhileAwaitingApproval(waiting, acceptedAt + ms);

  it('first polls after 15 s, then waits as long again as already waited', () => {
    expect(pollAfter(0)).toBe(REQUEST_POLL_MS);
    expect(pollAfter(15_000)).toBe(15_000);
    expect(pollAfter(30_000)).toBe(30_000);
    expect(pollAfter(60_000)).toBe(60_000);
  });

  it('never waits longer than the cap, nor less than 15 s on a skewed clock', () => {
    expect(pollAfter(120_000)).toBe(APPROVAL_POLL_MAX_MS);
    expect(pollAfter(APPROVAL_POLL_STOP_MS - 1)).toBe(APPROVAL_POLL_MAX_MS);
    expect(pollAfter(-60_000)).toBe(REQUEST_POLL_MS);
  });

  it('stops 24 h after the accept, at the release, 723 polls in all (not 5,760)', () => {
    expect(pollAfter(APPROVAL_POLL_STOP_MS)).toBe(false);
    let polls = 0;
    for (let at = 0, next = pollAfter(0); next !== false; next = pollAfter(at)) {
      at += next;
      polls += 1;
    }
    expect(polls).toBe(723);
  });

  it('stops once approved, past ACCEPTED, with no data, or with no accept time', () => {
    const now = acceptedAt + 15_000;
    expect(pollWhileAwaitingApproval({ ...waiting, helper_approved: true }, now)).toBe(false);
    expect(pollWhileAwaitingApproval({ ...waiting, status: 'IN_PROGRESS' }, now)).toBe(false);
    expect(pollWhileAwaitingApproval(undefined, now)).toBe(false);
    expect(pollWhileAwaitingApproval({ ...waiting, accepted_at: null }, now)).toBe(false);
  });

  it('does not poll when accepted_at is not a date', () => {
    const now = acceptedAt + 15_000;
    expect(pollWhileAwaitingApproval({ ...waiting, accepted_at: 'not-a-date' }, now)).toBe(false);
    expect(pollWhileAwaitingApproval({ ...waiting, accepted_at: '' }, now)).toBe(false);
  });

  it('treats a future accepted_at as just accepted', () => {
    expect(pollAfter(-10 * 60_000)).toBe(REQUEST_POLL_MS);
  });
});

describe('isNotHelperError', () => {
  it('reads a malformed id in the address (400) as not found, like a 404 or 403', () => {
    expect(isNotHelperError(new ApiError(400, 'VALIDATION_FAILED', 'Bad id.'))).toBe(true);
    expect(isNotHelperError(new ApiError(404, 'NOT_FOUND', 'Not found.'))).toBe(true);
    expect(isNotHelperError(new ApiError(403, 'FORBIDDEN', 'No.'))).toBe(true);
    expect(isNotHelperError(new ApiError(500, 'INTERNAL', 'Oops.'))).toBe(false);
    expect(isNotHelperError(new TypeError('Failed to fetch'))).toBe(false);
  });
});
