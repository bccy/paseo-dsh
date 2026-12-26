require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { setLocale, translateCommonToolError } = require("../client/locale.ts");
const {
  canonicalToolKey,
  extractShellCommentSummary,
  fallbackDiffBlock,
  fallbackReadBlock,
  inferShellCommandSummary,
  isWriteToolName,
  paseoMcpIcon,
  paseoMcpLabel,
  resolveMcpTranslationTarget,
  resolveRowDisplayIcon,
  resolveRowDisplayLabel,
  resolveRowErrorHint,
  resolveRowErrorShort,
  toolCallData,
  toolIcon,
  toolLabel,
} = require("../client/tool-call-data.ts");
const { extractAutoLabelTargetFromRow } = require("../client/mcp-auto-label.ts");
const { resolveSubagentCardMetadata } = require("../shared/subagent-card.ts");
const {
  ClaudeToolSummariesReader,
  findClaudeTranscriptPath,
  readClaudeBashSummariesFromFile,
} = require("../server/claude-tool-summaries.ts");

test("Codex and Claude built-in tool names localize and pick icons in both locales", () => {
  try {
    setLocale("zh-CN");
    const zhCases = [
      ["shell", { type: "shell", command: "ls" }, "运行命令", "SquareTerminal"],
      ["exec_command", { type: "shell", command: "ls" }, "运行命令", "SquareTerminal"],
      ["Bash", { type: "shell", command: "ls" }, "运行命令", "SquareTerminal"],
      ["Read", { type: "read", filePath: "/a.ts" }, "读取", "Eye"],
      ["Write", { type: "write", filePath: "/a.ts" }, "写入", "Pencil"],
      ["Edit", { type: "edit", filePath: "/a.ts" }, "编辑", "Pencil"],
      ["MultiEdit", { type: "edit", filePath: "/a.ts" }, "批量编辑", "Pencil"],
      ["NotebookEdit", { type: "unknown", input: {} }, "编辑笔记本", "Pencil"],
      ["Grep", { type: "search", query: "foo" }, "搜索文件内容", "Search"],
      ["Glob", { type: "search", query: "*.ts" }, "查找文件", "Search"],
      ["WebSearch", { type: "search", query: "paseo", toolName: "web_search" }, "网页搜索", "Globe"],
      ["WebFetch", { type: "fetch", url: "https://example.com" }, "网页获取", "Eye"],
      ["TodoWrite", { type: "unknown", input: {} }, "更新任务清单", "ListChecks"],
      ["AskUserQuestion", { type: "unknown", input: {} }, "提问", "MessageCircleQuestion"],
      ["ExitPlanMode", { type: "plan", text: "p" }, "计划", "Brain"],
      ["EnterPlanMode", { type: "unknown", input: {} }, "进入计划模式", "Brain"],
      ["Sub-agent", { type: "sub_agent", description: "Explore" }, "子智能体", "Bot"],
      ["Agent", { type: "sub_agent", description: "Explore" }, "子智能体", "Bot"],
      ["Task", { type: "sub_agent", description: "Explore" }, "子智能体", "Bot"],
      ["plan_approval", { type: "plan", text: "p" }, "计划确认", "Brain"],
      ["request_user_input", { type: "unknown", input: {} }, "提问", "MessageCircleQuestion"],
      ["custom_shell_v9", { type: "shell", command: "ls" }, "运行命令", "SquareTerminal"],
    ];

    for (const [name, detail, expectedLabel, expectedIcon] of zhCases) {
      assert.equal(toolLabel(name, detail), expectedLabel, `${name} zh label`);
      assert.equal(toolIcon(name, detail), expectedIcon, `${name} icon`);
      const row = toolCallData({ name, status: "completed", detail }, "complete");
      assert.equal(row.label, expectedLabel, `${name} toolCallData label`);
      assert.equal(resolveRowDisplayLabel(row), expectedLabel, `${name} resolveRowDisplayLabel`);
    }

    // Unknown tool with unknown detail stays verbatim.
    assert.equal(toolLabel("frobnicate", { type: "unknown" }), "frobnicate");
    assert.equal(canonicalToolKey("AskUserQuestion"), "ask_user_question");

    setLocale("en");
    assert.equal(toolLabel("shell", { type: "shell", command: "ls" }), "Run command");
    assert.equal(toolLabel("WebSearch", { type: "search", query: "q" }), "Search");
    assert.equal(toolLabel("AskUserQuestion", { type: "unknown" }), "Ask question");
    assert.equal(toolLabel("Sub-agent", { type: "sub_agent" }), "Subagent");
  } finally {
    setLocale(undefined);
  }
});

test("common command failure exit codes localize in zh-CN and preserve raw error", () => {
  try {
    setLocale("zh-CN");
    const row = toolCallData(
      {
        name: "shell",
        status: "failed",
        detail: { type: "shell", command: "rg foo src", exitCode: 1 },
        error: { message: "Command exited with code 1" },
      },
      "complete",
    );
    assert.equal(row.label, "运行命令");
    assert.equal(row.error, "Command exited with code 1");
    assert.equal(row.errorShort, "命令退出（状态码 1）");
    assert.equal(translateCommonToolError("Exit code 1", "zh-CN"), "命令退出（状态码 1）");
    assert.equal(translateCommonToolError("Tool call failed", "zh-CN"), "工具调用失败");
    assert.equal(translateCommonToolError("Sub-agent failed", "zh-CN"), "子智能体执行失败");

    setLocale("en");
    const enRow = toolCallData(
      {
        name: "shell",
        status: "failed",
        detail: { type: "shell", command: "rg foo src", exitCode: 1 },
        error: { message: "Command exited with code 1" },
      },
      "complete",
    );
    assert.equal(enRow.errorShort, "");
  } finally {
    setLocale(undefined);
  }
});

test("Claude failed tool_result error objects extract their text content", () => {
  try {
    setLocale("zh-CN");
    const stringRow = toolCallData(
      {
        name: "Bash",
        status: "failed",
        detail: { type: "shell", command: "exit 7", exitCode: 7 },
        error: {
          type: "tool_result",
          content: "Exit code 7",
          is_error: true,
          tool_use_id: "toolu_demo",
        },
      },
      "complete",
    );
    assert.equal(stringRow.error, "Exit code 7", "error content is extracted instead of stringifying the block");
    assert.equal(stringRow.errorShort, "命令退出（状态码 7）");

    const arrayRow = toolCallData(
      {
        name: "Read",
        status: "failed",
        detail: { type: "read", filePath: "/tmp/x" },
        error: {
          type: "tool_result",
          content: [{ type: "text", text: "File does not exist." }],
          is_error: true,
          tool_use_id: "toolu_demo2",
        },
      },
      "complete",
    );
    assert.equal(arrayRow.error, "File does not exist.");
    assert.equal(arrayRow.errorShort, "文件不存在");
  } finally {
    setLocale(undefined);
  }
});

test("Codex leading # comment summary extraction and shell rule fallback", () => {
  try {
    setLocale("zh-CN");
    const extracted = extractShellCommentSummary("# 检查前端测试\nsed -n '1,20p' tests/a.test.cjs");
    assert.deepEqual(extracted, {
      summary: "检查前端测试",
      command: "sed -n '1,20p' tests/a.test.cjs",
    });

    // Shebang, pragmas, and single-line comments must not be stripped.
    assert.equal(extractShellCommentSummary("#!/usr/bin/env bash\necho hi"), undefined);
    assert.equal(extractShellCommentSummary("# shellcheck disable=SC2086\necho $a"), undefined);
    assert.equal(extractShellCommentSummary("# only a comment"), undefined);

    const row = toolCallData(
      {
        name: "shell",
        status: "completed",
        detail: { type: "shell", command: "# 检查前端测试\nnpm test", output: "ok" },
      },
      "complete",
    );
    assert.equal(row.titled, true);
    assert.equal(row.summary, "检查前端测试");
    assert.equal(row.headline, "npm test");

    // Rule-based fallback summaries.
    assert.equal(inferShellCommandSummary("rg -n 'foo' src/app.ts", "zh-CN"), "搜索内容 · app.ts");
    assert.equal(inferShellCommandSummary("sed -n '1,40p' tests/frontend.test.cjs", "zh-CN"), "查看文件 · frontend.test.cjs");
    assert.equal(inferShellCommandSummary("git diff --stat", "zh-CN"), "查看 Git 差异");
    assert.equal(inferShellCommandSummary("npm test", "zh-CN"), "运行测试");
    assert.equal(inferShellCommandSummary("python3 scripts/check.py", "zh-CN"), "运行脚本 · check.py");
    assert.equal(inferShellCommandSummary("FOO=1 pytest -q", "en"), "Run tests");
    assert.equal(inferShellCommandSummary("unknown_custom_bin --flag", "zh-CN"), "");
  } finally {
    setLocale(undefined);
  }
});

test("standard Paseo details without presentationMeta produce rich search, web, read, and diff cards", () => {
  // 1. Search from grep content & glob filePaths
  const grepRow = toolCallData(
    {
      name: "Grep",
      status: "completed",
      detail: {
        type: "search",
        query: "render",
        content: "src/a.ts:12:function render() {}\nsrc/a.ts:24:return render();\nsrc/b.ts:3:render();",
        numMatches: 3,
      },
    },
    "complete",
  );
  assert.ok(grepRow.search !== null);
  assert.equal(grepRow.search.shape, "matches");
  assert.equal(grepRow.search.files.length, 2);
  assert.equal(grepRow.search.files[0].path, "src/a.ts");
  assert.equal(grepRow.search.files[0].count, 2);

  const globRow = toolCallData(
    {
      name: "Glob",
      status: "completed",
      detail: {
        type: "search",
        query: "**/*.ts",
        filePaths: ["src/a.ts", "src/b.ts"],
        numFiles: 2,
      },
    },
    "complete",
  );
  assert.ok(globRow.search !== null);
  assert.equal(globRow.search.shape, "paths");
  assert.deepEqual(globRow.search.paths, ["src/a.ts", "src/b.ts"]);

  // 2. WebSearch & WebFetch from standard detail
  const webSearchRow = toolCallData(
    {
      name: "WebSearch",
      status: "completed",
      detail: {
        type: "search",
        toolName: "web_search",
        query: "paseo docs",
        webResults: [{ title: "Paseo", url: "https://paseo.sh/docs" }],
      },
    },
    "complete",
  );
  assert.equal(webSearchRow.kind, "web");
  assert.ok(webSearchRow.web !== null);
  assert.equal(webSearchRow.web.shape, "search");
  assert.equal(webSearchRow.web.sources[0].label, "Paseo");

  const webFetchRow = toolCallData(
    {
      name: "WebFetch",
      status: "completed",
      detail: {
        type: "fetch",
        url: "https://paseo.sh",
        code: 200,
        result: "hello",
      },
    },
    "complete",
  );
  assert.ok(webFetchRow.web !== null);
  assert.equal(webFetchRow.web.shape, "fetch");
  assert.equal(webFetchRow.web.statusCode, 200);

  // 3. fallbackReadBlock & fallbackDiffBlock for render layer
  const readRow = toolCallData(
    { name: "Read", status: "completed", detail: { type: "read", filePath: "src/a.ts", content: "line1\nline2\n" } },
    "complete",
  );
  assert.equal(readRow.read, null);
  const readBlock = fallbackReadBlock(readRow);
  assert.ok(readBlock !== null);
  assert.equal(readBlock.path, "src/a.ts");
  assert.equal(readBlock.lines.length, 2);
  assert.equal(readBlock.lines[1].number, 2);

  const editRow = toolCallData(
    {
      name: "apply_patch",
      status: "completed",
      detail: {
        type: "edit",
        filePath: "src/a.ts",
        unifiedDiff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;",
      },
    },
    "complete",
  );
  const diffBlock = fallbackDiffBlock(editRow);
  assert.ok(diffBlock !== null);
  assert.equal(diffBlock.path, "src/a.ts");
  assert.equal(diffBlock.rows.some((r) => r.kind === "del" && r.text === "const b = 2;"), true);
  assert.equal(diffBlock.rows.some((r) => r.kind === "add" && r.text === "const b = 3;"), true);

  const writeRow = toolCallData(
    { name: "Write", status: "completed", detail: { type: "write", filePath: "src/new.ts", content: "export const x = 1;\n" } },
    "complete",
  );
  const writeDiff = fallbackDiffBlock(writeRow);
  assert.ok(writeDiff !== null);
  assert.equal(writeDiff.operation, "");
  assert.equal(writeDiff.rows[1].kind, "add");

  // P1-3: WebFetch preserves response result text in `answer` for display and copy.
  assert.equal(webFetchRow.web.answer, "hello");

  // P1-4: Write with Markdown list / YAML frontmatter is NEVER misparsed as diff deletions,
  // and >6000-char external Write is NOT prematurely truncated.
  const mdContent = "---\ntitle: Demo\n---\n- item one\n- item two\n+ plus line\n";
  const mdWrite = toolCallData(
    { name: "Write", status: "completed", detail: { type: "write", filePath: "README.md", content: mdContent } },
    "complete",
  );
  const mdDiff = fallbackDiffBlock(mdWrite);
  assert.ok(mdDiff !== null);
  assert.equal(mdDiff.rows.slice(1).every((r) => r.kind === "add"), true);
  assert.equal(mdDiff.body, mdContent);

  const longWrite = toolCallData(
    { name: "Write", status: "completed", detail: { type: "write", filePath: "big.ts", content: "a".repeat(7000) } },
    "complete",
  );
  assert.equal(longWrite.body.length, 7000);
});

test("external Codex/Claude sub_agent items map into SubagentCard while invoke_subagent stays excluded", () => {
  const codexSub = resolveSubagentCardMetadata({
    name: "Sub-agent",
    status: "running",
    detail: { type: "sub_agent", subAgentType: "Sub-agent", description: "Inspect auth flow", log: "" },
  });
  assert.deepEqual(codexSub, {
    kind: "subagent",
    status: "running",
    title: "Inspect auth flow",
  });

  const claudeSub = resolveSubagentCardMetadata({
    name: "Agent",
    status: "completed",
    detail: { type: "sub_agent", subAgentType: "Explore", description: "Check routes", log: "Done." },
  });
  assert.deepEqual(claudeSub, {
    kind: "subagent",
    status: "completed",
    role: "Explore",
    title: "Check routes",
    report: "Done.",
  });

  assert.equal(
    resolveSubagentCardMetadata({
      name: "invoke_subagent",
      status: "running",
      detail: { type: "sub_agent", subAgentType: "research", description: "AGY subagent", log: "" },
    }),
    null,
  );
});

test("ClaudeToolSummariesReader extracts Bash descriptions from local JSONL safely", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-summaries-test-"));
  try {
    const projectDir = path.join(tmpRoot, "projects", "-tmp-demo");
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionId = "sess_abcdef123456";
    const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Bash",
              input: { command: "git status --short", description: "查看工作区状态" },
            },
            {
              type: "tool_use",
              id: "toolu_2",
              name: "Bash",
              input: { command: "npm test", description: "运行第一轮测试" },
            },
            {
              type: "tool_use",
              id: "toolu_3",
              name: "Bash",
              input: { command: "npm test", description: "运行第二轮回归" },
            },
            {
              type: "tool_use",
              id: "toolu_4",
              name: "Read",
              input: { file_path: "/a.ts", description: "ignored non-bash" },
            },
          ],
        },
      }),
    ];
    fs.writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");

    const found = await findClaudeTranscriptPath({ sessionId, configDir: tmpRoot });
    assert.equal(found, jsonlPath);

    // Path traversal sessionId must be rejected.
    assert.equal(await findClaudeTranscriptPath({ sessionId: "../../etc/passwd", configDir: tmpRoot }), null);

    const parsed = await readClaudeBashSummariesFromFile(jsonlPath, path.join(tmpRoot, "projects"));
    assert.equal(parsed.byCallId["toolu_1"], "查看工作区状态");
    assert.equal(parsed.byCallId["toolu_2"], "运行第一轮测试");
    assert.equal(parsed.byCallId["toolu_3"], "运行第二轮回归");
    assert.equal(parsed.byCallId["toolu_4"], undefined);
    // P1-1: raw command map must never be exposed in RPC output.
    assert.equal("byCommand" in parsed, false);

    // P1-2: symlinked transcript files and symlinked project dirs must be refused.
    const outsideFile = path.join(tmpRoot, "outside-secret.jsonl");
    fs.writeFileSync(outsideFile, `${lines.join("\n")}\n`, "utf8");
    const symlinkSessionId = "sess_symlink123456";
    const symlinkPath = path.join(projectDir, `${symlinkSessionId}.jsonl`);
    fs.symlinkSync(outsideFile, symlinkPath);
    assert.equal(await findClaudeTranscriptPath({ sessionId: symlinkSessionId, configDir: tmpRoot }), null);
    await assert.rejects(() => readClaudeBashSummariesFromFile(symlinkPath, path.join(tmpRoot, "projects")));

    const reader = new ClaudeToolSummariesReader({ configDir: tmpRoot });
    const fakePaseo = (provider) => ({
      agents: {
        ref: () => ({
          current: () => ({ provider, cwd: "/tmp/demo", persistence: { sessionId } }),
          refresh: async () => ({ agent: { provider, cwd: "/tmp/demo", persistence: { sessionId } } }),
        }),
      },
    });
    const claudeResult = await reader.readForAgent(fakePaseo("claude"), "agent-claude");
    assert.equal(claudeResult.byCallId["toolu_1"], "查看工作区状态");

    const codexResult = await reader.readForAgent(fakePaseo("codex"), "agent-codex");
    assert.deepEqual(codexResult, { byCallId: {} });
    reader.dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("TodoTimelineRow collapses same-pass split duplicate todo_list siblings", () => {
  const {
    canRenderTodoSlot,
    claimTodoRenderSlot,
    releaseTodoRenderSlot,
    resetTodoRenderSlotsForTests,
    subscribeTodoRenderSlot,
    todoRenderSlotKey,
  } = require("../client/todo-timeline-data.ts");

  resetTodoRenderSlotsForTests();
  try {
    const ts = Date.parse("2026-12-24T05:20:00.000Z");
    const steps = [
      { title: "核查工具清单", status: "done" },
      { title: "推进进度状态", status: "in_progress" },
      { title: "标记全部完成", status: "pending" },
    ];
    const slotKey = todoRenderSlotKey("agent-codex-todo", ts, steps);
    assert.notEqual(slotKey, "");

    const owner1 = Symbol("row-1");
    const owner2 = Symbol("row-2");
    // Same render pass before commit effects run: both read empty slot -> true.
    assert.equal(canRenderTodoSlot(slotKey, owner1), true);
    assert.equal(canRenderTodoSlot(slotKey, owner2), true);

    // Commit phase mirrors useIsPrimaryTodoBatchRow: non-primary triggers immediate re-render.
    let row1Renders = 0;
    let row2Renders = 0;
    const isPrimary1 = claimTodoRenderSlot(slotKey, owner1);
    const unsub1 = subscribeTodoRenderSlot(slotKey, () => { row1Renders += 1; });
    if (!isPrimary1) row1Renders += 1;

    const isPrimary2 = claimTodoRenderSlot(slotKey, owner2);
    const unsub2 = subscribeTodoRenderSlot(slotKey, () => { row2Renders += 1; });
    if (!isPrimary2) row2Renders += 1;

    assert.equal(isPrimary1, true);
    assert.equal(isPrimary2, false);
    assert.equal(row2Renders, 1, "non-primary sibling must trigger self re-render on mount");
    assert.equal(canRenderTodoSlot(slotKey, owner1), true);
    assert.equal(canRenderTodoSlot(slotKey, owner2), false);

    // Source-level guard: TodoTimelineRow must check claimTodoRenderSlot, re-verify
    // canRenderTodoSlot before claimLatestTodoRow, and re-run on isPrimaryRow promotion.
    const todoSrc = fs.readFileSync(path.join(__dirname, "..", "client", "todo-timeline.tsx"), "utf8");
    assert.match(todoSrc, /const isPrimary = slotKey \? claimTodoRenderSlot\(slotKey, slotOwnerId\) : true;[\s\S]*if \(!isPrimary\) bump\(\);[\s\S]*!canRenderTodoSlot\(slotKey, slotOwnerId\)[\s\S]*claimLatestTodoRow[\s\S]*isPrimaryRow\]/);

    unsub1();
    releaseTodoRenderSlot(slotKey, owner1);
    assert.equal(row2Renders, 2, "surviving sibling promotes when primary unmounts");
    assert.equal(canRenderTodoSlot(slotKey, owner2), true);
    unsub2();
    releaseTodoRenderSlot(slotKey, owner2);
  } finally {
    resetTodoRenderSlotsForTests();
  }
});

test("all-provider full tool coverage (DSH/Codex/Claude/Antigravity) + unknown bare tool auto-localization", () => {
  try {
    setLocale("zh-CN");
    const fourProviderInventory = [
      // DSH extended tools
      ["memory_skill_archive", "归档记忆技能"],
      ["memory_skill_list", "列出记忆技能"],
      ["memory_skill_pin", "固定记忆技能"],
      ["memory_skill_read", "读取记忆技能"],
      ["memory_edit", "编辑记忆"],
      ["manage_skill", "管理技能"],
      ["rewind", "撤回"],
      ["undo", "撤销"],
      ["set_goal_tasks", "设置目标任务"],
      ["update_goal_task", "更新目标任务"],
      // Codex 0.180+ tools & internal namespaces
      ["shell_command", "运行命令"],
      ["wait", "等待子智能体"],
      ["resume_agent", "恢复子智能体"],
      ["list_agent_models", "查看子智能体模型"],
      ["followup_task", "跟进任务"],
      ["request_user_input_async", "异步提问"],
      ["sleep", "等待"],
      ["clock", "查看时间"],
      ["clock.curr_time", "查看当前时间"],
      ["message_user", "向用户发消息"],
      ["js_repl", "运行 JS 代码"],
      ["tool_suggest", "推荐工具"],
      ["web.run", "网页搜索"],
      ["open_page", "打开网页"],
      ["open_url", "打开链接"],
      ["find_in_page", "页内搜索"],
      ["grep_files", "搜索文件内容"],
      ["task_notification", "任务通知"],
      ["multi_agent_v1__spawn_agent", "创建子智能体"],
      ["goals__update_goal", "更新目标"],
      // Claude Code 2.1.357 full tools
      ["TodoRead", "查看任务清单"],
      ["NotebookRead", "读取笔记本"],
      ["LS", "列出目录"],
      ["ListMcpResourcesTool", "列出 MCP 资源"],
      ["ReadMcpResourceTool", "读取 MCP 资源"],
      ["Monitor", "监听后台输出"],
      ["PushNotification", "发送通知"],
      ["ReportFindings", "汇报发现"],
      ["ScheduleWakeup", "定时唤醒"],
      ["DesignSync", "同步设计"],
      ["Brief", "发送简报"],
      ["Config", "管理配置"],
      ["PowerShell", "运行命令"],
      ["RemoteTrigger", "触发远程任务"],
      ["TeamCreate", "创建团队"],
      ["TeamDelete", "删除团队"],
      // Antigravity extended tools
      ["browser_subagent", "浏览器子智能体"],
      ["generate_image", "生成图片"],
      ["read_terminal", "读取终端"],
      ["ast_edit", "语义编辑代码"],
      ["security_scan", "安全扫描"],
      ["notify_user", "通知用户"],
    ];

    for (const [name, expectedZh] of fourProviderInventory) {
      const row = toolCallData(
        { name, status: "completed", detail: { type: "unknown", input: {}, output: "" } },
        "complete",
      );
      assert.equal(row.label, expectedZh, `${name} static label`);
      assert.equal(resolveRowDisplayLabel(row), expectedZh, `${name} display label`);
      assert.notEqual(resolveRowDisplayIcon(row), "Wrench", `${name} has dedicated icon`);
      assert.equal(resolveMcpTranslationTarget(row), undefined, `${name} needs no Layer 2 RPC`);
    }

    // Unregistered future English built-in tool: Layer 1 synthesizes Chinese + contextual icon.
    const futureKnownTokens = toolCallData(
      { name: "InspectQuotaTelemetry", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(futureKnownTokens), "查看额度遥测");
    assert.notEqual(resolveRowDisplayIcon(futureKnownTokens), "Wrench");
    assert.equal(resolveMcpTranslationTarget(futureKnownTokens), undefined);

    // Unregistered esoteric English built-in tool: Layer 2 RPC target is emitted cleanly.
    const futureEsoteric = toolCallData(
      { name: "QuantumFrobnicate", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
      "complete",
    );
    assert.deepEqual(resolveMcpTranslationTarget(futureEsoteric), {
      server: "",
      namespace: "",
      bareTool: "QuantumFrobnicate",
      cacheKey: "builtin:quantumfrobnicate",
    });

    // Slash commands and Paseo-owned unknown tools stay untouched.
    const slashRow = toolCallData(
      { name: "/compact", status: "completed", detail: { type: "plain_text", label: "", text: "ok" } },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(slashRow), "/compact");
    assert.equal(resolveMcpTranslationTarget(slashRow), undefined);

    // Signal and rejection errors localize cleanly.
    assert.equal(translateCommonToolError("Killed by signal SIGKILL", "zh-CN"), "命令被信号终止（SIGKILL）");
    assert.equal(translateCommonToolError("User rejected tool use", "zh-CN"), "已拒绝执行该工具");

    // Three-party review regressions (P1-5 + core P2):
    // 1. Live locale toggle en <-> zh-CN on the SAME projected row.
    setLocale("zh-CN");
    const errRow = toolCallData(
      {
        name: "shell",
        status: "failed",
        detail: { type: "shell", command: "false" },
        error: { message: "Command exited with code 2" },
      },
      "complete",
    );
    assert.equal(resolveRowErrorShort(errRow, "zh-CN"), "命令退出（状态码 2）");
    assert.equal(resolveRowErrorShort(errRow, "en"), "");

    const typedFallbackRow = toolCallData(
      { name: "FutureShellTool", status: "completed", detail: { type: "shell", command: "ls" } },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(typedFallbackRow), "运行命令");
    setLocale("en");
    assert.equal(resolveRowDisplayLabel(typedFallbackRow), "Run command");
    setLocale("zh-CN");
    assert.equal(resolveRowDisplayLabel(typedFallbackRow), "运行命令");

    // 2. Prototype property names never leak functions/objects.
    for (const protoName of ["constructor", "Constructor", "__proto__", "toString"]) {
      const protoRow = toolCallData(
        { name: protoName, status: "completed", detail: { type: "unknown", input: {}, output: "" } },
        "complete",
      );
      assert.equal(typeof protoRow.label, "string");
      assert.equal(typeof protoRow.icon, "string");
    }

    // 3. Verb prefixes like `delete_task` are not treated as `<host>: <base>`,
    //    and Paseo / render_ui tools stay excluded from auto-translation.
    assert.notEqual(toolLabel("delete_task"), "delete: 子智能体");
    const paseoSub = toolCallData(
      { name: "mcp__paseo_browser__new_tool", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
      "complete",
    );
    assert.equal(resolveMcpTranslationTarget(paseoSub), undefined);
    const renderUiRow = toolCallData(
      { name: "render_ui", status: "running", detail: { type: "unknown", input: {}, output: "" } },
      "complete",
    );
    assert.equal(resolveMcpTranslationTarget(renderUiRow), undefined);

    // 4. Newly added Claude 2.1.357 + Codex namespace leaf tools.
    for (const [n, zh] of [
      ["RefreshMcpTools", "刷新 MCP 工具"],
      ["ProposeSkills", "推荐技能"],
      ["ProposeGoal", "提议目标"],
      ["message_user__ask", "向用户提问"],
      ["functions.exec", "运行命令"],
    ]) {
      const r = toolCallData({ name: n, status: "completed", detail: { type: "unknown", input: {}, output: "" } }, "complete");
      assert.equal(r.label, zh, `${n} label`);
      assert.notEqual(r.icon, "Wrench", `${n} icon`);
    }

    // 5. Windows drive grep path parses cleanly; mixed context does NOT silently drop lines.
    const winGrep = toolCallData(
      { name: "Grep", status: "completed", detail: { type: "search", query: "foo", content: "C:\\src\\a.ts:12:foo()\nC:\\src\\b.ts:8:foo()" } },
      "complete",
    );
    assert.ok(winGrep.search !== null && winGrep.search.files.length === 2);
    const mixedGrep = toolCallData(
      { name: "Grep", status: "completed", detail: { type: "search", query: "foo", content: "src/a.ts:12:foo()\nsrc/a.ts-13-context line" } },
      "complete",
    );
    assert.equal(mixedGrep.search, null);

    // 6. Shell safety: mutating / compound commands never mislabeled as read-only;
    //    Claude Bash & Antigravity run_command comments don't override native summary channel.
    assert.equal(inferShellCommandSummary("sed -i 's/a/b/' foo.txt", "zh-CN"), "替换文件内容 · foo.txt");
    assert.equal(inferShellCommandSummary("docker rm -f c1", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("cat a.txt > b.txt", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("git -C repo status", "zh-CN"), "查看 Git 状态");
    assert.equal(inferShellCommandSummary("npm --prefix app test", "zh-CN"), "运行测试");
    assert.equal(inferShellCommandSummary("python3 -m pytest", "zh-CN"), "运行测试");

    const claudeCommentedBash = toolCallData(
      { name: "Bash", status: "completed", detail: { type: "shell", command: "# comment\nnpm test" } },
      "complete",
    );
    assert.equal(claudeCommentedBash.titled, false);

    // 7. External sub_agent with long description & empty log exposes expandable task without duplicating title.
    const longDesc = "Investigate authentication token refresh failure across reconnect boundaries and report root cause";
    const extSub = resolveSubagentCardMetadata({
      name: "Sub-agent",
      status: "completed",
      detail: { type: "sub_agent", subAgentType: "Sub-agent", description: longDesc, log: "" },
    });
    assert.equal(extSub?.task, longDesc);
    assert.equal(extSub?.title, undefined);

    // Round 2 three-party re-review regressions:
    // A. DSH native web_fetch WITH presentationMeta keeps detail.result in web.answer (Astra P1-02).
    const dshNativeFetch = toolCallData(
      {
        name: "web_fetch",
        status: "completed",
        detail: { type: "fetch", url: "https://example.com/doc", result: "Fetched native body" },
        metadata: { presentationMeta: { url: "https://example.com/doc", statusCode: 200, truncated: true } },
      },
      "complete",
    );
    assert.equal(dshNativeFetch.web?.shape, "fetch");
    assert.equal(dshNativeFetch.web?.answer, "Fetched native body");
    assert.equal(dshNativeFetch.web?.truncated, true);

    // B. Renderer diffBlock Zod schema declares optional copyText (DeepSeek P1-1).
    const indexClientSrc = fs.readFileSync(path.join(__dirname, "..", "index.client.tsx"), "utf8");
    assert.match(indexClientSrc, /diffBlock:[\s\S]*copyText:\s*z\.string\(\)\.optional\(\)/);

    // C. Mixed search content with filePaths returns search=null so content is not hidden (Astra P2-04).
    const mixedWithPaths = toolCallData(
      {
        name: "Grep",
        status: "completed",
        detail: {
          type: "search",
          query: "hit",
          content: "a.ts:12:hit\na.ts-13-context",
          filePaths: ["a.ts"],
        },
      },
      "complete",
    );
    assert.equal(mixedWithPaths.search, null);
    assert.ok(mixedWithPaths.body.includes("a.ts-13-context"));

    // D. Windowed Read with offset preserves starting line numbers (Astra P2-05 / DeepSeek P2-2).
    const windowedRead = toolCallData(
      {
        name: "Read",
        status: "completed",
        detail: { type: "read", filePath: "/repo/a.ts", content: "line20\nline21", offset: 20, limit: 2 },
      },
      "complete",
    );
    assert.ok(windowedRead.read !== null);
    assert.equal(windowedRead.read.lines[0].number, 20);
    assert.equal(windowedRead.read.lines[1].number, 21);
    assert.equal(windowedRead.read.totalLines, 0);

    // E. Prefixed write tools recognized; unified diff hunk keeps `--- comment` & `+++ foo` (Astra P2-06, P2-07).
    assert.equal(isWriteToolName("functions.write_file"), true);
    assert.equal(isWriteToolName("default_api:write_to_file"), true);
    const sqlDiffRow = toolCallData(
      {
        name: "Edit",
        status: "completed",
        detail: {
          type: "edit",
          filePath: "query.sql",
          unifiedDiff: "--- a/query.sql\n+++ b/query.sql\n@@ -1,2 +1,2 @@\n--- old sql comment\n+++ new marker\n SELECT 1;",
        },
      },
      "complete",
    );
    const sqlDiffBlock = fallbackDiffBlock(sqlDiffRow);
    assert.ok(sqlDiffBlock !== null);
    assert.deepEqual(
      sqlDiffBlock.rows.filter((r) => r.kind === "del" || r.kind === "add"),
      [
        { kind: "del", text: "-- old sql comment" },
        { kind: "add", text: "++ new marker" },
      ],
    );
    assert.equal(sqlDiffBlock.copyText, sqlDiffRow.body);

    // F. Shell inference safety on pipelines, sed in-place flags, git branch mutations, and lowercase bash (Astra P2-08 / DeepSeek P2-5, P2-6).
    assert.equal(inferShellCommandSummary("cat a.txt | tee b.txt", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("find . | xargs rm -f", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("git branch -D old-branch", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("sed --in-place=.bak 's/a/b/' foo.txt", "zh-CN"), "替换文件内容 · foo.txt");
    assert.equal(inferShellCommandSummary("sed -Ei 's/a/b/' foo.txt", "zh-CN"), "替换文件内容 · foo.txt");
    const lowerBashCommented = toolCallData(
      { name: "bash", status: "completed", detail: { type: "shell", command: "# comment\nnpm test" } },
      "complete",
    );
    assert.equal(lowerBashCommented.titled, false);

    // G. Live locale toggle for known errorCode (errorShort + errorHint) (Astra P2-09 / DeepSeek P2-3).
    setLocale("zh-CN");
    const rejectedRow = toolCallData(
      {
        name: "bash",
        status: "failed",
        detail: { type: "shell", command: "rm -rf /" },
        error: { message: "denied" },
        metadata: { errorCode: "APPROVAL_REJECTED" },
      },
      "complete",
    );
    assert.ok(resolveRowErrorShort(rejectedRow, "zh-CN").includes("拒绝"));
    assert.ok(resolveRowErrorShort(rejectedRow, "en").toLowerCase().includes("rejected"));
    assert.ok(resolveRowErrorHint(rejectedRow, "zh-CN").includes("拒绝"));
    assert.ok(resolveRowErrorHint(rejectedRow, "en").toLowerCase().includes("declined"));

    // H. English-projected typed-detail row does not trigger Layer 2 after switching to zh-CN;
    //    reserved Paseo/GenUI tools & Paseo prototype keys stay protected (Astra P2-10, P2-11 / DeepSeek P2-4).
    setLocale("en");
    const enTypedRow = toolCallData(
      { name: "FutureShellTool", status: "completed", detail: { type: "shell", command: "ls" } },
      "complete",
    );
    setLocale("zh-CN");
    assert.equal(resolveRowDisplayLabel(enTypedRow), "运行命令");
    assert.equal(resolveMcpTranslationTarget(enTypedRow), undefined);

    for (const reserved of [
      "mcp__dsh-paseo__render_ui",
      "mcp__genui__render_ui",
      "mcp__paseo_foo_bar__new_tool",
    ]) {
      const r = toolCallData(
        { name: reserved, status: "running", detail: { type: "unknown", input: {}, output: "" } },
        "complete",
      );
      assert.equal(extractAutoLabelTargetFromRow(r), undefined, `${reserved} auto target`);
      assert.equal(resolveMcpTranslationTarget(r), undefined, `${reserved} L2 target`);
    }
    assert.equal(paseoMcpLabel("mcp__paseo__constructor"), undefined);
    assert.equal(paseoMcpIcon("paseo.constructor"), undefined);
    assert.equal(paseoMcpLabel("mcp__paseo__toString"), undefined);
    // Round 3/4 re-review regressions:
    // I. Non-git multi-file unified diff separates modified AND deleted files cleanly (Astra R3 P2-05, R4 P2-02).
    const multiFileUnified = toolCallData(
      {
        name: "Edit",
        status: "completed",
        detail: {
          type: "edit",
          filePath: "a.ts",
          unifiedDiff: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old1\n+new1\n--- a/removed.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone",
        },
      },
      "complete",
    );
    const multiDiff = fallbackDiffBlock(multiFileUnified);
    assert.ok(multiDiff !== null);
    assert.equal(multiDiff.rows.some((r) => r.kind === "del" && r.text.includes("a/removed.ts")), false);
    assert.equal(multiDiff.rows.some((r) => r.kind === "path" && r.text === "a.ts"), true);
    assert.equal(multiDiff.rows.some((r) => r.kind === "path" && r.text === "removed.ts"), true);

    // J. Strict git branch read-only allowlist & compact/spaced `&` bailout (Astra R4 P2-01 / DeepSeek R4 P2-1).
    assert.equal(inferShellCommandSummary("git branch", "zh-CN"), "查看 Git 分支");
    assert.equal(inferShellCommandSummary("git branch -a --show-current", "zh-CN"), "查看 Git 分支");
    assert.equal(inferShellCommandSummary("git branch new-feature", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("git branch -f main HEAD~1", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("git branch --set-upstream-to=origin/main", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("git branch --move=old new", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("cat a.txt & rm b.txt", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("cat a&touch b", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("cat a &touch b", "zh-CN"), "");
    assert.equal(inferShellCommandSummary("cat a& touch b", "zh-CN"), "");

    // K. Team tool error zh-CN <-> en live switch clears stale zh short/hint AND preserves registered errorCode in en (Astra R4 P2-03).
    setLocale("zh-CN");
    const teamErrRow = toolCallData(
      {
        name: "team_task_create",
        status: "failed",
        detail: { type: "unknown", input: { subject: "x" }, output: "" },
        error: { message: 'Error: invalid workspace-relative write scope "../outside/a.ts"' },
      },
      "complete",
    );
    assert.equal(
      resolveRowErrorShort(teamErrRow, "zh-CN"),
      '写入范围不是工作区内的相对路径："../outside/a.ts"',
    );
    assert.equal(resolveRowErrorShort(teamErrRow, "en"), "");
    assert.equal(resolveRowErrorHint(teamErrRow, "en"), "");
    const teamErrWithCode = toolCallData(
      {
        name: "team_task_create",
        status: "failed",
        detail: { type: "unknown", input: { subject: "x" }, output: "" },
        error: { message: 'Error: invalid workspace-relative write scope "../outside/a.ts"' },
        metadata: { errorCode: "APPROVAL_REJECTED" },
      },
      "complete",
    );
    assert.equal(
      resolveRowErrorShort(teamErrWithCode, "zh-CN"),
      '写入范围不是工作区内的相对路径："../outside/a.ts"',
    );
    assert.ok(resolveRowErrorShort(teamErrWithCode, "en").toLowerCase().includes("rejected"));
    assert.ok(resolveRowErrorHint(teamErrWithCode, "en").toLowerCase().includes("declined"));
    setLocale("en");
    const teamErrRowEn = toolCallData(
      {
        name: "team_task_create",
        status: "failed",
        detail: { type: "unknown", input: { subject: "x" }, output: "" },
        error: { message: 'Error: invalid workspace-relative write scope "../outside/a.ts"' },
      },
      "complete",
    );
    assert.equal(resolveRowErrorShort(teamErrRowEn, "en"), "");
    assert.equal(
      resolveRowErrorShort(teamErrRowEn, "zh-CN"),
      '写入范围不是工作区内的相对路径："../outside/a.ts"',
    );
    assert.equal(
      resolveRowErrorHint(teamErrRowEn, "zh-CN"),
      '写入范围不是工作区内的相对路径："../outside/a.ts"',
    );
    setLocale("zh-CN");

    // L. Structured MCP genui/dsh-paseo render_ui stays excluded; third-party render_ui allowed (Astra R3 P2-08).
    const structuredGenui = toolCallData(
      {
        name: "custom_wrapper",
        status: "running",
        mcp: { server: "genui", tool: "render_ui" },
        detail: { type: "unknown", input: {}, output: "" },
      },
      "complete",
    );
    assert.equal(extractAutoLabelTargetFromRow(structuredGenui), undefined);
    assert.equal(resolveMcpTranslationTarget(structuredGenui), undefined);
    const thirdPartyRenderUi = toolCallData(
      {
        name: "custom_wrapper",
        status: "running",
        mcp: { server: "acme", tool: "render_ui" },
        detail: { type: "unknown", input: {}, output: "" },
      },
      "complete",
    );
    assert.ok(extractAutoLabelTargetFromRow(thirdPartyRenderUi) !== undefined);

    // M. Host-prefixed tools (`dev_apply_patch`, `dev_write`) live-switch locale & skip Layer 2 (Astra R3 P2-04, P2-09).
    setLocale("zh-CN");
    const hostRow = toolCallData(
      { name: "dev_apply_patch", status: "completed", detail: { type: "unknown", input: {}, output: "" } },
      "complete",
    );
    assert.equal(resolveRowDisplayLabel(hostRow), "dev: 应用补丁");
    setLocale("en");
    assert.equal(resolveRowDisplayLabel(hostRow), "dev: Apply patch");
    setLocale("zh-CN");
    assert.equal(resolveRowDisplayLabel(hostRow), "dev: 应用补丁");
    assert.equal(resolveMcpTranslationTarget(hostRow), undefined);
    assert.equal(isWriteToolName("dev_write"), true);
    assert.equal(isWriteToolName("prod_write_file"), true);
  } finally {
    setLocale(undefined);
  }
});

test("ClaudeToolSummariesReader enforces cross-project cache isolation, parent symlink refusal, incremental reads, and size bounds", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-summaries-r2-"));
  try {
    const projectsRoot = path.join(tmpRoot, "projects");
    const cwdA = path.join(tmpRoot, "workA");
    const cwdB = path.join(tmpRoot, "workB");
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });

    const encode = (p) => fs.realpathSync(p).replace(/\\/g, "/").replace(/[^a-zA-Z0-9]/g, "-");
    const dirA = path.join(projectsRoot, encode(cwdA));
    const dirB = path.join(projectsRoot, encode(cwdB));
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const sharedSessionId = "sess_shared_12345678";
    const fileA = path.join(dirA, `${sharedSessionId}.jsonl`);
    const fileB = path.join(dirB, `${sharedSessionId}.jsonl`);
    const makeLine = (id, desc) =>
      JSON.stringify({
        message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "echo hi", description: desc } }] },
      });
    fs.writeFileSync(fileA, `${makeLine("call_A", "项目 A 摘要")}\n`, "utf8");
    fs.writeFileSync(fileB, `${makeLine("call_B", "项目 B 摘要")}\n`, "utf8");

    const reader = new ClaudeToolSummariesReader({ configDir: tmpRoot });
    const makePaseo = (cwd, sessionId) => ({
      agents: {
        ref: () => ({
          current: () => ({ provider: "claude", cwd, persistence: sessionId ? { sessionId } : {} }),
          refresh: async () => ({ agent: { provider: "claude", cwd, persistence: sessionId ? { sessionId } : {} } }),
        }),
      },
    });

    // Astra P1-01: caching project A must NEVER leak into project B with the same sessionId.
    const resA = await reader.readForAgent(makePaseo(cwdA, sharedSessionId), "agent-a");
    assert.deepEqual(resA, { byCallId: { call_A: "项目 A 摘要" } });
    const resB = await reader.readForAgent(makePaseo(cwdB, sharedSessionId), "agent-b");
    assert.deepEqual(resB, { byCallId: { call_B: "项目 B 摘要" } });

    // Unknown cwd fallback must reject ambiguous multi-project matches even after cache warm-up.
    const resAmbiguous = await reader.readForAgent(makePaseo(path.join(tmpRoot, "missing-cwd"), sharedSessionId), "agent-c");
    assert.deepEqual(resAmbiguous, { byCallId: {} });

    // DeepSeek P2-7: incremental append to fileA is picked up cleanly.
    fs.appendFileSync(fileA, `${makeLine("call_A2", "项目 A 第二条")}\n`, "utf8");
    const resA2 = await reader.readForAgent(makePaseo(cwdA, sharedSessionId), "agent-a");
    assert.deepEqual(resA2, { byCallId: { call_A: "项目 A 摘要", call_A2: "项目 A 第二条" } });

    // Astra P2-02: missing sessionId on first turn is NOT negative-cached.
    let currentSessionId = null;
    const evolvingPaseo = {
      agents: {
        ref: () => ({
          current: () => ({ provider: "claude", cwd: cwdA, persistence: currentSessionId ? { sessionId: currentSessionId } : {} }),
          refresh: async () => ({ agent: { provider: "claude", cwd: cwdA, persistence: currentSessionId ? { sessionId: currentSessionId } : {} } }),
        }),
      },
    };
    assert.deepEqual(await reader.readForAgent(evolvingPaseo, "agent-turn1"), { byCallId: {} });
    currentSessionId = sharedSessionId;
    const resTurn1Retry = await reader.readForAgent(evolvingPaseo, "agent-turn1");
    assert.equal(resTurn1Retry.byCallId["call_A"], "项目 A 摘要");

    // Astra P2-01: oversized >512KB line is skipped without dropping subsequent valid lines,
    // and oversized callId (>128 chars) is ignored.
    const oversizedPath = path.join(dirA, "sess_oversized_123456.jsonl");
    const hugeLine = `${"x".repeat(600_000)}\n`;
    const hugeIdLine = `${makeLine("id_".repeat(60), "too long id")}\n`;
    const validLine = `${makeLine("call_ok", "后续合法描述")}\n`;
    fs.writeFileSync(oversizedPath, hugeLine + hugeIdLine + validLine, "utf8");
    const parsedOversized = await readClaudeBashSummariesFromFile(oversizedPath, projectsRoot);
    assert.deepEqual(parsedOversized, { byCallId: { call_ok: "后续合法描述" } });

    // DeepSeek P2-8: direct readClaudeBashSummariesFromFile refuses symlinked parent AND ancestor dirs.
    const outsideDir = path.join(tmpRoot, "outside-dir");
    fs.mkdirSync(path.join(outsideDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "sess_parent_link.jsonl"), validLine, "utf8");
    fs.writeFileSync(path.join(outsideDir, "nested", "sess_ancestor_link.jsonl"), validLine, "utf8");
    const symlinkParent = path.join(projectsRoot, "symlink-parent-proj");
    fs.symlinkSync(outsideDir, symlinkParent);
    await assert.rejects(() => readClaudeBashSummariesFromFile(path.join(symlinkParent, "sess_parent_link.jsonl"), projectsRoot));
    await assert.rejects(() => readClaudeBashSummariesFromFile(path.join(symlinkParent, "nested", "sess_ancestor_link.jsonl"), projectsRoot));

    // Astra R3 P1-01: same-inode in-place rewrite (equal size AND larger size) must invalidate stale summaries.
    const rewriteId = "sess_rewrite_12345678";
    const rewritePath = path.join(dirA, `${rewriteId}.jsonl`);
    const recOld = `${makeLine("call_OLD1", "旧摘要AA")}\n`;
    const recNewSameLen = `${makeLine("call_NEW1", "新摘要BB")}\n`;
    assert.equal(Buffer.byteLength(recOld, "utf8"), Buffer.byteLength(recNewSameLen, "utf8"));
    fs.writeFileSync(rewritePath, recOld, "utf8");
    const rOld = await reader.readForAgent(makePaseo(cwdA, rewriteId), "agent-rewrite");
    assert.deepEqual(rOld, { byCallId: { call_OLD1: "旧摘要AA" } });
    // Overwrite in-place keeping same inode & same byte length, bumping mtime.
    const fdRewrite = fs.openSync(rewritePath, "r+");
    try {
      fs.writeSync(fdRewrite, Buffer.from(recNewSameLen, "utf8"), 0, Buffer.byteLength(recNewSameLen, "utf8"), 0);
      const future = new Date(Date.now() + 5_000);
      fs.futimesSync(fdRewrite, future, future);
    } finally {
      fs.closeSync(fdRewrite);
    }
    const rSameLen = await reader.readForAgent(makePaseo(cwdA, rewriteId), "agent-rewrite");
    assert.deepEqual(rSameLen, { byCallId: { call_NEW1: "新摘要BB" } });
    // Now overwrite in-place with a LONGER different content on the same inode.
    const recNewLonger = `${makeLine("call_NEW2", "更长的全新替换摘要内容")}\n`;
    const fdRewrite2 = fs.openSync(rewritePath, "r+");
    try {
      fs.ftruncateSync(fdRewrite2, 0);
      fs.writeSync(fdRewrite2, Buffer.from(recNewLonger, "utf8"), 0, Buffer.byteLength(recNewLonger, "utf8"), 0);
      const future2 = new Date(Date.now() + 10_000);
      fs.futimesSync(fdRewrite2, future2, future2);
    } finally {
      fs.closeSync(fdRewrite2);
    }
    const rLonger = await reader.readForAgent(makePaseo(cwdA, rewriteId), "agent-rewrite");
    assert.deepEqual(rLonger, { byCallId: { call_NEW2: "更长的全新替换摘要内容" } });

    // Astra R4 P1-01: >512B file with mid-file equal-length rewrite + append must NOT return stale call_OLD.
    const midId = "sess_midrewrite_123456";
    const midPath = path.join(dirA, `${midId}.jsonl`);
    const padHead = `${JSON.stringify({ padding: "H".repeat(280) })}\n`;
    const padTail = `${JSON.stringify({ padding: "T".repeat(280) })}\n`;
    const midOld = `${makeLine("call_OLD_M", "中段旧记录A")}\n`;
    const midNew = `${makeLine("call_NEW_M", "中段新记录B")}\n`;
    assert.equal(Buffer.byteLength(midOld, "utf8"), Buffer.byteLength(midNew, "utf8"));
    fs.writeFileSync(midPath, padHead + midOld + padTail, "utf8");
    const rMid1 = await reader.readForAgent(makePaseo(cwdA, midId), "agent-mid");
    assert.deepEqual(rMid1, { byCallId: { call_OLD_M: "中段旧记录A" } });
    // Rewrite middle record in-place keeping head & tail identical, then append new record.
    const midAppend = `${makeLine("call_ADD_M", "末尾新增记录C")}\n`;
    const fdMid = fs.openSync(midPath, "r+");
    try {
      const midOffset = Buffer.byteLength(padHead, "utf8");
      fs.writeSync(fdMid, Buffer.from(midNew, "utf8"), 0, Buffer.byteLength(midNew, "utf8"), midOffset);
      const eofOffset = Buffer.byteLength(padHead + midNew + padTail, "utf8");
      fs.writeSync(fdMid, Buffer.from(midAppend, "utf8"), 0, Buffer.byteLength(midAppend, "utf8"), eofOffset);
    } finally {
      fs.closeSync(fdMid);
    }
    const rMid2 = await reader.readForAgent(makePaseo(cwdA, midId), "agent-mid");
    assert.deepEqual(rMid2, { byCallId: { call_NEW_M: "中段新记录B", call_ADD_M: "末尾新增记录C" } });

    // Astra R3 P2-01 / DeepSeek P2-7: partial line split BEFORE `"Bash"` is not lost on subsequent poll.
    const partialId = "sess_partial_12345678";
    const partialPath = path.join(dirA, `${partialId}.jsonl`);
    const fullRec = `${makeLine("call_SPLIT", "跨轮半行写入摘要")}\n`;
    const splitAt = fullRec.indexOf('"Bash"') - 5;
    fs.writeFileSync(partialPath, fullRec.slice(0, splitAt), "utf8");
    const rPart1 = await reader.readForAgent(makePaseo(cwdA, partialId), "agent-partial");
    assert.deepEqual(rPart1, { byCallId: {} });
    fs.appendFileSync(partialPath, fullRec.slice(splitAt), "utf8");
    const rPart2 = await reader.readForAgent(makePaseo(cwdA, partialId), "agent-partial");
    assert.deepEqual(rPart2, { byCallId: { call_SPLIT: "跨轮半行写入摘要" } });

    // Astra R3 P2-02: serialized JSON response strictly respects <= 64_000 bytes even with heavy quote escaping.
    const budgetPath = path.join(dirA, "sess_budget_12345678.jsonl");
    const quotedDesc = '"'.repeat(160);
    const budgetLines = [];
    for (let i = 0; i < 360; i += 1) {
      budgetLines.push(makeLine(`c${String(i).padStart(3, "0")}`, quotedDesc));
    }
    fs.writeFileSync(budgetPath, `${budgetLines.join("\n")}\n`, "utf8");
    const budgetRes = await readClaudeBashSummariesFromFile(budgetPath, projectsRoot);
    assert.ok(Buffer.byteLength(JSON.stringify(budgetRes), "utf8") <= 64_000);

    reader.dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("inferShellCommandSummary safely handles leading setup statements and read-only pipelines", () => {
  assert.equal(
    inferShellCommandSummary("docker logs app-svc 2>&1 | grep -oE 'method=[A-Z]+ route=[^ ]+' | sort | uniq -c", "zh-CN"),
    "检查服务与进程",
  );
  assert.equal(
    inferShellCommandSummary("docker logs app-svc 2>&1|grep -E 'status=403|error'", "zh-CN"),
    "检查服务与进程",
  );
  assert.equal(
    inferShellCommandSummary("cd /workspace/scripts; ls -la bridge.py", "zh-CN"),
    "列出目录 · bridge.py",
  );
  assert.equal(
    inferShellCommandSummary("M=/tmp/memories; cd $M; sed -n 1,40p notes.md", "zh-CN"),
    "查看文件 · notes.md",
  );
  assert.equal(
    inferShellCommandSummary("cd repo && git log --oneline | head -n 20", "zh-CN"),
    "查看提交历史",
  );
  // Multi-command chains, docker exec, heredocs, and mutating pipe stages stay empty for Layer 2 LLM summary.
  assert.equal(
    inferShellCommandSummary("cd /tmp/scripts; ls -la app.py; diff -u app.py app.py.bak", "zh-CN"),
    "",
  );
  assert.equal(
    inferShellCommandSummary("P=/app/pkg; docker exec app-svc sh -c 'grep -rn foo $P'", "zh-CN"),
    "",
  );
  assert.equal(
    inferShellCommandSummary("docker exec -i app-svc /app/.venv/bin/python - <<'EOF'\nprint(1)\nEOF", "zh-CN"),
    "",
  );
  assert.equal(inferShellCommandSummary("cat a.txt | awk '{print > \"b.txt\"}'", "zh-CN"), "");
  assert.equal(inferShellCommandSummary("cat a.txt | sed -i 's/a/b/' b.txt", "zh-CN"), "");
  assert.equal(inferShellCommandSummary("cat a.txt && rm b.txt", "zh-CN"), "");
  assert.equal(inferShellCommandSummary("cat $(rm -rf /tmp/x)", "zh-CN"), "");
});
