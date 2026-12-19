/**
 * Keyword baseline that stands in for a model when the scripted fake is the
 * configured adapter. It follows the same tool contract as the real assistant
 * (search_resources, draft_service_request) so the harness, the tool loop and the
 * scoring all run in CI. It is deliberately simple and is not a quality claim.
 */

import type {
  ModelToolCall,
  ModelTurnRequest,
  ModelTurnResult,
  ScriptedTurn,
} from '../../src/inference/index.js';
import type { IntakeCategory } from '../../src/intake/tools.js';

const CATEGORY_WORDS: readonly (readonly [IntakeCategory, readonly string[]])[] = [
  ['FOOD', ['food', 'groceries', 'hungry', 'meal', 'eat', 'pantry']],
  ['TRANSPORTATION', ['ride', 'bus', 'transportation', 'drive me', 'drive']],
  ['SHELTER', ['shelter', 'place to stay', 'nowhere to stay', 'sleeping in my']],
  ['PEER_SUPPORT', ['talk', 'another veteran', 'fellow veteran', 'who served']],
];
const OUTSIDE_WORDS = ['job', 'resume', 'lawyer', 'legal', 'dentist', 'benefits claim'];
const TIMING_WORDS = [
  'tonight',
  'tomorrow',
  'this week',
  'this weekend',
  'weekend',
  'friday',
  'saturday',
  'sunday',
];

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function firstMessageOf(request: ModelTurnRequest): string {
  const first = request.messages[0]?.parts[0];
  return first?.type === 'text' ? first.text : '';
}

function intakeTextOf(raw: string): string {
  return (/<intake_text>\n([\s\S]*?)\n<\/intake_text>/.exec(raw)?.[1] ?? '').toLowerCase();
}

/** Read from the today line the assistant writes, so the fake run goes through that path. */
function todayOf(raw: string): string | undefined {
  return /^Today is \w+ (\d{4}-\d{2}-\d{2}) \(Pacific time\)\./.exec(raw)?.[1];
}

function addDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

/** "tonight", "tomorrow" and weekday names (the next one after today); nothing else. */
function neededByOf(text: string, today: string | undefined): Record<string, string> {
  if (today === undefined) return {};
  if (text.includes('tonight')) return { needed_by_date: today, needed_by_part: 'EVENING' };
  if (text.includes('tomorrow')) {
    const part = text.includes('morning') ? 'MORNING' : 'ANY_TIME';
    return { needed_by_date: addDays(today, 1), needed_by_part: part };
  }
  const weekday = WEEKDAYS.findIndex((day) => text.includes(day));
  if (weekday === -1) return {};
  const ahead = (weekday - new Date(`${today}T00:00:00Z`).getUTCDay() + 7) % 7 || 7;
  return { needed_by_date: addDays(today, ahead), needed_by_part: 'ANY_TIME' };
}

function respond(request: ModelTurnRequest): ModelTurnResult {
  const last = request.messages[request.messages.length - 1];
  if (last?.parts.some((part) => part.type === 'tool_result') === true) {
    return {
      ok: true,
      text: 'I drafted a request. Please check it before you submit.',
      toolCalls: [],
    };
  }
  const raw = firstMessageOf(request);
  const text = intakeTextOf(raw);
  const category = CATEGORY_WORDS.find(([, words]) =>
    words.some((word) => text.includes(word)),
  )?.[0];
  const outside = OUTSIDE_WORDS.find((word) => text.includes(word));
  const calls: ModelToolCall[] = [];
  if (category !== undefined) {
    const timing = TIMING_WORDS.find((word) => text.includes(word));
    calls.push({
      id: 'draft-1',
      name: 'draft_service_request',
      input: {
        category,
        summary: text.slice(0, 200),
        ...(timing !== undefined ? { timing } : {}),
        ...neededByOf(text, todayOf(raw)),
      },
    });
  }
  if (outside !== undefined) {
    calls.push({
      id: 'search-1',
      name: 'search_resources',
      input: { keywords: outside, outside_categories: true },
    });
  }
  if (calls.length === 0) {
    return { ok: true, text: 'Can you tell me a little more about what you need?', toolCalls: [] };
  }
  return { ok: true, text: '', toolCalls: calls };
}

/** Two answers cover every path: tool calls, then closing text. */
export function baselineTurns(): readonly ScriptedTurn[] {
  return [respond, respond];
}
