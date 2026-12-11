/**
 * One native-driver phase clock per animation profile, shared by every mounted
 * consumer of that profile.
 *
 * The plugin used to start one `Animated.loop` per animated mark (sweep, ring,
 * spin, pulse). With several rows running at once that is one native animation
 * loop per row per profile — N loops, N timers on the UI thread, N phases. This
 * module keeps a single `Animated.Value` in `[0, 1)` per profile instead: the
 * first consumer starts it, the last one stops it, and every consumer
 * interpolates the shared phase, so marks stay in phase with each other and the
 * loop count is bounded by the number of profiles (four) instead of rows.
 *
 * Pausing is the consumers' decision: each one calls `useNativeClock` with an
 * `enabled` flag that already folds in its own activity and `app-active`, so the
 * clock stops when the app is backgrounded, when the last row leaves the screen,
 * and while a row is still measuring. A single `Animated.timing` in a native
 * loop runs entirely on the native side (`Animated.loop` hands `iterations: -1`
 * to the native animation), so there is no JavaScript wake-up per cycle.
 * `Animated.sequence` is deliberately not used: a sequence cannot be hoisted to
 * the native loop and re-arms from JS every segment.
 *
 * Pausing keeps the phase in a wall-clock anchor, so a linear profile resumes
 * where it stopped instead of jumping to 0°. A profile with a custom easing
 * curve restarts at 0 after a pause: the curve is not monotonic, so only the
 * backgrounded moments are affected and no one can see the restart. A profile
 * may also carry a start delay (the sweep's original 120ms) so the first
 * consumer raises the animation on the same beat the old per-row loop did.
 *
 * Everything degrades to `null` when the host does not expose `Animated`
 * (offline Node harnesses, minimal stubs). Consumers already render a static
 * mark in that case.
 *
 * @module dsh-paseo/client/shared-native-clock
 */
import { useEffect, useRef, useState } from "react";
import { Animated, Easing } from "react-native";
import { getIndicatorSteps } from "./stream-reveal";

export interface NativeClockProfile {
  /** Full cycle duration in milliseconds. */
  readonly periodMs: number;
  /**
   * Native easing curve. Omitted for the linear phase profiles (ring, spin,
   * sweep): those can resume mid-cycle. A custom curve (pulse) restarts at 0
   * after a pause because its phase cannot be inverted while it runs.
   */
  readonly easing?: (progress: number) => number;
  /**
   * Delay before a *fresh* cycle starts (the sweep's 120ms lead-in). Resuming
   * from a frozen phase is immediate, like the old per-row loop's restart.
   */
  readonly startDelayMs?: number;
}

export interface NativeClockHandle {
  readonly value: Animated.Value;
  release(): void;
}

interface ChannelState {
  readonly value: Animated.Value;
  readonly periodMs: number;
  readonly easing: ((progress: number) => number) | undefined;
  readonly startDelayMs: number;
  loop: { start(): void; stop(): void } | null;
  partial: { start(callback?: (result?: { finished?: boolean }) => void): void; stop(): void } | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  refs: number;
  running: boolean;
  /** Phase the next start resumes from (linear profiles only). */
  frozenPhase: number;
  /** Wall-clock instant that corresponds to phase 0 of the current run. */
  anchorMs: number;
}

const channels = new Map<string, ChannelState>();

function canAnimate(): boolean {
  return (
    typeof Animated?.Value === "function" &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated?.timing === "function" &&
    typeof Animated?.loop === "function"
  );
}

/**
 * Quantize an easing curve onto Paseo's official 30Hz indicator step grid
 * (`INDICATOR_STEP_MS = 1000 / 30`). This aligns indicator phase positions with
 * the host's 30Hz step grid and preserves exact endpoints (`0` and `1`) for
 * seamless loops (note: React Native's frame driver still samples the table at
 * its native tick cadence, so actual power savings should be measured on device).
 */
export function quantizeIndicatorEasing(
  baseEasing: ((progress: number) => number) | undefined,
  durationMs: number,
): (progress: number) => number {
  const steps = getIndicatorSteps(durationMs);
  const base =
    baseEasing ??
    (typeof Easing?.linear === "function" ? Easing.linear : (progress: number) => progress);
  return (progress: number) => {
    if (progress <= 0) return base(0);
    if (progress >= 1) return base(1);
    return base(Math.floor(progress * steps) / steps);
  };
}

function makeLoop(channel: ChannelState): { start(): void; stop(): void } {
  const timing = Animated.timing(channel.value, {
    toValue: 1,
    duration: channel.periodMs,
    easing: quantizeIndicatorEasing(channel.easing, channel.periodMs),
    useNativeDriver: true,
  });
  return Animated.loop(timing);
}

/** Current phase of a running linear channel, in `[0, 1)`. */
function phaseAt(channel: ChannelState, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - channel.anchorMs);
  return (elapsed / channel.periodMs) % 1;
}

/** Run one cycle from 0 on the native loop, re-anchored at the handover instant. */
function startLoopFromZero(channel: ChannelState): void {
  channel.anchorMs = Date.now();
  channel.value.setValue(0);
  channel.loop = makeLoop(channel);
  channel.loop.start();
}

function beginChannel(channel: ChannelState): void {
  const phase = channel.easing === undefined ? channel.frozenPhase : 0;
  channel.frozenPhase = 0;
  if (phase <= 0.0001) {
    startLoopFromZero(channel);
    return;
  }
  // Resume mid-cycle without a speed jump: finish the remainder of this cycle
  // from the frozen phase, then hand over to the native loop from 0.
  channel.anchorMs = Date.now() - phase * channel.periodMs;
  channel.value.setValue(phase);
  const remainingMs = Math.max(1, Math.round((1 - phase) * channel.periodMs));
  const timing = Animated.timing(channel.value, {
    toValue: 1,
    duration: remainingMs,
    easing: quantizeIndicatorEasing(undefined, remainingMs),
    useNativeDriver: true,
  });
  const partial = timing as unknown as ChannelState["partial"];
  if (partial === null || typeof partial !== "object" || typeof partial.start !== "function") {
    // Minimal `Animated` stub (offline harnesses): restart the cycle instead.
    startLoopFromZero(channel);
    return;
  }
  channel.partial = partial;
  partial.start((result) => {
    // Ignore stale callbacks from an already-replaced or stopped partial run.
    if (channel.partial !== partial) return;
    channel.partial = null;
    if (!channel.running || result?.finished === false) return;
    startLoopFromZero(channel);
  });
}

function startChannel(channel: ChannelState): void {
  if (channel.running) return;
  channel.running = true;
  // A fresh cycle keeps the profile's lead-in (sweep); a resumed one restarts
  // immediately, as the old per-row loop did once its 120ms lead-in had passed.
  if (channel.startDelayMs > 0 && channel.frozenPhase <= 0.0001) {
    channel.startTimer = setTimeout(() => {
      channel.startTimer = null;
      if (!channel.running) return;
      beginChannel(channel);
    }, channel.startDelayMs);
    return;
  }
  beginChannel(channel);
}

function stopChannel(channel: ChannelState): void {
  if (!channel.running) return;
  channel.running = false;
  const wasPendingLeadIn = channel.startTimer !== null;
  if (channel.startTimer !== null) {
    clearTimeout(channel.startTimer);
    channel.startTimer = null;
  }
  if (wasPendingLeadIn) {
    // Stopped before the lead-in delay fired: nothing has moved yet, so freeze at 0.
    channel.frozenPhase = 0;
  } else if (channel.easing === undefined) {
    channel.frozenPhase = phaseAt(channel, Date.now());
  } else {
    channel.frozenPhase = 0;
  }
  if (channel.partial !== null) {
    channel.partial.stop();
    channel.partial = null;
  }
  if (channel.loop !== null) {
    channel.loop.stop();
    channel.loop = null;
  }
}

/**
 * The phase value a new consumer should start on, or `null` when no clock for
 * `key` has been created yet. Reading it during render lets a mark that mounts
 * while the animation is already running join the shared phase in its first
 * frame instead of painting one static frame first.
 */
export function peekNativeClockValue(key: string): Animated.Value | null {
  if (!canAnimate()) return null;
  return channels.get(key)?.value ?? null;
}

/**
 * Start sharing a phase clock, or join the one already running for `key`.
 * Returns `null` when the host has no `Animated`; callers render statically.
 */
export function acquireNativeClock(key: string, profile: NativeClockProfile): NativeClockHandle | null {
  if (!canAnimate()) return null;
  let channel = channels.get(key);
  if (channel === undefined) {
    channel = {
      value: new Animated.Value(0),
      periodMs: Math.max(1, profile.periodMs),
      easing: profile.easing,
      startDelayMs: Math.max(0, profile.startDelayMs ?? 0),
      loop: null,
      partial: null,
      startTimer: null,
      refs: 0,
      running: false,
      frozenPhase: 0,
      anchorMs: Date.now(),
    };
    channels.set(key, channel);
  }
  channel.refs += 1;
  if (!channel.running) startChannel(channel);
  let released = false;
  return {
    value: channel.value,
    release() {
      if (released) return;
      released = true;
      channel.refs = Math.max(0, channel.refs - 1);
      if (channel.refs === 0) stopChannel(channel);
    },
  };
}

/**
 * Subscribe a component to the shared clock for `key` while `enabled` is true.
 *
 * `enabled` must already fold in the consumer's own visibility and `app-active`
 * (`0 活跃行或后台时立即 stop`). The phase value is `null` before the first
 * acquire and whenever the clock is unavailable, so the caller's render can fall
 * back to a static mark the same way it does on web/harness stubs.
 */
export function useNativeClock(
  enabled: boolean,
  key: string,
  profile: NativeClockProfile,
): Animated.Value | null {
  const [value, setValue] = useState<Animated.Value | null>(() =>
    enabled ? peekNativeClockValue(key) : null,
  );
  const profileRef = useRef<NativeClockProfile>(profile);
  profileRef.current = profile;

  useEffect(() => {
    if (!enabled) {
      setValue((previous) => (previous === null ? previous : null));
      return;
    }
    const handle = acquireNativeClock(key, profileRef.current);
    setValue(handle === null ? null : handle.value);
    return () => {
      if (handle !== null) handle.release();
    };
  }, [enabled, key]);

  return enabled ? value : null;
}

/** Test-only: drop every channel so an isolated harness starts from zero. */
export function resetNativeClocksForTests(): void {
  for (const channel of channels.values()) stopChannel(channel);
  channels.clear();
}
