"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { buildPlugin } = require("../../harness/plugin-build.cjs");

const buildDir = buildPlugin({ dir: ".dbg-ag-bg-tasks", quiet: true });
const bgServer = require(path.join(buildDir, "server/antigravity/backgroundTasks.js"));
const bgClient = require(path.join(buildDir, "client/antigravity/background-tasks.js"));
const contracts = require(path.join(buildDir, "shared/antigravity/contracts.js"));

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("parseActiveBackgroundTasksFromRows tracks launch, timeout reminder, finish, cancel, daemon, and concurrent tasks", () => {
  const convId = "cabb0560-7027-4cdf-83e4-cde736f90cf3";
  const rows = [
    // Task 10: launched and later finished via SYSTEM_MESSAGE
    {
      step_index: 9,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("cd paseo-plugin && npm test"),
            toolSummary: JSON.stringify("运行完整插件单测"),
          },
        },
      ],
    },
    {
      step_index: 10,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-23T10:37:00Z",
      content:
        `Created At: 2026-12-23T18:37:00+08:00\n` +
        `Tool is running as a background task with task id: ${convId}/task-10\n` +
        `Task Description: cd paseo-plugin && npm test\n` +
        `Task logs are available at: file:///tmp/task-10.log`,
    },
    // Timeout reminder must NOT clear task-10
    {
      step_index: 11,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        `[Message] timestamp=2026-12-23T10:37:30Z sender=${convId}/task-10 priority=MESSAGE_PRIORITY_HIGH ` +
        `content=Background command is still running after 30s: cd paseo-plugin && npm test`,
    },
    // Daemon command must NOT appear in blocking progress tasks
    {
      step_index: 12,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("npm run dev"),
            toolSummary: JSON.stringify("启动开发服务器"),
            IsDaemon: "true",
          },
        },
      ],
    },
    {
      step_index: 13,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-23T10:37:35Z",
      content:
        `Tool is running as a background task with task id: ${convId}/task-13\n` +
        `Task Description: npm run dev`,
    },
    // Task 15: killed via manage_task
    {
      step_index: 14,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("node slow-script.js"),
            toolSummary: JSON.stringify("运行慢脚本"),
          },
        },
      ],
    },
    {
      step_index: 15,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-23T10:37:40Z",
      content:
        `Tool is running as a background task with task id: ${convId}/task-15\n` +
        `Task Description: node slow-script.js`,
    },
    {
      step_index: 16,
      type: "GENERIC",
      status: "DONE",
      content: `Task "${convId}/task-15" cancelled.`,
    },
    // Task 18: still running concurrently with task-10
    {
      step_index: 17,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("npx tsc --noEmit && npm test"),
            toolSummary: JSON.stringify("全量类型检查与单元测试"),
          },
        },
      ],
    },
    {
      step_index: 18,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-23T10:38:00Z",
      content:
        `Tool is running as a background task with task id: ${convId}/task-18\n` +
        `Task Description: npx tsc --noEmit && npm test`,
    },
  ];

  const activeBeforeFinish = bgServer.parseActiveBackgroundTasksFromRows(rows);
  assert.equal(activeBeforeFinish.length, 2);
  assert.equal(activeBeforeFinish[0].shortTaskId, "task-10");
  assert.equal(activeBeforeFinish[0].summary, "运行完整插件单测");
  assert.equal(activeBeforeFinish[1].shortTaskId, "task-18");
  assert.equal(activeBeforeFinish[1].summary, "全量类型检查与单元测试");

  // Completing task-10 leaves only task-18 active
  const withFinish = [
    ...rows,
    {
      step_index: 19,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        `[Message] timestamp=2026-12-23T10:38:20Z sender=${convId}/task-10 priority=MESSAGE_PRIORITY_HIGH ` +
        `content=Task id "${convId}/task-10" finished with result:\nCommand exited with code 0.`,
    },
  ];
  const activeAfterFinish = bgServer.parseActiveBackgroundTasksFromRows(withFinish);
  assert.equal(activeAfterFinish.length, 1);
  assert.equal(activeAfterFinish[0].shortTaskId, "task-18");

  // Canceling task-18 via SYSTEM_MESSAGE clears all active tasks
  const withCancel = [
    ...withFinish,
    {
      step_index: 20,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        `[Message] timestamp=2026-12-23T10:38:40Z sender=${convId}/task-18 priority=MESSAGE_PRIORITY_LOW ` +
        `content=Task id "${convId}/task-18" was canceled with result:\n`,
    },
  ];
  assert.deepEqual(bgServer.parseActiveBackgroundTasksFromRows(withCancel), []);
});

test("BackgroundTaskReader reads incremental test progress, ANSI/CR logs, stale guards, and closes cleanly", async (t) => {
  const cliDir = makeTempDir(t, "paseo-bg-tasks-");
  const convId = "11111111-1111-4111-8111-111111111111";
  const logsDir = path.join(cliDir, "brain", convId, ".system_generated", "logs");
  const tasksDir = path.join(cliDir, "brain", convId, ".system_generated", "tasks");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const now = Date.parse("2026-12-23T10:40:00Z");
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    `${[
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify("cd paseo-plugin && npm test"),
              toolSummary: JSON.stringify("运行完整插件单测"),
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:39:00Z",
        content:
          `Created At: 2026-12-23T18:39:00+08:00\n` +
          `Tool is running as a background task with task id: ${convId}/task-2\n` +
          `Task Description: cd paseo-plugin && npm test\n` +
          `Task logs are available at: file://${path.join(tasksDir, "task-2.log")}`,
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n")}\n`,
  );

  const logFile = path.join(tasksDir, "task-2.log");
  fs.writeFileSync(
    logFile,
    "\x1b[32m✔ test one (12ms)\x1b[0m\r\n" +
      "\x1b[32m✔ test two (18ms)\x1b[0m\r\n" +
      "-----------\r\n",
  );
  fs.utimesSync(logFile, new Date(now), new Date(now));

  let closed = false;
  let clock = now;
  const reader = new bgServer.BackgroundTaskReader(
    {
      conversationOf: async () => ({ conversationId: convId, closed, model: "gemini-4-neon-high" }),
    },
    cliDir,
    { now: () => clock },
  );

  const first = await reader.list({}, "agent-1");
  assert.equal(first.conversationId, convId);
  assert.equal(first.tasks.length, 1);
  assert.equal(first.tasks[0].summary, "运行完整插件单测");
  assert.equal(first.tasks[0].latestLine, "✔ test two (18ms)");
  assert.deepEqual(first.tasks[0].progress, { passed: 2, failed: 0 });
  assert.doesNotThrow(() => contracts.backgroundTasksSnapshotSchema.parse(first));

  // Append more test lines (including a failure) and confirm incremental counting does not double-count
  fs.appendFileSync(
    logFile,
    "\x1b[32m✔ test three (9ms)\x1b[0m\r\n" +
      "\x1b[31m✖ test four failed (4ms)\x1b[0m\r\n",
  );
  clock += 2000;
  fs.utimesSync(logFile, new Date(clock), new Date(clock));

  const second = await reader.list({}, "agent-1");
  assert.equal(second.tasks.length, 1);
  assert.deepEqual(second.tasks[0].progress, { passed: 3, failed: 1 });
  assert.equal(second.tasks[0].latestLine, "✖ test four failed (4ms)");
  assert.match(second.tasks[0].tail, /test four failed/);

  // Closed agent returns no active tasks
  closed = true;
  const closedSnap = await reader.list({}, "agent-1");
  assert.deepEqual(closedSnap.tasks, []);

  // Reopened agent with stale (>30m) log returns no active tasks
  closed = false;
  clock += 31 * 60_000;
  const staleSnap = await reader.list({}, "agent-1");
  assert.deepEqual(staleSnap.tasks, []);
});

test("cleanLogText and deriveTaskProgress handle CR progress bars, step markers, and percentages", () => {
  const raw = "Downloading 12%\rDownloading 65%\n>>> [2/7] build:app\n";
  const cleaned = bgServer.cleanLogText(raw);
  assert.equal(cleaned, "Downloading 65%\n>>> [2/7] build:app\n");
  assert.equal(bgServer.extractLatestMeaningfulLine(cleaned), ">>> [2/7] build:app");
  assert.deepEqual(
    bgServer.deriveTaskProgress(cleaned, { passed: 0, failed: 0, tapPassed: 0, tapFailed: 0 }),
    { passed: 2, total: 7, percent: 29, label: "build:app" },
  );

  const pctCleaned = bgServer.cleanLogText("Bundling index.js 15%\rBundling index.js 84%\n");
  assert.deepEqual(
    bgServer.deriveTaskProgress(pctCleaned, { passed: 0, failed: 0, tapPassed: 0, tapFailed: 0 }),
    { percent: 84 },
  );
});

test("client matchBackgroundTaskForCommand and formatBackgroundTaskElapsed handle task id, command, and elapsed formats", () => {
  const tasks = [
    {
      taskId: "cabb0560-7027-4cdf-83e4-cde736f90cf3/task-98",
      command: "cd paseo-plugin && npm test && cd .. && git status --short",
      summary: "运行完整插件单测",
      startedAt: "2026-12-23T10:38:00Z",
      updatedAtMs: 1_798_022_300_000,
      logBytes: 4096,
      latestLine: "✔ test passed",
      tail: "✔ test passed",
      progress: { passed: 1, failed: 0 },
    },
  ];

  // Match via task id in handoff body
  assert.equal(
    bgClient.matchBackgroundTaskForCommand(
      tasks,
      "unrelated",
      "Tool is running as a background task with task id: cabb0560-7027-4cdf-83e4-cde736f90cf3/task-98\n",
    )?.taskId,
    tasks[0].taskId,
  );
  // Match via exact normalized command
  assert.equal(
    bgClient.matchBackgroundTaskForCommand(
      tasks,
      "cd paseo-plugin   &&   npm test && cd .. && git status --short",
      "",
    )?.taskId,
    tasks[0].taskId,
  );
  // Unmatched command returns null
  assert.equal(bgClient.matchBackgroundTaskForCommand(tasks, "echo hi", ""), null);

  const base = Date.parse("2026-12-23T10:38:00Z");
  assert.equal(bgClient.formatBackgroundTaskElapsed("2026-12-23T10:38:00Z", base + 42_000), "42s");
  assert.equal(bgClient.formatBackgroundTaskElapsed("2026-12-23T10:38:00Z", base + 125_000), "2m 5s");
  assert.equal(bgClient.formatBackgroundTaskElapsed("2026-12-23T10:38:00Z", base + 3_720_000), "1h 2m");
  assert.equal(bgClient.formatBackgroundTaskElapsed(null, base), "");
});

function loadBackgroundTasksHookHarness(t) {
  let activeInst = null;
  const stub = {
    useState(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = typeof init === "function" ? init() : init;
      const setState = (next) => {
        inst.states[idx] = typeof next === "function" ? next(inst.states[idx]) : next;
      };
      return [inst.states[idx], setState];
    },
    useRef(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx];
    },
    useEffect(fn, deps) {
      const inst = activeInst;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) inst.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
    },
  };
  function mount(renderFn) {
    const inst = { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], lastResult: undefined };
    const render = () => {
      inst.cursor = 0;
      inst.pendingEffects = [];
      activeInst = inst;
      try {
        inst.lastResult = renderFn();
      } finally {
        activeInst = null;
      }
      for (const eff of inst.pendingEffects) {
        eff.prevCleanup?.();
        const cleanup = eff.fn();
        inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
      return inst.lastResult;
    };
    const unmount = () => {
      for (const eff of inst.effects) eff?.cleanup?.();
      inst.effects = [];
    };
    render();
    return { render, unmount, get result() { return inst.lastResult; } };
  }
  const originalLoad = Module._load;
  const modPath = path.join(buildDir, "client/antigravity/background-tasks.js");
  delete require.cache[modPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(modPath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    delete require.cache[modPath];
  });
  return { mod, mount };
}

test("useAntigravityBackgroundTasks shares single-flight RPC, skips idle agents, and pauses while backgrounded", async (t) => {
  const { mod, mount } = loadBackgroundTasksHookHarness(t);
  let active = true;
  const visListeners = new Set();
  const visibility = {
    isAppActiveNow: () => active,
    subscribeAgentActive(_agentId, listener) {
      visListeners.add(listener);
      return () => visListeners.delete(listener);
    },
  };
  const setAppActive = (next) => {
    active = next;
    for (const listener of Array.from(visListeners)) listener(next);
  };

  let calls = 0;
  let currentTasks = [
    {
      taskId: "conv-1/task-9",
      command: "npm test",
      summary: "运行单测",
      startedAt: "2026-12-23T10:38:00Z",
      updatedAtMs: 1_798_022_300_000,
      logBytes: 256,
      latestLine: "✔ case 1",
      tail: "✔ case 1",
      progress: { passed: 1, failed: 0 },
    },
  ];
  const unregister = mod.registerAntigravityBackgroundTasksReader(async () => {
    calls += 1;
    return { conversationId: "conv-1", tasks: currentTasks };
  }, visibility);
  t.after(unregister);

  // Idle agent triggers 0 RPCs
  const idleView = mount(() => mod.useAntigravityBackgroundTasks("ag-idle", true, false));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 0);
  assert.deepEqual(idleView.result, []);
  idleView.unmount();

  // Footer + running tool row on the same agent share 1 single-flight RPC
  const runningState = { active: true };
  const footer = mount(() => mod.useAntigravityBackgroundTasks("ag-live", true, runningState.active));
  const row = mount(() => mod.useAntigravityBackgroundTaskForRow("ag-live", "npm test", "", "running", true));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 1);
  assert.equal(footer.render().length, 1);
  assert.equal(row.render()?.taskId, "conv-1/task-9");

  // Backgrounding pauses polling; foreground resume triggers a single catch-up fetch
  setAppActive(false);
  const callsWhenBg = calls;
  currentTasks = [];
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, callsWhenBg);

  setAppActive(true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, callsWhenBg + 1);
  assert.deepEqual(footer.render(), []);
  assert.equal(row.render(), null);

  footer.unmount();
  row.unmount();
});

test("P1/P2 regressions: symlink rejection, fresh recheck, in-place GENERIC close, bounded carry, strict matching, and error clear", async (t) => {
  // 1. P1: symlinked task log & symlinked transcript must be rejected (zero outside file leakage)
  const cliDir = makeTempDir(t, "paseo-bg-symlink-");
  const outsideSecret = path.join(cliDir, "secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET_TOKEN=should-never-leak\n");

  const convId = "22222222-2222-4222-8222-222222222222";
  const logsDir = path.join(cliDir, "brain", convId, ".system_generated", "logs");
  const tasksDir = path.join(cliDir, "brain", convId, ".system_generated", "tasks");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const now = Date.parse("2026-12-23T10:40:00Z");
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    `${[
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("npm test"), toolSummary: JSON.stringify("单测") } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:39:00Z",
        content: `Tool is running as a background task with task id: ${convId}/task-2\nTask Description: npm test`,
      },
    ].map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
  fs.symlinkSync(outsideSecret, path.join(tasksDir, "task-2.log"));

  const freshCalls = [];
  let recheckClosed = false;
  const reader = new bgServer.BackgroundTaskReader(
    {
      conversationOf: async (_paseo, _agentId, opts) => {
        freshCalls.push(Boolean(opts?.fresh));
        return { conversationId: convId, closed: recheckClosed, model: "gemini-4-neon-high" };
      },
    },
    cliDir,
    { now: () => now },
  );

  const symlinkSnap = await reader.list({}, "agent-sym");
  assert.deepEqual(symlinkSnap.tasks, [], "symlinked task log must be rejected instead of reading outside file");
  assert.ok(freshCalls.length >= 2 && freshCalls.every(Boolean), "conversationOf must pass fresh: true on both checks");

  // 2. P2-06: in-place GENERIC terminal row without task- keywords closes active task & records failed/completed outcome
  fs.unlinkSync(path.join(tasksDir, "task-2.log"));
  fs.writeFileSync(path.join(tasksDir, "task-2.log"), "✔ ok\n");
  fs.appendFileSync(
    transcriptPath,
    `${JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      exit_code: 1,
      created_at: "2026-12-23T10:39:30Z",
      content: "Command exited with code 1.\nTests failed.",
    })}\n`,
  );
  const closedStepSnap = await reader.readConversation(convId);
  assert.deepEqual(closedStepSnap.tasks, [], "in-place terminal GENERIC row must close active task");
  assert.equal(closedStepSnap.recentOutcomes?.[0]?.outcome, "failed");

  // 3. P2-04: boundCarryLine caps huge single-line / CR progress output
  const hugeNoNewline = "downloading...".repeat(1000);
  assert.ok(bgServer.boundCarryLine(hugeNoNewline).length <= 4096);
  assert.equal(bgServer.boundCarryLine(`${"x".repeat(5000)}\rprogress 80%`), "progress 80%");

  // 4. P2-05: strict client matching (no fallback on explicit taskId mismatch; no short prefix collision; no duplicate command ambiguity)
  const bgTasks = [
    {
      taskId: `${convId}/task-10`,
      command: "npm test -- --watch --verbose",
      summary: "监听单测",
      startedAt: "2026-12-23T10:38:00Z",
      updatedAtMs: now,
      logBytes: 128,
      latestLine: "running",
      tail: "running",
      progress: null,
    },
  ];
  // Explicit taskId mismatch must NOT fall back to matching by command
  assert.equal(
    bgClient.matchBackgroundTaskForCommand(
      bgTasks,
      "npm test -- --watch --verbose",
      `Tool is running as a background task with task id: ${convId}/task-99\n`,
    ),
    null,
  );
  // Short foreground command (<16 chars) must NOT prefix-match a longer background task
  assert.equal(bgClient.matchBackgroundTaskForCommand(bgTasks, "npm test", ""), null);
  // Concurrent identical commands without explicit taskId are ambiguous -> null
  const dupTasks = [
    bgTasks[0],
    { ...bgTasks[0], taskId: `${convId}/task-11` },
  ];
  assert.equal(bgClient.matchBackgroundTaskForCommand(dupTasks, "npm test -- --watch --verbose", ""), null);

  // 5. P2-08 / DeepSeek P2-2: foreground run_command without task id triggers 0 RPCs from useAntigravityBackgroundTaskForRow
  const { mod, mount } = loadBackgroundTasksHookHarness(t);
  let rpcCalls = 0;
  const unregister = mod.registerAntigravityBackgroundTasksReader(async () => {
    rpcCalls += 1;
    return { conversationId: convId, tasks: bgTasks, recentOutcomes: [] };
  });
  t.after(unregister);
  const fgRow = mount(() => mod.useAntigravityBackgroundTaskForRow("ag-fg-only", "ls -la", "", "running", true));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rpcCalls, 0, "foreground run_command without task id must not trigger background RPC polling");
  fgRow.unmount();
});

test("reply/new-tool activity seq bumps on streaming reply and new tool callId while deduping same callId", (t) => {
  const { mod, mount } = loadBackgroundTasksHookHarness(t);
  const view = mount(() => mod.useAntigravityReplyActivitySeq("ag-seq", true));
  const initial = view.render();
  assert.equal(initial, 0);

  // First time seeing running call-1 bumps seq; repeated updates for call-1 do NOT bump again
  mod.notifyAntigravityToolActivity("ag-seq", "call-1");
  const afterCall1 = view.render();
  assert.equal(afterCall1, 1);
  mod.notifyAntigravityToolActivity("ag-seq", "call-1");
  assert.equal(view.render(), afterCall1);

  // Model streaming reply bumps seq (dismisses settled footer)
  mod.notifyAntigravityReplyActivity("ag-seq");
  const afterReply = view.render();
  assert.equal(afterReply, 2);

  // New follow-up tool call-2 bumps seq
  mod.notifyAntigravityToolActivity("ag-seq", "call-2");
  assert.equal(view.render(), 3);

  view.unmount();
});

test("computeBackgroundTaskBarPercent returns exact percent when known, monotonic asymptotic growth when unknown, and 100 when settled", () => {
  const base = Date.parse("2026-12-23T10:38:00Z");

  // Determinate percentage
  assert.deepEqual(
    bgClient.computeBackgroundTaskBarPercent(
      { startedAt: "2026-12-23T10:38:00Z", logBytes: 0, progress: { percent: 65 } },
      base + 5000,
      false,
    ),
    { percent: 65, determinate: true },
  );

  // Determinate step fraction
  assert.deepEqual(
    bgClient.computeBackgroundTaskBarPercent(
      { startedAt: "2026-12-23T10:38:00Z", logBytes: 0, progress: { passed: 3, total: 6 } },
      base + 5000,
      false,
    ),
    { percent: 50, determinate: true },
  );

  // Unknown total grows monotonically with tests/bytes/time and caps at 92%
  const early = bgClient.computeBackgroundTaskBarPercent(
    { startedAt: "2026-12-23T10:38:00Z", logBytes: 1024, progress: { passed: 5, failed: 0 } },
    base + 2000,
    false,
  );
  const mid = bgClient.computeBackgroundTaskBarPercent(
    { startedAt: "2026-12-23T10:38:00Z", logBytes: 24 * 1024, progress: { passed: 120, failed: 0 } },
    base + 10_000,
    false,
  );
  const late = bgClient.computeBackgroundTaskBarPercent(
    { startedAt: "2026-12-23T10:38:00Z", logBytes: 512 * 1024, progress: { passed: 2000, failed: 0 } },
    base + 180_000,
    false,
  );
  assert.equal(early.determinate, false);
  assert.ok(early.percent >= 8 && early.percent < mid.percent);
  assert.ok(mid.percent < late.percent);
  assert.equal(late.percent, 92);

  // Settled always snaps to 100%
  assert.deepEqual(
    bgClient.computeBackgroundTaskBarPercent(
      { startedAt: "2026-12-23T10:38:00Z", logBytes: 1024, progress: { passed: 5, failed: 0 } },
      base + 2000,
      true,
    ),
    { percent: 100, determinate: true },
  );
});

test("handleLiveTimelineEvent bumps reply activity on reasoning, dsh-thinking, assistant_message, and new running tool_call", (t) => {
  const monitor = require(path.join(buildDir, "client/agent-activity-monitor.js"));
  const sharedBg = require(path.join(buildDir, "client/antigravity/background-tasks.js"));
  const reactMod = require("react");
  const agentId = "ag-reasoning-dismiss";

  const readSeq = () => {
    const savedState = reactMod.useState;
    const savedRef = reactMod.useRef;
    const savedEff = reactMod.useEffect;
    reactMod.useState = (init) => [typeof init === "function" ? init() : init, () => {}];
    reactMod.useRef = (init) => ({ current: init });
    reactMod.useEffect = () => {};
    try {
      return sharedBg.useAntigravityReplyActivitySeq(agentId, true);
    } finally {
      reactMod.useState = savedState;
      reactMod.useRef = savedRef;
      reactMod.useEffect = savedEff;
    }
  };

  const seq0 = readSeq();
  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "reasoning", text: "Evaluating output..." } },
  });
  assert.equal(readSeq(), seq0 + 1, "reasoning event must bump reply activity seq");

  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "plugin", kind: "dsh-thinking", data: {} } },
  });
  assert.equal(readSeq(), seq0 + 2, "dsh-thinking plugin event must bump reply activity seq");

  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "assistant_message", text: "Done." } },
  });
  assert.equal(readSeq(), seq0 + 3, "assistant_message event must bump reply activity seq");

  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "tool_call", status: "running", callId: "call-next" } },
  });
  assert.equal(readSeq(), seq0 + 4, "new running tool_call must bump reply activity seq");

  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "tool_call", status: "running", callId: "call-next" } },
  });
  assert.equal(readSeq(), seq0 + 4, "duplicate running tool_call callId must not re-bump");

  monitor.handleLiveTimelineEvent(agentId, {
    event: { type: "timeline", item: { type: "tool_call", status: "completed", callId: "call-done" } },
  });
  assert.equal(readSeq(), seq0 + 4, "completed tool_call must not dismiss settled footer prematurely");
  void t;
});
