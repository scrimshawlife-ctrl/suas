import { describe, expect, it } from 'vitest';
import type { ServiceRequestDetail } from '../../api/types';
import {
  DESTINATION_MAX,
  MEETING_PLACE_MAX,
  SUMMARY_MAX,
  destinationAllowed,
  fieldsFromDetail,
  meetingPlaceRequired,
  mergeFields,
  neededByWindow,
  requestEdit,
  toFormBody,
  validateRequestFields,
  type RequestFields,
} from './request-fields';

const base: RequestFields = {
  category: 'FOOD',
  summary: 'Groceries for the week',
  timing: '',
  meetingPlace: '',
  destination: '',
  neededByDate: '',
  neededByPart: '',
};

describe('meeting place per category', () => {
  it('is required for FOOD, TRANSPORTATION and SHELTER only', () => {
    expect(meetingPlaceRequired('FOOD')).toBe(true);
    expect(meetingPlaceRequired('TRANSPORTATION')).toBe(true);
    expect(meetingPlaceRequired('SHELTER')).toBe(true);
    expect(meetingPlaceRequired('PEER_SUPPORT')).toBe(false);
    expect(meetingPlaceRequired('')).toBe(false);
  });

  it.each(['FOOD', 'TRANSPORTATION', 'SHELTER'] as const)(
    'rejects a blank meeting place for %s',
    (category) => {
      const errors = validateRequestFields({ ...base, category, meetingPlace: '   ' });
      expect(errors.meetingPlace).toBeDefined();
    },
  );

  it('accepts a blank meeting place for PEER_SUPPORT and a filled one for FOOD', () => {
    expect(validateRequestFields({ ...base, category: 'PEER_SUPPORT' })).toEqual({});
    expect(validateRequestFields({ ...base, meetingPlace: 'Library steps' })).toEqual({});
  });

  it('enforces the 200 character limit on an optional meeting place too', () => {
    const errors = validateRequestFields({
      ...base,
      category: 'PEER_SUPPORT',
      meetingPlace: 'x'.repeat(MEETING_PLACE_MAX + 1),
    });
    expect(errors.meetingPlace).toBeDefined();
  });
});

describe('other fields', () => {
  it('needs a category and a summary within 280 characters', () => {
    expect(validateRequestFields({ ...base, category: '' }).category).toBeDefined();
    expect(validateRequestFields({ ...base, summary: ' ' }).summary).toBeDefined();
    expect(
      validateRequestFields({ ...base, summary: 'x'.repeat(SUMMARY_MAX + 1), meetingPlace: 'a' })
        .summary,
    ).toBeDefined();
  });

  it('leaves empty optional fields out of the form body', () => {
    expect(toFormBody({ ...base, meetingPlace: ' Library ', timing: '' })).toEqual({
      category: 'FOOD',
      summary: 'Groceries for the week',
      meeting_place: 'Library',
    });
  });
});

describe('destination', () => {
  const ride: RequestFields = { ...base, category: 'TRANSPORTATION', meetingPlace: 'Library' };

  it('belongs to TRANSPORTATION only', () => {
    expect(destinationAllowed('TRANSPORTATION')).toBe(true);
    expect(destinationAllowed('FOOD')).toBe(false);
    expect(destinationAllowed('')).toBe(false);
  });

  it('is bounded to 200 characters for a ride and ignored for other categories', () => {
    const long = 'x'.repeat(DESTINATION_MAX + 1);
    expect(validateRequestFields({ ...ride, destination: long }).destination).toBeDefined();
    expect(validateRequestFields({ ...ride, destination: 'x'.repeat(DESTINATION_MAX) })).toEqual(
      {},
    );
    expect(validateRequestFields({ ...base, destination: long }).destination).toBeUndefined();
  });

  it('goes into the form body for a ride only', () => {
    expect(toFormBody({ ...ride, destination: ' Clinic ' })).toMatchObject({
      destination: 'Clinic',
    });
    expect(toFormBody({ ...base, destination: 'Clinic' })).not.toHaveProperty('destination');
    expect(toFormBody(ride)).not.toHaveProperty('destination');
  });

  it('is dropped when the category moves away from TRANSPORTATION', () => {
    const typed = { ...ride, destination: 'Clinic' };
    expect(mergeFields(typed, { category: 'FOOD' }).destination).toBe('');
    expect(mergeFields(typed, { summary: 'New' }).destination).toBe('Clinic');
  });
});

describe('requestEdit', () => {
  const sent = {
    service_request_id: 'r1',
    case_id: 'c1',
    category: 'TRANSPORTATION',
    status: 'MATCHING',
    summary: 'A ride',
    timing: 'Thursday',
    meeting_place: 'Library',
    destination: 'Clinic',
  } as ServiceRequestDetail;

  it('is empty when nothing changed', () => {
    expect(requestEdit(fieldsFromDetail(sent), sent)).toEqual({});
  });

  it('sends only what changed and null for a cleared optional field', () => {
    const fields = {
      ...fieldsFromDetail(sent),
      summary: ' A ride at 9 ',
      timing: '',
      destination: '',
    };
    expect(requestEdit(fields, sent)).toEqual({
      summary: 'A ride at 9',
      timing: null,
      destination: null,
    });
  });
});

describe('destination', () => {
  const ride: RequestFields = { ...base, category: 'TRANSPORTATION', meetingPlace: 'Library' };

  it('belongs to TRANSPORTATION only', () => {
    expect(destinationAllowed('TRANSPORTATION')).toBe(true);
    expect(destinationAllowed('FOOD')).toBe(false);
    expect(destinationAllowed('')).toBe(false);
  });

  it('is bounded to 200 characters for a ride and ignored for other categories', () => {
    const long = 'x'.repeat(DESTINATION_MAX + 1);
    expect(validateRequestFields({ ...ride, destination: long }).destination).toBeDefined();
    expect(validateRequestFields({ ...ride, destination: 'x'.repeat(DESTINATION_MAX) })).toEqual(
      {},
    );
    expect(validateRequestFields({ ...base, destination: long }).destination).toBeUndefined();
  });

  it('goes into the form body for a ride only', () => {
    expect(toFormBody({ ...ride, destination: ' Clinic ' })).toMatchObject({
      destination: 'Clinic',
    });
    expect(toFormBody({ ...base, destination: 'Clinic' })).not.toHaveProperty('destination');
    expect(toFormBody(ride)).not.toHaveProperty('destination');
  });

  it('is dropped when the category moves away from TRANSPORTATION', () => {
    const typed = { ...ride, destination: 'Clinic' };
    expect(mergeFields(typed, { category: 'FOOD' }).destination).toBe('');
    expect(mergeFields(typed, { summary: 'New' }).destination).toBe('Clinic');
  });
});

describe('requestEdit', () => {
  const sent = {
    service_request_id: 'r1',
    case_id: 'c1',
    category: 'TRANSPORTATION',
    status: 'MATCHING',
    summary: 'A ride',
    timing: 'Thursday',
    meeting_place: 'Library',
    destination: 'Clinic',
  } as ServiceRequestDetail;

  it('is empty when nothing changed', () => {
    expect(requestEdit(fieldsFromDetail(sent), sent)).toEqual({});
  });

  it('sends only what changed and null for a cleared optional field', () => {
    const fields = {
      ...fieldsFromDetail(sent),
      summary: ' A ride at 9 ',
      timing: '',
      destination: '',
    };
    expect(requestEdit(fields, sent)).toEqual({
      summary: 'A ride at 9',
      timing: null,
      destination: null,
    });
  });
});

describe('needed-by', () => {
  // 07:30Z on the 21st is still the 20th in Pacific time, so today is 2026-12-20.
  const now = new Date('2026-12-21T07:30:00Z');
  const peer: RequestFields = { ...base, category: 'PEER_SUPPORT' };

  it('runs from the Pacific today to 14 days on', () => {
    expect(neededByWindow(now)).toEqual({ min: '2026-12-20', max: '2027-01-03' });
  });

  it('asks for a time of day when a date has none', () => {
    const errors = validateRequestFields({ ...peer, neededByDate: '2026-12-22' }, { now });
    expect(errors).toEqual({ neededByPart: 'Choose a time of day.' });
  });

  it('refuses a date before today or past 14 days, and takes both ends', () => {
    const range = 'Choose a day from today to 14 days from now.';
    const at = (neededByDate: string) =>
      validateRequestFields({ ...peer, neededByDate, neededByPart: 'MORNING' }, { now });
    expect(at('2027-01-04').neededByDate).toBe(range);
    expect(at('2026-12-19').neededByDate).toBe(range);
    expect(at('2026-12-20')).toEqual({});
    expect(at('2027-01-03')).toEqual({});
  });

  it('defaults the part to any time when a date is chosen, and clears it with the date', () => {
    const dated = mergeFields(base, { neededByDate: '2026-12-22' });
    expect(dated.neededByPart).toBe('ANY_TIME');
    const evening = mergeFields(dated, { neededByPart: 'EVENING' });
    expect(mergeFields(evening, { neededByDate: '2026-12-23' }).neededByPart).toBe('EVENING');
    expect(mergeFields(evening, { neededByDate: '' }).neededByPart).toBe('');
  });

  it('is left out of the form body when there is no date', () => {
    expect(toFormBody({ ...peer, neededByPart: 'MORNING' })).toEqual({
      category: 'PEER_SUPPORT',
      summary: 'Groceries for the week',
    });
    expect(
      toFormBody({ ...peer, neededByDate: '2026-12-22', neededByPart: 'MORNING' }),
    ).toMatchObject({ needed_by_date: '2026-12-22', needed_by_part: 'MORNING' });
  });

  describe('in an edit', () => {
    const sent = {
      service_request_id: 'r1',
      case_id: 'c1',
      category: 'PEER_SUPPORT',
      status: 'MATCHING',
      summary: 'Someone to talk to',
      timing: null,
      meeting_place: null,
      destination: null,
      needed_by_date: '2026-12-22',
      needed_by_part: 'MORNING',
    } as ServiceRequestDetail;

    it('reads both from the request', () => {
      expect(fieldsFromDetail(sent)).toMatchObject({
        neededByDate: '2026-12-22',
        neededByPart: 'MORNING',
      });
    });

    it('sends nothing when it is unchanged', () => {
      expect(requestEdit(fieldsFromDetail(sent), sent)).toEqual({});
    });

    it('sends both as null when the date is cleared', () => {
      const fields = mergeFields(fieldsFromDetail(sent), { neededByDate: '' });
      expect(requestEdit(fields, sent)).toEqual({ needed_by_date: null, needed_by_part: null });
    });

    it('sends both values when either changed', () => {
      const fields = fieldsFromDetail(sent);
      expect(requestEdit({ ...fields, neededByPart: 'EVENING' }, sent)).toEqual({
        needed_by_date: '2026-12-22',
        needed_by_part: 'EVENING',
      });
      expect(requestEdit({ ...fields, neededByDate: '2026-12-24' }, sent)).toEqual({
        needed_by_date: '2026-12-24',
        needed_by_part: 'MORNING',
      });
    });

    it('does not check the range of a stored day that is left as it was', () => {
      const later = new Date('2026-12-24T20:00:00Z');
      expect(validateRequestFields(fieldsFromDetail(sent), { now: later, sent })).toEqual({});
      const moved = { ...fieldsFromDetail(sent), neededByPart: 'EVENING' as const };
      expect(validateRequestFields(moved, { now: later, sent }).neededByDate).toBeDefined();
    });
  });
});
