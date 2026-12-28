require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const { setLocale } = require("../client/locale.ts");
const {
  resolveMcpTranslationTarget,
  resolveRowDisplayLabel,
  toolCallData,
  toolIcon,
  toolLabel,
} = require("../client/tool-call-data.ts");
const { TimelineBuilder } = require("../server/timeline.ts");
const {
  parseMagpieWebFetchOutput,
  parseMagpieWebSearchOutput,
} = require("../shared/magpie-web-search.ts");

const SAMPLE_SEARCH_OUTPUT = [
  "1. GitHub - bccy/paseo-dsh: Paseo DSH plugin — https://github.com/bccy/paseo-dsh",
  "Direct provider plugin for DeepSeek Harness.",
  "Supports native cards and streaming.",
  "",
  "2. DeepSeek Docs - API Reference — https://api-docs.deepseek.com/guides/search",
  "Official search documentation.",
  "",
  "3. https://example.com/untitled",
  "Snippet without title.",
].join("\n");

const SAMPLE_FETCH_OUTPUT = [
  "URL: https://example.com/docs",
  "Title: Example Docs",
  "",
  "# Heading",
  "Body paragraph.",
].join("\n");

const SAMPLE_FETCH_TRUNCATED = [
  "URL: https://example.com/long",
  "Title: Long Page",
  "",
  "First slice of content...",
  "",
  "[250436 more characters: call web_fetch with offset=200 to read on]",
].join("\n");

test("shared parser handles Magpie web_search and web_fetch formats and edge cases", () => {
  const search = parseMagpieWebSearchOutput(SAMPLE_SEARCH_OUTPUT);
  assert.ok(search !== null);
  assert.equal(search.sources.length, 3);
  assert.deepEqual(search.sources[0], {
    title: "GitHub - bccy/paseo-dsh: Paseo DSH plugin",
    url: "https://github.com/bccy/paseo-dsh",
    snippet: "Direct provider plugin for DeepSeek Harness.\nSupports native cards and streaming.",
  });
  assert.deepEqual(search.sources[1], {
    title: "DeepSeek Docs - API Reference",
    url: "https://api-docs.deepseek.com/guides/search",
    snippet: "Official search documentation.",
  });
  assert.deepEqual(search.sources[2], {
    title: "",
    url: "https://example.com/untitled",
    snippet: "Snippet without title.",
  });

  // MCP content block array wrapper (Claude/Codex style)
  const wrapped = parseMagpieWebSearchOutput({
    content: [{ type: "text", text: SAMPLE_SEARCH_OUTPUT }],
  });
  assert.equal(wrapped?.sources.length, 3);

  // Non-matching error / empty outputs return null for safe fallback
  assert.equal(parseMagpieWebSearchOutput("No results found."), null);
  assert.equal(parseMagpieWebSearchOutput(""), null);

  // web_fetch parsing
  const fetched = parseMagpieWebFetchOutput(SAMPLE_FETCH_OUTPUT);
  assert.ok(fetched !== null);
  assert.equal(fetched.url, "https://example.com/docs");
  assert.equal(fetched.title, "Example Docs");
  assert.equal(fetched.body, "Example Docs\n\n# Heading\nBody paragraph.");
  assert.equal(fetched.truncated, false);

  const truncFetched = parseMagpieWebFetchOutput(SAMPLE_FETCH_TRUNCATED);
  assert.ok(truncFetched !== null);
  assert.equal(truncFetched.truncated, true);

  // Prose containing the plain word "truncated" should not false-positive
  const plainTruncatedWord = parseMagpieWebFetchOutput(
    "URL: https://example.com/notes\nTitle: Notes\n\nStrings are truncated at 80 chars.",
  );
  assert.equal(plainTruncatedWord?.truncated, false);

  // Balanced parentheses in URLs (e.g. Wikipedia) are preserved; unmatched trailing ')' is stripped
  const wikiSearch = parseMagpieWebSearchOutput(
    "1. Foo (bar) — https://en.wikipedia.org/wiki/Foo_(bar)\nWiki snippet.\n2. Stray — https://example.com/path)\nStray paren.",
  );
  assert.equal(wikiSearch?.sources[0]?.url, "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(wikiSearch?.sources[1]?.url, "https://example.com/path");

  assert.equal(parseMagpieWebFetchOutput("plain text with no url"), null);
});

test("DSH TimelineBuilder projects magpie-web-search to native search/fetch details and cards", () => {
  const builder = new TimelineBuilder();
  // Running call
  const runningItems = builder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "c1",
      name: "mcp__magpie-web-search__web_search",
      arguments: { query: "paseo dsh", count: 8 },
    },
  });
  assert.equal(runningItems.length, 1);
  assert.equal(runningItems[0].type, "tool_call");
  assert.deepEqual(runningItems[0].mcp, { server: "magpie-web-search", tool: "web_search" });
  assert.equal(runningItems[0].detail.type, "search");
  assert.equal(runningItems[0].detail.toolName, "web_search");
  assert.equal(runningItems[0].detail.query, "paseo dsh");

  // Completed result
  const doneItems = builder.consume({
    type: "tool/result",
    seq: 2,
    data: {
      toolCallId: "c1",
      message: { content: [{ type: "text", text: SAMPLE_SEARCH_OUTPUT }] },
    },
  });
  assert.equal(doneItems.length, 1);
  const done = doneItems[0];
  assert.equal(done.detail.type, "search");
  assert.equal(done.detail.webResults.length, 3);
  assert.equal(done.detail.webResults[0].url, "https://github.com/bccy/paseo-dsh");
  assert.equal(done.detail.webResults[2].title, "https://example.com/untitled");
  assert.equal(done.metadata.presentationMeta.sources.length, 3);
  assert.equal(
    done.metadata.presentationMeta.sources[0].snippet,
    "Direct provider plugin for DeepSeek Harness.\nSupports native cards and streaming.",
  );

  // End-to-end into client toolCallData
  try {
    setLocale("zh-CN");
    const row = toolCallData(done, "complete");
    assert.equal(row.kind, "web");
    assert.equal(row.icon, "Globe");
    assert.equal(row.label, "网页搜索");
    assert.equal(row.summary, "paseo dsh");
    assert.ok(row.web !== null);
    assert.equal(row.web.shape, "search");
    assert.equal(row.web.sources.length, 3);
    assert.equal(row.fields, null);
  } finally {
    setLocale("zh-CN");
  }

  // web_fetch end-to-end (no fabricated statusCode)
  builder.consume({
    type: "tool/call",
    seq: 3,
    data: {
      callId: "c2",
      name: "mcp__magpie-web-search__web_fetch",
      arguments: { url: "https://example.com/long" },
    },
  });
  const fetchDone = builder.consume({
    type: "tool/result",
    seq: 4,
    data: {
      toolCallId: "c2",
      message: { content: [{ type: "text", text: SAMPLE_FETCH_TRUNCATED }] },
    },
  })[0];
  assert.equal(fetchDone.detail.type, "fetch");
  assert.equal(fetchDone.detail.url, "https://example.com/long");
  assert.equal(fetchDone.detail.truncated, true);
  assert.equal("code" in fetchDone.detail, false);

  const fetchRow = toolCallData(fetchDone, "complete");
  assert.equal(fetchRow.kind, "web");
  assert.equal(fetchRow.icon, "Eye");
  assert.equal(fetchRow.label, "网页获取");
  assert.equal(fetchRow.summary, "https://example.com/long");
  assert.ok(fetchRow.web !== null);
  assert.equal(fetchRow.web.shape, "fetch");
  assert.equal(fetchRow.web.statusCode, null);
  assert.equal(fetchRow.web.truncated, true);
  assert.match(fetchRow.web.answer, /Long Page/);
  assert.equal(fetchRow.fields, null);

  // Gateway mcp_call_tool path on DSH server
  builder.consume({
    type: "tool/call",
    seq: 5,
    data: {
      callId: "c3",
      name: "mcp_call_tool",
      arguments: {
        server: "magpie-web-search",
        tool: "web_search",
        arguments: { query: "gateway search" },
      },
    },
  });
  const gwDone = builder.consume({
    type: "tool/result",
    seq: 6,
    data: {
      toolCallId: "c3",
      message: { content: [{ type: "text", text: SAMPLE_SEARCH_OUTPUT }] },
    },
  })[0];
  assert.deepEqual(gwDone.mcp, { server: "magpie-web-search", tool: "web_search" });
  assert.equal(gwDone.detail.type, "search");
  assert.equal(gwDone.detail.query, "gateway search");
  assert.equal(gwDone.detail.webResults.length, 3);
});

test("client toolCallData renders Claude, Codex, and Antigravity magpie-web-search as native web cards", () => {
  try {
    setLocale("zh-CN");

    // 1. Codex (underscore server name, running & completed unknown detail)
    const codexRunning = toolCallData(
      {
        name: "mcp__magpie_web_search__web_search",
        mcp: { server: "magpie_web_search", tool: "web_search" },
        status: "running",
        detail: { type: "unknown", input: { query: "Swift 6.2 actor isolation" } },
      },
      "streaming",
    );
    assert.equal(codexRunning.label, "网页搜索");
    assert.equal(codexRunning.icon, "Globe");
    assert.equal(codexRunning.summary, "Swift 6.2 actor isolation");

    const codexDone = toolCallData(
      {
        name: "mcp__magpie_web_search__web_search",
        mcp: { server: "magpie_web_search", tool: "web_search" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { query: "Swift 6.2 actor isolation" },
          output: [{ type: "text", text: SAMPLE_SEARCH_OUTPUT }],
        },
      },
      "complete",
    );
    assert.equal(codexDone.kind, "web");
    assert.equal(codexDone.fields, null);
    assert.equal(codexDone.body, "");
    assert.equal(codexDone.web?.shape, "search");
    assert.equal(codexDone.web?.sources.length, 3);

    // 2. Claude web_fetch (unknown detail with MCP CallToolResult output)
    const claudeFetch = toolCallData(
      {
        name: "mcp__magpie-web-search__web_fetch",
        mcp: { server: "magpie-web-search", tool: "web_fetch" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { url: "https://example.com/docs" },
          output: { content: [{ type: "text", text: SAMPLE_FETCH_OUTPUT }] },
        },
      },
      "complete",
    );
    assert.equal(claudeFetch.kind, "web");
    assert.equal(claudeFetch.icon, "Eye");
    assert.equal(claudeFetch.label, "网页获取");
    assert.equal(claudeFetch.summary, "https://example.com/docs");
    assert.equal(claudeFetch.web?.shape, "fetch");
    assert.equal(claudeFetch.web?.statusCode, null);
    assert.equal(claudeFetch.fields, null);

    // 3. Antigravity lazy call_mcp_tool (shell detail from ACP)
    const agyShellSearch = toolCallData(
      {
        name: "call_mcp_tool",
        status: "completed",
        detail: {
          type: "shell",
          command: "MCP Tool magpie-web-search.web_search",
          output: SAMPLE_SEARCH_OUTPUT,
        },
      },
      "complete",
    );
    assert.equal(agyShellSearch.kind, "web");
    assert.equal(agyShellSearch.icon, "Globe");
    assert.equal(agyShellSearch.label, "网页搜索");
    assert.equal(agyShellSearch.web?.sources.length, 3);
    assert.equal(resolveRowDisplayLabel(agyShellSearch), "网页搜索");
    setLocale("en");
    assert.equal(resolveRowDisplayLabel(agyShellSearch), "Search");
    setLocale("zh-CN");

    // 4. Antigravity call_mcp_tool (unknown detail with ServerName/ToolName/Arguments)
    const agyUnknownFetch = toolCallData(
      {
        name: "call_mcp_tool",
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            ServerName: "magpie-web-search",
            ToolName: "web_fetch",
            Arguments: { url: "https://example.com/docs" },
          },
          output: SAMPLE_FETCH_OUTPUT,
        },
      },
      "complete",
    );
    assert.equal(agyUnknownFetch.kind, "web");
    assert.equal(agyUnknownFetch.icon, "Eye");
    assert.equal(agyUnknownFetch.label, "网页获取");
    assert.equal(agyUnknownFetch.summary, "https://example.com/docs");
    assert.equal(agyUnknownFetch.web?.shape, "fetch");
    assert.equal(agyUnknownFetch.web?.statusCode, null);

    // 5. Fallback on failed or unparseable magpie-web-search output
    const failedSearch = toolCallData(
      {
        name: "mcp__magpie-web-search__web_search",
        status: "failed",
        detail: { type: "unknown", input: { query: "broken" }, output: "Upstream 502" },
        error: { message: "Upstream 502" },
      },
      "complete",
    );
    assert.equal(failedSearch.web, null);
    assert.equal(failedSearch.failed, true);
    assert.equal(failedSearch.error, "Upstream 502");

    // 6. Native web_fetch without presentationMeta/code remains untouched
    const nativeFetch = toolCallData(
      {
        name: "web_fetch",
        status: "completed",
        detail: { type: "fetch", url: "https://example.com", result: "raw body" },
      },
      "complete",
    );
    assert.equal(nativeFetch.web, null);
    assert.equal(nativeFetch.body, "raw body");

    // 7. Direct helper checks
    assert.equal(toolLabel("mcp__magpie-web-search__web_search"), "网页搜索");
    assert.equal(toolIcon("mcp__magpie-web-search__web_fetch", { type: "unknown" }), "Eye");
  } finally {
    setLocale("zh-CN");
  }
});

test("magpie-hub tools, workbuddy tasks, on-demand call_tool, and summaries localize cleanly", () => {
  try {
    setLocale("zh-CN");

    // 1. All 8 magpie-workbuddy-tasks tools hit Layer 1 directly (0ms, no EN fallback)
    const wbCases = [
      ["workbuddy_tasks_status", "查看任务状态"],
      ["workbuddy_tasks_list", "列出任务"],
      ["workbuddy_tasks_run", "执行任务"],
      ["workbuddy_tasks_wait", "等待任务"],
      ["workbuddy_tasks_claim", "领取任务奖励"],
      ["workbuddy_tasks_streak", "查看连签"],
      ["workbuddy_tasks_unfreeze", "解除任务冻结"],
      ["workbuddy_tasks_campaign", "查看活动任务"],
    ];
    for (const [tool, expected] of wbCases) {
      const full = `magpie-workbuddy-tasks__${tool}`;
      const row = toolCallData(
        {
          name: `mcp__magpie-hub__${full}`,
          mcp: { server: "magpie-hub", tool: full },
          status: "completed",
          detail: { type: "unknown", input: {}, output: "{}" },
        },
        "complete",
      );
      assert.equal(row.label, expected, tool);
      assert.equal(resolveRowDisplayLabel(row), expected, tool);
    }

    // 2. set_setting uses natural Chinese instead of "设置设置" and formats key=value
    const setSetting = toolCallData(
      {
        name: "magpie-hub.magpie-settings__set_setting",
        mcp: { server: "magpie-hub", tool: "magpie-settings__set_setting" },
        status: "completed",
        detail: { type: "unknown", input: { key: "searchFirst", value: "api" }, output: "{}" },
      },
      "complete",
    );
    assert.equal(setSetting.label, "修改设置");
    assert.equal(setSetting.summary, "searchFirst = api");

    // 3. DSH on-demand `mcp__magpie-hub__call_tool` unwraps inner tool label, icon, and summary
    const onDemandModels = toolCallData(
      {
        name: "mcp__magpie-hub__call_tool",
        mcp: { server: "magpie-hub", tool: "call_tool" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { name: "magpie-settings__list_models", arguments: { query: "opus" } },
          output: "[]",
        },
      },
      "complete",
    );
    assert.equal(onDemandModels.label, "列出模型");
    assert.equal(resolveRowDisplayLabel(onDemandModels), "列出模型");
    assert.equal(onDemandModels.icon, "Cpu");
    assert.equal(onDemandModels.summary, "opus");

    const onDemandConfig = toolCallData(
      {
        name: "mcp__magpie-hub__call_tool",
        mcp: { server: "magpie-hub", tool: "call_tool" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { name: "magpie-settings__get_config", arguments: {} },
          output: "{}",
        },
      },
      "complete",
    );
    assert.equal(onDemandConfig.label, "获取配置");
    assert.equal(onDemandConfig.summary, "");

    const onDemandPaseo = toolCallData(
      {
        name: "mcp__magpie-hub__call_tool",
        mcp: { server: "magpie-hub", tool: "call_tool" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { name: "paseo__browser_list_hosts", arguments: {} },
          output: "{}",
        },
      },
      "complete",
    );
    assert.equal(onDemandPaseo.label, "列出浏览器主机");

    // 4. High-frequency magpie-hub summaries strip raw English key prefixes
    const genImg = toolCallData(
      {
        name: "magpie-hub.magpie-image__generate_image",
        mcp: { server: "magpie-hub", tool: "magpie-image__generate_image" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { complexity: "high", prompt: "一只站在窗台上的喜鹊" },
          output: "{}",
        },
      },
      "complete",
    );
    assert.equal(genImg.label, "生成图片");
    assert.equal(genImg.summary, "一只站在窗台上的喜鹊");

    const ctxDocs = toolCallData(
      {
        name: "mcp_magpie-hub_context7__query-docs",
        status: "completed",
        detail: {
          type: "unknown",
          input: { libraryId: "/openai/codex", query: "web_search config" },
          output: "ok",
        },
      },
      "complete",
    );
    assert.equal(ctxDocs.label, "查询文档");
    assert.equal(ctxDocs.summary, "/openai/codex · web_search config");

    // 5. AGY call_mcp_tool shell detail drops redundant English tool tail once localized
    const agyConfig = toolCallData(
      {
        name: "call_mcp_tool",
        status: "completed",
        detail: {
          type: "shell",
          command: "MCP Tool magpie-settings__get_config",
          output: "{}",
        },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(agyConfig), "获取配置");
    assert.equal(agyConfig.summary, "");

    // 6. Single-underscore duplicate server prefix (`mcp_context7_context7_resolve-library-id`)
    const dupPrefix = toolCallData(
      {
        name: "mcp_context7_context7_resolve-library-id",
        status: "completed",
        detail: { type: "unknown", input: { libraryName: "Next.js" }, output: "ok" },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(dupPrefix), "解析库 ID");

    // 7. Direct toolLabel() localizes third-party MCP names (used by subagents panel)
    assert.equal(toolLabel("mcp__magpie-hub__magpie-settings__get_config"), "获取配置");
    assert.equal(toolLabel("mcp__magpie-hub__magpie-workbuddy-tasks__workbuddy_tasks_status"), "查看任务状态");

    // 8. Future esoteric MCP tools added to magpie-hub cleanly penetrate to Layer 2 via call_tool
    //    and get clean generic summaries without any per-tool switch entry
    const futureProxied = toolCallData(
      {
        name: "mcp__magpie-hub__call_tool",
        mcp: { server: "magpie-hub", tool: "call_tool" },
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            name: "acme-service__frobnicate_gizmo",
            arguments: { mode: "fast", prompt: "generate widget spec" },
          },
          output: "ok",
        },
      },
      "complete",
    );
    assert.equal(futureProxied.label, "magpie-hub.acme-service__frobnicate_gizmo");
    assert.equal(futureProxied.summary, "generate widget spec");
    assert.deepEqual(resolveMcpTranslationTarget(futureProxied), {
      server: "magpie-hub",
      namespace: "acme-service",
      bareTool: "frobnicate_gizmo",
      cacheKey: "magpie-hub:acme-service__frobnicate_gizmo",
    });

    // Already-localized call_tool inner target does NOT trigger redundant Layer 2 RPC
    assert.equal(resolveMcpTranslationTarget(onDemandModels), undefined);

    // Future direct magpie-hub tool also strips English key prefixes automatically
    const futureDirect = toolCallData(
      {
        name: "mcp__magpie-hub__notion__search_pages",
        mcp: { server: "magpie-hub", tool: "notion__search_pages" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { limit: 10, query: "季度复盘" },
          output: "[]",
        },
      },
      "complete",
    );
    assert.equal(futureDirect.label, "搜索页面");
    assert.equal(futureDirect.summary, "季度复盘");
    assert.equal(resolveMcpTranslationTarget(futureDirect), undefined);
  } finally {
    setLocale("zh-CN");
  }
});

test("third-party MCP semantic summaries and OpenViking grep native search cards", () => {
  try {
    setLocale("zh-CN");

    // 1. OpenViking search skips noisy `mode: list` and shows real query
    const ovSearch = toolCallData(
      {
        name: "openviking.search",
        mcp: { server: "openviking", tool: "search" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { mode: "list", limit: 10, query: "AI 热门新闻" },
          output: "Found 2 item(s)",
        },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(ovSearch), "搜索");
    assert.equal(ovSearch.summary, "AI 热门新闻");

    // 2. OpenViking batch read (`uris: string[]`) shows compact paths instead of empty summary
    const ovBatchRead = toolCallData(
      {
        name: "openviking.read",
        mcp: { server: "openviking", tool: "read" },
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            uris: [
              "viking://user/alice/memories/events/2026/12/a.md",
              "viking://user/alice/memories/events/2026/12/b.md",
            ],
          },
          output: "content",
        },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(ovBatchRead), "读取");
    assert.equal(
      ovBatchRead.summary,
      "memories/events/2026/12/a.md, memories/events/2026/12/b.md",
    );

    // 3. OpenViking tree keeps root `viking://` and strips `uri:` prefix
    const ovTree = toolCallData(
      {
        name: "openviking.tree",
        mcp: { server: "openviking", tool: "tree" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { uri: "viking://" },
          output: "viking://",
        },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(ovTree), "查看目录树");
    assert.equal(ovTree.summary, "viking://");

    // 4. OpenViking grep renders native grouped SearchBlockData with pattern summary
    const grepOutput = [
      "Found 2 match(es) across 2 pattern(s):",
      "Result limit reached (2 matches per pattern); more matches may exist.",
      "Capped patterns: 新闻",
      "",
      "viking://user/alice/memories/events/2026/12/news.md (size=2499 bytes)",
      "  L2 [新闻]: 2026-12-28 AI 热门新闻汇总",
      "  L5 [热点]: 安全与监管动态",
    ].join("\n");
    const ovGrep = toolCallData(
      {
        name: "openviking.grep",
        mcp: { server: "openviking", tool: "grep" },
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            case_insensitive: true,
            node_limit: 30,
            pattern: ["新闻", "热点"],
            uri: "viking://user/alice/memories/",
          },
          output: grepOutput,
        },
      },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(ovGrep), "正则搜索");
    assert.equal(ovGrep.summary, "新闻, 热点 · memories/");
    assert.equal(ovGrep.kind, "search");
    assert.equal(ovGrep.fields, null);
    assert.equal(ovGrep.body, "");
    assert.ok(ovGrep.search !== null);
    assert.equal(ovGrep.search.shape, "matches");
    assert.equal(ovGrep.search.shown, 2);
    assert.equal(ovGrep.search.total, 2);
    assert.equal(ovGrep.search.truncated, true);
    assert.equal(ovGrep.search.files.length, 1);
    assert.equal(
      ovGrep.search.files[0].path,
      "viking://user/alice/memories/events/2026/12/news.md",
    );
    assert.deepEqual(ovGrep.search.files[0].matches, [
      { lineNumber: 2, line: "[新闻] 2026-12-28 AI 热门新闻汇总" },
      { lineNumber: 5, line: "[热点] 安全与监管动态" },
    ]);

    // 5. OpenViking grep empty result renders native empty search card
    const ovGrepEmpty = toolCallData(
      {
        name: "mcp__openviking__grep",
        mcp: { server: "openviking", tool: "grep" },
        status: "completed",
        detail: {
          type: "unknown",
          input: { pattern: ["news"], uri: "viking://" },
          output: "No matches found for pattern(s): news",
        },
      },
      "complete",
    );
    assert.equal(ovGrepEmpty.summary, "news");
    assert.equal(ovGrepEmpty.kind, "search");
    assert.equal(ovGrepEmpty.fields, null);
    assert.ok(ovGrepEmpty.search !== null);
    assert.equal(ovGrepEmpty.search.files.length, 0);
    assert.equal(ovGrepEmpty.search.shown, 0);

    // 6. Failed OpenViking grep keeps error fallback
    const ovGrepFailed = toolCallData(
      {
        name: "openviking.grep",
        mcp: { server: "openviking", tool: "grep" },
        status: "failed",
        detail: {
          type: "unknown",
          input: { pattern: ["["], uri: "viking://" },
          output: "Invalid regex",
        },
        error: { message: "Invalid regex" },
      },
      "complete",
    );
    assert.equal(ovGrepFailed.search, null);
    assert.equal(ovGrepFailed.failed, true);
    assert.equal(ovGrepFailed.summary, "[");
  } finally {
    setLocale("zh-CN");
  }
});
