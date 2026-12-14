/**
 * One `dsh --profile paseo` child process, speaking the bridge's stdio JSON-RPC.
 *
 * A process serves **many** agent sessions. DSH pins the working directory,
 * provider, model and reasoning effort per session at `initialize`, so one
 * process can host several Paseo sessions at once — each with its own cwd,
 * route and MCP servers — instead of paying a full profile load per session.
 *
 * The split is deliberate:
 *
 * - **Session-scoped** (keyed by DSH session id in {@link DshProcess.attachSession}):
 *   events, status, questions, child notices, exit, and every request that names
 *   a session (prompt, cancel, revert, plan, usage, …).
 * - **Process-scoped**: stderr lines, JSON-RPC protocol failures, and the child's
 *   own lifecycle. Those belong to the child, not to any one session.
 *
 * @module dsh-paseo/server/dsh-process
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { resolveDshCommand, windowsDshLookup } from "./dsh-command.mjs";
import type { GoalErrorCode } from "../shared/goal";
import { JOB_STOP_ERROR_CODES, type JobErrorCode, type JobStopErrorCode } from "../shared/jobs";
import type { TeamErrorCode } from "../shared/team";
import { dshHome, profileName } from "./bootstrap";
import { ensureIdentityBashEnvScript, type PaseoAgentIdentity } from "./identity-env";
import { createFrameReader, splitFrames, type FrameReader } from "./frame-reader";

/** JSON-compatible value tree; declared in {@link ./json-value}. */
export type { JsonValue } from "./json-value";

/**
 * Environment keys Paseo's daemon or Paseo Hub injects **per session**.
 *
 * Host 0.16 spells out the daemon identity keys in `agentIdentityEnv`
 * (`agent-manager.js` under the package's `dist/server/server/agent/`):
 * `PASEO_AGENT_ID`, the agent's own cwd as `PASEO_AGENT_CWD`, and — only when
 * the agent belongs to a workspace — `PASEO_WORKSPACE_ID`. The workspace id
 * cannot be derived from the cwd because several workspaces can share one
 * directory.
 *
 * Paseo Hub triggers additionally inject per-execution metadata in `launchEnv`:
 * `PASEO_AGENT_PROVIDER`, `PASEO_AGENT_MODE`, and `PASEO_HUB_CONFIG_JSON`.
 * Ordinary interactive sessions carry none of those three, and different Hub
 * executions carry different `PASEO_HUB_CONFIG_JSON` payloads.
 *
 * Paseo plugins (such as `paseo-plugin-genui`) additionally inject per-session
 * thread storage directories: `BB_THREAD_STORAGE` and `PASEO_THREAD_STORAGE`.
 * Every agent gets its own directory path, so leaving them outside this list
 * causes `#retireUnusedPrewarmFor` / `#retireIdleEnvMismatch` to kill and cold-
 * respawn the shared `dsh` process on every open after idle, and leaks the first
 * session's storage directory into concurrent sessions.
 *
 * All eight are **per agent / per execution** by design: two sessions of one
 * connection routinely differ on them, so their divergence is not evidence of a
 * process environment that failed to apply. `#warnEnvDiffers` in `provider.ts`
 * exempts this whole list for exactly that reason.
 *
 * They must also never be handed to the **shared** child ({@link
 * DshProcess.start} drops every one of them), for two reasons:
 *
 * - A process-wide environment can only hold the first session's values, and a
 *   wrong identity or Hub trigger config is worse than none. The `paseo` CLI in
 *   a shell reads `PASEO_AGENT_ID` (`utils/caller-agent.js`) and
 *   `PASEO_WORKSPACE_ID` (`commands/agent/run.js`), while Hub executions carry
 *   trigger-specific `PASEO_HUB_CONFIG_JSON` that must neither leak into
 *   unrelated interactive sessions nor pin the shared child to a finished Hub
 *   run. Absent from the process env, the CLI simply has **no caller** instead
 *   of impersonating the first session.
 * - Paseo's own OpenCode v2 adapter solves the same problem per session. DSH
 *   has no per-session *process* env channel for these names (its `ctx.shellEnv`
 *   only serves `DSH_*`), so the equivalent is "not in the shared process env
 *   at all" plus a per-execution delivery: the plugin sends these fields on the
 *   session's `initialize`, the bridge stores them per DSH session and
 *   republishes them as `DSH_PASEO_*`, and the `BASH_ENV` hook maps those to
 *   the real names for every non-interactive `bash -c` (model bash, background
 *   jobs, sandbox). Persistent shells, the sidebar terminal and `run_code`'s
 *   `process.env` have no such channel.
 */
export const AGENT_IDENTITY_ENV_KEYS: readonly string[] = [
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
  "PASEO_AGENT_PROVIDER",
  "PASEO_AGENT_MODE",
  "PASEO_HUB_CONFIG_JSON",
  "BB_THREAD_STORAGE",
  "PASEO_THREAD_STORAGE",
];

/**
 * The same three facts as the bridge publishes them **inside** the child,
 * `DSH_`-prefixed (`ctx.shellEnv`, see `identity-env.ts`).
 *
 * They must leave the spawn env for the same reason the plain names do, and one
 * more: the child is spawned with a `BASH_ENV` script whose whole job is to map
 * `DSH_PASEO_*` back to `PASEO_*` for every non-interactive bash. Leaving them in
 * the process environment therefore re-creates the identity **after** the three
 * `PASEO_*` keys were removed — and it is not a theoretical path: a plugin or a
 * nested `dsh` started from inside a DSH shell inherits `DSH_PASEO_AGENT_ID` from
 * that shell's bash, so the shared child would carry the *outer* session's agent,
 * workspace and cwd, which is exactly the wrong-identity failure the plain-name
 * removal exists to prevent. `DSH_PASEO_PROFILE` / `_LANG` / the harness knobs are
 * unrelated settings, not identity, and stay.
 *
 * Derived from {@link AGENT_IDENTITY_ENV_KEYS} so the two lists cannot drift.
 */
export const DSH_AGENT_IDENTITY_ENV_KEYS: readonly string[] = AGENT_IDENTITY_ENV_KEYS.map(
  (key) => `DSH_${key}`,
);

/** Provider/model/thinking route pinned for the life of one process. */
export interface DshRoute {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/**
 * One MCP server Paseo attached to this session, mirroring the provider
 * contract's `ProviderMcpServerConfig`. `alwaysLoad` is deliberately absent: it
 * is a loading hint for runtimes that have one, and DSH has no equivalent.
 */
export type DshMcpServer =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
    };

/**
 * One switchable DSH permission preset. `name` is the display label its own
 * configuration declares and defaults to `value` in DSH, so the composer shows
 * the deployment's label instead of a raw key.
 */
export interface DshPermissionPreset {
  /** The preset key `/permission` accepts; never the display label. */
  value: string;
  /** The display label, falling back to {@link value} when none is configured. */
  name: string;
  description?: string;
}

/** One question the model asked, mirroring DSH's `AskUserQuestionItem`. */
export interface DshQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  intent?: {
    kind: string;
    approve?: string;
    callId?: string;
    detail?: string;
    subject?: string;
    remember?: unknown;
  };
}

/** One answer batch returned to DSH. */
export interface DshAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

/** A server -> client question request raised by the DSH bridge. */
export interface DshQuestionRequest {
  callId: string | null;
  timed: boolean;
  questions: DshQuestion[];
  /** Native session id of the asking agent; absent for older bridges. */
  sessionId?: string;
}

export interface DshApprovalRequest {
  requestId: string;
  toolName: string;
  callId?: string;
  reason?: string;
}
export interface DshApprovalAnswer {
  outcome: "allowed-once" | "rejected" | "cancelled" | "unavailable";
}
export type DshApprovalSignal = AbortSignal & { approvalTimedOut?: boolean };

/**
 * A server -> client notice that a native subagent child session exists. The
 * ids are DSH's own: `sessionId` is the child's native session id, and
 * `parentSessionId` is the direct parent's native session id.
 */
export interface DshChildOpened {
  sessionId: string;
  parentSessionId: string;
  mode?: string;
  label?: string;
  cwd?: string;
}

/** A `session.event` payload's outer envelope. */
export interface DshSessionEvent {
  sessionId: string;
  event: { type: string; [key: string]: unknown };
}

/** One model the runtime advertises, with its adapter-owned reasoning efforts. */
export interface DshCatalogModel {
  provider: string;
  id: string;
  name: string;
  description?: string;
  reasoning?: {
    defaultEffort?: string;
    efforts: Array<{ id: string; name: string; description?: string }>;
  };
}

/** The runtime's provider/model catalog. */
export interface DshCatalog {
  providers: Array<{ id: string; name: string }>;
  models: DshCatalogModel[];
  defaultProvider?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string | null;
  planMode?: boolean;
}

/**
 * One simple third-party DSH setting the bridge exposes as a composer switch.
 *
 * The plugin projects it as a two-option `select` (on/off) so the desktop
 * toolbar shows a name and the current state; the bridge-side contract here
 * stays boolean.
 *
 * The bridge projects DSH's runtime settings surface down to one boolean
 * switch per third-party plugin — either a form whose sole volatile field is
 * a boolean, or an explicitly selected main switch on a multi-field form
 * (`dsh-bridge/lib/settings-discovery.js`); everything else (other
 * multi-field forms, dicts, enums, official internals) is deliberately absent.
 * The value is **global** — a DSH profile is per
 * process and one `dsh` child serves every session of the connection — so the
 * same switch state belongs on every conversation, not on the one whose
 * composer happens to show it.
 */
export interface DshSettingsToggle {
  /** Profile entry id, e.g. `dsh-unrestricted` (the bridge's settings ns). */
  ns: string;
  /** The entry's configured module specifier, for logs and fallbacks. */
  moduleName: string;
  /**
   * Display title as the plugin package's language dictionary, e.g.
   * `{en: "Unrestricted mode", zh: "破限模式"}` (DSH inventory `meta.title`).
   *
   * The bridge deliberately passes the dictionary through instead of picking a
   * language: the bridge's environment is merged when the first session opens
   * and can differ from the daemon's, so resolving there could mix languages in
   * one menu. The session resolves it with the same `LOCALE` as every other
   * composer string.
   */
  title?: Record<string, string>;
  field: {
    /** The volatile field path inside that entry's Config. */
    path: string[];
    value: boolean;
    /** The settings document revision the value was read at (write precondition). */
    revision: number;
  };
}

/** The bridge's `paseo/settings/list` receipt. */
export interface DshSettingsList {
  /** False when the profile composes no settings service (or it failed to read). */
  available: boolean;
  items: DshSettingsToggle[];
  /** Why the list is unavailable; absent when `available` is true. */
  reason?: string;
}

/**
 * The bridge's `paseo/settings/set` receipt.
 *
 * Expected failures are a value, not a thrown JSON-RPC error: the plugin words
 * `conflict` / `not_found` / `settings_unavailable` differently for the user,
 * and a throw would collapse them into one generic configure failure.
 */
export type DshSettingsSetResult =
  | { ok: true; ns: string; field: { path: string[]; value: boolean; revision: number } }
  | { ok: false; error: { code: string; message: string } };

export interface AppliedDshSetting {
  ns: string;
  key: string;
  previous: boolean;
  value: boolean;
}

/**
 * The outcome of a rewind's file rollback, as reported by the bridge.
 *
 * `failed` is the only field that means "the conversation was rewound but a file
 * was not restored"; the provider turns it into a timeline notice. `rescue`
 * lists copies of the content that the restore overwrote, so a user can recover
 * a mistaken restore by hand.
 */
export interface DshRevertFiles {
  restored: string[];
  deleted: string[];
  skipped: string[];
  conflicts?: string[];
  maintenanceFailed?: boolean;
  unrecoverable?: Array<{ path: string; reason: string }>;
  error?: string;
  failed: Array<{ path: string; error: string }>;
  rescue: string[];
  rescueDir: string;
}

/**
 * The bridge's `paseo/revert` receipt.
 *
 * A failed rewind is a thrown RPC error, never a receipt: the bridge writes
 * nothing until its plan is valid, so there is no partial-success `error` kind
 * to represent here.
 */
export interface DshRevertResult {
  kind: "success";
  text?: string;
  files?: DshRevertFiles;
}

/**
 * The session's current context occupancy, measured by DSH's own replay-aware
 * token meter. Fields are absent when the runtime does not know them; a caller
 * must never substitute a default, because a fabricated window is worse than none.
 */
export interface DshUsage {
  available: boolean;
  /** Current context capacity of the live route, in tokens. */
  contextWindow?: number;
  /** Tokens the next request's prompt is expected to occupy. */
  usedTokens?: number;
}

/**
 * One kind of work DSH still runs for a session, as its own archive admission
 * (`workspace/session-activity`) reports it: `turn`, `job`, `subagent`,
 * `schedule`, or whatever else the profile composes.
 *
 * Paseo's idle cleanup is the consumer: a non-empty list means releasing this
 * session's runtime would end live work, so the runtime is kept.
 */
export interface DshActivity {
  /** The native session the work belongs to; a child's jobs are reported under the child. */
  sessionId: string;
  kind: string;
  items?: Array<{ id: string; label?: string }>;
}

/**
 * One background job of the composer's jobs pill, as the bridge projects it.
 *
 * The fields are DSH's own `JobView` vocabulary reduced to what a pill row
 * draws: identity, lifecycle, and the optional human-readable lines. `progress`
 * is cleared at settlement by DSH itself, so a settled row carries `detail`
 * (the terminal reason) instead — nothing is fabricated for either here.
 */
export interface DshJob {
  id: string;
  kind: string;
  label: string;
  status: "running" | "stopping" | "completed" | "killed" | "failed";
  /**
   * Whether DSH can accept a stop request for this job right now.
   *
   * The bridge derives it from the registry's lifecycle (only `running` is
   * stoppable); it is not re-decided here, because the row's button and the
   * registry's answer must agree.
   */
  canStop: boolean;
  /** Epoch ms when the job was registered. */
  startedAt: number;
  /**
   * The model's own one-line summary of what the command does, when the bridge
   * still remembers it for this session.
   *
   * `label` is the raw command, because that is what `dsh-tool-bash` registers.
   * This is the sentence DSH requires on every bash call and titles its own row
   * with, so it is what a reader can actually understand. Absent means "no
   * better title than the command" — never a placeholder.
   */
  description?: string;
  progress?: string;
  detail?: string;
  finishedAt?: number;
}

/**
 * One session's background jobs.
 *
 * `available: false` means the registry could not be read — not "no jobs". An
 * empty list is a real answer the pill hides on; an unreadable one must not be
 * shown as one.
 */
export interface DshJobs {
  available: boolean;
  jobs?: DshJob[];
  /**
   * Why the registry could not be read. `code` is the machine-readable half the
   * pill acts on: `bridge_too_old` / `registry_missing` stop its timer, while a
   * missing code or `rpc_failed` keeps the normal retry with backoff.
   */
  error?: { message?: string; code?: JobErrorCode };
}

/**
 * What a `paseo/jobs/stop` request answers, as the bridge shapes it.
 *
 * The bridge answers one of two objects (`{stopped: true, outcome, job}` or
 * `{stopped: false, code, message, job?}`); this is the plugin's normalized view
 * of both, so every caller above it handles one shape.
 */
export interface DshJobStop {
  ok: boolean;
  /** DSH's own `kill()` outcome, on success only. */
  outcome?: "requested";
  /** The projection after the attempt, when the bridge could project it. */
  job?: DshJob;
  /**
   * The refusal. `code` is machine-readable and `message` is the runtime's own
   * sentence — never a re-worded summary of it.
   */
  error?: { message: string; code: JobStopErrorCode };
}

/**
 * One goal as the bridge's `paseo/goal` returns it.
 *
 * This is DSH's `GoalView` passed through unchanged — the bridge's contract is
 * "the service's own view, not a reduced one" — so the plugin keeps the fields
 * it does not draw (`id`/`revision`/timestamps) out of its shared contract but
 * does not invent replacements for them either.
 *
 * `activation` is **process-local**: the bridge reads it from the live goal
 * service, and a cold session simply has no live goal (the bridge answers
 * `{goal: null}`). That is why this read cannot be served from the durable
 * projection alone — the projection deliberately carries no activation.
 */
export interface DshGoalView {
  id: string;
  revision: number;
  objective: string;
  phase: "active" | "paused" | "blocked" | "complete";
  /** Present exactly while `phase` is `blocked`. */
  blockedReason?: { code: string; message: string };
  maxGoalRounds: number;
  roundsStarted: number;
  createdAt: number;
  updatedAt: number;
  activation: "armed" | "disarmed";
}

/**
 * One session's current goal, as the composer's goal pill reads it.
 *
 * `available: false` means the goal could not be read — not "no goal". A goal
 * that was never created and a goal that was cleared are both a real `null`
 * answer; an unreadable one must not be shown as `null`, or the pill hides a
 * broken read and the user believes the goal is gone.
 */
export interface DshGoal {
  available: boolean;
  goal?: DshGoalView | null;
  /**
   * Why the goal could not be read. `code` is the machine-readable half the pill
   * acts on: `bridge_too_old` / `goal_unavailable` stop its timer, while a
   * missing code or the two transient codes keep the normal retry with backoff.
   */
  error?: { message?: string; code?: GoalErrorCode };
}

/**
 * What the session's `todos` projection can say about the current round.
 *
 * Three states, because they mean three different things to the popover:
 *
 * - `task`: an item is `in_progress`; its own `content` is shown verbatim.
 * - `none`: there is no such item — nothing was written this round (DSH resets
 *   the projection every turn), every item is settled, or the profile does not
 *   compose the todo tool at all. The popover draws no "now" line. The last case
 *   is deliberately folded in: "this profile has no todo tool" and "the model
 *   did not write a todo" are indistinguishable to the user and both mean "no
 *   task line", not an error.
 * - `unavailable`: the read failed for a reason that is not "no data" (a
 *   transport failure, a throwing projection). The goal read itself is fine, so
 *   the pill still draws; the failure is logged once instead of being shown as
 *   a missing line.
 */
export type DshCurrentTask =
  | { kind: "task"; task: string }
  | { kind: "none" }
  | { kind: "unavailable"; message: string };

/**
 * One session's team board as the team pill reads it: DSH's `agentTeam` wire
 * view, still unvalidated (`server/provider.ts` parses it with the shared Zod
 * schema).
 *
 * `team: null` = no stored log, or a log with no team state to show.
 *
 * `members` is **not** part of that wire view: the newer generation
 * (`dsh-agent-team`, DSH 0.2.2-rc.2+) removed the roster and defers to the
 * `subagentCatalog` projection, so `DshSession.team` derives it from the
 * Lead's continuable direct children and passes it here. The older generation
 * keeps its roster inside `team` and leaves this key absent.
 */
export interface DshTeam {
  available: boolean;
  team?: unknown;
  /** The derived roster for the newer generation; absent for the older one. */
  members?: unknown;
  error?: { message?: string; code?: TeamErrorCode };
}

/**
 * One entry of the composer's `/` menu. `kind` decides how running it works:
 * a registered `command` executes in the runtime, a `skill` rides a `/name`
 * user message that DSH's skill tool turns into an injected instruction set.
 */
export interface DshCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind: "command" | "skill";
}

/** One live assistant-stream frame, already reduced by the bridge. */
export interface DshAssistantFrame {
  type: "start" | "chunk" | "end";
  attemptId: string;
  revision: number;
  /** Present on `start`. */
  turn?: number;
  step?: number;
  /** Present on a `chunk`: DSH's epoch-ms publication time. */
  time?: number;
  /** Present on a `chunk`: which row the delta belongs to. */
  kind?: "text" | "reasoning";
  /** Present on a `chunk`. */
  text?: string;
  /** Present on `end`. */
  outcome?: { kind: "committed" | "abandoned" };
}

export interface DshProcessHandlers {
  onEvent(payload: DshSessionEvent): void;
  /**
   * A live assistant-stream frame reduced by the bridge.
   *
   * **This fork does not use the `assistant.stream` channel, and no handler
   * provides this method.** Upstream 0.2.12+ introduced it as its live-stream
   * path, but this fork's bridge already subscribes to DSH's
   * `agent/assistant-stream` frames itself, assembles them with DSH's own
   * `BlockAssembler` and forwards throttled snapshots as `paseo/assistant-delta`
   * session events. Running both would render every token twice.
   *
   * It stays on the contract so the two channels are *documented* rather than
   * confused: a bridge that sends `assistant.stream` while no handler is
   * installed is a mismatch this process reports (see the dispatch below),
   * never a frame it silently drops. The plugin's own bridge is the other
   * channel, so this only fires against a mismatched bridge build.
   */
  onAssistantStream?(frame: DshAssistantFrame): void;
  /** `sessionId` is DSH's own id, so the caller can route by session. */
  onStatus(status: string, sessionId: string): void;
  onOutputError?(message: string, sessionId: string): void;
  onQuestion(request: DshQuestionRequest, sessionId: string, signal?: AbortSignal): Promise<DshAnswer>;
  onPermission?(request: DshApprovalRequest, sessionId: string, signal: AbortSignal): Promise<DshApprovalAnswer>;
  /** A native subagent child session was observed; Paseo may show it. */
  onChildOpened?(payload: DshChildOpened): void;
  /**
   * A settings document the composer shows changed (another writer — the DSH
   * web UI, another Paseo session — or this connection's own write echoing
   * back). Process-scoped: one child serves every session, so every open
   * conversation must republish the same switch state.
   */
  onSettingsChanged?(ns: string): void;
  onLog(line: string): void;
  onExit(code: number | null, signal: string | null): void;
  onProtocolError(message: string): void;
}

/**
 * The handlers one attached session reports to.
 *
 * `onLog` and `onProtocolError` are deliberately absent. A stderr line or a
 * malformed frame belongs to the child, not to any one conversation, so a
 * session must not be able to silence diagnostics for the sessions sharing its
 * process — which is exactly what the parked pool's silent handler set used to
 * do to a whole process.
 */
export type DshSessionHandlers = Omit<
  DshProcessHandlers,
  "onLog" | "onProtocolError" | "onSettingsChanged"
>;

/**
 * One frame held until its producing session's lineage becomes resolvable.
 *
 * Only the frame kinds addressed by a producing session can be orphaned this
 * way: a JSON-RPC *response* is matched by request id and never routed by
 * session.
 *
 * `child-opened` is included, and that is the subtle part. It looks like it
 * should never need holding — it is the notice that *creates* a parent edge — but
 * its own `parentSessionId` can name a session nothing has announced yet (a
 * grandchild reported before the child that parents it). Recording the edge and
 * *delivering* the notice are separate: the edge is recorded unconditionally,
 * while delivery needs an owner, so an unresolvable notice was dropped and the
 * child never appeared in the session at all. Holding it is what lets a whole
 * chain surface once its top-level ancestor is announced.
 */
type OrphanFrame =
  | { kind: "event"; params: Record<string, unknown> }
  | { kind: "status"; params: Record<string, unknown> }
  | { kind: "output-error"; message: string }
  | { kind: "child-opened"; params: Record<string, unknown> };

/**
 * How many orphan frames one producing session may accumulate.
 *
 * The bound is set from the **producer**, not from what feels generous. While a
 * child session is unopened the bridge holds its frames itself, up to
 * `CHILD_BUFFER_CAP = 500` (`dsh-bridge/lib/server.js:135`), and only then opens
 * the child and flushes them (`server.js:429-437`). A single flush can therefore
 * deliver ~500 frames of ONE child in one burst, and they arrive here *before*
 * the ancestor notice that would make them routable. A bucket smaller than that
 * overflowed in the middle of the very burst it exists to survive, and the
 * eviction it then performed dropped the child's earliest output and usually its
 * first `turn/end` — the exact loss this buffer is here to prevent. 1024 leaves
 * room for two bridge buffers plus live traffic in flight.
 *
 * Overflow is no longer solved by dropping the oldest frame: an oldest-first
 * eviction tears a turn apart (a `turn/end` survives while its `turn/start` is
 * gone, or the reverse), which is worse than an empty bucket because the session
 * is then stuck in a state nothing will close. A bucket that reaches this bound
 * has a lineage that will never resolve in practice, so it is discarded whole
 * and reported loudly.
 */
const ORPHAN_FRAME_LIMIT = 1024;
/**
 * How long a frame may wait for its lineage.
 *
 * A child's parent notice normally arrives within the same burst, so this only
 * bounds a lineage that will never resolve (a child of a session this process
 * does not serve). Expiry re-checks the lineage once before giving up: a
 * resolvable chain that simply arrived late must be replayed rather than
 * dropped, because the two things that create an edge — `session.child-opened`
 * and `subagents()` — are both asynchronous relative to `session.open`, and a
 * bucket can outlive the notice by a few milliseconds.
 */
const ORPHAN_FRAME_TTL_MS = 5_000;
/**
 * How long `session/close` waits for its receipt before giving up.
 *
 * The bridge's close disposes the session's agent and has no deadline of its own,
 * so at the request default (120 s) one unresponsive close would hold the caller
 * for two minutes and every other session on the process queued behind it. The
 * local half of the close (detaching this session's handlers) has already
 * happened by then, and the failure is logged. Measured on the real bridge, the
 * bridge's own bookkeeping costs ~0.4 ms and the rest is however long the agent
 * takes to go idle, which for an interactive turn is seconds — 10 s covers it, and
 * the case it does not cover is handled rather than left to chance: the timed-out
 * request is remembered per session and the next attach waits for it
 * ({@link DshProcess.#closeTasks}). That is the difference between "we stopped
 * waiting" and "nobody is waiting any more".
 */
const SESSION_CLOSE_TIMEOUT_MS = 10_000;
/**
 * How long the idle-cleanup question waits for the bridge's activity answer.
 *
 * Paseo waits 10 s for the whole answer (`plugin-provider.js`
 * `ProviderRuntimeSession.canStopRuntime`, plus its own outer timeout in the
 * cleanup sweep), and its verdict on a timeout is "keep the runtime" — so giving
 * up first and **failing** the call says why in the log instead of leaving Paseo
 * to report the generic timeout. 8 s leaves room for the host's own bookkeeping.
 */
const ACTIVITY_TIMEOUT_MS = 8_000;
/**
 * How long the next attach waits for a close that outlived
 * {@link SESSION_CLOSE_TIMEOUT_MS}.
 */
const CLOSE_PENDING_TIMEOUT_MS = 35_000;

/**
 * How many requests one process may have in flight at once.
 *
 * Every request shares the default 120 s timeout, so a bridge that stops
 * answering used to let callers pile up without bound: one `#pending` entry, one
 * timer and one promise per call, all waiting out the same timeout. The cap is
 * far above real concurrency (turns and session-scoped writes are serialized per
 * conversation) and turns "the bridge is wedged" into a loud refusal of the next
 * request instead of unbounded growth behind a stuck pipe.
 */
const DEFAULT_MAX_PENDING_REQUESTS = 256;

/**
 * How many characters may wait in the outbound write queue before new frames are refused.
 *
 * `stdin.write()` reports backpressure by returning `false`, and the previous
 * code ignored that answer: Node buffered every frame a caller produced. A
 * screenshot in a prompt or a `paseo/history` request is hundreds of KB to tens
 * of MB, so a child that stops reading could hold an unbounded amount of the
 * plugin's memory. Frames go through one FIFO pump (same order as the calls,
 * which is the order the pipe would have had with synchronous writes) and this
 * bounds what may accumulate behind a stream that has not drained. Counted in
 * `String#length`, the unit the queued text is stored in; the real footprint is
 * within a factor of two.
 */
const DEFAULT_MAX_OUTBOUND_QUEUE_BYTES = 64 * 1024 * 1024;

/**
 * How long one `paseo/jobs` read may take.
 *
 * Much shorter than the other bounds here: the composer pill polls this on a timer
 * (`POLL_MS` in `client/jobs-pill.tsx`), so a slow answer is worth less than the
 * next poll. Named because the client's interval is chosen against it — changing
 * either without the other is what this constant makes visible.
 */
const JOBS_READ_TIMEOUT_MS = 15_000;

/**
 * How many consecutive `paseo/jobs` timeouts are tolerated before the bridge is
 * declared unusable.
 *
 * A long session's open/replay can make the bridge skip the poll for a long
 * while without being old or dead (measured on a 2700+ step session: a freshly
 * spawned bridge byte-identical to the source missed three consecutive jobs
 * polls for 15 s each). Eight silent retries cover roughly 2.5 minutes of such
 * a startup window; only the ninth consecutive miss classifies the bridge as
 * terminal. Any answer (including an `available:false` registry read) resets
 * the streak.
 */
const JOBS_TIMEOUT_TOLERANCE = 8;

/**
 * The bridge's reply when it does not implement a method at all — the verbatim
 * prefix its `handleRequest` `default:` branch throws. Matched as a substring for
 * the same reason as {@link DshProcess.#isNotInitializedError}: the transport
 * passes messages through unchanged.
 *
 * A bridge predating `paseo/jobs` is the real case, and it is **not** "the registry
 * could not be read" — the user's next step differs, so the two must not collapse
 * into one message.
 */
const UNKNOWN_BRIDGE_METHOD_PREFIX = "unknown paseo bridge method:";

/**
 * The transport's own "no answer" sentence; `#request`'s pending timer builds it
 * and the jobs timeout matcher reads it. One constant so the two cannot drift.
 */
const NO_ANSWER_PREFIX = "DeepSeek Harness did not answer ";

/**
 * What the client logs once when the profile's bridge has no `paseo/jobs`.
 *
 * The terminal `bridge_too_old` code makes the pill stop polling and hide; this
 * sentence is the one explanation of why it went away and what to do.
 */
const BRIDGE_TOO_OLD_MESSAGE =
  "this profile's bridge has no jobs support (it predates paseo/jobs); reload the plugin so the embedded bridge is rewritten";

/**
 * What the client logs/shows when `paseo/jobs` never answers at all.
 *
 * Distinct from {@link BRIDGE_TOO_OLD_MESSAGE} because the observed failure is a
 * timeout, not the bridge's "unknown method" reply: either an older/foreign
 * bridge build ignores methods it does not know instead of answering, or the
 * shared child is wedged. The returned code is still `bridge_too_old`: the jobs
 * contract's enum has no "unresponsive" member (it is the wire schema both sides
 * parse), and the user action is the same — reload the plugin so the embedded
 * bridge is rewritten.
 */
const BRIDGE_UNRESPONSIVE_MESSAGE =
  "this profile's bridge did not answer paseo/jobs (it may predate jobs support or be unresponsive); reload the plugin so the embedded bridge is rewritten";

/**
 * How long one `paseo/jobs/stop` request may take.
 *
 * The same budget as a jobs read, and for the same reason: this is asked from a
 * popover the user is looking at. It is *not* a settlement wait — DSH's `kill()`
 * only requests cancellation and answers immediately (the job then reports
 * `stopping`), so the bound only covers the bridge's round trip and a cancel
 * path that blocks. A stop that needs longer is a bridge that is not answering,
 * and the user's next action (press again after a reload) is unaffected.
 */
const JOBS_STOP_TIMEOUT_MS = 15_000;

/**
 * What the pill shows when the profile's bridge predates `paseo/jobs/stop`.
 *
 * `bridge_too_old`, always: the profile's embedded bridge is only rewritten by a
 * plugin (re)load, so no retry in this process can add the method.
 */
const STOP_BRIDGE_TOO_OLD_MESSAGE =
  "this profile's bridge has no job-stop support (it predates paseo/jobs/stop); reload the plugin so the embedded bridge is rewritten";

/**
 * What the pill shows when `paseo/jobs/stop` never answers at all.
 *
 * A timeout, not the bridge's "unknown method" reply: an older/foreign bridge
 * build may ignore methods it does not know, or the shared child is wedged.
 * Retrying is safe (a second stop on a stopping job answers `job_not_stoppable`),
 * so this stays `rpc_failed` rather than the terminal `bridge_too_old`.
 */
const STOP_NO_ANSWER_MESSAGE =
  "this profile's bridge did not answer paseo/jobs/stop (it may predate job-stop support or be unresponsive); reload the plugin so the embedded bridge is rewritten";

/**
 * The bridge's `paseo/jobs/stop` answer as it crosses the wire.
 *
 * Deliberately `unknown` fields: the plugin validates the one discriminant it
 * acts on (`stopped`), and every refusal code against the shared list, instead
 * of trusting a shape that a profile's older embedded bridge may not honor.
 */
interface DshJobStopWire {
  stopped?: unknown;
  outcome?: unknown;
  job?: unknown;
  code?: unknown;
  message?: unknown;
}

/** One refusal's message, with a code that never leaves the shared enum. */
function jobStopFailure(code: unknown, message: string): DshJobStop {
  const known = (JOB_STOP_ERROR_CODES as readonly string[]).includes(String(code))
    ? (String(code) as JobStopErrorCode)
    : "rpc_failed";
  return { ok: false, error: { message, code: known } };
}

/**
 * The bridge's answer when the profile does not compose a job registry at all.
 *
 * The text is produced by the embedded bridge and travels unchanged; matching it
 * here is how the plugin half turns a message-only answer into the terminal
 * `registry_missing` code. Kept as one constant so a future bridge wording change
 * is a single edit rather than two independent string literals.
 */
const REGISTRY_MISSING_MESSAGE = "this DSH runtime composes no job registry";

/**
 * Give every failed jobs answer a machine-readable code.
 *
 * The bridge predates the `code` field, so its failures arrive without one.
 * `registry_missing` is the one terminal case it can express; everything else
 * stays `rpc_failed` (transient, retried with backoff). A code that already
 * travelled through is preserved — this only fills the gap.
 */
function withJobsErrorCode(result: DshJobs): DshJobs {
  if (result.available) return result;
  const message = result.error?.message ?? "the DSH runtime could not list this session's jobs";
  const code =
    result.error?.code ??
    (message === REGISTRY_MISSING_MESSAGE ? "registry_missing" : "rpc_failed");
  return { ...result, error: { message, code } };
}

/**
 * How long one `paseo/goal` read may take.
 *
 * The same bound as {@link JOBS_READ_TIMEOUT_MS} and for the same reason: the
 * goal pill polls this on a timer, so a slow answer is worth less than the next
 * poll. The two are separate constants because they are two methods with
 * independent costs, but they are chosen together — the client's interval is
 * picked against the shorter of them.
 */
const GOAL_READ_TIMEOUT_MS = 15_000;

/**
 * The session-projection key DSH's `dsh-tool-todo` maintains.
 *
 * Value: `[{content, status: "pending"|"in_progress"|"completed"}]` or `null`
 * (`dsh-tool-todo/lib/index.js`: written by `todo/write`, reset to `null` on
 * `turn/start`). Read through the bridge's existing `paseo/projections` method —
 * no bridge change — which is why the plugin can show "what is happening this
 * round" at all: the goal itself carries a round *budget*, never a completion
 * percentage.
 */
const TODOS_PROJECTION_KEY = "todos";

/**
 * The bridge's refusal when a profile composes no projection for a key.
 *
 * Verbatim from `dsh-bridge/lib/server.js` (`projections()`: `throw new Error(
 * \`unknown or unavailable projection key: ${key}\`)`). It is a **normal** answer
 * for the todo read — a profile without `dsh-tool-todo` simply has no task line
 * — so it maps to `none`, not to a failure.
 */
const UNKNOWN_PROJECTION_KEY_PREFIX = "unknown or unavailable projection key:";

/**
 * What the client logs once when the profile's bridge has no `paseo/goal`.
 *
 * The terminal `bridge_too_old` code makes the pill stop polling and hide; this
 * sentence is the one explanation of why it went away and what to do.
 */
const GOAL_BRIDGE_TOO_OLD_MESSAGE =
  "this profile's bridge has no goal support (it predates paseo/goal); reload the plugin so the embedded bridge is rewritten";

/**
 * The bridge's answer when the profile does not compose a goal service.
 *
 * **Verbatim from the bridge** (`dsh-bridge/lib/server.js:3190`, `goal()`'s
 * `if (goals === undefined) throw new Error('this DSH runtime composes no goal
 * service')`): the plugin half only sees the error message, so it matches this
 * sentence to turn the terminal `goal_unavailable` code on. The two strings are
 * one contract across the package boundary, which is why
 * `harness/goal-server-check.cjs` reads the bridge source and asserts equality
 * instead of trusting this comment — a reworded bridge sentence would otherwise
 * silently downgrade "this profile has no goal feature" to a transient
 * `rpc_failed`, and the pill would retry a condition that cannot change.
 *
 * The wording is the bridge's; do not "tidy" it here.
 */
const GOAL_SERVICE_MISSING_MESSAGE = "this DSH runtime composes no goal service";

/**
 * The bridge's `requireSession` refusal, verbatim (`dsh-bridge/lib/server.js`).
 *
 * A goal read can arrive before the session exists — the pill polls as soon as
 * the agent directory lists it — so this is a normal transient state, not a
 * broken read. Matched as a prefix because the bridge appends the session id.
 */
const UNKNOWN_BRIDGE_SESSION_PREFIX = "unknown or not-yet-created session:";

/**
 * The bridge's refusal when its live agent was disposed underneath it.
 *
 * Also transient: the session is being torn down, and the next poll after the
 * reopen answers (or the agent is gone and the pill is removed with it).
 */
const DISPOSED_BRIDGE_AGENT_PREFIX = "session agent was disposed outside the server:";

/**
 * Give every failed goal answer a machine-readable code.
 *
 * The bridge may answer with a code already (`goal_unavailable` travels with the
 * missing-service message), and this fills the gap for an older bridge that only
 * sends a message — the same shape {@link withJobsErrorCode} handles. Anything
 * unrecognised stays `rpc_failed`: transient, retried with backoff, and the pill
 * keeps its last good state instead of disappearing on one bad poll.
 */
function withGoalErrorCode(result: DshGoal): DshGoal {
  if (result.available) return result;
  const message = result.error?.message ?? "the DSH runtime could not read this session's goal";
  const code =
    result.error?.code ??
    (message === GOAL_SERVICE_MISSING_MESSAGE ? "goal_unavailable" : "rpc_failed");
  return { ...result, error: { message, code } };
}

/** The session-projection key DSH's agent-team bundle maintains (`teamProjectionDefinition.key`). */
const TEAM_PROJECTION_KEY = "agentTeam";

/** Logged once when the bridge predates `paseo/projections`; the team pill hides. */
const TEAM_BRIDGE_TOO_OLD_MESSAGE =
  "this profile's bridge has no paseo/projections; reload the plugin so the embedded bridge is rewritten";

/** What one attached session contributes besides its handlers. */
export interface DshSessionOptions {
  systemPrompt?: string;
  /**
   * Paseo's own name for this session's agent.
   *
   * Forwarded on the session's `initialize` frame; the bridge remembers it and
   * writes it as the DSH session title once the session is live. Without it a
   * session whose first message is a host envelope has no DSH title at all (the
   * title service only titles human `user` messages), so DSH's session list
   * shows it as untitled.
   */
  title?: string;
  /**
   * Paseo's per-agent identity for this session, forwarded on its `initialize`.
   *
   * The shared child's process env deliberately carries none of these values
   * (they would all be the first session's). The bridge records them by DSH
   * session id and republishes the current execution's as `DSH_PASEO_*`, which
   * the `BASH_ENV` hook maps to the real `PASEO_*` names. Undefined means "no
   * Paseo identity" — never "inherit another session's".
   */
  identity?: PaseoAgentIdentity;
  /** Working directory this session runs in; defaults to the process's. */
  cwd?: string;
  /** Route this session is pinned to; defaults to the process's. */
  route?: DshRoute;
  /** MCP servers Paseo handed this session. */
  mcpServers?: Readonly<Record<string, DshMcpServer>>;
}

export interface DshProcessOptions extends DshProcessHandlers {
  cwd: string;
  route: DshRoute;
  onSettingApplied?: (change: AppliedDshSetting) => void;
  /**
   * The id this process is constructed under.
   *
   * Three roles, and the third is what makes its meaning precise:
   *
   * 1. A real conversation attached at construction (the single-session
   *    construction, and every one-shot probe that names a real id).
   * 2. The fallback key for `#sessionOptions` when a session names none.
   * 3. **Possibly not a session at all.** The shared process is constructed
   *    with a sentinel (`POOL_PLACEHOLDER_SESSION_ID` in `provider.ts`), which
   *    serves sessions through {@link DshProcess.attachSession} and has no
   *    conversation of its own. That sentinel must never reach a session-scoped
   *    bridge frame, so the process-level `initialize` is sent WITHOUT it: see
   *    {@link DshProcess.#initializeSession} for where and why the two kinds of
   *    initialization diverge.
   */
  sessionId: string;
  /** Extra environment for the child; merged over the daemon's environment. */
  env?: Record<string, string>;
  /**
   * MCP servers Paseo handed this session — the process-level default.
   *
   * DSH mounts MCP servers per agent, so they are no longer a boot-time
   * `--patch` overlay: {@link DshProcess.attachSession} takes each session's own
   * map, and the process sends it to the bridge as a `paseo/mcp/set` frame
   * before that session's first request. This field covers the single-session
   * construction where there is nothing to override it with.
   */
  mcpServers?: Readonly<Record<string, DshMcpServer>>;
  /**
   * Whether `start()` pins a route with `initialize`. Catalog reads skip it,
   * because `paseo/catalog` needs no agent and a bad route must not hide the
   * model list that would let the user pick a good one.
   */
  initializeRoute?: boolean;
  /**
   * Leave the process-level route **unpinned** in `start()` and let the first
   * attached session pin it through {@link DshProcess.pinRoute}.
   *
   * Used by the connection prewarm when the profile's catalog is not on disk
   * (a profile edit, a DSH upgrade or a key rotation invalidates it): the route is
   * only this process's default, and the first session initializes with its own
   * any way. Spawning still boots the profile — which is the whole point of the
   * prewarm — without reading a cold catalog through a throwaway probe, the spawn
   * that used to collide with the successor's shared child on the profile's fixed
   * listener.
   *
   * Unlike `initializeRoute: false` this leaves `#ensureSessionReady` armed, so
   * sessions still initialize normally once their route is pinned.
   */
  deferRoute?: boolean;
  /**
   * Cap on in-flight requests; production uses {@link DEFAULT_MAX_PENDING_REQUESTS}.
   *
   * Exposed so a check can drive the refusal path with a small value instead of
   * opening hundreds of requests against a child that never answers — the same
   * reason `FrameReaderOptions.maxPendingBytes` exists.
   */
  maxPendingRequests?: number;
  /**
   * Cap on queued outbound characters; production uses
   * {@link DEFAULT_MAX_OUTBOUND_QUEUE_BYTES}.
   *
   * A check seam for the same reason as {@link maxPendingRequests}: the real
   * bound is 64 MiB, and driving it by actually queueing 64 MiB would make the
   * regression slower and less deterministic than the mechanism it tests.
   */
  maxOutboundQueueBytes?: number;
  /**
   * Called synchronously right after `spawn()`, with the child's pid and the
   * binary it was spawned from.
   *
   * The provider uses it to write the cross-process record (`shared-dsh-record.ts`)
   * in the same tick as the spawn. It is **not** a lifecycle hook: a spawn that
   * later fails still reports, and the provider owns whatever happens next.
   */
  onSpawned?: (pid: number, command: string) => void;
}

/**
 * The `dsh` executable to spawn.
 *
 * `DSH_BINARY` is an explicit operator setting, so a path that cannot be
 * executed is a configuration error and is reported as one. The old fallback —
 * silently using the `dsh` on `PATH` — ran a *different* binary than the one
 * asked for (another version, another profile, another bridge) and turned a
 * mistyped path into a normal-looking start; a review probe aimed at a
 * nonexistent path briefly launched the real `dsh` this way.
 *
 * Unset keeps the historical search unchanged: `dsh` from `PATH`, then the
 * per-user install. A bare name in `DSH_BINARY` is left to `spawn`'s own PATH
 * lookup, which reports ENOENT loudly through the child's `error` event.
 *
 * @throws when `DSH_BINARY` names a path that is missing or not executable.
 */
/**
 * The `dsh` executable this plugin spawns (and the catalog cache fingerprints).
 *
 * Exported because the on-disk catalog cache must invalidate when the binary it
 * was read from changes (`catalog-cache.ts`); resolving the path twice with two
 * different rules would let the cache survive an upgrade.
 *
 * `DSH_BINARY` is read from the plugin process's environment, not the session's:
 * the on-disk catalog cache fingerprints the binary from this same function
 * (`provider.ts`), and letting the spawn path read a session override would
 * give the two sides different answers — the cache rule at the top of this
 * comment is exactly what that would break. Sessions may still override
 * `DSH_PASEO_PROFILE`; the binary is a process-wide runtime choice.
 *
 * @throws when `DSH_BINARY` names a path that is missing or not executable.
 */
export function resolveDshBinary(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  const configured = process.env.DSH_BINARY;
  if (configured !== undefined && configured !== "") {
    // Both separators: a Windows path arrives with `\`, and treating it as a
    // bare name would hand an unvalidated shim to `spawn`.
    if (!configured.includes("/") && !configured.includes("\\")) return configured;
    const binary = resolve(configured);
    assertExecutable(binary);
    return binary;
  }
  if (process.platform === "win32") return "dsh";
  let relative = false;
  for (const dir of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    relative ||= !isAbsolute(dir);
    const candidate = resolve(dir, "dsh");
    if (executableFailure(candidate) === undefined) return relative ? candidate : "dsh";
  }
  if (env.HOME) {
    const candidate = resolve(env.HOME, ".local/bin/dsh");
    if (executableFailure(candidate) === undefined) return candidate;
  }
  return "dsh";
}

export function normalizeDshEnv(
  overrides: Readonly<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv & { DSH_HOME: string; DSH_PASEO_PROFILE: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  const profile = profileName(env);
  if (process.env.DSH_BINARY) env.DSH_BINARY = resolveDshBinary(env);
  else delete env.DSH_BINARY;
  return { ...env, DSH_HOME: dshHome(env), DSH_PASEO_PROFILE: profile };
}

function executableFailure(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return "it is not a regular file";
    accessSync(path, constants.X_OK);
    return undefined;
  } catch (error) {
    return toError(error, "it cannot be executed").message;
  }
}

/** Throw with the reason when `path` cannot be spawned as an executable. */
function assertExecutable(path: string): void {
  const reason = executableFailure(path);
  if (reason !== undefined) {
    throw new Error(
      `DSH_BINARY is set to "${path}", but it is not executable (${reason}); `
        + "refusing to fall back to the dsh on PATH — fix DSH_BINARY or unset it",
    );
  }
}

/**
 * Whether this launch is a Windows npm-shim shape that the resolver left alone.
 *
 * `launch.args.length === 0` means `resolveDshCommand` did not rewrite the
 * command; on Windows a `dsh`/`dsh.cmd`/`dsh.ps1` name in that state cannot be
 * spawned directly. Native `dsh.exe` and custom non-`dsh` executables are not
 * this shape and keep their existing error text.
 *
 * `launch.command === binary` is the "left alone" half of the contract: the
 * fallback discovery can resolve a bare `dsh` to a native `dsh.exe` **path** in
 * a common install directory, and that launch must not be explained as an
 * unresolved shim just because it still starts with `dsh`.
 *
 * @param binary - the command `resolveDshBinary` selected.
 * @param launch - `resolveDshCommand`'s result.
 */
function isUnresolvedWindowsShim(binary: string, launch: { command: string; args: string[] }): boolean {
  return (
    process.platform === "win32"
    && launch.command === binary
    && launch.args.length === 0
    && /^dsh(?:\.cmd|\.ps1)?$/i.test(basename(binary))
  );
}

/**
 * Explain a Windows spawn failure caused by an unresolved npm launcher.
 *
 * `resolveDshCommand` deliberately returns the original command when nothing
 * can be launched: either the PATH scan (and the common per-user install
 * directories it falls back to) found **no** `dsh` launcher at all, or it found
 * one that is not an official npm install (a custom `.cmd` wrapper, a broken
 * `package.json`, a missing `bin` entry). On Windows both leave `spawn` failing
 * with a bare `ENOENT`/`EINVAL` that names no cause and suggests no fix. This
 * wrapper separates the two cases — "install it" vs. "fix that launcher" — and
 * names the first launcher the lookup did find, while leaving POSIX and
 * resolved/native launches byte-identical.
 *
 * @param error - the spawn error (its message is extended in place).
 * @param binary - the command `resolveDshBinary` selected.
 * @param launch - `resolveDshCommand`'s result; non-empty args mean it resolved.
 * @param env - the environment the child would have been spawned with.
 * @param cwd - the directory the child would have been spawned in.
 */
function explainUnresolvedShim(
  error: Error,
  binary: string,
  launch: { command: string; args: string[] },
  env: NodeJS.ProcessEnv,
  cwd: string,
): Error {
  if (!isUnresolvedWindowsShim(binary, launch)) return error;
  // Two error listeners may see the same Error object; extend it once. Both
  // messages end with the same doc pointer, so this guard stays sufficient.
  if (error.message.includes("docs/WINDOWS.md")) return error;
  const lookup = windowsDshLookup(env, cwd);
  const found = lookup.pathHits[0] ?? lookup.fallbackHits[0];
  if (found === undefined) {
    // Nothing to fix and nothing to point at: the launcher is simply absent.
    error.message +=
      " — Windows could not find a dsh launcher: no dsh.exe, dsh.com or dsh.cmd on the session PATH"
      + " or in the common Windows install directories (%APPDATA%\\npm, fnm aliases, nvm-windows symlink,"
      + " Volta, pnpm, Scoop). Install DeepSeek Harness (npm install -g @deepseek-ai/dsh) and put the dsh"
      + " launcher on PATH, add the directory that holds it to PATH, or set DSH_BINARY to that launcher or"
      + " its Node entry file. See docs/WINDOWS.md.";
    return error;
  }
  // A launcher exists but is not the official npm layout (or its entry file is
  // missing): keep the layout-shaped explanation, plus the file that was found.
  error.message +=
    " — Windows could not resolve this dsh launcher to its Node entry point: it is not the official npm"
    + " @deepseek-ai/dsh layout (dsh.cmd beside node_modules/@deepseek-ai/dsh with a readable package.json"
    + " bin entry), or the entry file is missing. Set DSH_BINARY to the real dsh.exe or to that package's"
    + " Node entry file, and see docs/WINDOWS.md."
    + ` (found: ${found})`;
  return error;
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (typeof value === "object" && value !== null && "message" in value) {
    return new Error(String((value as { message: unknown }).message));
  }
  return new Error(fallback);
}

/**
 * The working directory a **shared** `dsh` child is spawned in.
 *
 * The shared child outlives every session it serves, so its own cwd must not be
 * any one session's workspace. It used to be the first session's cwd, and when
 * that workspace was a disposable Paseo worktree the child's `/proc/<pid>/cwd`
 * turned into `(deleted)` the moment the worktree was removed. From then on
 * **every** session's bash calls failed with `spawn systemd-run ENOENT`: DSH's
 * Linux scope launcher (`@deepseek-ai/dsh-subprocess-local`, `lib/index.js:546`
 * and `:575`) starts `systemd-run` with `cwd: process.cwd()`, and a deleted
 * directory cannot be a child's working directory. Session cwd is unaffected —
 * it travels per session in `initialize` — which is why the failure looked
 * unrelated to the workspace that was deleted.
 *
 * The home directory is the right anchor because it belongs to the user, not to
 * a workspace: no Paseo workspace cleanup deletes it, and DSH persists
 * everything under `DSH_HOME`, so the child never writes relative to its cwd. A
 * home directory that does not exist (or is not a directory) falls back to the
 * system temp directory, which always exists; that branch only covers a broken
 * deployment, and a spawn in a missing directory would fail loudly anyway.
 *
 * @param home - candidate home directory; defaults to `os.homedir()`.
 * @param fallback - candidate fallback; defaults to `os.tmpdir()`.
 * @returns the first candidate that is an existing directory, else `fallback`.
 */
export function stableProcessCwd(home: string = homedir(), fallback: string = tmpdir()): string {
  for (const candidate of [home, fallback]) {
    if (candidate === "") continue;
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* not an existing directory: try the next candidate */
    }
  }
  return fallback;
}

interface Pending {
  written: boolean;
  deadline: number;
  expire(): void;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function notSent(reason: unknown): Error {
  return Object.assign(new Error(toError(reason, "failed to send to the bridge").message, { cause: reason }), {
    delivery: "not_sent",
  });
}

interface SessionClose {
  waiters: Set<() => void>;
  failure?: Error;
}

/** The DSH plugin each injected stdio MCP server is mounted through. */
const MCP_CLIENT_PLUGIN = "@deepseek-ai/dsh-mcp-client";

/**
 * The bridge bundle's MCP gateway: three discovery/call tools instead of one
 * schema per MCP tool.
 *
 * Streamable-HTTP servers are proxied rather than mounted directly because a
 * server with dozens of tools costs that many schemas in every request — Paseo's
 * own server is 61 tools (~33 KB). The gateway keeps the same endpoint and token
 * flowing while the model pays for only the tools it actually discovers.
 *
 * The specifier is **relative to the bridge bundle**, not a package name: the
 * gateway ships inside `dsh-paseo-bridge`, and this plugin cannot name a package
 * it does not depend on. The bridge resolves each entry's `name` with a plain
 * `import()`, so a relative path loads the gateway module from its own lib
 * directory while a bare specifier still loads a profile-installed plugin. That
 * keeps the choice of *which* plugin mounts which server here, where the
 * translation lives, instead of hardcoding a plugin name in the bridge.
 */
const MCP_GATEWAY_PLUGIN = "./mcp-gateway.js";

/**
 * The stdio servers allowed to ride the gateway instead of the stock client.
 *
 * Proxying is a **capability trade**, not an optimisation: a proxied server's
 * tools stop being callable directly and become reachable only through
 * `mcp_list_tools` / `mcp_tool_schema` / `mcp_call_tool`, so each use costs two
 * extra round trips and the model has to know a tool exists before calling it.
 * That is the right trade only for a server that is wide, rarely used and narrow
 * in purpose — Paseo's Server Browser bridge (25 tools, ~20 KB of schema in every
 * request, called in a minority of sessions).
 *
 * It is the wrong trade for anything a user configured themselves: their stdio
 * MCP was mounted with its full schema on purpose, and silently demoting it to
 * three-step discovery is a regression they never asked for. Hence a whitelist by
 * name rather than "all stdio".
 */
const GATEWAY_STDIO_SERVERS: ReadonlySet<string> = new Set(["server_browser"]);

/**
 * One entry of the gateway's `config.servers` map.
 *
 * The gateway picks the transport from the shape (`url` → Streamable HTTP,
 * `command` → stdio) and refuses an entry that names both or neither, so this
 * union is also the contract for what may be proxied.
 */
type GatewayServerConfig =
  | { url: string; headers?: Record<string, string> }
  | { command: string; args?: string[]; env?: Record<string, string> };

/**
 * DSH's `serverName` contract: a tool-name namespace, not a free-form label.
 *
 * It applies to **one** path only — a server mounted through the native
 * `dsh-mcp-client`, where DSH builds tool names as `mcp__<serverName>__<tool>`,
 * so the name has to be usable as an identifier fragment. A server that rides the
 * gateway never becomes a tool namespace (its tools are reached through
 * `mcp_call_tool` and addressed by string), and the gateway's own `Config` is a
 * plain dict that accepts any key — measured: `foo.bar`, `com.acme.tools`,
 * `my server` and even a CJK name all validate there.
 *
 * Applying it to every server was a defect with an outsized symptom: Paseo does
 * not restrict server names either (`z.record(z.string(), McpServerConfigSchema)`
 * plus a duplicate check), so a user or plugin that configured `com.acme.tools`
 * as an HTTP server could not open the session **at all** — not even with Paseo's
 * own tools, because this throws during `attachSession`.
 */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Keys that must not be used as a gateway server name.
 *
 * `__proto__` is the only one that matters and it is not a style preference: the
 * gateway's `config.servers` is a dictionary built from this object, and a
 * `__proto__` key does not behave like a key in a JavaScript object — it either
 * mutates the prototype or silently vanishes from `Object.keys`, which is the
 * "server quietly disappeared" failure this whole translation layer is supposed
 * to prevent. Refusing it by name is the loud half of that choice; the silent
 * half (a `proxied` map with a prototype) is fixed by `Object.create(null)`.
 */
const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["__proto__"]);

/**
 * Name of the browser bridge entry this plugin injects itself.
 *
 * It is also the gateway whitelist entry above: the bridge is stdio-only and
 * declares 25 tools, so mounting it natively would put ~20 KB of schema in every
 * request of every session that merely *has* a browser.
 */
const BROWSER_MCP_SERVER = "server_browser";

/** Expand a leading `~` the way Paseo's own home resolver does. */
function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

/** A path from the environment, treating empty/whitespace as unset. */
function envPath(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  return resolve(expandHome(raw));
}

/**
 * Paseo's own home directory, resolved like `@getpaseo/server` does.
 *
 * `PASEO_HOME` is set on the daemon's environment and inherited by the plugin
 * process, so a non-default install still finds its workspace registry. Reading
 * `~/.paseo` unconditionally would silently point at the wrong tree there.
 */
function paseoHome(env: Readonly<Record<string, string | undefined>>): string {
  return envPath(env, "PASEO_HOME") ?? join(homedir(), ".paseo");
}

/**
 * The Server Browser plugin's per-workspace data directory.
 *
 * Mirrors the plugin's own resolution (`server/runtime.ts` and
 * `server/browser-manager.ts`): the runtime root defaults to
 * `~/.local/share/paseo-server-browser`, and the data root is `<runtime>/visual`
 * unless `PASEO_SERVER_BROWSER_DATA` names it outright. Both variables exist so a
 * deployment can move the runtime off the home directory, and the bridge path is
 * only ever `join(dataRoot, 'mcp-bridge.mjs')`.
 */
function browserDataRoot(env: Readonly<Record<string, string | undefined>>): string {
  const configured = envPath(env, "PASEO_SERVER_BROWSER_DATA");
  if (configured !== undefined) return configured;
  const runtime = envPath(env, "PASEO_SERVER_BROWSER_RUNTIME")
    ?? join(homedir(), ".local", "share", "paseo-server-browser");
  return join(runtime, "visual");
}

/**
 * Map a session's working directory to the Paseo workspace that owns it.
 *
 * Paseo keeps its registry in `$PASEO_HOME/projects/workspaces.json`, and the
 * browser plugin names each workspace's data directory after `workspaceId`. Only
 * an unarchived workspace whose `cwd` resolves to the same directory counts:
 * archived records keep their `cwd`, and two live records can share one directory
 * (a reopened workspace leaves the old one behind), so an ambiguous match is
 * reported as "no workspace" rather than picking one.
 *
 * @returns the workspace id, or `undefined` when the mapping is missing or unclear.
 */
function browserWorkspaceId(
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = readFileSync(join(home, "projects", "workspaces.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return undefined;
  const target = resolve(cwd);
  const matches: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { workspaceId?: unknown; cwd?: unknown; archivedAt?: unknown };
    if (record.archivedAt !== null && record.archivedAt !== undefined) continue;
    if (typeof record.cwd !== "string" || typeof record.workspaceId !== "string") continue;
    if (resolve(record.cwd) !== target) continue;
    // The id becomes a path segment, so a record that is not a plain id is not usable.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(record.workspaceId)) continue;
    matches.push(record.workspaceId);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The Server Browser bridge as an MCP server for one session, or `undefined`.
 *
 * The bridge is a stdio MCP server shipped by Paseo's Server Browser plugin
 * (`<dataRoot>/mcp-bridge.mjs`); it takes the workspace's `session.json` path as
 * its only argument and reads the CDP endpoint and token from that file itself.
 * This function therefore only computes the path — it never reads the metadata,
 * which carries a credential that has no business passing through here.
 *
 * **Fail-open on purpose.** Every failure returns `undefined` and nothing throws:
 * the result is merged into the same `--patch` that mounts Paseo's own 61-tool
 * server, so a throw here would take the agent's whole tool surface down with it.
 * Losing the browser is a degraded feature; losing Paseo's tools is a broken
 * session. A missing `session.json` is *not* checked: it only exists while the
 * browser runs, and the bridge reports that state itself with a clear message,
 * while a patch built at boot must keep working after the user starts the browser.
 *
 * @param cwd - the session's working directory, as passed to `dsh`.
 * @returns a stdio MCP server entry, or `undefined` when the bridge cannot be located.
 */
export function browserMcpServer(cwd: string): DshMcpServer | undefined {
  return resolveBrowserMcpServer(cwd).server;
}

/**
 * Validate a session's MCP servers **before** anything is spawned for it.
 *
 * `attachSession` already translates the entries, and that translation is what
 * rejects an unmountable server — but `attachSession` runs *after*
 * `acquireProcess()` (`session.ts` `open()`), so on a cold pool a refused open has
 * already spawned a `dsh` child and validated its route before the rejection is
 * even reached. The child is retired ~4 s later, so nothing leaks, but the work is
 * pointless and — worse — the assertion that used to guard it was written against
 * the warm pool, where no spawn happens anyway, so it could not fail.
 *
 * This runs the same translation early and discards the result. Same function, so
 * the two answers cannot disagree: a pre-check that disagreed with the real one
 * would be a new class of bug (an open rejected for a server that would have
 * mounted, or accepted for one that then fails).
 *
 * No browser injection here on purpose: `browserMcpServer()` is this plugin's own
 * construction and cannot be unmountable, and calling it would emit a second
 * stderr line for every session that has no browser. An entry Paseo itself
 * supplies under the same name takes precedence anyway (see
 * {@link sessionMcpEntries}), so the name is validated as a plain entry — which is
 * exactly what `attachSession` will do with it.
 *
 * @param servers - the MCP servers Paseo attached to this session, if any.
 * @throws when a server cannot be represented in DSH (same message as the mount).
 */
export function validateMcpServers(
  servers: Readonly<Record<string, DshMcpServer>> | undefined,
): void {
  if (servers === undefined) return;
  mcpEntries(servers, new Set());
}

/**
 * Why this session has no browser MCP server **although one should be there**.
 *
 * The distinction this function exists to draw:
 *
 * - **The browser plugin is not installed.** `mcp-bridge.mjs` is absent, so there
 *   is no browser capability to be missing. This returns `undefined`: a timeline
 *   warning on every open of every session would be noise, and worse than noise —
 *   it would tell a user who never installed Server Browser that something is
 *   broken. The stderr line stays (it is what a developer diagnosing a profile
 *   needs), but the timeline stays quiet.
 * - **The plugin is installed and this session still cannot use it.** The bridge
 *   file is there, and the failure is per-session: the cwd maps to no single live
 *   Paseo workspace, or the registry cannot be read. That is a real, actionable
 *   difference — the user has the feature, expects it, and this session silently
 *   lacks it. The provider turns this into an open warning.
 *
 * Recomputing rather than widening `browserMcpServer`'s return type is deliberate:
 * the fail-open contract is "undefined, never throws", and a richer return value
 * would invite callers to branch on the reason and eventually to throw. The
 * resolution is one `existsSync` plus one registry read, and the provider only
 * calls it when it is about to emit warnings anyway.
 *
 * @param cwd - the session's working directory, as passed to `dsh`.
 * @returns the reason when the bridge exists but cannot be mounted here, else
 *   `undefined` — including when the browser plugin is simply not installed.
 */
export function browserMcpGap(cwd: string): string | undefined {
  return resolveBrowserMcpServer(cwd).gap;
}

/**
 * Locate the browser bridge once, keeping the reason when it cannot be used here.
 *
 * One implementation for both public views above, so "there is no bridge" and
 * "here is why there is no bridge" can never disagree — which they would if the
 * reason were re-derived by a second copy of these checks.
 *
 * `gap` is set **only** when the bridge exists and this session cannot mount it;
 * an absent bridge is reported to stderr and yields no gap, because "you never
 * installed the browser plugin" is not a per-session failure. See
 * {@link browserMcpGap}.
 *
 * @param cwd - the session's working directory.
 * @returns the entry, or the reason a present bridge could not be used.
 */
/**
 * Whether Paseo's plugin config explicitly rules out the Server Browser plugin.
 *
 * Uninstalling or disabling `server-browser` in Paseo leaves its external
 * runtime tree (`~/.local/share/paseo-server-browser/visual/mcp-bridge.mjs`) on
 * disk. Checking only `existsSync(bridge)` then keeps injecting a dead
 * `server_browser` entry into every session — turning single-server gateways
 * into two-server gateways and causing omitted-`server` calls to fail.
 *
 * Only returns a skip reason when `$PASEO_HOME/config.json` exists and clearly
 * shows plugins are disabled or no enabled Server Browser entry is configured.
 * Missing `config.json` (e.g. minimal fixtures that only stage `workspaces.json`)
 * falls through to the bridge-file check unchanged.
 */
function browserPluginInactiveReason(home: string): string | undefined {
  const configPath = join(home, "config.json");
  if (!existsSync(configPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logBrowserGap(`cannot read ${configPath}: ${message}`);
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as { pluginsEnabled?: unknown; plugins?: unknown };
  if (record.pluginsEnabled === false) {
    return `Paseo plugins are disabled in ${configPath}`;
  }
  if (typeof record.plugins !== "object" || record.plugins === null || Array.isArray(record.plugins)) {
    return undefined;
  }
  const plugins = record.plugins as Record<string, unknown>;
  const isServerBrowserEntry = (id: string, entry: unknown): boolean => {
    const lowerId = id.toLowerCase();
    if (lowerId === "server-browser" || lowerId === "paseo-server-browser" || lowerId === "server_browser") {
      return true;
    }
    if (typeof entry !== "object" || entry === null) return false;
    const item = entry as { path?: unknown; source?: unknown };
    const pathHit = typeof item.path === "string"
      && /(?:^|[\\/])(?:paseo-)?server[-_]browser(?:$|[\\/])/i.test(item.path);
    const sourceHit = typeof item.source === "string"
      && /(?:^|[/:\\])(?:paseo-)?server[-_]browser(?:$|[/:\\])/i.test(item.source);
    return pathHit || sourceHit;
  };
  let foundDisabled = false;
  for (const [id, entry] of Object.entries(plugins)) {
    if (!isServerBrowserEntry(id, entry)) continue;
    if (typeof entry === "object" && entry !== null && (entry as { enabled?: unknown }).enabled === false) {
      foundDisabled = true;
      continue;
    }
    return undefined;
  }
  return foundDisabled
    ? `server-browser plugin is disabled in ${configPath}`
    : `server-browser plugin is not installed in ${configPath}`;
}

function resolveBrowserMcpServer(cwd: string): { server?: DshMcpServer; gap?: string } {
  const env = process.env;
  const dataRoot = browserDataRoot(env);
  const bridge = join(dataRoot, "mcp-bridge.mjs");
  // A profile without the browser plugin would otherwise mount a server whose
  // command fails at spawn time; DSH reports that as "did not activate", which
  // reads like a plugin bug rather than an absent feature. Logged and NOT turned
  // into a gap: see this function's doc comment.
  if (!existsSync(bridge)) {
    logBrowserGap(`bridge not found at ${bridge}`);
    return {};
  }
  const home = paseoHome(env);
  const inactiveReason = browserPluginInactiveReason(home);
  if (inactiveReason !== undefined) {
    logBrowserGap(inactiveReason);
    return {};
  }
  try {
    const workspaceId = browserWorkspaceId(cwd, home, env);
    if (workspaceId === undefined) {
      const reason = `cwd ${cwd} maps to no single live Paseo workspace`;
      logBrowserGap(reason);
      return {
        gap: `工作目录 ${cwd} 没有唯一对应的活动 Paseo 工作区`
          + `（${join(home, "projects", "workspaces.json")}）`,
      };
    }
    return {
      server: {
        type: "stdio",
        command: process.execPath,
        args: [bridge, join(dataRoot, workspaceId, "session.json")],
      },
    };
  } catch (error) {
    // Deliberately swallowed: see the fail-open note above. Logged so an
    // unreadable registry or a malformed file is diagnosable instead of looking
    // like a feature this build simply does not have. This one IS a gap: the
    // bridge is installed, so the capability was expected here.
    const message = error instanceof Error ? error.message : String(error);
    logBrowserGap(message);
    return { gap: `读取 Paseo 工作区注册表失败：${message}` };
  }
}

/**
 * Reasons already reported to stderr: one line per distinct reason and process.
 *
 * The shared `dsh` child serves many sessions, and every open re-runs the
 * browser resolution. The absent-bridge reason is the same for every session of
 * a profile (`bridge not found at <dataRoot>/mcp-bridge.mjs`), so without this
 * set the developer stderr stream — the only place that diagnosis appears —
 * would repeat one identical line per session open. Distinct reasons (another
 * data root, another workspace, a registry error) still each get their line.
 */
const loggedBrowserGaps = new Set<string>();

/**
 * One stderr line explaining why a session got no browser MCP server.
 *
 * The written line is exactly
 * `[deepseek-harness-native] no browser MCP server: <reason>`; a reason already
 * written once by this plugin process stays silent, so the interesting distinct
 * causes survive instead of being buried by per-session duplicates.
 *
 * Exported so the process regression can pin the format and the de-duplication
 * against the source of truth; production callers go through
 * `resolveBrowserMcpServer`.
 */
export function logBrowserGap(reason: string): void {
  // The provider tags every line it writes with its own id; repeating the literal
  // here keeps this module free of a cycle through `provider.ts`.
  if (loggedBrowserGaps.has(reason)) return;
  loggedBrowserGaps.add(reason);
  process.stderr.write(`[deepseek-harness-native] no browser MCP server: ${reason}\n`);
}

/** One plugin mount the bridge is asked to perform in a session's agent scope. */
export interface DshMcpEntry {
  /**
   * Module specifier the bridge resolves with `import()`: a bare package name
   * for a profile-installed plugin, or a path relative to the bridge bundle.
   */
  name: string;
  config: Record<string, unknown>;
}

/**
 * The transport string one entry names, verbatim, for the refusal message.
 *
 * Reading the raw value rather than a narrowed union is the point: the whole
 * class of defect here is a `type` that is not one of the three known strings, and
 * a helper that returned a union would have to collapse that case into a default.
 * `DshMcpServer` declares the type as required, so the cast is only to keep a
 * malformed frame from being a type error at the call site — the runtime value is
 * whatever Paseo (or a contributing plugin) actually sent.
 */
function rawTransportType(server: DshMcpServer): unknown {
  return (server as { type?: unknown }).type;
}

/**
 * Translate Paseo's MCP servers into the entries the bridge mounts.
 *
 * Streamable-HTTP servers and the self-injected browser bridge ride the gateway
 * (one row, three tools). Every other stdio server keeps the stock client: it was
 * configured by the user, and dropping it — or quietly demoting it to discovery
 * calls — would remove capability they asked for. Legacy SSE stays refused.
 *
 * These are DSH patch entries in shape (`{ name, config }`), which is what the
 * bridge's `paseo/mcp/set` consumes. Keeping that shape means the bridge only
 * has to call `ctx.plugin(await import(entry.name), entry.config)` and never
 * learns which plugin is the gateway — the whitelist and the native/refused
 * decision stay here, in the layer that owns the translation.
 *
 * @param servers - the session's MCP servers, browser bridge already merged in.
 * @param selfInjected - names this plugin produced itself (see
 *   {@link sessionMcpEntries}); only those may be proxied as whitelisted stdio.
 * @throws when a server cannot be represented in DSH, or names an unknown
 *   transport. Every message names the server and none of them quotes `env`,
 *   `args` or `headers`, because those carry credentials.
 */
function mcpEntries(
  servers: Readonly<Record<string, DshMcpServer>>,
  selfInjected: ReadonlySet<string>,
): DshMcpEntry[] {
  const entries: DshMcpEntry[] = [];
  // Null-prototype on purpose: a server literally named `__proto__` must either be
  // a normal key here or be refused loudly — it must never silently vanish from
  // `Object.keys` because it hit a setter on `Object.prototype`. It is refused
  // below (RESERVED_MCP_SERVER_NAMES) AND this map cannot be poisoned; both halves
  // are kept because either one alone leaves a way for a server to disappear.
  const proxied: Record<string, GatewayServerConfig> = Object.create(null) as Record<
    string,
    GatewayServerConfig
  >;
  for (const [name, server] of Object.entries(servers)) {
    if (RESERVED_MCP_SERVER_NAMES.has(name)) {
      throw new Error(
        `MCP server name "${name}" cannot be used: it is reserved by JavaScript's object model `
          + 'and would not survive the gateway\'s configuration map',
      );
    }
    if (server.type === "stdio") {
      // Only this branch needs the identifier-shaped name: it becomes a DSH tool
      // namespace (`mcp__<serverName>__<tool>`). See {@link MCP_SERVER_NAME}.
      if (!MCP_SERVER_NAME.test(name)) {
        throw new Error(
          `MCP server "${name}" cannot be mounted in DSH: a serverName must match ${MCP_SERVER_NAME.source}`,
        );
      }
      // Whitelisted **and** self-injected. The name alone was not enough: a user
      // who configures their own stdio server called `server_browser` was proxied
      // too, silently demoting their full tool surface to three-step discovery.
      // The whitelist is about *this plugin's* wide, rarely-called bridge, not
      // about a string.
      if (GATEWAY_STDIO_SERVERS.has(name) && selfInjected.has(name)) {
        // `env` and `args` pass through untouched — the browser bridge needs both
        // the session-file path and the daemon's environment to find its Chromium.
        proxied[name] = {
          command: server.command,
          ...(server.args === undefined ? {} : { args: server.args }),
          ...(server.env === undefined ? {} : { env: server.env }),
        };
        continue;
      }
      // `failOnStartupError` is what keeps a broken connection loud: the mount
      // still succeeds and the entry is reported as "did not activate" on stderr,
      // which this process forwards to the log, instead of the model silently
      // getting no tools.
      entries.push({
        name: MCP_CLIENT_PLUGIN,
        config: {
          serverName: name,
          transport: "stdio",
          command: server.command,
          ...(server.args === undefined ? {} : { args: server.args }),
          ...(server.env === undefined ? {} : { env: server.env }),
          failOnStartupError: true,
        },
      });
      continue;
    }
    if (server.type === "sse") {
      // The gateway speaks Streamable HTTP only. Retrying a legacy SSE endpoint as
      // Streamable HTTP fails with an error that names the wrong cause, so refuse
      // the server by name instead of guessing at a transport.
      throw new Error(
        `MCP server "${name}" uses the legacy "sse" transport, which DSH does not support`
          + ' (only "stdio" and Streamable HTTP)',
      );
    }
    if (server.type === "http") {
      proxied[name] = {
        url: server.url,
        ...(server.headers === undefined ? {} : { headers: server.headers }),
      };
      continue;
    }
    // Unknown or missing `type` — the last branch, and a refusal rather than a
    // guess. The previous behavior proxied it as Streamable HTTP, which opened the
    // session successfully and deferred the failure to the first tool call, where
    // the gateway's config error echoed the whole entry — including any
    // `Authorization` header — into text the model can read. Neither the value nor
    // the entry is quoted: the message names the server and the offending type,
    // nothing else.
    const named = rawTransportType(server);
    throw new Error(
      `MCP server "${name}" has an unsupported transport type `
        + `${typeof named === "string" ? `"${named}"` : "(none)"}; expected "stdio" or "http" `
        + '(legacy "sse" is not supported either)',
    );
  }
  if (Object.keys(proxied).length > 0) {
    entries.push({ name: MCP_GATEWAY_PLUGIN, config: { servers: proxied } });
  }
  return entries;
}

/**
 * Translate one session's MCP servers into bridge entries, merging the browser.
 *
 * The browser bridge is merged in here rather than by Paseo: the Server Browser
 * plugin hands providers no MCP server at all (its bridge is started by the
 * browser panel, not by the agent contract), so without this the agent can only
 * reach the shared browser through the `shared-browser` skill's shell path.
 * Paseo's own entry wins on a name collision — a deployment that starts
 * injecting `server_browser` itself knows better than this heuristic.
 *
 * The set of names this function injected is handed to {@link mcpEntries} as
 * `selfInjected`, and that is what the gateway whitelist is checked against: a
 * whitelist keyed on the name alone would also proxy a *user's* stdio server that
 * happens to be called `server_browser`, which is the capability regression the
 * whitelist exists to avoid. The provenance is only knowable here, so it is
 * recorded here.
 *
 * @param servers - the MCP servers Paseo attached to this session, if any.
 * @param cwd - the session's working directory; identifies the browser workspace.
 * @returns the entries to mount, empty when this session has none.
 * @throws when a server cannot be represented in DSH (see {@link mcpEntries}).
 */
function sessionMcpEntries(
  servers: Readonly<Record<string, DshMcpServer>> | undefined,
  cwd: string,
): DshMcpEntry[] {
  const merged: Record<string, DshMcpServer> = { ...(servers ?? {}) };
  const selfInjected = new Set<string>();
  if (!Object.hasOwn(merged, BROWSER_MCP_SERVER)) {
    const browser = browserMcpServer(cwd);
    if (browser !== undefined) {
      merged[BROWSER_MCP_SERVER] = browser;
      selfInjected.add(BROWSER_MCP_SERVER);
    }
  }
  if (Object.keys(merged).length === 0) return [];
  return mcpEntries(merged, selfInjected);
}

export class DshProcess {
  readonly #options: DshProcessOptions;
  /**
   * The handlers that belong to the child itself rather than to any one session:
   * stderr lines, JSON-RPC protocol failures and **the child's own exit**. They
   * stay process-wide so a session cannot silence diagnostics for the sessions
   * sharing its process.
   *
   * `onExit` belongs here rather than only to the session that happens to share
   * the child's construction id. It used to reach the owner *only* through that
   * session's handler set (the constructor installs one for `options.sessionId`,
   * and `#exitAll` calls it like any other), which made a process-level callback
   * depend on that entry still being in the map: detaching the construction id
   * would have silently stopped reporting the exit the provider's pool
   * bookkeeping listens for. Both paths now converge on {@link #reportExit},
   * which fires the callback **exactly once** per child. A parked process is the
   * case that needs this: `setHandlers` re-points both the process-level sink and
   * the construction session, and the pool's "forget the exited child" must run
   * once, not twice.
   *
   * Mutable on purpose: {@link setHandlers} re-points a parked process.
   */
  #processHandlers: {
    onLog(line: string): void;
    onProtocolError(message: string): void;
    onExit(code: number | null, signal: string | null): void;
    /**
     * Process-level DSH settings change (one child serves every session).
     *
     * Deliberately here rather than on {@link DshSessionHandlers}: a session
     * must not be able to consume a change that belongs to the whole profile.
     */
    onSettingsChanged(ns: string): void;
  };
  /**
   * One handler set per attached session, keyed by DSH's own session id.
   *
   * A map rather than a single object because one child serves many Paseo
   * sessions: each session's events, questions and exit must reach its own
   * provider session and no other.
   */
  readonly #sessionHandlers = new Map<string, DshSessionHandlers>();
  /** Per-session cwd/route/MCP overrides; absent fields fall back to the process. */
  readonly #sessionOptions = new Map<string, DshSessionOptions>();
  readonly #approvalRequests = new Map<string, { sessionId: string; controller: AbortController }>();
  readonly #questionRequests = new Map<string, { sessionId: string; owner: string; controller: AbortController }>();
  /** Sessions that have completed their own `initialize` in this child. */
  readonly #initializedSessions = new Set<string>();

  /** Sessions whose MCP entries have been handed to the bridge. */
  readonly #mcpSent = new Set<string>();
  /** The entries each session mounts, translated once (translation may throw). */
  readonly #sessionMcp = new Map<string, DshMcpEntry[]>();
  /** Memoized per-session preparation, so concurrent callers share one attempt. */
  readonly #readyTasks = new Map<string, Promise<void>>();
  /**
   * sessionId -> the `session/close` it last sent, while that request is pending.
   *
   * Kept because the request outlives the caller's patience: {@link closeSession}
   * gives up after {@link SESSION_CLOSE_TIMEOUT_MS}, and the bridge's dispose —
   * the thing that actually closes the session log's write handle — keeps running.
   * The reopen that follows must wait for it, which is what {@link #awaitClose}
   * does. Deliberately NOT cleared by {@link detachSession}: the close is sent
   * from there, so clearing it on detach would erase the very record the next
   * attach needs.
   */
  readonly #closeTasks = new Map<string, SessionClose>();
  readonly #waitingAttachments = new Map<string, AbortController>();
  readonly #deferredCloses = new Set<string>();
  readonly #lateCloses = new Map<number, Pending>();
  /**
   * Child session id -> its direct parent, learned from `session.child-opened`.
   *
   * The bridge reports a subagent's frames under the *child's* own session id,
   * so routing them to the session that owns the conversation needs this edge.
   * A parent may itself be a child (a grandchild), which is why resolution walks
   * the chain instead of reading one hop.
   */
  readonly #childParent = new Map<string, string>();
  /**
   * Frames whose producing session has no resolvable owner *yet*.
   *
   * The bridge does not guarantee that an ancestor's `session.child-opened`
   * arrives before a descendant's own frames: `observeChildSession`
   * (`dsh-bridge/lib/server.js:363`) only registers a child once its durable
   * header is materialized, and an unregistered child's frames take the
   * pass-through branch (`server.js:320`) instead of being held. A grandchild can
   * therefore reach this process before its parent has been announced, and
   * `#rootOf` walks `child -> parent` to a dead end.
   *
   * Dropping those frames loses the child's earliest output and its terminal
   * `turn/end` (the turn then never closes). They are held instead, per producing
   * session, and replayed as soon as an edge makes them routable. Bounded in both
   * size and age: a frame whose lineage never arrives is reported and dropped
   * rather than buffered for the life of the process.
   *
   * `since` is DIAGNOSTIC ONLY and is deliberately never read: the deadline is
   * `#orphanTimers`, one timer per bucket, because a timestamp would have to be
   * polled to have any effect and a poll loop is a timer that fires for every
   * bucket anyway. It is kept on the record so a future log line can say how long
   * a bucket lived without adding a field to the hot path.
   */
  readonly #orphanFrames = new Map<string, { frames: OrphanFrame[]; since: number }>();
  /** Timers that report and drop one orphan bucket that never became routable. */
  readonly #orphanTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #child: ChildProcessWithoutNullStreams | undefined;
  /**
   * The stdout frame splitter for this child.
   *
   * Replaced on every spawn rather than reused: a `FrameReader` holds the
   * partial line of the stream it was created for, and carrying that across a
   * respawn would prepend a dead child's half-frame to the new child's first one.
   *
   * Assigned in the constructor rather than by a field initializer: the reader's
   * overflow callback reports through {@link #processHandlers}, which is itself
   * only assigned there. Field initializers run before the constructor body, so
   * the sink would not exist yet — a latent ordering hazard that costs nothing to
   * avoid.
   */
  #frames: FrameReader;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  /** Bound on in-flight requests; see {@link DEFAULT_MAX_PENDING_REQUESTS}. */
  readonly #maxPendingRequests: number;
  /** Bound on queued outbound characters; see {@link DEFAULT_MAX_OUTBOUND_QUEUE_BYTES}. */
  readonly #maxOutboundQueueBytes: number;
  /**
   * Frames accepted for writing but not yet handed to the stream, in call order.
   *
   * One FIFO for the whole process rather than one per session: the pipe is
   * shared, so call order already is the wire order every session had with the
   * old synchronous writes. Keeping it global also means a large frame from one
   * session cannot jump ahead of — or be reordered around — another's.
   */
  readonly #writeQueue = new Map<number | symbol, string>();
  /** Characters retained in {@link #writeQueue}, maintained incrementally. */
  #writeQueueBytes = 0;
  /**
   * Whether the outbound pump is waiting for the stream's `drain` event.
   *
   * A `write()` that returned `false` took the frame but the pipe is full; the
   * next write must wait for the child to consume enough. Without this flag the
   * pump would keep handing the stream frames that Node then buffers without
   * bound.
   */
  #awaitingDrain = false;
  /**
   * Whether the dead-pipe failure has already been reported.
   *
   * Latched so the stream's `'close'` listener and the pump cannot report the
   * same broken pipe twice; the requests themselves are failed either way.
   */
  #pipeReported = false;
  #closed = false;
  /**
   * Whether the mismatched-`assistant.stream` bridge has been reported.
   *
   * Latched because the bridge sends one frame per streamed chunk: an unlatched
   * warning would be thousands of identical stderr lines per answer, which is
   * how a warning that matters gets ignored (same reasoning as the bridge's own
   * `REPORTED_MISSING_SERVICES`).
   */
  #warnedAssistantStream = false;
  /**
   * Whether the "this bridge has no paseo/jobs" line has been logged.
   *
   * Latched for the same reason as {@link #warnedAssistantStream}: the pill polls
   * every four seconds, so an unlatched line would be a steady stderr stream that
   * buries everything else.
   */
  #warnedJobsUnsupported = false;
  /**
   * Whether the "the bridge never answered paseo/jobs" line has been logged.
   *
   * Latched for the same reason as {@link #warnedJobsUnsupported}: the pill polls
   * every four seconds, so an unlatched line would bury the log it exists to
   * provide.
   */
  #warnedJobsUnresponsive = false;
  /**
   * Consecutive `paseo/jobs` timeouts since the last answer from the bridge.
   *
   * Process-wide like the bridge itself: all sessions share one child, so a
   * child that cannot answer jobs for one is the same child for all. Reset by
   * any successful `paseo/jobs` exchange (a registry-missing answer included —
   * the bridge answered, which is what this counter measures).
   */
  #consecutiveJobsTimeouts = 0;
  /**
   * The last jobs answer this process read successfully, by session.
   *
   * The timeout tolerance in {@link jobs} answers a **tolerated** timeout without
   * claiming anything new. It used to fabricate `jobs: []`, which the client
   * draws as "nothing is running": a running job's pill would disappear for the
   * duration of the tolerated window (up to ~148 s) and the next readable answer
   * would bring it back — one code-level path by which the pill can disappear
   * and come back (no such window is in the logs we have; the fabricated list is
   * wrong on its own terms, which is why it is fixed). Carrying the last answer
   * we actually read keeps the count where it was; the client's
   * answer-signature dedup then publishes nothing, so the pill does not even
   * repaint.
   *
   * **Tradeoff, recorded:** a tolerated timeout now also carries a job that
   * settled during the window, so a finished job can stay counted for at most
   * ~148 s (8 × 15 s reads + 7 × 4 s polls). The alternative was claiming "no
   * jobs" for a session whose registry we could not read at all.
   *
   * Keyed per session because jobs are per session; cleared by `detachSession`.
   * Only `available: true` answers are remembered — an unreadable registry is not
   * a job list.
   */
  #lastJobs = new Map<string, readonly DshJob[]>();
  /**
   * Whether the "this bridge has no paseo/goal" line has been logged.
   *
   * Latched for the same reason as {@link #warnedJobsUnsupported}: the goal pill
   * polls on the same timer, so an unlatched line would bury the log.
   */
  #warnedGoalUnsupported = false;
  /**
   * Whether the "this bridge has no paseo/settings/list" line has been logged.
   *
   * Latched like the goal line: a bridge older than this feature answers the
   * unknown method, and every session open would otherwise repeat it.
   */
  #warnedSettingsUnsupported = false;
  /**
   * Whether the "DSH settings are unavailable" line has been logged.
   *
   * Latched: a profile that composes no settings service answers
   * `available:false` on every session open, and an unlatched line would bury
   * the log it exists to provide.
   */
  #warnedSettingsUnavailable = false;
  /** Whether the process-level exit callback has already fired for this child. */
  #exitReported = false;
  #initializeTask: Promise<void> | undefined;
  /** In-flight {@link DshProcess.pinRoute}; idempotent per child. */
  #routeTask: Promise<void> | undefined;
  /** Resolved once the child is gone; created lazily by {@link waitForExit}. */
  #exited: Promise<void> | undefined;
  #resolveExited: (() => void) | undefined;

  constructor(options: DshProcessOptions) {
    this.#options = options;
    this.#maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    this.#maxOutboundQueueBytes = options.maxOutboundQueueBytes ?? DEFAULT_MAX_OUTBOUND_QUEUE_BYTES;
    this.#processHandlers = {
      onLog: (line) => options.onLog(line),
      onProtocolError: (message) => options.onProtocolError(message),
      onExit: (code, signal) => options.onExit(code, signal),
      onSettingsChanged: (ns) => options.onSettingsChanged?.(ns),
    };
    // The session this process was built for is attached immediately, so a
    // single-session construction behaves exactly as it did before the split.
    this.#sessionOptions.set(options.sessionId, {
      cwd: options.cwd,
      route: options.route,
      ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
    });
    this.#sessionHandlers.set(options.sessionId, {
      onEvent: (payload) => options.onEvent(payload),
      onStatus: (status, sessionId) => options.onStatus(status, sessionId),
      onOutputError: options.onOutputError,
      onQuestion: (request, sessionId, signal) => options.onQuestion(request, sessionId, signal),
      onPermission: options.onPermission,
      ...(options.onChildOpened === undefined
        ? {}
        : { onChildOpened: (payload: DshChildOpened) => options.onChildOpened?.(payload) }),
      onExit: (code, signal) => options.onExit(code, signal),
    });
    // After the sinks, because the reader's overflow report goes through them.
    this.#frames = this.#createFrames();
  }

  /** Whether the child is still alive and usable. */
  get running(): boolean {
    return this.#closed === false && this.#child !== undefined;
  }

  /**
   * The child's pid, or `undefined` before the first spawn / after a failed one.
   *
   * Read by the provider to record the shared child on disk and to name it in a
   * loud failure; the process itself never treats the pid as an identity (that is
   * what the start identity in `shared-dsh-record.ts` is for).
   */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /**
   * Point this process at a different set of handlers.
   *
   * Kept for the warm pool: an idle process is parked and a fresh provider
   * session adopts it, so the same child must start reporting to a new session
   * without being killed and respawned (that spawn is the 1.5–2.7 s half of the
   * refresh latency). It re-points the session this process was built for, and
   * the process-level log/protocol sinks, which is the whole of its old meaning
   * when a process serves one session.
   *
   * A pooled process must use {@link attachSession} / {@link detachSession}
   * instead: re-pointing here would move the wrong conversation's events.
   *
   * @param handlers - the new handler set.
   */
  setHandlers(handlers: DshProcessHandlers): void {
    this.#processHandlers = {
      onLog: (line) => handlers.onLog(line),
      onProtocolError: (message) => handlers.onProtocolError(message),
      onExit: (code, signal) => handlers.onExit(code, signal),
      onSettingsChanged: (ns) => handlers.onSettingsChanged?.(ns),
    };
    this.#sessionHandlers.set(this.#options.sessionId, {
      onEvent: (payload) => handlers.onEvent(payload),
      onStatus: (status, sessionId) => handlers.onStatus(status, sessionId),
      onOutputError: handlers.onOutputError,
      onQuestion: (request, sessionId, signal) => handlers.onQuestion(request, sessionId, signal),
      onPermission: handlers.onPermission,
      ...(handlers.onChildOpened === undefined
        ? {}
        : { onChildOpened: (payload: DshChildOpened) => handlers.onChildOpened?.(payload) }),
      onExit: (code, signal) => handlers.onExit(code, signal),
    });
  }

  /**
   * Attach one more session to this process.
   *
   * The session gets its own handlers and, optionally, its own working
   * directory, route and MCP servers; anything omitted falls back to what this
   * process was constructed with. The session is initialized under its own id
   * before this resolves, so the caller can prompt immediately afterwards.
   *
   * @param sessionId - DSH's own session id; the key every request and frame uses.
   * @param handlers - where this session's events, questions and exit go.
   * @param options - this session's cwd/route/MCP servers/title, if they differ.
   * @throws when one of the session's MCP servers cannot be mounted in DSH.
   */
  async attachSession(
    sessionId: string,
    handlers: DshSessionHandlers,
    options: DshSessionOptions = {},
  ): Promise<void> {
    if (sessionId === "") throw new Error("attachSession requires a session id");
    // A second attach for the same id is a bug in the caller, and it used to be
    // silent: `set` replaced the first owner's handlers without a word, and then
    // that first owner's `closeSession` deleted the SECOND owner's handlers — the
    // conversation that was still running lost its frames, and the one that had
    // just opened went on holding a bridge session nobody would ever close.
    // Frames are delivered by id, so there is no way to serve two owners at once;
    // the second attach must fail loudly instead of quietly stealing the slot.
    // Re-attaching after `detachSession` is the supported path and has no entry
    // here, which is what keeps Paseo's refresh (close, then reopen with the same
    // persistence) working.
    const existing = this.#sessionHandlers.get(sessionId);
    if (existing !== undefined || this.#waitingAttachments.has(sessionId)) {
      throw new Error(
        `session ${sessionId} is already attached to this process; `
          + "detach it before attaching it again",
      );
    }
    if (this.#closeTasks.has(sessionId)) {
      const waiting = new AbortController();
      this.#waitingAttachments.set(sessionId, waiting);
      try {
        await this.#awaitClose(sessionId, waiting.signal);
        if (waiting.signal.aborted) throw new Error(`session ${sessionId} was closed during attach`);
      } finally {
        if (this.#waitingAttachments.get(sessionId) === waiting) this.#waitingAttachments.delete(sessionId);
      }
    }
    this.#sessionHandlers.set(sessionId, handlers);
    const merged: DshSessionOptions = { ...(this.#sessionOptions.get(sessionId) ?? {}) };
    if (options.cwd !== undefined) merged.cwd = options.cwd;
    if (options.route !== undefined) merged.route = options.route;
    if (options.mcpServers !== undefined) merged.mcpServers = options.mcpServers;
    // The current open's identity is authoritative, like `systemPrompt`: an open
    // without one must clear a previous row rather than keep a stale agent id.
    merged.identity = options.identity;
    // An omitted title is "no update", not "clear": Paseo re-sends its stored
    // agent name on every reopen, and a build that sends none must not erase the
    // name a previous attach supplied.
    if (options.title !== undefined) merged.title = options.title;
    merged.systemPrompt = options.systemPrompt;
    this.#sessionOptions.set(sessionId, merged);
    // Translate this session's MCP servers now, so a server DSH cannot mount
    // fails at attach — where the caller reports it — instead of at the first
    // prompt of a conversation the user already opened.
    this.#mcpEntriesFor(sessionId);
    // Attaching implies the session is usable, so the child must exist first.
    // `start()` is idempotent, so an already-running process pays nothing here.
    await this.start();
    this.#assertStillAttached(sessionId, merged, "attach");
    await this.#ensureSessionReady(sessionId);
    this.#assertStillAttached(sessionId, merged, "attach");
  }

  /**
   * Stop routing this session's frames to its handlers and forget its state.
   *
   * The child keeps running for every other session it serves. Everything about
   * the session is dropped, including the "already initialized" flag: a later
   * {@link attachSession} for the same id re-initializes it, which is the only
   * way to be sure the bridge still holds that session's route.
   *
   * Held orphan frames are part of "everything". They are keyed by the session
   * that *produced* them, which for a detached conversation means its own id or
   * one of its descendants' — and a bucket that outlives its owner is a lie with
   * a deadline: its timer fires a few seconds later and reports "no ancestor
   * announced it within the hold window", which is the wrong cause (the
   * conversation was closed) and the wrong owner (a session that no longer
   * exists). They are dropped here instead, with their timers, so the log says
   * nothing rather than something false.
   *
   * @param sessionId - the session to detach; unknown ids are ignored.
   */
  detachSession(sessionId: string): void {
    this.#waitingAttachments.get(sessionId)?.abort();
    this.#waitingAttachments.delete(sessionId);
    // The last known jobs answer belongs to this session's registry; a closed
    // session must not lend it to a tolerated timeout after a later open. Deleted
    // before the handler check below: a session can be polled for jobs without
    // this process ever holding a handler for it, and that poll still filled the
    // cache.
    this.#lastJobs.delete(sessionId);
    for (const pending of this.#questionRequests.values()) {
      if (pending.owner === sessionId || pending.sessionId === sessionId) pending.controller.abort();
    }
    for (const pending of this.#approvalRequests.values()) {
      if (pending.sessionId === sessionId) pending.controller.abort();
    }
    if (!this.#sessionHandlers.delete(sessionId)) return;
    this.#sessionOptions.delete(sessionId);
    this.#sessionMcp.delete(sessionId);
    this.#initializedSessions.delete(sessionId);
    this.#mcpSent.delete(sessionId);
    this.#readyTasks.delete(sessionId);
    // Order matters: the descendant set comes from `#childParent`, and forgetting
    // the edges first would leave every held grandchild bucket behind.
    const forgotten = this.#forgetChildrenOf(sessionId);
    this.#dropOrphansOf(forgotten);
  }

  /**
   * Detach a session and tell the bridge to drop its state too.
   *
   * The bridge keeps ten tables keyed by session id (`sessions`, `controls`,
   * `assistantStreams`, `pendingPresets`, `pendingPlanMode`, `pendingMcpServers`,
   * `children`, `childAnchors`, `revertInflight`, `snapshotOwners`); they only
   * shrink when it is told. It deliberately keeps `sessionCwd`, `sessionRoutes`
   * and `initializedSessions`: a closed session's agent can be resumed inside
   * this same process, and clearing its route while leaving it "initialized"
   * would make that resume silently compose another session's defaults. Those
   * three are the bridge's to keep, so nothing here tries to clear them.
   *
   * A failure is logged rather than thrown: this runs on the teardown path,
   * where the process may already be dying, and losing a cleanup frame must not
   * turn a normal close into an error the user sees. The log line is what makes
   * it diagnosable instead of silent.
   *
   * @param sessionId - the session to close; unknown ids are ignored.
   */
  async closeSession(sessionId: string): Promise<void> {
    if (!this.#sessionHandlers.has(sessionId) && !this.#waitingAttachments.has(sessionId)) return;
    this.detachSession(sessionId);
    if (!this.running || this.#closeTasks.has(sessionId)) return;
    const task: SessionClose = { waiters: new Set() };
    this.#closeTasks.set(sessionId, task);
    const receipt = this.#waitForClose(task, SESSION_CLOSE_TIMEOUT_MS);
    this.#deferredCloses.add(sessionId);
    this.#resumeCloses();
    await receipt;
    if (this.#closeTasks.get(sessionId) === task && !task.failure) {
      this.#processHandlers.onLog(`session/close still pending for ${sessionId}; deferring reuse until confirmed`);
    }
  }

  /**
   * The DSH work that releasing `sessionId`'s runtime would end; empty only
   * when nothing would be lost.
   *
   * Paseo asks this before its idle cleanup closes a session, so the answer is a
   * safety verdict, not a status read: a bridge that cannot answer throws (the
   * host turns every failed request into "keep the runtime"), and a malformed
   * answer is refused here rather than read as "nothing runs".
   *
   * @param sessionId - native DSH session id (root or native child).
   * @returns one entry per reported activity family.
   */
  async activity(sessionId = this.#options.sessionId): Promise<DshActivity[]> {
    const result = (await this.#request("paseo/activity", { sessionId }, ACTIVITY_TIMEOUT_MS)) as
      | { activity?: unknown }
      | null;
    if (!Array.isArray(result?.activity)) {
      throw new Error("DeepSeek Harness answered paseo/activity without an activity list");
    }
    return result.activity as DshActivity[];
  }

  #resumeCloses(): void {
    for (const sessionId of this.#deferredCloses) {
      if (!this.running || this.#awaitingDrain || this.#child?.stdin.writableLength || this.#pending.size >= this.#maxPendingRequests) return;
      this.#deferredCloses.delete(sessionId);
      const task = this.#closeTasks.get(sessionId);
      if (task) void this.#sendClose(sessionId, task);
    }
  }

  async #sendClose(sessionId: string, task: SessionClose): Promise<void> {
    try {
      const result = (await this.#request("session/close", { sessionId }, SESSION_CLOSE_TIMEOUT_MS)) as
        | { closed?: unknown }
        | undefined;
      if (typeof result?.closed !== "boolean") throw new Error("malformed session/close receipt");
      if (this.#closeTasks.get(sessionId) !== task) return;
      this.#dropOrphansOf(this.#forgetChildrenOf(sessionId));
      this.#closeTasks.delete(sessionId);
    } catch (error) {
      if (this.#closeTasks.get(sessionId) !== task) return;
      task.failure = toError(error, "close failed");
      this.#processHandlers.onLog(`session/close failed for ${sessionId}: ${task.failure.message}`);
    }
    for (const release of task.waiters) release();
  }

  #waitForClose(task: SessionClose, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const release = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", release);
        task.waiters.delete(release);
        resolve();
      };
      const timer = setTimeout(release, timeoutMs);
      timer.unref?.();
      task.waiters.add(release);
      signal?.addEventListener("abort", release, { once: true });
    });
  }

  /**
   * Wait (bounded) for a close of this id that the caller already abandoned.
   *
   * The bridge's dispose — which is what closes the session log's write handle —
   * can outlive {@link SESSION_CLOSE_TIMEOUT_MS}, and the reopen that follows (a
   * Paseo refresh, a daemon restart, a user reopening the same conversation)
   * starts milliseconds later. Attaching into that window used to produce a
   * session that reported itself ready and then failed its FIRST prompt with
   * "already owned by an active write handle", because the previous agent still
   * held the lease.
   *
   * Two-sided on purpose: the bridge waits for its own teardown before creating
   * the agent (`server.js` `#awaitTeardown`), and this waits before sending the
   * session's `initialize`/`paseo/mcp/set`. Waiting only on one side still leaves
   * the other's frames queued behind an open write handle.
   *
   * @param sessionId - the session about to be attached.
   */
  async #awaitClose(sessionId: string, signal?: AbortSignal): Promise<void> {
    const pending = this.#closeTasks.get(sessionId);
    if (pending === undefined) return;
    if (!pending.failure) await this.#waitForClose(pending, CLOSE_PENDING_TIMEOUT_MS, signal);
    if (signal?.aborted) throw new Error(`session ${sessionId} was closed during attach`);
    if (!this.running || this.#closeTasks.has(sessionId)) {
      throw new Error(`previous close of ${sessionId} unconfirmed: ${pending.failure?.message ?? "no receipt"}`);
    }
  }

  /** Spawn the child and complete `initialize`. Idempotent. */
  start(): Promise<void> {
    this.#initializeTask ??= this.#start();
    return this.#initializeTask;
  }

  /**
   * Pin this process's default route after a deferred start.
   *
   * Only a child built with `deferRoute` does anything here: every other child
   * pinned a route in `start()`, and a probe (`initializeRoute: false`) must never
   * pin one — a bad route would hide the model list it exists to read. Idempotent
   * and memoized, so concurrent acquires of one prewarmed child send exactly one
   * process-level `initialize`. A failed pin is not memoized: the next acquire
   * retries instead of inheriting a rejection nobody kept.
   *
   * @param route - the route of the session that joined the prewarmed child.
   */
  pinRoute(route: DshRoute): Promise<void> {
    if (this.#options.initializeRoute === false || this.#options.deferRoute !== true) return Promise.resolve();
    this.#routeTask ??= this.#prepareProcess(route);
    const task = this.#routeTask;
    task.catch(() => {
      if (this.#routeTask === task) this.#routeTask = undefined;
    });
    return task;
  }

  async #start(): Promise<void> {
    // Translate the construction session's MCP servers before spawning: a server
    // DSH cannot mount must fail the start — and be reported by the provider —
    // rather than surface later at this session's first prompt.
    this.#mcpEntriesFor(this.#options.sessionId);
    // The environment the child will actually get. The daemon's per-agent identity
    // keys are stripped because this process is shared by every session of a
    // connection and its environment is fixed once at spawn: it could only ever
    // carry the first session's agent/workspace identity, and a wrong identity is
    // worse than none (see {@link AGENT_IDENTITY_ENV_KEYS}). Absent, the `paseo`
    // CLI in a shell has no caller: `heartbeat` refuses to run, `agent send`
    // sends without a sender (interrupt instead of steer), and `agent run`
    // creates a top-level agent/workspace instead of acting as the first session.
    const env = normalizeDshEnv(this.#options.env);
    for (const key of AGENT_IDENTITY_ENV_KEYS) delete env[key];
    // The bridge's own names have to go too: the `BASH_ENV` hook below maps them
    // back to `PASEO_*`, so keeping them would undo the removal on the next bash
    // start (see {@link DSH_AGENT_IDENTITY_ENV_KEYS}).
    for (const key of DSH_AGENT_IDENTITY_ENV_KEYS) delete env[key];
    // Every non-interactive `bash -c` in this child (model bash, background
    // jobs, sandbox) sources `BASH_ENV`; the hook maps the execution's
    // per-session `DSH_PASEO_*` facts back to the real `PASEO_*` names the
    // `paseo` CLI reads. It exports nothing for a session with no identity. A
    // user-supplied BASH_ENV is preserved by the script itself.
    env.BASH_ENV = ensureIdentityBashEnvScript(env);
    // The profile is resolved from that same environment, not the daemon's: a
    // session may override `DSH_PASEO_PROFILE`, and asking DSH for a profile the
    // session did not provision is a failure with no local explanation.
    // `profileName` is the single definition of that lookup.
    const args = ["--profile", env.DSH_PASEO_PROFILE];
    // Same rule as the catalog fingerprint: the daemon process's DSH_BINARY.
    const binary = env.DSH_BINARY ?? resolveDshBinary(env);
    // On Windows an npm-installed `dsh` is a `.cmd` shim that `spawn` cannot
    // execute; resolve it to its Node entrypoint instead of inserting a shell,
    // so stdio, argv and child termination keep their native behaviour. POSIX
    // and native executables return unchanged.
    const launch = resolveDshCommand(binary, env, this.#options.cwd);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launch.command, [...launch.args, ...args], {
        cwd: this.#options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
      });
    } catch (thrown) {
      // A synchronous EINVAL is what Windows can raise for an unresolved `.cmd`
      // launcher; give it the same explanation as the asynchronous error path.
      throw explainUnresolvedShim(toError(thrown, "failed to spawn dsh"), binary, launch, env, this.#options.cwd);
    }
    this.#child = child;
    // The pid exists synchronously, and it is reported from this same tick: the
    // provider records it on disk so the *next* plugin process can wait for this
    // child to exit before spawning beside it (`shared-dsh-record.ts`). Reporting
    // it after `start()` resolved would leave the child's whole boot window —
    // the part where it binds the profile's fixed listener port — unrecorded.
    if (child.pid !== undefined) {
      try {
        this.#options.onSpawned?.(child.pid, binary);
      } catch {
        // The record is a cross-process hint. Failing the spawn over it would
        // trade a real child for a diagnostic.
      }
    }

    // A fresh splitter per spawn: see {@link #frames}. Created before the first
    // `data` handler can run, which is guaranteed because nothing yields between
    // here and the listener registration below.
    this.#frames = this.#createFrames();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#consume(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim() !== "") this.#processHandlers.onLog(line);
      }
    });
    // Writing to a dead child's stdin fails **asynchronously**, and an 'error'
    // event with no listener is an uncaught exception: the default action is to
    // terminate the process. That is the whole reason this listener exists. The
    // sync try/catch in `#send` cannot see it — the write returns before the pipe
    // reports the broken end — and it is reachable in normal use: a frame larger
    // than the pipe buffer (a screenshot in a prompt, a big tool argument, a
    // `paseo/history` request; Linux's default buffer is 64 KB) sits in the pipe
    // waiting for the child to read it, so a child that dies at that moment
    // leaves unread bytes behind and the stream emits EPIPE.
    //
    // The consequence used to be out of proportion to the cause: this process is
    // shared, so its death ends **every** conversation it serves, not just the
    // one whose frame was in flight. Reported and failed here instead, the same
    // way the child's own 'error' event is — and deliberately not with a
    // `process.on("uncaughtException")`, which would take the plugin's problem
    // and hand it to the host daemon.
    //
    // No `#markExited()`: the child may still be running, and its 'exit' event is
    // what owns that bookkeeping. Failing the pending requests is the point — they
    // reject now instead of waiting out their timeouts.
    child.stdin.on("error", (error) => {
      const failure = toError(error, "failed to write to the bridge");
      // The stream's `'close'` follows; this is already the report for that pipe.
      this.#pipeReported = true;
      this.#processHandlers.onProtocolError(failure.message);
      this.#failAll(failure);
    });
    // A stream destroyed without an error emits only `'close'`; `write()` on it
    // returns `false` and never emits `drain`, so a pump waiting for one — and
    // every request queued behind it — would wait out its 120 s timeout instead
    // of failing. Skipped once the process has exited or been killed: those
    // paths already failed everything and own the bookkeeping, and reporting a
    // normal shutdown as a protocol failure would bury the real ones.
    child.stdin.on("close", () => {
      if (this.#closed || child.exitCode !== null || child.signalCode !== null) return;
      this.#failPipe("the bridge's input stream closed while the process was still running");
    });
    child.on("error", (error) => {
      // A spawn failure (EACCES/ENOENT) emits `'error'` and then **never**
      // `'exit'`, so this is the only event that can mark the process dead.
      // Without it `running` stayed `true` after a failed `start()` and every
      // later request queued behind a pipe that no longer exists.
      const failure = explainUnresolvedShim(error, binary, launch, env, this.#options.cwd);
      this.#closed = true;
      this.#failAll(failure);
      this.#processHandlers.onProtocolError(failure.message);
      this.#markExited();
    });
    child.on("exit", (code, signal) => {
      this.#closed = true;
      this.#failAll(new Error("DeepSeek Harness process ended"));
      this.#exitAll(code, signal);
      this.#markExited();
    });

    // An unresolved Windows npm shim fails on the 'error' event. Wait for it so
    // `start()` rejects with the explanation instead of racing the first request
    // into a pipe that never existed. Resolved launches emit 'spawn' and go on.
    if (isUnresolvedWindowsShim(binary, launch)) {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        child.once("spawn", () => resolveSpawn());
        child.once("error", (error) => rejectSpawn(
          explainUnresolvedShim(error, binary, launch, env, this.#options.cwd),
        ));
      });
    }

    if (this.#options.initializeRoute === false) return;
    if (this.#options.deferRoute === true) {
      // The route is pinned by the first session (see {@link pinRoute}): the
      // prewarm's spawn must not need the catalog on disk to boot the profile.
      return;
    }

    // The **process** is initialized here, never the construction id as a
    // session. See {@link #prepareProcess}: the shared process is built under a
    // sentinel that is not a conversation, and the session half of `initialize`
    // must not be sent for it.
    await this.#prepareProcess();
  }

  /**
   * Compose this child's LLM adapter and validate its route — the process-level
   * half of `initialize`, sent with **no session id**.
   *
   * The bridge's `initialize` does two separable things, and this method exists
   * because only the first one belongs to a process:
   *
   * - **Process-level** (before its table writes, `dsh-bridge/lib/server.js:732-757`):
   *   resolve the adapter for `provider`, `ctx.plugin()` it into `llmFibers`, and
   *   `resolveCallConfig()` the route. This is per child — an adapter fiber lives
   *   for the life of the process — and it is what makes every session's first
   *   prompt cheap instead of re-validating a route per conversation.
   * - **Session-level** (`server.js:762-772`): write `sessionCwd`,
   *   `sessionRoutes` and `initializedSessions` for the id on the frame, which is
   *   also what admits that id to `prompt` (`server.js:817`).
   *
   * Omitting the id selects the bridge's process-wide form (`server.js:762-768`),
   * which does the same adapter work and the same route validation while writing
   * only the process defaults `routeFor`/`sessionDirectoryFor` already use as a
   * last-resort fallback. Sending the sentinel instead would create four
   * session-keyed bridge entries for a session nothing ever closes
   * (`sessionCwd`, `sessionRoutes`, `initializedSessions`, and — through
   * `paseo/mcp/set` — `pendingMcpServers`), because `closeSession` is only ever
   * called for an id some provider session attached.
   *
   * A construction id that IS a real conversation is not harmed by this: every
   * session-scoped method goes through {@link #ensureSessionReady}, and
   * {@link attachSession} does so explicitly, so that id initializes itself with
   * its own id on first use.
   */
  async #prepareProcess(route: DshRoute = this.#options.route): Promise<void> {
    await this.#request("initialize", {
      cwd: this.#options.cwd,
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    });
  }

  /**
   * Pin one **session's** cwd and route in the bridge.
   *
   * The id always travels here: it is what makes the bridge store the values
   * against that session instead of as this process's defaults, and what admits
   * the session to `prompt` at all. Only sessions that a provider actually
   * attached reach this, so every id written this way has a `closeSession`
   * counterpart. Idempotent.
   */
  async #initializeSession(sessionId: string, attachment: DshSessionOptions | undefined): Promise<void> {
    if (this.#initializedSessions.has(sessionId)) return;
    const options = attachment ?? {};
    const cwd = options.cwd ?? this.#options.cwd;
    const route = options.route ?? this.#options.route;
    await this.#request("initialize", {
      cwd,
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      sessionId,
      systemPrompt: options.systemPrompt ?? "",
      // Paseo's agent name, so the bridge can make it the DSH session title
      // (see `DshSessionOptions.title`). Omitted rather than sent empty: the
      // bridge treats a missing title as "no update".
      ...(options.title === undefined ? {} : { title: options.title }),
      // The session's own Paseo identity (see `DshSessionOptions.identity`).
      // Unlike the title an omitted identity is meaningful: it clears the row.
      ...(options.identity === undefined ? {} : { identity: options.identity }),
    });
    this.#assertStillAttached(sessionId, attachment, "initialize");
    this.#initializedSessions.add(sessionId);
  }

  /**
   * Make one session ready to be used: initialized, with its MCP servers queued.
   *
   * Callers reach this through {@link #ensureSessionReady} rather than by
   * remembering the two frames themselves. The bridge rejects a prompt from a
   * session it has never initialized, so "every session initialized itself" is
   * an invariant this class maintains for its callers instead of trusting every
   * path to do it — a missed path would otherwise surface as a protocol error
   * that reads like a bridge bug.
   */
  #ensureSessionReady(sessionId: string): Promise<void> {
    // A process built with `initializeRoute: false` exists to read the catalog or
    // list stored sessions, never to run a turn. Pinning a route there would make
    // a bad route hide the model list the read is meant to produce, which is the
    // whole reason that flag exists.
    if (this.#options.initializeRoute === false) return Promise.resolve();
    const existing = this.#readyTasks.get(sessionId);
    if (existing !== undefined) return existing;
    const task = this.#prepareSession(sessionId);
    this.#readyTasks.set(sessionId, task);
    // A failed preparation must not be memoized: the next request retries
    // instead of inheriting a rejection nobody awaited.
    task.catch(() => {
      if (this.#readyTasks.get(sessionId) === task) this.#readyTasks.delete(sessionId);
    });
    return task;
  }

  async #prepareSession(sessionId: string): Promise<void> {
    // A close of this same id may still be inside the bridge's dispose, and that
    // dispose is what closes the session log's write handle. Sending this
    // session's `initialize`/`paseo/mcp/set` into that window is harmless for the
    // frames themselves, but the agent they prepare for is created by the prompt
    // right after them — and THAT is what fails with "already owned by an active
    // write handle". Waiting here is what closes the race; see {@link #awaitClose}.
    const attachment = this.#sessionOptions.get(sessionId);
    await this.#awaitClose(sessionId);
    this.#assertStillAttached(sessionId, attachment, "initialize");
    await this.#initializeSession(sessionId, attachment);
    this.#assertStillAttached(sessionId, attachment, "MCP setup");
    await this.#sendSessionMcp(sessionId, attachment);
    this.#assertStillAttached(sessionId, attachment, "MCP setup");
  }

  /**
   * Hand this session's MCP entries to the bridge, once.
   *
   * DSH mounts MCP servers per agent, so they cannot ride a boot-time `--patch`
   * overlay any more: the bridge queues them and mounts them in that session's
   * agent scope. The frame must arrive **after** the session's `initialize` and
   * **before** its first prompt — that window is the only one where the agent
   * does not exist yet, and entries that arrive later are deferred to the next
   * resume, which for a fresh session may never come.
   *
   * An empty list is still sent: it is the bridge's way of being told "this
   * session has none", so a re-attach that dropped servers cannot inherit the
   * previous ones.
   */
  async #sendSessionMcp(sessionId: string, attachment: DshSessionOptions | undefined): Promise<void> {
    if (this.#mcpSent.has(sessionId)) return;
    const entries = this.#mcpEntriesFor(sessionId);
    const result = (await this.#request("paseo/mcp/set", { sessionId, entries })) as
      | { accepted?: unknown; entries?: unknown; mounted?: unknown }
      | undefined;
    this.#assertStillAttached(sessionId, attachment, "MCP setup");
    this.#mcpSent.add(sessionId);
    // `mounted: false` is a legal reply, not an error: the bridge is saying the
    // session's agent already exists, so these entries will only take effect on
    // its next resume. On the documented order (initialize -> set -> prompt) that
    // cannot happen, so it is reported — a silently deferred MCP mount would show
    // up as "the model has no Paseo tools" with nothing in the log to explain it.
    if (result?.mounted === false) {
      this.#processHandlers.onLog(
        `paseo/mcp/set for ${sessionId} arrived after its agent was created; `
          + `${entries.length} entr(y/ies) will be mounted on the next resume`,
      );
    }
  }

  /** This session's translated MCP entries, computed once. */
  #mcpEntriesFor(sessionId: string): DshMcpEntry[] {
    const cached = this.#sessionMcp.get(sessionId);
    if (cached !== undefined) return cached;
    const options = this.#sessionOptions.get(sessionId) ?? {};
    const entries = sessionMcpEntries(options.mcpServers, options.cwd ?? this.#options.cwd);
    this.#sessionMcp.set(sessionId, entries);
    return entries;
  }

  /**
   * The attached session that owns a frame's session id.
   *
   * A frame's id is the session that *produced* it, which for a native subagent
   * is the child, not the conversation the user is looking at. Resolution walks
   * the child -> parent chain until it reaches an attached session; the `seen`
   * guard bounds a malformed or cyclic chain instead of looping forever.
   *
   * @returns the owning session's id, or `undefined` when nothing owns it.
   */
  #rootOf(sessionId: string): string | undefined {
    if (sessionId === "") return undefined;
    let current: string | undefined = sessionId;
    const seen = new Set<string>();
    while (current !== undefined && current !== "" && !seen.has(current)) {
      if (this.#sessionHandlers.has(current)) return current;
      seen.add(current);
      current = this.#childParent.get(current);
    }
    return undefined;
  }

  /**
   * Drop every child->parent edge that pointed into a detached session.
   *
   * @returns every id whose edge was removed, **including** the root: the caller
   *   needs the descendant set to drop the orphan buckets those ids produced.
   */
  #forgetChildrenOf(root: string): ReadonlySet<string> {
    const removed = new Set<string>([root]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [child, parent] of this.#childParent) {
        if (removed.has(parent) && !removed.has(child)) {
          removed.add(child);
          grew = true;
        }
      }
    }
    for (const id of removed) {
      if (id !== root) this.#childParent.delete(id);
    }
    return removed;
  }

  /**
   * Drop the held orphan frames a detached session (and its descendants) produced.
   *
   * See {@link detachSession}: an orphan bucket is a promise to replay a frame
   * once its lineage resolves, and a closed conversation will never resolve it.
   * The timer is cleared with the bucket because it exists only to report the
   * bucket's expiry — leaving it armed would log a misleading cause 5 s later.
   *
   * @param producers - the detached session id plus every known descendant.
   */
  #dropOrphansOf(producers: ReadonlySet<string>): void {
    for (const producer of producers) {
      const timer = this.#orphanTimers.get(producer);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#orphanTimers.delete(producer);
      }
      this.#orphanFrames.delete(producer);
    }
  }

  /**
   * Tell every attached session the child is gone, and fire the process-level
   * exit callback **once**.
   *
   * Two audiences, and they are not the same thing: a session learns its
   * conversation died (`session.runtime_failed`), and the process owner learns
   * the child itself died (the provider's `#onPoolExit`, which drops the pooled
   * reference and its claims). The process-level callback used to be reachable
   * only as a side effect of the construction session still being attached — see
   * {@link #processHandlers} — so it is called explicitly here, and
   * {@link #reportExit} makes the "once" hold even when that session's own
   * `onExit` is the very same function.
   */
  #exitAll(code: number | null, signal: string | null): void {
    for (const pending of this.#questionRequests.values()) pending.controller.abort();
    this.#questionRequests.clear();
    for (const pending of this.#approvalRequests.values()) pending.controller.abort();
    // The child dying ends every conversation it served, so all of them hear it
    // — not just whichever handler happened to be assigned last.
    for (const [sessionId, handlers] of [...this.#sessionHandlers]) {
      // The construction session's `onExit` **is** `options.onExit` (the
      // constructor and `setHandlers` both wire it that way). Skipping it here
      // and firing the process-level sink below calls it exactly once; calling
      // both would deliver the same callback twice, which the parked pool reads
      // as two forgets and the provider logs as two exits.
      if (sessionId === this.#options.sessionId) continue;
      try {
        handlers.onExit(code, signal);
      } catch (error) {
        this.#processHandlers.onLog(
          `session ${sessionId} exit handler failed: ${toError(error, "exit handler failed").message}`,
        );
      }
    }
    this.#reportExit(code, signal);
  }

  /**
   * Fire the process-level exit callback exactly once per child.
   *
   * The provider's `#onPoolExit` is not idempotent in a harmless way: the first
   * call drops the pooled reference and every claim, so a second call for the
   * same child finds `#pooled !== child` and returns — the duplicate is therefore
   * quiet, but the *log line* it writes when it does match would appear twice if
   * the two paths ever both fired, which reads as "the child exited twice". The
   * latch makes the contract explicit instead of relying on the consumer's guards.
   *
   * A throwing callback is logged, never propagated: this runs inside the child's
   * own `exit` listener, and an exception there would escape into Node's event
   * loop for a process that is already gone.
   */
  #reportExit(code: number | null, signal: string | null): void {
    if (this.#exitReported) return;
    this.#exitReported = true;
    try {
      this.#processHandlers.onExit(code, signal);
    } catch (error) {
      this.#processHandlers.onLog(
        `process exit handler failed: ${toError(error, "exit handler failed").message}`,
      );
    }
  }

  /** Read the runtime's provider/model catalog without creating an agent. */
  async catalog(): Promise<DshCatalog> {
    return (await this.#request("paseo/catalog", {}, 60000)) as DshCatalog;
  }

  /**
   * List the session's registered commands and user-invocable skills.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async commands(sessionId: string): Promise<DshCommand[]> {
    await this.#ensureSessionReady(sessionId);
    const result = (await this.#request(
      "paseo/commands",
      { sessionId },
      60000,
    )) as { commands?: DshCommand[] };
    return result.commands ?? [];
  }

  /**
   * Translate `/` menu descriptions on one open session's route
   * (`dsh-bridge/lib/menu-translate.js`). The answer holds only the names the
   * model actually translated; a bridge predating the method throws its
   * `unknown paseo bridge method:` error, which the caller logs.
   *
   * @param sessionId - an already-open session; the bridge refuses to open one.
   */
  async translate(
    sessionId: string,
    locale: string,
    items: ReadonlyArray<{ name: string; text: string }>,
  ): Promise<Record<string, string>> {
    const result = (await this.#request("paseo/translate", { sessionId, locale, items }, 90000)) as {
      translations?: unknown;
    };
    const out: Record<string, string> = {};
    const translations = result.translations;
    if (typeof translations !== "object" || translations === null) return out;
    for (const [name, text] of Object.entries(translations)) {
      if (typeof text === "string" && text !== "") out[name] = text;
    }
    return out;
  }

  /**
   * Execute one registered slash command (skills are sent as text instead).
   *
   * @param sessionId - which session; required — there is no default.
   */
  async runCommand(
    sessionId: string,
    name: string,
    args: string,
  ): Promise<{ kind: "success" | "error"; text?: string }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/command/run", {
      sessionId,
      name,
      arguments: args,
    })) as { kind: "success" | "error"; text?: string };
  }

  /**
   * Read the session's current permission preset and the switchable ones.
   *
   * `name` is the label the preset's own configuration declares (falling back to
   * the key in DSH), so a deployment that renames its presets — including into
   * another language — sees its label rather than the raw key. `value` stays the
   * key `/permission` accepts.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async permission(sessionId: string): Promise<{
    available: boolean;
    current: string | null;
    presets: DshPermissionPreset[];
  }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/permission", {
      sessionId,
    })) as { available: boolean; current: string | null; presets: DshPermissionPreset[] };
  }

  /**
   * Read the session's current context occupancy from the runtime's own token
   * meter. Absent fields mean the runtime does not know them yet; they are
   * never defaulted here.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async usage(sessionId: string): Promise<DshUsage> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/usage", {
      sessionId,
    })) as DshUsage;
  }

  /**
   * Read the background jobs this session owns.
   *
   * A short timeout, unlike the catalog and history reads: the composer pill
   * polls this on a timer, and a slow answer is worth less than the next poll —
   * a 120 s bound would let one stalled frame wedge the pill for two minutes.
   * The answer is never defaulted to an empty list here; `available: false`
   * travels through so the caller can say "could not read" instead of "none".
   *
   * @param sessionId - which session; required — there is no default.
   * @param timeoutMs - read budget; production keeps the 15 s default, checks
   *   pass a short one so the timeout policy can be driven deterministically.
   */
  async jobs(sessionId: string, timeoutMs = JOBS_READ_TIMEOUT_MS): Promise<DshJobs> {
    await this.#ensureSessionReady(sessionId);
    try {
      const result = withJobsErrorCode((await this.#request("paseo/jobs", { sessionId }, timeoutMs)) as DshJobs);
      // Any answer ends the timeout streak — including an `available:false`
      // registry read: the bridge talked, so "it is not answering" is over.
      this.#consecutiveJobsTimeouts = 0;
      // Only a readable answer becomes the "last known" list a tolerated timeout
      // carries (see {@link #lastJobs}).
      if (result.available) this.#lastJobs.set(sessionId, result.jobs ?? []);
      return result;
    } catch (error) {
      // No answer at all within the short jobs budget. Two shapes reach here:
      // a bridge build that *ignores* methods it does not know (older/foreign
      // builds; this repo's own bridge always answers `unknown paseo bridge
      // method:`), and a shared child whose event loop is wedged. Either way the
      // user has no jobs to watch and polling cannot change the answer in this
      // process — a permanent error pill is the wrong presentation. Classified
      // terminal under `bridge_too_old`: the jobs contract has no "unresponsive"
      // code, and the action (reload the plugin so the embedded bridge is
      // rewritten) is identical.
      if (this.#isBridgeTimeoutError(error, "paseo/jobs")) {
        this.#consecutiveJobsTimeouts += 1;
        if (this.#consecutiveJobsTimeouts <= JOBS_TIMEOUT_TOLERANCE) {
          // The bridge is not answering yet, but a fresh bridge opening a long
          // session legitimately misses the first polls while its replay runs.
          // Eight silent retries keep the pill usable instead of banning jobs for
          // the rest of the process; the next poll decides. The answer carries
          // the **last list we actually read** (empty before the first success):
          // a timeout adds no information, so it must not claim the session has
          // no jobs. A job that settled during the window stays counted until
          // the next readable answer — at most ~148 s (see {@link #lastJobs}).
          return { available: true, jobs: [...(this.#lastJobs.get(sessionId) ?? [])] };
        }
        if (!this.#warnedJobsUnresponsive) {
          this.#warnedJobsUnresponsive = true;
          this.#processHandlers.onLog(
            `the bridge did not answer paseo/jobs ${String(this.#consecutiveJobsTimeouts)} times in a row ` +
              `(last attempt ${String(timeoutMs)}ms); an old or unresponsive bridge. ` +
              `The jobs pill is disabled until the plugin is reloaded: ` +
              BRIDGE_UNRESPONSIVE_MESSAGE,
          );
        }
        return { available: false, error: { message: BRIDGE_UNRESPONSIVE_MESSAGE, code: "bridge_too_old" } };
      }
      // A bridge without this method is not "the registry could not be read": the
      // user's next step is to get a newer bridge, not to wait. Reported through
      // `available: false` because the pill has no other way to say "I could not
      // look" — but with a message that says what to do. `bridge_too_old` is
      // terminal: the client stops polling instead of retrying an answer that
      // cannot change until the plugin is reloaded.
      if (!this.#isUnknownBridgeMethodError(error)) throw error;
      // An unknown-method reply is still an answer: the bridge talked, so the
      // timeout streak is over (this branch is terminal for the pill anyway).
      this.#consecutiveJobsTimeouts = 0;
      if (!this.#warnedJobsUnsupported) {
        this.#warnedJobsUnsupported = true;
        // Once per process: an unlatched line would bury the log (same reasoning
        // as `#warnedAssistantStream`).
        this.#processHandlers.onLog(
          `the bridge does not implement paseo/jobs (it predates jobs support); ` +
            `the jobs pill is disabled until the embedded bridge is rewritten: ${BRIDGE_TOO_OLD_MESSAGE}`,
        );
      }
      return { available: false, error: { message: BRIDGE_TOO_OLD_MESSAGE, code: "bridge_too_old" } };
    }
  }

  /**
   * Stop one background job this session owns.
   *
   * The control half of {@link jobs}, and the path DSH's own `job_kill` tool
   * takes: the bridge calls the registry's documented `kill()` with this
   * session's id, so ownership is fenced by the registry rather than re-checked
   * here. Answering with a value (never a throw) is deliberate — the popover
   * shows the refusal in place, and a throw would reach it as a generic failed
   * request with no code to act on. The failure codes are the shared contract's,
   * normalized here so a bridge that sends an unknown code cannot make the
   * client's schema reject the whole answer.
   *
   * **Not a settlement wait.** `kill()` requests cancellation and answers
   * `requested` immediately; the row turns `stopping` and the next poll reports
   * the terminal state. Waiting would hold the popover for as long as the
   * command takes to die.
   *
   * @param sessionId - which session; required — there is no default.
   * @param jobId - the DSH job id the pill's row carries.
   * @param timeoutMs - transport budget; checks pass a short one.
   */
  async stopJob(sessionId: string, jobId: string, timeoutMs = JOBS_STOP_TIMEOUT_MS): Promise<DshJobStop> {
    await this.#ensureSessionReady(sessionId);
    let answer: DshJobStopWire;
    try {
      answer = (await this.#request("paseo/jobs/stop", { sessionId, jobId }, timeoutMs)) as DshJobStopWire;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.#isUnknownBridgeMethodError(error)) {
        // Terminal in effect (only a plugin reload rewrites the embedded bridge),
        // but reported per request rather than latched: a stop is a one-shot
        // action the user can repeat after the reload, unlike the poll timer.
        return { ok: false, error: { message: STOP_BRIDGE_TOO_OLD_MESSAGE, code: "bridge_too_old" } };
      }
      if (message === `${NO_ANSWER_PREFIX}paseo/jobs/stop`) {
        return { ok: false, error: { message: STOP_NO_ANSWER_MESSAGE, code: "rpc_failed" } };
      }
      return { ok: false, error: { message, code: "rpc_failed" } };
    }
    if (answer === null || typeof answer !== "object") {
      return {
        ok: false,
        error: {
          message: "the bridge's job-stop answer is not an object; refusing to read it as a success",
          code: "rpc_failed",
        },
      };
    }
    if (answer.stopped === true) {
      // A success claim must carry DSH's own word for it. `kill()` returns
      // `requested` or `already-finished` and the bridge maps the second to a
      // `stopped:false` refusal, so a `stopped:true` with any other outcome is a
      // shape the runtime never produces — reading it as success would tell the
      // user the job is stopping when nothing may have been cancelled (review
      // P3-4). The module already refuses a non-boolean `stopped` here for the
      // same reason.
      if (answer.outcome !== "requested") {
        return {
          ok: false,
          error: {
            message:
              `the bridge's job-stop answer claims success without outcome "requested": `
              + JSON.stringify(answer).slice(0, 200),
            code: "rpc_failed",
          },
        };
      }
      const job = answer.job as DshJob | undefined;
      return { ok: true, outcome: "requested" as const, ...(job === undefined ? {} : { job }) };
    }
    if (answer.stopped !== false) {
      // An answer that is neither the success nor the refusal shape is a
      // bridge bug (or a proxy in between); claiming either would be a guess.
      return {
        ok: false,
        error: {
          message: `the bridge's job-stop answer has no boolean "stopped": ${JSON.stringify(answer).slice(0, 200)}`,
          code: "rpc_failed",
        },
      };
    }
    const message =
      typeof answer.message === "string" && answer.message !== ""
        ? answer.message
        : "the DSH runtime refused to stop this background job";
    const failure = jobStopFailure(answer.code, message);
    const job = answer.job as DshJob | undefined;
    return job === undefined ? failure : { ...failure, job };
  }

  /**
   * Read the goal this session currently owns.
   *
   * The bridge's `paseo/goal` answers the goal service's own `GoalView`, which is
   * the only place `activation` exists — the durable projection deliberately
   * omits it (DESIGN §1.1), so a cold read cannot substitute. A session whose
   * agent has not been created yet is a transient state the pill polls through,
   * not a failed read: the bridge names it, and it maps to `session_missing`.
   *
   * The failure classification mirrors {@link jobs}: a bridge that predates the
   * method is terminal (`bridge_too_old`), a runtime with no goal service is
   * terminal (`goal_unavailable`), and everything else is thrown so the session
   * layer can report it as a transient `rpc_failed`.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async goal(sessionId: string): Promise<DshGoal> {
    await this.#ensureSessionReady(sessionId);
    try {
      const result = (await this.#request("paseo/goal", { sessionId }, GOAL_READ_TIMEOUT_MS)) as {
        goal?: DshGoalView | null;
      };
      // The bridge answers `{goal: null}` for "no current goal" (never created,
      // or cleared). An absent key means the same thing and is not an error: a
      // cleared goal is a real answer the pill hides on.
      return withGoalErrorCode({ available: true, goal: result.goal ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A bridge without this method is not "no goal": the user's next step is to
      // get a newer bridge, not to wait. Reported through `available: false`
      // because the pill has no other way to say "I could not look" — but with a
      // message that says what to do. `bridge_too_old` is terminal: the client
      // stops polling instead of retrying an answer that cannot change until the
      // plugin is reloaded.
      if (this.#isUnknownBridgeMethodError(error)) {
        if (!this.#warnedGoalUnsupported) {
          this.#warnedGoalUnsupported = true;
          // Once per process: an unlatched line would bury the log (same reasoning
          // as `#warnedJobsUnsupported`).
          this.#processHandlers.onLog(
            `the bridge does not implement paseo/goal (it predates goal support); ` +
              `the goal pill is disabled until the embedded bridge is rewritten: ${GOAL_BRIDGE_TOO_OLD_MESSAGE}`,
          );
        }
        return { available: false, error: { message: GOAL_BRIDGE_TOO_OLD_MESSAGE, code: "bridge_too_old" } };
      }
      if (message === GOAL_SERVICE_MISSING_MESSAGE) {
        // The runtime composes no goal service at all: nothing to show, ever,
        // until the profile changes. Terminal, not "no goal".
        return { available: false, error: { message, code: "goal_unavailable" } };
      }
      if (
        message.startsWith(UNKNOWN_BRIDGE_SESSION_PREFIX)
        || message.startsWith(DISPOSED_BRIDGE_AGENT_PREFIX)
      ) {
        // Transient: the session is being created or torn down, and the next poll
        // answers. Reported as a code rather than thrown so the pill keeps its
        // backoff and its last good state instead of treating one bad poll as a
        // permanent condition.
        return { available: false, error: { message, code: "session_missing" } };
      }
      throw error;
    }
  }

  /**
   * Read the task DSH's todo list marks `in_progress`, for the goal popover.
   *
   * The data comes from the `todos` session projection through the bridge's
   * existing `paseo/projections` method (no bridge change). Every failure that
   * means "there is no task line to draw" collapses to `none`: the profile
   * composes no todo tool (the bridge throws its unknown-key sentence), an old
   * bridge has no `projections` method, the session has no stored log yet, or
   * the projection value is `null` (DSH resets it every turn). A genuine read
   * failure stays `unavailable` so the caller can log it once — the goal read
   * itself is unaffected and the pill keeps working without the line.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async currentTask(sessionId: string): Promise<DshCurrentTask> {
    await this.#ensureSessionReady(sessionId);
    let snapshot: unknown;
    try {
      snapshot = await this.#request(
        "paseo/projections",
        { sessionId, keys: [TODOS_PROJECTION_KEY] },
        GOAL_READ_TIMEOUT_MS,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // "No such method" (a bridge older than the plugin) and "no such key"
      // (a profile without the todo tool) both mean the same thing here: there
      // is no task line. They are not failures of the goal read.
      if (this.#isUnknownBridgeMethodError(error) || message.startsWith(UNKNOWN_PROJECTION_KEY_PREFIX)) {
        return { kind: "none" };
      }
      return { kind: "unavailable", message };
    }
    // `null` = the session has no stored log to project. `migration-required`
    // = cached hints, not exact values, so a stale task line is worse than none.
    if (snapshot === null || typeof snapshot !== "object") return { kind: "none" };
    const record = snapshot as { kind?: unknown; values?: unknown };
    if (record.kind !== "sequenced") return { kind: "none" };
    const values = record.values;
    if (typeof values !== "object" || values === null) return { kind: "none" };
    const todos = (values as Record<string, unknown>)[TODOS_PROJECTION_KEY];
    if (!Array.isArray(todos)) return { kind: "none" };
    for (const item of todos) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as { content?: unknown; status?: unknown };
      if (entry.status !== "in_progress") continue;
      const content = typeof entry.content === "string" ? entry.content.trim() : "";
      // An empty content would draw a bare "正在：" — treat it as no task.
      if (content !== "") return { kind: "task", task: content };
    }
    return { kind: "none" };
  }

  /**
   * Read the session's team board from DSH's `agentTeam` projection.
   *
   * Same bridge method and same cold-read path as {@link currentTask} (no bridge
   * change). Grading follows {@link goal}: no `projections` method is terminal
   * `bridge_too_old`; the bridge's unknown-key sentence means the profile mounts
   * no agent-team bundle, terminal `team_unavailable` (not "no team"); an unknown
   * or disposed session is transient `session_missing`; anything else is thrown
   * so the session layer reports `rpc_failed`. A `null` snapshot (no stored log)
   * and `migration-required` (cached hints, not exact values) are `team: null`.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async team(sessionId: string): Promise<DshTeam> {
    await this.#ensureSessionReady(sessionId);
    let snapshot: unknown;
    try {
      snapshot = await this.#request("paseo/projections", { sessionId, keys: [TEAM_PROJECTION_KEY] }, GOAL_READ_TIMEOUT_MS);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.#isUnknownBridgeMethodError(error)) {
        return { available: false, error: { message: TEAM_BRIDGE_TOO_OLD_MESSAGE, code: "bridge_too_old" } };
      }
      if (message.startsWith(UNKNOWN_PROJECTION_KEY_PREFIX)) {
        return { available: false, error: { message, code: "team_unavailable" } };
      }
      if (message.startsWith(UNKNOWN_BRIDGE_SESSION_PREFIX) || message.startsWith(DISPOSED_BRIDGE_AGENT_PREFIX)) {
        return { available: false, error: { message, code: "session_missing" } };
      }
      throw error;
    }
    if (snapshot === null || typeof snapshot !== "object") return { available: true, team: null };
    const record = snapshot as { kind?: unknown; values?: unknown };
    if (record.kind !== "sequenced") return { available: true, team: null };
    const values = record.values;
    if (typeof values !== "object" || values === null) return { available: true, team: null };
    return { available: true, team: (values as Record<string, unknown>)[TEAM_PROJECTION_KEY] ?? null };
  }

  /**
   * Whether a rejection is the bridge's "I do not implement that method" reply.
   *
   * Unrelated text returns false, so a genuine read failure keeps its own message
   * instead of being reported as an outdated bridge.
   *
   * @param error - the rejection from `#request`.
   */
  #isUnknownBridgeMethodError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return message.includes(UNKNOWN_BRIDGE_METHOD_PREFIX);
  }

  /**
   * Whether a rejection is the transport's own "no answer" timeout.
   *
   * `#request`'s pending timer rejects with {@link NO_ANSWER_PREFIX} plus the
   * method name. Matching the exact method keeps a timeout on another read from
   * ever being classified as an unresponsive jobs bridge.
   *
   * @param error - the rejection from `#request`.
   * @param method - the bridge method whose timeout is being classified.
   */
  #isBridgeTimeoutError(error: unknown, method: string): boolean {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return message === `${NO_ANSWER_PREFIX}${method}`;
  }

  /**
   * Send one text prompt. Resolves when the bridge accepts it, not when the turn ends.
   *
   * The receipt carries the DSH message id — Paseo's rewind button hands it back as
   * its revert token, so it has to travel on the timeline row that represents the
   * message — and, when the bridge can attribute the message, `sourceKind`: the DSH
   * event's `source.kind`, which tells a human message apart from a synthetic one
   * (a notification, a rewind marker) so only the former becomes a rewind anchor.
   * Both fields are optional: an older bridge reports neither, and a missing field
   * stays absent rather than being guessed.
   *
   * @param text - prompt text, used when `contentBlocks` is omitted.
   * @param contentBlocks - pre-built content blocks (text and/or attachments).
   * @param delivery - `steer` injects into the running turn, `auto` opens the next one.
   * @param sessionId - which session; required — there is no default.
   * @returns the message id and the message's DSH source kind when reported.
   */
  async prompt(
    sessionId: string,
    text: string,
    contentBlocks?: unknown[],
    delivery?: "auto" | "steer",
  ): Promise<{ messageId?: string; sourceKind?: string }> {
    // Every session must have initialized the bridge under its own id before it
    // can prompt: `initialize` is what pins that session's cwd and route, and the
    // bridge admits a prompt only from a session it has seen. A path that opened
    // a session without going through `attachSession` would otherwise fail at the
    // first prompt with an error that reads like a protocol bug, so the invariant
    // is maintained here rather than trusted to every caller.
    //
    // Whether the session is attached is captured BEFORE the wait, because the
    // wait is where a close can land. See {@link #assertStillAttached}.
    const attachedAtEntry = this.#sessionOptions.get(sessionId);
    await this.#ensureSessionReady(sessionId);
    this.#assertStillAttached(sessionId, attachedAtEntry, "prompt");
    const params = {
      sessionId,
      contentBlocks: contentBlocks ?? [{ type: "text", text }],
      ...(delivery === undefined ? {} : { delivery }),
    };
    let result: { messageId?: unknown; sourceKind?: unknown } | undefined;
    try {
      result = (await this.#request("session/prompt", params)) as typeof result;
    } catch (error) {
      // **Idempotent self-heal, once.** The bridge bounds its route tables, so a
      // session whose row was recycled answers `prompt` with "is not initialized"
      // even though this process still has it in `#initializedSessions` — which is
      // precisely why the cached readiness cannot fix itself: `initialize` is the
      // only frame that can, and nothing would ever re-send it. The user-visible
      // symptom was a session that opened fine and whose every prompt failed until
      // it was closed and reopened.
      //
      // One retry, only for that error: a second `initialize` + `prompt` is safe
      // because the first prompt was refused outright (the bridge throws before it
      // creates the agent or appends anything), and retrying any OTHER failure
      // would risk duplicating a turn that actually ran.
      if (!this.#isNotInitializedError(error)) throw error;
      // The retry re-sends `initialize` + `paseo/mcp/set` + `prompt` for this
      // id. If the session was closed while the first attempt was in flight,
      // that is exactly the ghost turn the guard is for: the initialize would
      // reopen bridge tables for a session nobody owns again.
      this.#assertStillAttached(sessionId, attachedAtEntry, "prompt");
      this.#initializedSessions.delete(sessionId);
      this.#mcpSent.delete(sessionId);
      // The memoized task is what held the stale "already initialized" belief, so
      // it must go too or the retry would await the same fulfilled promise and
      // send nothing.
      this.#readyTasks.delete(sessionId);
      this.#processHandlers.onLog(
        `the bridge forgot session ${sessionId}'s initialize (its route table is bounded); re-initializing and retrying the prompt`,
      );
      await this.#ensureSessionReady(sessionId);
      this.#assertStillAttached(sessionId, attachedAtEntry, "prompt");
      result = (await this.#request("session/prompt", params)) as typeof result;
    }
    return {
      ...(typeof result?.messageId === "string" ? { messageId: result.messageId } : {}),
      ...(typeof result?.sourceKind === "string" ? { sourceKind: result.sourceKind } : {}),
    };
  }

  /**
   * Refuse to send a session-scoped frame after the session was detached.
   *
   * `prompt()` is the case that costs something: it waits for
   * `#ensureSessionReady()` and then writes `session/prompt`, while
   * `closeSession()` detaches the session synchronously and then writes
   * `session/close`. If the close lands inside that wait, the wire order used to
   * be close -> prompt. The bridge deliberately keeps `initializedSessions` for
   * a closed id (so a resume can reuse it), so the prompt passed its gate and
   * `getOrCreateSession` rebuilt the agent — a ghost turn no owner would ever
   * close. The check is synchronous and immediately before the send: after it, a
   * close can only produce prompt -> close, which is the safe order.
   *
   * `attachedAtEntry` separates the two meanings of "not attached here": a
   * session that was attached and is gone was closed under us, while an id that
   * was never attached keeps the legacy path (some checks drive frames for a
   * synthetic id, and the ghost hazard needs an attach to begin with).
   *
   * @param sessionId - the session the frame names.
   * @param attachedAtEntry - whether it was attached when the operation started.
   * @param action - the request being prepared, for the message.
   */
  #assertStillAttached(sessionId: string, attachedAtEntry: DshSessionOptions | undefined, action: string): void {
    if (this.#sessionOptions.get(sessionId) === attachedAtEntry) return;
    throw new Error(
      `session ${sessionId} was closed while its ${action} was being prepared; `
        + `refusing to send a ${action} for a closed session`,
    );
  }

  /**
   * Whether a rejection is the bridge's "this session never initialized" gate.
   *
   * Matched on a substring the bridge emits verbatim (`server.js` `prompt`), not
   * on any JSON-RPC shape: the transport hands the message through unchanged, and
   * a structured code would have to be added to both sides of a protocol that
   * only ever had messages. `null`/`undefined` rejections and unrelated text
   * return false, so a genuine failure is never retried.
   *
   * @param error - the rejection from `#request`.
   */
  #isNotInitializedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return message.includes("is not initialized for session");
  }

  /**
   * Switch the session's permission preset through DSH's projection API.
   *
   * The preset owns both the sandbox mode and the approval policy. Going through
   * this non-command write keeps the timeline free of a `/permission` row the
   * user never typed; the command path remains only for DSH's own `/permission`
   * slash usage.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async setPermission(sessionId: string, name: string): Promise<{ current: string | null }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/permission/set", {
      sessionId,
      preset: name,
    })) as { current: string | null };
  }

  /**
   * Rewind to just before one user message.
   *
   * The token is opaque to Paseo: it hands back whatever `revertToken` our
   * timeline row carried (`{ messageId }`). The bridge resolves it against the
   * visible surface and refuses loudly when the row is no longer rewindable
   * (already rewound, or compacted away). With `both` it also restores the files
   * the agent's editing tools touched since that message, and reports the outcome
   * so the provider can surface a partial failure instead of pretending.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async revert(
    sessionId: string,
    token: unknown,
    scope: "conversation" | "files" | "both",
  ): Promise<DshRevertResult | undefined> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request(
      "paseo/revert",
      { sessionId, token, scope },
      120000,
    )) as DshRevertResult | undefined;
  }

  /**
   * Cancel the running turn while keeping the session usable afterwards.
   *
   * @param sessionId - which session; required — there is no default.
   */
  /**
   * Ask the bridge to cancel one session's running turn.
   *
   * `timeoutMs` is optional and defaults to the transport's 120 s: the session
   * layer passes its shorter ack budget so a wedged bridge cannot hold the call
   * past the host's run-settlement window. The request is a **turn** cancel, not
   * a process kill — a timeout here never kills the shared child (that would take
   * every other conversation in the process down with it).
   *
   * @param sessionId - which session; required — there is no default.
   * @param timeoutMs - optional ack bound; omitted keeps the 120 s default.
   */
  async cancel(sessionId: string, timeoutMs = 120000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    const attachment = this.#sessionOptions.get(sessionId);
    const timeout = () => new Error(`${NO_ANSWER_PREFIX}session/cancel`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#ensureSessionReady(sessionId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout()), timeoutMs);
          timer.unref?.();
        }),
      ]);
      this.#assertStillAttached(sessionId, attachment, "cancel");
      if (performance.now() >= deadline) throw timeout();
    } catch (error) {
      throw notSent(error);
    } finally {
      clearTimeout(timer);
    }
    await this.#request("session/cancel", { sessionId }, deadline - performance.now());
  }

  /**
   * Select plan mode and return the committed state.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async setPlan(
    sessionId: string,
    active: boolean,
  ): Promise<{ active: boolean; pending: boolean; outcome?: string }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/plan/set", {
      sessionId,
      active,
    })) as { active: boolean; pending: boolean; outcome?: string };
  }

  /**
   * Read the committed plan state.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async getPlan(sessionId: string): Promise<{ active: boolean; pending: boolean; available: boolean }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/plan/get", {
      sessionId,
    })) as { active: boolean; pending: boolean; available: boolean };
  }

  /**
   * Read the simple third-party DSH switches the bridge projects for the composer.
   *
   * Process-scoped, not session-scoped: DSH's settings are the profile's, and
   * the single child serves every conversation. A profile that composes no
   * settings service answers `available:false`; a bridge older than this method
   * is treated the same way (logged once) so a plugin upgrade against an old
   * embedded bridge degrades to "no rows" instead of failing every open.
   *
   * @returns the bridge's list receipt, normalised to the documented shape.
   * @throws when the bridge answers a shape this plugin does not understand —
   *   that is a version mismatch, not "no settings".
   */
  async settingsList(): Promise<DshSettingsList> {
    let result: unknown;
    try {
      result = await this.#request("paseo/settings/list", {});
    } catch (error) {
      if (!this.#isUnknownBridgeMethodError(error)) throw error;
      if (!this.#warnedSettingsUnsupported) {
        this.#warnedSettingsUnsupported = true;
        this.#processHandlers.onLog(
          "the bridge does not implement paseo/settings/list (it predates DSH settings pass-through); "
            + "the composer shows no DSH switches until the embedded bridge is rewritten",
        );
      }
      return { available: false, items: [], reason: "this bridge predates paseo/settings/list" };
    }
    if (result === null || typeof result !== "object") {
      throw new Error("the bridge answered paseo/settings/list with a non-object");
    }
    const answer = result as { available?: unknown; items?: unknown; reason?: unknown };
    if (!Array.isArray(answer.items)) {
      throw new Error("the bridge answered paseo/settings/list without an items array");
    }
    const available = answer.available === true;
    const reason =
      typeof answer.reason === "string" && answer.reason.trim() !== "" ? answer.reason : undefined;
    if (!available && reason !== undefined && !this.#warnedSettingsUnavailable) {
      // Latched, and reported for the whole child: the answer is process-wide.
      // A `describe()` failure shares this shape (the bridge puts its message in
      // `reason`), so it is also reported once — the reason text still names it.
      this.#warnedSettingsUnavailable = true;
      this.#processHandlers.onLog(
        `DSH settings are unavailable: ${reason}; the composer shows no DSH plugin switches`,
      );
    }
    return {
      available,
      items: answer.items as DshSettingsToggle[],
      ...(reason === undefined ? {} : { reason }),
    };
  }

  /**
   * Switch one exposed DSH switch through the bridge.
   *
   * The revision is forwarded verbatim: it is the write precondition that keeps
   * a stale composer click from overwriting a value another session (or the DSH
   * web UI) changed in the meantime. Expected failures come back as
   * `{ok:false, error}` so the session layer can word `conflict` / `not_found` /
   * `settings_unavailable` differently.
   *
   * @param ns - the settings namespace (profile entry id).
   * @param path - the volatile field path inside that entry.
   * @param value - the requested boolean.
   * @param revision - the revision the composer read the current value at.
   * @param expectedValue - the value the composer displayed when the user
   *   toggled it. The bridge refuses the write when the runtime value no longer
   *   matches — a value-layer precondition on top of the revision, so a
   *   composer that is stale for any reason cannot overwrite another writer.
   */
  async settingsSet(
    ns: string,
    path: string[],
    value: boolean,
    revision: number,
    expectedValue?: boolean,
  ): Promise<DshSettingsSetResult> {
    const result = (await this.#request("paseo/settings/set", {
      ns,
      path,
      value,
      revision,
      ...(expectedValue === undefined ? {} : { expectedValue }),
    })) as DshSettingsSetResult | undefined;
    if (result === null || typeof result !== "object") {
      throw new Error("the bridge answered paseo/settings/set with a non-object");
    }
    if (result.ok === true) {
      if (result.field === undefined || typeof result.field.value !== "boolean") {
        throw new Error("the bridge answered a successful paseo/settings/set without a field value");
      }
      if (
        expectedValue !== undefined && expectedValue !== value && result.ns === ns &&
        path.length === 1 && Array.isArray(result.field.path) && result.field.path.length === 1 &&
        result.field.path[0] === path[0] && result.field.value === value &&
        Number.isInteger(result.field.revision) && result.field.revision >= 0
      ) {
        this.#options.onSettingApplied?.({ ns, key: path[0], previous: expectedValue, value });
      }
      return { ok: true, ns: result.ns ?? ns, field: result.field };
    }
    if (result.error === undefined || typeof result.error.code !== "string") {
      throw new Error("the bridge answered a failed paseo/settings/set without an error code");
    }
    return result;
  }

  /**
   * Switch model and/or reasoning effort on the live agent.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async setConfig(sessionId: string, changes: {
    model?: string;
    provider?: string;
    reasoningEffort?: string | null;
    preset?: string;
  }): Promise<{ provider: string; model: string; reasoningEffort: string | null; preset?: string | null }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/config/set", {
      sessionId,
      ...changes,
    })) as { provider: string; model: string; reasoningEffort: string | null; preset?: string | null };
  }

  /**
   * List the profile's agent presets and the one this session runs.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async presets(sessionId: string): Promise<{
    available: boolean;
    presets: Array<{ id: string; name?: string; description?: string; broken?: string }>;
    current: string | null;
    default: string | null;
  }> {
    await this.#ensureSessionReady(sessionId);
    return (await this.#request("paseo/presets", {
      sessionId,
    })) as {
      available: boolean;
      presets: Array<{ id: string; name?: string; description?: string; broken?: string }>;
      current: string | null;
      default: string | null;
    };
  }

  /**
   * List the DSH sessions a user could import into Paseo.
   *
   * A failed read is not an empty list. The bridge answers
   * `{available:false, sessions:[], error?}` when the runtime composes no session
   * store or the store cannot be listed; Paseo renders its import view from
   * whatever rows arrive, so folding that into `[]` would show "nothing to import"
   * for a runtime that actually failed. The failure is thrown instead, and the
   * caller's `request.failed` carries it to the UI (`history`/`subagents` report the
   * same condition as data; this method's return type is a bare list, so a throw is
   * the loud channel). An older bridge reports neither field — absence means the
   * list is usable, which keeps the legacy behavior.
   *
   * @param options - query/cwd/limit filters forwarded to the bridge.
   * @returns the bridge's stored-session rows.
   * @throws when the bridge reports `available:false`.
   */
  async sessions(options: { query?: string; cwd?: string; limit?: number } = {}): Promise<
    Array<{ sessionId: string; cwd?: string; title?: string; preview?: string; updatedAt?: string }>
  > {
    const result = (await this.#request(
      "paseo/sessions",
      {
        ...(options.query === undefined ? {} : { query: options.query }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
      60000,
    )) as {
      available?: boolean;
      sessions?: Array<{ sessionId: string; cwd?: string; title?: string; preview?: string; updatedAt?: string }>;
      error?: { message?: string };
    };
    if (result.available === false) {
      const detail =
        typeof result.error?.message === "string" && result.error.message !== ""
          ? result.error.message
          : "the runtime composes no session store";
      throw new Error(`the session list is unavailable: ${detail}`);
    }
    return result.sessions ?? [];
  }

  /**
   * Read one session's stored event log, for replaying into a timeline.
   *
   * `available: false` means the log could not be read — a stalled or failed
   * read — as opposed to a session that genuinely has no history. The caller
   * has to tell them apart: both used to arrive as an empty `events` array, so
   * a reopen whose replay failed rendered a blank conversation with no error,
   * which reads to the user as "my history is gone".
   */
  async history(sessionId: string): Promise<{
    events: Array<{ type: string; seq?: number; time?: number; data: unknown }>;
    /** Leading events inherited from a fork parent; own history starts here. */
    inheritedEventCount: number;
    /** False when the log exists but could not be read. */
    available: boolean;
    /** Why it could not be read, when `available` is false. */
    error?: string;
  }> {
    const result = (await this.#request(
      "paseo/history",
      { sessionId },
      60000,
    )) as {
      events?: Array<{ type: string; seq?: number; time?: number; data: unknown }>;
      inheritedEventCount?: number;
      available?: boolean;
      error?: { message?: string };
    };
    return {
      events: result.events ?? [],
      inheritedEventCount:
        typeof result.inheritedEventCount === "number" && result.inheritedEventCount > 0
          ? result.inheritedEventCount
          : 0,
      available: result.available !== false,
      ...(result.available === false
        ? { error: typeof result.error?.message === "string" ? result.error.message : "the history read failed" }
        : {}),
    };
  }

  /**
   * Ask DSH to archive or unarchive one of its sessions.
   *
   * The plugin owns no archive state of its own: DSH does, and Paseo's adapters
   * translate their archive action into the provider's native one.
   */
  async setArchived(sessionId: string, archived: boolean): Promise<{ available: boolean; error?: { message: string } }> {
    try {
      const result = (await this.#request(
        archived ? "paseo/archive" : "paseo/unarchive",
        { sessionId },
      )) as { available?: boolean; error?: { message?: string } };
      return {
        available: result.available === true,
        ...(result.error?.message === undefined ? {} : { error: { message: result.error.message } }),
      };
    } catch (error) {
      return { available: false, error: { message: toError(error, "archive request failed").message } };
    }
  }

  /**
   * List the native subagent children reachable from this session, for
   * rebuilding the tree on replay. Read-only: DSH reads its durable catalog
   * without loading or resuming any child agent. `available: false` means the
   * runtime composes no subagent service; a failed read carries `error`, and an
   * unreadable branch is reported in `diagnostics` — never a silent empty list.
   *
   * @param sessionId - which session; required — there is no default.
   */
  async subagents(
    sessionId: string,
    /**
     * `register: false` reads the same catalog without recording child edges or
     * replaying held frames. The team pill derives the newer generation's roster
     * from it on every feed read (every four seconds per watched agent); the
     * registration half exists for the tree rebuild on open, and repeating its
     * side effects on a poll would replay orphan frames for no reason.
     */
    options: { register?: boolean } = {},
  ): Promise<{
    available: boolean;
    subagents: Array<{
      sessionId: string;
      parentSessionId: string;
      mode?: string;
      label?: string;
      name?: string;
      path?: string;
      depth?: number;
      archived?: boolean;
    }>;
    diagnostics?: unknown[];
    error?: { message: string };
  }> {
    await this.#ensureSessionReady(sessionId);
    const result = (await this.#request(
      "paseo/subagents",
      { sessionId },
      60000,
    )) as {
      available?: boolean;
      subagents?: Array<{
        sessionId: string;
        parentSessionId: string;
        mode?: string;
        label?: string;
        name?: string;
        path?: string;
        depth?: number;
        archived?: boolean;
      }>;
      diagnostics?: unknown[];
      error?: { message?: string };
    };
    const subagents = result.subagents ?? [];
    if (options.register === false) {
      return {
        available: result.available === true,
        subagents,
        ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
        ...(result.error === undefined ? {} : { error: { message: result.error.message ?? "subagent listing failed" } }),
      };
    }
    // The listing is read from DSH's own durable headers, so it names every
    // child's direct parent — including children whose `session.child-opened` this
    // process never received (a reopen, or a child announced to a previous
    // provider session). Recording those edges here is what lets their frames be
    // routed at all: without an edge `#rootOf` walks `child -> parent` to a dead
    // end, and only a `child-opened` would ever add one. A frame that arrived
    // before this call resolving is already held by `#holdOrphan`, so the listing
    // is followed by a replay — the hold and the catalog are two halves of the
    // same recovery.
    //
    // An existing edge is never overwritten: a notice names the parent DSH has
    // materialized, which stays authoritative for a re-parented child.
    for (const child of subagents) {
      if (typeof child.parentSessionId !== "string" || child.parentSessionId === "") continue;
      if (!this.#childParent.has(child.sessionId)) {
        this.#childParent.set(child.sessionId, child.parentSessionId);
      }
    }
    // Run after the edges exist, so held frames for these children become
    // routable now instead of waiting out the orphan TTL.
    //
    // Called **unconditionally**, including when the listing is empty. Guarding it
    // with `subagents.length > 0` assumed "no edges recorded here means no edges
    // exist", but `#childParent` can already hold edges from
    // `session.child-opened` notices and from earlier listings — and this call is
    // one of only two replay trigger points. A root whose own listing is empty can
    // still have held frames for a descendant announced under it, and the guard
    // would leave them to expire.
    this.#replayOrphans();
    return {
      available: result.available === true,
      subagents,
      ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
      ...(result.error === undefined ? {} : { error: { message: result.error.message ?? "subagent listing failed" } }),
    };
  }

  /** Ask the bridge to dispose the agent and exit. */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#request("shutdown", {}, 5000);
    } catch {
      /* the child may exit before answering */
    }
    this.kill();
  }

  /** Terminate the child without a protocol shutdown. */
  kill(): void {
    this.#closed = true;
    // Nothing queued can be delivered once the child is gone; the exit event
    // fails the pending requests, this only releases the buffered frames now.
    this.#clearOutbound();
    this.#child?.kill("SIGTERM");
    const child = this.#child;
    setTimeout(() => {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, 4000).unref?.();
  }

  /**
   * Resolve once the child is gone, or `false` when `timeoutMs` elapses.
   *
   * Used before a DSH session is handed to a new process: the dead child released
   * the session log's kernel write lock only when the OS actually reaped it, and a
   * successor spawned into that window cannot materialize the session ("already
   * owned by an active write handle"). `kill()` returns before that happens, so
   * callers that must not race it need this await with a bound.
   *
   * @param timeoutMs - upper bound on the wait; the caller decides what to do on
   *   timeout (this method never rejects).
   * @returns `true` when the child is gone (or was never spawned), `false` on timeout.
   */
  waitForExit(timeoutMs: number): Promise<boolean> {
    const child = this.#child;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    this.#exited ??= new Promise<void>((resolve) => {
      this.#resolveExited = resolve;
    });
    const exited = this.#exited;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      void exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Wake every {@link waitForExit} caller; idempotent. */
  #markExited(): void {
    for (const task of this.#closeTasks.values()) {
      for (const release of task.waiters) release();
    }
    this.#closeTasks.clear();
    this.#deferredCloses.clear();
    this.#lateCloses.clear();
    const resolve = this.#resolveExited;
    this.#resolveExited = undefined;
    resolve?.();
  }

  #request(method: string, params: unknown, timeoutMs = 120000): Promise<unknown> {
    if (this.#closed || this.#child === undefined) {
      return Promise.reject(notSent(new Error("DeepSeek Harness process is not running")));
    }
    // A bridge that stops answering used to let callers pile up without bound:
    // every request shares the same default timeout, so each one costs a pending
    // entry, a timer and a promise for the full 120 s. Refuse the next one
    // loudly instead of growing behind a wedged pipe — the caller can retry, and
    // the log/UI says why it failed.
    if (this.#pending.size >= this.#maxPendingRequests) {
      return Promise.reject(
        notSent(new Error(
          `too many requests in flight to the DeepSeek Harness process `
            + `(${String(this.#pending.size)} pending, bound ${String(this.#maxPendingRequests)}); `
            + `refusing to send ${method}`,
        )),
      );
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const expire = () => {
        if (!this.#pending.delete(id)) return;
        this.#dequeue(id);
        if (entry.written && method === "session/close") {
          this.#lateCloses.set(id, entry);
        } else {
          entry.reject(Object.assign(new Error(`${NO_ANSWER_PREFIX}${method}`), { delivery: "unknown" }));
        }
        if (this.#deferredCloses.size) queueMicrotask(() => this.#resumeCloses());
      };
      const timer = setTimeout(expire, timeoutMs);
      timer.unref?.();
      const entry: Pending = {
        written: false,
        deadline: performance.now() + timeoutMs,
        expire,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(entry.written ? error : notSent(error));
        },
      };
      this.#pending.set(id, entry);
      try {
        this.#writeFrame({ jsonrpc: "2.0", id, method, params }, id);
      } catch (error) {
        // The frame never entered the pipe, so no answer can ever match this id:
        // drop the pending entry (its timeout would otherwise fire for a request
        // the bridge never saw) and fail the caller with the real reason.
        if (this.#pending.delete(id)) entry.reject(toError(error, "failed to send to the bridge"));
      }
    });
  }

  /**
   * Hand one frame to the outbound queue, throwing when the process cannot take it.
   *
   * Frames go through one FIFO pump rather than straight to `stdin.write` so a
   * `false` return (the pipe is full) is honoured: the next frame waits for
   * `drain` instead of being buffered by Node without bound. Order is the call
   * order, which is also the order the old synchronous writes produced, so a
   * shared process still sees one interleaved stream and no session is favoured.
   *
   * The budget counts what the stream itself is still holding
   * (`stdin.writableLength`) as well as this queue: judging only our own queue
   * would let one more frame into a pipe that is already at its bound.
   *
   * @param frame - the JSON-RPC frame to serialize and queue.
   * @throws when the process is gone, the frame cannot be serialized, or the
   *   outbound budget is exhausted. Callers turn that into a rejection/report;
   *   nothing is dropped silently.
   */
  #writeFrame(frame: unknown, key: number | symbol = Symbol()): void {
    const child = this.#child;
    if (this.#closed || child === undefined) throw new Error("DeepSeek Harness process is not running");
    // A destroyed stream accepts `write()` with a `false` return and never emits
    // `drain`. Queueing behind it would leave this request waiting out its 120 s
    // timeout instead of failing now with the real reason.
    const unusable = this.#stdinFailure();
    if (unusable !== undefined) throw new Error(`cannot send to the bridge: ${unusable}`);
    const text = `${JSON.stringify(frame)}\n`;
    const queued = this.#writeQueueBytes + child.stdin.writableLength;
    if (queued + text.length > this.#maxOutboundQueueBytes) {
      throw new Error(
        `the outbound queue for the DeepSeek Harness process is full `
          + `(${String(queued)} characters waiting, ${String(text.length)} more requested, `
          + `bound ${String(this.#maxOutboundQueueBytes)}); refusing to send`,
      );
    }
    this.#writeQueue.set(key, text);
    this.#writeQueueBytes += text.length;
    this.#pumpWrites();
  }

  #dequeue(key: number | symbol): boolean {
    const text = this.#writeQueue.get(key);
    if (text === undefined) return false;
    this.#writeQueue.delete(key);
    this.#writeQueueBytes -= text.length;
    return true;
  }

  /**
   * Why the child's input stream can no longer take a frame, if it cannot.
   *
   * The stream is the one surface whose failure is silent: `write()` on a
   * destroyed stream returns `false` without throwing and never emits `drain`,
   * so the backpressure path would wait forever. Sampled instead of trusted.
   */
  #stdinFailure(): string | undefined {
    const stdin = this.#child?.stdin;
    if (stdin === undefined) return undefined;
    if (stdin.destroyed) return "the bridge's input stream was destroyed";
    if (stdin.writableEnded) return "the bridge's input stream has ended";
    if (!stdin.writable) return "the bridge's input stream is not writable";
    return undefined;
  }

  /**
   * Write queued frames until the stream reports backpressure or nothing is left.
   *
   * At most one `drain` listener exists at a time (the pump returns while
   * {@link #awaitingDrain}), so a burst of frames cannot stack listeners on the
   * shared child's stdin. Every frame that was handed to the stream is already
   * accounted for in the pipe; only frames still in the queue are counted in
   * {@link #writeQueueBytes}.
   */
  #pumpWrites(): void {
    if (this.#awaitingDrain) return;
    const child = this.#child;
    if (this.#closed || child === undefined) {
      this.#clearOutbound();
      return;
    }
    const unusable = this.#stdinFailure();
    if (unusable !== undefined) {
      this.#failPipe(unusable);
      return;
    }
    for (const [key, text] of this.#writeQueue) {
      if (typeof key === "number") {
        const entry = this.#pending.get(key);
        if (entry === undefined) {
          this.#dequeue(key);
          continue;
        }
        if (performance.now() >= entry.deadline) {
          entry.expire();
          continue;
        }
      }
      this.#dequeue(key);
      let writable: boolean;
      try {
        writable = child.stdin.write(text, this.#onWritten);
        const entry = typeof key === "number" ? this.#pending.get(key) : undefined;
        if (entry) entry.written = true;
      } catch (error) {
        this.#failPipe(toError(error, "failed to write to the bridge").message);
        return;
      }
      if (!writable) {
        // `false` is also what a dead stream returns: only wait for `drain`
        // when the stream can still produce one.
        const failure = this.#stdinFailure();
        if (failure !== undefined) {
          this.#failPipe(failure);
          return;
        }
        this.#awaitingDrain = true;
        child.stdin.once("drain", this.#onDrain);
        return;
      }
    }
  }

  /**
   * The pipe can no longer carry frames: fail every in-flight and queued
   * request now, with the reason, instead of leaving each one to its own timeout.
   *
   * A queued frame always has a pending request behind it (only requests and
   * responses use {@link #writeFrame}; a response has no promise, so it is just
   * dropped), which is why {@link #failAll} is the right fan-out here.
   */
  #failPipe(reason: string): void {
    this.#clearOutbound();
    this.#failAll(new Error(reason));
    if (this.#pipeReported) return;
    this.#pipeReported = true;
    this.#processHandlers.onProtocolError(reason);
  }

  /** Resume {@link #pumpWrites} when the child has consumed enough to accept more. */
  #onDrain = (): void => {
    this.#awaitingDrain = false;
    this.#pumpWrites();
    this.#resumeCloses();
  };

  #onWritten = (error?: Error | null): void => {
    if (!error && this.#deferredCloses.size) this.#resumeCloses();
  };

  /**
   * Drop queued frames and stop waiting for a drain.
   *
   * Used when the pipe is gone or unusable. Pending requests are failed
   * separately by {@link #failAll}; this only stops the queue from holding frames
   * nobody will ever receive.
   */
  #clearOutbound(): void {
    this.#writeQueue.clear();
    this.#writeQueueBytes = 0;
    if (this.#awaitingDrain) {
      this.#awaitingDrain = false;
      this.#child?.stdin.off("drain", this.#onDrain);
    }
  }

  #send(frame: unknown): void {
    try {
      this.#writeFrame(frame);
    } catch (error) {
      this.#processHandlers.onProtocolError(toError(error, "failed to write to the bridge").message);
    }
  }

  /**
   * Build the splitter for one child, with the unterminated-frame bound wired to
   * this process's log sink.
   *
   * The bound itself lives in `frame-reader.ts` (`DEFAULT_MAX_PENDING_BYTES`);
   * what belongs here is only where the report goes. It goes to `onLog`, the same
   * sink malformed lines use, because the two are the same user-visible event:
   * bytes arrived that cannot become a frame. Dropping them silently would leave
   * "the agent went quiet" with nothing to explain it.
   *
   * A factory rather than two inline `createFrameReader()` calls because the
   * reader is created twice (once for the field initializer, once per spawn) and
   * both have to be wired identically — a second call site without the callback
   * would be a silently unbounded reader.
   */
  #createFrames(): FrameReader {
    return createFrameReader({
      onOverflow: ({ dropped, limit }) => {
        this.#processHandlers.onLog(
          `discarded a ${String(dropped)}-character bridge frame: it had no newline before the `
            + `${String(limit)}-character bound (the line is malformed or the child stopped mid-frame); `
            + "skipping to the next newline",
        );
      },
    });
  }

  /**
   * Feed one stdout chunk through the incremental frame splitter and dispatch
   * every frame it completed.
   *
   * The splitting itself lives in {@link createFrameReader} / {@link splitFrames}
   * so it can be exercised offline (`harness/frame-reader-check.mjs`), and it is
   * incremental rather than `buffer.split("\n")` because that reader was
   * quadratic: a replayed conversation arrives as one ~39 MB frame in ~2400
   * chunks and the old version scanned all ~47 GB of the growing buffer, which is
   * where the multi-second rewind went. See the module comment in
   * `frame-reader.ts` for the measurements.
   *
   * Everything this method still owns is the part that must not change:
   *
   * - A **blank** line is skipped silently (not reported as a parse failure). The
   *   old code decided this with `line.trim() === ""`, and `trim()` is what makes
   *   `\r\n` work, so the test is kept verbatim rather than replaced by "length
   *   is zero" — a whitespace-only line is skipped the same as an empty one.
   * - An **unparsable** line is handed to `onLog` as-is and the loop continues,
   *   so one bad frame does not cost the frames queued behind it.
   * - `#dispatch` is async and nothing awaits it. A rejection must not escape as
   *   an unhandled one: this process is shared, so its default fate (terminate)
   *   would end every conversation it serves over one frame.
   */
  #consume(chunk: string): void {
    splitFrames(this.#frames, chunk, {
      onFrame: (frame) => {
        void this.#dispatch(frame).catch((error: unknown) => {
          this.#processHandlers.onLog(
            `dispatching a bridge frame failed: ${toError(error, "dispatch failed").message}`,
          );
        });
      },
      onMalformed: (line) => this.#processHandlers.onLog(line),
    });
  }

  /**
   * Route one bridge frame to the session that owns it.
   *
   * The bridge names a producing session on every notification that has one, and
   * that id is the *child's* for a subagent — {@link #rootOf} walks up to the
   * conversation the user is looking at. A frame whose owner cannot be found is
   * reported and dropped: it belongs to a session this process does not serve
   * (a stale child, or one whose close raced the frame), and guessing an owner
   * would put one conversation's events on another's timeline.
   *
   * Frames without a session id are process-level: an `initialize` reply, or any
   * other JSON-RPC response, is matched to its pending request by id.
   */
  async #dispatch(frame: Record<string, unknown>): Promise<void> {
    const method = typeof frame.method === "string" ? frame.method : undefined;
    const id = frame.id;
    const params = (frame.params ?? {}) as {
      sessionId?: unknown;
      status?: unknown;
      [key: string]: unknown;
    };
    const producer = typeof params.sessionId === "string" ? params.sessionId : undefined;

    if (method === "paseo/output-error") {
      const owner = producer === undefined ? undefined : this.#rootOf(producer);
      const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
      const message = typeof params.message === "string" ? params.message : "bridge output incomplete";
      if (producer && !handlers && this.#childParent.has(producer)) {
        this.#holdOrphan(producer, method, { kind: "output-error", message });
      } else if (producer && handlers?.onOutputError) {
        this.#deliverLive(producer, "output-error", () => handlers.onOutputError?.(message, producer));
      } else {
        this.#processHandlers.onLog(`incomplete output for ${producer ?? "unknown session"}: ${message}`);
      }
      return;
    }

    if (method === "paseo/question-cancelled") {
      if (typeof params.requestId !== "string") return;
      const pending = this.#questionRequests.get(params.requestId);
      if (pending && pending.sessionId === producer) {
        this.#questionRequests.delete(params.requestId);
        pending.controller.abort();
      }
      return;
    }

    if (method === "paseo/permission-cancelled") {
      const pending = this.#approvalRequests.get(String(params.requestId));
      if (pending && pending.sessionId === producer) {
        (pending.controller.signal as DshApprovalSignal).approvalTimedOut = params.timedOut === true;
        pending.controller.abort();
      }
      return;
    }
    if (method === "paseo/permission" && id !== undefined) {
      const requestId = params.requestId;
      const handlers = producer === undefined ? undefined : this.#sessionHandlers.get(producer);
      // Root only: the host's child permission channel cannot display a card.
      if (!handlers?.onPermission || typeof requestId !== "string" || !requestId
        || typeof params.toolName !== "string" || !params.toolName
        || this.#approvalRequests.has(requestId)) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: "invalid or unowned tool approval request" } });
        return;
      }
      const controller = new AbortController();
      this.#approvalRequests.set(requestId, { sessionId: producer as string, controller });
      try {
        const answer = await handlers.onPermission(params as unknown as DshApprovalRequest, producer as string, controller.signal);
        if (controller.signal.aborted) throw new Error(
          (controller.signal as DshApprovalSignal).approvalTimedOut ? "Tool approval timed out" : "Tool approval cancelled",
        );
        this.#send({ jsonrpc: "2.0", id, result: answer });
      } catch (error) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: toError(error, "tool approval failed").message } });
      } finally {
        this.#approvalRequests.delete(requestId);
      }
      return;
    }

    if (method === "session.child-opened") {
      // Registered before anything else: the parent edge is what makes the
      // child's own frames routable.
      //
      // This writer **overwrites**, deliberately, and that is the opposite of what
      // `subagents()` does to the same map. The asymmetry is not an oversight; the
      // two record different things:
      //
      // - `subagents()` records DSH's durable topology: `child -> parent` from the
      //   stored headers, which does not change.
      // - This notice records a **live delivery route**: which conversation the
      //   child's frames must currently be shown in.
      //
      // They diverge for a native child observed under two Paseo agents. The bridge
      // announces the same native id under whichever root is prompting — it sends
      // `{ sessionId: "child-A", parentSessionId: <current root> }`
      // (`harness/fake-dsh-bridge.mjs:367`, one notice per root) — because one DSH
      // child session can be reached from more than one conversation. Keeping the
      // first edge would route the second root's frames into the first root's
      // timeline, and its own `child-opened` would never open a child view: a
      // measured regression, not a hypothetical one (`harness/subagent-check.cjs`
      // asserts distinct root-scoped ids for this exact case). Durable topology
      // losing to a live route is the correct precedence: the live notice is what
      // knows where output belongs *now*.
      //
      // A real re-target is still worth a line, because it is the one case where a
      // frame can move between conversations, and "why did this child's output
      // appear over there" should be answerable from the log.
      const parent = typeof params.parentSessionId === "string" ? params.parentSessionId : undefined;
      if (producer !== undefined && parent !== undefined && producer !== "") {
        const known = this.#childParent.get(producer);
        if (known !== undefined && known !== parent) {
          this.#processHandlers.onLog(
            `session.child-opened re-targets ${producer} from ${known} to ${parent}`
              + " (a native child reached from another conversation)",
          );
        }
        this.#childParent.set(producer, parent);
      }
    }

    if (method === "paseo/question" && id !== undefined) {
      const owner = producer === undefined ? undefined : this.#rootOf(producer);
      const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
      if (owner === undefined || producer === undefined || !handlers) {
        this.#reportUnroutable(method, producer);
        // The bridge is blocked awaiting this answer. Failing the request is what
        // lets the model's question tool finish; silence would hang the turn.
        this.#send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: `no attached session for ${producer ?? "an unidentified session"}` },
        });
        return;
      }
      const requestId = String(id);
      if ((params.requestId !== undefined && params.requestId !== requestId) || this.#questionRequests.has(requestId)) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: "invalid or duplicate question request id" } });
        return;
      }
      const controller = new AbortController();
      const pending = { sessionId: producer, owner, controller };
      this.#questionRequests.set(requestId, pending);
      try {
        const request = params as unknown as DshQuestionRequest;
        const answer = await handlers.onQuestion(
          {
            callId: request.callId ?? null,
            timed: request.timed === true,
            questions: request.questions ?? [],
            ...(typeof request.sessionId === "string" ? { sessionId: request.sessionId } : {}),
          },
          producer,
          controller.signal,
        );
        if (this.#questionRequests.get(requestId) !== pending) return;
        if (controller.signal.aborted) throw new Error("question session closed");
        this.#send({ jsonrpc: "2.0", id, result: answer });
      } catch (error) {
        if (this.#questionRequests.get(requestId) !== pending) return;
        this.#send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: toError(error, "question cancelled").message },
        });
      } finally {
        if (this.#questionRequests.get(requestId) === pending) this.#questionRequests.delete(requestId);
      }
      return;
    }

    if (method === "session.event") {
      const owner = producer === undefined ? undefined : this.#rootOf(producer);
      const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
      if (handlers === undefined) {
        this.#holdOrphan(producer, method, { kind: "event", params: params as Record<string, unknown> });
        return;
      }
      this.#deliverLive(producer, "event", () => handlers.onEvent(frame.params as DshSessionEvent));
      return;
    }
    if (method === "session.status") {
      const owner = producer === undefined ? undefined : this.#rootOf(producer);
      const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
      if (handlers === undefined) {
        this.#holdOrphan(producer, method, { kind: "status", params: params as Record<string, unknown> });
        return;
      }
      this.#deliverLive(producer, "status", () =>
        handlers.onStatus(typeof params.status === "string" ? params.status : "unknown", producer ?? ""));
      return;
    }
    if (method === "session.child-opened") {
      const owner = producer === undefined ? undefined : this.#rootOf(producer);
      const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
      // The notice is held, not dropped, when its own parent chain does not reach
      // an attached session yet: a grandchild can be announced before the child
      // that parents it, and the session cannot open a view for a notice it never
      // receives. The edge above is already recorded, so this only delays delivery
      // — it never loses it, and it resolves as soon as an ancestor is announced.
      if (handlers === undefined || producer === undefined) {
        this.#holdOrphan(producer, method, {
          kind: "child-opened",
          params: params as Record<string, unknown>,
        });
        return;
      }
      this.#deliverLive(producer, "child-opened", () =>
        handlers.onChildOpened?.(params as unknown as DshChildOpened));
      // This edge may have made a grandchild's held frames routable: a deeper
      // descendant can be announced before the child that parents it, and its
      // frames wait in `#orphanFrames` until the chain reaches an attached
      // session. Replayed after the notice, so the child view exists first.
      this.#replayOrphans();
      return;
    }
    if (method === "assistant.stream") {
      // The upstream live-stream channel. This fork's bridge sends
      // `paseo/assistant-delta` on `session.event` instead (see
      // `DshProcessHandlers.onAssistantStream`), so a frame arriving here means
      // the bridge and the plugin disagree about which channel is live. Say so
      // once per process rather than dropping it: silently discarding the whole
      // answer stream is exactly the failure mode this repo keeps re-finding.
      const params = frame.params as { frame?: DshAssistantFrame } | undefined;
      if (this.#options.onAssistantStream !== undefined) {
        if (params?.frame !== undefined) this.#options.onAssistantStream(params.frame);
        return;
      }
      if (!this.#warnedAssistantStream) {
        this.#warnedAssistantStream = true;
        this.#options.onLog(
          "bridge sent `assistant.stream` but this plugin reads live text from " +
            "`paseo/assistant-delta`; the live stream from this bridge will not render " +
            "(mismatched bridge/plugin builds)",
        );
      }
      return;
    }
    if (method === "paseo/settings/changed") {
      // Process-level, like stderr: DSH's settings belong to the profile, and
      // one child serves every session of the connection. The frame only names
      // the namespace that moved; the provider re-reads the authoritative value
      // and republishes `session.config` for every open conversation.
      const changed = params as { ns?: unknown };
      if (typeof changed.ns === "string" && changed.ns !== "") {
        this.#processHandlers.onSettingsChanged?.(changed.ns);
      }
      return;
    }
    if (method !== undefined) {
      if (id !== undefined) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported ${method}` } });
      }
      return;
    }

    if (id !== undefined && typeof id === "number") {
      const entry = this.#pending.get(id) ?? this.#lateCloses.get(id);
      if (entry === undefined) return;
      const hasResult = Object.hasOwn(frame, "result");
      const error = frame.error;
      let failure: Error | undefined;
      if (frame.jsonrpc !== "2.0" || hasResult === Object.hasOwn(frame, "error") || this.#writeQueue.has(id)) {
        failure = new Error(`malformed bridge response for request ${id}`);
      } else if (!hasResult) {
        failure = error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
          && "code" in error && Number.isInteger(error.code)
          ? new Error(error.message)
          : new Error(`malformed bridge error response for request ${id}`);
      }
      this.#pending.delete(id);
      this.#lateCloses.delete(id);
      this.#dequeue(id);
      if (failure !== undefined) entry.reject(failure);
      else entry.resolve(frame.result);
      this.#resumeCloses();
    }
  }

  /**
   * Report one frame that arrived for a session nothing here serves.
   *
   * Dropped, never guessed: attaching it to whichever session happens to be
   * around would show one conversation's output inside another. Logged because a
   * silent drop is the failure mode this repo keeps re-learning — the user sees
   * "the agent went quiet" with nothing to explain it.
   */
  #reportUnroutable(method: string, sessionId: string | undefined): void {
    this.#processHandlers.onLog(
      `dropped ${method} for unknown session ${sessionId ?? "(none)"}; it belongs to no attached session`,
    );
  }

  /**
   * Hold one frame whose producing session has no resolvable owner yet.
   *
   * The bridge does not order an ancestor's `session.child-opened` before a
   * descendant's frames (see {@link OrphanFrame}), so "no owner" here is often
   * "not yet" rather than "never". Holding is what keeps a grandchild's earliest
   * message and its terminal `turn/end` from being lost to a reorder.
   *
   * A frame with no producing session id, or a producing session that is
   * genuinely not this process's, has nothing to wait for: it is reported and
   * dropped on the spot, exactly as before.
   *
   * @param producer - the session that produced the frame, from `params.sessionId`.
   * @param method - the frame method, for the log line.
   * @param frame - the held payload.
   */
  #holdOrphan(producer: string | undefined, method: string, frame: OrphanFrame): void {
    if (producer === undefined || producer === "") {
      this.#reportUnroutable(method, producer);
      return;
    }
    let bucket = this.#orphanFrames.get(producer);
    if (bucket === undefined) {
      bucket = { frames: [], since: Date.now() };
      this.#orphanFrames.set(producer, bucket);
      // One timer per producing session: a lineage that never resolves must not
      // buffer forever, and the frame is still reported when it gives up.
      const timer = setTimeout(() => {
        this.#orphanTimers.delete(producer);
        // Re-check the lineage before giving up. Both things that create a parent
        // edge arrive asynchronously relative to `session.open` — a
        // `session.child-opened` notice, and `subagents()` which runs *after* the
        // open — so a bucket can become routable a few milliseconds after its TTL
        // fired. Dropping it there would lose exactly the output this buffer
        // exists to keep, while a replay costs one `#rootOf` walk.
        this.#replayOrphans();
        const held = this.#orphanFrames.get(producer);
        if (held === undefined) return;
        this.#orphanFrames.delete(producer);
        this.#processHandlers.onLog(
          `dropped ${held.frames.length} frame(s) for unknown session ${producer}; `
            + "no ancestor announced it within the hold window",
        );
      }, ORPHAN_FRAME_TTL_MS);
      timer.unref?.();
      this.#orphanTimers.set(producer, timer);
    }
    if (bucket.frames.length >= ORPHAN_FRAME_LIMIT) {
      // Discard the bucket WHOLE rather than evicting its oldest frames. An
      // oldest-first eviction tears one turn's frames apart — a `turn/end`
      // survives while its `turn/start` is gone, or the reverse — which leaves
      // the session in a state nothing will ever close, and that is worse than
      // having no frames at all. A bucket this deep has a lineage that will not
      // resolve in practice, so it is reported loudly and dropped.
      this.#orphanFrames.delete(producer);
      const timer = this.#orphanTimers.get(producer);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#orphanTimers.delete(producer);
      }
      this.#processHandlers.onLog(
        `orphan buffer overflow for ${producer}: discarding all ${bucket.frames.length} held frame(s) `
          + `at the ${ORPHAN_FRAME_LIMIT}-frame bound instead of losing only the oldest`,
      );
      return;
    }
    bucket.frames.push(frame);
  }

  /**
   * Deliver every held frame whose lineage now resolves.
   *
   * Called after each `session.child-opened`, because that is the only frame that
   * creates a parent edge — and a single notice can resolve a whole chain of held
   * descendants at once. Resolution is re-evaluated per frame, so a chain that
   * only becomes complete after several notices drains progressively.
   *
   * Order is preserved per producing session: frames are replayed in arrival
   * order, which is what the child view's timeline needs. A held `child-opened`
   * is replayed through the same path as a live one, which is what makes its
   * parent edge and its delivery consistent — and can itself unblock the next
   * level, so the loop repeats until nothing more resolves.
   */
  #replayOrphans(): void {
    if (this.#orphanFrames.size === 0) return;
    // A notice resolved at one level can make a deeper one resolvable, so keep
    // sweeping until a pass delivers nothing. Bounded by the buffer's own size:
    // every pass that makes progress removes at least one bucket.
    let delivered = true;
    while (delivered && this.#orphanFrames.size > 0) {
      delivered = false;
      for (const [producer, bucket] of [...this.#orphanFrames]) {
        const owner = this.#rootOf(producer);
        const handlers = owner === undefined ? undefined : this.#sessionHandlers.get(owner);
        if (handlers === undefined) continue;
        const timer = this.#orphanTimers.get(producer);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.#orphanTimers.delete(producer);
        }
        this.#orphanFrames.delete(producer);
        delivered = true;
        this.#processHandlers.onLog(
          `replaying ${bucket.frames.length} held frame(s) for ${producer} after its lineage resolved`,
        );
        for (const held of bucket.frames) {
          try {
            if (held.kind === "event") {
              handlers.onEvent(held.params as unknown as DshSessionEvent);
            } else if (held.kind === "status") {
              handlers.onStatus(
                typeof held.params["status"] === "string" ? held.params["status"] : "unknown",
                producer,
              );
            } else if (held.kind === "output-error") {
              if (handlers.onOutputError) handlers.onOutputError(held.message, producer);
              else this.#processHandlers.onLog(`incomplete output for ${producer}: ${held.message}`);
            } else {
              handlers.onChildOpened?.(held.params as unknown as DshChildOpened);
            }
          } catch (error) {
            this.#processHandlers.onLog(
              `replaying a held ${held.kind} for ${producer} failed: ${toError(error, "replay failed").message}`,
            );
          }
        }
      }
    }
  }

  /**
   * Deliver one live frame to a session's handler without letting it take the
   * process down.
   *
   * The replay path has always wrapped its handler calls, but the live path did
   * not — and the live path is the dangerous one. `#consume` calls `#dispatch`
   * with `void`, `#dispatch` is `async`, and a synchronous throw from a handler
   * becomes an **unhandled rejection**, whose Node default is to terminate the
   * process. One conversation's bad frame would then kill every other
   * conversation sharing this child, which is exactly the failure mode the
   * one-process-many-sessions design must not have.
   *
   * The exception is not swallowed: it is logged with the producing session, so a
   * session whose handler keeps failing is diagnosable instead of looking like a
   * bridge that stopped sending.
   *
   * @param producer - the producing session, for the log line.
   * @param kind - which delivery path threw, for the log line.
   * @param deliver - the call to make; its throw is contained.
   */
  #deliverLive(producer: string | undefined, kind: string, deliver: () => unknown): void {
    try {
      const result = deliver();
      // The declared handler shapes are synchronous, but a handler is free to be
      // an `async` function assigned to a `void`-returning slot — and a rejection
      // from that promise is unhandled too. Contain it on the same path.
      if (typeof (result as { then?: unknown } | undefined)?.then === "function") {
        void (result as Promise<unknown>).catch((error: unknown) => {
          this.#processHandlers.onLog(
            `delivering a live ${kind} for ${producer ?? "(none)"} rejected: `
              + `${toError(error, "handler rejected").message}`,
          );
        });
      }
    } catch (error) {
      this.#processHandlers.onLog(
        `delivering a live ${kind} for ${producer ?? "(none)"} failed: `
          + `${toError(error, "handler failed").message}`,
      );
    }
  }

  #failAll(error: Error): void {
    // The write surface is gone with the requests that would have used it: a
    // queued frame has nobody left to deliver it to, and holding the queue would
    // keep its bytes alive for the life of the object.
    this.#clearOutbound();
    const entries = [...this.#pending.values(), ...this.#lateCloses.values()];
    this.#pending.clear();
    this.#lateCloses.clear();
    const failure = Object.assign(new Error(error.message, { cause: error }), { delivery: "unknown" });
    for (const entry of entries) entry.reject(failure);
  }
}
