"use strict";

require("./register-typescript.cjs");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { TimelineBuilder, mcpIdentityForTool } = require("../server/timeline.ts");
const { toolCallData, toolLabel, toolIcon } = require("../client/tool-call-data.ts");
const { setLocale } = require("../client/locale.ts");
const { openUsageDatabase, WalSnapshotBusyError } = require("../server/antigravity/stats.ts");
const { AccountHistory } = require("../server/antigravity/accountHistory.ts");
const { estimateWeeklyPools } = require("../server/antigravity/weeklyQuota.ts");

test("Paseo 0.20.3 mcpIdentityForTool extracts structured server/tool without guessing", () => {
  assert.deepEqual(
    mcpIdentityForTool("mcp_call_tool", { server: "paseo", tool: "list_agents" }),
    { server: "paseo", tool: "list_agents" },
  );
  assert.equal(mcpIdentityForTool("mcp_call_tool", { tool: "list_agents" }), undefined);
  assert.deepEqual(
    mcpIdentityForTool("mcp__github__create_issue"),
    { server: "github", tool: "create_issue" },
  );
  assert.deepEqual(
    mcpIdentityForTool("mcp__server_browser__browser_snapshot"),
    { server: "server_browser", tool: "browser_snapshot" },
  );
  assert.equal(mcpIdentityForTool("bash", { command: "ls" }), undefined);
});

test("TimelineBuilder stamps mcp identity on tool_call open and result snapshots", () => {
  const builder = new TimelineBuilder();
  const opened = builder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "c1",
      name: "mcp_call_tool",
      arguments: JSON.stringify({ server: "paseo", tool: "list_providers", arguments: {} }),
    },
  });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].type, "tool_call");
  assert.deepEqual(opened[0].mcp, { server: "paseo", tool: "list_providers" });
  assert.deepEqual(builder.toolInputFor("c1"), {
    server: "paseo",
    tool: "list_providers",
    arguments: {},
  });

  const finished = builder.consume({
    type: "tool/result",
    seq: 2,
    data: {
      toolCallId: "c1",
      message: { content: [{ type: "text", text: "ok" }] },
    },
  });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].type, "tool_call");
  assert.deepEqual(finished[0].mcp, { server: "paseo", tool: "list_providers" });
});

test("Client toolCallData / toolLabel / toolIcon honor Paseo 0.20.3 item.mcp", () => {
  setLocale("zh-CN");
  const paseoRow = toolCallData(
    {
      callId: "c-paseo",
      name: "mcp_call_tool",
      mcp: { server: "paseo", tool: "list_agents" },
      status: "completed",
      detail: { type: "unknown", input: {}, output: "[]" },
    },
    "complete",
  );
  assert.equal(paseoRow.label, "列出智能体");
  assert.equal(paseoRow.icon, "Bot");

  const thirdPartyRow = toolCallData(
    {
      callId: "c-ext",
      name: "custom_wrapper_tool",
      mcp: { server: "linear", tool: "search_issues" },
      status: "completed",
      detail: { type: "unknown", input: {}, output: "[]" },
    },
    "complete",
  );
  assert.equal(thirdPartyRow.label, "linear.search_issues");
  assert.equal(toolLabel("unknown_mcp_call", undefined, { server: "sentry", tool: "list_events" }), "sentry.list_events");
  assert.equal(toolIcon("custom_call", { type: "unknown" }, { server: "agy-fast_fast", tool: "batch_search" }), "Search");
});

test("openUsageDatabase reads immutable DB and replays WAL inside a private temp copy", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dsh-wal-test-"));
  try {
    const dbFile = path.join(tmpDir, "conv.db");
    const writer = new DatabaseSync(dbFile);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);");
    writer.exec("INSERT INTO items (id, val) VALUES (1, 'from-wal');");

    const opened = await openUsageDatabase({ DatabaseSync }, dbFile);
    try {
      const row = opened.db.prepare("SELECT val FROM items WHERE id = 1").get();
      assert.equal(row.val, "from-wal");
    } finally {
      opened.close();
      writer.close();
    }

    assert.ok(new WalSnapshotBusyError() instanceof Error);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AccountHistory cycles + estimateWeeklyPools compute weekly capacity estimate", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dsh-weekly-est-"));
  try {
    const historyFile = path.join(tmpDir, "account-timeline.json");
    const history = new AccountHistory(historyFile, []);
    const now = Date.parse("2026-12-09T12:00:00Z");
    const resetAt = now + 4 * 86_400_000;
    const cycleStart = resetAt - 7 * 86_400_000;

    const makeQuota = (remainingFraction) => [
      {
        name: "Gemini models",
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            disabled: false,
            remainingFraction,
            resetTime: new Date(resetAt).toISOString(),
          },
        ],
      },
    ];

    history.record("default", "alice@example.com", cycleStart + 3_600_000, {
      quota: makeQuota(0.8),
      plan: "Pro",
      checkedAt: cycleStart + 3_600_000,
    });
    history.record("default", "alice@example.com", now - 60_000, {
      quota: makeQuota(0.6),
      plan: "Pro",
      checkedAt: now - 60_000,
    });

    const cycles = history.weeklyCyclesFor("alice@example.com");
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].points.length, 2);

    // Calls only occurred inside the first checkpoint segment (1.0 -> 0.8, delta 0.20);
    // the second segment (0.8 -> 0.6) had zero local calls and is excluded as external usage.
    // Hence $20 / 0.20 = $100 weekly cap and $100 * 0.60 = $60 remaining.
    const calls = Array.from({ length: 10 }, (_, idx) => ({
      at: cycleStart + 600_000 + idx * 60_000,
      generationSeconds: 2,
      modelText: "Gemini 2.5 Pro",
      input: 10_000,
      cached: 0,
      output: 2_000,
      cost: 2.0,
      origin: "cli",
    }));

    const estimates = estimateWeeklyPools(
      "alice@example.com",
      history.quotaFor("alice@example.com"),
      cycles,
      calls,
      now,
    );
    assert.equal(estimates.length, 1);
    assert.equal(estimates[0].pool, "gemini");
    assert.equal(estimates[0].source, "current");
    assert.equal(estimates[0].confidence, "medium");
    assert.ok(Math.abs(estimates[0].excludedExternalFraction - 0.2) < 1e-6);
    assert.ok(Math.abs(estimates[0].estimatedLimitUsd - 100) < 0.01);
    assert.ok(Math.abs(estimates[0].remainingUsd - 60) < 0.01);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
