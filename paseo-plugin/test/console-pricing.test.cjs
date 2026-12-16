"use strict";
require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const { pricingGetRpc, pricingUpdateRpc, pricingSyncRpc, pricingStateSchema } = require("../shared/pricing");
const { usageStatsRpc, usageDailyRpc, emptyUsageTotals } = require("../shared/usage");

let current;
const hooks = {
  useRef(value) {
    return current.slots[current.index++] ??= { current: value };
  },
  useState(initial) {
    const owner = current;
    const index = owner.index++;
    if (!(index in owner.slots)) {
      owner.slots[index] = typeof initial === "function" ? initial() : initial;
    }
    return [owner.slots[index], (next) => {
      const value = typeof next === "function" ? next(owner.slots[index]) : next;
      if (!Object.is(value, owner.slots[index])) owner.dirty = true;
      owner.slots[index] = value;
    }];
  },
  useMemo(factory, deps) {
    const slot = hooks.useRef(null);
    if (!slot.current || !deps || deps.some((dep, index) => !Object.is(dep, slot.current.deps[index]))) {
      slot.current = { deps, value: factory() };
    }
    return slot.current.value;
  },
  useCallback(callback, deps) {
    return hooks.useMemo(() => callback, deps);
  },
  useEffect(effect, deps) {
    const owner = current;
    const index = owner.index;
    hooks.useMemo(() => owner.effects.push(() => {
      owner.cleanup[index]?.();
      owner.cleanup[index] = effect();
    }), deps);
  },
};

let pricingAppActive = true;

function loadComponents() {
  const original = Module._load;
  const names = new Proxy({}, { get: (_, key) => key });
  const jsx = (type, props) => ({ type, props });
  const stubs = {
    react: hooks,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Platform: { OS: "web" }, useWindowDimensions: () => ({ width: 800 }),
      Text: "Text", View: "View", Pressable: "Pressable", TextInput: "TextInput", Modal: "Modal",
      ScrollView: "ScrollView", ActivityIndicator: "ActivityIndicator" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "./console-ui": names,
    "./console-heatmap": names,
    "./console-settings": names,
    "./dsh-plugins-guard": { PluginsBoundary: "Boundary", report() {} },
    "./dsh-plugins-page": names,
    "./app-active": { useAppActive: (enabled) => (enabled === undefined ? false : pricingAppActive) },
    "./use-locale": { useCurrentLocale: () => "en", useLocaleText: () => ({ console: { tabs: {} } }) },
  };
  Module._load = function (name, ...args) {
    return Object.hasOwn(stubs, name) ? stubs[name] : original.call(this, name, ...args);
  };
  try {
    const { DshConsoleScreen } = require("../client/console-screen");
    return {
      Screen: (props) => DshConsoleScreen(props).props.children.type(props),
      ...require("../client/console-pricing"),
      ...require("../client/console-usage"),
    };
  } finally {
    Module._load = original;
  }
}

const { Screen, ConsoleUsageTab, PricingDialog } = loadComponents();
const colors = new Proxy({}, { get: () => "#444444" });
const baseRates = { currency: "USD", input: 2, cached: 1, output: 4 };
const model = { key: "fixture", label: "Fixture", family: null, prefixes: [], synced: null,
  syncedProvider: null, reference: null, custom: baseRates, effective: baseRates, source: "override",
  seenLocally: true, note: null };
function pricing(extra = {}) {
  return pricingStateSchema.parse({
    version: 1, displayCurrency: "USD", usdToCnyRate: 7.2, models: [], overrides: {},
    hasCustomOverrides: false, readError: null, recoveredFromCorruption: false,
    corruptBackupPath: null, autoSync: true, sync: { source: "fixture", syncing: false,
      syncedAt: null, modelCount: 0, lastError: null, autoSync: true }, ...extra,
  });
}

function clientFixture() {
  const queue = [];
  return {
    queue,
    rpc(method, input) {
      return new Promise((resolve, reject) => queue.push({ method, input, resolve, reject }));
    },
    take(method) {
      const index = queue.findIndex((item) => item.method === method);
      assert.notEqual(index, -1, `Missing ${method.name}`);
      return queue.splice(index, 1)[0];
    },
  };
}

function mount(context, component, initial) {
  const owner = { slots: [], cleanup: [], effects: [] };
  const props = { colors, theme: { colors }, layout: {}, visible: true, ...initial };
  const unmount = () => owner.cleanup.splice(0).forEach((cleanup) => cleanup?.());
  context.after(unmount);
  const render = (changes) => {
    Object.assign(props, changes);
    for (let pass = 0; pass < 10; pass++) {
      current = owner;
      owner.index = 0;
      owner.dirty = false;
      const tree = component(props);
      owner.effects.splice(0).forEach((commit) => commit());
      if (!owner.dirty) return tree;
    }
    assert.fail("Render loop");
  };
  render();
  return Object.assign(render, { unmount });
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree?.props) return [];
  return [tree, ...nodes(tree.props.children), ...nodes(tree.props.action)];
}

function find(tree, match) {
  const node = nodes(tree).find(({ type, props }) => typeof match === "string"
    ? (type?.name ?? type) === match : match(props));
  assert.ok(node, `Missing ${match}`);
  return node;
}
const button = (tree, label) => find(tree, (props) => props.label === label).props;
const rate = (tree) => find(tree, (props) => props.accessibilityLabel === "USD → CNY rate").props;
const text = (tree) => nodes(tree).flatMap(({ props }) =>
  [props.title, props.children].filter((value) => typeof value === "string")).join(" ");
const currency = (tree) => find(tree, (props) => props.accessibilityLabel?.startsWith("Switch display")).props;
const autoSync = (tree) => find(tree, (props) => props.accessibilityRole === "switch").props;
const dialog = async (context, client, state) => {
  const render = mount(context, PricingDialog, { client });
  client.take(pricingGetRpc).resolve(state);
  await settle();
  render();
  return render;
};

function stats(displayCurrency, cost) {
  return { displayCurrency, bins: [], sparklines: {}, models: [model], providers: [],
    sessions: 1, totals: { ...emptyUsageTotals(), requests: 1, pricedRequests: 1, cost } };
}

test("incomplete usage snapshots disclose skipped logs until both queries recover", async (context) => {
  const client = clientFixture();
  const render = mount(context, ConsoleUsageTab, { client, displayCurrency: "USD" });
  const indexing = { active: false, done: 1, total: 1 };
  const incomplete = { directories: 1, staleFiles: 2, missingFiles: 3 };
  client.take(usageStatsRpc).resolve({ ...stats("USD", 20), indexing });
  client.take(usageDailyRpc).resolve({ displayCurrency: "USD", indexing: { ...indexing, incomplete } });
  await settle();
  assert.match(text(render()), /Incomplete usage data.*1.*2.*3/);
  render({ pricingRevision: 1 });
  client.take(usageStatsRpc).resolve({ ...stats("USD", 20), indexing: { ...indexing, incomplete } });
  client.take(usageDailyRpc).resolve({ displayCurrency: "USD", indexing });
  await settle();
  assert.match(text(render()), /Incomplete usage data.*1.*2.*3/);
  render({ pricingRevision: 2 });
  client.take(usageStatsRpc).resolve({ ...stats("USD", 20), indexing });
  client.take(usageDailyRpc).resolve({ displayCurrency: "USD", indexing });
  await settle();
  assert.doesNotMatch(text(render()), /Incomplete usage data/);
});

test("CTC-03 stats and daily keep their own currency through failures and out-of-order replies", async (context) => {
  const client = clientFixture();
  const render = mount(context, ConsoleUsageTab, { client, displayCurrency: "USD" });
  const check = (amount, unit, daily) => {
    const tree = render();
    assert.equal(button(tree, "Estimated cost").value, amount);
    assert.equal(find(tree, "MetricChart").props.currency, unit);
    assert.equal(find(tree, "ModelTable").props.currency, unit);
    assert.equal(find(tree, "ConsoleHeatmap").props.currency, daily);
  };
  client.take(usageStatsRpc).resolve(stats("USD", 10));
  client.take(usageDailyRpc).resolve({ displayCurrency: "USD" });
  await settle();
  check("$10.00", "USD", "USD");
  render({ displayCurrency: "CNY" });
  check("$10.00", "USD", "USD");
  client.take(usageDailyRpc).resolve({ displayCurrency: "CNY" });
  client.take(usageStatsRpc).reject(new Error("stats failed"));
  await settle();
  check("$10.00", "USD", "CNY");
  render({ pricingRevision: 1 });
  client.take(usageStatsRpc).resolve(stats("CNY", 72));
  const stale = client.take(usageDailyRpc);
  await settle();
  render({ displayCurrency: "USD" });
  check("¥72.00", "CNY", "CNY");
  client.take(usageStatsRpc).resolve(stats("USD", 10));
  client.take(usageDailyRpc).reject(new Error("daily failed"));
  await settle();
  stale.resolve({ displayCurrency: "USD" });
  await settle();
  check("$10.00", "USD", "CNY");
});

test("CTC-04 usage and settings share ordered saves, rollback and remount", async (context) => {
  const client = clientFixture();
  const screen = mount(context, Screen, { client, initialTab: "usage" });
  client.take(pricingGetRpc).resolve(pricing());
  await settle();
  const props = () => find(screen(), "ConsoleUsageTab").props;
  const usage = mount(context, ConsoleUsageTab, props());
  const toggle = () => currency(usage(props())).onPress();
  toggle();
  await settle();
  const first = client.take(pricingUpdateRpc);
  assert.equal(first.input.displayCurrency, "CNY");
  toggle();
  await settle();
  assert.equal(props().displayCurrency, "USD");
  assert.equal(client.queue.filter(({ method }) => method === pricingUpdateRpc).length, 0);
  first.resolve(pricing({ displayCurrency: "CNY" }));
  await settle();
  assert.equal(props().displayCurrency, "USD");
  const second = client.take(pricingUpdateRpc);
  assert.equal(second.input.displayCurrency, "USD");
  second.reject(new Error("write refused"));
  await settle();
  assert.match(currency(usage(props())).accessibilityLabel, /CNY/);
  assert.match(text(screen()) + text(usage(props())), /write refused/);
  usage.unmount();
  const fresh = mount(context, ConsoleUsageTab, props());
  assert.match(currency(fresh()).accessibilityLabel, /CNY/);
  find(screen(), (item) => item.testID === "dsh-console-tabs").props.onChange("settings");
  const slot = find(screen(), "ConsoleSettingsTab").props.pricing;
  assert.equal(slot.currency, "CNY");
  assert.equal(slot.saving, false);
});

test("CTC-07 initial read error blocks writes until retry returns persisted preferences", async (context) => {
  const client = clientFixture();
  const render = mount(context, Screen, { client, initialTab: "settings" });
  const slot = () => find(render(), "ConsoleSettingsTab").props.pricing;
  assert.equal(slot()?.onChangeCurrency, undefined);
  client.take(pricingGetRpc).reject(new Error("read refused"));
  await settle();
  assert.match(text(render()), /read refused/);
  assert.equal(slot()?.onChangeCurrency, undefined);
  assert.equal(slot()?.onChangeExchangeRate, undefined);
  button(render(), "Retry").onPress();
  client.take(pricingGetRpc).resolve(pricing({ usdToCnyRate: 7.6, displayCurrency: "CNY" }));
  await settle();
  assert.equal(slot().currency, "CNY");
  assert.equal(slot().usdToCnyRate, 7.6);
  assert.equal(typeof slot().onChangeCurrency, "function");
  assert.doesNotMatch(text(render()), /read refused|backup/i);
});

test("CTC-04 a remounted screen reads after the last save, including a rejected predecessor", async (context) => {
  const client = clientFixture();
  const screen = mount(context, Screen, { client, initialTab: "usage" });
  client.take(pricingGetRpc).resolve(pricing());
  await settle();
  const props = () => find(screen(), "ConsoleUsageTab").props;
  props().onCurrencyChange("CNY");
  const first = client.take(pricingUpdateRpc);
  props().onCurrencyChange("USD");
  first.reject(new Error("obsolete"));
  await settle();
  assert.doesNotMatch(text(screen()), /obsolete/);
  const latest = client.take(pricingUpdateRpc);
  assert.equal(latest.input.displayCurrency, "USD");
  screen.unmount();
  const remount = mount(context, Screen, { client, initialTab: "settings" });
  assert.equal(client.queue.length, 0);
  latest.resolve(pricing());
  await settle();
  client.take(pricingGetRpc).resolve(pricing());
  await settle();
  const slot = find(remount(), "ConsoleSettingsTab").props.pricing;
  assert.equal(slot.currency, "USD");
  const save = slot.onChangeCurrency("CNY");
  client.take(pricingUpdateRpc).reject(new Error("settings refused"));
  await save;
  assert.equal(find(remount(), "ConsoleSettingsTab").props.pricing.currency, "USD");
  assert.match(text(remount()), /settings refused/);
});

for (const backup of [null, "/fixture/config.corrupt"]) {
  test(`CTC-10 settings and dialog disclose recovery with backup ${backup}`, async (context) => {
    const client = clientFixture();
    const state = pricing({ readError: "invalid JSON", recoveredFromCorruption: true, corruptBackupPath: backup });
    const screen = mount(context, Screen, { client, initialTab: "settings" });
    client.take(pricingGetRpc).resolve(state);
    const modal = await dialog(context, client, state);
    for (const tree of [screen(), modal()]) {
      assert.match(text(tree), /invalid JSON/);
      assert.match(text(tree), backup ? /\/fixture\/config\.corrupt/ : /no backup|backup failed/i);
    }
    assert.equal(Boolean(find(screen(), "ConsoleSettingsTab").props.pricing?.onChangeCurrency), !!backup);
    assert.equal(rate(modal()).editable, !!backup);
    assert.equal(autoSync(modal()).disabled, !backup);
    assert.equal(button(modal(), "Close").disabled, false);
  });
}

test("CTC-09 refresh owns its spinner independently of saves and reopened dialogs", async (context) => {
  const client = clientFixture();
  const render = await dialog(context, client, pricing());
  const refresh = () => button(render(), "Refresh");
  refresh().onPress();
  const old = client.take(pricingGetRpc);
  autoSync(render()).onPress();
  await settle();
  client.take(pricingUpdateRpc).resolve(pricing({ autoSync: false }));
  await settle();
  old.resolve(pricing());
  await settle();
  assert.equal(autoSync(render()).accessibilityState.checked, false);
  assert.equal(refresh().disabled, false);
  refresh().onPress();
  const previous = client.take(pricingGetRpc);
  render({ visible: false });
  render({ visible: true });
  previous.reject(new Error("stale error"));
  await settle();
  assert.equal(refresh().disabled, true);
  assert.doesNotMatch(text(render()), /stale error/);
  client.take(pricingGetRpc).resolve(pricing());
  await settle();
  assert.equal(refresh().disabled, false);
});

function editRow(context, render) {
  const row = () => find(render(), "PricingModelRowCard");
  if (!row().props.expanded) row().props.onToggle();
  const card = mount(context, row().type, row().props);
  const editor = () => find(card(row().props), "RateFieldsEditor");
  const fields = mount(context, editor().type, editor().props);
  return {
    card: () => card(row().props),
    editor: () => editor().props,
    fields: () => fields(editor().props),
    expand: () => row().props.onToggle(),
  };
}

test("P2-23 clicking an unpriced Antigravity variant saves only its own price across reload", async (context) => {
  const fs = require("node:fs");
  const { PricingStore, registerPricingRpc } = require("../server/pricing");
  const { UsageStatsEngine } = require("../server/usage-stats");
  const { ANTIGRAVITY_DEFAULT_PRICING, resolvePricingKey } = require("../shared/antigravity/pricing-defaults");
  const dshHome = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "pricing-click-"));
  context.after(() => fs.rmSync(dshHome, { recursive: true, force: true }));
  const base = ANTIGRAVITY_DEFAULT_PRICING[0];
  const key = `${base.key}-unlisted`;
  const now = Date.now();
  const records = [`${base.key} (Unlisted)`, `${base.key}-max`].map((modelId, index) => ({
    modelId, label: base.label, pricingKey: resolvePricingKey(modelId), conversationId: `fixture-${index}`,
    at: now - 1000, input: 1_000_000, cached: 0, output: 0, isSubagent: false, accountId: null,
  }));
  const store = new PricingStore({ dshHome });
  const estimates = [];
  const engine = new UsageStatsEngine({ dshHome, now: () => now, pricer: store, antigravityStats: {
    async allRecords() { return records; },
    async seenPricingModels() { return new Map(records.map((record) => [record.pricingKey, record.label])); },
    weeklyEstimates(account, price) {
      for (const record of records) estimates.push(price(record.modelId, record.input, 0, 0, record.at));
      return [];
    },
  } });
  context.after(() => engine.dispose());
  const handlers = new Map();
  context.after(registerPricingRpc({ handle(method, handler) { handlers.set(method, handler); } }, store,
    { getSeenModels: () => engine.seenPricingModels() }));
  const client = clientFixture();
  const serve = async (method) => {
    const request = client.take(method);
    const state = method.output.parse(await handlers.get(method)(method.input.parse(request.input), {}));
    request.resolve(state);
    await settle();
    return state;
  };
  const checkCosts = async (input) => {
    const snapshot = await engine.stats({ range: "weekly" });
    assert.equal(snapshot.models.length, 2);
    const variant = snapshot.models.find((row) => row.pricingKey === key);
    assert.equal(variant.priced, input === null ? "none" : "full");
    assert.equal(variant.cost, input ?? 0);
    assert.equal(snapshot.models.find((row) => row.pricingKey === base.key).cost, base.rates.input);
    assert.equal((await engine.daily({ model: variant.id })).summary.totalCost, input);
    assert.deepEqual(estimates.splice(0), [input === null ? null : { cost: input, priced: true },
      { cost: base.rates.input, priced: true }]);
    return snapshot;
  };
  let focusModel;
  const screen = mount(context, ConsoleUsageTab, { client, displayCurrency: "USD",
    onOpenPricing: (value) => { focusModel = value; } });
  client.take(usageStatsRpc).resolve(await checkCosts(null));
  client.take(usageDailyRpc).resolve(await engine.daily());
  await settle();
  const table = find(screen(), "ModelTable");
  const cells = mount(context, table.type, table.props);
  find(cells(), (props) => props.accessibilityLabel?.startsWith("Edit pricing for ") &&
    props.accessibilityLabel.includes(key)).props.onPress({});
  assert.equal(focusModel, key);
  const render = mount(context, PricingDialog, { client, focusModel });
  await serve(pricingGetRpc);
  const focused = () => find(render(), (props) => props.focused && props.row).props.row;
  assert.equal(focused().key, key);
  assert.equal(focused().effective, null);
  const row = editRow(context, render);
  assert.equal(row.editor().draft.input, "");
  row.editor().onChange({ ...row.editor().draft, input: "17", cached: "1", output: "23" });
  button(row.card(), "Save").onPress();
  await settle();
  const saved = await serve(pricingUpdateRpc);
  assert.deepEqual(saved.overrides, { [key]: { currency: "USD", input: 17, cached: 1, output: 23 } });
  assert.deepEqual((await store.reload()).overrides, saved.overrides);
  await checkCosts(17);
  render({ visible: false });
  render({ visible: true });
  await serve(pricingGetRpc);
  assert.equal(focused().key, key);
  assert.equal(editRow(context, render).editor().draft.input, "17");
});

test("P2-23 a missing usage key never redirects edits to a shorter catalog key", async (context) => {
  const client = clientFixture();
  const focusModel = `${model.key}-preview`;
  const render = mount(context, PricingDialog, { client, focusModel });
  client.take(pricingGetRpc).resolve(pricing({ models: [{ ...model, custom: null, synced: baseRates,
    syncedProvider: "fixture-provider", source: "synced" }] }));
  await settle();
  const focused = find(render(), (props) => props.focused && props.row).props;
  assert.equal(focused.row.key, focusModel);
  assert.equal(focused.row.effective, null);
  const saving = focused.onSave(baseRates);
  await settle();
  const update = client.take(pricingUpdateRpc);
  assert.deepEqual(update.input, { key: focusModel, rates: baseRates });
  update.resolve(pricing({ models: [{ ...model, key: focusModel }], overrides: { [focusModel]: baseRates } }));
  await saving;
});

test("CTC-05 row and exchange drafts survive unrelated writes and refresh, reset only after success or cancel", async (context) => {
  const client = clientFixture();
  const state = pricing({ models: [model] });
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  rate(render()).onChangeText("7.9");
  row.editor().onChange({ ...row.editor().draft, input: "8" });
  autoSync(render()).onPress();
  await settle();
  client.take(pricingUpdateRpc).resolve({ ...state, autoSync: false });
  await settle();
  assert.equal(rate(render()).value, "7.9");
  find(render(), (props) => props.value === "USD" && props.options).props.onChange("CNY");
  await settle();
  const changed = { ...state, displayCurrency: "CNY", usdToCnyRate: 7.4,
    models: [{ ...model, effective: { ...baseRates, input: 3 } }] };
  client.take(pricingUpdateRpc).resolve(changed);
  await settle();
  button(render(), "Refresh").onPress();
  client.take(pricingGetRpc).resolve(changed);
  await settle();
  assert.equal(row.editor().draft.input, "8");
  assert.equal(row.editor().draft.currency, "USD");
  assert.equal(rate(render()).value, "7.9");
  button(row.card(), "Save").onPress();
  await settle();
  client.take(pricingUpdateRpc).reject(new Error("row refused"));
  await settle();
  assert.equal(row.editor().draft.input, "8");
  button(row.card(), "Cancel").onPress();
  row.expand();
  assert.equal(row.editor().draft.input, "3");
  button(render(), "Save rate").onPress();
  await settle();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input, { usdToCnyRate: 7.9 });
  save.resolve({ ...changed, usdToCnyRate: 7.9 });
  await settle();
  button(render(), "Refresh").onPress();
  client.take(pricingGetRpc).resolve(changed);
  await settle();
  assert.equal(rate(render()).value, "7.4");
});

test("CTC-06 an unknown long tier stays blank and cannot save invented prices", async (context) => {
  const client = clientFixture();
  const render = await dialog(context, client, pricing({ models: [model] }));
  const row = editRow(context, render);
  find(row.fields(), (props) => props.accessibilityRole === "checkbox").props.onPress();
  const draft = row.editor().draft;
  assert.ok(draft.hasLongTier);
  assert.deepEqual([draft.longInput, draft.longCached, draft.longCacheWrite, draft.longOutput], ["", "", "", ""]);
  assert.match(text(row.fields()), /enter.*tier/i);
  button(row.card(), "Save").onPress();
  await settle();
  assert.equal(client.queue.length, 0);
});

test("CTC-06 known tier discloses its reference and saves exact prices", async (context) => {
  const client = clientFixture();
  const rates = { ...baseRates, longInput: 5, longOutput: 8, longCached: 0, longContextThreshold: 5000 };
  const known = { ...model, source: "reference", custom: null, reference: rates, effective: rates };
  const state = pricing({ models: [known] });
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  assert.match(text(row.fields()), /Built-in/);
  button(row.card(), "Save").onPress();
  await settle();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input, { key: model.key, rates });
  save.resolve(state);
  await settle();
});

function tierFixture(count = 2) {
  const tiers = [
    { threshold: 5000, input: 5, output: 8, cached: 0 },
    { threshold: 9000, input: 9, output: 14, cached: 3, cacheWrite: 1 },
  ].slice(0, count);
  const rates = { ...baseRates, contextTiers: tiers, longContextThreshold: 5000, longInput: 5, longOutput: 8, longCached: 0 };
  const synced = { ...model, source: "synced", custom: null, synced: rates, effective: rates };
  const state = pricing({ models: [synced] });
  return { tiers, synced, state };
}

const tierSwitch = (tree) => find(tree, (props) => props.accessibilityRole === "checkbox").props;
const rateCurrency = (tree) => find(tree, "SegmentedControl").props;

test("P2-1 only active hidden tiers lock currency, and cancel restores the original draft", async (context) => {
  const client = clientFixture();
  const { state, tiers } = tierFixture();
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  const original = row.editor().draft;
  const control = () => rateCurrency(row.fields());
  assert.ok(control().options.every((option) => option.disabled));
  control().onChange("CNY");
  assert.deepEqual(row.editor().draft, original);
  tierSwitch(row.fields()).onPress();
  assert.ok(control().options.every((option) => !option.disabled));
  tierSwitch(row.fields()).onPress();
  assert.deepEqual(row.editor().draft, original);
  tierSwitch(row.fields()).onPress();
  control().onChange("CNY");
  tierSwitch(row.fields()).onPress();
  const changed = row.editor().draft;
  assert.equal(changed.currency, "CNY");
  assert.equal(changed.hasLongTier, true);
  assert.equal(changed.contextTiers, undefined);
  assert.equal(changed.tierSource, undefined);
  assert.deepEqual([changed.longInput, changed.longCached, changed.longOutput, changed.longCacheWrite], ["", "", "", ""]);
  button(row.card(), "Save").onPress();
  assert.equal(client.queue.length, 0);
  button(row.card(), "Cancel").onPress();
  row.expand();
  assert.deepEqual(row.editor().draft, original);
  assert.deepEqual(row.editor().draft.contextTiers, tiers);
});

test("P2-1 disabled tiers save converted base prices only and preserve the draft on rejection", async (context) => {
  const client = clientFixture();
  const { state } = tierFixture();
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  tierSwitch(row.fields()).onPress();
  rateCurrency(row.fields()).onChange("CNY");
  button(row.card(), "Save").onPress();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input.rates, { currency: "CNY", input: 14.4, cached: 7.2, output: 28.8 });
  assert.ok(rateCurrency(row.fields()).options.every((option) => option.disabled));
  save.reject(new Error("fixture refused"));
  await settle();
  assert.equal(row.editor().draft.currency, "CNY");
  assert.equal(row.editor().draft.hasLongTier, false);
  button(row.card(), "Save").onPress();
  const retry = client.take(pricingUpdateRpc);
  assert.deepEqual(retry.input, save.input);
  retry.resolve(pricing({ models: [{ ...model, custom: retry.input.rates, effective: retry.input.rates }] }));
  await settle();
  row.expand();
  assert.equal(rateCurrency(row.fields()).value, "CNY");
  assert.equal(row.editor().draft.contextTiers, undefined);
});

test("P2-1 a single tier switches currency and saves matching legacy and array prices", async (context) => {
  const client = clientFixture();
  const { state } = tierFixture(1);
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  const control = rateCurrency(row.fields());
  assert.ok(control.options.every((option) => !option.disabled));
  control.onChange("CNY");
  button(row.card(), "Save").onPress();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input.rates, {
    currency: "CNY", input: 14.4, cached: 7.2, output: 28.8,
    longContextThreshold: 5000, longInput: 36, longCached: 0, longOutput: 57.6,
    contextTiers: [{ threshold: 5000, input: 36, cached: 0, output: 57.6 }],
  });
  save.resolve(state);
  await settle();
});

test("P2-1 rapid changes in one render use the latest tier and currency draft", async (context) => {
  const client = clientFixture();
  const { state } = tierFixture();
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  tierSwitch(row.fields()).onPress();
  const fields = row.fields();
  const control = rateCurrency(fields);
  control.onChange("CNY");
  control.onChange("USD");
  control.onChange("CNY");
  tierSwitch(fields).onPress();
  const draft = row.editor().draft;
  assert.equal(draft.currency, "CNY");
  assert.equal(draft.input, "14.4");
  assert.equal(draft.hasLongTier, true);
  assert.equal(draft.longInput, "");
  assert.equal(draft.contextTiers, undefined);
  row.editor().onChange({ ...draft, longThreshold: "1000", longInput: "12", longCached: "0", longOutput: "13" });
  button(row.card(), "Save").onPress();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input.rates, { currency: "CNY", input: 14.4, cached: 7.2, output: 28.8,
    longContextThreshold: 1000, longInput: 12, longCached: 0, longOutput: 13 });
  save.resolve(state);
  await settle();
});

test("CTC-05/06 synced tier edits preserve later tiers and successful save releases the draft", async (context) => {
  const client = clientFixture();
  const { tiers, synced, state } = tierFixture();
  const render = await dialog(context, client, state);
  const row = editRow(context, render);
  assert.match(text(row.fields()), /Synced/);
  row.editor().onChange({ ...row.editor().draft, longInput: "6" });
  rate(render()).onChangeText("7.8");
  button(render(), "Sync Official Prices").onPress();
  client.take(pricingSyncRpc).resolve(state);
  await settle();
  assert.equal(rate(render()).value, "7.8");
  assert.equal(row.editor().draft.longInput, "6");
  button(row.card(), "Save").onPress();
  const save = client.take(pricingUpdateRpc);
  assert.deepEqual(save.input.rates.contextTiers, [{ ...tiers[0], input: 6 }, tiers[1]]);
  assert.equal(save.input.rates.longInput, 6);
  save.resolve({ ...state, models: [{ ...synced, effective: save.input.rates }] });
  await settle();
  button(render(), "Refresh").onPress();
  client.take(pricingGetRpc).resolve(state);
  await settle();
  row.expand();
  assert.equal(row.editor().draft.longInput, "5");
  assert.equal(rate(render()).value, "7.8");
  button(render(), "Cancel").onPress();
  assert.equal(rate(render()).value, "7.2");
});

test("CTC-09 polling waits for an active refresh, then observes background sync completion", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const client = clientFixture();
  const state = pricing();
  const syncing = { ...state, sync: { ...state.sync, syncing: true } };
  const render = await dialog(context, client, syncing);
  button(render(), "Refresh").onPress();
  const refresh = client.take(pricingGetRpc);
  context.mock.timers.tick(1500);
  assert.equal(client.queue.length, 0);
  refresh.resolve(syncing);
  await settle();
  assert.equal(button(render(), "Refresh").loading, false);
  context.mock.timers.tick(1500);
  client.take(pricingGetRpc).resolve({ ...state, usdToCnyRate: 7.4 });
  await settle();
  assert.equal(rate(render()).value, "7.4");
  assert.equal(autoSync(render()).disabled, false);
});

test("CTC-05/09 a background poll cannot supersede manual refresh or erase a draft", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const client = clientFixture();
  const state = pricing();
  const render = await dialog(context, client, { ...state, sync: { ...state.sync, syncing: true } });
  rate(render()).onChangeText("7.9");
  context.mock.timers.tick(1500);
  const poll = client.take(pricingGetRpc);
  button(render(), "Refresh").onPress();
  const refresh = client.take(pricingGetRpc);
  poll.resolve(state);
  await settle();
  assert.equal(button(render(), "Refresh").loading, true);
  refresh.resolve({ ...state, displayCurrency: "CNY" });
  await settle();
  assert.equal(button(render(), "Refresh").disabled, false);
  assert.equal(rate(render()).value, "7.9");
  assert.ok(find(render(), (props) => props.value === "CNY" && props.options));
});

for (const mode of ["empty", "filtered", "populated"]) {
  test(`CTC-11 refresh error survives ${mode} list and clears on retry`, async (context) => {
    const client = clientFixture();
    const state = pricing({ models: mode === "empty" ? [] : [model] });
    const render = await dialog(context, client, state);
    if (mode === "filtered") find(render(), (item) => item.placeholder?.startsWith("Filter")).props.onChangeText("absent");
    assert.equal(nodes(render()).some(({ type }) => type.name === "PricingModelRowCard"), mode === "populated");
    button(render(), "Refresh").onPress();
    client.take(pricingGetRpc).reject(new Error("refresh refused"));
    await settle();
    assert.match(text(render()), /refresh refused/);
    button(render(), "Refresh").onPress();
    client.take(pricingGetRpc).resolve(state);
    await settle();
    assert.doesNotMatch(text(render()), /refresh refused/);
  });
}

test("CTC-12 backgrounding pauses 1.5s sync polling immediately and foregrounding resumes it", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  pricingAppActive = true;
  context.after(() => {
    pricingAppActive = true;
  });
  const client = clientFixture();
  const state = pricing();
  const syncing = { ...state, sync: { ...state.sync, syncing: true } };
  const render = await dialog(context, client, syncing);

  // Switch app to background -> pending 1.5s timer is cleared and no RPC fires.
  pricingAppActive = false;
  render();
  context.mock.timers.tick(6000);
  assert.equal(client.queue.length, 0, "no background sync poll while app is inactive");

  // Return to foreground -> polling resumes and observes completion.
  pricingAppActive = true;
  render();
  context.mock.timers.tick(1500);
  client.take(pricingGetRpc).resolve({ ...state, usdToCnyRate: 7.6 });
  await settle();
  assert.equal(rate(render()).value, "7.6");
});
