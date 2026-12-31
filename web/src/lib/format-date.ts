import { pacificDate } from './pacific-date';

/**
 * Timestamps as people read them, in `America/Los_Angeles` whatever the browser's zone: every
 * launch county is there, and the needed-by day uses the same zone (R22.2). One wording for
 * chat, the Case history and request progress, so a time reads the same on every screen.
 */
const ZONE = 'America/Los_Angeles';
const timeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE,
  hour: 'numeric',
  minute: '2-digit',
});
const weekdayFormat = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, weekday: 'short' });
const monthDayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE,
  month: 'short',
  day: 'numeric',
});

function parse(iso: string): Date | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Whole Pacific calendar days from `date` to `now`; negative for a future date. */
function daysAgo(date: Date, now: Date): number {
  return Math.round((Date.parse(pacificDate(now)) - Date.parse(pacificDate(date))) / 86_400_000);
}

/** "8:14 PM". Empty if not a date. */
export function formatTime(iso: string): string {
  const date = parse(iso);
  return date ? timeFormat.format(date) : '';
}

/** "Tue" from today back six days, "Nov 3" otherwise. Empty if not a date. */
export function formatDay(iso: string, now: Date = new Date()): string {
  const date = parse(iso);
  if (!date) return '';
  const days = daysAgo(date, now);
  return days >= 0 && days < 7 ? weekdayFormat.format(date) : monthDayFormat.format(date);
}

/** "8:14 PM" today, "Tue 8:14 PM" in the six days before, "Nov 3, 8:14 PM" otherwise. */
export function formatDateTime(iso: string, now: Date = new Date()): string {
  const date = parse(iso);
  if (!date) return '';
  const days = daysAgo(date, now);
  const time = timeFormat.format(date);
  if (days === 0) return time;
  if (days > 0 && days < 7) return `${weekdayFormat.format(date)} ${time}`;
  return `${monthDayFormat.format(date)}, ${time}`;
}
