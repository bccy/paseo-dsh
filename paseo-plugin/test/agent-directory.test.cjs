"use strict";
require("./register-typescript.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { observeAgentDirectory } = require("../client/agent-directory.ts");
const flush = () => new Promise(resolve => setImmediate(resolve));

const snapshot = (ids, nextCursor = null) => ({
  entries: ids.map(id => ({ agent: { id, status: "idle" } })),
  pageInfo: { hasMore: nextCursor !== null, nextCursor },
});

async function directoryFixture(context, listPage) {
  const timers = new Map(), requests = [], diagnostics = [];
  let observer, subscriptions = 0;
  context.mock.method(global, "setTimeout", (callback, delay) => { timers.set(callback, delay); return callback; });
  context.mock.method(global, "clearTimeout", callback => timers.delete(callback));
  const paseo = { agents: { async list(options) {
    if (options.subscribe) {
      subscriptions++;
      return { subscription: { subscribe(next) { observer = next; return () => {}; }, async release() {} } };
    }
    requests.push(options);
    return listPage(options.page.cursor, requests.length);
  } } };
  function mount() {
    const agents = new Map();
    const upsert = agent => agents.set(agent.id, agent.status);
    const release = observeAgentDirectory(paseo, {
      snapshotAgent(agent, changed) { if (!changed) upsert(agent); },
      upsert,
      drop(id) { agents.delete(id); },
      dispose() { agents.clear(); },
    }, (message, error) => diagnostics.push({ message, error }), 500);
    context.after(release);
    return { agents, release };
  }
  const first = mount();
  await flush();
  return {
    first, mount, observer, timers, requests, diagnostics,
    async retry(delay) {
      assert.equal(subscriptions, 1);
      assert.deepEqual([...timers.values()], [delay]);
      const [callback] = timers.keys();
      timers.delete(callback);
      callback();
      await flush();
    },
  };
}

test("retry only the missing page, retaining prior results and all intervening live changes", async context => {
  const directory = await directoryFixture(context, (cursor, attempt) => {
    if (attempt <= 2 || attempt === 4) throw new Error("offline");
    return cursor === "second" ? snapshot(["changed", "removed", "middle"], "third") : snapshot(["last"]);
  });
  const { observer, first, requests } = directory;
  observer.snapshot(snapshot(["old", "removed", "changed"]));
  observer.snapshot(snapshot(["first"], "second"));
  observer.update({ type: "agent_update", payload: { kind: "remove", agentId: "removed" } });
  await flush();
  assert.deepEqual([...first.agents.keys()], ["old", "changed", "first"]);
  const later = directory.mount();
  assert.deepEqual(later.agents, first.agents);
  observer.update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "changed", status: "running" } } });
  await directory.retry(500);
  first.release();
  observer.update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "new", status: "running" } } });
  await directory.retry(1000);
  assert.equal(later.agents.get("old"), "idle");
  assert.equal(later.agents.get("middle"), "idle");
  await directory.retry(500);
  assert.deepEqual(requests.map(request => request.page.cursor), ["second", "second", "second", "third", "third"]);
  assert.ok(requests.every(request => request.filter.includeBackground));
  assert.deepEqual(Object.fromEntries(later.agents), {
    first: "idle", middle: "idle", last: "idle", changed: "running", new: "running",
  });
  assert.equal(directory.timers.size, 0);
  assert.equal(first.agents.size, 0);
});

test("repeated page failures cap the delay and do not exhaust the pagination limit", async context => {
  const directory = await directoryFixture(context, (_cursor, attempt) => {
    if (attempt <= 51) throw new Error("offline");
    return snapshot(["recovered"]);
  });
  directory.observer.snapshot(snapshot(["first"], "second"));
  await flush();
  for (let attempt = 0; attempt < 51; attempt++) {
    await directory.retry(Math.min(500 * 2 ** attempt, 30_000));
  }
  assert.deepEqual([...directory.first.agents.keys()], ["first", "recovered"]);
  assert.equal(directory.timers.size, 0);
});

for (const action of ["new snapshot", "last release"]) {
  for (const phase of ["scheduled", "in-flight"]) {
    test(`${action} cancels the ${phase} retry even if a page ignores abort`, async context => {
      const late = Promise.withResolvers();
      const directory = await directoryFixture(context, (_cursor, attempt) => {
        if (attempt === 1) throw new Error("offline");
        return late.promise;
      });
      const { observer, first, requests, timers } = directory;
      observer.snapshot(snapshot(["old"], "missing"));
      await flush();
      assert.equal(timers.size, 1);
      if (phase === "in-flight") await directory.retry(500);
      if (action === "new snapshot") observer.snapshot(snapshot(["fresh"]));
      else first.release();
      assert.equal(timers.size, 0);
      if (phase === "in-flight") assert.equal(requests.at(-1).signal.aborted, true);
      late.resolve(snapshot(["stale"], "extra"));
      await flush();
      assert.equal(requests.length, phase === "in-flight" ? 2 : 1);
      assert.deepEqual([...first.agents.keys()], action === "new snapshot" ? ["fresh"] : []);
    });
  }
}

test("a page permission refusal is reported once without retry, and the next snapshot still works", async context => {
  const denied = Object.assign(new Error("denied"), { code: "access_denied" });
  const directory = await directoryFixture(context, () => { throw denied; });
  directory.observer.snapshot(snapshot(["old"]));
  directory.observer.snapshot(snapshot(["first"], "next"));
  await flush();
  assert.equal(directory.diagnostics.length, 1);
  assert.equal(directory.diagnostics[0].error, denied);
  assert.equal(directory.timers.size, 0);
  assert.deepEqual([...directory.first.agents.keys()], ["old", "first"]);
  directory.observer.snapshot(snapshot(["fresh"]));
  assert.deepEqual([...directory.first.agents.keys()], ["fresh"]);
});

test("SDK retries bootstrap once for all consumers, then owns restoration until last release", async context => {
  const location = path.join(path.dirname(require.resolve("@getpaseo/client")), "connection/owned.js");
  const { OwnedSubscriptions } = await import(pathToFileURL(location).href);
  const timers = new Set(), diagnostics = [], releases = [];
  context.mock.method(global, "setTimeout", callback => { timers.add(callback); return callback; });
  context.mock.method(global, "clearTimeout", callback => timers.delete(callback));
  const sdk = new OwnedSubscriptions({ failed() {}, async release(id) { releases.push(id); } });
  sdk.restore();
  let lists = 0, requests = 0, pages = 0;
  const page = id => ({ entries: [{ agent: { id } }], pageInfo: { hasMore: false, nextCursor: null } });
  const paseo = { agents: { async list(options) {
    assert.equal(options.filter.includeBackground, true);
    if (!options.subscribe) { pages++; return page("second"); }
    lists++;
    const subscription = sdk.observe(async deliver => {
      if (++requests === 1) throw new Error("offline");
      deliver({ ...page("first"), subscriptionId: String(requests), pageInfo: { hasMore: true, nextCursor: "page" } });
    }, options.signal);
    return { ...await subscription.ready, subscription };
  } } };
  function mount() {
    const ids = new Set();
    const release = observeAgentDirectory(paseo, {
      snapshotAgent(agent) { ids.add(agent.id); },
      upsert(agent) { ids.add(agent.id); },
      drop(id) { ids.delete(id); },
      dispose() { ids.clear(); },
    }, message => diagnostics.push(message));
    return { ids, release };
  }
  const first = mount(), second = mount();
  await flush();
  sdk.disconnected(); sdk.restore(); await flush();
  assert.deepEqual([lists, requests, timers.size, diagnostics.length], [1, 1, 1, 1]);
  const [retry] = timers;
  timers.clear(); retry(); await flush();
  assert.deepEqual([lists, requests, pages, timers.size], [2, 2, 1, 0]);
  sdk.receive({ type: "agent_update", payload: { subscriptionId: "2", kind: "remove", agentId: "first" } });
  const later = mount();
  for (const consumer of [first, second, later]) assert.deepEqual([...consumer.ids], ["second"]);
  second.release(); first.release(); first.release();
  sdk.disconnected(); sdk.restore(); await flush();
  assert.deepEqual([lists, requests, pages, timers.size], [2, 3, 2, 0]);
  assert.equal(first.ids.size, 0);
  assert.deepEqual([...later.ids].sort(), ["first", "second"]);
  later.release(); await flush();
  sdk.disconnected(); sdk.restore(); await flush();
  assert.deepEqual(releases, ["3"]);
  assert.equal(requests, 3);
  await sdk.close();
});
