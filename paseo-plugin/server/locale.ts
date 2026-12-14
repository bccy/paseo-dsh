/**
 * Display localization for the composer, the approval cards and the timeline.
 *
 * Only the copy Paseo *renders* is translated. Every value that crosses a wire
 * keeps the spelling it had before: mode ids, permission preset keys, model and
 * thinking-effort ids, and — most importantly — command names. A slash command
 * keeps the name DSH registered (`/goal`), because Paseo's command contract has
 * no display-name field: the `name` in `session.commands` is both what the menu
 * shows and what Paseo sends back, so translating it would put a name on the
 * wire that DSH's ASCII-only slash parser (`[a-z][a-z0-9_-]*`) cannot parse.
 * Commands are localized in their description and argument hint instead.
 *
 * The locale follows `DSH_PASEO_LANG` when set, otherwise the daemon's own
 * `LC_ALL` / `LC_MESSAGES` / `LANG`, and when none of them is set it falls back
 * to the host's own locale (`Intl` — on Windows the daemon usually inherits no
 * POSIX locale variable at all), then to English. That last fallback is skipped
 * when the caller supplies an explicit environment map: `resolveLocale({})` is a
 * closed world and keeps answering English, so offline checks do not depend on
 * the machine they run on. The `en` tables carry DSH's own wording verbatim, and
 * anything a table does not know about (a command this plugin has never seen, an
 * effort id a provider invents) passes through untouched rather than being
 * guessed at.
 *
 * @module dsh-paseo/server/locale
 */

import { REWIND_COPY, type RewindCopy } from "../shared/rewind-notice";

export type Locale = "en" | "zh-CN";

/**
 * Resolve the display locale.
 *
 * `DSH_PASEO_LANG` is an explicit override and wins outright — including when it
 * asks for English on a Chinese host, which is the only way to opt a machine out
 * of its own locale. Without it the first set of `LC_ALL`, `LC_MESSAGES`, `LANG`
 * decides, matching how the rest of the toolchain reads the environment. When
 * none of those is set the host's own locale decides ({@link detectSystemLocale}),
 * so a Windows box whose UI is Chinese gets Chinese copy even though the daemon
 * inherits no POSIX locale variables.
 *
 * The second parameter is for a caller that already knows the system locale (and
 * for tests). Its default is deliberately tied to the identity of `env`: an
 * explicitly supplied environment map is a closed world — `resolveLocale({})`
 * must keep answering English instead of reading whatever host this process
 * happens to run on, which is the semantics every offline check was written
 * against.
 *
 * @param env - the environment to read; defaults to this process's own.
 * @param systemLocale - host locale tag, consulted only when the environment
 *   chain is entirely unset. Defaults to {@link detectSystemLocale} when `env`
 *   is `process.env` and to `""` otherwise, so passing a map never reads the host.
 */
export function resolveLocale(
  env: Record<string, string | undefined> = process.env,
  systemLocale: string = env === process.env ? detectSystemLocale() : "",
): Locale {
  const explicit = env.DSH_PASEO_LANG?.trim().toLowerCase();
  if (explicit !== undefined && explicit !== "") return explicit.startsWith("zh") ? "zh-CN" : "en";

  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const value = env[key]?.trim().toLowerCase();
    if (value !== undefined && value !== "") return value.startsWith("zh") ? "zh-CN" : "en";
  }
  return localeFromSystemLocale(systemLocale);
}

/**
 * Map a host locale tag to one of the two display locales.
 *
 * Same rule as the environment chain: a `zh` prefix (any casing, so `zh-TW`,
 * `zh_CN.UTF-8` and `zh-Hans-CN` all count) means Chinese; everything else —
 * POSIX `C`, `en-US`, an empty string, nothing at all — means English. Nothing
 * else is guessed from the tag. Pure so the mapping can be asserted without a
 * real host of that locale.
 *
 * @param value - a locale tag such as `Intl` reports, or anything else.
 */
export function localeFromSystemLocale(value: string | undefined): Locale {
  return value !== undefined && value.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

/**
 * The host's own locale tag as the runtime sees it, or `""` when the runtime
 * cannot say.
 *
 * `Intl.DateTimeFormat().resolvedOptions().locale` is the runtime's own best
 * answer, and it works on Windows (where `LC_ALL` / `LANG` are usually unset) as
 * well as on POSIX. It is only a fallback: any explicit locale variable or
 * `DSH_PASEO_LANG` still wins. A runtime without a usable `Intl` degrades to
 * English rather than failing plugin startup.
 *
 * @returns a BCP 47 tag such as `"zh-CN"`, or `""` when detection failed.
 */
export function detectSystemLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "";
  }
}

/** The locale this process renders in; the environment cannot change mid-run. */
export const LOCALE: Locale = resolveLocale();

/** One composer mode. The `id` is the wire value and is never localized. */
export interface ModeCopy {
  id: string;
  label: string;
  description: string;
}

/** The copy that is not tied to a single command or effort id. */
export interface UiCopy {
  modes: readonly ModeCopy[];
  settings: {
    preset: { label: string; description: string };
    permission: { label: string; description: string };
    /**
     * Copy for the DSH-discovered third-party switches.
     *
     * The label comes from the plugin itself (its inventory title); the
     * description must say the value is **global** — it lives in the DSH
     * profile, not in this agent, and switching it affects every DSH session on
     * the machine. That is a property of this provider, not of any one plugin,
     * so it is generic copy and never names a plugin.
     *
     * The row is a two-option `select` rather than Paseo's `toggle`: the desktop
     * toolbar draws a toggle as an icon-only button whose icon color is muted
     * for an id it does not know, so a toggle shows neither its name nor its
     * state. A select shows the selected option's label, which is why `on`/`off`
     * are words.
     *
     * `errors` is one line per expected bridge failure code
     * (`DshSettingsSetResult`); the bridge's own message is appended for
     * `failed` because that text names the technical cause and is not
     * translated. `pendingFailedTitle` / `pendingFailedDescription` are the
     * timeline warning a create-panel selection produces when its deferred
     * write-back fails before the first prompt; the separators are part of
     * the copy because Chinese uses full-width punctuation and English does not
     * (leaving them hardcoded is how a Chinese-only sentence leaks into an
     * English UI).
     */
    dshToggle: {
      description: string;
      errors: {
        conflict: string;
        not_found: string;
        settings_unavailable: string;
        failed: string;
      };
      pendingFailedTitle: string;
      /** The selected option's wording when the switch is on. */
      on: string;
      /** The selected option's wording when the switch is off. */
      off: string;
      /** A configure/open carried a value that is neither on/off nor a boolean. */
      unexpectedValue: (id: string) => string;
      /** Prefix sentence of the warning; ends with its own separator. */
      pendingFailedDescription: string;
      /** Between one switch's display label and its failure reason. */
      failureLabelSeparator: string;
      /** Between two failed switches. */
      failureJoiner: string;
    };
  };
  /** Title of a card carrying more than one question. */
  questionsTitle: string;
  planCard: {
    title: string;
    description: string;
    dismiss: string;
    implement: string;
  };
  /**
   * Titles for the two tools this half draws as a `plain_text` row.
   *
   * Both are DSH's own wording verbatim, from the `TOOL_TITLE_KEYS` table in
   * `@deepseek-ai/dsh-client-ui-tool`: `todo_write` → `todo.rowTitle`,
   * `ask_user_question` → `ask.rowTitle`. Everything else in DSH's `tool.title.*`
   * table belongs to rows the *client* half draws, and lives in
   * `client/locale.ts`.
   */
  toolLabels: {
    updateTasks: string;
    askedUser: string;
  };
  /**
   * The round half of an automatic goal round's timeline row.
   *
   * The row's head is `label · summary`: the label names the event and lives in
   * the *client*'s tool table (`client/locale.ts`, the `goal_round` name), while
   * the round number is known only here, where the row is built
   * (`server/activity-timeline.ts`). The item carries `metadata.locale` so the
   * client half resolves the same language as this one.
   *
   * English is the bare number because the head already says "Goal round": the
   * line reads `Goal round · 3`. Chinese puts the unit in the summary so the line
   * reads 「目标续跑 · 第 3 轮」, matching the design's wording for the row.
   */
  goalRound: (round: number) => string;
  /**
   * Rewind completion copy.
   *
   * The table itself lives in `shared/rewind-notice.ts` because the client half
   * has to recognise the notice by that same text: the host drops the notice id
   * when it translates `session.notice` into a timeline item, so the copy is the
   * only identity the client has. One table, read by both halves, is what keeps
   * the row's wording and the recognition of that row from drifting.
   */
  rewind: RewindCopy;
  /**
   * Labels for native Paseo 0.19 turn and session metrics.
   *
   * `model` stays `"Model"` in every locale: Paseo's `withModelMetric` checks
   * `metric.label.toLowerCase() === "model"` and prepends an extra English
   * `"Model"` row whenever it is missing, which would render two model rows.
   */
  metrics: MetricsCopy;
}

export interface MetricsCopy {
  model: string;
  speed: string;
  elapsed: string;
  modelTime: string;
  toolTime: string;
  ttft: string;
  averageTtft: string;
  steps: string;
  toolCalls: string;
  tokens: string;
  cache: string;
  cacheLastReply: string;
  turns: string;
}

const UI_COPY: Record<Locale, UiCopy> = {
  en: {
    modes: [
      { id: "build", label: "Build", description: "Investigate and implement changes directly." },
      {
        id: "plan",
        label: "Plan",
        description: "Investigate, then submit a plan for approval before implementing.",
      },
    ],
    settings: {
      preset: {
        label: "Preset",
        description: "DSH agent preset — persona and capabilities. Fixed once the session starts.",
      },
      permission: {
        label: "Permissions",
        description: "DSH sandbox + approval preset for this session.",
      },
      dshToggle: {
        description:
          "DSH plugin switch — global: it affects every DSH session on this machine.",
        errors: {
          conflict: "This switch was changed elsewhere just now; the menu shows the latest value, please try again.",
          not_found: "This switch no longer exists (the plugin was uninstalled or no longer exposes it).",
          settings_unavailable: "This DSH profile has no settings service, so the switch cannot be written.",
          failed: "The switch could not be written.",
        },
        pendingFailedTitle: "DSH global switch was not applied",
        on: "On",
        off: "Off",
        unexpectedValue: (id) => `DSH switch "${id}" received an unexpected value (the menu offers only On/Off)`,
        pendingFailedDescription:
          "The DSH global switch chosen when this session was created could not be written back (the prompt was still sent): ",
        failureLabelSeparator: ": ",
        failureJoiner: "; ",
      },
    },
    questionsTitle: "Questions",
    planCard: {
      title: "Plan",
      description: "Review the proposed plan before implementation starts.",
      dismiss: "Dismiss",
      implement: "Implement",
    },
    toolLabels: {
      updateTasks: "Update to-do list",
      askedUser: "Ask question",
    },
    goalRound: (round) => String(round),
    rewind: REWIND_COPY.en,
    metrics: {
      model: "Model",
      speed: "Speed",
      elapsed: "Elapsed",
      modelTime: "Model time",
      toolTime: "Tool time",
      ttft: "TTFT",
      averageTtft: "Average TTFT",
      steps: "Steps",
      toolCalls: "Tool calls",
      tokens: "Tokens",
      cache: "Cache",
      cacheLastReply: "Cache (last reply)",
      turns: "Turns",
    },
  },
  "zh-CN": {
    modes: [
      { id: "build", label: "构建", description: "直接调查并实施改动。" },
      { id: "plan", label: "计划", description: "先调查，提交计划待批准后再实施。" },
    ],
    settings: {
      preset: {
        label: "预设",
        description: "DSH agent 预设——人设与能力集合。会话开始后不可更改。",
      },
      permission: {
        label: "权限",
        description: "本次会话的 DSH 沙箱与审批预设。",
      },
      dshToggle: {
        description: "DSH 插件开关，全局生效，影响本机所有 DSH 会话。",
        errors: {
          conflict: "这个开关刚被别处改过，菜单已刷新为最新值，请重试。",
          not_found: "这个开关已经不存在（插件可能被卸载，或配置不再暴露它）。",
          settings_unavailable: "当前 DSH profile 没有可用的设置服务，无法写入。",
          failed: "开关写入失败。",
        },
        pendingFailedTitle: "DSH 全局开关未能写回",
        on: "开启",
        off: "关闭",
        unexpectedValue: (id) => `DSH 配置「${id}」收到非预期值（菜单只提供「开启/关闭」）`,
        pendingFailedDescription: "创建会话时选择的 DSH 全局开关未能写回（不影响本次提问）：",
        failureLabelSeparator: "：",
        failureJoiner: "；",
      },
    },
    questionsTitle: "问题",
    planCard: {
      title: "计划",
      description: "实施开始前，请先审阅这份计划。",
      dismiss: "放弃",
      implement: "实施",
    },
    toolLabels: {
      updateTasks: "更新任务清单",
      askedUser: "提问",
    },
    goalRound: (round) => `第 ${round} 轮`,
    rewind: REWIND_COPY["zh-CN"],
    metrics: {
      model: "Model",
      speed: "速度",
      elapsed: "总耗时",
      modelTime: "模型耗时",
      toolTime: "工具耗时",
      ttft: "首字延迟",
      averageTtft: "平均首字",
      steps: "步数",
      toolCalls: "工具调用",
      tokens: "Tokens",
      cache: "缓存命中",
      cacheLastReply: "缓存命中（上次回复）",
      turns: "轮数",
    },
  },
};

/** Metrics labels for one locale (defaults to the process locale). */
export function metricsLabels(locale: Locale = LOCALE): MetricsCopy {
  return UI_COPY[locale].metrics;
}

/** The copy for the resolved locale. */
export const UI: UiCopy = UI_COPY[LOCALE];

/**
 * One failure line for the deferred DSH write-back warning.
 *
 * The label is the plugin's own display name (already resolved to this locale
 * by `session.ts`); the detail is the failure copy for the bridge's error code.
 * The separator lives in the locale table, so an English line uses `": "` while
 * a Chinese line uses `"："` — a hardcoded Chinese colon was exactly the
 * localization leak this function exists to remove.
 *
 * @param label - the switch's display label.
 * @param detail - why the write failed.
 * @param locale - copy locale; defaults to the process locale.
 * @returns one line, without a trailing joiner.
 */
export function dshSettingFailureLine(label: string, detail: string, locale: Locale = LOCALE): string {
  const copy = UI_COPY[locale].settings.dshToggle;
  return `${label}${copy.failureLabelSeparator}${detail}`;
}

/**
 * The configure-time error for a DSH switch value the menu cannot have sent.
 *
 * The composer publishes a `select` row, so a change arrives as `"on"` / `"off"`
 * (or, from an agent persisted before that projection, a boolean); anything else
 * is a protocol bug. It still must not leak Chinese into an English timeline.
 * The id is used because the row lookup happens after this value check.
 *
 * @param id - the `dsh:`-prefixed setting id from the configure request.
 * @param locale - copy locale; defaults to the process locale.
 * @returns the user-facing error message.
 */
export function dshSettingUnexpectedValueMessage(id: string, locale: Locale = LOCALE): string {
  return UI_COPY[locale].settings.dshToggle.unexpectedValue(id);
}

/**
 * The timeline warning description for failed deferred DSH write-backs.
 *
 * A create-panel pick is written before the session's first prompt; when that
 * write fails the user gets one warning listing every failed switch. The whole
 * sentence, including the separators between failures, comes from the locale
 * table so an English UI never renders a Chinese sentence.
 *
 * @param lines - failure lines from {@link dshPendingFailureLine}.
 * @param locale - copy locale; defaults to the process locale.
 * @returns the warning description.
 */
export function dshPendingFailedDescription(lines: readonly string[], locale: Locale = LOCALE): string {
  const copy = UI_COPY[locale].settings.dshToggle;
  return `${copy.pendingFailedDescription}${lines.join(copy.failureJoiner)}`;
}

/**
 * Display names for DSH's built-in agent presets.
 *
 * The preset `id` is the wire value Paseo sends back and is never translated.
 * These names are DSH's own wording, copied verbatim from
 * `@deepseek-ai/dsh-client-ui-agent-preset` (`presetStandardName`, `presetPtcName`,
 * `presetMinimalName`, `presetCordisName`), so both clients name the same preset
 * the same way. A preset this table does not know about — one a deployment added,
 * or a newer DSH — keeps the name DSH reports, and otherwise its id.
 */
const PRESET_LABELS: Record<Locale, Readonly<Record<string, string>>> = {
  en: {
    standard: "Standard mode",
    ptc: "PTC mode",
    minimal: "Minimal mode",
    cordis: "Creator mode",
  },
  "zh-CN": {
    standard: "标准模式",
    ptc: "PTC 模式",
    minimal: "极简模式",
    cordis: "创造模式",
  },
};

/**
 * The display name for one agent preset.
 *
 * @param id - the preset id DSH reported; the only value Paseo ever sends back.
 * @param reported - the name DSH itself reported. It wins when present, because a
 *   deployment that renamed a preset locally already chose its wording.
 */
export function presetLabel(id: string, reported?: string): string {
  if (reported !== undefined && reported !== "") return reported;
  return PRESET_LABELS[LOCALE][id] ?? id;
}

/**
 * Display names for DSH's built-in permission presets.
 *
 * Keyed by the preset `value` — the key `/permission` accepts and the only value
 * Paseo ever sends back; the label is display-only and never rides the wire. DSH
 * defaults a preset's `name` to its key when the configuration sets no label, so
 * a reported name equal to the key is the raw key, not the deployment's wording;
 * that is exactly the case this table replaces. A preset this table does not know
 * about (one a deployment added, or a newer DSH) keeps its reported name or key.
 */
const PERMISSION_LABELS: Record<Locale, Readonly<Record<string, string>>> = {
  en: {
    "read-only": "Read-only",
    "workspace-write": "Workspace write",
    "danger-full-access": "Full access",
  },
  "zh-CN": {
    "read-only": "只读",
    "workspace-write": "工作区可写",
    "danger-full-access": "完全访问",
  },
};

/**
 * The display label for one permission-preset choice.
 *
 * Only the label is localized; `value` is the wire value and is never translated.
 * A reported name that differs from the key is an explicit choice — typically a
 * deployment renaming the built-in presets, possibly into another language — and
 * wins verbatim (not trimmed: the wording is the deployment's, not ours). A
 * missing, blank, or key-identical reported name means "no name configured", so
 * the built-in table supplies the label; an unknown key keeps `reported || value`.
 *
 * @param value - the preset key from the bridge; also what is sent back.
 * @param reported - the label the preset's own configuration declares, if any.
 * @param locale - copy locale; defaults to the process locale.
 */
export function permissionLabel(value: string, reported?: string, locale: Locale = LOCALE): string {
  const custom = reported?.trim();
  if (reported !== undefined && custom !== "" && custom !== value) return reported;
  // Unknown key: `reported || value`, exactly — an empty reported name means
  // "use the key", a non-empty one (even whitespace) is the deployment's text.
  return PERMISSION_LABELS[locale][value] ?? (reported || value);
}

/** One command's menu copy. The name is the runtime's own and never translated. */
export interface CommandCopy {
  name: string;
  description: string;
  argumentHint?: string;
}

/**
 * Localized copy for the slash commands this profile mounts.
 *
 * Keyed by the command's real (runtime) name, which is also the name the menu
 * shows and the name DSH receives. A command missing here keeps the runtime's
 * own description, so a profile that mounts extra commands — or a DSH version
 * that adds one — shows them unchanged instead of silently disappearing.
 *
 * Control words inside an argument hint (`clear`, `pause`, `resume`, `edit`,
 * `off`) stay in English: they are the syntax the command actually accepts, not
 * copy.
 */
const COMMAND_COPY: Record<Locale, Readonly<Record<string, Omit<CommandCopy, "name">>>> = {
  en: {},
  "zh-CN": {
    goal: {
      description: "设置或查看长任务的目标",
      argumentHint: "[<目标>|clear|edit <目标>|pause|resume]",
    },
    compact: { description: "压缩较早的对话历史" },
    feedback: { description: "记录对本次会话的反馈", argumentHint: "<文本>" },
    permission: { description: "切换权限预设（沙箱模式 + 审批策略）", argumentHint: "<预设>" },
    plan: { description: "进入或退出计划模式", argumentHint: "[off|消息]" },
    export: { description: "把本会话日志下载为 ZIP 压缩包" },
  },
};

/**
 * The menu entry to advertise for one runtime command.
 *
 * The name always rides through untouched — see the module note: Paseo has one
 * name for both display and dispatch. Only the description and hint are localized.
 *
 * @param realName - the name DSH registered, and the only name the runtime accepts.
 * @param fallback - the runtime's own description and hint, used verbatim when
 * the locale has no entry.
 */
export function commandCopy(
  realName: string,
  fallback: { description: string; argumentHint?: string },
): CommandCopy {
  const copy = COMMAND_COPY[LOCALE][realName];
  if (copy === undefined) {
    return {
      name: realName,
      description: fallback.description,
      ...(fallback.argumentHint === undefined ? {} : { argumentHint: fallback.argumentHint }),
    };
  }
  return {
    name: realName,
    description: copy.description,
    ...(copy.argumentHint === undefined ? {} : { argumentHint: copy.argumentHint }),
  };
}

/**
 * Menu descriptions for the skills Paseo ships into `~/.agents/skills`.
 *
 * Display-only, and the only place a skill is ever localized: the name is the
 * token DSH injects from a `/name` line, and the description the model reads
 * when it picks a skill must stay the author's. That is also why the files
 * themselves are not the place to do this — Paseo manages them (each skill
 * directory carries a `.paseo-managed-files.json` with the file's hash, and its
 * sync rewrites a file whose content differs), so an edit there is reverted.
 *
 * A skill with no entry keeps its own description, so a user-installed skill
 * shows unchanged.
 */
const SKILL_COPY: Record<Locale, Readonly<Record<string, string>>> = {
  en: {},
  "zh-CN": {
    paseo: "用 MCP 或 CLI 管理 Paseo：项目、工作区、agent、定时任务、心跳",
    "paseo-advisor": "找个 agent 当顾问，对当前任务给第二意见",
    "paseo-committee": "组两人委员会，退一步做根因分析并给出方案",
    "paseo-handoff": "把当前任务连上下文交接给另一个 agent",
    "paseo-help": "回答 Paseo 产品与 App 的问题：配置、连接、provider、日志、排障",
    "paseo-plugin": "开发和管理本地 Paseo 插件：贡献点、生命周期钩子、RPC、发布",
    // DSH's own bundled skills (`@deepseek-ai/dsh-skill-office`,
    // `@deepseek-ai/dsh-sandbox-windows-acl`).
    office: "创建或编辑 Office 文件，查看 Office 文件与 PDF；渲染、转换、重算前先加载",
    "office-docx": "创建、读取、编辑并校验 Word 文档（.docx）",
    "office-pptx": "创建、读取、编辑并校验 PowerPoint 演示文稿（.pptx）",
    "office-xlsx": "读取、创建、编辑并校验 Excel 工作簿、数据与公式（.xlsx）",
    "diagnose-windows-sandbox-acl": "Windows 上排查 DSH 沙箱的意外拒绝访问（工作区读写或列目录失败）",
  },
};

/**
 * Whether the built-in tables localize this `/` menu name — a command or a
 * skill. `menu-translations.ts` does not auto-translate those: the table's
 * wording was chosen by hand.
 */
export function hasBuiltinMenuCopy(name: string): boolean {
  return COMMAND_COPY[LOCALE][name] !== undefined || SKILL_COPY[LOCALE][name] !== undefined;
}

/** The menu description for one skill: localized when known, the author's otherwise. */
export function skillDescription(name: string, fallback: string): string {
  return SKILL_COPY[LOCALE][name] ?? fallback;
}

/**
 * Thinking-effort labels, keyed by the effort id the provider declares.
 *
 * DSH derives its English label by capitalizing the level, so there is nothing
 * to pass through but that label; an id with no entry keeps it.
 */
const EFFORT_COPY: Record<Locale, Readonly<Record<string, string>>> = {
  en: {},
  "zh-CN": {
    off: "关闭",
    minimal: "最低",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "超高",
    max: "最高",
  },
};

/** The display label for one thinking-effort id. */
export function effortLabel(id: string, fallback: string): string {
  return EFFORT_COPY[LOCALE][id] ?? fallback;
}
