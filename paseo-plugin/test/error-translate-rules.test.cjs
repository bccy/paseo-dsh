require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  isStandaloneEnglishErrorMessage,
  isSystemErrorMessage,
  needsErrorTranslation,
  prepareErrorForTranslation,
  restoreErrorPlaceholders,
  splitErrorForTranslation,
  stripSystemErrorPrefix,
  translateLocalError,
  validateTranslatedError,
} = require("../shared/error-translate.ts");

const SOURCE_PATH = path.join(__dirname, "..", "shared", "error-translate.ts");

function assertValidTranslation(res, label) {
  assert.ok(res, `expected local translation for: ${label}`);
  assert.equal(typeof res.short, "string");
  assert.equal(typeof res.message, "string");
  assert.equal(typeof res.complete, "boolean");
  assert.ok(res.short.length > 0 && res.short.length <= 80, `short out of bounds (${res.short.length}): ${res.short}`);
  assert.ok(!res.short.includes("\n"), `short must be single-line: ${res.short}`);
  assert.match(res.short, /[\u3400-\u9fff]/, `short must contain Chinese: ${res.short}`);
  assert.match(res.message, /[\u3400-\u9fff]/, `message must contain Chinese: ${res.message}`);
}

test("shared/error-translate.ts stays runtime-neutral and Hermes-safe", () => {
  const src = fs.readFileSync(SOURCE_PATH, "utf8");
  assert.ok(!/from\s+["']node:/.test(src), "must not import node:* modules");
  assert.ok(!/from\s+["']@getpaseo\//.test(src), "must not import @getpaseo/*");
  assert.ok(!/from\s+["']zod["']/.test(src), "must not import zod");
  // Strip block and line comments before checking regex lookbehind syntax.
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!codeOnly.includes("(?<="), "must not use positive lookbehind");
  assert.ok(!codeOnly.includes("(?<!"), "must not use negative lookbehind");
});

test("AGY / Go file access errors preserve paths and translate reasons", () => {
  const truncated = translateLocalError("failed to access file: stat /home/yywl/magpie/co...");
  assertValidTranslation(truncated, "agy truncated stat");
  assert.ok(truncated.message.includes("/home/yywl/magpie/co..."));
  assert.equal(truncated.complete, true);

  const notFound = translateLocalError(
    "failed to access file: stat /home/yywl/magpie/config.yaml: no such file or directory",
  );
  assertValidTranslation(notFound, "agy stat ENOENT");
  assert.ok(notFound.short.includes("找不到文件或目录"));
  assert.ok(notFound.message.includes("/home/yywl/magpie/config.yaml"));
  assert.equal(notFound.complete, true);

  const perm = translateLocalError("failed to access file: open /etc/shadow: permission denied");
  assertValidTranslation(perm, "agy open permission denied");
  assert.ok(perm.short.includes("权限不足"));
  assert.ok(perm.message.includes("/etc/shadow"));
  assert.equal(perm.complete, true);

  const isDir = translateLocalError("failed to access file: read /home/yywl/apps: is a directory");
  assertValidTranslation(isDir, "agy read is a directory");
  assert.ok(isDir.short.includes("目录"));
  assert.ok(isDir.message.includes("/home/yywl/apps"));
  assert.equal(isDir.complete, true);

  const bareStat = translateLocalError("stat /tmp/missing.json: no such file or directory");
  assertValidTranslation(bareStat, "bare go stat");
  assert.ok(bareStat.message.includes("/tmp/missing.json"));
});

test("DSH file, edit, search, web, args, MCP, and runtime errors", () => {
  const cases = [
    {
      raw: 'Error: cannot read "/tmp/a.txt": not found',
      expect: ["/tmp/a.txt", "无法读取"],
      complete: true,
    },
    {
      raw: 'old_string matched 2 times in "/src/app.ts"; provide a more specific old_string or set replace_all to true',
      expect: ["/src/app.ts", "2", "replace_all"],
      complete: true,
    },
    {
      raw: "glob search failed (exit 2): rg: /tmp/nope: IO error for operation on /tmp/nope: No such file or directory (os error 2)",
      expect: ["退出码 2", "/tmp/nope", "找不到文件或目录", "os error 2"],
      complete: true,
    },
    {
      raw: "web fetch failed: the network request failed (ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE): handshake failed",
      expect: ["网页抓取失败", "ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE", "TLS/SSL"],
      complete: true,
    },
    {
      raw: "web fetch failed: the connection was interrupted (ECONNRESET): socket closed",
      expect: ["网页抓取失败", "ECONNRESET", "中断"],
      complete: true,
    },
    {
      raw: "cross-origin redirect to https://example.com/docs is not followed automatically; retry against that URL directly",
      expect: ["https://example.com/docs", "跨域重定向"],
      complete: true,
    },
    {
      raw: 'invalid arguments: missing required property "description"',
      expect: ['"description"', "缺少必填字段"],
      complete: true,
    },
    {
      raw: 'unknown tool "report_progress"',
      expect: ['"report_progress"', "未知工具"],
      complete: true,
    },
    {
      raw: 'mcp: unknown server "server_browser"; configured: paseo',
      expect: ['"server_browser"', "paseo"],
      complete: true,
    },
    {
      raw: "mcp: tools/call canceled",
      expect: ["MCP", "已取消"],
      complete: true,
    },
    {
      raw: "mcp: Tool speak not found (-32602)",
      expect: ["speak", "-32602"],
      complete: true,
    },
    {
      raw: 'mcp: "server" is required when several are configured (paseo, openviking)',
      expect: ['"server"', "paseo, openviking"],
      complete: true,
    },
    {
      raw: "tool call aborted",
      expect: ["已中止"],
      complete: true,
    },
    {
      raw: "tool call aborted before dispatch",
      expect: ["派发前", "已中止"],
      complete: true,
    },
    {
      raw: "ask_user_question was aborted before the user answered",
      expect: ["提问", "已中止"],
      complete: true,
    },
    {
      raw: 'the user rejected escalating this command to "workspace-write"; it stays denied, so stop and explain instead of working around it',
      expect: ['"workspace-write"', "拒绝"],
      complete: true,
    },
    {
      raw: "code run failed (exception): ReferenceError: foo is not defined",
      expect: ["代码执行失败", "异常", "ReferenceError"],
      complete: false,
    },
    {
      raw: "NOT_FOUND: Directory not found: viking://user/memories",
      expect: ["viking://user/memories", "找不到目录"],
      complete: true,
    },
    {
      raw: "No tool is called in this turn",
      expect: ["未调用任何工具"],
      complete: false,
    },
    {
      raw: "Error: [object Object]",
      expect: ["[object Object]"],
      complete: true,
    },
    {
      raw: "Error: tool call timed out after 30000ms",
      expect: ["30000ms", "超时"],
      complete: true,
    },
    {
      raw: "File sandbox: danger-full-access.",
      expect: ["danger-full-access", "沙箱"],
      complete: true,
    },
    {
      raw: "Command exited with code 127",
      expect: ["127", "状态码"],
      complete: true,
    },
    {
      raw: "Exit code 1",
      expect: ["1"],
      complete: true,
    },
    {
      raw: "Command exited with signal SIGKILL",
      expect: ["SIGKILL"],
      complete: true,
    },
    {
      raw: "Killed by signal SIGTERM",
      expect: ["SIGTERM"],
      complete: true,
    },
    {
      raw: "Command timed out after 60s",
      expect: ["60s", "超时"],
      complete: true,
    },
    {
      raw: "Tool failed",
      expect: ["工具调用失败"],
      complete: true,
    },
    {
      raw: "Tool call failed",
      expect: ["工具调用失败"],
      complete: true,
    },
    {
      raw: "Sub-agent failed",
      expect: ["子智能体"],
      complete: true,
    },
    {
      raw: "User rejected tool use",
      expect: ["拒绝"],
      complete: true,
    },
    {
      raw: "Tool use rejected",
      expect: ["拒绝"],
      complete: true,
    },
    {
      raw: "Compaction failed: context budget exhausted unexpectedly",
      expect: ["上下文压缩失败"],
      complete: false,
    },
    {
      raw: "The turn failed.",
      expect: ["本轮执行失败"],
      complete: true,
    },
    {
      raw: "The model stream was interrupted before it completed.",
      expect: ["模型输出流", "中断"],
      complete: true,
    },
    {
      raw: "DeepSeek Harness exited (code 0, signal none)",
      expect: ["DeepSeek Harness", "0", "none"],
      complete: true,
    },
    {
      raw: "Plugin process exited: dsh-paseo",
      expect: ["dsh-paseo", "已退出"],
      complete: true,
    },
    {
      raw: "Plugin is not available: dsh-paseo",
      expect: ["dsh-paseo", "不可用"],
      complete: true,
    },
    {
      raw: 'session "sess_abc123" is already owned by an active write handle',
      expect: ['"sess_abc123"', "写入句柄"],
      complete: true,
    },
  ];

  for (const item of cases) {
    const res = translateLocalError(item.raw);
    assertValidTranslation(res, item.raw);
    for (const token of item.expect) {
      assert.ok(
        res.message.includes(token),
        `expected "${token}" in translation "${res.message}" for "${item.raw}"`,
      );
    }
    assert.equal(res.complete, item.complete, `complete mismatch for "${item.raw}"`);
  }
});

test("Claude / Codex / AGY provider and system errors", () => {
  const cases = [
    {
      raw: "API Error: 403 Forbidden",
      expect: ["403", "拒绝访问"],
    },
    {
      raw: "API Error: Request rejected (429) · rate limit exceeded",
      expect: ["429", "频率限制"],
      complete: true,
    },
    {
      raw: "Failed to authenticate. API Error: 401 Invalid API key provided",
      expect: ["身份认证失败", "401"],
    },
    {
      raw: "rate limit exceeded: too many requests per minute",
      expect: ["频率限制"],
    },
    {
      raw: "You’ve hit your usage limit. Try again at 3:00 PM.",
      expect: ["使用额度上限"],
    },
    {
      raw: "You've hit your usage limit.",
      expect: ["使用额度上限"],
      complete: true,
    },
    {
      raw: "stream disconnected before completion: unexpected EOF",
      expect: ["输出流", "断开", "EOF"],
      complete: true,
    },
    {
      raw: "unexpected status 401 Unauthorized: token expired",
      expect: ["401", "未授权"],
    },
    {
      raw: "Provider connection closed",
      expect: ["连接已关闭"],
      complete: true,
    },
    {
      raw: "Provider connection refused",
      expect: ["连接被拒绝"],
      complete: true,
    },
    {
      raw: "Process launcher helper IPC disconnected unexpectedly",
      expect: ["IPC", "断开"],
      complete: true,
    },
    {
      raw: "Request timed out.",
      expect: ["请求超时"],
      complete: true,
    },
    {
      raw: "Model unavailable: gemini-pro",
      expect: ["模型", "gemini-pro"],
    },
    {
      raw: "Missing environment variable: `OPENAI_API_KEY`.",
      expect: ["OPENAI_API_KEY", "缺少环境变量"],
      complete: true,
    },
    {
      raw: "Selected model is at capacity. Please try a different model.",
      expect: ["负载已满"],
      complete: true,
    },
    {
      raw: "User location is not supported for the API use.",
      expect: ["地区不支持"],
      complete: true,
    },
    {
      raw: "auth_not_found: no auth available (provider=openai)",
      expect: ["auth_not_found", "provider=openai"],
      complete: true,
    },
    {
      raw: "the turn ended with blocked",
      expect: ["blocked", "阻塞"],
      complete: true,
    },
  ];

  for (const item of cases) {
    const res = translateLocalError(item.raw);
    assertValidTranslation(res, item.raw);
    for (const token of item.expect) {
      assert.ok(
        res.message.includes(token),
        `expected "${token}" in translation "${res.message}" for "${item.raw}"`,
      );
    }
    if (item.complete !== undefined) {
      assert.equal(res.complete, item.complete, `complete mismatch for "${item.raw}"`);
    }
  }
});

test("recursive unwrapping for prefixes, tool_use_error, MCP codes, and JSON envelopes", () => {
  const toolUse = translateLocalError(
    '<tool_use_error>Error: cannot read "/tmp/secret.txt": not found</tool_use_error>',
  );
  assertValidTranslation(toolUse, "tool_use_error wrap");
  assert.ok(toolUse.message.includes("/tmp/secret.txt"));
  assert.equal(toolUse.complete, true);

  const sysWrapped = translateLocalError(
    "[System Error] The model stream was interrupted before it completed.",
  );
  assertValidTranslation(sysWrapped, "system error wrap");
  assert.ok(sysWrapped.message.includes("模型输出流"));
  assert.equal(sysWrapped.complete, true);

  const mcpWrapped = translateLocalError('MCP error -32602: Tool speak not found (-32602)');
  assertValidTranslation(mcpWrapped, "MCP error wrap");
  assert.ok(mcpWrapped.message.includes("-32602"));
  assert.ok(mcpWrapped.message.includes("speak"));

  const status429 = translateLocalError(
    '429: {"code":null,"message":"rate limit exceeded"}',
  );
  assertValidTranslation(status429, "429 JSON envelope");
  assert.ok(status429.message.includes("429"));
  assert.ok(status429.message.includes("频率限制"));
  assert.equal(status429.complete, true);

  const status404 = translateLocalError(
    '404: {"error":{"message":"Model not found","code":"model_not_found"}}',
  );
  assertValidTranslation(status404, "404 JSON envelope");
  assert.ok(status404.message.includes("404"));
  assert.ok(status404.message.includes("model_not_found"));

  const apiJson = translateLocalError(
    '{"name":"APIError","data":{"message":"Request timed out."}}',
  );
  assertValidTranslation(apiJson, "APIError JSON");
  assert.ok(apiJson.message.includes("API 错误"));
  assert.ok(apiJson.message.includes("请求超时"));
  assert.equal(apiJson.complete, true);

  const unknownJson = translateLocalError(
    '{"name":"UnknownError","data":{"message":"unexpected EOF"}}',
  );
  assertValidTranslation(unknownJson, "UnknownError JSON");
  assert.ok(unknownJson.message.includes("EOF"));
  assert.equal(unknownJson.complete, true);

  // Unknown prose returns undefined for Layer 2 fallback
  assert.equal(
    translateLocalError("Something strange happened inside custom scheduler pipeline"),
    undefined,
  );
  // Already Chinese returns undefined
  assert.equal(translateLocalError("读取文件失败：找不到目标路径"), undefined);
});

test("AGY tool execution/validation envelopes and high-frequency errors", () => {
  const cases = [
    {
      raw: "Encountered error in tool execution: file does not exist",
      expect: ["文件不存在"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: path is a directory, not a file",
      expect: ["目录", "文件"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: failed to read file: open /etc/shadow: permission denied",
      expect: ["无法读取文件", "权限不足", "/etc/shadow"],
      complete: true,
    },
    {
      raw: "failed to write file: open /var/log/app.log: read-only file system",
      expect: ["无法写入文件", "只读", "/var/log/app.log"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: invalid line range: StartLine 100 is greater than EndLine 10",
      expect: ["行号范围无效", "StartLine 100", "EndLine 10"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: target content not found in the file; the Target must exactly match existing file text, including whitespace",
      expect: ["未找到目标文本", "Target"],
      complete: true,
    },
    {
      raw: 'target content not found in file "/src/main.ts"',
      expect: ["/src/main.ts", "未找到目标文本"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: /home/yywl/apps/paseo-dsh/LICENSE already exists. To overwrite it, retry with Overwrite=true. To edit it, view its contents first and use a code edit tool. Otherwise, choose a different file name",
      expect: ["/home/yywl/apps/paseo-dsh/LICENSE", "Overwrite=true", "已存在"],
      complete: true,
    },
    {
      raw: "/tmp/demo.txt already exists. To overwrite it, retry with Overwrite=true.",
      expect: ["/tmp/demo.txt", "Overwrite=true"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: /home/yywl/apps/paseo-dsh/__missing__.txt does not exist; the file may have been moved, renamed, or deleted",
      expect: ["/home/yywl/apps/paseo-dsh/__missing__.txt", "不存在"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: Error: cwd does not exist: /home/yywl/apps/paseo-dsh/__missing_dir__",
      expect: ["工作目录不存在", "/home/yywl/apps/paseo-dsh/__missing_dir__"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: invalid task ID format: "nonexistent-task-id-999"',
      expect: ["任务 ID 格式无效", '"nonexistent-task-id-999"'],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: recipient "00000000-0000-0000-0000-000000000000" not found',
      expect: ["找不到接收方", "00000000-0000-0000-0000-000000000000"],
      complete: true,
    },
    {
      raw: "recipient worker-2 not found",
      expect: ["找不到接收方", "worker-2"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: invalid CronExpression "not-a-valid-cron": expected exactly 5 fields, found 1: [not-a-valid-cron]',
      expect: ['CronExpression "not-a-valid-cron"', "5", "1"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: failed to read workflow script "/home/yywl/apps/paseo-dsh/__missing__.py": lstat /home/yywl/apps/paseo-dsh/__missing__.py: no such file or directory',
      expect: ["/home/yywl/apps/paseo-dsh/__missing__.py", "找不到文件或目录"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: subagent "nonexistent_subagent_type_test" not found or not allowed to be invoked',
      expect: ['"nonexistent_subagent_type_test"', "子智能体"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: conversation "not-a-valid-uuid" is not an active subagent of this conversation, so nothing was killed; run the "list" action to see the active subagents and their ids',
      expect: ['"not-a-valid-uuid"', "活跃子智能体", '"list"'],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: server nonexistent_mcp_server_test is not allowed in this context",
      expect: ["nonexistent_mcp_server_test", "不允许"],
      complete: true,
    },
    {
      raw: "Encountered error in tool execution: declaring permissions: model output error: invalid tool call error (invalid_args) tool missing_tool_test is not enabled for server nonexistent_mcp_server_test",
      expect: ["nonexistent_mcp_server_test", "missing_tool_test", "未启用"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool execution: failed to read resource viking://user/yywl/__missing__: calling "resources/read": Unknown resource: viking://user/yywl/__missing__',
      expect: ["viking://user/yywl/__missing__", "未知资源"],
      complete: true,
    },
    {
      raw: 'Encountered error in tool validation: invalid arguments: missing required property "Prompt"',
      expect: ["参数无效", '"Prompt"'],
      complete: true,
    },
  ];

  for (const item of cases) {
    const res = translateLocalError(item.raw);
    assertValidTranslation(res, item.raw);
    for (const token of item.expect) {
      assert.ok(
        res.message.includes(token),
        `expected "${token}" in translation "${res.message}" for "${item.raw}"`,
      );
    }
    assert.equal(res.complete, item.complete, `complete mismatch for "${item.raw}"`);
  }

  // Partial local match with untranslated English detail must stay complete=false so Layer 2 takes over
  const partialValidation = translateLocalError(
    "Encountered error in tool validation: invalid arguments:\n- at '/Description': minLength: got 0, want 1",
  );
  assertValidTranslation(partialValidation, "partial multi-line tool validation");
  assert.equal(partialValidation.complete, false);

  const partialLineRange = translateLocalError(
    "Encountered error in tool execution: invalid line range: end offset exceeds virtual buffer boundary",
  );
  assertValidTranslation(partialLineRange, "partial line range");
  assert.equal(partialLineRange.complete, false);

  // Unknown text inside AGY envelope must return undefined (not fabricated)
  assert.equal(
    translateLocalError(
      "Encountered error in tool execution: The custom telemetry dispatcher lost shard quorum",
    ),
    undefined,
  );
  // Ordinary prose containing phrases like "file does not exist" must not false-match
  assert.equal(
    translateLocalError("We noticed the file does not exist in staging yet."),
    undefined,
  );
  assert.equal(
    translateLocalError("The recipient alice not found warning is expected in dry-run."),
    undefined,
  );
});

test("Claude live tool and model errors with positive and false-positive guards", () => {
  const cwdMissing = translateLocalError(
    "File does not exist. Note: your current working directory is /home/yywl/apps/paseo-dsh.",
  );
  assertValidTranslation(cwdMissing, "claude file missing with cwd");
  assert.equal(cwdMissing.short, "文件不存在");
  assert.ok(cwdMissing.message.includes("/home/yywl/apps/paseo-dsh"));
  assert.equal(cwdMissing.complete, true);

  const editNotFound = translateLocalError(
    "<tool_use_error>String to replace not found in file.\nString: not-present-xyz-demo</tool_use_error>",
  );
  assertValidTranslation(editNotFound, "claude multiline String to replace not found");
  assert.equal(editNotFound.short, "文件中未找到要替换的文本");
  assert.ok(editNotFound.message.includes("String: not-present-xyz-demo"));
  assert.equal(editNotFound.complete, true);

  const eisdir = translateLocalError(
    "EISDIR: illegal operation on a directory, read '/tmp/paseo-error-demo'",
  );
  assertValidTranslation(eisdir, "claude EISDIR");
  assert.ok(eisdir.short.includes("目录"));
  assert.ok(eisdir.short.includes("/tmp/paseo-error-demo"));
  assert.ok(eisdir.message.includes("/tmp/paseo-error-demo"));
  assert.ok(eisdir.message.includes("EISDIR"));
  assert.equal(eisdir.complete, true);

  const rejectedPlain = translateLocalError(
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
  );
  assertValidTranslation(rejectedPlain, "claude user rejected tool use");
  assert.equal(rejectedPlain.short, "已拒绝执行该工具");
  assert.equal(rejectedPlain.complete, true);

  const rejectedWithCorrection = translateLocalError(
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.\nCorrection to the text above: the user wants you to inspect first.",
  );
  assertValidTranslation(rejectedWithCorrection, "claude user rejected with correction");
  assert.equal(rejectedWithCorrection.short, "已拒绝执行该工具");
  assert.equal(rejectedWithCorrection.complete, true);

  const modelIssueRaw =
    "There's an issue with the selected model (claude-haiku-5-5). It may not exist or you may not have access to it.";
  const modelIssue = translateLocalError(modelIssueRaw);
  assertValidTranslation(modelIssue, "claude selected model issue");
  assert.ok(modelIssue.short.includes("所选模型不可用"));
  assert.ok(modelIssue.short.includes("claude-haiku-5-5"));
  assert.ok(modelIssue.message.includes("claude-haiku-5-5"));
  assert.equal(modelIssue.complete, true);
  assert.equal(isStandaloneEnglishErrorMessage(modelIssueRaw), true);

  const domainVerify = translateLocalError(
    "Unable to verify if domain claude.com is safe to fetch. This may be due to network restrictions or enterprise security policies blocking claude.ai.",
  );
  assertValidTranslation(domainVerify, "claude web fetch domain safety");
  assert.ok(domainVerify.short.includes("无法验证该域名是否可安全抓取"));
  assert.ok(domainVerify.short.includes("claude.com"));
  assert.ok(domainVerify.message.includes("claude.com"));
  assert.ok(domainVerify.message.includes("claude.ai"));
  assert.equal(domainVerify.complete, true);

  // False-positive protection on ordinary English prose
  assert.equal(
    translateLocalError("In this note, EISDIR means you tried to read a directory in Node.js."),
    undefined,
  );
  assert.equal(
    translateLocalError("Usually the user doesn't want to proceed with this tool use unless confirmed."),
    undefined,
  );
  assert.equal(
    translateLocalError("Sometimes there's an issue with the selected model when quotas reset."),
    undefined,
  );
  assert.equal(
    translateLocalError("If we are unable to verify if domain example.com is safe to fetch, we skip it."),
    undefined,
  );
});

test("extended Claude and Codex tool, fs, shell, patch, and MCP errors", () => {
  const cases = [
    // Claude tool errors
    {
      raw: "Cannot use '/proc/1/mem': it is or leads to a device or process file.",
      expect: ["/proc/1/mem", "设备", "进程文件"],
      complete: true,
    },
    {
      raw: "Found 2 matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: hello",
      expect: ["2", "replace_all", "String: hello"],
      complete: true,
    },
    {
      raw: "File content (50000 tokens) exceeds maximum allowed tokens (25000). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.",
      expect: ["50000", "25000", "offset", "limit"],
      complete: true,
    },
    {
      raw: "InputValidationError: Invalid arguments for tool Edit: old_string is required",
      expect: ["Edit", "old_string", "缺少必填参数"],
      complete: true,
    },
    {
      raw: "EACCES: permission denied, open '/etc/shadow'",
      expect: ["/etc/shadow", "权限不足", "EACCES"],
      complete: true,
    },
    {
      raw: "ENOENT: no such file or directory, open '/tmp/x'",
      expect: ["/tmp/x", "找不到文件或目录", "ENOENT"],
      complete: true,
    },
    {
      raw: "EPERM: operation not permitted, unlink '/protected/file'",
      expect: ["/protected/file", "操作不被允许", "EPERM"],
      complete: true,
    },
    {
      raw: "ENOTDIR: not a directory, scandir '/tmp/file.txt'",
      expect: ["/tmp/file.txt", "非目录项", "ENOTDIR"],
      complete: true,
    },
    {
      raw: "ENOSPC: no space left on device, write '/var/tmp/out.bin'",
      expect: ["/var/tmp/out.bin", "磁盘空间不足", "ENOSPC"],
      complete: true,
    },
    {
      raw: "MCP error -32000: Connection closed",
      expect: ["-32000", "连接已关闭"],
      complete: true,
    },
    {
      raw: "MCP error -32001: Request timed out",
      expect: ["-32001", "请求超时"],
      complete: true,
    },
    // Codex tool / runtime errors
    {
      raw: "Patch apply failed",
      expect: ["应用补丁失败"],
      complete: true,
    },
    {
      raw: "Command failed",
      expect: ["命令执行失败"],
      complete: true,
    },
    {
      raw: "Image generation failed",
      expect: ["图片生成失败"],
      complete: true,
    },
    {
      raw: "Question dismissed",
      expect: ["提问已关闭"],
      complete: true,
    },
    {
      raw: "apply_patch verification failed: Failed to find expected lines in /tmp/x:\nold",
      expect: ["/tmp/x", "补丁校验失败", "old"],
      complete: true,
    },
    // POSIX shell stderr
    {
      raw: "ls: cannot access '/tmp/paseo-error-demo/no-such-dir': No such file or directory",
      expect: ["/tmp/paseo-error-demo/no-such-dir", "找不到文件或目录"],
      complete: true,
    },
    {
      raw: "cat: /tmp/paseo-error-demo/no-such-file: No such file or directory",
      expect: ["cat", "/tmp/paseo-error-demo/no-such-file", "找不到文件或目录"],
      complete: true,
    },
    {
      raw: "bash: line 1: paseo_demo_nonexistent_command_xyz: command not found",
      expect: ["paseo_demo_nonexistent_command_xyz", "找不到命令"],
      complete: true,
    },
    {
      raw: "touch: cannot touch '/root/x': Permission denied",
      expect: ["/root/x", "权限不足"],
      complete: true,
    },
    {
      raw: "cat: /tmp/paseo-error-demo: Is a directory",
      expect: ["cat", "/tmp/paseo-error-demo", "目录"],
      complete: true,
    },
    // Codex MCP startup / auth / HTTP
    {
      raw: "MCP handshake failed",
      expect: ["MCP 握手失败"],
      complete: true,
    },
    {
      raw: "Reauthentication required",
      expect: ["需要重新认证"],
      complete: true,
    },
    {
      raw: "HTTP 401",
      expect: ["HTTP 401", "未授权"],
      complete: true,
    },
    {
      raw: "HTTP 500 Internal Server Error",
      expect: ["HTTP 500", "服务端内部错误"],
      complete: true,
    },
  ];

  for (const item of cases) {
    const res = translateLocalError(item.raw);
    assertValidTranslation(res, item.raw);
    for (const token of item.expect) {
      assert.ok(
        res.message.includes(token),
        `expected "${token}" in translation "${res.message}" for "${item.raw}"`,
      );
    }
    assert.equal(res.complete, item.complete, `complete mismatch for "${item.raw}"`);
  }

  // Partial details keep complete=false so Layer 2 can translate the English detail
  const partialValidation = translateLocalError(
    "InputValidationError: Invalid arguments for tool Edit: replacement block must differ from original snippet",
  );
  assertValidTranslation(partialValidation, "partial InputValidationError");
  assert.equal(partialValidation.complete, false);

  const partialHandshake = translateLocalError(
    "MCP handshake failed: server closed stream before sending initialize capabilities",
  );
  assertValidTranslation(partialHandshake, "partial MCP handshake failed");
  assert.equal(partialHandshake.complete, false);

  // False-positive protection on ordinary English prose
  assert.equal(
    translateLocalError("When a patch apply failed event is logged, check the diff context."),
    undefined,
  );
  assert.equal(
    translateLocalError("An HTTP 500 response indicates a temporary server issue."),
    undefined,
  );
  assert.equal(
    translateLocalError("Note: cat is often used to print files in bash scripts."),
    undefined,
  );
  assert.equal(
    translateLocalError("Please confirm whether reauthentication required flags are cleared."),
    undefined,
  );
});

test("isSystemErrorMessage and stripSystemErrorPrefix", () => {
  assert.equal(isSystemErrorMessage("[System Error] Provider connection closed"), true);
  assert.equal(isSystemErrorMessage("  \n[System Error]: Request timed out."), true);
  assert.equal(isSystemErrorMessage("Normal text [System Error] inside"), false);

  assert.equal(
    stripSystemErrorPrefix("[System Error] Provider connection closed"),
    "Provider connection closed",
  );
  assert.equal(
    stripSystemErrorPrefix("  [System Error]:  Request timed out.  "),
    "Request timed out.",
  );
  assert.equal(stripSystemErrorPrefix("  plain text  "), "plain text");
});

test("needsErrorTranslation positive and negative cases", () => {
  // Positive
  assert.equal(needsErrorTranslation("The model stream was interrupted before it completed."), true);
  assert.equal(needsErrorTranslation('Error: cannot read "/home/yywl/文档/a.txt": not found'), true);
  assert.equal(needsErrorTranslation("Tool failed"), true);
  assert.equal(needsErrorTranslation('{"name":"UnknownError","data":{"message":"unexpected EOF"}}'), true);

  // Negative
  assert.equal(needsErrorTranslation(""), false);
  assert.equal(needsErrorTranslation("   "), false);
  assert.equal(needsErrorTranslation("读取 /home/yywl/apps/paseo-dsh/README.md 失败：权限不足"), false);
  assert.equal(needsErrorTranslation("调用 read_file 失败：ENOENT"), false);
  assert.equal(needsErrorTranslation("/home/yywl/apps/paseo-dsh/paseo-plugin/shared/error-translate.ts"), false);
  assert.equal(needsErrorTranslation("https://example.com/api/v1/health"), false);
  assert.equal(needsErrorTranslation("ENOENT"), false);
  assert.equal(needsErrorTranslation("const value = computeScore(items);"), false);
  assert.equal(needsErrorTranslation('{"status":"ok","count":3}'), false);
});

test("isStandaloneEnglishErrorMessage intercepts standalone errors and ignores prose/code/Chinese", () => {
  const positives = [
    "[System Error] The model stream was interrupted before it completed.",
    "[System Error] Custom upstream gateway dropped the TCP stream unexpectedly.",
    "API Error: 403 Forbidden",
    "API Error: Request rejected (429) · Too many requests",
    "Failed to authenticate. API Error: 401 unauthorized",
    "rate limit exceeded: please retry after 30s",
    "stream disconnected before completion: unexpected EOF",
    "unexpected status 401 Unauthorized: invalid token",
    "Provider connection closed",
    "Provider connection refused",
    "Process launcher helper IPC disconnected unexpectedly",
    "DeepSeek Harness exited (code 0, signal none)",
    "You’ve hit your usage limit. Try again later.",
    '429: {"code":null,"message":"Too Many Requests"}',
    '404: {"message":"Not Found"}',
    '{"name":"APIError","data":{"message":"gateway timeout"}}',
    '{"name":"UnknownError","data":{"message":"unexpected EOF"}}',
    "Selected model is at capacity. Please try a different model.",
    "User location is not supported for the API use.",
    "Missing environment variable: `OPENAI_API_KEY`.",
  ];
  for (const text of positives) {
    assert.equal(isStandaloneEnglishErrorMessage(text), true, `expected true for: ${text}`);
  }

  const negatives = [
    "",
    "[System Error] 已在本地完成恢复，请继续操作。",
    "刚才工具返回了 API Error: 429，我已经为你切换备用路由。",
    "The error occurs because the database connection pool was closed before the query finished.",
    "Here is why the request failed: your local proxy blocked the TLS handshake.",
    "Error: demo\n```ts\nthrow new Error('boom');\n```",
    "# Troubleshooting\n\nAPI Error: 403 means your token lacks permission.",
    "API Error: 403\n\nParagraph two explaining the root cause.\n\nParagraph three with next steps.",
    '{"status":"ok","items":[1,2,3]}',
  ];
  for (const text of negatives) {
    assert.equal(isStandaloneEnglishErrorMessage(text), false, `expected false for: ${text}`);
  }
});

test("splitErrorForTranslation separates explanatory head from stack trace tail", () => {
  const noStack = splitErrorForTranslation("Request timed out.");
  assert.deepEqual(noStack, { head: "Request timed out.", tail: "" });

  const jsStack = [
    "TypeError: Cannot read properties of undefined (reading 'id')",
    "    at parseItem (/home/yywl/app/src/parser.ts:42:13)",
    "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    "Caused by: Error: inner failure",
    "    at load (/home/yywl/app/src/loader.ts:10:5)",
  ].join("\n");
  const splitJs = splitErrorForTranslation(jsStack);
  assert.equal(splitJs.head, "TypeError: Cannot read properties of undefined (reading 'id')");
  assert.ok(splitJs.tail.startsWith("    at parseItem"));
  assert.ok(splitJs.tail.includes("node:internal/process/task_queues:95:5"));
  assert.ok(splitJs.tail.includes("Caused by: Error: inner failure"));
  assert.equal(`${splitJs.head}\n${splitJs.tail}`, jsStack);

  const pyStack = [
    "code run failed (exception): NameError: name 'x' is not defined",
    "Traceback (most recent call last):",
    '  File "/tmp/run.py", line 3, in <module>',
    "    print(x)",
  ].join("\n");
  const splitPy = splitErrorForTranslation(pyStack);
  assert.equal(splitPy.head, "code run failed (exception): NameError: name 'x' is not defined");
  assert.ok(splitPy.tail.startsWith("Traceback (most recent call last):"));
});

test("prepareErrorForTranslation redacts secrets and round-trips placeholders safely", () => {
  const raw = [
    "Request to https://user:supersecret@api.example.com/v1/run?api_key=abc123xyz&ok=1 failed",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig1234567890",
    "key=sk-proj-1234567890abcdef token=ghp_1234567890abcdef1234567890 google=AIzaSyA1234567890abcdef123456",
    "OPENAI_API_KEY=secret_value_999",
    "file /home/yywl/magpie/config.yaml and /home/yywl/magpie/config.yaml and C:\\Users\\dev\\app.ts",
    "session 39f521c8-d85a-42b3-ab77-393352e3ad5f commit 0123456789abcdef0123456789abcdef01234567",
  ].join("\n");

  const prepared = prepareErrorForTranslation(raw);
  assert.equal(prepared.redacted, true);
  // No raw secrets or private paths may leak into prepared.text
  assert.ok(!prepared.text.includes("supersecret"));
  assert.ok(!prepared.text.includes("abc123xyz"));
  assert.ok(!prepared.text.includes("sk-proj-1234567890abcdef"));
  assert.ok(!prepared.text.includes("ghp_1234567890abcdef1234567890"));
  assert.ok(!prepared.text.includes("AIzaSyA1234567890abcdef123456"));
  assert.ok(!prepared.text.includes("secret_value_999"));
  assert.ok(!prepared.text.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!prepared.text.includes("/home/yywl/magpie/config.yaml"));
  assert.ok(!prepared.text.includes("C:\\Users\\dev\\app.ts"));
  assert.ok(!prepared.text.includes("39f521c8-d85a-42b3-ab77-393352e3ad5f"));
  assert.ok(!prepared.text.includes("0123456789abcdef0123456789abcdef01234567"));

  assert.ok(prepared.text.includes("<URL_1>"));
  assert.ok(prepared.text.includes("<UUID_1>"));
  assert.ok(prepared.text.includes("<PATH_1>"));
  assert.ok(prepared.text.includes("<PATH_2>"));
  assert.ok(prepared.text.includes("<PATH_3>"));
  assert.ok(prepared.text.includes("<HASH_1>"));

  // Simulated Chinese translation keeping every placeholder intact
  const fakeTranslated = prepared.text
    .replace("Request to", "请求")
    .replace("failed", "失败")
    .replace("file", "文件");
  const restored = restoreErrorPlaceholders(fakeTranslated, prepared.placeholders);
  assert.ok(restored !== undefined);
  assert.ok(restored.includes("/home/yywl/magpie/config.yaml"));
  assert.ok(restored.includes("C:\\Users\\dev\\app.ts"));
  assert.ok(restored.includes("39f521c8-d85a-42b3-ab77-393352e3ad5f"));
  assert.ok(restored.includes("0123456789abcdef0123456789abcdef01234567"));
  // Redacted URL remains redacted after restore
  assert.ok(restored.includes("https://***:***@api.example.com/v1/run?api_key=***&ok=1"));
  assert.ok(!restored.includes("supersecret"));
});

test("restoreErrorPlaceholders fails closed on missing, duplicated, or hallucinated tokens", () => {
  const placeholders = [
    ["<PATH_1>", "/tmp/a.txt"],
    ["<PATH_2>", "/tmp/b.txt"],
  ];

  // Missing <PATH_2>
  assert.equal(restoreErrorPlaceholders("无法将 <PATH_1> 复制到目标", placeholders), undefined);
  // Duplicated <PATH_1>
  assert.equal(restoreErrorPlaceholders("无法将 <PATH_1> 和 <PATH_1> 复制到 <PATH_2>", placeholders), undefined);
  // Hallucinated <PATH_3>
  assert.equal(
    restoreErrorPlaceholders("无法将 <PATH_1> 复制到 <PATH_2> 以及 <PATH_3>", placeholders),
    undefined,
  );
  // Exact match succeeds and avoids secondary substitution if original text contains token syntax
  const tricky = [
    ["<PATH_1>", "/tmp/<PATH_2>/a.txt"],
    ["<PATH_2>", "/tmp/b.txt"],
  ];
  assert.equal(
    restoreErrorPlaceholders("从 <PATH_1> 到 <PATH_2>", tricky),
    "从 /tmp/<PATH_2>/a.txt 到 /tmp/b.txt",
  );
});

test("validateTranslatedError accepts valid Chinese and rejects bad outputs", () => {
  assert.equal(validateTranslatedError("Connection refused", "连接被拒绝"), true);
  assert.equal(validateTranslatedError("failed to open /a/b", "无法打开 /a/b：权限不足"), true);

  // Reject empty, non-Chinese, echo, unreplaced placeholder, prompt leak, MyMemory warning, runaway length
  assert.equal(validateTranslatedError("Connection refused", ""), false);
  assert.equal(validateTranslatedError("Connection refused", "   "), false);
  assert.equal(validateTranslatedError("Connection refused", "Connection rejected"), false);
  assert.equal(validateTranslatedError("已经失败", "已经失败"), false);
  assert.equal(validateTranslatedError("failed to open /a/b", "无法打开 <PATH_1>"), false);
  assert.equal(validateTranslatedError("failed", "<source>失败</source>"), false);
  assert.equal(validateTranslatedError("failed", "MYMEMORY WARNING: 超过配额"), false);
  assert.equal(validateTranslatedError("short err", "错".repeat(300)), false);
});

test("POSIX reason words only match where a reason ends", () => {
  const missing = translateLocalError('cannot read "/tmp/a": no such file exists');
  assert.ok(!missing.message.includes("文件已存在"), missing.message);
  assert.equal(missing.complete, false);
  assert.ok(translateLocalError('cannot write "/tmp/a": file already exists').message.includes("文件已存在"));

  const parser = translateLocalError("web fetch failed: SyntaxError: Unexpected EOF while parsing JSON");
  assert.ok(!parser.message.includes("连接意外中断"), parser.message);
  assert.ok(translateLocalError('web fetch failed: Get "https://example.test": EOF').message.includes("EOF"));
});

test("replies that merely open like an error stay ordinary assistant messages", () => {
  const replies = [
    "Command timed out after 10 minutes, so I will split the build into smaller steps.",
    "Exit code 1 usually means the grep found no matches, which is expected here.",
    "Failed to authenticate? Run `gh auth login` and try again.",
    "Rate limit exceeded errors are retried automatically by the client.",
  ];
  for (const text of replies) {
    assert.equal(isStandaloneEnglishErrorMessage(text), false, text);
  }
  const reports = [
    "Command timed out after 2m 0.0s",
    "Exit code 1\nbash: foo: command not found",
    "unexpected status 503 Service Unavailable: upstream down",
    "You've hit your usage limit · resets 3pm",
    "Prompt is too long",
  ];
  for (const text of reports) {
    assert.equal(isStandaloneEnglishErrorMessage(text), true, text);
  }
});

test("a rejected tool keeps the user's feedback", () => {
  const res = translateLocalError(
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n别改这个文件",
  );
  assert.ok(res.message.includes("别改这个文件"), res.message);
});

test("long command output stays verbatim and is never handed to the model", () => {
  const log = Array.from({ length: 12 }, (_, i) => `building module number ${i} of the demo project`).join("\n");
  const long = translateLocalError(`Exit code 1\n${log}`);
  assert.equal(long.complete, true);
  assert.ok(long.message.endsWith(log));
  assert.equal(translateLocalError("Exit code 1\nthe demo server refused the upload").complete, false);
  assert.equal(translateLocalError("Exit code 127\nbash: foo: command not found").short, "命令退出（状态码 127）：找不到命令：foo");
});

test("model transport, gateway and quota failures translate locally", () => {
  const url = "https://api.example.test/v1:streamGenerateContent?alt=sse";
  const cases = [
    [`API error (attempt 2): request failed: Post "${url}": EOF`, "第 2 次尝试", "EOF"],
    [`request failed: Post "${url}": net/http: TLS handshake timeout`, "TLS 握手超时", "api.example.test"],
    [`request failed: Post "${url}": Post "https://auth.example.test/token": dial tcp: lookup auth.example.test: no such host`, "无法解析域名", "auth.example.test"],
    [`request failed: Post "${url}": read tcp 10.0.0.2:5000->10.0.0.3:443: read: connection reset by peer`, "连接被对端重置"],
    ["API error (attempt 1): stream reading error: unexpected EOF", "读取响应流失败"],
    ["Error: DeepSeek API error (HTTP 404): failed to fetch URL (request_id: abc-123)", "无法抓取该 URL", "abc-123"],
    [
      'Error: DeepSeek API error (HTTP 404): failed to fetch URL (request_id: abc-123)\n\nThe web request used endpoint "https://api.example.test/fetch". Fetch endpoint configuration is separate from chat. Only the user should choose it.',
      "无法抓取该 URL",
      "https://api.example.test/fetch",
    ],
    ["Connection error.: getaddrinfo EAI_AGAIN api.example.test", "域名解析失败"],
    ["503 status code (no body)", "服务暂不可用"],
    ['API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', "服务端内部错误"],
    ["agy bridge: Antigravity quota reached: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h9m11s.", "第三方模型额度已用尽", "4h9m11s"],
    ["⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 25m1s.", "个人额度已用尽", "25m1s"],
  ];
  for (const [raw, ...expected] of cases) {
    const res = translateLocalError(raw);
    assertValidTranslation(res, raw);
    assert.equal(res.complete, true, raw);
    for (const part of expected) assert.ok(res.message.includes(part), `${raw} => ${res.message}`);
  }
});

test("tool, schema and MCP wrapper failures translate locally", () => {
  const cases = [
    ["Error: wait aborted", "等待已中止"],
    ["Input validation error: Invalid arguments for tool create_agent: settings: Invalid input: expected object, received array", "应为对象，实际为数组"],
    ["Input validation error: Invalid arguments for tool demo: title: Invalid input: expected string, received undefined", "缺少必填字段 title"],
    [
      'Error: mcp: demo/inspect reported an error: MCP error -32602: Input validation error: Invalid arguments for tool inspect: [{"path":["provider"],"message":"Invalid input: expected string, received undefined"}]',
      "缺少必填字段 provider",
    ],
    ['calling "tools/call": Tool demo_list not found', "demo_list"],
    ['{"serverId":"srv_demo","error":"Agent not found: demo-id"}', "找不到智能体 demo-id"],
    ['Error: cannot read "/tmp/demo.png": binary file', "二进制文件"],
    ['cannot kill task "demo/task-1": task is not running (status: DONE)', "任务未在运行"],
  ];
  for (const [raw, expected] of cases) {
    const res = translateLocalError(raw);
    assertValidTranslation(res, raw);
    assert.equal(res.complete, true, raw);
    assert.ok(res.message.includes(expected), `${raw} => ${res.message}`);
  }
  // Row headlines translate the first line only; no dangling bracket or heading.
  assert.equal(
    translateLocalError("Input validation error: Invalid arguments for tool demo: [").message,
    "工具 demo 参数校验失败",
  );
  assert.equal(translateLocalError("Error: mcp: demo/click reported an error: ### Error").message, "MCP 工具 demo/click 返回错误");
});

test("batch edit reports translate line by line and keep quoted code", () => {
  const code = "    12:   return target text not found;";
  const res = translateLocalError(
    [
      "Partial edit applied (1/2 file(s) written; 1 file(s) failed — do NOT re-send applied files):",
      "",
      "Failed (retry ONLY these failed file(s); do NOT re-send applied files):",
      "- demo/a.py hunk #1: target text not found. Re-read the file and copy the exact current target, including whitespace, or correct 'path'.",
      "  Closest match near line 12 (lines 10-14):",
      code,
      "- demo/b.py hunk #2: target matched 2 times (lines: 3-4, 8-9). Narrow the line bounds or include more surrounding text. Set replaceAll: true only if every match in scope should change.",
      "",
      "Applied:",
      "- demo/c.py: updated (2 matches), lines +5",
    ].join("\n"),
  );
  assertValidTranslation(res, "batch edit");
  assert.equal(res.complete, true);
  assert.equal(res.short, "编辑失败：demo/a.py 未找到目标文本");
  assert.ok(res.message.split("\n").includes(code), "quoted code is untouched");
  assert.ok(res.message.includes("目标匹配到 2 处"));
  assert.ok(!res.message.includes("Re-read the file"));
  const unknown = translateLocalError("Atomic edit aborted (0 files modified):\n- demo/a.py: something brand new went wrong here");
  assert.equal(unknown.complete, false, "an unrecognized line still reaches the model");
});

test("redaction covers header, YAML and provider token shapes", () => {
  const fake = (a, b) => a + b;
  const samples = [
    fake("x-api-key: ", "abcd1234efgh5678 rejected"),
    fake('API_KEY: "', 'abcd1234efgh5678" not accepted'),
    fake("Authorization: token ", "abcd1234efgh5678 was refused"),
    fake("token ya29.", "abcd1234efgh5678ijkl expired"),
    fake("invalid hf_", "abcdefghij0123456789abcd supplied"),
    fake("glpat-", "abcd1234efgh5678ijkl lacks scope"),
  ];
  for (const sample of samples) {
    const { text, redacted } = prepareErrorForTranslation(sample);
    assert.equal(redacted, true, sample);
    assert.ok(!text.includes("abcd1234efgh5678") && !text.includes("abcdefghij0123456789"), text);
  }
  const prose = "token: expired, max_tokens: 4096, password: required";
  assert.equal(prepareErrorForTranslation(prose).text, prose);
});

test("redaction stays linear, spares technical values and covers dotted or colon tokens", () => {
  const started = performance.now();
  prepareErrorForTranslation("a-".repeat(20_000));
  assert.ok(performance.now() - started < 500, "long hyphenated input must not backtrack quadratically");

  for (const text of [
    "Invalid token: utf-8-encoding",
    "Unsupported secret: aes-256-gcm",
    "context_token: cl100k_base is not supported",
    "authorization: oauth2_flow failed",
    "token: v1.2.3-beta not supported",
    "password: user-provided value was rejected",
  ]) {
    assert.equal(prepareErrorForTranslation(text).text, text);
  }
  assert.equal(
    prepareErrorForTranslation("failed to read password: /home/u1/pass.txt").text,
    "failed to read password: <PATH_1>",
  );

  const fake = (a, b) => a + b;
  for (const sample of [
    fake("ya29.", "c.b0AXv0zT1234567890abcdef1234567890"),
    fake("ya29.", "a0AfH6SMBx1234567890.secondpart987654"),
    fake("x-api-key: ", "abc:1234567890abcdef"),
    fake("x-api-key: ", "a1b2c3d4-e5f6g7h8-i9j0k1l2"),
    fake("x-api-key: ", "abcd1234_efgh5678"),
    fake("password: ", "P@ssw0rd!2026"),
    fake("password: ", "pass1234w"),
  ]) {
    const { text } = prepareErrorForTranslation(`auth failed with ${sample} today`);
    assert.ok(text.endsWith("*** today"), `${sample} => ${text}`);
  }
});

test("standalone detection keeps the openings it used to intercept", () => {
  for (const text of [
    "unexpected status 401 Unauthorized",
    "unexpected status 503 Service Unavailable",
    "You've hit your usage limit, resets at 3pm.",
    "You've hit your usage limit for Claude Pro. Your limit will reset at 3pm.",
    "Selected model is at capacity.",
    "Selected model is at capacity: try again later",
  ]) {
    assert.equal(isStandaloneEnglishErrorMessage(text), true, text);
  }
});

test("free text never counts as a complete local translation", () => {
  const incomplete = [
    "wait_agent aborted: the subagent disconnected unexpectedly before sending a final report",
    "Exit code 1\nError: something went wrong during build\n    at compile (/app/build.js:12:5)\n    at run (/app/build.js:44:3)\n    at main (/app/index.js:8:1)",
    "agy bridge: Antigravity quota reached: Individual quota reached. Please upgrade your subscription to increase your limits. (Please switch to another account or contact support)",
  ];
  for (const raw of incomplete) assert.equal(translateLocalError(raw).complete, false, raw);
  assert.equal(translateLocalError("wait_agent aborted: { kind: 'disposed' }").complete, true);
  assert.equal(translateLocalError(`Exit code 1\nAPI Error: ${"the demo upload failed ".repeat(20)}`).complete, true);

  for (const raw of [
    "[sandbox: file access denied under read-only mode]\n[sandbox: escalation available for /etc/hosts]\nCannot write to protected path /etc/hosts",
    'request failed: Post "https://api.example.test/v1": proxy returned 502: upstream connection refused; retry token expired',
    'permission check failed for command "ls": Permission prompt for action \'command\' timed out waiting for user response after 1m 30s; treat as unanswered.',
  ]) {
    assert.equal(translateLocalError(raw), undefined, raw);
  }
});

test("local summaries keep the targets and details the raw error names", () => {
  const cases = [
    [
      "[sandbox: file access denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]",
      "提权后重试",
    ],
    [
      'permission check failed for read_file "/etc/shadow": Permission denied for read_file(/etc/shadow). Matches hardcoded system protection boundary rule.',
      "/etc/shadow",
    ],
    [
      'permission check failed for unsandboxed "git status": Permission prompt for action \'command\' on target \'git status\' timed out waiting for user response after 1m 30s; the user did not respond, which is not an explicit denial. Do not retry.',
      "git status",
    ],
    ["Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h 9m 11s.", "4h 9m 11s"],
    ['request failed: Post "https://api.example.test/v1": dial tcp4 10.0.0.1:443: connect: connection refused', "连接被拒绝"],
    [
      "Individual quota reached. Please upgrade your subscription to increase your limits. (out of its allowance: not asked again before 15:53 UTC+8)",
      "15:53 UTC+8 之前",
    ],
    [
      "Individual quota reached. Please upgrade your subscription to increase your limits. (out of its allowance: not asked again before Dec 28 15:53 UTC+8)\nmagpie: (reset after 1h2m3s)",
      "1h2m3s 后重置",
    ],
    [
      'request failed: Post "https://api.example.test/v1": Post "https://auth.example.test/token": net/http: TLS handshake timeout',
      "auth.example.test",
    ],
    ['Input validation error: Invalid arguments for tool demo: [{"path":[],"message":"Invalid input: expected object, received string"}]', "参数类型错误：应为对象"],
    ["Input validation error: Invalid arguments for tool demo: settings: Invalid input: expected string, received null", "实际为空值"],
    ["Error: mcp: demo/browser reported an error: ### Error handling failed: element detached from DOM", "Error handling failed"],
    [
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user provided the following reason for the rejection: please use a mock",
      "please use a mock",
    ],
  ];
  for (const [raw, expected] of cases) {
    const res = translateLocalError(raw);
    assertValidTranslation(res, raw);
    assert.ok(res.message.includes(expected), `${raw} => ${res.message}`);
  }
  const numbered = translateLocalError("Atomic edit aborted (0 files modified):\n  1: missing required field 'path'");
  assert.equal(numbered.complete, false, "a numbered line outside a quoted block is not code");
});
