import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/errors';
import type { ServiceRequestListItem } from '../../api/types';
import {
  GONE_MESSAGE,
  LIMIT_MESSAGE,
  TAKEN_MESSAGE,
  activeHelping,
  boardSubtitle,
  classifyAcceptError,
  helpingNowCount,
  neededByText,
  relativeTime,
  toOpenCard,
} from './board';
import { firstName } from '../../lib/people';

const NOW = Date.parse('2026-11-04T12:00:00Z');

function item(overrides: Partial<ServiceRequestListItem> = {}): ServiceRequestListItem {
  return {
    service_request_id: 'r1',
    case_id: 'c1',
    category: 'FOOD',
    status: 'SUBMITTED',
    summary: 'Groceries for two days',
    created_at: '2026-11-04T11:48:00Z',
    county: 'SANTA_CLARA',
    widened: false,
    needed_by_date: null,
    needed_by_part: null,
    ...overrides,
  };
}

describe('neededByText', () => {
  it('names the day and the part, and only the day for any time', () => {
    expect(neededByText('2026-12-24', 'MORNING')).toBe('Thu 24 Dec, morning');
    expect(neededByText('2026-12-24', 'EVENING')).toBe('Thu 24 Dec, evening');
    expect(neededByText('2026-12-24', 'ANY_TIME')).toBe('Thu 24 Dec');
    expect(neededByText('2027-01-01', 'AFTERNOON')).toBe('Fri 1 Jan, afternoon');
  });

  it('is null when there is no date', () => {
    expect(neededByText(null, null)).toBeNull();
  });
});

describe('open request card mapping', () => {
  it('carries fits_preferences as fits, and false when the field is absent', () => {
    expect(toOpenCard(item({ fits_preferences: true }), NOW).fits).toBe(true);
    expect(toOpenCard(item({ fits_preferences: false }), NOW).fits).toBe(false);
    expect(toOpenCard(item(), NOW).fits).toBe(false);
  });

  it('carries the needed-by text, or null', () => {
    const dated = item({ needed_by_date: '2026-12-24', needed_by_part: 'MORNING' });
    expect(toOpenCard(dated, NOW).neededBy).toBe('Thu 24 Dec, morning');
    expect(toOpenCard(item(), NOW).neededBy).toBeNull();
  });

  it('uses the summary as the title and "{Category}, opened {time}" as the line under it', () => {
    expect(toOpenCard(item(), NOW)).toMatchObject({
      title: 'Groceries for two days',
      meta: 'Food, opened 12 minutes ago',
      widened: false,
    });
  });

  it('falls back to the category name when the summary is null or blank', () => {
    expect(toOpenCard(item({ summary: null, category: 'PEER_SUPPORT' }), NOW).title).toBe(
      'Peer support',
    );
    expect(toOpenCard(item({ summary: '   ' }), NOW).title).toBe('Food');
  });

  it('marks widened items and names bordering counties only then', () => {
    expect(toOpenCard(item({ widened: true }), NOW, 'SAN_MATEO').widened).toBe(true);
    expect(toOpenCard(item({ widened: undefined }), NOW, 'SAN_MATEO').widened).toBe(false);
    expect(boardSubtitle('SANTA_CLARA', false, false)).toBe(
      'Santa Clara County, soonest needed first',
    );
    expect(boardSubtitle('SAN_MATEO', true, false)).toBe(
      'San Mateo County and bordering counties, soonest needed first',
    );
  });

  it('says requests that fit come first when any card fits', () => {
    expect(boardSubtitle('SANTA_CLARA', false, true)).toBe(
      'Santa Clara County, requests that fit you first',
    );
    expect(boardSubtitle('SAN_MATEO', true, true)).toBe(
      'San Mateo County and bordering counties, requests that fit you first',
    );
  });
});

describe('the "Nearby county" mark belongs to the viewer, not the request', () => {
  const widenedFromSantaClara = item({ widened: true, county: 'SANTA_CLARA' });

  it("is off for a helper in the requester's own county, even after widening", () => {
    expect(toOpenCard(widenedFromSantaClara, NOW, 'SANTA_CLARA').widened).toBe(false);
  });

  it('is on for a helper in a bordering county', () => {
    expect(toOpenCard(widenedFromSantaClara, NOW, 'ALAMEDA').widened).toBe(true);
  });

  it('is off for a request that has not widened, and when the viewer county is unknown', () => {
    expect(toOpenCard(item({ widened: false }), NOW, 'ALAMEDA').widened).toBe(false);
    expect(toOpenCard(widenedFromSantaClara, NOW, null).widened).toBe(false);
    expect(toOpenCard(widenedFromSantaClara, NOW).widened).toBe(false);
  });

  it('keeps "and bordering counties" out of the subtitle for own-county helpers only', () => {
    const cards = [toOpenCard(widenedFromSantaClara, NOW, 'SANTA_CLARA')];
    expect(
      boardSubtitle(
        'SANTA_CLARA',
        cards.some((card) => card.widened),
        false,
      ),
    ).toBe('Santa Clara County, soonest needed first');
  });
});

describe('plain-word helpers', () => {
  it('formats elapsed time', () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    expect(relativeTime(at(10_000), NOW)).toBe('just now');
    expect(relativeTime(at(60_000), NOW)).toBe('1 minute ago');
    expect(relativeTime(at(3_600_000), NOW)).toBe('1 hour ago');
    expect(relativeTime(at(3 * 86_400_000), NOW)).toBe('3 days ago');
  });

  it('takes the first name from a display name', () => {
    expect(firstName('Marcus T.')).toBe('Marcus');
    expect(firstName(null, 'friend')).toBe('friend');
  });

  it('lists only requests that are not finished', () => {
    const kept = activeHelping([
      item({ service_request_id: 'a', status: 'IN_PROGRESS' }),
      item({ service_request_id: 'b', status: 'CLOSED' }),
      item({ service_request_id: 'c', status: 'CANCELLED' }),
    ]);
    expect(kept.map((r) => r.service_request_id)).toEqual(['a']);
  });
});

describe('accept failures', () => {
  it('reads ALREADY_CLAIMED as "someone else took this one"', () => {
    expect(classifyAcceptError(new ApiError(409, 'ALREADY_CLAIMED', 'x'))).toEqual({
      kind: 'taken',
      message: TAKEN_MESSAGE,
    });
    expect(TAKEN_MESSAGE).toBe('Someone else took this one.');
  });

  it('reads a 404 as gone, and COUNTY_REQUIRED as a trip to /welcome', () => {
    expect(classifyAcceptError(new ApiError(404, 'NOT_FOUND', 'x'))).toEqual({
      kind: 'gone',
      message: GONE_MESSAGE,
    });
    expect(classifyAcceptError(new ApiError(422, 'COUNTY_REQUIRED', 'x'))).toEqual({
      kind: 'county',
    });
  });

  it('keeps the card at the accept limit and says why', () => {
    expect(classifyAcceptError(new ApiError(409, 'HELPER_ACCEPT_LIMIT', 'x'))).toEqual({
      kind: 'other',
      message: LIMIT_MESSAGE,
    });
  });

  it('keeps the card for any other failure', () => {
    expect(classifyAcceptError(new ApiError(500, 'INTERNAL', 'x')).kind).toBe('other');
    expect(classifyAcceptError(new Error('offline')).kind).toBe('other');
  });
});

describe('helpingNowCount', () => {
  const active = (id: string) => item({ service_request_id: id, status: 'ACCEPTED' });
  const done = (id: string) => item({ service_request_id: id, status: 'CLOSED' });

  it('counts the unfinished requests on a complete list', () => {
    expect(
      helpingNowCount({
        service_requests: [active('a'), done('b'), active('c')],
        next_cursor: null,
      }),
    ).toBe(2);
    expect(helpingNowCount({ service_requests: [], next_cursor: null })).toBe(0);
  });

  it('gives no number when the list has more pages, so it never undercounts', () => {
    const page = [...Array.from({ length: 19 }, (_, i) => done(`d${i}`)), active('newest-active')];
    expect(page).toHaveLength(20);
    expect(helpingNowCount({ service_requests: page, next_cursor: 'next' })).toBeUndefined();
  });

  it('gives no number before the list loads', () => {
    expect(helpingNowCount(undefined)).toBeUndefined();
  });
});
