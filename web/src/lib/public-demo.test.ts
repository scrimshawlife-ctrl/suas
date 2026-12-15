import { describe, expect, it } from 'vitest';
import { isPublicDemoBuild } from './public-demo';

describe('public demo flag', () => {
  it('treats only VITE_SUAS_PUBLIC_DEMO=enabled as a demo build', () => {
    expect(isPublicDemoBuild('enabled')).toBe(true);
    for (const value of ['true', '1', '', 'ENABLED', 'disabled', undefined]) {
      expect(isPublicDemoBuild(value)).toBe(false);
    }
  });
});
