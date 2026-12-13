const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter, getEventListeners, once } = require("node:events");
const { Writable } = require("node:stream");
const { test } = require("node:test");
const { setImmediate: tick } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");

const source = pathToFileURL(require.resolve("../../dsh-bridge/lib/transport.js")).href;

async function setup(context, output, options = {}) {
  const { PaseoTransport } = await import(source);
  const input = new EventEmitter();
  const failures = [];
  const transport = new PaseoTransport(input, output, { onFailure: error => failures.push(error), ...options });
  transport.start();
  context.after(() => transport.close());
  return { transport, input, failures };
}

function blocked() {
  const frames = [];
  const callbacks = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, callback) {
      if (chunk.length) frames.push(JSON.parse(chunk));
      callbacks.push(callback);
    },
  });
  return { output, frames, callbacks };
}

const childId = "worker";
const turnEvent = (type, turn, reason) => ({
  type, seq: turn * 3 + (type === "turn/start" ? 0 : 2), time: 1700000000000 + turn,
  data: { turn, ...(reason ? { reason } : {}) },
});

async function childStream(context) {
  const { output, frames, callbacks } = blocked();
  const { transport, failures } = await setup(context, output, { maxOutboundQueueBytes: 512 });
  const event = event => transport.notify("session.event", { sessionId: childId, event });
  const start = turn => event(turnEvent("turn/start", turn));
  const end = turn => event(turnEvent("turn/end", turn, { kind: "completed" }));
  const drain = async () => {
    while (callbacks.length) {
      callbacks.shift()();
      await tick();
    }
    assert.deepEqual(failures, []);
  };
  return { event, start, end, transport, drain, frames, callbacks };
}

function childTurns(frames) {
  require("./register-typescript.cjs");
  const { DshChildSession } = require("../server/session.ts");
  const turns = [];
  const child = new DshChildSession({
    id: "root:sub:worker", nativeId: childId, cwd: process.cwd(), subsession: true,
    closed: () => false, log() {}, emit(event) { if (event.type === "session.turn") turns.push(event); },
  });
  child.open("root");
  for (const { method, params } of frames) {
    if (params?.sessionId !== childId) continue;
    if (method === "session.event") child.event(params.event);
    if (method === "session.status") child.status(params.status);
    if (method === "paseo/output-error") child.outputError(params.message);
  }
  return turns;
}

for (const scenario of ["no status", "start before running", "two congested turns"]) {
  test(`child turn boundaries survive a full queue and a clean follow-up: ${scenario}`, async context => {
    const { event, start, end, transport, drain, frames } = await childStream(context);
    const count = scenario === "two congested turns" ? 2 : 1;
    if (scenario === "no status") {
      start(1);
      await drain();
    }
    transport.notify("history", "x".repeat(460));
    for (let turn = 1; turn <= count; turn++) {
      if (scenario !== "no status") start(turn);
      if (scenario === "start before running") transport.notify("session.status", { sessionId: childId, status: "running" });
      event({ type: "assistant/message", seq: turn * 3 + 1, time: 1700000000000 + turn,
        data: { turn, step: 1, message: { role: "assistant", content: [{ type: "text", text: "lost" }] } } });
      end(turn);
    }
    await drain();
    start(count + 1);
    end(count + 1);
    await drain();
    const turns = childTurns(frames);
    const expected = Array.from({ length: count }, () => ["started", "failed"]).flat();
    assert.deepEqual(turns.map(turn => turn.state), [...expected, "started", "completed"]);
    assert.equal(new Set(turns.map(turn => turn.turnId)).size, count + 1);
    for (let index = 0; index < turns.length; index += 2) assert.equal(turns[index].turnId, turns[index + 1].turnId);
    const received = frames.filter(frame => frame.method === "session.event").map(frame => frame.params.event);
    assert.deepEqual(received, Array.from({ length: count + 1 }, (_, index) => [
      turnEvent("turn/start", index + 1), turnEvent("turn/end", index + 1, { kind: "completed" }),
    ]).flat());
    assert.equal(frames.filter(frame => frame.method === "paseo/output-error").length, count);
  });
}

for (const type of ["turn/start", "turn/end"]) {
  test(`oversized ${type} yields a bounded bracket, explicit failure and an independent next turn`, async context => {
    const { event, start, end, drain, frames } = await childStream(context);
    const huge = "界".repeat(400000);
    if (type === "turn/start") {
      event({ ...turnEvent(type, 1), data: { turn: 1, extra: huge } });
      end(1);
    } else {
      start(1);
      event(turnEvent(type, 1, { kind: "error", error: { message: huge, code: "UNKNOWN" } }));
    }
    await drain();
    start(2);
    end(2);
    await drain();
    assert.deepEqual(frames.map(frame => frame.params.event?.type ?? frame.method),
      ["turn/start", "paseo/output-error", "turn/end", "turn/start", "turn/end"]);
    assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame) + "\n") <= 512));
    assert.match(frames[1].params.message, /outbound|oversized/);
    assert.equal(frames[0].params.event.seq, 3);
    assert.equal(frames[2].params.event.seq, 5);
    assert.equal(frames[2].params.event.data.turn, 1);
    if (type === "turn/end") assert.equal(frames[2].params.event.data.reason.kind, "error");
    const turns = childTurns(frames);
    assert.deepEqual(turns.map(turn => turn.state), ["started", "failed", "started", "completed"]);
    assert.equal(turns[0].turnId, turns[1].turnId);
    assert.notEqual(turns[1].turnId, turns[2].turnId);
  });
}

test("a delayed output-error callback cannot clear the next turn's overload marker", async context => {
  const { event, start, end, drain, frames, callbacks } = await childStream(context);
  const drop = () => event({ type: "assistant/message", data: { text: "x".repeat(512) } });
  start(1);
  drop();
  end(1);
  start(2);
  drop();
  for (let index = 0; index < 2; index++) {
    callbacks.shift()();
    await tick();
  }
  drop();
  end(2);
  await drain();
  assert.deepEqual(frames.map(frame => frame.params.event?.type ?? frame.method),
    ["turn/start", "paseo/output-error", "turn/end", "turn/start", "paseo/output-error", "turn/end"]);
});

test("oversized cancellation keeps its terminal kind and does not taint a new turn", async context => {
  const { event, start, end, drain, frames } = await childStream(context);
  start(1);
  event(turnEvent("turn/end", 1, { kind: "aborted", reason: { kind: "user", detail: "x".repeat(512) } }));
  await drain();
  start(2);
  end(2);
  await drain();
  assert.equal(frames[1].method, "paseo/output-error");
  assert.equal(frames[2].params.event.data.reason.kind, "aborted");
  assert.deepEqual(childTurns(frames).map(turn => turn.state), ["started", "canceled", "started", "completed"]);
});

for (const event of ["throw", "callback", "error", "close", "end", "input error"]) {
  test(`bridge ${event} permanently rejects reverse calls and releases signals`, async context => {
    const output = new EventEmitter();
    const failure = new Error("broken pipe");
    const callbacks = [];
    output.write = (text, callback) => {
      if (event === "throw") throw failure;
      callbacks.push(callback);
      return true;
    };
    const { transport, failures, input } = await setup(context, output);
    const controller = new AbortController();
    const requests = ["paseo/question", "paseo/permission"].map(method =>
      transport.request(method, { sessionId: "one" }, controller.signal));
    const settled = Promise.allSettled(requests);
    if (event === "callback") callbacks[0](failure);
    if (event === "error" || event === "close") output.emit(event, failure);
    if (event === "end") input.emit("end");
    if (event === "input error") input.emit("error", failure);
    await tick();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    const results = await settled;
    assert.ok(results.every(result => result.status === "rejected" && result.reason === results[0].reason));
    await assert.rejects(transport.request("paseo/question", {}), error => error === results[0].reason);
    await assert.rejects(transport.flush(), error => error === results[0].reason);
    output.emit("close");
    if (event !== "end") assert.deepEqual(failures, [results[0].reason]);
    assert.equal(input.listenerCount("data"), 0);
  });
}

test("a batch of failed write callbacks and the stream error report a single failure", async context => {
  let fail;
  const output = new Writable({ write(chunk, encoding, callback) { fail = callback; } });
  const { transport, failures } = await setup(context, output);
  for (let count = 0; count < 32; count++) transport.notify("item", count);
  const flushed = assert.rejects(transport.flush(), /broken/);
  fail(new Error("broken"));
  await flushed;
  await tick();
  assert.equal(failures.length, 1);
  assert.equal(output.listenerCount("error"), 0);
});

test("real child handles EPIPE with stdin still open", { timeout: 5000 }, async context => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { PaseoTransport } from ${JSON.stringify(source)};
    const transport = new PaseoTransport(process.stdin, process.stdout, {
      onFailure(error) {
        process.stderr.write(error.code);
        process.stdin.pause();
      },
    });
    transport.start();
    transport.onRequest(() => ({}));
    transport.notify("ready");
  `], { stdio: "pipe" });
  context.after(() => { if (child.exitCode === null) child.kill(); });
  let diagnostic = "";
  child.stderr.on("data", chunk => { diagnostic += chunk; });
  const exit = once(child, "exit");
  await once(child.stdout, "data");
  child.stdout.destroy();
  child.stdin.write('{"id":1,"method":"ping"}\n');
  const [code] = await exit;
  assert.equal(code, 0, diagnostic);
  assert.match(diagnostic, /EPIPE/);
});

test("drain resumes one FIFO across sessions, replies and a flush barrier", async context => {
  const { output, frames, callbacks } = blocked();
  const { transport, input } = await setup(context, output);
  transport.onRequest(() => "done");
  transport.notify("first", { sessionId: "one" });
  const bytes = output.writableLength;
  input.emit("data", '{"id":7,"method":"ping"}\n');
  await tick();
  transport.notify("last", { sessionId: "two" });
  const flush = transport.flush();
  assert.equal(output.writableLength, bytes);
  assert.equal(output.listenerCount("drain"), 1);
  for (let count = 1; count <= 3; count++) {
    assert.equal(frames.length, count);
    callbacks.shift()();
    await tick();
  }
  callbacks.shift()?.();
  await flush;
  assert.deepEqual(frames.map(frame => frame.method ?? frame.result), ["first", "done", "last"]);
  assert.equal(output.listenerCount("drain"), 0);
});

test("overload counts UTF-8 and buffered bytes without rejecting another session's pending question", async context => {
  const { output, frames, callbacks } = blocked();
  const { transport, input, failures } = await setup(context, output, { maxOutboundQueueBytes: 256 });
  const request = transport.request("paseo/question", { sessionId: "one" });
  const settled = Promise.allSettled([request]);
  transport.notify("two", "界".repeat(15));
  assert.equal(failures.length, 0);
  for (let index = 0; index < 5000; index++) {
    transport.notify("session.event", { sessionId: "three", event: { type: "delta", data: "界".repeat(15) } });
  }
  assert.equal(failures.length, 0);
  input.emit("data", `${JSON.stringify({ id: frames[0].id, result: "accepted" })}\n`);
  assert.deepEqual(await settled, [{status:"fulfilled", value:"accepted"}]);
  transport.notify("session.status", { sessionId: "three", status: "idle" });
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  assert.deepEqual(frames.map(frame => frame.method), ["paseo/question", "two", "paseo/output-error", "session.status"]);
  assert.equal(frames[2].params.sessionId, "three");
  assert.match(frames[2].params.message, /outbound.*256/i);
  transport.notify("after", { sessionId: "one" });
  callbacks.shift()();
  await tick();
  assert.equal(frames.at(-1).method, "after");
  assert.equal(output.listenerCount("drain"), 0);
});

test("a single oversize request or reply is scoped to its own RPC", async context => {
  const frames = [];
  const output = new Writable({ write(chunk, encoding, callback) { if (chunk.length) frames.push(JSON.parse(chunk)); callback(); } });
  const { transport, input, failures } = await setup(context, output, { maxOutboundQueueBytes: 512, maxPendingRequests: 1 });
  const tooLarge = "界".repeat(512);
  const controller = new AbortController();
  await assert.rejects(transport.request("paseo/question", { sessionId: "big", tooLarge }, controller.signal), /outbound.*512/);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const next = transport.request("paseo/question", { sessionId: "other" });
  assert.equal(frames.length, 1);
  input.emit("data", `${JSON.stringify({ id: frames[0].id, result: "ok" })}\n`);
  assert.equal(await next, "ok");
  transport.onRequest(method => method === "big" ? tooLarge : "small");
  input.emit("data", '{"id":91,"method":"big"}\n{"id":92,"method":"next"}\n');
  await tick();
  await transport.flush();
  assert.deepEqual(frames.slice(1).map(frame => frame.id), [91, 92]);
  assert.match(frames[1].error.message, /outbound.*512/);
  assert.equal(frames[2].result, "small");
  assert.equal(failures.length, 0);
});

test("only small lifecycle and mutation receipts can borrow the reserve, in FIFO order", async context => {
  const { output, frames, callbacks } = blocked();
  const history = "界".repeat(8192);
  const limit = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 0, result: history }) + "\n");
  const { transport, input, failures } = await setup(context, output, { maxOutboundQueueBytes: limit });
  const writes = ["initialize", "session/prompt", "session/cancel", "session/close", "paseo/command/run",
    "paseo/revert", "paseo/permission/set", "paseo/jobs/stop", "paseo/archive", "paseo/unarchive",
    "paseo/plan/set", "paseo/config/set", "paseo/mcp/set", "paseo/settings/set", "shutdown"];
  const reads = ["paseo/catalog", "paseo/commands", "paseo/permission", "paseo/usage", "paseo/jobs",
    "paseo/goal", "paseo/presets", "paseo/sessions", "paseo/history", "paseo/subagents", "paseo/plan/get",
    "paseo/settings/list", "paseo/projections", "paseo/translate", "paseo/activity", "unknown"];
  const methods = ["paseo/history", ...writes, ...reads, "paseo/command/run", "session/close"];
  transport.onRequest((method, { id }) => {
    if (id === 0) return history;
    if (id === methods.length - 2) return { text: "界".repeat(8000) };
    return { method };
  });
  input.emit("data", methods.map((method, id) => JSON.stringify({ id, method, params: { id } }) + "\n").join(""));
  await tick();
  assert.equal(output.writableLength, limit);
  assert.equal(frames.length, 1);
  const flush = transport.flush();
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  await flush;
  assert.deepEqual(frames.map(frame => frame.id), methods.map((method, id) => id));
  assert.deepEqual(frames.slice(1, writes.length + 1).map(frame => frame.result?.method), writes);
  for (const frame of frames.slice(writes.length + 1, -1)) assert.match(frame.error.message, /outbound queue full/);
  assert.equal(frames.at(-1).result.method, "session/close");
  assert.deepEqual(failures, []);
});

test("a single oversized mutation reply cannot borrow capacity, even with an empty queue", async context => {
  const { output, frames, callbacks } = blocked();
  const { transport, input, failures } = await setup(context, output, { maxOutboundQueueBytes: 256 });
  transport.onRequest(method => method === "paseo/revert" ? "界".repeat(90) : { closed: true });
  input.emit("data", '{"id":1,"method":"paseo/revert"}\n{"id":2,"method":"session/close"}\n');
  await tick();
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  assert.match(frames[0].error.message, /outbound.*256/);
  assert.deepEqual(frames[1].result, { closed: true });
  assert.deepEqual(failures, []);
});

test("child announcement reports admission and never claims success after a write failure", async context => {
  const { output, frames, callbacks } = blocked();
  const { transport, failures } = await setup(context, output, { maxOutboundQueueBytes: 512 });
  const child = { sessionId: "child", parentSessionId: "root" };
  assert.equal(transport.notify("session.child-opened", { ...child, parentSessionId: "界".repeat(512) }), false);
  assert.equal(transport.notify("session.child-opened", child), true);
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  assert.deepEqual(frames.map(frame => frame.method), ["paseo/output-error", "session.child-opened"]);
  assert.deepEqual(failures, []);
  transport.close();
  assert.equal(transport.notify("session.child-opened", child), false);
  const broken = new EventEmitter();
  broken.write = () => { throw new Error("broken pipe"); };
  const other = await setup(context, broken);
  assert.equal(other.transport.notify("session.child-opened", child), false);
  assert.equal(other.failures.length, 1);
});

test("a huge label still establishes the child edge before status under congestion", async context => {
  const { output, frames, callbacks } = blocked();
  const { transport, failures } = await setup(context, output, { maxOutboundQueueBytes: 512 });
  transport.notify("history", "x".repeat(460));
  const label = "标题" + "\u0000😀".repeat(200000);
  const child = { sessionId: "child", parentSessionId: "parent", label, cwd: "x".repeat(4096) };
  assert.equal(transport.notify("session.child-opened", child), true);
  transport.notify("session.status", { sessionId: child.sessionId, status: "running" });
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  assert.deepEqual(frames.map(frame => frame.method), ["history", "session.child-opened", "session.status"]);
  const notice = frames[1];
  assert.equal(notice.params.sessionId, child.sessionId);
  assert.equal(notice.params.parentSessionId, child.parentSessionId);
  assert.match(notice.params.label, /^标题.*…$/u);
  assert.ok(notice.params.label.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(notice) + "\n") <= 512);
  assert.equal(child.label, label);
  assert.deepEqual(failures, []);
});

test("control reserve exhaustion rejects the child announcement and fails the pipe once", async context => {
  const { output, frames } = blocked();
  const { transport, failures } = await setup(context, output, { maxOutboundQueueBytes: 16384 });
  const child = { sessionId: "child", parentSessionId: "root", label: "x".repeat(16000) };
  let accepted = 0;
  while (accepted < 100 && transport.notify("session.child-opened", child)) accepted++;
  assert.ok(accepted > 1 && accepted < 100);
  assert.equal(transport.notify("session.child-opened", child), false);
  assert.equal(frames.length, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /reserve exhausted/);
  await assert.rejects(transport.flush(), error => error === failures[0]);
});

test("an oversized history at the production limit leaves another session able to replay", async context => {
  const frames = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (chunk.length) {
        assert.ok(chunk.length < 1024);
        frames.push(JSON.parse(chunk));
      }
      callback();
    },
  });
  const { transport, input, failures } = await setup(context, output);
  transport.onRequest((method, params) => {
    assert.equal(method, "paseo/history");
    const text = params.sessionId === "large" ? "界".repeat(Math.ceil(64 * 1024 * 1024 / 3)) : params.sessionId;
    return { available: true, events: [{ type: "assistant/message", data: { text } }] };
  });
  const requests = ["before", "large", "after"].map((sessionId, id) =>
    JSON.stringify({ jsonrpc: "2.0", method: "paseo/history", id, params: { sessionId } }));
  input.emit("data", requests.join("\n") + "\n");
  await tick();
  await transport.flush();
  assert.deepEqual(frames.map(frame => frame.id), [0, 1, 2]);
  assert.equal(frames[0].result.events[0].data.text, "before");
  assert.match(frames[1].error.message, /outbound queue full.*67108864/);
  assert.equal(frames[2].result.events[0].data.text, "after");
  assert.equal(failures.length, 0);
});

test("a blocked flush has a deadline and callback errors are permanent", async context => {
  const { output } = blocked();
  const { transport } = await setup(context, output, { flushTimeoutMs: 20 });
  transport.notify("stuck");
  await assert.rejects(transport.flush(), /flush.*timed out/i);
  assert.equal(output.listenerCount("drain"), 0);
  const broken = new Writable({ write(chunk, encoding, callback) { callback(new Error("flush failed")); } });
  const other = await setup(context, broken);
  await assert.rejects(other.transport.flush(), /flush failed/);
  await tick();
  assert.equal(other.failures.length, 1);
});

test("question cancellation identifies only the abandoned RPC and frees a pending slot", async context => {
  const frames = [];
  const output = new Writable({ write(chunk, encoding, callback) { frames.push(JSON.parse(chunk)); callback(); } });
  const { transport, input } = await setup(context, output, { maxPendingRequests: 1 });
  const controller = new AbortController();
  const params = { sessionId: "one", callId: null, timed: true, questions: [] };
  const first = transport.request("paseo/question", params, controller.signal);
  await assert.rejects(transport.request("paseo/question", params), /pending/i);
  controller.abort(new Error("expired"));
  await assert.rejects(first, /expired/);
  assert.equal(frames[1].method, "paseo/question-cancelled");
  assert.deepEqual(frames[1].params, { sessionId: "one", requestId: String(frames[0].id) });
  const second = transport.request("paseo/question", params);
  input.emit("data", `${JSON.stringify({ id: frames[0].id, result: "late" })}\n`);
  input.emit("data", `${JSON.stringify({ id: frames[2].id, result: "ok" })}\n`);
  assert.equal(await second, "ok");
});
