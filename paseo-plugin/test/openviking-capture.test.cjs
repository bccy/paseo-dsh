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
      return;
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

test("compaction markers crossing chunk and incremental boundaries are counted once", async (context) => {
  const { transcript, hook } = await fixture(context);
  fs.writeFileSync(transcript, "x".repeat(65530) + '"CONTEXT_COMPACTION"<CONTEXT_SU');
  const first = hook.detectCompactionState(transcript, {});
  assert.equal(first.meta.count, 1);
  fs.appendFileSync(transcript, 'MMARY>' + "x".repeat(65520) + '"COMPACTION"');
  const next = hook.detectCompactionState(transcript, first.meta);
  assert.equal(next.meta.count, 3);
  assert.deepEqual(next, hook.detectCompactionState(transcript, {}));
});
