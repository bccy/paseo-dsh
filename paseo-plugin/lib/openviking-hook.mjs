#!/usr/bin/env node
/**
 * Cross-platform Antigravity CLI lifecycle hook for OpenViking auto-recall & async capture.
 *
 * Shipped as a single zero-dependency ESM module by `paseo-dsh` so Linux, macOS, and Windows
 * share byte-identical behavior with zero hard-coded user paths:
 * - Resolves the real host home even when Paseo isolates profile HOME/USERPROFILE.
 * - Uses Paseo's authoritative UTF-16 `length`-framed `<paseo-message/>` & legacy `<paseo-system>`
 *   parsers to drop pure machine notifications and preserve human prose in mixed batches.
 * - Deduplicates per conversation by `(normUri | detail | sha1(text)[:16])` with incremental
 *   compaction detection and 24h TTL fallback.
 * - Filters directory sidecars & empty URI shells, pins `events` to `overview`, neutralizes
 *   closing wrapper tags in memory bodies, and truncates only at complete `</memory>` boundaries.
 * - Emits sanitized count-only metrics (`hook-metrics.jsonl`) with zero secrets or message text.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const inlineEntry = import.meta.url.startsWith("data:");
const scriptFile = inlineEntry ? process.argv[1] : fileURLToPath(import.meta.url);

const PROFILE_HOME_RE =
  /[\\/]plugin-data[\\/][^\\/]+(?:[\\/]antigravity)?[\\/]profiles[\\/]a[0-9a-f]{8}[\\/]home(?:[\\/].*)?$/i;

export const DEFAULT_POLICY = {
  version: 1,
  recall: {
    limit: 5,
    maxInjectChars: 3500,
    queryExpansion: "off",
    detail: {
      events: "overview",
    },
    skipDirectoryEntries: true,
    skipEmptyUriEntries: true,
    dedupeTtlSeconds: 86400,
    minQueryChars: 2,
    allowShortEntityKeywords: [
      "pve", "proxmox", "ssh", "nas", "zxnas", "magpie", "dsh", "paseo", "agy",
      "openviking", "viking", "codex", "claude", "mistral", "deepseek", "ollama",
      "llama", "mcp", "cdn", "dns", "openclash", "router", "tailscale", "docker",
      "ipa", "ios", "github", "暗号", "口令", "密码", "密钥", "私钥", "端口",
      "地址", "主机", "规则", "偏好", "记忆", "配置", "备份", "插件", "翻译",
    ],
    genericFollowupRegexes: [
      "^[？?！!。.…~～\\s]+$",
      "^(好|好的|可以|行|嗯|收到|明白|了解|知道了|没问题|同意|确认|继续|开始|开始吧|执行|落地|试试|看看|看下|查下|查一下|然后呢|接下来呢|下一步|为什么|怎么了|怎么办|怎么修|怎么修复|怎么改|怎么搞|靠谱吗|对吗|准吗|真的吗|行不行|能不能|可以吗|是不是|有用吗|有必要吗|你觉得呢|还有呢|还有吗|就这些|算了|不用了|先不|先这样|上面那个|这个呢|那个呢)[？?！!。.…~～\\s]*$",
      "^[123abcABC][\\s,，、.。？?！!]*(落地|继续|方案\\s*[abcABC123]|可以|行|好)([\\s,，、.。？?！!]+[123abcABC]?[\\s,，、.。？?！!]*(落地|继续|方案\\s*[abcABC123]|可以|行|好))*[\\s,，、.。？?！!]*$",
      "^(yes|no|ok|okay|y|n|go|continue|fix|next)[\\s,，、.。？?！!]*$",
      "^你(这个|刚才|上面|前面)?(的)?(结论|方案|做法|说法|结果)?(靠谱吗|对吗|准吗|行吗|可以吗)[？?！!。.\\s]*$",
    ],
  },
  machineMessages: {
    pureSkipPatterns: [
      "^\\s*Agent\\s+[0-9a-f-]{8,36}\\s*(?:\\([^\\r\\n]*\\))?\\s+(?:finished|closed|failed|errored|cancelled|needs?\\s+permission)\\b[^\\r\\n]*(?:\\r?\\n\\s*Server:\\s*\\S+)?\\s*$",
      "^\\s*\\[Message\\]\\s+timestamp=[^\\r\\n]*$",
      "^\\s*Time\\s+sampled\\s+while\\s+preparing\\s+turn\\b[^\\r\\n]*$",
    ],
    stripEnvelopePatterns: [
      "<system-reminder>[\\s\\S]*?</system-reminder>",
      "<agent-response>[\\s\\S]*?</agent-response>",
    ],
  },
  capture: {
    minUserChars: 4,
    skipPureMachine: true,
    stripEnvelopes: true,
  },
  observability: {
    logEnabled: true,
    maxLogBytes: 262144,
  },
};

export function isProfileHomePath(candidate) {
  if (!candidate) return false;
  return PROFILE_HOME_RE.test(path.resolve(candidate));
}

function realHomeFromScriptPath(scriptPath) {
  if (!scriptPath) return "";
  try {
    const resolved = fs.realpathSync(scriptPath);
    const scriptsDir = path.dirname(resolved);
    const configDir = path.dirname(scriptsDir);
    const geminiDir = path.dirname(configDir);
    if (
      path.basename(scriptsDir).toLowerCase() === "scripts" &&
      path.basename(configDir).toLowerCase() === "config" &&
      path.basename(geminiDir).toLowerCase() === ".gemini"
    ) {
      const candidate = path.dirname(geminiDir);
      if (candidate && !isProfileHomePath(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return "";
}

/**
 * Resolves the real user home directory without hard-coding any username or OS path,
 * even when Paseo overrides HOME / USERPROFILE to a profile-isolated directory.
 */
export function resolveRealHome(opts = {}) {
  const env = opts.env ?? process.env;
  const explicit = typeof env.OPENVIKING_REAL_HOME === "string" ? env.OPENVIKING_REAL_HOME.trim() : "";
  if (explicit && !isProfileHomePath(explicit)) return path.resolve(explicit);

  const scriptPath = opts.scriptPath ?? scriptFile;
  const fromScript = realHomeFromScriptPath(scriptPath);
  if (fromScript) return fromScript;

  const envHome = opts.homeDir ?? os.homedir();
  const resolvedEnv = envHome ? path.resolve(envHome) : "";
  if (resolvedEnv && !isProfileHomePath(resolvedEnv)) return resolvedEnv;

  let passwdHome = opts.passwdHome;
  if (passwdHome === undefined) {
    try {
      passwdHome = os.userInfo().homedir;
    } catch {
      passwdHome = "";
    }
  }
  const resolvedPasswd = passwdHome ? path.resolve(passwdHome) : "";
  if (resolvedPasswd && !isProfileHomePath(resolvedPasswd)) return resolvedPasswd;

  const paseoMarker = `${path.sep}.paseo${path.sep}`;
  const idx = resolvedEnv.indexOf(paseoMarker);
  if (idx > 0) return resolvedEnv.slice(0, idx);

  return resolvedEnv || os.homedir();
}

export function resolveRuntimePaths(opts = {}) {
  const env = opts.env ?? process.env;
  const realHome = resolveRealHome(opts);
  const envHome = opts.homeDir ?? os.homedir();
  const stateDir =
    (typeof env.OPENVIKING_HOOK_STATE_DIR === "string" && env.OPENVIKING_HOOK_STATE_DIR.trim()) ||
    path.join(realHome, ".cache", "openviking-agy-hooks");

  const confCandidates = [
    typeof env.OPENVIKING_CLI_CONFIG_FILE === "string" ? env.OPENVIKING_CLI_CONFIG_FILE.trim() : "",
    path.join(envHome, ".openviking", "ovcli.conf"),
    path.join(realHome, ".openviking", "ovcli.conf"),
  ].filter(Boolean);

  const policyCandidates = [
    typeof env.OPENVIKING_RECALL_POLICY_FILE === "string" ? env.OPENVIKING_RECALL_POLICY_FILE.trim() : "",
    path.join(envHome, ".gemini", "config", "openviking-recall-policy.json"),
    path.join(realHome, ".gemini", "config", "openviking-recall-policy.json"),
  ].filter(Boolean);

  return {
    realHome,
    stateDir,
    recallStatePath: path.join(stateDir, "recall_state.json"),
    sessionMapPath: path.join(stateDir, "sessions.json"),
    metricsLogPath: path.join(stateDir, "hook-metrics.jsonl"),
    confCandidates,
    policyCandidates,
  };
}

function firstExistingFile(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.statSync(p).isFile()) return p;
    } catch {
      // continue
    }
  }
  return "";
}

export function loadPolicy(runtimePaths) {
  const merged = JSON.parse(JSON.stringify(DEFAULT_POLICY));
  const p = firstExistingFile(runtimePaths.policyCandidates);
  if (!p) return merged;
  try {
    const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (data && typeof data === "object") {
      for (const section of ["recall", "machineMessages", "capture", "observability"]) {
        if (data[section] && typeof data[section] === "object" && !Array.isArray(data[section])) {
          merged[section] = { ...merged[section], ...data[section] };
        }
      }
    }
  } catch {
    // fallback to defaults
  }
  return merged;
}

function loadConf(runtimePaths) {
  const p = firstExistingFile(runtimePaths.confCandidates);
  if (!p) throw new Error("ovcli.conf not found");
  const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
  const d = JSON.parse(raw);
  return {
    baseUrl: String(d.url || "").replace(/\/+$/, ""),
    apiKey: String(d.api_key || ""),
  };
}

async function ovRequest(baseUrl, apiKey, method, reqPath, body = null, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(baseUrl + reqPath, {
      method,
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": "application/json",
      },
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const capture = reqPath.startsWith("/api/v1/sessions");
    if (!res.ok && !capture) return null;
    if (capture && method === "POST") {
      if ([400, 413, 415, 422].includes(res.status)) throw new Error("capture_rejected");
      if (res.status >= 500 || [401, 407, 408, 425, 429].includes(res.status)) {
        throw new Error("capture_service_unavailable");
      }
      if (!res.ok && res.status !== 404) throw new Error("capture_unconfirmed");
    }
    let parsed;
    try {
      parsed = await res.json();
    } catch (error) {
      if (capture && method === "POST" && error instanceof SyntaxError) throw new Error("capture_unconfirmed");
      throw error;
    }
    if (res.ok && parsed?.status === "ok" && parsed.result != null) {
      return parsed.result;
    }
    if (capture && res.status === 404 && parsed?.error?.code === "NOT_FOUND") return null;
    if (capture && method === "GET") throw new Error("capture_lookup_failed");
    if (capture) throw new Error("capture_unconfirmed");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // ignore
    }
  }
}

function atomicWriteFile(filePath, content) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore
    }
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === "object" ? err.code : "";
      if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        // Brief synchronous pause for Windows AV/handle contention
        const until = Date.now() + 15 * (attempt + 1);
        while (Date.now() < until) { /* spin */ }
        continue;
      }
      break;
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // ignore
  }
  if (lastErr) throw lastErr;
}

function readJsonSafe(filePath, strict) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    throw new Error("invalid_state");
  } catch (err) {
    if (strict && err.code !== "ENOENT") throw err;
    return {};
  }
}

function withLockedJson(filePath, mutator, strict = false) {
  ensurePrivateDir(path.dirname(filePath));
  const lockPath = `${filePath}.lock`;
  let lockFd = null;
  // Cross-platform exclusive lockfile with short stale-lock & contention retry
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      lockFd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code !== "EEXIST") break;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      const until = Date.now() + 12;
      while (Date.now() < until) { /* spin */ }
    }
  }
  if (lockFd === null) {
    throw new Error("lock_timeout");
  }
  try {
    const current = readJsonSafe(filePath, strict);
    const [nextData, result] = mutator(current);
    if (nextData !== null && nextData !== undefined) {
      atomicWriteFile(filePath, JSON.stringify(nextData));
    }
    return result;
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

function logMetric(policy, runtimePaths, rec) {
  const obs = policy?.observability || {};
  if (obs.logEnabled === false) return;
  try {
    ensurePrivateDir(runtimePaths.stateDir);
    const maxBytes = Number(obs.maxLogBytes || 262144);
    const logPath = runtimePaths.metricsLogPath;
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > maxBytes) {
      const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
      atomicWriteFile(logPath, lines.slice(-200).join("\n") + "\n");
    }
    fs.appendFileSync(logPath, JSON.stringify(rec) + "\n", { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(logPath, 0o600);
      } catch {
        // ignore
      }
    }
  } catch {
    // never break hook output on metric logging error
  }
}

// --- Paseo envelope.js authoritative message parser (native UTF-16 length framing) ---

const PASEO_MARKER_START = "\n\n<paseo-message ";
const PASEO_MARKER_RE = /^<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>$/;
const PASEO_LEGACY_RE = /^<paseo-system((?:\s+[a-z-]+="[^"<>]*")+)>\n([\s\S]*)\n<\/paseo-system>$/;
const PASEO_LEGACY_SCHED_RE = /^<paseo-system>\n([\s\S]*)\n<\/paseo-system>$/;
const PASEO_NON_HUMAN_KINDS = new Set(["agent-notification", "schedule", "change-request-update"]);

function unescapePaseoXml(value) {
  if (/[<>]|&(?!amp;|lt;|gt;|quot;|apos;)/.test(value)) return null;
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) => {
    switch (entity) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      default: return "'";
    }
  });
}

function parsePaseoAttrs(raw) {
  const attrs = new Map();
  for (const m of raw.matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)) {
    const v = unescapePaseoXml(m[2]);
    if (v === null || attrs.has(m[1])) return null;
    attrs.set(m[1], v);
  }
  return attrs;
}

export function parsePaseoMessages(text) {
  const messages = [];
  let rest = String(text || "").replace(/\n+$/, "");
  let valid = true;
  while (rest) {
    const markerStart = rest.lastIndexOf(PASEO_MARKER_START);
    if (markerStart < 0) {
      valid = false;
      break;
    }
    const m = PASEO_MARKER_RE.exec(rest.slice(markerStart + 2));
    const attrs = m ? parsePaseoAttrs(m[1]) : null;
    const lenStr = attrs?.get("length");
    const kind = attrs?.get("kind");
    const msgId = attrs?.get("message-id");
    if (!attrs || !msgId || !kind || !lenStr || !/^\d+$/.test(lenStr)) {
      valid = false;
      break;
    }
    const bodyStart = markerStart - Number(lenStr);
    if (bodyStart < 0) {
      valid = false;
      break;
    }
    messages.unshift({ kind: kind.toLowerCase(), text: rest.slice(bodyStart, markerStart) });
    rest = rest.slice(0, bodyStart);
    const prev = rest.replace(/\n+$/, "");
    if (prev === rest && rest) {
      valid = false;
      break;
    }
    rest = prev;
  }
  if (valid && messages.length > 0) return messages;

  const trimmed = String(text || "").trim();
  const sm = PASEO_LEGACY_SCHED_RE.exec(trimmed);
  if (sm) return [{ kind: "schedule", text: sm[1] }];
  if (trimmed.startsWith("<paseo-system ") && trimmed.endsWith("</paseo-system>")) {
    const parts = trimmed.split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/);
    const parsed = [];
    for (const part of parts) {
      const lm = PASEO_LEGACY_RE.exec(part);
      const attrs = lm ? parsePaseoAttrs(lm[1]) : null;
      const body = lm ? unescapePaseoXml(lm[2]) : null;
      if (!lm || !attrs || attrs.get("version") !== "1" || body === null) return null;
      let kind = String(attrs.get("kind") || "user-message").toLowerCase();
      if (kind === "agent-notification" && String(attrs.get("event") || "").toLowerCase() === "message") {
        kind = "agent-message";
      }
      parsed.push({ kind, text: body });
    }
    if (parsed.length > 0) return parsed;
  }
  return null;
}

export function classifyAndCleanInput(rawText, policy) {
  const text = String(rawText || "").trim();
  if (!text) return { kind: "empty", text: "" };

  const parsed = parsePaseoMessages(text);
  if (parsed !== null) {
    const kept = parsed
      .filter((m) => !PASEO_NON_HUMAN_KINDS.has(m.kind) && m.text.trim())
      .map((m) => m.text.trim());
    if (kept.length === 0) return { kind: "pure_machine", text: "" };
    return { kind: "human", text: kept.join("\n\n") };
  }

  const mm = policy?.machineMessages || {};
  let cleaned = text;
  for (const pat of mm.stripEnvelopePatterns || []) {
    try {
      cleaned = cleaned.replace(new RegExp(pat, "gi"), "");
    } catch {
      // ignore bad regex
    }
  }
  cleaned = cleaned.trim();
  if (!cleaned) return { kind: "pure_machine", text: "" };

  for (const pat of mm.pureSkipPatterns || []) {
    try {
      if (new RegExp(pat, "i").test(cleaned)) {
        return { kind: "pure_machine", text: "" };
      }
    } catch {
      // ignore bad regex
    }
  }
  return { kind: "human", text: cleaned };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAscii(s) {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return false;
  }
  return true;
}

export function isGenericFollowup(cleanedText, policy) {
  const rc = policy?.recall || {};
  const minChars = Number(rc.minQueryChars ?? 2);
  if (cleanedText.length < minChars) return true;
  const lowered = cleanedText.toLowerCase();

  for (const kw of rc.allowShortEntityKeywords || []) {
    const k = String(kw || "").trim().toLowerCase();
    if (!k) continue;
    if (isAscii(k)) {
      if (new RegExp(`(?<![a-z0-9_])${escapeRegex(k)}(?![a-z0-9_])`, "i").test(lowered)) {
        return false;
      }
    } else if (lowered.includes(k)) {
      return false;
    }
  }

  for (const pat of rc.genericFollowupRegexes || []) {
    try {
      if (new RegExp(pat, "i").test(cleanedText)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function normalizeUri(uri) {
  return String(uri || "").trim().replace(/\/+$/, "");
}

export function isDirectoryUri(uri) {
  const u = normalizeUri(uri);
  if (!u) return true;
  const last = u.slice(u.lastIndexOf("/") + 1);
  return !last.includes(".");
}

const COMPACTION_MARKERS = [
  Buffer.from('"CONTEXT_COMPACTION"', "ascii"),
  Buffer.from('"COMPACTION"', "ascii"),
  Buffer.from("<CONTEXT_SUMMARY>", "ascii"),
];

function countMarkersInBuffer(buf, minEndExclusive = 0) {
  let added = 0;
  for (const marker of COMPACTION_MARKERS) {
    let pos = 0;
    while (true) {
      const idx = buf.indexOf(marker, pos);
      if (idx === -1) break;
      if (idx + marker.length > minEndExclusive) added++;
      pos = idx + 1;
    }
  }
  return added;
}

function readExactly(fd, buffer, offset, length, position) {
  let got = 0;
  while (got < length) {
    const size = fs.readSync(fd, buffer, offset + got, length - got, position + got);
    if (!size) throw new Error("transcript_changed");
    got += size;
  }
}

/**
 * Incrementally counts compaction markers using raw byte offsets (safe across multi-byte UTF-8 boundaries).
 */
export function detectCompactionState(transcriptPath, prevMeta) {
  if (!transcriptPath) return { sig: "", meta: {} };
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile()) return { sig: "", meta: {} };
    const inoKey = `${st.ino}:${Math.trunc(st.birthtimeMs || 0)}`;
    const prevIno = prevMeta && typeof prevMeta === "object" ? prevMeta.inoKey : null;
    const prevSize = prevMeta && typeof prevMeta === "object" ? prevMeta.size : null;
    const prevCount = prevMeta && typeof prevMeta === "object" ? prevMeta.count : null;

    const resume = prevIno === inoKey && Number.isSafeInteger(prevSize) && prevSize >= 0 &&
      prevSize <= st.size && Number.isSafeInteger(prevCount);
    let count = resume ? prevCount : 0;
    let position = resume ? prevSize : 0;
    if (position < st.size) {
      const buffer = Buffer.allocUnsafe(Math.min(st.size, 65536));
      const fd = fs.openSync(transcriptPath, "r");
      try {
        while (position < st.size) {
          const overlap = Math.min(64, position);
          const start = position - overlap;
          const length = Math.min(buffer.length, st.size - start);
          readExactly(fd, buffer, 0, length, start);
          count += countMarkersInBuffer(buffer.subarray(0, length), overlap);
          position = start + length;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    const meta = { inoKey, size: st.size, count };
    return { sig: `${inoKey}:${count}`, meta };
  } catch {
    return { sig: "", meta: {} };
  }
}

function xmlEscapeAttr(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function sliceUtf16Safe(str, maxUnits) {
  const s = String(str || "");
  if (maxUnits <= 0) return "";
  if (s.length <= maxUnits) return s;
  let end = maxUnits;
  // Avoid splitting a UTF-16 surrogate pair
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

export function sanitizeMemoryBody(text) {
  return String(text || "")
    .replace(/<\/\s*memory\b/gi, "&lt;/memory")
    .replace(/<\/\s*user-profile\b/gi, "&lt;/user-profile")
    .replace(/<\/\s*openviking-context\b/gi, "&lt;/openviking-context");
}

export function renderEntry(entry) {
  const uri = xmlEscapeAttr(entry?.uri || "");
  const cat = xmlEscapeAttr(entry?.category || entry?.type || "memory");
  const scoreVal = typeof entry?.score === "number" && Number.isFinite(entry.score) ? entry.score.toFixed(2) : "0.00";
  const detail = xmlEscapeAttr(entry?.detail || "overview");
  const text = sanitizeMemoryBody(String(entry?.text || "").trim());
  return `<memory uri="${uri}" type="${cat}" score="${scoreVal}" detail="${detail}">\n${text}\n</memory>`;
}

export function buildContextBlock(entries, seenMap, nowSec, ttlSec, policy) {
  const rc = policy?.recall || {};
  const skipDir = rc.skipDirectoryEntries !== false;
  const skipEmpty = rc.skipEmptyUriEntries !== false;
  const maxChars = Number(rc.maxInjectChars || 3500);

  const header = "<openviking-context>\n";
  const footer = "\n</openviking-context>";
  const budget = Math.max(200, maxChars - header.length - footer.length);

  const keptBlocks = [];
  const injectedKeys = [];
  let used = 0;
  const stats = {
    raw: Array.isArray(entries) ? entries.length : 0,
    skipped_dir: 0,
    skipped_empty: 0,
    skipped_dup: 0,
    skipped_budget: 0,
  };

  for (const entry of entries || []) {
    if (!entry || typeof entry !== "object") continue;
    const uri = normalizeUri(entry.uri);
    const detail = String(entry.detail || "").trim();
    const text = String(entry.text || "").trim();

    if (skipEmpty && (detail === "uri" || !text)) {
      stats.skipped_empty++;
      continue;
    }
    if (skipDir && isDirectoryUri(uri)) {
      stats.skipped_dir++;
      continue;
    }

    const contentHash = crypto.createHash("sha1").update(text, "utf8").digest("hex").slice(0, 16);
    const dedupeKey = `${uri}|${detail}|${contentHash}`;
    const prevTs = seenMap[dedupeKey];
    if (typeof prevTs === "number" && nowSec - prevTs < ttlSec) {
      stats.skipped_dup++;
      continue;
    }

    let block = renderEntry(entry);
    const sepLen = keptBlocks.length > 0 ? 1 : 0;
    if (used + sepLen + block.length > budget) {
      if (keptBlocks.length === 0) {
        const sanitized = sanitizeMemoryBody(text);
        const overhead = block.length - sanitized.length + 3;
        const allow = Math.max(80, budget - overhead);
        const trimmed = sliceUtf16Safe(sanitized, allow).trimEnd() + "...";
        block = renderEntry({ ...entry, text: trimmed });
        keptBlocks.push(block);
        injectedKeys.push(dedupeKey);
        used = block.length;
      } else {
        stats.skipped_budget++;
        continue;
      }
    } else {
      keptBlocks.push(block);
      injectedKeys.push(dedupeKey);
      used += sepLen + block.length;
    }
  }

  if (keptBlocks.length === 0) {
    return { msg: "", injectedKeys: [], stats };
  }
  return { msg: header + keptBlocks.join("\n") + footer, injectedKeys, stats };
}

const CAPTURE_WINDOW = 1024 * 1024;
const CAPTURE_CHUNK = 16384;
const MAX_CAPTURE_ROW = 32 * 1024 * 1024;
const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");
const fileIdentity = (stat) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const transcriptDecoder = new TextDecoder("utf-8", { fatal: true });

function finalAnswer(row) {
  if (row?.type !== "PLANNER_RESPONSE" || row.source !== "MODEL" || row.tool_calls?.length ||
      (row.status && row.status !== "DONE") || typeof row.content !== "string") return "";
  return row.content.trim();
}

function readStopWindow(transcriptPath, expectedUser) {
  if (!transcriptPath) return null;
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const buffer = Buffer.allocUnsafe(Math.min(CAPTURE_WINDOW, stat.size));
    const base = stat.size - buffer.length;
    let end = buffer.length;
    let contentEnd = end;
    let tail;
    for (let offset = end; offset > 0;) {
      const length = Math.min(offset, CAPTURE_CHUNK);
      let cursor = Math.min(offset, end);
      offset -= length;
      readExactly(fd, buffer, offset, length, base + offset);
      while (contentEnd > offset && [9, 10, 13, 32].includes(buffer[contentEnd - 1])) contentEnd--;
      while (cursor > offset) {
        const newline = buffer.subarray(offset, cursor).lastIndexOf(10);
        if (newline < 0 && (offset || base)) break;
        const start = offset + newline + 1;
        const line = buffer.subarray(start, end);
        end = start - 1;
        cursor = end;
        if (!line.length) continue;
        let row;
        try {
          const text = transcriptDecoder.decode(line).trim();
          if (!text) continue;
          row = JSON.parse(text);
        } catch {
          tail = null;
          continue;
        }
        if (tail === undefined) tail = row;
        if (expectedUser === undefined) return { answer: finalAnswer(tail) };
        if (row?.type !== "USER_INPUT") continue;
        if (typeof row.content !== "string" || row.content.trim() !== expectedUser.trim()) return null;
        return {
          file: fileIdentity(stat), start: base + start, end: stat.size,
          contentEnd: base + contentEnd,
          prefix: digest(buffer.subarray(start)), answer: finalAnswer(tail),
        };
      }
    }
    if (expectedUser !== undefined && base > 0) {
      if (!contentEnd) return null;
      const spansWindow = buffer.lastIndexOf(10, contentEnd - 1) < 0;
      let rowHash;
      if (spansWindow) {
        const row = readPinnedRows(fd, base, buffer.subarray(0, contentEnd)).next().value;
        if (!row) return null;
        rowHash = digest(row);
      }
      return {
        file: fileIdentity(stat), end: stat.size, tailHash: digest(buffer),
        contentEnd: base + contentEnd,
        ...(spansWindow ? { rowHash, changedAt: stat.ctimeMs } : {}),
        rawUserHash: digest(expectedUser.trim()), answer: "",
      };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function readCaptureBytes(handle, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  for (let cursor = 0; cursor < length;) {
    const { bytesRead } = await handle.read(buffer, cursor, length - cursor, offset + cursor);
    if (!bytesRead) throw new Error("transcript_changed");
    cursor += bytesRead;
  }
  return buffer;
}

function* readPinnedRows(fd, end, suffix) {
  let pieces = suffix ? [suffix] : [];
  let size = suffix?.length ?? 0;
  for (let offset = end; offset > 0;) {
    const length = Math.min(offset, 4 * CAPTURE_CHUNK);
    offset -= length;
    const buffer = Buffer.allocUnsafe(length);
    readExactly(fd, buffer, 0, length, offset);
    let right = length;
    while (right > 0) {
      const newline = buffer.lastIndexOf(10, right - 1);
      const part = buffer.subarray(newline + 1, right);
      size += part.length;
      if (size > MAX_CAPTURE_ROW) throw new Error("capture_row_limit");
      pieces.push(part);
      if (newline < 0 && offset > 0) break;
      const text = transcriptDecoder.decode(Buffer.concat(pieces.reverse(), size)).trim();
      pieces = [];
      size = 0;
      if (text) yield text;
      right = newline;
    }
  }
}

async function verifyLongAnswer(transcriptPath, { changedAt, ...window }) {
  const handle = await fs.promises.open(transcriptPath, "r");
  try {
    const stat = await handle.stat();
    if (fileIdentity(stat) !== window.file || stat.size < window.end) return null;
    if (stat.size === window.end && stat.ctimeMs === changedAt) return window;
    if (stat.size > window.end && window.contentEnd === window.end) {
      const separator = await readCaptureBytes(handle, window.end, 1);
      if (![10, 13].includes(separator[0])) return null;
    }
    const verified = readPinnedRows(handle.fd, window.end).next().value;
    return verified && digest(verified) === window.rowHash ? window : null;
  } finally {
    await handle.close();
  }
}

async function recoverLongPair(handle, job, policy) {
  const tail = await readCaptureBytes(handle, job.end - CAPTURE_WINDOW, CAPTURE_WINDOW);
  if (digest(tail) !== job.tailHash) return null;
  let assistant;
  for (const text of readPinnedRows(handle.fd, job.end)) {
    if (assistant === undefined && job.rowHash && digest(text) !== job.rowHash) return null;
    const row = JSON.parse(text);
    assistant ??= finalAnswer(row);
    if (!assistant) return null;
    if (row.type !== "USER_INPUT") continue;
    if (typeof row.content !== "string" || digest(row.content.trim()) !== job.rawUserHash) return null;
    const raw = row.content.trim();
    const user = sliceUtf16Safe(policy.capture.stripEnvelopes === false ? raw : classifyAndCleanInput(raw, policy).text, 4000);
    if (digest(user) !== job.userHash || (job.answerHash && digest(assistant) !== job.answerHash)) return null;
    job.answerHash = digest(assistant);
    return { user, assistant };
  }
  return null;
}

export function extractLastAssistantText(transcriptPath) {
  try {
    return readStopWindow(transcriptPath)?.answer || "";
  } catch {
    return "";
  }
}

async function handleSessionStart(payload, policy, runtimePaths) {
  const t0 = performance.now();
  const { baseUrl, apiKey } = loadConf(runtimePaths);
  const q = new URLSearchParams({ uri: "viking://~/memories/profile.md" }).toString();
  const profile = await ovRequest(baseUrl, apiKey, "GET", `/api/v1/content/read?${q}`, null, 1500);
  if (typeof profile === "string" && profile.trim()) {
    const text = sliceUtf16Safe(sanitizeMemoryBody(profile).trim(), 3500);
    const msg =
      "<openviking-context>\n" +
      '<user-profile uri="viking://~/memories/profile.md">\n' +
      `${text}\n` +
      "</user-profile>\n" +
      "</openviking-context>";
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: "SessionStart",
      conv: String(payload?.conversationId || "").slice(0, 8),
      decision: "inject",
      chars: msg.length,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return { injectSteps: [{ systemMessage: { systemMessage: msg } }] };
  }
  return {};
}

async function handlePreInvocation(payload, policy, runtimePaths) {
  const t0 = performance.now();
  const convId = String(payload?.conversationId || "default");
  if ((payload?.invocationNum ?? 0) !== 0) return {};

  const rawInput = String(payload?.lastUserInput || "");
  const { kind, text: cleaned } = classifyAndCleanInput(rawInput, policy);
  if (kind !== "human") {
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: "PreInvocation",
      conv: convId.slice(0, 8),
      decision: "skip",
      reason: kind,
      qlen: rawInput.length,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return {};
  }

  if (isGenericFollowup(cleaned, policy)) {
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: "PreInvocation",
      conv: convId.slice(0, 8),
      decision: "skip",
      reason: "generic_followup",
      qlen: cleaned.length,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return {};
  }

  const rc = policy.recall || {};
  const ttlSec = Number(rc.dedupeTtlSeconds || 86400);
  const nowSec = Math.floor(Date.now() / 1000);
  const transcriptPath = String(payload?.transcriptPath || "");

  const [prevSig, prevMeta, rawSeen] = withLockedJson(runtimePaths.recallStatePath, (state) => {
    const convs = state.convs && typeof state.convs === "object" ? state.convs : {};
    const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
    return [
      null,
      [
        String(c.compaction_sig || ""),
        c.compaction_meta && typeof c.compaction_meta === "object" ? c.compaction_meta : {},
        c.seen && typeof c.seen === "object" ? c.seen : {},
      ],
    ];
  });

  const { sig: compactionSig, meta: compactionMeta } = detectCompactionState(transcriptPath, prevMeta);
  const seenMap = {};
  if (!(compactionSig && prevSig && compactionSig !== prevSig)) {
    for (const [k, v] of Object.entries(rawSeen)) {
      if (typeof v === "number" && nowSec - v < ttlSec) seenMap[k] = v;
    }
  }

  const { baseUrl, apiKey } = loadConf(runtimePaths);
  const searchBody = {
    query: cleaned.slice(0, 2000),
    mode: "context",
    limit: Number(rc.limit || 5),
    query_expansion: String(rc.queryExpansion || "off"),
  };
  if (rc.detail && typeof rc.detail === "object" && Object.keys(rc.detail).length > 0) {
    searchBody.detail = rc.detail;
  }

  const res = await ovRequest(baseUrl, apiKey, "POST", "/api/v1/search/search", searchBody, 1800);
  const entries = res && Array.isArray(res.entries) ? res.entries : [];
  if (entries.length === 0) {
    logMetric(policy, runtimePaths, {
      ts: nowSec,
      event: "PreInvocation",
      conv: convId.slice(0, 8),
      decision: "skip",
      reason: "no_entries",
      qlen: cleaned.length,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return {};
  }

  const { msg, injectedKeys, stats } = buildContextBlock(entries, seenMap, nowSec, ttlSec, policy);

  withLockedJson(runtimePaths.recallStatePath, (state) => {
    const prevConvs = state.convs && typeof state.convs === "object" ? state.convs : {};
    const convs = {};
    for (const [cid, cv] of Object.entries(prevConvs)) {
      if (cv && typeof cv === "object" && nowSec - Number(cv.ts || 0) < 604800) {
        convs[cid] = cv;
      }
    }
    const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
    const cPrevSig = String(c.compaction_sig || "");
    const nextSeen = {};
    if (!(compactionSig && cPrevSig && compactionSig !== cPrevSig)) {
      const existing = c.seen && typeof c.seen === "object" ? c.seen : {};
      for (const [k, v] of Object.entries(existing)) {
        if (typeof v === "number" && nowSec - v < ttlSec) nextSeen[k] = v;
      }
    }
    for (const k of injectedKeys) nextSeen[k] = nowSec;
    convs[convId] = {
      seen: nextSeen,
      compaction_sig: compactionSig || cPrevSig,
      compaction_meta:
        Object.keys(compactionMeta).length > 0
          ? compactionMeta
          : c.compaction_meta && typeof c.compaction_meta === "object"
            ? c.compaction_meta
            : {},
      ts: nowSec,
    };
    return [{ version: 2, convs }, null];
  });

  if (!msg) {
    logMetric(policy, runtimePaths, {
      ts: nowSec,
      event: "PreInvocation",
      conv: convId.slice(0, 8),
      decision: "skip",
      reason: "all_filtered",
      qlen: cleaned.length,
      ...stats,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return {};
  }

  logMetric(policy, runtimePaths, {
    ts: nowSec,
    event: "PreInvocation",
    conv: convId.slice(0, 8),
    decision: "inject",
    qlen: cleaned.length,
    kept: injectedKeys.length,
    chars: msg.length,
    ...stats,
    ms: Number((performance.now() - t0).toFixed(1)),
  });
  return {
    injectSteps: [{ systemMessage: { systemMessage: msg } }],
    terminationBehavior: "",
  };
}

function updateCapture(runtimePaths, convId, change) {
  return withLockedJson(runtimePaths.sessionMapPath, (sessions) => {
    const now = Math.floor(Date.now() / 1000);
    const entry = Object.hasOwn(sessions, convId) ? sessions[convId] : {};
    entry.queue ??= [];
    entry.done ??= {};
    entry.ts = now;
    const result = change(entry, sessions);
    if (result === false) return [null, false];
    return [{ ...sessions, [convId]: entry }, result];
  }, true);
}

export async function enqueueCapture(convId, rawUser, user, transcriptPath, runtimePaths) {
  let snapshot;
  try {
    snapshot = readStopWindow(transcriptPath, rawUser);
    if (snapshot?.rowHash) snapshot = await verifyLongAnswer(transcriptPath, snapshot);
  } catch {
    snapshot = null;
  }
  return updateCapture(runtimePaths, convId, (entry, sessions) => {
    const userHash = digest(user);
    const expiry = entry.ts - 2592000;
    for (const [key, other] of Object.entries(sessions)) {
      if (other?.ts < expiry && !other.queue?.length && !other.owner) delete sessions[key];
    }
    for (const history of [entry.done, entry.unresolved ?? {}, entry.deferred ?? {}]) {
      for (const [key, record] of Object.entries(history)) {
        if ((record?.ts ?? record) < expiry) delete history[key];
      }
    }
    if (!snapshot) {
      entry.unresolved ??= {};
      entry.unresolved[userHash] = entry.ts;
      return null;
    }
    if (entry.unresolved) delete entry.unresolved[userHash];
    const { answer, ...window } = snapshot;
    const rawHash = digest(rawUser.trim());
    const captureId = boundary => digest(JSON.stringify([convId, window.file, boundary, rawHash]));
    const id = captureId(answer || window.tailHash ? `end:${window.contentEnd}` : window.start);
    const legacy = captureId(window.start ?? `end:${window.end}`);
    if (entry.done[id] || entry.deferred?.[id] || entry.done[legacy] || entry.deferred?.[legacy]) return false;
    const queued = entry.queue.find(item => item.id === id || item.id === legacy);
    if (queued) return { id: queued.id, user, assistant: answer };
    entry.queue.push({ ...window, id, path: path.resolve(transcriptPath), userHash,
      answerHash: answer ? digest(answer) : null });
    return { id, user, assistant: answer };
  });
}

async function recoverPair(job, policy) {
  const handle = await fs.promises.open(job.path, "r");
  try {
    const stat = await handle.stat();
    if (fileIdentity(stat) !== job.file || stat.size < job.end) return null;
    if (job.tailHash) return await recoverLongPair(handle, job, policy);
    const length = Math.min(CAPTURE_WINDOW, (job.answerHash ? job.end : stat.size) - job.start);
    const bytes = await readCaptureBytes(handle, job.start, length);
    if (digest(bytes.subarray(0, job.end - job.start)) !== job.prefix) return null;
    let user;
    let last;
    let end;
    for (let offset = 0; offset < length;) {
      const newline = bytes.indexOf(10, offset);
      const text = transcriptDecoder.decode(bytes.subarray(offset, newline < 0 ? length : newline)).trim();
      offset = newline < 0 ? length : newline + 1;
      if (!text) continue;
      const row = JSON.parse(text);
      if (row.type === "USER_INPUT") {
        if (user !== undefined) break;
        const raw = row.content.trim();
        user = sliceUtf16Safe(policy.capture.stripEnvelopes === false ? raw : classifyAndCleanInput(raw, policy).text, 4000);
      }
      last = row;
      end = offset;
    }
    const assistant = finalAnswer(last);
    if (!user || digest(user) !== job.userHash || !assistant || (job.answerHash && digest(assistant) !== job.answerHash)) return null;
    if (!job.answerHash) {
      if (job.start + end < job.end) return null;
      job.end = job.start + end;
      job.prefix = digest(bytes.subarray(0, end));
      job.answerHash = digest(assistant);
    }
    return { user, assistant };
  } finally {
    await handle.close();
  }
}

function ownerAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
}

async function submitCapture(entry, job, readPair, request, checkpoint) {
  let pair;
  while (true) {
    const role = !entry.ov_session_id ? "create" : job.userAccepted ? "assistant" : "user";
    const creating = role === "create";
    const sessionId = entry.ov_session_id || job.id;
    const sessionPath = `/api/v1/sessions/${encodeURIComponent(sessionId)}`;
    if (job.missingSession === sessionId) {
      const detail = await request("GET", sessionPath);
      delete job.missingSession;
      if (detail !== null) throw new Error("capture_unconfirmed");
      if (role !== "user" || job.replacedSession) throw new Error("capture_session_expired");
      job.replacedSession = sessionId;
      delete entry.ov_session_id;
      delete job.sending;
      checkpoint();
      continue;
    }
    if (job.sending) {
      if (job.sending !== role) throw new Error("capture_stage_mismatch");
      const remote = await request("GET", creating ? sessionPath : `${sessionPath}/context`);
      const messages = remote?.messages;
      const confirmed = creating ? remote?.session_id === sessionId : Array.isArray(messages) &&
        messages.some((message) => message.turn_id === job.id && message.role === role);
      if (!confirmed) {
        if (creating) {
          if (remote !== null) throw new Error("capture_unconfirmed");
        } else {
          const detail = await request("GET", sessionPath);
          if (remote === null && detail === null) throw new Error("capture_session_expired");
          if (detail?.session_id !== sessionId || !Array.isArray(messages) ||
              detail.total_message_count !== messages.length || detail.message_count !== messages.length ||
              remote.stats?.totalArchives !== 0 || messages.some(message => !message?.turn_id)) {
            throw new Error("capture_unconfirmed");
          }
        }
        delete job.sending;
        checkpoint();
        continue;
      }
      if (creating) entry.ov_session_id = sessionId;
    } else {
      pair ??= await readPair();
      if (!pair) throw new Error("capture_pending_transcript");
      job.sending = role;
      checkpoint();
      const result = creating
        ? await request("POST", "/api/v1/sessions", { session_id: sessionId })
        : await request("POST", `${sessionPath}/messages`, { role, content: pair[role], turn_id: job.id });
      if (creating) {
        if (typeof result?.session_id !== "string" || !result.session_id) throw new Error("capture_unconfirmed");
        entry.ov_session_id = result.session_id;
      } else if (result === null) {
        job.missingSession = sessionId;
        checkpoint();
        continue;
      }
    }
    delete job.sending;
    delete job.attempts;
    if (role === "assistant") return;
    if (role === "user") job.userAccepted = true;
    checkpoint();
  }
}

async function runCaptureWorker(convId, snapshot, runtimePaths) {
  const policy = loadPolicy(runtimePaths);
  const update = (change) => updateCapture(runtimePaths, convId, change);
  const owner = { pid: process.pid, token: crypto.randomUUID() };
  let claimed = false;
  try {
    const { baseUrl, apiKey } = loadConf(runtimePaths);
    const request = (method, url, body) => ovRequest(baseUrl, apiKey, method, url, body, 5000);
    while (true) {
      const entry = update((current) => {
        if (!current.queue.length || ownerAlive(current.owner?.pid)) return false;
        current.owner = owner;
        return current;
      });
      if (!entry) return;
      claimed = true;
      const job = entry.queue[0];
      const checkpoint = (complete = false) => update((current) => {
        if (current.owner?.token !== owner.token || current.queue[0]?.id !== job.id) throw new Error("capture_ownership_lost");
        current.ov_session_id = entry.ov_session_id;
        current.queue[0] = job;
        if (complete) {
          current.done[job.id] = current.ts;
          current.queue.shift();
          delete current.owner;
        }
      });
      const readPair = async () => {
        if (snapshot?.id === job.id && digest(snapshot.user) === job.userHash &&
            digest(snapshot.assistant) === job.answerHash) return snapshot;
        try {
          return await recoverPair(job, policy);
        } catch {
          return null;
        }
      };
      try {
        await submitCapture(entry, job, readPair, request, checkpoint);
        checkpoint(true);
      } catch (error) {
        const reason = {
          capture_pending_transcript: "transcript",
          capture_rejected: "rejected",
          capture_unconfirmed: "unconfirmed",
          capture_session_expired: "expired",
        }[error?.message];
        if (!reason) throw error;
        job.attempts = (job.attempts ?? 0) + 1;
        const pending = update(current => {
          if (current.owner?.token !== owner.token || current.queue[0]?.id !== job.id) throw new Error("capture_ownership_lost");
          delete current.owner;
          if (current.queue.length === 1 && (reason === "transcript" || reason === "unconfirmed") && job.attempts < 3) {
            current.queue[0] = job;
            return true;
          }
          current.deferred ??= {};
          current.deferred[job.id] = { ...job, reason, ts: current.ts, sessionId: entry.ov_session_id };
          if (reason === "expired") delete current.ov_session_id;
          current.queue.shift();
        });
        claimed = false;
        if (pending) throw error;
        logMetric(policy, runtimePaths, {
          ts: Math.floor(Date.now() / 1000), event: "CaptureWorker", conv: convId.slice(0, 8),
          decision: "deferred", reason,
        });
      }
      claimed = false;
    }
  } catch (err) {
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: "CaptureWorker",
      conv: convId.slice(0, 8),
      decision: "error",
      err: /^capture_[a-z_]+$/.test(err?.message) ? err.message : err?.name || "Error",
    });
  } finally {
    if (claimed) update((entry) => {
      if (entry.owner?.token !== owner.token) return false;
      delete entry.owner;
    });
  }
}

async function handleStop(payload, policy, runtimePaths) {
  if (payload?.terminationReason === "NO_TOOL_CALL") {
    const rawUser = String(payload?.lastUserInput || "");
    const convId = String(payload?.conversationId || "").trim();
    const transcriptPath = String(payload?.transcriptPath || "").trim();
    const cap = policy.capture || {};
    const minChars = Number(cap.minUserChars ?? 4);

    const { kind, text: cleaned } = classifyAndCleanInput(rawUser, policy);
    if (cap.skipPureMachine !== false && kind !== "human") {
      logMetric(policy, runtimePaths, {
        ts: Math.floor(Date.now() / 1000),
        event: "Stop",
        conv: convId.slice(0, 8),
        decision: "skip_capture",
        reason: kind,
      });
      return { decision: "" };
    }

    const userToStore = cap.stripEnvelopes !== false ? cleaned : rawUser.trim();
    if (convId && userToStore.length >= minChars) {
      try {
        const snapshot = await enqueueCapture(convId, rawUser, sliceUtf16Safe(userToStore, 4000), transcriptPath, runtimePaths);
        if (!snapshot) {
          logMetric(policy, runtimePaths, {
            ts: Math.floor(Date.now() / 1000), event: "Stop", conv: convId.slice(0, 8),
            decision: snapshot === false ? "duplicate" : "pending_transcript",
          });
          return { decision: "" };
        }
        const child = spawn(
          process.execPath,
          [...(inlineEntry ? [...process.execArgv, "--"] : []), scriptFile, "--capture-worker", convId],
          {
            detached: true,
            windowsHide: true,
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        // Pass user text via stdin pipe rather than argv so it is not exposed in process listings
        const failed = (err) => logMetric(policy, runtimePaths, {
          ts: Math.floor(Date.now() / 1000), event: "Stop", conv: convId.slice(0, 8),
          decision: "error", err: err.name,
        });
        child.on("error", failed);
        child.stdin.on("error", failed);
        child.stdin.end(JSON.stringify(snapshot));
        child.unref();
        logMetric(policy, runtimePaths, {
          ts: Math.floor(Date.now() / 1000),
          event: "Stop",
          conv: convId.slice(0, 8),
          decision: "capture_spawned",
          qlen: userToStore.length,
        });
      } catch (err) {
        logMetric(policy, runtimePaths, {
          ts: Math.floor(Date.now() / 1000),
          event: "Stop",
          conv: convId.slice(0, 8),
          decision: "error",
          err: err?.name || "Error",
        });
      }
    }
  }
  return { decision: "" };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const runtimePaths = resolveRuntimePaths();
  if (process.argv[2] === "--capture-worker") {
    const convId = process.argv[3] || "";
    const raw = await readStdin();
    if (convId && process.argv[4]) {
      await enqueueCapture(convId, raw, raw, "", runtimePaths);
      return;
    }
    if (convId) await runCaptureWorker(convId, raw ? JSON.parse(raw) : null, runtimePaths);
    return;
  }

  const policy = loadPolicy(runtimePaths);
  let event = process.argv[2] || "";
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }
  if (!event) event = String(payload?.hookEventName || "");

  let out = event === "Stop" ? { decision: "" } : {};
  try {
    if (event === "SessionStart") {
      out = await handleSessionStart(payload, policy, runtimePaths);
    } else if (event === "PreInvocation") {
      out = await handlePreInvocation(payload, policy, runtimePaths);
    } else if (event === "Stop") {
      out = await handleStop(payload, policy, runtimePaths);
    }
  } catch (err) {
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: event || "unknown",
      conv: String(payload?.conversationId || "").slice(0, 8),
      decision: "error",
      err: err?.name || "Error",
    });
    out = event === "Stop" ? { decision: "" } : {};
  }

  process.stdout.write(JSON.stringify(out) + "\n");
}

const isMain = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(scriptFile);
  } catch {
    return false;
  }
})();

if (isMain) {
  await main();
}
