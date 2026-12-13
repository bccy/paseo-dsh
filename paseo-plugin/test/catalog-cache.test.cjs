// The catalog cache must follow everything that shapes DSH's catalog while
// respecting this branch's resident shared-child architecture:
// - unified full fingerprint (command/version, profile, env, home patch,
//   stat-only credentials, profile files, shared bridge directory);
// - idle shared child is safely retired when inputs change, while a shared
//   child serving active sessions is never killed and never poisons the new
//   fingerprint's cache;
// - mid-probe edits re-probe once from the new state and return uncached if
//   inputs keep moving instead of failing the read;
// - close() aborts in-flight probes without publishing a catalog or leaking ports.
require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createDshProvider } = require("../server/provider.ts");
const {
  catalogCachePath,
  catalogFingerprint,
  readCatalogCache,
  writeCatalogCache,
} = require("../server/catalog-cache.ts");
const { BRIDGE_PACKAGE_NAME } = require("../server/bridge-assets.ts");
const { PROVIDER_CAPABILITIES, ProviderEventSchema } = require("@getpaseo/plugin/server/provider");

// A fake DSH that snapshots `cordis.patch.yml` AT PROCESS STARTUP — just like
// real DSH loads Cordis config once at boot — so only a restarted/fresh process
// sees profile edits. A `delay` file in `$DSH_HOME` holds `paseo/catalog` back
// without being part of the catalog fingerprint.
function fixtureCli(log, activeLog) {
  return `#!${process.execPath}
if (process.argv.includes("--version")) {
  process.stdout.write("0.2.1-fixture\\n");
  process.exit(0);
}
const fs = require("node:fs");
const path = require("node:path");
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const profile = process.argv[process.argv.indexOf("--profile") + 1] || "paseo";
const patchPath = path.join(process.env.DSH_HOME, "profiles", profile, "cordis.patch.yml");
const bootSpec = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8").trim() : "Alpha|low,medium";
const hasSwitch = bootSpec.startsWith("- id: demo");
let enabled = bootSpec.includes("active: true");
const [bootLabel, bootEffortsRaw] = (hasSwitch ? "Alpha|low" : bootSpec).split("|");
const bootEfforts = (bootEffortsRaw || "low").split(",").filter(Boolean);
const routeModel = process.env.FIXTURE_ROUTE_MODEL || "model";
const portFile = path.join(process.env.DSH_HOME, "listen-port");
if (fs.existsSync(portFile)) {
  const listener = require("node:net").createServer();
  listener.listen(Number(fs.readFileSync(portFile, "utf8")), "127.0.0.1", () => {
    fs.writeFileSync(portFile, String(listener.address().port));
  });
}

fs.appendFileSync(${JSON.stringify(activeLog)}, JSON.stringify({ event: "start", pid: process.pid }) + "\\n");
const markExit = () => {
  try {
    fs.appendFileSync(${JSON.stringify(activeLog)}, JSON.stringify({ event: "exit", pid: process.pid }) + "\\n");
  } catch {}
};
process.on("SIGTERM", () => { markExit(); process.exit(0); });
process.on("exit", markExit);

require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (!r.method) return;
  fs.appendFileSync(
    ${JSON.stringify(log)},
    JSON.stringify({ pid: process.pid, cwd: process.cwd(), home: process.env.DSH_HOME, profile, method: r.method, params: r.params }) + "\\n",
  );
  const answer = (result) => send({ jsonrpc: "2.0", id: r.id, result });
  if (r.method === "paseo/catalog") {
    const delayFile = path.join(process.env.DSH_HOME, "delay");
    const delay = fs.existsSync(delayFile) ? Number(fs.readFileSync(delayFile, "utf8")) : 0;
    const model = {
      provider: "fixture",
      id: routeModel,
      name: bootLabel,
      reasoning: {
        defaultEffort: bootEfforts[0] || "low",
        efforts: bootEfforts.map((id) => ({ id, name: id })),
      },
    };
    const payload = {
      providers: [{ id: "fixture", name: "Fixture" }],
      models: fs.existsSync(path.join(process.env.DSH_HOME, "not-ready")) ? [] : [model],
      defaultProvider: "fixture",
      defaultModel: routeModel,
      planMode: process.env.FIXTURE_PLAN !== "off",
    };
    if (delay > 0) return setTimeout(() => answer(payload), delay);
    return answer(payload);
  }
  if (r.method === "paseo/config/set") {
    return answer({
      provider: r.params?.provider ?? "fixture",
      model: r.params?.model ?? "model",
      reasoningEffort: r.params?.reasoningEffort ?? null,
    });
  }
  if (r.method === "paseo/commands") return answer({ available: true, commands: [] });
  if (r.method === "session/close") return answer({ closed: true });
  if (r.method === "paseo/sessions") return answer({ available: true, sessions: [{ sessionId: "same-id" }] });
  if (r.method === "paseo/archive" || r.method === "paseo/unarchive") return answer({ available: true });
  if (r.method === "paseo/subagents" && process.env.FIXTURE_CHILD) {
    return answer({ available: true, subagents: [
      { sessionId: "child-id", parentSessionId: r.params.sessionId, mode: "continuable", label: "Child" },
    ] });
  }
  if (r.method === "paseo/history") return answer({ available: true, events: [] });
  if (r.method === "paseo/permission/get") return answer({ available: false });
  if (r.method === "paseo/presets") return answer({ available: false });
  if (r.method === "paseo/settings/list" && hasSwitch) {
    return answer({ available: true, items: [
      { ns: "demo", moduleName: "fixture-switch", field: { path: ["active"], value: enabled, revision: 1 } },
    ] });
  }
  if (r.method === "paseo/settings/set" && hasSwitch) {
    const text = fs.readFileSync(patchPath, "utf8");
    enabled = r.params.value;
    fs.writeFileSync(patchPath, text.replace(/active: (true|false)/, "active: " + enabled));
    if (text.includes("# conflict")) return answer({ ok: false, error: { code: "conflict", message: "stale" } });
    const field = { path: ["active"], value: enabled, revision: 2 };
    if (text.includes("# mismatch")) field.path = ["other"];
    return answer({ ok: true, ns: "demo", field });
  }
  if (r.method === "paseo/settings/list") return answer({ available: false, items: [] });
  answer({});
  if (r.method === "shutdown") {
    markExit();
    process.exit(0);
  }
});
`;
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-catalog-")));
  const home = path.join(root, "home");
  const profileDir = path.join(home, "profiles", "paseo");
  const patch = path.join(profileDir, "cordis.patch.yml");
  const homePatch = path.join(home, "cordis.patch.yml");
  const credentials = path.join(home, ".credentials.yaml");
  const sharedBridgeDir = path.join(home, "profiles", "node_modules", BRIDGE_PACKAGE_NAME);
  const workspace = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(sharedBridgeDir, { recursive: true });
  fs.writeFileSync(patch, "Alpha|low,medium");
  fs.writeFileSync(homePatch, "[]\n");
  fs.writeFileSync(credentials, "refs:\n  FIXTURE_KEY: one\n");
  fs.writeFileSync(path.join(sharedBridgeDir, "index.js"), "module.exports = { v: 1 };\n");

  const log = path.join(root, "rpc.jsonl");
  const activeLog = path.join(root, "lifecycle.jsonl");
  const cli = path.join(root, "fake-dsh.cjs");
  fs.writeFileSync(cli, fixtureCli(log, activeLog));
  fs.chmodSync(cli, 0o755);

  const previous = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_BINARY: process.env.DSH_BINARY,
    DSH_PASEO_PROFILE: process.env.DSH_PASEO_PROFILE,
    FIXTURE_SECRET_TOKEN: process.env.FIXTURE_SECRET_TOKEN,
  };
  process.env.DSH_HOME = home;
  process.env.DSH_BINARY = cli;
  delete process.env.DSH_PASEO_PROFILE;
  delete process.env.FIXTURE_SECRET_TOKEN;

  const connections = [];
  t.after(async () => {
    for (const connection of connections) await connection.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  async function connect() {
    const connection = await createDshProvider().connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
    });
    connections.push(connection);
    const events = [];
    connection.onEvent((event) => {
      ProviderEventSchema.parse(event);
      events.push(event);
    });
    return { connection, events };
  }

  const frames = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const lifecycle = () =>
    fs.existsSync(activeLog)
      ? fs
          .readFileSync(activeLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const catalogCalls = () => frames().filter((r) => r.method === "paseo/catalog");
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  return {
    root,
    home,
    cli,
    patch,
    homePatch,
    credentials,
    sharedBridgeDir,
    workspace,
    connect,
    frames,
    lifecycle,
    catalogCalls,
    isPidAlive,
  };
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function readCatalog(c, requestId, cwd) {
  await c.connection.send({ type: "catalog", requestId, cwd });
  const event = c.events.find((e) => e.requestId === requestId);
  assert(event, `no response for ${requestId}`);
  assert.equal(event.type, "catalog", event.type === "request.failed" ? event.error.message : event.type);
  return event.catalog;
}

test("fingerprint covers home patch, bridge, profile, env without leaking secrets, and stats credentials without reading them", (t) => {
  const f = fixture(t);
  const readPaths = [];
  const originalReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target, ...args) => {
    readPaths.push(String(target));
    return originalReadFileSync.call(fs, target, ...args);
  });

  const base = catalogFingerprint({ home: f.home, profile: "paseo", binary: f.cli });
  assert.ok(
    readPaths.includes(f.patch),
    `expected readFileSync mock to observe profile patch (${f.patch}); saw: ${readPaths.join(", ")}`,
  );
  assert(
    !readPaths.some((p) => p.endsWith(".credentials.yaml") || p.endsWith(".credentials.yml") || p.endsWith("credentials.json")),
    `credentials must only be stat'd, never read: ${readPaths.join(", ")}`,
  );

  // systemd / service-manager per-invocation env keys must not churn the fingerprint across restarts.
  const withSystemdEnv = catalogFingerprint({
    home: f.home,
    profile: "paseo",
    binary: f.cli,
    env: {
      ...process.env,
      INVOCATION_ID: "inv-1234",
      JOURNAL_STREAM: "8:99999",
      SYSTEMD_EXEC_PID: "4242",
      LISTEN_PID: "4242",
      LISTEN_FDS: "1",
      LISTEN_FDNAMES: "paseo",
      NOTIFY_SOCKET: "/run/systemd/notify",
    },
  });
  assert.equal(withSystemdEnv, base, "systemd per-invocation env keys should be ignored");

  // Bare command resolution on PATH: editing the target executable invalidates the fingerprint.
  const binDir = path.join(f.root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const bareBin = path.join(binDir, "dsh-bare-fixture");
  fs.writeFileSync(bareBin, `#!${process.execPath}\nconsole.log("1.0.0");\n`);
  fs.chmodSync(bareBin, 0o755);
  const pathEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
  const bareBefore = catalogFingerprint({ home: f.home, profile: "paseo", binary: "dsh-bare-fixture", env: pathEnv });
  fs.writeFileSync(bareBin, `#!${process.execPath}\nconsole.log("1.0.1");\n`);
  fs.chmodSync(bareBin, 0o755);
  const bareAfter = catalogFingerprint({ home: f.home, profile: "paseo", binary: "dsh-bare-fixture", env: pathEnv });
  assert.notEqual(bareAfter, bareBefore, "upgrading a bare command on PATH must invalidate the fingerprint");

  // Home-level cordis.patch.yml change invalidates fingerprint.
  fs.writeFileSync(f.homePatch, "- id: extra\n");
  const afterHomePatch = catalogFingerprint({ home: f.home, profile: "paseo", binary: f.cli });
  assert.notEqual(afterHomePatch, base);

  // Shared bridge directory ($DSH_HOME/profiles/node_modules/dsh-paseo-bridge) change invalidates.
  fs.writeFileSync(path.join(f.sharedBridgeDir, "index.js"), "module.exports = { v: 2 };\n");
  const afterBridge = catalogFingerprint({ home: f.home, profile: "paseo", binary: f.cli });
  assert.notEqual(afterBridge, afterHomePatch);

  // Profile name change invalidates even for an empty/missing second profile.
  const otherProfile = catalogFingerprint({ home: f.home, profile: "alt", binary: f.cli });
  assert.notEqual(otherProfile, afterBridge);

  // Env change invalidates and never leaks secret value into the fingerprint or disk file.
  const secretValue = "super-secret-test-value-do-not-leak";
  const withSecret = catalogFingerprint({
    home: f.home,
    profile: "paseo",
    binary: f.cli,
    env: { ...process.env, FIXTURE_SECRET_TOKEN: secretValue },
  });
  assert.notEqual(withSecret, afterBridge);
  assert(!withSecret.includes(secretValue), "fingerprint must not contain raw env secret");

  const diskFile = catalogCachePath({ home: f.home, profile: "paseo", cwd: f.workspace("ws-disk") });
  writeCatalogCache({
    path: diskFile,
    fingerprint: withSecret,
    catalog: { models: [{ id: "fixture/model", label: "Alpha" }], thinkingOptions: [], fallbackRoute: { provider: "fixture", model: "model" }, defaults: { modes: [{ id: "build", label: "Build" }] } },
  });
  const rawDisk = fs.readFileSync(diskFile, "utf8");
  assert(!rawDisk.includes(secretValue), "disk cache file must not leak raw env values");

  // Credential edit (same byte length, immediate overwrite) invalidates via stat.
  fs.writeFileSync(f.credentials, "refs:\n  FIXTURE_KEY: two\n");
  const afterCred = catalogFingerprint({
    home: f.home,
    profile: "paseo",
    binary: f.cli,
    env: { ...process.env, FIXTURE_SECRET_TOKEN: secretValue },
  });
  assert.notEqual(afterCred, withSecret);
});

test("temporary profile locks leave both the catalog and resident intact", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const cwd = state.workspace("locked");
  const dir = path.dirname(state.patch);
  const stamp = () => catalogFingerprint({ home: state.home, profile: "paseo", binary: state.cli });
  await readCatalog(client, "baseline", cwd);
  const baseline = stamp();
  const lock = path.join(dir, "package.json.lock");
  fs.writeFileSync(lock, "held");
  assert.equal(stamp(), baseline);
  await readCatalog(client, "locked", cwd);
  fs.unlinkSync(lock);
  assert.equal(stamp(), baseline);
  await readCatalog(client, "released", cwd);
  assert.equal(state.catalogCalls().length, 1);
  fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9");
  assert.notEqual(stamp(), baseline);
  await readCatalog(client, "changed", cwd);
  assert.equal(state.catalogCalls().length, 2);
  assert.notEqual(state.catalogCalls()[0].pid, state.catalogCalls()[1].pid);
});

test("selected link bundle metadata and ordered patches invalidate the resident, unrelated files do not", async (t) => {
  const state = fixture(t);
  const cwd = state.workspace("linked");
  const dir = path.dirname(state.patch);
  const name = "fixture-linked-bundle";
  const source = state.workspace("source");
  const modules = path.join(dir, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(source, path.join(modules, name), "junction");
  const manifest = path.join(source, "package.json");
  const select = (patch) => fs.writeFileSync(manifest, JSON.stringify({ name, dsh: { bundle: { patch } } }));
  select(["first.yml", "second.yml"]);
  fs.writeFileSync(path.join(source, "first.yml"), "[]");
  fs.writeFileSync(path.join(source, "second.yml"), "[]");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [name] } } }));
  const client = await state.connect();
  await readCatalog(client, "initial", cwd);
  const probe = async (id, expected) => {
    await readCatalog(client, id, cwd);
    assert.equal(state.catalogCalls().length, expected, id);
    assert.equal(new Set(state.catalogCalls().map((frame) => frame.pid)).size, expected, id);
  };
  fs.writeFileSync(path.join(source, "unrelated.yml"), "[]");
  await probe("ignored", 1);
  fs.writeFileSync(path.join(source, "second.yml"), "[changed]");
  await probe("second", 2);
  select("first.yml");
  await probe("manifest", 3);
  fs.unlinkSync(path.join(source, "second.yml"));
  await probe("deselected", 3);
  fs.writeFileSync(path.join(source, "first.yml"), "[changed]");
  await probe("first", 4);
});

test("an empty catalog is retried immediately and a ready catalog is cached", async (t) => {
  const state = fixture(t);
  const cwd = state.workspace("settling");
  const marker = path.join(state.home, "not-ready");
  fs.writeFileSync(marker, "pending");
  const client = await state.connect();
  assert.equal((await readCatalog(client, "pending", cwd)).models.length, 0);
  const file = catalogCachePath({ home: state.home, profile: "paseo", cwd });
  assert(!fs.existsSync(file));
  fs.unlinkSync(marker);
  assert.equal((await readCatalog(client, "ready", cwd)).models.length, 1);
  assert(fs.existsSync(file));
  fs.unlinkSync(file);
  assert.equal((await readCatalog(client, "cached", cwd)).models.length, 1);
  assert.equal(state.catalogCalls().length, 2);
});

test("a second connection cannot spawn on the owner's listener, even without a disk record", async (t) => {
  const state = fixture(t);
  const file = path.join(state.home, "listen-port");
  fs.writeFileSync(file, "0");
  const first = await state.connect();
  await readCatalog(first, "first", state.workspace("one"));
  await waitFor(() => Number(fs.readFileSync(file, "utf8")) > 0, 5000, "fixed port");
  const pid = state.catalogCalls()[0].pid;
  const { sharedDshRecordPath } = require("../server/shared-dsh-record.ts");
  fs.rmSync(sharedDshRecordPath(state.home, "paseo"), { force: true });
  const second = await state.connect();
  await second.connection.send({ type: "catalog", requestId: "conflict", cwd: state.workspace("two") });
  assert.match(second.events.find((event) => event.requestId === "conflict")?.error?.message ?? "", /another provider connection/);
  await second.connection.close();
  assert.equal(state.lifecycle().filter((entry) => entry.event === "start").length, 1);
  await readCatalog(first, "again", state.workspace("three"));
  assert.equal(state.catalogCalls().at(-1).pid, pid);
  await first.connection.close();
  const successor = await state.connect();
  await readCatalog(successor, "successor", state.workspace("four"));
  assert.notEqual(state.catalogCalls().at(-1).pid, pid);
});

test("session env controls catalog, route and modes, and cannot pollute the default home", async (t) => {
  const state = fixture(t);
  const cwd = state.workspace("common");
  const home = state.workspace("alternate");
  const profile = "另一 配置";
  const dir = path.join(home, "profiles", profile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cordis.patch.yml"), "Beta|max");
  const env = { DSH_HOME: home, DSH_PASEO_PROFILE: profile, FIXTURE_ROUTE_MODEL: "beta", FIXTURE_PLAN: "off" };
  const client = await state.connect();
  const open = async (sessionId, overrides) => {
    await client.connection.send({ type: "session.open", requestId: `open-${sessionId}`, sessionId, history: "skip",
      config: { cwd, env: overrides, persist: true, settings: {} } });
    return client.events.findLast((event) => event.type === "session.config" && event.sessionId === sessionId)?.config;
  };
  assert.equal((await readCatalog(client, "default", cwd)).models[0].label, "Alpha");
  const alternate = await open("alternate", env);
  assert.equal(alternate.models[0].label, "Beta");
  assert.deepEqual(alternate.models[0].thinkingOptions.map((option) => option.id), ["max"]);
  assert(!alternate.modes.some((mode) => mode.id === "plan"));
  const init = state.frames().find((frame) => frame.method === "initialize" && frame.params.sessionId === "alternate");
  assert.deepEqual([init.home, init.profile, init.params.model, init.params.cwd], [home, profile, "beta", cwd]);
  assert.equal(init.pid, state.catalogCalls().at(-1).pid);
  assert(fs.existsSync(catalogCachePath({ home, profile, cwd })));
  const uncached = state.workspace("new");
  await client.connection.send({ type: "catalog", requestId: "wrong-runtime", cwd: uncached });
  assert.equal(client.events.find((event) => event.requestId === "wrong-runtime").type, "request.failed");
  assert(!fs.existsSync(catalogCachePath({ home: state.home, profile: "paseo", cwd: uncached })));
  assert.equal(await open("incompatible", {}), undefined);
  assert(client.events.some((event) => event.type === "request.failed" && event.requestId === "open-incompatible"));
  assert(state.isPidAlive(init.pid));
  await closeWithSwitch(client, "alternate");
  const normal = await open("normal", {});
  assert.equal(normal.models[0].label, "Alpha");
  assert(normal.modes.some((mode) => mode.id === "plan"));
  assert.equal(state.frames().find((frame) => frame.method === "initialize" && frame.params.sessionId === "normal").params.model, "model");
  assert.equal((await readCatalog(client, "new-default", uncached)).models[0].label, "Alpha");
});

async function openStored(client, sessionId, cwd, env, persistence) {
  const requestId = `open-${sessionId}`;
  await client.connection.send({ type: "session.open", requestId, sessionId, history: "skip", persistence,
    config: { cwd, env, persist: true, settings: {} } });
  return client.events.find((event) => event.requestId === requestId);
}

async function sendRequest(client, type, requestId, persistence) {
  await client.connection.send({ type, requestId, persistence });
  const reply = client.events.find((event) => event.requestId === requestId);
  assert(reply, `missing reply for ${requestId}`);
  return reply;
}

test("sessions probe rejects a claimed alternate home and replaces it immediately after last close", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const cwd = state.workspace("workspace");
  const env = { DSH_HOME: state.workspace("alternate") };
  const opened = await openStored(client, "same-id", cwd, env);
  assert.equal(opened.type, "session.opened");
  const alternatePid = state.frames().find((frame) => frame.method === "initialize").pid;
  assert.equal((await sendRequest(client, "sessions", "busy")).type, "request.failed");
  assert(state.isPidAlive(alternatePid));
  assert(!state.frames().some((frame) => frame.method === "paseo/sessions"));
  await closeWithSwitch(client, "same-id");
  const listed = await sendRequest(client, "sessions", "idle");
  assert.equal(listed.type, "sessions", listed.error?.message);
  assert(!state.isPidAlive(alternatePid));
  assert.equal((await sendRequest(client, "sessions", "repeat")).type, "sessions");
  const probes = state.frames().filter((frame) => frame.method === "paseo/sessions");
  assert.deepEqual(probes.map((frame) => frame.home), [state.home, state.home]);
  assert.equal(probes[0].pid, probes[1].pid);
  const imported = listed.sessions[0].persistence;
  assert.equal((await openStored(client, "wrong", cwd, env, imported)).type, "request.failed");
  const restored = await openStored(client, "right", cwd, {}, imported);
  assert.equal(restored.type, "session.opened");
  assert.deepEqual(restored.persistence, imported);
  assert.notDeepEqual(imported, opened.persistence);
});

test("archive and reopen reject a handle from another store with the same native id", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const cwd = state.workspace("workspace");
  const env = { DSH_HOME: state.workspace("alternate"), FIXTURE_CHILD: "yes" };
  const alternate = await openStored(client, "same-id", cwd, env);
  assert.equal(alternate.type, "session.opened");
  const handle = JSON.parse(JSON.stringify(alternate.persistence));
  assert.equal((await sendRequest(client, "session.archive", "matching", handle)).type, "request.completed");
  await closeWithSwitch(client, "same-id");
  assert.equal((await sendRequest(client, "session.unarchive", "idle-matching", handle)).type, "request.completed");
  const legacy = { version: 1, data: { sessionId: "same-id" } };
  const normal = await openStored(client, "normal", cwd, {}, legacy);
  assert.equal(normal.type, "session.opened");
  const writes = () => state.frames().filter((frame) => /^paseo\/(un)?archive$/.test(frame.method));
  for (const type of ["session.archive", "session.unarchive"]) {
    const reply = await sendRequest(client, type, `wrong-${type}`, handle);
    assert.equal(reply.type, "request.failed");
    assert.match(reply.error.message, /source|origin/i);
    assert(!reply.error.message.includes(env.DSH_HOME));
  }
  assert.deepEqual(writes().map((frame) => frame.home), [env.DSH_HOME, env.DSH_HOME]);
  assert.equal((await openStored(client, "cross", cwd, {}, handle)).type, "request.failed");
  assert(!client.events.some((event) => event.type === "session.closed" && event.sessionId === "normal"));
  for (const type of ["session.archive", "session.unarchive"]) {
    const reply = await sendRequest(client, type, `legacy-${type}`, legacy);
    assert.equal(reply.type, "request.failed");
    assert.match(reply.error.message, /source.*reopen/i);
  }
  assert.equal(writes().length, 2);
  assert.equal((await sendRequest(client, "session.archive", "migrated", normal.persistence)).type, "request.completed");
  assert.equal(writes().at(-1).home, state.home);
  assert.equal(writes().at(-1).params.sessionId, "same-id");
  assert.match(handle.data.sourceDigest, /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(handle).includes(env.DSH_HOME));
  assert.notEqual(normal.persistence.data.sourceDigest, handle.data.sourceDigest);
  const child = client.events.find((event) => event.type === "session.opened" && event.restoration === "parent");
  assert.equal(child.persistence.data.sourceDigest, handle.data.sourceDigest);
  assert.equal((await sendRequest(client, "session.archive", "wrong-child", child.persistence)).type, "request.failed");
  await closeWithSwitch(client, "normal");
  assert.equal((await sendRequest(client, "session.archive", "wrong-idle", handle)).type, "request.failed");
  assert.equal(writes().length, 3);
  const resumed = await openStored(client, "resumed", cwd, { ...env, PASEO_AGENT_ID: "another" }, handle);
  assert.deepEqual(resumed.persistence, handle);
});

test("legacy handles never authorize archive writes, even after the same native id reopens", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const cwd = state.workspace("workspace");
  const env = { DSH_HOME: state.workspace("alternate") };
  const legacy = { version: 1, data: { sessionId: "same-id" } };
  const writes = () => state.frames().filter((frame) => /^paseo\/(un)?archive$/.test(frame.method));
  const rejectLegacy = async (phase) => {
    for (const type of ["session.archive", "session.unarchive"]) {
      const reply = await sendRequest(client, type, `${phase}-${type}`, legacy);
      assert.equal(reply.type, "request.failed");
      assert.match(reply.error.message, /source.*reopen/i);
    }
    assert.deepEqual(writes(), []);
  };
  await rejectLegacy("default");
  const opened = await openStored(client, "alternate", cwd, env, legacy);
  assert.equal(opened.type, "session.opened");
  assert.equal(opened.persistence.data.sessionId, legacy.data.sessionId);
  assert.match(opened.persistence.data.sourceDigest, /^[a-f0-9]{64}$/);
  await rejectLegacy("active");
  await closeWithSwitch(client, "alternate");
  await rejectLegacy("idle");
  for (const type of ["session.archive", "session.unarchive"]) {
    assert.equal((await sendRequest(client, type, `bound-${type}`, opened.persistence)).type, "request.completed");
  }
  assert.deepEqual(writes().map((frame) => [frame.home, frame.params.sessionId]), [
    [env.DSH_HOME, "same-id"], [env.DSH_HOME, "same-id"],
  ]);
  const reopened = await openStored(client, "bound", cwd, env, opened.persistence);
  assert.deepEqual(reopened.persistence, opened.persistence);
  const migrations = client.events.filter((event) => event.type === "session.notice"
    && event.notice.id.startsWith("dsh-persistence-migration-"));
  assert.deepEqual(migrations.map((event) => event.sessionId), ["alternate"]);
  assert(client.events.indexOf(migrations[0]) < client.events.findIndex((event) =>
    event.type === "session.ready" && event.sessionId === "alternate"));
});

test("Paseo refreshes legacy persistence before an immediate archive without a turn", {
  skip: !process.env.PASEO_CLI_ROOT && "requires a local Paseo CLI installation",
}, async (t) => {
  const host = path.join(process.env.PASEO_CLI_ROOT, "node_modules/@getpaseo/server/dist/server/server/agent");
  const loadHost = (file) => import(require("node:url").pathToFileURL(path.join(host, file)).href);
  const { PluginAgentClientRegistry } = await loadHost("plugin-provider.js");
  const { AgentManager } = await loadHost("agent-manager.js");
  const { toStoredAgentRecord } = await loadHost("agent-projections.js");
  const logger = { child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const registry = new PluginAgentClientRegistry(logger);
  const provider = createDshProvider();
  registry.replace([provider]);
  t.after(() => registry.shutdown());
  const state = fixture(t);
  const cwd = state.workspace("workspace");
  const legacy = { version: 1, data: { sessionId: "same-id" } };
  const handle = { provider: provider.id, sessionId: `plugin:${JSON.stringify(legacy)}`,
    metadata: { cwd, pluginProviderPersistence: legacy } };
  const home = state.workspace("alternate");
  const id = require("node:crypto").randomUUID();
  let stored = { id, cwd, provider: provider.id, persistence: handle, launchEnv: { DSH_HOME: home }, metadata: {} };
  const storage = {
    async get() { return stored ?? null; },
    async list() { return stored ? [stored] : []; },
    async listActive() { return stored && !stored.archivedAt ? [stored] : []; },
    async upsert(record) { stored = record; },
    async applySnapshot(agent, options) { stored = toStoredAgentRecord(agent, options); },
  };
  const clients = registry.clients();
  const manager = new AgentManager({ logger, clients, providerDefinitions: registry.definitions(), registry: storage });
  const agent = await manager.resumeAgentFromPersistence(handle, { cwd }, id);
  const updated = stored.persistence.metadata.pluginProviderPersistence;
  assert.equal(updated.data.sessionId, legacy.data.sessionId);
  assert.match(updated.data.sourceDigest, /^[a-f0-9]{64}$/);
  assert.equal(stored.persistence.sessionId, `plugin:${JSON.stringify(updated)}`);
  await manager.archiveAgent(agent.id);
  const client = clients[provider.id];
  await assert.rejects(client.archiveNativeSession({ ...stored.persistence, metadata: handle.metadata }), /source.*reopen/i);
  await assert.rejects(client.unarchiveNativeSession({ ...handle, metadata: undefined }), /source.*reopen/i);
  await client.unarchiveNativeSession({ ...stored.persistence, metadata: undefined });
  assert.deepEqual(state.frames().filter((frame) => /^paseo\/(un)?archive$/.test(frame.method))
    .map((frame) => [frame.method, frame.params.sessionId, frame.home]), [
      ["paseo/archive", "same-id", home], ["paseo/unarchive", "same-id", home],
    ]);
});

test("profile provenance follows the store across connections and rejects malformed digests", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const cwd = state.workspace("workspace");
  const env = { DSH_PASEO_PROFILE: "alternate" };
  const alternate = await openStored(client, "same-id", cwd, env);
  await client.connection.close();
  const next = await state.connect();
  const handle = alternate.persistence;
  assert.equal((await sendRequest(next, "session.archive", "wrong-profile", handle)).type, "request.failed");
  assert.equal((await openStored(next, "wrong-profile", cwd, {}, handle)).type, "request.failed");
  const invalid = { version: 1, data: { sessionId: "same-id", sourceDigest: null } };
  assert.equal((await sendRequest(next, "session.archive", "invalid", invalid)).type, "request.failed");
  assert.equal((await openStored(next, "invalid", cwd, {}, invalid)).type, "request.failed");
  assert(!state.frames().some((frame) => frame.method === "paseo/archive"));
  const restored = await openStored(next, "restored", cwd, env, handle);
  assert.deepEqual(restored.persistence, handle);
});

test("archive probe replaces only an idle foreign resident for an imported default handle", async (t) => {
  const state = fixture(t);
  const client = await state.connect();
  const listed = await sendRequest(client, "sessions", "list-default");
  const handle = listed.sessions[0].persistence;
  const cwd = state.workspace("workspace");
  const env = { DSH_HOME: state.workspace("alternate") };
  const opened = await openStored(client, "same-id", cwd, env);
  assert.equal(opened.type, "session.opened");
  const alternatePid = state.frames().find((frame) => frame.method === "initialize").pid;
  const writes = () => state.frames().filter((frame) => frame.method === "paseo/archive");
  assert.equal((await sendRequest(client, "session.archive", "busy", handle)).type, "request.failed");
  assert.equal(writes().length, 0);
  assert(state.isPidAlive(alternatePid));
  await closeWithSwitch(client, "same-id");
  const archived = await sendRequest(client, "session.archive", "idle", handle);
  assert.equal(archived.type, "request.completed", archived.error?.message);
  assert.deepEqual(writes().map((frame) => frame.home), [state.home]);
  assert(!state.isPidAlive(alternatePid));
});

test("A → B → A reuses the non-empty catalog in memory on one resident", async (t) => {
  const state = fixture(t);
  const first = state.workspace("first");
  const second = state.workspace("second");
  const client = await state.connect();
  await readCatalog(client, "first", first);
  await readCatalog(client, "second", second);
  fs.unlinkSync(catalogCachePath({ home: state.home, profile: "paseo", cwd: first }));
  assert.equal((await readCatalog(client, "again", first)).models[0].label, "Alpha");
  assert.equal(state.catalogCalls().length, 2);
  assert.equal(state.catalogCalls()[0].pid, state.catalogCalls()[1].pid);
});

test("cached reads across connections and session open do not re-probe", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  const first = await f.connect();
  const catalog = await readCatalog(first, "c1", cwd);
  assert.equal(catalog.models[0].label, "Alpha");
  assert.equal(f.catalogCalls().length, 1);

  // Same connection, a second connection, and a session open all hit cache.
  await readCatalog(first, "c2", cwd);
  await first.connection.close();
  const second = await f.connect();
  await readCatalog(second, "c3", cwd);
  await second.connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "root",
    history: "skip",
    config: { cwd, env: {}, persist: true, settings: {} },
  });
  assert(second.events.some((e) => e.type === "session.ready" && e.sessionId === "root"));
  assert.equal(f.catalogCalls().length, 1);
});

const switchKey = "dsh:demo:active";
const switchPatch = "- id: demo\n  name: fixture-switch\n  config:\n    active: false # preserve me\n";

async function openWithSwitch(client, cwd, sessionId, providerOptions = {}) {
  await client.connection.send({
    type: "session.open", requestId: `open-${sessionId}`, sessionId, history: "skip",
    config: { cwd, env: {}, persist: true, providerOptions },
  });
  assert(client.events.some((event) => event.type === "session.ready" && event.sessionId === sessionId));
  return client.events.findLast((event) => event.type === "session.config" && event.sessionId === sessionId)
    .config.providerOptions[switchKey];
}

async function closeWithSwitch(client, sessionId) {
  await client.connection.send({ type: "session.close", requestId: `close-${sessionId}`, sessionId });
  assert(client.events.some((event) => event.type === "session.closed" && event.sessionId === sessionId));
}

test("a committed switch keeps the idle child across catalog refresh, reopen and the first prompt", async (t) => {
  const fixtureState = fixture(t);
  const cwd = fixtureState.workspace("switch");
  fs.writeFileSync(fixtureState.patch, switchPatch);
  const client = await fixtureState.connect();
  assert.equal(await openWithSwitch(client, cwd, "first"), "off");
  const pid = fixtureState.catalogCalls()[0].pid;
  await client.connection.send({
    type: "session.configure", requestId: "enable", sessionId: "first",
    changes: { providerOptions: { [switchKey]: "on" } },
  });
  const enabledPatch = switchPatch.replace("false", "true");
  assert.equal(fs.readFileSync(fixtureState.patch, "utf8"), enabledPatch);
  await closeWithSwitch(client, "first");
  await readCatalog(client, "refresh", cwd);
  assert.deepEqual(fixtureState.catalogCalls().map((call) => call.pid), [pid, pid]);
  const fingerprint = catalogFingerprint({ home: fixtureState.home, profile: "paseo", binary: fixtureState.cli });
  const cachePath = catalogCachePath({ home: fixtureState.home, profile: "paseo", cwd });
  assert(readCatalogCache({ path: cachePath, fingerprint }));

  await openWithSwitch(client, cwd, "second", { [switchKey]: "off" });
  assert.equal(fs.readFileSync(fixtureState.patch, "utf8"), enabledPatch);
  await client.connection.send({
    type: "session.prompt", requestId: "prompt", sessionId: "second",
    prompt: { clientMessageId: "switch", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } },
  });
  assert.equal(fs.readFileSync(fixtureState.patch, "utf8"), switchPatch);
  await closeWithSwitch(client, "second");
  assert.equal(await openWithSwitch(client, cwd, "third"), "off");
  assert.deepEqual(fixtureState.lifecycle().filter((entry) => entry.event === "start").map((entry) => entry.pid), [pid]);
});

for (const scenario of ["credentials", "route", "conflict", "mismatch", "ambiguous", "malformed", "external"]) {
  test(`a switch cannot hide another change or unverified write: ${scenario}`, async (t) => {
    const state = fixture(t);
    const cwd = state.workspace("changes");
    const extra = {
      ambiguous: "- id: demo\n  config: { active: false }\n",
      malformed: "- id: [\n",
    }[scenario] ?? `# ${scenario}\n`;
    fs.writeFileSync(state.patch, switchPatch + extra);
    const client = await state.connect();
    await openWithSwitch(client, cwd, "live");
    const pid = state.catalogCalls()[0].pid;
    if (scenario === "credentials") fs.appendFileSync(state.credentials, "\n# changed\n");
    if (scenario === "route") fs.appendFileSync(state.patch, "- id: route\n  config: { model: other }\n");
    if (scenario === "external") {
      fs.writeFileSync(state.patch, switchPatch.replace("false", "true") + extra);
    } else {
      await client.connection.send({
        type: "session.configure", requestId: "enable", sessionId: "live",
        changes: { providerOptions: { [switchKey]: "on" } },
      });
    }
    assert.match(fs.readFileSync(state.patch, "utf8"), /active: true/);
    await readCatalog(client, "active", cwd);
    assert(state.isPidAlive(pid));
    const fingerprint = catalogFingerprint({ home: state.home, profile: "paseo", binary: state.cli });
    assert.equal(readCatalogCache({ path: catalogCachePath({ home: state.home, profile: "paseo", cwd }), fingerprint }), undefined);
    await closeWithSwitch(client, "live");
    await readCatalog(client, "idle", cwd);
    assert.notEqual(state.catalogCalls().at(-1).pid, pid);
    assert(!state.isPidAlive(pid));
  });
}

test("profile edit retires idle shared child, reaches next catalog and session open, and protects active sessions", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  const c = await f.connect();
  const before = await readCatalog(c, "c1", cwd);
  assert.equal(before.models[0].label, "Alpha");
  const firstPid = f.catalogCalls()[0].pid;

  // No active sessions yet: editing cordis.patch.yml retires the idle shared
  // child and probes a fresh process so the new label & thinking levels arrive.
  fs.writeFileSync(f.patch, "Beta|low,medium,max");
  const after = await readCatalog(c, "c2", cwd);
  assert.equal(after.models[0].label, "Beta");
  assert.deepEqual(
    after.models[0].thinkingOptions.map((option) => option.id),
    ["low", "medium", "max"],
  );
  assert.equal(f.catalogCalls().length, 2);
  assert.notEqual(f.catalogCalls()[1].pid, firstPid);
  assert(!f.isPidAlive(firstPid), "idle stale shared child should have been retired");

  // Session open validates thinkingOption against the refreshed catalog, not a stale #display.
  await c.connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "root",
    history: "skip",
    config: { cwd, env: {}, persist: true, settings: {}, model: "fixture/model", thinkingOption: "max" },
  });
  assert(c.events.some((e) => e.type === "session.ready" && e.sessionId === "root"));
  const setConfig = f.frames().find((r) => r.method === "paseo/config/set" && r.params?.sessionId === "root");
  assert.equal(setConfig.params.reasoningEffort, "max");
  const activeSharedPid = setConfig.pid;

  // Now an active session is running on `activeSharedPid`. Editing the profile
  // must NOT kill that shared child, must NOT persist stale Beta under Gamma's
  // fingerprint, and once the session closes the next catalog picks up Gamma.
  fs.writeFileSync(f.patch, "Gamma|low");
  const gammaFingerprint = catalogFingerprint({ home: f.home, profile: "paseo", binary: f.cli, cwd });
  const whileActive = await readCatalog(c, "c3", cwd);
  assert.equal(whileActive.models[0].label, "Beta", "active shared child continues serving its live catalog");
  assert(f.isPidAlive(activeSharedPid), "active shared child must not be killed while a session is open");
  assert.equal(
    readCatalogCache({ path: catalogCachePath({ home: f.home, profile: "paseo", cwd }), fingerprint: gammaFingerprint }),
    undefined,
    "stale catalog from an active shared child must not be cached under the new fingerprint",
  );
  const sibling = f.workspace("sibling");
  const pathOnDisk = catalogCachePath({ home: f.home, profile: "paseo", cwd: sibling });
  assert(writeCatalogCache({ path: pathOnDisk, fingerprint: gammaFingerprint,
    catalog: { models: [{ id: "fixture/model", label: "Gamma" }], thinkingOptions: [],
      fallbackRoute: { provider: "fixture", model: "model" }, defaults: { models: [{ id: "fixture/model", label: "Gamma" }], modes: [] } },
  }));
  assert.equal((await readCatalog(c, "active-cache", sibling)).models[0].label, "Beta");
  assert.equal(readCatalogCache({ path: pathOnDisk, fingerprint: gammaFingerprint }).models[0].label, "Gamma");

  // Close the active session so claims drop to 0; next catalog retires the old
  // shared child and probes the updated profile cleanly.
  await c.connection.send({ type: "session.close", requestId: "close-root", sessionId: "root" });
  const afterClose = await readCatalog(c, "c4", cwd);
  assert.equal(afterClose.models[0].label, "Gamma");
  assert(!f.isPidAlive(activeSharedPid), "old shared child should retire once no sessions remain");
  assert(
    readCatalogCache({ path: catalogCachePath({ home: f.home, profile: "paseo", cwd }), fingerprint: gammaFingerprint }) !== undefined,
    "fresh probe result is cached on disk under the new fingerprint",
  );
});

test("catalog and session config publish explicit permission tiers, color tiers, and icons for Build and Plan", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  const c = await f.connect();
  const catalog = await readCatalog(c, "catalog-modes", cwd);
  await c.connection.send({
    type: "session.open",
    requestId: "open-modes",
    sessionId: "root-modes",
    history: "skip",
    config: { cwd, env: {}, persist: true, settings: {} },
  });
  const sessionConfig = c.events.find((e) => e.type === "session.config" && e.sessionId === "root-modes");
  assert(sessionConfig, "expected session.config event");

  for (const modes of [catalog.modes, sessionConfig.config.modes]) {
    assert.deepEqual(
      modes.map(({ id, permissionTier, colorTier, icon, isUnattended }) => [
        id,
        permissionTier,
        colorTier,
        icon,
        isUnattended === true,
      ]),
      [
        ["build", "moderate", "moderate", "Shield", false],
        ["plan", "planning", "planning", "ShieldEllipsis", false],
      ],
    );
  }
});

test("mid-probe configuration change re-probes once and caches the settled answer", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  const c = await f.connect();
  await readCatalog(c, "c1", cwd);

  fs.writeFileSync(path.join(f.home, "delay"), "300");
  fs.writeFileSync(f.patch, "Delta|low");
  const beforeCalls = f.catalogCalls().length;
  const racing = readCatalog(c, "c2", cwd);
  await waitFor(() => f.catalogCalls().length > beforeCalls, 5000, "the probe to receive paseo/catalog");
  fs.writeFileSync(f.patch, "Epsilon|low");

  const settled = await racing;
  assert.equal(settled.models[0].label, "Epsilon");
  assert.equal(f.catalogCalls().length, beforeCalls + 2);

  // The retry cached its answer, so a subsequent read sends no new probe.
  fs.rmSync(path.join(f.home, "delay"));
  const cached = await readCatalog(c, "c3", cwd);
  assert.equal(cached.models[0].label, "Epsilon");
  assert.equal(f.catalogCalls().length, beforeCalls + 2);
});

test("a configuration rewritten during every read still answers, uncached", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  fs.writeFileSync(path.join(f.home, "delay"), "250");
  const c = await f.connect();
  let tick = 0;
  const churn = setInterval(() => fs.writeFileSync(f.patch, `Churn${++tick}|low`), 60);
  let catalog;
  try {
    catalog = await readCatalog(c, "c1", cwd);
  } finally {
    clearInterval(churn);
  }
  assert.match(catalog.models[0].label, /^(Alpha|Churn\d+)$/);
  // Initial probe plus exactly one retry.
  assert.equal(f.catalogCalls().length, 2);

  // Nothing was cached under a moving target: the next read probes again...
  fs.rmSync(path.join(f.home, "delay"));
  const settled = await readCatalog(c, "c2", cwd);
  assert.equal(settled.models[0].label, `Churn${tick}`);
  assert.equal(f.catalogCalls().length, 3);
  // ...and having seen stable inputs, that answer is cached.
  await readCatalog(c, "c3", cwd);
  assert.equal(f.catalogCalls().length, 3);
});

test("close() stops an in-flight resident catalog read without publishing a catalog", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  fs.writeFileSync(path.join(f.home, "delay"), "1500");
  const c = await f.connect();
  const pending = c.connection.send({ type: "catalog", requestId: "slow-resident", cwd });
  await waitFor(() => f.catalogCalls().length === 1, 5000, "the resident child to receive paseo/catalog");
  const residentPid = f.catalogCalls()[0].pid;

  const startedAt = Date.now();
  await c.connection.close();
  await pending;
  const elapsed = Date.now() - startedAt;
  assert(elapsed < 1300, `close() waited for the slow resident read instead of stopping it (${elapsed}ms)`);
  assert(!f.isPidAlive(residentPid), "the resident process outlived close()");

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert(!c.events.some((e) => e.type === "catalog"), "closed connection must never publish a catalog");
});

test("close() aborts an in-flight throwaway catalog probe and reaps it before returning", async (t) => {
  const f = fixture(t);
  const cwd = f.workspace("ws");
  const c = await f.connect();
  // Wait for prewarmSharedDsh() to boot the resident shared child first.
  await waitFor(() => f.lifecycle().some((e) => e.event === "start"), 5000, "prewarm shared child to start");
  const prewarmPid = f.lifecycle().find((e) => e.event === "start").pid;

  // Edit the profile so the next catalog read retires the idle prewarmed child
  // and spawns an exclusive throwaway `catalog-probe` process, then hold it in delay.
  fs.writeFileSync(f.patch, "Throwaway|low");
  fs.writeFileSync(path.join(f.home, "delay"), "1500");

  const pending = c.connection.send({ type: "catalog", requestId: "slow-throwaway", cwd });
  await waitFor(() => f.catalogCalls().length === 1, 5000, "the throwaway probe to receive paseo/catalog");
  const probePid = f.catalogCalls()[0].pid;
  assert.notEqual(probePid, prewarmPid, "catalog read must run on an exclusive throwaway probe, not the stale prewarm child");
  assert(
    f.lifecycle().some((e) => e.event === "exit" && e.pid === prewarmPid),
    "idle stale prewarm child should have exited before the throwaway probe started",
  );

  const startedAt = Date.now();
  await c.connection.close();
  await pending;
  const elapsed = Date.now() - startedAt;
  assert(elapsed < 1300, `close() waited for the slow throwaway probe instead of aborting it (${elapsed}ms)`);
  assert(!f.isPidAlive(probePid), "the throwaway probe outlived close()");
  assert(
    f.lifecycle().some((e) => e.event === "exit" && e.pid === probePid),
    "throwaway probe exit should be recorded before close() returns",
  );

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert(!c.events.some((e) => e.type === "catalog"), "closed connection must never publish a catalog");
});

test("concurrent catalog reads for different workspaces complete cleanly through the serialized gate", async (t) => {
  const f = fixture(t);
  const wsA = f.workspace("ws-a");
  const wsB = f.workspace("ws-b");
  const c = await f.connect();
  const [a, b] = await Promise.all([readCatalog(c, "a1", wsA), readCatalog(c, "b1", wsB)]);
  assert.equal(a.models[0].label, "Alpha");
  assert.equal(b.models[0].label, "Alpha");
  const callsAfterCold = f.catalogCalls().length;
  assert.equal(callsAfterCold, 2);

  // Both workspaces are now cached independently; re-reading either sends no RPC.
  const [a2, b2] = await Promise.all([readCatalog(c, "a2", wsA), readCatalog(c, "b2", wsB)]);
  assert.equal(a2.models[0].label, "Alpha");
  assert.equal(b2.models[0].label, "Alpha");
  assert.equal(f.catalogCalls().length, callsAfterCold);
});
