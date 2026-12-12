const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
require("./register-typescript.cjs");

const {
  MARQUEE_RIGHT_FADE_PX,
  SMOOTH_MARQUEE_HORIZON_SEC,
  SMOOTH_MARQUEE_MAX_PX_PER_SEC,
  SMOOTH_MARQUEE_MIN_PX_PER_SEC,
  buildHermiteEdgeFadeAlphas,
  commonChunkPrefixCount,
  computeAdaptiveNativeWindowSize,
  computeBucketedTrackWidth,
  computePacedMarqueeStep,
  normalizeLeftScrollStream,
  splitNativeMarqueeChunks,
} = require("../client/thinking-text.ts");

const {
  SWEEP_BEAMS,
  SWEEP_PEAK_OPACITY_DARK,
  concentricBeamLayers,
} = require("../client/sweep-geometry.ts");

// ---------------------------------------------------------------------------
// 1. Pure math & windowing unit tests
// ---------------------------------------------------------------------------

test("computePacedMarqueeStep preserves [85, 340] px/s bounds and 90ms EMA velocity continuity", () => {
  assert.deepEqual(computePacedMarqueeStep(0, 16, 200), { velocityPxPerSec: 0, durationMs: 0 });
  assert.deepEqual(computePacedMarqueeStep(-10, 16, 200), { velocityPxPerSec: 0, durationMs: 0 });

  // From idle (prevVelocity = 0), matches backlog / 1.35 clamped to [85, 340].
  const slowStart = computePacedMarqueeStep(40, 0, 0);
  assert.equal(slowStart.velocityPxPerSec, SMOOTH_MARQUEE_MIN_PX_PER_SEC);
  assert.equal(slowStart.durationMs, Math.round((40 / SMOOTH_MARQUEE_MIN_PX_PER_SEC) * 1000));

  const fastStart = computePacedMarqueeStep(1000, 0, 0);
  assert.equal(fastStart.velocityPxPerSec, SMOOTH_MARQUEE_MAX_PX_PER_SEC);
  assert.equal(fastStart.durationMs, Math.round((1000 / SMOOTH_MARQUEE_MAX_PX_PER_SEC) * 1000));

  // Continuing from 340 px/s when remainingPx drops briefly must smooth via EMA
  // instead of snapping abruptly to 85 px/s on a single handoff, while still
  // blending at least ~63% so a full native segment never locks at stale speed.
  const briefDrop = computePacedMarqueeStep(60, 16, 340);
  assert.ok(
    briefDrop.velocityPxPerSec > 150 && briefDrop.velocityPxPerSec < 220,
    `expected smooth segmented EMA deceleration from 340, got ${briefDrop.velocityPxPerSec}`,
  );

  // Continuing after a longer interval approaches the new desired velocity smoothly.
  const settledDrop = computePacedMarqueeStep(60, 250, 340);
  assert.ok(
    settledDrop.velocityPxPerSec < briefDrop.velocityPxPerSec &&
      settledDrop.velocityPxPerSec >= SMOOTH_MARQUEE_MIN_PX_PER_SEC,
  );
  assert.ok(Math.abs(SMOOTH_MARQUEE_HORIZON_SEC - 1.35) < 1e-6);
});

test("computeAdaptiveNativeWindowSize stays at 4 for CJK, expands for narrow Latin, and escapes ultra-narrow chunks", () => {
  // Standard CJK (~312pt/chunk): 4 chunks = 1248pt >> 312 + 240 + 48 + 64 = 664pt -> stays 4.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [312, 312, 312, 312],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    4,
  );

  // Narrow Latin deadlock case: 4x80pt = 320pt < 80 + 240 + 48 + 64 = 432pt -> expands 1 step at a time.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [80, 80, 80, 80],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    5,
  );
  // While chunk 4 is not yet measured, do NOT jump straight to 6..8.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [80, 80, 80, 80, undefined],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    5,
  );
  // Once chunk 4 measures 80pt (total 400 < 432), expands to 6.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [80, 80, 80, 80, 80],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    6,
  );
  // Once chunk 5 measures 80pt (total 480 >= 432), stops at 6.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [80, 80, 80, 80, 80, 80],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    6,
  );

  // Escape hatch past soft maxWindow=8 AND past 16 for 18 ultra-narrow 30pt chunks
  // on a 440pt viewport (retire threshold = 30 + 440 + 48 = 518pt; 16x30 = 480 < 518).
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 20,
      chunkWidths: new Array(16).fill(30),
      lineWidth: 440,
      retireMarginPx: 48,
    }),
    17,
  );
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 20,
      chunkWidths: new Array(17).fill(30),
      lineWidth: 440,
      retireMarginPx: 48,
    }),
    18,
  );
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 20,
      chunkWidths: new Array(18).fill(30),
      lineWidth: 440,
      retireMarginPx: 48,
    }),
    18,
  );

  // Consecutive zero-width chunks (0pt) are accepted as measured and never deadlock expansion.
  assert.equal(
    computeAdaptiveNativeWindowSize({
      retiredCount: 0,
      totalChunks: 10,
      chunkWidths: [0, 0, 80, 80],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    5,
  );
});

test("computeBucketedTrackWidth quantizes into 1024pt buckets and commonChunkPrefixCount finds exact split", () => {
  const wA = computeBucketedTrackWidth(0, 4, 24, 13, 240, MARQUEE_RIGHT_FADE_PX);
  const wB = computeBucketedTrackWidth(100, 4, 24, 13, 240, MARQUEE_RIGHT_FADE_PX);
  assert.equal(wA % 1024, 0);
  assert.equal(wA, wB, "small retiredWidth shift inside same bucket must keep trackWidth stable");
  assert.ok(wA >= 4 * 24 * 13 * 1.85 + 240 + MARQUEE_RIGHT_FADE_PX + 256);

  assert.equal(commonChunkPrefixCount(["aaa", "bbb", "ccc*"], ["aaa", "bbb", "ccc"]), 2);
  assert.equal(commonChunkPrefixCount(["aaa", "bbb"], ["aaa", "bbb", "ccc"]), 2);
  assert.equal(commonChunkPrefixCount(["aaa"], ["xxx"]), 0);
});

test("normalizeLeftScrollStream edge cases: split points, repeated stars, ellipsis+space, CRLF, emoji", () => {
  // Trailing ellipsis followed by space preserves the ellipsis, while bare trailing ellipsis strips it.
  assert.equal(normalizeLeftScrollStream("正文… "), "正文…");
  assert.equal(normalizeLeftScrollStream("正文…"), "正文");
  assert.equal(normalizeLeftScrollStream("a**b**c***d****e"), "abc*de");
  assert.equal(normalizeLeftScrollStream("line1\r\n\r\n  line2\t\t😀🚀  "), "line1 line2 😀🚀");

  const full = "正在检查 **关键路径** 与 emoji 😀🚀\r\n下一段… ";
  const expected = normalizeLeftScrollStream(full);
  for (let cut = 1; cut < full.length; cut += 1) {
    const rejoined = full.slice(0, cut) + full.slice(cut);
    assert.equal(normalizeLeftScrollStream(rejoined), expected);
  }
  const chunks = splitNativeMarqueeChunks("😀🚀测试中文abcdefghij1234567890", 6);
  assert.equal(chunks.join(""), "😀🚀测试中文abcdefghij1234567890");
});

// ---------------------------------------------------------------------------
// 2. Full Native InlineThinking + SweepNative + Animated simulation harness
// ---------------------------------------------------------------------------

function createNativeThinkingHarness() {
  const inlineThinkingPath = require.resolve("../client/inline-thinking.tsx");
  const sweepNativePath = require.resolve("../client/sweep-native.tsx");
  const textShimmerPath = require.resolve("../client/text-shimmer.tsx");
  const translatePath = require.resolve("../client/thinking-translate.ts");

  let nowMs = 1_000;
  let nextTimerId = 1;
  const timers = new Map();
  let appActiveFlag = true;
  let forceStrictDoubleEffect = false;

  const prevPerformance = globalThis.performance;
  const prevDateNow = Date.now;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.performance = { now: () => nowMs };
  Date.now = () => Math.floor(nowMs);
  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, at: nowMs + Math.max(0, delay), delay });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  globalThis.requestAnimationFrame = undefined;
  globalThis.cancelAnimationFrame = undefined;

  // Deterministic Animated.Value + Animated.timing model matching RN iOS
  // RCTFrameAnimation semantics (starts from current native value, first
  // displayLink tick initializes start time with 0-delta, cancel fires
  // { finished: false } asynchronously or synchronously on stop/replace).
  const timingLog = [];
  const animatedValues = [];

  class FakeInterpolation {
    constructor(source, config) {
      this.source = source;
      this.config = config;
    }
    evaluate() {
      const v = this.source.getNativeValue();
      const [in0, in1] = this.config.inputRange;
      const [out0, out1] = this.config.outputRange;
      const t = in1 === in0 ? 0 : (v - in0) / (in1 - in0);
      let clampedT = t;
      if (t < 0 && this.config.extrapolateLeft === "clamp") clampedT = 0;
      if (t > 1 && this.config.extrapolateRight === "clamp") clampedT = 1;
      return out0 + (out1 - out0) * clampedT;
    }
  }

  class FakeAnimatedValue {
    constructor(initial) {
      this._value = initial;
      this._activeRun = null;
      this.stopCalls = 0;
      this.setValueCalls = [];
      animatedValues.push(this);
    }
    getNativeValue() {
      const run = this._activeRun;
      if (!run) return this._value;
      // Simulate RN RCTFrameAnimation: first 16.67ms frame anchors start time with 0 delta.
      const effectiveStart = run.startedAt + run.firstFrameLagMs;
      if (nowMs <= effectiveStart) return run.from;
      const elapsed = nowMs - effectiveStart;
      const frac = run.duration <= 0 ? 1 : Math.min(1, elapsed / run.duration);
      return run.from + (run.to - run.from) * frac;
    }
    setValue(v) {
      this._value = v;
      this.setValueCalls.push({ at: nowMs, value: v });
    }
    stopAnimation(cb) {
      this.stopCalls += 1;
      const current = this.getNativeValue();
      this._value = current;
      const prev = this._activeRun;
      this._activeRun = null;
      if (prev) {
        if (prev.timerId !== null) timers.delete(prev.timerId);
        if (!prev.settled) {
          prev.settled = true;
          prev.cancelledAt = nowMs;
          prev.onDone?.({ finished: false });
        }
      }
      cb?.(current);
    }
    interpolate(config) {
      return new FakeInterpolation(this, config);
    }
  }

  let nextTimingSeq = 1;
  const Animated = {
    View: "Animated.View",
    Value: FakeAnimatedValue,
    timing(value, config) {
      return {
        start(onDone) {
          const from = value.getNativeValue();
          if (value._activeRun) {
            const old = value._activeRun;
            value._activeRun = null;
            if (old.timerId !== null) timers.delete(old.timerId);
            if (!old.settled) {
              old.settled = true;
              old.cancelledAt = nowMs;
              old.onDone?.({ finished: false });
            }
          }
          value._value = from;
          const seq = nextTimingSeq++;
          const run = {
            seq,
            value,
            from,
            to: config.toValue,
            duration: config.duration,
            useNativeDriver: config.useNativeDriver,
            startedAt: nowMs,
            firstFrameLagMs: 16,
            onDone,
            settled: false,
            timerId: null,
          };
          timingLog.push(run);
          value._activeRun = run;
          const completeAt = nowMs + run.firstFrameLagMs + Math.max(0, config.duration);
          const id = nextTimerId++;
          run.timerId = id;
          timers.set(id, {
            id,
            at: completeAt,
            delay: completeAt - nowMs,
            fn: () => {
              if (value._activeRun !== run || run.settled) return;
              value._value = run.to;
              value._activeRun = null;
              run.settled = true;
              run.completedAt = nowMs;
              onDone?.({ finished: true });
            },
          });
        },
        stop() {
          value.stopAnimation();
        },
      };
    },
  };

  // Multi-component React hook runtime supporting `memo` shallow comparison so
  // we can measure actual child re-renders on InlineThinking, SweepNative,
  // NativeSmoothMarqueeLine, and NativeMarqueeChunk.
  let activeFiber = null;
  let rootFiber = null;
  const renderCounts = new Map();

  function shallowEqualProps(a, b) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) return false;
    }
    return true;
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function createFiber(type, key) {
    return {
      type,
      key,
      states: [],
      refs: [],
      memos: [],
      effects: [],
      layoutEffects: [],
      childFibers: new Map(),
      prevProps: null,
      rendered: null,
      stateIdx: 0,
      refIdx: 0,
      memoIdx: 0,
      effectIdx: 0,
      layoutEffectIdx: 0,
    };
  }

  const pendingEffects = [];
  const pendingLayoutEffects = [];

  const hooks = {
    memo(Component) {
      return { $$typeof: "memo", type: Component, displayName: Component.name || "Memo" };
    },
    useState(init) {
      const fiber = activeFiber;
      const idx = fiber.stateIdx++;
      if (!(idx in fiber.states)) {
        fiber.states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (val) => {
        const prev = fiber.states[idx];
        const next = typeof val === "function" ? val(prev) : val;
        if (!Object.is(prev, next)) {
          fiber.states[idx] = next;
          dirty = true;
        }
      };
      return [fiber.states[idx], setState];
    },
    useRef(init) {
      const fiber = activeFiber;
      const idx = fiber.refIdx++;
      if (!(idx in fiber.refs)) {
        fiber.refs[idx] = { current: init };
      }
      return fiber.refs[idx];
    },
    useMemo(fn, deps) {
      const fiber = activeFiber;
      const idx = fiber.memoIdx++;
      const prev = fiber.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) {
        return prev.value;
      }
      const value = fn();
      fiber.memos[idx] = { deps, value };
      return value;
    },
    useEffect(fn, deps) {
      const fiber = activeFiber;
      const idx = fiber.effectIdx++;
      const prev = fiber.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const entry = {
          deps,
          fn,
          cleanup: prev ? prev.cleanup : null,
          isFirstMount: !prev,
        };
        fiber.effects[idx] = entry;
        pendingEffects.push(entry);
      }
    },
    useLayoutEffect(fn, deps) {
      const fiber = activeFiber;
      const idx = fiber.layoutEffectIdx++;
      const prev = fiber.layoutEffects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const entry = {
          deps,
          fn,
          cleanup: prev ? prev.cleanup : null,
          isFirstMount: !prev,
        };
        fiber.layoutEffects[idx] = entry;
        pendingLayoutEffects.push(entry);
      }
    },
  };

  function unmountFiber(fiber) {
    for (const child of fiber.childFibers.values()) {
      unmountFiber(child);
    }
    fiber.childFibers.clear();
    for (const e of [...fiber.layoutEffects, ...fiber.effects]) {
      if (e && typeof e.cleanup === "function") {
        e.cleanup();
        e.cleanup = null;
      }
    }
  }

  function renderNode(node, parentFiber, pathPrefix) {
    if (node === null || node === undefined || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderNode(child, parentFiber, `${pathPrefix}[${idx}]`));
    }
    if (typeof node !== "object" || !("type" in node)) return node;

    const { type, props, key } = node;
    if (type === "Fragment") {
      return renderNode(props?.children, parentFiber, `${pathPrefix}.frag`);
    }

    const isMemo = type && typeof type === "object" && type.$$typeof === "memo";
    const fn = isMemo ? type.type : typeof type === "function" ? type : null;
    if (fn) {
      const slotKey = `${pathPrefix}:${fn.name || "anon"}:${key ?? ""}`;
      let fiber = parentFiber.childFibers.get(slotKey);
      if (!fiber || fiber.type !== fn) {
        if (fiber) unmountFiber(fiber);
        fiber = createFiber(fn, slotKey);
        parentFiber.childFibers.set(slotKey, fiber);
      }
      parentFiber._seenSlots.add(slotKey);
      if (isMemo && fiber.prevProps !== null && shallowEqualProps(fiber.prevProps, props)) {
        return fiber.rendered;
      }
      fiber.prevProps = props;
      const name = fn.name || "anon";
      renderCounts.set(name, (renderCounts.get(name) ?? 0) + 1);
      fiber.stateIdx = 0;
      fiber.refIdx = 0;
      fiber.memoIdx = 0;
      fiber.effectIdx = 0;
      fiber.layoutEffectIdx = 0;
      fiber._seenSlots = new Set();

      const prevFiber = activeFiber;
      activeFiber = fiber;
      let out;
      try {
        out = fn(props);
      } finally {
        activeFiber = prevFiber;
      }
      const rendered = renderNode(out, fiber, slotKey);
      for (const [childKey, childFiber] of fiber.childFibers.entries()) {
        if (!fiber._seenSlots.has(childKey)) {
          unmountFiber(childFiber);
          fiber.childFibers.delete(childKey);
        }
      }
      fiber.rendered = {
        $$component: name,
        props,
        tree: rendered,
      };
      return fiber.rendered;
    }

    const nextProps = props ? { ...props } : {};
    if (props && "children" in props) {
      nextProps.children = renderNode(props.children, parentFiber, `${pathPrefix}.${String(type)}:${key ?? ""}`);
    }
    return { type, props: nextProps, key };
  }

  function flushEffectQueue(queue) {
    while (queue.length > 0) {
      const entry = queue.shift();
      if (typeof entry.cleanup === "function") {
        entry.cleanup();
        entry.cleanup = null;
      }
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === "function" ? cleanup : null;
      if (forceStrictDoubleEffect && entry.isFirstMount) {
        entry.isFirstMount = false;
        if (typeof entry.cleanup === "function") {
          entry.cleanup();
          entry.cleanup = null;
        }
        const replayCleanup = entry.fn();
        entry.cleanup = typeof replayCleanup === "function" ? replayCleanup : null;
      }
    }
  }

  let dirty = false;
  let latestProps = null;
  let latestTree = null;

  const originalLoad = Module._load;
  for (const p of [inlineThinkingPath, sweepNativePath, textShimmerPath, translatePath]) {
    delete require.cache[p];
  }

  Module._load = function load(request, parent, isMain) {
    if (request === "react") return hooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") {
      return {
        Platform: { OS: "ios" },
        Animated,
        Easing: { linear: (t) => t, out: (f) => f, cubic: (t) => t },
        StyleSheet: { absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } },
        Image: "Image",
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        Text: "Text",
        View: "View",
      };
    }
    if (request === "@getpaseo/plugin/client") {
      return {
        useSettings: () => ({ status: "loading", values: undefined }),
      };
    }
    if (request === "./app-active") {
      return { useAppActive: () => appActiveFlag };
    }
    if (request === "./shared-native-clock") {
      const sharedPhase = new FakeAnimatedValue(0);
      return { useNativeClock: (active) => (active ? sharedPhase : null) };
    }
    if (request === "./shared-duration-ticker") {
      return {
        subscribeDurationTick: (fn) => {
          const id = nextTimerId++;
          const schedule = () => {
            timers.set(id, {
              id,
              at: nowMs + 100,
              delay: 100,
              fn: () => {
                fn();
                if (timers.has(id) || activeDurationSubs.has(id)) {
                  schedule();
                }
              },
            });
          };
          activeDurationSubs.add(id);
          schedule();
          return () => {
            activeDurationSubs.delete(id);
            timers.delete(id);
          };
        },
      };
    }
    if (request === "./newest") {
      return {
        normalizeRowTimestamp: (t) => (t instanceof Date ? t.getTime() : typeof t === "number" ? t : 0),
        noteRender: () => undefined,
        useIsPulseOwner: (_a, active) => active,
      };
    }
    if (request === "./row-entrance") {
      return {
        RowEntrance: ({ children }) => children,
        SCROLL_BOX_TEST_ID: "scroll-box",
        renderInkTrailText: (text) => text,
        shouldCollapseOnBodyPress: () => true,
        useInkStreamReveal: () => ({
          labelProgress: Number.POSITIVE_INFINITY,
          summaryProgress: Number.POSITIVE_INFINITY,
        }),
      };
    }
    if (request === "./row-status-icon") {
      return {
        RowStatusIcon: ({ children }) => children,
        resolveThinkingIconStatus: (growing) => (growing ? "thinking" : "idle"),
      };
    }
    if (request === "./shimmer-css") {
      return {
        SHIMMER_CONTENT: "shimmer-content",
        SHIMMER_DECORATION: "shimmer-decoration",
        SHIMMER_HIGHLIGHT: "shimmer-highlight",
        SHIMMER_ROOT: "shimmer-root",
        SHIMMER_SWEEP: "shimmer-sweep",
        SHIMMER_SUPPORTED: false,
        ensureShimmerStyles: () => undefined,
        isLightColor: () => false,
        setShimmerColor: () => undefined,
      };
    }
    if (request === "./locale") {
      return { currentLocale: () => "zh-CN" };
    }
    if (request === "./use-locale") {
      return {
        useLocaleText: () => ({
          thinking: "思考",
          expandThinking: "展开思考",
          collapseThinking: "收起思考",
          rowStatus: { thinking: "思考中" },
        }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const activeDurationSubs = new Set();
  const { InlineThinking, resetThinkingDurationsForTests } = require(inlineThinkingPath);
  const { registerThinkingTranslator } = require(translatePath);
  resetThinkingDurationsForTests();

  rootFiber = createFiber("ROOT", "root");

  function render(props) {
    latestProps = props;
    let passes = 0;
    do {
      dirty = false;
      rootFiber._seenSlots = new Set();
      latestTree = renderNode({ type: InlineThinking, props, key: "root" }, rootFiber, "root");
      for (const [childKey, childFiber] of rootFiber.childFibers.entries()) {
        if (!rootFiber._seenSlots.has(childKey)) {
          unmountFiber(childFiber);
          rootFiber.childFibers.delete(childKey);
        }
      }
      flushEffectQueue(pendingLayoutEffects);
      flushEffectQueue(pendingEffects);
      passes += 1;
    } while (dirty && passes < 12);
    return latestTree;
  }

  function rerenderIfDirty() {
    if (dirty && latestProps) {
      return render(latestProps);
    }
    return latestTree;
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      rerenderIfDirty();
    }
  }

  function walkTree(node, visitor) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walkTree(item, visitor);
      return;
    }
    visitor(node);
    if ("tree" in node) {
      walkTree(node.tree, visitor);
    }
    if (node.props && "children" in node.props) {
      walkTree(node.props.children, visitor);
    }
  }

  function findComponents(name) {
    const out = [];
    walkTree(latestTree, (node) => {
      if (node.$$component === name) out.push(node);
    });
    return out;
  }

  function findHostElements(type) {
    const out = [];
    walkTree(latestTree, (node) => {
      if (node.type === type) out.push(node);
    });
    return out;
  }

  function triggerRowAndLabelLayout({ rowWidth = 300, labelWidth = 28, sweepWidth = 260, sweepHeight = 20 } = {}) {
    const pressables = findHostElements("Pressable");
    const headPressable = pressables.find((p) => typeof p.props?.onLayout === "function");
    headPressable?.props.onLayout({ nativeEvent: { layout: { width: rowWidth, height: 24 } } });
    rerenderIfDirty();

    const texts = findHostElements("Text");
    const labelText = texts.find(
      (t) => typeof t.props?.onLayout === "function" && t.props?.children?.[0] === "思考",
    );
    labelText?.props.onLayout({ nativeEvent: { layout: { width: labelWidth, height: 20 } } });
    rerenderIfDirty();

    const views = findHostElements("View");
    const sweepBox = views.find((v) => typeof v.props?.onLayout === "function");
    sweepBox?.props.onLayout({ nativeEvent: { layout: { width: sweepWidth, height: sweepHeight } } });
    rerenderIfDirty();
  }

  function triggerDurationLayout(width) {
    const views = findHostElements("View");
    const durView = views.find(
      (v) =>
        typeof v.props?.onLayout === "function" &&
        v.props?.children?.props?.testID === "dsh-thinking-duration",
    );
    durView?.props.onLayout({ nativeEvent: { layout: { width, height: 20 } } });
    rerenderIfDirty();
  }

  function triggerChunkLayouts(widthForChunk) {
    const lines = findComponents("NativeSmoothMarqueeLine");
    const baseLine = lines.find((l) => l.props.measure === true);
    if (!baseLine) return 0;
    const chunks = [];
    walkTree(baseLine, (n) => {
      if (n.$$component === "NativeMarqueeChunk") chunks.push(n);
    });
    let fired = 0;
    for (const c of chunks) {
      const idx = c.props.chunkIndex;
      const rev = c.props.chunkRevision;
      const text = c.props.text;
      const w = typeof widthForChunk === "function" ? widthForChunk(idx, text) : widthForChunk;
      if (typeof w === "number" && w >= 0) {
        c.props.onChunkLayout(idx, w, rev);
        fired += 1;
      }
    }
    rerenderIfDirty();
    return fired;
  }

  async function advanceTime(ms, autoWidthForChunk = null) {
    const endAt = nowMs + ms;
    let safety = 0;
    while (safety < 500) {
      safety += 1;
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= endAt && (next === null || t.at < next.at || (t.at === next.at && t.id < next.id))) {
          next = t;
        }
      }
      if (!next) break;
      nowMs = next.at;
      timers.delete(next.id);
      next.fn();
      rerenderIfDirty();
      await flushMicrotasks();
      if (autoWidthForChunk) {
        triggerChunkLayouts(autoWidthForChunk);
        await flushMicrotasks();
      }
    }
    nowMs = endAt;
    rerenderIfDirty();
    await flushMicrotasks();
  }

  function getMarqueeRevealedValue() {
    const baseLine = findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    return baseLine?.props?.controller?.innerX?.source ?? null;
  }

  function unmount() {
    unmountFiber(rootFiber);
    rootFiber = createFiber("ROOT", "root");
  }

  function cleanup() {
    unmount();
    timers.clear();
    activeDurationSubs.clear();
    Module._load = originalLoad;
    globalThis.performance = prevPerformance;
    Date.now = prevDateNow;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    resetThinkingDurationsForTests();
  }

  return {
    render,
    rerenderIfDirty,
    flushMicrotasks,
    advanceTime,
    findComponents,
    findHostElements,
    triggerRowAndLabelLayout,
    triggerDurationLayout,
    triggerChunkLayouts,
    getMarqueeRevealedValue,
    registerThinkingTranslator,
    setAppActive: (v) => {
      appActiveFlag = v;
    },
    setStrictDoubleEffect: (v) => {
      forceStrictDoubleEffect = v;
    },
    setNow: (ms) => {
      nowMs = ms;
    },
    getNow: () => nowMs,
    timingLog,
    timers,
    activeDurationSubs,
    renderCounts,
    unmount,
    cleanup,
  };
}

function makeProps({ text, phase = "streaming", timestamp = 1_700_000_000_000, agentId = "ag-think-1" }) {
  return {
    agentId,
    host: { id: "host-1" },
    timestamp: new Date(timestamp),
    layout: { compact: false },
    theme: {
      colors: {
        foreground: "#ffffff",
        foregroundMuted: "#999999",
        surface0: "#111111",
      },
    },
    item: { data: { text, phase } },
  };
}

test("deferred target handoff: active timing finishes deferred target without any extra layout/text event (Astra Finding A)", async () => {
  const h = createNativeThinkingHarness();
  try {
    // 2 chunks initially: 48 Chinese chars.
    const chunk0 = "甲".repeat(24);
    const chunk1 = "乙".repeat(24);
    const chunk2 = "丙".repeat(24);
    h.render(makeProps({ text: chunk0 + chunk1 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });

    // Coalesce both chunk layouts into a SINGLE timing launch (no double start on mount).
    h.triggerChunkLayouts((idx) => (idx === 0 ? 200 : 200));
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1, "coalesced initial chunk layouts must start exactly 1 timing");
    assert.equal(h.timingLog[0].to, 400 + MARQUEE_RIGHT_FADE_PX);

    // Advance 300ms into the ~1350ms run; plenty of runway remains (>160ms).
    await h.advanceTime(300);

    // Append chunk 2 (+120pt -> new target 548pt). Speed delta is <16% so the
    // active timing MUST NOT be interrupted mid-flight.
    h.render(makeProps({ text: chunk0 + chunk1 + chunk2 }));
    h.triggerChunkLayouts((idx) => (idx === 2 ? 120 : 200));
    await h.flushMicrotasks();
    assert.equal(
      h.timingLog.length,
      1,
      "deferred target with ample runway & similar speed must not interrupt running timing",
    );

    // Now send ZERO additional text or layout events and let virtual time run.
    // The proactive handoff timer MUST consume 548pt.
    await h.advanceTime(3_000);
    const revealed = h.getMarqueeRevealedValue();
    assert.ok(revealed !== null);
    assert.ok(h.timingLog.length >= 2, "deferred target must trigger a follow-up timing");
    assert.equal(
      revealed.getNativeValue(),
      520 + MARQUEE_RIGHT_FADE_PX,
      "marquee must reach full deferred target without stalling at 428pt",
    );

    // Also prove the completion-callback fallback works INDEPENDENTLY when the
    // proactive handoff timer is delayed past native animation completion.
    // Give chunk3 500pt so the active run cruises at full 340pt/s; appending
    // chunk4 (+100pt) keeps desired velocity at 340pt/s (0% delta < 16%) with
    // >1s of runway remaining, deterministically entering the deferred branch.
    const chunk3 = "丁".repeat(24);
    const chunk4 = "戊".repeat(24);
    const widthForFallback = (idx) => (idx === 4 ? 100 : idx === 3 ? 500 : idx === 2 ? 120 : 200);
    h.render(makeProps({ text: chunk0 + chunk1 + chunk2 + chunk3 }));
    h.triggerChunkLayouts(widthForFallback);
    await h.flushMicrotasks();
    const lenBeforeChunk4 = h.timingLog.length;
    const activeRunBeforeDelay = h.timingLog[lenBeforeChunk4 - 1];
    assert.equal(activeRunBeforeDelay.settled, false, "chunk3 timing must be actively running");
    assert.equal(activeRunBeforeDelay.to, 1020 + MARQUEE_RIGHT_FADE_PX);

    // Append chunk4 while plenty of runway remains (>160ms) so it is deferred.
    h.render(makeProps({ text: chunk0 + chunk1 + chunk2 + chunk3 + chunk4 }));
    h.triggerChunkLayouts(widthForFallback);
    await h.flushMicrotasks();
    assert.equal(
      h.timingLog.length,
      lenBeforeChunk4,
      "chunk4 must be deferred without interrupting activeRunBeforeDelay",
    );
    assert.equal(activeRunBeforeDelay.settled, false, "activeRunBeforeDelay must still be running");

    // Push ONLY non-animation timers (handoffTimer) far past activeRunBeforeDelay's
    // completion so the native `{ finished: true }` callback fires FIRST.
    const completionAt = h.timers.get(activeRunBeforeDelay.timerId).at;
    let delayedHandoffCount = 0;
    for (const [id, entry] of h.timers.entries()) {
      if (id !== activeRunBeforeDelay.timerId && !h.activeDurationSubs.has(id) && entry.at <= completionAt) {
        entry.at = completionAt + 10_000;
        delayedHandoffCount += 1;
      }
    }
    assert.ok(delayedHandoffCount >= 1, "must actually find and delay the proactive handoff timer");

    // Advance just past activeRunBeforeDelay completion: completion callback alone
    // must launch the follow-up timing!
    await h.advanceTime(completionAt - h.getNow() + 10, widthForFallback);
    assert.equal(activeRunBeforeDelay.settled, true, "old run must have completed via native callback");
    assert.equal(
      h.timingLog.length,
      lenBeforeChunk4 + 1,
      "completion callback fallback must launch exactly one follow-up timing",
    );
    const followUpRun = h.timingLog[h.timingLog.length - 1];
    assert.equal(followUpRun.to, 1120 + MARQUEE_RIGHT_FADE_PX);

    // Advance until followUpRun genuinely finishes and reaches exact endpoint.
    await h.advanceTime(3_000, widthForFallback);
    assert.equal(followUpRun.settled, true, "follow-up timing must genuinely settle");
    assert.equal(
      revealed.getNativeValue(),
      1120 + MARQUEE_RIGHT_FADE_PX,
      "completion callback fallback must consume deferred target even if handoff timer lags",
    );
  } finally {
    h.cleanup();
  }
});

test("narrow Latin 4x80pt retirement deadlock is broken by adaptive pixel window (Astra Finding B)", async () => {
  const h = createNativeThinkingHarness();
  try {
    // 10 narrow Latin chunks, each 24 chars = 80pt; viewport lineWidth = 240pt.
    // 4x80 = 320pt < retire threshold (80 + 240 + 48 = 368pt).
    const full = Array.from({ length: 10 }, (_, i) => String.fromCharCode(97 + i).repeat(24)).join("");
    h.render(makeProps({ text: full }));
    // rowWidth=296 - icon(16) - gap(6) - label(28) - gap(6) = 240pt exact lineWidth.
    h.triggerRowAndLabelLayout({ rowWidth: 296, labelWidth: 28 });

    const fixedNarrowWidth = () => 80;
    h.triggerChunkLayouts(fixedNarrowWidth);
    await h.flushMicrotasks();
    // Adaptive expansion steps up to mount chunk 4, then chunk 5 as layouts arrive.
    h.triggerChunkLayouts(fixedNarrowWidth);
    await h.flushMicrotasks();
    h.triggerChunkLayouts(fixedNarrowWidth);
    await h.flushMicrotasks();

    const baseBefore = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    assert.ok(
      baseBefore.props.controller.mountedChunks.length >= 6,
      `narrow 80pt chunks must adaptively expand past 4 (got ${baseBefore.props.controller.mountedChunks.length})`,
    );

    // Advance time with auto layout for newly mounted chunks after each retirement.
    await h.advanceTime(6_000, fixedNarrowWidth);

    const baseAfter = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    const revealed = h.getMarqueeRevealedValue();
    assert.ok(baseAfter.props.controller.retiredCount >= 4, "retiredCount must advance and drain queue");
    assert.equal(
      revealed.getNativeValue(),
      10 * 80 + MARQUEE_RIGHT_FADE_PX,
      "all 10 narrow Latin chunks must fully drain without deadlocking",
    );
  } finally {
    h.cleanup();
  }
});

test("retirement continuity & 25-copy SweepNative alignment: base + 24 highlight slices stay 100% synced", async () => {
  const h = createNativeThinkingHarness();
  try {
    const chunks = Array.from({ length: 7 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(24));
    h.render(makeProps({ text: chunks.join("") }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28, sweepWidth: 260, sweepHeight: 20 });

    const widthForChunk = () => 299.67;
    h.triggerChunkLayouts(widthForChunk);
    await h.flushMicrotasks();

    const getLines = () => h.findComponents("NativeSmoothMarqueeLine");
    const linesBefore = getLines();
    // 1 base + 24 SweepNative concentric beam slices (4 periods x 6 rings) = 25 copies!
    const expectedRingCount = concentricBeamLayers(SWEEP_PEAK_OPACITY_DARK).filter((r) => r.alpha > 0.005).length;
    assert.equal(expectedRingCount, 6, "6 concentric sweep rings must stay intact");
    assert.equal(linesBefore.length, 1 + (SWEEP_BEAMS + 1) * expectedRingCount, "must mount 1 base + 24 highlight slices");

    // Verify 16 + 14 Hermite edge veil strips remain intact.
    const veil = h.findComponents("NativeMarqueeEdgeVeil")[0];
    assert.ok(veil, "NativeMarqueeEdgeVeil must be mounted");
    assert.equal(buildHermiteEdgeFadeAlphas(16, "left").length, 16);
    assert.equal(buildHermiteEdgeFadeAlphas(14, "right").length, 14);

    // Inspect the actual rendered spacer <View> + mounted <NativeMarqueeChunk> tree
    // to verify fractional-width (299.67pt) screen geometry stays continuous across retirement.
    const measureRenderedChunk1ScreenX = () => {
      const baseLine = getLines().find((l) => l.props.measure === true);
      const ctrl = baseLine.props.controller;
      const innerAnimView = baseLine.tree.props.children.props.children;
      const children = innerAnimView.props.children;
      const spacerEl = children[0];
      const chunkEls = children[1];
      const spacerW = spacerEl ? spacerEl.props.style.width : 0;
      let offsetInsideTrack = spacerW;
      let found = false;
      for (const chunkComp of chunkEls) {
        if (chunkComp.props.chunkIndex === 1) {
          found = true;
          break;
        }
        offsetInsideTrack += widthForChunk(chunkComp.props.chunkIndex);
      }
      assert.equal(found, true, "chunk 1 must be rendered in the track");
      return ctrl.clipX.evaluate() + ctrl.innerX.evaluate() + offsetInsideTrack;
    };

    // Advance close to retirement (before ~1740ms threshold), sample rendered X, then cross retirement.
    await h.advanceTime(1_500, widthForChunk);
    const ctrlPre = getLines().find((l) => l.props.measure === true).props.controller;
    assert.equal(ctrlPre.retiredCount, 0, "chunk 0 must not retire before clearing viewport + margin");
    const xPre = measureRenderedChunk1ScreenX();
    const posPre = h.getMarqueeRevealedValue().getNativeValue();

    await h.advanceTime(500, widthForChunk);
    const ctrlPost = getLines().find((l) => l.props.measure === true).props.controller;
    assert.ok(ctrlPost.retiredCount > ctrlPre.retiredCount, "chunk 0 must have retired");
    const posPost = h.getMarqueeRevealedValue().getNativeValue();
    const xPost = measureRenderedChunk1ScreenX();

    // Screen position change of chunk 1 must equal -(posPost - posPre) with ZERO jump from retirement!
    const expectedDeltaX = -(posPost - posPre);
    assert.ok(
      Math.abs((xPost - xPre) - expectedDeltaX) < 1e-6,
      `chunk 1 rendered screen position must stay continuous across retirement: actual=${xPost - xPre}, expected=${expectedDeltaX}`,
    );

    // Every one of the 25 copies must share identical controller text, indices, widths, and transforms.
    const linesPost = getLines();
    const baseCtrl = linesPost.find((l) => l.props.measure === true).props.controller;
    for (const line of linesPost) {
      const c = line.props.controller;
      assert.strictEqual(c.mountedChunks, baseCtrl.mountedChunks);
      assert.equal(c.retiredCount, baseCtrl.retiredCount);
      assert.equal(c.retiredWidth, baseCtrl.retiredWidth);
      assert.equal(c.trackWidth, baseCtrl.trackWidth);
      assert.strictEqual(c.clipX, baseCtrl.clipX);
      assert.strictEqual(c.innerX, baseCtrl.innerX);
    }
  } finally {
    h.cleanup();
  }
});

test("render freezing (Q1): off-window appends keep mountedChunks, controller, and 25 SweepNative lines at 0 re-renders", async () => {
  const h = createNativeThinkingHarness();
  try {
    // 5 full chunks initially -> window mounts chunks [0..3], chunk 4 is off-window.
    let text = Array.from({ length: 5 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(24)).join("");
    h.render(makeProps({ text }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28, sweepWidth: 260, sweepHeight: 20 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();

    const baseLine0 = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    const ctrl0 = baseLine0.props.controller;
    const mounted0 = ctrl0.mountedChunks;
    const marqueeRenderCountBefore = h.renderCounts.get("NativeSmoothMarqueeLine") ?? 0;
    const chunkRenderCountBefore = h.renderCounts.get("NativeMarqueeChunk") ?? 0;
    const veilRenderCountBefore = h.renderCounts.get("NativeMarqueeEdgeVeil") ?? 0;

    // Append 10 bursts to chunks 4, 5, 6 (all outside the mounted 4-chunk window).
    for (let step = 0; step < 10; step += 1) {
      text += "新".repeat(12);
      h.render(makeProps({ text }));
    }

    const baseLineAfter = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    assert.strictEqual(baseLineAfter.props.controller.mountedChunks, mounted0, "mountedChunks ref must stay frozen");
    assert.strictEqual(baseLineAfter.props.controller, ctrl0, "controller ref must stay frozen on off-window appends");
    assert.equal(
      h.renderCounts.get("NativeSmoothMarqueeLine"),
      marqueeRenderCountBefore,
      "25 NativeSmoothMarqueeLine copies must incur ZERO re-renders on off-window appends",
    );
    assert.equal(
      h.renderCounts.get("NativeMarqueeChunk"),
      chunkRenderCountBefore,
      "100 NativeMarqueeChunk copies must incur ZERO re-renders on off-window appends",
    );
    assert.equal(
      h.renderCounts.get("NativeMarqueeEdgeVeil"),
      veilRenderCountBefore,
      "NativeMarqueeEdgeVeil must incur ZERO re-renders on off-window appends",
    );

    // Now test in-window tail growth on a 2-chunk stream: sealed chunk 0 must NOT re-render
    // when chunk 1 grows by a few characters!
    const h2 = createNativeThinkingHarness();
    try {
      const c0 = "封".repeat(24);
      let t2 = c0 + "尾";
      h2.render(makeProps({ text: t2 }));
      h2.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28, sweepWidth: 260, sweepHeight: 20 });
      h2.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 20));
      await h2.flushMicrotasks();

      const beforeChunkRenders = h2.renderCounts.get("NativeMarqueeChunk") ?? 0;
      t2 += "巴增长";
      h2.render(makeProps({ text: t2 }));
      const afterChunkRenders = h2.renderCounts.get("NativeMarqueeChunk") ?? 0;
      // 25 copies x only 1 mutated tail chunk = 25 chunk renders (NOT 50; sealed chunk 0 skipped!).
      assert.equal(
        afterChunkRenders - beforeChunkRenders,
        25,
        "sealed chunk 0 must be memo-skipped across all 25 copies when only tail chunk 1 grows",
      );
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test("high-throughput cadence: 10Hz appends, burst chunks, 300ms pause, 1.8s gap, and final drain", async () => {
  const h = createNativeThinkingHarness();
  try {
    let text = "";
    const widthForChunk = (_idx, chunkText) => Array.from(chunkText).length * 13;

    h.render(makeProps({ text: "开始思考分析问题" }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    text = "开始思考分析问题";
    h.triggerChunkLayouts(widthForChunk);
    await h.flushMicrotasks();

    let prevPos = 0;
    const assertMonotonic = () => {
      const pos = h.getMarqueeRevealedValue()?.getNativeValue() ?? 0;
      assert.ok(pos >= prevPos - 1e-6, `marquee must never move backwards: ${pos} < ${prevPos}`);
      prevPos = pos;
    };

    // Phase 1: 10Hz continuous token stream (12 ticks).
    for (let i = 0; i < 12; i += 1) {
      text += "持续流式推理中";
      h.render(makeProps({ text }));
      h.triggerChunkLayouts(widthForChunk);
      await h.advanceTime(100, widthForChunk);
      assertMonotonic();
    }
    const restartsAfter10Hz = h.timingLog.length;
    assert.ok(restartsAfter10Hz < 12, `coalescing & runway retention should keep restarts below 12 (got ${restartsAfter10Hz})`);

    // Phase 2: 300ms pause, then burst translated paragraph (+120 chars).
    await h.advanceTime(300, widthForChunk);
    assertMonotonic();
    text += "翻译大段内容一次性到达后应当平稳连续推进而不会卡死或瞬移".repeat(4);
    h.render(makeProps({ text }));
    h.triggerChunkLayouts(widthForChunk);
    await h.flushMicrotasks();

    // Phase 3: 1.8s inter-paragraph gap, then final chunk & stop appending.
    await h.advanceTime(1_800, widthForChunk);
    assertMonotonic();
    text += "最后收尾句。";
    h.render(makeProps({ text }));
    h.triggerChunkLayouts(widthForChunk);
    await h.advanceTime(8_000, widthForChunk);
    assertMonotonic();

    const expectedTotal = Array.from(normalizeLeftScrollStream(text)).length * 13 + MARQUEE_RIGHT_FADE_PX;
    assert.equal(h.getMarqueeRevealedValue().getNativeValue(), expectedTotal, "must converge to exact final total width");
  } finally {
    h.cleanup();
  }
});

test("same-millisecond restarts, stale callbacks, non-append `*`->`**` revision, and source switching", async () => {
  const h = createNativeThinkingHarness();
  try {
    // Same-ms multiple restarts: fire run 1, then in the EXACT same ms trigger a huge
    // speed jump (>16%) to start run 2, then replay stale run 1 callbacks out of order.
    const baseText = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯";
    h.render(makeProps({ text: baseText + "尾*" }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts((idx) => (idx === 0 ? 100 : 20));
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1);
    const run1 = h.timingLog[0];
    const sameMs = h.getNow();
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 30));
    await h.flushMicrotasks();
    assert.equal(h.getNow(), sameMs, "second launch happened in the exact same millisecond");
    assert.equal(h.timingLog.length, 2, "significant speed jump in same ms launches a fresh runId");
    const run2 = h.timingLog[1];
    // Replay stale run 1 callbacks out of order; runId guard must reject both!
    run1.onDone?.({ finished: true });
    run1.onDone?.({ finished: false });
    assert.equal(
      h.timingLog.length,
      2,
      "stale same-ms callbacks from superseded runId must be ignored",
    );
    assert.equal(run2.settled, false);

    // Advance partially into chunk 1.
    await h.advanceTime(1_200);
    const posBeforeStarClose = h.getMarqueeRevealedValue().getNativeValue();
    assert.ok(posBeforeStarClose > 200);

    // Case A: Non-append revision where trailing `*` closes into `**` and gets stripped ->
    // text shrinks slightly without resetting to 0!
    h.render(makeProps({ text: baseText + "尾**加粗" }));
    await h.flushMicrotasks();
    // Even before chunk 1 re-measures, marquee must NOT snap back to 0 or 300!
    assert.ok(h.getMarqueeRevealedValue().getNativeValue() >= posBeforeStarClose);
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 52));
    await h.advanceTime(2_000);
    assert.equal(h.getMarqueeRevealedValue().getNativeValue(), 352 + MARQUEE_RIGHT_FADE_PX);

    // Case B: Equal-width non-append replacement (Fabric elides onLayout) must NOT stall future appends!
    h.render(makeProps({ text: baseText + "尾**新字" }));
    await h.flushMicrotasks();
    // Deliberately do NOT fire onChunkLayout for chunk 1 (equal width), then append new text.
    h.render(makeProps({ text: baseText + "尾**新字继续推进" }));
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 104));
    await h.advanceTime(2_000);
    assert.equal(h.getMarqueeRevealedValue().getNativeValue(), 404 + MARQUEE_RIGHT_FADE_PX);

    // Case C: Switching to an unrelated thought identity resets native revealed value back to 0.
    const revealed = h.getMarqueeRevealedValue();
    h.render(makeProps({ text: "全新的另一条思考", timestamp: 1_700_000_060_000 }));
    await h.flushMicrotasks();
    assert.ok(
      revealed.setValueCalls.some((c) => c.value === 0),
      "switching thought identity must reset native revealed Animated.Value to 0",
    );
  } finally {
    h.cleanup();
  }
});

test("lifecycle: StrictMode replay, background/foreground, timer digit growth, and 300ms settle to static preview", async () => {
  const h = createNativeThinkingHarness();
  try {
    h.setStrictDoubleEffect(true);
    const text = "严格模式重放测试思考内容一二三四五六七八九十甲乙丙丁戊己庚辛";
    h.render(makeProps({ text }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 120));
    await h.flushMicrotasks();
    assert.ok(h.timingLog.length >= 1, "StrictMode double effect replay must still launch native marquee");

    // Backgrounding pauses native animation and clears marquee timers.
    const revealed = h.getMarqueeRevealedValue();
    const stopsBeforeBg = revealed.stopCalls;
    h.setAppActive(false);
    h.render(makeProps({ text }));
    await h.flushMicrotasks();
    assert.ok(revealed.stopCalls > stopsBeforeBg, "backgrounding must stop native marquee animation");

    // Foreground resume continues smoothly to the target.
    h.setAppActive(true);
    h.render(makeProps({ text }));
    await h.flushMicrotasks();

    // Expand -> collapses marquee & stops native animation; collapse back -> resumes smoothly.
    const headPressable = h
      .findHostElements("Pressable")
      .find((p) => typeof p.props?.onPress === "function");
    headPressable.props.onPress();
    h.rerenderIfDirty();
    assert.equal(h.findComponents("NativeSmoothMarqueeLine").length, 0, "expanded thought must unmount marquee");
    headPressable.props.onPress();
    h.rerenderIfDirty();
    assert.ok(h.findComponents("NativeSmoothMarqueeLine").length >= 1, "re-collapsing must remount marquee");
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 120));
    await h.flushMicrotasks();

    // Timer width growth (0 -> 0.1s -> 10.0s -> 1m 0s) & orientation resize must keep chunk widths and converge.
    h.triggerDurationLayout(24);
    await h.advanceTime(300);
    h.triggerDurationLayout(32);
    await h.advanceTime(300);
    h.triggerDurationLayout(44);
    h.triggerRowAndLabelLayout({ rowWidth: 380, labelWidth: 28 });
    await h.advanceTime(3_000);
    assert.equal(revealed.getNativeValue(), 420 + MARQUEE_RIGHT_FADE_PX);

    // Settling after `complete` + 300ms window tears down marquee & restores static first-line preview.
    h.render(makeProps({ text: text + "\n第二行内容", phase: "complete" }));
    await h.advanceTime(350);
    assert.equal(
      h.findComponents("NativeSmoothMarqueeLine").length,
      0,
      "settled thought must unmount NativeSmoothMarqueeLine after 300ms settle window",
    );
    const texts = h.findHostElements("Text");
    const hasFirstLine = texts.some((t) => t.props?.children === text);
    assert.ok(hasFirstLine, "settled collapsed thought must preserve original first-line preview");
  } finally {
    h.cleanup();
  }
});

test("P1-01: switching thought identity or raw->zh with equal-width text remounts chunks, rejects stale onChunkLayout, and drains", async () => {
  const h = createNativeThinkingHarness();
  try {
    // 1. Different thought row with IDENTICAL width text.
    const rowAText = "第一条思考内容完全等宽占位二十四个中文字符完毕";
    const rowBText = "第二条思考内容完全等宽占位二十四个中文字符完毕";
    h.render(makeProps({ text: rowAText, timestamp: 1_700_000_000_000 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    const baseLineA = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    const oldOnChunkLayout = baseLineA.props.controller.onChunkLayout;
    const oldResetKey = baseLineA.props.controller.resetKey;
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    await h.advanceTime(2_000);
    assert.equal(h.getMarqueeRevealedValue().getNativeValue(), 300 + MARQUEE_RIGHT_FADE_PX);

    // Switch to row B (same width!): chunk key & resetKey MUST change so Fabric remounts & fires onLayout.
    h.render(makeProps({ text: rowBText, timestamp: 1_700_000_060_000 }));
    await h.flushMicrotasks();
    const baseLineB = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    assert.notEqual(baseLineB.props.controller.resetKey, oldResetKey, "row switch must change controller resetKey");

    // Stale late callback from row A MUST be ignored by epoch guard (must not poison row B width with 999!).
    oldOnChunkLayout(0, 999);
    await h.flushMicrotasks();
    const revealed = h.getMarqueeRevealedValue();
    assert.equal(revealed.getNativeValue(), 0, "stale old-epoch onChunkLayout must not start row B");

    // Remounted chunk 0 reports its genuine equal width (300pt) -> row B glides from 0 to 328pt.
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    await h.advanceTime(2_000);
    assert.equal(revealed.getNativeValue(), 300 + MARQUEE_RIGHT_FADE_PX, "row B must drain to 328pt");

    // 2. Real raw -> zh translation source switch (with registered translator).
    const unregister = h.registerThinkingTranslator(async () => "中文翻译后的思考内容完全等宽占位二十四字");
    try {
      const englishThought = "Checking the marquee layout path carefully.\n";
      h.render(makeProps({ text: englishThought, timestamp: 1_700_000_120_000 }));
      await h.flushMicrotasks();
      await h.advanceTime(100);
      const baseLineZh = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
      assert.ok(baseLineZh, "zh translated stream must mount native marquee");
      assert.ok(String(baseLineZh.props.controller.resetKey).endsWith(":zh"));
      h.triggerChunkLayouts(() => 300);
      await h.flushMicrotasks();
      await h.advanceTime(2_000);
      assert.equal(h.getMarqueeRevealedValue().getNativeValue(), 300 + MARQUEE_RIGHT_FADE_PX);
    } finally {
      unregister();
    }
  } finally {
    h.cleanup();
  }
});

test("P1-02: mid-flight non-append target shrink (928pt -> 628pt at 340pt/s) retargets immediately with zero overshoot", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "短短" + "乙".repeat(22);
    const c2 = "丙".repeat(24);
    h.render(makeProps({ text: c0 + c1 + c2 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1);
    assert.equal(h.timingLog[0].to, 900 + MARQUEE_RIGHT_FADE_PX);

    // Advance 200ms (~62pt into the 928pt run, running at 340pt/s).
    await h.advanceTime(200);
    const revealed = h.getMarqueeRevealedValue();
    const posBeforeShrink = revealed.getNativeValue();
    assert.ok(posBeforeShrink > 40 && posBeforeShrink < 100);

    // Non-append shrink from 3 chunks (928pt) -> 2 chunks (628pt).
    // Speed before and after are both 340pt/s! Must NOT defer or overshoot 628pt.
    h.render(makeProps({ text: c0 + c1 }));
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 2, "shrinking target must immediately retarget running animation");
    assert.equal(h.timingLog[1].to, 600 + MARQUEE_RIGHT_FADE_PX);

    // Step in 50ms slices through full completion: native position must NEVER exceed 628pt or jump backwards.
    let prevPos = posBeforeShrink;
    for (let step = 0; step < 50; step += 1) {
      await h.advanceTime(50);
      const pos = revealed.getNativeValue();
      assert.ok(
        pos <= 600 + MARQUEE_RIGHT_FADE_PX + 1e-6,
        `marquee overshot shrunk target 628pt: got ${pos}`,
      );
      assert.ok(pos >= prevPos - 1e-6, `marquee moved backwards during shrink retarget: ${pos} < ${prevPos}`);
      prevPos = pos;
    }
    assert.equal(revealed.getNativeValue(), 600 + MARQUEE_RIGHT_FADE_PX);
  } finally {
    h.cleanup();
  }
});

test("P1-03: 18+ ultra-narrow 30pt chunks + zero-width chunks on 440pt viewport never deadlock and never retire in-viewport chunks", async () => {
  const h = createNativeThinkingHarness();
  try {
    // 20 chunks: indices 2 & 3 measure 0pt (zero-width anomaly), others 30pt.
    // Viewport = 440pt -> retire threshold for chunk 0 = 30 + 440 + 48 = 518pt (> 16*30 = 480pt!).
    const full = Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i).repeat(24)).join("");
    h.render(makeProps({ text: full }));
    // rowWidth = 496 - 16 - 6 - 28 - 6 = 440pt exact lineWidth.
    h.triggerRowAndLabelLayout({ rowWidth: 496, labelWidth: 28 });

    const widthForIdx = (idx) => (idx === 2 || idx === 3 ? 0 : 30);
    // Repeatedly feed layouts as adaptive expansion mounts chunks past 16.
    for (let pass = 0; pass < 20; pass += 1) {
      h.triggerChunkLayouts(widthForIdx);
      await h.flushMicrotasks();
    }

    const baseLine = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    assert.ok(
      baseLine.props.controller.mountedChunks.length >= 19,
      `must expand past 16 chunks to clear 518pt threshold with 2 zero-width chunks (got ${baseLine.props.controller.mountedChunks.length})`,
    );

    // Advance in small increments and assert chunk 0 is NEVER retired while still inside viewport!
    const revealed = h.getMarqueeRevealedValue();
    for (let step = 0; step < 30; step += 1) {
      await h.advanceTime(100, widthForIdx);
      const ctrl = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
      const pos = revealed.getNativeValue();
      if (ctrl.retiredCount > 0) {
        // Any retired prefix width must have genuinely cleared (pos - lineWidth - margin).
        assert.ok(
          ctrl.retiredWidth <= pos - 440 - 48 + 40,
          `retired chunk must not be inside viewport: retiredWidth=${ctrl.retiredWidth}, pos=${pos}`,
        );
      }
    }
    await h.advanceTime(4_000, widthForIdx);
    const expectedTotal = 18 * 30 + MARQUEE_RIGHT_FADE_PX;
    assert.equal(
      revealed.getNativeValue(),
      expectedTotal,
      "all 20 ultra-narrow + zero-width chunks must fully drain without deadlocking",
    );
  } finally {
    h.cleanup();
  }
});

test("P1-04: passive native cancellation (finished: false on detach) preserves in-flight progress and recovers cleanly", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "乙".repeat(24);
    h.render(makeProps({ text: c0 + c1 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1);
    const run1 = h.timingLog[0];
    const revealed = h.getMarqueeRevealedValue();

    // Advance 600ms (~198pt out of 628pt).
    await h.advanceTime(600);
    const midPos = revealed.getNativeValue();
    assert.ok(midPos > 150 && midPos < 260, `expected mid-flight position, got ${midPos}`);

    // Scenario A: Passive native detach fires `{ finished: false }` while row stays active ->
    // must record midPos (NOT 628pt!) and schedule recovery kick to finish to 628pt.
    revealed.stopAnimation();
    assert.equal(run1.settled, true);
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 2, "passive cancellation while active must schedule recovery run");
    assert.equal(h.timingLog[1].to, 600 + MARQUEE_RIGHT_FADE_PX);

    // Scenario B: Passive native detach fires BEFORE React's pause/expand effect runs ->
    // expanding then re-collapsing must resume from saved position and finish to 628pt!
    await h.advanceTime(300);
    const posBeforeExpand = revealed.getNativeValue();
    assert.ok(posBeforeExpand < 500);
    revealed.stopAnimation(); // fires `{ finished: false }` synchronously before React updates
    const headPressable = h
      .findHostElements("Pressable")
      .find((p) => typeof p.props?.onPress === "function");
    headPressable.props.onPress(); // expand -> cancels pending recovery microtask
    h.rerenderIfDirty();
    await h.flushMicrotasks();
    assert.equal(h.findComponents("NativeSmoothMarqueeLine").length, 0);

    // Re-collapse -> must resume from posBeforeExpand (NOT mistakenly think remainingPx === 0!)
    headPressable.props.onPress();
    h.rerenderIfDirty();
    await h.flushMicrotasks();
    await h.advanceTime(3_000);
    assert.equal(
      revealed.getNativeValue(),
      600 + MARQUEE_RIGHT_FADE_PX,
      "re-collapsing after passive detach must resume and reach exact 628pt endpoint",
    );
  } finally {
    h.cleanup();
  }
});

test("unmount during active timing never triggers passive-cancel recovery or leaks timers (Round 2 P1-01)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "短短" + "乙".repeat(22);
    const c2 = "丙".repeat(24);
    h.render(makeProps({ text: c0 + c1 + c2 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1);

    await h.advanceTime(250);
    const timingsBeforeUnmount = h.timingLog.length;

    // Directly unmount while timing is actively running (sync `finished: false`
    // fires inside `stopAnimation()`). Must NOT enqueue a recovery microtask or
    // leave any active timers behind.
    h.unmount();
    await h.flushMicrotasks();
    await h.advanceTime(3_000);
    assert.equal(
      h.timingLog.length,
      timingsBeforeUnmount,
      "unmounting during active run must never launch a recovery timing",
    );
    assert.equal(h.timers.size, 0, "unmounting must leave zero active marquee/duration timers");
  } finally {
    h.cleanup();
  }
});

test("deleting trailing block while shortening surviving tail block + exact-landing shrink (Round 2 P1-02)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "短短" + "乙".repeat(22);
    const c2 = "丙".repeat(24);
    h.render(makeProps({ text: c0 + c1 + c2 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    const baseBefore = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    const chunk0KeyBefore = baseBefore.props.controller.mountedChunkKeys[0];
    const chunk1KeyBefore = baseBefore.props.controller.mountedChunkKeys[1];
    assert.equal(h.timingLog.length, 1);
    assert.equal(h.timingLog[0].to, 900 + MARQUEE_RIGHT_FADE_PX);

    // Advance 200ms (~62pt).
    await h.advanceTime(200);
    const revealed = h.getMarqueeRevealedValue();

    // Case 1: Delete chunk 2 AND simultaneously shorten surviving chunk 1 to "短短" (50pt).
    h.render(makeProps({ text: c0 + "短短" }));
    await h.flushMicrotasks();
    const baseRevised = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true);
    assert.equal(
      baseRevised.props.controller.mountedChunkKeys[0],
      chunk0KeyBefore,
      "unchanged sealed chunk 0 must keep its stable key",
    );
    assert.notEqual(
      baseRevised.props.controller.mountedChunkKeys[1],
      chunk1KeyBefore,
      "revised surviving chunk 1 must bump its local revision key so Fabric re-measures it",
    );
    // Immediate retarget uses surviving cached widths (628pt) without consuming shrink permission yet.
    assert.equal(h.timingLog[h.timingLog.length - 1].to, 600 + MARQUEE_RIGHT_FADE_PX);

    // Now remounted chunk 1 reports its genuine shortened width (50pt) ->
    // MUST shrink further to 300 + 50 + 28 = 378pt (never locked at 628pt!).
    h.triggerChunkLayouts((idx) => (idx === 0 ? 300 : 50));
    await h.flushMicrotasks();
    assert.equal(
      h.timingLog[h.timingLog.length - 1].to,
      350 + MARQUEE_RIGHT_FADE_PX,
      "revised chunk 1 layout must shrink final target all the way down to 378pt",
    );
    await h.advanceTime(3_000);
    assert.equal(revealed.getNativeValue(), 350 + MARQUEE_RIGHT_FADE_PX);

    // Case 2: Running animation heading to 928pt reaches JS estimated ~627.8pt
    // (NOT adding 16ms first-frame lag so `estimateRevealedPx()` lands strictly
    // inside `0 <= targetW - currentPx < 0.5`, directly exercising the
    // `remainingPx < 0.5` stop branch rather than the `< currentPx - 0.5` branch!).
    const h2 = createNativeThinkingHarness();
    try {
      h2.render(makeProps({ text: c0 + c1 + c2 }));
      h2.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
      h2.triggerChunkLayouts(() => 300);
      await h2.flushMicrotasks();
      const rev2 = h2.getMarqueeRevealedValue();
      const farRun = h2.timingLog[0];
      assert.equal(farRun.to, 900 + MARQUEE_RIGHT_FADE_PX);
      // Production `estimateRevealedPx` advances linearly from `startedAt` at
      // 928 / durationMs; pick elapsed ms so `628 - estimated` is in `[0.05, 0.45)`.
      const exactMs = Math.floor((627.75 / farRun.to) * farRun.duration);
      await h2.advanceTime(exactMs);
      assert.equal(farRun.settled, false, "far run must still be running right before shrink");
      // Shrink from 3 chunks (928pt) -> 2 chunks (628pt) right inside `remainingPx < 0.5`.
      h2.render(makeProps({ text: c0 + c1 }));
      await h2.flushMicrotasks();
      assert.equal(farRun.settled, true, "stale 928pt timing must stop immediately on remainingPx < 0.5");
      assert.equal(rev2.getNativeValue(), 600 + MARQUEE_RIGHT_FADE_PX);
      await h2.advanceTime(2_000);
      assert.equal(
        rev2.getNativeValue(),
        600 + MARQUEE_RIGHT_FADE_PX,
        "stopped timing must stay anchored at 628pt without overshooting",
      );
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test("truncating to retired prefix boundary rebases retiredCount/retiredWidth cleanly without blank gap (Round 3 P1-01)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "乙".repeat(24);
    const c2 = "丙".repeat(24);
    const c3 = "丁".repeat(24);
    const c4 = "戊".repeat(24);
    const c5 = "己".repeat(24);
    h.render(makeProps({ text: c0 + c1 + c2 + c3 + c4 + c5 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();

    // Advance far enough for 2 chunks to retire (retiredCount=2, retiredWidth=600).
    await h.advanceTime(2_900, () => 300);
    const ctrlBefore = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    assert.equal(ctrlBefore.retiredCount, 2, "must have retired 2 chunks before truncation");
    assert.equal(ctrlBefore.retiredWidth, 600);

    // Truncate back to EXACTLY the first 2 chunks (`allChunks.length === 2 === retiredCount`).
    h.render(makeProps({ text: c0 + c1 }));
    await h.flushMicrotasks();
    const ctrlTrunc = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    assert.equal(ctrlTrunc.retiredCount, 0, "retiredCount must rebase to 0 when truncated to retired boundary");
    assert.equal(ctrlTrunc.retiredWidth, 0, "retiredWidth must rebase to 0 in lockstep with retiredCount");
    assert.equal(ctrlTrunc.mountedChunks.length, 2);

    const revealed = h.getMarqueeRevealedValue();
    await h.advanceTime(500);
    assert.equal(
      revealed.getNativeValue(),
      600 + MARQUEE_RIGHT_FADE_PX,
      "truncated target must be 628pt (NOT 928pt from stale retiredWidth=600)",
    );

    // Appending one more char (3rd chunk) must NOT restore stale retiredCount=2 or create blank gap.
    h.render(makeProps({ text: c0 + c1 + "新" }));
    h.triggerChunkLayouts((idx) => (idx === 2 ? 15 : 300));
    await h.flushMicrotasks();
    const ctrlAfterAppend = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    assert.equal(ctrlAfterAppend.retiredCount, 0, "appending after rebase must not revive stale retiredCount");
    assert.equal(ctrlAfterAppend.retiredWidth, 0);
    await h.advanceTime(1_000);
    assert.equal(revealed.getNativeValue(), 615 + MARQUEE_RIGHT_FADE_PX);
  } finally {
    h.cleanup();
  }
});

test("stale revision onChunkLayout after consecutive tail revisions is ignored and cannot lock shrink (Round 3 P1-02)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1Long = "短短" + "中".repeat(10) + "乙".repeat(12);
    const c1Mid = "短短" + "中".repeat(10);
    const c1Short = "短短";
    const c2 = "丙".repeat(24);

    h.render(makeProps({ text: c0 + c1Long + c2 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    await h.advanceTime(200);

    // Revision 1: shorten to c0 + c1Mid (rev 1 on chunk 1).
    h.render(makeProps({ text: c0 + c1Mid }));
    await h.flushMicrotasks();
    const ctrlRev1 = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    const rev1 = ctrlRev1.mountedChunkRevisions[1];
    assert.equal(rev1, 1);

    // Revision 2 (before rev 1's layout arrives!): shorten further to c0 + c1Short (rev 2 on chunk 1).
    h.render(makeProps({ text: c0 + c1Short }));
    await h.flushMicrotasks();
    const ctrlRev2 = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    const rev2 = ctrlRev2.mountedChunkRevisions[1];
    assert.equal(rev2, 2);

    // Out-of-order late layout from rev 1 (width 180pt) arrives AFTER rev 2 mounted ->
    // MUST be rejected (must NOT clear pending for rev 2 or lock target at 508pt!).
    ctrlRev2.onChunkLayout(1, 180, rev1);
    await h.flushMicrotasks();

    // Now genuine rev 2 layout arrives (width 50pt) -> MUST shrink all the way down to 378pt!
    ctrlRev2.onChunkLayout(1, 50, rev2);
    await h.flushMicrotasks();
    assert.equal(
      h.timingLog[h.timingLog.length - 1].to,
      350 + MARQUEE_RIGHT_FADE_PX,
      "genuine rev 2 layout must shrink target to 378pt after stale rev 1 layout was rejected",
    );
    await h.advanceTime(3_000);
    assert.equal(h.getMarqueeRevealedValue().getNativeValue(), 350 + MARQUEE_RIGHT_FADE_PX);
  } finally {
    h.cleanup();
  }
});

test("rebased truncation with >4 surviving chunks (10 -> 6) drains remaining off-window chunks without new tokens (Round 4 P1-01)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const chunks = Array.from({ length: 10 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(24));
    h.render(makeProps({ text: chunks.join("") }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();

    // Drain all 10 chunks completely (retiredCount >= 6, revealed = 3028pt).
    await h.advanceTime(12_000, () => 300);
    const revealed = h.getMarqueeRevealedValue();
    assert.equal(revealed.getNativeValue(), 10 * 300 + MARQUEE_RIGHT_FADE_PX);
    const ctrlBefore = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    assert.ok(ctrlBefore.retiredCount >= 6, `expected >=6 retired chunks, got ${ctrlBefore.retiredCount}`);

    // Truncate to first 6 chunks (triggers rebase from retiredCount >= 6 back to 0,
    // leaving chunks 4 and 5 past the 4-chunk window). Send ZERO new tokens and ZERO
    // width changes: remaining chunks 4 & 5 MUST still retire in and drain to 1828pt!
    h.render(makeProps({ text: chunks.slice(0, 6).join("") }));
    await h.flushMicrotasks();
    await h.advanceTime(4_000);
    assert.equal(
      revealed.getNativeValue(),
      6 * 300 + MARQUEE_RIGHT_FADE_PX,
      "rebased 6-chunk stream must self-drain past the 4-chunk window to exact 1828pt",
    );
  } finally {
    h.cleanup();
  }
});

test("deleting rev-0 chunk then re-appending at same index bumps revision tombstone and rejects stale rev-0 layout (Round 4 P1-02)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "乙".repeat(24);
    h.render(makeProps({ text: c0 + c1 }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();
    const ctrlInitial = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    assert.equal(ctrlInitial.mountedChunkRevisions[1], 0, "initial chunk 1 starts at rev 0");

    // Delete chunk 1 -> chunk 1 gets revision tombstone (rev 1), and out-of-bounds
    // late callback for chunk 1 is rejected while deleted.
    h.render(makeProps({ text: c0 }));
    await h.flushMicrotasks();
    ctrlInitial.onChunkLayout(1, 300, 0);
    await h.flushMicrotasks();

    // Re-append a short 15pt char at chunk index 1 -> MUST NOT reuse rev 0!
    h.render(makeProps({ text: c0 + "新" }));
    await h.flushMicrotasks();
    const ctrlReappended = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    const newRev = ctrlReappended.mountedChunkRevisions[1];
    assert.ok(newRev > 0, `re-appended chunk 1 must have bumped revision > 0, got ${newRev}`);

    // Genuine layout for new rev arrives (15pt -> target 343pt).
    ctrlReappended.onChunkLayout(1, 15, newRev);
    await h.flushMicrotasks();

    // Stale late layout from the deleted rev-0 chunk 1 (300pt) arrives out of order ->
    // MUST be rejected so target stays 343pt (NEVER pushed back to 628pt!).
    ctrlReappended.onChunkLayout(1, 300, 0);
    await h.flushMicrotasks();
    await h.advanceTime(2_000);
    assert.equal(
      h.getMarqueeRevealedValue().getNativeValue(),
      315 + MARQUEE_RIGHT_FADE_PX,
      "stale rev-0 callback from deleted chunk must not overwrite re-appended chunk width",
    );
  } finally {
    h.cleanup();
  }
});

test("rebased truncation (10 -> 6) with off-window shortened 6th chunk preserves shrink permission until late layout (Round 5 P1)", async () => {
  const h = createNativeThinkingHarness();
  try {
    const chunks = Array.from({ length: 10 }, (_, i) =>
      i === 5
        ? "短短" + String.fromCharCode(0x4e00 + i).repeat(22)
        : String.fromCharCode(0x4e00 + i).repeat(24),
    );
    h.render(makeProps({ text: chunks.join("") }));
    h.triggerRowAndLabelLayout({ rowWidth: 300, labelWidth: 28 });
    h.triggerChunkLayouts(() => 300);
    await h.flushMicrotasks();

    // Fully drain all 10 chunks (retiredCount >= 6, revealed = 3028pt).
    await h.advanceTime(12_000, () => 300);
    const revealed = h.getMarqueeRevealedValue();
    assert.equal(revealed.getNativeValue(), 10 * 300 + MARQUEE_RIGHT_FADE_PX);

    // Truncate to first 5 full chunks + shortened 6th chunk ("短短", real width 50pt).
    // Rebase starts at [0..3], so revised chunk 5 is initially OFF-WINDOW!
    h.render(makeProps({ text: chunks.slice(0, 5).join("") + "短短" }));
    await h.flushMicrotasks();

    // Let autonomous retirement pull chunk 5 into the mounted window BEFORE chunk 5's
    // fresh 50pt layout arrives (so stale cached 300pt may temporarily estimate 1828pt).
    await h.advanceTime(200);
    const ctrlWindow = h.findComponents("NativeSmoothMarqueeLine").find((l) => l.props.measure === true).props.controller;
    const localIdx5 = 5 - ctrlWindow.retiredCount;
    assert.ok(localIdx5 >= 0 && localIdx5 < ctrlWindow.mountedChunks.length, "chunk 5 must enter window via autonomous retirement");
    const rev5 = ctrlWindow.mountedChunkRevisions[localIdx5];
    assert.ok(rev5 > 0, "shortened chunk 5 must carry bumped revision");

    // Delayed genuine layout for chunk 5 arrives (50pt) -> MUST shrink target down to
    // 5*300 + 50 + 28 = 1578pt (never locked at 1828pt!).
    ctrlWindow.onChunkLayout(5, 50, rev5);
    await h.flushMicrotasks();
    await h.advanceTime(3_000);
    assert.equal(
      revealed.getNativeValue(),
      1550 + MARQUEE_RIGHT_FADE_PX,
      "delayed layout of off-window shortened chunk 5 must settle at exact 1578pt",
    );
  } finally {
    h.cleanup();
  }
});
