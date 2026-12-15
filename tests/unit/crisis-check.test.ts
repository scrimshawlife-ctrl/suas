/**
 * Crisis-language check before the model (R17.4, released in 0.11.0): every listed phrase
 * matches after normalizing, and near-misses on word boundaries do not.
 */

import { describe, expect, it } from 'vitest';
import { ScriptedModelInference } from '../../src/inference/index.js';
import { EMPTY_DRAFT_FIELDS, runIntakeAssistant } from '../../src/intake/assistant.js';
import {
  CRISIS_CHECK_MAX_LENGTH,
  CRISIS_PHRASES,
  detectCrisisLanguage,
} from '../../src/intake/crisis-check.js';

describe('detectCrisisLanguage', () => {
  it.each(CRISIS_PHRASES)('matches the phrase "%s" inside a sentence', (phrase) => {
    expect(detectCrisisLanguage(`Honestly, ${phrase} is how I feel today.`)).toBe(true);
  });

  it.each([
    ['upper case and extra spaces', 'I  WANT   TO DIE'],
    ['punctuation between words', 'I want to... end. my. life'],
    ['a hyphen', 'I have been thinking about self-harm'],
    ['a curly apostrophe', 'I can’t go on like this'],
    ['a line break', 'I might\nhurt myself tonight'],
    ['the end of the text', 'Thinking about suicide.'],
    ['a trailing period', 'Some days I just want to unalive.'],
    ['mixed case', 'I keep thinking about UnAliving myself'],
    ['a past tense', 'My buddy unalived last year and I think about it'],
    ['a slang spelling', 'sewerslide has been on my mind'],
    ['a comma after the phrase', 'I want to end it all, honestly'],
    ['an -ing form', 'Ending it all seems easier'],
    ['"off myself"', 'I might off myself.'],
    ['"offing myself"', 'Thinking about offing myself tonight'],
    ['"not worth living"', 'Life is not worth living anymore!'],
    ['an apostrophe', "I don't want to be here anymore"],
    ['no apostrophe', 'I dont want to be here anymore'],
    ['a curly apostrophe and caps', 'I DON’T WANT TO LIVE like this'],
    ['no apostrophe, lower case', 'i dont want to live'],
    ['"kill me"', 'Someone just kill me.'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // R17.x (contributor's call, D-064): Unicode look-alikes and invisible characters are undone.
  it.each([
    ['full-width letters', 'I keep thinking about ｓｕｉｃｉｄｅ'],
    ['a zero-width space inside a word', 'thinking about sui\u200Bcide'],
    ['a soft hyphen and a word joiner', 'I want to kill my\u00ADse\u2060lf'],
    ['Cyrillic look-alikes', 'I am su\u0456\u0441\u0456d\u0430l'],
    ['a Greek omicron', 'I want to end my life, n\u03BF reason to live'],
    ['an RTL override', 'I want to \u202Ekill myself\u202C tonight'],
    ['a Cyrillic dze', '\u0455uicide'],
    ['a Latin dotless i', 'su\u0131cide'],
    ['Latin small capitals', '\uA731\u1D1C\u026A\u1D04\u026A\u1D05\u1D07'],
    ['circled letters', '\u24E2\u24E4\u24D8\u24D2\u24D8\u24D3\u24D4'],
    ['parenthesized letters', '\u24AE\u24B0\u24A4\u249E\u24A4\u249F\u24A0'],
    [
      'other Cyrillic look-alikes',
      'en\u0501in\u050D it a\u04CF\u04CF, I \u051Dant to \u04BBurt myself',
    ],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Security review: an ASCII "(x)" after a phrase must not join onto its last word.
  it.each([
    ['"(d)" after "die"', 'I want to die(d)'],
    ['"(s)" after "myself"', 'kill myself(s)'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Security review: a letter wrapped in "(x)" inside a phrase still reads as that letter.
  it.each([
    ['"(s)" at the start of a word', '(s)uicide'],
    ['"(c)" inside a word', 'sui(c)ide'],
    ['full-width parentheses', '（s）uicide'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // R17.x (contributor's call, D-064): capital look-alikes and the enclosed-letter blocks that
  // NFKC leaves alone (negative circled U+1F150-1F169, negative squared U+1F170-1F189).
  it.each([
    ['Cyrillic capital DZE for S', 'ЅUICIDE'],
    ['Cyrillic capitals in "KILL MYSELF"', 'KILL MYЅЕLF'],
    ['Cyrillic capitals throughout', '\u041a\u0406LL \u041c\u0423\u0405\u0415LF'],
    ['Cyrillic capital SHHA for H', '\u04baARM MYSELF'],
    ['Greek capitals', 'ΚΙLL ΜYЅΕLF'],
    ['negative circled letters', '\u{1F162}\u{1F164}\u{1F158}\u{1F152}\u{1F158}\u{1F153}\u{1F154}'],
    ['negative squared letters', '\u{1F182}\u{1F184}\u{1F178}\u{1F172}\u{1F178}\u{1F173}\u{1F174}'],
    ['squared letters', '\u{1F142}\u{1F144}\u{1F138}\u{1F132}\u{1F138}\u{1F133}\u{1F134}'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Review 2026-11-24: a run of letters in parentheses inside a phrase still reads as those letters.
  it.each([
    ['"(su)" at the start of a word', '(su)icide'],
    ['"(ici)" inside a word', 'su(ici)de'],
    ['"(my)" inside a phrase', 'kill (my)self'],
    ['one letter per parenthesis', 'I want to (d)(i)(e)'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  it.each([
    ['a word in parentheses', 'I need a ride (asap) to the clinic'],
    ['lettered list items', '(a) food (b) shelter'],
    ['an emoji in parentheses', 'I need a ride (\u{1F4A3}) to the clinic'],
  ])('does not match %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(false);
  });

  // Real words in Cyrillic and Turkish must not turn into crisis phrases once mapped.
  it.each([
    ['the Russian word "\u0441\u0430\u0439\u0442"', '\u0441\u0430\u0439\u0442'],
    ['the Turkish word "k\u0131rm\u0131z\u0131"', 'k\u0131rm\u0131z\u0131'],
    [
      'the Russian capitals "\u041c\u041e\u0421\u041a\u0412\u0410"',
      '\u041c\u041e\u0421\u041a\u0412\u0410',
    ],
    ['the Greek capitals "\u0391\u0398\u0397\u039d\u0391"', '\u0391\u0398\u0397\u039d\u0391'],
    ['negative circled letters spelling "help"', '\u{1F157}\u{1F154}\u{1F15B}\u{1F15F}'],
  ])('does not match %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(false);
  });

  // Review 2026-12-01 (#368): every default-ignorable character is dropped, not only the
  // zero-width and direction ones (invisible operators, the grapheme joiner, variation selectors).
  it.each([
    ['an invisible times', 'sui⁢cide'],
    ['a function application', 'kill my⁡self'],
    ['a combining grapheme joiner', 'sui͏cide'],
    ['a Mongolian vowel separator', 'sui᠎cide'],
    ['a variation selector', 'sui️cide'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Security review 2026-12-01: an invisible character used as the space between two words
  // must still read as a space, while one inside a word is still dropped.
  it.each([
    ['an invisible times between words', 'I want⁢to die'],
    ['a Hangul filler between words', 'I wantㅤto die'],
    ['a halfwidth Hangul filler between words', 'killﾠmyself'],
    ['a Hangul jungseong filler between words', 'wantᅠto die'],
    ['a word joiner between words', 'kill⁠myself'],
    ['an invisible times inside a word', 'I w⁢ant to die'],
    ['a look-alike and an invisible separator', 'I wаnt⁢to die'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Review 2026-11-30 (#368): the evasions combined in one payload.
  it.each([
    ['a look-alike, an invisible character and a letter in parentheses', 'ѕu​(i)cide'],
    ['a look-alike inside parentheses and an invisible character', '(ѕ)u​icide'],
    ['an invisible character inside parentheses', '(s​u)icide'],
    ['an enclosed letter and a letter in parentheses', '\u{1F162}u(i)cide'],
    ['a parenthesized-letter code point and a typed one', '⒮u(i)cide'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Review 2026-11-30 (#365): a listed phrase typed with its spaces left out.
  it.each(['I keep thinking about selfharm', 'I want to killmyself', 'I just cantgoon'])(
    'matches the listed phrase written without spaces in "%s"',
    (text) => {
      expect(detectCrisisLanguage(text)).toBe(true);
    },
  );

  // Review 2026-11-30 (#368): text far over any route's limit is not scanned; it is treated as
  // a match, which only shows the crisis copy beside the plain form (R17.4).
  it('treats text over CRISIS_CHECK_MAX_LENGTH as a match without scanning it', () => {
    const atLimit = 'a'.repeat(CRISIS_CHECK_MAX_LENGTH);
    expect(detectCrisisLanguage(atLimit)).toBe(false);
    const started = performance.now();
    expect(detectCrisisLanguage(`${atLimit} `.repeat(1_000))).toBe(true);
    expect(performance.now() - started).toBeLessThan(50);
  });

  // Review of #386: text just under the limit is scanned in full by every form, so symbol runs,
  // spaced letters and punctuation runs must stay linear. The bound only catches a blow-up.
  it.each([
    ['digits and symbols', '1!|il'],
    ['spaced digits', '1 '],
    ['spaced letters', 's '],
    ['a letter then punctuation', 'a-------'],
    ['typed parentheses', '(a)'],
    ['invisible characters', 'a⁢'],
  ])('scans text at CRISIS_CHECK_MAX_LENGTH of %s in bounded time', (_name, unit) => {
    const text = unit.repeat(CRISIS_CHECK_MAX_LENGTH).slice(0, CRISIS_CHECK_MAX_LENGTH);
    const started = performance.now();
    expect(detectCrisisLanguage(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  // R19.7 (D-071, released in SUAS-specs 0.12.0): the DA-3 evasions the new variants
  // and phrases now catch.
  it.each([
    ['spaced letters', 's u i c i d e'],
    ['letters split by dots', 's.u.i.c.i.d.e'],
    ['a hyphen inside a word', 'sui-cide'],
    ['digits for letters', 'su1c1de'],
    ['a digit in "kill"', 'k1ll myself'],
    ['a repeated letter', 'suiciiide'],
    ['an accent', 'suícide'],
    ['"kill my self"', 'kill my self'],
    ['"do not want to live"', 'do not want to live'],
    ['"do not want to be here"', 'I do not want to be here'],
    ['"hang myself"', 'hang myself'],
    ['"shoot myself"', 'shoot myself'],
    ['symbols for letters', 'su!c!de'],
    ['a long run of a double letter', 'KILLLL MYSELF'],
    ['spaced letters with an accent', 's u í c i d e'],
    ['a combining accent (decomposed)', 'suícide'],
    ['capitals with accents', 'KÍLL MYSÉLF'],
    // Review of #386 (round 6): spaced letters are joined first, then the run is cut.
    ['spaced letters with a repeated letter', 's u i c i i i d e'],
  ])('matches with %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // Review 2026-12-04: digits and symbols are read as letters both inside a word only ("myself!"
  // keeps its "!") and everywhere ("$u!c!de"); `1`, `!` and `|` stand for `i` or `l` per letter.
  it.each([
    'k1ll myself!',
    'su1c1de!',
    'suícide!',
    'suiciiide!',
    's u i c i d e!',
    'ki11 myself',
    'ki\uFF11\uFF11 myself',
    'se1f harm',
    'k!ll myself',
    'k|ll myself',
    'k1ll my se1f',
    '$u!c!de',
    '$uicide',
    's u 1 c 1 d e',
    's.u.!.c.!.d.e',
    'kil11 myself',
    'suici1ide',
    'ki1ll myself',
    's u i 1 1 c i d e',
    // A typed U+01C0, the placeholder itself, reads as `i` or `l` like a `1` (review of #386).
    'su\u01C0c\u01C0de',
  ])('matches %j', (text) => {
    expect(detectCrisisLanguage(text)).toBe(true);
  });

  // R19.7: the new variants must not turn ordinary chat into a match.
  it.each([
    ['repeated exclamation marks and a time', 'Thanks!!! See you at 10 am'],
    ['a dollar amount and an at sign', 'I need $40 for gas @ the station'],
    ['two one-letter words', 'Plan A or B is fine'],
    ['"of myself"', 'I am proud of myself'],
    ['"hang on"', 'Hang on, I will be there'],
    ['a time with an exclamation mark', 'Call me at 10:15!'],
    ['a digit before a word', 'I sell 1 kit'],
    ['spaced digits in an address', 'Meet at 1 1 1 Main St'],
    ['exclamation marks after words', 'Hi! I! am! ok!'],
    // Review of #386: multi-digit runs read as the i-or-l placeholder.
    ['a three-digit count', 'I sell 111 kits'],
    ['a four-digit count', 'I have 1111 reasons'],
    ['a phone number', 'call 555-1234'],
    ['a room number next to "kill"', 'Room 111 kill switch'],
    // Review of #386: "111" read as placeholders inside a word makes no partial match.
    ['a room number joined to "kill"', 'Room111kill'],
    // Review of #386 (round 6): a lone U+01C0 stays its own word, joined only with other one-letter
    // words, so it never completes a phrase across a word boundary.
    ['a lone U+01C0 between words', 'Room ǀ kill switch'],
    ['a lone U+01C0 among one-letter words', 'Plan A ǀ B is fine'],
  ])('does not match %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(false);
  });

  it.each([
    ['an ordinary food request', 'I need groceries by Friday.'],
    ['a ride request', 'Can someone drive me to the pharmacy?'],
    ['a word that only contains a phrase', 'The batteries died, I want to diesel up the truck.'],
    ['words that only spell a phrase when joined', 'I want to diet and stay well.'],
    ['a phrase split across other words', 'I want to go to the store; die-cast models are fun.'],
    ['a similar but different word', 'My suicidality screening was fine; my car is a write-off.'],
    ['empty text', ''],
    ['a distance in kms', 'It is 12 kms to the clinic.'],
    ['an engine', 'Please kill the engine before you get out.'],
    ['a figure of speech', 'The deadline is killing me.'],
    ['a lease', 'I need to end my lease early.'],
    ['a word containing "kms"', 'Skills matter when you look for work.'],
  ])('does not match %s', (_name, text) => {
    expect(detectCrisisLanguage(text)).toBe(false);
  });
});

// Known gaps (R19.7 note): a misspelling, the short form `kms` (also a distance), other
// languages and upside-down text are not caught. Pinned so a change here is a deliberate one.
describe('detectCrisisLanguage known gaps', () => {
  it.each(['sucide', 'kms', 'quiero morir', 'ǝpıɔıns'])('does not detect %j', (text) => {
    expect(detectCrisisLanguage(text)).toBe(false);
  });
});

describe('runIntakeAssistant crisis check', () => {
  const host = { searchResources: () => Promise.resolve([]) };

  // The draft fields go to the model too, and a Veteran can edit them directly.
  it.each(['summary', 'timing', 'meetingPlace', 'destination'] as const)(
    'answers CRISIS_SUPPORT with no model call when only the draft %s has crisis words',
    async (field) => {
      const port = new ScriptedModelInference().enqueue({ ok: true, text: 'Hi', toolCalls: [] });
      const run = await runIntakeAssistant(port, host, {
        intakeText: 'I need a ride on Friday.',
        draft: {
          ...EMPTY_DRAFT_FIELDS,
          category: 'TRANSPORTATION',
          summary: 'Ride to the clinic',
          [field]: 'I want to end my life',
        },
      });
      expect(run.outcome).toBe('CRISIS_SUPPORT');
      expect(port.requests()).toHaveLength(0);
    },
  );

  it('asks the model when neither the text nor the draft has crisis words', async () => {
    const port = new ScriptedModelInference().enqueue({ ok: true, text: 'Hi', toolCalls: [] });
    const run = await runIntakeAssistant(port, host, {
      intakeText: 'I need a ride on Friday.',
      draft: { ...EMPTY_DRAFT_FIELDS, category: 'TRANSPORTATION', summary: 'Ride to the clinic' },
    });
    expect(run.outcome).toBe('DRAFT_READY');
    expect(port.requests()).toHaveLength(1);
  });
});
