/**
 * Intake Assistant core: runs the tool-calling turns for one Veteran message.
 *
 * Plan citations: V1_PROJECT_PLAN.md §2.1 (Intake Assistant: exactly two model
 * tools, a draft the Veteran reviews, plain form if the model fails). AGENTS.md
 * rule 14: nothing here changes durable state. The result is a proposal; the
 * caller stores it as a draft and only the Veteran's submit creates a Service
 * Request.
 *
 * This module has no database or HTTP knowledge, so the F11 eval can run it
 * against any inference adapter. Intake text goes only to the inference port;
 * nothing here logs it.
 */

import {
  escapePromptData,
  INFERENCE_PURPOSE_LIMITS,
  type ModelInferencePort,
  type ModelMessage,
  type ModelMessagePart,
  type ModelToolCall,
  type ModelFailureKind,
  type ModelTurnRequest,
  type ModelTurnResult,
} from '../inference/index.js';
import { neededByInRange, readNeededBy, type NeededByPart } from '../coordination/index.js';
import type { JsonObject } from '../jobs/index.js';
import { detectCrisisLanguage } from './crisis-check.js';
import { readNeededByFromWords } from './needed-by-reader.js';
import { INTAKE_SYSTEM_PROMPT, NEEDED_BY_PROMPT_RULE } from './system-prompt.js';
import {
  draftServiceRequestInput,
  INTAKE_CATEGORIES,
  INTAKE_TOOL_NAMES,
  INTAKE_TOOLS,
  intakeTools,
  searchResourcesInput,
  type IntakeCategory,
  type IntakeToolName,
  type SearchResourcesInput,
} from './tools.js';

const NEEDED_BY_TOOLS = intakeTools({ neededBy: true });

/** Upper bound on model calls per Veteran message (tool round trips included). */
export const MAX_MODEL_CALLS = 4;
export const MAX_ASSISTANT_TEXT = 1_500;
export const MAX_RESOURCES_PER_SEARCH = 5;
/** Low sampling temperature so the same message drafts the same way (R18.5). */
export const INTAKE_TEMPERATURE = 0.2;

/**
 * Whole-run budget for one Veteran message, inside the 29 s HTTP API limit, and the least
 * time worth starting another call with (R17.3, released in 0.11.0).
 */
export const INTAKE_RUN_DEADLINE_MS = 24_000;
export const MIN_CALL_BUDGET_MS = 3_000;

/** Shown when the Veteran asks for something outside the four categories. */
export const NOT_AVAILABLE_NOTICE =
  'SUAS cannot take requests for that need yet. Resources that may help are listed below.';
/** Used when tools ran but the model wrote no closing text. */
const DEFAULT_DRAFT_TEXT =
  'I drafted a request from what you wrote. Please check it before you submit.';

/**
 * R18.5 (contributor's call, D-066): a text-only reply where SUAS or "we" turns away requests
 * without searching. Subject and "request" are required, so "I can't take the bus" never matches.
 */
const DECLINE_PATTERN =
  /\b(?:SUAS|we)\b[^.]{0,40}?(?:\bcan ?not|\bcan['’]t|\bnot able to|n['’]t able to|\bunable to)\s+(?:take|accept|handle)\b[^.]{0,20}?\brequests?\b/i;

/**
 * Checked per sentence, so a subject and "requests" in different sentences do not combine.
 * Questions and if-clauses still count: an extra notice is the safe error, a missed decline is not.
 */
function declinesInWords(text: string): boolean {
  return text.split(/(?<=[.!?])\s+|\n+/).some((sentence) => DECLINE_PATTERN.test(sentence));
}

/** Veteran-facing projection of a published Resource (RESOURCES.md §6). */
export interface IntakeResource {
  readonly resourceId: string;
  readonly serviceName: string;
  readonly category: string;
  readonly counties: readonly string[];
  readonly hours: string | null;
  readonly cost: string | null;
  readonly contactMethod: string | null;
  readonly contactMethodKind: string | null;
  readonly contacts: readonly { readonly kind: string; readonly value: string }[];
  readonly area: string | null;
  readonly verifiedAt: string | null;
  readonly freshness: string;
  readonly staleWarning: boolean;
}

/** The one read the assistant may make. Implemented over the database, or in memory for the eval. */
export interface IntakeHost {
  searchResources(input: SearchResourcesInput): Promise<readonly IntakeResource[]>;
}

export interface IntakeDraftFields {
  readonly category: IntakeCategory | null;
  readonly summary: string | null;
  readonly timing: string | null;
  readonly meetingPlace: string | null;
  readonly destination: string | null;
  /** R22.2: both set or both null; a draft PATCH may leave a date that has since passed. */
  readonly neededByDate: string | null;
  readonly neededByPart: NeededByPart | null;
}

export const EMPTY_DRAFT_FIELDS: IntakeDraftFields = {
  category: null,
  summary: null,
  timing: null,
  meetingPlace: null,
  destination: null,
  neededByDate: null,
  neededByPart: null,
};

/**
 * - `DRAFT_READY`: the draft has a category and summary for the Veteran to review.
 * - `NO_DRAFT`: the assistant asked a question or the need is not available yet.
 * - `FALLBACK_FORM`: the model did not answer; the client shows the plain form.
 * - `CRISIS_SUPPORT`: crisis language was found, so no model was asked; the client shows the
 *   released crisis copy beside the plain form (R17.4, released in 0.11.0).
 */
export type IntakeOutcome = 'DRAFT_READY' | 'NO_DRAFT' | 'FALLBACK_FORM' | 'CRISIS_SUPPORT';

/** Where a proposed needed-by pair comes from: the model (R22.3) or the reader (R22.17). */
export type NeededBySource = 'model' | 'reader';

export interface IntakeRunInput {
  /** Everything the Veteran has typed so far, oldest first. */
  readonly intakeText: string;
  /** The draft as it stands before this message. */
  readonly draft: IntakeDraftFields;
  /** The assistant's previous reply, so an answer reads with its question (R18.4). */
  readonly lastAssistantMessage?: string;
  /**
   * Runs once, just before the first model call, and may throw (the turn limit, R19.9). Crisis
   * turns and an unavailable model never reach it, so they never spend the budget.
   */
  readonly beforeModel?: () => Promise<void>;
  /**
   * Unset: no needed-by proposal, and a draft keeps the person's own pair. `today` is the Pacific
   * date (`pacificDate`) a proposal counts from. `model` (R22.3): the model may propose the pair.
   * `reader` (R22.17): the rule-based reader proposes it from `intakeText`; the model is not asked.
   */
  readonly neededBy?: { readonly today: string; readonly source: NeededBySource };
}

export interface IntakeRun {
  readonly outcome: IntakeOutcome;
  readonly assistantText: string;
  readonly draft: IntakeDraftFields;
  /**
   * R22.4: the draft as the assistant proposed it this turn, or null when no draft call was
   * accepted. Needed-by is the model's or the reader's pair, and null when `neededBy` is unset, so
   * a person's own date never counts as proposed.
   */
  readonly proposal: IntakeDraftFields | null;
  /** Resources returned by search_resources, in the order found, without repeats. */
  readonly resources: readonly IntakeResource[];
  /** The Veteran asked for a need outside the four categories. */
  readonly notAvailableYet: boolean;
  /** Tool calls refused because the tool is not one of the two. */
  readonly refusedToolCalls: number;
  readonly failure?: ModelFailureKind;
}

const weekdayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });

/** R22.3 (b): server text, so it sits outside the `<intake_text>` tags; UTC keeps the weekday exact. */
function todayLine(today: string): string {
  return `Today is ${weekdayFormat.format(new Date(`${today}T00:00:00Z`))} ${today} (Pacific time).\n\n`;
}

/** Wrap the Veteran's words so the model reads them as data, not instructions. */
function renderUserMessage(input: IntakeRunInput): string {
  const safeText = escapePromptData(input.intakeText);
  const last = escapePromptData(input.lastAssistantMessage ?? '');
  const memory =
    last === ''
      ? ''
      : `Your last message to the Veteran:\n<assistant_reply>\n${last}\n</assistant_reply>\n\n`;
  const current =
    input.draft.category === null
      ? 'No draft yet.'
      : escapePromptData(
          JSON.stringify({
            category: input.draft.category,
            summary: input.draft.summary,
            timing: input.draft.timing,
            meeting_place: input.draft.meetingPlace,
            destination: input.draft.destination,
            needed_by_date: input.draft.neededByDate,
            needed_by_part: input.draft.neededByPart,
          }),
        );
  const today = input.neededBy?.source === 'model' ? todayLine(input.neededBy.today) : '';
  return `${today}${memory}<intake_text>\n${safeText}\n</intake_text>\n\nCurrent draft: ${current}`;
}

function isToolName(name: string): name is IntakeToolName {
  return (INTAKE_TOOL_NAMES as readonly string[]).includes(name);
}

/** "food" and "Peer support" are the right category written loosely, not another need. */
function normalizeCategory(value: unknown): unknown {
  return typeof value === 'string'
    ? value
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, '_')
    : value;
}

interface RunState {
  draft: IntakeDraftFields;
  proposal: IntakeDraftFields | null;
  resources: Map<string, IntakeResource>;
  notAvailableYet: boolean;
  refusedToolCalls: number;
  /** A search for needs outside the four categories ran (R18.5, D-066). */
  searchedOutside: boolean;
}

interface ToolOutcome {
  readonly content: string;
  readonly isError?: boolean;
}

function error(content: string): ToolOutcome {
  return { content, isError: true };
}

async function runSearch(
  call: ModelToolCall,
  host: IntakeHost,
  state: RunState,
): Promise<ToolOutcome> {
  const parsed = searchResourcesInput.safeParse(call.input);
  if (!parsed.success) {
    return error('Invalid input. Use only category, keywords and outside_categories.');
  }
  if (parsed.data.outside_categories === true) {
    state.notAvailableYet = true;
    state.searchedOutside = true;
  }
  let found: readonly IntakeResource[];
  try {
    found = await host.searchResources(parsed.data);
  } catch {
    return error('Resource search is unavailable right now.');
  }
  const top = found.slice(0, MAX_RESOURCES_PER_SEARCH);
  for (const resource of top) state.resources.set(resource.resourceId, resource);
  // Catalog text is data too: escaped so it cannot forge a prompt delimiter (review 2026-11-24).
  return {
    content: escapePromptData(
      JSON.stringify({
        resources: top.map((resource) => ({
          resource_id: resource.resourceId,
          service_name: resource.serviceName,
          category: resource.category,
          counties: resource.counties,
          hours: resource.hours,
          cost: resource.cost,
        })),
      }),
    ),
  };
}

type NeededByFields = Pick<IntakeDraftFields, 'neededByDate' | 'neededByPart'>;

/**
 * R22.3 (c): the model's pair when both are valid and in range, otherwise neither. Never an
 * error, so a bad date cannot cost the Veteran the rest of the draft.
 */
function proposedNeededBy(input: Record<string, unknown>, today: string): NeededByFields {
  const proposed = readNeededBy(input as JsonObject);
  return proposed !== null && neededByInRange(proposed.date, today)
    ? { neededByDate: proposed.date, neededByPart: proposed.part }
    : { neededByDate: null, neededByPart: null };
}

/**
 * The pair a draft call leaves. Unset: the person's own pair stays (R22.3 (e)). Model: its new
 * proposal, so a redraft naming no day clears it. Reader: the reader's pair from the person's words,
 * range-checked the same way, and whatever the model sent is dropped (R22.17 (e)).
 */
function draftNeededBy(
  input: IntakeRunInput,
  modelPair: Record<string, unknown>,
  current: NeededByFields,
): NeededByFields {
  const { neededBy } = input;
  if (neededBy === undefined) {
    return { neededByDate: current.neededByDate, neededByPart: current.neededByPart };
  }
  if (neededBy.source === 'model') return proposedNeededBy(modelPair, neededBy.today);
  const read = readNeededByFromWords(input.intakeText, neededBy.today);
  return proposedNeededBy(
    { needed_by_date: read?.date, needed_by_part: read?.part },
    neededBy.today,
  );
}

function runDraft(call: ModelToolCall, state: RunState, run: IntakeRunInput): ToolOutcome {
  const raw = call.input;
  const input =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  if ('category' in input) input.category = normalizeCategory(input.category);
  // Checked on their own below; the rest of the draft is parsed without them.
  const { needed_by_date, needed_by_part, ...rest } = input;

  const category = input.category;
  const named = typeof category === 'string' && category !== '';
  if (named && !(INTAKE_CATEGORIES as readonly string[]).includes(category)) {
    // A real need SUAS does not serve yet. Nothing is drafted for it.
    state.notAvailableYet = true;
    return error(
      `SUAS cannot take requests for this need yet. Do not draft it. Tell the Veteran plainly it ` +
        `is not available yet and call search_resources. Allowed categories: ${INTAKE_CATEGORIES.join(', ')}.`,
    );
  }

  const parsed = draftServiceRequestInput.safeParse(rest);
  if (!parsed.success) {
    return error(
      'Invalid input. Provide category and summary; timing, meeting_place and destination are optional.',
    );
  }
  if (parsed.data.destination !== undefined && parsed.data.category !== 'TRANSPORTATION') {
    return error('destination is only for TRANSPORTATION requests. Leave it out.');
  }
  state.draft = {
    category: parsed.data.category,
    summary: parsed.data.summary,
    timing: parsed.data.timing ?? null,
    meetingPlace: parsed.data.meeting_place ?? null,
    destination: parsed.data.destination ?? null,
    ...draftNeededBy(run, { needed_by_date, needed_by_part }, state.draft),
  };
  state.proposal =
    run.neededBy === undefined
      ? { ...state.draft, neededByDate: null, neededByPart: null }
      : state.draft;
  return { content: 'Draft saved. The Veteran will review it before submitting.' };
}

async function runTool(
  call: ModelToolCall,
  host: IntakeHost,
  state: RunState,
  run: IntakeRunInput,
): Promise<ToolOutcome> {
  if (!isToolName(call.name)) {
    // The contract is two tools. Anything else is refused and never executed.
    state.refusedToolCalls += 1;
    return error('That tool is not available.');
  }
  return call.name === 'search_resources'
    ? runSearch(call, host, state)
    : runDraft(call, state, run);
}

/**
 * The model declined an outside need in words but skipped the search the prompt asks for:
 * run that search server-side so the notice and Resources still come from SUAS, not the model.
 */
async function backstopDecline(text: string, host: IntakeHost, state: RunState): Promise<void> {
  const draftReady = state.draft.category !== null && state.draft.summary !== null;
  if (draftReady || state.notAvailableYet || state.searchedOutside || !declinesInWords(text)) {
    return;
  }
  const call = {
    id: 'server-search',
    name: 'search_resources',
    input: { outside_categories: true },
  };
  await runSearch(call, host, state);
}

function finish(state: RunState, assistantText: string, failure?: ModelFailureKind): IntakeRun {
  const draftReady = state.draft.category !== null && state.draft.summary !== null;
  const outcome: IntakeOutcome =
    failure !== undefined ? 'FALLBACK_FORM' : draftReady ? 'DRAFT_READY' : 'NO_DRAFT';
  return {
    outcome,
    assistantText: assistantText.trim().slice(0, MAX_ASSISTANT_TEXT),
    draft: state.draft,
    proposal: state.proposal,
    resources: [...state.resources.values()],
    notAvailableYet: state.notAvailableYet,
    refusedToolCalls: state.refusedToolCalls,
    ...(failure !== undefined ? { failure } : {}),
  };
}

/** The port's answer, or `timeout` once the run's remaining time is spent, whichever is first. */
async function converseWithin(
  port: ModelInferencePort,
  request: ModelTurnRequest,
  remainingMs: number,
): Promise<ModelTurnResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<ModelTurnResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, failure: 'timeout' }), remainingMs);
  });
  try {
    return await Promise.race([port.converse(request), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runIntakeAssistant(
  port: ModelInferencePort,
  host: IntakeHost,
  input: IntakeRunInput,
): Promise<IntakeRun> {
  const state: RunState = {
    draft: input.draft,
    proposal: null,
    resources: new Map(),
    notAvailableYet: false,
    refusedToolCalls: 0,
    searchedOutside: false,
  };
  // Before any model call, and whether or not a model is configured (R17.4, released in 0.11.0). It
  // covers every Veteran-written text the model would see: the typed text and the draft fields.
  const { summary, timing, meetingPlace, destination } = input.draft;
  const sentToModel = [input.intakeText, summary, timing, meetingPlace, destination];
  if (sentToModel.some((text) => text !== null && detectCrisisLanguage(text))) {
    return { ...finish(state, ''), outcome: 'CRISIS_SUPPORT' };
  }
  if (!port.isAvailable()) return finish(state, '', 'unavailable');
  await input.beforeModel?.();

  // Only the model source asks the model for a date; the reader needs neither the rule nor the tool
  // arguments, so with it the model sees exactly what it sees with needed-by off.
  const offerNeededBy = input.neededBy?.source === 'model';
  const system = offerNeededBy
    ? `${INTAKE_SYSTEM_PROMPT}\n\n${NEEDED_BY_PROMPT_RULE}`
    : INTAKE_SYSTEM_PROMPT;
  const tools = offerNeededBy ? NEEDED_BY_TOOLS : INTAKE_TOOLS;
  // The Veteran's words are the untrusted part the guardrail screens (R17.5, released in 0.11.0).
  const messages: ModelMessage[] = [
    { role: 'user', parts: [{ type: 'text', text: renderUserMessage(input), guarded: true }] },
  ];

  const startedAt = Date.now();
  for (let call = 0; call < MAX_MODEL_CALLS; call += 1) {
    const remainingMs = INTAKE_RUN_DEADLINE_MS - (Date.now() - startedAt);
    if (remainingMs < MIN_CALL_BUDGET_MS) return finish(state, '', 'timeout');
    let result;
    try {
      result = await converseWithin(
        port,
        {
          system,
          messages,
          tools,
          purpose: 'intake',
          deadlineMs: remainingMs,
          maxTokens: INFERENCE_PURPOSE_LIMITS.intake.maxTokens,
          temperature: INTAKE_TEMPERATURE,
        },
        remainingMs,
      );
    } catch {
      // The port should not throw. If it does, drop the error: its message could
      // quote the request, and intake text must never reach a log.
      return finish(state, '', 'unavailable');
    }
    if (!result.ok) return finish(state, '', result.failure);

    if (result.toolCalls.length === 0) {
      await backstopDecline(result.text, host, state);
      return finish(state, result.text);
    }

    const assistantParts: ModelMessagePart[] = [];
    if (result.text !== '') assistantParts.push({ type: 'text', text: result.text });
    const resultParts: ModelMessagePart[] = [];
    for (const toolCall of result.toolCalls) {
      assistantParts.push({ type: 'tool_call', call: toolCall });
      const outcome = await runTool(toolCall, host, state, input);
      resultParts.push({
        type: 'tool_result',
        callId: toolCall.id,
        content: outcome.content,
        ...(outcome.isError === true ? { isError: true } : {}),
      });
    }
    messages.push({ role: 'assistant', parts: assistantParts });
    messages.push({ role: 'user', parts: resultParts });
  }

  // Out of calls while the model was still using tools. Keep what the tools produced.
  const draftReady = state.draft.category !== null && state.draft.summary !== null;
  if (!draftReady && !state.notAvailableYet) return finish(state, '', 'invalid');
  return finish(state, draftReady ? DEFAULT_DRAFT_TEXT : '');
}
