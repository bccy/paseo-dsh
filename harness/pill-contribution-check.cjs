/**
 * Drive the real goal/team/jobs contribution functions through a recording host.
 * React hooks are a minimal mount/unmount driver; native drawing primitives are
 * stubs. No presentation/seen/observer logic is replaced. This checks composer
 * registration, snapshot/upsert delivery and confirmed popover close behaviour,
 * not pixel layout. No daemon, profile or model is touched.
 * Run: node harness/pill-contribution-check.cjs
 */
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const { resolvePluginBuild } = require("./plugin-build.cjs");
const build = resolvePluginBuild(process.argv[2], ".dbg-pill-contribution");
let effects;
const react = {
  useState: value => [typeof value === "function" ? value() : value, next => react.onState?.(next)],
  useRef: value => ({ current: value }),
  useEffect: callback => effects.push(callback),
  useLayoutEffect: callback => effects.push(callback),
  useMemo: callback => callback(),
  useCallback: callback => callback,
  Fragment: "Fragment",
};
const originalLoad = Module._load;
Module._load = function (id, parent, main) {
  if (id === "react") return react;
  if (id === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "Fragment" };
  if (id === "react-native") return { Platform: { OS: "web" }, View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", Animated: { View: "AnimatedView", Value: class {} } };
  if (id === "@getpaseo/plugin") return { defineRpc: value => value, defineSubscription: value => value };
  if (id === "@getpaseo/plugin/client") return { useAgent: () => undefined };
  if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", TextInput: "TextInput" };
  return originalLoad.call(this, id, parent, main);
};
const contributions = {
  goal: require(path.join(build, "client/goal-pill.js")).contributeGoalPill,
  team: require(path.join(build, "client/team-pill.js")).contributeTeamPill,
  jobs: require(path.join(build, "client/jobs-pill.js")).contributeJobsPill,
};
Module._load = originalLoad;
const { teamAllDoneKey } = require(path.join(build, "client/team-polling.js"));
const { createWorkspaceStatusStore } = require(path.join(build, "client/workspace-status.js"));
const provider = require(path.join(build, "shared/provider.js")).PROVIDER_ID;
let checks = 0;
const check = (label, actual, expected) => { checks++; assert.deepEqual(actual, expected, label); };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
function makeHost(kind, observer, bootstrapErrors = []) {
  const registrations = [], streams = [], writes = [], errors = [], directoryRequests = [];
  const directories = new Set();
  let directoryOptions, nextPageAgents = [], failUpdate = false, failWrite = false;
  // Match the host's opt-in background visibility on both subscription and pages.
  const entries = (agents, options) => agents
    .filter(agent => !agent.background || options?.filter?.includeBackground === true)
    .map(agent => ({ agent }));
  const client = {
    addComposerPill(input) {
      const registration = { input, current: { ...input.button }, updates: [], removed: false,
        update(patch) { if (failUpdate) throw new Error("temporary registration failure"); this.updates.push(patch); Object.assign(this.current, patch); },
        remove() { this.removed = true; } };
      registrations.push(registration); return registration;
    },
    subscribe(contract, input, onAnswer, options) { streams.push({ contract, input, onAnswer, options }); return { ready: Promise.resolve() }; },
    paseo: { agents: {
      list: async options => {
        directoryRequests.push(options);
        if (options.subscribe) {
          if (bootstrapErrors.length) throw bootstrapErrors.shift();
          directoryOptions = options;
          return { subscription: { subscribe: value => { directories.add(value); return () => directories.delete(value); } } };
        }
        return { entries: entries(nextPageAgents, options), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: id => ({ setMetadata: async patch => { if (failWrite) throw new Error("metadata write failed"); writes.push({ id, patch }); } }),
    } },
  };
  const cleanup = contributions[kind](client, observer);
  const agent = { id: "agent-a", workspaceId: "workspace-a", provider, status: "idle", background: true };
  return {
    registrations, streams, writes, errors, directoryRequests, cleanup, agent, client,
    remove() { for (const directory of directories) directory.update({ type: "agent_update", payload: { kind: "remove", agentId: agent.id } }); },
    setFailUpdate(value) { failUpdate = value; },
    setFailWrite(value) { failWrite = value; },
    snapshot(metadata = {}, pageAgents = []) {
      nextPageAgents = pageAgents;
      for (const directory of directories) directory.snapshot({ entries: entries([{ ...agent, metadata }], directoryOptions),
        pageInfo: { hasMore: pageAgents.length > 0, nextCursor: pageAgents.length > 0 ? "next-page" : null } });
    },
    upsert(metadata = {}) {
      for (const entry of entries([{ ...agent, metadata }], directoryOptions)) {
        for (const directory of directories) directory.update({ type: "agent_update", payload: { kind: "upsert", agent: entry.agent } });
      }
    },
    push(answer) { streams.at(-1).onAnswer(answer); },
    end(error = new Error("subscription ended")) { streams.at(-1).options.onClosed({ error }); },
    get current() { return registrations.at(-1).current; },
    closePanel() {
      effects = [];
      const content = this.current.behavior.Content;
      content({ theme: { colors: {} }, layout: { compact: false, platform: "web" }, close() {} });
      const cleanups = effects.map(effect => effect()).filter(value => typeof value === "function");
      const originalTimeout = global.setTimeout, originalClear = global.clearTimeout;
      const timers = new Map(); let next = 0;
      global.setTimeout = (callback, delay) => { assert.equal(delay, 250); const id = ++next; timers.set(id, callback); return id; };
      global.clearTimeout = id => timers.delete(id);
      try { for (const cleanup of cleanups) cleanup(); for (const callback of timers.values()) callback(); }
      finally { global.setTimeout = originalTimeout; global.clearTimeout = originalClear; }
    },
  };
}
const goal = id => ({ id, revision: 1, phase: "complete", objective: id, activation: "disarmed", roundsStarted: 1, maxGoalRounds: 5 });
const team = id => ({ enabled: true, members: [], tasks: [{ id, revision: 1, subject: id, description: "", status: "completed", blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [] }] });
const value = (kind, id) => kind === "goal" ? goal(id) : team(id);
const key = (kind, item) => kind === "goal" ? `${item.id}:${item.revision}` : teamAllDoneKey(item);
const answer = (kind, item) => ({ available: true, [kind]: item });
async function main() {
  {
    const host = makeHost("jobs"); await flush(); host.snapshot();
    host.push(answer("jobs", [{ id: "stop", status: "running", canStop: true, label: "test", startedAt: 1 }]));
    const requests = [], timers = new Map(), updates = [];
    host.client.rpc = () => new Promise((resolve, reject) => requests.push({ resolve, reject }));
    const originalTimeout = global.setTimeout, originalClear = global.clearTimeout, originalNow = Date.now;
    let now = 0;
    global.setTimeout = (callback, delay) => { assert.equal(delay, 5000); timers.set(callback, now + delay); return callback; };
    global.clearTimeout = callback => timers.delete(callback);
    Date.now = () => now;
    react.onState = state => { if (state?.stop) updates.push(state.stop); };
    const findButton = node => {
      if (Array.isArray(node)) return node.map(findButton).find(Boolean);
      if (!node?.props) return undefined;
      return node.props.stop?.onPress ?? findButton(node.props.children);
    };
    try {
      effects = [];
      const press = findButton(host.current.behavior.Content({ theme: { colors: {} }, layout: { compact: false, platform: "web" } }));
      const cleanup = effects.map(effect => effect()).filter(Boolean);
      press(); now += 5000; timers.keys().next().value();
      check("stop window restores the button", updates.at(-1).note.kind, "timeout");
      press(); requests[0].reject(new Error("stale refusal")); await flush();
      check("late rejection cannot cancel a second attempt", [updates.at(-1).pending, timers.size], [true, 1]);
      now += 5001; requests[1].resolve({ ok: true }); await flush();
      check("deadline also wins when timer dispatch is delayed", [updates.at(-1).note.kind, timers.size], ["timeout", 0]);
      press(); now += 5000; timers.keys().next().value(); press();
      requests[2].resolve({ ok: false, error: { message: "old refusal" } }); await flush();
      check("old refusal cannot replace a newer request", [updates.at(-1).pending, timers.size], [true, 1]);
      requests[3].resolve({ ok: true }); await flush();
      check("a timely success retains its timer until the push", [updates.at(-1).pending, timers.size], [true, 1]);
      for (const unmount of cleanup) unmount();
      check("unmount releases the current timer", timers.size, 0);
    } finally {
      delete react.onState;
      global.setTimeout = originalTimeout; global.clearTimeout = originalClear; Date.now = originalNow;
      host.cleanup();
    }
  }
  for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
    const store = createWorkspaceStatusStore();
    const host = makeHost("jobs", store.observer("jobs"));
    const release = [host.cleanup, contributions.goal(host.client, store.observer("goal")), contributions.team(host.client, store.observer("team"))];
    await flush();
    host.snapshot({}, [{ ...host.agent, id: "second" }]);
    await flush();
    const counts = () => [true, false].map(subscribed => host.directoryRequests.filter(request => !!request.subscribe === subscribed).length);
    console.log(JSON.stringify({ directoryRequests: counts() }));
    check("one subscription, one page read", counts(), [1, 1]);
    check("all three consumers see both pages", host.streams.length, 6);
    for (const stream of host.streams) {
      const kind = stream.contract.name.split(".")[0];
      const data = kind === "goal" ? { ...goal("live"), phase: "active", activation: "armed" }
        : kind === "team" ? { enabled: true, members: [{ role: "member", running: true }], tasks: [] }
        : [{ id: "live", status: "running", createdAt: 1 }];
      stream.onAnswer(answer(kind, data));
    }
    check("every badge sees both pages", Object.values(store.getSnapshot(host.agent.workspaceId)).map(value => value?.counts.info), [2, 2, 2]);
    host.snapshot({}, [{ ...host.agent, id: "second" }]);
    await flush();
    check("reconnect reads the cursor afresh once", counts(), [1, 2]);
    check("reconnect reuses existing streams", host.streams.length, 6);
    for (const [index, consumer] of order.entries()) {
      release[consumer]();
      check("only the final release aborts the directory", host.directoryRequests[0].signal.aborted, index === 2);
      check("only released pill streams stop", host.streams.filter(stream => !stream.options.signal.aborted).length, 4 - index * 2);
    }
    store.dispose();
  }
  {
    const originalTimeout = global.setTimeout, originalClear = global.clearTimeout;
    const timers = new Map();
    global.setTimeout = (callback, delay) => { timers.set(callback, delay); return callback; };
    global.clearTimeout = callback => timers.delete(callback);
    try {
      const store = createWorkspaceStatusStore();
      const host = makeHost("goal", store.observer("goal"), [new Error("temporary"), new Error("temporary")]);
      const disposeTeam = contributions.team(host.client, store.observer("team"));
      const disposeJobs = contributions.jobs(host.client, store.observer("jobs"));
      await flush();
      let previous = 0;
      for (const attempt of [1, 2]) {
        check("one bootstrap retry for all consumers", timers.size, 1);
        check("no parallel bootstrap requests", host.directoryRequests.length, attempt);
        const [[retry, delay]] = timers;
        assert.ok(delay > previous && delay <= 30000);
        previous = delay;
        timers.delete(retry); retry(); await flush();
      }
      host.snapshot();
      check("all three recover", host.streams.length, 3);
      for (const stream of host.streams) {
        const kind = stream.contract.name.split(".")[0];
        const data = kind === "goal" ? { ...goal("recovered"), phase: "active", activation: "armed" }
          : kind === "team" ? { enabled: true, members: [{ role: "member", running: true }], tasks: [] }
          : [{ id: "recovered", status: "running", startedAt: 1 }];
        stream.onAnswer(answer(kind, data));
      }
      check("all three badges recover with the real streams", Object.values(store.getSnapshot(host.agent.workspaceId)).map(value => value?.counts.info), [1, 1, 1]);
      check("no poll after success", timers.size, 0);
      host.cleanup(); disposeTeam(); disposeJobs(); store.dispose();
      for (const error of [Object.assign(new Error("refused"), { code: "access_denied" }), new Error("Update the host to use background workspaces.")]) {
        const denied = makeHost("team", undefined, [error]); await flush();
        check("a permanent refusal is not retried", timers.size, 0);
        denied.cleanup();
      }
      const offline = makeHost("jobs", undefined, [new Error("offline")]); await flush();
      check("temporary failure schedules a retry", timers.size, 1);
      offline.cleanup();
      check("final disposal cancels bootstrap", timers.size, 0);
    } finally { global.setTimeout = originalTimeout; global.clearTimeout = originalClear; }
  }
  {
    const host = makeHost("jobs"); await flush(); host.snapshot();
    const push = status => host.push(answer("jobs", [{ id: "reused", status, description: "test", createdAt: 1 }]));
    push("completed"); host.end(); host.snapshot(); push("running");
    check("reconnect preserves settlement", host.current.visible, false);
    host.remove(); host.upsert(); push("running");
    check("final removal forgets the old settlement", host.current.visible, true);
    host.cleanup();
  }
  for (const kind of ["goal", "team", "jobs"]) {
    const store = createWorkspaceStatusStore();
    const h = makeHost(kind, store.observer(kind));
    await flush();
    h.snapshot({}, [{ ...h.agent, id: "agent-page" }]);
    await flush();
    check(`${kind}: background agents on the first and later pages get streams`, h.streams.map(stream => stream.input.agentId), ["agent-a", "agent-page"]);
    check(`${kind}: pagination keeps the supplied cursor`, h.directoryRequests[1].page.cursor, "next-page");
    const payload = kind === "goal" ? { ...goal("active"), phase: "active", activation: "armed" }
      : kind === "team" ? { enabled: true, members: [{ id: "worker", role: "member", running: true }], tasks: [] }
      : [{ id: "job", status: "running", description: "live", createdAt: 1 }];
    for (const stream of h.streams) stream.onAnswer({ available: true, [kind]: payload });
    check(`${kind}: discovered background work reaches the real badge store`, store.getSnapshot(h.agent.workspaceId)[kind]?.counts.info, 2);
    check(`${kind}: background work has info tone`, store.getSnapshot(h.agent.workspaceId)[kind]?.tone, "info");
    check(`${kind}: badges reuse exactly the two existing pill streams`, h.streams.length, 2);
    h.cleanup();
    check(`${kind}: cleanup removes the background badge`, store.getSnapshot(h.agent.workspaceId)[kind], null);
    store.dispose();
  }
  for (const kind of ["goal", "team"]) {
    const h = makeHost(kind); await flush(); h.snapshot();
    const old = value(kind, "old"), next = value(kind, "new");
    h.push(answer(kind, old)); check(`${kind}: completed state is visible`, h.current.visible, true);
    h.closePanel(); await flush(); check(`${kind}: confirmed local close hides`, h.current.visible, false);
    check(`${kind}: one metadata write`, h.writes.length, 1);
    const beforeEcho = h.registrations[0].updates.length;
    h.upsert(h.writes[0].patch);
    check(`${kind}: own echo does not repaint`, h.registrations[0].updates.length, beforeEcho);
    h.push(answer(kind, next)); check(`${kind}: new state appears`, h.current.visible, true);
    h.upsert({ [`dsh.${kind}Seen`]: key(kind, next) });
    check(`${kind}: remote new close supersedes old local close`, h.current.visible, false);
    const later = value(kind, "later"); h.push(answer(kind, later));
    check(`${kind}: later completion appears`, h.current.visible, true);
    h.snapshot({ [`dsh.${kind}Seen`]: key(kind, later) });
    check(`${kind}: reconnect metadata hides current completion`, h.current.visible, false);
    check(`${kind}: snapshot keeps one registration`, h.registrations.length, 1);
    check(`${kind}: snapshot keeps one subscription`, h.streams.length, 1);
    h.cleanup(); check(`${kind}: cleanup releases stream`, h.streams[0].options.signal.aborted, true);
  }
  for (const kind of ["goal", "team", "jobs"]) {
    const h = makeHost(kind); await flush(); h.snapshot();
    const pushed = kind === "jobs"
      ? { available: true, jobs: [{ id: "job-live", status: "running", description: "live", createdAt: 1 }] }
      : answer(kind, value(kind, "completed"));
    h.setFailUpdate(true);
    h.push(pushed);
    check(`${kind}: failed registration update leaves host hidden`, h.current.visible, false);
    h.setFailUpdate(false);
    h.push(pushed);
    check(`${kind}: identical answer retries failed publication`, h.current.visible, true);
    check(`${kind}: successful update is delivered once`, h.registrations[0].updates.length, 1);
    h.push(pushed);
    check(`${kind}: duplicate after success stays deduplicated`, h.registrations[0].updates.length, 1);
    h.cleanup();
  }
  for (const kind of ["goal", "team"]) {
    const h = makeHost(kind); await flush(); h.snapshot();
    const local = value(kind, "local-with-lost-echo"), remote = value(kind, "remote-after-reconnect");
    h.push(answer(kind, local)); h.closePanel(); await flush();
    check(`${kind}: a confirmed close is hidden before its echo`, h.current.visible, false);
    // The write succeeded, but its own update was lost during disconnect. An
    // old snapshot must not undo the local close while the echo is absent.
    check(`${kind}: the lost-echo premise includes a successful write`, h.writes.length, 1);
    h.snapshot({});
    check(`${kind}: an old snapshot cannot undo the local close`, h.current.visible, false);
    h.push(answer(kind, remote));
    check(`${kind}: the new remote completion starts unread`, h.current.visible, true);
    h.snapshot({ [`dsh.${kind}Seen`]: key(kind, remote) });
    check(`${kind}: a remote close is visible despite the missing local echo`, h.current.visible, false);
    h.push(answer(kind, local));
    check(`${kind}: the earlier local completion is still remembered`, h.current.visible, false);
    h.push(answer(kind, value(kind, "unseen-third")));
    check(`${kind}: a third completion matches neither candidate and stays visible`, h.current.visible, true);
    check(`${kind}: observing remote metadata never writes it back`, h.writes.length, 1);
    h.cleanup();
  }
  for (const kind of ["goal", "team"]) {
    const h = makeHost(kind); await flush(); h.snapshot(); h.setFailWrite(true);
    h.push(answer(kind, value(kind, "failed-write"))); h.closePanel(); await flush();
    check(`${kind}: a refused write still hides the confirmed local close`, h.current.visible, false);
    check(`${kind}: the failed-write premise has no stored update`, h.writes.length, 0);
    h.snapshot({});
    check(`${kind}: an old snapshot does not undo a failed local write`, h.current.visible, false);
    h.cleanup();
  }
  for (const kind of ["goal", "team", "jobs"]) {
    const observed = { agents: [], states: [], removed: [] };
    const h = makeHost(kind, {
      agent: agent => observed.agents.push(agent),
      state: (id, state) => observed.states.push({ id, ...state }),
      remove: id => observed.removed.push(id),
    });
    await flush(); h.snapshot();
    check(`${kind}: observer sees background without hiding it`, observed.agents[0].background, true);
    const item = kind === "jobs" ? [{ id: "job-observed", status: "running", description: "live", createdAt: 1 }] : value(kind, "observed");
    h.push({ available: true, [kind]: item });
    check(`${kind}: observer sees successful payload`, observed.states.at(-1).data, item);
    check(`${kind}: observer sees actual visibility after presentation`, observed.states.at(-1).visible, true);
    h.push({ available: false, error: { code: "rpc_failed", message: "temporarily unavailable" } });
    check(`${kind}: observer sees unavailable despite retained UI`, observed.states.at(-1).available, false);
    check(`${kind}: observer preserves known payload on failure`, observed.states.at(-1).data, item);
    check(`${kind}: transient read leaves UI visible`, h.current.visible, true);
    if (kind !== "jobs") {
      h.upsert({ [`dsh.${kind}Seen`]: key(kind, item) });
      check(`${kind}: metadata-only close reaches observer`, observed.states.at(-1).visible, false);
      check(`${kind}: metadata-only close retains failure fact`, observed.states.at(-1).available, false);
      const next = value(kind, "observed-new"); h.push(answer(kind, next));
      h.closePanel(); await flush();
      check(`${kind}: confirmed panel close reaches observer`, observed.states.at(-1).visible, false);
      check(`${kind}: recovered answer restores availability`, observed.states.at(-1).available, true);
    }
    check(`${kind}: observer adds no subscription`, h.streams.length, 1);
    h.cleanup();
    check(`${kind}: cleanup removes observer state`, observed.removed, ["agent-a"]);
  }
  {
    const h = makeHost("goal", {
      agent() { throw new Error("observer agent failure"); },
      state() { throw new Error("observer state failure"); },
      remove() { throw new Error("observer removal failure"); },
    });
    await flush(); h.snapshot(); h.push(answer("goal", goal("observer-throws")));
    check("an observer failure cannot stop the pill", h.current.visible, true);
    h.cleanup();
    check("an observer failure cannot stop cleanup", h.streams[0].options.signal.aborted, true);
  }
  for (const kind of ["goal", "team", "jobs"]) {
    const current = new Map(), events = [];
    const h = makeHost(kind, {
      agent(agent) { current.set(agent.id, {}); events.push("agent"); },
      state(id, state) { check(`${kind}: a state always belongs to a registered observer agent`, current.has(id), true); current.set(id, state); events.push("state"); },
      remove(id) { current.delete(id); events.push("remove"); },
    });
    await flush(); h.snapshot();
    const pushed = kind === "jobs"
      ? { available: true, jobs: [{ id: "reconnect-job", status: "running", description: "live", createdAt: 1 }] }
      : answer(kind, value(kind, "reconnect"));
    h.push(pushed);
    h.end();
    check(`${kind}: subscription end removes observer ownership`, current.size, 0);
    check(`${kind}: subscription end keeps the existing composer UI`, h.current.visible, true);
    const at = events.length;
    h.snapshot();
    check(`${kind}: reopen registers the observer before any state`, events[at], "agent");
    h.push(pushed);
    check(`${kind}: same-value recovery publishes current observer state`, current.get(h.agent.id)?.available, true);
    check(`${kind}: same-value recovery carries current visibility`, current.get(h.agent.id)?.visible, true);
    check(`${kind}: exactly one replacement subscription`, h.streams.length, 2);
    h.cleanup();
  }
  console.log(`${checks} contribution checks passed`);
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
