import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/errors';
import type { ServiceRequestStatus } from '../../api/types';
import {
  attemptLabel,
  canRelease,
  contactSave,
  isNotHelperError,
  nextStep,
  statusLabel,
} from './case-logic';

describe('canRelease', () => {
  it('is true only for ACCEPTED, the one status with a RELEASE edge', () => {
    expect(canRelease('ACCEPTED')).toBe(true);
    for (const status of ['SUBMITTED', 'ASSIGNED', 'IN_PROGRESS', 'FULFILLED'] as const) {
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

describe('isNotHelperError', () => {
  it('reads a malformed id in the address (400) as not found, like a 404 or 403', () => {
    expect(isNotHelperError(new ApiError(400, 'VALIDATION_FAILED', 'Bad id.'))).toBe(true);
    expect(isNotHelperError(new ApiError(404, 'NOT_FOUND', 'Not found.'))).toBe(true);
    expect(isNotHelperError(new ApiError(403, 'FORBIDDEN', 'No.'))).toBe(true);
    expect(isNotHelperError(new ApiError(500, 'INTERNAL', 'Oops.'))).toBe(false);
    expect(isNotHelperError(new TypeError('Failed to fetch'))).toBe(false);
  });
});
