#!/usr/bin/env node
/**
 * A scripted stand-in for `dsh --profile paseo`, driving the Paseo plugin over
 * the bridge protocol with no real DSH, no model, and no subagent.
 *
 * It speaks the newline-delimited JSON-RPC of `dsh-bridge/lib/transport.js`
 * (see `server.js`). `DSH_FAKE_MODE` selects what it emits:
 *   live     (default) after the first `session/prompt`, replay a scenario:
 *            two nested children (child-B under child-A), child-A's messages,
 *            tools, a failed `turn/end`, a stray event for an unknown session,
 *            two `paseo/question` requests sharing one callId (root + child-A),
 *            and the root's own turn
 *   team     after the first prompt, open one live child (`team-child-R`) and
 *            leave it running, and a second (`team-child-I`) that runs and goes
 *            idle — the team pill's running overlay is read from exactly this
 *            (`harness/team-server-check.cjs`).
 *   reuse    two turns on the same native child sessions, the shape a reused
 *            DSH teammate produces. `reuse-child-R` gets both live signals each
 *            turn (agent status *then* the session's own `turn/start`), with
 *            turn 2 carrying only the status; `reuse-child-V` gets only the
 *            `turn/start` bracket and **no** `session.status` at all, which is
 *            the frame a bridge holds for a child whose label it has not learned
 *            yet. `harness/subagent-check.cjs` pins that every turn announces
 *            `session.turn started` exactly once, from either signal.
 *   early    emit a child-opened + child event right after the parent's first
 *            session request, before the plugin emits `session.ready`
 *   nested   after the root is ready, report a grandchild (and great-grandchild)
 *            *before* its parent's child-opened, with its earliest message and
 *            status first, so the plugin must hold and release the subtree.
 *            The three notices still carry DSH 0.2.2-rc.2+'s `name`/`path` the
 *            way a pre-revert (or any foreign) bridge sends them — this plugin
 *            ignores both (a child row is label-only since the 2026-11-15
 *            revert), so the scenario pins that unknown identity keys change
 *            nothing
 *   name-missing
 *            the rc.1 shape (a child notice with only a creation label) plus a
 *            notice whose `name`/`path` are not strings: a foreign bridge's
 *            fields must be ignored without crashing, and the row still opens
 *            on its label
 *   catalog-tree / catalog-tree-early
 *            the real order one level deeper: a child's notice+label, then a
 *            catalog fact naming it on its **parent's** channel (the root for a
 *            direct child, a child session for a grandchild). `catalog-tree-early`
 *            emits the out-of-order shape — the grandchild's notice and the
 *            catalog fact naming it before the notice of the child that parents
 *            it — but the plugin never sees that order: its orphan hold
 *            re-delivers a notice whose parent is unknown once that parent's
 *            notice arrives (`paseo-plugin/server/dsh-process.ts` `#holdOrphan`).
 *            The catalog fact is ignored either way; the scenario pins that it
 *            changes no title and that the parent gate still orders the row
 *   name-bound-gated
 *            the label gate holds a label-less notice while its frames pile up,
 *            then the child's own descriptor supplies the label at 850 ms: the
 *            row opens on that label with every frame accounted for. The catalog
 *            name machinery is gone (2026-11-15), so this scenario only pins the
 *            label gate itself
 *   catalog-none
 *            no catalog fact ever: a label-only child notice followed by eight
 *            frames and one root marker. The notice carries a label, so the row
 *            opens immediately — **before** the marker; nothing waits for a
 *            catalog name any more
 *   catalog-late
 *            the real rc.3 order: the child notice carries only its label, the
 *            child emits a frame or two, and only then does the parent's
 *            `subagent/catalog` v3 fact arrive. The row must already be open with
 *            `title = label` and no `description`, and the late fact must change
 *            neither field (the second line was reverted on 2026-11-15)
 *   catalog-after-flush
 *            the rc.3 interleaving a daemon log measured: the child notice
 *            (label only), then one IPC batch of ten child frames, then the
 *            parent's catalog v3 fact 3 ms later. The row opens on the label
 *            immediately, every frame arrives in order, and the late name
 *            changes nothing
 *   catalog-name-early-gated
 *            a label-less notice followed immediately by the catalog fact that
 *            names it (twice), with the child's own descriptor 850 ms later: the
 *            name is ignored, the label gate releases on the descriptor, and the
 *            row opens with that label only
 *   catalog-absent
 *            the rc.1 shape: a label-only child notice, a v2 catalog fact with no
 *            name, and a root frame right behind it. The child opens immediately
 *            with `title = label` and no `description`
 *   name-only
 *            a child with a `name` but **no** label (the label gate holds it and
 *            it opens untitled after 40 frames — a name is not a title) and one
 *            whose label equals its name (still one line, no `description`)
 *   replay   answer `paseo/subagents`/`paseo/history` (child-A has an inherited
 *            fork prefix) so a reopen can rebuild the tree; the listing also
 *            carries a killed child whose log stops inside a turn with no
 *            terminal, and a live child with the same shape that the bridge
 *            announces during the open, so the two can be told apart. Rows still
 *            carry `name` (the plugin's team roster reads it) and sometimes
 *            `path` (ignored), so the replay path is asserted against a listing
 *            that looks like a real rc.3 reopen
 *   replay-hang
 *            answer `paseo/subagents` with one child (`child-H`) whose log read
 *            (`paseo/history`) parks until the test writes
 *            `<DSH_FAKE_MODE_FILE>.replay-hang-release`; a wedged bridge then
 *            holds the open's pre-ready replay past its budget and the test can
 *            release it
 *   error    answer `paseo/subagents` with `available: false` and an error
 *   history-error
 *            reject `paseo/history` (transport failure, not `available:false`)
 *            so an unreadable replay must become a user-visible notice
 *   preset-reject
 *            advertise presets but have `paseo/config/set` keep the old one,
 *            the silent refusal shape the plugin must report
 *   plan-error
 *            reject `paseo/plan/set` so the open-time mode reconciliation
 *            failure has a visible path
 *   steer    hold one root turn open while a foreground child runs, so a steer
 *            sent into that turn can be judged against the turn id the daemon
 *            bound at prompt time; the running status is emitted *before* the
 *            prompt reply, exactly as real DSH does, so the plugin knows the
 *            turn id when it answers. A steer ends the turn and the child.
 *   late     reply to the prompt *before* opening the turn — a synthetic,
 *            defensive order, *not* what real DSH does (there the running status
 *            precedes the reply, as in `steer`); it pins that the plugin names
 *            one turn in both the prompt result and `session.turn started`
 *            regardless of that cross-process ordering
 *   failonce refuse the first prompt, then run later ones normally, so a ghost
 *            turn id left behind by the failure would be observable
 *   cancel   hold a root turn open and keep emitting its output on a timer, so a
 *            `session.interrupt` arrives while the turn is unmistakably live.
 *            `session/cancel` then ends that turn the way real DSH does for
 *            `agent.cancel({kind:'user'})` — `turn/end` with
 *            `{kind:'aborted', reason:{kind:'user'}}`, then an idle status, and
 *            no further output for the turn. A later prompt still runs, so the
 *            check can prove the process and the conversation survived
 *   cancel-hang / cancel-reject
 *            like `cancel`, but the `session/cancel` request is not answered:
 *            `cancel-hang` parks it until the test writes
 *            `<DSH_FAKE_MODE_FILE>.cancel-hang-release` (then ends the turn), and
 *            `cancel-reject` answers it with an error. Both drive the plugin's
 *            bounded interrupt fallback: a live `session.turn canceled` and a
 *            `request.completed` without waiting for the 120 s transport bound
 *   stream   replay a growing `paseo/assistant-delta` stream (the bridge's
 *            transient assistant snapshot) followed by the durable
 *            `assistant/message` for the same turn/step, so the plugin's
 *            folding into one stable item id can be asserted without a model
 *   retry    as `stream`, then a second attempt of the SAME turn/step that
 *            starts over from an empty snapshot and settles durably. DSH does
 *            this when a request fails after text has already streamed, and it
 *            is the case that used to glue both attempts' text into one row.
 *            Each attempt carries its own `attempt` value, exactly as the real
 *            bridge forwards DSH's `attemptId`; the durable copy carries none
 *            (it is a DSH event, not a stream frame)
 *   image    replay two `read_image`-shaped `tool/result`s whose messages carry
 *            `{type:"image", attachment}` content blocks: one block the bridge
 *            stamped with `hostPath`, one it could not resolve. The plugin must
 *            emit exactly one markdown-image `assistant_message` for the first
 *            and none for the second
 *   crash    exit(1) the instant a `session/prompt` arrives, without replying and
 *            without reading the rest of the frame in flight. Drives the
 *            asynchronous EPIPE on the plugin's `stdin.write` — the uncaught
 *            error that used to kill the whole daemon. `harness/process-crash-check.mjs`
 *   orphan   answer a prompt with a frame for the prompted session and one for a
 *            child of it, so a session detached in that window leaves held
 *            orphan frames behind. Drives `detachSession`'s cleanup (L1-6)
 *   mcp-late refuse `paseo/mcp/set` the way the real bridge does when the
 *            session's agent already exists (it throws; it does not answer
 *            `mounted: false`). Drives the plugin's loud-failure path (L6-6)
 *
 * `DSH_FAKE_LOG` (a file path) records every request frame, so a test can assert
 * at the protocol boundary how many times a prompt was actually delivered.
 * `DSH_FAKE_ARGV` (a file path) records this process's launcher arguments and,
 * when `--patch <path>` is present, that file's content — the only way a check
 * can see what the plugin handed DSH at boot.
 *
 * Outside the scenarios it also answers the two bridge requests the plugin makes
 * without a turn, whose shapes mirror `dsh-bridge/lib/server.js`:
 * `paseo/sessions` — the import list (`{available, sessions:[{sessionId, cwd?,
 * title?, preview?, updatedAt?}]}`), which the provider turns into persistence
 * handles for Paseo's "Import session"; `paseo/revert` — the rewind receipt
 * (`{kind:"success", text}`), where a `token.messageId` of `revert-unknown`
 * fails the way the real bridge fails an unresolvable target (a JSON-RPC error
 * the plugin surfaces as `request.failed`). Other tokens answer the file-half
 * shapes the real bridge sends on a partial rewind: `revert-plan-failed` (the
 * restore plan failed; `files.error`, empty `rescueDir`), `revert-skipped-only`
 * (`files.skipped` names the only unrestored path), `revert-unrecoverable-only`
 * (a capture could not be taken; the path appears in `skipped` and its reason in
 * `unrecoverable`) and `revert-already-absent` (the only planned delete was
 * already gone — a complete rewind with nothing to report). `revert-files-counts`
 * is the ordinary complete restore: two paths in `restored` and one in
 * `deleted`, so the success notice's counts are asserted from real arrays rather
 * than from a number the fake also has to invent.
 *
 * Three methods are scripted through JSON files because the goal pill's checks
 * need to steer them between assertions while the shared child stays alive:
 * `DSH_FAKE_GOAL_FILE` drives `paseo/goal` (`{goal: <view>|null}`,
 * `{unknownMethod: true}`, `{missingService: true}`, `{throw: "<message>"}`),
 * `DSH_FAKE_COMMAND_FILE` drives `paseo/command/run`
 * (`{kind: "success"|"error", text}`), and `DSH_FAKE_PROJECTIONS_FILE` drives
 * `paseo/projections` (a `{kind:"sequenced", values:{…}}` snapshot,
 * `{unknownMethod: true}`, or `{throw: "<message>"}`; unset answers `null`). See
 * {@link goalScript}, {@link commandScript} and {@link projectionsScript} for
 * the exact shapes.
 *
 * ## The per-session `initialize` gate
 *
 * `session/prompt` refuses a session this process never saw an `initialize` for,
 * with the real bridge's wording (`server.js` `prompt()`), **by default**.
 * Without it the stand-in was more permissive than the thing it stands in for: a
 * plugin that forgot to send `initialize` with the session's own id — the bug
 * `f084c33` fixed, where every session opened and then failed its first prompt —
 * left `multi-session-check` and `concurrent-open-check` green, because the fake
 * never checked. Strict is the honest default; a script that is deliberately
 * testing the protocol layer *below* `initialize` (only
 * `fake-bridge-multi-check.mjs` today) opts out with
 * `DSH_FAKE_ALLOW_UNINITIALIZED=1`, and says so at its own call site.
 *
 * @module paseo-dsh/harness/fake-dsh-bridge
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

/**
 * The scenario this process should replay, read fresh on every access.
 *
 * It used to be a module-level constant captured at start. That was correct
 * while the plugin spawned one `dsh` child per session: every `session.open`
 * started a new process, which read whatever `DSH_FAKE_MODE` the test had set
 * by then. The plugin now keeps ONE shared child for the whole connection, so
 * the child starts during the first scenario and would then replay that
 * scenario's script forever — every later `DSH_FAKE_MODE` change in the test
 * process is invisible to it, because a spawned child's environment is frozen
 * at spawn time.
 *
 * `DSH_FAKE_MODE_FILE` is the escape hatch: when the test set it, the mode is
 * re-read from that file on each access, so the parent can steer a long-lived
 * child between scenarios. Without the file the environment is still honoured,
 * which keeps every single-scenario check working unchanged.
 */
function currentMode() {
  const file = process.env.DSH_FAKE_MODE_FILE;
  if (file !== undefined && file !== "") {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value !== "") return value;
    } catch {
      /* fall through to the environment */
    }
  }
  return process.env.DSH_FAKE_MODE ?? "live";
}
/** Resolved per use — see {@link currentMode}. */
const mode = () => currentMode();

/**
 * Read one JSON script file, re-read on every request.
 *
 * The same problem `DSH_FAKE_MODE_FILE` solves: the plugin keeps one shared
 * child, so a test cannot change the child's environment between assertions. A
 * file is the channel, and a missing or unparseable file means "no script" so a
 * half-written fixture degrades to the default instead of crashing the child.
 */
function scriptFile(envName) {
  const file = process.env[envName];
  if (file === undefined || file === "") return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Write a scripted-answer file back, so a later read sees the updated state.
 *
 * The settings scenarios are stateful (a set bumps a revision and an external
 * change flips a value); the scripted-file pattern everywhere else is read-only,
 * so this is the one writer.
 */
function writeScriptFile(envName, value) {
  const file = process.env[envName];
  if (file === undefined || file === "") return;
  writeFileSync(file, JSON.stringify(value));
}

/**
 * The scripted `paseo/settings/list` answer.
 *
 * `DSH_FAKE_SETTINGS_FILE` holds the whole list receipt the real bridge would
 * build from `settings.describe()`:
 * `{available, items:[{ns, moduleName, title, field:{path, value, revision}}]}`.
 * Unset answers `{available:false, items:[]}` — the "profile composes no
 * settings service" shape, which is what most checks want unless they opt in.
 */
function settingsScript() {
  return scriptFile("DSH_FAKE_SETTINGS_FILE");
}

/**
 * The scripted `paseo/settings/set` refusal.
 *
 * `DSH_FAKE_SETTINGS_FAIL_FILE` holds one bridge error envelope
 * (`{code, message}`), e.g. `{"code":"conflict","message":"..."}`. The real
 * bridge answers expected write failures as `{ok:false,error}` values (not
 * thrown JSON-RPC errors), so the plugin's readable-error path needs a stand-in
 * that can switch the failure on between assertions of one shared child.
 */
function settingsFailScript() {
  return scriptFile("DSH_FAKE_SETTINGS_FAIL_FILE");
}

/**
 * The bridge's "this profile composes no goal service" refusal, verbatim.
 *
 * Copied from the real bridge (`dsh-bridge/lib/server.js:3190`, `goal()`'s
 * `if (goals === undefined)` branch) rather than composed here: the plugin's
 * `goal_unavailable` grading matches the sentence, so a stand-in that invented
 * its own wording would let a contract drift pass this harness.
 * `harness/goal-server-check.cjs` asserts this constant equals the bridge
 * source, so the copy cannot go stale silently.
 */
const GOAL_SERVICE_MISSING_MESSAGE = "this DSH runtime composes no goal service";

/**
 * The scripted `paseo/goal` answer.
 *
 * `paseo/goal` is the bridge method the goal pill polls (DESIGN §1.1); this
 * stand-in answers the shape the real bridge does — `{goal: GoalView|null}` —
 * and can be steered through the failure shapes the plugin's grading depends on:
 *
 * - `{goal: <view>|null}`: the service's answer, passed through;
 * - `{unknownMethod: true}`: the bridge does not implement the method at all —
 *   thrown with the **real** bridge's wording, because the plugin's
 *   `bridge_too_old` classification matches that prefix and this stand-in's
 *   generic default says "fake bridge: unknown method", which is not the
 *   production sentence;
 * - `{missingService: true}`: the profile composes no goal service — thrown with
 *   {@link GOAL_SERVICE_MISSING_MESSAGE}, the real bridge's sentence, which is
 *   what maps to `goal_unavailable`;
 * - `{throw: "<message>"}`: any other thrown failure (a transport death, a
 *   disposal race), for the transient grading.
 *
 * Unset or unreadable answers `{goal: null}` — an accurate "no goal", which is
 * what a session that never created one returns.
 */
function goalScript() {
  return scriptFile("DSH_FAKE_GOAL_FILE");
}

/**
 * The scripted `paseo/command/run` answer.
 *
 * The goal pill's control buttons run `/goal pause|resume|clear|edit` through
 * this method. A scripted answer is how a check drives DSH's refusal shape
 * (`{kind: "error", text: "The goal command is not valid for the current
 * state…"}`) without a real runtime; unset keeps the historical success reply
 * the steer scenario already relies on.
 */
function commandScript() {
  return scriptFile("DSH_FAKE_COMMAND_FILE");
}

/**
 * The scripted `paseo/subagents` answer.
 *
 * The team pill's newer-generation roster comes from DSH's durable subagent
 * catalog, which the plugin reads through this existing bridge method. A script
 * lets a check drive the three answers that matter — catalog rows with
 * `name`/`label`/`mode`/parent, an explicit `{available:false, error}` refusal,
 * and a thrown read — without a real runtime. Unset keeps the scenario's
 * built-in listing below.
 */
function subagentsScript() {
  return scriptFile("DSH_FAKE_SUBAGENTS_FILE");
}

/**
 * The scripted `paseo/projections` answer.
 *
 * The goal pill's "now" line comes from DSH's `todos` session projection, read
 * through this existing bridge method (no bridge change). A script lets a check
 * drive the three answers that matter — a `{kind:"sequenced", values:{todos}}`
 * snapshot with an `in_progress` item, a snapshot whose `todos` is `null`
 * (DSH resets it every turn), and the bridge's unknown-key sentence for a
 * profile without the todo tool — plus any other thrown failure. Unset answers
 * `null`, which is what the real bridge returns for a session with no stored
 * log.
 */
function projectionsScript() {
  return scriptFile("DSH_FAKE_PROJECTIONS_FILE");
}

const LOG_PATH = process.env.DSH_FAKE_LOG;
const out = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method, params) => out({ jsonrpc: "2.0", method, params });

/**
 * Optional fixed listener, slow exit and exit journal, for the reload port race.
 *
 * The real `paseo` profile pins `webserver` to one fixed host:port (the user's
 * `cordis.patch.yml`; bookmarks and cookies depend on it), so only one `dsh`
 * process per `$DSH_HOME` can boot that profile: the second dies at profile start
 * with `listen EADDRINUSE … webserver (required)`. Both the resident shared child
 * and the throwaway probes boot the same profile, so a check needs a child that
 * actually holds a listener to reproduce it:
 *
 * - `DSH_FAKE_PORT` — bind that TCP port at startup. A second child on the same
 *   port writes the real profile-boot failure line to stderr and exits 1.
 * - `DSH_FAKE_EXIT_HOLD_MS` — keep the process (and its listener) alive this long
 *   after SIGTERM. `DshProcess.kill()` returns immediately and only SIGKILLs at
 *   +4 s, which is the teardown window a successor's spawn can land in.
 * - `DSH_FAKE_EXIT_LOG` — append `exit <pid> <epoch-ms>` when this process exits,
 *   so a check can assert spawn/exit ordering from outside the plugin.
 *
 * Unset (the default in every other check) means no listener, no hold, no journal.
 */
const FAKE_PORT = process.env.DSH_FAKE_PORT;
if (FAKE_PORT !== undefined && FAKE_PORT.trim() !== "") {
  const server = createServer();
  server.on("error", (error) => {
    process.stderr.write(
      `dsh web: startup failed: listen ${String(error?.code ?? "error")}: ${String(error?.message ?? error)}\n`,
    );
    setTimeout(() => process.exit(1), 20);
  });
  server.listen(Number(FAKE_PORT), "127.0.0.1");
}
const FAKE_EXIT_HOLD_MS = (() => {
  const raw = Number(process.env.DSH_FAKE_EXIT_HOLD_MS ?? "0");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
})();
if (FAKE_EXIT_HOLD_MS > 0) {
  // Hold the listener past SIGTERM: this is the window `probe.kill()` opens in
  // production while the killed probe is still tearing the profile down.
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), FAKE_EXIT_HOLD_MS);
  });
}
const FAKE_EXIT_LOG = process.env.DSH_FAKE_EXIT_LOG;
if (FAKE_EXIT_LOG !== undefined && FAKE_EXIT_LOG !== "") {
  process.on("exit", () => {
    try {
      appendFileSync(FAKE_EXIT_LOG, `exit ${String(process.pid)} ${String(Date.now())}\n`);
    } catch {
      /* best effort: the journal is a check assertion, not protocol */
    }
  });
}

/**
 * Sessions this process has been initialized for, mirroring the real bridge's
 * `initializedSessions` (`dsh-bridge/lib/server.js:381`).
 *
 * Process-wide set, session ids as keys — exactly the real shape, and exactly
 * why it matters: `initialize` without a session id pins the process defaults
 * and admits nobody, so a plugin that sends only that form gets its first prompt
 * refused here just as it would in production.
 */
const initializedSessions = new Set();

/**
 * Whether `session/prompt` still requires a per-session `initialize`.
 *
 * Strict by default (see the module comment). The opt-out exists for one class of
 * caller: a script that drives this stand-in at the raw protocol layer and
 * deliberately sends no `initialize` at all, because the property under test
 * lives below it. It is read per call, like the mode, so a long-lived child can
 * be steered.
 */
function requiresInitialize() {
  const allow = process.env.DSH_FAKE_ALLOW_UNINITIALIZED;
  return !(allow === "1" || allow === "true");
}

/**
 * `DSH_FAKE_ARGV` (a file path) records this process's own launcher arguments
 * and, when the plugin passed `--patch <path>`, that file's content. No bridge
 * frame can show what the plugin handed DSH at boot, so a check that asserts
 * MCP injection has to read it from here.
 */
const ARGV_PATH = process.env.DSH_FAKE_ARGV;
if (ARGV_PATH !== undefined && ARGV_PATH !== "") {
  const argv = process.argv.slice(2);
  const patchIndex = argv.indexOf("--patch");
  const patchPath = patchIndex >= 0 ? argv[patchIndex + 1] : undefined;
  let patch;
  if (patchPath !== undefined) {
    try {
      patch = readFileSync(patchPath, "utf8");
    } catch (error) {
      patch = { error: String(error?.message ?? error) };
    }
  }
  writeFileSync(ARGV_PATH, JSON.stringify({ argv, patchPath, patch }, null, 2));
}

/**
 * Append one received request to `DSH_FAKE_LOG`, when the test asked for it.
 *
 * The pid is part of the record so a test can tell *which* process served a
 * request: a change routed to an already-running (parked) child must not be
 * confused with one a throwaway runtime carried.
 */
function logFrame(method, params) {
  if (LOG_PATH === undefined || LOG_PATH === "") return;
  appendFileSync(LOG_PATH, `${JSON.stringify({ pid: process.pid, method, params })}\n`);
}

/**
 * Every root session this process has been asked to drive, in first-seen order.
 *
 * One process may now carry several Paseo sessions (the plugin used to spawn a
 * `dsh` child per session; the one-process-multi-session work removes that). A
 * scripted stand-in must therefore stop treating the first session id it sees as
 * *the* root: `rootIds` records them all, and every scenario emits against the
 * session that triggered it rather than against a module-level singleton.
 *
 * `rootId` stays as "the session the scenario currently in flight is driving".
 * `handle()` sets it from the request's own `sessionId` before dispatching, so
 * the scenario bodies keep reading a plain variable instead of threading a
 * parameter through every `notify` call. It is no longer sticky across sessions:
 * a request for session B never inherits session A's id.
 */
const rootIds = [];
let rootId = null;
/**
 * Per-session scenario bookkeeping.
 *
 * These used to be module-level flags. That was correct while a process served
 * exactly one session, and silently wrong the moment two share one process: the
 * second session's first prompt would find `emitted` already true and emit
 * nothing at all, so a multi-session check would "pass" by observing silence.
 * Keying them by session id keeps each session's scenario independent.
 */
const scenarioState = new Map();
/**
 * Sessions a completed rewind made shorter, process-wide.
 *
 * Not `scenarioState`: the host closes the provider session and reopens it, and
 * `session/close` drops that bag on purpose (a reopen must start clean). What a
 * rewind made durable is exactly the state that has to survive that close — the
 * real bridge reads it back from the session log, so this stands in for the log.
 */
const rewoundSessions = new Set();
/** The state bag for `sessionId`, created on first use. */
function stateOf(sessionId) {
  let state = scenarioState.get(sessionId);
  if (state === undefined) {
    state = { emitted: false, liveChildEmitted: false, rootTurnOpen: false, promptAttempts: 0, cancelPrompts: 0, cancelSteps: 0 };
    scenarioState.set(sessionId, state);
  }
  return state;
}
/** The cancel scenario's live output timer (one process-wide ticker is enough). */
let cancelTicker = null;

const childAEvents = () => [
  { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "child A prompt" }] } },
  { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "am1", content: [{ type: "text", text: "child A answer" }] }, usage: { inputTokens: 11, outputTokens: 22 } } },
  { type: "tool/call", seq: 3, data: { callId: "ca-1", name: "bash", arguments: { command: "echo a" } } },
  { type: "tool/result", seq: 4, data: { toolCallId: "ca-1", message: { content: [{ type: "text", text: "a" }] } } },
  { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "error", error: { message: "child A failed" } } } },
];
const childBEvents = () => [
  { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "bm1", content: [{ type: "text", text: "child B answer" }] } } },
  { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } } },
];
/**
 * A child killed mid-turn, in the exact shape a real killed subagent leaves
 * behind: the log stops on a `step/start`, the last turn was never closed with
 * `turn/end`, and one `tool/call` never got its `tool/result`.
 *
 * The shape is deliberately identical to a *live* child caught between steps,
 * because that is the point: DSH appends no "the process died" fact, so the log
 * alone cannot tell the two apart — only the live channel can.
 */
const killedChildEvents = () => [
  { type: "subagent/descriptor", seq: 0, data: { label: "Killed K" } },
  { type: "turn/start", seq: 1, data: { turn: 1 } },
  { type: "step/start", seq: 2, data: { turn: 1, step: 1 } },
  { type: "assistant/message", seq: 3, data: { turn: 1, step: 1, message: { id: "kk1", content: [{ type: "text", text: "killed child line" }] } } },
  { type: "tool/call", seq: 4, data: { turn: 1, step: 1, callId: "ck-1", name: "bash", arguments: { command: "sleep 999" } } },
  { type: "step/end", seq: 5, data: { turn: 1, step: 1 } },
  { type: "step/start", seq: 6, data: { turn: 1, step: 2 } },
];
/** The same unterminated shape, for a child the bridge *is* hosting live. */
const liveChildEvents = () => [
  { type: "subagent/descriptor", seq: 0, data: { label: "Live M" } },
  { type: "turn/start", seq: 1, data: { turn: 1 } },
  { type: "step/start", seq: 2, data: { turn: 1, step: 1 } },
  { type: "tool/call", seq: 3, data: { turn: 1, step: 1, callId: "cm-1", name: "bash", arguments: { command: "sleep 999" } } },
  { type: "step/end", seq: 4, data: { turn: 1, step: 1 } },
  { type: "step/start", seq: 5, data: { turn: 1, step: 2 } },
];
/** A child created but never started: no turn kind of evidence at all. */
const neverStartedChildEvents = () => [
  { type: "subagent/descriptor", seq: 0, data: { label: "No turn" } },
];
/** An open turn; its terminal is emitted *while* the history read is in flight. */
const racingChildEvents = () => [
  { type: "subagent/descriptor", seq: 0, data: { label: "Racing R" } },
  { type: "turn/start", seq: 1, data: { turn: 1 } },
  { type: "step/start", seq: 2, data: { turn: 1, step: 1 } },
];
const rootEvents = () => [
  { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "hello root" }] } },
  { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "rm1", content: [{ type: "text", text: "root answer" }] }, usage: { inputTokens: 1, outputTokens: 2 } } },
  { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } },
];

/**
 * Stored event times for replayed logs.
 *
 * The plugin must carry each stored event's `time` into its `timeline.item`
 * events as `timestamp`: Paseo stamps items with their arrival time when the
 * provider omits it, so without this every replayed row is stamped at reopen
 * time and each previous turn's "worked for" duration collapses to zero. The
 * fixed base + 1s spacing makes the expectation exact.
 */
const HISTORY_BASE_TIME = Date.UTC(2026, 0, 2, 3, 4, 5);
const withHistoryTimes = (events) => events.map((event, index) => (
  typeof event.time === "number" ? event : { ...event, time: HISTORY_BASE_TIME + index * 1000 }
));

/**
 * The `image` scenario: a `read_image` tool result carrying an image content
 * block, in the shape DSH writes one — a rendered text block plus
 * `{type:"image", attachment:{…}}`.
 *
 * The bridge appends `hostPath` (the attachment's durable absolute path) to a
 * block whose reference it can resolve, and the plugin turns that into an
 * `assistant_message` whose text is a markdown image. Two calls, so both halves
 * can be asserted: `img-1` is stamped, and the space in its path proves the
 * source is encoded segment by segment; `img-2` is not stamped (an attachment
 * store that could not resolve the reference) and must produce no row at all.
 */
const imageRootEvents = () => [
  { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "look at this picture" }] } },
  { type: "tool/call", seq: 2, data: { callId: "img-1", name: "read_image", arguments: { file_path: "/tmp/paseo-01.png" } } },
  {
    type: "tool/result",
    seq: 3,
    data: {
      toolCallId: "img-1",
      meta: { path: "/tmp/paseo-01.png" },
      message: {
        content: [
          { type: "text", text: "<path>/tmp/paseo-01.png</path>\n<type>image</type>\n<content>" },
          {
            type: "image",
            attachment: {
              attachmentId: "sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f0",
              mediaType: "image/png",
              bytes: 12344,
              width: 1600,
              height: 1000,
              name: "paseo-01.png",
            },
            hostPath: "/tmp/paseo dir/01 image.png",
          },
        ],
      },
    },
  },
  { type: "tool/call", seq: 4, data: { callId: "img-2", name: "read_image", arguments: { file_path: "/tmp/gone.png" } } },
  {
    type: "tool/result",
    seq: 5,
    data: {
      toolCallId: "img-2",
      meta: { path: "/tmp/gone.png" },
      message: {
        content: [
          { type: "text", text: "<path>/tmp/gone.png</path>\n<type>image</type>\n<content>" },
          {
            type: "image",
            attachment: {
              attachmentId: "sha256:ffffffffffffffffffffffffffffffff",
              mediaType: "image/png",
              bytes: 10,
              width: 1,
              height: 1,
              name: "gone.png",
            },
          },
        ],
      },
    },
  },
  { type: "turn/end", seq: 6, data: { turn: 1, reason: { kind: "completed" } } },
];

function question(id, sessionId, callId) {
  out({
    jsonrpc: "2.0",
    id,
    method: "paseo/question",
    params: {
      sessionId,
      callId,
      timed: false,
      questions: [{ id: "q1", question: "Pick one", header: "Pick", options: [{ label: "yes" }, { label: "no" }] }],
    },
  });
}

/**
 * The `multi` scenario: drive every session this process serves, one turn each,
 * interleaved.
 *
 * This is the only mode that exercises the property the one-process-multi-session
 * change exists to create — one `dsh` child carrying several Paseo sessions at
 * once. Every other mode drives a single root, so a regression that let one
 * session's events leak into another would pass them all.
 *
 * Each session gets a distinguishable answer (`answer for <sessionId>`) and its
 * own turn, emitted in a deliberately interleaved order: all the running
 * statuses first, then each session's message, then each turn end. A plugin that
 * routed by anything other than `sessionId` would cross the answers.
 */
async function emitMultiTurn(sessionId) {
  const state = stateOf(sessionId);
  state.multiTurn = (state.multiTurn ?? 0) + 1;
  const turn = state.multiTurn;
  notify("session.status", { sessionId, status: "running" });
  notify("session.event", {
    sessionId,
    event: {
      type: "assistant/message",
      seq: 1,
      data: { turn, step: 1, message: { id: `mm-${sessionId}-${turn}`, content: [{ type: "text", text: `answer for ${sessionId}` }] } },
    },
  });
  notify("session.event", {
    sessionId,
    event: { type: "turn/end", seq: 2, data: { turn, reason: { kind: "completed" } } },
  });
  notify("session.status", { sessionId, status: "idle" });
}

/** `team` mode: one child left running, one that ran and went idle, both live-hosted. */
async function emitTeam() {
  notify("session.child-opened", { sessionId: "team-child-R", parentSessionId: rootId, mode: "continuable", label: "Running R", cwd: "/tmp" });
  notify("session.status", { sessionId: "team-child-R", status: "running" });
  notify("session.child-opened", { sessionId: "team-child-I", parentSessionId: rootId, mode: "continuable", label: "Idle I", cwd: "/tmp" });
  notify("session.status", { sessionId: "team-child-I", status: "running" });
  notify("session.event", { sessionId: "team-child-I", event: { type: "turn/end", seq: 1, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "team-child-I", status: "idle" });
}

/**
 * `reuse` mode: one turn of two reused native children, invoked once per prompt.
 *
 * Both children are opened on the first turn and reused (same native session)
 * on the second — the teammate shape. The two children split the two live
 * signals a child turn now has:
 *
 * - `reuse-child-R` sends agent status **and** `turn/start` on the first turn
 *   (dedupe case) and only the agent status on the second (the pre-existing
 *   status path must keep working);
 * - `reuse-child-V` sends only the `turn/start` bracket, on both turns, and no
 *   `session.status` at all — the signal the bridge can hold for a label-less
 *   child, and the one the fix adds as a source.
 * - `reuse-child-W` is the reverse order: its `turn/start` bracket arrives
 *   **before** the agent status on both turns, so the latch must be
 *   order-independent (bracket first must not make the later status duplicate).
 *
 * @param turn - 1-based turn number, driven by the prompt count.
 */
async function emitReuseTurn(turn) {
  const root = rootId;
  const reuseR = "reuse-child-R";
  const reuseV = "reuse-child-V";
  const reuseW = "reuse-child-W";
  notify("session.status", { sessionId: root, status: "running" });
  if (turn === 1) {
    notify("session.child-opened", { sessionId: reuseR, parentSessionId: root, mode: "continuable", label: "Reuse R", cwd: "/tmp" });
    notify("session.child-opened", { sessionId: reuseV, parentSessionId: root, mode: "continuable", label: "Reuse V", cwd: "/tmp" });
    notify("session.child-opened", { sessionId: reuseW, parentSessionId: root, mode: "continuable", label: "Reuse W", cwd: "/tmp" });
  }
  // R: both signals for one turn; the duplicate started must be deduplicated.
  notify("session.status", { sessionId: reuseR, status: "running" });
  notify("session.event", { sessionId: reuseR, event: { type: "turn/start", seq: turn * 10, data: { turn } } });
  notify("session.event", {
    sessionId: reuseR,
    event: {
      type: "assistant/message",
      seq: turn * 10 + 1,
      data: { turn, step: 1, message: { id: `reuse-r-${turn}`, content: [{ type: "text", text: `reuse R turn ${turn}` }] } },
    },
  });
  notify("session.event", { sessionId: reuseR, event: { type: "turn/end", seq: turn * 10 + 2, data: { turn, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: reuseR, status: "idle" });
  // V: only the session's own bracket — no status frame anywhere.
  notify("session.event", { sessionId: reuseV, event: { type: "turn/start", seq: turn * 10 + 3, data: { turn } } });
  notify("session.event", {
    sessionId: reuseV,
    event: {
      type: "assistant/message",
      seq: turn * 10 + 4,
      data: { turn, step: 1, message: { id: `reuse-v-${turn}`, content: [{ type: "text", text: `reuse V turn ${turn}` }] } },
    },
  });
  notify("session.event", { sessionId: reuseV, event: { type: "turn/end", seq: turn * 10 + 5, data: { turn, reason: { kind: "completed" } } } });
  // W: the bracket arrives before the agent status, the reverse of R's order.
  notify("session.event", { sessionId: reuseW, event: { type: "turn/start", seq: turn * 10 + 6, data: { turn } } });
  notify("session.status", { sessionId: reuseW, status: "running" });
  notify("session.event", {
    sessionId: reuseW,
    event: {
      type: "assistant/message",
      seq: turn * 10 + 7,
      data: { turn, step: 1, message: { id: `reuse-w-${turn}`, content: [{ type: "text", text: `reuse W turn ${turn}` }] } },
    },
  });
  notify("session.event", { sessionId: reuseW, event: { type: "turn/end", seq: turn * 10 + 8, data: { turn, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: reuseW, status: "idle" });
  notify("session.status", { sessionId: root, status: "idle" });
}

async function emitScenario() {
  const childA = "child-A";
  notify("session.child-opened", { sessionId: childA, parentSessionId: rootId, mode: "continuable", label: "Research A", cwd: "/tmp" });
  notify("session.event", { sessionId: childA, event: childAEvents()[0] });
  notify("session.status", { sessionId: childA, status: "running" });
  notify("session.event", { sessionId: childA, event: childAEvents()[1] });
  notify("session.event", { sessionId: childA, event: childAEvents()[2] });
  notify("session.event", { sessionId: childA, event: childAEvents()[3] });
  notify("session.event", { sessionId: childA, event: childAEvents()[4] });
  notify("session.status", { sessionId: childA, status: "idle" });
  notify("session.child-opened", { sessionId: "child-B", parentSessionId: childA, mode: "one-shot", label: "Nested B", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-B", event: childBEvents()[0] });
  notify("session.event", { sessionId: "child-B", event: childBEvents()[1] });
  notify("session.event", { sessionId: "ghost-session", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "gm1", content: [{ type: "text", text: "GHOST-SHOULD-NOT-APPEAR" }] } } } });
  // Two questions share callId Q1: one from the root, one from child-A.
  question("q-root", rootId, "Q1");
  question("q-child", childA, "Q1");
  notify("session.status", { sessionId: rootId, status: "running" });
  notify("session.event", { sessionId: rootId, event: rootEvents()[1] });
  notify("session.event", { sessionId: rootId, event: rootEvents()[2] });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

async function emitNested() {
  // Every notice arrives before the parent it hangs under, deepest first, and
  // each descendant's earliest message/status precedes its own parent notice.
  //
  // The notices still carry DSH 0.2.2-rc.2+'s `name`/`path` the way a newer
  // bridge sends them (a live notice has `name`, a listing-shaped one also a
  // root-relative `path`). This plugin ignores both: a child row is label-only
  // since the 2026-11-15 revert, so the scenario pins that they change nothing.
  notify("session.child-opened", { sessionId: "great-H", parentSessionId: "grand-G", mode: "one-shot", label: "Great H", name: "great-h", path: "parent-p/grand-g/great-h", cwd: "/tmp" });
  notify("session.event", { sessionId: "great-H", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "gh1", content: [{ type: "text", text: "great early answer" }] } } } });
  notify("session.status", { sessionId: "great-H", status: "running" });
  notify("session.event", { sessionId: "great-H", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.child-opened", { sessionId: "grand-G", parentSessionId: "child-P", mode: "continuable", label: "Grand G", name: "grand-g", path: "parent-p/grand-g", cwd: "/tmp" });
  notify("session.event", { sessionId: "grand-G", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "gg1", content: [{ type: "text", text: "grand early answer" }] } } } });
  notify("session.status", { sessionId: "grand-G", status: "running" });
  notify("session.event", { sessionId: "grand-G", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  // The unresolved-parent grandchild output must not leak into the root view.
  notify("session.event", { sessionId: "ghost-session", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "gm1", content: [{ type: "text", text: "GHOST-SHOULD-NOT-APPEAR" }] } } } });
  notify("session.child-opened", { sessionId: "child-P", parentSessionId: rootId, mode: "continuable", label: "Parent P", name: "parent-p", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-P", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "pp1", content: [{ type: "text", text: "parent answer" }] } } } });
  notify("session.event", { sessionId: "child-P", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
}

/**
 * Report one child with only a creation label and one with non-string identity
 * fields.
 *
 * This plugin does not read `name`/`path` at all any more (2026-11-15), so both
 * must open on their label with no `description` — a plugin loaded against a
 * bridge of another version can neither mislabel a row nor fail the open.
 */
async function emitNameMissing() {
  notify("session.child-opened", { sessionId: "child-NM", parentSessionId: rootId, mode: "continuable", label: "Legacy NM", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-NM", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "nm1", content: [{ type: "text", text: "legacy child answer" }] } } } });
  notify("session.status", { sessionId: "child-NM", status: "running" });
  notify("session.event", { sessionId: "child-NM", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NM", status: "idle" });
  notify("session.child-opened", { sessionId: "child-NV", parentSessionId: rootId, mode: "continuable", label: "Invalid NV", name: 123, path: { segments: ["x"] }, cwd: "/tmp" });
  notify("session.event", { sessionId: "child-NV", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "nv1", content: [{ type: "text", text: "invalid-identity child answer" }] } } } });
  notify("session.event", { sessionId: "child-NV", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NV", status: "idle" });
}

/**
 * Report a named child with no label, and one whose label equals its name.
 *
 * The first notice has a `name` and **no** label: the label gate holds it, its
 * frames expire the gate after 40 events, and the row opens **untitled** — a
 * name is not a title in this plugin any more (2026-11-15). The second child has
 * a label, so it opens on that single line with no description even though the
 * name is identical.
 */
/**
 * Emit the real rc.3 order one level deeper, plus the out-of-order variant.
 *
 * A grandchild's catalog fact rides **its direct parent's** channel, not the
 * root's: the plugin sees `subagent/catalog` events for every session it is
 * attached to. It ignores them (2026-11-15), so both variants now pin that the
 * fact changes no title while the parent gate still orders the row.
 */
async function emitCatalogTree(early) {
  const parent = early ? "tree-child-E" : "tree-child-P";
  const parentLabel = early ? "Tree Early P Label" : "Tree P Label";
  const grand = early ? "tree-grand-E" : "tree-grand-P";
  const grandLabel = early ? "Tree Early G Label" : "Tree G Label";
  const rootChildren = { version: 3, childCreatedAt: Date.now(), mode: "continuable" };
  if (early) {
    // The grandchild's catalog fact exists before its parent's notice does; the
    // plugin is attached to a session it has not opened yet, and must still see it.
    notify("session.event", {
      sessionId: parent,
      event: { type: "subagent/catalog", seq: 1, data: { ...rootChildren, childId: grand, label: grandLabel, name: "tree-g-early" } },
    });
  }
  notify("session.child-opened", { sessionId: grand, parentSessionId: parent, mode: "continuable", label: grandLabel, cwd: "/tmp" });
  notify("session.event", { sessionId: grand, event: { type: "turn/start", seq: 2, data: { turn: 1 } } });
  if (!early) {
    // The parent session is open by now: the catalog fact rides its own channel.
    notify("session.event", {
      sessionId: parent,
      event: { type: "subagent/catalog", seq: 3, data: { ...rootChildren, childId: grand, label: grandLabel, name: "tree-g" } },
    });
  }
  notify("session.event", { sessionId: grand, event: { type: "assistant/message", seq: 4, data: { turn: 1, step: 1, message: { id: `${grand}-msg`, content: [{ type: "text", text: `${grand} answer` }] } } } });
  notify("session.event", { sessionId: grand, event: { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: grand, status: "idle" });
  notify("session.child-opened", { sessionId: parent, parentSessionId: rootId, mode: "continuable", label: parentLabel, cwd: "/tmp" });
  notify("session.event", {
    sessionId: rootId,
    event: { type: "subagent/catalog", seq: 6, data: { ...rootChildren, childId: parent, label: parentLabel, name: early ? "tree-p-early" : "tree-p" } },
  });
  notify("session.event", { sessionId: parent, event: { type: "turn/end", seq: 7, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: parent, status: "idle" });
  notify("session.event", {
    sessionId: rootId,
    event: { type: "assistant/message", seq: 8, data: { turn: 1, step: 1, message: { id: "root-tree", content: [{ type: "text", text: "root marker after tree" }] } } },
  });
}

/**
 * Let the wall-clock cap expire while another gate still holds the notice.
 *
 * The child notice arrives without a label, so the label gate keeps it unopened
 * past the cap; twelve frames follow, and only after the cap has fired does the
 * child's own descriptor supply the label. What this pins today: the cap is
 * evaluated once and does not re-arm or re-log while that other gate holds the
 * notice, and the row then opens correctly with its label. It deliberately says
 * nothing about frame counts — the frame bound is gone (the bridge flushes a
 * child's buffered frames as one batch, so a count races the catalog fact).
 */
async function emitNameBoundGated() {
  notify("session.child-opened", { sessionId: "child-NB", parentSessionId: rootId, mode: "continuable", cwd: "/tmp" });
  for (let index = 0; index < 12; index += 1) {
    notify("session.event", { sessionId: "child-NB", event: { type: "assistant/message", seq: index + 1, data: { turn: 1, step: 1, message: { id: `nb-${String(index)}`, content: [{ type: "text", text: `bound-gated line ${String(index)}` }] } } } });
  }
  // The label gate has held the notice the whole time; the descriptor now
  // releases it, and the row opens on that label.
  await new Promise((resolve) => setTimeout(resolve, 850));
  notify("session.event", { sessionId: "child-NB", event: { type: "subagent/descriptor", seq: 20, data: { version: 3, mode: "continuable", provider: "spawn", label: "Bound Gated NB" } } });
  notify("session.event", { sessionId: "child-NB", event: { type: "turn/end", seq: 21, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NB", status: "idle" });
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 30, data: { turn: 1, step: 1, message: { id: "root-nb", content: [{ type: "text", text: "root marker after bound-gated" }] } } } });
}

/**
 * Emit a label-only child with no catalog fact at all.
 *
 * There is nothing to wait for any more: the notice carries a label, so the row
 * must open **immediately** — the root marker is emitted right after the frames
 * and the announcement has to precede it (the deleted 750 ms cap would have put
 * it after).
 */
async function emitCatalogNone() {
  notify("session.child-opened", { sessionId: "child-NF", parentSessionId: rootId, mode: "continuable", label: "Frames F", cwd: "/tmp" });
  for (let index = 0; index < 8; index += 1) {
    notify("session.event", { sessionId: "child-NF", event: { type: "assistant/message", seq: index + 1, data: { turn: 1, step: 1, message: { id: `nf-${String(index)}`, content: [{ type: "text", text: `frames line ${String(index)}` }] } } } });
  }
  notify("session.event", { sessionId: "child-NF", event: { type: "turn/end", seq: 9, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NF", status: "idle" });
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 10, data: { turn: 1, step: 1, message: { id: "root-none", content: [{ type: "text", text: "root marker after frames" }] } } } });
}

/**
 * Emit the real rc.3 announcement order: label first, `name` only later.
 *
 * The child's own `subagent/descriptor` carries no name (rc.3), and the name
 * lives in the **parent's** `subagent/catalog` v3 fact a few milliseconds later.
 * The row must open on its label and never gain a second line: the late fact is
 * ignored (2026-11-15 revert).
 */
async function emitCatalogLate() {
  const child = "child-NC";
  notify("session.child-opened", { sessionId: child, parentSessionId: rootId, mode: "continuable", label: "Catalog Late NC", cwd: "/tmp" });
  notify("session.event", { sessionId: child, event: { type: "turn/start", seq: 1, data: { turn: 1 } } });
  notify("session.event", { sessionId: child, event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "nc1", content: [{ type: "text", text: "catalog-late child answer" }] } } } });
  notify("session.event", {
    sessionId: rootId,
    event: {
      type: "subagent/catalog",
      seq: 3,
      data: { version: 3, childId: child, childCreatedAt: Date.now(), mode: "continuable", label: "Catalog Late NC", name: "catalog-late-name" },
    },
  });
  notify("session.event", { sessionId: child, event: { type: "turn/end", seq: 4, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: child, status: "idle" });
}

/**
 * Emit the interleaving the daemon log actually measured, in one batch.
 *
 * The bridge keeps a child's frames until it announces that child, then flushes
 * everything it buffered at once — the daemon log for `smoke-probe` shows eight
 * frames landing 9 ms after the descriptor and the catalog fact 3 ms *after*
 * that. The row opens on its label inside that batch, so every frame arrives in
 * order and the late name changes nothing.
 */
async function emitCatalogAfterFlush() {
  const child = "child-NG";
  notify("session.child-opened", { sessionId: child, parentSessionId: rootId, mode: "continuable", label: "Catalog Flush NG", cwd: "/tmp" });
  // One synchronous batch: no await between these writes, exactly like the
  // bridge's buffered flush.
  notify("session.event", { sessionId: child, event: { type: "turn/start", seq: 1, data: { turn: 1 } } });
  for (let index = 0; index < 10; index += 1) {
    notify("session.event", { sessionId: child, event: { type: "assistant/message", seq: index + 2, data: { turn: 1, step: 1, message: { id: `ng-${String(index)}`, content: [{ type: "text", text: `flush line ${String(index)}` }] } } } });
  }
  // The measured gap between the flush and the catalog fact.
  await new Promise((resolve) => setTimeout(resolve, 3));
  notify("session.event", {
    sessionId: rootId,
    event: {
      type: "subagent/catalog",
      seq: 20,
      data: { version: 3, childId: child, childCreatedAt: Date.now(), mode: "continuable", label: "Catalog Flush NG", name: "catalog-flush-name" },
    },
  });
  notify("session.event", { sessionId: child, event: { type: "turn/end", seq: 21, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: child, status: "idle" });
}

/**
 * Deliver a child's catalog name before the notice can actually open.
 *
 * The notice arrives with no label, so the label gate holds it; the catalog fact
 * naming it rides the root channel immediately (twice), and only 850 ms later
 * does the child's own descriptor supply the label. The name is ignored: the row
 * opens on the label once the gate releases, with no second line.
 */
async function emitCatalogNameEarlyGated() {
  const child = "child-EN";
  const row = { version: 3, childId: child, childCreatedAt: Date.now(), mode: "continuable", label: "Early Name EN", name: "early-name-n" };
  notify("session.child-opened", { sessionId: child, parentSessionId: rootId, mode: "continuable", cwd: "/tmp" });
  notify("session.event", { sessionId: rootId, event: { type: "subagent/catalog", seq: 1, data: row } });
  notify("session.event", { sessionId: rootId, event: { type: "subagent/catalog", seq: 2, data: row } });
  // Past the cap: only now does the gate that holds the notice (its label) open.
  await new Promise((resolve) => setTimeout(resolve, 850));
  notify("session.event", { sessionId: child, event: { type: "subagent/descriptor", seq: 3, data: { version: 3, mode: "continuable", provider: "spawn", label: "Early Name EN" } } });
  notify("session.event", { sessionId: child, event: { type: "assistant/message", seq: 4, data: { turn: 1, step: 1, message: { id: "en1", content: [{ type: "text", text: "early-name child answer" }] } } } });
  notify("session.event", { sessionId: child, event: { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: child, status: "idle" });
}

/**
 * Emit the rc.1 shape: label only, a v2 catalog fact with no name.
 *
 * The catalog fact and the root frame behind it give the check an ordering
 * reference: the child opens on its label immediately, before that root frame.
 */
async function emitCatalogAbsent() {
  notify("session.child-opened", { sessionId: "child-NR", parentSessionId: rootId, mode: "continuable", label: "Catalog Absent NR", cwd: "/tmp" });
  notify("session.event", {
    sessionId: rootId,
    event: { type: "subagent/catalog", seq: 1, data: { version: 2, childId: "child-NR", childCreatedAt: Date.now(), mode: "continuable", label: "Catalog Absent NR" } },
  });
  notify("session.event", { sessionId: "child-NR", event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "nr1", content: [{ type: "text", text: "catalog-absent child answer" }] } } } });
  notify("session.event", { sessionId: "child-NR", event: { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NR", status: "idle" });
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 4, data: { turn: 1, step: 1, message: { id: "root-nr", content: [{ type: "text", text: "root frame after catalogue" }] } } } });
}

async function emitNameOnly() {
  notify("session.child-opened", { sessionId: "child-NL", parentSessionId: rootId, mode: "continuable", name: "no-label-child", cwd: "/tmp" });
  for (let index = 0; index < 41; index += 1) {
    notify("session.event", { sessionId: "child-NL", event: { type: "assistant/message", seq: index + 1, data: { turn: 1, step: 1, message: { id: `nl-${String(index)}`, content: [{ type: "text", text: `no-label line ${String(index)}` }] } } } });
  }
  notify("session.status", { sessionId: "child-NL", status: "running" });
  notify("session.event", { sessionId: "child-NL", event: { type: "turn/end", seq: 99, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-NL", status: "idle" });
  notify("session.child-opened", { sessionId: "child-ND", parentSessionId: rootId, mode: "continuable", label: "same-name", name: "same-name", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-ND", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "nd1", content: [{ type: "text", text: "same-name child answer" }] } } } });
  notify("session.event", { sessionId: "child-ND", event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-ND", status: "idle" });
}

/**
 * Report a child with no label, then let the child's own durable descriptor
 * supply one.
 *
 * Paseo titles a child only from the single `session.opened` it accepts, and a
 * child has no configuration channel, so a notice that arrives without a label
 * used to open a row stuck on "加载中…" forever. The descriptor is where the
 * durable label lives; the plugin has to hold the notice for it.
 */
async function emitLateLabel() {
  notify("session.child-opened", { sessionId: "child-L", parentSessionId: rootId, mode: "one-shot", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-L", event: { type: "subagent/descriptor", seq: 1, data: { label: "Late L" } } });
  notify("session.event", { sessionId: "child-L", event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "cl1", content: [{ type: "text", text: "late-label child answer" }] } } } });
  notify("session.event", { sessionId: "child-L", event: { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-L", status: "idle" });
}

/**
 * Report a child with no label and then never send its descriptor.
 *
 * The plugin holds a label-less notice so the child can open with its real
 * title, but a provider that never supplies one must not leave the child
 * unopened: its output would buffer and then be dropped in silence. This is the
 * shape that used to be dead code — the wait was only ever evaluated before any
 * of the child's frames existed.
 */
async function emitLabelNever() {
  notify("session.child-opened", { sessionId: "child-N", parentSessionId: rootId, mode: "one-shot", cwd: "/tmp" });
  for (let i = 1; i <= 45; i += 1) {
    notify("session.event", { sessionId: "child-N", event: { type: "assistant/message", seq: i, data: { turn: 1, step: 1, message: { id: `cn${i}`, content: [{ type: "text", text: `never-labelled line ${i}` }] } } } });
  }
  notify("session.event", { sessionId: "child-N", event: { type: "turn/end", seq: 46, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-N", status: "idle" });
}

async function emitEarly() {
  notify("session.child-opened", { sessionId: "child-E", parentSessionId: rootId, mode: "continuable", label: "Early E", cwd: "/tmp" });
  notify("session.event", { sessionId: "child-E", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "em1", content: [{ type: "text", text: "early child answer" }] } } } });
}

/**
 * Open the foreground child the running root turn is waiting on. The root turn
 * stays open — no `turn/end`, no idle status — so a steer arriving now is the
 * only way it can finish.
 */
async function openSteerChild() {
  notify("session.child-opened", { sessionId: "child-S", parentSessionId: rootId, mode: "continuable", label: "Foreground S", cwd: "/tmp" });
  notify("session.status", { sessionId: "child-S", status: "running" });
  notify("session.event", { sessionId: "child-S", event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "cs1", content: [{ type: "text", text: "child S working" }] } } } });
}

/** End the steered root turn; the child it was waiting on finishes first. */
async function finishSteerTurn() {
  notify("session.event", { sessionId: "child-S", event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 2, message: { id: "cs2", content: [{ type: "text", text: "child S answer" }] } } } });
  notify("session.event", { sessionId: "child-S", event: { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: "child-S", status: "idle" });
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 2, message: { id: "rs2", content: [{ type: "text", text: "steered root answer" }] }, usage: { inputTokens: 3, outputTokens: 4 } } } });
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

/** Emit one root assistant answer and close the root turn. */
async function endRootTurn(text, reason = "completed") {
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "lm1", content: [{ type: "text", text }] } } } });
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: reason } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

/**
 * Open a root turn that stays open and keeps producing output.
 *
 * The point is that a cancel arrives while the turn is *demonstrably* running:
 * real DSH emits the running status synchronously inside `followup()`, before
 * the prompt reply, and the model then streams step after step. A turn that
 * merely "exists" would let a no-op cancel pass the check.
 */
async function openCancelTurn() {
  const state = stateOf(rootId);
  state.rootTurnOpen = true;
  notify("session.status", { sessionId: rootId, status: "running" });
  cancelTicker = setInterval(() => {
    if (!state.rootTurnOpen) return;
    state.cancelSteps += 1;
    notify("session.event", {
      sessionId: rootId,
      event: {
        type: "assistant/message",
        seq: state.cancelSteps,
        data: { turn: 1, step: state.cancelSteps, message: { id: `cm${state.cancelSteps}`, content: [{ type: "text", text: `counting ${state.cancelSteps}` }] } },
      },
    });
  }, 40);
}

/**
 * End the open turn the way real DSH ends a cancelled one.
 *
 * `agent.cancel({kind:'user'})` closes the turn with
 * `turn/end {kind:'aborted', reason:{kind:'user'}}` and the agent then reports
 * `idle`; both halves matter, because the plugin's terminal `session.turn` is
 * emitted on the idle status and its state is read from the reason. Nothing more
 * is written for the turn afterwards — that silence is what "the cancel stopped
 * it" means on the wire.
 */
function cancelTurn() {
  const state = stateOf(rootId);
  if (!state.rootTurnOpen) return false;
  state.rootTurnOpen = false;
  if (cancelTicker !== null) {
    clearInterval(cancelTicker);
    cancelTicker = null;
  }
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: state.cancelSteps + 1, data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
  return true;
}

/** The turn after a cancel: the session is still alive and still usable. */
async function runAfterCancelTurn() {
  notify("session.status", { sessionId: rootId, status: "running" });
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 1, data: { turn: 2, step: 1, message: { id: "ac1", content: [{ type: "text", text: "still alive after cancel" }] } } } });
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: 2, data: { turn: 2, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

/**
 * Emit a scripted live assistant stream, then its durable settlement.
 *
 * `paseo/assistant-delta` is the bridge's own transient frame: what it forwards
 * after folding DSH's per-chunk `agent/assistant-stream` frames. Each snapshot
 * carries the full step text so far, exactly as the real bridge sends it. The
 * durable `assistant/message` that follows must land on the same item id and
 * add only the tail, never a second copy.
 */
async function emitStream() {
  notify("session.status", { sessionId: rootId, status: "running" });
  // Reasoning grows first, then text — the order DSH's adapters stream blocks
  // in. Each snapshot carries only the half that changed, exactly as the real
  // bridge now sends it, so each half's rows stay adjacent and Paseo can merge
  // them into one row per type.
  const frames = [
    { reasoning: "thin" },
    { reasoning: "think" },
    { reasoning: "thinking" },
    { text: "Hel" },
    { text: "Hello" },
    { text: "Hello world" },
  ];
  // The real bridge measures this window from DSH's own chunk timestamps and
  // forwards it on every snapshot, which is what the stats row's first-token
  // latency and throughput are computed from. Without it here, a plugin that
  // silently dropped the timings would still look green.
  const startedAt = Date.now();
  let firstTextAt;
  let lastTextAt;
  for (const data of frames) {
    // Every *generated* chunk moves the window: reasoning as well as text. DSH's
    // own `firstTokenTime` (`isTokenDelta`) counts both, and the row's numerator
    // (`usage.outputTokens`) counts reasoning tokens too — timing text only is the
    // defect this scenario now pins.
    if (data.text !== undefined || data.reasoning !== undefined) {
      const at = Date.now();
      if (firstTextAt === undefined) firstTextAt = at;
      lastTextAt = at;
    }
    notify("session.event", {
      sessionId: rootId,
      event: {
        type: "paseo/assistant-delta",
        data: {
          turn: 1,
          step: 1,
          ...data,
          ...(firstTextAt === undefined ? {} : { startedAt, firstTextAt }),
          ...(lastTextAt === undefined ? {} : { lastTextAt }),
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // The durable settlement repeats the whole step; its deltas are empty and
  // Paseo drops it, so it must not add a second row.
  // DSH reports token accounting on the assistant message and nowhere else, so
  // the stats row's token figures come from here. The durable copy carries it.
  // DSH stamps every durable event with its own `time` on the envelope and carries
  // the step's whole timed chunk list as `data.stream`. The stats row's rate is
  // measured from exactly those two (`assistant/message` time minus the first
  // token — DSH's own session-stats formula). The real bridge forwards the event
  // verbatim, so a fake bridge missing either field would let a plugin that dropped
  // the timings look green while the live row lost its tok/s entirely.
  const stream = [
    { type: "reasoning-chunks", time0: startedAt + 20, dt: [20], texts: ["think", "ing"], index: 0 },
    { type: "text-chunks", time0: startedAt + 80, dt: [20, 20], texts: ["Hel", "lo", " world"], index: 1 },
  ];
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 1, time: Date.now(), data: { turn: 1, step: 1, message: { id: "sm1", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Hello world" }] }, usage: { inputTokens: 1200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 100 }, stream } } });
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

/**
 * Emit the `retry` scenario: one turn/step attempted twice.
 *
 * DSH retries a request inside the same turn/step when the provider fails after
 * text has already streamed (`agent-loop` settles `assistant/attempt`, then
 * loops). Each attempt opens its own frame series and its own snapshot
 * accumulator, so attempt 2's first snapshot is a *restart* (`"The repo"`) and
 * not a prefix of attempt 1's last one (`"我先看一下仓库结构"`).
 *
 * The two attempts carry distinct `attempt` values, which is what the real
 * bridge forwards from DSH's `attemptId`. The durable `assistant/message` is a
 * DSH event and carries none — it settles the attempt that just ended, and the
 * plugin is the side that knows which id that is.
 *
 * What must come out: the attempt-1 row keeps attempt 1's text (append-only, it
 * cannot be withdrawn), the durable answer lands on the attempt-2 row, and
 * Paseo's fold shows the final answer exactly once.
 */
async function emitRetry() {
  notify("session.status", { sessionId: rootId, status: "running" });
  const attempt1 = [
    { text: "我先看一下" },
    { text: "我先看一下仓库结构" },
  ];
  for (const data of attempt1) {
    notify("session.event", {
      sessionId: rootId,
      event: { type: "paseo/assistant-delta", data: { turn: 1, step: 1, attempt: "fake-attempt-1", ...data } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Attempt 2 restarts from empty — the frame series a real retry produces.
  const attempt2 = [
    { text: "The repo has" },
    { text: "The repo has three packages" },
    { text: "The repo has three packages and a bridge" },
  ];
  for (const data of attempt2) {
    notify("session.event", {
      sessionId: rootId,
      event: { type: "paseo/assistant-delta", data: { turn: 1, step: 1, attempt: "fake-attempt-2", ...data } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // The durable settlement of the step: attempt 2's full text, no attempt field.
  notify("session.event", { sessionId: rootId, event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "sr1", content: [{ type: "text", text: "The repo has three packages and a bridge" }] } } } });
  notify("session.event", { sessionId: rootId, event: { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } } });
  notify("session.status", { sessionId: rootId, status: "idle" });
}

/**
 * Emit the `image` scenario as one root turn: a running status, the two
 * `read_image` calls and their results, then the terminal status.
 */
async function emitImage() {
  notify("session.status", { sessionId: rootId, status: "running" });
  for (const event of imageRootEvents()) {
    notify("session.event", { sessionId: rootId, event });
  }
  notify("session.status", { sessionId: rootId, status: "idle" });
}

function reply(id, result) {
  out({ jsonrpc: "2.0", id, result });
}

async function handle(method, params, id) {
  // Bind the scenario to the session this request names, instead of latching
  // onto the first one forever. `initialize` carries no session id (it pins the
  // process defaults), so it leaves the binding untouched — which is exactly how
  // a shared process serves several sessions: one initialize, many session ids.
  const requested = params && typeof params.sessionId === "string" && params.sessionId !== "" ? params.sessionId : null;
  if (requested !== null) {
    if (!rootIds.includes(requested)) rootIds.push(requested);
    rootId = requested;
  }
  // `hold`: park one named method until the test releases it.
  //
  // A provider open has several awaits, and the ones that matter for the open
  // transaction cross this process (`session/close` of the previous holder,
  // `initialize`, `paseo/commands`). A check can only place a second request
  // inside such a window if the bridge holds the first one there, so the hold is
  // part of the stand-in rather than a timer the test hopes lands right.
  //
  // `DSH_FAKE_HOLD_METHOD` is the method to park (empty/absent: park nothing),
  // and `DSH_FAKE_HOLD_SESSION` narrows it to one session id (absent: any). The
  // marker file named by `DSH_FAKE_HOLD_READY` is written when the hold is
  // entered — the test waits for *that*, not for a duration — and the hold is
  // released when `DSH_FAKE_HOLD_RELEASE` exists.
  const holdMethod = process.env.DSH_FAKE_HOLD_METHOD ?? "";
  const holdSession = process.env.DSH_FAKE_HOLD_SESSION ?? "";
  if (holdMethod !== "" && holdMethod === method
    && (holdSession === "" || holdSession === (requested ?? ""))) {
    const ready = process.env.DSH_FAKE_HOLD_READY ?? "";
    const release = process.env.DSH_FAKE_HOLD_RELEASE ?? "";
    if (ready !== "") writeFileSync(ready, "ready");
    const deadline = Date.now() + 30000;
    while (release !== "" && !existsSync(release) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  switch (method) {
    case "initialize":
      // `failopen` refuses the first thing the plugin asks for, so `session.open`
      // throws. The daemon then drops its own session without ever sending
      // `session.close` (`PluginProvider.openSession`'s catch), which is the path
      // that used to leave the plugin's map entry — and this process — behind.
      if (mode() === "failopen") throw new Error("the runtime refused to initialize");
      // The real bridge writes three tables when the frame names a session
      // (`server.js:918-924`) and only the process defaults when it does not.
      // Recording the id here is what makes `prompt`'s gate real; the *absence*
      // of one is the plugin bug this stand-in exists to catch.
      if (requested !== null) initializedSessions.add(requested);
      return {
        serverInfo: {
          name: "fake-dsh-bridge",
          version: "0",
        },
        route: { provider: "fake", model: "fake", reasoningEffort: null },
      };
    case "paseo/catalog":
      // The real catalog also reports the profile's configured default route
      // (`server.js` `catalog()`), which the plugin reads for the composer's
      // initial selection; omitting them here would make a fake-driven check
      // blind to a regression in that mapping.
      return {
        providers: [],
        models: [],
        defaultProvider: "fake",
        defaultModel: "fake",
        defaultReasoningEffort: null,
        // The `plan-error` scenario models a profile that *advertises* Plan and
        // then fails to apply it. It has to advertise it: the session only
        // reconciles a mode the catalog offers, so with `planMode: false` the
        // plan/set rejection would be unreachable and the notice this scenario
        // exists to assert could never be emitted.
        planMode: mode() === "plan-error",
      };
    case "paseo/commands": {
      // A child this bridge is *hosting* right now is announced during the open
      // (the notice precedes the reply, so it is buffered and registered before
      // the replay runs). Its stored log has the same unterminated shape as the
      // killed child below, and it must stay running: only a turn no live
      // channel vouches for may be closed by the replay.
      const state = stateOf(rootId);
      if (mode() === "replay" && !state.liveChildEmitted && rootId !== null) {
        state.liveChildEmitted = true;
        notify("session.child-opened", { sessionId: "child-M", parentSessionId: rootId, mode: "continuable", label: "Live M", cwd: "/tmp" });
      }
      if (mode() === "early" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitEarly(); }, 0);
      }
      if (mode() === "label-late" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitLateLabel(); }, 0);
      }
      if (mode() === "label-never" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitLabelNever(); }, 0);
      }
      // The steer scenario advertises one registered command so the command
      // branch (a `completed` result, never a turn) stays covered.
      if (mode() === "steer") return { commands: [{ name: "goal", description: "read the goal state", kind: "command" }] };
      return { commands: [] };
    }
    case "paseo/command/run": {
      // The goal pill's control buttons land here (`/goal pause|resume|clear|
      // edit`). A scripted answer lets a check drive DSH's refusal shape; the
      // unset default is the success reply the steer scenario has always used.
      const scripted = commandScript();
      return scripted === undefined ? { kind: "success", text: "goal: none" } : scripted;
    }
    case "paseo/projections": {
      const scripted = projectionsScript();
      // The real bridge's `null` for a session with no stored log.
      if (scripted === undefined) return null;
      // The real bridge's wording, so the plugin's "no such method" grading is
      // exercised against the production prefix.
      if (scripted.unknownMethod === true) throw new Error("unknown paseo bridge method: paseo/projections");
      if (typeof scripted.throw === "string") throw new Error(scripted.throw);
      return scripted;
    }
    case "paseo/goal": {
      const scripted = goalScript();
      if (scripted === undefined) return { goal: null };
      // The real bridge's wording, not this stand-in's generic default: the
      // plugin classifies an outdated bridge by exactly this prefix.
      if (scripted.unknownMethod === true) throw new Error("unknown paseo bridge method: paseo/goal");
      // The missing-service sentence, again verbatim from the real bridge
      // (`dsh-bridge/lib/server.js:3190`): the plugin grades it terminal by
      // matching the text.
      if (scripted.missingService === true) throw new Error(GOAL_SERVICE_MISSING_MESSAGE);
      if (typeof scripted.throw === "string") throw new Error(scripted.throw);
      if (Object.prototype.hasOwnProperty.call(scripted, "goal")) {
        return { goal: scripted.goal ?? null };
      }
      return { goal: null };
    }
    case "paseo/permission":
      return {
        available: true,
        current: "workspace-write",
        presets: [
          { value: "workspace-write", name: "Workspace write" },
          { value: "danger-full-access", name: "Full access" },
        ],
      };
    case "paseo/permission/set":
      return { current: typeof params?.preset === "string" ? params.preset : null };
    case "paseo/presets":
      // `preset-reject` advertises real preset choices but `paseo/config/set`
      // answers with a different current preset, which is what DSH does when it
      // refuses a stale/disabled preset id: the request does not throw, the
      // applied value simply stays the old one.
      if (mode() === "preset-reject") {
        return {
          available: true,
          presets: [
            { id: "default-pet", name: "Default preset" },
            { id: "chosen-pet", name: "Chosen preset" },
          ],
          current: "default-pet",
          default: "default-pet",
        };
      }
      return { available: false, presets: [], current: null, default: null };
    case "paseo/usage":
      return { available: false };
    // DSH's native archive set. The plugin routes an archive request through an
    // open session when it has one and through a throwaway probe when it does
    // not; both paths must reach this method and both must fail loud on an id
    // the registry refuses. An id prefixed `unknown-` is the refusal.
    case "paseo/archive":
    case "paseo/unarchive": {
      const archiveSessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      const verb = method === "paseo/archive" ? "archive" : "unarchive";
      if (archiveSessionId === "" || archiveSessionId.startsWith("unknown-")) {
        return {
          available: false,
          error: { message: `cannot ${verb} session '${archiveSessionId}': live sessions and session persistence hold no such session` },
        };
      }
      return { available: true };
    }
    // The import list behind Paseo's "Import session". The real bridge filters
    // archived sessions and sorts by `createdAt`; the shape is
    // `{available, sessions:[{sessionId, cwd?, title?, preview?, updatedAt?}]}`
    // (`server.js` `listSessions()`), and the provider turns each row into a
    // persistence handle. Two rows: one fully described, one bare.
    case "paseo/sessions":
      return {
        available: true,
        sessions: [
          {
            sessionId: "stored-A",
            cwd: "/tmp/stored-project",
            title: "Stored A",
            preview: "first message of A",
            updatedAt: "2026-10-19T00:00:00.000Z",
          },
          { sessionId: "stored-B", cwd: "/tmp/stored-project" },
        ],
      };
    // The rewind receipt. The real bridge plans the range from the visible
    // surface, appends the replacement and answers `{kind:"success", text}`;
    // every failure (an unknown scope, an unresolvable token, a rewind already
    // in flight) is a thrown error, which the plugin surfaces as
    // `request.failed`. `revert-unknown` pins that failure branch.
    case "paseo/revert": {
      const token = params === undefined || params === null ? undefined : params.token;
      const messageId = token !== null && typeof token === "object" ? token.messageId : undefined;
      if (messageId === "revert-unknown") throw new Error("撤回目标无法解析：该消息不在会话表面上");
      if (messageId === "revert-persistence-known") {
        // The bridge's shape for an append that succeeded but could not be made
        // durable: `server.js` answers `rewind-persistence:flush-failed:<reason>`
        // from `sessions.flush`. `session-request-check` drives it through the
        // real provider to pin that the localized sentence keeps the reason.
        throw new Error("rewind-persistence:flush-failed: disk full");
      }
      if (messageId === "revert-persistence-unknown") {
        // A code from a newer bridge. The plugin knows three codes; this one must
        // reach the host verbatim instead of inheriting a sentence for a failure
        // mode it was never written for.
        throw new Error("rewind-persistence:future-code: x");
      }
      if (messageId === "revert-plan-failed") {
        // The bridge's post-durability failure shape: no per-path outcome, no
        // rescue copy, and a message that already names the cause and the
        // journal. `session-request-check.cjs` asserts the provider shows it
        // verbatim instead of the "content was copied to the rescue directory"
        // sentence, which would be a lie for this shape.
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: [],
            deleted: [],
            skipped: [],
            failed: [],
            rescue: [],
            rescueDir: "",
            error: "PLAN-FAILED: journal unreadable (/fake/session/journal.jsonl)",
          },
        };
      }
      if (messageId === "revert-maintenance" || messageId === "revert-conflict") {
        const conflict = messageId === "revert-conflict";
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: ["/work/restored"], deleted: [], failed: [], rescue: ["/work/rescue/file"], rescueDir: "/work/rescue",
            skipped: conflict ? ["/work/kept"] : [],
            ...(conflict ? { conflicts: ["/work/kept"] } : { maintenanceFailed: true }),
            error: conflict ? "已恢复 1 个文件。文件冲突，已跳过：/work/kept" : "已恢复 1 个文件。快照维护已停止",
          },
        };
      }
      if (messageId === "revert-skipped-only") {
        // A restore-phase skip: the response is a success receipt whose only
        // unrestored path is in `skipped` (the target became a symlink/directory
        // or its parent changed). Without the provider's widened condition this
        // produced the plain success notice.
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: [],
            deleted: [],
            skipped: ["/work/link.txt"],
            unrecoverable: [],
            failed: [],
            rescue: [],
            rescueDir: "/work/rescue",
          },
        };
      }
      if (messageId === "revert-unrecoverable-only") {
        // A capture that could not be taken: the bridge folds the path into
        // `skipped` for older consumers AND reports the reason in
        // `unrecoverable`. The provider must name the reason once, not repeat the
        // path as a generic skip.
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: [],
            deleted: [],
            skipped: ["/work/big.bin"],
            unrecoverable: [{ path: "/work/big.bin", reason: "larger than 8388608 bytes" }],
            failed: [],
            rescue: [],
            rescueDir: "/work/rescue",
          },
        };
      }
      if (messageId === "revert-files-counts") {
        // A complete file restore: the receipt's `restored` and `deleted`
        // arrays are the only source the provider may turn into the success
        // notice's counts (the fields are string arrays — the provider must
        // count them, not read a made-up `count` field).
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: ["/work/a.txt", "/work/b.txt"],
            deleted: ["/work/old.txt"],
            skipped: [],
            unrecoverable: [],
            failed: [],
            rescue: [],
            rescueDir: "/work/rescue",
          },
        };
      }
      if (messageId === "revert-already-absent") {
        // The benign shape: the only planned action was deleting a file that was
        // already gone, so the rewind is complete and nothing should be reported
        // as unrestored.
        return {
          kind: "success",
          text: "Withdrawn seq 3 and everything after it",
          files: {
            restored: [],
            deleted: [],
            skipped: [],
            unrecoverable: [],
            alreadyAbsent: ["/work/gone.txt"],
            failed: [],
            rescue: [],
            rescueDir: "/work/rescue",
          },
        };
      }
      // A completed rewind changes what this session replays. The real bridge
      // appended a replacement event before answering, and its `paseo/history`
      // answers with the folded (shorter) log; the state flag below is how this
      // scripted bridge models that single durable effect for `paseo/history`.
      //
      // Only `conversation` / `both` touch the conversation half: the real bridge
      // gates the marker append (and therefore the fold) on
      // `scope !== "files"` (`dsh-bridge/lib/server.js` `rewindsConversation` at
      // `:3525` / `:3596`), so a files-only rewind must replay the same log.
      //
      // Known fidelity gap, latent: the real bridge has already folded by the
      // time it answers a **post-durability** failure — the `files.error` /
      // plan-failed shapes above answer a success receipt after the marker was
      // appended and flushed, so their history is shorter too. This stand-in does
      // not mark those. No check reopens a session after one of them today; a
      // check that starts to must fold there as well.
      if (params?.scope !== "files") {
        rewoundSessions.add(String(params?.sessionId ?? ""));
      }
      return { kind: "success", text: "Withdrawn seq 3 and everything after it" };
    }
    case "paseo/subagents": {
      const scriptedSubagents = subagentsScript();
      if (scriptedSubagents !== undefined) {
        if (scriptedSubagents.unknownMethod === true) throw new Error("unknown paseo bridge method: paseo/subagents");
        if (typeof scriptedSubagents.throw === "string") throw new Error(scriptedSubagents.throw);
        return scriptedSubagents;
      }
      if (mode() === "error") return { available: false, subagents: [], error: { message: "subagent catalog exploded" } };
      if (mode() === "replay-hang") {
        // One child whose log read is parked below: the open must keep its own
        // bounded replay budget instead of waiting for this read.
        return {
          available: true,
          subagents: [{ sessionId: "child-H", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Wedged H" }],
        };
      }
      if (mode() === "replay-no-turn") {
        // A distinct id from `label-never`'s `child-N`: the two scenarios assert
        // opposite things about "a child with no turn" (one has 40 frames of
        // output and must open; the other has none and must close as canceled).
        // Reusing one id let the earlier scenario's frames be buffered and
        // replayed into the later one, so the "never started" child looked live.
        return {
          available: true,
          subagents: [{ sessionId: "child-T", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "No turn" }],
        };
      }
      if (mode() === "replay-history-unavailable") {
        return {
          available: true,
          subagents: [{ sessionId: "child-U", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Unreadable U" }],
        };
      }
      if (mode() === "replay-race") {
        return {
          available: true,
          subagents: [{ sessionId: "child-R", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Racing R" }],
        };
      }
      if (mode() !== "replay") return { available: true, subagents: [] };
      return {
        available: true,
        subagents: [
          // `name`/`path` are DSH 0.2.2-rc.2+'s (`SubagentDescendantListEntry`).
          // The plugin's team roster reads `name`; `path` is ignored. Both are
          // absent on the historical/rc.1 row (child-M), which a reopen still has
          // to show exactly as before (label title, no description).
          { sessionId: "child-A", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Research A", name: "research-a", path: "research-a" },
          // A one-shot child has no label in the catalog (DSH only requires one
          // for a continuable child); its label lives in its own descriptor.
          { sessionId: "child-B", parentSessionId: "child-A", mode: "one-shot", name: "nested-b", path: "research-a/nested-b" },
          // Archived in DSH's own registry: it must not be announced again, or
          // "archive all" would be undone by the next replay.
          { sessionId: "child-Z", parentSessionId: "child-A", mode: "one-shot", archived: true },
          // Hosted live right now (announced during the open) *and* listed in
          // the durable catalog with an unterminated log: the live channel is
          // the evidence that its open turn is real.
          { sessionId: "child-M", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Live M" },
          // Killed mid-turn: in the durable catalog only, its log stops with no
          // terminal. Nothing live vouches for it, so it must not be announced
          // as running.
          { sessionId: "child-K", parentSessionId: String(params?.sessionId ?? ""), mode: "continuable", label: "Killed K", name: "killed-k" },
        ],
      };
    }
    case "paseo/history": {
      const sid = String(params?.sessionId ?? "");
      // A wedged bridge: park this child's log read until the test releases it.
      // The release marker lives beside the mode file so both sides derive the
      // same path without another env variable.
      if (mode() === "replay-hang" && sid === "child-H") {
        const release = `${process.env.DSH_FAKE_MODE_FILE ?? ""}.replay-hang-release`;
        const deadline = Date.now() + 30000;
        while (!existsSync(release) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("paseo/history held by the wedged-bridge scenario, then released");
      }
      // The transport failure shape of `paseo/history`: the request rejects
      // instead of answering `{available:false}`. A reopened session must still
      // say why its conversation is blank (`harness/open-degrade-check.mjs`).
      if (mode() === "history-error") throw new Error("paseo/history transport failed: simulated timeout");
      if (sid.startsWith("killed-root-")) {
        // A root whose process was killed with a tool in flight: the log stops
        // after `tool/call`, with no `tool/result` and no `turn/end`. Those rows
        // come from the replay's own builder, so nothing else can ever close
        // them — they would pulse for the rest of the session, and again on every
        // reopen.
        return {
          available: true,
          inheritedEventCount: 0,
          events: withHistoryTimes([
            { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "run something long" }] } },
            { type: "turn/start", seq: 2, data: { turn: 1 } },
            { type: "step/start", seq: 3, data: { turn: 1, step: 1 } },
            { type: "tool/call", seq: 4, data: { turn: 1, step: 1, callId: "killed-1", name: "bash", arguments: { command: "sleep 999" } } },
          ]),
        };
      }
      if (sid === "child-A") {
        // Fork-inherited prefix (seq < 2) plus the child's own suffix.
        return {
          available: true,
          inheritedEventCount: 2,
          events: withHistoryTimes([
            { type: "user/message", seq: 0, data: { source: { kind: "user" }, content: [{ type: "text", text: "INHERITED-PARENT-TEXT" }] } },
            { type: "assistant/message", seq: 1, data: { turn: 0, step: 0, message: { id: "inh", content: [{ type: "text", text: "INHERITED-PARENT-REPLY" }] } } },
            ...childAEvents(),
          ]),
        };
      }
      if (sid === "child-B") {
        return {
          available: true,
          inheritedEventCount: 0,
          events: withHistoryTimes([
            { type: "subagent/descriptor", seq: 0, data: { label: "Nested B" } },
            ...childBEvents(),
          ]),
        };
      }
      // Both end inside an open turn; only child-M has live evidence.
      if (sid === "child-M") return { available: true, inheritedEventCount: 0, events: withHistoryTimes(liveChildEvents()) };
      if (sid === "child-K") return { available: true, inheritedEventCount: 0, events: withHistoryTimes(killedChildEvents()) };
      if (sid === "child-T") return { available: true, inheritedEventCount: 0, events: withHistoryTimes(neverStartedChildEvents()) };
      if (sid === "child-U") {
        // Same shape as the real bridge's `unavailableHistory()`: a failed read
        // is still a history object, so callers can rely on `events` being a
        // list instead of guessing around a missing field.
        return {
          available: false,
          inheritedEventCount: 0,
          events: [],
          error: { message: "child U history exploded" },
        };
      }
      if (sid === "child-R") {
        // The terminal races the history read: emitted BEFORE this reply, so it
        // reaches the plugin while child-R's replay is still in flight.
        notify("session.event", {
          sessionId: "child-R",
          event: { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } },
        });
        return { available: true, inheritedEventCount: 0, events: withHistoryTimes(racingChildEvents()) };
      }
      // The image scenario replays the same log, so a reopen proves the picture
      // row is rebuilt from history and not only from the live turn.
      if (mode() === "image") return { available: true, inheritedEventCount: 0, events: withHistoryTimes(imageRootEvents()) };
      // A session this bridge has already rewound no longer replays the
      // withdrawn surface. The real bridge appends one replacement event and
      // `paseo/history` folds the shadowed range away (`dsh-bridge/lib/surface.js`:
      // only this bridge's own `paseo-rewind` seam, never compaction), so a
      // reopened conversation comes back shorter. The scripted root is a single
      // prompt and the rewind target is a message inside it, so the folded log is
      // empty. Without this the scripted history resurrects the withdrawn answer
      // on every reopen, and the host's rebuild looks like it read something other
      // than the provider — the delivery check's "the withdrawn conversation is
      // gone from the rebuilt timeline" then has no implementation to exercise.
      if (rewoundSessions.has(sid)) {
        return { available: true, inheritedEventCount: 0, events: [] };
      }
      return { available: true, inheritedEventCount: 0, events: withHistoryTimes(rootEvents()) };
    }
    case "session/prompt": {
      // The per-session gate the real bridge applies before doing any work
      // (`server.js:920-931`). Wording and the `initialize`-required substring are
      // kept verbatim: the plugin's one-shot self-heal keys on that substring
      // (`dsh-process.ts` `#isNotInitializedError`), so a stand-in that phrased it
      // differently would make a real defect look unrecoverable — and, worse, a
      // stand-in with no gate at all made a real defect invisible.
      if (requiresInitialize() && !initializedSessions.has(String(rootId ?? ""))) {
        throw new Error(
          `paseo bridge is not initialized for session ${String(rootId)}; `
            + "send `initialize` with this sessionId before prompting",
        );
      }
      // `crash` dies the moment a prompt arrives, with no reply and no output:
      // the shape a real child produces when it is OOM-killed or throws inside
      // its own bootstrap. The exit is **synchronous** on purpose — the caller
      // writes a second, large frame in the same tick, so the child is gone with
      // most of that frame still unread in the pipe. That is what makes the
      // parent's `stdin.write` fail **asynchronously** with EPIPE, which used to
      // be an uncaught exception that took the whole plugin down.
      // See `harness/process-crash-check.mjs`.
      if (mode() === "crash") {
        process.exit(1);
      }
      // `orphan` answers a prompt with frames the *plugin* cannot route: one for
      // the prompted session itself, and one for a child of it. When the session
      // is detached at that moment both are held in the orphan buffer, which is
      // the state `detachSession` has to clean up (L1-6). Harmless when the
      // session is attached — they route and the check sees normal output.
      if (mode() === "orphan") {
        const child = `orphan-child-of-${String(rootId)}`;
        notify("session.child-opened", { sessionId: child, parentSessionId: String(rootId), mode: "one-shot", cwd: "/tmp" });
        notify("session.event", { sessionId: child, event: { type: "assistant/message", seq: 1, data: { turn: 1, step: 1, message: { id: "oc1", content: [{ type: "text", text: "held child answer" }] } } } });
        notify("session.event", { sessionId: String(rootId), event: { type: "assistant/message", seq: 2, data: { turn: 1, step: 1, message: { id: "or1", content: [{ type: "text", text: "held root answer" }] } } } });
        return { messageId: "m-orphan" };
      }
      const state = stateOf(rootId);
      if (mode() === "multi") {
        // The `multi` scenario is process-wide in what it asserts (no cross-talk
        // between sessions sharing a process) but per-session in what it emits.
        //
        // It must NOT emit the whole set on the first prompt: the plugin opens
        // sessions one at a time and prompts each as it becomes ready, so at the
        // first prompt `rootIds` holds only the sessions opened so far. Emitting
        // then would answer the first session and silently skip the rest, and a
        // check would see "B never answered" — a fake-bridge artifact, not a
        // plugin bug. Each prompt therefore answers its own session, after a
        // short delay so the two sessions' frames interleave rather than arrive
        // in prompt order.
        state.promptCount = (state.promptCount ?? 0) + 1;
        const sessionId = rootId;
        setTimeout(() => { void emitMultiTurn(sessionId); }, 30);
        return { messageId: `m-${rootId}-${state.promptCount}` };
      }
      if (mode() === "live" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitScenario(); }, 30);
      }
      if (mode() === "team" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitTeam(); }, 30);
      }
      if (mode() === "reuse") {
        // One scripted turn per prompt: turn 1 opens the two children, turn 2
        // reuses the same native sessions (no second `child-opened`).
        state.promptCount = (state.promptCount ?? 0) + 1;
        const turn = state.promptCount;
        if (turn <= 2) setTimeout(() => { void emitReuseTurn(turn); }, 20);
        return { messageId: `m-reuse-${String(turn)}` };
      }
      if (mode() === "nested" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitNested(); }, 30);
      }
      if (mode() === "name-missing" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitNameMissing(); }, 30);
      }
      if (mode() === "catalog-tree" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogTree(false); }, 30);
      }
      if (mode() === "catalog-tree-early" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogTree(true); }, 30);
      }
      if (mode() === "name-bound-gated" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitNameBoundGated(); }, 30);
      }
      if (mode() === "catalog-none" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogNone(); }, 30);
      }
      if (mode() === "catalog-late" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogLate(); }, 30);
      }
      if (mode() === "catalog-after-flush" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogAfterFlush(); }, 30);
      }
      if (mode() === "catalog-name-early-gated" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogNameEarlyGated(); }, 30);
      }
      if (mode() === "catalog-absent" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitCatalogAbsent(); }, 30);
      }
      if (mode() === "name-only" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitNameOnly(); }, 30);
      }
      if (mode() === "stream" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitStream(); }, 20);
      }
      if (mode() === "retry" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitRetry(); }, 20);
      }
      if (mode() === "failturn" && !state.emitted) {
        state.emitted = true;
        // DSH can end a turn for reasons that are not a clean finish. The root's
        // terminal `session.turn` is emitted later, from the remembered reason,
        // so this is the only place that can say the turn failed.
        setTimeout(() => { void endRootTurn("partial answer", "error"); }, 20);
      }
      if (mode() === "image" && !state.emitted) {
        state.emitted = true;
        setTimeout(() => { void emitImage(); }, 30);
      }
      if (mode() === "steer") {
        if (params?.delivery === "steer") {
          // A steer belongs inside the turn already running: it ends that turn
          // rather than opening another one.
          if (state.rootTurnOpen) {
            state.rootTurnOpen = false;
            setTimeout(() => { void finishSteerTurn(); }, 20);
          }
        } else if (!state.emitted) {
          state.emitted = true;
          state.rootTurnOpen = true;
          // Real DSH opens the turn synchronously inside `followup()`, so this
          // status is written before the reply below: the plugin has the turn id
          // in hand when it answers, which is what the daemon later steers by.
          notify("session.status", { sessionId: rootId, status: "running" });
          setTimeout(() => { void openSteerChild(); }, 20);
        }
      }
      if (mode() === "late" && params?.delivery !== "steer" && !state.emitted) {
        state.emitted = true;
        // Synthetic order, *not* what DSH does: real DSH enters the running phase
        // synchronously inside `followup()` and the bridge writes the status
        // notification before the prompt reply (that is the `steer` mode's
        // order). This mode replies first on purpose, to pin the invariant
        // defensively — the plugin must name the same turn in the prompt result
        // and in the later `session.turn started` even if the status were late.
        setTimeout(() => { notify("session.status", { sessionId: rootId, status: "running" }); }, 20);
        setTimeout(() => { void endRootTurn("late answer"); }, 40);
      }
      if (mode() === "failonce") {
        state.promptAttempts += 1;
        // The first prompt is refused outright, so the plugin must drop the turn
        // id it issued for it instead of leaving a ghost behind.
        if (state.promptAttempts === 1) throw new Error("the runtime refused the prompt");
        if (params?.delivery !== "steer" && !state.emitted) {
          state.emitted = true;
          setTimeout(() => { notify("session.status", { sessionId: rootId, status: "running" }); }, 20);
          setTimeout(() => { void endRootTurn("recovered answer"); }, 40);
        }
      }
      if ((mode() === "cancel" || mode() === "cancel-hang" || mode() === "cancel-reject") && params?.delivery !== "steer") {
        state.cancelPrompts += 1;
        if (state.cancelPrompts === 1) setTimeout(() => { void openCancelTurn(); }, 20);
        else setTimeout(() => { void runAfterCancelTurn(); }, 20);
      }
      return { messageId: "m-1" };
    }
    case "session/cancel": {
      // The one thing this scenario exists to observe: the plugin really asked
      // the runtime to stop the turn it thinks is running.
      if (mode() === "cancel") cancelTurn();
      if (mode() === "cancel-reject") {
        // Reject before touching the turn: the plugin must settle it locally,
        // not rely on a turn/end the runtime never produced.
        const state = stateOf(rootId);
        state.rootTurnOpen = false;
        if (cancelTicker !== null) {
          clearInterval(cancelTicker);
          cancelTicker = null;
        }
        throw new Error("the runtime refused the cancel");
      }
      if (mode() === "cancel-hang") {
        // Park the acknowledgement past any sane ack budget; the test releases
        // it and the fake then ends the turn exactly like `cancel`. That late
        // `turn/end` is the "late terminal after the local fallback" shape.
        const release = `${process.env.DSH_FAKE_MODE_FILE ?? ""}.cancel-hang-release`;
        const deadline = Date.now() + 30000;
        while (!existsSync(release) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        cancelTurn();
      }
      return { canceled: true };
    }
    case "paseo/plan/get":
      return { available: false, active: false, pending: false };
    case "paseo/plan/set":
      if (mode() === "plan-error") throw new Error("paseo/plan/set exploded: simulated unavailable service");
      return { available: false, active: false, pending: false, outcome: "queued" };
    /**
     * Per-session MCP mount.
     *
     * The real bridge records the entries and mounts them on the agent's own
     * scope when `createSession` runs, so one process can serve several sessions
     * that each talk to a different Paseo caller. A scripted stand-in has no
     * agents, so it only has to answer — but it must answer, and it must answer
     * *before* the prompt: the plugin sends `initialize` → `paseo/mcp/set` →
     * `session/prompt`, and a bridge that threw on the middle frame would look
     * exactly like a broken plugin.
     *
     * `mounted` mirrors the real bridge's honesty: it is false when the agent
     * already existed at set time (the real one defers to the next resume and
     * says so on stderr). Here nothing is ever mounted, so false is the truthful
     * answer and the plugin's `mounted:false` logging path stays exercised.
     */
    case "paseo/mcp/set":
      // `mcp-late` reproduces the real bridge's *refusal*, not its reply: a set
      // that arrives after the session's agent exists cannot be mounted into a
      // live agent scope, and `dsh-bridge/lib/server.js` throws there rather than
      // answering `mounted: false`. The plugin used to only log that, which made
      // "this session has no MCP tools for its whole life" a stderr line the user
      // never sees. Its own handling of a throw is the thing under test
      // (`harness/mcp-injection-check.cjs`).
      //
      // The stand-in has no agents, so it cannot observe "the agent exists". The
      // mode is the caller's assertion that it does — which is the only way to
      // reach this path offline, and keeps the default mode's behavior unchanged.
      if (mode() === "mcp-late") {
        throw new Error(
          `paseo/mcp/set for session ${String(params?.sessionId)} arrived after its agent was created; `
            + "its MCP servers cannot be mounted into a live agent scope. Close and reopen the session "
            + `to mount ${Array.isArray(params?.entries) ? params.entries.length : 0} entr(y/ies) `
            + "(they are queued for the next resume).",
        );
      }
      return { accepted: true, entries: Array.isArray(params?.entries) ? params.entries.length : 0, mounted: false };
    /**
     * Close one session's bridge-side state.
     *
     * The real bridge drops ten maps and returns `{closed:false}` for an unknown
     * id (idempotent, never throws), so a caller may call it unconditionally.
     * The stand-in keeps no per-session state beyond `scenarioState`; forgetting
     * that entry here would leak across a reopen in `multi`, so it is dropped.
     */
    case "session/close": {
      const id = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (id === "") return { closed: false };
      const had = scenarioState.delete(id);
      return { closed: had };
    }
    case "paseo/config/set":
      if (mode() === "preset-reject") {
        // The requested preset is refused without an error reply: the runtime
        // keeps the old preset, exactly the silent shape the plugin must notice
        // by reading `paseo/presets` afterwards.
        return { provider: "fake", model: "fake", reasoningEffort: null, preset: "default-pet" };
      }
      return { provider: "fake", model: "fake", reasoningEffort: null, preset: null };
    // The runtime settings surface: DSH's `settings.describe()` / `mutate()`
    // projected by the real bridge. The stand-in reads and rewrites one JSON
    // file so a check can drive both the read and the write path; an unset file
    // is the "no settings service" shape.
    case "paseo/settings/list": {
      const state = settingsScript();
      if (state === undefined) return { available: false, items: [] };
      return {
        available: state.available !== false,
        items: Array.isArray(state.items) ? state.items : [],
        ...(typeof state.reason === "string" ? { reason: state.reason } : {}),
      };
    }
    case "paseo/settings/set": {
      const scriptedFailure = settingsFailScript();
      if (scriptedFailure !== undefined && typeof scriptedFailure.code === "string") {
        return {
          ok: false,
          error: {
            code: scriptedFailure.code,
            message: typeof scriptedFailure.message === "string" ? scriptedFailure.message : scriptedFailure.code,
          },
        };
      }
      const state = settingsScript();
      const ns = typeof params?.ns === "string" ? params.ns : "";
      const path = Array.isArray(params?.path) ? params.path : [];
      const value = params?.value;
      const revision = params?.revision;
      if (state === undefined) {
        return { ok: false, error: { code: "settings_unavailable", message: "this profile composes no settings service" } };
      }
      const item = (Array.isArray(state.items) ? state.items : []).find((row) => row.ns === ns);
      if (item === undefined) return { ok: false, error: { code: "not_found", message: `no simple third-party toggle named "${ns}" is exposed` } };
      if (JSON.stringify(item.field.path) !== JSON.stringify(path)) {
        return { ok: false, error: { code: "not_found", message: `"${ns}" has no exposed field ${path.join(".")}` } };
      }
      if (item.field.revision !== revision) {
        return { ok: false, error: { code: "conflict", message: `settings conflict for "${ns}": expected revision ${String(item.field.revision)}` } };
      }
      item.field.value = value === true;
      item.field.revision += 1;
      writeScriptFile("DSH_FAKE_SETTINGS_FILE", state);
      // The real bridge's configEditor write makes the settings service emit
      // `settings/document-updated`, which the bridge app forwards. Emitting it
      // here is what lets a check assert the cross-session refresh path.
      notify("paseo/settings/changed", { ns });
      return { ok: true, ns, field: item.field };
    }
    case "shutdown":
      if (cancelTicker !== null) clearInterval(cancelTicker);
      setTimeout(() => process.exit(0), 10);
      return {};
    default:
      throw new Error(`fake bridge: unknown method ${method}`);
  }
}

/**
 * External settings change: the DSH web UI (or another session) flipping a
 * profile-wide switch while the composer is open.
 *
 * A check writes `{ns, value}` to `DSH_FAKE_SETTINGS_TRIGGER`; this watcher
 * applies it to the scripted list, bumps the revision and emits the bridge's
 * `paseo/settings/changed` notification — the only frame that makes the plugin
 * re-read and republish `session.config` without a configure request.
 */
const settingsFile = process.env.DSH_FAKE_SETTINGS_FILE;
const settingsTrigger = process.env.DSH_FAKE_SETTINGS_TRIGGER;
if (settingsFile !== undefined && settingsFile !== "" && settingsTrigger !== undefined && settingsTrigger !== "") {
  setInterval(() => {
    if (!existsSync(settingsTrigger)) return;
    let change;
    try {
      change = JSON.parse(readFileSync(settingsTrigger, "utf8"));
    } catch {
      return;
    }
    rmSync(settingsTrigger, { force: true });
    const state = settingsScript();
    if (state === undefined) return;
    const item = (Array.isArray(state.items) ? state.items : []).find((row) => row.ns === change.ns);
    if (item === undefined) return;
    item.field.value = change.value === true;
    item.field.revision += 1;
    writeScriptFile("DSH_FAKE_SETTINGS_FILE", state);
    notify("paseo/settings/changed", { ns: change.ns });
  }, 50).unref();
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (frame.id === undefined) return; // plugin -> bridge notifications: none today
  if (typeof frame.method !== "string") return; // response to a bridge -> plugin request
  logFrame(frame.method, frame.params);
  void handle(frame.method, frame.params, frame.id).then(
    (result) => reply(frame.id, result),
    (error) => out({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: String(error?.message ?? error) } }),
  );
});
