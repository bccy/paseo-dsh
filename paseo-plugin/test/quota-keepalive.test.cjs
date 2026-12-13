require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  SYSTEM_ACCOUNT_ID,
  runQuotaKeepaliveRpc,
  setQuotaKeepaliveRpc,
} = require("../shared/antigravity/contracts.ts");
const {
  cleanKeepaliveConversation,
  parseKeepalivePingResult,
  sendKeepalivePing,
} = require("../server/antigravity/agy.ts");
const {
  QuotaKeepaliveController,
  evaluatePoolKeepaliveState,
  selectKeepaliveModel,
} = require("../server/antigravity/keepalive.ts");
const { AccountStore } = require("../server/antigravity/store.ts");
const { registerAntigravityServer } = require("../server/antigravity/index.ts");

function backgroundAccess() {
  return { current: () => true, run: (work) => work() };
}

function makeTempDir(t, prefix = "paseo-keepalive-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeAgy(dir, scriptBody) {
  const filePath = path.join(dir, "fake-agy.cjs");
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function makeGroup(name, buckets) {
  return { name, buckets };
}

function makeAccount(overrides = {}) {
  return {
    id: SYSTEM_ACCOUNT_ID,
    label: "System sign-in",
    kind: "system",
    isDefaultForNewAgents: true,
    status: "signed-in",
    email: "user@example.com",
    plan: "Google AI Pro",
    statusDetail: null,
    checkedAt: new Date().toISOString(),
    quota: [],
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

test("evaluatePoolKeepaliveState detects needs-ping, needs-refresh, active, exhausted, and unavailable", () => {
  const now = Date.parse("2026-12-10T06:00:00Z");

  // Unstarted 5h + weekly (remainingFraction = 1, resetTime = null)
  const unstarted = [
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(unstarted, "third-party", now), { state: "needs-ping" });
  assert.deepEqual(evaluatePoolKeepaliveState(unstarted, "gemini", now), { state: "unavailable" });

  // Active windows with future reset times -> returns soonest reset
  const active = [
    makeGroup("Gemini Models", [
      {
        id: "gemini-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0.8,
        resetTime: "2026-12-15T06:00:00Z",
        disabled: false,
      },
      {
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        remainingFraction: 0.95,
        resetTime: "2026-12-10T10:00:00Z",
        disabled: false,
      },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(active, "gemini", now), {
    state: "active",
    soonestResetAt: Date.parse("2026-12-10T10:00:00Z"),
  });

  // Expired 5h reset -> needs-refresh first before pinging
  const expired = [
    makeGroup("Gemini Models", [
      {
        id: "gemini-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0.8,
        resetTime: "2026-12-15T06:00:00Z",
        disabled: false,
      },
      {
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        remainingFraction: 0.5,
        resetTime: "2026-12-10T05:59:00Z",
        disabled: false,
      },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(expired, "gemini", now), { state: "needs-refresh" });

  // Exhausted weekly bucket must block keepalive even if 5h is unstarted
  const exhausted = [
    makeGroup("Gemini Models", [
      {
        id: "gemini-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0,
        resetTime: "2026-12-15T06:00:00Z",
        disabled: false,
      },
      { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(exhausted, "gemini", now), {
    state: "exhausted",
    soonestResetAt: Date.parse("2026-12-15T06:00:00Z"),
  });
});

test("selectKeepaliveModel prefers lightest non-orchestrator low-effort model per pool", () => {
  const catalog = [
    "gemini-4-neon-high",
    "gemini-4-neon-low",
    "gemini-4-carbon-low",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-low",
    "gemini-pro-orchestrator-neon",
    "Gemini 4 Hydrogen (Low)",
    "claude-opus-5-5-high",
    "claude-opus-5-5-low",
    "claude-sonnet-5-5-high",
    "claude-sonnet-5-5-low",
  ];

  assert.equal(selectKeepaliveModel(catalog, "gemini"), "gemini-4-hydrogen-low");
  assert.equal(selectKeepaliveModel(catalog, "third-party"), "claude-sonnet-5-5-low");
  assert.equal(selectKeepaliveModel(["gemini-pro-orchestrator-neon"], "gemini"), null);
  assert.equal(selectKeepaliveModel(["gemini-4-flash-minimal", "gemini-4-hydrogen-low"], "gemini"), "gemini-4-flash-minimal");
  assert.equal(selectKeepaliveModel(["claude-haiku-5-low", "claude-sonnet-5-5-low"], "third-party"), "claude-haiku-5-low");
  assert.equal(selectKeepaliveModel([], "gemini"), null);
});

test("parseKeepalivePingResult and agy CLI send/clean wrappers handle success, cleanup, and invalid IDs", async (t) => {
  const dir = makeTempDir(t);
  const invocationsPath = path.join(dir, "invocations.jsonl");
  const fakeAgy = makeFakeAgy(
    dir,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
if (args[0] === "-p") {
  console.log(JSON.stringify({ status: "SUCCESS", conversation_id: "conv-12345", response: "ok" }));
  process.exit(0);
}
if (args[0] === "conversations" && args[1] === "clean") {
  console.log("Cleaned 1 conversation");
  process.exit(0);
}
process.exit(1);
`,
  );

  // Model with effort suffix does not add --effort; model without suffix adds --effort low
  const ping1 = await sendKeepalivePing(fakeAgy, SYSTEM_ACCOUNT_ID, "gemini-4-hydrogen-low", { baseDir: dir });
  assert.deepEqual(ping1, { kind: "ok", conversationId: "conv-12345" });

  const ping2 = await sendKeepalivePing(fakeAgy, SYSTEM_ACCOUNT_ID, "claude-sonnet-5-5", { baseDir: dir });
  assert.deepEqual(ping2, { kind: "ok", conversationId: "conv-12345" });

  const cleanOk = await cleanKeepaliveConversation(fakeAgy, SYSTEM_ACCOUNT_ID, "conv-12345", { baseDir: dir });
  assert.deepEqual(cleanOk, { cleaned: true });

  // Unsafe conversation ID is rejected without spawning agy
  const cleanUnsafe = await cleanKeepaliveConversation(fakeAgy, SYSTEM_ACCOUNT_ID, "--all", { baseDir: dir });
  assert.equal(cleanUnsafe.cleaned, false);

  const lines = fs
    .readFileSync(invocationsPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].cwd, path.join(dir, "keepalive-cwd"));
  assert.ok(!lines[0].args.includes("--effort"));
  assert.ok(lines[0].args.includes("--disable-slash-commands"));
  assert.ok(lines[1].args.includes("--effort"));
  assert.equal(lines[1].args[lines[1].args.indexOf("--effort") + 1], "low");
  assert.deepEqual(lines[2].args, ["conversations", "clean", "--yes", "conv-12345"]);

  // Auth error parsing
  const authFail = parseKeepalivePingResult(
    { stdout: "", stderr: "Authentication required", code: 1, timedOut: false, stopped: true },
    10_000,
  );
  assert.equal(authFail.kind, "signed-out");
});

test("QuotaKeepaliveController refreshes expired windows, pings unstarted pools, auto-cleans, and cools down", async () => {
  let clock = Date.parse("2026-12-10T06:00:00Z");
  let settings = { enabled: true, pools: ["gemini", "third-party"], autoClean: true };
  let accountQuota = [
    makeGroup("Gemini Models", [
      // Expired 5h -> should refresh first!
      {
        id: "gemini-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0.9,
        resetTime: "2026-12-15T06:00:00Z",
        disabled: false,
      },
      {
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        remainingFraction: 0.5,
        resetTime: "2026-12-10T05:55:00Z",
        disabled: false,
      },
    ]),
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];

  const refreshes = [];
  const pings = [];
  const cleans = [];
  let refreshCount = 0;

  const fakeService = {
    backgroundAccess,
    async init() {},
    async agy() {
      return "/fake/agy";
    },
    quotaKeepaliveSettings() {
      return { ...settings, pools: [...settings.pools] };
    },
    async state() {
      return {
        accounts: [makeAccount({ quota: accountQuota })],
        defaultAccountId: SYSTEM_ACCOUNT_ID,
        resolvedDefaultAccountId: SYSTEM_ACCOUNT_ID,
        agyPath: "/fake/agy",
        agyVersion: "1.5.27",
        problems: [],
        fallback: { enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 },
        backgroundRefresh: "all",
        quotaKeepalive: settings,
        revision: 1,
      };
    },
    async refreshOne(accountId) {
      refreshes.push(accountId);
      refreshCount += 1;
      if (refreshCount === 1) {
        // After first refresh, Gemini 5h transitioned to unstarted (100%, null resetTime)
        accountQuota = [
          makeGroup("Gemini Models", [
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: "2026-12-15T06:00:00Z",
              disabled: false,
            },
            { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
          ]),
          accountQuota[1],
        ];
      } else {
        // After pings, both pools report fresh future reset times
        accountQuota = [
          makeGroup("Gemini Models", [
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.89,
              resetTime: "2026-12-15T06:00:00Z",
              disabled: false,
            },
            {
              id: "gemini-5h",
              name: "5h",
              window: "5h",
              remainingFraction: 0.99,
              resetTime: "2026-12-10T11:00:00Z",
              disabled: false,
            },
          ]),
          makeGroup("Claude and GPT models", [
            {
              id: "3p-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.99,
              resetTime: "2026-12-17T06:00:00Z",
              disabled: false,
            },
            {
              id: "3p-5h",
              name: "5h",
              window: "5h",
              remainingFraction: 0.99,
              resetTime: "2026-12-10T11:00:00Z",
              disabled: false,
            },
          ]),
        ];
      }
    },
    async ensureAccountProfile() {},
    notifyChange() {},
  };

  const fakeOrchestrator = {
    async listModelsForAccount() {
      return ["gemini-4-neon-high", "gemini-4-hydrogen-low", "claude-opus-5-5-high", "claude-sonnet-5-5-low"];
    },
  };

  const controller = new QuotaKeepaliveController(fakeService, fakeOrchestrator, {
    now: () => clock,
    sendPing: async (_agy, accountId, model) => {
      pings.push({ accountId, model });
      return { kind: "ok", conversationId: `conv-${pings.length}` };
    },
    cleanConversation: async (_agy, accountId, conversationId) => {
      cleans.push({ accountId, conversationId });
      return { cleaned: true };
    },
  });

  const result = await controller.runPass({ manual: false });
  assert.equal(result.triggered, 2);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(pings, [
    { accountId: SYSTEM_ACCOUNT_ID, model: "gemini-4-hydrogen-low" },
    { accountId: SYSTEM_ACCOUNT_ID, model: "claude-sonnet-5-5-low" },
  ]);
  assert.deepEqual(cleans, [
    { accountId: SYSTEM_ACCOUNT_ID, conversationId: "conv-1" },
    { accountId: SYSTEM_ACCOUNT_ID, conversationId: "conv-2" },
  ]);
  // One initial refresh for expired Gemini bucket + one post-ping refresh
  assert.equal(refreshes.length, 2);
  assert.equal(result.attempts[0].cleaned, true);
  assert.equal(result.attempts[1].cleaned, true);

  // Immediately re-running should not send any more pings (both active + cooled down)
  const second = await controller.runPass({ manual: false });
  assert.equal(second.triggered, 0);
  assert.equal(pings.length, 2);

  // Even if quota still appeared unstarted (backend lag), success cooldown prevents duplicate pings
  accountQuota[0].buckets[1].resetTime = null;
  accountQuota[0].buckets[1].remainingFraction = 1;
  clock += 60_000; // only 1 minute elapsed (< 15 min cooldown)
  const third = await controller.runPass({ manual: false });
  assert.equal(third.triggered, 0);
  assert.equal(pings.length, 2);

  // Disabling autoClean skips cleanup on next ping after cooldown expires
  settings = { ...settings, autoClean: false };
  clock += 20 * 60_000;
  const fourth = await controller.runPass({ manual: false });
  assert.equal(fourth.triggered, 1);
  assert.equal(pings.length, 3);
  assert.equal(cleans.length, 2);
  assert.equal(fourth.attempts[0].cleaned, undefined);

  controller.dispose();
});

test("QuotaKeepaliveController computes precise wake timestamp and respects failure backoff", async () => {
  let clock = Date.parse("2026-12-10T06:00:00Z");
  let pingCalls = 0;
  const quota = [
    makeGroup("Gemini Models", [
      { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  const fakeService = {
    backgroundAccess,
    async init() {},
    async agy() {
      return "/fake/agy";
    },
    quotaKeepaliveSettings() {
      return { enabled: true, pools: ["gemini"], autoClean: true };
    },
    async state() {
      return {
        accounts: [makeAccount({ quota })],
        defaultAccountId: SYSTEM_ACCOUNT_ID,
        resolvedDefaultAccountId: SYSTEM_ACCOUNT_ID,
        agyPath: "/fake/agy",
        agyVersion: "1.5.27",
        problems: [],
        fallback: { enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 },
        backgroundRefresh: "all",
        quotaKeepalive: { enabled: true, pools: ["gemini"], autoClean: true },
        revision: 1,
      };
    },
    async refreshOne() {},
    async ensureAccountProfile() {},
    notifyChange() {},
  };
  const fakeOrchestrator = {
    async listModelsForAccount() {
      return ["gemini-4-hydrogen-low"];
    },
  };
  const controller = new QuotaKeepaliveController(fakeService, fakeOrchestrator, {
    now: () => clock,
    sendPing: async () => {
      pingCalls += 1;
      return { kind: "error", detail: "network timeout", conversationId: null };
    },
  });

  const first = await controller.runPass({ manual: false });
  assert.equal(first.triggered, 0);
  assert.equal(first.attempts[0].status, "failed");
  assert.equal(pingCalls, 1);

  // Within 5-minute backoff window, automatic pass does not retry
  clock += 2 * 60_000;
  await controller.runPass({ manual: false });
  assert.equal(pingCalls, 1);

  // Manual runNow bypasses automatic backoff
  await controller.runNow();
  assert.equal(pingCalls, 2);

  // computeNextWakeAt returns the real soonestResetAt + 45s even when more than 15 minutes away
  const activeState = await fakeService.state();
  activeState.accounts[0].quota = [
    makeGroup("Gemini Models", [
      {
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        remainingFraction: 0.9,
        resetTime: new Date(clock + 2 * 60 * 60_000).toISOString(),
        disabled: false,
      },
    ]),
  ];
  controller.resetAccount(SYSTEM_ACCOUNT_ID);
  const wakeAt = controller.computeNextWakeAt(activeState, fakeService.quotaKeepaliveSettings(), clock);
  assert.equal(wakeAt, clock + 2 * 60 * 60_000 + 45_000);

  controller.dispose();
});

test("QuotaKeepaliveController reports live progress and runs up to concurrency accounts in parallel", async () => {
  const clock = Date.parse("2026-12-10T06:00:00Z");
  const unstartedQuota = [
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  const accounts = [
    makeAccount({ id: SYSTEM_ACCOUNT_ID, label: "System", quota: unstartedQuota }),
    makeAccount({ id: "a11111111", label: "Work 1", kind: "profile", quota: unstartedQuota }),
    makeAccount({ id: "a22222222", label: "Work 2", kind: "profile", quota: unstartedQuota }),
    makeAccount({ id: "a33333333", label: "Work 3", kind: "profile", quota: unstartedQuota }),
  ];

  let activePings = 0;
  let maxConcurrentPings = 0;
  const observedStages = [];
  let controller;

  const fakeService = {
    backgroundAccess,
    async init() {},
    async agy() {
      return "/fake/agy";
    },
    quotaKeepaliveSettings() {
      return { enabled: true, pools: ["third-party"], autoClean: true };
    },
    async state() {
      return {
        accounts,
        defaultAccountId: SYSTEM_ACCOUNT_ID,
        resolvedDefaultAccountId: SYSTEM_ACCOUNT_ID,
        agyPath: "/fake/agy",
        agyVersion: "1.5.27",
        problems: [],
        fallback: { enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 },
        backgroundRefresh: "all",
        quotaKeepalive: { enabled: true, pools: ["third-party"], autoClean: true },
        revision: 1,
      };
    },
    async refreshOne() {},
    async ensureAccountProfile() {},
    notifyChange() {
      const progress = controller?.status().progress;
      if (progress) observedStages.push({ stage: progress.stage, total: progress.total, activeCount: progress.activeCount });
    },
  };
  const fakeOrchestrator = {
    async listModelsForAccount() {
      return ["claude-sonnet-5-5-low"];
    },
  };

  controller = new QuotaKeepaliveController(fakeService, fakeOrchestrator, {
    now: () => clock,
    concurrency: 3,
    sendPing: async (_agy, accountId) => {
      activePings += 1;
      maxConcurrentPings = Math.max(maxConcurrentPings, activePings);
      await new Promise((resolve) => setTimeout(resolve, 25));
      activePings -= 1;
      return { kind: "ok", conversationId: `conv-${accountId}` };
    },
    cleanConversation: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { cleaned: true };
    },
  });

  const res = await controller.runNow();
  assert.equal(res.triggered, 4);
  assert.equal(maxConcurrentPings, 3);
  assert.ok(observedStages.some((entry) => entry.stage === "pinging" && entry.total === 4));
  assert.ok(observedStages.some((entry) => entry.stage === "cleaning" && entry.total === 4));
  assert.ok(observedStages.some((entry) => entry.activeCount >= 2));
  assert.equal(controller.status().running, false);
  assert.equal(controller.status().progress, null);

  controller.dispose();
});

test("AccountStore persists and sanitizes quotaKeepalive settings safely", async (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, "accounts.json");

  // Default values when file is missing
  const store1 = new AccountStore(() => file);
  const loaded1 = await store1.load();
  assert.deepEqual(loaded1.quotaKeepalive, {
    enabled: false,
    pools: ["gemini", "third-party"],
    autoClean: true,
  });

  await store1.update((data) => {
    data.quotaKeepalive = { enabled: true, pools: ["gemini"], autoClean: false };
  });

  const store2 = new AccountStore(() => file);
  const loaded2 = await store2.load();
  assert.deepEqual(loaded2.quotaKeepalive, {
    enabled: true,
    pools: ["gemini"],
    autoClean: false,
  });

  // Malformed quotaKeepalive fields sanitize without discarding accounts
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      quotaKeepalive: { enabled: "yes", pools: ["gemini", "bogus", "gemini"], autoClean: 123 },
      accounts: [],
    }),
  );
  const store3 = new AccountStore(() => file);
  const loaded3 = await store3.load();
  assert.deepEqual(loaded3.quotaKeepalive, {
    enabled: false,
    pools: ["gemini"],
    autoClean: false,
  });
});

test("registerAntigravityServer wires setQuotaKeepaliveRpc and runQuotaKeepaliveRpc", async (t) => {
  const rpcs = new Map();
  const server = {
    addHook() {
      return () => {};
    },
    handle(def, handler) {
      rpcs.set(def.name, handler);
      return () => {};
    },
    registerUsageSource() {},
  };

  const handle = registerAntigravityServer(server, {
    registerOpenBefore: false,
    detectPresence: async () => ({ agyInstalled: false, hasAntigravityAccounts: false }),
  });
  t.after(() => handle.dispose());

  assert.ok(rpcs.has(setQuotaKeepaliveRpc.name));
  assert.ok(rpcs.has(runQuotaKeepaliveRpc.name));
});
