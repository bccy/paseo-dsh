/**
 * One 100 ms ticker for every live thinking-duration badge in the app.
 *
 * The badge used to own a `setInterval` per streaming thinking row. With a few
 * agents thinking at once that is one timer per row, all waking the JS thread on
 * the same 100 ms cadence for the same text. The cadence is the display
 * resolution of `formatThinkingDuration` (tenths of a second), so it cannot be
 * lowered without changing the rendered digits; it can be shared.
 *
 * The interval only exists while at least one subscriber is attached. Callers
 * subscribe only while their row is live (growing/streaming and app-active), so
 * backgrounding the app or settling the row naturally drains the ticker to zero
 * timers.
 *
 * @module dsh-paseo/client/shared-duration-ticker
 */

/** Display resolution of `formatThinkingDuration` (tenths of a second). */
export const DURATION_TICK_MS = 100;

type DurationTickListener = () => void;

const listeners = new Set<DurationTickListener>();
let interval: ReturnType<typeof setInterval> | null = null;

function fire(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch (error) {
      // A subscriber that throws must not starve the others; the row's own
      // effect guards its state, so this is a defensive boundary only.
      console.warn("[dsh-paseo] duration tick listener failed", error);
    }
  }
}

/**
 * Join the shared ticker. Returns an unsubscribe function; the interval is
 * created on the first subscriber and cleared on the last one.
 */
export function subscribeDurationTick(listener: DurationTickListener): () => void {
  listeners.add(listener);
  if (interval === null) interval = setInterval(fire, DURATION_TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && interval !== null) {
      clearInterval(interval);
      interval = null;
    }
  };
}

/** Number of attached subscribers (test-only). */
export function durationTickListenerCount(): number {
  return listeners.size;
}

/** Test-only: drop subscribers and the interval between isolated harness runs. */
export function resetDurationTickerForTests(): void {
  listeners.clear();
  if (interval !== null) {
    clearInterval(interval);
    interval = null;
  }
}
