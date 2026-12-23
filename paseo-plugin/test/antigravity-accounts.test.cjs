require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "ag-accounts-"));
const previous = { ...process.env };
for (const name of ["HOME", "USERPROFILE", "DSH_HOME", "PASEO_HOME", "TMPDIR"]) {
  process.env[name] = path.join(isolated, name === "USERPROFILE" ? "HOME" : name);
  fs.mkdirSync(process.env[name], { recursive: true });
}
after(() => {
  for (const name of ["HOME", "USERPROFILE", "DSH_HOME", "PASEO_HOME", "TMPDIR"]) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
  fs.rmSync(isolated, { recursive: true, force: true });
});

const paths = require("../server/antigravity/paths.ts");
assert.equal(paths.REAL_HOME, process.env.HOME);
const { AccountService } = require("../server/antigravity/accounts.ts");
const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
const { ActiveEmailReader } = require("../server/antigravity/activeEmail.ts");
const { SignInManager } = require("../server/antigravity/signin.ts");
const { QuotaKeepaliveController } = require("../server/antigravity/keepalive.ts");
const { OrchestratorSettings } = require("../server/antigravity/orchestrator.ts");
const { probeAccount, sendKeepalivePing, redactDetail } = require("../server/antigravity/agy.ts");
const { ensureProfile } = require("../server/antigravity/profile.ts");
const id = "a11111111";
const quota = [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly",
  remainingFraction: 1, resetTime: null, disabled: false }] }];

function fixture(source) {
  const root = fs.mkdtempSync(path.join(isolated, "case-"));
  process.env.PASEO_HOME = path.join(root, "paseo");
  fs.mkdirSync(paths.profileCliDir(id), { recursive: true });
  const binary = path.join(root, "fake.cjs");
  fs.writeFileSync(binary, `#!${process.execPath}
    const fs = require("node:fs");
    const path = require("node:path");
    const log = process.argv[process.argv.indexOf("--log-file") + 1];
    const file = name => path.join(__dirname, name);
    ${source}
  `, { mode: 0o700 });
  return { root, binary, file: (name) => path.join(root, name) };
}

async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for test barrier");
    await delay(10);
  }
}

async function account(context, binary) {
  const service = new AccountService();
  context.after(() => service.dispose());
  await service.store.update((data) => data.accounts.push({ id, label: "Test", createdAt: new Date().toISOString() }));
  service.initialized = Promise.resolve();
  service.agy = async () => binary;
  service.ensureAccountProfile = async () => paths.profileHome(id);
  service.runtime.set(id, { status: "signed-in", checkedAt: new Date().toISOString(), quota, plan: null });
  return service;
}

const catalog = { listModelsForAccount: async () => ["gemini-test-low"] };

test("P2-11 failed sign-in write reaps a live CLI that closed stdin before dropping the login", async (context) => {
  const { file, binary } = fixture(`
    fs.closeSync(0);
    process.on("SIGTERM", () => setTimeout(() => {
      fs.writeFileSync(file("stopped"), "ok");
      process.exit(0);
    }, 40));
    fs.writeFileSync(log, "using file-based token storage");
    console.log("https://accounts.google.com/test?state=demo");
    setTimeout(() => process.exit(1), 5000);
  `);
  const manager = new SignInManager();
  const { loginId } = await manager.start(binary, id);
  const entry = manager.pending.get(loginId);
  context.after(async () => {
    if (manager.children.size) entry.child.kill("SIGKILL");
    await manager.cancelAll();
  });
  await assert.rejects(manager.submit(loginId, "bad\ninput"), /Invalid input/);
  assert.equal(manager.accountOf(loginId), id);
  await assert.rejects(manager.submit(loginId, "synthetic"), /no longer accepting input|Could not send/);
  assert.equal(manager.accountOf(loginId), undefined);
  assert.equal(manager.children.size, 0);
  assert.ok(fs.existsSync(file("stopped")));
  await manager.cancelAll();
});

const usageResponse = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: quota } } });

test("P2-12 system quota without a log email needs two fresh matching identities", async (context) => {
  const { file, binary } = fixture(`
    fs.writeFileSync(file("active"), "beta@example.test");
    console.log(${JSON.stringify(usageResponse)});
  `);
  const history = new AccountHistory(file("timeline.json"), []);
  const alpha = "alpha@example.test";
  const beta = "beta@example.test";
  let reads = 0;
  const reader = new ActiveEmailReader(async () => {
    reads++;
    return fs.readFileSync(file("active"), "utf8");
  });
  const service = new AccountService(history, reader);
  context.after(() => service.dispose());
  service.agy = async () => binary;
  service.initialized = Promise.resolve();
  await service.store.update((data) => { data.systemEmail = alpha; });
  fs.writeFileSync(file("active"), alpha);
  await service.syncUsageIdentity();
  const events = [];
  service.onStatusUpdated((event) => events.push(event));
  await service.refreshOne("default", { skipPlan: true });
  assert.equal(history.quotaFor(alpha), null);
  assert.equal(history.quotaFor(beta), null);
  assert.equal(service.runtime.get("default").quotaEmail, null);
  assert.equal(service.knownQuota("default"), null);
  assert.equal(events[0].quota, null);
  assert.equal(service.store.readonlyData().systemEmail, beta);
  assert.equal(reads, 3);
  await service.refreshOne("default", { skipPlan: true });
  assert.equal(reads, 5);
  assert.equal(history.quotaFor(alpha), null);
  assert.equal(history.quotaFor(beta)?.quota[0].name, quota[0].name);
  assert.equal(service.runtime.get("default").quotaEmail, beta);
});

test("P2-12 a verified quota never appears under the previous system email while the plan is pending", async (context) => {
  const { file, binary } = fixture(`
    if (process.argv.includes("/usage")) {
      fs.appendFileSync(log, "authenticated successfully as beta@example.test\\n");
      console.log(${JSON.stringify(usageResponse)});
    } else {
      fs.writeFileSync(file("plan"), "started");
      setTimeout(() => process.exit(1), 5000);
    }
  `);
  const history = new AccountHistory(file("timeline.json"), []);
  const service = new AccountService(history, new ActiveEmailReader(async () => "beta@example.test"));
  context.after(() => service.dispose());
  service.agy = async () => binary;
  service.initialized = Promise.resolve();
  await service.store.update((data) => { data.systemEmail = "alpha@example.test"; });
  service.runtime.set("default", { status: "signed-in", plan: { name: "old" }, quotaEmail: "alpha@example.test" });
  const pending = service.refreshOne("default", { forcePlan: true });
  await until(() => fs.existsSync(file("plan")));
  const system = service.cachedAccountsSnapshot().find((account) => account.id === "default");
  assert.equal(system.quota[0].name, quota[0].name);
  assert.equal(system.email, "beta@example.test");
  assert.equal(system.plan, null);
  await service.dispose();
  await pending;
});

for (const phase of ["usage", "plan", "identity"]) {
  test(`P2-13 dispose cancels and drains a running ${phase} CLI through close`, async (context) => {
    const { file, binary } = fixture(`
      if (${phase === "plan"} && process.argv.includes("/usage")) {
        console.log(${JSON.stringify(usageResponse)});
      } else {
        process.on("SIGTERM", () => setTimeout(() => {
          fs.writeFileSync(file("stopped"), "ok");
          process.exit(0);
        }, 40));
        fs.writeFileSync(file("started"), "ok");
        setTimeout(() => process.exit(1), 5000);
      }
    `);
    const service = await account(context, binary);
    const running = phase === "identity"
      ? service.changeProfileAuth(id, () => service.probeSystemIdentity())
      : service.refreshOne("default", { forcePlan: true });
    await until(() => fs.existsSync(file("started")));
    await service.dispose();
    assert.ok(fs.existsSync(file("stopped")));
    assert.equal(service.probing.size, 0);
    assert.equal(service.activeProbeSlots, 0);
    assert.equal(service.authOperations.size, 0);
    await running;
  });
}

test("P2-13 disposal waits for a pending account change before the final status flush", async (context) => {
  const service = await account(context, fixture("").binary);
  const update = service.store.update.bind(service.store);
  let release;
  context.mock.method(service.store, "update", async (change) => {
    await new Promise((resolve) => { release = resolve; });
    return update(change);
  });
  const signingOut = service.signOut(id);
  await until(() => Boolean(release));
  let closed = false;
  const closing = service.dispose().then(() => { closed = true; });
  const repeated = service.dispose();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    await assert.rejects(service.remove(id), /disposed/);
  } finally {
    release();
    await Promise.all([signingOut, closing, repeated]);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(paths.dataDir(), "status.json"), "utf8"));
  assert.equal(saved[id].status, "signed-out");
  assert.equal(service.authOperations.size, 0);
});

test("account disposal waits for a canceled background operation to release its writer", async (context) => {
  const service = await account(context, fixture("").binary);
  const access = service.backgroundAccess(id);
  let signal;
  let release;
  const running = access.run((active) => {
    signal = active;
    return new Promise((resolve) => { release = resolve; });
  });
  await until(() => Boolean(signal));
  let closed = false;
  const closing = service.dispose().then(() => { closed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, true);
  assert.equal(closed, false);
  assert.equal(await access.run(() => assert.fail("new writer after dispose")), null);
  release();
  await Promise.all([running, closing]);
  assert.equal(closed, true);
});

for (const operation of ["signOut", "remove"]) {
  test(`AG-ACC-01 ${operation} drains a late-writing keepalive before deleting the profile token`, async (context) => {
    const { file, binary } = fixture(`
      const token = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      const initial = fs.readFileSync(token);
      process.on("SIGTERM", () => setTimeout(() => {
        fs.writeFileSync(token, initial);
        fs.writeFileSync(file("wrote"), "ok");
        process.exit(0);
      }, 40));
      fs.writeFileSync(file("started"), "ok");
      const timer = setInterval(() => {
        if (!fs.existsSync(file("release"))) return;
        clearInterval(timer);
        fs.writeFileSync(token, initial);
      }, 10);
      setTimeout(() => process.exit(1), 5000).unref();
    `);
    const service = await account(context, binary);
    const token = path.join(paths.profileCliDir(id), "antigravity-oauth-token");
    fs.writeFileSync(token, "synthetic");
    const controller = new QuotaKeepaliveController(service, catalog);
    context.after(() => controller.dispose());
    const pass = controller.runNow({ accountId: id, pool: "gemini" });
    await until(() => fs.existsSync(file("started")));
    const changing = service[operation](id);
    assert.equal(await service.backgroundAccess(id).run(async () => "admitted"), null);
    await changing;
    fs.writeFileSync(file("release"), "ok");
    await pass;
    assert.ok(fs.existsSync(file("wrote")));
    assert.equal(fs.existsSync(token), false);
    if (operation === "signOut") assert.equal(service.knownStatus(id), "signed-out");
    else assert.equal(service.store.get(id) == null, true);
  });
}

test("AG-ACC-01 skips ping and catalog spawn after unsafe or changed identity", async (context) => {
  const { file, binary } = fixture('fs.writeFileSync(file("spawned"), "yes");');
  const service = await account(context, binary);
  let pings = 0;
  const controller = new QuotaKeepaliveController(service, {
    async listModelsForAccount() {
      service.memoryUnsafe.set(id, "isolated");
      return catalog.listModelsForAccount();
    },
  }, { sendPing: async () => { pings++; return { kind: "ok", conversationId: null }; } });
  context.after(() => controller.dispose());
  await controller.runNow({ accountId: id, pool: "gemini" });
  assert.equal(pings, 0);
  service.memoryUnsafe.clear();
  const access = service.backgroundAccess(id);
  service.hasSignInFile = async () => true;
  service.ensureAccountProfile = async () => { service.bumpEpoch(id); };
  assert.equal(await new OrchestratorSettings(service).listModelsForAccount(id, true), null);
  assert.equal(access.current(), false);
  assert.equal(fs.existsSync(file("spawned")), false);
});

test("AG-ACC-02 overlapping quota probes ignore keepalive and shared log rotation", async () => {
  const { file, binary } = fixture(`
    const email = process.argv.includes("/usage") ? (process.env.HOME === ${JSON.stringify(process.env.HOME)} ? "alpha" : "beta") : "ping";
    fs.appendFileSync(log, "authenticated successfully as " + email + "@example.test\\n");
    fs.writeFileSync(file(email), log);
    if (email === "ping") console.log(JSON.stringify({ status: "SUCCESS", response: "ok" }));
    else {
      const timer = setInterval(() => {
        if (!fs.existsSync(file("release"))) return;
        clearInterval(timer);
        console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
      }, 10);
    }
  `);
  const probes = Promise.all([probeAccount(binary, "default", 8000), probeAccount(binary, id, 8000)]);
  try {
    await until(() => fs.existsSync(file("alpha")) && fs.existsSync(file("beta")));
    await sendKeepalivePing(binary, "default", "fake");
    const logs = ["alpha", "beta", "ping"].map((name) => fs.readFileSync(file(name), "utf8"));
    assert.equal(new Set(logs).size, 3);
    fs.renameSync(logs[2], logs[2] + ".old");
    fs.writeFileSync(logs[2], "authenticated successfully as stale@example.test\n");
    fs.truncateSync(logs[2]);
  } finally {
    fs.writeFileSync(file("release"), "yes");
  }
  assert.deepEqual((await probes).map((result) => result.email), ["alpha@example.test", "beta@example.test"]);
  for (const name of ["alpha", "beta"]) assert.equal(fs.existsSync(fs.readFileSync(file(name), "utf8")), false);
});

test("AG-ACC-03 CLI and sign-in errors redact short, nested, escaped and mixed fields", async (context) => {
  const sensitive = "tiny!";
  const json = JSON.stringify({ error: "exchange failed", nested: [{ access_token: sensitive, refresh_token: `a\"${sensitive}` }] });
  const mixed = `failed: ${json} 'api_key': '${sensitive}' Authorization: Bearer ${sensitive} token="${sensitive}"`;
  for (const text of [json, mixed, `token='a\\'${sensitive}'`, JSON.stringify({ message: json }),
    `escaped: ${JSON.stringify(json)}`, `code=${sensitive}+/=%`]) {
    assert.equal(redactDetail(text).includes(sensitive), false);
  }
  const { binary } = fixture(`
    fs.writeFileSync(log, "using file-based token storage");
    console.log("https://accounts.google.com/test?state=demo");
    process.stdin.once("data", () => { console.error(${JSON.stringify(mixed)}); process.exit(1); });
  `);
  const manager = new SignInManager();
  context.after(() => manager.cancelAll());
  const started = await manager.start(binary, id);
  await assert.rejects(manager.submit(started.loginId, "synthetic"), (error) => {
    assert.equal(error.message.includes(sensitive), false);
    assert.equal(error.message, `Sign-in failed: ${redactDetail(mixed)}`);
    return true;
  });
});

test("AG-ACC-04 profile sync repairs same-size edits and atomic replacements while preserving global settings", async () => {
  fixture("");
  fs.mkdirSync(paths.REAL_CLI_DIR, { recursive: true });
  const settings = { model: "base", userPreference: true, orchestrator: { planner: "old", executor: "keep" } };
  fs.writeFileSync(paths.REAL_SETTINGS_FILE, JSON.stringify(settings));
  const target = path.join(paths.profileCliDir(id), "settings.json");
  const sync = () => ensureProfile(id, { planner: "new" });
  await sync();
  const original = fs.readFileSync(target, "utf8");
  assert.deepEqual(JSON.parse(original), { ...settings, orchestrator: { planner: "new", executor: "keep" } });
  fs.writeFileSync(target, original.replace("new", "old"));
  await sync();
  assert.equal(fs.readFileSync(target, "utf8"), original);
  fs.writeFileSync(target + ".tmp", original.replace("base", "edit"));
  fs.renameSync(target + ".tmp", target);
  await sync();
  assert.equal(fs.readFileSync(target, "utf8"), original);
});

for (const mode of ["cancelForAccount", "dispose", "deadline"]) {
  test(`AG-ACC-05 ${mode} between OAuth URL and storage confirmation leaves no child or pending sign-in`, async (context) => {
    const { file, binary } = fixture(`
      process.on("SIGTERM", () => { fs.writeFileSync(file("stopped"), "ok"); process.exit(0); });
      console.log("https://accounts.google.com/test?state=demo");
      setInterval(() => {}, 1000);
    `);
    const service = await account(context, binary);
    const manager = service.signIns;
    let expire;
    const originalTimeout = global.setTimeout;
    if (mode === "deadline") {
      context.mock.method(global, "setTimeout", (callback, ms, ...args) => {
        if (ms > 20000 && ms <= 22000 && !expire) expire = callback;
        return originalTimeout(callback, ms, ...args);
      });
    }
    let log;
    const read = fs.promises.readFile;
    context.mock.method(fs.promises, "readFile", async (name, ...args) => {
      if (String(name).includes("acp-login-")) log = name;
      return read(name, ...args);
    });
    const start = mode === "deadline" ? service.startSignIn(id) : manager.start(binary, id);
    const rejected = assert.rejects(start, mode === "deadline" ? /timed out/ : /cancelled/);
    await until(() => log !== undefined);
    assert.equal(manager.starting.size, 1);
    if (mode === "deadline") expire();
    else if (mode === "dispose") manager.cancelAll();
    else manager.cancelForAccount(id);
    fs.writeFileSync(log, "using file-based token storage");
    await rejected;
    await until(() => manager.starting.size === 0);
    assert.equal(manager.pending.size, 0);
    assert.ok(fs.existsSync(file("stopped")));
    assert.equal(fs.existsSync(log), false);
  });
}

test("AG-ACC-06 ordinary samples coalesce, switches and service disposal persist immediately", async (context) => {
  const { file } = fixture("");
  const target = file("timeline.json");
  const history = new AccountHistory(target, []);
  const service = new AccountService(history);
  context.after(() => service.dispose());
  const rename = fs.renameSync;
  let writes = 0;
  context.mock.method(fs, "renameSync", (source, destination) => {
    if (destination === target) writes++;
    return rename(source, destination);
  });
  const sample = (checkedAt, email = "alpha@example.test") => {
    history.refresh();
    history.record("default", email, checkedAt, { quota, plan: "Test", checkedAt });
    assert.equal(history.quotaFor(email)?.checkedAt, checkedAt);
  };
  const reopen = () => {
    const restored = new AccountHistory(target, []);
    restored.refresh();
    return restored;
  };
  for (let index = 1; index <= 12; index++) sample(index * 1000);
  assert.equal(writes, 1);
  await until(() => writes === 2);
  assert.equal(reopen().quotaFor("alpha@example.test").checkedAt, 12000);
  sample(13000);
  sample(14000, "beta@example.test");
  assert.equal(writes, 3);
  assert.equal(reopen().quotaFor("alpha@example.test").checkedAt, 13000);
  assert.equal(reopen().emailAt(14000), "beta@example.test");
  sample(15000, "beta@example.test");
  await service.dispose();
  assert.equal(writes, 4);
  assert.equal(reopen().quotaFor("beta@example.test").checkedAt, 15000);
  assert.equal(history.flushTimer, null);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  for (const invalid of ["{broken", '{"version":999}']) {
    fs.writeFileSync(target, invalid);
    const protectedHistory = reopen();
    protectedHistory.record("default", "alpha@example.test", 1000, { quota, plan: null, checkedAt: 1000 });
    protectedHistory.dispose();
    assert.equal(fs.readFileSync(target, "utf8"), invalid);
  }
});

test("AccountService reports per-account and batch refreshProgress across startRefreshOne and startRefreshAll", async (context) => {
  const { file, binary } = fixture(`
    if (process.argv.includes("--version")) {
      console.log("agy 1.5.0");
      process.exit(0);
    }
    const tag = process.env.HOME === ${JSON.stringify(process.env.HOME)} ? "default" : "profile";
    fs.writeFileSync(file("started-" + tag), "ok");
    const timer = setInterval(() => {
      if (!fs.existsSync(file("release-" + tag))) return;
      clearInterval(timer);
      console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
    }, 10);
    setTimeout(() => process.exit(1), 5000).unref();
  `);
  const service = await account(context, binary);
  fs.writeFileSync(path.join(paths.profileCliDir(id), "antigravity-oauth-token"), "synthetic");

  const observed = [];
  const stop = service.onChange(() => {
    observed.push(service.refreshProgress());
  });
  context.after(stop);

  // 1. Single-account async refresh tracks only that account and clears on finish.
  service.startRefreshOne(id, { skipPlan: true });
  let state = await service.state();
  assert.equal(state.refreshing, true);
  assert.equal(state.refreshProgress?.all, false);
  assert.deepEqual(state.refreshProgress?.activeAccountIds, [id]);
  assert.equal(state.refreshProgress?.completed, 0);
  assert.equal(state.refreshProgress?.total, 0);

  await until(() => fs.existsSync(file("started-profile")));
  fs.writeFileSync(file("release-profile"), "ok");
  await until(() => !service.isRefreshing());
  state = await service.state();
  assert.equal(state.refreshing, false);
  assert.deepEqual(state.refreshProgress?.activeAccountIds, []);

  // 2. Batch refreshAll tracks all/total/completed/activeAccountIds step by step.
  fs.rmSync(file("started-profile"), { force: true });
  fs.rmSync(file("release-profile"), { force: true });
  observed.length = 0;

  service.startRefreshAll({ forcePlan: false });
  state = await service.state();
  assert.equal(state.refreshing, true);
  assert.equal(state.refreshProgress?.all, true);
  assert.equal(state.refreshProgress?.total, 2);

  await until(() => fs.existsSync(file("started-default")) && fs.existsSync(file("started-profile")));
  state = await service.state();
  assert.equal(state.refreshProgress?.all, true);
  assert.deepEqual([...(state.refreshProgress?.activeAccountIds ?? [])].sort(), [id, "default"].sort());

  fs.writeFileSync(file("release-default"), "ok");
  await until(() => service.refreshProgress().completed === 1);
  state = await service.state();
  assert.equal(state.refreshProgress?.all, true);
  assert.equal(state.refreshProgress?.completed, 1);
  assert.equal(state.refreshProgress?.total, 2);
  assert.deepEqual(state.refreshProgress?.activeAccountIds, [id]);

  fs.writeFileSync(file("release-profile"), "ok");
  await until(() => !service.isRefreshing());
  state = await service.state();
  assert.equal(state.refreshing, false);
  assert.equal(state.refreshProgress?.all, false);
  assert.equal(state.refreshProgress?.completed, 0);
  assert.equal(state.refreshProgress?.total, 0);
  assert.deepEqual(state.refreshProgress?.activeAccountIds, []);
  assert.ok(observed.some((item) => item.all && item.completed === 1 && item.total === 2));
});
