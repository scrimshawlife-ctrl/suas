/**
 * The needed-by reader (R22.17, SUAS-specs 0.21.0, D-106): fixed rules, no model, that read the
 * person's own words on an Intake Assistant draft and propose a needed-by date and part for them
 * to confirm. It never invents: anything it cannot read for certain gives `null`.
 */

import type { NeededByPart } from '../coordination/index.js';

/** A proposed needed-by pair: `date` is `YYYY-MM-DD` in America/Los_Angeles. */
export interface ReadNeededBy {
  readonly date: string;
  readonly part: NeededByPart;
}

/**
 * Reads `intakeText` (the person's messages joined by blank lines, newest last) against `today`
 * (`YYYY-MM-DD`, Pacific) and returns the proposed pair, or `null`. The caller range-checks it.
 */
export function readNeededBy(intakeText: string, today: string): ReadNeededBy | null {
  void intakeText;
  void today;
  throw new Error('readNeededBy is not implemented yet');
}
