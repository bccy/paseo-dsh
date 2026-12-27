require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  SYSTEM_ACCOUNT_ID,
  runQuotaKeepaliveRpc,
  setFallbackRpc,
  setQuotaKeepaliveRpc,
} = require("../shared/antigravity/contracts.ts");
const {
  cleanKeepaliveConversation,
  parseKeepalivePingResult,
  sendKeepalivePing,
} = require("../server/antigravity/agy.ts");
const {
  QuotaKeepaliveController,
  computeKeepaliveStaggerPlan,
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
    stagger: "off",
  });

  await store1.update((data) => {
    data.quotaKeepalive = { enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" };
  });

  const store2 = new AccountStore(() => file);
  const loaded2 = await store2.load();
  assert.deepEqual(loaded2.quotaKeepalive, {
    enabled: true,
    pools: ["gemini"],
    autoClean: false,
    stagger: "all",
  });

  // Malformed quotaKeepalive fields sanitize without discarding accounts
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      quotaKeepalive: { enabled: "yes", pools: ["gemini", "bogus", "gemini"], autoClean: 123, stagger: "bogus" },
      accounts: [],
    }),
  );
  const store3 = new AccountStore(() => file);
  const loaded3 = await store3.load();
  assert.deepEqual(loaded3.quotaKeepalive, {
    enabled: false,
    pools: ["gemini"],
    autoClean: false,
    stagger: "off",
  });
});

test("computeKeepaliveStaggerPlan spreads clustered weekly resets into the largest gap without steady-state drift", () => {
  const HOUR = 60 * 60_000;
  const now = Date.parse("2027-01-03T12:44:00Z"); // Sunday 20:44 CST

  const activeAccount = (id, label, weeklyHoursAhead, weeklyRem = 0.8) =>
    makeAccount({
      id,
      label,
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: weeklyRem,
            resetTime: new Date(now + weeklyHoursAhead * HOUR).toISOString(),
            disabled: false,
          },
          {
            id: "gemini-5h",
            name: "5h",
            window: "5h",
            remainingFraction: 0.9,
            resetTime: new Date(now + 3 * HOUR).toISOString(),
            disabled: false,
          },
        ]),
      ],
    });

  const unstartedAccount = (id, label) =>
    makeAccount({
      id,
      label,
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
          { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    });

  // Scenario 1: 3 accounts clustered on Sunday (unstarted) while MM (+22h) and GM (+57h) are active
  const clusteredState = {
    accounts: [
      unstartedAccount("mon", "MON"),
      activeAccount("mm", "MM", 22, 0.7),
      unstartedAccount("yw", "YW"),
      activeAccount("gm", "GM", 57, 0.9),
      unstartedAccount("yx", "YX"),
    ],
  };

  const plan = computeKeepaliveStaggerPlan(clusteredState, {
    pools: ["gemini"],
    stagger: "all",
    now,
  });

  // All 3 clustered accounts should be deferred evenly into the 133h gap [57h, 190h] (~33.25h apart)
  assert.equal(plan.deferred.length, 3);
  const delaysHours = plan.deferred.map((entry) => (Date.parse(entry.scheduledAt) - now) / HOUR);
  assert.ok(Math.abs(delaysHours[0] - 90.25) < 0.1, `expected ~90.25h, got ${delaysHours[0]}`);
  assert.ok(Math.abs(delaysHours[1] - 123.5) < 0.1, `expected ~123.5h, got ${delaysHours[1]}`);
  assert.ok(Math.abs(delaysHours[2] - 156.75) < 0.1, `expected ~156.75h, got ${delaysHours[2]}`);

  // Scenario 2: Steady-state 5 accounts already evenly spaced (~33.6h); 1 resets -> fires immediately (zero drift)
  const steadyState = {
    accounts: [
      unstartedAccount("mm", "MM"),
      activeAccount("gm", "GM", 35, 0.9),
      activeAccount("mon", "MON", 68, 0.9),
      activeAccount("yw", "YW", 101, 0.9),
      activeAccount("yx", "YX", 135, 0.9),
    ],
  };
  const steadyPlan = computeKeepaliveStaggerPlan(steadyState, {
    pools: ["gemini"],
    stagger: "all",
    now,
  });
  assert.equal(steadyPlan.deferred.length, 0);

  // Scenario 3: Low-quota safety valve releases 1 pending account immediately while keeping others staggered
  const lowQuotaState = {
    accounts: [
      unstartedAccount("mon", "MON"),
      activeAccount("mm", "MM", 22, 0.2),
      unstartedAccount("yw", "YW"),
      activeAccount("gm", "GM", 57, 0.1),
      unstartedAccount("yx", "YX"),
    ],
  };
  const lowPlan = computeKeepaliveStaggerPlan(lowQuotaState, {
    pools: ["gemini"],
    stagger: "all",
    now,
  });
  assert.equal(lowPlan.deferred.length, 2);
  assert.equal(lowPlan.deferredByKey.has("mon:gemini"), false);
  assert.equal(lowPlan.deferredByKey.has("yw:gemini"), true);
  assert.equal(lowPlan.deferredByKey.has("yx:gemini"), true);
});

test("computeKeepaliveStaggerPlan staggers 5h windows only in 'all' mode, not 'weekly' mode", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const now = Date.parse("2026-12-27T18:30:00Z");

  const makeFiveHourAccount = (id, label, fiveHourMinAhead) =>
    makeAccount({
      id,
      label,
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.9,
            resetTime: new Date(now + 48 * HOUR).toISOString(),
            disabled: false,
          },
          {
            id: "gemini-5h",
            name: "5h",
            window: "5h",
            remainingFraction: 1,
            resetTime: fiveHourMinAhead === null ? null : new Date(now + fiveHourMinAhead * MIN).toISOString(),
            disabled: false,
          },
        ]),
      ],
    });

  // 3 accounts all need 5h activation simultaneously while 2 others are active (+60m, +240m)
  const state = {
    accounts: [
      makeFiveHourAccount("mon", "MON", null),
      makeFiveHourAccount("mm", "MM", null),
      makeFiveHourAccount("yw", "YW", null),
      makeFiveHourAccount("gm", "GM", 60),
      makeFiveHourAccount("yx", "YX", 240),
    ],
  };

  // In 'weekly' mode, 5h unstarted windows are NOT deferred
  const weeklyOnly = computeKeepaliveStaggerPlan(state, {
    pools: ["gemini"],
    stagger: "weekly",
    now,
  });
  assert.equal(weeklyOnly.deferred.length, 0);

  // In 'all' mode, 1 fires immediately (dist0 = 60m >= 45m) and 2 are staggered into the gaps
  const allMode = computeKeepaliveStaggerPlan(state, {
    pools: ["gemini"],
    stagger: "all",
    now,
  });
  assert.equal(allMode.deferred.length, 2);
  assert.equal(allMode.deferredByKey.has("mon:gemini"), false);
  for (const entry of allMode.deferred) {
    assert.equal(entry.window, "5h");
    const delayMin = (Date.parse(entry.scheduledAt) - now) / MIN;
    assert.ok(delayMin >= 55 && delayMin <= 245, `expected staggered 5h delay, got ${delayMin}m`);
  }
});

test("QuotaKeepaliveController enforces stagger across concurrent workers and schedules wake at slot time", async () => {
  const HOUR = 60 * 60_000;
  let clock = Date.parse("2027-01-03T12:44:00Z");

  const makeState = () => ({
    agyPath: "/fake/agy",
    accounts: [
      makeAccount({
        id: "mon",
        label: "MON",
        quota: [
          makeGroup("Gemini Models", [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
            { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
          ]),
        ],
      }),
      makeAccount({
        id: "yw",
        label: "YW",
        quota: [
          makeGroup("Gemini Models", [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
            { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
          ]),
        ],
      }),
      makeAccount({
        id: "gm",
        label: "GM",
        quota: [
          makeGroup("Gemini Models", [
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: new Date(clock + 12 * HOUR).toISOString(),
              disabled: false,
            },
            {
              id: "gemini-5h",
              name: "5h",
              window: "5h",
              remainingFraction: 0.9,
              resetTime: new Date(clock + 2 * HOUR).toISOString(),
              disabled: false,
            },
          ]),
        ],
      }),
    ],
  });

  const pinged = [];
  const service = {
    backgroundAccess: () => backgroundAccess(),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => makeState(),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async () => {},
    ensureAccountProfile: async () => {},
    notifyChange: () => {},
  };
  const orchestrator = {
    listModelsForAccount: async () => ["gemini-4-hydrogen-low"],
  };

  const controller = new QuotaKeepaliveController(service, orchestrator, {
    now: () => clock,
    sendPing: async (_agy, accountId, model) => {
      pinged.push(`${accountId}:${model}`);
      return { kind: "ok", conversationId: null };
    },
  });

  // Both MON and YW are too close to GM (+12h < 42h minOkGap), so both defer and 0 pings fire
  const res1 = await controller.runNow();
  assert.equal(res1.triggered, 0);
  assert.deepEqual(pinged, []);
  const status1 = controller.status();
  assert.equal(status1.deferred?.length, 2);

  // computeNextWakeAt sleeps until GM's 5h reset (+2h + settle) rather than spinning at minScheduleDelayMs
  const wake = controller.computeNextWakeAt(makeState(), service.quotaKeepaliveSettings(), clock);
  assert.ok(wake !== null && wake >= clock + 2 * HOUR, `expected wake >= +2h, got ${(wake - clock) / HOUR}h`);

  // Explicit ignoreStagger activates both immediately
  const res2 = await controller.runNow({ ignoreStagger: true });
  assert.equal(res2.triggered, 2);
  assert.equal(pinged.length, 2);

  controller.dispose();
});

test("registerAntigravityServer wires setQuotaKeepaliveRpc and runQuotaKeepaliveRpc", async (t) => {
  const dir = makeTempDir(t, "paseo-home-isolated-");
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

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

test("RPC patch schemas omit default values so partial updates never clobber sibling fields", () => {
  // P0-1: zod .partial() on a schema with .default() would inject enabled=false/stagger=off;
  // standalone default-free patch schemas must return only the supplied keys.
  assert.deepEqual(setQuotaKeepaliveRpc.input.parse({ stagger: "all" }), { stagger: "all" });
  assert.deepEqual(setQuotaKeepaliveRpc.input.parse({ enabled: true }), { enabled: true });
  assert.deepEqual(setQuotaKeepaliveRpc.input.parse({ autoClean: false }), { autoClean: false });
  assert.deepEqual(setFallbackRpc.input.parse({ strategy: "reset" }), { strategy: "reset" });
  assert.deepEqual(setFallbackRpc.input.parse({ enabled: false }), { enabled: false });
});

test("evaluatePoolKeepaliveState and stagger plan detect rolling unstarted Gemini windows and respect recent ping grace", () => {
  const HOUR = 60 * 60_000;
  const checkedAt = Date.parse("2026-12-27T13:30:00Z");
  const now = checkedAt + 20_000;

  // P0-2: agy returns resetTime ≈ checkedAt + 5h (or +168h) with remainingFraction = 1.0 for unstarted Gemini windows
  const rollingGemini5h = [
    makeGroup("Gemini Models", [
      {
        id: "gemini-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0.9,
        resetTime: new Date(checkedAt + 48 * HOUR).toISOString(),
        disabled: false,
      },
      {
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        remainingFraction: 1,
        resetTime: new Date(checkedAt + 5 * HOUR - 2_000).toISOString(),
        disabled: false,
      },
    ]),
  ];

  // Without checkedAt -> looks active; with checkedAt -> detected as rolling unstarted (needs-ping)
  assert.equal(evaluatePoolKeepaliveState(rollingGemini5h, "gemini", now).state, "active");
  assert.deepEqual(evaluatePoolKeepaliveState(rollingGemini5h, "gemini", now, { checkedAt }), {
    state: "needs-ping",
  });

  // Within 2-minute grace window after a successful ping -> treated as active (does not double-ping)
  const activeAfterPing = evaluatePoolKeepaliveState(rollingGemini5h, "gemini", now, {
    checkedAt,
    recentlyPingedAt: checkedAt - 3_000,
  });
  assert.equal(activeAfterPing.state, "active");

  // Rolling unstarted Gemini weekly (checkedAt + 168h ± 15s) must be classified as pending, NOT as an active anchor
  const rollingWeekly = (id, label) =>
    makeAccount({
      id,
      label,
      checkedAt: new Date(checkedAt).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 1,
            resetTime: new Date(checkedAt + 168 * HOUR - 1_000).toISOString(),
            disabled: false,
          },
          {
            id: "gemini-5h",
            name: "5h",
            window: "5h",
            remainingFraction: 1,
            resetTime: new Date(checkedAt + 5 * HOUR - 1_000).toISOString(),
            disabled: false,
          },
        ]),
      ],
    });
  const activeWeekly = (id, label, hoursAhead) =>
    makeAccount({
      id,
      label,
      checkedAt: new Date(checkedAt).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.85,
            resetTime: new Date(checkedAt + hoursAhead * HOUR).toISOString(),
            disabled: false,
          },
          {
            id: "gemini-5h",
            name: "5h",
            window: "5h",
            remainingFraction: 0.9,
            resetTime: new Date(checkedAt + 2 * HOUR).toISOString(),
            disabled: false,
          },
        ]),
      ],
    });

  const plan = computeKeepaliveStaggerPlan(
    {
      accounts: [
        rollingWeekly("mon", "MON"),
        rollingWeekly("yw", "YW"),
        activeWeekly("mm", "MM", 20),
        activeWeekly("gm", "GM", 55),
      ],
    },
    { pools: ["gemini"], stagger: "all", now },
  );
  // Both rolling-unstarted accounts should be deferred into the [55h, 188h] gap instead of treated as active anchors
  assert.equal(plan.deferred.length, 2);
  assert.ok(plan.deferredByKey.has("mon:gemini"));
  assert.ok(plan.deferredByKey.has("yw:gemini"));
  assert.equal(plan.deferredByKey.get("mon:gemini").window, "weekly");
});

test("third-party pool only tracks weekly windows and never pings for standalone 5h expiry", () => {
  const now = Date.parse("2026-12-27T14:00:00Z");
  const weeklyReset = "2026-12-31T05:41:00Z";

  // P0-3: unstarted or expired 3p-5h while 3p-weekly is active must evaluate as active (soonestResetAt = weekly)
  const unstarted5h = [
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.78, resetTime: weeklyReset, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(unstarted5h, "third-party", now), {
    state: "active",
    soonestResetAt: Date.parse(weeklyReset),
  });

  const expired5h = [
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.78, resetTime: weeklyReset, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-27T13:55:00Z", disabled: false },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(expired5h, "third-party", now), {
    state: "active",
    soonestResetAt: Date.parse(weeklyReset),
  });

  // Unstarted weekly still triggers needs-ping
  const unstartedWeekly = [
    makeGroup("Claude and GPT models", [
      { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
    ]),
  ];
  assert.deepEqual(evaluatePoolKeepaliveState(unstartedWeekly, "third-party", now), {
    state: "needs-ping",
  });
});

test("backed-off failing account does not starve healthy accounts, fallbackEnabled=false excluded from safety valve, and missing agy sleeps maxSleepMs", async () => {
  const HOUR = 60 * 60_000;
  let clock = Date.parse("2027-01-03T12:00:00Z");

  // P3: fallbackEnabled=false active account must NOT prevent low-quota safety valve from releasing a pending account
  const safetyPlan = computeKeepaliveStaggerPlan(
    {
      accounts: [
        makeAccount({
          id: "mon",
          label: "MON",
          quota: [
            makeGroup("Gemini Models", [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
            ]),
          ],
        }),
        makeAccount({
          id: "disabled-fb",
          label: "NoFallback",
          fallbackEnabled: false,
          quota: [
            makeGroup("Gemini Models", [
              {
                id: "gemini-weekly",
                name: "Weekly",
                window: "weekly",
                remainingFraction: 0.9,
                resetTime: new Date(clock + 12 * HOUR).toISOString(),
                disabled: false,
              },
            ]),
          ],
        }),
      ],
    },
    { pools: ["gemini"], stagger: "all", now: clock },
  );
  // Active fallback-eligible quota is 0 (< 0.5), so MON is released immediately despite disabled-fb having 90%
  assert.equal(safetyPlan.deferred.length, 0);

  // P1-4: MON fails continuously -> enters backoff -> next pass skips MON from pending so YW activates instead of starving
  const accounts = [
    makeAccount({
      id: "mon",
      label: "MON",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "yw",
      label: "YW",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    }),
  ];

  const pinged = [];
  const service = {
    backgroundAccess: () => backgroundAccess(),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => ({
      agyPath: "/fake/agy",
      accounts,
      quotaKeepalive: { enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" },
    }),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async () => {},
    ensureAccountProfile: async () => {},
    notifyChange: () => {},
  };
  const controller = new QuotaKeepaliveController(service, { listModelsForAccount: async () => ["gemini-4-hydrogen-low"] }, {
    now: () => clock,
    sendPing: async (_agy, accountId) => {
      pinged.push(accountId);
      if (accountId === "mon") return { kind: "error", detail: "boom", conversationId: null };
      return { kind: "ok", conversationId: null };
    },
  });

  // Pass 1: MON gets the immediate slot and fails (YW is deferred by 84h)
  const p1 = await controller.runPass({ manual: false });
  assert.equal(p1.triggered, 0);
  assert.deepEqual(pinged, ["mon"]);

  // Pass 2 (1 minute later): MON is in 5m backoff -> excluded from pending -> YW's safety valve releases YW immediately
  clock += 60_000;
  const p2 = await controller.runPass({ manual: false });
  assert.equal(p2.triggered, 1);
  assert.deepEqual(pinged, ["mon", "yw"]);

  // P3: missing agyPath returns maxSleepMs instead of 2s spin
  const wakeMissingAgy = controller.computeNextWakeAt(
    { agyPath: null, accounts },
    service.quotaKeepaliveSettings(),
    clock,
  );
  assert.equal(wakeMissingAgy, clock + 15 * 60_000);

  controller.dispose();
});

test("persisted stagger slots survive reloads, fire when waking up late, and re-spread multiple overdue slots", async (t) => {
  const HOUR = 60 * 60_000;
  const dir = makeTempDir(t);
  const staggerFile = path.join(dir, "keepalive-stagger.json");
  let clock = Date.parse("2027-01-03T12:00:00Z");

  const makeState = () => ({
    agyPath: "/fake/agy",
    accounts: [
      makeAccount({
        id: "mon",
        label: "MON",
        checkedAt: new Date(clock).toISOString(),
        quota: [
          makeGroup("Gemini Models", [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
          ]),
        ],
      }),
      makeAccount({
        id: "mm",
        label: "MM",
        checkedAt: new Date(clock).toISOString(),
        quota: [
          makeGroup("Gemini Models", [
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: new Date(Date.parse("2027-01-03T12:00:00Z") + 20 * HOUR).toISOString(),
              disabled: false,
            },
          ]),
        ],
      }),
      makeAccount({
        id: "gm",
        label: "GM",
        checkedAt: new Date(clock).toISOString(),
        quota: [
          makeGroup("Gemini Models", [
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: new Date(Date.parse("2027-01-03T12:00:00Z") + 55 * HOUR).toISOString(),
              disabled: false,
            },
          ]),
        ],
      }),
    ],
  });

  const pinged = [];
  const service = {
    backgroundAccess: () => backgroundAccess(),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => makeState(),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async () => {},
    ensureAccountProfile: async () => {},
    notifyChange: () => {},
  };
  const orchestrator = { listModelsForAccount: async () => ["gemini-4-hydrogen-low"] };

  // Controller 1 assigns a deferred slot for MON and persists it to disk
  const c1 = new QuotaKeepaliveController(service, orchestrator, {
    now: () => clock,
    staggerStatePath: staggerFile,
    sendPing: async (_agy, id) => {
      pinged.push(id);
      return { kind: "ok", conversationId: null };
    },
  });
  await c1.runPass({ manual: false });
  assert.equal(pinged.length, 0);
  const saved = JSON.parse(fs.readFileSync(staggerFile, "utf8"));
  assert.ok(saved.slots?.["mon:gemini"] && typeof saved.slots["mon:gemini"].scheduledAt === "number");
  const slotAt = saved.slots["mon:gemini"].scheduledAt;
  c1.dispose();

  // P1-5: Simulate plugin reload AND waking up 10 minutes LATE past slotAt (previously pushed back 168h!)
  clock = slotAt + 10 * 60_000;
  const c2 = new QuotaKeepaliveController(service, orchestrator, {
    now: () => clock,
    staggerStatePath: staggerFile,
    sendPing: async (_agy, id) => {
      pinged.push(id);
      return { kind: "ok", conversationId: null };
    },
  });
  const res = await c2.runPass({ manual: false });
  assert.equal(res.triggered, 1);
  assert.deepEqual(pinged, ["mon"]);
  // Slot cleared and lastPingOkAt persisted after successful ping
  const savedAfter = JSON.parse(fs.readFileSync(staggerFile, "utf8"));
  assert.equal(savedAfter.slots?.["mon:gemini"], undefined);
  assert.equal(savedAfter.lastPingOkAt?.["mon:gemini"], clock);
  c2.dispose();

  // Multiple simultaneously overdue persisted slots: only earliest fires immediately, other re-spreads
  const multiPlan = computeKeepaliveStaggerPlan(
    {
      accounts: [
        makeAccount({
          id: "a",
          label: "A",
          quota: [
            makeGroup("Gemini Models", [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
            ]),
          ],
        }),
        makeAccount({
          id: "b",
          label: "B",
          quota: [
            makeGroup("Gemini Models", [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
            ]),
          ],
        }),
        makeAccount({
          id: "c",
          label: "C",
          quota: [
            makeGroup("Gemini Models", [
              {
                id: "gemini-weekly",
                name: "Weekly",
                window: "weekly",
                remainingFraction: 0.9,
                resetTime: new Date(clock + 60 * HOUR).toISOString(),
                disabled: false,
              },
            ]),
          ],
        }),
      ],
    },
    {
      pools: ["gemini"],
      stagger: "all",
      now: clock,
      existingSlots: new Map([
        ["a:gemini", { window: "weekly", scheduledAt: clock - 30 * 60_000 }],
        ["b:gemini", { window: "weekly", scheduledAt: clock - 10 * 60_000 }],
      ]),
    },
  );
  assert.equal(multiPlan.deferredByKey.has("a:gemini"), false);
  assert.equal(multiPlan.deferredByKey.has("b:gemini"), true);
});

test("schedule does not self-oscillate notifyChange and Stage 1 refreshes stale snapshots under stagger", async () => {
  const HOUR = 60 * 60_000;
  let clock = Date.parse("2027-01-03T12:00:00Z");

  // P2-7: schedule() with both an immediate and a deferred entry must NOT loop notifyChange()
  let notifyCount = 0;
  let controller;
  const accounts = [
    makeAccount({
      id: "mon",
      label: "MON",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "yw",
      label: "YW",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "stale",
      label: "STALE",
      // 45 minutes stale -> must be refreshed in Stage 1 when another account needs work (P2-9)
      checkedAt: new Date(clock - 45 * 60_000).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.9,
            resetTime: new Date(clock + 60 * HOUR).toISOString(),
            disabled: false,
          },
        ]),
      ],
    }),
  ];

  const refreshed = [];
  const service = {
    backgroundAccess: () => backgroundAccess(),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => ({
      agyPath: "/fake/agy",
      accounts,
      quotaKeepalive: { enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" },
    }),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async (id) => {
      refreshed.push(id);
      const acc = accounts.find((a) => a.id === id);
      if (acc) acc.checkedAt = new Date(clock).toISOString();
    },
    ensureAccountProfile: async () => {},
    notifyChange: () => {
      notifyCount += 1;
      // Simulate external listener re-triggering schedule() on change notification
      if (notifyCount < 10) void controller.schedule();
    },
  };

  controller = new QuotaKeepaliveController(service, { listModelsForAccount: async () => ["gemini-4-hydrogen-low"] }, {
    now: () => clock,
    sendPing: async () => ({ kind: "ok", conversationId: null }),
  });
  controller.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  // First schedule sets deferredEntries -> 1 notifyChange -> second schedule sees identical persisted slot -> 0 more notifies
  assert.equal(notifyCount, 1);

  // P2-9: runPass refreshes the stale active account (>30m) before computing the stagger plan
  await controller.runPass({ manual: false });
  assert.ok(refreshed.includes("stale"), `expected stale account to be refreshed, got ${JSON.stringify(refreshed)}`);

  controller.dispose();
});

test("production-wired notifyChange -> schedule() preserves due/released slots across late wake, anchor shift, failure backoff, auth lock, and reload", async (t) => {
  const HOUR = 60 * 60_000;
  const dir = makeTempDir(t);
  const staggerFile = path.join(dir, "keepalive-stagger.json");
  let clock = Date.parse("2027-01-03T12:00:00Z");
  let mmAnchorOffsetHours = 20;
  let gmAnchorOffsetHours = 55;
  let failMon = false;
  let monAuthBusy = false;
  let monActivated = false;

  const baseTime = Date.parse("2027-01-03T12:00:00Z");
  const nextFutureReset = (offsetHours) => {
    let t = baseTime + offsetHours * HOUR;
    while (t <= clock) t += 168 * HOUR;
    return new Date(t).toISOString();
  };

  const makeAccounts = () => [
    makeAccount({
      id: "mon",
      label: "MON",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          monActivated
            ? {
                id: "gemini-weekly",
                name: "Weekly",
                window: "weekly",
                remainingFraction: 1,
                // Rolling-looking reset 9s shy of 168h right after ping (tests persisted lastPingOkAt across reload!)
                resetTime: new Date(clock + 168 * HOUR - 9_000).toISOString(),
                disabled: false,
              }
            : { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "mm",
      label: "MM",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.9,
            resetTime: nextFutureReset(mmAnchorOffsetHours),
            disabled: false,
          },
        ]),
      ],
    }),
    makeAccount({
      id: "gm",
      label: "GM",
      checkedAt: new Date(clock).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.9,
            resetTime: nextFutureReset(gmAnchorOffsetHours),
            disabled: false,
          },
        ]),
      ],
    }),
  ];

  const pinged = [];
  let activeController = null;
  const service = {
    backgroundAccess: (id) => ({
      current: () => !(id === "mon" && monAuthBusy),
      run: (work) => (id === "mon" && monAuthBusy ? null : work()),
    }),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => ({
      agyPath: "/fake/agy",
      accounts: makeAccounts(),
      quotaKeepalive: { enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" },
    }),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async () => {},
    ensureAccountProfile: async () => {},
    // Wire notifyChange -> schedule() exactly like production index.ts!
    notifyChange: () => {
      if (activeController) void activeController.schedule().catch(() => undefined);
    },
  };
  const orchestrator = { listModelsForAccount: async () => ["gemini-4-hydrogen-low"] };

  const makeController = () => {
    const c = new QuotaKeepaliveController(service, orchestrator, {
      now: () => clock,
      staggerStatePath: staggerFile,
      sendPing: async (_agy, id) => {
        pinged.push({ id, at: clock });
        if (id === "mon" && failMon) return { kind: "error", detail: "transient", conversationId: null };
        monActivated = true;
        return { kind: "ok", conversationId: null };
      },
    });
    activeController = c;
    return c;
  };

  // Step 1: start() schedules MON into a deferred weekly slot and persists it
  const c1 = makeController();
  c1.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const initialDisk = JSON.parse(fs.readFileSync(staggerFile, "utf8"));
  const slotAt = initialDisk.slots["mon:gemini"].scheduledAt;
  assert.ok(slotAt > clock + 40 * HOUR, "expected MON weekly slot deferred into large gap");
  c1.dispose();

  // Step 2: Reload 10 minutes LATE + anchor shifted +6h + first ping FAILS -> must NOT re-defer by 168h!
  clock = slotAt + 10 * 60_000;
  gmAnchorOffsetHours += 6;
  failMon = true;
  const c2 = makeController();
  c2.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Calling schedule() again via start() must preserve MON as released (not push it back 168h)
  assert.equal(c2.status().deferred, undefined);
  const diskBeforePing = JSON.parse(fs.readFileSync(staggerFile, "utf8"));
  assert.ok(diskBeforePing.slots["mon:gemini"].scheduledAt <= clock);

  // First ping fails -> enters 5m backoff, slot MUST remain persisted
  const failRes = await c2.runPass({ manual: false });
  assert.equal(failRes.triggered, 0);
  assert.equal(pinged.length, 1);
  const diskDuringBackoff = JSON.parse(fs.readFileSync(staggerFile, "utf8"));
  assert.ok(diskDuringBackoff.slots["mon:gemini"].scheduledAt <= clock);

  // While sign-in/auth is busy on MON, computeNextWakeAt must sleep maxSleepMs instead of 2s spin and keep slot
  monAuthBusy = true;
  const authWake = c2.computeNextWakeAt(await service.state(), service.quotaKeepaliveSettings(), clock);
  assert.equal(authWake, clock + 15 * 60_000);
  monAuthBusy = false;

  // Step 3: After 5m backoff ends, MON retries immediately and SUCCEEDS (no 168h penalty!)
  clock += 6 * 60_000;
  failMon = false;
  await c2.schedule();
  assert.equal(c2.status().deferred, undefined);
  const okRes = await c2.runPass({ manual: false });
  assert.equal(okRes.triggered, 1);
  assert.equal(pinged.length, 2);
  c2.dispose();

  // Step 4: Reload immediately after ping; persisted lastPingOkAt prevents double-pinging a 9s-rolling reset!
  const c3 = makeController();
  const afterReloadRes = await c3.runPass({ manual: false });
  assert.equal(afterReloadRes.triggered, 0);
  assert.equal(pinged.length, 2);
  c3.dispose();

  // Step 5: Idempotency check on "near-now immediate activation" (the 23:14 MON regression):
  // when MON is selected immediately and YW is deferred, calling schedule() twice must keep MON immediate
  const staggerFile2 = path.join(dir, "keepalive-stagger-2.json");
  const base5h = Date.parse("2026-12-27T15:14:16Z");
  let c4;
  const fiveHourAccounts = [
    makeAccount({
      id: "mon",
      label: "MON",
      checkedAt: new Date(base5h).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.9, resetTime: new Date(base5h + 72 * HOUR).toISOString(), disabled: false },
          { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: new Date(base5h + 5 * HOUR - 1_000).toISOString(), disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "yw",
      label: "YW",
      checkedAt: new Date(base5h).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.9, resetTime: new Date(base5h + 72 * HOUR).toISOString(), disabled: false },
          { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: new Date(base5h + 5 * HOUR - 1_000).toISOString(), disabled: false },
        ]),
      ],
    }),
    makeAccount({
      id: "mm",
      label: "MM",
      checkedAt: new Date(base5h).toISOString(),
      quota: [
        makeGroup("Gemini Models", [
          { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.9, resetTime: new Date(base5h + 24 * HOUR).toISOString(), disabled: false },
          { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: new Date(base5h + 150 * 60_000).toISOString(), disabled: false },
        ]),
      ],
    }),
  ];
  const s4 = {
    backgroundAccess: () => backgroundAccess(),
    init: async () => {},
    agy: async () => "/fake/agy",
    state: async () => ({
      agyPath: "/fake/agy",
      accounts: fiveHourAccounts,
      quotaKeepalive: { enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" },
    }),
    quotaKeepaliveSettings: () => ({ enabled: true, pools: ["gemini"], autoClean: false, stagger: "all" }),
    refreshOne: async () => {},
    ensureAccountProfile: async () => {},
    notifyChange: () => {
      if (c4) void c4.schedule().catch(() => undefined);
    },
  };
  const pinged4 = [];
  c4 = new QuotaKeepaliveController(s4, orchestrator, {
    now: () => base5h,
    staggerStatePath: staggerFile2,
    sendPing: async (_agy, id) => {
      pinged4.push(id);
      return { kind: "ok", conversationId: null };
    },
  });
  c4.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await c4.schedule();
  // MON must remain immediate (not in deferred), YW deferred; pass immediately pings MON!
  assert.ok(!(c4.status().deferred ?? []).some((d) => d.accountId === "mon"));
  assert.ok((c4.status().deferred ?? []).some((d) => d.accountId === "yw"));
  const r4 = await c4.runPass({ manual: false });
  assert.equal(r4.triggered, 1);
  assert.deepEqual(pinged4, ["mon"]);
  c4.dispose();
});
