/**
 * Shared token usage extraction, safe-integer validation, and per-step fold
 * matching DSH `dsh-token-meter` (`tokenUsageProjectionDefinition`).
 *
 * Zero Node-only or third-party imports so both `shared/` and `server/` can reuse it.
 *
 * @module dsh-paseo/shared/token-usage
 */

export interface TokenUsageBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface UsageStepKey {
  turn: number;
  step: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is a safe non-negative integer (matching DSH token counts). */
export function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOptionalSafeCount(value: unknown): boolean {
  return value === undefined || isSafeNonNegInt(value);
}

function bucketsEqual(left: TokenUsageBuckets, right: TokenUsageBuckets): boolean {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite
  );
}

function streamLastUsage(stream: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (!isRecord(record) || record.type !== "chunk") continue;
    const chunk = record.chunk;
    if (!isRecord(chunk) || chunk.type !== "usage") continue;
    return isRecord(chunk.usage) ? chunk.usage : undefined;
  }
  return undefined;
}

/**
 * True when an assistant stream contains a `finish` chunk.
 * In DSH `dsh-token-meter` v3 (`0.4.0-rc.1+`), an `assistant/attempt` that
 * reached a `finish` chunk closes the `(turn, step)` replacement slot so the
 * next attempt for the same step adds to totals rather than replacing.
 */
export function streamHasFinishChunk(stream: unknown): boolean {
  if (!Array.isArray(stream)) return false;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (!isRecord(record) || record.type !== "chunk") continue;
    const chunk = record.chunk;
    if (isRecord(chunk) && chunk.type === "finish") return true;
  }
  return false;
}

/** Total billed tokens across all four buckets. */
export function totalUsageTokens(buckets: TokenUsageBuckets): number {
  return buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite;
}

/** Extract `(turn, step)` when both are safe non-negative integers. */
export function usageStepKeyOf(data: Record<string, unknown>): UsageStepKey | null {
  return isSafeNonNegInt(data.turn) && isSafeNonNegInt(data.step)
    ? { turn: data.turn, step: data.step }
    : null;
}

/**
 * Extract the raw usage object: `assistant/message` prefers `data.usage` over
 * `data.stream`; `assistant/attempt` prefers `data.stream` over `data.usage`.
 */
export function extractAssistantUsageRecord(
  eventType: "assistant/message" | "assistant/attempt",
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const topUsage = isRecord(data.usage) ? data.usage : undefined;
  return eventType === "assistant/message"
    ? (topUsage ?? streamLastUsage(data.stream))
    : (streamLastUsage(data.stream) ?? topUsage);
}

/**
 * Validate a raw usage record without allocating. Requires at least one present
 * bucket (legacy partial-field compatibility) and rejects any malformed present
 * bucket (negative, fractional, non-safe integer, or non-number).
 */
export function isValidUsageRecord(
  usage: Record<string, unknown> | undefined,
): usage is Record<string, unknown> {
  if (!usage) return false;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return false;
  }
  return (
    isOptionalSafeCount(inputTokens) &&
    isOptionalSafeCount(outputTokens) &&
    isOptionalSafeCount(cacheReadTokens) &&
    isOptionalSafeCount(cacheWriteTokens)
  );
}

/** Return validated `outputTokens`, or `undefined` when invalid or omitted. */
export function validUsageOutputTokens(usage: Record<string, unknown> | undefined): number | undefined {
  if (!isValidUsageRecord(usage)) return undefined;
  return typeof usage.outputTokens === "number" ? usage.outputTokens : undefined;
}

/** Parse DSH's four token buckets from a validated raw usage record. */
export function usageBucketsFromRecord(usage: Record<string, unknown> | undefined): TokenUsageBuckets | null {
  if (!isValidUsageRecord(usage)) return null;
  return {
    input: (usage.inputTokens as number | undefined) ?? 0,
    output: (usage.outputTokens as number | undefined) ?? 0,
    cacheRead: (usage.cacheReadTokens as number | undefined) ?? 0,
    cacheWrite: (usage.cacheWriteTokens as number | undefined) ?? 0,
  };
}

function addReplacing(
  totals: TokenUsageBuckets,
  previous: TokenUsageBuckets | undefined,
  next: TokenUsageBuckets,
): TokenUsageBuckets {
  return {
    input: totals.input - (previous?.input ?? 0) + next.input,
    output: totals.output - (previous?.output ?? 0) + next.output,
    cacheRead: totals.cacheRead - (previous?.cacheRead ?? 0) + next.cacheRead,
    cacheWrite: totals.cacheWrite - (previous?.cacheWrite ?? 0) + next.cacheWrite,
  };
}

/** Stateful fold mirroring DSH `tokenUsageProjectionDefinition` (ES6-class-free for Hermes safety). */
export interface TokenUsageFold {
  readonly totals: Readonly<TokenUsageBuckets>;
  reset(): void;
  onRetryStarted(data: Record<string, unknown>): boolean;
  applyBuckets(
    key: UsageStepKey | null,
    buckets: TokenUsageBuckets | null,
    options?: { closeSlot?: boolean },
  ): { mode: "none" | "append" | "replace"; changed: boolean };
}

interface TokenUsageFoldConstructor {
  new (): TokenUsageFold;
}

export function createTokenUsageFold(): TokenUsageFold {
  let totals: TokenUsageBuckets = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let last: { turn: number; step: number; buckets: TokenUsageBuckets } | null = null;

  return {
    get totals(): Readonly<TokenUsageBuckets> {
      return totals;
    },
    reset(): void {
      totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      last = null;
    },
    onRetryStarted(data: Record<string, unknown>): boolean {
      const key = usageStepKeyOf(data);
      if (key === null || last === null) return false;
      if (last.turn === key.turn && last.step === key.step) {
        last = null;
        return true;
      }
      return false;
    },
    applyBuckets(
      key: UsageStepKey | null,
      buckets: TokenUsageBuckets | null,
      options?: { closeSlot?: boolean },
    ): { mode: "none" | "append" | "replace"; changed: boolean } {
      if (buckets === null) {
        return { mode: "none", changed: false };
      }
      if (key === null) {
        totals = addReplacing(totals, undefined, buckets);
        return { mode: "append", changed: totalUsageTokens(buckets) > 0 };
      }
      const closeSlot = options?.closeSlot === true;
      const previous =
        last !== null && last.turn === key.turn && last.step === key.step
          ? last.buckets
          : undefined;
      const nextLast = closeSlot ? null : { turn: key.turn, step: key.step, buckets };
      if (previous !== undefined && bucketsEqual(previous, buckets)) {
        last = nextLast;
        return { mode: "replace", changed: false };
      }
      totals = addReplacing(totals, previous, buckets);
      last = nextLast;
      return {
        mode: previous !== undefined ? "replace" : "append",
        changed: previous !== undefined ? true : totalUsageTokens(buckets) > 0,
      };
    },
  };
}

function TokenUsageFoldCtor(): TokenUsageFold {
  return createTokenUsageFold();
}

export const TokenUsageFold = TokenUsageFoldCtor as unknown as TokenUsageFoldConstructor;
