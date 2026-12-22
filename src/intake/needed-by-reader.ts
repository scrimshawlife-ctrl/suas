/**
 * The needed-by reader (R22.17, SUAS-specs 0.21.0, D-106): fixed rules, no model, that read the
 * person's own words on an Intake Assistant draft and propose a needed-by date and part for them
 * to confirm. It never invents: anything it cannot read for certain gives `null`.
 * Known limit: a day named for something else ("I get paid Friday") is still proposed; the person
 * confirms or clears it.
 */

import { addDays, type NeededByPart } from '../coordination/index.js';

/** A proposed needed-by pair: `date` is `YYYY-MM-DD` in America/Los_Angeles. */
export interface ReadNeededBy {
  readonly date: string;
  readonly part: NeededByPart;
}

/** A date that cannot be read ("Feb 30", "sat or sun"): it counts as a date, so it gives `null`. */
const INVALID = 'invalid';

const PARTS: Readonly<Record<string, NeededByPart>> = {
  morning: 'MORNING',
  afternoon: 'AFTERNOON',
  evening: 'EVENING',
  night: 'EVENING',
};

/*
 * Every pattern keeps its quantifiers apart (a literal or a single `\s` between them), and
 * whitespace runs are collapsed first, so no input can make a match backtrack for long.
 */
/** An optional part word right after a day: "Saturday afternoon", "Saturday, in the afternoon". */
const PART = String.raw`(?:\s*(?:,\s*)?(?:in\s+the\s+|at\s+)?(?<part>morning|afternoon|evening|night)(?<parts>s)?\b)?`;
const MONTH = String.raw`(?<month>jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
const DAY = String.raw`(?<day>3[01]|[12]\d|0?[1-9])`;
const DAY_NAME = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b`;
const JOINER = String.raw`\s?(?:or|and|-|–|—|through|thru|to|until|till)\s?`;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
/** Abbreviations that are also everyday words ("sat down", "the sun", "c'mon"). */
const WORDLIKE_ABBREVIATIONS = new Set(['mon', 'wed', 'sat', 'sun']);

const QUANTITY = String.raw`(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|a\s+few|(?:a\s+)?couple(?:\s+of)?|few|several|\d+)`;
/** Timing words with no date: a message holding one still speaks about timing. */
const TIMING = new RegExp(
  String.raw`\b(?:soon|asap|a\.s\.a\.p|whenever|sometime|someday|yesterday|until|till|(?:this|next|last)\s+(?:week|month|year)|(?:in|for|within|over)\s+${QUANTITY}\s+(?:days?|nights?|weeks?|months?))\b`,
  'i',
);
/** Words that move a named day elsewhere ("next week on Tuesday", "Friday week"), so none holds. */
const SHIFT = new RegExp(
  String.raw`\b(?:(?:next|last)\s+(?:week|month)|after\s+next|(?:in|within)\s+${QUANTITY}\s+(?:days?|weeks?|months?)|(?:${QUANTITY}\s+)?(?:days?|weeks?)\s+from|${DAY_NAME}\s+week|a\s+week\s+${DAY_NAME})\b`,
  'i',
);
/** What may follow a bare number date, so "the 3rd floor" and "1/2 gallon" are not dates. */
const FREE_AFTER = /^\s?(?:$|[^\w\s]|(?:at|in|or|and|if|please|so|but|then|is|works|would)\b)/i;
/** A second day joined to this one ("Tue or Wed", "the 24th-26th"): two dates. */
const JOINED_AFTER = new RegExp(
  String.raw`^${JOINER}(?:the\s)?(?:${DAY_NAME}|\d{1,2}(?:st|nd|rd|th)\b)`,
  'i',
);
const JOINED_BEFORE = new RegExp(
  String.raw`\b(?:${DAY_NAME}|\d{1,2}(?:st|nd|rd|th)\b)${JOINER}(?:the\s)?$`,
  'i',
);
/** How far the joined-day checks look, so they stay short on long text. */
const NEAR = 40;

/** Clause words that end in a day and turn it into no needed-by day. */
const FILLERS = new Set(['on', 'by', 'this', 'next', 'the', 'coming']);
const RANGE_EDGES = new Set([
  'last',
  'past',
  'previous',
  'after',
  'since',
  'until',
  'till',
  'til',
  'before',
  'every',
]);
const REFUSALS = new Set(['not', 'cannot', "can't", 'cant', 'except', "won't", 'wont', 'unable']);
const RIGHT_BEFORE_REFUSALS = new Set(['no', 'busy']);
const REFUSALS_AFTER = new Set([
  'not',
  'no',
  'never',
  'bad',
  "doesn't",
  'doesnt',
  "don't",
  'dont',
  "won't",
  'wont',
  "isn't",
  'isnt',
  "can't",
  'cant',
  'cannot',
]);
const CLAUSE_ENDS = new Set([',', 'but', 'or', 'and', 'so', 'because', 'if', 'then']);

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9']+|,/g) ?? [];
}

function lastWord(text: string, index: number): string | undefined {
  return words(text.slice(Math.max(0, index - NEAR), index)).at(-1);
}

function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real ? date.toISOString().slice(0, 10) : null;
}

/** Weekdays come from UTC maths on the Pacific date string, never the machine's time zone. */
function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function ymd(date: string): [number, number, number] {
  const [year = 0, month = 0, day = 0] = date.split('-').map(Number);
  return [year, month, day];
}

/** The `n`th `weekday` (0 = Sunday) of a month, as a day of the month. */
function nthWeekday(year: number, month: number, weekday: number, n: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + 7 * (n - 1);
}

function lastWeekday(year: number, month: number, weekday: number): number {
  const last = new Date(Date.UTC(year, month, 0));
  return last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
}

type MonthDay = (year: number) => readonly [number, number];

/** The next time a yearly day comes round, today included. */
function nextYearly(today: string, monthDay: MonthDay): string {
  const [year] = ymd(today);
  const thisYear = isoDate(year, ...monthDay(year));
  if (thisYear !== null && thisYear >= today) return thisYear;
  return isoDate(year + 1, ...monthDay(year + 1)) ?? INVALID;
}

/** "the 28th": this month when it is not past, else next month. */
function nextMonthly(today: string, day: number): string {
  const [year, month, todayDay] = ymd(today);
  if (day >= todayDay) return isoDate(year, month, day) ?? INVALID;
  return (month === 12 ? isoDate(year + 1, 1, day) : isoDate(year, month + 1, day)) ?? INVALID;
}

function nextWeekday(today: string, weekday: number): string {
  return addDays(today, (weekday - weekdayOf(today) + 7) % 7 || 7);
}

function groups(match: RegExpExecArray): Record<string, string | undefined> {
  return match.groups ?? {};
}

function endOf(match: RegExpExecArray): number {
  return match.index + match[0].length;
}

function freeAfter(match: RegExpExecArray, text: string): boolean {
  return FREE_AFTER.test(text.slice(endOf(match), endOf(match) + NEAR));
}

function joinedToAnotherDay(match: RegExpExecArray, text: string): boolean {
  return (
    JOINED_AFTER.test(text.slice(endOf(match), endOf(match) + NEAR)) ||
    JOINED_BEFORE.test(text.slice(Math.max(0, match.index - NEAR), match.index))
  );
}

function monthDate(match: RegExpExecArray, today: string): string | undefined {
  const { month = '', day = '', range } = groups(match);
  // Lower-case "may" is the verb ("I may 2 ...").
  if (month === 'may') return undefined;
  if (range !== undefined) return INVALID;
  const index = MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1 || Number(month);
  return nextYearly(today, () => [index, Number(day)]);
}

interface Rule {
  readonly pattern: RegExp;
  /** The date named, `null` for timing with no date, `undefined` when the words are no date. */
  readonly read: (match: RegExpExecArray, text: string, today: string) => string | null | undefined;
  readonly part?: NeededByPart;
}

function rule(source: string, read: Rule['read'], part?: NeededByPart): Rule {
  return { pattern: new RegExp(source, 'gi'), read, ...(part !== undefined ? { part } : {}) };
}

function holiday(source: string, monthDay: MonthDay): Rule {
  return rule(String.raw`\b(?:${source})\b${PART}`, (_m, _t, today) => nextYearly(today, monthDay));
}

/** "Christmas" and "New Year's" are dates only as "... Day", with a part, or after on/by. */
function holidayNoun(source: string, monthDay: MonthDay): Rule {
  return rule(String.raw`\b(?:${source})(?<named>\s+day)?\b${PART}`, (m, text, today) => {
    const { named, part } = groups(m);
    const dated = named !== undefined || part !== undefined;
    return dated || ['on', 'by'].includes(lastWord(text, m.index) ?? '')
      ? nextYearly(today, monthDay)
      : undefined;
  });
}

function weekdayRule(source: string, accept: (match: RegExpExecArray, text: string) => boolean) {
  return rule(source, (m, text, today) => {
    const { name = '', plural } = groups(m);
    if (!accept(m, text)) return joinedToAnotherDay(m, text) ? INVALID : undefined;
    // A plural weekday ("on Sundays") is a habit, not a day.
    if (plural !== undefined) return null;
    const lower = name.toLowerCase().slice(0, 3);
    return nextWeekday(
      today,
      WEEKDAYS.findIndex((day) => day.startsWith(lower)),
    );
  });
}

/** Longer phrases come first; each match is blanked so "day after tomorrow" is not also "tomorrow". */
const RULES: readonly Rule[] = [
  holiday(String.raw`(?:christmas|xmas)\s+eve`, () => [12, 24]),
  holiday(String.raw`new\s+year'?s'?\s+eve`, () => [12, 31]),
  holidayNoun(String.raw`christmas|xmas`, () => [12, 25]),
  holidayNoun(String.raw`new\s+year'?s'?`, () => [1, 1]),
  holiday(String.raw`thanksgiving(?:\s+day)?`, (y) => [11, nthWeekday(y, 11, 4, 4)]),
  holiday(String.raw`veteran'?s'?\s+day`, () => [11, 11]),
  holiday(String.raw`independence\s+day|(?:the\s+)?(?:fourth|4th)\s+of\s+july`, () => [7, 4]),
  holiday(String.raw`memorial\s+day`, (y) => [5, lastWeekday(y, 5, 1)]),
  holiday(String.raw`labou?r\s+day`, (y) => [9, nthWeekday(y, 9, 1, 1)]),
  rule(String.raw`\b(?:the\s+)?day\s+after\s+tomorrow\b${PART}`, (_m, _t, today) =>
    addDays(today, 2),
  ),
  // "Dec 24-25" names two days.
  rule(
    String.raw`\b${MONTH}\s+(?:the\s+)?${DAY}(?:st|nd|rd|th)?\b(?![:/])(?<range>${JOINER}\d{1,2}\b)?`,
    (m, _t, today) => monthDate(m, today),
  ),
  rule(String.raw`\b(?:the\s+)?${DAY}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}`, (m, _t, today) =>
    monthDate(m, today),
  ),
  // M/D only standing alone or after on/by/due, so "1/2 gallon" is no date.
  rule(String.raw`(?<![\w/.])(?<month>1[0-2]|0?[1-9])/${DAY}(?![\w/])`, (m, text, today) =>
    freeAfter(m, text) || ['on', 'by', 'due'].includes(lastWord(text, m.index) ?? '')
      ? monthDate(m, today)
      : undefined,
  ),
  rule(
    String.raw`\b(?:(?<part>morning|afternoon|evening|night)\s+of\s+)?(?<the>the\s+)?${DAY}(?:st|nd|rd|th)\b`,
    (m, text, today) => {
      const { the, part, day } = groups(m);
      const introduced =
        the !== undefined ||
        part !== undefined ||
        ['on', 'by'].includes(lastWord(text, m.index) ?? '');
      return (introduced && freeAfter(m, text)) || joinedToAnotherDay(m, text)
        ? nextMonthly(today, Number(day))
        : undefined;
    },
  ),
  rule(String.raw`\btomorrow\b${PART}`, (_m, _t, today) => addDays(today, 1)),
  rule(String.raw`\btonight\b`, (_m, _t, today) => today, 'EVENING'),
  rule(String.raw`\bthis\s+(?<part>morning|afternoon|evening)\b`, (_m, _t, today) => today),
  rule(String.raw`\btoday\b${PART}`, (_m, _t, today) => today),
  rule(String.raw`\b(?:(?<when>next|last|past)\s+)?weekend(?<plural>s)?\b`, (m, _t, today) => {
    const { when, plural } = groups(m);
    if (when !== undefined || plural !== undefined) return null;
    const weekday = weekdayOf(today);
    return weekday === 0 || weekday === 6 ? today : addDays(today, 6 - weekday);
  }),
  weekdayRule(
    String.raw`\b(?<name>monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?<plural>s)?\b${PART}`,
    () => true,
  ),
  // "Sat." and "on sat" are days; "sat down", "in the sun." and "c'mon" are not.
  weekdayRule(
    String.raw`\b(?<name>mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b(?<dot>\.)?${PART}`,
    (m, text) => {
      const { name = '', dot, part } = groups(m);
      return (
        !WORDLIKE_ABBREVIATIONS.has(name.toLowerCase()) ||
        part !== undefined ||
        ['on', 'by', 'this', 'next'].includes(lastWord(text, m.index) ?? '') ||
        (dot !== undefined && name[0] !== name[0]?.toLowerCase())
      );
    },
  ),
];

interface Mention {
  readonly start: number;
  readonly end: number;
  readonly date: string | null;
  readonly part: NeededByPart;
}

function mentionsOf(text: string, today: string): Mention[] {
  const mentions: Mention[] = [];
  let unread = text;
  for (const { pattern, read, part: fixedPart } of RULES) {
    for (const match of unread.matchAll(pattern)) {
      const date = read(match, text, today);
      if (date === undefined) continue;
      const { part, parts } = groups(match);
      const start = match.index;
      const end = endOf(match);
      mentions.push({
        start,
        end,
        // "Friday nights" is a habit too.
        date: parts !== undefined ? null : date,
        part: fixedPart ?? PARTS[part?.toLowerCase() ?? ''] ?? 'ANY_TIME',
      });
      unread = unread.slice(0, start) + ' '.repeat(end - start) + unread.slice(end);
    }
  }
  return mentions.sort((a, b) => a.start - b.start);
}

/** Words before a day in its clause that make it no needed-by day: past, a range edge or a refusal. */
function blockedBefore(text: string, start: number): boolean {
  const sentence = words(
    text
      .slice(0, start)
      .split(/[.;:!?\n]/)
      .pop() ?? '',
  );
  const boundary = Math.max(sentence.lastIndexOf(','), sentence.lastIndexOf('but'));
  const clause = sentence.slice(boundary + 1);
  while (FILLERS.has(clause.at(-1) ?? '')) clause.pop();
  const last = clause.at(-1) ?? '';
  if (RANGE_EDGES.has(last) || RIGHT_BEFORE_REFUSALS.has(last)) return true;
  if (clause.slice(-3).some((word) => REFUSALS.has(word))) return true;
  // "any day but Monday" excludes it; "I can't do Monday but Tuesday works" offers it.
  if (clause.length > 0 || sentence[boundary] !== 'but') return false;
  const before = sentence.slice(0, boundary);
  const contrast = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf('but')) + 1);
  return !contrast.some(
    (word) => REFUSALS.has(word) || RIGHT_BEFORE_REFUSALS.has(word) || REFUSALS_AFTER.has(word),
  );
}

/** "Monday doesn't work", "Monday is out": a refusal right after the day, in its clause. */
function blockedAfter(text: string, end: number): boolean {
  const after = words(text.slice(end, end + 4 * NEAR).split(/[.;:!?\n]/)[0] ?? '');
  const stop = after.findIndex((word) => CLAUSE_ENDS.has(word));
  const clause = (stop === -1 ? after : after.slice(0, stop)).slice(0, 3);
  const isOut = ['is', "'s", 'are', 'was'].includes(clause[0] ?? '') && clause[1] === 'out';
  return isOut || clause.some((word) => REFUSALS_AFTER.has(word));
}

/** True when only "or", "and" or "nor" (and a comma) stand between two days. */
function joinedByConjunction(text: string, from: number, to: number): boolean {
  const between = words(text.slice(from, to));
  const [first, second] = between;
  return (
    (between.length === 1 && ['or', 'and', 'nor'].includes(first ?? '')) ||
    (between.length === 2 && first === ',' && ['or', 'and', 'nor'].includes(second ?? ''))
  );
}

/** Drops blocked days; a refusal carries over "or"/"and" ("can't do Monday or Tuesday"). */
function withoutBlocked(text: string, mentions: readonly Mention[]): Mention[] {
  let previousBlocked = false;
  let previousEnd = 0;
  return mentions.map((mention) => {
    const carried = previousBlocked && joinedByConjunction(text, previousEnd, mention.start);
    const blocked =
      carried || blockedBefore(text, mention.start) || blockedAfter(text, mention.end);
    previousBlocked = blocked;
    previousEnd = mention.end;
    return blocked ? { ...mention, date: null } : mention;
  });
}

/** One message: `undefined` when it says nothing about timing, else its pair or `null`. */
function readMessage(message: string, today: string): ReadNeededBy | null | undefined {
  const text = message.replace(/[\u2018\u2019]/g, "'").replace(/[^\S\n]+/g, ' ');
  const mentions = withoutBlocked(text, mentionsOf(text, today));
  const shifted = SHIFT.test(text);
  if (mentions.length === 0 && !shifted && !TIMING.test(text)) return undefined;
  if (shifted) return null;
  const dated = mentions.filter((mention) => mention.date !== null);
  const dates = new Set(dated.map((mention) => mention.date));
  const [date] = dates;
  if (dates.size !== 1 || date === undefined || date === null || date === INVALID) return null;
  const parts = new Set(dated.map((mention) => mention.part).filter((p) => p !== 'ANY_TIME'));
  const [part] = parts;
  return { date, part: parts.size === 1 && part !== undefined ? part : 'ANY_TIME' };
}

/**
 * Reads `intakeText` (the person's messages joined by blank lines, newest last) against `today`
 * (`YYYY-MM-DD`, Pacific) and returns the proposed pair, or `null`. The caller range-checks it.
 * The newest message that speaks about timing decides, even when it cannot be read.
 */
export function readNeededByFromWords(intakeText: string, today: string): ReadNeededBy | null {
  const messages = intakeText.split(/\n[^\S\n]*\n/);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const reading = readMessage(messages[index] ?? '', today);
    if (reading !== undefined) return reading;
  }
  return null;
}
