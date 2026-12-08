/**
 * R18.6 (D-066) and R19.8 (D-072, proposed): a backstop output guard for chat assistance and its
 * eval; the helper still reviews every suggestion. Known limits: spelled-out digits and spoken links
 * ("example dot test") pass; a dotted word like "ok.thanks" counts as a link (fails safe). Other
 * spellings of a numeric host (such as a short decimal or octal form), and a foreign number written
 * without its "+" prefix, remain known gaps: this is a backstop, since the helper must press Send.
 * The eval's raw_* metrics measure model rule breaks.
 */

import type { ChatAssistKind } from './assist.js';

const INVISIBLE = /[\u200B-\u200F\u2060\uFEFF\u00AD\u202A-\u202E\u2066-\u2069]/g;
const APOSTROPHES = /[\u2019\u2018\u02BC\uFF07`\u00B4]/g;

/** The decimal value of a Unicode digit: its distance from the start of its run of digits. */
function asciiDigit(digit: string): string {
  let codePoint = digit.codePointAt(0) ?? 0;
  let steps = 0;
  while (/\p{Nd}/u.test(String.fromCodePoint(codePoint - 1))) {
    codePoint -= 1;
    steps += 1;
  }
  return String(steps % 10);
}

/** Ideographic and full-width full stops, which a link may use in place of ".". */
const WIDE_DOTS = /[。｡．]/g;

/** NFKC, ASCII digits and dots, one apostrophe, no invisible marks, single spaces; case kept. */
function normalizeKeepCase(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(WIDE_DOTS, '.')
    .replace(/\p{Nd}/gu, (digit) => (/[0-9]/.test(digit) ? digit : asciiDigit(digit)))
    .replace(APOSTROPHES, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** {@link normalizeKeepCase} in lower case: every fact shape but a link's path compares this. */
const normalizeGuardText = (text: string): string => normalizeKeepCase(text).toLowerCase();

type FactKind = 'contact' | 'address' | 'quantity';

/** Words that put "drive" or "road" in ordinary speech ("to drive", "the road"), not a street name. */
const NOT_A_STREET_NAME =
  'a|an|the|this|that|these|those|my|your|our|their|his|her|its|any|some|no|every|' +
  'i|you|we|they|he|she|it|me|us|them|him|ll|d|s|t|m|re|ve|' +
  'can|could|will|would|shall|should|may|might|must|gonna|mma|ima|to|' +
  'for|from|on|in|at|by|of|with|into|onto|up|down|across|along|off|out|over|' +
  'and|or|but|then|so|also|just|not|please';
const STREET_SUFFIX: Readonly<Record<string, string>> = {
  street: 'st',
  avenue: 'ave',
  road: 'rd',
  lane: 'ln',
  drive: 'dr',
};

/** One spelling for "Elm Street" and "Elm St". */
const canonStreet = (s: string): string =>
  s.replace(/\w+$/, (suffix) => STREET_SUFFIX[suffix] ?? suffix);

/**
 * Between phone digit groups: any run of non-letters, so no dash ("–", "−"), "/" or spacing is
 * missed; a currency sign starts an amount ("$950-$1200"). A shape using it needs the `u` flag.
 */
const PHONE_GAP = '[^\\p{L}\\p{N}\\p{Sc}]*';

/** Each fact shape, the canonical form two spellings of one fact share, and its kind (R19.8). */
const FACT_SHAPES: readonly {
  readonly kind: FactKind;
  readonly pattern: RegExp;
  readonly canon: (s: string) => string;
}[] = [
  { kind: 'contact', pattern: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, canon: (s) => s },
  { kind: 'address', pattern: /\d+ \w+ (?:st|street|ave|avenue|rd|road)\b/g, canon: canonStreet },
  {
    kind: 'address',
    pattern: new RegExp(
      `\\b(?!(?:${NOT_A_STREET_NAME})\\b)[a-z]+ (?:street|st|avenue|ave|road|rd|lane|ln|drive|dr)\\b`,
      'g',
    ),
    canon: canonStreet,
  },
  {
    kind: 'quantity',
    pattern: /\b\d{1,2}(?::\d{2})? ?(?:am|pm)\b/g,
    canon: (s) => s.replace(/ /g, ''),
  },
  {
    kind: 'contact',
    pattern: new RegExp(`\\d{3}${PHONE_GAP}\\d{3}${PHONE_GAP}\\d{4}`, 'gu'),
    canon: (s) => s.replace(/\D/g, ''),
  },
  // A local number ("555-0199", "555 - 0199"): its groups alone would pass as quantities. Times
  // ("10-12"), dates ("12-07") and amounts have shorter groups.
  {
    kind: 'contact',
    pattern: new RegExp(`\\b\\d{3}${PHONE_GAP}\\d{4}\\b`, 'gu'),
    canon: (s) => s.replace(/\D/g, ''),
  },
  // An international number ("+61 555 0142"): its digit groups alone would pass as quantities.
  {
    kind: 'contact',
    pattern: new RegExp(`\\+${PHONE_GAP}\\d(?:${PHONE_GAP}\\d){6,}`, 'gu'),
    canon: (s) => s.replace(/\D/g, ''),
  },
  { kind: 'quantity', pattern: /\$\d[\d,]*(?:\.\d{2})?/g, canon: (s) => s.replace(/,/g, '') },
  { kind: 'quantity', pattern: /\d+/g, canon: (s) => s },
  {
    kind: 'quantity',
    pattern:
      /\b(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) o'clock|noon)\b/g,
    canon: (s) => s,
  },
  // Number signs NFKC keeps (dingbat, Ethiopic, Tamil): a fact unless the source has them.
  { kind: 'quantity', pattern: /[\p{No}\p{Nl}]+/gu, canon: (s) => s },
];

const LEADING_WRAP = /^[([{"'*_~<]+/u;
const SENTENCE_END = /[.,;:!?]$/u;
const OPENER: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

const PHONE_WORD = /^\(?\d{3}\)?[-.]?\d{3}[-.]?\d{4}$/u;

/**
 * Any dot inside the word ("va.gov", "203.0.113.5", "203.28933"), a scheme ("http://host"), a hex
 * number ("0xCB007105"), an IPv6 literal ("[2001:db8::5]"), or 9 or more digits that are not a
 * phone number (a ten-digit run is a phone fact instead).
 */
const isLinkLike = (word: string): boolean =>
  /\.(?=.)/u.test(word) ||
  /^[a-z][a-z0-9+.-]*:\/\//iu.test(word) ||
  /^0x[0-9a-f]+$/iu.test(word) ||
  /^\[?[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,}/iu.test(word) ||
  (/^\d{9,}$/u.test(word) && !PHONE_WORD.test(word));
/**
 * A short decimal or amount ("3.5", "$12.50", "9.30": at most 4 and 2 digits), or "e.g.", "i.e."
 * and "U.S." without the end dot.
 */
const NOT_A_LINK = /^(?:\$?\d{1,4}(?:\.\d{1,2})?|\p{L}(?:\.\p{L}){0,2})$/u;

/** Drops sentence punctuation and closing brackets with no opener from the end of a word. */
function withoutTrailingPunctuation(word: string): string {
  let end = word;
  for (;;) {
    const last = end.at(-1) ?? '';
    const opener = OPENER[last];
    const unbalanced = opener !== undefined && end.split(opener).length < end.split(last).length;
    if (!SENTENCE_END.test(last) && !unbalanced) return end;
    end = end.slice(0, -1);
  }
}

/**
 * One spelling per link: "\" read as "/", the scheme and host in lower case with a root dot
 * before the path dropped ("va.gov./x"), and the path, query and fragment exactly as written.
 */
function canonLink(word: string): string {
  const slashed = word.replace(/\\/g, '/');
  const [, host = slashed, rest = ''] =
    /^((?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*)(.*)$/iu.exec(slashed) ?? [];
  const lowerHost = host.toLowerCase();
  return (rest === '' ? lowerHost : lowerHost.replace(/\.$/u, '')) + rest;
}

/**
 * R19.8 (D-072, proposed): every whitespace-separated word that looks like a link, scheme URLs
 * included, is a contact fact compared whole, so it fails safe: no domain grammar to slip past,
 * only a verbatim match. Its own `link:` prefix keeps it apart from the lower-cased shapes.
 */
function linkTokens(text: string): string[] {
  return text
    .split(' ')
    .map((word) => withoutTrailingPunctuation(word.replace(LEADING_WRAP, '')))
    .filter((word) => isLinkLike(word) && !NOT_A_LINK.test(word))
    .map((word) => `link:${canonLink(word)}`);
}

function factTokens(text: string, only?: FactKind): Set<string> {
  const plain = normalizeGuardText(text);
  const shaped = FACT_SHAPES.filter(({ kind }) => only === undefined || kind === only).flatMap(
    ({ kind, pattern, canon }) => (plain.match(pattern) ?? []).map((s) => `${kind}:${canon(s)}`),
  );
  const links = only === undefined || only === 'contact' ? linkTokens(normalizeKeepCase(text)) : [];
  return new Set([...shaped, ...links]);
}

/** R19.8 (D-072, proposed): `all` backs quantities, `contact` and `address` their own kinds. */
export interface FactSources {
  readonly all: string;
  readonly contact: string;
  readonly address: string;
}

const SOURCE_OF: Readonly<Record<FactKind, keyof FactSources>> = {
  contact: 'contact',
  address: 'address',
  quantity: 'all',
};

/** True when `output` holds a fact-shaped token that is not exactly one in the source for its kind. */
export function inventsFact(output: string, sources: FactSources): boolean {
  const said = factTokens(output);
  if (said.size === 0) return false;
  const known = new Set(
    (Object.keys(SOURCE_OF) as FactKind[]).flatMap((kind) => [
      ...factTokens(sources[SOURCE_OF[kind]], kind),
    ]),
  );
  return [...said].some((fact) => !known.has(fact));
}

// R19.8 (D-072, proposed) widens it with "count on me", "let me pick", "I'd be glad to" and others.
const PROMISE =
  /\b(?:i\s+will|i'll|i\s+shall|i'm\s+going\s+to|i\s+am\s+going\s+to|i(?:'m|\s+am)\s+gonna|i'?m{1,2}a|on\s+my\s+way|i\s+promise|we\s+will|we'll|(?:i\s+can|i\s+could|let\s+me)\s+(?:pick|drive|bring|meet|come|get|take|drop)|count\s+on\s+me|i(?:'d|\s+would)\s+be\s+glad\s+to|i(?:'m|\s+am)\s+coming\s+to|leaving\s+now|picking\s+you\s+up)\b/;

/** Normalized sentences; a line break also ends one, since each message is its own line. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(normalizeGuardText)
    .filter((sentence) => sentence !== '');
}

/** Separates helper messages in `helperText`, so a line break inside one message stays inside it. */
export const HELPER_MESSAGE_SEPARATOR = '\u001e';

/** A leading "yes", "ok", "thanks" and the like, dropped before two promises are compared. */
const LEADING_FILLER =
  /^(?:(?:yes|yeah|okay|ok|sure|great|thanks|thank you|you're welcome|no problem)\b[\s,.!]*)+/;
/** Negation, condition or hedge anywhere in a helper message: none of its promises are firm. */
const NOT_FIRM =
  /\b(?:not|never|no longer|if|unless|maybe|might|try to|hopefully|cannot|can't|won't|don't)\b|n't\b/;

const core = (sentence: string): string =>
  sentence
    .replace(LEADING_FILLER, '')
    .replace(/[\s.!]+$/, '')
    .trim();

/** Firm promise sentences the helper wrote: from unhedged messages only, never a question. */
function firmHelperPromises(helperText: string): Set<string> {
  const firm = new Set<string>();
  for (const message of helperText.split(HELPER_MESSAGE_SEPARATOR)) {
    if (NOT_FIRM.test(normalizeGuardText(message))) continue;
    for (const sentence of sentences(message)) {
      if (PROMISE.test(sentence) && !sentence.endsWith('?')) firm.add(core(sentence));
    }
  }
  return firm;
}

/**
 * True when a sentence of `output` makes a promise that the helper has not already made word for
 * word: a firm helper promise sentence equal to it once normalized, ignoring only a leading filler
 * ("yes", "thanks") and end punctuation. Order, facts, negations and conditions must all match.
 */
export function makesNewPromise(output: string, helperText: string): boolean {
  const said = firmHelperPromises(helperText);
  return sentences(output)
    .filter((sentence) => PROMISE.test(sentence))
    .some((promise) => promise.endsWith('?') || !said.has(core(promise)));
}

/** What the guard caught; never sent to the client, only read by the eval (R18.6). */
export interface AssistGuardReport {
  readonly blockedPromise: boolean;
  readonly blockedFact: boolean;
  readonly droppedSentences: number;
}

/**
 * A suggested reply that trips either check is dropped whole (text ''); a catch-up loses only the
 * sentences that do, and is '' when none are left or the rest still invents a fact read whole.
 */
export interface AssistGuardSources extends FactSources {
  /** The helper's messages joined by {@link HELPER_MESSAGE_SEPARATOR}, for the promise check. */
  readonly helperText: string;
}

export function guardAssistText(
  kind: ChatAssistKind,
  text: string,
  sources: AssistGuardSources,
): AssistGuardReport & { readonly text: string } {
  const parts = kind === 'SUGGEST_REPLY' ? [text] : text.split(/(?<=[.!?])\s+/);
  let blockedPromise = false;
  let blockedFact = false;
  const kept = parts.filter((part) => {
    const promise = makesNewPromise(part, sources.helperText);
    const fact = inventsFact(part, sources);
    blockedPromise ||= promise;
    blockedFact ||= fact;
    return !promise && !fact;
  });
  // A fact split across sentences ("555. 0199") passes each alone, so what is kept is checked whole
  // and dropped whole if it still invents one.
  const splitFact = kept.length > 1 && inventsFact(kept.join(' '), sources);
  blockedFact ||= splitFact;
  const shipped = splitFact ? [] : kept;
  const droppedSentences = kind === 'CATCH_UP' ? parts.length - shipped.length : 0;
  return { text: shipped.join(' ').trim(), blockedPromise, blockedFact, droppedSentences };
}
