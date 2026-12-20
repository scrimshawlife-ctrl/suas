import { uniqueBy } from '../../lib/unique-by';
import type { NotificationItem } from './api';

/**
 * Plain sentence for each `reason` the server sends: src/notifications/templates.ts and
 * src/coordination/request-notices.ts. The one map for both the Notifications page and the
 * Serve Alerts card. The `auth.*` sign-in codes are not listed because both screens hide them.
 */
export const REASON_TEXT: Readonly<Record<string, string>> = {
  trusted_contact_alert:
    'Someone who named you as a trusted contact asked SUAS to send you this notice. This notice does not describe their situation.',
  trusted_contact_invited:
    'A Veteran named you as a trusted contact. Open Invitations to see who and to accept.',
  service_request_expired: 'Your request expired before anyone took it.',
  service_request_released: 'The helper released your request. It is back on the open list.',
  service_request_helper_offered:
    'Someone offered to help with your request. Open it to approve or decline them.',
  service_request_helper_declined:
    'The Veteran chose not to go ahead with your offer. That request is no longer yours.',
  service_request_helper_approval_expired:
    "The Veteran didn't approve your offer within 24 hours. That request is no longer yours.",
  service_request_disputed:
    'The Veteran said they did not get the help yet. Open the request to keep helping, mark it done again, or release it.',
  service_request_thanked: 'The Veteran sent you a thank-you.',
  service_request_outcome_pending: 'Did you get the help? Open your request to answer.',
};

export const FALLBACK_TEXT = 'You have a new update.';

export function describeReason(reason: string): string {
  return Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason]! : FALLBACK_TEXT;
}

/** Sign-in codes are noise here, and a cancelled notification was never sent. */
export function isShown(item: Pick<NotificationItem, 'reason' | 'cancelled_at'>): boolean {
  return !item.reason.startsWith('auth.') && item.cancelled_at === null;
}

/**
 * Newest first, each notification once (pages can overlap between polls). Notifications with no
 * send time yet come first: they are the newest.
 */
export function newestFirst(items: readonly NotificationItem[]): NotificationItem[] {
  return uniqueBy(items.filter(isShown), (n) => n.notification_id).sort((a, b) => {
    if (a.sent_at === b.sent_at) return 0;
    if (a.sent_at === null) return -1;
    if (b.sent_at === null) return 1;
    return b.sent_at.localeCompare(a.sent_at);
  });
}

/** When a notification was sent, by what the server recorded for its delivery. */
export function describeWhen(
  item: Pick<NotificationItem, 'delivery_status' | 'sent_at'>,
  formatDate: (iso: string) => string,
): string {
  if (
    item.delivery_status === 'FAILED' ||
    item.delivery_status === 'BOUNCED' ||
    item.delivery_status === 'UNDELIVERABLE'
  ) {
    return 'Could not be delivered';
  }
  if (item.delivery_status === 'QUEUED' || item.sent_at === null) return 'Waiting to send';
  return formatDate(item.sent_at);
}
