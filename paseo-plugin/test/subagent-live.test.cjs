"use strict";
require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const Module = require("node:module");

function fixture(context, firstError) {
  const streams = [], timers = new Map(), diagnostics = [];
  let hooks, index;
  const react = {
    useSyncExternalStore: (_subscribe, read) => read(),
    useEffect(effect, deps) {
      const slot = index++;
      const previous = hooks[slot];
      if (previous && deps.every((value, position) => value === previous.deps[position])) return;
      previous?.cleanup?.();
      hooks[slot] = { deps, cleanup: effect() };
    },
  };
  const original = Module._load;
  const filename = require.resolve("../client/subagent-live.ts");
  delete require.cache[filename];
  Module._load = function (name, ...args) { return name === "react" ? react : original.call(this, name, ...args); };
  let live;
  try { live = require(filename); } finally { Module._load = original; }
  context.mock.method(global, "setTimeout", (callback, delay) => { timers.set(callback, delay); return callback; });
  context.mock.method(global, "clearTimeout", callback => timers.delete(callback));
  context.mock.method(console, "error", (...args) => diagnostics.push(args));
  const unbind = live.bindSubagentLiveClient({
    subscribe(_contract, { agentId }, push, options) {
      streams.push({ agentId, push, ...options });
      return { ready: streams.length === 1 && firstError ? Promise.reject(firstError) : Promise.resolve() };
    },
  });
  context.after(() => { unbind(); delete require.cache[filename]; });
  return {
    streams, timers, diagnostics, unbind,
    mount(id, callId = "call") {
      const state = [];
      const render = () => {
        hooks = state;
        index = 0;
        return live.useLiveSubagentCard(String(id), callId, { kind: "subagent", status: "running" });
      };
      render();
      return { render, unmount() { for (const hook of state.splice(0)) hook.cleanup?.(); } };
    },
    retry() {
      assert.equal(timers.size, 1);
      const [[callback, delay]] = timers;
      assert.ok(delay > 0 && delay <= 30000);
      timers.delete(callback);
      callback();
      return delay;
    },
  };
}

const completed = { cards: { call: { kind: "subagent", status: "completed", report: "done" } } };

function reports(count) {
  return { cards: Object.fromEntries(Array.from({ length: count }, (_, index) => [
    `call-${index}`, { ...completed.cards.call, report: `report-${index}` },
  ])) };
}

for (const count of [127, 128, 129]) {
  test(`one agent keeps ${count} mounted call reports and trims on release`, context => {
    const store = fixture(context);
    const cards = Array.from({ length: count }, (_, index) => store.mount(1, `call-${index}`));
    const [stream] = store.streams;
    stream.push(reports(count));
    cards.forEach((card, index) => assert.equal(card.render().report, `report-${index}`));
    assert.equal(stream.signal.aborted, true);
    assert.equal(store.streams.length, 1);
    cards.at(-1).unmount();
    const remount = store.mount(1, `call-${count - 1}`);
    assert.equal(remount.render().status, count > 128 ? "running" : "completed");
    assert.equal(store.streams.length, count > 128 ? 2 : 1);
    assert.equal(cards[0].render().report, "report-0");
    remount.unmount();
    for (const card of cards) card.unmount();
  });
}

test("a settled call stays pinned until its last view unmounts while another call streams", context => {
  const store = fixture(context);
  const first = store.mount(1, "call-0"), other = store.mount(1, "other");
  const [stream] = store.streams;
  stream.push(reports(128));
  assert.equal(first.render().report, "report-0");
  const duplicate = store.mount(1, "call-0");
  first.unmount();
  stream.push({ cards: { extra: completed.cards.call } });
  assert.equal(duplicate.render().report, "report-0");
  const evicted = store.mount(1, "call-1");
  assert.equal(evicted.render().status, "running");
  evicted.unmount();
  duplicate.unmount();
  stream.push({ cards: { another: completed.cards.call } });
  const released = store.mount(1, "call-0");
  assert.equal(released.render().status, "running");
  assert.equal(store.streams.length, 1);
  released.unmount();
  other.unmount();
  assert.equal(stream.signal.aborted, true);
});

test("a mounted card recovers from ready rejection and genuine close without duplicate subscriptions", async context => {
  const store = fixture(context, new Error("bootstrap"));
  const card = store.mount(1);
  await Promise.resolve();
  assert.equal(card.render().liveUnavailable, true);
  assert.equal(store.streams[0].signal.aborted, true);
  store.streams[0].onClosed({});
  const first = store.retry();
  store.streams[1].onClosed({ error: new Error("offline") });
  assert.equal(store.diagnostics.length, 1);
  assert.ok(store.retry() > first);
  store.streams[2].push({ cards: { call: { kind: "subagent", status: "running" } } });
  assert.equal(card.render().liveUnavailable, undefined);
  store.streams[2].onClosed({});
  assert.equal(card.render().liveUnavailable, true);
  assert.equal(store.diagnostics.length, 2);
  assert.equal(store.retry(), first);
  store.streams[3].push(completed);
  assert.equal(card.render().report, "done");
  assert.equal(store.streams[3].signal.aborted, true);
  card.unmount();
  assert.equal(store.timers.size, 0);
});

test("permission refusal remains visible without a retry loop", async context => {
  const store = fixture(context, Object.assign(new Error("denied"), { code: "access_denied" }));
  const first = store.mount(1);
  await Promise.resolve();
  const second = store.mount(1);
  assert.equal(second.render().liveUnavailable, true);
  assert.equal(store.timers.size, 0);
  assert.equal(store.streams.length, 1);
  first.unmount(); second.unmount();
});

test("last unmount and plugin cleanup cancel outstanding retries", context => {
  const store = fixture(context);
  const first = store.mount(1), second = store.mount(1);
  store.streams[0].onClosed({});
  first.unmount();
  assert.equal(store.timers.size, 1);
  second.unmount();
  assert.equal(store.timers.size, 0);
  store.mount(2);
  store.streams[1].onClosed({});
  store.unbind();
  assert.equal(store.timers.size, 0);
});

for (const count of [31, 32, 33]) {
  test(`${count} mounted agents keep every report, then shrink to 32 after release`, context => {
    const store = fixture(context);
    const cards = Array.from({ length: count }, (_, id) => store.mount(id));
    for (const stream of store.streams) stream.push(completed);
    for (const card of cards.toReversed()) assert.equal(card.render().status, "completed");
    for (const card of cards) assert.equal(card.render().report, "done");
    assert.equal(store.streams.length, count);
    assert.ok(store.streams.every(stream => stream.signal.aborted));
    for (const card of cards) card.unmount();
    const newest = store.mount(count - 1);
    assert.equal(newest.render().report, "done");
    const oldest = store.mount(0);
    assert.equal(oldest.render().status, count > 32 ? "running" : "completed");
    assert.equal(store.streams.length, count + (count > 32 ? 1 : 0));
    oldest.unmount(); newest.unmount();
  });
}
