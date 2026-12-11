"use strict";

require("./register-typescript.cjs");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  extractGenericMcpToolFromRow,
  inferMcpToolIcon,
  inferMcpToolLabel,
} = require("../client/mcp-auto-label.ts");
const {
  __resetMcpLabelTranslatorForTests,
  getCachedMcpToolLabel,
  registerMcpLabelTranslator,
  requestMcpToolLabelTranslation,
} = require("../client/mcp-label-translate.ts");
const {
  resolveMcpTranslationTarget,
  resolveRowDisplayIcon,
  resolveRowDisplayLabel,
  toolCallData,
} = require("../client/tool-call-data.ts");
const { setLocale } = require("../client/locale.ts");
const {
  TRANSLATION_AGENT_ID,
  ThinkingTranslator,
  sanitizeTranslatedToolLabel,
} = require("../server/translate.ts");

test("Layer 1 parses all 4 third-party MCP wire shapes and ignores built-ins", () => {
  setLocale("zh-CN");

  // 1. DSH native mcp__<server>__<tool>
  const dshNative = toolCallData(
    { name: "mcp__openviking__remember", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(dshNative), "写入记忆");
  assert.equal(resolveRowDisplayIcon(dshNative), "Brain");
  assert.equal(resolveMcpTranslationTarget(dshNative), undefined);

  // 2. DSH gateway mcp_call_tool (third-party server + server_browser)
  const dshGateway = toolCallData(
    {
      name: "mcp_call_tool",
      status: "completed",
      detail: {
        type: "unknown",
        input: { server: "magpie-hub", tool: "magpie-image__generate_image", arguments: { prompt: "一只橘猫" } },
        output: "ok",
      },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(dshGateway), "生成图片");
  assert.equal(resolveRowDisplayIcon(dshGateway), "Image");

  const browserGateway = toolCallData(
    {
      name: "mcp_call_tool",
      status: "completed",
      detail: {
        type: "unknown",
        input: { server: "server_browser", tool: "browser_snapshot", arguments: {} },
        output: "ok",
      },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(browserGateway), "页面快照");
  assert.equal(resolveRowDisplayIcon(browserGateway), "Globe");

  // 3. Antigravity eager mcp_<server>_<tool>
  const agEager = toolCallData(
    {
      name: "mcp_magpie-hub_context7__query-docs",
      status: "completed",
      detail: { type: "unknown", input: { query: "React hooks" }, output: "ok" },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(agEager), "查询文档");
  assert.equal(resolveRowDisplayIcon(agEager), "Search");

  const agChecklist = toolCallData(
    {
      name: "mcp_magpie-hub_front-end-checklist__review_code",
      status: "completed",
      detail: { type: "unknown", input: {}, output: "ok" },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(agChecklist), "审查代码");
  assert.equal(resolveRowDisplayIcon(agChecklist), "FileCheck");

  // 4. Antigravity lazy call_mcp_tool (shell MCP Tool <name>)
  const agLazy = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: { type: "shell", command: "MCP Tool magpie-settings__set_agent_model", output: "ok" },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(agLazy), "设置智能体模型");
  assert.equal(resolveRowDisplayIcon(agLazy), "Pencil");

  // 5. Paseo 0.20.3+ item.mcp -> server.tool
  const paseoMcpRow = toolCallData(
    {
      name: "custom_wrapper",
      mcp: { server: "linear", tool: "search_issues" },
      status: "completed",
      detail: { type: "unknown", input: {}, output: "[]" },
    },
    "complete",
  );
  assert.equal(paseoMcpRow.label, "linear.search_issues");
  assert.equal(resolveRowDisplayLabel(paseoMcpRow), "搜索问题");
  assert.equal(resolveRowDisplayIcon(paseoMcpRow), "Search");

  // Built-ins stay untouched.
  assert.equal(
    extractGenericMcpToolFromRow({ name: "mcp_list_tools", label: "列出 MCP 工具", headline: "", summary: "" }),
    undefined,
  );
  assert.equal(
    extractGenericMcpToolFromRow({ name: "mcp_tool_schema", label: "查看工具定义", headline: "", summary: "" }),
    undefined,
  );
});

test("Layer 1 lexicon covers common verbs/nouns, falls through cleanly on jargon, and infers contextual icons", () => {
  assert.equal(inferMcpToolLabel("list_users", "zh-CN"), "列出用户");
  assert.equal(inferMcpToolLabel("search_rules", "zh-CN"), "搜索规则");
  assert.equal(inferMcpToolLabel("rule_search", "zh-CN"), "搜索规则");
  assert.equal(inferMcpToolLabel("audit_url", "zh-CN"), "审计链接");
  assert.equal(inferMcpToolLabel("add_resource", "zh-CN"), "添加资源");
  assert.equal(inferMcpToolLabel("get_acl", "zh-CN"), "查看访问权限");
  assert.equal(inferMcpToolLabel("query-docs", "en"), undefined);

  // Esoteric/unrecognized words return undefined in zh-CN so Layer 2 handles them cleanly.
  assert.equal(inferMcpToolLabel("frobnicate_widget", "zh-CN"), undefined);
  assert.equal(inferMcpToolLabel("zork_quux", "zh-CN"), undefined);

  // Contextual icon inference.
  assert.equal(inferMcpToolIcon("generate_image"), "Image");
  assert.equal(inferMcpToolIcon("delete_record"), "Trash2");
  assert.equal(inferMcpToolIcon("get_acl"), "ShieldCheck");
  assert.equal(inferMcpToolIcon("list_users"), "Users");
  assert.equal(inferMcpToolIcon("tree"), "FolderTree");
  assert.equal(inferMcpToolIcon("health"), "Activity");
  assert.equal(inferMcpToolIcon("frobnicate_widget", "openviking"), "Brain");
  assert.equal(inferMcpToolIcon("frobnicate_widget", "acme"), "Puzzle");

  setLocale("zh-CN");
  const unknownMcp = toolCallData(
    {
      name: "mcp__acme__frobnicate_widget",
      status: "completed",
      detail: { type: "unknown", input: {}, output: "" },
    },
    "complete",
  );
  const target = resolveMcpTranslationTarget(unknownMcp);
  assert.deepEqual(target, {
    server: "acme",
    namespace: "",
    bareTool: "frobnicate_widget",
    cacheKey: "acme:frobnicate_widget",
  });
  assert.equal(resolveRowDisplayIcon(unknownMcp), "Puzzle");
});

test("Layer 2 server translateToolLabel uses anti-pollution headers, sanitizes output, and persists to disk cache", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dsh-mcp-label-test-"));
  const dshHome = path.join(tmpDir, "dsh-home");
  const profileDir = path.join(dshHome, "profiles", "paseo");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      testprov:",
      "        api: openai-completions",
      "        apiKeyEnv: TEST_TRANSLATE_KEY",
      "        baseURL: http://127.0.0.1:9999/v1",
      "        models:",
      "          - id: deepseek-flash",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dshHome, ".credentials.yaml"),
    "TEST_TRANSLATE_KEY: sk-test-secret\n",
    "utf8",
  );

  const cacheFile = path.join(tmpDir, "mcp-tool-labels.json");
  const seenHeaders = [];
  let callCount = 0;

  const fakeFetch = async (_url, init) => {
    callCount += 1;
    seenHeaders.push(init.headers);
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: "「刷新组件状态」。" } }] };
      },
    };
  };

  try {
    const translator = new ThinkingTranslator({
      dshHomeDir: dshHome,
      profile: "paseo",
      toolLabelCacheFile: cacheFile,
      fetchImpl: fakeFetch,
    });

    // Concurrent calls for the same cacheKey deduplicate into a single upstream request.
    const [r1, r2] = await Promise.all([
      translator.translateToolLabel("acme:frobnicate_widget", "acme", "frobnicate_widget", "zh-CN"),
      translator.translateToolLabel("acme:frobnicate_widget", "acme", "frobnicate_widget", "zh-CN"),
    ]);
    assert.equal(callCount, 1);
    assert.equal(r1.translated, "刷新组件状态");
    assert.equal(r2.translated, "刷新组件状态");
    assert.equal(r1.cached, false);
    assert.equal(seenHeaders[0]["X-Session-Id"], TRANSLATION_AGENT_ID);
    assert.equal(seenHeaders[0]["X-Magpie-Session"], TRANSLATION_AGENT_ID);

    await translator.flushToolLabelCache();
    translator.dispose();

    // A fresh translator instance loads the persisted JSON and serves 0-network cache hits.
    let secondFetchCount = 0;
    const translator2 = new ThinkingTranslator({
      dshHomeDir: dshHome,
      profile: "paseo",
      toolLabelCacheFile: cacheFile,
      fetchImpl: async () => {
        secondFetchCount += 1;
        throw new Error("should not hit network when cached on disk");
      },
    });
    const r3 = await translator2.translateToolLabel("acme:frobnicate_widget", "acme", "frobnicate_widget", "zh-CN");
    assert.equal(secondFetchCount, 0);
    assert.equal(r3.cached, true);
    assert.equal(r3.translated, "刷新组件状态");
    translator2.dispose();

    // Sanitizer rejects English-only or verbose hallucinated outputs.
    assert.equal(sanitizeTranslatedToolLabel("frobnicate widget"), null);
    assert.equal(sanitizeTranslatedToolLabel("这是一个非常非常长超过十六个字的模型胡言乱语解释句子"), null);
    assert.equal(sanitizeTranslatedToolLabel("「查询隐私」\n补充说明"), "查询隐私");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Layer 2 client store deduplicates requests, caches results, and respects failure cooldown", async () => {
  __resetMcpLabelTranslatorForTests();
  let calls = 0;
  const unregister = registerMcpLabelTranslator(async ({ tool }) => {
    calls += 1;
    if (tool.includes("broken")) throw new Error("upstream down");
    return "同步组件";
  });

  try {
    const target = {
      server: "acme",
      namespace: "",
      bareTool: "frobnicate_widget",
      cacheKey: "acme:frobnicate_widget",
    };
    const [a, b] = await Promise.all([
      requestMcpToolLabelTranslation(target),
      requestMcpToolLabelTranslation(target),
    ]);
    assert.equal(calls, 1);
    assert.equal(a, "同步组件");
    assert.equal(b, "同步组件");
    assert.equal(getCachedMcpToolLabel("acme:frobnicate_widget"), "同步组件");

    // Failed tool enters cooldown and does not spam upstream.
    const broken = {
      server: "acme",
      namespace: "",
      bareTool: "broken_widget",
      cacheKey: "acme:broken_widget",
    };
    const f1 = await requestMcpToolLabelTranslation(broken);
    const f2 = await requestMcpToolLabelTranslation(broken);
    assert.equal(f1, undefined);
    assert.equal(f2, undefined);
    assert.equal(calls, 2);
  } finally {
    unregister();
    __resetMcpLabelTranslatorForTests();
  }
});

test("Review hardening: dotted server names, en locale, paseoMark preservation, client concurrency cap & RPC clamping", async () => {
  setLocale("zh-CN");
  const dottedRow = toolCallData(
    {
      name: "custom_wrapper",
      mcp: { server: "com.acme.tools", tool: "search_issues" },
      status: "completed",
      detail: { type: "unknown", input: {}, output: "[]" },
    },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(dottedRow), "搜索问题");
  assert.equal(resolveRowDisplayIcon(dottedRow), "Search");

  // Paseo-owned unknown tools keep paseoMark / Wrench untouched.
  const unknownPaseo = toolCallData(
    { name: "mcp__paseo__future_tool", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
    "complete",
  );
  assert.equal(unknownPaseo.paseoMark, true);
  assert.equal(resolveRowDisplayIcon(unknownPaseo), "Wrench");
  assert.equal(resolveMcpTranslationTarget(unknownPaseo), undefined);

  // English locale skips Layer 1/Layer 2 Chinese rewriting.
  setLocale("en");
  const enRow = toolCallData(
    { name: "mcp__acme__frobnicate_widget", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
    "complete",
  );
  assert.equal(resolveRowDisplayLabel(enRow), "mcp__acme__frobnicate_widget");
  assert.equal(resolveMcpTranslationTarget(enRow), undefined);
  setLocale("zh-CN");

  // Client concurrency stays capped at <= 2 and clamps overly long RPC fields.
  __resetMcpLabelTranslatorForTests();
  let inFlightNow = 0;
  let maxInFlight = 0;
  let seenRequest = null;
  const unregister = registerMcpLabelTranslator(async (req) => {
    seenRequest = req;
    inFlightNow += 1;
    maxInFlight = Math.max(maxInFlight, inFlightNow);
    await new Promise((r) => setTimeout(r, 15));
    inFlightNow -= 1;
    return "同步组件";
  });
  try {
    await Promise.all([
      requestMcpToolLabelTranslation({ server: "s".repeat(140), namespace: "n".repeat(120), bareTool: "t".repeat(120), cacheKey: "k".repeat(260) }),
      requestMcpToolLabelTranslation({ server: "a", namespace: "", bareTool: "b1", cacheKey: "a:b1" }),
      requestMcpToolLabelTranslation({ server: "a", namespace: "", bareTool: "b2", cacheKey: "a:b2" }),
      requestMcpToolLabelTranslation({ server: "a", namespace: "", bareTool: "b3", cacheKey: "a:b3" }),
    ]);
    assert.ok(maxInFlight <= 2, `expected max client inflight <= 2, got ${maxInFlight}`);
    assert.ok(seenRequest.cacheKey.length <= 200);
    assert.ok(seenRequest.server.length <= 100);
    assert.ok(seenRequest.tool.length <= 160);
  } finally {
    unregister();
    __resetMcpLabelTranslatorForTests();
  }
});

test("Review hardening: server retries 502 once and rejects finish_reason === 'length' truncations", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dsh-mcp-retry-test-"));
  const dshHome = path.join(tmpDir, "dsh-home");
  const profileDir = path.join(dshHome, "profiles", "paseo");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      testprov:",
      "        api: openai-completions",
      "        apiKeyEnv: TEST_RETRY_KEY",
      "        baseURL: http://127.0.0.1:9999/v1",
      "        models:",
      "          - id: deepseek-flash",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(dshHome, ".credentials.yaml"), "TEST_RETRY_KEY: sk-test-secret\n", "utf8");

  let attempts = 0;
  const translator = new ThinkingTranslator({
    dshHomeDir: dshHome,
    profile: "paseo",
    toolLabelCacheFile: path.join(tmpDir, "mcp-tool-labels.json"),
    fetchImpl: async (_url, init) => {
      attempts += 1;
      const body = String(init.body);
      if (body.includes("trunc_tool")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { choices: [{ finish_reason: "length", message: { content: "查询隐" } }] };
          },
        };
      }
      if (attempts === 1) {
        return { ok: false, status: 502, async json() { return {}; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ finish_reason: "stop", message: { content: "同步状态" } }] };
        },
      };
    },
  });

  try {
    const res = await translator.translateToolLabel("acme:flaky_tool", "acme", "flaky_tool", "zh-CN");
    assert.equal(attempts, 2);
    assert.equal(res.translated, "同步状态");

    await assert.rejects(
      () => translator.translateToolLabel("acme:trunc_tool", "acme", "trunc_tool", "zh-CN"),
      /truncated by max_tokens/,
    );
  } finally {
    translator.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
