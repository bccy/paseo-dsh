const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
require("./register-typescript.cjs");

const {
  MARQUEE_RIGHT_FADE_PX,
  SMOOTH_MARQUEE_CATCHUP_MAX_PX_PER_SEC,
  SMOOTH_MARQUEE_DRAIN_MIN_PX_PER_SEC,
  SMOOTH_MARQUEE_MAX_PX_PER_SEC,
  SMOOTH_MARQUEE_MIN_PX_PER_SEC,
  advanceSmoothPixelOffset,
  buildHermiteEdgeFadeAlphas,
  computeAdaptiveNativeWindowSize,
  computeBucketedTrackWidth,
  computeDynamicMarqueeVelocityPxPerSec,
  computePacedMarqueeStep,
  normalizeLeftScrollStream,
  normalizeMarqueeUpdate,
  createMarqueeLineFilter,
  buildExpandedBloomSegments,
} = require("../client/thinking-text.ts");

const {
  SWEEP_BEAMS,
  SWEEP_PEAK_OPACITY_DARK,
  concentricBeamLayers,
} = require("../client/sweep-geometry.ts");

// ---------------------------------------------------------------------------
// 1. Pure math: dynamic catch-up, drain velocity, adaptive window, bucketing
// ---------------------------------------------------------------------------

test("incremental marquee matches full cleanup at every split, revision and reset", () => {
  const samples = [
    "  ### **思考**\r\n- `one`…\n\n> two。  三， 四！",
    "a…**`**…\t  \r\n\t* # headline\n•  item",
    "🐱‍👤🙌🏻 **`a`**\u00a0\u2028> 💬  end…",
    "…*…*…*…*…*…*\r\n   ###### title\n### ",
    "字。  …**````…     #\n-   > 第一行\n- * **  ",
  ];
  let previous = null;
  for (const sample of [...samples, "", "译文替换", "译文…", "译文改写"]) {
    for (let end = 0; end <= sample.length; end += 1) {
      const source = sample.slice(0, end);
      const normalized = normalizeMarqueeUpdate(source, previous);
      assert.equal(normalized, normalizeLeftScrollStream(source));
      previous = { source, normalized };
    }
  }
  assert.equal(normalizeMarqueeUpdate("译文改写后", previous), "译文改写后");
  assert.equal(normalizeMarqueeUpdate("译文更新", previous), "译文更新");
});

test("collapsed preview suppresses exact long lines across chunks without swallowing changes", () => {
  const filter = createMarqueeLineFilter();
  const original = "This long line contains the result for row 12.";
  const different = original.replace("12", "13");
  const prefix = `${original}\r\nshort\nshort\n`;
  assert.equal(filter(prefix, false), prefix);
  assert.equal(filter(prefix + original.slice(0, 7), false), prefix);
  assert.equal(filter(prefix + original + "\n", false), prefix);
  assert.equal(filter(prefix + original + "\n" + different, false), prefix + different);
  assert.equal(filter(original, false), original);
  assert.equal(filter(original + "\nThis", true), original + "\nThis");
  assert.equal(filter("🙂".repeat(12) + "\n" + "🙂".repeat(12), false), "🙂".repeat(12) + "\n" + "🙂".repeat(12));
});

test("cached code points preserve bloom segments, alpha and transparent lookahead", () => {
  const text = "文字🙌🏻，\r\n\n`line` 🐱‍👤 \n".repeat(8);
  const chars = Array.from(text);
  for (const progress of [0, 3.25, 8, 50.99, 100, 176, Infinity]) {
    for (const floor of [0, 15, 41]) {
      assert.deepEqual(
        buildExpandedBloomSegments(chars, progress, 24, floor),
        buildExpandedBloomSegments(text, progress, 24, floor),
      );
    }
  }
});

test("dynamic marquee velocity stays gentle for small tails, accelerates on large backlogs, and drains briskly", () => {
  assert.equal(computeDynamicMarqueeVelocityPxPerSec(0), 0);
  assert.equal(computeDynamicMarqueeVelocityPxPerSec(40), SMOOTH_MARQUEE_MIN_PX_PER_SEC);
  assert.ok(computeDynamicMarqueeVelocityPxPerSec(300) <= SMOOTH_MARQUEE_MAX_PX_PER_SEC);

  // Large backlog (>420pt) accelerates past 340pt/s up to catch-up ceiling so
  // fast model reasoning stays near the live tail instead of falling seconds behind.
  const v800 = computeDynamicMarqueeVelocityPxPerSec(800);
  const v2000 = computeDynamicMarqueeVelocityPxPerSec(2000);
  assert.ok(v800 > 700 && v800 < 900, `800pt backlog should speed up cleanly, got ${v800}`);
  assert.equal(v2000, SMOOTH_MARQUEE_CATCHUP_MAX_PX_PER_SEC);

  // Drain mode guarantees a brisk minimum pace to finish the remaining tail cleanly.
  assert.ok(computeDynamicMarqueeVelocityPxPerSec(80, true) >= SMOOTH_MARQUEE_DRAIN_MIN_PX_PER_SEC);
  assert.ok(computeDynamicMarqueeVelocityPxPerSec(1500, true) >= 1400);

  // Web adaptive catch-up accelerates smoothly while default call preserves legacy 340pt/s cap.
  const legacyStep = advanceSmoothPixelOffset(0, 2000, 16);
  const adaptiveStep = advanceSmoothPixelOffset(0, 2000, 16, 0, true, false);
  assert.ok(adaptiveStep > legacyStep * 3, "adaptive catch-up must track large bursts");

  // Native segment planner uses totalBacklogPx for speed and segmentPx for duration.
  const step = computePacedMarqueeStep(300, 120, 340, 1800, false);
  assert.ok(step.velocityPxPerSec > 900, `queued backlog should accelerate native step, got ${step.velocityPxPerSec}`);
  assert.ok(step.durationMs < 350, `300pt segment at high backlog should finish briskly, got ${step.durationMs}ms`);
});

test("computeAdaptiveNativeWindowSize keeps 4 for CJK, expands for narrow Latin & zero-width chunks, and computeBucketedTrackWidth quantizes", () => {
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
      totalChunks: 10,
      chunkWidths: [0, 0, 80, 80],
      lineWidth: 240,
      retireMarginPx: 48,
    }),
    5,
  );

  const wA = computeBucketedTrackWidth(0, 4, 24, 13, 240, MARQUEE_RIGHT_FADE_PX);
  const wB = computeBucketedTrackWidth(100, 4, 24, 13, 240, MARQUEE_RIGHT_FADE_PX);
  assert.equal(wA % 1024, 0);
  assert.equal(wA, wB);
});

// ---------------------------------------------------------------------------
// 2. Compact Native InlineThinking + SweepNative + Animated harness
// ---------------------------------------------------------------------------

function createNativeThinkingHarness(translation, options = {}) {
  const inlineThinkingPath = require.resolve("../client/inline-thinking.tsx");
  const sweepNativePath = require.resolve("../client/sweep-native.tsx");
  const textShimmerPath = require.resolve("../client/text-shimmer.tsx");
  const translatePath = require.resolve("../client/thinking-translate.ts");
  const rowEntrancePath = require.resolve("../client/row-entrance.tsx");

  let nowMs = 1_000;
  let nextTimerId = 1;
  const timers = new Map();
  const activeDurationSubs = new Set();
  let appActiveFlag = true;
  let pulseOwnerFlag = true;
  let strictDoubleEffect = false;

  const saved = {
    perf: globalThis.performance,
    now: Date.now,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
  };
  globalThis.performance = { now: () => nowMs };
  Date.now = () => Math.floor(nowMs);
  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, at: nowMs + Math.max(0, delay) });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  globalThis.requestAnimationFrame = undefined;
  globalThis.cancelAnimationFrame = undefined;

  const timingLog = [];
  const framesPath = require.resolve("../client/native-frames.ts");
  delete require.cache[framesPath];
  let frames;

  class FakeInterpolation {
    constructor(source, config) {
      this.source = source;
      this.config = config;
    }
    evaluate() {
      const v = this.source.getNativeValue();
      const [in0, in1] = this.config.inputRange;
      const [out0, out1] = this.config.outputRange;
      let t = in1 === in0 ? 0 : (v - in0) / (in1 - in0);
      if (t < 0 && this.config.extrapolateLeft === "clamp") t = 0;
      if (t > 1 && this.config.extrapolateRight === "clamp") t = 1;
      return out0 + (out1 - out0) * t;
    }
  }

  class FakeAnimatedValue {
    constructor(initial, config) {
      this.native = config?.useNativeDriver;
      this._value = initial;
      this.writes = [];
    }
    getNativeValue() {
      return this._value;
    }
    setValue(v) {
      this._value = v;
      this.writes.push({ at: nowMs, value: v });
    }
    interpolate(config) {
      return new FakeInterpolation(this, config);
    }
  }

  const Animated = {
    View: "Animated.View",
    Value: FakeAnimatedValue,
    ...(options.nativeTiming
      ? {
          timing(node, config) {
            let handle = null;
            let stopped = false;
            return {
              start(cb) {
                const dur = Math.max(0, Number(config.duration) || 0);
                if (dur === 0) {
                  node._value = config.toValue;
                  cb?.({ finished: true });
                  return;
                }
                const id = nextTimerId++;
                handle = id;
                timers.set(id, {
                  id,
                  at: nowMs + dur,
                  fn: () => {
                    if (stopped) return;
                    handle = null;
                    node._value = config.toValue;
                    cb?.({ finished: true });
                  },
                });
              },
              stop() {
                stopped = true;
                if (handle !== null) {
                  timers.delete(handle);
                  handle = null;
                }
              },
            };
          },
        }
      : {}),
  };

  let activeFiber = null;
  let dirty = false;
  let latestProps = null;
  let latestTree = null;
  const renderCounts = new Map();
  const stateUpdates = new Set();
  const pendingEffects = [];
  const pendingLayoutEffects = [];

  const shallowEq = (a, b) => {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && Object.is(a[k], b[k]));
  };
  const depsEq = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const makeFiber = (type) => ({
    type,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    layoutEffects: [],
    children: new Map(),
    prevProps: null,
    rendered: null,
  });

  const hooks = {
    memo: (Component) => ({ $$typeof: "memo", type: Component }),
    useState(init) {
      const f = activeFiber;
      const i = f.si++;
      if (!(i in f.states)) f.states[i] = typeof init === "function" ? init() : init;
      return [
        f.states[i],
        (v) => {
          const next = typeof v === "function" ? v(f.states[i]) : v;
          if (!Object.is(f.states[i], next)) {
            stateUpdates.add(f.type.name);
            f.states[i] = next;
            dirty = true;
          }
        },
      ];
    },
    useRef(init) {
      const f = activeFiber;
      const i = f.ri++;
      if (!(i in f.refs)) f.refs[i] = { current: init };
      return f.refs[i];
    },
    useMemo(fn, deps) {
      const f = activeFiber;
      const i = f.mi++;
      if (f.memos[i] && depsEq(f.memos[i].deps, deps)) return f.memos[i].value;
      const value = fn();
      f.memos[i] = { deps, value };
      return value;
    },
    useEffect(fn, deps) {
      const f = activeFiber;
      const i = f.ei++;
      const prev = f.effects[i];
      if (!prev || !depsEq(prev.deps, deps)) {
        const entry = { deps, fn, cleanup: prev ? prev.cleanup : null, isFirst: !prev };
        f.effects[i] = entry;
        pendingEffects.push(entry);
      }
    },
    useLayoutEffect(fn, deps) {
      const f = activeFiber;
      const i = f.li++;
      const prev = f.layoutEffects[i];
      if (!prev || !depsEq(prev.deps, deps)) {
        const entry = { deps, fn, cleanup: prev ? prev.cleanup : null, isFirst: !prev };
        f.layoutEffects[i] = entry;
        pendingLayoutEffects.push(entry);
      }
    },
  };

  function unmountFiber(f) {
    for (const c of f.children.values()) unmountFiber(c);
    f.children.clear();
    for (const e of [...f.layoutEffects, ...f.effects]) {
      if (e?.cleanup) {
        e.cleanup();
        e.cleanup = null;
      }
    }
  }

  function renderNode(node, parent, pfx) {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((c, i) => renderNode(c, parent, `${pfx}[${i}]`));
    if (!("type" in node)) return node;
    const { type, props, key } = node;
    if (type === "Fragment") return renderNode(props?.children, parent, `${pfx}.f`);
    const isMemo = type && typeof type === "object" && type.$$typeof === "memo";
    const fn = isMemo ? type.type : typeof type === "function" ? type : null;
    if (fn) {
      const slot = `${pfx}:${fn.name || "anon"}:${key ?? ""}`;
      let f = parent.children.get(slot);
      if (!f || f.type !== fn) {
        if (f) unmountFiber(f);
        f = makeFiber(fn);
        parent.children.set(slot, f);
      }
      parent._seen.add(slot);
      if (isMemo && f.prevProps && shallowEq(f.prevProps, props)) return f.rendered;
      f.prevProps = props;
      renderCounts.set(fn.name || "anon", (renderCounts.get(fn.name || "anon") ?? 0) + 1);
      f.si = f.ri = f.mi = f.ei = f.li = 0;
      f._seen = new Set();
      const prev = activeFiber;
      activeFiber = f;
      let out;
      try {
        out = fn(props);
      } finally {
        activeFiber = prev;
      }
      const rendered = renderNode(out, f, slot);
      for (const [k, cf] of f.children.entries()) {
        if (!f._seen.has(k)) {
          unmountFiber(cf);
          f.children.delete(k);
        }
      }
      f.rendered = { $$component: fn.name || "anon", props, tree: rendered };
      return f.rendered;
    }
    const nextProps = props ? { ...props } : {};
    if (props && "children" in props) {
      nextProps.children = renderNode(props.children, parent, `${pfx}.${String(type)}:${key ?? ""}`);
    }
    return { type, props: nextProps, key };
  }

  function flushQueue(q) {
    while (q.length > 0) {
      const e = q.shift();
      if (e.cleanup) {
        e.cleanup();
        e.cleanup = null;
      }
      const c = e.fn();
      e.cleanup = typeof c === "function" ? c : null;
      if (strictDoubleEffect && e.isFirst) {
        e.isFirst = false;
        if (e.cleanup) {
          e.cleanup();
          e.cleanup = null;
        }
        const c2 = e.fn();
        e.cleanup = typeof c2 === "function" ? c2 : null;
      }
    }
  }

  const originalLoad = Module._load;
  const agentVisibilityPath = require.resolve("../client/agent-visibility.ts");
  for (const p of [inlineThinkingPath, agentVisibilityPath, sweepNativePath, textShimmerPath, translatePath, ...(options.realRowEntrance ? [rowEntrancePath] : [])]) {
    delete require.cache[p];
  }
  Module._load = function load(req, parent, isMain) {
    if (req === "./native-frames") {
      frames ??= originalLoad.call(this, framesPath, parent, false);
      return {
        ...frames,
        animateNativeValue(value, from, to, duration, easing, finish) {
          assert.equal((value.node ?? value).native, true);
          const run = { from, to, duration, startedAt: nowMs, settled: false };
          timingLog.push(run);
          return frames.animateNativeValue(value, from, to, duration, easing, () => {
            run.settled = true;
            finish?.();
          });
        },
      };
    }
    if (req === "./thinking-translate" && (translation || options.previewTranslation)) {
      return {
        ...originalLoad.call(this, req, parent, isMain),
        ...(translation ? { useStreamingTranslatedThinking: translation } : null),
        ...(options.previewTranslation ? { useTranslatedThinking: options.previewTranslation } : null),
      };
    }
    if (req === "react") return hooks;
    if (req === "react/jsx-runtime") {
      return { jsx: (t, p, k) => ({ type: t, props: p, key: k }), jsxs: (t, p, k) => ({ type: t, props: p, key: k }), Fragment: "Fragment" };
    }
    if (req === "react-native") {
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
    if (req === "@getpaseo/plugin/client") return { useSettings: () => ({ status: "loading", values: undefined }) };
    if (req === "./app-active") return { useAppActive: () => appActiveFlag, isAppActiveNow: () => appActiveFlag };
    if (req === "./shared-native-clock") {
      const shared = new FakeAnimatedValue(0);
      return { useNativeClock: (active) => (active ? shared : null) };
    }
    if (req === "./shared-duration-ticker") {
      return {
        subscribeDurationTick: (fn) => {
          const id = nextTimerId++;
          const tick = () => {
            timers.set(id, {
              id,
              at: nowMs + 100,
              fn: () => {
                fn();
                if (activeDurationSubs.has(id)) tick();
              },
            });
          };
          activeDurationSubs.add(id);
          tick();
          return () => {
            activeDurationSubs.delete(id);
            timers.delete(id);
          };
        },
      };
    }
    if (req === "./newest") {
      const realNewest = originalLoad.call(this, req, parent, isMain);
      return {
        ...realNewest,
        normalizeRowTimestamp: (t) => (t instanceof Date ? t.getTime() : Number(t) || 0),
        noteRender: () => {},
        useIsPulseOwner: () => pulseOwnerFlag,
      };
    }
    if (req === "./row-entrance" && !options.realRowEntrance) {
      return {
        AnimatedBodyParagraph: ({ children }) => children,
        RowEntrance: ({ children }) => children,
        SCROLL_BOX_TEST_ID: "scroll-box",
        renderInkTrailText: (t) => t,
        shouldCollapseOnBodyPress: () => true,
        useInkStreamReveal: () => ({ labelProgress: Infinity, summaryProgress: Infinity }),
      };
    }
    if (req === "./row-status-icon") return { RowStatusIcon: ({ children }) => children, resolveThinkingIconStatus: (g) => (g ? "thinking" : "idle") };
    if (req === "./shimmer-css") return { SHIMMER_SUPPORTED: false, ensureShimmerStyles: () => {}, isLightColor: () => false, setShimmerColor: () => {} };
    if (req === "./locale") return { currentLocale: () => "zh-CN" };
    if (req === "./use-locale") {
      return { useLocaleText: () => ({ thinking: "思考", expandThinking: "展开思考", collapseThinking: "收起思考", rowStatus: { thinking: "思考中" } }) };
    }
    return originalLoad.call(this, req, parent, isMain);
  };

  const { InlineThinking, resetThinkingDurationsForTests } = require(inlineThinkingPath);
  resetThinkingDurationsForTests();
  let root = makeFiber("ROOT");

  function render(props) {
    latestProps = props;
    let guard = 0;
    do {
      dirty = false;
      root._seen = new Set();
      latestTree = renderNode({ type: InlineThinking, props, key: "root" }, root, "root");
      for (const [k, cf] of root.children.entries()) {
        if (!root._seen.has(k)) {
          unmountFiber(cf);
          root.children.delete(k);
        }
      }
      flushQueue(pendingLayoutEffects);
      flushQueue(pendingEffects);
      guard += 1;
    } while (dirty && guard < 12);
    return latestTree;
  }

  const rerenderIfDirty = () => (dirty && latestProps ? render(latestProps) : latestTree);
  async function flushMicrotasks() {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      rerenderIfDirty();
    }
  }
  function walk(node, visit) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((n) => walk(n, visit));
    visit(node);
    if ("tree" in node) walk(node.tree, visit);
    if (node.props && "children" in node.props) walk(node.props.children, visit);
  }
  const findComponents = (name) => {
    const out = [];
    walk(latestTree, (n) => {
      if (n.$$component === name) out.push(n);
    });
    return out;
  };
  const findHost = (type) => {
    const out = [];
    walk(latestTree, (n) => {
      if (n.type === type) out.push(n);
    });
    return out;
  };
  function layoutChrome({ rowWidth = 300, labelWidth = 28, sweepWidth = 260, sweepHeight = 20 } = {}) {
    findHost("Pressable").find((p) => p.props?.onLayout)?.props.onLayout({ nativeEvent: { layout: { width: rowWidth, height: 24 } } });
    rerenderIfDirty();
    findHost("Text").find((t) => t.props?.onLayout && t.props?.children?.[0] === "思考")?.props.onLayout({ nativeEvent: { layout: { width: labelWidth, height: 20 } } });
    rerenderIfDirty();
    findHost("View").find((v) => v.props?.onLayout)?.props.onLayout({ nativeEvent: { layout: { width: sweepWidth, height: sweepHeight } } });
    rerenderIfDirty();
  }
  const baseLine = () => findComponents("NativeSmoothMarqueeLine")
    .find((line) => line.props.chunks[0]?.props.measure);
  function layoutChunks(widthFn) {
    const base = baseLine();
    if (!base) return 0;
    const chunks = [];
    walk(base, (n) => {
      if (n.$$component === "NativeMarqueeChunk") chunks.push(n);
    });
    for (const c of chunks) {
      const w = typeof widthFn === "function" ? widthFn(c.props.chunkIndex, c.props.text) : widthFn;
      if (typeof w === "number" && w >= 0) c.props.onChunkLayout(c.props.chunkIndex, w);
    }
    rerenderIfDirty();
    return chunks.length;
  }
  async function advanceTime(ms, autoWidthFn = null) {
    const endAt = nowMs + ms;
    let guard = 0;
    while (guard++ < 600) {
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= endAt && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      nowMs = next.at;
      timers.delete(next.id);
      next.fn();
      rerenderIfDirty();
      await flushMicrotasks();
      if (autoWidthFn) {
        layoutChunks(autoWidthFn);
        await flushMicrotasks();
      }
    }
    nowMs = endAt;
    rerenderIfDirty();
    await flushMicrotasks();
  }
  const getRevealed = () => baseLine()?.props.controller.innerX?.source ?? null;

  return {
    render,
    rerenderIfDirty,
    flushMicrotasks,
    advanceTime,
    findComponents,
    findHost,
    layoutChrome,
    layoutChunks,
    baseLine,
    getRevealed,
    setAppActive: (v) => {
      appActiveFlag = v;
    },
    setPulseOwner: (v) => {
      pulseOwnerFlag = v;
    },
    setStrictDoubleEffect: (v) => {
      strictDoubleEffect = v;
    },
    timingLog,
    timers,
    renderCounts,
    stateUpdates,
    unmount() {
      unmountFiber(root);
      root = makeFiber("ROOT");
    },
    cleanup() {
      unmountFiber(root);
      timers.clear();
      activeDurationSubs.clear();
      Module._load = originalLoad;
      globalThis.performance = saved.perf;
      Date.now = saved.now;
      globalThis.setTimeout = saved.setTimeout;
      globalThis.clearTimeout = saved.clearTimeout;
      globalThis.requestAnimationFrame = saved.raf;
      globalThis.cancelAnimationFrame = saved.caf;
      resetThinkingDurationsForTests();
    },
  };
}

const makeProps = ({ text, phase = "streaming", timestamp = 1_700_000_000_000, agentId = "ag-think-1" }) => ({
  agentId,
  host: { id: "host-1" },
  timestamp: new Date(timestamp),
  layout: { compact: false },
  theme: { colors: { foreground: "#ffffff", foregroundMuted: "#999999", surface0: "#111111" } },
  item: { data: { text, phase } },
});

// ---------------------------------------------------------------------------
// 3. Focused behavioral & regression tests
// ---------------------------------------------------------------------------

test("history mounts without a settle timer and starts scrolling on live continuation", async () => {
  const harness = createNativeThinkingHarness();
  try {
    const text = "已完成的历史记录。";
    harness.render(makeProps({ text, phase: "complete" }));
    harness.layoutChrome();
    await harness.flushMicrotasks();
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.baseLine(), undefined);
    harness.render(makeProps({ text: text + "继续输出。" }));
    harness.layoutChunks(() => 210);
    await harness.flushMicrotasks();
    assert.ok(harness.getRevealed());
    assert.equal(harness.timingLog.length, 1);
  } finally {
    harness.cleanup();
  }
});

test("fast 450-char Chinese thought accelerates dynamically to keep up and smoothly drains to the very end on settle", async () => {
  const h = createNativeThinkingHarness();
  try {
    // Simulate a fast model emitting 432 Chinese chars (~5,616pt) in 3.0s (~144 chars/sec),
    // then completing thinking while the main answer streams below.
    const widthFn = (_idx, txt) => Array.from(txt).length * 13;
    let text = "";
    h.render(makeProps({ text: "开始高速推理分析" }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    text = "开始高速推理分析";
    h.layoutChunks(widthFn);
    await h.flushMicrotasks();

    const revealed = h.getRevealed();
    for (let i = 0; i < 15; i += 1) {
      text += "持续高速思考输出一二三四五六七八九十甲乙丙丁戊己庚辛";
      h.render(makeProps({ text }));
      h.layoutChunks(widthFn);
      await h.advanceTime(200, widthFn);
    }

    const totalExpected = Array.from(text).length * 13 + MARQUEE_RIGHT_FADE_PX;
    const progressAtThinkingEnd = revealed.getNativeValue();
    // With dynamic catch-up (vs old 340pt/s cap which only reached ~1,020pt = 18%),
    // the marquee must already be well past 60% of the 5,600pt thought!
    assert.ok(
      progressAtThinkingEnd > totalExpected * 0.6,
      `dynamic catch-up must keep close to live tail: got ${progressAtThinkingEnd} / ${totalExpected}`,
    );

    // Thinking finishes (`phase: "complete"`): after the 300ms settle window, the
    // marquee MUST drain the remaining tail to the very end BEFORE switching back to static preview!
    h.render(makeProps({ text: text + "\n第二段", phase: "complete" }));
    await h.advanceTime(350, widthFn);
    // Still draining smoothly (not abruptly cut off at 300ms!).
    assert.ok(
      h.findComponents("NativeSmoothMarqueeLine").length > 0 ||
        revealed.getNativeValue() >= totalExpected - 1,
      "marquee must finish draining remaining tail instead of cutting off mid-thought",
    );

    await h.advanceTime(2_000, widthFn);
    const finalExpected = Array.from((text + " 第二段").trim()).length * 13 + MARQUEE_RIGHT_FADE_PX;
    const settledRuns = h.timingLog.filter((r) => r.settled);
    assert.ok(settledRuns.length > 0, "draining runs must finish cleanly");
    assert.equal(
      Math.max(...settledRuns.map((r) => r.to)),
      finalExpected,
      "marquee must reach the exact end of the thought before settling",
    );
    assert.equal(
      h.findComponents("NativeSmoothMarqueeLine").length,
      0,
      "once drained to the end, marquee cleanly unmounts back to static first-line preview",
    );
  } finally {
    h.cleanup();
  }
});

test("deferred target handoff completes via proactive timer and completion fallback without stalling", async () => {
  const h = createNativeThinkingHarness();
  try {
    const c0 = "甲".repeat(24);
    const c1 = "乙".repeat(24);
    const c2 = "丙".repeat(24);
    h.render(makeProps({ text: c0 + c1 }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    h.layoutChunks(() => 200);
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1, "initial layouts coalesce into 1 timing");

    await h.advanceTime(300);
    h.render(makeProps({ text: c0 + c1 + c2 }));
    h.layoutChunks((idx) => (idx === 2 ? 90 : 200));
    await h.flushMicrotasks();
    assert.equal(h.timingLog.length, 1, "similar-speed deferred target does not interrupt active run");

    await h.advanceTime(3_000);
    assert.equal(h.getRevealed().getNativeValue(), 490 + MARQUEE_RIGHT_FADE_PX);
  } finally {
    h.cleanup();
  }
});

test("narrow Latin 4x80pt and 18x30pt chunks adaptively expand past retirement threshold without deadlocking", async () => {
  const h = createNativeThinkingHarness();
  try {
    const full = Array.from({ length: 10 }, (_, i) => String.fromCharCode(97 + i).repeat(24)).join("");
    h.render(makeProps({ text: full }));
    h.layoutChrome({ rowWidth: 296, labelWidth: 28 });
    for (let i = 0; i < 4; i += 1) {
      h.layoutChunks(() => 80);
      await h.flushMicrotasks();
    }
    const base = h.baseLine();
    assert.ok(base.props.controller.mountedChunks.length >= 6);
    await h.advanceTime(5_000, () => 80);
    assert.equal(h.getRevealed().getNativeValue(), 10 * 80 + MARQUEE_RIGHT_FADE_PX);
  } finally {
    h.cleanup();
  }
});

test("single-texture zero-clone SweepNative visual contract, retirement screen continuity, and off-window 0 re-renders", async () => {
  const h = createNativeThinkingHarness();
  try {
    let text = Array.from({ length: 6 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(24)).join("");
    h.render(makeProps({ text }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28, sweepWidth: 260, sweepHeight: 20 });
    h.layoutChunks(() => 300);
    await h.flushMicrotasks();

    // Verify 0 text clones: exactly 1 NativeSmoothMarqueeLine (with measure=true) + 1 PNG veil Image + 16+14 Hermite strips.
    const lines = h.findComponents("NativeSmoothMarqueeLine");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].props.chunks[0].props.measure, true);
    const veilImages = h.findHost("Image").filter((img) => img.props?.resizeMode === "stretch");
    assert.equal(veilImages.length, 1);
    assert.equal(veilImages[0].props.tintColor, "#111111");
    assert.equal(buildHermiteEdgeFadeAlphas(16, "left").length, 16);
    assert.equal(buildHermiteEdgeFadeAlphas(14, "right").length, 14);

    // Off-window appends keep the single marquee copy & chunks at 0 re-renders!
    const beforeLines = h.renderCounts.get("NativeSmoothMarqueeLine");
    const beforeChunks = h.renderCounts.get("NativeMarqueeChunk");
    const beforeVeil = h.renderCounts.get("NativeMarqueeEdgeVeil");
    for (let i = 0; i < 8; i += 1) {
      text += "新".repeat(12);
      h.render(makeProps({ text }));
    }
    assert.equal(h.renderCounts.get("NativeSmoothMarqueeLine"), beforeLines);
    assert.equal(h.renderCounts.get("NativeMarqueeChunk"), beforeChunks);
    assert.equal(h.renderCounts.get("NativeMarqueeEdgeVeil"), beforeVeil);

    // Screen X of chunk 1 stays continuous across chunk 0 retirement.
    const sampleChunk1X = () => {
      const c = h.baseLine().props.controller;
      const clip = typeof c.clipX === "number" ? c.clipX : c.clipX.evaluate();
      return clip + c.innerX.evaluate() + c.retiredWidth + (1 - c.retiredCount) * 300;
    };
    await h.advanceTime(300, () => 300);
    const xPre = sampleChunk1X();
    const posPre = h.getRevealed().getNativeValue();
    await h.advanceTime(1_000, () => 300);
    const cPost = h.baseLine().props.controller;
    assert.ok(cPost.retiredCount >= 1, "chunk 0 must have retired");
    const xPost = sampleChunk1X();
    const posPost = h.getRevealed().getNativeValue();
    assert.ok(Math.abs((xPost - xPre) + (posPost - posPre)) < 1e-6);
  } finally {
    h.cleanup();
  }
});

test("marquee detaches saturated edge transforms, restores them on resize, and never clears the old row", async () => {
  const harness = createNativeThinkingHarness();
  try {
    const width = (_index, chunk) => Array.from(chunk).length * 13;
    const text = "一二三四五六七八九十".repeat(40);
    const current = () => harness.baseLine().props.controller;
    const sample = (value) => typeof value === "number" ? value : value.evaluate();
    const checkEdges = () => {
      const controller = current();
      const position = harness.getRevealed().getNativeValue();
      const limit = controller.lineWidth;
      const clamp = (amount) => Math.min(1, Math.max(0, amount));
      assert.ok(Math.abs(sample(controller.clipX) - (clamp(position / limit) * limit - limit)) < 1e-6);
      assert.equal(sample(controller.leftFadeOpacity), clamp((position - limit) / 36));
      assert.equal(sample(controller.rightFadeOpacity), clamp(position / 28));
      assert.equal(harness.findComponents("NativeSmoothMarqueeLine").length, 1);
      assert.equal(harness.findComponents("NativeMarqueeEdgeVeil").length, 1);
    };
    harness.render(makeProps({ text }));
    harness.layoutChrome();
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    const motion = harness.getRevealed();
    for (let frame = 0; frame < 40; frame++) {
      await harness.advanceTime(17, width);
      checkEdges();
    }
    assert.equal(current().clipX, 0);
    assert.equal(current().leftFadeOpacity, 1);
    assert.equal(current().rightFadeOpacity, 1);
    const position = motion.getNativeValue();
    await harness.advanceTime(150, width);
    assert.ok(motion.getNativeValue() > position);
    harness.layoutChrome({ rowWidth: 1500 });
    checkEdges();
    assert.ok(sample(current().clipX) < 0);
    harness.layoutChrome({ rowWidth: 300 });
    checkEdges();
    assert.equal(current().clipX, 0);
    const count = motion.writes.length;
    harness.render(makeProps({ text: "新的思考行", timestamp: 1_700_000_009_999 }));
    assert.equal(harness.getRevealed().getNativeValue(), 0);
    assert.equal(sample(current().clipX), -current().lineWidth);
    assert.equal(sample(current().leftFadeOpacity), 0);
    assert.equal(sample(current().rightFadeOpacity), 0);
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(100, width);
    assert.equal(motion.writes.length, count);
    assert.ok(harness.getRevealed().getNativeValue() > 0);
  } finally {
    harness.cleanup();
  }
});

test("lifecycle safety: StrictMode replay, background/foreground, expand/collapse, and clean unmount with 0 leaked timers", async () => {
  const h = createNativeThinkingHarness();
  try {
    h.setStrictDoubleEffect(true);
    const text = "生命周期测试思考内容一二三四五六七八九十甲乙丙丁戊己庚辛壬癸";
    h.render(makeProps({ text }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    h.layoutChunks((i) => (i === 0 ? 300 : 120));
    await h.flushMicrotasks();
    assert.ok(h.timingLog.length >= 1);

    const revealed = h.getRevealed();
    const writesBeforeBg = revealed.writes.length;
    h.setAppActive(false);
    h.render(makeProps({ text }));
    await h.flushMicrotasks();
    await h.advanceTime(600);
    assert.equal(revealed.writes.length, writesBeforeBg);

    h.setAppActive(true);
    h.render(makeProps({ text }));
    await h.flushMicrotasks();

    // Expand -> unmounts marquee; collapse -> resumes; unmount -> 0 timers & 0 recovery runs.
    const pressable = h.findHost("Pressable").find((p) => typeof p.props?.onPress === "function");
    pressable.props.onPress();
    h.rerenderIfDirty();
    assert.equal(h.findComponents("NativeSmoothMarqueeLine").length, 0);
    pressable.props.onPress();
    h.rerenderIfDirty();
    await h.flushMicrotasks();

    const timingsBeforeUnmount = h.timingLog.length;
    h.unmount();
    await h.flushMicrotasks();
    await h.advanceTime(2_000);
    assert.equal(h.timingLog.length, timingsBeforeUnmount);
    assert.equal(h.timers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("a resumed thought keeps its scroll position after settle, drain and timestamp advance", async () => {
  const harness = createNativeThinkingHarness();
  try {
    const text = "正在逐项核对已收到的内容。".repeat(18);
    const width = (_index, chunk) => Array.from(chunk).length * 13;
    harness.render(makeProps({ text }));
    harness.layoutChrome();
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(1100, width);
    const before = harness.getRevealed().getNativeValue();
    assert.ok(before > 600);
    harness.render(makeProps({ text, phase: "complete" }));
    await harness.advanceTime(1800, width);
    assert.equal(harness.baseLine(), undefined);
    const starts = harness.timingLog.length;
    await harness.advanceTime(300, width);
    assert.equal(harness.timingLog.length, starts);
    harness.render(makeProps({ text: text + "继续核对下一项。", timestamp: 1_700_000_004_000 }));
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    assert.ok(harness.getRevealed().getNativeValue() >= before);
    assert.ok(harness.baseLine().props.controller.retiredCount > 0);
    harness.render(makeProps({ text: "另一条思考从头开始。", timestamp: 1_700_000_006_000 }));
    assert.equal(harness.getRevealed().getNativeValue(), 0);
    assert.equal(harness.baseLine().props.controller.retiredCount, 0);
  } finally {
    harness.cleanup();
  }
});

test("CS-02 a revised translation remeasures from the first changed chunk and restores retired text", async () => {
  let current = "暂".repeat(408);
  const harness = createNativeThinkingHarness(() => ({
    translated: current, marqueeTranslated: current, latestTranslatedLine: current, pending: false,
  }));
  try {
    let text = "A long sentence awaiting its final punctuation ".repeat(8).trim();
    const width = (_index, chunk) => chunk.length * (chunk.startsWith("暂") ? 13 : 8);
    const controller = () => harness.baseLine().props.controller;
    const position = () => harness.getRevealed().getNativeValue();
    harness.render(makeProps({ text }));
    harness.layoutChrome();
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(1100, width);
    assert.ok(controller().retiredCount > 1);
    const prior = position();
    const previousLayout = controller().onChunkLayout;
    current += "追".repeat(48);
    text += " and more";
    harness.render(makeProps({ text }));
    assert.equal(position(), prior);
    current = "暂".repeat(24) + "改".repeat(432);
    text += ".";
    harness.render(makeProps({ text }));
    assert.equal(controller().retiredCount, 1);
    assert.equal(controller().retiredWidth, 312);
    assert.equal(position(), 312);
    assert.ok(controller().mountedChunks[0].startsWith("改"));
    previousLayout(1, 3000);
    await harness.advanceTime(150);
    assert.equal(position(), 312);
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(1100, width);
    assert.ok(controller().retiredCount > 1);
    assert.equal(controller().retiredWidth, 312 + (controller().retiredCount - 1) * 192);
    current = "终".repeat(456);
    harness.render(makeProps({ text }));
    assert.equal(controller().retiredCount, 0);
    assert.equal(controller().retiredWidth, 0);
    assert.equal(position(), 0);
    assert.ok(controller().mountedChunks[0].startsWith("终"));
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(1100, width);
    assert.ok(controller().retiredCount > 0);
    current = "短译文";
    harness.render(makeProps({ text }));
    assert.equal(controller().retiredCount, 0);
    assert.deepEqual(controller().mountedChunks, [current]);
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(1000, width);
    assert.ok(position() > 0 && position() < 100);
  } finally {
    harness.cleanup();
  }
});

test("temporary translation gaps keep the committed marquee, never another agent's text", async () => {
  const first = "第一段已经翻译完成。";
  const whole = first + "第二段接着显示。".repeat(10);
  let current = whole;
  const harness = createNativeThinkingHarness(() => ({
    translated: current,
    marqueeTranslated: current,
    latestTranslatedLine: current,
    pending: current === "",
  }));
  try {
    let text = "A new sentence is ready. ";
    const width = (_index, chunk) => chunk.length * 13;
    harness.render(makeProps({ text }));
    harness.layoutChrome();
    harness.layoutChunks(width);
    await harness.flushMicrotasks();
    await harness.advanceTime(460, width);
    const prior = harness.getRevealed().getNativeValue();
    assert.ok(prior > 0);
    for (current of ["", first, whole + "下一段。"]) {
      text += "More. ";
      harness.render(makeProps({ text }));
      harness.layoutChunks(width);
      await harness.flushMicrotasks();
      assert.ok(harness.getRevealed().getNativeValue() >= prior);
      assert.ok(harness.baseLine().props.controller.mountedChunks.join("").startsWith(whole));
    }
    current = "";
    harness.render(makeProps({ text, agentId: "other" }));
    assert.equal(harness.baseLine(), undefined);
  } finally {
    harness.cleanup();
  }
});

test("only the expanded body requests ink frames and collapse cancels the pending frame", () => {
  const harness = createNativeThinkingHarness();
  const frames = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++nextId, callback);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  try {
    const initial = "已显示的第一段。\n\n第二段";
    harness.render(makeProps({ text: initial }));
    const head = harness.findHost("Pressable").find((node) => node.props.onPress);
    head.props.onPress();
    harness.rerenderIfDirty();
    assert.equal(frames.size, 0);
    const text = initial + "后续追加的文字应逐字显示，保留已显示的段落。";
    harness.render(makeProps({ text }));
    assert.equal(frames.size, 1);
    harness.stateUpdates.clear();
    const [id, nextFrame] = frames.entries().next().value;
    frames.delete(id);
    nextFrame(1040);
    assert.deepEqual([...harness.stateUpdates], ["ExpandedThinkingBody"]);
    harness.rerenderIfDirty();
    assert.equal(frames.size, 1);
    head.props.onPress();
    harness.rerenderIfDirty();
    assert.equal(frames.size, 0);
    head.props.onPress();
    harness.rerenderIfDirty();
    assert.ok(harness.findHost("Text").some((node) => node.props.selectable && node.props.children === text));
    assert.equal(frames.size, 0);
  } finally {
    harness.cleanup();
  }
});

test("next message or tool row arriving (pulse ownership lost) stops thinking marquee immediately", async () => {
  const h = createNativeThinkingHarness();
  try {
    const text = "正在思考很长的一段分析内容".repeat(12);
    h.render(makeProps({ text }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    h.layoutChunks(() => 300);
    await h.flushMicrotasks();
    assert.ok(h.findComponents("NativeSmoothMarqueeLine").length >= 1, "marquee running while newest row");

    // Next assistant message or tool row appears below -> pulse ownership flips false.
    h.setPulseOwner(false);
    h.render(makeProps({ text, phase: "complete" }));
    await h.flushMicrotasks();
    assert.equal(
      h.findComponents("NativeSmoothMarqueeLine").length,
      0,
      "thinking marquee must stop & unmount immediately once next message/tool row arrives",
    );
  } finally {
    h.cleanup();
  }
});

test("P1-07/P2-06 native CoreAnimation timing preserves marquee progress on non-prefix revision and flips fixedEdges", async () => {
  const prefix = "一二三四五六七八九十".repeat(25);
  let translatedMarquee = `${prefix}甲乙丙丁戊己庚辛壬癸`;
  const h = createNativeThinkingHarness(
    () => ({
      translated: translatedMarquee,
      marqueeTranslated: translatedMarquee,
      latestTranslatedLine: translatedMarquee,
      pending: false,
      failed: false,
      disabled: false,
      used: true,
    }),
    { nativeTiming: true },
  );
  try {
    const width = (_index, chunk) => Array.from(chunk).length * 13;
    const rawText1 = "Thinking step one: analyzing architecture details and verifying constraints carefully.";
    h.render(makeProps({ text: rawText1 }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    h.layoutChunks(width);
    await h.flushMicrotasks();
    assert.ok(h.timingLog.length >= 1, "native timing animation started");

    // Advance 450ms into the very first native timing animation (wrapped.current is still 0!).
    await h.advanceTime(450, width);
    const beforeCtrl = h.baseLine().props.controller;
    assert.equal(beforeCtrl.resetKey, "0:zh:0");

    // Trigger a non-prefix revision of the translated marquee while keeping the same thought row epoch.
    translatedMarquee = `${prefix}修订后的新尾部内容继续流式展开`;
    h.render(makeProps({ text: `${rawText1} Adding more reasoning details now.` }));
    const afterCtrl = h.baseLine().props.controller;
    assert.equal(afterCtrl.resetKey, "0:zh:1", "non-prefix revision must increment revision within same epoch");
    const restarted = h.getRevealed();
    assert.ok(
      restarted.getNativeValue() > 200,
      `non-prefix revision mid-flight must preserve estimated native progress instead of jumping back to 0 (got ${restarted.getNativeValue()})`,
    );

    // Continue running past edgeLimit so chunks retire; fixedEdges must flip to static 0/1/1 under native timing.
    h.layoutChunks(width);
    await h.flushMicrotasks();
    await h.advanceTime(1200, width);
    const saturatedCtrl = h.baseLine().props.controller;
    assert.ok(saturatedCtrl.retiredWidth >= saturatedCtrl.lineWidth + 36, "expected chunks to retire past edgeLimit");
    assert.equal(saturatedCtrl.clipX, 0, "fixedEdges clipX must saturate under native timing");
    assert.equal(saturatedCtrl.leftFadeOpacity, 1, "fixedEdges leftFadeOpacity must saturate under native timing");
    assert.equal(saturatedCtrl.rightFadeOpacity, 1, "fixedEdges rightFadeOpacity must saturate under native timing");
  } finally {
    h.cleanup();
  }
});

test("collapsed thinking line immediately shows static live-tail Chinese instead of holding on 推理中… before first sentence closes", async () => {
  let state = {
    translated: "",
    marqueeTranslated: "",
    latestTranslatedLine: "",
    pending: true,
    failed: false,
    disabled: false,
    used: true,
  };
  const h = createNativeThinkingHarness(() => state, { nativeTiming: true });
  try {
    const collectText = (node, out = []) => {
      if (typeof node === "string") {
        out.push(node);
      } else if (Array.isArray(node)) {
        for (const child of node) collectText(child, out);
      } else if (node && typeof node === "object") {
        if ("tree" in node) collectText(node.tree, out);
        if (node.props && "children" in node.props) collectText(node.props.children, out);
      }
      return out;
    };
    const allText = () => h.findHost("Text").flatMap((t) => collectText(t)).join("");

    // Stage 1: translation pending, no Chinese yet -> show 推理中… placeholder, no raw English, no marquee.
    h.render(makeProps({ text: "Inspecting authentication flow", phase: "streaming" }));
    h.layoutChrome({ rowWidth: 300, labelWidth: 28 });
    await h.flushMicrotasks();
    const stage1Text = allText();
    assert.ok(stage1Text.includes("推理中…"), `expected 推理中… while pending, got: ${stage1Text}`);
    assert.equal(stage1Text.includes("Inspecting"), false, "must not flash raw English while pending");
    assert.equal(h.findComponents("NativeSmoothMarqueeLine").length, 0);

    // Stage 2: liveTail Chinese arrived, but first sentence has not closed yet (marqueeTranslated === "").
    // Collapsed row must show the Chinese preview statically right away (not stuck on 推理中…),
    // while keeping marquee inactive so word-order inversions cannot jump.
    state = {
      ...state,
      translated: "正在检查认证流程和令牌刷新逻辑…",
      marqueeTranslated: "",
      latestTranslatedLine: "正在检查认证流程和令牌刷新逻辑",
      pending: false,
    };
    h.render(makeProps({ text: "Inspecting authentication flow and token refresh logic", phase: "streaming" }));
    await h.flushMicrotasks();
    const stage2Text = allText();
    assert.equal(stage2Text.includes("推理中…"), false, `must not stay on 推理中… once Chinese live-tail exists: ${stage2Text}`);
    assert.ok(stage2Text.includes("正在检查认证流程和令牌刷新逻辑"), `expected static Chinese live-tail in collapsed row: ${stage2Text}`);
    assert.equal(h.findComponents("NativeSmoothMarqueeLine").length, 0, "marquee stays off until first sentence closes");

    // Stage 3: first sentence closes and marqueeTranslated commits -> native smooth marquee engages.
    state = {
      ...state,
      translated: "正在检查认证流程和令牌刷新逻辑。",
      marqueeTranslated: "正在检查认证流程和令牌刷新逻辑。",
      latestTranslatedLine: "正在检查认证流程和令牌刷新逻辑。",
      pending: false,
    };
    h.render(makeProps({ text: "Inspecting authentication flow and token refresh logic.\n", phase: "streaming" }));
    await h.flushMicrotasks();
    assert.ok(h.findComponents("NativeSmoothMarqueeLine").length >= 1, "marquee starts once closed Chinese commits");
  } finally {
    h.cleanup();
  }
});

test("InlineThinking keeps historical collapsed thoughts strictly zero-upstream across miss/hover/pressIn and retains retry + mode controls after switching to original on failure", async () => {
  // Part A: real thinking-translate integration inside InlineThinking.
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const lookupCalls = [];
  const upstreamCalls = [];
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) => {
    lookupCalls.push([...texts]);
    return texts.map(() => ({ hit: false }));
  });
  const unregisterTrans = translateMod.registerThinkingTranslator(async (text) => {
    upstreamCalls.push(text);
    return `译:${text.slice(0, 12)}`;
  });
  try {
    const historicalText =
      "Historical reasoning paragraph that was never cached before reopening the session.\nSecond line of historical reasoning.";
    h.render(makeProps({ text: historicalText, phase: "complete" }));
    h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h.flushMicrotasks();
    await h.advanceTime(30);
    await h.flushMicrotasks();

    // Hover and press-in on collapsed historical row must NOT trigger upstream translation.
    const headPressable = h.findHost("Pressable")[0];
    assert.ok(headPressable, "expected collapsed row head Pressable");
    headPressable.props.onHoverIn?.();
    headPressable.props.onPressIn?.();
    await h.flushMicrotasks();
    await h.advanceTime(30);
    await h.flushMicrotasks();
    assert.ok(lookupCalls.length >= 1, "collapsed historical row must query daemon cache");
    assert.equal(
      upstreamCalls.length,
      0,
      "collapsed historical row must trigger ZERO upstream translations on mount, cache miss, hover, or pressIn",
    );

    // Clicking the row to expand flips cacheOnly -> false and immediately starts upstream translation.
    headPressable.props.onPress?.();
    await h.flushMicrotasks();
    await h.advanceTime(30);
    await h.flushMicrotasks();
    assert.equal(upstreamCalls.length, 1, "expanding the row must trigger upstream translation");
  } finally {
    unregisterLookup();
    unregisterTrans();
    h.cleanup();
  }

  // Part B: switching to "原文" before a failure must NOT hide the retry button or mode selector.
  let retryCount = 0;
  let mockState = {
    translated: "第一段译文",
    marqueeTranslated: "第一段译文",
    latestTranslatedLine: "第一段译文",
    pending: false,
    failedCount: 0,
    retryFailed: () => {
      retryCount += 1;
    },
    cacheLookupSettled: true,
  };
  const hUi = createNativeThinkingHarness(() => mockState, { nativeTiming: true });
  try {
    const collectText = (node, out = []) => {
      if (typeof node === "string") out.push(node);
      else if (Array.isArray(node)) for (const c of node) collectText(c, out);
      else if (node && typeof node === "object") {
        if ("tree" in node) collectText(node.tree, out);
        if (node.props && "children" in node.props) collectText(node.props.children, out);
      }
      return out;
    };
    const findButtonByLabel = (label) =>
      hUi.findHost("Pressable").find((p) => collectText(p).join("").trim() === label);

    hUi.render(makeProps({ text: "First sentence.\nSecond sentence.", phase: "complete" }));
    hUi.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await hUi.flushMicrotasks();

    // Expand the row -> simple "查看原文" toggle appears.
    hUi.findHost("Pressable")[0].props.onPress();
    await hUi.flushMicrotasks();
    const originalBtn = findButtonByLabel("查看原文");
    assert.ok(originalBtn, "expected 查看原文 toggle button when expanded");

    // Switch to original view, then simulate translation failing completely (`translated: ""`, `failedCount: 1`).
    originalBtn.props.onPress({ stopPropagation() {} });
    await hUi.flushMicrotasks();
    mockState = {
      ...mockState,
      translated: "",
      marqueeTranslated: "",
      latestTranslatedLine: "",
      pending: false,
      failedCount: 1,
    };
    hUi.render(makeProps({ text: "First sentence.\nSecond sentence.", phase: "complete" }));
    await hUi.flushMicrotasks();

    const retryBtn = findButtonByLabel("重试");
    assert.ok(retryBtn, "retry button must remain visible even when viewing original and translation failed");
    assert.ok(findButtonByLabel("查看译文"), "查看译文 toggle must remain visible after failure in original view");
    retryBtn.props.onPress({ stopPropagation() {} });
    await hUi.flushMicrotasks();
    assert.equal(retryCount, 1, "clicking 重试 must invoke retryFailed()");
  } finally {
    hUi.cleanup();
  }
});

test("expanded thinking blooms smoothly when completed historical translation arrives, keeps blooming across live-tail rewrites without blanking, and decouples trailing ellipsis", async () => {
  let mockState = {
    translated: "",
    marqueeTranslated: "",
    latestTranslatedLine: "",
    pending: true,
    failedCount: 0,
    retryFailed: () => {},
    cacheLookupSettled: true,
    translating: true,
    hasPendingTail: false,
  };
  const h = createNativeThinkingHarness(() => mockState);
  const frames = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const collectTextNodes = (node, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const child of node) collectTextNodes(child, out);
    } else if (typeof node === "object") {
      if ("tree" in node) collectTextNodes(node.tree, out);
      if (node.type === "Text") out.push(node);
      if (node.props && "children" in node.props) collectTextNodes(node.props.children, out);
    }
    return out;
  };
  const collectPlainText = (node) => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(collectPlainText).join("");
    if (node && typeof node === "object") {
      if ("tree" in node) return collectPlainText(node.tree);
      if (node.props && "children" in node.props) return collectPlainText(node.props.children);
    }
    return "";
  };
  const getSelectableBody = () =>
    h.findHost("Text").filter((n) => n.props.selectable);
  const runFrames = (count, startMs = 1000, stepMs = 17) => {
    let t = startMs;
    for (let i = 0; i < count; i += 1) {
      const pending = [...frames.entries()];
      frames.clear();
      if (pending.length === 0) break;
      t += stepMs;
      for (const [, cb] of pending) cb(t);
      h.rerenderIfDirty();
    }
    return t;
  };

  try {
    // 1. Historical completed English thought expanded while translation is loading (`growing === false`).
    h.render(makeProps({ text: "Analyzing the scroll pipeline in detail.\nChecking layout cache.", phase: "complete" }));
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();
    assert.ok(
      getSelectableBody().map(collectPlainText).join("").includes("正在加载译文…"),
      "expanded completed thought should show loading placeholder while pending",
    );
    assert.equal(frames.size, 0, "loading placeholder itself should not animate ink frames");

    // 2. First translated chunk arrives with synthetic trailing ellipsis (`hasPendingTail: true`).
    // Must start 60Hz ink bloom even though `phase === "complete"` (`growing === false`),
    // and strip the synthetic `…` while the ink wave is sweeping.
    mockState = {
      ...mockState,
      translated: "正在详细分析滚动管线逻辑。…",
      marqueeTranslated: "正在详细分析滚动管线逻辑。",
      latestTranslatedLine: "正在详细分析滚动管线逻辑。",
      pending: false,
      translating: true,
      hasPendingTail: true,
    };
    h.render(makeProps({ text: "Analyzing the scroll pipeline in detail.\nChecking layout cache.", phase: "complete" }));
    assert.equal(frames.size, 1, "completed historical translation arriving after placeholder must start ink bloom");
    const activeBodyText = getSelectableBody().map(collectPlainText).join("");
    assert.equal(activeBodyText.endsWith("…"), false, "synthetic trailing ellipsis must not be ink-bloomed as body text");

    // Advance until first chunk finishes blooming -> calm muted `…` appears because `hasPendingTail` is true.
    let now = runFrames(120, 1000, 17);
    assert.equal(frames.size, 0, "first chunk should finish blooming cleanly");
    assert.equal(
      getSelectableBody().map(collectPlainText).join(""),
      "正在详细分析滚动管线逻辑。…",
      "settled body should show decoupled trailing ellipsis while waiting for remaining chunks",
    );

    // 3. Non-prefix live-tail / closed-sentence wording revision arrives with extended length.
    // Must preserve already-visible coverage length (no blanking back to transparent) while blooming new tail.
    mockState = {
      ...mockState,
      translated: "正在深入剖析滚动链路机制。\n检查布局缓存命中率表现。",
      marqueeTranslated: "正在深入剖析滚动链路机制。\n检查布局缓存命中率表现。",
      latestTranslatedLine: "检查布局缓存命中率表现。",
      pending: false,
      translating: false,
      hasPendingTail: false,
    };
    h.render(makeProps({ text: "Analyzing the scroll pipeline in detail.\nChecking layout cache.", phase: "complete" }));
    assert.equal(frames.size, 1, "extended revised translation must keep blooming the newly added tail");
    const bodyNodesAfterRewrite = getSelectableBody();
    const firstChild = bodyNodesAfterRewrite[0]?.props?.children;
    const solidPrefix = Array.isArray(firstChild) && typeof firstChild[0] === "string" ? firstChild[0] : "";
    assert.ok(
      solidPrefix.length >= 13,
      `non-prefix wording revision must preserve already-visible prefix coverage instead of blanking back to common prefix ("正在"), got solidPrefix="${solidPrefix}"`,
    );

    // Finish blooming -> clean plain selectable text with no trailing ellipsis.
    runFrames(120, now, 17);
    assert.equal(frames.size, 0);
    assert.equal(
      getSelectableBody().map(collectPlainText).join(""),
      "正在深入剖析滚动链路机制。\n检查布局缓存命中率表现。",
    );
  } finally {
    h.cleanup();
  }
});

test("P1-1: live-tail revision ahead of active ink cursor never jumps unreached chars (80..200) to opaque", () => {
  const stable200 = "这是一段已经翻译完成的稳定中文推理前缀内容，共二十五字。".repeat(8); // 208 chars
  assert.ok(stable200.length >= 200);
  let mockState = {
    translated: "",
    marqueeTranslated: "",
    latestTranslatedLine: "",
    pending: true,
    failedCount: 0,
    retryFailed: () => {},
    cacheLookupSettled: true,
    translating: true,
    hasPendingTail: false,
  };
  const h = createNativeThinkingHarness(() => mockState);
  const frames = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const getActiveTextChildren = () => {
    const selectable = h.findHost("Text").filter((n) => n.props.selectable);
    return selectable[selectable.length - 1]?.props?.children;
  };
  const solidLengthOf = () => {
    const selectable = h.findHost("Text").filter((n) => n.props.selectable);
    let solid = 0;
    for (let idx = 0; idx < selectable.length; idx += 1) {
      const ch = selectable[idx].props.children;
      if (idx < selectable.length - 1) {
        if (typeof ch === "string") solid += Array.from(ch).length;
      } else if (typeof ch === "string") {
        solid += Array.from(ch).length;
      } else if (Array.isArray(ch) && typeof ch[0] === "string") {
        solid += Array.from(ch[0]).length;
      }
    }
    return solid;
  };

  try {
    h.render(makeProps({ text: "Long streaming reasoning text...", phase: "streaming" }));
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();

    // Arrival of 208 stable chars + draft live tail -> starts blooming from 0.
    mockState = {
      ...mockState,
      translated: `${stable200}末尾旧草稿句`,
      marqueeTranslated: stable200,
      latestTranslatedLine: "末尾旧草稿句",
      pending: false,
      translating: true,
      hasPendingTail: false,
    };
    h.render(makeProps({ text: "Long streaming reasoning text... draft", phase: "streaming" }));
    assert.equal(frames.size, 1);

    // Advance only ~10 frames (~170ms) so cursor is roughly around 40..90 (< 150, well behind commonCp=208).
    let t = 1000;
    for (let i = 0; i < 10; i += 1) {
      const pending = [...frames.entries()];
      frames.clear();
      t += 17;
      for (const [, cb] of pending) cb(t);
      h.rerenderIfDirty();
    }
    const solidBefore = solidLengthOf();
    assert.ok(solidBefore < 140, `expected ink cursor well behind 200 before revision, got solidBefore=${solidBefore}`);

    // Now liveTail revises ONLY the draft tail past char 208 (`commonCp = 208 > prevCursor`)
    // while the underlying English stream grows monotonically.
    mockState = {
      ...mockState,
      translated: `${stable200}润色后的全新末尾草稿内容`,
      latestTranslatedLine: "润色后的全新末尾草稿内容",
    };
    h.render(makeProps({ text: "Long streaming reasoning text... draft and more English words", phase: "streaming" }));

    const solidAfter = solidLengthOf();
    assert.ok(
      solidAfter <= solidBefore + 2,
      `revision at commonCp=208 must NOT snap unreached chars (80..200) opaque: solidBefore=${solidBefore}, solidAfter=${solidAfter}`,
    );
    const activeChildren = getActiveTextChildren();
    assert.ok(
      Array.isArray(activeChildren) && activeChildren.some((c) => c && typeof c === "object" && c.props?.style?.color === "transparent"),
      "unreached chars past cursor must remain transparently pre-laid-out and keep blooming",
    );
  } finally {
    h.cleanup();
  }
});

test("P1-2: transitioning from visible translated preview preserves shared prefix without blanking, and blooms from 0 when disjoint", () => {
  let mockFull = {
    translated: "",
    marqueeTranslated: "",
    latestTranslatedLine: "",
    pending: true,
    failedCount: 0,
    retryFailed: () => {},
    cacheLookupSettled: true,
    translating: true,
    hasPendingTail: false,
  };
  let mockPreview = "我需要先检查配置文件。";

  const frames = new Map();
  let nextId = 0;
  const hPreview = createNativeThinkingHarness(() => mockFull, {
    previewTranslation: () => mockPreview,
  });
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const getSolidPrefix = () => {
    const selectable = hPreview.findHost("Text").filter((n) => n.props.selectable);
    const ch = selectable[0]?.props?.children;
    if (typeof ch === "string") return ch;
    if (Array.isArray(ch) && typeof ch[0] === "string") return ch[0];
    return "";
  };

  try {
    // Case A: Full translation shares opening prefix with preview -> preview stays solid (no flash white).
    hPreview.render(
      makeProps({
        text: "First I need to check the config file.\nThen update the layout cache.",
        phase: "complete",
      }),
    );
    const head = hPreview.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    hPreview.rerenderIfDirty();
    assert.equal(getSolidPrefix(), "我需要先检查配置文件。\n\n…");

    mockFull = {
      ...mockFull,
      translated: "我需要先检查配置文件。\n然后更新布局缓存实现细节。",
      marqueeTranslated: "我需要先检查配置文件。\n然后更新布局缓存实现细节。",
      latestTranslatedLine: "然后更新布局缓存实现细节。",
      pending: false,
      translating: false,
      hasPendingTail: false,
    };
    hPreview.render(
      makeProps({
        text: "First I need to check the config file.\nThen update the layout cache.",
        phase: "complete",
      }),
    );
    assert.equal(frames.size, 1, "remainder after shared preview prefix must bloom");
    assert.equal(
      getSolidPrefix(),
      "我需要先检查配置文件。",
      "shared preview prefix must stay solid without blanking back to 0",
    );

    // Case B: New row whose preview is disjoint from full translation -> blooms cleanly from 0.
    frames.clear();
    mockPreview = "最后一步验证通过。";
    mockFull = {
      ...mockFull,
      translated: "",
      marqueeTranslated: "",
      latestTranslatedLine: "",
      pending: true,
      translating: true,
    };
    hPreview.render(
      makeProps({
        text: "Step one inspects logs.\nFinal step verified.",
        phase: "complete",
        timestamp: new Date(1_700_000_099_000),
      }),
    );
    assert.equal(getSolidPrefix(), "最后一步验证通过。\n\n…");

    mockFull = {
      ...mockFull,
      translated: "第一步先排查日志输出。\n最后一步验证通过。",
      marqueeTranslated: "第一步先排查日志输出。\n最后一步验证通过。",
      latestTranslatedLine: "最后一步验证通过。",
      pending: false,
      translating: false,
    };
    hPreview.render(
      makeProps({
        text: "Step one inspects logs.\nFinal step verified.",
        phase: "complete",
        timestamp: new Date(1_700_000_099_000),
      }),
    );
    assert.equal(frames.size, 1, "disjoint full translation after preview must bloom from 0");
    assert.equal(getSolidPrefix(), "", "disjoint preview must not leave stale solid prefix");
  } finally {
    hPreview.cleanup();
  }
});

test("expanded thinking strips dangling paragraph newlines and stops transparent lookahead at newline boundaries to prevent height shrink/jump", () => {
  // 1. Transparent lookahead must stop at the first newline so a newly arrived
  //    paragraph never dumps multi-line transparent air ahead of the wave.
  const multiPara = "第一段末尾文字。\n\n第二段整段很长的新译文内容，绝对不能提前塞进透明占位里撑高滚动框。";
  const beforeBreak = buildExpandedBloomSegments(multiPara, 6, 24, 0, 24);
  const renderedBeforeBreak = beforeBreak.map((s) => s.text).join("");
  assert.equal(
    renderedBeforeBreak.includes("\n"),
    false,
    `transparent lookahead must stop before paragraph break newline, got "${renderedBeforeBreak}"`,
  );

  // 2. Closing a paragraph with trailing `\n\n` (`hasPendingTail: false`) followed
  //    immediately by next paragraph starting (`hasPendingTail: true`, `trimEnd() + "…"`)
  //    must feed identical clean body text to ExpandedThinkingBody (zero -42pt shrink).
  let mockState = {
    translated: "第一段完整译文。\n\n",
    marqueeTranslated: "第一段完整译文。\n\n",
    latestTranslatedLine: "第一段完整译文。",
    pending: false,
    failedCount: 0,
    retryFailed: () => {},
    cacheLookupSettled: true,
    translating: true,
    hasPendingTail: false,
  };
  const h = createNativeThinkingHarness(() => mockState);
  const collectPlainText = (node) => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(collectPlainText).join("");
    if (node && typeof node === "object") {
      if ("tree" in node) return collectPlainText(node.tree);
      if (node.props && "children" in node.props) return collectPlainText(node.props.children);
    }
    return "";
  };
  const getBodyText = () =>
    h.findHost("Text").filter((n) => n.props.selectable).map(collectPlainText).join("");

  try {
    h.render(makeProps({ text: "First paragraph.\n\n", phase: "streaming" }));
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();
    assert.equal(getBodyText(), "第一段完整译文。", "dangling trailing \\n\\n must be stripped so height never overshoots +2 lines");

    mockState = {
      ...mockState,
      translated: "第一段完整译文。…",
      hasPendingTail: true,
    };
    h.render(makeProps({ text: "First paragraph.\n\nWhen ", phase: "streaming" }));
    assert.equal(getBodyText(), "第一段完整译文。…", "transition to pending next paragraph only adds inline muted ellipsis without shrinking newlines");
  } finally {
    h.cleanup();
  }
});

test("expanded ScrollView glides smoothly at 60Hz via scrollTo on live growth and cancels immediately on user drag", () => {
  const h = createNativeThinkingHarness();
  const frames = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const scrollToCalls = [];
  const scrollToEndCalls = [];
  const attachRef = () => {
    const scroll = h.findHost("ScrollView")[0];
    if (scroll && scroll.props?.ref && !scroll.props.ref.current) {
      scroll.props.ref.current = {
        scrollTo(opts) {
          scrollToCalls.push(opts);
        },
        scrollToEnd(opts) {
          scrollToEndCalls.push(opts);
        },
      };
    }
    return scroll;
  };

  try {
    h.render(makeProps({ text: "第一段内容\n".repeat(15), phase: "streaming" }));
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();
    const scroll = attachRef();
    assert.ok(scroll, "ScrollView should mount when expanded");

    // Initial open layout & content size snap immediately via scrollToEnd (no glide from y=0).
    scroll.props.onLayout({ nativeEvent: { layout: { height: 260 } } });
    scroll.props.onContentSizeChange(320, 400);
    assert.ok(scrollToEndCalls.length >= 1, "initial open should snap directly to bottom");
    assert.equal(scrollToCalls.length, 0, "initial open should not glide from top");

    scroll.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 140 },
        layoutMeasurement: { height: 260 },
        contentSize: { height: 400 },
      },
    });
    scrollToEndCalls.length = 0;

    // Live 2-line growth (+42pt -> target y=182): must engage 60Hz smooth scrollTo glide instead of jumping via scrollToEnd.
    scroll.props.onContentSizeChange(320, 442);
    assert.equal(scrollToEndCalls.length, 0, "incremental live growth should glide smoothly instead of jumping with scrollToEnd");
    assert.ok(frames.size >= 1, "smooth scroll glide should schedule rAF");

    let now = 1000;
    for (let i = 0; i < 40; i += 1) {
      const pending = [...frames.entries()];
      frames.clear();
      if (pending.length === 0) break;
      now += 17;
      for (const [, cb] of pending) cb(now);
    }
    assert.ok(scrollToCalls.length >= 10, `expected multi-frame smooth scrollTo steps, got ${scrollToCalls.length}`);
    assert.equal(scrollToCalls[scrollToCalls.length - 1].y, 182);
    for (let i = 1; i < scrollToCalls.length; i += 1) {
      assert.ok(scrollToCalls[i].y >= scrollToCalls[i - 1].y, "scrollTo glide must be monotonic");
    }

    // Subsequent growth interrupted by user drag must cancel glide immediately.
    scroll.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 182 },
        layoutMeasurement: { height: 260 },
        contentSize: { height: 442 },
      },
    });
    scrollToCalls.length = 0;
    scroll.props.onContentSizeChange(320, 484);
    assert.ok(frames.size >= 1);
    scroll.props.onScrollBeginDrag();
    assert.equal(frames.size, 0, "user drag must immediately cancel pending scroll glide rAF");
    assert.equal(scrollToCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

test("iOS duplicate onScroll from _handleFinishedScrolling after a content shrink never detaches smooth bottom follow, while real drag upward still detaches", () => {
  const h = createNativeThinkingHarness();
  const frames = new Map();
  let nextId = 0;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  let currentContentH = 400;
  const scrollToCalls = [];
  let scrollRefNode = null;
  const attachRef = () => {
    const scroll = h.findHost("ScrollView")[0];
    if (scroll && scroll.props?.ref && !scroll.props.ref.current) {
      scrollRefNode = scroll;
      scroll.props.ref.current = {
        scrollTo(opts) {
          scrollToCalls.push(opts);
          // Simulate exact iOS RN 0.86 behavior (`RCTScrollViewComponentView.mm:1025-1031`):
          // setContentOffset emits onScroll(y), then _handleFinishedScrolling emits a
          // duplicate identical-y onScroll(y) PLUS onMomentumScrollEnd.
          const ev = {
            nativeEvent: {
              contentOffset: { y: opts.y },
              layoutMeasurement: { height: 260 },
              contentSize: { height: currentContentH },
            },
          };
          scrollRefNode.props.onScroll(ev);
          scrollRefNode.props.onScroll(ev);
          scrollRefNode.props.onMomentumScrollEnd();
        },
        scrollToEnd() {},
      };
    }
    return scroll;
  };

  try {
    h.render(makeProps({ text: "第一段内容\n".repeat(15), phase: "streaming" }));
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();
    const scroll = attachRef();
    scroll.props.onLayout({ nativeEvent: { layout: { height: 260 } } });
    scroll.props.onContentSizeChange(320, 400);
    // Land at bottom y=140 -> stickyAnchorY becomes 140.
    scroll.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 140 },
        layoutMeasurement: { height: 260 },
        contentSize: { height: 400 },
      },
    });

    // Simulate content shrinking by 21pt (e.g. liveTail revision or frozen/active merge diff):
    // UIKit clamps offset down to 119.
    currentContentH = 379;
    scroll.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 119 },
        layoutMeasurement: { height: 260 },
        contentSize: { height: 379 },
      },
    });
    scroll.props.onContentSizeChange(320, 379);

    // Content grows again (+51pt -> 430, target y=170) and starts gliding from 119 -> 170.
    // Every scrollTo emits TWO identical-y onScroll events while y < old 140 and distanceFromBottom > 1.
    currentContentH = 430;
    scrollToCalls.length = 0;
    scroll.props.onContentSizeChange(320, 430);
    let now = 2000;
    for (let i = 0; i < 60; i += 1) {
      const pending = [...frames.entries()];
      frames.clear();
      if (pending.length === 0) break;
      now += 17;
      for (const [, cb] of pending) cb(now);
    }
    assert.ok(scrollToCalls.length >= 10, `expected full smooth glide to bottom, got ${scrollToCalls.length} steps`);
    assert.equal(
      scrollToCalls[scrollToCalls.length - 1].y,
      170,
      "iOS duplicate onScroll events after a shrink must NOT detach stickToBottom mid-glide",
    );

    // Genuine user drag upward (>1pt off bottom) MUST still detach auto-follow.
    scrollToCalls.length = 0;
    scroll.props.onScrollBeginDrag();
    scroll.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 120 },
        layoutMeasurement: { height: 260 },
        contentSize: { height: 430 },
      },
    });
    scroll.props.onScrollEndDrag({
      nativeEvent: { velocity: { y: 0 }, contentOffset: { y: 120 }, targetContentOffset: { y: 120 } },
    });
    currentContentH = 490;
    scroll.props.onContentSizeChange(320, 490);
    assert.equal(frames.size, 0, "genuine user upward drag must still pause auto-follow");
    assert.equal(scrollToCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

function renderedStrings(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const child of node) renderedStrings(child, out);
  else if (node && typeof node === "object") {
    if ("tree" in node) renderedStrings(node.tree, out);
    if (node.props) renderedStrings(node.props.children, out);
  }
  return out;
}

// Mounts one already-finished collapsed row against the real translation hooks,
// with upstream requests held open until the test releases them.
async function mountSettledRow(text, { timestamp, clockMs = 0, cacheHit } = {}) {
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const order = [];
  const upstream = [];
  const release = [];
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) => {
    order.push("lookup");
    return texts.map(() => (cacheHit ? { hit: true, translated: cacheHit, skipped: false } : { hit: false }));
  });
  const unregisterTrans = translateMod.registerThinkingTranslator(
    (source) =>
      new Promise((resolve) => {
        order.push("upstream");
        upstream.push(source);
        release.push(resolve);
      }),
  );
  if (clockMs > 0) await h.advanceTime(clockMs);
  const settle = async (ms = 60) => {
    await h.flushMicrotasks();
    await h.advanceTime(ms);
  };
  h.render({ ...makeProps({ text, phase: "complete" }), timestamp });
  h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
  await settle();
  return {
    h,
    order,
    upstream,
    settle,
    screen: () => renderedStrings(h.findHost("Pressable")[0]).join("\n"),
    async answer(translated) {
      for (const resolve of release.splice(0)) resolve(translated);
      await settle();
    },
    cleanup() {
      unregisterLookup();
      unregisterTrans();
      h.cleanup();
    },
  };
}

test("a recent thought that mounts already finished translates quietly without holding a collapsed placeholder", async () => {
  const text = "Reasoning delivered in one block while another session was open.\nSecond line of it.";
  const row = await mountSettledRow(text, { timestamp: new Date(1_000) });
  try {
    assert.deepEqual(row.upstream, [text], "short recent row translates the whole thought");
    assert.deepEqual(row.order.slice(0, 2), ["lookup", "upstream"], "daemon cache is asked first");
    assert.doesNotMatch(row.screen(), /正在加载译文/, "collapsed row must not show loading placeholder");
    assert.match(row.screen(), /Reasoning delivered/, "collapsed row shows source line while waiting");

    // Expanding while translation is still in flight keeps the loading placeholder inside the body.
    const head = row.h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    row.h.rerenderIfDirty();
    const expandedBody = renderedStrings(row.h.findHost("ScrollView")[0]).join("\n");
    assert.match(expandedBody, /正在加载译文/, "expanded body keeps loading placeholder while translating");
    head.props.onPress();
    row.h.rerenderIfDirty();

    await row.answer("另一个会话打开时整块送达的推理。");
    assert.match(row.screen(), /另一个会话打开时整块送达的推理/);
  } finally {
    row.cleanup();
  }
});

test("a long recent thought translates only its collapsed preview quietly and swaps in Chinese when ready", async () => {
  const text = `Preview sentence for a very long recent thought.\n${"Further analysis of the failing case continues here.\n".repeat(40)}`;
  const row = await mountSettledRow(text, { timestamp: new Date(1_000) });
  try {
    assert.ok(text.length > 1_500);
    assert.equal(row.upstream.length, 1);
    assert.ok(row.upstream[0].length < 200, "only the preview goes upstream");
    assert.doesNotMatch(row.screen(), /正在加载译文/);
    assert.match(row.screen(), /Preview sentence/);
    await row.answer("很长的近期思考的预览句。");
    assert.match(row.screen(), /很长的近期思考的预览句/);
  } finally {
    row.cleanup();
  }
});

test("a recent thought that mounts with phase=complete and keeps growing switches to incremental translation and runs marquee", async () => {
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const upstream = [];
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
    texts.map(() => ({ hit: false })),
  );
  const unregisterTrans = translateMod.registerThinkingTranslator(async (source) => {
    upstream.push(source);
    if (source.includes("First sentence")) return "第一句已经闭合。";
    if (source.includes("Second sentence")) return "第二句也在继续流入。";
    return `译:${source}`;
  });
  try {
    const ts = new Date(1_000);
    // Frame 1: arrives with phase="complete" (non-streaming host status on chunk 1).
    h.render({ ...makeProps({ text: "First sentence closed.", phase: "complete" }), timestamp: ts });
    h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h.flushMicrotasks();
    await h.advanceTime(40);

    // Frame 2: text grows while host still reports phase="complete" -> growing=true, effectivePhase="streaming".
    h.render({
      ...makeProps({
        text: "First sentence closed. Second sentence continues streaming here.",
        phase: "complete",
      }),
      timestamp: ts,
    });
    await h.flushMicrotasks();
    await h.advanceTime(40);

    const screen = renderedStrings(h.findHost("Pressable")[0]).join("\n");
    assert.doesNotMatch(screen, /正在加载译文/, "growing row must never lock onto settled loading placeholder");
    const marqueeTexts = h
      .findHost("Text")
      .filter((t) => typeof t.props?.onLayout === "function" && typeof t.props.children === "string")
      .map((t) => t.props.children)
      .join("");
    assert.match(marqueeTexts, /第一句已经闭合/, "closed translated sentence must drive the native marquee");
    assert.ok(upstream.some((s) => s.includes("First sentence")), "upstream incremental translation should run");
  } finally {
    unregisterLookup();
    unregisterTrans();
    h.cleanup();
  }
});

test("a recent thought already in the daemon cache never goes upstream", async () => {
  const row = await mountSettledRow("A recent thought the daemon already translated once.", {
    timestamp: new Date(1_000),
    cacheHit: "守护进程已经翻过的思考。",
  });
  try {
    assert.equal(row.upstream.length, 0);
    assert.match(row.screen(), /守护进程已经翻过的思考/);
  } finally {
    row.cleanup();
  }
});

test("thoughts older than a day, or without a timestamp, stay cache-only", async () => {
  for (const [text, options] of [
    ["A two day old thought nobody translated before.", { timestamp: new Date(1_000), clockMs: 48 * 3_600_000 }],
    ["A thought row that carries no timestamp at all.", { timestamp: undefined }],
  ]) {
    const row = await mountSettledRow(text, options);
    try {
      await row.settle(3_000);
      assert.equal(row.upstream.length, 0, text);
    } finally {
      row.cleanup();
    }
  }
});

test("a live single-shot completed thought during a running turn holds summary blank briefly then shows Chinese without loading placeholder", async () => {
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const newestMod = require("../client/newest.ts");
  const release = [];
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
    texts.map(() => ({ hit: false })),
  );
  const unregisterTrans = translateMod.registerThinkingTranslator(
    () => new Promise((resolve) => release.push(resolve)),
  );
  try {
    newestMod.setAgentRunningState("agent-claude-burst", true);
    const text = "Checking the repository layout before proposing a patch.\nSecond detail line.";
    h.render({
      ...makeProps({ agentId: "agent-claude-burst", text, phase: "complete" }),
      timestamp: new Date(1_000),
    });
    h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h.flushMicrotasks();
    await h.advanceTime(60);

    const screenWhileWaiting = renderedStrings(h.findHost("Pressable")[0]).join("\n");
    assert.doesNotMatch(screenWhileWaiting, /正在加载译文/, "must not show loading placeholder");
    assert.doesNotMatch(screenWhileWaiting, /Checking the repository/, "live burst holds summary blank while waiting");

    // Once translation arrives, Chinese summary appears cleanly.
    for (const resolve of release.splice(0)) resolve("在提出补丁前先检查仓库布局。\n第二行细节。");
    await h.flushMicrotasks();
    await h.advanceTime(60);
    const screenAfter = renderedStrings(h.findHost("Pressable")[0]).join("\n");
    assert.match(screenAfter, /在提出补丁前先检查仓库布局/);
  } finally {
    newestMod.setAgentRunningState("agent-claude-burst", false);
    unregisterLookup();
    unregisterTrans();
    h.cleanup();
  }
});

test("a live single-shot completed thought releases its blank hold cleanly after 2.2s timeout", async () => {
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const newestMod = require("../client/newest.ts");
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
    texts.map(() => ({ hit: false })),
  );
  const unregisterTrans = translateMod.registerThinkingTranslator(() => new Promise(() => {}));
  try {
    newestMod.setAgentRunningState("agent-claude-timeout", true);
    const text = "Timed out single-shot reasoning block from Claude.\nMore lines follow.";
    h.render({
      ...makeProps({ agentId: "agent-claude-timeout", text, phase: "complete" }),
      timestamp: new Date(1_000),
    });
    h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h.flushMicrotasks();
    await h.advanceTime(60);
    assert.doesNotMatch(renderedStrings(h.findHost("Pressable")[0]).join("\n"), /Timed out single-shot/);

    await h.advanceTime(2_300);
    await h.flushMicrotasks();
    const afterTimeout = renderedStrings(h.findHost("Pressable")[0]).join("\n");
    assert.match(afterTimeout, /Timed out single-shot/);
    assert.doesNotMatch(afterTimeout, /正在加载译文/);
  } finally {
    newestMod.setAgentRunningState("agent-claude-timeout", false);
    unregisterLookup();
    unregisterTrans();
    h.cleanup();
  }
});

test("expanded body of a recent settled thought keeps loading placeholder for 6s without premature retry button", async () => {
  const text = "Recent settled reasoning whose translation takes three seconds.\nSecond detail line.";
  const row = await mountSettledRow(text, { timestamp: new Date(1_000) });
  try {
    await row.settle(3_000);
    const head = row.h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    row.h.rerenderIfDirty();
    const expandedBody = renderedStrings(row.h.findHost("ScrollView")[0]).join("\n");
    const headerRow = renderedStrings(row.h.findHost("Pressable")[0]).join("\n");
    assert.match(expandedBody, /正在加载译文/, "expanded body must still wait at 3s under 6s recent budget");
    assert.doesNotMatch(headerRow, /重试/, "must not show retry button before 6s budget expires");
  } finally {
    row.cleanup();
  }
});

test("a live single-shot completed thought releases blank hold immediately when translation fails", async () => {
  for (const [label, text] of [
    ["short", "Immediate failure reasoning block from Claude.\nSecond line."],
    [
      "long",
      `Immediate failure long preview from Claude.\n${"Extra detail line for long reasoning.\n".repeat(45)}`,
    ],
  ]) {
    const h = createNativeThinkingHarness(undefined, { nativeTiming: true });
    const translateMod = require("../client/thinking-translate.ts");
    const newestMod = require("../client/newest.ts");
    const agentId = `agent-claude-fail-${label}`;
    const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
      texts.map(() => ({ hit: false })),
    );
    const unregisterTrans = translateMod.registerThinkingTranslator(async () => "");
    try {
      newestMod.setAgentRunningState(agentId, true);
      h.render({
        ...makeProps({ agentId, text, phase: "complete" }),
        timestamp: new Date(1_000),
      });
      h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
      await h.flushMicrotasks();
      await h.advanceTime(60);

      const screen = renderedStrings(h.findHost("Pressable")[0]).join("\n");
      assert.match(
        screen,
        label === "short" ? /Immediate failure reasoning/ : /Immediate failure long preview/,
        `${label}: failed translation must release blank hold immediately instead of waiting 2.2s`,
      );
      assert.doesNotMatch(screen, /正在加载译文/);
    } finally {
      newestMod.setAgentRunningState(agentId, false);
      unregisterLookup();
      unregisterTrans();
      h.cleanup();
    }
  }
});

test("remounting a live single-shot thought after unmount never re-enters the blank summary hold", async () => {
  const h1 = createNativeThinkingHarness(undefined, { nativeTiming: true });
  const translateMod = require("../client/thinking-translate.ts");
  const newestMod = require("../client/newest.ts");
  const agentId = "agent-claude-remount";
  const text = "Remounted Claude reasoning block that already failed once.\nSecond line.";
  const ts = new Date(1_000);
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
    texts.map(() => ({ hit: false })),
  );
  const unregisterTrans = translateMod.registerThinkingTranslator(() => new Promise(() => {}));
  try {
    newestMod.setAgentRunningState(agentId, true);
    h1.render({ ...makeProps({ agentId, text, phase: "complete" }), timestamp: ts });
    h1.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h1.flushMicrotasks();
    await h1.advanceTime(60);
    assert.doesNotMatch(renderedStrings(h1.findHost("Pressable")[0]).join("\n"), /Remounted Claude/);
    h1.unmount();

    // Remounting the exact same thought row (same instance module state, e.g. virtual-list scroll-back).
    h1.render({ ...makeProps({ agentId, text, phase: "complete" }), timestamp: ts });
    h1.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h1.flushMicrotasks();
    await h1.advanceTime(60);
    assert.match(
      renderedStrings(h1.findHost("Pressable")[0]).join("\n"),
      /Remounted Claude/,
      "remounted row must display text immediately instead of blanking again",
    );
  } finally {
    newestMod.setAgentRunningState(agentId, false);
    unregisterLookup();
    unregisterTrans();
    h1.cleanup();
  }
});

test("end-to-end live single-shot thought with real useInkStreamReveal blooms Chinese summary once and stays still on expand/collapse", async () => {
  const h = createNativeThinkingHarness(undefined, { nativeTiming: true, realRowEntrance: true });
  const rafQueue = new Map();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  const translateMod = require("../client/thinking-translate.ts");
  const newestMod = require("../client/newest.ts");
  const agentId = "agent-claude-e2e-bloom";
  const release = [];
  const unregisterLookup = translateMod.registerThinkingCacheLookup(async (texts) =>
    texts.map(() => ({ hit: false })),
  );
  const unregisterTrans = translateMod.registerThinkingTranslator(
    () => new Promise((resolve) => release.push(resolve)),
  );
  const flushRaf = async (dtMs) => {
    await h.advanceTime(dtMs);
    const pending = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of pending) cb(Date.now());
    h.rerenderIfDirty();
  };
  try {
    newestMod.resetNewestForTests(agentId);
    newestMod.setAgentRunningState(agentId, true);
    const text = "Analyzing the timeline entrance reveal before making edits.\nSecond line.";
    h.render({
      ...makeProps({ agentId, text, phase: "complete" }),
      timestamp: new Date(1_000),
    });
    h.layoutChrome({ rowWidth: 320, labelWidth: 28 });
    await h.flushMicrotasks();

    // Label blooms first while summary is held blank.
    await flushRaf(60);
    await flushRaf(800);
    assert.equal(rafQueue.size, 0, "initial label bloom should settle cleanly");
    assert.doesNotMatch(renderedStrings(h.findHost("Pressable")[0]).join("\n"), /Analyzing the timeline/);

    // Translation lands -> late-summary ink bloom schedules rAF for the Chinese summary.
    for (const resolve of release.splice(0)) resolve("在修改前先分析时间线入场渐显。\n第二行。");
    await h.flushMicrotasks();
    await h.advanceTime(20);
    assert.ok(rafQueue.size >= 1, "late-arriving Chinese summary must start ink-bloom rAF");

    await flushRaf(120);
    await flushRaf(800);
    assert.equal(rafQueue.size, 0, "late-summary bloom should settle cleanly");
    assert.match(renderedStrings(h.findHost("Pressable")[0]).join("\n"), /在修改前先分析时间线入场渐显/);

    // Expand and collapse must not trigger another ink-bloom rAF.
    const head = h.findHost("Pressable").find((p) => p.props.onPress);
    head.props.onPress();
    h.rerenderIfDirty();
    head.props.onPress();
    h.rerenderIfDirty();
    assert.equal(rafQueue.size, 0, "expand/collapse must not replay summary bloom");
  } finally {
    newestMod.setAgentRunningState(agentId, false);
    newestMod.resetNewestForTests(agentId);
    unregisterLookup();
    unregisterTrans();
    h.cleanup();
  }
});
