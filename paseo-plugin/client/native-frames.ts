import { Animated, Easing } from "react-native";
import { advanceFrameBudget, MAX_60HZ_FRAME_INTERVAL_MS, type FrameBudgetState } from "./stream-reveal";

type FrameListener = (now: number) => void;
type NativeWrappedValue = Pick<Animated.Value, "setValue"> & {
  readonly node?: unknown;
  current?: number;
};

const listeners = new Set<FrameListener>();
const deadlines = new Float64Array(Math.round(1000 / MAX_60HZ_FRAME_INTERVAL_MS));
let nextSlot = 0;
let budget: FrameBudgetState | null = null;
let frame: number | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let snapshot: FrameListener[] | null = null;
let dispatching = false;

function linearEasing(progress: number): number {
  return progress;
}

function resolveLinearEasing(): (progress: number) => number {
  const candidate = (Easing as unknown as { linear?: unknown } | undefined)?.linear;
  return typeof candidate === "function" ? (candidate as (progress: number) => number) : linearEasing;
}

function resolveAnimatedNode(value: Pick<Animated.Value, "setValue">): {
  node: Animated.Value;
  wrapped: NativeWrappedValue | null;
} | null {
  const ValueCtor = Animated?.Value;
  if (typeof ValueCtor !== "function") return null;
  if (value instanceof ValueCtor) {
    return { node: value, wrapped: null };
  }
  const wrapped = value as NativeWrappedValue;
  if (wrapped.node instanceof ValueCtor) {
    return { node: wrapped.node, wrapped };
  }
  return null;
}

function hasNativeTiming(): boolean {
  return typeof Animated?.timing === "function";
}

function syncValueTo(
  value: Pick<Animated.Value, "setValue">,
  target: { node: Animated.Value; wrapped: NativeWrappedValue | null },
  next: number,
): void {
  if (target.wrapped !== null) {
    if (target.wrapped.current !== next) {
      value.setValue(next);
    }
    return;
  }
  const internal = (target.node as unknown as { _value?: unknown })._value;
  if (typeof internal === "number" && internal === next) return;
  target.node.setValue(next);
}

export function nativeFrameTime(): number {
  return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

function scheduleFrame(): void {
  if (dispatching || listeners.size === 0 || frame !== null || timer !== null) return;
  if (typeof globalThis.requestAnimationFrame === "function" && typeof globalThis.cancelAnimationFrame === "function") {
    frame = globalThis.requestAnimationFrame(dispatchFrame);
  } else {
    timer = setTimeout(dispatchFrame, Math.ceil(MAX_60HZ_FRAME_INTERVAL_MS));
  }
}

function dispatchFrame(): void {
  frame = null;
  timer = null;
  const now = nativeFrameTime();
  if (budget && now < budget.lastActualMs) {
    budget = null;
    deadlines.fill(0);
  }
  if (now + 1e-6 < deadlines[nextSlot]!) {
    scheduleFrame();
    return;
  }
  const step = advanceFrameBudget(budget, now);
  if (!step) {
    scheduleFrame();
    return;
  }
  deadlines[nextSlot] = now + 1000;
  nextSlot = (nextSlot + 1) % deadlines.length;
  budget = step.state;
  dispatching = true;
  try {
    snapshot ??= Array.from(listeners);
    for (const listener of snapshot) {
      if (listeners.has(listener)) listener(now);
    }
  } finally {
    dispatching = false;
    scheduleFrame();
  }
}

export function subscribeNativeFrames(listener: FrameListener): () => void {
  listeners.add(listener);
  snapshot = null;
  scheduleFrame();
  return () => {
    if (!listeners.delete(listener)) return;
    snapshot = null;
    if (listeners.size !== 0) return;
    if (frame !== null) globalThis.cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = null;
    timer = null;
  };
}

export function animateNativeValue(
  value: Pick<Animated.Value, "setValue">,
  from: number,
  to: number,
  durationMs: number,
  easing?: (progress: number) => number,
  onFinish?: () => void,
  delayMs = 0,
): () => void {
  const nativeTarget = hasNativeTiming() ? resolveAnimatedNode(value) : null;
  if (nativeTarget !== null) {
    let delayTimer: ReturnType<typeof setTimeout> | null = null;
    let activeAnim: Animated.CompositeAnimation | null = null;
    let startedAt = 0;
    let cancelled = false;
    let finished = false;
    const effectiveDuration = Math.max(0, durationMs);
    const effectiveEasing = easing ?? resolveLinearEasing();

    const begin = () => {
      if (cancelled) return;
      if (effectiveDuration <= 0) {
        finished = true;
        value.setValue(to);
        onFinish?.();
        return;
      }
      syncValueTo(value, nativeTarget, from);
      startedAt = nativeFrameTime();
      const anim = Animated.timing(nativeTarget.node, {
        toValue: to,
        duration: effectiveDuration,
        easing: effectiveEasing,
        useNativeDriver: true,
      });
      activeAnim = anim;
      anim.start((result) => {
        if (activeAnim === anim) activeAnim = null;
        if (cancelled || !result?.finished) return;
        finished = true;
        if (nativeTarget.wrapped !== null && typeof nativeTarget.wrapped.current === "number") {
          nativeTarget.wrapped.current = to;
        }
        onFinish?.();
      });
    };

    if (delayMs > 0) {
      delayTimer = setTimeout(() => {
        delayTimer = null;
        begin();
      }, delayMs);
    } else {
      begin();
    }

    return () => {
      if (cancelled) return;
      cancelled = true;
      if (delayTimer !== null) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
      if (activeAnim !== null) {
        const anim = activeAnim;
        activeAnim = null;
        if (!finished && nativeTarget.wrapped !== null && typeof nativeTarget.wrapped.current === "number") {
          const progress =
            effectiveDuration > 0 ? Math.min(1, Math.max(0, (nativeFrameTime() - startedAt) / effectiveDuration)) : 1;
          const fraction = easing ? easing(progress) : progress;
          nativeTarget.wrapped.current = progress === 1 ? to : from + (to - from) * fraction;
        }
        anim.stop();
      }
    };
  }

  const start = nativeFrameTime() + delayMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  const update = (now: number) => {
    if (now < start) return;
    const progress = durationMs > 0 ? Math.min(1, (now - start) / durationMs) : 1;
    const fraction = easing ? easing(progress) : progress;
    value.setValue(progress === 1 ? to : from + (to - from) * fraction);
    if (progress === 1) {
      unsubscribe?.();
      unsubscribe = null;
      onFinish?.();
    }
  };
  if (delayMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      unsubscribe = subscribeNativeFrames(update);
    }, delayMs);
  } else {
    unsubscribe = subscribeNativeFrames(update);
  }
  return () => {
    if (timer !== null) clearTimeout(timer);
    unsubscribe?.();
    unsubscribe = null;
  };
}
