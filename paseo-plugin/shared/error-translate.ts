/**
 * Pure, runtime-neutral error translation rules, detection, stack splitting,
 * secret redaction, and entity placeholder templating shared across all four
 * providers (Claude, Codex, DSH, Antigravity).
 *
 * Strictly Hermes / React Native safe:
 * - Zero `node:*` imports
 * - Zero `@getpaseo/plugin` or `zod` imports
 * - Zero regex lookbehind assertions (`(?<=...)` / `(?<!...)`)
 *
 * @module dsh-paseo/shared/error-translate
 */

export interface LocalErrorTranslation {
  /** Single-line Chinese summary (<= 80 chars). */
  readonly short: string;
  /** Complete Chinese translation (may span multiple lines). */
  readonly message: string;
  /**
   * True when `message` covers the entire error semantics; false when only the
   * headline/wrapper was recognized and long untranslated tail text remains.
   */
  readonly complete: boolean;
}

export interface PreparedErrorText {
  readonly text: string;
  readonly placeholders: ReadonlyArray<readonly [string, string]>;
  readonly redacted: boolean;
}

const MAX_SHORT_CHARS = 80;
const MAX_TRANSLATE_DEPTH = 6;
const MAX_STANDALONE_ERROR_CHARS = 4_000;
/** Command output longer than this is logs or listings: kept verbatim, never sent to the model. */
const MAX_TRAILING_PROSE_CHARS = 300;
const MAX_TRAILING_PROSE_LINES = 3;
/** `30000ms`, `60s`, `2m 0.0s` — nothing else, so prose after "after" never matches. */
const DURATION_SOURCE = String.raw`(?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)(?![a-z])\s*)+`;
const COMMAND_TIMEOUT_RE = new RegExp(`^Command timed out(?:\\s+after\\s+(${DURATION_SOURCE}))?\\.?$`, "i");
const HTTP_REASON_SOURCE =
  "(?:Bad Request|Unauthorized|Payment Required|Forbidden|Not Found|Method Not Allowed|Request Timeout|Conflict|Payload Too Large|Unprocessable Entity|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Overloaded)";
const HTTP_REASON_RE = new RegExp(`^${HTTP_REASON_SOURCE}\\.?$`, "i");
const CJK_RE = /[\u3400-\u9fff]/;
const PLACEHOLDER_TOKEN_RE = /<(?:PATH|URL|UUID|HASH)_\d+>/g;
const HAS_PLACEHOLDER_TOKEN_RE = /<(?:PATH|URL|UUID|HASH)_\d+>/;
const PROMPT_TAG_LEAK_RE = /<\/?(?:source|context)\b[^>]*>/i;
const MYMEMORY_WARNING_RE = /MYMEMORY WARNING/i;

const HTTP_STATUS_ZH: Readonly<Record<number, string>> = {
  400: "请求无效",
  401: "未授权或认证失败",
  402: "余额不足或需要付费",
  403: "拒绝访问",
  404: "资源不存在",
  405: "请求方法不被允许",
  408: "请求超时",
  409: "请求冲突",
  413: "请求体过大",
  422: "参数无法处理",
  429: "请求过于频繁或触发限流",
  500: "服务端内部错误",
  502: "网关错误",
  503: "服务暂不可用",
  504: "网关超时",
  529: "服务过载",
};

const POSIX_REASON_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/no such file or directory|\bENOENT\b|os error 2\b/i, "找不到文件或目录"],
  [/permission denied|\bEACCES\b|os error 13\b/i, "权限不足"],
  [/operation not permitted|\bEPERM\b|os error 1\b/i, "操作不被允许"],
  [/\bis a directory\b|\bEISDIR\b|os error 21\b/i, "目标是目录而非文件"],
  [/\bnot a directory\b|\bENOTDIR\b|os error 20\b/i, "路径中包含非目录项"],
  // Anchored to a reason boundary so "no such file exists" is not read as EEXIST.
  [/(?:^|[:,]\s*)file (?:already )?exists\b|\bEEXIST\b|os error 17\b/i, "文件已存在"],
  [/no space left on device|\bENOSPC\b|os error 28\b/i, "磁盘空间不足"],
  [/read-only file system|\bEROFS\b|os error 30\b/i, "文件系统为只读"],
  [/too many open files|\bEMFILE\b|\bENFILE\b/i, "打开的文件数超过上限"],
  [/file name too long|\bENAMETOOLONG\b/i, "文件名过长"],
  [/input\/output error|\bEIO\b/i, "输入输出错误"],
  [/device or resource busy|resource busy|\bEBUSY\b/i, "文件或资源正忙"],
  [/broken pipe|\bEPIPE\b/i, "管道已断开"],
  [/connection refused|\bECONNREFUSED\b/i, "连接被拒绝"],
  [/connection reset(?: by peer)?|\bECONNRESET\b/i, "连接被重置"],
  [/connection (?:timed out|timeout)|\bETIMEDOUT\b/i, "连接超时"],
  [/\bENOTFOUND\b|getaddrinfo.*not found|no such host/i, "无法解析主机地址"],
  [/\bECONNABORTED\b|socket hang up/i, "网络连接异常断开"],
  // Only a terminal EOF is a dropped connection; "Unexpected EOF while parsing
  // JSON" is a syntax error and must keep its own wording.
  [/(?:^|:\s*)(?:unexpected )?EOF\.?$/i, "连接意外中断（EOF）"],
  [/^not found$/i, "找不到目标"],
];

function compactSingleLine(text: string, maxChars = MAX_SHORT_CHARS): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

function makeTranslation(
  shortText: string,
  messageText: string,
  complete: boolean,
): LocalErrorTranslation {
  return {
    short: compactSingleLine(shortText, MAX_SHORT_CHARS),
    message: messageText.trim(),
    complete,
  };
}

function translatePosixReason(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  for (const [pattern, label] of POSIX_REASON_RULES) {
    if (pattern.test(trimmed)) return label;
  }
  return undefined;
}

function translateHttpStatus(status: number): string | undefined {
  return HTTP_STATUS_ZH[status];
}

function translateNetworkCode(code: string): string | undefined {
  const upper = code.trim().toUpperCase();
  if (!upper) return undefined;
  if (upper.includes("SSL") || upper.includes("TLS") || upper.includes("CERT")) {
    if (upper.includes("HANDSHAKE")) return "TLS/SSL 握手失败";
    if (upper.includes("CERT")) return "TLS/SSL 证书校验失败";
    return "TLS/SSL 安全连接失败";
  }
  if (upper === "ECONNRESET") return "连接被重置";
  if (upper === "ECONNREFUSED") return "连接被拒绝";
  if (upper === "ETIMEDOUT" || upper === "UND_ERR_CONNECT_TIMEOUT" || upper === "UND_ERR_HEADERS_TIMEOUT") {
    return "连接超时";
  }
  if (upper === "ENOTFOUND" || upper === "EAI_AGAIN") return "域名解析失败";
  if (upper === "ECONNABORTED" || upper === "UND_ERR_SOCKET") return "连接异常断开";
  return undefined;
}

function isSimpleOpaqueDetail(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  return !needsErrorTranslation(trimmed);
}

/** A command-failure headline followed by whatever the command printed. */
function withCommandOutput(head: string, output: string, depth: number): LocalErrorTranslation {
  if (!output) return makeTranslation(head, head, true);
  // Stack frames stay verbatim anyway, so only the prose before them is sized.
  const prose = splitErrorForTranslation(output).head.trim();
  const isLong =
    prose.length > MAX_TRAILING_PROSE_CHARS || prose.split(/\r?\n/).length > MAX_TRAILING_PROSE_LINES;
  if (!/\n/.test(output)) {
    const inner = translateInner(output, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}\n${inner.message}`, isLong || inner.complete);
    }
  }
  return makeTranslation(head, `${head}\n${output}`, isLong || isSimpleOpaqueDetail(prose));
}

/**
 * Returns true when `text` (after trimming leading whitespace) begins with
 * `[System Error]`.
 */
export function isSystemErrorMessage(text: string): boolean {
  return text.trimStart().startsWith("[System Error]");
}

/**
 * Strips a leading `[System Error]` tag (and optional colon/whitespace) from
 * `text`. Returns `text.trim()` unchanged when no prefix is present.
 */
export function stripSystemErrorPrefix(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[System Error]")) return trimmed;
  return trimmed.slice("[System Error]".length).replace(/^[:：\s]+/, "").trim();
}

function extractErrorFromJsonRecord(record: Record<string, unknown>): {
  name?: string;
  code?: string;
  message?: string;
} | undefined {
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
  let code: string | undefined;
  if (typeof record.code === "string" && record.code.trim()) {
    code = record.code.trim();
  } else if (typeof record.code === "number" && Number.isFinite(record.code)) {
    code = String(record.code);
  }

  let message: string | undefined;
  if (typeof record.message === "string" && record.message.trim()) {
    message = record.message.trim();
  } else if (typeof record.detail === "string" && record.detail.trim()) {
    message = record.detail.trim();
  } else if (typeof record.error === "string" && record.error.trim()) {
    message = record.error.trim();
  } else if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) {
    const dataRec = record.data as Record<string, unknown>;
    if (typeof dataRec.message === "string" && dataRec.message.trim()) {
      message = dataRec.message.trim();
    } else if (typeof dataRec.error === "string" && dataRec.error.trim()) {
      message = dataRec.error.trim();
    }
    if (!code && (typeof dataRec.code === "string" || typeof dataRec.code === "number")) {
      code = String(dataRec.code).trim() || undefined;
    }
  } else if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
    const errRec = record.error as Record<string, unknown>;
    if (typeof errRec.message === "string" && errRec.message.trim()) {
      message = errRec.message.trim();
    }
    if (!code && (typeof errRec.code === "string" || typeof errRec.code === "number")) {
      code = String(errRec.code).trim() || undefined;
    }
    if (!code && typeof errRec.type === "string" && errRec.type.trim()) {
      code = errRec.type.trim();
    }
  }

  if (!message && !name) return undefined;
  return { name, code, message };
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not valid JSON.
  }
  return undefined;
}

/** The `message` of a JSON error body, so a status wrapper never prints the raw envelope. */
function readableDetail(rest: string): string {
  const parsed = tryParseJsonObject(rest);
  return (parsed && extractErrorFromJsonRecord(parsed)?.message) || rest;
}

function stripNonProseTokens(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/```[\s\S]*$/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\b(?:https?|wss?|viking|file):\/\/[^\s"'<>)\]]+/gi, " ")
    .replace(/(^|[\s"'(\[=,:])(?:~|\.{1,2})?(?:\/[\w.@+-]+)+(?:\.\.\.)?/g, "$1 ")
    .replace(/\b[A-Za-z]:\\[\w.\\ -]+/g, " ")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ")
    .replace(/\b(?:sha256:)?[0-9a-f]{16,}\b/gi, " ")
    .replace(
      /\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|ya?ml|py|rs|rb|go|java|cs|cpp|c|h|css|scss|html|md|txt|toml|sh|sql|lock|svg|png|jpe?g|pdf|log)\b/gi,
      " ",
    )
    .replace(/\b[A-Z][A-Z0-9_]{2,}\b/g, " ")
    .replace(/\b(?:[a-z][a-z\d]*[A-Z][A-Za-z\d]*|[A-Za-z\d]+(?:_[A-Za-z\d]+)+)\b/g, " ")
    .replace(PLACEHOLDER_TOKEN_RE, " ");
}

const BARE_CODE_LINE_PATTERNS: readonly RegExp[] = [
  /^(?:export\s+)?(?:const|let|var|val)\s+[\w$]+(?:\s*:[^=]+)?\s*=/,
  /^(?:export\s+)?(?:async\s+)?(?:function|def|fn|class|interface|type)\s+[\w$]+(?:\s*[<(={\[:]|\s+extends\b|\s+implements\b)/,
  /^(?:return|throw)\b.*;$/,
  /^(?:if|for|while|switch|catch)\s*\([^)]*\)\s*\{\s*$/,
  /^(?:import\s+[\w.{},*\s]+\s+from\s+['"][^'"]+['"]\s*;?|from\s+[\w.]+\s+import\s+[\w*, ]+)$/,
  /^[\w$]+(?:\.[\w$]+)+\([^)]*\)\s*;?$/,
];

const BARE_CODE_SCAFFOLD_RE = /^(?:[{}[\](),;]+|\/\/.*|#.*)$/;

function isBareCodeSnippet(text: string): boolean {
  if (CJK_RE.test(text)) return false;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  const isStmt = (line: string) => BARE_CODE_LINE_PATTERNS.some((re) => re.test(line));
  return lines.some(isStmt) && lines.every((line) => isStmt(line) || BARE_CODE_SCAFFOLD_RE.test(line));
}

/**
 * Returns true when `text` is predominantly English error/diagnostic prose
 * worth translating to Simplified Chinese. Already-Chinese text, empty text,
 * pure paths/URLs/identifiers/codes, and bare code snippets return false.
 */
export function needsErrorTranslation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  if (isBareCodeSnippet(trimmed)) return false;

  const jsonObj = tryParseJsonObject(trimmed);
  if (jsonObj !== undefined) {
    const extracted = extractErrorFromJsonRecord(jsonObj);
    if (!extracted?.message) return false;
    return needsErrorTranslation(extracted.message);
  }

  const prose = stripNonProseTokens(trimmed);
  const cjkCount = (prose.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latinCount = (prose.match(/[A-Za-z]/g) ?? []).length;
  if (latinCount < 3) return false;
  if (cjkCount >= 2 && cjkCount >= latinCount * 0.25) return false;

  const words = prose.match(/[A-Za-z][A-Za-z'-]{1,}/g) ?? [];
  if (words.length === 0) return false;
  if (words.length === 1 && words[0]!.length < 4) return false;
  return true;
}

function matchJsonEnvelope(raw: string, depth: number): LocalErrorTranslation | undefined {
  const statusJsonMatch = /^(\d{3})\s*:\s*(\{[\s\S]*\})$/.exec(raw);
  if (statusJsonMatch !== null) {
    const status = Number(statusJsonMatch[1]);
    const parsed = tryParseJsonObject(statusJsonMatch[2]!);
    if (parsed !== undefined) {
      const extracted = extractErrorFromJsonRecord(parsed);
      const statusZh = translateHttpStatus(status);
      const innerMsg = extracted?.message;
      const innerTrans = innerMsg ? translateInner(innerMsg, depth + 1) : undefined;
      if (innerTrans !== undefined) {
        const prefix = statusZh ? `请求失败（HTTP ${status} ${statusZh}）` : `请求失败（HTTP ${status}）`;
        const full = `${prefix}：${innerTrans.message}`;
        return makeTranslation(`${prefix}：${innerTrans.short}`, full, innerTrans.complete);
      }
      if (statusZh) {
        const codePart = extracted?.code ? ` [${extracted.code}]` : "";
        const head = `请求失败（HTTP ${status} ${statusZh}${codePart}）`;
        if (!innerMsg) {
          return makeTranslation(head, head, true);
        }
        return makeTranslation(
          `${head}：${innerMsg}`,
          `${head}：${innerMsg}`,
          isSimpleOpaqueDetail(innerMsg),
        );
      }
    }
  }

  const parsed = tryParseJsonObject(raw);
  if (parsed !== undefined) {
    const extracted = extractErrorFromJsonRecord(parsed);
    if (!extracted) return undefined;
    const innerMsg = extracted.message;
    const innerTrans = innerMsg ? translateInner(innerMsg, depth + 1) : undefined;
    const isApiError = extracted.name === "APIError";
    const isUnknownError = extracted.name === "UnknownError";

    if (innerTrans !== undefined) {
      if (isApiError) {
        return makeTranslation(
          `API 错误：${innerTrans.short}`,
          `API 错误：${innerTrans.message}`,
          innerTrans.complete,
        );
      }
      if (isUnknownError) {
        return makeTranslation(
          `未知错误：${innerTrans.short}`,
          `未知错误：${innerTrans.message}`,
          innerTrans.complete,
        );
      }
      return innerTrans;
    }

    if (isApiError && innerMsg) {
      const codePart = extracted.code ? `（${extracted.code}）` : "";
      return makeTranslation(
        `API 错误${codePart}：${innerMsg}`,
        `API 错误${codePart}：${innerMsg}`,
        isSimpleOpaqueDetail(innerMsg),
      );
    }
    if (isUnknownError && innerMsg) {
      const posix = translatePosixReason(innerMsg);
      if (posix) {
        return makeTranslation(`未知错误：${posix}`, `未知错误：${posix}（${innerMsg}）`, true);
      }
      return makeTranslation(
        `未知错误：${innerMsg}`,
        `未知错误：${innerMsg}`,
        isSimpleOpaqueDetail(innerMsg),
      );
    }
  }
  return undefined;
}

function matchFileAccessError(raw: string): LocalErrorTranslation | undefined {
  // AGY / Go style: `failed to access file: stat /home/yywl/magpie/co...`,
  // `failed to read file: open /etc/shadow: permission denied`, `failed to write file: ...`
  const fileOpMatch = /^failed to (access|read|write|open|create|delete|remove|edit|stat) file:\s*(.+)$/i.exec(raw);
  if (fileOpMatch !== null) {
    const fileVerbMap: Record<string, string> = {
      access: "无法访问文件",
      read: "无法读取文件",
      write: "无法写入文件",
      open: "无法打开文件",
      create: "无法创建文件",
      delete: "无法删除文件",
      remove: "无法删除文件",
      edit: "无法编辑文件",
      stat: "无法获取文件信息",
    };
    const actionZh = fileVerbMap[fileOpMatch[1]!.toLowerCase()] ?? "无法访问文件";
    const rest = fileOpMatch[2]!.trim();
    const goOpWithReason = /^(l?stat|open|read|write|mkdir|remove|rename)\s+(.+):\s+([^:]+)$/.exec(rest);
    if (goOpWithReason !== null) {
      const op = goOpWithReason[1]!;
      const target = goOpWithReason[2]!.trim();
      const rawReason = goOpWithReason[3]!.trim();
      const reasonZh = translatePosixReason(rawReason);
      if (reasonZh) {
        return makeTranslation(
          `${actionZh}：${reasonZh}（${target}）`,
          `${actionZh}：${reasonZh}（${op} ${target}）`,
          true,
        );
      }
      return makeTranslation(
        `${actionZh}（${target}）：${rawReason}`,
        `${actionZh}（${op} ${target}）：${rawReason}`,
        isSimpleOpaqueDetail(rawReason),
      );
    }
    const goOpBare = /^(l?stat|open|read|write)\s+(.+)$/.exec(rest);
    if (goOpBare !== null) {
      const op = goOpBare[1]!;
      const target = goOpBare[2]!.trim();
      return makeTranslation(
        `${actionZh}：${target}`,
        `${actionZh}（${op} ${target}）`,
        true,
      );
    }
    const reasonZh = translatePosixReason(rest);
    if (reasonZh) {
      return makeTranslation(`${actionZh}：${reasonZh}`, `${actionZh}：${reasonZh}`, true);
    }
    return makeTranslation(
      `${actionZh}：${rest}`,
      `${actionZh}：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // AGY workflow script read failure: `failed to read workflow script "<path>": lstat <path>: no such file or directory`
  const workflowReadMatch = /^failed to read workflow script\s+"([^"]+)":\s*(.+)$/i.exec(raw);
  if (workflowReadMatch !== null) {
    const scriptPath = workflowReadMatch[1]!;
    const rest = workflowReadMatch[2]!.trim();
    const reasonZh = translatePosixReason(rest);
    if (reasonZh) {
      return makeTranslation(
        `无法读取工作流脚本：${reasonZh}（${scriptPath}）`,
        `无法读取工作流脚本 "${scriptPath}"：${reasonZh}`,
        true,
      );
    }
    return makeTranslation(
      `无法读取工作流脚本 "${scriptPath}"：${rest}`,
      `无法读取工作流脚本 "${scriptPath}"：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // AGY / Claude direct file / path errors
  const fileDoesNotExistCwd =
    /^file does not exist\.\s*Note:\s*your current working directory is\s+(.+?)\.?$/i.exec(raw);
  if (fileDoesNotExistCwd !== null) {
    const cwd = fileDoesNotExistCwd[1]!.trim();
    return makeTranslation(
      "文件不存在",
      `文件不存在（当前工作目录：${cwd}）`,
      true,
    );
  }
  if (/^file does not exist\.?$/i.test(raw)) {
    return makeTranslation("文件不存在", "文件不存在", true);
  }
  if (/^path is a directory, not a file\.?$/i.test(raw)) {
    return makeTranslation("路径是目录而非文件", "路径是目录而非文件", true);
  }

  // Claude device/process file restriction: `Cannot use '/proc/1/mem': it is or leads to a device or process file.`
  const deviceFileMatch =
    /^Cannot use\s+['"]([^'"]+)['"]:\s*it is or leads to a device or process file\.?$/i.exec(raw);
  if (deviceFileMatch !== null) {
    const target = deviceFileMatch[1]!;
    return makeTranslation(
      `不能使用设备或进程文件（${target}）`,
      `无法使用 '${target}'：该路径是或指向设备或进程文件`,
      true,
    );
  }

  // Claude Read token limit exceeded
  const tokenLimitMatch =
    /^File content \((\d[\d,]*)\s*tokens\)\s+exceeds maximum allowed tokens \((\d[\d,]*)\)\.(?:\s*Use offset and limit parameters[\s\S]*)?$/i.exec(
      raw,
    );
  if (tokenLimitMatch !== null) {
    const actual = tokenLimitMatch[1]!;
    const limit = tokenLimitMatch[2]!;
    return makeTranslation(
      `文件内容超出读取上限（${actual} / ${limit} tokens）`,
      `文件内容（${actual} tokens）超过允许上限（${limit} tokens），请使用 offset 和 limit 分段读取，或搜索特定内容`,
      true,
    );
  }

  // Claude Edit multiple matches when replace_all is false
  const foundMatchesEdit =
    /^Found\s+(\d+)\s+matches of the string to replace,\s*but replace_all is false\.(?:\s*To replace all occurrences,[^\n]*)?(?:\r?\nString:\s*([\s\S]+))?$/i.exec(
      raw,
    );
  if (foundMatchesEdit !== null) {
    const count = foundMatchesEdit[1]!;
    const snippet = foundMatchesEdit[2]?.trim();
    return makeTranslation(
      `找到 ${count} 处匹配，但 replace_all 为 false`,
      snippet
        ? `找到 ${count} 处要替换的文本，但 replace_all 为 false；请设置 replace_all 为 true，或提供更多上下文以唯一匹配\nString: ${snippet}`
        : `找到 ${count} 处要替换的文本，但 replace_all 为 false；请设置 replace_all 为 true，或提供更多上下文以唯一匹配`,
      true,
    );
  }

  // Node.js / Claude fs EISDIR error: `EISDIR: illegal operation on a directory, read '/tmp/foo'`
  const eisdirMatch =
    /^EISDIR:\s*illegal operation on a directory(?:,\s*([A-Za-z_]+)(?:\s+'([^']+)'|\s+"([^"]+)"|\s+([^\s]+))?)?\.?$/i.exec(
      raw,
    );
  if (eisdirMatch !== null) {
    const rawOp = eisdirMatch[1]?.toLowerCase() ?? "";
    const target = (eisdirMatch[2] ?? eisdirMatch[3] ?? eisdirMatch[4] ?? "").trim();
    const opMap: Record<string, string> = {
      read: "按文件读取",
      open: "按文件打开",
      write: "按文件写入",
      unlink: "删除",
      rm: "删除",
      remove: "删除",
      rename: "重命名",
    };
    const opZh = opMap[rawOp] ?? "执行该操作";
    if (target !== "") {
      return makeTranslation(
        `目标是目录，无法${opZh}（${target}）`,
        `目标是目录而非文件，无法${opZh} '${target}'（EISDIR）`,
        true,
      );
    }
    return makeTranslation(
      `目标是目录，无法${opZh}`,
      `目标是目录而非文件，无法${opZh}（EISDIR）`,
      true,
    );
  }

  // Generic Node.js / Claude fs errors: `EACCES: permission denied, open '/etc/shadow'`, `ENOENT: ...`
  const nodeFsMatch =
    /^(EACCES|ENOENT|EPERM|ENOTDIR|ENOSPC|EEXIST|EROFS|EBUSY|EMFILE|ENAMETOOLONG|EIO):\s*([^,\n]+?)(?:,\s*([A-Za-z_]+)(?:\s+'([^']+)'|\s+"([^"]+)"|\s+([^\s]+))?)?\.?$/.exec(
      raw,
    );
  if (nodeFsMatch !== null) {
    const code = nodeFsMatch[1]!;
    const rawDesc = nodeFsMatch[2]!.trim();
    const rawOp = nodeFsMatch[3]?.toLowerCase() ?? "";
    const target = (nodeFsMatch[4] ?? nodeFsMatch[5] ?? nodeFsMatch[6] ?? "").trim();
    const reasonZh = translatePosixReason(code) ?? translatePosixReason(rawDesc);
    if (reasonZh) {
      const opMap: Record<string, string> = {
        open: "打开",
        read: "读取",
        write: "写入",
        stat: "访问",
        lstat: "访问",
        scandir: "读取目录",
        mkdir: "创建目录",
        rmdir: "删除目录",
        unlink: "删除",
        rm: "删除",
        rename: "重命名",
        copyfile: "复制",
        chmod: "修改权限",
        chown: "修改归属",
      };
      const opZh = rawOp ? (opMap[rawOp] ?? rawOp) : "";
      if (target !== "" && opZh !== "") {
        return makeTranslation(
          `无法${opZh} '${target}'：${reasonZh}（${code}）`,
          `无法${opZh} '${target}'：${reasonZh}（${code}: ${rawOp}）`,
          true,
        );
      }
      if (target !== "") {
        return makeTranslation(
          `${reasonZh}：'${target}'（${code}）`,
          `${reasonZh}：'${target}'（${code}）`,
          true,
        );
      }
      if (opZh !== "") {
        return makeTranslation(
          `无法${opZh}：${reasonZh}（${code}）`,
          `无法${opZh}：${reasonZh}（${code}: ${rawOp}）`,
          true,
        );
      }
      return makeTranslation(`${reasonZh}（${code}）`, `${reasonZh}（${code}）`, true);
    }
  }

  const fileMovedMatch =
    /^([^\s"'<>]+)\s+does not exist;\s*the file may have been moved,\s*renamed,\s*or deleted\.?$/i.exec(raw);
  if (fileMovedMatch !== null) {
    const target = fileMovedMatch[1]!;
    return makeTranslation(
      `文件不存在：${target}`,
      `文件 ${target} 不存在（可能已被移动、重命名或删除）`,
      true,
    );
  }

  const cwdMissing = /^cwd does not exist:\s*(.+)$/i.exec(raw);
  if (cwdMissing !== null) {
    const dirPath = cwdMissing[1]!.trim();
    return makeTranslation(`工作目录不存在：${dirPath}`, `工作目录不存在：${dirPath}`, true);
  }

  const lineRangeOrder =
    /^invalid line range:\s*StartLine\s+(\d+)\s+is greater than\s+EndLine\s+(\d+)\.?$/i.exec(raw);
  if (lineRangeOrder !== null) {
    const startLine = lineRangeOrder[1]!;
    const endLine = lineRangeOrder[2]!;
    return makeTranslation(
      `行号范围无效：StartLine ${startLine} 大于 EndLine ${endLine}`,
      `行号范围无效：StartLine ${startLine} 大于 EndLine ${endLine}`,
      true,
    );
  }
  const lineRangeGeneric = /^invalid line range:\s*(.+)$/i.exec(raw);
  if (lineRangeGeneric !== null) {
    const detail = lineRangeGeneric[1]!.trim();
    return makeTranslation(
      `行号范围无效：${detail}`,
      `行号范围无效：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  // AGY edit target mismatch
  if (
    /^target content not found in the file;\s*the Target must exactly match existing file text,\s*including whitespace\.?$/i.test(
      raw,
    )
  ) {
    return makeTranslation(
      "文件中未找到目标文本（需精确匹配内容与空白）",
      "文件中未找到目标文本；Target 必须与现有文件内容完全匹配（包括空白字符）",
      true,
    );
  }
  const targetNotFoundPath =
    /^target content not found in (?:the )?file(?:\s+"([^"]+)"|:\s*(.+))\.?$/i.exec(raw);
  if (targetNotFoundPath !== null) {
    const quotedPath = targetNotFoundPath[1]?.trim();
    const detail = targetNotFoundPath[2]?.trim();
    if (quotedPath) {
      return makeTranslation(
        `在 "${quotedPath}" 中未找到目标文本`,
        `在 "${quotedPath}" 中未找到目标文本`,
        true,
      );
    }
    if (detail) {
      return makeTranslation(
        `文件中未找到目标文本：${detail}`,
        `文件中未找到目标文本：${detail}`,
        isSimpleOpaqueDetail(detail),
      );
    }
  }
  if (/^target content not found in the file\.?$/i.test(raw)) {
    return makeTranslation("文件中未找到目标文本", "文件中未找到目标文本", true);
  }

  // AGY write_file already exists
  const alreadyExistsOverwrite =
    /^(.+?)\s+already exists\.\s*To overwrite it,\s*retry with Overwrite=true(?:\.\s*To edit it,\s*view its contents first and use a code edit tool\.\s*Otherwise,\s*choose a different file name)?\.?$/i.exec(
      raw,
    );
  if (alreadyExistsOverwrite !== null) {
    const target = alreadyExistsOverwrite[1]!.trim();
    const hasEditHint = /To edit it,/i.test(raw);
    return makeTranslation(
      `文件已存在（${target}），需设置 Overwrite=true 覆盖`,
      hasEditHint
        ? `文件 ${target} 已存在。如需覆盖请设置 Overwrite=true 重试；如需编辑请先查看内容再使用代码编辑工具，否则请换用其他文件名`
        : `文件 ${target} 已存在，如需覆盖请设置 Overwrite=true 重试`,
      true,
    );
  }

  // Bare Go fs error: `stat <path>: no such file or directory`
  const bareGoOp = /^(l?stat|open|read|write|mkdir|remove)\s+((?:~|\.{1,2})?\/[^\s:]+|[A-Za-z]:\\[^\s:]+):\s*(.+)$/.exec(raw);
  if (bareGoOp !== null) {
    const op = bareGoOp[1]!;
    const target = bareGoOp[2]!.trim();
    const rawReason = bareGoOp[3]!.trim();
    const reasonZh = translatePosixReason(rawReason);
    if (reasonZh) {
      const opLabel: Record<string, string> = {
        stat: "访问文件",
        lstat: "访问文件",
        open: "打开文件",
        read: "读取文件",
        write: "写入文件",
        mkdir: "创建目录",
        remove: "删除文件",
      };
      const action = opLabel[op] ?? "操作文件";
      return makeTranslation(
        `无法${action}：${reasonZh}（${target}）`,
        `无法${action}：${reasonZh}（${op} ${target}）`,
        true,
      );
    }
  }

  // DSH: `cannot read "<path>": not found` / `cannot write ...` / `cannot edit ...`
  const cannotFileMatch = /^cannot (read|write|edit|delete|remove|open|access)\s+"([^"]+)":\s*(.+)$/i.exec(raw);
  if (cannotFileMatch !== null) {
    const verbMap: Record<string, string> = {
      read: "读取",
      write: "写入",
      edit: "编辑",
      delete: "删除",
      remove: "删除",
      open: "打开",
      access: "访问",
    };
    const verb = verbMap[cannotFileMatch[1]!.toLowerCase()] ?? "操作";
    const filePath = cannotFileMatch[2]!;
    const rawReason = cannotFileMatch[3]!.trim();
    const reasonZh = translatePosixReason(rawReason) ?? matchFixedMessage(rawReason)?.message;
    if (reasonZh) {
      return makeTranslation(
        `无法${verb} "${filePath}"：${reasonZh}`,
        `无法${verb} "${filePath}"：${reasonZh}`,
        true,
      );
    }
    return makeTranslation(
      `无法${verb} "${filePath}"：${rawReason}`,
      `无法${verb} "${filePath}"：${rawReason}`,
      isSimpleOpaqueDetail(rawReason),
    );
  }

  // DSH edit mismatch: `old_string matched 2 times in "<path>"; provide a more specific old_string or set replace_all to true`
  const multiMatch = /^old_string matched (\d+) times in "([^"]+)";\s*provide a more specific old_string or set replace_all to true\.?$/i.exec(raw);
  if (multiMatch !== null) {
    const count = multiMatch[1]!;
    const filePath = multiMatch[2]!;
    return makeTranslation(
      `old_string 在 "${filePath}" 中匹配到 ${count} 处`,
      `old_string 在 "${filePath}" 中匹配到 ${count} 处，请提供更具体的片段或设置 replace_all 为 true`,
      true,
    );
  }

  const notFoundEdit = /^old_string (?:was )?not found in "([^"]+)"\.?$/i.exec(raw);
  if (notFoundEdit !== null) {
    return makeTranslation(
      `在 "${notFoundEdit[1]}" 中未找到要替换的 old_string`,
      `在 "${notFoundEdit[1]}" 中未找到要替换的 old_string`,
      true,
    );
  }

  const stringNotFound = /^String to replace not found in file\.?(?:\r?\nString:\s*([\s\S]+))?$/i.exec(raw);
  if (stringNotFound !== null) {
    const snippet = stringNotFound[1]?.trim();
    return makeTranslation(
      "文件中未找到要替换的文本",
      snippet ? `文件中未找到要替换的文本\nString: ${snippet}` : "文件中未找到要替换的文本",
      true,
    );
  }
  if (/^File has not been read yet\.?/i.test(raw)) {
    return makeTranslation("编辑前尚未读取该文件", "编辑前尚未读取该文件，请先读取后再修改", true);
  }
  if (/^File has been modified since read\.?/i.test(raw)) {
    return makeTranslation("文件在读取后已被修改", "文件在读取后已被修改，请重新读取后再编辑", true);
  }

  // DSH glob/grep search failed
  const searchFail = /^(glob|grep) search failed \(exit (\d+)\):\s*([\s\S]+)$/i.exec(raw);
  if (searchFail !== null) {
    const kindZh = searchFail[1]!.toLowerCase() === "glob" ? "文件匹配搜索" : "内容搜索";
    const exitCode = searchFail[2]!;
    const detail = searchFail[3]!.trim();
    const rgMatch = /^rg:\s*([^:\n]+):\s*([\s\S]+)$/.exec(detail);
    if (rgMatch !== null) {
      const target = rgMatch[1]!.trim();
      const rgDetail = rgMatch[2]!.trim();
      const reasonZh = translatePosixReason(rgDetail);
      const osErrMatch = /\(os error \d+\)/i.exec(rgDetail);
      const osSuffix = osErrMatch ? ` ${osErrMatch[0]}` : "";
      if (reasonZh) {
        return makeTranslation(
          `${kindZh}失败（退出码 ${exitCode}）：${target} ${reasonZh}`,
          `${kindZh}失败（退出码 ${exitCode}）：${target} ${reasonZh}${osSuffix}`,
          true,
        );
      }
      return makeTranslation(
        `${kindZh}失败（退出码 ${exitCode}）：${target}`,
        `${kindZh}失败（退出码 ${exitCode}）：rg: ${target}: ${rgDetail}`,
        isSimpleOpaqueDetail(rgDetail),
      );
    }
    const reasonZh = translatePosixReason(detail);
    if (reasonZh) {
      return makeTranslation(
        `${kindZh}失败（退出码 ${exitCode}）：${reasonZh}`,
        `${kindZh}失败（退出码 ${exitCode}）：${reasonZh}`,
        true,
      );
    }
    return makeTranslation(
      `${kindZh}失败（退出码 ${exitCode}）：${detail}`,
      `${kindZh}失败（退出码 ${exitCode}）：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  // NOT_FOUND: Directory not found: viking://...
  const dirNotFound = /^NOT_FOUND:\s*Directory not found:\s*(.+)$/i.exec(raw);
  if (dirNotFound !== null) {
    const target = dirNotFound[1]!.trim();
    return makeTranslation(
      `找不到目录：${target}`,
      `找不到目录（NOT_FOUND）：${target}`,
      true,
    );
  }
  const fileNotFoundTag = /^NOT_FOUND:\s*File not found:\s*(.+)$/i.exec(raw);
  if (fileNotFoundTag !== null) {
    const target = fileNotFoundTag[1]!.trim();
    return makeTranslation(
      `找不到文件：${target}`,
      `找不到文件（NOT_FOUND）：${target}`,
      true,
    );
  }
  const genericNotFoundTag = /^NOT_FOUND:\s*(.+)$/i.exec(raw);
  if (genericNotFoundTag !== null) {
    const rest = genericNotFoundTag[1]!.trim();
    return makeTranslation(
      `未找到目标（NOT_FOUND）：${rest}`,
      `未找到目标（NOT_FOUND）：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  return undefined;
}

function matchWebAndNetworkError(raw: string, depth: number): LocalErrorTranslation | undefined {
  // Claude web fetch domain safety check failure
  const domainVerify =
    /^Unable to verify if domain\s+([^\s]+)\s+is safe to fetch\.(?:\s*This may be due to network restrictions or enterprise security policies blocking\s+([^\s]+?)\.?)?$/i.exec(
      raw,
    );
  if (domainVerify !== null) {
    const domain = domainVerify[1]!;
    const blockedHost = domainVerify[2]?.trim();
    const detail = blockedHost
      ? `无法验证域名 ${domain} 是否可安全抓取，可能是网络限制或企业安全策略拦截了 ${blockedHost}`
      : `无法验证域名 ${domain} 是否可安全抓取`;
    return makeTranslation(
      `无法验证该域名是否可安全抓取（${domain}）`,
      detail,
      true,
    );
  }

  // cross-origin redirect to <url> is not followed automatically; retry against that URL directly
  const redirectMatch =
    /^cross-origin redirect to (\S+) is not followed automatically;\s*retry against that URL directly\.?$/i.exec(
      raw,
    );
  if (redirectMatch !== null) {
    const url = redirectMatch[1]!;
    return makeTranslation(
      `未自动跟随跨域重定向至 ${url}`,
      `不会自动跟随跨域重定向至 ${url}，请直接请求该 URL`,
      true,
    );
  }

  // web fetch failed: the network request failed (<CODE>): ...
  const webNetFail = /^web fetch failed:\s*the network request failed \(([^)]+)\)(?::\s*([\s\S]*))?$/i.exec(raw);
  if (webNetFail !== null) {
    const code = webNetFail[1]!.trim();
    const detail = (webNetFail[2] ?? "").trim();
    const codeZh = translateNetworkCode(code) ?? "网络请求失败";
    const head = `网页抓取失败：${codeZh}（${code}）`;
    const msg = detail ? `${head}：${detail}` : head;
    return makeTranslation(head, msg, true);
  }

  // web fetch failed: the connection was interrupted (<CODE>): ...
  const webInterrupted = /^web fetch failed:\s*the connection was interrupted \(([^)]+)\)(?::\s*([\s\S]*))?$/i.exec(raw);
  if (webInterrupted !== null) {
    const code = webInterrupted[1]!.trim();
    const detail = (webInterrupted[2] ?? "").trim();
    const head = `网页抓取失败：连接被中断（${code}）`;
    const msg = detail ? `${head}：${detail}` : head;
    return makeTranslation(head, msg, true);
  }

  // Generic `web fetch failed: <rest>`
  const webGeneric = /^web fetch failed:\s*([\s\S]+)$/i.exec(raw);
  if (webGeneric !== null) {
    const rest = webGeneric[1]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `网页抓取失败：${inner.short}`,
        `网页抓取失败：${inner.message}`,
        inner.complete,
      );
    }
    const posix = translatePosixReason(rest);
    if (posix) {
      return makeTranslation(`网页抓取失败：${posix}`, `网页抓取失败：${posix}（${rest}）`, true);
    }
    return makeTranslation(
      `网页抓取失败：${rest}`,
      `网页抓取失败：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  return undefined;
}

function matchArgsAndMcpError(raw: string, depth: number): LocalErrorTranslation | undefined {
  // Claude InputValidationError: `InputValidationError: Invalid arguments for tool Edit: old_string is required`
  // MCP SDK (zod) wording: `Input validation error: Invalid arguments for tool x: f: Invalid input: ...`
  const inputValidation =
    /^(?:(?:InputValidationError|Input validation error):\s*)?Invalid arguments for tool\s+([^\s:]+):\s*([\s\S]+)$/i.exec(
      raw,
    );
  if (inputValidation !== null) {
    const toolName = inputValidation[1]!;
    const detail = inputValidation[2]!.trim();
    const fieldReq = /^([^\s]+)\s+is required\.?$/i.exec(detail);
    if (fieldReq !== null) {
      const field = fieldReq[1]!;
      return makeTranslation(
        `工具 ${toolName} 参数无效：缺少必填参数 ${field}`,
        `工具 ${toolName} 参数校验失败：缺少必填参数 ${field}`,
        true,
      );
    }
    // A row headline translates only the first line, which may stop at `[` or `{`.
    if (/^[[{]$/.test(detail)) {
      const head = `工具 ${toolName} 参数校验失败`;
      return makeTranslation(head, head, true);
    }
    const inner = describeSchemaIssues(detail) ?? translateInner(detail, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `工具 ${toolName} 参数无效：${inner.short}`,
        `工具 ${toolName} 参数校验失败：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `工具 ${toolName} 参数校验失败：${detail}`,
      `工具 ${toolName} 参数校验失败：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  // invalid arguments: missing required property "description"
  const missingProp = /^invalid arguments:\s*missing required property\s+"([^"]+)"\.?$/i.exec(raw);
  if (missingProp !== null) {
    const prop = missingProp[1]!;
    return makeTranslation(
      `参数无效：缺少必填字段 "${prop}"`,
      `参数无效：缺少必填字段 "${prop}"`,
      true,
    );
  }
  const invalidArgs = /^invalid arguments:\s*([\s\S]+)$/i.exec(raw);
  if (invalidArgs !== null) {
    const detail = invalidArgs[1]!.trim();
    const inner = translateInner(detail, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `参数无效：${inner.short}`,
        `参数无效：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `参数无效：${detail}`,
      `参数无效：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  // DSH MCP gateway: `mcp: server/tool reported an error: <body>`; the Go MCP
  // client: `calling "tools/call": <body>`.
  const mcpReported = /^mcp:\s*(\S+) reported an error:\s*([\s\S]+)$/i.exec(raw);
  const goCall = mcpReported === null ? /^calling "([\w/]+)":\s*([\s\S]+)$/.exec(raw) : null;
  if (mcpReported !== null || goCall !== null) {
    const [, name, body] = (mcpReported ?? goCall)!;
    const head = mcpReported !== null ? `MCP 工具 ${name} 返回错误` : `调用 ${name} 失败`;
    // Browser tools open their body with a markdown `### Error` heading.
    const rest = body!.trim().replace(/^#+[ \t]*Error[ \t]*(?:\r?\n\s*|$)/i, "");
    if (rest === "") return makeTranslation(head, head, true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    const detail = readableDetail(rest);
    return makeTranslation(`${head}：${detail}`, `${head}：${detail}`, isSimpleOpaqueDetail(detail));
  }

  // unknown tool "report_progress"
  const unknownTool = /^unknown tool\s+"([^"]+)"\.?$/i.exec(raw);
  if (unknownTool !== null) {
    return makeTranslation(
      `未知工具 "${unknownTool[1]}"`,
      `未知工具 "${unknownTool[1]}"`,
      true,
    );
  }

  // mcp: unknown server "server_browser"; configured: paseo
  const mcpUnknownServer = /^mcp:\s*unknown server\s+"([^"]+)"(?:;\s*configured:\s*(.+))?$/i.exec(raw);
  if (mcpUnknownServer !== null) {
    const server = mcpUnknownServer[1]!;
    const configured = mcpUnknownServer[2]?.trim();
    const suffix = configured ? `（已配置：${configured}）` : "";
    return makeTranslation(
      `MCP 未知服务 "${server}"${suffix}`,
      `MCP 错误：未知服务 "${server}"${suffix}`,
      true,
    );
  }

  // mcp: tools/call canceled
  if (/^mcp:\s*tools\/call cancell?ed\.?$/i.test(raw)) {
    return makeTranslation("MCP 工具调用已取消", "MCP 工具调用已取消（tools/call canceled）", true);
  }

  // mcp: Tool speak not found (-32602)
  const mcpToolNotFound = /^(?:mcp:\s*)?Tool\s+(\S+)\s+not found(?:\s*\((-?\d+)\))?\.?$/i.exec(raw);
  if (mcpToolNotFound !== null) {
    const toolName = mcpToolNotFound[1]!;
    const code = mcpToolNotFound[2];
    const codeSuffix = code ? `（${code}）` : "";
    return makeTranslation(
      `找不到 MCP 工具 ${toolName}${codeSuffix}`,
      `MCP 错误：找不到工具 ${toolName}${codeSuffix}`,
      true,
    );
  }

  // mcp: "server" is required when several are configured (...)
  const mcpServerRequired = /^mcp:\s*"server" is required when several are configured(?:\s*\(([^)]+)\))?\.?$/i.exec(raw);
  if (mcpServerRequired !== null) {
    const configured = mcpServerRequired[1]?.trim();
    const suffix = configured ? `（${configured}）` : "";
    return makeTranslation(
      `已配置多个 MCP 服务，需指定 "server" 参数`,
      `MCP 错误：已配置多个服务，必须指定 "server" 参数${suffix}`,
      true,
    );
  }

  // AGY MCP permission / resource errors
  const toolNotEnabledForServer =
    /^(?:declaring permissions:\s*)?(?:model output error:\s*)?(?:invalid tool call error\s*\([^)]+\)\s*)?tool\s+(\S+)\s+is not enabled for server\s+(\S+)\.?$/i.exec(
      raw,
    );
  if (toolNotEnabledForServer !== null) {
    const toolName = toolNotEnabledForServer[1]!;
    const serverName = toolNotEnabledForServer[2]!;
    return makeTranslation(
      `MCP 服务 ${serverName} 未启用工具 ${toolName}`,
      `MCP 服务 ${serverName} 未启用工具 ${toolName}`,
      true,
    );
  }

  const serverNotAllowed = /^server\s+(\S+)\s+is not allowed in this context\.?$/i.exec(raw);
  if (serverNotAllowed !== null) {
    const serverName = serverNotAllowed[1]!;
    return makeTranslation(
      `当前上下文不允许访问服务 ${serverName}`,
      `当前上下文不允许访问服务 ${serverName}`,
      true,
    );
  }

  const readResourceUnknown =
    /^failed to read resource\s+(\S+):\s*calling\s+"resources\/read":\s*Unknown resource(?::\s*(.+))?$/i.exec(
      raw,
    );
  if (readResourceUnknown !== null) {
    const uri = readResourceUnknown[1]!;
    return makeTranslation(
      `无法读取资源：未找到 ${uri}`,
      `无法读取资源 ${uri}：未知资源（Unknown resource）`,
      true,
    );
  }

  const readResourceGeneric = /^failed to read resource\s+(\S+):\s*([\s\S]+)$/i.exec(raw);
  if (readResourceGeneric !== null) {
    const uri = readResourceGeneric[1]!;
    const rest = readResourceGeneric[2]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `无法读取资源 ${uri}：${inner.short}`,
        `无法读取资源 ${uri}：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `无法读取资源 ${uri}：${rest}`,
      `无法读取资源 ${uri}：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // Codex MCP startup / handshake / auth errors
  const mcpHandshake = /^MCP handshake failed(?:\s*[:：-]\s*([\s\S]*))?\.?$/i.exec(raw);
  if (mcpHandshake !== null) {
    const rest = (mcpHandshake[1] ?? "").trim();
    if (!rest) return makeTranslation("MCP 握手失败", "MCP 握手失败", true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `MCP 握手失败：${inner.short}`,
        `MCP 握手失败：${inner.message}`,
        inner.complete,
      );
    }
    const posix = translatePosixReason(rest);
    if (posix) {
      return makeTranslation(`MCP 握手失败：${posix}`, `MCP 握手失败：${posix}（${rest}）`, true);
    }
    return makeTranslation(
      `MCP 握手失败：${rest}`,
      `MCP 握手失败：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // MCP error -32xxx: ...
  const mcpRpcCode = /^MCP error\s+(-?\d+):\s*([\s\S]+)$/i.exec(raw);
  if (mcpRpcCode !== null) {
    const code = mcpRpcCode[1]!;
    const rest = mcpRpcCode[2]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `MCP 错误（${code}）：${inner.short}`,
        `MCP 错误（${code}）：${inner.message}`,
        inner.complete,
      );
    }
    const mcpReasonPatterns: ReadonlyArray<readonly [RegExp, string]> = [
      [/^Connection closed\.?$/i, "连接已关闭"],
      [/^Request timed out\.?$/i, "请求超时"],
      [/^Not connected\.?$/i, "尚未建立连接"],
      [/^Transport closed\.?$/i, "传输通道已关闭"],
      [/^Resource not found\.?$/i, "资源不存在"],
      [/^Server not initialized\.?$/i, "服务端尚未初始化"],
      [/^(?:Request )?cancell?ed\.?$/i, "请求已取消"],
    ];
    for (const [pattern, reasonZh] of mcpReasonPatterns) {
      if (pattern.test(rest)) {
        return makeTranslation(
          `MCP 错误（${code}）：${reasonZh}`,
          `MCP 错误（${code}）：${reasonZh}（${rest}）`,
          true,
        );
      }
    }
    const posix = translatePosixReason(rest);
    if (posix) {
      return makeTranslation(
        `MCP 错误（${code}）：${posix}`,
        `MCP 错误（${code}）：${posix}（${rest}）`,
        true,
      );
    }
    const knownCodeLabel: Record<string, string> = {
      "-32700": "JSON 解析错误",
      "-32600": "无效请求",
      "-32601": "方法不存在",
      "-32602": "参数无效",
      "-32603": "内部错误",
      "-32000": "服务端或连接错误",
      "-32001": "请求超时",
      "-32002": "资源不存在",
    };
    const label = knownCodeLabel[code];
    if (label && (/^(?:Invalid params|Method not found|Parse error|Invalid Request|Internal error)\.?$/i.test(rest))) {
      return makeTranslation(`MCP 错误（${code}）：${label}`, `MCP 错误（${code}）：${label}`, true);
    }
    if (label) {
      return makeTranslation(
        `MCP 错误（${code} ${label}）：${rest}`,
        `MCP 错误（${code} ${label}）：${rest}`,
        isSimpleOpaqueDetail(rest),
      );
    }
    return undefined;
  }

  return undefined;
}

function matchRuntimeAndToolLifecycleError(raw: string, depth: number): LocalErrorTranslation | undefined {
  if (/^tool call aborted before dispatch\.?$/i.test(raw)) {
    return makeTranslation("工具调用在派发前已中止", "工具调用在派发前已中止", true);
  }
  if (/^tool call aborted\.?$/i.test(raw)) {
    return makeTranslation("工具调用已中止", "工具调用已中止", true);
  }
  if (/^ask_user_question was aborted before the user answered\.?$/i.test(raw)) {
    return makeTranslation("提问在用户回答前已中止", "提问在用户回答前已中止", true);
  }

  // Escalation rejection
  const escalateReject =
    /^the user rejected escalating this command to "([^"]+)";\s*it stays denied,?\s*so stop and explain instead of working around it\.?$/i.exec(
      raw,
    );
  if (escalateReject !== null) {
    const target = escalateReject[1]!;
    return makeTranslation(
      `用户拒绝将命令提权至 "${target}"`,
      `用户拒绝将该命令提权至 "${target}"，已保持拒绝状态，请停止并说明原因而不要绕过`,
      true,
    );
  }

  // code run failed (exception): ...
  const codeRunFail = /^code run failed \(([^)]+)\):\s*([\s\S]+)$/i.exec(raw);
  if (codeRunFail !== null) {
    const rawKind = codeRunFail[1]!.trim();
    const kindMap: Record<string, string> = {
      exception: "异常",
      timeout: "超时",
      aborted: "已中止",
      canceled: "已取消",
      cancelled: "已取消",
    };
    const kindZh = kindMap[rawKind.toLowerCase()] ?? rawKind;
    const detail = codeRunFail[2]!.trim();
    const inner = translateInner(detail, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `代码执行失败（${kindZh}）：${inner.short}`,
        `代码执行失败（${kindZh}）：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `代码执行失败（${kindZh}）：${detail}`,
      `代码执行失败（${kindZh}）：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  // No tool is called ...
  const noTool = /^No tool is called(?:\b[:：,\s-]*(.*))?$/i.exec(raw);
  if (noTool !== null) {
    const rest = (noTool[1] ?? "").trim();
    if (!rest) {
      return makeTranslation("未调用任何工具", "未调用任何工具", true);
    }
    return makeTranslation(
      `未调用任何工具（${rest}）`,
      `未调用任何工具：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  if (/^\[object Object\]$/.test(raw)) {
    return makeTranslation(
      "未知错误（错误对象未格式化）",
      "未知错误（错误对象未格式化：[object Object]）",
      true,
    );
  }

  // tool call timed out after 30000ms
  const toolTimeout = /^tool call timed out(?:\s+after\s+(.+?))?\.?$/i.exec(raw);
  if (toolTimeout !== null) {
    const after = toolTimeout[1]?.trim();
    const text = after ? `工具调用超时（超过 ${after}）` : "工具调用超时";
    return makeTranslation(text, text, true);
  }

  // File sandbox: danger-full-access.
  const fileSandbox = /^File sandbox:\s*([^.\n]+)\.?$/i.exec(raw);
  if (fileSandbox !== null) {
    const mode = fileSandbox[1]!.trim();
    return makeTranslation(`文件沙箱模式：${mode}`, `文件沙箱模式：${mode}`, true);
  }

  // Common command / exit / signal / timeout / generic tool failures
  const lines = raw.split(/\r?\n/);
  const firstLine = lines[0]!.trim();
  const hasMoreLines = lines.slice(1).some((l) => l.trim() !== "");
  const trailingBlock = hasMoreLines ? lines.slice(1).join("\n").trim() : "";

  const exitMatch = /^(?:Command exited with code|Process exited with code|Exit code|exit status)\s+(\d+)\.?$/i.exec(firstLine);
  if (exitMatch !== null) {
    return withCommandOutput(`命令退出（状态码 ${exitMatch[1]}）`, trailingBlock, depth);
  }

  const signalMatch = /^(?:Command exited with signal|Killed by signal)\s+([A-Z0-9_-]+)\.?$/i.exec(firstLine);
  if (signalMatch !== null) {
    return withCommandOutput(`命令被信号终止（${signalMatch[1]}）`, trailingBlock, depth);
  }

  const cmdTimeoutMatch = COMMAND_TIMEOUT_RE.exec(firstLine);
  if (cmdTimeoutMatch !== null) {
    const after = cmdTimeoutMatch[1]?.trim();
    return withCommandOutput(after ? `命令执行超时（${after}）` : "命令执行超时", trailingBlock, depth);
  }

  if (/^Tool(?: call)? failed\.?$/i.test(raw)) {
    return makeTranslation("工具调用失败", "工具调用失败", true);
  }
  if (/^Command failed\.?$/i.test(raw)) {
    return makeTranslation("命令执行失败", "命令执行失败", true);
  }
  if (/^Patch apply failed\.?$/i.test(raw)) {
    return makeTranslation("应用补丁失败", "应用补丁失败", true);
  }
  const patchApplyDetail = /^Patch apply failed:\s*([\s\S]+)$/i.exec(raw);
  if (patchApplyDetail !== null) {
    const rest = patchApplyDetail[1]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `应用补丁失败：${inner.short}`,
        `应用补丁失败：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `应用补丁失败：${rest}`,
      `应用补丁失败：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }
  if (/^Image generation failed\.?$/i.test(raw)) {
    return makeTranslation("图片生成失败", "图片生成失败", true);
  }
  const imageGenDetail = /^Image generation failed:\s*([\s\S]+)$/i.exec(raw);
  if (imageGenDetail !== null) {
    const rest = imageGenDetail[1]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `图片生成失败：${inner.short}`,
        `图片生成失败：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `图片生成失败：${rest}`,
      `图片生成失败：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }
  if (/^Question dismissed\.?$/i.test(raw)) {
    return makeTranslation("提问已关闭", "提问已关闭", true);
  }

  // Codex apply_patch verification failed
  const applyPatchVerify = /^apply_patch verification failed:\s*([\s\S]+)$/i.exec(raw);
  if (applyPatchVerify !== null) {
    const rest = applyPatchVerify[1]!.trim();
    const expectedLines =
      /^Failed to find expected lines in\s+([^\s:\n]+)(?::(?:\r?\n([\s\S]*)|\s*([\s\S]*)))?$/i.exec(
        rest,
      );
    if (expectedLines !== null) {
      const target = expectedLines[1]!;
      const snippet = (expectedLines[2] ?? expectedLines[3] ?? "").trim();
      return makeTranslation(
        `补丁校验失败：在 ${target} 中未找到预期代码行`,
        snippet
          ? `补丁校验失败：在 ${target} 中未找到预期代码行\n${snippet}`
          : `补丁校验失败：在 ${target} 中未找到预期代码行`,
        true,
      );
    }
    const failedContext = /^Failed to find context\s+['"]([^'"]+)['"]\s+in\s+([^\s:\n]+)\.?$/i.exec(
      rest,
    );
    if (failedContext !== null) {
      const ctx = failedContext[1]!;
      const target = failedContext[2]!;
      return makeTranslation(
        `补丁校验失败：在 ${target} 中未找到上下文`,
        `补丁校验失败：在 ${target} 中未找到上下文 '${ctx}'`,
        true,
      );
    }
    const failedReadUpdate =
      /^Failed to (?:read file to update|open)\s+([^\s:\n]+):\s*([\s\S]+)$/i.exec(rest);
    if (failedReadUpdate !== null) {
      const target = failedReadUpdate[1]!;
      const reasonRaw = failedReadUpdate[2]!.trim();
      const reasonZh = translatePosixReason(reasonRaw);
      if (reasonZh) {
        return makeTranslation(
          `补丁校验失败：无法读取 ${target}（${reasonZh}）`,
          `补丁校验失败：无法读取 ${target}（${reasonZh}）`,
          true,
        );
      }
    }
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `补丁校验失败：${inner.short}`,
        `补丁校验失败：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `补丁校验失败：${rest}`,
      `补丁校验失败：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // POSIX shell stderr (Codex shell errors): command not found / coreutils file errors
  const shellCmdNotFound =
    /^(?:\/(?:usr\/)?bin\/)?(bash|sh|zsh|dash|ash):\s*(?:line\s+(\d+):\s*)?([^\s:]+):\s*command not found\.?$/i.exec(
      raw,
    );
  if (shellCmdNotFound !== null) {
    const shellName = shellCmdNotFound[1]!;
    const lineNo = shellCmdNotFound[2];
    const cmdName = shellCmdNotFound[3]!;
    const where = lineNo ? `${shellName} 第 ${lineNo} 行` : shellName;
    return makeTranslation(
      `找不到命令：${cmdName}`,
      `找不到命令：${cmdName}（${where}）`,
      true,
    );
  }

  const shellPosixErr =
    /^(?:\/(?:usr\/)?bin\/)?(bash|sh|zsh|dash|ash):\s*(?:line\s+(\d+):\s*)?([^\s:]+):\s*(No such file or directory|Permission denied|Is a directory|Not a directory)\.?$/i.exec(
      raw,
    );
  if (shellPosixErr !== null) {
    const shellName = shellPosixErr[1]!;
    const lineNo = shellPosixErr[2];
    const target = shellPosixErr[3]!;
    const reasonZh = translatePosixReason(shellPosixErr[4]!);
    if (reasonZh) {
      const where = lineNo ? `${shellName} 第 ${lineNo} 行` : shellName;
      return makeTranslation(
        `${target}：${reasonZh}`,
        `${target}：${reasonZh}（${where}）`,
        true,
      );
    }
  }

  const coreutilsCannot =
    /^(ls|cat|cp|mv|rm|mkdir|rmdir|touch|chmod|chown|stat|ln|find):\s*cannot (access|open|stat|touch|remove|create directory|create regular file|read|write|change permissions of)\s+['"]?([^'":\n]+)['"]?:\s*([^\n]+)$/i.exec(
      raw,
    );
  if (coreutilsCannot !== null) {
    const cmd = coreutilsCannot[1]!;
    const verbRaw = coreutilsCannot[2]!.toLowerCase();
    const target = coreutilsCannot[3]!.trim();
    const reasonZh = translatePosixReason(coreutilsCannot[4]!.trim());
    if (reasonZh) {
      const verbMap: Record<string, string> = {
        access: "访问",
        open: "打开",
        stat: "访问",
        touch: "创建或更新",
        remove: "删除",
        "create directory": "创建目录",
        "create regular file": "创建文件",
        read: "读取",
        write: "写入",
        "change permissions of": "修改权限",
      };
      const verbZh = verbMap[verbRaw] ?? "操作";
      return makeTranslation(
        `无法${verbZh} '${target}'：${reasonZh}`,
        `${cmd} 无法${verbZh} '${target}'：${reasonZh}`,
        true,
      );
    }
  }

  const coreutilsPosix =
    /^(ls|cat|head|tail|cp|mv|rm|mkdir|rmdir|touch|chmod|chown|find|grep|rg|sed|awk|stat|readlink|ln|wc|diff|tee|cd):\s*([^:\n]+):\s*(No such file or directory|Permission denied|Operation not permitted|Is a directory|Not a directory|File exists|No space left on device|Read-only file system|Input\/output error|Too many open files|File name too long)\.?$/i.exec(
      raw,
    );
  if (coreutilsPosix !== null) {
    const cmd = coreutilsPosix[1]!;
    const target = coreutilsPosix[2]!.trim();
    const reasonZh = translatePosixReason(coreutilsPosix[3]!);
    if (reasonZh) {
      return makeTranslation(
        `${cmd} 失败（${target}）：${reasonZh}`,
        `${cmd} 失败（${target}）：${reasonZh}`,
        true,
      );
    }
  }

  if (/^Sub-?agent failed\.?$/i.test(raw)) {
    return makeTranslation("子智能体执行失败", "子智能体执行失败", true);
  }
  if (/^(?:User rejected tool use|Tool use rejected)\.?$/i.test(raw)) {
    return makeTranslation("已拒绝执行该工具", "已拒绝执行该工具", true);
  }
  const rejected = /^The user doesn['’]t want to proceed with this tool use\.\s*The tool use was rejected\b[\s\S]*$/i.exec(raw);
  if (rejected !== null) {
    // Whatever follows Claude's boilerplate is the user's own feedback: keep it.
    const feedback =
      /(?:the user said:|reason for the rejection:|wait for the user to tell you how to proceed\.)\s*([\s\S]+)$/i.exec(raw)?.[1]?.trim();
    const head = "用户已拒绝执行该工具，操作已停止并等待进一步指示。";
    return makeTranslation("已拒绝执行该工具", feedback ? `${head}\n附加说明：${feedback}` : head, true);
  }
  if (/^Sibling tool call errored\.?$/i.test(raw)) {
    return makeTranslation("同批次其他工具调用出错", "同批次其他工具调用出错，本次调用未继续执行", true);
  }

  // Compaction failed: ...
  const compactionFail = /^Compaction failed:\s*([\s\S]+)$/i.exec(raw);
  if (compactionFail !== null) {
    const detail = compactionFail[1]!.trim();
    const inner = translateInner(detail, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `上下文压缩失败：${inner.short}`,
        `上下文压缩失败：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `上下文压缩失败：${detail}`,
      `上下文压缩失败：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  if (/^The turn failed\.?$/i.test(raw)) {
    return makeTranslation("本轮执行失败", "本轮执行失败", true);
  }

  const turnEndedWith = /^the turn ended with (\w+)\.?$/i.exec(raw);
  if (turnEndedWith !== null) {
    const state = turnEndedWith[1]!.toLowerCase();
    const stateMap: Record<string, string> = {
      blocked: "被阻塞中止（blocked）",
      error: "出错中止（error）",
      interrupted: "被中断（interrupted）",
      aborted: "已中止（aborted）",
      "max-tokens": "达到输出长度上限（max-tokens）",
    };
    const stateZh = stateMap[state] ?? state;
    return makeTranslation(`本轮执行${stateZh}`, `本轮执行${stateZh}`, true);
  }

  if (/^The model stream was interrupted before it completed\.?$/i.test(raw)) {
    return makeTranslation("模型输出流在完成前中断", "模型输出流在完成前中断", true);
  }

  // DeepSeek Harness exited (code 0, signal none)
  const dshExited = /^DeepSeek Harness exited \(code ([^,]+),\s*signal ([^)]+)\)\.?$/i.exec(raw);
  if (dshExited !== null) {
    const code = dshExited[1]!.trim();
    const signal = dshExited[2]!.trim();
    return makeTranslation(
      `DeepSeek Harness 进程已退出（退出码 ${code}，信号 ${signal}）`,
      `DeepSeek Harness 进程已退出（退出码 ${code}，信号 ${signal}）`,
      true,
    );
  }

  const pluginExited = /^Plugin process exited:\s*(.+)$/i.exec(raw);
  if (pluginExited !== null) {
    const name = pluginExited[1]!.trim();
    return makeTranslation(`插件进程已退出：${name}`, `插件进程已退出：${name}`, true);
  }

  const pluginUnavailable = /^Plugin is not available:\s*(.+)$/i.exec(raw);
  if (pluginUnavailable !== null) {
    const name = pluginUnavailable[1]!.trim();
    return makeTranslation(`插件不可用：${name}`, `插件不可用：${name}`, true);
  }

  const sessionOwned = /^session "([^"]+)" is already owned by an active write handle\.?$/i.exec(raw);
  if (sessionOwned !== null) {
    const id = sessionOwned[1]!;
    return makeTranslation(
      `会话 "${id}" 已被其他写入句柄占用`,
      `会话 "${id}" 已被另一个活跃写入句柄占用`,
      true,
    );
  }

  // AGY task / messaging / schedule / subagent runtime errors
  const invalidTaskId = /^invalid task ID format:\s*(.+)$/i.exec(raw);
  if (invalidTaskId !== null) {
    const id = invalidTaskId[1]!.trim();
    return makeTranslation(`任务 ID 格式无效：${id}`, `任务 ID 格式无效：${id}`, true);
  }

  const recipientNotFound = /^recipient\s+("[^"]+"|\S+)\s+not found\.?$/i.exec(raw);
  if (recipientNotFound !== null) {
    const recipient = recipientNotFound[1]!;
    return makeTranslation(`找不到接收方 ${recipient}`, `找不到接收方 ${recipient}`, true);
  }

  const subagentNotAllowed =
    /^subagent\s+"([^"]+)"\s+not found or not allowed to be invoked\.?$/i.exec(raw);
  if (subagentNotAllowed !== null) {
    const name = subagentNotAllowed[1]!;
    return makeTranslation(
      `找不到子智能体 "${name}" 或不允许调用`,
      `找不到子智能体 "${name}"，或当前不允许调用该子智能体`,
      true,
    );
  }

  const notActiveSubagent =
    /^conversation\s+"([^"]+)"\s+is not an active subagent of this conversation,\s*so nothing was killed;\s*run the "list" action to see the active subagents and their ids\.?$/i.exec(
      raw,
    );
  if (notActiveSubagent !== null) {
    const convId = notActiveSubagent[1]!;
    return makeTranslation(
      `会话 "${convId}" 不是活跃子智能体，未终止任何任务`,
      `会话 "${convId}" 不是当前会话的活跃子智能体，因此未终止任何任务；请运行 "list" 查看活跃子智能体及其 ID`,
      true,
    );
  }

  const cronFieldsMismatch =
    /^invalid CronExpression\s+"([^"]+)":\s*expected exactly\s+(\d+)\s+fields,\s*found\s+(\d+)(?::\s*(.+))?$/i.exec(
      raw,
    );
  if (cronFieldsMismatch !== null) {
    const expr = cronFieldsMismatch[1]!;
    const expected = cronFieldsMismatch[2]!;
    const found = cronFieldsMismatch[3]!;
    return makeTranslation(
      `CronExpression "${expr}" 无效：需要 ${expected} 段，实际 ${found} 段`,
      `CronExpression "${expr}" 无效：期望恰好 ${expected} 个字段，实际解析到 ${found} 个`,
      true,
    );
  }

  const cronGeneric = /^invalid CronExpression\s+"([^"]+)":\s*(.+)$/i.exec(raw);
  if (cronGeneric !== null) {
    const expr = cronGeneric[1]!;
    const rest = cronGeneric[2]!.trim();
    return makeTranslation(
      `CronExpression "${expr}" 无效：${rest}`,
      `CronExpression "${expr}" 无效：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  return undefined;
}

function matchProviderAndSystemError(raw: string, depth: number): LocalErrorTranslation | undefined {
  // Failed to authenticate. API Error: ...
  const authFailApi = /^Failed to authenticate\.\s*API Error:\s*([\s\S]+)$/i.exec(raw);
  if (authFailApi !== null) {
    const rest = authFailApi[1]!.trim();
    const inner = translateInner(`API Error: ${rest}`, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `身份认证失败：${inner.short}`,
        `身份认证失败（${inner.message}）`,
        inner.complete,
      );
    }
    return makeTranslation(
      `身份认证失败：${rest}`,
      `身份认证失败（API Error: ${rest}）`,
      isSimpleOpaqueDetail(rest),
    );
  }
  if (/^Failed to authenticate\.?$/i.test(raw)) {
    return makeTranslation("身份认证失败", "身份认证失败", true);
  }

  // API Error: Request rejected (429) · ...
  const apiRejected = /^API Error:\s*Request rejected\s*\((\d{3})\)(?:\s*[·:：-]\s*([\s\S]*))?$/i.exec(raw);
  if (apiRejected !== null) {
    const status = Number(apiRejected[1]);
    const rest = (apiRejected[2] ?? "").trim();
    const statusZh = translateHttpStatus(status);
    const head = statusZh
      ? `API 请求被拒绝（${status} ${statusZh}）`
      : `API 请求被拒绝（${status}）`;
    if (!rest) return makeTranslation(head, head, true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    const detail = readableDetail(rest);
    return makeTranslation(`${head}：${detail}`, `${head}：${detail}`, isSimpleOpaqueDetail(detail));
  }

  // API Error: 403 ...
  const apiStatus = /^API Error:\s*(\d{3})\b(?:\s*[:：-]?\s*([\s\S]*))?$/i.exec(raw);
  if (apiStatus !== null) {
    const status = Number(apiStatus[1]);
    const rest = (apiStatus[2] ?? "").trim();
    const statusZh = translateHttpStatus(status);
    const head = statusZh ? `API 错误（${status} ${statusZh}）` : `API 错误（${status}）`;
    if (!rest) return makeTranslation(head, head, true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    const detail = readableDetail(rest);
    return makeTranslation(`${head}：${detail}`, `${head}：${detail}`, isSimpleOpaqueDetail(detail));
  }

  // API Error: <rest>
  const apiGeneric = /^API Error:\s*([\s\S]+)$/i.exec(raw);
  if (apiGeneric !== null) {
    const rest = apiGeneric[1]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`API 错误：${inner.short}`, `API 错误：${inner.message}`, inner.complete);
    }
    return makeTranslation(`API 错误：${rest}`, `API 错误：${rest}`, isSimpleOpaqueDetail(rest));
  }

  // rate limit exceeded: ...
  const rateLimit = /^rate limit exceeded(?:\s*[:：-]\s*([\s\S]*))?\.?$/i.exec(raw);
  if (rateLimit !== null) {
    const rest = (rateLimit[1] ?? "").trim();
    if (!rest) return makeTranslation("触发请求频率限制", "触发请求频率限制", true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `触发频率限制：${inner.short}`,
        `触发频率限制：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `触发频率限制：${rest}`,
      `触发频率限制：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // You’ve hit your usage limit... / You've hit your usage limit...
  const usageLimit = /^You['’]ve hit your usage limit\b([\s\S]*)$/i.exec(raw);
  if (usageLimit !== null) {
    const rest = usageLimit[1]!.trim().replace(/^[.,;:\s]+/, "");
    if (!rest) {
      return makeTranslation("已达到使用额度上限", "已达到使用额度上限", true);
    }
    return makeTranslation(
      "已达到使用额度上限",
      `已达到使用额度上限（${rest}）`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // stream disconnected before completion: ...
  const streamDisc = /^stream disconnected before completion(?:\s*[:：-]\s*([\s\S]*))?\.?$/i.exec(raw);
  if (streamDisc !== null) {
    const rest = (streamDisc[1] ?? "").trim();
    if (!rest) return makeTranslation("输出流在完成前断开", "输出流在完成前断开", true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `输出流在完成前断开：${inner.short}`,
        `输出流在完成前断开：${inner.message}`,
        inner.complete,
      );
    }
    const posix = translatePosixReason(rest);
    if (posix) {
      return makeTranslation(
        `输出流在完成前断开：${posix}`,
        `输出流在完成前断开：${posix}（${rest}）`,
        true,
      );
    }
    return makeTranslation(
      `输出流在完成前断开：${rest}`,
      `输出流在完成前断开：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // unexpected status 401 Unauthorized: ...
  const unexpectedStatus = /^unexpected status\s+(\d{3})(?:\s+([^:\n]+))?(?::\s*([\s\S]*))?$/i.exec(raw);
  if (unexpectedStatus !== null) {
    const status = Number(unexpectedStatus[1]);
    const reasonText = (unexpectedStatus[2] ?? "").trim();
    const rest = (unexpectedStatus[3] ?? "").trim();
    const statusZh = translateHttpStatus(status);
    const head = statusZh
      ? `接口返回异常状态 ${status}（${statusZh}）`
      : `接口返回异常状态 ${status}${reasonText ? ` ${reasonText}` : ""}`;
    if (!rest) return makeTranslation(head, head, true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    return makeTranslation(`${head}：${rest}`, `${head}：${rest}`, isSimpleOpaqueDetail(rest));
  }

  if (/^Reauthentication required\.?$/i.test(raw)) {
    return makeTranslation("需要重新认证", "需要重新认证", true);
  }
  const reauthDetail = /^Reauthentication required\s*[:：-]\s*([\s\S]+)$/i.exec(raw);
  if (reauthDetail !== null) {
    const rest = reauthDetail[1]!.trim();
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(
        `需要重新认证：${inner.short}`,
        `需要重新认证：${inner.message}`,
        inner.complete,
      );
    }
    return makeTranslation(
      `需要重新认证：${rest}`,
      `需要重新认证：${rest}`,
      isSimpleOpaqueDetail(rest),
    );
  }

  // Standalone HTTP 4xx/5xx error: `HTTP 401`, `HTTP 500 Internal Server Error`, `HTTP 401: ...`
  const httpBare = /^HTTP\s+([45]\d\d)(?:\s+([^:\n]+))?(?::\s*([\s\S]*))?$/i.exec(raw);
  if (httpBare !== null) {
    const status = Number(httpBare[1]);
    const reasonPhrase = (httpBare[2] ?? "").trim();
    const rest = (httpBare[3] ?? "").trim();
    const statusZh = translateHttpStatus(status);
    const head = statusZh
      ? `HTTP ${status}（${statusZh}）`
      : `HTTP ${status}${reasonPhrase ? ` ${reasonPhrase}` : ""}`;
    if (!rest) {
      // If `reasonPhrase` is a known standard HTTP phrase (or empty), the status label covers it completely.
      const knownPhrase =
        reasonPhrase === "" ||
        HTTP_REASON_RE.test(reasonPhrase);
      return makeTranslation(
        knownPhrase ? head : `${head}：${reasonPhrase}`,
        knownPhrase ? head : `${head}：${reasonPhrase}`,
        knownPhrase || isSimpleOpaqueDetail(reasonPhrase),
      );
    }
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    return makeTranslation(`${head}：${rest}`, `${head}：${rest}`, isSimpleOpaqueDetail(rest));
  }

  if (/^Provider connection closed\.?$/i.test(raw)) {
    return makeTranslation("模型提供方连接已关闭", "模型提供方连接已关闭", true);
  }
  if (/^Provider connection refused\.?$/i.test(raw)) {
    return makeTranslation("模型提供方连接被拒绝", "模型提供方连接被拒绝", true);
  }
  if (/^Process launcher helper IPC disconnected unexpectedly\.?$/i.test(raw)) {
    return makeTranslation("进程启动器 IPC 连接意外断开", "进程启动器 IPC 连接意外断开", true);
  }
  if (/^Request timed out\.?$/i.test(raw)) {
    return makeTranslation("请求超时", "请求超时", true);
  }

  const selectedModelIssue =
    /^There['’]s an issue with the selected model \(([^)]+)\)\.\s*It may not exist or you may not have access to it\.?$/i.exec(
      raw,
    );
  if (selectedModelIssue !== null) {
    const model = selectedModelIssue[1]!.trim();
    return makeTranslation(
      `所选模型不可用（${model}）`,
      `所选模型不可用（${model}）：该模型可能不存在，或当前账号无权访问`,
      true,
    );
  }

  const modelUnavailable = /^Model unavailable:\s*([\s\S]+)$/i.exec(raw);
  if (modelUnavailable !== null) {
    const detail = modelUnavailable[1]!.trim();
    return makeTranslation(
      `模型不可用：${detail}`,
      `模型当前不可用：${detail}`,
      isSimpleOpaqueDetail(detail),
    );
  }

  const missingEnv = /^Missing environment variable:\s*[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\.?$/i.exec(raw);
  if (missingEnv !== null) {
    const envName = missingEnv[1]!;
    return makeTranslation(`缺少环境变量：${envName}`, `缺少环境变量：${envName}`, true);
  }

  if (/^Selected model is at capacity\.\s*Please try a different model\.?$/i.test(raw)) {
    return makeTranslation(
      "所选模型负载已满，请切换其他模型",
      "所选模型当前负载已满，请尝试切换其他模型",
      true,
    );
  }

  if (/^User location is not supported for the API use\.?$/i.test(raw)) {
    return makeTranslation(
      "当前所在地区不支持使用该 API",
      "当前所在地区不支持使用该 API",
      true,
    );
  }

  // auth_not_found: no auth available (...)
  const authNotFound = /^auth_not_found:\s*no auth available(?:\s*\(([^)]+)\))?\.?$/i.exec(raw);
  if (authNotFound !== null) {
    const detail = authNotFound[1]?.trim();
    const suffix = detail ? `（${detail}）` : "";
    return makeTranslation(
      `未找到可用认证凭据${suffix}`,
      `未找到可用认证凭据（auth_not_found${detail ? `：${detail}` : ""}）`,
      true,
    );
  }

  // Standalone POSIX / EOF short phrases (used both directly and in recursion)
  if (/^unexpected EOF\.?$/i.test(raw)) {
    return makeTranslation("连接意外中断（unexpected EOF）", "连接意外中断（unexpected EOF）", true);
  }

  return undefined;
}

type FixedRule = readonly [RegExp, (match: RegExpExecArray) => string];

/** Whole-message rules for runtime errors whose wording is fixed apart from ids and numbers. */
const FIXED_MESSAGE_RULES: ReadonlyArray<FixedRule> = [
  // Claude
  [/^Prompt is too long\.?$/i, () => "提示词过长，超出模型上下文上限"],
  [/^Credit balance is too low\.?$/i, () => "账户额度不足"],
  [/^Invalid API key\s*·\s*Please run \/login\.?$/i, () => "API 密钥无效，请运行 /login 重新登录"],
  [/^\[Request interrupted by user(?: for tool use)?\]$/i, () => "请求已被用户中断"],
  [/^Dismissed by user\.?$/i, () => "已被用户关闭"],
  [/^Cancelled: parallel tool call ([\s\S]+) errored\.?$/i, (m) => `已取消：同批次的工具调用 ${m[1]} 出错`],
  // Model gateways
  [/^Overloaded\.?$/i, () => "服务过载"],
  [/^Internal server error\.?$/i, () => "服务端内部错误"],
  [/^Insufficient Balance\.?$/i, () => "账户余额不足"],
  [/^Request timeout\.?$/i, () => "请求超时"],
  [/^Request timed out\.?:\s*Connect Timeout Error[\s\S]*\(UND_ERR_CONNECT_TIMEOUT\)\.?$/i, () => "请求超时：建立连接超时（UND_ERR_CONNECT_TIMEOUT）"],
  [/^(\d{3}) status code \(no body\)$/i, (m) => `HTTP ${m[1]}（${translateHttpStatus(Number(m[1])) ?? "请求失败"}），响应无内容`],
  [/^failed to fetch URL\.?$/i, () => "无法抓取该 URL"],
  [/^no summary returned from GenerateContent\.?$/i, () => "GenerateContent 未返回摘要"],
  // DSH tools
  [/^wait aborted\.?$/i, () => "等待已中止"],
  [/^web fetch aborted\.?$/i, () => "网页抓取已中止"],
  [/^session target is outside the caller workspace\.?$/i, () => "目标会话不在调用方工作区内"],
  [/^subagent "([^"]+)" is unavailable\.?$/i, (m) => `子智能体 "${m[1]}" 不可用`],
  [/^unknown job (\S+?)\.?$/i, (m) => `未知作业 ${m[1]}`],
  [/^offset (\d+) is out of range for "([^"]+)" \((\d+) lines?\)\.?$/i, (m) => `offset ${m[1]} 超出 "${m[2]}" 的范围（共 ${m[3]} 行）`],
  [/^tool "([^"]+)" returned invalid output: value is not lossless JSON\.?$/i, (m) => `工具 "${m[1]}" 返回了无效输出：值无法无损表示为 JSON`],
  [/^complete and blocked require a direct human turn or the current goal round\.?$/i, () => "complete 与 blocked 只能在用户直接发起的回合或当前目标轮次中使用"],
  [/^stale goal ref "([^"]+)" revision (\d+); current is "([^"]+)" revision (\d+)\.?$/i, (m) => `目标引用已过期："${m[1]}" 版本 ${m[2]}，当前为 "${m[3]}" 版本 ${m[4]}`],
  [/^old_string and new_string must differ\.?$/i, () => "old_string 与 new_string 不能相同"],
  [/^file has not been read\s*[—-]\s*read the file, then retry\.?$/i, () => "尚未读取该文件，请先读取后重试"],
  [/^\[sandbox: file access denied under ([\w-]+) mode\]$/i, (m) => `沙箱：${m[1]} 模式下拒绝访问文件`],
  [/^\[sandbox: file access denied under ([\w-]+) mode\]\s*\n\[sandbox: escalation available — retry this exact [\w ]+ once with sandbox_permissions[^\n\]]*\]$/i, (m) => `沙箱：${m[1]} 模式下拒绝访问文件（可申请提权后重试一次，需用户批准）`],
  // Read-failure reasons quoted after `cannot read "<path>": `
  [/^binary file\.?$/i, () => "二进制文件"],
  [/^the bytes do not decode as a supported [\w/]+ image; the file may be truncated or corrupt\.?$/i, () => "无法按支持的图片格式解码，文件可能已截断或损坏"],
  [/^the (\.\w+) extension declares (image\/[\w+-]+), but the bytes use a different image format;[\s\S]*$/i, (m) => `扩展名 ${m[1]} 声明为 ${m[2]}，但内容是另一种图片格式；请按实际格式重命名或转换`],
  // Node fetch / provider SDKs
  [/^(?:TypeError: )?fetch failed\.?$/i, () => "网络请求失败（fetch failed）"],
  [/^Provider finish_reason: error$/i, () => "模型返回 finish_reason: error，本次生成出错"],
  // Paseo host and tools
  [/^Agent not found: (\S+)$/i, (m) => `找不到智能体 ${m[1]}`],
  [/^Agent (\S+) not found\.?$/i, (m) => `找不到智能体 ${m[1]}`],
  [/^Unknown agent '([^']+)'\.?$/i, (m) => `未知智能体 "${m[1]}"`],
  [/^Workspace (\S+) not found\.?$/i, (m) => `找不到工作区 ${m[1]}`],
  [/^Provider '([^']+)' is not available\.?$/i, (m) => `提供方 "${m[1]}" 不可用`],
  [/^Cannot reach host\. Check the connection; retrying automatically\.?$/i, () => "无法连接主机，请检查网络；系统会自动重试"],
  [/^file "([^"]+)" appears to be a binary file \(([^)]+)\) and cannot be read as text\.?$/i, (m) => `文件 "${m[1]}" 是二进制文件（${m[2]}），无法按文本读取`],
  // Antigravity
  [/^permission check failed for (\w+) "([\s\S]*?)": Permission denied for [\s\S]*?Matches hardcoded system protection boundary rule\.?$/i, (m) => `权限检查未通过：${m[1]} "${m[2]}" 命中系统内置保护规则，已拒绝访问`],
  [
    new RegExp(
      `^permission check failed for (\\w+) "([\\s\\S]*?)": Permission prompt for action [\\s\\S]*? timed out waiting for user response after (${DURATION_SOURCE}); the user did not respond, which is not an explicit denial\\.[\\s\\S]*$`,
      "i",
    ),
    (m) => `权限确认超时：${m[3]} 内无人响应（${m[1]} "${m[2]}"），这不代表明确拒绝`,
  ],
  [/^cannot kill task "([^"]+)": task is not running \(status: (\w+)\)\.?$/i, (m) => `无法终止任务 "${m[1]}"：任务未在运行（状态 ${m[2]}）`],
];

const SCHEMA_TYPE_ZH: Readonly<Record<string, string>> = {
  string: "字符串",
  number: "数字",
  int: "整数",
  boolean: "布尔值",
  object: "对象",
  record: "对象",
  array: "数组",
  null: "空值",
};

/** MCP servers report failed schema checks as a JSON array of zod issues. */
function describeSchemaIssues(detail: string): LocalErrorTranslation | undefined {
  if (!detail.startsWith("[") || !detail.endsWith("]")) return undefined;
  let issues: unknown;
  try {
    issues = JSON.parse(detail) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(issues) || issues.length === 0) return undefined;
  let complete = true;
  const lines: string[] = [];
  for (const issue of issues as Array<{ path?: unknown; message?: unknown } | null>) {
    if (typeof issue?.message !== "string") return undefined;
    const field = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "参数";
    const known = matchFixedMessage(`${field}: ${issue.message}`);
    if (known === undefined) complete = false;
    lines.push(known?.message ?? `${field}：${issue.message}`);
  }
  return makeTranslation(lines[0]!, lines.join("\n"), complete);
}

function matchFixedMessage(raw: string): LocalErrorTranslation | undefined {
  // zod issue: `settings: Invalid input: expected object, received string`
  const issue = /^([^:\n]{1,80}?): Invalid input: expected (\w+), received (\w+)$/i.exec(raw);
  if (issue !== null) {
    const expected = SCHEMA_TYPE_ZH[issue[2]!.toLowerCase()] ?? ` ${issue[2]}`;
    const received = issue[3]!.toLowerCase();
    const root = issue[1] === "参数";
    const text =
      received === "undefined"
        ? `缺少必填${root ? "参数" : `字段 ${issue[1]}`}（应为${expected}）`
        : `${root ? "参数" : `字段 ${issue[1]} `}类型错误：应为${expected}，实际为${SCHEMA_TYPE_ZH[received] ?? ` ${issue[3]}`}`;
    return makeTranslation(text, text, true);
  }
  const waitAbort = /^wait_agent aborted(?::\s*([\s\S]+))?$/i.exec(raw);
  if (waitAbort !== null) {
    const reason = waitAbort[1]?.trim();
    const text = reason ? `wait_agent 已中止：${reason}` : "wait_agent 已中止";
    // `{ kind: 'disposed' }` is a code; free prose still needs the model.
    return makeTranslation(text, text, !reason || reason.startsWith("{") || isSimpleOpaqueDetail(reason));
  }
  for (const [pattern, render] of FIXED_MESSAGE_RULES) {
    const match = pattern.exec(raw);
    if (match !== null) {
      const text = render(match);
      return makeTranslation(text, text, true);
    }
  }
  return undefined;
}

const QUOTA_REACHED_RE = new RegExp(
  `^(?:agy bridge:\\s*)?(?:Antigravity quota reached:\\s*)?(Individual|Third-party) quota reached\\.\\s*Please (?:switch to Gemini models or )?upgrade your subscription to increase your limits\\.(?:\\s*Resets in (${DURATION_SOURCE})\\.)?(\\s*\\([\\s\\S]*\\))?$`,
  "i",
);

/** Why a Go HTTP client call failed, from the innermost cause of its nested `url.Error`. */
function describeGoNetworkCause(text: string): string | undefined {
  const cause = text.replace(/^(?:(?:Post|Get) "[^"]*":\s*)+/i, "").trim();
  if (/^(?:unexpected )?EOF$/i.test(cause)) return "连接意外中断（EOF）";
  if (/^context deadline exceeded(?: \([^)]*\))?$/i.test(cause)) return "超过请求时限";
  // Only Go's own `net` wording: a proxy's prose around the same words goes to the model.
  const failure =
    /^(?:net\/http|proxyconnect \w+|dial (?:tcp|udp)[46]?|(?:read|write) (?:tcp|udp)[46]?)\b[\s\S]*?(TLS handshake timeout|connection reset by peer|connection refused|i\/o timeout|no such host)$/i.exec(
      cause,
    )?.[1]?.toLowerCase();
  if (failure === undefined) return undefined;
  const lookup = /\blookup (\S+?)(?: on \S+)?: (?:no such host|i\/o timeout)$/i.exec(cause)?.[1];
  if (lookup !== undefined) {
    return `${failure === "no such host" ? "无法解析域名" : "域名解析超时"}（${lookup}）`;
  }
  if (failure === "tls handshake timeout") return "TLS 握手超时";
  if (failure === "connection reset by peer") return "连接被对端重置";
  if (failure === "connection refused") return "连接被拒绝";
  return failure === "i/o timeout" ? "网络读写超时" : undefined;
}

/** Model API transport failures (Antigravity's Go client, DSH provider routes, quota walls). */
function matchTransportError(raw: string, depth: number): LocalErrorTranslation | undefined {
  const attempt = /^API error \(attempt (\d+)\):\s*([\s\S]+)$/i.exec(raw);
  if (attempt !== null) {
    const inner = translateInner(attempt[2]!, depth + 1);
    if (inner === undefined) return undefined;
    const head = `模型接口调用失败（第 ${attempt[1]} 次尝试）`;
    const bare = (text: string) => text.replace(/^请求失败：/, "");
    return makeTranslation(`${head}：${bare(inner.short)}`, `${head}：${bare(inner.message)}`, inner.complete);
  }

  // DSH web search / fetch append a fixed paragraph telling the model how the
  // endpoint is configured.
  const web = /^([\s\S]+?)\n\nThe web request used endpoint "([^"]+)"\.\s*(Search endpoint|Fetch derives|Fetch endpoint)[\s\S]*$/.exec(raw);
  if (web !== null) {
    const inner = translateInner(web[1]!, depth + 1);
    if (inner === undefined) return undefined;
    const advice =
      web[3] === "Search endpoint"
        ? "搜索接口与对话模型分开配置；如果这不是预期接口，请在 Plugins > Built-in plugin settings > Web search and fetch 中修改 Base URL，或设置 web-search-deepseek.baseURL。接口只应由用户决定。"
        : web[3] === "Fetch endpoint"
          ? "抓取接口与对话模型分开配置；如果这不是预期接口，请在 Plugins > Built-in plugin settings > Web search 中修改 Search / Fetch API base URL，或设置 web-deepseek-api.baseURL。接口只应由用户决定。"
          : "抓取接口取自所用 DeepSeek 模型提供方的 base URL；如果这不是预期接口，请在 Models 页检查该 base URL，或设置 web-deepseek-api.fetchBaseURL 和 fetchApiKeyEnv。接口只应由用户决定。";
    return makeTranslation(inner.short, `${inner.message}\n\n网页请求使用的接口：${web[2]}\n${advice}`, inner.complete);
  }

  const connection = /^Connection error\.?(?::\s*(?:(getaddrinfo|connect) (E[A-Z_]+) (\S+)))?$/i.exec(raw);
  if (connection !== null) {
    const [, , code, target] = connection;
    const reason = code ? translateNetworkCode(code) : undefined;
    const text = reason ? `连接错误：${reason}（${target}，${code}）` : "连接错误";
    if (!code || reason) return makeTranslation(text, text, true);
  }

  const request = /^(?:request failed:\s*)?((?:Post|Get) "[^"]*":\s*[\s\S]+)$/i.exec(raw);
  if (request !== null) {
    const cause = describeGoNetworkCause(request[1]!);
    if (cause === undefined) return undefined;
    const urls = request[1]!.match(/(?:Post|Get) "[a-z]+:\/\/[^/:"]+/gi) ?? [];
    const host = urls[urls.length - 1]?.replace(/^[\s\S]*:\/\//, "");
    const target = host && !cause.includes(host) ? `（目标 ${host}）` : "";
    return makeTranslation(`请求失败：${cause}`, `请求失败：${cause}${target}`, true);
  }

  const stream = /^stream reading error:\s*(.+)$/i.exec(raw);
  if (stream !== null) {
    const cause = describeGoNetworkCause(stream[1]!);
    if (cause === undefined) return undefined;
    return makeTranslation(`读取响应流失败：${cause}`, `读取响应流失败：${cause}`, true);
  }

  const provider = /^([A-Z][\w.-]*) API error \(HTTP (\d{3})\)(?::\s*([\s\S]+))?$/.exec(raw);
  if (provider !== null) {
    const status = Number(provider[2]);
    const statusZh = translateHttpStatus(status);
    const head = `${provider[1]} 接口错误（HTTP ${status}${statusZh ? ` ${statusZh}` : ""}）`;
    const rest = provider[3]?.trim();
    if (!rest) return makeTranslation(head, head, true);
    const inner = translateInner(rest, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(`${head}：${inner.short}`, `${head}：${inner.message}`, inner.complete);
    }
    const detail = readableDetail(rest);
    return makeTranslation(`${head}：${detail}`, `${head}：${detail}`, isSimpleOpaqueDetail(detail));
  }

  const quota = QUOTA_REACHED_RE.exec(raw);
  if (quota !== null) {
    const thirdParty = quota[1]!.toLowerCase() === "third-party";
    const scope = thirdParty ? "第三方模型" : "个人";
    const advice = thirdParty ? "请切换到 Gemini 模型或升级订阅" : "请升级订阅以提高上限";
    const reset = quota[2] ? `（${quota[2].trim()} 后重置）` : "";
    const note = quota[3]?.trim() ?? "";
    const known =
      /^\(out of its allowance: not asked again before ([^()]+)\)(?:\s*magpie: \(reset after ([^()]+)\))?$/i.exec(note);
    const noteZh = known
      ? `（额度已用完，${known[1]} 之前不再尝试${known[2] ? `；magpie 显示 ${known[2]} 后重置` : ""}）`
      : (quota[3] ?? "");
    return makeTranslation(
      `Antigravity ${scope}额度已用尽${reset}`,
      `Antigravity ${scope}额度已用尽，${advice}${reset}${noteZh}`,
      known !== null || isSimpleOpaqueDetail(note),
    );
  }

  return undefined;
}

/**
 * Antigravity's batch-edit failure report, line by line. Quoted file lines
 * (`  123: ...`) are code and stay exactly as they are.
 */
const BATCH_EDIT_HEAD_RE = /^(?:Atomic edit aborted \(|Partial edit applied \(|no edits were applied;)/i;
const BATCH_EDIT_LINE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Atomic edit aborted \((\d+) files? modified\):$/i, "原子编辑已中止（修改了 $1 个文件）："],
  [/^Partial edit applied \((\d+)\/(\d+) file\(s\) written; (\d+) file\(s\) failed — do NOT re-send applied files\):$/i, "部分编辑已应用（写入 $1/$2 个文件，$3 个失败；不要重发已应用的文件）："],
  [/^no edits were applied; fix these and send all the edits again:$/i, "没有任何编辑生效，请修复以下问题后重新发送全部编辑："],
  [/^Retry the full corrected batch\.$/i, "请修正后重试整批编辑。"],
  [/^- edit (\d+): target content not found in the file; the Target must exactly match existing file text, including whitespace$/i, "- 编辑 $1：文件中未找到目标文本；Target 必须与现有内容完全一致（含空白字符）"],
  [/^- edit (\d+)'s Target is inside edit (\d+)'s Target \(line (\d+)\); make edit \d+'s change in edit \d+'s Replacement and remove edit \d+$/i, "- 编辑 $1 的 Target 包含在编辑 $2 的 Target 内（第 $3 行）；请把编辑 $1 的改动并入编辑 $2 的 Replacement，并删除编辑 $1"],
  [/^Failed \(retry all intended edits for these failed files; skip applied files\):$/i, "失败的文件（重做这些文件的全部编辑，跳过已应用的文件）："],
  [/^Failed \(retry ONLY these failed file\(s\); do NOT re-send applied files\):$/i, "失败的文件（只重试这些文件，不要重发已应用的文件）："],
  [/^Applied:$/i, "已应用："],
  [/^Verify skipped because failed file\(s\) remain; fix only the failed file\(s\) and re-run verify\.$/i, "仍有文件失败，已跳过验证；只修复失败的文件后重新验证。"],
  [/^- (.+?): updated \((\d+) match(?:es)?\), lines ([+-]\d+)$/i, "- $1：已更新（匹配 $2 处），行数 $3"],
  [/^- (.+?): created, lines ([+-]\d+)$/i, "- $1：已创建，行数 $2"],
  [/^(\s+)Closest match near line (\d+) \(lines (\d+-\d+)\):$/i, "$1最接近的匹配在第 $2 行附近（第 $3 行）："],
  [/^(\s+)Nearby lines \((\d+-\d+)\):$/i, "$1附近内容（第 $2 行）："],
  [/^- (.+?) hunk #(\d+): target text not found\. Re-read the file and copy the exact current target, including whitespace, or correct 'path'\.$/i, "- $1 第 $2 处修改：未找到目标文本。请重新读取文件并原样复制当前目标（含空白字符），或更正 'path'。"],
  [/^- (.+?) hunk #(\d+): target text not found within lines (\d+-\d+)\. Exact match found outside range at (L[\dL-]+) — adjust startLine\/endLine or omit them\.$/i, "- $1 第 $2 处修改：第 $3 行内未找到目标文本，范围外的 $4 有精确匹配；请调整或省略 startLine/endLine。"],
  [/^- (.+?) hunk #(\d+): target text not found within lines (\d+-\d+)\.$/i, "- $1 第 $2 处修改：第 $3 行内未找到目标文本。"],
  [/^- (.+?) hunk #(\d+): target matched (\d+) times \(lines: ([^)]+)\)\. Narrow the line bounds or include more surrounding text\. Set replaceAll: true only if every match in scope should change\.$/i, "- $1 第 $2 处修改：目标匹配到 $3 处（行 $4）。请缩小行范围或包含更多上下文；仅当范围内每处都要改时才设置 replaceAll: true。"],
];

function matchBatchEditError(raw: string): LocalErrorTranslation | undefined {
  if (!BATCH_EDIT_HEAD_RE.test(raw)) return undefined;
  let complete = true;
  let quoting = false;
  const lines = raw.split(/\r?\n/).map((line) => {
    if (line.trim() === "" || (quoting && /^\s+\d+:/.test(line))) return line;
    quoting = /^\s+(?:Closest match near line|Nearby lines)\b/i.test(line);
    const rule = BATCH_EDIT_LINE_RULES.find(([pattern]) => pattern.test(line));
    if (rule !== undefined) return line.replace(rule[0], rule[1]);
    complete = false;
    return line;
  });
  if (!CJK_RE.test(lines[0]!)) return undefined;
  const failure = /^- (.+?) hunk #\d+: target (text not found|matched (\d+) times)/m.exec(raw);
  const reason = failure === null ? "" : failure[3] ? `目标匹配到 ${failure[3]} 处` : "未找到目标文本";
  const head = lines[0]!.replace(/：$/, "");
  return makeTranslation(
    failure === null ? head : `编辑失败：${failure[1]} ${reason}`,
    lines.join("\n"),
    complete,
  );
}

function translateInner(input: string, depth: number): LocalErrorTranslation | undefined {
  if (depth > MAX_TRANSLATE_DEPTH) return undefined;
  const trimmed = input.trim();
  if (trimmed === "") return undefined;

  // 1. Unwrap [System Error] prefix
  if (isSystemErrorMessage(trimmed)) {
    const inner = stripSystemErrorPrefix(trimmed);
    if (!inner) return undefined;
    return translateInner(inner, depth + 1);
  }

  // 2. Unwrap Claude `<tool_use_error>...</tool_use_error>`
  const toolUseError = /^<tool_use_error>([\s\S]*?)<\/tool_use_error>$/i.exec(trimmed);
  if (toolUseError !== null) {
    return translateInner(toolUseError[1]!, depth + 1);
  }

  // 2.5 Unwrap AGY tool envelope (`Encountered error in tool execution:` / `validation:`)
  const agyToolEnvelope = /^Encountered error in tool (?:execution|validation):\s*([\s\S]+)$/i.exec(trimmed);
  if (agyToolEnvelope !== null) {
    return translateInner(agyToolEnvelope[1]!, depth + 1);
  }

  // 2.55 Some providers quote the whole message (`"unexpected EOF"`)
  const quoted = /^"([^"\n]+)"$/.exec(trimmed);
  if (quoted !== null) {
    return translateInner(quoted[1]!, depth + 1);
  }

  // 2.6 Antigravity marks executor notices with a warning sign
  const warningSign = /^⚠\uFE0F?\s*([\s\S]+)$/.exec(trimmed);
  if (warningSign !== null) {
    return translateInner(warningSign[1]!, depth + 1);
  }

  // 2.7 A trailing request id is a support handle, not prose: translate around it.
  const requestId = /^([\s\S]+?)\s*\((request_id: [^()]+)\)$/.exec(trimmed);
  if (requestId !== null) {
    const inner = translateInner(requestId[1]!, depth + 1);
    if (inner !== undefined) {
      return makeTranslation(inner.short, `${inner.message}（${requestId[2]}）`, inner.complete);
    }
  }

  // 3. Direct rule matches before stripping `Error:` (so `Error: [object Object]` etc. work cleanly)
  const direct =
    matchFixedMessage(trimmed) ??
    matchBatchEditError(trimmed) ??
    matchTransportError(trimmed, depth) ??
    matchJsonEnvelope(trimmed, depth) ??
    matchFileAccessError(trimmed) ??
    matchWebAndNetworkError(trimmed, depth) ??
    matchArgsAndMcpError(trimmed, depth) ??
    matchRuntimeAndToolLifecycleError(trimmed, depth) ??
    matchProviderAndSystemError(trimmed, depth);
  if (direct !== undefined) return direct;

  // 4. Strip generic `Error:` / `Tool error:` / `ToolError:` prefix and recurse
  const prefixMatch = /^(?:Error|Tool\s*error|ToolError):\s*([\s\S]+)$/i.exec(trimmed);
  if (prefixMatch !== null) {
    return translateInner(prefixMatch[1]!, depth + 1);
  }

  return undefined;
}

/**
 * Layer 1 deterministic local error translation covering Claude, Codex, DSH,
 * Antigravity, MCP, POSIX, HTTP, and runtime errors.
 *
 * Returns `undefined` when unrecognized so callers can fall back to the remote
 * fast translation model.
 */
export function translateLocalError(raw: string): LocalErrorTranslation | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  return translateInner(trimmed, 0);
}

/** Openings only an error report uses: the prefix alone identifies it. */
const STRUCTURED_ERROR_PREFIX_RE =
  /^(?:API Error:|Error:|Fatal error:|InputValidationError:|Encountered error in tool (?:execution|validation):|Failed to authenticate\. API Error:|You['’]ve hit your usage limit\b|There['’]s an issue with the selected model \(|unexpected status\s+[45]\d\d(?:[ \t]+[A-Za-z][A-Za-z ]*)?:|DeepSeek Harness exited\s*\(|Plugin process exited:|Plugin is not available:|Request timed out\.?$|Model unavailable:|Missing environment variable:|Selected model is at capacity\. Please try a different model\b|The turn failed\.?$|the turn ended with\s+\w+\.?$|Compaction failed:|auth_not_found:|NOT_FOUND:|MCP error\s+-?\d+:|failed to (?:access|read|write|open) file:|web fetch failed:|apply_patch verification failed:|Tool(?: call)? failed\.?$|Sub-?agent failed\.?$|session "[^"]+" is already owned by an active write handle|Prompt is too long\.?$|Credit balance is too low\.?$|Invalid API key\s*·\s*Please run \/login\.?$)/i;

/**
 * Openings a normal reply can also start with ("Exit code 1 usually means…"):
 * they count only when a delimiter or the end of the line follows.
 */
const SENTENCE_ERROR_PREFIX_RE = new RegExp(
  String.raw`^(?:Failed to authenticate|Reauthentication required|MCP handshake failed|rate limit exceeded|stream disconnected before completion|unexpected status\s+[45]\d\d(?:\s+${HTTP_REASON_SOURCE})?|Selected model is at capacity|Provider connection (?:closed|refused)|Process launcher helper IPC disconnected unexpectedly|User location is not supported for the API use|The model stream was interrupted before it completed|Command exited with (?:code\s+\d+|signal\s+[A-Z0-9_-]+)|Exit code\s+\d+|Command timed out(?:\s+after\s+${DURATION_SOURCE})?)`,
  "i",
);
const ERROR_BOUNDARY_RE = /^(?:\.?[ \t]*(?:\r?\n|$)|[ \t]*[:：(（·—]|[ \t]+-[ \t])/;

function hasErrorSignature(text: string): boolean {
  if (STRUCTURED_ERROR_PREFIX_RE.test(text)) return true;
  const signature = SENTENCE_ERROR_PREFIX_RE.exec(text);
  return signature !== null && ERROR_BOUNDARY_RE.test(text.slice(signature[0].length));
}

const HTTP_STATUS_ENVELOPE_RE = /^[45]\d\d\s*:\s*(?:\{[\s\S]*\}|\S[\s\S]*)$/;

/**
 * Decides whether an `assistant_message` is a standalone English system/runtime
 * error message that should be intercepted and displayed as a translated error
 * card.
 *
 * Strictly returns `false` for Chinese replies, fenced code blocks, multi-section
 * explanations, and ordinary English prose.
 */
export function isStandaloneEnglishErrorMessage(text: string): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.length > MAX_STANDALONE_ERROR_CHARS) return false;
  if (trimmed.includes("```")) return false;

  if (isSystemErrorMessage(trimmed)) {
    const body = stripSystemErrorPrefix(trimmed);
    if (body === "") return false;
    const bodyProse = stripNonProseTokens(body);
    if (CJK_RE.test(bodyProse) && !needsErrorTranslation(body)) return false;
    return needsErrorTranslation(body) || translateLocalError(body) !== undefined;
  }

  // Reject any message that already contains Chinese prose (mixed replies belong to Phase 2).
  if (CJK_RE.test(stripNonProseTokens(trimmed))) return false;

  // Reject markdown headings, multi-item lists, or multi-paragraph prose explanations.
  const lines = trimmed.split(/\r?\n/);
  if (lines.some((line) => /^#{1,6}\s+/.test(line.trim()))) return false;
  const listLines = lines.filter((line) => /^(?:[-*+]|\d+[.)])\s+/.test(line.trim()));
  if (listLines.length >= 2) return false;
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/).filter((p) => p.trim() !== "");
  if (paragraphs.length >= 3) return false;

  // Wrapped `<tool_use_error>...</tool_use_error>`
  if (/^<tool_use_error>[\s\S]+<\/tool_use_error>$/i.test(trimmed)) {
    return true;
  }

  // HTTP status + JSON / body (`429: {...}`, `404: {...}`)
  if (HTTP_STATUS_ENVELOPE_RE.test(trimmed)) {
    return true;
  }

  // JSON error object (`{"name":"APIError","data":{"message":"..."}}`, etc.)
  const jsonObj = tryParseJsonObject(trimmed);
  if (jsonObj !== undefined) {
    const extracted = extractErrorFromJsonRecord(jsonObj);
    if (
      extracted !== undefined &&
      ((extracted.name !== undefined && /Error$/i.test(extracted.name)) ||
        (jsonObj.error !== undefined && extracted.message !== undefined))
    ) {
      return true;
    }
    return false;
  }

  return hasErrorSignature(trimmed);
}

const STACK_FRAME_START_RE =
  /^(?:\s+at\s+(?:async\s+)?(?:\S+\s+\([^)]+\)|[^\s]+:\d+:\d+|node:internal\/|file:\/\/|\/|[A-Za-z0-9_.$]+\([^)]*:\d+\))|Traceback \(most recent call last\):|\s+File "[^"]+", line \d+|goroutine \d+ \[|stack backtrace:|\s+\d+:\s+0x[0-9a-f]+|\s+\.\.\.\s+\d+\s+more\s*$)/;

/**
 * Splits an error message into `head` (the explanatory text to translate) and
 * `tail` (verbatim stack trace frames to preserve untouched and re-append).
 */
export function splitErrorForTranslation(raw: string): { readonly head: string; readonly tail: string } {
  if (typeof raw !== "string" || raw === "") return { head: "", tail: "" };
  const lines = raw.split(/\r?\n/);
  let splitIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (STACK_FRAME_START_RE.test(line)) {
      splitIndex = i;
      break;
    }
  }
  if (splitIndex < 0) {
    return { head: raw, tail: "" };
  }
  if (splitIndex === 0) {
    return { head: "", tail: raw };
  }
  const head = lines.slice(0, splitIndex).join("\n").replace(/\n+$/, "");
  const tail = lines.slice(splitIndex).join("\n");
  return { head, tail };
}

/** `sha256`, `oauth2`, `x509`: digits that name a format rather than randomness. */
const TECHNICAL_WORD_RE = /^(?:sha\d{1,3}|aes\d{3}|rsa\d{3,4}|x509|md5|utf\d{1,2}|base\d{2}|oauth\d|es20\d\d)$/i;

/**
 * A credential has a long run mixing letters and digits, several such runs, or
 * is long and mixed-case with digits; a password only needs a digit or symbol.
 * Paths, URLs, algorithm and encoding names are not credentials.
 */
function looksLikeSecret(value: string, label: string): boolean {
  if (/^(?:~|\.{1,2})?\/|^[A-Za-z]:\\|:\/\//.test(value)) return false;
  if (/pass/i.test(label) && /[^A-Za-z_.-]/.test(value)) return true;
  if (value.length >= 24 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) return true;
  const mixed = (value.match(/[A-Za-z0-9]+/g) ?? []).filter(
    (run) => /[A-Za-z]/.test(run) && /\d/.test(run) && !TECHNICAL_WORD_RE.test(run),
  );
  return mixed.some((run) => run.length >= 7) || mixed.filter((run) => run.length >= 4).length >= 2;
}

function redactSecrets(raw: string): { readonly text: string; readonly redacted: boolean } {
  let text = raw;
  let redacted = false;
  const replaceWithFlag = (re: RegExp, replacer: string | ((...args: string[]) => string)) => {
    const next =
      typeof replacer === "string"
        ? text.replace(re, replacer)
        : text.replace(re, replacer);
    if (next !== text) {
      redacted = true;
      text = next;
    }
  };

  // Authorization headers
  replaceWithFlag(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 ***");
  // URL user:pass@
  replaceWithFlag(/((?:https?|wss?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1***:***@");
  // Sensitive query params
  replaceWithFlag(
    /([?&](?:api_?key|access_?token|refresh_?token|token|secret|password|passwd|auth|sig|signature|key)=)([^&#\s"'<>]+)/gi,
    "$1***",
  );
  // `x-api-key: …`, `API_KEY: "…"`, `Authorization: token …`. The keyword is
  // matched without its prefix, which keeps long hyphenated input linear.
  replaceWithFlag(
    /((?:api[-_]?key|secret|token|password|authorization)["']?\s*[:=]\s*["']?(?:(?:token|bearer|basic)\s+)?)([^\s"'<>,;&|]{8,})/gi,
    (match: string, label: string, value: string) => {
      const secret = value.replace(/[.:!?)\]}]+$/, "");
      return looksLikeSecret(secret, label) ? `${label}***${value.slice(secret.length)}` : match;
    },
  );
  // Common provider token prefixes
  replaceWithFlag(/\bya29\.(?=[\w.-]{15})[\w-]+(?:\.[\w-]+)*/g, "***");
  replaceWithFlag(/\b(?:hf_|npm_)[A-Za-z0-9]{20,}\b/g, "***");
  replaceWithFlag(/\bglpat-[A-Za-z0-9_-]{16,}/g, "***");
  replaceWithFlag(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "***");
  replaceWithFlag(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "***");
  replaceWithFlag(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "***");
  replaceWithFlag(/\bAKIA[0-9A-Z]{16}\b/g, "***");
  replaceWithFlag(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "***");
  replaceWithFlag(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***");
  // Environment variable assignments
  replaceWithFlag(
    /\b([A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH_?KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;|&'"]+)/gi,
    "$1=***",
  );
  // CLI secret flags
  replaceWithFlag(
    /(--(?:token|api-key|apikey|password|passwd|secret)(?:=|\s+))("[^"]*"|'[^']*'|[^\s;|&'"]+)/gi,
    "$1***",
  );
  // JSON secret fields
  replaceWithFlag(
    /("(?:api_?key|apiKey|access_?token|accessToken|refresh_?token|secret|password|authorization)"\s*:\s*")([^"]{6,})(")/gi,
    "$1***$3",
  );

  return { text, redacted };
}

function splitTrailingUrlPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = "";
  while (url.length > 0 && /[.,;:!?)'"\]]$/.test(url)) {
    const last = url[url.length - 1]!;
    if (last === ")" && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) {
      break;
    }
    trailing = last + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

function splitTrailingPathPunctuation(rawPath: string): { path: string; trailing: string } {
  let value = rawPath;
  let trailing = "";
  while (value.length > 0) {
    if (value.endsWith("...")) break;
    const last = value[value.length - 1]!;
    if (/[.,;:!?)'"\]]/.test(last)) {
      trailing = last + trailing;
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return { path: value, trailing };
}

/**
 * Redacts obvious inline secrets/credentials and replaces absolute paths, URLs,
 * UUIDs, and long hashes with numbered placeholders (`<URL_1>`, `<UUID_1>`,
 * `<PATH_1>`, `<HASH_1>`) for safe remote translation and high cache hit rate.
 */
export function prepareErrorForTranslation(raw: string): PreparedErrorText {
  const { text: afterRedact, redacted } = redactSecrets(raw);
  const placeholders: Array<readonly [string, string]> = [];
  const counters = { URL: 0, UUID: 0, PATH: 0, HASH: 0 };

  const alloc = (kind: keyof typeof counters, original: string): string => {
    counters[kind] += 1;
    const token = `<${kind}_${counters[kind]}>`;
    placeholders.push([token, original]);
    return token;
  };

  let out = afterRedact;

  // 1. URLs (http/https/ws/wss/viking/file)
  out = out.replace(/\b(?:https?|wss?|viking|file):\/\/[^\s"'<>]+/gi, (match) => {
    const { url, trailing } = splitTrailingUrlPunctuation(match);
    if (!url) return match;
    return `${alloc("URL", url)}${trailing}`;
  });

  // 2. UUIDs
  out = out.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    (match) => alloc("UUID", match),
  );

  // 3. Windows absolute paths (e.g. C:\Users\foo\bar.ts)
  out = out.replace(/(^|[\s"'(\[=,:])([A-Za-z]:\\[^\s"'<>)\]]+)/g, (_m, lead: string, body: string) => {
    const { path: cleanPath, trailing } = splitTrailingPathPunctuation(body);
    if (!cleanPath) return `${lead}${body}`;
    return `${lead}${alloc("PATH", cleanPath)}${trailing}`;
  });

  // 4. POSIX / home-relative absolute paths (at least two segments, or ~/seg)
  out = out.replace(
    /(^|[\s"'(\[=,:])((?:~\/[^\s"'<>)\]]+|\/(?:[^/\s"'<>)\]]+\/)+[^/\s"'<>)\]]+))/g,
    (_m, lead: string, body: string) => {
      const { path: cleanPath, trailing } = splitTrailingPathPunctuation(body);
      if (!cleanPath || cleanPath.startsWith("//")) return `${lead}${body}`;
      return `${lead}${alloc("PATH", cleanPath)}${trailing}`;
    },
  );

  // 5. Long hex hashes (>= 16 hex chars, optional sha256:/git prefix)
  out = out.replace(/\b(?:sha256:)?[0-9a-f]{16,64}\b/gi, (match) => alloc("HASH", match));

  return { text: out, placeholders, redacted };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Restores placeholders produced by `prepareErrorForTranslation`.
 *
 * Fail-closed: returns `undefined` if any expected placeholder is missing or
 * duplicated in `translated`, or if any unexpected placeholder token remains.
 */
export function restoreErrorPlaceholders(
  translated: string,
  placeholders: ReadonlyArray<readonly [string, string]>,
): string | undefined {
  if (typeof translated !== "string") return undefined;
  const map = new Map<string, string>();
  for (const [token, original] of placeholders) {
    if (countOccurrences(translated, token) !== 1) {
      return undefined;
    }
    map.set(token, original);
  }

  // Reject hallucinated/unexpected placeholder tokens.
  const foundTokens = translated.match(PLACEHOLDER_TOKEN_RE) ?? [];
  for (const token of foundTokens) {
    if (!map.has(token)) {
      return undefined;
    }
  }

  if (map.size === 0) return translated;

  // Single-pass replacement prevents secondary substitution if an original
  // value happens to look like another placeholder token.
  return translated.replace(PLACEHOLDER_TOKEN_RE, (token) => map.get(token) ?? token);
}

/**
 * Validates a translated error head returned by a remote model before showing
 * or caching it: non-empty, contains Chinese characters, not an echo of the
 * source, free of unreplaced placeholders or prompt tags, and bounded in length.
 */
export function validateTranslatedError(originalHead: string, translated: string): boolean {
  if (typeof originalHead !== "string" || typeof translated !== "string") return false;
  const orig = originalHead.trim();
  const clean = translated.trim();
  if (clean === "") return false;
  if (!CJK_RE.test(clean)) return false;
  if (clean === orig) return false;
  if (orig !== "" && clean.replace(/\s+/g, "") === orig.replace(/\s+/g, "")) return false;
  if (HAS_PLACEHOLDER_TOKEN_RE.test(clean)) return false;
  if (PROMPT_TAG_LEAK_RE.test(clean)) return false;
  if (MYMEMORY_WARNING_RE.test(clean)) return false;
  const maxLen = Math.min(4_000, Math.max(240, orig.length * 4));
  if (clean.length > maxLen) return false;
  return true;
}
