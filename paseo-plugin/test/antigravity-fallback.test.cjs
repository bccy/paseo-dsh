require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const { FallbackController } = require("../server/antigravity/fallback.ts");
const { PendingSwitches, switchAgentAccount } = require("../server/antigravity/hooks.ts");
const { AccountService, profileCliDir, registerAntigravityServer } = require("../server/antigravity/index.ts");
const {
  ACCOUNT_METADATA_KEY, PENDING_ACCOUNT_METADATA_KEY, RUNTIME_ACCOUNT_METADATA_KEY,
  accountIdFromMetadata, accountRemovalPreviewRpc, cancelPendingSwitchRpc, pendingSwitchFromMetadata, runtimeAccountFromMetadata,
  switchAgentAccountRpc,
} = require("../shared/antigravity/contracts.ts");

function fixture(context) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = {
    id: "sample", provider: "antigravity", model: "fixture", status: "idle",
    metadata: { [ACCOUNT_METADATA_KEY]: "first" },
  };
  const pending = new PendingSwitches();
  const writes = [];
  const notes = [];
  const sent = [];
  const handle = {
    refresh: async () => ({ agent: structuredClone(agent) }),
    setMetadata: async (patch) => {
      writes.push(patch);
      Object.assign(agent.metadata, patch);
    },
    reload: async () => {},
    send: async (text) => sent.push([agent.metadata[ACCOUNT_METADATA_KEY], text]),
    timeline: { append: async ({ data }) => notes.push(data) },
  };
  const paseo = { agents: { ref: () => handle } };
  const service = {
    init: async () => {},
    onStatusUpdated: () => () => {},
    notifyChange: () => {},
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" }),
    refreshOne: async () => {},
    knownStatus: () => "signed-in",
    knownQuota: () => null,
    labelOf: (id) => id,
    requireAccount: (id) => ({ id }),
    quotaFor: async () => ({ status: "signed-in" }),
    state: async () => ({
      accounts: ["first", "second", "third"].map((id) => ({
        id, label: id, kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true,
      })),
    }),
  };
  const controller = new FallbackController(service, pending);
  const hooks = new Map();
  const remove = controller.register({ addHook(name, handler) { hooks.set(name, handler); return () => {}; } });
  context.after(() => { remove(); controller.dispose(); });
  const run = (name, turnId, outcome) => hooks.get(name)({ agent: structuredClone(agent), turnId, outcome }, { paseo });
  const fail = (message = "503 unavailable") => run("agent.turn.after", "failed", { kind: "failed", error: { message } });
  const redirect = (target = "second") =>
    controller.redirectForOpen(paseo, agent.id, "first", "low-quota", true, agent.model, target);
  const tick = async (ms) => { context.mock.timers.tick(ms); await settle(); };
  return { agent, handle, paseo, service, controller, pending, writes, notes, sent, run, fail, redirect, tick };
}

async function openRedirect(context, staged = false) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const previousHome = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "fallback-open-"));
  process.env.PASEO_HOME = home;
  context.mock.method(AccountService.prototype, "init", async () => {});
  const hooks = [];
  const requests = new Map();
  const server = registerAntigravityServer({
    addHook(name, handler) { hooks.push({ name, handler }); return () => {}; },
    handle(contract, handler) { requests.set(contract, handler); return () => {}; },
  }, { registerOpenBefore: true, detectPresence: async () => ({ agyInstalled: false, hasAntigravityAccounts: false }) });
  context.after(async () => {
    await server.dispose();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const first = "a00000001";
  const second = "a00000002";
  const third = "a00000003";
  const accounts = [first, second, third].map((id) => ({
    id, label: id, kind: "profile", status: id === first ? "signed-out" : "signed-in", usable: true, fallbackEnabled: true,
  }));
  const account = (id) => accounts.find((entry) => entry.id === id);
  const refreshes = [];
  Object.assign(server.service, {
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" }),
    state: async () => ({ accounts }),
    knownQuota: () => null, knownStatus: (id) => account(id).status,
    requireAccount: account, labelOf: (id) => id, hasSignInFile: async () => true,
    quotaFor: async (id) => account(id), ensureAccountProfile: async () => {},
    refreshOne: async (id) => refreshes.push(id), syncUsageIdentity: async () => {},
    savedFiles: async () => ({ items: [], folder: "fixture" }),
  });
  server.service.store.get = account;
  const agent = {
    id: "sample", provider: "antigravity", model: null, status: "idle",
    metadata: { [ACCOUNT_METADATA_KEY]: first }, persistence: { conversationId: randomUUID() },
  };
  const attributed = [];
  server.stats.recordConversationAccount = (_conversation, id) => attributed.push(id);
  const notes = [];
  const reloads = [];
  const handle = {
    refresh: async () => ({ agent: structuredClone(agent) }),
    setMetadata: async (patch) => Object.assign(agent.metadata, structuredClone(patch)),
    reload: async () => reloads.push(agent.metadata[ACCOUNT_METADATA_KEY]),
    timeline: { append: async ({ data }) => notes.push(data) },
  };
  const ctx = { paseo: { agents: {
    ref: () => handle, list: async () => ({ entries: [{ agent: structuredClone(agent) }] }),
  } } };
  const run = async (name, event) => {
    let result;
    for (const hook of hooks.filter((entry) => entry.name === name)) result = await hook.handler(structuredClone(event), ctx);
    return result;
  };
  const rpc = async (contract, input) => contract.output.parse(await requests.get(contract)(contract.input.parse(input), ctx));
  const tick = async (ms) => { context.mock.timers.tick(ms); await settle(); };
  if (staged) {
    const refresh = handle.refresh;
    let reads = 0;
    handle.refresh = async () => ++reads === 1 ? refresh() : null;
    await assert.rejects(rpc(switchAgentAccountRpc, { agentId: agent.id, accountId: third }), /unconfirmed/);
    assert.equal(reads, 3);
    handle.refresh = refresh;
    assert.equal(accountIdFromMetadata(agent.metadata), first);
    assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], third);
    assert.deepEqual(reloads, []);
  }
  const opened = await run("agent.open.before", { request: {
    agentId: agent.id, provider: agent.provider, purpose: "interactive", reason: "resume", metadata: agent.metadata, env: {},
  } });
  assert.equal(opened.env.ANTIGRAVITY_HOME, profileCliDir(second));
  if (staged) {
    const preview = await rpc(accountRemovalPreviewRpc, { accountId: second });
    assert.deepEqual(preview.activeAgents.map((entry) => entry.id), [agent.id]);
  }
  const turnId = "busy";
  agent.activeTurn = { turnId };
  await run("agent.turn.before", { agent, turnId });
  await settle();
  assert.deepEqual(attributed, [second, second]);
  attributed.length = 0;
  const finish = async () => {
    agent.activeTurn = null;
    const completed = run("agent.turn.after", { agent, turnId, outcome: { kind: "canceled" } });
    await settle();
    await tick(500);
    await completed;
    await tick(15_000);
  };
  return { first, second, third, agent, rpc, tick, finish, notes, attributed, refreshes, reloads, run, account };
}

for (const action of ["close", "reopen"]) {
  test(`P2-16 ${action} invalidates the old delayed redirect and its runtime protection`, async (context) => {
    const { agent, first, second, rpc, tick, notes, run, account } = await openRedirect(context, true);
    agent.activeTurn = null;
    if (action === "close") await run("agent.close.after", { agent });
    else {
      account(first).status = "signed-in";
      const opened = await run("agent.open.before", { request: {
        agentId: agent.id, provider: agent.provider, purpose: "interactive", reason: "resume", metadata: agent.metadata, env: {},
      } });
      assert.equal(opened.env.ANTIGRAVITY_HOME, profileCliDir(first));
    }
    await tick(1500);
    assert.equal(accountIdFromMetadata(agent.metadata), first);
    assert.deepEqual((await rpc(accountRemovalPreviewRpc, { accountId: second })).activeAgents, []);
    assert.deepEqual(notes, []);
  });
}

test("P2-16 staged migration followed by resume on B preserves B after queue and cancellation", async (context) => {
  const { agent, second, third, rpc, tick, finish, attributed, refreshes, reloads } = await openRedirect(context, true);
  const agentId = agent.id;
  assert.equal((await rpc(switchAgentAccountRpc, { agentId, accountId: third })).result, "scheduled");
  assert.equal(pendingSwitchFromMetadata(agent.metadata).accountId, third);
  assert.deepEqual(await rpc(cancelPendingSwitchRpc, { agentId }), { cancelled: true });
  await tick(1500);
  assert.equal(accountIdFromMetadata(agent.metadata), second);
  assert.equal(pendingSwitchFromMetadata(agent.metadata), null);
  const preview = await rpc(accountRemovalPreviewRpc, { accountId: second });
  assert.deepEqual(preview.activeAgents.map((entry) => entry.id), [agent.id]);
  await finish();
  assert.deepEqual(attributed, [second, second]);
  assert.deepEqual(refreshes, [second]);
  assert.deepEqual(reloads, []);
});

test("P2-16 integrated redirect commits the backup once without manual intervention", async (context) => {
  const { agent, second, tick, notes, reloads } = await openRedirect(context);
  await tick(1500);
  assert.equal(accountIdFromMetadata(agent.metadata), second);
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], second);
  assert.deepEqual(notes.map(({ to }) => to), [second]);
  assert.deepEqual(reloads, []);
});

for (const action of ["cancel before timer", "cancel after timer", "apply after turn"]) {
  test(`P2-16 integrated redirect preserves runtime B while C is queued (${action})`, async (context) => {
    const { first, second, third, agent, rpc, tick, finish, attributed, refreshes, reloads } = await openRedirect(context);
    const agentId = agent.id;
    const queued = await rpc(switchAgentAccountRpc, { agentId, accountId: third, when: "after-turn" });
    assert.equal(queued.result, "scheduled");
    const ticket = pendingSwitchFromMetadata(agent.metadata);
    assert.equal(ticket.accountId, third);
    assert.equal(ticket.source, "user");
    if (action !== "cancel before timer") await tick(1500);
    assert.deepEqual(pendingSwitchFromMetadata(agent.metadata), ticket);
    assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], first);
    const active = accountIdFromMetadata(agent.metadata);
    const cancel = action !== "apply after turn";
    if (cancel) {
      assert.deepEqual(await rpc(cancelPendingSwitchRpc, { agentId }), { cancelled: true });
      if (action === "cancel before timer") await tick(1500);
      assert.equal(pendingSwitchFromMetadata(agent.metadata), null);
      assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], first);
      assert.equal(accountIdFromMetadata(agent.metadata), second);
      assert.equal(runtimeAccountFromMetadata(agent.metadata).forAccount, first);
    }
    assert.equal(active, second);
    await finish();
    assert.equal(accountIdFromMetadata(agent.metadata), cancel ? second : third);
    assert.equal(pendingSwitchFromMetadata(agent.metadata), null);
    assert.deepEqual(reloads, cancel ? [] : [third]);
    assert.deepEqual(attributed, [second, second]);
    assert.deepEqual(refreshes, [second]);
  });
}

test("P2-16 delayed open preserves a real after-turn manual request and its ticket", async (context) => {
  const { agent, pending, paseo, service, redirect, tick, writes, notes } = fixture(context);
  assert.equal(await redirect(), "second");
  agent.activeTurn = { turnId: "busy" };
  const outcome = await switchAgentAccount(paseo, service, pending, {
    agentId: agent.id, accountId: "third", when: "after-turn", manual: true,
  });
  assert.equal(outcome.result, "scheduled");
  const ticket = pending.queued(agent.id);
  await tick(1500);
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
  assert.deepEqual(agent.metadata[PENDING_ACCOUNT_METADATA_KEY], {
    accountId: "third", source: "user", requestId: ticket.requestId,
  });
  assert.equal(pending.queued(agent.id), ticket);
  assert.equal(writes.length, 1);
  assert.deepEqual(notes, []);
});

test("P2-16 redirect waits for the switch lock and sees a persisted-only request", async (context) => {
  const { agent, pending, handle, redirect, tick, writes, notes } = fixture(context);
  const refresh = context.mock.method(handle, "refresh");
  await redirect();
  await pending.withAgentLock(agent.id, async () => {
    await tick(1500);
    assert.equal(refresh.mock.callCount(), 0);
    agent.metadata[PENDING_ACCOUNT_METADATA_KEY] = "third";
  });
  await settle();
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(notes, []);
});

test("P2-16 manual switch starting during redirect refresh wins before its ticket is written", async (context) => {
  const { agent, pending, handle, paseo, service, redirect, tick, writes, notes } = fixture(context);
  const refresh = handle.refresh;
  let manual;
  handle.refresh = async () => {
    handle.refresh = refresh;
    const snapshot = await refresh();
    manual = switchAgentAccount(paseo, service, pending, {
      agentId: agent.id, accountId: "third", when: "after-turn", manual: true,
    });
    return snapshot;
  };
  await redirect();
  agent.activeTurn = { turnId: "busy" };
  await tick(1500);
  assert.equal((await manual).result, "scheduled");
  assert.equal(writes.length, 1);
  assert.equal(agent.metadata[PENDING_ACCOUNT_METADATA_KEY].accountId, "third");
  assert.equal(pending.queued(agent.id).expectedCurrentAccountId, "first");
  assert.deepEqual(notes, []);
});

for (const phase of ["timer", "refresh"]) {
  test(`P2-16 cancelAgent invalidates the redirect during ${phase}`, async (context) => {
    const { controller, agent, handle, redirect, tick, writes, notes } = fixture(context);
    await redirect();
    const cancel = () => controller.cancelAgent(agent.id);
    if (phase === "timer") cancel();
    else handle.refresh = async () => { cancel(); return { agent }; };
    await tick(1500);
    assert.deepEqual(writes, []);
    assert.deepEqual(notes, []);
  });
}

test("P2-16 only the latest open commits when an older refresh is in flight", async (context) => {
  const { handle, redirect, tick, writes, notes } = fixture(context);
  const refresh = handle.refresh;
  handle.refresh = async () => {
    handle.refresh = refresh;
    await redirect("third");
    return refresh();
  };
  await redirect();
  await tick(1500);
  assert.deepEqual(writes, []);
  await tick(1500);
  assert.deepEqual(writes, [{ [ACCOUNT_METADATA_KEY]: "third" }]);
  assert.deepEqual(notes.map(({ to }) => to), ["third"]);
});

for (const [change, mutate] of Object.entries({
  provider: (agent) => { agent.provider = "other"; },
  profile: (agent) => { agent.provider += "/alternate"; },
  model: (agent) => { agent.model = "alternate"; },
  account: (agent) => { agent.metadata[ACCOUNT_METADATA_KEY] = "third"; },
  runtime: (agent) => { agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY] = { forAccount: "first", accountId: "third" }; },
  pending: (agent) => { agent.metadata[PENDING_ACCOUNT_METADATA_KEY] = "third"; },
  active: (agent) => { agent.activeTurn = { turnId: "next" }; },
  queued: (agent) => { agent.nextTurnPending = true; },
})) {
  test(`P2-17 automatic retry rechecks ${change} before delivery`, async (context) => {
    const { agent, controller, fail, notes, sent, tick } = fixture(context);
    await fail();
    assert.equal(notes[0].event, "retry");
    mutate(agent);
    await tick(5000);
    assert.deepEqual(sent, []);
    assert.equal(controller.chains.has(agent.id), false);
  });
}

for (const hook of ["agent.turn.before", "agent.turn.after"]) {
  test(`P2-17 ${hook} on another provider clears the old chain even if switched back`, async (context) => {
    const { agent, controller, fail, run, sent, tick } = fixture(context);
    await fail();
    const original = agent.provider;
    agent.provider = "other";
    await run(hook, "foreign", { kind: "completed" });
    agent.provider = original;
    await tick(5000);
    assert.deepEqual(sent, []);
    assert.equal(controller.chains.has(agent.id), false);
    assert.equal(controller.retryTimers.has(agent.id), false);
  });
}

test("P2-17 a new turn during retry refresh invalidates even an idle snapshot", async (context) => {
  const { handle, fail, run, sent, tick } = fixture(context);
  await fail();
  const refresh = handle.refresh;
  handle.refresh = async () => {
    const snapshot = await refresh();
    await run("agent.turn.before", "next");
    return snapshot;
  };
  await tick(5000);
  assert.deepEqual(sent, []);
});

test("P2-17 stale retry refresh cannot discard the new turn's own retry", async (context) => {
  const { handle, fail, run, sent, tick, notes } = fixture(context);
  await fail();
  const refresh = handle.refresh;
  handle.refresh = async () => {
    handle.refresh = refresh;
    const snapshot = await refresh();
    await run("agent.turn.before", "next");
    await run("agent.turn.after", "next", { kind: "failed", error: { message: "503 unavailable" } });
    return snapshot;
  };
  await tick(5000);
  assert.deepEqual(sent, []);
  assert.deepEqual(notes.map(({ attempt }) => attempt), [1, 1]);
  await tick(5000);
  assert.deepEqual(sent, [["first", "Continue."]]);
});

test("P2-17 a retry waiting on the account lock sees a newly queued manual switch", async (context) => {
  const { agent, pending, fail, tick, sent } = fixture(context);
  await fail();
  await pending.withAgentLock(agent.id, async () => {
    await tick(5000);
    pending.set(agent.id, "third");
  });
  await settle();
  assert.deepEqual(sent, []);
});

test("P2-17 a model change before the first refresh cannot retarget the retry", async (context) => {
  const { agent, fail, sent, tick } = fixture(context);
  const failure = fail();
  agent.model = "alternate";
  await failure;
  await tick(5000);
  assert.deepEqual(sent, []);
});

test("P2-17 an unchanged failed turn resumes once on its own account", async (context) => {
  const { fail, sent, tick } = fixture(context);
  await fail();
  await tick(4999);
  assert.deepEqual(sent, []);
  await tick(1);
  assert.deepEqual(sent, [["first", "Continue."]]);
});

for (const changed of [false, true]) {
  test(`P2-17 immediate resume requires the selected backup after reload (changed=${changed})`, async (context) => {
    const { agent, fail, handle, notes, sent } = fixture(context);
    if (changed) handle.reload = async () => { agent.metadata[ACCOUNT_METADATA_KEY] = "third"; };
    await fail("429 quota exceeded");
    assert.equal(notes[0].to, "second");
    assert.deepEqual(sent, changed ? [] : [["second", "Continue."]]);
  });
}

test("redirectForOpen retries when newly created agent has not registered yet and commits once available", async (context) => {
  const { agent, handle, redirect, tick, writes, notes } = fixture(context);
  const originalRefresh = handle.refresh;
  let calls = 0;
  handle.refresh = async () => {
    calls += 1;
    if (calls <= 2) return null;
    return originalRefresh();
  };
  assert.equal(await redirect("second"), "second");
  await tick(1500);
  assert.equal(calls, 1);
  assert.deepEqual(writes, []);
  await tick(1500);
  assert.equal(calls, 2);
  assert.deepEqual(writes, []);
  await tick(2000);
  assert.equal(calls, 3);
  assert.deepEqual(writes, [{ [ACCOUNT_METADATA_KEY]: "second" }]);
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "second");
  assert.deepEqual(notes.map(({ to }) => to), ["second"]);
});

test("redirectForOpen waiting for registration flushes immediately on agent.turn.before and honors cancelAgent", async (context) => {
  const { agent, controller, handle, redirect, run, tick, writes, notes } = fixture(context);
  const originalRefresh = handle.refresh;
  let registered = false;
  handle.refresh = async () => (registered ? originalRefresh() : null);
  assert.equal(await redirect("second"), "second");
  await tick(1500);
  assert.deepEqual(writes, []);
  registered = true;
  await run("agent.turn.before", "turn-1");
  await settle();
  assert.deepEqual(writes, [{ [ACCOUNT_METADATA_KEY]: "second" }]);
  assert.deepEqual(notes.map(({ to }) => to), ["second"]);

  // Verify cancelAgent clears an in-progress retry wait without writing.
  agent.metadata[ACCOUNT_METADATA_KEY] = "first";
  writes.length = 0;
  notes.length = 0;
  registered = false;
  assert.equal(await redirect("third"), "third");
  await tick(1500);
  registered = true;
  controller.cancelAgent(agent.id);
  await tick(10_000);
  assert.deepEqual(writes, []);
  assert.deepEqual(notes, []);
});

test("redirectForOpen accepts thinking-suffix model normalization but rejects real model changes", async (context) => {
  const { agent, controller, paseo, tick, writes, notes } = fixture(context);
  agent.model = "gemini-4-neon";
  assert.equal(
    await controller.redirectForOpen(paseo, agent.id, "first", "low-quota", true, "gemini-4-neon-high", "second"),
    "second",
  );
  await tick(1500);
  assert.deepEqual(writes, [{ [ACCOUNT_METADATA_KEY]: "second" }]);
  assert.deepEqual(notes.map(({ to }) => to), ["second"]);

  // Real model change (different family) must still abort the delayed metadata write.
  agent.metadata[ACCOUNT_METADATA_KEY] = "first";
  agent.model = "claude-sonnet-4-6";
  writes.length = 0;
  notes.length = 0;
  assert.equal(
    await controller.redirectForOpen(paseo, agent.id, "first", "low-quota", true, "gemini-4-neon-high", "third"),
    "third",
  );
  await tick(1500);
  assert.deepEqual(writes, []);
  assert.deepEqual(notes, []);
});

test("auto-switch paths trigger non-blocking post-switch quota refreshes for both profile and system accounts", async (context) => {
  const { agent, controller, pending, paseo, service, fail, redirect, tick } = fixture(context);
  const quotaCalls = [];
  const refreshCalls = [];
  service.requireAccount = (id) => (id === "default" ? null : { id });
  service.quotaFor = async (id, maxAgeMs, options) => {
    quotaCalls.push({ id, maxAgeMs, options });
    return { status: "signed-in" };
  };
  service.refreshOne = async (id, options) => {
    refreshCalls.push({ id, options });
  };
  service.fallbackSettings = () => ({ enabled: true, retries: 0, strategy: "order" });
  service.state = async () => ({
    accounts: [
      { id: "first", label: "first", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
      { id: "default", label: "Ultra", kind: "system", status: "signed-in", usable: true, fallbackEnabled: true },
      { id: "second", label: "second", kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true },
    ],
  });

  // 1. Failover to SYSTEM_ACCOUNT_ID ("default") refreshes both the failed account (without 10s cap in inline mode)
  //    and the newly active system account via quotaFor(id, 120_000, { skipPlan: true }).
  await fail("⚠ Individual quota reached. Resets in 30m.");
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "default");
  assert.deepEqual(refreshCalls, [{ id: "first", options: { skipPlan: true } }]);
  assert.deepEqual(quotaCalls, [{ id: "default", maxAgeMs: 120_000, options: { skipPlan: true } }]);

  // 2. redirectForOpen (low-quota) refreshes only the target account once metadata is committed.
  quotaCalls.length = 0;
  agent.metadata[ACCOUNT_METADATA_KEY] = "first";
  assert.equal(await redirect("second"), "second");
  await tick(1500);
  assert.deepEqual(quotaCalls, [{ id: "second", maxAgeMs: 120_000, options: { skipPlan: true } }]);

  // 3. redirectForOpen (auth / signed-out) also refreshes target only.
  quotaCalls.length = 0;
  agent.metadata[ACCOUNT_METADATA_KEY] = "first";
  assert.equal(await controller.redirectForOpen(paseo, agent.id, "first", "auth", true, agent.model, "second"), "second");
  await tick(1500);
  assert.deepEqual(quotaCalls, [{ id: "second", maxAgeMs: 120_000, options: { skipPlan: true } }]);

  // 4. Aborted / unchanged switchAgentAccount does not trigger a spurious post-switch refresh.
  quotaCalls.length = 0;
  agent.metadata[ACCOUNT_METADATA_KEY] = "second";
  const unchanged = await switchAgentAccount(paseo, service, pending, {
    agentId: agent.id,
    accountId: "second",
    when: "now",
    manual: true,
  });
  assert.equal(unchanged.result, "unchanged");
  assert.deepEqual(quotaCalls, []);
});
