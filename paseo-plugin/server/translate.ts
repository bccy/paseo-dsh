/**
 * Server-side thinking translator:
 * 1. Primary: dynamically resolves an `openai-completions` fast model from the
 *    local DSH profile (`$DSH_HOME/profiles/<profile>/cordis.patch.yml` +
 *    `$DSH_HOME/.credentials.yaml`), never hardcoding any provider/model/URL/key.
 * 2. Optional Fallback: MyMemory public REST API ONLY when explicitly opted in
 *    (`allowPublicFallback: true` or `PASEO_DSH_ALLOW_PUBLIC_TRANSLATE=1`).
 *    Disabled by default so private reasoning text is never silently sent to
 *    third-party public GET endpoints.
 *
 * Includes in-memory + persistent JSON caching, in-flight deduplication, and
 * bounded concurrency + wait queue so repeated renders or session reopens cost
 * zero quota and cannot starve live preview translations.
 *
 * Security invariant: raw `.credentials.yaml` contents, API keys, and private
 * base URLs are NEVER logged or returned in any error message or response.
 *
 * @module dsh-paseo/server/translate
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { paseoHome } from "./antigravity/paths";
import { dshHome } from "./bootstrap";
import { needsChineseTranslation, splitTranslationChunks } from "../shared/translate-text";

const MAX_CACHE_ENTRIES = 600;
const MAX_CONCURRENT_REQUESTS = 8;
const MAX_QUEUE_SIZE = 64;
const QUEUE_WAIT_TIMEOUT_MS = 15_000;
const DSH_TIMEOUT_MS = 12_000;
const DSH_SINGLE_SHOT_MAX_CHARS = 1_600;
const DSH_CHUNK_MAX_CHARS = 1_100;
const DSH_CHUNK_CONCURRENCY = 4;
const DSH_TRANSIENT_RETRY_DELAY_MS = 80;
const DSH_TRANSIENT_STATUSES = new Set([502, 504]);
const MYMEMORY_TIMEOUT_MS = 8_000;
const MYMEMORY_TOTAL_BUDGET_MS = 25_000;
const SAVE_DEBOUNCE_MS = 500;
const ENDPOINT_CACHE_TTL_MS = 120_000;
const CACHE_VERSION = "v2";
const MYMEMORY_WARNING_RE = /MYMEMORY WARNING/i;
const FAST_MODEL_RE = /(?:flash|mini|lite|haiku|small|fast)/i;

const SYSTEM_PROMPT = "英译简中，保留分段、代码、路径和标识符，只输出译文。";
const TOOL_LABEL_SYSTEM_PROMPT =
  "将英文 MCP 工具名翻译为 2 到 6 个字的简体中文动作短语（如「查询文档」「生成图片」「写入记忆」「检查权限」），不要解释、不要标点、不要带服务器前缀，只输出中文短语。";
const TOOL_LABEL_CACHE_VERSION = "v1";
const MAX_TOOL_LABEL_CACHE_ENTRIES = 1_000;
const MAX_TOOL_LABEL_CONCURRENT = 2;
const MAX_TOOL_LABEL_QUEUE = 64;
const TOOL_LABEL_TIMEOUT_MS = 5_000;
const CJK_RE = /[\u3400-\u9fff]/u;
export const TRANSLATION_AGENT_ID = "dsh-paseo-translate";
const TRANSLATION_USER_AGENT = `${TRANSLATION_AGENT_ID}/1.0`;

function defaultCacheFile(): string {
  return path.join(paseoHome(), "plugin-data", "dsh-paseo", "thinking-translations.json");
}

function defaultToolLabelCacheFile(): string {
  return path.join(paseoHome(), "plugin-data", "dsh-paseo", "mcp-tool-labels.json");
}

/** Validate and normalize a short Chinese tool-label translation from the model. */
export function sanitizeTranslatedToolLabel(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (!firstLine) return null;
  const cleaned = firstLine
    .replace(/^[「『"“'【\[\(（\s]+|[」』"”'】\]\)）。，、；：:;,.!！?？\s]+$/gu, "")
    .trim();
  if (cleaned === "" || cleaned.length > 16 || !CJK_RE.test(cleaned)) return null;
  return cleaned;
}

export interface TranslateResult {
  translated: string;
  cached: boolean;
  provider: string;
}

export interface DshEndpoint {
  baseURL: string;
  apiKey: string;
  model: string;
}

export interface ThinkingTranslatorOptions {
  cacheFile?: string;
  toolLabelCacheFile?: string;
  fetchImpl?: typeof fetch;
  /** Override `$DSH_HOME` (mainly for offline tests). Pass `null` to disable DSH discovery. */
  dshHomeDir?: string | null;
  profile?: string;
  /**
   * Explicitly allow falling back to the public MyMemory GET endpoint when no
   * DSH OpenAI-compatible endpoint is available or when DSH fails.
   * Defaults to `false` unless `PASEO_DSH_ALLOW_PUBLIC_TRANSLATE=1`.
   */
  allowPublicFallback?: boolean;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function hashText(target: string, text: string): string {
  return crypto
    .createHash("sha256")
    .update(`${CACHE_VERSION}\0${target}\0${text}`)
    .digest("hex")
    .slice(0, 32);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  // Strip trailing inline comment (`value # comment`).
  const commentIdx = trimmed.indexOf(" #");
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function parseCredentialsYaml(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(trimmed);
    if (!match) continue;
    const val = unquoteYamlScalar(match[2]!);
    if (val) map.set(match[1]!, val);
  }
  return map;
}

interface ParsedProviderBlock {
  api: string;
  baseURL: string;
  apiKeyEnv: string;
  apiKey: string;
  models: string[];
}

function parseProvidersFromPatchYaml(raw: string): ParsedProviderBlock[] {
  const lines = raw.split(/\r?\n/);
  const providers: ParsedProviderBlock[] = [];
  let inProviders = false;
  let providersIndent = -1;
  let currentIndent = -1;
  let current: ParsedProviderBlock | null = null;
  let inModels = false;
  let modelsIndent = -1;

  const flush = () => {
    if (current) {
      providers.push(current);
      current = null;
    }
    inModels = false;
    modelsIndent = -1;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (!inProviders) {
      if (trimmed === "providers:") {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }

    if (indent <= providersIndent) {
      flush();
      inProviders = false;
      providersIndent = -1;
      if (trimmed === "providers:") {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }

    if (current !== null && indent <= currentIndent) {
      flush();
    }

    if (current === null) {
      const header = /^([A-Za-z0-9._-]+):\s*$/.exec(trimmed);
      if (header) {
        currentIndent = indent;
        current = { api: "", baseURL: "", apiKeyEnv: "", apiKey: "", models: [] };
      }
      continue;
    }

    if (inModels && indent <= modelsIndent && !trimmed.startsWith("-")) {
      inModels = false;
      modelsIndent = -1;
    }

    if (!inModels && trimmed === "models:") {
      inModels = true;
      modelsIndent = indent;
      continue;
    }

    if (inModels) {
      const idMatch = /^-\s+id:\s*(.+)$/.exec(trimmed) ?? /^id:\s*(.+)$/.exec(trimmed);
      if (idMatch) {
        const modelId = unquoteYamlScalar(idMatch[1]!);
        if (modelId) current.models.push(modelId);
      }
      continue;
    }

    const kv = /^([A-Za-z0-9_]+):\s*(.+)$/.exec(trimmed);
    if (!kv) continue;
    const field = kv[1]!;
    const value = unquoteYamlScalar(kv[2]!);
    if (field === "api") current.api = value;
    else if (field === "baseURL") current.baseURL = value;
    else if (field === "apiKeyEnv") current.apiKeyEnv = value;
    else if (field === "apiKey") current.apiKey = value;
  }
  flush();
  return providers;
}

/**
 * Resolves the lightest configured `openai-completions` endpoint from the local
 * DSH profile without hardcoding any provider name, model id, URL, or secret.
 */
export async function resolveDshTranslationEndpoint(
  homeDir: string,
  profile: string,
): Promise<DshEndpoint | null> {
  const patchPaths = [
    path.join(homeDir, "profiles", profile, "cordis.patch.yml"),
    path.join(homeDir, "cordis.patch.yml"),
  ];
  const parsedProviders: ParsedProviderBlock[] = [];
  for (const patchPath of patchPaths) {
    const raw = await fs.readFile(patchPath, "utf8").catch(() => null);
    if (raw) parsedProviders.push(...parseProvidersFromPatchYaml(raw));
  }
  if (parsedProviders.length === 0) return null;

  let creds: Map<string, string> | null = null;
  const loadCreds = async (): Promise<Map<string, string>> => {
    if (creds !== null) return creds;
    const raw = await fs.readFile(path.join(homeDir, ".credentials.yaml"), "utf8").catch(() => "");
    creds = parseCredentialsYaml(raw);
    return creds;
  };

  let fallbackCandidate: DshEndpoint | null = null;

  for (const provider of parsedProviders) {
    if (provider.api !== "openai-completions") continue;
    if (!/^https?:\/\//i.test(provider.baseURL)) continue;
    const directModels = provider.models.filter((id) => !id.startsWith("agy-acp/"));
    if (directModels.length === 0) continue;

    let apiKey = provider.apiKey && !provider.apiKey.startsWith("${") ? provider.apiKey : "";
    if (!apiKey && provider.apiKeyEnv) {
      apiKey = process.env[provider.apiKeyEnv]?.trim() || (await loadCreds()).get(provider.apiKeyEnv) || "";
    }
    if (!apiKey) continue;

    const fastModel = directModels.find((id) => FAST_MODEL_RE.test(id));
    if (fastModel) {
      return { baseURL: provider.baseURL.replace(/\/+$/, ""), apiKey, model: fastModel };
    }
    if (fallbackCandidate === null) {
      fallbackCandidate = { baseURL: provider.baseURL.replace(/\/+$/, ""), apiKey, model: directModels[0]! };
    }
  }

  return fallbackCandidate;
}

interface QueuedTranslationWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  priority: boolean;
}

export class ThinkingTranslator {
  private readonly cacheFile: string;
  private readonly toolLabelCacheFile: string;
  private readonly fetchImpl: typeof fetch;
  private readonly dshHomeDir: string | null;
  private readonly profile: string;
  private readonly allowPublicFallback: boolean;
  private readonly cache = new Map<string, string>();
  private readonly toolLabelCache = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<TranslateResult>>();
  private readonly queue: QueuedTranslationWaiter[] = [];
  private activeRequests = 0;
  private readonly toolLabelQueue: QueuedTranslationWaiter[] = [];
  private activeToolLabelRequests = 0;
  private toolLabelFlushChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private toolLabelLoaded = false;
  private toolLabelLoadPromise: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private toolLabelSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private flushSeq = 0;
  private endpointCache: { at: number; value: DshEndpoint | null } | null = null;
  private disposed = false;

  constructor(options: ThinkingTranslatorOptions = {}) {
    this.cacheFile = options.cacheFile ?? defaultCacheFile();
    this.toolLabelCacheFile = options.toolLabelCacheFile ?? defaultToolLabelCacheFile();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dshHomeDir = options.dshHomeDir === undefined ? dshHome() : options.dshHomeDir;
    this.profile = options.profile ?? (process.env.DSH_PROFILE?.trim() || "paseo");
    this.allowPublicFallback =
      options.allowPublicFallback ?? process.env.PASEO_DSH_ALLOW_PUBLIC_TRANSLATE === "1";
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = fs
        .readFile(this.cacheFile, "utf8")
        .then((raw) => {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [entryHash, value] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof value === "string" && value.trim() && !MYMEMORY_WARNING_RE.test(value)) {
                this.cache.set(entryHash, value);
              }
            }
            while (this.cache.size > MAX_CACHE_ENTRIES) {
              const oldest = this.cache.keys().next().value;
              if (oldest === undefined) break;
              this.cache.delete(oldest);
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.loaded = true;
          this.loadPromise = null;
        });
    }
    await this.loadPromise;
  }

  private remember(entryHash: string, translated: string): void {
    this.cache.delete(entryHash);
    this.cache.set(entryHash, translated);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.disposed) return;
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushCache().catch(() => undefined);
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  async flushCache(): Promise<void> {
    const dir = path.dirname(this.cacheFile);
    await fs.mkdir(dir, { recursive: true });
    const payload = JSON.stringify(Object.fromEntries(this.cache.entries()));
    this.flushSeq += 1;
    const tmp = `${this.cacheFile}.${process.pid}.${Date.now()}.${this.flushSeq}.tmp`;
    await fs.writeFile(tmp, payload, "utf8");
    await fs.rename(tmp, this.cacheFile);
  }

  private async runWithSlot<T>(task: () => Promise<T>, priority = false): Promise<T> {
    if (this.disposed) {
      throw new Error("ThinkingTranslator disposed");
    }
    if (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      if (this.queue.length >= MAX_QUEUE_SIZE) {
        if (priority) {
          let evictIndex = -1;
          for (let i = this.queue.length - 1; i >= 0; i -= 1) {
            if (!this.queue[i]!.priority) {
              evictIndex = i;
              break;
            }
          }
          if (evictIndex >= 0) {
            const [evicted] = this.queue.splice(evictIndex, 1);
            if (evicted) {
              clearTimeout(evicted.timer);
              evicted.reject(new Error("Translation queue full"));
            }
          } else {
            throw new Error("Translation queue full");
          }
        } else {
          throw new Error("Translation queue full");
        }
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: QueuedTranslationWaiter = {
          resolve,
          reject,
          priority,
          timer: setTimeout(() => {
            const idx = this.queue.indexOf(waiter);
            if (idx >= 0) this.queue.splice(idx, 1);
            reject(new Error("Translation queue wait timed out"));
          }, QUEUE_WAIT_TIMEOUT_MS),
        };
        waiter.timer.unref?.();
        if (priority) {
          const insertIdx = this.queue.findIndex((item) => !item.priority);
          if (insertIdx >= 0) {
            this.queue.splice(insertIdx, 0, waiter);
          } else {
            this.queue.push(waiter);
          }
        } else {
          this.queue.push(waiter);
        }
      });
    }
    this.activeRequests += 1;
    try {
      return await task();
    } finally {
      this.activeRequests -= 1;
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve();
      }
    }
  }

  private async getDshEndpoint(): Promise<DshEndpoint | null> {
    if (this.dshHomeDir === null) return null;
    const now = Date.now();
    if (this.endpointCache && now - this.endpointCache.at < ENDPOINT_CACHE_TTL_MS) {
      return this.endpointCache.value;
    }
    const value = await resolveDshTranslationEndpoint(this.dshHomeDir, this.profile).catch(() => null);
    this.endpointCache = { at: now, value };
    return value;
  }

  private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async translateChunkWithDsh(
    endpoint: DshEndpoint,
    text: string,
  ): Promise<{ translated: string; truncated: boolean }> {
    const requestBody = JSON.stringify({
      model: endpoint.model,
      temperature: 0,
      max_tokens:
        text.length <= 240
          ? Math.min(280, Math.max(96, Math.ceil(text.length * 1.5)))
          : Math.min(4096, Math.max(512, Math.ceil(text.length * 1.6))),
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
    });

    let response: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      response = await this.fetchWithTimeout(
        `${endpoint.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${endpoint.apiKey}`,
            "User-Agent": TRANSLATION_USER_AGENT,
            "X-Session-Id": TRANSLATION_AGENT_ID,
            "X-Magpie-Session": TRANSLATION_AGENT_ID,
          },
          body: requestBody,
        },
        DSH_TIMEOUT_MS,
      );
      if (response.ok || attempt === 1 || !DSH_TRANSIENT_STATUSES.has(response.status)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, DSH_TRANSIENT_RETRY_DELAY_MS));
    }
    if (!response || !response.ok) {
      throw new Error(`DSH translation HTTP ${response?.status ?? "unknown"}`);
    }
    const payload = (await response.json()) as {
      choices?: Array<{
        finish_reason?: unknown;
        message?: { content?: unknown };
      }>;
    };
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("DSH translation returned empty content");
    }
    return {
      translated: content.trim(),
      truncated: choice?.finish_reason === "length",
    };
  }

  private async translatePiecesInParallelWithDsh(
    endpoint: DshEndpoint,
    pieces: readonly string[],
    seps: readonly string[],
  ): Promise<string> {
    const translatedPieces = new Array<string>(pieces.length);
    const pendingIndices: number[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (!needsChineseTranslation(piece)) {
        translatedPieces[i] = piece;
      } else {
        pendingIndices.push(i);
      }
    }

    if (pendingIndices.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(DSH_CHUNK_CONCURRENCY, pendingIndices.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < pendingIndices.length) {
          const idx = pendingIndices[cursor]!;
          cursor += 1;
          const chunkResult = await this.translateChunkWithDsh(endpoint, pieces[idx]!);
          if (chunkResult.truncated) {
            throw new Error("DSH translation output truncated");
          }
          translatedPieces[idx] = chunkResult.translated;
        }
      });
      await Promise.all(workers);
    }

    let combined = "";
    for (let i = 0; i < translatedPieces.length; i += 1) {
      combined += translatedPieces[i]! + (seps[i] ?? "");
    }
    const result = combined.trim();
    if (!result) {
      throw new Error("DSH chunked translation returned empty content");
    }
    return result;
  }

  private async translateChunkedWithDsh(endpoint: DshEndpoint, text: string): Promise<string> {
    const { pieces, seps } = splitTranslationChunks(text, DSH_CHUNK_MAX_CHARS);
    if (pieces.length === 0) return text;
    return this.translatePiecesInParallelWithDsh(endpoint, pieces, seps);
  }

  private async translateWithDsh(endpoint: DshEndpoint, text: string): Promise<string> {
    if (text.length > DSH_SINGLE_SHOT_MAX_CHARS) {
      return this.translateChunkedWithDsh(endpoint, text);
    }
    const single = await this.translateChunkWithDsh(endpoint, text);
    if (!single.truncated) {
      return single.translated;
    }
    // Never cache a length-truncated single-shot response; retry via smaller chunks
    // in parallel if splitting actually produces multiple pieces, otherwise fail cleanly.
    const plan = splitTranslationChunks(text, Math.min(DSH_CHUNK_MAX_CHARS, Math.max(400, Math.floor(text.length / 2))));
    if (plan.pieces.length > 1) {
      return this.translatePiecesInParallelWithDsh(endpoint, plan.pieces, plan.seps);
    }
    throw new Error("DSH translation output truncated");
  }

  private async translateChunkMyMemory(
    chunk: string,
    target: "zh-CN",
    timeoutMs: number = MYMEMORY_TIMEOUT_MS,
  ): Promise<string> {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=en|${encodeURIComponent(target)}`;
    const response = await this.fetchWithTimeout(
      url,
      { headers: { Accept: "application/json" } },
      timeoutMs,
    );
    if (!response.ok) {
      throw new Error(`MyMemory HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      responseStatus?: unknown;
      responseData?: { translatedText?: unknown };
    };
    const status = Number(payload?.responseStatus);
    const raw = payload?.responseData?.translatedText;
    if (status !== 200 || typeof raw !== "string") {
      throw new Error(`MyMemory status ${String(payload?.responseStatus ?? "unknown")}`);
    }
    const decoded = decodeHtmlEntities(raw).trim();
    if (!decoded || MYMEMORY_WARNING_RE.test(decoded)) {
      throw new Error("MyMemory quota warning or empty translation");
    }
    return decoded;
  }

  private async translateWithMyMemory(text: string, target: "zh-CN"): Promise<string> {
    const { pieces, seps } = splitTranslationChunks(text, 420);
    if (pieces.length === 0) return text;
    const deadline = Date.now() + MYMEMORY_TOTAL_BUDGET_MS;
    const translatedPieces: string[] = [];
    for (const piece of pieces) {
      if (!needsChineseTranslation(piece)) {
        translatedPieces.push(piece);
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("MyMemory translation budget exceeded");
      }
      const chunkTimeout = Math.max(100, Math.min(MYMEMORY_TIMEOUT_MS, remaining));
      translatedPieces.push(await this.translateChunkMyMemory(piece, target, chunkTimeout));
    }
    let combined = "";
    for (let i = 0; i < translatedPieces.length; i += 1) {
      combined += translatedPieces[i]! + (seps[i] ?? "");
    }
    return combined.trim() || text;
  }

  async translate(text: string, target: "zh-CN" = "zh-CN"): Promise<TranslateResult> {
    if (!needsChineseTranslation(text)) {
      return { translated: text, cached: true, provider: "skip" };
    }
    await this.ensureLoaded();
    const entryHash = hashText(target, text);
    const hit = this.cache.get(entryHash);
    if (hit !== undefined) {
      this.cache.delete(entryHash);
      this.cache.set(entryHash, hit);
      return { translated: hit, cached: true, provider: "cache" };
    }

    const pending = this.inflight.get(entryHash);
    if (pending) return pending;

    const isPreviewPriority = text.length <= 240;
    const promise = this.runWithSlot(async () => {
      const endpoint = await this.getDshEndpoint();
      if (endpoint !== null) {
        try {
          const translated = await this.translateWithDsh(endpoint, text);
          this.remember(entryHash, translated);
          return { translated, cached: false, provider: "dsh" };
        } catch (error) {
          if (!this.allowPublicFallback) {
            throw error instanceof Error ? error : new Error("DSH translation failed");
          }
          // Explicitly opted-in fallback to MyMemory when the DSH endpoint fails.
        }
      } else if (!this.allowPublicFallback) {
        throw new Error("No DSH translation endpoint configured");
      }
      const translated = await this.translateWithMyMemory(text, target);
      this.remember(entryHash, translated);
      return { translated, cached: false, provider: "mymemory" };
    }, isPreviewPriority).finally(() => {
      this.inflight.delete(entryHash);
    });

    this.inflight.set(entryHash, promise);
    return promise;
  }

  private async ensureToolLabelsLoaded(): Promise<void> {
    if (this.toolLabelLoaded) return;
    if (!this.toolLabelLoadPromise) {
      this.toolLabelLoadPromise = fs
        .readFile(this.toolLabelCacheFile, "utf8")
        .then((raw) => {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof value === "string") {
                const clean = sanitizeTranslatedToolLabel(value);
                if (clean !== null) this.toolLabelCache.set(key, clean);
              }
            }
            while (this.toolLabelCache.size > MAX_TOOL_LABEL_CACHE_ENTRIES) {
              const oldest = this.toolLabelCache.keys().next().value;
              if (oldest === undefined) break;
              this.toolLabelCache.delete(oldest);
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.toolLabelLoaded = true;
          this.toolLabelLoadPromise = null;
        });
    }
    await this.toolLabelLoadPromise;
  }

  private rememberToolLabel(cacheKey: string, translated: string): void {
    this.toolLabelCache.delete(cacheKey);
    this.toolLabelCache.set(cacheKey, translated);
    while (this.toolLabelCache.size > MAX_TOOL_LABEL_CACHE_ENTRIES) {
      const oldest = this.toolLabelCache.keys().next().value;
      if (oldest === undefined) break;
      this.toolLabelCache.delete(oldest);
    }
    if (this.disposed || this.toolLabelSaveTimer !== null) return;
    this.toolLabelSaveTimer = setTimeout(() => {
      this.toolLabelSaveTimer = null;
      void this.flushToolLabelCache().catch(() => undefined);
    }, SAVE_DEBOUNCE_MS);
    this.toolLabelSaveTimer.unref?.();
  }

  async flushToolLabelCache(): Promise<void> {
    const run = async (): Promise<void> => {
      const dir = path.dirname(this.toolLabelCacheFile);
      await fs.mkdir(dir, { recursive: true });
      const payload = JSON.stringify(Object.fromEntries(this.toolLabelCache.entries()));
      this.flushSeq += 1;
      const tmp = `${this.toolLabelCacheFile}.${process.pid}.${Date.now()}.${this.flushSeq}.tmp`;
      await fs.writeFile(tmp, payload, "utf8");
      await fs.rename(tmp, this.toolLabelCacheFile);
    };
    const next = this.toolLabelFlushChain.then(run, run);
    this.toolLabelFlushChain = next.catch(() => undefined);
    await next;
  }

  private async runWithToolLabelSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new Error("ThinkingTranslator disposed");
    }
    if (this.activeToolLabelRequests >= MAX_TOOL_LABEL_CONCURRENT) {
      if (this.toolLabelQueue.length >= MAX_TOOL_LABEL_QUEUE) {
        throw new Error("Tool label translation queue full");
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: QueuedTranslationWaiter = {
          resolve,
          reject,
          priority: false,
          timer: setTimeout(() => {
            const idx = this.toolLabelQueue.indexOf(waiter);
            if (idx >= 0) this.toolLabelQueue.splice(idx, 1);
            reject(new Error("Tool label translation queue wait timed out"));
          }, QUEUE_WAIT_TIMEOUT_MS),
        };
        waiter.timer.unref?.();
        this.toolLabelQueue.push(waiter);
      });
    }
    this.activeToolLabelRequests += 1;
    try {
      return await task();
    } finally {
      this.activeToolLabelRequests -= 1;
      const next = this.toolLabelQueue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve();
      }
    }
  }

  private async translateToolLabelWithDsh(
    endpoint: DshEndpoint,
    server: string,
    tool: string,
  ): Promise<string> {
    const promptInput = server !== "" ? `server: ${server}\ntool: ${tool}` : `tool: ${tool}`;
    const requestBody = JSON.stringify({
      model: endpoint.model,
      temperature: 0,
      max_tokens: 32,
      messages: [
        { role: "system", content: TOOL_LABEL_SYSTEM_PROMPT },
        { role: "user", content: promptInput },
      ],
    });
    let response: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      response = await this.fetchWithTimeout(
        `${endpoint.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${endpoint.apiKey}`,
            "User-Agent": TRANSLATION_USER_AGENT,
            "X-Session-Id": TRANSLATION_AGENT_ID,
            "X-Magpie-Session": TRANSLATION_AGENT_ID,
          },
          body: requestBody,
        },
        TOOL_LABEL_TIMEOUT_MS,
      );
      if (response.ok || attempt === 1 || !DSH_TRANSIENT_STATUSES.has(response.status)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, DSH_TRANSIENT_RETRY_DELAY_MS));
    }
    if (!response || !response.ok) {
      throw new Error(`DSH tool-label translation HTTP ${response?.status ?? "unknown"}`);
    }
    const payload = (await response.json()) as {
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
    };
    const choice = payload?.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new Error("DSH tool-label translation truncated by max_tokens");
    }
    const content = choice?.message?.content;
    if (typeof content !== "string") {
      throw new Error("DSH tool-label translation returned empty content");
    }
    const clean = sanitizeTranslatedToolLabel(content);
    if (clean === null) {
      throw new Error(`Invalid translated tool label: ${content.slice(0, 40)}`);
    }
    return clean;
  }

  async translateToolLabel(
    cacheKey: string,
    server: string,
    tool: string,
    target: "zh-CN" = "zh-CN",
  ): Promise<TranslateResult> {
    await this.ensureToolLabelsLoaded();
    const scopedKey = `${TOOL_LABEL_CACHE_VERSION}:${target}:${cacheKey.trim().toLowerCase()}`;
    const hit = this.toolLabelCache.get(scopedKey);
    if (hit !== undefined) {
      this.toolLabelCache.delete(scopedKey);
      this.toolLabelCache.set(scopedKey, hit);
      return { translated: hit, cached: true, provider: "cache" };
    }

    const inflightKey = `toolLabel:${scopedKey}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) return pending;

    const promise = this.runWithToolLabelSlot(async () => {
      const endpoint = await this.getDshEndpoint();
      if (endpoint === null) {
        throw new Error("No DSH translation endpoint configured");
      }
      const translated = await this.translateToolLabelWithDsh(endpoint, server.trim(), tool.trim());
      this.rememberToolLabel(scopedKey, translated);
      return { translated, cached: false, provider: "dsh" };
    }).finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, promise);
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    while (this.queue.length > 0) {
      const waiter = this.queue.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("ThinkingTranslator disposed"));
      }
    }
    while (this.toolLabelQueue.length > 0) {
      const waiter = this.toolLabelQueue.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("ThinkingTranslator disposed"));
      }
    }
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.flushCache().catch(() => undefined);
    }
    if (this.toolLabelSaveTimer !== null) {
      clearTimeout(this.toolLabelSaveTimer);
      this.toolLabelSaveTimer = null;
      void this.flushToolLabelCache().catch(() => undefined);
    }
  }
}
