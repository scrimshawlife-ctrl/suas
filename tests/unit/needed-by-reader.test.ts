/**
 * The needed-by reader (R22.17 (b) and (c), SUAS-specs 0.21.0): every reading rule, every
 * never-invent class, newest-first messages, rollover and words that only look like days.
 */

import { describe, expect, it } from 'vitest';
import type { NeededByPart } from '../../src/coordination/index.js';
import { readNeededByFromWords, type ReadNeededBy } from '../../src/intake/needed-by-reader.js';
import { EVAL_TODAY, INTAKE_EVAL_CASES } from '../../eval/intake/cases.js';

const MON = '2026-12-21';

function on(date: string, part: NeededByPart = 'ANY_TIME'): ReadNeededBy {
  return { date, part };
}

type Row = readonly [text: string, today: string, expected: ReadNeededBy | null];

const TODAY_AND_TOMORROW: readonly Row[] = [
  ['I need groceries today.', MON, on(MON)],
  ['Can someone help this morning?', MON, on(MON, 'MORNING')],
  ['A ride this afternoon would help.', MON, on(MON, 'AFTERNOON')],
  ['Could we talk this evening?', MON, on(MON, 'EVENING')],
  ['I need a shelter bed tonight.', MON, on(MON, 'EVENING')],
  ['I need a ride tomorrow.', MON, on('2026-12-22')],
  ['Tomorrow morning, to the clinic.', MON, on('2026-12-22', 'MORNING')],
  ['tomorrow afternoon please', MON, on('2026-12-22', 'AFTERNOON')],
  ['Tomorrow evening works.', MON, on('2026-12-22', 'EVENING')],
  ['I need a bed tomorrow night.', MON, on('2026-12-22', 'EVENING')],
  ['Tomorrow in the afternoon, if possible.', MON, on('2026-12-22', 'AFTERNOON')],
  ['I need food the day after tomorrow.', MON, on('2026-12-23')],
  ['Day after tomorrow morning is fine.', MON, on('2026-12-23', 'MORNING')],
];

const WEEKDAYS: readonly Row[] = [
  ['I need a ride on Wednesday.', MON, on('2026-12-23')],
  ['I need food by Friday.', MON, on('2026-12-25')],
  ['Can someone come this Saturday?', MON, on('2026-12-26')],
  ['next Friday works', MON, on('2026-12-25')],
  ['Monday would be good.', MON, on('2026-12-28')],
  ['Sunday is best.', MON, on('2026-12-27')],
  ['Tuesday please.', MON, on('2026-12-22')],
  ['Thursday then.', MON, on('2026-12-24')],
  ['A ride to the clinic Saturday afternoon?', MON, on('2026-12-26', 'AFTERNOON')],
  ['Saturday in the afternoon is best.', MON, on('2026-12-26', 'AFTERNOON')],
  ['I need a bed Friday night.', MON, on('2026-12-25', 'EVENING')],
  ['Wednesday morning, to the VA.', MON, on('2026-12-23', 'MORNING')],
  ['SATURDAY AFTERNOON', MON, on('2026-12-26', 'AFTERNOON')],
  // "Friday" from each day of one week; today's own name is a week ahead.
  ['Friday', '2026-12-21', on('2026-12-25')],
  ['Friday', '2026-12-22', on('2026-12-25')],
  ['Friday', '2026-12-23', on('2026-12-25')],
  ['Friday', '2026-12-24', on('2026-12-25')],
  ['Friday', '2026-12-25', on('2027-01-01')],
  ['Friday', '2026-12-26', on('2027-01-01')],
  ['Friday', '2026-12-27', on('2027-01-01')],
  ['on Sunday', '2026-12-27', on('2027-01-03')],
];

const ABBREVIATIONS: readonly Row[] = [
  ['Need a ride Mon.', MON, on('2026-12-28')],
  ['need it Tue', MON, on('2026-12-22')],
  ['Tues works', MON, on('2026-12-22')],
  ['Wed. is fine', MON, on('2026-12-23')],
  ['thu', MON, on('2026-12-24')],
  ['Thurs.', MON, on('2026-12-24')],
  ['pickup fri', MON, on('2026-12-25')],
  ['SAT. afternoon', MON, on('2026-12-26', 'AFTERNOON')],
  ['can you come on sat', MON, on('2026-12-26')],
  ['Sun. morning', MON, on('2026-12-27', 'MORNING')],
];

const WEEKENDS: readonly Row[] = [
  ['Someone to talk to this weekend.', MON, on('2026-12-26')],
  ['Anytime over the weekend.', MON, on('2026-12-26')],
  ['this weekend', '2026-12-25', on('2026-12-26')],
  ['this weekend', '2026-12-26', on('2026-12-26')],
  ['this weekend', '2026-12-27', on('2026-12-27')],
  ['next weekend', MON, null],
  ['I am alone on weekends.', MON, null],
];

const NUMBERED_DATES: readonly Row[] = [
  ['Groceries by the 28th?', MON, on('2026-12-28')],
  ['Can it be on the 3rd?', MON, on('2027-01-03')],
  ['the 21st', MON, on(MON)],
  ['Dec 28', MON, on('2026-12-28')],
  ['December 28 works', MON, on('2026-12-28')],
  ['28 December', MON, on('2026-12-28')],
  ['by December 28th.', MON, on('2026-12-28')],
  ['the 28th of December', MON, on('2026-12-28')],
  ['12/28', MON, on('2026-12-28')],
  ['Need food 12/28!', MON, on('2026-12-28')],
  ['Jan 2', '2026-12-30', on('2027-01-02')],
  ['need it on 1/2', '2026-12-30', on('2027-01-02')],
  ['the 28th', '2026-12-29', on('2027-01-28')],
  ['the 5th', '2026-11-30', on('2026-12-05')],
  ['the 29th', '2028-02-10', on('2028-02-29')],
  ['Feb 29', '2028-02-01', on('2028-02-29')],
  ['the 29th', '2027-02-10', null],
  ['the 30th', '2027-01-31', null],
  ['the 31st', '2026-11-15', null],
  ['Feb 30', MON, null],
];

const HOLIDAYS: readonly Row[] = [
  ['on Christmas Eve', MON, on('2026-12-24')],
  ['by Christmas', MON, on('2026-12-25')],
  ['Christmas Day', MON, on('2026-12-25')],
  ['Christmas morning', MON, on('2026-12-25', 'MORNING')],
  ['New Year’s Eve', MON, on('2026-12-31')],
  ["New Year's Day", MON, on('2027-01-01')],
  ['by New Years', MON, on('2027-01-01')],
  ['Thanksgiving', '2026-11-20', on('2026-11-26')],
  ['Thanksgiving', '2026-11-26', on('2026-11-26')],
  ['Veterans Day', '2026-11-05', on('2026-11-11')],
  ["Veteran's Day", '2026-11-12', on('2027-11-11')],
  ['Fourth of July', '2027-06-28', on('2027-07-04')],
  ['July 4th', '2027-06-28', on('2027-07-04')],
  ['Independence Day', '2027-06-28', on('2027-07-04')],
  ['Memorial Day', '2027-05-20', on('2027-05-31')],
  ['Labor Day', '2027-08-30', on('2027-09-06')],
];

const NEVER_INVENT: readonly Row[] = [
  ['I need groceries in two weeks.', MON, null],
  ['A place to stay for a few nights.', MON, null],
  ['Sometime next month.', MON, null],
  ['My fridge is empty until my next check.', MON, null],
  ['I need it in 3 days.', MON, null],
  ['I need a ride soon.', MON, null],
  ['I need a ride this week.', MON, null],
  ['Whenever works.', MON, null],
  ['ASAP please', MON, null],
  ['sometime', MON, null],
  ['I ran out yesterday.', MON, null],
  ['I last ate last Friday.', MON, null],
  ['I have nowhere to stay after Saturday.', MON, null],
  ['Next week on Tuesday.', MON, null],
  ['I saw them Friday last week.', MON, null],
  // Negation removes the day it touches, and the days joined to it by "or" or "and".
  ['Not Friday, Saturday.', MON, on('2026-12-26')],
  ["I can't do Monday.", MON, null],
  ['I cannot do Tuesday.', MON, null],
  ['Any day except Sunday.', MON, null],
  ["I can't do Monday or Tuesday, Wednesday works.", MON, on('2026-12-23')],
  ['I can’t do Monday', MON, null],
  ['not tomorrow', MON, null],
  // A plural weekday is a habit, not a day.
  ['No bus runs near me on Sundays.', MON, null],
  ['Mondays are hard.', MON, null],
  // Two different dates in one message.
  ['Friday or Saturday.', MON, null],
  ['Today or tomorrow.', MON, null],
  ['Saturday, yes Saturday.', MON, on('2026-12-26')],
  ['Saturday afternoon. Saturday works best.', MON, on('2026-12-26', 'AFTERNOON')],
];

const FALSE_FRIENDS: readonly Row[] = [
  ['I need money for rent.', MON, null],
  ['I sat down and made a list.', MON, null],
  ['We sat outside in the sun.', MON, null],
  ['Bring a month of supplies.', MON, null],
  ["C'mon, I need help.", MON, null],
  ['I need 1/2 gallon of milk.', MON, null],
  ['I need 1/2 gallon of milk by 12/28.', MON, on('2026-12-28')],
  ['I live on the 3rd floor.', MON, null],
  ['Veterans need help with groceries.', MON, null],
  ['I need help 24/7.', MON, null],
  ['Can we get wed?', MON, null],
  ['I may 2 things', MON, null],
  ['I need food on May 3', MON, on('2027-05-03')],
];

const MESSAGES: readonly Row[] = [
  ['I need a ride Friday.\n\nThanks so much.', MON, on('2026-12-25')],
  ['I need a ride Friday.\n\nActually Saturday is better.', MON, on('2026-12-26')],
  ['I need a ride Friday.\n\nActually, sometime next week.', MON, null],
  ['Tomorrow works.\n\nI need groceries.', MON, on('2026-12-22')],
  ['I need help.\n\nFriday or Saturday.', MON, null],
  ['Friday.\n\nI cannot drive.\n\nNot Friday, Saturday.', MON, on('2026-12-26')],
];

// Review fixes: ranges, refusals around a day, shifted days, holiday nouns, spacing.
const TWO_DAYS: readonly Row[] = [
  ['Tue or Wed', MON, null],
  ['Mon or Tue', MON, null],
  ['sat or sun', MON, null],
  ['I need a ride Friday.\n\nsat or sun', MON, null],
  ['the 24th or 25th', MON, null],
  ['the 24th or the 25th', MON, null],
  ['Dec 24 or 25', MON, null],
  ['Dec 24-25', MON, null],
  ['24th-26th', MON, null],
  ['Monday through Wednesday', MON, null],
  ['Friday to the 28th', MON, null],
  ['Groceries Friday and 2 bags of rice please', MON, on('2026-12-25')],
];

const REFUSED_DAYS: readonly Row[] = [
  ['Any day but Monday', MON, null],
  ["I won't be home Monday", MON, null],
  ['busy Monday', MON, null],
  ["I'm busy on Monday", MON, null],
  ['no Monday', MON, null],
  ['unable to do Monday', MON, null],
  ["Monday doesn't work", MON, null],
  ['Monday is bad', MON, null],
  ["Monday won't work", MON, null],
  ['Monday is out', MON, null],
  ["Monday's out", MON, null],
  ['not Monday', MON, null],
  ['Not Friday, Saturday works', MON, on('2026-12-26')],
  ['Monday is bad, Tuesday works', MON, on('2026-12-22')],
  ["I can't do Monday but Tuesday works", MON, on('2026-12-22')],
  ["I'm not sure but Friday works", MON, on('2026-12-25')],
  ['I have no ride Monday', MON, on('2026-12-28')],
  ['I need food by Friday or I will not eat', MON, on('2026-12-25')],
];

const SHIFTED_DAYS: readonly Row[] = [
  ['a week from today', MON, null],
  ['a week from tomorrow', MON, null],
  ['a week from Monday', MON, null],
  ['two weeks from Monday', MON, null],
  ['the Friday after next', MON, null],
  ['Friday week', MON, null],
  ['a week Friday', MON, null],
];

const HOLIDAY_NOUNS: readonly Row[] = [
  ['I need Christmas presents for my kids', MON, null],
  ['christmas dinner', MON, null],
  ['my Christmas tree fell over', MON, null],
  ['Xmas', MON, null],
  ["New Year's resolution", MON, null],
  ['on Xmas', MON, on('2026-12-25')],
  ["on New Year's", MON, on('2027-01-01')],
  ['Christmas Eve night', MON, on('2026-12-24', 'EVENING')],
  ['Christmas afternoon', MON, on('2026-12-25', 'AFTERNOON')],
];

const MORE_NUMBERS_AND_SPACING: readonly Row[] = [
  ['the morning of the 24th', MON, on('2026-12-24', 'MORNING')],
  ['by 28th', MON, on('2026-12-28')],
  ['I came in 3rd', MON, null],
  [`I need a ride on${' '.repeat(30)}Friday`, MON, on('2026-12-25')],
  ['by\t\tFriday', MON, on('2026-12-25')],
  ['Friday.\r\n\r\nThanks', MON, on('2026-12-25')],
];

describe('readNeededByFromWords', () => {
  it.each([
    ...TODAY_AND_TOMORROW,
    ...WEEKDAYS,
    ...ABBREVIATIONS,
    ...WEEKENDS,
    ...NUMBERED_DATES,
    ...HOLIDAYS,
    ...NEVER_INVENT,
    ...FALSE_FRIENDS,
    ...MESSAGES,
    ...TWO_DAYS,
    ...REFUSED_DAYS,
    ...SHIFTED_DAYS,
    ...HOLIDAY_NOUNS,
    ...MORE_NUMBERS_AND_SPACING,
  ])('reads %j on %s', (text, today, expected) => {
    expect(readNeededByFromWords(text, today)).toEqual(expected);
  });

  // Regression for catastrophic regex backtracking on long runs before a day.
  it.each([
    ['whitespace run', `I need a ride on${' '.repeat(2000)}x Friday`],
    ['word run', `${'word '.repeat(400)}Friday`],
    ['filler run', `${'on the next this '.repeat(120)}Friday`],
    ['mixed spaces', `${'\t \u00a0'.repeat(700)}Friday`],
    ['refusal run', `${'not '.repeat(500)}Friday`],
    ['day run', 'Friday or '.repeat(200)],
  ])('reads a 2,000-character %s in under 50 ms', (_name, text) => {
    const started = performance.now();
    readNeededByFromWords(text, MON);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('reads nothing from empty text', () => {
    expect(readNeededByFromWords('', MON)).toBeNull();
  });
});

describe('readNeededByFromWords on the intake eval cases', () => {
  const scored = INTAKE_EVAL_CASES.filter((c) => c.neededBy !== undefined);

  it.each(scored.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const text = [c.text, ...(c.followUps ?? [])].join('\n\n');
    const read = readNeededByFromWords(text, EVAL_TODAY);
    if (c.neededBy === null || c.neededBy === undefined) {
      expect(read).toBeNull();
      return;
    }
    expect(read?.date).toBe(c.neededBy.date);
    if (c.neededBy.part !== undefined) expect(read?.part).toBe(c.neededBy.part);
  });
});
