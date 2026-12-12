/**
 * Regression checks for expanded-panel fade-in (`AnimatedBodyParagraph`) and
 * preserving `RowEntrance`'s original 300ms entrance contract.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

const rowEntrancePath = path.resolve(__dirname, "../client/row-entrance.tsx");
const newestPath = path.resolve(__dirname, "../client/newest.ts");
const cascadePath = path.resolve(__dirname, "../client/row-cascade.ts");
const streamRevealPath = path.resolve(__dirname, "../client/stream-reveal.ts");
const tokensPath = path.resolve(__dirname, "../client/tokens.ts");

function transpileCjs(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  return ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
}

function createHooksRuntime() {
  let states = [];
  let refs = [];
  let pendingEffects = [];
  let cleanups = [];
  let prevDeps = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let dirty = false;

  const reactStub = {
    Fragment: "Fragment",
    useState(initial) {
      const i = stateIdx++;
      if (!(i in states)) {
        states[i] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const prev = states[i];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          states[i] = value;
          dirty = true;
        }
      };
      return [states[i], setState];
    },
    useRef(initial) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useMemo(create, deps) {
      const slot = reactStub.useRef(null);
      if (!slot.current || deps.some((value, index) => !Object.is(slot.current.deps[index], value))) {
        slot.current = { deps, value: create() };
      }
      return slot.current.value;
    },
    useEffect(fn, deps) {
      const i = effectIdx++;
      pendingEffects.push({ i, fn, deps });
    },
    useLayoutEffect(fn, deps) {
      const i = effectIdx++;
      pendingEffects.push({ i, fn, deps });
    },
  };

  function runRender(fn) {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    dirty = false;
    const tree = fn();
    const effects = pendingEffects.slice();
    pendingEffects = [];
    for (const eff of effects) {
      const old = prevDeps[eff.i];
      const changed =
        !old ||
        eff.deps === undefined ||
        old.length !== eff.deps.length ||
        eff.deps.some((d, idx) => !Object.is(d, old[idx]));
      if (changed) {
        if (typeof cleanups[eff.i] === "function") cleanups[eff.i]();
        cleanups[eff.i] = eff.fn() || null;
        prevDeps[eff.i] = eff.deps ? eff.deps.slice() : undefined;
      }
    }
    return tree;
  }

  function renderToStable(fn, maxPasses = 6) {
    let tree = runRender(fn);
    let pass = 0;
    while (dirty && pass < maxPasses) {
      pass += 1;
      tree = runRender(fn);
    }
    return tree;
  }

  function unmount() {
    for (const c of cleanups) {
      if (typeof c === "function") c();
    }
    cleanups = [];
    states = [];
    refs = [];
    prevDeps = [];
  }

  return { reactStub, renderToStable, unmount };
}

function loadHarness({ platformOS = "ios", reducedMotion = false } = {}) {
  const hooks = createHooksRuntime();
  const timingCalls = [];

  class MockAnimatedValue {
    constructor(v, options) {
      this.options = options;
      this._value = v;
    }
    setValue(value) { this._value = value; }
  }

  const rnStub = {
    Platform: { OS: platformOS },
    View: "View",
    Text: "Text",
    Easing: {
      cubic: (t) => t * t * t,
      out: (fn) => (t) => 1 - fn(1 - t),
    },
    Animated: {
      View: "Animated.View",
      Value: MockAnimatedValue,
      timing(val, cfg) {
        timingCalls.push({ val, cfg });
        return {
          start: (cb) => cb && cb({ finished: true }),
          stop: () => {},
        };
      },
      delay: () => ({ start: () => {}, stop: () => {} }),
      sequence: (list) => ({
        start: () => {
          for (const item of list) item.start?.();
        },
        stop: () => {},
      }),
    },
  };

  const jsxRuntime = {
    jsx: (type, props, key) => ({ type, props: props || {}, key }),
    jsxs: (type, props, key) => ({ type, props: props || {}, key }),
    Fragment: "Fragment",
  };

  const compiledCache = new Map();
  function evalTs(filePath) {
    if (compiledCache.has(filePath)) return compiledCache.get(filePath);
    const mod = { exports: {} };
    compiledCache.set(filePath, mod.exports);
    const code = transpileCjs(filePath);
    const localRequire = (req) => {
      if (req === "react") return hooks.reactStub;
      if (req === "react/jsx-runtime") return jsxRuntime;
      if (req === "react-native") return rnStub;
      if (req === "./app-active") return { useAppActive: () => true };
      if (req === "./native-frames") return {
        animateNativeValue(val, from, to, duration) {
          timingCalls.push({ val, cfg: { ...val.options, from, toValue: to, duration } });
          return () => {};
        },
      };
      if (req === "./newest") return evalTs(newestPath);
      if (req === "./row-cascade") return evalTs(cascadePath);
      if (req === "./stream-reveal") return evalTs(streamRevealPath);
      if (req === "./tokens") return evalTs(tokensPath);
      return Module.createRequire(filePath)(req);
    };
    new Function("exports", "require", "module", "__filename", "__dirname", code)(
      mod.exports,
      localRequire,
      mod,
      filePath,
      path.dirname(filePath),
    );
    compiledCache.set(filePath, mod.exports);
    return mod.exports;
  }

  const prevWindow = globalThis.window;
  globalThis.window = reducedMotion
    ? { matchMedia: () => ({ matches: true }) }
    : { matchMedia: () => ({ matches: false }) };

  const mod = evalTs(rowEntrancePath);
  const newest = evalTs(newestPath);
  const cascade = evalTs(cascadePath);
  newest.resetNewestForTests();
  cascade.resetRowCascadeForTests();

  return {
    mod,
    hooks,
    timingCalls,
    restore() {
      hooks.unmount();
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    },
  };
}

test("RowEntrance preserves original 300ms Native opacity fade with zero height clipping", () => {
  const h = loadHarness({ platformOS: "ios" });
  try {
    const tree = h.hooks.renderToStable(() =>
      h.mod.RowEntrance({
        agentId: "agent-orig-1",
        timestamp: 1_700_000_001_000,
        rowKey: "tool:orig-1",
        liveHint: true,
        children: { type: "Text", props: { children: "Bash" } },
      }),
    );
    assert.equal(tree.type, "Animated.View");
    assert.equal(h.timingCalls.length, 1);
    assert.equal(h.timingCalls[0].cfg.duration, 300);
    assert.equal(h.timingCalls[0].cfg.useNativeDriver, true);
  } finally {
    h.restore();
  }
});

test("AnimatedBodyParagraph runs 260ms Native opacity fade and honors reduced motion", () => {
  const h = loadHarness({ platformOS: "ios", reducedMotion: false });
  try {
    const panel = h.hooks.renderToStable(() =>
      h.mod.AnimatedBodyParagraph({
        animate: true,
        durationMs: 260,
        children: { type: "View", props: {} },
      }),
    );
    assert.equal(panel.type, "Animated.View");
    assert.equal(h.timingCalls.length, 1);
    assert.equal(h.timingCalls[0].cfg.duration, 260);
    assert.equal(h.timingCalls[0].cfg.useNativeDriver, true);
  } finally {
    h.restore();
  }

  const hReduced = loadHarness({ platformOS: "ios", reducedMotion: true });
  try {
    const panelReduced = hReduced.hooks.renderToStable(() =>
      hReduced.mod.AnimatedBodyParagraph({
        animate: true,
        durationMs: 260,
        children: { type: "View", props: {} },
      }),
    );
    assert.equal(panelReduced.type, "Fragment");
    assert.equal(hReduced.timingCalls.length, 0);
  } finally {
    hReduced.restore();
  }
});

test("AnimatedBodyParagraph forwards custom durationMs on Web and honors reduced motion", () => {
  const h = loadHarness({ platformOS: "web", reducedMotion: false });
  try {
    const panel = h.hooks.renderToStable(() =>
      h.mod.AnimatedBodyParagraph({
        animate: true,
        durationMs: 260,
        children: { type: "View", props: {} },
      }),
    );
    assert.equal(panel.props.testID, h.mod.BODY_PARA_ENTER_TEST_ID);
    assert.equal(panel.props.style.animationDuration, "260ms");
  } finally {
    h.restore();
  }

  const hReduced = loadHarness({ platformOS: "web", reducedMotion: true });
  try {
    const panelReduced = hReduced.hooks.renderToStable(() =>
      hReduced.mod.AnimatedBodyParagraph({
        animate: true,
        durationMs: 260,
        children: { type: "View", props: {} },
      }),
    );
    assert.equal(panelReduced.type, "Fragment");
  } finally {
    hReduced.restore();
  }
});

test("expanded panels reuse fade styles and only restart on reopen", () => {
  for (const platformOS of ["ios", "android", "web"]) {
    const runtime = loadHarness({ platformOS });
    try {
      const render = (children) => runtime.hooks.renderToStable(() =>
        runtime.mod.AnimatedBodyParagraph({ animate: true, durationMs: 260, children }),
      );
      const initial = render("start");
      const update = render("updated");
      assert.equal(update.props.children, "updated");
      assert.equal(update.props.style, initial.props.style);
      assert.equal(runtime.timingCalls.length, platformOS === "web" ? 0 : 1);
      runtime.hooks.unmount();
      render("reopened");
      assert.equal(runtime.timingCalls.length, platformOS === "web" ? 0 : 2);
    } finally {
      runtime.restore();
    }
  }
});
