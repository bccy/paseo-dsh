import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ClaudeToolSummaries } from "../shared/claude-tool-summaries";

type PaseoApi = PluginHandlerContext["paseo"];

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const AGENT_INFO_TTL_MS = 5_000;
const MAX_CACHED_SESSIONS = 40;
const MAX_ENTRIES_PER_SESSION = 500;
const MAX_CALL_ID_CHARS = 128;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_LINE_BYTES = 512_000;
const MAX_TOTAL_RESPONSE_BYTES = 64_000;
const JSON_WRAPPER_OVERHEAD_BYTES = 20; // `{"byCallId":{}}`
const READ_CHUNK_BYTES = 64 * 1024;
const PROJECT_DIR_LENGTH_CAP = 200;

interface CachedAgentInfo {
  provider: string;
  sessionId: string | null;
  cwd: string;
  fetchedAt: number;
}

interface SummaryState {
  byCallId: Record<string, string>;
  order: string[];
  totalBytes: number;
}

interface ParsedFileResult {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  byCallId: Record<string, string>;
}

const EMPTY_SUMMARIES: ClaudeToolSummaries = Object.freeze({ byCallId: {} });

function isClaudeProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const lower = provider.trim().toLowerCase();
  return lower === "claude" || lower.startsWith("claude-") || lower.startsWith("claude_");
}

function extractSessionId(persistence: unknown): string | null {
  if (!persistence || typeof persistence !== "object") return null;
  const rec = persistence as Record<string, unknown>;
  for (const candidate of [rec.sessionId, rec.nativeHandle]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (SAFE_SESSION_ID.test(trimmed)) return trimmed;
    }
  }
  return null;
}

function resolveClaudeConfigDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env["CLAUDE_CONFIG_DIR"]?.trim();
  return configured ? configured : join(homedir(), ".claude");
}

function resolveDefaultProjectsRoot(): string {
  return join(resolveClaudeConfigDir(), "projects");
}

function simpleHash36(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function encodeClaudeProjectPath(canonicalPath: string): string {
  const normalized = canonicalPath.replace(/\\/g, "/");
  const encoded = normalized.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= PROJECT_DIR_LENGTH_CAP) return encoded;
  return `${encoded.slice(0, PROJECT_DIR_LENGTH_CAP)}-${simpleHash36(normalized)}`;
}

function isWithinDir(target: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

/** Exact JSON-serialized UTF-8 byte cost of one `"callId":"desc",` property. */
function entryByteSize(callId: string, desc: string): number {
  return (
    Buffer.byteLength(JSON.stringify(callId), "utf8") +
    Buffer.byteLength(JSON.stringify(desc), "utf8") +
    2
  );
}

/**
 * Verify that `dirPath/fileName` is a regular, non-symlink file strictly inside
 * `realProjectsRoot` and that `dirPath` itself is a non-symlink directory.
 */
async function resolveSafeCandidate(
  realProjectsRoot: string,
  dirPath: string,
  fileName: string,
): Promise<string | null> {
  const dirStat = await lstat(dirPath).catch(() => null);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
  const realDir = await realpath(dirPath).catch(() => null);
  if (!realDir || !isWithinDir(realDir, realProjectsRoot)) return null;

  const filePath = join(realDir, fileName);
  const fileStat = await lstat(filePath).catch(() => null);
  if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink()) return null;
  const realFile = await realpath(filePath).catch(() => null);
  if (!realFile || realFile !== filePath || !isWithinDir(realFile, realDir)) return null;
  return realFile;
}

/**
 * Verify that every path segment below `realRoot` up to `targetPath` is free of
 * symlinks and resolves strictly inside `realRoot`.
 */
async function assertNoSymlinksUnderRoot(realRoot: string, targetPath: string): Promise<void> {
  const rel = relative(realRoot, targetPath);
  if (rel === "" || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new Error("Claude transcript escaped projects root");
  }
  const segments = rel.split(sep).filter(Boolean);
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    const st = await lstat(cursor);
    if (st.isSymbolicLink()) {
      throw new Error("Refused symlink along Claude transcript path");
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new Error("Non-directory segment along Claude transcript path");
    }
    if (i === segments.length - 1 && !st.isFile()) {
      throw new Error("Refused non-regular Claude transcript");
    }
  }
  const realTarget = await realpath(targetPath);
  if (!isWithinDir(realTarget, realRoot)) {
    throw new Error("Claude transcript escaped projects root");
  }
}

export async function findClaudeTranscriptPath(options: {
  sessionId: string;
  cwd?: string;
  configDir?: string;
}): Promise<string | null> {
  if (!SAFE_SESSION_ID.test(options.sessionId)) return null;
  const projectsRoot = join(options.configDir ?? resolveClaudeConfigDir(), "projects");
  const rootStat = await lstat(projectsRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  const realProjectsRoot = await realpath(projectsRoot).catch(() => null);
  if (!realProjectsRoot) return null;

  const fileName = `${options.sessionId}.jsonl`;

  if (options.cwd && options.cwd.trim() !== "") {
    const canonical = await realpath(options.cwd).catch(() => options.cwd!.trim());
    const directDir = join(realProjectsRoot, encodeClaudeProjectPath(canonical));
    const verified = await resolveSafeCandidate(realProjectsRoot, directDir, fileName);
    if (verified !== null) return verified;
  }

  let dirs: string[];
  try {
    dirs = await readdir(realProjectsRoot);
  } catch {
    return null;
  }
  const matches: string[] = [];
  for (const dir of dirs) {
    if (dir === "." || dir === ".." || dir.includes("/") || dir.includes("\\")) continue;
    const verified = await resolveSafeCandidate(realProjectsRoot, join(realProjectsRoot, dir), fileName);
    if (verified !== null) {
      matches.push(verified);
      if (matches.length > 1) return null;
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function createEmptyState(): SummaryState {
  return {
    byCallId: Object.create(null) as Record<string, string>,
    order: [],
    totalBytes: 0,
  };
}

function recordEntry(state: SummaryState, callId: string, desc: string): void {
  const entryCost = entryByteSize(callId, desc);
  const maxContentBytes = MAX_TOTAL_RESPONSE_BYTES - JSON_WRAPPER_OVERHEAD_BYTES;
  if (entryCost > maxContentBytes) return;

  if (Object.prototype.hasOwnProperty.call(state.byCallId, callId)) {
    const prevDesc = state.byCallId[callId]!;
    state.totalBytes -= entryByteSize(callId, prevDesc);
    const existingIdx = state.order.indexOf(callId);
    if (existingIdx >= 0) state.order.splice(existingIdx, 1);
  }
  state.byCallId[callId] = desc;
  state.order.push(callId);
  state.totalBytes += entryCost;
  while (
    state.order.length > MAX_ENTRIES_PER_SESSION ||
    (state.totalBytes > maxContentBytes && state.order.length > 0)
  ) {
    const evicted = state.order.shift();
    if (evicted === undefined) break;
    const oldDesc = state.byCallId[evicted];
    if (oldDesc !== undefined) {
      state.totalBytes -= entryByteSize(evicted, oldDesc);
      delete state.byCallId[evicted];
    }
  }
}

function parseTranscriptLine(line: string, state: SummaryState): void {
  if (!line.includes('"Bash"') && !line.includes('"bash"')) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const msg = (parsed as { message?: unknown }).message;
  if (!msg || typeof msg !== "object") return;
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type !== "tool_use") continue;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (name !== "Bash" && name !== "bash") continue;
    const input = rec.input;
    if (!input || typeof input !== "object") continue;
    const rawDesc = (input as Record<string, unknown>).description;
    if (typeof rawDesc !== "string") continue;
    const desc = rawDesc.replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION_CHARS);
    if (desc === "") continue;
    const callId = typeof rec.id === "string" ? rec.id.trim() : "";
    if (callId === "" || callId.length > MAX_CALL_ID_CHARS) continue;
    recordEntry(state, callId, desc);
  }
}

function toPlainRecord(state: SummaryState): Record<string, string> {
  const plain: Record<string, string> = {};
  for (const id of state.order) {
    const val = state.byCallId[id];
    if (val !== undefined) plain[id] = val;
  }
  return plain;
}

/**
 * Safely stream-scan the entire Claude transcript file in 64KB chunks from
 * offset 0 with strict root/symlink verification, `O_NOFOLLOW`, `(dev, ino)`
 * identity check, bounded per-line memory (`MAX_LINE_BYTES`), and exact
 * serialized JSON payload budget (`MAX_TOTAL_RESPONSE_BYTES`).
 *
 * Always rebuilding from offset 0 on any stat change eliminates every class of
 * incremental cache staleness (mid-file equal-length rewrites, truncations, or
 * split partial lines) while staying fast because non-Bash lines skip JSON.parse.
 */
async function readClaudeBashSummariesSafe(
  filePath: string,
  expectedRoot: string,
): Promise<ParsedFileResult> {
  const rootStat = await lstat(expectedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Refused symlink or non-directory Claude projects root");
  }
  const realRoot = await realpath(expectedRoot);
  const parentDir = dirname(filePath);
  const parentLstat = await lstat(parentDir, { bigint: true });
  if (!parentLstat.isDirectory() || parentLstat.isSymbolicLink()) {
    throw new Error("Refused symlink or non-directory parent for Claude transcript");
  }
  const leafLstat = await lstat(filePath, { bigint: true });
  if (!leafLstat.isFile() || leafLstat.isSymbolicLink()) {
    throw new Error("Refused non-regular or symlink Claude transcript");
  }
  await assertNoSymlinksUnderRoot(realRoot, filePath);

  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
  try {
    const fstat = await handle.stat({ bigint: true });
    if (!fstat.isFile() || fstat.dev !== leafLstat.dev || fstat.ino !== leafLstat.ino) {
      throw new Error("Claude transcript identity changed during open");
    }

    const state = createEmptyState();
    let readPos = 0;
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let skippingOversized = false;

    while (true) {
      const { bytesRead } = await handle.read(chunkBuf, 0, READ_CHUNK_BYTES, readPos);
      if (bytesRead <= 0) break;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i += 1) {
        if (chunkBuf[i] !== 0x0a) continue;
        const segmentLen = i - sliceStart;
        if (!skippingOversized) {
          if (lineBytes + segmentLen <= MAX_LINE_BYTES) {
            if (segmentLen > 0) {
              lineChunks.push(Buffer.from(chunkBuf.subarray(sliceStart, i)));
              lineBytes += segmentLen;
            }
            if (lineBytes > 0) {
              const raw = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineBytes);
              const lineStr = raw.toString("utf8").replace(/\r$/u, "");
              parseTranscriptLine(lineStr, state);
            }
          }
        }
        lineChunks = [];
        lineBytes = 0;
        skippingOversized = false;
        sliceStart = i + 1;
      }

      if (sliceStart < bytesRead) {
        const tailLen = bytesRead - sliceStart;
        if (!skippingOversized) {
          if (lineBytes + tailLen > MAX_LINE_BYTES) {
            lineChunks = [];
            lineBytes = 0;
            skippingOversized = true;
          } else {
            lineChunks.push(Buffer.from(chunkBuf.subarray(sliceStart, bytesRead)));
            lineBytes += tailLen;
          }
        }
      }

      readPos += bytesRead;
    }

    // Parse a complete trailing line that does not end with `\n` (incomplete
    // mid-write JSON fails `JSON.parse` harmlessly and will be parsed cleanly
    // on the next stat-changing read).
    if (!skippingOversized && lineBytes > 0) {
      const raw = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineBytes);
      const lineStr = raw.toString("utf8").replace(/\r$/u, "");
      parseTranscriptLine(lineStr, state);
    }

    return {
      dev: fstat.dev,
      ino: fstat.ino,
      size: fstat.size,
      mtimeNs: fstat.mtimeNs,
      ctimeNs: fstat.ctimeNs,
      byCallId: toPlainRecord(state),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Stream-parse a Claude Code session JSONL file safely (`O_NOFOLLOW`, strict
 * root containment with every ancestor segment checked against symlinks,
 * bounded per-line memory, and fd identity verification) and extract `Bash`
 * `description` fields keyed strictly by `tool_use.id` (`callId`).
 *
 * Defaults `expectedRoot` to `<CLAUDE_CONFIG_DIR|~/.claude>/projects` so direct
 * callers can never escape the Claude projects directory via ancestor symlinks.
 */
export async function readClaudeBashSummariesFromFile(
  filePath: string,
  expectedRoot: string = resolveDefaultProjectsRoot(),
): Promise<ClaudeToolSummaries> {
  const result = await readClaudeBashSummariesSafe(filePath, expectedRoot);
  return { byCallId: result.byCallId };
}

export class ClaudeToolSummariesReader {
  private readonly agents = new Map<string, CachedAgentInfo>();
  private readonly files = new Map<string, ParsedFileResult>();
  private readonly inflightReads = new Map<string, Promise<ParsedFileResult>>();
  private readonly configDir?: string;

  constructor(options?: { configDir?: string }) {
    this.configDir = options?.configDir;
  }

  private rememberFile(filePath: string, entry: ParsedFileResult): void {
    this.files.delete(filePath);
    this.files.set(filePath, entry);
    if (this.files.size > MAX_CACHED_SESSIONS) {
      const oldest = this.files.keys().next().value;
      if (oldest !== undefined) this.files.delete(oldest);
    }
  }

  private async resolveAgent(paseo: PaseoApi, agentId: string): Promise<CachedAgentInfo | null> {
    const cached = this.agents.get(agentId);
    if (cached && Date.now() - cached.fetchedAt < AGENT_INFO_TTL_MS) {
      return cached;
    }
    const ref = paseo.agents.ref(agentId);
    const snapshot = (await ref.refresh().catch(() => null))?.agent ?? ref.current() ?? null;
    if (!snapshot) {
      this.agents.delete(agentId);
      return null;
    }
    const info: CachedAgentInfo = {
      provider: typeof snapshot.provider === "string" ? snapshot.provider : "",
      sessionId: extractSessionId(snapshot.persistence),
      cwd: typeof snapshot.cwd === "string" ? snapshot.cwd : "",
      fetchedAt: Date.now(),
    };
    // Never cache a negative Claude snapshot when persistence.sessionId has not
    // been flushed yet so the client's first retry picks it up immediately.
    if (isClaudeProvider(info.provider) && info.sessionId === null) {
      this.agents.delete(agentId);
      return info;
    }
    this.agents.set(agentId, info);
    if (this.agents.size > MAX_CACHED_SESSIONS * 2) {
      const oldest = this.agents.keys().next().value;
      if (oldest !== undefined) this.agents.delete(oldest);
    }
    return info;
  }

  private readCoalesced(filePath: string, realProjectsRoot: string): Promise<ParsedFileResult> {
    const existing = this.inflightReads.get(filePath);
    if (existing !== undefined) return existing;
    const task = readClaudeBashSummariesSafe(filePath, realProjectsRoot).finally(() => {
      if (this.inflightReads.get(filePath) === task) {
        this.inflightReads.delete(filePath);
      }
    });
    this.inflightReads.set(filePath, task);
    return task;
  }

  async readForAgent(paseo: PaseoApi, agentId: string): Promise<ClaudeToolSummaries> {
    const info = await this.resolveAgent(paseo, agentId);
    if (!info || !isClaudeProvider(info.provider) || !info.sessionId) {
      return EMPTY_SUMMARIES;
    }
    const projectsRoot = join(this.configDir ?? resolveClaudeConfigDir(), "projects");
    const rootStat = await lstat(projectsRoot).catch(() => null);
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return EMPTY_SUMMARIES;
    const realProjectsRoot = await realpath(projectsRoot).catch(() => null);
    if (!realProjectsRoot) return EMPTY_SUMMARIES;

    // Always resolve & verify candidate under current `cwd`, root containment,
    // non-symlink parent/leaf, and fallback uniqueness before consulting cache.
    const resolvedPath = await findClaudeTranscriptPath({
      sessionId: info.sessionId,
      cwd: info.cwd,
      configDir: this.configDir,
    });
    if (!resolvedPath) return EMPTY_SUMMARIES;

    const fileStat = await lstat(resolvedPath, { bigint: true }).catch(() => null);
    if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink()) return EMPTY_SUMMARIES;

    const cached = this.files.get(resolvedPath);
    if (
      cached &&
      cached.dev === fileStat.dev &&
      cached.ino === fileStat.ino &&
      cached.size === fileStat.size &&
      cached.mtimeNs === fileStat.mtimeNs &&
      cached.ctimeNs === fileStat.ctimeNs
    ) {
      this.rememberFile(resolvedPath, cached);
      return { byCallId: cached.byCallId };
    }
    try {
      const parsed = await this.readCoalesced(resolvedPath, realProjectsRoot);
      this.rememberFile(resolvedPath, parsed);
      return { byCallId: parsed.byCallId };
    } catch {
      // Transient I/O or symlink rejection: do not cache empty results.
      return EMPTY_SUMMARIES;
    }
  }

  dispose(): void {
    this.agents.clear();
    this.files.clear();
    this.inflightReads.clear();
  }
}
