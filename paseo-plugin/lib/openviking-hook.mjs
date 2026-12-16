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
      "<system-reminder\\b[^>]*>[\\s\\S]*?</system-reminder>",
      "<agent-response>[\\s\\S]*?</agent-response>",
      "^\\s*【进度提醒\\s*[·・]\\s*来自\\s*Harness\\s*的自动提醒，不是用户的新指令】\\r?\\n[\\s\\S]*?不要停在这里，也不要等用户确认。(?:\\r?\\n|$)",
      "^\\s*【進度提醒\\s*[·・]\\s*來自\\s*Harness\\s*的自動提醒，不是使用者的新指令】\\r?\\n[\\s\\S]*?不要停在這裡，也不要等使用者確認。(?:\\r?\\n|$)",
      "^\\s*\\[Progress nudge — automated Harness reminder, not a new user instruction\\]\\r?\\n[\\s\\S]*?do not wait for the user to confirm\\.(?:\\r?\\n|$)",
      "^\\s*【进度提醒续\\s*[·・]\\s*来自\\s*Harness\\s*的自动提醒，不是用户的新指令】\\r?\\n[\\s\\S]*?不要停下来等用户确认。(?:\\r?\\n|$)",
      "^\\s*【進度提醒續\\s*[·・]\\s*來自\\s*Harness\\s*的自動提醒，不是使用者的新指令】\\r?\\n[\\s\\S]*?不要停下來等使用者確認。(?:\\r?\\n|$)",
      "^\\s*\\[Progress nudge, continued — automated Harness reminder, not a new user instruction\\]\\r?\\n[\\s\\S]*?do not wait for the user to confirm\\.(?:\\r?\\n|$)",
      "^\\s*[（(]过程纪律提醒[）)][^\\r\\n]*(?:连续\\s*\\d+\\s*轮|只调用工具|同步进展|进度汇报)[^\\r\\n]*(?:\\r?\\n|$)",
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

async function ovRequest(baseUrl, apiKey, method, reqPath, body = null, timeoutMs = 1500, strictOk = false) {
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
    if (!res.ok && !capture) {
      if (strictOk) throw new Error(`ov_http_${res.status}`);
      return null;
    }
    if (capture && method === "POST") {
      if ([400, 409, 413, 415, 422].includes(res.status)) throw new Error("capture_rejected");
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
    if (strictOk) throw new Error("ov_invalid_response");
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
const PASEO_NON_HUMAN_KINDS = new Set([
  "agent-notification",
  "agent-message",
  "schedule",
  "change-request-update",
]);

export function isDelegatedSubagentEnv(env = process.env) {
  if (!env || typeof env !== "object") return false;
  if (env.OPENVIKING_ALLOW_SUBAGENT === "1" || env.OPENVIKING_ALLOW_SUBAGENT === "true") {
    return false;
  }
  const convId = typeof env.ANTIGRAVITY_CONVERSATION_ID === "string" ? env.ANTIGRAVITY_CONVERSATION_ID.trim() : "";
  const rootId = typeof env.ANTIGRAVITY_ROOT_CONVERSATION_ID === "string" ? env.ANTIGRAVITY_ROOT_CONVERSATION_ID.trim() : "";
  return Boolean(convId && rootId && convId !== rootId);
}

export function extractTranscriptUserContent(raw) {
  const s = String(raw || "");
  if (!s.trim()) return "";
  if (s.trimStart().startsWith("<USER_REQUEST>")) {
    const openIdx = s.indexOf("<USER_REQUEST>");
    let start = openIdx + "<USER_REQUEST>".length;
    if (s.startsWith("\r\n", start)) start += 2;
    else if (s[start] === "\n") start += 1;
    let end = s.lastIndexOf("</USER_REQUEST>");
    if (end >= start) {
      if (end >= start + 2 && s.slice(end - 2, end) === "\r\n") end -= 2;
      else if (end >= start + 1 && s[end - 1] === "\n") end -= 1;
      return s.slice(start, end);
    }
  }
  return s;
}

function userContentMatches(transcriptContent, expectedUser) {
  if (typeof transcriptContent !== "string" || typeof expectedUser !== "string") return false;
  const extracted = extractTranscriptUserContent(transcriptContent);
  return extracted === expectedUser || extracted.trim() === expectedUser.trim();
}

const BARE_AGENT_DONE_RE =
  /^\s*Agent\s+([0-9a-f-]{8,36})\s*(?:\([^\r\n]*\))?\s+(?:finished|closed|failed|errored|cancelled)\b/i;

const TERMINAL_AGENT_EVENTS = new Set(["finished", "closed", "failed", "errored", "cancelled"]);
const PASS_THROUGH_PASEO_KINDS = new Set(["agent-notification", "agent-message"]);

export function isPassThroughMachineNotification(rawText) {
  const raw = String(rawText || "");
  if (!raw.trim()) return false;
  const parsed = parsePaseoMessages(raw) || (raw !== raw.trim() ? parsePaseoMessages(raw.trim()) : null);
  if (parsed !== null) {
    return parsed.length > 0 && parsed.every((m) => PASS_THROUGH_PASEO_KINDS.has(m.kind));
  }
  return BARE_AGENT_DONE_RE.test(raw.trim());
}

export function parseAgentLifecycleNotification(rawText) {
  const raw = String(rawText || "");
  if (!raw.trim()) return null;
  const parsed = parsePaseoMessages(raw) || (raw !== raw.trim() ? parsePaseoMessages(raw.trim()) : null);
  if (parsed !== null) {
    if (!parsed.length || !parsed.every((m) => PASS_THROUGH_PASEO_KINDS.has(m.kind))) return null;
    const agentIds = [];
    let hasUnknownSource = false;
    for (const m of parsed) {
      if (m.kind !== "agent-notification") continue;
      const ev = String(m.event || "").toLowerCase();
      const bare = BARE_AGENT_DONE_RE.exec(String(m.text || "").trim());
      if (ev && !TERMINAL_AGENT_EVENTS.has(ev)) continue;
      if (!ev && !bare) continue;
      const aid = (m.sourceAgentId && m.sourceAgentId.trim()) || (bare && bare[1]) || "";
      if (aid) agentIds.push(aid);
      else hasUnknownSource = true;
    }
    if (!agentIds.length && !hasUnknownSource) return null;
    return { isTerminal: true, agentIds, hasUnknownSource };
  }
  const bare = BARE_AGENT_DONE_RE.exec(raw.trim());
  if (bare) return { isTerminal: true, agentIds: [bare[1]], hasUnknownSource: false };
  return null;
}

export function isAgentLifecycleNotification(rawText) {
  return Boolean(parseAgentLifecycleNotification(rawText)?.isTerminal);
}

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
  let rest = String(text || "").replace(/(?:\r?\n)+$/, "");
  let valid = true;
  while (rest) {
    const tagPos = rest.lastIndexOf("<paseo-message ");
    if (tagPos < 2) {
      valid = false;
      break;
    }
    let sepLen = 0;
    if (tagPos >= 4 && rest.slice(tagPos - 4, tagPos) === "\r\n\r\n") sepLen = 4;
    else if (rest.slice(tagPos - 2, tagPos) === "\n\n") sepLen = 2;
    else {
      valid = false;
      break;
    }
    const markerStart = tagPos - sepLen;
    const m = PASEO_MARKER_RE.exec(rest.slice(tagPos));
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
    messages.unshift({
      kind: kind.toLowerCase(),
      text: rest.slice(bodyStart, markerStart),
      event: String(attrs.get("event") || "").toLowerCase(),
      sourceAgentId: String(attrs.get("source-agent-id") || ""),
    });
    rest = rest.slice(0, bodyStart);
    const prev = rest.replace(/(?:\r?\n)+$/, "");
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
      parsed.push({
        kind,
        text: body,
        event: String(attrs.get("event") || "").toLowerCase(),
        sourceAgentId: String(attrs.get("source-agent-id") || ""),
      });
    }
    if (parsed.length > 0) return parsed;
  }
  return null;
}

function cleanHumanFragment(fragment, policy) {
  const mm = policy?.machineMessages || {};
  let cleaned = String(fragment || "");
  for (const pat of mm.stripEnvelopePatterns || []) {
    try {
      cleaned = cleaned.replace(new RegExp(pat, "gim"), "");
    } catch {
      // ignore bad regex
    }
  }
  cleaned = cleaned.trim();
  if (!cleaned) return "";
  for (const pat of mm.pureSkipPatterns || []) {
    try {
      if (new RegExp(pat, "i").test(cleaned)) return "";
    } catch {
      // ignore bad regex
    }
  }
  return cleaned;
}

export function classifyAndCleanInput(rawText, policy) {
  const raw = String(rawText || "");
  if (!raw.trim()) return { kind: "empty", text: "" };

  // Parse Paseo length-framed batches on raw text first so leading spaces in the
  // body never shift the UTF-16 length offset; fallback to trimmed for legacy XML.
  const parsed = parsePaseoMessages(raw) || (raw !== raw.trim() ? parsePaseoMessages(raw.trim()) : null);
  if (parsed !== null) {
    const kept = [];
    for (const m of parsed) {
      if (PASEO_NON_HUMAN_KINDS.has(m.kind)) continue;
      const cleaned = cleanHumanFragment(m.text, policy);
      if (cleaned) kept.push(cleaned);
    }
    if (kept.length === 0) return { kind: "pure_machine", text: "" };
    return { kind: "human", text: kept.join("\n\n") };
  }

  const cleaned = cleanHumanFragment(raw, policy);
  if (!cleaned) return { kind: "pure_machine", text: "" };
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

const MAX_COMPACTION_LINE_BYTES = 512 * 1024;
const AGY_COMPACTION_HEAD_RE = /^\s*#\s*Resuming from a compaction\b/i;

export function isCompactionTranscriptRow(row) {
  if (!row || typeof row !== "object") return false;
  const type = typeof row.type === "string" ? row.type : "";
  if (type === "CHECKPOINT") {
    const src = typeof row.source === "string" ? row.source.toUpperCase() : "";
    if (src && src !== "SYSTEM") return false;
    return typeof row.content === "string" && AGY_COMPACTION_HEAD_RE.test(row.content);
  }
  if (type === "CONTEXT_COMPACTION" || type === "COMPACTION") return true;
  if (type === "SYSTEM_MESSAGE" && typeof row.content === "string" && row.content.includes("<CONTEXT_SUMMARY>")) {
    return true;
  }
  return false;
}

function classifyCompactionLine(text) {
  const trimmed = text.trim();
  if (!trimmed) return { valid: true, matched: false };
  try {
    const row = JSON.parse(trimmed);
    return { valid: true, matched: isCompactionTranscriptRow(row) };
  } catch {
    return { valid: false, matched: false };
  }
}

function readExactly(fd, buffer, offset, length, position) {
  let got = 0;
  while (got < length) {
    const size = fs.readSync(fd, buffer, offset + got, length - got, position + got);
    if (!size) throw new Error("transcript_changed");
    got += size;
  }
}

function decodeJsonStringFragment(rawEscaped) {
  try {
    return JSON.parse(`"${rawEscaped}"`);
  } catch {
    return rawEscaped.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t");
  }
}

/**
 * Depth-aware streaming scanner for oversized (>512KB) JSONL lines.
 * Extracts only top-level `type`, `source`, and `content` prefix / `<CONTEXT_SUMMARY>`
 * regardless of key order, ignoring nested objects inside `GENERIC` or tool payloads.
 */
function classifyOversizedLine(fd, lineStart, lineEnd) {
  if (lineEnd <= lineStart) return false;
  const chunkSize = 65536;
  const buf = Buffer.allocUnsafe(Math.min(chunkSize, lineEnd - lineStart));
  let depth = 0;
  let inStr = false;
  let escape = false;
  let unicodeHex = null;
  let collectingStr = false;
  let strBuf = "";
  let strCap = 0;
  let pendingKey = null;
  let expectingColon = false;
  let expectingVal = false;
  let activeValKey = null;
  let scanningContentSummary = false;
  let summaryTail = "";

  const pushDecodedSummaryChar = (decoded) => {
    if (!scanningContentSummary || hasContextSummary) return;
    summaryTail = (summaryTail + decoded).slice(-32);
    if (summaryTail.includes("<CONTEXT_SUMMARY>")) hasContextSummary = true;
  };

  let topType = "";
  let topSource = "";
  let contentHead = "";
  let hasContextSummary = false;
  let sawTopBrace = false;

  for (let pos = lineStart; pos < lineEnd;) {
    const len = Math.min(buf.length, lineEnd - pos);
    readExactly(fd, buf, 0, len, pos);
    const chunk = buf.subarray(0, len).toString("utf8");
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (inStr) {
        if (unicodeHex !== null) {
          unicodeHex += ch;
          if (collectingStr && strBuf.length < strCap) strBuf += ch;
          if (unicodeHex.length === 4) {
            const code = /^[0-9a-fA-F]{4}$/.test(unicodeHex) ? parseInt(unicodeHex, 16) : -1;
            if (code >= 0) pushDecodedSummaryChar(String.fromCharCode(code));
            else pushDecodedSummaryChar("\\u" + unicodeHex);
            unicodeHex = null;
          }
          continue;
        }
        if (escape) {
          if (collectingStr && strBuf.length < strCap) strBuf += "\\" + ch;
          if (ch === "u") {
            unicodeHex = "";
          } else {
            const decoded =
              ch === '"' ? '"' :
              ch === "\\" ? "\\" :
              ch === "/" ? "/" :
              ch === "b" ? "\b" :
              ch === "f" ? "\f" :
              ch === "n" ? "\n" :
              ch === "r" ? "\r" :
              ch === "t" ? "\t" : ch;
            pushDecodedSummaryChar(decoded);
          }
          escape = false;
          continue;
        }
        if (ch === "\\") {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inStr = false;
          if (collectingStr) {
            const val = decodeJsonStringFragment(strBuf);
            if (activeValKey === "type") topType = val;
            else if (activeValKey === "source") topSource = val;
            else if (activeValKey === "content") contentHead = val;
            else if (pendingKey === "__KEY__") {
              pendingKey = val;
              expectingColon = true;
            }
            collectingStr = false;
            strBuf = "";
            activeValKey = null;
          }
          scanningContentSummary = false;
          summaryTail = "";
          continue;
        }
        if (collectingStr && strBuf.length < strCap) strBuf += ch;
        pushDecodedSummaryChar(ch);
        continue;
      }

      if (ch === '"') {
        inStr = true;
        escape = false;
        if (depth === 1) {
          if (expectingVal && activeValKey) {
            collectingStr = true;
            strBuf = "";
            strCap = activeValKey === "content" ? 192 : 96;
            if (activeValKey === "content") {
              scanningContentSummary = true;
              summaryTail = "";
            }
            expectingVal = false;
          } else if (!expectingColon && !expectingVal) {
            pendingKey = "__KEY__";
            collectingStr = true;
            strBuf = "";
            strCap = 64;
          }
        }
        continue;
      }

      if (ch === "{" || ch === "[") {
        if (depth === 0 && ch === "{") sawTopBrace = true;
        if (depth === 1 && expectingVal) {
          expectingVal = false;
          activeValKey = null;
          pendingKey = null;
        }
        depth++;
        continue;
      }
      if (ch === "}" || ch === "]") {
        depth = Math.max(0, depth - 1);
        if (depth === 1) {
          expectingColon = false;
          expectingVal = false;
          activeValKey = null;
          pendingKey = null;
        }
        continue;
      }
      if (depth === 1) {
        if (expectingColon) {
          if (ch === ":") {
            expectingColon = false;
            expectingVal = true;
            activeValKey = (pendingKey === "type" || pendingKey === "source" || pendingKey === "content") ? pendingKey : null;
            pendingKey = null;
          } else if (!/\s/.test(ch)) {
            expectingColon = false;
            pendingKey = null;
          }
        } else if (expectingVal && !/\s/.test(ch)) {
          // Non-string primitive value at top level (number, true, false, null)
          expectingVal = false;
          activeValKey = null;
        } else if (ch === ",") {
          expectingColon = false;
          expectingVal = false;
          activeValKey = null;
          pendingKey = null;
        }
      }
    }
    pos += len;
  }

  if (!sawTopBrace || depth !== 0 || inStr) return false;
  if (topType === "CONTEXT_COMPACTION" || topType === "COMPACTION") return true;
  if (topType === "CHECKPOINT") {
    if (topSource && topSource.toUpperCase() !== "SYSTEM") return false;
    return AGY_COMPACTION_HEAD_RE.test(contentHead);
  }
  if (topType === "SYSTEM_MESSAGE" && hasContextSummary) return true;
  return false;
}

function readWindowDigest(fd, offset, size) {
  if (size <= 0 || offset < 0) return "";
  const len = Math.min(64, size);
  const buf = Buffer.allocUnsafe(len);
  readExactly(fd, buf, 0, len, offset);
  return crypto.createHash("sha1").update(buf).digest("hex").slice(0, 12);
}

function readPrefixAnchors(fd, size) {
  if (size <= 0) return { headHash: "", midHash: "", tailHash: "" };
  const headHash = readWindowDigest(fd, 0, size);
  const midStart = Math.max(0, Math.floor(size / 2) - 32);
  const midHash = readWindowDigest(fd, midStart, size - midStart);
  const tailStart = Math.max(0, size - 64);
  const tailHash = readWindowDigest(fd, tailStart, size - tailStart);
  return { headHash, midHash, tailHash };
}

/**
 * Incrementally counts real JSONL compaction rows (AGY CHECKPOINT / legacy CONTEXT_COMPACTION)
 * without false positives from tool output or code reads containing literal marker strings.
 */
export function detectCompactionState(transcriptPath, prevMeta) {
  if (!transcriptPath) return { sig: "", meta: {}, migrated: false };
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile()) return { sig: "", meta: {}, migrated: false };
    const inoKey = `${st.ino}:${Math.trunc(st.birthtimeMs || 0)}`;
    const hasPrevMeta = Boolean(prevMeta && typeof prevMeta === "object" && Object.keys(prevMeta).length > 0);
    const prevIno = hasPrevMeta ? prevMeta.inoKey : null;
    const prevSize = hasPrevMeta ? prevMeta.size : null;
    const prevCount = hasPrevMeta ? prevMeta.count : null;
    const prevFmt = hasPrevMeta ? prevMeta.fmt : null;
    const prevMtimeMs = hasPrevMeta && Number.isSafeInteger(prevMeta.mtimeMs) ? prevMeta.mtimeMs : null;
    const migrated = hasPrevMeta && prevFmt !== 2;

    const fd = fs.openSync(transcriptPath, "r");
    try {
      let resume = prevFmt === 2 && prevIno === inoKey && Number.isSafeInteger(prevSize) && prevSize >= 0 &&
        prevSize <= st.size && Number.isSafeInteger(prevCount);
      if (resume && prevSize === st.size && prevMtimeMs !== null && Math.trunc(st.mtimeMs) !== prevMtimeMs) {
        // Equal-length in-place rewrite changes mtime even if sampled windows stay identical.
        resume = false;
      }
      if (resume && prevSize > 0) {
        const cur = readPrefixAnchors(fd, prevSize);
        if (
          (typeof prevMeta.headHash === "string" && prevMeta.headHash && cur.headHash !== prevMeta.headHash) ||
          (typeof prevMeta.midHash === "string" && prevMeta.midHash && cur.midHash !== prevMeta.midHash) ||
          (typeof prevMeta.tailHash === "string" && prevMeta.tailHash && cur.tailHash !== prevMeta.tailHash)
        ) {
          resume = false;
        }
      }
      let count = resume ? prevCount : 0;
      let position = resume ? prevSize : 0;
      let consumed = position;
      if (position < st.size) {
        const buffer = Buffer.allocUnsafe(Math.min(st.size - position, 65536));
        let lineParts = [];
        let lineBytes = 0;
        let lineStartOffset = position;
        let oversized = false;
        const appendSegment = (seg) => {
          if (!seg.length) return;
          lineBytes += seg.length;
          if (lineBytes > MAX_COMPACTION_LINE_BYTES) {
            oversized = true;
            lineParts = [];
          } else if (!oversized) {
            lineParts.push(Buffer.from(seg));
          }
        };
        const flushCompleteLine = (nextConsumed, lineEndOffset) => {
          if (lineBytes > 0) {
            if (oversized) {
              if (classifyOversizedLine(fd, lineStartOffset, lineEndOffset)) count++;
            } else {
              const text = Buffer.concat(lineParts, lineBytes).toString("utf8");
              if (classifyCompactionLine(text).matched) count++;
            }
          }
          lineParts = [];
          lineBytes = 0;
          oversized = false;
          consumed = nextConsumed;
          lineStartOffset = nextConsumed;
        };
        while (position < st.size) {
          const length = Math.min(buffer.length, st.size - position);
          readExactly(fd, buffer, 0, length, position);
          let cursor = 0;
          while (cursor < length) {
            const nl = buffer.indexOf(10, cursor);
            if (nl === -1 || nl >= length) {
              appendSegment(buffer.subarray(cursor, length));
              cursor = length;
            } else {
              appendSegment(buffer.subarray(cursor, nl));
              flushCompleteLine(position + nl + 1, position + nl);
              cursor = nl + 1;
            }
          }
          position += length;
        }
        // Only count a trailing non-newline line if it is a complete, valid JSON object.
        // Oversized unterminated lines remain unconsumed until the terminating newline arrives.
        if (lineBytes > 0 && !oversized) {
          const tail = Buffer.concat(lineParts, lineBytes).toString("utf8");
          const res = classifyCompactionLine(tail);
          if (res.valid) {
            if (res.matched) count++;
            consumed = st.size;
          }
        }
      }
      const anchors = readPrefixAnchors(fd, consumed);
      const meta = {
        fmt: 2,
        inoKey,
        size: consumed,
        count,
        mtimeMs: Math.trunc(st.mtimeMs),
        ...anchors,
      };
      return { sig: `${inoKey}:${count}`, meta, migrated };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { sig: "", meta: {}, migrated: false };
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

function stripGenericToolHeader(content) {
  let s = String(content || "");
  // Strip AGY's standard GENERIC tool metadata prefix lines (Created At / Completed At / Duration)
  while (true) {
    const m = /^(?:Created At|Completed At|Duration):[^\r\n]*\r?\n/.exec(s);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  return s.trimStart();
}

function extractRunningAgentIdsFromJsonText(body) {
  const ids = [];
  if (!/^availableModes_count=\d+\b/.test(body)) return ids;
  // Strip standard Paseo create_agent header lines (availableModes_count=..., availableModes_ids=..., etc.)
  let rest = body;
  while (true) {
    const m = /^[A-Za-z][A-Za-z0-9_]*=[^\r\n]*(?:\r?\n|$)/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  const trimmed = rest.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return ids;
  try {
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (item && typeof item === "object" && typeof item.agentId === "string" && item.agentId.trim() && item.status === "running") {
        ids.push(item.agentId.trim());
      }
    }
  } catch {
    // Non-JSON or truncated text: do not guess from arbitrary prose
  }
  return ids;
}

export function inspectAsyncActivity(rows) {
  const pendingTasks = new Set();
  const pendingSubagents = new Set();
  const pendingAgents = new Set();
  const startedAgents = new Set();
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    const content = typeof row.content === "string" ? row.content : "";
    if (row.type === "GENERIC") {
      const body = stripGenericToolHeader(content);
      // Background shell tasks ALWAYS have row.status === "RUNNING".
      // Completed (DONE) file reads / command outputs quoting historical logs must NEVER register tasks.
      if (row.status === "RUNNING") {
        const taskMatch = /^Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(body);
        if (taskMatch) pendingTasks.add(taskMatch[1]);
        else pendingTasks.add(`running:${row.step_index ?? body.slice(0, 32)}`);
      } else {
        // Native invoke_subagent result begins with exact header `Created the following subagent:`
        if (body.startsWith("Created the following subagent:")) {
          for (const m of body.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)) {
            pendingSubagents.add(m[1]);
          }
        }
        // Paseo create_agent tool result begins strictly with `availableModes_count=...`
        if (body.startsWith("availableModes_count=")) {
          for (const aid of extractRunningAgentIdsFromJsonText(body)) {
            pendingAgents.add(aid);
            startedAgents.add(aid);
          }
        }
      }
    } else if (row.type === "SYSTEM_MESSAGE") {
      const finTask = /Task id "([^"]+)" finished/i.exec(content);
      if (finTask) pendingTasks.delete(finTask[1]);
      const senderMatch = /\bsender=([^\s\r\n]+)/.exec(content);
      if (senderMatch) {
        pendingSubagents.delete(senderMatch[1]);
        pendingTasks.delete(senderMatch[1]);
      }
      if (content.includes("All your subagents and background tasks have been stopped")) {
        pendingTasks.clear();
        pendingSubagents.clear();
      }
    } else if (row.type === "USER_INPUT") {
      const notif = parseAgentLifecycleNotification(extractTranscriptUserContent(content));
      if (notif?.isTerminal) {
        for (const aid of notif.agentIds) pendingAgents.delete(aid);
      }
    }
  }
  return {
    pendingTasks,
    pendingSubagents,
    pendingAgents,
    startedAgents,
    hasPending: pendingTasks.size > 0 || pendingSubagents.size > 0 || pendingAgents.size > 0,
  };
}

export function hasPendingAsyncActivity(rows) {
  return inspectAsyncActivity(rows).hasPending;
}

const MAX_TURN_LOCATOR_SCAN_BYTES = 16 * 1024 * 1024;

function* readPinnedRowsWithOffsets(fd, end, suffix, maxScanBytes = MAX_CAPTURE_ROW, minOffset = 0) {
  let pieces = suffix ? [suffix] : [];
  let size = suffix?.length ?? 0;
  let scanned = 0;
  const floor = Math.max(0, minOffset);
  for (let offset = end; offset > floor;) {
    if (scanned >= maxScanBytes) break;
    const length = Math.min(offset - floor, 4 * CAPTURE_CHUNK);
    offset -= length;
    scanned += length;
    const buffer = Buffer.allocUnsafe(length);
    readExactly(fd, buffer, 0, length, offset);
    let right = length;
    while (right > 0) {
      const newline = buffer.lastIndexOf(10, right - 1);
      const part = buffer.subarray(newline + 1, right);
      size += part.length;
      if (size > MAX_CAPTURE_ROW) throw new Error("capture_row_limit");
      pieces.push(part);
      if (newline < 0 && offset > floor) break;
      const lineStart = offset + (newline < 0 ? 0 : newline + 1);
      const text = transcriptDecoder.decode(Buffer.concat(pieces.reverse(), size)).trim();
      pieces = [];
      size = 0;
      if (text) yield { start: lineStart, text };
      right = newline;
    }
  }
}

function findLastCompleteLineEnd(fd, fileSize, maxBacktrack = 256 * 1024) {
  if (fileSize <= 0) return 0;
  const lastByte = Buffer.allocUnsafe(1);
  readExactly(fd, lastByte, 0, 1, fileSize - 1);
  if (lastByte[0] === 10) return fileSize;
  let scanned = 0;
  for (let offset = fileSize; offset > 0 && scanned < maxBacktrack;) {
    const len = Math.min(offset, 4 * CAPTURE_CHUNK);
    offset -= len;
    scanned += len;
    const buf = Buffer.allocUnsafe(len);
    readExactly(fd, buf, 0, len, offset);
    const nl = buf.lastIndexOf(10);
    if (nl >= 0) return offset + nl + 1;
  }
  return 0;
}

function readSingleRowAtOffset(fd, fileSize, startOffset) {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset >= fileSize) return null;
  const maxLen = Math.min(256 * 1024, fileSize - startOffset);
  const buf = Buffer.allocUnsafe(maxLen);
  readExactly(fd, buf, 0, maxLen, startOffset);
  const nl = buf.indexOf(10);
  const slice = nl >= 0 ? buf.subarray(0, nl) : buf;
  try {
    return JSON.parse(transcriptDecoder.decode(slice).trim());
  } catch {
    return null;
  }
}

export function readLatestUserTurn(transcriptPath, expectedUser, cachedTurn = null) {
  if (!transcriptPath || typeof expectedUser !== "string" || !expectedUser.trim()) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    const file = fileIdentity(stat);
    const targetTrimmed = expectedUser.trim();
    const rawUserHash = digest(targetTrimmed);
    const completeEnd = findLastCompleteLineEnd(fd, stat.size);

    // Fast incremental cache path: verifiedEnd is guaranteed to sit on a complete line boundary
    // (0 or immediately after '\n'). Scan ONLY [verifiedEnd, stat.size] with exact floor=verifiedEnd
    // so 64 KiB-aligned lines and newly completed trailing partial lines are never skipped.
    if (
      cachedTurn &&
      cachedTurn.file === file &&
      cachedTurn.rawUserHash === rawUserHash &&
      Number.isSafeInteger(cachedTurn.start) &&
      cachedTurn.start >= 0 &&
      Number.isSafeInteger(cachedTurn.verifiedEnd) &&
      cachedTurn.verifiedEnd >= cachedTurn.start &&
      cachedTurn.verifiedEnd <= stat.size
    ) {
      let boundaryValid = cachedTurn.verifiedEnd === 0;
      if (!boundaryValid && cachedTurn.verifiedEnd > 0) {
        const sep = Buffer.allocUnsafe(1);
        readExactly(fd, sep, 0, 1, cachedTurn.verifiedEnd - 1);
        boundaryValid = sep[0] === 10;
      }
      const delta = stat.size - cachedTurn.verifiedEnd;
      if (boundaryValid && delta <= MAX_TURN_LOCATOR_SCAN_BYTES) {
        if (delta > 0) {
          for (const { start: userStart, text } of readPinnedRowsWithOffsets(
            fd,
            stat.size,
            null,
            delta,
            cachedTurn.verifiedEnd,
          )) {
            if (!text.includes('"USER_INPUT"')) continue;
            let row;
            try {
              row = JSON.parse(text);
            } catch {
              continue;
            }
            if (row?.type !== "USER_INPUT") continue;
            if (typeof row.content !== "string") return null;
            if (!userContentMatches(row.content, expectedUser)) return null;
            return {
              file,
              start: userStart,
              rawUserHash,
              verifiedEnd: completeEnd >= userStart ? completeEnd : userStart,
              key: digest(JSON.stringify([file, userStart, rawUserHash])),
            };
          }
        }
        const row = readSingleRowAtOffset(fd, stat.size, cachedTurn.start);
        if (row?.type === "USER_INPUT" && userContentMatches(row.content, expectedUser)) {
          return {
            file,
            start: cachedTurn.start,
            rawUserHash,
            verifiedEnd: Math.max(cachedTurn.verifiedEnd, completeEnd >= cachedTurn.start ? completeEnd : cachedTurn.start),
            key: digest(JSON.stringify([file, cachedTurn.start, rawUserHash])),
          };
        }
      }
    }

    for (const { start: userStart, text } of readPinnedRowsWithOffsets(fd, stat.size, null, MAX_TURN_LOCATOR_SCAN_BYTES)) {
      if (!text.includes('"USER_INPUT"')) continue;
      let row;
      try {
        row = JSON.parse(text);
      } catch {
        continue;
      }
      if (row?.type !== "USER_INPUT") continue;
      if (typeof row.content !== "string") return null;
      if (!userContentMatches(row.content, expectedUser)) return null;
      return {
        file,
        start: userStart,
        rawUserHash,
        verifiedEnd: completeEnd >= userStart ? completeEnd : userStart,
        key: digest(JSON.stringify([file, userStart, rawUserHash])),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function resolveTurnAfterNotification(transcriptPath, notifRawUser, policy) {
  const triggerNotif = parseAgentLifecycleNotification(notifRawUser);
  if (!transcriptPath || !triggerNotif?.isTerminal) return null;
  if (triggerNotif.hasUnknownSource || !triggerNotif.agentIds.length) return { unattributed: true };
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    const file = fileIdentity(stat);
    let tail;
    let sawExpectedNotif = false;
    const turnRowsRev = [];
    let contentEnd = stat.size;
    // Trim trailing whitespace from contentEnd using small tail read
    const tailLen = Math.min(64, stat.size);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    readExactly(fd, tailBuf, 0, tailLen, stat.size - tailLen);
    let trimCount = 0;
    while (trimCount < tailLen && [9, 10, 13, 32].includes(tailBuf[tailLen - 1 - trimCount])) trimCount++;
    contentEnd = stat.size - trimCount;

    for (const { start: lineStart, text } of readPinnedRowsWithOffsets(fd, stat.size, null, MAX_CAPTURE_ROW)) {
      let row;
      try {
        row = JSON.parse(text);
      } catch {
        if (tail === undefined) return null;
        continue;
      }
      if (tail === undefined) {
        tail = row;
        if (!finalAnswer(tail)) return null;
      }
      if (row?.type !== "USER_INPUT") {
        turnRowsRev.push(row);
        continue;
      }
      if (typeof row.content !== "string") return null;
      const unwrapped = extractTranscriptUserContent(row.content);
      if (!sawExpectedNotif) {
        if (!userContentMatches(row.content, notifRawUser)) return null;
        sawExpectedNotif = true;
        turnRowsRev.push(row);
        continue;
      }
      if (isPassThroughMachineNotification(unwrapped)) {
        turnRowsRev.push(row);
        continue;
      }
      const classified = classifyAndCleanInput(unwrapped, policy);
      if (classified.kind !== "human") return null;
      const activity = inspectAsyncActivity(turnRowsRev.slice().reverse());
      // Strict ownership check: every finishing agent in this notification batch MUST have been
      // launched during this human turn. Isolate mixed or unattributed notifications.
      const ownedByTurn = triggerNotif.agentIds.every((aid) => activity.startedAgents.has(aid));
      if (!ownedByTurn) {
        return { unattributed: true };
      }
      if (activity.hasPending) {
        return { interimWaiting: true };
      }
      const cap = policy?.capture || {};
      const origRawUser = unwrapped;
      const origCleanUser = cap.stripEnvelopes !== false ? classified.text : unwrapped.trim();
      const span = stat.size - lineStart;
      if (span <= CAPTURE_WINDOW) {
        const prefixBuf = Buffer.allocUnsafe(span);
        readExactly(fd, prefixBuf, 0, span, lineStart);
        return {
          origRawUser,
          origCleanUser,
          window: {
            file,
            start: lineStart,
            end: stat.size,
            contentEnd,
            prefix: digest(prefixBuf),
            answer: finalAnswer(tail),
          },
        };
      }
      const tailWin = Buffer.allocUnsafe(CAPTURE_WINDOW);
      readExactly(fd, tailWin, 0, CAPTURE_WINDOW, stat.size - CAPTURE_WINDOW);
      return {
        origRawUser,
        origCleanUser,
        window: {
          file,
          start: lineStart,
          end: stat.size,
          tailHash: digest(tailWin),
          contentEnd,
          rawUserHash: digest(origRawUser.trim()),
          answer: finalAnswer(tail),
        },
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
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
    const turnRowsRev = [];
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
        if (row?.type !== "USER_INPUT") {
          turnRowsRev.push(row);
          continue;
        }
        if (typeof row.content !== "string" || !userContentMatches(row.content, expectedUser)) return null;
        if (hasPendingAsyncActivity(turnRowsRev.slice().reverse())) {
          return { interimWaiting: true };
        }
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

async function recoverLongPair(handle, job, policy, convId) {
  const tail = await readCaptureBytes(handle, job.end - CAPTURE_WINDOW, CAPTURE_WINDOW);
  if (digest(tail) !== job.tailHash) return null;
  let assistant;
  const turnRowsRev = [];
  for (const { start: userStart, text } of readPinnedRowsWithOffsets(handle.fd, job.end, null, MAX_CAPTURE_ROW)) {
    if (assistant === undefined && job.rowHash && digest(text) !== job.rowHash) return null;
    const row = JSON.parse(text);
    if (assistant === undefined) {
      assistant = finalAnswer(row);
      if (!assistant) return null;
    }
    if (row.type !== "USER_INPUT") {
      turnRowsRev.push(row);
      continue;
    }
    const raw = typeof row.content === "string" ? extractTranscriptUserContent(row.content) : "";
    if (!raw) return null;
    if (digest(raw.trim()) !== job.rawUserHash) {
      if (isPassThroughMachineNotification(raw)) {
        turnRowsRev.push(row);
        continue;
      }
      return null;
    }
    if (hasPendingAsyncActivity(turnRowsRev.slice().reverse())) {
      throw new Error("capture_interim_waiting");
    }
    const user = sliceUtf16Safe(policy.capture.stripEnvelopes === false ? raw.trim() : classifyAndCleanInput(raw, policy).text, 4000);
    if (digest(user) !== job.userHash || (job.answerHash && digest(assistant) !== job.answerHash)) return null;
    job.answerHash = digest(assistant);
    const turnKey = job.turnKey || digest(JSON.stringify([convId, job.file, `turn:${userStart}`, job.rawUserHash]));
    return { user, assistant, turnKey };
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

  const [prevSig, prevMeta, rawSeen, prevRecalledTurn, cachedUserTurn, prevRev] = withLockedJson(runtimePaths.recallStatePath, (state) => {
    const convs = state.convs && typeof state.convs === "object" ? state.convs : {};
    const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
    return [
      null,
      [
        String(c.compaction_sig || ""),
        c.compaction_meta && typeof c.compaction_meta === "object" ? c.compaction_meta : {},
        c.seen && typeof c.seen === "object" ? c.seen : {},
        c.last_recalled_turn && typeof c.last_recalled_turn === "object" ? c.last_recalled_turn : null,
        c.last_user_turn && typeof c.last_user_turn === "object" ? c.last_user_turn : null,
        Number(c.rev || 0),
      ],
    ];
  });

  const { sig: compactionSig, meta: compactionMeta, migrated } = detectCompactionState(transcriptPath, prevMeta);
  const effectiveSig = compactionSig || prevSig;
  const compactedNow = !migrated && Boolean(compactionSig && prevSig && compactionSig !== prevSig);
  const latestTurn = readLatestUserTurn(transcriptPath, rawInput, cachedUserTurn);

  if (!compactedNow && latestTurn?.key && prevRecalledTurn?.key === latestTurn.key &&
      (prevRecalledTurn.compaction_sig === effectiveSig || migrated)) {
    const needAdvance =
      migrated ||
      !cachedUserTurn ||
      cachedUserTurn.key !== latestTurn.key ||
      Number(latestTurn.verifiedEnd || 0) > Number(cachedUserTurn.verifiedEnd || 0) ||
      (Object.keys(compactionMeta).length > 0 && Number(compactionMeta.size || 0) > Number(prevMeta.size || 0));
    if (needAdvance) {
      withLockedJson(runtimePaths.recallStatePath, (state) => {
        const convs = state.convs && typeof state.convs === "object" ? state.convs : {};
        const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
        const curRecalled = c.last_recalled_turn && typeof c.last_recalled_turn === "object" ? c.last_recalled_turn : null;
        if (curRecalled?.key !== latestTurn.key || (curRecalled.compaction_sig !== effectiveSig && !migrated)) {
          return [null, null];
        }
        const curTurn = c.last_user_turn && typeof c.last_user_turn === "object" ? c.last_user_turn : null;
        const nextUserTurn =
          curTurn && curTurn.key === latestTurn.key && Number(curTurn.verifiedEnd || 0) >= Number(latestTurn.verifiedEnd || 0)
            ? curTurn
            : latestTurn;
        const curMeta = c.compaction_meta && typeof c.compaction_meta === "object" ? c.compaction_meta : {};
        const nextMeta =
          migrated || (Object.keys(compactionMeta).length > 0 && Number(compactionMeta.size || 0) > Number(curMeta.size || 0))
            ? compactionMeta
            : curMeta;
        convs[convId] = {
          ...c,
          compaction_sig: effectiveSig,
          compaction_meta: nextMeta,
          last_recalled_turn: { key: latestTurn.key, compaction_sig: effectiveSig },
          last_user_turn: nextUserTurn,
          rev: Number(c.rev || 0) + 1,
          ts: nowSec,
        };
        return [{ version: 2, convs }, null];
      });
    }
    logMetric(policy, runtimePaths, {
      ts: nowSec,
      event: "PreInvocation",
      conv: convId.slice(0, 8),
      decision: "skip",
      reason: "same_turn",
      qlen: cleaned.length,
      ms: Number((performance.now() - t0).toFixed(1)),
    });
    return {};
  }

  // Short-lived in-flight guard (5s TTL) prevents concurrent duplicate searches for the same logical turn.
  // Also re-check last_recalled_turn and current compaction_sig inside the same lock to eliminate cross-lock races.
  const inflightToken = latestTurn?.key ? crypto.randomUUID() : null;
  if (latestTurn?.key) {
    const claimResult = withLockedJson(runtimePaths.recallStatePath, (state) => {
      const convs = state.convs && typeof state.convs === "object" ? state.convs : {};
      const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
      const curRecalled = c.last_recalled_turn && typeof c.last_recalled_turn === "object" ? c.last_recalled_turn : null;
      const curSig = String(c.compaction_sig || "");
      const lockedCompacted = !migrated && Boolean(compactionSig && curSig && compactionSig !== curSig);
      if (!lockedCompacted && curRecalled?.key === latestTurn.key &&
          (curRecalled.compaction_sig === effectiveSig || migrated)) {
        return [null, "same_turn"];
      }
      const inf = c.inflight_turn;
      if (
        inf &&
        inf.key === latestTurn.key &&
        inf.compaction_sig === effectiveSig &&
        typeof inf.ts === "number" &&
        nowSec - inf.ts < 5 &&
        ownerAlive(inf.pid)
      ) {
        return [null, "inflight_turn"];
      }
      convs[convId] = {
        ...c,
        last_user_turn: latestTurn,
        inflight_turn: { key: latestTurn.key, compaction_sig: effectiveSig, token: inflightToken, pid: process.pid, ts: nowSec },
        rev: Number(c.rev || 0) + 1,
        ts: nowSec,
      };
      return [{ version: 2, convs }, "claimed"];
    });
    if (claimResult !== "claimed") {
      logMetric(policy, runtimePaths, {
        ts: nowSec,
        event: "PreInvocation",
        conv: convId.slice(0, 8),
        decision: "skip",
        reason: claimResult,
        qlen: cleaned.length,
        ms: Number((performance.now() - t0).toFixed(1)),
      });
      return {};
    }
  }

  const seenMap = {};
  if (!compactedNow) {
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

  let res;
  try {
    res = await ovRequest(baseUrl, apiKey, "POST", "/api/v1/search/search", searchBody, 1800, true);
    if (!res || !Array.isArray(res.entries)) {
      throw new Error("ov_invalid_entries");
    }
  } catch (err) {
    if (inflightToken) {
      withLockedJson(runtimePaths.recallStatePath, (state) => {
        const convs = state.convs && typeof state.convs === "object" ? state.convs : {};
        const c = convs[convId];
        if (!c || c.inflight_turn?.token !== inflightToken) return [null, null];
        const nextC = { ...c };
        delete nextC.inflight_turn;
        convs[convId] = nextC;
        return [{ version: 2, convs }, null];
      });
    }
    throw err;
  }
  const entries = res.entries;

  const { msg, injectedKeys, stats } = entries.length > 0
    ? buildContextBlock(entries, seenMap, nowSec, ttlSec, policy)
    : { msg: "", injectedKeys: [], stats: { raw: 0, skipped_dir: 0, skipped_empty: 0, skipped_dup: 0, skipped_budget: 0 } };

  withLockedJson(runtimePaths.recallStatePath, (state) => {
    const prevConvs = state.convs && typeof state.convs === "object" ? state.convs : {};
    const convs = {};
    for (const [cid, cv] of Object.entries(prevConvs)) {
      if (cv && typeof cv === "object" && nowSec - Number(cv.ts || 0) < 604800) {
        convs[cid] = cv;
      }
    }
    const c = convs[convId] && typeof convs[convId] === "object" ? convs[convId] : {};
    // Strict ownership:
    // - Keyed request MUST still hold its exact inflightToken.
    // - Keyless request (missing transcript / >16MiB gap) MUST abort writeback if state rev
    //   advanced or another keyed request is in flight, and otherwise preserve existing turn fields.
    if (inflightToken) {
      if (c.inflight_turn?.token !== inflightToken) return [null, null];
    } else if (Number(c.rev || 0) !== prevRev || c.inflight_turn) {
      return [null, null];
    }
    const cPrevSig = String(c.compaction_sig || "");
    const nextSeen = {};
    if (!(!migrated && compactionSig && cPrevSig && compactionSig !== cPrevSig)) {
      const existing = c.seen && typeof c.seen === "object" ? c.seen : {};
      for (const [k, v] of Object.entries(existing)) {
        if (typeof v === "number" && nowSec - v < ttlSec) nextSeen[k] = v;
      }
    }
    for (const k of injectedKeys) nextSeen[k] = nowSec;
    const nextSig = compactionSig || cPrevSig;
    const nextEntry = {
      seen: nextSeen,
      compaction_sig: nextSig,
      compaction_meta:
        Object.keys(compactionMeta).length > 0
          ? compactionMeta
          : c.compaction_meta && typeof c.compaction_meta === "object"
            ? c.compaction_meta
            : {},
      ...(latestTurn?.key
        ? { last_recalled_turn: { key: latestTurn.key, compaction_sig: nextSig }, last_user_turn: latestTurn }
        : {
            ...(c.last_recalled_turn ? { last_recalled_turn: c.last_recalled_turn } : {}),
            ...(c.last_user_turn ? { last_user_turn: c.last_user_turn } : {}),
          }),
      rev: Number(c.rev || 0) + 1,
      ts: nowSec,
    };
    convs[convId] = nextEntry;
    return [{ version: 2, convs }, null];
  });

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

function isSameLongTurnWindow(transcriptPath, existingEnd, newEnd) {
  if (!Number.isSafeInteger(existingEnd) || !Number.isSafeInteger(newEnd)) return false;
  if (newEnd === existingEnd) return true;
  const lo = Math.min(existingEnd, newEnd);
  const hi = Math.max(existingEnd, newEnd);
  const delta = hi - lo;
  // If span between the two snapshots exceeds 256KiB (in either order), let the candidate enqueue
  // and let recoverLongPair + claimTurnKey arbitrate by exact turnKey so out-of-order concurrent
  // Stop hooks for distinct identical-text long turns never drop an earlier turn.
  if (delta > 256 * 1024) return false;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(delta);
    readExactly(fd, buf, 0, delta, lo);
    const text = transcriptDecoder.decode(buf);
    if (!text.includes('"USER_INPUT"')) return true;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes('"USER_INPUT"')) continue;
      try {
        const row = JSON.parse(trimmed);
        if (row?.type === "USER_INPUT") {
          const unwrapped = typeof row.content === "string" ? extractTranscriptUserContent(row.content) : "";
          if (!isPassThroughMachineNotification(unwrapped)) return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export async function enqueueCapture(convId, rawUser, user, transcriptPath, runtimePaths, preResolvedWindow = null) {
  let snapshot = preResolvedWindow;
  if (!snapshot) {
    try {
      snapshot = readStopWindow(transcriptPath, rawUser);
      if (snapshot?.interimWaiting) return { interimWaiting: true };
      if (snapshot?.rowHash) snapshot = await verifyLongAnswer(transcriptPath, snapshot);
    } catch {
      snapshot = null;
    }
  }
  return updateCapture(runtimePaths, convId, (entry, sessions) => {
    const userHash = digest(user);
    const expiry = entry.ts - 2592000;
    for (const [key, other] of Object.entries(sessions)) {
      if (other?.ts < expiry && !other.queue?.length && !other.owner) delete sessions[key];
    }
    for (const history of [entry.done, entry.doneTurns ?? {}, entry.deferredTurns ?? {}, entry.unresolved ?? {}, entry.deferred ?? {}]) {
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
    const turnKey = window.start !== undefined ? captureId(`turn:${window.start}`) : null;
    if (entry.done[id] || entry.deferred?.[id] || entry.done[legacy] || entry.deferred?.[legacy] ||
        (turnKey && (entry.doneTurns?.[turnKey] || entry.deferredTurns?.[turnKey]?.userAccepted))) return false;
    const queued = entry.queue.find(item => item.id === id || item.id === legacy);
    if (queued) return { id: queued.id, user, assistant: answer };
    if (turnKey) {
      const sameTurnIdx = entry.queue.findIndex(item => item.turnKey === turnKey);
      if (sameTurnIdx >= 0) {
        const existing = entry.queue[sameTurnIdx];
        const activeOwner = ownerAlive(entry.owner?.pid);
        const inFlight = Boolean(existing.sending || existing.userAccepted || (sameTurnIdx === 0 && activeOwner));
        if (inFlight) {
          return !activeOwner ? { id: existing.id, user, assistant: answer } : false;
        }
        entry.queue[sameTurnIdx] = {
          ...window, id, turnKey, path: path.resolve(transcriptPath), userHash,
          answerHash: answer ? digest(answer) : null,
        };
        return { id, user, assistant: answer };
      }
    } else if (window.tailHash) {
      // Long-turn in-flight guard: only collapse when the new snapshot belongs to the SAME logical
      // long turn (no non-notification USER_INPUT appended since existing.end). Distinct identical-text
      // long turns enqueue independently and are arbitrated by exact turnKey inside recoverLongPair/claimTurnKey.
      const activeOwner = ownerAlive(entry.owner?.pid);
      const sameLong = entry.queue.find((item, idx) =>
        item.file === window.file &&
        item.rawUserHash === rawHash &&
        Boolean(item.sending || item.userAccepted || (idx === 0 && activeOwner)) &&
        isSameLongTurnWindow(transcriptPath, item.end, window.end),
      );
      if (sameLong) {
        return !activeOwner ? { id: sameLong.id, user, assistant: answer } : false;
      }
    }
    entry.queue.push({ ...window, id, ...(turnKey ? { turnKey } : {}), path: path.resolve(transcriptPath), userHash,
      answerHash: answer ? digest(answer) : null });
    return { id, user, assistant: answer };
  });
}

async function recoverPair(job, policy, convId) {
  const handle = await fs.promises.open(job.path, "r");
  try {
    const stat = await handle.stat();
    if (fileIdentity(stat) !== job.file || stat.size < job.end) return null;
    if (job.tailHash) return await recoverLongPair(handle, job, policy, convId);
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
        const raw = extractTranscriptUserContent(row.content);
        if (user !== undefined) {
          if (isPassThroughMachineNotification(raw)) {
            last = row;
            end = offset;
            continue;
          }
          break;
        }
        user = sliceUtf16Safe(policy.capture.stripEnvelopes === false ? raw.trim() : classifyAndCleanInput(raw, policy).text, 4000);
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
        let pruned = false;
        while (
          current.queue.length &&
          current.queue[0]?.turnKey &&
          (current.doneTurns?.[current.queue[0].turnKey] || current.deferredTurns?.[current.queue[0].turnKey]?.userAccepted)
        ) {
          const dup = current.queue.shift();
          current.done[dup.id] = current.ts;
          pruned = true;
        }
        // Persist pruned state when queue becomes empty (null writes without claiming; false skips write).
        if (!current.queue.length) return pruned ? null : false;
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
          if (job.turnKey) {
            current.doneTurns ??= {};
            current.doneTurns[job.turnKey] = current.ts;
          }
          current.queue.shift();
          delete current.owner;
        }
      });
      const claimTurnKey = (tk) => update((current) => {
        if (current.owner?.token !== owner.token || current.queue[0]?.id !== job.id) throw new Error("capture_ownership_lost");
        if (current.doneTurns?.[tk] || current.deferredTurns?.[tk]?.userAccepted) return "duplicate";
        const prevDeferredAccepted = Object.values(current.deferred || {}).some(
          (d) => d && d.turnKey === tk && d.userAccepted,
        );
        if (prevDeferredAccepted) return "duplicate";
        current.queue[0].turnKey = tk;
        job.turnKey = tk;
        return "ok";
      });
      const readPair = async () => {
        if (snapshot?.id === job.id && digest(snapshot.user) === job.userHash &&
            digest(snapshot.assistant) === job.answerHash) return snapshot;
        try {
          const recovered = await recoverPair(job, policy, convId);
          if (recovered?.turnKey) {
            const status = claimTurnKey(recovered.turnKey);
            if (status === "duplicate") throw new Error("capture_duplicate_turn");
          }
          return recovered;
        } catch (err) {
          if (err?.message === "capture_interim_waiting" || err?.message === "capture_duplicate_turn") throw err;
          return null;
        }
      };
      try {
        await submitCapture(entry, job, readPair, request, checkpoint);
        checkpoint(true);
      } catch (error) {
        if (error?.message === "capture_interim_waiting" || error?.message === "capture_duplicate_turn") {
          update((current) => {
            if (current.owner?.token !== owner.token || current.queue[0]?.id !== job.id) throw new Error("capture_ownership_lost");
            delete current.owner;
            if (error.message === "capture_duplicate_turn") current.done[job.id] = current.ts;
            current.queue.shift();
          });
          claimed = false;
          logMetric(policy, runtimePaths, {
            ts: Math.floor(Date.now() / 1000),
            event: "CaptureWorker",
            conv: convId.slice(0, 8),
            decision: "skip_capture",
            reason: error.message === "capture_interim_waiting" ? "interim_waiting" : "duplicate_turn",
          });
          continue;
        }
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
          if (job.turnKey && job.userAccepted) {
            current.deferredTurns ??= {};
            current.deferredTurns[job.turnKey] = { ts: current.ts, reason, userAccepted: true };
          }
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

    let effectiveRawUser = rawUser;
    let effectiveCleanUser = "";
    let preResolvedWindow = null;

    const { kind, text: cleaned } = classifyAndCleanInput(rawUser, policy);
    if (cap.skipPureMachine !== false && kind !== "human") {
      // If a delegated Paseo agent finished and woke the parent session to deliver
      // the final answer, attribute that final answer back to the originating human USER_INPUT.
      if (isAgentLifecycleNotification(rawUser) && convId && transcriptPath) {
        const resolved = resolveTurnAfterNotification(transcriptPath, rawUser, policy);
        if (resolved?.unattributed) {
          logMetric(policy, runtimePaths, {
            ts: Math.floor(Date.now() / 1000),
            event: "Stop",
            conv: convId.slice(0, 8),
            decision: "skip_capture",
            reason: "unattributed_notification",
          });
          return { decision: "" };
        }
        if (resolved?.interimWaiting) {
          logMetric(policy, runtimePaths, {
            ts: Math.floor(Date.now() / 1000),
            event: "Stop",
            conv: convId.slice(0, 8),
            decision: "skip_capture",
            reason: "interim_waiting",
          });
          return { decision: "" };
        }
        if (resolved?.window) {
          effectiveRawUser = resolved.origRawUser;
          effectiveCleanUser = resolved.origCleanUser;
          preResolvedWindow = resolved.window;
        }
      }
      if (!preResolvedWindow) {
        logMetric(policy, runtimePaths, {
          ts: Math.floor(Date.now() / 1000),
          event: "Stop",
          conv: convId.slice(0, 8),
          decision: "skip_capture",
          reason: kind,
        });
        return { decision: "" };
      }
    } else {
      effectiveCleanUser = cap.stripEnvelopes !== false ? cleaned : rawUser.trim();
    }

    const userToStore = effectiveCleanUser;
    if (convId && userToStore.length >= minChars) {
      try {
        const snapshot = await enqueueCapture(
          convId,
          effectiveRawUser,
          sliceUtf16Safe(userToStore, 4000),
          transcriptPath,
          runtimePaths,
          preResolvedWindow,
        );
        if (snapshot?.interimWaiting) {
          logMetric(policy, runtimePaths, {
            ts: Math.floor(Date.now() / 1000), event: "Stop", conv: convId.slice(0, 8),
            decision: "skip_capture", reason: "interim_waiting",
          });
          return { decision: "" };
        }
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
  if (isDelegatedSubagentEnv(process.env)) {
    logMetric(policy, runtimePaths, {
      ts: Math.floor(Date.now() / 1000),
      event: event || "unknown",
      conv: String(payload?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || "").slice(0, 8),
      decision: event === "Stop" ? "skip_capture" : "skip",
      reason: "subagent",
    });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }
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
