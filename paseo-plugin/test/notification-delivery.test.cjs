require("./register-typescript.cjs");

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const { resolveLocale } = require("../server/locale.ts");
const { resolveNotificationLocale } = require("../server/notifications.ts");

function timeline(context) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const modulePath = require.resolve("../server/rewind-notice-append.ts");
  delete require.cache[modulePath];
  const delivery = require(modulePath);
  const listeners = new Set();
  const writes = [];
  let row;
  const api = {
    subscribe(callback) {
      listeners.add(callback);
      return { ready: Promise.resolve(), release: async () => assert.ok(listeners.delete(callback)) };
    },
    async append(item) {
      row = item;
      writes.push(item.data.message);
    },
    async refetch() {
      return { entries: row ? [{ item: row }] : [] };
    },
  };
  return {
    delivery, listeners, writes, api,
    capture: () => delivery.capturePaseo({ agents: { ref: () => ({ timeline: api }) } }),
    replace() {
      row = undefined;
      for (const callback of listeners) callback({ event: { type: "replacement" } });
    },
  };
}

test("a superseded verification cannot replace a newer file warning", async (context) => {
  const { delivery, listeners, writes, capture, api } = timeline(context);
  capture();
  const first = delivery.beginRewindReport("agent", "both");
  first.deliver({ tone: "success", message: "first" });
  context.mock.timers.tick(delivery.REWIND_REPLACEMENT_TIMEOUT_MS);
  await flush();
  assert.deepEqual(writes, ["first"]);
  let finish;
  api.refetch = () => new Promise((resolve) => { finish = resolve; });
  context.mock.timers.tick(delivery.REWIND_REPLACEMENT_VERIFY_DELAY_MS);
  await flush();
  const second = delivery.beginRewindReport("agent", "files");
  second.deliver({ tone: "warning", message: "second" });
  await flush();
  finish({ entries: [] });
  await flush();
  assert.deepEqual(writes, ["first", "second"]);
  assert.equal(listeners.size, 0);
});

test("queued conversation report watches the replacement after handle capture", async (context) => {
  const { delivery, listeners, writes, replace, capture } = timeline(context);
  const report = delivery.beginRewindReport("agent", "conversation");
  report.deliver({ tone: "success", message: "queued" });
  capture();
  await flush();
  assert.equal(listeners.size, 1);
  assert.deepEqual(writes, []);
  replace();
  await flush();
  assert.deepEqual(writes, ["queued"]);
  assert.equal(listeners.size, 0);
});

test("queued report verifies a replacement that preceded capture", async (context) => {
  const { delivery, listeners, writes, replace, capture } = timeline(context);
  const report = delivery.beginRewindReport("agent", "both");
  report.deliver({ tone: "success", message: "late" });
  replace();
  capture();
  context.mock.timers.tick(delivery.REWIND_REPLACEMENT_TIMEOUT_MS);
  await flush();
  for (let check = 0; check < delivery.REWIND_REPLACEMENT_VERIFY_ATTEMPTS; check += 1) {
    context.mock.timers.tick(delivery.REWIND_REPLACEMENT_VERIFY_DELAY_MS);
    await flush();
  }
  context.mock.timers.tick(delivery.REWIND_REPLACEMENT_TIMEOUT_MS);
  await flush();
  assert.deepEqual(writes, ["late"]);
  assert.equal(listeners.size, 0);
});

test("push locale honors the same environment and explicit overrides as the timeline", () => {
  for (const env of [
    {}, { LANG: "C" }, { LANG: "zh_CN.UTF-8", DSH_PASEO_LANG: "en" },
    { LANG: "en_US.UTF-8", DSH_PASEO_LANG: "zh" }, { LC_ALL: "", LC_MESSAGES: "en" },
  ]) {
    assert.equal(resolveNotificationLocale(undefined, env), resolveLocale(env));
    assert.equal(resolveNotificationLocale("zh-CN", env), "zh-CN");
    assert.equal(resolveNotificationLocale("en", env), "en");
  }
});

test("durable goal transitions notify without a client, replay and duplicate revisions stay quiet", async (context) => {
  const { DshSession } = require("../server/session.ts");
  const { createNotificationDispatcher } = require("../server/notifications.ts");
  const notices = [];
  const goalNotifications = createNotificationDispatcher({
    async send(input) {
      notices.push(input);
      return { status: "suppressed" };
    },
  });
  const change = (seq, operation, phase, revision, id = "goal") => ({
    type: "goal/change", seq, time: Date.now(),
    data: {
      version: 1, kind: "goal/change", operation, roundsStarted: 0, createdAt: 1, updatedAt: seq,
      ...(operation === "clear" ? { cleared: { id, revision } } : {
        goal: {
          id, revision, objective: "Build", phase, maxGoalRounds: 8,
          ...(phase === "blocked" ? { blockedReason: { code: "needs-input", message: "Confirm" } } : {}),
        },
      }),
    },
  });
  const history = [change(1, "create", "active", 1), change(2, "complete", "complete", 2)];
  let handlers;
  const transport = {
    async attachSession(_sessionId, callbacks) { handlers = callbacks; },
    async closeSession() {},
    async history() { return { available: true, events: history }; },
  };
  const session = new DshSession({
    sessionId: "session", agentId: "live", goalNotifications,
    cwd: process.cwd(), env: {}, mode: "build", modes: [], models: [], thinkingOptions: [],
    route: { provider: "fixture", model: "fixture" }, emit() {}, log() {},
    acquireProcess: async () => ({ process: transport, reused: false }), releaseProcess() {},
  });
  await session.open();
  context.after(() => session.close());
  const send = (event) => handlers.onEvent({ sessionId: "session", event });
  await session.replayHistory();
  assert.equal(notices.length, 0);
  send(change(3, "create", "active", 1, "next"));
  send(change(4, "block", "blocked", 2, "next"));
  send(change(4, "block", "blocked", 2, "next"));
  send(change(5, "resume", "active", 3, "next"));
  send(change(6, "complete", "complete", 4, "next"));
  send(change(7, "clear", null, 5, "next"));
  send(change(5, "resume", "active", 3, "next"));
  send(change(6, "complete", "complete", 4, "next"));
  await flush();
  assert.deepEqual(notices.map((notice) => notice.key), ["dsh-goal-blocked:live:next:2", "dsh-goal-complete:live:next:4"]);
  assert.deepEqual(notices[0].open, { type: "agent", agentId: "live" });
});
