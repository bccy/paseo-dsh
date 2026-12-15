require("./register-typescript.cjs");

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { PassThrough, Writable } = require("node:stream");
const { test } = require("node:test");
const { clearTimeout: clearDeadline } = require("node:timers");
const { setImmediate: nextTick } = require("node:timers/promises");
const { dshHome, ensurePaseoProfile, profileDir, profileName } = require("../server/bootstrap.ts");
const { DshProcess, normalizeDshEnv, resolveDshBinary } = require("../server/dsh-process.ts");
const { ensureIdentityBashEnvScript } = require("../server/identity-env.ts");
const { catalogFingerprint } = require("../server/catalog-cache.ts");

const posix = { skip: process.platform === "win32", timeout: 10000 };
const handlers = {
  onLog() {}, onExit() {}, onStatus() {}, onEvent() {}, onProtocolError: assert.fail,
  onQuestion: async () => ({ answers: [] }),
};

function isolate(context) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ppc-")));
  const cwd = process.cwd();
  const env = process.env;
  context.after(() => {
    process.chdir(cwd);
    process.env = env;
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  process.env = {
    HOME: root, USERPROFILE: root, TMPDIR: root, DSH_HOME: join(root, "home"),
    PASEO_SERVER_BROWSER_DATA: join(root, "browser"),
    PASEO_HOME: join(root, "paseo"), DSH_PASEO_PROFILE: "测试", PATH: join(root, "bin"),
  };
  return root;
}

function createProcess(options = {}) {
  return new DshProcess({
    ...handlers, sessionId: "root", cwd: process.cwd(), route: { provider: "fixture", model: "base" },
    deferRoute: true, ...options,
  });
}

function executable(file) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}
    if (process.argv.includes("--version")) {
      require("node:fs").writeFileSync(process.env.FINGERPRINT_LOG, JSON.stringify({
        binary: process.argv[1], home: process.env.DSH_HOME, cwd: process.cwd(),
      }));
      process.exit(0);
    }
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id } = JSON.parse(line);
      const result = { binary: process.argv[1], home: process.env.DSH_HOME, cwd: process.cwd(),
        hook: process.env.BASH_ENV, profile: process.argv[3] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  `, { mode: 0o755 });
}

test("PPC-02 relative home, binary and catalog share the plugin base across cwd changes", posix, async context => {
  const root = isolate(context);
  const cwd = join(root, "stable");
  const binary = join(root, "bin", "dsh");
  process.env.DSH_HOME = "./home";
  process.env.DSH_BINARY = "./bin/dsh";
  process.env.FINGERPRINT_LOG = join(root, "fingerprint.json");
  executable(binary);
  executable(join(cwd, "bin", "dsh"));
  const provision = ensurePaseoProfile();
  const env = normalizeDshEnv({ DSH_BINARY: "ignored" });
  assert.equal(env.DSH_HOME, dshHome());
  assert.equal(env.DSH_BINARY, binary);
  assert.equal(env.DSH_PASEO_PROFILE, profileName());
  const options = { home: env.DSH_HOME, profile: env.DSH_PASEO_PROFILE, env, binary: env.DSH_BINARY, cwd };
  catalogFingerprint(options);
  const runtime = createProcess({ cwd, env: { DSH_BINARY: "ignored" } });
  context.after(async () => {
    runtime.kill();
    await runtime.waitForExit(1000);
  });
  await runtime.start();
  const result = await runtime.catalog();
  assert.equal(result.cwd, cwd);
  assert.equal(result.home, options.home);
  assert.equal(result.binary, binary);
  assert.deepEqual(JSON.parse(readFileSync(env.FINGERPRINT_LOG, "utf8")), {
    binary: result.binary, home: result.home, cwd: result.cwd,
  });
  assert.equal(profileDir(result.profile, result.home), provision.dir);
  assert.equal(result.profile, "测试");
  assert.ok(result.hook.startsWith(join(options.home, "paseo")) && existsSync(result.hook));
});

test("PPC-04 POSIX lookup prioritizes explicit, PATH, then executable user install", posix, async context => {
  const root = isolate(context);
  const fallback = join(root, ".local", "bin", "dsh");
  const primary = join(root, "bin", "dsh");
  const launch = async () => {
    const runtime = createProcess();
    try {
      await runtime.start();
      return (await runtime.catalog()).binary;
    } finally {
      runtime.kill();
      await runtime.waitForExit(1000);
    }
  };
  assert.equal(childProcess.spawnSync(resolveDshBinary(), [], { env: process.env }).error.code, "ENOENT");
  executable(fallback);
  mkdirSync(dirname(primary), { recursive: true });
  writeFileSync(primary, "", { mode: 0o600 });
  assert.equal(resolveDshBinary(), fallback);
  assert.equal(await launch(), fallback);
  rmSync(primary);
  executable(primary);
  assert.equal(await launch(), primary);
  process.env.DSH_BINARY = fallback;
  assert.equal(await launch(), fallback);
  process.env.DSH_BINARY = "./missing";
  await assert.rejects(launch(), /refusing to fall back/);
});

test("PPC-06 invalid profile names fail before bootstrap or process writes", async context => {
  const root = isolate(context);
  const spawn = context.mock.method(childProcess, "spawn", () => assert.fail("invalid profile reached spawn"));
  for (const name of ["", ".", "..", "../escaped", "nested/name", "nested\\name", "node_modules", "desktop", "Desktop"]) {
    process.env.DSH_PASEO_PROFILE = name;
    assert.throws(ensurePaseoProfile, /invalid or reserved profile name/);
    assert.throws(() => profileDir(name), /invalid or reserved profile name/);
    await assert.rejects(createProcess().start(), /invalid or reserved profile name/);
    assert.equal(existsSync(join(root, "home")), false);
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(profileName({ DSH_PASEO_PROFILE: "测试" }), "测试");
});

test("PPC-05 static BASH_ENV agrees with bash and expansions require an explicit path", posix, context => {
  const root = isolate(context);
  const hook = join(root, "hook ; * [test].sh");
  writeFileSync(hook, "export FIXTURE=loaded\n");
  const run = BASH_ENV => childProcess.execFileSync("/bin/bash", ["--norc", "-c", "printf %s \"$FIXTURE\""], {
    env: { ...process.env, BASH_ENV }, encoding: "utf8",
  });
  const wrap = BASH_ENV => ensureIdentityBashEnvScript({ ...process.env, BASH_ENV });
  assert.equal(run(hook), "loaded");
  assert.equal(run(wrap(hook)), run(hook));
  writeFileSync("init.sh", "export FIXTURE=expanded\n");
  for (const expression of ["$HOME/init.sh", "${HOME}/init.sh", "~/init.sh"]) {
    assert.equal(run(expression), "expanded");
    assert.throws(() => wrap(expression), /BASH_ENV.*absolute/);
  }
  assert.throws(() => wrap("$(touch marker)"), /BASH_ENV.*absolute/);
  assert.equal(existsSync("marker"), false);
});

async function fakeBridge(context, options = {}, stdin) {
  isolate(context);
  process.env.DSH_BINARY = process.execPath;
  const frames = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: stdin ?? new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 12345,
  });
  context.mock.method(childProcess, "spawn", () => child);
  if (stdin) {
    stdin.on("data", text => frames.push(JSON.parse(text)));
  } else {
    child.stdin.write = text => {
      frames.push(JSON.parse(text));
      return !child.blocked;
    };
  }
  const reply = (frame, response = { result: {} }) => {
    child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...response }) + "\n");
  };
  const runtime = createProcess(options);
  await runtime.start();
  const deadline = setTimeout(() => assert.fail("bridge did not settle"), 3000);
  context.after(() => {
    clearDeadline(deadline);
    if (runtime.running) child.emit("exit", 0, null);
  });
  return { runtime, child, frames, reply };
}

async function sharedTransport(context, options = {}) {
  const { PaseoTransport } = await import("../../dsh-bridge/lib/transport.js");
  const peer = await fakeBridge(context, options, new PassThrough());
  const replies = [];
  const failures = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, done) {
      if (chunk.length) {
        replies.push(JSON.parse(chunk));
        peer.child.stdout.write(chunk);
      }
      done();
    },
  });
  const transport = new PaseoTransport(peer.child.stdin, output, {
    maxOutboundQueueBytes: 512, onFailure: error => failures.push(error),
  });
  context.after(() => transport.close());
  transport.start();
  const saturate = async () => {
    await transport.flush();
    output.cork();
    const params = { sessionId: "root", event: { text: "" } };
    const empty = JSON.stringify({ jsonrpc: "2.0", method: "session.event", params }) + "\n";
    params.event.text = "x".repeat(512 - Buffer.byteLength(empty));
    transport.notify("session.event", params);
    assert.equal(output.writableLength, 512);
    assert.equal(output.writableNeedDrain, true);
  };
  const drain = async () => {
    output.uncork();
    await transport.flush();
    assert.deepEqual(failures, []);
  };
  return { ...peer, transport, replies, saturate, drain };
}

test("P2-03 a saturated bridge preserves the executed close receipt across timeout and MCP reattachment", async context => {
  const { runtime, frames, transport, replies, saturate, drain } = await sharedTransport(context);
  const mounted = [];
  let live = false;
  let disposals = 0;
  transport.onRequest((method, params) => {
    assert.equal(params.sessionId, "same");
    if (method === "initialize") return {};
    if (method === "paseo/mcp/set") {
      if (live) throw new Error("agent still owns the previous MCP scope");
      mounted.push(params.entries[0].config.command);
      return { accepted: true, mounted: true, entries: params.entries.length };
    }
    if (method === "session/prompt") {
      live = true;
      return { messageId: "accepted" };
    }
    if (method === "session/close") {
      disposals++;
      const closed = live;
      live = false;
      return { closed };
    }
    assert.fail(method);
  });
  const childFrames = [];
  const attach = owner => runtime.attachSession("same", {
    ...handlers,
    onChildOpened: notice => childFrames.push([owner, notice.sessionId]),
    onOutputError: (message, producer) => childFrames.push([owner, producer]),
  }, {
    identity: { agentId: owner }, mcpServers: { tool: { type: "stdio", command: owner } },
  });
  await attach("old");
  await saturate();
  const prompt = Promise.allSettled([runtime.prompt("same", "start")]);
  await nextTick();
  assert.equal(live, true);
  transport.notify("session.child-opened", { sessionId: "old-child", parentSessionId: "same" });
  transport.notify("session.event", { sessionId: "old-child", event: { text: "dropped" } });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = runtime.closeSession("same");
  await nextTick();
  assert.equal(disposals, 1);
  const close = frames.at(-1);
  assert.equal(close.method, "session/close");
  assert.ok(!replies.some(frame => frame.id === close.id));
  context.mock.timers.tick(10_001);
  await closing;
  const reopened = Promise.allSettled([attach("new")]);
  await nextTick();
  assert.equal(frames.at(-1), close);
  await drain();
  const [accepted] = await prompt;
  assert.equal(accepted.status, "fulfilled");
  assert.equal(accepted.value.messageId, "accepted");
  assert.deepEqual(replies.filter(frame => frame.id === close.id), [{ jsonrpc: "2.0", id: close.id, result: { closed: true } }]);
  assert.deepEqual(await reopened, [{ status: "fulfilled", value: undefined }]);
  assert.equal(disposals, 1);
  assert.deepEqual(frames.map(frame => frame.method), [
    "initialize", "paseo/mcp/set", "session/prompt", "session/close", "initialize", "paseo/mcp/set",
  ]);
  assert.equal(frames[4].params.identity.agentId, "new");
  assert.deepEqual(mounted, ["old", "new"]);
  transport.notify("session.child-opened", { sessionId: "new-child", parentSessionId: "same" });
  await transport.flush();
  assert.deepEqual(childFrames, [["new", "new-child"]]);
});

test("P2-03 an RPC error after close execution keeps the id fenced without retry", async context => {
  const { runtime, frames, transport, saturate, drain } = await sharedTransport(context);
  transport.onRequest(() => { throw new Error("unconfirmed disposal"); });
  await saturate();
  const closing = runtime.closeSession("root");
  await nextTick();
  await drain();
  await closing;
  await assert.rejects(runtime.attachSession("root", handlers), /previous close.*unconfirmed/);
  assert.deepEqual(frames.map(frame => frame.method), ["session/close"]);
});

test("P1-06 saturated child announcements route output loss only to the child's current owner", async context => {
  const seen = [];
  const observe = owner => ({
    ...handlers,
    onChildOpened: notice => seen.push([owner, "open", notice.sessionId]),
    onOutputError(message, producer) { seen.push([owner, "error", producer, message]); },
    onStatus: (status, producer) => seen.push([owner, status, producer]),
  });
  const { runtime, transport, saturate, drain } = await sharedTransport(context, {
    initializeRoute: false, ...observe("root"),
  });
  await runtime.attachSession("other", observe("other"));
  transport.notify("session.child-opened", { sessionId: "child", parentSessionId: "root" });
  await saturate();
  transport.notify("session.child-opened", { sessionId: "child", parentSessionId: "other" });
  transport.notify("session.event", { sessionId: "child", event: { text: "lost" } });
  transport.notify("session.status", { sessionId: "child", status: "idle" });
  await drain();
  assert.deepEqual(seen.map(row => row.slice(0, 3)), [
    ["root", "open", "child"], ["other", "open", "child"], ["other", "error", "child"], ["other", "idle", "child"],
  ]);
  assert.match(seen[2][3], /queue full/);
});

test("P1-06 a grandchild's output error follows its held opening before the terminal status", async context => {
  const seen = [];
  const { child } = await fakeBridge(context, {
    initializeRoute: false,
    onChildOpened: notice => seen.push(["open", notice.sessionId]),
    onOutputError: (reason, producer) => seen.push([reason, producer]),
    onStatus: (status, producer) => seen.push([status, producer]),
  });
  const send = (method, params) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  send("session.child-opened", { sessionId: "grandchild", parentSessionId: "child" });
  send("paseo/output-error", { sessionId: "grandchild", message: "queue full" });
  send("session.status", { sessionId: "grandchild", status: "idle" });
  assert.deepEqual(seen, []);
  send("session.child-opened", { sessionId: "child", parentSessionId: "root" });
  await nextTick();
  assert.deepEqual(seen, [["open", "child"], ["open", "grandchild"], ["queue full", "grandchild"], ["idle", "grandchild"]]);
});

for (const hold of ["initialize", "paseo/mcp/set"]) {
  test(`PPC-01 reopening during ${hold} invalidates the old attachment even with reused handlers`, async context => {
    const { runtime, frames, reply } = await fakeBridge(context);
    const attach = owner => runtime.attachSession("same", handlers, {
      identity: { agentId: owner }, cwd: join(process.cwd(), owner), systemPrompt: owner,
      route: { provider: "fixture", model: owner }, mcpServers: { fixture: { type: "stdio", command: owner } },
    });
    const old = attach("old");
    await nextTick();
    assert.equal(frames[0].method, "initialize");
    assert.equal(frames[0].params.identity.agentId, "old");
    if (hold === "paseo/mcp/set") {
      reply(frames[0]);
      await nextTick();
    }
    const held = frames.at(-1);
    assert.equal(held.method, hold);
    const closing = runtime.closeSession("same");
    const reopened = attach("new");
    const retired = assert.rejects(old, /closed/);
    assert.equal(frames.at(-1).method, "session/close");
    reply(held);
    await nextTick();
    assert.equal(frames.at(-1).method, "session/close");
    await retired;
    const afterClose = frames.length;
    reply(frames.at(-1), { result: { closed: true } });
    await closing;
    await nextTick();
    const init = frames.at(-1);
    assert.equal(init.method, "initialize");
    assert.deepEqual(init.params.identity, { agentId: "new" });
    assert.equal(init.params.cwd, join(process.cwd(), "new"));
    assert.equal(init.params.model, "new");
    assert.equal(init.params.systemPrompt, "new");
    reply(init);
    await nextTick();
    const mcp = frames.at(-1);
    assert.equal(mcp.params.entries[0].config.command, "new");
    reply(mcp);
    await reopened;
    assert.deepEqual(frames.slice(afterClose).map(frame => frame.method), ["initialize", "paseo/mcp/set"]);
  });
}

test("P2-03 a blocked close survives its deadline and fences the next identity and MCP until receipt", async context => {
  const { runtime, child, frames, reply } = await fakeBridge(context);
  const statuses = [];
  const open = owner => runtime.attachSession("same", { ...handlers, onStatus: status => statuses.push(status) }, {
    identity: { agentId: owner }, mcpServers: { tool: { type: "stdio", command: owner } },
  });
  const old = open("old");
  await nextTick();
  reply(frames[0]);
  await nextTick();
  reply(frames[1]);
  await old;
  child.blocked = true;
  const other = runtime.catalog();
  await nextTick();
  const blocker = frames.at(-1);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = runtime.closeSession("same");
  context.mock.timers.tick(10_001);
  await closing;
  const reopened = open("new");
  await nextTick();
  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session.status", params: { sessionId: "same", status: "idle" } }) + "\n");
  reply(blocker);
  await other;
  child.blocked = false;
  child.stdin.emit("drain");
  await nextTick();
  assert.deepEqual(frames.slice(3).map(frame => frame.method), ["session/close"]);
  assert.deepEqual(statuses, []);
  assert.equal(frames[3].params.sessionId, "same");
  reply(frames[3], { result: { closed: true } });
  await nextTick();
  assert.equal(frames[4].params.identity.agentId, "new");
  reply(frames[4]);
  await nextTick();
  assert.equal(frames[5].params.entries[0].config.command, "new");
  reply(frames[5], { result: { mounted: true } });
  await reopened;
  assert.deepEqual(frames.slice(3).map(frame => frame.method), ["session/close", "initialize", "paseo/mcp/set"]);
});

test("P2-03 an unanswered close blocks only that id, never replays, and accepts a late receipt", async context => {
  const { runtime, frames, reply } = await fakeBridge(context, { maxPendingRequests: 1 });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = runtime.closeSession("root");
  context.mock.timers.tick(10_001);
  await closing;
  const refused = assert.rejects(runtime.attachSession("root", handlers), /close/i);
  await nextTick();
  const other = runtime.catalog();
  await nextTick();
  assert.deepEqual(frames.map(frame => frame.method), ["session/close", "paseo/catalog"]);
  reply(frames[1]);
  await other;
  context.mock.timers.tick(35_001);
  await refused;
  await runtime.closeSession("root");
  assert.equal(frames.length, 2);
  reply(frames[0], { result: { closed: false } });
  await nextTick();
  const reopened = runtime.attachSession("root", handlers);
  await nextTick();
  reply(frames[2]);
  await nextTick();
  reply(frames[3]);
  await reopened;
  assert.deepEqual(frames.slice(2).map(frame => frame.method), ["initialize", "paseo/mcp/set"]);
});

test("P2-03 a close refused by the pending limit is sent once capacity returns without a reopen", async context => {
  const { runtime, frames, reply } = await fakeBridge(context, { maxPendingRequests: 1 });
  const other = runtime.catalog();
  await nextTick();
  const closing = runtime.closeSession("root");
  await nextTick();
  assert.equal(frames.length, 1);
  reply(frames[0]);
  await other;
  await nextTick();
  assert.equal(frames[1]?.method, "session/close");
  reply(frames[1], { result: { closed: true } });
  await closing;
  assert.equal(frames.length, 2);
});

test("P2-03 a buffered write frees close capacity without drain or another request", async context => {
  const stdin = new PassThrough();
  const { runtime, frames, reply } = await fakeBridge(context, { maxOutboundQueueBytes: 128 }, stdin);
  stdin.cork();
  const other = runtime.catalog();
  await nextTick();
  assert.ok(stdin.writableLength > 0 && !stdin.writableNeedDrain);
  const closing = runtime.closeSession("root");
  await nextTick();
  stdin.uncork();
  await nextTick();
  assert.deepEqual(frames.map(frame => frame.method), ["paseo/catalog", "session/close"]);
  reply(frames[0]);
  reply(frames[1], { result: { closed: true } });
  await Promise.all([closing, other]);
});

test("P2-03 closing a waiting attachment cannot publish it later or duplicate the old close", async context => {
  const { runtime, frames, reply } = await fakeBridge(context);
  const closing = runtime.closeSession("root");
  const retired = assert.rejects(runtime.attachSession("root", handlers), /closed/);
  await runtime.closeSession("root");
  const next = runtime.attachSession("root", handlers, { identity: { agentId: "replacement" } });
  reply(frames[0], { result: { closed: true } });
  await Promise.all([closing, retired]);
  await nextTick();
  assert.equal(frames[1].params.identity.agentId, "replacement");
  reply(frames[1]);
  await nextTick();
  reply(frames[2]);
  await next;
  assert.deepEqual(frames.map(frame => frame.method), ["session/close", "initialize", "paseo/mcp/set"]);
});

test("P2-03 an invalid close receipt never permits a new attachment", async context => {
  const { runtime, frames, reply } = await fakeBridge(context);
  const closing = runtime.closeSession("root");
  reply(frames[0], { result: {} });
  await closing;
  await assert.rejects(runtime.attachSession("root", handlers), /close.*malformed/);
  assert.equal(frames.length, 1);
});

test("P1-03 a synchronous write failure and an unusable pipe both reject cancel as unsent", async context => {
  const { runtime, child } = await fakeBridge(context, { initializeRoute: false, onProtocolError() {} });
  child.stdin.write = () => { throw new Error("cannot write"); };
  await assert.rejects(runtime.cancel("same"), { delivery: "not_sent", message: /cannot write/ });
  child.stdin.destroy();
  await assert.rejects(runtime.cancel("same"), { delivery: "not_sent", message: /destroyed/ });
});

test("P1-03 cancel distinguishes preflight, capacity, queued and issued failures on the same pipe", async context => {
  const { runtime, child, frames } = await fakeBridge(context, { initializeRoute: false, maxPendingRequests: 2 });
  child.blocked = true;
  const issued = runtime.cancel("issued");
  const queued = runtime.cancel("queued");
  const settled = Promise.allSettled([issued, queued]);
  await assert.rejects(runtime.cancel("overflow"), { delivery: "not_sent", message: /too many requests/ });
  child.emit("exit", 1, null);
  const [first, second] = await settled;
  assert.equal(first.reason.delivery, "unknown");
  assert.equal(second.reason.delivery, "not_sent");
  await assert.rejects(runtime.cancel("ended"), { delivery: "not_sent", message: /not running/ });
  assert.deepEqual(frames.map(frame => frame.params.sessionId), ["issued"]);
});

test("P1-03 the cancel budget includes preparation and cannot fire after late readiness", async context => {
  const { runtime, frames, reply } = await fakeBridge(context);
  const opening = runtime.attachSession("same", handlers);
  await nextTick();
  await assert.rejects(runtime.cancel("same", 15), { delivery: "not_sent", message: /session\/cancel/ });
  reply(frames[0]);
  await nextTick();
  reply(frames[1]);
  await opening;
  assert.deepEqual(frames.map(frame => frame.method), ["initialize", "paseo/mcp/set"]);
});

test("PPC-03 expired cancel gives back its queue budget and cannot cross drain", async context => {
  const { runtime, frames, child, reply } = await fakeBridge(context, {
    initializeRoute: false, maxOutboundQueueBytes: 350,
  });
  child.blocked = true;
  const issued = runtime.cancel("issued", 30);
  const before = runtime.cancel("before", 1000);
  const expired = runtime.cancel("gone".repeat(32), 30);
  await nextTick();
  const timeouts = Promise.allSettled([issued, expired]);
  await assert.rejects(runtime.cancel("next".repeat(32), 1000), { delivery: "not_sent", message: /queue.*full/ });
  const [sent, unsent] = await timeouts;
  assert.equal(frames.length, 1);
  const after = runtime.cancel("next".repeat(32), 1000);
  await nextTick();
  child.blocked = false;
  child.stdin.emit("drain");
  for (const frame of frames) reply(frame);
  await Promise.all([before, after]);
  assert.deepEqual(frames.map(frame => frame.params.sessionId), ["issued", "before", "next".repeat(32)]);
  assert.equal(sent.reason.delivery, "unknown");
  assert.equal(unsent.reason.delivery, "not_sent");
});

test("output errors are routed to the producing session without ending the shared process", async context => {
  const errors = [];
  const { child, runtime } = await fakeBridge(context, {
    initializeRoute: false, onOutputError: (reason, session) => errors.push([session, reason]),
  });
  const notify = (method, params) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  notify("session.child-opened", { sessionId: "child", parentSessionId: "root" });
  for (const sessionId of ["child", "other", "root"]) notify("paseo/output-error", { sessionId, message: "queue full" });
  await nextTick();
  assert.deepEqual(errors, [["child", "queue full"], ["root", "queue full"]]);
  assert.ok(runtime.running);
});

test("the bridge withdraws one question by request and producer without answering it twice", async context => {
  const pending = [];
  const { frames, child } = await fakeBridge(context, {
    initializeRoute: false,
    onQuestion(request, sessionId, signal) {
      return new Promise((resolve, reject) => {
        pending.push({ sessionId, signal, resolve });
        signal.addEventListener("abort", () => reject(new Error("withdrawn")), { once: true });
      });
    },
  });
  const notify = (method, params, id) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
  notify("session.child-opened", { sessionId: "child", parentSessionId: "root" });
  notify("paseo/question", { sessionId: "child", requestId: "1", questions: [] }, 1);
  notify("paseo/question", { sessionId: "root", requestId: "2", questions: [] }, 2);
  await nextTick();
  assert.deepEqual(pending.map(entry => entry.sessionId), ["child", "root"]);
  notify("paseo/question-cancelled", { sessionId: "root", requestId: "1" });
  assert.equal(pending[0].signal.aborted, false);
  notify("paseo/question-cancelled", { sessionId: "child", requestId: "1" });
  await nextTick();
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  pending[1].resolve({ answers: [] });
  await nextTick();
  assert.deepEqual(frames, [{ jsonrpc: "2.0", id: 2, result: { answers: [] } }]);
});

test("PPC-07 malformed replies settle once before timeout or exit, other requests still complete", async context => {
  const { runtime, frames, child, reply } = await fakeBridge(context, { initializeRoute: false });
  for (const response of [
    ...[null, false, "bad", [], {}, { message: 3 }, { code: "x", message: "bad" }].map(error => ({ error })),
    {}, { result: {}, error: { code: -32600, message: "conflict" } },
  ]) {
    const failed = assert.rejects(runtime.cancel("invalid", 100), /malformed.*response/i);
    const good = runtime.cancel("valid", 100);
    await nextTick();
    reply(frames.at(-2), response);
    reply(frames.at(-2));
    reply(frames.at(-1));
    await Promise.all([failed, good]);
  }
  const valid = assert.rejects(runtime.cancel("refused", 100), /ordinary refusal/);
  await nextTick();
  reply(frames.at(-1), { error: { code: -32603, message: "ordinary refusal" } });
  await valid;
  await assert.rejects(runtime.cancel("timeout", 10), /did not answer/);
  reply(frames.at(-1), { error: null });
  const pending = assert.rejects(runtime.cancel("closing", 100), /malformed.*response/i);
  await nextTick();
  reply(frames.at(-1), { error: null });
  child.emit("exit", 0, null);
  await pending;
});
