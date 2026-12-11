"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

require("./register-typescript.cjs");

const appActivePath = path.resolve(__dirname, "../client/app-active.ts");
const sweepNativePath = path.resolve(__dirname, "../client/sweep-native.tsx");

function createMiniReact() {
  const slots = [];
  let cursor = 0;
  let pendingEffects = [];
  let rerenderRequested = false;

  const depsEqual = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const hooks = {
    useState(initial) {
      const idx = cursor++;
      if (slots[idx] === undefined) {
        slots[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const prev = slots[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          slots[idx] = value;
          rerenderRequested = true;
        }
      };
      return [slots[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (slots[idx] === undefined) {
        slots[idx] = { current: initial };
      }
      return slots[idx];
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const entry = slots[idx];
      if (entry === undefined || !depsEqual(entry.deps, deps)) {
        slots[idx] = { value: factory(), deps };
      }
      return slots[idx].value;
    },
    useEffect(effect, deps) {
      const idx = cursor++;
      const prev = slots[idx];
      if (prev === undefined || !depsEqual(prev.deps, deps)) {
        slots[idx] = { deps, cleanup: prev?.cleanup };
        pendingEffects.push({ idx, effect });
      }
    },
  };

  return {
    hooks,
    render(fn) {
      let out;
      let passes = 0;
      do {
        rerenderRequested = false;
        cursor = 0;
        pendingEffects = [];
        out = fn();
        const effectsToRun = pendingEffects;
        pendingEffects = [];
        for (const { idx, effect } of effectsToRun) {
          if (typeof slots[idx]?.cleanup === "function") slots[idx].cleanup();
          const cleanup = effect();
          slots[idx].cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
      } while (rerenderRequested && ++passes < 8);
      return out;
    },
    unmount() {
      for (const slot of slots) {
        if (slot && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = undefined;
        }
      }
    },
  };
}

function loadWithStubs(targetPath, rnStub, reactHooks) {
  const originalLoad = Module._load;
  for (const key of Object.keys(require.cache)) {
    if (key === appActivePath || key === sweepNativePath) {
      delete require.cache[key];
    }
  }
  Module._load = function load(request, parent, isMain) {
    if (request === "react") return reactHooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") return rnStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(targetPath);
  } finally {
    Module._load = originalLoad;
  }
}

test("useAppActive shares one AppState listener, tracks background/foreground, and detaches on unmount", () => {
  const mini = createMiniReact();
  let appStateValue = "active";
  let changeHandler = null;
  let addCount = 0;
  let removeCount = 0;

  const rnStub = {
    Platform: { OS: "ios" },
    AppState: {
      get currentState() {
        return appStateValue;
      },
      addEventListener(type, cb) {
        assert.equal(type, "change");
        addCount += 1;
        changeHandler = cb;
        return {
          remove() {
            removeCount += 1;
            changeHandler = null;
          },
        };
      },
    },
  };

  const { useAppActive, resetAppActiveForTests } = loadWithStubs(appActivePath, rnStub, mini.hooks);

  let enabled = false;
  assert.equal(mini.render(() => useAppActive(enabled)), true);
  assert.equal(addCount, 0, "disabled hook does not attach platform listener");

  enabled = true;
  assert.equal(mini.render(() => useAppActive(enabled)), true);
  assert.equal(addCount, 1);

  appStateValue = "background";
  changeHandler("background");
  assert.equal(mini.render(() => useAppActive(enabled)), false);

  appStateValue = "active";
  changeHandler("active");
  assert.equal(mini.render(() => useAppActive(enabled)), true);

  mini.unmount();
  assert.equal(removeCount, 1, "listener detaches when last subscriber unmounts");
  resetAppActiveForTests();
});

test("SweepNative pauses loop in background and builds highlight subtree once per render (not 24x)", async () => {
  const mini = createMiniReact();
  let appStateValue = "active";
  let changeHandler = null;
  let loopStarts = 0;
  let loopStops = 0;

  class FakeAnimatedValue {
    constructor(v) {
      this.value = v;
    }
    setValue(v) {
      this.value = v;
    }
    interpolate(cfg) {
      return { cfg };
    }
  }

  const rnStub = {
    Platform: { OS: "ios" },
    AppState: {
      get currentState() {
        return appStateValue;
      },
      addEventListener(_type, cb) {
        changeHandler = cb;
        return {
          remove() {
            changeHandler = null;
          },
        };
      },
    },
    StyleSheet: { absoluteFill: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 } },
    View: "View",
    Easing: { linear: "linear" },
    Animated: {
      View: "AnimatedView",
      Value: FakeAnimatedValue,
      // The shared clock probes `partial.start` and falls back to a fresh loop
      // when the stub cannot resume mid-cycle; both paths are exercised below.
      timing: () => ({}),
      loop: () => ({
        start() {
          loopStarts += 1;
        },
        stop() {
          loopStops += 1;
        },
      }),
    },
  };

  const { SweepNative } = loadWithStubs(sweepNativePath, rnStub, mini.hooks);
  const { resetAppActiveForTests } = require(appActivePath);

  let highlightBuilds = 0;
  const renderSweep = () =>
    mini.render(() =>
      SweepNative({
        active: true,
        highlightColor: "#ffffff",
        children: (color) => {
          if (color !== null) highlightBuilds += 1;
          return { type: "Text", props: { color } };
        },
      }),
    );

  // Initial render before onLayout: no overlay yet.
  const firstTree = renderSweep();
  assert.equal(highlightBuilds, 0);

  // Measure layout -> mounts the conveyor layers, but builds the highlight
  // subtree ONCE. The shared clock keeps the sweep's 120ms lead-in before it
  // starts moving, so the overlay is on screen while the loop is still pending.
  firstTree.props.onLayout({ nativeEvent: { layout: { width: 300, height: 20 } } });
  const measuredTree = renderSweep();
  assert.equal(highlightBuilds, 1, "children(highlightColor) called once, not 24 times");
  assert.ok(measuredTree.props.children[1], "overlay mounted while foreground active");
  assert.equal(loopStarts, 0, "sweep waits for its 120ms lead-in before animating");
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(loopStarts, 1, "sweep loop runs after the lead-in");

  // Transition to background -> unmounts overlay, stops the shared clock.
  highlightBuilds = 0;
  appStateValue = "background";
  changeHandler("background");
  const bgTree = renderSweep();
  assert.equal(highlightBuilds, 0);
  assert.equal(bgTree.props.children[1], null, "overlay unmounted while backgrounded");
  assert.equal(loopStops, 1, "shared loop stopped while backgrounded");

  // Return to foreground -> overlay restored; a frozen phase resumes without
  // the lead-in (the stub cannot resume mid-cycle, so it restarts the loop).
  appStateValue = "active";
  changeHandler("active");
  const fgTree = renderSweep();
  assert.equal(highlightBuilds, 1);
  assert.ok(fgTree.props.children[1], "overlay restored when foreground resumes");
  assert.equal(loopStarts, 2, "foreground resume restarts the shared loop");

  mini.unmount();
  assert.equal(loopStops, loopStarts, "no leaked native animation loops");
  resetAppActiveForTests();
});
