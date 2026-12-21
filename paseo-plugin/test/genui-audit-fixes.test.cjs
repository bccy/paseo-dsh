"use strict";

require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

const {
  GENUI_OFF_MARKER,
  GENUI_SKIP_METADATA_KEY,
  contributeGenUiServer,
} = require("../server/genui/index.ts");
const { GENUI_MARKER } = require("../shared/genui/instructions.ts");
const { REPAIR_MARKER } = require("../shared/genui/fallback.ts");
const { isRenderUiToolName } = require("../client/tool-call-data.ts");
const { collectLoads, compile, dataKey, evaluate, initialState } = require("../shared/genui/core/index.ts");

function createFakeServer(initialSettings) {
  const hooks = [];
  const handlers = new Map();
  let currentSettings = {
    autoInstructions: true,
    autoRepair: true,
    webLookups: true,
    extraFolders: "",
    sidebarItem: true,
    ...initialSettings,
  };
  const listeners = new Set();

  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", revision: "1", values: currentSettings }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    addHook(name, handler) {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const idx = hooks.indexOf(entry);
        if (idx >= 0) hooks.splice(idx, 1);
      };
    },
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
  };

  return {
    server,
    hooks,
    handlers,
    setSettings(next) {
      currentSettings = { ...currentSettings, ...next };
      for (const listener of listeners) {
        listener({ status: "ready", revision: "2", values: currentSettings });
      }
    },
  };
}

function createMiniReactRuntime() {
  const fibers = new Map();
  let currentId = null;
  let hookIdx = 0;
  let pendingEffects = [];
  let dirty = false;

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
    createContext(defaultValue) {
      return { _currentValue: defaultValue, Provider: ({ children }) => children };
    },
    useContext(ctx) {
      return ctx._currentValue;
    },
    createElement(type, props, ...children) {
      const merged = props ? { ...props } : {};
      if (children.length === 1) merged.children = children[0];
      else if (children.length > 1) merged.children = children;
      return { type, props: merged };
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
  };

  function expand(node, pathKey) {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => expand(child, `${pathKey}[${idx}]`));
    }
    const { type, props } = node;
    if (typeof type === "function") {
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = `${pathKey}/${type.name || "Fn"}`;
      hookIdx = 0;
      let out;
      try {
        out = type(props ?? {});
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

  function unmount(rootKey) {
    for (const [id, f] of [...fibers.entries()]) {
      if (id === rootKey || id.startsWith(`${rootKey}/`) || id.startsWith(`${rootKey}[`)) {
        for (const cleanup of f.cleanups) {
          if (typeof cleanup === "function") cleanup();
        }
        fibers.delete(id);
      }
    }
  }

  return { react, render, unmount };
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props && "children" in node.props) return textOf(node.props.children);
  return "";
}

function hasNodeType(node, typeName) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => hasNodeType(child, typeName));
  if (node.type === typeName) return true;
  if (node.props && "children" in node.props) return hasNodeType(node.props.children, typeName);
  return false;
}

test("P1-1: handleTurnAfter enforces turnId isolation, wholeTurns refetch, dedup, opt-out, and pre-send recheck", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-genui-turn-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, "data.json"), JSON.stringify({ ok: true }));

  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  t.after(() => handle.dispose());

  const refetchCalls = [];
  const sent = [];
  let tailEntries = [];
  let liveSnapshot = { cwd: workDir, status: "idle", activeTurn: null, metadata: {} };
  let onRefetch = null;

  const paseo = {
    agents: {
      ref(id) {
        return {
          current: () => liveSnapshot,
          refresh: async () => ({ agent: liveSnapshot }),
          send: async (text, opts) => {
            sent.push({ id, text, opts });
          },
          timeline: {
            refetch: async (opts) => {
              refetchCalls.push(opts);
              if (typeof onRefetch === "function") await onRefetch(opts);
              return { entries: tailEntries };
            },
          },
        };
      },
    },
  };

  // 1. Missing/null turnId is ignored without refetching.
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: null, outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(refetchCalls.length, 0);

  // 2. Agent opted out via metadata skips auto-repair completely.
  await handle.handleTurnAfter(
    {
      agent: { id: "ag-1", parentAgentId: null, metadata: { [GENUI_SKIP_METADATA_KEY]: true } },
      turnId: "t-optout",
      outcome: { kind: "completed" },
    },
    { paseo },
  );
  assert.equal(refetchCalls.length, 0);

  // 3. Stale turnId does not repair a newer turn returned by tail refetch.
  tailEntries = [
    { turnId: "t-2", item: { type: "user_message", text: "New prompt" } },
    { turnId: "t-2", item: { type: "assistant_message", text: '```ui\nCard("Bad", [Nope()])\n```' } },
  ];
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-1", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 0);
  assert.deepEqual(refetchCalls[0], { direction: "tail", limit: 1, wholeTurns: true });

  // 4. Repair turn with >40 intermediate items still starts with REPAIR_MARKER in wholeTurns and does not loop.
  tailEntries = [
    { turnId: "t-repair", item: { type: "user_message", text: `${REPAIR_MARKER} fix` } },
    ...Array.from({ length: 45 }, (_, idx) => ({
      turnId: "t-repair",
      item: { type: "tool_call", text: `step ${idx}` },
    })),
    { turnId: "t-repair", item: { type: "assistant_message", text: '```ui\nCard("Still bad", [Nope()])\n```' } },
  ];
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-repair", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 0);

  // 5. Concurrent duplicate turn.after for the same (agentId, turnId) sends only once.
  tailEntries = [
    { turnId: "t-dup", item: { type: "user_message", text: "Draw it" } },
    { turnId: "t-dup", item: { type: "assistant_message", text: '```ui\nCard("Broken", [UnknownThing()])\n```' } },
  ];
  let releaseFirst = null;
  let firstStarted = false;
  onRefetch = async () => {
    if (!firstStarted) {
      firstStarted = true;
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
    }
  };
  const p1 = handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-dup", outcome: { kind: "completed" } },
    { paseo },
  );
  const p2 = handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-dup", outcome: { kind: "completed" } },
    { paseo },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirst?.();
  await Promise.all([p1, p2]);
  assert.equal(sent.length, 1);

  // Repeat after completion must also be deduplicated.
  onRefetch = null;
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-dup", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1);

  // 6. If a newer turn starts while repair check is in flight, pre-send recheck aborts delivery.
  let callIndex = 0;
  tailEntries = [
    { turnId: "t-race", item: { type: "user_message", text: "Draw chart" } },
    { turnId: "t-race", item: { type: "assistant_message", text: '```ui\nCard("Broken", [UnknownThing()])\n```' } },
  ];
  onRefetch = async () => {
    callIndex += 1;
    if (callIndex === 2) {
      tailEntries = [
        { turnId: "t-newer", item: { type: "user_message", text: "User interrupted" } },
      ];
    }
  };
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-race", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1, "must abort repair when a newer turn arrived before send");
  assert.deepEqual(sent[0].opts, { activeTurnBehavior: "queue" });

  // 7. Timeline entries lacking turnId altogether must be skipped (never fall back to whole page).
  onRefetch = null;
  tailEntries = [
    { item: { type: "user_message", text: "Old turn" } },
    { item: { type: "assistant_message", text: '```ui\nCard("Broken", [UnknownThing()])\n```' } },
  ];
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-missing-ids", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1);

  // 8. Untagged REPAIR_MARKER user_message + tagged assistant reply still halts repair loops.
  tailEntries = [
    { item: { type: "user_message", text: `${REPAIR_MARKER} fix it` } },
    { turnId: "t-untagged-repair", item: { type: "assistant_message", text: '```ui\nCard("Still bad", [UnknownThing()])\n```' } },
  ];
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-untagged-repair", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1);

  // 9. Second refetch updates agent.current() to running (while timeline still shows old turn): must abort.
  let refetchStep = 0;
  liveSnapshot = { cwd: workDir, status: "idle", activeTurn: null, metadata: {} };
  tailEntries = [
    { turnId: "t-refetch-race", item: { type: "user_message", text: "Render" } },
    { turnId: "t-refetch-race", item: { type: "assistant_message", text: '```ui\nCard("Bad", [UnknownThing()])\n```' } },
  ];
  onRefetch = async () => {
    refetchStep += 1;
    if (refetchStep === 2) {
      liveSnapshot = { cwd: workDir, status: "running", activeTurn: { id: "t-user-next" }, metadata: {} };
    }
  };
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-refetch-race", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1, "must re-check agent.current() AFTER second refetch");

  // 10. handleTurnBefore advancing epoch during check aborts repair even if snapshot still looks idle.
  liveSnapshot = { cwd: workDir, status: "idle", activeTurn: null, metadata: {} };
  tailEntries = [
    { turnId: "t-epoch-race", item: { type: "user_message", text: "Render" } },
    { turnId: "t-epoch-race", item: { type: "assistant_message", text: '```ui\nCard("Bad", [UnknownThing()])\n```' } },
  ];
  let epochTriggered = false;
  onRefetch = async () => {
    if (!epochTriggered) {
      epochTriggered = true;
      handle.handleTurnBefore({ agent: { id: "ag-1" }, turnId: "t-epoch-next" }, { paseo });
    }
  };
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null, metadata: {} }, turnId: "t-epoch-race", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1, "handleTurnBefore must invalidate in-flight repair check");
});

test("P2-2: applyAgentCreate tags opt-out metadata, injects non-DSH/non-AGY providers, and applySessionOpen respects skip", async (t) => {
  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  t.after(() => handle.dispose());

  // 1. Paseo Bots persona on Antigravity tags skip metadata without modifying prompt.
  const botReq = {
    workspaceId: "ws-1",
    config: {
      provider: "antigravity",
      cwd: "/tmp",
      systemPrompt: "You are 小管家, a personal bot running inside Paseo.\nBe helpful.",
    },
    metadata: {},
  };
  const botRes = await handle.applyAgentCreate(botReq);
  assert.equal(botRes?.metadata?.[GENUI_SKIP_METADATA_KEY], true);
  assert.equal(botRes?.config.systemPrompt, botReq.config.systemPrompt);

  // 2. applySessionOpen honors persisted skip metadata even when systemPrompt is omitted.
  const opened = await handle.applySessionOpen({
    agentId: "ag-bot",
    workspaceId: "ws-1",
    provider: "antigravity",
    cwd: "/tmp",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: { [GENUI_SKIP_METADATA_KEY]: true },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [],
    tools: [],
    env: {},
    mcpServers: {},
  });
  assert.deepEqual(opened.appendSystemPrompt, []);
  assert.deepEqual(opened.tools, []);

  // 3. Codex receives GenUI instructions at create time; DSH & Antigravity stay untouched here.
  const codexReq = {
    workspaceId: "ws-1",
    config: { provider: "codex", cwd: "/tmp", systemPrompt: "Base Codex prompt." },
    metadata: {},
  };
  const codexRes = await handle.applyAgentCreate(codexReq);
  assert.ok(codexRes?.config.systemPrompt?.includes(GENUI_MARKER));
  assert.ok(codexRes?.config.systemPrompt?.startsWith("Base Codex prompt.\n\n"));

  // Explicit opt-out marker on Codex skips injection and sets skip metadata.
  const optOutCodex = await handle.applyAgentCreate({
    workspaceId: "ws-1",
    config: { provider: "codex", cwd: "/tmp", systemPrompt: `${GENUI_OFF_MARKER}\nPlain only.` },
    metadata: {},
  });
  assert.equal(optOutCodex?.metadata?.[GENUI_SKIP_METADATA_KEY], true);
  assert.equal(optOutCodex?.config.systemPrompt?.includes(GENUI_MARKER), false);

  // DSH and Antigravity are not double-injected in applyAgentCreate.
  assert.equal(
    await handle.applyAgentCreate({
      workspaceId: "ws-1",
      config: { provider: "deepseek-harness-native", cwd: "/tmp", systemPrompt: "DSH base" },
      metadata: {},
    }),
    undefined,
  );
  assert.equal(
    await handle.applyAgentCreate({
      workspaceId: "ws-1",
      config: { provider: "antigravity", cwd: "/tmp", systemPrompt: "AGY base" },
      metadata: {},
    }),
    undefined,
  );

  // 4. genui.instructions RPC reflects live webLookups, extraFolders, and promptProfile settings.
  fake.setSettings({ webLookups: false, extraFolders: "/data/reports" });
  const rpcInstr = await fake.handlers.get("genui.instructions")({}, { paseo: {} });
  assert.ok(rpcInstr.instructions.includes(GENUI_MARKER));
  assert.ok(rpcInstr.instructions.includes("/data/reports"));
  assert.equal(rpcInstr.instructions.includes("Map(places, route?)"), false); // compact default omits Media
  assert.equal(rpcInstr.instructions.includes("ImageSearch(query"), false);

  fake.setSettings({ promptProfile: "full", webLookups: false, extraFolders: "/data/reports" });
  const rpcFullInstr = await fake.handlers.get("genui.instructions")({}, { paseo: {} });
  assert.ok(rpcFullInstr.instructions.includes("/data/reports"));
  assert.equal(rpcFullInstr.instructions.includes("Map(places, route?)"), true);
  assert.equal(rpcFullInstr.instructions.includes("ImageSearch(query"), true);
});

test("P1-2: loaders cache isolates by blockKey, enforces 16 MiB LRU budget, and ignores stale async responses", async () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const loadersPath = require.resolve("../client/genui/loaders.ts");
  delete require.cache[loadersPath];

  const pendingCalls = [];
  let rpcImpl = async ({ path: filePath }) => ({ ok: true, value: `default:${filePath}` });
  const stableRpc = (input) => rpcImpl(input);

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return rt.react;
    if (id === "@getpaseo/plugin/client") {
      return {
        useRpc: () => stableRpc,
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let loadersMod;
  try {
    loadersMod = require(loadersPath);
  } finally {
    Module._load = originalLoad;
  }

  loadersMod.clearLoadedCacheForTests();
  const prog = compile('Card("Data", [Logs(Load("report.txt"))])').program;
  assert.ok(prog);
  const reqKey = dataKey(collectLoads(prog)[0]);

  let observed = null;
  function Probe({ scope, program, blockKey }) {
    observed = loadersMod.useLoadedData(scope, program, blockKey);
    return null;
  }

  // Block 1 loads v1 of report.txt
  let callCount = 0;
  rpcImpl = async () => {
    callCount += 1;
    return { ok: true, value: callCount === 1 ? "v1-content" : "v2-content" };
  };
  rt.render("b1", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-1" } });
  await new Promise((r) => setTimeout(r, 10));
  rt.render("b1", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-1" } });
  assert.equal(callCount, 1);
  assert.equal(observed.get(reqKey)?.value, "v1-content");

  // Re-mounting another block with the SAME blockKey hits cache without re-fetching.
  rt.render("b1-copy", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-1" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(callCount, 1);
  assert.equal(observed.get(reqKey)?.value, "v1-content");

  // Block 2 (later message) reads the same overwritten path and gets fresh v2-content!
  rt.render("b2", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-2" } });
  await new Promise((r) => setTimeout(r, 10));
  rt.render("b2", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-2" } });
  assert.equal(callCount, 2);
  assert.equal(observed.get(reqKey)?.value, "v2-content");

  // Out-of-order response from old blockKey must not overwrite new blockKey state.
  rpcImpl = () =>
    new Promise((resolve) => {
      pendingCalls.push(resolve);
    });
  rt.render("switch", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-old" } });
  rt.render("switch", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-new" } });
  assert.equal(pendingCalls.length, 2);
  // Resolve new first, then stale old response arrives later.
  pendingCalls[1]({ ok: true, value: "fresh-new" });
  await new Promise((r) => setTimeout(r, 10));
  pendingCalls[0]({ ok: true, value: "stale-old" });
  await new Promise((r) => setTimeout(r, 10));
  rt.render("switch", { type: Probe, props: { scope: { agentId: "ag-1" }, program: prog, blockKey: "block-new" } });
  assert.equal(observed.get(reqKey)?.value, "fresh-new");

  // Byte budget (16 MiB): three 6 MiB strings evict oldest so total stays <= 16 MiB, and >16 MiB item is skipped.
  loadersMod.clearLoadedCacheForTests();
  const sixMiBChars = "x".repeat(3 * 1024 * 1024); // 6 MiB in UTF-16 bytes
  rpcImpl = async () => ({ ok: true, value: sixMiBChars });
  for (let i = 1; i <= 3; i += 1) {
    rt.render(`mem-${i}`, { type: Probe, props: { scope: { agentId: "ag-mem" }, program: prog, blockKey: `blk-${i}` } });
    await new Promise((r) => setTimeout(r, 5));
  }
  const stats = loadersMod.getLoadedCacheStatsForTests();
  assert.ok(stats.bytes <= loadersMod.MAX_LOADED_BYTES, `expected <= 16MiB, got ${stats.bytes}`);
  assert.equal(stats.count, 2, "oldest 6 MiB entry must be evicted when 3rd 6 MiB entry is cached");

  const oversized = "z".repeat(9 * 1024 * 1024); // 18 MiB > 16 MiB budget
  rpcImpl = async () => ({ ok: true, value: oversized });
  rt.render("mem-big", { type: Probe, props: { scope: { agentId: "ag-mem" }, program: prog, blockKey: "blk-huge" } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(loadersMod.getLoadedCacheStatsForTests().count, 2, "oversized single entry must not evict cache");

  // Same-key out-of-order cancellation (streaming 1 Load -> 2 Loads on same blockKey) must NEVER poison cache.
  loadersMod.clearLoadedCacheForTests();
  const progOne = compile('Card("S", [Logs(Load("a.txt"))])').program;
  const progTwo = compile('Card("S", [Logs(Load("a.txt")), Logs(Load("b.txt"))])').program;
  const keyA = dataKey(collectLoads(progOne)[0]);
  const deferredByPath = new Map();
  let aCalls = 0;
  rpcImpl = ({ path: p }) => {
    if (p === "a.txt") aCalls += 1;
    return new Promise((resolve) => {
      const list = deferredByPath.get(p) ?? [];
      list.push(resolve);
      deferredByPath.set(p, list);
    });
  };
  rt.render("stream-same-key", { type: Probe, props: { scope: { agentId: "ag-s" }, program: progOne, blockKey: "blk-s" } });
  assert.equal(aCalls, 1);
  // Effect cleans up (canceling first in-flight A) and re-runs with A + B.
  rt.render("stream-same-key", { type: Probe, props: { scope: { agentId: "ag-s" }, program: progTwo, blockKey: "blk-s" } });
  assert.equal(aCalls, 2);
  // Second A resolves first with v2, then stale cancelled first A resolves later with v1.
  deferredByPath.get("a.txt")[1]({ ok: true, value: "v2-fresh" });
  deferredByPath.get("b.txt")[0]({ ok: true, value: "b-data" });
  await new Promise((r) => setTimeout(r, 10));
  deferredByPath.get("a.txt")[0]({ ok: true, value: "v1-stale" });
  await new Promise((r) => setTimeout(r, 10));
  rt.render("stream-same-key", { type: Probe, props: { scope: { agentId: "ag-s" }, program: progTwo, blockKey: "blk-s" } });
  assert.equal(observed.get(keyA)?.value, "v2-fresh");
  // Remounting a fresh component with the same blockKey must read v2-fresh from shared cache (NOT v1-stale!).
  rt.render("stream-remount", { type: Probe, props: { scope: { agentId: "ag-s" }, program: progOne, blockKey: "blk-s" } });
  assert.equal(observed.get(keyA)?.value, "v2-fresh");

  // Concurrent subscribers for the same cache key share ONE in-flight RPC.
  loadersMod.clearLoadedCacheForTests();
  let sharedCalls = 0;
  let releaseShared = null;
  rpcImpl = () => {
    sharedCalls += 1;
    return new Promise((resolve) => {
      releaseShared = () => resolve({ ok: true, value: "shared-ok" });
    });
  };
  rt.render("shared-1", { type: Probe, props: { scope: { agentId: "ag-sh" }, program: progOne, blockKey: "blk-sh" } });
  rt.render("shared-2", { type: Probe, props: { scope: { agentId: "ag-sh" }, program: progOne, blockKey: "blk-sh" } });
  assert.equal(sharedCalls, 1, "concurrent same-key subscribers must share a single in-flight RPC");
  releaseShared?.();
  await new Promise((r) => setTimeout(r, 10));

  loadersMod.clearLoadedCacheForTests();
  delete require.cache[loadersPath];
});

test("P2-4: reply-queue shared lock prevents double send and snapshot removal preserves concurrent mutations", async () => {
  const originalLoad = Module._load;
  const replyQueuePath = require.resolve("../client/genui/reply-queue.ts");
  delete require.cache[replyQueuePath];
  const memStorage = new Map();
  Module._load = function load(id, parent, isMain) {
    if (id === "./web") {
      return {
        readStorage: (k) => memStorage.get(k) ?? null,
        writeStorage: (k, v) => memStorage.set(k, v),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };
  let clearQueue;
  let isQueueSending;
  let queueOf;
  let removeQueuedSnapshot;
  let resetReplyQueuesForTests;
  let runExclusiveQueueSend;
  let setQueued;
  try {
    ({
      clearQueue,
      isQueueSending,
      queueOf,
      removeQueuedSnapshot,
      resetReplyQueuesForTests,
      runExclusiveQueueSend,
      setQueued,
    } = require(replyQueuePath));
  } finally {
    Module._load = originalLoad;
  }

  resetReplyQueuesForTests();
  setQueued("ag-q", "k1", "First");
  setQueued("ag-q", "k2", "Second");

  let releaseSend = null;
  let sendCount = 0;

  const firstRun = runExclusiveQueueSend("ag-q", async () => {
    const snapshot = queueOf("ag-q");
    sendCount += 1;
    await new Promise((resolve) => {
      releaseSend = resolve;
    });
    removeQueuedSnapshot("ag-q", snapshot);
    return "sent";
  });

  assert.equal(isQueueSending("ag-q"), true);

  // Concurrent second entry point (e.g. QueuePopover + LiveUi) is blocked by shared lock.
  const blocked = await runExclusiveQueueSend("ag-q", async () => {
    sendCount += 1;
    return "duplicate";
  });
  assert.equal(blocked.ran, false);
  assert.equal(sendCount, 1);

  // While first send is in flight:
  // 1) User adds k3
  setQueued("ag-q", "k3", "Added during send");
  // 2) User deletes k2 and re-adds k2 with the exact same text (new seq!)
  setQueued("ag-q", "k2", null);
  setQueued("ag-q", "k2", "Second");

  releaseSend?.();
  const res = await firstRun;
  assert.equal(res.ran, true);
  assert.equal(isQueueSending("ag-q"), false);

  // Only k1 from the original snapshot was removed; re-added k2 and newly added k3 survive!
  assert.deepEqual(
    queueOf("ag-q").map(({ id, text }) => ({ id, text })),
    [
      { id: "k3", text: "Added during send" },
      { id: "k2", text: "Second" },
    ],
  );

  // Failed send keeps queue intact and releases lock.
  await assert.rejects(
    runExclusiveQueueSend("ag-q", async () => {
      throw new Error("network down");
    }),
    /network down/,
  );
  assert.equal(isQueueSending("ag-q"), false);
  assert.equal(queueOf("ag-q").length, 2);

  clearQueue("ag-q");
  resetReplyQueuesForTests();
  delete require.cache[replyQueuePath];
});

test("P3-1: truncated unclosed ui/app blocks with phase='complete' stop shimmering and render static fallback", () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const liveUiPath = require.resolve("../client/genui/live-ui.tsx");
  delete require.cache[liveUiPath];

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
        Animated: {},
        Easing: {},
        PixelRatio: { roundToNearestPixel: (n) => n },
        Platform: { OS: "web" },
        Pressable: "Pressable",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        openExternalUrl: async () => {},
        useAgent: () => null,
        usePaseo: () => ({}),
        useRpc: () => async () => ({ ok: false, error: "stub" }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        Markdown: "Markdown",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../app-active") {
      return { useAppActive: () => true };
    }
    if (id === "../use-locale") {
      return { useCurrentLocale: () => "en" };
    }
    if (id === "../text-shimmer") {
      return { TextShimmer: ({ children }) => ({ type: "TextShimmer", props: { children: typeof children === "function" ? children("#fff") : children } }) };
    }
    if (id === "./render") {
      return { RenderNodes: () => ({ type: "RenderNodes", props: {} }) };
    }
    if (id === "./loaders") {
      return {
        useLoadedData: () => new Map(),
        useImageLoader: () => async () => ({ ok: false, error: "stub" }),
        useTextLoader: () => async () => ({ ok: false, error: "stub" }),
        useAudioLoader: () => async () => ({ ok: false, error: "stub" }),
      };
    }
    if (id === "./reply-queue") {
      return {
        queueOf: () => [],
        removeQueuedSnapshot: () => {},
        runExclusiveQueueSend: async (_a, fn) => ({ ran: true, value: await fn() }),
        setQueued: () => {},
        useReplyQueue: () => [],
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let AppBlockView;
  let SpecBlockView;
  try {
    ({ AppBlockView, SpecBlockView } = require(liveUiPath));
  } finally {
    Module._load = originalLoad;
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
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  // 1. Streaming open app block shows TextShimmer; complete truncated app block does NOT.
  const streamingApp = rt.render("app-stream", {
    type: AppBlockView,
    props: { html: "<div>hi", complete: false, phase: "streaming", theme },
  });
  assert.equal(hasNodeType(streamingApp, "TextShimmer"), true);

  const truncatedApp = rt.render("app-trunc", {
    type: AppBlockView,
    props: { html: "<div>hi", complete: false, phase: "complete", theme },
  });
  assert.equal(hasNodeType(truncatedApp, "TextShimmer"), false);
  assert.ok(textOf(truncatedApp).includes("Incomplete HTML app block"));

  // 2. Truncated unparseable ui block stops shimmering and shows static fallback.
  const truncatedEmptyUi = rt.render("ui-trunc-empty", {
    type: SpecBlockView,
    props: {
      code: "Card(",
      complete: false,
      phase: "complete",
      stateKey: "k-trunc-1",
      scope: "gallery",
      send: async () => {},
      openFile: null,
      playAudio: async () => {},
      theme,
      compact: true,
      platform: "ios",
    },
  });
  assert.equal(hasNodeType(truncatedEmptyUi, "TextShimmer"), false);
  assert.ok(textOf(truncatedEmptyUi).includes("Incomplete GenUI block"));

  // 3. Truncated partially renderable ui block renders static preview without shimmer.
  const truncatedPartialUi = rt.render("ui-trunc-partial", {
    type: SpecBlockView,
    props: {
      code: 'Text("Still readable")\nCard("Cut off", [',
      complete: false,
      phase: "complete",
      stateKey: "k-trunc-2",
      scope: "gallery",
      send: async () => {},
      openFile: null,
      playAudio: async () => {},
      theme,
      compact: true,
      platform: "ios",
    },
  });
  assert.equal(hasNodeType(truncatedPartialUi, "TextShimmer"), false);
  assert.equal(hasNodeType(truncatedPartialUi, "RenderNodes"), true);
  assert.ok(textOf(truncatedPartialUi).includes("partial preview"));

  delete require.cache[liveUiPath];
});

test("P3-2 & Console Settings: narrowed isRenderUiToolName, bilingual GenUI copy, and Console genui tab", () => {
  for (const okName of [
    "render_ui",
    "RENDER_UI",
    "mcp__paseo__render_ui",
    "mcp__dsh-paseo__render_ui",
    "mcp__genui__render_ui",
    "paseo.render_ui",
    "paseo:render_ui",
    "paseo/render_ui",
    "dsh-paseo.render_ui",
    "genui.render_ui",
  ]) {
    assert.equal(isRenderUiToolName(okName), true, `should match ${okName}`);
  }
  for (const rejected of [
    "mcp__other__render_ui",
    "custom.render_ui",
    "thirdparty/render_ui",
    "other:render_ui",
    "render_ui_v2",
  ]) {
    assert.equal(isRenderUiToolName(rejected), false, `should reject ${rejected}`);
  }

  const originalLoad = Module._load;
  const settingsPath = require.resolve("../client/genui/settings.tsx");
  const consolePath = require.resolve("../client/console-screen.tsx");
  delete require.cache[settingsPath];
  delete require.cache[consolePath];
  const names = new Proxy({}, { get: (_, key) => key });
  const stubs = {
    "react-native": {
      Platform: { OS: "web" },
      StyleSheet: { hairlineWidth: 1, create: (s) => s },
      Text: "Text",
      View: "View",
      ScrollView: "ScrollView",
      Pressable: "Pressable",
      TextInput: "TextInput",
      Modal: "Modal",
      ActivityIndicator: "ActivityIndicator",
      useWindowDimensions: () => ({ width: 800 }),
    },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "loading", saving: false, saveError: null }),
    },
    "@getpaseo/plugin/client/ui": names,
    "./console-ui": names,
    "./console-heatmap": names,
    "./console-settings": names,
    "./console-usage": names,
    "./console-pricing": names,
    "./dsh-plugins-guard": { PluginsBoundary: "Boundary", PluginsFailedCard: "Card", formatBoundaryError: String, report() {} },
    "./dsh-plugins-page": names,
    "../use-locale": { useCurrentLocale: () => "zh-CN", useLocaleText: () => ({ console: { tabs: {} } }) },
    "./use-locale": { useCurrentLocale: () => "zh-CN", useLocaleText: () => ({ console: { tabs: {} } }) },
  };
  Module._load = function load(id, ...args) {
    return Object.hasOwn(stubs, id) ? stubs[id] : originalLoad.call(this, id, ...args);
  };
  let getGenUiSettingsCopy;
  let parseConsoleTab;
  let visibleConsoleTabs;
  let defaultConsoleTab;
  try {
    ({ getGenUiSettingsCopy } = require(settingsPath));
    ({ parseConsoleTab, visibleConsoleTabs, defaultConsoleTab } = require(consolePath));
  } finally {
    Module._load = originalLoad;
    delete require.cache[settingsPath];
    delete require.cache[consolePath];
  }

  const zh = getGenUiSettingsCopy("zh-CN");
  const en = getGenUiSettingsCopy("en");
  assert.ok(zh.agentSection.includes("Agent"));
  assert.ok(zh.autoInstructionsHint.includes("Codex"));
  assert.ok(en.autoInstructionsHint.includes("Codex"));
  assert.notEqual(zh.webLookupsLabel, en.webLookupsLabel);

  assert.equal(parseConsoleTab("genui"), "genui");
  assert.deepEqual(visibleConsoleTabs(undefined), ["usage", "plugins", "genui", "settings"]);
  assert.deepEqual(
    visibleConsoleTabs({
      dshInstalled: false,
      hasDshSessions: false,
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
      dshVisible: false,
      antigravityVisible: false,
    }),
    ["genui", "settings"],
  );
  assert.equal(
    defaultConsoleTab({
      dshInstalled: false,
      hasDshSessions: false,
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
      dshVisible: false,
      antigravityVisible: false,
    }),
    "settings",
  );
});

test("Single entry point: contributeGenUiClient registers zero standalone screens/panels/settings/sidebar and routes commands into DSH Console", () => {
  const originalLoad = Module._load;
  const genuiIndexPath = require.resolve("../client/genui/index.tsx");
  delete require.cache[genuiIndexPath];
  const requestedSections = [];
  const requestedConsoleTabs = [];
  const stubs = {
    "react-native": { Platform: { OS: "web" }, StyleSheet: { hairlineWidth: 1, create: (s) => s } },
    "./gallery": { GenUiConsoleTab: () => null },
    "./console-tab-copy": {
      requestGenUiSection: (sec) => {
        requestedSections.push(sec);
        return requestedSections.length;
      },
    },
    "./live-ui": {
      GenUiBuildingRow: () => null,
      LiveUi: () => null,
      SpecBlockView: () => null,
      TimelineBlockItem: () => null,
      TimelineTextItem: () => null,
    },
    "./queue-pill": { registerQueuePills: () => () => {} },
    "./settings": { GenUiSettingsContent: () => null },
    "../console-screen": {
      CONSOLE_SCREEN_ID: "dsh-console",
      requestConsoleTab: (tab) => {
        requestedConsoleTabs.push(tab);
        return requestedConsoleTabs.length;
      },
    },
  };
  Module._load = function load(id, ...args) {
    return Object.hasOwn(stubs, id) ? stubs[id] : originalLoad.call(this, id, ...args);
  };
  let contributeGenUiClient;
  try {
    ({ contributeGenUiClient } = require(genuiIndexPath));
  } finally {
    Module._load = originalLoad;
    delete require.cache[genuiIndexPath];
  }

  const registered = {
    settingsScreens: [],
    sidebarHeaderItems: [],
    screens: [],
    panels: [],
    commands: new Map(),
    slash: new Map(),
  };
  const noop = () => {};
  const fakeClient = {
    playAudio: async () => {},
    addTimelineTransformer: () => noop,
    addTimelineRenderer: () => noop,
    addScreen: (spec) => {
      registered.screens.push(spec.id);
      return noop;
    },
    addSidebarHeaderItem: (spec) => {
      registered.sidebarHeaderItems.push(spec.id);
      return noop;
    },
    addWorkspacePanel: (spec) => {
      registered.panels.push(spec.id);
      return noop;
    },
    addSettingsScreen: (spec) => {
      registered.settingsScreens.push(spec.id);
      return noop;
    },
    addSlashCommand: (spec) => {
      registered.slash.set(spec.name, spec);
      return noop;
    },
    addCommandCenterItem: (spec) => {
      registered.commands.set(spec.id, spec);
      return noop;
    },
  };
  const dispose = contributeGenUiClient(fakeClient);

  assert.deepEqual(registered.settingsScreens, [], "must not register a duplicate standalone settings screen");
  assert.deepEqual(registered.sidebarHeaderItems, [], "must not register a duplicate gallery sidebar item");
  assert.deepEqual(registered.screens, [], "must not register a standalone gallery screen");
  assert.deepEqual(registered.panels, [], "must not register a standalone gallery workspace panel");
  assert.equal(registered.commands.has("genui-open-workspace-gallery"), false);

  const opened = [];
  registered.slash.get("genui-gallery").onSubmit({ openScreen: (input) => opened.push(input) });
  registered.commands.get("genui-open-settings").onSelect({ openScreen: (input) => opened.push(input) });
  assert.deepEqual(opened, [
    { screenId: "dsh-console", params: { tab: "genui", section: "gallery" } },
    { screenId: "dsh-console", params: { tab: "genui", section: "settings" } },
  ]);
  assert.deepEqual(requestedConsoleTabs, ["genui", "genui"]);
  assert.deepEqual(requestedSections, ["gallery", "settings"]);

  dispose();
});

function treeContainsComponent(value, targetType) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => treeContainsComponent(item, targetType));
  if (value.kind === "node" && value.type === targetType) return true;
  if (value.props && typeof value.props === "object") {
    for (const propVal of Object.values(value.props)) {
      if (treeContainsComponent(propVal, targetType)) return true;
    }
  }
  return false;
}

test("P1-1 & P1-3: all 88 zh-CN/en component demos compile, evaluate, and render the target node + ranked Chinese search", () => {
  const { COMPONENTS } = require("../shared/genui/core/catalog.ts");
  const { GALLERY_GROUPS } = require("../shared/genui/logic/gallery-search.ts");
  const {
    COMPONENT_META_ZH,
    buildComponentStarterSpec,
    componentDisplayMeta,
    filterGalleryComponents,
    galleryGroupLabel,
    getGenUiConsoleCopy,
    getPlaygroundTemplates,
    pureComponentSignature,
    requestGenUiSection,
    consumePendingGenUiSection,
    resetGenUiSectionRequestsForTests,
  } = require("../client/genui/console-tab-copy.ts");

  resetGenUiSectionRequestsForTests();
  requestGenUiSection("gallery");
  assert.equal(consumePendingGenUiSection()?.section, "gallery");
  assert.equal(consumePendingGenUiSection(), null);

  const zhCopy = getGenUiConsoleCopy("zh-CN");
  const enCopy = getGenUiConsoleCopy("en");
  assert.notEqual(zhCopy.tabGallery, enCopy.tabGallery);
  assert.notEqual(zhCopy.tabPlayground, enCopy.tabPlayground);
  assert.ok(zhCopy.subtitle(88, 0).includes("88"));

  for (const group of GALLERY_GROUPS) {
    assert.ok(galleryGroupLabel(group, "zh-CN").length > 0);
    assert.notEqual(galleryGroupLabel(group, "zh-CN"), galleryGroupLabel(group, "en"));
  }

  // Ranked Chinese search hits exact Chinese keywords accurately.
  assert.equal(filterGalleryComponents("决策", "zh-CN")[0], "Decision");
  assert.ok(filterGalleryComponents("表格", "zh-CN").includes("Table"));
  assert.ok(filterGalleryComponents("表格", "zh-CN").includes("EditableTable"));
  assert.equal(filterGalleryComponents("按钮", "zh-CN")[0], "Button");
  assert.equal(filterGalleryComponents("卡片", "zh-CN")[0], "Card");
  assert.equal(filterGalleryComponents("滑块", "zh-CN")[0], "Slider");
  assert.equal(filterGalleryComponents("地图", "zh-CN")[0], "Map");
  assert.equal(filterGalleryComponents("表单", "zh-CN")[0], "Form");
  assert.equal(filterGalleryComponents("图表", "zh-CN")[0], "Chart");

  // Every built-in Playground template in zh-CN and en compiles & evaluates cleanly.
  for (const locale of ["zh-CN", "en"]) {
    for (const tpl of getPlaygroundTemplates(locale)) {
      const res = compile(tpl.code);
      assert.ok(
        res.program !== null && res.diagnostics.every((d) => d.severity !== "error"),
        `Playground template ${locale}/${tpl.id} failed to compile: ${JSON.stringify(res.diagnostics)}`,
      );
      const ev = evaluate(res.program, initialState(res.program));
      assert.equal(
        ev.diagnostics.filter((d) => d.severity === "error").length,
        0,
        `Playground template ${locale}/${tpl.id} failed to evaluate: ${JSON.stringify(ev.diagnostics)}`,
      );
      assert.ok(ev.roots.length > 0);
    }
  }

  // All 88 components have Chinese meta, pure signature (no raw English summary), and runnable zh-CN/en demos rendering the target node!
  const allNames = Object.keys(COMPONENTS);
  assert.equal(allNames.length, 88);
  for (const name of allNames) {
    assert.ok(COMPONENT_META_ZH[name]?.label?.length > 0, `missing zh label for ${name}`);
    assert.ok(COMPONENT_META_ZH[name]?.summary?.length > 0, `missing zh summary for ${name}`);
    const display = componentDisplayMeta(name, "zh-CN");
    assert.ok(display.title.includes(name) && display.title.includes(COMPONENT_META_ZH[name].label));
    const sig = pureComponentSignature(name);
    assert.equal(sig.includes(": "), false, `pureComponentSignature(${name}) must not append raw English summary: ${sig}`);

    for (const locale of ["zh-CN", "en"]) {
      const spec = buildComponentStarterSpec(name, locale);
      const compiled = compile(spec);
      assert.ok(
        compiled.program !== null && compiled.diagnostics.every((d) => d.severity !== "error"),
        `${locale} demo for ${name} failed to compile: ${JSON.stringify(compiled.diagnostics)}`,
      );
      const evaluated = evaluate(compiled.program, initialState(compiled.program));
      assert.equal(
        evaluated.diagnostics.filter((d) => d.severity === "error").length,
        0,
        `${locale} demo for ${name} failed to evaluate: ${JSON.stringify(evaluated.diagnostics)}`,
      );
      assert.equal(
        treeContainsComponent(evaluated.roots, name),
        true,
        `${locale} demo for ${name} evaluated without rendering target <${name}> node`,
      );
    }
  }
});

test("P1-2 & P2: GenUiConsoleTab isolates Playground state/reset, preserves drafts, fetches gallery once, and respects subscribeSectionRequests", async () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const galleryPath = require.resolve("../client/genui/gallery.tsx");
  const copyPath = require.resolve("../client/genui/console-tab-copy.ts");
  delete require.cache[galleryPath];

  let listGalleryCalls = 0;
  const capturedSpecBlocks = [];
  let capturedSegmentedOnChange = null;
  const capturedPressables = [];
  let capturedTextInput = null;
  const stableListRpc = async () => {
    listGalleryCalls += 1;
    return { names: [] };
  };

  Module._load = function load(id, parent, isMain) {
    if (id === "react") {
      return { default: rt.react, ...rt.react };
    }
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
        jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return {
        Pressable: (props) => {
          capturedPressables.push(props);
          return { type: "Pressable", props };
        },
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client") {
      return { useRpc: () => stableListRpc };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        ScrollView: "ScrollView",
        SettingsSection: ({ children }) => ({ type: "SettingsSection", props: { children } }),
        SettingsCard: ({ children }) => ({ type: "SettingsCard", props: { children } }),
        SettingsAction: () => ({ type: "SettingsAction", props: {} }),
        TextInput: (props) => {
          capturedTextInput = props;
          return { type: "TextInput", props };
        },
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../console-ui") {
      return {
        SegmentedControl: (props) => {
          capturedSegmentedOnChange = props.onChange;
          return { type: "SegmentedControl", props };
        },
      };
    }
    if (id === "../use-locale") {
      return { useCurrentLocale: () => "zh-CN" };
    }
    if (id === "./settings") {
      return { GenUiSettingsContent: () => ({ type: "GenUiSettingsContent", props: {} }) };
    }
    if (id === "./live-ui") {
      return {
        SpecBlockView: (props) => {
          capturedSpecBlocks.push(props);
          return { type: "SpecBlockView", props };
        },
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let GenUiConsoleTab;
  let copyMod;
  try {
    ({ GenUiConsoleTab } = require(galleryPath));
    copyMod = require(copyPath);
  } finally {
    Module._load = originalLoad;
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
      accentForeground: "#101011",
      statusDanger: "#d8847b",
    },
  };

  // 1. Secondary settings-screen instance (subscribeSectionRequests=false) must NOT steal a queued gallery request.
  copyMod.resetGenUiSectionRequestsForTests();
  copyMod.requestGenUiSection("gallery");
  rt.render("secondary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: false },
  });
  assert.equal(listGalleryCalls, 0, "settings copy stayed on settings and did not steal pending gallery request");

  // Primary console instance receives the pending gallery request and fetches listGallery ONCE.
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(listGalleryCalls, 1);

  // Switching gallery -> playground -> gallery -> settings -> gallery must NOT trigger extra listGallery RPCs!
  capturedSegmentedOnChange("playground");
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  capturedSegmentedOnChange("gallery");
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  capturedSegmentedOnChange("settings");
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  capturedSegmentedOnChange("gallery");
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(listGalleryCalls, 1, "sub-view switches must never re-fetch listGallery");

  // 2. Launching Grid from Gallery into Playground, editing it, then clicking Reset restores Grid (NOT Calculator) with a fresh ephemeral stateKey!
  capturedPressables.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  const tryButtons = capturedPressables.filter((p) => textOf(p.children).includes("试玩"));
  assert.ok(tryButtons.length >= 4, "Layout group exposes Try buttons including Grid");
  // Layout order: Card(0), Row(1), Stack(2), Grid(3)
  tryButtons[3].onPress();
  capturedSpecBlocks.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  const gridBlock = capturedSpecBlocks.at(-1);
  assert.ok(gridBlock.code.includes("Grid("), "Playground loaded runnable Grid demo");
  assert.equal(gridBlock.ephemeral, true, "Playground SpecBlockView must be ephemeral");
  const keyBeforeEdit = gridBlock.stateKey;

  // Editing source keeps stateKey stable (no remount per keystroke).
  capturedTextInput.onChangeText('Card("Custom", [Text("Edited")])');
  capturedSpecBlocks.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  assert.equal(capturedSpecBlocks.at(-1).stateKey, keyBeforeEdit, "typing must not remount SpecBlockView");

  // Clicking Reset restores Grid starter AND bumps stateKey so all ephemeral form/answer state resets cleanly.
  capturedPressables.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  const resetBtn = capturedPressables.find((p) => textOf(p.children).includes("重置"));
  assert.ok(resetBtn);
  resetBtn.onPress();
  capturedSpecBlocks.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  const afterReset = capturedSpecBlocks.at(-1);
  assert.ok(afterReset.code.includes("Grid("), "Reset must restore Grid starter, not Calculator");
  assert.notEqual(afterReset.stateKey, keyBeforeEdit, "Reset must issue a fresh stateKey");

  // Switching template after manual edit saves draft and allows restoring it.
  capturedTextInput.onChangeText('Card("My Draft", [Text("Keep me")])');
  capturedPressables.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  const formTemplateBtn = capturedPressables.find((p) => textOf(p.children) === "多字段表单");
  assert.ok(formTemplateBtn);
  formTemplateBtn.onPress();
  capturedPressables.length = 0;
  capturedSpecBlocks.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  assert.ok(capturedSpecBlocks.at(-1).code.includes("Form("));
  const restoreBtn = capturedPressables.find((p) => textOf(p.children).includes("恢复上次草稿"));
  assert.ok(restoreBtn, "switching template after manual edit must offer Restore previous draft");
  restoreBtn.onPress();
  capturedSpecBlocks.length = 0;
  rt.render("primary", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, subscribeSectionRequests: true },
  });
  assert.ok(capturedSpecBlocks.at(-1).code.includes("My Draft"));

  delete require.cache[galleryPath];
});

test("P1-1: GenUiSettingsContent never loops on fresh useSettings objects, disables during save, and never stalls on same-revision saves", async () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const settingsPath = require.resolve("../client/genui/settings.tsx");
  delete require.cache[settingsPath];

  let renderCount = 0;
  let hostValues = {
    autoInstructions: true,
    autoRepair: true,
    webLookups: true,
    extraFolders: "",
    sidebarItem: false,
  };
  let hostRevision = "sha256-rev-1";
  let saveError = null;
  const saveCalls = [];
  let saveImpl = async (nextValues, rev) => {
    saveCalls.push({ nextValues, rev });
    return true;
  };

  const capturedSwitches = new Map();
  Module._load = function load(id, parent, isMain) {
    if (id === "react") {
      return {
        default: rt.react,
        ...rt.react,
      };
    }
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
        jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return { Text: "Text", View: "View" };
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        // Mirror Paseo host's useSettings(): returns a brand-new wrapper object on EVERY render!
        useSettings: () => {
          renderCount += 1;
          if (renderCount > 25) {
            throw new Error(`Maximum update depth exceeded (renders=${renderCount})`);
          }
          return {
            status: "ready",
            values: { ...hostValues },
            revision: hostRevision,
            saving: false,
            saveError,
            save: (nextValues, rev) => saveImpl(nextValues, rev),
            reset: async () => true,
            reload: async () => {},
          };
        },
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        SettingsSection: ({ children }) => ({ type: "SettingsSection", props: { children } }),
        SettingsCard: ({ children }) => ({ type: "SettingsCard", props: { children } }),
        SettingsInput: () => ({ type: "SettingsInput", props: {} }),
        SettingsAction: () => ({ type: "SettingsAction", props: {} }),
        SettingsSwitch: (props) => {
          capturedSwitches.set(props.label, props);
          return { type: "SettingsSwitch", props };
        },
      };
    }
    if (id === "../use-locale") {
      return { useCurrentLocale: () => "zh-CN" };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let GenUiSettingsContent;
  let getGenUiSettingsCopy;
  try {
    ({ GenUiSettingsContent, getGenUiSettingsCopy } = require(settingsPath));
  } finally {
    Module._load = originalLoad;
  }

  const copy = getGenUiSettingsCopy("zh-CN");
  const theme = {
    colors: {
      foregroundMuted: "#999",
      statusDanger: "#f44",
    },
  };

  // 1. Idle mount with fresh useSettings() object every render settles in 1 render (no loop).
  renderCount = 0;
  rt.render("settings-idle", { type: GenUiSettingsContent, props: { theme } });
  assert.equal(renderCount, 1, `expected 1 idle render, got ${renderCount}`);
  assert.equal(capturedSwitches.get(copy.autoInstructionsLabel).disabled, false);

  // 2. No-op same-value call does not trigger save() at all.
  capturedSwitches.get(copy.autoInstructionsLabel).onValueChange(true);
  assert.equal(saveCalls.length, 0);

  // 3. While save is in flight, switches are disabled & concurrent calls are ignored (no unpersisted client queue lost on tab switch).
  let resolveFirstSave = null;
  saveImpl = (nextValues, rev) => {
    saveCalls.push({ nextValues, rev });
    return new Promise((resolve) => {
      resolveFirstSave = resolve;
    });
  };
  capturedSwitches.get(copy.autoRepairLabel).onValueChange(false);
  rt.render("settings-idle", { type: GenUiSettingsContent, props: { theme } });
  assert.equal(saveCalls.length, 1);
  assert.equal(capturedSwitches.get(copy.webLookupsLabel).disabled, true);
  // Even if called programmatically while busy, second edit is rejected instead of accepted into a volatile queue.
  capturedSwitches.get(copy.webLookupsLabel).onValueChange(false);
  assert.equal(saveCalls.length, 1);
  assert.equal(capturedSwitches.get(copy.webLookupsLabel).value, true);

  // 4. First save completes WITHOUT changing revision (same SHA-256 hash); next edit MUST NOT stall!
  hostValues = { ...hostValues, autoRepair: false };
  resolveFirstSave(true);
  await new Promise((r) => setTimeout(r, 15));
  rt.render("settings-idle", { type: GenUiSettingsContent, props: { theme } });
  assert.equal(capturedSwitches.get(copy.webLookupsLabel).disabled, false);

  saveImpl = async (nextValues, rev) => {
    saveCalls.push({ nextValues, rev });
    hostValues = { ...nextValues };
    return true;
  };
  capturedSwitches.get(copy.webLookupsLabel).onValueChange(false);
  await new Promise((r) => setTimeout(r, 15));
  rt.render("settings-idle", { type: GenUiSettingsContent, props: { theme } });
  assert.equal(saveCalls.length, 2, "subsequent save after same-revision completion must not stall");
  assert.equal(saveCalls[1].nextValues.webLookups, false);
  assert.equal(hostValues.webLookups, false);

  // 5. Failed save unlocks cleanly so the next user retry works.
  saveImpl = async (nextValues, rev) => {
    saveCalls.push({ nextValues, rev });
    return false;
  };
  capturedSwitches.get(copy.autoInstructionsLabel).onValueChange(false);
  await new Promise((r) => setTimeout(r, 15));
  rt.render("settings-idle", { type: GenUiSettingsContent, props: { theme } });
  assert.equal(capturedSwitches.get(copy.autoInstructionsLabel).disabled, false);
  assert.equal(capturedSwitches.get(copy.autoInstructionsLabel).value, true);

  delete require.cache[settingsPath];
});

test("P1-1: Image, Gallery, Hotspots, Compare, Snippet, and Coverage demos resolve built-in gallery assets & parsers cleanly", async () => {
  const {
    BUILTIN_GALLERY_FILES,
    BUILTIN_GALLERY_IMAGES,
  } = require("../client/genui/catalog-demos.ts");
  const { buildComponentStarterSpec } = require("../client/genui/console-tab-copy.ts");
  const { readCoverage } = require("../shared/genui/core/coverage.ts");
  const { imageRef } = require("../shared/genui/logic/references-model.ts");

  // Built-in PNG assets are distinct valid PNG data URLs, and snippet file is non-empty.
  const beforeImg = BUILTIN_GALLERY_IMAGES["__builtin__/demo-before.png"];
  const afterImg = BUILTIN_GALLERY_IMAGES["__builtin__/demo-after.png"];
  assert.ok(beforeImg?.dataUrl.startsWith("data:image/png;base64,"));
  assert.ok(afterImg?.dataUrl.startsWith("data:image/png;base64,"));
  assert.notEqual(beforeImg.dataUrl, afterImg.dataUrl);
  assert.ok(BUILTIN_GALLERY_FILES["__builtin__/demo-snippet.ts"]?.includes("DEFAULT_BUDGET"));

  function findNodes(roots, type, out = []) {
    for (const node of roots) {
      if (!node || typeof node !== "object") continue;
      if (node.kind === "node" && node.type === type) out.push(node);
      if (node.props && typeof node.props === "object") {
        for (const val of Object.values(node.props)) {
          if (Array.isArray(val)) findNodes(val, type, out);
          else if (val && typeof val === "object" && val.kind === "node") findNodes([val], type, out);
        }
      }
    }
    return out;
  }

  for (const locale of ["zh-CN", "en"]) {
    // Image / Gallery / Hotspots / Compare all use valid loadable built-in gallery paths (no raw data: rejected by imageRef).
    for (const compName of ["Image", "Gallery", "Hotspots", "Compare"]) {
      const spec = buildComponentStarterSpec(compName, locale);
      const compiled = compile(spec);
      assert.ok(compiled.program);
      const evaluated = evaluate(compiled.program, initialState(compiled.program));
      assert.equal(evaluated.diagnostics.filter((d) => d.severity === "error").length, 0);
      const targets = findNodes(evaluated.roots, compName);
      assert.ok(targets.length > 0, `expected ${compName} node in ${locale}`);
      const p = targets[0].props;
      if (compName === "Image") {
        const ref = imageRef(String(p.src ?? ""));
        assert.equal(ref.kind, "load");
        assert.ok(BUILTIN_GALLERY_IMAGES[ref.src], `missing builtin image ${ref.src}`);
      } else if (compName === "Hotspots") {
        const ref = imageRef(String(p.image ?? ""));
        assert.equal(ref.kind, "load");
        assert.ok(BUILTIN_GALLERY_IMAGES[ref.src], `missing builtin image ${ref.src}`);
      } else if (compName === "Gallery" || compName === "Compare") {
        const srcs = (Array.isArray(p.images) ? p.images : []).map((it) =>
          typeof it === "string" ? it : String(it?.src ?? ""),
        );
        assert.ok(srcs.length >= 2);
        for (const src of srcs) {
          const ref = imageRef(src);
          assert.equal(ref.kind, "load");
          assert.ok(BUILTIN_GALLERY_IMAGES[ref.src], `missing builtin image ${ref.src}`);
        }
        if (compName === "Compare") {
          assert.notEqual(srcs[0], srcs[1], "Compare demo must compare two distinct images");
        }
      }
    }

    // Snippet loads built-in demo file into props.code cleanly.
    const snippetCompiled = compile(buildComponentStarterSpec("Snippet", locale));
    assert.ok(snippetCompiled.program);
    const reqs = collectLoads(snippetCompiled.program);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].path, "__builtin__/demo-snippet.ts");
    const dataMap = new Map([
      [dataKey(reqs[0]), { ok: true, value: BUILTIN_GALLERY_FILES[reqs[0].path] }],
    ]);
    const snippetEval = evaluate(snippetCompiled.program, initialState(snippetCompiled.program), dataMap);
    assert.equal(snippetEval.diagnostics.filter((d) => d.severity === "error").length, 0);
    const snippetNodes = findNodes(snippetEval.roots, "Snippet");
    assert.ok(snippetNodes.length === 1);
    assert.ok(String(snippetNodes[0].props.code ?? "").includes("DEFAULT_BUDGET"));

    // Coverage passes readCoverage() parser cleanly with valid totals.
    const covCompiled = compile(buildComponentStarterSpec("Coverage", locale));
    assert.ok(covCompiled.program);
    const covEval = evaluate(covCompiled.program, initialState(covCompiled.program));
    const covNodes = findNodes(covEval.roots, "Coverage");
    assert.equal(covNodes.length, 1);
    const parsedCov = readCoverage(covNodes[0].props.report);
    assert.equal(parsedCov.ok, true, `${locale} Coverage demo failed readCoverage: ${parsedCov.ok ? "" : parsedCov.error}`);
    assert.equal(parsedCov.report.total.lines?.covered, 914);
    assert.equal(parsedCov.report.total.lines?.total, 1000);
  }

  // useLoaders("gallery") resolves built-in assets locally without RPC; agent scope NEVER falls back to gallery builtins.
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const loadersPath = require.resolve("../client/genui/loaders.ts");
  delete require.cache[loadersPath];
  const rpcCalls = [];
  Module._load = function load(id, parent, isMain) {
    if (id === "react") return { default: rt.react, ...rt.react };
    if (id === "@getpaseo/plugin/client") {
      return {
        useRpc: (contract) => async (payload) => {
          rpcCalls.push({ name: contract?.name ?? "rpc", payload });
          return { ok: false, error: "rpc-not-expected" };
        },
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };
  let useLoaders;
  try {
    ({ useLoaders } = require(loadersPath));
  } finally {
    Module._load = originalLoad;
  }

  let galleryLoaders = null;
  let agentLoaders = null;
  function Probe({ scope, onValue }) {
    onValue(useLoaders(scope));
    return null;
  }
  rt.render("gallery-loaders", { type: Probe, props: { scope: "gallery", onValue: (v) => (galleryLoaders = v) } });
  rt.render("agent-loaders", { type: Probe, props: { scope: { agentId: "a1" }, onValue: (v) => (agentLoaders = v) } });

  const imgRes = await galleryLoaders.image("__builtin__/demo-before.png");
  assert.equal(imgRes.ok, true);
  assert.ok(imgRes.dataUrl.startsWith("data:image/png;base64,"));
  const fileRes = await galleryLoaders.data("__builtin__/demo-snippet.ts", true);
  assert.equal(fileRes.ok, true);
  assert.ok(String(fileRes.value).includes("DEFAULT_BUDGET"));
  assert.equal(rpcCalls.length, 0, "gallery built-in assets must resolve without calling RPC");

  const agentImgRes = await agentLoaders.image("__builtin__/demo-before.png");
  assert.equal(agentImgRes.ok, false);
  assert.equal(rpcCalls.length, 1, "agent scope must stay confined to loadImage RPC");

  delete require.cache[loadersPath];
});

test("P1-2: usePersistedState isolates ephemeral previews from shared storage and registerQueuePills ignores local:* queues", () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const runtimePath = require.resolve("../client/genui/runtime.ts");
  const queuePillPath = require.resolve("../client/genui/queue-pill.tsx");
  const replyQueuePath = require.resolve("../client/genui/reply-queue.ts");
  delete require.cache[runtimePath];
  delete require.cache[queuePillPath];
  delete require.cache[replyQueuePath];

  const storage = new Map();
  let currentRuntime = null;
  Module._load = function load(id, parent, isMain) {
    if (id === "react") {
      return {
        default: rt.react,
        ...rt.react,
        createContext: (def) => ({ _default: def }),
        useContext: () => currentRuntime,
      };
    }
    if (id === "react/jsx-runtime") {
      return { jsx: (t, p) => ({ type: t, props: p ?? {} }), jsxs: (t, p) => ({ type: t, props: p ?? {} }), Fragment: "Fragment" };
    }
    if (id === "react-native") {
      return { Pressable: "Pressable", StyleSheet: { hairlineWidth: 1 }, Text: "Text", View: "View" };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return { Icon: "Icon", useToast: () => ({ show() {}, error() {} }) };
    }
    if (id === "./web") {
      return {
        readStorage: (k) => (storage.has(k) ? storage.get(k) : null),
        writeStorage: (k, v) => storage.set(k, v),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let usePersistedState;
  let registerQueuePills;
  let replyQueue;
  try {
    ({ usePersistedState } = require(runtimePath));
    ({ registerQueuePills } = require(queuePillPath));
    replyQueue = require(replyQueuePath);
  } finally {
    Module._load = originalLoad;
  }

  let latest = null;
  function TabsProbe() {
    const [tab, setTab] = usePersistedState("tabs:demo", 0, (v) => (typeof v === "number" ? v : null));
    latest = { tab, setTab };
    return null;
  }

  // Pre-seed shared mem storage as if another non-ephemeral block wrote tab=2.
  storage.set("genui:mem:tabs:demo", "2");

  // 1. Ephemeral Gallery/Playground preview MUST ignore shared storage and never write back to it.
  currentRuntime = { blockKey: null, ephemeral: true };
  rt.render("ephemeral-a", { type: TabsProbe, props: {} });
  assert.equal(latest.tab, 0, "ephemeral preview must start at initial value 0");
  latest.setTab(1);
  rt.render("ephemeral-a", { type: TabsProbe, props: {} });
  assert.equal(latest.tab, 1);
  assert.equal(storage.get("genui:mem:tabs:demo"), "2", "ephemeral state update must not mutate shared storage");

  // Remounting under a new instance key (simulating template switch or Reset) starts cleanly at 0.
  rt.render("ephemeral-b", { type: TabsProbe, props: {} });
  assert.equal(latest.tab, 0, "remounted ephemeral preview must reset to initial value 0");

  // 2. Non-ephemeral chat card still reads and persists normally.
  currentRuntime = { blockKey: null, ephemeral: false };
  rt.render("persistent-a", { type: TabsProbe, props: {} });
  assert.equal(latest.tab, 2);
  latest.setTab(3);
  assert.equal(storage.get("genui:mem:tabs:demo"), "3");

  // 3. registerQueuePills skips "local" and "local:*" isolated ephemeral queues.
  const addedPills = [];
  const dispose = registerQueuePills({
    paseo: { agents: { ref: () => ({ workspaceId: "ws1", refresh: async () => {}, send: async () => {} }) } },
    addComposerPill(cfg) {
      addedPills.push(cfg);
      return { update() {}, remove() {} };
    },
  });
  replyQueue.setQueued("local", "x", "demo");
  replyQueue.setQueued("local:paseo.genui.playground:calc:0", "y", "demo-2");
  assert.equal(addedPills.length, 0, "local:* queues must never register host composer pills");
  replyQueue.clearQueue("local");
  replyQueue.clearQueue("local:paseo.genui.playground:calc:0");
  dispose();

  delete require.cache[runtimePath];
  delete require.cache[queuePillPath];
  delete require.cache[replyQueuePath];
});

test("P1-3: zh-CN runtime renders localized Chinese controls across interactive preview components", () => {
  const originalLoad = Module._load;
  const targets = [
    "../client/genui/components/content.tsx",
    "../client/genui/components/widgets.tsx",
    "../client/genui/components/inputs.tsx",
    "../client/genui/components/dev.tsx",
    "../client/genui/components/project.tsx",
    "../client/genui/components/feedback.tsx",
  ].map((p) => require.resolve(p));
  for (const p of targets) delete require.cache[p];

  const theme = {
    colors: {
      surface0: "#101011",
      surface1: "#1c1c1f",
      surface2: "#26262a",
      border: "#2e2e33",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "#8ba4ff",
      accentForeground: "#101011",
      statusSuccess: "#6cb17b",
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  const zhRuntime = {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    readText: null,
    loadAudio: null,
    playAudio: null,
    answer: null,
    dismiss() {},
    queue: [],
    setQueued() {},
    queued: () => null,
    superseded: false,
    ephemeral: true,
    locale: "zh-CN",
    agentId: null,
    blockKey: null,
    theme,
    compact: true,
    platform: "ios",
  };

  const fakeReact = {
    createContext: (d) => ({ _default: d }),
    useContext: () => "",
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    Fragment: "Fragment",
  };

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return { default: fakeReact, ...fakeReact };
    if (id === "react/jsx-runtime") {
      return { jsx: (t, p) => ({ type: t, props: p ?? {} }), jsxs: (t, p) => ({ type: t, props: p ?? {} }), Fragment: "Fragment" };
    }
    if (id === "react-native") {
      return {
        Image: "Image",
        Platform: { OS: "ios" },
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        CheckBox: "CheckBox",
        ExternalLink: "ExternalLink",
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "ModalContent" }),
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "@getpaseo/plugin/client") {
      return { useRpc: () => async () => ({ ok: false, message: "noop" }) };
    }
    if (id === "../../use-locale") {
      return { useCurrentLocale: () => "zh-CN" };
    }
    if (id === "../../use-app-active") {
      return { useAppActive: () => false };
    }
    if (id === "../runtime") {
      return {
        NodeKeyContext: { _default: "" },
        CardDepthContext: { _default: 0 },
        InTableContext: { _default: false },
        useUiRuntime: () => zhRuntime,
        useRuntimeTypography: () => ({ contentFontSize: 15, contentLineHeight: 21, codeFontSize: 12, codeLineHeight: 19, uiScale: 1, contentScale: 1, codeScale: 1 }),
        usePersistedState: (_id, init) => [init, () => {}],
        propsKey: (v) => String(JSON.stringify(v)?.length ?? 0),
        toneColor: () => "#fafafa",
        toneMutedColor: () => "#a1a1aa",
      };
    }
    if (id === "../typography") {
      return { Text: "Text", TextInput: "TextInput", TypographyProvider: "TypographyProvider" };
    }
    if (id === "../node-renderer") {
      return { ErrorLine: ({ message }) => ({ type: "ErrorLine", props: { children: message } }), RenderNodes: () => null };
    }
    if (id === "../markdown") {
      return {
        InlineMarkdown: ({ text }) => ({ type: "InlineMarkdown", props: { children: text } }),
        MarkdownText: ({ text }) => ({ type: "MarkdownText", props: { children: text } }),
      };
    }
    if (id === "../lightbox") {
      return { ImageLightbox: () => null };
    }
    if (id === "../project-rpc") {
      return { useProjectRpc: () => ({}) };
    }
    if (id === "./data") {
      return { Diff: () => null };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let Draft;
  let Timer;
  let Flashcards;
  let Walkthrough;
  let Plan;
  let Decision;
  let Estimate;
  let ListEditor;
  let Logs;
  let Findings;
  let Acceptance;
  let Other;
  try {
    ({ Draft } = require(targets[0]));
    ({ Timer, Flashcards, Walkthrough, Plan, Decision, Estimate } = require(targets[1]));
    ({ ListEditor } = require(targets[2]));
    ({ Logs, Findings } = require(targets[3]));
    ({ Acceptance } = require(targets[4]));
    ({ Other } = require(targets[5]));
  } finally {
    Module._load = originalLoad;
  }

  function expandText(node, out = []) {
    if (node == null || typeof node === "boolean") return out;
    if (typeof node === "string" || typeof node === "number") {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const item of node) expandText(item, out);
      return out;
    }
    if (typeof node === "object") {
      if (typeof node.type === "function") {
        expandText(node.type(node.props ?? {}), out);
        return out;
      }
      if (node.props?.placeholder) out.push(String(node.props.placeholder));
      if (node.props?.children !== undefined) expandText(node.props.children, out);
    }
    return out;
  }

  const draftText = expandText(Draft({ props: { markdown: "你好" } })).join(" | ");
  assert.ok(draftText.includes("草稿") && draftText.includes("编辑") && draftText.includes("源码") && draftText.includes("复制"), draftText);

  const timerText = expandText(Timer({ props: { seconds: 60 } })).join(" | ");
  assert.ok(timerText.includes("开始") && timerText.includes("重置") && !timerText.includes("Start") && !timerText.includes("Reset"), timerText);

  const flashText = expandText(Flashcards({ props: { cards: [{ front: "问", back: "答" }] } })).join(" | ");
  assert.ok(flashText.includes("正面") && flashText.includes("上一张") && flashText.includes("下一张") && !flashText.includes("tap to flip"), flashText);

  const walkText = expandText(Walkthrough({ props: { steps: [{ title: "第一步", body: "说明" }, { title: "第二步", body: "完成" }] } })).join(" | ");
  assert.ok(walkText.includes("上一步") && walkText.includes("下一步") && !walkText.includes("Back") && !walkText.includes("Next"), walkText);

  const listEditorText = expandText(ListEditor({ props: { value: { kind: "binding", name: "$tags", value: ["A"] } } })).join(" | ");
  assert.ok(listEditorText.includes("添加") && listEditorText.includes("添加条目…") && !listEditorText.includes("Add item"), listEditorText);

  const decisionText = expandText(Decision({ props: { options: [{ name: "方案A", scores: [5] }], criteria: ["体验"] } })).join(" | ");
  assert.ok(decisionText.includes("维度权重") && decisionText.includes("选择「方案A」") && !decisionText.includes("Criteria weights") && !decisionText.includes("Go with"), decisionText);

  const planText = expandText(Plan({ props: { steps: [{ title: "实施", estimate: "2h" }] } })).join(" | ");
  assert.ok(planText.includes("预计总耗时") && planText.includes("确认计划") && !planText.includes("Approve plan") && !planText.includes("Estimated total"), planText);

  const estText = expandText(Estimate({ props: { tasks: [{ title: "开发", low: 1, likely: 2, high: 4 }], unit: "d" } })).join(" | ");
  assert.ok(estText.includes("P50（预期）") && estText.includes("P90（稳妥）"), estText);

  const logsText = expandText(Logs({ props: { output: "INFO ok\nERROR fail", exit: 0 } })).join(" | ");
  assert.ok(logsText.includes("全部") && logsText.includes("错误") && logsText.includes("警告") && logsText.includes("信息") && logsText.includes("筛选日志…"), logsText);

  const findingsText = expandText(Findings({ props: { items: [{ severity: "high", title: "漏洞1" }, { severity: "low", title: "漏洞2" }] } })).join(" | ");
  assert.ok(findingsText.includes("全部修复") && findingsText.includes("修复此项") && !findingsText.includes("Fix all") && !findingsText.includes("Fix this"), findingsText);

  const accText = expandText(Acceptance({ props: { criteria: [{ name: "检查1", status: "passed" }, { name: "检查2", status: "passed" }] } })).join(" | ");
  assert.ok(accText.includes("已完成：全部 2 项验收标准已验证") && accText.includes("已通过") && !accText.includes("Done:"), accText);

  const otherText = expandText(Other({ props: {} })).join(" | ");
  assert.ok(otherText.includes("其他…") && !otherText.includes("Other…"), otherText);

  for (const p of targets) delete require.cache[p];
});

test("P1-2 dual-instance: ephemeral LiveUi uses mount-private queue, never touches WebStorage or global queues, and survives sibling unmount", async () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const liveUiPath = require.resolve("../client/genui/live-ui.tsx");
  const replyQueuePath = require.resolve("../client/genui/reply-queue.ts");
  delete require.cache[liveUiPath];
  delete require.cache[replyQueuePath];

  const storageWrites = [];
  const capturedRuntimes = new Map();
  let currentSlot = "A";

  Module._load = function load(id, parent, isMain) {
    if (id === "react") {
      return {
        default: rt.react,
        ...rt.react,
        useSyncExternalStore: (_sub, getSnap) => getSnap(),
      };
    }
    if (id === "react/jsx-runtime") {
      return {
        jsx: (t, p) => {
          if (t && t._isRuntimeProvider) {
            capturedRuntimes.set(currentSlot, p.value);
          }
          return { type: t, props: p ?? {} };
        },
        jsxs: (t, p) => {
          if (t && t._isRuntimeProvider) {
            capturedRuntimes.set(currentSlot, p.value);
          }
          return { type: t, props: p ?? {} };
        },
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return {
        Animated: { Value: function () {}, timing: () => ({ start() {} }), View: "View" },
        Easing: { out: () => {}, cubic: () => {} },
        Platform: { OS: "ios" },
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../use-locale") {
      return { useCurrentLocale: () => "zh-CN" };
    }
    if (id === "./loaders") {
      return {
        useAudioLoader: () => null,
        useImageLoader: () => null,
        useLoadedData: () => new Map(),
        useTextLoader: () => null,
      };
    }
    if (id === "./render") {
      return { RenderNodes: () => null };
    }
    if (id === "./runtime") {
      return {
        UiRuntimeContext: { Provider: { _isRuntimeProvider: true } },
      };
    }
    if (id === "./typography") {
      return { Text: "Text", TextInput: "TextInput", TypographyProvider: "TypographyProvider" };
    }
    if (id === "./web") {
      return {
        openExternalUrl: async () => {},
        readStorage: () => null,
        writeStorage: (k, v) => storageWrites.push({ k, v }),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let LiveUi;
  let replyQueue;
  try {
    ({ LiveUi } = require(liveUiPath));
    replyQueue = require(replyQueuePath);
  } finally {
    Module._load = originalLoad;
  }

  replyQueue.resetReplyQueuesForTests();
  const compiled = compile('Card("测试", [Other()])');
  assert.ok(compiled.program);

  const theme = {
    colors: {
      surface0: "#101011",
      surface1: "#1c1c1f",
      surface2: "#26262a",
      border: "#2e2e33",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "#8ba4ff",
      accentForeground: "#101011",
      statusSuccess: "#6cb17b",
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  const sharedStateKey = "paseo.genui.gallery.builtin:Other:zh-CN";
  const baseProps = {
    program: compiled.program,
    compileDiagnostics: [],
    source: 'Card("测试", [Other()])',
    stateKey: sharedStateKey,
    data: new Map(),
    send: async () => {},
    openFile: null,
    loadImage: null,
    readText: null,
    loadAudio: null,
    playAudio: null,
    agentId: null,
    blockKey: null,
    theme,
    compact: true,
    platform: "ios",
    ephemeral: true,
  };

  currentSlot = "A";
  rt.render("live-A", { type: LiveUi, props: baseProps });
  currentSlot = "B";
  rt.render("live-B", { type: LiveUi, props: baseProps });

  // 1. Editing queue in A MUST NOT leak into B, WebStorage, or global reply-queue Map.
  capturedRuntimes.get("A").setQueued("other:其他…", "测试草稿");
  currentSlot = "A";
  rt.render("live-A", { type: LiveUi, props: baseProps });
  currentSlot = "B";
  rt.render("live-B", { type: LiveUi, props: baseProps });

  assert.equal(capturedRuntimes.get("A").queued("other:其他…"), "测试草稿");
  assert.equal(capturedRuntimes.get("B").queued("other:其他…"), null, "sibling instance B must stay isolated from A");
  assert.equal(storageWrites.length, 0, "ephemeral queue must never write WebStorage");
  assert.deepEqual(replyQueue.knownQueueAgents(), [], "ephemeral queue must never populate global queues Map");

  // 2. Unmounting B must NOT clear A's draft.
  rt.unmount("live-B");
  currentSlot = "A";
  rt.render("live-A", { type: LiveUi, props: baseProps });
  assert.equal(capturedRuntimes.get("A").queued("other:其他…"), "测试草稿", "unmounting B must not wipe A");

  // 3. Repeated resets with different stateKeys never leak entries into global queues Map.
  for (let i = 0; i < 5; i++) {
    currentSlot = `R${i}`;
    rt.render(`live-R${i}`, { type: LiveUi, props: { ...baseProps, stateKey: `paseo.genui.playground:calc:${i}` } });
    capturedRuntimes.get(`R${i}`).setQueued("other:其他…", `draft-${i}`);
    rt.unmount(`live-R${i}`);
  }
  assert.deepEqual(replyQueue.knownQueueAgents(), []);
  assert.equal(storageWrites.length, 0);

  rt.unmount("live-A");
  delete require.cache[liveUiPath];
  delete require.cache[replyQueuePath];
});

test("P1-3 deep semantic check: Acceptance preserves needs/failed/by semantics and all 7 remaining components render zh-CN status labels", () => {
  const originalLoad = Module._load;
  const devPath = require.resolve("../client/genui/components/dev.tsx");
  const projectPath = require.resolve("../client/genui/components/project.tsx");
  delete require.cache[devPath];
  delete require.cache[projectPath];

  const theme = {
    colors: {
      surface0: "#101011",
      surface1: "#1c1c1f",
      surface2: "#26262a",
      border: "#2e2e33",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "#8ba4ff",
      accentForeground: "#101011",
      statusSuccess: "#6cb17b",
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  const zhRuntime = {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    readText: null,
    loadAudio: null,
    playAudio: null,
    answer: null,
    dismiss() {},
    queue: [],
    setQueued() {},
    queued: () => null,
    superseded: false,
    ephemeral: true,
    locale: "zh-CN",
    agentId: null,
    blockKey: null,
    theme,
    compact: true,
    platform: "ios",
  };

  let stateValues = [];
  let stateCursor = 0;
  const fakeReact = {
    createContext: (d) => ({ _default: d }),
    useContext: () => "",
    useState: (init) => {
      const idx = stateCursor++;
      if (idx < stateValues.length) return [stateValues[idx], () => {}];
      return [typeof init === "function" ? init() : init, () => {}];
    },
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    Fragment: "Fragment",
  };

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return { default: fakeReact, ...fakeReact };
    if (id === "react/jsx-runtime") {
      return { jsx: (t, p) => ({ type: t, props: p ?? {} }), jsxs: (t, p) => ({ type: t, props: p ?? {} }), Fragment: "Fragment" };
    }
    if (id === "react-native") {
      return {
        Image: "Image",
        Platform: { OS: "ios" },
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        ExternalLink: "ExternalLink",
        Icon: "Icon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../runtime") {
      return {
        NodeKeyContext: { _default: "" },
        useUiRuntime: () => zhRuntime,
        useRuntimeTypography: () => ({ contentFontSize: 15, contentLineHeight: 21, codeFontSize: 12, codeLineHeight: 19, uiScale: 1, contentScale: 1, codeScale: 1 }),
        usePersistedState: (_id, init) => [init, () => {}],
        propsKey: (v) => String(JSON.stringify(v)?.length ?? 0),
        toneColor: () => "#fafafa",
      };
    }
    if (id === "../typography") {
      return { Text: "Text", TextInput: "TextInput", TypographyProvider: "TypographyProvider" };
    }
    if (id === "../node-renderer") {
      return { ErrorLine: ({ message }) => ({ type: "ErrorLine", props: { children: message } }) };
    }
    if (id === "../markdown") {
      return { InlineMarkdown: ({ text }) => ({ type: "InlineMarkdown", props: { children: text } }) };
    }
    if (id === "../loaders") {
      return {
        useProjectRpc: () => ({
          changes: async () => ({ ok: false, message: "noop" }),
          commits: async () => ({ ok: false, message: "noop" }),
          pullRequest: async () => ({ ok: false, message: "noop" }),
          threads: async () => ({ ok: false, message: "noop" }),
          environments: async () => ({ ok: false, message: "noop" }),
        }),
      };
    }
    if (id === "./feedback") {
      return { useItemFeedback: () => ({ fields: (_i, orig) => orig, controls: (_i, _l, _o, lead) => lead ?? null }) };
    }
    if (id === "./content") {
      return { LoadedImageView: () => null };
    }
    if (id === "./data") {
      return { Diff: () => null };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let Findings;
  let Dependencies;
  let Pipeline;
  let Tests;
  let Changes;
  let PullRequest;
  let Threads;
  let Environments;
  let Acceptance;
  let Transcript;
  let Provenance;
  try {
    ({ Findings, Dependencies, Pipeline, Tests } = require(devPath));
    ({ Changes, PullRequest, Threads, Environments, Acceptance, Transcript, Provenance } = require(projectPath));
  } finally {
    Module._load = originalLoad;
  }

  function renderText(fn, props, seededStates = []) {
    stateValues = seededStates;
    stateCursor = 0;
    const tree = fn(props);
    const out = [];
    function walk(node) {
      if (node == null || typeof node === "boolean") return;
      if (typeof node === "string" || typeof node === "number") {
        out.push(String(node));
        return;
      }
      if (Array.isArray(node)) {
        for (const x of node) walk(x);
        return;
      }
      if (typeof node === "object") {
        if (typeof node.type === "function") {
          walk(node.type(node.props ?? {}));
          return;
        }
        if (node.props?.children !== undefined) walk(node.props.children);
      }
    }
    walk(tree);
    return out.join(" | ");
  }

  // 1. Findings: localized severity + localized statusSentence (no "LOW" or "Fixed by its owner").
  const findingsTxt = renderText(Findings, {
    props: { items: [{ severity: "low", title: "测试项", status: "fixed" }] },
  });
  assert.ok(findingsTxt.includes("低") && findingsTxt.includes("尚待复审确认"), findingsTxt);
  assert.ok(!findingsTxt.includes("LOW") && !findingsTxt.includes("Fixed by its owner"), findingsTxt);

  // 2. Dependencies: localized group header including prerelease (no "other updates" / "prerelease").
  const depsTxt = renderText(Dependencies, {
    props: {
      report: [
        { name: "a", current: "1.0.0", latest: "2.0.0" },
        { name: "b", current: "1.0.0-rc.1", latest: "1.0.0-rc.2" },
        { name: "c", current: "foo", latest: "bar" },
      ],
    },
  });
  assert.ok(
    depsTxt.includes("大版本更新（1）") && depsTxt.includes("预发布更新（1）") && depsTxt.includes("其他更新（1）"),
    depsTxt,
  );
  assert.ok(!depsTxt.includes("updates (") && !depsTxt.includes("prerelease"), depsTxt);

  // 3. Pipeline & Tests localized counts.
  const pipeTxt = renderText(Pipeline, { props: { run: [{ name: "构建", status: "success" }] } });
  assert.ok(pipeTxt.includes("流水线") && pipeTxt.includes("1 项通过"), pipeTxt);
  const testsTxt = renderText(Tests, { props: { results: [{ name: "单测", status: "passed" }] } });
  assert.ok(testsTxt.includes("测试结果") && testsTxt.includes("1 项通过"), testsTxt);

  // 4. Changes / PullRequest / Threads / Environments / Transcript / Provenance localized statuses.
  const changesTxt = renderText(
    Changes,
    { props: {} },
    [
      {
        ok: true,
        scope: { kind: "branch", branch: "feat/x", base: "main", head: "abc1234", onBase: false },
        files: [{ path: "a.ts", additions: 3, deletions: 1, status: "M" }],
        patches: [],
      },
      null,
      null,
    ],
  );
  assert.ok(changesTxt.includes("feat/x 对比 main（含未提交改动）") && !changesTxt.includes("incl. uncommitted"), changesTxt);

  const prTxt = renderText(
    PullRequest,
    { props: {} },
    [
      {
        ok: true,
        branch: "feat/x",
        pullRequest: {
          number: 42,
          title: "优化",
          url: "https://example.com/pr/42",
          state: "open",
          headRef: "feat/x",
          baseRef: "main",
          checks: { state: "success", passed: 6, failed: 0, pending: 0 },
          review: { state: "approved" },
        },
      },
    ],
  );
  assert.ok(prTxt.includes("打开中") && prTxt.includes("检查：6 项通过") && prTxt.includes("评审：已批准"), prTxt);
  assert.ok(!prTxt.includes("Checks:") && !prTxt.includes("Review:"), prTxt);

  const threadsTxt = renderText(
    Threads,
    { props: {} },
    [
      {
        ok: true,
        threads: [
          { id: "t1", found: true, title: "子任务1", status: "idle", needsInput: false, archived: false },
          { id: "t2", found: true, title: "子任务2", status: "active", needsInput: false, archived: false },
        ],
      },
    ],
  );
  assert.ok(threadsTxt.includes("空闲") && threadsTxt.includes("运行中") && !threadsTxt.includes("Idle") && !threadsTxt.includes("Running"), threadsTxt);

  const prTxt2 = renderText(
    PullRequest,
    { props: {} },
    [
      {
        ok: true,
        branch: "feat/y",
        pullRequest: {
          number: 43,
          title: "审查",
          url: "https://example.com/pr/43",
          state: "draft",
          headRef: "feat/y",
          baseRef: "main",
          checks: { state: "pending", passed: 1, failed: 0, pending: 2 },
          review: { state: "review_required" },
        },
      },
    ],
  );
  assert.ok(prTxt2.includes("草稿") && prTxt2.includes("评审：需要评审") && !prTxt2.includes("review_required"), prTxt2);

  const envTxt = renderText(
    Environments,
    undefined,
    [
      {
        ok: true,
        environments: [
          { id: "e1", name: "main", branch: "main", kind: "managed-worktree", path: "/repo", threadCounts: { live: 1 } },
        ],
      },
    ],
  );
  assert.ok(envTxt.includes("托管工作树") && envTxt.includes("1 个活跃会话") && !envTxt.includes("managed-worktree") && !envTxt.includes("1 active"), envTxt);

  const trTxt = renderText(Transcript, {
    props: { tracks: [{ name: "参考", text: "hello world" }, { name: "识别", text: "hello world" }] },
  });
  assert.ok(trTxt.includes("参考轨") && trTxt.includes("无错误") && !trTxt.includes("Reference") && !trTxt.includes("no errors"), trTxt);

  const provTxt = renderText(Provenance, {
    props: {
      stages: [{ name: "构建", status: "passed", duration: "300ms", facts: { branch: "main" } }],
      expected: { branch: "dev" },
    },
  });
  assert.ok(
    provTxt.includes("共 1 个阶段") &&
      provTxt.includes("已完成") &&
      provTxt.includes("<1s") &&
      provTxt.includes("期望 branch 为 dev") &&
      !provTxt.includes("expected branch"),
    provTxt,
  );

  // 5. Acceptance semantic fidelity (Codex 3 edge cases + verified by + claimed by).
  const accTxt = renderText(Acceptance, {
    props: {
      criteria: [
        { name: "C1", status: "blocked", needs: "请连接设备" },
        { name: "C2", status: "failed", needs: "请上传报告" },
        { name: "C3", status: "needs you" },
        { name: "C4", status: "passed", by: "Codex" },
        { name: "C5", status: "claimed", by: "owner" },
      ],
    },
  });
  assert.ok(accTxt.includes("已阻塞，需你处理：请连接设备"), `C1 lost needs detail: ${accTxt}`);
  assert.ok(accTxt.includes("未通过"), `C2 failed must NOT be downgraded to needs: ${accTxt}`);
  assert.ok(accTxt.includes("已阻塞，需你处理 | ") || accTxt.includes("已阻塞，需你处理"), `C3 empty-string needs must stay visible: ${accTxt}`);
  assert.ok(accTxt.includes("已由 Codex 验证"), `C4 by lost: ${accTxt}`);
  assert.ok(accTxt.includes("仅自称（owner），未经独立核验"), `C5 claimed by lost: ${accTxt}`);

  delete require.cache[devPath];
  delete require.cache[projectPath];
});

test("P2-1: explicit initialSection takes priority over stale pendingGenUiSection and consumes it", () => {
  const rt = createMiniReactRuntime();
  const originalLoad = Module._load;
  const galleryPath = require.resolve("../client/genui/gallery.tsx");
  const copyPath = require.resolve("../client/genui/console-tab-copy.ts");
  delete require.cache[galleryPath];

  let selectedSection = null;
  Module._load = function load(id, parent, isMain) {
    if (id === "react") return { default: rt.react, ...rt.react };
    if (id === "react/jsx-runtime") {
      return { jsx: (t, p) => ({ type: t, props: p ?? {} }), jsxs: (t, p) => ({ type: t, props: p ?? {} }), Fragment: "Fragment" };
    }
    if (id === "react-native") {
      return { Pressable: "Pressable", StyleSheet: { hairlineWidth: 1, create: (s) => s }, Text: "Text", View: "View" };
    }
    if (id === "@getpaseo/plugin/client") {
      return { useRpc: () => async () => ({ names: [] }) };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        ScrollView: "ScrollView",
        SettingsSection: ({ children }) => ({ type: "SettingsSection", props: { children } }),
        SettingsCard: ({ children }) => ({ type: "SettingsCard", props: { children } }),
        SettingsAction: () => null,
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../console-ui") {
      return {
        SegmentedControl: (props) => {
          selectedSection = props.value;
          return { type: "SegmentedControl", props };
        },
      };
    }
    if (id === "../use-locale") return { useCurrentLocale: () => "zh-CN" };
    if (id === "./settings") return { GenUiSettingsContent: () => null };
    if (id === "./live-ui") return { SpecBlockView: () => null };
    return originalLoad.call(this, id, parent, isMain);
  };

  let GenUiConsoleTab;
  let copyMod;
  try {
    ({ GenUiConsoleTab } = require(galleryPath));
    copyMod = require(copyPath);
  } finally {
    Module._load = originalLoad;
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
      accentForeground: "#101011",
      statusDanger: "#d8847b",
    },
  };

  copyMod.resetGenUiSectionRequestsForTests();
  copyMod.requestGenUiSection("playground");

  rt.render("explicit-initial", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {}, initialSection: "gallery" },
  });
  assert.equal(selectedSection, "gallery", "explicit initialSection must override stale pending section");

  // Pending request was consumed, so a subsequent default mount lands on settings.
  rt.render("plain-next", {
    type: GenUiConsoleTab,
    props: { theme, compact: true, platform: "ios", playAudio: async () => {} },
  });
  assert.equal(selectedSection, "settings", "consumed pending request must not leak to later default mounts");

  delete require.cache[galleryPath];
});

test("zh-CN gallery completeness: CalendarHeatmap, Entity, ImageSearch, Json, Board, and ErrorLines render localized Chinese", () => {
  const originalLoad = Module._load;
  const paths = [
    "../client/genui/components/data.tsx",
    "../client/genui/components/content.tsx",
    "../client/genui/components/media.tsx",
    "../client/genui/components/dev.tsx",
    "../client/genui/components/widgets.tsx",
    "../client/genui/components/inputs.tsx",
  ].map((p) => require.resolve(p));
  for (const p of paths) delete require.cache[p];

  const theme = {
    colors: {
      surface0: "#101011",
      surface1: "#1c1c1f",
      surface2: "#26262a",
      border: "#2e2e33",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "#8ba4ff",
      accentForeground: "#101011",
      statusSuccess: "#6cb17b",
      statusWarning: "#d8b47b",
      statusDanger: "#d8847b",
    },
  };

  const zhRuntime = {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    readText: null,
    loadAudio: null,
    playAudio: null,
    answer: null,
    dismiss() {},
    queue: [],
    setQueued() {},
    queued: () => null,
    superseded: false,
    ephemeral: true,
    locale: "zh-CN",
    agentId: null,
    blockKey: null,
    theme,
    compact: true,
    platform: "ios",
  };

  const fakeReact = {
    createContext: (d) => ({ _default: d }),
    useContext: () => "",
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    Fragment: "Fragment",
  };

  Module._load = function load(id, parent, isMain) {
    if (id === "react") return { default: fakeReact, ...fakeReact };
    if (id === "react/jsx-runtime") {
      return { jsx: (t, p) => ({ type: t, props: p ?? {} }), jsxs: (t, p) => ({ type: t, props: p ?? {} }), Fragment: "Fragment" };
    }
    if (id === "react-native") {
      return {
        Image: "Image",
        Platform: { OS: "ios" },
        Pressable: "Pressable",
        ScrollView: "ScrollView",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
        Text: "Text",
        View: "View",
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return {
        CheckBox: "CheckBox",
        ExternalLink: "ExternalLink",
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "ModalContent" }),
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (id === "../../use-locale") return { useCurrentLocale: () => "zh-CN" };
    if (id === "../../use-app-active") return { useAppActive: () => false };
    if (id === "../runtime") {
      return {
        NodeKeyContext: { _default: "" },
        CardDepthContext: { _default: 0 },
        InTableContext: { _default: false },
        useUiRuntime: () => zhRuntime,
        useRuntimeTypography: () => ({ contentFontSize: 15, contentLineHeight: 21, codeFontSize: 12, codeLineHeight: 19, uiScale: 1, contentScale: 1, codeScale: 1 }),
        usePersistedState: (_id, init) => [init, () => {}],
        propsKey: (v) => String(JSON.stringify(v)?.length ?? 0),
        toneColor: () => "#fafafa",
        toneMutedColor: () => "#a1a1aa",
      };
    }
    if (id === "../typography") {
      return { Text: "Text", TextInput: "TextInput", TypographyProvider: "TypographyProvider" };
    }
    if (id === "../loaders") {
      return {
        useGeocodePlace: () => null,
        useImageSearch: () => null,
        useMapTileLoader: () => async () => ({ ok: false }),
      };
    }
    if (id === "../node-renderer") {
      return {
        ErrorLine: ({ message }) => ({ type: "ErrorLine", props: { children: message } }),
        RenderNode: () => null,
        RenderNodes: () => null,
      };
    }
    if (id === "../markdown") {
      return {
        InlineMarkdown: ({ text }) => ({ type: "InlineMarkdown", props: { children: text } }),
        MarkdownText: ({ text }) => ({ type: "MarkdownText", props: { children: text } }),
      };
    }
    if (id === "./image-lightbox") return { ImageLightbox: () => null };
    if (id === "./feedback") {
      return { useItemFeedback: () => ({ fields: (_i, orig) => orig, controls: () => null }) };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let CalendarHeatmap;
  let Chart;
  let Entity;
  let KeyValue;
  let ImageSearch;
  let Json;
  let Board;
  let Slider;
  try {
    ({ CalendarHeatmap, Chart } = require(paths[0]));
    ({ Entity, KeyValue } = require(paths[1]));
    ({ ImageSearch } = require(paths[2]));
    ({ Json } = require(paths[3]));
    ({ Board } = require(paths[4]));
    ({ Slider } = require(paths[5]));
  } finally {
    Module._load = originalLoad;
  }

  function textOf(node, out = []) {
    if (node == null || typeof node === "boolean") return out;
    if (typeof node === "string" || typeof node === "number") {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const x of node) textOf(x, out);
      return out;
    }
    if (typeof node === "object") {
      if (typeof node.type === "function") {
        textOf(node.type(node.props ?? {}), out);
        return out;
      }
      if (node.props?.children !== undefined) textOf(node.props.children, out);
    }
    return out;
  }

  const heatmapTxt = textOf(CalendarHeatmap({ props: { days: { "2026-12-01": 3, "2026-12-02": 5 } } })).join(" | ");
  assert.ok(heatmapTxt.includes("活跃度") && heatmapTxt.includes("共 8 次") && heatmapTxt.includes("2 个活跃日") && heatmapTxt.includes("峰值 5"), heatmapTxt);
  assert.ok(!heatmapTxt.includes("Activity") && !heatmapTxt.includes("active days"), heatmapTxt);

  const entityTxt = textOf(Entity({ props: { name: "Paseo", kind: "product" } })).join(" | ");
  assert.ok(entityTxt.includes("产品") && !entityTxt.includes("product"), entityTxt);

  const imgSearchTxt = textOf(ImageSearch({ props: { query: "东京铁塔" } })).join(" | ");
  assert.ok(imgSearchTxt.includes("正在搜索图片「东京铁塔」…") && !imgSearchTxt.includes("Searching photo"), imgSearchTxt);

  const jsonTxt = textOf(Json({ props: { value: { a: 1, b: [10, 20] } } })).join(" | ");
  assert.ok(jsonTxt.includes("2 个键") && jsonTxt.includes("2 项") && !jsonTxt.includes("keys") && !jsonTxt.includes("items"), jsonTxt);

  const boardTxt = textOf(
    Board({
      props: {
        items: [
          { title: "任务1", status: "todo" },
          { title: "任务2", status: "in_progress" },
          { title: "任务3", status: "done" },
        ],
      },
    }),
  ).join(" | ");
  assert.ok(boardTxt.includes("待开始") && boardTxt.includes("进行中") && boardTxt.includes("已完成"), boardTxt);
  assert.ok(!boardTxt.includes("Todo") && !boardTxt.includes("In progress") && !boardTxt.includes("Done"), boardTxt);

  assert.ok(textOf(Slider({ props: {} })).join("").includes("需要绑定 $state"));
  assert.ok(textOf(KeyValue({ props: { pairs: "bad" } })).join("").includes("需要对象或"));
  assert.ok(textOf(Chart({ props: { series: {} } })).join("").includes("数据序列为空"));

  for (const p of paths) delete require.cache[p];
});

test("gallery isolation: listGallery never scans other disabled plugins under PASEO_HOME/plugins", async () => {
  const { listGallery, resetPluginRootCacheForTests } = require("../server/genui/data-source.ts");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-genui-iso-"));
  const foreignGallery = path.join(tmpHome, "plugins", "genui", "rev-1", "checkout", "gallery");
  fs.mkdirSync(foreignGallery, { recursive: true });
  fs.writeFileSync(path.join(foreignGallery, "Card.ui"), 'Card("English foreign card", [])', "utf8");
  fs.writeFileSync(path.join(foreignGallery, "Row.ui"), 'Card("This week", [])', "utf8");
  fs.writeFileSync(
    path.join(tmpHome, "config.json"),
    JSON.stringify({ plugins: { genui: { path: path.join(tmpHome, "plugins", "genui", "rev-1", "checkout") } } }),
    "utf8",
  );

  const prevHome = process.env.PASEO_HOME;
  try {
    process.env.PASEO_HOME = tmpHome;
    resetPluginRootCacheForTests();
    const names = await listGallery();
    assert.deepEqual(names, [], "must not pull English .ui specs from foreign disabled genui plugin directory");
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    resetPluginRootCacheForTests();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("P1-01/02/03/04 & P2-01/11: Logs/Decision/Transcript survive invalid->valid hook parity, Slider uses measured width, Status localizes not-started, named children guard works", () => {
  const { execFileSync } = require("node:child_process");
  const { compile } = require("../shared/genui/core/index.ts");
  const { hasRenderableGenUiContent } = require("../client/genui/theme.ts");

  // P2-11: named children: [] must be detected as empty shell
  const namedEmptyCard = compile('Card(title: "Summary", children: [])');
  assert.equal(namedEmptyCard.diagnostics.length, 0);
  assert.equal(hasRenderableGenUiContent(namedEmptyCard.program), false, "Card(title:, children: []) must not bypass empty shell guard");
  const namedEmptyRow = compile("Row(children: [])");
  assert.equal(namedEmptyRow.diagnostics.length, 0);
  assert.equal(hasRenderableGenUiContent(namedEmptyRow.program), false, "Row(children: []) must not bypass empty shell guard");
  const namedNonEmptyCard = compile('Card(title: "Summary", children: [Text("ok")])');
  assert.equal(namedNonEmptyCard.diagnostics.length, 0);
  assert.equal(hasRenderableGenUiContent(namedNonEmptyCard.program), true);

  // Strict React-like hook-order & hook-count harness (throws on any conditional hook mismatch)
  function createStrictHookRunner() {
    const fibers = new Map();
    let currentFiber = null;
    const ReactMock = {
      createElement: (type, props, ...children) => ({
        type,
        props: { ...(props || {}), ...(children.length > 0 ? { children: children.length === 1 ? children[0] : children } : {}) },
      }),
      Fragment: "Fragment",
      useState(init) {
        const idx = currentFiber.cursor++;
        currentFiber.trace.push("useState");
        if (!(idx in currentFiber.slots)) {
          currentFiber.slots[idx] = typeof init === "function" ? init() : init;
        }
        const f = currentFiber;
        return [
          f.slots[idx],
          (next) => {
            f.slots[idx] = typeof next === "function" ? next(f.slots[idx]) : next;
          },
        ];
      },
      useMemo(fn, deps) {
        const idx = currentFiber.cursor++;
        currentFiber.trace.push("useMemo");
        const prev = currentFiber.slots[idx];
        const same = prev && prev.deps && deps && prev.deps.length === deps.length && prev.deps.every((v, i) => Object.is(v, deps[i]));
        if (same) return prev.value;
        const value = fn();
        currentFiber.slots[idx] = { deps, value };
        return value;
      },
      useRef(init) {
        const idx = currentFiber.cursor++;
        currentFiber.trace.push("useRef");
        if (!(idx in currentFiber.slots)) currentFiber.slots[idx] = { current: init };
        return currentFiber.slots[idx];
      },
      useCallback(fn) {
        const idx = currentFiber.cursor++;
        currentFiber.trace.push("useCallback");
        currentFiber.slots[idx] = fn;
        return fn;
      },
      useEffect() {
        currentFiber.cursor++;
        currentFiber.trace.push("useEffect");
      },
    };
    const render = (slotId, Component, props) => {
      let fiber = fibers.get(slotId);
      if (!fiber) {
        fiber = { slots: [], expectedTrace: null, cursor: 0, trace: [] };
        fibers.set(slotId, fiber);
      }
      fiber.cursor = 0;
      fiber.trace = [];
      const prev = currentFiber;
      currentFiber = fiber;
      let out;
      try {
        out = Component(props);
      } finally {
        currentFiber = prev;
      }
      if (fiber.expectedTrace === null) {
        fiber.expectedTrace = [...fiber.trace];
      } else {
        assert.deepEqual(
          fiber.trace,
          fiber.expectedTrace,
          `Rendered different hooks in ${slotId}: ${fiber.expectedTrace.join(",")} -> ${fiber.trace.join(",")}`,
        );
      }
      return out;
    };
    return { ReactMock, render };
  }

  const runner = createStrictHookRunner();
  const sliderWrites = [];
  const runtimeState = {
    theme: {
      colors: {
        foreground: "#fff",
        foregroundMuted: "#999",
        border: "#333",
        surface1: "#111",
        surface2: "#222",
        accent: "#fc0",
        accentForeground: "#000",
        statusSuccess: "#0f0",
        statusWarning: "#fa0",
        statusDanger: "#f00",
      },
    },
    locale: "zh-CN",
    compact: false,
    ephemeral: true,
    blockKey: null,
    agentId: null,
    run: async () => {},
    setValue: (name, val) => sliderWrites.push({ name, val }),
    openFile: undefined,
    loadAudio: undefined,
    playAudio: undefined,
  };

  const targetPaths = [
    require.resolve("../client/genui/components/dev.tsx"),
    require.resolve("../client/genui/components/widgets.tsx"),
    require.resolve("../client/genui/components/project.tsx"),
    require.resolve("../client/genui/components/inputs.tsx"),
  ];
  for (const p of targetPaths) delete require.cache[p];

  const originalLoad = Module._load;
  Module._load = function (id, parent, isMain) {
    if (id === "react") return runner.ReactMock;
    if (id === "react/jsx-runtime") {
      return {
        jsx: (t, p, k) => ({ type: t, props: p, key: k }),
        jsxs: (t, p, k) => ({ type: t, props: p, key: k }),
        Fragment: "Fragment",
      };
    }
    if (id === "react-native") {
      return {
        View: "View",
        Text: "Text",
        Pressable: "Pressable",
        TextInput: "TextInput",
        StyleSheet: { hairlineWidth: 1, create: (s) => s },
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return { Icon: "Icon", ExternalLink: "ExternalLink", ScrollView: "ScrollView" };
    }
    if (id === "../runtime") {
      return {
        useUiRuntime: () => runtimeState,
        useRuntimeTypography: () => ({ contentFontSize: 15, contentLineHeight: 21, codeFontSize: 12, codeLineHeight: 19, uiScale: 1, contentScale: 1, codeScale: 1 }),
        propsKey: (v) => JSON.stringify(v ?? null),
        toneColor: () => "#fff",
        usePersistedState: (_id, init) => runner.ReactMock.useState(init),
      };
    }
    if (id === "../typography") {
      return { Text: "Text", TextInput: "TextInput", TypographyProvider: "TypographyProvider" };
    }
    if (id === "../loaders") return { useProjectRpc: () => ({}) };
    if (id === "../node-renderer") {
      return {
        ErrorLine: ({ message }) => ({ type: "ErrorLine", props: { children: message } }),
        RenderNode: () => null,
        RenderNodes: () => null,
      };
    }
    if (id === "../markdown") {
      return {
        InlineMarkdown: ({ text }) => ({ type: "InlineMarkdown", props: { children: text } }),
        MarkdownText: ({ text }) => ({ type: "MarkdownText", props: { children: text } }),
      };
    }
    if (id === "./feedback") {
      return {
        useItemFeedback: () => {
          runner.ReactMock.useState({});
          return { fields: (_i, orig) => orig, controls: () => null };
        },
      };
    }
    if (id === "./content") return { LoadedImageView: () => null };
    if (id === "./data") return { Diff: () => null };
    if (id === "../../app-active") return { useAppActive: () => true };
    if (id === "../../tokens") return { withAlpha: (c) => c };
    return originalLoad.call(this, id, parent, isMain);
  };

  let Logs, Decision, Status, Transcript, Slider;
  try {
    ({ Logs } = require(targetPaths[0]));
    ({ Decision, Status } = require(targetPaths[1]));
    ({ Transcript } = require(targetPaths[2]));
    ({ Slider } = require(targetPaths[3]));
  } finally {
    Module._load = originalLoad;
  }

  // P1-01: Logs invalid -> valid on same component instance must keep identical hook count
  const logsErr = runner.render("logs-1", Logs, { props: { output: undefined } });
  assert.equal(logsErr.type.name, "ErrorLine");
  const logsOk = runner.render("logs-1", Logs, { props: { output: "INFO ready\nERROR boom" } });
  assert.equal(logsOk.type, "View");

  // P1-02: Decision invalid -> valid on same component instance must keep identical hook count & mount DecisionBody cleanly
  const decErr = runner.render("decision-1", Decision, { props: { options: [], criteria: undefined } });
  assert.equal(decErr.type.name, "ErrorLine");
  const decOk = runner.render("decision-1", Decision, {
    props: {
      options: [{ name: "A", scores: [5, 3] }, { name: "B", scores: [3, 5] }],
      criteria: ["性能", "成本"],
    },
  });
  assert.equal(typeof decOk.type, "function");
  const decBody = runner.render("decision-body-1", decOk.type, decOk.props);
  assert.equal(decBody.type, "View");

  // P1-03: Transcript invalid -> valid on same component instance must keep identical hook count
  const trErr = runner.render("transcript-1", Transcript, { props: { tracks: undefined } });
  assert.equal(trErr.type.name, "ErrorLine");
  const trOk = runner.render("transcript-1", Transcript, {
    props: { tracks: [{ name: "Ref", text: "hello world" }, { name: "Hyp", text: "hello word" }] },
  });
  assert.equal(trOk.type, "View");

  // P1-04: Slider measures track width via onLayout instead of hardcoding / 200 (and supports drag via responder)
  const sliderTree = runner.render("slider-1", Slider, {
    props: { value: { kind: "binding", name: "fps", value: 30 }, min: 0, max: 100, step: 10 },
  });
  const candidates = [];
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === "View" || node.type === "Pressable") candidates.push(node);
    if (node.props?.children) walk(node.props.children);
  })(sliderTree);
  const track = candidates.find((n) => typeof n.props?.onLayout === "function");
  assert.ok(track, "Slider track must attach onLayout");
  const triggerTouch = (x) => {
    if (typeof track.props.onResponderGrant === "function") {
      track.props.onResponderGrant({ nativeEvent: { locationX: x } });
    } else {
      track.props.onPress({ nativeEvent: { locationX: x }, currentTarget: null });
    }
  };
  // Before layout, width is 0 -> touch must not silently write bogus /200 value
  triggerTouch(100);
  assert.equal(sliderWrites.length, 0, "Slider must not write bogus value before track width is measured");
  // After layout reports 500px wide track: x=100 is 20%, drag x=400 is 80%
  track.props.onLayout({ nativeEvent: { layout: { width: 500 } } });
  triggerTouch(100);
  if (typeof track.props.onResponderMove === "function") {
    track.props.onResponderMove({ nativeEvent: { locationX: 400 } });
  } else {
    triggerTouch(400);
  }
  assert.deepEqual(sliderWrites, [
    { name: "fps", val: 20 },
    { name: "fps", val: 80 },
  ]);

  // P2-01: Status localizes "not-started" (planned/todo alias) to Chinese "未开始"
  const statusTree = runner.render("status-1", Status, {
    props: { items: [{ name: "待办项", status: "planned" }] },
  });
  const texts = [];
  (function collectText(node) {
    if (node == null || typeof node === "boolean") return;
    if (typeof node === "string" || typeof node === "number") { texts.push(String(node)); return; }
    if (Array.isArray(node)) { node.forEach(collectText); return; }
    if (typeof node === "object" && node.props?.children !== undefined) collectText(node.props.children);
  })(statusTree);
  assert.ok(texts.join(" ").includes("未开始"), `expected 未开始, got ${texts.join(" ")}`);
  assert.ok(!texts.join(" ").includes("Not started"), `unexpected English fallback: ${texts.join(" ")}`);

  for (const p of targetPaths) delete require.cache[p];
  void execFileSync;
});

test("P1-05/06 & P2-07/08/09: project.ts includes branch uncommitted/untracked/unborn/renames, refuses fake demo fallback without cwd, reads paseo.parent-agent-id, counts all workspace threads", async () => {
  const { execFileSync } = require("node:child_process");
  const {
    readProjectChanges,
    readProjectCommits,
    readProjectEnvironment,
    readProjectEnvironments,
    readProjectPullRequest,
    readProjectThreads,
  } = require("../server/genui/project.ts");

  // P1-06: Missing cwd / unbound workspace must return failure("no-environment"), never demo data
  const emptyPaseo = {
    agents: {
      list: async () => ({
        entries: [{ agent: { id: "real-unbound", workspaceId: null, status: "idle", updatedAt: new Date().toISOString() } }],
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-other",
            projectId: "proj-other",
            title: "Other Repo",
            workspaceKind: "checkout",
            workspaceDirectory: "/tmp",
            projectKind: "git",
          },
        ],
      }),
    },
  };
  const chNoEnv = await readProjectChanges(emptyPaseo, "real-unbound", null, null);
  assert.equal(chNoEnv.ok, false);
  assert.equal(chNoEnv.reason, "no-environment");
  const cmNoEnv = await readProjectCommits(emptyPaseo, "real-unbound");
  assert.equal(cmNoEnv.ok, false);
  assert.equal(cmNoEnv.reason, "no-environment");
  const prNoEnv = await readProjectPullRequest(emptyPaseo, "real-unbound", { kind: "branch" });
  assert.equal(prNoEnv.ok, false);
  assert.equal(prNoEnv.reason, "no-environment");
  const envNoEnv = await readProjectEnvironments(emptyPaseo, "real-unbound", false);
  assert.equal(envNoEnv.ok, false);
  assert.equal(envNoEnv.reason, "no-environment");
  const fakeEnvDetail = await readProjectEnvironment(emptyPaseo, "real-unbound", "env_main");
  assert.equal(fakeEnvDetail.ok, false);
  assert.equal(fakeEnvDetail.reason, "not-found");

  // P2-07 & P2-08: paseo.parent-agent-id subthreads filtering & full-set threadCounts with threadsTruncated
  const nowIso = new Date().toISOString();
  const manyAgents = [];
  for (let i = 0; i < 7; i += 1) {
    manyAgents.push({
      agent: {
        id: `a-${i}`,
        title: `Agent ${i}`,
        workspaceId: "ws-1",
        status: i === 6 ? "running" : "idle",
        requiresAttention: i === 5,
        attentionReason: i === 5 ? "permission" : null,
        archivedAt: null,
        provider: "dsh",
        updatedAt: new Date(Date.now() - i * 1000).toISOString(),
        labels: i === 1 ? { "paseo.parent-agent-id": "a-0" } : {},
      },
    });
  }
  const multiPaseo = {
    agents: {
      list: async () => ({ entries: manyAgents }),
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-1",
            projectId: "proj-1",
            title: "Main WS",
            workspaceKind: "checkout",
            workspaceDirectory: null,
            projectKind: "git",
          },
        ],
      }),
    },
  };
  const subthreads = await readProjectThreads(multiPaseo, "a-0", null);
  assert.equal(subthreads.ok, true);
  assert.deepEqual(
    subthreads.threads.map((t) => t.id),
    ["a-1"],
    "Threads() with ids=null must return only true subthreads matching paseo.parent-agent-id",
  );
  const envs = await readProjectEnvironments(multiPaseo, "a-0", false);
  assert.equal(envs.ok, true);
  assert.equal(envs.threadsTruncated, true, "threadsTruncated must be true when >5 agents exist");
  assert.equal(envs.environments[0].threads.length, 5);
  assert.equal(envs.environments[0].threadCounts.total, 7);
  assert.equal(envs.environments[0].threadCounts.live, 7);
  assert.equal(envs.environments[0].threadCounts.running, 1, "running count must include agent beyond top-5 slice");
  assert.equal(envs.environments[0].threadCounts.needsInput, 1, "needsInput count must include agent beyond top-5 slice");
  assert.equal(
    envs.environments[0].threads.find((t) => t.id === "a-1")?.subthread,
    true,
    "EnvironmentThread.subthread must detect paseo.parent-agent-id",
  );

  // Paseo 0.22.0+: projectless workspaces (projectId: null) must not leak other projectless workspaces
  const projectlessPaseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "a-solo", workspaceId: "ws-solo-1", status: "idle", updatedAt: nowIso } },
        ],
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-solo-1",
            projectId: null,
            title: "Managed Dir 1",
            workspaceKind: "directory",
            workspaceDirectory: null,
            projectKind: null,
          },
          {
            id: "ws-solo-2",
            projectId: null,
            title: "Managed Dir 2",
            workspaceKind: "directory",
            workspaceDirectory: null,
            projectKind: null,
          },
        ],
      }),
    },
  };
  const projectlessEnvs = await readProjectEnvironments(projectlessPaseo, "a-solo", false);
  assert.equal(projectlessEnvs.ok, true);
  assert.deepEqual(
    projectlessEnvs.environments.map((e) => e.id),
    ["ws-solo-1"],
    "projectless workspace (projectId=null) must only return itself",
  );
  assert.equal(projectlessEnvs.environments[0].git, false);

  // P1-05 & P2-09: Real git repo verifying unborn, feature branch uncommitted + untracked + rename
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-genui-git-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  const repoPaseo = {
    agents: {
      list: async () => ({
        entries: [{ agent: { id: "real-git-agent", workspaceId: "ws-git", status: "idle", updatedAt: nowIso } }],
      }),
      ref: () => ({
        current: () => ({ cwd: repoDir }),
        refetch: async () => ({ cwd: repoDir }),
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-git",
            projectId: "proj-git",
            title: "Git Repo",
            workspaceKind: "checkout",
            workspaceDirectory: repoDir,
            projectKind: "git",
          },
        ],
      }),
    },
  };

  try {
    git("init", "-b", "main");
    fs.writeFileSync(path.join(repoDir, "staged.txt"), "hello staged\n", "utf8");
    git("add", "staged.txt");
    fs.writeFileSync(path.join(repoDir, "brand-new.txt"), "untracked line 1\nuntracked line 2\n", "utf8");

    // 1. Unborn repo: must succeed with scope.unborn=true and include both staged and untracked
    const unbornChanges = await readProjectChanges(repoPaseo, "real-git-agent", null, null);
    assert.equal(unbornChanges.ok, true, `unborn failed: ${JSON.stringify(unbornChanges)}`);
    assert.equal(unbornChanges.scope.kind, "uncommitted");
    assert.equal(unbornChanges.scope.unborn, true);
    assert.ok(unbornChanges.files.some((f) => f.path === "staged.txt" && !f.untracked));
    assert.ok(unbornChanges.files.some((f) => f.path === "brand-new.txt" && f.untracked && f.additions === 2));
    assert.ok(unbornChanges.patches.some((p) => p.path === "brand-new.txt" && p.patch.includes("+untracked line 1")));

    // 2. Initial commit on main, then branch feat/demo with rename + uncommitted tracked edit + untracked file
    fs.writeFileSync(path.join(repoDir, "old name.txt"), "line one\nline two\nline three\nline four\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "tracked.txt"), "base line\n", "utf8");
    git("add", ".");
    git("commit", "-m", "initial commit");
    git("checkout", "-b", "feat/demo");
    git("mv", "old name.txt", "new name.txt");
    fs.appendFileSync(path.join(repoDir, "new name.txt"), "line five\n", "utf8");
    git("commit", "-am", "rename with edit");
    fs.writeFileSync(path.join(repoDir, "tracked.txt"), "base line\nworking tree edit\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "untracked-feat.txt"), "fresh untracked\n", "utf8");

    const branchChanges = await readProjectChanges(repoPaseo, "real-git-agent", null, null);
    assert.equal(branchChanges.ok, true);
    assert.equal(branchChanges.scope.kind, "branch");
    assert.equal(branchChanges.scope.onBase, false);

    const renamed = branchChanges.files.find((f) => f.path === "new name.txt");
    assert.ok(renamed, `expected renamed file, got ${JSON.stringify(branchChanges.files)}`);
    assert.equal(renamed.kind, "renamed");
    assert.equal(renamed.previousPath, "old name.txt");
    assert.ok(branchChanges.patches.some((p) => p.path === "new name.txt"), "renamed file must match its patch");

    const dirtyTracked = branchChanges.files.find((f) => f.path === "tracked.txt");
    assert.ok(dirtyTracked, "non-base branch Changes() must include uncommitted working-tree edits");
    assert.equal(dirtyTracked.untracked, false);

    const untrackedFeat = branchChanges.files.find((f) => f.path === "untracked-feat.txt");
    assert.ok(untrackedFeat, "non-base branch Changes() must include untracked files");
    assert.equal(untrackedFeat.untracked, true);
    assert.equal(untrackedFeat.additions, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("P2-10: contributeGenUiServer with registerLifecycleHooks=true also registers agent.turn.before", () => {
  const fake = createFakeServer();
  contributeGenUiServer(fake.server, { registerLifecycleHooks: true });
  const hookNames = fake.hooks.map((h) => h.name);
  assert.ok(hookNames.includes("agent.turn.before"), `expected agent.turn.before in ${hookNames.join(",")}`);
  assert.ok(hookNames.includes("agent.turn.after"));
  assert.ok(hookNames.includes("agent.permission.before"));
});

test("GenUI prompt pruning: compact default strips 5 unused modules (~69% smaller), toggles re-enable each, legacy settings parse cleanly, and applySessionOpen deduplicates against base systemPrompt", async () => {
  const {
    buildFullInstructions,
    buildGenUiInstructions,
    estimateGenUiPromptStats,
  } = require("../shared/genui/instructions.ts");
  const { GENUI_SETTINGS_DEFAULTS, genuiSettings } = require("../shared/genui/settings.ts");

  // 1. Legacy persisted object missing new keys parses to compact + 5 modules disabled
  const parsedLegacy = genuiSettings.schema.parse({
    autoInstructions: true,
    autoRepair: true,
    webLookups: true,
    extraFolders: "",
  });
  assert.equal(parsedLegacy.promptProfile, "compact");
  assert.equal(parsedLegacy.includeMedia, false);
  assert.equal(parsedLegacy.includeWidgets, false);
  assert.equal(parsedLegacy.includeMultimodalEvidence, false);
  assert.equal(parsedLegacy.includeHtmlApp, false);
  assert.equal(parsedLegacy.includeDraft, false);
  assert.equal(GENUI_SETTINGS_DEFAULTS.promptProfile, "compact");

  // 2. Default compact instructions omit all 5 dropped modules while retaining core & Acceptance
  const compact = buildGenUiInstructions();
  const compactStats = estimateGenUiPromptStats();
  assert.ok(compact.includes(GENUI_MARKER));
  assert.ok(compactStats.chars < 6500, `compact should stay compact, got ${compactStats.chars}`);
  assert.ok(compactStats.savedPercent >= 65, `expected >=65% savings, got ${compactStats.savedPercent}%`);
  for (const dropped of [
    "Map(",
    "ImageSearch(",
    "Gallery(",
    "Hotspots(",
    "Timer(",
    "Quiz(",
    "Flashcards(",
    "Walkthrough(",
    "Transcript(",
    "Compare(",
    "Provenance(",
    "Draft(",
    "```app",
  ]) {
    assert.equal(compact.includes(dropped), false, `compact default must exclude ${dropped}`);
  }
  for (const kept of ["Card(", "Table(", "Findings(", "Changes(", "Acceptance(", "Decision(", "Plan(", "Diagram("]) {
    assert.equal(compact.includes(kept), true, `compact default must keep ${kept}`);
  }

  // 3. Each module toggle restores its components cleanly
  assert.ok(buildGenUiInstructions({ includeMedia: true }).includes("Map("));
  assert.ok(buildGenUiInstructions({ includeWidgets: true }).includes("Timer("));
  assert.ok(buildGenUiInstructions({ includeMultimodalEvidence: true }).includes("Transcript("));
  assert.ok(buildGenUiInstructions({ includeHtmlApp: true }).includes("```app"));
  assert.ok(buildGenUiInstructions({ includeDraft: true }).includes("Draft("));

  // 4. Minimal and full presets behave as expected
  const minimalStats = estimateGenUiPromptStats({ profile: "minimal" });
  assert.ok(minimalStats.chars < 2600 && minimalStats.savedPercent >= 85);
  assert.equal(buildGenUiInstructions({ profile: "full", webLookups: true }), buildFullInstructions(true));

  // 5. applySessionOpen checks base systemPrompt for GENUI_MARKER to prevent duplicate injection
  const fake = createFakeServer({
    promptProfile: "compact",
    includeMedia: false,
    includeWidgets: false,
    includeMultimodalEvidence: false,
    includeHtmlApp: false,
    includeDraft: false,
  });
  const handle = contributeGenUiServer(fake.server);
  try {
    const openedOnce = await handle.applySessionOpen({
      agentId: "ag-dedup-1",
      purpose: "turn",
      capabilities: { appendSystemPrompt: true, tools: true },
      systemPrompt: `base\n\n${GENUI_MARKER}\nalready here`,
      appendSystemPrompt: [],
      tools: [],
      env: {},
    });
    assert.equal(openedOnce.appendSystemPrompt?.length ?? 0, 0, "must not duplicate GenUI prompt when base systemPrompt already carries GENUI_MARKER");

    const openedFresh = await handle.applySessionOpen({
      agentId: "ag-dedup-2",
      purpose: "turn",
      capabilities: { appendSystemPrompt: true, tools: true },
      systemPrompt: "plain base prompt",
      appendSystemPrompt: [],
      tools: [],
      env: {},
    });
    assert.equal(openedFresh.appendSystemPrompt?.length, 1);
    assert.ok(openedFresh.appendSystemPrompt[0].includes("# Inline UI (Compact)"));
    assert.equal(openedFresh.appendSystemPrompt[0].includes("Map("), false);
  } finally {
    handle.dispose();
  }
});

test("Table resolveTableLayout sizes CJK prose, badges, paths, and short columns without equal-96px crushing", () => {
  const { resolveTableLayout, visualTextWidth } = require("../shared/genui/logic/table-widths.ts");

  assert.equal(visualTextWidth("abc"), 3);
  assert.equal(visualTextWidth("中文"), 4);
  assert.equal(visualTextWidth("Card 内边距 10px"), 16);

  const badge = (label) => ({ kind: "node", type: "Badge", key: `b:${label}`, props: { text: label } });
  const cols = ["维度", "当前实现与数值", "触发方式", "依据"];
  const rows = [
    ["卡片圆角与轻边框", "外卡 10px / 内层 8px / 徽标 6px；surface1 72% 轻洗底 + hairline 细边；上下外边距 6px", badge("全局生效"), "theme.ts:31-41"],
    ["手机窄屏间距压缩", "Card 内边距 10px（桌面 14px）、子项间距 6px（桌面 10px）；Metric 数值 17px", badge("手机自动"), "theme.ts:143-167"],
    ["窄屏容器自适应", "Row 内小控件保持横排换行，宽块自动竖排；Grid 折 1 列；宽表默认表格可手动切卡片", badge("手机自动"), "layout.tsx:50-115"],
    ["提示词精简档位", "promptProfile = compact（精简核心版，约 5.6 KB / -69%），只精简发给模型的指令", badge("控制台可切"), "settings.ts"],
  ];

  // Mobile narrow viewport (~330px): long prose gets readable ~216px instead of equal 96px,
  // badge and file path stay single-line, and table overflows cleanly for horizontal scroll.
  const mobile = resolveTableLayout(cols, rows, 330, { compact: true });
  assert.equal(mobile.overflow, true);
  assert.equal(mobile.widths.length, 4);
  assert.ok(mobile.widths[0] >= 120 && mobile.widths[0] <= 148, `first col expected 120..148, got ${mobile.widths[0]}`);
  assert.ok(mobile.widths[1] >= 190 && mobile.widths[1] <= 216, `prose col expected 190..216, got ${mobile.widths[1]}`);
  assert.ok(mobile.widths[2] >= 100, `badge col expected >= 100, got ${mobile.widths[2]}`);
  assert.ok(mobile.widths[3] >= 130, `path col expected >= 130, got ${mobile.widths[3]}`);
  assert.equal(mobile.tableWidth, mobile.widths.reduce((a, b) => a + b, 0) + 2);

  // Short 4-column table on mobile fits without unnecessary horizontal overflow.
  const shortMobile = resolveTableLayout(
    ["项", "旧", "新", "差"],
    [["A", "10", "8", "-2"], ["B", "20", "15", "-5"]],
    330,
    { compact: true },
  );
  assert.equal(shortMobile.overflow, false);
  assert.equal(shortMobile.tableWidth, 330);
  assert.equal(shortMobile.widths.reduce((a, b) => a + b, 0), 328);

  // Desktop wide viewport fits the 4-column prose table without overflow and gives prose the widest share.
  const desktop = resolveTableLayout(cols, rows, 760, { compact: false });
  assert.equal(desktop.overflow, false);
  assert.equal(desktop.tableWidth, 760);
  assert.equal(desktop.widths.reduce((a, b) => a + b, 0), 758);
  assert.ok(desktop.widths[1] > desktop.widths[0] && desktop.widths[1] > desktop.widths[3]);

  // Pre-layout (boxWidth=0) and empty-columns guards.
  const preLayout = resolveTableLayout(cols, rows, 0, { compact: true });
  assert.equal(preLayout.tableWidth, 0);
  assert.deepEqual(preLayout.widths, []);
  assert.equal(preLayout.minWidths.length, 4);
  assert.equal(preLayout.overflow, false);

  const emptyCols = resolveTableLayout([], [], 330, { compact: true });
  assert.deepEqual(emptyCols.widths, []);
  assert.equal(emptyCols.overflow, false);

  // Data row alignment in data.tsx uses top alignment (flex-start) rather than center.
  const dataSrc = fs.readFileSync(path.join(__dirname, "../client/genui/components/data.tsx"), "utf8");
  assert.ok(dataSrc.includes('flexDirection: "row", alignItems: "flex-start"'));
  assert.ok(dataSrc.includes("resolveTableLayout(columns, rows, boxWidth, { compact })"));
});
