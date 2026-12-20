import { describe, expect, it } from 'vitest';
import type { NotificationItem } from './api';
import {
  describeReason,
  describeWhen,
  FALLBACK_TEXT,
  newestFirst,
  REASON_TEXT,
} from './notification-reasons';

function item(
  id: string,
  reason: string,
  sent_at: string | null,
  cancelled_at: string | null = null,
): NotificationItem {
  return {
    notification_id: id,
    reason,
    channel: 'IN_APP',
    delivery_status: 'SENT',
    attempt_count: 1,
    subject_type: null,
    subject_id: null,
    sent_at,
    cancelled_at,
  };
}

describe('notification reasons', () => {
  it('has a sentence for each reason the server sends except the sign-in codes', () => {
    expect(Object.keys(REASON_TEXT).sort()).toEqual([
      'service_request_disputed',
      'service_request_expired',
      'service_request_helper_approval_expired',
      'service_request_helper_declined',
      'service_request_helper_offered',
      'service_request_outcome_pending',
      'service_request_released',
      'service_request_thanked',
      'trusted_contact_alert',
      'trusted_contact_invited',
    ]);
    expect(describeReason('trusted_contact_invited')).toMatch(/Open Invitations/);
  });

  it('words the expiry and release notices plainly', () => {
    expect(describeReason('service_request_expired')).toBe(
      'Your request expired before anyone took it.',
    );
    expect(describeReason('service_request_released')).toBe(
      'The helper released your request. It is back on the open list.',
    );
  });

  it('words the outcome check notices with fixed text (R22.10)', () => {
    expect(describeReason('service_request_disputed')).toBe(
      'The Veteran said they did not get the help yet. Open the request to keep helping, mark it done again, or release it.',
    );
    expect(describeReason('service_request_thanked')).toBe('The Veteran sent you a thank-you.');
    expect(describeReason('service_request_outcome_pending')).toBe(
      'Did you get the help? Open your request to answer.',
    );
  });

  it('falls back for a code it does not know, including inherited object keys', () => {
    expect(describeReason('something.new')).toBe(FALLBACK_TEXT);
    expect(describeReason('constructor')).toBe(FALLBACK_TEXT);
  });

  it('hides sign-in codes and cancelled sends, newest first, unsent first', () => {
    const list = newestFirst([
      item('old', 'service_request_expired', '2026-11-01T00:00:00Z'),
      item('code', 'auth.email_otp', '2026-11-04T00:00:00Z'),
      item('new', 'service_request_released', '2026-11-03T00:00:00Z'),
      item('gone', 'service_request_expired', null, '2026-11-02T00:00:00Z'),
      item('queued', 'trusted_contact_alert', null),
    ]);
    expect(list.map((n) => n.notification_id)).toEqual(['queued', 'new', 'old']);
  });

  it('shows a notification once when two loaded pages both hold it (r247 F1)', () => {
    const list = newestFirst([
      item('new', 'service_request_released', '2026-11-03T00:00:00Z'),
      item('old', 'service_request_expired', '2026-11-01T00:00:00Z'),
      item('old', 'service_request_expired', '2026-11-01T00:00:00Z'),
    ]);
    expect(list.map((n) => n.notification_id)).toEqual(['new', 'old']);
  });
});

describe('notification sentences and dates', () => {
  it('the trusted contact notice carries the template disclaimer', () => {
    expect(describeReason('trusted_contact_alert')).toContain(
      'This notice does not describe their situation.',
    );
  });

  it('dates follow the delivery status', () => {
    const fmt = (iso: string) => `on ${iso}`;
    const sent = '2026-11-03T00:00:00Z';
    expect(describeWhen({ delivery_status: 'QUEUED', sent_at: null }, fmt)).toBe('Waiting to send');
    expect(describeWhen({ delivery_status: 'SENT', sent_at: null }, fmt)).toBe('Waiting to send');
    for (const status of ['FAILED', 'BOUNCED', 'UNDELIVERABLE'] as const) {
      expect(describeWhen({ delivery_status: status, sent_at: null }, fmt)).toBe(
        'Could not be delivered',
      );
      expect(describeWhen({ delivery_status: status, sent_at: sent }, fmt)).toBe(
        'Could not be delivered',
      );
    }
    expect(describeWhen({ delivery_status: 'SENT', sent_at: sent }, fmt)).toBe(`on ${sent}`);
    expect(describeWhen({ delivery_status: 'DELIVERED', sent_at: sent }, fmt)).toBe(`on ${sent}`);
  });
});
