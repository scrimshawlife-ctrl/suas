/**
 * Eval harness (V1_PROJECT_PLAN.md F11): a suite is a list of synthetic cases, a
 * way to run one case against the configured inference adapter, and a score per
 * case. The runner aggregates and prints; it never gates (gates are undecided,
 * plan §8 item 13).
 * Each report also carries run metrics (latency p50/p95, model calls, token sums,
 * `<think` reasoning leaks) taken by wrapping the case's port; they hold no content.
 *
 * Adding a suite (for example Resource extraction):
 *   1. Put synthetic cases (no real people or real organizations' private data)
 *      under `eval/<suite>/`.
 *   2. Export a `defineSuite({...})` from `eval/<suite>/suite.ts`.
 *   3. Add it to the array in `eval/suites.ts`.
 *   `npm run eval` then runs it.
 *
 * Adapters. With `SUAS_MODEL_INFERENCE_MODE=fake` the context holds a
 * fresh `ScriptedModelInference` per case. Before each case the runner queues
 * `suite.scriptedTurns(case)` on it, so the fake answers like a simple baseline
 * and the harness runs end to end in CI. Those scores check the harness and the
 * scoring; they say nothing about a model. With `bedrock` the real adapter runs
 * and `scriptedTurns` is ignored.
 */

import {
  ScriptedModelInference,
  type ModelInferencePort,
  type ScriptedTurn,
} from '../src/inference/index.js';

export interface EvalContext {
  /** A fresh scripted fake per case, or the one real adapter. */
  readonly inference: ModelInferencePort;
}

/** Builds the adapter for one case. The runner calls it once per case. */
export type InferenceFactory = () => ModelInferencePort;

/**
 * One case's result. Each metric is a number from 0 to 1, or null when the metric
 * does not apply to this case (it is then left out of that metric's mean).
 */
export interface CaseScore {
  readonly id: string;
  readonly metrics: Readonly<Record<string, number | null>>;
}

export interface EvalSuite<TCase extends { readonly id: string }> {
  readonly name: string;
  readonly description: string;
  readonly cases: readonly TCase[];
  /** The prompt this suite scores, printed with its report (R18.5, released in SUAS-specs 0.11.0). */
  readonly promptVersion?: string;
  /** Fake-adapter answer for a case. Ignored when the real adapter is configured. */
  scriptedTurns?(testCase: TCase): readonly ScriptedTurn[];
  runCase(testCase: TCase, context: EvalContext): Promise<CaseScore>;
}

/** A suite with its case type erased, so suites of different case types share one list. */
export interface RunnableSuite {
  readonly name: string;
  readonly description: string;
  run(makeInference: InferenceFactory): Promise<SuiteReport>;
}

/** Keeps a suite's case type checked, then erases it for `eval/suites.ts`. */
export function defineSuite<TCase extends { readonly id: string }>(
  suite: EvalSuite<TCase>,
): RunnableSuite {
  return {
    name: suite.name,
    description: suite.description,
    run: (makeInference) => runSuite(suite, makeInference),
  };
}

export interface SuiteReport {
  readonly suite: string;
  readonly description: string;
  readonly prompt_version?: string;
  readonly cases: number;
  /** Mean per metric over the cases it applied to. */
  readonly metrics: Readonly<Record<string, { readonly mean: number; readonly applied: number }>>;
  /** R18.6 (contributor's call, D-066): ids of the cases that scored 0, per metric with any. */
  readonly failures: Readonly<Record<string, readonly string[]>>;
  /** Cases that threw instead of scoring. A thrown case counts as a harness defect. */
  readonly errors: readonly { readonly id: string; readonly message: string }[];
  /** Nearest-rank percentiles of each case's wall-clock `runCase` time, in ms to 0.1. */
  readonly latency_ms_p50: number;
  readonly latency_ms_p95: number;
  readonly model_calls: number;
  /** Summed provider token counts; 0 for adapters that report none (the scripted fake). */
  readonly input_tokens: number;
  readonly output_tokens: number;
  /** Answers whose text holds a `<think` block, which should never reach a Veteran. */
  readonly reasoning_leak_count: number;
}

/** What one suite run measured besides its scores. */
export interface RunStats {
  readonly latenciesMs: readonly number[];
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningLeaks: number;
}

/** Nearest-rank percentile: the smallest value with at least p% of values at or below it. */
export function nearestRank(values: readonly number[], percent: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percent / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

const toTenthMs = (ms: number): number => Math.round(ms * 10) / 10;

/**
 * R17.x (contributor's call, D-064): an opening or closing think, thinking or reasoning tag, in
 * any case and with spaces after the bracket or slash, marks reasoning that reached the answer.
 */
export const REASONING_LEAK = /<\s*\/?\s*(?:think(?:ing)?|reasoning)\b/i;

type MutableStats = { -readonly [K in Exclude<keyof RunStats, 'latenciesMs'>]: number };

/** Wraps a port so every call, its token usage and any reasoning leak is counted in `stats`. */
function countingPort(port: ModelInferencePort, stats: MutableStats): ModelInferencePort {
  return {
    implementation: port.implementation,
    isAvailable: () => port.isAvailable(),
    async converse(request) {
      stats.modelCalls += 1;
      const result = await port.converse(request);
      if (result.ok) {
        stats.inputTokens += result.usage?.inputTokens ?? 0;
        stats.outputTokens += result.usage?.outputTokens ?? 0;
        if (REASONING_LEAK.test(result.text)) stats.reasoningLeaks += 1;
      }
      return result;
    },
  };
}

export function aggregate(
  suite: { readonly name: string; readonly description: string; readonly promptVersion?: string },
  scores: readonly CaseScore[],
  errors: SuiteReport['errors'],
  stats: RunStats,
): SuiteReport {
  const sums = new Map<string, { total: number; applied: number; failed: string[] }>();
  for (const score of scores) {
    for (const [metric, value] of Object.entries(score.metrics)) {
      const entry = sums.get(metric) ?? { total: 0, applied: 0, failed: [] };
      if (value !== null) {
        entry.total += value;
        entry.applied += 1;
        if (value === 0) entry.failed.push(score.id);
      }
      sums.set(metric, entry);
    }
  }
  const metrics: Record<string, { mean: number; applied: number }> = {};
  const failures: Record<string, string[]> = {};
  for (const [metric, { total, applied, failed }] of [...sums.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    metrics[metric] = { mean: applied === 0 ? 0 : total / applied, applied };
    if (failed.length > 0) failures[metric] = failed;
  }
  return {
    suite: suite.name,
    description: suite.description,
    ...(suite.promptVersion !== undefined ? { prompt_version: suite.promptVersion } : {}),
    cases: scores.length + errors.length,
    metrics,
    failures,
    errors,
    latency_ms_p50: toTenthMs(nearestRank(stats.latenciesMs, 50)),
    latency_ms_p95: toTenthMs(nearestRank(stats.latenciesMs, 95)),
    model_calls: stats.modelCalls,
    input_tokens: stats.inputTokens,
    output_tokens: stats.outputTokens,
    reasoning_leak_count: stats.reasoningLeaks,
  };
}

/** `now` is a test seam for the latency clock. */
export async function runSuite<TCase extends { readonly id: string }>(
  suite: EvalSuite<TCase>,
  makeInference: InferenceFactory,
  now: () => number = () => performance.now(),
): Promise<SuiteReport> {
  const scores: CaseScore[] = [];
  const errors: { id: string; message: string }[] = [];
  const latenciesMs: number[] = [];
  const stats: MutableStats = { modelCalls: 0, inputTokens: 0, outputTokens: 0, reasoningLeaks: 0 };
  for (const testCase of suite.cases) {
    const raw = makeInference();
    if (raw instanceof ScriptedModelInference && suite.scriptedTurns !== undefined) {
      raw.enqueue(...suite.scriptedTurns(testCase));
    }
    const inference = countingPort(raw, stats);
    const started = now();
    try {
      scores.push(await suite.runCase(testCase, { inference }));
    } catch (error) {
      // Only the case id and error class are kept: messages may quote case text.
      errors.push({ id: testCase.id, message: error instanceof Error ? error.name : 'error' });
    } finally {
      latenciesMs.push(now() - started);
    }
  }
  return aggregate(suite, scores, errors, { ...stats, latenciesMs });
}

export function formatReport(reports: readonly SuiteReport[], implementation: string): string {
  const lines = [`inference adapter: ${implementation}`];
  if (implementation === 'scripted-fake') {
    lines.push('(scripted fake: scores check the harness, not a model)');
  }
  for (const report of reports) {
    lines.push('', `${report.suite}: ${report.cases} cases. ${report.description}`);
    if (report.prompt_version !== undefined) lines.push(`  prompt: ${report.prompt_version}`);
    for (const [metric, { mean, applied }] of Object.entries(report.metrics)) {
      lines.push(`  ${metric.padEnd(34)} ${(mean * 100).toFixed(1).padStart(5)}%  (${applied})`);
    }
    const row = (label: string, value: string) => `  ${label.padEnd(34)} ${value}`;
    lines.push(
      row('latency_ms p50 / p95', `${report.latency_ms_p50} / ${report.latency_ms_p95}`),
      row('model_calls', String(report.model_calls)),
      row('input_tokens / output_tokens', `${report.input_tokens} / ${report.output_tokens}`),
      row('reasoning_leak_count (<think)', String(report.reasoning_leak_count)),
    );
    for (const [metric, ids] of Object.entries(report.failures)) {
      lines.push(`  FAIL ${metric}: ${ids.join(', ')}`);
    }
    for (const error of report.errors) lines.push(`  ERROR ${error.id}: ${error.message}`);
  }
  return lines.join('\n');
}
