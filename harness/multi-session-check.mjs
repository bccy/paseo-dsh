/**
 * Two Paseo sessions sharing one `dsh` child: no cross-talk, and a close on one
 * leaves the other working.
 *
 * This is the regression the one-process-multi-session change exists to make
 * safe, asserted at the **plugin** layer rather than at the fake bridge's own
 * protocol layer (that is `fake-bridge-multi-check.mjs`, which drives the bridge
 * directly). The distinction matters: the bridge's `multi` scenario can be
 * perfectly per-session while the plugin still routes one session's frames into
 * another, because the plugin keeps its own maps (`#sessions`, child ids, the
 * parked pool). Only a run through the plugin proves the pair is clean.
 *
 * What is pinned here:
 *   1. two sessions prompt a **single shared process** and each receives its own
 *      answer (`answer for <sessionId>`) — a crossed event shows the wrong id
 *   2. each session's timeline carries only its own message: no session sees the
 *      other's text under any event type
 *   3. each session gets exactly one `session.turn` start and one terminal turn
 *   4. closing one session does not disturb the other: the survivor still
 *      prompts and still answers
 *   5. a session's held orphan frames die with it: closing the session drops its
 *      bucket and its timer, so no misleading "no ancestor announced" log appears
 *      — while another session's held bucket still reports normally (the
 *      positive control that the log path and the wait are real)
 *   6. a per-session env the shared process cannot apply is reported on the
 *      timeline by **key name**, and none of the three keys the daemon injects
 *      per agent (`PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, `PASEO_WORKSPACE_ID`)
 *      count as a difference — every second session of a connection has
 *      different values for them by design, so counting them would make the
 *      warning fire always and mean nothing
 *   7. the shared child's spawn env carries **none** of the three agent
 *      identity keys: a process-wide environment can only hold the first
 *      session's agent/workspace, and a wrong identity is worse than none (the
 *      `paseo` CLI reads `PASEO_AGENT_ID` as the calling agent and
 *      `PASEO_WORKSPACE_ID` as the default workspace), while a regular key from
 *      the first open still reaches the child — the removal is selective
 *
 * Uses the scripted fake `dsh` (`harness/fake-dsh-bridge.mjs`, `multi` mode) and
 * a throwaway `DSH_HOME`, so no profile, model or daemon is touched.
 *
 * Run:
 *   node harness/multi-session-check.mjs [compiled-plugin-dir]
 *
 * (it compiles the plugin into `paseo-plugin/.dbg-t5-multi` itself unless a build
 * directory is passed, and uses the scripted fake `dsh` with a throwaway
 * `DSH_HOME`, so no profile, model or daemon is touched)
 */
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { resolvePluginBuild } = require("./plugin-build.cjs");

// The fake `dsh` the plugin will spawn. It must be executable and it must be the
// one the plugin's `DshProcess` resolves — the plugin reads `DSH_BINARY`.
const fakeBridge = join(here, "fake-dsh-bridge.mjs");
if (!existsSync(fakeBridge)) {
  console.error(`fake bridge missing at ${fakeBridge}`);
  process.exit(2);
}

// Never touch the user's live profile: loading the plugin calls
// `ensurePaseoProfile()`, which rewrites `$DSH_HOME/profiles/<name>/...` from the
// embedded bridge. The fake `dsh` needs no profile at all, so point DSH_HOME at a
// throwaway tree and delete it on exit.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "dsh-multi-session-check-"));
process.on("exit", () => {
  try {
    rmSync(process.env.DSH_HOME, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

/** Single-quote one string for embedding in the generated `bash` wrapper. */
function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where the wrapper below records each spawn's `PASEO_*` environment.
 *
 * No bridge frame carries the child's own environment, so the only way to assert
 * what the plugin handed `dsh` at spawn is to read it from the child process
 * itself. The wrapper appends a `pid` marker plus the `PASEO_*` variables and then
 * `exec`s the real scripted bridge — same pid, so the frame log's pid still names
 * the same process.
 */
const spawnEnvLog = join(process.env.DSH_HOME, "spawn-env.log");
const wrapper = join(process.env.DSH_HOME, "fake-dsh-wrapper.sh");
writeFileSync(
  wrapper,
  [
    "#!/usr/bin/env bash",
    "# Record the PASEO_* environment this child was spawned with, then become the",
    "# scripted bridge under the same pid.",
    `printf 'pid %s\\n' "$$" >> ${shellQuote(spawnEnvLog)}`,
    `env | grep -E '^(PASEO_[A-Z_]+|DSH_PASEO_[A-Z_]+|DSH_SPAWN_ENV_MARKER|DSH_MULTI_SESSION_APPLIED_KEY)=' >> ${shellQuote(spawnEnvLog)} || true`,
    `exec ${shellQuote(process.execPath)} ${shellQuote(fakeBridge)} "$@"`,
    "",
  ].join("\n"),
);
chmodSync(wrapper, 0o755);
process.env.DSH_BINARY = wrapper;
process.env.DSH_FAKE_MODE = "multi";
// A sentinel the wrapper records along with its whitelisted keys: it proves the
// record is live even when every identity key is (correctly) absent from the
// child, so "no PASEO_* lines" cannot pass just because nothing was written.
process.env.DSH_SPAWN_ENV_MARKER = "spawn-env-record-works-7c1f";

const buildDir = resolvePluginBuild(process.argv[2], ".dbg-t5-multi");
const plugin = require(join(buildDir, "index.server.js")).default;

/**
 * Frames the plugin now sends that the scripted fake `dsh` has to answer.
 *
 * These are part of the one-process-multi-session protocol (`docs/IMPL-CONTRACT.md`
 * §1): `paseo/mcp/set` mounts a session's MCP entries at its agent scope, and
 * `session/close` clears one session's bridge state. The plugin sends both
 * unconditionally, so a fake bridge without them fails every `session.open`
 * with "unknown method" — which looks like a plugin regression but is really a
 * missing fake.
 *
 * This check cannot add them (the fake bridge is owned by the same task that
 * owns `dsh-bridge/`, and this harness task must not edit it). So the absence is
 * reported as a **blocked precondition**, loudly and with a non-zero exit, rather
 * than silently skipping the multi-session assertions — a skipped multi-session
 * check is indistinguishable from a passing one in a green run.
 */
const REQUIRED_FAKE_METHODS = ["paseo/mcp/set", "session/close"];
{
  const fakeSource = readFileSync(fakeBridge, "utf8");
  const missing = REQUIRED_FAKE_METHODS.filter(
    (method) => !fakeSource.includes(`case "${method}"`),
  );
  if (missing.length > 0) {
    console.error(
      [
        "BLOCKED: harness/fake-dsh-bridge.mjs does not answer the multi-session frames",
        `  missing: ${missing.join(", ")}`,
        "  the plugin sends these on every session.open / session.close, so no",
        "  plugin-level multi-session assertion can run until the fake bridge",
        "  implements them (docs/IMPL-CONTRACT.md §1.2 and §1.5).",
        "  This check owns only harness/*.cjs|mjs except the fake bridge, so it",
        "  cannot add them. Reported to the Lead.",
      ].join("\n"),
    );
    process.exit(3);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const skipped = [];
function check(label, condition, detail) {
  if (condition === true) {
    passed += 1;
    console.log(`  PASS  ${label}${detail === undefined ? "" : `  — ${detail}`}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail === undefined ? "" : `  — ${detail}`}`);
  }
}

/** Collect events from one connection until `predicate` holds, or time out. */
function waitFor(list, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const found = list.find(predicate);
      if (found !== undefined) return resolve(found);
      if (Date.now() > deadline) {
        return reject(
          new Error(`timed out; saw ${list.map((event) => event.type).join(", ") || "(nothing)"}`),
        );
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

let registration;
const pluginEvents = [];
plugin({
  handle() {},
  registerProvider(r) {
    registration = r;
  },
  registerSettings() {},
  addHook() { return () => {}; },
  before() {},
});

if (registration === undefined) {
  console.error("the plugin did not register a provider");
  process.exit(2);
}

const rootA = `multi-root-A-${Date.now()}`;
const rootB = `multi-root-B-${Date.now()}`;

// ---------------------------------------------------------------------------
// The routing decision itself, pinned where it is made.
//
// Every assertion below this section reads what the *plugin emits*, and a
// provider event carries a `sessionId` the plugin itself stamped on it. That
// makes those checks blind to the one failure this whole change exists to
// prevent: a frame handed to the wrong session's handler. The mis-delivery is
// invisible from the outside because `DshSession.#onSessionEvent`
// (`paseo-plugin/server/session.ts:1772`) drops any payload whose id is not its
// own — so "no cross-talk" and "cross-talk silently discarded" produce exactly
// the same event stream, and dropping both guards still left the plugin-level
// checks green (verified by mutation, see below).
//
// So `DshProcess` is driven directly here: two sessions attached to one process,
// a turn produced by B alone, and A's handler must never be called. The positive
// control matters as much as the negative one — a handler set that was never
// wired up would also report zero calls.
//
// Mutation check (run in a throwaway copy, never in this repo): making
// `dsh-process.ts:2044` broadcast the frame to every attached handler leaves
// every other assertion in this file green and turns only this section red.
//
// This runs *before* `DSH_FAKE_LOG` is armed below: the plugin-level
// single-process assertion counts every pid that received an `initialize`, and a
// second fake bridge spawned for this section would be counted as a second
// session carrier.
console.log("frames are routed by session id, never broadcast");
{
  const { DshProcess } = require(join(buildDir, "server", "dsh-process.js"));
  const eventsA = [];
  const eventsB = [];
  const statusesA = [];
  const statusesB = [];
  const sessionHandlers = (events, statuses) => ({
    onEvent: (payload) => events.push(payload),
    onStatus: (status, sessionId) => statuses.push({ status, sessionId }),
    onQuestion: async () => ({ answers: [] }),
    onExit: () => {},
  });
  const routed = new DshProcess({
    // The shared process is constructed under a sentinel that is not a
    // conversation (`POOL_PLACEHOLDER_SESSION_ID` in `provider.ts`). Using a
    // third id here is deliberate: if delivery ever falls back to "every handler
    // set in the map", the sentinel is one more place a frame can land, and the
    // assertions below would see it.
    sessionId: "placeholder-not-a-session",
    cwd: process.cwd(),
    route: { provider: "fake", model: "fake" },
    onEvent: () => {},
    onStatus: () => {},
    onQuestion: async () => ({ answers: [] }),
    onLog: () => {},
    onExit: () => {},
    onProtocolError: () => {},
  });
  try {
    await routed.attachSession(rootA, sessionHandlers(eventsA, statusesA));
    await routed.attachSession(rootB, sessionHandlers(eventsB, statusesB));
    await routed.prompt(rootB, "hello B");
    // The `multi` scenario answers a prompt with that session's own turn: one
    // `assistant/message`, one `turn/end`, and the running/idle status pair.
    const deadline = Date.now() + 15000;
    while ((eventsB.length < 2 || statusesB.length < 2) && Date.now() < deadline) {
      await sleep(20);
    }
    const typesB = eventsB.map((payload) => payload.event?.type);
    check(
      "the frame's own session receives it (positive control)",
      typesB.includes("assistant/message") && typesB.includes("turn/end"),
      typesB.join(", ") || "(nothing)",
    );
    check(
      "…and it names that session",
      eventsB.length > 0 && eventsB.every((payload) => payload.sessionId === rootB),
      eventsB.map((payload) => String(payload.sessionId)).join(", ") || "(nothing)",
    );
    // The negative control. This is the assertion the old version of this file
    // could not make: a broadcast delivery reaches A's handler here even though
    // it never reaches A's *timeline*.
    check(
      "the other session's event handler is never called",
      eventsA.length === 0,
      eventsA.length === 0
        ? "(never called)"
        : `${eventsA.length} call(s): ${eventsA
            .map((payload) => `${String(payload.sessionId)}:${String(payload.event?.type)}`)
            .join(" | ")}`,
    );
    check(
      "…and neither is its status sink",
      statusesA.length === 0,
      statusesA.length === 0
        ? "(never called)"
        : `${statusesA.length} call(s): ${statusesA.map((item) => `${item.sessionId}:${item.status}`).join(" | ")}`,
    );
    check(
      "B's statuses are B's own",
      statusesB.length === 2 && statusesB.every((item) => item.sessionId === rootB),
      statusesB.map((item) => `${item.sessionId}:${item.status}`).join(", ") || "(nothing)",
    );
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  the routing section could not run  — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try {
      await routed.shutdown();
      await routed.waitForExit(3000);
    } catch {
      /* the fake bridge exits on `shutdown`; a failure here must not mask the assertions */
    }
  }
}

// ---------------------------------------------------------------------------
// A close that lands while a prompt is waiting for its session must not turn
// into close -> prompt on the wire.
//
// `prompt()` waits for `#ensureSessionReady()` before it writes `session/prompt`,
// while `closeSession()` detaches the session synchronously and then sends
// `session/close`. When the close falls inside that wait (a slow initialize, or
// the prompt self-heal re-initializing a route the bridge recycled), the old
// order was close -> prompt. The bridge deliberately keeps `initializedSessions`
// for a closed id so a resumed session can use it, so the prompt passes its gate
// and `getOrCreateSession` rebuilds the agent — a ghost turn with no owner left
// to close it. The guard belongs immediately before the send, where nothing
// yields: after that point a later close can only produce prompt -> close,
// which is the safe order.
//
// The window is made with the fake bridge's `initialize` hold, not a sleep: the
// check waits for the hold's marker file, then issues the prompt and the close
// while `attachSession` is still inside that one await.
console.log("\na close during the prompt's preparation cannot send a prompt after it");
{
  const { DshProcess } = require(join(buildDir, "server", "dsh-process.js"));
  const raceSession = `close-race-${Date.now()}`;
  const controlSession = `close-race-control-${Date.now()}`;
  const holdReady = join(process.env.DSH_HOME, "close-race.ready");
  const holdRelease = join(process.env.DSH_HOME, "close-race.release");
  const raceLog = join(process.env.DSH_HOME, "close-race.frames.jsonl");
  process.env.DSH_FAKE_MODE = "live";
  process.env.DSH_FAKE_HOLD_METHOD = "initialize";
  process.env.DSH_FAKE_HOLD_SESSION = raceSession;
  process.env.DSH_FAKE_HOLD_READY = holdReady;
  process.env.DSH_FAKE_HOLD_RELEASE = holdRelease;
  process.env.DSH_FAKE_LOG = raceLog;
  const logs = [];
  const race = new DshProcess({
    sessionId: "placeholder-not-a-session",
    cwd: process.cwd(),
    route: { provider: "fake", model: "fake" },
    onEvent: () => {},
    onStatus: () => {},
    onQuestion: async () => ({ answers: [] }),
    onLog: (line) => logs.push(line),
    onExit: () => {},
    onProtocolError: () => {},
  });
  try {
    // Start first: the process-level initialize is not the one held (it carries
    // no session id), so only the one gate this check needs is slowed down.
    await race.start();
    const handlers = () => ({
      onEvent: () => {},
      onStatus: () => {},
      onQuestion: async () => ({ answers: [] }),
      onExit: () => {},
    });
    const attach = race.attachSession(raceSession, handlers());
    const deadline = Date.now() + 10000;
    while (!existsSync(holdReady) && Date.now() < deadline) await sleep(20);
    check(
      "the prompt preparation window was entered (positive control)",
      existsSync(holdReady),
      existsSync(holdReady) ? "initialize is held" : `logs: ${logs.slice(0, 3).join(" | ") || "(none)"}`,
    );

    // These two are issued in this order while attachSession is still awaiting
    // the held initialize. `prompt` must share that same `#readyTasks` promise.
    const promptOutcome = race.prompt(raceSession, "hello").then(
      (value) => ({ status: "resolved", value }),
      (error) => ({ status: "rejected", message: error instanceof Error ? error.message : String(error) }),
    );
    const closeOutcome = race.closeSession(raceSession).then(
      (value) => ({ status: "resolved", value }),
      (error) => ({ status: "rejected", message: error instanceof Error ? error.message : String(error) }),
    );
    writeFileSync(holdRelease, "go");
    const [, promptResult] = await Promise.allSettled([attach, promptOutcome, closeOutcome]);

    const frames = existsSync(raceLog)
      ? readFileSync(raceLog, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
      : [];
    const raceFrames = frames.filter((frame) => frame.params?.sessionId === raceSession);
    const methods = raceFrames.map((frame) => frame.method);
    check(
      "the close reaches the bridge before any prompt for the closed session",
      methods.includes("session/close"),
      methods.join(", ") || "(no frames)",
    );
    check(
      "…and no session/prompt for that session is sent after it was closed",
      !methods.includes("session/prompt"),
      methods.join(", ") || "(no frames)",
    );
    check(
      "…the prompt fails loudly instead of recreating the closed session",
      promptResult.status === "fulfilled"
        && promptResult.value.status === "rejected"
        && /closed/i.test(promptResult.value.message),
      JSON.stringify(promptResult),
    );

    // The positive control: the same process still serves a session that was
    // not closed, so the guard cannot be "reject every prompt".
    await race.attachSession(controlSession, handlers());
    const control = await race.prompt(controlSession, "still there?");
    check(
      "a prompt for a session that was not closed still works",
      typeof control.messageId === "string",
      JSON.stringify(control),
    );
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  the close/prompt race section could not run  — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    delete process.env.DSH_FAKE_HOLD_METHOD;
    delete process.env.DSH_FAKE_HOLD_SESSION;
    delete process.env.DSH_FAKE_HOLD_READY;
    delete process.env.DSH_FAKE_HOLD_RELEASE;
    delete process.env.DSH_FAKE_LOG;
    process.env.DSH_FAKE_MODE = "multi";
    try {
      race.kill();
      await race.waitForExit(3000);
    } catch {
      /* the fake bridge may already be gone; a failure here must not mask the assertions */
    }
  }
}

// ---------------------------------------------------------------------------
// Held orphan frames die with the session that produced them.
//
// `#orphanFrames` holds a frame whose producing session has no resolvable owner
// *yet*, and a per-bucket timer reports it after 5 s if the lineage never
// arrives. A session that is **closed** in the meantime will never resolve
// anything, so its bucket is a promise nobody can keep — and when the timer
// finally fires it reports "no ancestor announced it within the hold window",
// which is both the wrong cause (the conversation was closed) and a reference to
// a session that no longer exists. `detachSession` drops those buckets and their
// timers; this section is what proves it, because the only observable difference
// is a log line that must NOT appear.
//
// The positive control matters as much as the absence: an orphan bucket that
// belongs to a *different*, still-open session must still report at its TTL.
// Without it, "no log line" would also pass if the timers never fired at all.
console.log("\nheld orphan frames are dropped when their session closes");
{
  const { DshProcess } = require(join(buildDir, "server", "dsh-process.js"));
  const logs = [];
  // The `orphan` scenario answers a prompt with one frame for the prompted
  // session and one for a child of it — two buckets, one lineage.
  process.env.DSH_FAKE_MODE = "orphan";
  const closing = "orphan-closing-root";
  const keeping = "orphan-keeping-root";
  const orphans = new DshProcess({
    sessionId: "placeholder-not-a-session",
    cwd: process.cwd(),
    route: { provider: "fake", model: "fake" },
    onEvent: () => {},
    onStatus: () => {},
    onQuestion: async () => ({ answers: [] }),
    onLog: (line) => logs.push(line),
    onExit: () => {},
    onProtocolError: () => {},
  });
  try {
    // Start the child first: `prompt` needs a running process, and the frames the
    // scenario emits must be held by the *orphan* path rather than rejected for
    // having no bridge.
    await orphans.start();
    // Neither session is attached yet, so every frame the scenario emits is held:
    // that is the exact state `detachSession` has to clean up.
    await orphans.prompt(closing, "hold these");
    await orphans.prompt(keeping, "hold these too");
    await sleep(200);
    check(
      "the scenario produced held frames for both sessions",
      logs.every((line) => !line.includes("dropped")),
      `${logs.length} log line(s) before any TTL: ${logs.slice(0, 2).join(" | ") || "(none)"}`,
    );

    // Attach then detach the first one: `detachSession` is the path under test,
    // and it only runs for an attached session (unknown ids are ignored).
    await orphans.attachSession(closing, {
      onEvent: () => {},
      onStatus: () => {},
      onQuestion: async () => ({ answers: [] }),
      onExit: () => {},
    });
    orphans.detachSession(closing);

    // The TTL is 5 s in `dsh-process.ts`; wait past it plus margin.
    await sleep(5500);
    const reportsFor = (sessionId) =>
      logs.filter(
        (line) => line.includes("no ancestor announced it") && line.includes(`for unknown session ${sessionId};`),
      );
    check(
      "a detached session's held frames are dropped without a misleading report",
      reportsFor(closing).length === 0,
      reportsFor(closing).join(" | ") || "(no report)",
    );
    check(
      "…including the frames of its known descendants",
      reportsFor(`orphan-child-of-${closing}`).length === 0,
      reportsFor(`orphan-child-of-${closing}`).join(" | ") || "(no report)",
    );
    // The positive control: the untouched session's bucket still expires loudly,
    // so the absence above cannot be "the timer never ran".
    check(
      "an untouched session's held frames still report at the TTL (positive control)",
      reportsFor(keeping).length === 1,
      `${reportsFor(keeping).length} report(s): ${reportsFor(keeping).join(" | ") || "(none)"}`,
    );
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  the orphan section could not run  — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    // Back to the plugin-level scenario before anything else spawns a child.
    process.env.DSH_FAKE_MODE = "multi";
    try {
      await orphans.shutdown();
      await orphans.waitForExit(3000);
    } catch {
      /* the fake bridge exits on `shutdown`; a failure here must not mask the assertions */
    }
  }
}

// ---------------------------------------------------------------------------
// The provider half of the reference count.
//
// `#poolClaims` is the provider's own accounting: one claim per session open,
// returned on that session's close. It is what keeps the shared child alive while
// any conversation uses it and retires it when the last one leaves, so a claim
// that is taken twice or returned twice shows up as a child that never retires
// (or is killed under a live session).
//
// This used to be asserted by patching `ParkedSessions.prototype.hold/release`
// and counting the calls. Those were empty method shells kept alive by the
// counting itself: the check proved the shell was called, not that the provider's
// claims balanced — and deleting `#addPoolClaim` would still have been caught only
// because the shells happened to be called from the same place. The provider now
// exposes the count it actually retires on (`poolClaimCount`, a read-only
// getter), so the assertion reads the number the shutdown decision reads.
//
// The connection is created below; this is where its counts get recorded.
/** The live provider connection, so the claim assertions can read its count. */
let conn;

// The fake bridge records every frame it receives (with its own pid) when
// `DSH_FAKE_LOG` names a file. Arming it *before* the first open is what makes
// the single-process assertion possible: the log then contains the spawn frames
// of both sessions, and two distinct pids would mean one child per session.
const frameLog = join(process.env.DSH_HOME, "frames.jsonl");
process.env.DSH_FAKE_LOG = frameLog;

conn = await registration.connect({ capabilities: ["prompt.message", "session.subsession"] });
conn.onEvent((event) => pluginEvents.push(event));

/** Open one provider session and wait for it to be ready. */
async function openSession(sessionId) {
  const mark = pluginEvents.length;
  await conn.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    config: { cwd: process.cwd(), mode: "build" },
    history: "skip",
  });
  try {
    await waitFor(
      pluginEvents.slice(mark),
      (event) => event.type === "session.ready" && event.sessionId === sessionId,
    );
  } catch (error) {
    const failures = pluginEvents
      .slice(mark)
      .filter((event) => event.type === "request.failed" || event.type === "session.runtime_failed");
    console.error(
      `open ${sessionId} failed: ${failures.map((event) => event.error?.message ?? event.type).join(" | ")}`,
    );
    throw error;
  }
}

console.log("two sessions, one shared bridge process");
await openSession(rootA);
await openSession(rootB);
// Snapshot the claim count while both are open. Read here rather than later
// because the assertions below run after A has been closed, when the number has
// already changed — and "2 then 1" is the pairing, not "1 at some point".
const claimCounts = { afterTwoOpens: conn.poolClaimCount };
{
  // Both sessions must reach ready on the *same* fake bridge process. The fake
  // bridge logs every frame with its pid, so two distinct pids would mean the
  // plugin spawned a child per session — the arrangement this change removes.
  check("both sessions opened", true, `${rootA}, ${rootB}`);
  if (existsSync(frameLog)) {
    const frames = readFileSync(frameLog, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
    // Which processes are involved, and what each one did.
    //
    // "Every pid in the log is the same pid" is the **wrong assertion**: the
    // provider also spawns short-lived probes (`probeProcess`, `initializeRoute:
    // false`) to read the catalog and to archive — they are legitimate, they
    // never carry a session, and counting them would demand a single process
    // where two are correct.
    //
    // The claim this check exists for is narrower: **the sessions share one
    // process**. So a pid is a "session carrier" when it received an
    // `initialize` (the per-process handshake) or a `session/prompt` for a real
    // session id — that is exactly the traffic a per-session child would
    // produce, and exactly what a probe never sends.
    const byPid = new Map();
    for (const frame of frames) {
      if (!byPid.has(frame.pid)) byPid.set(frame.pid, []);
      byPid.get(frame.pid).push({
        method: frame.method,
        sessionId: frame.params?.sessionId,
      });
    }
    const carriers = [...byPid.entries()].filter(([, calls]) =>
      calls.some((call) => call.method === "initialize" || call.method === "session/prompt"),
    );
    const describe = [...byPid.entries()]
      .map(([pid, calls]) => {
        const methods = [...new Set(calls.map((call) => call.method))];
        return `pid ${String(pid)}: ${methods.slice(0, 4).join(",")}`;
      })
      .join(" | ");
    check(
      "…on a single bridge process",
      carriers.length === 1,
      `session carriers ${String(carriers.length)}; ${describe}`,
    );
    // And that one process really served both sessions: a single pid with only
    // one session in the log would pass the check above for the wrong reason.
    const sessionIds = new Set(
      frames.map((frame) => frame.params?.sessionId).filter((id) => typeof id === "string"),
    );
    check(
      "…and that process served both sessions",
      sessionIds.has(rootA) && sessionIds.has(rootB),
      [...sessionIds].join(", "),
    );
  } else {
    failed += 1;
    console.log("  FAIL  the fake bridge wrote no frame log  — DSH_FAKE_LOG was not honoured");
  }
}

console.log("\ntwo sessions, two answers, no cross-talk");
{
  const markA = pluginEvents.length;
  await conn.send({
    type: "session.prompt",
    sessionId: rootA,
    prompt: { clientMessageId: "prompt-A", input: { type: "message", content: [{ type: "text", text: "hello A" }] } },
  });
  await conn.send({
    type: "session.prompt",
    sessionId: rootB,
    prompt: { clientMessageId: "prompt-B", input: { type: "message", content: [{ type: "text", text: "hello B" }] } },
  });
  // The `multi` scenario emits one interleaved turn for every session the process
  // serves, so both answers arrive without a second prompt.
  await sleep(1200);

  const fresh = pluginEvents.slice(markA);

  // The event names are different on the two sides of the plugin, and mixing
  // them up silently filters everything out:
  //
  //   bridge -> plugin:  `session.event`  (a DSH frame; `dsh-process.ts` turns
  //                                       it into timeline rows)
  //   plugin -> Paseo:   `timeline.item`  (a `ProviderTimelineItem`)
  //
  // This file listens to what the *plugin emits*, so it must read
  // `timeline.item`, and the row lives at `event.item` — verified by driving the
  // plugin and dumping the payload, not guessed from the DSH frame shape:
  //
  //   { type: "assistant_message", id: "assistant:1:1",
  //     messageId: "assistant:1:1", text: "answer for <sessionId>" }
  //
  // The earlier version of this check looked for `session.event` and read
  // `event.event.data.message.content[0].text`, so it matched nothing and
  // reported the plugin as broken.
  const answersOf = (sessionId) =>
    fresh.filter(
      (event) =>
        event.type === "timeline.item"
        && event.sessionId === sessionId
        && event.item?.type === "assistant_message",
    );

  const answersA = answersOf(rootA);
  const answersB = answersOf(rootB);
  check("session A receives its own answer", answersA.length === 1, `${answersA.length}`);
  check("session B receives its own answer", answersB.length === 1, `${answersB.length}`);

  /** The text of a timeline row, whatever kind it is. */
  const textOf = (event) => event.item?.text;
  check(
    "A's answer names A",
    textOf(answersA[0] ?? {}) === `answer for ${rootA}`,
    String(textOf(answersA[0] ?? {})),
  );
  check(
    "B's answer names B",
    textOf(answersB[0] ?? {}) === `answer for ${rootB}`,
    String(textOf(answersB[0] ?? {})),
  );

  // The stronger claim: no event delivered under one session carries the other
  // session's text. Checking the answers alone would miss an event that was
  // routed to both.
  const leaked = fresh.filter((event) => {
    const text = textOf(event);
    if (typeof text !== "string" || !text.startsWith("answer for ")) return false;
    return text !== `answer for ${event.sessionId}`;
  });
  check("no event carries another session's text", leaked.length === 0, `${leaked.length} leaked`);

  // And each session's turn bookkeeping is its own.
  for (const [label, sessionId] of [["A", rootA], ["B", rootB]]) {
    const turns = fresh.filter(
      (event) => event.type === "session.turn" && event.sessionId === sessionId,
    );
    const started = turns.filter((event) => event.state === "started");
    const finished = turns.filter((event) => event.state !== "started");
    check(
      `session ${label} opens and closes exactly one turn`,
      started.length === 1 && finished.length === 1,
      `${started.length} started, ${finished.length} finished`,
    );
  }
}

console.log("\nclosing one session leaves the other working");
{
  // `session.close` at the provider level is what the daemon sends when an agent
  // is closed. The other session must be untouched: still open, still able to
  // prompt, still answered.
  const mark = pluginEvents.length;
  await conn.send({ type: "session.close", sessionId: rootA });
  await sleep(400);
  const afterClose = pluginEvents.slice(mark);
  check(
    "closing A emits no event for B",
    afterClose.every((event) => event.sessionId !== rootB),
    afterClose.map((event) => `${event.type}@${String(event.sessionId)}`).join(", ") || "(no events)",
  );

  // The provider's side of the reference count, checked at the point where both
  // halves must have happened: two sessions opened (two claims) and A has been
  // closed (its claim returned). `#dropPoolClaims` would also clear them, but it
  // only runs when the child dies, and the child is alive here — so a count of 1
  // proves one claim was returned rather than all of them being forgotten.
  check(
    "the provider takes one claim per opened session",
    claimCounts.afterTwoOpens === 2,
    `${String(claimCounts.afterTwoOpens)} claim(s) for 2 opened session(s)`,
  );
  check(
    "…and returns one when a session closes",
    conn.poolClaimCount === 1,
    `${String(conn.poolClaimCount)} claim(s) after closing 1 of 2 session(s)`,
  );
  check(
    "…so the shared child is still claimed, not free to kill",
    claimCounts.afterTwoOpens - conn.poolClaimCount === 1,
    `net ${String(claimCounts.afterTwoOpens - conn.poolClaimCount)} claim(s)`,
  );

  // B keeps working. The `multi` scenario is process-wide and only runs once, so
  // this prompt is answered by the bridge's ordinary root path — what matters is
  // that the prompt is accepted and the session is still alive.
  const beforePrompt = pluginEvents.length;
  await conn.send({
    type: "session.prompt",
    sessionId: rootB,
    prompt: { clientMessageId: "prompt-B-after-close", input: { type: "message", content: [{ type: "text", text: "still there?" }] } },
  });
  await sleep(800);
  const afterPrompt = pluginEvents.slice(beforePrompt);
  check(
    "B still accepts a prompt after A is closed",
    !afterPrompt.some(
      (event) =>
        event.type === "request.failed"
        && (event.requestId === "prompt-B-after-close" || event.clientMessageId === "prompt-B-after-close"),
    ),
    afterPrompt
      .filter((event) => event.type === "request.failed")
      .map((event) => `${event.requestId}: ${event.error?.message}`)
      .join(" | ") || "(accepted)",
  );
  check(
    "B reports no runtime failure",
    !afterPrompt.some((event) => event.type === "session.runtime_failed"),
    afterPrompt.filter((event) => event.type === "session.runtime_failed").map((event) => event.error?.message).join(" | ") || "(none)",
  );

  // And a prompt for the closed session must not silently succeed, and must not
  // be answered under any other session.
  //
  // The row the plugin emits is `timeline.item`, with the text at
  // `event.item.text` — the same shape `answersOf` reads earlier in this file (see
  // the comment there for the dumped payload). The previous version of this check
  // read `event.event?.type`, a field that **never exists** on a provider event
  // (`event.event` is a DSH frame field, not a `ProviderEvent` one), so
  // `answeredAsB` was always false and the assertion could not fail.
  const answerRows = (list) =>
    list.filter((event) => event.type === "timeline.item" && event.item?.type === "assistant_message");

  // Positive control first. Without it, a renamed field (exactly the bug above)
  // would make "no answer for the closed session" pass forever. A live prompt must
  // produce a row this filter can see.
  const controlMark = pluginEvents.length;
  await conn.send({
    type: "session.prompt",
    sessionId: rootB,
    prompt: { clientMessageId: "prompt-B-control", input: { type: "message", content: [{ type: "text", text: "control" }] } },
  });
  await sleep(800);
  const control = answerRows(pluginEvents.slice(controlMark));
  check(
    "the answer filter sees a live answer (positive control)",
    control.length === 1 && control[0].sessionId === rootB && control[0].item?.text === `answer for ${rootB}`,
    `${control.length} row(s): ${control.map((event) => `${String(event.sessionId)}:${String(event.item?.text)}`).join(" | ") || "(none)"}`,
  );

  const beforeClosed = pluginEvents.length;
  await conn.send({
    type: "session.prompt",
    sessionId: rootA,
    prompt: { clientMessageId: "prompt-A-after-close", input: { type: "message", content: [{ type: "text", text: "anyone home?" }] } },
  });
  await sleep(600);
  const afterClosed = pluginEvents.slice(beforeClosed);
  const answeredAfterClose = answerRows(afterClosed);
  check(
    "a prompt for the closed session is answered nowhere",
    answeredAfterClose.length === 0,
    answeredAfterClose.map((event) => `${String(event.sessionId)}:${String(event.item?.text)}`).join(" | ") || "(no answer row)",
  );
  check(
    "…and specifically never lands on B",
    answeredAfterClose.every((event) => event.sessionId !== rootB),
    answeredAfterClose.filter((event) => event.sessionId === rootB).map((event) => String(event.item?.text)).join(" | ") || "(nothing under B)",
  );
  // The other half of "never silently succeeds": the prompt has to fail visibly
  // for the session it was sent to. Either shape counts — the point is that the
  // user sees a failure instead of a prompt that vanished.
  check(
    "…and the closed session's prompt fails loudly instead of vanishing",
    afterClosed.some(
      (event) =>
        (event.type === "session.runtime_failed" && event.sessionId === rootA)
        || (event.type === "session.prompt_result" && event.sessionId === rootA && event.result?.type === "failed"),
    ),
    afterClosed.map((event) => `${event.type}@${String(event.sessionId)}`).join(", ") || "(no events)",
  );
}

// ---------------------------------------------------------------------------
// A per-session env the shared child cannot apply, reported where it is visible.
//
// The environment is handed to `dsh` at spawn and there is no per-session channel
// for it, so the second session of a connection always runs with the first one's
// env. That divergence used to be stderr-only — a channel the user never reads —
// which made "my FOO=bar did nothing" have no symptom at all.
//
// Three things have to be true at once, and the latter two are the easy ones to
// get wrong. The warning must fire for a key the caller really set; it must
// **not** fire for the keys the daemon injects per agent (`PASEO_AGENT_ID`,
// `PASEO_AGENT_CWD` and `PASEO_WORKSPACE_ID` — host 0.16's `agentIdentityEnv` in
// `agent-manager.js`), whose values differ between two agents by design and would
// otherwise turn the warning into per-open noise; and the shared child must not
// hold **any** of them at all, because a process-wide environment can only carry
// the first session's identity and a wrong one is worse than none — the `paseo`
// CLI reads `PASEO_AGENT_ID` as the calling agent and `PASEO_WORKSPACE_ID` as the
// default workspace, so a stale value files work under the wrong agent/workspace.
//
// A fresh connection is used so the pool's spawn env is this section's to choose:
// the difference is computed against the env the child was **spawned** with, and
// the connection above already spawned one with the harness's own env.
console.log("\na per-session env the shared process cannot apply");
{
  // The caller of this check is itself a DSH shell: a real one carries the bridge's
  // per-execution facts (`DSH_PASEO_AGENT_ID` / `..._CWD` / `..._WORKSPACE_ID`) in
  // its process environment, and the generated `BASH_ENV` maps them back to the
  // real `PASEO_*` names in every non-interactive bash. That is a second way into
  // the shared child — one that removing the three `PASEO_*` keys cannot cover —
  // so this section arms those keys itself instead of depending on how the check
  // happened to be started.
  process.env.DSH_PASEO_AGENT_ID = "outer-agent-id";
  process.env.DSH_PASEO_AGENT_CWD = process.cwd();
  process.env.DSH_PASEO_WORKSPACE_ID = "outer-workspace-id";
  process.env.DSH_PASEO_AGENT_PROVIDER = "outer-provider";
  process.env.DSH_PASEO_AGENT_MODE = "outer-mode";
  process.env.DSH_PASEO_HUB_CONFIG_JSON = '{"outer":true}';
  process.env.DSH_BB_THREAD_STORAGE = "/tmp/outer-thread-storage";
  process.env.DSH_PASEO_THREAD_STORAGE = "/tmp/outer-thread-storage";
  const envConn = await registration.connect({ capabilities: ["prompt.message"] });
  const envEvents = [];
  envConn.onEvent((event) => envEvents.push(event));
  const openWith = async (sessionId, cwd, env) => {
    const mark = envEvents.length;
    await envConn.send({
      type: "session.open",
      requestId: `env-open-${sessionId}`,
      sessionId,
      config: { cwd, mode: "build", env },
      history: "skip",
    });
    await waitFor(
      envEvents.slice(mark),
      (event) => event.type === "session.ready" && event.sessionId === sessionId,
    );
    // The open warnings are emitted right after `session.ready`, in the same
    // synchronous publish step — but they go through `#notice`, which emits one
    // event per warning, so give the event loop a turn before reading them.
    await sleep(150);
    return envEvents
      .slice(mark)
      .filter((event) => event.type === "session.notice" && event.sessionId === sessionId);
  };

  // Both directories must exist: the provider spawns a probe process with the
  // session's cwd, and a missing directory fails the open for a reason unrelated
  // to what is being asserted here.
  const cwdA = process.cwd();
  const cwdB = process.env.DSH_HOME;
  // A non-identity key the harness itself controls. Every open carries the same
  // value, so it can never be a divergence; its presence in the child is what
  // shows the identity-key removal is selective rather than "the child got an
  // empty env". (`DSH_SPAWN_ENV_MARKER` covers the same ground from the parent's
  // environment.)
  const appliedKey = "DSH_MULTI_SESSION_APPLIED_KEY";
  const appliedValue = "applied-by-first-session";

  // The first open of this connection defines the spawn env, exactly as the first
  // session of a real connection does — including Paseo Hub's per-execution
  // launchEnv keys, which must not leak into the shared child or trigger env
  // warnings for later ordinary sessions.
  const first = await openWith("env-first", cwdA, {
    PASEO_AGENT_ID: "agent-first",
    PASEO_AGENT_CWD: cwdA,
    PASEO_WORKSPACE_ID: "workspace-first",
    PASEO_AGENT_PROVIDER: "deepseek-harness-native",
    PASEO_AGENT_MODE: "build",
    PASEO_HUB_CONFIG_JSON: '{"triggers":[{"name":"first-hub-run"}]}',
    BB_THREAD_STORAGE: "/tmp/paseo-thread-storage/first",
    PASEO_THREAD_STORAGE: "/tmp/paseo-thread-storage/first",
    [appliedKey]: appliedValue,
  });
  check(
    "the first session of a connection gets no env warning",
    first.every((event) => event.notice?.title !== "会话环境变量未生效"),
    first.map((event) => String(event.notice?.title)).join(" | ") || "(no notice)",
  );

  // What the child process was actually started with, read from the wrapper's
  // record. The warning above is computed from the requested env; this is the
  // other half — the value that really reached `dsh`.
  const spawnEnvs = () => {
    let text;
    try {
      text = readFileSync(spawnEnvLog, "utf8");
    } catch {
      return [];
    }
    const records = [];
    let current;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      if (line.startsWith("pid ")) {
        current = { pid: line.slice(4), env: {} };
        records.push(current);
        continue;
      }
      const eq = line.indexOf("=");
      if (current !== undefined && eq > 0) current.env[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return records;
  };
  let childSpawnEnv;
  for (let attempt = 0; attempt < 40 && childSpawnEnv === undefined; attempt += 1) {
    childSpawnEnv = spawnEnvs().find(
      (record) => record.env[appliedKey] === appliedValue,
    );
    if (childSpawnEnv === undefined) await sleep(50);
  }
  const shownSpawnEnv = JSON.stringify(childSpawnEnv?.env ?? null);
  // Two positive controls before the negative ones: the record itself is live,
  // and a **non-identity** key from the first open really did reach the child, so
  // three green "absent" checks cannot be "the wrapper recorded nothing" or "the
  // child got an empty env".
  check(
    "the spawn-env record reaches the child at all",
    childSpawnEnv !== undefined
      && childSpawnEnv.env.DSH_SPAWN_ENV_MARKER === process.env.DSH_SPAWN_ENV_MARKER,
    shownSpawnEnv,
  );
  check(
    "a regular key from the first open still reaches the child",
    childSpawnEnv !== undefined && childSpawnEnv.env[appliedKey] === appliedValue,
    shownSpawnEnv,
  );
  // The point of this section: none of the daemon's per-agent identity keys may
  // ride into a process serving several agents. Restoring any one of them (a
  // mutation) turns exactly that key's check red.
  for (const identityKey of [
    "PASEO_AGENT_ID",
    "PASEO_AGENT_CWD",
    "PASEO_WORKSPACE_ID",
    "PASEO_AGENT_PROVIDER",
    "PASEO_AGENT_MODE",
    "PASEO_HUB_CONFIG_JSON",
    "BB_THREAD_STORAGE",
    "PASEO_THREAD_STORAGE",
  ]) {
    check(
      `…but not ${identityKey}: the shared child cannot honour a per-session identity`,
      childSpawnEnv !== undefined && !(identityKey in childSpawnEnv.env),
      shownSpawnEnv,
    );
  }
  // And not the bridge's own names either. They are what the outer DSH shell
  // carries, and the child gets a `BASH_ENV` (so its bash tools see their own
  // session's identity) — that script re-exports `PASEO_*` from `DSH_PASEO_*` the
  // moment any bash starts, so keeping them leaks the OUTER agent's identity past
  // the removal of the `PASEO_*` keys.
  for (const outerKey of [
    "DSH_PASEO_AGENT_ID",
    "DSH_PASEO_AGENT_CWD",
    "DSH_PASEO_WORKSPACE_ID",
    "DSH_PASEO_AGENT_PROVIDER",
    "DSH_PASEO_AGENT_MODE",
    "DSH_PASEO_HUB_CONFIG_JSON",
    "DSH_BB_THREAD_STORAGE",
    "DSH_PASEO_THREAD_STORAGE",
  ]) {
    check(
      `…and not ${outerKey} either: BASH_ENV would re-export it as ${outerKey.slice(4)}`,
      childSpawnEnv !== undefined && !(outerKey in childSpawnEnv.env),
      shownSpawnEnv,
    );
  }

  // **The red case this entry exists for**: a second session in a different cwd.
  // The daemon gives it its own `PASEO_AGENT_CWD`, so before the exemption it was
  // reported as a broken environment on every multi-project connection.
  const second = await openWith("env-second-other-cwd", cwdB, {
    PASEO_AGENT_ID: "agent-second",
    PASEO_AGENT_CWD: cwdB,
    PASEO_WORKSPACE_ID: "workspace-second",
    BB_THREAD_STORAGE: "/tmp/paseo-thread-storage/second",
    PASEO_THREAD_STORAGE: "/tmp/paseo-thread-storage/second",
    [appliedKey]: appliedValue,
  });
  check(
    "a session in a different cwd gets no env warning",
    second.every((event) => event.notice?.title !== "会话环境变量未生效"),
    second.map((event) => `${String(event.notice?.title)}: ${String(event.notice?.description)}`).join(" | ")
      || "(no notice)",
  );

  // Same cwd, different workspace: the daemon supports several workspaces per
  // directory, so this is the per-agent difference `PASEO_AGENT_CWD` cannot show.
  // Before the workspace id was exempted it read as a broken environment here.
  const fourth = await openWith("env-fourth-other-workspace", cwdB, {
    PASEO_AGENT_ID: "agent-fourth",
    PASEO_AGENT_CWD: cwdB,
    PASEO_WORKSPACE_ID: "workspace-fourth",
    [appliedKey]: appliedValue,
  });
  check(
    "a session in a different workspace gets no env warning",
    fourth.every((event) => event.notice?.title !== "会话环境变量未生效"),
    fourth.map((event) => `${String(event.notice?.title)}: ${String(event.notice?.description)}`).join(" | ")
      || "(no notice)",
  );

  // The positive control for the warning itself. The value is a sentinel so the
  // "no value on the timeline" assertion has something specific to look for: a
  // check for "no long string" would pass on a truncated value, and one for a
  // common word would pass on a title that happened to contain it.
  const envKey = "DSH_MULTI_SESSION_PROBE_KEY";
  const envValue = "probe-value-must-not-be-echoed-9f2c";
  const third = await openWith("env-third-custom", cwdB, {
    PASEO_AGENT_ID: "agent-third",
    PASEO_AGENT_CWD: cwdB,
    PASEO_WORKSPACE_ID: "workspace-third",
    [appliedKey]: appliedValue,
    [envKey]: envValue,
  });
  const warnings = third.filter((event) => event.notice?.title === "会话环境变量未生效");
  check(
    "a session with a custom env key gets the warning",
    warnings.length === 1,
    `${String(warnings.length)} warning(s): ${third.map((event) => String(event.notice?.title)).join(" | ") || "(none)"}`,
  );
  const text = warnings.map((event) => String(event.notice?.description ?? "")).join(" ");
  check(
    "…naming the key that did not take effect",
    text.includes(envKey),
    JSON.stringify(warnings[0]?.notice?.description ?? ""),
  );
  check(
    "…and never the value it would have had",
    text !== "" && !text.includes(envValue),
    JSON.stringify(warnings[0]?.notice?.description ?? ""),
  );
  // From the other direction: this open's per-agent keys differ from the spawn
  // env's (the first session's workspace id was requested but dropped, and this
  // session sets none at all), so a warning that listed them would be listing
  // exactly the noise the exemption removes.
  check(
    "…and not the keys the daemon or Paseo Hub injects per session",
    text !== ""
      && !text.includes("PASEO_AGENT_ID")
      && !text.includes("PASEO_AGENT_CWD")
      && !text.includes("PASEO_WORKSPACE_ID")
      && !text.includes("PASEO_AGENT_PROVIDER")
      && !text.includes("PASEO_AGENT_MODE")
      && !text.includes("PASEO_HUB_CONFIG_JSON")
      && !text.includes("BB_THREAD_STORAGE")
      && !text.includes("PASEO_THREAD_STORAGE"),
    JSON.stringify(warnings[0]?.notice?.description ?? ""),
  );

  await envConn.close();
}

await conn.close();

console.log(`\n  ${passed}/${passed + failed} passed`);
if (skipped.length > 0) {
  console.log(`  skipped: ${skipped.join("; ")}`);
}
if (failed > 0) {
  console.log(`  ${failed} FAILED`);
  process.exit(1);
}
