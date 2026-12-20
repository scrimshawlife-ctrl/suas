import { hasApiCode, isApiError } from '../../api/errors';
import type {
  County,
  NeededByPart,
  ServiceCategory,
  ServiceRequestListItem,
} from '../../api/types';
import { NEEDS } from '../../components/needs';
import { countyName } from '../../lib/people';

/** Plain-word helpers for the Serve board. Kept free of React so they are easy to test. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "12 minutes ago", "1 hour ago", "3 days ago". */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - Date.parse(iso));
  if (elapsed < MINUTE) return 'just now';
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'} ago`;
  if (elapsed < HOUR) return unit(Math.floor(elapsed / MINUTE), 'minute');
  if (elapsed < DAY) return unit(Math.floor(elapsed / HOUR), 'hour');
  return unit(Math.floor(elapsed / DAY), 'day');
}

/** The request's one-line summary, or its category name when the requester wrote none. */
export function summaryOrCategory(summary: string | null, category: ServiceCategory): string {
  const text = summary?.trim();
  return text ? text : NEEDS[category].label;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PART_WORDS: Readonly<Record<NeededByPart, string | null>> = {
  MORNING: 'morning',
  AFTERNOON: 'afternoon',
  EVENING: 'evening',
  ANY_TIME: null,
};

/**
 * "Thu 24 Dec, morning", or "Thu 24 Dec" for any time; null with no date. The `YYYY-MM-DD` is
 * read at UTC midnight, so the browser's time zone cannot move it to another day.
 */
export function neededByText(date: string | null, part: NeededByPart | null): string | null {
  if (!date) return null;
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return null;
  const text = `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
  const word = part ? PART_WORDS[part] : null;
  return word ? `${text}, ${word}` : text;
}

export interface OpenRequestCardModel {
  id: string;
  category: ServiceCategory;
  title: string;
  meta: string;
  /** True when this viewer is in a bordering county of a widened request ("Nearby county"). */
  widened: boolean;
  /** "Thu 24 Dec, morning" when the requester gave a needed-by day (R22.5). */
  neededBy: string | null;
  /** True when the request fits this helper's own preferences (R22.8, "Fits your preferences"). */
  fits: boolean;
}

/**
 * One open-request row: "{summary}" over "{Category}, opened {time}".
 *
 * `item.widened` is a fact about the request, so it is true for everyone who can see it.
 * The "Nearby county" mark is about the viewer: only a helper outside the requester's
 * county gets it. With no known viewer county nothing is marked.
 */
export function toOpenCard(
  item: ServiceRequestListItem,
  now: number = Date.now(),
  viewerCounty?: County | null,
): OpenRequestCardModel {
  return {
    id: item.service_request_id,
    category: item.category,
    title: summaryOrCategory(item.summary, item.category),
    meta: `${NEEDS[item.category].label}, opened ${relativeTime(item.created_at, now)}`,
    widened: item.widened === true && !!viewerCounty && item.county !== viewerCounty,
    neededBy: neededByText(item.needed_by_date, item.needed_by_part),
    fits: item.fits_preferences === true,
  };
}

/**
 * "Santa Clara County, soonest needed first", the open list's order (R22.8): requests that fit
 * the helper lead when any card fits. Bordering counties are named only when shown.
 */
export function boardSubtitle(
  county: County | null | undefined,
  anyWidened: boolean,
  anyFits: boolean,
): string {
  const place = county ? `${countyName(county)} County` : 'Your county';
  const where = anyWidened ? `${place} and bordering counties` : place;
  return `${where}, ${anyFits ? 'requests that fit you first' : 'soonest needed first'}`;
}

/** Statuses after which a request no longer needs its helper (src/coordination/request-transitions.ts). */
const FINISHED: readonly string[] = ['CLOSED', 'CANCELLED', 'EXPIRED', 'UNFULFILLABLE'];

/** "You're helping": the accepter's requests that are not finished. */
export function activeHelping(items: readonly ServiceRequestListItem[]): ServiceRequestListItem[] {
  return items.filter((item) => !FINISHED.includes(item.status));
}

/**
 * The "You're helping now" number from the `ownership=mine` list, or undefined when that list
 * has more pages (`next_cursor` set). The list is newest first across all statuses, so an older
 * active request can sit past the first page; a short count would be untrue, so the board shows
 * a dash instead.
 */
export function helpingNowCount(
  list:
    | { service_requests: readonly ServiceRequestListItem[]; next_cursor?: string | null }
    | undefined,
): number | undefined {
  if (list === undefined) return undefined;
  if (typeof list.next_cursor === 'string' && list.next_cursor !== '') return undefined;
  return activeHelping(list.service_requests).length;
}

export type AcceptFailure =
  | { kind: 'taken'; message: string }
  | { kind: 'gone'; message: string }
  | { kind: 'county' }
  | { kind: 'other'; message: string };

export const TAKEN_MESSAGE = 'Someone else took this one.';
export const GONE_MESSAGE = 'That request is no longer open.';
export const LIMIT_MESSAGE =
  "You're already helping with as many requests as one person can hold. Mark one done or release it first.";
const TRY_AGAIN_MESSAGE = 'That did not go through. Try again.';

/**
 * Maps a failed POST /service-requests/{id}/accept to what the board does next. At the helper's
 * accept limit the request is still open, so its card stays ('other').
 */
export function classifyAcceptError(error: unknown): AcceptFailure {
  if (hasApiCode(error, 'ALREADY_CLAIMED')) return { kind: 'taken', message: TAKEN_MESSAGE };
  if (hasApiCode(error, 'HELPER_ACCEPT_LIMIT')) return { kind: 'other', message: LIMIT_MESSAGE };
  if (hasApiCode(error, 'COUNTY_REQUIRED')) return { kind: 'county' };
  if (isApiError(error) && error.status === 409) return { kind: 'taken', message: TAKEN_MESSAGE };
  if (isApiError(error) && error.status === 404) return { kind: 'gone', message: GONE_MESSAGE };
  return { kind: 'other', message: TRY_AGAIN_MESSAGE };
}
