/**
 * Fixed rate-limit windows for tests. src/auth/rate-limit.ts counts each bucket in windows that
 * start at whole multiples of their length since the epoch, on the database clock. A burst that
 * crosses a boundary is counted in two windows and rightly gets a fresh budget halfway, so a test
 * that expects the refusal flakes. Tests wait here before such a burst. No imports, so the web
 * e2e suite shares it.
 */

/** Margin each side of a boundary, for the time between reading the clock and the first attempt. */
export const BOUNDARY_SLACK_MS = 1_000;

/**
 * Milliseconds to wait from `nowMs` so a burst lasting up to `burstMs` runs inside one window of
 * `windowSeconds`: 0 when the current window has room, otherwise until just past the boundary.
 */
export function msUntilBurstFits(nowMs: number, windowSeconds: number, burstMs: number): number {
  const windowMs = windowSeconds * 1000;
  if (burstMs + 2 * BOUNDARY_SLACK_MS >= windowMs) {
    throw new RangeError(
      `A ${String(burstMs)} ms burst cannot fit a ${String(windowSeconds)} s window.`,
    );
  }
  const elapsedMs = nowMs % windowMs;
  if (elapsedMs < BOUNDARY_SLACK_MS) return BOUNDARY_SLACK_MS - elapsedMs;
  const leftMs = windowMs - elapsedMs;
  return leftMs > burstMs + BOUNDARY_SLACK_MS ? 0 : leftMs + BOUNDARY_SLACK_MS;
}

/** The database clock in epoch milliseconds, the clock the counters use. */
export const DB_CLOCK_MS_SQL =
  'SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms';

/** Sleeps as long as `msUntilBurstFits` says. */
export async function waitForBurstWindow(
  nowMs: number,
  windowSeconds: number,
  burstMs: number,
): Promise<void> {
  const waitMs = msUntilBurstFits(nowMs, windowSeconds, burstMs);
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
}
