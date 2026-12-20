/**
 * Calendar dates as `YYYY-MM-DD` in `America/Los_Angeles`, where all launch counties are. The web
 * copy of `pacificDate` in the server's `src/coordination/needed-by.ts` (R22.2), so the form
 * offers and checks the same days the server accepts.
 */

const pacificDateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today's date in Pacific time at `now`, whatever the browser's own time zone. */
export function pacificDate(now: Date): string {
  const parts = Object.fromEntries(
    pacificDateFormat.formatToParts(now).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Calendar arithmetic at UTC midnight, which has no daylight-saving gaps. */
export function addDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

/** Whether `value` is `YYYY-MM-DD` naming a real day (not `2026-02-30`). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}
