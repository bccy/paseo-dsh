/**
 * Display localization for the timeline rows this plugin draws itself.
 *
 * The server half resolves its locale from the daemon's environment
 * (`server/locale.ts`: `DSH_PASEO_LANG`, else `LC_ALL` / `LC_MESSAGES` / `LANG`,
 * else English). This half **cannot** do that, and the reason is structural, not
 * an oversight:
 *
 * - Paseo compiles `index.client.tsx` in the daemon and ships the bundle to the
 *   app, where it is evaluated (React Native or the web UI). `DSH_PASEO_LANG`
 *   belongs to the daemon process; the bundle never carries it.
 * - The client build is esbuild `platform: "neutral"`, with no `define`, and
 *   Paseo's compiler rejects any non-server import of a node builtin — so
 *   `process.env` is neither inlined at build time nor reachable at run time
 *   (`process` there is the app's, and React Native only ever sets `NODE_ENV`).
 * - The plugin client API has no locale service: `PluginClientContext` offers
 *   theme, `layout.platform`, timeline contributions and RPC, and `layout` is
 *   `{ compact, platform }` — nothing about language. The host app does have its
 *   own i18n (Settings → General → Language), but it is not a plugin export, and
 *   the compiler's allow-list (`@getpaseo/plugin*`, react, react-native, zod)
 *   keeps a plugin from importing it.
 *
 * So the policy is written here as a pure function over an environment the
 * caller supplies — identical to the server's chain, asserted by
 * `harness/locale-check.cjs` — and the *client* default stays `zh-CN`, which is
 * what these rows have always rendered. Two consequences worth stating plainly:
 *
 * 1. Today, `DSH_PASEO_LANG=en` localizes the server's copy and not these rows.
 *    That is a known limitation, not a silent one.
 * 2. The moment a host relays the resolved locale, `setLocale()` adopts it and
 *    every lookup below follows live. A host need not change the protocol to do
 *    that: a tool-call item already carries a free-form `metadata` passthrough
 *    (`ToolCallBase.metadata`), and `localeFromMetadata()` reads a `locale` key
 *    from it — see its note for the one-line wiring.
 *
 * Copy provenance, so nothing here is invented:
 *
 * - `toolLabels` for DSH's own tools: DSH's `tool.title.*` strings, taken from
 *   `@deepseek-ai/dsh-client-ui-conversation` (`TOOL_TITLE_KEYS` lives in
 *   `dsh-client-ui-tool`). `skill` comes from `dsh-client-ui-skill`'s own
 *   `row.title`. The three MCP-resource tools have no DSH title at all — DSH
 *   renders them as a generic row — so their labels are the short form of the
 *   tool's own registered description in `dsh-mcp-resources`.
 * - `paseoMcpLabels`: the English label is the official `PASEO_TOOL_CATALOG`
 *   entry from `@getpaseo/protocol@0.12.0`, verbatim; the Chinese column is a
 *   translation of that label. `harness/locale-check.cjs` compares the English
 *   column against the catalog, so a "nicer" wording here is a test failure,
 *   not an improvement. `speak` is the one tool outside the catalog (Paseo's
 *   own `isPaseoToolName` exempts it too), kept because a daemon can still send
 *   it.
 * - `agentMessageEvents` / `agentMessageFallback`: the five headings of 0.12's
 *   agent-to-agent message rows, taken from the protocol's own
 *   `buildAgentMessageDisplay` (`EVENT_LABELS`: "Message received", "Agent
 *   finished", "Agent errored", "Agent needs permission", "Agent closed"), plus
 *   the generic heading a row whose event is unknown or missing degrades to.
 * - `bodyLabels`: block captions. The current renderer does not draw them
 *   (`bodyLabel` is a contract field the row never reads), so they are carried
 *   for completeness only.
 *
 * @module dsh-paseo/client/locale
 */
import type { FailureCode } from "../shared/dsh-plugins-api";
import { translateLocalError } from "../shared/error-translate";

export type Locale = "en" | "zh-CN";

/**
 * User-selected language override from Display settings.
 * `"auto"` clears the override and falls back to the relayed locale (or the
 * client default). Kept structurally equivalent to `shared/settings.ts`'s
 * `LanguageChoice` so this module stays free of `@getpaseo/plugin` and `zod`.
 */
export type LanguageOverride = "auto" | Locale;

/**
 * The event a 0.12 agent-to-agent message row reports.
 *
 * The five values are the protocol's own `AgentMessage.event` enum
 * (`@getpaseo/protocol`'s `agent-message`). Written out here rather than
 * imported so this module stays a pure copy table; a value the protocol adds
 * later degrades to `agentMessageFallback` instead of rendering nothing.
 */
export type AgentMessageEvent = "message" | "finished" | "errored" | "permission-required" | "closed";

/** Every event the row can label, in the protocol's own order. */
export const AGENT_MESSAGE_EVENTS: readonly AgentMessageEvent[] = Object.freeze([
  "message",
  "finished",
  "errored",
  "permission-required",
  "closed",
]);

/**
 * The locale these rows render in until something tells the client otherwise.
 *
 * Not `en`: the client has no environment to read, and Chinese is what a tool
 * row has always shown here, so defaulting to English would change the UI for
 * everyone in the name of a setting nobody can reach yet.
 */
export const DEFAULT_LOCALE: Locale = "zh-CN";

/** One block caption, keyed by the payload it introduces rather than by tool. */
export interface BodyLabels {
  output: string;
  content: string;
  writeContent: string;
  diff: string;
  result: string;
  response: string;
  log: string;
  plan: string;
  /** An agent-to-agent message's own text (0.12's `agent_message` row). */
  message: string;
}

/** Everything the client renders that is language-dependent. */
export interface WorkspaceBadgeText {
  goal: string;
  team: string;
  jobs: string;
  states: Record<"danger" | "warning" | "success" | "info", string>;
  count: (count: number, state: string) => string;
  separator: string;
  unavailable: string;
  readFailure: string;
  blocked: string;
}

/**
 * A failure code the DSH Plugins page can show. The shared contract's
 * {@link FailureCode} is the source of truth (one entry per code the server can
 * send), plus the page-local `render`, which only its error boundary can raise.
 */
export type DshPluginsFailureCode = FailureCode | "render";

/**
 * Copy for the DSH Plugins page (`client/dsh-plugins-page.tsx`).
 *
 * The server half never writes a user-facing sentence: every failure crosses the
 * RPC boundary as a code (`shared/dsh-plugins-api.ts`), and the page picks the
 * words here. `errors` is a `Record<DshPluginsFailureCode, string>` on purpose —
 * a new code without copy is then a compile error, not a blank error card.
 *
 * Interpolation is written as functions (this fork has no client i18n engine;
 * see the module note): the page composes `job.running(job.installAction)` the
 * same way the goal card composes `rounds(round, cap)`.
 */
export interface DshPluginsText {
  /** Screen title and sidebar row label. */
  pageTitle: string;
  header: {
    refresh: string;
    refreshing: string;
    checkUpdates: string;
    checkingUpdates: string;
    notice: string;
    retry: string;
    profile: (profile: string, host: string) => string;
  };
  groups: { enabled: string; disabled: string; dependencies: string };
  badges: {
    official: string;
    protected: string;
    client: string;
    platformUnsupported: string;
    missing: string;
    updateAvailable: (version: string) => string;
  };
  bundle: {
    dependencyNote: string;
    clientNote: string;
    platforms: (platforms: string) => string;
    platformsUnknown: string;
    remove: string;
    confirmRemove: string;
    cancel: string;
    update: (version: string) => string;
    confirmUpdate: (version: string) => string;
    /**
     * The collapsed disclosure line under a card: how many component rows the
     * bundle declares. Tapping it expands the ids; the open state lives only in
     * the page's memory.
     */
    componentCount: (count: number) => string;
  };
  install: {
    title: string;
    hint: string;
    placeholder: string;
    check: string;
    checking: string;
    confirm: string;
    unknown: string;
    trust: string;
    notBundle: string;
    requirements: string;
    requirementsNote: string;
  };
  job: {
    installAction: string;
    removeAction: string;
    updateAction: string;
    /** Batch update; its own action word so "更新失败" cannot mean two rows. */
    updateAllAction: string;
    checkAction: string;
    running: (action: string) => string;
    failed: (action: string) => string;
    succeeded: (action: string) => string;
    failedBadge: string;
    doneBadge: string;
    updatesFound: (count: number) => string;
    /** Trigger on the update-check result card, and its confirm step. */
    updateAll: string;
    confirmUpdateAll: (count: number) => string;
    /** Summary line above the per-target outcomes of a batch. */
    updateResultsSummary: (succeeded: number, failed: number) => string;
  };
  status: { loadingProfile: string };
  errors: Record<DshPluginsFailureCode, string>;
}

/** Editable numeric fields on the Display settings screen. */
export type DisplaySettingsFieldKey =
  | "rowMarginY"
  | "toolRowPaddingY"
  | "toolRowMinHeight"
  | "toolRowGap"
  | "expandedMaxHeight"
  | "commandMaxHeightRatio"
  | "commandMinHeight";

/** Quick-preset keys for timeline spacing. */
export type TimelinePresetKey = "compact" | "default" | "relaxed";

/** Copy for the Display settings screen and its Command Center shortcut. */
export interface DisplaySettingsText {
  /** Settings screen title and header link label on the DSH Plugins page. */
  title: string;
  /** Command Center shortcut title. */
  command: string;
  intro: string;
  save: string;
  saving: string;
  reset: string;
  saved: string;
  saveFailed: string;
  resetDone: string;
  resetFailed: string;
  loading: string;
  invalidNumber: (label: string) => string;
  outOfRange: (label: string, min: number, max: number) => string;
  language: {
    label: string;
    hint: string;
    auto: string;
    en: string;
    zhCN: string;
  };
  presets: {
    label: string;
    hint: string;
    custom: string;
    compact: string;
    default: string;
    relaxed: string;
  };
  advanced: {
    title: string;
    hint: string;
    expand: string;
    collapse: string;
  };
  fields: Record<DisplaySettingsFieldKey, { label: string; hint: string }>;
  renderFailed: string;
}

/** Copy for the unified 4-tab Console screen and its Settings tab sections. */
export interface ConsoleText {
  /** Unified console screen title and sidebar row label. */
  title: string;
  /** Concise subtitle shown in the console header on wide layouts. */
  subtitle: string;
  /** Error boundary fallback for the unified console screen. */
  renderFailed: string;
  /** Fallback text when the Antigravity tab is opened without an Antigravity environment. */
  antigravityUnavailable: string;
  tabs: {
    usage: string;
    antigravity: string;
    plugins: string;
    genui: string;
    settings: string;
  };
  /** Concise install guidance shown on Settings when neither DSH nor Antigravity CLI is detected. */
  setup: {
    title: string;
    description: string;
    dshTitle: string;
    dshHint: string;
    agyTitle: string;
    agyHint: string;
  };
  usagePlaceholder: {
    title: string;
    description: string;
    badge: string;
    highlights: {
      heatmap: string;
      metrics: string;
      pricing: string;
    };
  };
  settingsSections: {
    environment: {
      title: string;
      description: string;
      readyBadge: string;
      placeholderTitle: string;
      placeholderHint: string;
      hostLabel: string;
      cliLabel: string;
      cliMissing: string;
      dshNotDetectedTitle: string;
      dshNotDetectedHint: string;
      dshNotDetectedExpand: string;
      dshNotDetectedCollapse: string;
      profileLabel: string;
      bridgeLabel: string;
      routeLabel: string;
      credentialsLabel: string;
      providersModels: (providers: number, models: number) => string;
      runDoctor: string;
      runningDoctor: string;
      recheck: string;
      statusOk: string;
      statusWarn: string;
      statusFail: string;
      failCalloutTitle: string;
      loading: string;
    };
    general: {
      title: string;
      currencyLabel: string;
      currencyHint: string;
      currencyUsd: string;
      currencyCny: string;
      exchangeRateLabel: string;
      exchangeRateHint: string;
      exchangeRateInvalid: string;
      exchangeRateApply: string;
      pricingLabel: string;
      pricingHint: string;
      pricingAction: string;
      pricingCustomBadge: string;
      pricingPendingHint: string;
    };
    timeline: {
      title: string;
      intro: string;
    };
  };
}

export interface UiText {
  /** Native workspace-row summaries of the existing pill streams. */
  workspaceBadge: WorkspaceBadgeText;
  /** Row label per DSH tool name (`tool.title.*`), falling back to the wire name. */
  toolLabels: Record<string, string>;
  /** Row label per Paseo MCP tool, keyed by the bare name after `mcp__paseo__`. */
  paseoMcpLabels: Record<string, string>;
  /** Head label of an agent-to-agent message row, per protocol event. */
  agentMessageEvents: Record<AgentMessageEvent, string>;
  /** Head label when that row's event is unknown or missing. */
  agentMessageFallback: string;
  /** Captions for an expanded block. */
  bodyLabels: BodyLabels;
  /** Label of a reasoning row. DSH titles every one of them `思考`. */
  thinking: string;
  /** Screen-reader label of the collapsed reasoning row (it opens on tap). */
  expandThinking: string;
  /** Screen-reader label of the expanded reasoning row. */
  collapseThinking: string;
  /** Screen-reader status words for timeline row leading status icons. */
  rowStatus: { running: string; completed: string; failed: string };
  /** Title of an `exit_plan_mode` row, before its plan text. */
  planTitle: string;
  /** Appended to a body cut at the client's size limit. */
  truncated: string;
  /** Copy for the plugin-drawn runtime error notice rows. */
  errorNotice: ErrorNoticeText;
  /** Copy for the goal tools' timeline rows (result card and refusals). */
  goalCard: GoalCardText;
  /** Copy for the composer's background-jobs pill and its popover. */
  jobs: JobsText;
  /** Copy for the composer's goal pill and its popover. */
  goal: GoalText;
  /** Copy for the composer's team pill, its panel and the team_task_* cards (T3). */
  team: TeamText;
  /** Copy for the tool-specific timeline cards (L2). */
  toolCards: ToolCardsText;
  /**
   * DSH tool failures that are neither the goal tools' refusals nor an
   * agent-team refusal, keyed by the `HarnessError.code` the server relays on
   * `metadata.errorCode` (`dsh-tools/lib/types/error-codes.d.ts`,
   * `contracts.d.ts`'s `TOOL_ABORTED*`).
   *
   * `short` replaces the red half of the head, `hint` opens the expanded block;
   * DSH's verbatim text is never replaced, only preceded. Goal refusals and the
   * team table win over this one, and a code missing from this table keeps the
   * verbatim head — the tables only ever add words for a code upstream defines.
   */
  toolFailures: Record<string, { short: string; hint: string }>;
  /** Copy for the DSH Plugins screen and its sidebar row. */
  plugins: DshPluginsText;
  /** Copy for the Display settings screen and its entry points. */
  settings: DisplaySettingsText;
  /** Copy for the unified DSH Console screen, tabs, and Settings tab sections. */
  console: ConsoleText;
}

/** Copy shared by the plugin's error notice rows and error headlines. */
export interface ErrorNoticeText {
  /** Overline for host `[System Error]` assistant messages. */
  systemError: string;
  /** Toggle that reveals the verbatim English diagnostic. */
  original: string;
  /** Toggle that hides the verbatim diagnostic again. */
  hideOriginal: string;
  /** Anti-flash placeholder while the fast model translates an unknown error. */
  translating: string;
}

/**
 * The team pill, panel and task cards (T3, design T2 direction B).
 *
 * The roster is one headline (T7): whale + 「DeepSeek」 + 「N 名成员」 and status
 * chips. 运行中 / 已停止 chips are drawn only when the server half sent
 * `running` for someone — a member without it is unknown, and calling it
 * running or stopped would be the silent degradation the server overlay
 * exists to prevent.
 */
export interface TeamText {
  /** Pill label **and** title (= sheet header): the noun, in every state. */
  title: string;
  /** The headline's teammate count (the Lead — the main session — is not counted). */
  memberCount: (n: number) => string;
  /**
   * The roster headline (T7): the name next to the whale, and the status chips'
   * words, full and short (the narrow-width ladder's second level).
   */
  head: {
    title: string;
    words: { failed: string; running: string; stopped: string; done: string };
    short: { failed: string; running: string; stopped: string; done: string };
  };
  /** The grey tag after an owner the server saw stop (`running === false`) on an unfinished task. */
  ownerStopped: string;
  /** The 进行中 header's trailing note, only drawn when n > 0. */
  stoppedOwners: (n: number) => string;
  /** Task group / mark names: in progress, ready, waiting on blockers, done. */
  marks: { doing: string; ready: string; blocked: string; done: string };
  unowned: string;
  /** `task-3、task-4` → 「等 task-3、task-4」. */
  blockedBy: (ids: string) => string;
  /** Joins blocker ids. */
  listSeparator: string;
  /** Shown in the task section when the board is empty. */
  noTasks: string;
  /** DSH's terminal projection failure, verbatim inside. */
  failure: (message: string) => string;
  /** DSH's advisory overlap sentence in this language, or `undefined` to show it verbatim. */
  translateWarning: (raw: string) => string | undefined;
  /** A team tool's failure sentence in this language, or `undefined` to show it verbatim. */
  translateToolError: (raw: string) => string | undefined;
  /** Before the first read lands, or after the board went away. */
  noTeam: string;
  /** The read failed (transient, kept until the next good poll). */
  unavailable: string;
  /** The detail page's back row (accessibility name). */
  back: string;
  /** Detail page section headers and field labels; also the timeline card's. */
  fields: {
    id: string;
    status: string;
    owner: string;
    blockedBy: string;
    writeScopes: string;
    warnings: string;
    revision: string;
    description: string;
  };
  /** The timeline card's list caption and filter words. */
  card: {
    count: (n: number) => string;
    filter: string;
    unownedFilter: string;
    readyFilter: string;
    notReadyFilter: string;
    more: string;
    /** The quiet toggle under a clamped description, and its other half. */
    expand: string;
    collapse: string;
    action: string;
    actions: Record<string, string>;
  };
}

/**
 * The tool-specific timeline cards (L2): the words their heads and receipts are
 * made of.
 *
 * A card's *shape* is decided in `./tool-call-data`; only the language-dependent
 * halves live here, exactly like `goalCard`/`team`. A DSH value the receipt
 * quotes (a status word, an exit code, a model id) stays verbatim: translating
 * the words around it must never invent a value DSH did not send.
 */
export interface ToolCardsText {
  /** Entry labels for the wire keys a reader should not have to parse. */
  labels: {
    message: string;
    prompt: string;
    code: string;
    description: string;
    id: string;
    host: string;
    workspace: string;
    session: string;
    operation: string;
    path: string;
    name: string;
    target: string;
    relation: string;
    action: string;
    status: string;
    record: string;
    records: string;
    content: string;
    nextRun: string;
    rule: string;
    targets: string;
    timeout: string;
    /** `job_output`'s own knobs — DSH's `wait` / `timeout_ms` args in words. */
    wait: string;
    timeoutMs: string;
  };
  /** `send_message` receipts: the team shape, its old shape, and the subagent-control shape. */
  sent: string;
  sentWithStatus: (status: string) => string;
  delivered: string;
  /** `interrupt_agent` receipts: the team shape (with the status it replaced) and the subagent-control shape. */
  interrupted: (previousStatus: string) => string;
  interruptRequested: string;
  /** `spawn_teammate`: the fork marker after the name, and the creation receipt. */
  inheritsContext: string;
  created: (status: string, model: string) => string;
  /** `wait_agent`: the duration in the head, and the two outcomes. */
  waitSeconds: (n: number) => string;
  waitMinutes: (n: number) => string;
  timedOut: string;
  progressed: string;
  /** DSH's `noProgress.reason` known values; an unknown one stays verbatim. */
  noActivePeer: string;
  /** `list_agents`: the head when there is no teammate to count. */
  leadOnly: string;
  noMembers: string;
  /** `job_output` status words, keyed by DSH's `JobStatus`. */
  jobStatuses: Record<string, string>;
  exitCode: (code: string) => string;
  /** `job_kill`'s receipt. */
  cancellationRequested: string;
  /** `memory_update`'s receipt: the id of the version that replaced the old one. */
  memoryUpdated: (id: string) => string;
  /** `memory_migrate_relation`'s receipt: old edges closed, new edges written. */
  memoryMigrated: (closed: number, opened: number) => string;
  /** `memory_reproject`'s receipt: jobs queued, ids that were not in L1 skipped. */
  memoryQueued: (queued: number, skipped: number) => string;
  /** `memory_reproject`'s head: how many records the call named. */
  recordCount: (n: number) => string;
  /** `plugin_manager`: the per-action words and the `application` outcome words. */
  pluginActions: Record<string, string>;
  pluginListed: (total: number) => string;
  pluginApplications: Record<string, string>;
  /** `schedule_view` / `schedule_edit`: the durable status words and the receipts. */
  scheduleStatuses: Record<string, string>;
  scheduleActions: Record<string, string>;
  scheduleUpdated: string;
  scheduleDeleted: string;
  scheduleNotFound: string;
  scheduleConflict: string;
  /** `remote_*`: the argument-less host list's head and the operation receipts. */
  remoteAllHosts: string;
  remoteCreated: (sessionId: string) => string;
  remoteDownloaded: (bytes: number) => string;
  remoteUploaded: (path: string, bytes: number) => string;
  remoteSent: string;
  remoteTargets: (n: number) => string;
  /**
   * `skill`: the skill's wire name, its resource location, the provider that
   * owns it, and the label introducing its instruction body.
   *
   * A section of its own rather than borrowed `labels.*` words: the skill row is
   * a different kind of card (its location is a directory, a URL or an opaque
   * description depending on the provider), and sharing a word with another
   * card would tie two unrelated shapes together. `name` labels the identifier
   * the head may have replaced with the body's own title — `/name` calls need it.
   */
  skillCard: { name: string; location: string; provider: string; instructions: string };
  /** Structured Q&A card for `ask_question` / `ask_user_question` tool rows. */
  questionCard: {
    question: string;
    questionIndex: (index: number) => string;
    mode: string;
    singleSelect: string;
    multiSelect: string;
    freeText: string;
    optionCount: string;
    options: string;
    optionsIndex: (index: number) => string;
    recommended: string;
    answer: string;
    answerIndex: (index: number) => string;
    skipped: string;
    multiSummary: (count: number, first: string) => string;
  };
}

/**
 * The composer's background-jobs pill.
 *
 * The pill is a **live indicator**: it shows while running/stopping jobs exist
 * and hides once nothing is working. Its label is the bare noun
 * {@link JobsText.pillLabel} in every visible state (user decision 2026-11-05):
 * no count phrase at all. There is deliberately no idle label — settled
 * history belongs to the popover, not to the composer's trigger.
 */
export interface JobsText {
  /** The composer pill's label, in every visible state: no count, no status. */
  pillLabel: string;
  /** The button's title (tooltip, accessibility name, phone sheet header). */
  title: string;
  /** One row's status word, per DSH job status. */
  statuses: Record<string, string>;
  /** Popover line when every job it lists has already settled. */
  allSettled: string;
  /**
   * The folded section's header that hides finished rows.
   *
   * DSH's own job list does the same thing (`settledExpanded = settledOpen ??
   * liveRows.length === 0`): while something is still running, the finished rows
   * fold into one line and the list stays about what is happening now.
   *
   * **No count, and one string for both states.** The count is a row-trailing
   * value, not part of the sentence — the host's own panel rows put it in the
   * muted slot at the end of the row
   * (`packages/app/src/subagents/track.tsx`'s `rowTrailing`,
   * `packages/app/src/components/settings/row-header.tsx`'s `summary`) rather than
   * spelling "3 finished". And the wording must not change when the section
   * opens: only the chevron rotates (the host's `docs/design.md` §12), so a
   * second string for the open state would read as a different group.
   */
  settledLabel: string;
  /** Popover line when the runtime could not read the registry — never "none". */
  unavailable: string;
  /**
   * The stop button's accessibility name. `{title}` is filled by
   * `jobStopA11yLabel` (the row's own title), so the copy keeps the locale's
   * quote style — 「」 in Chinese, straight quotes in English.
   */
  stop: string;
  /**
   * A neutral tip, not an error: the job settled between the last push and the
   * click, so there was nothing left to stop.
   */
  stopAlreadyFinished: string;
  /** A neutral tip: a cancellation was already in flight (a second click). */
  stopAlreadyStopping: string;
  /** A neutral tip: the row is stale — the job is no longer in the list. */
  stopGone: string;
  /**
   * The note after {@link JOB_STOP_TIMEOUT_MS}: the request was accepted, but the
   * job still reports `running`. Neutral, because the verdict is the runtime's.
   */
  stopSentStillRunning: string;
}

/**
 * The goal tools' rows in the timeline (`create_goal` / `get_goal` /
 * `update_goal`), not the composer pill.
 *
 * `status`/`rounds`/`reason`/`empty` and `phases` are DSH's own card copy
 * (`dsh-client-ui-conversation`'s `detail.state` / `detail.goal.*`), so a
 * result reads the same here as in DSH's web UI.
 *
 * `refusals` is keyed by DSH's structured failure code (`HarnessError.code` on
 * the `tool/result`, `dsh-tool-goal`). `short` replaces the red half of the row
 * head; `hint` opens the expanded block. DSH's verbatim text is never replaced,
 * only preceded. A code missing from this table keeps the verbatim head.
 */
export interface GoalCardText {
  status: string;
  rounds: string;
  reason: string;
  empty: string;
  phases: Record<"active" | "disarmed" | "paused" | "blocked" | "complete", string>;
  refusals: Record<string, { short: string; hint: string }>;
}

/**
 * The composer's goal pill.
 *
 * The pill is a **state indicator**, not a live counter like the jobs pill: it
 * stays visible while a goal exists, because the whole point is that the user
 * can pause/resume/clear it — and, since UI-v7, once more after it completes,
 * until the user has seen it. Five states are told apart (DESIGN §2 + UI-v7):
 * auto-continuing, active-but-not-continuing, paused, blocked, complete. The
 * pill's own strings are the noun in every state; the state is the glyph's, and
 * the panel's first row speaks it in full ({@link running} … {@link complete}).
 *
 * `statuses` is keyed by DSH's durable `GoalPhase` plus one non-phase word,
 * `disarmed` (the facts word for `active + disarmed`), and
 * `harness/locale-check.cjs` asserts the table covers exactly the phases
 * `shared/goal.ts` declares plus `disarmed`, so a phase DSH adds later cannot
 * fall through to a raw English word.
 */
export interface GoalText {
  /**
   * The pill's label **and** title in every state: the neutral noun
   * 「目标」/「Goal」. The host uses the title as the accessibility name, desktop
   * tooltip and phone sheet header (`buttons/view.tsx`), so all three read the
   * noun (UI-v7). The state is carried by the glyph, and spelled out in full by
   * the state names below on the panel's first row.
   */
  title: string;
  /**
   * The full state name while the goal is auto-continuing: the accessibility
   * label of the panel's objective row. Drawn nowhere.
   *
   * Deliberately carries **no round fraction**: the round budget is not a
   * completion percentage, and `目标 3/10` reads as "30% done". The budget is a
   * sentence in the popover ({@link rounds}).
   */
  running: string;
  /** The full state name when the goal is active but this process will not continue it. */
  notRunning: string;
  /** The full state name when the goal is paused. */
  paused: string;
  /** The full state name when the goal is blocked. */
  blocked: string;
  /** The full state name when the goal is complete (UI-v7). */
  complete: string;
  /**
   * The completed panel's one-line hint. DSH has no summary field (survey §3):
   * the closing summary is the model's last assistant message, so the panel
   * points there instead of inventing one.
   */
  completeHint: string;
  /**
   * The panel's objective row's accessibility name: the state in full, then
   * what the row is (its action, or the objective when it has none). With the
   * pill's own name fixed to the noun, this is where the state is spoken.
   */
  rowLabel: (state: string, rest: string) => string;
  /** The facts line's first word, per durable phase, plus `disarmed`. */
  statuses: Record<string, string>;
  /**
   * The popover's round line: the round budget as a sentence.
   *
   * `第 N 轮 · 预算 M`, never `N/M`: the cap is a budget DSH may raise while the
   * goal runs, not a completion target (default 256), so a fraction would be
   * read as progress the runtime cannot know.
   */
  rounds: (started: number, max: number) => string;
  /**
   * The "now" line's prefix: `正在：` / `Now: `.
   *
   * The prefix is drawn muted and the todo text in `foreground`, the way the
   * host's task rows separate a label from its value; absent todo means the line
   * is not drawn at all.
   */
  currentTaskPrefix: string;
  /**
   * The one-line explanation for `active + disarmed`.
   *
   * Without it the pill says "not running" and the user has no idea why, or
   * what the 继续 button does. DESIGN §2 fixes the meaning; the wording here is
   * the explanation of that state.
   */
  disarmedHint: string;
  /**
   * The clear page's hint: what clearing means before the user confirms it.
   *
   * The design's rule is "destructive is a colour, not a click": the red row
   * appears only after the user has asked to clear, and this line says what that
   * asks for.
   */
  clearHint: string;
  /**
   * The clear page's hint for a **completed** goal. Clearing one does not stop
   * anything; what it loses is the record `/goal` can still show, so that is
   * what the sentence says.
   */
  completeClearHint: string;
  /**
   * The row-end icon buttons and the edit/clear pages' labels.
   *
   * The icon buttons are unlabelled on screen (a pause glyph and a trash glyph),
   * so these strings are their accessibility names — the only place a screen
   * reader can tell the two buttons apart.
   */
  actions: {
    /** Accessibility name of the pause icon button (goal is auto-continuing). */
    pauseTarget: string;
    /** Accessibility name of the continue icon button (goal is not continuing). */
    resumeTarget: string;
    /** Accessibility name of the objective row, which hands off to the host composer. */
    edit: string;
    /** Accessibility name of the trash icon button and the clear page's red row. */
    clearTarget: string;
    /** The clear page's cancel row. */
    cancel: string;
  };
  /** Shown when clicking edit cannot resolve the session's composer input. */
  composerUnavailable: string;
  /** Accessibility name of the running ring on the whale. */
  runningA11y: string;
  /** Shown while one control action is in flight. */
  busy: string;
  /** Fallback when a control action failed without the runtime's own sentence. */
  controlFailed: string;
  /**
   * A goal-control refusal in this language, or `undefined` to show the raw
   * sentence as it came.
   *
   * The sentences are `@deepseek-ai/dsh-command-goal`'s (`lib/index.js`) and the
   * plugin server's own (`server/session.ts` / `server/provider.ts` /
   * `shared/goal.ts`), matched whole — a sentence with a variable (an action, a
   * phase) is translated only when the variable is one this table names, never
   * half-translated. English answers `undefined` for everything: the runtime
   * already speaks it. **An unknown sentence must come back `undefined`** so the
   * panel shows it verbatim (FIELD-NOTES "silent degradation"); read it through
   * {@link goalControlErrorDisplay}, which also keeps the original.
   */
  translateControlError: (raw: string) => string | undefined;
  /** Popover line when the goal could not be read at all. */
  unavailable: string;
  /** Popover line when the goal was cleared while the panel was open. */
  noGoal: string;
}

/** `/goal`'s usage line (`dsh-command-goal`'s `USAGE`), which DSH appends to some refusals. */
const GOAL_USAGE = /(?:\s*Usage: \/goal \[[^\]]*\])?\s*$/u.source;

/** The `/goal <action>` words the panel sends, in Chinese. */
const GOAL_ACTION_ZH: Record<string, string> = { edit: "编辑", pause: "暂停", resume: "继续", clear: "清除" };

/** DSH's `phaseLabel` words, in Chinese. */
const GOAL_PHASE_ZH: Record<string, string> = { active: "进行中", paused: "已暂停", blocked: "受阻", complete: "已完成" };

/**
 * The known refusals, each matched against the **whole** trimmed sentence.
 * DSH sources: `dsh-command-goal/lib/index.js` (`missingGoal`, the
 * `invalid-edit` / `create` / attachment branches, the `GoalError` catch, the
 * `clear` answer). Plugin sources: `shared/goal.ts` `goalCommandArguments`,
 * `server/session.ts` `controlGoal`, `server/provider.ts` `controlAgentGoal`.
 */
const GOAL_REFUSALS_ZH: ReadonlyArray<readonly [RegExp, (match: RegExpMatchArray) => string | undefined]> = [
  [
    new RegExp(`^No goal is currently set; /goal (\\w+) requires one\\.${GOAL_USAGE}`, "u"),
    (m) => {
      const action = GOAL_ACTION_ZH[m[1] ?? ""];
      return action === undefined ? undefined : `当前没有目标，无法${action}。`;
    },
  ],
  [new RegExp(`^No goal is currently set\\.${GOAL_USAGE}`, "u"), () => "当前没有目标。"],
  [new RegExp(`^Goal editing requires a replacement objective\\.${GOAL_USAGE}`, "u"), () => "编辑目标需要填写新的目标内容。"],
  [
    /^A goal is already (\w+)\. Use \/goal edit <objective> to change it or \/goal clear before replacing it\.$/u,
    (m) => {
      const phase = GOAL_PHASE_ZH[m[1] ?? ""];
      return phase === undefined ? undefined : `已有一个${phase}的目标。要修改它请编辑目标，要换新目标请先清除。`;
    },
  ],
  [
    /^The goal command is not valid for the current state\. Run \/goal to view available commands\.$/u,
    () => "目标当前的状态不允许这个操作（可发送 /goal 查看可用命令）。",
  ],
  [/^Attachments only accompany a goal objective: .*$/u, () => "附件只能随目标内容一起提交。"],
  [/^No goal to clear\.$/u, () => "没有可清除的目标。"],
  [/^Goal cleared\.$/u, () => "目标已清除。"],
  [/^this session is closed; reopen it before controlling its goal$/u, () => "会话已关闭，请重新打开会话后再操作目标。"],
  [/^the goal command was rejected$/u, () => "目标命令被拒绝。"],
  [
    /^no DSH session is open for this agent; send it a message first, then control its goal$/u,
    () => "这个 agent 还没有打开的 DSH 会话，请先给它发一条消息，再操作目标。",
  ],
];

/** One refusal in Chinese, or `undefined` when it is not a known sentence. */
function translateGoalRefusalZh(raw: string): string | undefined {
  const sentence = raw.trim();
  for (const [pattern, render] of GOAL_REFUSALS_ZH) {
    const match = sentence.match(pattern);
    if (match !== null) return render(match);
  }
  return undefined;
}

/** What the panel draws for one control error. */
export interface GoalControlErrorDisplay {
  /** The line drawn in `statusDanger`: the translation, or the raw sentence. */
  readonly message: string;
  /** DSH's own sentence, drawn muted under a translation; absent when `message` already is it. */
  readonly original?: string;
}

/**
 * A control error as the panel shows it: translated when the locale knows the
 * sentence, with the original kept beside it; verbatim otherwise.
 */
export function goalControlErrorDisplay(raw: string, text: GoalText): GoalControlErrorDisplay {
  const translated = text.translateControlError(raw);
  if (translated === undefined || translated === raw) return { message: raw };
  return { message: translated, original: raw.trim() };
}

/**
 * DSH agent-team refusals in Chinese, each matched against the whole trimmed
 * sentence. Sources — **two generations**, both listed because the old sentences
 * are still what DSH ≤ 0.2.1 emits:
 * `dsh-experimental-agent-team/lib/index.js` (TeamError / TeamTaskGraphError) and
 * `dsh-experimental-tool-agent-team/lib/index.js` (list cursor/limit) for the
 * older one; `dsh-agent-team/lib/index.js` (TeamError) and
 * `dsh-tool-agent-team/lib/index.js` (cursor/limit, owner+unowned conflict) for
 * DSH 0.2.2-rc.2+. Tool results arrive as `Error: <message>`; the prefix is
 * optional. An unknown sentence returns `undefined` and is shown verbatim.
 */
const TEAM_REFUSALS_ZH: ReadonlyArray<readonly [RegExp, (m: RegExpMatchArray) => string]> = [
  [/^team task "([^"]+)" not found$/u, (m) => `找不到团队任务 ${m[1]}。`],
  [/^blocker task "([^"]+)" not found$/u, (m) => `找不到依赖任务 ${m[1]}。`],
  [/^stale team task "([^"]+)" revision (\d+); current revision is (\d+)$/u, (m) => `任务 ${m[1]} 已被改动（预期修订 ${m[2]}，当前 ${m[3]}），请重新读取后再试。`],
  [/^team task "([^"]+)" is deleted$/u, (m) => `任务 ${m[1]} 已删除。`],
  [/^team task "([^"]+)" is owned by another member$/u, (m) => `任务 ${m[1]} 已由其他成员认领。`],
  [/^team task "([^"]+)" is not ready to claim$/u, (m) => `任务 ${m[1]} 的依赖未完成，还不能认领。`],
  [/^team task "([^"]+)" is ([^;]+); claim requires pending$/u, (m) => `任务 ${m[1]} 当前为 ${m[2]}，只有待处理任务才能认领。`],
  [/^team task "([^"]+)" has unfinished dependencies; complete them before claiming$/u, (m) => `任务 ${m[1]} 还有未完成的依赖，请先完成依赖再认领。`],
  [/^team task "([^"]+)" is blocked$/u, (m) => `任务 ${m[1]} 被依赖阻塞。`],
  [/^team task "([^"]+)" still blocks "([^"]+)"$/u, (m) => `任务 ${m[1]} 仍被 ${m[2]} 依赖，不能删除。`],
  [/^team task "([^"]+)" cannot block itself$/u, (m) => `任务 ${m[1]} 不能依赖自己。`],
  [/^a team task cannot block itself$/u, () => "任务不能依赖自己。"],
  [/^duplicate blocker "([^"]+)"$/u, (m) => `依赖 ${m[1]} 重复。`],
  [/^task dependency cycle includes "([^"]+)"$/u, (m) => `任务依赖成环（含 ${m[1]}）。`],
  [/^team task "([^"]+)" repeats blocker "([^"]+)"$/u, (m) => `任务 ${m[1]} 重复依赖 ${m[2]}。`],
  [/^blocker task "([^"]+)" for "([^"]+)" is missing or deleted$/u, (m) => `任务 ${m[2]} 的依赖 ${m[1]} 不存在或已删除。`],
  [/^Team task limit (\d+) reached$/u, (m) => `团队任务数已达上限 ${m[1]}。`],
  [/^Team task id space exhausted$/u, () => "团队任务编号已用尽。"],
  [/^task mutation requires its owner or Team Lead$/u, () => "只有任务负责人或队长能改这个任务。"],
  [/^only an in-progress task can be released$/u, () => "只有进行中的任务能放弃认领。"],
  [/^task edit requires subject, description, or write_scopes$/u, () => "编辑任务需要提供标题、说明或写入范围。"],
  [/^set_dependencies requires blocked_by$/u, () => "修改依赖需要提供 blocked_by。"],
  [/^only an in-progress task can complete$/u, () => "只有进行中的任务能标记完成。"],
  [/^only a completed task can reopen$/u, () => "只有已完成的任务能重新打开。"],
  [/^only the Team Lead can reassign tasks$/u, () => "只有队长能改派任务。"],
  [/^only a pending or in-progress task can be reassigned$/u, () => "只有待处理或进行中的任务能改派。"],
  [/^invalid workspace-relative write scope (".*")$/u, (m) => `写入范围不是工作区内的相对路径：${m[1]}`],
  [/^(\w+) must be non-empty$/u, (m) => `${m[1]} 不能为空。`],
  [/^(\w+) exceeds (\d+) characters$/u, (m) => `${m[1]} 超过 ${m[2]} 个字符。`],
  [/^teammate name "([^"]+)" was already used in this Team$/u, (m) => `队员名 ${m[1]} 在本团队已用过。`],
  [/^Team member limit (\d+) reached$/u, (m) => `团队成员数已达上限 ${m[1]}。`],
  [/^teammate name must be lower-kebab-case, at most 64 characters, and not "lead"$/u, () => "队员名必须是小写短横线格式、不超过 64 个字符，且不能是 lead。"],
  [/^active teammate "([^"]+)" not found$/u, (m) => `找不到在岗队员 ${m[1]}。`],
  [/^agent "([^"]+)" is not a member of an active Agent Team$/u, (m) => `agent ${m[1]} 不是在岗团队的成员。`],
  // DSH 0.2.2-rc.2+ (`dsh-agent-team`): the same authorization check reworded
  // for a task board owned by a subagent tree root, plus the two Team-mode
  // refusals that replaced the roster-based membership language.
  [/^agent "([^"]+)" is not a continuable descendant of this task board's root$/u, (m) => `agent ${m[1]} 不是本任务板根代理的可继续子代理。`],
  [/^enable Agent Teams for this Session before using the task board$/u, () => "当前会话还没开启团队，请先启用团队再使用任务板。"],
  [/^change Team mode from the root Session$/u, () => "团队开关只能在根会话里切换。"],
  [/^owner and unowned filters cannot be combined$/u, () => "owner 和 unowned 筛选不能同时使用。"],
  [/^task "([^"]+)" revision (\d+) is visible, but persistence was not confirmed; read the task before retrying$/u, (m) => `任务 ${m[1]} 的修订 ${m[2]} 已可见，但未确认持久化，请先重新读取任务再重试。`],
  [/^only the Team Lead can create teammates$/u, () => "只有队长能创建队员。"],
  [/^Agent Teams service is disposing$/u, () => "团队服务正在关闭。"],
  [/^Agent Teams service disposed$/u, () => "团队服务已关闭。"],
  [/^Agent Teams runtime disposal exceeded (\d+)ms$/u, (m) => `团队服务关闭超时（${m[1]} 毫秒）。`],
  [/^cursor must be a non-negative safe integer$/u, () => "cursor 必须是非负整数。"],
  [/^limit must be an integer from 1 through 100$/u, () => "limit 必须是 1 到 100 的整数。"],
];

/** One team refusal in Chinese, or `undefined` when it is not a known sentence. */
function translateTeamRefusalZh(raw: string): string | undefined {
  const sentence = raw.trim().replace(/^Error:\s*/u, "");
  for (const [pattern, render] of TEAM_REFUSALS_ZH) {
    const match = sentence.match(pattern);
    if (match !== null) return render(match);
  }
  return undefined;
}

/** DSH's overlap warning (`projectTaskView`), in Chinese; anything else verbatim. */
function translateTeamWarningZh(raw: string): string | undefined {
  const match = /^write scopes overlap with (\S+)$/u.exec(raw.trim());
  return match === null ? undefined : `写入范围与 ${match[1]} 重叠`;
}

/** What a team tool's failure shows: the translation with DSH's words kept, or DSH's words alone. */
export function teamToolErrorDisplay(raw: string, text: TeamText): { message: string; original?: string } {
  const translated = text.translateToolError(raw);
  if (translated === undefined || translated === raw) return { message: raw };
  return { message: translated, original: raw.trim() };
}

/**
 * Translate common cross-provider runtime error headlines (e.g. Codex/Claude
 * shell exit-code messages) when rendering in Chinese. Returns `undefined` for
 * English or unrecognized strings so unknown errors stay verbatim.
 */
export function translateCommonToolError(raw: string, locale: Locale = currentLocale()): string | undefined {
  if (locale !== "zh-CN") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const local = translateLocalError(trimmed);
  if (local !== undefined) return local.short;
  return undefined;
}

const TEXT: Record<Locale, UiText> = {
  en: {
    workspaceBadge: {
      goal: "Goal", team: "Team", jobs: "Background", readFailure: "state unreadable", blocked: "blocked",
      states: { danger: "execution failed", warning: "waiting for attention", success: "complete and unread", info: "running" },
      count: (count, state) => `${count} ${state}`, separator: "; ",
      unavailable: "Workspace badges need Paseo app 0.16.0 or later; this app has no workspace badge API.",
    },
    toolLabels: {
      bash: "Bash",
      pwsh: "Pwsh",
      read: "Read",
      write: "Write",
      edit: "Edit",
      grep: "Grep",
      glob: "Glob",
      web_search: "Search",
      web_fetch: "Fetch",
      todo_write: "Update to-do list",
      ask_user_question: "Ask question",
      exit_plan_mode: "Plan",
      subagent: "Create subagent",
      subagent_fork: "Fork a subagent",
      // DSH's own tools. Its UI titles these through `tool.title.*`; a row that
      // fell through to the wire name + wrench was indistinguishable from an
      // MCP call, which is a different thing entirely.
      //
      // `run_code` has no key of its own in DSH: it is the PTC transport, whose
      // variant is `code` (`TOOL_VARIANTS.run_code = "code"` in
      // `dsh-client-ui-tool`), so its title is `tool.title.code` — 代码 / Code.
      // It was the one DSH tool missing here, and it fell back to the wire name.
      run_code: "Code",
      create_goal: "Create goal",
      get_goal: "View goal",
      update_goal: "Update goal",
      // Not a tool DSH registers: the name of the row this plugin draws for an
      // automatic goal round (`server/activity-timeline.ts`). The round number is
      // that row's summary half and comes from the server's own copy table, so the
      // whole line reads `Goal round · 3`.
      goal_round: "Goal round",
      // Not a DSH tool either: the plugin's own goal state row
      // (`server/activity-timeline.ts`), drawn after every `goal/change`. It used
      // to borrow `get_goal`, which titled it "View goal" like the model's call.
      goal_state: "Goal status",
      read_image: "Read image",
      schedule_create: "Create reminder",
      schedule_list: "List reminders",
      schedule_update: "Update reminder",
      schedule_delete: "Delete reminder",
      list_agents: "List subagents",
      send_message: "Send message",
      interrupt_agent: "Interrupt agent",
      list_subagent_models: "List models",
      job_list: "List background jobs",
      job_output: "Read job output",
      job_kill: "Cancel background job",
      terminal_open: "Open terminal",
      terminal_read: "Read terminal",
      terminal_list: "List terminals",
      terminal_send: "Send terminal input",
      terminal_signal: "Signal terminal",
      terminal_close: "Close terminal",
      workflow: "Run workflow",
      ralph: "Run ralph loop",
      session_search: "Search sessions",
      session_trace: "Trace session",
      session_event_read: "Read event",
      session_event_search: "Search events",
      session_event_trace: "Trace event",
      present: "Present files",
      // Rows Paseo's own daemon appends to the agent timeline when a
      // worktree-isolated workspace is created (`worktree-bootstrap.js`). They
      // are not DSH tools, but they arrive as `tool_call` items like any other.
      paseo_worktree_setup: "Prepare worktree",
      paseo_worktree_terminals: "Start worktree terminals",
      cordis_define: "Register Cordis Plugin",
      cordis_run: "Run Cordis Plugin",
      cordis_stop: "Stop Cordis Plugin",
      cordis_undefine: "Remove Cordis Plugin",
      cordis_package_inspect: "Query Cordis environment",
      cordis_runtime_inspect: "Query Cordis environment",
      cordis_inspect: "Query Cordis environment",
      cordis_inspect_list: "Inspect providers",
      cordis_inspect_query: "Query runtime",
      cordis_inspect_self: "Inspect plugins",
      apply_patch: "Apply patch",
      str_replace_editor: "Edit file",
      document_render: "Render document",
      document_convert: "Convert document",
      document_recalculate: "Recalculate workbook",
      enter_worktree: "Enter worktree",
      exit_worktree: "Exit worktree",
      session_send_message: "Send session message",
      cua_run_code: "Run computer use code",
      change_host: "Switch execution host",
      list_host: "List execution hosts",
      load_workspace_dependencies: "Load workspace dependencies",
      // Tools a different profile mounts (`ralph`/`plugin-manager` are disabled
      // in the paseo profile's base, the team tools need the agent-team bundle).
      lsp: "Query code symbols",
      spawn_teammate: "Create teammate",
      team_task_create: "Create team task",
      team_task_get: "Read team task",
      team_task_list: "List team tasks",
      team_task_update: "Update team task",
      wait_agent: "Wait for subagent",
      skill: "Skill",
      list_mcp_resources: "List MCP resources",
      read_mcp_resource: "Read MCP resource",
      list_mcp_resource_templates: "List MCP resource templates",
      mcp_list_tools: "List MCP tools",
      mcp_tool_schema: "Show MCP tool schema",
      mcp_call_tool: "Call MCP tool",
      // The bridge's own archive tool (`dsh-bridge/lib/subagent-archive.js`):
      // our tool, but it arrives as an `unknown` detail, so without a label the
      // row printed the wire name next to a wrench.
      archive_subagents: "Archive subagents",
      // The profile's own plugins register tools DSH has no `tool.title.*` for.
      // Without an entry each row printed its wire name next to the wrench — the
      // phone screenshot that reopened this was `memory_search`. Provenance:
      // `dsh-prime-memory` registers the 22 `memory_*` tools and
      // `conversation_search` (`dist/tools/index.js`); DSH's
      // `dsh-tool-working-directory` registers `working_directory`. Every name
      // here also appears in a real `request/header` tool list on this machine —
      // the scan and the gap list live in `docs/research/table-labels.md`.
      memory_search: "Search memory",
      memory_search_graph: "Search memory graph",
      memory_expand_graph_node: "Expand graph node",
      memory_add: "Add memory",
      memory_import: "Import memory",
      memory_delete: "Delete memory",
      memory_conflicts: "List memory conflicts",
      memory_conflicts_rejected: "List rejected conflict decisions",
      memory_resolve_conflict: "Resolve memory conflict",
      memory_receipts: "Read memory receipts",
      memory_read_scene: "Read memory scene",
      memory_room_admin: "Manage memory rooms",
      memory_room_review: "Review orphan memories",
      memory_ruminate: "Run memory distillation",
      memory_ruminate_cancel: "Cancel memory distillation",
      memory_ruminate_status: "Check distillation status",
      memory_slot_list: "List memory slots",
      memory_slot_write: "Write memory slot",
      memory_slot_close: "Close memory slot",
      conversation_search: "Search conversations",
      working_directory: "Show or change working directory",
      // The 17 rows added 2026-11-07: tools that were still printing their wire
      // name next to the wrench. `dsh-prime-memory` registers the three
      // `memory_*` write tools; `dsh-plugin-manager` registers `plugin_manager`;
      // `dsh-tool-schedule` adds the `edit`/`view` pair beside the four older
      // ones; the `remote_*` family is the Remote-host session tool set that
      // reaches the model through the profile's tool list (its real
      // `request/header` definitions are recorded in
      // `docs/research/table-labels.md`). Every English label names the action,
      // not the wire spelling.
      memory_update: "Update memory",
      memory_migrate_relation: "Migrate memory relation",
      memory_reproject: "Rebuild memory projection",
      plugin_manager: "Manage plugins",
      schedule_edit: "Edit scheduled task",
      schedule_view: "View scheduled task",
      remote_list_hosts: "List remote hosts",
      remote_list_workspaces: "List remote workspaces",
      remote_list_sessions: "List remote sessions",
      remote_read_session: "Read remote session",
      remote_create_session: "Create remote session",
      remote_send_message: "Send remote message",
      remote_interrupt_session: "Interrupt remote session",
      remote_wait_sessions: "Wait for remote sessions",
      remote_download_file: "Download remote file",
      remote_upload_file: "Upload remote file",
      remote_get_operation: "Read remote operation",
      // Antigravity built-in tools (ACP timeline + subagent/swarm transcripts).
      // Mirrors the DSH titles above so Antigravity sessions read consistently
      // instead of falling back to snake_case wire names.
      run_command: "Run command",
      command_status: "Check command status",
      send_command_input: "Send command input",
      read_file: "Read",
      write_file: "Write",
      edit_file: "Edit",
      view_file: "View file",
      view_file_outline: "View file outline",
      view_code_item: "View code item",
      replace_file_content: "Replace content",
      multi_replace_file_content: "Multi-replace content",
      write_to_file: "Write file",
      grep_search: "Grep",
      find_by_name: "Find files",
      list_dir: "List directory",
      search_web: "Search",
      read_url_content: "Fetch",
      manage_task: "Manage task",
      schedule: "Schedule",
      update_steps: "Update tasks",
      ask_question: "Ask question",
      define_subagent: "Define subagent",
      invoke_subagent: "Invoke subagent",
      manage_subagents: "Manage subagents",
      run_workflow: "Run workflow",
      swarm: "Manage swarm",
      post_message: "Post board message",
      read_board: "Read board",
      swarm_wait: "Wait for swarm",
      list_resources: "List MCP resources",
      read_resource: "Read MCP resource",
      call_mcp_tool: "Call MCP tool",
      // agy-fast MCP batch accelerator tools.
      batch_search: "Batch search",
      apply_edits: "Apply edits",
      read_slices: "Read slices",
      quick_outline: "Quick outline",
      run_checks: "Run checks",
      // Paseo 0.20 agent-to-agent notification tool rows (`envelope.js`).
      agent_finished: "Agent finished",
      agent_errored: "Agent errored",
      agent_needs_permission: "Agent needs permission",
      agent_closed: "Agent closed",
      // Codex & Claude Code built-in tools (mapped directly or via camelCase -> snake_case).
      shell: "Run command",
      exec: "Run command",
      exec_command: "Run command",
      command: "Run command",
      write_stdin: "Send terminal input",
      terminal: "Terminal",
      apply_diff: "Apply diff",
      create_file: "Create file",
      search: "Search",
      plan: "Plan",
      plan_approval: "Plan approval",
      request_user_input: "Ask question",
      update_plan: "Update plan",
      view_image: "Read image",
      image_generation: "Generate image",
      compact: "Compact conversation",
      goal: "Goal",
      codex_retry: "Retry",
      codex_bash: "Run command",
      codex_file_change: "Edit",
      codex_plan_approval: "Plan approval",
      "sub-agent": "Subagent",
      spawn_agent: "Create subagent",
      close_agent: "Close subagent",
      send_input: "Send to subagent",
      multi_edit: "Multi-edit",
      notebook_edit: "Edit notebook",
      enter_plan_mode: "Enter plan mode",
      agent: "Subagent",
      task: "Subagent",
      task_output: "Read task output",
      task_stop: "Stop task",
      task_create: "Create task",
      task_update: "Update task",
      task_list: "List tasks",
      task_get: "Read task",
      tool_search: "Search tools",
      web_fetch_tool: "Fetch",
      webfetch: "Fetch",
      cron_create: "Create schedule",
      cron_delete: "Delete schedule",
      cron_list: "List schedules",
      // Additional DSH, Codex 0.180+, Claude Code 2.1.35x+, and Antigravity tools
      // discovered via package/binary inventory (including rarely called tools).
      memory_skill_archive: "Archive memory skill",
      memory_skill_list: "List memory skills",
      memory_skill_pin: "Pin memory skill",
      memory_skill_read: "Read memory skill",
      memory_edit: "Edit memory",
      manage_skill: "Manage skill",
      rewind: "Rewind",
      undo: "Undo",
      set_goal_tasks: "Set goal tasks",
      update_goal_task: "Update goal task",
      shell_command: "Run command",
      wait: "Wait for subagent",
      resume_agent: "Resume subagent",
      list_agent_models: "List subagent models",
      followup_task: "Follow up task",
      request_user_input_async: "Ask question",
      sleep: "Wait",
      clock: "Check clock",
      curr_time: "Check current time",
      message_user: "Message user",
      js_repl: "Run JS REPL",
      tool_suggest: "Suggest tools",
      "web.run": "Web search",
      open_page: "Open page",
      open_url: "Open URL",
      find_in_page: "Find in page",
      grep_files: "Grep",
      task_notification: "Task notification",
      todo_read: "Read to-do list",
      notebook_read: "Read notebook",
      ls: "List directory",
      list_mcp_resources_tool: "List MCP resources",
      read_mcp_resource_tool: "Read MCP resource",
      monitor: "Monitor",
      push_notification: "Push notification",
      report_findings: "Report findings",
      schedule_wakeup: "Schedule wakeup",
      design_sync: "Design sync",
      brief: "Send brief",
      config: "Configure",
      power_shell: "PowerShell",
      powershell: "PowerShell",
      remote_trigger: "Remote trigger",
      team_create: "Create team",
      team_delete: "Delete team",
      browser_subagent: "Browser subagent",
      generate_image: "Generate image",
      read_terminal: "Read terminal",
      ast_edit: "AST edit",
      security_scan: "Security scan",
      notify_user: "Notify user",
      refresh_mcp_tools: "Refresh MCP tools",
      read_mcp_resource_dir: "List MCP resource directory",
      propose_skills: "Propose skills",
      propose_goal: "Propose goal",
      artifact: "Manage artifact",
      show_onboarding_role_picker: "Choose onboarding role",
      offer_chrome_setup: "Offer Chrome setup",
      read_notifications: "Read notifications",
      ask: "Ask user",
      notify: "Notify user",
      // The placeholder a tool row carries when the wire never named its tool.
      // The server no longer invents such a row (`server/timeline.ts` skips a
      // name-less call and drops a result with no call), so this only catches a
      // row from an older build or another producer — where a readable label
      // beats printing the literal `tool` next to a wrench.
      tool: "Tool call",
    },
    paseoMcpLabels: {
      speak: "Speak",
      create_workspace: "Create workspace",
      list_hosts: "List hosts",
      list_workspaces: "List workspaces",
      inspect_workspace: "Inspect workspace",
      archive_workspace: "Archive workspace",
      rename_workspace: "Rename workspace",
      update_workspace: "Update workspace",
      create_agent: "Create agent",
      send_agent_prompt: "Send message",
      subscribe_agent: "Subscribe to agent",
      unsubscribe_agent: "Unsubscribe from agent",
      list_agent_subscriptions: "List agent subscriptions",
      get_agent_status: "Check agent",
      list_agents: "List agents",
      cancel_agent: "Cancel agent",
      archive_agent: "Archive agent",
      kill_agent: "Kill agent",
      update_agent: "Update agent",
      set_agent_mode: "Set agent mode",
      get_agent_activity: "Read agent activity",
      list_workspace_scripts: "List scripts",
      start_workspace_script: "Start script",
      stop_workspace_script: "Stop script",
      list_terminals: "List terminals",
      create_terminal: "Create terminal",
      kill_terminal: "Kill terminal",
      capture_terminal: "Read terminal",
      send_terminal_keys: "Send keys",
      subscribe_change_request: "Watch change request",
      unsubscribe_change_request: "Stop watching change request",
      change_request_update: "Change request update",
      create_schedule: "Create schedule",
      create_heartbeat: "Create heartbeat",
      delete_heartbeat: "Delete heartbeat",
      list_schedules: "List schedules",
      inspect_schedule: "Inspect schedule",
      pause_schedule: "Pause schedule",
      resume_schedule: "Resume schedule",
      delete_schedule: "Delete schedule",
      update_schedule: "Update schedule",
      schedule_logs: "Read schedule logs",
      run_schedule_once: "Run schedule",
      list_providers: "List providers",
      list_models: "List models",
      list_profiles: "List profiles",
      inspect_provider: "Inspect provider",
      list_pending_permissions: "List permissions",
      respond_to_permission: "Respond to permission",
      browser_list_hosts: "List browser hosts",
      browser_list_tabs: "List browser tabs",
      browser_new_tab: "Open browser tab",
      browser_close_tab: "Close browser tab",
      browser_snapshot: "Snapshot page",
      browser_screenshot: "Take screenshot",
      browser_navigate: "Navigate",
      browser_back: "Go back",
      browser_forward: "Go forward",
      browser_reload: "Reload page",
      browser_click: "Click element",
      browser_fill: "Fill field",
      browser_hover: "Hover element",
      browser_type: "Type text",
      browser_keypress: "Press key",
      browser_select: "Select option",
      browser_drag: "Drag element",
      browser_scroll: "Scroll page",
      browser_resize: "Resize browser",
      browser_upload: "Upload files",
      browser_wait: "Wait for page",
      browser_logs: "Read browser logs",
      browser_evaluate: "Run JavaScript",
    },
    agentMessageEvents: {
      message: "Message received",
      finished: "Agent finished",
      errored: "Agent errored",
      "permission-required": "Agent needs permission",
      closed: "Agent closed",
    },
    agentMessageFallback: "Agent message",
    bodyLabels: {
      output: "Output",
      content: "Content",
      writeContent: "Written content",
      diff: "Changes",
      result: "Result",
      response: "Response",
      log: "Log",
      plan: "Plan",
      message: "Message",
    },
    thinking: "Thinking",
    expandThinking: "Expand thinking",
    collapseThinking: "Collapse thinking",
    rowStatus: { running: "Running", completed: "Completed", failed: "Failed" },
    planTitle: "Plan",
    truncated: "\n… (truncated)",
    errorNotice: {
      systemError: "System error",
      original: "Original",
      hideOriginal: "Hide original",
      translating: "Translating error…",
    },
    goalCard: {
      status: "Status",
      rounds: "Rounds",
      reason: "Blocker",
      empty: "No goal",
      phases: {
        active: "Active",
        disarmed: "Awaiting continuation",
        paused: "Paused",
        blocked: "Blocked",
        complete: "Completed",
      },
      refusals: {
        GOAL_TOOL_AUTHORITY_REQUIRED: {
          short: "Rejected: automatic rounds cannot create or change a goal",
          hint: "The model may only create or change a goal in a turn the user typed; automatic rounds cannot. The goal itself is unchanged.",
        },
        GOAL_TOOL_INVALID_UPDATE: {
          short: "Rejected: invalid argument combination",
          hint: "The model passed arguments this action does not take. DSH rejected the call; the goal is unchanged.",
        },
        GOAL_TOOL_RESUME_PAUSED: {
          short: "Rejected: only the user can resume a paused goal",
          hint: "A paused goal can only be resumed by the user. The goal is unchanged.",
        },
        GOAL_TOOL_BLOCK_THRESHOLD: {
          short: "Rejected: too early to mark the goal blocked",
          hint: "DSH requires several consecutive rounds before a goal may be marked blocked. The goal is unchanged.",
        },
      },
    },
    jobs: {
      // The pill says only "Background" in every state (user 2026-11-05); the
      // ring on the icon says it is working, the popover says how many.
      pillLabel: "Background",
      title: "Background tasks",
      statuses: {
        running: "Running",
        stopping: "Stopping",
        completed: "Done",
        killed: "Canceled",
        failed: "Failed",
      },
      allSettled: "All background tasks have finished.",
      settledLabel: "Finished",
      unavailable: "Could not read this session's background tasks.",
      stop: 'Stop "{title}"',
      stopAlreadyFinished: "The task has already finished",
      stopAlreadyStopping: "It is already stopping",
      stopGone: "The task is no longer in the running list",
      stopSentStillRunning: "Stop requested, but the task is still running",
    },
    goal: {
      title: "Goal",
      running: "Goal running",
      notRunning: "Goal not running",
      paused: "Goal paused",
      blocked: "Goal blocked",
      complete: "Goal complete",
      completeHint: "The summary is in the session's last assistant message.",
      rowLabel: (state, rest) => `${state}, ${rest}`,
      statuses: {
        active: "Active",
        paused: "Paused",
        blocked: "Blocked",
        complete: "Complete",
        /** The facts word for `active + disarmed`, which is not a phase. */
        disarmed: "Not continuing",
      },
      rounds: (started, max) => `Round ${String(started)} · budget ${String(max)}`,
      currentTaskPrefix: "Now: ",
      disarmedHint: "Auto-continue stops when the session is reopened. Press Resume to continue.",
      clearHint: "Clearing stops the goal for good; this cannot be undone.",
      completeClearHint: "After clearing, /goal will no longer show this goal; this cannot be undone.",
      actions: {
        pauseTarget: "Pause goal",
        resumeTarget: "Resume goal",
        edit: "Edit goal",
        clearTarget: "Clear goal",
        cancel: "Cancel",
      },
      composerUnavailable: "Could not reach the composer input for this session.",
      runningA11y: "Goal running",
      busy: "Working…",
      controlFailed: "The goal command failed.",
      translateControlError: () => undefined,
      unavailable: "Could not read this session's goal.",
      noGoal: "No goal is set.",
    },
    team: {
      title: "Team",
      memberCount: (n) => `${String(n)} member${n === 1 ? "" : "s"}`,
      head: {
        title: "DeepSeek",
        words: { failed: "failed to start", running: "running", stopped: "stopped", done: "tasks done" },
        short: { failed: "failed", running: "run", stopped: "stop", done: "done" },
      },
      ownerStopped: "Stopped",
      stoppedOwners: (n) => `${String(n)} owner${n === 1 ? "" : "s"} stopped`,
      marks: { doing: "In progress", ready: "Ready", blocked: "Waiting", done: "Done" },
      unowned: "Unassigned",
      blockedBy: (ids) => `after ${ids}`,
      listSeparator: ", ",
      noTasks: "No shared tasks yet",
      failure: (message) => `Invalid team record: ${message}`,
      translateWarning: () => undefined,
      translateToolError: () => undefined,
      noTeam: "No team in this session.",
      unavailable: "Could not read this session's team.",
      back: "Back",
      fields: {
        id: "ID",
        status: "Status",
        owner: "Owner",
        blockedBy: "Blocked by",
        writeScopes: "Write scopes",
        warnings: "Warnings",
        revision: "Revision",
        description: "Details",
      },
      card: {
        count: (n) => `${String(n)} task${n === 1 ? "" : "s"}`,
        filter: "Filter",
        unownedFilter: "unassigned",
        readyFilter: "ready",
        notReadyFilter: "waiting",
        more: "More tasks; the model can page through them",
        expand: "More",
        collapse: "Less",
        action: "Action",
        actions: {
          claim: "Claim", release: "Release", edit: "Edit", set_dependencies: "Set blockers",
          complete: "Complete", reopen: "Reopen", reassign: "Reassign", delete: "Delete",
        },
      },
    },
    toolCards: {
      labels: {
        message: "Message",
        prompt: "Prompt",
        code: "Code",
        description: "Description",
        id: "ID",
        host: "Host",
        workspace: "Workspace",
        session: "Session",
        operation: "Operation",
        path: "Path",
        name: "Name",
        target: "Target",
        relation: "Relation",
        action: "Action",
        status: "Status",
        record: "Record",
        records: "Records",
        content: "Content",
        nextRun: "Next run",
        rule: "Schedule",
        targets: "Targets",
        timeout: "Timeout",
        wait: "Wait",
        timeoutMs: "Timeout (ms)",
      },
      sent: "Sent",
      sentWithStatus: (status) => `Sent · ${status}`,
      delivered: "Delivered",
      interrupted: (previousStatus) => `Interrupted (was ${previousStatus})`,
      interruptRequested: "Interrupt requested",
      inheritsContext: "inherits context",
      created: (status, model) => (model === "" ? `Created · ${status}` : `Created · ${status} · ${model}`),
      waitSeconds: (n) => `${String(n)}s`,
      waitMinutes: (n) => `${String(n)}m`,
      timedOut: "Timed out",
      progressed: "Changed",
      noActivePeer: "No member to wait for",
      leadOnly: "Lead only",
      noMembers: "No members",
      jobStatuses: {
        running: "Running",
        stopping: "Stopping",
        completed: "Completed",
        killed: "Cancelled",
        failed: "Failed",
      },
      exitCode: (code) => `exit code ${code}`,
      cancellationRequested: "Cancellation requested",
      memoryUpdated: (id) => `Updated · new version ${id}`,
      memoryMigrated: (closed, opened) => `Migrated · closed ${String(closed)} old · opened ${String(opened)} new`,
      memoryQueued: (queued, skipped) =>
        skipped === 0 ? `Queued ${String(queued)} job(s)` : `Queued ${String(queued)} job(s) · skipped ${String(skipped)}`,
      recordCount: (n) => `${String(n)} record(s)`,
      pluginActions: {
        list_plugins: "List plugins",
        list_bundles: "List bundles",
        set_plugin: "Enable or disable plugin",
        set_bundle: "Enable or disable bundle",
        install_bundle: "Install bundle",
        remove_bundle: "Remove bundle",
        list_version_exemptions: "List version exemptions",
        set_version_exemption: "Set version exemption",
      },
      pluginListed: (total) => `${String(total)} entries`,
      pluginApplications: {
        applied: "Applied",
        cancelled: "Cancelled",
        overridden: "Saved (overridden)",
        "restart-required": "Restart required",
        failed: "Failed",
      },
      scheduleStatuses: {
        active: "Active",
        paused: "Paused",
        ended: "Ended",
      },
      scheduleActions: {
        update: "Update",
        delete: "Delete",
      },
      scheduleUpdated: "Updated",
      scheduleDeleted: "Deleted",
      scheduleNotFound: "Task not found",
      scheduleConflict: "Task changed; nothing written",
      remoteAllHosts: "All remote hosts",
      remoteCreated: (sessionId) => `Created · ${sessionId}`,
      remoteDownloaded: (bytes) => `Downloaded · ${String(bytes)} bytes`,
      remoteUploaded: (path, bytes) => `Uploaded · ${path} · ${String(bytes)} bytes`,
      remoteSent: "Sent (queued)",
      remoteTargets: (n) => `${String(n)} session(s)`,
      // `skill`: the row's result is `renderSkillContent()`'s text only (see
      // `./tool-call-data`), so the card names the skill's resource location, the
      // provider (only the managed-by form carries one), and the instruction body.
      skillCard: { name: "Name", location: "Location", provider: "Provider", instructions: "Instructions" },
      questionCard: {
        question: "Question",
        questionIndex: (index) => `Question ${String(index)}`,
        mode: "Type",
        singleSelect: "Single choice",
        multiSelect: "Multiple choice",
        freeText: "Free text",
        optionCount: "Options",
        options: "Choices",
        optionsIndex: (index) => `Choices ${String(index)}`,
        recommended: "Recommended",
        answer: "Answer",
        answerIndex: (index) => `Answer ${String(index)}`,
        skipped: "Skipped",
        multiSummary: (count, first) => `${String(count)} questions · ${first}`,
      },
    },
    // DSH's common tool failures (codes from `dsh-tools`: the approval trio,
    // the abort pair, `TOOL_CONTEXT_UNAVAILABLE`, `UNKNOWN_TOOL`). A user's
    // refusal is a decision, not a fault: the sentences stay neutral and DSH's
    // own text still prints after them. Codes this table does not know render
    // verbatim (no invented copy).
    toolFailures: {
      APPROVAL_REJECTED: {
        short: "Rejected: the user did not approve this call",
        hint: "The user declined this tool call in the approval prompt, so DSH did not run it. This is a decision, not a failure.",
      },
      APPROVAL_CANCELLED: {
        short: "Cancelled: the approval request was withdrawn",
        hint: "The call was cancelled while it waited for approval — neither approved nor rejected — so DSH did not run it.",
      },
      APPROVAL_UNAVAILABLE: {
        short: "No approval path: nothing can answer this request",
        hint: "This call needs approval, but no approval service, Agent, or channel is available, so DSH did not run it.",
      },
      ABORTED: {
        short: "Aborted: the turn stopped before the tool finished",
        hint: "The tool had started when the turn was stopped or cancelled, so its result is incomplete.",
      },
      ABORTED_BEFORE_DISPATCH: {
        short: "Aborted: the turn stopped before the tool started",
        hint: "The turn was stopped or cancelled before the tool body ran at all.",
      },
      TOOL_CONTEXT_UNAVAILABLE: {
        short: "The call is missing its runtime context",
        hint: "This tool needs a calling Agent, an injected service, or an open turn, and one is missing. Changing the arguments cannot fix it.",
      },
      UNKNOWN_TOOL: {
        short: "No such tool is registered",
        hint: "The model asked for a tool name that is not available, so DSH did not run it.",
      },
      TOOL_REGISTRY_UNAVAILABLE: {
        short: "Tool registry is unavailable",
        hint: "This DSH runtime has no active tool registry root, so the tool call could not be resolved.",
      },
      HOST_UNSUPPORTED: {
        short: "Tool is unsupported on this execution host",
        hint: "This tool cannot run on the session's current execution host.",
      },
      HOST_UNAVAILABLE: {
        short: "Execution host is unavailable",
        hint: "The execution host required by this tool is currently unreachable or not mounted.",
      },
      PATCH_SYNTAX: {
        short: "Invalid patch syntax",
        hint: "The apply_patch input did not match the expected patch format, so no files were changed.",
      },
      PATCH_SYMLINK_SOURCE: {
        short: "Refused to delete or move a symbolic link",
        hint: "apply_patch refuses to delete or move symlinks directly; target the underlying file instead.",
      },
      INVALID_ARGS: {
        short: "Invalid tool arguments",
        hint: "The tool rejected one or more arguments that did not satisfy its parameter schema.",
      },
      INVALID_TOOL_ARGUMENTS: {
        short: "Invalid tool arguments",
        hint: "The model produced tool arguments that were not a valid JSON object.",
      },
      MODEL_DOES_NOT_SUPPORT_IMAGES: {
        short: "Current model does not support images",
        hint: "This call requires image input support, which the selected model route does not provide.",
      },
    },
    // The DSH Plugins page. Every failure code the server can send has words
    // here (the interface makes a missing one a compile error); the detail half
    // of a failure is raw dsh/pnpm output and is shown verbatim underneath.
    plugins: {
      pageTitle: "DSH Plugins",
      header: {
        refresh: "Refresh",
        refreshing: "Refreshing…",
        checkUpdates: "Check for updates",
        checkingUpdates: "Checking…",
        notice: "Changes apply to new sessions; running sessions keep their current state.",
        retry: "Retry",
        profile: (profile, host) => `${profile} · ${host}`,
      },
      groups: { enabled: "Enabled", disabled: "Disabled", dependencies: "Plain dependencies" },
      badges: {
        official: "Built in",
        protected: "Protected",
        client: "Web UI",
        platformUnsupported: "Not supported here",
        missing: "Missing",
        updateAvailable: (version) => `Update to ${version}`,
      },
      bundle: {
        dependencyNote: "This is a plain dependency, not a DSH bundle; it does not become a profile layer.",
        clientNote: "Its UI only appears in DSH Web/Desktop.",
        platforms: (platforms) => `Supported platforms: ${platforms}`,
        platformsUnknown: "This bundle does not list support for the current platform.",
        remove: "Remove",
        confirmRemove: "Confirm removal",
        cancel: "Cancel",
        update: (version) => `Update to ${version}`,
        confirmUpdate: (version) => `Confirm update to ${version}`,
        componentCount: (count) => `${count} component${count === 1 ? "" : "s"}`,
      },
      install: {
        title: "Install a DSH plugin",
        hint: "Only npm registry package names are accepted. The package is checked for dsh.bundle before installation.",
        placeholder: "Package name or name@version",
        check: "Check",
        checking: "Checking…",
        confirm: "Install",
        unknown: "Unknown package",
        trust: "This is third-party code. It runs inside every new DSH session. Install only packages you trust.",
        notBundle: "This package does not declare dsh.bundle, so it would not take effect in this profile.",
        requirements: "Declared DSH requirements:",
        requirementsNote: "DSH checks these requirements on install; incompatible versions are rejected unless you explicitly allow that exact version.",
      },
      job: {
        installAction: "Installation",
        removeAction: "Removal",
        updateAction: "Update",
        updateAllAction: "Update all",
        checkAction: "Update check",
        running: (action) => `${action} in progress…`,
        failed: (action) => `${action} failed`,
        succeeded: (action) => `${action} finished`,
        failedBadge: "Failed",
        doneBadge: "Done",
        updatesFound: (count) => `${count} update${count === 1 ? "" : "s"} available.`,
        updateAll: "Update all",
        confirmUpdateAll: (count) => `Confirm ${count} update${count === 1 ? "" : "s"}`,
        updateResultsSummary: (succeeded, failed) => `${succeeded} updated, ${failed} failed`,
      },
      status: { loadingProfile: "Reading the profile…" },
      errors: {
        "profile-unreadable": "Could not read the profile's package.json.",
        "profile-invalid": "The profile's package.json is not valid JSON.",
        "invalid-platform": "This bundle does not support the current platform.",
        "lock-timeout": "Timed out waiting for the profile write lock.",
        "invalid-name": "The bundle name is empty.",
        "protected": "This bundle is protected.",
        "not-installed": "This package is not installed.",
        "not-a-bundle": "This package does not declare dsh.bundle.",
        "invalid-spec": "Only npm registry package names are supported.",
        "registry-unreadable": "Could not read the registry response.",
        "registry-invalid": "The registry returned no usable package information.",
        "already-installed": "This package is already installed. Enable it in the list instead.",
        "not-removable": "Only packages in the profile dependencies can be removed.",
        "not-in-dependencies": "This package is not a profile dependency.",
        "invalid-version": "This is not a valid registry version.",
        "check-failed": "Some bundles could not be checked.",
        "disposed": "The plugin was unloaded.",
        "busy": "Another management task is running.",
        "job-missing": "The task is no longer available.",
        "spawn-failed": "Could not start dsh.",
        "command-failed": "The dsh command failed.",
        "incompatible-version": "This plugin version does not meet the current DSH compatibility requirements. Update the plugin or install a version compatible with this DSH release. If you still need to proceed, grant an exact-version exemption with `dsh plugin allow-version` or the DSH plugin manager and try again. Allowing an incompatible plugin may cause crashes or data loss.",
        "operation-in-progress": "Another installation is still running in this profile. Wait for it to finish, or stop the recorded process before trying again.",
        "request-failed": "The request failed.",
        "render": "This screen failed to render. Reopen it; if it happens again, check the daemon log.",
      },
    },
    settings: {
      title: "Display settings",
      command: "DSH display settings",
      intro: "Row spacing and the language this plugin draws in. Language changes apply immediately; row spacing applies when you save.",
      save: "Save",
      saving: "Saving…",
      reset: "Restore defaults",
      saved: "Saved",
      saveFailed: "Could not save",
      resetDone: "Defaults restored",
      resetFailed: "Could not restore defaults",
      loading: "Loading settings…",
      invalidNumber: (label) => `“${label}” is not a valid number`,
      outOfRange: (label, min, max) => `“${label}” must be between ${min} and ${max}`,
      language: {
        label: "Language",
        hint: "Automatic follows the host or server locale (defaulting to Simplified Chinese). A choice here overrides it for this plugin's own UI.",
        auto: "Automatic",
        en: "English",
        zhCN: "简体中文",
      },
      presets: {
        label: "Quick presets",
        hint: "Apply a balanced spacing preset immediately, or fine-tune individual pixel values below.",
        custom: "Custom spacing active",
        compact: "Compact",
        default: "Default",
        relaxed: "Relaxed",
      },
      advanced: {
        title: "Advanced spacing tweaks",
        hint: "Fine-tune individual row spacing, minimum heights, and drawer caps.",
        expand: "Show",
        collapse: "Hide",
      },
      fields: {
        rowMarginY: {
          label: "Extra spacing between rows",
          hint: "Added on top of the host's row spacing for tool rows and the streaming thinking row. Default 4; negative values tighten the gap. Range -16 to 24.",
        },
        toolRowPaddingY: {
          label: "Tool row vertical padding (inside the row)",
          hint: "Changes only the padding inside a row, not the gap between rows. Default 0. Range 0 to 12.",
        },
        toolRowMinHeight: {
          label: "Tool row minimum height",
          hint: "Minimum height of a collapsed tool row, in pixels. Default 24. Range 12 to 64.",
        },
        toolRowGap: {
          label: "Horizontal gap between icon and text",
          hint: "Between the icon, the verb and the target. Default 6. Range 0 to 24.",
        },
        expandedMaxHeight: {
          label: "Expanded content max height (px)",
          hint: "Scroll window cap for expanded code, command output, diffs, and reasoning (120–640, default 260).",
        },
        commandMaxHeightRatio: {
          label: "Command block maximum height (share of the window)",
          hint: "0.25 means at most a quarter of the window height; beyond that the command block scrolls internally and the output area stays visible. Range 0.1 to 0.6.",
        },
        commandMinHeight: {
          label: "Command block minimum height cap",
          hint: "The height the command block keeps even in a very small window, in pixels. Default 150. Range 60 to 360.",
        },
      },
      renderFailed: "This screen could not be rendered.",
    },
    console: {
      title: "Console",
      subtitle: "Usage, Antigravity, plugins, diagnostics, and display preferences",
      renderFailed: "The Console could not be rendered. Reopen it; if the issue persists, check the daemon log.",
      antigravityUnavailable: "Antigravity CLI (agy) and account data were not detected on this host.",
      tabs: {
        usage: "Usage",
        antigravity: "Accounts",
        plugins: "Plugins",
        genui: "GenUI",
        settings: "Settings",
      },
      setup: {
        title: "No CLI detected yet",
        description: "Install DeepSeek Harness (dsh) or Antigravity CLI (agy) on this host to enable usage analytics and provider controls.",
        dshTitle: "DeepSeek Harness (dsh)",
        dshHint: "Run `npm i -g @deepseek-ai/dsh`, then configure your model route in `~/.dsh/profiles/paseo/cordis.patch.yml`.",
        agyTitle: "Antigravity CLI (agy)",
        agyHint: "Install the `agy` CLI and sign in with a Google account to enable multi-account quotas, automatic fallback, and unified usage.",
      },
      usagePlaceholder: {
        title: "Usage & Cost Overview",
        description: "Local DSH session analytics, dual-currency cost estimates, and per-model breakdowns will appear here once the usage engine is connected.",
        badge: "Ready for Usage Engine",
        highlights: {
          heatmap: "53-week activity heatmap & daily streaks",
          metrics: "24h / 7d / 30d KPI tiles, token throughput, cache hit rate & TTFT",
          pricing: "Dual-currency USD / CNY estimates with customizable model pricing",
        },
      },
      settingsSections: {
        environment: {
          title: "Environment & Route Overview",
          description: "Inspect DSH runtime paths, profile readiness, default route, and run full diagnostics on demand.",
          readyBadge: "Ready",
          placeholderTitle: "Diagnostics service not connected yet",
          placeholderHint: "Environment overview and on-demand Doctor checks will appear here once the diagnostics RPC is wired.",
          hostLabel: "Host",
          cliLabel: "DSH CLI",
          cliMissing: "Not found",
          dshNotDetectedTitle: "DSH CLI not detected",
          dshNotDetectedHint: "DeepSeek Harness (dsh) is not installed on this host. Install `@deepseek-ai/dsh` to enable DSH provider diagnostics and plugin management.",
          dshNotDetectedExpand: "Show diagnostics",
          dshNotDetectedCollapse: "Hide diagnostics",
          profileLabel: "Profile",
          bridgeLabel: "Bridge",
          routeLabel: "Default route",
          credentialsLabel: "Credentials",
          providersModels: (providers, models) => `${providers} provider${providers === 1 ? "" : "s"} · ${models} model${models === 1 ? "" : "s"}`,
          runDoctor: "Run full diagnostics",
          runningDoctor: "Running diagnostics…",
          recheck: "Re-check",
          statusOk: "OK",
          statusWarn: "Warning",
          statusFail: "Failed",
          failCalloutTitle: "Diagnostics reported issues that need attention",
          loading: "Checking environment…",
        },
        general: {
          title: "General & Cost Preferences",
          currencyLabel: "Default display currency",
          currencyHint: "Choose how estimated usage costs are displayed across the console.",
          currencyUsd: "USD ($)",
          currencyCny: "CNY (¥)",
          exchangeRateLabel: "USD → CNY exchange rate",
          exchangeRateHint: "Used to convert between USD and CNY model rates (default 7.2).",
          exchangeRateInvalid: "Enter a positive number between 0.01 and 1000.",
          exchangeRateApply: "Apply",
          pricingLabel: "Model pricing",
          pricingHint: "Review reference model family rates or set per-model overrides.",
          pricingAction: "Manage pricing",
          pricingCustomBadge: "Custom",
          pricingPendingHint: "Available once the usage & pricing service is connected.",
        },
        timeline: {
          title: "Timeline Display Style",
          intro: "Choose a spacing preset or expand advanced tweaks to fine-tune individual timeline metrics.",
        },
      },
    },
  },
  "zh-CN": {
    workspaceBadge: {
      goal: "目标", team: "团队", jobs: "后台", readFailure: "状态读取失败", blocked: "受阻",
      states: { danger: "执行失败", warning: "待处理", success: "已完成未读", info: "运行中" },
      count: (count, state) => `${count} 项${state}`, separator: "；",
      unavailable: "工作区徽标需要 Paseo 应用 0.16.0 或更新版本；当前应用没有工作区徽标 API。",
    },
    toolLabels: {
      bash: "运行命令",
      pwsh: "运行命令",
      read: "读取",
      write: "写入",
      edit: "编辑",
      grep: "搜索文件内容",
      glob: "查找文件",
      web_search: "网页搜索",
      web_fetch: "网页获取",
      todo_write: "更新任务清单",
      ask_user_question: "提问",
      exit_plan_mode: "计划",
      subagent: "创建子智能体",
      subagent_fork: "派生子智能体分支",
      // DSH 的 `tool.title.code`（`run_code` 是 PTC 传输，变体是 `code`）。
      run_code: "代码",
      create_goal: "创建目标",
      get_goal: "查看目标",
      update_goal: "更新目标",
      // 不是 DSH 注册的工具：本插件为自动续跑轮次画的那一行的名字
      // （`server/activity-timeline.ts`）。轮数是该行的 summary 半，由服务端
      // 自己的文案表给出，整行读作「目标续跑 · 第 3 轮」。
      goal_round: "目标续跑",
      // 也不是 DSH 的工具：插件在每次 `goal/change` 后画的状态行。以前借用
      // `get_goal` 的名字，标题成了「查看目标」，与模型真实的调用同名。
      goal_state: "目标状态",
      read_image: "读取图片",
      schedule_create: "创建定时任务",
      schedule_list: "查看定时任务",
      schedule_update: "修改定时任务",
      schedule_delete: "删除定时任务",
      list_agents: "查看子智能体",
      send_message: "发送消息",
      interrupt_agent: "中断智能体",
      list_subagent_models: "查看可用模型",
      job_list: "查看后台任务",
      job_output: "读取任务输出",
      job_kill: "取消后台任务",
      terminal_open: "创建终端",
      terminal_read: "读取终端",
      terminal_list: "查看终端",
      terminal_send: "发送终端输入",
      terminal_signal: "发送终端信号",
      terminal_close: "关闭终端",
      workflow: "运行工作流",
      ralph: "运行循环工作流",
      session_search: "搜索会话",
      session_trace: "追踪会话",
      session_event_read: "读取事件",
      session_event_search: "搜索事件",
      session_event_trace: "追踪事件",
      present: "交付文件",
      paseo_worktree_setup: "准备 worktree",
      paseo_worktree_terminals: "初始化 worktree 终端",
      cordis_define: "注册 Cordis 插件",
      cordis_run: "运行 Cordis 插件",
      cordis_stop: "停止 Cordis 插件",
      cordis_undefine: "移除 Cordis 插件",
      cordis_package_inspect: "查询 Cordis 环境",
      cordis_runtime_inspect: "查询 Cordis 环境",
      cordis_inspect: "查询 Cordis 环境",
      cordis_inspect_list: "检查提供方",
      cordis_inspect_query: "查询运行时",
      cordis_inspect_self: "检查动态插件",
      apply_patch: "应用补丁",
      str_replace_editor: "编辑文件",
      document_render: "渲染文档",
      document_convert: "转换文档",
      document_recalculate: "重算工作簿",
      enter_worktree: "进入工作树",
      exit_worktree: "退出工作树",
      session_send_message: "跨会话发消息",
      cua_run_code: "执行桌面操作代码",
      change_host: "切换执行宿",
      list_host: "列出执行宿",
      load_workspace_dependencies: "加载工作区依赖",
      lsp: "查询代码符号",
      spawn_teammate: "创建队友",
      team_task_create: "创建团队任务",
      team_task_get: "读取团队任务",
      team_task_list: "查看团队任务",
      team_task_update: "更新团队任务",
      wait_agent: "等待子智能体",
      skill: "加载技能",
      list_mcp_resources: "列出 MCP 资源",
      read_mcp_resource: "读取 MCP 资源",
      list_mcp_resource_templates: "列出 MCP 资源模板",
      mcp_list_tools: "列出 MCP 工具",
      mcp_tool_schema: "查看 MCP 工具参数",
      mcp_call_tool: "调用 MCP 工具",
      archive_subagents: "归档子智能体",
      // profile 自带插件注册的工具，DSH 没有给它们 `tool.title.*`：缺表项时行头会印
      // wire name 加兜底扳手（用户手机截图就是 `memory_search`）。来源：
      // `dsh-prime-memory` 注册 22 个 `memory_*` 与 `conversation_search`
      //（`dist/tools/index.js`）、DSH 的 `dsh-tool-working-directory` 注册
      // `working_directory`；这些名字也都出现在本机真实的 `request/header` 工具表里
      //（采集与缺口清单见 `docs/research/table-labels.md`）。
      memory_search: "搜索记忆",
      memory_search_graph: "搜索记忆图谱",
      memory_expand_graph_node: "展开图谱节点",
      memory_add: "添加记忆",
      memory_import: "导入记忆",
      memory_delete: "删除记忆",
      memory_conflicts: "列出记忆冲突",
      memory_conflicts_rejected: "列出被丢弃的冲突决策",
      memory_resolve_conflict: "裁决记忆冲突",
      memory_receipts: "查看记忆决策凭证",
      memory_read_scene: "读取记忆场景",
      memory_room_admin: "管理记忆分类",
      memory_room_review: "复查孤立记忆",
      memory_ruminate: "触发记忆反刍",
      memory_ruminate_cancel: "取消记忆反刍",
      memory_ruminate_status: "查看反刍状态",
      memory_slot_list: "列出记忆槽位",
      memory_slot_write: "写入记忆槽位",
      memory_slot_close: "关闭记忆槽位",
      conversation_search: "搜索对话记录",
      working_directory: "查看或切换工作目录",
      // 2026-11-07 补齐的 17 个工具：此前它们在时间流里印 wire name 加扳手。
      // memory 三个写工具来自 `dsh-prime-memory`；`plugin_manager` 来自
      // `dsh-plugin-manager`；schedule 的 edit/view 与四个旧工具同属
      // `dsh-tool-schedule`；remote_* 是 Remote 主机会话工具集（真实
      // `request/header` 定义已记录在 `docs/research/table-labels.md`）。
      memory_update: "修订记忆",
      memory_migrate_relation: "迁移记忆关系",
      memory_reproject: "重建记忆投影",
      plugin_manager: "管理插件",
      schedule_edit: "修改定时任务",
      schedule_view: "查看定时任务详情",
      remote_list_hosts: "列出远程主机",
      remote_list_workspaces: "列出远程工作区",
      remote_list_sessions: "列出远程会话",
      remote_read_session: "读取远程会话",
      remote_create_session: "创建远程会话",
      remote_send_message: "发送远程消息",
      remote_interrupt_session: "中断远程会话",
      remote_wait_sessions: "等待远程会话",
      remote_download_file: "下载远程文件",
      remote_upload_file: "上传远程文件",
      remote_get_operation: "查看远程操作回执",
      // Antigravity 内置工具（ACP 时间线与子智能体/蜂群记录），中文措辞对齐上方 DSH 工具。
      run_command: "运行命令",
      command_status: "查看命令状态",
      send_command_input: "发送命令输入",
      read_file: "读取",
      write_file: "写入",
      edit_file: "编辑",
      view_file: "读取",
      view_file_outline: "查看文件大纲",
      view_code_item: "查看代码项",
      replace_file_content: "编辑",
      multi_replace_file_content: "批量编辑",
      write_to_file: "写入",
      grep_search: "搜索文件内容",
      find_by_name: "查找文件",
      list_dir: "列出目录",
      search_web: "网页搜索",
      read_url_content: "网页获取",
      manage_task: "管理后台任务",
      schedule: "定时任务",
      update_steps: "更新任务清单",
      ask_question: "提问",
      define_subagent: "定义子智能体",
      invoke_subagent: "调用子智能体",
      manage_subagents: "管理子智能体",
      run_workflow: "运行工作流",
      swarm: "管理蜂群",
      post_message: "发布蜂群消息",
      read_board: "读取蜂群公告板",
      swarm_wait: "等待蜂群消息",
      list_resources: "列出 MCP 资源",
      read_resource: "读取 MCP 资源",
      call_mcp_tool: "调用 MCP 工具",
      // agy-fast MCP 批处理加速工具。
      batch_search: "批量搜索",
      apply_edits: "批量编辑",
      read_slices: "分段读取",
      quick_outline: "代码大纲",
      run_checks: "并行检查",
      // Paseo 0.20 跨智能体通知工具行（`envelope.js`）。
      agent_finished: "智能体已完成",
      agent_errored: "智能体出错",
      agent_needs_permission: "智能体需要授权",
      agent_closed: "智能体已关闭",
      // Codex 与 Claude Code 内置工具（直接命中或通过驼峰转下划线命中）。
      shell: "运行命令",
      exec: "运行命令",
      exec_command: "运行命令",
      command: "运行命令",
      write_stdin: "发送终端输入",
      terminal: "终端",
      apply_diff: "应用差异",
      create_file: "新建文件",
      search: "搜索",
      plan: "计划",
      plan_approval: "计划确认",
      request_user_input: "提问",
      update_plan: "更新计划",
      view_image: "读取图片",
      image_generation: "生成图片",
      compact: "压缩上下文",
      goal: "目标",
      codex_retry: "重试",
      codex_bash: "运行命令",
      codex_file_change: "编辑",
      codex_plan_approval: "计划确认",
      "sub-agent": "子智能体",
      spawn_agent: "创建子智能体",
      close_agent: "关闭子智能体",
      send_input: "发送子智能体消息",
      multi_edit: "批量编辑",
      notebook_edit: "编辑笔记本",
      enter_plan_mode: "进入计划模式",
      agent: "子智能体",
      task: "子智能体",
      task_output: "读取任务输出",
      task_stop: "停止任务",
      task_create: "创建任务",
      task_update: "更新任务",
      task_list: "查看任务",
      task_get: "查看任务详情",
      tool_search: "搜索工具",
      web_fetch_tool: "网页获取",
      webfetch: "网页获取",
      cron_create: "创建定时任务",
      cron_delete: "删除定时任务",
      cron_list: "查看定时任务",
      // 四端（DSH / Codex 0.180+ / Claude Code 2.1.35x+ / Antigravity）全量盘点补齐的工具名。
      memory_skill_archive: "归档记忆技能",
      memory_skill_list: "列出记忆技能",
      memory_skill_pin: "固定记忆技能",
      memory_skill_read: "读取记忆技能",
      memory_edit: "编辑记忆",
      manage_skill: "管理技能",
      rewind: "撤回",
      undo: "撤销",
      set_goal_tasks: "设置目标任务",
      update_goal_task: "更新目标任务",
      shell_command: "运行命令",
      wait: "等待子智能体",
      resume_agent: "恢复子智能体",
      list_agent_models: "查看子智能体模型",
      followup_task: "跟进任务",
      request_user_input_async: "异步提问",
      sleep: "等待",
      clock: "查看时间",
      curr_time: "查看当前时间",
      message_user: "向用户发消息",
      js_repl: "运行 JS 代码",
      tool_suggest: "推荐工具",
      "web.run": "网页搜索",
      open_page: "打开网页",
      open_url: "打开链接",
      find_in_page: "页内搜索",
      grep_files: "搜索文件内容",
      task_notification: "任务通知",
      todo_read: "查看任务清单",
      notebook_read: "读取笔记本",
      ls: "列出目录",
      list_mcp_resources_tool: "列出 MCP 资源",
      read_mcp_resource_tool: "读取 MCP 资源",
      monitor: "监听后台输出",
      push_notification: "发送通知",
      report_findings: "汇报发现",
      schedule_wakeup: "定时唤醒",
      design_sync: "同步设计",
      brief: "发送简报",
      config: "管理配置",
      power_shell: "运行命令",
      powershell: "运行命令",
      remote_trigger: "触发远程任务",
      team_create: "创建团队",
      team_delete: "删除团队",
      browser_subagent: "浏览器子智能体",
      generate_image: "生成图片",
      read_terminal: "读取终端",
      ast_edit: "语义编辑代码",
      security_scan: "安全扫描",
      notify_user: "通知用户",
      refresh_mcp_tools: "刷新 MCP 工具",
      read_mcp_resource_dir: "读取 MCP 资源目录",
      propose_skills: "推荐技能",
      propose_goal: "提议目标",
      artifact: "管理产物",
      show_onboarding_role_picker: "选择引导角色",
      offer_chrome_setup: "提示配置浏览器扩展",
      read_notifications: "读取通知",
      ask: "向用户提问",
      notify: "通知用户",
      // 工具行在 wire 上没拿到名字时的占位名。服务端已不再造这种行
      //（`server/timeline.ts` 跳过无名调用、丢弃没有调用的结果），这里只为
      // 旧版本/其它生产者发来的行兜底：可读标签胜过把字面量 `tool` 摆在扳手旁。
      tool: "工具调用",
    },
    paseoMcpLabels: {
      speak: "朗读",
      create_workspace: "创建工作区",
      list_hosts: "列出主机",
      list_workspaces: "列出工作区",
      inspect_workspace: "查看工作区",
      archive_workspace: "归档工作区",
      rename_workspace: "重命名工作区",
      update_workspace: "更新工作区",
      create_agent: "创建智能体",
      send_agent_prompt: "发送消息",
      subscribe_agent: "订阅智能体",
      unsubscribe_agent: "取消订阅智能体",
      list_agent_subscriptions: "列出智能体订阅",
      get_agent_status: "查看智能体状态",
      list_agents: "列出智能体",
      cancel_agent: "取消智能体",
      archive_agent: "归档智能体",
      kill_agent: "终止智能体",
      update_agent: "更新智能体",
      set_agent_mode: "切换智能体模式",
      get_agent_activity: "查看智能体活动",
      list_workspace_scripts: "列出脚本",
      start_workspace_script: "启动脚本",
      stop_workspace_script: "停止脚本",
      list_terminals: "列出终端",
      create_terminal: "创建终端",
      kill_terminal: "关闭终端",
      capture_terminal: "读取终端",
      send_terminal_keys: "发送按键",
      subscribe_change_request: "关注变更请求",
      unsubscribe_change_request: "取消关注变更请求",
      change_request_update: "变更请求更新",
      create_schedule: "创建定时任务",
      create_heartbeat: "创建心跳",
      delete_heartbeat: "删除心跳",
      list_schedules: "列出定时任务",
      inspect_schedule: "查看定时任务",
      pause_schedule: "暂停定时任务",
      resume_schedule: "恢复定时任务",
      delete_schedule: "删除定时任务",
      update_schedule: "更新定时任务",
      schedule_logs: "读取定时任务日志",
      run_schedule_once: "立即运行定时任务",
      list_providers: "列出提供方",
      list_models: "列出模型",
      list_profiles: "列出配置档",
      inspect_provider: "查看提供方",
      list_pending_permissions: "列出待审批请求",
      respond_to_permission: "响应审批请求",
      browser_list_hosts: "列出浏览器主机",
      browser_list_tabs: "列出浏览器标签页",
      browser_new_tab: "打开浏览器标签页",
      browser_close_tab: "关闭浏览器标签页",
      browser_snapshot: "页面快照",
      browser_screenshot: "页面截图",
      browser_navigate: "导航",
      browser_back: "后退",
      browser_forward: "前进",
      browser_reload: "刷新页面",
      browser_click: "点击元素",
      browser_fill: "填写输入框",
      browser_hover: "悬停元素",
      browser_type: "输入文本",
      browser_keypress: "按下按键",
      browser_select: "选择选项",
      browser_drag: "拖拽元素",
      browser_scroll: "滚动页面",
      browser_resize: "调整浏览器窗口",
      browser_upload: "上传文件",
      browser_wait: "等待页面",
      browser_logs: "读取浏览器日志",
      browser_evaluate: "执行 JavaScript",
    },
    agentMessageEvents: {
      message: "收到消息",
      finished: "智能体已完成",
      errored: "智能体出错",
      "permission-required": "智能体需要授权",
      closed: "智能体已关闭",
    },
    agentMessageFallback: "智能体消息",
    bodyLabels: {
      output: "输出",
      content: "内容",
      writeContent: "写入内容",
      diff: "改动",
      result: "结果",
      response: "响应",
      log: "日志",
      plan: "计划",
      message: "消息",
    },
    thinking: "思考",
    expandThinking: "展开思考",
    collapseThinking: "收起思考",
    rowStatus: { running: "运行中", completed: "已完成", failed: "失败" },
    planTitle: "计划",
    truncated: "\n…（已截断）",
    errorNotice: {
      systemError: "系统错误",
      original: "原文",
      hideOriginal: "收起原文",
      translating: "正在翻译错误信息…",
    },
    goalCard: {
      status: "状态",
      rounds: "执行轮次",
      reason: "受阻原因",
      empty: "没有目标",
      phases: {
        active: "进行中",
        disarmed: "等待继续",
        paused: "已暂停",
        blocked: "受阻",
        complete: "已完成",
      },
      refusals: {
        GOAL_TOOL_AUTHORITY_REQUIRED: {
          short: "已拒绝：续跑轮不能创建或修改目标",
          hint: "模型只能在用户亲自发消息的回合里创建或修改目标，自动续跑轮不行。目标本身没有变化。",
        },
        GOAL_TOOL_INVALID_UPDATE: {
          short: "已拒绝：参数组合不合法",
          hint: "模型给这个动作传了它不接受的参数，DSH 拒绝了这次调用，目标没有变化。",
        },
        GOAL_TOOL_RESUME_PAUSED: {
          short: "已拒绝：只有用户能继续已暂停的目标",
          hint: "已暂停的目标只能由用户继续。目标没有变化。",
        },
        GOAL_TOOL_BLOCK_THRESHOLD: {
          short: "已拒绝：轮数不够，不能标记受阻",
          hint: "DSH 要求先连续跑够轮数才能把目标标记为受阻。目标没有变化。",
        },
      },
    },
    jobs: {
      // pill 上任何状态都只写「后台」（用户 2026-11-05）：图标上的转环说明在跑，数量在面板里。
      pillLabel: "后台",
      title: "后台任务",
      statuses: {
        running: "运行中",
        stopping: "正在停止",
        completed: "已完成",
        killed: "已取消",
        failed: "失败",
      },
      allSettled: "后台任务都已结束。",
      // 只有一句：收起/展开变的只有箭头，改文案会让「展开」看起来像换了分组。
      // 数量不放这里 —— 它挂在行尾那个弱化槽里（宿主 rowTrailing 的位置）。
      settledLabel: "已完成",
      unavailable: "读不到本会话的后台任务。",
      // 「停止」入口只在运行中且 canStop 的行尾出现；a11y 名要把标题带进去。
      stop: "停止「{title}」",
      // 这四句都是中性提示（不是错误）：已结束 / 正在停 / 行已过期 / 5s 后仍在跑。
      stopAlreadyFinished: "任务已经结束",
      stopAlreadyStopping: "正在停止，请稍候",
      stopGone: "任务已不在运行列表中",
      stopSentStillRunning: "停止请求已发送，但任务仍在运行",
    },
    goal: {
      title: "目标",
      running: "目标进行中",
      notRunning: "目标未在续跑",
      paused: "目标已暂停",
      blocked: "目标受阻",
      complete: "目标已完成",
      completeHint: "完成总结见会话最后一条助手消息",
      rowLabel: (state, rest) => `${state}，${rest}`,
      statuses: {
        active: "进行中",
        paused: "已暂停",
        blocked: "受阻",
        complete: "已完成",
        /** `active + disarmed` 的 facts 词，不是 phase。 */
        disarmed: "未在续跑",
      },
      // 预算不是完成度：不写 N/M 分数形态，避免被读成进度。
      rounds: (started, max) => `第 ${String(started)} 轮 · 预算 ${String(max)}`,
      currentTaskPrefix: "正在：",
      // design-opus-v4 §1 的提示文案 B：说清原因，也说清「继续」按钮是解法。
      disarmedHint: "重开会话后自动续跑会停止，点「继续」恢复",
      clearHint: "清除后目标不再续跑，无法撤销",
      completeClearHint: "清除后 /goal 将查不到这个目标，无法撤销",
      actions: {
        pauseTarget: "暂停目标",
        resumeTarget: "继续目标",
        edit: "编辑目标",
        clearTarget: "清除目标",
        cancel: "取消",
      },
      composerUnavailable: "无法访问当前会话的输入框。",
      runningA11y: "目标运行中",
      busy: "处理中…",
      controlFailed: "目标命令执行失败。",
      translateControlError: (raw) => translateGoalRefusalZh(raw),
      unavailable: "读不到本会话的目标。",
      noGoal: "当前没有目标。",
    },
    team: {
      title: "团队",
      memberCount: (n) => `${String(n)} 名成员`,
      head: {
        title: "DeepSeek",
        words: { failed: "创建失败", running: "运行中", stopped: "已停止", done: "任务完成" },
        short: { failed: "失败", running: "运行", stopped: "停止", done: "完成" },
      },
      ownerStopped: "已停止",
      stoppedOwners: (n) => `${String(n)} 个负责人已停止`,
      marks: { doing: "进行中", ready: "可开始", blocked: "等待依赖", done: "已完成" },
      unowned: "未分配",
      blockedBy: (ids) => `等 ${ids}`,
      listSeparator: "、",
      noTasks: "暂无共享任务",
      failure: (message) => `团队记录无效：${message}`,
      translateWarning: (raw) => translateTeamWarningZh(raw),
      translateToolError: (raw) => translateTeamRefusalZh(raw),
      noTeam: "本会话没有团队。",
      unavailable: "读不到本会话的团队。",
      back: "返回",
      fields: {
        id: "编号",
        status: "状态",
        owner: "负责人",
        blockedBy: "依赖",
        writeScopes: "写入范围",
        warnings: "提醒",
        revision: "修订",
        description: "说明",
      },
      card: {
        count: (n) => `${String(n)} 个任务`,
        filter: "筛选",
        unownedFilter: "未分配",
        readyFilter: "可开始",
        notReadyFilter: "等待依赖",
        more: "还有更多任务，模型可翻页查看",
        expand: "展开",
        collapse: "收起",
        action: "动作",
        actions: {
          claim: "认领", release: "放弃认领", edit: "编辑", set_dependencies: "改依赖",
          complete: "完成", reopen: "重新打开", reassign: "改派", delete: "删除",
        },
      },
    },
    toolCards: {
      labels: {
        message: "消息",
        prompt: "提示词",
        code: "代码",
        description: "说明",
        id: "编号",
        host: "主机",
        workspace: "工作区",
        session: "会话",
        operation: "操作",
        path: "路径",
        name: "名称",
        target: "目标",
        relation: "关系",
        action: "动作",
        status: "状态",
        record: "记录",
        records: "记录",
        content: "内容",
        nextRun: "下次触发",
        rule: "调度规则",
        targets: "目标会话",
        timeout: "超时",
        wait: "等待",
        timeoutMs: "超时（毫秒）",
      },
      sent: "已发送",
      sentWithStatus: (status) => `已发送 · ${status}`,
      delivered: "已投递",
      interrupted: (previousStatus) => `已中断（原 ${previousStatus}）`,
      interruptRequested: "已请求中断",
      inheritsContext: "继承上下文",
      created: (status, model) => (model === "" ? `已创建 · ${status}` : `已创建 · ${status} · ${model}`),
      waitSeconds: (n) => `${String(n)} 秒`,
      waitMinutes: (n) => `${String(n)} 分钟`,
      timedOut: "超时",
      progressed: "有变化",
      noActivePeer: "无可等待的成员",
      leadOnly: "仅主会话",
      noMembers: "无成员",
      jobStatuses: {
        running: "运行中",
        stopping: "停止中",
        completed: "已完成",
        killed: "已取消",
        failed: "失败",
      },
      exitCode: (code) => `退出码 ${code}`,
      cancellationRequested: "已请求取消",
      memoryUpdated: (id) => `已修订 · 新版本 ${id}`,
      memoryMigrated: (closed, opened) => `已迁移 · 闭合 ${String(closed)} 条旧边 · 新增 ${String(opened)} 条新边`,
      memoryQueued: (queued, skipped) =>
        skipped === 0 ? `已入队 ${String(queued)} 个作业` : `已入队 ${String(queued)} 个作业 · 跳过 ${String(skipped)} 条`,
      recordCount: (n) => `${String(n)} 条记录`,
      pluginActions: {
        list_plugins: "列出插件",
        list_bundles: "列出插件包",
        set_plugin: "启用或停用插件",
        set_bundle: "启用或停用插件包",
        install_bundle: "安装插件包",
        remove_bundle: "移除插件包",
        list_version_exemptions: "查看版本豁免",
        set_version_exemption: "设置版本豁免",
      },
      pluginListed: (total) => `共 ${String(total)} 条`,
      pluginApplications: {
        applied: "已应用",
        cancelled: "已取消",
        overridden: "已保存（被上层覆盖）",
        "restart-required": "需重启生效",
        failed: "失败",
      },
      scheduleStatuses: {
        active: "进行中",
        paused: "已暂停",
        ended: "已结束",
      },
      scheduleActions: {
        update: "更新",
        delete: "删除",
      },
      scheduleUpdated: "已更新",
      scheduleDeleted: "已删除",
      scheduleNotFound: "未找到该任务",
      scheduleConflict: "任务已变更，未改动",
      remoteAllHosts: "全部远程主机",
      remoteCreated: (sessionId) => `已创建 · ${sessionId}`,
      remoteDownloaded: (bytes) => `已下载 · ${String(bytes)} 字节`,
      remoteUploaded: (path, bytes) => `已上传 · ${path} · ${String(bytes)} 字节`,
      remoteSent: "已发送（排队）",
      remoteTargets: (n) => `${String(n)} 个会话`,
      // `skill` 行的结果只有 `renderSkillContent()` 的文本（见 `./tool-call-data`）：
      // 卡里给出技能资源的位置、提供方（仅 managed 形态的文本自带），以及指令正文。
      skillCard: { name: "名称", location: "位置", provider: "提供方", instructions: "指令" },
      questionCard: {
        question: "问题",
        questionIndex: (index) => `问题 ${String(index)}`,
        mode: "题型",
        singleSelect: "单选",
        multiSelect: "多选",
        freeText: "文本输入",
        optionCount: "选项数",
        options: "选项",
        optionsIndex: (index) => `选项 ${String(index)}`,
        recommended: "推荐",
        answer: "回答",
        answerIndex: (index) => `回答 ${String(index)}`,
        skipped: "已跳过",
        multiSummary: (count, first) => `${String(count)} 题 · ${first}`,
      },
    },
    // DSH 常见的工具失败（码来自 `dsh-tools`：审批三连、中止两连、
    // `TOOL_CONTEXT_UNAVAILABLE`、`UNKNOWN_TOOL`）。用户拒绝是决定而不是故障，
    // 措辞保持中性；DSH 的原文仍排在后面。本表不认识的码按原文显示（不发明文案）。
    toolFailures: {
      APPROVAL_REJECTED: {
        short: "已拒绝：用户未批准这次调用",
        hint: "用户在审批里拒绝了这次工具调用，DSH 没有执行它。这是用户的决定，不是故障。",
      },
      APPROVAL_CANCELLED: {
        short: "审批已取消：调用没有执行",
        hint: "这次调用在等待审批时被取消（既没有批准也没有拒绝），DSH 没有执行它。",
      },
      APPROVAL_UNAVAILABLE: {
        short: "无法审批：没有能回应审批的通道",
        hint: "这次调用需要审批，但当前没有可用的审批服务、Agent 或通道，DSH 没有执行它。",
      },
      ABORTED: {
        short: "已中止：回合被停止，工具没有跑完",
        hint: "工具已经开始执行，随后回合被停止或取消，结果不完整。",
      },
      ABORTED_BEFORE_DISPATCH: {
        short: "已中止：回合被停止，工具没有开始",
        hint: "工具还没开始执行，回合就被停止或取消了。",
      },
      TOOL_CONTEXT_UNAVAILABLE: {
        short: "调用缺少运行上下文",
        hint: "这个工具需要调用方 Agent、注入的服务或一个打开的回合，当前缺其中一项；改参数补不上。",
      },
      UNKNOWN_TOOL: {
        short: "工具不存在或没有注册",
        hint: "模型请求了一个当前不可用的工具名，DSH 没有执行它。",
      },
      TOOL_REGISTRY_UNAVAILABLE: {
        short: "工具注册表不可用",
        hint: "当前 DSH 运行时没有可用的工具根注册表，无法解析并执行这次调用。",
      },
      HOST_UNSUPPORTED: {
        short: "当前执行宿不支持该工具",
        hint: "这个工具不能在当前会话所绑定的执行宿上运行。",
      },
      HOST_UNAVAILABLE: {
        short: "执行宿不可用",
        hint: "工具所需的执行宿未挂载或当前不可达。",
      },
      PATCH_SYNTAX: {
        short: "补丁格式无效",
        hint: "apply_patch 的输入不符合补丁语法，本次调用未修改任何文件。",
      },
      PATCH_SYMLINK_SOURCE: {
        short: "拒绝删除或移动符号链接",
        hint: "apply_patch 不允许直接删除或移动符号链接，请改为操作真实目标文件。",
      },
      INVALID_ARGS: {
        short: "工具参数校验失败",
        hint: "工具拒绝了不符合参数约束的输入，请检查调用参数。",
      },
      INVALID_TOOL_ARGUMENTS: {
        short: "工具参数无效",
        hint: "模型生成的工具参数不是合法的 JSON 对象。",
      },
      MODEL_DOES_NOT_SUPPORT_IMAGES: {
        short: "当前模型不支持图片输入",
        hint: "该操作需要模型支持图片输入，但当前所选模型路由不支持图片模态。",
      },
    },
    plugins: {
      pageTitle: "DSH 插件",
      header: {
        refresh: "刷新",
        refreshing: "刷新中…",
        checkUpdates: "检查更新",
        checkingUpdates: "检查中…",
        notice: "改动只影响新建会话；正在运行的会话保持原样。",
        retry: "重试",
        profile: (profile, host) => `${profile} · ${host}`,
      },
      groups: { enabled: "已启用", disabled: "未启用", dependencies: "普通依赖" },
      badges: {
        official: "内置",
        protected: "受保护",
        client: "客户端界面",
        platformUnsupported: "当前平台不支持",
        missing: "缺失",
        updateAvailable: (version) => `可更新到 ${version}`,
      },
      bundle: {
        dependencyNote: "普通依赖，不是 DSH bundle，不会成为 profile 层。",
        clientNote: "界面只在 DSH Web/Desktop 显示。",
        platforms: (platforms) => `支持的平台：${platforms}`,
        platformsUnknown: "这个 bundle 没有声明支持当前平台。",
        remove: "卸载",
        confirmRemove: "确认卸载",
        cancel: "取消",
        update: (version) => `更新到 ${version}`,
        confirmUpdate: (version) => `确认更新到 ${version}`,
        componentCount: (count) => `${count} 个组件`,
      },
      install: {
        title: "安装 DSH 插件",
        hint: "只接受 npm registry 包名。安装前会检查它是否声明 dsh.bundle。",
        placeholder: "包名或包名@版本",
        check: "检查",
        checking: "检查中…",
        confirm: "确认安装",
        unknown: "未知包",
        trust: "这是第三方代码，会在每个新会话的 DSH 进程里运行。只安装你信任的包。",
        notBundle: "这个包没有声明 dsh.bundle，装进 profile 不会生效。",
        requirements: "声明的 DSH 版本要求：",
        requirementsNote: "DSH 会在安装时检查这些要求；不满足的版本会被拒绝，除非你明确允许那个精确版本。",
      },
      job: {
        installAction: "安装",
        removeAction: "卸载",
        updateAction: "更新",
        updateAllAction: "全部更新",
        checkAction: "检查更新",
        running: (action) => `正在${action}…`,
        failed: (action) => `${action}失败`,
        succeeded: (action) => `${action}完成`,
        failedBadge: "失败",
        doneBadge: "完成",
        updatesFound: (count) => `发现 ${count} 个可更新项。`,
        updateAll: "全部更新",
        confirmUpdateAll: (count) => `确认更新 ${count} 项`,
        updateResultsSummary: (succeeded, failed) => `成功 ${succeeded} 项，失败 ${failed} 项`,
      },
      status: { loadingProfile: "正在读取 profile…" },
      errors: {
        "profile-unreadable": "读不到 profile 的 package.json。",
        "profile-invalid": "profile 的 package.json 不是有效 JSON。",
        "invalid-platform": "这个 bundle 不支持当前平台。",
        "lock-timeout": "等待 profile 写锁超时。",
        "invalid-name": "bundle 名称不能为空。",
        "protected": "这个 bundle 受保护。",
        "not-installed": "这个包没有安装。",
        "not-a-bundle": "这个包没有声明 dsh.bundle。",
        "invalid-spec": "只支持 npm registry 包名。",
        "registry-unreadable": "无法解析 registry 返回的信息。",
        "registry-invalid": "registry 没有返回有效的包信息。",
        "already-installed": "这个包已经安装，请在列表里启用它。",
        "not-removable": "只有 profile 依赖里的包可以卸载。",
        "not-in-dependencies": "这个包不在 profile 依赖里。",
        "invalid-version": "这不是有效的 registry 版本。",
        "check-failed": "部分 bundle 检查失败。",
        "disposed": "插件已卸载。",
        "busy": "已有管理任务在运行。",
        "job-missing": "任务不存在或已过期。",
        "spawn-failed": "无法启动 dsh。",
        "command-failed": "dsh 命令执行失败。",
        "incompatible-version": "插件版本不满足当前 DSH 的兼容性要求。请更新插件，或安装与当前 DSH 兼容的版本。如确需继续，请用 `dsh plugin allow-version` 或 DSH 插件管理器为这个精确的插件版本和当前 DSH 版本授予豁免，然后重试。允许不兼容的插件可能导致崩溃或数据丢失。",
        "operation-in-progress": "这个 profile 仍有安装操作在运行。请等它结束，或停止记录中的进程后再试。",
        "request-failed": "请求失败。",
        "render": "这个页面渲染失败。重新打开试试；如果反复出现，请检查 daemon 日志。",
      },
    },
    settings: {
      title: "显示设置",
      command: "DSH 显示设置",
      intro: "行间距和插件界面语言。语言选择立即生效，行间距保存后生效。",
      save: "保存",
      saving: "保存中…",
      reset: "恢复默认",
      saved: "已保存",
      saveFailed: "保存失败",
      resetDone: "已恢复默认值",
      resetFailed: "重置失败",
      loading: "正在读取设置…",
      invalidNumber: (label) => `「${label}」不是有效数字`,
      outOfRange: (label, min, max) => `「${label}」须在 ${min} ~ ${max} 之间`,
      language: {
        label: "界面语言",
        hint: "「自动」跟随宿主或服务端透传的语言（默认简体中文）；在这里选择后，本插件自己的界面优先使用所选语言。",
        auto: "自动",
        en: "English",
        zhCN: "简体中文",
      },
      presets: {
        label: "快捷预设",
        hint: "一键套用均衡的间距预设，或展开下方高级微调逐项设定像素值。",
        custom: "当前为自定义间距",
        compact: "紧凑",
        default: "默认",
        relaxed: "宽松",
      },
      advanced: {
        title: "高级间距微调",
        hint: "逐项调整行间距、最小高度与展开/命令块滚动上限。",
        expand: "展开",
        collapse: "收起",
      },
      fields: {
        rowMarginY: {
          label: "行之间的额外间距",
          hint: "同时叠加在工具行和正在输出的思考行之上。默认 4；可填负数收紧间距。范围 -16 ~ 24。",
        },
        toolRowPaddingY: {
          label: "工具行上下内边距（行内留白）",
          hint: "只改行内留白，不改行之间的距离；要缩小行间距请改上面的「行之间的额外间距」。默认 0。范围 0 ~ 12。",
        },
        toolRowMinHeight: {
          label: "工具行最小高度",
          hint: "工具行至少多高（像素）。默认 24。范围 12 ~ 64。",
        },
        toolRowGap: {
          label: "图标与文字的水平间距",
          hint: "图标、标题与摘要之间的间距。默认 6。范围 0 ~ 24。",
        },
        expandedMaxHeight: {
          label: "展开内容最大高度 (px)",
          hint: "展开的代码、命令输出、Diff 与思考正文的滚动窗口上限（120–640，默认 260）。",
        },
        commandMaxHeightRatio: {
          label: "命令块最大高度（窗口占比）",
          hint: "0.25 表示最多占窗口高度的四分之一；超过后命令块内部滚动，输出区始终保留。范围 0.1 ~ 0.6。",
        },
        commandMinHeight: {
          label: "命令块最小高度上限",
          hint: "窗口很小时仍给命令块保留的高度（像素）。默认 150。范围 60 ~ 360。",
        },
      },
      renderFailed: "这个页面渲染失败。",
    },
    console: {
      title: "控制台",
      subtitle: "用量统计、Antigravity、插件管理、环境诊断与显示偏好",
      renderFailed: "控制台渲染失败。重新打开试试；如果反复出现，请检查 daemon 日志。",
      antigravityUnavailable: "当前主机未检测到 Antigravity CLI (agy) 或账号数据。",
      tabs: {
        usage: "用量",
        antigravity: "账号",
        plugins: "插件",
        genui: "GenUI",
        settings: "设置",
      },
      setup: {
        title: "尚未检测到可用 CLI",
        description: "在当前主机安装 DeepSeek Harness (dsh) 或 Antigravity CLI (agy) 后，即可启用对应的用量统计与控制台功能。",
        dshTitle: "DeepSeek Harness (dsh)",
        dshHint: "执行 `npm i -g @deepseek-ai/dsh` 安装，并在 `~/.dsh/profiles/paseo/cordis.patch.yml` 中配置默认模型路由。",
        agyTitle: "Antigravity CLI (agy)",
        agyHint: "安装 `agy` CLI 并登录 Google 账号，即可启用多账号额度监控、出错自动切换与统一用量统计。",
      },
      usagePlaceholder: {
        title: "用量与费用概览",
        description: "接入本地用量引擎后，这里将展示 DSH 会话消耗统计、双币种费用估算与按模型占比明细。",
        badge: "用量引擎槽位就绪",
        highlights: {
          heatmap: "53 周活跃热力图与连续活跃天数",
          metrics: "24h / 7d / 30d 核心指标卡片、输出速度、缓存命中率与首字延迟",
          pricing: "支持 USD / CNY 双币种折算与自定义模型单价管理",
        },
      },
      settingsSections: {
        environment: {
          title: "环境与路由概览",
          description: "查看 DSH 运行环境、Profile 就绪态与默认路由，并按需执行完整诊断。",
          readyBadge: "已就绪",
          placeholderTitle: "诊断服务尚未接入",
          placeholderHint: "接入诊断 RPC 后，这里将展示只读环境概览与按需 Doctor 完整检查。",
          hostLabel: "当前主机",
          cliLabel: "DSH CLI",
          cliMissing: "未找到",
          dshNotDetectedTitle: "未检测到 DSH CLI",
          dshNotDetectedHint: "当前主机未安装 DeepSeek Harness (dsh)。如需使用 DSH Provider 诊断与插件管理，请先安装 `@deepseek-ai/dsh`。",
          dshNotDetectedExpand: "展开诊断",
          dshNotDetectedCollapse: "收起诊断",
          profileLabel: "Profile",
          bridgeLabel: "桥接状态",
          routeLabel: "默认路由",
          credentialsLabel: "凭据状态",
          providersModels: (providers, models) => `${providers} 个 Provider · ${models} 个模型`,
          runDoctor: "运行完整诊断",
          runningDoctor: "正在运行诊断…",
          recheck: "重新检查",
          statusOk: "正常",
          statusWarn: "警告",
          statusFail: "失败",
          failCalloutTitle: "诊断发现需要处理的问题",
          loading: "正在读取环境信息…",
        },
        general: {
          title: "常规与费用偏好",
          currencyLabel: "默认费用币种",
          currencyHint: "选择控制台内估算费用的默认显示币种。",
          currencyUsd: "USD ($)",
          currencyCny: "CNY (¥)",
          exchangeRateLabel: "USD → CNY 汇率",
          exchangeRateHint: "用于 USD 与 CNY 模型单价之间的折算（默认 7.2）。",
          exchangeRateInvalid: "请输入 0.01 ~ 1000 之间的有效正数。",
          exchangeRateApply: "应用",
          pricingLabel: "模型单价管理",
          pricingHint: "查看内置通用模型族参考价或配置单模型覆盖价。",
          pricingAction: "管理单价",
          pricingCustomBadge: "已自定义",
          pricingPendingHint: "随用量与定价服务接入后启用。",
        },
        timeline: {
          title: "时间线显示样式",
          intro: "选择快捷间距预设，或展开高级微调逐项设定时间线行距与展开高度。",
        },
      },
    },
  },
};

/**
 * The locale behind a language tag, or `undefined` when there is none.
 *
 * The rule is the server's: anything starting with `zh` is Simplified Chinese,
 * everything else is English. It is deliberately coarse — this plugin ships two
 * tables, and guessing a third language from a tag it cannot serve would only
 * produce a half-translated row.
 */
export function normalizeLocale(value: unknown): Locale | undefined {
  if (typeof value !== "string") return undefined;
  const tag = value.trim().toLowerCase();
  if (tag === "") return undefined;
  return tag.startsWith("zh") ? "zh-CN" : "en";
}

/**
 * Resolve a display locale from an environment, exactly as the server does:
 * `DSH_PASEO_LANG` wins outright, then the first set of `LC_ALL`,
 * `LC_MESSAGES`, `LANG`.
 *
 * @param env - the environment to read. Defaults to empty: the client has no
 * environment of its own (see the module note), so a caller that *does* have one
 * — the server, or a test — passes it in.
 * @param fallback - the locale when nothing is set. Defaults to the client's
 * own `zh-CN`; the server chain passes `"en"`, which is why the fallback is a
 * parameter rather than a constant.
 */
export function resolveLocale(
  env: Record<string, string | undefined> = {},
  fallback: Locale = DEFAULT_LOCALE,
): Locale {
  return (
    normalizeLocale(env.DSH_PASEO_LANG) ??
    normalizeLocale(env.LC_ALL) ??
    normalizeLocale(env.LC_MESSAGES) ??
    normalizeLocale(env.LANG) ??
    fallback
  );
}

/** The locale a host has relayed on a timeline item, if any. Unset means "nobody told us". */
let relayed: Locale | undefined;

/** The host client's own UI locale (from `client.i18n?.locale`), if provided at startup. */
let hostLocale: Locale | undefined;

/** Explicit user language choice from Display settings, if any. */
let override: Locale | undefined;

/** Subscribers notified whenever `currentLocale()` changes. */
const listeners = new Set<() => void>();

function notifyLocaleListeners(): void {
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

/**
 * Adopt the host app's active locale (e.g. `client.i18n?.locale`) on startup so
 * client surfaces match the host immediately before the first tool-call item
 * relays the server's locale.
 *
 * Precedence: explicit user override (`setLanguageOverride`) > server-relayed
 * locale (`setLocale`) > host client locale (`adoptHostLocale`) > `DEFAULT_LOCALE`.
 */
export function adoptHostLocale(raw: unknown): void {
  const previous = currentLocale();
  hostLocale = normalizeLocale(raw);
  if (currentLocale() !== previous) notifyLocaleListeners();
}

/**
 * Adopt a host-supplied display locale.
 *
 * Passing something empty or unrecognizable clears the relay rather than
 * guessing, so an unreadable hint degrades to the documented default instead of
 * silently switching the UI to English.
 */
export function setLocale(value: unknown): void {
  const previous = currentLocale();
  relayed = normalizeLocale(value);
  if (currentLocale() !== previous) notifyLocaleListeners();
}

/**
 * Apply or clear a user-selected language override.
 *
 * Only exact bundled locales (`"en"` / `"zh-CN"`) activate an override;
 * `"auto"` or anything else clears it so `currentLocale()` falls back to
 * `relayed ?? hostLocale ?? DEFAULT_LOCALE`.
 */
export function setLanguageOverride(value: unknown): void {
  const previous = currentLocale();
  override = value === "en" || value === "zh-CN" ? value : undefined;
  if (currentLocale() !== previous) notifyLocaleListeners();
}

/** The active language override (`"auto"` when following relayed/host/default). */
export function getLanguageOverride(): LanguageOverride {
  return override ?? "auto";
}

/** Subscribe to effective display locale changes; returns an unsubscribe handle. */
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The locale the client renders in right now. */
export function currentLocale(): Locale {
  return override ?? relayed ?? hostLocale ?? DEFAULT_LOCALE;
}

/** The copy for the current locale. Read it per render, never hoist it. */
export function localeText(): UiText {
  return TEXT[currentLocale()];
}

/**
 * The head label of an agent-to-agent message row.
 *
 * `event` is the protocol's `AgentMessage.event`, but it is typed `string` here
 * on purpose: history from an older or newer daemon can carry a value this
 * table does not know, and the row must degrade to a generic heading rather
 * than show nothing (or throw). Read through `localeText()` per call, like the
 * rest of this module.
 */
export function agentMessageLabel(event: unknown): string {
  const text = localeText();
  if (typeof event === "string") {
    const known = (text.agentMessageEvents as Record<string, string>)[event];
    if (known !== undefined) return known;
  }
  return text.agentMessageFallback;
}

/** Every locale's copy. Exported so the harness can compare the tables. */
export function allText(): Record<Locale, UiText> {
  return TEXT;
}

/**
 * The locale a host relayed through a timeline item's `metadata`.
 *
 * `ToolCallBase.metadata` is the one free-form passthrough the protocol already
 * carries from the provider's server half to this client half — the plugin uses
 * it today to carry bash's `description`. Relaying a locale through it needs no
 * protocol change: the server adds `metadata: { locale }` to any one tool item,
 * and the client transformer calls `setLocale(localeFromMetadata(item.metadata))`
 * *before* it maps the item. Until that happens this returns `undefined` and the
 * default stands.
 */
export function localeFromMetadata(metadata: unknown): Locale | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  return normalizeLocale((metadata as { locale?: unknown }).locale);
}
