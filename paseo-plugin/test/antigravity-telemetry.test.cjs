require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");

const { computeAggregateTps, computeTps } = require("../shared/antigravity/contracts.ts");
const { ConversationDbCache, resolveGenerationTimes } = require("../server/antigravity/conversationDb.ts");
const { UsageStatsReader } = require("../server/antigravity/stats.ts");
const {
  TelemetryReader,
  classifyModelHealthState,
  computeRequestFlags,
  parseGenerationRecord,
  readStepRecords,
  resolveConversationCalls,
} = require("../server/antigravity/telemetry.ts");

function loadSpeedChartHelpers() {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "react-native") {
      return { Platform: { OS: "web" }, Text: "Text", View: "View" };
    }
    if (request === "react") {
      return { useState: (init) => [typeof init === "function" ? init() : init, () => {}] };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../client/antigravity/speedChart.tsx");
  } finally {
    Module._load = origLoad;
  }
}

// ---- Minimal protobuf wire encoder for SQLite conversation fixtures --------------------------

function encodeVarint(value) {
  let n = BigInt(value);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

function pbVarint(field, value) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbBytes(field, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
}

function pbString(field, str) {
  return pbBytes(field, Buffer.from(str, "utf8"));
}

function pbTimestamp(seconds, nanos = 0) {
  return Buffer.concat([
    ...(seconds ? [pbVarint(1, seconds)] : []),
    ...(nanos ? [pbVarint(2, nanos)] : []),
  ]);
}

function pbDuration(secondsFloat) {
  const secs = Math.floor(secondsFloat);
  const nanos = Math.round((secondsFloat - secs) * 1e9);
  return pbTimestamp(secs, nanos);
}

function encodeGenMetadata({
  responseId,
  modelId = "gemini-2.5-pro",
  label = "Gemini 2.5 Pro",
  input = 0,
  cached = 0,
  output = 0,
  thinking = 0,
  firstTokenSeconds = 0,
  generationSeconds = 0,
  explicitFirstTokenZero = false,
  explicitGenerationZero = false,
  retries = 0,
  errorText = "",
}) {
  const usage = Buffer.concat([
    ...(input ? [pbVarint(2, input)] : []),
    ...(output ? [pbVarint(3, output)] : []),
    ...(cached ? [pbVarint(5, cached)] : []),
    ...(responseId ? [pbString(7, responseId)] : []),
    ...(thinking ? [pbVarint(9, thinking)] : []),
  ]);
  const request = Buffer.concat([
    ...(usage.length > 0 ? [pbBytes(4, usage)] : []),
    ...(firstTokenSeconds > 0 || explicitFirstTokenZero ? [pbBytes(11, pbDuration(firstTokenSeconds))] : []),
    ...(generationSeconds > 0 || explicitGenerationZero ? [pbBytes(12, pbDuration(generationSeconds))] : []),
    ...(retries > 0 ? [pbVarint(14, retries)] : []),
    ...(modelId ? [pbString(19, modelId)] : []),
    ...(label ? [pbString(21, label)] : []),
  ]);
  return Buffer.concat([
    pbBytes(1, request),
    ...(errorText ? [pbString(5, errorText)] : []),
  ]);
}

function encodeStepMeta({ createdSec, endedSec, requestId, input = 0, cached = 0, output = 0, thinking = 0 }) {
  const meta9 = Buffer.concat([
    ...(input ? [pbVarint(2, input)] : []),
    ...(output ? [pbVarint(3, output)] : []),
    ...(cached ? [pbVarint(5, cached)] : []),
    ...(requestId ? [pbString(7, requestId)] : []),
    ...(thinking ? [pbVarint(9, thinking)] : []),
  ]);
  return Buffer.concat([
    ...(createdSec ? [pbBytes(1, pbTimestamp(createdSec))] : []),
    ...(endedSec ? [pbBytes(8, pbTimestamp(endedSec))] : []),
    ...(meta9.length > 0 ? [pbBytes(9, meta9)] : []),
  ]);
}

function encodeCheckpointPayload(summary) {
  return pbBytes(30, pbString(5, summary));
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-ag-telemetry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- Pure logic tests -----------------------------------------------------------------------

test("computeTps uses unified output / (ttft + gen) and excludes compaction output", () => {
  assert.equal(computeTps(200, 0.5, 1.5), 100);
  assert.equal(computeTps(250, 0.5, 1.5, 50), 100);
  assert.equal(computeTps(100, 0, 0), null);
  assert.equal(computeTps(100, null, 2), null);
  assert.equal(computeTps(50, 1, 1, 80), 0);
});

test("classifyModelHealthState matches upstream health thresholds", () => {
  assert.equal(classifyModelHealthState(19, 10, 10), "low-sample");
  assert.equal(classifyModelHealthState(20, 2, 0), "errors"); // 10% > 5% error rate
  assert.equal(classifyModelHealthState(20, 1, 0), "healthy"); // 5% is not > 5%
  assert.equal(classifyModelHealthState(20, 0, 3), "retries"); // 15% > 10% retry rate
  assert.equal(classifyModelHealthState(20, 0, 2), "healthy"); // 10% is not > 10%
});

test("computeRequestFlags detects all 5 anomaly flags in canonical order", () => {
  const baseAt = 1_750_000_000_000;
  const makeCall = (overrides) => ({
    kind: "call",
    at: baseAt,
    orderIndex: 0,
    responseId: "r",
    modelId: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    pricingKey: "gemini-2.5-pro",
    priceable: true,
    input: 2_000,
    cached: 18_000, // 90% cache hit, 20k prompt
    output: 400,
    thinking: 0,
    firstTokenSeconds: 1.0,
    generationSeconds: 4.0,
    retries: 0,
    error: false,
    ...overrides,
  });

  const calls = [
    // #0: warm baseline (90% cache hit)
    makeCall({ at: baseAt, orderIndex: 0 }),
    // #1: compaction step in between (must not break cache-drop baseline!)
    makeCall({
      kind: "compaction",
      isCompaction: true,
      at: baseAt + 30_000,
      orderIndex: 1,
      input: 15_000,
      cached: 0,
      output: 600,
      firstTokenSeconds: null,
      generationSeconds: null,
    }),
    // #2: after compaction, cache dropped to 20% with 20k prompt, retried, errored, model changed
    makeCall({
      at: baseAt + 120_000,
      orderIndex: 2,
      modelId: "claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      input: 16_000,
      cached: 4_000,
      retries: 2,
      error: true,
    }),
    // #3: small prompt (<10k) with 0% cache must NOT trigger cache-drop
    makeCall({
      at: baseAt + 150_000,
      orderIndex: 3,
      modelId: "claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      input: 5_000,
      cached: 0,
    }),
  ];

  const flagged = computeRequestFlags(calls);
  assert.deepEqual(flagged[0], { gapSeconds: null, flags: [] });
  assert.deepEqual(flagged[1], { gapSeconds: 30, flags: ["compaction"] });
  assert.deepEqual(flagged[2], {
    gapSeconds: 90,
    flags: ["error", "retried", "cache-drop", "model-changed"],
  });
  assert.deepEqual(flagged[3], { gapSeconds: 30, flags: [] });
});

test("TelemetryReader parses SQLite gen_metadata + CHECKPOINT + GENERIC steps end-to-end", async (t) => {
  const cliDir = makeTempDir(t);
  const convId = "11111111-2222-3333-4444-555555555555";
  const convDir = path.join(cliDir, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${convId}.db`);

  const t0 = 1_750_000_000;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);

  const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  insertGen.run(
    0,
    encodeGenMetadata({
      responseId: "req-1",
      modelId: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      input: 4_000,
      cached: 16_000,
      output: 500,
      thinking: 100,
      firstTokenSeconds: 1.0,
      generationSeconds: 4.0,
      retries: 0,
    }),
  );
  insertGen.run(
    1,
    encodeGenMetadata({
      responseId: "req-2",
      modelId: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      input: 15_000,
      cached: 5_000,
      output: 600,
      thinking: 50,
      firstTokenSeconds: 1.5,
      generationSeconds: 4.5,
      retries: 1,
      errorText: "rate limit",
    }),
  );

  const insertStep = db.prepare(
    "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)",
  );
  // Step 0: normal step matching req-1
  insertStep.run(0, 1, 3, encodeStepMeta({ createdSec: t0, requestId: "req-1" }), null);
  // Step 1: GENERIC (132) tool step taking 4s
  insertStep.run(1, 132, 3, encodeStepMeta({ createdSec: t0 + 10, endedSec: t0 + 14 }), null);
  // Step 2: CHECKPOINT (23) compaction with non-zero usage
  insertStep.run(
    2,
    23,
    5,
    encodeStepMeta({ createdSec: t0 + 20, input: 12_000, cached: 0, output: 800, thinking: 0 }),
    encodeCheckpointPayload("Compacted earlier messages."),
  );
  // Step 3: normal step matching req-2
  insertStep.run(3, 1, 3, encodeStepMeta({ createdSec: t0 + 80, requestId: "req-2" }), null);

  // Verify direct parsers before closing
  const steps = readStepRecords(db);
  assert.equal(steps.started.get("req-1"), t0 * 1000);
  assert.equal(steps.started.get("req-2"), (t0 + 80) * 1000);
  assert.equal(steps.checkpoints.length, 1);
  assert.equal(steps.checkpoints[0].isCompaction, true);
  assert.equal(steps.toolSteps.length, 1);
  assert.equal(steps.toolSteps[0].durationSeconds, 4);
  db.close();

  // Direct parseGenerationRecord verification
  const parsed0 = parseGenerationRecord(
    0,
    encodeGenMetadata({
      responseId: "req-1",
      input: 100,
      cached: 900,
      output: 200,
      firstTokenSeconds: 0.5,
      generationSeconds: 1.5,
      retries: 2,
    }),
  );
  assert.ok(parsed0);
  assert.equal(parsed0.retries, 2);
  assert.equal(parsed0.error, false);

  const reader = new TelemetryReader({ cliDir, now: () => (t0 + 100) * 1000 });
  const parsedFile = await reader.readConversationFile(convId);
  assert.ok(parsedFile);
  assert.equal(parsedFile.generations.length, 2);

  const resolved = resolveConversationCalls(parsedFile.generations, parsedFile.steps, t0 * 1000);
  assert.equal(resolved.compactionsCount, 1);
  assert.equal(resolved.calls.length, 3);
  assert.deepEqual(
    resolved.calls.map((c) => c.kind),
    ["call", "compaction", "call"],
  );

  // Fake ContextReader, PaseoApi, UsageStatsReader for briefs / telemetry / modelHealth / detail
  const fakeContext = {
    conversationId: async () => convId,
    conversationOf: async () => ({ conversationId: convId, model: "gemini-2.5-pro", provider: "antigravity" }),
  };
  const fakePaseo = {};
  const fakeStats = {
    allRecords: async () => [
      {
        conversationId: convId,
        isSubagent: false,
        at: t0 * 1000,
        accountId: "a11111111",
        accountLabel: "Work",
      },
    ],
    telemetrySnapshot: async () => ({
      conversations: [{ conversationId: convId, isSubagent: false, snapshot: parsedFile }],
      parentById: new Map(),
    }),
    resolveAccountFor: () => ({ id: "a11111111", label: "Work" }),
    accountLabels: () => new Map([["a11111111", "Work"]]),
    resolveFilterIdentity: () => null,
    parentMap: async () => new Map(),
    metaFor: async () => ({ title: "Fix telemetry", workspaceName: "paseo-dsh" }),
  };
  const fakePricer = (_modelId, input, cached, output) => ({
    cost: (input + cached + output) / 1_000_000,
    priced: true,
  });

  const briefs = await reader.readBriefs(fakePaseo, fakeContext, ["agent-1"]);
  assert.ok(briefs["agent-1"]);
  // Latest timed call is req-2: 600 / (1.5 + 4.5) = 100 tok/s
  assert.equal(briefs["agent-1"].tps, 100);
  assert.equal(briefs["agent-1"].cacheHit, 0.25);

  const telemetry = await reader.readAgentTelemetry(
    fakePaseo,
    fakeContext,
    fakeStats,
    "agent-1",
    fakePricer,
  );
  assert.ok(telemetry);
  assert.equal(telemetry.conversationId, convId);
  assert.equal(telemetry.recent.length, 2);
  assert.equal(telemetry.recent.at(-1).tps, 100);
  assert.equal(telemetry.averages.tps, 100); // (500+600)/(5+6) = 100
  assert.equal(telemetry.averages.peakTps, 100);
  assert.equal(telemetry.compactions.count, 1);
  assert.equal(telemetry.time.toolSteps, 1);
  assert.equal(telemetry.time.toolSeconds, 4);
  assert.equal(telemetry.time.modelSeconds, 11);

  const health = await reader.queryModelHealth(fakeStats, { range: "today" });
  assert.equal(health.models.length, 1);
  const row = health.models[0];
  assert.equal(row.requests, 3); // 2 calls + 1 compaction
  assert.equal(row.compactions, 1);
  assert.equal(row.errors, 1);
  assert.equal(row.retries, 1);
  assert.equal(row.tps, 100); // compaction output excluded from TPS!
  assert.equal(row.state, "low-sample");

  const detail = await reader.queryConversationDetail(fakeStats, convId, fakePricer);
  assert.equal(detail.conversationId, convId);
  assert.equal(detail.totals.requests, 3);
  assert.equal(detail.totals.compactions, 1);
  assert.equal(detail.totals.errors, 1);
  assert.equal(detail.totals.retries, 1);
  assert.equal(detail.requests.length, 3);
  assert.deepEqual(detail.requests[1].flags, ["compaction"]);
  assert.deepEqual(detail.requests[2].flags, ["error", "retried", "cache-drop"]);
});

test("speedChart helpers classify cache freshness, speed delta, formatting, and dual chart layout", () => {
  const {
    classifyCacheStatus,
    speedVsAverage,
    formatDurationCompact,
    formatLatencySeconds,
    computeSpeedBounds,
    buildDualChartLayout,
  } = loadSpeedChartHelpers();

  const now = 1_750_000_000_000;
  assert.equal(classifyCacheStatus(now - 30_000, now).tier, "warm");
  assert.equal(classifyCacheStatus(now - 240_000, now).tier, "cooling");
  assert.equal(classifyCacheStatus(now - 400_000, now).tier, "stale");

  assert.equal(speedVsAverage(120, 100).direction, "above");
  assert.equal(speedVsAverage(80, 100).direction, "below");
  assert.equal(speedVsAverage(100.3, 100).direction, "even");
  assert.equal(speedVsAverage(null, 100), null);

  assert.equal(formatDurationCompact(45, "zh-CN"), "45秒");
  assert.equal(formatDurationCompact(125, "en"), "2m 5s");
  assert.equal(formatLatencySeconds(1.26, "zh-CN"), "1.3秒");
  assert.equal(formatLatencySeconds(1.26, "en"), "1.3s");

  const bounds = computeSpeedBounds([40, 80, 120]);
  assert.ok(bounds.min < 40);
  assert.ok(bounds.max > 120);

  const layout = buildDualChartLayout(
    [
      { at: now - 20_000, endAt: now - 15_000, tps: 60, cacheHit: 0.8, firstTokenSeconds: 1.0, output: 300, model: "m" },
      { at: now - 10_000, endAt: now - 5_000, tps: 90, cacheHit: 0.9, firstTokenSeconds: 0.8, output: 450, model: "m" },
      { at: now - 2_000, endAt: now, tps: 75, cacheHit: null, firstTokenSeconds: 0.9, output: 375, model: "m" },
    ],
    240,
    90,
  );
  assert.equal(layout.speedPoints.length, 3);
  assert.equal(layout.speedSegments.length, 2);
  assert.equal(layout.cachePoints.length, 2);
  assert.equal(layout.cacheSegments.length, 1);
  assert.equal(layout.gridYs.length, 3);
});

function writeConversationDb(cliDir, convId, entries, options = {}) {
  const convDir = path.join(cliDir, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
    const insertStep = db.prepare(
      "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)",
    );
    const defaultSec = options.defaultSec ?? Math.floor(Date.now() / 1000) - 60;
    for (const [idx, entry] of entries.entries()) {
      const responseId = entry.skipUsageField ? undefined : (entry.responseId ?? `req-${idx}`);
      insertGen.run(
        idx,
        encodeGenMetadata({
          label: "Fixture",
          modelId: "fixture",
          ...entry,
          responseId,
        }),
      );
      if (!entry.skipStep) {
        insertStep.run(
          idx,
          entry.stepType ?? 1,
          entry.status ?? 3,
          encodeStepMeta({
            createdSec: entry.createdSec ?? defaultSec + idx,
            requestId: responseId,
          }),
          entry.stepPayload ?? null,
        );
      }
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test("queryModelHealth counts error-only and missing-usage conversations identically across groupings without billing leakage or TTFT dilution", async (t) => {
  const now = 1_760_000_000_000;
  const baseSec = Math.floor(now / 1000) - 120;
  const id1 = "11111111-1111-4111-8111-111111111111";
  const id2 = "22222222-2222-4222-8222-222222222222";
  const ok = { input: 12, output: 20, firstTokenSeconds: 1, generationSeconds: 1 };
  const failZeroUsage = { errorText: "failed" };
  const failMissingUsage = { errorText: "failed", skipUsageField: true, skipStep: true };
  const pricer = (_model, input, cached, output) => ({
    cost: (input + cached + output) * 0.001,
    priced: true,
  });

  async function runScenario(entries1, entries2) {
    const cliDir = makeTempDir(t);
    const db1 = writeConversationDb(cliDir, id1, entries1, { defaultSec: baseSec });
    const db2 = writeConversationDb(cliDir, id2, entries2, { defaultSec: baseSec + 30 });
    fs.utimesSync(db1, now / 1000, now / 1000);
    fs.utimesSync(db2, now / 1000, now / 1000);

    const stats = new UsageStatsReader({
      cliDir,
      now: () => now,
      attributionPath: path.join(cliDir, "attr.json"),
    });
    t.after(() => stats.dispose());
    const reader = new TelemetryReader({ cliDir, now: () => now });

    const health = await reader.queryModelHealth(stats, { range: "24h" });
    const records = await stats.allRecords();
    const summary = await stats.querySummary({ range: "24h" }, pricer);
    const cost2 = await stats.conversationCost(id2, pricer);
    return { row: health.models[0], recordsCount: records.length, summary, cost2 };
  }

  const separate = await runScenario(
    Array.from({ length: 20 }, () => ok),
    [failZeroUsage, failZeroUsage],
  );
  const combined = await runScenario(
    Array.from({ length: 19 }, () => ok),
    [ok, failZeroUsage, failZeroUsage],
  );
  const noUsageField = await runScenario(
    Array.from({ length: 20 }, () => ok),
    [failMissingUsage, failMissingUsage],
  );

  for (const [name, result] of [
    ["separate", separate],
    ["combined", combined],
    ["noUsageField", noUsageField],
  ]) {
    assert.ok(result.row, `${name}: expected model health row`);
    assert.equal(result.row.requests, 22, `${name}: requests`);
    assert.equal(result.row.errors, 2, `${name}: errors`);
    assert.equal(result.row.timedRequests, 20, `${name}: untimed failures must not enter TTFT denominator`);
    assert.equal(result.row.firstTokenSeconds, 20, `${name}: firstTokenSeconds`);
    assert.equal(result.row.generationSeconds, 20, `${name}: generationSeconds`);
    assert.equal(result.row.avgFirstTokenSeconds, 1, `${name}: avgFirstTokenSeconds must not be diluted`);
    assert.equal(result.row.tps, 10, `${name}: tps`);
    assert.equal(result.row.input, 240, `${name}: input`);
    assert.equal(result.row.output, 400, `${name}: output`);
    assert.ok(Math.abs(result.row.successRate - 20 / 22) < 1e-12, `${name}: successRate`);
    assert.equal(result.row.state, "errors", `${name}: state`);

    // Billing & usage aggregates must still include only usage-bearing calls.
    assert.equal(result.recordsCount, 20, `${name}: allRecords excludes zero/missing-usage failures`);
    assert.equal(result.summary.totals.requests, 20, `${name}: summary requests excludes zero-usage failures`);
    assert.equal(result.summary.totals.input, 240, `${name}: summary input`);
    assert.equal(result.summary.totals.output, 400, `${name}: summary output`);
  }

  assert.deepEqual(separate.row, combined.row, "regrouping calls across conversations must not change health");
  assert.deepEqual(separate.row, noUsageField.row, "missing usage field must match zero-usage failure health");
  assert.deepEqual(separate.cost2, { cost: null, pricedRequests: 0, unpricedRequests: 0 });
  assert.deepEqual(noUsageField.cost2, { cost: null, pricedRequests: 0, unpricedRequests: 0 });
  assert.deepEqual(combined.cost2, { cost: 0.032, pricedRequests: 1, unpricedRequests: 0 });
});

test("TTFT averages exclude untimed requests across modelHealth, agentTelemetry, and conversationDetail", async (t) => {
  const cliDir = makeTempDir(t);
  const now = 1_760_000_000_000;
  const baseSec = Math.floor(now / 1000) - 60;
  const mixedId = "33333333-3333-4333-8333-333333333333";
  const untimedOnlyId = "44444444-4444-4444-8444-444444444444";

  writeConversationDb(
    cliDir,
    mixedId,
    [
      // 2 timed successes (TTFT = 1s, 3s)
      { input: 100, output: 100, firstTokenSeconds: 1, generationSeconds: 1 },
      { input: 100, output: 100, firstTokenSeconds: 3, generationSeconds: 1 },
      // 1 untimed success (usage present, no timing fields)
      { input: 100, output: 100 },
      // 1 untimed zero-usage failure
      { errorText: "network reset" },
      // 1 timed failure (TTFT = 2s, zero usage)
      { errorText: "stream aborted", firstTokenSeconds: 2 },
    ],
    { defaultSec: baseSec },
  );
  const untimedDb = writeConversationDb(
    cliDir,
    untimedOnlyId,
    [
      { label: "NoTiming", modelId: "no-timing", errorText: "timeout", skipUsageField: true },
      { label: "NoTiming", modelId: "no-timing", errorText: "timeout", skipUsageField: true },
    ],
    { defaultSec: baseSec },
  );
  fs.utimesSync(untimedDb, now / 1000, now / 1000);

  const stats = new UsageStatsReader({
    cliDir,
    now: () => now,
    attributionPath: path.join(cliDir, "attr.json"),
  });
  t.after(() => stats.dispose());
  const reader = new TelemetryReader({ cliDir, now: () => now });
  const pricer = (_model, input, cached, output) => ({
    cost: (input + cached + output) * 0.001,
    priced: true,
  });

  const health = await reader.queryModelHealth(stats, { range: "24h" });
  const mixedRow = health.models.find((m) => m.label === "Fixture");
  const untimedRow = health.models.find((m) => m.label === "NoTiming");
  assert.ok(mixedRow);
  assert.equal(mixedRow.requests, 5);
  assert.equal(mixedRow.errors, 2);
  assert.equal(mixedRow.output, 300, "total output must remain unreduced");
  assert.equal(mixedRow.timedRequests, 3);
  assert.equal(mixedRow.avgFirstTokenSeconds, 2);
  assert.ok(
    Math.abs(mixedRow.tps - 200 / 6) < 1e-12,
    `modelHealth TPS must use only complete-timing calls (200/6), got ${mixedRow.tps}`,
  );

  assert.ok(untimedRow);
  assert.equal(untimedRow.requests, 2);
  assert.equal(untimedRow.errors, 2);
  assert.equal(untimedRow.timedRequests, 0);
  assert.equal(untimedRow.avgFirstTokenSeconds, null);
  assert.equal(untimedRow.tps, null);
  assert.equal(untimedRow.successRate, 0);

  const fakeContext = {
    conversationId: async (_paseo, agentId) => (agentId === "mixed" ? mixedId : untimedOnlyId),
    conversationOf: async (_paseo, agentId) => ({
      conversationId: agentId === "mixed" ? mixedId : untimedOnlyId,
      model: "fixture",
      provider: "antigravity",
    }),
  };
  // Latest call in mixedId is single-sided (TTFT=2s, missing generation): brief TPS must be null.
  const briefs = await reader.readBriefs({}, fakeContext, ["mixed", "untimed"]);
  assert.equal(briefs.mixed.tps, null, "single-sided timing call must report null brief TPS");
  assert.equal(briefs.untimed.tps, null);

  const mixedTelemetry = await reader.readAgentTelemetry({}, fakeContext, stats, "mixed", pricer);
  assert.equal(mixedTelemetry.session.timedRequests, 3);
  assert.equal(mixedTelemetry.session.output, 300);
  assert.equal(mixedTelemetry.averages.firstTokenSeconds, 2);
  assert.ok(Math.abs(mixedTelemetry.averages.tps - 200 / 6) < 1e-12);
  assert.ok(Math.abs(mixedTelemetry.averages.recentTps - 200 / 6) < 1e-12);
  assert.equal(mixedTelemetry.averages.peakTps, 50);
  assert.equal(mixedTelemetry.recent[2].tps, null, "untimed call sample TPS must be null");
  assert.equal(mixedTelemetry.recent[4].tps, null, "single-sided TTFT-only call sample TPS must be null");
  assert.equal(mixedTelemetry.session.pricedRequests, 3);

  const untimedTelemetry = await reader.readAgentTelemetry({}, fakeContext, stats, "untimed", pricer);
  assert.equal(untimedTelemetry.session.timedRequests, 0);
  assert.equal(untimedTelemetry.averages.firstTokenSeconds, null);
  assert.equal(untimedTelemetry.averages.tps, null);
  assert.equal(untimedTelemetry.averages.recentTps, null);
  assert.equal(untimedTelemetry.session.pricedRequests, 0);

  const detail = await reader.queryConversationDetail(stats, mixedId, pricer);
  assert.equal(detail.totals.timedRequests, 3);
  assert.equal(detail.totals.output, 300);
  assert.equal(detail.totals.pricedRequests, 3);
  assert.equal(detail.unpricedRequests, 0, "zero-usage failures must not inflate unpricedRequests");
  assert.equal(detail.requests[2].firstTokenSeconds, null);
  assert.equal(detail.requests[2].generationSeconds, null);
  assert.equal(detail.requests[3].firstTokenSeconds, null);
  assert.equal(detail.requests[3].generationSeconds, null);
  assert.equal(detail.requests[3].cost, null);
  assert.equal(detail.requests[3].priced, false);
  assert.equal(detail.requests[4].firstTokenSeconds, 2);
  assert.equal(detail.requests[4].generationSeconds, null, "missing generation duration must stay null");
  assert.ok(
    Math.abs(computeAggregateTps(detail.requests) - 200 / 6) < 1e-12,
    "insights detail summary TPS must match 200/6 via computeAggregateTps",
  );
  assert.equal(computeTps(detail.requests[4].output, detail.requests[4].firstTokenSeconds, detail.requests[4].generationSeconds), null);

  // Verify resolveConversationCalls directly reuses precomputed generationTimes without re-querying steps.started.
  const cachedMixed = await reader.readConversationFile(mixedId);
  let startedLookups = 0;
  const guardedSteps = {
    started: {
      get() {
        startedLookups += 1;
        return undefined;
      },
    },
    checkpoints: cachedMixed.steps.checkpoints,
  };
  const reusedResolved = resolveConversationCalls(
    cachedMixed.generations,
    guardedSteps,
    cachedMixed.updatedAtMs,
    cachedMixed.generationTimes,
  );
  assert.equal(startedLookups, 0, "resolveConversationCalls must reuse precomputed generationTimes");
  assert.deepEqual(
    reusedResolved.genCalls.map((c) => c.at),
    [...cachedMixed.generationTimes].sort((a, b) => a - b),
  );
});

test("single-sided missing timing and explicit valid-zero duration semantics hold across all TPS/TTFT paths", async (t) => {
  const cliDir = makeTempDir(t);
  const now = 1_760_000_000_000;
  const baseSec = Math.floor(now / 1000) - 60;
  const genOnlyId = "33333333-3333-4333-8333-333333333301";
  const ttftOnlyId = "33333333-3333-4333-8333-333333333302";
  const validZeroId = "33333333-3333-4333-8333-333333333303";
  const doubleZeroId = "33333333-3333-4333-8333-333333333304";

  // 1) Generation duration only (missing TTFT field 11): neither TTFT nor TPS.
  writeConversationDb(
    cliDir,
    genOnlyId,
    [{ label: "GenOnly", modelId: "gen-only", input: 50, output: 200, generationSeconds: 2 }],
    { defaultSec: baseSec },
  );
  // 2) TTFT only (missing generation field 12): counts for TTFT, excluded from TPS.
  writeConversationDb(
    cliDir,
    ttftOnlyId,
    [{ label: "TtftOnly", modelId: "ttft-only", input: 50, output: 200, firstTokenSeconds: 2 }],
    { defaultSec: baseSec },
  );
  // 3) Valid 0s on one side with explicit both fields & positive total time (e.g. 1-token response TTFT=2s, gen=0s; and TTFT=0s, gen=2s).
  writeConversationDb(
    cliDir,
    validZeroId,
    [
      { label: "ValidZero", modelId: "valid-zero", input: 50, output: 100, firstTokenSeconds: 2, explicitGenerationZero: true },
      { label: "ValidZero", modelId: "valid-zero", input: 50, output: 100, explicitFirstTokenZero: true, generationSeconds: 2 },
    ],
    { defaultSec: baseSec },
  );
  // 4) Explicit 0s on both sides (0 + 0 = 0): treated as untimed for both TTFT and TPS.
  writeConversationDb(
    cliDir,
    doubleZeroId,
    [{ label: "DoubleZero", modelId: "double-zero", input: 50, output: 100, explicitFirstTokenZero: true, explicitGenerationZero: true }],
    { defaultSec: baseSec },
  );

  const dbCache = new ConversationDbCache();
  const stats = new UsageStatsReader({ cliDir, now: () => now, attributionPath: path.join(cliDir, "attr.json"), dbCache });
  t.after(() => stats.dispose());
  const reader = new TelemetryReader({ cliDir, now: () => now, dbCache });

  const health = await reader.queryModelHealth(stats, { range: "24h" });
  const byLabel = new Map(health.models.map((m) => [m.label, m]));

  assert.equal(byLabel.get("GenOnly").avgFirstTokenSeconds, null);
  assert.equal(byLabel.get("GenOnly").tps, null);
  assert.equal(byLabel.get("GenOnly").output, 200);

  assert.equal(byLabel.get("TtftOnly").avgFirstTokenSeconds, 2);
  assert.equal(byLabel.get("TtftOnly").tps, null);
  assert.equal(byLabel.get("TtftOnly").output, 200);

  assert.equal(byLabel.get("ValidZero").timedRequests, 2);
  assert.equal(byLabel.get("ValidZero").avgFirstTokenSeconds, 1); // (2 + 0) / 2
  assert.equal(byLabel.get("ValidZero").tps, 50); // (100 + 100) / (2 + 2)

  assert.equal(byLabel.get("DoubleZero").timedRequests, 0);
  assert.equal(byLabel.get("DoubleZero").avgFirstTokenSeconds, null);
  assert.equal(byLabel.get("DoubleZero").tps, null);

  const genDetail = await reader.queryConversationDetail(stats, genOnlyId);
  assert.equal(genDetail.requests[0].firstTokenSeconds, null);
  assert.equal(genDetail.requests[0].generationSeconds, 2);
  assert.equal(computeAggregateTps(genDetail.requests), null);

  const validZeroDetail = await reader.queryConversationDetail(stats, validZeroId);
  assert.equal(validZeroDetail.requests[0].firstTokenSeconds, 2);
  assert.equal(validZeroDetail.requests[0].generationSeconds, 0);
  assert.equal(validZeroDetail.requests[1].firstTokenSeconds, 0);
  assert.equal(validZeroDetail.requests[1].generationSeconds, 2);
  assert.equal(computeAggregateTps(validZeroDetail.requests), 50);

  // Also verify resolveGenerationTimes fallback boundary: first untimed usage -> createdAtMs, first untimed failure -> updatedAtMs.
  const times = resolveGenerationTimes(
    [
      { responseId: null, hasUsage: false },
      { responseId: null, hasUsage: true },
      { responseId: "fail-own", hasUsage: false },
      { responseId: null, hasUsage: true },
    ],
    new Map([["fail-own", 9000]]),
    1000,
    5000,
  );
  assert.deepEqual(times, [5000, 1000, 9000, 1000]);
});

test("queryModelHealth applies time range, account attribution, and main/subagent scope to error-only conversations", async (t) => {
  const cliDir = makeTempDir(t);
  const now = 1_760_000_000_000;
  const recentSec = Math.floor((now - 60_000) / 1000);
  const oldSec = Math.floor((now - 3 * 86_400_000) / 1000);

  const mainA = "55555555-5555-4555-8555-555555555555";
  const subA = "66666666-6666-4666-8666-666666666666";
  const mainB = "77777777-7777-4777-8777-777777777777";
  const oldFailA = "88888888-8888-4888-8888-888888888888";

  const ok = { input: 10, output: 10, firstTokenSeconds: 1, generationSeconds: 1 };
  const fail = { errorText: "upstream 503" };

  writeConversationDb(cliDir, mainA, Array.from({ length: 20 }, () => ok), { defaultSec: recentSec });
  writeConversationDb(cliDir, subA, [fail, fail], { defaultSec: recentSec + 5 });
  writeConversationDb(cliDir, mainB, [fail, fail, fail], { defaultSec: recentSec + 10 });
  writeConversationDb(cliDir, oldFailA, [fail, fail, fail, fail], { defaultSec: oldSec });

  // Mark subA as a subagent of mainA via transcript head.
  const subLogDir = path.join(cliDir, "brain", subA, ".system_generated", "logs");
  fs.mkdirSync(subLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(subLogDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>[Message] sender=${mainA} content=Subtask</SYSTEM_MESSAGE>`,
    }) + "\n",
  );

  const stats = new UsageStatsReader({
    cliDir,
    now: () => now,
    attributionPath: path.join(cliDir, "attr.json"),
  });
  t.after(() => stats.dispose());
  stats.recordConversationAccount(mainA, "acc-a", now - 5 * 86_400_000);
  stats.recordConversationAccount(mainB, "acc-b", now - 5 * 86_400_000);
  stats.recordConversationAccount(oldFailA, "acc-a", now - 5 * 86_400_000);

  const reader = new TelemetryReader({ cliDir, now: () => now });

  const allA24h = (await reader.queryModelHealth(stats, { range: "24h", scope: "all", accountId: "acc-a" })).models[0];
  assert.equal(allA24h.requests, 22);
  assert.equal(allA24h.errors, 2);

  const mainA24h = (await reader.queryModelHealth(stats, { range: "24h", scope: "main", accountId: "acc-a" })).models[0];
  assert.equal(mainA24h.requests, 20);
  assert.equal(mainA24h.errors, 0);

  const subA24h = (await reader.queryModelHealth(stats, { range: "24h", scope: "subagent", accountId: "acc-a" })).models[0];
  assert.equal(subA24h.requests, 2);
  assert.equal(subA24h.errors, 2);
  assert.equal(subA24h.avgFirstTokenSeconds, null);

  const allB24h = (await reader.queryModelHealth(stats, { range: "24h", scope: "all", accountId: "acc-b" })).models[0];
  assert.equal(allB24h.requests, 3);
  assert.equal(allB24h.errors, 3);

  const allA7d = (await reader.queryModelHealth(stats, { range: "7d", scope: "all", accountId: "acc-a" })).models[0];
  assert.equal(allA7d.requests, 26);
  assert.equal(allA7d.errors, 6);
});

test("shared conversation DB cache halves cold SQLite reads, serves hot reads with 0 queries, avoids step_payload retention, and invalidates on WAL writes", async (t) => {
  const cliDir = makeTempDir(t);
  let clock = 1_760_000_000_000;
  const baseSec = Math.floor(clock / 1000) - 60;
  const id1 = "99999999-9999-4999-8999-999999999991";
  const id2 = "99999999-9999-4999-8999-999999999992";

  const largePayload = Buffer.alloc(64 * 1024, 0x41);
  writeConversationDb(
    cliDir,
    id1,
    [{ input: 100, output: 50, firstTokenSeconds: 1, generationSeconds: 1, stepPayload: largePayload }],
    { defaultSec: baseSec },
  );
  const db2Path = writeConversationDb(
    cliDir,
    id2,
    [
      { input: 80, output: 40, firstTokenSeconds: 1, generationSeconds: 1, stepPayload: largePayload },
      { errorText: "initial failure" },
    ],
    { defaultSec: baseSec + 10 },
  );

  t.mock.method(Date, "now", () => clock);
  const tableReads = [];
  const origPrepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (/\bFROM\s+(gen_metadata|steps)\b/i.test(sql)) tableReads.push(sql);
    return origPrepare.call(this, sql);
  });

  const dbCache = new ConversationDbCache();
  const stats = new UsageStatsReader({
    cliDir,
    now: () => clock,
    attributionPath: path.join(cliDir, "attr.json"),
    dbCache,
  });
  t.after(() => stats.dispose());
  const reader = new TelemetryReader({ cliDir, now: () => clock, dbCache });

  // Reading one conversation directly via TelemetryReader warms the shared cache before stats scans.
  const prewarmed = await reader.readConversationFile(id1);
  assert.ok(prewarmed);
  assert.equal(tableReads.length, 2, "single conversation read issues 1 gen_metadata + 1 steps query");

  // Cold health query across 2 DBs only reads the uncached id2 (total 4 table reads across both DBs, not 8).
  const cold = await reader.queryModelHealth(stats, { range: "24h" });
  assert.equal(cold.models[0].requests, 3);
  assert.equal(cold.models[0].errors, 1);
  assert.equal(tableReads.length, 4, `expected 4 total cold table reads for 2 DBs, got ${tableReads.length}`);
  const stepSqls = tableReads.filter((sql) => /\bFROM\s+steps\b/i.test(sql));
  assert.equal(stepSqls.length, 2);
  for (const sql of stepSqls) {
    assert.match(sql, /CASE\s+WHEN\s+step_type\s*=\s*23/i, "non-checkpoint step_payload must be filtered in SQL");
  }

  // Subsequent reads across both readers must be 0-query cache hits and retain no raw binary/payload buffers.
  const assertNoRetainedPayload = (root) => {
    const visited = new Set();
    const visit = (value, trail) => {
      if (value === null || value === undefined) return;
      if (typeof value === "string") {
        assert.ok(value.length < 16 * 1024, `unexpected large string retained at ${trail}: len=${value.length}`);
        return;
      }
      if (typeof value !== "object") return;
      assert.equal(Buffer.isBuffer(value), false, `Buffer retained at ${trail}`);
      assert.equal(value instanceof Uint8Array, false, `Uint8Array retained at ${trail}`);
      assert.equal(ArrayBuffer.isView(value), false, `ArrayBufferView retained at ${trail}`);
      assert.equal(value instanceof ArrayBuffer, false, `ArrayBuffer retained at ${trail}`);
      if (visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) visit(value[i], `${trail}[${i}]`);
      } else if (value instanceof Map) {
        for (const [k, v] of value.entries()) {
          visit(k, `${trail}.key`);
          visit(v, `${trail}.get(${String(k)})`);
        }
      } else if (value instanceof Set) {
        for (const item of value.values()) visit(item, `${trail}.set`);
      } else {
        for (const [k, v] of Object.entries(value)) visit(v, `${trail}.${k}`);
      }
    };
    visit(root, "cachedFile");
  };
  const cachedFile = await reader.readConversationFile(id2);
  assert.ok(cachedFile);
  assertNoRetainedPayload(cachedFile);
  assert.equal((await stats.allRecords()).length, 2);
  await reader.queryConversationDetail(stats, id1);
  await reader.queryModelHealth(stats, { range: "24h" });
  assert.equal(tableReads.length, 4, "hot reads across stats and telemetry must perform 0 additional SQLite queries");

  // Mutate only id2 inside an uncheckpointed WAL and advance past the 5s snapshot TTL.
  const writer = new DatabaseSync(db2Path);
  try {
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      2,
      encodeGenMetadata({
        responseId: "req-wal",
        label: "Fixture",
        modelId: "fixture",
        errorText: "wal failure",
      }),
    );
    writer.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 1, 3, ?, NULL)").run(
      2,
      encodeStepMeta({ createdSec: baseSec + 20, requestId: "req-wal" }),
    );
    assert.ok(fs.statSync(`${db2Path}-wal`).size > 0, "expected active WAL sidecar");

    clock += 6_000;
    const afterWal = await reader.queryModelHealth(stats, { range: "24h" });
    assert.equal(afterWal.models[0].requests, 4);
    assert.equal(afterWal.models[0].errors, 2);
    assert.equal(tableReads.length, 6, "WAL write must invalidate only the mutated DB (2 reads)");

    // Checkpoint & close WAL, then verify signature updates cleanly without losing the WAL record.
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    writer.close();
  }

  clock += 6_000;
  const afterCheckpoint = await reader.queryModelHealth(stats, { range: "24h" });
  assert.equal(afterCheckpoint.models[0].requests, 4);
  assert.equal(afterCheckpoint.models[0].errors, 2);
});

test("queryModelHealth prunes out-of-window history in O(1) and avoids per-conversation sorting on hot reads without checkpoints", async (t) => {
  const cliDir = makeTempDir(t);
  const now = 1_760_000_000_000;
  const recentSec = Math.floor((now - 60_000) / 1000);
  const oldSec = Math.floor((now - 15 * 86_400_000) / 1000);
  const fiveDaysAgoSec = Math.floor((now - 5 * 86_400_000) / 1000);

  // 30 historical conversations completely outside 24h window.
  for (let i = 0; i < 30; i += 1) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`;
    writeConversationDb(
      cliDir,
      id,
      [
        { input: 10, output: 10, firstTokenSeconds: 1, generationSeconds: 1 },
        { errorText: "old failure" },
      ],
      { defaultSec: oldSec + i * 10 },
    );
  }

  // 1 empty conversation (tables exist, zero rows).
  const emptyId = "bbbbbbbb-bbbb-4bbb-8bbb-000000000000";
  writeConversationDb(cliDir, emptyId, [], { defaultSec: recentSec });

  // 1 straddling conversation without checkpoints (1 old call + 1 recent call + 1 recent error).
  const straddleId = "cccccccc-cccc-4ccc-8ccc-000000000001";
  const straddleUniqueReqId = "straddle-recent-unique";
  writeConversationDb(
    cliDir,
    straddleId,
    [
      { input: 100, output: 100, firstTokenSeconds: 2, generationSeconds: 2, createdSec: fiveDaysAgoSec },
      {
        responseId: straddleUniqueReqId,
        input: 20,
        output: 40,
        firstTokenSeconds: 1,
        generationSeconds: 1,
        createdSec: recentSec,
      },
      { errorText: "recent failure", createdSec: recentSec + 5 },
    ],
    { defaultSec: recentSec },
  );

  // 1 recent conversation WITH a usage-bearing compaction checkpoint.
  const compactId = "dddddddd-dddd-4ddd-8ddd-000000000002";
  const compactDbPath = writeConversationDb(
    cliDir,
    compactId,
    [{ input: 30, output: 60, firstTokenSeconds: 1, generationSeconds: 1, createdSec: recentSec + 10 }],
    { defaultSec: recentSec + 10 },
  );
  const compactDb = new DatabaseSync(compactDbPath);
  try {
    compactDb
      .prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 23, 5, ?, ?)")
      .run(
        1,
        encodeStepMeta({ createdSec: recentSec + 15, input: 500, cached: 0, output: 25 }),
        encodeCheckpointPayload("Compacted"),
      );
  } finally {
    compactDb.close();
  }

  const dbCache = new ConversationDbCache();
  const stats = new UsageStatsReader({
    cliDir,
    now: () => now,
    attributionPath: path.join(cliDir, "attr.json"),
    dbCache,
  });
  t.after(() => stats.dispose());
  const reader = new TelemetryReader({ cliDir, now: () => now, dbCache });

  // Warm snapshot once.
  const warmSnap = await stats.telemetrySnapshot();

  // Guard 1: verify out-of-window historical conversations are pruned before touching `.generations`.
  let oldGenReads = 0;
  const restored = [];
  for (const conv of warmSnap.conversations) {
    if (!conv.conversationId.startsWith("aaaaaaaa-aaaa-4aaa-8aaa-")) continue;
    const origDesc = Object.getOwnPropertyDescriptor(conv.snapshot, "generations");
    restored.push([conv.snapshot, origDesc]);
    Object.defineProperty(conv.snapshot, "generations", {
      configurable: true,
      enumerable: true,
      get() {
        oldGenReads += 1;
        throw new Error(`pruned conversation ${conv.conversationId} generations should not be accessed in 24h query`);
      },
    });
  }

  // Guard 2: verify non-compaction conversation calls are never sorted during hot health queries.
  let straddleSortCalls = 0;
  const origSort = Array.prototype.sort;
  Array.prototype.sort = function (...args) {
    if (this.some((item) => item && typeof item === "object" && item.responseId === straddleUniqueReqId)) {
      straddleSortCalls += 1;
    }
    return origSort.apply(this, args);
  };
  try {
    const h24 = (await reader.queryModelHealth(stats, { range: "24h" })).models[0];
    assert.equal(h24.requests, 4, "straddle recent call + straddle error + compact call + compaction");
    assert.equal(h24.errors, 1);
    assert.equal(h24.compactions, 1);
    assert.equal(h24.compactionOutput, 25);
    assert.equal(h24.timedRequests, 2);
    assert.equal(h24.avgFirstTokenSeconds, 1);
    assert.equal(oldGenReads, 0, "30 out-of-window historical conversations must be pruned before reading generations");
    assert.equal(straddleSortCalls, 0, "in-window conversation without checkpoints must not be sorted");

    // Restore historical `.generations` descriptors before verifying the 30d window includes them.
    for (const [target, desc] of restored) Object.defineProperty(target, "generations", desc);
    restored.length = 0;

    const h30d = (await reader.queryModelHealth(stats, { range: "30d" })).models[0];
    assert.equal(h30d.requests, 65, "30*2 historical + 3 straddle + 2 compact");
    assert.equal(h30d.errors, 31, "30 old + 1 recent");
    assert.equal(h30d.compactions, 1);
    assert.equal(h30d.timedRequests, 33, "30 old + 2 straddle + 1 compact");
    assert.equal(straddleSortCalls, 0, "30d window must still avoid sorting non-compaction conversations");
  } finally {
    Array.prototype.sort = origSort;
    for (const [target, desc] of restored) Object.defineProperty(target, "generations", desc);
  }
});

test("readBriefs diagnoses a cold-read corrupt conversation once via shared cache before any stats query", async (t) => {
  const cliDir = makeTempDir(t);
  const now = 1_760_000_000_000;
  const baseSec = Math.floor(now / 1000) - 30;
  const convId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
  const dbPath = writeConversationDb(
    cliDir,
    convId,
    [{ input: 40, cached: 60, output: 100, firstTokenSeconds: 1, generationSeconds: 1 }],
    { defaultSec: baseSec },
  );
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, "corrupt-non-blob");
  db.close();

  const diagnosed = [];
  const dbCache = new ConversationDbCache({
    onError: (file, error) => diagnosed.push([path.basename(file), String(error)]),
  });
  const stats = new UsageStatsReader({ cliDir, now: () => now, attributionPath: path.join(cliDir, "attr.json"), dbCache });
  t.after(() => stats.dispose());
  const reader = new TelemetryReader({ cliDir, now: () => now, dbCache });

  const briefs = await reader.readBriefs({}, { conversationId: async () => convId }, ["agent-brief-first"]);
  assert.equal(briefs["agent-brief-first"]?.tps, 50);
  assert.equal(diagnosed.length, 1, "readBriefs cold-reading a corrupt DB first must still emit one diagnostic");
  assert.match(diagnosed[0][1], /Invalid generation data/);

  assert.equal((await stats.allRecords()).length, 1);
  assert.equal(diagnosed.length, 1, "subsequent stats read on the same signature must reuse cache without re-diagnosing");
});
