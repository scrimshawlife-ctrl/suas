/**
 * Per-Veteran limit on Intake Assistant turns that reach the model (R19.9, D-073,
 * released in SUAS-specs 0.12.0).
 * Shared with the job worker so it prunes the same window. API.md §14 allows the 429.
 */
export const INTAKE_TURN_RATE_LIMIT = {
  bucket: 'intake.turn.hourly',
  limit: 30,
  windowSeconds: 3_600,
};
