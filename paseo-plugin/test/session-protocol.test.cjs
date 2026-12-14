require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { test } = require("node:test");
const { ProviderEventSchema } = require("@getpaseo/plugin/server/provider");
const { DshSession } = require("../server/session.ts");

const root = "root";
const child = "worker";
const prompt = { clientMessageId: "first", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } };
const question = { callId: null, timed: true, questions: [{ id: "pick", question: "Pick", header: "Pick" }] };
const answer = { behavior: "allow", updatedInput: { answers: { Pick: "ok" } } };
const message = (seq, text) => ({
  type: "assistant/message", seq, data: { turn: 1, step: seq, message: { id: `msg-${seq}`, content: [{ type: "text", text }] } },
});
const terminal = (seq, kind = "completed") => ({ type: "turn/end", seq, data: { turn: 1, reason: { kind } } });

async function fixture(context, methods = {}) {
  const events = [];
  const logs = [];
  const handlers = {};
  const peer = {
    async attachSession(sessionId, callbacks) { Object.assign(handlers, callbacks); },
    async closeSession() {},
    async usage() { return { available: false }; },
    ...methods,
  };
  const session = new DshSession({
    sessionId: root, cwd: process.cwd(), env: {}, route: { provider: "fixture", model: "fixture" },
    mode: "build", modes: [{ id: "build", label: "Build" }], models: [], thinkingOptions: [], subsession: true,
    emit(event) { ProviderEventSchema.parse(event); events.push(event); },
    log(line) { logs.push(line); },
    acquireProcess: async () => ({ process: peer, reused: true }), releaseProcess() {},
  });
  await session.open();
  context.after(() => session.close());
  return { session, handlers, peer, events, logs };
}

test("an incomplete stream reports failure on the affected turn only", async context => {
  const { handlers, events } = await fixture(context);
  handlers.onStatus("running", root);
  handlers.onOutputError("outbound queue full", root);
  handlers.onEvent({ sessionId: root, event: terminal(3) });
  handlers.onStatus("idle", root);
  handlers.onStatus("running", root);
  handlers.onEvent({ sessionId: root, event: terminal(7) });
  handlers.onStatus("idle", root);
  const turns = events.filter(event => event.type === "session.turn");
  assert.deepEqual(turns.map(turn => turn.state), ["started", "failed", "started", "completed"]);
  assert.match(turns[1].error.message, /outbound queue full/);
  assert.equal(events.some(event => event.type === "session.runtime_failed"), false);
});

for (const scenario of ["queued timeout", "write refused", "sync throw"]) {
  test(`interrupt preserves the live turn and question on ${scenario}`, async context => {
    const failure = new Error(scenario);
    const { session, handlers, events } = await fixture(context, {
      cancel(sessionId, timeout) {
        assert.equal(sessionId, root);
        assert.equal(timeout, 1500);
        if (scenario === "sync throw") throw failure;
        return Promise.reject(Object.assign(failure, { delivery: "not_sent" }));
      },
    });
    handlers.onStatus("running", root);
    const started = events.at(-1);
    const waiting = handlers.onQuestion(question, root);
    const permissionId = events.at(-1).request.id;
    await assert.rejects(session.interrupt(), error => error === failure);
    assert.equal(events.at(-1).type, "session.permission");
    session.resolvePermission(permissionId, answer);
    assert.equal((await waiting).answers[0].custom, "ok");
    handlers.onEvent({ sessionId: root, event: message(2, "still running") });
    handlers.onStatus("idle", root);
    assert.deepEqual(events.filter(event => event.type === "session.turn").map(event => [event.turnId, event.state]),
      [[started.turnId, "started"], [started.turnId, "completed"]]);
  });
}

test("a late cancel timeout cannot settle a subsequent live turn", async context => {
  const pending = Promise.withResolvers();
  const { session, handlers, events } = await fixture(context, { cancel: () => pending.promise });
  handlers.onStatus("running", root);
  const interrupt = session.interrupt();
  handlers.onStatus("idle", root);
  handlers.onStatus("running", root);
  pending.reject(Object.assign(new Error("late"), { delivery: "unknown" }));
  await assert.rejects(interrupt, /late/);
  handlers.onStatus("idle", root);
  assert.deepEqual(events.filter(event => event.type === "session.turn").map(event => event.state),
    ["started", "completed", "started", "completed"]);
});

for (const scenario of ["instant", "skill", "steer", "failed"]) {
  test(`same read chunk orders prompt receipt before terminal for ${scenario}`, async context => {
    const { session, handlers, peer, events } = await fixture(context);
    if (scenario === "steer") handlers.onStatus("running", root);
    peer.prompt = () => {
      if (scenario !== "steer") handlers.onStatus("running", root);
      const reply = scenario === "failed" ? Promise.reject(new Error("RPC failed")) : Promise.resolve({ messageId: "wire-id" });
      handlers.onEvent({ sessionId: root, event: message(2, "reply") });
      handlers.onEvent({ sessionId: root, event: terminal(3) });
      handlers.onStatus("idle", root);
      return reply;
    };
    await session.prompt({
      ...prompt, delivery: scenario === "steer" ? "steer" : "auto",
      input: scenario === "skill" ? { type: "command", name: "example" } : prompt.input,
    });
    const turns = events.filter(event => event.type === "session.turn");
    assert.deepEqual(turns.map(event => event.state), ["started", "completed"]);
    assert.equal(turns[0].turnId, turns[1].turnId);
    const receipt = events.find(event => event.type === "session.prompt_result");
    assert.ok(events.indexOf(receipt) < events.indexOf(turns[1]));
    if (scenario === "failed") {
      assert.equal(receipt.result.type, "failed");
      assert.equal(events.some(event => event.item?.type === "user_message"), false);
    } else {
      const echo = events.find(event => event.item?.type === "user_message");
      assert.deepEqual(echo.item.revertToken, { messageId: "wire-id" });
      assert.ok(events.indexOf(echo) < events.indexOf(receipt));
      assert.ok(events.indexOf(echo) < events.findIndex(event => event.item?.type === "assistant_message"));
      assert.deepEqual(receipt.result, { type: scenario === "steer" ? "steer" : "turn", turnId: turns[0].turnId });
    }
  });
}

for (const delivery of ["auto", "steer"]) {
  test(`one ${delivery} receipt releases consecutive same-chunk turns in order`, async context => {
    const { session, handlers, peer, events } = await fixture(context);
    if (delivery === "steer") handlers.onStatus("running", root);
    peer.prompt = () => {
      const result = Promise.resolve({ messageId: "wire" });
      for (const seq of [1, 2, 3]) {
        handlers.onStatus("running", root);
        handlers.onEvent({ sessionId: root, event: message(seq, `reply-${seq}`) });
        if (seq === 2) handlers.onOutputError("incomplete", root);
        handlers.onStatus("idle", root);
      }
      return result;
    };
    await session.prompt({ ...prompt, delivery });
    const turns = events.filter(event => event.type === "session.turn");
    const receipt = events.find(event => event.type === "session.prompt_result");
    assert.deepEqual(receipt.result, { type: delivery === "steer" ? "steer" : "turn", turnId: turns[0].turnId });
    assert.deepEqual(events.flatMap(event => {
      if (event.type === "session.turn") return [event.state];
      if (event === receipt) return ["receipt"];
      return ["user_message", "assistant_message"].includes(event.item?.type) ? [event.item.text] : [];
    }), ["started", "hello", "receipt", "reply-1", "completed", "started", "reply-2", "failed", "started", "reply-3", "completed"]);
    assert.equal(new Set(turns.map(turn => turn.turnId)).size, 3);
    for (const index of [0, 2, 4]) assert.equal(turns[index].turnId, turns[index + 1].turnId);
    assert.equal(turns[3].error.message, "incomplete");
  });
}

for (const limit of [511, 512, "bytes", "count-and-bytes", "consecutive-compressed"]) {
  test(`P2-04 pending receipt survives buffer overflow at ${limit}`, async context => {
    const { session, handlers, peer, events } = await fixture(context);
    const count = limit === "bytes" ? 1 : typeof limit === "number" ? limit : 512;
    const compressedAt = limit === "count-and-bytes" ? 512 : limit === "consecutive-compressed" ? 511 : Infinity;
    const longText = "🧭".repeat(limit === "consecutive-compressed" ? 2_040_000 : 2 * 1024 * 1024);
    peer.prompt = async () => {
      handlers.onStatus("running", root);
      for (let seq = 1; seq <= count; seq++) {
        handlers.onEvent({ sessionId: root, event: message(seq, seq >= compressedAt ? longText : `line-${seq}`) });
      }
      handlers.onStatus("idle", root);
      handlers.onStatus("running", root);
      const text = limit === "bytes" ? longText : "next";
      handlers.onEvent({ sessionId: root, event: message(count + 1, text) });
      return { messageId: "wire" };
    };
    await session.prompt(prompt);
    const receipts = events.filter(event => event.type === "session.prompt_result");
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.equal(receipt.result.type, "turn");
    handlers.onStatus("idle", root);
    const turns = events.filter(event => event.type === "session.turn");
    assert.deepEqual(turns.map(event => event.state), ["started", "completed", "started", "completed"]);
    assert.equal(receipt.result.turnId, turns[1].turnId);
    assert.notEqual(turns[1].turnId, turns[2].turnId);
    assert.equal(turns[2].turnId, turns[3].turnId);
    const echo = events.find(event => event.item?.type === "user_message");
    assert.deepEqual(echo.item.revertToken, { messageId: "wire" });
    assert.ok(events.indexOf(echo) < events.indexOf(receipt));
    assert.ok(events.indexOf(receipt) < events.indexOf(turns[1]));
    const replies = events.filter(event => event.item?.type === "assistant_message");
    assert.equal(replies.length, count + 1);
    assert.ok(events.indexOf(receipt) < events.indexOf(replies[0]));
    assert.ok(events.indexOf(replies[count - 1]) < events.indexOf(turns[1]));
    assert.ok(events.indexOf(replies[count]) > events.indexOf(turns[2]));
    if (limit === "bytes") assert.equal(Buffer.byteLength(replies[count].item.text), 8 * 1024 * 1024);
    for (let seq = compressedAt; seq <= count; seq++) assert.equal(replies[seq - 1].item.text, longText);
    assert.ok(!events.some(event => event.type === "session.runtime_failed"));
  });
}

for (const [method, code] of [["openSync", "EACCES"], ["writeFileSync", "ENOSPC"], ["readSync", "EIO"]]) {
  test(`P2-04 ${code} cannot reject an executed prompt or lose control events`, async context => {
    const { session, handlers, peer, events } = await fixture(context);
    const fs = require("node:fs");
    const failure = Object.assign(new Error(code), { code });
    const injected = context.mock.method(fs, method, () => { throw failure; });
    peer.prompt = async () => {
      const reply = Promise.resolve({ messageId: "executed" });
      handlers.onStatus("running", root);
      for (let seq = 1; seq <= 511; seq++) handlers.onEvent({ sessionId: root, event: message(seq, `line-${seq}`) });
      handlers.onStatus("idle", root);
      handlers.onStatus("running", root);
      handlers.onEvent({ sessionId: root, event: message(512, "next") });
      handlers.onEvent({ sessionId: root, event: terminal(513, "aborted") });
      handlers.onStatus("idle", root);
      return reply;
    };
    try {
      await session.prompt(prompt);
    } finally {
      injected.mock.restore();
    }
    assert.equal(injected.mock.callCount(), 0);
    const receipts = events.filter(event => event.type === "session.prompt_result");
    const turns = events.filter(event => event.type === "session.turn");
    assert.deepEqual(receipts.map(event => event.result), [{ type: "turn", turnId: turns[0].turnId }]);
    assert.deepEqual(turns.map(event => event.state), ["started", "completed", "started", "canceled"]);
    assert.equal(turns[2].turnId, turns[3].turnId);
    const echo = events.find(event => event.item?.type === "user_message");
    assert.deepEqual(echo.item.revertToken, { messageId: "executed" });
    assert.ok(events.indexOf(echo) < events.indexOf(receipts[0]));
    assert.ok(events.indexOf(receipts[0]) < events.indexOf(turns[1]));
    assert.equal(events.filter(event => event.item?.type === "assistant_message").length, 512);
    assert.ok(!events.some(event => event.type === "session.runtime_failed"));
  });
}

test("P2-04 a saturated timeline retains each turn boundary and the original receipt", async context => {
  const { session, handlers, peer, events } = await fixture(context);
  peer.prompt = async () => {
    handlers.onStatus("running", root);
    for (let seq = 1; seq <= 2048; seq++) handlers.onEvent({ sessionId: root, event: message(seq, `line-${seq}`) });
    handlers.onStatus("idle", root);
    for (let turn = 1; turn <= 600; turn++) {
      handlers.onStatus("running", root);
      if (turn % 3 === 0) handlers.onEvent({ sessionId: root, event: terminal(2048 + turn, "aborted") });
      handlers.onStatus("idle", root);
    }
    return { messageId: "executed" };
  };
  await session.prompt(prompt);
  const receipt = events.find(event => event.type === "session.prompt_result");
  const turns = events.filter(event => event.type === "session.turn");
  assert.deepEqual(receipt.result, { type: "turn", turnId: turns[0].turnId });
  assert.ok(events.indexOf(receipt) < events.indexOf(turns[1]));
  assert.equal(turns.length, 1202);
  assert.equal(new Set(turns.map(turn => turn.turnId)).size, 601);
  for (let turn = 0; turn <= 600; turn++) {
    const started = turns[turn * 2];
    const ended = turns[turn * 2 + 1];
    assert.equal(started.state, "started");
    assert.equal(ended.turnId, started.turnId);
    assert.equal(ended.state, turn === 0 ? "failed" : turn % 3 === 0 ? "canceled" : "completed");
  }
  assert.equal(events.filter(event => event.type === "session.notice").length, 1);
  assert.ok(!events.some(event => event.type === "session.runtime_failed"));
});

test("a question abort only withdraws its own card and stale clicks cannot resolve a new card", async context => {
  const { session, handlers, events } = await fixture(context);
  const controller = new AbortController();
  const first = handlers.onQuestion(question, root, controller.signal);
  const staleId = events.at(-1).request.id;
  const second = handlers.onQuestion(question, root);
  const currentId = events.at(-1).request.id;
  controller.abort(new Error("expired"));
  assert.equal(events.at(-1).permissionId, staleId);
  await assert.rejects(first, /expired/);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  session.resolvePermission(staleId, answer);
  assert.equal(events.filter(event => event.type === "session.permission_resolved").length, 1);
  session.resolvePermission(currentId, answer);
  assert.deepEqual((await second).answers, [{ id: "pick", selected: [], custom: "ok" }]);
  const next = handlers.onQuestion(question, root);
  assert.notEqual(events.at(-1).request.id, staleId);
  session.resolvePermission(events.at(-1).request.id, answer);
  await next;
});

for (const cause of ["close", "exit", "aborted", "completed"]) {
  test(`withdraw pending question and plan on ${cause}, then reopen`, async context => {
    const { session, handlers, events } = await fixture(context);
    handlers.onStatus("running", root);
    const plan = { ...question, questions: [{ ...question.questions[0], intent: { kind: "plan-review" } }] };
    const waiting = Promise.allSettled([handlers.onQuestion(question, root), handlers.onQuestion(plan, root)]);
    const oldIds = events.filter(event => event.type === "session.permission").map(event => event.request.id);
    if (cause === "close") await session.close();
    else if (cause === "exit") handlers.onExit(1, null);
    else {
      handlers.onEvent({ sessionId: root, event: terminal(3, cause) });
      handlers.onStatus("idle", root);
    }
    assert.deepEqual(events.filter(event => event.type === "session.permission_resolved").map(event => event.permissionId), oldIds);
    assert.ok((await waiting).every(result => result.status === "rejected"));
    const reopened = await fixture(context);
    const current = reopened.handlers.onQuestion(question, root);
    const freshId = reopened.events.at(-1).request.id;
    assert.ok(!oldIds.includes(freshId));
    reopened.session.resolvePermission(oldIds[0], answer);
    assert.ok(!reopened.events.some(event => event.type === "session.permission_resolved"));
    reopened.session.resolvePermission(freshId, answer);
    assert.equal((await current).answers[0].custom, "ok");
  });
}

test("live options are validated before any write while stale open settings remain best effort", async context => {
  const writes = [];
  const { session, logs } = await fixture(context, {
    async setPermission(sessionId, current) { writes.push(current); return { current }; },
    async setConfig(sessionId, config) { writes.push(config); return config; },
    async setPlan(sessionId, active) { writes.push(active); return { active }; },
  });
  for (const id of ["typo", "dsh:gone:field"]) {
    await assert.rejects(session.configure({ providerOptions: { [id]: null } }), new RegExp(id));
    await assert.rejects(session.configure({
      mode: "build", model: "fixture/new", providerOptions: { permission: "next", [id]: "on" },
    }), new RegExp(id));
  }
  await assert.rejects(session.configure({ mode: "build", providerOptions: { permission: "next", preset: false } }), /preset/);
  session.stagePendingDshSettings({ "dsh:gone:field": false });
  await session.applyPendingDshSettings();
  assert.ok(logs.some(line => line.includes("dsh:gone:field")));
  assert.deepEqual(writes, []);
  await session.configure({ providerOptions: { permission: "next" } });
  assert.deepEqual(writes, ["next"]);
});

const parentEvents = [
  { type: "turn/start", seq: 0, data: { turn: 1 } },
  { type: "tool/call", seq: 1, data: { callId: "call", name: "subagent", arguments: { name: "helper", prompt: "read" } } },
  { type: "subagent/catalog", seq: 2, data: { version: 3, childId: child, mode: "continuable", name: "helper", label: "Helper" } },
  { type: "tool/result", seq: 3, data: { toolCallId: "call", meta: { kind: "activation", name: "helper" } } },
  terminal(4),
];

for (const scenario of ["overlap", "new turn", "status only", "open suffix", "start only", "fresh read"]) {
  test(`child replay reconciles buffered statuses with durable events: ${scenario}`, async context => {
    const openSuffix = scenario === "open suffix" || scenario === "start only";
    const history = [parentEvents[0], message(1, "before"), terminal(2, "aborted")];
    const next = { type: "turn/start", seq: 3, data: { turn: 2 } };
    let reads = 0;
    const { session, handlers, events } = await fixture(context, {
      async history(sessionId) {
        if (sessionId === root) return { available: true, inheritedEventCount: 0, events: parentEvents };
        if (++reads === 1 && scenario === "fresh read") return { available: false, events: [] };
        return { available: true, inheritedEventCount: 0, events: openSuffix ? [...history, next] : history };
      },
      async subagents() {
        handlers.onStatus("running", child);
        for (const event of history) handlers.onEvent({ sessionId: child, event });
        handlers.onStatus("idle", child);
        if (openSuffix || ["new turn", "status only"].includes(scenario)) {
          if (scenario !== "start only") handlers.onStatus("running", child);
          if (scenario !== "status only") {
            handlers.onEvent({ sessionId: child, event: next });
            handlers.onEvent({ sessionId: child, event: message(4, "after") });
            handlers.onEvent({ sessionId: child, event: terminal(5, "error") });
          }
          handlers.onStatus("idle", child);
        }
        return { available: true, subagents: [{ sessionId: child, parentSessionId: root, label: "Helper" }] };
      },
    });
    await session.replayHistory();
    await session.replaySubagents();
    session.markRootReady();
    assert.equal(reads, scenario === "fresh read" ? 2 : 1);
    const rows = events.filter(event => event.sessionId !== root);
    const expected = openSuffix ? [] : ["canceled"];
    const hasOutput = openSuffix || scenario === "new turn";
    if (hasOutput) expected.push("started", "failed");
    if (scenario === "status only") expected.push("started", "completed");
    assert.deepEqual(rows.filter(event => event.type === "session.turn").map(event => event.state), expected);
    if (hasOutput) {
      const started = rows.find(event => event.state === "started");
      const ended = rows.find(event => event.state === "failed");
      const reply = rows.find(event => event.item?.text === "after");
      assert.equal(started.turnId, ended.turnId);
      assert.ok(rows.indexOf(started) < rows.indexOf(reply) && rows.indexOf(reply) < rows.indexOf(ended));
    }
    assert.deepEqual(rows.filter(event => event.item?.type === "assistant_message").map(event => event.item.text),
      hasOutput ? ["before", "after"] : ["before"]);
  });
}

for (const scenario of ["prefetched", "fresh", "fresh with status", "fresh idle only", "live error"]) {
  test(`replay discards only covered child output errors before the next turn: ${scenario}`, async context => {
    let reads = 0;
    const history = [parentEvents[0], message(1, "recovered"), terminal(2)];
    const { session, handlers, events } = await fixture(context, {
      async history(sessionId) {
        if (sessionId === root) return { available: true, inheritedEventCount: 0, events: parentEvents };
        if (++reads === 1 && scenario.startsWith("fresh")) return { available: false, events: [] };
        return { available: true, inheritedEventCount: 0, events: history };
      },
      async subagents() {
        const hasStatus = scenario.endsWith("status") || scenario.endsWith("idle only");
        if (hasStatus) handlers.onStatus("running", child);
        handlers.onEvent({ sessionId: child, event: history[0] });
        handlers.onOutputError("old missing frame", child);
        if (!scenario.endsWith("idle only")) handlers.onEvent({ sessionId: child, event: history[2] });
        if (hasStatus) handlers.onStatus("idle", child);
        if (scenario === "live error") handlers.onOutputError("new missing frame", child);
        return { available: true, subagents: [{ sessionId: child, parentSessionId: root, label: "Helper" }] };
      },
    });
    await session.replayHistory();
    await session.replaySubagents();
    session.markRootReady();
    handlers.onEvent({ sessionId: child, event: { type: "turn/start", seq: 3, data: { turn: 2 } } });
    handlers.onEvent({ sessionId: child, event: terminal(4) });
    const rows = events.filter(event => event.sessionId !== root);
    const turns = rows.filter(event => event.type === "session.turn");
    assert.deepEqual(turns.map(event => event.state), ["completed", "started", scenario === "live error" ? "failed" : "completed"]);
    assert.equal(turns[1].turnId, turns[2].turnId);
    assert.equal(turns[2].error?.message, scenario === "live error" ? "new missing frame" : undefined);
    assert.ok(!rows.some(event => event.notice?.description === "old missing frame"));
    assert.equal(reads, scenario.startsWith("fresh") ? 2 : 1);
  });
}

for (const order of ["error-first", "error-before-start", "no-status", "start-before-status"]) {
  test(`P1-06 child output loss is confined to one turn with ${order}`, async context => {
    const { session, handlers, events } = await fixture(context);
    handlers.onChildOpened({ sessionId: child, parentSessionId: root, label: "Helper" });
    const start = seq => handlers.onEvent({ sessionId: child, event: { type: "turn/start", seq, data: { turn: seq } } });
    const end = seq => handlers.onEvent({ sessionId: child, event: terminal(seq) });
    if (order === "start-before-status" || order === "no-status") start(1);
    handlers.onOutputError("missing output", child);
    if (order === "error-before-start") start(1);
    if (order !== "no-status") handlers.onStatus("running", child);
    if (order !== "error-first") end(2);
    if (order !== "no-status") handlers.onStatus("idle", child);
    start(3);
    end(4);
    session.markRootReady();
    const opened = events.find(event => event.type === "session.opened" && event.parentSessionId === root);
    const turns = events.filter(event => event.type === "session.turn" && event.sessionId === opened.sessionId);
    assert.deepEqual(turns.map(event => event.state), ["started", "failed", "started", "completed"]);
    assert.equal(turns[0].turnId, turns[1].turnId);
    assert.equal(turns[1].error.message, "missing output");
    assert.notEqual(turns[0].turnId, turns[2].turnId);
    assert.equal(turns[2].turnId, turns[3].turnId);
  });
}

for (const ending of ["idle", "completed", "aborted"]) {
  test(`P1-06 child output error before the view opens is replayed in order with ${ending}`, async context => {
    const { session, handlers, events } = await fixture(context);
    handlers.onStatus("running", root);
    handlers.onChildOpened({ sessionId: child, parentSessionId: root, label: "Helper" });
    handlers.onStatus("running", child);
    handlers.onOutputError("child output incomplete", child);
    if (ending !== "idle") handlers.onEvent({ sessionId: child, event: terminal(2, ending) });
    handlers.onStatus("idle", child);
    handlers.onStatus("running", child);
    handlers.onStatus("idle", child);
    session.markRootReady();
    handlers.onStatus("idle", root);
    const opened = events.find(event => event.type === "session.opened" && event.parentSessionId === root);
    const rows = events.filter(event => event.sessionId === opened.sessionId);
    const turns = rows.filter(event => event.type === "session.turn");
    assert.deepEqual(turns.map(event => event.state), ["started", ending === "aborted" ? "canceled" : "failed", "started", "completed"]);
    assert.equal(turns[0].turnId, turns[1].turnId);
    assert.equal(turns[1].error?.message, ending === "aborted" ? undefined : "child output incomplete");
    const notices = events.filter(event => event.type === "session.notice" && event.notice.description === "child output incomplete");
    assert.equal(notices.length, 1);
    assert.ok(rows.indexOf(turns[0]) < rows.indexOf(notices[0]) && rows.indexOf(notices[0]) < rows.indexOf(turns[1]));
    assert.deepEqual(events.filter(event => event.sessionId === root && event.type === "session.turn").map(event => event.state),
      ["started", "completed"]);
  });
}

test("preserve marker lengths, human quotes and batches through live echoes and both replays", async context => {
  const { promptSource } = await import("../../dsh-bridge/lib/paseo-system-envelope.js");
  const marked = (body, kind) => `${body}\n\n<paseo-message kind="${kind}" message-id="m" length="${body.length}"/>`;
  const schedule = marked(" \t前导🧭\n", "schedule");
  const quoted = marked(schedule, "user-message");
  const inputs = [
    [schedule, "paseo"], [quoted, "user"], [`${schedule}\n${schedule}\n\n`, "paseo"],
    [`${quoted}\n${schedule}\n`, "user"], [schedule.replace(/length="\d+"/, 'length="999"'), "user"],
    ["  plain text  ", "user"],
  ];
  const history = [parentEvents[0]];
  const labels = [];
  const { session, handlers, events } = await fixture(context, {
    async prompt(sessionId, label, content) {
      labels.push(label);
      const source = promptSource(content);
      const id = `msg-${history.length}`;
      history.push({ type: "user/message", seq: history.length, data: { content, id, source } });
      handlers.onStatus("running", root);
      handlers.onStatus("idle", root);
      return { messageId: id, sourceKind: source.kind };
    },
    async history() { return { available: true, inheritedEventCount: 0, events: history }; },
    async subagents() { return { available: true, subagents: [{ sessionId: child, parentSessionId: root, label: "Helper" }] }; },
  });
  for (const [text] of inputs) {
    await session.prompt({ ...prompt, clientMessageId: `input-${history.length}`, input: { type: "message", content: [{ type: "text", text }] } });
  }
  history.push(terminal(history.length));
  const rows = () => events.filter(event => event.item?.type === "user_message").map(({ item }) => [item.text, item.revertToken?.messageId]);
  const expected = inputs.map(([text, kind], index) => [text, kind === "user" ? `msg-${index + 1}` : undefined]);
  assert.deepEqual(rows(), expected.filter(([, id]) => id));
  assert.deepEqual(labels, inputs.map(([text]) => text));
  events.length = 0;
  await session.replayHistory();
  assert.deepEqual(rows(), expected);
  events.length = 0;
  await session.replaySubagents();
  session.markRootReady();
  assert.deepEqual(rows(), expected);
});

for (const scenario of ["success", "reject", "unavailable", "live", "timeout"]) {
  test(`open-scoped child history reuse with ${scenario}`, async context => {
    let reads = 0;
    const previous = message(1, "before");
    const { session, handlers, events } = await fixture(context, {
      async history(sessionId) {
        if (sessionId === root) return { available: true, inheritedEventCount: 0, events: parentEvents };
        reads++;
        if (reads === 1 && scenario === "reject") throw new Error("retry");
        if (reads === 1 && scenario === "unavailable") return { available: false, events: [] };
        if (reads === 1 && scenario === "timeout") return new Promise(() => {});
        const history = [{ type: "turn/start", seq: 0, data: { turn: 1 } }, previous];
        if (scenario !== "live") history.push(terminal(2));
        return { available: true, inheritedEventCount: 0, events: history };
      },
      async subagents() {
        if (scenario === "live" && reads === 1) {
          for (const event of [previous, message(2, "after"), terminal(3, "aborted")]) {
            handlers.onEvent({ sessionId: child, event });
          }
          handlers.onStatus("idle", child);
        }
        return { available: true, subagents: [{ sessionId: child, parentSessionId: root, label: "Helper" }] };
      },
    });
    await session.replayHistory();
    assert.equal(reads, 1);
    await session.replaySubagents();
    session.markRootReady();
    assert.equal(reads, ["success", "live"].includes(scenario) ? 1 : 2);
    const rows = events.filter(event => event.sessionId !== root);
    assert.deepEqual(rows.filter(event => event.item?.type === "assistant_message").map(event => event.item.text),
      scenario === "live" ? ["before", "after"] : ["before"]);
    assert.deepEqual(rows.filter(event => event.type === "session.turn").map(event => event.state),
      [scenario === "live" ? "canceled" : "completed"]);
    const before = reads;
    await session.replaySubagents();
    assert.equal(reads, before + 1);
  });
}

test("locked preset switch shows a gentle info reminder while genuine preset failures stay errors", async context => {
  let failureMessage = "This session has already started";
  const { session, events } = await fixture(context, {
    async presets() {
      return {
        available: true,
        current: "standard",
        default: "standard",
        presets: [
          { id: "standard", name: "standard" },
          { id: "chat", name: "chat" },
          { id: "broken-one", name: "broken-one", broken: "invalid config" },
        ],
      };
    },
    async setConfig() {
      throw new Error(failureMessage);
    },
  });
  await session.loadPresets();
  session.markRootReady();

  await session.configure({ providerOptions: { preset: "chat" } });
  const lockedNotice = events.filter(event => event.type === "session.notice").at(-1);
  assert.equal(lockedNotice?.notice.severity, "info");
  assert.equal(lockedNotice?.notice.title, "当前会话预设已锁定");
  assert.match(lockedNotice?.notice.description ?? "", /新建会话并在发送首条消息前选择/);
  assert.match(lockedNotice?.notice.description ?? "", /chat/);
  assert.equal(session.configState().providerOptions?.preset, "standard");

  failureMessage = 'agent preset "broken-one" cannot be used: invalid config';
  await session.configure({ providerOptions: { preset: "broken-one" } });
  const errorNotice = events.filter(event => event.type === "session.notice").at(-1);
  assert.equal(errorNotice?.notice.severity, "error");
  assert.equal(errorNotice?.notice.title, "切换预设失败");
  assert.match(errorNotice?.notice.description ?? "", /invalid config/);
  assert.equal(session.configState().providerOptions?.preset, "standard");
});
