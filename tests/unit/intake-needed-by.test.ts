/**
 * R22.3 (SUAS-specs 0.15.0, D-092): the Intake Assistant may propose a needed-by date and part
 * of day. A bad proposal is dropped without failing the draft; with the setting off, the tool
 * offers neither argument and anything the model sends is dropped.
 */

import { describe, expect, it } from 'vitest';
import {
  ScriptedModelInference,
  type ModelToolCall,
  type ModelTurnResult,
} from '../../src/inference/index.js';
import {
  EMPTY_DRAFT_FIELDS,
  runIntakeAssistant,
  type IntakeDraftFields,
  type IntakeHost,
} from '../../src/intake/assistant.js';
import { NEEDED_BY_PROMPT_RULE } from '../../src/intake/system-prompt.js';
import { INTAKE_TOOLS, intakeTools } from '../../src/intake/tools.js';

const TODAY = '2026-12-21'; // a Monday
const noResources: IntakeHost = { searchResources: () => Promise.resolve([]) };
const calls = (...toolCalls: ModelToolCall[]): ModelTurnResult => ({
  ok: true,
  text: '',
  toolCalls,
});
const say = (text: string): ModelTurnResult => ({ ok: true, text, toolCalls: [] });
const draftCall = (input: Record<string, unknown>): ModelToolCall => ({
  id: 'c1',
  name: 'draft_service_request',
  input: { category: 'FOOD', summary: 'Groceries', ...input },
});

/** One scripted draft call, then a closing reply; `today` unset means the setting is off. */
async function draftWith(
  input: Record<string, unknown>,
  options: { today?: string; draft?: IntakeDraftFields } = {},
) {
  const model = new ScriptedModelInference().enqueue(calls(draftCall(input)), say('Drafted.'));
  const run = await runIntakeAssistant(model, noResources, {
    intakeText: 'I need groceries on Thursday morning.',
    draft: options.draft ?? EMPTY_DRAFT_FIELDS,
    ...(options.today !== undefined
      ? { neededBy: { today: options.today, source: 'model' as const } }
      : {}),
  });
  return { run, model };
}

function draftProperties(tools: ReturnType<typeof intakeTools>): Record<string, unknown> {
  const draft = tools.find((tool) => tool.name === 'draft_service_request');
  return draft?.inputSchema.properties as Record<string, unknown>;
}

describe('needed-by proposals with the setting enabled', () => {
  it('proposes needed-by when enabled', async () => {
    const { run, model } = await draftWith(
      { needed_by_date: '2026-12-24', needed_by_part: 'MORNING' },
      { today: TODAY },
    );
    expect(run.outcome).toBe('DRAFT_READY');
    expect(run.draft).toMatchObject({ neededByDate: '2026-12-24', neededByPart: 'MORNING' });
    expect(run.proposal).toEqual(run.draft);
    const request = model.requests()[0];
    expect(request?.system).toContain(NEEDED_BY_PROMPT_RULE);
    expect(request?.tools.map((tool) => tool.name)).toEqual([
      'search_resources',
      'draft_service_request',
    ]);
    expect(draftProperties(request?.tools ?? [])).toHaveProperty('needed_by_date');
  });

  it.each([
    ['a past date', { needed_by_date: '2026-12-20', needed_by_part: 'MORNING' }],
    ['a date past 14 days', { needed_by_date: '2027-01-05', needed_by_part: 'EVENING' }],
    ['a part without a date', { needed_by_part: 'AFTERNOON' }],
    ['a date without a part', { needed_by_date: '2026-12-24' }],
    ['a day that does not exist', { needed_by_date: '2026-02-30', needed_by_part: 'MORNING' }],
    ['an unknown part', { needed_by_date: '2026-12-24', needed_by_part: 'NOON' }],
  ])('drops %s and keeps the draft', async (_label, neededBy) => {
    const { run } = await draftWith(neededBy, { today: TODAY });
    expect(run.outcome).toBe('DRAFT_READY');
    expect(run.draft).toMatchObject({
      category: 'FOOD',
      summary: 'Groceries',
      neededByDate: null,
      neededByPart: null,
    });
  });

  it('clears an earlier date when a re-draft names none', async () => {
    const { run } = await draftWith(
      {},
      {
        today: TODAY,
        draft: {
          ...EMPTY_DRAFT_FIELDS,
          category: 'FOOD',
          summary: 'Groceries',
          neededByDate: '2026-12-24',
          neededByPart: 'MORNING',
        },
      },
    );
    expect(run.draft).toMatchObject({ neededByDate: null, neededByPart: null });
  });

  it('puts the today line before the Veteran text, outside the tags', async () => {
    const { model } = await draftWith({}, { today: TODAY });
    const part = model.requests()[0]?.messages[0]?.parts[0];
    const prompt = part?.type === 'text' ? part.text : '';
    const today = prompt.indexOf('Today is Monday 2026-12-21 (Pacific time).');
    expect(today).toBeGreaterThanOrEqual(0);
    expect(today).toBeLessThan(prompt.indexOf('<intake_text>'));
  });
});

describe('needed-by with the setting disabled', () => {
  it('offers no needed-by arguments and drops a value the model sends anyway', async () => {
    const { run, model } = await draftWith({
      needed_by_date: '2026-12-24',
      needed_by_part: 'MORNING',
    });
    const request = model.requests()[0];
    expect(draftProperties(request?.tools ?? [])).not.toHaveProperty('needed_by_date');
    expect(draftProperties(request?.tools ?? [])).not.toHaveProperty('needed_by_part');
    expect(request?.system).not.toContain(NEEDED_BY_PROMPT_RULE);
    expect(run.outcome).toBe('DRAFT_READY');
    expect(run.draft).toMatchObject({ neededByDate: null, neededByPart: null });
  });

  it('keeps INTAKE_TOOLS as the disabled tool list', () => {
    expect(INTAKE_TOOLS).toEqual(intakeTools({ neededBy: false }));
    expect(intakeTools({ neededBy: true })).toHaveLength(2);
  });
});
