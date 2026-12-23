require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { ContextReader } = require("../server/antigravity/context.ts");
const { FallbackController } = require("../server/antigravity/fallback.ts");
const { SubagentReader } = require("../server/antigravity/subagents.ts");
const { isHookSystemMessage, readTranscriptHead } = require("../server/antigravity/transcriptHead.ts");
const {
  PendingSwitches, cancelPendingSwitch, countActiveAgentsOnAccount, migrateAccountAgents, previewAccountRemoval,
  registerHooks, switchAgentAccount,
} = require("../server/antigravity/hooks.ts");
const {
  ACCOUNT_METADATA_KEY, AUTO_ACCOUNT_ID, PENDING_ACCOUNT_METADATA_KEY, RUNTIME_ACCOUNT_METADATA_KEY,
  accountIdFromMetadata, migrateAccountAgentsRpc, runtimeAccountFromMetadata, switchAgentAccountRpc,
} = require("../shared/antigravity/contracts.ts");

function runtime(context, observers = {}) {
  const agent = {
    id: "sample", provider: "antigravity", model: "fixture", status: "idle",
    metadata: { [ACCOUNT_METADATA_KEY]: "first" }, persistence: { conversationId: randomUUID() },
  };
  const writes = [];
  const reloads = [];
  const handle = {
    refresh: async () => ({ agent: structuredClone(agent) }),
    setMetadata: async (patch) => {
      writes.push(patch);
      Object.assign(agent.metadata, patch);
    },
    reload: async () => reloads.push(agent.metadata[ACCOUNT_METADATA_KEY]),
  };
  const paseo = { agents: { ref: () => handle, list: async () => ({ entries: [{ agent: structuredClone(agent) }] }) } };
  const service = {
    init: async () => {},
    savedFiles: async () => [],
    state: async () => ({ defaultAccountId: "first" }),
    fallbackSettings: () => ({ enabled: true }),
    store: { get: (id) => ({ id }) },
    knownStatus: () => "signed-in",
    labelOf: (id) => id,
    requireAccount: (id) => ({ id }),
    quotaFor: async () => ({ status: "signed-in" }),
    ensureAccountProfile: async () => {},
  };
  const fallback = {
    healthOf: async () => null, pickNext: async () => null, pickBest: async () => null,
    redirectForOpen: async () => null, enqueueAgentWork: () => {},
  };
  const hooks = [];
  const server = { addHook(name, handler) { hooks.push({ name, handler }); return () => {}; } };
  const pending = new PendingSwitches();
  const removers = registerHooks(server, service, pending, fallback, { registerOpenBefore: true, ...observers });
  context.after(() => removers.forEach((remove) => remove()));
  const run = async (name, event) => {
    let result;
    for (const hook of hooks.filter((entry) => entry.name === name)) result = await hook.handler(event, { paseo });
    return result;
  };
  const move = (options) => switchAgentAccount(paseo, service, pending, {
    agentId: agent.id, accountId: "second", manual: true, when: "now", ...options,
  });
  const automatic = (shouldAbort = () => false) => move({
    expectedCurrentAccountId: "first", expectedModel: "fixture", requireNotRunning: true, shouldAbort,
  });
  return { agent, handle, writes, reloads, paseo, service, fallback, pending, server, run, move, automatic };
}

test("P1-04 bulk migration requires an explicit acknowledgement for the selected destination", async context => {
  const Module = require("node:module");
  const original = Module._load;
  const sent = [];
  const slots = [];
  let cursor = 0;
  const element = (type, props) => ({ type, props });
  const mocks = {
    react: {
      useEffect: effect => effect(),
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots.push(initial);
        return [slots[index], next => { slots[index] = next; }];
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "react-native": { Pressable: "press", View: "view", Text: "text" },
    "@getpaseo/plugin/client/ui": { Modal: { Content: "body" }, useToast: () => ({ show() {} }) },
    "@getpaseo/plugin/client": { useRpc: () => async input => { sent.push(input); throw new Error("retry"); } },
    "./ui": { Button: "button" },
    "./theme": { space: {}, font: {}, radius: {} },
    "./labels": { displayLabel: value => value },
    "./messages": { errorMessage: error => error.message, useAntigravityTranslation: () => ({ t: key => key }) },
  };
  const loader = context.mock.method(Module, "_load", function (name, ...args) {
    return Object.hasOwn(mocks, name) ? mocks[name] : original.call(this, name, ...args);
  });
  const { AccountAgentsDialog } = require("../client/antigravity/dialogs.tsx");
  loader.mock.restore();
  const accounts = ["a11111111", "a22222222", "a33333333"].map(id => ({ id, label: id, usable: true, status: "signed-in" }));
  function render() {
    cursor = 0;
    const tree = AccountAgentsDialog({ colors: {}, account: accounts[0], accounts, agents: [{id: "running", running: true}] });
    const controls = {};
    function visit(node) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node?.props) {
        const { label, accessibilityRole, children } = node.props;
        if (label || accessibilityRole) controls[label ?? accessibilityRole] = node.props;
        visit(children);
      }
    }
    visit(tree);
    return controls;
  }
  const action = () => render()["dialog.migrateAction"];
  assert.equal(render()["dialog.migrateMode"].value, "after-turn");
  render()["dialog.migrateMode"].onValueChange("now");
  assert.equal(action().disabled, true);
  action().onPress();
  assert.equal(sent.length, 0);
  render().checkbox.onPress();
  assert.equal(action().disabled, false);
  render()["dialog.migrateTarget"].onValueChange(accounts[2].id);
  assert.equal(action().disabled, true);
  render().checkbox.onPress();
  action().onPress();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [{ fromAccountId: accounts[0].id, toAccountId: accounts[2].id, mode: "now", confirmInterrupt: true }]);
  assert.equal(action().disabled, true);
});

test("P1-04 account command and ordinary click never request interruption, only the explicit button does", async (context) => {
  const Module = require("node:module");
  const load = Module._load;
  const noop = () => {};
  const element = (type, props) => ({ type, props });
  const translate = (key) => key;
  let pendingId = null;
  const mocks = {
    "react-native": { ActivityIndicator: "spinner", Pressable: "button", View: "view", Text: "text" },
    react: {
      useEffect: noop,
      useState: (initial) => typeof initial === "function" ? [initial(), noop] :
        [pendingId, (next) => { pendingId = typeof next === "function" ? next(pendingId) : next; }],
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@getpaseo/plugin/client/ui": { useToast: () => ({ show: noop, error: noop }) },
    "../app-active": { isAppActiveNow: () => false, subscribeAppActive: () => noop },
    "../locale": { subscribeLocale: () => noop },
    "../corner-ring": {}, "../popover-ui": {}, "./ui": {}, "./orchestrator": {},
    "../console-theme": {}, "./theme": { tint: noop },
    "./messages": {
      translateAntigravity: translate,
      useAntigravityTranslation: () => ({ t: translate, locale: "en" }),
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    },
  };
  const mock = context.mock.method(Module, "_load", function (id, ...args) {
    return Object.hasOwn(mocks, id) ? mocks[id] : load.call(this, id, ...args);
  });
  const { observeAgents } = require("../client/antigravity/agents.ts");
  mock.mock.restore();
  const { agent } = runtime(context);
  agent.workspaceId = "workspace";
  const target = { id: "a12345678", label: "Target", kind: "profile", usable: true };
  const requests = [];
  let command, popover, update;
  const observation = observeAgents({
    subscribe: () => ({ ready: Promise.resolve() }),
    addSlashCommand(spec) {
      if (spec.name === "account") command = spec.onSubmit;
      return noop;
    },
    addComposerPill(spec) {
      if (spec.id === "account") popover = spec.button.behavior.Content;
      return { update: noop, remove: noop };
    },
    rpc: async (contract, input) => {
      if (contract.name === "accounts.list") return { revision: 1, accounts: [target] };
      if (contract === switchAgentAccountRpc) requests.push(contract.input.parse(input));
      return { result: "scheduled", accountLabel: target.label };
    },
    paseo: { agents: { list: async () => ({ subscription: { subscribe(handlers) {
      update = handlers.update;
      handlers.snapshot({ entries: [{ agent }] });
    } } }) } },
  }, noop);
  context.after(() => observation.stop());
  await new Promise((resolve) => setImmediate(resolve));
  const buttons = (node) => Array.isArray(node) ? node.flatMap(buttons) :
    node?.type === "button" &&
      node.props?.accessibilityRole !== "tab" &&
      !String(node.props?.testID ?? "").startsWith("antigravity-popover-refresh")
      ? [node.props]
      : node?.props ? buttons(node.props.children) : [];
  const tabs = (node) => Array.isArray(node) ? node.flatMap(tabs) :
    node?.type === "button" && node.props?.accessibilityRole === "tab" ? [node.props] : node?.props ? tabs(node.props.children) : [];
  const render = () => buttons(popover({ theme: { colors: {} }, layout: {}, close: noop }));
  assert.equal(tabs(popover({ theme: { colors: {} }, layout: {}, close: noop })).length, 2);
  await command({ agent, args: "1" });
  render()[0].onPress();
  agent.activeTurn = { turnId: "active" };
  update({ type: "agent_update", payload: { kind: "update", agent } });
  render()[0].onPress();
  assert.equal(requests.length, 2);
  render()[1].onPress();
  assert.equal(requests[2].expectedTurnId, "active");
  assert.deepEqual(requests.map(({ when, confirmInterrupt }) => [when, confirmInterrupt]), [
    ["after-turn", undefined], ["after-turn", undefined], ["now", true],
  ]);
});

test("account switch shows chat footer status bar and running pill animation until settled (result-only toast)", async (context) => {
  const Module = require("node:module");
  const load = Module._load;
  const noop = () => {};
  const element = (type, props) => ({ type, props });
  const translate = (key, params) => (params?.label ? `${key}:${params.label}` : key);
  const toasts = [];
  const toastApi = {
    show(message, options) {
      toasts.push({ kind: "show", message, options });
    },
    error(message) {
      toasts.push({ kind: "error", message });
    },
  };
  let pendingId = null;
  const CornerRingIcon = Symbol("CornerRingIcon");
  const StatusRingMark = Symbol("StatusRingMark");
  const agentsPath = require.resolve("../client/antigravity/agents.ts");
  const popoverPath = require.resolve("../client/antigravity/accountPopover.tsx");
  const footerPath = require.resolve("../client/antigravity/switchingFooter.tsx");
  delete require.cache[agentsPath];
  delete require.cache[popoverPath];
  delete require.cache[footerPath];
  const mocks = {
    "react-native": { ActivityIndicator: "spinner", Pressable: "button", View: "view", Text: "text" },
    react: {
      createElement: element,
      useEffect: noop,
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
      useState: (initial) => typeof initial === "function" ? [initial(), noop] :
        [pendingId, (next) => { pendingId = typeof next === "function" ? next(pendingId) : next; }],
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@getpaseo/plugin/client/ui": { useToast: () => toastApi },
    "../app-active": { isAppActiveNow: () => false, subscribeAppActive: () => noop },
    "../locale": { subscribeLocale: () => noop },
    "../corner-ring": { CornerRingIcon },
    "../status-ring": { StatusRingMark },
    "../popover-ui": {}, "./ui": {}, "./orchestrator": {},
    "../console-theme": {},
    "./theme": {
      tint: noop,
      font: { small: {}, caption: {} },
      radius: { md: 10 },
      space: { xs: 4, sm: 8, md: 12 },
    },
    "./messages": {
      translateAntigravity: translate,
      useAntigravityTranslation: () => ({ t: translate, locale: "en" }),
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    },
  };
  const mock = context.mock.method(Module, "_load", function (id, ...args) {
    return Object.hasOwn(mocks, id) ? mocks[id] : load.call(this, id, ...args);
  });
  const { observeAgents } = require("../client/antigravity/agents.ts");
  const { makeAccountSwitchingFooter } = require("../client/antigravity/switchingFooter.tsx");
  mock.mock.restore();
  context.after(() => {
    delete require.cache[agentsPath];
    delete require.cache[popoverPath];
    delete require.cache[footerPath];
  });

  const { agent } = runtime(context);
  agent.workspaceId = "workspace";
  const first = { id: "first", label: "First", kind: "profile", usable: true };
  const target = { id: "a12345678", label: "Target", kind: "profile", usable: true };
  let popover, update;
  let accountPill = null;
  let resolveSwitch = null;
  let rejectSwitch = null;
  const observation = observeAgents({
    subscribe: () => ({ ready: Promise.resolve() }),
    addSlashCommand: () => noop,
    addChatFooterItem: () => noop,
    addComposerPill(spec) {
      if (spec.id === "account") {
        popover = spec.button.behavior.Content;
        accountPill = { current: { ...spec.button }, updates: [] };
        return {
          update(patch) {
            accountPill.updates.push(patch);
            accountPill.current = { ...accountPill.current, ...patch };
          },
          remove: noop,
        };
      }
      return { update: noop, remove: noop };
    },
    rpc: (contract) => {
      if (contract.name === "accounts.list") return Promise.resolve({ revision: 1, accounts: [first, target] });
      if (contract === switchAgentAccountRpc) {
        return new Promise((resolve, reject) => {
          resolveSwitch = resolve;
          rejectSwitch = reject;
        });
      }
      return Promise.resolve({});
    },
    paseo: { agents: { list: async () => ({ subscription: { subscribe(handlers) {
      update = handlers.update;
      handlers.snapshot({ entries: [{ agent }] });
    } } }) } },
  }, noop);
  context.after(() => observation.stop());
  await new Promise((resolve) => setImmediate(resolve));

  const Footer = makeAccountSwitchingFooter(observation);
  const footerTheme = { colors: { surface0: "#111111", surface1: "#18181b", border: "#27272a", foreground: "#ffffff", foregroundMuted: "#a1a1aa" } };
  const renderFooter = () => Footer({ agentId: agent.id, theme: footerTheme });
  const collectTexts = (node) => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collectTexts);
    if (node && typeof node === "object" && node.props) return collectTexts(node.props.children);
    return [];
  };
  const findType = (node, targetType) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findType(child, targetType);
        if (hit) return hit;
      }
      return null;
    }
    if (node.type === targetType) return node;
    return node.props ? findType(node.props.children, targetType) : null;
  };

  const buttons = (node) => Array.isArray(node) ? node.flatMap(buttons) :
    node?.type === "button" &&
      node.props?.accessibilityRole !== "tab" &&
      !String(node.props?.testID ?? "").startsWith("antigravity-popover-refresh")
      ? [node.props]
      : node?.props ? buttons(node.props.children) : [];
  const render = () => buttons(popover({ theme: { colors: {} }, layout: {}, close: noop }));

  // At rest: footer renders nothing
  assert.equal(renderFooter(), null);
  assert.equal(observation.switchingFor(agent.id), null);

  // 1. Idle switch -> footer status bar + running CornerRingIcon pill, no premature top toast
  assert.equal(accountPill.current.icon, "UserRound");
  render()[1].onPress();
  assert.equal(toasts.length, 0);
  const activeFooter = renderFooter();
  assert.equal(activeFooter?.props?.testID, "antigravity-account-switching-footer");
  assert.ok(findType(activeFooter, StatusRingMark));
  assert.deepEqual(collectTexts(activeFooter), ["switchingBannerTitle", "First → Target", "switchingBannerSubtitle"]);
  assert.equal(typeof accountPill.current.icon, "function");
  const switchingIcon = accountPill.current.icon;
  const renderedIcon = switchingIcon({ size: 14, theme: { colors: { foregroundMuted: "#888" } } });
  assert.equal(renderedIcon.type, CornerRingIcon);
  assert.equal(renderedIcon.props.name, "UserRound");
  assert.equal(renderedIcon.props.running, true);
  assert.equal(accountPill.current.label, "First → Target");
  assert.equal(accountPill.current.title, "switchingNow:Target");

  // Mid-switch unconfirmed metadata push must not flicker "?" or swap icon identity
  const updatesBeforeMid = accountPill.updates.length;
  agent.metadata = {
    [ACCOUNT_METADATA_KEY]: target.id,
    [RUNTIME_ACCOUNT_METADATA_KEY]: { writeId: "w1", unconfirmed: true, sourceAccountId: first.id, targetAccountId: target.id },
  };
  update({ type: "agent_update", payload: { kind: "update", agent } });
  assert.equal(accountPill.updates.length, updatesBeforeMid);
  assert.equal(accountPill.current.icon, switchingIcon);
  assert.equal(accountPill.current.label, "First → Target");

  // RPC settles as switched -> footer disappears, pill returns to static UserRound on Target + success toast
  agent.metadata = {
    [ACCOUNT_METADATA_KEY]: target.id,
    [RUNTIME_ACCOUNT_METADATA_KEY]: { accountId: target.id, confirmedAt: Date.now() },
  };
  update({ type: "agent_update", payload: { kind: "update", agent } });
  resolveSwitch({ result: "switched", accountLabel: target.label });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renderFooter(), null);
  assert.equal(accountPill.current.icon, "UserRound");
  assert.equal(accountPill.current.label, "Target");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, "switched:Target");
  assert.equal(toasts[0].options?.variant, "success");

  // 2. Running agent + "after-turn" -> no footer, no running icon, only scheduled result toast
  agent.activeTurn = { turnId: "t1" };
  update({ type: "agent_update", payload: { kind: "update", agent } });
  pendingId = null;
  render()[0].onPress(); // expand confirm buttons for First
  render()[2].onPress(); // "after" button
  assert.equal(renderFooter(), null);
  assert.equal(accountPill.current.icon, "UserRound");
  resolveSwitch({ result: "scheduled", accountLabel: first.label });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accountPill.current.icon, "UserRound");
  assert.equal(accountPill.current.label, "Target → First");
  assert.equal(toasts.at(-1).message, "scheduled:First");

  // 3. Running agent + "now" (confirmed interrupt) -> footer + running icon; error clears both and shows error toast
  pendingId = null;
  render()[0].onPress(); // expand confirm buttons for First
  render()[1].onPress(); // "now" button
  assert.equal(renderFooter()?.props?.testID, "antigravity-account-switching-footer");
  assert.equal(accountPill.current.icon, switchingIcon);
  assert.equal(accountPill.current.label, "Target → First");
  rejectSwitch(new Error("reload failed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renderFooter(), null);
  assert.equal(accountPill.current.icon, "UserRound");
  assert.equal(toasts.at(-1).kind, "error");
});

test("account popover supports per-account refresh and refresh-all with progress without closing or switching", async (context) => {
  const Module = require("node:module");
  const load = Module._load;
  const noop = () => {};
  const element = (type, props) => ({ type, props });
  const translate = (key, params) =>
    params ? `${key}:${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",")}` : key;
  const toasts = [];
  const toastApi = {
    show(message, options) { toasts.push({ kind: "show", message, options }); },
    error(message) { toasts.push({ kind: "error", message }); },
  };
  const slots = [];
  let cursor = 0;
  let effects = [];
  const popoverPath = require.resolve("../client/antigravity/accountPopover.tsx");
  delete require.cache[popoverPath];
  const mocks = {
    "react-native": { ActivityIndicator: "spinner", Pressable: "button", View: "view", Text: "text" },
    react: {
      createElement: element,
      useEffect: (fn) => { effects.push(fn); },
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots.push(typeof initial === "function" ? initial() : initial);
        return [slots[index], (next) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@getpaseo/plugin/client/ui": { Icon: "icon", useToast: () => toastApi },
    "../app-active": { isAppActiveNow: () => false, subscribeAppActive: () => noop },
    "../popover-ui": { PopoverHairline: "hairline" },
    "./ui": { Bar: "bar" },
    "../console-theme": { tabular: {} },
    "./theme": { tint: noop, remainingTone: () => "success" },
    "./messages": {
      translateAntigravity: translate,
      useAntigravityTranslation: () => ({ t: translate, locale: "zh-CN" }),
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    },
  };
  const mock = context.mock.method(Module, "_load", function (id, ...args) {
    return Object.hasOwn(mocks, id) ? mocks[id] : load.call(this, id, ...args);
  });
  const { makeAccountPopover } = require("../client/antigravity/accountPopover.tsx");
  mock.mock.restore();
  context.after(() => { delete require.cache[popoverPath]; });

  const first = { id: "default", label: "Primary", kind: "system", usable: true, status: "signed-in", quota: null, cooldowns: [] };
  const second = { id: "a12345678", label: "Backup", kind: "profile", usable: true, status: "signed-in", quota: null, cooldowns: [] };
  let snapshot = {
    accounts: [first, second],
    currentAccountId: first.id,
    running: false,
    refreshing: false,
    refreshProgress: { all: false, activeAccountIds: [], completed: 0, total: 0, startedAt: null },
  };
  const listeners = new Set();
  const switches = [];
  const refreshedAccounts = [];
  let refreshAllCalls = 0;
  let closed = 0;
  const Popover = makeAccountPopover({
    agentId: "agent-1",
    read: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onSwitch: (...args) => switches.push(args),
    onManage: noop,
    onRefreshAccount: async (account) => {
      refreshedAccounts.push(account.id);
      snapshot = {
        ...snapshot,
        refreshing: true,
        refreshProgress: { all: false, activeAccountIds: [account.id], completed: 0, total: 0, startedAt: null },
      };
      listeners.forEach((listener) => listener());
      return { accounts: snapshot.accounts, refreshing: true, refreshProgress: snapshot.refreshProgress };
    },
    onRefreshAll: async () => {
      refreshAllCalls += 1;
      snapshot = {
        ...snapshot,
        refreshing: true,
        refreshProgress: { all: true, activeAccountIds: [first.id], completed: 1, total: 2, startedAt: new Date().toISOString() },
      };
      listeners.forEach((listener) => listener());
      return { accounts: snapshot.accounts, refreshing: true, refreshProgress: snapshot.refreshProgress };
    },
  });

  const render = () => {
    cursor = 0;
    effects = [];
    const tree = Popover({
      theme: { colors: { surface0: "#111111", foreground: "#fff", foregroundMuted: "#888", accent: "#09f", border: "#333", surface2: "#222" } },
      layout: { compact: false },
      close: () => { closed += 1; },
    });
    for (const effect of effects) effect();
    return tree;
  };
  const findByTestId = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findByTestId(child, id);
        if (hit) return hit;
      }
      return null;
    }
    if (node.props?.testID === id) return node;
    return node.props ? findByTestId(node.props.children, id) : null;
  };
  const collectTexts = (node) => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collectTexts);
    if (node && typeof node === "object" && node.props) return collectTexts(node.props.children);
    return [];
  };

  // Current selected account still has an enabled refresh button.
  let tree = render();
  const firstRefreshBtn = findByTestId(tree, `antigravity-popover-refresh-${first.id}`);
  assert.ok(firstRefreshBtn);
  assert.equal(firstRefreshBtn.props.disabled, false);

  firstRefreshBtn.props.onPress();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(refreshedAccounts, [first.id]);
  assert.equal(closed, 0);
  assert.equal(switches.length, 0);

  tree = render();
  assert.equal(findByTestId(tree, `antigravity-popover-refresh-${first.id}`).props.accessibilityState.busy, true);
  assert.ok(collectTexts(tree).includes("refreshing"));

  // Push completion -> button clears busy and shows completion toast.
  snapshot = {
    ...snapshot,
    refreshing: false,
    refreshProgress: { all: false, activeAccountIds: [], completed: 0, total: 0, startedAt: null },
  };
  listeners.forEach((listener) => listener());
  tree = render();
  assert.equal(findByTestId(tree, `antigravity-popover-refresh-${first.id}`).props.accessibilityState.busy, false);
  assert.equal(toasts.at(-1).kind, "show");
  assert.ok(toasts.at(-1).message.startsWith("refreshAccountDone:"));

  // Trigger refresh-all -> stays open, renders side-by-side footer row + progress bar, then notifies on completion.
  const footerRow = findByTestId(tree, "antigravity-popover-footer-actions");
  assert.ok(footerRow);
  assert.equal(footerRow.props.style.flexDirection, "row");
  assert.ok(findByTestId(footerRow, "antigravity-popover-refresh-all"));
  assert.ok(findByTestId(footerRow, "antigravity-popover-manage"));

  const refreshAllBtn = findByTestId(tree, "antigravity-popover-refresh-all");
  assert.ok(refreshAllBtn);
  refreshAllBtn.props.onPress();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshAllCalls, 1);
  assert.equal(closed, 0);

  tree = render();
  const progressTexts = collectTexts(findByTestId(tree, "antigravity-popover-refresh-all"));
  assert.ok(progressTexts.includes("refreshingShortProgress:completed=1,total=2"));
  assert.ok(findByTestId(tree, "antigravity-popover-refresh-progress"));

  snapshot = {
    ...snapshot,
    refreshing: false,
    refreshProgress: { all: false, activeAccountIds: [], completed: 0, total: 0, startedAt: null },
  };
  listeners.forEach((listener) => listener());
  render();
  assert.equal(toasts.at(-1).kind, "show");
  assert.equal(toasts.at(-1).message, "refreshAllDone");
});

test("AccountCard reflects server-driven refreshing state and disables refresh for unusable accounts", (context) => {
  const Module = require("node:module");
  const load = Module._load;
  const noop = () => {};
  const element = (type, props) => ({ type, props });
  const cardPath = require.resolve("../client/antigravity/AccountCard.tsx");
  delete require.cache[cardPath];
  const mocks = {
    "react-native": { Platform: { OS: "web" }, Pressable: "button", View: "view", Text: "text" },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@getpaseo/plugin/client/ui": { Icon: "icon", Modal: Object.assign("modal", { Content: "content" }) },
    "./messages": { useAntigravityTranslation: () => ({ t: (k) => k, locale: "zh-CN" }) },
    "./ui": {
      Avatar: "avatar",
      Badge: "badge",
      Bar: "bar",
      Button: "btn",
      Callout: "callout",
      Card: "card",
      Divider: "divider",
      IconButton: "icon-button",
      Muted: "muted",
      hueFor: () => 200,
    },
  };
  const mock = context.mock.method(Module, "_load", function (id, ...args) {
    return Object.hasOwn(mocks, id) ? mocks[id] : load.call(this, id, ...args);
  });
  const { AccountCard } = require("../client/antigravity/AccountCard.tsx");
  mock.mock.restore();
  context.after(() => { delete require.cache[cardPath]; });

  const findAll = (node, type) => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap((child) => findAll(child, type));
    const here = node.type === type ? [node] : [];
    return node.props ? here.concat(findAll(node.props.children, type)) : here;
  };
  const collectTexts = (node) => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collectTexts);
    if (node && typeof node === "object" && node.props) return collectTexts(node.props.children);
    return [];
  };
  const colors = {
    foreground: "#fff",
    foregroundMuted: "#888",
    accent: "#09f",
    border: "#333",
    surface0: "#111",
    surface1: "#222",
    statusSuccess: "#0f0",
    statusWarning: "#fa0",
    statusDanger: "#f00",
  };
  const baseAccount = {
    id: "default",
    label: "System",
    kind: "system",
    isDefaultForNewAgents: true,
    status: "signed-in",
    email: "user@example.test",
    plan: "Pro",
    statusDetail: null,
    checkedAt: new Date(Date.now() - 120_000).toISOString(),
    quota: null,
    createdAt: null,
    usable: true,
    fallbackEnabled: true,
    cooldowns: [],
    orchestratorOverride: null,
    note: null,
    supportedModels: null,
  };

  const refreshingTree = AccountCard({
    account: baseAccount,
    colors,
    count: 0,
    now: Date.now(),
    busy: null,
    refreshing: true,
    compact: false,
    canMoveUp: false,
    canMoveDown: false,
    menuOpen: false,
    onToggleMenu: noop,
    onAction: noop,
  });
  const refreshBtn = findAll(refreshingTree, "icon-button").find((item) => item.props.icon === "RefreshCw");
  assert.ok(refreshBtn);
  assert.equal(refreshBtn.props.loading, true);
  assert.equal(refreshBtn.props.tone, "accent");
  assert.ok(collectTexts(refreshingTree).includes("refreshing"));

  const unusableTree = AccountCard({
    account: { ...baseAccount, usable: false },
    colors,
    count: 0,
    now: Date.now(),
    busy: null,
    refreshing: false,
    compact: false,
    canMoveUp: false,
    canMoveDown: false,
    menuOpen: false,
    onToggleMenu: noop,
    onAction: noop,
  });
  const disabledRefreshBtn = findAll(unusableTree, "icon-button").find((item) => item.props.icon === "RefreshCw");
  assert.equal(disabledRefreshBtn.props.disabled, true);
});

test("P1-04 only a confirmed interruption can force reload on an active turn", async (context) => {
  const { agent, move, reloads } = runtime(context);
  const request = { agentId: agent.id, accountId: "default" };
  assert.equal(switchAgentAccountRpc.input.parse(request).when, "after-turn");
  agent.activeTurn = { turnId: "active" };
  assert.equal((await move({ confirmInterrupt: true, expectedTurnId: "past" })).result, "scheduled");
  assert.equal((await move({ when: "now" })).result, "scheduled");
  assert.equal((await move({ when: "after-turn", confirmInterrupt: true })).result, "scheduled");
  assert.deepEqual(reloads, []);
  const confirmed = switchAgentAccountRpc.input.parse({ ...request, when: "now", confirmInterrupt: true });
  assert.equal((await move(confirmed)).result, "switched");
  assert.deepEqual(reloads, ["default"]);
});

test("P1-04 a confirmed interrupt cannot target a replacement turn", async (context) => {
  const { agent, move, handle, reloads } = runtime(context);
  agent.activeTurn = { turnId: "confirmed" };
  const write = handle.setMetadata;
  handle.setMetadata = async (patch) => {
    await write(patch);
    agent.activeTurn = { turnId: "replacement" };
  };
  assert.equal((await move({ confirmInterrupt: true })).result, "busy");
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
  assert.deepEqual(reloads, []);
});

for (const phase of ["first refresh", "write", "last refresh"]) {
  test(`P1-04 a turn beginning during ${phase} invalidates even an idle snapshot`, async (context) => {
    const { agent, move, run, handle, reloads, writes } = runtime(context);
    const before = () => run("agent.turn.before", { agent, turnId: "new" });
    const refresh = handle.refresh;
    const write = handle.setMetadata;
    let calls = 0;
    handle.refresh = async () => {
      const snapshot = await refresh();
      calls += 1;
      if ((calls === 1 && phase === "first refresh") || (calls === 2 && phase === "last refresh")) await before();
      return snapshot;
    };
    handle.setMetadata = async (patch) => {
      await write(patch);
      if (phase === "write" && writes.length === 1) await before();
    };
    assert.equal((await move({ when: "after-turn" })).result, "busy");
    assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
    assert.deepEqual(reloads, []);
  });
}

for (const failure of ["null", "throw", "unavailable", "new owner"]) {
  test(`P2-14 post-write refresh ${failure} never confirms a switch or overwrites a newer owner`, async (context) => {
    const { agent, move, handle, reloads, writes } = runtime(context);
    const refresh = handle.refresh;
    const other = { accountId: "second", forAccount: "second", confirmedAt: 10 };
    let calls = 0;
    handle.refresh = async () => {
      calls += 1;
      if (calls === 2 || (calls > 2 && failure === "unavailable")) {
        if (failure === "new owner") agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY] = other;
        if (failure === "throw") throw new Error("lost snapshot");
        return null;
      }
      return refresh();
    };
    await assert.rejects(move({ when: "after-turn" }), /unconfirmed|verify/i);
    assert.deepEqual(reloads, []);
    if (failure === "new owner") {
      assert.deepEqual(agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY], other);
      assert.equal(writes.length, 1);
    } else {
      assert.equal(runtimeAccountFromMetadata(agent.metadata), null);
      if (failure === "unavailable") {
        assert.equal(agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY].unconfirmed, true);
        handle.refresh = refresh;
        assert.equal((await move({ when: "after-turn" })).result, "switched");
        assert.equal(runtimeAccountFromMetadata(agent.metadata).accountId, "second");
        assert.deepEqual(reloads, ["second"]);
      } else assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
    }
  });
}

async function observeTurn(fixture) {
  const { agent, fallback, run } = fixture;
  const work = [];
  fallback.enqueueAgentWork = (_id, task) => work.push(task());
  await run("agent.turn.before", { agent, turnId: "observed" });
  await run("agent.turn.after", { agent, turnId: "observed" });
  await Promise.all(work);
  await new Promise((resolve) => setImmediate(resolve));
}

async function assertProtected(fixture, accountId, expected = 1) {
  const { agent, paseo, service, pending } = fixture;
  assert.equal(await countActiveAgentsOnAccount(paseo, pending, accountId), expected, accountId);
  const preview = await previewAccountRemoval(paseo, service, pending, accountId);
  assert.deepEqual(preview.activeAgents.map((entry) => entry.id), expected ? [agent.id] : [], accountId);
}

async function openSession(fixture, reason = "resume", purpose = "interactive") {
  const { agent, run } = fixture;
  return run("agent.open.before", { request: {
    agentId: agent.id, provider: agent.provider, purpose, reason, metadata: structuredClone(agent.metadata), env: {},
  } });
}

async function failConfirmation(context) {
  const usage = [];
  const fixture = runtime(context, { onConversationAccount: (_id, account) => usage.push(account) });
  const { agent, handle, move, reloads } = fixture;
  const write = handle.setMetadata;
  handle.setMetadata = async (patch) => {
    if (runtimeAccountFromMetadata(patch)) throw new Error("confirmation unavailable");
    await write(patch);
  };
  handle.reload = async () => {
    const opened = await openSession(fixture, "refresh");
    assert.match(opened.env.ANTIGRAVITY_HOME, /second/);
    reloads.push("second");
    return handle.refresh();
  };
  await assert.rejects(move({ when: "after-turn" }), /confirmation unavailable/);
  assert.deepEqual(reloads, ["second"]);
  assert.equal(runtimeAccountFromMetadata(agent.metadata), null);
  return { ...fixture, usage, recover: () => { handle.setMetadata = write; } };
}

test("P2-14 successful reload survives failed confirmation and recovers without another reload", async (context) => {
  const fixture = await failConfirmation(context);
  const { agent, pending, reloads, usage, recover } = fixture;
  await openSession(fixture, "resume", "history");
  assert.equal(pending.effectiveAccountId(agent.id, agent.metadata), "second");
  await assertProtected(fixture, "first");
  await assertProtected(fixture, "second");
  await observeTurn(fixture);
  assert.deepEqual(usage, ["second", "second"]);
  recover();
  await observeTurn(fixture);
  assert.equal(runtimeAccountFromMetadata(agent.metadata)?.accountId, "second");
  assert.deepEqual(usage, ["second", "second", "second", "second"]);
  assert.deepEqual(reloads, ["second"]);
  await assertProtected(fixture, "first", 0);
  await assertProtected(fixture, "second");
});

test("P2-14 retry of the live account repairs confirmation only", async (context) => {
  const fixture = await failConfirmation(context);
  const { agent, move, recover, reloads } = fixture;
  recover();
  await move({ when: "after-turn" });
  assert.deepEqual(reloads, ["second"]);
  assert.equal(runtimeAccountFromMetadata(agent.metadata)?.accountId, "second");
});

test("P2-14 the next failed switch restores the last successful reload, not its staged source", async (context) => {
  const fixture = await failConfirmation(context);
  const { agent, handle, move, recover, usage } = fixture;
  recover();
  const opened = [];
  handle.reload = async () => {
    const request = await openSession(fixture, "refresh");
    opened.push(request.env.ANTIGRAVITY_HOME);
    if (opened.length === 1) throw new Error("third failed");
    return handle.refresh();
  };
  await assert.rejects(move({ accountId: "third", when: "after-turn" }), /third failed/);
  assert.equal(opened.length, 2);
  assert.match(opened[0], /third/);
  assert.match(opened[1], /second/);
  assert.equal(accountIdFromMetadata(agent.metadata), "second");
  await observeTurn(fixture);
  assert.deepEqual(usage, ["second", "second"]);
});

for (const event of ["close", "reopen", "replacement"]) {
  test(`P2-14 late confirmation cannot survive ${event}`, async (context) => {
    const fixture = await failConfirmation(context);
    const { agent, handle, pending, recover, run, writes } = fixture;
    recover();
    const refresh = handle.refresh;
    const previous = structuredClone(agent.metadata);
    const count = writes.length;
    if (event === "reopen") assert.match((await openSession(fixture)).env.ANTIGRAVITY_HOME, /first/);
    if (event === "close") await run("agent.close.after", { agent });
    if (event === "replacement") agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY].writeId = randomUUID();
    await observeTurn(fixture);
    assert.equal(pending.effectiveAccountId(agent.id, agent.metadata), "first");
    assert.equal(writes.length, count);
    assert.equal((await refresh()).agent.metadata[ACCOUNT_METADATA_KEY], previous[ACCOUNT_METADATA_KEY]);
  });
}

test("P2-14 opening the target during a rejected reload does not publish it", async (context) => {
  const usage = [];
  const fixture = runtime(context, { onConversationAccount: (_id, account) => usage.push(account) });
  const { handle, pending, agent, move } = fixture;
  const refresh = handle.refresh;
  handle.reload = async () => {
    assert.match((await openSession(fixture, "refresh")).env.ANTIGRAVITY_HOME, /second/);
    handle.refresh = async () => null;
    throw new Error("launch failed");
  };
  await assert.rejects(move({ when: "after-turn" }), /unconfirmed/);
  handle.refresh = refresh;
  assert.equal(pending.effectiveAccountId(agent.id, agent.metadata), "first");
  await observeTurn(fixture);
  assert.deepEqual(usage, ["first", "first"]);
  await assertProtected(fixture, "first");
  await assertProtected(fixture, "second");
});

for (const source of ["first", "redirected"]) {
  test(`P2-14 unavailable verification preserves running ${source} and protects both accounts`, async (context) => {
    const usage = [];
    const fixture = runtime(context, { onConversationAccount: (_id, account) => usage.push(account) });
    const { agent, handle, move, reloads, run } = fixture;
    if (source !== "first") agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY] = {
      accountId: source, forAccount: "first", confirmedAt: 1,
    };
    const refresh = handle.refresh;
    let calls = 0;
    handle.refresh = async () => ++calls === 1 ? refresh() : null;
    await assert.rejects(move({ when: "after-turn" }), /unconfirmed/);
    assert.equal(calls, 3);
    assert.deepEqual(reloads, []);
    handle.refresh = refresh;
    assert.equal(accountIdFromMetadata(agent.metadata), source);
    assert.equal(runtimeAccountFromMetadata(agent.metadata), null);
    assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "second");
    await assertProtected(fixture, source);
    await assertProtected(fixture, "second");
    fixture.pending.beginManual(agent.id);
    try {
      const opened = await run("agent.open.before", { request: {
        agentId: agent.id, provider: agent.provider, purpose: "interactive", reason: "resume", metadata: agent.metadata, env: {},
      } });
      assert.ok(opened.env.ANTIGRAVITY_HOME.includes(source));
    } finally {
      fixture.pending.endManual(agent.id);
    }
    await observeTurn(fixture);
    assert.deepEqual(usage, [source, source]);
    handle.reload = async () => {
      const opened = await run("agent.open.before", { request: {
        agentId: agent.id, provider: agent.provider, purpose: "interactive", reason: "refresh", metadata: agent.metadata, env: {},
      } });
      assert.match(opened.env.ANTIGRAVITY_HOME, /second/);
      return refresh();
    };
    assert.equal((await move({ when: "after-turn" })).result, "switched");
    assert.equal(accountIdFromMetadata(agent.metadata), "second");
    await assertProtected(fixture, source, 0);
  });
}

for (const change of ["new", "replacement", "cancelled"]) {
  test(`P2-15 migration skips ${change} pending intent after enumeration`, async (context) => {
    const { agent, move, pending, paseo, service, reloads, writes } = runtime(context);
    agent.activeTurn = { turnId: "active" };
    const queue = () => move({ accountId: "third", when: "after-turn" });
    if (change !== "new") await queue();
    const list = paseo.agents.list;
    let ticket;
    paseo.agents.list = async () => {
      const snapshot = await list();
      if (change === "cancelled") await cancelPendingSwitch(paseo, pending, agent.id);
      else await queue();
      ticket = pending.queued(agent.id);
      writes.length = 0;
      return snapshot;
    };
    const outcome = await migrateAccountAgents(paseo, service, pending, {
      fromAccountId: "first", toAccountId: "second", mode: "after-turn",
    });
    assert.deepEqual(outcome, { switched: 0, scheduled: 0, skipped: 1, failed: [], targetLabel: "second" });
    assert.equal(pending.queued(agent.id), ticket);
    assert.equal(agent.metadata[PENDING_ACCOUNT_METADATA_KEY]?.requestId, ticket?.requestId);
    assert.deepEqual(writes, []);
    assert.deepEqual(reloads, []);
  });
}

test("P2-15 captures the second agent's pending intent before the first migration awaits", async (context) => {
  const { agent, handle, service, pending, reloads, writes, move, paseo } = runtime(context);
  agent.activeTurn = { turnId: "active" };
  const first = { ...structuredClone(agent), id: "earlier", activeTurn: null };
  const earlier = {
    refresh: async () => ({ agent: structuredClone(first) }),
    setMetadata: async (patch) => Object.assign(first.metadata, patch),
    reload: async () => { await move({ accountId: "third", when: "after-turn" }); },
  };
  paseo.agents.ref = (id) => id === first.id ? earlier : handle;
  paseo.agents.list = async () => ({ entries: [{ agent: first }, { agent }] });
  const result = await migrateAccountAgents(paseo, service, pending, {
    fromAccountId: "first", toAccountId: "second", mode: "after-turn",
  });
  assert.deepEqual(result, { switched: 1, scheduled: 0, skipped: 1, failed: [], targetLabel: "second" });
  assert.equal(pending.targetOf(agent.id), "third");
  assert.equal(writes.length, 1);
  assert.deepEqual(reloads, []);
});

for (const reason of ["quota", "low-quota"]) {
  test(`P2-16 ${reason} interactive redirect survives queue and cancel without a delayed write`, async (context) => {
    const usage = [];
    const fixture = runtime(context, { onConversationAccount: (_id, account) => usage.push(account) });
    const { agent, service, fallback, run, move, pending, paseo } = fixture;
    fallback.healthOf = async () => reason === "quota" ? reason : null;
    fallback.lowQuotaTarget = async () => "second";
    fallback.redirectForOpen = async () => "second";
    const open = (purpose) => run("agent.open.before", { request: {
      agentId: agent.id, provider: agent.provider, purpose, reason: "resume", metadata: agent.metadata, env: {},
    } });
    assert.match((await open("interactive")).env.ANTIGRAVITY_HOME, /second/);
    await assertProtected(fixture, "second");
    await open("history");
    fallback.redirectForOpen = async () => "third";
    service.ensureAccountProfile = async () => { throw new Error("profile unavailable"); };
    await assert.rejects(open("interactive"), /profile unavailable/);
    agent.activeTurn = { turnId: "active" };
    assert.equal((await move({ accountId: "third", when: "after-turn" })).result, "scheduled");
    assert.equal(pending.queued(agent.id).expectedCurrentAccountId, "second");
    assert.deepEqual(await cancelPendingSwitch(paseo, pending, agent.id), { cancelled: true });
    assert.equal(pending.effectiveAccountId(agent.id, agent.metadata, paseo), "second");
    assert.equal(accountIdFromMetadata(agent.metadata), "second");
    await assertProtected(fixture, "second");
    await assertProtected(fixture, "third", 0);
    await observeTurn(fixture);
    assert.deepEqual(usage, ["second", "second"]);
    agent.activeTurn = null;
    assert.equal((await move({ accountId: "third", when: "after-turn" })).result, "switched");
    await assertProtected(fixture, "second", 0);
    await assertProtected(fixture, "third");
  });
}

test("P2-14 a failed reload with unavailable snapshots leaves only an unconfirmed record", async (context) => {
  const { agent, handle, move } = runtime(context);
  handle.reload = async () => {
    handle.refresh = () => { throw new Error("offline"); };
    throw new Error("reload failed");
  };
  await assert.rejects(move({ when: "after-turn" }), /unconfirmed/);
  assert.equal(runtimeAccountFromMetadata(agent.metadata), null);
  assert.equal(agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY].unconfirmed, true);
});

for (const confirmInterrupt of [false, true]) {
  test(`P2-15 migration now guards a running turn with confirmInterrupt=${confirmInterrupt}`, async (context) => {
    const { agent, paseo, service, pending, reloads } = runtime(context);
    agent.status = "running";
    agent.metadata[ACCOUNT_METADATA_KEY] = "default";
    paseo.agents.list = async () => ({ entries: [{ agent: structuredClone(agent) }] });
    const input = migrateAccountAgentsRpc.input.parse({
      fromAccountId: "default", toAccountId: "a12345678", mode: "now", confirmInterrupt,
    });
    const result = await migrateAccountAgents(paseo, service, pending, input);
    assert.deepEqual(result.failed, []);
    assert.equal(result.switched, Number(confirmInterrupt));
    assert.equal(result.scheduled, Number(!confirmInterrupt));
    assert.deepEqual(reloads, confirmInterrupt ? [input.toAccountId] : []);
  });
}

for (const listedTurn of [null, "previous"]) {
  test(`P2-15 confirmed migration never interrupts a turn started after listing ${listedTurn}`, async (context) => {
    const { agent, paseo, service, pending, reloads } = runtime(context);
    if (listedTurn) agent.activeTurn = { turnId: listedTurn };
    paseo.agents.list = async () => {
      const listed = structuredClone(agent);
      agent.activeTurn = { turnId: "new" };
      return { entries: [{ agent: listed }] };
    };
    const outcome = await migrateAccountAgents(paseo, service, pending, {
      fromAccountId: "first", toAccountId: "second", mode: "now", confirmInterrupt: true,
    });
    assert.equal(outcome.scheduled, 1);
    assert.deepEqual(reloads, []);
  });
}

for (const change of ["account", "model", "running", "active turn", "idle", "after-turn"]) {
  test(`P2-15 migration rechecks ${change} against the listed source`, async (context) => {
    const { agent, paseo, service, pending, writes, reloads } = runtime(context);
    paseo.agents.list = async () => {
      const listed = structuredClone(agent);
      if (change === "account") agent.metadata[ACCOUNT_METADATA_KEY] = "third";
      if (change === "model") agent.model = "other";
      if (change === "running") agent.status = "running";
      if (change === "active turn" || change === "after-turn") agent.activeTurn = { turnId: "started" };
      return { entries: [{ agent: listed }] };
    };
    const result = await migrateAccountAgents(paseo, service, pending, {
      fromAccountId: "first", toAccountId: "second", mode: change === "after-turn" ? "after-turn" : "idle-only",
    });
    const switched = Number(change === "idle");
    const scheduled = Number(change === "after-turn");
    assert.deepEqual(result, { switched, scheduled, skipped: 1 - switched - scheduled, failed: [], targetLabel: "second" });
    assert.deepEqual(reloads, switched ? ["second"] : []);
    if (result.skipped) assert.deepEqual(writes, []);
    if (scheduled) assert.equal(agent.metadata[PENDING_ACCOUNT_METADATA_KEY].source, "user");
  });
}

test("AGRT-01 real fallback abandons a failure when the next turn starts in refresh", async (context) => {
  const { agent, handle, pending, server, run, service, writes, reloads } = runtime(context);
  Object.assign(service, {
    fallbackSettings: () => ({ enabled: true, retries: 0, strategy: "order" }),
    onStatusUpdated: () => () => {},
    refreshOne: async () => {},
    notifyChange: () => {},
    knownQuota: () => null,
    state: async () => ({
      accounts: ["first", "second"].map((id) => ({
        id, label: id, kind: "profile", status: "signed-in", usable: true, fallbackEnabled: true,
      })),
    }),
  });
  const controller = new FallbackController(service, pending);
  const remove = controller.register(server);
  context.after(() => { remove(); controller.dispose(); });
  const refresh = handle.refresh;
  let started = false;
  handle.refresh = async () => {
    const snapshot = await refresh();
    if (pending.activeAgentIdsForAccount("second").includes(agent.id)) {
      started = true;
      await run("agent.turn.before", { agent, turnId: "new" });
    }
    return snapshot;
  };
  await run("agent.turn.before", { agent, turnId: "old" });
  await run("agent.turn.after", {
    agent, turnId: "old", outcome: { kind: "failed", error: { message: "429 resource_exhausted" } },
  });
  assert.equal(started, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(reloads, []);
});

test("AGRT-01 automatic switch checks the failed turn after refresh", async (context) => {
  const { handle, agent, automatic, run, reloads, writes } = runtime(context);
  const refresh = handle.refresh;
  let stale = false;
  handle.refresh = async () => {
    const snapshot = await refresh();
    await run("agent.turn.before", { agent, turnId: "new" });
    stale = true;
    return snapshot;
  };
  assert.equal((await automatic(() => stale)).result, "unchanged");
  assert.deepEqual(writes, []);
  assert.deepEqual(reloads, []);
});

test("AGRT-01 idle with activeTurn or changed model blocks fallback, matching idle agent switches", async (context) => {
  const { agent, automatic, reloads, writes } = runtime(context);
  agent.activeTurn = { turnId: "new" };
  assert.equal((await automatic()).result, "unchanged");
  agent.activeTurn = null;
  agent.model = "other";
  assert.equal((await automatic()).result, "unchanged");
  assert.deepEqual(writes, []);
  agent.model = "fixture";
  assert.equal((await automatic()).result, "switched");
  assert.deepEqual(reloads, ["second"]);
});

test("AGRT-01 a turn starting during metadata write prevents reload and restores the original selection", async (context) => {
  const { agent, handle, automatic, reloads } = runtime(context);
  const write = handle.setMetadata;
  handle.setMetadata = async (patch) => {
    await write(patch);
    agent.activeTurn = { turnId: "new" };
  };
  assert.equal((await automatic()).result, "unchanged");
  assert.deepEqual(reloads, []);
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
  assert.ok(!agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY]);
});

test("AGRT-01 failed reload restores metadata without interrupting a new turn", async (context) => {
  const { agent, handle, automatic, reloads } = runtime(context);
  handle.reload = async () => {
    reloads.push(agent.metadata[ACCOUNT_METADATA_KEY]);
    agent.activeTurn = { turnId: "new" };
    throw new Error("fixture reload failed");
  };
  await assert.rejects(automatic(), /fixture reload failed/);
  assert.deepEqual(reloads, ["second"]);
  assert.equal(agent.metadata[ACCOUNT_METADATA_KEY], "first");
});

test("AGRT-01 an active turn with idle status queues the switch until it settles", async (context) => {
  const { agent, run, move, pending, reloads } = runtime(context);
  agent.activeTurn = { turnId: "busy" };
  assert.equal((await move({ when: "after-turn" })).result, "scheduled");
  const active = agent.activeTurn;
  agent.activeTurn = null;
  await run("agent.turn.after", { agent, turnId: "old" });
  assert.deepEqual(reloads, []);
  agent.activeTurn = active;
  await run("agent.turn.after", { agent, turnId: "busy" });
  assert.equal(pending.targetOf(agent.id), "second");
  assert.deepEqual(reloads, []);
  await run("agent.turn.before", { agent, turnId: "next" });
  agent.activeTurn = null;
  await run("agent.turn.after", { agent, turnId: "next" });
  assert.deepEqual(reloads, ["second"]);
});

for (const change of ["cancel", "provider", "new turn", "replacement"]) {
  test(`AGRT-01 deferred switch yields to ${change} during delay`, async (context) => {
    const { agent, move, pending, paseo, run, reloads, writes } = runtime(context);
    agent.status = "running";
    assert.equal((await move({ when: "after-turn" })).result, "scheduled");
    agent.status = "idle";
    const after = run("agent.turn.after", { agent: structuredClone(agent), turnId: "old" });
    await new Promise((resolve) => setImmediate(resolve));
    if (change === "cancel") assert.deepEqual(await cancelPendingSwitch(paseo, pending, agent.id), { cancelled: true });
    if (change === "provider") agent.provider = "other";
    if (change === "new turn") await run("agent.turn.before", { agent, turnId: "new" });
    if (change === "replacement") {
      agent.status = "running";
      assert.equal((await move({ when: "after-turn" })).result, "scheduled");
      agent.status = "idle";
    }
    await after;
    assert.deepEqual(reloads, []);
    assert.equal(writes.some((patch) => ACCOUNT_METADATA_KEY in patch), false);
    if (change === "new turn" || change === "replacement") {
      assert.equal(pending.targetOf(agent.id), "second");
      await run("agent.turn.after", { agent, turnId: "new" });
      assert.deepEqual(reloads, ["second"]);
      assert.equal(agent.metadata[PENDING_ACCOUNT_METADATA_KEY], null);
    }
  });
}

for (const reason of ["quota", "cooldown", "auth", "auto"]) {
  test(`AGRT-02 create and open refuse ${reason} without alternatives, history remains readable`, async (context) => {
    const { agent, run, service, fallback } = runtime(context);
    if (reason === "auto") service.state = async () => ({ defaultAccountId: AUTO_ACCOUNT_ID, resolvedDefaultAccountId: "first" });
    else fallback.healthOf = async () => reason;
    const request = { agentId: agent.id, provider: agent.provider, env: {}, metadata: agent.metadata };
    await assert.rejects(async () => {
      const created = await run("agent.create.before", { request: { config: agent, metadata: {} } });
      await run("agent.open.before", {
        request: { ...request, purpose: "interactive", reason: "create", metadata: created.metadata },
      });
    }, /No healthy account/);
    assert.ok(await run("agent.open.before", { request: { ...request, purpose: "history", reason: "resume" } }));
  });
}

test("AGRT-02 assigned account becomes unhealthy before open, resume and healthy redirects still work", async (context) => {
  const { agent, run, fallback } = runtime(context);
  const created = await run("agent.create.before", { request: { config: agent, metadata: {} } });
  const request = { agentId: agent.id, provider: agent.provider, purpose: "interactive", metadata: created.metadata, env: {} };
  fallback.healthOf = async () => "quota";
  const open = (reason) => run("agent.open.before", { request: { ...request, reason } });
  await assert.rejects(open("create"), /No healthy account/);
  assert.ok(await open("resume"));
  fallback.redirectForOpen = async () => "second";
  assert.match((await open("create")).env.ANTIGRAVITY_HOME, /second/);
});

async function family(context) {
  const { agent, paseo } = runtime(context);
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-family-"));
  context.after(() => fs.rmSync(cliDir, { recursive: true, force: true }));
  const root = agent.persistence.conversationId;
  const child = randomUUID();
  const generated = path.join(cliDir, "brain", root, ".system_generated");
  const childDir = path.join(cliDir, "brain", child);
  const inbox = path.join(generated, "messages");
  const message = path.join(inbox, "report.json");
  for (const dir of [childDir, inbox, path.join(generated, "subagents")]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(generated, "subagents", "child.json"),
    JSON.stringify({ conversationId: child, subagentDescriptor: { typeName: "worker", role: "Swarm Worker (worker-1)" } }),
  );
  fs.writeFileSync(path.join(childDir, "sample.md"), "child content");
  const report = (content) => fs.writeFileSync(message, JSON.stringify({ sender: child, content }));
  report("first report");
  const reader = new SubagentReader(new ContextReader(), cliDir);
  const artifact = () => reader.artifact(paseo, agent.id, child, "sample.md");
  const detail = () => reader.detail(paseo, agent.id, child);
  assert.equal((await artifact()).content, "child content");
  assert.equal((await detail()).report, "first report");
  return { agent, paseo, root, child, reader, artifact, detail, report, inbox, message, generated };
}

for (const change of ["provider", "conversation"]) {
  test(`AGRT-03 warm cache rejected after changing ${change}`, async (context) => {
    const { agent, paseo, child, reader, artifact, detail } = await family(context);
    if (change === "provider") agent.provider = "other";
    else agent.persistence.conversationId = randomUUID();
    await assert.rejects(artifact(), /does not belong/);
    assert.equal((await detail()).summary, null);
    assert.equal(await reader.isVerifiedChild(paseo, agent.id, child), false);
    assert.deepEqual((await reader.list(paseo, agent.id)).subagents, []);
  });
}

test("AGRT-03 changed identity during artifact read discards the bytes", async (context) => {
  const { agent, artifact } = await family(context);
  const files = require("../server/antigravity/artifacts.ts");
  const read = files.readSafeRelativeFile;
  context.mock.method(files, "readSafeRelativeFile", async (...args) => {
    const result = await read(...args);
    agent.persistence.conversationId = randomUUID();
    return result;
  });
  await assert.rejects(artifact(), /does not belong/);
});

test("AGRT-03 changed identity during detail read discards the report", async (context) => {
  const { agent, reader, detail } = await family(context);
  const reports = reader.reports.bind(reader);
  context.mock.method(reader, "reports", async (...args) => {
    const result = await reports(...args);
    agent.provider = "other";
    return result;
  });
  const value = await detail();
  assert.equal(value.summary, null);
  assert.equal(value.report, null);
  assert.deepEqual(value.artifacts, []);
});

test("AGRT-03 switching during discovery discards the old tree", async (context) => {
  const { agent, paseo, reader, child, root } = await family(context);
  const cached = await reader.list(paseo, agent.id);
  reader.forget(agent.id);
  const collect = reader.collect.bind(reader);
  context.mock.method(reader, "collect", async (...args) => {
    const result = await collect(...args);
    agent.persistence.conversationId = randomUUID();
    return result;
  });
  const list = await reader.list(paseo, agent.id);
  assert.deepEqual(list.subagents, []);
  assert.equal(await reader.isVerifiedChild(paseo, agent.id, child, undefined, root, cached), false);
});

test("AGRT-03 tool summaries do not outlive their parent conversation", async (context) => {
  const { agent, paseo, reader, generated } = await family(context);
  const logs = path.join(generated, "logs");
  fs.mkdirSync(logs);
  const row = {
    step_index: 1, type: "PLANNER_RESPONSE", status: "DONE",
    tool_calls: [{ name: "run_command", args: { CommandLine: '"example"', toolSummary: '"old summary"' } }],
  };
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), JSON.stringify(row) + "\n");
  assert.equal((await reader.toolSummaries(paseo, agent.id)).byCommand.example, "old summary");
  agent.provider = "other";
  assert.deepEqual(await reader.toolSummaries(paseo, agent.id), { byCommand: {}, prefixes: [] });
});

test("AGRT-07 in-place edits and transient invalid JSON refresh without directory changes", async (context) => {
  const { detail, report, inbox, message } = await family(context);
  const before = fs.statSync(inbox).mtimeMs;
  report("newer report");
  fs.utimesSync(message, 100, 100);
  assert.equal(fs.statSync(inbox).mtimeMs, before);
  assert.equal((await detail()).report, "newer report");
  fs.writeFileSync(message, "{");
  assert.equal((await detail()).report, null);
  report("recovered report");
  assert.equal((await detail()).report, "recovered report");
});

test("auto initial routing applies preemptive lowQuotaTarget on create and open", async (context) => {
  const { agent, run, service, fallback, writes } = runtime(context);
  service.state = async () => ({ defaultAccountId: AUTO_ACCOUNT_ID, resolvedDefaultAccountId: "first" });
  fallback.pickBest = async () => "first";
  fallback.lowQuotaTarget = async (id, model) => (id === "first" && model ? "second" : null);

  const created = await run("agent.create.before", {
    request: { config: { provider: "antigravity", model: "gemini-4-neon-high" }, metadata: {} },
  });
  assert.equal(created.metadata[ACCOUNT_METADATA_KEY], "second");

  // Also covers legacy/explicit AUTO_ACCOUNT_ID landing directly in agent.open.before (`needsAuto`).
  const opened = await run("agent.open.before", {
    request: {
      agentId: agent.id,
      provider: "antigravity",
      purpose: "interactive",
      reason: "create",
      metadata: { [ACCOUNT_METADATA_KEY]: AUTO_ACCOUNT_ID },
      env: {},
    },
  });
  assert.match(opened.env.ANTIGRAVITY_HOME, /second/);
  assert.equal(writes.some((patch) => patch[RUNTIME_ACCOUNT_METADATA_KEY]?.accountId === "second"), true);

  // When fallback is disabled, auto routing keeps pickBest without preemptive redirection.
  service.fallbackSettings = () => ({ enabled: false, retries: 0, strategy: "reset", preemptiveThreshold: 0.05 });
  const createdNoFallback = await run("agent.create.before", {
    request: { config: { provider: "antigravity", model: "gemini-4-neon-high" }, metadata: {} },
  });
  assert.equal(createdNoFallback.metadata[ACCOUNT_METADATA_KEY], "first");
});

test("agent.open.before refreshes target quota on real redirect while agent.create.before and history opens stay probe-free", async (context) => {
  const { agent, run, service, fallback } = runtime(context);
  const quotaCalls = [];
  service.quotaFor = async (id, maxAgeMs, options) => {
    quotaCalls.push({ id, maxAgeMs, options });
    return { status: "signed-in" };
  };
  service.state = async () => ({ defaultAccountId: AUTO_ACCOUNT_ID, resolvedDefaultAccountId: "first" });
  fallback.pickBest = async () => "first";
  fallback.lowQuotaTarget = async (id, model) => (id === "first" && model ? "second" : null);

  // Ordinary session creation relies on cached state + post-turn refresh and must not add extra probes.
  await run("agent.create.before", {
    request: { config: { provider: "antigravity", model: "gemini-4-neon-high" }, metadata: {} },
  });
  assert.deepEqual(quotaCalls, []);

  // Interactive open redirect on low-quota refreshes only the newly active target account with 2-minute dedup.
  fallback.healthOf = async () => null;
  fallback.redirectForOpen = async () => "second";
  await run("agent.open.before", {
    request: {
      agentId: agent.id,
      provider: "antigravity",
      purpose: "interactive",
      reason: "resume",
      metadata: { [ACCOUNT_METADATA_KEY]: "first" },
      env: {},
    },
  });
  assert.deepEqual(quotaCalls, [{ id: "second", maxAgeMs: 120_000, options: { skipPlan: true } }]);

  // History opens must not trigger background quota refreshes.
  quotaCalls.length = 0;
  fallback.healthOf = async () => "quota";
  await run("agent.open.before", {
    request: {
      agentId: agent.id,
      provider: "antigravity",
      purpose: "history",
      reason: "resume",
      metadata: { [ACCOUNT_METADATA_KEY]: "first" },
      env: {},
    },
  });
  assert.deepEqual(quotaCalls, []);
});

test("readTranscriptHead skips leading hook-injected SYSTEM_MESSAGE rows before delegation or USER_INPUT", async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-hook-head-"));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parentId = randomUUID();
  const sessionHook =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n[agy-fast startup snapshot]\n</SYSTEM_MESSAGE>";
  const preHook =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n<openviking-context/>\n</SYSTEM_MESSAGE>";
  assert.equal(isHookSystemMessage("SYSTEM_MESSAGE", sessionHook), true);
  assert.equal(isHookSystemMessage("SYSTEM_MESSAGE", preHook), true);
  assert.equal(
    isHookSystemMessage("SYSTEM_MESSAGE", `<SYSTEM_MESSAGE>[Message] sender=${parentId} content=真实任务</SYSTEM_MESSAGE>`),
    false,
  );

  const subPath = path.join(dir, "sub.jsonl");
  fs.writeFileSync(
    subPath,
    [
      JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", content: sessionHook }),
      JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", content: preHook }),
      JSON.stringify({
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T09:09:29Z sender=${parentId} content=你是独立只读代码审查专家\n</SYSTEM_MESSAGE>`,
      }),
    ].join("\n") + "\n",
  );
  const subHead = await readTranscriptHead(subPath);
  assert.deepEqual(subHead, {
    complete: true,
    type: "SYSTEM_MESSAGE",
    sender: parentId.toLowerCase(),
    isSubagent: true,
    isSwarmWorker: false,
  });

  const userPath = path.join(dir, "user.jsonl");
  fs.writeFileSync(
    userPath,
    [
      JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", content: sessionHook }),
      JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n检查一下\n</USER_REQUEST>" }),
    ].join("\n") + "\n",
  );
  const userHead = await readTranscriptHead(userPath);
  assert.equal(userHead.complete, true);
  assert.equal(userHead.type, "USER_INPUT");
  assert.equal(userHead.isSubagent, false);
});

test("SubagentReader skips hook-injected SYSTEM_MESSAGE rows when extracting task and detail entries", async (context) => {
  const { agent, paseo, root, child, reader, detail } = await family(context);
  const childLogs = path.join(reader.cliDir, "brain", child, ".system_generated", "logs");
  fs.mkdirSync(childLogs, { recursive: true });
  const hook0 =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n[agy-fast startup snapshot] Workspace: /repo\n</SYSTEM_MESSAGE>";
  const hook1 =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n<openviking-context>memory</openviking-context>\n</SYSTEM_MESSAGE>";
  fs.writeFileSync(
    path.join(childLogs, "transcript.jsonl"),
    [
      JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", content: hook0, created_at: "2026-12-14T09:09:28Z" }),
      JSON.stringify({
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T09:09:29Z sender=${root} content=你是 ZXNAS L3 独立只读代码审查专家\n</SYSTEM_MESSAGE>`,
        created_at: "2026-12-14T09:09:29Z",
      }),
      JSON.stringify({ step_index: 2, type: "SYSTEM_MESSAGE", content: hook1, created_at: "2026-12-14T09:09:30Z" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "审查完成", created_at: "2026-12-14T09:10:00Z" }),
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T09:16:39Z sender=${root} content=请做二轮复核\n</SYSTEM_MESSAGE>`,
        created_at: "2026-12-14T09:16:39Z",
      }),
    ].join("\n") + "\n",
  );

  reader.forget(agent.id);
  const listed = await reader.list(paseo, agent.id);
  assert.equal(listed.subagents.length, 1);
  assert.equal(listed.subagents[0].task, "你是 ZXNAS L3 独立只读代码审查专家");

  const full = await detail();
  const taskEntry = full.entries.find((entry) => entry.kind === "task");
  assert.equal(taskEntry?.text, "你是 ZXNAS L3 独立只读代码审查专家");
  assert.equal(
    full.entries.some((entry) => (entry.text ?? "").includes("SessionStart hook") || (entry.text ?? "").includes("PreInvocation hook")),
    false,
  );
  const followup = full.entries.find((entry) => entry.kind === "message");
  assert.equal(followup?.text, "请做二轮复核");
});
