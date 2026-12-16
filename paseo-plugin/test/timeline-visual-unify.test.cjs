/**
 * Unit and component-level regression tests for:
 * - Shared `timeline-style-store.ts` (single-leader `useSettings`, single `Dimensions` listener, referential stability)
 * - Completed `render_ui` silent noise suppression
 * - Unified frameless 13px/24px process rows + 2px left rail + `AnimatedBodyParagraph` + `timelineStyleSettings` across DSH & Antigravity
 * - `React.memo` wrapping on timeline row components
 * - `antigravity/subagents.tsx` `useAppActive` polling gates + `<Markdown>` memo isolation
 */
"use strict";

require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const { TIMELINE_STYLE_DEFAULTS } = require("../shared/settings.ts");
const { isRenderUiToolName, shouldSilenceToolRow, toolCallData } = require("../client/tool-call-data.ts");

function createMiniReactRuntime() {
  const fibers = new Map();
  let currentId = null;
  let hookIdx = 0;
  let pendingEffects = [];
  let dirty = false;

  const REACT_MEMO = Symbol("react.memo");

  function getFiber(id) {
    let f = fibers.get(id);
    if (!f) {
      f = { states: [], refs: [], memos: [], effects: [], cleanups: [] };
      fibers.set(id, f);
    }
    return f;
  }

  const sameDeps = (a, b) =>
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v, i) => Object.is(v, b[i]));

  const react = {
    Fragment: "Fragment",
    createElement(type, props, ...children) {
      const merged = props ? { ...props } : {};
      if (children.length === 1) merged.children = children[0];
      else if (children.length > 1) merged.children = children;
      return { type, props: merged };
    },
    memo(component) {
      return { $$typeof: REACT_MEMO, type: component };
    },
    useState(init) {
      const f = getFiber(currentId);
      const i = hookIdx++;
      if (!(i in f.states)) {
        f.states[i] = typeof init === "function" ? init() : init;
      }
      const id = currentId;
      return [
        f.states[i],
        (next) => {
          const fiber = getFiber(id);
          const value = typeof next === "function" ? next(fiber.states[i]) : next;
          if (!Object.is(fiber.states[i], value)) {
            fiber.states[i] = value;
            dirty = true;
          }
        },
      ];
    },
    useRef(init) {
      const f = getFiber(currentId);
      const i = hookIdx++;
      if (!(i in f.refs)) f.refs[i] = { current: init };
      return f.refs[i];
    },
    useCallback(fn) {
      hookIdx++;
      return fn;
    },
    useMemo(factory, deps) {
      const f = getFiber(currentId);
      const i = hookIdx++;
      if (f.memos[i] && sameDeps(f.memos[i].deps, deps)) {
        return f.memos[i].value;
      }
      const value = factory();
      f.memos[i] = { deps, value };
      return value;
    },
    useEffect(effect, deps) {
      const f = getFiber(currentId);
      const i = hookIdx++;
      const prev = f.effects[i];
      if (prev && sameDeps(prev.deps, deps)) return;
      f.effects[i] = { deps };
      pendingEffects.push({ id: currentId, i, effect });
    },
    useLayoutEffect(effect, deps) {
      react.useEffect(effect, deps);
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, setTick] = react.useState(0);
      react.useEffect(() => subscribe(() => setTick((n) => n + 1)), [subscribe]);
      return getSnapshot();
    },
  };

  function expand(node, pathKey) {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => expand(child, `${pathKey}[${idx}]`));
    }
    const { type, props } = node;
    const isMemo = type && typeof type === "object" && type.$$typeof === REACT_MEMO;
    const fn = isMemo ? type.type : typeof type === "function" ? type : null;
    if (fn) {
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = `${pathKey}/${fn.name || "Fn"}`;
      hookIdx = 0;
      let out;
      try {
        out = fn(props ?? {});
      } finally {
        currentId = prevId;
        hookIdx = prevIdx;
      }
      return expand(out, currentId);
    }
    const nextProps = props ? { ...props } : {};
    if ("children" in nextProps) {
      nextProps.children = expand(nextProps.children, `${pathKey}/${String(type)}`);
    }
    return { type, props: nextProps };
  }

  function flushEffects() {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const { id, i, effect } of batch) {
      const f = getFiber(id);
      if (typeof f.cleanups[i] === "function") f.cleanups[i]();
      const cleanup = effect();
      f.cleanups[i] = typeof cleanup === "function" ? cleanup : undefined;
    }
  }

  function render(rootKey, element) {
    let tree;
    let guard = 0;
    do {
      dirty = false;
      tree = expand(element, rootKey);
      flushEffects();
      guard += 1;
    } while (dirty && guard < 10);
    return tree;
  }

  function unmountPrefix(prefix) {
    for (const [id, f] of Array.from(fibers.entries())) {
      if (id === prefix || id.startsWith(`${prefix}/`) || id.startsWith(`${prefix}[`)) {
        for (const cleanup of f.cleanups) {
          if (typeof cleanup === "function") cleanup();
        }
        fibers.delete(id);
      }
    }
  }

  return { REACT_MEMO, react, render, unmountPrefix };
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && "children" in node.props) findAll(node.props.children, predicate, out);
  return out;
}

function flatStyle(style) {
  if (style === null || style === undefined || typeof style !== "object") return {};
  if (Array.isArray(style)) return style.reduce((acc, item) => Object.assign(acc, flatStyle(item)), {});
  return { ...style };
}

test("timeline-style-store shares one useSettings leader and one Dimensions listener across rows", () => {
  const rt = createMiniReactRuntime();
  let useSettingsCalls = 0;
  let currentSettings = { ...TIMELINE_STYLE_DEFAULTS, rowMarginY: 4, toolRowMinHeight: 30, expandedMaxHeight: 340 };
  let dimListeners = [];
  let dimHeight = 844;
  let dimAttachCount = 0;
  let dimRemoveCount = 0;

  const originalLoad = Module._load;
  const storePath = require.resolve("../client/timeline-style-store.ts");
  delete require.cache[storePath];

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return rt.react;
    if (id === "@getpaseo/plugin/client") {
      return {
        useSettings: () => {
          useSettingsCalls += 1;
          return { status: "ready", values: currentSettings };
        },
      };
    }
    if (id === "react-native") {
      return {
        Dimensions: {
          get: () => ({ width: 390, height: dimHeight }),
          addEventListener: (_type, handler) => {
            dimAttachCount += 1;
            dimListeners.push(handler);
            return {
              remove: () => {
                dimRemoveCount += 1;
                dimListeners = dimListeners.filter((h) => h !== handler);
              },
            };
          },
        },
        useWindowDimensions: () => {
          throw new Error("useWindowDimensions must not be called when Dimensions API exists");
        },
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let store;
  try {
    store = require(storePath);
  } finally {
    Module._load = originalLoad;
  }

  store.resetTimelineStyleStoreForTests();

  const observed = new Map();
  function FakeRow({ id }) {
    const { style, windowHeight, sync } = store.useTimelineStyleAndWindow();
    observed.set(id, { style, windowHeight });
    return { type: "View", props: { children: sync } };
  }

  // Mount 3 rows: ONLY 1 row mounts TimelineStyleSync (1 useSettings call, 1 Dimensions listener).
  rt.render("row-1", { type: FakeRow, props: { id: "row-1" } });
  const callsAfterRow1 = useSettingsCalls;
  rt.render("row-2", { type: FakeRow, props: { id: "row-2" } });
  rt.render("row-3", { type: FakeRow, props: { id: "row-3" } });

  assert.ok(callsAfterRow1 >= 1, "leader row mounts TimelineStyleSync");
  assert.equal(useSettingsCalls, callsAfterRow1, "follower rows must not call useSettings");
  assert.equal(dimAttachCount, 1, "all 3 rows must share ONE Dimensions listener");
  assert.equal(observed.get("row-1").style.rowMarginY, 4);
  assert.equal(observed.get("row-2").style.expandedMaxHeight, 340);
  assert.strictEqual(
    observed.get("row-1").style,
    observed.get("row-3").style,
    "all rows share identical canonical style object reference",
  );
  assert.equal(observed.get("row-2").windowHeight, 844);

  // Publishing structurally identical values does not notify or change reference.
  let styleNotifyCount = 0;
  const unsubStyle = store.subscribeTimelineStyle(() => {
    styleNotifyCount += 1;
  });
  const refBefore = store.getTimelineStyleSnapshot();
  store.publishTimelineStyle({ ...currentSettings });
  assert.equal(styleNotifyCount, 0);
  assert.strictEqual(store.getTimelineStyleSnapshot(), refBefore);

  // Width-only resize must not notify windowHeight listeners; height change must notify.
  let heightNotifyCount = 0;
  const unsubHeight = store.subscribeSharedWindowHeight(() => {
    heightNotifyCount += 1;
  });
  dimListeners.forEach((h) => h({ window: { width: 430, height: 844 } }));
  assert.equal(heightNotifyCount, 0, "width-only change must not trigger height listeners");
  dimHeight = 932;
  dimListeners.forEach((h) => h({ window: { width: 430, height: 932 } }));
  assert.equal(heightNotifyCount, 1);
  assert.equal(store.getSharedWindowHeight(), 932);
  unsubHeight();
  unsubStyle();

  // Unmounting leader row hands off leadership to row-2 seamlessly.
  rt.unmountPrefix("row-1");
  currentSettings = { ...TIMELINE_STYLE_DEFAULTS, rowMarginY: -6, toolRowMinHeight: 20, expandedMaxHeight: 200 };
  rt.render("row-2", { type: FakeRow, props: { id: "row-2" } });
  assert.ok(useSettingsCalls > callsAfterRow1, "new leader row-2 mounts TimelineStyleSync after row-1 unmounts");
  assert.equal(store.getTimelineStyleSnapshot().rowMarginY, -6);
  assert.equal(store.getTimelineStyleSnapshot().expandedMaxHeight, 200);

  // Spacing helper reflects Compact / Default / Relaxed presets accurately.
  const compactSpacing = store.resolveTimelineRowSpacing(store.getTimelineStyleSnapshot());
  assert.deepEqual(compactSpacing, {
    marginVertical: -6,
    paddingVertical: 0,
    minHeight: 20,
    gap: 6,
    lineHeight: 20,
    expandedMaxHeight: 200,
  });

  // Unmounting remaining rows detaches the shared Dimensions listener cleanly.
  rt.unmountPrefix("row-2");
  rt.unmountPrefix("row-3");
  assert.equal(dimRemoveCount, 1, "shared Dimensions listener must detach when subscriber count hits 0");

  store.resetTimelineStyleStoreForTests();
  delete require.cache[storePath];
});

test("isRenderUiToolName and shouldSilenceToolRow suppress only completed error-free render_ui calls", () => {
  for (const name of [
    "render_ui",
    "RENDER_UI",
    "mcp__paseo__render_ui",
    "mcp__genui__render_ui",
    "paseo.render_ui",
    "paseo:render_ui",
    "paseo/render_ui",
  ]) {
    assert.equal(isRenderUiToolName(name), true, `expected match for ${name}`);
    const completed = toolCallData(
      { name, status: "completed", detail: { type: "unknown", input: { ui: "card" }, output: "ok" } },
      "complete",
    );
    assert.equal(shouldSilenceToolRow(completed), true, `completed ${name} should be silenced`);
  }

  for (const name of ["", "bash", "not_render_ui", "render_ui_v2", "render_ui_helper"]) {
    assert.equal(isRenderUiToolName(name), false, `expected non-match for ${name}`);
  }

  const running = toolCallData(
    { name: "mcp__paseo__render_ui", status: "running", detail: { type: "unknown", input: {} } },
    "streaming",
  );
  const failed = toolCallData(
    { name: "render_ui", status: "failed", detail: { type: "unknown", input: {} }, error: { message: "bad ui" } },
    "complete",
  );
  const canceled = toolCallData(
    { name: "paseo.render_ui", status: "canceled", detail: { type: "unknown", input: {} } },
    "complete",
  );
  assert.equal(shouldSilenceToolRow(running), false);
  assert.equal(shouldSilenceToolRow(failed), false);
  assert.equal(shouldSilenceToolRow(canceled), false);
});

test("Antigravity timeline rows & subagent views unify frameless styling, timelineStyleSettings, memo, useAppActive polling, and Markdown isolation", () => {
  const rt = createMiniReactRuntime();
  let appActiveFlag = true;
  const capturedQueries = [];
  let markdownRenders = 0;

  const MarkdownStub = ({ children }) => {
    markdownRenders += 1;
    return { type: "MarkdownHost", props: { children } };
  };

  const originalLoad = Module._load;
  const modulesToReset = [
    "../client/timeline-style-store.ts",
    "../client/antigravity/compactTool.tsx",
    "../client/antigravity/steps.tsx",
    "../client/antigravity/timeline.tsx",
    "../client/antigravity/subagents.tsx",
    "../client/tool-call.tsx",
    "../client/subagent-card.tsx",
  ].map((p) => require.resolve(p));
  for (const p of modulesToReset) delete require.cache[p];

  let currentDetailData = {
    report: "# Final Report\n\nAll checks passed.",
    entries: [{ index: 0, kind: "task", text: "Audit module", tools: [] }],
    artifacts: [],
  };
  let currentSubagentsList = [
    {
      id: "sub-1",
      role: "scout",
      displayName: "探查员",
      type: "worker",
      origin: "swarm",
      state: "running",
      phase: "thinking",
      activity: null,
      task: "Check files",
      steps: 3,
      tools: 1,
      inputTokens: 100,
      cachedTokens: 0,
      outputTokens: 50,
      depth: 1,
      parentId: null,
      model: null,
      startedAt: null,
      updatedAt: null,
      reportedAt: null,
    },
  ];

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return rt.react;
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
        jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return {
        Image: "Image",
        Platform: { OS: "ios", select: (o) => o.ios ?? o.default },
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        TextInput: "TextInput",
        View: "View",
        Dimensions: {
          get: () => ({ width: 390, height: 844 }),
          addEventListener: () => ({ remove() {} }),
        },
        useWindowDimensions: () => ({ width: 390, height: 844 }),
      };
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        useAgent: () => "ws-1",
        useRpc: () => async () => ({}),
        useSettings: () => ({
          status: "ready",
          values: { ...TIMELINE_STYLE_DEFAULTS, rowMarginY: 4, toolRowPaddingY: 3, toolRowMinHeight: 30, toolRowGap: 8, expandedMaxHeight: 340 },
        }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui" || id === "@getpaseo/plugin/client/react-native") {
      return {
        ExternalLink: "ExternalLink",
        Icon: "Icon",
        Markdown: MarkdownStub,
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "@tanstack/react-query") {
      return {
        useQuery: (opts) => {
          capturedQueries.push(opts);
          if (opts.queryKey?.[1] === "subagents") {
            return { data: { subagents: currentSubagentsList, swarmTitle: "测试蜂群" }, isLoading: false, error: null, refetch: async () => {} };
          }
          if (opts.queryKey?.[1] === "subagent") {
            return { data: currentDetailData, isLoading: false, error: null, refetch: async () => {} };
          }
          return { data: undefined, isLoading: false, error: null, refetch: async () => {} };
        },
      };
    }
    if (id === "../app-active" || id === "./app-active") {
      return {
        useAppActive: () => appActiveFlag,
        isAppActiveNow: () => appActiveFlag,
        subscribeAppActive: () => () => {},
      };
    }
    if (id === "../row-entrance" || id === "./row-entrance") {
      return {
        AnimatedBodyParagraph: ({ children, animate }) => ({ type: "AnimatedBodyParagraph", props: { animate, children } }),
        RowEntrance: ({ children }) => ({ type: "RowEntrance", props: { children } }),
        SCROLL_BOX_TEST_ID: "dsh-scroll-box",
        renderInkTrailText: (t) => t,
        shouldCollapseOnBodyPress: () => false,
        useInkStreamReveal: () => ({ labelProgress: Infinity, summaryProgress: Infinity, showSeparator: true, showStat: true }),
      };
    }
    if (id === "../status-ring" || id === "./status-ring") {
      return { StatusRingMark: "StatusRingMark" };
    }
    if (id === "./messages") {
      return {
        useAntigravityTranslation: () => ({ t: (k) => k, locale: "zh-CN" }),
        errorMessage: (e) => String(e),
      };
    }
    if (id === "./subagent-live") {
      return { useLiveSubagentCard: (_a, _c, initial) => initial };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let store;
  let CompactToolRow;
  let createStepsViews;
  let FallbackNote;
  let createSubagentViews;
  let useSubagents;
  let InlineToolCall;
  let SubagentCard;
  let SubagentStatusChips;

  try {
    store = require("../client/timeline-style-store.ts");
    ({ CompactToolRow } = require("../client/antigravity/compactTool.tsx"));
    ({ createStepsViews } = require("../client/antigravity/steps.tsx"));
    ({ FallbackNote } = require("../client/antigravity/timeline.tsx"));
    ({ createSubagentViews, useSubagents } = require("../client/antigravity/subagents.tsx"));
    ({ InlineToolCall } = require("../client/tool-call.tsx"));
    ({ SubagentCard, SubagentStatusChips } = require("../client/subagent-card.tsx"));
  } finally {
    Module._load = originalLoad;
  }

  const fakeStepsStore = {
    observe() {},
    isLatestCall: () => true,
    subscribe: () => () => {},
    getLatest: () => null,
  };
  const { StepsTimelineRow } = createStepsViews(fakeStepsStore);
  const { SubagentCardRow, SubagentCheckRow } = createSubagentViews({
    openScreen() {},
    composers: () => [],
    paseo: { agents: { ref: () => ({ setMetadata: async () => {} }) } },
  });

  // 1. Host-registered timeline rows stay plain functions (`typeof === "function"`)
  // so Paseo's host validator accepts them, while delegating to an inner React.memo;
  // internal sub-components remain directly memo-wrapped.
  for (const [name, comp] of [
    ["InlineToolCall", InlineToolCall],
    ["CompactToolRow", CompactToolRow],
    ["StepsTimelineRow", StepsTimelineRow],
    ["SubagentCardRow", SubagentCardRow],
    ["SubagentCheckRow", SubagentCheckRow],
    ["FallbackNote", FallbackNote],
  ]) {
    assert.equal(typeof comp, "function", `${name} must be a function component for Paseo host validation`);
    const wrappedEl = comp({});
    assert.equal(wrappedEl?.type?.$$typeof, rt.REACT_MEMO, `${name} must delegate to a React.memo inner component`);
  }
  for (const [name, comp] of [
    ["SubagentCard", SubagentCard],
    ["SubagentStatusChips", SubagentStatusChips],
  ]) {
    assert.equal(comp?.$$typeof, rt.REACT_MEMO, `${name} must be wrapped with React.memo`);
  }

  const theme = {
    colors: {
      surface0: "#101011",
      surface1: "#1c1c1f",
      surface2: "#26262a",
      border: "#2e2e33",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "#8ba4ff",
      statusSuccess: "#6cb17b",
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  // Publish Relaxed preset so every Antigravity row must reflect marginVertical=4, minHeight=30, expandedMaxHeight=340.
  store.resetTimelineStyleStoreForTests();
  store.publishTimelineStyle({
    rowMarginY: 4,
    toolRowPaddingY: 3,
    toolRowMinHeight: 30,
    toolRowGap: 8,
    expandedMaxHeight: 340,
  });

  // 2. CompactToolRow: respects timelineStyleSettings + expands with 2px left rail + AnimatedBodyParagraph.
  const compactProps = {
    theme,
    layout: { compact: false },
    item: {
      data: {
        tool: "schedule",
        variant: "timer",
        expr: "60s",
        title: "定时任务",
        subtitle: "检查结果",
        status: "completed",
        detail: "详情文本",
        output: "ok",
      },
    },
  };
  const compactCollapsed = rt.render("compact", { type: CompactToolRow, props: compactProps });
  assert.equal(flatStyle(compactCollapsed.props.style).marginVertical, 4);
  assert.equal(flatStyle(compactCollapsed.props.style).paddingVertical, 3);
  const compactHead = findAll(compactCollapsed, (n) => n.type === "Pressable")[0];
  assert.equal(flatStyle(compactHead.props.style).minHeight, 30);
  compactHead.props.onPress();
  const compactExpanded = rt.render("compact", { type: CompactToolRow, props: compactProps });
  assert.equal(findAll(compactExpanded, (n) => n.type === "AnimatedBodyParagraph").length, 1);
  assert.ok(
    findAll(compactExpanded, (n) => n.type === "View" && flatStyle(n.props.style).borderLeftWidth === 2).length >= 1,
    "CompactToolRow expanded body uses 2px left rail",
  );
  const compactScroll = findAll(compactExpanded, (n) => n.type === "ScrollView")[0];
  assert.equal(flatStyle(compactScroll.props.style).maxHeight, 340);

  // 3. StepsTimelineRow: respects timelineStyleSettings + expands with 2px left rail + AnimatedBodyParagraph.
  const stepsProps = {
    agentId: "ag-1",
    theme,
    layout: { compact: false },
    timestamp: new Date(1_700_000_000_000),
    item: {
      data: {
        callId: "steps-1",
        steps: [
          { title: "Step 1", status: "done" },
          { title: "Step 2", status: "in_progress" },
        ],
      },
    },
  };
  const stepsCollapsed = rt.render("steps", { type: StepsTimelineRow, props: stepsProps });
  assert.equal(flatStyle(stepsCollapsed.props.style).marginVertical, 4);
  const stepsHead = findAll(stepsCollapsed, (n) => n.type === "Pressable")[0];
  assert.equal(flatStyle(stepsHead.props.style).minHeight, 30);
  stepsHead.props.onPress();
  const stepsExpanded = rt.render("steps", { type: StepsTimelineRow, props: stepsProps });
  assert.equal(findAll(stepsExpanded, (n) => n.type === "AnimatedBodyParagraph").length, 1);
  assert.ok(
    findAll(stepsExpanded, (n) => n.type === "View" && flatStyle(n.props.style).borderLeftWidth === 2).length >= 1,
    "StepsTimelineRow expanded body uses 2px left rail",
  );

  // 4. FallbackNote: respects timelineStyleSettings + frameless warning rail + AnimatedBodyParagraph for decision.
  const fallbackProps = {
    theme,
    layout: { compact: false },
    item: {
      data: {
        event: "exhausted",
        from: "acc-1",
        reason: "quota",
        message: "Quota exhausted",
        decision: {
          pool: "primary",
          strategy: "score",
          chosenId: "acc-1",
          candidates: [{ accountId: "acc-1", label: "Work", score: 0.9, reason: "best" }],
        },
      },
    },
  };
  const fallbackCollapsed = rt.render("fallback", { type: FallbackNote, props: fallbackProps });
  assert.equal(flatStyle(fallbackCollapsed.props.style).marginVertical, 4);
  assert.equal(flatStyle(fallbackCollapsed.props.style).borderRadius, undefined, "FallbackNote has no rounded box");
  const fallbackHead = findAll(fallbackCollapsed, (n) => n.type === "Pressable")[0];
  fallbackHead.props.onPress();
  const fallbackExpanded = rt.render("fallback", { type: FallbackNote, props: fallbackProps });
  assert.equal(findAll(fallbackExpanded, (n) => n.type === "AnimatedBodyParagraph").length, 1);
  assert.ok(
    findAll(
      fallbackExpanded,
      (n) => n.type === "View" && flatStyle(n.props.style).borderLeftWidth === 2 && flatStyle(n.props.style).borderLeftColor === theme.colors.statusWarning,
    ).length >= 1,
    "FallbackNote uses 2px statusWarning left rail when exhausted",
  );

  // 5. useSubagents & SubagentCardRow: useAppActive gates 3s/15s polling, frameless 2px rail, and Markdown memo isolation.
  capturedQueries.length = 0;
  appActiveFlag = true;
  function SubagentsPollProbe() {
    useSubagents("ag-1", true);
    return null;
  }
  rt.render("poll-fg", { type: SubagentsPollProbe, props: {} });
  const fgInterval = capturedQueries.at(-1).refetchInterval;
  assert.equal(fgInterval({ state: { data: { subagents: [{ state: "running" }] } } }), 3000);
  assert.equal(fgInterval({ state: { data: { subagents: [{ state: "done" }] } } }), 15000);

  appActiveFlag = false;
  rt.render("poll-bg", { type: SubagentsPollProbe, props: {} });
  const bgInterval = capturedQueries.at(-1).refetchInterval;
  assert.equal(bgInterval({ state: { data: { subagents: [{ state: "running" }] } } }), false, "backgrounded useSubagents must pause 3s polling");
  assert.equal(bgInterval({ state: { data: { subagents: [{ state: "done" }] } } }), false, "backgrounded useSubagents must pause 15s polling");

  // SubagentCardRow expanded: foreground polls at 3000ms, background pauses to false; frameless 2px rail + AnimatedBodyParagraph.
  appActiveFlag = true;
  const subCardProps = {
    agentId: "ag-1",
    theme,
    layout: { compact: false },
    item: { data: { id: "sub-1", status: "running", role: "scout", origin: "swarm", task: "Check files" } },
  };
  const subCollapsed = rt.render("sub-card", { type: SubagentCardRow, props: subCardProps });
  assert.equal(flatStyle(subCollapsed.props.style).marginVertical, 4);
  assert.equal(flatStyle(subCollapsed.props.style).borderRadius, undefined, "SubagentCardRow is frameless (no outer box)");
  const subHead = findAll(subCollapsed, (n) => n.type === "Pressable")[0];
  capturedQueries.length = 0;
  markdownRenders = 0;
  subHead.props.onPress();
  const subExpandedFg = rt.render("sub-card", { type: SubagentCardRow, props: subCardProps });
  assert.equal(findAll(subExpandedFg, (n) => n.type === "AnimatedBodyParagraph").length, 1);
  assert.ok(
    findAll(subExpandedFg, (n) => n.type === "View" && flatStyle(n.props.style).borderLeftWidth === 2).length >= 1,
    "SubagentCardRow expanded body uses 2px left rail",
  );
  const fgDetailQuery = capturedQueries.find((q) => q.queryKey?.[1] === "subagent");
  assert.equal(fgDetailQuery.refetchInterval, 3000, "expanded running SubagentCardRow polls detail every 3s in foreground");
  assert.equal(markdownRenders, 1, "report Markdown rendered once");

  // Verify backgrounding pauses SubagentCardRow detail polling.
  appActiveFlag = false;
  capturedQueries.length = 0;
  rt.render("sub-card", { type: SubagentCardRow, props: subCardProps });
  const bgDetailQuery = capturedQueries.find((q) => q.queryKey?.[1] === "subagent");
  assert.equal(bgDetailQuery.refetchInterval, false, "backgrounded SubagentCardRow must pause 3s detail polling");

  // Verify SubagentCheckRow honors timelineStyleSettings.
  const checkTree = rt.render("sub-check", {
    type: SubagentCheckRow,
    props: {
      agentId: "ag-1",
      theme,
      layout: { compact: false },
      item: { data: { action: "swarm:status", title: "同步状态", states: [{ id: "sub-1", state: "running" }] } },
    },
  });
  assert.equal(flatStyle(checkTree.props.style).marginVertical, 4);
  assert.equal(flatStyle(checkTree.props.style).minHeight, 30);

  // Verify MemoizedReportMarkdown component itself is React.memo-wrapped inside subagents.tsx.
  const fs = require("node:fs");
  const subagentsSrc = fs.readFileSync(require.resolve("../client/antigravity/subagents.tsx"), "utf8");
  assert.match(subagentsSrc, /const MemoizedReportMarkdown = safeMemo\(/);
  assert.equal(
    (subagentsSrc.match(/<MemoizedReportMarkdown\b/g) ?? []).length >= 4,
    true,
    "all subagent report/artifact Markdown sites must use MemoizedReportMarkdown",
  );

  rt.unmountPrefix("compact");
  rt.unmountPrefix("steps");
  rt.unmountPrefix("fallback");
  rt.unmountPrefix("sub-card");
  rt.unmountPrefix("sub-check");
  store.resetTimelineStyleStoreForTests();
  for (const p of modulesToReset) delete require.cache[p];
});
