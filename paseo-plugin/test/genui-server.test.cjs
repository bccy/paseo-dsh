require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  appendGenUiInstructionsToPrompt,
  contributeGenUiServer,
  isRenderUiPermissionName,
} = require("../server/genui/index.ts");
const { GENUI_MARKER } = require("../shared/genui/instructions.ts");
const { REPAIR_MARKER } = require("../shared/genui/fallback.ts");
const { GENUI_BLOCK_KIND } = require("../shared/genui/segment.ts");

function createFakeServer(initialSettings) {
  const hooks = [];
  const handlers = new Map();
  let settingsDef = null;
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
    registerSettings(def) {
      settingsDef = def;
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
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
    registerTunnelProvider() {
      return () => {};
    },
    notifications: {},
  };

  return {
    server,
    hooks,
    handlers,
    getSettingsDef: () => settingsDef,
    setSettings(next) {
      currentSettings = { ...currentSettings, ...next };
      for (const listener of listeners) {
        listener({ status: "ready", revision: "2", values: currentSettings });
      }
    },
  };
}

test("contributeGenUiServer never registers agent.open.before, agent.create.before, or legacy hooks", () => {
  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  try {
    // Default mode registers zero lifecycle hooks (index.server.ts dispatches via existing audited hooks).
    assert.deepEqual(fake.hooks.map((h) => h.name), []);
    assert.equal(fake.getSettingsDef().id, "genui-preferences");

    // All 24 RPC contracts registered
    const expectedRpcs = [
      "genui.load_data",
      "genui.load_image",
      "genui.load_audio",
      "genui.render_markdown",
      "genui.check_ui",
      "genui.ui_examples",
      "genui.gallery_list",
      "genui.gallery_get",
      "genui.gallery_data",
      "genui.gallery_image",
      "genui.gallery_audio",
      "genui.sketch_font",
      "genui.web_image",
      "genui.web_search",
      "genui.web_geocode",
      "genui.web_tile",
      "genui.project_changes",
      "genui.project_patches",
      "genui.project_commits",
      "genui.project_pull_request",
      "genui.project_threads",
      "genui.project_environments",
      "genui.project_environment",
      "genui.append_demo",
      "genui.instructions",
    ];
    for (const name of expectedRpcs) {
      assert.equal(fake.handlers.has(name), true, `missing RPC handler: ${name}`);
    }
  } finally {
    handle.dispose();
  }

  // Opt-in lifecycle hook mode registers turn.before (epoch guard), turn.after, and permission.before via addHook
  const fakeOptIn = createFakeServer();
  const optInHandle = contributeGenUiServer(fakeOptIn.server, { registerLifecycleHooks: true });
  assert.deepEqual(fakeOptIn.hooks.map((h) => h.name), [
    "agent.turn.before",
    "agent.turn.after",
    "agent.permission.before",
  ]);
  assert.equal(fakeOptIn.hooks.some((h) => h.name === "agent.open.before"), false);
  assert.equal(fakeOptIn.hooks.some((h) => h.name === "agent.create.before"), false);
  optInHandle.dispose();
  assert.equal(fakeOptIn.hooks.length, 0, "dispose must unregister all hooks");
});

test("prepareDshSession safely injects BB_THREAD_STORAGE and GenUI instructions without before hooks", async (t) => {
  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  t.after(() => handle.dispose());

  const agentId = `test-genui-${Date.now()}`;
  const prepared = await handle.prepareDshSession({
    agentId,
    systemPrompt: "Base prompt.",
    env: { PASEO_AGENT_ID: agentId },
  });
  t.after(() => {
    if (prepared.storageDir) fs.rmSync(prepared.storageDir, { recursive: true, force: true });
  });

  assert.ok(prepared.storageDir);
  assert.equal(fs.existsSync(prepared.storageDir), true);
  assert.equal(prepared.env.BB_THREAD_STORAGE, prepared.storageDir);
  assert.equal(prepared.env.PASEO_THREAD_STORAGE, prepared.storageDir);
  assert.ok(prepared.systemPrompt.startsWith("Base prompt.\n\n"));
  assert.ok(prepared.systemPrompt.includes(GENUI_MARKER));

  // Idempotent when prompt already contains GENUI_MARKER
  const second = appendGenUiInstructionsToPrompt(prepared.systemPrompt, {
    autoInstructions: true,
    webLookups: true,
    extraFolders: "",
  });
  assert.equal(second, prepared.systemPrompt);

  // Disabled when autoInstructions is false
  fake.setSettings({ autoInstructions: false });
  const disabled = await handle.prepareDshSession({
    agentId,
    systemPrompt: "Plain only.",
    env: {},
  });
  assert.equal(disabled.systemPrompt, "Plain only.");
});

test("handlePermissionBefore auto-allows only render_ui and handleTurnAfter performs one-shot repair", async (t) => {
  assert.equal(isRenderUiPermissionName("mcp__paseo__render_ui"), true);
  assert.equal(isRenderUiPermissionName("paseo.render_ui"), true);
  assert.equal(isRenderUiPermissionName("bash"), false);
  assert.equal(isRenderUiPermissionName("mcp__other__render_ui"), false);

  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  t.after(() => handle.dispose());

  const allowed = [];
  const sent = [];
  let currentTurnId = "t-1";
  let timelineItems = [
    { type: "user_message", text: "Show a card" },
    { type: "assistant_message", text: "Here:\n\n```ui\nCard(\"Broken\", [UnknownWidget()])\n```" },
  ];

  const paseo = {
    agents: {
      ref(id) {
        return {
          current: () => ({ cwd: os.tmpdir() }),
          refresh: async () => ({ agent: { cwd: os.tmpdir() } }),
          respondToPermission: async (req) => allowed.push({ id, ...req }),
          send: async (text, opts) => sent.push({ id, text, opts }),
          timeline: {
            refetch: async () => ({
              entries: timelineItems.map((item) => ({ turnId: currentTurnId, item })),
            }),
            append: async () => {},
          },
        };
      },
    },
  };

  const allowDecision = await handle.handlePermissionBefore(
    { agent: { id: "ag-1" }, request: { id: "perm-1", name: "mcp__paseo__render_ui" } },
    { paseo },
  );
  const otherDecision = await handle.handlePermissionBefore(
    { agent: { id: "ag-1" }, request: { id: "perm-2", name: "bash" } },
    { paseo },
  );
  assert.deepEqual(allowDecision, { type: "allow" });
  assert.equal(otherDecision, undefined);
  assert.deepEqual(allowed, []);

  // First failure triggers one repair request with queue behavior
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null }, turnId: "t-1", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.startsWith(REPAIR_MARKER));
  assert.deepEqual(sent[0].opts, { activeTurnBehavior: "queue" });

  // Second turn whose last user message already starts with REPAIR_MARKER must not loop
  currentTurnId = "t-2";
  timelineItems = [
    { type: "user_message", text: `${REPAIR_MARKER} fix please` },
    { type: "assistant_message", text: "```ui\nCard(\"Still broken\", [UnknownWidget()])\n```" },
  ];
  await handle.handleTurnAfter(
    { agent: { id: "ag-1", parentAgentId: null }, turnId: "t-2", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.equal(sent.length, 1);
});

test("RPC handlers check_ui, render_markdown, load_data, and append_demo execute end-to-end", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-genui-rpc-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, "metrics.json"), JSON.stringify([{ k: "ok", v: 1 }]));

  const fake = createFakeServer();
  const seenContexts = [];
  const handle = contributeGenUiServer(fake.server, {
    onContext: (ctx) => seenContexts.push(ctx),
  });
  t.after(() => handle.dispose());

  const appended = [];
  const paseo = {
    agents: {
      ref(id) {
        return {
          current: () => ({ cwd: workDir }),
          refresh: async () => ({ agent: { cwd: workDir } }),
          timeline: {
            append: async (item) => appended.push({ id, item }),
          },
        };
      },
    },
  };

  const loaded = await fake.handlers.get("genui.load_data")(
    { agentId: "ag-rpc", path: "metrics.json" },
    { paseo },
  );
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.value, [{ k: "ok", v: 1 }]);

  const checked = await fake.handlers.get("genui.check_ui")(
    { agentId: "ag-rpc", spec: 'Card("OK", [Text("Hello")])' },
    { paseo },
  );
  assert.equal(checked.ok, true);

  const md = await fake.handlers.get("genui.render_markdown")(
    { agentId: "ag-rpc", text: 'Summary\n\n```ui\nCard("OK", [Text("Hello")])\n```' },
    { paseo },
  );
  assert.ok(md.markdown.includes("Summary"));
  assert.ok(md.markdown.includes("Hello"));

  const demo = await fake.handlers.get("genui.append_demo")(
    { agentId: "ag-rpc" },
    { paseo },
  );
  assert.equal(demo.appended, true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].item.kind, GENUI_BLOCK_KIND);
  assert.equal(appended[0].item.data.phase, "complete");
  assert.equal(seenContexts.length, 4);
});

test("GenUI data-source supports Windows temp root, backslash storage prefix, and ~\\ home expansion", async (t) => {
  const { agentStorageDir, expandHome, loadAgentFile } = require("../server/genui/data-source.ts");

  assert.equal(expandHome("~"), os.homedir());
  assert.equal(expandHome("~/docs/a.json"), path.join(os.homedir(), "docs/a.json"));
  assert.equal(expandHome("~\\docs\\a.json"), path.join(os.homedir(), "docs\\a.json"));

  const winStorage = agentStorageDir("ag-win-test", "win32");
  assert.equal(winStorage, path.resolve(os.tmpdir(), "opencode", "genui-storage", "ag-win-test"));

  const posixStorage = agentStorageDir("ag-win-test", "linux");
  assert.equal(posixStorage, path.resolve("/tmp/opencode/genui-storage", "ag-win-test"));

  // Allow loading a file in os.tmpdir() even when the agent's workspace cwd is elsewhere
  const tmpFile = path.join(os.tmpdir(), `paseo-genui-tmp-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify({ ok: "sys-tmp" }));
  t.after(() => fs.rmSync(tmpFile, { force: true }));

  const agentId = `ag-win-prefix-${Date.now()}`;
  const storageDir = agentStorageDir(agentId);
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "nested.json"), JSON.stringify({ from: "backslash" }));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));

  const unrelatedCwd = path.resolve(os.homedir());
  const paseo = {
    agents: {
      ref() {
        return {
          current: () => ({ cwd: unrelatedCwd }),
          refresh: async () => ({ agent: { cwd: unrelatedCwd } }),
        };
      },
    },
  };

  const fromSysTmp = await loadAgentFile(paseo, agentId, tmpFile);
  assert.equal(fromSysTmp.ok, true);
  assert.deepEqual(fromSysTmp.value, { ok: "sys-tmp" });

  const fromBackslashBb = await loadAgentFile(paseo, agentId, "$BB_THREAD_STORAGE\\nested.json");
  assert.equal(fromBackslashBb.ok, true);
  assert.deepEqual(fromBackslashBb.value, { from: "backslash" });

  const fromBackslashPaseo = await loadAgentFile(paseo, agentId, "$PASEO_THREAD_STORAGE\\nested.json");
  assert.equal(fromBackslashPaseo.ok, true);
  assert.deepEqual(fromBackslashPaseo.value, { from: "backslash" });
});
