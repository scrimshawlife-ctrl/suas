import { describe, expect, it } from 'vitest';
import { describeReason } from '../support/notification-reasons';
import { alertSubjectPath, alertText, type Notification } from './alerts';

function alert(overrides: Partial<Notification> = {}): Notification {
  return {
    notification_id: '00000000-0000-4000-8000-000000000001',
    reason: 'trusted_contact_alert',
    channel: 'IN_APP',
    delivery_status: 'SENT',
    attempt_count: 1,
    subject_type: null,
    subject_id: null,
    sent_at: '2026-11-09T12:00:00Z',
    cancelled_at: null,
    ...overrides,
  };
}

describe('alertSubjectPath', () => {
  it('links a Service Request alert to its Serve case page', () => {
    expect(alertSubjectPath(alert({ subject_type: 'ServiceRequest', subject_id: 'r1' }))).toBe(
      '/serve/requests/r1',
    );
  });

  it("links a requester notice to the person's own request, not the Serve case page", () => {
    for (const reason of [
      'service_request_released',
      'service_request_expired',
      'service_request_helper_offered',
      'service_request_outcome_pending',
    ]) {
      expect(
        alertSubjectPath(alert({ reason, subject_type: 'ServiceRequest', subject_id: 'r1' })),
      ).toBe('/requests/r1');
    }
  });

  it("links the outcome check's helper notices to the Serve case page", () => {
    for (const reason of ['service_request_disputed', 'service_request_thanked']) {
      expect(
        alertSubjectPath(alert({ reason, subject_type: 'ServiceRequest', subject_id: 'r1' })),
      ).toBe('/serve/requests/r1');
    }
  });

  it('leaves a declined or timed-out helper without a link to the request they no longer hold', () => {
    for (const reason of [
      'service_request_helper_declined',
      'service_request_helper_approval_expired',
    ]) {
      expect(
        alertSubjectPath(alert({ reason, subject_type: 'ServiceRequest', subject_id: 'r1' })),
      ).toBeNull();
    }
  });

  it('leaves any other subject, or a missing id, as plain text', () => {
    expect(alertSubjectPath(alert({ subject_type: 'SupportCase', subject_id: 'c1' }))).toBeNull();
    expect(
      alertSubjectPath(alert({ subject_type: 'ServiceRequest', subject_id: null })),
    ).toBeNull();
    expect(alertSubjectPath(alert({ subject_type: 'ServiceRequest', subject_id: '' }))).toBeNull();
    expect(alertSubjectPath(alert())).toBeNull();
  });
});

describe('alertText', () => {
  it('words the expiry and release notices as the Notifications page does', () => {
    // True whether or not someone accepted and then released it: release keeps the clock (R8.4).
    expect(alertText('service_request_expired')).toBe(describeReason('service_request_expired'));
    expect(alertText('service_request_expired')).toBe(
      'Your request expired before anyone took it.',
    );
    expect(alertText('service_request_expired')).not.toMatch(/No one accepted/);
    expect(alertText('service_request_released')).toMatch(/^The helper released your request\./);
  });
});
