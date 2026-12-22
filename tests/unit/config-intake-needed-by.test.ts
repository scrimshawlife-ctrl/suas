/**
 * R22.3 (SUAS-specs 0.15.0, D-092): `SUAS_INTAKE_NEEDED_BY_EXTRACTION` follows the environment
 * rules of `SUAS_CHAT_ASSIST_MODE` (R18.7) and is off by default. R22.17 (0.21.0, D-106):
 * `SUAS_INTAKE_NEEDED_BY_READER` uses no model, so only PRODUCTION refuses it.
 */

import { describe, expect, it } from 'vitest';
import { loadConfig, tryLoadConfig } from '../../src/config/index.js';
import { validEnv } from '../helpers/env.js';

function issuesFor(env: Record<string, string | undefined>): string {
  const result = tryLoadConfig(env);
  expect(result.ok, 'expected configuration to be rejected').toBe(false);
  return result.ok ? '' : result.issues.join('\n');
}

const enabled = { SUAS_INTAKE_NEEDED_BY_EXTRACTION: 'enabled' };

describe('SUAS_INTAKE_NEEDED_BY_EXTRACTION', () => {
  it('defaults to disabled', () => {
    expect(loadConfig(validEnv()).intake).toEqual({
      neededByExtraction: false,
      neededByReader: false,
    });
  });

  it('needs fake or bedrock inference in LOCAL and TEST', () => {
    for (const environment of ['LOCAL', 'TEST']) {
      const env = { SUAS_ENV: environment, ...enabled };
      expect(
        loadConfig(validEnv({ ...env, SUAS_MODEL_INFERENCE_MODE: 'fake' })).intake
          .neededByExtraction,
      ).toBe(true);
      expect(issuesFor(validEnv(env))).toContain(
        `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled in ${environment} requires model inference`,
      );
    }
  });

  it('refuses enabled in STAGING without bedrock', () => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'STAGING', ...enabled }))).toContain(
      'SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled in STAGING requires SUAS_MODEL_INFERENCE_MODE=bedrock',
    );
  });

  it('refuses enabled in PRODUCTION and an unknown value', () => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'PRODUCTION', ...enabled }))).toContain(
      'SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled is forbidden in PRODUCTION',
    );
    expect(issuesFor(validEnv({ SUAS_INTAKE_NEEDED_BY_EXTRACTION: 'on' }))).toContain(
      'SUAS_INTAKE_NEEDED_BY_EXTRACTION="on"',
    );
  });
});

describe('SUAS_INTAKE_NEEDED_BY_READER', () => {
  const reader = { SUAS_INTAKE_NEEDED_BY_READER: 'enabled' };

  it('is allowed in LOCAL, TEST and STAGING with no model inference', () => {
    for (const environment of ['LOCAL', 'TEST', 'STAGING']) {
      const config = loadConfig(validEnv({ SUAS_ENV: environment, ...reader }));
      expect(config.modelInference.mode).toBe('disabled');
      expect(config.intake).toEqual({ neededByExtraction: false, neededByReader: true });
    }
  });

  it('refuses enabled in PRODUCTION and an unknown value', () => {
    expect(issuesFor(validEnv({ SUAS_ENV: 'PRODUCTION', ...reader }))).toContain(
      'SUAS_INTAKE_NEEDED_BY_READER=enabled is forbidden in PRODUCTION',
    );
    expect(issuesFor(validEnv({ SUAS_INTAKE_NEEDED_BY_READER: 'on' }))).toContain(
      'SUAS_INTAKE_NEEDED_BY_READER="on"',
    );
  });
});
