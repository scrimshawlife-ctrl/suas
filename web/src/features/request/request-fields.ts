import type { NeededByPart, ServiceCategory, ServiceRequestDetail } from '../../api/types';
import { addDays, isCalendarDate, pacificDate } from '../../lib/pacific-date';

export const SUMMARY_MAX = 280;
export const TIMING_MAX = 120;
export const MEETING_PLACE_MAX = 200;
export const DESTINATION_MAX = 200;
export const INTAKE_TEXT_MAX = 2000;
/** Needed-by runs from today to today + 14 days, Pacific time (R22.2). */
export const NEEDED_BY_HORIZON_DAYS = 14;

export const NEEDED_BY_RANGE_MESSAGE = 'Choose a day from today to 14 days from now.';
export const NEEDED_BY_PART_MESSAGE = 'Choose a time of day.';

export const NEEDED_BY_PART_OPTIONS: readonly { value: NeededByPart; label: string }[] = [
  { value: 'MORNING', label: 'Morning' },
  { value: 'AFTERNOON', label: 'Afternoon' },
  { value: 'EVENING', label: 'Evening' },
  { value: 'ANY_TIME', label: 'Any time' },
];

export const CATEGORIES: readonly ServiceCategory[] = [
  'PEER_SUPPORT',
  'FOOD',
  'TRANSPORTATION',
  'SHELTER',
];

/** FOOD, TRANSPORTATION and SHELTER need a meeting place; PEER_SUPPORT does not (plan 2.1). */
export function meetingPlaceRequired(category: ServiceCategory | ''): boolean {
  return category === 'FOOD' || category === 'TRANSPORTATION' || category === 'SHELTER';
}

/** Only a ride has a destination (API: 422 for any other category). */
export function destinationAllowed(category: ServiceCategory | ''): boolean {
  return category === 'TRANSPORTATION';
}

export function isCategory(value: string | null | undefined): value is ServiceCategory {
  return (CATEGORIES as readonly string[]).includes(value ?? '');
}

/** What the person is editing. Empty strings mean "not given". */
export interface RequestFields {
  category: ServiceCategory | '';
  summary: string;
  timing: string;
  meetingPlace: string;
  destination: string;
  /** `YYYY-MM-DD`, Pacific; '' means no needed-by. */
  neededByDate: string;
  neededByPart: NeededByPart | '';
}

export type FieldErrors = Partial<Record<keyof RequestFields, string>>;

/**
 * Applies a field change. Moving away from TRANSPORTATION drops the destination; clearing the
 * needed-by date clears its part, and a date chosen with no part gets "Any time".
 */
export function mergeFields(current: RequestFields, patch: Partial<RequestFields>): RequestFields {
  const next = { ...current, ...patch };
  if (!destinationAllowed(next.category)) next.destination = '';
  if (next.neededByDate === '') next.neededByPart = '';
  else if (patch.neededByDate !== undefined && next.neededByPart === '') {
    next.neededByPart = 'ANY_TIME';
  }
  return next;
}

/** The days a needed-by date may take at `now`: the Pacific today to 14 days on, inclusive. */
export function neededByWindow(now: Date): { min: string; max: string } {
  const today = pacificDate(now);
  return { min: today, max: addDays(today, NEEDED_BY_HORIZON_DAYS) };
}

function inNeededByWindow(date: string, now: Date): boolean {
  const { min, max } = neededByWindow(now);
  // Zero-padded YYYY-MM-DD strings sort in calendar order.
  return isCalendarDate(date) && date >= min && date <= max;
}

type SavedNeededBy = Pick<ServiceRequestDetail, 'needed_by_date' | 'needed_by_part'>;

/**
 * The needed-by pair to send when it differs from `saved`: both values, or both null when the
 * date was cleared. Empty when unchanged or half set (validation reports a missing part).
 */
export function neededByEdit(
  fields: RequestFields,
  saved: Partial<SavedNeededBy>,
): { needed_by_date?: string | null; needed_by_part?: NeededByPart | null } {
  const date = fields.neededByDate || null;
  const part = fields.neededByPart || null;
  if (date !== null && part === null) return {};
  const sentDate = saved.needed_by_date ?? null;
  const sentPart = saved.needed_by_part ?? null;
  if (date === sentDate && (date === null || part === sentPart)) return {};
  return { needed_by_date: date, needed_by_part: date === null ? null : part };
}

export interface ValidateOptions {
  /** The clock the needed-by range is checked against. */
  now?: Date;
  /**
   * The request being edited. Its stored needed-by is range checked only when the edit changes
   * it, as the server does, so a day that has passed does not block an edit of other fields.
   */
  sent?: ServiceRequestDetail;
}

export function validateRequestFields(
  fields: RequestFields,
  { now = new Date(), sent }: ValidateOptions = {},
): FieldErrors {
  const errors: FieldErrors = {};
  const summary = fields.summary.trim();
  if (fields.category === '') errors.category = 'Choose what you need.';
  if (summary === '') errors.summary = 'Tell us what you need.';
  else if (summary.length > SUMMARY_MAX) {
    errors.summary = `Use ${SUMMARY_MAX} characters or fewer.`;
  }
  if (fields.timing.trim().length > TIMING_MAX) {
    errors.timing = `Use ${TIMING_MAX} characters or fewer.`;
  }
  const place = fields.meetingPlace.trim();
  if (place.length > MEETING_PLACE_MAX) {
    errors.meetingPlace = `Use ${MEETING_PLACE_MAX} characters or fewer.`;
  } else if (place === '' && meetingPlaceRequired(fields.category)) {
    errors.meetingPlace = 'Tell us where the helper should meet you.';
  }
  if (destinationAllowed(fields.category) && fields.destination.trim().length > DESTINATION_MAX) {
    errors.destination = `Use ${DESTINATION_MAX} characters or fewer.`;
  }
  if (fields.neededByDate !== '') {
    if (fields.neededByPart === '') errors.neededByPart = NEEDED_BY_PART_MESSAGE;
    const sentAsIs = sent !== undefined && Object.keys(neededByEdit(fields, sent)).length === 0;
    if (!sentAsIs && !inNeededByWindow(fields.neededByDate, now)) {
      errors.neededByDate = NEEDED_BY_RANGE_MESSAGE;
    }
  }
  return errors;
}

/** Body for the plain form (`POST /service-requests`): empty optional fields are left out. */
export function toFormBody(fields: RequestFields) {
  const timing = fields.timing.trim();
  const place = fields.meetingPlace.trim();
  const destination = destinationAllowed(fields.category) ? fields.destination.trim() : '';
  return {
    category: fields.category as ServiceCategory,
    summary: fields.summary.trim(),
    ...(timing === '' ? {} : { timing }),
    ...(place === '' ? {} : { meeting_place: place }),
    ...(destination === '' ? {} : { destination }),
    ...(fields.neededByDate === '' || fields.neededByPart === ''
      ? {}
      : { needed_by_date: fields.neededByDate, needed_by_part: fields.neededByPart }),
  };
}

export function fieldsFromDetail(detail: ServiceRequestDetail): RequestFields {
  return {
    category: detail.category,
    summary: detail.summary ?? '',
    timing: detail.timing ?? '',
    meetingPlace: detail.meeting_place ?? '',
    destination: detail.destination ?? '',
    neededByDate: detail.needed_by_date ?? '',
    neededByPart: detail.needed_by_part ?? '',
  };
}

/**
 * Only the fields that differ from the sent request, in the shape the edit command takes. `null`
 * clears. Needed-by goes only when it changed: the server checks its range whenever it is sent.
 */
export function requestEdit(fields: RequestFields, sent: ServiceRequestDetail) {
  const edit: {
    summary?: string;
    timing?: string | null;
    meeting_place?: string | null;
    destination?: string | null;
    needed_by_date?: string | null;
    needed_by_part?: NeededByPart | null;
  } = neededByEdit(fields, sent);
  const summary = fields.summary.trim();
  if (summary !== (sent.summary ?? '')) edit.summary = summary;
  const timing = fields.timing.trim() || null;
  if (timing !== (sent.timing ?? null)) edit.timing = timing;
  const place = fields.meetingPlace.trim() || null;
  if (place !== (sent.meeting_place ?? null)) edit.meeting_place = place;
  const destination = (destinationAllowed(fields.category) && fields.destination.trim()) || null;
  if (destination !== (sent.destination ?? null)) edit.destination = destination;
  return edit;
}
