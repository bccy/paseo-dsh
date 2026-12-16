import { useEffect, useRef, useState } from "react";
import { Animated, Easing } from "react-native";
import { nativeFrameTime, subscribeNativeFrames } from "./native-frames";

export interface NativeClockProfile {
  /** Full cycle duration in milliseconds. */
  readonly periodMs: number;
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

type NativeLoopMode = "unit" | "pulse" | "fallback";

interface ChannelState {
  readonly value: Animated.Value;
  readonly periodMs: number;
  readonly easing: ((progress: number) => number) | undefined;
  readonly startDelayMs: number;
  unsubscribe: (() => void) | null;
  nativeAnim: Animated.CompositeAnimation | null;
  nativeStartedAt: number | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  refs: number;
  frozenPhase: number;
}

const channels = new Map<string, ChannelState>();

function linearEasing(progress: number): number {
  return progress;
}

function resolveLinearEasing(): (progress: number) => number {
  const candidate = (Easing as unknown as { linear?: unknown } | undefined)?.linear;
  return typeof candidate === "function" ? (candidate as (progress: number) => number) : linearEasing;
}

function evalPhase(channel: ChannelState, phase: number): number {
  return channel.easing ? channel.easing(phase) : phase;
}

function canAnimate(): boolean {
  return (
    typeof Animated?.Value === "function" &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated.Value.prototype?.setValue === "function"
  );
}

function resolveNativeLoopMode(easing: ((progress: number) => number) | undefined): NativeLoopMode {
  if (typeof Animated?.timing !== "function" || typeof Animated?.loop !== "function") {
    return "fallback";
  }
  if (easing === undefined) return "unit";
  try {
    const atStart = easing(0);
    const atMid = easing(0.5);
    const atEnd = easing(1);
    if (Math.abs(atStart) < 1e-4 && Math.abs(atEnd - 1) < 1e-4) {
      return "unit";
    }
    if (
      typeof Animated.sequence === "function" &&
      Math.abs(atStart) < 1e-4 &&
      Math.abs(atMid - 1) < 1e-4 &&
      Math.abs(atEnd) < 1e-4
    ) {
      return "pulse";
    }
  } catch {
    return "fallback";
  }
  return "fallback";
}

function buildUnitLoop(channel: ChannelState): Animated.CompositeAnimation {
  const effectiveEasing = channel.easing ?? resolveLinearEasing();
  return Animated.loop(
    Animated.timing(channel.value, {
      toValue: 1,
      duration: channel.periodMs,
      easing: effectiveEasing,
      useNativeDriver: true,
    }),
  );
}

function buildPulseLoop(channel: ChannelState): Animated.CompositeAnimation {
  const easing = channel.easing!;
  const halfDuration = Math.max(1, Math.round(channel.periodMs / 2));
  const up = Animated.timing(channel.value, {
    toValue: 1,
    duration: halfDuration,
    easing: (u) => easing(u * 0.5),
    useNativeDriver: true,
  });
  const down = Animated.timing(channel.value, {
    toValue: 0,
    duration: Math.max(1, channel.periodMs - halfDuration),
    easing: (u) => 1 - easing(0.5 + u * 0.5),
    useNativeDriver: true,
  });
  return Animated.loop(Animated.sequence([up, down]));
}

function startNativeLoopNow(channel: ChannelState, mode: "unit" | "pulse"): void {
  channel.frozenPhase = 0;
  channel.value.setValue(evalPhase(channel, 0));
  channel.nativeStartedAt = nativeFrameTime();
  const loop = mode === "pulse" ? buildPulseLoop(channel) : buildUnitLoop(channel);
  channel.nativeAnim = loop;
  loop.start();
}

function beginNativeChannel(channel: ChannelState, mode: "unit" | "pulse"): void {
  const phase = channel.frozenPhase;
  if (phase <= 0.0001 || phase >= 0.9999) {
    startNativeLoopNow(channel, mode);
    return;
  }

  channel.value.setValue(evalPhase(channel, phase));
  channel.nativeStartedAt = nativeFrameTime() - phase * channel.periodMs;

  let resumeAnim: Animated.CompositeAnimation;
  if (mode === "unit") {
    const remainingMs = Math.max(1, Math.round((1 - phase) * channel.periodMs));
    let resumeEasing: (u: number) => number;
    if (channel.easing === undefined) {
      resumeEasing = resolveLinearEasing();
    } else {
      const base = channel.easing;
      const startVal = base(phase);
      const span = 1 - startVal;
      resumeEasing =
        span > 1e-4
          ? (u) => Math.max(0, Math.min(1, (base(phase + u * (1 - phase)) - startVal) / span))
          : resolveLinearEasing();
    }
    resumeAnim = Animated.timing(channel.value, {
      toValue: 1,
      duration: remainingMs,
      easing: resumeEasing,
      useNativeDriver: true,
    });
  } else {
    const base = channel.easing!;
    const halfDuration = Math.max(1, Math.round(channel.periodMs / 2));
    if (phase < 0.5) {
      const upRemainingMs = Math.max(1, Math.round((0.5 - phase) * channel.periodMs));
      const startVal = base(phase);
      const span = 1 - startVal;
      const upEasing =
        span > 1e-4
          ? (u: number) => Math.max(0, Math.min(1, (base(phase + u * (0.5 - phase)) - startVal) / span))
          : resolveLinearEasing();
      const finishUp = Animated.timing(channel.value, {
        toValue: 1,
        duration: upRemainingMs,
        easing: upEasing,
        useNativeDriver: true,
      });
      const fullDown = Animated.timing(channel.value, {
        toValue: 0,
        duration: Math.max(1, channel.periodMs - halfDuration),
        easing: (u) => 1 - base(0.5 + u * 0.5),
        useNativeDriver: true,
      });
      resumeAnim = Animated.sequence([finishUp, fullDown]);
    } else {
      const downRemainingMs = Math.max(1, Math.round((1 - phase) * channel.periodMs));
      const startVal = base(phase);
      const downEasing =
        startVal > 1e-4
          ? (u: number) => Math.max(0, Math.min(1, 1 - base(phase + u * (1 - phase)) / startVal))
          : resolveLinearEasing();
      resumeAnim = Animated.timing(channel.value, {
        toValue: 0,
        duration: downRemainingMs,
        easing: downEasing,
        useNativeDriver: true,
      });
    }
  }

  channel.nativeAnim = resumeAnim;
  resumeAnim.start((result) => {
    if (channel.nativeAnim !== resumeAnim || channel.refs <= 0) return;
    channel.nativeAnim = null;
    if (!result?.finished) return;
    startNativeLoopNow(channel, mode);
  });
}

function beginFallbackChannel(channel: ChannelState): void {
  const anchor = nativeFrameTime() - channel.frozenPhase * channel.periodMs;
  channel.unsubscribe = subscribeNativeFrames((now) => {
    const phase = (Math.max(0, now - anchor) % channel.periodMs) / channel.periodMs;
    channel.frozenPhase = phase;
    channel.value.setValue(evalPhase(channel, phase));
  });
}

function beginChannel(channel: ChannelState): void {
  const mode = resolveNativeLoopMode(channel.easing);
  if (mode !== "fallback") {
    beginNativeChannel(channel, mode);
    return;
  }
  beginFallbackChannel(channel);
}

function startChannel(channel: ChannelState): void {
  if (channel.startDelayMs > 0 && channel.frozenPhase <= 0.0001) {
    const timer = setTimeout(() => {
      if (channel.startTimer !== timer) return;
      channel.startTimer = null;
      beginChannel(channel);
    }, channel.startDelayMs);
    channel.startTimer = timer;
    return;
  }
  beginChannel(channel);
}

function stopChannel(channel: ChannelState): void {
  if (channel.startTimer !== null) {
    clearTimeout(channel.startTimer);
    channel.startTimer = null;
  }
  if (channel.nativeAnim !== null) {
    const anim = channel.nativeAnim;
    channel.nativeAnim = null;
    if (channel.nativeStartedAt !== null) {
      const elapsed = Math.max(0, nativeFrameTime() - channel.nativeStartedAt);
      channel.frozenPhase = (elapsed % channel.periodMs) / channel.periodMs;
      channel.nativeStartedAt = null;
    }
    anim.stop();
    channel.value.setValue(evalPhase(channel, channel.frozenPhase));
  }
  channel.unsubscribe?.();
  channel.unsubscribe = null;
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
      value: new Animated.Value(0, { useNativeDriver: true }),
      periodMs: Math.max(1, profile.periodMs),
      easing: profile.easing,
      startDelayMs: Math.max(0, profile.startDelayMs ?? 0),
      unsubscribe: null,
      nativeAnim: null,
      nativeStartedAt: null,
      startTimer: null,
      refs: 0,
      frozenPhase: 0,
    };
    channels.set(key, channel);
  }
  channel.refs += 1;
  if (channel.refs === 1) startChannel(channel);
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
