"use strict";
require("./register-typescript.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

function createReactStub() {
  let stateSlot = 0;
  let effectSlot = 0;
  let refSlot = 0;
  let current = null;

  const stub = {
    useState(initial) {
      const idx = stateSlot++;
      if (!(idx in current.states)) {
        current.states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const inst = current;
      const setState = (next) => {
        const prev = inst.states[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          inst.states[idx] = value;
          inst.render();
        }
      };
      return [current.states[idx], setState];
    },
    useRef(initial) {
      const idx = refSlot++;
      if (!(idx in current.refs)) {
        current.refs[idx] = { current: initial };
      }
      return current.refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectSlot++;
      const prev = current.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        current.pendingEffects.push({ idx, fn, deps });
      }
    },
  };

  function mount(renderFn) {
    const inst = {
      states: [],
      refs: [],
      effects: [],
      pendingEffects: [],
      lastResult: undefined,
      render() {
        stateSlot = 0;
        effectSlot = 0;
        refSlot = 0;
        inst.pendingEffects = [];
        current = inst;
        try {
          inst.lastResult = renderFn();
        } finally {
          current = null;
        }
        const pending = inst.pendingEffects.slice();
        inst.pendingEffects = [];
        for (const item of pending) {
          const prev = inst.effects[item.idx];
          if (prev && typeof prev.cleanup === "function") prev.cleanup();
          const cleanup = item.fn();
          inst.effects[item.idx] = { deps: item.deps, cleanup };
        }
        return inst.lastResult;
      },
      unmount() {
        for (const entry of inst.effects) {
          if (entry && typeof entry.cleanup === "function") entry.cleanup();
        }
        inst.effects = [];
      },
    };
    inst.render();
    return inst;
  }

  return { stub, mount };
}

function loadVisibilityModules(t, reactStub) {
  let appStateValue = "active";
  const appStateListeners = new Set();
  const rnStub = {
    Platform: { OS: "ios" },
    AppState: {
      get currentState() {
        return appStateValue;
      },
      addEventListener(type, listener) {
        if (type === "change") appStateListeners.add(listener);
        return { remove: () => appStateListeners.delete(listener) };
      },
    },
  };

  const originalLoad = Module._load;
  const visPath = require.resolve("../client/agent-visibility.ts");
  const appActivePath = require.resolve("../client/app-active.ts");
  const agSummariesPath = require.resolve("../client/antigravity/tool-summaries.ts");
  delete require.cache[visPath];
  delete require.cache[appActivePath];
  delete require.cache[agSummariesPath];

  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return reactStub;
    if (id === "react-native") return rnStub;
    return originalLoad.call(this, id, parent, isMain);
  };

  let vis;
  let appActive;
  let agSummaries;
  try {
    appActive = require(appActivePath);
    vis = require(visPath);
    agSummaries = require(agSummariesPath);
  } finally {
    Module._load = originalLoad;
  }

  t.after(() => {
    vis.resetAgentVisibilityForTests();
    appActive.resetAppActiveForTests();
    delete require.cache[visPath];
    delete require.cache[appActivePath];
    delete require.cache[agSummariesPath];
  });

  function setAppState(next) {
    appStateValue = next;
    for (const listener of Array.from(appStateListeners)) listener(next);
  }

  return { vis, appActive, agSummaries, setAppState };
}

function makeFakeWorkspaceLayout(initialState) {
  let state = initialState;
  const listeners = new Set();
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  return {
    layout: {
      get() {
        return state;
      },
      subscribe(listener) {
        subscribeCalls += 1;
        listeners.add(listener);
        return () => {
          if (listeners.delete(listener)) unsubscribeCalls += 1;
        };
      },
    },
    setState(next) {
      state = next;
      for (const listener of Array.from(listeners)) listener();
    },
    get listenerCount() {
      return listeners.size;
    },
    get subscribeCalls() {
      return subscribeCalls;
    },
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
  };
}

test("parseProviderSubagentStreamId round-trips encoded ids and rejects malformed strings", (t) => {
  const { stub } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  const id = vis.formatProviderSubagentStreamId("agent/1", "sub:2");
  assert.equal(id, "provider:agent%2F1:sub%3A2");
  assert.deepEqual(vis.parseProviderSubagentStreamId(id), {
    parentAgentId: "agent/1",
    subagentId: "sub:2",
  });
  assert.equal(vis.parseProviderSubagentStreamId("plain-agent"), null);
  assert.equal(vis.parseProviderSubagentStreamId("provider:onlyone"), null);
  assert.equal(vis.parseProviderSubagentStreamId("provider:a:b:c"), null);
  assert.equal(vis.parseProviderSubagentStreamId("provider:%E0%A4%A:sub"), null);
});

test("isAgentVisibleInLayout handles tabs, split panes, phone modal sheets, subagents, and conservative fallbacks", (t) => {
  const { stub } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  // Conservative fallbacks: empty / null / agent not in tabs -> true.
  assert.equal(vis.isAgentVisibleInLayout("agent-a", null), true);
  assert.equal(
    vis.isAgentVisibleInLayout("agent-a", { panes: [], tabs: [], focusedPaneId: null, focusedTabId: null }),
    true,
  );
  assert.equal(
    vis.isAgentVisibleInLayout("agent-other", {
      panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
      tabs: [{ id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } }],
      focusedPaneId: "p1",
      focusedTabId: "t1",
    }),
    true,
  );

  // Single pane with 2 agent tabs: only activeTabId is visible.
  const twoTabsState = {
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  };
  assert.equal(vis.isAgentVisibleInLayout("agent-a", twoTabsState), true);
  assert.equal(vis.isAgentVisibleInLayout("agent-b", twoTabsState), false);

  // Desktop split panes: both active pane tabs are visible, 3rd hidden tab is false.
  const splitState = {
    panes: [
      { id: "p1", kind: "main", activeTabId: "t1" },
      { id: "p2", kind: "main", activeTabId: "t2" },
    ],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p2", panelId: "paseo/agent", params: { agentId: "agent-b" } },
      { id: "t3", paneId: "p2", panelId: "paseo/agent", params: { agentId: "agent-c" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  };
  assert.equal(vis.isAgentVisibleInLayout("agent-a", splitState), true);
  assert.equal(vis.isAgentVisibleInLayout("agent-b", splitState), true);
  assert.equal(vis.isAgentVisibleInLayout("agent-c", splitState), false);

  // Compact modal sheet (paneId: null) showing provider subagent covers main agent and lower sheet.
  const sub1StreamId = vis.formatProviderSubagentStreamId("agent-a", "sub-1");
  const sub2StreamId = vis.formatProviderSubagentStreamId("agent-a", "sub-2");
  const sheetState = {
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "s1", paneId: null, panelId: "paseo/subagent", params: { parentAgentId: "agent-a", subagentId: "sub-1" } },
      { id: "s2", paneId: null, panelId: "paseo/subagent", params: { parentAgentId: "agent-a", subagentId: "sub-2" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "s2",
  };
  assert.equal(vis.isAgentVisibleInLayout("agent-a", sheetState), false);
  assert.equal(vis.isAgentVisibleInLayout(sub1StreamId, sheetState), false);
  assert.equal(vis.isAgentVisibleInLayout(sub2StreamId, sheetState), true);
});

test("useAgentTabVisible shares one workspace subscription, reacts to tab/sheet changes, combines with AppState, and cleans up", (t) => {
  const { stub, mount } = createReactStub();
  const { vis, appActive, setAppState } = loadVisibilityModules(t, stub);

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });

  const unregister = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  const subStreamId = vis.formatProviderSubagentStreamId("agent-a", "child-1");
  const useCombined = (id, enabled) => {
    const fg = appActive.useAppActive(enabled);
    return fg && vis.useAgentTabVisible(id, enabled && fg);
  };
  const rowA = mount(() => useCombined("agent-a", true));
  const rowB = mount(() => useCombined("agent-b", true));
  const rowSub = mount(() => useCombined(subStreamId, true));
  const settledRow = mount(() => useCombined("agent-b", false));

  assert.equal(ws.subscribeCalls, 1, "all rows in ws-1 share one layout subscription");
  assert.equal(ws.listenerCount, 1);
  assert.equal(rowA.lastResult, true);
  assert.equal(rowB.lastResult, false);
  assert.equal(rowSub.lastResult, true, "subagent not yet in layout tabs stays safely visible");
  assert.equal(settledRow.lastResult, true, "disabled rows return true without subscribing");

  // Switch active tab to agent-b -> agent-a pauses, agent-b resumes.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  assert.equal(rowA.lastResult, false);
  assert.equal(rowB.lastResult, true);

  // Open provider subagent sheet over workspace -> agent-b pauses, subagent sheet stays active.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
      { id: "s1", paneId: null, panelId: "paseo/subagent", params: { parentAgentId: "agent-a", subagentId: "child-1" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "s1",
  });
  assert.equal(rowB.lastResult, false);
  assert.equal(rowSub.lastResult, true);

  // Backgrounding the whole app pauses even the visible sheet; foregrounding restores it.
  setAppState("background");
  assert.equal(rowSub.lastResult, false);
  setAppState("active");
  assert.equal(rowSub.lastResult, true);

  // Unmounting all active rows releases the workspace layout subscription immediately.
  rowA.unmount();
  rowB.unmount();
  assert.equal(ws.listenerCount, 1);
  rowSub.unmount();
  assert.equal(ws.listenerCount, 0);
  assert.equal(ws.unsubscribeCalls, 1);
  settledRow.unmount();
  unregister();
});

test("tool-summaries pauses only the hidden agent poll timer and flushes deferred refresh on tab return", async (t) => {
  const { stub, mount } = createReactStub();
  const { vis, appActive, agSummaries } = loadVisibilityModules(t, stub);

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregisterVis = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  const calls = [];
  const intervals = new Map();
  let nextIntervalId = 1;
  t.mock.method(global, "setInterval", (fn) => {
    const id = nextIntervalId++;
    intervals.set(id, fn);
    return id;
  });
  t.mock.method(global, "clearInterval", (id) => {
    intervals.delete(id);
  });

  const unregisterReader = agSummaries.registerAntigravityToolSummariesReader(
    async (agentId) => {
      calls.push(agentId);
      // Leave agent-a unresolved so its running poll interval remains armed,
      // while agent-b returns its summary once unpaused on tab switch.
      if (agentId === "agent-a") {
        return { byCommand: {}, prefixes: [] };
      }
      return { byCommand: { "npm test": `summary-${agentId}` }, prefixes: [] };
    },
    vis.createCombinedAgentVisibilityBridge({
      isAppActiveNow: appActive.isAppActiveNow,
      subscribeAppActive: appActive.subscribeAppActive,
    }),
  );

  const compA = mount(() => agSummaries.useAntigravityCommandSummary("agent-a", "npm test", "running", "row-a", true));
  const compB = mount(() => agSummaries.useAntigravityCommandSummary("agent-b", "npm test", "running", "row-b", true));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls, ["agent-a"], "hidden agent-b defers its RPC while visible agent-a fetches");
  assert.equal(intervals.size, 1, "only visible agent-a arms a running poll interval");

  // Switching to agent-b pauses agent-a's interval and immediately flushes agent-b's deferred fetch.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls, ["agent-a", "agent-b"]);
  assert.equal(compB.lastResult, "summary-agent-b");
  assert.equal(intervals.size, 0, "agent-a paused when hidden and agent-b stopped once resolved");

  // Switching back to agent-a resumes agent-a's running poll interval.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(intervals.size, 1, "agent-a resumes polling when visible again");

  compA.unmount();
  compB.unmount();
  assert.equal(intervals.size, 0);
  unregisterReader();
  unregisterVis();
});

test("missing or throwing layout.subscribe never locks visibility to false, and transient throws retry after backoff", (t) => {
  const { stub, mount } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  let fakeNow = 100_000;
  t.mock.method(Date, "now", () => fakeNow);

  const hiddenState = {
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  };

  // Case 1: subscribe throws transiently on first attempt, then succeeds after 15s backoff.
  let throwOnce = true;
  const ws = makeFakeWorkspaceLayout(hiddenState);
  const unregister1 = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: () => ({
      get: () => ws.layout.get(),
      subscribe: (listener) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error("subscribe temporarily unavailable");
        }
        return ws.layout.subscribe(listener);
      },
    }),
  });
  vis.recordAgentWorkspace("agent-b", "ws-throw");
  const rowThrow = mount(() => vis.useAgentTabVisible("agent-b", true));
  assert.equal(rowThrow.lastResult, true, "throwing subscribe must fail-open to visible");
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true);
  // Still inside 15s backoff window -> stays conservatively visible.
  fakeNow += 5_000;
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true);
  // Once backoff expires -> retries subscribe and resumes accurate hidden detection.
  fakeNow += 15_000;
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), false);
  assert.equal(ws.listenerCount, 1);
  rowThrow.unmount();
  unregister1();

  // Case 2: subscribe is missing (non-function) -> stays permanently fail-open until host re-registers.
  const unregister2 = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: () => ({
      get: () => hiddenState,
    }),
  });
  vis.recordAgentWorkspace("agent-b", "ws-nosub");
  const rowNoSub = mount(() => vis.useAgentTabVisible("agent-b", true));
  assert.equal(rowNoSub.lastResult, true, "missing subscribe must fall back to visible");
  fakeNow += 60_000;
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true);
  rowNoSub.unmount();
  unregister2();
});

test("2000-entry workspace eviction preserves active subscribers and their parent agents, and undefined omits do not erase mappings", (t) => {
  const { stub, mount } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  // Valid multi-tab single-pane layout: t1 active, t2 & s1 are hidden tabs in the same pane.
  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-pinned" } },
      { id: "s1", paneId: "p1", panelId: "paseo/subagent", params: { parentAgentId: "agent-parent", subagentId: "child-1" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregister = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });

  vis.recordAgentWorkspace("agent-pinned", "ws-1");
  vis.recordAgentWorkspace("agent-parent", "ws-1");
  // Optional omitted workspaceId must not erase existing mapping.
  vis.recordAgentWorkspace("agent-pinned", undefined);

  const subStreamId = vis.formatProviderSubagentStreamId("agent-parent", "child-1");
  const rowPinned = mount(() => vis.useAgentTabVisible("agent-pinned", true));
  const rowSub = mount(() => vis.useAgentTabVisible(subStreamId, true));
  assert.equal(rowPinned.lastResult, false);
  assert.equal(rowSub.lastResult, false);

  // Flood past MAX_AGENT_WORKSPACES (2000) to trigger eviction.
  for (let i = 0; i < 2_050; i += 1) {
    vis.recordAgentWorkspace(`filler-${i}`, "ws-other");
  }

  assert.equal(vis.isAgentTabVisibleNow("agent-pinned"), false, "pinned direct subscriber mapping must survive eviction");
  assert.equal(vis.isAgentTabVisibleNow(subStreamId), false, "pinned parent mapping for subagent must survive eviction");

  rowPinned.unmount();
  rowSub.unmount();
  unregister();
});

test("useAgentTabVisible returns fresh visibility on agentId swap and skips listeners unsubscribed mid-broadcast", (t) => {
  const { stub, mount } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregister = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  let currentId = "agent-a";
  const observedRenderValues = [];
  const row = mount(() => {
    const v = vis.useAgentTabVisible(currentId, true);
    observedRenderValues.push(`${currentId}:${v}`);
    return v;
  });
  assert.deepEqual(observedRenderValues, ["agent-a:true"]);

  // Switch agentId on same mounted component: first render must read agent-b's false immediately.
  currentId = "agent-b";
  row.render();
  assert.equal(observedRenderValues[1], "agent-b:false", "must not flash previous agent-a true on first frame");
  row.unmount();

  // Mid-broadcast unsubscription safety.
  let unsubB = null;
  let bCalls = 0;
  const unsubA = vis.subscribeAgentTabVisible("agent-a", () => {
    unsubB?.();
  });
  unsubB = vis.subscribeAgentTabVisible("agent-b", () => {
    bCalls += 1;
  });
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  assert.equal(bCalls, 0, "listener unsubscribed during broadcast must not be invoked");
  unsubA();
  unregister();
});

test("claude-tool-summaries flips pending to false on hide while RPC is inflight, avoids duplicate inflight RPC on resume, and flushes deferred refresh within STALE_MS", async (t) => {
  const { stub, mount } = createReactStub();
  const { vis, appActive } = loadVisibilityModules(t, stub);

  const originalLoad = Module._load;
  const claudePath = require.resolve("../client/claude-tool-summaries.ts");
  delete require.cache[claudePath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let claudeMod;
  try {
    claudeMod = require(claudePath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    claudeMod.__resetClaudeToolSummariesForTests();
    delete require.cache[claudePath];
  });

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregisterVis = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  const calls = [];
  let responseVersion = 0;
  let resolveFirstA = null;
  const unregisterReader = claudeMod.registerClaudeToolSummariesReader(
    async (agentId) => {
      calls.push(agentId);
      responseVersion += 1;
      if (agentId === "agent-a" && responseVersion === 1) {
        return await new Promise((resolve) => {
          resolveFirstA = resolve;
        });
      }
      return { byCallId: { "call-1": `desc-${agentId}-${responseVersion}` } };
    },
    vis.createCombinedAgentVisibilityBridge({
      isAppActiveNow: appActive.isAppActiveNow,
      subscribeAppActive: appActive.subscribeAppActive,
    }),
  );

  // Visible agent-a mounts with an in-flight RPC -> settled is still false, so pending must be true.
  const compA = mount(() => claudeMod.useClaudeCommandSummaryState("agent-a", "call-1", "running", "row-a", true));
  assert.deepEqual(calls, ["agent-a"]);
  assert.equal(compA.lastResult.pending, true, "visible agent with in-flight RPC reports pending=true");

  // Hide agent-a while RPC is still in-flight (settled is still false!) -> re-render must report pending=false.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  compA.render();
  assert.equal(compA.lastResult.pending, false, "hidden agent must report pending=false even before first RPC settles");

  // Switch back to agent-a while first RPC is STILL in-flight -> must NOT schedule a second RPC when it resolves.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  resolveFirstA({ byCallId: {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["agent-a"], "resume while inflight must NOT fire a duplicate second RPC");

  // Now hide agent-a again (no inflight) and mount hidden agent-b, then rapidly switch back within STALE_MS.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  const compB = mount(() => claudeMod.useClaudeCommandSummaryState("agent-b", "call-1", "running", "row-b", true));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["agent-a", "agent-b"]);
  assert.match(compB.lastResult.summary, /^desc-agent-b-/);

  // Switch back to agent-a within STALE_MS (inflight is null): resume must force refresh (never skipped!).
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["agent-a", "agent-b", "agent-a"], "rapid resume within STALE_MS with idle inflight must flush refresh");
  assert.match(compA.lastResult.summary, /^desc-agent-a-/);

  compA.unmount();
  compB.unmount();
  unregisterReader();
  unregisterVis();
});

test("tool-summaries and background-tasks coalesce resume while an RPC is already in flight", async (t) => {
  const { stub, mount } = createReactStub();
  const { vis, appActive, agSummaries } = loadVisibilityModules(t, stub);

  const originalLoad = Module._load;
  const bgPath = require.resolve("../client/antigravity/background-tasks.ts");
  delete require.cache[bgPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let bgMod;
  try {
    bgMod = require(bgPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[bgPath];
  });

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregisterVis = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  const bridge = vis.createCombinedAgentVisibilityBridge({
    isAppActiveNow: appActive.isAppActiveNow,
    subscribeAppActive: appActive.subscribeAppActive,
  });

  let sumCalls = 0;
  let resolveSum = null;
  const unregSum = agSummaries.registerAntigravityToolSummariesReader(async () => {
    sumCalls += 1;
    return await new Promise((resolve) => {
      resolveSum = resolve;
    });
  }, bridge);

  let bgCalls = 0;
  let resolveBg = null;
  const unregBg = bgMod.registerAntigravityBackgroundTasksReader(async () => {
    bgCalls += 1;
    return await new Promise((resolve) => {
      resolveBg = resolve;
    });
  }, bridge);

  const sumComp = mount(() => agSummaries.useAntigravityCommandSummary("agent-a", "npm test", "running", "r1", true));
  const bgComp = mount(() => bgMod.useAntigravityBackgroundTasksSnapshot("agent-a", true, true));
  assert.equal(sumCalls, 1);
  assert.equal(bgCalls, 1);

  // Hide then immediately resume while both requests are still in-flight.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });

  resolveSum({ byCommand: { "npm test": "done" }, prefixes: [] });
  resolveBg({ conversationId: "c1", tasks: [], recentOutcomes: [] });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(sumCalls, 1, "tool-summaries resume while inflight must not fire a second RPC");
  assert.equal(bgCalls, 1, "background-tasks resume while inflight must not fire a second RPC");

  sumComp.unmount();
  bgComp.unmount();
  unregSum();
  unregBg();
  unregisterVis();
});

test("background-tasks pauses hidden agent timers and flushes deferred refresh on tab return", async (t) => {
  const { stub, mount } = createReactStub();
  const { vis, appActive } = loadVisibilityModules(t, stub);

  const originalLoad = Module._load;
  const bgPath = require.resolve("../client/antigravity/background-tasks.ts");
  delete require.cache[bgPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let bgMod;
  try {
    bgMod = require(bgPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[bgPath];
  });

  const ws = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const unregisterVis = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws.layout : null),
  });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-1");

  const calls = [];
  const timeouts = new Map();
  let nextTimeoutId = 1;
  t.mock.method(global, "setTimeout", (fn) => {
    const id = nextTimeoutId++;
    timeouts.set(id, fn);
    return id;
  });
  t.mock.method(global, "clearTimeout", (id) => {
    timeouts.delete(id);
  });

  const unregisterReader = bgMod.registerAntigravityBackgroundTasksReader(
    async (agentId) => {
      calls.push(agentId);
      return {
        conversationId: `conv-${agentId}`,
        tasks: [{ taskId: `task-${agentId}`, command: "npm test", summary: null, startedAt: null, updatedAtMs: null, logBytes: 10, latestLine: "ok", tail: "ok", progress: null }],
        recentOutcomes: [],
      };
    },
    vis.createCombinedAgentVisibilityBridge({
      isAppActiveNow: appActive.isAppActiveNow,
      subscribeAppActive: appActive.subscribeAppActive,
    }),
  );

  const snapA = mount(() => bgMod.useAntigravityBackgroundTasksSnapshot("agent-a", true, true));
  const snapB = mount(() => bgMod.useAntigravityBackgroundTasksSnapshot("agent-b", true, true));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls, ["agent-a"], "only visible agent-a fetches initially");
  assert.equal(timeouts.size, 1, "only visible agent-a schedules next poll timeout");

  // Switch to agent-b: agent-a timer stops, agent-b flushes deferred fetch and arms its timer.
  ws.setState({
    panes: [{ id: "p1", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t2",
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["agent-a", "agent-b"]);
  assert.equal(snapB.lastResult.tasks.length, 1);
  assert.equal(timeouts.size, 1);

  snapA.unmount();
  snapB.unmount();
  assert.equal(timeouts.size, 0);
  unregisterReader();
  unregisterVis();
});

test("startAgentActivityMonitor records workspace mappings on snapshot/upsert, ignores stale paginated snapshots, preserves omitted workspaceId, and cleans up on drop/disconnect/dispose", async (t) => {
  const { stub } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);

  const originalLoad = Module._load;
  const monitorPath = require.resolve("../client/agent-activity-monitor.ts");
  delete require.cache[monitorPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let monitorMod;
  try {
    monitorMod = require(monitorPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[monitorPath];
  });

  const ws1 = makeFakeWorkspaceLayout({
    panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
    tabs: [
      { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p1",
    focusedTabId: "t1",
  });
  const ws2 = makeFakeWorkspaceLayout({
    panes: [{ id: "p2", kind: "main", activeTabId: "t2" }],
    tabs: [
      { id: "t2", paneId: "p2", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ],
    focusedPaneId: "p2",
    focusedTabId: "t2",
  });
  const unregisterVis = vis.registerAgentVisibilityHost({
    getWorkspaceLayout: (wsId) => (wsId === "ws-1" ? ws1.layout : wsId === "ws-2" ? ws2.layout : null),
  });

  let subHandlers = null;
  let resolvePage2 = null;
  const paseo = {
    agents: {
      async list(opts) {
        if (opts.subscribe) {
          return {
            subscription: {
              subscribe(handlers) {
                subHandlers = handlers;
                return () => {};
              },
              async release() {},
            },
          };
        }
        return await new Promise((resolve) => {
          resolvePage2 = resolve;
        });
      },
    },
  };

  const stop = monitorMod.startAgentActivityMonitor(paseo, { retryDelayMs: 60_000 });
  await new Promise((r) => setImmediate(r));
  assert.ok(subHandlers, "directory subscription attached");

  // Page 1 starts a paginated snapshot; before page 2 arrives, a live upsert moves agent-b to ws-2.
  subHandlers.snapshot({
    entries: [{ agent: { id: "agent-a", status: "running", workspaceId: "ws-1" } }],
    pageInfo: { hasMore: true, nextCursor: "cursor-2" },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(vis.isAgentTabVisibleNow("agent-a"), true);

  subHandlers.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: "agent-b", status: "running", workspaceId: "ws-2" } },
  });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true, "agent-b is active in ws-2");

  // Page 2 arrives with stale agent-b still pointing at ws-1 (changed === true) -> must NOT overwrite ws-2!
  resolvePage2({
    entries: [{ agent: { id: "agent-b", status: "running", workspaceId: "ws-1" } }],
    pageInfo: { hasMore: false, nextCursor: null },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true, "stale snapshot page must not overwrite newer workspaceId");

  // Explicit upsert moves agent-b to ws-1 (hidden), then partial upsert omitting workspaceId keeps ws-1.
  subHandlers.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: "agent-b", status: "running", workspaceId: "ws-1" } },
  });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), false);
  subHandlers.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: "agent-b", status: "idle" } },
  });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), false, "omitted workspaceId must preserve existing mapping");

  // Drop agent-b removes mapping -> conservative true.
  subHandlers.update({ type: "agent_update", payload: { kind: "drop", agentId: "agent-b" } });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true);

  // Upsert restores mapping, then stop() (dispose) clears all monitor-owned mappings.
  subHandlers.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: "agent-b", status: "running", workspaceId: "ws-1" } },
  });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), false);
  stop();
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true, "dispose must clear monitor-owned workspace mappings");

  // Re-start monitor and verify disconnect error also clears monitor-owned mappings.
  subHandlers = null;
  const stop2 = monitorMod.startAgentActivityMonitor(paseo, { retryDelayMs: 60_000 });
  await new Promise((r) => setImmediate(r));
  assert.ok(subHandlers, "restarted directory subscription attached");
  subHandlers.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: "agent-b", status: "running", workspaceId: "ws-1" } },
  });
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), false);
  subHandlers.error(new Error("ws dropped"));
  assert.equal(vis.isAgentTabVisibleNow("agent-b"), true, "disconnect reset must clear stale workspace mappings");
  stop2();
  unregisterVis();
});

test("unsubscribed queries share one layout read per tick and never create a host subscription", async (t) => {
  const { stub } = createReactStub();
  const { vis } = loadVisibilityModules(t, stub);
  const state = { panes: [], tabs: [], focusedPaneId: null, focusedTabId: null };
  const wsOne = makeFakeWorkspaceLayout(state);
  const wsTwo = makeFakeWorkspaceLayout(state);
  let reads = 0;
  const counted = (fake) => ({
    get() {
      reads += 1;
      return fake.layout.get();
    },
    subscribe: fake.layout.subscribe,
  });
  const layouts = { "ws-1": counted(wsOne), "ws-2": counted(wsTwo) };
  const unregister = vis.registerAgentVisibilityHost({ getWorkspaceLayout: (id) => layouts[id] });
  vis.recordAgentWorkspace("agent-a", "ws-1");
  vis.recordAgentWorkspace("agent-b", "ws-2");

  for (let i = 0; i < 200; i += 1) vis.isAgentTabVisibleNow("agent-b");
  assert.equal(reads, 1, "one render pass reads the layout once");
  await Promise.resolve();
  vis.isAgentTabVisibleNow("agent-b");
  assert.equal(reads, 2, "the next tick reads fresh state");

  const off = vis.subscribeAgentTabVisible("agent-a", () => {});
  vis.isAgentTabVisibleNow("agent-b");
  assert.equal(wsOne.listenerCount, 1);
  assert.equal(wsTwo.listenerCount, 0, "a query alone must not subscribe its workspace");
  off();
  assert.equal(wsOne.listenerCount, 0);
  unregister();
});
