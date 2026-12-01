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
];

/**
 * Lower-case, drop apostrophes (so "can't" reads "cant"), turn other punctuation into spaces
 * (so "self-harm" reads "self harm"), then collapse whitespace.
 */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Each listed phrase, and the same phrase with its spaces left out ("selfharm", "killmyself"). */
const NORMALIZED_PHRASES = [
  ...new Set(
    CRISIS_PHRASES.map(normalize).flatMap((phrase) => [phrase, phrase.replaceAll(' ', '')]),
  ),
];

/**
 * Above every route's input limit (intake text is at most 6,000 characters). Longer text is
 * treated as a match without scanning it, so the check's cost stays bounded and nothing is missed.
 */
export const CRISIS_CHECK_MAX_LENGTH = 10_000;

/** True when the text contains any crisis phrase on word boundaries. */
export function detectCrisisLanguage(text: string): boolean {
  if (text.length > CRISIS_CHECK_MAX_LENGTH) return true;
  const padded = ` ${normalize(text)} `;
  return NORMALIZED_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
}
