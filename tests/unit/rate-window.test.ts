import { describe, expect, it } from 'vitest';
import { msUntilBurstFits } from '../helpers/rate-window.js';

const FIFTEEN_MINUTES = 900;
const BURST_MS = 30_000;
const at = (time: string) => Date.parse(`2026-12-14T${time}Z`);

describe('msUntilBurstFits', () => {
  // PR #396 shard 1: the fourth code request ran at 21:45:00, in a new 15-minute window.
  it('waits past the boundary a burst starting just before it would cross', () => {
    expect(msUntilBurstFits(at('21:44:58'), FIFTEEN_MINUTES, BURST_MS)).toBe(3_000);
  });

  it('waits out the slack when the clock is exactly on a boundary', () => {
    expect(msUntilBurstFits(at('21:45:00'), FIFTEEN_MINUTES, BURST_MS)).toBe(1_000);
  });

  it('waits out the rest of the slack just after a boundary', () => {
    expect(msUntilBurstFits(at('21:45:00.400'), FIFTEEN_MINUTES, BURST_MS)).toBe(600);
  });

  it('does not wait once the slack has passed and the window has room', () => {
    expect(msUntilBurstFits(at('21:45:01'), FIFTEEN_MINUTES, BURST_MS)).toBe(0);
    expect(msUntilBurstFits(at('21:52:30'), FIFTEEN_MINUTES, BURST_MS)).toBe(0);
  });

  it('needs the burst and the slack to end before the boundary', () => {
    expect(msUntilBurstFits(at('21:59:28.999'), FIFTEEN_MINUTES, BURST_MS)).toBe(0);
    expect(msUntilBurstFits(at('21:59:29'), FIFTEEN_MINUTES, BURST_MS)).toBe(32_000);
  });

  it('uses the window it is given: a minute, and a UTC day', () => {
    expect(msUntilBurstFits(at('12:00:45'), 60, 15_000)).toBe(16_000);
    expect(msUntilBurstFits(at('12:00:40'), 60, 15_000)).toBe(0);
    expect(msUntilBurstFits(at('23:59:50'), 86_400, BURST_MS)).toBe(11_000);
    expect(msUntilBurstFits(at('21:44:58'), 86_400, BURST_MS)).toBe(0);
  });

  it('refuses a burst that no window can hold', () => {
    expect(() => msUntilBurstFits(at('12:00:00'), 60, 59_000)).toThrow(RangeError);
  });
});
