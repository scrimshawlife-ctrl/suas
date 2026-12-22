/**
 * Helper-side chat assistance (R18.7, released in SUAS-specs 0.11.0): `-c chatAssist=true`
 * sets SUAS_CHAT_ASSIST_MODE=enabled on the API only, and only beside modelInference=bedrock.
 * Needed-by extraction (R22.3, SUAS-specs 0.15.0) follows the same rules with
 * `-c intakeNeededBy=true` and SUAS_INTAKE_NEEDED_BY_EXTRACTION. The needed-by reader (R22.17,
 * 0.21.0) uses no model: `-c intakeNeededByReader=true` sets SUAS_INTAKE_NEEDED_BY_READER alone.
 */

import { describe, expect, it } from 'vitest';
import { tryLoadConfig } from '../../src/config/index.js';
import { synthesize, validationEnv, type Synthesized } from './helpers.js';

type Resource = { Type: string; Properties?: Record<string, any> };
const variablesOf = (t: Synthesized['backend'], handler: string): Record<string, unknown> => {
  const resources = Object.values(t.toJSON().Resources as Record<string, Resource>);
  const fn = resources.find(
    (r) => r.Type === 'AWS::Lambda::Function' && r.Properties?.Handler === handler,
  );
  return fn?.Properties?.Environment.Variables;
};

const BEDROCK = { modelInference: 'bedrock', bedrockModelId: 'qwen.qwen3-32b-v1:0' };

describe('chat assist', () => {
  it('adds no SUAS_CHAT_ASSIST_MODE by default or with bedrock alone', () => {
    for (const context of [{}, BEDROCK]) {
      expect(variablesOf(synthesize(context).backend, 'run.sh')).not.toHaveProperty(
        'SUAS_CHAT_ASSIST_MODE',
      );
    }
  });

  it('enables it on the API, not the job worker, with modelInference=bedrock', async () => {
    const { backend } = synthesize({ ...BEDROCK, chatAssist: 'true' });
    expect(variablesOf(backend, 'run.sh')).toMatchObject({
      SUAS_CHAT_ASSIST_MODE: 'enabled',
      SUAS_MODEL_INFERENCE_MODE: 'bedrock',
    });
    expect(variablesOf(backend, 'job-worker.handler')).not.toHaveProperty('SUAS_CHAT_ASSIST_MODE');
    // The API's real startup check accepts the synthesized environment.
    const json = backend.toJSON();
    const resources = { ...json.Resources, ...(json.Parameters ?? {}) };
    const result = tryLoadConfig(await validationEnv(variablesOf(backend, 'run.sh'), resources));
    expect(result.ok ? [] : result.issues).toEqual([]);
    if (result.ok) expect(result.config.chatAssist.mode).toBe('enabled');
  });

  it('refuses chatAssist=true without modelInference=bedrock, and values other than true/false', () => {
    expect(() => synthesize({ chatAssist: 'true' })).toThrow(
      /chatAssist=true.*modelInference=bedrock/,
    );
    expect(() => synthesize({ ...BEDROCK, chatAssist: 'yes' })).toThrow(/true or false/);
  });
});

describe('intake needed-by extraction', () => {
  it('adds no SUAS_INTAKE_NEEDED_BY_EXTRACTION by default or with bedrock alone', () => {
    for (const context of [{}, BEDROCK]) {
      expect(variablesOf(synthesize(context).backend, 'run.sh')).not.toHaveProperty(
        'SUAS_INTAKE_NEEDED_BY_EXTRACTION',
      );
    }
  });

  it('enables it on the API, not the job worker, with modelInference=bedrock', async () => {
    const { backend } = synthesize({ ...BEDROCK, intakeNeededBy: 'true' });
    expect(variablesOf(backend, 'run.sh')).toMatchObject({
      SUAS_INTAKE_NEEDED_BY_EXTRACTION: 'enabled',
      SUAS_MODEL_INFERENCE_MODE: 'bedrock',
    });
    expect(variablesOf(backend, 'job-worker.handler')).not.toHaveProperty(
      'SUAS_INTAKE_NEEDED_BY_EXTRACTION',
    );
    // The API's real startup check accepts the synthesized environment.
    const json = backend.toJSON();
    const resources = { ...json.Resources, ...(json.Parameters ?? {}) };
    const result = tryLoadConfig(await validationEnv(variablesOf(backend, 'run.sh'), resources));
    expect(result.ok ? [] : result.issues).toEqual([]);
    if (result.ok) expect(result.config.intake.neededByExtraction).toBe(true);
  });

  it('refuses intakeNeededBy=true without modelInference=bedrock, and values other than true/false', () => {
    expect(() => synthesize({ intakeNeededBy: 'true' })).toThrow(
      /intakeNeededBy=true.*modelInference=bedrock/,
    );
    expect(() => synthesize({ ...BEDROCK, intakeNeededBy: 'yes' })).toThrow(/true or false/);
  });
});

describe('intake needed-by reader', () => {
  it('adds no SUAS_INTAKE_NEEDED_BY_READER by default', () => {
    expect(variablesOf(synthesize({}).backend, 'run.sh')).not.toHaveProperty(
      'SUAS_INTAKE_NEEDED_BY_READER',
    );
  });

  it('enables it on the API alone, with no model inference', async () => {
    const { backend } = synthesize({ intakeNeededByReader: 'true' });
    expect(variablesOf(backend, 'run.sh')).toMatchObject({
      SUAS_INTAKE_NEEDED_BY_READER: 'enabled',
    });
    expect(variablesOf(backend, 'run.sh')).not.toHaveProperty(
      'SUAS_MODEL_INFERENCE_RELAY_FUNCTION',
    );
    expect(variablesOf(backend, 'job-worker.handler')).not.toHaveProperty(
      'SUAS_INTAKE_NEEDED_BY_READER',
    );
    // The API's real startup check accepts the synthesized environment.
    const json = backend.toJSON();
    const resources = { ...json.Resources, ...(json.Parameters ?? {}) };
    const result = tryLoadConfig(await validationEnv(variablesOf(backend, 'run.sh'), resources));
    expect(result.ok ? [] : result.issues).toEqual([]);
    if (result.ok) expect(result.config.intake.neededByReader).toBe(true);
  });

  it('refuses values other than true/false', () => {
    expect(() => synthesize({ intakeNeededByReader: 'yes' })).toThrow(/true or false/);
  });
});
