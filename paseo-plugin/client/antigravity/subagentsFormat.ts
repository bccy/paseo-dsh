/**
 * Pure formatting, ordering, disambiguation, and Chinese localization helpers
 * for Antigravity swarm & subagent views.
 *
 * Kept strictly React/RN/Node-free so both client UI and offline unit tests
 * exercise the exact same logic.
 *
 * @module dsh-paseo/client/antigravity/subagentsFormat
 */

function isChineseLocale(locale: string | undefined): boolean {
  return (locale ?? "").trim().toLowerCase().startsWith("zh");
}

const SWARM_ACTION_LABELS_ZH: ReadonlyMap<string, string> = new Map([
  ["add", "添加成员"],
  ["kill", "停止成员"],
  ["kill_all", "停止全部"],
  ["status", "查看状态"],
  ["title", "设置主题"],
  ["model", "切换模型"],
  ["models", "查看模型"],
  ["list", "查看列表"],
]);

const SUBAGENT_ACTION_LABELS_ZH: ReadonlyMap<string, string> = new Map([
  ["list", "查看列表"],
  ["kill", "停止子智能体"],
  ["kill_all", "停止全部"],
  ["status", "查看状态"],
]);

const TASK_ACTION_LABELS_ZH: ReadonlyMap<string, string> = new Map([
  ["list", "查看任务列表"],
  ["status", "查看任务状态"],
  ["kill", "终止任务"],
  ["send_input", "发送输入"],
]);

const SWARM_ROLE_LABELS_ZH: ReadonlyMap<string, string> = new Map([
  ["monitor", "监工"],
  ["verifier", "复审员"],
  ["reviewer", "复审员"],
  ["auditor", "审查员"],
  ["audit", "审查员"],
  ["researcher", "调研员"],
  ["research", "调研员"],
  ["implementer", "实现员"],
  ["builder", "实现员"],
  ["coder", "实现员"],
  ["developer", "开发员"],
  ["dev", "开发员"],
  ["fixer", "修复员"],
  ["tester", "测试员"],
  ["qa", "测试员"],
  ["planner", "规划员"],
  ["writer", "文档员"],
  ["docs", "文档员"],
  ["frontend", "前端开发"],
  ["backend", "后端开发"],
  ["ui", "界面开发"],
  ["ux", "体验设计"],
  ["designer", "设计师"],
  ["architect", "架构师"],
  ["security", "安全审查"],
  ["perf", "性能优化"],
  ["infra", "基础设施"],
  ["ops", "运维员"],
  ["devops", "运维开发"],
  ["data", "数据工程"],
  ["model", "模型开发"],
  ["helper", "协作成员"],
  ["worker", "蜂群成员"],
  ["coordinator", "协调者"],
]);

export function localizeSwarmRosterName(name: string | null | undefined, locale: string): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!isChineseLocale(locale)) return trimmed;
  const lower = trimmed.toLowerCase();
  const exact = SWARM_ROLE_LABELS_ZH.get(lower);
  if (exact) return exact;
  const numbered = /^([a-z][a-z0-9_-]*?)[-_](\d+)$/.exec(lower);
  if (numbered) {
    const base = SWARM_ROLE_LABELS_ZH.get(numbered[1]!);
    if (base) return `${base} ${numbered[2]}`;
  }
  return trimmed;
}

/**
 * Localizes raw tool call summaries (used both in `ToolRow` and live `activityLine`)
 * so swarm control tools never leak raw English parameter values (`mentions_only`,
 * `true`, `status`, `kill`, `since=#4`, `cron=...`) under Chinese locales.
 */
export function localizeToolSummary(toolName: string, summary: string, locale: string): string {
  const trimmed = summary.trim();
  if (!trimmed) return "";
  const zh = isChineseLocale(locale);
  const normalizedTool = toolName.trim().toLowerCase();
  const lower = trimmed.toLowerCase();

  if (normalizedTool === "swarm") {
    if (zh) return SWARM_ACTION_LABELS_ZH.get(lower) ?? trimmed;
    return trimmed;
  }

  if (normalizedTool === "manage_subagents") {
    if (zh) return SUBAGENT_ACTION_LABELS_ZH.get(lower) ?? trimmed;
    return trimmed;
  }

  if (normalizedTool === "manage_task") {
    if (zh) return TASK_ACTION_LABELS_ZH.get(lower) ?? trimmed;
    return trimmed;
  }

  if (normalizedTool === "read_board") {
    if (lower === "status" || lower === "true") {
      return zh ? "查看成员状态" : "member status";
    }
    const sinceMatch = /^since=#?(\d+)$/i.exec(trimmed);
    if (sinceMatch) {
      return zh ? `自 #${sinceMatch[1]} 起` : `since #${sinceMatch[1]}`;
    }
    if (/^\d+$/.test(trimmed)) {
      return zh ? `自 #${trimmed} 起` : `since #${trimmed}`;
    }
    return trimmed;
  }

  if (normalizedTool === "swarm_wait") {
    const sinceMatch = /\bsince=#?(\d+)\b/i.exec(trimmed);
    const sincePart = sinceMatch
      ? zh
        ? `#${sinceMatch[1]} 后`
        : `after #${sinceMatch[1]}`
      : "";
    const modeRaw = trimmed.replace(/\bsince=#?\d+\b/gi, "").trim().toLowerCase();
    let modeLabel = "";
    if (modeRaw === "mentions_only" || modeRaw === "mentions" || modeRaw === "true") {
      modeLabel = zh ? "仅 @提及" : "mentions only";
    } else if (modeRaw === "all" || modeRaw === "anything" || modeRaw === "false") {
      modeLabel = zh ? "全部动态" : "all activity";
    } else if (modeRaw === "waiting") {
      modeLabel = zh ? "等待唤醒" : "waiting";
    } else if (modeRaw) {
      modeLabel = modeRaw;
    }
    if (modeLabel && sincePart) return zh ? `${modeLabel}（${sincePart}）` : `${modeLabel} (${sincePart})`;
    return modeLabel || sincePart || trimmed;
  }

  if (normalizedTool === "schedule") {
    const cronMatch = /^cron=(.+)$/i.exec(trimmed);
    if (cronMatch) {
      return zh ? `周期 ${cronMatch[1]}` : `cron ${cronMatch[1]}`;
    }
    const secMatch = /^in\s+(\d+)s$/i.exec(trimmed);
    if (secMatch) {
      return zh ? `${secMatch[1]} 秒后触发` : `in ${secMatch[1]}s`;
    }
    return trimmed;
  }

  return trimmed;
}

/**
 * Localizes system-injected swarm board / wake / monitor notices inside
 * activity timelines while leaving actual model and user prose untouched.
 */
export function localizeSwarmEntryText(text: string | null | undefined, locale: string): string {
  if (!text) return "";
  let trimmed = text.trim();
  const sysIdx = trimmed.lastIndexOf("<SYSTEM_MESSAGE>");
  if (sysIdx !== -1) {
    const afterOpen = trimmed.slice(sysIdx + "<SYSTEM_MESSAGE>".length);
    const closeIdx = afterOpen.indexOf("</SYSTEM_MESSAGE>");
    trimmed = (closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)).trim();
  }
  if (!trimmed || !isChineseLocale(locale)) return trimmed || text;

  const newBoardMatch = /^\[swarm\]\s+new board message\s+#(\d+)\b/i.exec(trimmed);
  if (newBoardMatch) {
    return `蜂群公告板有新消息 #${newBoardMatch[1]}`;
  }

  const boardUnreadMatch =
    /^\[board\]\s+the latest message is\s+#(\d+)\s*\(you have read up to\s+#(\d+)\)/i.exec(trimmed);
  if (boardUnreadMatch) {
    return `公告板最新消息 #${boardUnreadMatch[1]}（已读至 #${boardUnreadMatch[2]}），待查看未读消息`;
  }

  if (/^\[monitor\]\s+tick:\s*check the swarm for a stall\b/i.test(trimmed)) {
    return "定时巡检：检查蜂群是否停滞";
  }

  const monitorTickMatch = /^\[monitor\]\s+tick:\s*(.+)$/i.exec(trimmed);
  if (monitorTickMatch) {
    return `定时巡检：${monitorTickMatch[1]}`;
  }

  if (/^You have just started\.\s+Your assignment\b/i.test(trimmed)) {
    return "已启动，正在从蜂群公告板读取任务分配";
  }

  const swarmStatusWake = /^\[swarm\]\s+(.+)$/i.exec(trimmed);
  if (swarmStatusWake && /^[a-z0-9\s#:,._-]+$/i.test(swarmStatusWake[1]!)) {
    return `蜂群通知：${swarmStatusWake[1]}`;
  }

  return text;
}

/** Orders activity timeline entries with newest-first by default. */
export function orderActivityEntries<T>(entries: readonly T[], newestFirst: boolean): T[] {
  return newestFirst ? [...entries].reverse() : [...entries];
}

/** Returns the set of display names that appear more than once in the list. */
export function findDuplicateDisplayNames(names: readonly string[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const name of names) {
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) duplicates.add(name);
  }
  return duplicates;
}

/**
 * Returns a short disambiguator (`role` or 6-char id prefix) ONLY when multiple
 * rows share the same visible display name.
 */
export function formatSubagentDisambiguator(
  item: { readonly id: string; readonly role?: string | null },
  displayName: string,
  duplicateNames: ReadonlySet<string>,
  duplicateRoles?: ReadonlySet<string>,
): string | null {
  if (!duplicateNames.has(displayName)) return null;
  const role = item.role?.trim();
  if (role && role !== displayName && !duplicateRoles?.has(role)) {
    return role;
  }
  return item.id.slice(0, 6);
}
