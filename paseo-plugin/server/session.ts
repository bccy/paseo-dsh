/**
 * One Paseo agent session backed by one `dsh --profile paseo` process.
 *
 * The session translates between Paseo's provider vocabulary (models, modes,
 * thinking options, permission cards) and the bridge's JSON-RPC surface.
 *
 * @module dsh-paseo/server/session
 */
import { randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type {
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderContent,
  ProviderEvent,
  ProviderMetric,
  ProviderMode,
  ProviderModel,
  ProviderOptionControl,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderPrompt,
  ProviderThinkingOption,
  ProviderTimelineItem,
  ProviderToolPolicy,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type { DshCommand, JsonValue } from "./dsh-process";
import { goalCommandArguments, type GoalAction } from "../shared/goal";
import {
  DshProcess,
  type DshActivity,
  type DshAnswer,
  type DshChildOpened,
  type DshCurrentTask,
  type DshGoal,
  type DshJobStop,
  type DshJobs,
  type DshTeam,
  type DshMcpServer,
  type DshPermissionPreset,
  type DshProcessHandlers,
  type DshSessionHandlers,
  type DshQuestion,
  type DshQuestionRequest,
  type DshApprovalRequest,
  type DshApprovalAnswer,
  type DshApprovalSignal,
  type DshRevertResult,
  type DshRoute,
  type DshSettingsList,
  type DshSettingsToggle,
  type DshUsage,
} from "./dsh-process";
import { paseoIdentityFromEnv } from "./identity-env";
import { ASSISTANT_DELTA_EVENT, TimelineBuilder, mcpIdentityForTool } from "./timeline";
import { isGoalRoundSource } from "./activity-timeline";
import { createGoalNotificationObserver, type PluginNotificationsDispatcher } from "./notifications";
import { assistantStreamFirstTokenTime } from "./first-token";
import {
  buildSessionMetrics,
  DshTurnMeter,
  type MeasuredTokens,
} from "./metrics";
import {
  extractAssistantUsageRecord,
  isSafeNonNegInt,
  isValidUsageRecord,
  streamHasFinishChunk,
  TokenUsageFold,
  usageBucketsFromRecord,
  usageStepKeyOf,
  validUsageOutputTokens,
} from "../shared/token-usage";
import {
  extractSubagentTelemetryFromEvents,
  formatSubagentModel,
  isSubagentToolName,
  mapSubagentStopReason,
  selectedSubagentPreset,
  subagentMetadataFromItemMetadata,
  type DshSubagentMetadata,
  type SubagentMode,
  type SubagentStatus,
  type SubagentTelemetry,
} from "../shared/subagent-card";

/**
 * The two option keys this provider owns: Paseo's composer reads them under
 * these names from `providerOptions` and sends them back in `providerOptions`
 * on a change. Neither is an override this plugin synthesises — both mirror
 * what DSH itself reports — which is why {@link DshSession.configure} treats a
 * `null` request (the host's "back to the provider default") as a no-op.
 */
export const OPTION_PRESET = "preset";
export const OPTION_PERMISSION = "permission";

/**
 * Prefix of the option key a DSH-discovered switch carries.
 *
 * The key must be stable across sessions and recomputable from the item (Paseo
 * persists the last value per agent and re-sends it on open), and it must not
 * collide with the two options this provider owns (`preset`, `permission`) —
 * hence a namespace prefix plus the entry id and field path.
 */
export const DSH_SETTINGS_ID_PREFIX = "dsh:";

/**
 * The composer id of one DSH-discovered switch, e.g. `dsh:dsh-unrestricted:enabled`.
 *
 * @param item - one item from the bridge's `paseo/settings/list`.
 * @returns the option key the composer shows and sends back.
 */
export function dshSettingId(item: Pick<DshSettingsToggle, "ns" | "field">): string {
  return `${DSH_SETTINGS_ID_PREFIX}${item.ns}:${item.field.path.join(".")}`;
}

/**
 * The two wire values the composer's select row uses for one DSH switch.
 *
 * The bridge contract stays boolean (`paseo/settings/set` takes a boolean and
 * `DshSettingsToggle.field.value` is one), but a Paseo `toggle` control has no
 * way to give a gesture a name or a state on the desktop toolbar: it draws the
 * toggle as an icon-only button, and `getFeatureIconColor` returns the muted
 * color for a feature id it does not know, so the button carries neither text
 * nor state. The same switch projected as a `select` renders as the
 * "icon + selected text" control the permission/mode menus use, which is what
 * makes the value visible. These strings are that control's option ids; they
 * never reach the bridge.
 */
export type DshSettingSelectValue = "on" | "off";

/** Project one boolean switch state to the composer's select value. */
export function dshSettingSelectValue(value: boolean): DshSettingSelectValue {
  return value ? "on" : "off";
}

/**
 * Normalise one value Paseo sent back for a DSH switch.
 *
 * Two shapes are legitimate: the select value this projection publishes
 * (`"on"` / `"off"`), and a boolean from an agent persisted before the switch
 * became a select — Paseo re-sends the value it last saw, and that memory can
 * predate the upgrade. Everything else is a protocol bug and must not be
 * coerced (`Boolean("off")` is `true`, which would silently turn the switch on).
 *
 * @param value - `providerOptions[id]` from `session.open`/`session.configure`.
 * @returns the boolean, or `undefined` when the value is not one of the two shapes.
 */
export function dshSettingBooleanValue(value: unknown): boolean | undefined {
  if (value === "on") return true;
  if (value === "off") return false;
  if (typeof value === "boolean") return value;
  return undefined;
}

/**
 * The label a composer row shows for one DSH-discovered switch.
 *
 * DSH's plugin inventory reports the plugin's display name as a language
 * dictionary (`{en: "Unrestricted mode", zh: "破限模式"}`), and the bridge passes
 * it through untouched. Resolving here — not in the bridge — is what keeps one
 * menu from mixing languages: this process's `LOCALE` is the same one that
 * renders every other composer string, while the bridge process's environment is
 * merged when the first session opens and can differ from the daemon's.
 *
 * Falls back to the module specifier, then the namespace, when the plugin ships
 * no usable title (a bare `base+bridge` profile still gets a row).
 *
 * @param item - one item from the bridge's `paseo/settings/list`.
 * @returns the non-empty display label.
 */
export function dshSettingLabel(
  item: Pick<DshSettingsToggle, "ns" | "moduleName" | "title">,
): string {
  const usable = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  const dictionary = item.title;
  if (dictionary !== undefined && dictionary !== null && typeof dictionary === "object") {
    // DSH ships `en` plus one file per language; the Chinese file is `zh`. A
    // deployment could also use a regional id, so accept those before giving up.
    const preferred = LOCALE === "zh-CN" ? ["zh", "zh-CN", "zh-Hans"] : ["en"];
    for (const language of preferred) {
      const title = usable(dictionary[language]);
      if (title !== undefined) return title;
    }
    for (const value of Object.values(dictionary)) {
      const title = usable(value);
      if (title !== undefined) return title;
    }
  }
  const moduleName = usable(item.moduleName);
  if (moduleName !== undefined) return moduleName;
  return item.ns;
}

/**
 * Short stem of a switch's display name for compact toolbar/menu option copy:
 * strips a trailing 「模式」 / `mode` suffix so 「破限模式」 + 「开启」 reads
 * 「破限开启」 (and `Unrestricted mode` + `On` reads `Unrestricted On`) rather
 * than a verbose `破限模式：开启` on Paseo 0.20's compact toolbar.
 */
function compactSwitchStem(switchLabel: string): string {
  const trimmed = switchLabel.trim();
  if (trimmed === "") return "";
  if (LOCALE === "zh-CN") {
    const stripped = trimmed.replace(/模式$/, "").trim();
    return stripped !== "" ? stripped : trimmed;
  }
  const stripped = trimmed.replace(/\s+mode$/i, "").trim();
  return stripped !== "" ? stripped : trimmed;
}

/**
 * One select option's label: `<stem>开启` / `<stem>关闭` (`<stem> On` /
 * `<stem> Off` in English), or the bare localized on/off word when no switch
 * name is given.
 *
 * Paseo 0.20's composer toolbar renders a select trigger using only the
 * selected choice's `label` (without `control.label`), and the dropdown menu
 * lists only the choice labels with no title header. Keeping the option copy
 * compact (`破限开启` / `破限关闭`) keeps both the toolbar button and the
 * dropdown self-explanatory without repeating 「模式：」.
 *
 * @param value - the option's boolean state.
 * @param switchLabel - localized display name of the switch (from {@link dshSettingLabel}).
 * @returns the localized option label.
 */
export function dshSettingOptionLabel(value: boolean, switchLabel?: string): string {
  const copy = UI.settings.dshToggle;
  const state = value ? copy.on : copy.off;
  const stem = switchLabel === undefined ? "" : compactSwitchStem(switchLabel);
  if (stem === "") return state;
  return LOCALE === "zh-CN" ? `${stem}${state}` : `${stem} ${state}`;
}

/**
 * The user-facing line for one expected DSH write failure.
 *
 * The bridge returns expected refusals as values (`{ok:false,error:{code}}`) so
 * each one can be worded differently — a switch that another writer just moved
 * is a retry, a switch that no longer exists is gone, and a profile without a
 * settings service cannot be written at all. `failed` keeps the bridge's own
 * message appended: it names the technical cause, and rewriting it here would
 * drift from the half that actually knows what failed.
 *
 * @param code - `error.code` from `DshSettingsSetResult`.
 * @param message - `error.message` from the bridge.
 * @returns the composer-visible failure text.
 */
export function dshSettingFailureCopy(code: string, message: string): string {
  const errors = UI.settings.dshToggle.errors;
  if (code === "conflict") return errors.conflict;
  if (code === "not_found") return errors.not_found;
  if (code === "settings_unavailable") return errors.settings_unavailable;
  return `${errors.failed} ${message}`;
}

/**
 * The durable event time as the provider timestamp for a replayed row.
 *
 * Paseo stamps each `timeline.item` with its own arrival time when the provider
 * omits `timestamp` — correct while live, catastrophic for a replay: every
 * historical row would be stamped at reopen time. The client derives each
 * turn's "worked for" duration from its rows' timestamps (last item minus the
 * turn's user message), so a reload/rewind reopen collapsed every earlier
 * turn's displayed duration to 0. The stored DSH event time is the only source
 * that survives.
 */
function replayTimestamp(event: { time?: unknown }): string | undefined {
  return typeof event.time === "number" && Number.isFinite(event.time)
    ? new Date(event.time).toISOString()
    : undefined;
}

/**
 * The Paseo turn id a replayed DSH turn is announced under.
 *
 * Paseo derives each row's grouping from the turn id its provider stamped while
 * the row was emitted, so a replay has to announce the stored `turn/start` /
 * `turn/end` bracket as `session.turn` — otherwise every restored row comes back
 * with no turn at all and the client falls back to "each user message starts a
 * turn", which cannot recover a prompt DSH split across several rows.
 *
 * The id is namespaced `turn:history:` and derived only from DSH's own turn
 * number, so it is stable across reopens (the same log always produces the same
 * ids) and can never collide with a live turn id (`turn:${clientMessageId}` /
 * `turn:${Date.now()}`). The seed covers a log whose `turn` field is missing or
 * malformed — an unreadable turn number must not collapse two turns into one id.
 */
function historyTurnId(turn: unknown, seed: number): string {
  if (typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0) {
    return `turn:history:${turn}`;
  }
  return `turn:history:seq:${seed}`;
}
import {
  LOCALE,
  UI,
  commandCopy,
  dshPendingFailedDescription,
  dshSettingFailureLine,
  dshSettingUnexpectedValueMessage,
  hasBuiltinMenuCopy,
  permissionLabel,
  presetLabel,
  skillDescription,
} from "./locale";
import { MenuTranslations } from "./menu-translations";
import { dshHome } from "./bootstrap";

/**
 * One translation cache per `$DSH_HOME` for the whole plugin process, so every
 * session reads the same lines and two sessions opening together translate a
 * new skill once (`MenuTranslations` serializes its batches).
 */
const menuTranslationsByHome = new Map<string, MenuTranslations>();

function menuTranslationsFor(home: string): MenuTranslations {
  let translations = menuTranslationsByHome.get(home);
  if (translations === undefined) {
    translations = new MenuTranslations({
      home,
      locale: LOCALE,
      builtin: hasBuiltinMenuCopy,
      log: (line) => process.stderr.write(`[dsh-paseo] ${line}\n`),
    });
    menuTranslationsByHome.set(home, translations);
  }
  return translations;
}

/**
 * Suffix on a composer preset option the registry reported as unusable.
 *
 * A preset whose plugins failed to mount is still listed by the registry, so it
 * would otherwise be offered as a working choice. Selecting it is refused (the
 * bridge throws on `broken`), and without this mark the only feedback would be
 * the pick snapping back. The mark is localized next to the label it decorates:
 * `presetLabel` returns DSH's own wording in the active locale, so an English
 * label must not gain a Chinese suffix.
 *
 * It lives here rather than in `locale.ts` because that table's `settings` block
 * holds whole strings, not per-option decorators.
 */
const PRESET_UNAVAILABLE_MARK = LOCALE === "zh-CN" ? "（不可用）" : " (unavailable)";

/** Whether DSH refused a preset change because the session already started and locked its preset. */
function isPresetLockedMessage(message: string): boolean {
  return /agent-preset\/locked/i.test(message) || /already started/i.test(message);
}

/**
 * Modes Paseo offers in the composer. `plan` drives DSH's plan-mode service.
 *
 * The ids are wire values and stay stable across locales; only the label and
 * description are localized.
 */
export function modes(): ProviderMode[] {
  return UI.modes.map((mode) => ({
    id: mode.id,
    label: mode.label,
    description: mode.description,
    icon: mode.id === "plan" ? "ShieldEllipsis" : "Shield",
    colorTier: mode.id === "plan" ? "planning" : "moderate",
    // Paseo 0.20+ MCP mode-ceiling checks read `permissionTier` directly instead of guessing from display color.
    permissionTier: mode.id === "plan" ? "planning" : "moderate",
  }));
}

/** Bounded cap on child notices held until the root is ready or their parent appears. */
const CHILD_BUFFER_LIMIT = 2000;

/**
 * Total budget for best-effort child history telemetry reads during root
 * `replayHistory()`, only spent when the parent log actually has correlated
 * `subagent` / `subagent_fork` tool calls.
 */
const SUBAGENT_TELEMETRY_REPLAY_BUDGET_MS = 1_500;
const SUBAGENT_TELEMETRY_REPLAY_CONCURRENCY = 4;
const CHILD_PREFETCH_BYTES = 8 * 1024 * 1024;
type ChildHistory = Awaited<ReturnType<DshProcess["history"]>>;
type PendingChildFrame =
  | { kind: "event"; sessionId: string; event: { type: string; [key: string]: unknown } }
  | { kind: "status"; sessionId: string; status: string }
  | { kind: "output-error"; sessionId: string; message: string };

const ADMISSION_LIMIT = 512;
const ADMISSION_BYTES = 8 * 1024 * 1024;
const ADMISSION_DECODE_BYTES = 2 * ADMISSION_BYTES;
const ADMISSION_CONTROL_BYTES = 256 * 1024;

interface PromptAdmission {
  turnId: string;
  pending: number;
  events: (ProviderEvent | Buffer)[];
  bytes: number;
  decodedBytes: number;
  rows: number;
  ended: boolean;
  controlsFull?: boolean;
}

function questionCancellation(signal?: AbortSignal): Error {
  const reason = signal && "reason" in signal ? signal.reason : undefined;
  return reason instanceof Error ? reason : new Error("question cancelled");
}

/**
 * Held events for one label-less child before it is opened without a title.
 *
 * Paseo renders a child whose title never arrived as "加载中…" forever: children
 * have no configuration channel (`DshChildSession.configState` throws), so the
 * title carried by the single `session.opened` is the only one they can ever
 * have. A child's durable label lives in its own `subagent/descriptor`, so a
 * notice that arrives without one is held until that descriptor lands — but
 * only this long, because a provider that never sends one must still have its
 * earliest output delivered rather than dropped.
 */
const CHILD_LABEL_WAIT_EVENTS = 40;

/**
 * How long `interrupt()` waits for the bridge to acknowledge a cancel.
 *
 * Paseo's run ledger is event-driven: a replace first asks the provider to stop
 * the active run and only settles when it observes a live terminal event. Its
 * own wait for our ack is 2 s, while a bridge request defaults to 120 s — one
 * unanswered `session/cancel` used to hold the request open past that window and
 * the daemon refused the replace with "active run cancellation was not
 * acknowledged". 1.5 s leaves the daemon its 2 s settlement wait, and the
 * fallback below still settles the turn locally (the daemon's force-cancel is
 * the second net).
 */
const INTERRUPT_ACK_TIMEOUT_MS = 1_500;

/**
 * When to re-publish the occupancy snapshot polled during `open()`.
 *
 * The host subscribes to a provider session's events only at the end of its own
 * registration, so the first publish can land before there is anyone listening.
 * These delays straddle that chain instead of guessing a single moment. Each is a
 * cached re-emit, not a re-poll — see `DshSession.publishUsageAfterOpen`.
 *
 * - **0 ms** lands after this open's own emit. In practice it is almost always
 *   too early to be received; it is here so the replay path itself is exercised
 *   on every open rather than only when a later delay happens to fire.
 * - **250 ms** covers the ordinary case: the host's registration RPC round trips
 *   (usage read measured at 127 ms cold / 1-2 ms warm locally).
 * - **1000 ms** covers a loaded machine.
 * - **3000 ms** covers the case the user actually hits — a daemon cold start
 *   resuming several agents at once, where the host's registration chain carries
 *   two `persistSnapshot` disk writes plus a registry cold scan. That chain
 *   exceeding 1 s is real, not hypothetical.
 *
 * **This is a probabilistic mitigation, not a fix for the race.** Nothing in the
 * provider contract tells a plugin when the host has subscribed, so a
 * registration that takes longer than the last delay still drops every publish —
 * the readout then stays empty until the next turn re-publishes usage. Widening
 * the window buys reliability, it does not close the window. A real fix needs an
 * upstream contract (the host replaying `usage_updated`, or a subscription
 * signal); see `docs/FIELD-NOTES.md` on not pretending a mitigation is a cure.
 */
const USAGE_REPLAY_DELAYS_MS = [0, 250, 1000, 3000] as const;

export interface DshSessionOptions {
  goalNotifications?: Pick<PluginNotificationsDispatcher, "notifyDshGoal">;
  systemPrompt?: string;
  /**
   * Paseo's own name for this agent (`config.title` on the session open).
   *
   * DSH's title service titles sessions from human `user` messages only, and a
   * Paseo agent is started by a host envelope — so without forwarding this name
   * the DSH session list shows an unnamed conversation. It travels on the
   * session's `initialize` (see `DshProcess.attachSession`) and the bridge
   * writes it as the DSH session title.
   */
  title?: string;
  /** False when the host cannot display/respond to tool approval cards. */
  permission?: boolean;
  sessionId: string;
  /**
   * DSH's own session id. Equal to {@link sessionId} for a Paseo-created
   * session; different when a session is imported, where Paseo mints a new id
   * but DSH keeps the native one.
   */
  dshSessionId?: string;
  cwd: string;
  /**
   * The spawning session's `config.env`.
   *
   * Mostly a record of what the session asked for: the environment is applied
   * once at spawn (`DshProcessOptions.env`) and a later session joining a shared
   * child cannot change arbitrary keys (the provider reports that divergence —
   * `#warnEnvDiffers`). The exception is the three per-agent identity keys
   * (`PASEO_AGENT_ID` / `PASEO_AGENT_CWD` / `PASEO_WORKSPACE_ID`): they are
   * extracted here at open and sent to the bridge on `attachSession`, where they
   * become that session's `DSH_PASEO_*` shell facts (see `identity-env.ts`).
   */
  env: Record<string, string>;
  /**
   * Paseo's stable agent id for this session (from `config.env.PASEO_AGENT_ID`).
   *
   * Native child provider ids are scoped by it. A plugin reload mints a new
   * root provider session id for the *same* agent, while Paseo's
   * provider-subagent store keys rows by `parentAgentId + subagentId` and only
   * clears them on an agent reload — so scoping children by the root provider
   * id made every plugin reload replay the same children under fresh ids and
   * show each one twice. Scoping by the agent id keeps ids stable across
   * reloads, and two agents resuming the same native child still get distinct
   * ids (they also get distinct `parentAgentId`s, so neither row collides).
   */
  agentId?: string;
  /**
   * MCP servers Paseo attached to this session. Forwarded verbatim: the process
   * turns them into the `--patch` overlay DSH reads at boot, which is the only
   * point DSH accepts them.
   */
  mcpServers?: Readonly<Record<string, DshMcpServer>>;
  /** Exact MCP tool preapprovals negotiated via `permission.tool_policy`. */
  toolPolicy?: ProviderToolPolicy;
  route: DshRoute;
  mode: string;
  /**
   * The modes this connection advertises — the **single** capability source.
   *
   * `provider.ts` derives this list from the bridge's `planMode` and publishes
   * the very same array as the catalog's `defaults.modes`. The session must
   * report it back verbatim: building its own list from {@link modes} here was a
   * second source, so a profile that composes no plan-mode service hid Plan in
   * the composer and then advertised it again as `session.config.modes` after
   * open — a toggle the user could pick but never apply.
   */
  modes: readonly ProviderMode[];
  /** Models Paseo can switch to for this session, from the cached catalog. */
  models: ProviderModel[];
  /** Thinking options the catalog advertises. */
  thinkingOptions: ProviderThinkingOption[];
  /**
   * Whether Paseo negotiated `session.subsession` for this connection. When
   * false the host cannot accept a provider-owned child at all, so this session
   * must not emit any child opened/event (and must not fail the parent either).
   */
  subsession: boolean;
  /**
   * Whether Paseo negotiated `session.metrics` for this connection. When false
   * the session omits `session.metrics` events and `session.turn` `metrics` so
   * older hosts never reject them.
   */
  metrics?: boolean;
  /**
   * ID of the plugin that registered the provider; Paseo accepts this session's
   * plugin timeline items only under it. Defaults to `dsh-paseo`.
   */
  pluginId?: string;
  emit(event: ProviderEvent): void;
  log(line: string): void;
  /**
   * Take the process this session runs in.
   *
   * Every session of one connection shares a single long-lived `dsh` child (see
   * `#acquirePoolProcess` in `provider.ts`), so a session does not own a process and cannot spawn
   * one: it joins the shared one. The provider resolves it, spawning on the
   * first open and returning the same child afterwards; the returned process has
   * already completed `start()`.
   *
   * `reused` is what keeps subagent visibility honest across a reopen: `true`
   * means this session joined a child that was already serving conversations, so
   * a running native subagent in it is demonstrably alive even though the bridge
   * announced it to a *previous* provider session and will not announce it again.
   */
  acquireProcess?(): Promise<{ process: DshProcess; reused: boolean }>;
  /**
   * Give the process back, releasing this session's claim on it.
   *
   * The provider owns the reference count and the shutdown: the shared child must
   * never be shut down by one session leaving it, so a session never calls
   * `process.shutdown()`. When the last claim is released the provider retires the
   * child after a short grace period (Paseo's close-then-open lands inside it).
   */
  releaseProcess?(process: DshProcess): void;
}

/**
 * The durable creation label of a `subagent/descriptor` event, when it has one.
 *
 * This is the same field the bridge reads to title a child; reading it here too
 * is what lets a held notice open with a real title.
 */
function subagentLabel(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const label = data.label;
  return typeof label === "string" && label !== "" ? label : undefined;
}

/** The first durable creation label in a replayed child's own history. */
function labelFromHistory(
  events: Array<{ type: string; data?: unknown }>,
): string | undefined {
  for (const event of events) {
    if (event.type !== "subagent/descriptor") continue;
    const label = subagentLabel(event.data);
    if (label !== undefined) return label;
  }
  return undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** One log line naming what keeps a runtime alive, e.g. `job "npm test" (in child-1)`. */
function describeActivity(activity: DshActivity[]): string {
  return activity
    .map((entry) => {
      const items = (entry.items ?? []).map((item) => JSON.stringify(item.label ?? item.id)).join(", ");
      return `${entry.kind}${items === "" ? "" : ` ${items}`} (in ${entry.sessionId})`;
    })
    .join("; ");
}

/**
 * The `/name args` line a command runs as, and the line the transcript echoes.
 *
 * One builder for both, so the row the user reads is always the command that ran.
 */
function slashLine(name: string, args: string): string {
  return args.trim() === "" ? `/${name}` : `/${name} ${args}`;
}

/** Concatenate the text blocks of a DSH message's content. */
function textBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

/**
 * The text one user row carries for a DSH message's content blocks.
 *
 * {@link textBlocks} alone is not enough: a prompt may carry only an image
 * (Paseo sends pictures with no text at all), and a replay that skipped every
 * text-less message dropped the user's turn — and with it the row's revert
 * token — on each reopen. A block with no text is named by its kind instead, so
 * the row says what it was rather than nothing, and the live row is built by
 * this same function so a reopened conversation looks like the live one.
 *
 * Only the block *kind* is stated: the bytes cannot ride a Paseo user_message
 * row (the protocol has no attachment field), and a path here would put a
 * host-local path into the transcript.
 */
function messageRowText(content: unknown): string {
  const text = textBlocks(content);
  if (text.trim() !== "") return text;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "" || type === "text") continue;
    parts.push(`[${type}]`);
  }
  return parts.join(" ");
}

/**
 * Whether a prompt's DSH source kind is the human's own turn.
 *
 * `sourceKind` is the DSH `source.kind` of the user message the bridge appended
 * (`DshProcess.prompt`'s reply carries it). Paseo wraps everything it says on its
 * own behalf — a schedule fire, a notify-on-finish notice — in a
 * `<paseo-system>` envelope, and the bridge records those prompts under a
 * non-`user` kind so the transcript does not attribute the host's own notice to
 * the human (see `dsh-bridge/lib/paseo-system-envelope.js`). A live prompt of
 * such a kind therefore gets no user row: the host projects the prompt into an
 * `agent_message` / `heartbeat` row of its own. The replay answers a different
 * question and does emit the row — see {@link DshSession.replayHistory}.
 *
 * A missing kind (an older bridge) keeps the previous behaviour: treat the
 * prompt as the human's own and emit the row, rather than silently drop a real
 * turn.
 */
function isUserSource(sourceKind: string | undefined): boolean {
  return sourceKind === undefined || sourceKind === "user";
}

/**
 * Whether a replayed `user/message` becomes a timeline row, and whether that row
 * is the human's own.
 *
 * The replay and the live path answer different questions, so they cannot share
 * one predicate. Live, Paseo's own prompts get no row at all — the host projects
 * the envelope into an `agent_message` / `heartbeat` row of its own, and a
 * provider row as well would show the same prompt twice. Replay, the host runs
 * the identical projection over whatever `user_message` rows the provider
 * produces (`projectAgentMessages` in the host's `agent-messages/envelope.js`),
 * so emitting the row is exactly how a reopened session gets its
 * `agent_message` row back. Skipping it here dropped the instruction at the head
 * of every turn and left only the model's answer: the live timeline had
 * `tool_call name=agent_message` before a reload and none after it.
 *
 * `paseo` is therefore replayed as a row, and everything else DSH injects — a
 * skill catalog (`skill`), a runtime snapshot, a rewind marker (`paseo-rewind`,
 * whose surface replacement already withdrew the rows it names) — still is not.
 * A goal round (`goal`) is the one exception, and it is not a user row either:
 * both replay paths route it to the timeline builder instead, which draws the
 * same compact status row the live path emits (see `isGoalRoundSource`).
 *
 * @returns `"user"` for the human's own turn, `"paseo"` for a host envelope
 *   (both become rows; only the first carries a revert token — a live
 *   `agent_message` row has no rewind entry either), or `undefined` to skip.
 */
function replayRowSource(source: Record<string, unknown>): "user" | "paseo" | undefined {
  const kind = source.kind;
  // An absent kind is an older bridge that recorded no source: treat the prompt
  // as the human's own, the same rule {@link isUserSource} keeps for live rows.
  if (kind === undefined) return "user";
  if (kind === "user" || kind === "paseo") return kind;
  // `session_send_message` delivers cross-session messages as
  // `source: { kind: "agent-message", form: "relay" }`; replay them as host
  // envelopes (no user revert token) so non-subagent sessions do not lose them.
  if (kind === "agent-message" && source.form === "relay") return "paseo";
  return undefined;
}

/** Extract the executed model id from an `assistant/message` event payload. */
function assistantMessageModel(data: Record<string, unknown>): string | null {
  const message = isRecord(data.message) ? data.message : undefined;
  const source = isRecord(message?.source) ? message.source : undefined;
  if (typeof source?.model === "string" && source.model.trim().length > 0) {
    return source.model.trim();
  }
  if (typeof data.model === "string" && data.model.trim().length > 0) {
    return data.model.trim();
  }
  return null;
}

/** Read first-token timestamp from either bridge-preserved scalar or compact stream. */
function firstTokenTimestampOf(data: Record<string, unknown>): number | undefined {
  if (typeof data.firstTokenTime === "number" && Number.isFinite(data.firstTokenTime)) {
    return data.firstTokenTime;
  }
  return assistantStreamFirstTokenTime(data.stream);
}

/** Resolve Paseo's catalog id (`provider/model`) back into a DSH route. */
export function parseRoute(model: string | undefined, fallback: DshRoute): DshRoute {
  if (model === undefined || model === "") return fallback;
  const slash = model.indexOf("/");
  if (slash <= 0) return { ...fallback, model };
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

export class DshSession {
  readonly id: string;
  /** DSH's session id (see {@link DshSessionOptions.dshSessionId}). */
  readonly #dshSessionId: string;
  readonly #options: DshSessionOptions;
  readonly #goalObserver?: ReturnType<typeof createGoalNotificationObserver>;
  readonly #timeline = new TimelineBuilder({ warn: (line) => this.#options.log(line) });
  #process: DshProcess | undefined;
  #route: DshRoute;
  /** Advertised modes, verbatim from the catalog (see {@link DshSessionOptions.modes}). */
  readonly #modes: readonly ProviderMode[];
  /** Whether the advertised modes include plan; a plan request without it is refused. */
  readonly #planAdvertised: boolean;
  #mode: string;
  #thinkingOption: string | undefined;
  #turnId: string | null = null;
  #admission?: PromptAdmission;
  /**
   * Whether `session.turn started` has been emitted for the issued {@link #turnId}.
   *
   * The id is issued by {@link prompt} *before* the bridge starts the turn, so
   * "an id is set" and "the turn has started" are different facts. Per-turn
   * counters must reset when the turn actually starts (not when its id was
   * guessed), and a prompt that fails may only discard the id it issued when no
   * started event went out for it — otherwise the turn loses its terminal.
   */
  #turnStarted = false;
  /**
   * How DSH ended the turn that is currently open, from its own `turn/end`.
   *
   * The root's terminal `session.turn` is emitted when the agent goes idle, so
   * without this the state would be a guess — and the guess was always
   * `completed`. A turn the user stopped then reached Paseo as a *finished* one:
   * Paseo's `turn_completed` branch never resolves the pending permissions an
   * interruption abandons, and the UI cannot tell "stopped" from "done". The
   * state is read from DSH's reason instead, exactly as {@link DshChildSession}
   * already does for a subagent and as Paseo's own adapters report a canceled
   * turn. `null` means no `turn/end` has been seen for this turn, which is the
   * status-only ending the idle fallback still closes as `completed`.
   */
  #turnEndState: { state: "completed" | "canceled" | "failed"; error?: string } | null = null;
  #outputError?: string;
  #replaySeq = 0;
  /**
   * Whether this session joined a process that was already serving conversations
   * (what Paseo's refresh — close, then reopen with the same persistence — does)
   * instead of spawning one.
   *
   * A joined process never stopped: its running child agents kept running while
   * this provider session was closed, so a child's open turn is live evidence even
   * though the bridge announced that child to the *previous* provider session and
   * will not announce it again. A freshly spawned process keeps the old rule — a
   * child log that stops inside a turn with no live channel is a killed child and
   * closes as canceled (see `replaySubagents`).
   */
  #joinedLiveProcess = false;
  /**
   * Pending question cards keyed by permission id, remembering which session
   * (root or a native subagent child) asked so the resolution is attributed
   * back to the same session.
   */
  #pendingPermissions = new Map<string, {
    sessionId: string;
    resolve: (response: ProviderPermissionResponse) => void;
    cancel?: (reason: Error) => void;
    turnId?: string;
  }>();
  /**
   * Suffix counter for a card whose natural id is already pending in this session.
   *
   * Cards are keyed by id in {@link #pendingPermissions}, so a duplicate would
   * replace the earlier promise. The question/plan ids are derived from the DSH
   * request's tool-call id, which the bridge may omit, so two of them can derive
   * the same id; see {@link uniqueCardId}.
   */
  #cardSeq = 0;
  /** Native subagent child sessions, keyed by DSH's own child session id. */
  #children = new Map<string, DshChildSession>();
  /**
   * Every native child's direct parent, as learned from its `child-opened`.
   *
   * Separate from {@link #children} because it must exist *before* a view does:
   * a grandchild can be reported before the child that parents it, and resolving
   * its lineage needs the edges of notices still held in {@link #pendingOpened}.
   * Kept after a view is dropped, so a replayed frame for a known child still
   * resolves; bounded by the number of children this session has ever been told
   * about, which is what the bridge's own child table holds too.
   */
  readonly #childParents = new Map<string, string>();
  /** The same children, keyed by the root-scoped Paseo provider id they emit. */
  #childByProviderId = new Map<string, DshChildSession>();
  /** Measured child execution telemetry keyed by DSH child session id. */
  #childTelemetry = new Map<string, SubagentTelemetry>();
  #prefetchedChildren = new Map<string, ChildHistory>();
  /** Live subscribers for cross-turn `subagent` / `subagent_fork` card updates. */
  #subagentCardListeners = new Set<(cards: Record<string, DshSubagentMetadata>) => void>();
  /**
   * `callId -> root turnId` for `subagent` / `subagent_fork` rows emitted in the
   * currently active root turn.
   *
   * Paseo's `timeline-projection.js` merges `tool_call` updates in place ONLY
   * when `existing.turnId === entry.turnId`; a cross-turn re-emit duplicates the
   * row at the bottom of the timeline. Tracking the spawning turn here gates
   * live telemetry/settlement updates to same-turn refreshes only, while
   * cross-turn updates ride `#subagentCardListeners` (`dsh.subagent.live`).
   */
  #subagentCallTurns = new Map<string, string>();
  /**
   * True between the first streamed `paseo/assistant-delta` (`reasoning` or
   * `assistant_message`) of a step and that step's settlement
   * (`assistant/message`, `step/end`, `turn/end`, or turn completion).
   *
   * Paseo's `timeline-projection.js` merges adjacent `reasoning` and
   * `assistant_message` deltas ONLY when `previous.seqEnd + 1 === entry.seqStart`.
   * Any asynchronous in-place update emitted mid-stream (child telemetry
   * refreshing a historical `subagent` `tool_call`, or `refreshUsage()`
   * refreshing `dsh-stream-stats`) consumes an intervening `seq` even though
   * Paseo folds it back to an older row by identity, shattering the active
   * reasoning/answer into dozens of fragmented rows. While this flag is true,
   * those in-place refreshes are coalesced by id and flushed once the step
   * settles.
   */
  #streamingAssistantStep = false;
  /** Coalesced same-turn `subagent` / `subagent_fork` updates deferred during a stream step. */
  #deferredSubagentUpdates = new Map<string, ProviderTimelineItem>();
  /** Coalesced `dsh-stream-stats` refreshes deferred during a stream step. */
  #deferredStatsUpdates = new Map<string, ProviderTimelineItem>();
  /** Whether Paseo negotiated `session.subsession`; gates every child emission. */
  readonly #subsession: boolean;
  /** Whether Paseo negotiated `session.metrics`; gates native turn/session metrics. */
  readonly #metricsEnabled: boolean;
  /** Set once the root has emitted `session.ready`; children are gated on it. */
  #rootReady = false;
  /** Child opened notices held until the root is ready or their parent appears. */
  #pendingOpened: DshChildOpened[] = [];
  /** Child events and statuses held until the root is ready. */
  #pendingChildEvents: PendingChildFrame[] = [];
  /**
   * Children whose stored history is being replayed (read + open + replay).
   *
   * Their frames can arrive during the history round trip, before the child view
   * exists. Dropping one there loses a terminal `turn/end` (or `tool/result`) and
   * leaves an adopted mid-turn child running forever, so they are buffered and
   * delivered right after the replay; `#flushPendingChildren` routes them.
   */
  #replayPending = new Set<string>();
  /**
   * True while {@link replaySubagents} awaits the child listing.
   *
   * `#replayPending` cannot be filled before that RPC returns (the ids are its
   * payload), and a child already running in an adopted shared process is never
   * announced again by the bridge — so a frame arriving inside that one await
   * window has no child view, no held notice and no replay entry, and would be
   * classified as a ghost and dropped. A `turn/end` lost there leaves the child
   * row running after a reopen (the failure FIELD-NOTES 61/62 fixed on the
   * other side of the same window). Frames are therefore held for the length of
   * the RPC and routed by the ordinary flush once the listing is in.
   */
  #childReplayWindow = false;
  #childBufferWarned = false;
  /** Guards {@link #flushPendingChildren} against re-entrant invocation. */
  #flushing = false;
  /** Session token totals matching DSH `dsh-token-meter`'s retry-aware fold. */
  #usageFold = new TokenUsageFold();
  #seenTurns = new Set<number>();
  #seenSteps = new Set<string>();
  /** Most recent reply's token buckets, for `Cache (last reply)` in session metrics. */
  #lastReplyTokens: MeasuredTokens | null = null;
  /** Last serialized `session.metrics` payload, to avoid redundant emissions. */
  #lastSessionMetricsKey = "[]";
  /** Per-turn native Paseo metrics accumulator for the active foreground turn. */
  #turnMeter = new DshTurnMeter();
  /** Tool call start times and the current turn's tool total. */
  #toolStarts = new Map<string, number>();
  #turnTool = { count: 0, ms: 0 };
  /**
   * Most recent measured stats row (one carrying a 首字), so context and tool
   * totals can update it in place.
   */
  #lastStats: { id: string; data: Record<string, unknown> } | undefined;
  /**
   * Per-step timing for the streamed-stats row.
   *
   * The bridge's transient `paseo/assistant-delta` snapshots are the *only*
   * source of a row: `startedAt` is the step's first live frame and
   * `firstTokenAt` the first token it observed, which is what makes
   * `firstTokenMs` the wait the user actually saw rather than a duration measured
   * backwards from the end. The durable `assistant/message` confirms the first
   * token and supplies the settle time (`data.stream` and the envelope's
   * `event.time`), so a pure tool call still has a measured first token. A step
   * with no live snapshot keeps `#streamStats` unset and publishes no row at all.
   */
  #streamStats:
    | {
        turn: number;
        step: number;
        startedAt: number;
        firstTokenAt?: number;
      }
    | undefined;

  /**
   * Slash-menu entries by name, tagging why each exists.
   *
   * The name is the one DSH registered: Paseo's command contract has no separate
   * display name, so a command is localized in its description, never its name.
   */
  #commandKinds = new Map<string, "command" | "skill">();
  /** Current DSH permission preset key, and the switchable ones. */
  #permission: string | null = null;
  #permissionPresets: DshPermissionPreset[] = [];
  /**
   * Simple third-party DSH settings projected as composer select rows.
   *
   * These are **global** to the DSH profile (one child serves every session of
   * the connection), so the list is re-read from the runtime on open and after
   * every `paseo/settings/changed`; the cached value is only the last
   * authoritative read, never a local guess.
   */
  #dshSettings: DshSettingsToggle[] = [];
  /**
   * `dsh:`-prefixed values Paseo sent on **open** that are not yet applied.
   *
   * Paseo's create panel puts the user's picks into the new agent's
   * `providerOptions`, and the provider hands them back as `config.providerOptions`
   * on open. Writing them immediately would be wrong: Paseo also opens a throwaway
   * session to refresh the draft menu, and applying on open would turn "open the
   * create panel" into a global write. So they are parked here and written
   * before the first prompt of a real conversation; a session that is never
   * prompted (the draft) simply discards them when it closes.
   */
  #pendingDshSettings: Map<string, boolean> | undefined;
  /** Current agent preset (persona + capabilities), and the switchable ones. */
  #preset: string | null = null;
  #presetOptions: Array<{ label: string; value: string }> = [];
  /**
   * Last usage snapshot published to Paseo. Paseo replaces its whole usage
   * record on every `session.usage`, so token counts and context occupancy must
   * always travel together; this is the complete picture they are merged into.
   */
  #lastUsage: ProviderUsage | undefined;
  /** Newest issued occupancy poll; a slower older response must not win. */
  #usageGeneration = 0;
  #usageRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Pending post-open occupancy replays (see {@link publishUsageAfterOpen}).
   *
   * Tracked so `close()` and a runtime failure can cancel them: a timer that
   * outlives its session would publish into a dead one.
   */
  #usageReplayTimers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: DshSessionOptions) {
    this.id = options.sessionId;
    this.#dshSessionId = options.dshSessionId ?? options.sessionId;
    this.#options = options;
    if (options.agentId && options.goalNotifications) {
      this.#goalObserver = createGoalNotificationObserver(options.goalNotifications);
    }
    this.#modes = options.modes;
    this.#planAdvertised = options.modes.some((mode) => mode.id === "plan");
    this.#route = options.route;
    // The catalog is the authority on which modes exist. A mode Paseo persisted
    // from before the profile lost plan-mode must not be re-advertised here: the
    // bridge would refuse `plan/set` on open and the composer would show Plan
    // active in a session that runs in build. Open in the supported state and say
    // why instead of claiming the unavailable one.
    if (options.mode === "plan" && !this.#planAdvertised) {
      this.#options.log(
        `plan mode is not advertised by this profile; opening ${this.id} in build mode instead`,
      );
    }
    this.#mode = options.mode === "plan" && this.#planAdvertised ? "plan" : "build";
    this.#thinkingOption = options.route.reasoningEffort;
    this.#subsession = options.subsession === true;
    this.#metricsEnabled = options.metrics === true;
  }

  /**
   * The callbacks this session's frames report to.
   *
   * `DshSessionHandlers`, not `DshProcessHandlers`: one shared child serves every
   * session of the connection, so a session must not be able to redirect the
   * child's stderr or protocol diagnostics — those stay process-wide, owned by the
   * provider. Handing this set to `attachSession` is what routes exactly this
   * session's events here and no other's.
   *
   * @returns the handler set for this one session.
   */
  #sessionHandlers(): DshSessionHandlers {
    return {
      onEvent: (payload) => this.#onSessionEvent(payload),
      onStatus: (status, sessionId) => this.#onStatus(status, sessionId),
      onOutputError: (message, sessionId) => this.#onOutputError(message, sessionId),
      onQuestion: (request, sessionId, signal?: AbortSignal) => this.#onQuestion(request, sessionId, signal),
      onPermission: (request, sessionId, signal) => this.#onPermission(request, sessionId, signal),
      onChildOpened: (payload) => this.#onChildOpened(payload),
      onExit: (code, signal) => {
        if (this.#closed) return;
        const message = `DeepSeek Harness exited (code ${code ?? "null"}, signal ${signal ?? "none"})`;
        this.#releaseAdmission();
        this.#withdrawQuestions(new Error(message));
        this.#prefetchedChildren.clear();
        // Children first, then the root. The daemon treats `session.runtime_failed`
        // as terminal for the session it names and rejects whatever that session
        // has pending — so a child announced after the root's own failure would be
        // dropped as an event for a dead conversation. The child views live only
        // in this map (the shared `DshProcess` never sees them), which is exactly
        // why the process-level exit fan-out cannot reach them: without this loop
        // a subagent mid-turn keeps its `#turnId` forever, its row pulses in
        // Paseo, and a question card it is holding never settles.
        for (const child of [...this.#children.values()]) {
          try {
            child.fail(message);
          } catch (error) {
            this.#options.log(`failing subagent ${child.nativeId} failed: ${messageOf(error)}`);
          }
        }
        this.#closed = true;
        clearTimeout(this.#usageRefreshTimer);
        this.#clearUsageReplays();
        this.#options.emit({
          type: "session.runtime_failed",
          sessionId: this.id,
          error: { message },
        });
      },
    };
  }

  /**
   * Join the shared process, pin this session's cwd/route/MCP servers, reconcile
   * the mode.
   *
   * There is no adoption decision any more: every session of a connection runs in
   * the same long-lived child, so opening is "attach this session to it". The
   * child keeps serving the sessions that were already open, which is what makes
   * Paseo's close-then-reopen cheap.
   */
  async open(): Promise<void> {
    if (this.#options.acquireProcess === undefined) {
      throw new Error(`session ${this.id} has no process to join`);
    }
    const { process, reused } = await this.#options.acquireProcess();
    // A `close()` that ran while the acquire was in flight found `#process`
    // undefined and returned without releasing anything — there was nothing to
    // detach. The claim this acquire just took is therefore the only record of
    // this session's reference, and no later `close()` can return it (the
    // session is already marked closed). Give it back here, or it leaks forever:
    // with a shared child that means the child is never retired and the parked
    // pool keeps believing a live session holds it.
    if (this.#closed) {
      this.#options.releaseProcess?.(process);
      throw new Error(`session ${this.id} was closed while it was opening`);
    }
    this.#process = process;
    // `reused` is the replacement for the old "adopted a parked process" flag: a
    // child that was already serving conversations can be hosting a native
    // subagent whose open turn is real, even though the bridge announced it to a
    // previous provider session and will never announce it again.
    this.#joinedLiveProcess = reused;
    // Attaching is what gives this session its own handlers, cwd, route and MCP
    // servers, and it initializes the session under its own id before resolving —
    // so a prompt may follow immediately. `setHandlers` must not be used here: it
    // re-points the session the process was constructed for, which on a shared
    // child would move another conversation's events.
    const identity = paseoIdentityFromEnv(this.#options.env);
    await process.attachSession(this.#dshSessionId, this.#sessionHandlers(), {
      systemPrompt: this.#options.systemPrompt,
      cwd: this.#options.cwd,
      route: this.#route,
      ...(this.#options.title === undefined ? {} : { title: this.#options.title }),
      ...(this.#options.mcpServers === undefined ? {} : { mcpServers: this.#options.mcpServers }),
      ...(identity === undefined ? {} : { identity }),
    });
    // The mode is per session, and the shared child's plan state may have been set
    // by any other session that opened before this one — so the reopen's mode is
    // authoritative and both directions must be reconciled, not only a plan open.
    // A profile that composes no plan-mode service must not fail the whole open
    // here: the conversation is usable in build mode and the log says why the
    // toggle could not be applied. That profile also does not advertise Plan (the
    // catalog filtered it), so there is nothing to reconcile in the first place;
    // skipping the call keeps a capability the runtime cannot honour from sounding
    // like a failure on every open.
    if (this.#planAdvertised) {
      const requested = this.#mode;
      try {
        await process.setPlan(this.#dshSessionId, requested === "plan");
      } catch (error) {
        const reason = messageOf(error);
        // The mode reported back must be the one the runtime accepted. A profile
        // whose plan-mode service went away after the catalog was cached lands
        // here; reporting the requested plan mode anyway would re-create the very
        // "offered but unappliable" toggle this session is fixing.
        this.#mode = "build";
        this.#options.log(
          `plan mode could not be reconciled on open (${requested}): ${reason}`,
        );
        // Only a session that asked for plan mode has a degraded outcome to
        // report: a build-mode open in a profile that composes no plan service is
        // the supported composition (the catalog does not advertise plan there),
        // and warning on every open would bury the real failures. When plan was
        // requested and could not be applied, the composer still says plan while
        // the runtime is in build — say why.
        if (requested === "plan") {
          this.#options.emit({
            type: "session.notice",
            sessionId: this.id,
            notice: {
              id: `plan-${String(Date.now())}`,
              severity: "warning",
              title: "Plan 模式未能同步",
              description: `重开会话时无法把模式同步为「${requested}」（${reason}）；本会话仍按运行时当前模式运行。`,
            },
          });
        }
      }
    }
  }

  /**
   * The committed configuration Paseo renders in the composer.
   *
   * Paseo 0.16 splits what used to travel as one `settings` array: `controls`
   * names the option keys that get a composer control (a control holds no value
   * — see `ProviderOptionControl`), and `providerOptions` carries what this
   * session runs with now. The host reads the pair as soon as either is present
   * (`readPluginOptionState` in its `plugin-provider-options.js`) and from then
   * on sends changes back only under `providerOptions`, so reporting the
   * deprecated `settings` next to them would be a second, unread vocabulary.
   */
  configState(): ProviderConfigState {
    const controls: ProviderOptionControl[] = [];
    const providerOptions: Record<string, JsonValue> = {};
    // The agent preset is a creation-time persona + capability set. Paseo still
    // renders it as a normal select, but DSH locks the choice once the session's
    // first turn starts, so switching it later is rejected and snaps back.
    if (this.#presetOptions.length > 0) {
      controls.push({
        type: "select",
        key: OPTION_PRESET,
        label: UI.settings.preset.label,
        description: UI.settings.preset.description,
        // No `defaultValue`: that field marks the choice the composer shows while
        // the key has no value *and* becomes `isDefault` in the host's legacy
        // `features` projection, and the default preset is DSH's own pick, not
        // necessarily the one this session runs. The committed value is published
        // below, so the control has a value whenever the catalog has one.
        choices: this.#presetOptions,
      });
      if (this.#preset !== null) providerOptions[OPTION_PRESET] = this.#preset;
    }
    // Surface DSH's permission presets as a composer control, so switching
    // between sandboxed and full access doesn't require typing /permission.
    //
    // The choice `value` is the preset key and never changes; only the label is
    // localized. DSH's built-in presets default their `name` to that key, so
    // `permissionLabel` gives them copy in the current locale, while a
    // deployment that renames presets (including into another language) still
    // sees its configured name. `value` stays the key `/permission` accepts.
    // DSH's per-preset `description` is still not carried: 0.16's
    // `choices[].description` could hold it, but showing it is a UI change this
    // options migration does not make — it stays on the bridge response.
    if (this.#permissionPresets.length > 0) {
      controls.push({
        type: "select",
        key: OPTION_PERMISSION,
        label: UI.settings.permission.label,
        description: UI.settings.permission.description,
        choices: this.#permissionPresets.map((preset) => ({
          label: permissionLabel(preset.value, preset.name),
          value: preset.value,
        })),
      });
      if (this.#permission !== null) providerOptions[OPTION_PERMISSION] = this.#permission;
    }
    const thinkingOptions = this.#thinking();
    // Simple third-party DSH switches (see `#dshSettings`). The label is the
    // plugin's own display name and the description says "global" on purpose:
    // the value lives in the DSH profile, not in this agent, and switching it
    // here changes every DSH session on the machine. Hiding that would be the
    // silent-degradation shape this repository keeps finding.
    //
    // A two-option `select`, not Paseo's `toggle`: the desktop toolbar renders a
    // toggle as an icon-only button, and `getFeatureIconColor` returns the muted
    // color for a feature id it does not know — so a toggle shows neither the
    // switch's name nor its state, which is exactly the "invisible switch" this
    // projection fixes. A select renders as "icon + selected text" and opens a
    // menu, the same control the permission and mode pickers use. The options are
    // the plain on/off words; the row's `label` carries the switch's name (see
    // {@link dshSettingOptionLabel} for why the name is not repeated there).
    for (const item of this.#dshSettings) {
      const id = dshSettingId(item);
      const label = dshSettingLabel(item);
      controls.push({
        type: "select",
        key: id,
        label,
        description: UI.settings.dshToggle.description,
        choices: [
          { label: dshSettingOptionLabel(true, label), value: dshSettingSelectValue(true) },
          { label: dshSettingOptionLabel(false, label), value: dshSettingSelectValue(false) },
        ],
      });
      // Fresh opens (including Paseo's throwaway `listDraftControls` open) park
      // `dsh:` picks in `#pendingDshSettings` instead of mutating the global
      // profile immediately. Paseo 0.20 derives the draft toolbar's displayed
      // value from `openOptionsPatch` against this config, so reporting the
      // runtime value here snaps the draft button straight back until the first
      // prompt runs. Reflect the parked pick in `providerOptions` so the
      // toolbar matches what the user chose (and what the first prompt will
      // write), while still writing nothing on open; resumed sessions never
      // populate `#pendingDshSettings`.
      const effectiveValue = this.#pendingDshSettings?.get(id) ?? item.field.value;
      providerOptions[id] = dshSettingSelectValue(effectiveValue);
    }
    return {
      model: `${this.#route.provider}/${this.#route.model}`,
      mode: this.#mode,
      ...(this.#thinkingOption === undefined ? {} : { thinkingOption: this.#thinkingOption }),
      models: this.#models(),
      // Verbatim from the catalog — never a locally computed list. See
      // {@link DshSessionOptions.modes} for why this has to be one source.
      modes: this.#modes,
      thinkingOptions,
      controls,
      providerOptions,
    };
  }

  #models(): ProviderModel[] {
    return this.#options.models;
  }

  /**
   * The current model's own thinking options. Reporting a global fallback made
   * the composer offer efforts the model cannot serve, and every dropped choice
   * snapped the selector back to off.
   */
  #thinking(): ProviderThinkingOption[] {
    const id = `${this.#route.provider}/${this.#route.model}`;
    return this.#options.models.find((entry) => entry.id === id)?.thinkingOptions ?? [];
  }

  /** Thinking-effort ids the current model actually declares; empty means none. */
  #supportedEfforts(): string[] {
    return this.#thinking().map((option) => option.id);
  }

  /**
   * Publish the session's `/` menu: DSH's registered human commands plus every
   * user-invocable skill.
   *
   * Both appear in the composer's slash menu, but they run differently, so the
   * kind is remembered for {@link prompt}: a command executes in the runtime, a
   * skill rides a `/name` user message.
   */
  async loadCommands(): Promise<void> {
    const commands = await this.#require().commands(this.#dshSessionId);
    this.#commandKinds.clear();
    for (const command of commands) this.#commandKinds.set(command.name, command.kind);
    this.#lastCommands = commands;
    this.#emitCommands();
    this.#translateMenu(commands);
  }

  /** The DSH command list the `/` menu was last built from, for a re-emit. */
  #lastCommands: DshCommand[] = [];

  /**
   * The cache for this session's `$DSH_HOME` — the home the shared `dsh` child
   * runs in, resolved the same way the provider resolves it (`process.env`
   * overlaid with the session env).
   */
  #menuTranslations(): MenuTranslations {
    return menuTranslationsFor(dshHome({ ...process.env, ...this.#options.env }));
  }

  /**
   * Emit the `/` menu from {@link #lastCommands}.
   *
   * Description precedence: the user's own locale file, then the built-in
   * tables (`commandCopy` / `skillDescription`), then an automatically
   * translated line, then the runtime's text. A skill keeps its name — that
   * token is what DSH injects from a `/name` line — and only its menu
   * description changes; a command keeps its name for the same dispatch reason.
   */
  #emitCommands(): void {
    const translations = this.#menuTranslations();
    const advertised = this.#lastCommands.map((command) => {
      const hint = command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint };
      const kind = command.kind;
      const base =
        kind !== "command"
          ? { name: command.name, description: skillDescription(command.name, command.description), ...hint, kind }
          : { ...commandCopy(command.name, { description: command.description, ...hint }), kind };
      const user = translations.userLine(command.name);
      if (user !== undefined) return { ...base, description: user };
      if (hasBuiltinMenuCopy(command.name)) return base;
      const auto = translations.autoLine(command.name, command.description);
      return auto === undefined ? base : { ...base, description: auto };
    });
    this.#options.emit({
      type: "session.commands",
      sessionId: this.id,
      commands: advertised,
    });
  }

  /**
   * Translate the menu lines nothing localizes yet, in the background, and
   * re-emit the menu when new lines arrive. Never blocks or fails the open: a
   * failure is logged by `MenuTranslations` and the original text stays.
   */
  #translateMenu(commands: readonly DshCommand[]): void {
    const translations = this.#menuTranslations();
    const missing = translations.missing(
      commands.map((command) => ({ name: command.name, description: command.description })),
    );
    if (missing.length === 0) return;
    const dsh = this.#process;
    if (dsh === undefined) return;
    const dshSessionId = this.#dshSessionId;
    void translations
      .translate(missing, (items) => dsh.translate(dshSessionId, LOCALE, items))
      .then((added) => {
        if (added > 0 && !this.#closed) this.#emitCommands();
      })
      .catch((error: unknown) => {
        this.#options.log(`menu translation failed: ${messageOf(error)}`);
      });
  }

  /** Read the current permission preset and the switchable ones, for the composer. */
  async loadPermission(): Promise<void> {
    const permission = await this.#require().permission(this.#dshSessionId);
    if (!permission.available) return;
    this.#permission = permission.current;
    this.#permissionPresets = permission.presets;
  }

  /**
   * Read the simple third-party DSH switches the composer should offer.
   *
   * Fail-open by design: an older embedded bridge does not answer
   * `paseo/settings/list` at all, and a profile that composes no settings
   * service answers `available:false`. Neither is a reason to fail a session
   * open — the conversation is perfectly usable without a switch row. The
   * bridge already logs the version-mismatch case once; this only reports
   * unexpected read failures.
   *
   * The value is read from the runtime on every call; the cache never invents
   * one (see `#dshSettings`).
   */
  async loadDshSettings(): Promise<void> {
    try {
      this.applyDshSettings(await this.#require().settingsList());
    } catch (error) {
      this.#dshSettings = [];
      this.#options.log(
        `reading DSH settings switches failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Read the authoritative switch list for this connection.
   *
   * Used by the provider to fan one settings change out to every open session:
   * the value is the profile's, and one child serves every conversation, so one
   * read is authoritative for all of them.
   *
   * @returns the bridge's list receipt (the `available` half is preserved).
   */
  async readDshSettings(): Promise<DshSettingsList> {
    return this.#require().settingsList();
  }

  /**
   * Adopt one authoritative read of the switch list.
   *
   * @param list - the bridge's `paseo/settings/list` receipt.
   * @returns whether the projected list changed (the provider republishes
   *   `session.config` only when it did).
   */
  applyDshSettings(list: DshSettingsList): boolean {
    const before = this.#dshSettingsSignature();
    this.#dshSettings = list.available ? list.items : [];
    return before !== this.#dshSettingsSignature();
  }

  /** Stable snapshot of the switch list, for change detection and tests. */
  #dshSettingsSignature(): string {
    return JSON.stringify(this.#dshSettings);
  }

  /**
   * The `dsh:`-prefixed switches the composer currently shows, keyed by id.
   *
   * Used by the provider on open: Paseo persists the last value it saw per
   * agent and re-sends it, but the truth is the runtime's global value. The
   * provider compares the two and logs a stderr line when they differ instead of
   * applying the stale per-agent value over another session's choice.
   *
   * Values are the bridge's booleans, never the composer's select strings: the
   * caller normalises whatever Paseo sent (see {@link dshSettingBooleanValue})
   * so this stays comparable across a projection change.
   */
  dshSettingValues(): Map<string, boolean> {
    const values = new Map<string, boolean>();
    for (const item of this.#dshSettings) values.set(dshSettingId(item), item.field.value);
    return values;
  }

  /**
   * Park the `dsh:` values a **new** session's open carried, without writing.
   *
   * Only a fresh open (no persistence handle) has this shape: Paseo's create
   * panel writes the user's picks into the new agent's `providerOptions`. A
   * resumed session must never apply its stored values (they are the host's
   * memory of a global switch, not the runtime's truth), so the provider does
   * not call this on resume.
   *
   * Values that are neither the composer's `"on"`/`"off"` nor a boolean (an
   * agent persisted while this row was still a toggle) are dropped **and
   * logged**: the runtime is authoritative, but a value this build cannot read
   * must not disappear silently. Ids the runtime no longer exposes are not
   * filtered here — {@link applyPendingDshSettings} drops those at write time,
   * after the list has been re-read, with its own log line.
   *
   * @param settings - `config.providerOptions` from `session.open`.
   */
  stagePendingDshSettings(settings: Record<string, unknown> | undefined): void {
    if (settings === undefined) return;
    const pending = new Map<string, boolean>();
    for (const [id, value] of Object.entries(settings)) {
      if (!id.startsWith(DSH_SETTINGS_ID_PREFIX)) continue;
      const normalized = dshSettingBooleanValue(value);
      if (normalized === undefined) {
        this.#options.log(
          `ignoring DSH setting "${id}" from the open: `
            + `${JSON.stringify(value)} is not "on"/"off" or a boolean`,
        );
        continue;
      }
      pending.set(id, normalized);
    }
    this.#pendingDshSettings = pending.size === 0 ? undefined : pending;
  }

  #clearPendingDshSetting(id: string): void {
    if (this.#pendingDshSettings === undefined) return;
    this.#pendingDshSettings.delete(id);
    if (this.#pendingDshSettings.size === 0) this.#pendingDshSettings = undefined;
  }

  /**
   * Apply the parked create-panel selections, before the first prompt.
   *
   * This runs at the start of {@link prompt} because the draft session Paseo
   * opens to render the create menu never prompts — a write on open would turn
   * "open the create panel" into a global write. A write failure must not block
   * the prompt: the conversation is usable, and the user gets a timeline warning
   * instead (the alternative — dropping it silently — is the silent-degradation
   * shape this repository keeps removing).
   *
   * The parked map is consumed even when a write fails: retrying on every later
   * prompt would make one stale click re-write a global switch forever.
   */
  async applyPendingDshSettings(): Promise<void> {
    const pending = this.#pendingDshSettings;
    if (pending === undefined) return;
    this.#pendingDshSettings = undefined;
    const failures: string[] = [];
    let changed = false;
    let reverted = false;
    for (const [id, requested] of pending) {
      const item = this.#dshSettings.find((candidate) => dshSettingId(candidate) === id);
      if (item === undefined) {
        // The row disappeared between the open and the prompt (the plugin was
        // uninstalled, or the profile no longer exposes it). Nothing to write.
        this.#options.log(`dropping parked DSH setting "${id}": the runtime no longer exposes it`);
        continue;
      }
      if (requested === item.field.value) continue;
      try {
        const applied = await this.#require().settingsSet(
          item.ns,
          item.field.path,
          requested,
          item.field.revision,
          item.field.value,
        );
        if (!applied.ok) {
          reverted = true;
          failures.push(
            dshSettingFailureLine(
              dshSettingLabel(item),
              dshSettingFailureCopy(applied.error.code, applied.error.message),
            ),
          );
          continue;
        }
        item.field = applied.field;
        changed = true;
      } catch (error) {
        reverted = true;
        failures.push(dshSettingFailureLine(dshSettingLabel(item), messageOf(error)));
      }
    }
    // Republish when a write committed OR when a parked pick failed to land:
    // `configState()` advertised the parked pick on open, so a failed write
    // must push the real runtime value back to snap the composer out of the
    // unapplied choice.
    if (changed || reverted) {
      this.#options.emit({ type: "session.config", sessionId: this.id, config: this.configState() });
    }
    if (failures.length > 0) {
      this.#options.emit({
        type: "session.notice",
        sessionId: this.id,
        notice: {
          id: `dsh-settings-${String(Date.now())}`,
          severity: "warning",
          title: UI.settings.dshToggle.pendingFailedTitle,
          description: dshPendingFailedDescription(failures),
        },
      });
    }
  }

  /**
   * Rewind to just before one user message.
   *
   * The token is opaque to Paseo: it hands back the `revertToken` our timeline
   * row carried. The bridge owns the translation and the refusal cases (row no
   * longer visible, worktree dirty), so this only forwards.
   */
  async revert(
    token: unknown,
    scope: "conversation" | "files" | "both",
  ): Promise<DshRevertResult | undefined> {
    const result = await this.#require().revert(this.#dshSessionId, token, scope);
    this.#clearDeferredDuringStream();
    // A rewind removes the turn that asked the question, so any card still waiting
    // belongs to a conversation that no longer exists. Left pending, the daemon
    // keeps showing it and a later click answers a question nobody is waiting for
    // — the same failure a steer used to have.
    this.#clearPendingPermissions("The conversation was rewound past this question, so it is no longer waiting for an answer.");
    return result;
  }

  /**
   * Read the agent presets the profile declares, for the composer. Optional: a
   * profile that mounts no preset registry simply gets no Preset control.
   */
  async loadPresets(): Promise<void> {
    const info = await this.#require().presets(this.#dshSessionId);
    if (!info.available) return;
    this.#preset = info.current ?? info.default;
    this.#presetOptions = info.presets.map((preset) => ({
      value: preset.id,
      // DSH reports the id; the display name comes from DSH's own wording for its
      // built-in presets (locale.ts), so the app names them like the web UI does.
      // `broken` carries the registry's reason for a preset it can list but not
      // compose; the mark keeps the composer from offering it as a working pick.
      label: presetLabel(preset.id, preset.name)
        + (preset.broken === undefined ? "" : PRESET_UNAVAILABLE_MARK),
    }));
  }

  /**
   * Refresh the context-occupancy half of the usage readout from the runtime.
   *
   * DSH measures occupancy on demand by replaying the session log through its
   * token meter, so it is polled where it can change: when a session opens or
   * resumes, at the end of a turn, on a model switch, and after a compaction.
   * Only the newest in-flight poll may publish, so a slow answer from a previous
   * model, or one arriving after the session closed, cannot overwrite fresher
   * numbers. Unknown fields are omitted rather than defaulted.
   */
  async refreshUsage(): Promise<void> {
    if (this.#closed) return;
    clearTimeout(this.#usageRefreshTimer);
    this.#usageRefreshTimer = undefined;
    const process = this.#process;
    if (process === undefined) return;
    const generation = ++this.#usageGeneration;
    let snapshot: DshUsage;
    try {
      snapshot = await process.usage(this.#dshSessionId);
    } catch (error) {
      if (this.#closed || generation !== this.#usageGeneration) return;
      this.#options.log(`usage query failed: ${messageOf(error)}`);
      snapshot = { available: false };
    }
    if (this.#closed || generation !== this.#usageGeneration) return;
    // An unavailable read is not a measurement. Reporting it as a complete
    // snapshot would `delete` the context fields off Paseo's record and show an
    // empty readout for a session whose occupancy is merely unknown to us — the
    // silent-degradation shape `docs/FIELD-NOTES.md` documents. Say it in the log
    // and publish nothing; a later poll (or the next turn) replaces the value.
    if (!snapshot.available) {
      this.#options.log(`usage unavailable for ${this.#dshSessionId}; keeping the last known occupancy`);
      return;
    }
    const patch: ProviderUsage = {
      ...(typeof snapshot.contextWindow === "number" &&
      Number.isSafeInteger(snapshot.contextWindow) &&
      snapshot.contextWindow > 0
        ? { contextWindowMaxTokens: snapshot.contextWindow }
        : {}),
      ...(typeof snapshot.usedTokens === "number" &&
      Number.isSafeInteger(snapshot.usedTokens) &&
      snapshot.usedTokens >= 0
        ? { contextWindowUsedTokens: snapshot.usedTokens }
        : {}),
    };
    // A complete context snapshot: absence clears a formerly known value instead
    // of keeping another model's capacity or a stale numerator.
    this.#emitUsage(patch, true);
    const row = this.#lastStats;
    if (row !== undefined) {
      row.data = { ...row.data, ...this.#contextFields() };
      this.#emitStatsRow();
    }
  }

  /**
   * Publish the just-polled occupancy again, a few times, without re-reading it.
   *
   * `open()` polls occupancy (`refreshUsage`) and the host subscribes to this
   * session's events only at the *end* of its own `registerSession`
   * (`agent-manager.js:2704`, after `persistSnapshot`/`refreshSessionState`/
   * `refreshRuntimeInfo`), so a `session.usage` emitted in between reaches an
   * empty listener set and is dropped. It is not recoverable afterwards either:
   * the host keeps every pre-subscription event in `PluginAgentSession.history`
   * (`plugin-provider.js:1148`) but its replay only projects `timeline` and
   * `provider_subagent` (`agent-manager.js:3066`), so a dropped `usage_updated`
   * never comes back.
   *
   * That drop is invisible until the next turn, because a reopen is exactly when
   * the host has no cached usage to fall back on: `resumeAgentFromPersistence`
   * passes no `lastUsage` into `registerSession` (`agent-manager.js:840-846`), so
   * `buildManagedAgentForRegister` starts from `undefined` (`:2796`). The composer
   * then shows an empty readout on a reopened conversation until the user types.
   *
   * **Re-publishing the cached snapshot is the fix, not re-polling.** A second
   * `refreshUsage()` would `++this.#usageGeneration` and invalidate the first
   * poll's answer, which is the opposite of a retry. Re-emitting is also free: the
   * snapshot is already in `#lastUsage`, and the payload is idempotent.
   *
   * The delays (see {@link USAGE_REPLAY_DELAYS_MS}) straddle the host's
   * registration chain rather than guess one moment, and they buy reliability
   * without closing the race — a registration slower than the last delay still
   * loses every publish. Each re-emit is guarded: a running turn means the
   * occupancy has moved on and the stale snapshot must not overwrite it, and a
   * snapshot with no occupancy at all has nothing worth re-sending.
   */
  publishUsageAfterOpen(): void {
    this.#clearUsageReplays();
    for (const delay of USAGE_REPLAY_DELAYS_MS) {
      const timer = setTimeout(() => {
        this.#usageReplayTimers.delete(timer);
        if (this.#closed || this.#turnId !== null) return;
        const cached = this.#lastUsage;
        if (cached === undefined) return;
        if (
          cached.contextWindowUsedTokens === undefined &&
          cached.contextWindowMaxTokens === undefined
        ) {
          return;
        }
        // Re-publish the cached record verbatim. Not `#emitUsage({}, true)`: that
        // form is the *clear* path (`replaceContext` deletes the fields first), so
        // replaying through it would erase the very numbers this exists to keep.
        // No `turnId` either — the guard above already rejected a running turn, so
        // an occupancy-only record belongs to no turn.
        this.#options.emit({
          type: "session.usage",
          sessionId: this.id,
          usage: { ...cached },
        });
      }, delay);
      timer.unref?.();
      this.#usageReplayTimers.add(timer);
    }
  }

  /** Drop every pending occupancy replay; a closed session has no readout to fix. */
  #clearUsageReplays(): void {
    for (const timer of this.#usageReplayTimers) clearTimeout(timer);
    this.#usageReplayTimers.clear();
  }

  /** Coalesce step/tool updates so occupancy is not measured per streamed token. */
  #queueUsageRefresh(): void {
    if (this.#closed) return;
    this.#usageGeneration += 1;
    if (this.#usageRefreshTimer !== undefined) return;
    this.#usageRefreshTimer = setTimeout(() => {
      this.#usageRefreshTimer = undefined;
      void this.refreshUsage();
    }, 75);
  }

  /**
   * The background jobs this session owns, for the composer's jobs pill.
   *
   * Not cached or coalesced, unlike `refreshUsage`: a poll wants a point-in-time
   * projection, and DSH rebuilds it per call.
   *
   * **A closed session answers `false`, not `true` + `[]`.** An agent with no
   * session at all is `true` with an empty list — an accurate "it has no job".
   * A *closed* session is different: it is not "no jobs", it is "the thing that
   * would have told us is gone". Reaching this branch needs a caller that already
   * holds the reference and calls `jobs()` in the same tick as the close, because
   * all three close paths delete the session before awaiting it. It returns
   * rather than throws: a throw would surface as a failed request for something
   * the user already closed.
   */
  async jobs(): Promise<DshJobs> {
    // Both "the holder is gone" branches are transient races, not a terminal
    // bridge condition: the next poll after the close settles reads "no
    // connection" and answers `true` + `[]`. `rpc_failed` says exactly that to
    // the client, which keeps its normal retry with backoff.
    if (this.#closed) return { available: false, error: { code: "rpc_failed" } };
    const process = this.#process;
    if (process === undefined) return { available: false, error: { code: "rpc_failed" } };
    try {
      return await process.jobs(this.#dshSessionId);
    } catch (error) {
      return { available: false, error: { message: messageOf(error), code: "rpc_failed" } };
    }
  }

  /**
   * Stop one background job this session owns — the jobs popover's row action.
   *
   * Routed through the bridge's `paseo/jobs/stop`, which calls DSH's registry
   * `kill()`; the answer is a value with a code so the popover can show the
   * refusal in place (see `shared/jobs.ts`). The two "the holder is gone"
   * branches answer a transient `rpc_failed` rather than throwing, for the same
   * reason {@link jobs} does: the user closed the session, and a throw would
   * surface that as a failed request for something already gone.
   */
  async stopJob(jobId: string): Promise<DshJobStop> {
    if (this.#closed) {
      return { ok: false, error: { code: "rpc_failed", message: "this DSH session is closed" } };
    }
    const process = this.#process;
    if (process === undefined) {
      return { ok: false, error: { code: "rpc_failed", message: "no DSH process serves this session" } };
    }
    try {
      return await process.stopJob(this.#dshSessionId, jobId);
    } catch (error) {
      return { ok: false, error: { code: "rpc_failed", message: messageOf(error) } };
    }
  }

  /**
   * The goal this session currently owns, for the composer's goal pill.
   *
   * Not cached or coalesced, for the same reason as {@link jobs}: a poll wants a
   * point-in-time view, and the bridge rebuilds it per call. Unlike jobs, this
   * read is the only place the pill can see `activation` — the durable goal
   * projection carries the phase but not whether this live process will
   * auto-continue, and showing `active` for a disarmed goal is the silent
   * degradation the pill exists to fix.
   *
   * **A closed session answers a transient `session_missing`, not `null`.** A
   * session that has no goal is `true` + `null` — an accurate "it has none". A
   * *closed* session is different: it is not "no goal", it is "the thing that
   * would have told us is gone". Reaching this branch needs a caller that already
   * holds the reference and calls `goal()` in the same tick as the close, because
   * all three close paths delete the session before awaiting it. It returns
   * rather than throws: a throw would surface as a failed request for something
   * the user already closed.
   */
  async goal(): Promise<DshGoal> {
    if (this.#closed) return { available: false, error: { code: "session_missing" } };
    const process = this.#process;
    if (process === undefined) return { available: false, error: { code: "session_missing" } };
    try {
      return await process.goal(this.#dshSessionId);
    } catch (error) {
      return { available: false, error: { message: messageOf(error), code: "rpc_failed" } };
    }
  }

  /**
   * The team board, for the composer's team pill, with each member's live
   * `running` overlaid (T3).
   *
   * DSH's projection is durable state only. Running is this session's own
   * knowledge: a teammate row is the child session this root hosts under the
   * same DSH session id, and only once a live frame has proved it is hosted
   * here. A member this process cannot see gets **no** `running` key — the
   * client then shows no 运行中/空闲 at all.
   *
   * **Both generations of the wire view are handled** (`shared/team.ts`):
   *
   * - `dsh-experimental-agent-team` (DSH ≤ 0.2.1) carries the roster inside the
   *   projection (`{members, tasks}`); this method only overlays `running`.
   * - `dsh-agent-team` (DSH 0.2.2-rc.2+) carries no roster — its own projection
   *   comment defers to the `subagentCatalog` projection. The roster is
   *   therefore derived here from the Lead's non-archived **continuable
   *   descendants** (`paseo/subagents` via `subagents.listDescendants`), taking
   *   `row.path`, then `row.name`, then `row.sessionId` as the member name. No
   *   `phase` is emitted: that generation expresses it for historical roster
   *   records only, and inventing `active` would be the same silent degradation
   *   as inventing `running`.
   *
   * A catalog read that fails is **not** an empty roster: it answers a transient
   * `rpc_failed`, so the pill keeps its last board instead of claiming a team
   * whose members could not be listed. Validation of DSH's shape is the
   * provider's (`shared/team.ts`).
   */
  async team(): Promise<DshTeam> {
    if (this.#closed) return { available: false, error: { code: "session_missing" } };
    const process = this.#process;
    if (process === undefined) return { available: false, error: { code: "session_missing" } };
    let result: DshTeam;
    try {
      result = await process.team(this.#dshSessionId);
    } catch (error) {
      return { available: false, error: { message: messageOf(error), code: "rpc_failed" } };
    }
    if (!result.available || result.team === null || typeof result.team !== "object") return result;
    const projection = result.team as Record<string, unknown>;
    // The older generation: the roster is part of the projection.
    if (!("enabled" in projection)) {
      const members = projection.members;
      if (!Array.isArray(members)) return result;
      const overlaid = members.map((member: unknown) => {
        if (typeof member !== "object" || member === null) return member;
        const row = member as { id?: unknown; role?: unknown };
        const running = row.role === "lead" ? this.#turnStarted && this.#turnId !== null : typeof row.id === "string" ? this.#children.get(row.id)?.running : undefined;
        return running === undefined ? member : { ...row, running };
      });
      return { ...result, team: { ...projection, members: overlaid } };
    }
    // The newer generation: the roster is the Lead's non-archived continuable
    // descendants, naming each row by `row.path`, then `row.name` / `row.sessionId`.
    //
    // **Read the catalog only when the board is drawable**: `enabled === true`
    // and at least one task. The roster feeds nothing else — the pill's rule
    // requires both (`client/team-polling.ts`'s `teamPillVisible`, which is
    // `enabled && tasks.length > 0`), so when either is missing no surface draws
    // a member and the read buys nothing. The decision uses the projection's own
    // two fields; it does not consult that client module.
    //
    // Avoid extra RPC churn on sessions that never used a team: `paseo/subagents`
    // queries `subagents.listDescendants` across the bridge, and the pill feed
    // polls every watched agent every four seconds. Because base composes
    // `agent-team` for every session, gating on `enabled` + non-empty `tasks`
    // keeps idle sessions free of periodic subagent catalog RPCs.
    //
    // A malformed `tasks` (not an array) is not a reason to read either: the
    // provider's union reports the shape as `rpc_failed`.
    if (projection.enabled !== true || !Array.isArray(projection.tasks) || projection.tasks.length === 0) {
      return { ...result, members: [] };
    }
    let listing: Awaited<ReturnType<DshProcess["subagents"]>>;
    try {
      // Read-only: the roster read must not replay held child frames or record
      // edges on every four-second feed read (see `DshProcess.subagents`).
      listing = await process.subagents(this.#dshSessionId, { register: false });
    } catch (error) {
      return { available: false, error: { message: messageOf(error), code: "rpc_failed" } };
    }
    if (!listing.available) {
      return {
        available: false,
        error: { message: listing.error?.message ?? "the runtime could not read this session's subagent catalog", code: "rpc_failed" },
      };
    }
    const members: Array<{
      id: string;
      name: string;
      role: "teammate";
      description?: string;
      running?: boolean;
    }> = [];
    for (const row of listing.subagents) {
      if (row.archived === true) continue;
      if (row.mode !== "continuable") continue;
      const running = this.#children.get(row.sessionId)?.running;
      members.push({
        id: row.sessionId,
        name: row.path ?? row.name ?? row.sessionId,
        role: "teammate",
        ...(row.label === undefined ? {} : { description: row.label }),
        ...(running === undefined ? {} : { running }),
      });
    }
    return { ...result, members };
  }

  /**
   * Mirror a roster just learned from a live team tool event into the children.
   *
   * The parent builder absorbs the team tools / `subagent/catalog` synchronously;
   * the child builders do not see those events (the catalog of a child is written
   * to the *parent's* log), so the teammates panel could
   * otherwise show English targets on a child's `send_message` row. An empty
   * parent snapshot is "unknown", never evidence that a child has no members.
   */
  #syncChildRosters(): void {
    const roster = this.#timeline.rosterSnapshot();
    if (roster.size === 0) return;
    for (const child of this.#children.values()) child.mergeTeamRoster(roster);
  }

  /**
   * The task DSH's todo list marks `in_progress`, for the goal popover's "now"
   * line.
   *
   * A best-effort companion to {@link goal}: it is only called once the goal
   * read succeeded, and its failure never fails the goal read (the popover just
   * draws without the line). A closed session or a missing child answers `none`
   * rather than throwing, for the same reason {@link goal} does.
   */
  async currentTask(): Promise<DshCurrentTask> {
    if (this.#closed) return { kind: "none" };
    const process = this.#process;
    if (process === undefined) return { kind: "none" };
    try {
      return await process.currentTask(this.#dshSessionId);
    } catch (error) {
      return { kind: "unavailable", message: messageOf(error) };
    }
  }

  /**
   * Run one `/goal` control action through the runtime's command path.
   *
   * The path is the one the slash menu already uses — bridge
   * `paseo/command/run` → DSH's `commands.execute` → `dsh-command-goal` — so the
   * buttons execute the command itself instead of typing it. A hand-typed
   * `/goal …` works during a turn too (confirmed on a real machine; the earlier
   * "steered into the model as plain text" note here was a source-code inference
   * and was wrong), but it travels as a prompt: it lands as a user message and
   * depends on how the host routes an idle prompt versus a steer. This call skips
   * that routing entirely and answers with the registry's own receipt, which is
   * what the popover renders.
   *
   * DSH's answer is returned **verbatim**, including a refusal: a
   * paused-at-round-limit goal rejects `resume`, and reporting that as success
   * would leave the user believing it is running. The argument grammar is
   * DSH's own (`dsh-command-goal`'s `parseGoalCommand`); an `edit` with no
   * objective is refused here, before a command is sent.
   *
   * @param action - one of `pause` / `resume` / `clear` / `edit`.
   * @param objective - the replacement objective, required by `edit`.
   */
  async controlGoal(
    action: GoalAction,
    objective?: string,
    expected?: { id: string; revision: number },
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    const args = goalCommandArguments(action, objective);
    if (!args.ok) return { ok: false, error: args.error };
    const process = this.#process;
    if (this.#closed || process === undefined) {
      return { ok: false, error: "this session is closed; reopen it before controlling its goal" };
    }
    try {
      if (action === "clear") {
        if (!expected?.id || !Number.isSafeInteger(expected.revision) || expected.revision < 1) {
          return { ok: false, error: "Clearing a goal requires its confirmed id and revision." };
        }
        const current = await process.goal(this.#dshSessionId);
        if (!current.available) return { ok: false, error: current.error?.message ?? "Cannot read the current goal." };
        if (current.goal?.id !== expected.id || current.goal.revision !== expected.revision) {
          return { ok: false, error: "The goal has changed. Review it before clearing." };
        }
        if (this.#closed || this.#process !== process) {
          return { ok: false, error: "The session changed. Reopen it before clearing the goal." };
        }
      }
      const result = action === "clear"
        ? await process.runCommand(this.#dshSessionId, "paseo/goal/clear", JSON.stringify(expected))
        : await process.runCommand(this.#dshSessionId, "goal", args.args);
      if (result.kind !== "success") {
        return { ok: false, error: result.text ?? "the goal command was rejected" };
      }
      return { ok: true, message: result.text ?? "" };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  /**
   * Surface an unreadable session history on the timeline.
   *
   * Both failure shapes must end here: the bridge answering
   * `{available: false}` (the log exists but could not be read) and the
   * `paseo/history` request itself rejecting (timeout, transport failure, a
   * dead child). The second shape used to escape to the caller, whose only
   * reaction was a stderr line — a reopened session then looked exactly like a
   * genuinely empty conversation.
   *
   * @param reason - the runtime's message, shown verbatim so the user can tell
   *   a timeout from a missing log.
   */
  #noticeHistoryUnavailable(reason: string): void {
    this.#options.log(`paseo-dsh: session history could not be read: ${reason}`);
    this.#options.emit({
      type: "session.notice",
      sessionId: this.id,
      notice: {
        id: `history-${String(Date.now())}`,
        severity: "warning",
        title: "会话历史读取失败",
        description: `重放历史时读不到会话日志：${reason}`,
      },
    });
  }

  /**
   * Replay a stored session's conversation into the Paseo timeline.
   *
   * Paseo asks for this (`history: "replay"`) when it reopens a session — after
   * a restart, or when importing a native DSH session. DSH's resume restores the
   * model's context but never re-emits the events, so without this the reopened
   * session would show an empty conversation. Real user turns and Paseo's own
   * envelope prompts are replayed as user messages — the host projects the
   * latter into its `agent_message` / `heartbeat` row, see
   * {@link replayRowSource}. DSH's injected context (skill catalogs, runtime
   * snapshots, approval notices) carries a different `source.kind` and is
   * skipped.
   */
  async replayHistory(): Promise<void> {
    this.#prefetchedChildren.clear();
    let history: Awaited<ReturnType<DshProcess["history"]>>;
    try {
      history = await this.#require().history(this.#dshSessionId);
    } catch (error) {
      // The RPC itself failed (timeout, transport, child gone). That is the same
      // user-visible situation as `available: false`: a reopened conversation
      // with nothing in it. It used to be stderr-only at the call site, so the
      // user saw a blank session and no reason.
      this.#noticeHistoryUnavailable(messageOf(error));
      return;
    }
    const { events, available, error } = history;
    // A failed read is not an empty session. Returning silently here is what
    // made "the replay timed out" look exactly like "there was nothing to
    // replay": the user saw a blank conversation and no reason for it.
    if (!available) {
      this.#noticeHistoryUnavailable(error ?? "unknown error");
      return;
    }
    if (events.length === 0) return;
    const builder = new TimelineBuilder({ warn: (line) => this.#options.log(line) });
    // Pre-scan durable catalog/settlement facts and best-effort child telemetry
    // BEFORE emitting rows, so `subagent` / `subagent_fork` calls carry their
    // observed facts in their original turn (Paseo does not merge cross-turn
    // tool_call updates).
    await this.#seedSubagentReplayState(builder, events);
    let lastTimestamp: string | undefined;
    // The DSH turn currently being replayed, and whether its `turn/end` is in yet.
    //
    // Paseo stamps every timeline row with the `currentTurnId` its provider set
    // last (`translateTimeline` in the host's plugin-provider), and it only ever
    // sets that from `session.turn`. Replaying without these events left every
    // restored row without a turn id, so the host fell back to treating each
    // `user_message` as a turn start: one prompt became several turn-shaped runs
    // with no reply, and those are exactly the turns that never collapse.
    let replayTurnOpen = false;
    let replayTurnId: string | undefined;
    // Whether this turn's `started` has gone out yet.
    //
    // `turn/start` alone is not evidence that a turn happened: DSH logs it as a
    // log-only bracket, and a rewind's surface replacement deletes the withdrawn
    // turn's *surface* nodes without touching that bracket (`dsh-bridge/lib/
    // surface.js` does not list `turn/start`). Replaying the bracket eagerly
    // therefore announced a turn whose every row had been withdrawn, and the
    // trailing "log ends inside a turn" fallback then closed it as canceled: one
    // phantom empty turn per rewind, on every reopen. The bracket is only
    // announced once the turn actually produces a row, and a turn that never
    // does emits no `session.turn` at all.
    let replayTurnStarted = false;
    const replayMeter = new DshTurnMeter();
    /** Announce the open turn's `started` if its first row is about to go out. */
    const startReplayTurn = (): void => {
      if (!replayTurnOpen || replayTurnStarted || replayTurnId === undefined) return;
      replayTurnStarted = true;
      this.#emitReplayTurn(replayTurnId, "started");
    };
    for (const event of events) {
      const data = isRecord(event.data) ? event.data : {};
      if (event.type === "goal/change" && this.#options.agentId) {
        this.#goalObserver?.change(this.#options.agentId, data, event.seq, true);
      }
      const seq = typeof event.seq === "number" ? event.seq : this.#replaySeq++;
      const timestamp = replayTimestamp(event);
      if (timestamp !== undefined) lastTimestamp = timestamp;
      const eventTime = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : null;
      // Seed the session totals so a resumed agent keeps its 轮/步/token line
      // and matches DSH `dsh-token-meter` across same-step replacements and retries.
      if (event.type === "llm/retry-started") {
        this.#usageFold.onRetryStarted(data);
        if (replayTurnOpen) replayMeter.recordRetryStarted(data);
        continue;
      }
      if (event.type === "assistant/attempt") {
        const buckets = usageBucketsFromRecord(extractAssistantUsageRecord("assistant/attempt", data));
        if (buckets !== null) {
          this.#usageFold.applyBuckets(usageStepKeyOf(data), buckets, {
            closeSlot: streamHasFinishChunk(data.stream),
          });
          if (replayTurnOpen) replayMeter.recordAttempt(data, buckets);
        }
        continue;
      }
      if (event.type === "assistant/message") {
        const buckets = usageBucketsFromRecord(extractAssistantUsageRecord("assistant/message", data));
        this.#accumulateAssistantMessage(data, buckets);
        if (replayTurnOpen) {
          const firstTokenAt = firstTokenTimestampOf(data);
          const decodeMs =
            firstTokenAt !== undefined && eventTime !== null && eventTime >= firstTokenAt
              ? eventTime - firstTokenAt
              : null;
          const stepModel = assistantMessageModel(data);
          const turn = typeof data.turn === "number" ? data.turn : undefined;
          const step = typeof data.step === "number" ? data.step : undefined;
          replayMeter.recordStep({
            ...(turn === undefined ? {} : { turn }),
            ...(step === undefined ? {} : { step }),
            model: stepModel,
            tokens: buckets,
            modelMs: null,
            ttftMs: null,
            decodeMs,
          });
        }
      }
      if (event.type === "tool/call" && replayTurnOpen) {
        const callId = typeof data.callId === "string" ? data.callId : undefined;
        if (callId !== undefined) replayMeter.toolStarted(callId, eventTime);
      }
      if (event.type === "tool/result" && replayTurnOpen) {
        const message = isRecord(data.message) ? data.message : undefined;
        const callId =
          typeof data.toolCallId === "string"
            ? data.toolCallId
            : typeof message?.toolCallId === "string"
              ? message.toolCallId
              : undefined;
        if (callId !== undefined) replayMeter.toolEnded(callId, eventTime);
      }
      if (event.type === "turn/start") {
        // Two open turns in a row cannot come from a healthy log, but a truncated
        // one can end up shaped that way. Close the earlier turn rather than leave
        // a `started` that nothing will ever end — but only a turn that was
        // actually announced, or the "close" would itself announce a phantom.
        if (replayTurnOpen && replayTurnStarted && replayTurnId !== undefined) {
          this.#emitReplayTurn(replayTurnId, "canceled");
        }
        replayMeter.begin(eventTime);
        replayTurnId = historyTurnId(data.turn, seq);
        replayTurnOpen = true;
        replayTurnStarted = false;
        continue;
      }
      if (event.type === "user/message") {
        const source = isRecord(data.source) ? data.source : {};
        // A goal round's prompt is a `user/message` too, but it is DSH's own
        // continuation instruction, not a human turn: it must never become a
        // `user_message` row (there is nothing to rewind from, and it would read
        // as a question nobody asked). The live path draws it through the timeline
        // builder as a compact status row; replaying it through that same builder
        // is what makes the reopened row identical to the live one. Every other
        // non-human source kind is still skipped by `replayRowSource` below.
        if (isGoalRoundSource(source)) {
          const itemTimestamp = timestamp ?? lastTimestamp;
          const items = builder.consume({
            type: event.type,
            seq,
            ...(typeof event.time === "number" ? { time: event.time } : {}),
            data,
          });
          if (items.length > 0) startReplayTurn();
          for (const item of items) {
            this.#options.emit({
              type: "timeline.item",
              sessionId: this.id,
              ...(itemTimestamp === undefined ? {} : { timestamp: itemTimestamp }),
              item,
            });
          }
          continue;
        }
        const rowSource = replayRowSource(source);
        if (rowSource === undefined) continue;
        // `messageRowText`, not `textBlocks`: a prompt that carried only an
        // image has no text block, and skipping it made the user's turn (and its
        // revert token) disappear on every reopen. A genuinely empty message —
        // no blocks at all — still has no row.
        const text = messageRowText(data.content);
        if (text === "") continue;
        startReplayTurn();
        this.#options.emit({
          type: "timeline.item",
          sessionId: this.id,
          ...(timestamp === undefined ? {} : { timestamp }),
          item: {
            type: "user_message",
            id: `user:history:${seq}`,
            text,
            clientMessageId: `history:${seq}`,
            // The DSH event carries the message id the bridge returned, which is
            // exactly the token a live row would carry — so a replayed
            // conversation is rewindable to the same places. A host envelope has
            // no rewind entry of its own: live it is an `agent_message` row,
            // which the daemon never offers to withdraw.
            ...(rowSource === "user" && typeof data.id === "string"
              ? { revertToken: { messageId: data.id } }
              : {}),
          },
        });
        continue;
      }
      const itemTimestamp = timestamp ?? lastTimestamp;
      // Consumed before the bracket is announced: an event that produces no row
      // (`step/end`, `turn/end` of a clean turn) must not be the reason a turn
      // appears on screen.
      const items = builder.consume({
        type: event.type,
        seq,
        ...(typeof event.time === "number" ? { time: event.time } : {}),
        data,
      });
      if (items.length > 0) startReplayTurn();
      for (const item of items) {
        this.#options.emit({
          type: "timeline.item",
          sessionId: this.id,
          ...(itemTimestamp === undefined ? {} : { timestamp: itemTimestamp }),
          item,
        });
      }
      // Close the replayed turn *after* its rows, so the rows DSH's own
      // `turn/end` produces (the error row of a failed turn) stay inside the
      // bracket that carries their turn id.
      if (event.type === "turn/end") {
        if (replayTurnOpen && replayTurnStarted && replayTurnId !== undefined) {
          const state = childTurnState(data.reason);
          const turnMetrics =
            state === "completed" && this.#metricsEnabled ? replayMeter.finish(eventTime, null) : [];
          if (state !== "completed" || !this.#metricsEnabled) replayMeter.reset();
          this.#emitReplayTurn(replayTurnId, state, turnMetrics);
        } else if (replayTurnOpen) {
          replayMeter.reset();
          // A turn whose rows were all withdrawn (a rewind) still has its
          // log-only `turn/end` in the visible log. There is nothing to bracket,
          // and an unpaired terminal would announce a turn nothing opened.
          this.#options.log(
            `replay: turn ${String(replayTurnId)} produced no rows; emitting no session.turn for it`,
          );
        } else {
          replayMeter.reset();
          // A terminal whose start was never replayed cannot be attributed, and
          // emitting a lone terminal would announce a turn nothing opened.
          this.#options.log(
            `replay: ignoring a turn/end with no replayed turn/start (turn ${String(data.turn)})`,
          );
        }
        replayTurnOpen = false;
        replayTurnStarted = false;
        replayTurnId = undefined;
      }
    }
    // A tool whose `tool/result` never arrived needs the same treatment for the
    // same reason, and the root replay used to skip it while the child replay
    // (`child.replay`) did not. The rows come from a *local* builder, so the live
    // builder never learns they exist and no later `turn/end` can close them:
    // a session whose process was killed mid-tool opened with a row that pulsed
    // for the rest of the session and again on every reopen. Idempotent — a log
    // that did reach its `turn/end` has nothing left running.
    for (const item of builder.settleRunningTools()) {
      this.#options.emit({
        type: "timeline.item",
        sessionId: this.id,
        ...(lastTimestamp === undefined ? {} : { timestamp: lastTimestamp }),
        item,
      });
    }
    // A compaction the killed process never closed would otherwise pulse
    // forever: the replay just emitted its `loading` marker and no completion
    // will ever arrive. Replay runs during open, when no compaction of this
    // session can be in flight here — a compaction is driven by a turn or a
    // command, and neither is running yet — so whatever is still loading is a
    // bracket the log never finished. The settle reports that it invented the
    // close.
    for (const item of builder.settleLoadingCompactions()) {
      this.#options.emit({
        type: "timeline.item",
        sessionId: this.id,
        ...(lastTimestamp === undefined ? {} : { timestamp: lastTimestamp }),
        item,
      });
    }
    // The log's last turn never reached its `turn/end` (the process was killed,
    // or the read was cut). Its `started` above would otherwise dangle: Paseo's
    // daemon keeps every turn id it saw started in `activeTurnIds`, and a turn
    // nothing will ever close makes the session look busy for the rest of its
    // life — `connectionClosed` then reports a runtime failure for a session that
    // is merely idle. It is closed as canceled, the same status the child replay
    // gives an interrupted turn, and the same one the settle loops above already
    // assume when they cancel the rows of a turn that will never finish.
    //
    // Only an *announced* turn needs closing: with the `started` deferred to the
    // turn's first row, a trailing bracket that produced no rows was never
    // announced and nothing holds it.
    //
    // Deliberately not gated on `#joinedLiveProcess`: that proves the shared child
    // never stopped, not that *this* conversation's turn is still running, and a
    // reopened session gets no second `session.turn started` to close a turn it
    // was left holding.
    if (replayTurnOpen && replayTurnStarted && replayTurnId !== undefined) {
      this.#options.log(
        `replay: the stored log ends inside turn ${String(replayTurnId)} with no turn/end; ` +
          "closing it as canceled so no turn is left open",
      );
      this.#emitReplayTurn(replayTurnId, "canceled");
    } else if (replayTurnOpen) {
      this.#options.log(
        `replay: the stored log ends inside turn ${String(replayTurnId)} that produced no rows; ` +
          "emitting no session.turn for it",
      );
    }
    // The replay builder is the only place the historical `spawn_teammate` /
    // `list_agents` rows were consumed. Merge its roster into the live builder
    // so the first live `send_message` after a restart/reopen gets the labels;
    // the live builder keeps any descriptions it already learned from live
    // events (merge, not replace).
    this.#timeline.mergeTeamRoster(builder.rosterSnapshot());
    this.#timeline.mergeSubagentState(builder.subagentStateSnapshot());
    this.#syncChildRosters();
    this.#publishSubagentSnapshot();
    this.#emitSessionMetrics();
  }

  /**
   * Seed a replay `TimelineBuilder` with subagent catalog/settlement facts from
   * `events`, plus best-effort measured telemetry (`steps`, `durationMs`,
   * `outputTokens`, `status`, `report`, `preset`, `model`) from referenced child
   * logs within a tight wall-clock budget.
   *
   * Sessions with zero correlated `subagent` / `subagent_fork` calls make zero
   * extra RPCs. Read errors, unavailable logs, or budget expiry degrade cleanly
   * without notices or throws — unmeasured fields are simply omitted.
   */
  async #seedSubagentReplayState(
    builder: TimelineBuilder,
    events: ReadonlyArray<{ type: string; seq?: number; time?: number; data?: unknown }>,
  ): Promise<void> {
    const referencedChildIds = builder.preScanSubagentEvents(events);
    for (const [childId, telemetry] of this.#childTelemetry) {
      builder.recordSubagentTelemetry(childId, telemetry);
    }
    if (referencedChildIds.length === 0 || this.#closed) return;
    const missing = referencedChildIds.filter((childId) => !this.#childTelemetry.has(childId));
    if (missing.length === 0) return;
    const process = this.#process;
    if (process === undefined || typeof process.history !== "function") return;

    const deadline = Date.now() + SUBAGENT_TELEMETRY_REPLAY_BUDGET_MS;
    let budget = CHILD_PREFETCH_BYTES;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!this.#closed) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const index = cursor;
        cursor += 1;
        if (index >= missing.length) return;
        const childId = missing[index];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const history = await Promise.race([
            process.history(childId),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), remaining);
            }),
          ]);
          if (history === undefined || this.#closed || history.available === false) continue;
          const extracted = extractSubagentTelemetryFromEvents(
            history.events,
            history.inheritedEventCount,
          );
          if (this.#subsession && !this.#rootReady && !this.#childBufferWarned && budget > 0
            && this.#prefetchedChildren.size < 64 && history.events.length <= 8192) {
            const bytes = Buffer.byteLength(JSON.stringify(history));
            if (bytes <= budget) {
              budget -= bytes;
              this.#prefetchedChildren.set(childId, history);
            }
          }
          // Match `DshChildSession.replay()`'s exact cold-start proof: on a cold
          // reopen (not joined to a live shared process and not announced live),
          // a readable child log without a terminal `turn/end` (killed mid-turn
          // or never started) cannot still be running and will be closed as
          // `canceled` by `replaySubagents()`. Stamp `canceled` here so the
          // parent `tool_call` row emitted during `replayHistory()` does not
          // stay stuck in `"running"` forever. Durable `subagent-settled` facts
          // still take precedence in `TimelineBuilder`.
          const announcedLive = this.#children.has(childId) || this.#isPendingChild(childId);
          const telemetry: SubagentTelemetry =
            extracted.status === undefined && !this.#joinedLiveProcess && !announcedLive
              ? { ...extracted, status: "canceled" }
              : extracted;
          if (Object.keys(telemetry).length === 0) continue;
          this.#childTelemetry.set(childId, telemetry);
          builder.recordSubagentTelemetry(childId, telemetry);
        } catch {
          // Best-effort telemetry enrichment only; authoritative replay errors
          // belong to `replaySubagents()`.
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    };
    const concurrency = Math.min(SUBAGENT_TELEMETRY_REPLAY_CONCURRENCY, missing.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  /** Emit one replayed root turn boundary (started or a terminal state). */
  #emitReplayTurn(
    turnId: string,
    state: "started" | "completed" | "canceled" | "failed",
    metrics?: readonly ProviderMetric[],
  ): void {
    this.#options.emit({
      type: "session.turn",
      sessionId: this.id,
      turnId,
      state,
      ...(state === "completed" && this.#metricsEnabled && metrics && metrics.length > 0
        ? { metrics }
        : {}),
    });
  }

  /**
   * Rebuild the native subagent tree of a reopened session.
   *
   * Read-only and non-creating: DSH's durable catalog lists reachable children
   * (fork-inherited facts excluded) without loading or resuming any agent, and
   * each child's stored log is replayed into its own view. Children are opened
   * in pre-order so a nested child's parent view exists first. A child's own
   * suffix (past its fork-inherited prefix) is replayed, and its last `turn/end`
   * restores the terminal status, so a finished child is never stuck "running".
   * A suffix with *no* terminal at all (a killed child) is closed as canceled
   * instead of being announced as running — see {@link DshChildSession.replay}.
   * Live children that appear after this are handled by {@link #onChildOpened}.
   */
  async replaySubagents(): Promise<void> {
    try {
      await this.#replayChildTree();
    } finally {
      this.#prefetchedChildren.clear();
    }
  }

  #takeChildHistory(nativeId: string): ChildHistory | undefined {
    const history = this.#prefetchedChildren.get(nativeId);
    this.#prefetchedChildren.delete(nativeId);
    if (!history || this.#childBufferWarned || this.#children.has(nativeId)) return undefined;
    return history;
  }

  #reconcileChildBuffer(nativeId: string, history: ChildHistory): void {
    const pending = this.#pendingChildEvents.filter(item => item.sessionId === nativeId);
    if (pending.length === 0) return;
    const sequences = new Set(pending.flatMap(item =>
      item.kind === "event" && typeof item.event.seq === "number" ? [item.event.seq] : []));
    if (sequences.size === 0) return;
    const seen = new Map<number, string>();
    let lastEnd = -1;
    for (const event of history.events) {
      if (typeof event.seq !== "number") continue;
      if (sequences.has(event.seq)) seen.set(event.seq, event.type);
      if (event.type === "turn/end" && event.seq >= history.inheritedEventCount) lastEnd = event.seq;
    }
    const covered = new Set<typeof pending[number]>();
    const running: typeof pending = [];
    const outputErrors: typeof pending = [];
    const finishCoveredTurn = () => {
      for (const error of outputErrors) covered.add(error);
      outputErrors.length = 0;
    };
    let ended = false;
    for (const item of pending) {
      if (item.kind === "output-error") {
        outputErrors.push(item);
        continue;
      }
      if (item.kind === "status") {
        if (item.status === "running") running.push(item);
        else {
          if (ended) {
            covered.add(item);
            finishCoveredTurn();
          }
          outputErrors.length = 0;
          running.length = 0;
        }
        ended = false;
        continue;
      }
      const { seq, type } = item.event;
      if (typeof seq === "number" && seen.get(seq) === type) {
        if (type === "turn/end" && seq <= lastEnd) finishCoveredTurn();
        if (type === "turn/start" && seq > lastEnd && seq >= history.inheritedEventCount) {
          ended = false;
          running.length = 0;
          continue;
        }
        covered.add(item);
        if ((type === "turn/start" || type === "turn/end") && seq <= lastEnd) {
          for (const status of running) covered.add(status);
          running.length = 0;
          ended = true;
        }
      } else if (type === "turn/start" || type === "turn/end") {
        if (type === "turn/end") outputErrors.length = 0;
        running.length = 0;
        ended = false;
      }
    }
    this.#pendingChildEvents = this.#pendingChildEvents.filter(item => !covered.has(item));
  }

  async #replayChildTree(): Promise<void> {
    if (this.#closed || !this.#subsession) return;
    const process = this.#process;
    if (process === undefined) return;
    let listing: {
      available: boolean;
      subagents: Array<{
        sessionId: string;
        parentSessionId: string;
        mode?: string;
        label?: string;
        /** Archived in DSH's own registry: replaying it would resurrect it. */
        archived?: boolean;
      }>;
      diagnostics?: unknown[];
      error?: { message: string };
    };
    // Hold every child frame for the one RPC below: the ids that belong to a
    // replay are not known until it returns, and a frame dropped in this window
    // can be a terminal (see `#childReplayWindow`).
    this.#childReplayWindow = true;
    try {
      listing = await process.subagents(this.#dshSessionId);
    } catch (error) {
      this.#noticeSubagentEnumerationUnavailable(messageOf(error));
      return;
    } finally {
      // The gap between this and the `#replayPending` assignment below is
      // synchronous, so no frame can be misclassified in between.
      this.#childReplayWindow = false;
    }
    if (!listing.available) {
      // No subagent service composed: an honest empty tree, never a silent
      // "no children" claim. A mounted-but-failed read carries `error`.
      if (listing.error !== undefined) {
        this.#noticeSubagentEnumerationUnavailable(listing.error.message);
      }
      return;
    }
    for (const diagnostic of listing.diagnostics ?? []) {
      this.#options.log(`subagent catalog diagnostic: ${JSON.stringify(diagnostic).slice(0, 200)}`);
    }
    // Frames for these children are buffered (not dropped) while their history
    // round trip runs; each child is released right after its replay so the
    // stored history is emitted before any live continuation.
    this.#replayPending = new Set(
      listing.subagents.filter((subagent) => subagent.archived !== true).map((subagent) => subagent.sessionId),
    );
    // The catalog is a second source of the parent edges, and a more reliable one
    // than the notices: it is read from DSH's own durable headers, so it covers a
    // child whose `child-opened` this session never received (a reopen, or a child
    // announced to a previous provider session). Without it such a child's frames
    // have no lineage to resolve — `rootOf` walks `child -> parent` to a dead end
    // and the frame is dropped, which for a `turn/end` leaves the child running
    // forever. The notice wins when both are present: it is the only source that
    // can name a parent DSH has not materialized yet.
    for (const row of listing.subagents) {
      if (row.archived === true) continue;
      if (typeof row.parentSessionId !== "string" || row.parentSessionId === "") continue;
      if (!this.#childParents.has(row.sessionId)) {
        this.#childParents.set(row.sessionId, row.parentSessionId);
      }
    }
    try {
      for (const row of listing.subagents) {
        if (this.#closed) return;
        // An archived child stays archived: DSH holds that state, Paseo drops what
        // the provider stops reporting, and re-announcing it is precisely what
        // made "archive all" look like it did nothing after a restart.
        if (row.archived === true) continue;
        let history: ChildHistory;
        try {
          history = this.#takeChildHistory(row.sessionId) ?? await process.history(row.sessionId);
        } catch (error) {
          // The same user-visible failure class as the `available:false` branch
          // below, and it used to be the one shape that stayed stderr-only: the
          // child's row is skipped, so a reopened conversation shows no subagent
          // and no reason. The frames held for that child are dropped too — with
          // no view to open they would wait in the replay buffer forever, and
          // every later frame for the same child would be discarded as "unknown
          // subagent session".
          const reason = messageOf(error);
          this.#options.log(`subagent history failed for ${row.sessionId}: ${reason}`);
          if (this.#closed) return;
          this.#noticeChildHistoryUnavailable(row.sessionId, reason);
          this.#replayPending.delete(row.sessionId);
          this.#dropBufferedChild(row.sessionId);
          continue;
        }
        if (this.#closed) return;
        if (history.available === false) {
          // Never replay an unreadable log as "no history": that would guess the
          // child's state (canceled on a cold start, running when adopted). Skip
          // it and say so instead of pretending the child is empty.
          this.#options.log(
            `subagent ${row.sessionId}: history unavailable (${history.error ?? "unknown error"}); skipped`,
          );
          this.#noticeChildHistoryUnavailable(row.sessionId, history.error);
          this.#replayPending.delete(row.sessionId);
          this.#dropBufferedChild(row.sessionId);
          continue;
        }
        // The proof that a child's open turn is still real is live evidence
        // *about that child*: the bridge announced it, or streamed its frames, in
        // this process. Deliberately **not** `#joinedLiveProcess`: joining a
        // process that was already serving conversations says the process never
        // stopped, which is why a run left open in it is still running — but it
        // says nothing about whether *this* child was ever started. Passing it
        // here made a never-started child (a created-but-crashed row) look live
        // and kept it "running" forever, the exact pre-rewind symptom. The adopt
        // case is carried by `replay()`'s own `turnOpen` instead: an open turn in
        // the child's log plus a process that never stopped is the proof.
        // Sampled here, after the history read, so no await can interleave
        // between the check and the replay that consumes it. A notice still
        // *held* (the root has not gone ready yet) is just as much live evidence
        // as an opened view: it came from the bridge during this same open. The
        // tree replay now runs before `session.ready`, which is exactly when a
        // live child can still be sitting in `#pendingOpened` — reading only
        // `#children` then closed the adopted running child as canceled.
        const announcedLive = this.#children.has(row.sessionId) || this.#isPendingChild(row.sessionId);
        // A one-shot child has no label in the durable catalog — DSH only requires
        // one for a continuable child — but the child's own `subagent/descriptor`
        // carries its creation label. Read it from the history *before* opening:
        // a child has no configuration channel, so the title it is opened with is
        // the only one it can ever have, and opening without one leaves Paseo
        // showing "加载中…" forever.
        const label = row.label ?? labelFromHistory(history.events);
        // A replayed row is opened with the label this loop just resolved: the
        // single `session.opened` carries the only title a child can ever have,
        // and this plugin no longer shows a name/path second line at all
        // (`docs/FIELD-NOTES.md` 102, the 2026-11-15 revert).
        const child = this.#openChildNow({
          sessionId: row.sessionId,
          parentSessionId: row.parentSessionId,
          ...(row.mode === undefined ? {} : { mode: row.mode }),
          ...(label === undefined ? {} : { label }),
        });
        if (child === undefined) {
          this.#options.log(`subagent ${row.sessionId} has an unresolved parent ${row.parentSessionId}`);
          this.#replayPending.delete(row.sessionId);
          continue;
        }
        this.#reconcileChildBuffer(row.sessionId, history);
        child.replay(
          history.events,
          history.inheritedEventCount,
          announcedLive,
          this.#hasBufferedTerminal(row.sessionId),
          this.#joinedLiveProcess,
        );
        // The stored history is in: release the frames held during the round trip
        // (their child view now exists) and stop buffering for this child.
        this.#replayPending.delete(row.sessionId);
        this.#flushPendingChildren();
      }
    } finally {
      this.#replayPending.clear();
    }
  }

  /** Report a child whose stored log could not be read (never guess its state). */
  #noticeChildHistoryUnavailable(nativeId: string, error?: string): void {
    this.#options.emit({
      type: "session.notice",
      sessionId: this.id,
      notice: {
        id: `subagent-history-${nativeId}-${String(Date.now())}`,
        severity: "warning",
        title: "子代理历史读取失败",
        description: `子代理 ${nativeId} 的历史未能读取，已跳过重放（${error ?? "未知原因"}）。`,
      },
    });
  }

  /**
   * Surface a failed subagent catalog read on the timeline.
   *
   * Without this, a reopen whose enumeration failed showed a root with no
   * subagent rows and no explanation — indistinguishable from a session that
   * never had any. Both shapes end here: the RPC rejecting and the bridge
   * answering `available:false` with an error.
   *
   * @param reason - the runtime's message, shown verbatim.
   */
  #noticeSubagentEnumerationUnavailable(reason: string): void {
    this.#options.log(`subagent enumeration failed: ${reason}`);
    this.#options.emit({
      type: "session.notice",
      sessionId: this.id,
      notice: {
        id: `subagent-catalog-${String(Date.now())}`,
        severity: "warning",
        title: "子代理列表读取失败",
        description: `重开会话时读不到子代理目录（${reason}）；本次没有重建子代理行，已有对话不受影响。`,
      },
    });
  }

  #presetDisplayName(id: string): string {
    const matched = this.#presetOptions.find((option) => option.value === id)?.label;
    if (matched !== undefined) {
      return matched.endsWith(PRESET_UNAVAILABLE_MARK)
        ? matched.slice(0, -PRESET_UNAVAILABLE_MARK.length)
        : matched;
    }
    return presetLabel(id);
  }

  /**
   * Surface a refused preset switch on the timeline.
   *
   * Every refusal on the real path throws, so this is reached from the caller's
   * `catch`: the bridge's `resolvePreset` throws for a preset the registry
   * reports `broken`, and the registry's `select` throws `agent-preset/locked`
   * once the session has started. The session keeps the preset it was running,
   * the provider re-emits `session.config`, and the composer snaps back — so
   * without this notice the snap-back is the user's only feedback and the picker
   * looks broken rather than refused.
   *
   * Locking after the first turn is normal DSH 0.3.0 behaviour rather than a
   * runtime fault, so that case is surfaced as a gentle `info` reminder telling
   * the user to pick the preset in a new session before the first message (and
   * clarifying that model / thinking / plan / permission still switch live).
   * Genuine failures (e.g. a `broken` or missing preset) remain loud `error`
   * notices.
   *
   * @param requested - the preset id the user picked.
   * @param current - the preset the session still runs, or `null` when the
   *   profile exposes no readable preset catalog.
   * @param reason - the runtime's message, shown verbatim on genuine errors.
   */
  #noticePresetChangeRejected(requested: string, current: string | null, reason: string): void {
    if (isPresetLockedMessage(reason)) {
      const requestedLabel = this.#presetDisplayName(requested);
      const currentLabel = current === null ? null : this.#presetDisplayName(current);
      this.#options.emit({
        type: "session.notice",
        sessionId: this.id,
        notice: {
          id: `preset-${String(Date.now())}`,
          severity: "info",
          title: "当前会话预设已锁定",
          description: currentLabel === null
            ? `会话开始后预设不可更改，本会话继续按当前预设运行。如需使用「${requestedLabel}」，请新建会话并在发送首条消息前选择（模型、思考档位、计划模式与权限仍可随时切换）。`
            : `会话开始后预设不可更改，本会话仍使用「${currentLabel}」。如需使用「${requestedLabel}」，请新建会话并在发送首条消息前选择（模型、思考档位、计划模式与权限仍可随时切换）。`,
        },
      });
      return;
    }
    this.#options.emit({
      type: "session.notice",
      sessionId: this.id,
      notice: {
        id: `preset-${String(Date.now())}`,
        severity: "error",
        title: "切换预设失败",
        description: current === null
          ? `无法把预设切换为「${requested}」（${reason}）；本会话按当前预设运行。`
          : `无法把预设切换为「${requested}」（${reason}）；本会话仍使用预设「${current}」。`,
      },
    });
  }

  /** Drop held frames of a child that will not be opened. */
  #dropBufferedChild(nativeId: string): void {
    this.#pendingOpened = this.#pendingOpened.filter((payload) => payload.sessionId !== nativeId);
    this.#pendingChildEvents = this.#pendingChildEvents.filter((item) => item.sessionId !== nativeId);
  }

  /** Whether this child's terminal already arrived and is held for delivery. */
  #hasBufferedTerminal(nativeId: string): boolean {
    for (const item of this.#pendingChildEvents) {
      if (item.sessionId !== nativeId || item.kind !== "event") continue;
      if (item.event.type === "turn/end") return true;
    }
    return false;
  }

  /** Accept one prompt and start its turn. */
  async prompt(prompt: ProviderPrompt): Promise<void> {
    // The first prompt is the moment a create-panel selection becomes real: the
    // draft session Paseo opens to render that menu never prompts, so the parked
    // values must not be written on open (see `#pendingDshSettings`). Failures
    // are a timeline warning inside the method — they never block the turn.
    await this.applyPendingDshSettings();
    // A slash-menu pick arrives as a command, not a message. DSH commands and
    // skills share the menu but not the execution path, so branch on the kind
    // the catalog recorded rather than on the name.
    if (prompt.input.type === "command") {
      const args = prompt.input.arguments ?? "";

      if (this.#commandKinds.get(prompt.input.name) === "command") {
        await this.#runCommand(prompt.clientMessageId, prompt.input.name, args);
        return;
      }

      // A skill (or an unrecognized name): hand DSH the bare `/name` line. Its
      // skill tool injects a user-invocable skill from exactly that token.
      const line = slashLine(prompt.input.name, args);
      return this.#submitPrompt(prompt, line, [{ type: "text", text: line }]);
    }

    // Paseo and the bridge already agree on the text/image block shape, so the
    // blocks ride through untouched. They used to be collapsed to a text label,
    // which silently discarded every non-text attachment.
    //
    // The translation can fail: Paseo's `ProviderContent` is wider than DSH's
    // block set (`uploaded_file`, `review`, `forge_*`, `github_*` all ride in on
    // the same prompt, and only `image` is gated by a capability bit). A throw
    // here used to escape `prompt()` entirely and land in the connection's
    // fallback catch, which reports `session.runtime_failed` — terminal for the
    // daemon: it rejects the pending prompt, drops the session and spawns a fresh
    // `dsh` for the same native id, while the old process and this DshSession
    // stayed behind. One unsupported block killed the conversation. A prompt that
    // cannot be translated is a failed *prompt*, which is what this now says.
    let blocks: Array<Record<string, unknown>>;
    try {
      blocks = prompt.input.content.map(toDshContent);
    } catch (error) {
      this.#emitPromptFailed(prompt.clientMessageId, error);
      return;
    }
    // The row's own text: the text blocks when there are any, otherwise the
    // kinds of the blocks that have no text (an image-only prompt). The live row
    // and the replayed row are built by the same rule, so a reopened
    // conversation shows the same messages the live one did.
    return this.#submitPrompt(prompt, messageRowText(blocks), blocks);
  }

  async #submitPrompt(prompt: ProviderPrompt, label: string, blocks: Array<Record<string, unknown>>): Promise<void> {
    const process = this.#require();
    const delivery = prompt.delivery === "steer" && this.#turnId !== null ? "steer" : "auto";
    const issuedTurn = this.#openTurnId(prompt.clientMessageId, prompt.delivery);
    const turnId = this.#turnId ?? `turn:${prompt.clientMessageId}`;
    if (this.#admission && this.#admission.turnId !== turnId) this.#releaseAdmission();
    const admission = this.#admission ??= { turnId, pending: 0, events: [], bytes: 0, decodedBytes: 0, rows: 0, ended: false };
    admission.pending++;
    try {
      let reply: { messageId?: string; sourceKind?: string };
      try {
        reply = await process.prompt(this.#dshSessionId, label, blocks.length === 0 ? undefined : blocks, prompt.delivery);
      } catch (error) {
        if (issuedTurn && !this.#turnStarted && this.#turnId === turnId) this.#turnId = null;
        this.#emitPromptFailed(prompt.clientMessageId, error);
        return;
      }
      if (this.#closed || this.#admission !== admission) {
        this.#emitPromptFailed(prompt.clientMessageId, new Error("turn ended before prompt admission"));
        return;
      }
      if (isUserSource(reply.sourceKind)) {
        this.#emitUserMessage(
          prompt.clientMessageId,
          label,
          reply.messageId === undefined ? undefined : { messageId: reply.messageId },
        );
      }
      if (prompt.clearPendingPermissions === true) this.#clearPendingPermissionsForSteer();
      this.#emitPromptAccepted(prompt.clientMessageId, delivery, turnId);
    } finally {
      if (--admission.pending === 0 && this.#admission === admission) this.#releaseAdmission();
    }
  }

  #releaseAdmission(): void {
    const admission = this.#admission;
    this.#admission = undefined;
    if (!admission) return;
    let incomplete = false;
    for (const held of admission.events) {
      let event: ProviderEvent;
      if (Buffer.isBuffer(held)) {
        try {
          event = JSON.parse(inflateRawSync(held, { maxOutputLength: ADMISSION_DECODE_BYTES }).toString());
        } catch {
          incomplete = true;
          continue;
        }
      } else event = held;
      if (incomplete && event.type === "session.turn" && event.state !== "started") {
        if (event.state !== "canceled") event = { ...event, state: "failed", error: { message: "Incomplete buffered output" } };
        incomplete = false;
      }
      this.#options.emit(event);
    }
    if (incomplete) this.#onOutputError("Incomplete buffered output", this.#dshSessionId);
    if (admission.controlsFull) this.#options.emit({
      type: "session.runtime_failed", sessionId: this.id,
      error: { message: "Turn boundary buffer exhausted while waiting for prompt receipt" },
    });
  }

  /**
   * Run one registered command for a prompt.
   *
   * A command answers with its own timeline items instead of a model turn, so
   * this settles the prompt result itself and never opens a turn. The transcript
   * echoes the same line the runtime ran, built from the registered name.
   */
  async #runCommand(clientMessageId: string, name: string, args: string): Promise<void> {
    this.#emitUserMessage(clientMessageId, slashLine(name, args));
    try {
      const result = await this.#require().runCommand(this.#dshSessionId, name, args);
      if (result.kind === "error") throw new Error(result.text ?? `/${name} failed`);
    } catch (error) {
      this.#emitPromptFailed(clientMessageId, error);
      return;
    }
    this.#options.emit({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId,
      result: { type: "completed" },
    });
  }

  #emitUserMessage(clientMessageId: string, text: string, token?: { messageId: string }): void {
    this.#options.emit({
      type: "timeline.item",
      sessionId: this.id,
      // `revertToken` is opaque to Paseo: it caches it per row and hands it back
      // when the user rewinds from that row (provider capability
      // `session.revert.*`). The prompt path emits this row once, after the
      // bridge named the DSH message, so the token is always present; command
      // rows carry none because DSH has no user/message for them.
      item: {
        type: "user_message",
        id: `user:${clientMessageId}`,
        text,
        clientMessageId,
        ...(token === undefined ? {} : { revertToken: token }),
      },
    });
  }

  #emitPromptFailed(clientMessageId: string, error: unknown): void {
    this.#options.emit({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId,
      result: { type: "failed", error: { message: messageOf(error) } },
    });
  }

  /**
   * Issue the id for the turn a prompt is about to open, before the bridge is
   * asked to start it.
   *
   * Paseo binds `activeForegroundTurnId` to the turn id the *first* prompt
   * result names (`startPendingForegroundTurn` → `openActiveTurn`), and it
   * suppresses the provider's own later `session.turn started` for that turn.
   * Only a steer that repeats that exact id is admitted.
   *
   * In real DSH the running status arrives first: `agent.followup()` enters the
   * running phase synchronously and the bridge writes that notification before
   * the prompt reply, so {@link #onStatus} has already set `#turnId` by the time
   * {@link #emitPromptAccepted} runs. Issuing the id here makes the two values
   * equal by construction instead of depending on that cross-process ordering —
   * defensive today, and the anchor the regression pins.
   *
   * A steer never opens a turn and must never move the id it steers, so it is
   * left alone here.
   *
   * @returns whether the id was issued here, so the caller can clear it again
   * when the prompt fails to start a turn.
   */
  #openTurnId(clientMessageId: string, delivery: "auto" | "steer"): boolean {
    if (delivery === "steer" || this.#turnId !== null) return false;
    this.#turnId = `turn:${clientMessageId}`;
    // The id is issued before the bridge starts the turn, so no `turn/end` can
    // belong to it yet; the previous turn's state must not leak into it. The
    // turn has not *started* either — the per-turn counters reset on the running
    // status, which is the only event that proves a turn really opened.
    this.#turnEndState = null;
    this.#turnStarted = false;
    return true;
  }

  /**
   * Report one accepted prompt back to Paseo.
   *
   * A steer lands inside the turn that is already running, and Paseo's daemon
   * counts it as delivered only when the provider answers `steer` naming the
   * exact turn being steered (`PluginProviderSession.steerActiveTurn` requires
   * `result.type === "steer" && result.turnId === expectedTurnId`). That
   * expected id is the one this plugin returned for the prompt that started the
   * turn, so it is the only value that can satisfy the match. Answering `turn`
   * made every steer read as unavailable; the daemon then falls back to
   * `replaceAdmittedForegroundTurn`, which cancels the running turn and re-sends
   * the message — so the same text is injected once as a steer and then a second
   * time as the replacement turn's prompt.
   *
   * `#turnId` is that id: {@link prompt} issues it through {@link #openTurnId}
   * before the bridge starts the turn, and {@link #onStatus} reuses it when the
   * running status arrives. With no turn running there is nothing to steer, so
   * the honest answer is still `turn`: reporting `steer` there would claim a turn
   * that does not exist.
   */
  #emitPromptAccepted(clientMessageId: string, delivery: "auto" | "steer", turnId: string): void {
    if (delivery === "steer") {
      this.#options.emit({
        type: "session.prompt_result",
        sessionId: this.id,
        clientMessageId,
        result: { type: "steer", turnId },
      });
      return;
    }
    // A steer with no running turn, or a turn-opening prompt whose id was not
    // pre-issued: fall back to a fresh id of its own.
    this.#options.emit({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId,
      result: { type: "turn", turnId },
    });
  }

  /** Apply a composer change: model, mode, thinking option or settings. */
  async configure(changes: ProviderConfigChanges): Promise<void> {
    const process = this.#require();
    const requestedOptions = changes.providerOptions ?? {};
    const toggles = new Map(this.#dshSettings.map(item => [dshSettingId(item), item]));
    for (const [id, value] of Object.entries(requestedOptions)) {
      if (id === OPTION_PERMISSION || id === OPTION_PRESET) {
        if (value !== null && typeof value !== "string") {
          throw new Error(`option "${id}" must be a string; got ${JSON.stringify(value)}`);
        }
      } else if (!toggles.has(id)) {
        throw new Error(`unknown provider option "${id}"`);
      } else if (value !== null && dshSettingBooleanValue(value) === undefined) {
        throw new Error(dshSettingUnexpectedValueMessage(id));
      }
    }

    if (changes.model !== undefined && changes.model !== null) {
      const next = parseRoute(changes.model, this.#route);
      const applied = await process.setConfig(this.#dshSessionId, {
        provider: next.provider,
        model: next.model,
        reasoningEffort: next.reasoningEffort ?? null,
      });
      // Commit only after the runtime's receipt. The receipt is also the source
      // for the effort the new route actually runs with: a bare model switch
      // submits `reasoningEffort: null` (a route id carries no level), so the
      // backend clears the old selection and the composer must stop advertising
      // it. Leaving `#thinkingOption` untouched reported the previous model's
      // level against a route that no longer has one.
      this.#route = {
        provider: applied.provider,
        model: applied.model,
        ...(applied.reasoningEffort === null ? {} : { reasoningEffort: applied.reasoningEffort }),
      };
      this.#thinkingOption = applied.reasoningEffort === null ? undefined : applied.reasoningEffort;
      // The route change invalidates any occupancy poll still in flight: its
      // answer describes the previous model's capacity and must not overwrite
      // the new one's. `refreshUsage` below issues the replacement poll. This
      // runs after the await on purpose — a refused switch changed nothing, so
      // there is no stale readout to clear and Paseo keeps showing the old,
      // still-correct numbers instead of an empty composer.
      this.#usageGeneration += 1;
      this.#emitUsage({}, true);
    }

    if (changes.thinkingOption !== undefined) {
      const requested =
        changes.thinkingOption === null || changes.thinkingOption === "" ? undefined : changes.thinkingOption;
      // The runtime rejects a whole turn when handed an effort the model does not
      // declare, and Paseo can carry a stale selection across a model switch.
      // Serve only what this model advertises and drop anything else.
      const supported = this.#supportedEfforts();
      const effort = requested !== undefined && supported.includes(requested) ? requested : undefined;
      if (requested !== undefined && effort === undefined) {
        this.#options.log(
          `ignoring unsupported thinking option "${requested}" for ${this.#route.provider}/${this.#route.model}`,
        );
      }
      const applied = await process.setConfig(this.#dshSessionId, {
        provider: this.#route.provider,
        model: this.#route.model,
        reasoningEffort: effort ?? null,
      });
      this.#route = {
        provider: applied.provider,
        model: applied.model,
        ...(applied.reasoningEffort === null ? {} : { reasoningEffort: applied.reasoningEffort }),
      };
      // Read the effort back from the receipt rather than committing the request:
      // the backend is the authority on what it applied (and on clearing it).
      this.#thinkingOption = applied.reasoningEffort === null ? undefined : applied.reasoningEffort;
    }

    if (changes.mode !== undefined && changes.mode !== null) {
      const wanted = changes.mode === "plan";
      // A mode outside the catalog's list cannot be applied: the profile composes
      // no service for it. Refuse loudly instead of reporting a mode the runtime
      // never entered — Paseo would otherwise offer a Plan toggle on a session
      // that can only run build.
      if (wanted && !this.#planAdvertised) {
        throw new Error(
          `mode "plan" is not available in this profile; `
            + `advertised modes: ${this.#modes.map((mode) => mode.id).join(", ") || "(none)"}`,
        );
      }
      const applied = await process.setPlan(this.#dshSessionId, wanted);
      // The mode is committed only once the runtime answered. `plan-mode.set`
      // logs the switch immediately between turns, but inside an open turn it
      // *queues* it: `active` still reports the logged state and `pending`
      // carries the accepted selection. Both accept the user's pick, so prefer
      // the runtime's own value when it agrees and the queued selection when it
      // does not — a refusal throws and leaves the previous mode in place.
      const accepted = applied.active === wanted ? wanted : applied.pending === wanted ? wanted : applied.active === true;
      this.#mode = accepted ? "plan" : "build";
    }

    // 0.16 sends option changes under `providerOptions` only. This provider
    // reports `controls`/`providerOptions` (see {@link configState}), which takes
    // the host out of its legacy-`settings` mode, so the deprecated field is
    // never filled (`applyOptions` in the host's `plugin-provider.js`). Every key
    // here must be applied or the whole request fails — the host states that, and
    // half-applying a composer with several selects would leave the UI lying.
    //
    // `null` asks to "return the key to the provider's own default". None of
    // these keys is such a default: `preset` and `permission` are DSH's own
    // current values and a `dsh:` switch is the profile's global one, so there is
    // nothing of ours to clear. A `null` is therefore skipped, with one log line;
    // the config emitted after this call carries the runtime's value back and the
    // composer snaps to it instead of showing a default that does not exist.
    const requestedPermission = requestedOptions[OPTION_PERMISSION];
    if (
      typeof requestedPermission === "string" &&
      requestedPermission !== "" &&
      requestedPermission !== this.#permission
    ) {
      // Switch the preset through DSH's projection API rather than its
      // `/permission` command: both own the sandbox mode and approval policy, but
      // only the command appends `command/run`/`command/done`, which Paseo would
      // show as a row the user never typed.
      const applied = await process.setPermission(this.#dshSessionId, requestedPermission);
      this.#permission = applied.current ?? requestedPermission;
    }

    const requestedPreset = requestedOptions[OPTION_PRESET];
    if (
      typeof requestedPreset === "string" &&
      requestedPreset !== "" &&
      requestedPreset !== this.#preset
    ) {
      // A preset is a creation-time choice; DSH refuses the change once the
      // session's first turn has started. On refusal keep the real value and
      // report it: the caller re-emits config, so the composer snaps back, and a
      // silent snap-back reads as a broken picker rather than a refusal.
      //
      // Every refusal on the real path throws, so the catch below is the whole
      // detection story — there is no "succeeds but keeps the old value" shape to
      // compare a receipt against. `resolvePreset` throws for a preset the
      // registry reports `broken` (`dsh-bridge/lib/server.js:1608-1610`) and the
      // registry's `select` throws `agent-preset/locked` once the session has
      // started (`dsh-agent-preset-registry/lib/index.js:753`); on success the
      // receipt is the requested id by construction, because `setPreset` records
      // `applied ?? resolved` and `currentPreset` reads that record first
      // (`server.js:1666-1667`). If the bridge ever changes to a silent refusal
      // (a receipt naming the old preset instead of a throw), a receipt
      // comparison has to be added back here.
      //
      // Only a live session reports. The provider applies a *saved* preset
      // through this same method before `session.ready`, then reads the value
      // back and raises its own open warning when they differ; announcing here
      // as well would put two notices on the timeline for one refusal.
      try {
        const applied = await process.setConfig(this.#dshSessionId, { preset: requestedPreset });
        const nextPreset = applied.preset ?? requestedPreset;
        const presetChanged = nextPreset !== this.#preset;
        this.#preset = nextPreset;
        if (presetChanged && this.#rootReady) {
          // Different presets expose different slash commands and skills
          // (e.g. Web `standard` vs `chat`): refresh the composer menu and
          // dispatch table after the switch.
          void this.loadCommands().catch((err) => {
            this.#options.log(`refreshing slash commands after preset change failed: ${messageOf(err)}`);
          });
        }
      } catch (error) {
        const message = messageOf(error);
        this.#options.log(`preset change rejected: ${message}`);
        if (this.#rootReady) this.#noticePresetChangeRejected(requestedPreset, this.#preset, message);
      }
    }

    // Simple third-party DSH switches. Their values are GLOBAL — the profile's
    // settings document, shared by every session of this child — so the write
    // goes to DSH's own settings writer through the bridge and the receipt is
    // the authority. The composer only ever shows what the runtime committed.
    //
    // The composer sends the select value (`"on"`/`"off"`); a boolean is still
    // accepted because Paseo can hand back a value persisted while this row was
    // a toggle. The bridge contract stays boolean either way.
    for (const [id, requested] of Object.entries(requestedOptions)) {
      if (!id.startsWith(DSH_SETTINGS_ID_PREFIX)) continue;
      if (requested === null) {
        // See the block comment above: the runtime's value is the only default
        // this key has, so a reset request has nothing to write. Also clear any
        // parked create-panel pick so the composer snaps back to the runtime
        // value instead of keeping the parked choice.
        this.#clearPendingDshSetting(id);
        this.#options.log(`ignoring reset request for DSH setting "${id}"; the runtime value is the only default`);
        continue;
      }
      const requestedValue = dshSettingBooleanValue(requested);
      if (requestedValue === undefined) {
        throw new Error(dshSettingUnexpectedValueMessage(id));
      }
      // An explicit live configure supersedes any parked create-panel pick for
      // this key — including toggling back to the runtime value (no write
      // needed) or a refused write (whose catch republishes the runtime value).
      this.#clearPendingDshSetting(id);
      const item = this.#dshSettings.find((candidate) => dshSettingId(candidate) === id);
      if (item === undefined) {
        throw new Error(`DSH setting "${id}" is no longer available`);
      }
      if (requestedValue === item.field.value) continue;
      // Send the value the composer displayed as the value-layer precondition on
      // top of the revision: the bridge refuses the write when the runtime no
      // longer shows it, which is exactly the stale click this protects against.
      const applied = await process.settingsSet(
        item.ns,
        item.field.path,
        requestedValue,
        item.field.revision,
        item.field.value,
      );
      if (!applied.ok) {
        // Expected refusals are values: word each code for the user instead of
        // collapsing them into one generic configure failure.
        throw new Error(
          dshSettingFailureLine(
            dshSettingLabel(item),
            dshSettingFailureCopy(applied.error.code, applied.error.message),
          ),
        );
      }
      item.field = applied.field;
    }

    // A model switch changes capacity; a mode switch does not, but both end
    // with the composer asking for a current readout, so one refresh covers it.
    void this.refreshUsage();
  }

  /** Answer a pending question card. */
  resolvePermission(permissionId: string, response: ProviderPermissionResponse): void {
    const entry = this.#pendingPermissions.get(permissionId);
    if (entry === undefined) {
      if (!this.#closed && permissionId.includes(":question-card:")) {
        this.#options.emit({ type: "session.notice", sessionId: this.id, notice: {
          id: `${permissionId}:expired`, severity: "warning", title: "问题已失效", description: "这次回答未送达，请使用当前待答卡片。",
        } });
      }
      return;
    }
    this.#pendingPermissions.delete(permissionId);
    // Attribute the resolution to the session that asked: a native subagent's
    // card must resolve on the child, not the parent.
    this.#options.emit({ type: "session.permission_resolved", sessionId: entry.sessionId, permissionId });
    entry.resolve(response);
    // Deny-and-stop: the host sets `interrupt` when the user chose to stop rather
    // than merely answer. Without this the model kept running after the user
    // stopped it — the card was answered, so nothing failed and nothing said so.
    if (response.behavior === "deny" && response.interrupt === true) {
      this.#interruptAfterDenial(entry.sessionId);
    }
  }

  /**
   * Cancel the turn that asked for a card the user denied with "stop".
   *
   * The card remembers the session that asked (the root, or a native child whose
   * card was promoted into this one), because that is what the interruption must
   * target: deny-and-stop on a promoted child card stops only that child, while a
   * root card stops the root turn.
   *
   * A root interruption goes through {@link interrupt}, which owns the local
   * settle/fallback bookkeeping; a child's turn is canceled by its own DSH session
   * id through the bridge, because a child view is read-only from Paseo and DSH's
   * own `turn/end` (canceled) is what settles its row. Note that this fork's
   * bridge does not (yet) carry the child-cancel branch upstream's does, so a real
   * bridge answers the child cancel with "unknown or not-yet-created session" —
   * the attempt is still the only protocol the plugin can make, and the failure is
   * logged (see docs/FIELD-NOTES.md, "拒绝并停止").
   *
   * An interruption that fails is logged, never swallowed: a stop the user asked
   * for and the runtime refused is exactly what someone has to be able to find.
   */
  #interruptAfterDenial(ownerSessionId: string): void {
    if (ownerSessionId === this.id) {
      this.interrupt().catch((error: unknown) => {
        this.#options.log(`interrupt after denial failed: ${messageOf(error)}`);
      });
      return;
    }
    const child = this.#childByProviderId.get(ownerSessionId);
    if (child === undefined) {
      this.#options.log(`interrupt after denial skipped: no live child view for ${ownerSessionId}`);
      return;
    }
    let cancel: Promise<void>;
    try {
      cancel = this.#require().cancel(child.nativeId, INTERRUPT_ACK_TIMEOUT_MS);
    } catch (error) {
      this.#options.log(`interrupt after denial of subagent ${child.nativeId} failed: ${messageOf(error)}`);
      return;
    }
    cancel.catch((error: unknown) => {
      this.#options.log(`interrupt after denial of subagent ${child.nativeId} failed: ${messageOf(error)}`);
    });
  }

  /**
   * Answer every card this session is still blocked on, because the user typed a
   * message instead of clicking one.
   *
   * Paseo's own adapters do exactly this when a steer carries
   * `clearPendingPermissions` (`clearPendingPermissionsForSteer` in its Codex and
   * pi agents): deny with one fixed sentence, since the user's message is the
   * answer that follows. The daemon sends the flag on every steer; ignoring it
   * left the request in the daemon's `pendingPermissions` map forever — the card
   * stays pending in the UI and in `getPendingPermissions()`, which is also what
   * a reopen restores — while the promise held here never settled, so a
   * later click answered a question nobody was waiting for.
   */
  #clearPendingPermissions(message: string): void {
    for (const permissionId of [...this.#pendingPermissions.keys()]) {
      this.resolvePermission(permissionId, { behavior: "deny", message });
    }
  }

  #withdrawQuestions(error: Error, turnId?: string): void {
    for (const entry of [...this.#pendingPermissions.values()]) {
      if (turnId === undefined || entry.turnId === turnId) entry.cancel?.(error);
    }
  }

  #clearPendingPermissionsForSteer(): void {
    this.#clearPendingPermissions("The user answered with a message instead of approving. Their message follows.");
  }

  /**
   * Cancel the running turn. The session and its history survive, so the
   * conversation stays continuable — killing the process stranded it instead.
   *
   * The bridge's ack is bounded: a reloaded/unresponsive bridge can leave
   * `session/cancel` unanswered for the transport's 120 s default, which is
   * beyond the daemon's 2 s run-settlement window and made a replace fail with
   * "active run cancellation was not acknowledged".
   */
  async interrupt(): Promise<void> {
    const process = this.#require();
    const turnId = this.#turnId;
    const cancel = process.cancel(this.#dshSessionId, INTERRUPT_ACK_TIMEOUT_MS);
    try {
      await cancel;
    } catch (error) {
      if (isRecord(error) && error.delivery === "not_sent") throw error;
      if (turnId === null || this.#turnId !== turnId || !this.#cancelTurnLocally()) throw error;
    }
    if (this.#turnId !== null && this.#turnId !== turnId) return;
    // A cancelled turn's pending question cards can never be answered: DSH aborts
    // the question with the turn, and the bridge drops its pending request without
    // telling this process, so a later click would answer nobody. Deny them here —
    // the same resolution the daemon applies when it interrupts a run — which also
    // releases the promise this session holds for each card instead of keeping it
    // until the session closes.
    this.#clearPendingPermissions("The turn was interrupted, so this question is no longer waiting for an answer.");
  }

  /**
   * Leave the shared process.
   *
   * Two things happen, in this order, and neither is optional:
   *
   * 1. `closeSession` — detach this session's handlers *and* tell the bridge to
   *    drop its ten session-keyed tables. Detaching alone would leave them to grow
   *    for the life of a process that now outlives every conversation, and the
   *    bridge deliberately keeps `sessionCwd`/`sessionRoutes`/`initializedSessions`
   *    so a resume inside the same process still has its route.
   * 2. `releaseProcess` — give the claim back. The provider owns the reference
   *    count and retires the child only when the last session has left it. A
   *    session must never shut the child down itself: that would end every other
   *    conversation running in it.
   *
   * @param options - `park: false` marks a connection-level teardown. It no longer
   *   changes the outcome (there is no per-session process to park), but it stays
   *   in the signature because the provider's teardown passes it.
   */
  async close(options: { park?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    // A normal plugin reload closes the session while a turn may still be
    // running. Paseo's run ledger only settles from a live terminal event, and
    // nothing else will arrive after this process detaches — so settle it here,
    // before the close, with the same `canceled` signal a real interrupt uses.
    this.#cancelTurnLocally();
    this.#withdrawQuestions(new Error("question session closed"));
    this.#closed = true;
    this.#clearDeferredDuringStream();
    this.#subagentCallTurns.clear();
    this.#subagentCardListeners.clear();
    this.#childTelemetry.clear();
    this.#prefetchedChildren.clear();
    clearTimeout(this.#usageRefreshTimer);
    this.#clearUsageReplays();
    const process = this.#process;
    this.#process = undefined;
    if (process === undefined) {
      // Either the session never opened, or an `open()` whose acquire is still
      // in flight lands here. In the latter case `open()` re-checks `#closed`
      // after its acquire resolves and returns the claim itself (see there), so
      // there is nothing to return from this call and nothing to detach — the
      // session never attached to the child.
      return;
    }
    try {
      await process.closeSession(this.#dshSessionId);
    } catch (error) {
      // Teardown must not turn into a user-visible failure: the child may already
      // be dying. The log line is what keeps a leaked bridge table diagnosable.
      this.#options.log(`closing ${this.#dshSessionId} in the bridge failed: ${messageOf(error)}`);
    }
    this.#options.releaseProcess?.(process);
  }

  /**
   * Whether Paseo may release this runtime now without ending DSH work.
   *
   * Paseo asks after a session has been idle for an hour, having already ruled
   * out its own foreground work. What it cannot see runs inside the DSH process
   * — a background shell, a running subagent, a scheduled reminder — and
   * releasing a session ends that session's agent and the native subagents below
   * it. The bridge answers from DSH's own archive admission
   * (`workspace/session-activity`); this only maps the Paseo provider id to the
   * native one. A closed session has no process left, so nothing can be lost.
   *
   * Coverage includes native children, because a child's runtime is a session
   * too: Paseo asks every agent's session, and the child's own jobs live under
   * the child's native id (a job belongs to the session that started it).
   *
   * @param sessionId - the Paseo provider session id (this root or a native child).
   * @returns true when nothing DSH runs would be lost.
   */
  async canStopRuntime(sessionId = this.id): Promise<boolean> {
    if (this.#closed) return true;
    const native = sessionId === this.id ? this.#dshSessionId : this.#requireChild(sessionId).nativeId;
    const activity = await this.#require().activity(native);
    if (activity.length > 0) {
      this.#options.log(`kept ${sessionId} running for DSH work: ${describeActivity(activity)}`);
    }
    return activity.length === 0;
  }

  #require(): DshProcess {
    if (this.#process === undefined || this.#closed) {
      throw new Error(`session ${this.id} is not open`);
    }
    return this.#process;
  }

  #onOutputError(message: string, sessionId: string): void {
    if (this.#closed) return;
    const child = this.#children.get(sessionId);
    if (child) child.outputError(message);
    else if (sessionId === this.#dshSessionId || sessionId === "") {
      if (this.#turnId !== null) this.#outputError = message;
    } else if (this.#subsession && (!this.#rootReady || this.#childReplayWindow || this.#replayPending.has(sessionId) || this.#isPendingChild(sessionId))) {
      this.#bufferChildEvent({ kind: "output-error", sessionId, message });
      return;
    }
    this.#options.emit({
      type: "session.notice",
      sessionId: child?.id ?? this.id,
      notice: {
        id: `output-incomplete-${randomUUID()}`,
        severity: "error",
        title: LOCALE === "zh-CN" ? "会话输出不完整" : "Session output incomplete",
        description: message,
      },
    });
  }

  #onStatus(status: string, sessionId: string): void {
    if (this.#closed) return;
    // A native subagent child runs in the same process; its lifecycle must not
    // move the parent's turn state.
    const sid = sessionId === "" ? this.#dshSessionId : sessionId;
    if (sid !== this.#dshSessionId) {
      if (!this.#subsession) return;
      const child = this.#children.get(sid);
      if (child !== undefined) {
        child.status(status);
        return;
      }
      // Not open yet: hold the status while its history replay is in flight (the
      // replay-time mirror of the `#rootReady` gate below), or while the child
      // listing that names those replays is still being read.
      if (this.#childReplayWindow || this.#replayPending.has(sid)) {
        this.#bufferChildEvent({ kind: "status", sessionId: sid, status });
        return;
      }
      // Not open yet: hold the status if the root is still opening, or if this
      // child is already a known-but-unparented notice. Otherwise it is a ghost.
      if (!this.#rootReady || this.#isPendingChild(sid)) {
        this.#bufferChildEvent({ kind: "status", sessionId: sid, status });
        return;
      }
      this.#options.log(`ignoring status for unknown subagent session ${sid}`);
      return;
    }
    if (status === "running") {
      // The turn actually started now. `#turnId` may already be set — `prompt()`
      // issues the id before the bridge is asked to start the turn (Paseo binds
      // the id named by the first prompt result) — so "id set" cannot be the
      // signal that a new turn began. Without this reset every normal turn kept
      // the previous turn's tool counters and stats row: the second turn's
      // `toolCalls` accumulated both turns' tools, and a cancelled second turn
      // rewrote the first turn's already-shown stats row in place.
      if (this.#turnStarted) return;
      this.#clearDeferredDuringStream();
      this.#toolStarts.clear();
      this.#subagentCallTurns.clear();
      this.#turnTool = { count: 0, ms: 0 };
      this.#turnMeter.begin(Date.now());
      this.#lastStats = undefined;
      this.#streamStats = undefined;
      this.#turnStarted = true;
      const admission = this.#admission;
      const turnId = this.#turnId ?? (admission && !admission.ended ? admission.turnId : `turn:${randomUUID()}`);
      this.#turnId = turnId;
      // A new turn has no `turn/end` yet; a stale state from the previous one
      // must not colour its terminal event.
      this.#turnEndState = null;
      const started: ProviderEvent = { type: "session.turn", sessionId: this.id, turnId, state: "started" };
      if (admission?.ended) this.#emitTurnEvent(started);
      else this.#options.emit(started);
      return;
    }
    this.#completeTurn();
  }

  /**
   * Settle the open turn as `canceled` without a bridge acknowledgement.
   *
   * Used when a cancel cannot be trusted (timeout/rejection) and when the
   * session closes: Paseo's run ledger is event-driven, so a turn with no live
   * terminal keeps the daemon's run alive and the next replace refuses with
   * "active run cancellation was not acknowledged". Emits the same
   * `session.turn canceled` shape a real `turn/end` produces. A later real
   * `turn/end` is ignored because {@link #completeTurn} sees `#turnId === null`.
   *
   * @returns whether an open turn was settled.
   */
  #cancelTurnLocally(): boolean {
    this.#releaseAdmission();
    this.#outputError = undefined;
    if (this.#turnId === null) return false;
    this.#clearDeferredDuringStream();
    const turnId = this.#turnId;
    this.#turnId = null;
    this.#turnEndState = null;
    this.#turnStarted = false;
    this.#turnMeter.reset();
    this.#options.emit({ type: "session.turn", sessionId: this.id, turnId, state: "canceled" });
    return true;
  }

  /**
   * Close the running turn.
   *
   * Extracted so the status-only ending and the explicit path share one
   * implementation: the state machine here (turn/end reason, usage refresh) is
   * this fork's.
   */
  #completeTurn(): void {
    if (this.#turnId === null) {
      // A late `turn/end` for a turn already settled locally (cancel fallback or
      // close) records a terminal in `#turnEndState`; with no turn open there is
      // nothing to close, and the stale recording must not colour the next turn.
      this.#turnEndState = null;
      return;
    }
    if (this.#turnId !== null) {
      // Flush any in-place updates held while a step was streaming before the
      // turn closes, so same-turn subagent cards settle under the right turnId
      // and never leak into the next turn.
      this.#flushDeferredDuringStream();
      const turnId = this.#turnId;
      const ended = this.#outputError && this.#turnEndState?.state !== "canceled"
        ? { state: "failed" as const, error: this.#outputError } : this.#turnEndState;
      this.#outputError = undefined;
      const state = ended?.state ?? "completed";
      const turnMetrics =
        state === "completed" && this.#metricsEnabled
          ? this.#turnMeter.finish(Date.now(), this.#route.model)
          : [];
      if (state !== "completed" || !this.#metricsEnabled) this.#turnMeter.reset();
      this.#turnId = null;
      this.#turnEndState = null;
      this.#turnStarted = false;
      this.#withdrawQuestions(new Error("question turn ended"), turnId);
      const terminal: ProviderEvent = {
        type: "session.turn",
        sessionId: this.id,
        turnId,
        state,
        ...(ended?.error === undefined ? {} : { error: { message: ended.error } }),
        ...(state === "completed" && turnMetrics.length > 0 ? { metrics: turnMetrics } : {}),
      };
      this.#emitTurnEvent(terminal);
      if (this.#admission) this.#admission.ended = true;
      this.#emitSessionMetrics();
      // The turn's request reported fresh provider usage; refresh the occupancy
      // now so the readout is current even when no further turn arrives.
      void this.refreshUsage();
    }
  }

  /**
   * The Paseo provider id a child of `parentNativeId` is parented under, resolved
   * through any number of intermediate child levels.
   *
   * One hop is not enough: a native subagent can dispatch its own subagent, so the
   * chain is `root -> child-P -> grand-G -> great-H` and a frame's
   * `parentSessionId` may name any level. Walking up until an *opened* child view
   * is reached is what gives a grandchild the id of its actual parent view rather
   * than the root's — Paseo renders the subtree from these edges, so a flattened
   * one would show grandchildren as children.
   *
   * @param parentNativeId - DSH's own id of the frame's parent.
   * @returns the Paseo provider id to parent under, or undefined when no level of
   *   the chain has been opened yet (the caller holds the notice until it has).
   */
  #parentScopedId(parentNativeId: string): string | undefined {
    if (parentNativeId === this.#dshSessionId) return this.id;
    // The chain is walked from the frame's parent *upwards*, so a grandchild whose
    // parent view exists resolves even while the root is still opening. `seen`
    // bounds a malformed or cyclic chain (DSH writes `parentSession` into a
    // durable header, which this process only reads).
    let current: string | undefined = parentNativeId;
    const seen = new Set<string>();
    while (current !== undefined && current !== "" && !seen.has(current)) {
      seen.add(current);
      if (current === this.#dshSessionId) return this.id;
      const child = this.#children.get(current);
      if (child !== undefined) return child.id;
      current = this.#parentOf(current);
    }
    return undefined;
  }

  /**
   * The parent DSH id of one native child, as learned from its notice.
   *
   * Recorded for every child notice the session sees, *including* notices it is
   * still holding because their own parent is unknown: that edge is what lets a
   * grandchild reported before its parent be resolved once the parent arrives.
   */
  #parentOf(nativeId: string): string | undefined {
    const held = this.#pendingOpened.find((payload) => payload.sessionId === nativeId);
    if (held !== undefined) return held.parentSessionId;
    return this.#childParents.get(nativeId);
  }

  /** The child view for one root-scoped Paseo provider id, if it is known. */
  child(sessionId: string): DshChildSession | undefined {
    return this.#childByProviderId.get(sessionId);
  }

  /** The child view for one Paseo provider id, refusing an id this root does not own. */
  #requireChild(sessionId: string): DshChildSession {
    const child = this.#childByProviderId.get(sessionId);
    if (child === undefined) throw new Error(`unknown native child session: ${sessionId}`);
    return child;
  }

  /** This session's own DSH id, which is what DSH's registry knows it by. */
  get dshId(): string {
    return this.#dshSessionId;
  }

  /**
   * Paseo's agent id this session belongs to, when the daemon supplied one.
   *
   * The jobs pill is registered per **agent**, and a plugin reload mints a new
   * provider session id for the same agent, so the server half's
   * agentId -> session table is keyed by this value rather than by `id`.
   */
  get paseoAgentId(): string | undefined {
    return this.#options.agentId;
  }

  /**
   * Whether this root's DSH process is the one holding that DSH session.
   *
   * Either it is the root itself, or a native child of it — children are keyed
   * by their DSH session id. Used to route an archive to the process that can
   * actually stop the work, not merely record the archive.
   */
  holdsDshSession(dshSessionId: string): boolean {
    return this.#dshSessionId === dshSessionId || this.#children.has(dshSessionId);
  }

  /**
   * Archive or unarchive one DSH session in this root's DSH process.
   *
   * The plugin keeps no archive flag of its own: DSH has the concept, and
   * Paseo's adapters translate their archive action into the provider's native
   * one. DSH's registry is process-global, so any open root can carry the
   * request — which is what lets a native child, which has no process of its
   * own, be archived. An unknown or refusing registry throws, so a click that
   * cannot be honoured reports a failure instead of a false success.
   */
  async archiveDshSession(dshSessionId: string, archived: boolean): Promise<void> {
    const result = await this.#require().setArchived(dshSessionId, archived);
    if (!result.available) {
      throw new Error(result.error?.message ?? `${archived ? "archive" : "unarchive"} failed`);
    }
  }

  /** Create and open a native child whose parent is already known. */
  #openChildNow(payload: DshChildOpened): DshChildSession | undefined {
    const existing = this.#children.get(payload.sessionId);
    if (existing !== undefined) {
      if (!existing.opened) {
        const parentScoped = this.#parentScopedId(payload.parentSessionId);
        if (parentScoped !== undefined) existing.open(parentScoped);
      }
      return existing;
    }
    const parentScoped = this.#parentScopedId(payload.parentSessionId);
    if (parentScoped === undefined) return undefined;
    // One rule for both child paths, live and replay: the creation label is the
    // row's single line. DSH names a child from 0.2.2-rc.2 on, but the second
    // line that name bought was judged not worth the wait it cost, so this
    // plugin carries no name/path at all (`docs/FIELD-NOTES.md` 102, 2026-11-15).
    const child = new DshChildSession({
      // Scoped by Paseo's stable agent id, not by the root provider session id:
      // a plugin reload re-mints the latter for the same agent, and Paseo keys
      // its provider-subagent rows by `parentAgentId + subagentId` without
      // clearing them on a plugin reload — a root-id scope therefore replayed
      // every child under a fresh id and duplicated the whole subagent list.
      //
      // Without a Paseo agent id (probes, tests) the scope comes from the DSH
      // session id: that is the durable identity a reopen keeps, while the
      // provider session id is minted fresh on every open. Scoping a reopen by
      // the provider session id minted a second full set of rows — the same
      // child then appears twice in Paseo, once per generation.
      id: `${this.#options.agentId ?? this.#dshSessionId}:sub:${payload.sessionId}`,
      nativeId: payload.sessionId,
      subsession: this.#subsession,
      cwd: payload.cwd ?? this.#options.cwd,
      ...(payload.label === undefined ? {} : { title: payload.label }),
      closed: () => this.#closed,
      emit: (event) => this.#options.emit(event),
      log: (line) => this.#options.log(line),
      resolvePermission: (permissionId, response) => this.resolvePermission(permissionId, response),
      teamRoster: this.#timeline.rosterSnapshot(),
      onTelemetry: (nativeId, telemetry) => this.#onChildTelemetry(nativeId, telemetry),
    });
    this.#children.set(payload.sessionId, child);
    this.#childByProviderId.set(child.id, child);
    child.open(parentScoped);
    return child;
  }

  #onChildOpened(payload: DshChildOpened): void {
    if (this.#closed) return;
    if (!this.#subsession) {
      if (!this.#childBufferWarned) {
        this.#childBufferWarned = true;
        this.#options.log("Paseo did not negotiate session.subsession; ignoring native subagent children");
      }
      return;
    }
    if (typeof payload.sessionId !== "string" || payload.sessionId === "") return;
    if (typeof payload.parentSessionId !== "string" || payload.parentSessionId === "") {
      this.#options.log(`ignoring child opened with no parent: ${payload.sessionId}`);
      return;
    }
    // The edge is recorded before anything can be decided, and whether or not this
    // child opens now: a grandchild announced first names a parent whose own
    // notice may still be in flight, and that grandchild's frames can only be
    // routed once this map can answer "who is its parent" for every level.
    this.#childParents.set(payload.sessionId, payload.parentSessionId);
    if (this.#children.has(payload.sessionId)) return;
    // The parent edge may not exist yet: the root may still be opening, or a
    // nested child may precede its parent. Hold it (bounded) instead of dropping
    // the child's earliest output. A notice with no label is held the same way,
    // so the one title this child will ever have is its real one.
    if (
      !this.#rootReady ||
      this.#parentScopedId(payload.parentSessionId) === undefined ||
      (payload.label === undefined && !this.#labelWaitExceeded(payload.sessionId))
    ) {
      this.#bufferOpened(payload);
      return;
    }
    this.#openChildNow(payload);
    // Registering this child may have resolved the parent edge of a grandchild
    // held earlier, so release whatever is now resolvable — not only on the
    // first rootReady flush.
    this.#flushPendingChildren();
  }

  /** Whether a native child is a known notice whose parent has not arrived yet. */
  #isPendingChild(nativeId: string): boolean {
    return this.#pendingOpened.some((payload) => payload.sessionId === nativeId);
  }

  /** Mark the root ready and release every child held on that gate. */
  markRootReady(): void {
    if (this.#rootReady) return;
    this.#prefetchedChildren.clear();
    this.#rootReady = true;
    this.#flushPendingChildren();
  }

  #bufferOpened(payload: DshChildOpened): void {
    // The same notice may be re-delivered while its parent is still missing;
    // keep the first (ordering preserved) instead of queuing a duplicate open.
    if (this.#pendingOpened.some((held) => held.sessionId === payload.sessionId)) return;
    this.#trimChildBuffer();
    this.#pendingOpened.push(payload);
  }

  /** How many events are already waiting for one held child. */
  #heldEventCount(nativeId: string): number {
    let count = 0;
    for (const item of this.#pendingChildEvents) if (item.sessionId === nativeId) count += 1;
    return count;
  }

  /** Whether a label-less child has waited long enough to be opened without one. */
  #labelWaitExceeded(nativeId: string): boolean {
    return this.#heldEventCount(nativeId) >= CHILD_LABEL_WAIT_EVENTS;
  }

  /** Attach a late label to a held notice and try to open it. */
  #completeHeldChild(nativeId: string, label: string): void {
    const held = this.#pendingOpened.find((payload) => payload.sessionId === nativeId);
    if (held === undefined) return;
    held.label = label;
    this.#flushPendingChildren();
  }

  #bufferChildEvent(item: PendingChildFrame): void {
    this.#trimChildBuffer();
    this.#pendingChildEvents.push(item);
    // A label-less notice is held so the child still opens with its real title,
    // but the wait has to be re-evaluated as its frames accumulate. The check in
    // `#onChildOpened` can never fire: the bridge does not forward a child's
    // frames before that child's `child-opened`, so the count is always 0 there.
    // Without this the fallback was dead code and a provider that never sent a
    // descriptor left the child unopened — its output buffered, then dropped at
    // CHILD_BUFFER_LIMIT, with nothing said.
    this.#openIfLabelWaitExceeded(item.sessionId);
  }

  /** Open a held, label-less child once it has waited long enough for one. */
  #openIfLabelWaitExceeded(nativeId: string): void {
    const held = this.#pendingOpened.find((payload) => payload.sessionId === nativeId);
    if (held === undefined || held.label !== undefined) return;
    if (!this.#labelWaitExceeded(nativeId)) return;
    this.#options.log(
      `subagent ${nativeId} held ${CHILD_LABEL_WAIT_EVENTS} frames with no label; opening it untitled`,
    );
    this.#flushPendingChildren();
  }

  /** Keep the held-child buffer bounded, dropping the oldest on overflow. */
  #trimChildBuffer(): void {
    if (this.#pendingOpened.length + this.#pendingChildEvents.length < CHILD_BUFFER_LIMIT) return;
    if (!this.#childBufferWarned) {
      this.#childBufferWarned = true;
      this.#options.log(`subagent buffer full (${CHILD_BUFFER_LIMIT}); dropping the oldest held child notice`);
    }
    if (this.#pendingChildEvents.length > 0) this.#pendingChildEvents.shift();
    else this.#pendingOpened.shift();
  }

  /**
   * Open every held child whose parent is now known (multi-pass, so a nested
   * child follows its parent), then route the held events whose child is now
   * open. Anything still waiting on an unresolved parent — a deeper descendant
   * of a notice that never arrived — stays buffered instead of being cleared
   * and lost. Re-entrancy is guarded so a nested open cannot flush recursively.
   */
  #flushPendingChildren(): void {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      let progress = true;
      while (progress && this.#pendingOpened.length > 0) {
        progress = false;
        const remaining: DshChildOpened[] = [];
        for (const payload of this.#pendingOpened) {
          // The root gate applies here too: a held notice must never be opened
          // before `session.ready`, which is the same promise `#onChildOpened`
          // makes. Without it a child whose descriptor arrived early could be
          // announced ahead of its own root.
          //
          // The label gate applies here as well, and for the same reason it exists
          // in `#onChildOpened`: the single `session.opened` carries the only title
          // a child can ever have, so a label-less notice waits for its own
          // durable descriptor. Without this check any *other* flush — a sibling
          // child opening, a root becoming ready — released it untitled, and the
          // descriptor that arrived later could never correct the title.
          if (
            !this.#rootReady ||
            this.#parentScopedId(payload.parentSessionId) === undefined ||
            (payload.label === undefined && !this.#labelWaitExceeded(payload.sessionId))
          ) {
            remaining.push(payload);
          } else {
            this.#openChildNow(payload);
            progress = true;
          }
        }
        this.#pendingOpened = remaining;
      }
      if (this.#pendingChildEvents.length > 0) {
        const held = this.#pendingChildEvents;
        this.#pendingChildEvents = [];
        const stillHeld: typeof held = [];
        for (const item of held) {
          const child = this.#children.get(item.sessionId);
          if (child === undefined) {
            // Its parent notice has not arrived; keep it for the next flush.
            stillHeld.push(item);
            continue;
          }
          if (item.kind === "event") child.event(item.event);
          else if (item.kind === "output-error") this.#onOutputError(item.message, item.sessionId);
          else child.status(item.status);
        }
        this.#pendingChildEvents = stillHeld;
      }
      if (this.#pendingOpened.length > 0) {
        this.#options.log(
          `held ${this.#pendingOpened.length} child opened notice(s) with an unresolved parent or no title yet`,
        );
      }
    } finally {
      this.#flushing = false;
    }
  }

  #routeChildEvent(sessionId: string, event: { type: string; [key: string]: unknown }): void {
    const child = this.#children.get(sessionId);
    if (child === undefined) {
      this.#options.log(`ignoring event for unknown subagent session ${sessionId}`);
      return;
    }
    child.event(event);
  }

  #onSessionEvent(payload: { sessionId?: string; event: { type: string; [key: string]: unknown } }): void {
    if (this.#closed) return;
    const sid = typeof payload.sessionId === "string" && payload.sessionId !== "" ? payload.sessionId : this.#dshSessionId;
    if (sid !== this.#dshSessionId) {
      if (!this.#subsession) return;
      if (this.#children.has(sid)) {
        // A child's message, tool call, or turn event belongs to the child view,
        // never the parent timeline.
        this.#routeChildEvent(sid, payload.event);
        return;
      }
      // A held notice is waiting for this child's own durable label: the
      // descriptor is where it lives, and it is the last chance to open the
      // child with a real title rather than a permanent "加载中…".
      if (this.#isPendingChild(sid) && payload.event.type === "subagent/descriptor") {
        const label = subagentLabel(payload.event.data);
        if (label !== undefined) this.#completeHeldChild(sid, label);
        // Opening the child may have just resolved its parent edge. The
        // `#children` check above ran before that, so this frame belongs to the
        // view now — falling through would drop it and log it as an unknown
        // session, which is exactly the kind of line that misleads a later
        // investigation.
        if (this.#children.has(sid)) {
          this.#routeChildEvent(sid, payload.event);
          return;
        }
      }
      // A child whose history replay is in flight can emit frames during that
      // await window; hold them for the replayed child instead of dropping. The
      // same holds while the child listing itself is being read.
      if (this.#childReplayWindow || this.#replayPending.has(sid)) {
        this.#bufferChildEvent({ kind: "event", sessionId: sid, event: payload.event });
        return;
      }
      // A known child whose parent notice has not arrived yet (a grandchild can
      // precede its parent) keeps its earliest output buffered rather than
      // dropped. Only a truly unknown id is a ghost: reported, never misattributed.
      if (!this.#rootReady || this.#isPendingChild(sid)) {
        this.#bufferChildEvent({ kind: "event", sessionId: sid, event: payload.event });
        return;
      }
      this.#options.log(`ignoring event for unknown subagent session ${sid}`);
      return;
    }
    const event = payload.event;
    if (event.type === "goal/change" && this.#options.agentId && isRecord(event.data)) {
      this.#goalObserver?.change(this.#options.agentId, event.data, event.seq, false);
    }
    // DSH says how the turn ended; the root's terminal `session.turn` is emitted
    // when the agent goes idle, so the reason has to be remembered here or a
    // stopped turn would reach Paseo as a finished one. `aborted` is what
    // `agent.cancel({kind:'user'})` records, and `canceled` is the state Paseo's
    // own adapters report for an interruption (`turn_canceled`), so a user's stop
    // is no longer indistinguishable from a normal finish. Every other reason
    // keeps the previous reading, so nothing about a completed or capped turn
    // changes here.
    if (event.type === "turn/end") {
      const data = isRecord(event.data) ? event.data : {};
      const kind = isRecord(data.reason) ? data.reason.kind : undefined;
      // `aborted`/`abandoned` is the turn being stopped; `completed` is the only
      // clean finish. Everything else DSH can say — `error`, `blocked`,
      // `max-tokens`, `interrupted`, `forked` — is a *failure*, and reading it as
      // `completed` was not cosmetic: the daemon's `turn_completed` branch never
      // resolves the permissions an abandoned turn leaves behind, so a card from
      // a turn that died stayed pending forever, and the UI could not tell a
      // stopped or failed turn from a finished one.
      const state =
        kind === "aborted" || kind === "abandoned"
          ? "canceled"
          : kind === undefined || kind === "completed"
            ? "completed"
            : "failed";
      // A failed turn's own message is what the user needs to read: it is the
      // text the daemon renders in its system-error row and the text this
      // plugin's timeline error item carries. The generic sentence stays as the
      // fallback for failure kinds that carry no error payload (`blocked`,
      // `max-tokens`, `interrupted`).
      const reason = isRecord(data.reason) ? data.reason : undefined;
      const failure = isRecord(reason?.error) ? reason.error : undefined;
      const failureMessage = failure === undefined ? undefined : failure["message"];
      const failureCode = typeof failure?.["code"] === "string" && failure["code"] !== ""
        ? failure["code"]
        : undefined;
      const rawError =
        typeof failureMessage === "string" && failureMessage !== ""
          ? failureMessage
          : `the turn ended with ${String(kind)}`;
      this.#turnEndState =
        state === "failed"
          ? {
              state,
              error: failureCode !== undefined && !rawError.includes(failureCode)
                ? `[${failureCode}] ${rawError}`
                : rawError,
            }
          : { state };
    }
    // The model can leave plan mode on its own, for example by submitting a plan
    // for approval. Mirror that into the composer's mode selection so the toggle
    // never disagrees with the runtime.
    if (event.type === "plan/mode") {
      const data = isRecord(event.data) ? event.data : {};
      const next = data.active === true ? "plan" : "build";
      if (next !== this.#mode) {
        this.#mode = next;
        this.#options.emit({ type: "session.config", sessionId: this.id, config: this.configState() });
      }
      return;
    }
    // DSH reports token accounting on `assistant/attempt` (stream usage) and
    // `assistant/message` (top-level usage or stream fallback), separated across
    // retries by `llm/retry-started`. `#emitUsage` merges per-step counts with
    // context occupancy because Paseo replaces its whole usage record per event.
    if (event.type === "llm/retry-started") {
      const data = isRecord(event.data) ? event.data : {};
      this.#usageFold.onRetryStarted(data);
      this.#turnMeter.recordRetryStarted(data);
      const retryKey = usageStepKeyOf(data);
      if (
        retryKey !== null &&
        this.#streamStats !== undefined &&
        this.#streamStats.turn === retryKey.turn &&
        this.#streamStats.step === retryKey.step
      ) {
        this.#streamStats = undefined;
      }
    }
    if (event.type === "assistant/attempt") {
      const data = isRecord(event.data) ? event.data : {};
      const buckets = usageBucketsFromRecord(extractAssistantUsageRecord("assistant/attempt", data));
      if (buckets !== null) {
        const step = this.#usageFold.applyBuckets(usageStepKeyOf(data), buckets, {
          closeSlot: streamHasFinishChunk(data.stream),
        });
        this.#turnMeter.recordAttempt(data, buckets);
        if (step.changed) this.#emitSessionMetrics();
      }
    }
    // Extract `assistant/message` usage once and share across `session.usage`,
    // totals accumulation, turn metrics, and stream stats so `data.stream` is
    // never scanned more than once per settled step.
    let liveAssistantData: Record<string, unknown> | undefined;
    let liveAssistantUsage: Record<string, unknown> | undefined;
    let liveAssistantBuckets: MeasuredTokens | null = null;
    if (event.type === "assistant/message") {
      liveAssistantData = isRecord(event.data) ? event.data : {};
      const extractedUsage = extractAssistantUsageRecord("assistant/message", liveAssistantData);
      liveAssistantBuckets = usageBucketsFromRecord(extractedUsage);
      if (liveAssistantBuckets !== null && extractedUsage !== undefined) {
        liveAssistantUsage = extractedUsage;
        this.#emitUsage(providerUsage(extractedUsage));
      }
    }
    if (["assistant/message", "assistant/attempt", "tool/result", "step/end", "request/context", "request/header"].includes(event.type)) {
      this.#queueUsageRefresh();
    }
    // A compaction rewrites the surface, so the next request's prompt shrinks.
    // Refresh here so the occupancy readout drops without waiting for a turn.
    if (event.type === "compaction/end") void this.refreshUsage();
    // The live text already reached the same row through the timeline builder's
    // `paseo/assistant-delta` path; the durable message is the authoritative
    // final snapshot and simply replaces it.
    if (event.type === "tool/call" || event.type === "tool/result") this.#trackToolEvent(event);
    // The bridge's transient live snapshot carries the step's generation window;
    // the timeline builder folds the same frame into the growing answer row, so
    // one arrival feeds both halves of the feature.
    if (event.type === ASSISTANT_DELTA_EVENT) this.#observeStreamSnapshot(isRecord(event.data) ? event.data : {});
    const consumedItems = this.#timeline.consume(event);
    if (
      event.type === ASSISTANT_DELTA_EVENT &&
      consumedItems.some((item) => item.type === "reasoning" || item.type === "assistant_message")
    ) {
      this.#streamingAssistantStep = true;
    }
    for (const item of consumedItems) {
      if (item.type === "tool_call" && isSubagentToolName(item.name)) {
        if (this.#turnStarted && this.#turnId !== null) {
          this.#subagentCallTurns.set(item.callId, this.#turnId);
        }
        this.#deferredSubagentUpdates.delete(item.callId);
        const subagentMeta = subagentMetadataFromItemMetadata(item.metadata);
        if (subagentMeta !== null) {
          this.#publishSubagentCard(item.callId, subagentMeta);
        }
      }
      this.#emitItem(item);
    }
    if (event.type === "assistant/message" || event.type === "step/end" || event.type === "turn/end") {
      this.#streamingAssistantStep = false;
    }
    if (event.type === "subagent/catalog") {
      const catalogUpdated = this.#timeline.observeSubagentCatalog(isRecord(event.data) ? event.data : {});
      if (catalogUpdated !== undefined) {
        this.#publishSubagentCard(catalogUpdated.callId, catalogUpdated.metadata);
        if (catalogUpdated.item !== undefined) {
          this.#emitSameTurnSubagentUpdate(catalogUpdated.callId, catalogUpdated.item);
        }
      }
    }
    if (event.type === "user/message") {
      const msgData = isRecord(event.data) ? event.data : {};
      const settled = this.#timeline.observeSubagentUserMessage(msgData);
      if (settled !== undefined) {
        this.#publishSubagentCard(settled.callId, settled.metadata);
        if (settled.item !== undefined) {
          this.#emitSameTurnSubagentUpdate(settled.callId, settled.item);
        }
      } else {
        const source = isRecord(msgData.source) ? msgData.source : undefined;
        if (source?.kind === "agent-message" && source.form === "relay") {
          const relayText = messageRowText(msgData.content);
          if (relayText !== "") {
            const seq = typeof event.seq === "number" ? event.seq : this.#replaySeq++;
            this.#emitItem({
              type: "user_message",
              id: `user:relay:${seq}`,
              text: relayText,
            });
          }
        }
      }
    }
    // A live `spawn_teammate` / `list_agents` row (or rc.3's durable
    // `subagent/catalog` fact) just taught the parent's builder a description;
    // mirror it before the next child row is built. The catalog is the only
    // source rc.3 has, and it lands on the root session while the child's
    // `send_message` row is built by the child's own builder — without this line
    // a subagent's own messages keep the English target after the changeover.
    if (event.type === "tool/call" || event.type === "tool/result" || event.type === "subagent/catalog") {
      this.#syncChildRosters();
    }
    if (liveAssistantData !== undefined) {
      const liveStreamStats = this.#streamStats;
      const completedAt = typeof event.time === "number" ? event.time : undefined;
      const firstTokenAt = firstTokenTimestampOf(liveAssistantData);
      this.#accumulateAssistantMessage(liveAssistantData, liveAssistantBuckets);
      this.#recordLiveTurnStep(liveAssistantData, liveAssistantBuckets, firstTokenAt, completedAt, liveStreamStats);
      this.#emitSessionMetrics();
      // DSH's own settlement timestamp closes the decode window. It rides the
      // event envelope (`{type, seq, time, data}`), which the bridge forwards
      // verbatim on the live channel, so no extra field has to be plumbed through
      // the transient delta payload.
      this.#emitStreamStats(liveAssistantData, liveAssistantUsage, firstTokenAt, completedAt);
    }
    if (event.type === "turn/end" && this.#turnId !== null && this.#lastStats !== undefined) {
      // Republish the turn's tool totals on the last *measured* row. A step that
      // emitted no row (no live first token) leaves `#lastStats` on the previous
      // row, so this updates that one instead of fabricating an unmeasured row.
      this.#lastStats.data = {
        ...this.#lastStats.data,
        toolCalls: this.#turnTool.count,
        ...(this.#turnTool.ms > 0 ? { toolMs: this.#turnTool.ms } : {}),
      };
      this.#emitStatsRow();
    }
    if (event.type === "assistant/message" || event.type === "step/end" || event.type === "turn/end") {
      this.#flushDeferredDuringStream();
    }
  }

  /**
   * Publish the per-step latency and throughput row beneath the answer.
   *
   * The row's reason to exist is the 首字 (first-token wait), so a row is
   * published only for a step whose first token a live snapshot actually
   * observed: the wait is `firstTokenAt - #streamStats.startedAt`, and with no
   * snapshot its start is unknown. A step that produced no row here must also
   * leave `#lastStats` untouched — the `turn/end` and context-refresh
   * republishes then update the last *measured* row instead of overwriting it
   * with numbers that have no 首字. No wait is invented and no row is emitted
   * with a missing one.
   *
   * Both ends of the decode window still come from the durable
   * `assistant/message`: the first token time from `data.stream`
   * (`assistantStreamFirstTokenTime`, DSH's own reader) and the settle time from
   * the event envelope's `time`, so a streamed step that settles late is
   * measured by the model's clock rather than this process's. Output tokens come
   * from the step's own usage record.
   */
  #emitStreamStats(
    data: Record<string, unknown>,
    usage: Record<string, unknown> | undefined,
    durableFirstTokenAt: number | undefined,
    completedAt?: number,
  ): void {
    const stats = this.#streamStats;
    this.#streamStats = undefined;
    const outputTokens = typeof usage?.outputTokens === "number" ? usage.outputTokens : undefined;
    // The first token's time, read once from this event's own durable stream (or
    // bridge-preserved scalar). `assistantStreamFirstTokenTime` is DSH's own
    // reader (text, reasoning and tool-call deltas all count), the same one
    // `dsh-session-stats` uses.
    const firstTokenAt = durableFirstTokenAt ?? stats?.firstTokenAt;
    if (firstTokenAt === undefined) return;
    const firstTokenMs = stats === undefined ? undefined : Math.max(0, firstTokenAt - stats.startedAt);
    // No live snapshot, no 首字: the durable stream may name the first token but
    // the wait has no observed start, so there is nothing to show. Return before
    // touching `#lastStats` — see this method's doc comment.
    if (firstTokenMs === undefined) return;
    // Decode window, copied from DSH's own session-stats:
    //   decodeMs = assistant/message event time - first token time
    // Both ends describe the same tokens. `outputTokens` counts everything the
    // model produced — reasoning, answer text *and* tool-call arguments — and this
    // window runs from the first generated token until the assembled message is
    // committed, so it covers exactly that set.
    //
    // The previous version measured "first to last visible *text* chunk" instead.
    // That window is a fraction of the real decode time on a reasoning-heavy step,
    // so dividing the all-inclusive `outputTokens` by it reported thousands of
    // tok/s (measured on this machine's logs: up to 2651 tok/s, median inflation
    // ~8x), and on steps that stream no visible text at all it was empty, so the
    // row showed no speed at all — 141 of 203 sampled steps are pure tool calls.
    const span = completedAt === undefined ? 0 : Math.max(0, completedAt - firstTokenAt);
    const measured = outputTokens !== undefined && span >= 50 ? outputTokens / (span / 1000) : undefined;
    // A burst delivery has no real generation window; a value this high is a
    // measurement artifact, not a speed anyone can use.
    const tokensPerSecond = measured !== undefined && measured <= 3000 ? measured : undefined;
    const turn = typeof data.turn === "number" ? data.turn : stats?.turn;
    const step = typeof data.step === "number" ? data.step : stats?.step;
    const statsData: Record<string, unknown> = {
      firstTokenMs,
      ...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(typeof usage?.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
      ...(typeof usage?.cacheReadTokens === "number" ? { cachedInputTokens: usage.cacheReadTokens } : {}),
      ...this.#contextFields(),
      provider: this.#route.provider,
      model: this.#route.model,
      ...(this.#thinkingOption === undefined ? {} : { thinkingOption: this.#thinkingOption }),
      toolCalls: this.#turnTool.count,
      ...(this.#turnTool.ms > 0 ? { toolMs: this.#turnTool.ms } : {}),
      ...this.#sessionFields(),
    };
    this.#lastStats = { id: `stream-stats:${turn}:${step}`, data: statsData };
    this.#emitStatsRow();
  }

  /** Fold one assistant message's turn, step and usage into the session totals. */
  #accumulateAssistantMessage(data: Record<string, unknown>, buckets: MeasuredTokens | null): void {
    const turn = typeof data.turn === "number" ? data.turn : undefined;
    const step = typeof data.step === "number" ? data.step : undefined;
    if (turn !== undefined) this.#seenTurns.add(turn);
    if (turn !== undefined && step !== undefined) this.#seenSteps.add(`${turn}:${step}`);
    this.#usageFold.applyBuckets(usageStepKeyOf(data), buckets);
    if (buckets !== null) this.#lastReplyTokens = buckets;
  }

  /** Record one live assistant step into the active turn's native metrics meter. */
  #recordLiveTurnStep(
    data: Record<string, unknown>,
    tokens: MeasuredTokens | null,
    durableFirstTokenAt: number | undefined,
    completedAt: number | undefined,
    liveStreamStats: { turn: number; step: number; startedAt: number; firstTokenAt?: number } | undefined,
  ): void {
    const firstTokenAt = durableFirstTokenAt ?? liveStreamStats?.firstTokenAt;
    const ttftMs =
      liveStreamStats !== undefined && firstTokenAt !== undefined
        ? Math.max(0, firstTokenAt - liveStreamStats.startedAt)
        : null;
    const decodeMs =
      firstTokenAt !== undefined && completedAt !== undefined && completedAt >= firstTokenAt
        ? completedAt - firstTokenAt
        : null;
    const modelMs =
      liveStreamStats !== undefined && completedAt !== undefined && completedAt >= liveStreamStats.startedAt
        ? completedAt - liveStreamStats.startedAt
        : null;
    const stepModel = assistantMessageModel(data) ?? this.#route.model;
    const turn = typeof data.turn === "number" ? data.turn : undefined;
    const step = typeof data.step === "number" ? data.step : undefined;
    this.#turnMeter.recordStep({
      ...(turn === undefined ? {} : { turn }),
      ...(step === undefined ? {} : { step }),
      model: stepModel,
      tokens,
      modelMs,
      ttftMs,
      decodeMs,
    });
  }

  /** Emit deduplicated native `session.metrics` when Paseo negotiated the capability. */
  #emitSessionMetrics(): void {
    if (!this.#metricsEnabled || this.#closed) return;
    const totals = this.#usageFold.totals;
    const metrics = buildSessionMetrics(
      {
        input: totals.input,
        output: totals.output,
        cache: totals.cacheRead,
        cacheWrite: totals.cacheWrite,
        turns: this.#seenTurns.size,
        steps: this.#seenSteps.size,
      },
      this.#lastReplyTokens,
    );
    const key = JSON.stringify(metrics);
    if (key === this.#lastSessionMetricsKey) return;
    this.#lastSessionMetricsKey = key;
    this.#options.emit({
      type: "session.metrics",
      sessionId: this.id,
      metrics,
    });
  }

  /**
   * Turns, steps, total tokens and cache-hit rate for the collapsed line.
   *
   * Mirrors DSH's own UsagePill: the total is the three prompt-side billing
   * buckets plus output, and the cache rate divides cache reads by that same
   * prompt-side total.
   */
  #sessionFields(): Record<string, number> {
    const totals = this.#usageFold.totals;
    const promptTokens = totals.input + totals.cacheRead + totals.cacheWrite;
    const tokens = promptTokens + totals.output;
    return {
      turns: this.#seenTurns.size,
      steps: this.#seenSteps.size,
      ...(tokens > 0 ? { sessionTokens: tokens } : {}),
      ...(promptTokens > 0 ? { cacheHit: totals.cacheRead / promptTokens } : {}),
    };
  }

  /** Context occupancy from the last usage snapshot, when known. */
  #contextFields(): Record<string, number> {
    const usage = this.#lastUsage;
    return {
      ...(typeof usage?.contextWindowUsedTokens === "number"
        ? { contextUsed: usage.contextWindowUsedTokens }
        : {}),
      ...(typeof usage?.contextWindowMaxTokens === "number"
        ? { contextMax: usage.contextWindowMaxTokens }
        : {}),
    };
  }

  /** Publish (or re-publish) the current stats row under the answer. */
  #emitStatsRow(): void {
    const row = this.#lastStats;
    if (row === undefined) return;
    const item: ProviderTimelineItem = {
      type: "plugin",
      id: row.id,
      pluginId: this.#options.pluginId ?? "dsh-paseo",
      kind: "dsh-stream-stats",
      version: 1,
      data: { ...row.data } as JsonValue,
    };
    if (this.#streamingAssistantStep) {
      this.#deferredStatsUpdates.set(row.id, item);
      return;
    }
    this.#deferredStatsUpdates.delete(row.id);
    this.#emitItem(item);
  }

  #trackToolEvent(event: { type: string; data?: unknown }): void {
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === "tool/call") {
      const callId = typeof data.callId === "string" ? data.callId : undefined;
      if (callId !== undefined) {
        const now = Date.now();
        this.#toolStarts.set(callId, now);
        this.#turnMeter.toolStarted(callId, now);
      }
      return;
    }
    const message = isRecord(data.message) ? data.message : undefined;
    const callId =
      typeof data.toolCallId === "string"
        ? data.toolCallId
        : typeof message?.toolCallId === "string"
          ? message.toolCallId
          : undefined;
    if (callId === undefined) return;
    const now = Date.now();
    this.#turnMeter.toolEnded(callId, now);
    const startedAt = this.#toolStarts.get(callId);
    if (startedAt === undefined) return;
    this.#toolStarts.delete(callId);
    this.#turnTool.count += 1;
    this.#turnTool.ms += Math.max(0, now - startedAt);
  }

  /** Publish one timeline item for this session. */
  #emitItem(item: ProviderTimelineItem): void {
    const event: ProviderEvent = { type: "timeline.item", sessionId: this.id, item };
    if (this.#admission && !this.#admission.ended && this.#admission.turnId !== this.#turnId) this.#options.emit(event);
    else this.#emitTurnEvent(event);
  }

  #emitTurnEvent(event: ProviderEvent): void {
    const admission = this.#admission;
    if (!admission) {
      this.#options.emit(event);
      return;
    }
    if (admission.controlsFull) return;
    const control = event.type === "session.turn";
    if (!control && admission.rows >= ADMISSION_LIMIT) {
      if (!this.#outputError) this.#onOutputError("Prompt receipt pending, output buffer full", this.#dshSessionId);
      return;
    }
    const json = JSON.stringify(event);
    const bytes = Buffer.byteLength(json) + 2;
    const remaining = ADMISSION_BYTES - admission.bytes - (control ? 0 : ADMISSION_CONTROL_BYTES);
    if (bytes <= remaining) {
      admission.events.push(event);
      admission.bytes += bytes;
    } else if (control) {
      admission.controlsFull = true;
      return;
    } else {
      try {
        if (remaining <= 0 || admission.decodedBytes + bytes > ADMISSION_DECODE_BYTES) {
          throw new Error("output buffer full");
        }
        const compressed = deflateRawSync(json, { level: 1, maxOutputLength: remaining });
        admission.events.push(compressed);
        admission.bytes += compressed.length;
      } catch {
        if (!this.#outputError) this.#onOutputError("Prompt receipt pending, output buffer full", this.#dshSessionId);
        return;
      }
    }
    admission.decodedBytes += bytes;
    if (control) admission.rows = 0;
    else admission.rows++;
  }

  /** Current `callId -> DshSubagentMetadata` snapshot for live card subscribers. */
  subagentCardsSnapshot(): Record<string, DshSubagentMetadata> {
    if (this.#closed) return {};
    return this.#timeline.subagentCardsSnapshot();
  }

  /**
   * Subscribe to live `subagent` / `subagent_fork` card updates (including
   * cross-turn settlements that Paseo's `timeline-projection.js` cannot merge
   * via `timeline.item`).
   */
  subscribeSubagentCards(
    listener: (cards: Record<string, DshSubagentMetadata>) => void,
  ): () => void {
    if (this.#closed) return () => {};
    this.#subagentCardListeners.add(listener);
    return () => {
      this.#subagentCardListeners.delete(listener);
    };
  }

  #publishSubagentCard(callId: string, metadata: DshSubagentMetadata): void {
    if (this.#closed || this.#subagentCardListeners.size === 0) return;
    const delta: Record<string, DshSubagentMetadata> = { [callId]: metadata };
    for (const listener of [...this.#subagentCardListeners]) {
      try {
        listener(delta);
      } catch (error) {
        this.#options.log(`subagent live subscriber failed: ${messageOf(error)}`);
      }
    }
  }

  #publishSubagentSnapshot(): void {
    if (this.#closed || this.#subagentCardListeners.size === 0) return;
    const cards = this.#timeline.subagentCardsSnapshot();
    if (Object.keys(cards).length === 0) return;
    for (const listener of [...this.#subagentCardListeners]) {
      try {
        listener(cards);
      } catch (error) {
        this.#options.log(`subagent live subscriber failed: ${messageOf(error)}`);
      }
    }
  }

  /**
   * Absorb a child session's measured telemetry, push live updates to card
   * subscribers (including cross-turn), and when the spawning `subagent` /
   * `subagent_fork` row belongs to the currently active root turn, re-emit the
   * enriched row in place.
   */
  #onChildTelemetry(nativeId: string, telemetry: SubagentTelemetry): void {
    if (this.#closed) return;
    this.#childTelemetry.set(nativeId, telemetry);
    const updated = this.#timeline.recordSubagentTelemetry(nativeId, telemetry);
    if (updated !== undefined) {
      this.#publishSubagentCard(updated.callId, updated.metadata);
      if (updated.item !== undefined) {
        this.#emitSameTurnSubagentUpdate(updated.callId, updated.item);
      }
    }
  }

  /**
   * Re-emit a `subagent` / `subagent_fork` `tool_call` ONLY while its spawning
   * root turn is still open: Paseo's `timeline-projection.js` rejects cross-turn
   * `tool_call` merges (`existing.turnId !== entry.turnId`) and appends a
   * duplicate row instead.
   *
   * While a root assistant step is actively streaming `reasoning` or
   * `assistant_message` deltas, defer and coalesce the re-emit until the step
   * settles so the in-place update does not consume an intervening Paseo `seq`
   * and shatter the streaming row. Live cards still update immediately over
   * `#publishSubagentCard` (`dsh.subagent.live`).
   */
  #emitSameTurnSubagentUpdate(callId: string, item: ProviderTimelineItem): void {
    if (!this.#turnStarted || this.#turnId === null) return;
    if (this.#subagentCallTurns.get(callId) !== this.#turnId) return;
    if (this.#streamingAssistantStep) {
      this.#deferredSubagentUpdates.set(callId, item);
      return;
    }
    this.#deferredSubagentUpdates.delete(callId);
    this.#emitItem(item);
  }

  /**
   * Release in-place timeline refreshes held while an assistant step was
   * streaming, once that step settles (or before its turn closes).
   */
  #flushDeferredDuringStream(): void {
    this.#streamingAssistantStep = false;
    if (this.#deferredSubagentUpdates.size > 0) {
      const pending = [...this.#deferredSubagentUpdates.entries()];
      this.#deferredSubagentUpdates.clear();
      for (const [callId, item] of pending) {
        if (this.#turnStarted && this.#turnId !== null && this.#subagentCallTurns.get(callId) === this.#turnId) {
          this.#emitItem(item);
        }
      }
    }
    if (this.#deferredStatsUpdates.size > 0) {
      const pending = [...this.#deferredStatsUpdates.values()];
      this.#deferredStatsUpdates.clear();
      for (const item of pending) {
        this.#emitItem(item);
      }
    }
  }

  /** Discard any deferred stream-window refreshes on turn reset, cancel, rewind, or close. */
  #clearDeferredDuringStream(): void {
    this.#streamingAssistantStep = false;
    this.#deferredSubagentUpdates.clear();
    this.#deferredStatsUpdates.clear();
  }

  /**
   * Record the step's first token from one live snapshot.
   *
   * The bridge forwards DSH's own chunk timestamps, so the measured latency is
   * the model's, not this process's IPC latency. The timestamp is the first
   * *generated* token — text or reasoning — which is what DSH's own
   * `firstTokenTime` (`isTokenDelta`) means and what its TTFT is measured from.
   *
   * The rate itself is NOT measured from here: it uses DSH's exact decode window
   * (`assistant/message` event time minus this first token), because the last
   * streamed chunk is not the end of decoding — the message settles after it.
   *
   * A snapshot without timings (a bridge that predates them) records nothing, so
   * that step publishes no row at all: a row must carry a measured 首字, and
   * {@link #emitStreamStats} neither invents the wait nor emits a row without it.
   */
  #observeStreamSnapshot(data: Record<string, unknown>): void {
    const turn = typeof data.turn === "number" ? data.turn : undefined;
    const step = typeof data.step === "number" ? data.step : undefined;
    const startedAt = typeof data.startedAt === "number" ? data.startedAt : undefined;
    const firstTokenAt = typeof data.firstTextAt === "number" ? data.firstTextAt : undefined;
    if (turn === undefined || step === undefined || startedAt === undefined || firstTokenAt === undefined) {
      return;
    }
    // A retry inside one step starts a fresh frame series for the same
    // turn/step; the row must describe the attempt that actually settled, so
    // the newest window wins.
    this.#streamStats = { turn, step, startedAt, firstTokenAt };
  }

  /**
   * Replace one half of the usage snapshot and publish the whole thing.
   *
   * Paseo replaces its entire usage record on every `session.usage`, so a patch
   * carrying only token counts would erase the context fields, and a patch
   * carrying only occupancy would erase the counts. Merging here keeps one
   * complete, mutually consistent picture on the composer.
   */
  #emitUsage(patch: ProviderUsage, replaceContext = false): void {
    if (this.#closed) return;
    const merged: ProviderUsage = { ...this.#lastUsage };
    if (replaceContext) {
      delete merged.contextWindowMaxTokens;
      delete merged.contextWindowUsedTokens;
    } else {
      // Message usage describes this step, not a delta. An omitted cache bucket
      // must not keep the previous step's count.
      delete merged.inputTokens;
      delete merged.cachedInputTokens;
      delete merged.outputTokens;
      delete merged.totalCostUsd;
    }
    Object.assign(merged, patch);
    this.#lastUsage = merged;
    this.#options.emit({
      type: "session.usage",
      sessionId: this.id,
      ...(this.#turnId === null ? {} : { turnId: this.#turnId }),
      usage: merged,
    });
  }

  /**
   * Turn one DSH question request into a single Paseo permission card. Paseo's
   * shared picker steps through every entry of `input.questions` and submits all
   * answers together, so splitting questions across cards forced one submission
   * each. Its own providers bundle them the same way.
   */
  async #onQuestion(request: DshQuestionRequest, sessionId: string, signal?: AbortSignal): Promise<DshAnswer> {
    if (this.#closed) throw new Error("question session closed");
    if (signal?.aborted) throw questionCancellation(signal);
    const target = this.#parentScopedId(sessionId === "" ? this.#dshSessionId : sessionId) ?? this.id;
    // One answer key per question: Paseo collects `updatedInput.answers` keyed by
    // these headers, while DSH does not require a header to be unique — see
    // {@link uniqueHeaders}.
    const headers = uniqueHeaders(request.questions);
    const planIndex = request.questions.findIndex((question) => question.intent?.kind === "plan-review");
    const response =
      planIndex < 0
        ? await this.#askQuestions(target, request, headers, signal)
        : await this.#reviewPlan(target, request, request.questions[planIndex] as DshQuestion, signal);
    if (signal?.aborted) throw questionCancellation(signal);

    const answers = request.questions.map((question, index) => {
      if (index === planIndex) {
        return {
          id: question.id,
          selected: planAnswer(question, response),
          // A dismissed plan review carries the user's own words; DSH's plan tool
          // reads them as `custom` and hands them to the model as feedback.
          ...(response.behavior === "deny" && response.message !== undefined
            ? { custom: response.message }
            : {}),
        };
      }
      // `selectAnswer` already splits the answer into DSH's two channels: chosen
      // labels in `selected`, the picker's "Other" text in `custom`.
      return { id: question.id, ...selectAnswer(question, headers[index] as string, response) };
    });

    return { answers };
  }

  /** One card carrying every question, answered in a single submission. */
  #askQuestions(
    sessionId: string,
    request: DshQuestionRequest,
    headers: string[],
    signal?: AbortSignal,
  ): Promise<ProviderPermissionResponse> {
    const permission: ProviderPermissionRequest = {
      // Session-scoped so a parent and a child that share a tool-call id never
      // collide in the pending map, and the resolution returns to the asker; a
      // card already pending in this session gets a suffix instead of replacing it.
      id: this.#nextCardId(`${sessionId}:${request.callId ?? "question"}`),
      name: "ask_user_question",
      kind: "question",
      title: request.questions.length === 1 ? (headers[0] as string) : UI.questionsTitle,
      input: {
        questions: request.questions.map((question, index) => {
          const isApproval = question.intent?.kind === "approval";
          const detailParts: string[] = [];
          if (typeof question.intent?.subject === "string" && question.intent.subject.trim() !== "") {
            detailParts.push(question.intent.subject.trim());
          }
          const rawDetail =
            typeof question.detail === "string" && question.detail.trim() !== ""
              ? question.detail.trim()
              : typeof question.intent?.detail === "string" && question.intent.detail.trim() !== ""
                ? question.intent.detail.trim()
                : "";
          if (rawDetail !== "") detailParts.push(rawDetail);
          const promptText =
            isApproval && detailParts.length > 0
              ? `${question.question}\n\n${detailParts.join("\n")}`
              : question.question;
          return {
            question: promptText,
            header: headers[index] as string,
            options: (question.options ?? []).map((option) => ({
              label: option.label,
              ...(typeof option.description === "string" && option.description.length > 0
                ? { description: option.description }
                : {}),
            })),
            ...(question.multiSelect === true ? { multiSelect: true } : {}),
            allowOther: !isApproval,
          };
        }),
      } as unknown as Readonly<Record<string, JsonValue>>,
    };

    return this.#openCard(sessionId, permission, signal);
  }

  /**
   * Plan review, shaped exactly like Paseo's own Codex plan approval: the plan
   * rides in `input.plan` and two buttons decide it. The plan itself is also
   * emitted as a timeline `plan` item so it stays readable before the choice.
   */
  #reviewPlan(
    sessionId: string,
    request: DshQuestionRequest,
    question: DshQuestion,
    signal?: AbortSignal,
  ): Promise<ProviderPermissionResponse> {
    const permission: ProviderPermissionRequest = {
      id: this.#nextCardId(`${sessionId}:${request.callId ?? "question"}:${question.id}`),
      name: "exit_plan_mode",
      kind: "plan",
      title: UI.planCard.title,
      description: UI.planCard.description,
      input: {
        plan: typeof question.detail === "string" ? question.detail : "",
        ...(question.intent === undefined ? {} : { intent: question.intent }),
      } as unknown as Readonly<Record<string, JsonValue>>,
      actions: [
        {
          id: "dismiss",
          label: UI.planCard.dismiss,
          behavior: "deny",
          variant: "danger",
          intent: "dismiss",
        },
        {
          id: "implement",
          label: UI.planCard.implement,
          behavior: "allow",
          variant: "primary",
          intent: "implement",
        },
      ],
    };

    return this.#openCard(sessionId, permission, signal);
  }

  async #onPermission(request: DshApprovalRequest, sessionId: string, signal: DshApprovalSignal): Promise<DshApprovalAnswer> {
    if (sessionId !== this.#dshSessionId || this.#closed) throw new Error("tool approval has no live owning session");
    if (signal.aborted) return { outcome: "cancelled" };
    if (isPreapprovedMcpTool(request.toolName, this.#options.toolPolicy)) {
      return { outcome: "allowed-once" };
    }
    if (this.#options.permission === false) throw new Error("tool approval requires the negotiated permission capability");
    const permissionId = `${this.id}:approval:${request.requestId}`;
    const cancel = () => {
      this.resolvePermission(permissionId, { behavior: "deny" });
      if (signal.approvalTimedOut) this.#options.emit({ type: "session.notice", sessionId: this.id,
        notice: { id: `${permissionId}:timeout`, severity: "warning", title: "Tool approval timed out", description: "The operation was not approved." } });
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const mcp = mcpIdentityForTool(
        request.toolName,
        request.callId ? this.#timeline.toolInputFor(request.callId) : undefined,
      );
      const response = await this.#openCard(this.id, {
        id: permissionId, name: request.toolName, ...(mcp === undefined ? {} : { mcp }), kind: "tool", title: request.toolName,
        ...(request.reason ? { description: request.reason } : {}),
        input: { ...(request.callId ? { callId: request.callId } : {}), ...(request.reason ? { reason: request.reason } : {}) },
        actions: [
          { id: "reject", label: "Reject", behavior: "deny", variant: "danger" },
          { id: "allow-once", label: "Allow once", behavior: "allow", variant: "primary" },
        ],
      });
      return { outcome: signal.aborted ? "cancelled" : response.behavior === "allow" ? "allowed-once" : "rejected" };
    } finally { signal.removeEventListener("abort", cancel); }
  }

  /**
   * Reserve a card id that no other pending card in this session holds.
   *
   * Question and plan cards are both derived from the DSH request's tool-call id.
   * **This is a defensive guard, not a demonstrated end-to-end defect.** The
   * fork's bridge mounts `tool-ask-user` with no config
   * (`dsh-bridge/cordis.patch.yml:29-31`), which selects that tool's legacy mode
   * (`@deepseek-ai/dsh-tool-ask-user/lib/index.js:212-222`); the legacy `execute`
   * calls `userQuestions.ask({ questions, agent, signal })` without `wait`
   * (same file:304-315), so the bridge frames `callId: null`
   * (`dsh-bridge/lib/index.js:224`) and every legacy question in one session
   * derives the same `${sessionId}:question` id. In normal flow two of them cannot
   * be pending at once: `ask_user_question` declares no `isConcurrencySafe`, so
   * DSH runs it exclusive (`@deepseek-ai/dsh-tools/lib/pipeline.js:284-289`) and
   * the blocking legacy ask holds its step. The collision is therefore structural
   * (the id derivation is not injective), not something this package reproduced;
   * the guard keeps such a duplicate from silently replacing an earlier promise in
   * `#pendingPermissions` — that card could never be answered and DSH would wait
   * for its own timeout. The caller passes the id to {@link #openCard}
   * synchronously, so no other registration can slip between the check and the
   * insert.
   *
   * Tool approvals do not go through this: their id carries the bridge's
   * per-request UUID (`dsh-bridge/lib/approval.js`), which is already unique, and
   * the abort path resolves it by that exact id.
   */
  #nextCardId(id: string): string {
    const picked = uniqueCardId(`${id}:question-card:${randomUUID()}`, new Set(this.#pendingPermissions.keys()), this.#cardSeq);
    this.#cardSeq = picked.seq;
    return picked.id;
  }

  #openCard(sessionId: string, permission: ProviderPermissionRequest, signal?: AbortSignal): Promise<ProviderPermissionResponse> {
    return new Promise<ProviderPermissionResponse>((resolve, reject) => {
      const cancel = (error: Error) => {
        if (!this.#pendingPermissions.delete(permission.id)) return;
        signal?.removeEventListener("abort", onAbort);
        reject(error);
        this.#options.emit({ type: "session.permission_resolved", sessionId, permissionId: permission.id });
      };
      const onAbort = () => cancel(questionCancellation(signal));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pendingPermissions.set(permission.id, {
        sessionId,
        resolve: response => {
          signal?.removeEventListener("abort", onAbort);
          resolve(response);
        },
        ...(permission.kind === "tool" ? {} : {
          cancel,
          ...(this.#turnStarted && this.#turnId && sessionId === this.id ? { turnId: this.#turnId } : {}),
        }),
      });
      this.#options.emit({ type: "session.permission", sessionId, request: permission });
    });
  }
}

interface DshChildSessionOptions {
  /** Root-scoped Paseo provider id this child is emitted under. */
  id: string;
  /** DSH's own child session id, used to route the child's events. */
  nativeId: string;
  /** Whether the connection negotiated `session.subsession`. */
  subsession: boolean;
  cwd: string;
  title?: string;
  closed(): boolean;
  emit(event: ProviderEvent): void;
  log(line: string): void;
  resolvePermission(permissionId: string, response: ProviderPermissionResponse): void;
  /** The parent's roster at creation time; the parent updates it on later live team events. */
  teamRoster?: ReadonlyMap<string, string>;
  /** Invoked whenever this child observes updated real execution telemetry. */
  onTelemetry?: (nativeId: string, telemetry: SubagentTelemetry) => void;
}

/**
 * A read-only view of one native subagent child session.
 *
 * The child runs inside the root's own DSH process; this view owns no process
 * and creates none. It maps the child's events onto Paseo's provider-subsession
 * surface (`restoration: "parent"`): its own timeline, turn state, and usage,
 * all addressed by the child's root-scoped provider id so nothing lands on the
 * parent.
 *
 * Paseo's plugin-provider child channel (`acceptChildEvent`) maps a child's
 * `session.turn started` to a running upsert (Paseo 0.15.0+; versions up to
 * 0.14 dropped it), and consumes `timeline.item`, terminal `session.turn`,
 * `session.runtime_failed` / `session.closed`. `session.usage` is still ignored
 * by the host; every event is emitted with the correct child identity rather
 * than dropped or misattributed.
 *
 * A child turn is announced from **two** live signals, the agent's `running`
 * status and the child's own `turn/start` bracket, deduplicated per turn id.
 * The status frame used to be the only source, which made the "running" chip
 * depend on a bridge notification that can be held (a child still missing its
 * label) or reordered by a DSH upgrade — a reused child's second turn then ran
 * with no running state and no log line. See `#announceTurnStarted`.
 */
/**
 * Returns true only when `toolName` exactly matches a `kind: "mcp"` preapproval
 * grant (`mcp__<server>__<tool>`) in `toolPolicy.preapproved`.
 */
export function isPreapprovedMcpTool(
  toolName: string,
  toolPolicy?: ProviderToolPolicy,
): boolean {
  if (!toolName || !toolPolicy || !Array.isArray(toolPolicy.preapproved)) {
    return false;
  }
  for (const grant of toolPolicy.preapproved) {
    if (
      grant &&
      grant.kind === "mcp" &&
      typeof grant.server === "string" &&
      grant.server.length > 0 &&
      typeof grant.tool === "string" &&
      grant.tool.length > 0 &&
      toolName === `mcp__${grant.server}__${grant.tool}`
    ) {
      return true;
    }
  }
  return false;
}

export class DshChildSession {
  readonly id: string;
  readonly nativeId: string;
  readonly #options: DshChildSessionOptions;
  readonly #timeline = new TimelineBuilder({ warn: (line) => this.#options.log(line) });
  #turnId: string | null = null;
  #turnEnded = false;
  /**
   * Whether `started` has already been announced for {@link #turnId}.
   *
   * Two independent live signals open a child turn — the agent's `running`
   * status and the session's own `turn/start` event — and the bridge may carry
   * both, in either order. The host turns every `session.turn started` into a
   * running upsert, so a duplicate is harmless but noisy; this latch keeps one
   * turn to one announcement, whichever signal wins.
   */
  #turnAnnounced = false;
  #lastUsage: ProviderUsage | undefined;
  #opened = false;
  /**
   * Whether the live channel has carried a frame for this child.
   *
   * Set by {@link event} / {@link status}, which only ever receive frames the
   * bridge pushed for a child it is hosting. It is the positive half of the
   * replay rule: a stored log that stops inside a turn is a killed child unless
   * this child is demonstrably live here.
   */
  #observedLive = false;
  /** Observed telemetry accumulated from this child's own events (past fork prefix). */
  #telemetrySteps = new Set<string>();
  #telemetryAnonStep = 0;
  /** Per-step output tokens keyed identically to `#telemetrySteps` so replay/live overlap never double-counts. */
  #telemetryStepOutputTokens = new Map<string, number>();
  #telemetryActiveTurnStart: number | undefined;
  #telemetryDurationMs = 0;
  #telemetryHasDuration = false;
  #telemetryStatus: SubagentStatus | undefined;
  #telemetryReport: string | undefined;
  #telemetryMode: SubagentMode | undefined;
  #telemetryPreset: string | undefined;
  #telemetryModel: string | undefined;
  #telemetryLabel: string | undefined;

  /**
   * Child sessions are a read-only projection: they have no process of their own
   * to rewind, and Paseo only offers the button on the root conversation anyway.
   * Failing loudly keeps a mis-gated button from looking like a silent no-op.
   */
  async revert(_token: unknown, _scope: "conversation" | "files" | "both"): Promise<void> {
    throw new Error("子会话不支持撤回");
  }

  constructor(options: DshChildSessionOptions) {
    this.id = options.id;
    this.nativeId = options.nativeId;
    this.#options = options;
    if (options.teamRoster !== undefined) this.#timeline.setTeamRoster(options.teamRoster);
  }

  /** Replace this child's roster (the constructor's initial parent snapshot). */
  setTeamRoster(roster: ReadonlyMap<string, string>): void {
    this.#timeline.setTeamRoster(roster);
  }

  /**
   * Merge the parent's latest roster into this child's own.
   *
   * Used on every live team event. An empty parent roster means
   * "the parent knows nothing right now", not "this child has no members": the
   * call is ignored so a child's own `list_agents` labels survive. A non-empty
   * one only adds/overwrites parent entries; child-only entries are kept.
   */
  mergeTeamRoster(roster: ReadonlyMap<string, string>): void {
    if (roster.size === 0) return;
    this.#timeline.mergeTeamRoster(roster);
  }

  get opened(): boolean {
    return this.#opened;
  }

  /**
   * Whether this child is executing a turn now, for the team pill; `undefined`
   * until a live frame has proved this process hosts it (a replayed child's
   * turn state says nothing about the present).
   */
  get running(): boolean | undefined {
    if (!this.#observedLive) return undefined;
    return this.#turnId !== null && !this.#turnEnded;
  }

  /** Snapshot of real measured telemetry observed on this child session so far. */
  telemetry(): SubagentTelemetry {
    let outputTokens: number | undefined;
    if (this.#telemetryStepOutputTokens.size > 0) {
      let sum = 0;
      for (const value of this.#telemetryStepOutputTokens.values()) sum += value;
      outputTokens = Math.round(sum);
    }
    return {
      ...(this.#telemetryStatus === undefined ? {} : { status: this.#telemetryStatus }),
      ...(this.#telemetryReport === undefined ? {} : { report: this.#telemetryReport }),
      ...(this.#telemetryMode === undefined ? {} : { mode: this.#telemetryMode }),
      ...(this.#telemetryPreset === undefined ? {} : { preset: this.#telemetryPreset }),
      ...(this.#telemetryModel === undefined ? {} : { model: this.#telemetryModel }),
      ...(this.#telemetryLabel === undefined ? {} : { label: this.#telemetryLabel }),
      ...(this.#telemetrySteps.size > 0 ? { steps: this.#telemetrySteps.size } : {}),
      ...(this.#telemetryHasDuration ? { durationMs: Math.round(this.#telemetryDurationMs) } : {}),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    };
  }

  #observeTelemetryEvent(
    event: { type: string; time?: unknown; data?: unknown },
    inOwnSuffix: boolean,
    resolvedAssistantUsage?: Record<string, unknown> | null,
  ): boolean {
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === "subagent/descriptor") {
      if (data.mode === "continuable" || data.mode === "one-shot") this.#telemetryMode = data.mode;
      const model = formatSubagentModel(data.agentProvider, data.agentModel);
      if (model !== undefined) this.#telemetryModel = model;
      const label = subagentLabel(data);
      if (label !== undefined) this.#telemetryLabel = label;
      return true;
    }
    if (!inOwnSuffix) return false;
    const selected = selectedSubagentPreset(event);
    if (selected !== undefined) {
      this.#telemetryPreset = selected;
      return true;
    }
    const eventTime = typeof event.time === "number" && Number.isFinite(event.time) && event.time >= 0
      ? event.time
      : undefined;
    if (event.type === "turn/start") {
      this.#telemetryStatus = "running";
      this.#telemetryActiveTurnStart = eventTime;
      return true;
    }
    if (event.type === "turn/end") {
      if (
        this.#telemetryActiveTurnStart !== undefined &&
        eventTime !== undefined &&
        eventTime >= this.#telemetryActiveTurnStart
      ) {
        this.#telemetryDurationMs += eventTime - this.#telemetryActiveTurnStart;
        this.#telemetryHasDuration = true;
      }
      this.#telemetryActiveTurnStart = undefined;
      this.#telemetryStatus = mapSubagentStopReason(data.reason) ?? "failed";
      return true;
    }
    if (event.type === "assistant/message") {
      const turn = typeof data.turn === "number" ? data.turn : undefined;
      const step = typeof data.step === "number" ? data.step : undefined;
      const stepKey =
        turn !== undefined && step !== undefined
          ? `${turn}:${step}`
          : `anon:${++this.#telemetryAnonStep}`;
      this.#telemetrySteps.add(stepKey);
      const usage =
        resolvedAssistantUsage !== undefined
          ? (resolvedAssistantUsage ?? undefined)
          : extractAssistantUsageRecord("assistant/message", data);
      const out = validUsageOutputTokens(usage);
      if (out !== undefined) {
        this.#telemetryStepOutputTokens.set(stepKey, out);
      }
      const message = isRecord(data.message) ? data.message : undefined;
      if (message !== undefined) {
        const text = textBlocks(message.content).trim();
        if (text !== "") this.#telemetryReport = text;
      }
      return true;
    }
    return false;
  }

  #notifyTelemetry(): void {
    if (this.#options.onTelemetry === undefined) return;
    const snapshot = this.telemetry();
    if (Object.keys(snapshot).length === 0) return;
    this.#options.onTelemetry(this.nativeId, snapshot);
  }

  /** Announce the child to Paseo as a provider-owned subsession. Idempotent. */
  open(parentSessionId: string): void {
    if (this.#opened || this.#options.closed()) return;
    this.#opened = true;
    this.#options.emit({
      type: "session.opened",
      sessionId: this.id,
      parentSessionId,
      // Read-only, but it must still advertise `session.subsession`: Paseo
      // refuses to attach a child whose parent did not negotiate it, so a
      // grandchild under this read-only child needs it too. No prompt/configure
      // capability is offered, so Paseo cannot drive the child.
      //
      // `session.can_stop_runtime` travels with it: the host gates its
      // idle-cleanup question on the child's *negotiated* capabilities, so
      // without it a child runtime would be released without asking and a
      // background job the child left running would end with it.
      capabilities: this.#options.subsession ? ["session.subsession", "session.can_stop_runtime"] : [],
      restoration: "parent",
      cwd: this.#options.cwd,
      // Paseo addresses an archive request by persistence handle, not by session
      // id (its opencode adapter archives through the provider's native handle
      // for the same reason). Without one a subagent cannot be archived at all:
      // the click would be a Paseo-local mark that the next replay undoes.
      persistence: { version: 1, data: { sessionId: this.#options.nativeId } },
      ...(this.#options.title === undefined ? {} : { title: this.#options.title }),
    });
  }

  /** Fold one native child session event into this child's timeline. */
  event(event: { type: string; [key: string]: unknown }): void {
    if (this.#options.closed()) return;
    this.#observedLive = true;
    // The real turn terminal comes from `turn/end`, not from an idle status:
    // a failed, aborted, or token-capped turn must not read as completed.
    const outputError = this.#outputError;
    if (event.type === "turn/end") {
      const data = isRecord(event.data) ? event.data : {};
      this.#endTurn(childTurnState(data.reason));
    } else if (event.type === "turn/start") {
      // The child's own turn bracket is the more direct live signal that a turn
      // began: it rides the child's event channel, while `session.status` rides
      // the agent lifecycle notification and can be held for a child whose label
      // the bridge has not learned yet. DSH 0.2.2 also changed when a subagent
      // session's events are published (session announcement now precedes agent
      // registration), so relying on the status frame alone silently lost the
      // second (reused) turn's running state. Announce here, deduplicated against
      // the status path by turn id.
      this.#announceTurnStarted();
    }
    let resolvedAssistantUsage: Record<string, unknown> | null | undefined;
    if (event.type === "assistant/message") {
      const data = isRecord(event.data) ? event.data : {};
      const extracted = extractAssistantUsageRecord("assistant/message", data);
      const validUsage = isValidUsageRecord(extracted) ? extracted : undefined;
      resolvedAssistantUsage = validUsage ?? null;
      if (validUsage !== undefined) {
        this.#lastUsage = providerUsage(validUsage);
        this.#options.emit({
          type: "session.usage",
          sessionId: this.id,
          ...(this.#turnId === null ? {} : { turnId: this.#turnId }),
          usage: this.#lastUsage,
        });
      }
    }
    if (this.#observeTelemetryEvent(event, true, resolvedAssistantUsage)) {
      if (event.type === "turn/end" && outputError && this.#telemetryStatus === "completed") this.#telemetryStatus = "failed";
      this.#notifyTelemetry();
    }
    for (const item of this.#timeline.consume(event)) {
      this.#options.emit({ type: "timeline.item", sessionId: this.id, item });
    }
  }

  /** Mirror the child's own agent lifecycle into its turn state. */
  status(status: string): void {
    if (this.#options.closed()) return;
    this.#observedLive = true;
    if (status === "running") {
      this.#announceTurnStarted();
      return;
    }
    // Idle with no explicit `turn/end` observed: close the turn as completed
    // rather than leaving the child stuck "running" forever, and notify the
    // parent's subagent card telemetry so live cards settle promptly too.
    const closedTurn = this.#turnId !== null && !this.#turnEnded;
    const state = this.#outputError ? "failed" : "completed";
    if (closedTurn) this.#endTurn("completed");
    else this.#outputError = undefined;
    if (this.#telemetryStatus === "running" || closedTurn) {
      this.#telemetryStatus = state;
      this.#notifyTelemetry();
    }
  }

  /**
   * Announce that a child turn is running, once per turn id.
   *
   * Two live signals can open a turn — see {@link #turnAnnounced} — and either
   * may arrive first, so both callers go through here: a new turn id is minted
   * when none is open (or the previous one already ended), and the `started`
   * event is emitted only by the first signal to claim the latch.
   *
   * The status path alone used to emit on every `running` transition; a
   * transition arrives once per turn, so announcing per turn keeps that
   * behaviour while letting `turn/start` stand in when the status frame is lost.
   */
  #announceTurnStarted(): void {
    if (this.#turnEnded || this.#turnId === null) {
      this.#turnId = `turn:${randomUUID()}`;
      this.#turnEnded = false;
      this.#turnAnnounced = false;
    }
    if (this.#turnAnnounced) return;
    this.#turnAnnounced = true;
    this.#options.emit({ type: "session.turn", sessionId: this.id, turnId: this.#turnId, state: "started" });
  }

  #outputError?: string;

  outputError(message: string): void {
    this.#outputError = message;
  }

  #endTurn(state: "completed" | "canceled" | "failed"): void {
    const turnId = this.#turnId ?? `turn:${Date.now()}`;
    const error = state === "canceled" ? undefined : this.#outputError;
    this.#outputError = undefined;
    this.#turnId = null;
    this.#turnEnded = true;
    this.#turnAnnounced = false;
    this.#options.emit({
      type: "session.turn", sessionId: this.id, turnId,
      state: error ? "failed" : state,
      ...(error ? { error: { message: error } } : {}),
    });
  }

  /**
   * Fail this child loudly because the process serving it is gone.
   *
   * Paseo's child channel consumes exactly two terminal signals for a subagent
   * (`session.runtime_failed` / `session.closed`); a child that gets neither keeps
   * the status its row was created with, and Paseo's default on attach is
   * "running". A shared `dsh` child dying mid-subagent therefore left the row
   * pulsing for the life of the daemon, with any question card the child held
   * still pending — and nothing was even logged, because the child views are
   * owned by `DshSession` while the process-level exit fan-out only knows the
   * sessions that attached to `DshProcess`.
   *
   * One signal, not three: the terminal `session.turn` is deliberately not
   * emitted. `runtime_failed` already settles the row (the host maps it to
   * `status: "failed"` and rejects the pending permissions), and a `turn` row
   * would additionally have to invent a turn id for a turn DSH never closed.
   *
   * The turn state is cleared so a frame that still races in cannot reopen it:
   * with `#turnId === null` a late idle status has nothing to close, and
   * `#turnEnded` keeps it from being closed again. The root's `#closed` latch
   * then blocks every later child frame, so this runs once per child — its one
   * caller is `DshSession`'s `onExit`.
   *
   * @param message - why the runtime went away, shown to the user.
   */
  fail(message: string): void {
    if (this.#options.closed()) return;
    // Only a child that has not settled yet can fail. A child whose last turn
    // already ended — normally, cancelled, or by a replay's terminal — was shown
    // to the user with that state; a shared-process exit later must not rewrite
    // it to failed. Paseo's `acceptChildEvent` upserts `runtime_failed` as
    // `status: "failed"` unconditionally, so an already-completed subagent row
    // flipped to failed whenever the daemon's shared `dsh` child went away.
    if (this.#turnEnded && this.#turnId === null) return;
    this.#turnId = null;
    this.#turnEnded = true;
    this.#telemetryStatus = "failed";
    this.#notifyTelemetry();
    this.#options.emit({
      type: "session.runtime_failed",
      sessionId: this.id,
      error: { message },
    });
  }

  /**
   * Replay a stored child log into this child's timeline, once, on reopen.
   *
   * Only events in the child's own suffix (past any fork-inherited prefix) are
   * replayed, so a forked child does not re-show its parent's conversation or a
   * sibling's tool work as its own. The last `turn/end` in the own suffix
   * restores the terminal status.
   *
   * A suffix that carries *no* terminal — the last bracket is a `turn/start`, or
   * the log never closed a turn at all — is not evidence of life. A child that
   * is still running writes the same tail (a live agent between two steps ends
   * on `step/start`), so the shape alone cannot tell the two apart, and DSH
   * appends no "the process died" fact. The live channel is the only proof, so
   * `live` (the bridge announced this child in this process) and
   * {@link #observedLive} gate the decision: with no such proof the turn is
   * closed as `canceled`, exactly the status Paseo's own adapters give an
   * interrupted turn, instead of leaving the row pulsing forever — Paseo's
   * default on attach is "running" and its host only consumes a *terminal*
   * `session.turn`.
   *
   * @param live - positive live-channel evidence for **this child**, from the
   *   caller that read the durable catalog.
   * @param terminalBuffered - the child's `turn/end` already arrived and is held
   *   in the replay buffer (it landed during the history read). The replayed
   *   suffix still ends inside the turn, but closing it as canceled would emit a
   *   spurious terminal right before the real one; the buffered terminal is the
   *   live proof, exactly like `live`.
   * @param processKeptRunning - this session joined a process that was already
   *   serving conversations, so nothing it was running has been interrupted. It
   *   proves an **open turn** in the child's own log is still running, and
   *   nothing more: a child with no recorded turn may be one that was created and
   *   never started, so this must not be read as per-child evidence.
   */
  replay(
    events: Array<{ type: string; seq?: number; time?: number; data: unknown }>,
    inheritedEventCount = 0,
    live = false,
    terminalBuffered = false,
    processKeptRunning = false,
  ): void {
    if (this.#options.closed()) return;
    let fallbackSeq = 0;
    let lastTurnEnd: "completed" | "canceled" | "failed" | undefined;
    let turnOpen = false;
    let sawTurn = false;
    let lastTimestamp: string | undefined;
    for (const event of events) {
      const seq = typeof event.seq === "number" ? event.seq : fallbackSeq++;
      const inOwnSuffix = seq >= inheritedEventCount;
      this.#observeTelemetryEvent(event, inOwnSuffix);
      if (!inOwnSuffix) continue;
      const data = isRecord(event.data) ? event.data : {};
      const timestamp = replayTimestamp(event);
      if (timestamp !== undefined) lastTimestamp = timestamp;
      if (event.type === "turn/start") {
        turnOpen = true;
        sawTurn = true;
      } else if (event.type === "turn/end") {
        turnOpen = false;
        sawTurn = true;
        lastTurnEnd = childTurnState(data.reason);
      }
      if (event.type === "user/message") {
        const source = isRecord(data.source) ? data.source : {};
        // A goal round is the one non-human source kind that still produces a
        // row — the same compact status row the root replay and the live child
        // path draw (see `isGoalRoundSource`). It is never a user row.
        if (isGoalRoundSource(source)) {
          const itemTimestamp = timestamp ?? lastTimestamp;
          for (const item of this.#timeline.consume({ type: event.type, seq, data })) {
            this.#options.emit({
              type: "timeline.item",
              sessionId: this.id,
              ...(itemTimestamp === undefined ? {} : { timestamp: itemTimestamp }),
              item,
            });
          }
          continue;
        }
        // The same rule the root replay applies — see {@link replayRowSource}:
        // a host envelope is replayed as a row too, so a child that was ever
        // messaged through Paseo keeps the instruction on reopen.
        const rowSource = replayRowSource(source);
        if (rowSource === undefined) continue;
        // `messageRowText`, not `textBlocks`: a prompt that carried only an
        // image has no text block, and skipping it made the user's turn (and its
        // revert token) disappear on every reopen. A genuinely empty message —
        // no blocks at all — still has no row.
        const text = messageRowText(data.content);
        if (text === "") continue;
        this.#options.emit({
          type: "timeline.item",
          sessionId: this.id,
          ...(timestamp === undefined ? {} : { timestamp }),
          item: {
            type: "user_message",
            id: `user:history:${seq}`,
            text,
            clientMessageId: `history:${seq}`,
            // The DSH event carries the message id the bridge returned, which is
            // exactly the token a live row would carry — so a replayed
            // conversation is rewindable to the same places. A host envelope has
            // no rewind entry of its own.
            ...(rowSource === "user" && typeof data.id === "string"
              ? { revertToken: { messageId: data.id } }
              : {}),
          },
        });
        continue;
      }
      const itemTimestamp = timestamp ?? lastTimestamp;
      for (const item of this.#timeline.consume({
        type: event.type,
        seq,
        ...(typeof event.time === "number" ? { time: event.time } : {}),
        data,
      })) {
        this.#options.emit({
          type: "timeline.item",
          sessionId: this.id,
          ...(itemTimestamp === undefined ? {} : { timestamp: itemTimestamp }),
          item,
        });
      }
    }
    // The stored log's own terminal: only the terminal is emitted, so a failed
    // or cancelled child is never shown as completed.
    if (!turnOpen && lastTurnEnd !== undefined) {
      this.#notifyTelemetry();
      this.#endReplayedTurn(lastTurnEnd);
      return;
    }
    // Nothing in the suffix closes the turn (an open last turn, or no turn at
    // all). Only positive live evidence may leave that as "running" — Paseo's
    // default on attach; without it the child is closed as canceled rather than
    // announced as something still running.
    if (turnOpen || !sawTurn) {
      // Adopting the shared process proves the OPEN TURN is still real: that
      // process never stopped, so a turn its log left open is still running. It
      // does not prove a child with no recorded turn was ever running — that
      // shape is a child created but never started (or a dead one), so only the
      // live channel may keep it running. A terminal that arrived during the
      // replay window is equally positive evidence, but only for a turn it can
      // close: with no turn in the log it proves nothing about this child.
      const adoptingProvesOpenTurn = (live || processKeptRunning) && turnOpen;
      const bufferedTerminalClosesTurn = terminalBuffered && turnOpen;
      if (adoptingProvesOpenTurn || bufferedTerminalClosesTurn || this.#observedLive) {
        this.#notifyTelemetry();
        return;
      }
      this.#options.log(
        `subagent ${this.nativeId}: stored history ends with no turn terminal ` +
          `(${turnOpen ? "the last turn was never closed" : "no turn was ever recorded"}); ` +
          "closing it as canceled",
      );
      // The rows of a tool whose `tool/result` can never arrive would pulse
      // forever too, so they are settled with the same status `turn/end` gives
      // an aborted turn.
      for (const item of this.#timeline.settleRunningTools()) {
        this.#options.emit({ type: "timeline.item", sessionId: this.id, item });
      }
      // A compaction marker the log left in `loading` pulses for the same
      // reason and is closed the same way (there is no canceled compaction).
      for (const item of this.#timeline.settleLoadingCompactions()) {
        this.#options.emit({ type: "timeline.item", sessionId: this.id, item });
      }
      this.#telemetryStatus = "canceled";
      this.#notifyTelemetry();
      this.#endReplayedTurn("canceled");
    }
  }

  /** Emit the single terminal `session.turn` a replay restores. */
  #endReplayedTurn(state: "completed" | "canceled" | "failed"): void {
    this.#turnId = null;
    this.#turnEnded = true;
    this.#options.emit({
      type: "session.turn",
      sessionId: this.id,
      turnId: `replay:${this.id}`,
      state,
    });
  }

  // --- read-only surface: a child is never driven from Paseo ---

  /** A child is a read-only view; a prompt fails loudly instead of vanishing. */
  async prompt(prompt: ProviderPrompt): Promise<void> {
    this.#options.emit({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId: prompt.clientMessageId,
      result: {
        type: "failed",
        error: { message: "subagent sessions are read-only in Paseo; send work from the parent session" },
      },
    });
  }

  configState(): ProviderConfigState {
    throw new Error("subagent sessions have no configuration");
  }

  async configure(): Promise<void> {
    throw new Error("subagent sessions are read-only");
  }

  async interrupt(): Promise<void> {
    throw new Error("subagent sessions are read-only");
  }

  /** Resolution routes to the owning root, which attributes it by permission id. */
  resolvePermission(permissionId: string, response: ProviderPermissionResponse): void {
    this.#options.resolvePermission(permissionId, response);
  }

  async close(): Promise<void> {
    // `restoration: "parent"` children are removed by Paseo, which sends no
    // session.close; a read-only view owns nothing to release.
  }
}

/**
 * Translate one Paseo content block into the shape the bridge hands DSH.
 *
 * DSH's prompt content is `text` and `image` only, while Paseo's
 * `ProviderContent` is wider: an uploaded file, a review, a forge change
 * request/issue. Paseo's own providers (Claude, Codex, …) render those to a
 * text block and hand that text to the agent — uploaded files are never copied,
 * the absolute path on disk is the payload — so this mirrors that mapping
 * instead of rejecting the prompt. The rendered text is
 * {@link renderPromptAttachmentAsText}, byte-for-byte Paseo's own format.
 *
 * A block with no DSH counterpart and no Paseo rendering fails loudly rather
 * than being dropped: the model would otherwise receive a prompt silently
 * missing its evidence. {@link DshSession.prompt} catches that throw as a failed
 * *prompt* — one untranslatable block must never be reported as a session-level
 * error, which the daemon treats as terminal for the whole conversation.
 */
export function toDshContent(block: ProviderContent): Record<string, unknown> {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "image") return { type: "image", data: block.data, mimeType: block.mimeType };
  return { type: "text", text: renderPromptAttachmentAsText(block) };
}

/**
 * How Paseo brands one git forge in prompt text.
 *
 * Ported from `@getPaseo/protocol/forge-manifest` (the declarative half the
 * daemon's renderer reads). @getpaseo/server is not a runtime dependency of this
 * plugin, so the table is copied rather than imported.
 */
interface ForgePresentation {
  displayName: string | undefined;
  changeRequestAbbrev: string;
  changeRequestNumberPrefix: string;
  issueNumberPrefix: string;
}

const FORGE_PRESENTATIONS: Readonly<Record<string, ForgePresentation>> = {
  github: { displayName: "GitHub", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  gitlab: { displayName: "GitLab", changeRequestAbbrev: "MR", changeRequestNumberPrefix: "!", issueNumberPrefix: "#" },
  gitea: { displayName: "Gitea", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  forgejo: { displayName: "Forgejo", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  codeberg: { displayName: "Codeberg", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
};

/**
 * A forge id's presentation, or Paseo's neutral shape for an id this build does
 * not know (a self-hosted forge a newer daemon reports). Every neutral field is
 * named exactly like `getForgeDefinitionOrNeutral`'s, quirks included.
 */
function forgePresentation(forge: string | undefined): ForgePresentation {
  return FORGE_PRESENTATIONS[forge as string] ?? {
    displayName: forge,
    changeRequestAbbrev: "PR",
    changeRequestNumberPrefix: "#",
    issueNumberPrefix: "#",
  };
}

/** The per-line diff markers of a review attachment. */
const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

/** One review context line number, left-padded; an absent side renders `-`. */
function padLineNumber(lineNumber: number | null): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

interface ChangeRequestFields {
  forge: string | undefined;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}

/** A forge change request, exactly as Paseo's own renderer writes it. */
function renderChangeRequestAttachment(input: ChangeRequestFields): string {
  const forge = forgePresentation(input.forge);
  const lines = [
    `${forge.displayName} ${forge.changeRequestAbbrev} ${forge.changeRequestNumberPrefix}${input.number}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) lines.push(`Project: ${input.projectPath}`);
  if (input.baseRefName) lines.push(`Base: ${input.baseRefName}`);
  if (input.headRefName) lines.push(`Head: ${input.headRefName}`);
  if (input.body) lines.push("", input.body);
  return lines.join("\n");
}

/** A forge issue, exactly as Paseo's own renderer writes it. */
function renderIssueAttachment(input: {
  forge: string | undefined;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}): string {
  const forge = forgePresentation(input.forge);
  const lines = [`${forge.displayName} Issue ${forge.issueNumberPrefix}${input.number}: ${input.title}`, input.url];
  if (input.projectPath) lines.push(`Project: ${input.projectPath}`);
  if (input.body) lines.push("", input.body);
  return lines.join("\n");
}

/** A code review with its surrounding diff lines, as Paseo's renderer writes it. */
function renderReviewAttachment(attachment: Extract<ProviderContent, { type: "review" }>): string {
  const lines = [`Paseo review attachment (${attachment.mode})`, `CWD: ${attachment.cwd}`];
  if (attachment.baseRef) lines.push(`Base: ${attachment.baseRef}`);
  attachment.comments.forEach((comment, index) => {
    lines.push(
      "",
      `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
      comment.body,
      comment.context.hunkHeader,
    );
    const target = comment.context.targetLine;
    for (const line of comment.context.lines) {
      const isTarget =
        line.oldLineNumber === target.oldLineNumber &&
        line.newLineNumber === target.newLineNumber &&
        line.type === target.type &&
        line.content === target.content;
      const prefix = isTarget ? "> " : "  ";
      lines.push(
        `${prefix}${padLineNumber(line.oldLineNumber)} ${padLineNumber(line.newLineNumber)} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`,
      );
    }
  });
  return lines.join("\n");
}

/**
 * Render one Paseo attachment block as the text its own providers send to the
 * model.
 *
 * Ported line-for-line from `@getpaseo/server@0.12.0`
 * (`dist/server/server/agent/prompt-attachments.js`, `renderPromptAttachmentAsText`),
 * including the legacy `github_pr`/`github_issue` wire kinds. Text and image
 * blocks never reach this function: they have native DSH counterparts. An
 * unknown type throws — Paseo's protocol may grow a block this build cannot
 * translate, and a prompt silently missing an attachment is worse than a failed
 * prompt.
 */
export function renderPromptAttachmentAsText(block: ProviderContent): string {
  switch (block.type) {
    case "forge_change_request":
      return renderChangeRequestAttachment({
        forge: block.forge,
        number: block.number,
        title: block.title,
        url: block.url,
        body: block.body,
        projectPath: block.projectPath,
        baseRefName: block.baseRefName,
        headRefName: block.headRefName,
      });
    // COMPAT(githubAttachmentKinds): legacy wire kinds for older clients and
    // daemons, same window Paseo's own renderer keeps them.
    case "github_pr":
      return renderChangeRequestAttachment({
        forge: "github",
        number: block.number,
        title: block.title,
        url: block.url,
        body: block.body,
        baseRefName: block.baseRefName,
        headRefName: block.headRefName,
      });
    case "forge_issue":
      return renderIssueAttachment({
        forge: block.forge,
        number: block.number,
        title: block.title,
        url: block.url,
        body: block.body,
        projectPath: block.projectPath,
      });
    case "github_issue":
      return renderIssueAttachment({
        forge: "github",
        number: block.number,
        title: block.title,
        url: block.url,
        body: block.body,
      });
    case "text":
      return block.text;
    case "review":
      return renderReviewAttachment(block);
    case "uploaded_file":
      // The file already sits on disk at this absolute path — Paseo does not
      // inline or copy it, so the path is the whole attachment.
      return [
        `Uploaded file: ${block.fileName}`,
        `Path: ${block.path}`,
        `MIME: ${block.mimeType}`,
        `Size: ${block.size} bytes`,
      ].join("\n");
    default: {
      // The protocol is wider than this build's union at runtime. Report the
      // wire type so the failure names the block the daemon sent.
      const unknown = block as { type?: unknown };
      throw new Error(`unsupported prompt content type "${String(unknown.type)}"`);
    }
  }
}

/**
 * Map DSH's per-step token accounting onto Paseo's usage fields.
 *
 * DSH attaches usage to the assistant message because it keeps no separate usage
 * record, so this is the only place the numbers exist to forward.
 */
function providerUsage(raw: Record<string, unknown>): ProviderUsage {
  return {
    ...(isSafeNonNegInt(raw.inputTokens) ? { inputTokens: raw.inputTokens } : {}),
    ...(isSafeNonNegInt(raw.cacheReadTokens) ? { cachedInputTokens: raw.cacheReadTokens } : {}),
    ...(isSafeNonNegInt(raw.outputTokens) ? { outputTokens: raw.outputTokens } : {}),
  };
}

/**
 * Map a DSH `turn/end` reason to a Paseo subagent terminal status. Only an
 * explicit `completed` reads as completed; a cancelled, failed, blocked,
 * token-capped, or crash-orphaned turn must not.
 */
function childTurnState(reason: unknown): "completed" | "canceled" | "failed" {
  const kind = isRecord(reason) ? reason.kind : undefined;
  if (kind === "completed") return "completed";
  if (kind === "aborted") return "canceled";
  return "failed";
}

/**
 * Answer key Paseo's shared question UI returns under `updatedInput.answers`.
 * Questions without a header still need a distinct key, so the position is used.
 */
function headerOf(question: DshQuestion, index: number): string {
  if (typeof question.header === "string" && question.header.trim().length > 0) return question.header;
  if (typeof question.id === "string" && question.id.trim().length > 0) return question.id;
  return `Question ${index + 1}`;
}

/**
 * One distinct answer key per question of a card.
 *
 * Paseo's shared picker collects the whole batch into
 * `updatedInput.answers`, keyed by the question's `header` (its own
 * `buildQuestionFormAnswers`), and this plugin sends that same string as the
 * card's question key. DSH only requires a question `id` to be unique, so a model
 * may give two questions the same header; both would then share one answer slot
 * and the second selection would silently overwrite the first. The header is
 * generated on this side of the protocol, so duplicates are made unique here
 * rather than losing an answer. A later duplicate gets a ` (n)` suffix; the loop
 * also covers a model header that already looks like one.
 */
function uniqueHeaders(questions: readonly DshQuestion[]): string[] {
  const used = new Set<string>();
  return questions.map((question, index) => {
    const base = headerOf(question, index);
    let header = base;
    let suffix = 1;
    while (used.has(header)) {
      suffix += 1;
      header = `${base} (${suffix})`;
    }
    used.add(header);
    return header;
  });
}

/** One question's answer in DSH's shape: option labels, and what the user typed. */
type QuestionAnswer = { selected: string[]; custom?: string };

/**
 * Recover one question's answer from a permission response.
 *
 * DSH keeps the two channels apart: `selected` holds option labels only and
 * `custom` holds what the user typed, which is also how DSH's own question card
 * answers. Paseo answers through `updatedInput.answers[<header>]` as **one
 * string**: a single-select question returns the chosen label, or the typed text
 * in its place; a multi-select one joins the chosen labels and then any typed text
 * with ", ". So a single-select answer is a label when it matches one exactly and
 * typed text otherwise, and a multi-select answer is read against the question's
 * own labels (see {@link readMultiSelect}) instead of being split — a label may
 * itself contain ", ", which is exactly what splitting cannot recover.
 * `selectedActionId` is only a fallback for button-style resolutions.
 *
 * A denial has no labels at all; the user's dismissal note is the answer.
 *
 * Pure, and exported so the answer reading can be unit-tested directly (see
 * `test/question-answer.test.cjs`) instead of only through a scripted bridge.
 */
export function selectAnswer(
  question: DshQuestion,
  header: string,
  response: ProviderPermissionResponse,
): QuestionAnswer {
  if (response.behavior === "deny") {
    return {
      selected: [],
      ...(response.message === undefined ? {} : { custom: response.message }),
    };
  }
  const answers = isRecord(response.updatedInput) ? response.updatedInput["answers"] : undefined;
  const raw = isRecord(answers) ? answers[header] : undefined;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const text = raw.trim();
    if (question.multiSelect === true) {
      return readMultiSelect(text, (question.options ?? []).map((option) => option.label));
    }
    const match = (question.options ?? []).find((option) => option.label === text);
    return match === undefined ? { selected: [], custom: text } : { selected: [match.label] };
  }
  const options = question.options ?? [];
  const index = Number(response.selectedActionId);
  const label = Number.isInteger(index) ? options[index]?.label : undefined;
  return { selected: label === undefined ? [] : [label] };
}

/**
 * Read a multi-select answer as the labels it starts with and the typed text after
 * them.
 *
 * Paseo joins the chosen labels with ", " and appends the picker's "Other" text the
 * same way, and a label may itself contain ", " — so the string cannot be split.
 * At each position the longest label that is followed by ", " or ends the string
 * wins, so "Red, warm" is one option when the question offers it, not "Red" plus
 * typed "warm". Whatever no label accounts for is the text the user typed, which
 * Paseo always appends last.
 */
function readMultiSelect(text: string, labels: readonly string[]): QuestionAnswer {
  const longestFirst = [...new Set(labels)]
    .filter((label) => label.length > 0)
    .sort((a, b) => b.length - a.length);
  const selected: string[] = [];
  let rest = text;
  for (;;) {
    const label = longestFirst.find(
      (candidate) => !selected.includes(candidate) && (rest === candidate || rest.startsWith(`${candidate}, `)),
    );
    if (label === undefined) break;
    selected.push(label);
    rest = rest.slice(label.length + ", ".length);
  }
  const custom = rest.trim();
  return custom === "" ? { selected } : { selected, custom };
}

/**
 * Decide a plan review. Only the `implement` button approves; anything else —
 * including a dismissal — names the non-approval option so the model is told to
 * revise the plan rather than to start implementing it.
 */
function planAnswer(question: DshQuestion, response: ProviderPermissionResponse): string[] {
  const { selected } = selectAnswer(question, headerOf(question, 0), response);
  if (selected.length > 0) return selected;
  const approve = question.intent?.approve;
  if (response.behavior === "allow" && response.selectedActionId === "implement") {
    return approve === undefined ? [] : [approve];
  }
  const keep = (question.options ?? []).find((option) => option.label !== approve)?.label;
  return keep === undefined ? [] : [keep];
}

/**
 * A card id that no pending card in this session already holds.
 *
 * `#pendingPermissions` is keyed by this id, so a duplicate **replaces** the
 * earlier promise: the replaced card can no longer be answered, and DSH sits on it
 * until its own timeout. The natural id is not unique by construction — a question
 * request without a tool-call id falls back to one shared literal, and DSH's
 * question service permits several pending questions in one session — so a
 * collision gets a numeric suffix. The caller keeps the returned counter, so a
 * third card skips the suffix the second one took.
 *
 * Pure so the collision rule can be unit-tested directly (see
 * `test/question-answer.test.cjs`); the session layer wraps it in
 * `#nextCardId`.
 *
 * @param id - the card's natural id.
 * @param taken - ids that are already pending in this session.
 * @param seq - the first suffix to try.
 * @returns the id to register and the next suffix to try.
 */
export function uniqueCardId(
  id: string,
  taken: ReadonlySet<string>,
  seq: number,
): { id: string; seq: number } {
  if (!taken.has(id)) return { id, seq };
  let candidate = `${id}:${seq}`;
  let next = seq + 1;
  while (taken.has(candidate)) {
    candidate = `${id}:${next}`;
    next += 1;
  }
  return { id: candidate, seq: next };
}
