/**
 * Native Paseo 0.19 turn and session metrics for the DSH provider.
 *
 * Formatting mirrors Paseo's built-in adapters (`providers/metrics.ts` and
 * `providers/turn-metrics.ts`) so DSH turn/session stats match Claude, OMP,
 * Pi, and OpenCode verbatim in the Turn stats sheet and Context Window card.
 * Unmeasured quantities are omitted rather than guessed.
 *
 * @module dsh-paseo/server/metrics
 */
import type { ProviderMetric } from "@getpaseo/plugin/server/provider";
import { LOCALE, metricsLabels, type Locale, type MetricsCopy } from "./locale";
import {
  streamHasFinishChunk,
  TokenUsageFold,
  usageBucketsFromRecord,
  usageStepKeyOf,
  type TokenUsageBuckets,
} from "../shared/token-usage";

const MAX_PLAUSIBLE_TOKENS_PER_SECOND = 3000;
const MIN_SPEED_DECODE_MS = 50;
const CACHE_HIT_OK_PERCENT = 50;

export type TimeInterval = readonly [start: number, end: number];

export type MeasuredTokens = TokenUsageBuckets;

export interface MeasuredStep {
  turn?: number;
  step?: number;
  model: string | null;
  tokens: MeasuredTokens | null;
  /** Full model request window (`completedAt - startedAt`) when observed live. */
  modelMs: number | null;
  /** First-token wait (`firstTokenAt - startedAt`) when observed live. */
  ttftMs: number | null;
  /** Decode window (`completedAt - firstTokenAt`), used for tok/s. */
  decodeMs: number | null;
}

export interface SessionMetricTotals {
  input: number;
  output: number;
  cache: number;
  cacheWrite: number;
  turns: number;
  steps: number;
}

/** Extract DSH's per-step token buckets from an `assistant/message` or `assistant/attempt` usage record. */
export function measuredTokensFromUsage(usage: Record<string, unknown> | undefined): MeasuredTokens | null {
  return usageBucketsFromRecord(usage);
}

export function formatMetricDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms > 0 && ms < 50) return "<0.1s";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatMetricTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const count = Math.round(tokens);
  if (count < 1000) return String(count);
  const tenthsOfThousands = Math.round(count / 100);
  if (tenthsOfThousands < 10_000) return `${(tenthsOfThousands / 10).toFixed(1)}K`;
  return `${(Math.round(count / 100_000) / 10).toFixed(1)}M`;
}

export function formatTokenPair(input: number, output: number): string {
  return `${formatMetricTokens(input)} ↑ · ${formatMetricTokens(output)} ↓`;
}

export function formatMetricRate(tokensPerSecond: number): string | null {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond > MAX_PLAUSIBLE_TOKENS_PER_SECOND) {
    return null;
  }
  const rounded = Math.round(tokensPerSecond);
  return rounded > 0 ? `~${rounded} tok/s` : null;
}

export function computeCacheHitPercent(tokens: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number | null {
  const counts = [tokens.input, tokens.cacheRead, tokens.cacheWrite];
  if (counts.some((count) => !Number.isFinite(count) || count < 0)) return null;
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return prompt > 0 ? Math.round((tokens.cacheRead / prompt) * 100) : null;
}

export function mergeTimeIntervals(intervals: readonly TimeInterval[]): [number, number][] {
  const ordered = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .slice()
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of ordered) {
    const current = merged[merged.length - 1];
    if (current && start <= current[1]) {
      current[1] = Math.max(current[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function metric(label: string, value: string | null): ProviderMetric[] {
  return value ? [{ label, value }] : [];
}

function durationMetric(label: string, ms: number | null): ProviderMetric[] {
  return metric(label, ms === null ? null : formatMetricDuration(ms));
}

function tokensMetric(tokens: { input: number; output: number }, label: string): ProviderMetric[] {
  if (tokens.input + tokens.output <= 0) return [];
  return [{ label, value: formatTokenPair(tokens.input, tokens.output) }];
}

function cacheMetric(
  tokens: { input: number; cacheRead: number; cacheWrite: number },
  label: string,
): ProviderMetric[] {
  const percent = computeCacheHitPercent(tokens);
  if (percent === null) return [];
  return [
    {
      label,
      value: `${percent}%`,
      ...(percent >= CACHE_HIT_OK_PERCENT ? { tone: "ok" as const } : {}),
    },
  ];
}

function sumAll(values: readonly (number | null)[]): number | null {
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isFinite(value) || value < 0) return null;
    total += value;
  }
  return total;
}

function averageSpeed(steps: readonly MeasuredStep[]): string | null {
  let outputTokens = 0;
  let decodeMs = 0;
  for (const step of steps) {
    if (
      step.tokens &&
      step.tokens.output > 0 &&
      step.decodeMs !== null &&
      step.decodeMs >= MIN_SPEED_DECODE_MS
    ) {
      outputTokens += step.tokens.output;
      decodeMs += step.decodeMs;
    }
  }
  if (outputTokens <= 0 || decodeMs < MIN_SPEED_DECODE_MS) return null;
  return formatMetricRate(outputTokens / (decodeMs / 1000));
}

/**
 * Measures one DSH turn — either live (using wall-clock ms for turn/tool spans)
 * or during transcript replay (using DSH's durable `event.time` timestamps).
 */
export class DshTurnMeter {
  #startedAt: number | null = null;
  #steps: MeasuredStep[] = [];
  #stepIndices = new Map<string, number>();
  #usageFold = new TokenUsageFold();
  #toolStarts = new Map<string, number>();
  #toolIntervals: TimeInterval[] = [];
  #toolCalls = 0;

  begin(startedAt: number | null): void {
    this.reset();
    this.#startedAt = startedAt !== null && Number.isFinite(startedAt) ? startedAt : null;
  }

  reset(): void {
    this.#startedAt = null;
    this.#steps = [];
    this.#stepIndices.clear();
    this.#usageFold.reset();
    this.#toolStarts.clear();
    this.#toolIntervals = [];
    this.#toolCalls = 0;
  }

  recordRetryStarted(data: Record<string, unknown>): void {
    this.#usageFold.onRetryStarted(data);
  }

  recordAttempt(data: Record<string, unknown>, tokens: MeasuredTokens | null): void {
    if (tokens === null) return;
    this.#usageFold.applyBuckets(usageStepKeyOf(data), tokens, {
      closeSlot: streamHasFinishChunk(data.stream),
    });
  }

  recordStep(step: MeasuredStep): void {
    const key = usageStepKeyOf({ turn: step.turn, step: step.step });
    if (key !== null) {
      const mapKey = `${key.turn}:${key.step}`;
      const existingIndex = this.#stepIndices.get(mapKey);
      if (existingIndex !== undefined) {
        this.#steps[existingIndex] = step;
      } else {
        this.#stepIndices.set(mapKey, this.#steps.length);
        this.#steps.push(step);
      }
    } else {
      this.#steps.push(step);
    }
    if (step.tokens !== null) {
      this.#usageFold.applyBuckets(key, step.tokens);
    }
  }

  toolStarted(callId: string, at: number | null): void {
    if (at !== null && Number.isFinite(at)) {
      this.#toolStarts.set(callId, at);
    }
  }

  toolEnded(callId: string, at: number | null): void {
    this.#toolCalls += 1;
    const started = this.#toolStarts.get(callId);
    if (started === undefined) return;
    this.#toolStarts.delete(callId);
    if (at !== null && Number.isFinite(at) && at >= started) {
      this.#toolIntervals.push([started, at]);
    }
  }

  /**
   * Build the completed turn's `ProviderMetric[]` list and clear the meter.
   *
   * `fallbackModel` should be passed for live turns (current route model) and
   * omitted/`null` for replayed turns so historical turns never borrow a newer
   * session model.
   */
  finish(
    endedAt: number | null,
    fallbackModel: string | null = null,
    locale: Locale = LOCALE,
  ): ProviderMetric[] {
    const steps = this.#steps;
    const startedAt = this.#startedAt;
    const toolCalls = this.#toolCalls;
    const tokens =
      steps.length > 0 && steps.every((step) => step.tokens !== null)
        ? { ...this.#usageFold.totals }
        : null;
    const toolMs =
      this.#toolIntervals.length === 0
        ? null
        : mergeTimeIntervals(this.#toolIntervals).reduce((sum, [s, e]) => sum + (e - s), 0);
    this.reset();

    if (steps.length === 0 && toolCalls === 0) return [];

    const labels: MetricsCopy = metricsLabels(locale);
    const lastModel = [...steps].reverse().find((s) => s.model)?.model ?? fallbackModel;
    const modelMs = sumAll(steps.map((s) => s.modelMs));
    const ttftTotal = sumAll(steps.map((s) => s.ttftMs));
    const elapsedMs =
      startedAt !== null && endedAt !== null && Number.isFinite(endedAt) && endedAt >= startedAt
        ? endedAt - startedAt
        : null;

    return [
      ...metric(labels.model, lastModel),
      ...metric(labels.speed, averageSpeed(steps)),
      ...durationMetric(labels.elapsed, elapsedMs),
      ...durationMetric(labels.modelTime, modelMs),
      ...(toolMs !== null && toolMs > 0 ? durationMetric(labels.toolTime, toolMs) : []),
      ...durationMetric(
        steps.length === 1 ? labels.ttft : labels.averageTtft,
        ttftTotal === null ? null : ttftTotal / steps.length,
      ),
      ...(steps.length > 1 ? [{ label: labels.steps, value: String(steps.length) }] : []),
      ...(toolCalls > 0 ? [{ label: labels.toolCalls, value: String(toolCalls) }] : []),
      ...(tokens ? [...tokensMetric(tokens, labels.tokens), ...cacheMetric(tokens, labels.cache)] : []),
    ];
  }
}

/**
 * Build session-level metrics shown in Paseo's Context Window details card.
 *
 * Uses `Cache (last reply)` when a recent reply had prompt tokens, matching
 * Paseo's built-in OMP/Pi convention (a session-wide ratio blends prompts from
 * before and after compactions), and falls back to session totals otherwise.
 */
export function buildSessionMetrics(
  totals: SessionMetricTotals,
  lastReplyTokens: MeasuredTokens | null,
  locale: Locale = LOCALE,
): ProviderMetric[] {
  const labels = metricsLabels(locale);
  const cache = lastReplyTokens
    ? cacheMetric(lastReplyTokens, labels.cacheLastReply)
    : cacheMetric(
        { input: totals.input, cacheRead: totals.cache, cacheWrite: totals.cacheWrite },
        labels.cache,
      );
  return [
    ...tokensMetric({ input: totals.input, output: totals.output }, labels.tokens),
    ...cache,
    ...(totals.turns > 0 ? [{ label: labels.turns, value: String(totals.turns) }] : []),
    ...(totals.steps > 0 ? [{ label: labels.steps, value: String(totals.steps) }] : []),
  ];
}
