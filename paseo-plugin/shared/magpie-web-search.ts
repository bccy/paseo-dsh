/**
 * Shared recognition and output parsing for Magpie's `magpie-web-search` MCP
 * (`web_search` and `web_fetch`).
 *
 * Pure TypeScript with zero Node or React Native dependencies so both the DSH
 * server timeline projector (`server/timeline.ts`) and the cross-provider
 * client row normalizer (`client/tool-call-data.ts`) share one parser.
 *
 * @module dsh-paseo/shared/magpie-web-search
 */

export type MagpieWebTool = "web_search" | "web_fetch";

export interface MagpieWebSource {
  url: string;
  title: string;
  snippet: string;
}

export interface ParsedMagpieWebSearch {
  sources: MagpieWebSource[];
  answer: string;
  truncated: boolean;
}

export interface ParsedMagpieWebFetch {
  url: string;
  title: string;
  body: string;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeServerKey(server: string): string {
  return server.trim().toLowerCase().replace(/_/g, "-");
}

function normalizeWebTool(tool: string): MagpieWebTool | undefined {
  const normalized = tool.trim().toLowerCase();
  if (normalized === "web_search" || normalized === "web_fetch") {
    return normalized;
  }
  return undefined;
}

/** Whether an MCP server name refers to Magpie's built-in web search MCP. */
export function isMagpieWebSearchServer(server: string): boolean {
  return normalizeServerKey(server) === "magpie-web-search";
}

const WIRE_MAGPIE_WEB_RE =
  /^(?:mcp__magpie[-_]web[-_]search__|mcp_magpie[-_]web[-_]search_|magpie[-_]web[-_]search[.:/])(web_search|web_fetch)$/i;

/**
 * Identify whether a tool call targets `magpie-web-search`'s `web_search` or
 * `web_fetch` across all four providers:
 * - DSH / Claude / Codex direct MCP wire names (`mcp__magpie-web-search__web_search`,
 *   `mcp__magpie_web_search__web_search`, `magpie-web-search.web_search`)
 * - Structured `mcp: { server, tool }` identity
 * - DSH gateway meta-tool (`mcp_call_tool` with `{ server, tool }`)
 * - Antigravity eager (`mcp_magpie-web-search_web_search`) and lazy meta-tool
 *   (`call_mcp_tool` with `{ ServerName, ToolName }`)
 */
export function magpieWebToolKind(
  name: string,
  mcp?: { server: string; tool: string },
  input?: Record<string, unknown>,
): MagpieWebTool | undefined {
  if (mcp !== undefined && isMagpieWebSearchServer(mcp.server)) {
    const tool = normalizeWebTool(mcp.tool);
    if (tool !== undefined) return tool;
  }
  const trimmed = name.trim();
  const wireMatch = WIRE_MAGPIE_WEB_RE.exec(trimmed);
  if (wireMatch !== null) {
    return normalizeWebTool(wireMatch[1]!);
  }
  const lower = trimmed.toLowerCase();
  if (input !== undefined && (lower === "mcp_call_tool" || lower === "call_mcp_tool")) {
    const rawServer =
      typeof input.server === "string"
        ? input.server
        : typeof input.ServerName === "string"
          ? input.ServerName
          : "";
    const rawTool =
      typeof input.tool === "string"
        ? input.tool
        : typeof input.ToolName === "string"
          ? input.ToolName
          : "";
    if (rawServer !== "" && isMagpieWebSearchServer(rawServer)) {
      return normalizeWebTool(rawTool);
    }
  }
  return undefined;
}

/**
 * Unwrap the argument object passed to `magpie-web-search` across direct MCP
 * calls, `mcp_call_tool({ arguments })`, and Antigravity `call_mcp_tool({ Arguments })`.
 */
export function extractMagpieWebInput(
  name: string,
  rawInput: unknown,
): Record<string, unknown> {
  if (!isRecord(rawInput)) return {};
  const lower = name.trim().toLowerCase();
  if (lower === "mcp_call_tool" && isRecord(rawInput.arguments)) {
    return rawInput.arguments;
  }
  if (lower === "call_mcp_tool") {
    if (isRecord(rawInput.Arguments)) return rawInput.Arguments;
    if (isRecord(rawInput.arguments)) return rawInput.arguments;
  }
  return rawInput;
}

/**
 * Extract plain text from raw MCP tool outputs across providers:
 * - plain string (DSH, Antigravity)
 * - `{ content: [{ type: "text", text }] }` (MCP CallToolResult)
 * - `[{ type: "text", text }]` (Claude/Codex content block array)
 * - `{ text: "..." }`
 */
export function extractMcpTextOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const entry of output) {
      if (typeof entry === "string") {
        parts.push(entry);
      } else if (isRecord(entry) && typeof entry.text === "string") {
        parts.push(entry.text);
      }
    }
    return parts.join("\n");
  }
  if (isRecord(output)) {
    if (typeof output.text === "string") return output.text;
    if (Array.isArray(output.content)) return extractMcpTextOutput(output.content);
    if (typeof output.content === "string") return output.content;
  }
  return "";
}

const NUMBERED_TITLE_URL_RE = /^(\d+)\.\s+(.+?)\s+[—–-]\s+(https?:\/\/\S+)\s*$/u;
const NUMBERED_URL_ONLY_RE = /^(\d+)\.\s+(https?:\/\/\S+)\s*$/u;

function cleanTrailingPunctuation(url: string): string {
  let out = url.replace(/[,.;]+$/u, "");
  while (out.endsWith(")")) {
    const opens = (out.match(/\(/g) ?? []).length;
    const closes = (out.match(/\)/g) ?? []).length;
    if (closes > opens) {
      out = out.slice(0, -1).replace(/[,.;]+$/u, "");
    } else {
      break;
    }
  }
  return out;
}

/**
 * Parse Magpie `web_search` plain-text output:
 * ```
 * 1. Title — https://example.com/a
 * snippet line...
 *
 * 2. Title — https://example.com/b
 * snippet line...
 * ```
 *
 * Returns `null` when no numbered `http(s)` hit is recognized so non-standard
 * outputs or error text stay verbatim in the generic fallback surface.
 */
export function parseMagpieWebSearchOutput(rawOutput: unknown): ParsedMagpieWebSearch | null {
  const text = extractMcpTextOutput(rawOutput).replace(/\r\n/g, "\n").trim();
  if (text === "") return null;

  const lines = text.split("\n");
  const leadLines: string[] = [];
  const sources: MagpieWebSource[] = [];
  let current: { title: string; url: string; snippetLines: string[] } | null = null;

  const flushCurrent = (): void => {
    if (current === null) return;
    sources.push({
      url: current.url,
      title: current.title,
      snippet: current.snippetLines.join("\n").trim(),
    });
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const expectedNum = sources.length + (current !== null ? 1 : 0) + 1;
    const titleUrl = NUMBERED_TITLE_URL_RE.exec(trimmed);
    if (titleUrl !== null && Number.parseInt(titleUrl[1]!, 10) === expectedNum) {
      flushCurrent();
      current = {
        title: titleUrl[2]!.trim(),
        url: cleanTrailingPunctuation(titleUrl[3]!.trim()),
        snippetLines: [],
      };
      continue;
    }
    const urlOnly = NUMBERED_URL_ONLY_RE.exec(trimmed);
    if (urlOnly !== null && Number.parseInt(urlOnly[1]!, 10) === expectedNum) {
      flushCurrent();
      current = {
        title: "",
        url: cleanTrailingPunctuation(urlOnly[2]!.trim()),
        snippetLines: [],
      };
      continue;
    }
    if (current !== null) {
      if (trimmed !== "" || current.snippetLines.length > 0) {
        current.snippetLines.push(rawLine);
      }
    } else if (trimmed !== "") {
      leadLines.push(rawLine);
    }
  }
  flushCurrent();

  if (sources.length === 0) return null;
  return {
    sources,
    answer: leadLines.join("\n").trim(),
    truncated: false,
  };
}

const FETCH_URL_HEADER_RE = /^URL:\s*(https?:\/\/\S+)\s*$/iu;
const FETCH_TITLE_HEADER_RE = /^Title:\s*(.+?)\s*$/iu;
const FETCH_TRUNCATED_RE =
  /\[\d[\d,]*\s+more\s+characters?:[^\]]*offset\s*=\s*\d+[^\]]*\]|(?:pass|call\s+web_fetch\s+with|continue\s+reading\s+from|read\s+on\s+from)\s+offset\s*=?\s*\d+/iu;

/**
 * Parse Magpie `web_fetch` plain-text output:
 * ```
 * URL: https://example.com
 * Title: Example Domain
 *
 * Page body in Markdown...
 * ```
 *
 * Preserves the page title at the top of `body` (when not already repeated)
 * and never invents an HTTP status code. Returns `null` when neither a valid
 * URL nor body content can be established.
 */
export function parseMagpieWebFetchOutput(
  rawOutput: unknown,
  fallbackUrl?: string,
): ParsedMagpieWebFetch | null {
  const text = extractMcpTextOutput(rawOutput).replace(/\r\n/g, "\n").trim();
  if (text === "") return null;

  const lines = text.split("\n");
  let idx = 0;
  let url = "";
  let title = "";

  // Consume optional leading `URL:` / `Title:` header lines before the first blank line.
  while (idx < lines.length) {
    const line = lines[idx]!.trim();
    if (line === "") {
      idx += 1;
      break;
    }
    const urlMatch = FETCH_URL_HEADER_RE.exec(line);
    if (urlMatch !== null && url === "") {
      url = urlMatch[1]!.trim();
      idx += 1;
      continue;
    }
    const titleMatch = FETCH_TITLE_HEADER_RE.exec(line);
    if (titleMatch !== null && title === "") {
      title = titleMatch[1]!.trim();
      idx += 1;
      continue;
    }
    break;
  }

  const resolvedUrl = url || (typeof fallbackUrl === "string" ? fallbackUrl.trim() : "");
  if (resolvedUrl === "" || !/^https?:\/\//i.test(resolvedUrl)) return null;

  // Skip additional blank lines right after headers.
  while (idx < lines.length && lines[idx]!.trim() === "") idx += 1;
  const rawBody = lines.slice(idx).join("\n").trim();
  const body =
    title !== "" && rawBody !== "" && !rawBody.startsWith(title)
      ? `${title}\n\n${rawBody}`
      : rawBody || title;

  if (body === "") return null;
  const tail = body.slice(-400);
  return {
    url: resolvedUrl,
    title,
    body,
    truncated: FETCH_TRUNCATED_RE.test(tail),
  };
}
