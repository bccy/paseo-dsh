"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

require("./register-typescript.cjs");

const appActivePath = path.resolve(__dirname, "../client/app-active.ts");
const sweepNativePath = path.resolve(__dirname, "../client/sweep-native.tsx");
const rowEntrancePath = path.resolve(__dirname, "../client/row-entrance.tsx");
const newestPath = path.resolve(__dirname, "../client/newest.ts");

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
    if (
      key === appActivePath ||
      key === sweepNativePath ||
      key === rowEntrancePath ||
      key === newestPath
    ) {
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

test("enabling a previously idle hook in the background never exposes one active render", () => {
  const mini = createMiniReact();
  const appState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
  const { useAppActive } = loadWithStubs(appActivePath, { Platform: { OS: "ios" }, AppState: appState }, mini.hooks);
  mini.render(() => useAppActive(false));
  appState.currentState = "background";
  const renders = [];
  mini.render(() => renders.push(useAppActive(true)));
  assert.ok(renders.length > 0 && renders.every((active) => !active));
  mini.unmount();
});

test("SweepNative pauses loop in background, mounts single seamless PNG veil, and invokes children(highlightColor) once", async (context) => {
  const mini = createMiniReact();
  let appStateValue = "active";
  let changeHandler = null;
  const pending = new Map();
  let frameId = 0;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => {
    pending.set(++frameId, fn);
    return frameId;
  };
  globalThis.cancelAnimationFrame = (id) => pending.delete(id);
  context.after(() => {
    mini.unmount();
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
  });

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
    Image: "Image",
    View: "View",
    Easing: { linear: "linear" },
    Animated: {
      View: "AnimatedView",
      Value: FakeAnimatedValue,
    },
  };

  const { SweepNative } = loadWithStubs(sweepNativePath, rnStub, mini.hooks);
  const { resetAppActiveForTests } = require(appActivePath);

  let highlightBuilds = 0;
  let primaryFlags = [];
  const renderSweep = () =>
    mini.render(() =>
      SweepNative({
        active: true,
        highlightColor: "#ffffff",
        surfaceColor: "#101011",
        children: (color, isPrimary) => {
          primaryFlags.push(isPrimary);
          if (color !== null) highlightBuilds += 1;
          return { type: "Text", props: { color } };
        },
      }),
    );

  // Initial render before onLayout: no overlay yet.
  const firstTree = renderSweep();
  assert.equal(highlightBuilds, 0);
  assert.deepEqual(primaryFlags, [true]);

  // Measure layout -> mounts the single seamless PNG veil over the single
  // foreground text copy (zero text cloning). The shared clock keeps the
  // sweep's 120ms lead-in before it starts moving, so the veil is on screen
  // while the loop is still pending.
  firstTree.props.onLayout({ nativeEvent: { layout: { width: 300, height: 20 } } });
  const measuredTree = renderSweep();
  assert.equal(highlightBuilds, 1, "children(highlightColor) called once with zero text clones");
  const overlay = measuredTree.props.children[1];
  assert.ok(overlay, "veil overlay mounted while foreground active");
  assert.equal(overlay.props.children.type, "AnimatedView", "single animated veil track");
  assert.equal(overlay.props.children.props.children.type, "Image", "single 256-level seamless PNG veil");
  assert.equal(overlay.props.children.props.children.props.tintColor, "#101011");
  assert.equal(overlay.props.children.props.children.props.resizeMode, "stretch");
  // Short row (60pt) must clamp its physical beam period to >= 160pt instead of compressing to 30pt.
  firstTree.props.onLayout({ nativeEvent: { layout: { width: 60, height: 20 } } });
  const shortTree = renderSweep();
  const shortVeilStyle = shortTree.props.children[1].props.children.props.style;
  assert.equal(shortVeilStyle.left, -160);
  assert.equal(shortVeilStyle.width, 480);
  assert.deepEqual(shortVeilStyle.transform[0].translateX.cfg.outputRange, [0, 160]);
  assert.equal(pending.size, 0, "sweep waits for its 120ms lead-in before animating");
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(pending.size, 1, "sweep loop runs after the lead-in");
  const [id, callback] = pending.entries().next().value;
  pending.delete(id);
  callback();

  // Transition to background -> unmounts overlay, stops the shared clock.
  highlightBuilds = 0;
  appStateValue = "background";
  changeHandler("background");
  const bgTree = renderSweep();
  assert.equal(highlightBuilds, 0);
  assert.equal(bgTree.props.children[1], null, "overlay unmounted while backgrounded");
  assert.equal(pending.size, 0, "shared loop stopped while backgrounded");

  appStateValue = "active";
  changeHandler("active");
  const fgTree = renderSweep();
  assert.equal(highlightBuilds, 1);
  assert.ok(fgTree.props.children[1], "overlay restored when foreground resumes");
  assert.equal(pending.size, 1, "foreground resume restarts the shared loop");

  mini.unmount();
  assert.equal(pending.size, 0, "no leaked native animation loops");
  resetAppActiveForTests();
});

test("useInkStreamReveal disarms animate on completion and backgrounding so app foreground switches never replay rows", () => {
  const liveListeners = new Set();
  const appState = {
    currentState: "active",
    addEventListener(event, cb) {
      assert.equal(event, "change");
      liveListeners.add(cb);
      return {
        remove() {
          liveListeners.delete(cb);
        },
      };
    },
  };
  const rnStub = {
    Platform: { OS: "ios" },
    AppState: appState,
    Animated: {},
    Easing: {},
    Text: "Text",
    View: "View",
  };
  const react = createMiniReact();
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;
  let fakeNow = 1000;
  let rafCallbacks = [];
  globalThis.performance = { now: () => fakeNow };
  globalThis.requestAnimationFrame = (cb) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  };
  globalThis.cancelAnimationFrame = () => {
    rafCallbacks = [];
  };

  try {
    const rowEntrance = loadWithStubs(rowEntrancePath, rnStub, react.hooks);
    const { resetAppActiveForTests } = require(appActivePath);
    resetAppActiveForTests();

    const renderRow = () =>
      react.render(() =>
        rowEntrance.useInkStreamReveal({
          agentId: "agent-fg-replay",
          timestamp: 1000,
          rowKey: "tool:1",
          liveHint: true,
          label: "读取文件",
          summary: "README.md",
          snapOnSettle: false,
        }),
      );

    // 1. Live row starts animating and subscribes to AppState.
    let state = renderRow();
    assert.equal(state.active, true, "live row starts streaming");
    assert.equal(liveListeners.size, 1, "active row holds shared AppState listener");

    // 1b. Native short-row reveal runs at full 120Hz VSync (8.33ms steps) without 60Hz gating.
    fakeNow = 1050;
    let cb = rafCallbacks.shift();
    assert.equal(typeof cb, "function");
    cb(fakeNow);
    const p1 = renderRow().labelProgress;
    fakeNow += 1000 / 120;
    cb = rafCallbacks.shift();
    assert.equal(typeof cb, "function");
    cb(fakeNow);
    const p2 = renderRow().labelProgress;
    assert.ok(p2 > p1, `expected native short-row reveal to advance on 8.33ms 120Hz tick (${p1} -> ${p2})`);

    // 2. Advance past stream + tail settle: row finishes and MUST detach AppState listener.
    fakeNow += 2000;
    const queued = rafCallbacks.splice(0);
    for (const cb of queued) cb(fakeNow);
    state = renderRow();
    assert.equal(state.active, false, "completed row settles cleanly");
    assert.equal(liveListeners.size, 0, "settled row must disarm animate and release AppState");

    // 3. Background -> Foreground switch must NEVER restart or replay the completed row.
    appState.currentState = "background";
    for (const cb of Array.from(liveListeners)) cb("background");
    state = renderRow();
    appState.currentState = "active";
    for (const cb of Array.from(liveListeners)) cb("active");
    state = renderRow();
    assert.equal(state.active, false, "foreground resume must never replay settled row");
    assert.equal(rafCallbacks.length, 0, "no rAF scheduled on foreground resume");
    assert.equal(liveListeners.size, 0, "no AppState listener re-attached");

    react.unmount();

    // 4. Backgrounding MID-reveal settles immediately instead of replaying from char 0 on return.
    const reactMid = createMiniReact();
    const rowEntranceMid = loadWithStubs(rowEntrancePath, rnStub, reactMid.hooks);
    const renderMid = () =>
      reactMid.render(() =>
        rowEntranceMid.useInkStreamReveal({
          agentId: "agent-fg-mid",
          timestamp: 2000,
          rowKey: "tool:2",
          liveHint: true,
          label: "运行命令",
          summary: "git status",
          snapOnSettle: false,
        }),
      );
    let midState = renderMid();
    assert.equal(midState.active, true);
    appState.currentState = "background";
    for (const cb of Array.from(liveListeners)) cb("background");
    midState = renderMid();
    assert.equal(midState.active, false, "backgrounding mid-reveal settles immediately");
    appState.currentState = "active";
    for (const cb of Array.from(liveListeners)) cb("active");
    midState = renderMid();
    assert.equal(midState.active, false, "returning to foreground does not replay interrupted row");
    assert.equal(liveListeners.size, 0, "AppState listener released after background settle");
    reactMid.unmount();
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    globalThis.performance = origPerf;
  }
});

// ---- P2-18: DSH Plugins page job polling (single-flight + transport retry) ---

function loadDshPluginsPageWithMocks() {
  const pagePath = path.resolve(__dirname, "../client/dsh-plugins-page.tsx");
  const originalLoad = Module._load;
  const noop = () => null;
  const rnStub = new Proxy(
    { Platform: { OS: "web", select: (obj) => obj.default ?? obj.web } },
    { get: (target, key) => (key in target ? target[key] : noop) },
  );
  const clientStub = {
    useRpc: () => async () => ({}),
    usePluginClient: () => ({}),
    usePluginRpc: () => ({ data: undefined }),
    useAgent: () => ({ agent: null }),
    defineTranslations: (spec) => ({ ...spec, message: () => "" }),
    defineMessages: (spec) => ({ ...spec, message: () => "" }),
  };
  const uiStub = new Proxy({}, { get: () => () => null });
  delete require.cache[pagePath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react-native") return rnStub;
    if (id === "@getpaseo/plugin/client") return clientStub;
    if (id === "@getpaseo/plugin/client/ui") return uiStub;
    return originalLoad.call(this, id, parent, isMain);
  };
  try {
    return require(pagePath);
  } finally {
    Module._load = originalLoad;
  }
}

/** Deterministic `setTimeout`/`Date.now` clock for the job poller. */
function installPollClock(t) {
  const realNow = Date.now;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  let now = 5_000_000;
  let nextId = 1;
  const timeouts = new Map();
  Date.now = () => now;
  global.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextId++;
    timeouts.set(id, { at: now + Math.max(0, ms), fn, args });
    return id;
  };
  global.clearTimeout = (id) => {
    timeouts.delete(id);
  };
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms) => {
    const target = now + ms;
    await flush();
    for (;;) {
      let pick = null;
      for (const [id, timer] of timeouts) {
        if (timer.at <= target && (pick === null || timer.at < pick.at)) pick = { id, at: timer.at };
      }
      if (pick === null) break;
      now = pick.at;
      const entry = timeouts.get(pick.id);
      timeouts.delete(pick.id);
      entry.fn(...entry.args);
      await flush();
    }
    now = target;
    await flush();
  };
  t.after(() => {
    Date.now = realNow;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  });
  return { advance, flush, now: () => now };
}

test("createJobStatusPoller single-flights a job across resume restarts and retries transport failures with bounded backoff (P2-18)", async (t) => {
  const clock = installPollClock(t);
  const { createJobStatusPoller } = loadDshPluginsPageWithMocks();

  const attempts = [];
  const pending = [];
  let active = 0;
  let maxConcurrent = 0;
  const fetchStatus = (jobId) => {
    attempts.push(jobId);
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    return new Promise((resolve, reject) => {
      pending.push({
        resolve(status) {
          active -= 1;
          resolve(status);
        },
        reject(error) {
          active -= 1;
          reject(error);
        },
      });
    });
  };
  const poller = createJobStatusPoller({ fetchStatus });
  const statuses = [];
  const failureDelays = [];
  const handlers = {
    onStatus: (status) => statuses.push(status),
    onTransportFailure: (_error, retryDelayMs) => failureDelays.push(retryDelayMs),
  };

  // 1) A foreground-resume restart while the first request is in flight must not
  //    issue a second concurrent jobStatus call.
  poller.start("job-1", handlers);
  assert.equal(attempts.length, 1);
  poller.start("job-1", handlers);
  assert.equal(attempts.length, 1, "single-flight keeps one jobStatus call at a time");
  pending[0].resolve({ id: "job-1", kind: "install", state: "running", output: "", startedAt: 1 });
  await clock.flush();
  assert.equal(attempts.length, 2, "the raced resume refresh replays after the in-flight request settles");
  assert.equal(maxConcurrent, 1, "the jobStatus RPC was never issued twice concurrently");

  // 2) A running response keeps the 1s cadence.
  pending[1].resolve({ id: "job-1", kind: "install", state: "running", output: "", startedAt: 1 });
  await clock.flush();
  await clock.advance(1_000);
  assert.equal(attempts.length, 3);

  // 3) Transport failures climb the 2s -> 4s -> 8s -> 15s ladder and only then
  //    report a terminal failure; the job itself is never frozen earlier.
  const retryDelays = [];
  for (const expectedDelay of [2_000, 4_000, 8_000, 15_000]) {
    pending[attempts.length - 1].reject(new Error("network down"));
    await clock.flush();
    retryDelays.push(failureDelays.at(-1));
    assert.equal(failureDelays.at(-1), expectedDelay);
    await clock.advance(expectedDelay - 1);
    assert.equal(attempts.length, retryDelays.length + 2, `no retry before the ${expectedDelay}ms delay`);
    await clock.advance(1);
    assert.equal(attempts.length, retryDelays.length + 3, `retry after the ${expectedDelay}ms delay`);
  }
  pending[attempts.length - 1].reject(new Error("network down"));
  await clock.flush();
  assert.equal(failureDelays.at(-1), null, "retry ladder is exhausted and reports a terminal failure");
  const attemptsAtGiveUp = attempts.length;
  await clock.advance(60_000);
  assert.equal(attempts.length, attemptsAtGiveUp, "no further polling after the retry ladder is exhausted");

  // 4) A fresh start after a successful response resets the ladder: the next
  //    transport failure waits 2s again instead of the last 15s step.
  poller.start("job-2", handlers);
  assert.equal(attempts.length, attemptsAtGiveUp + 1);
  pending[attempts.length - 1].reject(new Error("network down"));
  await clock.flush();
  assert.equal(failureDelays.at(-1), 2_000, "retry ladder restarts at 2s for a new poll session");
  await clock.advance(2_000);
  pending[attempts.length - 1].resolve({ id: "job-2", kind: "install", state: "running", output: "", startedAt: 2 });
  await clock.flush();
  await clock.advance(1_000);
  pending[attempts.length - 1].reject(new Error("network down"));
  await clock.flush();
  assert.equal(failureDelays.at(-1), 2_000, "a successful response resets the retry ladder");

  // 5) A server-reported terminal `failed` is not a transport error: it is
  //    delivered straight to onStatus and stops the poller (no retries).
  const terminalStatuses = [];
  const terminalFailures = [];
  poller.start("job-3", {
    onStatus: (status) => terminalStatuses.push(status),
    onTransportFailure: (_error, delay) => terminalFailures.push(delay),
  });
  pending[attempts.length - 1].resolve({
    id: "job-3",
    kind: "install",
    state: "failed",
    output: "",
    startedAt: 3,
    errorCode: "command-failed",
  });
  await clock.flush();
  assert.equal(terminalStatuses.length, 1);
  assert.equal(terminalStatuses[0].state, "failed", "server-terminal failure reaches onStatus immediately");
  assert.equal(terminalFailures.length, 0, "terminal job failure is not treated as a transport retry");
  const terminalAttempts = attempts.length;
  await clock.advance(60_000);
  assert.equal(attempts.length, terminalAttempts, "terminal job state stops the poller");

  poller.stop();
});

test("ArtifactsPanel pauses 8s refetchInterval in background and resumes + refreshes on foreground", () => {
  const artifactsPath = path.resolve(__dirname, "../client/antigravity/artifacts.tsx");
  const originalLoad = Module._load;
  const mini = createMiniReact();
  let appActive = true;
  let lastQueryOptions = null;
  let refetchCalls = 0;

  delete require.cache[artifactsPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return mini.hooks;
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return {
        ActivityIndicator: "ActivityIndicator",
        Image: "Image",
        Pressable: "Pressable",
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin") {
      return {
        defineAttachmentSource: (spec) => spec,
        defineRpc: (spec) => spec,
        defineSubscription: (spec) => spec,
      };
    }
    if (id === "../../shared/antigravity/contracts") {
      return {
        isAntigravityProvider: (provider) => provider === "antigravity",
        listAgentArtifactsRpc: { name: "listAgentArtifacts" },
        readAgentArtifactRpc: { name: "readAgentArtifact" },
        searchArtifactsAttachmentRpc: { name: "searchArtifactsAttachment" },
      };
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        useAgent: () => "antigravity|1",
        useRpc: () => async () => ({ items: [], partial: false }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        Markdown: "Markdown",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "@tanstack/react-query") {
      return {
        useQuery: (options) => {
          lastQueryOptions = options;
          return {
            data: { items: [], partial: false },
            isLoading: false,
            isError: false,
            isFetching: false,
            error: null,
            refetch: async () => {
              refetchCalls += 1;
              return {};
            },
          };
        },
      };
    }
    if (id === "../app-active") {
      return {
        useAppActive: (enabled) => (enabled ? appActive : true),
      };
    }
    if (id === "./messages") {
      return {
        errorMessage: (e) => String(e),
        messages: { message: (k) => k },
        useAntigravityTranslation: () => ({ t: (k) => k, locale: "en" }),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let createArtifactsView;
  try {
    ({ createArtifactsView } = require(artifactsPath));
  } finally {
    Module._load = originalLoad;
  }

  const { ArtifactsPanel } = createArtifactsView({ composers: () => [] });
  const colors = new Proxy({}, { get: () => "#444" });
  const renderPanel = () =>
    mini.render(() =>
      ArtifactsPanel({
        theme: { colors },
        layout: { compact: false },
        params: { agentId: "ag-1" },
        revision: 0,
      }),
    );

  // Foreground active + agent running -> 8000ms polling, no extra refetch on mount.
  renderPanel();
  assert.equal(lastQueryOptions.refetchInterval, 8000);
  assert.equal(refetchCalls, 0);

  // Background -> refetchInterval turns off immediately.
  appActive = false;
  renderPanel();
  assert.equal(lastQueryOptions.refetchInterval, false);
  assert.equal(refetchCalls, 0);

  // Return to foreground -> restores 8000ms interval and triggers immediate catch-up refetch.
  appActive = true;
  renderPanel();
  assert.equal(lastQueryOptions.refetchInterval, 8000);
  assert.equal(refetchCalls, 1);

  mini.unmount();
  delete require.cache[artifactsPath];
});
