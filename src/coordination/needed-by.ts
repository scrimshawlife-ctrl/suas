/**
 * When a request's help is needed: a Pacific calendar date plus a part of day, set together or
 * not at all, from today to today + 14 days. R22.2 / D-091 (SUAS-specs 0.15.0).
 */

import { z } from 'zod';
import type { JsonObject } from '../jobs/index.js';

export const NEEDED_BY_PARTS = ['MORNING', 'AFTERNOON', 'EVENING', 'ANY_TIME'] as const;
export type NeededByPart = (typeof NEEDED_BY_PARTS)[number];

/** All seven launch counties are in California, so "today" is the date there. */
export const NEEDED_BY_TIME_ZONE = 'America/Los_Angeles';
export const NEEDED_BY_HORIZON_DAYS = 14;

/** `YYYY-MM-DD` that names a real calendar day (zod rejects `2026-02-30`). */
export const neededByDateSchema = z.iso.date();
export const neededByPartSchema = z.enum(NEEDED_BY_PARTS);

export interface NeededBy {
  readonly date: string;
  readonly part: NeededByPart;
}

const pacificDateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: NEEDED_BY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today's date in `America/Los_Angeles`, which is the day a person in a launch county sees. */
export function pacificDate(now: Date): string {
  const parts = Object.fromEntries(
    pacificDateFormat.formatToParts(now).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Calendar arithmetic only: UTC midnight has no DST, so adding whole days is exact. */
export function addDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

/** The stored pair, or null unless both keys are present and valid. */
export function readNeededBy(details: JsonObject): NeededBy | null {
  const date = neededByDateSchema.safeParse(details.needed_by_date);
  const part = neededByPartSchema.safeParse(details.needed_by_part);
  return date.success && part.success ? { date: date.data, part: part.data } : null;
}

/**
 * SQL for the stored needed-by date, NULL unless the pair reads as `readNeededBy` reads it: one
 * of the parts and a real date. `suas_safe_date` (migration 0030) never raises on a bad value.
 */
export function readableNeededByDateSql(details: string): string {
  const parts = NEEDED_BY_PARTS.map((part) => `'${part}'`).join(', ');
  return `(CASE WHEN ${details}->>'needed_by_part' IN (${parts})
               THEN suas_safe_date(${details}->>'needed_by_date') END)`;
}

/** Whether `date` is a real day from `today` to `today` + 14, both inclusive. */
export function neededByInRange(date: string, today: string): boolean {
  if (!neededByDateSchema.safeParse(date).success) return false;
  // Zero-padded YYYY-MM-DD strings sort in calendar order.
  return date >= today && date <= addDays(today, NEEDED_BY_HORIZON_DAYS);
}

/** Refuses half a pair, then a date outside the window; neither set is allowed. */
export function assertNeededBy(
  date: string | null,
  part: NeededByPart | null,
  today: string,
): void {
  if ((date === null) !== (part === null)) throw new NeededByIncompleteError();
  if (date !== null && !neededByInRange(date, today)) throw new NeededByOutOfRangeError();
}

/** Exactly one of `needed_by_date` and `needed_by_part` is set. */
export class NeededByIncompleteError extends Error {
  readonly code = 'NEEDED_BY_INCOMPLETE';
  readonly httpStatus = 422;

  constructor() {
    super('Give both a day and a time of day for when help is needed, or leave both empty.');
    this.name = 'NeededByIncompleteError';
  }
}

/** The needed-by date is before today or more than 14 days ahead (Pacific time). */
export class NeededByOutOfRangeError extends Error {
  readonly code = 'NEEDED_BY_OUT_OF_RANGE';
  readonly httpStatus = 422;

  constructor() {
    super('Choose a day from today to 14 days from now (Pacific time).');
    this.name = 'NeededByOutOfRangeError';
  }
}
