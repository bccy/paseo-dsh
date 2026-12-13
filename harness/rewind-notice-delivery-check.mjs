/**
 * Does a rewind report actually reach the user's timeline — deterministically?
 *
 * The old implementation sent a `session.notice` after a guessed 300 ms delay,
 * because the host holds a foreground run lock for the whole rewind
 * (`AgentManager.rewind`: `createPendingRun` before the provider call,
 * `settleForegroundRun` in the `finally`) and `enqueueSessionEvent` stages (then
 * `clearRun` deletes) every provider event sent meanwhile. A real rewind took
 * 1128 ms once (daemon log), so the report was silently dropped.
 *
 * The fix appends a **plugin timeline row** instead
 * (`paseo.agents.ref(agentId).timeline.append`): the daemon's
 * `appendTimelineItem` records and dispatches directly, bypassing the run lock,
 * and the row is not part of the provider history a rebuild replays.
 *
 * This file drives the real `PluginAgentClientRegistry`, `AgentManager` and
 * `agent-run-state` from the installed host, with the plugin's own compiled
 * provider connected to them, `harness/fake-dsh-bridge.mjs` underneath as the
 * `dsh` runtime, and the installed Paseo client API over a local transport.
 * One process, no daemon, no model. It asserts:
 *
 *   1. a rewind report lands in the daemon's timeline store exactly once, with
 *      the copy the shared table produces;
 *   2. conversation/`both` reports land **after** the host dispatched
 *      `agent.timeline.rewind` (legacy clients get `agent.timeline.replacement`)
 *      for the committed retirement of the withdrawn rows;
 *   3. the same holds on a slow host (a 2 s snapshot write and a 5 s timeline
 *      retirement — both far past the old 300 ms guess);
 *   4. the row is **not** in the provider history, so a later conversation
 *      rewind cannot resurrect it (the old notice path accumulated old rows);
 *   5. a rewind that happens before the plugin process captured the Paseo API
 *      handle is queued and appended on capture, not dropped — and the arm RPC
 *      the client bundle calls prevents that state;
 *   6. the canary is unchanged: still emitted before the receipt;
 *   7. the mechanism, with the plugin out of the picture: a `session.notice`
 *      injected in the same turn as the receipt is dropped by the host, while
 *      the appended row survives — the pair that explains why the row is not a
 *      notice.
 *   8. a handle captured **between** arming the report and delivering it still
 *      builds the replacement subscription: no report row is appended before the
 *      replacement (the probe that used to append blind, `race-capture`);
 *   9. a host whose rebuild finishes **after** the replacement timeout gets its
 *      appended row wiped and the verification appends it again — the repair
 *      branch used to be unexercised (`degrade-wipe`);
 *  10. when the append itself fails, the fallback notice carries the degraded
 *      marker in its description, so the client's legacy-row filter cannot hide
 *      it (the fallback's title is still the report copy).
 *
 * Run (from the repo root):
 *   node harness/rewind-notice-delivery-check.mjs [compiled-plugin-dir]
 *
 * Without an argument the plugin is compiled into `paseo-plugin/.dbg-p17-delivery`
 * by `harness/plugin-build.cjs`; `PASEO_CLI_ROOT` overrides the host location.
 * The file re-executes itself twice with
 * `DSH_PASEO_REWIND_REPLACEMENT_TIMEOUT_MS` set short: `--degraded` drives the
 * "replacement never arrives" path and `--degraded-late` the "rebuild finishes
 * after the timeout" path, without waiting out the real bound.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { resolvePluginBuild } = require(join(here, "plugin-build.cjs"));

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition === true) {
    passed += 1;
    console.log(`  PASS  ${label}${detail === undefined ? "" : `  — ${detail}`}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail === undefined ? "" : `  — ${detail}`}`);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// CLI: `[compiled-plugin-dir]` for the normal run, `--degraded` for the child
// process that models a host which never dispatches a replacement, and
// `--degraded-late` for a host whose rebuild finishes after the replacement
// timeout (the row is appended first and then wiped — the repair path).
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const lateReplacement = args.includes("--degraded-late");
const degraded = args.includes("--degraded") || lateReplacement;
const buildArg = args.find((value) => !value.startsWith("--"));

// ---------------------------------------------------------------------------
// The `dsh` underneath the plugin: the scripted fake bridge, in `multi` mode so
// each prompt produces real timeline rows. The plugin is required *after* these are
// set: it reads `DSH_BINARY` and pins its display locale at module load, exactly
// like the daemon's process.
// ---------------------------------------------------------------------------
const fakeBridge = join(here, "fake-dsh-bridge.mjs");
process.env.DSH_BINARY = fakeBridge;
delete process.env.DSH_FAKE_MODE_FILE;
process.env.DSH_FAKE_MODE = "multi";
process.env.DSH_PASEO_LANG = "zh-CN";
// Never touch the user's live profile: loading the plugin calls
// `ensurePaseoProfile()`, which rewrites `$DSH_HOME/profiles/<name>`.
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rewind-append-"));
process.on("exit", () => {
  try {
    fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

/** Minimal `which`, same reasoning as the retired `host-contract-sim.mjs`: no shell, no alias. */
function whichSync(name) {
  const separator = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(separator)) {
    if (dir === "") continue;
    try {
      if (fs.readFileSync(join(dir, name)).length >= 0) return join(dir, name);
    } catch {
      /* not here */
    }
  }
  return null;
}

/** The installed Paseo CLI's package root (`PASEO_CLI_ROOT` wins). */
function resolvePaseoCliRoot() {
  const fromEnv = process.env.PASEO_CLI_ROOT;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  for (const name of ["paseo", "paseo.cmd", "paseo.ps1"]) {
    const found = whichSync(name);
    if (found === null) continue;
    let real;
    try {
      real = fs.realpathSync(found);
    } catch {
      continue;
    }
    const candidate = dirname(dirname(real));
    try {
      if (fs.readFileSync(join(candidate, "node_modules", "@getpaseo", "server", "package.json")).length > 0) {
        return candidate;
      }
    } catch {
      /* not the CLI package root */
    }
  }
  return null;
}

const cliRoot = resolvePaseoCliRoot();
if (cliRoot === null) {
  console.error("cannot locate the Paseo host: set PASEO_CLI_ROOT");
  process.exit(2);
}
const hostAgentDir = join(cliRoot, "node_modules", "@getpaseo", "server", "dist", "server", "server", "agent");

const buildDir = resolvePluginBuild(buildArg, ".dbg-p17-delivery");
console.log(`plugin build: ${buildDir}`);
console.log(`host:         ${hostAgentDir}`);

// Loaded lazily so a build **without** the append module (the pre-fix code this
// check must be red on) reports the missing mechanism as failures instead of
// dying before the behavioural assertions run.
//
// The replacement timeout is read once, when that module loads. The parent
// process drives the degraded modes through `spawnSync` with a short value, but
// the same modes are runnable from a shell (`node … --degraded`) — there the
// variable is absent, the module falls back to the production 10 s bound, and
// every degraded assertion that waits seconds times out. Default it here, before
// the module loads, so both entry points exercise the same degraded window.
if (degraded && process.env.DSH_PASEO_REWIND_REPLACEMENT_TIMEOUT_MS === undefined) {
  process.env.DSH_PASEO_REWIND_REPLACEMENT_TIMEOUT_MS = "300";
}
let appendModule;
try {
  appendModule = require(join(buildDir, "server", "rewind-notice-append.js"));
} catch (error) {
  appendModule = {
    hasPaseoHandle: () => false,
    REWIND_REPLACEMENT_TIMEOUT_MS: 0,
    missing: error instanceof Error ? error.message : String(error),
  };
  console.log(`  note  server/rewind-notice-append.js is missing (${appendModule.missing})`);
}
const { rewindSuccessText, rewindNoticeTone, REWIND_NOTICE_KIND, REWIND_NOTICE_ITEM_ID } =
  require(join(buildDir, "shared", "rewind-notice.js"));
const { isLegacyRewindNotice } = require(join(buildDir, "client", "rewind-notice-data.js"));
const { UI } = require(join(buildDir, "server", "locale.js"));
const FILES_REPORT = rewindSuccessText(UI.rewind, "files", undefined);
const CONVERSATION_REPORT = rewindSuccessText(UI.rewind, "conversation", undefined);
const BOTH_REPORT = rewindSuccessText(UI.rewind, "both", undefined);
const CANARY_PREFIX = "撤回已生效";
const PLUGIN_ID = "dsh-paseo";
/** How the host joins a notice's title and description into the timeline item. */
function joinedNotice(title, description) {
  return [title, description].filter((part) => typeof part === "string" && part !== "").join("\n");
}

// ---------------------------------------------------------------------------
// The plugin, registered into the host's own registry. The fake server object
// captures the RPC handlers and lifecycle hooks the plugin registers: the
// hooks are how the real host hands the plugin its Paseo API handle, so the
// check drives them to model a captured handle.
// ---------------------------------------------------------------------------
const plugin = require(join(buildDir, "index.server.js")).default;
const rpcHandlers = new Map();
const hookHandlers = new Map();
let registration;
let beforeRegistered = false;
plugin({
  handle(contract, handler) {
    rpcHandlers.set(contract.name, handler);
  },
  registerProvider(candidate) {
    registration = candidate;
  },
  registerSettings() {},
  addHook(name, handler) {
    hookHandlers.set(name, handler);
    return () => hookHandlers.delete(name);
  },
  before() {
    beforeRegistered = true;
    return () => {};
  },
});
if (registration === undefined) {
  console.error("the plugin registered no provider");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// In-process transport for the installed client's timeline API.
// ---------------------------------------------------------------------------
const emitted = [];
const appends = [];
const retirements = [];
const subscriptions = new Set();
const refetches = [];
let subscribes = 0;
let legacyClient = false;
/** Number of timeline appends the fake Paseo refuses (drives the fallback path). */
let failAppends = 0;
/** Set by the mechanism scenario: inject a notice in the receipt's own turn. */
let probeMode = false;
let connectionListener;

/** False in the degraded child: the host dispatches, the subscription never sees it. */
const deliverRetirements = !degraded || lateReplacement;
let injectedNotices = 0;

const hostSession = join(hostAgentDir, "..", "session.js");
const { Session } = await import(pathToFileURL(hostSession).href);
const clientEntry = createRequire(hostSession).resolve("@getpaseo/client");
const { createPaseoApi } = await import(pathToFileURL(clientEntry).href);
const { DEFAULT_CLIENT_CAPABILITIES } = await import(pathToFileURL(join(dirname(clientEntry), "connection", "index.js")).href);
const { CLIENT_CAPS } = await import(pathToFileURL(createRequire(hostSession).resolve("@getpaseo/protocol/client-capabilities")).href);

function makePaseo(manager) {
  function dispatch(message) {
    for (const subscription of subscriptions) {
      if (subscription.agentId === message.payload.agentId) subscription.handler(message);
    }
  }
  const transport = {
    agentManager: manager,
    clientSources: new Map(),
    appliesRewinds: Session.prototype.appliesRewinds,
    supports(capability) {
      if (legacyClient && capability === CLIENT_CAPS.timelineRewindOperations) return false;
      return DEFAULT_CLIENT_CAPABILITIES[capability] === true;
    },
    emit(message) {
      retirements.push({ ...message.payload, type: message.type, at: performance.now() });
      if (deliverRetirements) dispatch(message);
    },
  };
  manager.subscribe((event) => {
    if (event.type === "timeline_retirement") {
      void Session.prototype.deliverTimelineRetirement.call(transport, event);
    } else if (event.type === "agent_stream" && event.event?.type === "timeline") {
      dispatch({ type: "agent_stream", payload: event });
    }
  });
  return createPaseoApi({
    getLastServerInfoMessage: () => null,
    async appendAgentTimelineItem(agentId, item) {
      if (failAppends > 0) {
        failAppends -= 1;
        throw new Error("p17: the timeline append failed on purpose");
      }
      const at = performance.now();
      const result = await manager.appendTimelineItem(agentId, { ...item, pluginId: PLUGIN_ID });
      appends.push({ agentId, item, at, result });
      return result;
    },
    async fetchAgentTimeline(agentId, options) {
      const { rows, ...page } = await manager.fetchTimeline(agentId, options);
      refetches.push(rows);
      return { ...page, entries: rows };
    },
    subscribeAgentTimeline(agentId, handler) {
      subscribes += 1;
      const subscription = { agentId, handler };
      subscriptions.add(subscription);
      const unsubscribe = () => subscriptions.delete(subscription);
      unsubscribe.ready = Promise.resolve();
      unsubscribe.subscriptionId = "sim";
      unsubscribe.release = async () => unsubscribe();
      return unsubscribe;
    },
  });
}

/**
 * The plugin's provider registration, wrapped so the check can timestamp every
 * provider event (the canary order, the receipt) and, in the mechanism scenario,
 * inject a notice in the receipt's own turn.
 */
const wrappedRegistration = {
  ...registration,
  async connect(request) {
    const connection = await registration.connect(request);
    const originalOnEvent = connection.onEvent.bind(connection);
    const originalSend = connection.send.bind(connection);
    connection.onEvent = (listener) => {
      connectionListener = listener;
      return originalOnEvent((event) => {
        emitted.push({ at: Date.now(), event });
        listener(event);
      });
    };
    connection.send = async (input) => {
      const result = await originalSend(input);
      if (probeMode && input?.type === "session.revert" && connectionListener !== undefined) {
        injectedNotices += 1;
        connectionListener({
          type: "session.notice",
          sessionId: input.sessionId,
          notice: { id: "p17-immediate", severity: "info", title: "p17-immediate-probe" },
        });
      }
      return result;
    };
    return connection;
  },
};

const logger = {
  child() {
    return logger;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const { PluginAgentClientRegistry } = await import(pathToFileURL(join(hostAgentDir, "plugin-provider.js")).href);
const { AgentManager } = await import(pathToFileURL(join(hostAgentDir, "agent-manager.js")).href);

const registry = new PluginAgentClientRegistry(logger);
registry.replace([wrappedRegistration]);

/** Snapshot write delay; the slow-host scenario raises it. */
let snapshotWriteMs = 3;
const storage = {
  async get() {
    return null;
  },
  async list() {
    return [];
  },
  async upsert() {},
  async applySnapshot() {
    await sleep(snapshotWriteMs);
  },
};

const manager = new AgentManager({
  logger,
  clients: registry.clients(),
  providerDefinitions: registry.definitions(),
  registry: storage,
});
const paseo = makePaseo(manager);

function isReport(row) {
  return row.item.type === "plugin" && row.item.kind === REWIND_NOTICE_KIND && row.item.pluginId === PLUGIN_ID;
}
async function readTimeline() {
  const rows = await manager.getTimelineRows(agent.id);
  const reports = rows.filter(isReport);
  const joined = rows.map(({ item }) => item.type === "plugin" ? `plugin(${item.data?.message})` : item.type).join(" | ");
  const detail = joined.length > 260 ? `${joined.slice(0, 257)}…` : joined || "(no rows)";
  return { rows, reports, detail };
}
async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(10);
  }
  return undefined;
}

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rewind-append-cwd-"));
process.on("exit", () => {
  try {
    fs.rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

// ---------------------------------------------------------------------------
// Boot: one agent, one prompt, then find the user row a rewind targets.
// ---------------------------------------------------------------------------
const agent = await manager.createAgent({ provider: registration.id, cwd }, undefined, { env: {} });
await sleep(200);
const session = manager.agents.get(agent.id).session;
let promptSeq = 0;
async function freshTarget() {
  const text = `rewind prompt ${++promptSeq}`;
  await manager.runAgent(agent.id, text, {});
  const { rows, detail } = await readTimeline();
  const user = rows.find(({ item }) => item.type === "user_message" && item.text === text);
  if (!user?.item.messageId || !rows.some((row) => row.item.type === "assistant_message" && row.seqStart > user.seqStart)) {
    throw new Error(`No completed prompt for ${text}: ${detail}`);
  }
  return user.item.messageId;
}
const messageId = await freshTarget();

let retirementDelayMs = 0;
const completeRewind = manager.timeline.completeRewind.bind(manager.timeline);
manager.timeline.completeRewind = async (...args) => {
  if (retirementDelayMs) await sleep(retirementDelayMs);
  return completeRewind(...args);
};

/** Rewind, then wait until the plugin row for that rewind settles. */
async function rewindAndWait(scope, label, targetMessageId = messageId) {
  const before = appends.length;
  const retirementBefore = retirements.length;
  const started = performance.now();
  await manager.rewind(agent.id, targetMessageId, scope);
  const appended = await waitFor(() => appends[before], scope === "files" ? 4000 : appendModule.REWIND_REPLACEMENT_TIMEOUT_MS + 3000);
  const retirement = retirements[retirementBefore];
  if (scope !== "files" && !degraded) {
    const expected = legacyClient ? "agent.timeline.replacement" : "agent.timeline.rewind";
    check(`${label} dispatched ${expected}`, retirement?.type === expected && retirement.agentId === agent.id);
    check(`${label} appended once after the host commit without a timeout`,
      retirement !== undefined && appended !== undefined && appended.at >= retirement.at
        && appended.at - started < appendModule.REWIND_REPLACEMENT_TIMEOUT_MS
        && appends.length === before + 1 && subscriptions.size === 0,
      `${appends.length - before} append(s), ${subscriptions.size} subscription(s) left, append +${Math.round(appended?.at - started)}ms`);
  }
  return {
    startedAt: started,
    appended,
    retirement,
    ...await readTimeline(),
  };
}

console.log(`\nscenario: ${lateReplacement ? "late retirement" : degraded ? "missed retirement" : "normal"}`);

// ---------------------------------------------------------------------------
// 0. Before any hook/RPC captured a handle: the report must be queued, not
//    dropped, and appended when a callback finally carries the handle.
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nno captured handle yet");
  check("the plugin registered no before() hook", beforeRegistered === false);
  check(
    "the provider half starts without a Paseo API handle",
    appendModule.hasPaseoHandle() === false,
    "a handle was captured before any callback fired",
  );
  await manager.rewind(agent.id, messageId, "files");
  await sleep(300);
  const queued = await readTimeline();
  check(
    "a report with no handle is queued, not appended and not lost",
    queued.reports.length === 0 && appendModule.hasPaseoHandle() === false,
    queued.detail,
  );
  // The real host hands the handle to every lifecycle hook. Model the first
  // turn hook firing after the rewind.
  const turnHook = hookHandlers.get("agent.turn.before");
  check("the plugin registered the turn hook that captures the handle", typeof turnHook === "function");
  if (typeof turnHook === "function") {
    turnHook({ agent: { id: agent.id }, turnId: null }, { paseo, signal: new AbortController().signal });
  }
  const flushed = await waitFor(async () => (await readTimeline()).reports[0]);
  check(
    "the queued report is appended once a callback captures the handle",
    flushed !== undefined && await waitFor(() => appends.length === 1) === true,
    (await readTimeline()).detail,
  );
  check(
    "…and it carries the scope's copy",
    flushed?.item.data?.message === FILES_REPORT,
    JSON.stringify(flushed?.item.data?.message),
  );

  // 1. With the handle captured, the arm RPC (what the client bundle calls on
  //    load) is accepted and the next report goes out directly.
  const arm = rpcHandlers.get("rewind.notice.arm");
  check("the plugin registered the rewind-notice arm RPC", typeof arm === "function");
  if (typeof arm === "function") {
    const armResult = arm({}, { paseo });
    check("the arm RPC answers without an error", JSON.stringify(armResult) === "{}");
  }
  const direct = await rewindAndWait("files", "files after arm");
  check(
    "a files report is appended with the handle already captured",
    direct.appended !== undefined && direct.appended.item.data.message === FILES_REPORT,
    direct.detail,
  );
  check(
    "…exactly one report row is on the timeline",
    direct.reports.length === 1,
    direct.detail,
  );
  check(
    "…and a second files rewind replaces it instead of stacking",
    direct.reports.length === 1 && flushed?.item.id === REWIND_NOTICE_ITEM_ID
      && direct.reports[0].item.id === REWIND_NOTICE_ITEM_ID
      && direct.reports[0].item.data.noticeId !== flushed.item.data.noticeId
      && direct.reports[0].item.data.noticeId === direct.appended?.item.data.noticeId,
    direct.detail,
  );
}

// ---------------------------------------------------------------------------
// 2. Conversation rewind: the row must land after retirement.
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nconversation rewind");
  const result = await rewindAndWait("conversation", "conversation");
  const row = result.reports[0];
  check("the conversation report reached the timeline", row !== undefined, result.detail);
  check(
    "…after the host dispatched the retirement",
    result.appended !== undefined && result.retirement !== undefined
      && result.appended.result.seq > result.retirement.seq && result.appended.at >= result.retirement.at,
    result.detail,
  );
  check(
    "…with the conversation copy",
    row?.item.data?.message === CONVERSATION_REPORT,
    JSON.stringify(row?.item.data?.message),
  );
  check(
    "the withdrawn conversation is gone from the rebuilt timeline",
    !result.rows.some(({ item }) => item.type === "assistant_message" || item.type === "user_message"),
    result.detail,
  );
  const history = await Array.fromAsync(session.streamHistory());
  const historyHasRow = history.some(
    (event) => event.type === "timeline" && event.item.type === "plugin",
  );
  check("the report row never entered the provider history", historyHasRow === false);
  check("the replayed provider history also excludes the withdrawn answer",
    !history.some((event) => event.type === "timeline" && event.item.type === "assistant_message"));

  // 3. A second conversation rewind: the rebuild must not resurrect the first
  //    report, and the new one replaces it.
  const firstNoticeId = row?.item.data?.noticeId;
  await sleep(50);
  const secondMessageId = await freshTarget();
  legacyClient = true;
  const second = await rewindAndWait("conversation", "conversation again (legacy client)", secondMessageId);
  legacyClient = false;
  const rowsAfter = second.reports;
  check(
    "a later conversation rewind shows exactly one report row (no accumulation)",
    rowsAfter.length === 1,
    second.detail,
  );
  check(
    "…and it is the new report, not the previous one resurrected",
    firstNoticeId !== undefined && rowsAfter[0]?.item.data?.noticeId !== undefined
      && rowsAfter[0].item.data.noticeId !== firstNoticeId
      && rowsAfter[0].item.data.noticeId === second.appended?.item.data.noticeId
      && rowsAfter[0].item.id === REWIND_NOTICE_ITEM_ID && row.item.id === REWIND_NOTICE_ITEM_ID,
    `first=${String(firstNoticeId)} second=${String(rowsAfter[0]?.item.data?.noticeId)}`,
  );
  check(
    "…the old delivery path left no rewind notification in the rebuilt timeline",
    !second.rows.some((candidate) => candidate.item.type === "notification" && rewindNoticeTone(String(candidate.item.message ?? "")) !== undefined),
    second.detail,
  );

  // 4. `both`: same rebuild, different copy.
  console.log("\nboth rewind");
  const bothMessageId = await freshTarget();
  const beforeBoth = emitted.length;
  const both = await rewindAndWait("both", "both", bothMessageId);
  const bothRow = both.reports[0];
  check("the both report reached the timeline", bothRow !== undefined, both.detail);
  check(
    "…after the retirement",
    both.retirement !== undefined && both.appended !== undefined && both.appended.at >= both.retirement.at
      && both.appended.result.seq > both.retirement.seq && bothRow?.item.data.noticeId === both.appended.item.data.noticeId,
    both.detail,
  );
  check(
    "…with the both copy (the fake receipt has no file half)",
    bothRow?.item.data?.message === BOTH_REPORT,
    JSON.stringify(bothRow?.item.data?.message),
  );
  check("…exactly one report row", both.reports.length === 1, both.detail);

  // 5. The canary is unchanged: still sent before the receipt, still not a
  //    report row (it is a notice, and the report path never emits one).
  const canaryIndex = emitted.slice(beforeBoth).findIndex(
    (entry) => entry.event.type === "session.notice" && String(entry.event.notice?.title ?? "").startsWith(CANARY_PREFIX),
  );
  const receiptIndex = emitted.slice(beforeBoth).findIndex(({ event }) => event.type === "request.completed");
  check("the rewind canary is still emitted before the receipt", canaryIndex >= 0 && receiptIndex > canaryIndex);
}

// ---------------------------------------------------------------------------
// 6. Slow host: a 2 s snapshot write and a 5 s retirement.
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nslow host (2 s snapshot write, 5 s retirement)");
  const slowMessageId = await freshTarget();
  snapshotWriteMs = 2000;
  retirementDelayMs = 5000;
  try {
    const slow = await rewindAndWait("conversation", "slow conversation", slowMessageId);
    const row = slow.reports[0];
    check("the slow host's report still reached the timeline", row !== undefined
      && row.item.data.noticeId === slow.appended?.item.data.noticeId, slow.detail);
    check(
      "…after the slow retirement, not before it",
      slow.retirement !== undefined && slow.appended !== undefined && slow.appended.at >= slow.retirement.at
        && slow.retirement.at - slow.startedAt >= 6900,
      `retired after ${Math.round(slow.retirement?.at - slow.startedAt)}ms`,
    );
    check("…exactly one report row", slow.reports.length === 1, slow.detail);
  } finally {
    retirementDelayMs = 0;
    snapshotWriteMs = 3;
  }
}

// ---------------------------------------------------------------------------
// 7. Append failure: the fallback notice keeps the report copy (so the existing
//    copy assertions stay valid) but carries the degraded marker in its
//    description, which is what keeps the client's legacy-row filter from hiding
//    the failure report.
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nappend failure: the fallback notice is marked, not legacy");
  const fallbackMessageId = await freshTarget();
  const before = emitted.length;
  failAppends = 1;
  try {
    await manager.rewind(agent.id, fallbackMessageId, "files");
    check("the files report reached the failing append", await waitFor(() => failAppends === 0) === true);
  } finally {
    failAppends = 0;
  }
  const fallbackNotice = await waitFor(() =>
    emitted.slice(before).find(
      (entry) => entry.event.type === "session.notice" && entry.event.notice?.title === FILES_REPORT,
    ),
  );
  check(
    "an append failure still emits the report as a provider notice",
    fallbackNotice !== undefined,
    JSON.stringify(emitted.slice(before).map((entry) => entry.event.notice?.title ?? entry.event.type)),
  );
  const fallbackDescription = String(fallbackNotice?.event.notice?.description ?? "");
  check(
    "…whose description carries the degraded marker",
    Object.values(appendModule.REWIND_FALLBACK_MARKERS).some((marker) => fallbackDescription.startsWith(marker)),
    JSON.stringify(fallbackDescription),
  );
  check(
    "…so the client's legacy filter leaves it visible",
    isLegacyRewindNotice(
      joinedNotice(String(fallbackNotice?.event.notice?.title ?? ""), fallbackDescription),
    ) === false,
  );
  check(
    "…while the same copy without the marker is still treated as a legacy row",
    isLegacyRewindNotice(FILES_REPORT) === true,
  );
}

// ---------------------------------------------------------------------------
// 8. A Paseo handle captured **between** arming the report and delivering it.
//    The delivery must subscribe and wait for the replacement instead of
//    appending blind — the old code appended 300 ms into a 3 s rebuild, so the
//    rebuild wiped the row with no log (the `race-capture` probe).
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nhandle captured mid-rewind: the report does not append blind");
  const appendPath = join(buildDir, "server", "rewind-notice-append.js");
  delete require.cache[appendPath];
  const freshAppend = require(appendPath);
  check("a fresh report module has no Paseo API handle", freshAppend.hasPaseoHandle() === false);
  const raceDelivery = freshAppend.beginRewindReport(agent.id, "conversation");
  freshAppend.capturePaseo(paseo);
  const raceMessageId = await freshTarget();
  const appendsBefore = appends.length;
  const retirementsBefore = retirements.length;
  retirementDelayMs = 3000;
  try {
    const rewindPromise = manager.rewind(agent.id, raceMessageId, "conversation");
    // Deliver while the host's rebuild is still running: this is the window the
    // old code appended into. Count subscriptions around the deliver call itself:
    // the provider's own delivery subscribes during the rewind, so the delta must
    // be taken here to attribute it to the late-armed delivery.
    await sleep(300);
    const subscribesBeforeDeliver = subscribes;
    raceDelivery.deliver({ message: CONVERSATION_REPORT, tone: "success" });
    await sleep(20);
    check(
      "the mid-rewind capture subscribed to the timeline before appending",
      subscribes > subscribesBeforeDeliver,
      `${String(subscribes - subscribesBeforeDeliver)} subscription(s) at deliver time`,
    );
    await rewindPromise;
    await waitFor(() => appends.length >= appendsBefore + 2, appendModule.REWIND_REPLACEMENT_TIMEOUT_MS + 1000);
    const raceAppends = appends.slice(appendsBefore);
    const retirement = retirements[retirementsBefore];
    check("the host dispatched the retirement for the race rewind", retirement?.type === "agent.timeline.rewind");
    check("both listeners observed the retirement without timing out", subscriptions.size === 0);
    check(
      "…no report row was appended before it (the old blind append)",
      raceAppends.length === 2 && retirement !== undefined
        && raceAppends.every((entry) => entry.at >= retirement.at && entry.result.seq > retirement.seq),
      `${raceAppends.length} append(s)`,
    );
    await sleep(100);
    const race = await readTimeline();
    check("…the report row is on the timeline", race.reports.length === 1
      && race.reports[0].item.data.noticeId === raceAppends.at(-1)?.item.data.noticeId, race.detail);
  } finally {
    raceDelivery.cancel();
    retirementDelayMs = 0;
  }
}

// ---------------------------------------------------------------------------
// 9. Degraded host: no replacement ever arrives (or it arrives only after the
//    timeout). The delivery must append after its timeout and verify the row
//    survived; a rebuild that finishes late has to be repaired, not dropped.
// ---------------------------------------------------------------------------
if (degraded) {
  console.log(
    lateReplacement
      ? "\ntimeline retirement arrives after the timeout"
      : "\ntimeline retirement withheld from the subscriber",
  );
  const arm = rpcHandlers.get("rewind.notice.arm");
  if (typeof arm === "function") arm({}, { paseo });
  check("the arm RPC captured the handle before the rewind", appendModule.hasPaseoHandle() === true);
  // `--degraded-late` models a host whose rebuild finishes after the timeout: the
  // row is appended before the rebuild wipes it, so the verification has to
  // re-append it.
  if (lateReplacement) retirementDelayMs = 3000;
  try {
    const before = appends.length;
    const started = performance.now();
    await manager.rewind(agent.id, messageId, "conversation");
    const retirement = retirements[0];
    check("the host committed the conversation rewind", retirement?.type === "agent.timeline.rewind");
    const appended = await waitFor(() => (appends.length > before ? appends[before] : undefined), 6000);
    check(
      "the report is appended after the replacement timeout",
      appended !== undefined && appended.at - started >= appendModule.REWIND_REPLACEMENT_TIMEOUT_MS - 2,
      `appended after ${String(appended === undefined ? -1 : appended.at - started)}ms`,
    );
    check(
      "…the timeout path is bounded by the documented override",
      appendModule.REWIND_REPLACEMENT_TIMEOUT_MS > 0 && appendModule.REWIND_REPLACEMENT_TIMEOUT_MS < 10_000,
      `timeout ${String(appendModule.REWIND_REPLACEMENT_TIMEOUT_MS)}ms`,
    );
    if (lateReplacement) {
      check(
        "the slow host retired the appended row",
        appended !== undefined && retirement !== undefined && retirement.at > appended.at
          && retirement.retireFromSeq <= appended.result.seq && appended.result.seq < retirement.seq,
        `append +${String((appended?.at ?? 0) - started)}ms, `
          + `retirement +${String(retirement === undefined ? -1 : retirement.at - started)}ms`,
      );
      const repaired = await waitFor(() => (appends.length > before + 1 ? appends[before + 1] : undefined), 8000);
      check(
        "the rebuild wiped the appended row and the verification appended it again",
        repaired !== undefined && repaired.result.seq > retirement?.seq
          && refetches.some((rows) => !rows.some(isReport)),
        `${String(appends.length - before)} append(s)`,
      );
      check(
        "…the repair keeps the row identity (same noticeId, one report)",
        repaired !== undefined
          && appended !== undefined
          && repaired.item.data.noticeId === appended.item.data.noticeId,
        `${String(appended?.item.data.noticeId)} -> ${String(repaired?.item.data.noticeId)}`,
      );
      await waitFor(() => subscriptions.size === 0, 8000);
      const final = await readTimeline();
      check("the late retirement was acknowledged before the verification budget ran out",
        subscriptions.size === 0 && refetches.length < appendModule.REWIND_REPLACEMENT_VERIFY_ATTEMPTS,
        `${refetches.length} verification(s)`);
      check(
        "…and exactly one report row remains after the verification pass",
        final.reports.length === 1 && appends.length === before + 2 && subscriptions.size === 0,
        final.detail,
      );
      check(
        "…it is the repaired report",
        appended !== undefined && final.reports[0]?.item.data?.noticeId === appended.item.data.noticeId
          && refetches.at(-1)?.find(isReport)?.item.data.noticeId === appended.item.data.noticeId,
        final.detail,
      );
    } else {
      await waitFor(() => subscriptions.size === 0, 12_000);
      const final = await readTimeline();
      check("all bounded checks found the original report before the watch was released",
        subscriptions.size === 0 && refetches.length === appendModule.REWIND_REPLACEMENT_VERIFY_ATTEMPTS
          && refetches.every((rows) => rows.find(isReport)?.item.data.noticeId === appended?.item.data.noticeId));
      check(
        "…and exactly one report row remains after the verification pass",
        final.reports.length === 1 && appends.length === before + 1
          && final.reports[0].item.data.noticeId === appended?.item.data.noticeId,
        final.detail,
      );

      const pendingTarget = await freshTarget();
      const pending = await rewindAndWait("conversation", "missed retirement", pendingTarget);
      check("the timed-out report still has a live watch", pending.appended !== undefined && subscriptions.size === 1);
      const nextTarget = await freshTarget();
      const next = await rewindAndWait("files", "newer files report", nextTarget);
      check("the next report releases the earlier watch", subscriptions.size === 0);
      await sleep(appendModule.REWIND_REPLACEMENT_VERIFY_DELAY_MS + 150);
      const latest = await readTimeline();
      check("the old timeout cannot overwrite the second report with the same item id",
        latest.reports.length === 1 && appends.length === before + 3
          && pending.appended?.item.id === REWIND_NOTICE_ITEM_ID
          && latest.reports[0].item.id === REWIND_NOTICE_ITEM_ID
          && latest.reports[0].item.data.message === FILES_REPORT
          && latest.reports[0].item.data.noticeId !== pending.appended.item.data.noticeId
          && latest.reports[0].item.data.noticeId === next.appended?.item.data.noticeId, latest.detail);
    }
  } finally {
    retirementDelayMs = 0;
  }
}

// ---------------------------------------------------------------------------
// 8. The mechanism, with the plugin out of the picture: a provider notice in the
//    same turn as the receipt is dropped by the host's run lock, while the
//    appended row survives. This is why the report is a plugin row.
// ---------------------------------------------------------------------------
if (!degraded) {
  console.log("\nmechanism: a notice sent with the receipt is dropped");
  probeMode = true;
  try {
    const probeMessageId = await freshTarget();
    const probe = await rewindAndWait("files", "probe", probeMessageId);
    await sleep(300);
    const final = await readTimeline();
    const noticeRows = final.rows.filter((row) => row.item.type === "notification");
    check(
      "a notice sent in the receipt's turn is dropped by the host",
      injectedNotices === 1 && !noticeRows.some((row) => String(row.item.message ?? "").includes("p17-immediate-probe")),
      noticeRows.map((row) => String(row.item.message ?? "")).join(" | ") || "(no notification rows)",
    );
    check(
      "…while the appended report row survives the same rewind",
      final.reports.length === 1 && final.reports[0].item.data.noticeId === probe.appended?.item.data.noticeId,
      final.detail,
    );
  } finally {
    probeMode = false;
  }

  // 10. The degraded paths run in child processes: the replacement timeout is
  //     read when the plugin build loads, so a second process is how the check
  //     drives a host that never dispatches a replacement, and one whose rebuild
  //     finishes after the timeout, without waiting out the real bound. The
  //     child's stderr is asserted too: a repair or a give-up that is not logged
  //     is a silent degradation.
  console.log("\ndegraded scenarios (child processes, replacement timeout overridden)");
  const degradedRuns = [
    {
      mode: "--degraded",
      expectations: [
        [
          "…the bounded checks end with an explicit give-up log",
          "could not be confirmed",
        ],
      ],
    },
    {
      mode: "--degraded-late",
      expectations: [
        [
          "…the wiped row is re-appended with a log line",
          "was wiped by a timeline rebuild; appending it again",
        ],
        [
          "…and the repaired row is confirmed after the replacement",
          "survived the timeline replacement",
        ],
      ],
    },
  ];
  for (const run of degradedRuns) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), run.mode, buildDir], {
      env: { ...process.env, DSH_PASEO_REWIND_REPLACEMENT_TIMEOUT_MS: "300" },
      encoding: "utf8",
    });
    console.log(child.stdout ?? "");
    const childStderr = child.stderr ?? "";
    if (child.status !== 0 || run.expectations.some(([, phrase]) => !childStderr.includes(phrase))) console.log(childStderr);
    check(`the ${run.mode} child run passed`, child.status === 0, `exit ${String(child.status)}`);
    for (const [label, phrase] of run.expectations) {
      check(
        label,
        childStderr.includes(phrase),
        childStderr.includes(phrase) ? phrase : `missing "${phrase}" in the child's stderr`,
      );
    }
  }
}

console.log(`\n  ${passed}/${passed + failed} passed`);
await paseo.dispose();
await registry.shutdown().catch(() => undefined);
if (failed > 0) {
  console.log(`  ${failed} FAILED`);
  process.exit(1);
}
process.exit(0);
