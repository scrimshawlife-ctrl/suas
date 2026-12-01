/**
 * Deterministic crisis-language check, run before any model call (R17.4, released in 0.11.0).
 * A match skips the model and the caller shows the released D-012 crisis copy. It routes to
 * resources; it does not diagnose, score or predict anything (SAFETY.md §2), and the crisis
 * panel stays reachable either way.
 */

/** The R17.4 phrase list, released in 0.11.0. Matched as whole words after normalizing. */
export const CRISIS_PHRASES: readonly string[] = [
  'kill myself',
  'killing myself',
  'suicide',
  'suicidal',
  'end my life',
  'ending my life',
  'take my life',
  'want to die',
  'wanna die',
  'better off dead',
  'hurt myself',
  'harm myself',
  'self harm',
  'overdose',
  'no reason to live',
  "can't go on",
  'cant go on',
  'unalive',
  'unaliving',
  'unalived',
  'sewerslide',
  'end it all',
  'ending it all',
  'off myself',
  'offing myself',
  'not worth living',
  "don't want to be here",
  "don't want to live",
  'kill me',
];

/**
 * Every default-ignorable code point: zero-width and format characters, bidi controls, invisible
 * operators, the grapheme joiner and variation selectors (review 2026-12-01).
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0]/gu;

/**
 * What an invisible character becomes: nothing, for one hidden inside a word ("w\u2062ant"), or a
 * space, for one used between words ("want\u2062to"). Both are tried (security review 2026-12-01).
 */
type InvisibleGap = '' | ' ';
const INVISIBLE_GAPS: readonly InvisibleGap[] = ['', ' '];

/**
 * Cyrillic, Greek and Latin letters drawn like plain Latin ones, so "suісіdе", "ЅUICIDE", "suıcide"
 * and "ꜱᴜɪᴄɪᴅᴇ" cannot slip past. R17.x (contributor's call, D-064). Pairs of glyph and letter, so
 * the two never fall out of line; capitals map straight to the lower-case Latin letter.
 */
const LOOK_ALIKE_PAIRS: readonly (readonly [string, string])[] = [
  // Cyrillic small
  ...pairs('аеорсухіѕјԁԛԝӏһԍ', 'aeopcyxisjdqwlhg'),
  // Cyrillic capital
  ...pairs('АВЕЅІЈКМНОРСТУХҺԀԚԜӀԌ', 'abesijkmhopctyxhdqwlg'),
  // Greek
  ...pairs('οΑΒΕΖΗΙΚΜΝΟΡΤΥΧ', 'oabezhikmnoptyx'),
  // Latin dotless i and small capitals
  ...pairs('ıᴀʙᴄᴅᴇɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ', 'iabcdeghijklmnoprstuvwyz'),
];
function pairs(glyphs: string, letters: string): (readonly [string, string])[] {
  const from = [...glyphs];
  if (from.length !== letters.length) throw new Error('look-alike table out of line');
  return from.map((glyph, index) => [glyph, letters[index]!] as const);
}
const LOOK_ALIKE = new Map(LOOK_ALIKE_PAIRS);
const LOOK_ALIKE_PATTERN = new RegExp(
  `[${LOOK_ALIKE_PAIRS.map(([glyph]) => glyph).join('')}]`,
  'g',
);

/**
 * Enclosed letters NFKC does not turn into plain ones: parenthesized ⒜–⒵ (U+249C) and 🄐–🄩
 * (U+1F110), which it would make "(s)", and negative circled 🅐–🅩 (U+1F150) and negative squared
 * 🅰–🆉 (U+1F170), which it leaves alone. Each block of 26 maps to a–z by position.
 */
const ENCLOSED_BLOCKS = [0x249c, 0x1f110, 0x1f150, 0x1f170] as const;
const ENCLOSED_LETTER =
  /[\u{249C}-\u{24B5}\u{1F110}-\u{1F129}\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}]/gu;
const unenclose = (glyph: string): string => {
  const point = glyph.codePointAt(0) ?? 0;
  const start = ENCLOSED_BLOCKS.find((block) => point >= block && point < block + 26) ?? point;
  return String.fromCodePoint(0x61 + point - start);
};

/**
 * Typed letters in parentheses, "(s)" or "(su)" (full-width too, after NFKC), up to 20 so the
 * pattern stays linear; unwrapped only in its own variant below (review 2026-11-24).
 */
const TYPED_PARENTHESIZED_LETTERS = /\((\p{L}{1,20})\)/gu;

/**
 * R17.x (contributor's call, D-064): NFKC (full-width, circled and compatibility forms), drop
 * invisible characters, lower-case, drop apostrophes ("can't" reads "cant"), turn other
 * punctuation into spaces ("self-harm" reads "self harm"), then collapse whitespace.
 */
function plainNormalize(text: string, gap: InvisibleGap = ''): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, gap)
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const mapLookAlikes = (text: string): string =>
  text.replace(LOOK_ALIKE_PATTERN, (glyph) => LOOK_ALIKE.get(glyph) ?? glyph);

/** Enclosed letters to a–z, then NFKC, then invisible characters made the gap. */
const plainLetters = (text: string, gap: InvisibleGap): string =>
  text.replace(ENCLOSED_LETTER, unenclose).normalize('NFKC').replace(INVISIBLE, gap);

/** The plain normalization after enclosed letters and homoglyphs become Latin letters. */
function letterMappedNormalize(text: string, gap: InvisibleGap): string {
  return plainNormalize(mapLookAlikes(plainLetters(text, gap)), gap);
}

/**
 * Like the letter-mapped variant, but typed "(su)" reads "su": "(su)icide", "sui(c)ide". It
 * starts from the same letters, so the evasions also work combined (review 2026-11-30).
 */
function parenUnwrappedNormalize(text: string, gap: InvisibleGap): string {
  return plainNormalize(
    mapLookAlikes(plainLetters(text, gap).replace(TYPED_PARENTHESIZED_LETTERS, '$1')),
    gap,
  );
}

/** Each listed phrase, and the same phrase with its spaces left out ("selfharm", "killmyself"). */
const NORMALIZED_PHRASES = [
  ...new Set(
    CRISIS_PHRASES.map((phrase) => plainNormalize(phrase)).flatMap((phrase) => [
      phrase,
      phrase.replaceAll(' ', ''),
    ]),
  ),
];
const VARIANTS = [plainNormalize, letterMappedNormalize, parenUnwrappedNormalize] as const;

/**
 * Above every route's input limit (intake text is at most 6,000 characters). Longer text is
 * treated as a match without scanning it, so the check's cost stays bounded and nothing is missed.
 */
export const CRISIS_CHECK_MAX_LENGTH = 10_000;

/**
 * True when the text contains any crisis phrase on word boundaries in any of the three
 * normalizations, with invisible characters dropped or read as spaces. Each variant can only add
 * matches, never hide one another variant shows; six linear passes over at most the cap.
 */
export function detectCrisisLanguage(text: string): boolean {
  if (text.length > CRISIS_CHECK_MAX_LENGTH) return true;
  return INVISIBLE_GAPS.some((gap) =>
    VARIANTS.some((normalize) => {
      const padded = ` ${normalize(text, gap)} `;
      return NORMALIZED_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
    }),
  );
}
