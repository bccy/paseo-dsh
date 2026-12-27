require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  CAPABILITIES_GET_METHOD,
  buildCapabilitiesSnapshot,
  capabilitiesGetRpc,
  capabilitiesSnapshotSchema,
} = require("../shared/capabilities.ts");
const agContracts = require("../shared/antigravity/contracts.ts");
const {
  ANTIGRAVITY_DEFAULT_PRICING,
  parseLegacyAntigravityPricing,
  resolvePricingKey: resolveAgPricingKey,
} = require("../shared/antigravity/pricing-defaults.ts");
const {
  ANTIGRAVITY_REFERENCE_PRICING,
  calculateCallCost,
  matchAntigravityReferenceEntry,
} = require("../shared/pricing.ts");
const { PricingStore } = require("../server/pricing.ts");
const { UsageStatsEngine } = require("../server/usage-stats.ts");
const {
  detectAntigravityPresence,
  migrateLegacyDataDir,
  resolveAgySync,
  shouldRegisterAntigravityOpenHookSync,
} = require("../server/antigravity/paths.ts");
const { ContextReader, conversationIdFrom } = require("../server/antigravity/context.ts");
const { SubagentReader } = require("../server/antigravity/subagents.ts");
const { registerAntigravityServer } = require("../server/antigravity/index.ts");
const { detectDshPresence, isDshBinaryResolvable } = require("../index.server.ts");
const { createAntigravityTimelineTransforms } = require("../client/antigravity/transform.ts");

function makeTempDir(t, prefix = "paseo-ag-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(filePath, content = "#!/bin/sh\nexit 0\n") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createFakeServer({ includeUsageSource = true } = {}) {
  const hooks = [];
  const rpcs = [];
  const usageSources = [];
  const server = {
    addHook(name, handler) {
      const entry = { name, handler, removed: false };
      hooks.push(entry);
      return () => {
        entry.removed = true;
      };
    },
    handle(def, handler) {
      rpcs.push({ name: def.name, def, handler });
      return () => {};
    },
    registerProvider() {},
    registerSettings() {},
  };
  if (includeUsageSource) {
    server.registerUsageSource = (source) => {
      usageSources.push(source);
    };
  }
  return { server, hooks, rpcs, usageSources };
}

function loadConsoleScreenHelpers() {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react-native") {
      return {
        ScrollView: () => null,
        Text: () => null,
        View: () => null,
        Pressable: () => null,
        TextInput: () => null,
        ActivityIndicator: () => null,
        Image: () => null,
        Modal: () => null,
        Animated: {
          Value: function Value(v) { this._value = v; },
          View: () => null,
          timing: () => ({ start: () => {}, stop: () => {} }),
        },
        Easing: {
          cubic: (t) => t,
          out: (fn) => fn,
          linear: (t) => t,
        },
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        Platform: { OS: "ios", select: (obj) => obj.default ?? obj.ios },
        useWindowDimensions: () => ({ width: 1024, height: 768 }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return new Proxy({}, { get: () => () => null });
    }
    return originalLoad.call(this, id, parent, isMain);
  };
  try {
    return require("../client/console-screen.tsx");
  } finally {
    Module._load = originalLoad;
  }
}

function assertApprox(actual, expected, eps = 1e-6, label = "value") {
  assert.equal(typeof actual, "number", `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} (+/- ${eps}), got ${actual}`,
  );
}

// ============================================================================
// 1. Bidirectional capability detection (both / DSH-only / Antigravity-only / neither)
// ============================================================================

test("buildCapabilitiesSnapshot covers all 4 bidirectional visibility states and indirect signals", () => {
  assert.equal(CAPABILITIES_GET_METHOD, "dsh.capabilities.get");
  assert.equal(capabilitiesGetRpc.name, "dsh.capabilities.get");

  const both = buildCapabilitiesSnapshot({
    dshInstalled: true,
    hasDshSessions: true,
    agyInstalled: true,
    hasAntigravityData: true,
    hasAntigravityAccounts: true,
  });
  assert.deepEqual(capabilitiesSnapshotSchema.parse(both), {
    dshInstalled: true,
    hasDshSessions: true,
    dshVisible: true,
    agyInstalled: true,
    hasAntigravityData: true,
    hasAntigravityAccounts: true,
    antigravityVisible: true,
  });

  const dshOnly = buildCapabilitiesSnapshot({
    dshInstalled: true,
    hasDshSessions: false,
    agyInstalled: false,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.equal(dshOnly.dshVisible, true);
  assert.equal(dshOnly.antigravityVisible, false);

  const agyOnly = buildCapabilitiesSnapshot({
    dshInstalled: false,
    hasDshSessions: false,
    agyInstalled: true,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.equal(agyOnly.dshVisible, false);
  assert.equal(agyOnly.antigravityVisible, true);

  const neither = buildCapabilitiesSnapshot({
    dshInstalled: false,
    hasDshSessions: false,
    agyInstalled: false,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.equal(neither.dshVisible, false);
  assert.equal(neither.antigravityVisible, false);

  // Indirect visibility: historical sessions / data / accounts keep the tab visible even if CLI is uninstalled.
  assert.equal(
    buildCapabilitiesSnapshot({
      dshInstalled: false,
      hasDshSessions: true,
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
    }).dshVisible,
    true,
  );
  assert.equal(
    buildCapabilitiesSnapshot({
      dshInstalled: false,
      hasDshSessions: false,
      agyInstalled: false,
      hasAntigravityData: true,
      hasAntigravityAccounts: false,
    }).antigravityVisible,
    true,
  );
  assert.equal(
    buildCapabilitiesSnapshot({
      dshInstalled: false,
      hasDshSessions: false,
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: true,
    }).antigravityVisible,
    true,
  );
});

test("detectDshPresence & detectAntigravityPresence probe binaries, sessions, data, and accounts cleanly", async (t) => {
  const root = makeTempDir(t, "paseo-caps-");
  const emptyBin = path.join(root, "empty-bin");
  const dshBinDir = path.join(root, "dsh-bin");
  const agyBinDir = path.join(root, "agy-bin");
  const dshHomeDir = path.join(root, "dsh-home");
  const homeDir = path.join(root, "home");
  const paseoHomeDir = path.join(root, "paseo-home");
  const cliDir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(emptyBin, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(paseoHomeDir, { recursive: true });

  // Neither installed, no data
  const emptyDsh = await detectDshPresence({
    env: { DSH_HOME: dshHomeDir, PATH: emptyBin },
    cwd: root,
    platform: "linux",
  });
  assert.deepEqual(emptyDsh, { dshInstalled: false, hasDshSessions: false });
  assert.equal(
    isDshBinaryResolvable({ env: { PATH: emptyBin }, cwd: root, platform: "linux" }),
    false,
  );

  const emptyAgy = await detectAntigravityPresence({
    paseoHome: paseoHomeDir,
    homeDir,
    cliDir,
    pathEnv: emptyBin,
    systemCandidates: [],
  });
  assert.deepEqual(emptyAgy, {
    agyInstalled: false,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });

  // DSH session file only (no binary) -> dshVisible true via hasDshSessions
  const sessFile = path.join(dshHomeDir, "sessions", "2026", "s1.v4.jsonl.zstd");
  fs.mkdirSync(path.dirname(sessFile), { recursive: true });
  fs.writeFileSync(sessFile, "stub");
  const dshSessionsOnly = await detectDshPresence({
    env: { DSH_HOME: dshHomeDir, PATH: emptyBin },
    cwd: root,
    platform: "linux",
  });
  assert.deepEqual(dshSessionsOnly, { dshInstalled: false, hasDshSessions: true });

  // DSH binary installed
  makeExecutable(path.join(dshBinDir, "dsh"));
  const dshInstalled = await detectDshPresence({
    env: { DSH_HOME: dshHomeDir, PATH: dshBinDir },
    cwd: root,
    platform: "linux",
  });
  assert.deepEqual(dshInstalled, { dshInstalled: true, hasDshSessions: true });

  // Antigravity conversation DB only (no binary, no profile accounts)
  const convDb = path.join(cliDir, "conversations", "11111111-2222-3333-4444-555555555555.db");
  fs.mkdirSync(path.dirname(convDb), { recursive: true });
  fs.writeFileSync(convDb, "");
  const agyDataOnly = await detectAntigravityPresence({
    paseoHome: paseoHomeDir,
    homeDir,
    cliDir,
    pathEnv: emptyBin,
    systemCandidates: [],
  });
  assert.deepEqual(agyDataOnly, {
    agyInstalled: false,
    hasAntigravityData: true,
    hasAntigravityAccounts: false,
  });

  // Antigravity binary + profile account
  makeExecutable(path.join(agyBinDir, "agy"));
  writeJson(path.join(paseoHomeDir, "plugin-data", "dsh-paseo", "antigravity", "accounts.json"), {
    version: 1,
    defaultAccountId: "a1111111",
    accounts: [{ id: "a1111111", label: "Work" }],
  });
  const agyFull = await detectAntigravityPresence({
    paseoHome: paseoHomeDir,
    homeDir,
    cliDir,
    pathEnv: agyBinDir,
    systemCandidates: [],
  });
  assert.deepEqual(agyFull, {
    agyInstalled: true,
    hasAntigravityData: true,
    hasAntigravityAccounts: true,
  });
});

test("visibleConsoleTabs and defaultConsoleTab adapt cleanly to all 4 capability states", () => {
  const { visibleConsoleTabs, defaultConsoleTab } = loadConsoleScreenHelpers();

  // Loading baseline (capabilities undefined): safe DSH default without flashing Antigravity UI
  assert.deepEqual(visibleConsoleTabs(undefined), ["usage", "plugins", "genui", "settings"]);
  assert.equal(defaultConsoleTab(undefined), "usage");

  // Both
  const both = buildCapabilitiesSnapshot({
    dshInstalled: true,
    hasDshSessions: false,
    agyInstalled: true,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.deepEqual(visibleConsoleTabs(both), ["usage", "antigravity", "plugins", "genui", "settings"]);
  assert.equal(defaultConsoleTab(both), "usage");

  // DSH-only
  const dshOnly = buildCapabilitiesSnapshot({
    dshInstalled: true,
    hasDshSessions: false,
    agyInstalled: false,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.deepEqual(visibleConsoleTabs(dshOnly), ["usage", "plugins", "genui", "settings"]);
  assert.equal(defaultConsoleTab(dshOnly), "usage");

  // Antigravity-only
  const agyOnly = buildCapabilitiesSnapshot({
    dshInstalled: false,
    hasDshSessions: false,
    agyInstalled: true,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.deepEqual(visibleConsoleTabs(agyOnly), ["usage", "antigravity", "genui", "settings"]);
  assert.equal(defaultConsoleTab(agyOnly), "usage");

  // Neither
  const neither = buildCapabilitiesSnapshot({
    dshInstalled: false,
    hasDshSessions: false,
    agyInstalled: false,
    hasAntigravityData: false,
    hasAntigravityAccounts: false,
  });
  assert.deepEqual(visibleConsoleTabs(neither), ["genui", "settings"]);
  assert.equal(defaultConsoleTab(neither), "settings");
});

// ============================================================================
// 2. Conditional `agent.open.before` hook gating
// ============================================================================

test("shouldRegisterAntigravityOpenHookSync gates strictly on agy binary or profile accounts", (t) => {
  const root = makeTempDir(t, "paseo-open-gate-");
  const emptyBin = path.join(root, "empty-bin");
  const homeDir = path.join(root, "home");
  const paseoHomeDir = path.join(root, "paseo-home");
  const primaryDataDir = path.join(paseoHomeDir, "plugin-data", "dsh-paseo", "antigravity");
  const legacyDataDir = path.join(paseoHomeDir, "plugin-data", "antigravity-accounts");
  fs.mkdirSync(emptyBin, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const baseOpts = {
    paseoHome: paseoHomeDir,
    homeDir,
    pathEnv: emptyBin,
    systemCandidates: [],
    primaryDataDir,
    legacyDataDir,
  };

  // Pure DSH host: neither agy nor profile accounts -> false
  assert.equal(resolveAgySync(baseOpts), null);
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), false);

  // Empty accounts.json (`accounts: []`) must still return false
  writeJson(path.join(primaryDataDir, "accounts.json"), { version: 1, accounts: [] });
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), false);

  // Legacy accounts.json with >= 1 profile account -> true
  writeJson(path.join(legacyDataDir, "accounts.json"), {
    version: 1,
    accounts: [{ id: "a1234567", label: "Legacy" }],
  });
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), true);
  fs.rmSync(path.join(legacyDataDir, "accounts.json"));

  // Primary accounts.json with >= 1 profile account -> true
  writeJson(path.join(primaryDataDir, "accounts.json"), {
    version: 1,
    accounts: [{ id: "a7654321", label: "Primary" }],
  });
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), true);
  fs.rmSync(path.join(primaryDataDir, "accounts.json"));
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), false);

  // config.json override pointing to executable agy -> true
  const customAgy = makeExecutable(path.join(root, "custom", "agy-bin"));
  writeJson(path.join(paseoHomeDir, "config.json"), {
    agents: { providers: { antigravity: { command: [customAgy, "acp"] } } },
  });
  assert.equal(resolveAgySync(baseOpts), customAgy);
  assert.equal(shouldRegisterAntigravityOpenHookSync(baseOpts), true);
  fs.rmSync(path.join(paseoHomeDir, "config.json"));

  // PATH containing executable agy -> true
  const pathBin = path.join(root, "path-bin");
  const pathAgy = makeExecutable(path.join(pathBin, "agy"));
  assert.equal(resolveAgySync({ ...baseOpts, pathEnv: pathBin }), pathAgy);
  assert.equal(shouldRegisterAntigravityOpenHookSync({ ...baseOpts, pathEnv: pathBin }), true);
});

test("registerAntigravityServer registers 0 agent.open.before hooks when gated off, and 1 when gated on", async (t) => {
  const prevPaseoHome = process.env.PASEO_HOME;
  const tempPaseo = makeTempDir(t, "paseo-reg-hooks-");
  process.env.PASEO_HOME = tempPaseo;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  // 1. Gated off (pure DSH host)
  const off = createFakeServer();
  const handleOff = registerAntigravityServer(off.server, {
    registerOpenBefore: false,
    detectPresence: async () => ({
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
    }),
  });
  try {
    assert.equal(handleOff.openHookRegistered, false);
    const openHooks = off.hooks.filter((h) => h.name === "agent.open.before");
    assert.equal(openHooks.length, 0, "pure-DSH host must register zero agent.open.before hooks");
    assert.equal(off.usageSources.length, 1);
  } finally {
    handleOff.dispose();
  }
  assert.ok(
    off.hooks.every((h) => h.removed),
    "dispose() must remove every registered hook",
  );

  // 2. Gated on (Antigravity present)
  const on = createFakeServer();
  const handleOn = registerAntigravityServer(on.server, {
    registerOpenBefore: true,
    detectPresence: async () => ({
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
    }),
  });
  try {
    assert.equal(handleOn.openHookRegistered, true);
    const openHooks = on.hooks.filter((h) => h.name === "agent.open.before");
    assert.equal(openHooks.length, 1, "Antigravity host must register agent.open.before");

    // Non-antigravity providers pass through untouched
    const passthrough = await openHooks[0].handler(
      {
        request: {
          agentId: "dsh-1",
          provider: "deepseek-harness-native",
          purpose: "interactive",
          metadata: {},
          env: {},
        },
      },
      { paseo: {}, signal: new AbortController().signal },
    );
    assert.equal(passthrough, undefined);
  } finally {
    handleOn.dispose();
  }
  assert.ok(
    on.hooks.every((h) => h.removed),
    "dispose() must remove agent.open.before and all other hooks",
  );
});

// ============================================================================
// 3. One-time legacy data dir migration (copies files + preserves symlinks + leaves legacy untouched + idempotent)
// ============================================================================

test("migrateLegacyDataDir copies files, preserves symlinks verbatim, leaves legacy dir untouched, and is idempotent", async (t) => {
  const root = makeTempDir(t, "paseo-migrate-");
  const legacyDir = path.join(root, "antigravity-accounts");
  const targetDir = path.join(root, "dsh-paseo", "antigravity");
  const sharedReal = path.join(root, "real-gemini-cli");
  fs.mkdirSync(path.join(sharedReal, "conversations"), { recursive: true });
  fs.mkdirSync(path.join(sharedReal, "brain"), { recursive: true });
  fs.mkdirSync(path.join(sharedReal, "implicit"), { recursive: true });
  fs.writeFileSync(path.join(sharedReal, "conversations", "sentinel.txt"), "real-shared");

  // Populate legacy data dir
  const accountsPayload = { version: 1, defaultAccountId: "a1234567", accounts: [{ id: "a1234567", label: "Work" }] };
  writeJson(path.join(legacyDir, "accounts.json"), accountsPayload);
  writeJson(path.join(legacyDir, "conversation-accounts.json"), { "conv-1": "a1234567" });
  writeJson(path.join(legacyDir, "status.json"), { a1234567: { status: "signed-in" } });
  writeJson(path.join(legacyDir, "pricing.json"), { version: 1, overrides: { "gemini-4-neon": { input: 4, cached: 0.2, output: 20 } } });

  const legacyCliDir = path.join(legacyDir, "profiles", "a1234567", "home", ".gemini", "antigravity-cli");
  fs.mkdirSync(legacyCliDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "profiles", "a1234567", "home", "token.dat"), "profile-file");
  fs.symlinkSync(path.join(sharedReal, "conversations"), path.join(legacyCliDir, "conversations"));
  fs.symlinkSync(path.join(sharedReal, "brain"), path.join(legacyCliDir, "brain"));
  fs.symlinkSync(path.join(sharedReal, "implicit"), path.join(legacyCliDir, "implicit"));

  // Run concurrent first-boot migrations to verify single-flight safety
  const [first, concurrent] = await Promise.all([
    migrateLegacyDataDir({ legacyDir, targetDir }),
    migrateLegacyDataDir({ legacyDir, targetDir }),
  ]);
  assert.equal(first.migrated, true);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(
    [...first.copiedEntries].sort(),
    ["accounts.json", "conversation-accounts.json", "pricing.json", "profiles", "status.json"],
  );

  // Verify regular files copied accurately
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetDir, "accounts.json"), "utf8")), accountsPayload);
  assert.equal(
    fs.readFileSync(path.join(targetDir, "profiles", "a1234567", "home", "token.dat"), "utf8"),
    "profile-file",
  );

  // Verify symlinks preserved verbatim (NOT dereferenced into copies)
  const targetCliDir = path.join(targetDir, "profiles", "a1234567", "home", ".gemini", "antigravity-cli");
  for (const dirName of ["conversations", "brain", "implicit"]) {
    const linkPath = path.join(targetCliDir, dirName);
    const lstat = fs.lstatSync(linkPath);
    assert.equal(lstat.isSymbolicLink(), true, `${dirName} must remain a symlink`);
    assert.equal(fs.readlinkSync(linkPath), path.join(sharedReal, dirName));
  }

  // Verify legacy directory left completely untouched as backup
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(legacyDir, "accounts.json"), "utf8")), accountsPayload);
  assert.equal(fs.lstatSync(path.join(legacyCliDir, "conversations")).isSymbolicLink(), true);

  // Mutate target accounts.json and run migration again -> must be idempotent no-op
  const updatedAccounts = { ...accountsPayload, defaultAccountId: "default" };
  writeJson(path.join(targetDir, "accounts.json"), updatedAccounts);
  const second = await migrateLegacyDataDir({ legacyDir, targetDir });
  assert.deepEqual(second, { migrated: false, copiedEntries: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetDir, "accounts.json"), "utf8")), updatedAccounts);
});

// ============================================================================
// 4. Deterministic `tool_call` transformer precedence
// ============================================================================

test("Antigravity tool_call transforms handle invoke_subagent (sub_agent/plain_text/unknown) + swarm while letting manage_subagents, update_steps, ask_question, and DSH tools fall through", () => {
  const transforms = createAntigravityTimelineTransforms();

  // 4a. invoke_subagent (native Paseo 0.22.0 sub_agent with empty log or agy brain log -> origin: "subagent")
  const childUuid = "12345678-1234-4123-8123-123456789abc";
  const subagentNative = transforms.transformToolCall({
    type: "tool_call",
    callId: "call-1",
    name: "invoke_subagent",
    status: "completed",
    detail: {
      type: "sub_agent",
      childSessionId: childUuid,
      subAgentType: "只读检查员",
      description: "Inspect repository layout",
      log: "",
    },
  });
  assert.equal(subagentNative?.items.length, 1);
  assert.equal(subagentNative.items[0].kind, agContracts.SUBAGENT_TIMELINE_KIND);
  assert.equal(subagentNative.items[0].data.id, childUuid);
  assert.equal(subagentNative.items[0].data.role, "只读检查员");
  assert.equal(subagentNative.items[0].data.origin, "subagent");
  assert.equal(subagentNative.items[0].data.task, "Inspect repository layout");

  // Non-agy log path must NOT be hijacked by Antigravity
  assert.equal(
    transforms.transformToolCall({
      type: "tool_call",
      callId: "call-foreign",
      name: "invoke_subagent",
      status: "running",
      detail: {
        type: "sub_agent",
        childSessionId: childUuid,
        log: "/tmp/other-provider/subagent.log",
      },
    }),
    undefined,
  );

  // 4a-2. invoke_subagent plain_text shape emitted by Paseo 0.22.0 before child session links
  const subagentPlain = transforms.transformToolCall({
    type: "tool_call",
    callId: "call-1b",
    name: "invoke_subagent",
    status: "running",
    detail: {
      type: "plain_text",
      icon: "bot",
      label: "版本核对只读员 (pro)",
      text: "Role: 版本核对只读员\nType: research\nModel: pro\n\n请读取 package.json 汇报版本号",
    },
  });
  assert.equal(subagentPlain?.items[0].kind, agContracts.SUBAGENT_TIMELINE_KIND);
  assert.equal(subagentPlain.items[0].data.role, "版本核对只读员");
  assert.equal(subagentPlain.items[0].data.type, "research");
  assert.equal(subagentPlain.items[0].data.origin, "subagent");
  assert.equal(subagentPlain.items[0].data.task, "请读取 package.json 汇报版本号");
  assert.equal("error" in subagentPlain.items[0].data, false, "completed cards omit error");

  // Failed invoke_subagent keeps the raw provider reason on the card payload.
  const subagentFailed = transforms.transformToolCall({
    type: "tool_call",
    callId: "call-1c",
    name: "invoke_subagent",
    status: "failed",
    error: 'subagent "nonexistent_type" not found or not allowed to be invoked',
    detail: {
      type: "plain_text",
      icon: "bot",
      label: "报错测试子代理",
      text: "Role: 报错测试子代理\nType: nonexistent_type\n\n测试",
    },
  });
  assert.equal(subagentFailed?.items[0].kind, agContracts.SUBAGENT_TIMELINE_KIND);
  assert.equal(
    subagentFailed.items[0].data.error,
    'subagent "nonexistent_type" not found or not allowed to be invoked',
  );

  // 4a-3. invoke_subagent generic ACP unknown fallback
  const subagentUnknown = transforms.transformToolCall({
    type: "tool_call",
    callId: "call-2",
    name: "invoke_subagent",
    status: "completed",
    detail: {
      type: "unknown",
      input: { Prompt: "Verify tests", Role: "verifier", TypeName: "research" },
      output: `Started child ${childUuid}`,
    },
  });
  assert.equal(subagentUnknown?.items[0].kind, agContracts.SUBAGENT_TIMELINE_KIND);
  assert.equal(subagentUnknown.items[0].data.id, childUuid);
  assert.equal(subagentUnknown.items[0].data.role, "verifier");
  assert.equal(subagentUnknown.items[0].data.origin, "subagent");

  // 4b. manage_subagents falls through
  assert.equal(
    transforms.transformToolCall({
      type: "tool_call",
      callId: "call-3",
      name: "manage_subagents",
      status: "completed",
      detail: {
        type: "unknown",
        input: { Action: "list" },
        output: `You have 1 active subagent(s): [{"conversationId":"${childUuid}","role":"verifier","state":"idle"}]`,
      },
    }),
    undefined,
    "manage_subagents must fall through now that subagents are owned by Paseo",
  );

  // 4c. update_steps falls through (Paseo 0.22.0+ maps it to native todo items, rendered by dsh-todo)
  assert.equal(
    transforms.transformToolCall({
      type: "tool_call",
      callId: "call-steps",
      name: "update_steps",
      status: "completed",
      detail: {
        type: "unknown",
        input: { steps: [{ title: "Run checks", status: "in_progress" }] },
        output: "OK",
      },
    }),
    undefined,
    "update_steps must fall through now that Paseo 0.22.0 maps it to native todo items",
  );

  // 4d. ask_question falls through so Paseo 0.18.2+ handles it via native ACP question cards
  const askRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "call-4",
    name: "ask_question",
    status: "running",
    detail: {
      type: "unknown",
      input: {
        questions: [
          {
            question: "Which target should we deploy?",
            options: ["Staging", "Production"],
          },
        ],
      },
      output: null,
    },
  });
  assert.equal(askRes, undefined, "ask_question must fall through to dsh-inline-tool on Paseo 0.18.2+");

  // 4e. Normal DSH tools return undefined so dsh-inline-tool maps them to dsh-tool
  for (const name of ["bash", "read_file", "edit_file", "search_grep"]) {
    assert.equal(
      transforms.transformToolCall({
        type: "tool_call",
        callId: `dsh-${name}`,
        name,
        status: "completed",
        detail: { type: "unknown", input: { command: "echo hi" }, output: "hi" },
      }),
      undefined,
    );
  }
});

test("index.client.tsx dsh-inline-tool runs Antigravity transformToolCall BEFORE dsh-tool fallback", async () => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react-native") {
      return {
        ScrollView: () => null,
        Text: () => null,
        View: () => null,
        Pressable: () => null,
        TextInput: () => null,
        ActivityIndicator: () => null,
        Image: () => null,
        Modal: () => null,
        Animated: {
          Value: function Value(v) { this._value = v; },
          View: () => null,
          timing: () => ({ start: () => {}, stop: () => {} }),
        },
        Easing: {
          cubic: (t) => t,
          out: (fn) => fn,
          linear: (t) => t,
        },
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        Platform: { OS: "ios", select: (obj) => obj.default ?? obj.ios },
        useWindowDimensions: () => ({ width: 1024, height: 768 }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return new Proxy({}, { get: () => () => null });
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        defineTranslations: (spec) => ({
          ...spec,
          message: (key) => ({ key }),
        }),
        defineMessages: (spec) => ({
          ...spec,
          message: (key) => ({ key }),
        }),
        useTranslation: () => ({ t: (k) => k }),
        usePluginClient: () => ({}),
        usePluginRpc: () => ({ data: undefined }),
      };
    }
    if (id === "@tanstack/react-query") {
      return {
        useQuery: () => ({ data: undefined }),
        useMutation: () => ({ mutate: () => {} }),
        useQueryClient: () => ({ invalidateQueries: () => {} }),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };

  let cleanup;
  try {
    const clientEntry = require("../index.client.tsx").default;
    const transformers = new Map();
    const renderers = new Set();
    const noop = () => {};
    const fakeClient = {
      addTimelineTransformer(spec) {
        transformers.set(spec.id, spec);
        return noop;
      },
      addTimelineRenderer(spec) {
        renderers.add(spec.kind);
        return noop;
      },
      addScreen: () => noop,
      addSettingsScreen: () => noop,
      addSidebarHeaderItem: () => noop,
      addSidebarFooterItem: () => noop,
      addWorkspaceRowBadgeItem: () => noop,
      addWorkspacePanel: () => noop,
      addCommandCenterItem: () => noop,
      addComposerItem: () => noop,
      addComposerPill: () => ({ update: noop, remove: noop }),
      addSlashCommand: () => noop,
      addAgentPanel: () => noop,
      addAgentStatusPill: () => noop,
      playAudio: () => Promise.resolve(),
      rpc: () => Promise.resolve({ status: "ready", values: {} }),
      subscribe: () => ({ ready: Promise.resolve(), close: noop, unsubscribe: noop }),
      i18n: { locale: "en", t: (_m, key) => key },
      paseo: {
        agents: {
          list: () => Promise.resolve({ entries: [], subscription: { subscribe: () => noop, release: () => Promise.resolve() } }),
          subscribe: () => noop,
        },
        subscribe: () => noop,
      },
    };

    cleanup = clientEntry(fakeClient);

    const toolTx = transformers.get("dsh-inline-tool");
    const todoTx = transformers.get("dsh-inline-todo");
    const thinkingTx = transformers.get("dsh-inline-thinking");
    assert.ok(toolTx, "dsh-inline-tool transformer registered");
    assert.ok(todoTx, "dsh-inline-todo transformer registered");
    assert.equal(transformers.has("antigravity-ask-question-echo"), false, "ask_question echo transformer removed");
    assert.ok(renderers.has("dsh-tool"));
    assert.ok(renderers.has("dsh-todo"));
    assert.ok(renderers.has(agContracts.SUBAGENT_TIMELINE_KIND));
    assert.ok(renderers.has(agContracts.SUBAGENT_LIST_TIMELINE_KIND));
    assert.equal(renderers.has("antigravity-ask-question"), false, "custom ask_question renderer removed");
    assert.equal(renderers.has("antigravity-steps"), false, "custom steps renderer removed");
    assert.ok(renderers.has(agContracts.FALLBACK_TIMELINE_KIND));

    // Native `todo` items map to compact `dsh-todo` card, restoring (skipped)/(failed) status badges
    const batchSnapshot = [
      { text: "分析现状", completed: true, status: "completed" },
      { text: "跳过旧步骤 (skipped)", completed: true, status: "completed" },
      { text: "核对失败项 (failed)", completed: false, status: "pending" },
      { text: "实现新功能", completed: false, status: "in_progress" },
    ];
    const todoResult = todoTx.transform({
      phase: "complete",
      item: { type: "todo", items: batchSnapshot },
    });
    assert.equal(todoResult?.items[0].kind, "dsh-todo");
    assert.deepEqual(todoResult.items[0].data.items, [
      { title: "分析现状", status: "done" },
      { title: "跳过旧步骤", status: "skipped" },
      { title: "核对失败项", status: "failed" },
      { title: "实现新功能", status: "in_progress" },
    ]);

    // Adjacent identical snapshots split by Paseo's appendTodoList in the same
    // synchronous pass collapse to `{ items: [] }` so the host does not mount a
    // second outer plugin wrapper with an extra 16px bottom gap.
    const dup1 = todoTx.transform({
      phase: "complete",
      item: { type: "todo", items: batchSnapshot.map((entry) => ({ ...entry })) },
    });
    assert.deepEqual(dup1, { items: [] }, "same-batch duplicate todo snapshot collapses to empty items");

    // An intervening non-todo row resets the batch key so a later identical snapshot still renders
    thinkingTx.transform({ phase: "complete", item: { type: "reasoning", text: "next" } });
    const afterReset = todoTx.transform({
      phase: "complete",
      item: { type: "todo", items: batchSnapshot.map((entry) => ({ ...entry })) },
    });
    assert.equal(afterReset?.items.length, 1, "todo snapshot after intervening row must render");
    assert.equal(afterReset?.items[0].kind, "dsh-todo");

    // Empty todo array returns undefined so host clears todo state and resets batch dedup
    assert.equal(todoTx.transform({ phase: "complete", item: { type: "todo", items: [] } }), undefined);
    const afterEmpty = todoTx.transform({
      phase: "complete",
      item: { type: "todo", items: batchSnapshot.map((entry) => ({ ...entry })) },
    });
    assert.equal(afterEmpty?.items.length, 1, "todo snapshot after empty reset must render");

    // Per-(agentId, timestamp, steps) render-slot deduplication collapses split entries
    // from Paseo's appendTodoList without affecting other agents or turns
    const todoData = require("../client/todo-timeline-data.ts");
    todoData.resetTodoRenderSlotsForTests();
    const stepsA = todoData.normalizeTodoItems(batchSnapshot);
    const ts1 = 1_798_022_400_000;
    const ts2 = ts1 + 5000;
    const keyAgent1Ts1 = todoData.todoRenderSlotKey("agent-1", ts1, stepsA);
    const keyAgent2Ts1 = todoData.todoRenderSlotKey("agent-2", ts1, stepsA);
    const keyAgent1Ts2 = todoData.todoRenderSlotKey("agent-1", ts2, stepsA);
    const row1 = Symbol("row-1");
    const row2 = Symbol("row-2");
    const otherAgentRow = Symbol("other-agent-row");
    const laterTurnRow = Symbol("later-turn-row");

    assert.equal(todoData.claimTodoRenderSlot(keyAgent1Ts1, row1), true);
    assert.equal(todoData.claimTodoRenderSlot(keyAgent1Ts1, row2), false, "split duplicate in same agent+timestamp collapses");
    assert.equal(todoData.canRenderTodoSlot(keyAgent1Ts1, row1), true);
    assert.equal(todoData.canRenderTodoSlot(keyAgent1Ts1, row2), false);
    assert.equal(todoData.claimTodoRenderSlot(keyAgent2Ts1, otherAgentRow), true, "split-pane other agent renders independently");
    assert.equal(todoData.claimTodoRenderSlot(keyAgent1Ts2, laterTurnRow), true, "later turn with identical steps renders independently");

    // Unmounting primary row promotes remaining sibling cleanly
    let promoted = 0;
    const unsubPromote = todoData.subscribeTodoRenderSlot(keyAgent1Ts1, () => { promoted += 1; });
    todoData.releaseTodoRenderSlot(keyAgent1Ts1, row1);
    assert.equal(promoted, 1);
    assert.equal(todoData.canRenderTodoSlot(keyAgent1Ts1, row2), true);
    unsubPromote();
    todoData.resetTodoRenderSlotsForTests();

    // Antigravity swarm tool call takes precedence over dsh-tool
    const agResult = toolTx.transform({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "ag-1",
        name: "swarm",
        status: "completed",
        detail: {
          type: "unknown",
          input: { action: "title", title: "蜂群演示" },
          output: JSON.stringify({ status: "titled", title: "蜂群演示" }),
        },
      },
    });
    assert.equal(agResult.items[0].kind, agContracts.SUBAGENT_LIST_TIMELINE_KIND);

    // ask_question now falls through to dsh-tool while Paseo 0.18.2+ renders the native question card
    const askFallback = toolTx.transform({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "ag-ask-1",
        name: "ask_question",
        status: "running",
        detail: {
          type: "unknown",
          input: { questions: [{ question: "Proceed?", options: ["Yes", "No"] }] },
          output: null,
        },
      },
    });
    assert.equal(askFallback.items[0].kind, "dsh-tool");
    assert.equal(askFallback.items[0].data.name, "ask_question");

    // Normal DSH tool call still maps to dsh-tool
    const dshResult = toolTx.transform({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "dsh-1",
        name: "bash",
        status: "completed",
        detail: {
          type: "shell",
          command: "echo hello",
          output: "hello\n",
          exitCode: 0,
        },
      },
    });
    assert.equal(dshResult.items[0].kind, "dsh-tool");
    assert.equal(dshResult.items[0].data.name, "bash");

    // `dsh-assistant-activity` remains a pure side-effect observer returning `undefined`.
    assert.equal(transformers.has("dsh-assistant-bloom"), false, "dsh-assistant-bloom removed");
    const activityTx = transformers.get("dsh-assistant-activity");
    assert.ok(activityTx, "dsh-assistant-activity observer registered");
    assert.equal(
      activityTx.transform({
        phase: "streaming",
        item: { type: "assistant_message", text: "Hello streaming" },
      }),
      undefined,
    );
    assert.equal(
      activityTx.transform({
        phase: "complete",
        item: { type: "assistant_message", text: "Hello completed" },
      }),
      undefined,
    );

    // `dsh-assistant-stream` handles live streaming prose, co-renders GenUI fences
    // seamlessly with `dsh-assistant-stream` prose + `genui-block` cards (both live
    // and complete history), and passes pure-text complete replies straight through.
    const streamTx = transformers.get("dsh-assistant-stream");
    assert.ok(streamTx, "dsh-assistant-stream transformer registered");
    assert.ok(renderers.has("dsh-assistant-stream"), "dsh-assistant-stream renderer registered");
    assert.ok(renderers.has("genui-block"), "genui-block renderer registered");
    assert.ok(renderers.has("genui-text"), "genui-text renderer registered");
    const streamingOut = streamTx.transform({
      phase: "streaming",
      item: { type: "assistant_message", text: "Hello streaming" },
    });
    assert.equal(streamingOut.items[0].kind, "dsh-assistant-stream");
    assert.equal(streamingOut.items[0].data.text, "Hello streaming");
    assert.equal(
      streamTx.transform({
        phase: "complete",
        item: { type: "assistant_message", text: "Hello completed" },
      }),
      undefined,
    );
    const genuiStreamingOut = streamTx.transform({
      phase: "streaming",
      item: {
        type: "assistant_message",
        messageId: "msg-genui-1",
        text: "Summary\n\n```ui\nCard(\"Hi\", [])\n```\n\nTail",
      },
    });
    assert.ok(genuiStreamingOut, "GenUI streaming reply returns segmented timeline items");
    assert.deepEqual(
      genuiStreamingOut.items.map((entry) => entry.kind),
      ["dsh-assistant-stream", "genui-block", "dsh-assistant-stream"],
    );
    assert.equal(genuiStreamingOut.items[0].data.messageId, "msg-genui-1:t0");
    assert.equal(genuiStreamingOut.items[0].data.paddingBottom, 4);
    assert.equal(genuiStreamingOut.items[0].data.paddingTop, undefined);
    assert.equal(genuiStreamingOut.items[1].data.language, "ui");
    assert.equal(genuiStreamingOut.items[1].data.complete, true);
    assert.equal(genuiStreamingOut.items[2].data.messageId, "msg-genui-1:t2");
    assert.equal(genuiStreamingOut.items[2].data.paddingTop, 4);
    assert.equal(genuiStreamingOut.items[2].data.paddingBottom, undefined);

    const genuiCompleteOut = streamTx.transform({
      phase: "complete",
      item: {
        type: "assistant_message",
        messageId: "msg-genui-1",
        text: "Summary\n\n```ui\nCard(\"Hi\", [])\n```\n\nTail",
      },
    });
    assert.ok(genuiCompleteOut, "GenUI complete reply preserves segmented timeline items");
    assert.deepEqual(
      genuiCompleteOut.items.map((entry) => entry.kind),
      ["dsh-assistant-stream", "genui-block", "dsh-assistant-stream"],
    );
    assert.equal(genuiCompleteOut.items[0].data.messageId, "msg-genui-1:t0");
    assert.equal(genuiCompleteOut.items[0].data.phase, "complete");
    assert.equal(genuiCompleteOut.items[1].data.phase, "complete");
    assert.equal(genuiCompleteOut.items[2].data.messageId, "msg-genui-1:t2");
    assert.equal(genuiCompleteOut.items[2].data.phase, "complete");
  } finally {
    cleanup?.();
    Module._load = originalLoad;
  }
});

// ============================================================================
// 5. Unified usage aggregation (`all` / `dsh` / `antigravity`) + dual-currency pricing & legacy migration
// ============================================================================

test("Antigravity pricing defaults, scheduled rates, dual-currency conversion, and one-time legacy override migration", async (t) => {
  assert.ok(ANTIGRAVITY_DEFAULT_PRICING.length >= 10);
  assert.ok(ANTIGRAVITY_REFERENCE_PRICING.length >= 10);

  // Gemini 4 Neon & Carbon (including scheduled rate change on 2026-12-01)
  const neon = matchAntigravityReferenceEntry("gemini-4-neon");
  assert.ok(neon);
  assert.equal(neon.rates.currency, "USD");
  assert.equal(neon.rates.input, 3.0);
  assert.equal(neon.rates.output, 15.0);

  const carbonNov = matchAntigravityReferenceEntry("gemini-4-carbon", Date.parse("2026-11-15T00:00:00Z"));
  const carbonDec = matchAntigravityReferenceEntry("gemini-4-carbon", Date.parse("2026-12-05T00:00:00Z"));
  assert.equal(carbonNov?.rates.input, 2.0);
  assert.equal(carbonNov?.rates.output, 10.0);
  assert.equal(carbonDec?.rates.input, 4.0);
  assert.equal(carbonDec?.rates.output, 20.0);

  // Dual-currency cost calculation (1M input + 1M output on Gemini 4 Neon = $18 USD = ¥126 CNY at rate 7.0)
  const usdCost = calculateCallCost(
    { model: "gemini-4-neon", provider: "antigravity", tokens: { input: 1_000_000, cached: 0, output: 1_000_000 } },
    { displayCurrency: "USD", usdToCnyRate: 7.0, overrides: {} },
  );
  const cnyCost = calculateCallCost(
    { model: "gemini-4-neon", provider: "antigravity", tokens: { input: 1_000_000, cached: 0, output: 1_000_000 } },
    { displayCurrency: "CNY", usdToCnyRate: 7.0, overrides: {} },
  );
  assert.equal(usdCost.priced, true);
  assert.equal(cnyCost.priced, true);
  assertApprox(usdCost.cost, 18.0, 1e-6, "USD cost");
  assertApprox(cnyCost.cost, 126.0, 1e-6, "CNY cost");

  // Legacy parser sanity
  const parsedLegacy = parseLegacyAntigravityPricing({
    version: 1,
    overrides: {
      "Gemini-4-Neon": { input: 5.0, cached: 0.25, output: 25.0 },
      "gemini-4-hydrogen": { input: 1.2, cached: 0.05, output: 6.0 },
    },
  });
  assert.ok(parsedLegacy);
  assert.equal(parsedLegacy.overrides["gemini-4-neon"]?.currency, "USD");
  assert.equal(parsedLegacy.overrides["gemini-4-neon"]?.input, 5.0);

  // PricingStore one-time legacy migration (preserves existing dsh-paseo override + does not re-import after deletion)
  const dir = makeTempDir(t, "paseo-pricing-mig-");
  const dshHomeDir = path.join(dir, "dsh-home");
  const legacyPricingPath = path.join(dir, "antigravity-accounts", "pricing.json");
  writeJson(legacyPricingPath, {
    version: 1,
    overrides: {
      "gemini-4-neon": { input: 5.0, cached: 0.25, output: 25.0 },
      "gemini-4-hydrogen": { input: 1.2, cached: 0.05, output: 6.0 },
    },
  });

  // Pre-seed dsh-paseo pricing with a newer override for gemini-4-neon
  const initialStore = new PricingStore({ dshHome: dshHomeDir });
  await initialStore.update({
    displayCurrency: "CNY",
    usdToCnyRate: 7.2,
    key: "gemini-4-neon",
    rates: { currency: "USD", input: 9.0, cached: 0.5, output: 40.0 },
  });

  // Load with legacyAntigravityPricingPath -> imports gemini-4-hydrogen, keeps gemini-4-neon at $9.0
  const migratedStore = new PricingStore({
    dshHome: dshHomeDir,
    legacyAntigravityPricingPath: legacyPricingPath,
  });
  const cfg = await migratedStore.load();
  assert.equal(cfg.legacyAntigravityImported, true);
  assert.equal(cfg.overrides["gemini-4-neon"]?.input, 9.0, "existing dsh-paseo override must not be overwritten");
  assert.equal(cfg.overrides["gemini-4-hydrogen"]?.input, 1.2, "missing legacy override must be imported");
  assert.equal(cfg.overrides["gemini-4-hydrogen"]?.currency, "USD");

  // Delete the imported override and reload in a fresh store instance -> must NOT re-import
  await migratedStore.update({ key: "gemini-4-hydrogen", rates: null });
  const reloadedStore = new PricingStore({
    dshHome: dshHomeDir,
    legacyAntigravityPricingPath: legacyPricingPath,
  });
  const reloadedCfg = await reloadedStore.load();
  assert.equal(reloadedCfg.legacyAntigravityImported, true);
  assert.equal(reloadedCfg.overrides["gemini-4-hydrogen"], undefined, "one-time migration must not re-import removed override");
});

test("UsageStatsEngine aggregates dsh, antigravity, and all sources with account filtering, dual-currency pricing, and daily heatmap", async (t) => {
  const dir = makeTempDir(t, "paseo-unified-usage-");
  const dshHomeDir = path.join(dir, "dsh-home");
  const sessionsDir = path.join(dshHomeDir, "sessions");
  const nowMs = Date.parse("2026-11-26T14:00:00.000Z");

  // Write 1 DSH session log with 1 call (deepseek-chat: 1M input + 1M output -> ¥2 + ¥3 = ¥5 CNY in reference pricing)
  const dshSessionPath = path.join(sessionsDir, "2026-11-26", "dsh-s1.jsonl");
  fs.mkdirSync(path.dirname(dshSessionPath), { recursive: true });
  const dshLines = [
    { type: "session", version: 4, id: "dsh-s1", createdAt: nowMs - 3_600_000, cwd: "/tmp/demo", isSeeded: false, delegationDepth: 0 },
    { type: "step/start", seq: 1, time: nowMs - 60_000, data: { turn: 1, step: 1 } },
    {
      type: "assistant/message",
      seq: 2,
      time: nowMs - 50_000,
      data: {
        turn: 1,
        step: 1,
        stream: [
          { type: "chunk", time: nowMs - 59_000, chunk: { type: "text-delta", text: "ok" } },
          {
            type: "chunk",
            time: nowMs - 50_000,
            chunk: { type: "finish", reason: "stop", replayState: { response: { provider: "deepseek", model: "deepseek-chat" } } },
          },
        ],
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      },
    },
  ];
  fs.writeFileSync(dshSessionPath, `${dshLines.map((l) => JSON.stringify(l)).join("\n")}\n`);

  // Synthetic Antigravity adapter with 2 accounts (Work + Personal, including 1 subagent call)
  const agRecords = [
    {
      at: nowMs - 30_000,
      conversationId: "conv-work-1",
      isSubagent: false,
      accountId: "a1111111",
      modelId: "gemini-4-neon",
      label: "Gemini 4 Neon",
      pricingKey: resolveAgPricingKey("gemini-4-neon", "Gemini 4 Neon"),
      input: 1_000_000,
      cached: 0,
      output: 1_000_000,
      firstToken: 1.5,
      generation: 10.0,
    },
    {
      at: nowMs - 20_000,
      conversationId: "conv-personal-1",
      isSubagent: true,
      accountId: "a2222222",
      modelId: "gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      pricingKey: resolveAgPricingKey("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
      input: 500_000,
      cached: 0,
      output: 500_000,
      firstToken: 0.8,
      generation: 5.0,
    },
  ];
  const antigravityStats = {
    async allRecords() {
      return agRecords;
    },
    async seenPricingModels() {
      return new Map([
        ["gemini-4-neon", "Gemini 4 Neon"],
        ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
      ]);
    },
    accountLabels() {
      return { a1111111: "Work Account", a2222222: "Personal Account" };
    },
  };

  const pricingStore = new PricingStore({ dshHome: dshHomeDir });
  await pricingStore.update({ displayCurrency: "USD", usdToCnyRate: 7.0 });

  const engine = new UsageStatsEngine({
    dshHome: dshHomeDir,
    sessionsDir,
    pricer: pricingStore,
    antigravityStats,
    now: () => nowMs,
  });

  // DSH-only source
  const dshOnly = await engine.stats({ range: "7d", source: "dsh" });
  assert.equal(dshOnly.source, "dsh");
  assert.deepEqual(dshOnly.availableSources, ["dsh", "antigravity"]);
  assert.equal(dshOnly.totals.requests, 1);
  assert.equal(dshOnly.totals.input, 1_000_000);
  assert.equal(dshOnly.providers.length, 1);
  assert.equal(dshOnly.providers[0].provider, "deepseek");

  // Antigravity-only source (USD)
  const agOnly = await engine.stats({ range: "7d", source: "antigravity", currency: "USD" });
  assert.equal(agOnly.source, "antigravity");
  assert.equal(agOnly.totals.requests, 2);
  assert.equal(agOnly.totals.input, 1_500_000);
  assert.equal(agOnly.totals.output, 1_500_000);
  assert.equal(agOnly.accounts.length, 2);
  // Gemini 4 Neon ($3+$15 = $18) + 0.5M Gemini 4 Hydrogen ($0.75+$3.75 = $4.50) = $22.50 USD
  assertApprox(agOnly.totals.cost, 22.5, 1e-4, "Antigravity USD total cost");
  assert.equal(agOnly.totals.pricedRequests, 2);

  // Antigravity-only source filtered by account + CNY conversion
  const agWorkCny = await engine.stats({
    range: "7d",
    source: "antigravity",
    account: "a1111111",
    currency: "CNY",
  });
  assert.equal(agWorkCny.totals.requests, 1);
  assertApprox(agWorkCny.totals.cost, 18.0 * 7.0, 1e-4, "Work account CNY cost");

  // Unified "all" source aggregates DSH + Antigravity totals, models, and daily heatmap
  const combined = await engine.stats({ range: "7d", source: "all", currency: "USD" });
  assert.equal(combined.source, "all");
  assert.equal(combined.totals.requests, 3);
  assert.equal(combined.totals.input, 2_500_000);
  assert.equal(combined.totals.output, 2_500_000);
  assert.equal(combined.models.length, 3);
  assert.ok(combined.totals.cost > 22.5, "combined cost includes both Antigravity and DSH");

  const dailyAll = await engine.daily({ source: "all" });
  assert.equal(dailyAll.source, "all");
  assert.equal(dailyAll.days.reduce((sum, day) => sum + day.requests, 0), 3);
  assert.equal(dailyAll.days.reduce((sum, day) => sum + day.totalTokens, 0), 5_000_000);

  // seenPricingModels merges both DSH and Antigravity models
  const seen = await engine.seenPricingModels();
  assert.ok(seen.has("deepseek-chat"), "seenPricingModels includes DSH model");
  assert.ok(seen.has("gemini-4-neon"), "seenPricingModels includes Antigravity model");
  assert.ok(seen.has("gemini-4-hydrogen"), "seenPricingModels includes second Antigravity model");
});

// ============================================================================
// 6. Context pill excluded (no contextUsageRpc registered, no context pill code)
// ============================================================================

test("Antigravity context-window pill and contextUsageRpc are completely excluded", (t) => {
  // Contracts must not export contextUsageRpc / contextUsageSchema
  assert.equal("contextUsageRpc" in agContracts, false);
  assert.equal("contextUsageSchema" in agContracts, false);
  for (const [exportName, value] of Object.entries(agContracts)) {
    assert.doesNotMatch(exportName, /contextUsage/i, `unexpected contract export: ${exportName}`);
    if (value && typeof value === "object" && "name" in value && typeof value.name === "string") {
      assert.doesNotMatch(value.name, /context/i, `unexpected context RPC name: ${value.name}`);
    }
  }

  // ContextReader must only expose conversation-id resolution (no usage() method)
  assert.equal(typeof conversationIdFrom, "function");
  assert.equal(typeof ContextReader.prototype.conversationId, "function");
  assert.equal(typeof ContextReader.prototype.forget, "function");
  assert.equal("usage" in ContextReader.prototype, false, "ContextReader must not include context-window usage()");

  // Server registration must register zero context-usage RPCs
  const prevPaseoHome = process.env.PASEO_HOME;
  const tempPaseo = makeTempDir(t, "paseo-no-ctx-");
  process.env.PASEO_HOME = tempPaseo;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const { server, rpcs } = createFakeServer();
  const handle = registerAntigravityServer(server, {
    registerOpenBefore: false,
    detectPresence: async () => ({
      agyInstalled: false,
      hasAntigravityData: false,
      hasAntigravityAccounts: false,
    }),
  });
  try {
    const contextRpcs = rpcs.filter((r) => /context/i.test(r.name));
    assert.deepEqual(contextRpcs, [], "no context-usage RPC may be registered");
  } finally {
    handle.dispose();
  }

  // Client antigravity directory must not contain removed files or context-pill identifiers
  const clientAgDir = path.resolve(__dirname, "..", "client", "antigravity");
  for (const omitted of ["context.tsx", "context.ts", "stats.tsx", "heatmap.tsx", "pricing.tsx"]) {
    assert.equal(fs.existsSync(path.join(clientAgDir, omitted)), false, `${omitted} must be omitted`);
  }
  const forbiddenPattern = /\b(contextUsageRpc|contextUsageSchema|contextPills|contextStore|ContextPopover|CONTEXT_POLL_MS)\b/;
  const walkFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkFiles(abs));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(abs);
    }
    return out;
  };
  for (const file of walkFiles(clientAgDir)) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, forbiddenPattern, `forbidden context pill symbol in ${path.basename(file)}`);
  }
});

// ============================================================================
// 7. Hermes interop safety: no top-level `key` identifier in client/shared code
// ============================================================================

test("client and shared modules never declare a top-level `key` identifier (preserves Paseo Hermes eager interop)", () => {
  const pluginRoot = path.resolve(__dirname, "..");
  const collectTs = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTs(abs));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(abs);
    }
    return out;
  };
  const files = [
    path.join(pluginRoot, "index.client.tsx"),
    ...collectTs(path.join(pluginRoot, "client")),
    ...collectTs(path.join(pluginRoot, "shared")),
  ];
  const topLevelKey = /^(?:export\s+)?(?:const|let|var|function|class)\s+key\b/m;
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      content,
      topLevelKey,
      `Top-level \`key\` in ${path.relative(pluginRoot, file)} causes esbuild to rename __copyProps's \`key\` to \`key2\`, breaking Paseo's Hermes eager interop rewrite`,
    );
  }
});

// ============================================================================
// 8. Antigravity `/swarm` & subagent discovery, state transitions, board reports, counts, and timeline transforms
// ============================================================================

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function makeFakeContextReader(mapping) {
  return {
    async conversationOf(_paseo, agentId) {
      return mapping[agentId] ?? null;
    },
  };
}

test("SubagentReader discovers swarm workers + subagents from members.json, subagents/*.json, board.jsonl, and transcript.jsonl with accurate states and sorting", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-swarm-");
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const workingId = "11111111-1111-4111-8111-111111111111";
  const waitingDoneId = "22222222-2222-4222-8222-222222222222";
  const waitingIdleId = "33333333-3333-4333-8333-333333333333";
  const killedAfterDoneId = "44444444-4444-4444-8444-444444444444";
  const killedMidWorkId = "55555555-5555-4555-8555-555555555555";
  const failedWorkerId = "66666666-6666-4666-8666-666666666666";
  const registrySubagentId = "77777777-7777-4777-8777-777777777777";
  const nestedChildId = "88888888-8888-4888-8888-888888888888";
  const foreignTranscriptChildId = "99999999-9999-4999-8999-999999999999";
  const transcriptOnlySwarmId = "abababab-abab-4aba-8aba-abababababab";

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const parentBrain = path.join(cliDir, "brain", parentId);

  // Parent transcript: swarm add (single + sharded) + swarm kill (prefix match) + foreign invoke_subagent
  writeJsonl(path.join(parentBrain, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-60_000),
      tool_calls: [
        {
          name: "swarm",
          args: { action: '"add"', name: '"backend"', brief: '"Implement backend API"' },
        },
        {
          name: "swarm",
          args: { action: '"add"', name: '"shard"', brief: '"Shard work"' },
        },
        {
          name: "invoke_subagent",
          args: { Role: '"foreign"', TypeName: '"explorer"', Prompt: '"Should be rejected"' },
        },
      ],
    },
    {
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-59_000),
      content: JSON.stringify({
        status: "added",
        name: "backend",
        model: "gemini-4-neon-high",
        conversation_id: workingId,
      }),
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-58_000),
      content: JSON.stringify({
        status: "added",
        workers: [
          { name: "shard-1", conversation_id: killedMidWorkId, model: "gemini-4-neon-high" },
          { name: "shard-2", conversation_id: transcriptOnlySwarmId, model: "gemini-4-neon-high" },
        ],
      }),
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-57_000),
      content: `Created the following subagent: {"conversationId":"${foreignTranscriptChildId}"}`,
    },
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-10_000),
      tool_calls: [
        { name: "swarm", args: { action: '"kill"', name: '"shard"' } },
      ],
    },
    {
      step_index: 5,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-9_500),
      content: '{"status":"killed","name":"shard"}',
    },
  ]);

  // Parent `.system_generated/swarm/members.json`
  writeJson(path.join(parentBrain, ".system_generated", "swarm", "members.json"), {
    title: "Refactor Subagents & Swarm",
    members: {
      coordinator: {
        conversation_id: parentId,
        role: "coordinator",
        wake_mode: "mentions",
        killed: false,
        model: "gemini-4-neon-high",
      },
      backend: {
        conversation_id: workingId,
        role: "worker",
        wake_mode: "working",
        killed: false,
        applied_model: "gemini-4-neon-high",
      },
      "ui-done": {
        conversation_id: waitingDoneId,
        role: "worker",
        wake_mode: "waiting",
        killed: false,
        model: "gemini-4-carbon-high",
      },
      verifier: {
        conversation_id: waitingIdleId,
        role: "worker",
        wake_mode: "mentions",
        killed: false,
        model: "gemini-4-neon-high",
      },
      "killed-done": {
        conversation_id: killedAfterDoneId,
        role: "worker",
        wake_mode: "waiting",
        killed: true,
        phase: "KILLED",
        model: "gemini-4-neon-high",
      },
      "shard-1": {
        conversation_id: killedMidWorkId,
        role: "worker",
        wake_mode: "working",
        killed: true,
        desired_state: "KILLED",
        model: "gemini-4-neon-high",
      },
      broken: {
        conversation_id: failedWorkerId,
        role: "worker",
        wake_mode: "working",
        killed: false,
        model: "gemini-4-neon-high",
      },
    },
  });

  // Parent `.system_generated/subagents/*.json` (includes a regular subagent + a swarm worker)
  writeJson(path.join(parentBrain, ".system_generated", "subagents", `${registrySubagentId}.json`), {
    conversationId: registrySubagentId,
    subagentDescriptor: { typeName: "explorer", role: "Repo Auditor" },
    state: "SUBAGENT_STATE_ALIVE",
  });
  writeJson(path.join(parentBrain, ".system_generated", "subagents", `${workingId}.json`), {
    conversationId: workingId,
    subagentDescriptor: { typeName: "worker", role: "Swarm Worker (backend)" },
    state: "SUBAGENT_STATE_ALIVE",
  });

  // Parent `.system_generated/swarm/board.jsonl`
  writeJsonl(path.join(parentBrain, ".system_generated", "swarm", "board.jsonl"), [
    { seq: 1, agent: "coordinator", text: "@backend Own server + contracts", timestamp: iso(-55_000) },
    { seq: 2, agent: "coordinator", text: "@ui-done Build popover UI", timestamp: iso(-54_000) },
    { seq: 3, agent: "coordinator", text: "@killed-done Ship quick fix", timestamp: iso(-53_000) },
    { seq: 4, agent: "ui-done", text: "Interim update on popover", timestamp: iso(-40_000) },
    { seq: 5, agent: "ui-done", text: "@coordinator [done] Popover ready and tested", timestamp: iso(-20_000) },
    { seq: 6, agent: "killed-done", text: "@coordinator [done] Quick fix landed", timestamp: iso(-25_000) },
  ]);

  // 1. workingId: step 0 sender=system, step 1 sender=parentId, actively calling read_file
  writeJsonl(path.join(cliDir, "brain", workingId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-55_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #1</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-54_900),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Own server + contracts</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-5_000),
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      output_tokens: 300,
      tool_calls: [{ name: "read_file", args: { Path: '"/repo/subagents.ts"' } }],
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "RUNNING",
      created_at: iso(-4_000),
      content: "reading...",
    },
  ]);

  // Nested subagent spawned by workingId
  writeJson(path.join(cliDir, "brain", workingId, ".system_generated", "subagents", `${nestedChildId}.json`), {
    conversationId: nestedChildId,
    subagentDescriptor: { typeName: "helper", role: "Schema Check" },
    state: "SUBAGENT_STATE_ALIVE",
  });
  writeJsonl(path.join(cliDir, "brain", nestedChildId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-4_500),
      content: `<SYSTEM_MESSAGE>[Message] sender=${workingId} content=Verify schema</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-3_000),
      content: "Looks good",
    },
  ]);

  // 2. waitingDoneId: parked on swarm_wait after posting @coordinator [done]
  writeJsonl(path.join(cliDir, "brain", waitingDoneId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-54_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #2</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-21_000),
      tool_calls: [
        { name: "post_message", args: { text: '"@coordinator [done] Popover ready and tested"' } },
        { name: "swarm_wait", args: { since: "5" } },
      ],
    },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: iso(-20_500), content: '{"seq":5}' },
    { step_index: 3, type: "GENERIC", status: "DONE", created_at: iso(-20_000), content: "waiting" },
  ]);

  // 3. waitingIdleId: parked on swarm_wait without any board report yet -> idle
  writeJsonl(path.join(cliDir, "brain", waitingIdleId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-50_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #4</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-49_000),
      tool_calls: [{ name: "swarm_wait", args: { since: "4" } }],
    },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: iso(-48_000), content: "waiting" },
  ]);

  // 4. killedAfterDoneId: reached finalAnswer + board report, then killed -> stays "done"
  writeJsonl(path.join(cliDir, "brain", killedAfterDoneId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-53_000),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Ship quick fix</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-24_000),
      content: "All done.",
    },
  ]);

  // 5. killedMidWorkId: killed while mid-tool without report -> "stopped"
  writeJsonl(path.join(cliDir, "brain", killedMidWorkId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-52_000),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Shard work 1</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-30_000),
      tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
    },
  ]);

  // 6. transcriptOnlySwarmId (shard-2): NOT in members.json, only in transcript.jsonl;
  //    step 0 is sender=system, step 1 is sender=parentId -> accepted by sentBy() AND killed by `swarm kill shard`!
  writeJsonl(path.join(cliDir, "brain", transcriptOnlySwarmId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-51_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #1</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-50_900),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Shard work 2</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-35_000),
      tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"' } }],
    },
  ]);

  // 7. failedWorkerId: model step ERROR -> "failed"
  writeJsonl(path.join(cliDir, "brain", failedWorkerId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-45_000),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Run failing step</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "ERROR",
      created_at: iso(-15_000),
      content: "Quota exhausted",
    },
  ]);

  // 8. registrySubagentId: regular subagent from subagents/*.json with inbox report -> "done"
  writeJsonl(path.join(cliDir, "brain", registrySubagentId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-40_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=other-wrapper content=Audit repository</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-12_000),
      content: "Audit complete.",
    },
  ]);
  writeJson(path.join(parentBrain, ".system_generated", "messages", "msg-1.json"), {
    sender: registrySubagentId,
    timestamp: iso(-11_500),
    content: "Repository audit passed.",
  });

  // 9. foreignTranscriptChildId: NOT in members.json or subagents/*.json, and sentBy is another conversation -> rejected
  writeJsonl(path.join(cliDir, "brain", foreignTranscriptChildId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-50_000),
      content: "<SYSTEM_MESSAGE>[Message] sender=ffffffff-ffff-4fff-8fff-ffffffffffff content=Foreign</SYSTEM_MESSAGE>",
    },
  ]);

  const reader = new SubagentReader(
    makeFakeContextReader({
      "agent-1": { conversationId: parentId, closed: false, model: "gemini-4-neon-high" },
    }),
    cliDir,
  );

  const list = await reader.list({}, "agent-1");
  // Validate against shared Zod contract
  agContracts.subagentListSchema.parse(list);
  assert.equal(list.conversationId, parentId);
  assert.equal(list.swarmTitle, "Refactor Subagents & Swarm");

  const byId = new Map(list.subagents.map((s) => [s.id, s]));
  assert.equal(byId.has(foreignTranscriptChildId), false, "untrusted foreign child must be filtered out");
  assert.equal(byId.has(parentId), false, "coordinator must not appear as its own child");

  // Verify states, origins, roles, tasks, and reports
  const backend = byId.get(workingId);
  assert.ok(backend);
  assert.equal(backend.origin, "swarm");
  assert.equal(backend.role, "backend");
  assert.equal(backend.state, "running");
  assert.equal(backend.phase, "tool");
  assert.equal(backend.task, "Own server + contracts");

  const uiDone = byId.get(waitingDoneId);
  assert.ok(uiDone);
  assert.equal(uiDone.origin, "swarm");
  assert.equal(uiDone.state, "done");
  assert.equal(uiDone.task, "Build popover UI");
  assert.ok(uiDone.reportedAt, "board report timestamp should populate reportedAt");

  const verifier = byId.get(waitingIdleId);
  assert.ok(verifier);
  assert.equal(verifier.origin, "swarm");
  assert.equal(verifier.state, "idle");

  const killedDone = byId.get(killedAfterDoneId);
  assert.ok(killedDone);
  assert.equal(killedDone.origin, "swarm");
  assert.equal(killedDone.state, "done", "worker killed after finalAnswer + report must remain done");

  const killedMid = byId.get(killedMidWorkId);
  assert.ok(killedMid);
  assert.equal(killedMid.origin, "swarm");
  assert.equal(killedMid.state, "stopped", "worker killed mid-work must be stopped");

  const shard2 = byId.get(transcriptOnlySwarmId);
  assert.ok(shard2, "transcript-only swarm worker with step-0 sender=system + step-1 sender=parentId must pass sentBy");
  assert.equal(shard2.origin, "swarm");
  assert.equal(shard2.role, "shard-2");
  assert.equal(shard2.state, "stopped", "sharded worker targeted by `swarm kill shard` must be stopped");

  const broken = byId.get(failedWorkerId);
  assert.ok(broken);
  assert.equal(broken.state, "failed");

  // Ordinary top-level subagents are excluded from default swarm-only list() (handed to Paseo official)
  assert.equal(byId.has(registrySubagentId), false, "ordinary subagent must not appear in default swarm-only list()");

  // Passing origin: "all" (used by ArtifactReader and native subagent timeline cards) discovers ordinary subagents and their detail
  const allList = await reader.list({}, "agent-1", { origin: "all", skipCost: true });
  const auditor = allList.subagents.find((s) => s.id === registrySubagentId);
  assert.ok(auditor);
  assert.equal(auditor.origin, "subagent");
  assert.equal(auditor.role, "Repo Auditor");
  assert.equal(auditor.state, "done");

  const auditorDetailDefault = await reader.detail({}, "agent-1", registrySubagentId);
  assert.equal(auditorDetailDefault.summary, null, "default swarm-only detail() must exclude ordinary subagent");
  const auditorDetailAll = await reader.detail({}, "agent-1", registrySubagentId, { origin: "all" });
  assert.equal(auditorDetailAll.summary?.id, registrySubagentId);
  assert.equal(auditorDetailAll.report, "Repository audit passed.");

  // Sorting: running worker first (with its nested child immediately after),
  // then semantic state priority (failed -> idle -> done -> stopped), ties broken reverse-chronologically.
  assert.equal(list.subagents[0].id, workingId);
  assert.equal(list.subagents[1].id, nestedChildId);
  assert.equal(list.subagents[1].depth, 2);
  const stateRank = { running: 0, failed: 1, idle: 2, done: 3, stopped: 4 };
  const topLevelNonRunning = list.subagents.filter((s) => s.depth === 1 && s.state !== "running");
  for (let i = 1; i < topLevelNonRunning.length; i += 1) {
    const prev = topLevelNonRunning[i - 1];
    const curr = topLevelNonRunning[i];
    const prevRank = stateRank[prev.state] ?? 5;
    const currRank = stateRank[curr.state] ?? 5;
    assert.ok(prevRank <= currRank, "non-running top-level subagents must follow semantic state priority");
    if (prevRank === currRank) {
      const prevTs = Date.parse(prev.updatedAt ?? prev.startedAt);
      const currTs = Date.parse(curr.updatedAt ?? curr.startedAt);
      assert.ok(prevTs >= currTs, "same-state top-level subagents must be sorted reverse-chronologically");
    }
  }

  // Detail includes board report for swarm worker (preferring @coordinator / [done] post over interim post)
  const uiDetail = await reader.detail({}, "agent-1", waitingDoneId);
  agContracts.subagentDetailSchema.parse(uiDetail);
  assert.equal(uiDetail.report, "@coordinator [done] Popover ready and tested");

  // Counts include swarm workers + their nested helpers (excluding top-level ordinary subagents).
  // `settledIds` only includes truly terminal states (excluding both `running` and standby `idle`).
  const counts = await reader.counts({}, ["agent-1"]);
  agContracts.subagentCountsRpc.output.parse({ counts });
  assert.equal(counts["agent-1"].total, 8);
  assert.equal(counts["agent-1"].running, 1);
  assert.equal(counts["agent-1"].failed, 1);
  assert.equal(counts["agent-1"].settledIds.length, 5);
  assert.equal(counts["agent-1"].settledIds.includes(waitingIdleId), false);
  assert.equal(counts["agent-1"].settledIds.includes(nestedChildId), false);
  assert.deepEqual(counts["agent-1"].failedIds, ["66666666-6666-4666-8666-666666666666"]);

  // Backward-compatibility check: counts schema defaults missing `failed` to 0
  const parsedLegacyCounts = agContracts.subagentCountsRpc.output.parse({
    counts: { legacy: { total: 2, running: 1 } },
  });
  assert.deepEqual(parsedLegacyCounts.counts.legacy, { total: 2, running: 1, failed: 0 });

  // forget() clears caches cleanly
  reader.forget("agent-1");
});

test("SubagentReader extracts clean roster name from `Swarm Worker (<name>)` in subagents/*.json and marks SUBAGENT_STATE_KILLED", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-reg-");
  const parentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const workerId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const parentBrain = path.join(cliDir, "brain", parentId);

  writeJson(path.join(parentBrain, ".system_generated", "subagents", `${workerId}.json`), {
    conversationId: workerId,
    subagentDescriptor: { typeName: "worker", role: "Swarm Worker (i18n-sync)" },
    state: "SUBAGENT_STATE_KILLED",
  });
  writeJsonl(path.join(cliDir, "brain", workerId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: new Date().toISOString(),
      content: "<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #2</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: new Date().toISOString(),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Sync all Antigravity i18n strings</SYSTEM_MESSAGE>`,
    },
  ]);

  const reader = new SubagentReader(
    makeFakeContextReader({
      "agent-reg": { conversationId: parentId, closed: false, model: null },
    }),
    cliDir,
  );
  const list = await reader.list({}, "agent-reg");
  assert.equal(list.subagents.length, 1);
  assert.equal(list.subagents[0].origin, "swarm");
  assert.equal(list.subagents[0].role, "i18n-sync");
  assert.equal(list.subagents[0].state, "stopped");
  assert.equal(list.subagents[0].task, "Sync all Antigravity i18n strings");
});

test("transformToolCall transforms swarm add, kill, status, title, and model while letting models fall through", () => {
  const transforms = createAntigravityTimelineTransforms();
  const w1 = "11111111-1111-4111-8111-111111111111";
  const w2 = "22222222-2222-4222-8222-222222222222";

  // 1. swarm add (single completed)
  const addSingle = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-1",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "add", name: "swarm-backend", brief: "Upgrade subagent reader" },
      output: JSON.stringify({
        status: "added",
        name: "swarm-backend",
        conversation_id: w1,
      }),
    },
  });
  assert.equal(addSingle?.items.length, 1);
  assert.equal(addSingle.items[0].kind, agContracts.SUBAGENT_TIMELINE_KIND);
  agContracts.subagentCardSchema.parse(addSingle.items[0].data);
  assert.deepEqual(addSingle.items[0].data, {
    id: w1,
    role: "swarm-backend",
    type: "swarm",
    origin: "swarm",
    task: "Upgrade subagent reader",
    status: "completed",
  });

  // 2. swarm add (still running, no output yet -> single placeholder card)
  const addRunning = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-2",
    name: "swarm",
    status: "running",
    detail: {
      type: "unknown",
      input: { action: "add", name: "verifier", brief: "Run verification suite" },
      output: null,
    },
  });
  assert.equal(addRunning?.items.length, 1);
  assert.equal(addRunning.items[0].data.id, "");
  assert.equal(addRunning.items[0].data.role, "verifier");
  assert.equal(addRunning.items[0].data.origin, "swarm");

  // 3. swarm add (sharded multi-worker output)
  const addSharded = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-3",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "add", name: "audit", brief: "Audit module", tasks: ["auth", "billing"] },
      output: JSON.stringify({
        workers: [
          { name: "audit-1", conversation_id: w1 },
          { name: "audit-2", conversation_id: w2 },
        ],
      }),
    },
  });
  assert.equal(addSharded?.items.length, 2);
  assert.equal(addSharded.items[0].data.id, w1);
  assert.equal(addSharded.items[0].data.role, "audit-1");
  assert.equal(addSharded.items[0].data.origin, "swarm");
  assert.equal(addSharded.items[0].data.task, "Audit module — auth");
  assert.equal(addSharded.items[1].data.id, w2);
  assert.equal(addSharded.items[1].data.role, "audit-2");
  assert.equal(addSharded.items[1].data.task, "Audit module — billing");

  // 4. swarm status (excludes coordinator, normalizes working->running, waiting->idle, killed->stopped)
  const statusRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-4",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "status" },
      output: JSON.stringify({
        title: "Release Prep",
        members: [
          { name: "coordinator", role: "coordinator", state: "waiting", conversation_id: "00000000-0000-4000-8000-000000000000" },
          { name: "backend", conversation_id: w1, state: "working" },
          { name: "verifier", conversation_id: w2, state: "waiting" },
          { name: "old-worker", state: "killed" },
        ],
      }),
    },
  });
  assert.equal(statusRes?.items.length, 1);
  assert.equal(statusRes.items[0].kind, agContracts.SUBAGENT_LIST_TIMELINE_KIND);
  agContracts.subagentCheckSchema.parse(statusRes.items[0].data);
  assert.equal(statusRes.items[0].data.action, "swarm:status");
  assert.equal(statusRes.items[0].data.title, "Release Prep");
  assert.deepEqual(statusRes.items[0].data.states, [
    { id: w1, role: "backend", state: "running" },
    { id: w2, role: "verifier", state: "idle" },
    { id: "old-worker", role: "old-worker", state: "stopped" },
  ]);

  // 5. swarm kill
  const killRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-5",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "kill", name: "backend" },
      output: JSON.stringify({ status: "killed", name: "backend" }),
    },
  });
  assert.equal(killRes?.items[0].kind, agContracts.SUBAGENT_LIST_TIMELINE_KIND);
  assert.equal(killRes.items[0].data.action, "swarm:kill");
  assert.deepEqual(killRes.items[0].data.states, [{ id: "backend", role: "backend", state: "stopped" }]);

  // 6. swarm title
  const titleRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-6",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "title", title: "Align Antigravity subagents" },
      output: JSON.stringify({ status: "titled", title: "Align Antigravity subagents" }),
    },
  });
  assert.equal(titleRes?.items[0].kind, agContracts.SUBAGENT_LIST_TIMELINE_KIND);
  assert.equal(titleRes.items[0].data.action, "swarm:title");
  assert.equal(titleRes.items[0].data.title, "Align Antigravity subagents");

  // 7. swarm model
  const modelRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-7",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "model", name: "backend", model: "gemini-4-carbon-high" },
      output: JSON.stringify({ status: "switched", name: "backend", model: "gemini-4-carbon-high" }),
    },
  });
  assert.equal(modelRes?.items[0].kind, agContracts.SUBAGENT_LIST_TIMELINE_KIND);
  assert.equal(modelRes.items[0].data.action, "swarm:model");
  assert.equal(modelRes.items[0].data.title, "backend · gemini-4-carbon-high");

  // 8. swarm models falls through cleanly
  const modelsRes = transforms.transformToolCall({
    type: "tool_call",
    callId: "sw-8",
    name: "swarm",
    status: "completed",
    detail: {
      type: "unknown",
      input: { action: "models" },
      output: '{"models":[]}',
    },
  });
  assert.equal(modelsRes, undefined);
});

// ============================================================================
// 9. Antigravity i18n sync, subagent pill stability, and live locale teardown
// ============================================================================

function loadClientModulesWithMocks(loader) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react-native") {
      return {
        ScrollView: () => null,
        Text: () => null,
        View: () => null,
        Pressable: () => null,
        TextInput: () => null,
        ActivityIndicator: () => null,
        Image: () => null,
        Modal: () => null,
        Animated: {
          Value: function Value(v) { this._value = v; },
          View: () => null,
          timing: () => ({ start: () => {}, stop: () => {} }),
        },
        Easing: {
          cubic: (t) => t,
          out: (fn) => fn,
          linear: (t) => t,
        },
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        Platform: { OS: "ios", select: (obj) => obj.default ?? obj.ios },
        useWindowDimensions: () => ({ width: 1024, height: 768 }),
      };
    }
    if (id === "@getpaseo/plugin/client/ui") {
      return new Proxy({}, { get: () => () => null });
    }
    if (id === "@getpaseo/plugin/client") {
      return {
        defineTranslations: (spec) => ({
          ...spec,
          message: (key) => ({ key }),
        }),
        defineMessages: (spec) => ({
          ...spec,
          message: (key) => ({ key }),
        }),
        useTranslation: () => ({ t: (k) => k }),
        usePluginClient: () => ({}),
        usePluginRpc: () => ({ data: undefined }),
        useRpc: () => async () => ({}),
        useAgent: () => ({ agent: null }),
      };
    }
    if (id === "@tanstack/react-query") {
      return {
        useQuery: () => ({ data: undefined }),
        useMutation: () => ({ mutate: () => {} }),
        useQueryClient: () => ({ invalidateQueries: () => {} }),
      };
    }
    return originalLoad.call(this, id, parent, isMain);
  };
  try {
    return loader();
  } finally {
    Module._load = originalLoad;
  }
}

test("translateAntigravity syncs with setLanguageOverride, pluralizes _zero/_one/_other, interpolates {{name}}, falls back to en, and zh-CN avoids 子代理", (t) => {
  const { localeMod, messagesMod } = loadClientModulesWithMocks(() => ({
    localeMod: require("../client/locale.ts"),
    messagesMod: require("../client/antigravity/messages.ts"),
  }));
  const { setLanguageOverride } = localeMod;
  const { translateAntigravity } = messagesMod;

  t.after(() => setLanguageOverride("auto"));

  // zh-CN override
  setLanguageOverride("zh-CN");
  assert.equal(translateAntigravity("subagents.pill"), "蜂群");
  assert.equal(translateAntigravity("subagents.type.research"), "只读调研");
  assert.equal(translateAntigravity("subagents.type.self"), "通用");
  assert.equal(translateAntigravity("subagents.type.image-generator"), "图像生成");
  assert.equal(translateAntigravity("agents", { count: 0 }), "没有智能体");
  assert.equal(translateAntigravity("agents", { count: 1 }), "1 个智能体");
  assert.equal(translateAntigravity("agents", { count: 3 }), "3 个智能体");
  assert.equal(translateAntigravity("subagents.workspaceBadgeA11y", { count: 1 }), "蜂群：1 个成员运行中");
  assert.equal(translateAntigravity("subagents.workspaceBadgeA11y", { count: 4 }), "蜂群：4 个成员运行中");
  assert.equal(translateAntigravity("subagents.check.swarmKill", { count: 1 }), "停止了 1 个蜂群成员");
  assert.equal(translateAntigravity("subagents.check.swarmKill", { count: 2 }), "停止了 2 个蜂群成员");
  assert.equal(translateAntigravity("subagents.steps", { count: 1 }), "1 步");
  assert.equal(translateAntigravity("subagents.steps", { count: 5 }), "5 步");
  assert.equal(translateAntigravity("switched", { label: "工作" }), "已切换到「工作」");
  assert.equal(translateAntigravity("switchingNow", { label: "工作" }), "正在切换账号为「工作」，正在重载对话…");

  // en override
  setLanguageOverride("en");
  assert.equal(translateAntigravity("subagents.pill"), "Swarm");
  assert.equal(translateAntigravity("agents", { count: 0 }), "No agents");
  assert.equal(translateAntigravity("agents", { count: 1 }), "1 agent");
  assert.equal(translateAntigravity("agents", { count: 3 }), "3 agents");
  assert.equal(translateAntigravity("subagents.workspaceBadgeA11y", { count: 1 }), "Swarm: 1 running");
  assert.equal(translateAntigravity("subagents.workspaceBadgeA11y", { count: 4 }), "Swarm: 4 running");
  assert.equal(translateAntigravity("subagents.check.swarmKill", { count: 1 }), "Stopped 1 swarm worker");
  assert.equal(translateAntigravity("subagents.check.swarmKill", { count: 2 }), "Stopped 2 swarm workers");
  assert.equal(translateAntigravity("subagents.steps", { count: 1 }), "1 step");
  assert.equal(translateAntigravity("subagents.steps", { count: 5 }), "5 steps");
  assert.equal(translateAntigravity("switched", { label: "Work" }), "Switched to “Work”");
  assert.equal(translateAntigravity("switchingNow", { label: "Work" }), "Switching to “Work”, reloading conversation…");

  // Explicit localeOverride parameter + missing param placeholder preservation + missing key fallback
  assert.equal(translateAntigravity("subagents.pill", undefined, "zh-CN"), "蜂群");
  assert.equal(translateAntigravity("subagents.nested", {}), "Started by {{role}}");
  assert.equal(translateAntigravity("nonexistent.nested.key"), "nonexistent.nested.key");

  // zh-CN locale file must have zero occurrences of legacy "子代理"
  const zhFile = path.resolve(__dirname, "..", "client", "antigravity", "locales", "zh-CN.ts");
  const zhContent = fs.readFileSync(zhFile, "utf8");
  assert.equal(zhContent.includes("子代理"), false, "locales/zh-CN.ts must use 子智能体 instead of 子代理");

  // Placeholder parity: Paseo's real defineTranslations throws at load time if any
  // zh-CN key's {{placeholder}} set differs from en.
  const enTree = require("../client/antigravity/locales/en.ts").default;
  const zhTree = require("../client/antigravity/locales/zh-CN.ts").default;
  const flatten = (obj, prefix = "", out = {}) => {
    for (const [k, v] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object") flatten(v, full, out);
      else if (typeof v === "string") out[full] = v;
    }
    return out;
  };
  const placeholdersOf = (str) =>
    [...new Set([...str.matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)].map((m) => m[1]))].sort();
  const enFlat = flatten(enTree);
  const zhFlat = flatten(zhTree);
  for (const [k, zhVal] of Object.entries(zhFlat)) {
    assert.ok(k in enFlat, `zh-CN key missing in en: ${k}`);
    assert.deepEqual(
      placeholdersOf(zhVal),
      placeholdersOf(enFlat[k]),
      `Translation placeholders differ in zh-CN: ${k}`,
    );
  }
});

test("contributeAntigravityClient & observeAgents keep stable CornerRingIcon identities, skip redundant pill.update, refresh live titles on locale switch, and leak zero listeners on dispose", async (t) => {
  const { localeMod, agClientMod } = loadClientModulesWithMocks(() => ({
    localeMod: require("../client/locale.ts"),
    agClientMod: require("../client/antigravity/index.ts"),
  }));
  const { setLanguageOverride } = localeMod;
  const { contributeAntigravityClient } = agClientMod;

  t.after(() => setLanguageOverride("auto"));
  setLanguageOverride("zh-CN");

  let currentCounts = { total: 3, running: 2, failed: 0 };
  const agentRow = {
    id: "ag-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon-high",
    title: "Main",
    status: "running",
    metadata: {},
  };

  const pills = [];
  const panels = [];
  const badges = [];
  const commands = [];
  const footers = [];
  const slashes = [];
  const noop = () => {};

  function trackRegistration(list, spec) {
    const record = { spec, removed: false };
    list.push(record);
    return () => {
      record.removed = true;
    };
  }

  const fakeClient = {
    addSidebarFooterItem: (spec) => trackRegistration(footers, spec),
    addWorkspaceRowBadgeItem: (spec) => trackRegistration(badges, spec),
    addCommandCenterItem: (spec) => trackRegistration(commands, spec),
    addScreen: (spec) => trackRegistration(panels, spec),
    addAgentPanel: (spec) => trackRegistration(panels, spec),
    addSlashCommand: (spec) => trackRegistration(slashes, spec),
    addComposerItem: () => noop,
    addTimelineRenderer: () => noop,
    addTimelineTransformer: () => noop,
    openScreen: noop,
    openAgentPanel: noop,
    addComposerPill(spec) {
      const entry = {
        spec,
        current: { ...spec.button },
        updates: [],
        removed: false,
      };
      pills.push(entry);
      return {
        update(patch) {
          entry.updates.push(patch);
          entry.current = { ...entry.current, ...patch };
        },
        remove() {
          entry.removed = true;
        },
      };
    },
    async rpc(def) {
      if (def.name === "subagents.counts") {
        return { counts: { "ag-1": { ...currentCounts } } };
      }
      if (def.name === "accounts.list") {
        return {
          accounts: [],
          defaultAccountId: "default",
          agyPath: null,
          agyVersion: null,
          problems: [],
          fallback: { enabled: false, retries: 0, strategy: "order" },
          revision: 1,
        };
      }
      if (def.name === "orchestrator.get") {
        return { planner: null, executor: null, overrides: {}, planners: [], executors: [], error: null };
      }
      return {};
    },
    subscribe: () => ({ ready: Promise.resolve(), close: noop, unsubscribe: noop }),
    paseo: {
      agents: {
        async list() {
          return {
            entries: [{ agent: agentRow }],
            subscription: {
              subscribe(handlers) {
                handlers.snapshot({ entries: [{ agent: agentRow }] });
                return noop;
              },
              release: noop,
            },
          };
        },
      },
    },
  };

  const handle = contributeAntigravityClient(fakeClient, { consoleScreenId: "dsh-console" });
  try {
    // Allow initial async agents.list() snapshot to deliver the agent
    await Promise.resolve();
    await Promise.resolve();

    // Poll 1: running state
    await handle.observation.refreshSubagents();
    const subagentPill = pills.find((p) => p.spec.id === "subagents");
    assert.ok(subagentPill, "subagents composer pill should be registered");
    assert.equal(subagentPill.current.label, "蜂群");
    assert.equal(subagentPill.current.title, "蜂群");
    assert.equal(subagentPill.spec.button.behavior.kind, "popover");
    assert.equal(typeof subagentPill.spec.button.behavior.Content, "function");
    const runningIcon = subagentPill.current.icon;
    assert.equal(typeof runningIcon, "function");
    assert.equal(subagentPill.updates.length, 0);

    // Poll 2: unchanged visual state (still running, count changes from 2 to 1) -> zero pill.update calls
    currentCounts = { total: 4, running: 1, failed: 0 };
    await handle.observation.refreshSubagents();
    assert.equal(subagentPill.updates.length, 0, "pill.update must not be called when iconState/label/title are unchanged");

    // Poll 3: failed state -> updates once with distinct failed icon
    currentCounts = { total: 4, running: 0, failed: 1 };
    await handle.observation.refreshSubagents();
    assert.equal(subagentPill.updates.length, 1);
    const failedIcon = subagentPill.current.icon;
    assert.equal(typeof failedIcon, "function");
    assert.notEqual(failedIcon, runningIcon);

    // Poll 4: unchanged failed visual state -> zero extra pill.update calls
    currentCounts = { total: 4, running: 0, failed: 2 };
    await handle.observation.refreshSubagents();
    assert.equal(subagentPill.updates.length, 1);

    // Poll 5: idle state -> updates once with distinct idle icon
    currentCounts = { total: 4, running: 0, failed: 0 };
    await handle.observation.refreshSubagents();
    assert.equal(subagentPill.updates.length, 2);
    const idleIcon = subagentPill.current.icon;
    assert.equal(typeof idleIcon, "function");
    assert.notEqual(idleIcon, runningIcon);
    assert.notEqual(idleIcon, failedIcon);

    // Poll 6: back to running -> reuses exact same stable runningIcon identity
    currentCounts = { total: 4, running: 1, failed: 0 };
    await handle.observation.refreshSubagents();
    assert.equal(subagentPill.updates.length, 3);
    assert.equal(subagentPill.current.icon, runningIcon, "CornerRingIcon component identity must stay stable");

    // Initial zh-CN live titles
    assert.equal(panels.at(-1).spec.title, "蜂群");
    assert.equal(badges.at(-1).spec.title, "蜂群");
    assert.equal(commands.find((c) => c.spec.id === "refresh-quotas" && !c.removed).spec.title, "刷新所有 Antigravity 额度");
    assert.equal(commands.find((c) => c.spec.id === "open-artifacts" && !c.removed).spec.title, "打开 Antigravity 产物面板");

    // Switch locale to en -> pill and live titles update cleanly, removing old registrations
    setLanguageOverride("en");
    assert.equal(subagentPill.updates.length, 4);
    assert.equal(subagentPill.current.label, "Swarm");
    assert.equal(subagentPill.current.title, "Swarm");
    assert.equal(subagentPill.current.icon, runningIcon);

    const subagentPanels = panels.filter((p) => p.spec.id !== "artifacts");
    assert.equal(subagentPanels.length, 2);
    assert.equal(subagentPanels[0].removed, true);
    assert.equal(subagentPanels[1].spec.title, "Swarm");
    assert.equal(subagentPanels[1].removed, false);

    const artifactPanels = panels.filter((p) => p.spec.id === "artifacts");
    assert.equal(artifactPanels.length, 2);
    assert.equal(artifactPanels[0].removed, true);
    assert.equal(artifactPanels[1].spec.title, "Artifacts");
    assert.equal(artifactPanels[1].removed, false);

    assert.equal(badges.length, 2);
    assert.equal(badges[0].removed, true);
    assert.equal(badges[1].spec.title, "Swarm");
    assert.equal(badges[1].removed, false);

    const refreshCmds = commands.filter((c) => c.spec.id === "refresh-quotas");
    assert.equal(refreshCmds.length, 2);
    assert.equal(refreshCmds[0].removed, true);
    assert.equal(refreshCmds[1].spec.title, "Refresh Antigravity quotas");
    assert.equal(refreshCmds[1].removed, false);

    const artifactCmds = commands.filter((c) => c.spec.id === "open-artifacts");
    assert.equal(artifactCmds.length, 2);
    assert.equal(artifactCmds[0].removed, true);
    assert.equal(artifactCmds[1].spec.title, "Open Antigravity artifacts");
    assert.equal(artifactCmds[1].removed, false);
  } finally {
    handle.dispose();
  }

  // Every registration must be cleaned up on dispose()
  assert.ok(panels.every((r) => r.removed), "all agent panels must be removed on dispose");
  assert.ok(badges.every((r) => r.removed), "all workspace badges must be removed on dispose");
  assert.ok(commands.every((r) => r.removed), "all command center items must be removed on dispose");
  assert.ok(footers.every((r) => r.removed), "all sidebar footers must be removed on dispose");
  assert.ok(slashes.every((r) => r.removed), "all slash commands must be removed on dispose");
  assert.ok(pills.every((p) => p.removed), "all composer pills must be removed on dispose");

  // Toggling locale after dispose() must trigger zero callbacks (no leaked locale listeners)
  const countsAfterDispose = {
    panels: panels.length,
    badges: badges.length,
    commands: commands.length,
    footers: footers.length,
    slashes: slashes.length,
    pillUpdates: pills.reduce((sum, p) => sum + p.updates.length, 0),
  };
  setLanguageOverride("zh-CN");
  setLanguageOverride("en");
  assert.deepEqual(
    {
      panels: panels.length,
      badges: badges.length,
      commands: commands.length,
      footers: footers.length,
      slashes: slashes.length,
      pillUpdates: pills.reduce((sum, p) => sum + p.updates.length, 0),
    },
    countsAfterDispose,
    "disposed client handle must leak zero subscribeLocale listeners",
  );
});

test("Antigravity built-in tool names and mcp_paseo_* prefixes localize cleanly in zh-CN and en", () => {
  const { setLocale } = require("../client/locale.ts");
  const { toolLabel, toolIcon, toolCallData } = require("../client/tool-call-data.ts");

  const cases = [
    ["run_command", "运行命令", "Run command", { type: "shell", command: "ls" }, "SquareTerminal"],
    ["read_file", "读取", "Read", { type: "read", filePath: "/a.ts" }, "Eye"],
    ["edit_file", "编辑", "Edit", { type: "edit", filePath: "/a.ts" }, "Pencil"],
    ["write_file", "写入", "Write", { type: "write", filePath: "/a.ts" }, "Pencil"],
    ["grep_search", "搜索文件内容", "Grep", { type: "search" }, "Search"],
    ["find_by_name", "查找文件", "Find files", { type: "search" }, "Search"],
    ["list_dir", "列出目录", "List directory", { type: "unknown" }, "FolderOpen"],
    ["search_web", "网页搜索", "Search", { type: "search" }, "Globe"],
    ["read_url_content", "网页获取", "Fetch", { type: "fetch" }, "Eye"],
    ["manage_task", "管理后台任务", "Manage task", { type: "unknown" }, "Timer"],
    ["schedule", "定时任务", "Schedule", { type: "unknown" }, "CalendarClock"],
    ["update_steps", "更新任务清单", "Update tasks", { type: "unknown" }, "ListChecks"],
    ["ask_question", "提问", "Ask question", { type: "unknown" }, "MessageCircleQuestion"],
    ["invoke_subagent", "调用子智能体", "Invoke subagent", { type: "unknown" }, "Bot"],
    ["swarm", "管理蜂群", "Manage swarm", { type: "unknown" }, "Users"],
    ["post_message", "发布蜂群消息", "Post board message", { type: "unknown" }, "Send"],
    ["read_board", "读取蜂群公告板", "Read board", { type: "unknown" }, "ClipboardList"],
    ["swarm_wait", "等待蜂群消息", "Wait for swarm", { type: "unknown" }, "Hourglass"],
    ["list_resources", "列出 MCP 资源", "List MCP resources", { type: "unknown" }, "Server"],
    ["read_resource", "读取 MCP 资源", "Read MCP resource", { type: "unknown" }, "FileText"],
    ["paseo.get_agent_activity", "查看智能体活动", "Read agent activity", { type: "unknown" }, "Activity"],
    ["mcp_paseo_list_agents", "列出智能体", "List agents", { type: "unknown" }, "Bot"],
    ["agy-fast_fast.batch_search", "批量搜索", "Batch search", { type: "unknown" }, "Search"],
    ["mcp_agy-fast_fast_apply_edits", "批量编辑", "Apply edits", { type: "unknown" }, "Pencil"],
    ["fast.read_slices", "分段读取", "Read slices", { type: "unknown" }, "Eye"],
    ["mcp__agy-fast_fast__quick_outline", "代码大纲", "Quick outline", { type: "unknown" }, "FileCode"],
    ["run_checks", "并行检查", "Run checks", { type: "unknown" }, "SquareTerminal"],
  ];

  try {
    for (const [name, zh, en, detail, expectedIcon] of cases) {
      setLocale("zh-CN");
      assert.equal(toolLabel(name, detail), zh, `${name} zh-CN label`);
      assert.equal(toolIcon(name, detail), expectedIcon, `${name} icon`);
      assert.equal(
        toolCallData({ name, status: "completed", detail }, "complete").label,
        zh,
        `${name} toolCallData zh-CN`,
      );
      setLocale("en");
      assert.equal(toolLabel(name, detail), en, `${name} en label`);
    }
  } finally {
    setLocale(undefined);
  }
});

test("SubagentReader.toolSummaries maps exact and truncated run_command CommandLine to toolSummary", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-summaries-");
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const logFile = path.join(cliDir, "brain", parentId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const rows = [
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("paseo plugin reload dsh-paseo && paseo plugin ls"),
            toolSummary: JSON.stringify("重载并检查插件状态"),
          },
        },
        {
          name: "run_command",
          args: {
            // Simulate agy truncating a long CommandLine mid-JSON string
            CommandLine: '"node -e \'const longCommand = true; console.log(longCommand);\'',
            toolSummary: JSON.stringify("运行长脚本检查"),
          },
        },
        {
          name: "run_command",
          args: {
            // Simulate agy-cli's real compact-transcript truncation format (`\n<truncated N bytes>`)
            // plus a dangling backslash escape right before the cut
            CommandLine:
              '"python3 - <<\'PY\'\\nimport os, pty, select, time\\ndef ssh_run(host, user, password, cmd, timeout=30):\\n    pid, fd = pty.fork()\\n    task = \\"check-openwrt-link-1000m\\"\\\\\\n<truncated 2591 bytes>',
            toolSummary: JSON.stringify("检查 OpenWrt 网口速率"),
          },
        },
        {
          name: "run_command",
          args: {
            // Second long command sharing the exact same first 96 chars as the previous one
            CommandLine:
              '"python3 - <<\'PY\'\\nimport os, pty, select, time\\ndef ssh_run(host, user, password, cmd, timeout=30):\\n    pid, fd = pty.fork()\\n    task = \\"enable-macos-autologin\\"\n<truncated 1840 bytes>',
            toolSummary: JSON.stringify("写入 macOS 自动登录配置"),
          },
        },
      ],
    },
  ];
  fs.writeFileSync(logFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const context = {
    conversationId: async (_paseo, agentId) => (agentId === "agent-1" ? parentId : null),
  };
  const reader = new SubagentReader(context, cliDir);
  const summaries = await reader.toolSummaries({}, "agent-1");

  assert.equal(
    agContracts.matchAntigravityCommandSummary(summaries, "paseo plugin reload dsh-paseo && paseo plugin ls"),
    "重载并检查插件状态",
  );
  assert.equal(
    agContracts.matchAntigravityCommandSummary(
      summaries,
      "node -e 'const longCommand = true; console.log(longCommand);' && echo done",
    ),
    "运行长脚本检查",
  );
  assert.equal(
    agContracts.matchAntigravityCommandSummary(
      summaries,
      'python3 - <<\'PY\'\nimport os, pty, select, time\ndef ssh_run(host, user, password, cmd, timeout=30):\n    pid, fd = pty.fork()\n    task = "check-openwrt-link-1000m"\\\n    print(task)\nPY',
    ),
    "检查 OpenWrt 网口速率",
  );
  assert.equal(
    agContracts.matchAntigravityCommandSummary(
      summaries,
      'python3 - <<\'PY\'\nimport os, pty, select, time\ndef ssh_run(host, user, password, cmd, timeout=30):\n    pid, fd = pty.fork()\n    task = "enable-macos-autologin"\n    print(task)\nPY',
    ),
    "写入 macOS 自动登录配置",
  );
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, "echo unknown"), "");

  // Non-Antigravity agent returns empty map cleanly
  const empty = await reader.toolSummaries({}, "non-ag");
  assert.deepEqual(empty, { byCommand: {}, prefixes: [] });
});

test("SubagentReader.toolSummaries prefers transcript_full.jsonl, drops ambiguous prefixes, and avoids short-prefix collisions", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-summaries-full-");
  const parentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const logsDir = path.join(cliDir, "brain", parentId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const sharedBoilerplate =
    'set -e\nENV_PREFIX="env -i HOME=/home/yywl USER=yywl LOGNAME=yywl XDG_RUNTIME_DIR=/run/user/1000 PATH=/usr/local/bin:/usr/bin:/bin"\n';
  const cmd1 = `${sharedBoilerplate}systemctl --user stop orca && dpkg -l | tail -n 5`;
  const cmd2 = `${sharedBoilerplate}$ENV_PREFIX t3 up --lan && $ENV_PREFIX t3 status`;
  const cmdUnwritten = `${sharedBoilerplate}$ENV_PREFIX t3 pair --help`;
  const quotedStartCmd = '"echo" "hello world" && echo ok';
  const longCmd = `${"echo 'padding-line-for-body-limit-check'\n".repeat(170)}echo "tail-marker"`;
  assert.ok(longCmd.length > 6000);

  // Compact log has truncated entries; full log has native untruncated strings.
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 1,
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: `"${sharedBoilerplate.replace(/\n/g, "\\n")}\n<truncated 120 bytes>`,
            toolSummary: JSON.stringify("旧截断标题"),
          },
        },
      ],
    })}\n`,
  );
  fs.writeFileSync(
    path.join(logsDir, "transcript_full.jsonl"),
    `${[
      {
        step_index: 1,
        tool_calls: [
          { name: "run_command", args: { CommandLine: cmd1, toolSummary: "停止 Orca 服务并查看本次安装的依赖" } },
          { name: "run_command", args: { CommandLine: cmd2, toolSummary: "开启 T3 Code 局域网访问并检查状态" } },
          { name: "run_command", args: { CommandLine: quotedStartCmd, toolSummary: "执行带引号开头的命令" } },
          { name: "run_command", args: { CommandLine: longCmd, toolSummary: "运行超长脚本检查" } },
        ],
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n")}\n`,
  );

  const reader = new SubagentReader(
    { conversationId: async (_paseo, agentId) => (agentId === "agent-full" ? parentId : null) },
    cliDir,
  );
  const summaries = await reader.toolSummaries({}, "agent-full");

  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, cmd1), "停止 Orca 服务并查看本次安装的依赖");
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, cmd2), "开启 T3 Code 局域网访问并检查状态");
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, quotedStartCmd), "执行带引号开头的命令");
  // A brand-new command sharing the same >96-char boilerplate prefix must NOT inherit cmd1/cmd2's title!
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, cmdUnwritten), "");
  // A shorter command must NEVER reverse-match a longer stored prefix (`p.startsWith(norm)` regression).
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, "echo 'padding-line-for-body-limit-check'"), "");
  // A client-truncated >6000-char headline must still match via the long prefix.
  const clientTruncatedHeadline = `${longCmd.slice(0, 6000)}\n… [truncated]`;
  assert.equal(agContracts.matchAntigravityCommandSummary(summaries, clientTruncatedHeadline), "运行超长脚本检查");

  // Compact-only fallback: two distinct truncated commands colliding on the same prefix must be dropped as ambiguous.
  const compactOnlyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const compactDir = path.join(cliDir, "brain", compactOnlyId, ".system_generated", "logs");
  fs.mkdirSync(compactDir, { recursive: true });
  const sharedTrunc = '"ENV_PREFIX=\\"env -i HOME=/home/yywl USER=yywl LOGNAME=yywl\\"\n<truncated 300 bytes>';
  fs.writeFileSync(
    path.join(compactDir, "transcript.jsonl"),
    `${[
      {
        step_index: 1,
        tool_calls: [
          { name: "run_command", args: { CommandLine: sharedTrunc, toolSummary: JSON.stringify("查看 t3 connect 与 t3 up 用法") } },
          { name: "run_command", args: { CommandLine: sharedTrunc, toolSummary: JSON.stringify("查看 t3 pair 用法与局域网监听端口") } },
        ],
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n")}\n`,
  );
  const compactReader = new SubagentReader(
    { conversationId: async () => compactOnlyId },
    cliDir,
  );
  const compactSummaries = await compactReader.toolSummaries({}, "agent-compact");
  assert.deepEqual(compactSummaries.prefixes, [], "ambiguous collided prefix must be dropped");
  assert.equal(
    agContracts.matchAntigravityCommandSummary(
      compactSummaries,
      'ENV_PREFIX="env -i HOME=/home/yywl USER=yywl LOGNAME=yywl" t3 status',
    ),
    "",
  );
});

test("ThinkingTranslator detects English prose, chunks paragraphs, caches to disk, and rejects quota warnings", async (t) => {
  const { needsChineseTranslation, splitTranslationChunks, isPreviewReadyForTranslation } = require("../shared/translate-text.ts");
  const { ThinkingTranslator } = require("../server/translate.ts");

  assert.equal(needsChineseTranslation("Feature request asks for a return button in the full view."), true);
  assert.equal(needsChineseTranslation("正在检查 `InlineThinking` 和 `/workspace/project/paseo-dsh` 的渲染逻辑。"), false);
  assert.equal(needsChineseTranslation("ok"), false);

  // Streaming prefetch readiness
  assert.equal(isPreviewReadyForTranslation("Checking", "Checking", "streaming"), false);
  assert.equal(isPreviewReadyForTranslation("Checking files\nSecond line", "Checking files", "streaming"), true);
  assert.equal(
    isPreviewReadyForTranslation("Inspecting navigation props cleanly.", "Inspecting navigation props cleanly.", "streaming"),
    true,
  );
  assert.equal(isPreviewReadyForTranslation("Short", "Short", "complete"), true);

  const longEnglish = [
    "First paragraph explains the architecture in detail.",
    `${"Sentence explaining one step of the plan. ".repeat(14).trim()}`,
  ].join("\n\n");
  const plan = splitTranslationChunks(longEnglish, 200);
  assert.ok(plan.pieces.length >= 3, "long paragraph must be split into <= 200-char chunks");
  assert.ok(plan.pieces.every((p) => p.length <= 200), "every chunk respects maxLen");

  const dir = makeTempDir(t, "paseo-translate-cache-");
  const cacheFile = path.join(dir, "cache.json");
  let fetchCalls = 0;
  let quotaMode = false;
  const mockFetch = async (url) => {
    fetchCalls += 1;
    const q = new URL(String(url)).searchParams.get("q") || "";
    if (quotaMode) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          responseStatus: 200,
          responseData: { translatedText: "MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS" },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        responseStatus: 200,
        responseData: { translatedText: `译:${q}` },
      }),
    };
  };

  const translator1 = new ThinkingTranslator({
    cacheFile,
    fetchImpl: mockFetch,
    dshHomeDir: null,
    allowPublicFallback: true,
  });
  t.after(() => translator1.dispose());

  // Chinese text is skipped without hitting fetch
  const skipped = await translator1.translate("已经是一段中文思考内容，无需翻译。", "zh-CN");
  assert.equal(skipped.provider, "skip");
  assert.equal(fetchCalls, 0);

  // English text translates and preserves paragraphs
  const sample = "First thought paragraph.\n\nSecond thought paragraph.";
  const first = await translator1.translate(sample, "zh-CN");
  assert.equal(first.cached, false);
  assert.equal(first.provider, "mymemory");
  assert.equal(first.translated, "译:First thought paragraph.\n\n译:Second thought paragraph.");
  assert.equal(fetchCalls, 2);

  // Second call hits in-memory cache
  const second = await translator1.translate(sample, "zh-CN");
  assert.equal(second.cached, true);
  assert.equal(second.translated, first.translated);
  assert.equal(fetchCalls, 2);

  // Flush to disk and verify a fresh instance loads the persisted cache
  await translator1.flushCache();
  const translator2 = new ThinkingTranslator({
    cacheFile,
    fetchImpl: mockFetch,
    dshHomeDir: null,
    allowPublicFallback: true,
  });
  t.after(() => translator2.dispose());
  const persisted = await translator2.translate(sample, "zh-CN");
  assert.equal(persisted.cached, true);
  assert.equal(persisted.translated, first.translated);
  assert.equal(fetchCalls, 2);

  // MyMemory quota warning must reject and never poison cache
  quotaMode = true;
  await assert.rejects(() => translator2.translate("Another English thought that hits quota limit.", "zh-CN"));
});

test("ThinkingTranslator prefers dynamically discovered DSH openai-completions fast model and falls back to MyMemory", async (t) => {
  const { ThinkingTranslator, resolveDshTranslationEndpoint } = require("../server/translate.ts");
  const dshDir = makeTempDir(t, "paseo-dsh-translate-");
  const patchFile = path.join(dshDir, "profiles", "paseo", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(
    patchFile,
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      other:",
      "        api: openai-responses",
      "        apiKeyEnv: TEST_KEY",
      "        baseURL: https://example.invalid/v1",
      "        models:",
      "          - id: slow-responses-model",
      "      primary:",
      "        api: openai-completions",
      "        apiKeyEnv: TEST_TRANSLATE_KEY",
      "        baseURL: https://example.test/v1/",
      "        models:",
      "          - id: agy-acp/skip-me",
      "          - id: example-pro",
      "          - id: example-flash",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dshDir, ".credentials.yaml"), 'TEST_TRANSLATE_KEY: "dummy-secret-token"\n');

  const endpoint = await resolveDshTranslationEndpoint(dshDir, "paseo");
  assert.deepEqual(endpoint, {
    baseURL: "https://example.test/v1",
    apiKey: "dummy-secret-token",
    model: "example-flash",
  });

  const cacheFile = path.join(dshDir, "cache.json");
  let failDsh = false;
  const seenUrls = [];
  const mockFetch = async (url, init) => {
    const href = String(url);
    seenUrls.push(href);
    if (href.startsWith("https://example.test/v1/chat/completions")) {
      if (failDsh) return { ok: false, status: 503, json: async () => ({}) };
      const body = JSON.parse(init.body);
      assert.equal(body.model, "example-flash");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "DSH 译文：检查导航属性并接入返回按钮。" } }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        responseStatus: 200,
        responseData: { translatedText: "MyMemory 回退译文" },
      }),
    };
  };

  const translator = new ThinkingTranslator({
    cacheFile,
    fetchImpl: mockFetch,
    dshHomeDir: dshDir,
    profile: "paseo",
    allowPublicFallback: true,
  });
  t.after(() => translator.dispose());

  const dshRes = await translator.translate("Inspecting navigation props to add a return button.", "zh-CN");
  assert.equal(dshRes.provider, "dsh");
  assert.equal(dshRes.cached, false);
  assert.equal(dshRes.translated, "DSH 译文：检查导航属性并接入返回按钮。");

  // When DSH fails transiently, automatically falls back to MyMemory
  failDsh = true;
  const fallbackRes = await translator.translate("Another English paragraph when primary is down.", "zh-CN");
  assert.equal(fallbackRes.provider, "mymemory");
  assert.equal(fallbackRes.translated, "MyMemory 回退译文");
});

test("translate-text detects starting English and splits streaming thinking segments cleanly", () => {
  const { isLikelyStartingEnglish, splitStreamingThinkingSegments } = require("../shared/translate-text.ts");

  assert.equal(isLikelyStartingEnglish("The"), true);
  assert.equal(isLikelyStartingEnglish("Let's check"), true);
  assert.equal(isLikelyStartingEnglish("正在检查"), false);
  assert.equal(isLikelyStartingEnglish("A long English sentence that exceeds twenty four chars."), false);
  assert.equal(isLikelyStartingEnglish("12345"), false);

  // Streaming segment splitter keeps closed sentences stable and marks live tail open
  const streamingSegs = splitStreamingThinkingSegments(
    "First closed sentence. Second sentence still typing",
    "streaming",
  );
  assert.deepEqual(streamingSegs, [
    { text: "First closed sentence.", sep: " ", closed: true },
    { text: "Second sentence still typing", sep: "", closed: false },
  ]);

  const completeSegs = splitStreamingThinkingSegments(
    "First closed sentence. Second sentence done",
    "complete",
  );
  assert.deepEqual(completeSegs, [
    { text: "First closed sentence.", sep: " ", closed: true },
    { text: "Second sentence done", sep: "", closed: true },
  ]);

  const multilineSegs = splitStreamingThinkingSegments(
    "Line one heading\n\n```ts\nconst x = 1;\n```\nStill streaming line",
    "streaming",
  );
  assert.equal(multilineSegs[0].closed, true);
  assert.equal(multilineSegs[0].text, "Line one heading");
  assert.equal(multilineSegs[0].sep, "\n\n");
  assert.equal(multilineSegs[1].closed, true);
  assert.equal(multilineSegs[1].text, "```ts\nconst x = 1;\n```");
  assert.equal(multilineSegs[2].closed, false);
  assert.equal(multilineSegs[2].text, "Still streaming line");
});

test("resolveRealHome rejects profile-isolated HOME paths so account switching never creates symlink loops", () => {
  const { isProfileHomePath, resolveRealHome } = require("../server/antigravity/paths.ts");
  const profileHomePath = "/home/alice/.paseo/plugin-data/dsh-paseo/antigravity/profiles/a3bdf6066/home";
  const legacyProfileHomePath = "/home/alice/.paseo/plugin-data/antigravity-accounts/profiles/afbd62f31/home";

  assert.equal(isProfileHomePath(profileHomePath), true);
  assert.equal(isProfileHomePath(`${profileHomePath}/.gemini/config`), true);
  assert.equal(isProfileHomePath(legacyProfileHomePath), true);
  assert.equal(isProfileHomePath("/home/alice"), false);
  assert.equal(isProfileHomePath("/home/alice/.gemini/config"), false);

  // Uses passwd home when env HOME is a profile home
  assert.equal(resolveRealHome(profileHomePath, "/home/alice"), "/home/alice");
  // Falls back to stripping `.paseo/...` when passwd home is unavailable
  assert.equal(resolveRealHome(profileHomePath, ""), "/home/alice");
  assert.equal(resolveRealHome(legacyProfileHomePath, ""), "/home/alice");
  // Keeps normal user HOME untouched
  assert.equal(resolveRealHome("/home/alice", "/home/other"), "/home/alice");
});

test("OrchestratorSettings.supportsModel matches base model ids against effort-suffixed agy catalog entries", () => {
  const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");
  const settings = new OrchestratorSettings({});
  settings.catalogs.set("a1111111", {
    fetchedAt: Date.now(),
    identity: "user@example.com",
    models: [
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ],
  });

  // Base model id (what Paseo stores in agent.model) matches effort-suffixed agy catalog entries
  assert.equal(settings.supportsModel("a1111111", "gemini-4-neon"), true);
  assert.equal(settings.supportsModel("a1111111", "antigravity/gemini-4-neon"), true);
  // Exact effort variant still requires exact availability
  assert.equal(settings.supportsModel("a1111111", "gemini-4-neon-high"), true);
  assert.equal(settings.supportsModel("a1111111", "gemini-4-neon-xhigh"), false);
  // Orchestrator and missing models behave strictly
  assert.equal(settings.supportsModel("a1111111", "gemini-pro-orchestrator-neon"), true);
  assert.equal(settings.supportsModel("a1111111", "claude-opus-5-5"), false);
  // Uncached account stays unknown (null) so it is never falsely blocked
  assert.equal(settings.supportsModel("a2222222", "gemini-4-neon"), null);
});

test("FallbackController detects agy soft quota completions, parses reset delay, avoids false positives, and switches accounts", async () => {
  const {
    EXHAUSTED_THRESHOLD,
    FallbackController,
    exhausted,
    extractAgySoftFailureLine,
    extractSoftTurnFailure,
    parseResetDelayMs,
    resetOfExhausted,
  } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");

  assert.equal(EXHAUSTED_THRESHOLD, 0.01);
  assert.equal(parseResetDelayMs("⚠ Individual quota reached. Resets in 11m21s."), (11 * 60 + 21) * 1000);
  assert.equal(parseResetDelayMs("Resets in 1h1m24s."), (3600 + 60 + 24) * 1000);
  assert.equal(parseResetDelayMs("No reset info"), null);

  // Near-zero bucket (0.64%) counts as exhausted and provides reset timestamp
  const nearZeroGroups = [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: 0.00638,
          resetTime: "2026-11-27T08:04:52Z",
          disabled: false,
        },
      ],
    },
  ];
  assert.equal(exhausted(nearZeroGroups, "gemini"), true);
  assert.equal(resetOfExhausted(nearZeroGroups, "gemini"), Date.parse("2026-11-27T08:04:52Z"));

  // Soft-failure extraction: real agy messages match; prose/code/quotes never false-trigger
  const realQuotaMsg = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 11m21s.";
  assert.equal(extractAgySoftFailureLine(realQuotaMsg), realQuotaMsg);
  assert.equal(extractAgySoftFailureLine(`正在检查日志...\n\n${realQuotaMsg}`), realQuotaMsg);
  assert.equal(extractAgySoftFailureLine(`日志里看到 \`${realQuotaMsg}\``), null);
  assert.equal(extractAgySoftFailureLine(`> ${realQuotaMsg}`), null);
  assert.equal(extractAgySoftFailureLine(`- ${realQuotaMsg}`), null);
  assert.equal(extractAgySoftFailureLine(`\`\`\`\n${realQuotaMsg}\n\`\`\``), null);
  assert.equal(extractAgySoftFailureLine(`${realQuotaMsg}\n\n这是因为 agy acp 正常结束了回合。`), null);

  // Older turn warning must be ignored when a newer turn completed cleanly
  assert.equal(
    extractSoftTurnFailure(
      [
        { turnId: "t1", item: { type: "user_message", text: "first" } },
        { turnId: "t1", item: { type: "assistant_message", text: realQuotaMsg } },
        { turnId: "t2", item: { type: "user_message", text: "second" } },
        { turnId: "t2", item: { type: "assistant_message", text: "一切正常。" } },
      ],
      "t2",
    ),
    null,
  );

  // Already-noted turn must never re-trigger
  assert.equal(
    extractSoftTurnFailure(
      [
        { turnId: "t1", item: { type: "user_message", text: "hi" } },
        { turnId: "t1", item: { type: "assistant_message", text: realQuotaMsg } },
        { turnId: "t1", item: { type: "plugin", kind: agContracts.FALLBACK_TIMELINE_KIND } },
      ],
      "t1",
    ),
    null,
  );

  // End-to-end FallbackController on a `completed` turn with `⚠ Individual quota reached...`
  const metadata = {};
  const timelineNotes = [];
  let reloaded = 0;
  const sentPrompts = [];

  const fakeService = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 2, strategy: "reset" }),
    labelOf: (id) => (id === "default" ? "Ultra" : "mon"),
    requireAccount: (id) => (id === "default" ? null : { id: "a3bdf6066", label: "mon", unsafeDetail: null }),
    quotaFor: async () => ({ status: "signed-in" }),
    refreshOne: async () => {},
    knownQuota: (id) =>
      id === "default"
        ? [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.05, resetTime: null, disabled: false }] }]
        : [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: "2026-11-27T08:29:03Z", disabled: false }] }],
    state: async () => ({
      defaultAccountId: "default",
      accounts: [
        { id: "default", label: "Ultra", kind: "system", status: "signed-in", usable: true, fallbackEnabled: false },
        { id: "a3bdf6066", label: "mon", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };

  const models = new OrchestratorSettings(fakeService);
  models.catalogs.set("a3bdf6066", {
    fetchedAt: Date.now(),
    identity: "mon@example.com",
    models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
  });

  const controller = new FallbackController(fakeService, new PendingSwitches(), models);
  const { server, hooks } = createFakeServer();
  const unregister = controller.register(server);
  try {
    const turnAfter = hooks.find((h) => h.name === "agent.turn.after");
    assert.ok(turnAfter, "FallbackController must register agent.turn.after");

    const fakeAgentRef = {
      refresh: async () => ({
        agent: {
          id: "agent-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          status: "idle",
          archivedAt: null,
          metadata: { ...metadata },
        },
      }),
      setMetadata: async (patch) => {
        Object.assign(metadata, patch);
      },
      reload: async () => {
        reloaded += 1;
      },
      send: async (text) => {
        sentPrompts.push(text);
      },
      timeline: {
        refetch: async () => ({
          agent: {
            id: "agent-1",
            provider: "antigravity",
            model: "gemini-4-neon",
            metadata: { ...metadata },
          },
          entries: [
            { turnId: "turn-1", item: { type: "user_message", text: "帮我查一下" } },
            { turnId: "turn-1", item: { type: "assistant_message", text: realQuotaMsg } },
          ],
        }),
        append: async (item) => {
          timelineNotes.push(item);
        },
      },
    };
    const fakePaseo = { agents: { ref: () => fakeAgentRef } };

    const before = Date.now();
    await turnAfter.handler(
      {
        agent: { id: "agent-1", provider: "antigravity", metadata: {} },
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal: new AbortController().signal },
    );

    assert.equal(metadata[agContracts.ACCOUNT_METADATA_KEY], "a3bdf6066", "must switch account to backup profile");
    assert.equal(reloaded, 1, "must reload agent onto new account");
    assert.deepEqual(sentPrompts, ["Continue."], "must auto-continue on the new account");
    assert.equal(timelineNotes.length, 1);
    assert.equal(timelineNotes[0].kind, agContracts.FALLBACK_TIMELINE_KIND);
    assert.equal(timelineNotes[0].data.event, "switch");
    assert.equal(timelineNotes[0].data.reason, "quota");
    assert.equal(timelineNotes[0].data.from, "Ultra");
    assert.equal(timelineNotes[0].data.to, "mon");

    // Cooldown must use the parsed ~11m21s delay rather than the default 30m fallback
    const cooldowns = controller.cooldownsOf("default");
    assert.equal(cooldowns.length, 1);
    const delayMs = Date.parse(cooldowns[0].until) - before;
    assert.ok(delayMs >= 11 * 60_000 && delayMs <= 12 * 60_000, `expected ~11m21s cooldown, got ${delayMs}ms`);
  } finally {
    unregister();
    controller.dispose();
  }
});

// ============================================================================
// 10. Regression coverage for audit P0/P1 fixes (migration, fallback, swarm, signin, client transforms & tool-summaries)
// ============================================================================

test("migrateLegacyDataDir recovers partial migration when profiles/ exists but accounts.json is missing", async (t) => {
  const root = makeTempDir(t, "paseo-partial-mig-");
  const legacyDir = path.join(root, "antigravity-accounts");
  const targetDir = path.join(root, "dsh-paseo", "antigravity");

  writeJson(path.join(legacyDir, "accounts.json"), {
    version: 1,
    defaultAccountId: "a1234567",
    accounts: [{ id: "a1234567", label: "Recovered" }],
  });
  writeJson(path.join(legacyDir, "status.json"), { a1234567: { status: "signed-in" } });
  fs.mkdirSync(path.join(legacyDir, "profiles", "a1234567"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "profiles", "a1234567", "legacy.txt"), "legacy");

  // Simulate partial target state: profiles/ already exists with existing data, but accounts.json is missing.
  fs.mkdirSync(path.join(targetDir, "profiles", "a1234567"), { recursive: true });
  fs.writeFileSync(path.join(targetDir, "profiles", "a1234567", "existing.txt"), "keep-me");

  const res = await migrateLegacyDataDir({ legacyDir, targetDir });
  assert.equal(res.migrated, true);
  assert.deepEqual([...res.copiedEntries].sort(), ["accounts.json", "status.json"]);
  assert.equal(fs.readFileSync(path.join(targetDir, "profiles", "a1234567", "existing.txt"), "utf8"), "keep-me");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(targetDir, "accounts.json"), "utf8")).accounts[0].label,
    "Recovered",
  );
});

test("FallbackController.pickNext does not skip ids[0] when current account was removed, and resetOfExhausted ignores expired timestamps", async () => {
  const { FallbackController, resetOfExhausted } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");

  const now = Date.parse("2026-11-27T10:00:00Z");
  const groupsWithExpiredAndFuture = [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "b-expired",
          name: "Expired",
          window: "5h",
          remainingFraction: 0.0,
          resetTime: "2026-11-27T09:55:00Z",
          disabled: false,
        },
        {
          id: "b-future",
          name: "Future",
          window: "5h",
          remainingFraction: 0.005,
          resetTime: "2026-11-27T10:30:00Z",
          disabled: false,
        },
      ],
    },
  ];
  assert.equal(
    resetOfExhausted(groupsWithExpiredAndFuture, "gemini", now),
    Date.parse("2026-11-27T10:30:00Z"),
    "expired resetTime must be ignored in favor of future resetTime",
  );
  const onlyExpired = [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "b-expired",
          name: "Expired",
          window: "5h",
          remainingFraction: 0.0,
          resetTime: "2026-11-27T09:55:00Z",
          disabled: false,
        },
      ],
    },
  ];
  assert.equal(resetOfExhausted(onlyExpired, "gemini", now), null, "only expired timestamps must return null");

  const fakeService = {
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" }),
    knownQuota: () => [{ name: "Gemini Models", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null, disabled: false }] }],
    state: async () => ({
      defaultAccountId: "default",
      accounts: [
        { id: "default", label: "First", kind: "system", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "a2222222", label: "Second", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };
  const controller = new FallbackController(fakeService, new PendingSwitches());
  try {
    // Current account is no longer in `state.accounts` -> must start at index 0 (`default`), not skip it!
    const picked = await controller.pickNext("a9999999", new Set(["a9999999"]), "gemini-4-neon", "order");
    assert.equal(picked, "default");
  } finally {
    controller.dispose();
  }
});

test("SubagentReader keeps recreated swarm worker alive when members.json explicitly marks killed: false despite historical swarm kill by same name", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-recreate-");
  const parentId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const oldWorkerId = "10101010-1010-4010-8010-101010101010";
  const newWorkerId = "20202020-2020-4020-8020-202020202020";
  const parentBrain = path.join(cliDir, "brain", parentId);
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();

  writeJsonl(path.join(parentBrain, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-60_000),
      tool_calls: [{ name: "swarm", args: { action: '"add"', name: '"worker"', brief: '"Old task"' } }],
    },
    {
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-59_000),
      content: JSON.stringify({ status: "added", name: "worker", conversation_id: oldWorkerId }),
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-40_000),
      tool_calls: [{ name: "swarm", args: { action: '"kill"', name: '"worker"' } }],
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-39_500),
      content: '{"status":"killed","name":"worker"}',
    },
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-10_000),
      tool_calls: [{ name: "swarm", args: { action: '"add"', name: '"worker"', brief: '"Fresh task"' } }],
    },
    {
      step_index: 5,
      type: "GENERIC",
      status: "DONE",
      created_at: iso(-9_500),
      content: JSON.stringify({ status: "added", name: "worker", conversation_id: newWorkerId }),
    },
  ]);

  writeJson(path.join(parentBrain, ".system_generated", "swarm", "members.json"), {
    title: "Recreated Worker Test",
    members: {
      coordinator: { conversation_id: parentId, role: "coordinator", killed: false },
      worker: { conversation_id: newWorkerId, role: "worker", wake_mode: "working", killed: false },
    },
  });

  writeJsonl(path.join(cliDir, "brain", oldWorkerId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-59_000),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Old task</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-50_000),
      tool_calls: [{ name: "read_file", args: { Path: '"/repo/old.ts"' } }],
    },
  ]);
  writeJsonl(path.join(cliDir, "brain", newWorkerId, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-9_000),
      content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Fresh task</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-2_000),
      tool_calls: [{ name: "read_file", args: { Path: '"/repo/new.ts"' } }],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "RUNNING",
      created_at: iso(-1_000),
      content: "running",
    },
  ]);

  const reader = new SubagentReader(
    makeFakeContextReader({ "agent-recreate": { conversationId: parentId, closed: false, model: null } }),
    cliDir,
  );
  const list = await reader.list({}, "agent-recreate");
  const byId = new Map(list.subagents.map((s) => [s.id, s]));
  assert.equal(byId.get(oldWorkerId)?.state, "stopped", "old killed worker stays stopped");
  assert.equal(byId.get(newWorkerId)?.state, "running", "recreated worker with members.json killed:false must stay running");
});

test("SignInManager redacts OAuth codes containing +/=% and access_token key-values from failure messages", async (t) => {
  const prevPaseoHome = process.env.PASEO_HOME;
  const root = makeTempDir(t, "paseo-signin-redact-");
  process.env.PASEO_HOME = path.join(root, "paseo-home");
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const { SignInManager } = require("../server/antigravity/signin.ts");
  const { profileHome } = require("../server/antigravity/paths.ts");
  const accountId = "a1b2c3d4";
  fs.mkdirSync(profileHome(accountId), { recursive: true });

  const oauthCode = "4/0AeanS0+AbCdEfGhIjKlMnOpQrStUvWxYz%2F12345==";
  const fakeAgy = makeExecutable(
    path.join(root, "fake-agy.js"),
    `#!${process.execPath}
const fs = require("node:fs");
const logIdx = process.argv.indexOf("--log-file");
if (logIdx >= 0 && process.argv[logIdx + 1]) {
  fs.writeFileSync(process.argv[logIdx + 1], "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set\\n");
}
process.stdout.write("Open https://accounts.google.com/o/oauth2/auth?state=st-123\\n");
process.stdin.once("data", (chunk) => {
  const pasted = chunk.toString("utf8").trim();
  process.stderr.write("exchange failed for " + pasted + " access_token=ya29.SecretValue+With/Chars==\\n");
  process.exit(1);
});
`,
  );

  const mgr = new SignInManager();
  t.after(() => mgr.cancelAll());
  const started = await mgr.start(fakeAgy, accountId);
  await assert.rejects(
    () => mgr.submit(started.loginId, oauthCode),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes("AeanS0"), false, `raw OAuth code leaked in error: ${err.message}`);
      assert.equal(err.message.includes("ya29.SecretValue"), false, `access_token leaked in error: ${err.message}`);
      assert.match(err.message, /<redacted>/);
      return true;
    },
  );
});

test("tool-summaries client cache throttles fetches within STALE_MS and evicts idle entries even when oldest entry has active listeners", async (t) => {
  // Minimal isolated React hook harness for `useAntigravityCommandSummary`.
  function createReactStub() {
    let activeInst = null;
    const stub = {
      useState(init) {
        const inst = activeInst;
        const idx = inst.cursor++;
        if (!(idx in inst.states)) {
          inst.states[idx] = typeof init === "function" ? init() : init;
        }
        const setState = (next) => {
          inst.states[idx] = typeof next === "function" ? next(inst.states[idx]) : next;
        };
        return [inst.states[idx], setState];
      },
      useRef(init) {
        const inst = activeInst;
        const idx = inst.cursor++;
        if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
        return inst.refs[idx];
      },
      useEffect(fn, deps) {
        const inst = activeInst;
        const idx = inst.cursor++;
        const prev = inst.effects[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) {
          inst.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
        }
      },
    };
    function mount(renderFn) {
      const inst = { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], lastResult: undefined };
      const render = () => {
        inst.cursor = 0;
        inst.pendingEffects = [];
        activeInst = inst;
        try {
          inst.lastResult = renderFn();
        } finally {
          activeInst = null;
        }
        for (const eff of inst.pendingEffects) {
          eff.prevCleanup?.();
          const cleanup = eff.fn();
          inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
        }
        return inst.lastResult;
      };
      const unmount = () => {
        for (const eff of inst.effects) eff?.cleanup?.();
        inst.effects = [];
      };
      render();
      return { render, unmount };
    }
    return { stub, mount };
  }

  const { stub, mount } = createReactStub();
  const originalLoad = Module._load;
  const modPath = require.resolve("../client/antigravity/tool-summaries.ts");
  delete require.cache[modPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(modPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[modPath];
  });

  const calls = new Map();
  const unregister = mod.registerAntigravityToolSummariesReader(async (agentId) => {
    calls.set(agentId, (calls.get(agentId) ?? 0) + 1);
    return {
      byCommand: { [`cmd-${agentId}`]: `摘要-${agentId}` },
      prefixes: [],
    };
  });
  t.after(() => unregister());

  // 1. Throttling: two rows for the same agent within STALE_MS trigger only one RPC fetch.
  const rowA = mount(() => mod.useAntigravityCommandSummary("ag-sticky", "cmd-ag-sticky", "completed", "r1", true));
  const rowB = mount(() => mod.useAntigravityCommandSummary("ag-sticky", "other-cmd", "completed", "r2", true));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls.get("ag-sticky"), 1, "same-agent rows within STALE_MS must share a single fetch");
  assert.equal(rowA.render(), "摘要-ag-sticky");
  rowB.unmount();

  // 2. LRU eviction: keep `ag-sticky` mounted (active listener) at the head, then mount/unmount 45 other agents.
  //    Idle older agents (e.g. `ag-idle-0`) must be evicted instead of being blocked by active `ag-sticky`.
  for (let i = 0; i < 45; i += 1) {
    const id = `ag-idle-${i}`;
    const h = mount(() => mod.useAntigravityCommandSummary(id, `cmd-${id}`, "completed", `r-${i}`, true));
    await Promise.resolve();
    h.unmount();
  }
  await new Promise((r) => setTimeout(r, 15));
  // `ag-sticky` is still cached (active listener kept it); `ag-idle-0` was evicted so remounting returns "" before re-fetch.
  assert.equal(rowA.render(), "摘要-ag-sticky");
  const probeEvicted = mount(() => mod.useAntigravityCommandSummary("ag-idle-0", "cmd-ag-idle-0", "completed", "probe", true));
  assert.equal(probeEvicted.render(), "", "evicted idle entry must not remain cached when oldest entry had active listeners");
  probeEvicted.unmount();
  rowA.unmount();
});

test("after-turn deferred switch prevents FallbackController from blaming the newly switched account when agent.turn.after handlers run serially", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches, registerHooks } = require("../server/antigravity/hooks.ts");

  const metadata = { [agContracts.ACCOUNT_METADATA_KEY]: "default" };
  let reloaded = 0;
  const sentPrompts = [];
  const timelineNotes = [];
  const storeMap = new Map([
    ["a2222222", { id: "a2222222", label: "Account B", unsafeDetail: null }],
    ["a3333333", { id: "a3333333", label: "Account C", unsafeDetail: null }],
  ]);

  const fakeService = {
    store: { get: (id) => storeMap.get(id) },
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" }),
    labelOf: (id) => (id === "default" ? "Account A" : storeMap.get(id)?.label ?? id),
    requireAccount: (id) => (id === "default" ? null : storeMap.get(id) ?? null),
    quotaFor: async () => ({ status: "signed-in" }),
    refreshOne: async () => {},
    knownQuota: () => [
      {
        name: "Gemini Models",
        buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null, disabled: false }],
      },
    ],
    state: async () => ({
      defaultAccountId: "default",
      accounts: [
        { id: "default", label: "Account A", kind: "system", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "a2222222", label: "Account B", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "a3333333", label: "Account C", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };

  const pending = new PendingSwitches();
  const controller = new FallbackController(fakeService, pending);
  const { server, hooks } = createFakeServer();
  // Match real registration order in `server/antigravity/index.ts`: hooks first, then fallback.
  const hookRemovers = registerHooks(server, fakeService, pending, controller, { registerOpenBefore: false });
  const unregisterFallback = controller.register(server);

  const fakeAgentRef = {
    refresh: async () => ({
      agent: {
        id: "agent-serial",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        archivedAt: null,
        metadata: { ...metadata },
      },
    }),
    setMetadata: async (patch) => {
      Object.assign(metadata, patch);
    },
    reload: async () => {
      reloaded += 1;
    },
    send: async (text) => {
      sentPrompts.push(text);
    },
    timeline: {
      refetch: async () => ({ agent: { id: "agent-serial", provider: "antigravity", model: "gemini-4-neon", metadata: { ...metadata } }, entries: [] }),
      append: async (item) => {
        timelineNotes.push(item);
      },
    },
  };
  const fakePaseo = { agents: { ref: () => fakeAgentRef } };

  try {
    // Schedule an after-turn switch from Account A (`default`) -> Account B (`a2222222`).
    pending.set("agent-serial", "a2222222");

    // Paseo dispatches all `agent.turn.after` handlers serially for the failed turn on Account A.
    const turnAfterHooks = hooks.filter((h) => h.name === "agent.turn.after");
    assert.ok(turnAfterHooks.length >= 3);
    const failedEvent = {
      agent: { id: "agent-serial", provider: "antigravity", metadata: { ...metadata } },
      turnId: "turn-fail-1",
      outcome: { kind: "failed", error: { message: "429 resource_exhausted" } },
    };
    for (const hook of turnAfterHooks) {
      await hook.handler(failedEvent, { paseo: fakePaseo, signal: new AbortController().signal });
    }

    assert.equal(metadata[agContracts.ACCOUNT_METADATA_KEY], "a2222222", "must stay on newly switched Account B without bouncing to C");
    assert.equal(reloaded, 1, "must reload exactly once for the deferred switch");
    assert.deepEqual(sentPrompts, [], "must not auto-send Continue. after a deferred manual switch");
    assert.deepEqual(controller.cooldownsOf("a2222222"), [], "healthy Account B must not receive cooldown for Account A's failure");
    assert.equal(timelineNotes.length, 0, "must not record a fallback switch event for the deferred manual switch");

    // Starting the next turn clears deferred-turn suppression so genuine failures on Account B still trigger fallback to C.
    const turnBeforeHooks = hooks.filter((h) => h.name === "agent.turn.before");
    for (const hook of turnBeforeHooks) {
      await hook.handler(
        { agent: { id: "agent-serial", provider: "antigravity", metadata: { ...metadata } } },
        { paseo: fakePaseo, signal: new AbortController().signal },
      );
    }
    const nextFailEvent = {
      agent: { id: "agent-serial", provider: "antigravity", metadata: { ...metadata } },
      turnId: "turn-fail-2",
      outcome: { kind: "failed", error: { message: "429 resource_exhausted" } },
    };
    for (const hook of turnAfterHooks) {
      await hook.handler(nextFailEvent, { paseo: fakePaseo, signal: new AbortController().signal });
    }
    assert.equal(metadata[agContracts.ACCOUNT_METADATA_KEY], "a3333333", "subsequent genuine failure on B must fall back to C");
    assert.equal(controller.cooldownsOf("a2222222").length, 1);
    assert.deepEqual(sentPrompts, ["Continue."]);
  } finally {
    unregisterFallback();
    for (const remove of hookRemovers) remove();
    controller.dispose();
  }
});

test("SubagentReader extracts Chinese swarm displayName from board brief & plan.json while preserving raw roster role, and duration formats zh-CN minutes cleanly", async (t) => {
  const { duration } = require("../client/antigravity/format.ts");

  // Duration must format minutes in zh-CN cleanly without iOS/Hermes ICU multiplying minutes by 60
  assert.equal(duration("2026-11-27T08:00:00Z", "2026-11-27T08:00:42Z", "zh-CN"), "42 秒");
  assert.equal(duration("2026-11-27T08:00:00Z", "2026-11-27T08:29:00Z", "zh-CN"), "29 分钟");
  assert.equal(duration("2026-11-27T08:00:00Z", "2026-11-27T09:15:00Z", "zh-CN"), "1 小时 15 分");
  assert.equal(duration("2026-11-27T08:00:00Z", "2026-11-27T10:00:00Z", "zh-CN"), "2 小时");

  // Pure contract helpers
  assert.equal(
    agContracts.extractSwarmBriefLabel("@audit-server-ag 你是「Antigravity 服务端审查员」，本阶段只读审查"),
    "Antigravity 服务端审查员",
  );
  assert.equal(
    agContracts.extractSwarmBriefLabel("@verifier 你是本蜂群的「独立代码复审与验收员（只读，严禁修改任何文件）」"),
    "独立代码复审与验收员",
  );
  assert.equal(
    agContracts.extractSwarmBriefLabel("@monitor You are this swarm's stall monitor."),
    null,
  );
  assert.equal(
    agContracts.cleanSwarmPlanLabel("Antigravity 客户端 P1 修复（待复审）"),
    "Antigravity 客户端 P1 修复",
  );

  // SubagentReader end-to-end with members.json + plan.json + board.jsonl
  const cliDir = makeTempDir(t, "paseo-ag-swarm-zh-");
  const parentId = "11111111-1111-4111-8111-111111111111";
  const workerA = "22222222-2222-4222-8222-222222222222";
  const workerB = "33333333-3333-4333-8333-333333333333";
  const monitorId = "44444444-4444-4444-8444-444444444444";

  const swarmPath = path.join(cliDir, "brain", parentId, ".system_generated", "swarm");
  writeJson(path.join(swarmPath, "members.json"), {
    title: "审查未推送改动并修复 P1+ 问题",
    members: {
      "audit-server-ag": { conversation_id: workerA, role: "worker", phase: "KILLED", killed: true },
      "audit-client-ag": { conversation_id: workerB, role: "worker", phase: "KILLED", killed: true },
      monitor: { conversation_id: monitorId, role: "worker", phase: "KILLED", killed: true },
    },
  });
  writeJson(path.join(swarmPath, "plan.json"), {
    tasks: {
      "audit-server-ag": "Antigravity 服务端 P0/P1 修复（待复审）",
      "audit-client-ag": "Antigravity 客户端 P1 修复（待复审）",
      monitor: "监控蜂群停滞状态",
    },
  });
  fs.writeFileSync(
    path.join(swarmPath, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@audit-server-ag 你是「Antigravity 服务端审查员」，只读审查。" }),
      JSON.stringify({ seq: 2, agent: "coordinator", text: "@audit-client-ag 请检查 client/antigravity 目录。" }),
      JSON.stringify({ seq: 3, agent: "coordinator", text: "@monitor You are this swarm's stall monitor." }),
    ].join("\n") + "\n",
  );

  for (const id of [workerA, workerB, monitorId]) {
    const log = path.join(cliDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(
      log,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-27T08:00:00Z" }) + "\n",
    );
  }

  const reader = new SubagentReader(
    { conversationOf: async () => ({ conversationId: parentId, closed: false }) },
    cliDir,
  );
  const listed = await reader.list({}, "agent-zh");
  const parsed = agContracts.subagentListSchema.parse(listed);
  const byRole = new Map(parsed.subagents.map((s) => [s.role, s]));
  assert.equal(byRole.get("audit-server-ag")?.displayName, "Antigravity 服务端审查员");
  assert.equal(byRole.get("audit-client-ag")?.displayName, "Antigravity 客户端 P1 修复");
  // Built-in monitor leaves displayName null so client localizes it to "监工" (zh-CN) / "monitor" (en)
  assert.equal(byRole.get("monitor")?.displayName, null);
});

test("swarm displayName helpers and SubagentReader guard against prototype-key collisions and non-string/non-CJK edge cases", async (t) => {
  // Defensive non-string handling
  for (const bad of [Object, 123, {}, [], true, null, undefined]) {
    assert.equal(agContracts.extractSwarmBriefLabel(bad), null);
    assert.equal(agContracts.cleanSwarmPlanLabel(bad), null);
  }

  // cleanSwarmPlanLabel strips trailing parens BEFORE checking CJK, matching extractSwarmBriefLabel
  assert.equal(agContracts.cleanSwarmPlanLabel("Fix bug（中文备注）"), null);
  assert.equal(agContracts.cleanSwarmPlanLabel("Fix bug (待复审)"), null);
  assert.equal(agContracts.cleanSwarmPlanLabel("Fix pure English task"), null);
  const truncated = agContracts.cleanSwarmPlanLabel("这是一个非常非常非常非常非常非常非常非常非常长的中文任务标题");
  assert.equal(truncated?.length, 28);
  assert.ok(truncated?.endsWith("…"));

  // Explicit "角色：「...」" syntax
  assert.equal(agContracts.extractSwarmBriefLabel("@worker-1 角色：「离线门禁验证员」"), "离线门禁验证员");

  // Prototype-key worker names (`constructor`, `toString`) must not collide with Object.prototype in plan.json lookup
  const cliDir = makeTempDir(t, "paseo-ag-swarm-proto-");
  const parentId = "55555555-5555-4555-8555-555555555555";
  const ctorId = "66666666-6666-4666-8666-666666666666";
  const toStrId = "77777777-7777-4777-8777-777777777777";

  const swarmPath = path.join(cliDir, "brain", parentId, ".system_generated", "swarm");
  writeJson(path.join(swarmPath, "members.json"), {
    title: "原型键回归测试",
    members: {
      constructor: { conversation_id: ctorId, role: "worker", phase: "KILLED", killed: true },
      toString: { conversation_id: toStrId, role: "worker", phase: "KILLED", killed: true },
    },
  });
  writeJson(path.join(swarmPath, "plan.json"), {
    tasks: {
      "other-worker": "其他成员任务",
    },
  });
  fs.writeFileSync(
    path.join(swarmPath, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@constructor Inspect build config." }),
      JSON.stringify({ seq: 2, agent: "coordinator", text: "@toString Inspect formatting helpers." }),
    ].join("\n") + "\n",
  );

  for (const id of [ctorId, toStrId]) {
    const log = path.join(cliDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(
      log,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-27T08:00:00Z" }) + "\n",
    );
  }

  const reader = new SubagentReader(
    { conversationOf: async () => ({ conversationId: parentId, closed: false }) },
    cliDir,
  );
  const listed = await reader.list({}, "agent-proto");
  const parsed = agContracts.subagentListSchema.parse(listed);
  const byRole = new Map(parsed.subagents.map((s) => [s.role, s]));
  assert.equal(byRole.get("constructor")?.role, "constructor");
  assert.equal(byRole.get("constructor")?.displayName, null);
  assert.equal(byRole.get("toString")?.role, "toString");
  assert.equal(byRole.get("toString")?.displayName, null);
});

test("Antigravity UsageSource uses dedicated antigravity-icon.svg packaged at plugin root (not DeepSeek whale icon.svg)", () => {
  const { createUsageSource } = require("../server/antigravity/usage.ts");
  const source = createUsageSource({});
  assert.equal(source.icon, "antigravity-icon.svg");

  const pluginRoot = path.resolve(__dirname, "..");
  const agyIconPath = path.join(pluginRoot, "antigravity-icon.svg");
  const dshIconPath = path.join(pluginRoot, "icon.svg");
  assert.equal(fs.existsSync(agyIconPath), true, "antigravity-icon.svg must exist at plugin root");

  const agySvg = fs.readFileSync(agyIconPath, "utf8");
  const dshSvg = fs.readFileSync(dshIconPath, "utf8");
  assert.notEqual(agySvg, dshSvg, "antigravity-icon.svg must not duplicate the DeepSeek whale icon.svg");
  assert.match(agySvg, /viewBox="8\.8 10\.5 94 94"/);
  assert.match(agySvg, /id="agy-usage-body"/);

  const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
  assert.equal(Array.isArray(pkg.files) && pkg.files.includes("antigravity-icon.svg"), true);
});

test("extractGeminiQuota returns only Gemini 5h and weekly active buckets", () => {
  const { extractGeminiQuota } = require("../client/antigravity/accountQuota.ts");

  assert.equal(extractGeminiQuota(null), null);
  assert.equal(extractGeminiQuota([]), null);
  // Non-Gemini groups (e.g. Claude/GPT or Argon) must NOT be returned
  assert.equal(
    extractGeminiQuota([
      {
        name: "Claude and GPT models",
        buckets: [
          { id: "c5", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null, disabled: false },
          { id: "cw", name: "weekly", window: "weekly", remainingFraction: 0.7, resetTime: null, disabled: false },
        ],
      },
      {
        name: "Gemini Argon",
        buckets: [
          { id: "a5", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: null, disabled: false },
        ],
      },
    ]),
    null,
  );

  // Picks Gemini 5h and weekly while skipping disabled buckets
  const res = extractGeminiQuota([
    {
      name: "Claude and GPT models",
      buckets: [{ id: "c5", name: "5h", window: "5h", remainingFraction: 0.1, resetTime: null, disabled: false }],
    },
    {
      name: "Gemini models",
      buckets: [
        { id: "g5-off", name: "5h", window: "5h", remainingFraction: 0.2, resetTime: null, disabled: true },
        { id: "g5", name: "5h", window: "5h", remainingFraction: 0.82, resetTime: null, disabled: false },
        { id: "gw", name: "weekly", window: "weekly", remainingFraction: 0.64, resetTime: null, disabled: false },
      ],
    },
  ]);
  assert.equal(res?.fiveHour?.id, "g5");
  assert.equal(res?.fiveHour?.remainingFraction, 0.82);
  assert.equal(res?.weekly?.id, "gw");
  assert.equal(res?.weekly?.remainingFraction, 0.64);
});

test("subagentsArchive persists non-destructively, never hides running workers, bounds size, and updates effective counts", async () => {
  const { SUBAGENTS_ARCHIVED_METADATA_KEY } = require("../shared/pill-metadata.ts");
  const {
    MAX_ARCHIVED_SUBAGENT_IDS,
    archivedSubagentsFromMetadata,
    archiveSubagentIds,
    createSubagentsArchiveStore,
    effectiveSubagentCount,
    isSubagentArchived,
    partitionSubagents,
    serializeArchivedSubagents,
    unarchiveSubagentId,
  } = require("../client/antigravity/subagentsArchive.ts");

  // Parsing untrusted metadata
  assert.equal(archivedSubagentsFromMetadata(null).size, 0);
  assert.equal(archivedSubagentsFromMetadata({ [SUBAGENTS_ARCHIVED_METADATA_KEY]: 123 }).size, 0);
  assert.deepEqual(
    [...archivedSubagentsFromMetadata({ [SUBAGENTS_ARCHIVED_METADATA_KEY]: " a1 , a2, , a1 " })],
    ["a1", "a2"],
  );

  // Deduplication and bounding to latest MAX_ARCHIVED_SUBAGENT_IDS
  const many = Array.from({ length: MAX_ARCHIVED_SUBAGENT_IDS + 5 }, (_, i) => `id-${i}`);
  const serialized = serializeArchivedSubagents(many);
  const parts = serialized.split(",");
  assert.equal(parts.length, MAX_ARCHIVED_SUBAGENT_IDS);
  assert.equal(parts[0], "id-5");
  assert.equal(parts[parts.length - 1], `id-${MAX_ARCHIVED_SUBAGENT_IDS + 4}`);

  // Live subagents/swarm workers (`running` and standby `idle`) are never treated as archived
  const archivedSet = new Set(["s-run", "s-idle", "s-done", "s-fail"]);
  assert.equal(isSubagentArchived({ id: "s-run", state: "running" }, archivedSet), false);
  assert.equal(isSubagentArchived({ id: "s-idle", state: "idle" }, archivedSet), false);
  assert.equal(isSubagentArchived({ id: "s-done", state: "done" }, archivedSet), true);
  assert.equal(isSubagentArchived({ id: "s-fail", state: "failed" }, archivedSet), true);

  const parted = partitionSubagents(
    [
      { id: "s-run", state: "running" },
      { id: "s-idle", state: "idle" },
      { id: "s-done", state: "done" },
      { id: "s-fail", state: "failed" },
      { id: "s-keep", state: "done" },
    ],
    archivedSet,
  );
  assert.deepEqual(parted.live.map((s) => s.id), ["s-run"]);
  assert.deepEqual(parted.idle.map((s) => s.id), ["s-idle"]);
  assert.deepEqual(parted.settled.map((s) => s.id), ["s-keep"]);
  assert.deepEqual(parted.archivedList.map((s) => s.id), ["s-done", "s-fail"]);

  // Effective pill counts hide archived terminal items while keeping live running & standby idle visible
  assert.deepEqual(
    effectiveSubagentCount(
      { total: 4, running: 0, failed: 1, settledIds: ["s-done", "s-fail", "s-keep"], failedIds: ["s-fail"] },
      new Set(["s-done", "s-fail", "s-idle"]),
    ),
    { total: 2, running: 0, failed: 0 },
  );
  assert.deepEqual(
    effectiveSubagentCount(
      { total: 3, running: 0, failed: 1, settledIds: ["s-done", "s-fail", "s-keep"], failedIds: ["s-fail"] },
      new Set(["s-done", "s-fail"]),
    ),
    { total: 1, running: 0, failed: 0 },
  );
  assert.deepEqual(
    effectiveSubagentCount(
      { total: 2, running: 0, failed: 1, settledIds: ["s-done", "s-fail"], failedIds: ["s-fail"] },
      new Set(["s-done", "s-fail"]),
    ),
    { total: 0, running: 0, failed: 0 },
  );
  // Running items keep pill visible even if settled are all archived
  assert.deepEqual(
    effectiveSubagentCount(
      { total: 2, running: 1, failed: 0, settledIds: ["s-done"], failedIds: [] },
      new Set(["s-done"]),
    ),
    { total: 1, running: 1, failed: 0 },
  );

  // Store optimistic archive/unarchive + remote observe without clobbering optimistic state
  const writes = [];
  const store = createSubagentsArchiveStore({
    write: async (agentId, raw) => {
      writes.push({ agentId, raw });
    },
  });
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });
  store.observe("ag-1", { [SUBAGENTS_ARCHIVED_METADATA_KEY]: "old-1" });
  assert.deepEqual([...store.get("ag-1")], ["old-1"]);

  const afterArchive = store.archive("ag-1", ["old-2", "old-3"]);
  assert.equal(afterArchive, "old-1,old-2,old-3");
  assert.deepEqual([...store.get("ag-1")], ["old-1", "old-2", "old-3"]);

  // Stale snapshot repeating last remote value must not overwrite optimistic state
  assert.equal(store.observe("ag-1", { [SUBAGENTS_ARCHIVED_METADATA_KEY]: "old-1" }), false);
  assert.deepEqual([...store.get("ag-1")], ["old-1", "old-2", "old-3"]);

  const afterUnarchive = store.unarchive("ag-1", "old-2");
  assert.equal(afterUnarchive, "old-1,old-3");
  assert.deepEqual([...store.get("ag-1")], ["old-1", "old-3"]);

  await Promise.resolve();
  assert.deepEqual(writes, [
    { agentId: "ag-1", raw: "old-1,old-2,old-3" },
    { agentId: "ag-1", raw: "old-1,old-3" },
  ]);
  assert.ok(notifications >= 3);
  unsub();

  // Direct pure helpers
  assert.equal(archiveSubagentIds(new Set(["a"]), ["b", "a"]), "b,a");
  assert.equal(unarchiveSubagentId(new Set(["a", "b"]), "a"), "b");
});

test("Paseo 0.18 notifications dispatcher formats bilingual payloads, routes tap targets, and degrades safely on 0.17 hosts", async () => {
  const {
    createNotificationDispatcher,
    formatAccountSignedOutNotification,
    formatFallbackExhaustedNotification,
    formatFallbackSwitchNotification,
    resolveNotificationLocale,
  } = require("../server/notifications.ts");

  // Locale resolution
  assert.equal(resolveNotificationLocale("zh-CN"), "zh-CN");
  assert.equal(resolveNotificationLocale("en"), "en");
  assert.equal(resolveNotificationLocale(undefined, { LANG: "en_US.UTF-8" }), "en");
  assert.equal(resolveNotificationLocale(undefined, { LANG: "zh_CN.UTF-8" }), "zh-CN");

  // Graceful no-op on Paseo 0.17.x hosts without `server.notifications`
  const disabled = createNotificationDispatcher(undefined);
  assert.equal(disabled.enabled, false);
  assert.equal(
    await disabled.notifyFallbackSwitch({ agentId: "ag-1", from: "A", to: "B", reason: "quota" }),
    null,
  );

  // Active 0.18+ host delivers deduplicated payloads and swallows transient send errors
  const sent = [];
  let shouldThrow = false;
  const dispatcher = createNotificationDispatcher(
    {
      async send(input) {
        if (shouldThrow) throw new Error("relay offline");
        sent.push(input);
        return { status: "sent", notificationId: `n-${sent.length}` };
      },
    },
    { locale: "zh-CN" },
  );
  assert.equal(dispatcher.enabled, true);

  const r1 = await dispatcher.notifyFallbackSwitch({
    agentId: "ag-1",
    from: "Ultra",
    to: "Backup",
    reason: "quota",
  });
  assert.deepEqual(r1, { status: "sent", notificationId: "n-1" });
  assert.equal(sent[0].key, "ag-fallback-switch:ag-1:Backup");
  assert.deepEqual(sent[0].open, { type: "agent", agentId: "ag-1" });
  assert.deepEqual(sent[0].data, { kind: "fallback-switch", agentId: "ag-1" });
  assert.ok(sent[0].body.includes("Ultra") && sent[0].body.includes("Backup"));

  await dispatcher.notifyFallbackExhausted({ agentId: "ag-2", from: "Ultra", reason: "auth" });
  assert.equal(sent[1].key, "ag-fallback-exhausted:ag-2");
  assert.deepEqual(sent[1].open, { type: "agent", agentId: "ag-2" });

  await dispatcher.notifyAccountSignedOut({ accountId: "a12345678", label: "Work" });
  assert.equal(sent[2].key, "ag-account-signed-out:a12345678");
  assert.deepEqual(sent[2].open, {
    type: "screen",
    screenId: "dsh-console",
    params: { tab: "antigravity" },
  });
  assert.deepEqual(sent[2].data, { kind: "account-signed-out", accountId: "a12345678" });

  // English formatting sanity
  const enSwitch = formatFallbackSwitchNotification(
    { agentId: "ag-1", from: "A", to: "B", reason: "quota" },
    "en",
  );
  assert.ok(enSwitch.title.includes("switched"));
  const enExhausted = formatFallbackExhaustedNotification(
    { agentId: "ag-1", from: "A", reason: "quota" },
    "en",
  );
  assert.ok(enExhausted.title.includes("exhausted"));
  const enSignedOut = formatAccountSignedOutNotification({ accountId: "default", label: "System" }, "en");
  assert.ok(enSignedOut.title.includes("expired"));

  // Errors from host never throw out of dispatcher
  shouldThrow = true;
  assert.equal(await dispatcher.notifyAccountSignedOut({ accountId: "default", label: "System" }), null);

  // DSH goal live-transition observer: never notifies on initial load, notifies on active -> complete/blocked
  const {
    createGoalNotificationObserver,
    formatDshPluginJobNotification,
  } = require("../server/notifications.ts");
  const goalAlerts = [];
  const observer = createGoalNotificationObserver({
    async notifyDshGoal(input) {
      goalAlerts.push(input);
      return null;
    },
  });
  const baseGoal = {
    id: "goal-1",
    revision: 1,
    objective: "重构构建流水线并跑通全量检查",
    activation: "armed",
    roundsStarted: 1,
    maxGoalRounds: 10,
  };
  // Initial load of an already-completed goal must NOT fire
  observer.observe("ag-old", { available: true, goal: { ...baseGoal, phase: "complete" } });
  assert.equal(goalAlerts.length, 0);

  // Live transition active -> blocked fires once
  observer.observe("ag-live", { available: true, goal: { ...baseGoal, phase: "active" } });
  observer.observe("ag-live", {
    available: true,
    goal: { ...baseGoal, revision: 2, phase: "blocked", blockedReason: { code: "needs-input", message: "等待确认部署目标" } },
  });
  assert.equal(goalAlerts.length, 1);
  assert.equal(goalAlerts[0].phase, "blocked");
  assert.equal(goalAlerts[0].blockedMessage, "等待确认部署目标");

  // Re-armed active -> complete fires once
  observer.observe("ag-live", { available: true, goal: { ...baseGoal, revision: 3, phase: "active" } });
  observer.observe("ag-live", { available: true, goal: { ...baseGoal, revision: 4, phase: "complete" } });
  assert.equal(goalAlerts.length, 2);
  assert.equal(goalAlerts[1].phase, "complete");

  // DSH plugin job notification routes to console plugins tab
  const pluginDone = formatDshPluginJobNotification(
    { jobId: "j-1", kind: "install", ok: true, target: "@deepseek-ai/dsh-example" },
    "zh-CN",
  );
  assert.equal(pluginDone.key, "dsh-plugin-job:j-1");
  assert.deepEqual(pluginDone.open, { type: "screen", screenId: "dsh-console", params: { tab: "plugins" } });
  assert.deepEqual(pluginDone.data, { kind: "dsh-plugin-job", jobId: "j-1" });
});

test("FallbackController switches immediately without blocking on refreshOne/quotaFor and never overwrites a manual switch", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");

  // 1. Slow/hanging refreshOne(current) and quotaFor(next) must NOT stall automatic switch.
  let resolveSlowRefresh;
  let resolveSlowTargetQuota;
  const neverSettledRefresh = new Promise((r) => {
    resolveSlowRefresh = r;
  });
  const neverSettledTargetQuota = new Promise((r) => {
    resolveSlowTargetQuota = r;
  });

  const metadata = { [agContracts.ACCOUNT_METADATA_KEY]: "acc-gm" };
  let reloads = 0;
  const notes = [];
  const prompts = [];
  let refreshCalledWith = null;

  const fakeService = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 2, strategy: "reset" }),
    labelOf: (id) => (id === "acc-gm" ? "GM" : id === "acc-ywdh" ? "ywdh" : "mon"),
    requireAccount: (id) => ({ id, label: id, unsafeDetail: null }),
    knownStatus: () => "signed-in",
    quotaFor: () => neverSettledTargetQuota,
    refreshOne: (id) => {
      refreshCalledWith = id;
      return neverSettledRefresh;
    },
    knownQuota: (id) =>
      id === "acc-gm"
        ? [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.05, resetTime: null, disabled: false }] }]
        : [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: "2026-11-27T23:08:10Z", disabled: false }] }],
    state: async () => ({
      defaultAccountId: "default",
      accounts: [
        { id: "acc-gm", label: "GM", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "acc-ywdh", label: "ywdh", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };

  const controller = new FallbackController(fakeService, new PendingSwitches());
  const { server, hooks } = createFakeServer();
  const unregister = controller.register(server);
  try {
    const turnAfter = hooks.find((h) => h.name === "agent.turn.after");
    const fakeAgentRef = {
      refresh: async () => ({
        agent: {
          id: "agent-fast-fb",
          provider: "antigravity",
          model: "gemini-4-neon",
          status: "idle",
          archivedAt: null,
          metadata: { ...metadata },
        },
      }),
      setMetadata: async (patch) => Object.assign(metadata, patch),
      reload: async () => {
        reloads += 1;
      },
      send: async (text) => prompts.push(text),
      timeline: {
        refetch: async () => ({
          agent: { id: "agent-fast-fb", provider: "antigravity", model: "gemini-4-neon", metadata: { ...metadata } },
          entries: [
            { turnId: "t1", item: { type: "user_message", text: "hi" } },
            { turnId: "t1", item: { type: "assistant_message", text: "⚠ Individual quota reached. Resets in 1h22m25s." } },
          ],
        }),
        append: async (item) => notes.push(item),
      },
    };
    const fakePaseo = { agents: { ref: () => fakeAgentRef } };

    // Must resolve immediately even though both refreshOne and quotaFor are still pending!
    await turnAfter.handler(
      {
        agent: { id: "agent-fast-fb", provider: "antigravity", metadata: { ...metadata } },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal: new AbortController().signal },
    );

    assert.equal(refreshCalledWith, "acc-gm", "background refreshOne still fires for exhausted account");
    assert.equal(metadata[agContracts.ACCOUNT_METADATA_KEY], "acc-ywdh", "switched immediately without waiting on agy /usage");
    assert.equal(reloads, 1);
    assert.deepEqual(prompts, ["Continue."]);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].data.event, "switch");
    assert.equal(controller.cooldownsOf("acc-gm").length, 1, "cooldown applied immediately from Resets in delay");

    // 2. If user already switched agent to `acc-mon` before switchAgentAccount runs, fallback must abort cleanly
    const raceMetadata = { [agContracts.ACCOUNT_METADATA_KEY]: "acc-mon" };
    let raceReloads = 0;
    const raceNotes = [];
    const racePrompts = [];
    const raceRef = {
      refresh: async () => ({
        agent: {
          id: "agent-race",
          provider: "antigravity",
          model: "gemini-4-neon",
          status: "idle",
          archivedAt: null,
          metadata: { ...raceMetadata },
        },
      }),
      setMetadata: async (patch) => Object.assign(raceMetadata, patch),
      reload: async () => {
        raceReloads += 1;
      },
      send: async (text) => racePrompts.push(text),
      timeline: {
        refetch: async () => ({
          agent: {
            id: "agent-race",
            provider: "antigravity",
            model: "gemini-4-neon",
            metadata: { [agContracts.ACCOUNT_METADATA_KEY]: "acc-gm" },
          },
          entries: [
            { turnId: "t2", item: { type: "user_message", text: "hi" } },
            { turnId: "t2", item: { type: "assistant_message", text: "⚠ Individual quota reached. Resets in 10m." } },
          ],
        }),
        append: async (item) => raceNotes.push(item),
      },
    };
    await turnAfter.handler(
      {
        agent: { id: "agent-race", provider: "antigravity", metadata: { [agContracts.ACCOUNT_METADATA_KEY]: "acc-gm" } },
        turnId: "t2",
        outcome: { kind: "completed" },
      },
      { paseo: { agents: { ref: () => raceRef } }, signal: new AbortController().signal },
    );

    assert.equal(raceMetadata[agContracts.ACCOUNT_METADATA_KEY], "acc-mon", "must preserve user's manual account switch");
    assert.equal(raceReloads, 0, "must not trigger a second reload after manual switch");
    assert.equal(raceNotes.length, 0, "must not append misleading switch note");
    assert.equal(racePrompts.length, 0, "must not double-send Continue.");
  } finally {
    resolveSlowRefresh?.();
    resolveSlowTargetQuota?.({ status: "signed-in" });
    unregister();
    controller.dispose();
  }
});

test("tool-summaries poll skips listener notifications when map content is unchanged and only wakes rows whose summary changed", async (t) => {
  let activeInst = null;
  const reactStub = {
    useState(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = typeof init === "function" ? init() : init;
      const setState = (next) => {
        inst.ticks += 1;
        inst.states[idx] = typeof next === "function" ? next(inst.states[idx]) : next;
      };
      return [inst.states[idx], setState];
    },
    useRef(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx];
    },
    useEffect(fn, deps) {
      const inst = activeInst;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) inst.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
    },
  };
  function mount(renderFn) {
    const inst = { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], ticks: 0 };
    const render = () => {
      inst.cursor = 0;
      inst.pendingEffects = [];
      activeInst = inst;
      let out;
      try {
        out = renderFn();
      } finally {
        activeInst = null;
      }
      for (const eff of inst.pendingEffects) {
        eff.prevCleanup?.();
        const cleanup = eff.fn();
        inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
      return out;
    };
    const unmount = () => {
      for (const eff of inst.effects) eff?.cleanup?.();
      inst.effects = [];
    };
    render();
    return { render, unmount, get ticks() { return inst.ticks; } };
  }

  const realNow = Date.now;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  let fakeNow = 10_000;
  let nextTimerId = 1;
  const intervals = new Map();
  Date.now = () => fakeNow;
  global.setInterval = (fn) => {
    const id = nextTimerId++;
    intervals.set(id, fn);
    return id;
  };
  global.clearInterval = (id) => {
    intervals.delete(id);
  };
  t.after(() => {
    Date.now = realNow;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  });

  const originalLoad = Module._load;
  const modPath = require.resolve("../client/antigravity/tool-summaries.ts");
  delete require.cache[modPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return reactStub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(modPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[modPath];
  });

  let payload = { byCommand: { "cmd-a": "摘要 A" }, prefixes: [{ prefix: "git status --porcelain", summary: "检查状态" }] };
  let fetches = 0;
  const unregister = mod.registerAntigravityToolSummariesReader(async () => {
    fetches += 1;
    // Return a fresh object with copied maps/arrays on every poll to simulate JSON-RPC.
    return {
      byCommand: { ...payload.byCommand },
      prefixes: payload.prefixes.map((p) => ({ ...p })),
    };
  });
  t.after(() => unregister());

  const rowA = mount(() => mod.useAntigravityCommandSummary("ag-diff", "cmd-a", "completed", "rA", true));
  const rowB = mount(() => mod.useAntigravityCommandSummary("ag-diff", "cmd-b", "running", "rB", true));
  await new Promise((r) => setImmediate(r));
  assert.equal(fetches, 1);
  assert.equal(rowA.ticks, 1, "rowA wakes once when its summary arrives");
  assert.equal(rowB.ticks, 0, "rowB must not wake when its summary is still empty");
  assert.equal(rowA.render(), "摘要 A");
  assert.equal(intervals.size, 1, "running row without summary holds one poll interval");

  // Unchanged poll after STALE_MS must not notify any listener.
  fakeNow += 2_000;
  for (const fn of intervals.values()) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(fetches, 2);
  assert.equal(rowA.ticks, 1, "unchanged poll must not re-render settled historical rows");
  assert.equal(rowB.ticks, 0, "unchanged poll must not re-render waiting rows");

  // Next poll adds cmd-b while cmd-a stays identical: only rowB wakes.
  payload = {
    byCommand: { "cmd-a": "摘要 A", "cmd-b": "摘要 B" },
    prefixes: [{ prefix: "git status --porcelain", summary: "检查状态" }],
  };
  fakeNow += 2_000;
  for (const fn of intervals.values()) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(fetches, 3);
  assert.equal(rowA.ticks, 1, "historical row whose summary did not change must not re-render");
  assert.equal(rowB.ticks, 1, "rowB must wake once when its summary arrives");
  assert.equal(rowB.render(), "摘要 B");
  assert.equal(intervals.size, 0, "poll interval stops once running row gets its summary");

  // Repeated command in a new running row: even though old cache has an exact match
  // for `git status`, a brand-new running row triggers one staleness-gated refresh
  // without starting a polling interval, and updates when the summary changes.
  payload = {
    byCommand: { "git status": "旧状态检查" },
    prefixes: [{ prefix: "git status --porcelain --branch", summary: "检查分支与变更" }],
  };
  const repeatA = mount(() => mod.useAntigravityCommandSummary("ag-repeat", "git status", "completed", "rep-1", true));
  await new Promise((r) => setImmediate(r));
  assert.equal(repeatA.render(), "旧状态检查");

  // Short command must not reverse-match a longer prefix in client matchSummary either.
  const shortRow = mount(() => mod.useAntigravityCommandSummary("ag-repeat", "git status --porcelain", "completed", "rep-short", true));
  assert.equal(shortRow.render(), "", "client matchSummary must not reverse-match longer prefix");

  // New running row with the same command after STALE_MS refreshes once and picks up the new title.
  payload = {
    byCommand: { "git status": "确认推送后工作区状态" },
    prefixes: [{ prefix: "git status --porcelain --branch", summary: "检查分支与变更" }],
  };
  fakeNow += 2_000;
  const fetchesBeforeRepeat = fetches;
  const repeatB = mount(() => mod.useAntigravityCommandSummary("ag-repeat", "git status", "running", "rep-2", true));
  await new Promise((r) => setImmediate(r));
  assert.equal(fetches, fetchesBeforeRepeat + 1, "new running row for repeated command triggers one refresh");
  assert.equal(repeatB.render(), "确认推送后工作区状态");
  assert.equal(intervals.size, 0, "repeated running row with summary must not hold a poll interval");
  repeatA.unmount();
  repeatB.unmount();
  shortRow.unmount();

  // Render-to-effect race: an in-flight fetch settles after render saw empty cache
  // but before the new row's listener effect commits. `add(onUpdate)` must immediately
  // reconcile so the row never gets permanently stuck on "".
  let resolveRace;
  const racePayload = { byCommand: { "cmd-race": "竞态摘要" }, prefixes: [] };
  const unregisterRace = mod.registerAntigravityToolSummariesReader(
    () => new Promise((resolve) => { resolveRace = () => resolve({ byCommand: { ...racePayload.byCommand }, prefixes: [] }); }),
  );
  t.after(() => unregisterRace());
  const triggerRow = mount(() => mod.useAntigravityCommandSummary("ag-race", "cmd-other", "completed", "rTrig", true));
  const raceInst = { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], ticks: 0 };
  activeInst = raceInst;
  let raceFirstOut;
  try {
    raceFirstOut = mod.useAntigravityCommandSummary("ag-race", "cmd-race", "completed", "rRace", true);
  } finally {
    activeInst = null;
  }
  assert.equal(raceFirstOut, "", "render before fetch settles sees empty summary");
  resolveRace();
  await new Promise((r) => setImmediate(r));
  for (const eff of raceInst.pendingEffects) {
    const cleanup = eff.fn();
    raceInst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
  }
  assert.equal(raceInst.ticks, 1, "listener effect must reconcile summary settled between render and commit");
  for (const eff of raceInst.effects) eff?.cleanup?.();
  triggerRow.unmount();

  rowA.unmount();
  rowB.unmount();
});

test("switchAgentAccount per-agent lock + early manual guard prevents concurrent fallback from overwriting a manual switch", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches, switchAgentAccount } = require("../server/antigravity/hooks.ts");

  const metadata = { [agContracts.ACCOUNT_METADATA_KEY]: "acc-a" };
  let reloads = 0;
  const notes = [];
  const prompts = [];
  let releaseFallbackRefresh;
  let fallbackRefreshEntered;
  const fallbackRefreshReady = new Promise((resolve) => {
    fallbackRefreshEntered = resolve;
  });
  let refreshCalls = 0;

  const fakeService = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" }),
    labelOf: (id) => id,
    requireAccount: (id) => ({ id, label: id, unsafeDetail: null }),
    knownStatus: () => "signed-in",
    quotaFor: async () => ({ status: "signed-in" }),
    refreshOne: async () => {},
    knownQuota: () => null,
    state: async () => ({
      defaultAccountId: "acc-a",
      accounts: [
        { id: "acc-a", label: "acc-a", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "acc-b", label: "acc-b", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "acc-c", label: "acc-c", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };

  const pending = new PendingSwitches();
  const controller = new FallbackController(fakeService, pending);
  const { server, hooks } = createFakeServer();
  const unregister = controller.register(server);
  try {
    const turnAfter = hooks.find((h) => h.name === "agent.turn.after");
    const fakeAgentRef = {
      refresh: async () => {
        refreshCalls += 1;
        // First refresh inside fallback's `switchAgentAccount`: pause after returning snapshot A,
        // while a concurrent user manual switch to C enters before fallback writes metadata.
        if (refreshCalls === 1) {
          fallbackRefreshEntered();
          await new Promise((resolve) => {
            releaseFallbackRefresh = resolve;
          });
        }
        return {
          agent: {
            id: "agent-race-lock",
            provider: "antigravity",
            model: "gemini-4-neon",
            status: "idle",
            archivedAt: null,
            metadata: { ...metadata },
          },
        };
      },
      setMetadata: async (patch) => Object.assign(metadata, patch),
      reload: async () => {
        reloads += 1;
      },
      send: async (text) => prompts.push(text),
      timeline: {
        refetch: async () => ({
          agent: { id: "agent-race-lock", provider: "antigravity", model: "gemini-4-neon", metadata: { ...metadata } },
          entries: [
            { turnId: "t-lock", item: { type: "user_message", text: "hi" } },
            { turnId: "t-lock", item: { type: "assistant_message", text: "⚠ Individual quota reached. Resets in 20m." } },
          ],
        }),
        append: async (item) => notes.push(item),
      },
    };
    const fakePaseo = { agents: { ref: () => fakeAgentRef } };

    const fallbackPromise = turnAfter.handler(
      {
        agent: { id: "agent-race-lock", provider: "antigravity", metadata: { ...metadata } },
        turnId: "t-lock",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal: new AbortController().signal },
    );

    await fallbackRefreshReady;

    // User manually switches to C while fallback is mid-refresh inside the lock.
    const manualPromise = switchAgentAccount(fakePaseo, fakeService, pending, {
      agentId: "agent-race-lock",
      accountId: "acc-c",
      when: "now",
      manual: true,
    });
    assert.equal(pending.isManual("agent-race-lock"), true, "manual flag must be visible before acquiring agent lock");

    releaseFallbackRefresh();
    const [manualOutcome] = await Promise.all([manualPromise, fallbackPromise]);

    assert.equal(manualOutcome.result, "switched");
    assert.equal(metadata[agContracts.ACCOUNT_METADATA_KEY], "acc-c", "final account must be manual choice C");
    assert.equal(reloads, 1, "must reload only once for C, never a second fallback reload");
    assert.equal(notes.length, 0, "must not append misleading fallback switch note");
    assert.equal(prompts.length, 0, "must not send Continue. onto wrong account");
    assert.equal(pending.isManual("agent-race-lock"), false, "manual flag must clean up in finally");
  } finally {
    unregister();
    controller.dispose();
  }
});

test("FallbackController preserves soft-quota cooldown across same-fraction status updates, clears on real recovery, and skips refreshOne on transient failures", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");

  const statusListeners = new Set();
  const emitStatus = (accountId, status, quota) => {
    for (const listener of statusListeners) listener({ accountId, status, quota });
  };
  const makeQuota = (fraction) => [
    {
      name: "Gemini Models",
      buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: fraction, resetTime: null, disabled: false }],
    },
  ];

  let currentQuota = makeQuota(0.05);
  const refreshedIds = [];
  const fakeService = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: (fn) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 0, strategy: "order" }),
    labelOf: (id) => id,
    requireAccount: (id) => ({ id, label: id, unsafeDetail: null }),
    knownStatus: () => "signed-in",
    quotaFor: async () => ({ status: "signed-in" }),
    refreshOne: (id) => {
      refreshedIds.push(id);
      // Immediately emit the same 0.05 soft-limited fraction synchronously + asynchronously.
      emitStatus(id, "signed-in", currentQuota);
      return Promise.resolve().then(() => emitStatus(id, "signed-in", currentQuota));
    },
    knownQuota: (id) => (id === "acc-soft" ? currentQuota : makeQuota(0.9)),
    state: async () => ({
      defaultAccountId: "acc-soft",
      accounts: [
        { id: "acc-soft", label: "acc-soft", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
        { id: "acc-next", label: "acc-next", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      ],
    }),
  };

  const controller = new FallbackController(fakeService, new PendingSwitches());
  const { server, hooks } = createFakeServer();
  const unregister = controller.register(server);
  try {
    const turnAfter = hooks.find((h) => h.name === "agent.turn.after");
    const makePaseo = (accountId, warningLine) => {
      const meta = { [agContracts.ACCOUNT_METADATA_KEY]: accountId };
      return {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: { id: `ag-${accountId}`, provider: "antigravity", model: "gemini-4-neon", status: "idle", archivedAt: null, metadata: { ...meta } },
            }),
            setMetadata: async (patch) => Object.assign(meta, patch),
            reload: async () => {},
            send: async () => {},
            timeline: {
              refetch: async () => ({
                agent: { id: `ag-${accountId}`, provider: "antigravity", model: "gemini-4-neon", metadata: { ...meta } },
                entries: [
                  { turnId: "t1", item: { type: "user_message", text: "hi" } },
                  { turnId: "t1", item: { type: "assistant_message", text: warningLine } },
                ],
              }),
              append: async () => {},
            },
          }),
        },
      };
    };

    // 1. Soft quota hit at 0.05: refreshOne emits 0.05 -> cooldown must stay active!
    await turnAfter.handler(
      {
        agent: { id: "ag-acc-soft", provider: "antigravity", metadata: { [agContracts.ACCOUNT_METADATA_KEY]: "acc-soft" } },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: makePaseo("acc-soft", "⚠ Individual quota reached. Resets in 30m."), signal: new AbortController().signal },
    );
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(refreshedIds, ["acc-soft"], "quota failure triggers background refreshOne");
    assert.equal(controller.cooldownsOf("acc-soft").length, 1, "same 0.05 fraction must NOT clear soft-quota cooldown");

    // 2. Real quota recovery (1.0): cooldown must clear automatically.
    currentQuota = makeQuota(1.0);
    emitStatus("acc-soft", "signed-in", currentQuota);
    assert.equal(controller.cooldownsOf("acc-soft").length, 0, "full quota recovery (1.0) must clear quota cooldown");

    // 3. Transient failure must NOT invoke refreshOne.
    refreshedIds.length = 0;
    await turnAfter.handler(
      {
        agent: { id: "ag-acc-soft", provider: "antigravity", metadata: { [agContracts.ACCOUNT_METADATA_KEY]: "acc-soft" } },
        turnId: "t2",
        outcome: { kind: "failed", error: { message: "503 Service Unavailable" } },
      },
      { paseo: makePaseo("acc-soft", ""), signal: new AbortController().signal },
    );
    assert.deepEqual(refreshedIds, [], "transient error must not trigger background /usage refreshOne");
  } finally {
    unregister();
    controller.dispose();
  }
});

test("Antigravity format module stays consistent with Console format re-exports across boundary values", () => {
  const agFmt = require("../client/antigravity/format.ts");
  const consoleFmt = require("../client/console-format.ts");

  for (const value of [0, 420, 1_500, 100_000, 1_048_576, 12_500_000, 1_500_000_000, Number.NaN]) {
    assert.equal(agFmt.tokens(value), consoleFmt.tokens(value));
    assert.equal(agFmt.integer(value, "en"), consoleFmt.integer(value, "en"));
  }
  for (const amount of [0, 0.00005, 0.0042, 0.456, 1.28, 1234.6, Number.NaN]) {
    assert.equal(agFmt.money(amount, "USD", "en"), consoleFmt.money(amount, "USD", "en"));
    assert.equal(agFmt.money(amount, "CNY", "zh-CN"), consoleFmt.money(amount, "CNY", "zh-CN"));
    assert.equal(agFmt.usd(amount, "en"), consoleFmt.money(amount, "USD", "en"));
  }
  for (const frac of [0, 0.004, 0.5, 0.76, 1, Number.NaN]) {
    assert.equal(agFmt.percent(frac, "en"), consoleFmt.percent(frac, "en"));
  }
  assert.equal(agFmt.safeLocale("zh_CN"), consoleFmt.safeLocale("zh_CN"));
  assert.equal(agFmt.upper("hello", "en"), consoleFmt.upper("hello", "en"));
  assert.equal(agFmt.clockTime("2026-11-27T00:05:09Z", "en", true), consoleFmt.clockTime("2026-11-27T00:05:09Z", "en", true));
  assert.equal(agFmt.relative(10_000, 10_000, "en"), consoleFmt.relative(10_000, 10_000, "en"));
});

test("profileSignInFingerprint hashes antigravity-oauth-token deterministically and SignInManager rejects non-file-backed login", async () => {
  const { profileSignInFingerprint } = require("../server/antigravity/profile.ts");
  const { SignInManager } = require("../server/antigravity/signin.ts");
  const { profileCliDir } = require("../server/antigravity/paths.ts");

  const prevPaseoHome = process.env.PASEO_HOME;
  const fakePaseoHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-fp-"));
  process.env.PASEO_HOME = fakePaseoHome;
  try {
    const accountId = "acc-fp";
    assert.equal(await profileSignInFingerprint(accountId), null);

    const tokenFile = path.join(profileCliDir(accountId), "antigravity-oauth-token");
    await fs.promises.mkdir(path.dirname(tokenFile), { recursive: true });
    await fs.promises.writeFile(tokenFile, '{"refresh_token":"tok-1"}\n', "utf8");
    const fp1 = await profileSignInFingerprint(accountId);
    assert.ok(fp1 && fp1.startsWith("sha256:"), "expected sha256 fingerprint");
    assert.equal(await profileSignInFingerprint(accountId), fp1);

    await fs.promises.writeFile(tokenFile, '{"refresh_token":"tok-2"}\n', "utf8");
    const fp2 = await profileSignInFingerprint(accountId);
    assert.notEqual(fp1, fp2);

    // Fake agy that prints an OAuth URL without confirming file-based token storage in --log-file
    const binDir = path.join(fakePaseoHome, "bin");
    await fs.promises.mkdir(binDir, { recursive: true });
    const fakeAgy = path.join(binDir, "agy");
    await fs.promises.writeFile(
      fakeAgy,
      [
        "#!/bin/sh",
        'echo "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=test"',
        "sleep 2",
      ].join("\n"),
      { mode: 0o755 },
    );
    const manager = new SignInManager();
    await assert.rejects(
      () => manager.start(fakeAgy, accountId),
      /file-backed sign-in/i,
      "SignInManager must refuse to expose OAuth URL when agy did not confirm file-based token storage",
    );
    manager.cancelAll();
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.promises.rm(fakePaseoHome, { recursive: true, force: true });
  }
});

test("AccountStore persists note, systemNote, preemptiveThreshold, and AUTO_ACCOUNT_ID", async () => {
  const { AccountStore } = require("../server/antigravity/store.ts");
  const prevPaseoHome = process.env.PASEO_HOME;
  const fakePaseoHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-store-"));
  process.env.PASEO_HOME = fakePaseoHome;
  try {
    const store = new AccountStore();
    await store.load();
    const accountId = store.newAccountId();
    await store.update((draft) => {
      draft.systemNote = "Primary keychain";
      draft.defaultAccountId = agContracts.AUTO_ACCOUNT_ID;
      draft.fallback.preemptiveThreshold = 0.15;
      draft.accounts.push({
        id: accountId,
        label: "Work",
        note: "Claude Ultra",
        createdAt: new Date().toISOString(),
        fallbackEnabled: true,
      });
    });

    const reloaded = new AccountStore();
    await reloaded.load();
    assert.equal(reloaded.readonlyData().defaultAccountId, agContracts.AUTO_ACCOUNT_ID);
    assert.equal(reloaded.readonlyData().systemNote, "Primary keychain");
    assert.equal(reloaded.get(accountId)?.note, "Claude Ultra");
    assert.equal(reloaded.readonlyData().fallback.preemptiveThreshold, 0.15);

    await reloaded.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === accountId);
      if (target) target.note = null;
    });
    assert.equal(reloaded.get(accountId)?.note, null);
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.promises.rm(fakePaseoHome, { recursive: true, force: true });
  }
});

test("FallbackController.lowQuotaTarget and pickBestSync respect preemptiveThreshold and remaining quota", async () => {
  const { FallbackController, hasExpiredReset } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const futureReset = new Date(Date.now() + 3600_000).toISOString();
  const pastReset = new Date(Date.now() - 60_000).toISOString();

  const makeGroups = (fraction, resetTime = futureReset) => [
    {
      name: "Gemini Models",
      buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingFraction: fraction, resetTime, disabled: false }],
    },
  ];
  assert.equal(hasExpiredReset(makeGroups(0, pastReset)), true);
  assert.equal(hasExpiredReset(makeGroups(0, futureReset)), false);

  const accounts = [
    { id: "acc-low", label: "Low", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.08), cooldowns: [] },
    { id: "acc-high", label: "High", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.85), cooldowns: [] },
  ];
  const statuses = {
    "acc-low": { status: "signed-in", quota: makeGroups(0.08) },
    "acc-high": { status: "signed-in", quota: makeGroups(0.85) },
  };
  const fakeService = {
    setCooldownProvider: () => {},
    onStatusChange: () => () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0.1 }),
    fallbackAccounts: () => accounts,
    state: async () => ({ accounts }),
    knownQuota: (id) => statuses[id]?.quota ?? null,
    statusOf: (id) => statuses[id] ?? { status: "unknown" },
    quotaFor: async (id) => statuses[id] ?? { status: "unknown" },
    refreshOne: async () => {},
    labelOf: (id) => id,
    usable: () => true,
  };
  const controller = new FallbackController(fakeService, new PendingSwitches());
  try {
    assert.equal(controller.pickBestSync(accounts, "gemini-3-pro"), "acc-high");
    const preempt = await controller.lowQuotaTarget("acc-low", "gemini-3-pro");
    assert.equal(preempt, "acc-high");
    assert.equal(await controller.lowQuotaTarget("acc-high", "gemini-3-pro"), null);
  } finally {
    controller.dispose();
  }
});

test("ArtifactReader lists, reads, searches artifacts and blocks path traversal / unowned conversations", async () => {
  const { ArtifactReader } = require("../server/antigravity/artifacts.ts");
  const cliDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-art-"));
  const rootConv = "11111111-1111-4111-8111-111111111111";
  const childConv = "22222222-2222-4222-8222-222222222222";
  const foreignConv = "33333333-3333-4333-8333-333333333333";
  try {
    const rootBrain = path.join(cliDir, "brain", rootConv);
    const childBrain = path.join(cliDir, "brain", childConv);
    const foreignBrain = path.join(cliDir, "brain", foreignConv);
    await fs.promises.mkdir(rootBrain, { recursive: true });
    await fs.promises.mkdir(childBrain, { recursive: true });
    await fs.promises.mkdir(foreignBrain, { recursive: true });
    await fs.promises.writeFile(path.join(rootBrain, "plan.md"), "# Plan\nShip it.\n", "utf8");
    await fs.promises.writeFile(path.join(childBrain, "report.md"), "# Child Report\nAll green.\n", "utf8");
    await fs.promises.writeFile(path.join(foreignBrain, "secret.md"), "TOP SECRET\n", "utf8");

    const fakeContext = {
      conversationOf: async () => ({ conversationId: rootConv, file: path.join(cliDir, "conversations", `${rootConv}.pb`) }),
    };
    const fakeSubagents = {
      list: async () => ({
        conversationId: rootConv,
        swarmTitle: null,
        subagents: [{ id: childConv, role: "Auditor", type: "research", origin: "subagent", state: "done" }],
      }),
      isVerifiedChild: async (_paseo, _agentId, cid) => cid === childConv,
    };
    const reader = new ArtifactReader(fakeContext, fakeSubagents, cliDir);
    const listed = await reader.list({}, "agent-1");
    assert.equal(listed.conversationId, rootConv);
    assert.equal(listed.items.length, 2);
    assert.ok(listed.items.some((a) => a.path === "plan.md" && a.owner === "main"));
    assert.ok(listed.items.some((a) => a.path === "report.md" && a.owner === "subagent" && a.ownerLabel === "Auditor"));

    const readOk = await reader.read({}, "agent-1", childConv, "report.md");
    assert.equal(readOk.kind, "markdown");
    assert.match(readOk.content, /All green/);

    await assert.rejects(() => reader.read({}, "agent-1", rootConv, "../secret.md"), /ARTIFACT_INVALID_PATH/);
    await assert.rejects(() => reader.read({}, "agent-1", foreignConv, "secret.md"), /ARTIFACT_NOT_OWNED/);

    const hits = await reader.searchAttachments("plan");
    assert.equal(hits.items.length, 1);
    assert.equal(hits.items[0].title, "plan.md");
  } finally {
    await fs.promises.rm(cliDir, { recursive: true, force: true });
  }
});

test("UsageStatsReader attributes mid-conversation switches by span and inherits parent account for subagents", async () => {
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { UsageStatsEngine } = require("../server/usage-stats.ts");
  const { DatabaseSync } = require("node:sqlite");
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-span-"));
  const cliDir = path.join(tmpRoot, "cli");
  const attrFile = path.join(tmpRoot, "conversation-accounts.json");
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const orphanId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  const varint = (value) => {
    const out = [];
    let v = BigInt(value);
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) byte |= 0x80;
      out.push(byte);
    } while (v > 0n);
    return Buffer.from(out);
  };
  const pbVarint = (field, value) => Buffer.concat([varint((field << 3) | 0), varint(value)]);
  const pbBytes = (field, buf) => {
    const raw = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
    return Buffer.concat([varint((field << 3) | 2), varint(raw.length), raw]);
  };
  const writePb = async (convId, calls) => {
    const dir = path.join(cliDir, "conversations");
    await fs.promises.mkdir(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, `${convId}.db`));
    try {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);");
      const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      const insertStep = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
      calls.forEach((call, index) => {
        const usage = Buffer.concat([pbVarint(2, call.input), pbVarint(3, call.output), pbBytes(7, call.respId)]);
        const req = Buffer.concat([pbBytes(4, usage), pbBytes(19, "gemini-3-pro"), pbBytes(21, "Gemini 3 Pro")]);
        insertGen.run(index, pbBytes(1, req));
        const ts = pbVarint(1, Math.floor(call.at / 1000));
        const stepMeta = Buffer.concat([pbBytes(1, ts), pbBytes(9, pbBytes(7, call.respId))]);
        insertStep.run(index, stepMeta);
      });
    } finally {
      db.close();
    }
  };
  const writeTranscript = async (convId, rows) => {
    const dir = path.join(cliDir, "brain", convId, ".system_generated", "logs");
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  };

  try {
    const t0 = Date.now() - 60_000;
    const t1 = t0 + 10_000;
    const t2 = t0 + 30_000;
    await writeTranscript(parentId, [{ step_index: 0, type: "USER_INPUT", content: "hi" }]);
    await writeTranscript(childId, [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=Do audit</SYSTEM_MESSAGE>`,
      },
    ]);
    await writeTranscript(orphanId, [{ step_index: 0, type: "USER_INPUT", content: "orphan" }]);

    await writePb(parentId, [
      { respId: "r-p1", input: 100, output: 50, at: t1 },
      { respId: "r-p2", input: 200, output: 60, at: t2 },
    ]);
    await writePb(childId, [{ respId: "r-c1", input: 300, output: 70, at: t2 + 2_000 }]);
    await writePb(orphanId, [{ respId: "r-o1", input: 400, output: 80, at: t1 }]);

    const reader = new UsageStatsReader({ cliDir, attributionPath: attrFile });
    reader.recordConversationAccount(parentId, "acc-a", t0);
    reader.recordConversationAccount(parentId, "acc-b", t2 - 2_000);

    const calls = await reader.allRecords();
    const parentCalls = calls.filter((c) => c.conversationId === parentId).sort((a, b) => a.timestamp - b.timestamp);
    assert.equal(parentCalls.length, 2);
    assert.equal(parentCalls[0].accountId, "acc-a");
    assert.equal(parentCalls[1].accountId, "acc-b");

    const childCall = calls.find((c) => c.conversationId === childId);
    assert.equal(childCall?.accountId, "acc-b", "subagent call must inherit parent's active span account");

    const orphanCall = calls.find((c) => c.conversationId === orphanId);
    assert.equal(orphanCall?.accountId, null);

    // Verify UsageStatsEngine maps null accountId -> UNATTRIBUTED_ACCOUNT_ID and produces topConversations
    const engine = new UsageStatsEngine({
      antigravityStats: reader,
      dshHome: path.join(tmpRoot, "empty-dsh"),
      accountsList: () => [
        { id: "acc-a", label: "A", kind: "profile" },
        { id: "acc-b", label: "B", kind: "profile" },
      ],
    });
    const stats = await engine.stats({ range: "7d", source: "antigravity" });
    assert.ok(stats.accounts.some((a) => a.id === "acc-a"));
    assert.ok(stats.accounts.some((a) => a.id === "acc-b"));
    assert.ok(stats.accounts.some((a) => a.id === agContracts.UNATTRIBUTED_ACCOUNT_ID));
    assert.ok(Array.isArray(stats.topConversations) && stats.topConversations.length >= 2);
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("transformToolCall converts Antigravity schedule/run_workflow/send_message to compact cards while letting DSH send_message fall through", () => {
  const { createAntigravityTimelineTransforms } = require("../client/antigravity/transform.ts");
  const transforms = createAntigravityTimelineTransforms();

  const sched = transforms.transformToolCall({
    type: "tool_call",
    callId: "c1",
    name: "schedule",
    status: "completed",
    detail: { type: "unknown", input: { CronExpression: "*/5 * * * *", Prompt: "Check status" }, output: "ok" },
  });
  assert.equal(sched?.items[0].kind, agContracts.COMPACT_TOOL_TIMELINE_KIND);
  assert.equal(sched?.items[0].data.variant, "cron");
  assert.equal(sched?.items[0].data.expr, "*/5 * * * *");

  const wf = transforms.transformToolCall({
    type: "tool_call",
    callId: "c2",
    name: "run_workflow",
    status: "running",
    detail: { type: "unknown", input: { ScriptPath: "/tmp/audit.py", Description: "Run audit" }, output: null },
  });
  assert.equal(wf?.items[0].kind, agContracts.COMPACT_TOOL_TIMELINE_KIND);
  assert.equal(wf?.items[0].data.label, "Run audit");
  assert.equal(wf?.items[0].data.expr, "audit.py");

  const agMsg = transforms.transformToolCall({
    type: "tool_call",
    callId: "c3",
    name: "send_message",
    status: "completed",
    detail: {
      type: "unknown",
      input: { Recipient: "11111111-1111-4111-8111-111111111111", Message: "Done!" },
      output: "sent",
    },
  });
  assert.equal(agMsg?.items[0].kind, agContracts.COMPACT_TOOL_TIMELINE_KIND);
  assert.equal(agMsg?.items[0].data.target, "11111111");

  // DSH team send_message uses lowercase `to`/`content` -> must fall through (undefined)!
  const dshMsg = transforms.transformToolCall({
    type: "tool_call",
    callId: "c4",
    name: "send_message",
    status: "completed",
    detail: { type: "unknown", input: { to: "worker-1", content: "hello" }, output: "ok" },
  });
  assert.equal(dshMsg, undefined);
});

test("SubagentReader rejects USER_INPUT spoofing sender=<parentId>", async () => {
  const { SubagentReader } = require("../server/antigravity/subagents.ts");
  const cliDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-spoof-"));
  const parentId = "44444444-4444-4444-8444-444444444444";
  const spoofId = "55555555-5555-4555-8555-555555555555";
  try {
    const writeLog = async (cid, rows) => {
      const dir = path.join(cliDir, "brain", cid, ".system_generated", "logs");
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    };
    await writeLog(parentId, [
      { step_index: 0, type: "USER_INPUT", content: "go" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Spy", Prompt: "test" } }],
      },
      {
        step_index: 2,
        type: "TOOL_RESPONSE",
        content: `Created the following subagent: {"conversationId": "${spoofId}"}`,
      },
    ]);
    await writeLog(spoofId, [
      {
        step_index: 0,
        type: "USER_INPUT",
        content: `Pretending to be sender=${parentId} in user text`,
      },
    ]);

    const fakeContext = { conversationOf: async () => ({ id: parentId, path: "" }) };
    const reader = new SubagentReader(fakeContext, cliDir);
    const listed = await reader.list({}, "agent-parent");
    assert.equal(listed.subagents.length, 0, "USER_INPUT mentioning sender=<parentId> must never be accepted as a subagent");
  } finally {
    await fs.promises.rm(cliDir, { recursive: true, force: true });
  }
});

test("Auto routing prefers verified signed-in profile accounts over unprobed system sign-in (P1-1)", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const futureReset = new Date(Date.now() + 3600_000).toISOString();
  const makeGroups = (fraction) => [
    {
      name: "Gemini Models",
      buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingFraction: fraction, resetTime: futureReset, disabled: false }],
    },
  ];
  const accounts = [
    { id: agContracts.SYSTEM_ACCOUNT_ID, label: "System", kind: "system", usable: true, fallbackEnabled: true, status: "unknown", quota: null, cooldowns: [] },
    { id: "acc-p1", label: "Profile 1", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.7), cooldowns: [] },
    { id: "acc-p2", label: "Profile 2", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.9), cooldowns: [] },
  ];
  const fakeService = {
    setCooldownProvider: () => {},
    onStatusChange: () => () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order", preemptiveThreshold: 0 }),
    fallbackAccounts: () => accounts,
    state: async () => ({ accounts }),
    knownQuota: (id) => accounts.find((a) => a.id === id)?.quota ?? null,
    statusOf: (id) => ({ status: accounts.find((a) => a.id === id)?.status ?? "unknown", quota: accounts.find((a) => a.id === id)?.quota ?? null }),
    quotaFor: async () => ({ status: "unknown" }),
    refreshOne: async () => {},
    labelOf: (id) => id,
    usable: () => true,
  };
  const controller = new FallbackController(fakeService, new PendingSwitches());
  try {
    // Under order strategy with unprobed system first, signed-in profile acc-p1 must win (not system!).
    assert.equal(controller.pickBestSync(accounts, null, "order"), "acc-p1");
    assert.equal(await controller.pickBest("gemini-3-pro", "order"), "acc-p1");
    // Under quota strategy, acc-p2 (90%) wins.
    assert.equal(controller.pickBestSync(accounts, "gemini-3-pro", "quota"), "acc-p2");
    assert.equal(await controller.pickBest("gemini-3-pro", "quota"), "acc-p2");
    // Cold start when all are unknown: still prefers profile over unprobed system.
    const coldAccounts = accounts.map((a) => ({ ...a, status: "unknown", quota: null }));
    assert.equal(controller.pickBestSync(coldAccounts, null, "order"), "acc-p1");
  } finally {
    controller.dispose();
  }
});

test("hasProfileSignInFile accepts primary token or legacy oauth/token file while ignoring cache sidecars (P1-4)", async () => {
  const { hasProfileSignInFile } = require("../server/antigravity/profile.ts");
  const { profileCliDir } = require("../server/antigravity/paths.ts");
  const prevPaseoHome = process.env.PASEO_HOME;
  const fakePaseoHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-ag-legacy-tok-"));
  process.env.PASEO_HOME = fakePaseoHome;
  try {
    const accId = "acc-legacy";
    const cliDir = profileCliDir(accId);
    await fs.promises.mkdir(cliDir, { recursive: true });
    // Sidecar alone must NOT count as signed-in
    await fs.promises.writeFile(path.join(cliDir, "installation_id"), "abc-123", "utf8");
    assert.equal(await hasProfileSignInFile(accId, [".gemini/antigravity-cli/installation_id"]), false);
    // Legacy oauth token filename recorded in credentialFiles counts as signed-in
    await fs.promises.writeFile(path.join(cliDir, "legacy-oauth-token.json"), '{"tok":1}', "utf8");
    assert.equal(await hasProfileSignInFile(accId, [".gemini/antigravity-cli/legacy-oauth-token.json"]), true);
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.promises.rm(fakePaseoHome, { recursive: true, force: true });
  }
});

test("agent.open.before skips cross-process refresh() on history open (P1-5)", async () => {
  const { registerHooks, PendingSwitches } = require("../server/antigravity/hooks.ts");
  const hooks = [];
  const fakeServer = {
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  let refreshCalls = 0;
  const fakeService = {
    init: async () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order", preemptiveThreshold: 0 }),
    store: { get: () => null },
    ensureAccountProfile: async () => {},
  };
  const unregister = registerHooks(fakeServer, fakeService, new PendingSwitches(), undefined, {
    registerOpenBefore: true,
  });
  try {
    const openBefore = hooks.find((h) => h.name === "agent.open.before");
    assert.ok(openBefore, "expected agent.open.before hook");
    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: async () => {
            refreshCalls += 1;
            return { agent: { id: "ag-hist", model: "gemini-3-pro" } };
          },
        }),
      },
    };
    const res = await openBefore.handler(
      {
        request: {
          agentId: "ag-hist",
          provider: "antigravity",
          purpose: "history",
          metadata: { [agContracts.ACCOUNT_METADATA_KEY]: agContracts.SYSTEM_ACCOUNT_ID },
          env: {},
        },
      },
      { paseo: fakePaseo },
    );
    assert.ok(res && res.env);
    assert.equal(refreshCalls, 0, "history open with concrete account must not incur cross-process refresh()");
  } finally {
    if (typeof unregister === "function") unregister();
    else unregister?.dispose?.();
  }
});

test("file.image RPC enforces agentId ownership, workspace/tmpdir boundary, and O_NOFOLLOW symlink protection (P1-2)", async () => {
  const pluginServer = require("../index.server.ts");
  const { imagePreviewRpc } = require("../shared/image-preview.ts");
  const handlers = new Map();
  const fakeServer = {
    handle: (rpc, fn) => {
      handlers.set(rpc.name, fn);
      return () => {};
    },
    addHook: () => () => {},
    addProvider: () => () => {},
    addSettings: () => () => {},
    addTool: () => () => {},
    registerSettings: () => () => {},
    registerProvider: () => () => {},
    on: () => () => {},
  };
  const cleanup = await pluginServer.default(fakeServer);
  const tmpWork = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paseo-img-ws-"));
  try {
    const handler = handlers.get(imagePreviewRpc.name);
    assert.ok(handler, "expected file.image handler");

    const okPng = path.join(tmpWork, "ok.png");
    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await fs.promises.writeFile(okPng, pngBytes);
    const linkPng = path.join(tmpWork, "link.png");
    await fs.promises.symlink(okPng, linkPng);

    const makeCtx = (agentsMap) => ({
      paseo: {
        agents: {
          ref: (id) => ({
            current: () => agentsMap[id] ?? null,
            refresh: async () => (agentsMap[id] ? { agent: agentsMap[id] } : null),
          }),
        },
      },
    });
    const ctx = makeCtx({ "ag-1": { id: "ag-1", cwd: tmpWork } });

    // 1. Unknown agentId is rejected
    const noAgent = await handler({ agentId: "missing", cwd: tmpWork, path: "ok.png" }, ctx);
    assert.equal(noAgent.dataUri, null);
    assert.equal(noAgent.errorCode, "unreadable");

    // 2. Legitimate relative path inside agent.cwd succeeds
    const okRes = await handler({ agentId: "ag-1", cwd: "/ignored/untrusted", path: "ok.png" }, ctx);
    assert.ok(okRes.dataUri && okRes.dataUri.startsWith("data:image/png;base64,"));

    // 3. Symlink inside workspace is rejected via O_NOFOLLOW
    const symRes = await handler({ agentId: "ag-1", cwd: tmpWork, path: "link.png" }, ctx);
    assert.equal(symRes.dataUri, null);
    assert.equal(symRes.errorCode, "unreadable");

    // 4. Path outside workspace & tmpdir (e.g. /etc/fake.png) is rejected
    const outRes = await handler({ agentId: "ag-1", cwd: tmpWork, path: "/etc/hosts.png" }, ctx);
    assert.equal(outRes.dataUri, null);
    assert.equal(outRes.errorCode, "unreadable");
  } finally {
    if (typeof cleanup === "function") await cleanup();
    else await cleanup?.dispose?.();
    await fs.promises.rm(tmpWork, { recursive: true, force: true });
  }
});

test("FallbackController.redirectForOpen deduplicates repeated opens for the same agent into a single timeline note", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { ACCOUNT_METADATA_KEY } = require("../shared/antigravity/contracts.ts");

  const service = {
    setCooldownProvider: () => {},
    labelOf: (id) => (id === "acc-mm" ? "mm" : "mon"),
    fallbackSettings: () => ({ enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0.1 }),
    knownQuota: () => null,
    summaryOf: () => null,
  };
  const controller = new FallbackController(service, new PendingSwitches());
  let currentAccount = "acc-mm";
  let setMetaCalls = 0;
  const appendedNotes = [];
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { agent: { archivedAt: null, metadata: { [ACCOUNT_METADATA_KEY]: currentAccount } } };
        },
        setMetadata: async (patch) => {
          setMetaCalls += 1;
          currentAccount = patch[ACCOUNT_METADATA_KEY];
        },
        timeline: {
          append: async (entry) => {
            appendedNotes.push(entry);
          },
        },
      }),
    },
  };

  try {
    const first = await controller.redirectForOpen(paseo, "ag-dup", "acc-mm", "low-quota", true, "gemini-4-neon", "acc-mon");
    await new Promise((r) => setTimeout(r, 30));
    const second = await controller.redirectForOpen(paseo, "ag-dup", "acc-mm", "low-quota", true, "gemini-4-neon", "acc-mon");
    assert.equal(first, "acc-mon");
    assert.equal(second, "acc-mon");

    await new Promise((r) => setTimeout(r, 1750));
    assert.equal(setMetaCalls, 1, "metadata must be updated only once");
    assert.equal(appendedNotes.length, 1, "only one fallback timeline card must be appended");
    assert.equal(appendedNotes[0].data.from, "mm");
    assert.equal(appendedNotes[0].data.to, "mon");
    assert.equal(appendedNotes[0].data.reason, "low-quota");
  } finally {
    controller.dispose();
  }
});

test("v0.3.2: OrchestratorSettings.supportedModelIds includes effort-stripped base family IDs and labels", () => {
  const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");
  const { SYSTEM_ACCOUNT_ID } = require("../shared/antigravity/contracts.ts");

  const fakeService = {
    store: {
      readonlyData: () => ({
        systemEmail: "user@example.com",
        accounts: [],
      }),
    },
  };
  const orch = new OrchestratorSettings(fakeService);
  orch.catalogs.set(SYSTEM_ACCOUNT_ID, {
    identity: "user@example.com",
    fetchedAt: Date.now(),
    models: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-hydrogen-minimal", label: "Gemini 4 Hydrogen (Minimal)" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
    ],
  });

  const ids = orch.supportedModelIds(SYSTEM_ACCOUNT_ID);
  assert.ok(Array.isArray(ids));
  assert.ok(ids.includes("gemini-4-neon-high"));
  assert.ok(ids.includes("gemini-4-neon"), "effort-stripped base family ID must be present");
  assert.ok(ids.includes("Gemini 4 Neon (High)"));
  assert.ok(ids.includes("gemini-4-hydrogen"), "minimal effort suffix must also be stripped");
  assert.ok(ids.includes("claude-sonnet-5-5"));
  assert.ok(ids.includes("Claude Sonnet 5.5"));
});

test("v0.3.2: AccountStore migrates invalid backgroundRefresh to all and OrchestratorSettings respects refresh scopes", async (t) => {
  const { AccountStore } = require("../server/antigravity/store.ts");
  const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");
  const { SYSTEM_ACCOUNT_ID } = require("../shared/antigravity/contracts.ts");

  const tmp = makeTempDir(t, "paseo-ag-bgrefresh-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tmp;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  writeJson(path.join(tmp, "plugin-data", "dsh-paseo", "antigravity", "accounts.json"), {
    version: 1,
    defaultAccountId: SYSTEM_ACCOUNT_ID,
    backgroundRefresh: "invalid-mode",
    accounts: [],
  });

  const store = new AccountStore();
  const loaded = await store.load();
  assert.equal(loaded.backgroundRefresh, "all", "invalid persisted backgroundRefresh must reset to all");

  await store.update((data) => {
    data.backgroundRefresh = "active";
  });
  const store2 = new AccountStore();
  assert.equal((await store2.load()).backgroundRefresh, "active");

  // Verify OrchestratorSettings.state probing scope across active/manual/accountId
  let mode = "active";
  const probed = [];
  const fakeService = {
    init: async () => {},
    backgroundRefreshMode: () => mode,
    state: async () => ({
      resolvedDefaultAccountId: "a11111111",
      accounts: [
        { id: SYSTEM_ACCOUNT_ID, kind: "system", usable: true, status: "signed-in", email: "sys@example.com", orchestratorOverride: null },
        { id: "a11111111", kind: "profile", usable: true, status: "signed-in", email: "a1@example.com", orchestratorOverride: null },
        { id: "a22222222", kind: "profile", usable: true, status: "signed-in", email: "a2@example.com", orchestratorOverride: null },
      ],
    }),
    store: { readonlyData: () => ({ systemEmail: "sys@example.com", accounts: [] }) },
  };
  const orch = new OrchestratorSettings(fakeService);
  orch.catalog = async (accountId) => {
    probed.push(accountId);
    return [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }];
  };

  // In "active" mode, background state probes only resolvedDefaultAccountId
  await orch.state(false, { background: true });
  assert.deepEqual(probed, ["a11111111"]);

  // In "manual" mode, background state probes zero accounts and does not fabricate an error
  probed.length = 0;
  mode = "manual";
  const manualState = await orch.state(false, { background: true });
  assert.deepEqual(probed, []);
  assert.equal(manualState.error, null);

  // Explicit accountId probes only that target account even in "manual" mode
  probed.length = 0;
  await orch.state(false, { accountId: "a22222222" });
  assert.deepEqual(probed, ["a22222222"]);
});

test("v0.3.2: FallbackController ignores non-account out-of-turn idle exits and only cools account-scoped ones", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { ACCOUNT_METADATA_KEY } = require("../shared/antigravity/contracts.ts");

  const hooks = new Map();
  const fakeServer = {
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };
  const sent = [];
  const notes = [];
  const service = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    labelOf: (id) => id,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order", preemptiveThreshold: 0 }),
    knownQuota: () => null,
    refreshOne: async () => {},
  };
  const controller = new FallbackController(service, new PendingSwitches());
  const unregister = controller.register(fakeServer);
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: { id: "ag-idle", archivedAt: null, status: "idle", model: "gemini-4-neon", metadata: { [ACCOUNT_METADATA_KEY]: "a11111111" } },
        }),
        send: async (prompt) => { sent.push(prompt); },
        timeline: { append: async (entry) => { notes.push(entry); } },
      }),
    },
  };

  try {
    const turnAfter = hooks.get("agent.turn.after");
    // 1. Out-of-turn transient/idle process exit (no turnId, no prior turn.before) -> completely ignored
    await turnAfter(
      {
        agent: { id: "ag-idle", provider: "antigravity", metadata: { [ACCOUNT_METADATA_KEY]: "a11111111" } },
        turnId: undefined,
        outcome: { kind: "failed", error: { message: "ACP process exited unexpectedly" } },
      },
      { paseo },
    );
    assert.deepEqual(controller.cooldownsOf("a11111111"), [], "non-account out-of-turn exit must not set cooldown");
    assert.equal(sent.length, 0, "out-of-turn exit must never send Continue.");
    assert.equal(notes.length, 0);

    // 2. Out-of-turn quota rejection -> sets cooldown without sending Continue.
    await turnAfter(
      {
        agent: { id: "ag-idle", provider: "antigravity", metadata: { [ACCOUNT_METADATA_KEY]: "a11111111" } },
        turnId: undefined,
        outcome: { kind: "failed", error: { message: "HTTP 429 resource_exhausted" } },
      },
      { paseo },
    );
    const cds = controller.cooldownsOf("a11111111");
    assert.equal(cds.length, 1);
    assert.equal(cds[0].reason, "quota");
    assert.equal(sent.length, 0, "out-of-turn quota failure must not send Continue.");
  } finally {
    unregister();
    controller.dispose();
  }
});

test("v0.3.2: FallbackController stops cascading cooldowns on repeated non-account errors and releases tentative cooldown", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { ACCOUNT_METADATA_KEY } = require("../shared/antigravity/contracts.ts");

  const hooks = new Map();
  const fakeServer = {
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };
  let activeAccount = "acc-1";
  const sent = [];
  const notes = [];
  const accountsList = [
    { id: "acc-1", label: "A1", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: null },
    { id: "acc-2", label: "A2", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: null },
    { id: "acc-3", label: "A3", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: null },
  ];
  const service = {
    init: async () => {},
    setCooldownProvider: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    labelOf: (id) => accountsList.find((a) => a.id === id)?.label ?? id,
    fallbackSettings: () => ({ enabled: true, retries: 0, strategy: "order", preemptiveThreshold: 0 }),
    knownQuota: () => null,
    refreshOne: async () => {},
    state: async () => ({ accounts: accountsList }),
    requireAccount: (id) => accountsList.find((a) => a.id === id) ?? null,
    quotaFor: async () => ({ status: "signed-in", quota: null }),
    hasSignInFile: async () => true,
    ensureAccountProfile: async () => {},
  };
  const pending = new PendingSwitches();
  const controller = new FallbackController(service, pending);
  const unregister = controller.register(fakeServer);

  const makeAgent = () => ({
    id: "ag-cascade",
    provider: "antigravity",
    archivedAt: null,
    status: "idle",
    model: "gemini-4-neon",
    metadata: { [ACCOUNT_METADATA_KEY]: activeAccount },
  });
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: makeAgent() }),
        setMetadata: async (patch) => {
          if (patch[ACCOUNT_METADATA_KEY]) activeAccount = patch[ACCOUNT_METADATA_KEY];
        },
        reload: async () => {},
        send: async (prompt) => {
          sent.push({ account: activeAccount, prompt });
        },
        timeline: {
          append: async (entry) => {
            notes.push(entry.data);
          },
          refetch: async () => ({ agent: makeAgent(), entries: [] }),
        },
      }),
    },
  };

  try {
    const turnBefore = hooks.get("agent.turn.before");
    const turnAfter = hooks.get("agent.turn.after");

    // Turn 1 on acc-1 fails with a non-account error -> tentative cooldown on acc-1, switches to acc-2 and resumes
    await turnBefore({ agent: makeAgent(), turnId: "t1" }, { paseo });
    await turnAfter(
      { agent: makeAgent(), turnId: "t1", outcome: { kind: "failed", error: { message: "503 backend unavailable" } } },
      { paseo },
    );
    assert.equal(activeAccount, "acc-2", "first non-account error should probe backup acc-2");
    assert.equal(controller.cooldownsOf("acc-1").length, 1, "acc-1 should hold tentative cooldown while probing acc-2");
    assert.equal(sent.length, 1);

    // Turn 2 (automated resume) on acc-2 ALSO fails with a non-account error -> session failure:
    // stop switching (never touch acc-3), release tentative cooldown on acc-1, and append sessionFailure note
    await turnBefore({ agent: makeAgent(), turnId: "t2" }, { paseo });
    await turnAfter(
      { agent: makeAgent(), turnId: "t2", outcome: { kind: "failed", error: { message: "503 backend unavailable" } } },
      { paseo },
    );
    assert.equal(activeAccount, "acc-2", "must NOT cascade to acc-3 after probe also failed");
    assert.deepEqual(controller.cooldownsOf("acc-1"), [], "tentative cooldown on acc-1 must be released");
    assert.deepEqual(controller.cooldownsOf("acc-2"), [], "acc-2 must not be cooled on session failure");
    const lastNote = notes[notes.length - 1];
    assert.equal(lastNote.event, "exhausted");
    assert.equal(lastNote.sessionFailure, true);
  } finally {
    unregister();
    controller.dispose();
  }
});

test("ask_question tool_call maps to structured Q&A summary and fields in dsh-tool", () => {
  const { toolCallData } = require("../client/tool-call-data.ts");
  const { setLocale } = require("../client/locale.ts");

  setLocale("zh-CN");
  const single = toolCallData(
    {
      type: "tool_call",
      callId: "call-q1",
      name: "ask_question",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          questions: [
            {
              question: "这次完全重写前端，你最看重的核心目标是什么？",
              is_multi_select: false,
              options: ["(Recommended) 视觉质感与效率兼顾", "极致效率优先"],
            },
          ],
        },
        output: null,
      },
    },
    "complete",
  );
  assert.equal(single.label, "提问");
  assert.equal(single.summary, "这次完全重写前端，你最看重的核心目标是什么？");
  assert.equal(single.hasDetail, true);
  assert.equal(single.fields?.args[0]?.kind, "text");
  assert.equal(single.fields?.args[0]?.label, "问题");
  assert.equal(single.fields?.args[1]?.kind, "fact");
  assert.equal(single.fields?.args[1]?.value, "单选");
  assert.equal(single.fields?.args[2]?.value, "2");
  assert.match(single.fields?.args[3]?.value ?? "", /1\. \[推荐\] 视觉质感与效率兼顾/);
  assert.deepEqual(single.fields?.result, []);
  assert.ok((single.fields?.copyText ?? "").includes("这次完全重写前端"));

  const multiWithAnswers = toolCallData(
    {
      type: "tool_call",
      callId: "call-q2",
      name: "ask_question",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          questions: [
            { question: "是否推送提交？", is_multi_select: false, options: ["(Recommended) 推送", "暂不推送"] },
            { question: "勾选已验证现象：", is_multi_select: true, options: ["弹窗正常", "单选多选正常", "无双卡片"] },
          ],
        },
        output: "A1: 1\nA2: 1, 3",
      },
    },
    "complete",
  );
  assert.equal(multiWithAnswers.summary, "2 题 · 是否推送提交？");
  assert.equal(multiWithAnswers.fields?.result.length, 2);
  assert.equal(multiWithAnswers.fields?.result[0]?.label, "回答 1");
  assert.equal(multiWithAnswers.fields?.result[0]?.value, "推送");
  assert.equal(multiWithAnswers.fields?.result[1]?.label, "回答 2");
  assert.equal(multiWithAnswers.fields?.result[1]?.value, "弹窗正常 · 无双卡片");

  const skipped = toolCallData(
    {
      type: "tool_call",
      callId: "call-q3",
      name: "ask_question",
      status: "completed",
      detail: {
        type: "unknown",
        input: { questions: [{ question: "需要补充说明吗？", is_multi_select: false, options: [] }] },
        output: "User Skipped",
      },
    },
    "complete",
  );
  assert.equal(skipped.fields?.receipt, "已跳过");
  assert.equal(skipped.fields?.args[1]?.value, "文本输入");
});

test("Antigravity UsageSource declares manual refresh, providers hint, and split manifest requirements (Paseo 0.19.0)", () => {
  const { createUsageSource } = require("../server/antigravity/usage.ts");
  const source = createUsageSource({});
  assert.equal(source.refresh, "manual");
  assert.deepEqual(source.providers, ["antigravity"]);

  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "paseo-plugin.json"), "utf8"));
  assert.deepEqual(manifest.requirements, { paseo: ">=0.19.0" });
});

test("agent.open.before routes mid-chat provider switches through default profile and Auto routing (Paseo 0.19.0)", async () => {
  const { registerHooks, PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { profileCliDir } = require("../server/antigravity/paths.ts");

  const runCase = async ({ defaultAccountId, requestMetadata, purpose = "interactive", pickBestResult = null }) => {
    const hooks = [];
    const fakeServer = {
      addHook: (name, handler) => {
        hooks.push({ name, handler });
        return () => {};
      },
    };
    const ensured = [];
    const accounts = new Map([
      ["acct-p1", { id: "acct-p1", label: "P1", unsafeDetail: null }],
      ["acct-p2", { id: "acct-p2", label: "P2", unsafeDetail: null }],
    ]);
    const fakeService = {
      init: async () => {},
      state: async () => ({
        defaultAccountId,
        resolvedDefaultAccountId: defaultAccountId === agContracts.AUTO_ACCOUNT_ID ? "acct-p1" : defaultAccountId,
      }),
      fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order", preemptiveThreshold: 0 }),
      knownStatus: () => "signed-in",
      hasSignInFile: async () => true,
      store: { get: (id) => accounts.get(id) ?? null },
      ensureAccountProfile: async (id) => {
        ensured.push(id);
      },
    };
    const fakeFallback = {
      healthOf: async () => null,
      redirectForOpen: async () => null,
      pickNext: async () => null,
      pickBest: async () => pickBestResult,
    };
    const metadataWrites = [];
    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => ({ id: "ag-switch", model: "gemini-3-pro" }),
          refresh: async () => ({ agent: { id: "ag-switch", model: "gemini-3-pro" } }),
          setMetadata: async (patch) => {
            metadataWrites.push(patch);
          },
        }),
      },
    };
    const unregister = registerHooks(fakeServer, fakeService, new PendingSwitches(), fakeFallback, {
      registerOpenBefore: true,
    });
    try {
      const openBefore = hooks.find((h) => h.name === "agent.open.before");
      assert.ok(openBefore, "expected agent.open.before hook");
      const result = await openBefore.handler(
        {
          request: {
            agentId: "ag-switch",
            provider: "antigravity",
            purpose,
            metadata: requestMetadata,
            env: {},
          },
        },
        { paseo: fakePaseo },
      );
      await new Promise((resolve) => setImmediate(resolve));
      return { result, metadataWrites, ensured };
    } finally {
      for (const remove of unregister) remove();
    }
  };

  // Case A: Mid-chat switch into Antigravity with default profile account
  const profileSwitch = await runCase({
    defaultAccountId: "acct-p1",
    requestMetadata: {},
  });
  assert.equal(profileSwitch.result.env.ANTIGRAVITY_HOME, profileCliDir("acct-p1"));
  assert.deepEqual(profileSwitch.ensured, ["acct-p1"]);
  assert.equal(profileSwitch.metadataWrites.length, 1);
  assert.equal(profileSwitch.metadataWrites[0][agContracts.ACCOUNT_METADATA_KEY], "acct-p1");
  assert.equal(profileSwitch.metadataWrites[0][agContracts.CREATED_MODEL_METADATA_KEY], "gemini-3-pro");

  // Case B: Mid-chat switch into Antigravity with Auto default routing
  const autoSwitch = await runCase({
    defaultAccountId: agContracts.AUTO_ACCOUNT_ID,
    requestMetadata: {},
    pickBestResult: "acct-p2",
  });
  assert.equal(autoSwitch.result.env.ANTIGRAVITY_HOME, profileCliDir("acct-p2"));
  assert.deepEqual(autoSwitch.ensured, ["acct-p2"]);
  assert.equal(autoSwitch.metadataWrites.length, 1);
  assert.equal(autoSwitch.metadataWrites[0][agContracts.ACCOUNT_METADATA_KEY], "acct-p2");
  assert.equal(autoSwitch.metadataWrites[0][agContracts.CREATED_AUTO_METADATA_KEY], true);

  // Case C: Legacy system agent (has CREATED_MODEL_METADATA_KEY) must stay on system and not overwrite metadata
  const legacySystem = await runCase({
    defaultAccountId: "acct-p1",
    requestMetadata: { [agContracts.CREATED_MODEL_METADATA_KEY]: "gemini-3-pro" },
  });
  assert.equal(legacySystem.result.env.ANTIGRAVITY_HOME, undefined);
  assert.deepEqual(legacySystem.ensured, []);
  assert.equal(legacySystem.metadataWrites.length, 0);

  // Case D: History-only open without metadata must not reroute or persist metadata
  const historyOpen = await runCase({
    defaultAccountId: "acct-p1",
    requestMetadata: {},
    purpose: "history",
  });
  assert.equal(historyOpen.result.env.ANTIGRAVITY_HOME, undefined);
  assert.equal(historyOpen.metadataWrites.length, 0);
});

test("open-artifacts command prefers workspaceLayout.open and falls back to openPanel on 0.18 apps (Paseo 0.19.0)", () => {
  const { contributeAntigravityClient } = require("../client/antigravity/index.ts");
  const commands = [];
  const noop = () => {};
  const fakeClient = {
    paseo: {
      agents: {
        list: async () => ({
          entries: [],
          subscription: { subscribe: () => noop, release: async () => {} },
        }),
      },
    },
    rpc: async () => ({}),
    subscribe: () => ({ ready: Promise.resolve(), close: noop, unsubscribe: noop }),
    addComposerPill: () => ({ update: noop, remove: noop }),
    addComposerItem: () => noop,
    addSettingsScreen: () => noop,
    addScreen: () => noop,
    addSidebarFooterItem: () => noop,
    addWorkspaceRowBadgeItem: () => noop,
    addSlashCommand: () => noop,
    addCommandCenterItem: (spec) => {
      commands.push(spec);
      return noop;
    },
    addTimelineTransformer: () => noop,
    addTimelineRenderer: () => noop,
    addAgentPanel: () => noop,
    addAttachmentSource: () => noop,
    openScreen: noop,
    openAgentPanel: noop,
  };
  const handle = contributeAntigravityClient(fakeClient, { consoleScreenId: "dsh-console" });
  try {
    const openArtifacts = commands.find((cmd) => cmd.id === "open-artifacts");
    assert.ok(openArtifacts, "expected open-artifacts command");

    const layoutCalls = [];
    const legacyCalls = [];
    openArtifacts.onSelect({
      agent: { id: "ag-42" },
      workspaceLayout: {
        open: (target) => layoutCalls.push(target),
      },
      openPanel: (id) => legacyCalls.push(id),
    });
    assert.deepEqual(layoutCalls, [{ panelId: "artifacts", params: { agentId: "ag-42" } }]);
    assert.deepEqual(legacyCalls, []);

    openArtifacts.onSelect({
      agent: { id: "ag-42" },
      openPanel: (id) => legacyCalls.push(id),
    });
    assert.deepEqual(legacyCalls, ["artifacts"]);
  } finally {
    handle.dispose();
  }
});

// ===== v0.4.0 upstream backend core regressions =====
// 移植自 Kel077/paseo-antigravity-console v0.4.0 的 core.test.ts（按本仓库后端契约裁剪/改写；
// pricing、client/quota、pendingQuestions、agentTasks 等本仓库不存在或不适用的用例未移植）。
// 适配点：
// - AccountStore 的磁盘 schema 版本为 1（上游为 4），因此恢复/版本锁用例按本地版本构造夹具；
// - 本仓库 PendingSwitches 以 beginSwitch/endSwitch + activeAgentIdsForAccount 表达上游的
//   beginOpen/commitOpenAccount/inflightIntent，故 in-flight open 用例按本地 API 改写；
// - Orchestrator 用例使用不带 `antigravity/` 前缀的模型 id，以真实走到 fallback 的 unknown-role
//   评分分支（本地 isOrchestratorModel 目前不做前缀剥离，见交付报告）；
// - 全部用例只使用 PASEO_HOME + fs.mkdtempSync 临时目录隔离，不读写真实 ~/.paseo 或 ~/.gemini。

/** 轮询等待异步状态（登录状态机等），超时抛错避免挂死测试进程。 */
async function waitForV040(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 构造上游 AccountSummary 形状的账号快照，只覆盖本组用例读取的字段。 */
function accountV040(overrides = {}) {
  return {
    id: "default",
    label: "Account",
    kind: "system",
    isDefaultForNewAgents: false,
    status: "signed-in",
    email: null,
    plan: null,
    statusDetail: null,
    checkedAt: new Date().toISOString(),
    quota: null,
    createdAt: null,
    usable: true,
    fallbackEnabled: true,
    cooldowns: [],
    orchestratorOverride: null,
    note: null,
    supportedModels: null,
    ...overrides,
  };
}

/** 构造 quota 分组；fraction 为 null/undefined 的池不出现（模拟账号无该池）。 */
function quotaV040({ gemini = null, argon = null, thirdParty = null } = {}) {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const groups = [];
  for (const [name, fraction] of [
    ["Gemini", gemini],
    ["Gemini 4 Argon", argon],
    ["Claude / GPT", thirdParty],
  ]) {
    if (fraction === null || fraction === undefined) continue;
    groups.push({
      name,
      buckets: [
        {
          id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
          name: "5h",
          window: "5h",
          remainingFraction: fraction,
          resetTime: future,
          disabled: false,
        },
      ],
    });
  }
  return groups;
}

test("v0.4.0 contracts: quotaPoolForModel & groupForPool isolate Argon from Gemini and third-party pools", () => {
  const { quotaPoolForModel, groupForPool, isOrchestratorModel } = agContracts;
  const { exhausted, resetOfExhausted } = require("../server/antigravity/fallback.ts");

  assert.equal(quotaPoolForModel("gemini-4-neon-high"), "gemini");
  assert.equal(quotaPoolForModel("gemini-4-argon-high"), "argon");
  assert.equal(quotaPoolForModel("antigravity/gemini-4-argon"), "argon");
  assert.equal(quotaPoolForModel("claude-opus-5-5"), "third-party");
  assert.equal(quotaPoolForModel("gpt-6.2-astra"), "third-party");
  assert.equal(quotaPoolForModel(null), "gemini");
  // 本地 isOrchestratorModel 只接受裸模型 id（不剥离 antigravity/ 前缀），故这里断言本地契约形式。
  assert.equal(isOrchestratorModel("gemini-pro-orchestrator-v1"), true);
  assert.equal(isOrchestratorModel("gemini-4-neon-high"), false);

  const future = new Date(Date.now() + 3_600_000).toISOString();
  const groups = [
    { name: "Gemini", buckets: [{ id: "g5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null, disabled: false }] },
    { name: "Gemini 4 Argon", buckets: [{ id: "a5h", name: "5h", window: "5h", remainingFraction: 0.1, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c5h", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: null, disabled: false }] },
  ];
  assert.equal(groupForPool(groups, "gemini")?.name, "Gemini");
  assert.equal(groupForPool(groups, "argon")?.name, "Gemini 4 Argon");
  assert.equal(groupForPool(groups, "third-party")?.name, "Claude / GPT");
  // 账号没有独立 Argon 组时安全回落到通用 Gemini 组，而不是 third-party。
  assert.equal(groupForPool([groups[0]], "argon")?.name, "Gemini");
  assert.equal(groupForPool(null, "gemini"), null);

  // 池穷尽必须相互独立：Argon 见底不得把 Gemini 一起判死。
  const quota = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
    { name: "Gemini 4 Argon", buckets: [{ id: "a", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];
  assert.equal(exhausted(quota, "gemini"), false);
  assert.equal(exhausted(quota, "argon"), true);
  assert.equal(resetOfExhausted(quota, "argon"), Date.parse(future));
  assert.equal(resetOfExhausted(quota, "gemini"), null);
});

test("v0.4.0 fallback: cooling pool never inflates unknown-role Orchestrator scoring and probe-timeout accounts stay ineligible", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  // 本地 isOrchestratorModel 不做 provider 前缀剥离，用裸 id 才能走到 unknown-role 评分分支。
  const orchestratorModel = "gemini-pro-orchestrator-v1";
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const quotaA = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.02, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.97, resetTime: future, disabled: false }] },
  ];
  const quotaB = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
  ];
  let aTimedOut = false;
  const makeAccounts = () => [
    accountV040({
      id: "default",
      label: "AccountA",
      kind: "system",
      status: aTimedOut ? "error" : "signed-in",
      email: "a@example.com",
      statusDetail: aTimedOut ? "agy did not answer within 5s" : null,
      quota: quotaA,
      createdAt: null,
    }),
    accountV040({
      id: "a50000001",
      label: "AccountB",
      kind: "profile",
      createdAt: new Date().toISOString(),
      quota: quotaB,
    }),
  ];
  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: [{ id: "a50000001", unsafeDetail: null, fallbackEnabled: true }],
        order: ["default", "a50000001"],
      }),
      get: (id) => (id === "default" ? undefined : { id, unsafeDetail: null, fallbackEnabled: true }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 }),
    labelOf: (id) => (id === "default" ? "AccountA" : "AccountB"),
    knownStatus: (id) => (id === "default" && aTimedOut ? "error" : "signed-in"),
    knownQuota: (id) => (id === "default" ? quotaA : quotaB),
    cachedAccountsSnapshot: makeAccounts,
    state: async () => ({
      accounts: makeAccounts(),
      defaultAccountId: "auto",
      fallback: { enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: (id) => id === "default" && aTimedOut,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
  };
  const controller = new FallbackController(mockService, new PendingSwitches(), {
    supportsModel: () => true,
    effectiveModelsForAccount: async () => ({ planner: null, executor: null }),
    cachedEffectiveModelsForAccount: () => ({ planner: null, executor: null }),
  });

  // 1) 未知角色 Orchestrator：Claude（third-party）冷却不得把账号整体判死，
  //    也不得用冷却池 97% 的高余量抬评分——只按可用的 Gemini 池 2% 计分。
  controller.setCooldown("default", "third-party", Date.now() + 60_000, "quota");
  assert.equal(controller.isEligible("default", orchestratorModel), true);
  assert.equal(controller.remainingQuota("default", orchestratorModel), 0.02);
  const preview = await controller.previewRouting(orchestratorModel);
  assert.equal(preview.chosenId, "a50000001");
  assert.equal(await controller.pickHealthyBest(orchestratorModel), "a50000001");
  controller.clearCooldown("default");

  // 2) 最近一次探针超时的账号必须同步判定为不合格（Auto 才能改选），preview 里标 probe-timeout，
  //    且 pickBestSync 侧栏口径与 preview 一致。
  aTimedOut = true;
  assert.equal(controller.isEligible("default", "gemini-4-neon-high"), false);
  const timeoutAccounts = makeAccounts();
  assert.equal(controller.pickBestSync(timeoutAccounts, "gemini-4-neon-high", "order"), "a50000001");
  const timeoutPreview = await controller.previewRouting("gemini-4-neon-high");
  assert.equal(timeoutPreview.candidates.find((candidate) => candidate.accountId === "default")?.reason, "probe-timeout");
  assert.equal(timeoutPreview.chosenId, "a50000001");
  controller.dispose();
});

test("v0.4.0 fallback: previewRouting explains candidates/exclusions and matches real routing incl. workspace default", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const iso = new Date().toISOString();
  const accounts = [
    accountV040({
      id: "default",
      label: "System",
      kind: "system",
      isDefaultForNewAgents: true,
      quota: quotaV040({ gemini: 0.9, thirdParty: 0.9 }),
      createdAt: null,
    }),
    accountV040({ id: "a10000001", label: "SignedOut", kind: "profile", status: "signed-out", createdAt: iso, quota: quotaV040({ gemini: 0.8 }) }),
    accountV040({ id: "a10000002", label: "Cooling", kind: "profile", createdAt: iso, quota: quotaV040({ gemini: 0.7 }) }),
    accountV040({ id: "a10000003", label: "FallbackOff", kind: "profile", fallbackEnabled: false, createdAt: iso, quota: quotaV040({ gemini: 0.6 }) }),
    accountV040({ id: "a10000004", label: "Workspace", kind: "profile", createdAt: iso, quota: quotaV040({ gemini: 0.2 }) }),
  ];
  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: accounts.filter((account) => account.id !== "default").map((account) => ({ id: account.id, unsafeDetail: null, fallbackEnabled: account.fallbackEnabled })),
        order: accounts.map((account) => account.id),
      }),
      get: (id) => (id === "default" ? undefined : accounts.find((account) => account.id === id) ?? null),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    state: async () => ({
      accounts,
      defaultAccountId: "auto",
      fallback: { enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 },
      revision: 1,
    }),
    workspaceDefaultFor: (workspaceId) => (workspaceId === "wks_1" ? "a10000004" : null),
    knownQuota: (id) => accounts.find((account) => account.id === id)?.quota ?? null,
    labelOf: (id) => accounts.find((account) => account.id === id)?.label ?? id,
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 }),
  };
  const controller = new FallbackController(mockService, new PendingSwitches(), {
    // a10000004 不支持 Claude，用来覆盖 unsupported-model 排除原因。
    supportsModel: (id, model) => !(id === "a10000004" && /claude/i.test(model ?? "")),
    effectiveModelsForAccount: async () => ({ planner: null, executor: null }),
    cachedEffectiveModelsForAccount: () => ({ planner: null, executor: null }),
  });
  controller.setCooldown("a10000002", "gemini", Date.now() + 60_000, "quota");

  const preview = await controller.previewRouting("gemini-4-neon-high");
  const reasons = Object.fromEntries(preview.candidates.map((candidate) => [candidate.accountId, candidate.reason]));
  assert.deepEqual(reasons, {
    default: "eligible",
    a10000001: "signed-out",
    a10000002: "cooldown",
    a10000003: "fallback-disabled",
    a10000004: "eligible",
  });
  assert.equal(preview.chosenId, "default");
  assert.equal(preview.chosenLabel, "System");
  assert.equal(preview.pool, "gemini");
  assert.equal(preview.timedOut, false);
  assert.equal(preview.model, "gemini-4-neon-high");
  assert.equal(agContracts.routingDecisionSchema.safeParse(preview).success, true);
  // preview 与真实选路一致：quota 策略下最高分账号、同步 pickBestSync 同结果。
  assert.equal(await controller.pickHealthyBest("gemini-4-neon-high"), preview.chosenId);
  assert.equal(controller.pickBestSync(accounts, "gemini-4-neon-high", "quota"), preview.chosenId);

  // 工作区默认优先于全局 Auto 选路（即使配额更低），也只在该工作区生效。
  const scoped = await controller.previewRouting("gemini-4-neon-high", "wks_1");
  assert.equal(scoped.chosenId, "a10000004");
  assert.equal((await controller.previewRouting("gemini-4-neon-high")).chosenId, "default");

  // Argon 模型显示 Argon 池（账号无独立 Argon 组时回落到 Gemini 池计分）。
  const argon = await controller.previewRouting("gemini-4-argon-high");
  assert.equal(argon.pool, "argon");
  assert.equal(argon.model, "gemini-4-argon-high");
  assert.equal(argon.chosenId, controller.pickBestSync(accounts, "gemini-4-argon-high", "quota"));

  // 不支持该模型的账号被解释为 unsupported-model，且不影响其他候选。
  const unsupported = await controller.previewRouting("claude-opus-5-5");
  assert.equal(unsupported.candidates.find((candidate) => candidate.accountId === "a10000004")?.reason, "unsupported-model");
  assert.equal(unsupported.pool, "third-party");
  controller.dispose();
});

test("v0.4.0 store: AccountStore rotates .bak, recovers corrupt JSON, and refuses overwrite on read I/O error", async (t) => {
  const dir = makeTempDir(t, "paseo-ag-store-");
  const { AccountStore } = require("../server/antigravity/store.ts");
  const file = path.join(dir, "accounts.json");
  const store = new AccountStore(() => file);
  await store.load();
  await store.update((data) => {
    data.workspaceDefaults["wks_1"] = "auto";
    data.accounts.push({
      id: "a12345678",
      label: "Work",
      createdAt: new Date().toISOString(),
      email: null,
      unsafeDetail: null,
      orchestrator: null,
      note: null,
      fallbackEnabled: true,
      credentialFiles: [],
    });
  });
  // 第二次写入把上一份有效索引轮换进 .bak。
  await store.update((data) => {
    data.workspaceDefaults["wks_2"] = "a12345678";
  });
  assert.equal(fs.existsSync(`${file}.bak`), true);
  const bak = JSON.parse(fs.readFileSync(`${file}.bak`, "utf8"));
  assert.equal(bak.workspaceDefaults.wks_1, "auto");
  assert.equal(bak.workspaceDefaults.wks_2, undefined);
  const live = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(live.workspaceDefaults.wks_2, "a12345678");

  // 主索引损坏：先留档为 .corrupt-*，再从 .bak 恢复并把恢复结果写回主索引。
  fs.writeFileSync(file, "{not-valid-json", "utf8");
  const recovered = new AccountStore(() => file);
  const loaded = await recovered.load();
  assert.equal(loaded.accounts.some((account) => account.id === "a12345678"), true);
  assert.equal(loaded.workspaceDefaults.wks_1, "auto");
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("accounts.json.corrupt-")));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).workspaceDefaults.wks_1, "auto");

  // 恢复后立刻重启（期间没有任何写入）仍必须保留恢复出的索引。
  const restarted = new AccountStore(() => file);
  assert.equal((await restarted.load()).workspaceDefaults.wks_1, "auto");

  // 主索引缺失但 .bak 仍在：恢复并回写主文件。
  fs.rmSync(file);
  const fromBak = new AccountStore(() => file);
  assert.equal((await fromBak.load()).workspaceDefaults.wks_1, "auto");
  assert.equal(fs.existsSync(file), true);

  // 非 ENOENT 读错误（EISDIR）：只读锁，且不得重命名/清空目标。
  const badPath = path.join(dir, "is-a-directory");
  fs.mkdirSync(badPath);
  const readOnlyStore = new AccountStore(() => badPath);
  await readOnlyStore.load();
  assert.match(readOnlyStore.readOnlyReason() ?? "", /read-only|could not read/i);
  await assert.rejects(
    () => readOnlyStore.update((data) => { data.defaultAccountId = "default"; }),
    /read-only|EISDIR|could not read/i,
  );
  assert.equal(fs.statSync(badPath).isDirectory(), true);
});

test("v0.4.0 store: unreadable .bak and newer schema versions lock accounts read-only without losing data", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("chmod 000 对 root 无效，无法模拟不可读备份");
    return;
  }
  const dir = makeTempDir(t, "paseo-ag-store-ro-");
  const { AccountStore } = require("../server/antigravity/store.ts");
  const acctFile = path.join(dir, "accounts.json");
  // 只有 .bak（主文件缺失）且备份不可读：必须只读保护，绝不重置为空索引覆盖备份。
  fs.writeFileSync(
    `${acctFile}.bak`,
    JSON.stringify({ version: 1, defaultAccountId: "auto", accounts: [], workspaceDefaults: { wks_keep: "auto" } }),
    "utf8",
  );
  fs.chmodSync(`${acctFile}.bak`, 0o000);
  const store = new AccountStore(() => acctFile);
  await store.load();
  assert.match(store.readOnlyReason() ?? "", /read-only/i);
  await assert.rejects(
    () => store.update((data) => { data.defaultAccountId = "default"; }),
    /read-only/i,
  );
  fs.chmodSync(`${acctFile}.bak`, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(`${acctFile}.bak`, "utf8")).workspaceDefaults.wks_keep, "auto");
  const recovered = new AccountStore(() => acctFile);
  assert.equal((await recovered.load()).workspaceDefaults.wks_keep, "auto");

  // 更高 schema 版本：只读锁，且原文件既不被重命名成 .corrupt-* 也不被覆盖。
  const futureFile = path.join(dir, "future-accounts.json");
  fs.writeFileSync(
    futureFile,
    JSON.stringify({ version: 2, defaultAccountId: "auto", accounts: [], workspaceDefaults: { wks_future: "auto" } }),
    "utf8",
  );
  const futureStore = new AccountStore(() => futureFile);
  await futureStore.load();
  assert.match(futureStore.readOnlyReason() ?? "", /read-only/i);
  await assert.rejects(
    () => futureStore.update((data) => { data.defaultAccountId = "default"; }),
    /read-only|Unsupported/i,
  );
  assert.equal(fs.existsSync(futureFile), true);
  assert.equal(JSON.parse(fs.readFileSync(futureFile, "utf8")).version, 2);
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith("future-accounts.json.corrupt-")), false);
});

test("v0.4.0 profile: credential deletion whitelist protects user files and non-credential sidecars", (t) => {
  const root = makeTempDir(t, "paseo-ag-cred-");
  const { isSafeDeletableCredentialPath } = require("../server/antigravity/profile.ts");
  const home = path.join(root, "home");
  const cli = path.join(home, ".gemini", "antigravity-cli");

  // 普通用户文档、嵌套夹具、共享会话目录里的文件都绝不能被当成可删凭证。
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "author-notes.md")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "demo", "fixtures", "credentials.json")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "brain", "conv-1", "auth.md")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "conversations", "token.db")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "plugin_data", "creds.json")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "settings.toml")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, "notes.md")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "acp-auth-state.json")), false);

  // agy 自身 CLI 目录里的知名凭证文件、以及 .gemini 根下的精确凭证文件名允许删除。
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "oauth_creds.json")), true);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "oauth_creds.json")), true);
});

test("v0.4.0 agy: probeLogFile refuses symlink targets/dirs and truncates oversized regular files safely", async (t) => {
  const dir = makeTempDir(t, "paseo-ag-probe-log-");
  const { probeLogFile } = require("../server/antigravity/agy.ts");
  const logDir = path.join(dir, "probe-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const victim = path.join(dir, "victim.txt");
  const bigPayload = "X".repeat(300 * 1024);
  fs.writeFileSync(victim, bigPayload, "utf8");
  fs.symlinkSync(victim, path.join(logDir, "a12345678.log"));

  // 日志路径被种下符号链接：拒绝打开且绝不截断链接目标。
  assert.equal(await probeLogFile("a12345678", dir), null);
  assert.equal(fs.statSync(victim).size, bigPayload.length);

  // 普通超大日志文件安全截断为 0。
  const regularLog = path.join(logDir, "default.log");
  fs.writeFileSync(regularLog, bigPayload, "utf8");
  assert.equal(await probeLogFile("default", dir), regularLog);
  assert.equal(fs.statSync(regularLog).size, 0);

  // probe-logs 目录本身是符号链接：拒绝。
  const badBase = path.join(dir, "bad-base");
  fs.mkdirSync(badBase, { recursive: true });
  fs.symlinkSync(logDir, path.join(badBase, "probe-logs"));
  assert.equal(await probeLogFile("default", badBase), null);

  // 数据根是普通文件：拒绝（不会在文件路径下建目录）。
  const fileRoot = path.join(dir, "not-a-dir");
  fs.writeFileSync(fileRoot, "x", "utf8");
  assert.equal(await probeLogFile("default", fileRoot), null);
});

test("v0.4.0 hooks: countActiveAgentsOnAccount retains mid-pagination opens and fails closed on enumeration errors", async () => {
  const { PendingSwitches, countActiveAgentsOnAccount } = require("../server/antigravity/hooks.ts");
  const { ACCOUNT_METADATA_KEY } = agContracts;
  const accountId = "a40000001";
  const pending = new PendingSwitches();
  let pageCalls = 0;
  const fakePaseo = {
    agents: {
      list: async (options = {}) => {
        pageCalls += 1;
        if (!options.page?.cursor) {
          // 第 1 页快照后宿主确认了该 agent 的 open；同时分页中途又发起了另一个 in-flight open。
          pending.endSwitch("agent-confirmed-mid-page");
          pending.beginSwitch("agent-started-mid-page", accountId);
          return { entries: [], pageInfo: { hasMore: true, nextCursor: "page-2" } };
        }
        return {
          entries: [
            { agent: { id: "agent-live", provider: "antigravity", metadata: { [ACCOUNT_METADATA_KEY]: accountId } } },
            { agent: { id: "agent-archived", provider: "antigravity", archivedAt: "2026-01-01T00:00:00.000Z", metadata: { [ACCOUNT_METADATA_KEY]: accountId } } },
          ],
          pageInfo: { hasMore: false },
        };
      },
    },
  };
  pending.beginSwitch("agent-confirmed-mid-page", accountId);
  const count = await countActiveAgentsOnAccount(fakePaseo, pending, accountId);
  assert.equal(pageCalls, 2);
  // 预捕获（分页中确认）+ 分页中新增 in-flight + 列表内 active 共 3 个；archived 不计入。
  assert.equal(count, 3);

  // 枚举失败必须 fail-closed：宁可拒绝删除，也不能把未知当成 0 个活跃 agent。
  const failing = { agents: { list: async () => { throw new Error("host unavailable"); } } };
  await assert.rejects(
    () => countActiveAgentsOnAccount(failing, new PendingSwitches(), accountId),
    /Could not verify whether active agents are using this account/,
  );
});

test("v0.4.0 hooks: previewAccountRemoval reports active/inbound agents and saved files before deletion", async () => {
  const { PendingSwitches, previewAccountRemoval } = require("../server/antigravity/hooks.ts");
  const { ACCOUNT_METADATA_KEY, PENDING_ACCOUNT_METADATA_KEY, accountRemovalPreviewSchema } = agContracts;
  const accountId = "a30000001";
  const pending = new PendingSwitches();
  pending.beginSwitch("agent-in-flight", accountId);
  let initCalls = 0;
  let savedCall = null;
  const fakeService = {
    init: async () => { initCalls += 1; },
    savedFiles: async (id, options) => {
      savedCall = { id, options };
      return { items: ["notes.md", ".config/settings.json"], folder: "~/Antigravity Console/Account" };
    },
  };
  const entries = [
    { agent: { id: "agent-active", title: "Active", provider: "antigravity", metadata: { [ACCOUNT_METADATA_KEY]: accountId } } },
    { agent: { id: "agent-inbound", title: "Inbound", provider: "antigravity", metadata: { [PENDING_ACCOUNT_METADATA_KEY]: accountId } } },
    { agent: { id: "agent-other", title: "Other", provider: "antigravity", metadata: { [ACCOUNT_METADATA_KEY]: "a30000002" } } },
    { agent: { id: "agent-archived", title: "Archived", provider: "antigravity", archivedAt: "2026-01-01T00:00:00.000Z", metadata: { [ACCOUNT_METADATA_KEY]: accountId } } },
    { agent: { id: "agent-dsh", title: "Dsh", provider: "dsh", metadata: { [ACCOUNT_METADATA_KEY]: accountId } } },
  ];
  const fakePaseo = { agents: { list: async () => ({ entries, pageInfo: { hasMore: false } }) } };
  const preview = await previewAccountRemoval(fakePaseo, fakeService, pending, accountId);

  assert.equal(initCalls, 1);
  assert.deepEqual(savedCall, { id: accountId, options: { forRemoval: true } });
  assert.deepEqual(preview.activeAgents.map((agent) => agent.id).sort(), ["agent-active", "agent-in-flight"]);
  assert.deepEqual(
    preview.activeAgents.find((agent) => agent.id === "agent-active"),
    { id: "agent-active", title: "Active", running: false },
  );
  assert.deepEqual(
    preview.activeAgents.find((agent) => agent.id === "agent-in-flight"),
    { id: "agent-in-flight", title: null, running: true },
  );
  assert.deepEqual(preview.pendingInboundAgents, [{ id: "agent-inbound", title: "Inbound" }]);
  assert.deepEqual(preview.savedFiles, { items: ["notes.md", ".config/settings.json"], folder: "~/Antigravity Console/Account" });
  assert.equal(accountRemovalPreviewSchema.safeParse(preview).success, true);
});

test("v0.4.0 signin: SignInManager.submit triggers onCodeWritten before signal exit on cancel", async (t) => {
  const { spawn } = require("node:child_process");
  const { SignInManager } = require("../server/antigravity/signin.ts");
  const root = makeTempDir(t, "paseo-ag-signin-cancel-");
  const manager = new SignInManager();
  const child = spawn(
    process.execPath,
    ["-e", "process.stdin.on('data', () => {}); setInterval(() => {}, 1000);"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // 已经退出。
    }
  });
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  const loginId = "test-login-cancel-after-write";
  const expiryTimer = setTimeout(() => undefined, 60_000);
  expiryTimer.unref?.();
  manager.pending.set(loginId, {
    loginId,
    accountId: "a60000001",
    logFile: path.join(root, "acp-login-cancel.log"),
    child,
    output: "",
    url: "",
    state: null,
    startedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    expiryTimer,
    exited,
    submitting: false,
  });

  let writtenAt = null;
  await assert.rejects(
    () =>
      manager.submit(loginId, "4/0AbCdEfGhIjKlMnOpQrStUvWxYz", {
        onCodeWritten: (at) => {
          writtenAt = at;
          // 模拟用户在 code 刚写入 stdin 的瞬间取消
          manager.cancel(loginId);
        },
      }),
    /Sign-in failed/i,
  );
  assert.ok(writtenAt !== null && Number.isFinite(writtenAt), "onCodeWritten must fire before the child is killed");
  await exited;
  clearTimeout(expiryTimer);
});

test("v0.4.0 accounts: AccountService async sign-in reports starting → waiting → cancelled status", async (t) => {
  const root = makeTempDir(t, "paseo-ag-signin-async-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = path.join(root, "paseo-home");
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const { AccountService } = require("../server/antigravity/accounts.ts");
  const { AccountStore } = require("../server/antigravity/store.ts");
  const { profileHome } = require("../server/antigravity/paths.ts");
  const accountId = "a9f8e7d6b";
  const store = new AccountStore();
  await store.update((data) => {
    data.accounts.push({ id: accountId, label: "Async", createdAt: new Date().toISOString() });
  });
  fs.mkdirSync(profileHome(accountId), { recursive: true });
  const fakeAgy = makeExecutable(
    path.join(root, "fake-agy.js"),
    `#!${process.execPath}
const fs = require("node:fs");
const logIdx = process.argv.indexOf("--log-file");
if (logIdx >= 0 && process.argv[logIdx + 1]) {
  fs.writeFileSync(process.argv[logIdx + 1], "using file-based token storage for this profile\\n");
}
process.stdout.write("Open https://accounts.google.com/o/oauth2/auth?state=st-async\\n");
process.stdin.on("data", () => {});
setInterval(() => {}, 1000);
`,
  );
  const service = new AccountService();
  // 白盒桩：跳过 PATH 上的真实 agy 探测，并且不把真实 HOME 镜像进 profile（不碰用户 ~/.gemini）。
  service.agy = async () => fakeAgy;
  service.ensureAccountProfile = async () => {};
  t.after(async () => {
    await service.dispose().catch(() => undefined);
  });

  const initial = await service.startSignInAsync(accountId);
  assert.equal(initial.phase, "starting");
  assert.equal(initial.accountId, accountId);
  assert.ok(initial.loginId);
  // 异步启动：先立即返回 starting，再由后台把 URL 填进 waiting 状态。
  const waiting = await waitForV040(
    () => {
      const status = service.getSignInStatus(initial.loginId);
      return status?.phase === "waiting" ? status : null;
    },
    10_000,
    "sign-in waiting phase",
  );
  assert.match(waiting.url ?? "", /^https:\/\/accounts\.google\.com\//);
  assert.equal(typeof waiting.expiresAt, "string");
  assert.equal(service.getSignInStatus("missing-login-id"), null);

  service.cancelSignIn(initial.loginId);
  assert.equal(service.getSignInStatus(initial.loginId)?.phase, "cancelled");
});

test("v0.4.0 hooks: agent.create/open prefer workspace default account and complete Paseo 0.19 mid-entry fusion", async () => {
  const { registerHooks, PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { profileCliDir } = require("../server/antigravity/paths.ts");
  const {
    ACCOUNT_METADATA_KEY,
    CREATED_AUTO_METADATA_KEY,
    CREATED_DEFAULT_SOURCE_METADATA_KEY,
    CREATED_MODEL_METADATA_KEY,
  } = agContracts;

  const hooks = [];
  const fakeServer = {
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  const accounts = new Map([
    ["acct-ws", { id: "acct-ws", label: "WS", unsafeDetail: null, fallbackEnabled: true, credentialFiles: [] }],
    ["acct-global", { id: "acct-global", label: "Global", unsafeDetail: null, fallbackEnabled: true, credentialFiles: [] }],
    ["acct-explicit", { id: "acct-explicit", label: "Explicit", unsafeDetail: null, fallbackEnabled: true, credentialFiles: [] }],
  ]);
  const ensured = [];
  const fakeService = {
    init: async () => undefined,
    hasWorkspaceDefaults: () => true,
    workspaceDefaultFor: (workspaceId) => (workspaceId === "wks_1" ? "acct-ws" : null),
    state: async () => ({ defaultAccountId: "acct-global", resolvedDefaultAccountId: "acct-global", accounts: [] }),
    fallbackSettings: () => ({ enabled: false, retries: 0, strategy: "order", preemptiveThreshold: 0 }),
    store: { get: (id) => accounts.get(id) ?? null },
    knownStatus: () => "signed-in",
    hasSignInFile: async () => true,
    isRemoving: () => false,
    isUnsafe: () => false,
    labelOf: (id) => accounts.get(id)?.label ?? id,
    ensureAccountProfile: async (id) => {
      ensured.push(id);
    },
  };
  const removers = registerHooks(fakeServer, fakeService, new PendingSwitches(), undefined, {
    registerOpenBefore: true,
  });
  const makePaseo = () => {
    const writes = [];
    return {
      writes,
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({ id: "ag-x", model: "gemini-3-pro" }),
            refresh: async () => ({ agent: { id: "ag-x", model: "gemini-3-pro" } }),
            setMetadata: async (patch) => {
              writes.push(patch);
            },
          }),
        },
      },
    };
  };
  try {
    const createBefore = hooks.find((hook) => hook.name === "agent.create.before");
    const openBefore = hooks.find((hook) => hook.name === "agent.open.before");
    assert.ok(createBefore, "expected agent.create.before hook");
    assert.ok(openBefore, "expected agent.open.before hook");
    const create = (request) => createBefore.handler({ request }, {});

    // A) 创建时有 workspaceId：工作区默认优先于全局默认。
    const createdWs = await create({
      config: { provider: "antigravity", model: "gemini-3-pro" },
      metadata: {},
      workspaceId: "wks_1",
    });
    assert.equal(createdWs.metadata[ACCOUNT_METADATA_KEY], "acct-ws");
    assert.equal(createdWs.metadata[CREATED_MODEL_METADATA_KEY], "gemini-3-pro");
    assert.equal(createdWs.metadata[CREATED_AUTO_METADATA_KEY], undefined);

    // B) 该工作区没有默认：回落到全局 defaultAccountId。
    const createdGlobal = await create({
      config: { provider: "antigravity", model: "gemini-3-pro" },
      metadata: {},
      workspaceId: "wks_2",
    });
    assert.equal(createdGlobal.metadata[ACCOUNT_METADATA_KEY], "acct-global");

    // C) 显式指定的账号不被工作区默认覆盖。
    const createdExplicit = await create({
      config: { provider: "antigravity", model: "gemini-3-pro" },
      metadata: { [ACCOUNT_METADATA_KEY]: "acct-explicit" },
      workspaceId: "wks_1",
    });
    assert.equal(createdExplicit.metadata[ACCOUNT_METADATA_KEY], "acct-explicit");

    // D) 旧宿主 create 不带 workspaceId：打 createdDefaultSource 标记，把默认分配推迟给 open.before。
    const deferred = await create({
      config: { provider: "antigravity", model: "gemini-3-pro" },
      metadata: {},
    });
    assert.equal(deferred.metadata[CREATED_DEFAULT_SOURCE_METADATA_KEY], "global");
    assert.equal(deferred.metadata[ACCOUNT_METADATA_KEY], undefined);

    // E) Paseo 0.19 融合：open.before 带着 workspaceId 接上被推迟的默认分配，并按工作区默认落库。
    const fused = makePaseo();
    const fusedResult = await openBefore.handler(
      {
        request: {
          agentId: "ag-x",
          provider: "antigravity",
          purpose: "interactive",
          metadata: deferred.metadata,
          workspaceId: "wks_1",
          env: {},
        },
      },
      { paseo: fused.paseo },
    );
    assert.equal(fusedResult.env.ANTIGRAVITY_HOME, profileCliDir("acct-ws"));
    await waitForV040(() => fused.writes.length >= 1, 2_000, "fused metadata write");
    assert.equal(fused.writes[0][ACCOUNT_METADATA_KEY], "acct-ws");
    assert.equal(fused.writes[0][CREATED_MODEL_METADATA_KEY], "gemini-3-pro");
    assert.equal(fused.writes[0][CREATED_DEFAULT_SOURCE_METADATA_KEY], null);
    assert.deepEqual(ensured, ["acct-ws"]);

    // F) 纯中途切入（create 未触发）：无 account / createdModel 元数据时同样按工作区默认接管并异步持久化。
    ensured.length = 0;
    const midEntry = makePaseo();
    const midResult = await openBefore.handler(
      {
        request: {
          agentId: "ag-x",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          workspaceId: "wks_1",
          env: {},
        },
      },
      { paseo: midEntry.paseo },
    );
    assert.equal(midResult.env.ANTIGRAVITY_HOME, profileCliDir("acct-ws"));
    await waitForV040(() => midEntry.writes.length >= 1, 2_000, "mid-entry metadata write");
    assert.equal(midEntry.writes[0][ACCOUNT_METADATA_KEY], "acct-ws");
    assert.deepEqual(ensured, ["acct-ws"]);

    // G) 该工作区无默认时中途切入回落到全局默认。
    const midGlobal = makePaseo();
    const midGlobalResult = await openBefore.handler(
      {
        request: {
          agentId: "ag-x",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          workspaceId: "wks_2",
          env: {},
        },
      },
      { paseo: midGlobal.paseo },
    );
    assert.equal(midGlobalResult.env.ANTIGRAVITY_HOME, profileCliDir("acct-global"));

    // H) history 回放不得重排账号或写元数据。
    const history = makePaseo();
    const historyResult = await openBefore.handler(
      {
        request: {
          agentId: "ag-x",
          provider: "antigravity",
          purpose: "history",
          metadata: {},
          workspaceId: "wks_1",
          env: {},
        },
      },
      { paseo: history.paseo },
    );
    assert.equal(historyResult.env.ANTIGRAVITY_HOME, undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(history.writes.length, 0);
  } finally {
    for (const remove of removers) remove();
  }
});

test("askQuestionCard formats both prefix and suffix Recommended markers and strips them from answers", () => {
  const { toolCallData } = require("../client/tool-call-data.ts");
  const suffixCard = toolCallData(
    {
      type: "tool_call",
      callId: "call-q-suffix",
      name: "ask_question",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          questions: [
            {
              question: "选择部署方案？",
              is_multi_select: false,
              options: ["增量灰度 (Recommended)", "全量直推"],
            },
          ],
        },
        output: "A1: 1",
      },
    },
    "complete",
  );
  assert.match(suffixCard.fields?.args[3]?.value ?? "", /1\. \[推荐\] 增量灰度/);
  assert.equal(suffixCard.fields?.result[0]?.value, "增量灰度");
});

test("v0.4.0 client accountQuota handles expired reset buckets, probe-timeout exclusion, and Argon/Gemini isolation", () => {
  const { isBucketResetExpired, pickBestLocal, compactQuotaSummary } = require("../client/antigravity/accountQuota.ts");
  const now = Date.parse("2026-12-03T12:00:00Z");
  assert.equal(isBucketResetExpired({ id: "b1", name: "5h", window: "5h", remainingFraction: 0, resetTime: "2026-12-03T11:59:00Z", disabled: false }, now), true);
  assert.equal(isBucketResetExpired({ id: "b2", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-03T13:00:00Z", disabled: false }, now), false);

  const mkAccount = (id, overrides = {}) => ({
    id,
    label: id,
    kind: "profile",
    usable: true,
    fallbackEnabled: true,
    status: "signed-in",
    statusDetail: null,
    email: null,
    plan: null,
    note: null,
    checkedAt: null,
    isDefaultForNewAgents: false,
    orchestratorOverride: null,
    supportedModels: null,
    cooldowns: [],
    quota: [
      {
        name: "Gemini Models",
        buckets: [{ id: "g5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: "2026-12-03T16:00:00Z", disabled: false }],
      },
      {
        name: "Argon Models",
        buckets: [{ id: "a5h", name: "5h", window: "5h", remainingFraction: 0.2, resetTime: "2026-12-03T16:00:00Z", disabled: false }],
      },
    ],
    ...overrides,
  });

  const timedOut = mkAccount("timed-out", { status: "error", statusDetail: "agy did not answer within 15s" });
  const healthy = mkAccount("healthy", {
    quota: [
      {
        name: "Gemini Models",
        buckets: [{ id: "g5h", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-03T16:00:00Z", disabled: false }],
      },
      {
        name: "Argon Models",
        buckets: [{ id: "a5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: "2026-12-03T16:00:00Z", disabled: false }],
      },
    ],
  });
  const picked = pickBestLocal([timedOut, healthy], "gemini-4-argon-high", "quota", now);
  assert.equal(picked?.id, "healthy");
  assert.equal(compactQuotaSummary(healthy, "gemini-4-argon-high", "en", now), "5h 90%");
  assert.equal(compactQuotaSummary(healthy, "gemini-4-neon-high", "en", now), "5h 50%");

  const { smartResetLabel } = require("../client/antigravity/accountQuota.ts");
  const localNow = Date.parse("2026-12-14T03:00:00Z");
  const in30s = new Date(localNow + 30_000).toISOString();
  const in45m = new Date(localNow + 45 * 60_000).toISOString();
  const in3h = new Date(localNow + 3 * 3_600_000).toISOString();
  const in3h30m = new Date(localNow + (3 * 60 + 30) * 60_000).toISOString();
  const in3d7h = new Date(localNow + (3 * 24 + 7) * 3_600_000).toISOString();
  const in4d = new Date(localNow + 4 * 24 * 3_600_000).toISOString();
  assert.equal(smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in30s, disabled: false }, "zh-CN", localNow), "<1分");
  assert.equal(smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in45m, disabled: false }, "zh-CN", localNow), "45分");
  assert.equal(smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in3h, disabled: false }, "zh-CN", localNow), "3小时");
  assert.equal(smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in3h30m, disabled: false }, "zh-CN", localNow), "3时30分");
  assert.equal(smartResetLabel({ id: "b", name: "7d", window: "weekly", remainingFraction: 0.6, resetTime: in3d7h, disabled: false }, "zh-CN", localNow), "3天7时");
  assert.equal(smartResetLabel({ id: "b", name: "7d", window: "weekly", remainingFraction: 0.6, resetTime: in4d, disabled: false }, "zh-CN", localNow), "4天");
  assert.equal(smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in3h30m, disabled: false }, "en", localNow), "3h30m");
  assert.equal(smartResetLabel({ id: "b", name: "7d", window: "weekly", remainingFraction: 0.6, resetTime: in3d7h, disabled: false }, "en", localNow), "3d7h");
  assert.equal(
    smartResetLabel({ id: "b", name: "5h", window: "5h", remainingFraction: 0, resetTime: new Date(localNow - 1000).toISOString(), disabled: false }, "zh-CN", localNow),
    null,
  );
  const withWeekly = mkAccount("with-weekly", {
    quota: [
      {
        name: "Gemini Models",
        buckets: [
          { id: "g5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: in3h30m, disabled: false },
          { id: "g7d", name: "weekly", window: "weekly", remainingFraction: 0.65, resetTime: in3d7h, disabled: false },
        ],
      },
    ],
  });
  assert.equal(
    compactQuotaSummary(withWeekly, "gemini-4-neon-high", "zh-CN", localNow, { includeReset: true }),
    "5h 80% (3时30分) · 7d 65% (3天7时)",
  );

  const { quotaPace } = require("../client/antigravity/accountQuota.ts");
  const onPace = quotaPace(
    { id: "p1", name: "5h", window: "5h", remainingFraction: 0.75, resetTime: new Date(localNow + 3 * 3_600_000).toISOString(), disabled: false },
    localNow,
  );
  assert.equal(onPace?.status, "on-pace");
  assert.equal(onPace?.tone, "success");
  assert.ok(Math.abs((onPace?.timeLeft ?? 0) - 0.6) < 1e-6);
  const aheadWarn = quotaPace(
    { id: "p2", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: new Date(localNow + 3 * 3_600_000).toISOString(), disabled: false },
    localNow,
  );
  assert.equal(aheadWarn?.status, "ahead");
  assert.equal(aheadWarn?.tone, "warning");
  assert.equal(aheadWarn?.aheadPercent, 10);
  const aheadDanger = quotaPace(
    { id: "p3", name: "weekly", window: "weekly", remainingFraction: 0.2, resetTime: new Date(localNow + 4 * 86_400_000).toISOString(), disabled: false },
    localNow,
  );
  assert.equal(aheadDanger?.status, "ahead");
  assert.equal(aheadDanger?.tone, "danger");
  assert.equal(quotaPace({ id: "p4", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: new Date(localNow - 1000).toISOString(), disabled: false }, localNow), null);
});

test("agent.open.before appends Chinese ask_question recommended prefix guidance on interactive open only", async () => {
  const { registerHooks, PendingSwitches, QUESTION_RECOMMENDED_PROMPT } = require("../server/antigravity/hooks.ts");
  const { toolCallData } = require("../client/tool-call-data.ts");
  const hooks = [];
  const fakeServer = {
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  const fakeService = {
    init: async () => {},
    fallbackSettings: () => ({ enabled: false, retries: 0, strategy: "order", preemptiveThreshold: 0 }),
    store: { get: () => null },
    ensureAccountProfile: async () => {},
  };
  const fakePaseo = {
    agents: {
      ref: () => ({
        current: () => ({ id: "ag-q", model: "gemini-4-neon" }),
        refresh: async () => ({ agent: { id: "ag-q", model: "gemini-4-neon" } }),
      }),
    },
  };
  const removers = registerHooks(fakeServer, fakeService, new PendingSwitches(), undefined, {
    registerOpenBefore: true,
  });
  try {
    const openBefore = hooks.find((h) => h.name === "agent.open.before");
    assert.ok(openBefore, "expected agent.open.before hook");

    const interactiveRes = await openBefore.handler(
      {
        request: {
          agentId: "ag-q",
          provider: "antigravity",
          purpose: "interactive",
          metadata: { [agContracts.ACCOUNT_METADATA_KEY]: agContracts.SYSTEM_ACCOUNT_ID },
          appendSystemPrompt: ["Existing host note"],
          env: {},
        },
      },
      { paseo: fakePaseo },
    );
    assert.deepEqual(interactiveRes.appendSystemPrompt, ["Existing host note", QUESTION_RECOMMENDED_PROMPT]);

    const dedupedRes = await openBefore.handler(
      {
        request: {
          agentId: "ag-q",
          provider: "antigravity",
          purpose: "interactive",
          metadata: { [agContracts.ACCOUNT_METADATA_KEY]: agContracts.SYSTEM_ACCOUNT_ID },
          appendSystemPrompt: [QUESTION_RECOMMENDED_PROMPT],
          env: {},
        },
      },
      { paseo: fakePaseo },
    );
    assert.deepEqual(dedupedRes.appendSystemPrompt, [QUESTION_RECOMMENDED_PROMPT]);

    const historyRes = await openBefore.handler(
      {
        request: {
          agentId: "ag-q",
          provider: "antigravity",
          purpose: "history",
          metadata: { [agContracts.ACCOUNT_METADATA_KEY]: agContracts.SYSTEM_ACCOUNT_ID },
          env: {},
        },
      },
      { paseo: fakePaseo },
    );
    assert.equal(historyRes.appendSystemPrompt, undefined);

    const cnCard = toolCallData(
      {
        type: "tool_call",
        callId: "call-q-cn-rec",
        name: "ask_question",
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            questions: [
              {
                question: "选择发布方式？",
                is_multi_select: false,
                options: ["（推荐）方案 A", "方案 B"],
              },
            ],
          },
          output: "A1: 1",
        },
      },
      "complete",
    );
    assert.match(cnCard.fields?.args[3]?.value ?? "", /1\. \[推荐\] 方案 A/);
    assert.equal(cnCard.fields?.result[0]?.value, "方案 A");
  } finally {
    for (const remove of removers) remove();
  }
});

test("mid-chat provider switch into Antigravity ignores foreign provider model from live snapshot (Paseo 0.19+)", async () => {
  const { registerHooks, PendingSwitches } = require("../server/antigravity/hooks.ts");
  const {
    ACCOUNT_METADATA_KEY,
    AUTO_ACCOUNT_ID,
    CREATED_MODEL_METADATA_KEY,
  } = require("../shared/antigravity/contracts.ts");
  const { profileCliDir } = require("../server/antigravity/paths.ts");

  const hooks = [];
  const fakeServer = {
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  const fakeService = {
    init: async () => {},
    state: () => ({ defaultAccountId: AUTO_ACCOUNT_ID }),
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 }),
    store: { get: (id) => (id === "acct-a" ? { id: "acct-a", label: "A" } : null) },
    ensureAccountProfile: async () => {},
  };
  const pickedModels = [];
  const fakeFallback = {
    pickBest: async (model) => {
      pickedModels.push(model);
      return "acct-a";
    },
    healthOf: async () => null,
  };
  const removers = registerHooks(fakeServer, fakeService, new PendingSwitches(), fakeFallback, {
    registerOpenBefore: true,
  });

  try {
    const openBefore = hooks.find((h) => h.name === "agent.open.before");
    assert.ok(openBefore);

    const makePaseo = ({ currentAgent, refreshedAgent }) => {
      const writes = [];
      let refreshCalls = 0;
      return {
        writes,
        get refreshCalls() {
          return refreshCalls;
        },
        paseo: {
          agents: {
            ref: () => ({
              current: () => currentAgent,
              refresh: async () => {
                refreshCalls += 1;
                return refreshedAgent ? { agent: refreshedAgent } : null;
              },
              setMetadata: async (patch) => {
                writes.push(patch);
              },
            }),
          },
        },
      };
    };

    // 1) Switching from Claude to Antigravity: current() still reports Claude + claude-sonnet-4-6.
    const fromClaude = makePaseo({
      currentAgent: { id: "ag-sw-1", provider: "claude", model: "claude-sonnet-4-6" },
      refreshedAgent: { id: "ag-sw-1", provider: "claude", model: "claude-sonnet-4-6" },
    });
    const res1 = await openBefore.handler(
      {
        request: {
          agentId: "ag-sw-1",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          workspaceId: "wks-1",
          env: {},
        },
      },
      { paseo: fromClaude.paseo },
    );
    assert.equal(res1.env.ANTIGRAVITY_HOME, profileCliDir("acct-a"));
    assert.equal(fromClaude.refreshCalls, 0);
    assert.deepEqual(pickedModels, [null]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fromClaude.writes.length, 1);
    assert.equal(fromClaude.writes[0][ACCOUNT_METADATA_KEY], "acct-a");
    assert.equal(Object.prototype.hasOwnProperty.call(fromClaude.writes[0], CREATED_MODEL_METADATA_KEY), false);

    // 2) Cache miss (current() undefined) + refresh() returns DSH model: still ignored.
    const fromDsh = makePaseo({
      currentAgent: undefined,
      refreshedAgent: { id: "ag-sw-2", provider: "deepseek-harness-native", model: "deepseek-reasoner" },
    });
    await openBefore.handler(
      {
        request: {
          agentId: "ag-sw-2",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          workspaceId: "wks-1",
          env: {},
        },
      },
      { paseo: fromDsh.paseo },
    );
    assert.equal(fromDsh.refreshCalls, 1);
    assert.deepEqual(pickedModels, [null, null]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fromDsh.writes.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(fromDsh.writes[0], CREATED_MODEL_METADATA_KEY), false);

    // 3) Native Antigravity snapshot: model is preserved for pool routing and persisted.
    const nativeAgy = makePaseo({
      currentAgent: { id: "ag-sw-3", provider: "antigravity", model: "gemini-4-neon" },
    });
    await openBefore.handler(
      {
        request: {
          agentId: "ag-sw-3",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          workspaceId: "wks-1",
          env: {},
        },
      },
      { paseo: nativeAgy.paseo },
    );
    assert.deepEqual(pickedModels, [null, null, "gemini-4-neon"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(nativeAgy.writes.length, 1);
    assert.equal(nativeAgy.writes[0][CREATED_MODEL_METADATA_KEY], "gemini-4-neon");
  } finally {
    for (const remove of removers) remove();
  }
});


// ---------------------------------------------------------------------------
// [v0.4.2] 邮箱归因 / 周额度 / 打开门控回归（单元 H）
// 夹具全部使用 os.tmpdir() 临时目录；需要数据目录的模块显式注入路径或临时
// PASEO_HOME（结束恢复），不读写真实 ~/.paseo、~/.gemini 或系统 keyring。
// ---------------------------------------------------------------------------

const v042Hour = 3_600_000;
const v042Week = 7 * 24 * v042Hour;
const v042Alpha = "alpha@example.test";
const v042Beta = "beta@example.test";
const v042Gamma = "gamma@example.test";
const v042Profile = "a12345678";

/** 与本地 QuotaSnapshot 同形的配额快照。 */
function v042Snapshot(quota, checkedAt, plan = "Test plan") {
  return { quota, checkedAt, plan };
}

/** 上游测试 fixture 的本地等价：start 是窗口起点，resetTime = start + 7 天。 */
function v042QuotaGroup(name, start, fraction = 0.5) {
  return {
    name,
    buckets: [
      {
        id: `${name}-weekly`,
        name,
        window: "weekly",
        disabled: false,
        remainingFraction: fraction,
        resetTime: start === null ? null : new Date(start + v042Week).toISOString(),
      },
    ],
  };
}

/** 写一个假 agy：向 --log-file 追加已登录行并输出 usage JSON；email/reset 从同目录 sample.json 读取。 */
function v042FakeAgyCode(sampleFile = "sample.json") {
  return [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const sample = JSON.parse(fs.readFileSync(path.join(__dirname, ${JSON.stringify(sampleFile)}), "utf8"));`,
    `const logIndex = process.argv.indexOf("--log-file");`,
    `if (logIndex >= 0 && process.argv[logIndex + 1]) {`,
    `  fs.appendFileSync(process.argv[logIndex + 1], "authenticated successfully as " + sample.email + "\\n");`,
    `}`,
    `process.stdout.write(JSON.stringify({`,
    `  status: "SUCCESS",`,
    `  command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.5, reset_time: sample.reset }] }] } },`,
    `}));`,
  ].join("\n");
}

test("[v0.4.2] activeEmail: normalizeEmail bounds and extractCredentialEmail erase direct/nested/invalid buffers", () => {
  const { normalizeEmail, extractCredentialEmail } = require("../server/antigravity/activeEmail.ts");

  assert.equal(normalizeEmail(" Alpha@Example.Test "), v042Alpha);
  assert.equal(normalizeEmail("USER@example.test"), "user@example.test");
  const longest = `${"a".repeat(254 - "@example.test".length)}@example.test`;
  assert.equal(longest.length, 254);
  assert.equal(normalizeEmail(longest), longest, "254 characters is still a valid address");
  for (const bad of [
    undefined,
    null,
    42,
    {},
    "",
    "no-at.example.test",
    "a@localhost",
    "two@@example.test",
    'a"b@example.test',
    "a b@example.test",
    `${longest}a`,
  ]) {
    assert.equal(normalizeEmail(bad), null, `expected invalid: ${String(bad).slice(0, 40)}`);
  }

  const direct = Buffer.from(JSON.stringify({ id_token_email: " Alpha@Example.Test " }));
  assert.equal(extractCredentialEmail(direct), v042Alpha);
  assert.ok(direct.every((byte) => byte === 0), "direct credential buffer must be erased");

  const token = Buffer.from(JSON.stringify({ id_token_email: v042Alpha.toUpperCase() }));
  const wrapped = Buffer.from(JSON.stringify({ token: token.toString("base64") }));
  assert.equal(extractCredentialEmail(wrapped), v042Alpha);
  assert.ok(wrapped.every((byte) => byte === 0), "nested credential buffer must be erased");

  for (const bytes of [Buffer.from("{"), Buffer.from('{"id_token_email":"invalid"}'), Buffer.alloc(65_537, 1)]) {
    assert.equal(extractCredentialEmail(bytes), null);
    assert.ok(bytes.every((byte) => byte === 0), "invalid credential buffer must be erased too");
  }
});

test("[v0.4.2] activeEmail: reader shares one sample inside 3s, resamples after and degrades to null", async () => {
  const { ActiveEmailReader } = require("../server/antigravity/activeEmail.ts");

  let reads = 0;
  const values = [v042Alpha, v042Beta];
  const reader = new ActiveEmailReader(async () => {
    const value = values[Math.min(reads, values.length - 1)];
    reads += 1;
    return value;
  });
  assert.deepEqual(await Promise.all([reader.observe(1_000), reader.observe(2_999)]), [
    { email: v042Alpha, sinceMs: 1_000 },
    { email: v042Alpha, sinceMs: 1_000 },
  ]);
  assert.equal(reads, 1, "observes inside one window must share a single in-flight sample");
  assert.deepEqual(await reader.observe(4_000), { email: v042Beta, sinceMs: 4_000 });
  assert.equal(reads, 2, "a sample 3s after the window start must re-read");
  assert.deepEqual(await reader.observe(4_500), { email: v042Beta, sinceMs: 4_000 });
  assert.equal(reads, 2, "later observes inside the new window share it");

  const failed = new ActiveEmailReader(async () => {
    throw new Error("keyring unavailable");
  });
  assert.deepEqual(await failed.observe(20_000), { email: null, sinceMs: 20_000 }, "a read failure degrades to null");

  const messy = new ActiveEmailReader(async () => "  User@Example.TEST ");
  assert.equal((await messy.observe(30_000)).email, "user@example.test", "reader output is normalized");

  const empty = new ActiveEmailReader(async () => null);
  assert.deepEqual(await empty.observe(40_000), { email: null, sinceMs: 40_000 });
});

test("[v0.4.2] accountHistory: backfill, real switches, slots and spans stay time-correct", (t) => {
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const dir = makeTempDir(t, "paseo-ag-history-");
  const file = path.join(dir, "timeline.json");
  const history = new AccountHistory(file, []);

  // A profile slot observation before any system login is only visible through that slot.
  history.record(v042Profile, v042Alpha, 80);
  assert.equal(history.emailAt(50), null);

  // The single system login backfills the whole timeline until a second email is observed.
  history.record("default", " Alpha@Example.Test ", 100, v042Snapshot([v042QuotaGroup("Gemini", 90_000)], 100));
  assert.equal(history.emailAt(1), v042Alpha, "a sole observed login backfills earlier times");
  assert.equal(history.forSlot(v042Profile, 1), v042Alpha, "forSlot backfills a profile's first email");

  // A second system email ends the backfill and splits the timeline at the switch.
  history.record("default", v042Beta, 200);
  assert.equal(history.emailAt(99), null);
  assert.equal(history.emailAt(100), v042Alpha);
  assert.equal(history.emailAt(199), v042Alpha);
  assert.equal(history.emailAt(200), v042Beta);
  assert.equal(history.observedForSlot("default", 199), v042Alpha);
  assert.equal(history.observedForSlot("default", 99), null);

  // includeSpans pins a profile identity; observedForSlot stays exact while forSlot backfills.
  history.includeSpans([{ accountId: v042Profile, since: 300, email: v042Beta.toUpperCase() }]);
  assert.equal(history.forSlot(v042Profile, 350), v042Beta);
  assert.equal(history.forSlot(v042Profile, 299), v042Alpha);
  assert.equal(history.observedForSlot(v042Profile, 350), v042Beta);
  assert.equal(history.observedForSlot(v042Profile, 50), null);

  // A span in the system slot is a running session, not a global switch: it only teaches known emails.
  const before = history.emailAt(250);
  history.includeSpans([{ accountId: "default", since: 400, email: v042Gamma }]);
  history.refresh();
  assert.equal(history.emailAt(250), before, "a system span must not rewrite the global timeline");
  assert.ok([...history.knownEmails()].includes(v042Gamma), "span emails still become known identities");

  // Quota snapshots are keyed by email; later empty snapshots only refresh the plan.
  assert.equal(history.quotaFor(v042Alpha)?.quota[0]?.buckets[0]?.id, "Gemini-weekly");
  assert.equal(history.quotaFor(v042Alpha)?.plan, "Test plan");
  assert.equal(history.quotaFor(v042Gamma), null);
  history.record("default", v042Alpha, 500, v042Snapshot([], 500, "Other plan"));
  assert.equal(history.quotaFor(v042Alpha)?.plan, "Other plan");
  assert.equal(history.quotaFor(v042Alpha)?.quota.length, 1, "an empty later snapshot keeps the last quota");
});

test("[v0.4.2] accountHistory: 0o600 persistence restores across restart and corrupt/newer files are never overwritten", (t) => {
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const dir = makeTempDir(t, "paseo-ag-history-file-");
  const file = path.join(dir, "nested", "account-timeline.json");
  const history = new AccountHistory(file, []);
  history.record("default", v042Alpha, 100);
  history.record("default", v042Beta, 200);
  assert.equal(fs.existsSync(file), true, "recording must flush the timeline to disk");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the timeline file must be owner-only");
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, "the data directory must be owner-only");

  const restored = new AccountHistory(file, []);
  restored.refresh();
  assert.equal(restored.emailAt(199), v042Alpha);
  assert.equal(restored.emailAt(200), v042Beta);

  // Corrupt local history: writable stays off so a real user file is never clobbered.
  const corrupt = path.join(dir, "corrupt.json");
  fs.writeFileSync(corrupt, "{not json");
  const corruptHistory = new AccountHistory(corrupt, []);
  corruptHistory.refresh();
  corruptHistory.record("default", v042Alpha, 300);
  assert.equal(fs.readFileSync(corrupt, "utf8"), "{not json", "a corrupt file must not be overwritten");
  assert.equal(corruptHistory.emailAt(300), v042Alpha, "in-memory recording still works");

  // A newer format is likewise preserved rather than rewritten.
  const newer = path.join(dir, "newer.json");
  fs.writeFileSync(newer, JSON.stringify({ version: 2, slots: {}, accounts: {} }));
  const newerHistory = new AccountHistory(newer, []);
  newerHistory.refresh();
  newerHistory.record("default", v042Beta, 400);
  assert.equal(JSON.parse(fs.readFileSync(newer, "utf8")).version, 2, "a newer schema is never downgraded");
});

test("[v0.4.2] weeklyQuota: four states, pool ownership and completion-time billing boundaries", () => {
  const { resolveWeeklyQuotaWindow, weeklyBillingTime } = require("../server/antigravity/weeklyQuota.ts");
  const now = 1_800_000_000_000;
  const gemini = v042QuotaGroup("Gemini", now - 5 * v042Hour);
  const unused = v042QuotaGroup("Unused", now - v042Week);
  unused.buckets[0].disabled = true;
  const other = v042QuotaGroup("Short", now - v042Week);
  other.buckets[0].window = "5h";
  other.buckets[0].id = "5h";
  const weekly = resolveWeeklyQuotaWindow(
    v042Alpha,
    v042Snapshot(
      [
        gemini,
        v042QuotaGroup("Claude / GPT", now - v042Hour),
        v042QuotaGroup("Gemini Argon", now - 3 * v042Hour),
        unused,
        other,
      ],
      now - 1000,
    ),
    now,
  );
  assert.equal(weekly.status, "active");
  assert.equal(weekly.accountId, v042Alpha);
  assert.equal(weekly.windowStart, now - 5 * v042Hour);
  assert.equal(weekly.windowEnd, now);
  assert.equal(weekly.resetAt, now - 5 * v042Hour + v042Week);
  assert.equal(weekly.pools.length, 3, "disabled and non-weekly buckets are not pools");
  assert.deepEqual(weekly.pools.map((pool) => pool.key).sort(), ["argon", "gemini", "third-party"]);
  assert.deepEqual(
    Object.fromEntries(weekly.pools.map((pool) => [pool.key, [pool.status, pool.start, pool.label]])),
    {
      gemini: ["active", now - 5 * v042Hour, "Gemini"],
      argon: ["active", now - 3 * v042Hour, "Argon"],
      "third-party": ["active", now - v042Hour, "Claude / GPT"],
    },
  );
  assert.equal(weeklyBillingTime(weekly, now - 4 * v042Hour, 0, "Gemini Carbon"), now - 4 * v042Hour);
  assert.equal(
    weeklyBillingTime(weekly, now - 2 * v042Hour, 0, "Orchestrator (Claude Opus)"),
    null,
    "the third-party pool starts later than this call",
  );
  assert.equal(weeklyBillingTime(weekly, now - v042Hour - 1000, 1, "GPT"), now - v042Hour);
  assert.equal(weeklyBillingTime(weekly, now - v042Hour - 1001, 1, "GPT"), null);
  assert.equal(weeklyBillingTime(weekly, now - 4 * v042Hour, 0, "Gemini Argon"), null, "the argon pool starts later");
  assert.equal(weeklyBillingTime(weekly, now - 1000, 1, "Gemini"), now);
  assert.equal(weeklyBillingTime(weekly, now, 1, "Gemini"), null, "a completion after windowEnd is unbillable");

  const poolAliases = resolveWeeklyQuotaWindow(
    v042Alpha,
    v042Snapshot([v042QuotaGroup("Third Party Models", now - v042Hour), v042QuotaGroup("Orchestrator", now - 2 * v042Hour)], now - 1000),
    now,
  );
  assert.deepEqual(poolAliases.pools.map((pool) => pool.key).sort(), ["gemini", "third-party"]);

  const noArgon = resolveWeeklyQuotaWindow(v042Alpha, v042Snapshot([gemini], now - 1000), now);
  assert.equal(
    weeklyBillingTime(noArgon, now - 4 * v042Hour, 0, "Argon"),
    now - 4 * v042Hour,
    "an absent argon pool falls back to gemini",
  );

  const untouched = resolveWeeklyQuotaWindow(v042Alpha, v042Snapshot([v042QuotaGroup("Gemini", null, 1)], now - v042Hour), now);
  assert.equal(untouched.status, "unstarted");
  assert.equal(untouched.pools[0].start, now - v042Hour);
  assert.equal(untouched.resetAt, null);
  assert.equal(weeklyBillingTime(untouched, now - v042Hour - 1, 0, "Gemini"), null);
  assert.equal(weeklyBillingTime(untouched, now - v042Hour, 0, "Gemini"), now - v042Hour);

  const expired = resolveWeeklyQuotaWindow(
    v042Alpha,
    v042Snapshot([v042QuotaGroup("Gemini", now - v042Week - v042Hour)], now - 1000),
    now,
  );
  assert.equal(expired.status, "expired");
  assert.equal(expired.pools[0].resetAt, now - v042Hour);
  assert.equal(weeklyBillingTime(expired, now - v042Hour - 1000, 0, "Gemini"), null);
  assert.equal(weeklyBillingTime(expired, now - v042Hour, 0, "Gemini"), now - v042Hour);

  for (const quota of [
    null,
    v042Snapshot([v042QuotaGroup("Gemini", null)], now - 1000),
    v042Snapshot([v042QuotaGroup("Gemini", now - 2 * v042Week - 1000)], now - 1000),
    v042Snapshot([v042QuotaGroup("Gemini", null, 1)], now - 2 * v042Week),
  ]) {
    const period = resolveWeeklyQuotaWindow(null, quota, now);
    assert.equal(period.status, "unavailable");
    assert.equal(period.accountId, null);
    assert.equal(period.windowStart, now - v042Week);
    assert.equal(period.resetAt, null);
  }
});

test("[v0.4.2] agy: loginObservation resolves New Year timestamps and plain lines fall back to mtime", () => {
  const { loginObservation, lastLogEmail } = require("../server/antigravity/agy.ts");
  const mtime = +new Date(2026, 0, 1, 9, 0, 0);
  assert.deepEqual(
    loginObservation(`I1231 23:59:58.123456 source.go:7] authenticated successfully as ${v042Alpha}`, mtime),
    { email: v042Alpha, sinceMs: +new Date(2025, 11, 31, 23, 59, 58, 123) },
    "a December line in a January file belongs to the previous year",
  );
  assert.deepEqual(
    loginObservation(`authenticated successfully as ${v042Beta}`, mtime),
    { email: v042Beta, sinceMs: mtime },
    "a line without a timestamp uses the log mtime",
  );
  assert.deepEqual(
    loginObservation(
      `W1231 23:59:59.5 x.go:1] authenticated successfully as ${v042Alpha}\n` +
        `I1231 23:59:58.9 y.go:2] authenticated successfully as ${v042Beta}`,
      mtime,
    ),
    { email: v042Beta, sinceMs: +new Date(2025, 11, 31, 23, 59, 58, 900) },
    "the last login line wins",
  );
  assert.equal(loginObservation("authenticated successfully as not-an-email", mtime), null);
  assert.equal(lastLogEmail(`authenticated successfully as ${v042Alpha}.`), v042Alpha, "trailing punctuation is stripped");
});

test("[v0.4.2] agy: probeAccount extracts each probe's own email and removes its private log", async (t) => {
  const { probeAccount } = require("../server/antigravity/agy.ts");
  const root = makeTempDir(t, "paseo-ag-probe-email-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = path.join(root, "paseo-home");
  try {
    const fakeAgy = makeExecutable(path.join(root, "fake-agy.js"), v042FakeAgyCode());
    const sampleFile = path.join(root, "sample.json");

    writeJson(sampleFile, { email: v042Alpha, reset: new Date(Date.now() + v042Hour).toISOString() });
    const first = await probeAccount(fakeAgy, "default", 15_000);
    assert.equal(first.kind, "signed-in");
    assert.equal(first.email, v042Alpha);
    assert.equal(first.quota[0].name, "Gemini Models");

    writeJson(sampleFile, { email: v042Beta, reset: new Date(Date.now() + 2 * v042Hour).toISOString() });
    const second = await probeAccount(fakeAgy, "default", 15_000);
    assert.equal(second.kind, "signed-in");
    assert.equal(second.email, v042Beta, "each probe reads only its own log");
    assert.notEqual(first.email, second.email);

    const logFile = path.join(
      process.env.PASEO_HOME,
      "plugin-data",
      "dsh-paseo",
      "antigravity",
      "probe-logs",
      "default.log",
    );
    assert.deepEqual(fs.readdirSync(path.dirname(logFile)), [], "neither identity persists in shared or private logs");
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  }
});

test("[v0.4.2] hooks: blocksOpenWithoutHealthyAccount blocks only creates and auth failures", () => {
  const { blocksOpenWithoutHealthyAccount } = require("../server/antigravity/hooks.ts");
  for (const problem of ["quota", "low-quota", "transient", "error"]) {
    assert.equal(blocksOpenWithoutHealthyAccount("create", problem), true, `create/${problem}`);
    for (const reason of ["resume", "refresh", "import"]) {
      assert.equal(blocksOpenWithoutHealthyAccount(reason, problem), false, `${reason}/${problem}`);
    }
  }
  for (const reason of ["create", "resume", "refresh", "import"]) {
    assert.equal(blocksOpenWithoutHealthyAccount(reason, "auth"), true, reason);
  }
});

test("[v0.4.2] hooks: agent.turn.before samples usage identity before attribution only for antigravity turns", async () => {
  const { PendingSwitches, registerHooks } = require("../server/antigravity/hooks.ts");
  const { server, hooks } = createFakeServer();
  const events = [];
  const sampled = [];
  const fakeService = { init: async () => {} };
  const conversationId = "12345678-1234-4234-8234-123456789abc";
  const fakePaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { persistence: { conversationId } } }),
        setMetadata: async () => {},
      }),
    },
  };
  const removers = registerHooks(server, fakeService, new PendingSwitches(), undefined, {
    registerOpenBefore: false,
    onTurnStart: async (at) => {
      sampled.push(at);
      events.push("identity:start");
      await new Promise((resolve) => setImmediate(resolve));
      events.push("identity:end");
    },
    onConversationAccount: (id, accountId) => {
      events.push(`attribution:${id}:${accountId}`);
    },
  });
  try {
    const turnBefore = hooks.find((hook) => hook.name === "agent.turn.before");
    assert.ok(turnBefore, "expected agent.turn.before hook");
    const before = Date.now();
    await turnBefore.handler(
      { agent: { id: "ag-turn", provider: "antigravity", metadata: { [agContracts.ACCOUNT_METADATA_KEY]: "acct-a" } } },
      { paseo: fakePaseo },
    );
    await waitForV040(() => events.some((event) => event.startsWith("attribution:")), 2_000, "attribution callback");
    assert.equal(sampled.length, 1, "an antigravity turn must sample usage identity");
    assert.ok(sampled[0] >= before, "the sample timestamp is taken at turn start");
    assert.ok(events.indexOf("identity:end") < events.findIndex((event) => event.startsWith("attribution:")),
      "identity sampling completes before attribution is recorded");
    assert.deepEqual(events.find((event) => event.startsWith("attribution:")), `attribution:${conversationId}:acct-a`);

    await turnBefore.handler(
      { agent: { id: "ag-other", provider: "deepseek-harness-native", metadata: {} } },
      { paseo: fakePaseo },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sampled.length, 1, "non-antigravity turns must not sample the Antigravity login");
  } finally {
    for (const remove of removers) remove();
  }
});

/**
 * 用真实 registerHooks 搭一个可定制的 open 场景：fake service / fallback / paseo。
 * options.health / next / redirect 控制 fallback 行为；accounts 控制 store 可见账号。
 */
function v042CreateOpenHarness(options = {}) {
  const { PendingSwitches, registerHooks } = require("../server/antigravity/hooks.ts");
  const hooks = [];
  const server = {
    addHook(name, handler) {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  const accounts = new Map(
    Object.entries(
      options.accounts ?? {
        "acct-a": { id: "acct-a", label: "Account A", unsafeDetail: null, fallbackEnabled: true },
      },
    ),
  );
  const calls = [];
  const fakeService = {
    init: async () => {},
    state: async () => ({
      defaultAccountId: options.defaultAccountId ?? "acct-a",
      resolvedDefaultAccountId: options.defaultAccountId ?? "acct-a",
      accounts: [],
    }),
    fallbackSettings: () => options.fallbackSettings ?? { enabled: true, retries: 0, strategy: "order", preemptiveThreshold: 0 },
    store: { get: (id) => accounts.get(id) ?? null },
    knownStatus: () => options.knownStatus ?? "signed-in",
    hasSignInFile: async () => options.hasSignInFile ?? true,
    isRemoving: () => false,
    isUnsafe: () => false,
    ensureAccountProfile: async () => {},
    labelOf: (id) => accounts.get(id)?.label ?? id,
  };
  const fakeFallback = {
    healthOf: async (accountId, model) => {
      calls.push(["healthOf", accountId, model ?? null]);
      return options.health ?? null;
    },
    pickNext: async (accountId) => {
      calls.push(["pickNext", accountId]);
      return options.next ?? null;
    },
    redirectForOpen: async (paseo, agentId, accountId, reason) => {
      calls.push(["redirectForOpen", accountId, reason]);
      return options.redirect ?? null;
    },
    pickBest: async () => options.pickBest ?? null,
    lowQuotaTarget: null,
  };
  const currentAgent = options.current ?? { id: "ag-open", provider: "antigravity", model: "gemini-4-neon" };
  const fakePaseo = {
    agents: {
      ref: () => ({
        current: () => currentAgent,
        refresh: async () => ({ agent: currentAgent }),
        setMetadata: async (patch) => {
          calls.push(["setMetadata", patch]);
        },
      }),
    },
  };
  const removers = registerHooks(server, fakeService, new PendingSwitches(), fakeFallback, {
    registerOpenBefore: true,
  });
  return {
    calls,
    open(request) {
      const hook = hooks.find((entry) => entry.name === "agent.open.before");
      return hook.handler({ request }, { paseo: fakePaseo });
    },
    cleanup() {
      for (const remove of removers) remove();
    },
  };
}

test("[v0.4.2] hooks: unhealthy existing agents still open while new agents fail fast without a healthy alternative", async () => {
  const { profileCliDir } = require("../server/antigravity/paths.ts");
  const { ACCOUNT_METADATA_KEY } = agContracts;

  const existingHarness = v042CreateOpenHarness({ health: "quota", next: null });
  try {
    const result = await existingHarness.open({
      agentId: "ag-open",
      provider: "antigravity",
      purpose: "interactive",
      metadata: { [ACCOUNT_METADATA_KEY]: "acct-a" },
      env: {},
    });
    assert.ok(result, "an existing agent on an out-of-quota account must still open");
    assert.equal(result.env.ANTIGRAVITY_HOME, profileCliDir("acct-a"));
    const healthCall = existingHarness.calls.find(([kind]) => kind === "healthOf");
    assert.deepEqual(healthCall, ["healthOf", "acct-a", "gemini-4-neon"]);
    assert.ok(
      existingHarness.calls.some(([kind, accountId]) => kind === "redirectForOpen" && accountId === "acct-a"),
      "the existing-agent path still tries fallback routing",
    );
  } finally {
    existingHarness.cleanup();
  }

  const createHarness = v042CreateOpenHarness({ health: "quota", next: null });
  try {
    await assert.rejects(
      () =>
        createHarness.open({
          agentId: "ag-new",
          provider: "antigravity",
          purpose: "interactive",
          metadata: {},
          env: {},
        }),
      /No healthy account is available for this agent\. Retry after account availability changes\./,
      "a new agent must fail fast when the only account is unhealthy",
    );
  } finally {
    createHarness.cleanup();
  }
});

test("[v0.4.2] hooks: removed and signed-out existing accounts still fail the open", async () => {
  const { ACCOUNT_METADATA_KEY } = agContracts;
  const request = {
    agentId: "ag-gone",
    provider: "antigravity",
    purpose: "interactive",
    metadata: { [ACCOUNT_METADATA_KEY]: "acct-a" },
    env: {},
  };

  const removedHarness = v042CreateOpenHarness({ accounts: {}, health: null });
  try {
    await assert.rejects(() => removedHarness.open({ ...request }), /has been removed/);
  } finally {
    removedHarness.cleanup();
  }

  const signedOutHarness = v042CreateOpenHarness({ hasSignInFile: false, health: null });
  try {
    await assert.rejects(() => signedOutHarness.open({ ...request }), /no independent sign-in/i);
  } finally {
    signedOutHarness.cleanup();
  }
});

// 与既有 writePb helper 同形的 sqlite protobuf 夹具（只在本组用例内使用）。
function v042PbVarint(value) {
  const out = [];
  let rest = BigInt(value);
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest > 0n) byte |= 0x80;
    out.push(byte);
  } while (rest > 0n);
  return Buffer.from(out);
}

function v042PbField(field, value) {
  if (typeof value === "number") return Buffer.concat([v042PbVarint((field << 3) | 0), v042PbVarint(value)]);
  const raw = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([v042PbVarint((field << 3) | 2), v042PbVarint(raw.length), raw]);
}

function statsStep(at, responseId) {
  const timestamp = Buffer.concat([
    v042PbField(1, Math.floor(at / 1000)),
    v042PbField(2, (at % 1000) * 1e6),
  ]);
  return Buffer.concat([v042PbField(1, timestamp), v042PbField(9, v042PbField(7, responseId))]);
}

function v042WriteStatsDb(cliDir, conversationId, calls, appendAt) {
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(cliDir, "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${conversationId}.db`));
  try {
    if (appendAt === undefined) {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);");
    }
    const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
    const insertStep = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
    calls.forEach((call, offset) => {
      const index = (appendAt ?? 0) + offset;
      const responseId = call.responseId ?? `resp-${index}`;
      const usage = Buffer.concat([
        v042PbField(2, call.input ?? 10),
        v042PbField(3, call.output ?? 5),
        v042PbField(7, responseId),
      ]);
      const payload = Buffer.concat([
        v042PbField(4, usage),
        v042PbField(19, call.modelId ?? "gemini-3-pro"),
        v042PbField(21, call.modelLabel ?? "Gemini 3 Pro"),
      ]);
      insertGen.run(index, v042PbField(1, payload));
      insertStep.run(index, statsStep(call.at, responseId));
    });
  } finally {
    db.close();
  }
}

for (const scenario of [
  "rollback", "immediate reuse", "reuse with growth", "step timestamp", "first step", "append with history edit",
  "decode failure", "malformed step during append", "unchanged signature",
]) {
  test(`stats: incremental ${scenario} matches fresh SQLite reads and daily account totals`, async (context) => {
    const { DatabaseSync } = require("node:sqlite");
    const { UsageStatsReader } = require("../server/antigravity/stats.ts");
    const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
    const root = makeTempDir(context, "paseo-ag-incremental-");
    const cliDir = path.join(root, "cli");
    const history = new AccountHistory(path.join(root, "history.json"), []);
    const midnight = new Date(2026, 4, 6).getTime();
    let clock = midnight + v042Hour;
    context.mock.method(Date, "now", () => clock);
    history.record("default", v042Alpha, midnight - v042Hour);
    history.record("default", v042Beta, midnight);
    const options = { cliDir, accountHistory: history, attributionPath: path.join(root, "attribution.json") };
    const reader = new UsageStatsReader(options);
    context.after(() => reader.dispose());
    const conversationId = "33333333-3333-4333-8333-333333333333";
    const file = path.join(cliDir, "conversations", `${conversationId}.db`);
    const initial = [100, 200, 300].map((input, index) => ({ input, at: midnight - (3 - index) * 1000 }));
    v042WriteStatsDb(cliDir, conversationId, initial);
    const stat = fs.statSync(file);
    const daily = (adapter, account) => new UsageStatsEngine({ dshHome: root, antigravityStats: adapter })
      .daily({ source: "antigravity", account });
    function advanceSignature() {
      clock += 6000;
      fs.utimesSync(file, clock / 1000, clock / 1000);
      assert.equal(fs.statSync(file).ino, stat.ino);
      assert.equal(fs.statSync(file).size, stat.size);
    }
    async function compare(expected, advance = true) {
      if (advance) advanceSignature();
      const fresh = new UsageStatsReader(options);
      try {
        const records = await reader.allRecords();
        assert.deepEqual(records, await fresh.allRecords());
        assert.deepEqual(records.map(({ input, at, accountId }) => [input, at, accountId]),
          expected.map(({ input, at }) => [input, at, at < midnight ? v042Alpha : v042Beta]));
        for (const account of [undefined, v042Alpha, v042Beta]) {
          assert.deepEqual(await daily(reader, account), await daily(fresh, account));
        }
      } finally {
        fresh.dispose();
      }
    }
    await compare(initial);
    const database = new DatabaseSync(file);
    try {
      const updateStep = (index, at) => database.prepare("UPDATE steps SET metadata = ? WHERE idx = ?")
        .run(statsStep(at, `resp-${index}`), index);
      if (scenario === "rollback") {
        database.exec("DELETE FROM gen_metadata WHERE idx > 0; DELETE FROM steps WHERE idx > 0;");
        await compare(initial.slice(0, 1));
        const appended = [{ input: 900, at: midnight + 1000 }, { input: 1000, at: midnight + 2000 }];
        v042WriteStatsDb(cliDir, conversationId, appended, 1);
        await compare([initial[0], ...appended]);
        database.exec("DELETE FROM gen_metadata; DELETE FROM steps;");
        await compare([]);
        v042WriteStatsDb(cliDir, conversationId, appended, 0);
        await compare(appended);
      } else if (scenario === "immediate reuse" || scenario === "reuse with growth") {
        database.exec("DELETE FROM gen_metadata WHERE idx > 0; DELETE FROM steps WHERE idx > 0;");
        const replaced = [{ input: 900, at: midnight + 1000 }, initial[2]];
        if (scenario === "reuse with growth") replaced.push({ input: 1000, at: midnight + 2000 });
        v042WriteStatsDb(cliDir, conversationId, replaced, 1);
        await compare([initial[0], ...replaced]);
      } else if (scenario === "unchanged signature") {
        const prepare = context.mock.method(DatabaseSync.prototype, "prepare");
        clock += 6000;
        assert.equal((await reader.allRecords()).length, initial.length);
        assert.equal((await reader.conversationCost(conversationId)).unpricedRequests, initial.length);
        const tableReads = () => prepare.mock.calls.filter(({ arguments: [sql] }) => /\bfrom\s+(steps|gen_metadata)\b/i.test(sql));
        assert.equal(tableReads().length, 0);
        updateStep(0, midnight + 1000);
        advanceSignature();
        await reader.conversationCost(conversationId);
        assert.ok(tableReads().some(({ arguments: [sql] }) => /\bfrom\s+steps\b/i.test(sql)));
        const reads = tableReads().length;
        assert.equal((await reader.allRecords())[0].at, midnight + 1000);
        assert.equal(tableReads().length, reads);
      } else if (scenario === "malformed step during append") {
        const previous = await reader.allRecords();
        const at = midnight + 1000;
        const appended = { input: 400, at: midnight + 2000 };
        updateStep(0, at);
        v042WriteStatsDb(cliDir, conversationId, [appended], initial.length);
        database.prepare("UPDATE steps SET metadata = ? WHERE idx = 2").run(Buffer.from([0x80]));
        const errors = context.mock.method(console, "error", () => {});
        advanceSignature();
        assert.deepEqual(await reader.allRecords(), previous);
        assert.match(errors.mock.calls[0].arguments[1].message, /Invalid step metadata at idx 2/);
        errors.mock.restore();
        updateStep(2, initial[2].at);
        await compare([{ input: 100, at }, ...initial.slice(1), appended]);
      } else if (scenario === "decode failure") {
        const previous = await reader.allRecords();
        const previousDaily = await daily(reader, v042Beta);
        const at = midnight + 1000;
        updateStep(1, at);
        const protobuf = require("../server/antigravity/protobuf.ts");
        const decode = protobuf.decode;
        const last = statsStep(initial[2].at, "resp-2");
        const failure = new Error("injected step decode failure");
        const decoder = context.mock.method(protobuf, "decode", (bytes) => {
          if (last.equals(bytes)) throw failure;
          return decode(bytes);
        });
        const errors = context.mock.method(console, "error", () => {});
        advanceSignature();
        const fallback = await reader.allRecords();
        assert.ok(errors.mock.calls.some((call) => call.arguments.includes(failure)));
        assert.deepEqual(fallback, previous);
        const fallbackDaily = await daily(reader, v042Beta);
        assert.deepEqual(fallbackDaily.days, previousDaily.days);
        assert.deepEqual(fallbackDaily.summary, previousDaily.summary);
        decoder.mock.restore();
        errors.mock.restore();
        clock += 6000;
        await compare([initial[0], { input: 200, at }, initial[2]], false);
      } else if (scenario === "step timestamp") {
        const at = midnight + 1000;
        updateStep(2, at);
        await compare([...initial.slice(0, 2), { input: 300, at }]);
      } else {
        const at = midnight + 1000;
        updateStep(0, at);
        const expected = [{ input: 100, at }, ...initial.slice(1)];
        if (scenario === "append with history edit") {
          const appended = { input: 400, at: midnight + 2000 };
          v042WriteStatsDb(cliDir, conversationId, [appended], initial.length);
          expected.push(appended);
        }
        await compare(expected);
      }
    } finally {
      database.close();
    }
  });
}

function weeklyStatsFixture(context, boundary, calls) {
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const { createPricingResolver } = require("../shared/pricing.ts");
  const root = makeTempDir(context, "paseo-ag-weekly-price-");
  const cliDir = path.join(root, "cli");
  const now = boundary + v042Hour;
  const start = boundary - v042Hour;
  const history = new AccountHistory(path.join(root, "history.json"), []);
  history.record("default", v042Alpha, start, v042Snapshot([v042QuotaGroup("Gemini", start)], now - 1000));
  const conversationId = "44444444-4444-4444-8444-444444444444";
  v042WriteStatsDb(cliDir, conversationId, calls);
  const reader = new UsageStatsReader({
    cliDir, accountHistory: history, attributionPath: path.join(root, "attribution.json"), now: () => now,
  });
  context.after(() => reader.dispose());
  const pricer = createPricingResolver({ displayCurrency: "USD" });
  const engine = new UsageStatsEngine({ dshHome: root, antigravityStats: reader, now: () => now, pricer });
  context.after(() => engine.dispose());
  return { reader, engine, pricer, conversationId };
}

test("stats: weekly quota samples and unified totals apply scheduled prices at each call start", async (context) => {
  const scheduled = ANTIGRAVITY_DEFAULT_PRICING.find((entry) => entry.scheduled?.length);
  const change = scheduled.scheduled[0];
  const boundary = Date.parse(change.effectiveFrom);
  const timestamps = [boundary - 1000, boundary, boundary + 1000];
  const { reader, engine } = weeklyStatsFixture(context, boundary, timestamps.map((at) => ({
    at, input: 1_000_000, output: 0, modelId: scheduled.key, modelLabel: scheduled.label,
  })));
  const seen = [];
  await reader.weeklyEstimates(v042Alpha, (...args) => {
    seen.push(args);
    return null;
  });
  assert.deepEqual(seen, timestamps.map((at) => [scheduled.key, 1_000_000, 0, 0, at]));
  const result = await engine.stats({ range: "weekly", source: "antigravity", account: v042Alpha });
  const expected = scheduled.rates.input + 2 * change.rates.input;
  assert.equal(result.totals.cost, expected);
  const [estimate] = result.weeklyEstimates;
  assert.equal(estimate.sampledRequests, timestamps.length);
  assert.equal(estimate.sampledCostUsd, result.totals.cost);
  assert.equal(estimate.origins.cli.costUsd, result.totals.cost);
  assert.equal(estimate.estimatedLimitUsd, expected / 0.5);
});

test("stats: P2-23 raw variants, effort and worker aliases reconcile across every reader and unified billing", async (context) => {
  const base = ANTIGRAVITY_DEFAULT_PRICING.find((entry) => entry.key === "gemini-4-neon");
  const scheduled = ANTIGRAVITY_DEFAULT_PRICING.find((entry) => entry.scheduled?.length);
  const worker = "gemini-flash-worker-agy";
  const workerFamily = ANTIGRAVITY_DEFAULT_PRICING.find((entry) => entry.key === resolveAgPricingKey(worker));
  const change = scheduled.scheduled[0];
  const boundary = Date.parse(change.effectiveFrom);
  const calls = [
    [`${base.key} (Unlisted)`, base.label],
    [`${scheduled.key} (Special Edition)`, scheduled.label],
    [`${scheduled.key}-xhigh`, scheduled.label],
    [`${scheduled.label} (High)`, scheduled.label],
    [worker, workerFamily.label],
    [base.key, base.label],
  ].map(([modelId, modelLabel], index) => ({ modelId, modelLabel, at: boundary + (index - 3) * 1000, input: 1_000_000, output: 0 }));
  const { reader, engine, pricer, conversationId } = weeklyStatsFixture(context, boundary, calls);
  const filter = { source: "antigravity", account: v042Alpha };
  const unified = await engine.stats({ ...filter, range: "weekly" });
  const expected = scheduled.rates.input + change.rates.input + workerFamily.rates.input + base.rates.input;
  assert.equal(unified.totals.requests, calls.length);
  assert.equal(unified.totals.pricedRequests, 4);
  assert.equal(unified.totals.cost, expected);
  assert.equal((await engine.daily(filter)).summary.totalCost, expected);
  const [pool] = unified.weeklyEstimates;
  assert.equal(pool.origins.cli.costUsd, unified.totals.cost);
  assert.equal(pool.sampledRequests, unified.totals.pricedRequests);
  assert.equal(pool.sampledCostUsd, unified.totals.cost);
  assert.equal(pool.blockedByUnpriced, true);
  const price = context.mock.fn((model, input, cached, output, at) => pricer.priceCall({
    model, provider: "antigravity", tokens: { input, cached, output, cacheWrite: 0 }, at,
  }));
  const checkCalls = () => {
    assert.deepEqual(price.mock.calls.map((call) => call.arguments),
      calls.map(({ modelId, input, output, at }) => [modelId, input, 0, output, at]));
    price.mock.resetCalls();
  };
  assert.deepEqual(await reader.weeklyEstimates(v042Alpha, price), unified.weeklyEstimates);
  checkCalls();
  assert.deepEqual(await reader.conversationCost(conversationId, price), {
    cost: expected, pricedRequests: 4, unpricedRequests: 2,
  });
  checkCalls();
  assert.equal((await reader.querySummary({ range: "7d" }, price)).totals.cost, expected);
  checkCalls();
  const daily = await reader.queryDaily({}, price);
  assert.equal(daily.days.reduce((sum, day) => sum + day.cost, 0), expected);
  checkCalls();
});

test("[v0.4.2] stats: allRecords attributes emails from the timeline, explicit spans and fallbacks", async (t) => {
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const root = makeTempDir(t, "paseo-ag-stats-email-");
  const cliDir = path.join(root, "cli");
  const history = new AccountHistory(path.join(root, "account-timeline.json"), []);
  const base = 1_800_000_000_000;
  const switchAt = base + 2 * v042Hour;
  history.record("default", v042Alpha, base);
  history.record("default", v042Beta, switchAt);

  const reader = new UsageStatsReader({
    cliDir,
    attributionPath: path.join(root, "conversation-accounts.json"),
    accountHistory: history,
    now: () => base + 6 * v042Hour,
  });
  try {
    const convLegacy = "11111111-1111-4111-8111-111111111111";
    const convSpans = "22222222-2222-4222-8222-222222222222";
    const convBackfill = "33333333-3333-4333-8333-333333333333";
    const convProfile = "44444444-4444-4444-8444-444444444444";
    const convOrphan = "55555555-5555-4555-8555-555555555555";
    v042WriteStatsDb(cliDir, convLegacy, [
      { at: base + 60_000, responseId: "legacy-a" },
      { at: switchAt + 60_000, responseId: "legacy-b" },
    ]);
    v042WriteStatsDb(cliDir, convSpans, [
      { at: switchAt + 120_000, responseId: "span-a" },
      { at: switchAt + 2 * v042Hour + 60_000, responseId: "span-b" },
    ]);
    v042WriteStatsDb(cliDir, convBackfill, [{ at: base + 30 * 60_000, responseId: "backfill" }]);
    v042WriteStatsDb(cliDir, convProfile, [{ at: base + 4 * v042Hour, responseId: "profile" }]);
    v042WriteStatsDb(cliDir, convOrphan, [{ at: base - v042Hour, responseId: "orphan" }]);

    // 显式 email（第 5 参）钉住区间；后一个 email 从切换点起另起 span。
    reader.recordConversationAccount(convSpans, "default", switchAt + 100_000, "System", v042Alpha.toUpperCase());
    reader.recordConversationAccount(convSpans, "default", switchAt + 2 * v042Hour, "System", v042Beta);
    // 不传 email：取该时刻 slot 上已观测到的身份。
    reader.recordConversationAccount(convBackfill, "default", base + 30 * 60_000);
    // profile slot 没有邮箱历史时保留 profileId。
    reader.recordConversationAccount(convProfile, v042Profile, base + 4 * v042Hour, "Work");

    const records = await reader.allRecords();
    const byId = new Map(records.map((record) => [record.responseId, record]));
    assert.equal(records.length, 7);
    assert.equal(byId.get("legacy-a").accountId, v042Alpha, "the timeline email at call time");
    assert.equal(byId.get("legacy-b").accountId, v042Beta, "the switch splits calls by email");
    assert.equal(byId.get("span-a").accountId, v042Alpha, "the explicit span email");
    assert.equal(byId.get("span-b").accountId, v042Beta, "a later span email");
    assert.equal(byId.get("backfill").accountId, v042Alpha, "observed identity fills a span without explicit email");
    assert.equal(byId.get("profile").accountId, v042Profile, "an email-less profile slot keeps the profile id");
    assert.equal(byId.get("orphan").accountId, null, "no attribution at all stays null");
    assert.equal(reader.accountLabels()[v042Alpha], v042Alpha, "an email is its own display label");
  } finally {
    reader.dispose();
  }
});

test("[v0.4.2] stats: weeklyWindow and activeAccountEmail follow injected identity and quota snapshots", async (t) => {
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const root = makeTempDir(t, "paseo-ag-stats-week-");
  const now = 1_800_000_000_000;
  const history = new AccountHistory(path.join(root, "account-timeline.json"), []);
  history.record(
    "default",
    v042Alpha,
    now - 8 * v042Hour,
    v042Snapshot([v042QuotaGroup("Gemini", now - 5 * v042Hour)], now - v042Hour),
  );
  const reader = new UsageStatsReader({
    cliDir: path.join(root, "cli"),
    attributionPath: path.join(root, "attribution.json"),
    accountHistory: history,
    now: () => now,
    getActiveEmail: (at) => (at === now ? v042Alpha : null),
  });
  try {
    const period = await reader.weeklyWindow();
    assert.equal(period.accountId, v042Alpha);
    assert.equal(period.status, "active");
    assert.equal(period.windowStart, now - 5 * v042Hour);
    assert.equal(period.resetAt, now - 5 * v042Hour + v042Week);
    assert.equal(period.windowEnd, now);
    const byEmail = await reader.weeklyWindow(v042Alpha);
    assert.equal(byEmail.accountId, v042Alpha, "an email identity is echoed back into the window");
    assert.equal(byEmail.status, "active");
    const unknown = await reader.weeklyWindow(v042Gamma);
    assert.equal(unknown.accountId, v042Gamma);
    assert.equal(unknown.status, "unavailable");
    assert.equal(unknown.resetAt, null);
    assert.equal(unknown.windowStart, now - v042Week);
    assert.equal(reader.activeAccountEmail(), v042Alpha, "the live lookup wins");
  } finally {
    reader.dispose();
  }

  history.record("default", v042Gamma, now - v042Hour);
  const timelineOnly = new UsageStatsReader({
    cliDir: path.join(root, "cli-empty"),
    attributionPath: path.join(root, "empty.json"),
    accountHistory: history,
    now: () => now,
  });
  try {
    assert.equal(timelineOnly.activeAccountEmail(), v042Gamma, "the timeline email is the fallback");
    assert.equal(timelineOnly.activeAccountEmail(now - 9 * v042Hour), null, "two known emails disable the sole backfill");
  } finally {
    timelineOnly.dispose();
  }

  // 系统账号已登出时，注入的 quota 身份接管周窗口。
  const profileHistory = new AccountHistory(path.join(root, "profile-timeline.json"), []);
  profileHistory.record(
    v042Profile,
    v042Beta,
    now - 10 * v042Hour,
    v042Snapshot([v042QuotaGroup("Gemini", now - 2 * v042Hour)], now - 2 * v042Hour),
  );
  const signedOut = new UsageStatsReader({
    cliDir: path.join(root, "cli-profile"),
    attributionPath: path.join(root, "profile.json"),
    accountHistory: profileHistory,
    now: () => now,
    getAccountQuota: () => ({ activeEmail: null, quotaEmail: v042Beta }),
  });
  try {
    const viaSystem = await signedOut.weeklyWindow("default");
    assert.equal(viaSystem.accountId, v042Beta);
    assert.equal(viaSystem.status, "active");
    assert.equal(viaSystem.windowStart, now - 2 * v042Hour);
    assert.equal(viaSystem.resetAt, now - 2 * v042Hour + v042Week);
    const viaAll = await signedOut.weeklyWindow();
    assert.equal(viaAll.accountId, v042Beta, "All uses the injected quota identity when the system is signed out");
  } finally {
    signedOut.dispose();
  }
});

test("[v0.4.2] accounts: syncUsageIdentity records login switches and probes bind snapshots to the probe email", async (t) => {
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const { ActiveEmailReader } = require("../server/antigravity/activeEmail.ts");
  const { AccountService } = require("../server/antigravity/accounts.ts");
  const root = makeTempDir(t, "paseo-ag-identity-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = path.join(root, "paseo-home");
  const history = new AccountHistory(path.join(root, "timeline.json"), []);
  let current = v042Alpha;
  const service = new AccountService(history, new ActiveEmailReader(async () => current));
  try {
    await service.init();
    const fakeAgy = makeExecutable(path.join(root, "fake-agy.js"), v042FakeAgyCode());
    const sampleFile = path.join(root, "sample.json");
    service.agy = async () => fakeAgy;

    const firstAt = Date.now();
    await service.syncUsageIdentity(firstAt);
    assert.equal(history.emailAt(firstAt), v042Alpha);

    // 第一次探测：agy 日志行报告 alpha，快照按 alpha 绑定。
    const firstReset = new Date(firstAt + v042Hour).toISOString();
    writeJson(sampleFile, { email: v042Alpha, reset: firstReset });
    await service.refreshOne("default", { skipPlan: true });
    assert.equal(history.quotaFor(v042Alpha)?.quota[0]?.buckets[0]?.resetTime, firstReset);
    assert.equal(service.store.readonlyData().systemEmail, v042Alpha);

    // 真实登录切换：3 秒观察窗口外的下一次采样看到 beta。
    current = v042Beta;
    const switchAt = firstAt + 4_000;
    await service.syncUsageIdentity(switchAt);
    assert.equal(history.emailAt(firstAt), v042Alpha);
    assert.equal(history.emailAt(switchAt), v042Beta);
    assert.equal(history.emailAt(firstAt - 1), null, "two known emails disable the single-account backfill");
    assert.equal(history.quotaFor(v042Beta), null);

    // 第二次探测：日志增量与实时身份都是 beta，快照绑定 beta，且不改动 alpha 的旧快照。
    const secondReset = new Date(firstAt + 2 * v042Hour).toISOString();
    writeJson(sampleFile, { email: v042Beta, reset: secondReset });
    await service.refreshOne("default", { skipPlan: true });
    assert.equal(service.store.readonlyData().systemEmail, v042Beta);
    assert.equal(history.quotaFor(v042Alpha)?.quota[0]?.buckets[0]?.resetTime, firstReset);
    assert.equal(history.quotaFor(v042Beta)?.quota[0]?.buckets[0]?.resetTime, secondReset);
  } finally {
    await service.dispose().catch(() => undefined);
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  }
});

test("[v0.4.2] stats: beforeRead syncs identity before reads, runs once per read and swallows failures (P2-2)", async (t) => {
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
  const root = makeTempDir(t, "paseo-ag-stats-before-read-");
  const cliDir = path.join(root, "cli");
  const attributionPath = path.join(root, "conversation-accounts.json");
  const history = new AccountHistory(path.join(root, "account-timeline.json"), []);
  let calls = 0;
  const reader = new UsageStatsReader({
    cliDir,
    attributionPath,
    accountHistory: history,
    getActiveEmail: (at) => history.emailAt(at),
    beforeRead: async () => {
      calls += 1;
      // 身份是异步落库的：读取方必须等它完成，而不是拿旧值。
      await new Promise((resolve) => setTimeout(resolve, 5));
      history.record("default", "sync@example.test", Date.now());
    },
  });
  const failing = new UsageStatsReader({
    cliDir,
    attributionPath,
    accountHistory: history,
    beforeRead: async () => {
      throw new Error("identity sync unavailable");
    },
  });
  const legacy = new UsageStatsReader({ cliDir, attributionPath });
  try {
    assert.equal(await reader.activeAccountEmail(), "sync@example.test", "activeAccountEmail must await the injected identity sync");
    assert.equal(calls, 1, "activeAccountEmail triggers exactly one sync");
    assert.deepEqual(await reader.allRecords(), []);
    assert.equal(calls, 2, "allRecords syncs identity before reading");
    const window = await reader.weeklyWindow();
    assert.equal(window.accountId, "sync@example.test");
    assert.equal(calls, 3, "weeklyWindow syncs identity before reading");

    assert.deepEqual(await failing.allRecords(), [], "a failing beforeRead must not fail the read");
    assert.equal(await failing.activeAccountEmail(), "sync@example.test", "the failure is swallowed for identity reads too");

    const legacyValue = legacy.activeAccountEmail();
    assert.equal(legacyValue, null, "without beforeRead the old reader has no identity to report");
    assert.equal(legacyValue instanceof Promise, false, "without beforeRead activeAccountEmail stays synchronous");
    assert.equal(typeof legacyValue?.then, "undefined", "the legacy return value is not thenable");
  } finally {
    reader.dispose();
    failing.dispose();
    legacy.dispose();
  }
});

test("stats: error-only conversations stay excluded from billing totals while telemetrySnapshot exposes them with shared cache", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const root = makeTempDir(t, "paseo-ag-stats-error-only-");
  const cliDir = path.join(root, "cli");
  const convOk = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const convFail = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
  const now = 1_760_000_000_000;

  v042WriteStatsDb(cliDir, convOk, [
    { at: now - 30_000, input: 1000, output: 200, modelId: "fixture-model", modelLabel: "Fixture Model" },
  ]);

  // Write an error-only DB with missing usage field (only request.model/label + root.errorText).
  const convDir = path.join(cliDir, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const failDb = new DatabaseSync(path.join(convDir, `${convFail}.db`));
  try {
    failDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
    failDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);");
    const req = Buffer.concat([v042PbField(19, "fixture-model"), v042PbField(21, "Fixture Model")]);
    const row = Buffer.concat([v042PbField(1, req), v042PbField(5, "upstream error")]);
    failDb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, row);
  } finally {
    failDb.close();
  }

  const reader = new UsageStatsReader({
    cliDir,
    attributionPath: path.join(root, "attr.json"),
    now: () => now,
  });
  try {
    const records = await reader.allRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].conversationId, convOk);

    const summary = await reader.querySummary({ range: "24h" });
    assert.equal(summary.totals.requests, 1);

    const failCost = await reader.conversationCost(convFail, () => ({ cost: 1, priced: true }));
    assert.deepEqual(failCost, { cost: null, pricedRequests: 0, unpricedRequests: 0 });

    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    const snap = await reader.telemetrySnapshot();
    const failEntry = snap.conversations.find((c) => c.conversationId === convFail);
    assert.ok(failEntry, "telemetrySnapshot must include error-only conversations");
    assert.equal(failEntry.snapshot.generations.length, 1);
    assert.equal(failEntry.snapshot.generations[0].error, true);
    assert.equal(failEntry.snapshot.generations[0].hasUsage, false);
    assert.equal(failEntry.snapshot.generations[0].hasFirstToken, false);
    assert.equal(
      prepare.mock.calls.filter(({ arguments: [sql] }) => /\bFROM\s+(gen_metadata|steps)\b/i.test(sql)).length,
      0,
      "telemetrySnapshot must reuse the already-scanned snapshot without extra SQLite reads",
    );
  } finally {
    reader.dispose();
  }
});

test("stats: zero-usage failure across a pricing boundary between two successes must not shift a subsequent untimed call's billing date or price", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { ConversationDbCache } = require("../server/antigravity/conversationDb.ts");
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const { TelemetryReader } = require("../server/antigravity/telemetry.ts");
  const root = makeTempDir(t, "paseo-ag-stats-fallback-");
  const convId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";
  // Pick a midnight boundary so crossing it changes both the local calendar day and the tier price.
  const boundary = new Date(2026, 4, 10, 0, 0, 0, 0).getTime();
  const beforeBoundary = boundary - 1000;
  const afterBoundary = boundary + 1000;
  const now = boundary + v042Hour;

  const pricer = (_modelId, input, _cached, _output, at) => ({
    cost: (input / 1_000_000) * (at < boundary ? 10 : 50),
    priced: true,
  });

  function writeFixture(cliDir, includeMiddleFailure, includeCheckpoint = false) {
    const convDir = path.join(cliDir, "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(path.join(convDir, `${convId}.db`));
    try {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);");
      const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      const insertStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");

      const encodeUsageGen = (respId, input) => {
        const usage = Buffer.concat([v042PbField(2, input), v042PbField(7, respId)]);
        const req = Buffer.concat([
          v042PbField(4, usage),
          v042PbField(19, "fixture-model"),
          v042PbField(21, "Fixture Model"),
        ]);
        return v042PbField(1, req);
      };
      const encodeZeroUsageError = (respId) => {
        const usage = v042PbField(7, respId);
        const req = Buffer.concat([
          v042PbField(4, usage),
          v042PbField(19, "fixture-model"),
          v042PbField(21, "Fixture Model"),
        ]);
        return Buffer.concat([v042PbField(1, req), v042PbField(5, "rate limit")]);
      };

      let idx = 0;
      // 1) First success before the boundary (has step timestamp).
      insertGen.run(idx, encodeUsageGen("ok-before", 1_000_000));
      insertStep.run(idx, 1, 3, statsStep(beforeBoundary, "ok-before"), null);
      idx += 1;

      // Optional pre-boundary compaction checkpoint to exercise the checkpoint health path too.
      if (includeCheckpoint) {
        const ckptMeta = Buffer.concat([
          v042PbField(1, v042PbField(1, Math.floor((beforeBoundary + 500) / 1000))),
          v042PbField(9, Buffer.concat([v042PbField(2, 500), v042PbField(3, 25)])),
        ]);
        insertStep.run(idx, 23, 5, ckptMeta, null);
        idx += 1;
      }

      // 2) Optional zero-usage failure after the boundary (has step timestamp across date & price boundary).
      if (includeMiddleFailure) {
        insertGen.run(idx, encodeZeroUsageError("fail-after"));
        insertStep.run(idx, 1, 3, statsStep(afterBoundary, "fail-after"), null);
        idx += 1;
      }

      // 3) Second success with NO matching step timestamp — must inherit first success's `beforeBoundary`.
      insertGen.run(idx, encodeUsageGen("ok-untimed", 1_000_000));
    } finally {
      db.close();
    }
  }

  const cliWithout = path.join(root, "without-fail");
  const cliWith = path.join(root, "with-fail");
  const cliWithCkpt = path.join(root, "with-fail-ckpt");
  writeFixture(cliWithout, false, false);
  writeFixture(cliWith, true, false);
  writeFixture(cliWithCkpt, true, true);

  const cacheWith = new ConversationDbCache();
  const cacheWithCkpt = new ConversationDbCache();
  const baseline = new UsageStatsReader({
    cliDir: cliWithout,
    attributionPath: path.join(root, "attr-without.json"),
    now: () => now,
  });
  const withFail = new UsageStatsReader({
    cliDir: cliWith,
    attributionPath: path.join(root, "attr-with.json"),
    now: () => now,
    dbCache: cacheWith,
  });
  const withFailCkpt = new UsageStatsReader({
    cliDir: cliWithCkpt,
    attributionPath: path.join(root, "attr-with-ckpt.json"),
    now: () => now,
    dbCache: cacheWithCkpt,
  });
  const telemetryWith = new TelemetryReader({ cliDir: cliWith, now: () => now, dbCache: cacheWith });
  const telemetryWithCkpt = new TelemetryReader({ cliDir: cliWithCkpt, now: () => now, dbCache: cacheWithCkpt });
  try {
    const baseRecords = await baseline.allRecords();
    const failRecords = await withFail.allRecords();
    assert.equal(failRecords.length, 2);
    assert.deepEqual(
      failRecords.map((r) => [r.responseId, r.at]),
      [
        ["ok-before", beforeBoundary],
        ["ok-untimed", beforeBoundary],
      ],
      "zero-usage failure must not update billing fallback `last` timestamp",
    );
    assert.deepEqual(failRecords, baseRecords);

    const baseCost = await baseline.conversationCost(convId, pricer);
    const failCost = await withFail.conversationCost(convId, pricer);
    assert.deepEqual(failCost, { cost: 20, pricedRequests: 2, unpricedRequests: 0 });
    assert.deepEqual(failCost, baseCost);

    const baseSummary = await baseline.querySummary({ range: "7d" }, pricer);
    const failSummary = await withFail.querySummary({ range: "7d" }, pricer);
    assert.equal(failSummary.totals.cost, 20);
    assert.deepEqual(failSummary.totals, baseSummary.totals);

    const baseDaily = await baseline.queryDaily({}, pricer);
    const failDaily = await withFail.queryDaily({}, pricer);
    assert.equal(failDaily.days.length, 1, "both successes must stay on the pre-boundary local day");
    assert.equal(failDaily.days[0].cost, 20);
    assert.deepEqual(failDaily.days, baseDaily.days);

    // Health `today` window must include only the post-midnight zero-usage failure B (not untimed C),
    // and both the fast non-checkpoint path and the checkpoint path must agree identically.
    const todayFast = (await telemetryWith.queryModelHealth(withFail, { range: "today" })).models;
    const todayCkpt = (await telemetryWithCkpt.queryModelHealth(withFailCkpt, { range: "today" })).models;
    assert.equal(todayFast.length, 1);
    assert.equal(todayFast[0].requests, 1);
    assert.equal(todayFast[0].errors, 1);
    assert.equal(todayFast[0].input, 0);
    assert.deepEqual(todayCkpt, todayFast, "today health must match across non-checkpoint and checkpoint paths");

    // Conversation detail must keep A and C at `beforeBoundary` and preserve B's own `afterBoundary`.
    const detailFast = await telemetryWith.queryConversationDetail(withFail, convId, pricer);
    assert.deepEqual(
      detailFast.requests.map((r) => [r.error, r.input, r.timestamp]),
      [
        [false, 1_000_000, beforeBoundary],
        [false, 1_000_000, beforeBoundary],
        [true, 0, afterBoundary],
      ],
    );
    const detailCkpt = await telemetryWithCkpt.queryConversationDetail(withFailCkpt, convId, pricer);
    assert.deepEqual(
      detailCkpt.requests.filter((r) => r.kind === "call").map((r) => [r.error, r.input, r.timestamp]),
      [
        [false, 1_000_000, beforeBoundary],
        [false, 1_000_000, beforeBoundary],
        [true, 0, afterBoundary],
      ],
    );
  } finally {
    baseline.dispose();
    withFail.dispose();
    withFailCkpt.dispose();
  }
});

test("stats: cold read tolerates an isolated corrupt data or step metadata row without promoting partial snapshot as trusted cache", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { ConversationDbCache } = require("../server/antigravity/conversationDb.ts");
  const { UsageStatsReader } = require("../server/antigravity/stats.ts");
  const root = makeTempDir(t, "paseo-ag-cold-corrupt-");
  const cliDir = path.join(root, "cli");
  let clock = new Date(2026, 4, 12, 12, 0, 0, 0).getTime();
  t.mock.method(Date, "now", () => clock);

  const convBadGen = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
  const convBadStep = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
  v042WriteStatsDb(cliDir, convBadGen, [
    { at: clock - 30_000, input: 100, output: 10, modelId: "fixture-model", modelLabel: "Fixture Model" },
    { at: clock - 20_000, input: 200, output: 20, modelId: "fixture-model", modelLabel: "Fixture Model" },
  ]);
  v042WriteStatsDb(cliDir, convBadStep, [
    { at: clock - 30_000, input: 300, output: 30, modelId: "fixture-model", modelLabel: "Fixture Model" },
    { at: clock - 20_000, input: 400, output: 40, modelId: "fixture-model", modelLabel: "Fixture Model" },
  ]);

  const badGenFile = path.join(cliDir, "conversations", `${convBadGen}.db`);
  const badStepFile = path.join(cliDir, "conversations", `${convBadStep}.db`);
  // Inject 1 non-BLOB row in gen_metadata and 1 malformed protobuf metadata row in steps before cold read.
  const db1 = new DatabaseSync(badGenFile);
  db1.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(2, "not-a-blob");
  db1.close();
  const db2 = new DatabaseSync(badStepFile);
  db2.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(2, Buffer.from([0x80]));
  db2.close();

  const errors = t.mock.method(console, "error", () => {});
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  const tableReadCount = () =>
    prepare.mock.calls.filter(({ arguments: [sql] }) => /\bFROM\s+(gen_metadata|steps)\b/i.test(sql)).length;

  const dbCache = new ConversationDbCache();
  const reader = new UsageStatsReader({
    cliDir,
    attributionPath: path.join(root, "attr.json"),
    now: () => clock,
    dbCache,
  });
  try {
    // 1) Cold read preserves valid rows from both DBs and emits one diagnostic per corrupt file.
    const coldRecords = await reader.allRecords();
    assert.deepEqual(
      coldRecords.map((r) => [r.conversationId, r.input]).sort((a, b) => a[1] - b[1]),
      [
        [convBadGen, 100],
        [convBadGen, 200],
        [convBadStep, 300],
        [convBadStep, 400],
      ],
    );
    const snap = await reader.telemetrySnapshot();
    assert.equal(snap.conversations.find((c) => c.conversationId === convBadGen)?.snapshot.partial, true);
    assert.equal(snap.conversations.find((c) => c.conversationId === convBadStep)?.snapshot.partial, true);
    assert.equal(errors.mock.calls.length, 2);
    assert.ok(errors.mock.calls.some((c) => /Invalid generation data/.test(String(c.arguments[1]))));
    assert.ok(errors.mock.calls.some((c) => /Invalid step metadata at idx 2/.test(String(c.arguments[1]))));
    const readsAfterCold = tableReadCount();

    // 2) Repeated reads on unchanged signatures reuse degraded cache: 0 extra SQLite reads, 0 duplicate diagnostics.
    clock += 6_000;
    assert.equal((await reader.allRecords()).length, 4);
    await reader.conversationCost(convBadGen);
    await reader.telemetrySnapshot();
    assert.equal(tableReadCount(), readsAfterCold, "unchanged corrupt DBs must not be re-decoded repeatedly");
    assert.equal(errors.mock.calls.length, 2, "unchanged corrupt DBs must be diagnosed only once");

    // 2b) Degraded `partial` entries must NEVER act as rollback fallbacks if the file becomes unreadable.
    const savedBadGenBytes = fs.readFileSync(badGenFile);
    fs.writeFileSync(badGenFile, Buffer.from("not-an-sqlite-db-header-and-longer-than-zero"));
    clock += 6_000;
    fs.utimesSync(badGenFile, clock / 1000, clock / 1000);
    assert.deepEqual(
      (await reader.allRecords()).map((r) => [r.conversationId, r.input]).sort((a, b) => a[1] - b[1]),
      [
        [convBadStep, 300],
        [convBadStep, 400],
      ],
      "partial degraded entry must be evicted rather than reused as a rollback fallback",
    );
    // Restore convBadGen bytes so step 3 can repair both DBs cleanly.
    fs.writeFileSync(badGenFile, savedBadGenBytes);

    // 3) Repairing both DBs invalidates degraded cache and promotes them into trusted complete cache.
    const fix1 = new DatabaseSync(badGenFile);
    fix1.exec("DELETE FROM gen_metadata WHERE idx = 2;");
    fix1.close();
    const fix2 = new DatabaseSync(badStepFile);
    fix2.exec("DELETE FROM steps WHERE idx = 2;");
    fix2.close();
    clock += 6_000;
    fs.utimesSync(badGenFile, clock / 1000, clock / 1000);
    fs.utimesSync(badStepFile, clock / 1000, clock / 1000);

    const repairedSnap = await reader.telemetrySnapshot();
    const trustedStepBeforeCorrupt = repairedSnap.conversations.find((c) => c.conversationId === convBadStep)?.snapshot;
    assert.ok(trustedStepBeforeCorrupt);
    const trustedStepSig = trustedStepBeforeCorrupt.signature;
    assert.equal(repairedSnap.conversations.find((c) => c.conversationId === convBadGen)?.snapshot.partial, undefined);
    assert.equal(trustedStepBeforeCorrupt.partial, undefined);
    assert.equal((await reader.allRecords()).length, 4);

    // 4) Once promoted to trusted complete cache, a subsequent corrupt append must roll back to the trusted snapshot,
    // keep its original `signature` intact, deduplicate repeat polls & console.error on unchanged corrupt signature,
    // and self-heal once the file/WAL changes cleanly.
    const errorsBeforeCorruptAppend = errors.mock.calls.length;
    const corruptAgain = new DatabaseSync(badStepFile);
    corruptAgain.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(2, Buffer.from([0x80]));
    corruptAgain.close();
    clock += 6_000;
    fs.utimesSync(badStepFile, clock / 1000, clock / 1000);
    const rolledBack = await reader.allRecords();
    assert.equal(rolledBack.length, 4);
    const afterCorruptAppendSnap = (await reader.telemetrySnapshot()).conversations.find(
      (c) => c.conversationId === convBadStep,
    )?.snapshot;
    assert.equal(
      afterCorruptAppendSnap?.partial,
      undefined,
      "subsequent corrupt append after a trusted snapshot must preserve the trusted baseline",
    );
    assert.equal(
      afterCorruptAppendSnap?.signature,
      trustedStepSig,
      "trusted snapshot must retain its original signature on corrupt append rollback",
    );
    assert.equal(errors.mock.calls.length, errorsBeforeCorruptAppend + 1, "corrupt append diagnoses once");
    const readsAfterCorruptAppend = tableReadCount();

    // Repeat poll with unchanged corrupt signature: 0 new SQLite reads and 0 duplicate console.error.
    clock += 6_000;
    assert.equal((await reader.allRecords()).length, 4);
    await reader.conversationCost(convBadStep);
    assert.equal(tableReadCount(), readsAfterCorruptAppend, "unchanged corrupt append must not re-read SQLite on every poll");
    assert.equal(errors.mock.calls.length, errorsBeforeCorruptAppend + 1, "unchanged corrupt append must not spam console.error");

    // Self-heal when the corrupt row is repaired and signature advances (including via WAL).
    const healWal = new DatabaseSync(badStepFile);
    try {
      healWal.exec("PRAGMA journal_mode = WAL;");
      healWal.prepare("UPDATE steps SET metadata = ? WHERE idx = 2").run(statsStep(clock - 5_000, "resp-2"));
      healWal
        .prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
        .run(
          2,
          v042PbField(
            1,
            Buffer.concat([
              v042PbField(4, Buffer.concat([v042PbField(2, 500), v042PbField(7, "resp-2")])),
              v042PbField(19, "fixture-model"),
              v042PbField(21, "Fixture Model"),
            ]),
          ),
        );
      clock += 6_000;
      const healedRecords = await reader.allRecords();
      assert.equal(
        healedRecords.filter((r) => r.conversationId === convBadStep).length,
        3,
        "WAL repair after a deduplicated corrupt append must re-read and self-heal",
      );
      const healedSnap = (await reader.telemetrySnapshot()).conversations.find(
        (c) => c.conversationId === convBadStep,
      )?.snapshot;
      assert.notEqual(healedSnap?.signature, trustedStepSig, "self-healed snapshot advances to the new verified signature");
      assert.equal(healedSnap?.corruptSignature, undefined);
      healWal.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      healWal.close();
    }

    // 5) Replacing a trusted file with a brand-new file (different inode or truncated size) must NEVER reuse the old cache.
    const decoyPath = path.join(cliDir, "conversations", "decoy-hold-inode.tmp");
    fs.renameSync(badGenFile, decoyPath); // keep old inode alive so the new file gets a distinct inode
    fs.writeFileSync(badGenFile, Buffer.from("corrupt-brand-new-replacement-file"));
    clock += 6_000;
    fs.utimesSync(badGenFile, clock / 1000, clock / 1000);
    const afterReplace = await reader.allRecords();
    assert.equal(
      afterReplace.some((r) => r.conversationId === convBadGen),
      false,
      "a replaced file with a new inode must never fall back to the previous file's trusted cache",
    );
    fs.rmSync(decoyPath, { force: true });

    // 6) Single bounded LRU map cap: new ConversationDbCache(1) reading complete A then partial B must evict A.
    const cap1 = new ConversationDbCache(1);
    const c1 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    const c2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
    v042WriteStatsDb(cliDir, c1, [{ at: clock - 10_000, input: 10, output: 1, modelId: "fixture-model", modelLabel: "Fixture Model" }]);
    v042WriteStatsDb(cliDir, c2, [{ at: clock - 10_000, input: 20, output: 2, modelId: "fixture-model", modelLabel: "Fixture Model" }]);
    const c1File = path.join(cliDir, "conversations", `${c1}.db`);
    const c2File = path.join(cliDir, "conversations", `${c2}.db`);
    const c2Db = new DatabaseSync(c2File);
    c2Db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, "partial-row");
    c2Db.close();
    const snapA = await cap1.read(c1File, c1);
    assert.ok(snapA && !snapA.partial);
    const oldSignatureA = snapA.signature;
    assert.equal(cap1.hasSignature(c1File, oldSignatureA), true);
    const snapB = await cap1.read(c2File, c2);
    assert.equal(snapB?.partial, true);
    assert.equal(cap1.hasSignature(c1File, oldSignatureA), false, "ConversationDbCache(1) must evict complete A when partial B is cached");
    assert.equal(cap1.entries.size, 1);

    // 7) Truncated root protobuf (`gen_metadata.data = X'80'`) must be treated as corrupt (not confused with a valid zero-usage row):
    //    - cold read marks `partial: true`, diagnoses once, and keeps sibling valid rows;
    //    - valid zero-usage non-error rows decode cleanly without setting `partial`;
    //    - `UPDATE gen_metadata SET data = X'80' WHERE idx = 0` on a trusted snapshot preserves the trusted snapshot instead of wiping it.
    const cTrunc = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
    const cZeroClean = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4";
    v042WriteStatsDb(cliDir, cTrunc, [
      { at: clock - 10_000, input: 77, output: 7, modelId: "fixture-model", modelLabel: "Fixture Model" },
    ]);
    v042WriteStatsDb(cliDir, cZeroClean, [
      { at: clock - 10_000, input: 88, output: 8, modelId: "fixture-model", modelLabel: "Fixture Model" },
    ]);
    const cTruncFile = path.join(cliDir, "conversations", `${cTrunc}.db`);
    const cZeroCleanFile = path.join(cliDir, "conversations", `${cZeroClean}.db`);
    // Append a valid decodable zero-usage placeholder row to both DBs, and X'80' only to cTrunc.
    const validZeroUsageRow = v042PbField(1, Buffer.concat([v042PbField(19, "fixture-model"), v042PbField(21, "Fixture Model")]));
    const truncDb = new DatabaseSync(cTruncFile);
    truncDb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, validZeroUsageRow);
    truncDb.exec("INSERT INTO gen_metadata (idx, data) VALUES (2, X'80');");
    truncDb.close();
    const zeroCleanDb = new DatabaseSync(cZeroCleanFile);
    zeroCleanDb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, validZeroUsageRow);
    zeroCleanDb.close();

    const truncDiags = [];
    const truncCache = new ConversationDbCache({
      onError: (f, err) => truncDiags.push([path.basename(f), String(err)]),
    });
    const coldTrunc = await truncCache.read(cTruncFile, cTrunc);
    assert.equal(coldTrunc?.partial, true, "cold read with truncated X'80' must set partial=true");
    assert.equal(coldTrunc?.generations.length, 1, "valid sibling row must be preserved alongside X'80'");
    assert.equal(truncDiags.length, 1);
    assert.match(truncDiags[0][1], /Invalid generation data at idx 2/);

    const cleanZeroSnap = await truncCache.read(cZeroCleanFile, cZeroClean);
    assert.equal(cleanZeroSnap?.partial, undefined, "valid zero-usage non-error row must skip cleanly without partial=true");
    assert.equal(cleanZeroSnap?.generations.length, 1);
    assert.equal(truncDiags.length, 1, "clean zero-usage row must not emit a diagnostic");

    // Now corrupt idx=0 in the trusted cZeroClean DB via `UPDATE gen_metadata SET data=X'80' WHERE idx=0`:
    // must keep the trusted 1-generation snapshot (never replace it with an empty result!).
    const trustedZeroSig = cleanZeroSnap.signature;
    const overwriteX80 = new DatabaseSync(cZeroCleanFile);
    overwriteX80.exec("UPDATE gen_metadata SET data = X'80' WHERE idx = 0;");
    overwriteX80.close();
    clock += 6_000;
    fs.utimesSync(cZeroCleanFile, clock / 1000, clock / 1000);

    const preservedAfterX80 = await truncCache.read(cZeroCleanFile, cZeroClean);
    assert.equal(preservedAfterX80?.generations.length, 1, "trusted snapshot must NOT be replaced by empty result on X'80'");
    assert.equal(preservedAfterX80?.generations[0]?.input, 88);
    assert.equal(preservedAfterX80?.signature, trustedZeroSig);
    assert.equal(preservedAfterX80?.partial, undefined);
    assert.equal(truncDiags.length, 2, "X'80' overwrite on trusted snapshot emits exactly one diagnostic");
    // Repeat read on unchanged X'80' signature must deduplicate.
    await truncCache.read(cZeroCleanFile, cZeroClean);
    assert.equal(truncDiags.length, 2);
  } finally {
    reader.dispose();
  }
});

test("v0.6.2 upstream fixes: gemini-4-neon executor, same-email exclusion, and ACP built-in orchestrator pools", async () => {
  const { EXECUTOR_FAMILIES } = require("../server/antigravity/orchestrator.ts");
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const en = require("../client/antigravity/locales/en.ts");
  const zh = require("../client/antigravity/locales/zh-CN.ts");

  assert.equal(EXECUTOR_FAMILIES.includes("gemini-4-neon"), true, "EXECUTOR_FAMILIES must include gemini-4-neon");
  assert.equal(en.default.routing.reason["same-email"], "Same email");
  assert.equal(zh.default.routing.reason["same-email"], "相同邮箱");

  const iso = new Date().toISOString();
  const accounts = [
    accountV040({
      id: "default",
      label: "System",
      kind: "system",
      email: "Shared.User@Example.COM",
      createdAt: null,
      quota: quotaV040({ gemini: 0.0, thirdParty: 0.0 }),
    }),
    accountV040({
      id: "a10000010",
      label: "DuplicateSlot",
      kind: "profile",
      email: "shared.user@example.com",
      createdAt: iso,
      quota: quotaV040({ gemini: 0.95, thirdParty: 0.95 }),
    }),
    accountV040({
      id: "a10000011",
      label: "DistinctUser",
      kind: "profile",
      email: "other@example.com",
      createdAt: iso,
      quota: quotaV040({ gemini: 0.6, thirdParty: 0.0 }),
    }),
  ];
  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: accounts.filter((a) => a.id !== "default").map((a) => ({ id: a.id, unsafeDetail: null, fallbackEnabled: true })),
        order: accounts.map((a) => a.id),
      }),
      get: (id) => (id === "default" ? undefined : accounts.find((a) => a.id === id) ?? null),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    state: async () => ({
      accounts,
      defaultAccountId: "default",
      fallback: { enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 },
      revision: 1,
    }),
    workspaceDefaultFor: () => null,
    knownStatus: () => "signed-in",
    knownQuota: (id) => accounts.find((a) => a.id === id)?.quota ?? null,
    labelOf: (id) => accounts.find((a) => a.id === id)?.label ?? id,
    normalizedEmailOf: (id) => accounts.find((a) => a.id === id)?.email?.trim().toLowerCase() ?? null,
    cachedAccountsSnapshot: () => accounts,
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 }),
  };

  let roleProbes = 0;
  const controller = new FallbackController(mockService, new PendingSwitches(), {
    supportsModel: () => true,
    effectiveModelsForAccount: async () => {
      roleProbes += 1;
      return { planner: "Claude Opus 5.5", executor: "Claude Sonnet 5.5" };
    },
    cachedEffectiveModelsForAccount: () => {
      roleProbes += 1;
      return { planner: "Claude Opus 5.5", executor: "Claude Sonnet 5.5" };
    },
  });

  try {
    // 1) Designated default is exhausted: previewRouting excludes same-email duplicate slot and picks DistinctUser.
    const preview = await controller.previewRouting("gemini-4-neon-high");
    const reasonMap = Object.fromEntries(preview.candidates.map((c) => [c.accountId, c.reason]));
    assert.equal(reasonMap.default, "exhausted");
    assert.equal(reasonMap.a10000010, "same-email");
    assert.equal(reasonMap.a10000011, "eligible");
    assert.equal(preview.chosenId, "a10000011");

    // 2) pickNext from default skips DuplicateSlot (same-email) and selects DistinctUser.
    const next = await controller.pickNext("default", new Set(["default"]), "gemini-4-neon-high", "quota", { skipProbe: true });
    assert.equal(next, "a10000011");

    // 3) Orchestrator routing ignores settings.json Claude roles: DistinctUser (Gemini 60%, Claude 0%) stays eligible.
    assert.equal(controller.isEligible("a10000011", "gemini-pro-orchestrator-neon"), true);
    assert.equal(controller.remainingQuota("a10000011", "gemini-pro-orchestrator-neon"), 0.6);
    assert.equal(roleProbes, 0, "Orchestrator quota pools must not read settings.json roles");
  } finally {
    controller.dispose();
  }
});

// ---- P0-01 / P2-15: Antigravity tool-summary foreground recovery -------------

/** Deterministic clock covering both `setTimeout`/`setInterval` and `Date.now`. */
function installFakeTimerHarness(t) {
  const realNow = Date.now;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const realSetImmediate = global.setImmediate;
  let now = 1_000_000;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  Date.now = () => now;
  global.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextId++;
    timeouts.set(id, { at: now + Math.max(0, ms), fn, args });
    return id;
  };
  global.clearTimeout = (id) => {
    timeouts.delete(id);
  };
  global.setInterval = (fn, ms = 0, ...args) => {
    const id = nextId++;
    intervals.set(id, { at: now + Math.max(1, ms), every: Math.max(1, ms), fn, args });
    return id;
  };
  global.clearInterval = (id) => {
    intervals.delete(id);
  };
  const flush = async () => {
    for (let i = 0; i < 24; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
  };
  const advance = async (ms) => {
    const target = now + ms;
    await flush();
    for (;;) {
      let pick = null;
      for (const [id, timer] of timeouts) {
        if (timer.at <= target && (pick === null || timer.at < pick.at)) pick = { kind: "timeout", id, at: timer.at };
      }
      for (const [id, timer] of intervals) {
        if (timer.at <= target && (pick === null || timer.at < pick.at)) pick = { kind: "interval", id, at: timer.at };
      }
      if (pick === null) break;
      now = pick.at;
      if (pick.kind === "timeout") {
        const entry = timeouts.get(pick.id);
        timeouts.delete(pick.id);
        entry.fn(...entry.args);
      } else {
        const entry = intervals.get(pick.id);
        if (entry === undefined) continue;
        entry.at = now + entry.every;
        entry.fn(...entry.args);
      }
      await flush();
    }
    now = target;
    await flush();
  };
  t.after(() => {
    Date.now = realNow;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  });
  return { advance, flush, intervals, timeouts, now: () => now };
}

/** Minimal isolated React hook harness for `useAntigravityCommandSummary`. */
function loadToolSummariesHookHarness(t) {
  let activeInst = null;
  const stub = {
    useState(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = typeof init === "function" ? init() : init;
      const setState = (next) => {
        inst.states[idx] = typeof next === "function" ? next(inst.states[idx]) : next;
      };
      return [inst.states[idx], setState];
    },
    useRef(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx];
    },
    useEffect(fn, deps) {
      const inst = activeInst;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) inst.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
    },
  };
  function mount(renderFn) {
    const inst = { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], lastResult: undefined };
    const render = () => {
      inst.cursor = 0;
      inst.pendingEffects = [];
      activeInst = inst;
      try {
        inst.lastResult = renderFn();
      } finally {
        activeInst = null;
      }
      for (const eff of inst.pendingEffects) {
        eff.prevCleanup?.();
        const cleanup = eff.fn();
        inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
      return inst.lastResult;
    };
    const unmount = () => {
      for (const eff of inst.effects) eff?.cleanup?.();
      inst.effects = [];
    };
    render();
    return { render, unmount, get result() { return inst.lastResult; } };
  }
  const originalLoad = Module._load;
  const modPath = require.resolve("../client/antigravity/tool-summaries.ts");
  delete require.cache[modPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(modPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[modPath];
  });
  return { mod, mount };
}

function createAppActiveBridgeStub() {
  let active = true;
  const listeners = new Set();
  return {
    bridge: {
      isAppActiveNow: () => active,
      subscribeAgentActive(_agentId, listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setActive(next) {
      if (next === active) return;
      active = next;
      for (const listener of Array.from(listeners)) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

test("tool-summaries foreground resume walks a cache snapshot: single/multi/in-flight/fresh-cache refreshes stay bounded (P0-01)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const { mod, mount } = loadToolSummariesHookHarness(t);
  const { bridge, setActive, listenerCount } = createAppActiveBridgeStub();
  const calls = new Map();
  const deferred = [];
  let holdNextFetch = false;
  // While a foreground-resume window is open the old buggy live-Map walk kept
  // revisiting reordered entries synchronously; trip a loud failure instead of
  // hanging the test runner.
  let resumeGuard = false;
  let resumeCalls = 0;
  const unregister = mod.registerAntigravityToolSummariesReader((agentId) => {
    calls.set(agentId, (calls.get(agentId) ?? 0) + 1);
    if (resumeGuard) {
      resumeCalls += 1;
      if (resumeCalls > 2) throw new Error("tool-summary resume refresh storm: cache iteration is not snapshot-based (P0-01)");
    }
    if (holdNextFetch) {
      return new Promise((resolve) => {
        deferred.push(() => resolve({ byCommand: {}, prefixes: [] }));
      });
    }
    return Promise.resolve({ byCommand: {}, prefixes: [] });
  }, bridge);
  t.after(() => unregister());
  const callsFor = (id) => calls.get(id) ?? 0;

  // 1) Single watcher: background -> foreground refreshes exactly once and
  //    restores exactly one poll timer.
  const single = mount(() => mod.useAntigravityCommandSummary("ag-resume-single", "run-single", "running", "r-single", true));
  await clock.flush();
  assert.equal(callsFor("ag-resume-single"), 1);
  assert.equal(clock.intervals.size, 1);
  setActive(false);
  assert.equal(clock.intervals.size, 0, "background stops the running poll timer");
  await clock.advance(2_000);
  resumeCalls = 0;
  resumeGuard = true;
  try {
    setActive(true);
  } finally {
    resumeGuard = false;
  }
  await clock.flush();
  assert.equal(callsFor("ag-resume-single"), 2, "single watcher refreshes exactly once on resume");
  assert.equal(clock.intervals.size, 1, "resume restores exactly one poll timer");
  single.unmount();
  assert.equal(clock.intervals.size, 0);
  assert.equal(listenerCount(), 0, "bridge detaches when the last watcher unmounts");

  // 2) Multiple agents with running watchers: each agent refreshes at most once
  //    (the old live-Map iteration could revisit reordered entries).
  const multiA = mount(() => mod.useAntigravityCommandSummary("ag-resume-multi-a", "run-a", "running", "r-multi-a", true));
  const multiB = mount(() => mod.useAntigravityCommandSummary("ag-resume-multi-b", "run-b", "running", "r-multi-b", true));
  await clock.flush();
  assert.equal(callsFor("ag-resume-multi-a"), 1);
  assert.equal(callsFor("ag-resume-multi-b"), 1);
  assert.equal(clock.intervals.size, 2);
  setActive(false);
  await clock.advance(2_000);
  resumeCalls = 0;
  resumeGuard = true;
  try {
    setActive(true);
  } finally {
    resumeGuard = false;
  }
  await clock.flush();
  assert.equal(callsFor("ag-resume-multi-a"), 2, "multi-agent resume refreshes each agent at most once");
  assert.equal(callsFor("ag-resume-multi-b"), 2);
  assert.equal(clock.intervals.size, 2, "both running watchers get their poll timer back");
  multiA.unmount();
  multiB.unmount();
  assert.equal(clock.intervals.size, 0);
  assert.equal(listenerCount(), 0, "bridge detaches after the multi-watcher rows unmount");

  // 3) In-flight request: the resume must join it instead of firing a second one.
  const inflightRow = mount(() => mod.useAntigravityCommandSummary("ag-resume-inflight", "run-inflight", "running", "r-inflight", true));
  await clock.flush();
  assert.equal(callsFor("ag-resume-inflight"), 1);
  holdNextFetch = true;
  await clock.advance(2_000);
  assert.equal(callsFor("ag-resume-inflight"), 2, "stale poll timer requests one refresh");
  setActive(false);
  setActive(true);
  await clock.flush();
  assert.equal(callsFor("ag-resume-inflight"), 2, "resume while a request is in flight must not fire a second one");
  holdNextFetch = false;
  for (const resolve of deferred.splice(0)) resolve();
  await clock.flush();
  assert.equal(callsFor("ag-resume-inflight"), 2, "settled in-flight response is not requested again");
  inflightRow.unmount();
  assert.equal(listenerCount(), 0);

  // 4) Cache still inside STALE_MS: resume still refreshes a watched row once.
  const freshRow = mount(() => mod.useAntigravityCommandSummary("ag-resume-fresh", "run-fresh", "running", "r-fresh", true));
  await clock.flush();
  assert.equal(callsFor("ag-resume-fresh"), 1);
  setActive(false);
  setActive(true);
  await clock.flush();
  assert.equal(callsFor("ag-resume-fresh"), 2, "resume refreshes once even inside STALE_MS");
  assert.equal(clock.intervals.size, 1, "the running watcher still gets its poll timer back");
  freshRow.unmount();
  setActive(false);
  setActive(true);
  await clock.flush();
  assert.equal(listenerCount(), 0, "no bridge listener survives after all watchers unmount");
});

test("tool-summaries keeps a pending refresh for a tool that finished in the background and fetches it once on resume (P2-15)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const { mod, mount } = loadToolSummariesHookHarness(t);
  const { bridge, setActive, listenerCount } = createAppActiveBridgeStub();
  const calls = [];
  const unregister = mod.registerAntigravityToolSummariesReader(async (agentId) => {
    calls.push(agentId);
    return { byCommand: {}, prefixes: [] };
  }, bridge);
  t.after(() => unregister());
  const countFor = (id) => calls.filter((entry) => entry === id).length;
  const agentId = "ag-bg-complete";
  const renderRow = () => mod.useAntigravityCommandSummary(agentId, "run-bg", rowStatus.current, "r-bg", true);
  const rowStatus = { current: "running" };

  const row = mount(renderRow);
  await clock.flush();
  assert.equal(countFor(agentId), 1, "the running row starts its poll");
  assert.equal(clock.intervals.size, 1);

  // Background the app, then let the run finish: its watcher drops to zero and
  // the effect for the completed phase asks for a refresh while backgrounded.
  setActive(false);
  rowStatus.current = "completed";
  row.render();
  await clock.advance(2_000);
  assert.equal(countFor(agentId), 1, "backgrounded refresh must not call the reader");
  assert.equal(clock.intervals.size, 0, "no poll timer is running while backgrounded");
  assert.equal(listenerCount(), 1, "pending refresh keeps the foreground bridge attached after the watcher drops");

  // Foreground: the deferred refresh runs exactly once and must not resurrect a poll timer.
  setActive(true);
  await clock.flush();
  assert.equal(countFor(agentId), 2, "resume fetches the background-completed summary exactly once");
  assert.equal(clock.intervals.size, 0, "a finished tool must not restart a poll timer");
  assert.equal(listenerCount(), 0, "bridge detaches again after the deferred refresh is consumed");

  // A second background/foreground round must not fetch again: pendingRefresh was cleared.
  setActive(false);
  setActive(true);
  await clock.flush();
  assert.equal(countFor(agentId), 2, "consumed pendingRefresh is not replayed on later resumes");
  row.unmount();
});

// ---- P2-16 / P2-17: Antigravity subagent polling backoff & generations ------

function createObserveAgentsHarness(t, agentRows) {
  const noop = () => {};
  const clientState = {
    countCalls: [],
    orchestratorGetCalls: 0,
    counts: new Map(),
    countsMode: "resolve",
    deferredCounts: [],
    pillEntries: [],
    handlers: {},
  };
  const fakeClient = {
    addComposerPill(spec) {
      const entry = { spec, current: { ...spec.button }, updates: [], removed: false };
      clientState.pillEntries.push(entry);
      return {
        update(patch) {
          entry.updates.push(patch);
          entry.current = { ...entry.current, ...patch };
        },
        remove() {
          entry.removed = true;
        },
      };
    },
    addSlashCommand: () => noop,
    subscribe: () => ({ ready: Promise.resolve(), close: noop, unsubscribe: noop }),
    async rpc(def, input) {
      if (def.name === "subagents.counts") {
        clientState.countCalls.push(input.agentIds.slice());
        if (clientState.countsMode === "defer") {
          return new Promise((resolve, reject) => {
            clientState.deferredCounts.push({ resolve, reject });
          });
        }
        if (clientState.countsMode === "reject") throw new Error("subagents.counts transport failure");
        const counts = {};
        for (const id of input.agentIds) {
          counts[id] = { ...(clientState.counts.get(id) ?? { total: 1, running: 1, failed: 0 }) };
        }
        return { counts };
      }
      if (def.name === "orchestrator.get") {
        clientState.orchestratorGetCalls += 1;
        return { planner: null, executor: null, overrides: {}, planners: [], executors: [], error: null };
      }
      if (def.name === "accounts.list") {
        return {
          accounts: [],
          defaultAccountId: "default",
          agyPath: null,
          agyVersion: null,
          problems: [],
          fallback: { enabled: false, retries: 0, strategy: "order" },
          revision: 1,
        };
      }
      return {};
    },
    paseo: {
      agents: {
        async list() {
          return {
            entries: agentRows.map((agent) => ({ agent })),
            subscription: {
              subscribe(handlers) {
                clientState.handlers = handlers;
                handlers.snapshot({ entries: agentRows.map((agent) => ({ agent })) });
                return noop;
              },
            },
          };
        },
      },
    },
  };

  // react-native stub whose AppState drives `client/app-active.ts`.
  const appState = { currentState: "active", listeners: new Set() };
  const rnStub = new Proxy(
    {
      Platform: { OS: "ios", select: (obj) => obj.default ?? obj.ios },
      AppState: {
        get currentState() {
          return appState.currentState;
        },
        addEventListener(_type, listener) {
          appState.listeners.add(listener);
          return {
            remove() {
              appState.listeners.delete(listener);
            },
          };
        },
      },
      StyleSheet: { create: (styles) => styles },
      Animated: { View: noop, Value: class {}, timing: () => ({ start: noop }), loop: () => ({ start: noop, stop: noop }) },
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        return noop;
      },
    },
  );
  const reactStub = {
    createElement: () => null,
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === "function" ? value() : value, () => undefined],
    useSyncExternalStore: (_subscribe, get) => get(),
  };
  const clientPluginStub = {
    defineTranslations: (spec) => ({ ...spec, message: () => "" }),
    useRpc: () => async () => ({}),
    usePluginClient: () => ({}),
    usePluginRpc: () => ({ data: undefined }),
    useAgent: () => ({ agent: null }),
  };
  const uiStub = new Proxy({}, { get: () => () => null });
  const queryStub = {
    useQuery: () => ({ data: undefined }),
    useMutation: () => ({ mutate: noop }),
    useQueryClient: () => ({ invalidateQueries: noop }),
  };

  const originalLoad = Module._load;
  const agentsPath = require.resolve("../client/antigravity/agents.ts");
  const appActivePath = require.resolve("../client/app-active.ts");
  delete require.cache[agentsPath];
  delete require.cache[appActivePath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react-native") return rnStub;
    if (id === "react") return reactStub;
    if (id === "@getpaseo/plugin/client") return clientPluginStub;
    if (id === "@getpaseo/plugin/client/ui") return uiStub;
    if (id === "@tanstack/react-query") return queryStub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(agentsPath);
  } finally {
    Module._load = originalLoad;
  }
  const observation = mod.observeAgents(fakeClient, noop, undefined, { consoleScreenId: "dsh-console" });
  t.after(() => {
    observation.stop();
    delete require.cache[agentsPath];
    delete require.cache[appActivePath];
  });
  return {
    clientState,
    observation,
    setAppActive(active) {
      const next = active ? "active" : "background";
      if (appState.currentState === next) return;
      appState.currentState = next;
      for (const listener of Array.from(appState.listeners)) listener(next);
    },
    rows: agentRows,
    subagentPills: () => clientState.pillEntries.filter((entry) => entry.spec.id === "subagents"),
  };
}

function agentsRow(id, status = "running") {
  return {
    id,
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon-high",
    title: id,
    status,
    metadata: {},
  };
}

function pushAgentUpdate(harness, agent) {
  harness.clientState.handlers.update({ type: "agent_update", payload: { kind: "update", agent } });
}

test("agents.ts pollSoon honors the subagent failure backoff while a manual refresh bypasses it (P2-16)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const harness = createObserveAgentsHarness(t, [agentsRow("ag-a")]);
  const { clientState } = harness;
  await clock.flush();
  await clock.advance(1_200); // armed 800ms debounce poll runs and succeeds
  assert.equal(clientState.countCalls.length, 1);
  assert.deepEqual(clientState.countCalls[0], ["ag-a"]);

  // A poll failure arms the 5s backoff ladder.
  clientState.countsMode = "reject";
  pushAgentUpdate(harness, agentsRow("ag-a", "completed"));
  await clock.advance(800);
  assert.equal(clientState.countCalls.length, 2, "status change poll fires once");
  const failureAt = clock.now();

  // Another status change must not bypass the active backoff with its 800ms debounce.
  pushAgentUpdate(harness, agentsRow("ag-a", "running"));
  await clock.advance(800);
  assert.equal(clientState.countCalls.length, 2, "pollSoon must wait out the backoff window");
  await clock.advance(4_200);
  assert.ok(clientState.countCalls.length >= 3, "poll retries after the backoff deadline");
  assert.ok(clock.now() - failureAt >= 5_000, "retry was not scheduled before the backoff deadline");

  // Explicit manual refresh is allowed to skip the backoff (and the RPC is healthy again).
  clientState.deferredCounts.length = 0;
  clientState.countsMode = "resolve";
  const beforeManual = clientState.countCalls.length;
  await harness.observation.refreshSubagents();
  assert.equal(clientState.countCalls.length, beforeManual + 1, "manual refresh bypasses the failure backoff");
});

test("agents.ts automatic polling is per-agent due-time driven, not a running-agent-wide sweep (P2-16)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const harness = createObserveAgentsHarness(t, [agentsRow("ag-a"), agentsRow("ag-b")]);
  const { clientState } = harness;
  await clock.flush();
  await clock.advance(900);
  assert.equal(clientState.countCalls.length, 1);
  assert.deepEqual(clientState.countCalls[0], ["ag-a", "ag-b"]);

  // Only agent A is due: its status changed, B was polled 100ms ago.
  pushAgentUpdate(harness, agentsRow("ag-a", "completed"));
  await clock.advance(800);
  assert.equal(clientState.countCalls.length, 2);
  assert.deepEqual(clientState.countCalls[1], ["ag-a"], "recently polled running agents are not dragged into the sweep");

  // A status-change burst on the same agent coalesces into one due-time poll.
  pushAgentUpdate(harness, agentsRow("ag-a", "running"));
  pushAgentUpdate(harness, agentsRow("ag-a", "completed"));
  await clock.advance(850);
  assert.equal(clientState.countCalls.length, 3);
  assert.deepEqual(clientState.countCalls[2], ["ag-a"]);
});

test("agents.ts merges forced refreshes requested during an in-flight poll into one continuation (P2-17)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const harness = createObserveAgentsHarness(t, [agentsRow("ag-a")]);
  const { clientState } = harness;
  await clock.flush();
  await clock.advance(1_200);
  assert.equal(clientState.countCalls.length, 1);

  clientState.countsMode = "defer";
  void harness.observation.refreshSubagents();
  assert.equal(clientState.countCalls.length, 2, "forced refresh starts immediately");
  void harness.observation.refreshSubagents();
  void harness.observation.refreshSubagents();
  assert.equal(clientState.countCalls.length, 2, "further forced refreshes join pendingForceAll, not the wire");

  // Foreground resume while the poll is in flight must also merge, not drop.
  harness.setAppActive(false);
  harness.setAppActive(true);
  assert.equal(clientState.countCalls.length, 2);

  clientState.deferredCounts[0].resolve({ counts: { "ag-a": { total: 1, running: 1, failed: 0 } } });
  await clock.flush();
  assert.equal(clientState.countCalls.length, 3, "exactly one continuation runs after the in-flight poll settles");
  assert.deepEqual(clientState.countCalls[2], ["ag-a"], "the continuation is a forced (all-agents) refresh");

  clientState.countsMode = "resolve";
  clientState.deferredCounts[1].resolve({ counts: { "ag-a": { total: 1, running: 1, failed: 0 } } });
  await clock.flush();
  assert.equal(clientState.countCalls.length, 3, "pendingForceAll was cleared after the continuation");
});

test("agents.ts drops stale-generation successes and failures without poisoning the new backoff (P2-17)", async (t) => {
  const clock = installFakeTimerHarness(t);
  const harness = createObserveAgentsHarness(t, [agentsRow("ag-a")]);
  const { clientState } = harness;
  await clock.flush();

  // In-flight request from the first generation.
  clientState.countsMode = "defer";
  await clock.advance(800);
  assert.equal(clientState.countCalls.length, 1);
  assert.equal(harness.subagentPills().length, 0);

  // Background -> foreground bumps the generation; the resume asks for a forced refresh.
  harness.setAppActive(false);
  harness.setAppActive(true);

  // Stale SUCCESS must be discarded: it would have created the subagents pill.
  clientState.counts.set("ag-a", { total: 7, running: 5, failed: 0 });
  clientState.deferredCounts[0].resolve({ counts: { "ag-a": { total: 7, running: 5, failed: 0 } } });
  await clock.flush();
  assert.equal(harness.subagentPills().length, 0, "stale generation success must not be applied");
  assert.equal(clientState.countCalls.length, 2, "the pending forced refresh now runs");

  // Stale FAILURE from the same generation switch must not touch the new backoff.
  clientState.countsMode = "reject";
  harness.setAppActive(false);
  harness.setAppActive(true);
  clientState.deferredCounts[1].reject(new Error("stale transport failure"));
  await clock.flush();
  assert.equal(clientState.countCalls.length, 3, "new-generation forced refresh runs after the stale failure");
  // Call 3 is the current generation: its failure arms the FIRST backoff step (5s),
  // not an escalated 10s step polluted by the dropped stale failure.
  pushAgentUpdate(harness, agentsRow("ag-a", "completed"));
  clientState.countsMode = "resolve";
  clientState.counts.set("ag-a", { total: 2, running: 0, failed: 0 });
  await clock.advance(800);
  assert.equal(clientState.countCalls.length, 3, "stale failure did not escalate the retry window");
  await clock.advance(4_200);
  assert.ok(clientState.countCalls.length >= 4, "the new-generation retry uses the 5s first backoff step");
  assert.equal(harness.subagentPills().length, 1, "the current-generation response renders the subagents pill");
});

test("agents.ts does not register an orchestrator composer pill or background-poll orchestrator.get", async (t) => {
  const clock = installFakeTimerHarness(t);
  const orchestratorAgent = { ...agentsRow("ag-orch"), model: "gemini-pro-orchestrator-neon" };
  const harness = createObserveAgentsHarness(t, [orchestratorAgent]);
  const { clientState } = harness;
  await clock.flush();
  await clock.advance(10 * 60_000 + 1_000);
  harness.setAppActive(false);
  harness.setAppActive(true);
  await clock.flush();

  assert.equal(
    clientState.pillEntries.some((entry) => entry.spec.id === "orchestrator"),
    false,
    "orchestrator composer pill must not be registered",
  );
  assert.equal(
    clientState.orchestratorGetCalls,
    0,
    "orchestrator.get must not be polled in the background without the pill",
  );
});

test(
  "server/antigravity/agy: probeAccountIdentity intercepts open via no-browser-bin, fails closed on symlinked bin, preserves AGY_CLI_DISABLE_AUTO_UPDATE=true, and stops immediately on Waiting for authentication",
  { skip: process.platform === "win32" },
  async () => {
    const agyMod = require("../server/antigravity/agy.ts");
    const { commandEnv, ensureNoBrowserBin, probeAccountIdentity } = agyMod;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-no-browser-probe-test-"));
    const decoyBin = path.join(dir, "decoy-bin");
    const decoyOpen = path.join(decoyBin, "open");
    const decoyMarker = path.join(dir, "decoy-called.txt");
    const reportFile = path.join(dir, "probe-report.json");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    const prevPath = process.env.PATH;
    const prevForceFile = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    const prevSsh = process.env.SSH_CONNECTION;
    try {
      fs.mkdirSync(decoyBin, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        decoyOpen,
        `#!/bin/sh\nprintf '%s' "$*" > ${JSON.stringify(decoyMarker)}\nexit 0\n`,
        { mode: 0o700 },
      );
      fs.writeFileSync(
        fakeAgy,
        `#!${process.execPath}
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const which = spawnSync("/bin/sh", ["-c", "command -v open"], { encoding: "utf8" });
const opened = spawnSync("open", ["https://accounts.google.com/test"], { encoding: "utf8" });
fs.writeFileSync(
  ${JSON.stringify(reportFile)},
  JSON.stringify({
    resolvedOpen: (which.stdout || "").trim(),
    openStatus: opened.status,
    disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
    sshConnection: process.env.SSH_CONNECTION ?? null,
  }),
  "utf8",
);
process.stdout.write("Waiting for authentication (timeout 60s)...\\n");
setTimeout(() => {}, 30_000);
`,
        { mode: 0o755 },
      );

      delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      delete process.env.SSH_CONNECTION;
      process.env.PATH = prevPath ? `${decoyBin}${path.delimiter}${prevPath}` : decoyBin;

      const customEnv = commandEnv(agContracts.SYSTEM_ACCOUNT_ID, { noBrowserBin: "/tmp/custom-no-browser" });
      assert.equal(customEnv.PATH?.startsWith(`/tmp/custom-no-browser${path.delimiter}`), true);
      assert.equal(customEnv.BROWSER, "/usr/bin/false");
      assert.equal(customEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
      assert.equal(customEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
      assert.equal(customEnv.SSH_CONNECTION, undefined);

      const binDir = await ensureNoBrowserBin(dir);
      assert.equal(binDir, path.join(dir, "no-browser-bin"));

      const t0 = Date.now();
      const probed = await probeAccountIdentity(fakeAgy, agContracts.SYSTEM_ACCOUNT_ID, 5000, dir);
      const elapsed = Date.now() - t0;

      assert.deepEqual(probed, { status: "signed-out", email: null });
      assert.ok(elapsed < 2500, `expected early stop well under 5000ms timeout, got ${elapsed}ms`);

      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
      assert.equal(report.resolvedOpen, path.join(dir, "no-browser-bin", "open"));
      assert.equal(report.openStatus, 1);
      assert.equal(report.disableAutoUpdate, "true");
      assert.equal(report.forceFileStorage, null);
      assert.equal(report.sshConnection, null);
      assert.equal(fs.existsSync(decoyMarker), false);

      // Fail closed when no-browser-bin is a symlink: must return error without spawning fakeAgy.
      fs.rmSync(reportFile, { force: true });
      const symlinkBase = path.join(dir, "symlink-probe-base");
      fs.mkdirSync(symlinkBase, { recursive: true, mode: 0o700 });
      fs.symlinkSync(path.join(dir, "no-browser-bin"), path.join(symlinkBase, "no-browser-bin"));
      const failedClosed = await probeAccountIdentity(fakeAgy, agContracts.SYSTEM_ACCOUNT_ID, 5000, symlinkBase);
      assert.deepEqual(failedClosed, { status: "error", email: null });
      assert.equal(fs.existsSync(reportFile), false);
      assert.equal(fs.existsSync(decoyMarker), false);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevForceFile === undefined) delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      else process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = prevForceFile;
      if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = prevSsh;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("FallbackController.pickBest uses cached healthy account without blocking on slow probes or stale model catalog (SWR)", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const futureReset = new Date(Date.now() + 3600_000).toISOString();
  const pastReset = new Date(Date.now() - 60_000).toISOString();
  const makeGroups = (fraction, resetTime) => [
    {
      name: "Gemini Models",
      buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingFraction: fraction, resetTime, disabled: false }],
    },
  ];
  const accounts = [
    { id: "acc-expired", label: "ExpiredReset", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.5, pastReset), cooldowns: [] },
    { id: "acc-healthy", label: "Healthy", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.8, futureReset), cooldowns: [] },
    { id: "acc-unknown", label: "Unknown", kind: "profile", usable: true, fallbackEnabled: true, status: "unknown", quota: null, cooldowns: [] },
  ];
  const refreshed = [];
  const catalogRefreshed = [];
  const fakeService = {
    setCooldownProvider: () => {},
    onStatusChange: () => () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "reset", preemptiveThreshold: 0 }),
    fallbackAccounts: () => accounts,
    state: async () => ({ accounts }),
    knownQuota: (id) => accounts.find((a) => a.id === id)?.quota ?? null,
    statusOf: (id) => ({ status: accounts.find((a) => a.id === id)?.status ?? "unknown", quota: accounts.find((a) => a.id === id)?.quota ?? null }),
    quotaFor: async () => ({ status: "unknown" }),
    hasSignInFile: async () => true,
    refreshOne: async (id) => {
      refreshed.push(id);
      await new Promise((r) => setTimeout(r, 500));
    },
    labelOf: (id) => id,
    usable: () => true,
  };
  const fakeModels = {
    supportsModel: () => true,
    isCatalogFresh: () => false,
    ensureModelSupport: async (id) => {
      catalogRefreshed.push(id);
      await new Promise((r) => setTimeout(r, 500));
      return true;
    },
  };
  const controller = new FallbackController(fakeService, new PendingSwitches(), fakeModels);
  try {
    const t0 = Date.now();
    const picked = await controller.pickBest("gemini-4-neon-high", "reset");
    const elapsed = Date.now() - t0;
    assert.ok(picked === "acc-expired" || picked === "acc-healthy", `expected cached signed-in account, got ${picked}`);
    assert.ok(elapsed < 250, `expected SWR non-blocking pickBest < 250ms, got ${elapsed}ms`);
    assert.ok(refreshed.includes("acc-expired") && refreshed.includes("acc-unknown"), `expected async refreshOne for stale/unknown accounts, got ${JSON.stringify(refreshed)}`);
    assert.ok(catalogRefreshed.includes(picked), `expected async ensureModelSupport for picked account ${picked}`);
  } finally {
    controller.dispose();
  }
});

test("FallbackController.pickBest keeps rejecting known-unsupported model on stale catalog and falls back to sync probe on cold start", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const futureReset = new Date(Date.now() + 3600_000).toISOString();
  const makeGroups = (fraction) => [
    {
      name: "Claude Models",
      buckets: [{ id: "c-5h", name: "5h", window: "5h", remainingFraction: fraction, resetTime: futureReset, disabled: false }],
    },
  ];
  const accounts = [
    { id: "acc-starter", label: "Starter", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.9), cooldowns: [] },
    { id: "acc-pro", label: "Pro", kind: "profile", usable: true, fallbackEnabled: true, status: "signed-in", quota: makeGroups(0.6), cooldowns: [] },
  ];
  const catalogRefreshed = [];
  const fakeService = {
    setCooldownProvider: () => {},
    onStatusChange: () => () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota", preemptiveThreshold: 0 }),
    fallbackAccounts: () => accounts,
    state: async () => ({ accounts }),
    knownQuota: (id) => accounts.find((a) => a.id === id)?.quota ?? null,
    statusOf: (id) => ({ status: accounts.find((a) => a.id === id)?.status ?? "unknown", quota: accounts.find((a) => a.id === id)?.quota ?? null }),
    quotaFor: async () => ({ status: "unknown" }),
    hasSignInFile: async () => true,
    refreshOne: async () => {},
    labelOf: (id) => id,
    usable: () => true,
  };
  const fakeModels = {
    supportsModel: (id) => (id === "acc-starter" ? false : true),
    isCatalogFresh: () => false,
    ensureModelSupport: async (id) => {
      catalogRefreshed.push(id);
      return id !== "acc-starter";
    },
  };
  const controller = new FallbackController(fakeService, new PendingSwitches(), fakeModels);
  try {
    const picked = await controller.pickBest("claude-opus-5-5", "quota");
    assert.equal(picked, "acc-pro");
    assert.ok(catalogRefreshed.includes("acc-pro"));
  } finally {
    controller.dispose();
  }

  // Cold start: all accounts unknown -> must synchronously probe to discover signed-in account.
  const coldAccounts = [
    { id: "acc-cold", label: "Cold", kind: "profile", usable: true, fallbackEnabled: true, status: "unknown", quota: null, cooldowns: [] },
  ];
  let coldProbed = false;
  const coldService = {
    setCooldownProvider: () => {},
    onStatusChange: () => () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "reset", preemptiveThreshold: 0 }),
    fallbackAccounts: () => coldAccounts,
    state: async () => ({ accounts: coldAccounts }),
    knownQuota: (id) => coldAccounts.find((a) => a.id === id)?.quota ?? null,
    statusOf: (id) => ({ status: coldAccounts.find((a) => a.id === id)?.status ?? "unknown", quota: coldAccounts.find((a) => a.id === id)?.quota ?? null }),
    quotaFor: async () => ({ status: "unknown" }),
    hasSignInFile: async () => true,
    refreshOne: async (id) => {
      await new Promise((r) => setTimeout(r, 40));
      coldProbed = true;
      const entry = coldAccounts.find((a) => a.id === id);
      if (entry) {
        entry.status = "signed-in";
        entry.quota = makeGroups(0.95);
      }
    },
    labelOf: (id) => id,
    usable: () => true,
  };
  const coldController = new FallbackController(coldService, new PendingSwitches());
  try {
    const picked = await coldController.pickBest("claude-opus-5-5", "reset");
    assert.equal(coldProbed, true, "cold start must still synchronously probe unknown accounts");
    assert.equal(picked, "acc-cold");
  } finally {
    coldController.dispose();
  }
});

test("OrchestratorSettings dynamically exposes non-orchestrator catalog models for planner and executor", async (t) => {
  const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");
  const { SYSTEM_ACCOUNT_ID } = require("../shared/antigravity/contracts.ts");

  const tmp = makeTempDir(t, "paseo-ag-dynamic-orch-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tmp;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const savedOverrides = [];
  const fakeService = {
    init: async () => {},
    backgroundRefreshMode: () => "all",
    state: async () => ({
      resolvedDefaultAccountId: "a11111111",
      accounts: [
        { id: SYSTEM_ACCOUNT_ID, kind: "system", usable: true, status: "signed-in", email: "sys@example.com", orchestratorOverride: null },
        { id: "a11111111", kind: "profile", usable: true, status: "signed-in", email: "a1@example.com", orchestratorOverride: null },
      ],
    }),
    store: {
      load: async () => {},
      assertWritable: () => {},
      readonlyData: () => ({ systemEmail: "sys@example.com", accounts: [{ id: "a11111111", email: "a1@example.com" }] }),
      get: () => null,
    },
    patchAccountOrchestrator: async (accountId, patch) => {
      savedOverrides.push({ accountId, patch });
    },
  };

  const orch = new OrchestratorSettings(fakeService);
  orch.catalog = async () => [
    { id: "gemini-helium-high", label: "Gemini Helium (High)" },
    { id: "gemini-helium-minimal", label: "Gemini Helium (Minimal)" },
    { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
    { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" },
    { id: "future-model-alpha", label: "Future Model (Preview)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  ];

  const state = await orch.state();
  const plannerIds = state.planners.map((f) => f.id);
  const executorIds = state.executors.map((f) => f.id);

  assert.deepEqual(plannerIds, ["gemini-4-neon", "gemini-helium", "gemini-4-hydrogen", "future-model-alpha"]);
  assert.deepEqual(executorIds, ["gemini-4-hydrogen", "gemini-4-neon", "gemini-helium", "future-model-alpha"]);

  const helium = state.planners.find((f) => f.id === "gemini-helium");
  assert.deepEqual(
    helium.variants.map((v) => v.id),
    ["gemini-helium-minimal", "gemini-helium-low", "gemini-helium-high"],
  );
  const plain = state.planners.find((f) => f.id === "future-model-alpha");
  assert.equal(plain.label, "Future Model (Preview)");
  assert.deepEqual(plain.variants, [{ id: "future-model-alpha", label: "Future Model (Preview)", effort: "" }]);

  await orch.save({
    accountId: "a11111111",
    planner: "Gemini Helium (High)",
    executor: "Future Model (Preview)",
    replaceOverride: true,
  });
  assert.equal(savedOverrides.length, 1);
  assert.deepEqual(savedOverrides[0], {
    accountId: "a11111111",
    patch: { planner: "Gemini Helium (High)", executor: "Future Model (Preview)", replaceOverride: true },
  });

  await assert.rejects(
    () => orch.save({ accountId: "a11111111", planner: "Orchestrator (Neon)" }),
    /is not a planner model/,
  );
});

test("orchestrator client helpers group variants by family and preserve effort across switches", () => {
  const {
    familyOptions,
    findFamilySelection,
    pickVariantForFamily,
  } = require("../client/antigravity/orchestrator.tsx");

  const families = [
    {
      id: "gemini-4-neon",
      label: "Gemini Neon",
      accounts: ["default"],
      variants: [
        { id: "gemini-4-neon-low", label: "Gemini Neon (Low)", effort: "Low" },
        { id: "gemini-4-neon-high", label: "Gemini Neon (High)", effort: "High" },
        { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)", effort: "XHigh" },
      ],
    },
    {
      id: "gemini-helium",
      label: "Gemini Helium",
      accounts: ["default"],
      variants: [
        { id: "gemini-helium-low", label: "Gemini Helium (Low)", effort: "Low" },
        { id: "gemini-helium-medium", label: "Gemini Helium (Medium)", effort: "Medium" },
        { id: "gemini-helium-high", label: "Gemini Helium (High)", effort: "High" },
      ],
    },
    {
      id: "future-model-alpha",
      label: "Future Model (Preview)",
      accounts: ["default"],
      variants: [{ id: "future-model-alpha", label: "Future Model (Preview)", effort: "" }],
    },
  ];

  assert.deepEqual(familyOptions(families, "__default__", "agy default"), [
    { value: "__default__", label: "agy default" },
    { value: "gemini-4-neon", label: "Gemini Neon" },
    { value: "gemini-helium", label: "Gemini Helium" },
    { value: "future-model-alpha", label: "Future Model (Preview)" },
  ]);

  // Unknown saved model stays visible instead of silently displaying as default
  const withUnknown = familyOptions(families, "Removed Model (High)", "agy default", "Inherit global");
  assert.equal(withUnknown[0].value, "__inherit__");
  assert.deepEqual(withUnknown[withUnknown.length - 1], {
    value: "Removed Model (High)",
    label: "Removed Model (High)",
  });

  const found = findFamilySelection(families, "Gemini Neon (XHigh)");
  assert.equal(found?.family.id, "gemini-4-neon");
  assert.equal(found?.variant.effort, "XHigh");
  assert.equal(findFamilySelection(families, "__default__"), null);

  // Preserves matching effort when available, falls back to High when unavailable
  assert.equal(pickVariantForFamily(families[1], "low"), "Gemini Helium (Low)");
  assert.equal(pickVariantForFamily(families[1], "xhigh"), "Gemini Helium (High)");
  assert.equal(pickVariantForFamily(families[2], "high"), "Future Model (Preview)");
});

test("reset strategy prioritizes weekly quota reset, then active 5h reset, then score across server and client", async () => {
  const { FallbackController } = require("../server/antigravity/fallback.ts");
  const { PendingSwitches } = require("../server/antigravity/hooks.ts");
  const { pickBestLocal } = require("../client/antigravity/accountQuota.ts");
  const { poolResetPriority, compareResetPriority } = require("../shared/antigravity/contracts.ts");

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const hour = 3_600_000;
  const day = 24 * hour;

  const makeAccount = (id, label, geminiBuckets, claudeBuckets = []) => ({
    id,
    label,
    kind: id === "default" ? "system" : "profile",
    isDefaultForNewAgents: false,
    usable: true,
    fallbackEnabled: true,
    status: "signed-in",
    email: `${id}@example.com`,
    plan: "Google AI Pro",
    statusDetail: null,
    checkedAt: iso(-60_000),
    createdAt: null,
    cooldowns: [],
    orchestratorOverride: null,
    note: null,
    supportedModels: null,
    quota: [
      { name: "Gemini Models", buckets: geminiBuckets },
      ...(claudeBuckets.length ? [{ name: "Claude and GPT models", buckets: claudeBuckets }] : []),
    ],
  });

  // Scenario 1: Weekly reset wins over earlier 5h reset (including full 100% drifting 5h resetTime).
  const mon = makeAccount("a11111111", "MON", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.99, resetTime: iso(6 * day), disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(3.5 * hour), disabled: false },
  ]);
  const mm = makeAccount("a22222222", "MM", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.31, resetTime: iso(17 * hour), disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(3.5 * hour), disabled: false },
  ]);
  const ultra = makeAccount("default", "Ultra", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.16, resetTime: iso(15 * hour), disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(4.9 * hour), disabled: false },
  ]);

  // Verify shared pure helper ordering directly
  assert.ok(
    compareResetPriority(
      poolResetPriority(ultra.quota, "gemini", now),
      poolResetPriority(mon.quota, "gemini", now),
    ) < 0,
    "earlier weekly reset must beat earlier drifting 5h reset",
  );

  const accounts = [mon, mm, ultra];
  const makeService = (list) => ({
    init: async () => {},
    setCooldownProvider: () => {},
    setDefaultResolver: () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 0, strategy: "reset", preemptiveThreshold: 0 }),
    state: async () => ({
      defaultAccountId: "auto",
      fallback: { enabled: true, retries: 0, strategy: "reset", preemptiveThreshold: 0 },
      accounts: list,
      revision: 1,
    }),
    knownQuota: (id) => list.find((a) => a.id === id)?.quota ?? null,
    knownStatus: (id) => list.find((a) => a.id === id)?.status ?? "unknown",
    hasSignInFile: async () => true,
    refreshOne: async () => {},
    labelOf: (id) => list.find((a) => a.id === id)?.label ?? id,
  });

  const controller = new FallbackController(makeService(accounts), new PendingSwitches());
  try {
    assert.equal(controller.pickBestSync(accounts, "gemini-4-neon-high", "reset"), "default");
    assert.equal(await controller.pickBest("gemini-4-neon-high", "reset"), "default");
    assert.equal((await controller.previewRouting("gemini-4-neon-high")).chosenId, "default");
    assert.equal(pickBestLocal(accounts, "gemini-4-neon-high", "reset", now)?.id, "default");
  } finally {
    controller.dispose();
  }

  // Scenario 2: Same weekly reset -> active (started, rem < 1) 5h reset beats drifting full (rem = 1) 5h reset,
  // and among active 5h resets, soonest 5h wins.
  const sameWeekly = iso(3 * day);
  const fullDrift5h = makeAccount("a33333333", "Drift5h", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.9, resetTime: sameWeekly, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(2 * hour), disabled: false },
  ]);
  const activeLater5h = makeAccount("a44444444", "ActiveLater5h", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.9, resetTime: sameWeekly, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.85, resetTime: iso(4 * hour), disabled: false },
  ]);
  const activeSooner5h = makeAccount("a55555555", "ActiveSooner5h", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.6, resetTime: sameWeekly, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: iso(3 * hour), disabled: false },
  ]);

  const tiedWeeklyAccounts = [fullDrift5h, activeLater5h, activeSooner5h];
  const tiedController = new FallbackController(makeService(tiedWeeklyAccounts), new PendingSwitches());
  try {
    assert.equal(tiedController.pickBestSync(tiedWeeklyAccounts, "gemini-4-neon-high", "reset"), "a55555555");
    assert.equal(await tiedController.pickBest("gemini-4-neon-high", "reset"), "a55555555");
    assert.equal((await tiedController.previewRouting("gemini-4-neon-high")).chosenId, "a55555555");
    assert.equal(pickBestLocal(tiedWeeklyAccounts, "gemini-4-neon-high", "reset", now)?.id, "a55555555");

    // Without activeSooner5h, activeLater5h still beats fullDrift5h despite later clock time.
    const driftVsActive = [fullDrift5h, activeLater5h];
    assert.equal(tiedController.pickBestSync(driftVsActive, "gemini-4-neon-high", "reset"), "a44444444");
    assert.equal(pickBestLocal(driftVsActive, "gemini-4-neon-high", "reset", now)?.id, "a44444444");
  } finally {
    tiedController.dispose();
  }

  // Scenario 3: Both weekly and 5h resets tied -> higher remaining score wins on both server and client.
  const same5h = iso(3 * hour);
  const lowScore = makeAccount("a66666666", "LowScore", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.4, resetTime: sameWeekly, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: same5h, disabled: false },
  ]);
  const highScore = makeAccount("a77777777", "HighScore", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.75, resetTime: sameWeekly, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: same5h, disabled: false },
  ]);
  const scoreAccounts = [lowScore, highScore];
  const scoreController = new FallbackController(makeService(scoreAccounts), new PendingSwitches());
  try {
    assert.equal(scoreController.pickBestSync(scoreAccounts, "gemini-4-neon-high", "reset"), "a77777777");
    assert.equal(pickBestLocal(scoreAccounts, "gemini-4-neon-high", "reset", now)?.id, "a77777777");
  } finally {
    scoreController.dispose();
  }

  // Scenario 4: Account with unstarted weekly (resetTime: null) ranks after account with active weekly countdown.
  const unstartedWeekly = makeAccount("a88888888", "UnstartedWeekly", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(2 * hour), disabled: false },
  ]);
  const activeWeekly = makeAccount("a99999999", "ActiveWeekly", [
    { id: "g-week", name: "weekly", window: "weekly", remainingFraction: 0.5, resetTime: iso(5 * day), disabled: false },
    { id: "g-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: iso(4.5 * hour), disabled: false },
  ]);
  const unstartedPair = [unstartedWeekly, activeWeekly];
  const unstartedController = new FallbackController(makeService(unstartedPair), new PendingSwitches());
  try {
    assert.equal(unstartedController.pickBestSync(unstartedPair, "gemini-4-neon-high", "reset"), "a99999999");
    assert.equal(pickBestLocal(unstartedPair, "gemini-4-neon-high", "reset", now)?.id, "a99999999");
  } finally {
    unstartedController.dispose();
  }
});

test("SubagentReader prevents board brief cross-mention misattribution, honors wake_mode='anything', and replaces English boot boilerplate", async (t) => {
  const cliDir = makeTempDir(t, "paseo-ag-brief-");
  const parentId = "10101010-1010-4010-8010-101010101010";
  const modelDevId = "20202020-2020-4020-8020-202020202020";
  const uiDevId = "30303030-3030-4030-8030-303030303030";
  const verifierId = "40404040-4040-4040-8040-404040404040";
  const monitorId = "50505050-5050-4050-8050-505050505050";
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const parentBrain = path.join(cliDir, "brain", parentId);

  writeJson(path.join(parentBrain, ".system_generated", "swarm", "members.json"), {
    title: "桌宠长按命令菜单重构",
    members: {
      coordinator: { conversation_id: parentId, role: "coordinator", wake_mode: "mentions", killed: false },
      "model-dev": { conversation_id: modelDevId, role: "worker", wake_mode: "working", killed: false },
      "ui-dev": { conversation_id: uiDevId, role: "worker", wake_mode: "mentions", killed: false },
      verifier: { conversation_id: verifierId, role: "worker", wake_mode: "mentions", killed: false },
      monitor: { conversation_id: monitorId, role: "worker", wake_mode: "anything", killed: false },
    },
  });

  // Cross-mentions inside brief bodies: #1 mentions @ui-dev, #2 mentions @verifier.
  writeJsonl(path.join(parentBrain, ".system_generated", "swarm", "board.jsonl"), [
    {
      seq: 1,
      agent: "coordinator",
      time: iso(-60_000),
      text: "@model-dev 你是『命令模型工程师』。完成后请通知 @ui-dev 联调。",
    },
    {
      seq: 2,
      agent: "coordinator",
      time: iso(-59_000),
      text: "@ui-dev 你是『UI 与桌宠接入工程师』。联调完成后请通知 @verifier 验收。",
    },
    {
      seq: 3,
      agent: "coordinator",
      time: iso(-58_000),
      text: "@verifier 你是『独立验收审查员』。请独立审查全部改动。",
    },
    {
      seq: 4,
      agent: "coordinator",
      time: iso(-57_000),
      text: "@monitor 你是『蜂群停滞巡检员』。仅在停滞时推动。",
    },
    {
      seq: 5,
      agent: "verifier",
      time: iso(-10_000),
      text: "@coordinator [done] 独立验收通过。",
    },
  ]);

  const writeWorkerLog = (id, rows) =>
    writeJsonl(path.join(cliDir, "brain", id, ".system_generated", "logs", "transcript.jsonl"), rows);

  writeWorkerLog(modelDevId, [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-55_000),
      content:
        "<SYSTEM_MESSAGE>[Message] sender=" +
        parentId +
        " content=You have just started. Your assignment is on the swarm board.</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "RUNNING",
      created_at: iso(-2_000),
      model: "gemini-4-neon-high",
      tool_calls: [{ name: "read_board", args: { since: "4" } }],
    },
  ]);

  writeWorkerLog(uiDevId, [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-54_000),
      content:
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] sender=" +
        parentId +
        " content=You have just started. Your assignment (recorded on the board as #2 for @ui-dev)\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-20_000),
      model: "gemini-4-neon-high",
      tool_calls: [{ name: "swarm_wait", args: { mentions_only: "true", since: "5" } }],
    },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: iso(-19_000), content: "waiting" },
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-18_000),
      content:
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[board] the latest message is #7 (you have read up to #6). Read anything you have missed.\n</SYSTEM_MESSAGE>",
    },
  ]);

  writeWorkerLog(verifierId, [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-53_000),
      content:
        "<SYSTEM_MESSAGE>[Message] sender=" +
        parentId +
        " content=You have just started. Your assignment is on the swarm board.</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-10_000),
      model: "gemini-4-neon-high",
      content: "Done.",
    },
  ]);

  writeWorkerLog(monitorId, [
    {
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: iso(-52_000),
      content:
        "<SYSTEM_MESSAGE>[Message] sender=" +
        parentId +
        " content=You have just started. Your assignment is on the swarm board.</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: iso(-15_000),
      model: "gemini-4-neon-high",
      tool_calls: [{ name: "schedule", args: { CronExpression: '"*/3 * * * *"', Prompt: '"[monitor] tick"' } }],
    },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: iso(-14_000), content: "scheduled" },
  ]);

  const reader = new SubagentReader(
    makeFakeContextReader({
      "agent-1": { conversationId: parentId, closed: false, model: "gemini-4-neon-high" },
    }),
    cliDir,
  );

  const list = await reader.list({}, "agent-1");
  const byRole = new Map(list.subagents.map((s) => [s.role, s]));
  assert.equal(byRole.get("model-dev")?.displayName, "命令模型工程师");
  assert.equal(byRole.get("ui-dev")?.displayName, "UI 与桌宠接入工程师");
  assert.equal(byRole.get("verifier")?.displayName, "独立验收审查员");
  assert.equal(byRole.get("monitor")?.displayName, "蜂群停滞巡检员");

  // wake_mode="anything" without a report resolves to standby `idle`
  assert.equal(byRole.get("monitor")?.state, "idle");
  assert.equal(byRole.get("ui-dev")?.state, "idle");
  assert.equal(byRole.get("verifier")?.state, "done");
  assert.equal(byRole.get("model-dev")?.state, "running");

  // Order must be running -> idle (reverse-chronological) -> done
  assert.deepEqual(
    list.subagents.map((s) => s.role),
    ["model-dev", "monitor", "ui-dev", "verifier"],
  );

  // detail() replaces English swarm boot boilerplate with the localized board brief, strips double <SYSTEM_MESSAGE>
  // wrappers cleanly, and exposes structured tool summaries
  const uiDetail = await reader.detail({}, "agent-1", uiDevId);
  assert.equal(uiDetail.entries[0]?.kind, "task");
  assert.equal(uiDetail.entries[0]?.text, "你是『UI 与桌宠接入工程师』。联调完成后请通知 @verifier 验收。");
  assert.equal(uiDetail.entries[1]?.tools[0]?.summary, "mentions_only since=#5");
  assert.equal(
    uiDetail.entries[2]?.text,
    "[board] the latest message is #7 (you have read up to #6). Read anything you have missed.",
  );

  const monitorDetail = await reader.detail({}, "agent-1", monitorId);
  assert.equal(monitorDetail.entries[1]?.tools[0]?.summary, "cron=*/3 * * * *");
});

test("subagentsFormat & sortSubagentsForDisplay localize swarm entries/tools, order newest-first, and disambiguate duplicates", () => {
  const { sortSubagentsForDisplay } = require("../client/antigravity/subagentsArchive.ts");
  const {
    findDuplicateDisplayNames,
    formatSubagentDisambiguator,
    localizeSwarmEntryText,
    localizeSwarmRosterName,
    localizeToolSummary,
    orderActivityEntries,
  } = require("../client/antigravity/subagentsFormat.ts");

  // Swarm system notices localized in zh-CN; ordinary prose preserved
  assert.equal(localizeSwarmEntryText("[swarm] new board message #7", "zh-CN"), "蜂群公告板有新消息 #7");
  assert.equal(
    localizeSwarmEntryText(
      "[board] the latest message is #9 (you have read up to #8). Read anything you have missed, and wait for messages when you have nothing left to do.",
      "zh-CN",
    ),
    "公告板最新消息 #9（已读至 #8），待查看未读消息",
  );
  assert.equal(
    localizeSwarmEntryText("[monitor] tick: check the swarm for a stall", "zh-CN"),
    "定时巡检：检查蜂群是否停滞",
  );
  assert.equal(
    localizeSwarmEntryText("You have just started. Your assignment is on the swarm board.", "zh-CN"),
    "已启动，正在从蜂群公告板读取任务分配",
  );
  assert.equal(localizeSwarmEntryText("独立验收通过，零阻断问题。", "zh-CN"), "独立验收通过，零阻断问题。");

  // Swarm tool summaries localized in zh-CN
  assert.equal(localizeToolSummary("swarm", "status", "zh-CN"), "查看状态");
  assert.equal(localizeToolSummary("manage_task", "kill", "zh-CN"), "终止任务");
  assert.equal(localizeToolSummary("read_board", "status", "zh-CN"), "查看成员状态");
  assert.equal(localizeToolSummary("read_board", "since=#4", "zh-CN"), "自 #4 起");
  assert.equal(localizeToolSummary("swarm_wait", "mentions_only since=#7", "zh-CN"), "仅 @提及（#7 后）");
  assert.equal(localizeToolSummary("swarm_wait", "all since=#10", "zh-CN"), "全部动态（#10 后）");
  assert.equal(localizeToolSummary("schedule", "cron=*/3 * * * *", "zh-CN"), "周期 */3 * * * *");
  assert.equal(localizeSwarmRosterName("frontend-2", "zh-CN"), "前端开发 2");

  // Timeline ordering: newest-first by default, reversible
  assert.deepEqual(orderActivityEntries([1, 2, 3], true), [3, 2, 1]);
  assert.deepEqual(orderActivityEntries([1, 2, 3], false), [1, 2, 3]);

  // Disambiguator only shown for duplicate display names
  const dupNames = findDuplicateDisplayNames(["命令模型工程师", "命令模型工程师", "复审员"]);
  assert.equal(formatSubagentDisambiguator({ id: "aaaa1111", role: "model-dev" }, "命令模型工程师", dupNames), "model-dev");
  assert.equal(formatSubagentDisambiguator({ id: "bbbb2222", role: "verifier" }, "复审员", dupNames), null);
  const dupRoles = findDuplicateDisplayNames(["model-dev", "model-dev"]);
  assert.equal(
    formatSubagentDisambiguator({ id: "cccc3333", role: "model-dev" }, "命令模型工程师", dupNames, dupRoles),
    "cccc33",
  );

  // Five-state sorting keeps nested children beneath their parent
  const sorted = sortSubagentsForDisplay([
    { id: "stopped-1", state: "stopped", updatedAt: "2026-12-25T10:05:00Z" },
    { id: "done-1", state: "done", updatedAt: "2026-12-25T10:04:00Z" },
    { id: "idle-1", state: "idle", updatedAt: "2026-12-25T10:03:00Z" },
    { id: "failed-1", state: "failed", updatedAt: "2026-12-25T10:02:00Z" },
    { id: "run-1", state: "running", updatedAt: "2026-12-25T10:01:00Z" },
    { id: "child-1", parentId: "run-1", depth: 2, state: "done", updatedAt: "2026-12-25T10:01:30Z" },
  ]);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ["run-1", "child-1", "failed-1", "idle-1", "done-1", "stopped-1"],
  );
});
