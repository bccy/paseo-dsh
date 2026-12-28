/**
 * Normalize a Paseo tool-call timeline item into JSON-safe render data.
 *
 * Kept free of React and React Native imports so it can be exercised by the
 * offline harness without a host runtime. Every label it produces comes from
 * `./locale`, read at call time rather than baked in at import, so a locale the
 * host relays later takes effect on the next row instead of never.
 *
 * One row is not a tool call despite the wire shape: 0.12 projects an
 * agent-to-agent message as `tool_call{name:"agent_message", detail:plain_text}`
 * and puts its meaning on `item.agentMessage` (event, sender, text). That row is
 * rendered semantically here — event + sender in the head, the message in the
 * block — rather than as the raw legacy row.
 *
 * @module dsh-paseo/client/tool-call-data
 */
import type { AgentMessage } from "./agent-message";
import { z } from "zod";
import {
  agentMessageLabel,
  allText,
  currentLocale,
  localeText,
  teamToolErrorDisplay,
  translateCommonToolError,
  type Locale,
  type ToolCardsText,
} from "./locale";
import {
  extractAutoLabelTargetFromRow,
  extractGenericMcpToolFromRow,
  inferMcpToolIcon,
  inferMcpToolLabel,
  type GenericMcpToolTarget,
} from "./mcp-auto-label";
import {
  parseSubagentStatusChips,
  resolveSubagentCardMetadata,
  type ArchiveSubagentsSummary,
  type DshSubagentMetadata,
  type ListAgentsSummary,
  type SubagentKind,
  type SubagentMode,
  type SubagentStatus,
} from "../shared/subagent-card";
import { teamTaskSchema } from "../shared/team";
import {
  extractMagpieWebInput,
  extractMcpTextOutput,
  isMagpieWebSearchServer,
  magpieWebToolKind,
  parseMagpieWebFetchOutput,
  parseMagpieWebSearchOutput,
  type MagpieWebTool,
} from "../shared/magpie-web-search";
import { labelFor, rosterFromMetadata } from "./team-roster";
import { teamTaskFields, teamTaskMark, type TeamTaskMark } from "./team-polling";

/**
 * Which of DSH's expanded blocks a row draws.
 *
 * DSH dispatches its body on the call's own variant
 * (`terminalBody ?? diffBody ?? readBody ?? imageBody ?? searchBody ?? webBody ??
 * detailsBody`), and the renderer used to infer the shell case from the absence
 * of a diff and a code flag plus a body caption — a combination that only worked
 * because no other block happened to share it. The mapping is computed here,
 * once, and the renderer reads the field. `generic` is DSH's `detailsBody` (and
 * the `ioCard` fallback): MCP calls, `/` commands, plans, subagents.
 */
export type ToolBlockKind = "terminal" | "diff" | "read" | "search" | "web" | "generic";

/** One match line of a grep result. */
export type SearchMatch = {
  lineNumber: number;
  line: string;
};

/** One file group of a grep result, with its match count. */
export type SearchFile = {
  path: string;
  matches: SearchMatch[];
  count: number;
};

/**
 * The structured search card (`grep`/`glob`), from `meta.shape` plus `meta.total`.
 *
 * `shown` is DSH's `shownCount`: the retained result count, not the number of
 * rows the height cap happens to be showing, so collapsing a group or folding
 * the block never changes the banner. `total` is the pre-cap count from
 * `meta.total`, and `truncated` says the *tool* capped the result — a separate
 * fact from whether this card is folded.
 */
export type SearchBlockData = {
  shape: "matches" | "paths";
  files: SearchFile[];
  paths: string[];
  shown: number;
  total: number;
  truncated: boolean;
  /** The plain-text form the copy control writes (DSH's `copyText`). */
  text: string;
};

/** A numbered `read` result, with the language its card head names. */
export type ReadBlockData = {
  path: string;
  lang: string;
  lines: { number: number; text: string }[];
  totalLines: number;
  /** The whole result as text, for the copy control. */
  text: string;
};

/** One row of a rendered diff: chrome, a hunk header, or a changed line. */
export type DiffRow = {
  kind: "path" | "hunk" | "gap" | "add" | "del" | "context";
  /** The line without its `+ `/`- `/two-space prefix; chrome rows keep theirs. */
  text: string;
};

/**
 * The structured edit/write card, built from `meta.diffs` as real hunks.
 *
 * `body` is the same diff as a unified-diff string (`---`/`+++`, `@@`, context
 * lines), so the `+A -R` stat keeps working off `diffStat()` unchanged. `rows`
 * is what the renderer draws; it differs from `body` only in how a file change
 * is announced (a bare path row rather than the two `---`/`+++` lines) and in
 * carrying no hunk header when there is nothing to separate.
 */
export type DiffBlockData = {
  rows: DiffRow[];
  body: string;
  /** Optional verbatim clipboard text (set by fallback Write/Edit blocks). */
  copyText?: string;
  /** `write`'s `meta.operation`; empty for `edit`. */
  operation: "create" | "update" | "";
  /** The first changed file, for the card head. */
  path: string;
};

/** One web-search citation. */
export type WebSource = {
  url: string;
  title: string;
  /** The link text DSH would use: title, else hostname, else the raw URL. */
  label: string;
  snippet: string;
  publishedAt: string;
};

/**
 * The structured web card. `web_search` and `web_fetch` are one component with
 * two shapes in DSH; the fetch shape carries no sources and the search shape no
 * status code.
 */
export type WebBlockData = {
  shape: "search" | "fetch";
  sources: WebSource[];
  answer: string;
  url: string;
  statusCode: number | null;
  truncated: boolean;
};

export interface ToolCallData {
  /**
   * Protocol tool-call identifier (`item.callId`), or `""` when absent.
   *
   * Carried on the transformed plugin row so `InlineToolCall` keeps a stable
   * `rowKey` across running -> completed transitions even when the row finishes
   * off-screen and scrolls back into view.
   */
  callId: string;
  name: string;
  label: string;
  /** Lucide icon name, chosen to match Paseo's own tool-call icon. */
  icon: string;
  /**
   * Draw Paseo's own mark instead of the Lucide glyph.
   *
   * True only for a Paseo-owned tool we have **no** specific glyph for — one that
   * would otherwise come out as the generic wrench. Paseo's own UI gives every
   * one of its tools a single mark (`isPaseoToolName` → `paseo` in
   * `resolveToolCallIconName`); this row prefers a specific glyph where we have
   * one and falls back to the mark rather than to a wrench.
   */
  paseoMark: boolean;
  status: "running" | "completed" | "failed" | "canceled";
  /**
   * The row's second half: the tool's description when it has one, else its own
   * subject. A 0.12 agent-to-agent message row puts its sender here
   * (`sender.title` when it has one, else `sender.id`), matching the protocol's
   * own display model.
   */
  summary: string;
  /**
   * What the expanded block shows first: the tool's own subject (the command,
   * the path, the query). Empty when it would just repeat `summary`.
   */
  headline: string;
  body: string;
  bodyLabel: string;
  diff: boolean;
  /**
   * The body is source code. Every expansion renders in the same code surface
   * now, so nothing branches on this any more; it stays part of the contract as
   * a hint about the payload's nature.
   */
  code: boolean;
  failed: boolean;
  /**
   * Why the call failed, from the item's own `error` field, or "" on a row that
   * did not fail.
   *
   * This is the one thing a failed row cannot derive from `detail`: a failed
   * `write`/`edit` still carries what was *requested* in its detail, and a tool
   * whose output was empty leaves no text at all.
   */
  error: string;
  /**
   * Whether the row's title is a description rather than the tool's own subject.
   *
   * When it is not, the title *is* the subject, and the expanded block carries
   * that same subject in its full form — so the head drops the line instead of
   * printing a compact copy next to a pretty one.
   */
  titled: boolean;
  /**
   * Whether expanding reveals anything beyond the title.
   *
   * A row whose only content is its title is still expandable — the title then
   * wraps to its full width — but must not draw an empty code surface. Computed
   * here rather than in the renderer so it can be asserted offline.
   */
  hasDetail: boolean;
  /** The block this row expands into. See {@link ToolBlockKind}. */
  kind: ToolBlockKind;
  /**
   * The structured search card, or null when the result carried no usable meta.
   *
   * Null is not "empty": the renderer falls back to the plain text body, which
   * is what the row showed before this phase. A blank card would be the silent
   * failure this repo keeps warning about.
   */
  search: SearchBlockData | null;
  /** The structured read card, or null when the result carried no usable meta. */
  read: ReadBlockData | null;
  /** The structured edit/write card, or null when the meta was unusable. */
  diffBlock: DiffBlockData | null;
  /** The structured web card, or null when the result carried no usable meta. */
  web: WebBlockData | null;
  /**
   * The goal tools' result card (`create_goal` / `get_goal` / `update_goal`), or
   * null. DSH's own UI never shows these results as JSON: it parses them into a
   * field card (`goalDetail`, see {@link parseGoalResult}). Null for anything
   * that is not that exact shape, which keeps the raw body.
   */
  goal: GoalBlockData | null;
  /**
   * The team task tools' card (`team_task_create` / `get` / `update` / `list`),
   * or null. Null for anything that is not DSH's exact `TeamTaskView` shape,
   * which keeps the raw JSON body (see {@link parseTeamResult}).
   */
  team: TeamBlockData | null;
  /**
   * The generic card for a row whose detail is `unknown`, or null.
   *
   * Null is "nothing to split": an argument-less call whose result was a plain
   * string keeps the raw body, exactly as before this card existed. The goal and
   * team cards win when they parse, because they are the more specific
   * rendering — drawing both would print the same result twice.
   */
  fields: ToolFieldsData | null;
  /**
   * Lightweight expandable card metadata for `subagent` / `subagent_fork`, or
   * null for every other tool. Populated strictly from observed facts via
   * `resolveSubagentCardMetadata` (unmeasured metrics omitted, never fabricated).
   */
  subagent: SubagentCardData | null;
  /**
   * Single-line status-chip summary for `list_agents` / `archive_subagents`, or
   * null for every other tool (and on failed / unrecognized output).
   */
  subagentChips: SubagentStatusChipsData | null;
  /**
   * DSH's structured failure code for a failed row (`HarnessError.code`, relayed
   * on `metadata.errorCode` by `server/timeline.ts`), or "".
   */
  errorCode: string;
  /**
   * DSH's error class for a failed row (`HarnessError.name`, e.g.
   * `ApprovalError`, relayed on `metadata.errorName`), or undefined. It is
   * shown only in the expanded block: the head already says what happened, and
   * the class is a fact about the wire, not a sentence for the reader.
   */
  errorName?: string;
  /**
   * The head's red half for a code `./locale` knows (`goalCard.refusals`, then
   * the team table, then `toolFailures`), or "". Empty means the head keeps
   * DSH's verbatim first line, as before.
   */
  errorShort: string;
  /** One plain-language sentence that opens the expanded block, or "". */
  errorHint: string;
}

/**
 * One goal tool result, as DSH's `goalDetail` reads it
 * (`dsh-client-ui-tool` lib/client.js:3854-3883): the objective is the card's
 * title and the row's summary; the fields are 状态 / 执行轮次 and, when blocked,
 * 受阻原因. `empty` is DSH's `{goal: null}` → 「没有目标」.
 *
 * A type alias, not an interface: the transformer's output must be a
 * `JsonValue`, and only an alias carries the implicit index signature.
 */
/** One task as the team card draws it. A type alias so the row stays a `JsonValue`. */
export type TeamTaskCard = {
  id: string;
  subject: string;
  mark: TeamTaskMark;
  fields: Array<{ label: string; value: string; tone?: "warning" }>;
  description: string;
};

/** The team task tools' card: one task (create/get/update) or a list (list). */
export type TeamBlockData = {
  kind: "task" | "list";
  tasks: TeamTaskCard[];
  /** list: 「2 个任务 · 筛选 状态=已完成」; update: 「动作 认领 · task-2」; else "". */
  caption: string;
  /** `team_task_list` answered a `nextCursor`. */
  more: boolean;
};

export type GoalBlockData = {
  objective: string;
  fields: Array<{ label: string; value: string }>;
  empty: boolean;
};

/**
 * One entry of the generic card for a row Paseo has no detail shape for.
 *
 * Such a call's payload is opaque — `input` / `output` are whatever the tool
 * declared — and the old rendering pretty-printed the whole thing into one code
 * block, which turned every newline inside a string into a literal `\n` and a
 * long message into one escaped wall of text. Splitting the payload by its own
 * keys keeps each value in the form it can actually be read in: a short scalar
 * stays a one-line fact, prose keeps its real newlines, and a value that is
 * itself a structure keeps the JSON code surface.
 */
export type ToolFieldEntry = {
  /**
   * `code` is a source block a tool-specific card (L2) hands to the same
   * monospace surface `json` uses: `run_code`'s program is code, and drawing it
   * as prose would re-wrap it into something that cannot be read back.
   */
  kind: "fact" | "text" | "json" | "code";
  /** The payload key, or "" for a whole array value (it has no key of its own). */
  label: string;
  /** A scalar's own form, prose verbatim, pretty JSON, or the code as written. */
  value: string;
};

/**
 * The generic card for an `unknown` row (every MCP call, and DSH's own tools
 * without a typed detail), or null when the payload offers nothing to split.
 *
 * The two halves stay apart because they come from different sides of the call
 * and only the second one gets a caption; `copyText` is the complete result as
 * JSON, so the copy control still hands over every byte even though the card no
 * longer renders the result as one blob.
 */
export type ToolFieldsData = {
  args: ToolFieldEntry[];
  result: ToolFieldEntry[];
  /**
   * One localized sentence that compresses the result (L2: 「已发送」, 「超时」,
   * 「已完成 · 退出码 0」), or "". The generic card never sets it — it is the
   * tool-specific mapping's replacement for the raw result entries.
   */
  receipt: string;
  /** Complete result JSON for the copy control, or "" when `body` carries it. */
  copyText: string;
  /**
   * Whether the card draws the 「结果」caption above its result half.
   *
   * The caption exists to separate a call's arguments from what it answered. A
   * card whose entries all come from one side (the `skill` card: the name, the
   * resource location, then the instructions) gains nothing from it, and the
   * caption above prose reads as one more heading the reader has to skip. Absent
   * means the default, `false` — every other card keeps its caption.
   */
  hideResultCaption?: boolean;
};

/**
 * Lightweight expandable card payload for `subagent` / `subagent_fork` rows.
 *
 * A type alias rather than an interface so `ToolCallData` stays assignable to
 * Paseo's `JsonValue` payload. Mirrors `DshSubagentMetadata` verbatim.
 */
export type SubagentCardData = {
  kind: SubagentKind;
  status: SubagentStatus;
  role?: string;
  title?: string;
  task?: string;
  report?: string;
  childSessionId?: string;
  mode?: SubagentMode;
  preset?: string;
  model?: string;
  steps?: number;
  durationMs?: number;
  outputTokens?: number;
};

/** Lead-excluded status count breakdown for `list_agents` inline chips. */
export type SubagentListCountsData = {
  total: number;
  running: number;
  inactive: number;
  completed: number;
  failed: number;
  canceled: number;
  archived: number;
  diagnostic: number;
  other: number;
};

/** Structured inline status-chip summary for `list_agents`. */
export type SubagentListChipsData = {
  format: ListAgentsSummary["format"];
  counts: SubagentListCountsData;
  leadOnly: boolean;
  leadStatus?: string;
  capacity?: { running: number; limit: number };
};

/** Structured inline status-chip summary for `archive_subagents`. */
export type SubagentArchiveChipsData = {
  scope: ArchiveSubagentsSummary["scope"];
  dryRun: boolean;
  total: number;
  archived: number;
  alreadyArchived: number;
  running: number;
  failed: number;
};

/** Unified inline status-chip summary for `list_agents` and `archive_subagents`. */
export type SubagentStatusChipsData =
  | { kind: "list_agents"; list: SubagentListChipsData }
  | { kind: "archive_subagents"; archive: SubagentArchiveChipsData };

/* -------------------------------------------------------------------------- */
/* Block copy                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The language-dependent copy the new blocks draw.
 *
 * It lives here rather than in `./locale` because this phase owns
 * `tool-call-data.ts` and not `locale.ts`; it reads `currentLocale()` on every
 * call, exactly like `localeText()`, so a relayed locale reaches the next row.
 * Every string is DSH's own (`search.*`, `read.*`, `diff.*`, `web.*` and the
 * `copy`/`copied`/`collapse` keys from its common namespace).
 */
export interface BlockCopy {
  copy: string;
  copied: string;
  pathsSummary(shown: number, total: number, truncated: boolean): string;
  matchesSummary(shown: number, total: number, files: number, truncated: boolean): string;
  /** DSH's `search.noResults` — the grep/glob card's empty state. */
  noResults: string;
  /** DSH's `web.noResults` — the web-search card's empty state, a different string. */
  webNoResults: string;
  http: string;
  contentTruncated: string;
  sourcesTruncated: string;
  window(shown: number, total: number): string;
  create: string;
  update: string;
}

const BLOCK_COPY: Record<"en" | "zh-CN", BlockCopy> = {
  en: {
    copy: "Copy",
    copied: "Copied",
    pathsSummary: (shown, total, truncated) =>
      truncated ? `Showing ${shown} of ${total} paths` : `${shown} paths`,
    matchesSummary: (shown, total, files, truncated) =>
      truncated
        ? `Showing ${shown} of ${total} matches · ${files} files`
        : `${shown} matches · ${files} files`,
    noResults: "No results",
    webNoResults: "No results found",
    http: "HTTP",
    contentTruncated: "Content truncated",
    sourcesTruncated: "Sources truncated",
    window: (shown, total) => `Showing ${shown} of ${total} lines`,
    create: "New file",
    update: "Updated",
  },
  "zh-CN": {
    copy: "复制",
    copied: "复制成功",
    pathsSummary: (shown, total, truncated) =>
      truncated ? `显示 ${shown} / 共 ${total} 个路径` : `${shown} 个路径`,
    matchesSummary: (shown, total, files, truncated) =>
      truncated
        ? `显示 ${shown} / 共 ${total} 处匹配 · ${files} 个文件`
        : `${shown} 处匹配 · ${files} 个文件`,
    noResults: "无结果",
    webNoResults: "未找到结果",
    http: "HTTP",
    contentTruncated: "内容已截断",
    sourcesTruncated: "来源列表已截断",
    window: (shown, total) => `显示 ${shown} / ${total} 行`,
    create: "新建",
    update: "更新",
  },
};

/** The block copy for the locale in force right now. */
export function blockCopy(): BlockCopy {
  return BLOCK_COPY[currentLocale()];
}

/** Every locale's block copy, so the harness can assert the tables line up. */
export function allBlockCopy(): Record<"en" | "zh-CN", BlockCopy> {
  return BLOCK_COPY;
}

/* -------------------------------------------------------------------------- */
/* Reading DSH's presentation meta                                            */
/* -------------------------------------------------------------------------- */

type ToolDetail = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `metadata` key DSH's raw result meta travels under.
 *
 * Mirrors `PRESENTATION_META_KEY` in `server/timeline.ts`. It cannot be imported
 * from there: this module is compiled for plain `node` (the offline harness) and
 * bundled for React Native, and the server half is a different build.
 * `harness/tool-call-check.cjs` reads both sources and asserts the two literals
 * are equal, so a rename on one side cannot silently orphan the other.
 *
 * It is **not** on `detail`: the plugin subprocess runs every event through
 * `ProviderEventSchema.parse`, whose `toolCallDetailSchema` members are all
 * `.strip()`, so an unknown `detail.meta` is deleted before the client sees it.
 * `metadata` is a `jsonObjectSchema` and survives the parse.
 */
const PRESENTATION_META_KEY = "presentationMeta";

/**
 * DSH's raw `presentationMeta`, off the item's own `metadata`.
 *
 * The server keeps it verbatim; a shape it could not match still arrives here,
 * and anything that fails a field check below makes that parser return null,
 * which puts the row back on its plain-text rendering.
 */
function metaOf(metadata: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta = metadata[PRESENTATION_META_KEY];
  return isRecord(meta) ? meta : undefined;
}

function numberField(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** `grep`'s `meta.files`, or null for anything that is not the documented shape. */
function parseMatchFiles(raw: unknown): SearchFile[] | null {
  if (!Array.isArray(raw)) return null;
  const files: SearchFile[] = [];
  for (const file of raw) {
    if (!isRecord(file) || typeof file.path !== "string" || !Array.isArray(file.matches)) return null;
    const matches: SearchMatch[] = [];
    for (const match of file.matches) {
      if (!isRecord(match)) return null;
      const lineNumber = numberField(match, "lineNumber");
      if (lineNumber === null || typeof match.line !== "string") return null;
      matches.push({ lineNumber, line: match.line });
    }
    files.push({ path: file.path, matches, count: matches.length });
  }
  return files;
}

/** The plain-text form of a search card, byte-for-byte DSH's `copyText`. */
function searchCopyText(data: {
  shape: "matches" | "paths";
  files: SearchFile[];
  paths: string[];
}): string {
  if (data.shape === "paths") return data.paths.join("\n");
  return data.files
    .map((file) => [file.path, ...file.matches.map((match) => `${match.lineNumber}: ${match.line}`)].join("\n"))
    .join("\n\n");
}

function parseSearch(meta: Record<string, unknown>): SearchBlockData | null {
  const total = numberField(meta, "total");
  if (total === null) return null;
  const truncated = meta.truncated === true;
  if (meta.shape === "matches") {
    const files = parseMatchFiles(meta.files);
    if (files === null) return null;
    const shown = files.reduce((sum, file) => sum + file.count, 0);
    return { shape: "matches", files, paths: [], shown, total, truncated, text: searchCopyText({ shape: "matches", files, paths: [] }) };
  }
  if (meta.shape === "paths") {
    if (!Array.isArray(meta.paths) || !meta.paths.every((path) => typeof path === "string")) return null;
    const paths = [...(meta.paths as string[])];
    return { shape: "paths", files: [], paths, shown: paths.length, total, truncated, text: searchCopyText({ shape: "paths", files: [], paths }) };
  }
  return null;
}

function searchResultText(detail: ToolDetail): string {
  const lines = [str(detail, "content")];
  if (Array.isArray(detail.filePaths)) {
    for (const path of detail.filePaths) if (typeof path === "string") lines.push(path);
  }
  if (Array.isArray(detail.webResults)) {
    for (const hit of detail.webResults) {
      if (isRecord(hit)) lines.push(str(hit, "title"), str(hit, "url"));
    }
  }
  if (Array.isArray(detail.annotations)) {
    for (const note of detail.annotations) if (typeof note === "string") lines.push(note);
  }
  return lines.filter(line => line !== "").join("\n");
}

function parseRead(detail: ToolDetail, meta: Record<string, unknown>): ReadBlockData | null {
  if (!Array.isArray(meta.lines)) return null;
  const totalLines = numberField(meta, "totalLines");
  if (totalLines === null) return null;
  const lines: Array<{ number: number; text: string }> = [];
  for (const line of meta.lines) {
    if (!isRecord(line)) return null;
    const number = numberField(line, "number");
    if (number === null || typeof line.text !== "string") return null;
    lines.push({ number, text: line.text });
  }
  const path = typeof meta.path === "string" && meta.path !== "" ? meta.path : str(detail, "filePath");
  const lang = typeof meta.lang === "string" ? meta.lang : "";
  return { path, lang, lines, totalLines, text: lines.map((line) => line.text).join("\n") };
}

function parseWeb(
  meta: Record<string, unknown>,
  shape: "search" | "fetch",
  detail?: ToolDetail,
): WebBlockData | null {
  const truncated = meta.truncated === true;
  if (shape === "fetch") {
    if (typeof meta.url !== "string") return null;
    const statusCode = numberField(meta, "statusCode");
    if (statusCode === null) return null;
    return {
      shape,
      sources: [],
      answer: detail !== undefined ? str(detail, "result") : "",
      url: meta.url,
      statusCode,
      truncated,
    };
  }
  if (!Array.isArray(meta.sources)) return null;
  const sources: WebSource[] = [];
  for (const source of meta.sources) {
    if (!isRecord(source) || typeof source.url !== "string") return null;
    const title = typeof source.title === "string" ? source.title : "";
    sources.push({
      url: source.url,
      title,
      label: linkLabel(source.url, title),
      snippet: typeof source.snippet === "string" ? source.snippet : "",
      publishedAt: typeof source.publishedAt === "string" ? source.publishedAt : "",
    });
  }
  return {
    shape,
    sources,
    answer: typeof meta.answer === "string" ? meta.answer : "",
    url: "",
    statusCode: null,
    truncated,
  };
}

function ownGet(record: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function parseSearchFromDetail(detail: ToolDetail): SearchBlockData | null {
  const content = str(detail, "content");
  if (content !== "") {
    const fileMap = new Map<string, SearchMatch[]>();
    const order: string[] = [];
    let matchedLines = 0;
    const rawLines = content.split(/\r?\n/u).filter((line) => line.trim() !== "");
    for (const rawLine of rawLines) {
      const m = /^((?:[A-Za-z]:)?[^:\n]+):(\d+):(.*)$/u.exec(rawLine);
      if (m === null) continue;
      const filePath = m[1]!.trim();
      const lineNumber = Number.parseInt(m[2]!, 10);
      if (!filePath || !Number.isSafeInteger(lineNumber) || lineNumber <= 0) continue;
      let list = fileMap.get(filePath);
      if (list === undefined) {
        list = [];
        fileMap.set(filePath, list);
        order.push(filePath);
      }
      list.push({ lineNumber, line: m[3]! });
      matchedLines += 1;
    }
    // Require every non-empty line to parse cleanly so mixed context or diagnostic
    // lines are never silently dropped from display or copy output.
    if (matchedLines > 0 && matchedLines === rawLines.length) {
      const files: SearchFile[] = order.map((filePath) => {
        const matches = fileMap.get(filePath)!;
        return { path: filePath, matches, count: matches.length };
      });
      const numMatches = numberField(detail, "numMatches");
      const total = numMatches !== null && numMatches >= matchedLines ? numMatches : matchedLines;
      const truncated = detail.truncated === true || total > matchedLines;
      return {
        shape: "matches",
        files,
        paths: [],
        shown: matchedLines,
        total,
        truncated,
        text: searchCopyText({ shape: "matches", files, paths: [] }),
      };
    }
    // Non-empty content did not parse cleanly as `file:line:text` (e.g. mixed
    // context lines): return null so `searchResultText(detail)` preserves the
    // full body instead of hiding it behind a paths-only card.
    return null;
  }
  if (Array.isArray(detail.filePaths)) {
    const paths = detail.filePaths.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
    if (paths.length > 0) {
      const numFiles = numberField(detail, "numFiles");
      const total = numFiles !== null && numFiles >= paths.length ? numFiles : paths.length;
      const truncated = detail.truncated === true || total > paths.length;
      return {
        shape: "paths",
        files: [],
        paths,
        shown: paths.length,
        total,
        truncated,
        text: searchCopyText({ shape: "paths", files: [], paths }),
      };
    }
  }
  return null;
}

function parseWebFromDetail(detail: ToolDetail, shape: "search" | "fetch"): WebBlockData | null {
  if (shape === "fetch") {
    const url = str(detail, "url");
    const statusCode = numberField(detail, "code");
    if (url === "" || statusCode === null) return null;
    return {
      shape: "fetch",
      sources: [],
      answer: str(detail, "result"),
      url,
      statusCode,
      truncated: detail.truncated === true,
    };
  }
  if (!Array.isArray(detail.webResults) || detail.webResults.length === 0) return null;
  const sources: WebSource[] = [];
  for (const hit of detail.webResults) {
    if (!isRecord(hit) || typeof hit.url !== "string" || hit.url.trim() === "") continue;
    const url = hit.url.trim();
    const title = typeof hit.title === "string" ? hit.title.trim() : "";
    sources.push({
      url,
      title,
      label: linkLabel(url, title),
      snippet: typeof hit.snippet === "string" ? hit.snippet : "",
      publishedAt: typeof hit.publishedAt === "string" ? hit.publishedAt : "",
    });
  }
  if (sources.length === 0) return null;
  const contentText = str(detail, "content").trim();
  const annotations = Array.isArray(detail.annotations)
    ? detail.annotations.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
  const answerParts = [contentText, ...annotations].filter((part) => part !== "");
  return {
    shape: "search",
    sources,
    answer: answerParts.join("\n"),
    url: "",
    statusCode: null,
    truncated: detail.truncated === true,
  };
}

/**
 * Build a `ReadBlockData` from a windowed Paseo `read` detail (when `offset` or
 * `limit` is present without DSH `presentationMeta`) so line numbers start at
 * the actual offset instead of 1, using `totalLines = 0` for unknown file length.
 */
function parseReadFromDetail(detail: ToolDetail): ReadBlockData | null {
  const offset = numberField(detail, "offset");
  const limit = numberField(detail, "limit");
  if (offset === null && limit === null) return null;
  const content = str(detail, "content");
  if (content === "") return null;
  const rawLines = contentLines(content);
  if (rawLines.length === 0) return null;
  const startLine = offset !== null ? Math.max(1, Math.floor(offset)) : 1;
  const lines = rawLines.map((text, index) => ({ number: startLine + index, text }));
  return {
    path: str(detail, "filePath"),
    lang: "",
    lines,
    totalLines: 0,
    text: content,
  };
}

const WRITE_TOOL_KEYS = new Set([
  "write",
  "write_file",
  "write_to_file",
  "create_file",
  "file_write",
  "save_file",
]);

/** Whether a tool wire name (including namespaced & host-prefixed forms) represents a whole-file write. */
export function isWriteToolName(name: string): boolean {
  const unwrapped = unwrapInternalNamespace(name) ?? name;
  if (WRITE_TOOL_KEYS.has(canonicalToolKey(unwrapped))) return true;
  const hostPrefixed = parseHostPrefixedTool(unwrapped);
  return hostPrefixed !== undefined && WRITE_TOOL_KEYS.has(canonicalToolKey(hostPrefixed.baseName));
}

/**
 * Derive a `ReadBlockData` view model from standard Paseo `read` tool rows
 * (Codex/Claude/Antigravity) that do not carry DSH's `presentationMeta`.
 */
export function fallbackReadBlock(
  data: Pick<ToolCallData, "kind" | "read" | "headline" | "summary" | "body">,
): ReadBlockData | null {
  if (data.read !== null || data.kind !== "read" || data.body === "") return null;
  const rawLines = contentLines(data.body);
  if (rawLines.length === 0) return null;
  const lines = rawLines.map((text, index) => ({ number: index + 1, text }));
  const path = data.headline || data.summary;
  return {
    path,
    lang: "",
    lines,
    totalLines: lines.length,
    text: data.body,
  };
}

/**
 * Derive a `DiffBlockData` view model from standard Paseo `edit`/`write` rows
 * (Codex `apply_patch`, Claude `Edit`/`Write`) that carry unified diff or raw
 * write content without DSH's `presentationMeta`.
 */
export function fallbackDiffBlock(
  data: Pick<ToolCallData, "kind" | "diff" | "diffBlock" | "headline" | "summary" | "body" | "name">,
): DiffBlockData | null {
  if (data.diffBlock !== null || !data.diff || data.body === "") return null;
  const rawPath = data.headline || data.summary;
  const isWrite = isWriteToolName(data.name);
  const lines = contentLines(data.body);
  if (lines.length === 0) return null;

  // For `Write` tools, always render verbatim file contents as additions so
  // Markdown lists (`- item`), YAML frontmatter (`---`), or code lines starting
  // with `+`/`-` are never misparsed as unified diff deletions or stripped.
  if (isWrite) {
    const rows: DiffRow[] = [
      { kind: "hunk", text: `@@ -0,0 +1,${lines.length} @@` },
      ...lines.map((text): DiffRow => ({ kind: "add", text })),
    ];
    return {
      rows,
      body: data.body,
      copyText: data.body,
      operation: "",
      path: rawPath,
    };
  }

  const isSynthesizedPair =
    !lines.some((line) => line.startsWith("diff --git ") || line.startsWith("@@") || line.startsWith("--- ")) &&
    lines.every((line) => line.startsWith("- ") || line.startsWith("+ "));

  const rows: DiffRow[] = [];
  const filePaths: string[] = [];
  let remOld = 0;
  let remNew = 0;
  let inHunk = false;
  let pendingOldPath = "";
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      remOld = 0;
      remNew = 0;
      pendingOldPath = "";
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const nextPath = m ? m[2] : line.slice("diff --git ".length).trim();
      if (nextPath) {
        filePaths.push(nextPath);
        rows.push({ kind: "path", text: nextPath });
      }
      continue;
    }
    const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (hunkMatch !== null || line.startsWith("@@")) {
      inHunk = true;
      pendingOldPath = "";
      remOld = hunkMatch !== null ? (hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10)) : Number.POSITIVE_INFINITY;
      remNew = hunkMatch !== null ? (hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10)) : Number.POSITIVE_INFINITY;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("--- ")) {
        const oldHdr = line.slice(4).split("\t")[0]?.trim() ?? "";
        const cleanedOld = oldHdr.replace(/^a\//, "");
        pendingOldPath = cleanedOld !== "" && cleanedOld !== "/dev/null" ? cleanedOld : "";
        continue;
      }
      if (line.startsWith("+++ ")) {
        const hdrPath = line.slice(4).split("\t")[0]?.trim() ?? "";
        const cleanedNew = hdrPath.replace(/^b\//, "");
        const resolvedHdr = cleanedNew !== "" && cleanedNew !== "/dev/null" ? cleanedNew : pendingOldPath;
        pendingOldPath = "";
        if (resolvedHdr !== "" && filePaths[filePaths.length - 1] !== resolvedHdr) {
          filePaths.push(resolvedHdr);
          rows.push({ kind: "path", text: resolvedHdr });
        }
        continue;
      }
      if (
        line.startsWith("index ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode")
      ) {
        continue;
      }
    }
    if (line.startsWith("\\ ")) {
      rows.push({ kind: "context", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", text: isSynthesizedPair ? line.slice(2) : line.slice(1) });
      if (inHunk && Number.isFinite(remNew)) {
        remNew = Math.max(0, remNew - 1);
        if (remOld === 0 && remNew === 0) inHunk = false;
      }
      continue;
    }
    if (line.startsWith("-")) {
      rows.push({ kind: "del", text: isSynthesizedPair ? line.slice(2) : line.slice(1) });
      if (inHunk && Number.isFinite(remOld)) {
        remOld = Math.max(0, remOld - 1);
        if (remOld === 0 && remNew === 0) inHunk = false;
      }
      continue;
    }
    if (line.startsWith(" ")) {
      rows.push({ kind: "context", text: line.slice(1) });
      if (inHunk) {
        if (Number.isFinite(remOld)) remOld = Math.max(0, remOld - 1);
        if (Number.isFinite(remNew)) remNew = Math.max(0, remNew - 1);
        if (remOld === 0 && remNew === 0) inHunk = false;
      }
      continue;
    }
    rows.push({ kind: "context", text: line });
    if (inHunk) {
      if (Number.isFinite(remOld)) remOld = Math.max(0, remOld - 1);
      if (Number.isFinite(remNew)) remNew = Math.max(0, remNew - 1);
      if (remOld === 0 && remNew === 0) inHunk = false;
    }
  }
  if (rows.length === 0) return null;
  // Drop redundant single-file path row because CardHead already renders `data.path`.
  const distinctPaths = new Set(filePaths);
  const cleanedRows =
    distinctPaths.size === 1 ? rows.filter((row) => row.kind !== "path") : rows;
  if (cleanedRows.length === 0) return null;
  return {
    rows: cleanedRows,
    body: data.body,
    copyText: data.body,
    operation: "",
    path: rawPath || filePaths[0] || "",
  };
}

/**
 * Extract a concise `# <summary>` header line from a multi-line shell command
 * (used by Codex global rule conventions when the tool schema has no summary field).
 */
export function extractShellCommentSummary(
  command: string,
): { summary: string; command: string } | undefined {
  const nlIdx = command.indexOf("\n");
  if (nlIdx < 0) return undefined;
  const firstLine = command.slice(0, nlIdx).trim();
  const rest = command.slice(nlIdx + 1).replace(/^\r?\n+/u, "");
  if (rest.trim() === "") return undefined;
  if (!firstLine.startsWith("#") || firstLine.startsWith("#!")) return undefined;
  const body = firstLine.replace(/^#+\s*/u, "").trim();
  if (body === "" || body.length > 80) return undefined;
  if (/^(?:shellcheck|-\*-|coding[:=]|pragma\b|region\b|endregion\b|eslint|ts-|biome)/i.test(body)) {
    return undefined;
  }
  return { summary: body, command: rest };
}

function shortPathToken(raw: string): string {
  const cleaned = raw.replace(/^['"]|['"]$/gu, "").trim();
  if (cleaned === "") return "";
  const parts = cleaned.split(/[\\/]/u).filter(Boolean);
  return parts.length === 0 ? cleaned : parts[parts.length - 1]!;
}

const SAFE_PIPE_FILTER_CMDS = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "head",
  "tail",
  "awk",
  "cut",
  "sort",
  "uniq",
  "wc",
  "tr",
  "jq",
  "nl",
  "cat",
  "fmt",
  "column",
  "fold",
  "rev",
]);

function stripBenignStderrRedirects(segment: string): string {
  return segment
    .replace(/(?:^|\s)2>&1(?=\s|[|;&]|$)/g, " ")
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|[|;&]|$)/g, " ")
    .trim();
}

/**
 * Quote-aware scanner that splits a single-line shell command into `;`/`&&`
 * statements and rejects unsafe metacharacters (redirections other than benign
 * `2>&1`/`2>/dev/null`, background `&`, `||`, command substitution, unclosed quotes).
 */
function splitSafeStatements(singleLine: string): string[] | null {
  const sanitized = stripBenignStderrRedirects(singleLine);
  const statements: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < sanitized.length) {
    const ch = sanitized[i]!;
    const next = sanitized[i + 1] ?? "";
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next !== "") {
        current += ch + next;
        i += 2;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) return null;
      current += ch;
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && next !== "") {
      current += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(") || ch === "<" || ch === ">") {
      return null;
    }
    if (ch === "&") {
      if (next === "&") {
        const piece = current.trim();
        if (piece !== "") statements.push(piece);
        current = "";
        i += 2;
        continue;
      }
      // Single `&` (backgrounding or `&>`) is never classified as safe.
      return null;
    }
    if (ch === "|" && (next === "|" || next === "&")) {
      return null;
    }
    if (ch === ";") {
      const piece = current.trim();
      if (piece !== "") statements.push(piece);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (quote !== null) return null;
  const tail = current.trim();
  if (tail !== "") statements.push(tail);
  return statements;
}

function splitUnquotedPipes(statement: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    const next = statement[i + 1] ?? "";
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next !== "") {
        current += ch + next;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && next !== "") {
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "|") {
      const piece = current.trim();
      if (piece === "") return null;
      segments.push(piece);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail === "") return null;
  segments.push(tail);
  return segments;
}

function isPureAssignmentOrCd(statement: string): boolean {
  if (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`]+)$/.test(statement)) {
    return true;
  }
  if (/^cd(?:\s+(?:"[^"]*"|'[^']*'|[^\s"'`]+))?$/.test(statement)) {
    return true;
  }
  return false;
}

function isSafeReadOnlyPipeFilter(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/u).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx += 1;
  const cmd = tokens[idx];
  if (!cmd) return false;
  const rest = tokens.slice(idx + 1);
  if (cmd === "sed") {
    return !rest.some(
      (tok) =>
        tok === "-i" ||
        tok === "--in-place" ||
        tok.startsWith("--in-place=") ||
        /^-[A-Za-z]*i/.test(tok),
    );
  }
  if (cmd === "awk") {
    if (/\bsystem\s*\(|[>|]/i.test(segment)) return false;
    return true;
  }
  return SAFE_PIPE_FILTER_CMDS.has(cmd);
}

/**
 * Zero-cost rule-based fallback summary for simple shell commands that lack a
 * native `description`, `toolSummary`, or leading `# <summary>` comment.
 * Allows leading `VAR=...` / `cd <dir>` setup statements and strictly read-only
 * output-filter pipelines (e.g. `docker logs foo 2>&1 | grep ...`), while
 * bailing out (`""`) on multi-command scripts, redirections, background `&`,
 * heredocs, or mutating pipe targets so potentially destructive commands are
 * never mislabeled as read-only.
 */
export function inferShellCommandSummary(
  command: string,
  locale: Locale = currentLocale(),
): string {
  const trimmed = command.trim();
  if (trimmed === "") return "";
  const isZh = locale === "zh-CN";
  const nonCommentLines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  // Multi-line scripts or heredocs stay verbatim so complex logic isn't oversimplified.
  if (nonCommentLines.length !== 1) return "";
  const singleLine = nonCommentLines[0]!;
  const statements = splitSafeStatements(singleLine);
  if (statements === null || statements.length === 0) return "";
  let stmtIdx = 0;
  while (stmtIdx < statements.length - 1 && isPureAssignmentOrCd(statements[stmtIdx]!)) {
    stmtIdx += 1;
  }
  if (statements.length - stmtIdx !== 1) return "";
  const primaryStatement = statements[stmtIdx]!;
  const pipeSegments = splitUnquotedPipes(primaryStatement);
  if (pipeSegments === null || pipeSegments.length === 0) return "";
  for (let i = 1; i < pipeSegments.length; i += 1) {
    if (!isSafeReadOnlyPipeFilter(pipeSegments[i]!)) return "";
  }
  const head = pipeSegments[0]!.trim();
  if (head === "") return "";
  // Strip leading env assignments (`FOO=bar cmd ...`).
  const tokens = head.split(/\s+/u).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx += 1;
  const cmd = tokens[idx];
  if (!cmd) return "";
  const rest = tokens.slice(idx + 1);
  const nonFlagArgs = rest.filter((tok) => !tok.startsWith("-"));
  const lastArg = nonFlagArgs.length > 0 ? shortPathToken(nonFlagArgs[nonFlagArgs.length - 1]!) : "";

  if (cmd === "rg" || cmd === "grep" || cmd === "ag" || cmd === "ack") {
    return isZh ? (lastArg ? `搜索内容 · ${lastArg}` : "搜索内容") : (lastArg ? `Search · ${lastArg}` : "Search");
  }
  if (cmd === "sed") {
    // In-place `sed -i` / `-Ei` / `--in-place` modifies files — never label as read-only view.
    if (
      rest.some(
        (tok) =>
          tok === "-i" ||
          tok === "--in-place" ||
          tok.startsWith("--in-place=") ||
          /^-[A-Za-z]*i/.test(tok),
      )
    ) {
      return isZh ? (lastArg ? `替换文件内容 · ${lastArg}` : "替换文件内容") : "Edit file in place";
    }
    return isZh ? (lastArg ? `查看文件 · ${lastArg}` : "查看文件") : (lastArg ? `View · ${lastArg}` : "View file");
  }
  if (cmd === "cat" || cmd === "head" || cmd === "tail" || cmd === "nl" || cmd === "bat") {
    return isZh ? (lastArg ? `查看文件 · ${lastArg}` : "查看文件") : (lastArg ? `View · ${lastArg}` : "View file");
  }
  if (cmd === "ls" || cmd === "tree") {
    return isZh ? (lastArg ? `列出目录 · ${lastArg}` : "列出目录") : (lastArg ? `List · ${lastArg}` : "List directory");
  }
  if (cmd === "find" || cmd === "fd") {
    if (rest.some((tok) => tok === "-delete" || tok === "-exec")) return "";
    return isZh ? "查找文件" : "Find files";
  }
  if (cmd === "git") {
    // Skip global options that take a value (`-C <dir>`, `-c <k=v>`, `--git-dir <p>`).
    let gi = 0;
    while (gi < rest.length && rest[gi]!.startsWith("-")) {
      const flag = rest[gi]!;
      gi += flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
    }
    const sub = rest[gi] ?? "";
    const subArgs = rest.slice(gi + 1);
    if (sub === "branch") {
      // Strict read-only allowlist for `git branch`: only pure listing/query
      // flags are labeled "查看 Git 分支"; branch creation (`git branch feat`),
      // force-move (`-f`), deletion (`-D`), or `--set-upstream-to=...` stay verbatim.
      const readOnlyBranchFlags = new Set([
        "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
        "-l", "--list", "--show-current", "--merged", "--no-merged",
        "--contains", "--no-contains", "--points-at", "--color", "--no-color",
        "--column", "--no-column", "--no-abbrev", "-i", "--ignore-case",
      ]);
      const readOnlyBranchPrefixes = [
        "--sort=", "--format=", "--color=", "--column=", "--abbrev=",
        "--merged=", "--no-merged=", "--contains=", "--no-contains=", "--points-at=",
      ];
      let hasExplicitList = false;
      for (const arg of subArgs) {
        if (arg === "-l" || arg === "--list") {
          hasExplicitList = true;
          continue;
        }
        if (arg.startsWith("-")) {
          if (
            !readOnlyBranchFlags.has(arg) &&
            !readOnlyBranchPrefixes.some((p) => arg.startsWith(p))
          ) {
            return "";
          }
        } else if (!hasExplicitList) {
          // Positional arg without `--list` creates or modifies a branch.
          return "";
        }
      }
    }
    const gitMap: Record<string, [string, string]> = {
      status: ["查看 Git 状态", "Git status"],
      diff: ["查看 Git 差异", "Git diff"],
      log: ["查看提交历史", "Git log"],
      show: ["查看提交详情", "Git show"],
      branch: ["查看 Git 分支", "Git branch"],
      commit: ["提交代码", "Git commit"],
      pull: ["拉取代码", "Git pull"],
      fetch: ["获取远程更新", "Git fetch"],
      push: ["推送代码", "Git push"],
      checkout: ["切换分支或文件", "Git checkout"],
      switch: ["切换分支", "Git switch"],
      add: ["暂存改动", "Git add"],
    };
    const hit = Object.prototype.hasOwnProperty.call(gitMap, sub) ? gitMap[sub] : undefined;
    if (hit) return isZh ? hit[0] : hit[1];
    return isZh ? "执行 Git 命令" : "Run git";
  }
  if (cmd === "pytest" || cmd === "vitest" || cmd === "jest") {
    return isZh ? "运行测试" : "Run tests";
  }
  if (cmd === "tsc") {
    return isZh ? "类型检查" : "Type check";
  }
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "bun") {
    let ni = 0;
    while (ni < rest.length && rest[ni]!.startsWith("-")) {
      const flag = rest[ni]!;
      ni += flag === "--prefix" || flag === "-C" || flag === "--cwd" ? 2 : 1;
    }
    const sub = rest[ni] ?? "";
    const arg = rest[ni + 1] ?? "";
    if (sub === "test" || (sub === "run" && /test/i.test(arg))) return isZh ? "运行测试" : "Run tests";
    if (sub === "run" && /build/i.test(arg)) return isZh ? "构建项目" : "Build project";
    if (sub === "run" && /typecheck|check|lint/i.test(arg)) return isZh ? "代码检查" : "Run checks";
    if (sub === "install" || sub === "ci" || sub === "add") return isZh ? "安装依赖" : "Install dependencies";
  }
  if (cmd === "cargo" || cmd === "go") {
    const sub = rest[0] ?? "";
    if (sub === "test") return isZh ? "运行测试" : "Run tests";
    if (sub === "build" || sub === "check") return isZh ? "编译检查" : "Build check";
  }
  if (cmd === "node" || cmd === "python" || cmd === "python3" || cmd === "tsx") {
    if (rest.includes("--test")) return isZh ? "运行测试" : "Run tests";
    if (rest.includes("--check")) return isZh ? "语法检查" : "Syntax check";
    const mIdx = rest.indexOf("-m");
    if (mIdx >= 0 && /^(?:pytest|unittest)$/i.test(rest[mIdx + 1] ?? "")) {
      return isZh ? "运行测试" : "Run tests";
    }
    const script = nonFlagArgs.find((a) => /\.(?:m?js|cjs|ts|py)$/i.test(a));
    if (script) {
      const name = shortPathToken(script);
      return isZh ? `运行脚本 · ${name}` : `Run ${name}`;
    }
    return isZh ? "运行脚本" : "Run script";
  }
  if (cmd === "curl" || cmd === "wget") {
    return isZh ? "发起网络请求" : "HTTP request";
  }
  if (cmd === "docker" || cmd === "systemctl") {
    const sub = rest.find((tok) => !tok.startsWith("-")) ?? "";
    if (/^(?:ps|status|logs|inspect|images|info|version|list-units|is-active)$/i.test(sub)) {
      return isZh ? "检查服务与进程" : "Inspect service";
    }
    return "";
  }
  if (cmd === "ps" || cmd === "ss" || cmd === "lsof" || cmd === "netstat") {
    return isZh ? "检查服务与进程" : "Inspect service";
  }
  if (cmd === "mkdir") {
    return isZh ? (lastArg ? `创建目录 · ${lastArg}` : "创建目录") : (lastArg ? `Create dir · ${lastArg}` : "Create directory");
  }
  if (cmd === "rm" || cmd === "rmdir") {
    return isZh ? (lastArg ? `删除文件 · ${lastArg}` : "删除文件") : (lastArg ? `Remove · ${lastArg}` : "Remove files");
  }
  if (cmd === "cp" || cmd === "mv" || cmd === "chmod" || cmd === "chown" || cmd === "touch") {
    const map: Record<string, [string, string]> = {
      cp: ["复制文件", "Copy files"],
      mv: ["移动文件", "Move files"],
      chmod: ["修改文件权限", "Change permissions"],
      chown: ["修改文件归属", "Change ownership"],
      touch: ["创建或更新文件", "Touch file"],
    };
    const hit = map[cmd]!;
    return isZh ? (lastArg ? `${hit[0]} · ${lastArg}` : hit[0]) : (lastArg ? `${hit[1]} · ${lastArg}` : hit[1]);
  }
  if (cmd === "which" || cmd === "whereis" || cmd === "type") {
    return isZh ? (lastArg ? `查找命令 · ${lastArg}` : "查找命令路径") : "Locate command";
  }
  if (cmd === "pwd" || cmd === "env" || cmd === "uname" || cmd === "uptime" || cmd === "df" || cmd === "du" || cmd === "free") {
    return isZh ? "查看系统环境" : "Check environment";
  }
  if (cmd === "wc" || cmd === "jq" || cmd === "awk" || cmd === "sort" || cmd === "uniq" || cmd === "cut") {
    return isZh ? (lastArg ? `统计分析 · ${lastArg}` : "统计分析输出") : "Analyze output";
  }
  if (cmd === "ping" || cmd === "dig" || cmd === "nslookup" || cmd === "ip") {
    return isZh ? "检查网络状态" : "Check network";
  }
  if (cmd === "ssh" || cmd === "scp" || cmd === "rsync") {
    return isZh ? "远程连接或同步" : "Remote sync";
  }
  if (cmd === "tar" || cmd === "zip" || cmd === "unzip") {
    return isZh ? "打包或解压文件" : "Archive files";
  }
  if (cmd === "sleep") {
    return isZh ? "等待定时延迟" : "Wait";
  }
  if (cmd === "gh") {
    return isZh ? "执行 GitHub CLI" : "Run GitHub CLI";
  }
  if (cmd === "paseo" || cmd === "codex" || cmd === "claude" || cmd === "dsh" || cmd === "agy") {
    const sub = rest.find((tok) => !tok.startsWith("-")) ?? "";
    return isZh ? (sub ? `调用 ${cmd} ${sub}` : `调用 ${cmd}`) : `Run ${cmd}`;
  }
  return "";
}

/**
 * DSH's `linkLabel`: the title, else the hostname, else the URL as given.
 *
 * A hand-rolled hostname rather than `new URL(...)`: the data layer is compiled
 * for plain `node` (the offline harness) *and* bundled for React Native, where
 * `URL` availability depends on the host's polyfills. A URL this cannot take
 * apart keeps its full text, which is what DSH does too.
 */
export function linkLabel(url: string, title: string): string {
  if (title !== "") return title;
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
  if (match === null) return url;
  const authority = match[1].replace(/^[^@]*@/, "");
  const host = authority.replace(/:\d+$/, "");
  return host === "" ? url : host;
}

/* -------------------------------------------------------------------------- */
/* Turning `meta.diffs` into hunks                                            */
/* -------------------------------------------------------------------------- */

/**
 * Context lines DSH keeps around a change (`structuredPatch(..., {context: 3})`).
 */
export const DIFF_CONTEXT_LINES = 3;
/**
 * The edit-graph budget, mirroring DSH's `MAX_DIFF_EDIT_LENGTH`.
 *
 * DSH asks the `diff` package for a patch with `maxEditLength: 256` and falls
 * back to "every old line removed, every new line added" when the search would
 * cost more than that. This is a cell budget for the same reason: a whole-file
 * rewrite must not turn into an unbounded LCS table.
 */
export const MAX_DIFF_CELLS = 250_000;

/**
 * A side's content lines, with DSH's terminator rule.
 *
 * Empty text is zero lines (a create has no `oldText` side), and one trailing
 * newline terminates the last line rather than opening an empty one. An interior
 * blank line survives.
 */
export function contentLines(text: string): string[] {
  if (text === "") return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

interface DiffOp {
  readonly kind: "context" | "del" | "add";
  readonly text: string;
}

/** Every old line removed, then every new line added (DSH's fallback patch). */
function replaceAll(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  return [
    ...oldLines.map((text): DiffOp => ({ kind: "del", text })),
    ...newLines.map((text): DiffOp => ({ kind: "add", text })),
  ];
}

/** A minimal line edit script over the two middles, or null past the budget. */
function lcsOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] | null {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0) return newLines.map((text): DiffOp => ({ kind: "add", text }));
  if (m === 0) return oldLines.map((text): DiffOp => ({ kind: "del", text }));
  if (n * m > MAX_DIFF_CELLS) return null;
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        oldLines[i] === newLines[j]
          ? table[(i + 1) * width + (j + 1)] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: "context", text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      ops.push({ kind: "del", text: oldLines[i] });
      i += 1;
    } else {
      ops.push({ kind: "add", text: newLines[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", text: oldLines[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", text: newLines[j] });
    j += 1;
  }
  return ops;
}

/**
 * A line-level edit script for one hunk pair, with common prefix/suffix trimming.
 *
 * Trimming first is what keeps the LCS table small on the common case (DSH hands
 * over the changed fragment, not the whole file), and it is also what preserves
 * the surrounding context lines.
 */
export function diffOps(oldText: string, newText: string): DiffOp[] {
  const oldLines = contentLines(oldText);
  const newLines = contentLines(newText);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const middle = lcsOps(oldMiddle, newMiddle) ?? replaceAll(oldMiddle, newMiddle);
  return [
    ...oldLines.slice(0, prefix).map((text): DiffOp => ({ kind: "context", text })),
    ...middle,
    ...oldLines.slice(oldLines.length - suffix).map((text): DiffOp => ({ kind: "context", text })),
  ];
}

/** One hunk of a diff: a slice of the op list plus its line numbers. */
interface DiffHunk {
  readonly ops: readonly DiffOp[];
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
}

/** `@@ -a,b +c,d @@`, with GNU's `,1` elision. */
function hunkHeader(hunk: DiffHunk): string {
  const range = (start: number, count: number): string =>
    count === 1 ? `${start}` : `${start},${count}`;
  return `@@ -${range(hunk.oldStart, hunk.oldCount)} +${range(hunk.newStart, hunk.newCount)} @@`;
}

/**
 * Group an edit script into `@@` hunks with at most `context` lines of context.
 *
 * Two change runs merge into one hunk when no more than `2 * context` equal
 * lines separate them — GNU diff's own merge rule, and what DSH's `diff`
 * dependency produces.
 */
export function diffHunks(ops: readonly DiffOp[], context: number = DIFF_CONTEXT_LINES): DiffHunk[] {
  const changes: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind !== "context") changes.push(index);
  });
  if (changes.length === 0) return [];
  const groups: Array<[number, number]> = [];
  let start = changes[0];
  let previous = changes[0];
  for (const index of changes.slice(1)) {
    if (index - previous <= 2 * context) {
      previous = index;
      continue;
    }
    groups.push([start, previous]);
    start = index;
    previous = index;
  }
  groups.push([start, previous]);

  const oldBefore = new Array<number>(ops.length + 1).fill(0);
  const newBefore = new Array<number>(ops.length + 1).fill(0);
  ops.forEach((op, index) => {
    oldBefore[index + 1] = oldBefore[index] + (op.kind === "add" ? 0 : 1);
    newBefore[index + 1] = newBefore[index] + (op.kind === "del" ? 0 : 1);
  });

  return groups.map(([first, last]) => {
    const from = Math.max(0, first - context);
    const to = Math.min(ops.length - 1, last + context);
    const oldCount = oldBefore[to + 1] - oldBefore[from];
    const newCount = newBefore[to + 1] - newBefore[from];
    return {
      ops: ops.slice(from, to + 1),
      oldStart: oldCount === 0 ? oldBefore[from] : oldBefore[from] + 1,
      oldCount,
      newStart: newCount === 0 ? newBefore[from] : newBefore[from] + 1,
      newCount,
    };
  });
}

/** A diff pair as DSH's `meta.diffs` sends it. */
interface MetaDiff {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

/**
 * One side of a diff pair as text, or `""` for a `null` side.
 *
 * DSH's `FileDiff.oldText` is `string | null` — a create has no old side — and
 * the server half normalizes `null` to `""` before it writes `meta.diffs`. This
 * accepts the raw `null` as well so a row stays readable when an older daemon or
 * a replayed reply still carries it; anything else is a malformed pair.
 */
function diffSide(value: unknown): string | null {
  if (value === null) return "";
  return typeof value === "string" ? value : null;
}

/** `meta.diffs`, or null when any entry is not the documented shape. */
function parseDiffs(raw: unknown): MetaDiff[] | null {
  if (!Array.isArray(raw)) return null;
  const diffs: MetaDiff[] = [];
  for (const diff of raw) {
    if (!isRecord(diff) || typeof diff.path !== "string") return null;
    // The server already folds `null` sides to `""`; this is tolerance for old
    // data / an older daemon's reply, not the primary contract.
    const oldText = diffSide(diff.oldText);
    const newText = diffSide(diff.newText);
    if (oldText === null || newText === null) return null;
    diffs.push({ path: diff.path, oldText, newText });
  }
  return diffs;
}

/**
 * Build the diff card from `meta.diffs`.
 *
 * A `write` with an empty `diffs` list is DSH's create (and its "successful
 * update with empty metadata" case): DSH then falls back to the argument-derived
 * whole-file diff, so the file's contents become the added side. Returns null
 * whenever the meta is missing or malformed, which puts the row back on the
 * plain-text body the row showed before this phase.
 */
function parseDiffBlock(
  detail: ToolDetail,
  metadata: ToolDetail,
  type: string,
): DiffBlockData | null {
  const meta = metaOf(metadata);
  if (meta === undefined) return null;
  // A stopped `apply_patch` carries failed/unknown/skipped diagnostics only in
  // `detail.output` (`DiffBlockView` suppresses `body`), so fall back to the
  // full output text instead of hiding the partial failure behind prior diffs.
  if (type === "unknown" && meta.stopped === true) return null;
  const diffs = parseDiffs(meta.diffs);
  if (diffs === null) return null;
  if (type === "write" && diffs.length === 0) {
    const content = str(detail, "content");
    if (content === "") return null;
    diffs.push({ path: str(detail, "filePath"), oldText: "", newText: content });
  }
  if (diffs.length === 0) return null;
  const isApplyPatch = type === "unknown" && typeof detail.input === "object" && detail.input !== null && "input" in detail.input;
  const distinctPaths = new Set(diffs.map((diff) => diff.path)).size;
  const rows: DiffRow[] = [];
  const lines: string[] = [];
  diffs.forEach((diff, index) => {
    if (index === 0) {
      // A single-file diff leaves the path to the card head (the preview's own
      // shape); once there are several, every group announces itself. A repeat
      // of the same path gets DSH's `⋯` instead, so two hunks of one file do
      // not read as two files.
      if (distinctPaths > 1) rows.push({ kind: "path", text: diff.path });
    } else if (diffs[index - 1].path === diff.path) {
      rows.push({ kind: "gap", text: "⋯" });
    } else {
      rows.push({ kind: "path", text: diff.path });
    }
    lines.push(`--- ${diff.path}`, `+++ ${diff.path}`);
    for (const hunk of diffHunks(diffOps(diff.oldText, diff.newText))) {
      // `apply_patch` diffs are bounded old/new fragments without file-start
      // line numbers; avoid misleading `@@ -1,N +1,M @@` absolute headers.
      const header = isApplyPatch ? "@@ ... @@" : hunkHeader(hunk);
      rows.push({ kind: "hunk", text: header });
      lines.push(header);
      for (const op of hunk.ops) {
        rows.push(op);
        const prefix = op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ";
        lines.push(prefix + op.text);
      }
    }
  });
  // DSH skips diffs for newly added files (`before: null`) and some move/delete
  // targets. Surface any patched files absent from `meta.diffs` alongside the
  // tool's output receipt so multi-file `apply_patch` never hides added/moved files.
  if (isApplyPatch) {
    const diffPathSet = new Set(diffs.map((diff) => diff.path));
    const missingPaths = applyPatchFiles(detail.input).filter((p) => !diffPathSet.has(p));
    if (missingPaths.length > 0) {
      if (distinctPaths === 1 && rows.length > 0 && rows[0].kind !== "path") {
        rows.unshift({ kind: "path", text: diffs[0].path });
      }
      for (const missingPath of missingPaths) {
        rows.push({ kind: "path", text: missingPath });
      }
      const outputReceipt = str(detail, "output").trim();
      if (outputReceipt !== "") {
        lines.push("", outputReceipt);
      }
    }
  }
  if (rows.length === 0) return null;
  const operation = meta.operation === "create" || meta.operation === "update" ? meta.operation : "";
  return {
    rows,
    body: lines.join("\n"),
    operation,
    path: diffs[0].path,
  };
}

/** Extract file paths from a Codex-style `apply_patch` input for row summaries. */
function applyPatchFiles(input: unknown): string[] {
  if (!isRecord(input) || typeof input.input !== "string") return [];
  const trimmed = input.input.trim();
  if (trimmed === "") return [];
  let lines = trimmed.split(/\r?\n/u);
  if (
    lines.length >= 4 &&
    (lines[0] === "<<EOF" || lines[0] === "<<'EOF'" || lines[0] === '<<"EOF"') &&
    lines[lines.length - 1].endsWith("EOF")
  ) {
    lines = lines.slice(1, -1);
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const value = raw.trim();
    if (value === "" || seen.has(value)) return;
    seen.add(value);
    paths.push(value);
  };
  let currentKind: "add" | "update" | "delete" | undefined;
  let expectingMove = false;
  for (const rawLine of lines) {
    const line = currentKind === "update" ? rawLine.trimEnd() : rawLine.trim();
    if (line === "*** End Patch") break;
    if (line.startsWith("*** Add File: ")) {
      currentKind = "add";
      expectingMove = false;
      add(line.slice(14));
    } else if (line.startsWith("*** Update File: ")) {
      currentKind = "update";
      expectingMove = true;
      add(line.slice(17));
    } else if (line.startsWith("*** Delete File: ")) {
      currentKind = "delete";
      expectingMove = false;
      add(line.slice(17));
    } else if (currentKind === "update" && expectingMove && line.startsWith("*** Move to: ")) {
      expectingMove = false;
      add(line.slice(13));
    } else if (
      currentKind === "update" &&
      (line === "@@" || line.startsWith("@@ ") || rawLine.startsWith(" ") || rawLine.startsWith("+") || rawLine.startsWith("-"))
    ) {
      expectingMove = false;
    }
  }
  return paths;
}

/** Compact one-line summary for an `apply_patch` call (`file.ts` or `file.ts (+2)`). */
function applyPatchSummary(input: unknown, fallbackPath = ""): string {
  const files = applyPatchFiles(input);
  if (files.length === 0) return fallbackPath;
  return files.length === 1 ? files[0] : `${files[0]} (+${String(files.length - 1)})`;
}

/**
 * Convert CamelCase / PascalCase tool names (e.g. Claude's `WebSearch`,
 * `AskUserQuestion`, `MultiEdit`) into lowercase `snake_case` table keys.
 */
export function canonicalToolKey(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** The block a detail type dispatches to, mirroring DSH's own order. */
function blockKind(type: string, toolName: string): ToolBlockKind {
  const canonical = canonicalToolKey(toolName);
  switch (type) {
    case "shell":
      // Antigravity's lazy MCP meta-tool (`call_mcp_tool`) arrives from ACP as a
      // `shell` detail (`command: "MCP Tool <name>"`), not a real shell command.
      return canonical === "call_mcp_tool" ? "generic" : "terminal";
    case "read":
      return "read";
    case "write":
    case "edit":
      return "diff";
    case "fetch":
      return "web";
    case "search":
      // `web_search` / `WebSearch` arrives as Paseo's `search` detail (it has a
      // query and results); DSH draws it with the same component as `web_fetch`.
      return canonical === "web_search" ? "web" : "search";
    default:
      // DSH 0.3.0 `apply_patch` arrives as `unknown` with structured `meta.diffs`.
      return canonical === "apply_patch" ? "diff" : "generic";
  }
}

/**
 * Upper bound for the plain-text body of a block that has no scroll region of
 * its own.
 *
 * Only the **legacy plain-text diff fallback** still uses it (see the return
 * statement below): that card draws one row per line and has neither a scroll
 * region nor a copy control, so an uncapped body would mount an unbounded row
 * tree. Every other body is rendered by a card that shows it whole inside a
 * capped window and copies the whole of it — DSH's `TerminalBlock` (224px) and
 * the generic code surface (`.bodyScroll`, 260px) — so capping those would hide
 * the tail and shorten what "copy" gives the user.
 */
const BODY_LIMIT = 6000;

/**
 * Icons for DSH's own tools, which arrive with an `unknown` detail.
 *
 * Without this every one of them fell through to the wrench — the same glyph
 * MCP tools get — so a goal update and an MCP call were indistinguishable.
 * Icons are language-independent, so this table stays here; the names next to it
 * live in `./locale`.
 */
const TOOL_NAME_ICONS: Record<string, string> = {
  // `run_code` is DSH's PTC transport. Its variant is `code`
  // (`TOOL_VARIANTS.run_code = "code"`), whose icon is
  // `IconCodeOutlineRegular`; without this entry the row fell to
  // `DETAIL_ICONS.unknown` and drew the MCP wrench.
  run_code: "Code",
  create_goal: "Target",
  get_goal: "Target",
  update_goal: "Target",
  // Not a tool DSH registers: the name of the row `server/activity-timeline.ts`
  // draws for one automatic goal round. It is a `plain_text` row with no protocol
  // icon key, so it borrows the tool's own glyph — the same Target as the goal
  // tools above, the goal state row and the composer's goal pill.
  goal_round: "Target",
  // The plugin's goal state row (`server/activity-timeline.ts`), same family.
  goal_state: "Target",
  read_image: "Image",
  todo_write: "ListChecks",
  ask_user_question: "MessageCircleQuestion",
  exit_plan_mode: "ClipboardCheck",
  subagent: "Bot",
  // A fork, not a spawn: the child inherits this conversation. DSH names the tool
  // itself in `standard.patch.yml` (`provider: fork`, `toolName: subagent_fork`)
  // and ships no row title for it, so the label below is ours.
  subagent_fork: "GitFork",
  list_agents: "Bot",
  send_message: "Bot",
  interrupt_agent: "Bot",
  list_subagent_models: "Bot",
  job_list: "Timer",
  job_output: "Timer",
  job_kill: "Timer",
  terminal_open: "SquareTerminal",
  terminal_read: "SquareTerminal",
  terminal_list: "SquareTerminal",
  terminal_send: "SquareTerminal",
  terminal_signal: "SquareTerminal",
  terminal_close: "SquareTerminal",
  schedule_create: "CalendarClock",
  schedule_list: "CalendarClock",
  schedule_update: "CalendarClock",
  schedule_delete: "CalendarClock",
  workflow: "Workflow",
  ralph: "Repeat",
  session_search: "History",
  session_trace: "History",
  session_event_read: "History",
  session_event_search: "History",
  session_event_trace: "History",
  cordis_run: "Plug",
  cordis_stop: "Plug",
  cordis_undefine: "Plug",
  cordis_package_inspect: "Plug",
  cordis_runtime_inspect: "Plug",
  cordis_inspect: "Plug",
  cordis_inspect_list: "Plug",
  cordis_inspect_query: "Plug",
  cordis_inspect_self: "Plug",
  // DSH 0.3.0 tools: multi-file patch, renamed document tools, worktree switch,
  // cross-session messaging, and computer-use code execution.
  apply_patch: "Pencil",
  str_replace_editor: "Pencil",
  document_render: "FileText",
  document_convert: "FileOutput",
  document_recalculate: "FileCheck",
  enter_worktree: "GitFork",
  exit_worktree: "GitFork",
  session_send_message: "Send",
  cua_run_code: "Code",
  change_host: "Server",
  list_host: "Server",
  load_workspace_dependencies: "FolderTree",
  // The one cordis tool DSH does *not* draw with the plugin glyph: its keyed
  // row (`dsh-client-ui-cordis`, `CordisDefineRow`) uses
  // `IconCodeOutlineRegular` — the same glyph as the `code` variant — because
  // the call registers plugin source. Left out of the table above it drew the
  // wrench.
  cordis_define: "Code",
  // A profile other than this one's can mount these: the team tools come with
  // the agent-team bundle, `lsp` with the language-server profile, `skill` and
  // the MCP-resource tools are DSH's own. Without an entry each of them read as
  // `wrench <raw_name>`. Every name here is a Lucide export the host bundle
  // re-exports (`Node <name>` in Paseo's `lucide-react` list).
  lsp: "SearchCode",
  spawn_teammate: "UserPlus",
  team_task_create: "ListTodo",
  team_task_get: "ListTodo",
  team_task_list: "ListTodo",
  team_task_update: "ListTodo",
  wait_agent: "Hourglass",
  skill: "BookOpen",
  list_mcp_resources: "Server",
  read_mcp_resource: "FileText",
  list_mcp_resource_templates: "Server",
  // The bridge's own MCP gateway (`dsh-bridge/lib/mcp-gateway.js`): list what a
  // server exposes, read one tool's schema, then proxy a call to it.
  mcp_list_tools: "Server",
  mcp_tool_schema: "FileJson",
  mcp_call_tool: "Play",
  // The bridge's other tool (`dsh-bridge/lib/subagent-archive.js`): finish
  // native subagent child sessions in DSH's own registry. It arrives as an
  // `unknown` detail, so without this entry the row read
  // `wrench archive_subagents {"agentIds":[…]}`.
  archive_subagents: "Archive",
  // Rows Paseo's own daemon appends to the timeline (`worktree-bootstrap.js`),
  // not rows this provider emits. `paseo_worktree_setup` carries a typed
  // `worktree_setup` detail and takes its glyph from `DETAIL_ICONS`; the
  // terminals row is `unknown`, so it needs the entry.
  paseo_worktree_terminals: "SquareTerminal",
  // `present` is DSH's deliverable row (`dsh-client-ui-deliverables` registers a
  // keyed toolview for it, titled 交付文件 / "Present files"). Its own glyph is
  // `IconDeliverDocRegular` — a document over two perspective planes — which has
  // no Lucide counterpart; `FileOutput` is the nearest *meaning* (files handed
  // out of the session), the same way bash's `IconApiOutlineRegular` maps to
  // `SquareTerminal`. Without an entry the row drew the wrench.
  present: "FileOutput",
  // The memory plugin's tools (`dsh-prime-memory`), `conversation_search` and
  // DSH's working-directory tool. They arrive as provider-native `unknown`
  // details, so each row needs a name-keyed glyph or it falls to the wrench — the
  // phone screenshot that reopened this was `memory_search` with a wrench. The
  // glyphs are distinct inside the family (search / graph / node / add / …), and
  // every name is a Lucide export the host bundle re-exports (`Node <name>` in
  // Paseo's `lucide-react` list); `docs/research/table-labels.md` records the
  // scan that decided which names were missing.
  memory_search: "SearchCheck",
  memory_search_graph: "Network",
  memory_expand_graph_node: "Waypoints",
  memory_add: "Plus",
  memory_import: "Import",
  memory_delete: "Trash2",
  memory_conflicts: "Scale",
  memory_conflicts_rejected: "FileX2",
  memory_resolve_conflict: "Gavel",
  memory_receipts: "ReceiptText",
  memory_read_scene: "BookOpenText",
  memory_room_admin: "LayoutGrid",
  memory_room_review: "ClipboardList",
  memory_ruminate: "RefreshCw",
  memory_ruminate_cancel: "CircleStop",
  memory_ruminate_status: "Gauge",
  memory_slot_list: "List",
  memory_slot_write: "PenLine",
  memory_slot_close: "PackageCheck",
  // 2026-11-07: the three memory tools that were still unnamed. They are the
  // write side of the family (update/migrate/reproject), so their glyphs say
  // "edit", "move an edge" and "project again" instead of repeating a sibling's.
  memory_update: "FilePenLine",
  memory_migrate_relation: "ArrowRightLeft",
  memory_reproject: "RefreshCcw",
  conversation_search: "MessagesSquare",
  working_directory: "FolderTree",
  // 2026-11-07: the remaining profile tools that arrived as `unknown` details
  // and drew the wrench. `plugin_manager` (dsh-plugin-manager), the schedule
  // edit/view pair (dsh-tool-schedule) and the Remote-host session family.
  plugin_manager: "Puzzle",
  schedule_edit: "CalendarCog",
  schedule_view: "CalendarSearch",
  remote_list_hosts: "Cloud",
  remote_list_workspaces: "Folders",
  remote_list_sessions: "ListTree",
  remote_read_session: "FileSearch",
  remote_create_session: "MessageSquarePlus",
  remote_send_message: "Send",
  remote_interrupt_session: "Ban",
  remote_wait_sessions: "Clock",
  remote_download_file: "Download",
  remote_upload_file: "Upload",
  remote_get_operation: "FileCheck",
  // Antigravity built-in tools: keeps proper glyphs both when ACP sends typed
  // details and when tools arrive as `unknown` (swarm/subagent/task/resource)
  // or without a detail payload (subagent transcript rows).
  run_command: "SquareTerminal",
  command_status: "SquareTerminal",
  send_command_input: "SquareTerminal",
  read_file: "Eye",
  write_file: "Pencil",
  edit_file: "Pencil",
  view_file: "Eye",
  view_file_outline: "FileCode",
  view_code_item: "FileCode",
  replace_file_content: "Pencil",
  multi_replace_file_content: "Pencil",
  write_to_file: "Pencil",
  grep_search: "Search",
  find_by_name: "Search",
  list_dir: "FolderOpen",
  search_web: "Globe",
  read_url_content: "Eye",
  manage_task: "Timer",
  schedule: "CalendarClock",
  update_steps: "ListChecks",
  ask_question: "MessageCircleQuestion",
  define_subagent: "Bot",
  invoke_subagent: "Bot",
  manage_subagents: "Bot",
  run_workflow: "Workflow",
  swarm: "Users",
  post_message: "Send",
  read_board: "ClipboardList",
  swarm_wait: "Hourglass",
  list_resources: "Server",
  read_resource: "FileText",
  call_mcp_tool: "Play",
  // agy-fast MCP batch accelerator tools.
  batch_search: "Search",
  apply_edits: "Pencil",
  read_slices: "Eye",
  quick_outline: "FileCode",
  run_checks: "SquareTerminal",
  // Paseo 0.20 agent-to-agent notification tool rows (`envelope.js`).
  agent_finished: "Bot",
  agent_errored: "Bot",
  agent_needs_permission: "Bot",
  agent_closed: "Bot",
  // Codex & Claude Code built-in tools.
  shell: "SquareTerminal",
  exec: "SquareTerminal",
  exec_command: "SquareTerminal",
  command: "SquareTerminal",
  write_stdin: "SquareTerminal",
  terminal: "SquareTerminal",
  apply_diff: "Pencil",
  create_file: "Pencil",
  search: "Search",
  plan: "Brain",
  plan_approval: "ClipboardCheck",
  request_user_input: "MessageCircleQuestion",
  update_plan: "ListChecks",
  view_image: "Image",
  image_generation: "Image",
  compact: "Sparkles",
  goal: "Target",
  codex_retry: "Repeat",
  codex_bash: "SquareTerminal",
  codex_file_change: "Pencil",
  codex_plan_approval: "ClipboardCheck",
  "sub-agent": "Bot",
  spawn_agent: "Bot",
  close_agent: "Bot",
  send_input: "Bot",
  multi_edit: "Pencil",
  notebook_edit: "Pencil",
  enter_plan_mode: "Brain",
  agent: "Bot",
  task: "Bot",
  task_output: "Timer",
  task_stop: "Timer",
  task_create: "ListTodo",
  task_update: "ListTodo",
  task_list: "ListTodo",
  task_get: "ListTodo",
  tool_search: "Search",
  web_fetch_tool: "Eye",
  webfetch: "Eye",
  cron_create: "CalendarClock",
  cron_delete: "CalendarClock",
  cron_list: "CalendarClock",
  // Additional DSH, Codex 0.180+, Claude Code 2.1.35x+, and Antigravity tools.
  memory_skill_archive: "BookOpen",
  memory_skill_list: "BookOpen",
  memory_skill_pin: "BookOpen",
  memory_skill_read: "BookOpen",
  memory_edit: "Brain",
  manage_skill: "BookOpen",
  rewind: "History",
  undo: "History",
  set_goal_tasks: "Target",
  update_goal_task: "Target",
  shell_command: "SquareTerminal",
  wait: "Hourglass",
  resume_agent: "Bot",
  list_agent_models: "Bot",
  followup_task: "ListTodo",
  request_user_input_async: "MessageCircleQuestion",
  sleep: "Clock",
  clock: "Clock",
  curr_time: "Clock",
  message_user: "MessageCircleQuestion",
  js_repl: "Code",
  tool_suggest: "Search",
  "web.run": "Globe",
  open_page: "Globe",
  open_url: "Globe",
  find_in_page: "Search",
  grep_files: "Search",
  task_notification: "Bot",
  todo_read: "ListChecks",
  notebook_read: "Eye",
  ls: "FolderOpen",
  list_mcp_resources_tool: "Server",
  read_mcp_resource_tool: "FileText",
  monitor: "Activity",
  push_notification: "Send",
  report_findings: "ScrollText",
  schedule_wakeup: "CalendarClock",
  design_sync: "RefreshCw",
  brief: "Send",
  config: "UserCog",
  power_shell: "SquareTerminal",
  powershell: "SquareTerminal",
  remote_trigger: "Play",
  team_create: "Users",
  team_delete: "Trash2",
  browser_subagent: "Globe",
  generate_image: "Image",
  read_terminal: "SquareTerminal",
  ast_edit: "Pencil",
  security_scan: "ShieldCheck",
  notify_user: "Send",
  refresh_mcp_tools: "RefreshCw",
  read_mcp_resource_dir: "FolderOpen",
  propose_skills: "BookOpen",
  propose_goal: "Target",
  artifact: "FileText",
  show_onboarding_role_picker: "Users",
  offer_chrome_setup: "Globe",
  read_notifications: "ScrollText",
  ask: "MessageCircleQuestion",
  notify: "Send",
};

/**
 * Every tool name with a keyed icon, for the coverage check in `harness/`.
 *
 * Exported because the gap it closes was invisible: an icon with no label
 * renders the row as `FileOutput  cordis_define` — the wire name, which is
 * exactly what this table exists to prevent — and neither `toolIcon` nor
 * `toolLabel` can enumerate its own keys from outside.
 */
export const TOOL_ICON_NAMES: readonly string[] = Object.freeze(Object.keys(TOOL_NAME_ICONS));

/**
 * Human label for a tool call, falling back to its raw name.
 *
 * `detail` lets a gateway meta-call borrow the label of the Paseo tool it
 * proxies: the row the user sees is `mcp_call_tool`, but
 * `{"server":"paseo","tool":"delete_heartbeat"}` in its input names the tool
 * whose own label («删除心跳») is the useful one.
 *
 * Read through `localeText()` on every call: the tables live in `./locale`, one
 * per language, and a locale relayed after import must apply to the next row.
 */
const AGY_FAST_TOOLS = new Set([
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
]);

function agyFastBareName(name: string): string | undefined {
  const normalized = name.trim().toLowerCase();
  if (AGY_FAST_TOOLS.has(normalized)) return normalized;
  const match = /^(?:mcp__?(?:agy-fast_)?fast__?|(?:agy-fast_)?fast\.)([a-z0-9_]+)$/.exec(normalized);
  if (match && AGY_FAST_TOOLS.has(match[1]!)) return match[1]!;
  return undefined;
}

/** Localized label for an `agy-fast` MCP tool across dotted/underscore wire forms. */
export function agyFastToolLabel(name: string): string | undefined {
  const bare = agyFastBareName(name);
  return bare === undefined ? undefined : localeText().toolLabels[bare];
}

/** Structured MCP server/tool identity introduced in Paseo 0.20.3 (`tool_call.mcp`). */
export type McpIdentity = {
  server: string;
  tool: string;
};

function readMcpIdentity(value: unknown): McpIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const server = typeof value.server === "string" ? value.server.trim() : "";
  const tool = typeof value.tool === "string" ? value.tool.trim() : "";
  if (server === "" || tool === "") return undefined;
  return { server, tool };
}

function isPaseoServerName(server: string): boolean {
  const normalized = server.trim().toLowerCase();
  return normalized === "paseo" || normalized.startsWith("paseo_");
}

/**
 * Unwrap Codex internal tool namespaces (`multi_agent_v1__spawn_agent`,
 * `goals__update_goal`, `message_user__ask`, `clock.curr_time`) to their leaf
 * tool name so static tables hit before falling back to auto-translation.
 */
const KNOWN_INTERNAL_NAMESPACES = new Set([
  "multi_agent_v1",
  "multi_agent_v2",
  "goals",
  "message_user",
  "clock",
  "functions",
  "default_api",
]);

/** Common leading action verbs that must NOT be misread as `<host>_<baseTool>` prefixes. */
const NON_HOST_VERB_PREFIXES = new Set([
  "delete", "create", "update", "list", "get", "read", "write", "run", "check",
  "cancel", "stop", "start", "send", "find", "search", "open", "close", "show",
  "set", "add", "remove", "fetch", "query", "edit", "patch", "view", "inspect",
  "clear", "reset", "sync", "refresh", "enable", "disable", "export", "import",
  "upload", "download", "copy", "move", "test", "build", "lint", "audit", "review",
  "fix", "parse", "format", "render", "watch", "wait", "spawn", "fork", "kill",
  "pause", "resume", "archive", "restore", "trigger", "notify", "report", "ask",
  "pin", "unpin", "propose", "offer",
]);

function unwrapInternalNamespace(name: string): string | undefined {
  const trimmed = name.trim();
  const dunder = trimmed.indexOf("__");
  if (dunder > 0 && dunder + 2 < trimmed.length) {
    const ns = trimmed.slice(0, dunder).toLowerCase();
    if (KNOWN_INTERNAL_NAMESPACES.has(ns)) {
      return trimmed.slice(dunder + 2);
    }
  }
  const dot = trimmed.indexOf(".");
  if (dot > 0 && dot + 1 < trimmed.length) {
    const ns = trimmed.slice(0, dot).toLowerCase();
    if (KNOWN_INTERNAL_NAMESPACES.has(ns)) {
      return trimmed.slice(dot + 1);
    }
  }
  const colon = trimmed.indexOf(":");
  if (colon > 0 && colon + 1 < trimmed.length) {
    const ns = trimmed.slice(0, colon).toLowerCase();
    if (KNOWN_INTERNAL_NAMESPACES.has(ns)) {
      return trimmed.slice(colon + 1);
    }
  }
  return undefined;
}

function parseHostPrefixedTool(name: string): { hostPrefix: string; baseName: string } | undefined {
  const sepIdx = name.indexOf("_");
  if (sepIdx <= 0 || sepIdx >= name.length - 1) return undefined;
  const hostPrefix = name.slice(0, sepIdx);
  const baseName = name.slice(sepIdx + 1);
  if (NON_HOST_VERB_PREFIXES.has(hostPrefix.toLowerCase())) return undefined;
  return { hostPrefix, baseName };
}

function resolveHostPrefixedToolLabel(
  name: string,
  locale: Locale = currentLocale(),
): string | undefined {
  const parsed = parseHostPrefixedTool(name);
  if (parsed === undefined) return undefined;
  const labels = allText()[locale].toolLabels;
  const baseLabel = ownGet(labels, parsed.baseName) ?? ownGet(labels, canonicalToolKey(parsed.baseName));
  return baseLabel === undefined ? undefined : `${parsed.hostPrefix}: ${baseLabel}`;
}

/** Fallback label key derived from a typed protocol `detail.type`. */
const DETAIL_TYPE_LABEL_KEYS: Record<string, string> = {
  shell: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  fetch: "web_fetch",
  plan: "plan",
  sub_agent: "sub-agent",
};

function magpieWebTarget(
  name: string,
  detail: ToolDetail | undefined,
  mcp?: McpIdentity,
): MagpieWebTool | undefined {
  const input = detail !== undefined && isRecord(detail.input) ? detail.input : undefined;
  const direct = magpieWebToolKind(name, mcp, input);
  if (direct !== undefined) return direct;
  const agyMcp = antigravityMcpTarget(name, detail, mcp);
  if (agyMcp !== undefined && isMagpieWebSearchServer(agyMcp.server)) {
    const normalized = agyMcp.tool.trim().toLowerCase();
    if (normalized === "web_search" || normalized === "web_fetch") {
      return normalized;
    }
  }
  return undefined;
}

function normalizeMagpieServer(server: string): string {
  return server.trim().toLowerCase().replace(/_/g, "-");
}

function isMagpieHubServer(server: string): boolean {
  return normalizeMagpieServer(server) === "magpie-hub";
}

function splitHubToolName(rawTool: string): { namespace: string; bareTool: string } {
  const idx = rawTool.lastIndexOf("__");
  if (idx > 0 && idx + 2 < rawTool.length) {
    return {
      namespace: rawTool.slice(0, idx).toLowerCase(),
      bareTool: rawTool.slice(idx + 2),
    };
  }
  return { namespace: "", bareTool: rawTool };
}

interface MagpieHubTarget {
  /** Raw inner tool name inside magpie-hub (e.g. `"magpie-settings__list_models"`). */
  rawTool: string;
  namespace: string;
  bareTool: string;
  /** Arguments targeted at the inner tool (unwrapped from `call_tool.arguments`). */
  args: Record<string, unknown>;
  /** Whether this row arrived via `magpie-hub`'s `call_tool` on-demand proxy. */
  proxied: boolean;
}

const MAGPIE_HUB_WIRE_RE =
  /^(?:mcp__magpie[-_]hub__|mcp_magpie[-_]hub_|magpie[-_]hub[.:/])(.+)$/i;
const MAGPIE_HUB_CALL_TOOL_RE =
  /^(?:mcp__magpie[-_]hub__|mcp_magpie[-_]hub_|magpie[-_]hub[.:/])call_tool$/i;

function magpieHubTarget(
  name: string,
  detail: ToolDetail | undefined,
  mcp?: McpIdentity,
): MagpieHubTarget | undefined {
  let rawTool = "";
  const outerInput = detail !== undefined && isRecord(detail.input) ? detail.input : {};
  if (mcp !== undefined && isMagpieHubServer(mcp.server)) {
    rawTool = mcp.tool.trim();
  } else {
    const wire = MAGPIE_HUB_WIRE_RE.exec(name.trim());
    if (wire !== null) {
      rawTool = wire[1]!.trim();
    } else {
      const agyMcp = antigravityMcpTarget(name, detail, mcp);
      if (agyMcp !== undefined && isMagpieHubServer(agyMcp.server)) {
        rawTool = agyMcp.tool.trim();
      }
    }
  }
  if (rawTool === "") return undefined;

  if (rawTool.toLowerCase() === "call_tool") {
    const innerName = typeof outerInput.name === "string" ? outerInput.name.trim() : "";
    if (innerName !== "") {
      const innerArgs = isRecord(outerInput.arguments) ? outerInput.arguments : {};
      const { namespace, bareTool } = splitHubToolName(innerName);
      return { rawTool: innerName, namespace, bareTool, args: innerArgs, proxied: true };
    }
  }

  const { namespace, bareTool } = splitHubToolName(rawTool);
  const args =
    name.trim().toLowerCase() === "call_mcp_tool" && isRecord(outerInput.Arguments)
      ? outerInput.Arguments
      : name.trim().toLowerCase() === "mcp_call_tool" && isRecord(outerInput.arguments)
        ? outerInput.arguments
        : outerInput;
  return { rawTool, namespace, bareTool, args, proxied: false };
}

function magpieHubTargetLabel(target: MagpieHubTarget, locale: Locale): string | undefined {
  if (target.namespace === "paseo" || target.namespace.startsWith("paseo_")) {
    const paseo = paseoMcpLabel(`mcp__paseo__${target.bareTool}`);
    if (paseo !== undefined) return paseo;
  }
  const inferred = inferMcpToolLabel(target.bareTool, locale);
  if (inferred !== undefined) return inferred;
  return undefined;
}

function magpieHubTargetIcon(target: MagpieHubTarget): string {
  if (target.namespace === "paseo" || target.namespace.startsWith("paseo_")) {
    const paseo = paseoMcpIcon(`mcp__paseo__${target.bareTool}`);
    if (paseo !== undefined) return paseo;
  }
  return inferMcpToolIcon(target.bareTool, target.namespace || "magpie-hub");
}

function singleLineArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string") {
      const cleaned = val.replace(/\s+/gu, " ").trim();
      if (cleaned !== "") return cleaned;
    }
  }
  return "";
}

const GENERIC_MCP_SUMMARY_KEYS = [
  "prompt",
  "description",
  "pattern",
  "patterns",
  "query",
  "queries",
  "q",
  "url",
  "urls",
  "libraryName",
  "libraryId",
  "repo_id",
  "repoId",
  "uri",
  "uris",
  "path",
  "paths",
  "file",
  "files",
  "ruleId",
  "rule_id",
  "rule",
  "key",
  "model",
  "agent",
  "agentId",
  "account",
  "task",
  "id",
  "task_id",
  "taskId",
  "name",
  "title",
  "topic",
] as const;

const URI_ARG_KEYS = new Set(["uri", "uris"]);

function compactDisplayUri(raw: string): string {
  const trimmed = raw.trim();
  const scoped = /^viking:\/\/(?:user|agent)\/[^/]+\/(.+)$/iu.exec(trimmed);
  if (scoped !== null) return scoped[1]!;
  return trimmed;
}

function formatArgValue(raw: unknown, isUriKey: boolean): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/\s+/gu, " ").trim();
    if (cleaned === "") return "";
    return isUriKey ? compactDisplayUri(cleaned) : cleaned;
  }
  if (Array.isArray(raw)) {
    const items: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const cleaned = entry.replace(/\s+/gu, " ").trim();
      if (cleaned === "") continue;
      const formatted = isUriKey ? compactDisplayUri(cleaned) : cleaned;
      if (seen.has(formatted)) continue;
      seen.add(formatted);
      items.push(formatted);
    }
    if (items.length === 0) return "";
    if (items.length <= 3) return items.join(", ");
    const suffix = currentLocale() === "zh-CN" ? ` 等 ${items.length} 项` : ` (+${items.length - 2})`;
    return `${items.slice(0, 2).join(", ")}${suffix}`;
  }
  return "";
}

function semanticArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const formatted = formatArgValue(args[key], URI_ARG_KEYS.has(key));
    if (formatted !== "") return formatted;
  }
  return "";
}

/**
 * Generic semantic summary extraction for third-party MCP tools (OpenViking,
 * `magpie-hub`, and any future MCP server): prefers high-signal parameters
 * (including `string[]` arrays like `pattern`, `queries`, `uris`) over noisy
 * flags like `mode: list` or `complexity: high`, stripping raw English key prefixes.
 */
function genericMcpArgSummary(args: Record<string, unknown>): string {
  const pattern = semanticArg(args, "pattern", "patterns");
  if (pattern !== "") {
    const rawScope = semanticArg(args, "uri", "path");
    if (rawScope !== "" && rawScope !== "viking://") {
      return `${pattern} · ${rawScope}`;
    }
    return pattern;
  }

  const agent = singleLineArg(args, "agent", "agentId");
  const model = singleLineArg(args, "model");
  if (agent !== "" && model !== "") return `${agent} → ${model}`;

  const lib = singleLineArg(args, "libraryId");
  const q = semanticArg(args, "query", "queries", "topic");
  if (lib !== "" && q !== "") return `${lib} · ${q}`;

  const key = singleLineArg(args, "key");
  const val = args.value;
  if (key !== "" && (typeof val === "string" || typeof val === "number" || typeof val === "boolean")) {
    return `${key} = ${String(val)}`;
  }

  return semanticArg(args, ...GENERIC_MCP_SUMMARY_KEYS);
}

const OPENVIKING_GREP_WIRE_RE =
  /^(?:mcp__openviking__|mcp_openviking_|openviking[.:/])grep$/i;

function isOpenVikingGrepTarget(
  name: string,
  detail: ToolDetail | undefined,
  mcp?: McpIdentity,
): boolean {
  if (mcp !== undefined && mcp.server.trim().toLowerCase() === "openviking" && mcp.tool.trim().toLowerCase() === "grep") {
    return true;
  }
  if (OPENVIKING_GREP_WIRE_RE.test(name.trim())) return true;
  const agy = antigravityMcpTarget(name, detail, mcp);
  if (agy !== undefined && agy.server === "openviking" && agy.tool.trim().toLowerCase() === "grep") {
    return true;
  }
  if (detail !== undefined && isRecord(detail.input)) {
    const lower = name.trim().toLowerCase();
    if (lower === "mcp_call_tool" || lower === "call_mcp_tool") {
      const server = typeof detail.input.server === "string"
        ? detail.input.server
        : typeof detail.input.ServerName === "string"
          ? detail.input.ServerName
          : "";
      const tool = typeof detail.input.tool === "string"
        ? detail.input.tool
        : typeof detail.input.ToolName === "string"
          ? detail.input.ToolName
          : "";
      if (server.trim().toLowerCase() === "openviking" && tool.trim().toLowerCase() === "grep") {
        return true;
      }
    }
  }
  return false;
}

const OV_GREP_HEADER_RE = /^Found\s+(\d+)\s+match\(es\)/i;
const OV_GREP_NO_MATCH_RE = /^No matches found\b/i;
const OV_GREP_LIMIT_RE = /^(?:Result limit reached\b|Capped patterns:)/i;
const OV_GREP_FILE_RE = /^(viking:\/\/\S+?)(?:\s+\(size=[^)]+\))?(?:\s+tags=\[[^\]]*\])?\s*$/;
const OV_GREP_LINE_RE = /^\s+L(\d+)(?:\s+(\[[^\]]+\]))?:\s?(.*)$/;

/**
 * Parse OpenViking `grep` output into the native grouped `SearchBlockData`
 * card so memory regex searches render with collapsible file groups, line
 * numbers, truncation notice, and copy control.
 */
function parseOpenVikingGrepOutput(rawOutput: unknown): SearchBlockData | null {
  const text = extractMcpTextOutput(rawOutput).replace(/\r\n/g, "\n").trim();
  if (text === "") return null;
  if (OV_GREP_NO_MATCH_RE.test(text)) {
    return {
      shape: "matches",
      files: [],
      paths: [],
      shown: 0,
      total: 0,
      truncated: false,
      text: "",
    };
  }

  const lines = text.split("\n");
  let headerTotal: number | null = null;
  let truncated = false;
  const files: SearchFile[] = [];
  const fileMap = new Map<string, SearchFile>();
  let currentFile: SearchFile | null = null;
  let shown = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    const headerMatch = OV_GREP_HEADER_RE.exec(trimmed);
    if (headerMatch !== null) {
      headerTotal = Number.parseInt(headerMatch[1]!, 10);
      continue;
    }
    if (OV_GREP_LIMIT_RE.test(trimmed)) {
      truncated = true;
      continue;
    }
    const fileMatch = OV_GREP_FILE_RE.exec(trimmed);
    if (fileMatch !== null) {
      const path = fileMatch[1]!;
      let group = fileMap.get(path);
      if (group === undefined) {
        group = { path, matches: [], count: 0 };
        fileMap.set(path, group);
        files.push(group);
      }
      currentFile = group;
      continue;
    }
    const lineMatch = OV_GREP_LINE_RE.exec(rawLine);
    if (lineMatch !== null && currentFile !== null) {
      const lineNumber = Number.parseInt(lineMatch[1]!, 10);
      if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) continue;
      const tag = lineMatch[2];
      const content = lineMatch[3] ?? "";
      currentFile.matches.push({
        lineNumber,
        line: tag !== undefined ? `${tag} ${content}` : content,
      });
      currentFile.count += 1;
      shown += 1;
    }
  }

  const populatedFiles = files.filter((f) => f.matches.length > 0);
  if (populatedFiles.length === 0 && headerTotal === null) return null;
  const total = headerTotal !== null && headerTotal >= shown ? headerTotal : shown;
  return {
    shape: "matches",
    files: populatedFiles,
    paths: [],
    shown,
    total,
    truncated,
    text: searchCopyText({ shape: "matches", files: populatedFiles, paths: [] }),
  };
}

/**
 * Extract the unwrapped inner tool target from a `magpie-hub` `call_tool` row
 * so both `resolveRowDisplayLabel` and Layer 2 `resolveMcpTranslationTarget`
 * see the real inner tool instead of the outer `"call_tool"` proxy.
 */
function magpieHubCallInnerTarget(
  data: Pick<ToolCallData, "name" | "label" | "headline">,
): GenericMcpToolTarget | undefined {
  if (!MAGPIE_HUB_CALL_TOOL_RE.test(data.name.trim())) return undefined;
  let rawInner = "";
  const trimmedLabel = data.label.trim();
  const labelMatch = /^magpie[-_]hub\.(.+)$/i.exec(trimmedLabel);
  if (labelMatch !== null) {
    rawInner = labelMatch[1]!.trim();
  } else if (data.headline.trim() !== "") {
    rawInner = data.headline.trim();
  }
  if (rawInner === "" || rawInner.toLowerCase() === "call_tool") return undefined;
  const { namespace, bareTool } = splitHubToolName(rawInner);
  return {
    server: "magpie-hub",
    namespace,
    bareTool,
    cacheKey: `magpie-hub:${rawInner.toLowerCase()}`,
  };
}

export function toolLabel(name: string, detail?: ToolDetail, mcp?: McpIdentity): string {
  const magpieWeb = magpieWebTarget(name, detail, mcp);
  if (magpieWeb !== undefined) {
    const labels = localeText().toolLabels;
    const mapped = ownGet(labels, magpieWeb);
    if (mapped !== undefined) return mapped;
  }
  const hubTarget = magpieHubTarget(name, detail, mcp);
  if (hubTarget !== undefined) {
    const hubLabel = magpieHubTargetLabel(hubTarget, currentLocale());
    if (hubLabel !== undefined) return hubLabel;
    if (hubTarget.proxied) return `magpie-hub.${hubTarget.rawTool}`;
  }
  const gateway = gatewayPaseoTool(name, detail, mcp);
  if (gateway !== undefined) {
    const label = paseoMcpLabel(gateway);
    if (label !== undefined) return label;
  }
  const agyMcp = antigravityMcpTarget(name, detail, mcp);
  if (agyMcp !== undefined) {
    const fastLabel = agyFastToolLabel(agyMcp.tool);
    if (fastLabel !== undefined) return fastLabel;
  }
  if (mcp !== undefined) {
    if (isPaseoServerName(mcp.server)) {
      const label = paseoMcpLabel(`mcp__paseo__${mcp.tool}`);
      if (label !== undefined) return label;
    }
    const fastLabel = agyFastToolLabel(mcp.tool);
    if (fastLabel !== undefined) return fastLabel;
  }
  const labels = localeText().toolLabels;
  const lower = name.trim().toLowerCase();
  const canonical = canonicalToolKey(name);
  const unwrapped = unwrapInternalNamespace(name);
  const resolved =
    ownGet(labels, name) ??
    ownGet(labels, lower) ??
    ownGet(labels, canonical) ??
    (unwrapped !== undefined
      ? (ownGet(labels, unwrapped) ?? ownGet(labels, unwrapped.toLowerCase()) ?? ownGet(labels, canonicalToolKey(unwrapped)))
      : undefined) ??
    paseoMcpLabel(name) ??
    agyFastToolLabel(name);
  if (resolved !== undefined) return resolved;
  // Execution-host prefix mode (`<host>_<baseTool>`, e.g. `dev_apply_patch`):
  // recognize known base tool suffixes and keep the host prefix visible, while
  // avoiding verb prefixes like `delete_task` being misread as host `delete`.
  const hostPrefixed = resolveHostPrefixedToolLabel(name, currentLocale());
  if (hostPrefixed !== undefined) return hostPrefixed;
  if (mcp !== undefined && mcp.tool.trim().toLowerCase() !== "speak") {
    return `${mcp.server}.${mcp.tool}`;
  }
  if (detail !== undefined && typeof detail.type === "string") {
    const fallbackKey = ownGet(DETAIL_TYPE_LABEL_KEYS, detail.type);
    const fallbackLabel = fallbackKey === undefined ? undefined : ownGet(labels, fallbackKey);
    if (fallbackLabel !== undefined) return fallbackLabel;
  }
  return name;
}

/**
 * Paseo's own detail-type -> icon table, copied from the host so a plugin row
 * keeps the icon the user already recognises instead of a generic glyph.
 */
const DETAIL_ICONS: Record<string, string> = {
  shell: "SquareTerminal",
  read: "Eye",
  edit: "Pencil",
  write: "Pencil",
  search: "Search",
  fetch: "Search",
  worktree_setup: "SquareTerminal",
  sub_agent: "Bot",
  plain_text: "Wrench",
  plan: "Brain",
  unknown: "Wrench",
};

/** Protocol icon keys (used by `plain_text` details) -> Lucide names. */
const PLAIN_ICONS: Record<string, string> = {
  wrench: "Wrench",
  square_terminal: "SquareTerminal",
  eye: "Eye",
  pencil: "Pencil",
  search: "Search",
  bot: "Bot",
  sparkles: "Sparkles",
  brain: "Brain",
  mic_vocal: "MicVocal",
};

/**
 * The two web tools, which DSH draws with a row of its own (`WebRow`, in
 * `dsh-client-ui-tool`'s `toolviews/web-row.js`) instead of a generic one.
 *
 * That row dispatches on the tool name and picks `IconGlobeOutlineRegular` for
 * `web_search` and `IconBrowseOutlineRegular` for `web_fetch` — the browse glyph
 * being the one the `read` row uses. Neither is the magnifier their *detail*
 * would produce: `web_search` arrives as a `search` detail (shared with
 * grep/glob, which keep the magnifier) and `web_fetch` as a `fetch` detail. So
 * the name — not the detail — decides here, exactly as it does in DSH.
 */
const WEB_ROW_ICONS: Record<string, string> = {
  web_search: "Globe",
  web_fetch: "Eye",
  search_web: "Globe",
  read_url_content: "Eye",
};

/**
 * The wire name a tool row carries when the daemon never learned its tool.
 *
 * The server stopped inventing these rows (`server/timeline.ts` skips a
 * name-less call and drops a result with no call), so this only reaches the
 * client from an older build or another producer. Such a row still deserves a
 * readable label and Paseo's neutral glyph — the wrench `unknown`/`plain_text`
 * details already use — instead of the bare wire name, which reads like a tool
 * actually called `tool`.
 */
export const UNNAMED_TOOL = "tool";

/** Choose the same icon Paseo's stock row would. */
export function toolIcon(name: string, detail: ToolDetail | undefined, mcp?: McpIdentity): string {
  const normalized = name.trim().toLowerCase();
  const canonical = canonicalToolKey(name);
  if (normalized === UNNAMED_TOOL) return "Wrench";
  if (detail !== undefined && detail.type === "plain_text" && typeof detail.icon === "string") {
    return ownGet(PLAIN_ICONS, detail.icon) ?? "Wrench";
  }
  const webRow = ownGet(WEB_ROW_ICONS, normalized) ?? ownGet(WEB_ROW_ICONS, canonical);
  if (webRow !== undefined) return webRow;
  const magpieWeb = magpieWebTarget(name, detail, mcp);
  if (magpieWeb !== undefined) {
    return magpieWeb === "web_search" ? "Globe" : "Eye";
  }
  const hubTarget = magpieHubTarget(name, detail, mcp);
  if (hubTarget !== undefined && (detail === undefined || detail.type === "unknown" || normalized === "call_mcp_tool")) {
    return magpieHubTargetIcon(hubTarget);
  }
  if (normalized === "thinking" && (detail === undefined || detail.type === "unknown")) return "Sparkle";
  if (normalized === "speak") return "MicVocal";
  if (normalized === "task") return "Bot";
  // Only for `unknown` details: a typed detail (shell/read/edit/…) already
  // carries a better icon than the tool's name would suggest. A gateway
  // meta-call borrows the proxied Paseo tool's icon when its input names one.
  const gateway = gatewayPaseoTool(name, detail, mcp);
  const agyMcp = antigravityMcpTarget(name, detail, mcp);
  const agyFastBare = agyFastBareName(
    agyMcp !== undefined ? agyMcp.tool : mcp !== undefined ? mcp.tool : normalized,
  );
  const sepIdx = normalized.indexOf("_");
  const prefixedBaseIcon =
    sepIdx > 0 &&
    sepIdx < normalized.length - 1 &&
    !NON_HOST_VERB_PREFIXES.has(normalized.slice(0, sepIdx))
      ? ownGet(TOOL_NAME_ICONS, normalized.slice(sepIdx + 1))
      : undefined;
  const unwrapped = unwrapInternalNamespace(name);
  const named = (gateway === undefined ? undefined : paseoMcpIcon(gateway))
    ?? (mcp !== undefined && isPaseoServerName(mcp.server) ? paseoMcpIcon(`mcp__paseo__${mcp.tool}`) : undefined)
    ?? (agyFastBare === undefined ? undefined : ownGet(TOOL_NAME_ICONS, agyFastBare))
    ?? ownGet(TOOL_NAME_ICONS, normalized)
    ?? ownGet(TOOL_NAME_ICONS, canonical)
    ?? (unwrapped !== undefined
      ? (ownGet(TOOL_NAME_ICONS, unwrapped.toLowerCase()) ?? ownGet(TOOL_NAME_ICONS, canonicalToolKey(unwrapped)))
      : undefined)
    ?? prefixedBaseIcon
    ?? paseoMcpIcon(name);
  // A `plain_text` row that names no protocol icon key is the second gap the name
  // map fills: the two goal timeline rows (`server/activity-timeline.ts`) are
  // exactly that shape, so they draw the goal tools' Target — the same glyph as
  // the composer's goal pill — instead of the generic wrench. Every other
  // `plain_text` producer sends an icon key and returns above, untouched.
  // `call_mcp_tool` from Antigravity ACP arrives as `shell` (`MCP Tool <name>`);
  // treat it like a named MCP call rather than a terminal command.
  const iconlessPlainText =
    detail !== undefined && detail.type === "plain_text" && typeof detail.icon !== "string";
  if (
    named !== undefined &&
    (detail === undefined ||
      detail.type === "unknown" ||
      iconlessPlainText ||
      normalized === "call_mcp_tool")
  ) {
    return named;
  }
  if (detail !== undefined && typeof detail.type === "string") {
    return ownGet(DETAIL_ICONS, detail.type) ?? "Wrench";
  }
  return "Wrench";
}

function str(source: ToolDetail, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

function errorTextOf(value: unknown): string {
  if (isRecord(value) && typeof value.message === "string") {
    if (value.message.trim() !== "" || Object.keys(value).length === 1) return value.message;
  }
  // Claude's provider settles a failed tool with the SDK's `tool_result` block
  // itself (`{ type: "tool_result", content, is_error: true, tool_use_id }`),
  // not `{ message }`. Extract its text so the error headline/rules see the
  // actual diagnostic instead of a JSON stringified block.
  if (isRecord(value) && (value.type === "tool_result" || value.is_error === true)) {
    const content = value.content;
    if (typeof content === "string") return content;
    if (isRecord(content) && typeof content.text === "string") return content.text;
    if (Array.isArray(content)) {
      const parts = content
        .map((block) => {
          if (typeof block === "string") return block;
          if (isRecord(block) && typeof block.text === "string") return block.text;
          return "";
        })
        .filter((part) => part !== "");
      if (parts.length > 0) return parts.join("\n");
    }
  }
  return stringifyValue(value, true);
}

/**
 * Cut a body to {@link BODY_LIMIT} **without splitting a surrogate pair**.
 *
 * `slice` counts UTF-16 code units, so an astral character (an emoji, a rare
 * CJK glyph) straddling the cut leaves a lone high surrogate at the end, which
 * renders as `�` — corruption the reader cannot tell apart from the tool's own
 * output. Stepping back one unit costs at most one character and keeps the
 * text valid.
 */
function truncate(text: string): string {
  if (text.length <= BODY_LIMIT) return text;
  let end = BODY_LIMIT;
  const last = text.charCodeAt(end - 1);
  // A high surrogate at the cut is half of a pair whose low half was dropped.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${localeText().truncated}`;
}

/**
 * Render a JSON-ish value as display text.
 *
 * `pretty` is for the expanded block: an MCP payload arrives as structured JSON
 * and one long line of it is unreadable in a code surface. The row's one-line
 * title must stay compact — pretty-printed JSON starts with `{`, which is all a
 * clipped single line would ever show.
 */
function stringifyValue(value: unknown, pretty = false): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    // `JSON.stringify` returns `undefined` (not a string) for a function or a
    // symbol, and throws on a cycle or a BigInt. Returning "" for either made
    // the whole payload vanish silently, so say so instead.
    const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
    return typeof text === "string" ? text : "<unserializable>";
  } catch {
    return "<unserializable>";
  }
}

/* -------------------------------------------------------------------------- */
/* Generic fields card (rows with no detail shape)                            */
/* -------------------------------------------------------------------------- */

/**
 * How long a single-line string may be and still read as a fact.
 *
 * A fact is meant to sit beside its key on one line of a phone-width card; past
 * this it is prose, and prose belongs in a text block that may wrap.
 */
const FIELD_FACT_MAX = 60;

/** The scalar form of a value that belongs on a facts row, or undefined. */
function factValue(value: unknown): string | undefined {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  // `null` is a value, not an absence: a tool that answered `null` said so.
  if (value === null) return "null";
  if (typeof value === "string" && !value.includes("\n") && value.length <= FIELD_FACT_MAX) {
    return value;
  }
  return undefined;
}

/**
 * One payload value as a card entry.
 *
 * The three shapes are the three things a reader can do with a value: scan it as
 * a fact, read it as prose, or read it as a structure. A value JSON cannot
 * serialize at all (a cycle, a BigInt) keeps `stringifyValue`'s
 * `<unserializable>` wording rather than disappearing from the card.
 */
function fieldEntry(label: string, value: unknown): ToolFieldEntry {
  const fact = factValue(value);
  if (fact !== undefined) return { kind: "fact", label, value: fact };
  if (typeof value === "string") return { kind: "text", label, value };
  return { kind: "json", label, value: stringifyValue(value, true) };
}

/**
 * Split a payload into card entries, in the payload's own key order.
 *
 * A top-level object is split by key; anything else (an array, a bare scalar) is
 * one entry with no label — the payload *is* the value, and inventing a key for
 * it would be a name the wire never had.
 */
function fieldEntries(value: unknown): ToolFieldEntry[] {
  if (!isRecord(value)) return [fieldEntry("", value)];
  return Object.keys(value).map((key) => fieldEntry(key, value[key]));
}

/**
 * The result as a structure, or undefined when the result is not one.
 *
 * A string result is parsed only when it starts like a JSON object/array *and*
 * parses to one: a tool that answers `"42"` or a sentence stays plain text, and
 * a parse failure keeps the original string, byte for byte.
 */
function structuredResult(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a payload carries nothing to split (an argument-less call). */
function emptyPayload(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
}

/**
 * Whether a string looks like an opaque machine identifier (UUID, prefixed UUID,
 * long pure hex hash, or ULID) rather than a human-readable name or short label.
 *
 * Short semantic labels such as `agent-123`, `sess-1`, `host-1`, `lead`, or
 * `ban-mechanism-researcher` intentionally return `false` so only raw machine
 * gibberish is displaced by human-readable content in collapsed row headers.
 */
const OPAQUE_UUID_RE =
  /^(?:[a-z][a-z0-9_-]*[:_-])?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const OPAQUE_HEX_RE = /^[0-9a-f]{16,}$/iu;
const OPAQUE_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

export function isOpaqueId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (OPAQUE_UUID_RE.test(trimmed)) return true;
  if (OPAQUE_HEX_RE.test(trimmed)) return true;
  if (OPAQUE_ULID_RE.test(trimmed) && /\d/u.test(trimmed) && /[A-Z]/u.test(trimmed)) return true;
  return false;
}

/** Max code units kept in a single-line header preview extracted from prose. */
const PREVIEW_LINE_MAX = 120;

/**
 * Extract the first non-empty readable line from multi-line prose for a row's
 * collapsed header, collapsing runs of whitespace and clipping surrogate-safely.
 */
export function firstReadableLine(text: string | undefined, maxChars = PREVIEW_LINE_MAX): string {
  if (typeof text !== "string" || text === "") return "";
  for (const rawLine of text.split(/\r?\n/u)) {
    const collapsed = rawLine.replace(/\s+/gu, " ").trim();
    if (collapsed === "") continue;
    if (collapsed.length <= maxChars) return collapsed;
    let end = maxChars;
    const last = collapsed.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return `${collapsed.slice(0, end)}…`;
  }
  return "";
}

/**
 * Ordered human-readable fields preferred over opaque IDs in L1 generic
 * summaries (`fieldSummary`).
 */
const READABLE_SUMMARY_KEYS: readonly string[] = [
  "title",
  "agentTitle",
  "name",
  "label",
  "description",
  "summary",
  "prompt",
  "initialPrompt",
  "message",
  "text",
  "query",
  "command",
  "url",
  "path",
  "filePath",
];

/** Nested object keys commonly carrying the titled entity in Paseo MCP results. */
const READABLE_NESTED_KEYS: readonly string[] = [
  "snapshot",
  "agent",
  "workspace",
  "schedule",
  "task",
  "target",
];

function readableSummaryFromRecord(record: Record<string, unknown>, includeNested: boolean): string {
  const candidates: Record<string, unknown>[] = [record];
  if (includeNested) {
    for (const nestedKey of READABLE_NESTED_KEYS) {
      const nested = record[nestedKey];
      if (isRecord(nested)) candidates.push(nested);
    }
  }
  for (const key of READABLE_SUMMARY_KEYS) {
    for (const candidate of candidates) {
      const value = candidate[key];
      if (typeof value !== "string") continue;
      const line = firstReadableLine(value);
      if (line !== "" && !isOpaqueId(line)) return line;
    }
  }
  return "";
}

/**
 * The row's second half for an `unknown` row: the first short single-line string
 * argument as `key: value`, else the first such result field, else "".
 *
 * When a payload carries opaque machine IDs (e.g. `agentId: <uuid>` on Paseo
 * MCP calls like `send_agent_prompt` or `create_agent`), prefer a readable
 * field (`title`, `name`, `prompt`, `message`, …) from input or result (incl.
 * nested `snapshot` / `workspace` / `schedule`) so the collapsed header shows
 * human-readable text instead of raw UUIDs. The full ID stays in `fields.args`.
 */
function fieldSummary(input: unknown, result: unknown): string {
  const sources: Record<string, unknown>[] = [];
  if (isRecord(input)) sources.push(input);
  if (isRecord(result)) sources.push(result);

  let sawOpaque = false;
  let firstRegular = "";

  for (const source of sources) {
    for (const key of Object.keys(source)) {
      const item = source[key];
      if (typeof item !== "string" || item === "" || item.includes("\n")) continue;
      if (item.length > FIELD_FACT_MAX) continue;
      if (isOpaqueId(item)) {
        sawOpaque = true;
        continue;
      }
      if (firstRegular === "") firstRegular = `${key}: ${item}`;
    }
  }

  if (sawOpaque) {
    if (isRecord(input)) {
      const readableInput = readableSummaryFromRecord(input, false);
      if (readableInput !== "") return readableInput;
    }
    if (isRecord(result)) {
      const readableResult = readableSummaryFromRecord(result, true);
      if (readableResult !== "") return readableResult;
    }
  }

  if (firstRegular !== "") return firstRegular;

  for (const source of sources) {
    const readable = readableSummaryFromRecord(source, source === result);
    if (readable !== "") return readable;
  }

  return "";
}

/**
 * The generic card's payload and the head summary that goes with it, or null
 * when there is nothing to split.
 *
 * `splitResult` is false for a tool whose result has a card of its own
 * (`create_goal` / `get_goal` / `update_goal` and the `team_task_*` tools): that
 * card's documented fallback is the verbatim body, so its result is left there
 * rather than claimed by this card. Its *arguments* still become entries — the
 * head no longer prints them as JSON, and a failed call has no card at all.
 */
function buildFields(
  input: unknown,
  output: unknown,
  splitResult: boolean,
): { fields: ToolFieldsData; summary: string } | null {
  const args = emptyPayload(input) ? [] : fieldEntries(input);
  const resultValue = splitResult ? structuredResult(output) : undefined;
  const result = resultValue === undefined ? [] : fieldEntries(resultValue);
  if (args.length === 0 && result.length === 0) return null;
  return {
    fields: {
      args,
      result,
      receipt: "",
      // The result half only: the arguments are already visible as entries, and
      // a plain-text result is carried by `body`, whose own card copies it.
      copyText:
        result.length === 0
          ? ""
          : typeof output === "string"
            ? output
            : stringifyValue(output, true),
      // Spelled out rather than omitted: the renderer's schema is pinned
      // key-for-key against this shape, so a generic card must carry the key
      // (false) for the sets to stay equal.
      hideResultCaption: false,
    },
    summary: fieldSummary(input, resultValue),
  };
}


/* -------------------------------------------------------------------------- */
/* Tool-specific cards (L2)                                                   */
/* -------------------------------------------------------------------------- */

/**
 * What a tool-specific card replaces in the generic one (L1).
 *
 * A mapping fills only the fields its tool's documented shape supports: an
 * absent field keeps L1's value, so a mapper that knows the head does not drop
 * the arguments the generic card already split. Everything emitted here is
 * derived from the wire payload or from `./locale`; a shape that does not match
 * returns null, and the row falls back to L1 instead of guessing.
 */
export type ToolMapping = {
  /** The head's second half, replacing L1's first-short-argument rule. */
  summary: string;
  args?: ToolFieldEntry[];
  result?: ToolFieldEntry[];
  receipt?: string;
  /** A replacement body (`job_output` strips its status line; a receipt-only output clears it). */
  body?: string;
  /** A replacement copy source, when the body was the only one. */
  copyText?: string;
  /** Whether the card hides the generic 「结果」caption (see `ToolFieldsData`). */
  hideResultCaption?: boolean;
};

/** One prose entry: the value is drawn verbatim, never re-serialized. */
function proseEntry(label: string, value: string): ToolFieldEntry {
  return { kind: "text", label, value };
}

/** A receipt-shaped output: the one line of text DSH rendered for the model. */
function receiptText(output: unknown): string {
  return typeof output === "string" ? output.trim() : "";
}

/** The last path segment, for a row whose head should not repeat a whole path. */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter((part) => part !== "");
  return parts.length === 0 ? path : parts[parts.length - 1];
}

/**
 * `send_message`'s card.
 *
 * The name has two implementations with different inputs and different results
 * (survey §5): the Team tool (`target`) renders `{"sent":true}`, or the older
 * `{messageId,status}`; the subagent-control tool (`agent_id`) renders the
 * sentence `message delivered to agent <id>`. The *input* decides which one this
 * row is — the tool name is the same for both.
 *
 * The Team implementation's head is {@link labelFor}`(roster, target)`: DSH
 * targets are lower-kebab English wire names, and the roster the server wrote on
 * this item's metadata carries the reader-facing description.
 */
function sendMessageCard(
  input: unknown,
  output: unknown,
  failed: boolean,
  roster: ReturnType<typeof rosterFromMetadata>,
): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const message = input.message;
  if (typeof message !== "string") return null;
  const cards = localeText().toolCards;
  // An empty message is a value, not a paragraph: it must not mount an empty
  // prose block (the head still names the recipient, the receipt still answers).
  const args = message === "" ? [] : [proseEntry(cards.labels.message, message)];
  if (typeof input.target === "string" && input.target !== "") {
    const value = structuredResult(output);
    if (!isRecord(value)) return null;
    if (value.sent === true) return { summary: labelFor(roster, input.target), args, result: [], receipt: cards.sent };
    if (typeof value.messageId === "string" && typeof value.status === "string") {
      return { summary: labelFor(roster, input.target), args, result: [], receipt: cards.sentWithStatus(value.status) };
    }
    return null;
  }
  if (typeof input.agent_id === "string" && input.agent_id !== "") {
    if (!/^message delivered to agent\b/u.test(receiptText(output))) return null;
    // When `agent_id` is an opaque UUID, surface the message's first readable
    // line in the header and keep the raw ID as the card's first fact so
    // nothing is lost on expansion.
    const preview = isOpaqueId(input.agent_id) ? firstReadableLine(message) : "";
    const subArgs: ToolFieldEntry[] =
      preview !== "" ? [fieldEntry(cards.labels.id, input.agent_id), ...args] : args;
    return {
      summary: preview !== "" ? preview : input.agent_id,
      args: subArgs,
      result: [],
      receipt: cards.delivered,
      // The sentence *is* the receipt; keeping it in the body would print the
      // same confirmation twice.
      body: "",
      copyText: typeof output === "string" ? output : "",
    };
  }
  // DSH 0.2.2-rc.2+ (`dsh-tool-subagent-control`): the recipient parameter is
  // `agent` (a path from the root, as `list_agents` names it) and the output is
  // `{messageId}` rendered as `message delivered to agent <name>`. Both the
  // structured value and the rendered sentence are accepted; an answer that is
  // neither keeps L1's JSON.
  if (typeof input.agent === "string" && input.agent !== "") {
    const value = structuredResult(output);
    const delivered = typeof output === "string" && /^message delivered to agent\b/u.test(output);
    if (delivered || (isRecord(value) && typeof value.messageId === "string")) {
      return {
        summary: labelFor(roster, input.agent),
        args,
        result: [],
        receipt: cards.delivered,
        body: "",
        copyText: delivered && typeof output === "string" ? output : "",
      };
    }
    return null;
  }
  return null;
}

/**
 * `interrupt_agent`'s card: the same two implementations as `send_message`, and
 * the same {@link labelFor}`(roster, target)` head for the Team one.
 */
function interruptAgentCard(
  input: unknown,
  output: unknown,
  failed: boolean,
  roster: ReturnType<typeof rosterFromMetadata>,
): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const cards = localeText().toolCards;
  if (typeof input.target === "string" && input.target !== "") {
    const value = structuredResult(output);
    if (!isRecord(value) || typeof value.previousStatus !== "string") return null;
    return { summary: labelFor(roster, input.target), args: [], result: [], receipt: cards.interrupted(value.previousStatus) };
  }
  if (typeof input.agent_id === "string" && input.agent_id !== "") {
    if (!/^interrupt requested for agent\b/u.test(receiptText(output))) return null;
    return {
      summary: input.agent_id,
      args: [],
      result: [],
      receipt: cards.interruptRequested,
      body: "",
      copyText: typeof output === "string" ? output : "",
    };
  }
  // DSH 0.2.2-rc.2+'s `interrupt_agent` (base disables it by default,
  // `tool-subagent-control.interrupt=false`): `{agent}` in, `{accepted}` out,
  // rendered as `interrupt requested for agent <name>`.
  if (typeof input.agent === "string" && input.agent !== "") {
    const value = structuredResult(output);
    const requested = typeof output === "string" && /^interrupt requested for agent\b/u.test(output);
    if (requested || (isRecord(value) && typeof value.accepted === "boolean")) {
      return {
        summary: labelFor(roster, input.agent),
        args: [],
        result: [],
        receipt: cards.interruptRequested,
        body: "",
        copyText: requested && typeof output === "string" ? output : "",
      };
    }
    return null;
  }
  return null;
}

/**
 * `spawn_teammate`'s card: the description is the subject (`context: fork`
 * marked), the prompt prose, and the created member's own status and model the
 * receipt.
 *
 * The subject is the description rather than the name because the name is a
 * lower-kebab-case wire identifier (DSH rejects anything else), while the
 * description is written in the reader's language. Keeping it in the head makes
 * the row read the same before and after the tool result arrives; the name is
 * still reachable from `list_agents` and the team panel.
 */
function spawnTeammateCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const name = input.name;
  const prompt = input.prompt;
  if (typeof name !== "string" || name === "" || typeof prompt !== "string") return null;
  const value = structuredResult(output);
  if (!isRecord(value) || !isRecord(value.member)) return null;
  const member = value.member;
  if (typeof member.target !== "string" || typeof member.status !== "string") return null;
  const cards = localeText().toolCards;
  const description = typeof input.description === "string" ? input.description : "";
  const subject = description === "" ? name : description;
  const args: ToolFieldEntry[] = [];
  if (description !== "") {
    args.push({ kind: "fact", label: cards.labels.description, value: description });
  }
  args.push(proseEntry(cards.labels.prompt, prompt));
  return {
    summary: input.context === "fork" ? `${subject} · ${cards.inheritsContext}` : subject,
    args,
    result: [],
    receipt: cards.created(member.status, typeof member.model === "string" ? member.model : ""),
  };
}

/**
 * `wait_agent`'s card: the head carries the duration, the receipt says how the
 * wait ended, and the `noProgress` explanation becomes prose.
 *
 * `timeout_ms` is DSH's own default of 30 000 when omitted
 * (`dsh-experimental-tool-agent-team/lib/index.js:336`); a value outside the
 * documented range is not a shape this card knows, so it falls back to L1.
 */
function waitAgentCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = structuredResult(output);
  if (!isRecord(value) || typeof value.timedOut !== "boolean") return null;
  const cards = localeText().toolCards;
  const timeout = isRecord(input) ? input.timeout_ms : undefined;
  let summary: string;
  if (timeout === undefined) {
    summary = cards.waitSeconds(30);
  } else if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0) {
    summary =
      timeout >= 60000 && timeout % 60000 === 0
        ? cards.waitMinutes(timeout / 60000)
        : cards.waitSeconds(Math.round(timeout / 1000));
  } else {
    return null;
  }
  let receipt = value.timedOut ? cards.timedOut : cards.progressed;
  const result: ToolFieldEntry[] = [];
  if (isRecord(value.noProgress)) {
    const reason = value.noProgress.reason;
    if (typeof reason === "string") {
      // A reason this table does not know stays verbatim: DSH's words are never
      // replaced by a guessed one.
      receipt = `${receipt} · ${reason === "no-active-peer" ? cards.noActivePeer : reason}`;
    }
    const message = value.noProgress.message;
    if (typeof message === "string" && message !== "") result.push(proseEntry("", message));
  }
  return { summary, args: [], result, receipt };
}

/**
 * `list_agents`' card: one line per member instead of one JSON blob.
 *
 * The Lead is listed but not counted: it is the main session, and a row that
 * says 「3 名成员」 while the array holds four entries would be the counting
 * mistake the team pill fixed in `d28b88d` (「成员计数排除主会话」). An old daemon's
 * plain text (`(no subagents)`) is not an array, so it keeps L1's body verbatim.
 */
function listAgentsCard(output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const rawValue = structuredResult(output);
  let value: unknown[] | undefined;
  let capacityReceipt = "";
  if (Array.isArray(rawValue)) {
    value = rawValue;
  } else if (isRecord(rawValue) && Array.isArray(rawValue.agents)) {
    value = rawValue.agents;
    const hasRunning = rawValue.running !== undefined;
    const hasLimit = rawValue.limit !== undefined;
    if (hasRunning !== hasLimit) return null;
    if (hasRunning && hasLimit) {
      if (
        typeof rawValue.running !== "number" ||
        !Number.isSafeInteger(rawValue.running) ||
        rawValue.running < 0 ||
        typeof rawValue.limit !== "number" ||
        !Number.isSafeInteger(rawValue.limit) ||
        rawValue.limit < 0
      ) {
        return null;
      }
      capacityReceipt = `${String(rawValue.running)}/${String(rawValue.limit)}`;
    }
  }
  if (value === undefined) return null;
  const cards = localeText().toolCards;
  const members: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    members.push(item);
  }
  // Two generations of the row shape. The older tool
  // (`dsh-experimental-tool-agent-team`) publishes `{target, role, status,
  // description?}`; the newer one (`dsh-tool-subagent-control`'s
  // `list-agents.ts`) publishes `{name, status, description?}` with no role,
  // and names a descendant by its path from the root (`lead` for the root).
  // A mixed array is neither shape; the row keeps its JSON.
  const rosterShaped = members.every((item) => typeof item.target === "string" && typeof item.role === "string" && typeof item.status === "string");
  const treeShaped = members.every((item) => item.target === undefined && item.role === undefined
    && typeof item.name === "string" && item.name !== "" && typeof item.status === "string");
  if (!rosterShaped && !treeShaped) return null;
  if (members.length === 0) return { summary: cards.noMembers, args: [], result: [], receipt: capacityReceipt };
  const lines = members.map((member) => {
    const parts = treeShaped
      ? [String(member.name), String(member.status)]
      : (() => {
        const target = String(member.target);
        const role = String(member.role);
        // The Lead's own row carries `target: "lead"` and `role: "lead"`;
        // writing it twice reads `lead · lead · running`, so the role is
        // dropped when it is the target's own name.
        return target === role ? [target, String(member.status)] : [target, role, String(member.status)];
      })();
    if (typeof member.description === "string" && member.description !== "") parts.push(member.description);
    return parts.join(" · ");
  });
  // Counted the same way as the team pill (`./team-polling`'s `teamMateCount`):
  // the Lead is not a teammate. The older shape marks it with `role`; the newer
  // one with the fixed root name `lead` (`dsh-subagent/src/names.ts`), which no
  // child may take.
  const teammates = treeShaped
    ? members.filter((member) => member.name !== "lead").length
    : members.filter((member) => member.role === "teammate").length;
  return {
    summary: teammates === 0 ? cards.leadOnly : localeText().team.memberCount(teammates),
    args: [],
    result: [proseEntry("", lines.join("\n"))],
    receipt: capacityReceipt,
  };
}

/** DSH's status line: `[status: <status>]` / `[status: <status>, <detail>]` (`dsh-tool-jobs/lib/index.js:46`). */
const JOB_STATUS_LINE = /^\[status: ([a-z]+)(?:, (.+))?\]$/u;

/** `exit code: 0` in the reader's words; any other detail DSH rendered stays verbatim. */
function jobDetailText(detail: string, cards: ToolCardsText): string {
  const exit = /^exit code: (-?\d+)$/u.exec(detail.trim());
  return exit === null ? detail : cards.exitCode(exit[1]);
}

/**
 * `job_output`'s card: the trailing `[status: …]` line becomes the receipt, the
 * rest stays the log in the code surface, and the copy control still hands over
 * the complete original output (status line included).
 *
 * `jobTitle` is the background job's own one-line description, resolved by the
 * bridge from DSH's `job/registered` + `tools/execute` pair (`job_id -> callId
 * -> description`) and carried on the row's metadata. It is the row's head when
 * present: `bash-70c2…` names a machine, while 「查看构建是否已开跑」 names the
 * work the reader asked for. The id then moves into the card as its first fact,
 * so the row still says which job answered.
 *
 * **A row exists before any result does.** A blocking read opens as `running`
 * for up to 600 s, and a canceled read never gets a result at all; both arrive
 * with no `output`. Returning null there was what printed `job_id: bash-20`
 * from L1 even though the title was already in metadata, so the card is built
 * from the call alone in that case — `output` stays L1's (there is nothing to
 * replace, and the row's own log arrives later on the result frame).
 *
 * A **failed** read is the other shape a reload leaves behind (the job the row
 * names is gone from the registry, or the id itself was rejected). It keeps the
 * Chinese labels and DSH's error text, and gets no receipt: a failure must never
 * read as a successful read.
 */
function jobOutputCard(
  input: unknown,
  output: unknown,
  failed: boolean,
  jobTitle: string | undefined,
  errorText: string,
): ToolMapping | null {
  if (!isRecord(input)) return null;
  const jobId = input.job_id;
  if (typeof jobId !== "string" || jobId === "") return null;
  const cards = localeText().toolCards;
  const title = jobTitle === undefined || jobTitle.trim() === "" ? undefined : jobTitle.trim();
  // The id is a fact only when the title took the head — otherwise the head
  // already says it. The knobs read as words, not as DSH's wire keys, on every
  // path: running, canceled, failed and completed.
  const args: ToolFieldEntry[] = [];
  if (title !== undefined) args.push(fieldEntry(cards.labels.id, jobId));
  if (typeof input.wait === "boolean") args.push(fieldEntry(cards.labels.wait, input.wait));
  if (typeof input.timeout_ms === "number") args.push(fieldEntry(cards.labels.timeoutMs, input.timeout_ms));
  if (failed) {
    const body = errorText !== ""
      ? errorText
      : typeof output === "string" ? output.replace(/\n+$/u, "") : "";
    return {
      summary: title ?? jobId,
      args,
      result: [],
      // No invented status word: DSH's status line is not a part of a failure.
      receipt: "",
      body,
      ...(typeof output === "string" ? { copyText: output } : {}),
    };
  }
  if (typeof output !== "string") {
    // Still running (or canceled): the head, the id and the knobs are the whole
    // answer the call itself carries. `body`/`copyText` are deliberately absent
    // so L1's own value — nothing yet — is left alone instead of being blanked.
    return { summary: title ?? jobId, args, result: [], receipt: "" };
  }
  const lines = output.split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end -= 1;
  // An empty read is still a read: the row belongs to a job that has not written
  // anything yet, and DSH's own text (often "(no new output)") is the body.
  const statusLine = end === 0 ? null : JOB_STATUS_LINE.exec(lines[end - 1].trim());
  const status = statusLine === null ? "" : (cards.jobStatuses[statusLine[1]] ?? statusLine[1]);
  const detail = statusLine === null || statusLine[2] === undefined ? "" : jobDetailText(statusLine[2], cards);
  // Without the status line there is no receipt to show — never a made-up one.
  // The card is still drawn: the row's head and log are the answer.
  const receipt = status === "" ? "" : detail === "" ? status : `${status} · ${detail}`;
  return {
    summary: title ?? jobId,
    args,
    result: [],
    receipt,
    body: statusLine === null ? output.replace(/\n+$/u, "") : lines.slice(0, end - 1).join("\n").replace(/\n+$/u, ""),
    copyText: output,
  };
}

/** `job_kill`'s card: the job id is the head, DSH's one-line receipt the card. */
function jobKillCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const jobId = input.job_id;
  if (typeof jobId !== "string" || jobId === "") return null;
  if (!/^requested cancellation of job\b/u.test(receiptText(output))) return null;
  // The model's reason (60/62 real calls carry one) is the only explanation for
  // *why* the job was killed; L1's own rule decides fact vs prose.
  const reason = input.reason;
  return {
    summary: jobId,
    args: typeof reason === "string" && reason !== "" ? [fieldEntry("reason", reason)] : [],
    result: [],
    receipt: localeText().toolCards.cancellationRequested,
    body: "",
    copyText: typeof output === "string" ? output : "",
  };
}

/**
 * `mcp_call_tool`'s card: the proxied `server/tool` is the subject, and the
 * `arguments` object is split by L1's own rules instead of printed as one blob.
 * The result is left to L1 — the proxied server decides its shape.
 */
function mcpCallToolCard(input: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const server = typeof input.server === "string" && input.server !== ""
    ? input.server
    : typeof input.ServerName === "string" && input.ServerName !== ""
      ? input.ServerName
      : "";
  const tool = typeof input.tool === "string" && input.tool !== ""
    ? input.tool
    : typeof input.ToolName === "string" && input.ToolName !== ""
      ? input.ToolName
      : "";
  if (server === "" || tool === "") return null;
  const argsValue = input.arguments !== undefined ? input.arguments : input.Arguments;
  if (argsValue !== undefined && !isRecord(argsValue)) return null;
  return {
    summary: `${server}/${tool}`,
    args: isRecord(argsValue) ? fieldEntries(argsValue) : [],
  };
}

/**
 * `read_image`'s card: the head names the file. The image itself is not drawn
 * here — the plugin emits it as its own assistant message
 * (`server/timeline.ts`'s `imageRows`), so drawing it again would duplicate it.
 */
function readImageCard(input: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input) || typeof input.file_path !== "string") return null;
  const path = input.file_path.trim();
  if (path === "") return null;
  return { summary: baseName(path) };
}

/**
 * `run_code`'s card: the description titles the row and the program is a code
 * block, not prose — re-wrapping source into prose makes it unreadable.
 */
function runCodeCard(input: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input) || typeof input.code !== "string" || input.code === "") return null;
  return {
    summary: typeof input.description === "string" ? input.description : "",
    args: [{ kind: "code", label: localeText().toolCards.labels.code, value: input.code }],
  };
}

/* -------------------------------------------------------------------------- */
/* `skill`: the loaded instruction block, untangled from its model-facing frame */
/* -------------------------------------------------------------------------- */

/**
 * The parts of `renderSkillContent()`'s text that the skill card draws.
 *
 * The session never carries the tool's structured value. `skill` returns
 * `{name, provider, resourceBase, content}` (`dsh-tool-skill/lib/index.js:879-885`),
 * but its `render` hands the model a single text block
 * (`dsh-tool-skill/lib/index.js:863`), and `tool/result` has no `value` field —
 * `ToolResultMessage` is content blocks only. So this text is the only source,
 * and it is a fixed frame (`dsh-skill/lib/index.js:57-81`):
 *
 * ```
 * <skill_content name="…">
 * <skill_resources>
 * <one hint line>
 * <one English instruction line>
 * </skill_resources>
 *
 * <skill_instructions>
 * …body…
 * </skill_instructions>
 * </skill_content>
 * ```
 */
interface SkillContentText {
  /** The skill's name, decoded from the `name` attribute. */
  name: string;
  /**
   * The base directory / base URL / opaque resource description, decoded.
   *
   * "" for the provider-managed hint, which names a provider and no location.
   */
  location: string;
  /**
   * The provider, decoded — **only** when the hint itself names it.
   *
   * `Resources for this skill are managed by provider "X".` is the one form that
   * carries a provider (`renderResourceHint`'s `base === undefined` arm); the
   * directory, URL and opaque-description hints carry the location alone. The
   * card therefore leaves 提供方 out rather than deriving it from the skill name.
   */
  provider: string;
  /** `<skill_instructions>`'s body, byte for byte: a skill is shown, not translated. */
  instructions: string;
}

/** The frame's opening: the name attribute and the resources wrapper, on their own lines. */
const SKILL_OPEN = /^<skill_content name="([^"]*)">\n<skill_resources>\n/u;
/** What separates the hint lines from the instruction body. */
const SKILL_RESOURCES_END = "\n</skill_resources>\n\n<skill_instructions>\n";
/** The frame's closing, which must be the last thing in the text. */
const SKILL_TAIL = "\n</skill_instructions>\n</skill_content>";
/**
 * The provider-managed hint: the one form that names a provider
 * (`renderResourceHint`'s `base === undefined` arm).
 */
const SKILL_PROVIDER_HINT = /^Resources for this skill are managed by provider "(.*)"\.$/u;
/** The three hints that name a location instead, and no provider. */
const SKILL_LOCATION_HINT = /^(?:Base directory for this skill|Base URL for this skill|Resources for this skill): (.*)$/u;
/**
 * The second line DSH renders under every hint, one per hint family.
 *
 * `renderResourceHint` returns exactly two lines: the hint and one of these
 * sentences. Pinning them makes the resources block's length and shape part of
 * the recognised frame, so a text that happens to open with a `Base directory`
 * line but carries something else beside it falls back instead of being
 * half-read.
 */
const SKILL_HINT_NOTES: ReadonlySet<string> = new Set([
  "Load referenced resources only as needed.",
  "Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.",
  "Resolve relative URLs mentioned by this skill against the base URL before using them. Load referenced resources only as needed.",
]);

/**
 * Decode the entities DSH puts in the skill frame.
 *
 * `escapeAttr` escapes `&`, `"` and `<` in the name attribute and `escapeText`
 * escapes `&`, `<` and `>` in the hint prose, so a skill cannot open or close
 * the framing tags itself. The card shows the decoded value — a reader never
 * needs to see `&amp;` — while the copy control still carries the escaped
 * original. `&amp;` is replaced last: reversing the escaping order is what keeps
 * a literal `&lt;` in a path reading as `&lt;` instead of `<`.
 */
function decodeSkillText(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

/**
 * Read `renderSkillContent()`'s frame, or return null.
 *
 * Deliberately strict: the text is the recognised frame or it is nothing. A
 * missing `<skill_content name="…">` opening, a missing resources wrapper, a
 * resources block that is not exactly the two lines DSH renders (one known hint
 * plus its known note), or a missing instruction body all return null — and null
 * keeps L1's generic card, which prints the text verbatim. A frame DSH changes
 * later costs the card, never the bytes; the alternative (reading the first
 * line that looks familiar and guessing the rest) would silently drop part of a
 * skill.
 */
function parseSkillContent(text: string): SkillContentText | null {
  const open = SKILL_OPEN.exec(text);
  if (open === null) return null;
  const hintsEnd = text.indexOf(SKILL_RESOURCES_END, open[0].length);
  if (hintsEnd < 0) return null;
  const bodyStart = hintsEnd + SKILL_RESOURCES_END.length;
  // The tail must be the *last* thing in the text, which is also what makes a
  // body that happens to contain the closing frame fail closed instead of
  // cutting the skill in half.
  const trimmed = text.trimEnd();
  const bodyEnd = trimmed.lastIndexOf(SKILL_TAIL);
  if (bodyEnd < bodyStart || bodyEnd !== trimmed.length - SKILL_TAIL.length) return null;
  // The resources block is exactly two lines: the hint, then its note. Anything
  // else (an extra line, a missing one, a note DSH does not write) is a shape
  // this card does not know.
  const hints = text.slice(open[0].length, hintsEnd).split("\n");
  if (hints.length !== 2) return null;
  const hint = hints[0] ?? "";
  const note = hints[1] ?? "";
  if (!SKILL_HINT_NOTES.has(note)) return null;
  let location = "";
  let provider = "";
  const managed = SKILL_PROVIDER_HINT.exec(hint);
  if (managed !== null) {
    provider = decodeSkillText(managed[1] ?? "");
  } else {
    const located = SKILL_LOCATION_HINT.exec(hint);
    if (located === null) return null;
    location = decodeSkillText(located[1] ?? "");
  }
  const name = decodeSkillText(open[1] ?? "");
  if (name === "") return null;
  return {
    name,
    location,
    provider,
    instructions: text.slice(bodyStart, bodyEnd),
  };
}

/**
 * The first level-1 Markdown heading of a skill's instruction body, or "".
 *
 * A skill's body is its own document, and the first `# ` line is the title its
 * author gave it (`# DSH 多代理编排细节`, `# 共享浏览器`) — a reader-facing name,
 * while the wire `name` is a lower-kebab identifier chosen for the tool call
 * (`dsh-orchestration`). Only a real level-1 heading counts: `## x` and `#x`
 * are not one, and a `# ` line with nothing after it yields "" rather than a
 * later heading, so the rule stays "the first one, or none".
 *
 * Fenced code blocks are body, not document structure: a `# ` line inside one is
 * a shell comment (`# 安装依赖`), and titling the card with it would name the
 * skill after its install step. A fence opens and closes on a line starting with
 * three backticks; headings are read only between fences.
 */
function skillHeading(instructions: string): string {
  let inFence = false;
  for (const line of instructions.split("\n")) {
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.startsWith("# ")) continue;
    return line.slice(2).trim();
  }
  return "";
}

/**
 * `skill`'s card: the skill's own title in the head, then its wire name, where
 * its resources live, who provides it, and the instructions themselves.
 *
 * The English around the body (`<skill_content>`, `<skill_resources>`,
 * `Base directory for this skill: …`, `Resolve relative paths …`,
 * `<skill_instructions>`) is model-facing prose, not something a phone reader
 * needs; the body is the answer the call produced, so it stays verbatim and
 * untranslated. The frame is not lost: `copyText` is the complete original
 * output and `body` is cleared so the same frame is not printed a second time.
 *
 * Name, location and provider are `fact` entries: they sit beside their label on
 * one line instead of each claiming a label line and a block. The wire name is
 * kept as a fact even when the head shows the title, because the title is prose
 * the model wrote and `/name` calls need the identifier.
 */
function skillCard(output: unknown, failed: boolean): ToolMapping | null {
  if (failed || typeof output !== "string") return null;
  const parsed = parseSkillContent(output);
  if (parsed === null) return null;
  const cards = localeText().toolCards.skillCard;
  const result: ToolFieldEntry[] = [{ kind: "fact", label: cards.name, value: parsed.name }];
  if (parsed.location !== "") result.push({ kind: "fact", label: cards.location, value: parsed.location });
  if (parsed.provider !== "") result.push({ kind: "fact", label: cards.provider, value: parsed.provider });
  if (parsed.instructions !== "") result.push(proseEntry(cards.instructions, parsed.instructions));
  const title = skillHeading(parsed.instructions);
  return {
    // The body's own title when it has one, the wire name otherwise: a skill
    // without a level-1 heading is still named correctly, just not prettily.
    summary: title === "" ? parsed.name : title,
    // The head already names the skill; the call's own `name` argument would
    // print the same word twice (the name has its own fact row below), and every
    // other entry comes from the result.
    args: [],
    result,
    receipt: "",
    // `buildFields` put the whole frame here; the card replaces it.
    body: "",
    copyText: output,
    // Every entry comes from the result half, so the 「结果」caption would be a
    // heading over the whole card.
    hideResultCaption: true,
  };
}

const QUESTION_RECOMMENDED_PREFIX = /^(?:\(recommended\)|\[recommended\]|（推荐）|【推荐】)\s*/i;
const QUESTION_RECOMMENDED_SUFFIX = /\s*(?:\(recommended\)|\[recommended\]|（推荐）|【推荐】)$/i;
const QUESTION_SKIPPED_TEXT = "user skipped";

interface ParsedQuestionEntry {
  question: string;
  options: string[];
  multiSelect: boolean;
}

function parseQuestionEntries(input: unknown): ParsedQuestionEntry[] | null {
  if (!isRecord(input) || !Array.isArray(input.questions) || input.questions.length === 0) return null;
  const entries: ParsedQuestionEntry[] = [];
  for (const raw of input.questions) {
    if (!isRecord(raw) || typeof raw.question !== "string" || raw.question.trim() === "") return null;
    const options: string[] = [];
    if (Array.isArray(raw.options)) {
      for (const option of raw.options) {
        if (typeof option === "string") {
          const trimmed = option.trim();
          if (trimmed !== "") options.push(trimmed);
        } else if (isRecord(option) && typeof option.label === "string" && option.label.trim() !== "") {
          const label = option.label.trim();
          const desc = typeof option.description === "string" ? option.description.trim() : "";
          options.push(desc !== "" ? `${label} — ${desc}` : label);
        } else {
          return null;
        }
      }
    }
    entries.push({
      question: raw.question.trim(),
      options,
      multiSelect: raw.is_multi_select === true || raw.isMultiSelect === true || raw.multiSelect === true,
    });
  }
  return entries.length > 0 ? entries : null;
}

function extractQuestionOutputText(output: unknown): string {
  if (typeof output === "string") return output.trim();
  if (isRecord(output) && typeof output.output === "string") return output.output.trim();
  return "";
}

function formatQuestionOption(raw: string, recommendedTag: string): { text: string; clean: string } {
  const prefixMatch = QUESTION_RECOMMENDED_PREFIX.exec(raw);
  if (prefixMatch) {
    const rest = raw.slice(prefixMatch[0].length).trim();
    if (rest !== "") return { text: `[${recommendedTag}] ${rest}`, clean: rest };
  }
  const suffixMatch = QUESTION_RECOMMENDED_SUFFIX.exec(raw);
  if (suffixMatch) {
    const rest = raw.slice(0, suffixMatch.index).trim();
    if (rest !== "") return { text: `[${recommendedTag}] ${rest}`, clean: rest };
  }
  return { text: raw, clean: raw };
}

function humanizeQuestionAnswer(entry: ParsedQuestionEntry, raw: string, recommendedTag: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (/^\d+$/u.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    if (idx >= 0 && idx < entry.options.length) {
      return formatQuestionOption(entry.options[idx]!, recommendedTag).clean;
    }
  }
  if (entry.multiSelect && /^\d+(?:\s*[,，、\s]\s*\d+)+$/u.test(trimmed)) {
    const indices = trimmed
      .split(/[,，、\s]+/u)
      .filter(Boolean)
      .map((part) => Number(part) - 1);
    if (indices.length > 0 && indices.every((idx) => idx >= 0 && idx < entry.options.length)) {
      return indices.map((idx) => formatQuestionOption(entry.options[idx]!, recommendedTag).clean).join(" · ");
    }
  }
  return trimmed;
}

/**
 * Structured Q&A card for `ask_question` (Antigravity ACP native question cards)
 * and `ask_user_question` when carried as an `unknown` tool call:
 * - Head summary shows the question prompt (or `N questions · first prompt`).
 * - Expanded block lays out question type, prompt, numbered choices, and any
 *   recorded answer instead of a raw `questions: [...]` JSON dump.
 */
function askQuestionCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const entries = parseQuestionEntries(input);
  if (entries === null) return null;
  const qc = localeText().toolCards.questionCard;
  const multi = entries.length > 1;
  const args: ToolFieldEntry[] = [];
  const copyLines: string[] = [];

  entries.forEach((entry, index) => {
    const n = index + 1;
    const modeLabel =
      entry.options.length === 0
        ? qc.freeText
        : entry.multiSelect
          ? qc.multiSelect
          : qc.singleSelect;
    args.push(proseEntry(multi ? qc.questionIndex(n) : qc.question, entry.question));
    args.push({ kind: "fact", label: qc.mode, value: modeLabel });
    if (entry.options.length > 0) {
      args.push({ kind: "fact", label: qc.optionCount, value: String(entry.options.length) });
      const formattedOptions = entry.options.map(
        (opt, optIdx) => `${String(optIdx + 1)}. ${formatQuestionOption(opt, qc.recommended).text}`,
      );
      args.push(proseEntry(multi ? qc.optionsIndex(n) : qc.options, formattedOptions.join("\n")));
      copyLines.push(`${multi ? `${String(n)}. ` : ""}${entry.question}\n${formattedOptions.join("\n")}`);
    } else {
      copyLines.push(`${multi ? `${String(n)}. ` : ""}${entry.question}`);
    }
  });

  const outputText = extractQuestionOutputText(output);
  const result: ToolFieldEntry[] = [];
  let receipt = "";
  if (outputText !== "") {
    if (/^[ \t]*A\d+:/mu.test(outputText)) {
      const blocks = outputText.split(/\r?\n(?=[ \t]*A\d+:)/u);
      if (blocks.length !== entries.length) return null;
      const byIndex = new Map<number, string>();
      for (const block of blocks) {
        const match = /^A([1-9]\d*):([\s\S]*)$/u.exec(block);
        if (!match) return null;
        const index = Number(match[1]) - 1;
        const answer = match[2].trim();
        if (index >= entries.length || byIndex.has(index) || answer === "") return null;
        byIndex.set(index, answer);
      }
      if (!multi && entries[0].options.length === 0 && byIndex.get(0)?.toLowerCase() !== QUESTION_SKIPPED_TEXT) {
        return null;
      }
      const values = [...byIndex.values()];
      if (values.every((value) => value.toLowerCase() === QUESTION_SKIPPED_TEXT)) {
        receipt = qc.skipped;
      } else {
        entries.forEach((entry, index) => {
          const rawAnswer = byIndex.get(index);
          if (!rawAnswer) return;
          const display =
            rawAnswer.toLowerCase() === QUESTION_SKIPPED_TEXT
              ? qc.skipped
              : humanizeQuestionAnswer(entry, rawAnswer, qc.recommended);
          if (display !== "") {
            result.push(proseEntry(multi ? qc.answerIndex(index + 1) : qc.answer, display));
            copyLines.push(`${multi ? qc.answerIndex(index + 1) : qc.answer}: ${display}`);
          }
        });
      }
    } else if (outputText.toLowerCase() === QUESTION_SKIPPED_TEXT) {
      receipt = qc.skipped;
    } else {
      const display =
        entries.length === 1
          ? humanizeQuestionAnswer(entries[0]!, outputText, qc.recommended)
          : outputText;
      result.push(proseEntry(qc.answer, display));
      copyLines.push(`${qc.answer}: ${display}`);
    }
  }

  const firstQuestion = entries[0]!.question;
  return {
    summary: multi ? qc.multiSummary(entries.length, firstQuestion) : firstQuestion,
    args,
    result,
    receipt,
    body: "",
    copyText: copyLines.join("\n\n"),
    hideResultCaption: false,
  };
}

/* -------------------------------------------------------------------------- */
/* The 17 rows that still printed their wire name (2026-11-07)                */
/* -------------------------------------------------------------------------- */

/**
 * A required, non-empty string field, or undefined when the payload is not the
 * shape this tool documents. Mappers below use it to refuse a guess: every
 * required id is checked by name and type before a card claims the row.
 */
function requiredString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The full original output for the copy control, byte for byte. */
function mappingCopy(output: unknown): string {
  return typeof output === "string" ? output : stringifyValue(output, true);
}

/**
 * `dsh-prime-memory` renders its successful result as one fixed Chinese
 * sentence; Paseo only ever sees that `message.content` text (the tools have no
 * `presentationMeta`), so the cards below parse the sentence, not a JSON shape.
 * A `notice` (refusal / disabled feature / custom sentence) does not match and
 * keeps L1, which is where the original sentence stays visible.
 */
const MEMORY_UPDATED_LINE = /^已修订记忆,新版本 ([^()\n]+)\(旧版 ([^()\n]+) 已退场可恢复\)$/u;
/** `memory_reproject`'s default render sentence (`dist/tools/index.js:1207-1213`). */
const MEMORY_REPROJECT_LINE = /^已入队 (\d+) 个重投作业(?:\(跳过不存在 (\d+) 条\))?$/u;
/** `memory_migrate_relation`'s default render sentence (`dist/tools/index.js:1275-1282`). */
const MEMORY_MIGRATED_LINE = /^关系已迁移:(\d+) 条旧边闭合,(\d+) 条新边 active;源记录 ([^;\s。]+)$/u;

/** `memory_update`'s card: the record id in the head, the new text in prose. */
function memoryUpdateCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const recordId = requiredString(input, "record_id");
  if (recordId === undefined || typeof input.content !== "string") return null;
  const text = typeof output === "string" ? output.trim() : "";
  const matched = MEMORY_UPDATED_LINE.exec(text);
  if (matched === null) return null;
  const cards = localeText().toolCards;
  return {
    summary: recordId,
    args: [
      { kind: "fact", label: cards.labels.id, value: recordId },
      ...(input.content === "" ? [] : [proseEntry(cards.labels.content, input.content)]),
    ],
    result: [],
    receipt: cards.memoryUpdated(matched[1]),
    // The render sentence is the receipt; keeping it in the body would print
    // the same confirmation twice (the `send_message` sentence-receipt rule).
    body: "",
    copyText: mappingCopy(output),
  };
}

/** `memory_migrate_relation`'s card: `from → new target` in the head. */
function memoryMigrateRelationCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const from = requiredString(input, "from_node_id");
  const relation = requiredString(input, "relation");
  const oldTo = requiredString(input, "old_to_node_id");
  const newTo = requiredString(input, "new_to_node_id");
  const sources = input.source_record_ids;
  if (
    from === undefined ||
    relation === undefined ||
    oldTo === undefined ||
    newTo === undefined ||
    !Array.isArray(sources) ||
    sources.length === 0 ||
    sources.some((id) => typeof id !== "string" || id === "")
  ) {
    return null;
  }
  const text = typeof output === "string" ? output.trim() : "";
  const matched = MEMORY_MIGRATED_LINE.exec(text);
  if (matched === null) return null;
  const cards = localeText().toolCards;
  return {
    summary: `${from} → ${newTo} · ${relation}`,
    args: [
      { kind: "fact", label: cards.labels.relation, value: relation },
      { kind: "fact", label: cards.labels.target, value: oldTo },
      { kind: "json", label: cards.labels.records, value: stringifyValue(sources, true) },
    ],
    result: [],
    receipt: cards.memoryMigrated(Number(matched[1]), Number(matched[2])),
    body: "",
    copyText: mappingCopy(output),
  };
}

/** `memory_reproject`'s card: how many records, and how many jobs were queued. */
function memoryReprojectCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const ids = input.record_ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== "string" || id === "")
  ) {
    return null;
  }
  const text = typeof output === "string" ? output.trim() : "";
  const matched = MEMORY_REPROJECT_LINE.exec(text);
  if (matched === null) return null;
  const cards = localeText().toolCards;
  return {
    summary: cards.recordCount(ids.length),
    args: [{ kind: "json", label: cards.labels.records, value: stringifyValue(ids, true) }],
    result: [],
    receipt: cards.memoryQueued(Number(matched[1]), matched[2] === undefined ? 0 : Number(matched[2])),
    body: "",
    copyText: mappingCopy(output),
  };
}

/** `plugin_manager`'s card: the action and its target in the head, its outcome a receipt. */
function pluginManagerCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const action = requiredString(input, "action");
  if (action === undefined) return null;
  const cards = localeText().toolCards;
  const actionWord = cards.pluginActions[action];
  if (actionWord === undefined) return null;
  const target = typeof input.target === "string" && input.target !== "" ? input.target : "";
  const baseArgs: ToolFieldEntry[] = [];
  if (target !== "") baseArgs.push({ kind: "fact", label: cards.labels.target, value: target });
  for (const key of ["enabled", "runtimeVersion", "acceptRisk", "approvedBuilds", "registry", "offset", "limit"] as const) {
    if (input[key] !== undefined) baseArgs.push(fieldEntry(key, input[key]));
  }
  const value = structuredResult(output);
  if (action === "list_plugins" || action === "list_bundles") {
    // The documented list shape: `{entries, total, nextOffset}`. Anything else
    // keeps L1 rather than inventing a count.
    if (!isRecord(value) || !Array.isArray(value.entries) || typeof value.total !== "number") return null;
    // Each entry is one visible code entry in the manager's own order. The entry
    // objects are drawn whole: their fields differ between plugins and bundles,
    // so naming a preferred subset here would silently drop keys. The total is
    // always the first result entry so even an empty page draws a card and
    // keeps the copy control (fields must not be null, or copyText is lost).
    const result: ToolFieldEntry[] = [
      { kind: "fact", label: cards.labels.records, value: String(value.total) },
      ...value.entries.map((entry) => ({
        kind: "json" as const,
        label: "",
        value: stringifyValue(entry, true),
      })),
    ];
    return {
      summary: `${actionWord} · ${cards.pluginListed(value.total)}`,
      args: baseArgs,
      result,
      receipt: "",
      copyText: mappingCopy(output),
    };
  }
  if (action === "list_version_exemptions") {
    // Its payload is `{runtimeVersion, ...manager.listVersionExemptions()}`, a
    // shape the manager does not document here: render the record's own keys
    // (never a guessed subset) so the card and its copy control stay usable.
    if (!isRecord(value)) return null;
    return {
      summary: actionWord,
      args: baseArgs,
      result: fieldEntries(value),
      receipt: "",
      copyText: mappingCopy(output),
    };
  }
  // set/install/remove: `withNextStep` adds `application` on the manager's
  // `{application, ...}` result; the word is the whole receipt a reader needs.
  if (!isRecord(value) || typeof value.application !== "string") return null;
  const application = cards.pluginApplications[value.application] ?? value.application;
  return {
    summary: target === "" ? actionWord : `${actionWord} · ${target}`,
    args: baseArgs,
    result: [],
    receipt: application,
    copyText: mappingCopy(output),
  };
}

/** The schedule task's recurrence in the tool's own vocabulary, or "". */
function scheduleRuleText(task: Record<string, unknown>): string {
  const kind = typeof task.kind === "string" ? task.kind : "";
  const parts: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value !== "") parts.push(value);
  };
  switch (kind) {
    case "rrule":
      push(task.rrule);
      break;
    case "cron":
      push(task.expression);
      push(task.timeZone);
      break;
    case "every":
      if (typeof task.everySeconds === "number") parts.push(`${String(task.everySeconds)}s`);
      break;
    case "after":
      if (typeof task.afterSeconds === "number") parts.push(`${String(task.afterSeconds)}s`);
      break;
    case "daily":
      push(task.time);
      push(task.timeZone);
      break;
    case "weekly":
      push(task.time);
      push(task.timeZone);
      if (Array.isArray(task.weekdays)) {
        const days = task.weekdays.filter((day): day is number => typeof day === "number");
        if (days.length > 0) parts.push(days.join(","));
      }
      break;
    case "at":
      push(task.scheduledAt);
      break;
    default:
      return "";
  }
  return parts.length === 0 ? "" : `${kind} · ${parts.join(" · ")}`;
}

/** A schedule task's documented fields as card entries. */
function scheduleTaskEntries(task: Record<string, unknown>, cards: ToolCardsText): ToolFieldEntry[] {
  const entries: ToolFieldEntry[] = [];
  if (typeof task.status === "string") {
    entries.push({
      kind: "fact",
      label: cards.labels.status,
      value: cards.scheduleStatuses[task.status] ?? task.status,
    });
  }
  if (typeof task.scheduledAtLocal === "string" && task.scheduledAtLocal !== "") {
    entries.push({ kind: "fact", label: cards.labels.nextRun, value: task.scheduledAtLocal });
  }
  const rule = scheduleRuleText(task);
  if (rule !== "") entries.push({ kind: "text", label: cards.labels.rule, value: rule });
  if (typeof task.prompt === "string" && task.prompt !== "") {
    entries.push(proseEntry(cards.labels.prompt, task.prompt));
  }
  if (isRecord(task.target)) {
    entries.push({ kind: "json", label: cards.labels.target, value: stringifyValue(task.target, true) });
  }
  return entries;
}

/** `schedule_view`'s card: the task title in the head, its documented fields below. */
function scheduleViewCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const id = requiredString(input, "id");
  if (id === undefined) return null;
  const value = structuredResult(output);
  if (!isRecord(value)) return null;
  const cards = localeText().toolCards;
  if (value.code === "schedule_not_found" && typeof value.id === "string") {
    return {
      summary: id,
      args: [{ kind: "fact", label: cards.labels.id, value: id }],
      result: [],
      receipt: cards.scheduleNotFound,
      copyText: mappingCopy(output),
    };
  }
  if (
    typeof value.id !== "string" ||
    typeof value.title !== "string" ||
    typeof value.status !== "string"
  ) {
    return null;
  }
  return {
    summary: value.title,
    args: [{ kind: "fact", label: cards.labels.id, value: value.id }],
    result: scheduleTaskEntries(value, cards),
    receipt: "",
    copyText: mappingCopy(output),
  };
}

/** `schedule_edit`'s card: updated/deleted/not-found/conflict all have a receipt. */
function scheduleEditCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input)) return null;
  const id = requiredString(input, "id");
  const action = requiredString(input, "action");
  if (id === undefined || action === undefined || (action !== "update" && action !== "delete")) return null;
  const value = structuredResult(output);
  if (!isRecord(value)) return null;
  const cards = localeText().toolCards;
  const args: ToolFieldEntry[] = [
    { kind: "fact", label: cards.labels.id, value: id },
    { kind: "fact", label: cards.labels.action, value: cards.scheduleActions[action] ?? action },
  ];
  if (value.code === "schedule_not_found" && typeof value.id === "string") {
    return { summary: id, args, result: [], receipt: cards.scheduleNotFound, copyText: mappingCopy(output) };
  }
  if (value.code === "schedule_conflict" && typeof value.id === "string") {
    return { summary: id, args, result: [], receipt: cards.scheduleConflict, copyText: mappingCopy(output) };
  }
  if (value.deleted === true && typeof value.id === "string") {
    return { summary: id, args, result: [], receipt: cards.scheduleDeleted, copyText: mappingCopy(output) };
  }
  if (
    typeof value.id !== "string" ||
    typeof value.title !== "string" ||
    typeof value.status !== "string"
  ) {
    return null;
  }
  return {
    summary: value.title,
    args,
    result: scheduleTaskEntries(value, cards),
    receipt: cards.scheduleUpdated,
    copyText: mappingCopy(output),
  };
}

/**
 * The `remote_*` family's input shapes.
 *
 * The wire definitions were captured from a real `request/header` on this
 * machine (87 tools; see `docs/research/table-labels.md`). No real `tool/call`
 * for this family exists in any session log, so the cards below claim the
 * **input** only and read an output receipt only where the tool's own
 * description names the field (`sessionId`, `localPath`/`bytes`, `path`/`bytes`,
 * `accepted`, `operationId`). Everything else keeps L1's result rendering.
 */
function remoteInput(input: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  for (const field of fields) {
    if (requiredString(input, field) === undefined) return null;
  }
  return input;
}

/** The shared id args of a remote session operation, localized and filtered. */
function remoteArgs(input: Record<string, unknown>, cards: ToolCardsText): ToolFieldEntry[] {
  const pairs: [string, unknown][] = [
    [cards.labels.host, input.hostId],
    [cards.labels.workspace, input.workspaceId],
    [cards.labels.session, input.sessionId],
    [cards.labels.operation, input.operationId],
  ];
  return pairs
    .filter(([, value]) => typeof value === "string" && value !== "")
    .map(([label, value]) => fieldEntry(label, value));
}

/** `remote_list_hosts`: no arguments; the head names the list itself. */
function remoteListHostsCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input) || Object.keys(input).length !== 0) return null;
  return { summary: localeText().toolCards.remoteAllHosts, copyText: mappingCopy(output) };
}

/** `remote_list_workspaces`: one host in the head. */
function remoteListWorkspacesCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId"]);
  if (value === null) return null;
  const cards = localeText().toolCards;
  return {
    summary: String(value.hostId),
    args: [{ kind: "fact", label: cards.labels.host, value: String(value.hostId) }],
    copyText: mappingCopy(output),
  };
}

/** `remote_list_sessions`: host/workspace in the head, paging knobs as facts. */
function remoteListSessionsCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId"]);
  if (value === null) return null;
  const cards = localeText().toolCards;
  const args = remoteArgs(value, cards);
  if (typeof value.offset === "number") args.push(fieldEntry("offset", value.offset));
  if (typeof value.limit === "number") args.push(fieldEntry("limit", value.limit));
  return { summary: `${String(value.hostId)} / ${String(value.workspaceId)}`, args, copyText: mappingCopy(output) };
}

/** `remote_read_session`: the session in the head, its bounds as facts. */
function remoteReadSessionCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "sessionId"]);
  if (value === null) return null;
  const cards = localeText().toolCards;
  const args = remoteArgs(value, cards);
  if (typeof value.maxMessages === "number") args.push(fieldEntry("maxMessages", value.maxMessages));
  if (isRecord(value.cursor)) args.push({ kind: "json", label: "cursor", value: stringifyValue(value.cursor, true) });
  return { summary: String(value.sessionId), args, copyText: mappingCopy(output) };
}

/** `remote_create_session`: the workspace in the head; a `sessionId` receipt when present. */
function remoteCreateSessionCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "operationId"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || typeof result.sessionId !== "string") return null;
  const cards = localeText().toolCards;
  return {
    summary: String(value.workspaceId),
    args: remoteArgs(value, cards),
    result: [],
    receipt: cards.remoteCreated(result.sessionId),
    copyText: mappingCopy(output),
  };
}

/** `remote_send_message`: the message in prose, "sent (queued)" as the receipt. */
function remoteSendMessageCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "sessionId", "operationId", "message"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || result.accepted !== true) return null;
  const cards = localeText().toolCards;
  const args = remoteArgs(value, cards);
  if (typeof value.message === "string" && value.message !== "") {
    args.push(proseEntry(cards.labels.message, value.message));
  }
  const sessionId = String(value.sessionId);
  const preview = isOpaqueId(sessionId) ? firstReadableLine(String(value.message)) : "";
  return {
    summary: preview !== "" ? preview : sessionId,
    args,
    result: [],
    receipt: cards.remoteSent,
    copyText: mappingCopy(output),
  };
}

/** `remote_interrupt_session`: "interrupt requested" as the receipt. */
function remoteInterruptSessionCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "sessionId", "operationId"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || result.accepted !== true) return null;
  const cards = localeText().toolCards;
  return {
    summary: String(value.sessionId),
    args: remoteArgs(value, cards),
    result: [],
    receipt: cards.interruptRequested,
    copyText: mappingCopy(output),
  };
}

/** `remote_wait_sessions`: how many sessions are being observed. */
function remoteWaitSessionsCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed || !isRecord(input) || !Array.isArray(input.targets)) return null;
  const targets = input.targets;
  if (targets.length === 0 || targets.length > 8) return null;
  for (const target of targets) {
    if (
      !isRecord(target) ||
      requiredString(target, "hostId") === undefined ||
      requiredString(target, "backend") === undefined ||
      requiredString(target, "workspaceId") === undefined ||
      requiredString(target, "sessionId") === undefined
    ) {
      return null;
    }
  }
  const cards = localeText().toolCards;
  const args: ToolFieldEntry[] = [{ kind: "json", label: cards.labels.targets, value: stringifyValue(targets, true) }];
  if (typeof input.timeoutMs === "number") args.push(fieldEntry(cards.labels.timeout, input.timeoutMs));
  return { summary: cards.remoteTargets(targets.length), args, copyText: mappingCopy(output) };
}

/** `remote_download_file`: the file's basename in the head; `localPath`+`bytes` receipt. */
function remoteDownloadFileCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "sessionId", "path"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || typeof result.localPath !== "string" || typeof result.bytes !== "number") return null;
  const cards = localeText().toolCards;
  const args = remoteArgs(value, cards);
  args.push({ kind: "fact", label: cards.labels.path, value: String(value.path) });
  return {
    summary: baseName(String(value.path)),
    args,
    result: [],
    receipt: cards.remoteDownloaded(result.bytes),
    copyText: mappingCopy(output),
  };
}

/** `remote_upload_file`: the optional name (else the local basename) in the head. */
function remoteUploadFileCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["hostId", "backend", "workspaceId", "sessionId", "operationId", "localPath"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || typeof result.path !== "string" || typeof result.bytes !== "number") return null;
  const cards = localeText().toolCards;
  const args = remoteArgs(value, cards);
  args.push({ kind: "fact", label: cards.labels.path, value: String(value.localPath) });
  if (typeof value.name === "string" && value.name !== "") {
    args.push({ kind: "fact", label: cards.labels.name, value: value.name });
  }
  const name = typeof value.name === "string" && value.name !== "" ? value.name : baseName(String(value.localPath));
  return {
    summary: name,
    args,
    result: [],
    receipt: cards.remoteUploaded(result.path, result.bytes),
    copyText: mappingCopy(output),
  };
}

/** `remote_get_operation`: the operation id in the head; its receipt stays L1's unless documented. */
function remoteGetOperationCard(input: unknown, output: unknown, failed: boolean): ToolMapping | null {
  if (failed) return null;
  const value = remoteInput(input, ["operationId"]);
  if (value === null) return null;
  const result = structuredResult(output);
  if (!isRecord(result) || typeof result.operationId !== "string") return null;
  const cards = localeText().toolCards;
  return {
    summary: String(value.operationId),
    args: [{ kind: "fact", label: cards.labels.operation, value: String(value.operationId) }],
    copyText: mappingCopy(output),
  };
}

/**
 * The tool-specific card for one `unknown` row, or null to keep the generic one.
 *
 * Dispatch is by the wire tool name, and only for the names the shape survey
 * measured (survey §2/§3). A mapper returns null for anything that is not the
 * documented shape — a missing field, a different type, JSON that does not
 * parse — so the row keeps L1's generic card rather than a card drawn from a
 * guess. A failed call does not reach a mapper **except `job_output`**, whose
 * failure shape is the common post-reload one and must not fall back to L1's
 * wire-key summary; every other mapper refuses failures, because a failure must
 * not be rendered as a success receipt.
 */
function toolMapping(
  name: string,
  input: unknown,
  output: unknown,
  failed: boolean,
  roster: ReturnType<typeof rosterFromMetadata>,
  jobTitle?: string,
  errorText = "",
): ToolMapping | null {
  switch (name) {
    case "send_message":
      return sendMessageCard(input, output, failed, roster);
    case "interrupt_agent":
      return interruptAgentCard(input, output, failed, roster);
    case "spawn_teammate":
      return spawnTeammateCard(input, output, failed);
    case "wait_agent":
      return waitAgentCard(input, output, failed);
    case "list_agents":
      return listAgentsCard(output, failed);
    case "job_output":
      return jobOutputCard(input, output, failed, jobTitle, errorText);
    case "job_kill":
      return jobKillCard(input, output, failed);
    case "mcp_call_tool":
    case "call_mcp_tool":
      return mcpCallToolCard(input, failed);
    case "read_image":
      return readImageCard(input, failed);
    case "run_code":
      return runCodeCard(input, failed);
    case "skill":
      return skillCard(output, failed);
    case "ask_question":
    case "ask_user_question":
      return askQuestionCard(input, output, failed);
    // The 2026-11-07 batch: the tools that were still anonymous rows.
    case "memory_update":
      return memoryUpdateCard(input, output, failed);
    case "memory_migrate_relation":
      return memoryMigrateRelationCard(input, output, failed);
    case "memory_reproject":
      return memoryReprojectCard(input, output, failed);
    case "plugin_manager":
      return pluginManagerCard(input, output, failed);
    case "schedule_edit":
      return scheduleEditCard(input, output, failed);
    case "schedule_view":
      return scheduleViewCard(input, output, failed);
    case "remote_list_hosts":
      return remoteListHostsCard(input, output, failed);
    case "remote_list_workspaces":
      return remoteListWorkspacesCard(input, output, failed);
    case "remote_list_sessions":
      return remoteListSessionsCard(input, output, failed);
    case "remote_read_session":
      return remoteReadSessionCard(input, output, failed);
    case "remote_create_session":
      return remoteCreateSessionCard(input, output, failed);
    case "remote_send_message":
      return remoteSendMessageCard(input, output, failed);
    case "remote_interrupt_session":
      return remoteInterruptSessionCard(input, output, failed);
    case "remote_wait_sessions":
      return remoteWaitSessionsCard(input, output, failed);
    case "remote_download_file":
      return remoteDownloadFileCard(input, output, failed);
    case "remote_upload_file":
      return remoteUploadFileCard(input, output, failed);
    case "remote_get_operation":
      return remoteGetOperationCard(input, output, failed);
    default:
      return null;
  }
}


/**
 * Paseo's own MCP tools, keyed by the part after `mcp__paseo__`.
 *
 * Paseo ships 58 of them and each carries an English `title` in its own
 * registry (`server/agent/tools/paseo-tools.js` and `browser-tools/tools.js`);
 * the labels in `./locale` are those titles. Without this a row reads
 * `mcp__paseo__delete_heartbeat {"id":"…"}` — the wire name, which is the one
 * thing about it a reader cannot use. A name we do not know still falls back to
 * the wire name, so a tool added upstream shows up rather than disappearing.
 */
/** The same tools by icon. */
const PASEO_MCP_ICONS: Record<string, string> = {
  speak: "Volume2",
  create_workspace: "FolderInput",
  list_hosts: "Server",
  list_workspaces: "FolderOpen",
  inspect_workspace: "FolderOpen",
  archive_workspace: "FolderOpen",
  rename_workspace: "FolderOpen",
  update_workspace: "FolderOpen",
  create_agent: "Bot",
  send_agent_prompt: "Bot",
  subscribe_agent: "Eye",
  unsubscribe_agent: "CircleStop",
  list_agent_subscriptions: "Bot",
  get_agent_status: "Bot",
  list_agents: "Bot",
  cancel_agent: "Bot",
  archive_agent: "Bot",
  kill_agent: "Bot",
  update_agent: "Bot",
  set_agent_mode: "Bot",
  get_agent_activity: "Activity",
  list_workspace_scripts: "ScrollText",
  start_workspace_script: "Play",
  stop_workspace_script: "Power",
  list_terminals: "SquareTerminal",
  create_terminal: "SquareTerminal",
  kill_terminal: "SquareTerminal",
  capture_terminal: "SquareTerminal",
  send_terminal_keys: "SquareTerminal",
  subscribe_change_request: "Eye",
  unsubscribe_change_request: "CircleStop",
  change_request_update: "RefreshCw",
  create_schedule: "CalendarClock",
  create_heartbeat: "HeartPulse",
  delete_heartbeat: "HeartPulse",
  list_schedules: "CalendarClock",
  inspect_schedule: "CalendarClock",
  pause_schedule: "Pause",
  resume_schedule: "RotateCw",
  delete_schedule: "Trash2",
  update_schedule: "CalendarClock",
  schedule_logs: "ScrollText",
  run_schedule_once: "Play",
  list_providers: "Cpu",
  list_models: "Cpu",
  list_profiles: "UserCog",
  inspect_provider: "Cpu",
  list_pending_permissions: "ShieldCheck",
  respond_to_permission: "ShieldCheck",
  browser_list_hosts: "Globe",
  browser_list_tabs: "Globe",
  browser_new_tab: "Globe",
  browser_close_tab: "Globe",
  browser_snapshot: "Globe",
  browser_screenshot: "Globe",
  browser_navigate: "Globe",
  // The four browser tools with a standard action glyph rather than the page
  // glyph the rest of this family shares. They had no entry at all, so each fell
  // to the wrench and then to Paseo's mark (the coarser fallback); the official
  // catalog gives them labels, and these glyphs say what the call did.
  browser_back: "ArrowLeft",
  browser_forward: "ArrowRight",
  browser_reload: "RotateCw",
  browser_hover: "MousePointer",
  browser_click: "Globe",
  browser_fill: "Globe",
  browser_type: "Globe",
  browser_keypress: "Globe",
  browser_select: "Globe",
  browser_drag: "Globe",
  browser_scroll: "Globe",
  browser_resize: "Globe",
  browser_upload: "Globe",
  browser_wait: "Globe",
  browser_logs: "Globe",
  browser_evaluate: "Globe",
};

/**
 * The bare Paseo tool name behind a wire name, or undefined.
 *
 * Mirrors Paseo's own `getPaseoToolLeafName` (it ships in the daemon's web UI
 * bundle, `tools/tool-call-icons`): a Paseo tool arrives three ways —
 * `mcp__paseo__<tool>`, `mcp__paseo_<server>__<tool>`, and the dotted
 * `paseo.<tool>` / `paseo_<server>.<tool>`. Keying only on the first spelling,
 * which is what this used to do, missed the other two and drew a wrench.
 */
function paseoMcpName(name: string): string | undefined {
  const normalized = name.trim().toLowerCase();
  if (normalized.includes("__")) {
    const parts = normalized.split("__").filter((part) => part.length > 0);
    const ours =
      parts.length >= 3 && parts[0] === "mcp" && (parts[1] === "paseo" || parts[1].startsWith("paseo_"));
    return ours ? parts.slice(2).join("__") : undefined;
  }
  if (normalized.includes(".")) {
    const [first] = normalized.split(".");
    if (first !== "paseo" && !first.startsWith("paseo_")) return undefined;
    return normalized.split(".").slice(1).join(".");
  }
  if (normalized.startsWith("mcp_paseo_")) {
    const rest = normalized.slice("mcp_paseo_".length);
    return rest.length > 0 ? rest : undefined;
  }
  return undefined;
}

/**
 * Whether a tool belongs to Paseo itself.
 *
 * The same rule as `paseoMcpName`, with Paseo's own exception: a `speak` tool is
 * never one of its own (`isPaseoToolName` excludes it there too).
 */
function isPaseoToolName(name: string, mcp?: McpIdentity): boolean {
  const target = mcp !== undefined ? mcp.tool : name;
  const tokens = target.trim().toLowerCase().match(/[a-z0-9]+/g);
  if (tokens !== null && tokens[tokens.length - 1] === "speak") return false;
  if (mcp !== undefined) return isPaseoServerName(mcp.server);
  return paseoMcpName(name) !== undefined;
}

/** The label for a Paseo MCP tool in the reader's language, or undefined. */
export function paseoMcpLabel(name: string): string | undefined {
  const bare = paseoMcpName(name);
  return bare === undefined ? undefined : ownGet(localeText().paseoMcpLabels, bare);
}

/** The icon for a Paseo MCP tool, or undefined if we do not know it. */
export function paseoMcpIcon(name: string): string | undefined {
  const bare = paseoMcpName(name);
  return bare === undefined ? undefined : ownGet(PASEO_MCP_ICONS, bare);
}

/**
 * The Paseo MCP tool a gateway meta-call proxies, as a wire name, or undefined.
 *
 * The bridge's MCP gateway exposes `mcp_list_tools` / `mcp_tool_schema` /
 * `mcp_call_tool` instead of Paseo's ~60 tools (context budget), so the row's
 * tool name is the meta tool and the real target rides in its `arguments`.
 * Without this hop the row kept the generic meta icon/label even though the
 * mapping for the underlying tool exists. Only `mcp_call_tool` proxies a call;
 * the list and schema meta tools stay generic on purpose.
 *
 * A missing `server` means the single server Paseo injected ("paseo"); any other
 * server keeps the generic row, because its tools are not in our tables.
 */
/**
 * Target server/tool carried by Antigravity's lazy-loaded `call_mcp_tool`.
 *
 * Paseo's ACP adapter emits two shapes depending on host/version:
 * - `detail.type === "shell"` with `command: "MCP Tool <toolName>"` (or qualified
 *   `server/tool`, `server.tool`, `server:tool`, `mcp__paseo__<tool>`);
 * - `detail.type === "unknown"` with `input: { ServerName, ToolName, Arguments }` (or lowercase).
 */
function parseQualifiedMcpTarget(raw: string): { server: string; tool: string } | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const paseoBare = paseoMcpName(trimmed);
  if (paseoBare !== undefined) return { server: "paseo", tool: paseoBare };
  const match = /^([a-z0-9_.-]+)[/:.]([a-z0-9_-]+)$/i.exec(trimmed);
  if (match !== null) {
    return { server: match[1]!.toLowerCase(), tool: match[2]! };
  }
  return { server: "", tool: trimmed };
}

function antigravityMcpTarget(
  name: string,
  detail: ToolDetail | undefined,
  mcp?: McpIdentity,
): { server: string; tool: string } | undefined {
  if (name.trim().toLowerCase() !== "call_mcp_tool") return undefined;
  if (mcp !== undefined) {
    return { server: mcp.server.toLowerCase(), tool: mcp.tool };
  }
  if (detail === undefined) return undefined;
  if (detail.type === "shell") {
    const command = typeof detail.command === "string" ? detail.command.trim() : "";
    const match = /^MCP Tool\s+(\S+)$/i.exec(command);
    if (match === null) return undefined;
    return parseQualifiedMcpTarget(match[1]!);
  }
  if (detail.type === "unknown" && isRecord(detail.input)) {
    const rawTool = typeof detail.input.ToolName === "string"
      ? detail.input.ToolName
      : typeof detail.input.tool === "string"
        ? detail.input.tool
        : "";
    const tool = rawTool.trim();
    if (tool === "") return undefined;
    const rawServer = typeof detail.input.ServerName === "string"
      ? detail.input.ServerName
      : typeof detail.input.server === "string"
        ? detail.input.server
        : "";
    return { server: rawServer.trim().toLowerCase(), tool };
  }
  return undefined;
}

/**
 * Resolve the localized head label for an already-transformed `ToolCallData`
 * row under the live client locale (`useLocaleText()`).
 *
 * Keeps proxied MCP rows (`mcp_call_tool` and Antigravity's `call_mcp_tool`)
 * showing the underlying Paseo / `agy-fast` tool's real localized action label
 * (e.g. `查看智能体状态`, `查看智能体活动`) instead of overwriting it with the
 * generic meta-tool label (`调用 MCP 工具`), while still reacting to live
 * language toggles.
 */
export function resolveRowDisplayLabel(
  data: Pick<ToolCallData, "name" | "label" | "headline" | "summary">,
): string {
  const text = localeText();
  const locale = currentLocale();
  const normalizedName = data.name.trim().toLowerCase();
  if (normalizedName === "agent_message") return data.label;
  if (normalizedName === "mcp_call_tool" || normalizedName === "call_mcp_tool") {
    const target = parseQualifiedMcpTarget(data.headline || data.summary);
    if (target !== undefined) {
      if (
        target.server === "" ||
        target.server === "paseo" ||
        target.server.startsWith("paseo_") ||
        target.server === "server_browser"
      ) {
        const paseo = paseoMcpLabel(`mcp__paseo__${target.tool}`);
        if (paseo !== undefined) return paseo;
      }
      const fast = agyFastToolLabel(target.tool);
      if (fast !== undefined) return fast;
      if (isMagpieWebSearchServer(target.server)) {
        const lowerTool = target.tool.trim().toLowerCase();
        if (lowerTool === "web_search" || lowerTool === "web_fetch") {
          const mapped = ownGet(text.toolLabels, lowerTool);
          if (mapped !== undefined) return mapped;
        }
      }
    }
    const reLocalizedWeb = resolveWebToolLabel(data.label, text);
    if (reLocalizedWeb !== undefined) return reLocalizedWeb;
    const generic = extractGenericMcpToolFromRow(data);
    if (generic !== undefined) {
      const autoLabel = inferMcpToolLabel(generic.bareTool, locale);
      if (autoLabel !== undefined) return autoLabel;
    }
    return text.toolLabels[normalizedName] ?? data.label;
  }
  const canonical = canonicalToolKey(data.name);
  const unwrapped = unwrapInternalNamespace(data.name);
  if (Object.prototype.hasOwnProperty.call(text.toolLabels, data.name)) {
    return text.toolLabels[data.name];
  }
  if (Object.prototype.hasOwnProperty.call(text.toolLabels, normalizedName)) {
    return text.toolLabels[normalizedName];
  }
  if (Object.prototype.hasOwnProperty.call(text.toolLabels, canonical)) {
    return text.toolLabels[canonical];
  }
  if (unwrapped !== undefined) {
    const unwrappedKey = canonicalToolKey(unwrapped);
    if (Object.prototype.hasOwnProperty.call(text.toolLabels, unwrapped)) {
      return text.toolLabels[unwrapped];
    }
    if (Object.prototype.hasOwnProperty.call(text.toolLabels, unwrappedKey)) {
      return text.toolLabels[unwrappedKey];
    }
  }
  const magpieWire = magpieWebToolKind(data.name);
  if (magpieWire !== undefined) {
    const mapped = ownGet(text.toolLabels, magpieWire);
    if (mapped !== undefined) return mapped;
  }
  // When `magpie-hub`'s `call_tool` was unwrapped during `toolCallData`,
  // resolve the inner tool (instead of falling back to generic "调用工具").
  if (MAGPIE_HUB_CALL_TOOL_RE.test(data.name.trim())) {
    const inner = magpieHubCallInnerTarget(data);
    if (inner !== undefined) {
      if (inner.namespace === "paseo" || inner.namespace.startsWith("paseo_")) {
        const paseo = paseoMcpLabel(`mcp__paseo__${inner.bareTool}`);
        if (paseo !== undefined) return paseo;
      }
      const inferred = inferMcpToolLabel(inner.bareTool, locale);
      if (inferred !== undefined) return inferred;
      return data.label;
    }
    if (data.label !== "" && data.label !== data.name) {
      return data.label;
    }
  }
  const builtIn =
    paseoMcpLabel(data.name) ??
    agyFastToolLabel(data.name) ??
    resolveHostPrefixedToolLabel(data.name, locale);
  if (builtIn !== undefined) return builtIn;
  // Re-localize typed-detail fallback labels (`Run command` <-> `运行命令`, etc.)
  // when the user toggles language live after `toolCallData()` already ran.
  const typedFallback = resolveTypedDetailFallbackLabel(data, locale);
  if (typedFallback !== undefined) return typedFallback;
  const autoTarget = extractAutoLabelTargetFromRow(data);
  if (autoTarget !== undefined) {
    const autoLabel = inferMcpToolLabel(autoTarget.bareTool, locale);
    if (autoLabel !== undefined) return autoLabel;
  }
  return data.label;
}

function resolveWebToolLabel(
  label: string,
  text: ReturnType<typeof localeText>,
): string | undefined {
  const texts = allText();
  for (const key of ["web_search", "web_fetch"] as const) {
    for (const loc of ["zh-CN", "en"] as const) {
      if (texts[loc].toolLabels[key] === label) {
        return text.toolLabels[key];
      }
    }
  }
  return undefined;
}

function resolveTypedDetailFallbackLabel(
  data: Pick<ToolCallData, "name" | "label">,
  locale: Locale = currentLocale(),
): string | undefined {
  if (data.label === "" || data.label === data.name) return undefined;
  const tables = allText();
  for (const key of Object.values(DETAIL_TYPE_LABEL_KEYS)) {
    if (
      ownGet(tables.en.toolLabels, key) === data.label ||
      ownGet(tables["zh-CN"].toolLabels, key) === data.label
    ) {
      return ownGet(tables[locale].toolLabels, key);
    }
  }
  return undefined;
}

function liveTeamErrorResolution(
  name: string | undefined,
  error: string,
  locale: Locale,
): { message?: string; clearStaleZh?: true } | undefined {
  if (!name || error === "" || !TEAM_TOOLS.has(name)) return undefined;
  const copy = allText()[locale];
  const teamError = teamToolErrorDisplay(error, copy.team);
  if (teamError?.original !== undefined) {
    return { message: teamError.message };
  }
  // In English, `translateToolError` returns undefined so `toolCallData()` falls
  // through to any registered `toolFailures[errorCode]` and otherwise leaves
  // `errorShort`/`errorHint` empty. Flag `clearStaleZh` so we never keep a
  // stale zh-CN team sentence while still allowing `toolFailures[errorCode]`
  // to render when present.
  if (locale === "en") {
    const zhTeamError = teamToolErrorDisplay(error, allText()["zh-CN"].team);
    if (zhTeamError?.original !== undefined) {
      return { clearStaleZh: true };
    }
  }
  return undefined;
}

/**
 * Resolve the live localized short failure headline for a row under `locale`
 * so switching `en <-> zh-CN` updates known failure codes, goal refusals, team
 * tool errors, and common runtime errors immediately without re-projecting history.
 */
export function resolveRowErrorShort(
  data: Pick<ToolCallData, "error" | "errorCode" | "errorShort"> & { name?: string },
  locale: Locale = currentLocale(),
): string {
  const copy = allText()[locale];
  const teamRes = liveTeamErrorResolution(data.name, data.error, locale);
  if (data.errorCode !== "") {
    if (Object.hasOwn(copy.goalCard.refusals, data.errorCode)) {
      return copy.goalCard.refusals[data.errorCode]!.short;
    }
    if (teamRes?.message !== undefined) return teamRes.message;
    if (Object.hasOwn(copy.toolFailures, data.errorCode)) {
      return copy.toolFailures[data.errorCode]!.short;
    }
  } else if (teamRes?.message !== undefined) {
    return teamRes.message;
  }
  const firstLine = data.error === "" ? "" : (data.error.split("\n")[0] ?? "");
  // A row carrying an unknown `errorCode` keeps DSH's verbatim head (the code
  // tables only ever add words for codes upstream defines); the renderer's
  // local/remote error hook still translates the literal sentence on screen.
  if (firstLine !== "" && data.errorCode === "") {
    const translated = translateCommonToolError(firstLine, locale);
    if (translated !== undefined) return translated;
    // If `errorShort` was baked in zh-CN before switching to en, drop the stale zh string.
    if (locale === "en" && translateCommonToolError(firstLine, "zh-CN") === data.errorShort) {
      return "";
    }
  }
  if (teamRes?.clearStaleZh) return "";
  return data.errorShort;
}

/**
 * Resolve the live localized expanded failure hint for a row under `locale`
 * so switching `en <-> zh-CN` updates known refusal/failure hints immediately.
 */
export function resolveRowErrorHint(
  data: Pick<ToolCallData, "error" | "errorCode" | "errorHint"> & { name?: string },
  locale: Locale = currentLocale(),
): string {
  const copy = allText()[locale];
  const teamRes = liveTeamErrorResolution(data.name, data.error, locale);
  if (data.errorCode !== "") {
    if (Object.hasOwn(copy.goalCard.refusals, data.errorCode)) {
      return copy.goalCard.refusals[data.errorCode]!.hint;
    }
    if (teamRes?.message !== undefined) return teamRes.message;
    if (Object.hasOwn(copy.toolFailures, data.errorCode)) {
      return copy.toolFailures[data.errorCode]!.hint;
    }
  } else if (teamRes?.message !== undefined) {
    return teamRes.message;
  }
  if (teamRes?.clearStaleZh) return "";
  return data.errorHint;
}

/**
 * Return the third-party MCP or unrecognized English tool target that still
 * needs Layer 2 remote Chinese translation (when built-in tables and Layer 1's
 * local lexicon did not match).
 */
export function resolveMcpTranslationTarget(
  data: Pick<ToolCallData, "name" | "label" | "headline" | "summary">,
): GenericMcpToolTarget | undefined {
  if (currentLocale() !== "zh-CN") return undefined;
  if (resolveTypedDetailFallbackLabel(data, "zh-CN") !== undefined) return undefined;
  if (resolveHostPrefixedToolLabel(data.name, "zh-CN") !== undefined) return undefined;
  const text = localeText();
  const normalizedName = data.name.trim().toLowerCase();
  if (normalizedName === "agent_message") return undefined;
  if (MAGPIE_HUB_CALL_TOOL_RE.test(data.name.trim())) {
    const inner = magpieHubCallInnerTarget(data);
    if (inner === undefined) return undefined;
    if (inner.namespace === "paseo" || inner.namespace.startsWith("paseo_")) {
      if (paseoMcpLabel(`mcp__paseo__${inner.bareTool}`) !== undefined) return undefined;
    }
    if (agyFastToolLabel(inner.bareTool) !== undefined) return undefined;
    if (inferMcpToolLabel(inner.bareTool, "zh-CN") !== undefined) return undefined;
    return inner;
  }
  if (normalizedName === "mcp_call_tool" || normalizedName === "call_mcp_tool") {
    const target = parseQualifiedMcpTarget(data.headline || data.summary);
    if (target !== undefined) {
      if (
        target.server === "" ||
        target.server === "paseo" ||
        target.server.startsWith("paseo_") ||
        target.server === "server_browser"
      ) {
        if (paseoMcpLabel(`mcp__paseo__${target.tool}`) !== undefined) return undefined;
      }
      if (agyFastToolLabel(target.tool) !== undefined) return undefined;
    }
  } else {
    const canonical = canonicalToolKey(data.name);
    const unwrapped = unwrapInternalNamespace(data.name);
    const unwrappedKey = unwrapped !== undefined ? canonicalToolKey(unwrapped) : "";
    if (
      Object.prototype.hasOwnProperty.call(text.toolLabels, data.name) ||
      Object.prototype.hasOwnProperty.call(text.toolLabels, normalizedName) ||
      Object.prototype.hasOwnProperty.call(text.toolLabels, canonical) ||
      (unwrapped !== undefined &&
        (Object.prototype.hasOwnProperty.call(text.toolLabels, unwrapped) ||
          Object.prototype.hasOwnProperty.call(text.toolLabels, unwrappedKey))) ||
      paseoMcpLabel(data.name) !== undefined ||
      agyFastToolLabel(data.name) !== undefined
    ) {
      return undefined;
    }
  }
  const autoTarget = extractAutoLabelTargetFromRow(data);
  if (autoTarget === undefined) return undefined;
  if (inferMcpToolLabel(autoTarget.bareTool, "zh-CN") !== undefined) return undefined;
  return autoTarget;
}

/**
 * Resolve the Lucide icon name rendered by `InlineToolCall`, automatically
 * adapting generic `"Wrench"` / meta `"Play"` glyphs on third-party MCP or
 * unknown English rows to a contextual verified Lucide icon while leaving
 * built-in icons untouched.
 */
export function resolveRowDisplayIcon(
  data: Pick<ToolCallData, "name" | "label" | "headline" | "summary" | "icon" | "paseoMark">,
): string {
  if (data.paseoMark) return data.icon;
  const normalizedName = data.name.trim().toLowerCase();
  const isMetaProxy = normalizedName === "mcp_call_tool" || normalizedName === "call_mcp_tool";
  const isFallbackGlyph = data.icon === "Wrench" || (isMetaProxy && data.icon === "Play");
  if (!isFallbackGlyph) return data.icon;
  if (isMetaProxy) {
    const target = parseQualifiedMcpTarget(data.headline || data.summary);
    if (target !== undefined && target.server === "server_browser") {
      const paseoIcon = paseoMcpIcon(`mcp__paseo__${target.tool}`);
      if (paseoIcon !== undefined) return paseoIcon;
    }
  }
  const autoTarget = extractAutoLabelTargetFromRow(data);
  if (autoTarget === undefined) return data.icon;
  return inferMcpToolIcon(autoTarget.bareTool, autoTarget.namespace || autoTarget.server);
}

/**
 * Extract the trailing/embedded JSON object from an MCP tool's text output.
 *
 * Several Paseo MCP tools (e.g. `inspect_provider`, `list_profiles`) prefix
 * their JSON body with `key=value` summary lines before a blank line and `{…}`.
 */
function parseEmbeddedJsonRecord(output: string): Record<string, unknown> | undefined {
  const trimmed = output.trim();
  if (trimmed === "") return undefined;
  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  if (trimmed.startsWith("{")) {
    const direct = tryParse(trimmed);
    if (direct !== undefined) return direct;
  }
  const objectStart = trimmed.search(/(?:^|\n)\{/);
  if (objectStart >= 0) {
    const start = trimmed[objectStart] === "{" ? objectStart : objectStart + 1;
    const end = trimmed.lastIndexOf("}");
    if (end > start) {
      const embedded = tryParse(trimmed.slice(start, end + 1));
      if (embedded !== undefined) return embedded;
    }
  }
  return undefined;
}

/** Parse leading `key=value` header lines before any blank line / JSON body. */
function parseHeaderKeyValues(output: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("{") || line.startsWith("[")) break;
    const match = /^([a-z0-9_]+)=(.+)$/i.exec(line);
    if (match !== null) headers[match[1]!.toLowerCase()] = match[2]!.trim();
  }
  return headers;
}

function nonEmptyField(record: Record<string, unknown> | undefined, key: string): string {
  if (record === undefined) return "";
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function shortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 12) return trimmed;
  return trimmed.slice(0, 8);
}

/**
 * Derive a concise single-line head summary from an Antigravity `call_mcp_tool`
 * shell row's `output` (since ACP does not forward `rawInput` on `execute` rows).
 */
function antigravityMcpOutputSummary(tool: string, output: string): string {
  const trimmed = output.trim();
  if (trimmed === "") return "";
  const isZh = currentLocale() === "zh-CN";
  const bare = tool.trim().toLowerCase();
  const json = parseEmbeddedJsonRecord(trimmed);
  const headers = parseHeaderKeyValues(trimmed);

  if (bare === "inspect_provider" && json !== undefined) {
    const label = nonEmptyField(json, "label");
    const provider = nonEmptyField(json, "provider") || nonEmptyField(json, "id");
    if (label !== "" && provider !== "" && label !== provider) return `${label} (${provider})`;
    return label || provider;
  }

  if (
    bare === "get_agent_status" ||
    bare === "create_agent" ||
    bare === "update_agent" ||
    bare === "set_agent_mode" ||
    bare === "cancel_agent" ||
    bare === "archive_agent" ||
    bare === "kill_agent"
  ) {
    const snapshot = json !== undefined && isRecord(json.snapshot) ? json.snapshot : undefined;
    const title =
      nonEmptyField(snapshot, "title") ||
      nonEmptyField(json, "title") ||
      nonEmptyField(json, "agentTitle");
    const id = nonEmptyField(snapshot, "id") || nonEmptyField(json, "agentId") || nonEmptyField(json, "id");
    const status = nonEmptyField(json, "status") || nonEmptyField(snapshot, "status");
    const mode = nonEmptyField(json, "mode") || nonEmptyField(snapshot, "mode");
    const subject =
      title !== "" && !isOpaqueId(title)
        ? title
        : id !== "" && !isOpaqueId(id)
          ? shortId(id)
          : "";
    if (subject !== "" && status !== "" && bare === "get_agent_status") {
      return `${subject} · ${status}`;
    }
    if (subject !== "" && mode !== "" && bare === "set_agent_mode") {
      return `${subject} · ${mode}`;
    }
    if (subject !== "") return subject;
    if (bare === "set_agent_mode" && mode !== "") return mode;
    if (status !== "") return status;
  }

  if (bare === "get_agent_activity" && json !== undefined) {
    const title = nonEmptyField(json, "title") || nonEmptyField(json, "agentTitle");
    const id = nonEmptyField(json, "agentId");
    const subject =
      title !== "" && !isOpaqueId(title)
        ? title
        : id !== "" && !isOpaqueId(id)
          ? shortId(id)
          : "";
    const count = typeof json.updateCount === "number" ? json.updateCount : undefined;
    if (subject !== "" && count !== undefined) {
      return isZh ? `${subject} · ${count} 条` : `${subject} · ${count}`;
    }
    if (count !== undefined) {
      return isZh ? `${count} 条` : String(count);
    }
    if (subject !== "") return subject;
  }

  if (bare === "send_agent_prompt" && json !== undefined) {
    const title = nonEmptyField(json, "title") || nonEmptyField(json, "agentTitle");
    const prompt = firstReadableLine(nonEmptyField(json, "prompt") || nonEmptyField(json, "message"));
    const id = nonEmptyField(json, "agentId");
    const subject =
      title !== "" && !isOpaqueId(title)
        ? title
        : prompt !== "" && !isOpaqueId(prompt)
          ? prompt
          : id !== "" && !isOpaqueId(id)
            ? shortId(id)
            : "";
    const delivery = nonEmptyField(json, "deliveryStatus");
    const status = nonEmptyField(json, "status");
    let receipt = "";
    if (delivery === "steered") receipt = isZh ? "已插话" : "Steered";
    else if (delivery === "queued" && status === "idle") receipt = isZh ? "已送达" : "Delivered";
    else if (delivery === "queued") receipt = isZh ? "已排队" : "Queued";
    else if (delivery !== "") receipt = delivery;
    else if (status !== "") receipt = status;
    if (subject !== "" && receipt !== "") return `${subject} · ${receipt}`;
    return subject !== "" ? subject : receipt;
  }

  if (bare.startsWith("list_") || bare === "browser_list_hosts" || bare === "browser_list_tabs") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.endsWith("_count") && /^\d+$/.test(value)) {
        return isZh ? `${value} 项` : value;
      }
    }
    if (json !== undefined) {
      for (const value of Object.values(json)) {
        if (Array.isArray(value)) {
          return isZh ? `${value.length} 项` : String(value.length);
        }
      }
    }
  }

  if (bare.startsWith("browser_") && json !== undefined) {
    const title = nonEmptyField(json, "title");
    const url = nonEmptyField(json, "url");
    if (title !== "") return title;
    if (url !== "") return url;
  }

  if (json !== undefined) {
    const nested =
      (isRecord(json.workspace) ? json.workspace : undefined) ??
      (isRecord(json.schedule) ? json.schedule : undefined) ??
      (isRecord(json.snapshot) ? json.snapshot : undefined);
    for (const key of ["title", "name", "label", "provider", "url", "path", "filePath"]) {
      const value = nonEmptyField(nested, key) || nonEmptyField(json, key);
      if (value !== "") return value;
    }
  }

  return "";
}

function gatewayPaseoTool(
  name: string,
  detail: ToolDetail | undefined,
  mcp?: McpIdentity,
): string | undefined {
  if (mcp !== undefined && isPaseoServerName(mcp.server)) {
    const candidate = `mcp__paseo__${mcp.tool}`;
    return paseoMcpLabel(candidate) !== undefined ? candidate : undefined;
  }
  const normalized = name.trim().toLowerCase();
  if (normalized === "call_mcp_tool") {
    const target = antigravityMcpTarget(name, detail, mcp);
    if (target === undefined) return undefined;
    if (target.server !== "" && target.server !== "paseo" && !target.server.startsWith("paseo_")) {
      return undefined;
    }
    const candidate = `mcp__paseo__${target.tool}`;
    return paseoMcpLabel(candidate) !== undefined ? candidate : undefined;
  }
  if (normalized !== "mcp_call_tool") return undefined;
  if (detail === undefined || detail.type !== "unknown") return undefined;
  const input = detail.input;
  if (!isRecord(input)) return undefined;
  const tool = typeof input.tool === "string" ? input.tool.trim() : "";
  if (tool === "") return undefined;
  const server = typeof input.server === "string" ? input.server.trim().toLowerCase() : "";
  if (server !== "" && server !== "paseo" && !server.startsWith("paseo_")) return undefined;
  return `mcp__paseo__${tool}`;
}

/** The semantic half of a 0.12 agent-to-agent message row. */
interface AgentMessageFacts {
  /** The protocol event, unvalidated: the label table decides what is known. */
  event: unknown;
  /** The sender's title when it has one, else its id, else "". */
  sender: string;
  /** The message text, or undefined when the payload carried none. */
  text: string | undefined;
}

/**
 * Read the semantic half of a 0.12 agent-to-agent message row, or undefined.
 *
 * `item.agentMessage` is the protocol's own projection
 * (`{ event, sender: { id, title? }, text }`), and it is the only place the row
 * learns who sent what: the `plain_text` detail beside it is an echo kept for
 * clients that predate the field. It is read defensively — history replayed from
 * another daemon, or a payload from a newer one, can carry anything — and an
 * object with none of the three fields returns undefined, which leaves the row
 * on the plain-text path it had before 0.12.
 */
function agentMessageOf(value: unknown): AgentMessageFacts | undefined {
  if (!isRecord(value)) return undefined;
  const sender = isRecord(value.sender) ? value.sender : undefined;
  const title = sender !== undefined && typeof sender.title === "string" ? sender.title.trim() : "";
  const id = sender !== undefined && typeof sender.id === "string" ? sender.id.trim() : "";
  const text = typeof value.text === "string" ? value.text : undefined;
  if (value.event === undefined && title === "" && id === "" && text === undefined) return undefined;
  return { event: value.event, sender: title !== "" ? title : id, text };
}

/** Paseo 0.18.1+ plain_text agent lifecycle notifications (`agent-message.js`). */
const AGENT_NOTIFICATION_TOOLS: ReadonlySet<string> = new Set([
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
]);

/** DSH's three goal tools, whose results share one shape (`dsh-tool-goal` GOAL_VALUE_SCHEMA). */
const GOAL_TOOLS: ReadonlySet<string> = new Set(["create_goal", "get_goal", "update_goal"]);

function goalCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parse one goal tool result into DSH's card, or return null.
 *
 * A port of `goalDetail` (`dsh-client-ui-tool` lib/client.js:3854-3883), not a
 * reimplementation of its rules: the same required fields, the same phase set,
 * `active` + `disarmed` read as 「等待继续」, and a blocked reason only when it
 * carries a message. Anything else — malformed JSON, an extra phase DSH adds
 * later, a missing count — is null, and null keeps the verbatim body. DSH does
 * the same (`detailsCardModel` falls back to raw input/output). Nothing is
 * dropped quietly: a result this cannot read still shows every byte it had.
 */
export function parseGoalResult(text: string): GoalBlockData | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const copy = localeText().goalCard;
  if (value.goal === null) return { objective: "", fields: [], empty: true };
  const goal = value.goal;
  if (
    !isRecord(goal) ||
    typeof goal.id !== "string" || goal.id === "" ||
    typeof goal.objective !== "string" || goal.objective === "" ||
    !goalCount(goal.revision) || !goalCount(goal.roundsStarted) || !goalCount(goal.maxGoalRounds)
  ) {
    return null;
  }
  const phase = goal.phase;
  if (phase !== "active" && phase !== "paused" && phase !== "blocked" && phase !== "complete") return null;
  if (value.activation !== "armed" && value.activation !== "disarmed") return null;
  const fields = [
    { label: copy.status, value: copy.phases[phase === "active" && value.activation === "disarmed" ? "disarmed" : phase] },
    { label: copy.rounds, value: `${goal.roundsStarted} / ${goal.maxGoalRounds}` },
  ];
  if (goal.blockedReason !== undefined) {
    const reason = goal.blockedReason;
    if (!isRecord(reason) || typeof reason.code !== "string" || reason.code === "" ||
      typeof reason.message !== "string" || reason.message === "") {
      return null;
    }
    fields.push({ label: copy.reason, value: reason.message });
  }
  return { objective: goal.objective, fields, empty: false };
}

const TEAM_TASK_TOOLS: ReadonlySet<string> = new Set(["team_task_create", "team_task_get", "team_task_update", "team_task_list"]);
const TEAM_TOOLS: ReadonlySet<string> = new Set([...TEAM_TASK_TOOLS, "spawn_teammate", "list_agents", "wait_agent", "send_message", "interrupt_agent"]);

/**
 * One team task tool result. DSH's `team_task_*` output keeps the projection's
 * `ownerName` on `dsh-experimental-tool-agent-team` but the newer
 * `dsh-tool-agent-team` projects it as `owner` (`NamedTaskView`: `omit(ownerId,
 * ownerName)` + `owner: ownerName ?? ownerId`), so both keys are accepted and
 * `owner` is mapped onto the field the shared card reads.
 */
const teamToolTaskSchema = teamTaskSchema
  .extend({
    status: z.enum(["pending", "in_progress", "completed", "deleted"]),
    owner: teamTaskSchema.shape.ownerName,
  })
  .strict();

function teamCard(view: unknown): TeamTaskCard | null {
  const parsed = teamToolTaskSchema.safeParse(view);
  if (!parsed.success) return null;
  const { owner, status, ...rest } = parsed.data;
  const normalizedStatus = status === "deleted" ? "completed" : status;
  const task = taskOwnerName({ ...rest, status: normalizedStatus }, owner);
  const text = localeText().team;
  // The card's own revision field is in the list too: it is what the model's
  // next compare-and-set will name.
  return {
    id: task.id,
    subject: task.subject,
    mark: status === "deleted" ? "done" : teamTaskMark(task),
    fields: teamTaskFields(task, text),
    description: task.description,
  };
}

/**
 * Parse one team task tool's result into its card, or null to keep the raw body.
 *
 * Strict on DSH's `TASK_VIEW_SCHEMA` (`additionalProperties: false`): an extra
 * key, a missing key or a status outside the wire's three is null, and the row
 * keeps its JSON — a card drawn from a guessed shape would hide what DSH said.
 */
export function parseTeamResult(name: string, input: unknown, output: string): TeamBlockData | null {
  if (!TEAM_TASK_TOOLS.has(name)) return null;
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return null;
  }
  const text = localeText().team;
  if (name === "team_task_list") {
    if (!isRecord(value) || !Array.isArray(value.tasks)) return null;
    const extra = Object.keys(value).filter((key) => key !== "tasks" && key !== "nextCursor");
    if (extra.length > 0 || (value.nextCursor !== undefined && typeof value.nextCursor !== "number")) return null;
    const cards = value.tasks.map(teamCard);
    if (cards.some((card) => card === null)) return null;
    const filters: string[] = [];
    if (isRecord(input)) {
      const status = input.status;
      if (status === "pending" || status === "in_progress" || status === "completed") {
        const word = status === "completed" ? text.marks.done : status === "in_progress" ? text.marks.doing : text.marks.ready;
        filters.push(`${text.fields.status}=${word}`);
      }
      if (typeof input.owner === "string") filters.push(`${text.fields.owner}=${input.owner === "unowned" ? text.card.unownedFilter : input.owner}`);
      else if (input.unowned === true) filters.push(`${text.fields.owner}=${text.card.unownedFilter}`);
      if (typeof input.ready === "boolean") filters.push(input.ready ? text.card.readyFilter : text.card.notReadyFilter);
    }
    const caption = [text.card.count(cards.length), filters.length === 0 ? "" : `${text.card.filter} ${filters.join("，")}`]
      .filter((part) => part !== "")
      .join(" · ");
    return { kind: "list", tasks: cards as TeamTaskCard[], caption, more: typeof value.nextCursor === "number" };
  }
  const card = teamCard(value);
  if (card === null) return null;
  const action = name === "team_task_update" && isRecord(input) && typeof input.action === "string" ? input.action : "";
  const caption = action === "" ? "" : `${text.card.action} ${text.card.actions[action] ?? action} · ${card.id}`;
  return { kind: "task", tasks: [card], caption, more: false };
}

/**
 * Merge the newer generation's tool-only `owner` key into the projection field
 * the shared task card draws. A result that carries both is the newer shape's
 * `owner` plus a stray `ownerName`; the tool's own key wins there because it is
 * what `NamedTaskView` promises the model saw.
 */
function taskOwnerName<T extends { ownerName?: string }>(task: T, owner: string | undefined): T {
  return owner === undefined ? task : { ...task, ownerName: owner };
}

/** Normalize one Paseo tool-call item into JSON-safe render data. */
export function toolCallData(
  item: {
    callId?: unknown;
    name: string;
    mcp?: unknown;
    status: string;
    detail: unknown;
    error?: unknown;
    metadata?: unknown;
    /**
     * 0.12's semantic projection of an agent-to-agent message row. The daemon
     * also sends a `plain_text` detail beside it, but that is only an echo
     * older clients understand; the sender, the event and the authoritative
     * text live here.
     */
    agentMessage?: AgentMessage;
  },
  /**
   * The host's streaming phase. Accepted for the transformer's call shape but
   * deliberately **not** carried onto the row: `phase` is not a reliable
   * "still streaming" signal (`./inline-thinking` documents why), so the row
   * derives its running state from `status` plus `./newest`'s position rule.
   * Keeping it in the signature also keeps the transformer call site and the
   * harness's source-level assertion on it unchanged.
   */
  _phase: "streaming" | "complete",
): ToolCallData {
  const detail = (item.detail ?? {}) as ToolDetail;
  const metadata = (item.metadata ?? {}) as ToolDetail;
  const mcp = readMcpIdentity(item.mcp);
  // The server wrote this session's roster on this item (see `team-roster`);
  // it is item-scoped, so no state is shared between sessions or rows.
  const teamRoster = rosterFromMetadata(metadata);
  const type = str(detail, "type");
  const failed = item.status === "failed";
  // Only a failed row can have a reason. A successful item carries
  // `error: null`, and a dirty payload that carries one anyway must not make a
  // success look like a failure in the block below.
  const error = failed ? errorTextOf(item.error) : "";
  // Copy is read here, once per call, rather than at module load: a locale the
  // host relays later must reach the next row, not only the ones after a reload.
  const copy = localeText();
  // The semantic half of an agent-message row; undefined keeps the pre-0.12
  // plain-text path for every other call (and for a broken payload).
  const agentMessage = agentMessageOf(item.agentMessage);
  // DSH's bash tool requires a model-written `description` for every call and
  // its own UI titles the row with it ("List DSH checkout root"), not with the
  // command. The plugin carries it on the item's provider metadata because the
  // shell detail has no field for it.
  let description = str(metadata, "description");
  // The tool's own subject. It becomes the row's label only when there is no
  // description, and is what the expanded block shows.
  let primary = "";
  let body = "";
  let bodyLabel = copy.bodyLabels.output;
  let diff = false;
  let code = false;
  /** Block-only first line, for rows whose title is something else. */
  let detailHeadline = "";

  switch (type) {
    case "shell": {
      const agyMcp = antigravityMcpTarget(item.name, detail, mcp);
      if (agyMcp !== undefined) {
        // When the proxied tool already has its own localized label (e.g. a Paseo
        // MCP tool or agy-fast tool), the head label already names it — drop the
        // redundant `"MCP Tool <name>"` summary and keep the raw tool name for the
        // expanded detail lead. Unknown third-party MCP tools show the bare tool
        // name beside the generic "Call MCP tool" label.
        const proxiedKnown =
          gatewayPaseoTool(item.name, detail, mcp) !== undefined ||
          agyFastToolLabel(agyMcp.tool) !== undefined ||
          (currentLocale() === "zh-CN" &&
            inferMcpToolLabel(splitHubToolName(agyMcp.tool).bareTool, "zh-CN") !== undefined);
        body = str(detail, "output");
        primary = proxiedKnown ? antigravityMcpOutputSummary(agyMcp.tool, body) : agyMcp.tool;
        detailHeadline = agyMcp.tool;
        bodyLabel = copy.bodyLabels.result;
        code = true;
      } else {
        const rawCommand = str(detail, "command");
        const canonicalShell = canonicalToolKey(item.name);
        const allowCommentExtract =
          description === "" && canonicalShell !== "bash" && canonicalShell !== "run_command";
        const commentSummary = allowCommentExtract ? extractShellCommentSummary(rawCommand) : undefined;
        if (commentSummary !== undefined) {
          description = commentSummary.summary;
          primary = commentSummary.command;
          detailHeadline = commentSummary.command;
        } else {
          primary = rawCommand;
          // The head keeps one line, so a multi-line command is only ever readable
          // in the block — lead it with the command the way DSH's own row does.
          detailHeadline = primary;
        }
        body = str(detail, "output");
        bodyLabel = copy.bodyLabels.output;
      }
      break;
    }
    case "read":
      primary = str(detail, "filePath");
      body = str(detail, "content");
      bodyLabel = copy.bodyLabels.content;
      code = true;
      break;
    case "write":
      primary = str(detail, "filePath");
      body = str(detail, "content");
      bodyLabel = copy.bodyLabels.writeContent;
      diff = true;
      code = true;
      break;
    case "edit":
      primary = str(detail, "filePath");
      body = str(detail, "unifiedDiff");
      if (body === "") {
        const oldText = str(detail, "oldString");
        const newText = str(detail, "newString");
        // Prefix every line, not just the first: a multi-line replacement must
        // colour each removed and added line, or the diff reads as plain text.
        const removed = oldText === "" ? [] : oldText.split("\n").map((line) => `- ${line}`);
        const added = newText === "" ? [] : newText.split("\n").map((line) => `+ ${line}`);
        body = [...removed, ...added].join("\n");
      }
      bodyLabel = copy.bodyLabels.diff;
      diff = true;
      code = true;
      break;
    case "search":
      primary = str(detail, "query");
      body = str(detail, "content");
      bodyLabel = copy.bodyLabels.result;
      code = true;
      break;
    case "fetch":
      primary = str(detail, "url");
      body = str(detail, "result");
      bodyLabel = copy.bodyLabels.response;
      break;
    case "sub_agent":
      primary = str(detail, "description") || str(detail, "subAgentType");
      body = str(detail, "log");
      bodyLabel = copy.bodyLabels.log;
      break;
    case "worktree_setup":
      // Paseo's own daemon appends these rows to the agent timeline when a
      // worktree-isolated workspace is created (`buildSetupTimelineItem` in
      // `@getpaseo/server`'s `worktree-bootstrap.js`), for **any** provider.
      // The app runs every plugin timeline transformer over the whole timeline,
      // so the row lands here even though this provider never emits it. The
      // protocol's `worktree_setup` detail has no `input`/`output`, so the
      // `unknown` fallback below cannot carry it: without this case the row drew
      // an icon over nothing (`{summary:"",headline:"",body:"",hasDetail:false}`).
      primary = str(detail, "branchName") || str(detail, "worktreePath");
      body = str(detail, "log");
      bodyLabel = copy.bodyLabels.log;
      break;
    case "plan":
      primary = copy.planTitle;
      body = str(detail, "text");
      bodyLabel = copy.bodyLabels.plan;
      break;
    case "plain_text":
      // A `/command` row: `label` is the head's second half (the arguments the
      // command ran with) and `text` is what it printed. The old `|| text`
      // fallback derived one from the other, which is wrong in both directions:
      // an argument-less command has an empty `label`, and reading that as "no
      // label" promoted the output into the summary while the block lost it.
      // `todo_write` / `ask_user_question` carry only a label, so they are
      // unaffected — empty is a value here, not an absence.
      //
      // Exception: Paseo 0.18.1+ agent lifecycle notifications (`agent_finished`,
      // `agent_errored`, `agent_needs_permission`, `agent_closed`) put
      // `sender.title ?? sender.id` in `detail.label`. When the sender has no
      // title and `label` is a raw UUID, preview the notification's readable
      // text instead of printing machine gibberish in the collapsed header.
      primary = str(detail, "label");
      body = str(detail, "text");
      bodyLabel = copy.bodyLabels.output;
      if (AGENT_NOTIFICATION_TOOLS.has(item.name) && isOpaqueId(primary)) {
        const preview = firstReadableLine(body);
        if (preview !== "") primary = preview;
      }
      break;
    default:
      primary = "";
      body = "";
      break;
  }

  if (agentMessage !== undefined) {
    // The message's own text is authoritative whatever the echo detail says:
    // `detail.text` happens to carry the same string today, but the field 0.12
    // documents is `agentMessage.text`. A payload with no text keeps the echo,
    // which is still better than a blank row.
    if (agentMessage.text !== undefined) body = agentMessage.text;
    bodyLabel = copy.bodyLabels.message;
    // Prose, not a diff or source code — even if the detail shape would have
    // dispatched to one.
    diff = false;
    code = false;
    detailHeadline = "";
    primary = "";
  }

  if (type === "unknown" && agentMessage === undefined) {
    // Provider-native tools land here — every MCP call, and anything else Paseo
    // has no detail shape for. The row has to carry both halves itself: the
    // arguments it was called with, and whatever came back. Without the output
    // an expanded row showed exactly what it already showed collapsed, which
    // reads as "this row will not expand".
    // A message row is exempt: its text is the payload, not this JSON shape.
    //
    // The arguments are split into the generic card below rather than printed as
    // one JSON blob: pretty-printing put the *whole* payload in a code block, so
    // a string value's newlines arrived as literal `\n` and a long message was
    // one escaped wall of text on a phone. A plain-text result stays the body,
    // verbatim — a string was never escaped here, the escapes came from the
    // enclosing object.
    body = stringifyValue(detail.output);
    bodyLabel = copy.bodyLabels.result;
    code = true;
  }

  // DSH's own block for this call, then the structured card for it. Each parser
  // returns null for anything that is not the documented shape, and null keeps
  // the plain-text body above — a recognisable row, never a blank card.
  //
  // An agent message is prose: it draws the generic block whatever detail shape
  // the daemon happened to send beside it, so no structured parser can claim a
  // card it does not have.
  let kind =
    agentMessage !== undefined ? "generic" : blockKind(type, str(detail, "toolName") || item.name);
  const hasPresentationMeta = Object.prototype.hasOwnProperty.call(metadata, PRESENTATION_META_KEY);
  const meta = metaOf(metadata);
  let search =
    kind === "search"
      ? meta !== undefined
        ? parseSearch(meta)
        : !hasPresentationMeta
          ? parseSearchFromDetail(detail)
          : null
      : null;
  const read =
    kind === "read"
      ? meta !== undefined
        ? parseRead(detail, meta)
        : !hasPresentationMeta
          ? parseReadFromDetail(detail)
          : null
      : null;
  const diffBlock = kind === "diff" ? parseDiffBlock(detail, metadata, type) : null;
  const webShape = type === "fetch" ? "fetch" : "search";
  let web =
    kind === "web"
      ? meta !== undefined
        ? parseWeb(meta, webShape, detail)
        : !hasPresentationMeta
          ? parseWebFromDetail(detail, webShape)
          : null
      : null;
  const magpieWeb = agentMessage === undefined ? magpieWebTarget(item.name, detail, mcp) : undefined;
  let magpieWebClaimed = false;
  let magpieWebPrimary = "";
  if (magpieWeb !== undefined) {
    const magpieArgs = extractMagpieWebInput(item.name, detail.input);
    const rawOutput =
      type === "search"
        ? detail.content
        : type === "fetch"
          ? detail.result
          : detail.output;
    if (magpieWeb === "web_search") {
      const argQuery = typeof magpieArgs.query === "string" ? magpieArgs.query.trim() : "";
      if (argQuery !== "") {
        primary = argQuery;
        magpieWebPrimary = argQuery;
      }
      if (!failed && web === null) {
        const parsed = parseMagpieWebSearchOutput(rawOutput);
        if (parsed !== null) {
          web = {
            shape: "search",
            sources: parsed.sources.map((source) => ({
              url: source.url,
              title: source.title,
              label: linkLabel(source.url, source.title),
              snippet: source.snippet,
              publishedAt: "",
            })),
            answer: parsed.answer,
            url: "",
            statusCode: null,
            truncated: parsed.truncated,
          };
          if (primary === "" && parsed.sources[0] !== undefined) {
            primary = parsed.sources[0].title || parsed.sources[0].url;
          }
        }
      }
      if (web !== null) {
        kind = "web";
        magpieWebClaimed = true;
        body = "";
        code = false;
        detailHeadline = "";
      }
    } else {
      const argUrl = typeof magpieArgs.url === "string" ? magpieArgs.url.trim() : "";
      if (argUrl !== "") {
        primary = argUrl;
        magpieWebPrimary = argUrl;
      }
      if (!failed && web === null) {
        const parsed = parseMagpieWebFetchOutput(rawOutput, primary || str(detail, "url"));
        if (parsed !== null) {
          web = {
            shape: "fetch",
            sources: [],
            answer: parsed.body,
            url: parsed.url,
            statusCode: null,
            truncated: parsed.truncated,
          };
          if (primary === "") primary = parsed.url;
        }
      }
      if (web !== null) {
        kind = "web";
        magpieWebClaimed = true;
        body = "";
        code = false;
        detailHeadline = "";
      }
    }
  }
  const ovGrep =
    agentMessage === undefined && isOpenVikingGrepTarget(item.name, detail, mcp);
  let ovGrepClaimed = false;
  let ovGrepPrimary = "";
  if (ovGrep) {
    const ovArgs = extractMagpieWebInput(item.name, detail.input);
    const argSummary = genericMcpArgSummary(ovArgs);
    if (argSummary !== "") {
      primary = argSummary;
      ovGrepPrimary = argSummary;
    }
    if (!failed && search === null) {
      const parsedSearch = parseOpenVikingGrepOutput(
        type === "search" ? detail.content : detail.output,
      );
      if (parsedSearch !== null) {
        search = parsedSearch;
        kind = "search";
        ovGrepClaimed = true;
        body = "";
        code = false;
        detailHeadline = "";
      }
    }
  }
  if (type === "search" && agentMessage === undefined && search === null && web === null) {
    body = searchResultText(detail);
  }
  if (diffBlock !== null) {
    // A real hunk diff replaces the raw file contents (`write` used to hand the
    // whole file to the diff surface) and the protocol's flat diff alike. It is
    // a unified diff, so `diffStat()` reads its `+A -R` straight off `body`;
    // that is also why this one body is not size-capped — a truncated diff would
    // lose both the stat and the copy.
    body = diffBlock.body;
    bodyLabel = copy.bodyLabels.diff;
    diff = true;
    code = true;
  }

  // The goal tools' card. A failed call never gets one — DSH's own
  // `detailsCardModel` returns null on `isError` too — so a refusal keeps its
  // arguments and text below. A result the parser does not recognise is null and
  // keeps the raw body set above.
  const goal =
    !failed && agentMessage === undefined && type === "unknown" && GOAL_TOOLS.has(item.name) &&
    typeof detail.output === "string"
      ? parseGoalResult(detail.output)
      : null;
  if (goal !== null) {
    // DSH's row summary is the card's title (`DetailsRow`: `items[0].title ??
    // empty`): the objective, not the call's arguments as JSON.
    primary = goal.empty ? copy.goalCard.empty : goal.objective;
    detailHeadline = "";
    body = "";
    code = false;
  }
  // The team task tools' card, the goal card's rule: never on a failed row, and
  // a result the parser does not recognise keeps the raw JSON set above.
  const team =
    !failed && agentMessage === undefined && type === "unknown" && typeof detail.output === "string"
      ? parseTeamResult(item.name, detail.input, detail.output)
      : null;
  if (team !== null) {
    primary = team.kind === "list" ? team.caption : (team.tasks[0]?.subject ?? "");
    detailHeadline = "";
    body = "";
    code = false;
  }
  // The generic card for a row with no detail shape, and the head summary that
  // goes with it. Only the `unknown` rows the goal/team cards did not claim: a
  // more specific card is the right rendering, and drawing both would print the
  // same result twice.
  const stoppedPatch = type === "unknown" && agentMessage === undefined && item.name === "apply_patch" && meta?.stopped === true;
  const generic =
    type === "unknown" &&
    agentMessage === undefined &&
    goal === null &&
    team === null &&
    !magpieWebClaimed &&
    !ovGrepClaimed &&
    !(item.name === "apply_patch" && (diffBlock !== null || stoppedPatch))
      ? buildFields(
          detail.input,
          detail.output,
          // A result with its own card keeps that card's verbatim fallback; every
          // other `unknown` result is split into entries.
          !GOAL_TOOLS.has(item.name) && !TEAM_TASK_TOOLS.has(item.name),
        )
      : null;
  let fields = generic === null ? null : generic.fields;
  if (generic !== null) {
    // The head names the call with its first short string argument (`to: lead`),
    // never a clipped JSON blob; when no argument qualifies, the label stands
    // alone. A structured result left the body above — the card's entries are
    // its rendering, and the copy control still carries the whole JSON.
    const hub = magpieHubTarget(item.name, detail, mcp);
    const hubSummary = hub !== undefined ? genericMcpArgSummary(hub.args) : undefined;
    if (hub !== undefined && hub.proxied && detailHeadline === "") {
      detailHeadline = hub.rawTool;
    }
    let thirdPartySummary = "";
    if (hub === undefined && magpieWebPrimary === "" && ovGrepPrimary === "" && isRecord(detail.input)) {
      const thirdPartyTarget = extractGenericMcpToolFromRow({
        name: item.name,
        label: mcp !== undefined ? `${mcp.server}.${mcp.tool}` : "",
        headline: detailHeadline,
        summary: "",
      });
      if (thirdPartyTarget !== undefined) {
        thirdPartySummary = genericMcpArgSummary(extractMagpieWebInput(item.name, detail.input));
      }
    }
    primary =
      magpieWebPrimary !== ""
        ? magpieWebPrimary
        : ovGrepPrimary !== ""
          ? ovGrepPrimary
          : hubSummary !== undefined
            ? hubSummary
            : thirdPartySummary !== ""
              ? thirdPartySummary
              : generic.summary;
    if (generic.fields.result.length > 0) body = "";
  }
  if (type === "unknown" && agentMessage === undefined && item.name === "apply_patch") {
    const patchSummary = applyPatchSummary(detail.input, diffBlock?.path ?? "");
    const stoppedTag = stoppedPatch ? (currentLocale() === "zh-CN" ? "已中止" : "stopped") : "";
    if (patchSummary !== "") primary = stoppedTag === "" ? patchSummary : `${patchSummary} · ${stoppedTag}`;
    else if (stoppedTag !== "") primary = stoppedTag;
  }
  // L2: a tool-specific card replaces parts of the generic one. It only ever
  // claims the shapes the survey measured; a null keeps L1 exactly as it was,
  // and a failed call never reaches the mappers **except `job_output`** (whose
  // failed read is exactly the shape that used to leak `job_id: …`); for every
  // other mapper a failure must not read as a success receipt.
  const mapped =
    type === "unknown" &&
    agentMessage === undefined &&
    goal === null &&
    team === null &&
    !magpieWebClaimed &&
    !ovGrepClaimed
      ? toolMapping(item.name, detail.input, detail.output, failed, teamRoster, str(metadata, "jobTitle"), error)
      : null;
  if (mapped !== null) {
    primary = mapped.summary;
    if (mapped.body !== undefined) body = mapped.body;
    const args = mapped.args ?? fields?.args ?? [];
    const result = mapped.result ?? fields?.result ?? [];
    const receipt = mapped.receipt ?? "";
    const copyText = mapped.copyText ?? fields?.copyText ?? "";
    // Nothing left to draw (an empty member list, say) drops the card instead
    // of mounting an empty one — the head already carries the answer.
    fields = args.length > 0 || result.length > 0 || receipt !== ""
      ? { args, result, receipt, copyText, hideResultCaption: mapped.hideResultCaption === true }
      : null;
  }
  // A failed team tool's DSH sentence, translated when known, DSH's words kept
  // after it (v9 rule); unknown sentences stay verbatim.
  const teamError = failed && TEAM_TOOLS.has(item.name) && error !== "" ? teamToolErrorDisplay(error, copy.team) : undefined;
  // Only a failed row has a code, and only a code `./locale` knows gets words.
  const errorCode = failed ? str(metadata, "errorCode") : "";
  const refusals = copy.goalCard.refusals;
  const refusal = errorCode !== "" && Object.hasOwn(refusals, errorCode) ? refusals[errorCode] : undefined;
  // The other half of DSH's failure identity: the error class. No words are
  // derived from it, and the renderer keeps it to the expanded block.
  const errorName = failed ? str(metadata, "errorName") : "";
  // DSH's raw user-facing detail (`HarnessError.reason`) stands in only when the
  // result text itself is missing; printing both would show the same sentence
  // twice. DSH already keeps it out of `message.content` for the model.
  const failureDetail = failed && error === "" ? str(metadata, "errorReason") : "";
  // The common tool failures (`dsh-tools`' error-codes): goal refusals and the
  // team sentences above win, and an unknown code keeps the verbatim text — this
  // table only ever adds words for a code DSH names.
  const toolFailure =
    errorCode !== "" && Object.hasOwn(copy.toolFailures, errorCode) ? copy.toolFailures[errorCode] : undefined;
  // What the block prints as the failure: DSH's own text, or the reason it kept
  // out of that text.
  const failureText = error !== "" ? error : failureDetail;
  // A row with the generic card has no separate block lead: the card already
  // shows the arguments, and a compact copy of its first fact above the card
  // would be the same line twice.
  const headline = kind === "terminal" ? detailHeadline : truncate(
    fields !== null
      ? ""
      : detailHeadline !== "" ? detailHeadline : description === "" ? "" : primary,
  );
  const structured =
    search !== null ||
    read !== null ||
    diffBlock !== null ||
    web !== null ||
    goal !== null ||
    team !== null ||
    fields !== null;
  const resolvedSubagent: DshSubagentMetadata | null =
    agentMessage === undefined ? resolveSubagentCardMetadata(item) : null;
  const subagent: SubagentCardData | null =
    resolvedSubagent === null ? null : { ...resolvedSubagent };
  const hasSubagentDetail =
    subagent !== null &&
    ((typeof subagent.task === "string" && subagent.task.trim() !== "") ||
      (typeof subagent.report === "string" && subagent.report.trim() !== ""));
  const statusChipOutput =
    type === "unknown"
      ? detail.output
      : type === "plain_text"
        ? detail.text
        : undefined;
  const parsedChips =
    agentMessage === undefined && !failed
      ? parseSubagentStatusChips(item.name, statusChipOutput, failed)
      : null;
  const subagentChips: SubagentStatusChipsData | null =
    parsedChips === null
      ? null
      : parsedChips.kind === "list_agents"
        ? {
            kind: "list_agents",
            list: {
              format: parsedChips.list.format,
              counts: { ...parsedChips.list.counts },
              leadOnly: parsedChips.list.leadOnly,
              ...(parsedChips.list.leadStatus === undefined
                ? {}
                : { leadStatus: parsedChips.list.leadStatus }),
              ...(parsedChips.list.capacity === undefined
                ? {}
                : { capacity: { ...parsedChips.list.capacity } }),
            },
          }
        : {
            kind: "archive_subagents",
            archive: { ...parsedChips.archive },
          };
  // The daemon hints an agent-message row's glyph with `icon: "bot"`; when that
  // hint is missing the row would fall to the wrench, so a message always reads
  // as an agent's row.
  const rowIcon = toolIcon(item.name, detail, mcp);
  const icon = agentMessage !== undefined && rowIcon === "Wrench" ? "Bot" : rowIcon;
  // A Paseo-owned tool with no glyph of its own would draw the generic wrench.
  // Draw Paseo's mark there instead, so it still reads as Paseo's rather than as
  // unknown; a tool we do have a glyph for keeps it (the mark is coarser).
  const paseoMark = icon === "Wrench" && isPaseoToolName(item.name, mcp);
  // An agent-message row is titled by what happened ("Agent finished"), and the
  // sender is its second half — the protocol's own display model puts the
  // sender in the summary (`buildAgentMessageDisplay`). Its block carries the
  // message text, so the title is never a repeated subject.
  const label =
    agentMessage === undefined
      ? toolLabel(item.name, detail, mcp)
      : agentMessageLabel(agentMessage.event);
  const agentMessageSummary =
    agentMessage !== undefined
      ? isOpaqueId(agentMessage.sender)
        ? firstReadableLine(body) || agentMessage.sender
        : agentMessage.sender
      : "";
  const rawSummary = truncate(
    agentMessage !== undefined
      ? agentMessageSummary
      : mapped !== null
        ? // A mapped card's head wins over the generic `description` rule: the
          // mapper named the subject the reader wants first (a teammate's name,
          // a proxied `server/tool`), and `description` is only a fallback.
          mapped.summary
        : description === "" ? primary : description,
  );
  // The head reads `label · summary`. Two halves saying the same sentence prints
  // the same line twice — every `/command` row did (`/compact · /compact`), and
  // so do Chinese `todo_write` (「更新任务清单 · 更新任务清单」) and
  // `ask_user_question` (「提问 · 提问」). `label` is the row's identity; the
  // summary either adds something or says nothing.
  const summary = rawSummary === label ? "" : rawSummary;

  const commonErrorShort =
    failed &&
    refusal === undefined &&
    teamError === undefined &&
    toolFailure === undefined &&
    errorCode === "" &&
    failureText !== ""
      ? (translateCommonToolError(failureText.split("\n")[0] ?? "") ?? "")
      : "";
  return {
    callId: typeof item.callId === "string" ? item.callId : "",
    name: item.name,
    label,
    icon,
    paseoMark,
    status: stoppedPatch && !failed
      ? "canceled"
      : (["running", "completed", "failed", "canceled"] as const).includes(
          item.status as ToolCallData["status"],
        )
        ? (item.status as ToolCallData["status"])
        : "completed",
    summary,
    // A block-specific lead (the command of a shell row) always wins: a
    // description must not push the block back to the compact one-line form.
    // Otherwise the block leads with the subject only when the head is showing
    // something else — the description. A row with the generic fields card has
    // no lead of its own (see `headline` above).
    headline,
    // The card decides whether a body is capped, not the block kind: the
    // terminal renders the whole output inside its own 224px scroll region and
    // copies that same string (DSH's `TerminalBlock`), the generic code surface
    // does the same in DSH's 260px `.bodyScroll`, and a real diff replaces the
    // raw body with rows it built itself. Truncating any of those hid the tail
    // of the output and shortened what "copy" handed the user. The one body
    // still capped is the legacy plain-text diff fallback (`diff` with no
    // `diffBlock`), whose card draws one row per line with no scroll region or
    // copy control of its own.
    // Keep the legacy 6000-char cap strictly for DSH's plain-text lowercase `write`
    // fallback (pinned by `harness/tool-call-check.cjs`). External providers' `Write`,
    // `Edit`, `apply_patch`, etc. render inside `DiffBlockView`'s bounded ScrollView
    // and keep their complete body intact for display and verbatim copy.
    body: diff && diffBlock === null && item.name === "write" ? truncate(body) : body,
    bodyLabel,
    diff,
    code,
    failed,
    error: failureText,
    // Whether the expanded block has anything to show. A row whose only content
    // is its title still expands — the title wraps to its full width — but must
    // not draw an empty code surface. A structured card counts even when the
    // plain text is empty: the card is the content. A failure reason counts
    // too: that is the only content a failed tool with an empty output has.
    titled: agentMessage !== undefined || description !== "",
    hasDetail: headline !== "" || body !== "" || structured || hasSubagentDetail || failureText !== "",
    kind,
    search,
    read,
    diffBlock,
    web,
    goal,
    team,
    fields,
    subagent,
    subagentChips,
    errorCode,
    ...(errorName === "" ? {} : { errorName }),
    errorShort:
      refusal?.short ??
      (teamError?.original === undefined
        ? (toolFailure?.short ?? commonErrorShort)
        : teamError.message),
    errorHint:
      refusal?.hint ??
      (teamError?.original === undefined ? (toolFailure?.hint ?? "") : teamError.message),
  };
}

const RENDER_UI_TOOL_RE =
  /^(?:(?:mcp__(?:paseo|dsh-paseo|genui)__|(?:paseo|dsh-paseo|genui)[.:/]))?render_ui$/;

/**
 * Whether a tool name refers to Paseo / GenUI's `render_ui` tool in bare or
 * Paseo/GenUI-namespaced wire form (`render_ui`, `mcp__paseo__render_ui`,
 * `mcp__dsh-paseo__render_ui`, `mcp__genui__render_ui`, `paseo.render_ui`,
 * `paseo:render_ui`, `paseo/render_ui`, `dsh-paseo.render_ui`, `genui.render_ui`).
 * Unrelated third-party MCP tools such as `mcp__other__render_ui` are not matched.
 */
export function isRenderUiToolName(name: string): boolean {
  const trimmed = name.trim().toLowerCase();
  if (trimmed === "") return false;
  return RENDER_UI_TOOL_RE.test(trimmed);
}

/**
 * Whether a completed tool call row should be silently suppressed in the
 * timeline because its output is already presented inline as a GenUI surface.
 *
 * Uses existing `ToolCallData` fields (`name`, `status`, `failed`, `error`) so
 * the wire schema stays 100% aligned with `index.client.tsx`. Running, failed,
 * or canceled calls remain visible for progress feedback and troubleshooting.
 */
export function shouldSilenceToolRow(
  data: Pick<ToolCallData, "name" | "status" | "failed" | "error">,
): boolean {
  return (
    isRenderUiToolName(data.name) &&
    data.status === "completed" &&
    !data.failed &&
    data.error === ""
  );
}
