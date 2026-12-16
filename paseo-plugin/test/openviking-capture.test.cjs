"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const hookFile = path.resolve(__dirname, "../lib/openviking-hook.mjs");
const conversationId = "unit-test";
const question = (content) => JSON.stringify({ type: "USER_INPUT", content }) + "\n";
const answer = (content, extra = {}) => JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content, ...extra }) + "\n";

async function fixture(context) {
  const hook = await import("../lib/openviking-hook.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-capture-"));
  const transcript = path.join(dir, "transcript.jsonl");
  const env = {
    ...process.env,
    ANTIGRAVITY_CONVERSATION_ID: "",
    ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
    HOME: dir, USERPROFILE: dir, OPENVIKING_REAL_HOME: dir,
    OPENVIKING_RECALL_POLICY_FILE: path.join(dir, "policy.json"),
    OPENVIKING_HOOK_STATE_DIR: path.join(dir, "state"),
    OPENVIKING_CLI_CONFIG_FILE: path.join(dir, "ovcli.conf"),
  };
  const paths = hook.resolveRuntimePaths({ env });
  const requests = [];
  const messages = [];
  const receiver = {};
  const server = http.createServer(async (req, res) => {
    req.setEncoding("utf8");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const stage = req.method === "GET" ? req.url : body.role || "create";
    requests.push(stage);
    if (receiver.beforeWrite === stage) {
      receiver.beforeWrite = null;
      if (receiver.html) res.writeHead(503).end("<html>unavailable</html>");
      else res.destroy();
      return;
    }
    if (receiver.refuseContent === body.content && body.content) {
      receiver.onRefuse?.();
      if (receiver.refuseGate) await receiver.refuseGate;
      res.writeHead(receiver.refuseStatus ?? 422).end(JSON.stringify({ status: "error" }));
      return;
    }
    if (req.method === "GET" && receiver.lookupDown) {
      res.writeHead(503).end("unavailable");
      return;
    }
    if (stage === receiver.expireAt) {
      delete receiver.sessionId;
      if (!receiver.alwaysExpire) delete receiver.expireAt;
    }
    if ((req.method === "GET" || body.role) && !receiver.sessionId) {
      res.writeHead(404).end(JSON.stringify({ status: "error", error: { code: "NOT_FOUND" } }));
      return;
    }
    if (receiver.reject === stage) {
      receiver.reject = null;
      res.writeHead(503).end(JSON.stringify({ status: "error" }));
      return;
    }
    if (stage === "create") receiver.sessionId = body.session_id;
    if (body.role) messages.push(body);
    if (receiver.gatewayError === stage) {
      receiver.gatewayError = null;
      res.writeHead(503).end(JSON.stringify({ status: "error" }));
      return;
    }
    if (receiver.hold === stage) {
      receiver.hold = null;
      receiver.held?.();
      if (!receiver.holdGate) return;
      const gate = receiver.holdGate;
      receiver.holdGate = null;
      await gate;
    }
    if (receiver.disconnect === stage) {
      receiver.disconnect = null;
      res.destroy();
      return;
    }
    const result = req.url.endsWith("/context")
      ? { messages: receiver.hide ? [] : messages, stats: { totalArchives: 0 } }
      : { session_id: receiver.sessionId, message_count: messages.length, total_message_count: messages.length };
    res.end(JSON.stringify({ status: "ok", result }));
  });
  context.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fs.writeFileSync(env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` }));
  function launch(args, input) {
    const child = spawn(process.execPath, [hookFile, ...args], { env });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { error += chunk; });
    child.stdin.end(input ? JSON.stringify(input) : "");
    const finished = once(child, "close").then(([code, signal]) => {
      if (!signal) assert.equal(code, 0, error);
      return { output, signal };
    });
    return { child, finished };
  }
  const worker = (snapshot) => launch(["--capture-worker", conversationId], snapshot);
  const stop = (lastUserInput) => launch(["Stop"], {
    terminationReason: "NO_TOOL_CALL", conversationId, lastUserInput, transcriptPath: transcript,
  }).finished;
  const enqueue = (user) => hook.enqueueCapture(conversationId, user, user, transcript, paths);
  const state = () => JSON.parse(fs.readFileSync(paths.sessionMapPath, "utf8"))[conversationId];
  return { transcript, paths, hook, requests, messages, receiver, enqueue, worker, stop, state, env };
}

test("POSIX backslash hook loads the shipped module and launches its detached worker", { skip: process.platform === "win32" }, async (context) => {
  require("./register-typescript.cjs");
  const { buildOpenVikingHooksEntry } = require("../server/antigravity/openviking-hook.ts");
  const { transcript, env, state, messages } = await fixture(context);
  const script = path.join(env.HOME, "real\\hook.mjs");
  fs.copyFileSync(hookFile, script);
  fs.writeFileSync(transcript, question("real hook test") + answer("reply"));
  const payload = { terminationReason: "NO_TOOL_CALL", conversationId, lastUserInput: "real hook test", transcriptPath: transcript };
  const result = require("node:child_process").execSync(buildOpenVikingHooksEntry(script).Stop[0].command, {
    env, input: JSON.stringify(payload), shell: "/bin/sh", encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(result), { decision: "" });
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.deepEqual(messages.map((message) => message.content), ["real hook test", "reply"]);
});

test("Stop starts detached capture once across concurrent callbacks and preserves machine filtering", async (context) => {
  const { transcript, stop, state, requests, paths } = await fixture(context);
  fs.writeFileSync(transcript, question("human request") + answer("private reply"));
  await stop("<system-reminder>automatic</system-reminder>");
  assert.equal(fs.existsSync(paths.sessionMapPath), false);
  const replies = await Promise.all([stop("human request"), stop("human request")]);
  for (const reply of replies) assert.deepEqual(JSON.parse(reply.output), { decision: "" });
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.deepEqual(requests, ["create", "user", "assistant"]);
  for (const file of [paths.sessionMapPath, paths.metricsLogPath]) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /human request|private reply/);
  }
});

test("two Stop callbacks drain a later complete turn without another worker or callback", async context => {
  const { transcript, stop, state, messages } = await fixture(context);
  fs.writeFileSync(transcript, question("incomplete first") + '{"type":"PLANNER');
  await stop("incomplete first");
  for (let attempt = 0; attempt < 200 && !state().queue[0]?.attempts; attempt++) await delay(25);
  assert.equal(state().queue[0].attempts, 1);
  const firstId = state().queue[0].id;
  fs.renameSync(transcript, transcript + ".old");
  fs.writeFileSync(transcript, question("complete second") + answer("second response"));
  await stop("complete second");
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) {
    if (!state().owner && state().queue[0]?.attempts > 1) break;
    await delay(25);
  }
  assert.equal(state().queue.length, 0);
  assert.equal(state().deferred[firstId].reason, "transcript");
  assert.deepEqual(messages.map(message => message.content), ["complete second", "second response"]);
});

test("delayed and reversed workers preserve identical input turns, tool boundaries and distinct stable ids", async (context) => {
  const { transcript, enqueue, worker, messages, requests } = await fixture(context);
  const user = "same question";
  fs.writeFileSync(transcript, question(user) + answer("thinking", { tool_calls: [{ name: "tool" }] }) + answer("first"));
  const first = await enqueue(user);
  fs.appendFileSync(transcript, question(user) + answer("second"));
  const second = await enqueue(user);
  fs.appendFileSync(transcript, question(user) + answer("third"));
  await worker(second).finished;
  await worker(first).finished;
  assert.deepEqual(requests, ["create", "user", "assistant", "user", "assistant"]);
  assert.deepEqual(messages.map((message) => message.content), [user, "first", user, "second"]);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(messages.map((message) => message.turn_id), [first.id, first.id, second.id, second.id]);
});

test("partial tail stays pending, resumes at that row and never borrows the next answer", async (context) => {
  const { transcript, enqueue, worker, requests, messages, state, receiver } = await fixture(context);
  const user = "same question";
  const final = answer("first answer");
  fs.writeFileSync(transcript, question(user) + answer("tool", { tool_calls: [{}] }) + final.slice(0, -6));
  const snapshot = await enqueue(user);
  await worker(snapshot).finished;
  assert.deepEqual(requests, []);
  assert.equal(state().queue.length, 1);
  fs.appendFileSync(transcript, final.slice(-6) + question(user) + answer("next answer"));
  receiver.reject = "assistant";
  await worker().finished;
  assert.deepEqual(requests, ["create", "user", "assistant"]);
  await worker().finished;
  assert.deepEqual(messages.map((message) => message.content), [user, "first answer"]);
  assert.equal(await enqueue("unrelated user"), null);
  assert.ok(state().unresolved);
});

test("rewritten transcript cannot substitute an answer for a pending turn", async (context) => {
  const { transcript, enqueue, worker, requests, state } = await fixture(context);
  const user = "same question";
  fs.writeFileSync(transcript, question(user) + answer("first answer"));
  await enqueue(user);
  fs.writeFileSync(transcript, question(user) + answer("other answer"));
  await worker().finished;
  assert.deepEqual(requests, []);
  assert.equal(state().queue.length, 1);
});

test("a pinned snapshot needs no transcript re-read and the HTTP append retains the full answer", async (context) => {
  const { transcript, enqueue, worker, messages } = await fixture(context);
  const user = "same question";
  const content = "😀".repeat(25000);
  fs.writeFileSync(transcript, question(user) + answer(content));
  const snapshot = await enqueue(user);
  fs.unlinkSync(transcript);
  await worker(snapshot).finished;
  assert.equal(messages[1].content, content);
});

test("an assistant rejection is reconciled before retrying in front of the next turn", async (context) => {
  const { transcript, enqueue, worker, requests, receiver, state } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("first answer"));
  receiver.reject = "assistant";
  await worker(await enqueue("first user")).finished;
  assert.equal(state().queue[0].userAccepted, true);
  fs.appendFileSync(transcript, question("next user") + answer("next answer"));
  await worker(await enqueue("next user")).finished;
  const sessionPath = `/api/v1/sessions/${receiver.sessionId}`;
  assert.deepEqual(requests, ["create", "user", "assistant", `${sessionPath}/context`, sessionPath, "assistant", "user", "assistant"]);
  assert.equal(await enqueue("next user"), false);
});

test("a structured gateway error after acceptance cannot duplicate an assistant", async context => {
  const { transcript, enqueue, worker, messages, receiver, state } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("first answer"));
  receiver.gatewayError = "assistant";
  await worker(await enqueue("first user")).finished;
  assert.equal(state().queue[0].sending, "assistant");
  await worker().finished;
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map(message => message.content), ["first user", "first answer"]);
});

for (const stage of ["user", "assistant"]) {
  test(`a remote session expiring at ${stage} does not strand subsequent turns`, async context => {
    const { transcript, enqueue, worker, messages, receiver, state, requests } = await fixture(context);
    fs.writeFileSync(transcript, question("first user") + answer("first answer"));
    await worker(await enqueue("first user")).finished;
    const original = state().ov_session_id;
    fs.appendFileSync(transcript, question("second user") + answer("second answer"));
    const second = await enqueue("second user");
    receiver.expireAt = stage;
    receiver.lookupDown = true;
    await worker(second).finished;
    assert.equal(state().ov_session_id, original);
    assert.equal(state().queue[0].id, second.id);
    assert.equal(requests.filter(request => request === "create").length, 1);
    receiver.lookupDown = false;
    fs.appendFileSync(transcript, question("third user") + answer("third answer"));
    const third = await enqueue("third user");
    await worker(third).finished;
    assert.equal(state().queue.length, 0);
    assert.notEqual(state().ov_session_id, original);
    assert.equal(requests.filter(request => request === "create").length, 2);
    assert.ok(state().done[third.id]);
    if (stage === "assistant") {
      assert.equal(state().deferred[second.id].reason, "expired");
      assert.equal(state().deferred[second.id].sessionId, original);
      assert.ok(!state().done[second.id]);
    } else {
      assert.ok(state().done[second.id]);
    }
    assert.deepEqual(messages.map(message => message.content), [
      "first user", "first answer", "second user", ...(stage === "user" ? ["second answer"] : []),
      "third user", "third answer",
    ]);
  });
}

test("repeated remote expiry bounds session creation for one job", { timeout: 5000 }, async context => {
  const { transcript, enqueue, worker, receiver, requests, state } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("answer"));
  receiver.expireAt = "user";
  receiver.alwaysExpire = true;
  const first = await enqueue("first user");
  await worker(first).finished;
  assert.equal(state().queue.length, 0);
  assert.equal(state().deferred[first.id].reason, "expired");
  assert.ok(!state().ov_session_id);
  assert.ok(requests.filter(request => request === "create").length <= 2);
});

test("an expired session cannot make an ambiguous append safe to replay", async context => {
  const { transcript, enqueue, worker, receiver, messages, state } = await fixture(context);
  fs.writeFileSync(transcript, question("lost acknowledgement") + answer("answer"));
  receiver.disconnect = "user";
  const first = await enqueue("lost acknowledgement");
  await worker(first).finished;
  assert.equal(state().queue[0].sending, "user");
  const original = receiver.sessionId;
  delete receiver.sessionId;
  fs.appendFileSync(transcript, question("next user") + answer("next answer"));
  const next = await enqueue("next user");
  await worker(next).finished;
  assert.equal(state().queue.length, 0);
  assert.equal(state().deferred[first.id].sessionId, original);
  assert.equal(state().deferred[first.id].reason, "expired");
  assert.ok(state().done[next.id]);
  assert.deepEqual(messages.map(message => message.content), ["lost acknowledgement", "next user", "next answer"]);
});

for (const status of [200, 409, 415]) {
  test(`a persistent status:error response with HTTP ${status} cannot block the next capture`, async context => {
    const { transcript, enqueue, worker, messages, receiver, state } = await fixture(context);
    fs.writeFileSync(transcript, question("first user") + answer("first answer"));
    receiver.refuseContent = "first user";
    receiver.refuseStatus = status;
    const first = await enqueue("first user");
    fs.appendFileSync(transcript, question("next user") + answer("next answer"));
    const next = await enqueue("next user");
    for (let attempt = 0; attempt < 3 && state().queue.length; attempt++) await worker().finished;
    assert.equal(state().queue.length, 0);
    assert.ok(state().deferred[first.id]);
    assert.ok(!state().done[first.id]);
    assert.ok(state().done[next.id]);
    assert.deepEqual(messages.map(message => message.content), ["next user", "next answer"]);
  });
}

test("session accepted before disconnect is reconciled by the requested session id", async (context) => {
  const { transcript, enqueue, worker, requests, receiver } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("response"));
  receiver.disconnect = "create";
  await worker(await enqueue("first user")).finished;
  await worker().finished;
  assert.deepEqual(requests, ["create", `/api/v1/sessions/${receiver.sessionId}`, "user", "assistant"]);
});

test("accepted user timeout requires positive reconciliation before proceeding", { timeout: 15000 }, async (context) => {
  const { transcript, enqueue, worker, requests, receiver, state } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("response"));
  receiver.hold = "user";
  await worker(await enqueue("first user")).finished;
  assert.equal(state().queue[0].sending, "user");
  receiver.hide = true;
  await worker().finished;
  assert.equal(state().queue[0].sending, "user");
  receiver.hide = false;
  await worker().finished;
  const lookup = `/api/v1/sessions/${receiver.sessionId}/context`;
  assert.deepEqual(requests, ["create", "user", lookup, `/api/v1/sessions/${receiver.sessionId}`, lookup, "assistant"]);
  assert.equal(state().queue.length, 0);
});

for (const stage of ["create", "user", "assistant"]) {
  test(`a lost ${stage} before remote acceptance retries only after a complete read`, async context => {
    const { transcript, enqueue, worker, messages, state, receiver } = await fixture(context);
    fs.writeFileSync(transcript, question("first user") + answer("response"));
    receiver.beforeWrite = stage;
    receiver.html = stage === "assistant";
    await worker(await enqueue("first user")).finished;
    assert.equal(state().queue[0].sending, stage);
    receiver.lookupDown = true;
    await worker().finished;
    assert.equal(state().queue[0].sending, stage);
    receiver.lookupDown = false;
    await Promise.all([worker().finished, worker().finished]);
    assert.equal(state().queue.length, 0);
    assert.deepEqual(messages.map(message => message.content), ["first user", "response"]);
  });
}

for (const reason of ["transcript", "rejected", "unconfirmed"]) {
  test(`a ${reason} queue head cannot permanently block later complete turns`, async context => {
    const { transcript, enqueue, worker, messages, state, receiver } = await fixture(context);
    fs.writeFileSync(transcript, question("first user") + answer("first answer"));
    const first = await enqueue("first user");
    if (reason === "transcript") fs.renameSync(transcript, transcript + ".old");
    if (reason === "rejected") receiver.refuseContent = "first user";
    if (reason === "unconfirmed") {
      receiver.disconnect = "user";
      receiver.hide = true;
    }
    await worker().finished;
    fs.appendFileSync(transcript, question("next user") + answer("next answer"));
    const next = await enqueue("next user");
    for (let attempt = 0; attempt < 4 && state().queue.length; attempt++) await worker(next).finished;
    assert.equal(state().queue.length, 0);
    assert.equal(state().deferred[first.id].reason, reason);
    assert.ok(!state().done[first.id]);
    assert.ok(state().done[next.id]);
    assert.deepEqual(messages.filter(message => message.turn_id === next.id).map(message => message.content), ["next user", "next answer"]);
    assert.equal(messages.filter(message => message.turn_id === first.id).length, reason === "unconfirmed" ? 1 : 0);
    assert.ok(!JSON.stringify(state().deferred).includes("first answer"));
  });
}

test("live worker excludes contenders and a killed worker resumes by reconciling its final append", { timeout: 10000 }, async (context) => {
  const { transcript, enqueue, worker, requests, receiver, state } = await fixture(context);
  fs.writeFileSync(transcript, question("first user") + answer("response"));
  receiver.hold = "assistant";
  const held = new Promise((resolve) => { receiver.held = resolve; });
  const snapshot = await enqueue("first user");
  const original = worker(snapshot);
  await held;
  await worker(snapshot).finished;
  assert.deepEqual(requests, ["create", "user", "assistant"]);
  original.child.kill("SIGKILL");
  assert.ok((await original.finished).signal);
  fs.unlinkSync(transcript);
  await Promise.all([worker().finished, worker().finished]);
  assert.deepEqual(requests, ["create", "user", "assistant", `/api/v1/sessions/${receiver.sessionId}/context`]);
  assert.equal(state().queue.length, 0);
});

test("a damaged checkpoint cannot reset a confirmed stage to a fresh session", async (context) => {
  const { transcript, enqueue, worker, paths, requests, receiver } = await fixture(context);
  fs.writeFileSync(transcript, question("user question") + answer("answer"));
  receiver.reject = "assistant";
  const snapshot = await enqueue("user question");
  await worker(snapshot).finished;
  fs.writeFileSync(paths.sessionMapPath, '{"truncated":');
  await worker(snapshot).finished;
  assert.deepEqual(requests, ["create", "user", "assistant"]);
  assert.equal(fs.readFileSync(paths.sessionMapPath, "utf8"), '{"truncated":');
});

test("capture tail has a byte budget and preserves cross-chunk UTF-8 and long answers", async (context) => {
  const { transcript, enqueue, hook } = await fixture(context);
  const padding = "x".repeat(16 * 1024 * 1024);
  const user = "latest question";
  const content = "文".repeat(30000) + "😀" + "x".repeat(16384 - Buffer.byteLength('"}\n') - 2);
  fs.writeFileSync(transcript, padding + "\n" + question(user) + answer(content));
  const read = fs.readSync;
  let bytes = 0;
  let asyncBytes = 0;
  const open = fs.promises.open;
  context.mock.method(fs.promises, "open", async (filename, ...args) => {
    const handle = await open(filename, ...args);
    if (filename === transcript) {
      const readChunk = handle.read.bind(handle);
      context.mock.method(handle, "read", async (...parameters) => {
        const result = await readChunk(...parameters);
        asyncBytes += result.bytesRead;
        return result;
      });
    }
    return handle;
  });
  context.mock.method(fs, "readSync", (...args) => {
    const count = read(...args);
    bytes += count;
    return count;
  });
  const readFile = fs.readFileSync;
  context.mock.method(fs, "readFileSync", (filename, ...args) => {
    assert.notEqual(filename, transcript);
    return readFile(filename, ...args);
  });
  assert.equal((await enqueue(user)).assistant, content);
  assert.ok(bytes > 0 && bytes < 128 * 1024);
  assert.equal(asyncBytes, 0);
  const oversized = answer("x".repeat(2 * 1024 * 1024));
  fs.appendFileSync(transcript, question(user) + oversized);
  bytes = 0;
  assert.equal(hook.extractLastAssistantText(transcript), "");
  assert.ok(bytes <= 1024 * 1024);
  bytes = 0;
  const pending = await enqueue(user);
  assert.ok(pending.id && !pending.assistant);
  assert.ok(bytes >= Buffer.byteLength(oversized));
  assert.ok(bytes + asyncBytes >= Buffer.byteLength(oversized));
  assert.ok(bytes + asyncBytes < Buffer.byteLength(oversized) + 65536);
  const longTool = JSON.stringify({ type: "TOOL_RESULT", content: "x".repeat(2 * 1024 * 1024) });
  fs.appendFileSync(transcript, question(user) + longTool + "\n" + answer("small"));
  bytes = 0;
  asyncBytes = 0;
  assert.ok((await enqueue(user)).id);
  assert.ok(bytes + asyncBytes <= 1024 * 1024);
  fs.appendFileSync(transcript, question(user) + answer("valid") + '{"type":"PLANNER');
  assert.equal(hook.extractLastAssistantText(transcript), "");
});

test("a worker recovers distinct large turns from pinned boundaries even after later appends", async context => {
  const { transcript, enqueue, state, worker, messages } = await fixture(context);
  const user = "repeat this question";
  const padding = JSON.stringify({ type: "TOOL_RESULT", content: "中".repeat(400000) }) + "\n";
  const long = "😀".repeat(300000);
  fs.writeFileSync(transcript, question(user) + padding + answer("first"));
  const first = await enqueue(user);
  assert.ok(first?.id);
  assert.equal((await enqueue(user)).id, first.id);
  fs.appendFileSync(transcript, question(user) + answer(long));
  const second = await enqueue(user);
  assert.ok(second?.id);
  assert.notEqual(first.id, second.id);
  assert.equal(state().queue.length, 2);
  assert.ok(!JSON.stringify(state()).includes(user));
  fs.appendFileSync(transcript, question(user) + answer("later"));
  await worker().finished;
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map(message => message.content), [user, "first", user, long]);
  assert.deepEqual(messages.map(message => message.turn_id), [first.id, first.id, second.id, second.id]);
});

test("a changed large transcript never supplies another answer to the pinned worker", async context => {
  const { transcript, enqueue, state, worker, messages } = await fixture(context);
  const user = "unchanged input";
  const padding = JSON.stringify({ type: "TOOL_RESULT", content: "x".repeat(1100000) }) + "\n";
  fs.writeFileSync(transcript, question(user) + padding + answer("first"));
  assert.ok((await enqueue(user))?.id);
  fs.writeFileSync(transcript, question(user) + padding + answer("other"));
  await worker().finished;
  assert.deepEqual(messages, []);
  assert.equal(state().queue.length, 1);
});

for (const ending of ["\n", "\r\n"]) {
  test(`the only Stop can finish pinning a large answer during a ${JSON.stringify(ending)} append`, async context => {
    const { transcript, enqueue, state, worker, messages } = await fixture(context);
    const user = "pin before newline";
    const response = "首段" + "答".repeat(450000);
    fs.writeFileSync(transcript, question(user) + answer(response).trimEnd());
    const started = enqueue(user);
    fs.appendFileSync(transcript, ending);
    const snapshot = await started;
    assert.ok(snapshot?.id);
    assert.equal(state().queue.length, 1);
    await worker(snapshot).finished;
    assert.ok(state().done[snapshot.id]);
    assert.equal(await enqueue(user), false);
    assert.deepEqual(messages.map(message => message.content), [user, response]);
  });

  test(`a trailing ${JSON.stringify(ending)} cannot duplicate a long capture`, async context => {
    const { transcript, enqueue, state, worker, messages } = await fixture(context);
    const user = "large repeated question";
    const response = "答".repeat(420000);
    fs.writeFileSync(transcript, question(user) + answer(response).trimEnd());
    const first = await enqueue(user);
    fs.appendFileSync(transcript, ending);
    assert.equal((await enqueue(user)).id, first.id);
    assert.equal(state().queue.length, 1);
    await worker().finished;
    assert.equal(await enqueue(user), false);
    assert.deepEqual(messages.map(message => message.content), [user, response]);
  });
}

test("pinning a large answer refuses a changed tail even if a newline was appended", async context => {
  const { transcript, enqueue, state } = await fixture(context);
  const user = "changed answer";
  const original = question(user) + answer("x".repeat(1300000) + "original").trimEnd();
  fs.writeFileSync(transcript, original);
  const started = enqueue(user);
  fs.writeFileSync(transcript, original.replace("original", "modified") + "\n");
  assert.equal(await started, null);
  assert.equal(state().queue.length, 0);
  assert.ok(state().unresolved);
});

for (const ending of ["\n", "\r\n"]) {
  test(`an immediate equal-length prefix rewrite with ${JSON.stringify(ending)} never reaches capture`, async context => {
    const { transcript, enqueue, state, requests, worker } = await fixture(context);
    const user = "immediate prefix rewrite";
    const original = question(user) + answer("original" + "答".repeat(450000)).trimEnd();
    fs.writeFileSync(transcript, original);
    const started = enqueue(user);
    fs.writeFileSync(transcript, original.replace("original", "modified") + ending);
    const snapshot = await started;
    if (snapshot) await worker(snapshot).finished;
    assert.deepEqual(requests, []);
    assert.equal(Object.keys(state().done).length, 0);
    assert.ok(state().unresolved || state().queue.length);
  });
}

test("a split CRLF with short reads keeps the original answer even if another turn arrives", async context => {
  const { transcript, enqueue, state, worker, messages } = await fixture(context);
  const user = "split delimiter";
  const response = "答".repeat(430000);
  fs.writeFileSync(transcript, question(user) + answer(response).trimEnd());
  const open = fs.promises.open;
  context.mock.method(fs.promises, "open", async (filename, ...args) => {
    const handle = await open(filename, ...args);
    if (filename === transcript) {
      const read = handle.read.bind(handle);
      context.mock.method(handle, "read", (buffer, offset, length, position) =>
        read(buffer, offset, Math.min(length, 8192), position));
    }
    return handle;
  });
  const started = enqueue(user);
  fs.appendFileSync(transcript, "\r");
  const saved = await started;
  assert.ok(saved?.id);
  fs.appendFileSync(transcript, "\n" + question(user) + answer("different"));
  await worker(saved).finished;
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map(message => message.content), [user, response]);
});

test("finishing the line at the capture window boundary keeps the same turn ID", async context => {
  const { transcript, enqueue, state } = await fixture(context);
  const user = "exact boundary";
  const fixed = question(user) + answer("").trimEnd();
  const content = "x".repeat(1024 * 1024 - Buffer.byteLength(fixed));
  fs.writeFileSync(transcript, question(user) + answer(content).trimEnd());
  const first = await enqueue(user);
  fs.appendFileSync(transcript, "\n");
  assert.equal((await enqueue(user)).id, first.id);
  assert.equal(state().queue.length, 1);
});

test("a long answer changed outside the tail window cannot be substituted even with a later append", async context => {
  const { transcript, enqueue, requests, state, worker } = await fixture(context);
  const user = "pinned long response";
  const original = question(user) + answer("original" + "文".repeat(450000));
  fs.writeFileSync(transcript, original);
  const first = await enqueue(user);
  const before = fs.statSync(transcript);
  fs.writeFileSync(transcript, original.replace("original", "modified"));
  const after = fs.statSync(transcript);
  assert.equal(before.ino, after.ino);
  assert.equal(before.size, after.size);
  fs.appendFileSync(transcript, question("later") + answer("different"));
  await worker(first).finished;
  assert.deepEqual(requests, []);
  assert.equal(state().queue[0].id, first.id);
  assert.ok(!state().done[first.id]);
  assert.ok(!JSON.stringify(state()).includes("original"));
});

test("compaction scanner counts real JSONL compaction rows across chunks, >512KB CHECKPOINT, in-place rewrite & legacy migration", async (context) => {
  const { transcript, hook } = await fixture(context);
  const noisyToolRow = JSON.stringify({
    type: "GENERIC",
    content: "x".repeat(65530) + '"CONTEXT_COMPACTION" "COMPACTION" <CONTEXT_SUMMARY>',
  }) + "\n";
  const checkpointRow = JSON.stringify({
    type: "CHECKPOINT",
    source: "SYSTEM",
    content: "# Resuming from a compaction\n\nSummary text",
  }) + "\n";
  const oversizedCheckpointRow = JSON.stringify({
    type: "CHECKPOINT",
    source: "SYSTEM",
    content: "# Resuming from a compaction\n\n" + "z".repeat(540 * 1024),
  }) + "\n";
  const sysSummaryRow = JSON.stringify({
    type: "SYSTEM_MESSAGE",
    content: "<CONTEXT_SUMMARY>resumed</CONTEXT_SUMMARY>",
  }) + "\n";
  // Partial JSONL line at tail is deferred until newline completes it
  fs.writeFileSync(transcript, noisyToolRow + checkpointRow + oversizedCheckpointRow + sysSummaryRow.slice(0, 20));
  const first = hook.detectCompactionState(transcript, {});
  assert.equal(first.meta.count, 2);
  assert.equal(first.migrated, false);
  fs.appendFileSync(transcript, sysSummaryRow.slice(20) + JSON.stringify({ type: "COMPACTION" }) + "\n");
  const next = hook.detectCompactionState(transcript, first.meta);
  assert.equal(next.meta.count, 4);
  assert.deepEqual(next, hook.detectCompactionState(transcript, {}));
  // Legacy prevMeta (without fmt: 2) flags migrated=true so seenMap is not wiped
  const migrated = hook.detectCompactionState(transcript, { inoKey: next.meta.inoKey, size: 100, count: 9 });
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.meta.count, 4);

  // Oversized unterminated CHECKPOINT must NOT be counted until newline; nested COMPACTION inside GENERIC must NOT be counted
  const partialBigPath = path.join(path.dirname(transcript), "partial-big.jsonl");
  const nestedGeneric = JSON.stringify({ type: "GENERIC", content: '{"type":"COMPACTION"}' + "a".repeat(520 * 1024) }) + "\n";
  const bigCpLine = JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", content: "# Resuming from a compaction\n" + "b".repeat(520 * 1024) });
  fs.writeFileSync(partialBigPath, nestedGeneric + bigCpLine);
  const p0 = hook.detectCompactionState(partialBigPath, {});
  assert.equal(p0.meta.count, 0);
  fs.appendFileSync(partialBigPath, "\n");
  const p1 = hook.detectCompactionState(partialBigPath, p0.meta);
  assert.equal(p1.meta.count, 1);

  // Equal-length in-place rewrite preserving last 64 bytes still invalidates incremental cache
  const rwPath = path.join(path.dirname(transcript), "rewrite.jsonl");
  const rowA = JSON.stringify({ type: "COMPACTION", content: "x".repeat(200) }) + "\n";
  const rowB = JSON.stringify({ type: "GENERIC   ", content: "x".repeat(200) }) + "\n";
  assert.equal(rowA.length, rowB.length);
  fs.writeFileSync(rwPath, rowA);
  const r0 = hook.detectCompactionState(rwPath, {});
  assert.equal(r0.meta.count, 1);
  fs.writeFileSync(rwPath, rowB);
  const r1 = hook.detectCompactionState(rwPath, r0.meta);
  assert.equal(r1.meta.count, 0);

  // P2-3: Depth-aware oversized JSONL scanning independent of key ordering (nested COMPACTION before GENERIC, content before CHECKPOINT, oversized SYSTEM_MESSAGE)
  const orderPath = path.join(path.dirname(transcript), "oversized-order.jsonl");
  const nestedFirst = JSON.stringify({ meta: { type: "COMPACTION" }, type: "GENERIC", content: "g".repeat(520 * 1024) }) + "\n";
  const contentFirstCp = JSON.stringify({ content: "# Resuming from a compaction\n" + "c".repeat(520 * 1024), source: "SYSTEM", type: "CHECKPOINT" }) + "\n";
  const bigSysSummary = JSON.stringify({ type: "SYSTEM_MESSAGE", content: "s".repeat(520 * 1024) + "<CONTEXT_SUMMARY>ok</CONTEXT_SUMMARY>" }) + "\n";
  fs.writeFileSync(orderPath, nestedFirst + contentFirstCp + bigSysSummary);
  const oRes = hook.detectCompactionState(orderPath, {});
  assert.equal(oRes.meta.count, 2);
});

test("long turns (>1MiB), in-flight Stop races, failed PreInvocation recall, and Paseo agent-notification attribution", async (context) => {
  const { transcript, stop, state, messages, receiver, env, paths } = await fixture(context);

  const runHook = (event, payload, customEnv = env) => {
    const child = spawn(process.execPath, [hookFile, event], { env: customEnv });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stdin.end(JSON.stringify(payload));
    return once(child, "close").then(([code]) => {
      assert.equal(code, 0);
      return JSON.parse(out);
    });
  };

  // 1. P2-A: Failed PreInvocation HTTP 500 must NOT cache last_recalled_turn; recovery succeeds on next call
  let searchMode = "fail";
  let searchCalls = 0;
  const searchSrv = http.createServer((req, res) => {
    if (req.url === "/api/v1/search/search") {
      searchCalls++;
      if (searchMode === "fail") {
        res.writeHead(500).end(JSON.stringify({ status: "error" }));
        return;
      }
      res.end(JSON.stringify({
        status: "ok",
        result: { entries: [{ uri: "viking://user/u/memories/entities/x.md", category: "entities", score: 0.9, detail: "overview", text: "恢复后命中" }] },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  context.after(() => { searchSrv.closeAllConnections(); searchSrv.close(); });
  searchSrv.listen(0, "127.0.0.1");
  await once(searchSrv, "listening");
  const searchConf = path.join(path.dirname(env.OPENVIKING_CLI_CONFIG_FILE), "ovcli-p2a.conf");
  fs.writeFileSync(searchConf, JSON.stringify({ url: `http://127.0.0.1:${searchSrv.address().port}`, api_key: "k" }));
  const searchEnv = { ...env, OPENVIKING_CLI_CONFIG_FILE: searchConf };

  // Long turn (>1.2 MiB) with background task -> PreInvocation still locates user turn and dedupes after success
  const longUser = "同步全部密钥到 Windows 并验证";
  const wrappedLong = `<USER_REQUEST>\n${longUser}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  const bigTool = JSON.stringify({ type: "GENERIC", status: "DONE", content: "z".repeat(1200 * 1024) }) + "\n";
  const agentRun = JSON.stringify({ type: "GENERIC", status: "DONE", content: 'availableModes_count=2\navailableModes_ids=build,plan\n\n{"agentId":"ag-1","status":"running"}' }) + "\n";
  const interimReply = answer("已派发 Windows 代理，等待完成...");
  fs.writeFileSync(transcript, question(wrappedLong) + bigTool + agentRun + interimReply);

  const preFail = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: longUser, transcriptPath: transcript }, searchEnv);
  assert.deepEqual(preFail, {});
  assert.equal(searchCalls, 1);

  searchMode = "ok";
  const preOk = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: longUser, transcriptPath: transcript }, searchEnv);
  assert.ok(preOk.injectSteps?.length === 1);
  assert.equal(searchCalls, 2);

  // Same >1MiB turn wakeup must skip HTTP search via same_turn
  const preDup = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: longUser, transcriptPath: transcript }, searchEnv);
  assert.deepEqual(preDup, {});
  assert.equal(searchCalls, 2);

  // 2. P1-C: Long-turn Stop while agent is still running -> worker skips interim_waiting, 0 messages sent
  await stop(longUser);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.equal(messages.length, 0);

  // 3. P1-E: Paseo agent-notification finishes -> final reply is attributed back to original human turn
  const notifBody = 'Agent ag-1 finished.\n\n<agent-response>\nOK\n</agent-response>';
  const notifFrame = `${notifBody}\n\n<paseo-message kind="agent-notification" message-id="n1" source-agent-id="ag-1" event="finished" length="${notifBody.length}"/>`;
  const wrappedNotif = `<USER_REQUEST>\n${notifFrame}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  fs.appendFileSync(transcript, question(wrappedNotif) + answer("全部同步与验收已完成"));
  await stop(notifFrame);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map((m) => m.content), [longUser, "全部同步与验收已完成"]);

  // 4. P1-D: Second Stop on same logical turn while first Stop is in-flight sending must NOT enqueue duplicate
  const raceUser = "竞态去重测试问题";
  const wrappedRace = `<USER_REQUEST>\n${raceUser}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  fs.appendFileSync(transcript, question(wrappedRace) + answer("第一次完成回答"));
  receiver.hold = "user";
  const held = new Promise((resolve) => { receiver.held = resolve; });
  const stop1 = stop(raceUser);
  await held;
  fs.appendFileSync(transcript, answer("第二次续轮回答"));
  await stop(raceUser);
  assert.equal(state().queue.length, 1);
  await stop1;
});

test("R3 regression: DONE quoted logs, multi-agent ownership & user interjection, long-turn 422 race, and worker duplicate prune persistence", async (context) => {
  const { transcript, stop, state, messages, receiver, worker, hook, paths } = await fixture(context);

  // 1. P1-1: DONE GENERIC tool output quoting historical RUNNING task text must NOT block final answer
  const q1 = "检查真实日志引用不误判";
  const w1 = `<USER_REQUEST>\n${q1}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  const doneQuotedLog = JSON.stringify({
    type: "GENERIC",
    status: "DONE",
    content: "Created At: 2026-12-16\nCompleted At: 2026-12-16\nCommand exited with code 0.\n\nTool is running as a background task with task id: old/task-99\nCreated the following subagent: {\"conversationId\":\"old-sub\"}\n{\"agentId\":\"old-ag\",\"status\":\"running\"}",
  }) + "\n";
  fs.writeFileSync(transcript, question(w1) + doneQuotedLog + answer("已完成检查，结论明确"));
  await stop(q1);
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.deepEqual(messages.map((m) => m.content), [q1, "已完成检查，结论明确"]);

  // 2. P1-3: Multi-agent (2 running agents in array) waits until BOTH finish; user interjection blocks stale notification attribution
  const q2 = "并行派发两位审查代理";
  const w2 = `<USER_REQUEST>\n${q2}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  const twoAgents = JSON.stringify({
    type: "GENERIC",
    status: "DONE",
    content: 'Created At: now\nCompleted At: now\navailableModes_count=2\navailableModes_ids=build,plan\n\n[{"agentId":"ag-a","status":"running"},{"agentId":"ag-b","status":"running"}]',
  }) + "\n";
  const mkNotif = (aid, ev = "finished") => {
    const b = `Agent ${aid} ${ev}.`;
    return `${b}\n\n<paseo-message kind="agent-notification" message-id="m-${aid}-${ev}" source-agent-id="${aid}" event="${ev}" length="${b.length}"/>`;
  };
  const nPerm = mkNotif("ag-a", "needs_permission");
  assert.equal(hook.isAgentLifecycleNotification(nPerm), false);

  const nA = mkNotif("ag-a", "finished");
  const nB = mkNotif("ag-b", "finished");
  fs.appendFileSync(transcript, question(w2) + twoAgents + question(`<USER_REQUEST>\n${nA}\n</USER_REQUEST>`) + answer("收到第一位代理，等第二位"));
  await stop(nA);
  assert.equal(messages.length, 2); // still waiting for ag-b!

  fs.appendFileSync(transcript, question(`<USER_REQUEST>\n${nB}\n</USER_REQUEST>`) + answer("两位代理均已完成汇总"));
  await stop(nB);
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.deepEqual(messages.slice(-2).map((m) => m.content), [q2, "两位代理均已完成汇总"]);

  // User asks a new question, then an unrelated old agent notification arrives -> MUST NOT misattribute to new question
  const q3 = "一个全新的独立问题";
  const w3 = `<USER_REQUEST>\n${q3}\n</USER_REQUEST>`;
  const nOld = mkNotif("ag-stale-from-earlier", "finished");
  fs.appendFileSync(transcript, question(w3) + answer("先回答新问题") + question(`<USER_REQUEST>\n${nOld}\n</USER_REQUEST>`) + answer("旧代理完成了"));
  const resolvedStale = hook.resolveTurnAfterNotification(transcript, nOld, hook.DEFAULT_POLICY);
  assert.deepEqual(resolvedStale, { unattributed: true });

  // 3. P2-7: Worker pruning the only remaining duplicate queue item must persist empty queue to disk
  const sessionsDoc = JSON.parse(fs.readFileSync(paths.sessionMapPath, "utf8"));
  const doneTk = Object.keys(sessionsDoc["unit-test"].doneTurns)[0];
  sessionsDoc["unit-test"].queue.push({ id: "dup-job-id", turnKey: doneTk, path: transcript, userHash: "x", answerHash: "y" });
  fs.writeFileSync(paths.sessionMapPath, JSON.stringify(sessionsDoc));
  await worker().finished;
  assert.equal(state().queue.length, 0);

  // 4. P1-2: Long-turn (>1.2MiB) concurrent Stop during assistant 422 rejection must NEVER write a second user message
  const q4 = "超长回合422竞态测试";
  const w4 = `<USER_REQUEST>\n${q4}\n</USER_REQUEST>`;
  const bigPad = JSON.stringify({ type: "GENERIC", status: "DONE", content: "p".repeat(1200 * 1024) }) + "\n";
  fs.appendFileSync(transcript, question(w4) + bigPad + answer("超长回合第一次答复"));
  const beforeUserCount = messages.filter((m) => m.content === q4).length;
  receiver.refuseContent = "超长回合第一次答复";
  receiver.refuseStatus = 422;
  let releaseRefuse;
  receiver.refuseGate = new Promise((resolve) => { releaseRefuse = resolve; });
  const refused = new Promise((resolve) => { receiver.onRefuse = resolve; });
  const s1 = stop(q4);
  await refused;
  fs.appendFileSync(transcript, answer("超长回合第二次答复"));
  await stop(q4);
  releaseRefuse();
  await s1;
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.equal(messages.filter((m) => m.content === q4).length, beforeUserCount + 1);
});

test("R4 regression: permission-required & agent-message pass-through, bare JSON rejection, 409 defer, and concurrent distinct identical-text long turns", async (context) => {
  const { transcript, stop, state, messages, receiver, hook } = await fixture(context);

  // 1. P2-C: Bare DONE JSON without availableModes_count= MUST NOT register pendingAgents
  const bareJsonRow = { type: "GENERIC", status: "DONE", content: '{"agentId":"old-fake","status":"running"}' };
  const bareAct = hook.inspectAsyncActivity([bareJsonRow]);
  assert.equal(bareAct.hasPending, false);
  assert.equal(bareAct.startedAgents.size, 0);

  // Standard create_agent output with availableModes_ids=... MUST be recognized
  const realCreateRow = {
    type: "GENERIC",
    status: "DONE",
    content: 'Created At: now\nCompleted At: now\navailableModes_count=2\navailableModes_ids=build,plan\n\n{"agentId":"ag-real-1","status":"running"}',
  };
  const realAct = hook.inspectAsyncActivity([realCreateRow]);
  assert.equal(realAct.hasPending, true);
  assert.equal(realAct.startedAgents.has("ag-real-1"), true);

  // 2. P1-B: permission-required + agent-message + finished chain attributes back to original human turn
  const mkFrame = (kind, body, extraAttrs = "") =>
    `${body}\n\n<paseo-message kind="${kind}" message-id="m-${Math.random().toString(36).slice(2)}" ${extraAttrs}length="${body.length}"/>`;
  const q1 = "让 DeepSeek 参与交叉审查并反馈";
  const permNotif = mkFrame("agent-notification", "Agent ag-real-1 needs permission.", 'source-agent-id="ag-real-1" event="permission-required" ');
  const wakeMsg = mkFrame("agent-message", "15 分钟等待已满，请继续任务", 'source-agent-id="parent-self" ');
  const finNotif = mkFrame("agent-notification", "Agent ag-real-1 finished.", 'source-agent-id="ag-real-1" event="finished" ');
  fs.writeFileSync(
    transcript,
    question(`<USER_REQUEST>\n${q1}\n</USER_REQUEST>`) +
      JSON.stringify(realCreateRow) + "\n" +
      question(`<USER_REQUEST>\n${permNotif}\n</USER_REQUEST>`) +
      answer("已拒绝提权，请保持只读") +
      question(`<USER_REQUEST>\n${wakeMsg}\n</USER_REQUEST>`) +
      answer("继续等待回报") +
      question(`<USER_REQUEST>\n${finNotif}\n</USER_REQUEST>`) +
      answer("交叉复审全部收口完成"),
  );
  // While only permission-required arrived (before finished), agent must still be pending
  const mixedBatch = `${finNotif}\n\n${mkFrame("agent-notification", "Agent ag-foreign finished.", 'source-agent-id="ag-foreign" event="finished" ')}`;
  assert.deepEqual(hook.resolveTurnAfterNotification(transcript, mixedBatch, hook.DEFAULT_POLICY), null);
  await stop(finNotif);
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.deepEqual(messages.map((m) => m.content), [q1, "交叉复审全部收口完成"]);

  // 3. P1-2 residual (409): assistant 409 moves cleanly to deferred + deferredTurns without stalling queue
  const q409 = "验证409拒绝干净降级";
  fs.appendFileSync(transcript, question(`<USER_REQUEST>\n${q409}\n</USER_REQUEST>`) + answer("被409拒绝的答复"));
  receiver.refuseContent = "被409拒绝的答复";
  receiver.refuseStatus = 409;
  await stop(q409);
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.equal(Object.values(state().deferred || {}).some((d) => d.reason === "rejected"), true);
  assert.equal(Object.keys(state().deferredTurns || {}).length >= 1, true);
  receiver.refuseContent = null;

  // 4. P1-A: Two DISTINCT >1MiB long turns with IDENTICAL user text concurrent Stop MUST capture BOTH turns
  const qSame = "相同正文的独立超长回合";
  const wSame = `<USER_REQUEST>\n${qSame}\n</USER_REQUEST>`;
  const big1 = JSON.stringify({ type: "GENERIC", status: "DONE", content: "a".repeat(1100 * 1024) }) + "\n";
  const big2 = JSON.stringify({ type: "GENERIC", status: "DONE", content: "b".repeat(1100 * 1024) }) + "\n";
  fs.appendFileSync(transcript, question(wSame) + big1 + answer("独立超长回合一答复"));
  receiver.hold = "user";
  let releaseHold;
  receiver.holdGate = new Promise((resolve) => { releaseHold = resolve; });
  const held1 = new Promise((resolve) => { receiver.held = resolve; });
  const stopFirst = stop(qSame);
  await held1;
  // Append a SECOND distinct >1MiB turn with the EXACT same user text while first is still in-flight
  fs.appendFileSync(transcript, question(wSame) + big2 + answer("独立超长回合二答复"));
  const stopSecond = stop(qSame);
  await stopSecond;
  assert.equal(state().queue.length, 2);
  releaseHold();
  await stopFirst;
  for (let i = 0; i < 250 && state().queue.length; i++) await delay(25);
  assert.equal(state().queue.length, 0);
  const sameReplies = messages.filter((m) => m.role === "assistant" && m.content.startsWith("独立超长回合")).map((m) => m.content);
  assert.deepEqual(sameReplies, ["独立超长回合一答复", "独立超长回合二答复"]);
});

test("R5 regression: out-of-order concurrent long turns, mixed agent-message+finished batch, sourceless terminal frame, >16MiB notification chain & CRLF frames", async (context) => {
  const { transcript, stop, state, messages, receiver, hook, paths } = await fixture(context);

  const mkFrame = (kind, body, extraAttrs = "", sep = "\n\n", trail = "") =>
    `${body}${sep}<paseo-message kind="${kind}" message-id="m-${Math.random().toString(36).slice(2)}" ${extraAttrs}length="${body.length}"/>${trail}`;

  // 1. P2-6: AGY CRLF length-framed agent-message & agent-notification classified as pure_machine
  const crlfMsg = mkFrame("agent-message", "  带空格 CRLF 代理消息", 'source-agent-id="ag-c" ', "\r\n\r\n", "\r\n");
  const crlfNotif = mkFrame("agent-notification", "Agent ag-c finished.", 'source-agent-id="ag-c" event="finished" ', "\r\n\r\n", "\r\n");
  assert.equal(hook.classifyAndCleanInput(crlfMsg, hook.DEFAULT_POLICY).kind, "pure_machine");
  assert.equal(hook.classifyAndCleanInput(crlfNotif, hook.DEFAULT_POLICY).kind, "pure_machine");
  assert.equal(hook.isAgentLifecycleNotification(crlfNotif), true);

  // 2. P1-B: Same input mixing agent-message + agent-notification(finished) attributes final answer properly
  const qMix = "测试混合消息与结束通知同批送达";
  const createRow = {
    type: "GENERIC",
    status: "DONE",
    content: 'availableModes_count=2\navailableModes_ids=build,plan\n\n{"agentId":"ag-mix-1","status":"running"}',
  };
  const combinedBatch =
    mkFrame("agent-message", "附带协调消息", 'source-agent-id="parent-1" ') + "\n\n" +
    mkFrame("agent-notification", "Agent ag-mix-1 finished.", 'source-agent-id="ag-mix-1" event="finished" ');
  fs.writeFileSync(
    transcript,
    question(`<USER_REQUEST>\n${qMix}\n</USER_REQUEST>`) +
      JSON.stringify(createRow) + "\n" +
      question(`<USER_REQUEST>\n${combinedBatch}\n</USER_REQUEST>`) +
      answer("混合批次终答正确归属"),
  );
  await stop(combinedBatch);
  for (let i = 0; i < 200 && state().queue.length; i++) await delay(25);
  assert.deepEqual(messages.map((m) => m.content), [qMix, "混合批次终答正确归属"]);

  // 3. P2-4: Sourceless terminal frame mixed with valid finished frame in actual transcript MUST return unattributed
  const qSrc = "无来源混合终止批次测试";
  const createRow2 = {
    type: "GENERIC",
    status: "DONE",
    content: 'availableModes_count=2\n\n{"agentId":"ag-known-2","status":"running"}',
  };
  const sourcelessBatch =
    mkFrame("agent-notification", "Agent ag-known-2 finished.", 'source-agent-id="ag-known-2" event="finished" ') + "\n\n" +
    mkFrame("agent-notification", "Task completed.", 'event="finished" ');
  fs.writeFileSync(
    transcript,
    question(`<USER_REQUEST>\n${qSrc}\n</USER_REQUEST>`) +
      JSON.stringify(createRow2) + "\n" +
      question(`<USER_REQUEST>\n${sourcelessBatch}\n</USER_REQUEST>`) +
      answer("不应误归属的答复"),
  );
  assert.deepEqual(hook.resolveTurnAfterNotification(transcript, sourcelessBatch, hook.DEFAULT_POLICY), { unattributed: true });

  // 4. P1-A: Out-of-order concurrent enqueue (turn 2 acquires lock first, turn 1 arrives after) captures BOTH turns
  const qOoo = "倒序并发超长同文回合";
  const wOoo = `<USER_REQUEST>\n${qOoo}\n</USER_REQUEST>`;
  const pad1 = JSON.stringify({ type: "GENERIC", status: "DONE", content: "1".repeat(1150 * 1024) }) + "\n";
  const pad2 = JSON.stringify({ type: "GENERIC", status: "DONE", content: "2".repeat(1150 * 1024) }) + "\n";
  fs.writeFileSync(transcript, question(wOoo) + pad1 + answer("倒序第一轮终答"));
  const stat1 = fs.statSync(transcript);
  const snap1 = await hook.enqueueCapture("unit-test-probe-only", qOoo, qOoo, transcript, paths);
  assert.ok(snap1);
  // Capture snapshot1's exact end/tail before turn 2 is appended
  const savedDoc = JSON.parse(fs.readFileSync(paths.sessionMapPath, "utf8"));
  const preWindow1 = savedDoc["unit-test-probe-only"].queue[0];
  delete savedDoc["unit-test-probe-only"];
  fs.writeFileSync(paths.sessionMapPath, JSON.stringify(savedDoc));
  // Now append turn 2 and start sending turn 2 FIRST (holding on user)
  fs.appendFileSync(transcript, question(wOoo) + pad2 + answer("倒序第二轮终答"));
  receiver.hold = "user";
  let releaseOoo;
  receiver.holdGate = new Promise((resolve) => { releaseOoo = resolve; });
  const heldOoo = new Promise((resolve) => { receiver.held = resolve; });
  const stopSecondFirst = stop(qOoo);
  await heldOoo;
  // While turn 2 is actively in-flight at larger end, enqueue earlier turn 1 (smaller end!)
  const enq1 = await hook.enqueueCapture("unit-test", qOoo, qOoo, transcript, paths, {
    file: preWindow1.file,
    end: stat1.size,
    tailHash: preWindow1.tailHash,
    contentEnd: preWindow1.contentEnd,
    rawUserHash: preWindow1.rawUserHash,
    answer: "",
  });
  assert.ok(enq1, "earlier long turn arriving out-of-order MUST enqueue independently");
  assert.equal(state().queue.length, 2);
  releaseOoo();
  await stopSecondFirst;
  for (let i = 0; i < 250 && state().queue.length; i++) await delay(25);
  assert.equal(state().queue.length, 0);
  const oooReplies = messages.filter((m) => m.role === "assistant" && m.content.startsWith("倒序第")).map((m) => m.content);
  assert.equal(oooReplies.length, 2);
  assert.ok(oooReplies.includes("倒序第一轮终答") && oooReplies.includes("倒序第二轮终答"));

  // 5. P2-5: >16MiB (17MiB) tool output in agent notification chain still resolves cleanly
  const qHuge = "超长17MiB代理通知归属测试";
  const createHuge = {
    type: "GENERIC",
    status: "DONE",
    content: 'availableModes_count=2\n\n{"agentId":"ag-huge-1","status":"running"}',
  };
  const hugeRow = JSON.stringify({ type: "GENERIC", status: "DONE", content: "h".repeat(1024 * 1024) }) + "\n";
  const finHuge = mkFrame("agent-notification", "Agent ag-huge-1 finished.", 'source-agent-id="ag-huge-1" event="finished" ');
  fs.writeFileSync(transcript, question(`<USER_REQUEST>\n${qHuge}\n</USER_REQUEST>`) + JSON.stringify(createHuge) + "\n");
  for (let i = 0; i < 17; i++) fs.appendFileSync(transcript, hugeRow);
  fs.appendFileSync(transcript, question(`<USER_REQUEST>\n${finHuge}\n</USER_REQUEST>`) + answer("17MiB终答配对成功"));
  const resHuge = hook.resolveTurnAfterNotification(transcript, finHuge, hook.DEFAULT_POLICY);
  assert.equal(resHuge?.origCleanUser, qHuge);
  assert.equal(resHuge?.window?.answer, "17MiB终答配对成功");
});

test("background task wakeups skip interim Stop captures & duplicate PreInvocation searches, capturing only final answer once", async (context) => {
  const { transcript, stop, state, messages, requests, env, paths } = await fixture(context);
  // Also serve /api/v1/search/search on a dedicated mock for PreInvocation same_turn verification
  let searchCalls = 0;
  const searchSrv = http.createServer((req, res) => {
    if (req.url === "/api/v1/search/search") {
      searchCalls++;
      res.end(JSON.stringify({
        status: "ok",
        result: { entries: [{ uri: "viking://user/u/memories/entities/a.md", category: "entities", score: 0.9, detail: "overview", text: "实体正文" }] },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  context.after(() => { searchSrv.closeAllConnections(); searchSrv.close(); });
  searchSrv.listen(0, "127.0.0.1");
  await once(searchSrv, "listening");

  const runHook = (event, payload, customEnv = env) => {
    const child = spawn(process.execPath, [hookFile, event], { env: customEnv });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stdin.end(JSON.stringify(payload));
    return once(child, "close").then(([code]) => {
      assert.equal(code, 0);
      return JSON.parse(out);
    });
  };

  const user = "降低档位并验证";
  const wrapped = `<USER_REQUEST>\n${user}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  const bgStart = JSON.stringify({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: conv/task-1" }) + "\n";
  const interim = answer("正在测试，请稍候...");
  const bgDone = JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: '[Message] sender=conv/task-1 content=Task id "conv/task-1" finished with result: OK' }) + "\n";
  const finalResp = answer("实测完成，最终结论在此");

  // 1. User starts turn + background task running + interim reply -> Stop must skip interim_waiting
  fs.writeFileSync(transcript, question(wrapped) + bgStart + interim);

  // PreInvocation on first turn hits search once; second PreInvocation after wakeup on same USER_INPUT skips via same_turn
  const searchConf = path.join(path.dirname(env.OPENVIKING_CLI_CONFIG_FILE), "ovcli-search.conf");
  fs.writeFileSync(searchConf, JSON.stringify({ url: `http://127.0.0.1:${searchSrv.address().port}`, api_key: "k" }));
  const searchEnv = { ...env, OPENVIKING_CLI_CONFIG_FILE: searchConf };
  const pre1 = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: user, transcriptPath: transcript }, searchEnv);
  assert.ok(pre1.injectSteps?.length === 1);
  assert.equal(searchCalls, 1);

  await stop(user);
  assert.equal(messages.length, 0);
  assert.equal(fs.existsSync(paths.sessionMapPath), false);

  // 2. Background task finishes -> PreInvocation on same logical turn skips HTTP search (same_turn)
  fs.appendFileSync(transcript, bgDone);
  const pre2 = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: user, transcriptPath: transcript }, searchEnv);
  assert.deepEqual(pre2, {});
  assert.equal(searchCalls, 1);

  // 3. Final answer arrives -> Stop captures final answer once; repeated Stop on same turn is deduplicated
  fs.appendFileSync(transcript, finalResp);
  await stop(user);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map((m) => m.content), [user, "实测完成，最终结论在此"]);
  assert.deepEqual(requests, ["create", "user", "assistant"]);

  await stop(user);
  assert.equal(messages.length, 2);

  // 4. A brand-new turn with identical text starts at a new offset -> triggers search & capture again
  fs.appendFileSync(transcript, question(wrapped) + answer("第二次回复"));
  const pre3 = await runHook("PreInvocation", { conversationId, invocationNum: 0, lastUserInput: user, transcriptPath: transcript }, searchEnv);
  assert.deepEqual(pre3, {}); // already seen entry deduped, but HTTP search WAS executed
  assert.equal(searchCalls, 2);
  await stop(user);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.deepEqual(messages.map((m) => m.content), [user, "实测完成，最终结论在此", user, "第二次回复"]);
});

test("Stop captures AGY <USER_REQUEST>-wrapped USER_INPUT rows (short & long) and skips delegated subagents", async (context) => {
  const { transcript, stop, state, messages, requests, env, paths } = await fixture(context);
  const rawUser = "检查记忆系统状态并核对 </USER_REQUEST> 边界";
  const wrapped = `<USER_REQUEST>\n${rawUser}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-16T07:00:00+08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel updated.\n</USER_SETTINGS_CHANGE>`;
  fs.writeFileSync(transcript, question(wrapped) + answer("一切已核验完成"));
  await stop(rawUser);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.map((m) => m.content), [rawUser, "一切已核验完成"]);
  assert.deepEqual(requests, ["create", "user", "assistant"]);

  // Long turn (>1MB tail window) with <USER_REQUEST> wrapper also recovers cleanly
  const longPadding = JSON.stringify({ type: "TOOL_RESULT", content: "中".repeat(400000) }) + "\n";
  const longUser = "长上下文包裹测试";
  const longWrapped = `<USER_REQUEST>\n${longUser}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  fs.appendFileSync(transcript, question(longWrapped) + longPadding + answer("长回答OK"));
  await stop(longUser);
  for (let attempt = 0; attempt < 200 && state().queue.length; attempt++) await delay(25);
  assert.equal(state().queue.length, 0);
  assert.deepEqual(messages.slice(-2).map((m) => m.content), [longUser, "长回答OK"]);

  // Delegated subagent env skips SessionStart, PreInvocation, and Stop
  const subEnv = { ...env, ANTIGRAVITY_CONVERSATION_ID: "sub-child", ANTIGRAVITY_ROOT_CONVERSATION_ID: "main-root" };
  const runSub = (event, payload) => {
    const child = spawn(process.execPath, [hookFile, event], { env: subEnv });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stdin.end(JSON.stringify(payload));
    return once(child, "close").then(([code]) => {
      assert.equal(code, 0);
      return JSON.parse(out);
    });
  };
  assert.deepEqual(await runSub("SessionStart", { conversationId: "sub-child" }), {});
  assert.deepEqual(await runSub("PreInvocation", { conversationId: "sub-child", invocationNum: 0, lastUserInput: "子代理任务" }), {});
  assert.deepEqual(await runSub("Stop", { conversationId: "sub-child", terminationReason: "NO_TOOL_CALL", lastUserInput: "子代理任务", transcriptPath: transcript }), { decision: "" });
  assert.equal(messages.length, 4);
  assert.match(fs.readFileSync(paths.metricsLogPath, "utf8"), /"reason":"subagent"/);
});
