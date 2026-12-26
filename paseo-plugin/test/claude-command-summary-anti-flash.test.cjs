const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
require("./register-typescript.cjs");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(rounds = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) {
    chain = chain.then(() => new Promise((r) => setImmediate(r)));
  }
  return chain;
}

function mountToolCallHarness() {
  const stateStore = new Map();
  const effectDeps = new Map();
  const effectCleanups = new Map();
  let pendingEffects = [];
  let hookIndex = 0;
  let dirty = false;

  const sameDeps = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  };

  const reactStub = {
    useState(initial) {
      const idx = hookIndex++;
      if (!stateStore.has(idx)) {
        stateStore.set(idx, typeof initial === "function" ? initial() : initial);
      }
      const setState = (next) => {
        const prev = stateStore.get(idx);
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          stateStore.set(idx, value);
          dirty = true;
        }
      };
      return [stateStore.get(idx), setState];
    },
    useMemo(factory) {
      return factory();
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(effect, deps) {
      const idx = hookIndex++;
      const prev = effectDeps.get(idx);
      if (prev !== undefined && sameDeps(prev, deps)) return;
      effectDeps.set(idx, deps);
      pendingEffects.push({ idx, effect });
    },
    useLayoutEffect(effect, deps) {
      reactStub.useEffect(effect, deps);
    },
    useRef(initial) {
      const idx = hookIndex++;
      if (!stateStore.has(idx)) {
        stateStore.set(idx, { current: initial });
      }
      return stateStore.get(idx);
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    memo(comp) {
      return comp;
    },
  };

  const jsxRuntimeStub = {
    jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
    Fragment: "Fragment",
  };

  const rnStub = {
    Image: "Image",
    Pressable: "Pressable",
    ScrollView: "ScrollView",
    Text: "Text",
    View: "View",
    StyleSheet: { hairlineWidth: 1, create: (s) => s },
    useWindowDimensions: () => ({ width: 1024, height: 800 }),
    Platform: { OS: "ios", select: (o) => o.ios ?? o.default },
  };

  const pluginClientDir = path.resolve(__dirname, "../client");
  const stubs = {
    react: () => reactStub,
    "react/jsx-runtime": () => jsxRuntimeStub,
    "react-native": () => rnStub,
    "@getpaseo/plugin": () => ({
      defineSettings: (c) => c,
      defineRpc: (c) => c,
      defineSubscription: (c) => c,
    }),
    "@getpaseo/plugin/client": () => ({
      useSettings: () => ({ status: "ready", values: {} }),
      useAgent: () => undefined,
      useRpc: () => async () => ({}),
    }),
    "@getpaseo/plugin/client/react-native": () => ({
      Icon: "Icon",
      ScrollView: "ScrollView",
      copyText: async () => undefined,
    }),
    "@getpaseo/plugin/client/ui": () => ({
      ExternalLink: "ExternalLink",
    }),
    "./newest": () => ({
      hasRecentLiveActivity: () => false,
      shouldPulse: (status) => status === "running",
      useRowPulse: () => ({ active: false, phase: "idle" }),
    }),
    "./row-entrance": () => ({
      AnimatedBodyParagraph: ({ children }) => children,
      RowEntrance: ({ children }) => children,
      SCROLL_BOX_TEST_ID: "dsh-scroll-box",
      renderInkTrailText: (text) => text,
      shouldCollapseOnBodyPress: () => false,
      useInkStreamReveal: () => ({
        active: false,
        labelProgress: Number.POSITIVE_INFINITY,
        summaryProgress: Number.POSITIVE_INFINITY,
        showSeparator: true,
        showStat: true,
      }),
    }),
    "./text-shimmer": () => ({
      TextShimmer: ({ children }) => (typeof children === "function" ? children(null) : children),
    }),
    "./antigravity/background-tasks": () => ({
      notifyAntigravityToolActivity: () => undefined,
      useAntigravityBackgroundTaskForRow: () => null,
    }),
    "./antigravity/tool-summaries": () => ({
      useAntigravityCommandSummary: () => "",
    }),
    "./app-active": () => ({
      isAppActiveNow: () => true,
      useAppActive: () => true,
    }),
  };

  const modulesToEvict = [
    path.join(pluginClientDir, "tool-call.tsx"),
    path.join(pluginClientDir, "claude-tool-summaries.ts"),
    path.join(pluginClientDir, "command-summary-translate.ts"),
    path.join(pluginClientDir, "use-locale.ts"),
    path.join(pluginClientDir, "locale.ts"),
    path.join(pluginClientDir, "tool-call-data.ts"),
    path.join(pluginClientDir, "timeline-style-store.ts"),
    path.join(pluginClientDir, "mcp-label-translate.ts"),
  ];
  for (const modPath of modulesToEvict) {
    delete require.cache[modPath];
  }

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request]();
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let toolCallMod;
  let claudeSummariesMod;
  let cmdTranslateMod;
  let localeMod;
  let toolCallDataMod;
  try {
    localeMod = require("../client/locale.ts");
    toolCallDataMod = require("../client/tool-call-data.ts");
    claudeSummariesMod = require("../client/claude-tool-summaries.ts");
    cmdTranslateMod = require("../client/command-summary-translate.ts");
    toolCallMod = require("../client/tool-call.tsx");
  } finally {
    Module._load = origLoad;
  }

  const extractTexts = (node, out = []) => {
    if (node == null || typeof node === "boolean") return out;
    if (typeof node === "string" || typeof node === "number") {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const child of node) extractTexts(child, out);
      return out;
    }
    if (typeof node === "object") {
      if (typeof node.type === "function") {
        extractTexts(node.type(node.props ?? {}), out);
        return out;
      }
      if (node.props && "children" in node.props) {
        extractTexts(node.props.children, out);
      }
    }
    return out;
  };

  const findHeadAccessibilityLabel = (node) => {
    if (node == null || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findHeadAccessibilityLabel(child);
        if (found !== null) return found;
      }
      return null;
    }
    if (typeof node.type === "function") {
      return findHeadAccessibilityLabel(node.type(node.props ?? {}));
    }
    if (node.type === "Pressable" && typeof node.props?.accessibilityLabel === "string") {
      return node.props.accessibilityLabel;
    }
    if (node.props && "children" in node.props) {
      return findHeadAccessibilityLabel(node.props.children);
    }
    return null;
  };

  const renderOnce = (props) => {
    hookIndex = 0;
    pendingEffects = [];
    dirty = false;
    const tree = toolCallMod.InlineToolCall(props);
    const effects = pendingEffects;
    pendingEffects = [];
    for (const { idx, effect } of effects) {
      const prevCleanup = effectCleanups.get(idx);
      if (typeof prevCleanup === "function") prevCleanup();
      const cleanup = effect();
      effectCleanups.set(idx, typeof cleanup === "function" ? cleanup : undefined);
    }
    const texts = extractTexts(tree);
    return {
      tree,
      texts,
      headLabel: findHeadAccessibilityLabel(tree),
    };
  };

  const renderSettled = (props) => {
    let view = renderOnce(props);
    for (let i = 0; i < 6 && dirty; i += 1) {
      view = renderOnce(props);
    }
    return view;
  };

  const unmount = () => {
    for (const cleanup of effectCleanups.values()) {
      if (typeof cleanup === "function") cleanup();
    }
    effectCleanups.clear();
    stateStore.clear();
    effectDeps.clear();
    claudeSummariesMod.__resetClaudeToolSummariesForTests();
    cmdTranslateMod.__resetCommandSummaryTranslatorForTests();
    for (const modPath of modulesToEvict) {
      delete require.cache[modPath];
    }
  };

  const makeProps = ({
    callId = "toolu_01abc",
    command = "cd /app && docker exec svc python -c 'print(1)'",
    status = "completed",
    agentId = "agent-claude-1",
    name = "Bash",
  } = {}) => {
    const data = toolCallDataMod.toolCallData(
      {
        type: "tool_call",
        callId,
        name,
        status,
        error: null,
        detail: {
          type: "shell",
          command,
          output: status === "completed" ? "ok\n" : "",
          exitCode: status === "completed" ? 0 : undefined,
        },
      },
      status === "running" ? "streaming" : "complete",
    );
    return {
      agentId,
      timestamp: new Date("2026-12-26T08:00:00Z"),
      theme: {
        colors: {
          foreground: "#ffffff",
          foregroundMuted: "#999999",
          surface0: "#000000",
          surface1: "#111111",
          border: "#333333",
          statusDanger: "#ff4444",
          statusSuccess: "#44cc44",
          accent: "#4488ff",
        },
      },
      layout: { compact: true },
      item: { data },
    };
  };

  return {
    localeMod,
    claudeSummariesMod,
    cmdTranslateMod,
    renderOnce,
    renderSettled,
    isDirty: () => dirty,
    makeProps,
    unmount,
  };
}

test("Scenario A: Layer 1 Chinese rule summary shields against English Claude description (no 中文->英文->中文 flicker)", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const claudeRpc = createDeferred();
  const layer2Rpc = createDeferred();
  const layer2Calls = [];

  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator((req) => {
    layer2Calls.push(req);
    return layer2Rpc.promise;
  });

  const props = h.makeProps({
    callId: "toolu_rg_1",
    command: "rg inline-thinking paseo-plugin/client",
    status: "completed",
  });

  // Frame 0: Layer 1 rule immediately shows Chinese; no English command flashed.
  const f0 = h.renderSettled(props);
  assert.ok(f0.texts.some((s) => s.includes("搜索")), `expected Chinese Layer 1 summary, got ${JSON.stringify(f0.texts)}`);
  assert.equal(f0.texts.some((s) => s.includes("rg inline-thinking")), false);
  assert.equal(layer2Calls.length, 0);

  // Claude RPC returns an English description: must NOT replace Chinese rule summary with English!
  claudeRpc.resolve({ byCallId: { toolu_rg_1: "Search inline-thinking references" } });
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.equal(
    f1.texts.some((s) => s.includes("Search inline-thinking")),
    false,
    `must never flash untranslated English description, got ${JSON.stringify(f1.texts)}`,
  );
  assert.ok(f1.texts.some((s) => s.includes("搜索")), "must retain Layer 1 Chinese while Layer 2 translates");
  assert.equal(layer2Calls.length, 1);
  assert.equal(layer2Calls[0].mode, "description");
  assert.equal(layer2Calls[0].text, "Search inline-thinking references");

  // Layer 2 resolves with Chinese: seamlessly upgrades Chinese -> richer Chinese.
  layer2Rpc.resolve("搜索 inline-thinking 引用");
  await flushMicrotasks();
  const f2 = h.renderSettled(props);
  assert.ok(f2.texts.includes("搜索 inline-thinking 引用"), `expected translated summary, got ${JSON.stringify(f2.texts)}`);
});

test("Scenario B: Compound Claude command holds blank while claude.tool_summaries loads Chinese description and skips Layer 2", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const claudeRpc = createDeferred();
  const layer2Calls = [];

  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator(async (req) => {
    layer2Calls.push(req);
    return "不应触发的译文";
  });

  const props = h.makeProps({
    callId: "toolu_compound_zh",
    command: "cd /app && docker exec app-svc python -c 'print(1)'",
    status: "completed",
  });

  // Frame 0: holds summary empty (shows only main label `运行命令`), zero English flash, zero Layer 2 race.
  const f0 = h.renderSettled(props);
  assert.equal(f0.texts.some((s) => s.includes("docker exec")), false, `must hold blank instead of flashing raw command: ${JSON.stringify(f0.texts)}`);
  assert.ok(f0.texts.some((s) => s.includes("运行命令") || s.includes("执行")));
  assert.equal(layer2Calls.length, 0, "must wait for initial claude.tool_summaries before firing Layer 2");

  // Claude RPC returns native Chinese description.
  claudeRpc.resolve({ byCallId: { toolu_compound_zh: "运行容器内诊断脚本" } });
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.ok(f1.texts.includes("运行容器内诊断脚本"), `expected Claude Chinese description, got ${JSON.stringify(f1.texts)}`);
  assert.equal(layer2Calls.length, 0, "native Chinese description must not trigger Layer 2");
});

test("Scenario C: Compound Claude command with English description holds blank until Layer 2 Chinese arrives (zero English flash)", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const claudeRpc = createDeferred();
  const layer2Rpc = createDeferred();
  const layer2Calls = [];

  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator((req) => {
    layer2Calls.push(req);
    return layer2Rpc.promise;
  });

  const props = h.makeProps({
    callId: "toolu_compound_en",
    command: "cd /app && docker exec app-svc python -c 'print(2)'",
    status: "completed",
  });

  const f0 = h.renderSettled(props);
  assert.equal(f0.texts.some((s) => s.includes("docker exec")), false);
  assert.equal(layer2Calls.length, 0);

  // Claude RPC returns English description -> still holds blank while Layer 2 translates it.
  claudeRpc.resolve({ byCallId: { toolu_compound_en: "Inspect container python runtime" } });
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.equal(
    f1.texts.some((s) => s.includes("Inspect container") || s.includes("docker exec")),
    false,
    `must keep holding blank instead of flashing English description: ${JSON.stringify(f1.texts)}`,
  );
  assert.equal(layer2Calls.length, 1);
  assert.equal(layer2Calls[0].mode, "description");

  // Layer 2 returns Chinese.
  layer2Rpc.resolve("检查容器 Python 运行环境");
  await flushMicrotasks();
  const f2 = h.renderSettled(props);
  assert.ok(f2.texts.includes("检查容器 Python 运行环境"));
});

test("Scenario D: Compound Claude command with omitted description transitions smoothly to Layer 2 raw-command summary without English flash", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const claudeRpc = createDeferred();
  const layer2Rpc = createDeferred();
  const layer2Calls = [];

  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator((req) => {
    layer2Calls.push(req);
    return layer2Rpc.promise;
  });

  const props = h.makeProps({
    callId: "toolu_no_desc",
    command: "cd /app && docker exec app-svc env | sort",
    status: "completed",
  });

  const f0 = h.renderSettled(props);
  assert.equal(f0.texts.some((s) => s.includes("docker exec")), false);
  assert.equal(layer2Calls.length, 0);

  // Claude RPC settles with no entry for this callId -> Layer 2 mode:"command" fires, still holding blank.
  claudeRpc.resolve({ byCallId: {} });
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.equal(f1.texts.some((s) => s.includes("docker exec")), false, "must stay held while Layer 2 summarizes command");
  assert.equal(layer2Calls.length, 1);
  assert.equal(layer2Calls[0].mode, "command");

  layer2Rpc.resolve("查看容器环境变量");
  await flushMicrotasks();
  const f2 = h.renderSettled(props);
  assert.ok(f2.texts.includes("查看容器环境变量"));
});

test("Scenario E: Failed Layer 2 on English description immediately wakes and falls back to raw command (not English description)", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const claudeRpc = createDeferred();
  const layer2Rpc = createDeferred();

  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator(() => layer2Rpc.promise);

  const props = h.makeProps({
    callId: "toolu_fail_fallback",
    command: "cd /app && docker exec svc check-health",
    status: "completed",
  });

  h.renderSettled(props);
  claudeRpc.resolve({ byCallId: { toolu_fail_fallback: "Verify service health endpoint" } });
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.equal(f1.texts.some((s) => s.includes("Verify service") || s.includes("docker exec")), false);

  // Layer 2 fails -> immediately exits hold and shows raw command, NOT English prose description.
  layer2Rpc.reject(new Error("upstream 502"));
  await flushMicrotasks();
  const f2 = h.renderSettled(props);
  assert.equal(
    f2.texts.some((s) => s.includes("Verify service health endpoint")),
    false,
    "must fall back to raw command rather than English description",
  );
  assert.ok(
    f2.texts.some((s) => s.includes("docker exec svc check-health")),
    `expected raw command fallback, got ${JSON.stringify(f2.texts)}`,
  );
});

test("Scenario F: Web/Desktop localStorage persistence hydrates Claude description synchronously on Frame 0", async (t) => {
  const store = new Map();
  const origLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
  };
  t.after(() => {
    if (origLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = origLocalStorage;
  });

  // Pre-seed localStorage as if a previous session persisted this callId.
  store.set(
    "dsh-paseo:claude-cmd-desc:v1",
    JSON.stringify([["toolu_persisted_1", "检查持久化缓存命中"]]),
  );

  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  let rpcCalls = 0;
  h.claudeSummariesMod.registerClaudeToolSummariesReader(async () => {
    rpcCalls += 1;
    return { byCallId: {} };
  });
  h.cmdTranslateMod.registerCommandSummaryTranslator(async () => "不应该调用");

  const props = h.makeProps({
    callId: "toolu_persisted_1",
    command: "cd /app && docker exec svc status",
    status: "completed",
  });

  const f0 = h.renderSettled(props);
  assert.ok(f0.texts.includes("检查持久化缓存命中"), `expected 0ms hydrated summary, got ${JSON.stringify(f0.texts)}`);
  assert.equal(rpcCalls, 0, "persisted callId hit must not trigger unnecessary RPC");
});

test("Scenario G: English locale and unregistered reader/translator never hold or hide command summaries", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  // Unregistered reader & translator (offline mode): raw command shows immediately on Frame 0.
  const props = h.makeProps({
    callId: "toolu_offline_1",
    command: "cd /app && docker exec svc env",
    status: "completed",
  });
  const fOffline = h.renderSettled(props);
  assert.ok(
    fOffline.texts.some((s) => s.includes("docker exec svc env")),
    `offline mode without reader/translator must show raw command immediately, got ${JSON.stringify(fOffline.texts)}`,
  );

  // English locale with registered reader/translator: never holds empty.
  h.localeMod.setLocale("en");
  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => createDeferred().promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator(() => createDeferred().promise);
  const fEn = h.renderSettled(props);
  assert.ok(
    fEn.texts.some((s) => s.includes("docker exec svc env")),
    `English locale must never hold raw command, got ${JSON.stringify(fEn.texts)}`,
  );
});

test("Scenario H: Stalled Layer 2 falls back to raw command after 2.2s hold timeout and upgrades when late Chinese arrives", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    const entry = { fn, ms, args, cleared: false };
    scheduled.push(entry);
    return entry;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const claudeRpc = createDeferred();
  const layer2Rpc = createDeferred();
  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => claudeRpc.promise);
  h.cmdTranslateMod.registerCommandSummaryTranslator(() => layer2Rpc.promise);

  const props = h.makeProps({
    callId: "toolu_timeout_1",
    command: "cd /app && docker exec svc slow-check",
    status: "completed",
  });

  h.renderSettled(props);
  claudeRpc.resolve({ byCallId: { toolu_timeout_1: "Run slow container diagnostics" } });
  await flushMicrotasks();

  const fHeld = h.renderSettled(props);
  assert.equal(fHeld.texts.some((s) => s.includes("Run slow") || s.includes("docker exec")), false);

  // Fire the 2200ms hold timer
  const holdTimer = scheduled.find((entry) => !entry.cleared && entry.ms === 2_200);
  assert.ok(holdTimer, "expected a 2200ms hold fallback timer");
  holdTimer.fn(...holdTimer.args);

  const fTimeout = h.renderSettled(props);
  assert.equal(
    fTimeout.texts.some((s) => s.includes("Run slow container diagnostics")),
    false,
    "timeout fallback must NOT show English description",
  );
  assert.ok(
    fTimeout.texts.some((s) => s.includes("docker exec svc slow-check")),
    `timeout fallback must show raw command, got ${JSON.stringify(fTimeout.texts)}`,
  );

  // Late Chinese translation still upgrades cleanly.
  layer2Rpc.resolve("运行容器慢速诊断");
  await flushMicrotasks();
  const fLate = h.renderSettled(props);
  assert.ok(fLate.texts.includes("运行容器慢速诊断"));
});

test("Scenario I: Subsequent Claude refetches (settled retry / poll) never re-blank Layer 2 Chinese summary or wake settled rows on unchanged data", async (t) => {
  const h = mountToolCallHarness();
  t.after(() => h.unmount());
  h.localeMod.setLocale("zh-CN");

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    const entry = { fn, ms, args, cleared: false };
    scheduled.push(entry);
    return entry;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const reads = [];
  h.claudeSummariesMod.registerClaudeToolSummariesReader(() => {
    const d = createDeferred();
    reads.push(d);
    return d.promise;
  });
  h.cmdTranslateMod.registerCommandSummaryTranslator(async () => "查看容器环境变量");

  const props = h.makeProps({
    callId: "toolu_refetch_stable",
    command: "cd /app && docker exec app-svc env | sort",
    status: "completed",
  });

  // Frame 0: initial claude.tool_summaries read in flight -> held blank.
  const f0 = h.renderSettled(props);
  assert.equal(f0.texts.some((s) => s.includes("docker exec")), false);
  assert.equal(reads.length, 1);

  // First read resolves empty -> next render starts Layer 2 translation.
  reads[0].resolve({ byCallId: {} });
  await flushMicrotasks();
  h.renderSettled(props);
  await flushMicrotasks();
  const f1 = h.renderSettled(props);
  assert.ok(f1.texts.includes("查看容器环境变量"), `expected Layer 2 Chinese, got ${JSON.stringify(f1.texts)}`);

  // Fire the 1500ms settled retry -> second Claude read is now in flight!
  const retryTimer = scheduled.find((entry) => !entry.cleared && entry.ms === 1_500);
  assert.ok(retryTimer, "expected 1500ms settled retry timer");
  retryTimer.fn(...retryTimer.args);
  assert.equal(reads.length, 2, "settled retry should start a second read");

  // Re-render while second read is STILL in flight: Chinese summary MUST stay visible (never blanked!).
  const fDuringRefetch = h.renderSettled(props);
  assert.ok(
    fDuringRefetch.texts.includes("查看容器环境变量"),
    `in-flight refetch must not blank Layer 2 Chinese summary: ${JSON.stringify(fDuringRefetch.texts)}`,
  );

  // Unchanged second read resolves empty -> must NOT mark component dirty (zero wasted re-renders).
  assert.equal(h.isDirty(), false);
  reads[1].resolve({ byCallId: {} });
  await flushMicrotasks();
  assert.equal(h.isDirty(), false, "unchanged poll must not trigger setState on settled row");
  const fAfterUnchanged = h.renderSettled(props);
  assert.ok(fAfterUnchanged.texts.includes("查看容器环境变量"));
});
