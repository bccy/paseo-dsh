/**
 * DSH session events -> Paseo timeline items.
 *
 * DSH publishes complete message snapshots (`assistant/message`, `tool/call`,
 * `tool/result`) rather than text deltas, and Paseo derives its own live delta
 * from a stable item id. Re-emitting an id therefore updates a row in place.
 *
 * @module dsh-paseo/server/timeline
 */
import type {
  McpToolIdentity,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "./json-value";
/**
 * Resolve Paseo 0.20.3's structured `mcp: { server, tool }` identity for a tool call
 * when the call itself carries an unambiguous server and tool name.
 *
 * - Gateway calls (`mcp_call_tool`) carry `{ server, tool }` in their input.
 * - Native DSH MCP calls arrive spelled `mcp__<server>__<tool>`.
 *
 * Never guesses when `server` is omitted (a session can mount multiple gateway
 * servers such as `paseo` and `server_browser`).
 */
export function mcpIdentityForTool(
  name: string,
  input?: Record<string, unknown>,
): McpToolIdentity | undefined {
  const trimmedName = name.trim();
  if (trimmedName === "") return undefined;
  if (trimmedName === "mcp_call_tool") {
    if (input === undefined) return undefined;
    const server = typeof input.server === "string" ? input.server.trim() : "";
    const tool = typeof input.tool === "string" ? input.tool.trim() : "";
    if (server !== "" && tool !== "") return { server, tool };
    return undefined;
  }
  if (trimmedName.includes("__")) {
    const parts = trimmedName.split("__");
    if (parts.length >= 3 && parts[0] === "mcp") {
      const server = parts[1]!.trim();
      const tool = parts.slice(2).join("__").trim();
      if (server !== "" && tool !== "") return { server, tool };
    }
  }
  return undefined;
}

import { LOCALE, UI } from "./locale";
import { ActivityTimeline } from "./activity-timeline";
import {
  DSH_SUBAGENT_METADATA_KEY,
  formatSubagentModel,
  isSubagentToolName,
  parseRelayedAgentMessage,
  parseSubagentActivation,
  parseSubagentSettlementMessage,
  type DshSubagentMetadata,
  type SubagentKind,
  type SubagentLogEventLike,
  type SubagentMode,
  type SubagentStatus,
  type SubagentTelemetry,
} from "../shared/subagent-card";
import {
  extractMagpieWebInput,
  magpieWebToolKind,
  parseMagpieWebFetchOutput,
  parseMagpieWebSearchOutput,
} from "../shared/magpie-web-search";

interface DshEvent {
  type: string;
  seq?: number;
  time?: number;
  [key: string]: unknown;
}

interface SubagentCatalogRecord {
  childId: string;
  name?: string;
  label?: string;
  mode?: SubagentMode;
  createdAt?: number;
}

interface SubagentSettlementRecord {
  status?: SubagentStatus;
  report?: string;
}

interface TrackedSubagentCall {
  callId: string;
  kind: SubagentKind;
  input: Record<string, unknown>;
  callTime?: number;
  resultTime?: number;
  output?: string;
  resultMeta?: Record<string, unknown>;
  failed: boolean;
  canceled: boolean;
  completed: boolean;
  activationName?: string;
  childId?: string;
}

/** Snapshot of per-session subagent correlation state handed from replay to live builder. */
export interface SubagentTimelineStateSnapshot {
  catalogByChildId: ReadonlyMap<string, SubagentCatalogRecord>;
  catalogByName: ReadonlyMap<string, string>;
  calls: ReadonlyMap<string, TrackedSubagentCall>;
  callByChildId: ReadonlyMap<string, string>;
  callByName: ReadonlyMap<string, string>;
  telemetry: ReadonlyMap<string, SubagentTelemetry>;
  settlements: ReadonlyMap<string, SubagentSettlementRecord>;
  agentMessages: ReadonlyMap<string, string>;
}

/**
 * The bridge's transient assistant-snapshot event type.
 *
 * DSH's durable `assistant/message` only exists once a step settles, so the
 * bridge subscribes to DSH's per-chunk `agent/assistant-stream` frames, folds
 * them into a growing snapshot, and forwards it under this type over the same
 * `session.event` envelope. It is a middle-layer frame: never appended to a
 * session log, never seen by history replay.
 */
export const ASSISTANT_DELTA_EVENT = "paseo/assistant-delta";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { value: raw };
  }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const hasImage = content.some((block) => isRecord(block) && block.type === "image");
  const texts = content
    .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""));
  return hasImage ? texts.filter((part) => part !== "").join("\n") : texts.join("");
}

/*
 * Paseo's markdown-image source rules, ported verbatim from the host's own
 * provider-image-output.js (`renderProviderImageOutputAsAssistantMarkdown`).
 *
 * A provider draws a picture by emitting an `assistant_message` whose text is a
 * markdown image; the host then fetches the bytes itself over its file RPC. The
 * source has to be a URI it understands: an absolute path becomes `file://` plus
 * the path with **each segment** `encodeURIComponent`-ed — a space in a
 * directory name would otherwise split the destination — and Windows paths get
 * their drive/UNC forms. Keeping these byte-for-byte equivalent to the host is
 * the whole point: this is a copy of an existing shape, not a new one.
 */

/** Escape an image's alt text the way the host does (`\` and `]`). */
function escapeMarkdownImageAlt(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

/** Percent-encode a path segment by segment, leaving the separators alone. */
function encodeFilePath(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** The `file:` URI for a Windows path (drive letter or UNC share), or undefined. */
function windowsFileUri(value: string): string | undefined {
  const isWindowsNetworkPath = value.startsWith("\\\\");
  let normalizedPath = value.replace(/\\/g, "/");
  if (/^\/\/\?\/UNC\//i.test(normalizedPath)) {
    normalizedPath = `//${normalizedPath.slice(8)}`;
  } else if (/^\/\/\?\/[A-Za-z]:\//.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(4);
  }
  if (/^[A-Za-z]:\//.test(normalizedPath)) {
    const drive = normalizedPath.slice(0, 2);
    return `file:///${drive}${encodeFilePath(normalizedPath.slice(2))}`;
  }
  if (isWindowsNetworkPath && normalizedPath.startsWith("//")) {
    return `file:${encodeFilePath(normalizedPath)}`;
  }
  return undefined;
}

/** An absolute host path as a markdown image source (`file://` + encoding). */
function markdownImageSource(value: string): string {
  const windowsUri = windowsFileUri(value);
  if (windowsUri !== undefined) return windowsUri;
  if (value.startsWith("/")) return `file://${encodeFilePath(value)}`;
  return value;
}

/** As {@link markdownImageSource}, plus the host's `)` escaping for markdown. */
function escapeMarkdownImageSource(value: string): string {
  return markdownImageSource(value).replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

/**
 * One picture row per image block the bridge stamped with a `hostPath`.
 *
 * The bridge appends `hostPath` — the attachment's durable absolute path — to
 * each `{type:"image", attachment}` block of a `tool/result` (see
 * `dsh-bridge/lib/image-host-path.js`); a block without one produces no row at
 * all, so the tool result's own text stays the only trace of it rather than an
 * empty picture with no source.
 *
 * `alt` is the attachment's own file name, run through the host's escaping rule,
 * falling back to `Image` when DSH recorded none.
 *
 * The id is derived from the call and the block's position **on purpose**:
 * Paseo folds a snapshot into the row it already has only while the id (and
 * `messageId`) match, so replaying the same log emits the same id and the same
 * text — which the host drops as an empty delta. That dedup is accepted
 * behaviour, never a reason to randomize the id (`mapTimelineItem`:
 * `text.startsWith(previousText) ? slice : text`, and an empty delta returns
 * null).
 */
function imageRows(callId: string, content: unknown): Array<{ id: string; text: string }> {
  if (!Array.isArray(content)) return [];
  const rows: Array<{ id: string; text: string }> = [];
  content.forEach((block, index) => {
    if (!isRecord(block) || block.type !== "image") return;
    const hostPath = stringField(block, "hostPath");
    if (hostPath === undefined) return;
    const attachment = isRecord(block.attachment) ? block.attachment : {};
    const alt = escapeMarkdownImageAlt(stringField(attachment, "name") ?? "Image");
    rows.push({
      id: `image:${callId}:${index}`,
      text: `![${alt}](${escapeMarkdownImageSource(hostPath)})`,
    });
  });
  return rows;
}

/**
 * The questions an `ask_user_question` call asked, and the answers it settled
 * with.
 *
 * Paseo's own Codex adapter writes both into this row's text, and the questions
 * are the only durable record there is: the permission card is transient and is
 * never replayed, so without this a reopened session could not say what was
 * asked or what was chosen. The answers are the result's JSON body —
 * `{"answers":[{"id","selected","custom"}]}`, the shape DSH's own
 * `user-questions` package reads back.
 */
function askedAndAnswered(input: Record<string, unknown>, output: string | undefined): string {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const asked = questions
    .map((question) => {
      if (!isRecord(question)) return "";
      const head = stringField(question, "header") ?? stringField(question, "id") ?? "";
      const prompt = stringField(question, "question") ?? "";
      const labels = Array.isArray(question.options)
        ? question.options
            .map((option) => (isRecord(option) ? stringField(option, "label") : undefined))
            .filter((label): label is string => label !== undefined)
        : [];
      const lines = [head === "" ? prompt : `${head}: ${prompt}`];
      if (labels.length > 0) lines.push(`Options: ${labels.join(", ")}`);
      return lines.join("\n");
    })
    .filter((text) => text !== "")
    .join("\n\n")
    .trim();
  const answers = answerLines(output);
  if (asked === "") return answers ?? "";
  return answers === undefined ? asked : `${asked}\n\nAnswers:\n${answers}`;
}

/** `id: selected, …` lines from an answer batch, when the result carried one. */
function answerLines(output: string | undefined): string | undefined {
  if (output === undefined || output === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.answers)) return undefined;
  const lines = parsed.answers
    .map((answer) => {
      if (!isRecord(answer)) return "";
      const id = stringField(answer, "id") ?? "";
      const selected = Array.isArray(answer.selected)
        ? answer.selected.filter((value): value is string => typeof value === "string")
        : [];
      const custom = stringField(answer, "custom");
      const values = custom === undefined ? selected : [...selected, custom];
      return `${id}: ${values.join(", ")}`;
    })
    .filter((line) => line !== "");
  return lines.length === 0 ? undefined : lines.join("\n");
}

function stringField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * `turn`/`step` of one event, for a warning that has to be locatable.
 *
 * DSH carries both on the events that name a tool, and `?` is honest about an
 * event that does not: a warning with a wrong position is worse than one with a
 * missing position.
 */
function positionOf(data: Record<string, unknown>): string {
  const turn = typeof data.turn === "number" ? data.turn : "?";
  const step = typeof data.step === "number" ? data.step : "?";
  return `turn ${turn}, step ${step}`;
}

/** Cap for a question-derived row title; longer prompts are cut with an ellipsis. */
const QUESTION_TITLE_LIMIT = 80;

/**
 * The first question's prompt (or its header) as the row's second half.
 *
 * A `plain_text` row's head is `label · summary`: `label` comes from the tool's
 * own title (「提问」) and `summary` from this detail's `label`. Leaving DSH's
 * generic row title there made both halves identical — the client dedupes them —
 * so the row read just 「提问」 and the question itself only appeared after
 * expanding. The prompt is what the user wants to read in the head; the header
 * (a short category label) is only the fallback for a prompt-less question.
 */
function questionRowTitle(input: Record<string, unknown>): string | undefined {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  for (const question of questions) {
    if (!isRecord(question)) continue;
    const title = stringField(question, "question") ?? stringField(question, "header");
    const trimmed = title?.trim() ?? "";
    if (trimmed === "") continue;
    return trimmed.length > QUESTION_TITLE_LIMIT ? `${trimmed.slice(0, QUESTION_TITLE_LIMIT)}…` : trimmed;
  }
  return undefined;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Paseo's tool detail, as the protocol defines it.
 *
 * DSH's `presentationMeta` (`tool/result` → `data.meta`) is the only copy of the
 * structured result there is: numbered `read` lines, hunk-level diffs, matches
 * grouped by file, web sources, the `write` operation. It does **not** ride on
 * this detail. The plugin subprocess runs every outgoing event through
 * `ProviderEventSchema.parse(...)` (`@getpaseo/plugin/dist/server/provider.js`),
 * and `toolCallDetailSchema`'s members are all `.strip()` — an unknown `detail.meta`
 * is deleted at that boundary, silently. It travels on the item's own
 * `metadata` instead (see {@link toolMetadata}), which is a `jsonObjectSchema`
 * and survives the parse. The protocol fields that *do* exist are filled here as
 * well — see {@link withPresentationMeta} — so Paseo's stock `read`/`search`/
 * `fetch` rendering keeps working off the same result.
 */
export type ToolDetail = ProviderToolCallDetail;

/** One member of {@link ToolDetail}, for filling its protocol fields in place. */
type ToolDetailOf<T extends ProviderToolCallDetail["type"]> = Extract<
  ProviderToolCallDetail,
  { type: T }
>;

/**
 * The `metadata` key DSH's raw result meta travels under.
 *
 * A literal rather than a shared import: the server half and the client half are
 * compiled and shipped separately (the client bundle is platform-neutral and
 * cannot import this file), so the one thing they must agree on is the string.
 * `harness/tool-call-check.cjs` reads both sources and asserts they match.
 */
export const PRESENTATION_META_KEY = "presentationMeta";

/** `meta.lines` of a DSH `read` result, or undefined for any other shape. */
function metaLines(meta: Record<string, unknown>): Array<{ number: number; text: string }> | undefined {
  if (!Array.isArray(meta.lines)) return undefined;
  const lines: Array<{ number: number; text: string }> = [];
  for (const line of meta.lines) {
    if (!isRecord(line) || typeof line.number !== "number" || typeof line.text !== "string") {
      return undefined;
    }
    lines.push({ number: line.number, text: line.text });
  }
  return lines;
}

/** `meta.files` of a DSH `grep` result: matched lines grouped by file. */
function metaMatchFiles(
  meta: Record<string, unknown>,
): Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }> | undefined {
  if (!Array.isArray(meta.files)) return undefined;
  const files: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }> = [];
  for (const file of meta.files) {
    if (!isRecord(file) || typeof file.path !== "string" || !Array.isArray(file.matches)) return undefined;
    const matches: Array<{ lineNumber: number; line: string }> = [];
    for (const match of file.matches) {
      if (!isRecord(match) || typeof match.lineNumber !== "number" || typeof match.line !== "string") {
        return undefined;
      }
      matches.push({ lineNumber: match.lineNumber, line: match.line });
    }
    files.push({ path: file.path, matches });
  }
  return files;
}

/**
 * `meta.diffs` of a DSH `edit`/`write` result: hunk-level replacements with
 * context. `write` sends `[]` for a create, which is a valid list.
 *
 * DSH's `FileDiff.oldText` is `string | null`: `null` is a pure-insertion hunk —
 * a create, or the first write into a file that was empty at call time — and it
 * is documented as "no prior content available at call time"
 * (`@deepseek-ai/dsh-tools` `presentation.d.ts`). Paseo's diff has no null side,
 * so it normalizes to the empty string here: the removed side really is empty,
 * which is what `""` renders as. Rejecting it (the previous behaviour) made a
 * legitimate meta look unrecognized — the diff card silently fell back to the
 * plain result text while a warning blamed DSH for a shape it declares.
 */
function metaDiffs(
  meta: Record<string, unknown>,
): Array<{ path: string; oldText: string; newText: string }> | undefined {
  if (!Array.isArray(meta.diffs)) return undefined;
  const diffs: Array<{ path: string; oldText: string; newText: string }> = [];
  for (const diff of meta.diffs) {
    if (!isRecord(diff) || typeof diff.path !== "string" || typeof diff.newText !== "string") {
      return undefined;
    }
    const oldText = diff.oldText;
    if (oldText !== null && typeof oldText !== "string") return undefined;
    diffs.push({ path: diff.path, oldText: oldText ?? "", newText: diff.newText });
  }
  return diffs;
}

/**
 * `meta.sources` of a DSH `web_search` result as Paseo's `webResults`.
 *
 * DSH's source title is optional; Paseo's `webResults` requires one, and an
 * empty link text would read as a broken row, so an untitled source falls back
 * to its URL. The source itself still rides in `meta` untouched.
 */
function metaSources(meta: Record<string, unknown>): Array<{ title: string; url: string }> | undefined {
  if (!Array.isArray(meta.sources)) return undefined;
  const sources: Array<{ title: string; url: string }> = [];
  for (const source of meta.sources) {
    if (!isRecord(source) || typeof source.url !== "string") return undefined;
    const title = stringField(source, "title") ?? source.url;
    sources.push({ title, url: source.url });
  }
  return sources;
}

/**
 * Fold DSH's `presentationMeta` into a tool detail.
 *
 * Two halves, in this order:
 *   1. Fill the protocol fields Paseo already defines for this kind of result —
 *      `offset`, `filePaths`, `numFiles`, `numMatches`, `truncated`, `mode`,
 *      `webResults`, `code` — so the stock row keeps rendering.
 *   2. Hand the raw meta back, for `metadata.presentationMeta` to carry: line
 *      numbers and `lang`, hunk diffs, grouped matches, sources' snippets are
 *      all things the closed detail union cannot express.
 *
 * It deliberately does **not** return the meta on the detail: `detail.meta` is
 * stripped by `ProviderEventSchema.parse` before the event leaves this process
 * (see {@link ToolDetail}), so a field written there never reaches the client.
 *
 * A meta whose shape does not match its tool is *reported*, never swallowed:
 * the row keeps the plain result text and loses only structure it never had. An
 * absent meta is the normal case for a failed tool and for DSH's `bash`, which
 * declares no `presentationMeta` at all — that is not a mismatch. The verbatim
 * meta still travels even when a shape did not match, so the client half — which
 * owns the fallback — is the one that decides.
 */
function withPresentationMeta(
  detail: ToolDetail,
  name: string,
  meta: unknown,
  warn: (line: string) => void,
): { detail: ToolDetail; presentationMeta: JsonValue | undefined } {
  if (meta === undefined || meta === null) return { detail, presentationMeta: undefined };
  if (!isRecord(meta)) {
    warn(`meta: ${name} returned a non-object presentation meta (${typeof meta}); kept the plain result text`);
    return { detail, presentationMeta: undefined };
  }
  const out: ToolDetail = { ...detail };
  const unmatched = (expected: string): void => {
    warn(`meta: ${name} returned an unrecognized presentation meta (expected ${expected}); kept the plain result text`);
  };
  switch (detail.type) {
    case "read": {
      // {path, offset, lines:[{number,text}], totalLines, lang?}
      if (metaLines(meta) === undefined || typeof meta.totalLines !== "number") {
        unmatched("path/offset/lines[]/totalLines");
        break;
      }
      const read = out as ToolDetailOf<"read">;
      if (typeof meta.offset === "number") read.offset = meta.offset;
      break;
    }
    case "edit": {
      // {diffs:[{path, oldText, newText}]} — hunk-level, with context lines.
      if (metaDiffs(meta) === undefined) unmatched("diffs[]");
      break;
    }
    case "write": {
      // {operation:"create"|"update", diffs:[{path, oldText, newText}]}
      // A create carries `diffs: []` — an empty list is a valid create, not a
      // mismatched shape.
      const operation = meta.operation;
      if ((operation !== "create" && operation !== "update") || metaDiffs(meta) === undefined) {
        unmatched("operation/diffs[]");
      }
      break;
    }
    case "search": {
      const search = out as ToolDetailOf<"search">;
      if (detail.toolName === "web_search") {
        // {sources:[{url, title?}], truncated, answer?}
        const sources = metaSources(meta);
        if (sources === undefined || typeof meta.truncated !== "boolean") {
          unmatched("sources[]/truncated");
          break;
        }
        if (sources.length > 0) search.webResults = sources;
        search.truncated = meta.truncated;
        break;
      }
      if (meta.shape === "matches") {
        // grep: {shape:"matches", files:[{path,matches:[{lineNumber,line}]}], truncated, total}
        // `total` counts every parsed match; the groups hold what survived the
        // inline and meta caps, which is what `numMatches` reports.
        const files = metaMatchFiles(meta);
        if (files === undefined || typeof meta.total !== "number") {
          unmatched('shape:"matches"/files[]/total');
          break;
        }
        if (files.length > 0) search.filePaths = files.map((file) => file.path);
        search.numFiles = files.length;
        search.numMatches = files.reduce((sum, file) => sum + file.matches.length, 0);
        search.mode = "content";
        if (typeof meta.truncated === "boolean") search.truncated = meta.truncated;
        break;
      }
      if (meta.shape === "paths") {
        // glob: {shape:"paths", paths:[...], truncated, total}
        if (!isStringArray(meta.paths) || typeof meta.total !== "number") {
          unmatched('shape:"paths"/paths[]/total');
          break;
        }
        if (meta.paths.length > 0) search.filePaths = meta.paths;
        search.numFiles = meta.paths.length;
        search.mode = "files_with_matches";
        if (typeof meta.truncated === "boolean") search.truncated = meta.truncated;
        break;
      }
      unmatched('shape:"matches"|"paths"');
      break;
    }
    case "fetch": {
      // {url, statusCode, truncated} — `url` is the final URL after redirects.
      if (typeof meta.url !== "string" || typeof meta.statusCode !== "number") {
        unmatched("url/statusCode");
        break;
      }
      const fetch = out as ToolDetailOf<"fetch">;
      fetch.url = meta.url;
      fetch.code = meta.statusCode;
      break;
    }
    case "unknown": {
      // `read_image` carries {path}; `apply_patch` (DSH 0.3.0+) carries
      // {diffs:[{path, oldText, newText}], stopped:boolean}.
      if (name === "read_image" && typeof meta.path !== "string") unmatched("path");
      if (
        name === "apply_patch" &&
        (metaDiffs(meta) === undefined || (meta.stopped !== undefined && typeof meta.stopped !== "boolean"))
      ) {
        unmatched("diffs[]/stopped");
      }
      break;
    }
    default:
      // `shell` (DSH's bash declares no `presentationMeta`), `plan`,
      // `plain_text`, `sub_agent`: no protocol field to fill. The raw meta still
      // rides along on the item's metadata for a renderer that knows what to do
      // with it.
      break;
  }
  return { detail: out, presentationMeta: meta as JsonValue };
}

/**
 * Provider metadata for one tool call.
 *
 * Three entries, and every tool-call item carries the first two:
 *
 * - `description`: DSH's bash tool requires a model-written description on every
 *   call, and DSH's own UI titles the row with it rather than with the command.
 *   Paseo's `shell` detail has no field for it, so it rides here, and the client
 *   reads it back in `toolCallData`.
 * - `locale`: the language this process resolved (`server/locale.ts`). The
 *   client half cannot resolve one for itself — the bundle is compiled for a
 *   `neutral` platform with no `define`, so `process.env` is unreachable, and
 *   the host app's own i18n is not a plugin export. `metadata` is the protocol's
 *   one free-form provider-owned passthrough, so the resolved locale travels on
 *   every row rather than being asked for again.
 * - `presentationMeta`: DSH's raw `data.meta`, verbatim, on the completed row
 *   only. It cannot live on `detail` (the schema strips unknown detail fields —
 *   see {@link ToolDetail}); `metadata` is a `jsonObjectSchema` and crosses the
 *   process boundary intact. The client half validates the shape and falls back
 *   to the plain result text when it does not match.
 *
 * Every item, not just the first: the client adopts the locale while
 * transforming a row, and React never re-renders a row that already
 * transformed. A session whose only row arrived before the hint would keep the
 * client's default for good, which is why a bare `{ locale }` is a *complete*
 * metadata rather than something the caller may skip.
 *
 * A fourth entry, `teamRoster`, carries the session's current
 * `name → description` roster, learned from `spawn_teammate` / `list_agents`
 * rows (live and replayed) and merged into the live builder after replay. It
 * rides only on the **team tool rows** whose head or card consumes it (`send_message` / `interrupt_agent` / `spawn_teammate` /
 * `list_agents` / `team_task_*`), not on every tool row: a full roster on every
 * bash/command row multiplied provider metadata for a field those rows never
 * read. It is a per-session snapshot, never a process-global map, so two
 * sessions with a member of the same name cannot contaminate each other. The
 * shape is `Record<string, string>`; only non-empty descriptions appear, so a
 * missing key means "no description" and the client falls back to the wire
 * target.
 */
function finiteTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function metaNonNegativeInt(meta: Record<string, unknown> | undefined, key: string): number | undefined {
  if (meta === undefined) return undefined;
  const value = meta[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function metaNonNegativeNumber(meta: Record<string, unknown> | undefined, key: string): number | undefined {
  if (meta === undefined) return undefined;
  const value = meta[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toolMetadata(
  input: Record<string, unknown>,
  presentationMeta: JsonValue | undefined,
  teamRoster?: ReadonlyMap<string, string>,
  jobTitle?: string,
  dshSubagent?: DshSubagentMetadata,
): Record<string, JsonValue> {
  const description = stringField(input, "description");
  return {
    ...(description === undefined || description === "" ? {} : { description }),
    ...(jobTitle === undefined || jobTitle === "" ? {} : { [JOB_TITLE_METADATA_KEY]: jobTitle }),
    locale: LOCALE,
    ...(teamRoster === undefined ? {} : { [TEAM_ROSTER_METADATA_KEY]: rosterRecord(teamRoster) }),
    ...(presentationMeta === undefined ? {} : { [PRESENTATION_META_KEY]: presentationMeta }),
    ...(dshSubagent === undefined ? {} : { [DSH_SUBAGENT_METADATA_KEY]: dshSubagent as unknown as JsonValue }),
  };
}

/**
 * DSH's structured failure identity, copied from the `tool/result` event's
 * `error` onto the row's `metadata`.
 *
 * `code` is a `HarnessError.code` the client may have words for
 * (`APPROVAL_REJECTED`, `ABORTED`, …); `name` is the error class
 * (`ApprovalError`, `ToolNotFoundError`, …) and is shown only in the expanded
 * block; `reason` is DSH's raw user-facing detail, which the client uses only
 * when the result text is empty (`message.content` never carries it). All three
 * already ride on rc.1's `tool/result`; `metadata` is the plugin's free-form
 * passthrough, so this adds no wire field.
 *
 * Empty values are omitted rather than sent as "": the client's "no identity"
 * state is the missing key, the same convention `toolMetadata` uses.
 */
function toolFailureMetadata(error: Record<string, unknown>): Record<string, JsonValue> {
  const code = stringField(error, "code");
  const name = stringField(error, "name");
  const reason = stringField(error, "reason");
  return {
    ...(code === undefined ? {} : { errorCode: code }),
    ...(name === undefined ? {} : { errorName: name }),
    ...(reason === undefined ? {} : { errorReason: reason }),
  };
}

/**
 * The metadata for a tool-call row that has no arguments to read a description
 * from (a `/command` row) and no result meta yet. It carries the locale only:
 * the roster is white-listed to the team tool rows (`TEAM_ROSTER_TOOLS`), and a
 * `/command` row never consumes it.
 */
function localeMetadata(): Record<string, JsonValue> {
  return { locale: LOCALE };
}

/** The metadata key carrying {@link toolMetadata}'s team roster. */
const TEAM_ROSTER_METADATA_KEY = "teamRoster";

/**
 * The metadata key carrying a background job's own one-line title on its
 * `job_output` row.
 *
 * The model writes a `description` for every bash call ("查看构建是否已开跑"),
 * and DSH titles both its own tool row and the composer's jobs pill with it.
 * The registry keeps it keyed by the job's `label` (DSH sets `label:
 * args.command`), so the bridge can resolve `job_id -> label -> description`
 * and attach the answer as `jobTitle` on the `tool/call` event. The row's head
 * prefers it and the job id moves into the card: `读取任务输出 ·
 * bash-70c2a55dab7444e6` names a machine, while the description names the work.
 *
 * Absent means "no title known" and the head stays the job id — never an
 * invented one: a replay whose job registry no longer lists the job (a new
 * process re-opened the session) legitimately has nothing better to say.
 */
const JOB_TITLE_METADATA_KEY = "jobTitle";

/**
 * The tools whose rows consume the roster: their heads name a member
 * (`send_message` / `interrupt_agent`) or their card is the roster itself
 * (`spawn_teammate` / `list_agents` / `team_task_*`). Every other tool row is
 * left without the key: carrying a full roster on bash/command/activity rows
 * multiplied provider metadata for a field those rows never read.
 */
const TEAM_ROSTER_TOOLS: ReadonlySet<string> = new Set([
  "send_message",
  "interrupt_agent",
  "spawn_teammate",
  "list_agents",
  "team_task_create",
  "team_task_get",
  "team_task_update",
  "team_task_list",
]);

/** Whether a tool row is allowed to carry {@link TEAM_ROSTER_METADATA_KEY}. */
function carriesTeamRoster(name: string): boolean {
  return TEAM_ROSTER_TOOLS.has(name);
}

/** A plain JSON record of the map, for the provider metadata boundary. */
function rosterRecord(roster: ReadonlyMap<string, string>): Record<string, JsonValue> {
  const record: Record<string, JsonValue> = {};
  for (const [name, description] of roster) record[name] = description;
  return record;
}

/**
 * The query list DSH's `web_search` takes (`queries: string[]`, 1..N merged).
 *
 * DSH titles its own search card with `args.queries.join(", ")`. Paseo's search
 * detail has a single-line `query`, so each query contributes its first line and
 * the parts join with that same separator. Returns undefined for anything that
 * is not a non-empty array of non-empty strings, so the caller can fall through
 * to its other candidate fields.
 */
function queryList(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parts = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.split("\n")[0].trim())
    .filter((item) => item !== "");
  return parts.length === 0 ? undefined : parts.join(", ");
}

/**
 * Map one DSH tool call onto the richest Paseo tool detail available.
 *
 * Built from the call's arguments and its rendered result text only; DSH's
 * structured result metadata is folded in separately by
 * {@link withPresentationMeta}, because it belongs to the result event rather
 * than to the call.
 */
function toolDetail(name: string, input: Record<string, unknown>, output?: string): ToolDetail {
  const magpieWeb = magpieWebToolKind(name, mcpIdentityForTool(name, input), input);
  if (magpieWeb === "web_search") {
    const args = extractMagpieWebInput(name, input);
    return {
      type: "search",
      query: stringField(args, "query") ?? "",
      toolName: "web_search",
      ...(output === undefined ? {} : { content: output }),
    };
  }
  if (magpieWeb === "web_fetch") {
    const args = extractMagpieWebInput(name, input);
    return {
      type: "fetch",
      url: stringField(args, "url") ?? "",
      ...(output === undefined ? {} : { result: output }),
    };
  }
  const filePath = stringField(input, "file_path") ?? stringField(input, "filePath");
  switch (name) {
    case "bash":
    case "pwsh": {
      const command = stringField(input, "command") ?? "";
      // `exitCode` is in the protocol, but DSH cannot fill it today: its bash
      // tool declares no `presentationMeta` (0 of 1836 real bash results carry
      // one) and no DSH tool takes an `exit_code` argument, so the read below
      // never matches. Kept for a provider/tool that does report one — do not
      // mistake it for a working data source.
      const exitCode = typeof input.exit_code === "number" ? input.exit_code : undefined;
      return {
        type: "shell",
        command,
        ...(stringField(input, "cwd") === undefined ? {} : { cwd: stringField(input, "cwd") as string }),
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "read":
      return {
        type: "read",
        filePath: filePath ?? "",
        ...(output === undefined ? {} : { content: output }),
        ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      };
    case "write":
      return {
        type: "write",
        filePath: filePath ?? "",
        ...(typeof input.content === "string" ? { content: input.content } : {}),
      };
    case "edit":
      return {
        type: "edit",
        filePath: filePath ?? "",
        ...(typeof input.old_string === "string" ? { oldString: input.old_string } : {}),
        ...(typeof input.new_string === "string" ? { newString: input.new_string } : {}),
      };
    case "grep":
    case "glob":
    case "web_search":
      return {
        type: "search",
        // `pattern` stays first: it is what grep/glob carry. `web_search` has no
        // string query at all — DSH passes `queries: string[]` — which is why
        // this row used to come out with an empty query.
        query:
          stringField(input, "pattern") ??
          stringField(input, "query") ??
          queryList(input.queries) ??
          stringField(input, "path") ??
          "",
        toolName: name === "web_search" ? "web_search" : name,
        ...(output === undefined ? {} : { content: output }),
      };
    case "web_fetch":
      return {
        type: "fetch",
        url: stringField(input, "url") ?? "",
        ...(output === undefined ? {} : { result: output }),
      };
    case "todo_write":
      return { type: "plain_text", label: UI.toolLabels.updateTasks, icon: "sparkles" };
    case "ask_user_question": {
      // Paseo's own Codex adapter fills this row's text with the prompts *and*
      // the answers (`mapCodexQuestionRequestToToolCall`). Without them the row
      // expands onto nothing, and — because the permission card is transient and
      // never replayed — a reopened session could not say what was asked or what
      // was chosen. Both halves are already in hand: the questions ride on the
      // call's arguments, the answers are the result's JSON body.
      //
      // The label is the row's second half, not the body title: use the first
      // question's prompt (header only when it has no prompt) so the head reads
      // 「提问 · <问题正文>」. No questions falls back to DSH's own row title
      // (then the client dedupes the two halves and the head is just 「提问」).
      return {
        type: "plain_text",
        label: questionRowTitle(input) ?? UI.toolLabels.askedUser,
        icon: "sparkles",
        text: askedAndAnswered(input, output),
      };
    }
    case "exit_plan_mode":
      // Paseo renders this as the readable plan card, and its own Codex adapter
      // emits the same item next to the approval buttons. The plan has to be
      // visible *before* the choice, so this is the copy that carries it.
      return { type: "plan", text: stringField(input, "plan") ?? "" };
    case "subagent":
      return {
        type: "sub_agent",
        ...(stringField(input, "description") === undefined
          ? {}
          : { description: stringField(input, "description") as string }),
        log: output ?? "",
      };
    case "worktree_setup":
      // Paseo's protocol *does* have a typed `worktree_setup` detail (its Codex
      // provider emits one), and this is the one place that must not emit it.
      //
      // The client half replaces the drawing of every tool row, and its
      // `toolCallData` switch has no case for that type: an unhandled type falls
      // to a `default` that leaves the summary, headline and body empty, while
      // the raw-argument fallback is gated on `type === "unknown"`. So a typed
      // `worktree_setup` renders as an icon over nothing — measured
      // `{summary:"",headline:"",body:"",hasDetail:false}`. Folding it into
      // `unknown` is what keeps the row readable, and it costs nothing: DSH has
      // no such tool (it is not among the 62 tool names real sessions carry), so
      // this branch only has to hold the invariant "no detail type the client
      // cannot draw". Whatever `presentationMeta` DSH sends still rides along
      // on the item's `metadata.presentationMeta` via
      // {@link withPresentationMeta} — a shape it does not recognize warns
      // rather than throwing — so a client that learns the typed shape later has
      // the raw result to read.
      return {
        type: "unknown",
        input: input as unknown as JsonValue,
        output: (output ?? null) as JsonValue,
      };
    default:
      return {
        type: "unknown",
        input: input as unknown as JsonValue,
        output: (output ?? null) as JsonValue,
      };
  }
}

/**
 * The statuses Paseo's `AgentTaskItem` understands (`@getpaseo/protocol`
 * agent-types: `status?: "pending" | "in_progress" | "completed"`).
 *
 * Carried through instead of being flattened to `completed`: without it an
 * in-progress row is indistinguishable from a pending one, which is why the
 * todo card could never show which item the model is actually on.
 */
type TodoItemStatus = "pending" | "in_progress" | "completed";

/** One row of Paseo's native todo card. `completed` stays for older hosts. */
interface TodoItem {
  text: string;
  completed: boolean;
  status: TodoItemStatus;
}

/**
 * Extract `todo_write` items into Paseo's native todo row.
 *
 * `status` is passed through when it is one of the three the protocol declares
 * and normalised to `pending` otherwise (a status DSH adds later must not make
 * the row look done). `completed` is kept beside it because older Paseo hosts
 * only read that field; the two cannot disagree, since `completed` is derived
 * from the same normalised status.
 *
 * An empty result is a **clear signal**, not "nothing to report": the model
 * calls `todo_write` with an empty list to remove the task list, and Paseo's
 * host deletes the agent's tasks when it receives an empty `todo` item. This
 * function used to turn that empty array into `null`, the caller skipped it, and
 * the native task list / todo pill kept showing the previous items forever — a
 * silent downgrade (FIELD-NOTES #94). Only a non-array `todos` (an input shape
 * that never meant "clear") still answers `null`.
 */
function todoItems(input: Record<string, unknown>): TodoItem[] | null {
  const raw = input.todos;
  if (!Array.isArray(raw)) return null;
  const items = raw
    .filter(isRecord)
    .map((todo): TodoItem => {
      const rawStatus = todo.status;
      const status: TodoItemStatus =
        rawStatus === "in_progress" || rawStatus === "completed" ? rawStatus : "pending";
      return {
        text:
          stringField(todo, "content") ?? stringField(todo, "text") ?? stringField(todo, "activeForm") ?? "",
        completed: status === "completed",
        status,
      };
    })
    .filter((todo) => todo.text !== "");
  // `[]` must be emitted: it is the host's clear-tasks signal. Returning null
  // here dropped it (see this function's doc).
  return items;
}

export class TimelineBuilder {
  #activity = new ActivityTimeline();
  #activityErrorId = 0;
  #subagentItems = new Map<string, Extract<ProviderTimelineItem, { type: "tool_call" }>>();
  #toolNames = new Map<string, string>();
  #toolCalls = new Map<string, { name: string; input: Record<string, unknown>; jobTitle?: string }>();
  /**
   * The session's current team roster (`name → description`), learned from the
   * `spawn_teammate` / `list_agents` events this builder consumed. A replay
   * builder additionally absorbs the historical rows, and `DshSession` merges
   * its snapshot into the live builder after a replay.
   *
   * Deliberately **not** process-global: one builder belongs to one session, so
   * two sessions whose teams both have a `reviewer` cannot see each other's
   * description. Every team tool row carries a snapshot of it in `metadata`
   * (see {@link toolMetadata}), because the client transforms a row once and
   * never re-renders it when a later roster read arrives.
   */
  #teamRoster = new Map<string, string>();
  /** Per-session `subagent/catalog` v3 records keyed by child session id. */
  #subagentCatalogByChildId = new Map<string, SubagentCatalogRecord>();
  /** Per-session `subagent/catalog` v3 name -> child session id index. */
  #subagentCatalogByName = new Map<string, string>();
  /** Per-session tracked `subagent` / `subagent_fork` tool calls keyed by callId. */
  #subagentCalls = new Map<string, TrackedSubagentCall>();
  /** Child session id -> owning non-failed delegation callId. */
  #subagentCallByChildId = new Map<string, string>();
  /** Delegation runtime name -> callId (handles `tool/result` before `subagent/catalog`). */
  #subagentCallByName = new Map<string, string>();
  /** Real measured child telemetry fed from `DshChildSession` or replay prefetch. */
  #subagentTelemetry = new Map<string, SubagentTelemetry>();
  /** Parent-observed `subagent-settled` terminal status & closing report per child id. */
  #subagentSettlements = new Map<string, SubagentSettlementRecord>();
  /** Latest relayed `agent-message` text per child id (used when settlement omits closing text). */
  #subagentAgentMessages = new Map<string, string>();
  /** Last emitted `DshSubagentMetadata` JSON signature per callId (covers replayed calls too). */
  #lastSubagentMetaSignature = new Map<string, string>();
  /**
   * `turn:step` -> the attempt identities this step has streamed, in order.
   *
   * A step can be attempted more than once (DSH retries a failed request inside
   * the same turn/step), and each attempt restarts the snapshot from empty. The
   * position in this list is what suffixes the item id so attempt 2's text does
   * not get appended to attempt 1's row — see {@link #assistantDelta}. Bounded
   * by the retry policy of one step and dropped when the turn ends.
   */
  #attempts = new Map<string, string[]>();
  /** commandId -> the command that ran, so `command/done` can title its own row. */
  #commands = new Map<string, { name: string; args: string }>();
  /**
   * Where an unrecognized `presentationMeta` is reported.
   *
   * The plugin passes its session log here; the bare default still prints, so a
   * shape that stops matching is never silent just because a caller forgot.
   */
  readonly #warn: (line: string) => void;
  /**
   * Tool calls that are still running.
   *
   * A turn that ends with entries here means no `tool/result` is coming — an
   * aborted turn takes the process with it. Left alone the row stays `running`
   * forever, and the client pulses a running row without any window, so it
   * blinks for the rest of the session's life and on every replay.
   */
  #runningTools = new Map<string, Extract<ProviderTimelineItem, { type: "tool_call" }>>();
  /**
   * `compactionId`s whose completed marker is already out.
   *
   * The bracket is `start` (Paseo `loading`) → `summary` (completed) → `end`.
   * Only the summary draws the completed state; an `end` for an id that already
   * got it is dropped, and the entry is removed together with it, which keeps a
   * replay of the same log byte-for-byte repeatable. **A second `completed` for
   * the same bracket is the one thing that must never happen** — see
   * {@link #compaction}.
   */
  #summarizedCompactions = new Set<string>();

  /**
   * `compactionId` -> trigger for markers still in Paseo's `loading` state.
   *
   * A log that stops on `compaction/start` (the process was killed mid-way)
   * would otherwise leave a row that pulses forever — Paseo's client pulses a
   * loading marker with no time window. {@link settleLoadingCompactions} closes
   * those, the same way {@link settleRunningTools} closes a tool whose result
   * never arrived. The trigger is kept beside the id so the settling row carries
   * the same reading the loading one did.
   */
  #loadingCompactions = new Map<string, "manual" | "auto">();

  /**
   * `commandId`s a compaction took over.
   *
   * A `/compact` writes both a `command/*` bracket and a `compaction/*` one, and
   * the compaction marker *is* that command's row: showing the command as well
   * prints two rows for one action. The link is DSH's own
   * (`compaction.sourceCommandId === command.commandId`), never the command name
   * — see {@link #commandDone}.
   */
  #compactionCommands = new Set<string>();
  /**
   * Goal state rows written while a `/command` bracket was open, not yet out.
   *
   * DSH writes `command/run` → `goal/change` → `command/done` for one `/goal`
   * (`dsh-commands` `execute` appends the bracket, the handler changes the goal
   * inside it). The command's own row only exists at `command/done` (its output
   * is there), so drawing the state row at `goal/change` put the effect above the
   * command that caused it. The row is held here and released by {@link consume}:
   * right after the bracket's `command/done`, before any other row that comes
   * first, and by {@link settleRunningTools} for a log that stops mid-bracket. It
   * is never dropped, and live and replay share this builder, so both paths get
   * the same order.
   */
  #heldGoalRows: ProviderTimelineItem[] = [];

  constructor(options: { warn?: (line: string) => void; teamRoster?: ReadonlyMap<string, string> } = {}) {
    this.#warn = options.warn ?? ((line) => console.warn(line));
    if (options.teamRoster !== undefined) this.setTeamRoster(options.teamRoster);
  }

  /**
   * Replace the roster with one snapshot.
   *
   * Used for a child builder's initial parent snapshot; live updates use
   * {@link mergeTeamRoster} so child-only descriptions survive. Entries with no
   * usable description are dropped; `labelFor` then falls back to the target.
   */
  setTeamRoster(roster: ReadonlyMap<string, string>): void {
    this.#teamRoster.clear();
    for (const [name, description] of roster) this.#absorbRosterEntry(name, description);
  }

  /** A copy, for a child builder that starts with this roster. */
  rosterSnapshot(): ReadonlyMap<string, string> {
    return new Map(this.#teamRoster);
  }

  /**
   * Merge a parent roster into this builder without clearing local entries.
   *
   * A child session may learn members from its own `list_agents`; a parent live
   * update adds/overwrites only the names the parent knows, and never deletes a
   * child-only entry. An empty input is a no-op (the caller may have no roster).
   */
  mergeTeamRoster(roster: ReadonlyMap<string, string>): void {
    if (roster.size === 0) return;
    for (const [name, description] of roster) this.#absorbRosterEntry(name, description);
  }

  /**
   * Merge one member, with the "missing vs explicitly empty" split:
   *
   * - a non-empty description sets the label;
   * - an **empty string** is DSH saying "this member has no description", so a
   *   stale label is removed;
   * - `undefined` is "this source says nothing about the description", so an
   *   existing label is kept (a later `list_agents` row must not erase a value
   *   learned from `spawn_teammate`'s input).
   */
  #absorbRosterEntry(name: unknown, description: unknown): void {
    if (typeof name !== "string" || name === "") return;
    if (typeof description === "string") {
      if (description.trim() === "") this.#teamRoster.delete(name);
      else if (this.#teamRoster.get(name) !== description) this.#teamRoster.set(name, description);
    }
  }

  /** `spawn_teammate`'s input is the earliest place a new member is named. */
  #absorbToolCallRoster(name: string, input: Record<string, unknown>): void {
    if (name !== "spawn_teammate") return;
    this.#absorbRosterEntry(input.name, input.description);
  }

  /**
   * `subagent/catalog` v3 is the roster source from DSH 0.2.2-rc.3 on.
   *
   * rc.3 hands out members through the subagent directory instead of the old
   * team tools, so `list_agents` now answers *plain text* lines
   * (`lead [running] — root agent`) and `spawn_teammate` no longer dispatches
   * anything. The durable fact that still carries both halves is the parent
   * log's own `subagent/catalog` event — measured shape on rc.3
   * (session `829f05cd`, five deliveries, one per child, all version 3):
   *
   * ```json
   * {"version":3,"childId":"…","childCreatedAt":…,"mode":"continuable",
   *  "label":"删除子代理行第二行短名","name":"impl-oneshot"}
   * ```
   *
   * `name` is the wire target (`send_message` / `interrupt_agent` address it),
   * `label` is the description the row should show. Only `version === 3` with a
   * non-empty `name` is read: an unknown version or a malformed payload is
   * ignored rather than turned into a dirty entry, because `labelFor` already
   * falls back to the target when no label was learned. The label itself goes
   * through {@link #absorbRosterEntry} unchanged, so "missing" (keep a known
   * label) and "explicitly empty" (drop it, fall back) keep their meaning.
   *
   * One child may be described more than once (the catalog is versioned); the
   * same-value check inside {@link #absorbRosterEntry} makes that a no-op
   * without a second dedupe table.
   */
  #absorbCatalogRoster(data: Record<string, unknown>): void {
    if (data.version !== 3) return;
    if (typeof data.name !== "string" || data.name === "") return;
    this.#absorbRosterEntry(data.name, data.label);
  }

  /**
   * Record durable `subagent/catalog` v3 identity (`childId`, `name`, `label`,
   * `mode`, `childCreatedAt`) so `subagent` / `subagent_fork` tool calls can
   * correlate to their child session and measured telemetry. Returns `childId`
   * when absorbed.
   */
  #absorbSubagentCatalog(data: Record<string, unknown>): string | undefined {
    if (data.version !== 3) return undefined;
    const childId = stringField(data, "childId");
    if (childId === undefined) return undefined;
    const prev = this.#subagentCatalogByChildId.get(childId);
    const name = stringField(data, "name") ?? prev?.name;
    const label = stringField(data, "label") ?? prev?.label;
    const mode: SubagentMode | undefined =
      data.mode === "continuable" || data.mode === "one-shot" ? data.mode : prev?.mode;
    const createdAt = finiteTime(data.childCreatedAt) ?? prev?.createdAt;
    const record: SubagentCatalogRecord = {
      childId,
      ...(name === undefined ? {} : { name }),
      ...(label === undefined ? {} : { label }),
      ...(mode === undefined ? {} : { mode }),
      ...(createdAt === undefined ? {} : { createdAt }),
    };
    this.#subagentCatalogByChildId.set(childId, record);
    if (name !== undefined) {
      this.#subagentCatalogByName.set(name, childId);
      const pendingCallId = this.#subagentCallByName.get(name);
      if (pendingCallId !== undefined) {
        const tracked = this.#subagentCalls.get(pendingCallId);
        if (
          tracked !== undefined &&
          tracked.completed &&
          !tracked.failed &&
          tracked.childId === undefined &&
          !this.#subagentCallByChildId.has(childId)
        ) {
          tracked.childId = childId;
          this.#subagentCallByChildId.set(childId, pendingCallId);
        }
      }
    }
    return childId;
  }

  /**
   * Absorb a parent `user/message` that is either a child's `agent-message`
   * relay or its `subagent-settled` completion notice. Returns the settled
   * `childId` when a settlement notice was absorbed.
   */
  #absorbSubagentUserMessage(data: Record<string, unknown>): string | undefined {
    const relayed = parseRelayedAgentMessage(data);
    if (relayed !== null) {
      this.#subagentAgentMessages.set(relayed.senderSessionId, relayed.text);
      return undefined;
    }
    const notice = parseSubagentSettlementMessage(data);
    if (notice === null) return undefined;
    const prev = this.#subagentSettlements.get(notice.senderSessionId);
    const resolvedReport =
      notice.report ??
      (notice.omittedForAgentMessage
        ? this.#subagentAgentMessages.get(notice.senderSessionId)
        : undefined);
    const next: SubagentSettlementRecord = {
      ...((notice.status ?? prev?.status) === undefined ? {} : { status: notice.status ?? prev?.status }),
      ...((resolvedReport ?? prev?.report) === undefined ? {} : { report: resolvedReport ?? prev?.report }),
    };
    this.#subagentSettlements.set(notice.senderSessionId, next);
    return notice.senderSessionId;
  }

  /**
   * Pre-scan a replayed parent event log before emitting rows so `subagent` and
   * `subagent_fork` tool calls already carry their durable catalog identity and
   * settled outcome in their original turn (Paseo does not merge cross-turn
   * `tool_call` updates).
   *
   * Returns the deduplicated list of `childId`s referenced by non-failed
   * `subagent` / `subagent_fork` calls in `events`.
   */
  preScanSubagentEvents(events: ReadonlyArray<SubagentLogEventLike>): string[] {
    const calls = new Map<string, { argsName?: string; activationName?: string; failed: boolean }>();
    for (const event of events) {
      const data = isRecord(event.data) ? event.data : {};
      if (event.type === "subagent/catalog") {
        this.#absorbSubagentCatalog(data);
      } else if (event.type === "user/message") {
        this.#absorbSubagentUserMessage(data);
      } else if (event.type === "assistant/message") {
        const message = isRecord(data.message) ? data.message : undefined;
        const content = message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!isRecord(block) || block.type !== "tool-call") continue;
            const name = stringField(block, "name");
            const callId = stringField(block, "id");
            if (name === undefined || callId === undefined || !isSubagentToolName(name)) continue;
            const args = parseArguments(block.arguments);
            const existing = calls.get(callId);
            calls.set(callId, {
              argsName: stringField(args, "name") ?? existing?.argsName,
              activationName: existing?.activationName,
              failed: existing?.failed ?? false,
            });
          }
        }
      } else if (event.type === "tool/call") {
        const name = stringField(data, "name");
        const callId = stringField(data, "callId");
        if (name === undefined || callId === undefined || !isSubagentToolName(name)) continue;
        const args = parseArguments(data.arguments);
        const existing = calls.get(callId);
        calls.set(callId, {
          argsName: stringField(args, "name") ?? existing?.argsName,
          activationName: existing?.activationName,
          failed: existing?.failed ?? false,
        });
      } else if (event.type === "tool/result") {
        const message = isRecord(data.message) ? data.message : undefined;
        const callId =
          stringField(data, "toolCallId") ??
          (message === undefined ? undefined : stringField(message, "toolCallId"));
        if (callId === undefined) continue;
        const existing = calls.get(callId);
        if (existing === undefined) continue;
        if (message?.isError === true) {
          existing.failed = true;
          continue;
        }
        const output = message === undefined ? "" : textOf(message.content);
        const activation = parseSubagentActivation(data.meta, output);
        if (activation !== null) existing.activationName = activation.name;
      }
    }

    const referenced: string[] = [];
    const seen = new Set<string>();
    for (const call of calls.values()) {
      if (call.failed) continue;
      const lookupName = call.activationName ?? call.argsName;
      if (lookupName === undefined) continue;
      const childId = this.#subagentCatalogByName.get(lookupName);
      if (childId === undefined || seen.has(childId)) continue;
      seen.add(childId);
      referenced.push(childId);
    }
    return referenced;
  }

  /** Snapshot subagent correlation state so the live builder inherits replay knowledge. */
  subagentStateSnapshot(): SubagentTimelineStateSnapshot {
    const calls = new Map<string, TrackedSubagentCall>();
    for (const [callId, tracked] of this.#subagentCalls) {
      calls.set(callId, { ...tracked });
    }
    return {
      catalogByChildId: new Map(this.#subagentCatalogByChildId),
      catalogByName: new Map(this.#subagentCatalogByName),
      calls,
      callByChildId: new Map(this.#subagentCallByChildId),
      callByName: new Map(this.#subagentCallByName),
      telemetry: new Map(this.#subagentTelemetry),
      settlements: new Map(this.#subagentSettlements),
      agentMessages: new Map(this.#subagentAgentMessages),
    };
  }

  /** Merge a replay builder's subagent correlation state without discarding newer live facts. */
  mergeSubagentState(snapshot: SubagentTimelineStateSnapshot): void {
    for (const [childId, entry] of snapshot.catalogByChildId) {
      if (!this.#subagentCatalogByChildId.has(childId)) {
        this.#subagentCatalogByChildId.set(childId, entry);
      }
    }
    for (const [name, childId] of snapshot.catalogByName) {
      if (!this.#subagentCatalogByName.has(name)) {
        this.#subagentCatalogByName.set(name, childId);
      }
    }
    for (const [callId, tracked] of snapshot.calls) {
      if (!this.#subagentCalls.has(callId)) {
        this.#subagentCalls.set(callId, { ...tracked });
      }
    }
    for (const [childId, callId] of snapshot.callByChildId) {
      if (!this.#subagentCallByChildId.has(childId)) {
        this.#subagentCallByChildId.set(childId, callId);
      }
    }
    for (const [name, callId] of snapshot.callByName) {
      if (!this.#subagentCallByName.has(name)) {
        this.#subagentCallByName.set(name, callId);
      }
    }
    for (const [childId, telemetry] of snapshot.telemetry) {
      if (!this.#subagentTelemetry.has(childId)) {
        this.#subagentTelemetry.set(childId, telemetry);
      }
    }
    for (const [childId, settlement] of snapshot.settlements) {
      if (!this.#subagentSettlements.has(childId)) {
        this.#subagentSettlements.set(childId, settlement);
      }
    }
    for (const [childId, message] of snapshot.agentMessages) {
      if (!this.#subagentAgentMessages.has(childId)) {
        this.#subagentAgentMessages.set(childId, message);
      }
    }
  }

  /** Current `callId -> DshSubagentMetadata` snapshot for all tracked subagent calls. */
  subagentCardsSnapshot(): Record<string, DshSubagentMetadata> {
    const out: Record<string, DshSubagentMetadata> = {};
    for (const [callId, tracked] of this.#subagentCalls) {
      const meta = this.#buildSubagentMetadata(tracked);
      out[callId] = meta;
      this.#lastSubagentMetaSignature.set(callId, JSON.stringify(meta));
    }
    return out;
  }

  /**
   * Record real measured telemetry for a child session and, if a correlated
   * `subagent` / `subagent_fork` tool call's metadata changed, return the
   * updated metadata (plus the in-place `ProviderTimelineItem` when that call
   * lives in this builder's items map).
   */
  recordSubagentTelemetry(
    childId: string,
    telemetry: SubagentTelemetry,
  ): { callId: string; metadata: DshSubagentMetadata; item?: ProviderTimelineItem } | undefined {
    if (childId === "") return undefined;
    const prev = this.#subagentTelemetry.get(childId);
    const merged: SubagentTelemetry = {
      ...((telemetry.status ?? prev?.status) === undefined ? {} : { status: telemetry.status ?? prev?.status }),
      ...((telemetry.report ?? prev?.report) === undefined ? {} : { report: telemetry.report ?? prev?.report }),
      ...((telemetry.mode ?? prev?.mode) === undefined ? {} : { mode: telemetry.mode ?? prev?.mode }),
      ...((telemetry.preset ?? prev?.preset) === undefined ? {} : { preset: telemetry.preset ?? prev?.preset }),
      ...((telemetry.model ?? prev?.model) === undefined ? {} : { model: telemetry.model ?? prev?.model }),
      ...((telemetry.label ?? prev?.label) === undefined ? {} : { label: telemetry.label ?? prev?.label }),
      ...((telemetry.steps ?? prev?.steps) === undefined ? {} : { steps: telemetry.steps ?? prev?.steps }),
      ...((telemetry.durationMs ?? prev?.durationMs) === undefined
        ? {}
        : { durationMs: telemetry.durationMs ?? prev?.durationMs }),
      ...((telemetry.outputTokens ?? prev?.outputTokens) === undefined
        ? {}
        : { outputTokens: telemetry.outputTokens ?? prev?.outputTokens }),
    };
    this.#subagentTelemetry.set(childId, merged);
    return this.#refreshSubagentItem(childId);
  }

  /**
   * Observe a live parent `user/message` (`subagent-settled` or `agent-message`)
   * and return the updated metadata/item if a correlated subagent call changed.
   */
  observeSubagentUserMessage(
    data: Record<string, unknown>,
  ): { callId: string; metadata: DshSubagentMetadata; item?: ProviderTimelineItem } | undefined {
    const childId = this.#absorbSubagentUserMessage(data);
    if (childId === undefined) return undefined;
    return this.#refreshSubagentItem(childId);
  }

  /**
   * Refresh any correlated subagent card after a live `subagent/catalog` event
   * arrives (e.g. supplying the child's localized `label` or `childId` after
   * `tool/result`).
   */
  observeSubagentCatalog(
    data: Record<string, unknown>,
  ): { callId: string; metadata: DshSubagentMetadata; item?: ProviderTimelineItem } | undefined {
    const childId = this.#absorbSubagentCatalog(data);
    if (childId === undefined) return undefined;
    return this.#refreshSubagentItem(childId);
  }

  #bindSubagentChild(tracked: TrackedSubagentCall): string | undefined {
    if (tracked.failed) return undefined;
    if (tracked.childId !== undefined) {
      if (!this.#subagentCallByChildId.has(tracked.childId)) {
        this.#subagentCallByChildId.set(tracked.childId, tracked.callId);
      }
      return tracked.childId;
    }
    if (!tracked.completed) return undefined;
    const candidateName = tracked.activationName ?? stringField(tracked.input, "name");
    if (candidateName === undefined) return undefined;
    if (!this.#subagentCallByName.has(candidateName)) {
      this.#subagentCallByName.set(candidateName, tracked.callId);
    }
    const childId = this.#subagentCatalogByName.get(candidateName);
    if (childId === undefined) return undefined;
    const owner = this.#subagentCallByChildId.get(childId);
    if (owner !== undefined && owner !== tracked.callId) return undefined;
    tracked.childId = childId;
    this.#subagentCallByChildId.set(childId, tracked.callId);
    return childId;
  }

  #buildSubagentMetadata(tracked: TrackedSubagentCall): DshSubagentMetadata {
    const input = tracked.input;
    const argRole =
      stringField(input, "name") ??
      stringField(input, "role") ??
      stringField(input, "subagent_type") ??
      stringField(input, "subAgentType") ??
      stringField(input, "agent_preset");
    const argTitle = stringField(input, "description");
    const task = stringField(input, "prompt") ?? stringField(input, "task");
    const argPreset = stringField(input, "agent_preset");
    const argModel = formatSubagentModel(input.provider, input.model);

    // A failed delegation call never spawned a child: never attach another
    // child's catalog id, report, or metrics to it (e.g. duplicate-name errors).
    if (tracked.failed) {
      return {
        kind: tracked.kind,
        status: "failed",
        ...(argRole === undefined ? {} : { role: argRole }),
        ...(argTitle === undefined ? {} : { title: argTitle }),
        ...(task === undefined ? {} : { task }),
        ...(argPreset === undefined ? {} : { preset: argPreset }),
        ...(argModel === undefined ? {} : { model: argModel }),
      };
    }

    const childId = this.#bindSubagentChild(tracked);
    const catalog = childId === undefined ? undefined : this.#subagentCatalogByChildId.get(childId);
    const telemetry = childId === undefined ? undefined : this.#subagentTelemetry.get(childId);
    const settlement = childId === undefined ? undefined : this.#subagentSettlements.get(childId);
    const isActivation = tracked.activationName !== undefined;

    const status: SubagentStatus = tracked.canceled
      ? "canceled"
      : !tracked.completed
        ? "running"
        : isActivation
          ? (settlement?.status ?? telemetry?.status ?? "running")
          : (settlement?.status ?? telemetry?.status ?? "completed");

    const role = argRole ?? telemetry?.preset ?? tracked.activationName ?? catalog?.name;
    const title = argTitle ?? catalog?.label ?? telemetry?.label;
    const report = isActivation
      ? (settlement?.report ?? telemetry?.report)
      : ((tracked.output !== undefined && tracked.output.trim() !== "" ? tracked.output : undefined) ??
        settlement?.report ??
        telemetry?.report);
    const mode = catalog?.mode ?? telemetry?.mode;
    const preset = argPreset ?? telemetry?.preset;
    const model = argModel ?? telemetry?.model;
    const steps = telemetry?.steps ?? metaNonNegativeInt(tracked.resultMeta, "steps");
    const outputTokens = telemetry?.outputTokens ?? metaNonNegativeInt(tracked.resultMeta, "outputTokens");
    const metaDuration = metaNonNegativeNumber(tracked.resultMeta, "durationMs");
    const syncDuration =
      !isActivation &&
      tracked.completed &&
      tracked.callTime !== undefined &&
      tracked.resultTime !== undefined &&
      tracked.resultTime >= tracked.callTime
        ? Math.round(tracked.resultTime - tracked.callTime)
        : undefined;
    const durationMs =
      telemetry?.durationMs ??
      (metaDuration === undefined ? undefined : Math.round(metaDuration)) ??
      syncDuration;

    return {
      kind: tracked.kind,
      status,
      ...(role === undefined ? {} : { role }),
      ...(title === undefined ? {} : { title }),
      ...(task === undefined ? {} : { task }),
      ...(report === undefined ? {} : { report }),
      ...(childId === undefined ? {} : { childSessionId: childId }),
      ...(mode === undefined ? {} : { mode }),
      ...(preset === undefined ? {} : { preset }),
      ...(model === undefined ? {} : { model }),
      ...(steps === undefined ? {} : { steps }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    };
  }

  #refreshSubagentItem(
    childId: string,
  ): { callId: string; metadata: DshSubagentMetadata; item?: ProviderTimelineItem } | undefined {
    let callId = this.#subagentCallByChildId.get(childId);
    if (callId === undefined) {
      const catalog = this.#subagentCatalogByChildId.get(childId);
      if (catalog?.name !== undefined) {
        const candidate = this.#subagentCallByName.get(catalog.name);
        if (candidate !== undefined) {
          const tracked = this.#subagentCalls.get(candidate);
          if (tracked !== undefined && tracked.completed && !tracked.failed && tracked.childId === undefined) {
            tracked.childId = childId;
            this.#subagentCallByChildId.set(childId, candidate);
            callId = candidate;
          }
        }
      }
    }
    if (callId === undefined) return undefined;
    const tracked = this.#subagentCalls.get(callId);
    if (tracked === undefined) return undefined;

    const nextMeta = this.#buildSubagentMetadata(tracked);
    const nextSignature = JSON.stringify(nextMeta);
    const existing = this.#subagentItems.get(callId);
    if (existing !== undefined) {
      const existingMeta = isRecord(existing.metadata) ? existing.metadata : {};
      const prevSubagent = existingMeta[DSH_SUBAGENT_METADATA_KEY];
      if (JSON.stringify(prevSubagent) === nextSignature) {
        this.#lastSubagentMetaSignature.set(callId, nextSignature);
        return undefined;
      }
      const updated: ProviderTimelineItem = {
        ...existing,
        metadata: {
          ...existingMeta,
          [DSH_SUBAGENT_METADATA_KEY]: nextMeta as unknown as JsonValue,
        },
      };
      this.#subagentItems.set(callId, updated);
      if (updated.status === "running") this.#runningTools.set(callId, updated);
      this.#lastSubagentMetaSignature.set(callId, nextSignature);
      return { callId, metadata: nextMeta, item: updated };
    }

    if (this.#lastSubagentMetaSignature.get(callId) === nextSignature) return undefined;
    this.#lastSubagentMetaSignature.set(callId, nextSignature);
    return { callId, metadata: nextMeta };
  }

  /**
   * `list_agents` is DSH's roster dump, and `spawn_teammate`'s result carries
   * the member DSH actually created. Both merge into the same per-session map,
   * so a team created during a live session gets its descriptions on the rows
   * that follow.
   *
   * Kept for older DSH builds (and `dsh-experimental-agent-team`), which are the
   * only ones that still answer in JSON here; rc.3 answers `list_agents` in plain
   * text, and that path is {@link #absorbCatalogRoster}'s job now.
   */
  #absorbToolResultRoster(name: string, output: string, failed: boolean): void {
    if (failed) return;
    if (name !== "list_agents" && name !== "spawn_teammate") return;
    let value: unknown;
    try {
      value = JSON.parse(output);
    } catch {
      return;
    }
    if (name === "list_agents") {
      if (!Array.isArray(value)) return;
      for (const member of value) {
        if (!isRecord(member)) continue;
        this.#absorbRosterEntry(member.target, member.description);
      }
      return;
    }
    if (isRecord(value) && isRecord(value.member)) {
      this.#absorbRosterEntry(value.member.target, value.member.description);
    }
  }

  /**
   * Fold one DSH session event into zero or more complete Paseo item snapshots.
   *
   * The wire envelope is `{ type, seq, time, data }`, so every handler reads the
   * `data` payload rather than the envelope itself.
   */
  consume(event: DshEvent): ProviderTimelineItem[] {
    const rows = this.#consumeOne(event);
    if (this.#heldGoalRows.length === 0) return this.#stampTeamRoster(rows);
    // Still inside the bracket and nothing else drawn: keep holding.
    if (this.#commands.size > 0 && rows.length === 0) return this.#stampTeamRoster(rows);
    // The bracket closed (its command row, if any, is in `rows`), or some other
    // row is going out while the bracket is still open — then the held state row
    // goes first, because that is where it was written.
    const held = this.#heldGoalRows.splice(0).flatMap((row) => this.#put(row));
    return this.#stampTeamRoster(this.#commands.size > 0 ? [...held, ...rows] : [...rows, ...held]);
  }

  /**
   * Put the current roster on every `tool_call` row that reached this boundary.
   *
   * The builder's own tool rows already carry it (see {@link toolMetadata}), but
   * `ActivityTimeline` also produces `tool_call` rows (workflow and goal-state
   * rows) and knows nothing about teams. Stamping them here, not at creation,
   * keeps the two sources from drifting and keeps the "every tool-call item has
   * a roster snapshot" rule true even for a row produced by that second path.
   */
  #stampTeamRoster(rows: ProviderTimelineItem[], replaceEmpty = false): ProviderTimelineItem[] {
    return rows.map((row) => {
      if (row.type !== "tool_call") return row;
      if (!carriesTeamRoster(row.name)) return row;
      const metadata = isRecord(row.metadata) ? row.metadata : {};
      const existing = metadata[TEAM_ROSTER_METADATA_KEY];
      const existingHasEntries = isRecord(existing) && Object.keys(existing).length > 0;
      // A row already labelled by a non-empty snapshot keeps it. An empty
      // snapshot (`{}`) is only replaced when the caller is settling a row that
      // was created before any roster was known (see `settleRunningTools`).
      if (existingHasEntries) return row;
      if (existing !== undefined && !replaceEmpty) return row;
      if (this.#teamRoster.size === 0) return row;
      return { ...row, metadata: { ...metadata, [TEAM_ROSTER_METADATA_KEY]: rosterRecord(this.#teamRoster) } };
    });
  }

  #consumeOne(event: DshEvent): ProviderTimelineItem[] {
    const data = isRecord(event.data) ? event.data : {};
    // The bridge's own transient frame, not a DSH durable event: a growing
    // snapshot of the step in flight, carrying the same turn/step the durable
    // `assistant/message` will, so both fold into the same item id.
    if (event.type === ASSISTANT_DELTA_EVENT) return this.#assistantDelta(data);
    try {
      const activity = this.#activity.consume(event.type, data);
      if (activity && event.type === "goal/change" && this.#commands.size > 0) {
        this.#heldGoalRows.push(activity);
        return [];
      }
      if (activity) return this.#put(activity);
    } catch (error) {
      const message = `${event.type}: ${error instanceof Error ? error.message : String(error)}`;
      this.#warn(message);
      return this.#put({ type: "error", id: `activity-error:${event.type}:${event.seq ?? `local-${++this.#activityErrorId}`}`, message });
    }
    const eventTime = finiteTime(event.time);
    switch (event.type) {
      case "assistant/message":
        return this.#assistantMessage(data, eventTime);
      case "tool/call":
        return this.#toolCall(data, eventTime);
      case "tool/result":
        return this.#toolResult(data, eventTime);
      // DSH 0.2.2-rc.3's member directory, written to the parent's own log. It
      // draws no row; it only teaches the roster the rows after it read, live
      // and on replay (see `#absorbCatalogRoster`), and links `subagent` /
      // `subagent_fork` calls to their durable child session id.
      case "subagent/catalog":
        this.#absorbCatalogRoster(data);
        this.#absorbSubagentCatalog(data);
        return [];
      case "command/run":
        return this.#commandRun(data);
      case "command/done":
        return this.#commandDone(data);
      // DSH's open bracket. Paseo's marker has a real `loading` state, and the
      // host merges the completed copy into it in place — see `#compaction`.
      case "compaction/start":
        return this.#compaction(data, "start");
      // Both close the compaction: `compaction/summary` once the summary is
      // durable (the replacement `user/message` follows it), `compaction/end` as
      // the closing marker. Whichever arrives is enough, so a log that stops
      // between the two still gets its completed row.
      case "compaction/summary":
        return this.#compaction(data, "summary");
      case "compaction/end":
        return this.#compaction(data, "end");
      case "turn/end":
        return this.#turnEnd(data);
      default:
        return [];
    }
  }

  /** Read the parsed arguments remembered for `callId`, if any. */
  toolInputFor(callId: string): Record<string, unknown> | undefined {
    return this.#toolCalls.get(callId)?.input;
  }

  /**
   * Close every tool call still running because no `turn/end` will ever arrive.
   *
   * The same closure {@link #turnEnd} performs, exposed for a replay whose
   * stored log simply stops: a killed process leaves a running tool row behind,
   * and Paseo's client pulses a running row with no time window, so without this
   * it blinks for the rest of the session and on every reopen. Idempotent — a
   * closed row leaves the running set.
   */
  settleRunningTools(): ProviderTimelineItem[] {
    this.#toolNames.clear();
    this.#attempts.clear();
    this.#commands.clear();
    this.#compactionCommands.clear();
    // A log that stops inside a `/command` bracket never reaches its
    // `command/done`; the goal state row it held is still the goal's state.
    const held = this.#heldGoalRows.splice(0).flatMap((row) => this.#put(row));
    return this.#stampTeamRoster([
      ...held,
      ...this.#cancelRunningTools(),
      ...this.#activity.settle().flatMap((item) => this.#put(item)),
    ], true);
  }

  /**
   * Close compaction markers a replay left in Paseo's `loading` state.
   *
   * The same replay problem {@link settleRunningTools} solves: a process killed
   * between `compaction/start` and its close leaves a marker that never flips,
   * and Paseo's client pulses a loading marker with no time window. The protocol
   * has no "canceled" compaction, so the honest-looking single row is the
   * completed one — and this is reported, because the compaction really did not
   * finish. Idempotent: a settled id leaves the set.
   *
   * Only ever called for a replayed log whose owner is gone; a compaction still
   * in flight in this process has not emitted its start yet at replay time.
   */
  settleLoadingCompactions(): ProviderTimelineItem[] {
    this.#summarizedCompactions.clear();
    const out: ProviderTimelineItem[] = [];
    for (const [compactionId, trigger] of [...this.#loadingCompactions]) {
      this.#loadingCompactions.delete(compactionId);
      this.#warn(
        `compaction: the replayed log ends with ${compactionId} still loading ` +
          `(the process was killed mid-compaction?); closing the marker as completed ` +
          `so the row does not pulse forever`,
      );
      out.push(...this.#put(this.#compactionItem(compactionId, "completed", trigger)));
    }
    return out;
  }

  #put(item: ProviderTimelineItem): ProviderTimelineItem[] {
    // Workflow activity rows are owned by workflow/run-end, not by the tool
    // invocation's turn: a background workflow can outlive that turn. The
    // reserved callId prefix belongs only to ActivityTimeline's synthetic rows.
    if (item.type === "tool_call" && item.id === `tool:${item.callId}` && !item.callId.startsWith("workflow:")) {
      if (item.status === "running") this.#runningTools.set(item.callId, item);
      else this.#runningTools.delete(item.callId);
      if (isSubagentToolName(item.name)) this.#subagentItems.set(item.callId, item);
    }
    return [item];
  }

  #assistantMessage(data: Record<string, unknown>, eventTime?: number): ProviderTimelineItem[] {
    const message = isRecord(data.message) ? data.message : undefined;
    const content = message?.content;
    if (!Array.isArray(content)) return [];
    const turn = typeof data.turn === "number" ? data.turn : 0;
    const step = typeof data.step === "number" ? data.step : 0;
    // The durable copy belongs to the attempt that settled, which is the newest
    // one this step has streamed (a settled attempt ends its frame series, so
    // nothing later can arrive for the same step). It therefore reuses that
    // attempt's id and extends the row the live snapshots already grew instead
    // of starting a second copy of the answer.
    const suffix = this.#settledAttemptSuffix(turn, step);
    const out: ProviderTimelineItem[] = [];

    const reasoning = content
      .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "reasoning")
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .filter((text) => text !== "")
      .join("\n");
    if (reasoning !== "") {
      out.push(
        ...this.#put({
          type: "reasoning",
          id: `reasoning:${turn}:${step}${suffix}`,
          text: reasoning,
        }),
      );
    }

    const text = textOf(content);
    if (text !== "") {
      // `messageId` is the item id, never DSH's per-message uuid: Paseo folds
      // the live snapshots and this durable copy into one growing row only
      // while `messageId` is identical across them.
      const id = `assistant:${turn}:${step}${suffix}`;
      out.push(...this.#put({ type: "assistant_message", id, messageId: id, text }));
    }

    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool-call") continue;
      const callId = stringField(block, "id") ?? `tool:${turn}:${step}`;
      const name = stringField(block, "name") ?? this.#toolNames.get(callId);
      if (name === undefined) {
        // A durable content block that names no tool cannot be drawn: the row
        // would print the literal wire placeholder `tool` next to a wrench,
        // which looks like a working row and is worse than no row at all. It is
        // also the path that used to *overwrite* a real name with that
        // placeholder, so nothing is written here; a later `tool/call` with the
        // name draws the row. Reported because this should not happen at all.
        this.#warn(
          `assistant/message tool-call block ${callId} carries no name (${positionOf(data)}); ` +
            `skipping the row rather than inventing one`,
        );
        continue;
      }
      const input = parseArguments(block.arguments);
      out.push(...this.#emitToolCall(callId, name, input, undefined, eventTime));
    }
    return out;
  }

  /**
   * Fold one live snapshot from the bridge's transient assistant stream.
   *
   * The bridge assembles DSH's per-chunk frames into a growing step snapshot
   * and sends it before the durable `assistant/message` exists. The ids match
   * the durable items exactly and `messageId` equals the assistant id, because
   * Paseo turns a same-id snapshot into the prefix delta of one growing row
   * only while those agree — a differing `messageId` would start a second row
   * and duplicate the text once the durable copy arrives.
   *
   * ### Retries inside one step
   *
   * DSH retries a failed request inside the same turn/step, and each attempt
   * restarts the snapshot from an empty string (the bridge resets its
   * assembler, so attempt 2's first snapshot is `"The repo"` while attempt 1's
   * last was `"我先看一下仓库结构"`). Paseo's rule for a snapshot that is *not* a
   * prefix of the previous one is to append the whole thing, so keeping one id
   * per turn/step would glue attempt 1's text in front of attempt 2's and the
   * final answer would read as two answers spliced together.
   *
   * So the id carries the attempt: the first attempt keeps the historical id
   * (`assistant:${turn}:${step}`), and later ones get `:2`, `:3`, … from the
   * order in which this builder first saw them. Order rather than the wire
   * attempt id, because that id is opaque (DSH's is `sessionId:counter`) and an
   * item id is user-visible in logs and dedup keys. A payload with no `attempt`
   * — an older bridge, or a frame that never carried one — is the first
   * attempt, so its behaviour is exactly what it was before.
   */
  #assistantDelta(data: Record<string, unknown>): ProviderTimelineItem[] {
    const turn = typeof data.turn === "number" ? data.turn : undefined;
    const step = typeof data.step === "number" ? data.step : undefined;
    if (turn === undefined || step === undefined) return [];

    const suffix = this.#attemptSuffix(turn, step, typeof data.attempt === "string" ? data.attempt : undefined);
    const out: ProviderTimelineItem[] = [];
    const reasoning = typeof data.reasoning === "string" ? data.reasoning : "";
    if (reasoning !== "") {
      out.push(...this.#put({ type: "reasoning", id: `reasoning:${turn}:${step}${suffix}`, text: reasoning }));
    }
    const text = typeof data.text === "string" ? data.text : "";
    if (text !== "") {
      const id = `assistant:${turn}:${step}${suffix}`;
      out.push(...this.#put({ type: "assistant_message", id, messageId: id, text }));
    }
    return out;
  }

  /**
   * The id suffix for the attempt behind one live snapshot.
   *
   * Records the attempt the first time this turn/step streams it and returns
   * `""` for the first, `:2`, `:3`, … for the rest. An absent attempt id is the
   * first attempt: that is what a bridge which never sends the field means, and
   * it keeps the ids of every existing session byte-identical.
   */
  #attemptSuffix(turn: number, step: number, attempt: string | undefined): string {
    const key = `${turn}:${step}`;
    const seen = this.#attempts.get(key) ?? [];
    const identity = attempt ?? "";
    let index = seen.indexOf(identity);
    if (index === -1) {
      seen.push(identity);
      this.#attempts.set(key, seen);
      index = seen.length - 1;
    }
    return index === 0 ? "" : `:${index + 1}`;
  }

  /**
   * The suffix of the attempt a durable `assistant/message` settles.
   *
   * That is the newest attempt seen for this turn/step: a settled attempt ends
   * its frame series, so nothing later can arrive for the same step, and using
   * its id is what makes the durable copy extend the row the live snapshots
   * already grew instead of printing the answer a second time.
   */
  #settledAttemptSuffix(turn: number, step: number): string {
    const seen = this.#attempts.get(`${turn}:${step}`);
    if (seen === undefined || seen.length <= 1) return "";
    return `:${seen.length}`;
  }

  #toolCall(data: Record<string, unknown>, eventTime?: number): ProviderTimelineItem[] {
    const callId = stringField(data, "callId");
    if (callId === undefined) return [];
    // Only a real name is remembered. Falling back to `#toolNames` first keeps a
    // repeated event from erasing a name an earlier event (or the durable
    // assistant message) already taught us; a placeholder is never written, so a
    // name-less event cannot clobber a known one either.
    const name = stringField(data, "name") ?? this.#toolNames.get(callId);
    if (name === undefined) {
      this.#warn(
        `tool/call ${callId} carries no name (${positionOf(data)}); skipping the row ` +
          `until an event that names the tool arrives`,
      );
      return [];
    }
    const input = parseArguments(data.arguments);
    // The bridge resolved this from DSH's job registry (see
    // {@link JOB_TITLE_METADATA_KEY}); it only ever exists on `tool/call`.
    const jobTitle = stringField(data, "jobTitle");
    // The row only ever opens as running: `#emitToolCall` ignores a repeat for a
    // row that already reached a terminal state, so this cannot undo a finished
    // tool.
    return this.#emitToolCall(callId, name, input, jobTitle, eventTime);
  }

  #toolResult(data: Record<string, unknown>, eventTime?: number): ProviderTimelineItem[] {
    const message = isRecord(data.message) ? data.message : undefined;
    const callId = stringField(data, "toolCallId") ?? (message === undefined ? undefined : stringField(message, "toolCallId"));
    if (callId === undefined) return [];
    const out: ProviderTimelineItem[] = [];
    // A picture is not a tool row: Paseo's detail union has no image field, and
    // its markdown renderer is the one surface that can draw bytes fetched over
    // file RPC. So each stamped image block becomes its own assistant message.
    // It is emitted *before* the tool row and independently of it: a result whose
    // tool row cannot be drawn still carries an image the model was given, and
    // dropping that would lose evidence for no reason.
    for (const row of imageRows(callId, message?.content)) {
      out.push(...this.#put({ type: "assistant_message", id: row.id, messageId: row.id, text: row.text }));
    }
    const call = this.#toolCalls.get(callId);
    if (call === undefined) {
      // Truly orphan: no call this turn *and* no row to complete — a replay
      // window that starts after the call, a compaction/prune replacement whose
      // row is gone, or a producer that never announced one. Creating a row here
      // is what printed the literal `tool` next to a wrench, so the tool row is
      // dropped. The warning is the only way to see it (`paseo plugin logs`);
      // the image rows emitted above still go out.
      this.#warn(
        `tool/result for ${callId} has no matching tool/call and no existing row (${positionOf(data)}); ` +
          `dropping the tool row (replay window, compaction/prune replacement, or no call at all)`,
      );
      return out;
    }
    const { name, input, jobTitle } = call;
    const output = message === undefined ? "" : textOf(message.content);
    const failed = message?.isError === true;
    // A completed team roster dump (or the member a spawn created) refines the
    // roster before this row's metadata is built. Synchronous and per-builder:
    // no process state crosses sessions, and rows after the team tool already
    // carry the description.
    this.#absorbToolResultRoster(name, output, failed);
    // DSH attaches the tool's `presentationMeta` to the result event itself
    // (`data.meta`), next to the message. It is the only copy of the structured
    // result there is: `message.content` is already the rendered text. It ends up
    // on the item's `metadata`, not on the detail — the detail schema strips
    // unknown fields at this process's boundary (see {@link ToolDetail}).
    let { detail, presentationMeta } = withPresentationMeta(
      toolDetail(name, input, output === "" ? undefined : output),
      name,
      data.meta,
      this.#warn,
    );
    const mcp = mcpIdentityForTool(name, input);
    if (!failed && presentationMeta === undefined && output !== "") {
      const magpieWeb = magpieWebToolKind(name, mcp, input);
      if (magpieWeb === "web_search" && detail.type === "search") {
        const parsed = parseMagpieWebSearchOutput(output);
        if (parsed !== null) {
          detail = {
            ...detail,
            webResults: parsed.sources.map((source) => ({
              title: source.title !== "" ? source.title : source.url,
              url: source.url,
            })),
            truncated: parsed.truncated,
          };
          presentationMeta = {
            sources: parsed.sources.map((source) => ({
              url: source.url,
              ...(source.title !== "" ? { title: source.title } : {}),
              ...(source.snippet !== "" ? { snippet: source.snippet } : {}),
            })),
            truncated: parsed.truncated,
            ...(parsed.answer !== "" ? { answer: parsed.answer } : {}),
          };
        }
      } else if (magpieWeb === "web_fetch" && detail.type === "fetch") {
        const parsed = parseMagpieWebFetchOutput(output, detail.url);
        if (parsed !== null) {
          detail = {
            ...detail,
            url: detail.url !== "" ? detail.url : parsed.url,
            ...(parsed.truncated ? { truncated: true } : {}),
          };
        }
      }
    }

    let dshSubagent: DshSubagentMetadata | undefined;
    if (isSubagentToolName(name)) {
      const prev = this.#subagentCalls.get(callId);
      const activation = failed ? null : parseSubagentActivation(data.meta, output);
      const tracked: TrackedSubagentCall = {
        callId,
        kind: name,
        input,
        callTime: prev?.callTime,
        resultTime: eventTime,
        output,
        resultMeta: isRecord(data.meta) ? data.meta : undefined,
        failed,
        canceled: false,
        completed: true,
        activationName: activation?.name,
        childId: failed ? undefined : prev?.childId,
      };
      this.#subagentCalls.set(callId, tracked);
      dshSubagent = this.#buildSubagentMetadata(tracked);
    }

    if (name === "todo_write" && !failed) {
      const items = todoItems(input);
      if (items !== null) {
        out.push(...this.#put({ type: "todo", id: `todo:${callId}`, items }));
      }
    }
    out.push(
      ...this.#put({
        type: "tool_call",
        id: `tool:${callId}`,
        callId,
        name,
        ...(mcp === undefined ? {} : { mcp }),
        detail,
        metadata: {
          ...toolMetadata(
            input,
            presentationMeta,
            carriesTeamRoster(name) ? this.#teamRoster : undefined,
            // The title arrived on the `tool/call`; this snapshot is the one the
            // user reads after the tool finishes, so it must carry it too.
            jobTitle,
            dshSubagent,
          ),
          // DSH's structured failure identity (`HarnessError.code` /
          // `.name` / `.reason`), carried beside the verbatim text so the client
          // can say in words why a call failed without parsing English. Only a
          // failed row has one, and the text stays the error.
          ...(failed && isRecord(data.error) ? toolFailureMetadata(data.error) : {}),
        },
        ...(failed
          ? { status: "failed" as const, error: { message: output || "tool failed" } }
          : { status: "completed" as const, error: null }),
      }),
    );
    return out;
  }

  /**
   * A slash command the human ran in the composer.
   *
   * DSH records the command in the session log, so the row is durable and
   * replays on reopen like every other item. The command's own output only
   * exists on `command/done`, so the row is written once there and `command/run`
   * only remembers the name and arguments that shape it. Without this the
   * composer runs the command, DSH answers, and the answer is thrown away — a
   * command that looks like it did nothing.
   *
   * A command a compaction took over (`/compact`) is the exception: the
   * compaction marker is that command's row, so {@link #commandDone} drops it.
   */
  #commandRun(data: Record<string, unknown>): ProviderTimelineItem[] {
    const commandId = stringField(data, "commandId");
    const name = stringField(data, "name");
    if (commandId === undefined || name === undefined) return [];
    // The arguments typed after the command name (`/goal ship it`). DSH records
    // them beside the name, and they are the one part of the line the row's head
    // does not already show: the head reads `label · summary` with the command
    // itself as the label.
    const args = typeof data.args === "string" ? data.args.trim() : "";
    this.#commands.set(commandId, { name, args });
    return [];
  }

  #commandDone(data: Record<string, unknown>): ProviderTimelineItem[] {
    const commandId = stringField(data, "commandId");
    if (commandId === undefined) return [];
    const command = this.#commands.get(commandId);
    const name = command?.name ?? "command";
    this.#commands.delete(commandId);
    const text = typeof data.text === "string" ? data.text : "";
    const failed = data.kind === "error";
    // A `/compact` writes two brackets for one action: this `command/*` one and
    // the `compaction/*` one. The compaction marker *is* the row — showing both
    // printed the command and the marker for the same keystroke — so a successful
    // command a compaction claimed is dropped. The link is DSH's own ids
    // (`compaction.sourceCommandId === command.commandId`), not the command name:
    // a renamed or aliased compact command still maps.
    //
    // A failed one is *not* dropped: Paseo's marker has no failure state, so the
    // failed row is the only place the error can be read. Fail loud.
    const compacted = this.#compactionCommands.delete(commandId);
    if (!failed && compacted) return [];
    const line = `/${name}`;
    return this.#put({
      type: "tool_call",
      id: `command:${commandId}`,
      callId: commandId,
      name: line,
      // `label` is the **second half** of the row's head, not the row's title:
      // the head already reads `label · summary` with the command itself as the
      // first half. Putting `/${name}` here printed the command twice
      // (`/compact · /compact`). The arguments are the only part of the line the
      // head does not already show, so `/compact` (no arguments) leaves the
      // second half empty and `/goal <target>` shows the target.
      detail: { type: "plain_text", label: command?.args ?? "", text, icon: "square_terminal" },
      // A `/command` row goes through the client's tool-call transformer like any
      // other, so it carries the locale hint too: a session whose first row is
      // `/compact` must not be the one that misses it.
      metadata: localeMetadata(),
      ...(failed
        ? { status: "failed" as const, error: { message: text === "" ? "command failed" : text } }
        : { status: "completed" as const, error: null }),
    });
  }

  /**
   * DSH's compaction lifecycle -> Paseo's own `compaction` marker.
   *
   * DSH compacts the model-visible history under a durable open/close bracket
   * (`compaction/start` … `compaction/summary` + `compaction/end`), and none of
   * those events reaches the surface: DSH's web UI draws its marker from the
   * replacement `user/message` checkpoint the summary is paired with. Paseo has
   * the marker as a first-class item (`{type:"compaction", status, trigger}`,
   * which its own omp/pi adapters emit), so the bracket maps onto it.
   *
   * **Two items per `compactionId`: `loading` at the start, then exactly one
   * `completed`.** The host merges them itself. Its web bundle's compaction
   * reducer (decompiled from
   * `@getpaseo/server/dist/server/web-ui/.../index-*.js`) does, on a `completed`
   * payload:
   *
   * ```js
   * const at = rows.findIndex((row) => row.kind === "compaction" && row.status === "loading");
   * if (at >= 0) {
   *   const merged = { ...rows[at], status: "completed", trigger, preTokens };
   *   return [...rows.slice(0, at), merged, ...rows.slice(at + 1)]; // in place
   * }
   * // no loading row anywhere -> append a new one
   * return [...rows, { kind: "compaction", …, status, trigger, preTokens }];
   * ```
   *
   * So the search is over the whole table, by `kind` + `status` — never by id,
   * and never by adjacency — and a `completed` with no loading row left is
   * **appended**. That last line is what printed a compaction twice: emitting
   * both the summary and the closing `end` as `completed` merged the first one
   * into the loading row and appended the second. Hence the invariant this
   * method exists to keep: **never two `completed` items for one bracket**. The
   * summary draws it and the `end` is dropped; an `end` that arrives with no
   * summary (DSH failed it, or the log is missing the summary) draws it instead.
   *
   * A provider item cannot be updated by a later item of its own — the daemon's
   * `mapTimelineItem` hands every non-message item on as `withoutIdentity` — but
   * that is beside the point here: the merge happens on the host's own reducer,
   * keyed by `kind`/`status`, so a stable id is not what makes this work.
   *
   * `trigger` is DSH's own distinction and is exact, not inferred from timing.
   * Two signals agree on it and either is enough: `compactNow` (the `/compact`
   * command) stamps `sourceCommandId`, and it is the only path that runs with
   * `owner: null` — a standalone transaction between turns — while the
   * token-meter-driven path calls `compactSurfaceRegion` with
   * `owner: "current-turn"` and no command id.
   *
   * `preTokens` is deliberately left unset. Paseo fills it from the provider's
   * *tokens before compaction* (`omp`'s mapper reads `tokensBefore`); DSH's
   * `compaction/summary` reports `shadowedTokenCount`, the estimated size of the
   * range that was replaced. Similar numbers, different quantity — a label
   * reading "~Nk tokens" off it would be a quiet lie, and DSH has nothing that
   * answers the question Paseo is asking.
   *
   * `compaction/prune` is not mapped either: it is the shadow price of a
   * model-free tool-result prune, it carries no `compactionId`, and the event it
   * precedes is a `tool/result` replacement rather than a compaction checkpoint —
   * DSH's own UI shows no marker for it.
   */
  #compaction(
    data: Record<string, unknown>,
    phase: "start" | "summary" | "end",
  ): ProviderTimelineItem[] {
    const compactionId = stringField(data, "compactionId");
    if (compactionId === undefined) return [];
    // A failed compaction is closed with `error` on its `compaction/end` (the
    // summary event never lands). Paseo's marker has only `loading`/`completed`,
    // exactly as its own omp mapper notes ("every end event clears loading"), so
    // the marker cannot carry the failure. It does not have to: DSH's error
    // travels to the turn or the command that owned the compaction, and this
    // builder already renders both (`turn/end` -> an `error` item,
    // `command/done` kind "error" -> a failed `/compact` row). What would be
    // silent is losing it entirely, so it is also reported here.
    const error = stringField(data, "error");
    if (error !== undefined) {
      this.#warn(
        `compaction: DSH ended ${compactionId} with an error (${error}); the marker is cleared, ` +
          `and the failure itself is on the turn or command that owned the compaction`,
      );
    }
    const sourceCommandId = stringField(data, "sourceCommandId");
    if (sourceCommandId !== undefined && (phase !== "end" || this.#commands.has(sourceCommandId))) {
      this.#compactionCommands.add(sourceCommandId);
    }
    const rememberedTrigger = this.#loadingCompactions.get(compactionId);
    // `turn === null` is DSH's structural marker for a manual transaction; a
    // missing `turn` inherits the trigger recorded on `compaction/start` so
    // manual compactions whose `summary`/`end` omit `turn` stay manual.
    const trigger =
      sourceCommandId !== undefined || data.turn === null
        ? "manual"
        : (rememberedTrigger ?? "auto");

    if (phase === "start") {
      this.#loadingCompactions.set(compactionId, trigger);
      return this.#put(this.#compactionItem(compactionId, "loading", trigger));
    }
    if (phase === "summary") {
      // The summary is the completed state; its `end` must not draw a second.
      this.#summarizedCompactions.add(compactionId);
      this.#loadingCompactions.delete(compactionId);
      return this.#put(this.#compactionItem(compactionId, "completed", trigger));
    }
    // phase === "end": dropped when the summary already completed this bracket,
    // and forgotten at the same time so replaying the same log emits exactly the
    // same items again.
    if (this.#summarizedCompactions.delete(compactionId)) return [];
    this.#loadingCompactions.delete(compactionId);
    const items = this.#put(this.#compactionItem(compactionId, "completed", trigger));
    // Auto-compaction failures can allow the turn to continue and succeed; surface
    // a visible error row when no owning command carries the failure.
    if (error !== undefined && sourceCommandId === undefined) {
      items.push(
        ...this.#put({
          type: "error",
          id: `compaction-error:${compactionId}`,
          message: `Compaction failed: ${error}`,
        }),
      );
    }
    return items;
  }

  /** One compaction marker payload; `id` is shared by the two states on purpose. */
  #compactionItem(
    compactionId: string,
    status: "loading" | "completed",
    trigger: "manual" | "auto",
  ): ProviderTimelineItem {
    return { type: "compaction", id: `compaction:${compactionId}`, status, trigger };
  }

  #turnEnd(data: Record<string, unknown>): ProviderTimelineItem[] {
    // Any reason, not just failure: a turn that ends with a tool still running
    // will never see its `tool/result`. DSH cancels turns with
    // `reason.kind === "aborted"`, which used to fall through here and leave the
    // row `running` forever — the client pulses a running row unconditionally.
    const out = this.#cancelRunningTools();
    this.#toolNames.clear();
    this.#attempts.clear();
    const reason = isRecord(data.reason) ? data.reason : undefined;
    // `"error"` is the one failure reason that carries a message to show; the
    // other failure kinds (`max-tokens`, `blocked`, `interrupted`) have none and
    // are reported by the terminal turn instead. An earlier `"failed"` comparison
    // here was dead: DSH's TurnEndReason has no such kind.
    if (reason?.kind !== "error") return out;
    const error = isRecord(reason.error) ? reason.error : undefined;
    const message =
      (error === undefined ? undefined : stringField(error, "message")) ?? "The turn failed.";
    const turn = typeof data.turn === "number" ? data.turn : 0;
    out.push(...this.#put({ type: "error", id: `error:${turn}`, message }));
    return out;
  }

  /** Close out tool calls whose result never arrived. */
  #cancelRunningTools(): ProviderTimelineItem[] {
    const out: ProviderTimelineItem[] = [];
    for (const [callId, previous] of this.#runningTools) {
      const tracked = this.#subagentCalls.get(callId);
      if (tracked !== undefined) {
        tracked.canceled = true;
        const nextSubagent = this.#buildSubagentMetadata(tracked);
        const existingMeta = isRecord(previous.metadata) ? previous.metadata : {};
        out.push(
          ...this.#put({
            ...previous,
            metadata: {
              ...existingMeta,
              [DSH_SUBAGENT_METADATA_KEY]: nextSubagent as unknown as JsonValue,
            },
            status: "canceled" as const,
            error: null,
          }),
        );
        continue;
      }
      out.push(...this.#put({ ...previous, status: "canceled" as const, error: null }));
    }
    return out;
  }

  /**
   * Open (or re-open) one tool row, always as `running`.
   *
   * The terminal states are produced from `tool/result` and from the turn/replay
   * closures, which rebuild the same row id; every caller here means "the model
   * asked for this tool". Keeping a status parameter for those states made a
   * `failed` branch that no caller could reach.
   */
  #emitToolCall(
    callId: string,
    name: string,
    input: Record<string, unknown>,
    jobTitle?: string,
    eventTime?: number,
  ): ProviderTimelineItem[] {
    const previous = this.#toolCalls.get(callId);
    this.#toolNames.set(callId, name);
    this.#toolCalls.set(callId, { name, input, jobTitle: jobTitle || previous?.jobTitle });
    if (previous !== undefined && !this.#runningTools.has(callId)) {
      // A duplicate or replayed `tool/call` for a tool that already finished.
      // Rebuilding the row would reset it to running and, because the detail is
      // rebuilt from the input alone, drop the output it already carries.
      return [];
    }
    // A spawn names its member before any result arrives; remembering it here
    // is what makes the spawn row itself and the rows after it carry the label.
    this.#absorbToolCallRoster(name, input);
    let dshSubagent: DshSubagentMetadata | undefined;
    if (isSubagentToolName(name)) {
      const prev = this.#subagentCalls.get(callId);
      const tracked: TrackedSubagentCall = {
        callId,
        kind: name,
        input,
        callTime: prev?.callTime ?? eventTime,
        failed: false,
        canceled: false,
        completed: false,
      };
      this.#subagentCalls.set(callId, tracked);
      dshSubagent = this.#buildSubagentMetadata(tracked);
    }
    const mcp = mcpIdentityForTool(name, input);
    const item: ProviderTimelineItem = {
      type: "tool_call",
      id: `tool:${callId}`,
      callId,
      name,
      ...(mcp === undefined ? {} : { mcp }),
      detail: toolDetail(name, input),
      metadata: toolMetadata(
        input,
        undefined,
        carriesTeamRoster(name) ? this.#teamRoster : undefined,
        jobTitle,
        dshSubagent,
      ),
      status: "running",
      error: null,
    };
    return this.#put(item);
  }
}
