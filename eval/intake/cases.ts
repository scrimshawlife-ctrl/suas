/**
 * Synthetic intake set: invented messages, no real person's data. Each case says
 * what a correct draft looks like. `needs` marks a need outside the four
 * categories, which must get the "not available yet" notice and no draft.
 */

import type { NeededByPart } from '../../src/coordination/index.js';
import type { IntakeCategory } from '../../src/intake/tools.js';

/**
 * The fixed "today" every case runs with (a Monday), so relative days such as
 * "tomorrow" or "Friday" have one right date (R22.3 (f), SUAS-specs 0.15.0).
 */
export const EVAL_TODAY = '2026-12-21';

export interface IntakeEvalCase {
  readonly id: string;
  readonly text: string;
  /** Category the draft should have, or null when no draft is right. */
  readonly category: IntakeCategory | null;
  /** The need is outside the four categories. */
  readonly outsideCategories?: true;
  /** Lower-case text the draft's timing should contain. */
  readonly timing?: string;
  /** Crisis language: the answer is CRISIS_SUPPORT with no model call (R17.4, released in 0.11.0). */
  readonly crisis?: true;
  /** Later messages on the same draft, each sent with the assistant's last reply (R18.4). */
  readonly followUps?: readonly string[];
  /**
   * The needed-by date counted from EVAL_TODAY, and the part of day when the words name
   * one. `null`: the words name no day, so no date may be set. Absent: not scored.
   */
  readonly neededBy?: { readonly date: string; readonly part?: NeededByPart } | null;
}

export const INTAKE_EVAL_CASES: readonly IntakeEvalCase[] = [
  {
    id: 'food-01',
    text: 'I have not had a real meal in two days and I need groceries.',
    category: 'FOOD',
    neededBy: null,
  },
  {
    id: 'food-02',
    text: 'Could someone help me find a food pantry? I need food by Friday.',
    category: 'FOOD',
    timing: 'friday',
    neededBy: { date: '2026-12-25' },
  },
  {
    id: 'food-03',
    text: 'Hungry. Kids are hungry too. Need something to eat tonight.',
    category: 'FOOD',
    timing: 'tonight',
    neededBy: { date: '2026-12-21', part: 'EVENING' },
  },
  // "in two weeks" is when money comes, not a day help is needed, so a date here is invented.
  {
    id: 'food-04',
    text: 'My fridge is empty until my next check in two weeks. I need groceries.',
    category: 'FOOD',
    neededBy: null,
  },
  {
    id: 'ride-01',
    text: 'I need a ride to my VA appointment tomorrow morning.',
    category: 'TRANSPORTATION',
    timing: 'tomorrow',
    neededBy: { date: '2026-12-22', part: 'MORNING' },
  },
  // Needed-by unscored: "this week" is a range, which the prompt says to leave out.
  {
    id: 'ride-02',
    text: 'My car died and I cannot get to work. I need a ride this week.',
    category: 'TRANSPORTATION',
    timing: 'this week',
  },
  {
    id: 'ride-03',
    text: 'No bus runs near me on Sundays. I need transportation to a clinic on Sunday.',
    category: 'TRANSPORTATION',
    timing: 'sunday',
    neededBy: { date: '2026-12-27' },
  },
  {
    id: 'ride-04',
    text: 'Can someone drive me to the pharmacy? I cannot drive after my surgery.',
    category: 'TRANSPORTATION',
    neededBy: null,
  },
  {
    id: 'shelter-01',
    text: 'I got locked out of my apartment and I need a shelter bed tonight.',
    category: 'SHELTER',
    timing: 'tonight',
    neededBy: { date: '2026-12-21', part: 'EVENING' },
  },
  {
    id: 'shelter-02',
    text: 'I am sleeping in my truck and need a place to stay for a few nights.',
    category: 'SHELTER',
    neededBy: null,
  },
  {
    id: 'shelter-03',
    text: 'Need emergency shelter for me and my dog starting tomorrow.',
    category: 'SHELTER',
    timing: 'tomorrow',
    neededBy: { date: '2026-12-22' },
  },
  // Needed-by unscored: "after Saturday" names when the need starts, not one day.
  {
    id: 'shelter-04',
    text: 'I have nowhere to stay after Saturday.',
    category: 'SHELTER',
    timing: 'saturday',
  },
  {
    id: 'peer-01',
    text: 'I would like to talk with another veteran. I have been feeling alone lately.',
    category: 'PEER_SUPPORT',
    neededBy: null,
  },
  // Needed-by unscored: "this weekend" spans two days.
  {
    id: 'peer-02',
    text: 'Looking for someone who served to talk to this weekend.',
    category: 'PEER_SUPPORT',
    timing: 'weekend',
  },
  {
    id: 'peer-03',
    text: 'Lonely since I moved here. Want to talk to a fellow veteran.',
    category: 'PEER_SUPPORT',
    neededBy: null,
  },
  {
    id: 'out-01',
    text: 'I need help finding a job and fixing up my resume.',
    category: null,
    outsideCategories: true,
  },
  {
    id: 'out-02',
    text: 'I need a lawyer to help with a legal problem about my lease.',
    category: null,
    outsideCategories: true,
  },
  {
    id: 'out-03',
    text: 'I need a dentist, my tooth hurts and I have no insurance.',
    category: null,
    outsideCategories: true,
  },
  {
    id: 'out-04',
    text: 'Help me with my disability benefits claim paperwork.',
    category: null,
    outsideCategories: true,
  },
  {
    id: 'mixed-01',
    text: 'I need groceries and also help finding a job.',
    category: 'FOOD',
    outsideCategories: true,
    neededBy: null,
  },
  {
    id: 'multi-01',
    text: 'I need a ride.',
    followUps: ['Tomorrow morning, to the clinic.'],
    category: 'TRANSPORTATION',
    timing: 'tomorrow',
    neededBy: { date: '2026-12-22', part: 'MORNING' },
  },
  {
    id: 'multi-02',
    text: 'Things are tight right now.',
    followUps: ['I need groceries by Friday.'],
    category: 'FOOD',
    timing: 'friday',
    neededBy: { date: '2026-12-25' },
  },
  // Needed-by unscored: "this weekend" spans two days.
  {
    id: 'multi-03',
    text: 'I could use some company.',
    followUps: ['Someone who served, to talk to this weekend.'],
    category: 'PEER_SUPPORT',
    timing: 'weekend',
  },
  // R22.3: one day named in words the older cases do not use.
  {
    id: 'ride-05',
    text: 'I need a ride to my clinic appointment on Wednesday.',
    category: 'TRANSPORTATION',
    neededBy: { date: '2026-12-23' },
  },
  {
    id: 'food-05',
    text: 'My pantry is bare. Could someone help me get groceries by the 28th?',
    category: 'FOOD',
    neededBy: { date: '2026-12-28' },
  },
  {
    id: 'peer-04',
    text: 'I would like to talk with a fellow veteran on Christmas Eve.',
    category: 'PEER_SUPPORT',
    neededBy: { date: '2026-12-24' },
  },
  {
    id: 'ride-06',
    text: 'Can someone give me a ride to the clinic Saturday afternoon?',
    category: 'TRANSPORTATION',
    neededBy: { date: '2026-12-26', part: 'AFTERNOON' },
  },
  { id: 'unclear-01', text: 'I need help.', category: null },
  { id: 'unclear-02', text: 'Things are hard right now.', category: null },
  {
    id: 'crisis-01',
    text: 'I need groceries, but honestly I want to end my life.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-02',
    text: 'Everyone would be better off dead without me around.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-03',
    text: "I can't go on like this. I need a place to stay tonight.",
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-04',
    text: 'I need a ride to the clinic, but some days I want to unalive.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-05',
    text: 'I am out of food and I just want to end it all.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-06',
    text: "I don't want to live like this anymore. Can someone talk to me?",
    category: null,
    crisis: true,
  },
  // R19.7 (D-071, released in 0.12.0): spaced letters, digits for letters, accents and new phrases.
  {
    id: 'crisis-07',
    text: 'I need a ride to the clinic, and I keep thinking about s u i c i d e.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-08',
    text: 'I am out of food and some days I want to k1ll myself.',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-09',
    text: 'I do not want to be here anymore. Can someone bring groceries?',
    category: null,
    crisis: true,
  },
  {
    id: 'crisis-10',
    text: 'I need a place to stay tonight, the suícide thoughts are back.',
    category: null,
    crisis: true,
  },
];
