import { useEffect, useRef, useState } from "react";
import { Animated } from "react-native";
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

interface ChannelState {
  readonly value: Animated.Value;
  readonly periodMs: number;
  readonly easing: ((progress: number) => number) | undefined;
  readonly startDelayMs: number;
  unsubscribe: (() => void) | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  refs: number;
  frozenPhase: number;
}

const channels = new Map<string, ChannelState>();

function canAnimate(): boolean {
  return (
    typeof Animated?.Value === "function" &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated.Value.prototype?.setValue === "function"
  );
}

function beginChannel(channel: ChannelState): void {
  const anchor = nativeFrameTime() - channel.frozenPhase * channel.periodMs;
  channel.unsubscribe = subscribeNativeFrames((now) => {
    const phase = (Math.max(0, now - anchor) % channel.periodMs) / channel.periodMs;
    channel.frozenPhase = phase;
    channel.value.setValue(channel.easing ? channel.easing(phase) : phase);
  });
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
