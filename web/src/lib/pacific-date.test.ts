import { describe, expect, it } from 'vitest';
import { addDays, pacificDate } from './pacific-date';

describe('pacificDate', () => {
  it('is the date in Pacific time, not UTC', () => {
    expect(pacificDate(new Date('2026-12-21T07:30:00Z'))).toBe('2026-12-20');
    expect(pacificDate(new Date('2026-12-21T08:00:00Z'))).toBe('2026-12-21');
  });

  it('follows the daylight-saving change', () => {
    // PDT (UTC-7) starts on 2027-03-14, so midnight of the 15th is 07:00Z, not 08:00Z.
    expect(pacificDate(new Date('2027-03-15T06:59:00Z'))).toBe('2027-03-14');
    expect(pacificDate(new Date('2027-03-15T07:00:00Z'))).toBe('2027-03-15');
  });
});

describe('addDays', () => {
  it('adds calendar days across a month and a year end', () => {
    expect(addDays('2026-12-21', 14)).toBe('2027-01-04');
    expect(addDays('2027-02-27', 2)).toBe('2027-03-01');
  });
});
