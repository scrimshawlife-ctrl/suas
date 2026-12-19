/**
 * Needed-by value rules: Pacific "today", the 14-day window and the both-or-neither pair.
 * Round 22 F1 plan, Task 1 (Review Focus 4 and 5).
 */

import { describe, expect, it } from 'vitest';
import {
  assertNeededBy,
  NeededByIncompleteError,
  NeededByOutOfRangeError,
  neededByDateSchema,
  neededByInRange,
  pacificDate,
  readNeededBy,
} from '../../src/coordination/index.js';

describe('pacificDate', () => {
  it('reads today as the Pacific date when UTC is already tomorrow', () => {
    expect(pacificDate(new Date('2026-12-21T07:30:00Z'))).toBe('2026-12-20');
  });

  it('reads today as the Pacific date after the 2027 DST change', () => {
    expect(pacificDate(new Date('2027-03-14T09:30:00Z'))).toBe('2027-03-14');
  });
});

describe('neededByInRange', () => {
  it('accepts today through today + 14 and refuses the days outside', () => {
    expect(neededByInRange('2026-12-20', '2026-12-20')).toBe(true);
    expect(neededByInRange('2027-01-03', '2026-12-20')).toBe(true);
    expect(neededByInRange('2027-01-04', '2026-12-20')).toBe(false);
    expect(neededByInRange('2026-12-19', '2026-12-20')).toBe(false);
  });
});

describe('neededByDateSchema', () => {
  it('refuses a YYYY-MM-DD string that is not a real calendar day', () => {
    expect(neededByDateSchema.safeParse('2026-02-30').success).toBe(false);
    expect(neededByDateSchema.safeParse('2026-12-24').success).toBe(true);
  });
});

describe('readNeededBy', () => {
  it('returns a value only when both keys are present and valid', () => {
    expect(readNeededBy({ needed_by_date: '2026-12-24' })).toBeNull();
    expect(readNeededBy({ needed_by_date: '2026-12-24', needed_by_part: 'MORNING' })).toEqual({
      date: '2026-12-24',
      part: 'MORNING',
    });
  });
});

describe('assertNeededBy', () => {
  it('refuses half a pair and a date outside the window; allows neither', () => {
    expect(() => assertNeededBy('2026-12-24', null, '2026-12-20')).toThrow(NeededByIncompleteError);
    expect(() => assertNeededBy('2027-01-04', 'EVENING', '2026-12-20')).toThrow(
      NeededByOutOfRangeError,
    );
    expect(() => assertNeededBy(null, null, '2026-12-20')).not.toThrow();
  });
});
