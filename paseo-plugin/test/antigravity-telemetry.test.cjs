require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");

const {
  TelemetryReader,
  classifyModelHealthState,
  computeRequestFlags,
  computeTps,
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
    ...(firstTokenSeconds > 0 ? [pbBytes(11, pbDuration(firstTokenSeconds))] : []),
    ...(generationSeconds > 0 ? [pbBytes(12, pbDuration(generationSeconds))] : []),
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
