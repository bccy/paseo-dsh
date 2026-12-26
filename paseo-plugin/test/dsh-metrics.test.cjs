require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { ProviderEventSchema, PROVIDER_CAPABILITIES } = require("@getpaseo/plugin/server/provider");
const { createDshProvider } = require("../server/provider.ts");
const { LOCALE, metricsLabels } = require("../server/locale.ts");
const {
  buildSessionMetrics,
  computeCacheHitPercent,
  DshTurnMeter,
  formatMetricDuration,
  formatMetricRate,
  formatMetricTokens,
  formatTokenPair,
  mergeTimeIntervals,
} = require("../server/metrics.ts");

function metricMap(metrics) {
  return Object.fromEntries((metrics ?? []).map((m) => [m.label, m]));
}

test("dsh metrics formatters mirror Paseo built-in provider conventions", () => {
  assert.equal(formatMetricDuration(-1), null);
  assert.equal(formatMetricDuration(0), "0.0s");
  assert.equal(formatMetricDuration(25), "<0.1s");
  assert.equal(formatMetricDuration(1_240), "1.2s");
  assert.equal(formatMetricDuration(132_000), "2m 12s");

  assert.equal(formatMetricTokens(0), "0");
  assert.equal(formatMetricTokens(999), "999");
  assert.equal(formatMetricTokens(1_250), "1.3K");
  assert.equal(formatMetricTokens(1_450_000), "1.5M");
  assert.equal(formatTokenPair(1_200, 450), "1.2K ↑ · 450 ↓");

  assert.equal(formatMetricRate(42.4), "~42 tok/s");
  assert.equal(formatMetricRate(3_500), null);
  assert.equal(formatMetricRate(0), null);

  assert.equal(computeCacheHitPercent({ input: 200, cacheRead: 800, cacheWrite: 0 }), 80);
  assert.equal(computeCacheHitPercent({ input: 0, cacheRead: 0, cacheWrite: 0 }), null);

  assert.deepEqual(
    mergeTimeIntervals([
      [100, 300],
      [200, 500],
      [600, 750],
    ]),
    [
      [100, 500],
      [600, 750],
    ],
  );
});

test("DshTurnMeter only reports Tokens and Cache for fully measured turns", () => {
  const known = { input: 100, output: 25, cacheRead: 900, cacheWrite: 0 };
  const meter = new DshTurnMeter();
  for (const pair of [[known, null], [null, known], [null, null], [known, known]]) {
    meter.begin(1000);
    for (const tokens of pair) {
      meter.recordStep({ tokens, model: null, modelMs: 500, ttftMs: 100, decodeMs: 400 });
    }
    const metrics = metricMap(meter.finish(2000, null, "en"));
    assert.equal(metrics.Steps.value, "2");
    assert.equal(metrics.Tokens?.value, pair.includes(null) ? undefined : "200 ↑ · 50 ↓");
    assert.equal(metrics.Cache?.value, pair.includes(null) ? undefined : "90%");
  }
});

test("DshTurnMeter merges overlapping tool intervals, omits unmeasured timing, and formats single vs multi-step TTFT", () => {
  const meter = new DshTurnMeter();
  meter.begin(1_000);
  meter.recordStep({
    model: "fixture-model",
    tokens: { input: 500, output: 100, cacheRead: 1_500, cacheWrite: 0 },
    modelMs: 1_500,
    ttftMs: 200,
    decodeMs: 1_000,
  });
  meter.toolStarted("c1", 2_500);
  meter.toolStarted("c2", 2_700);
  meter.toolEnded("c1", 3_500);
  meter.toolEnded("c2", 3_800);
  meter.recordStep({
    model: "fixture-model",
    tokens: { input: 300, output: 200, cacheRead: 1_700, cacheWrite: 0 },
    modelMs: 2_000,
    ttftMs: 400,
    decodeMs: 1_500,
  });

  const metrics = metricMap(meter.finish(6_000, "fallback-model", "en"));
  assert.equal(metrics.Model.value, "fixture-model");
  assert.equal(metrics.Speed.value, "~120 tok/s");
  assert.equal(metrics.Elapsed.value, "5.0s");
  assert.equal(metrics["Model time"].value, "3.5s");
  // Overlapping [2500,3500] and [2700,3800] merge to 1300ms (1.3s), not 2100ms.
  assert.equal(metrics["Tool time"].value, "1.3s");
  assert.equal(metrics["Average TTFT"].value, "0.3s");
  assert.equal(metrics.Steps.value, "2");
  assert.equal(metrics["Tool calls"].value, "2");
  assert.equal(metrics.Tokens.value, "800 ↑ · 300 ↓");
  assert.equal(metrics.Cache.value, "80%");
  assert.equal(metrics.Cache.tone, "ok");

  // Chinese locale keeps Model/Tokens intact (avoiding host duplicate Model row) and localizes the rest.
  const zhMeter = new DshTurnMeter();
  zhMeter.begin(1_000);
  zhMeter.recordStep({
    model: "deepseek-flash",
    tokens: { input: 72, output: 77, cacheRead: 1_000, cacheWrite: 0 },
    modelMs: 1_700,
    ttftMs: 1_500,
    decodeMs: 200,
  });
  const zhMetrics = metricMap(zhMeter.finish(3_900, "deepseek-flash", "zh-CN"));
  assert.equal(zhMetrics.Model.value, "deepseek-flash");
  assert.equal(zhMetrics["速度"].value, "~385 tok/s");
  assert.equal(zhMetrics["总耗时"].value, "2.9s");
  assert.equal(zhMetrics["模型耗时"].value, "1.7s");
  assert.equal(zhMetrics["首字延迟"].value, "1.5s");
  assert.equal(zhMetrics.Tokens.value, "72 ↑ · 77 ↓");
  assert.equal(zhMetrics["缓存命中"].value, "93%");
  assert.equal(zhMetrics["缓存命中"].tone, "ok");

  // Single-step replay with no live TTFT/modelMs and no fallback model.
  const replay = new DshTurnMeter();
  replay.begin(10_000);
  replay.recordStep({
    model: null,
    tokens: { input: 400, output: 80, cacheRead: 100, cacheWrite: 0 },
    modelMs: null,
    ttftMs: null,
    decodeMs: 1_000,
  });
  const replayed = metricMap(replay.finish(12_000, null, "en"));
  assert.equal(replayed.Model, undefined);
  assert.equal(replayed["Model time"], undefined);
  assert.equal(replayed.TTFT, undefined);
  assert.equal(replayed.Steps, undefined);
  assert.equal(replayed.Speed.value, "~80 tok/s");
  assert.equal(replayed.Elapsed.value, "2.0s");
  assert.equal(replayed.Tokens.value, "400 ↑ · 80 ↓");
  assert.equal(replayed.Cache.value, "20%");
  assert.equal(replayed.Cache.tone, undefined);

  const sessionMetrics = metricMap(
    buildSessionMetrics(
      { input: 1_200, output: 450, cache: 3_000, cacheWrite: 0, turns: 2, steps: 3 },
      { input: 300, output: 200, cacheRead: 1_700, cacheWrite: 0 },
      "en",
    ),
  );
  assert.equal(sessionMetrics.Tokens.value, "1.2K ↑ · 450 ↓");
  assert.equal(sessionMetrics["Cache (last reply)"].value, "85%");
  assert.equal(sessionMetrics["Cache (last reply)"].tone, "ok");
  assert.equal(sessionMetrics.Turns.value, "2");
  assert.equal(sessionMetrics.Steps.value, "3");

  const zhSession = metricMap(
    buildSessionMetrics(
      { input: 1_200, output: 450, cache: 3_000, cacheWrite: 0, turns: 2, steps: 3 },
      { input: 300, output: 200, cacheRead: 1_700, cacheWrite: 0 },
      "zh-CN",
    ),
  );
  assert.equal(zhSession.Tokens.value, "1.2K ↑ · 450 ↓");
  assert.equal(zhSession["缓存命中（上次回复）"].value, "85%");
  assert.equal(zhSession["缓存命中（上次回复）"].tone, "ok");
  assert.equal(zhSession["轮数"].value, "2");
  assert.equal(zhSession["步数"].value, "3");
});

async function waitForEvent(events, predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}; saw: ${events.map((e) => `${e.type}${e.state ? ":" + e.state : ""}`).join(", ")}`);
}

async function withFakeDsh(t, { capabilities, historyEvents = [] }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-metrics-")));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "profiles", "paseo"), { recursive: true });
  const cli = path.join(dir, "fake-dsh.cjs");
  const historyJson = JSON.stringify(historyEvents);
  fs.writeFileSync(
    cli,
    `#!${process.execPath}
if (process.argv.includes("--version")) {
  process.stdout.write("0.2.2-fixture\\n");
  process.exit(0);
}
const HISTORY = ${historyJson};
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (!r.method) return;
  let result = {};
  if (r.method === "session/create") {
    result = { sessionId: "dsh-live-1" };
  } else if (r.method === "session/resume") {
    result = { sessionId: r.params?.sessionId ?? "dsh-hist-1" };
  } else if (r.method === "paseo/config/set") {
    result = { provider: "fixture", model: "fixture-model", reasoningEffort: r.params?.reasoningEffort ?? null };
  } else if (r.method === "paseo/catalog") {
    result = {
      providers: [{ id: "fixture", name: "Fixture" }],
      models: [{ provider: "fixture", id: "fixture-model", name: "Fixture Model" }],
      defaultProvider: "fixture",
      defaultModel: "fixture-model",
    };
  } else if (r.method === "paseo/commands") {
    result = { available: true, commands: [] };
  } else if (r.method === "paseo/permission/get" || r.method === "paseo/presets") {
    result = { available: false };
  } else if (r.method === "paseo/settings/list") {
    result = { available: false, items: [] };
  } else if (r.method === "paseo/history") {
    result = { events: HISTORY };
  } else if (r.method === "session/prompt") {
    const sid = r.params?.sessionId ?? "dsh-live-1";
    const t0 = Date.now();
    send({ jsonrpc: "2.0", id: r.id, result: { accepted: true } });
    send({ jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "running" } });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: {
        sessionId: sid,
        event: {
          type: "paseo/assistant-delta",
          data: { turn: 1, step: 1, startedAt: t0, firstTextAt: t0 + 120, text: "Checking..." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: {
        sessionId: sid,
        event: {
          type: "assistant/message",
          time: t0 + 1_120,
          data: {
            turn: 1,
            step: 1,
            usage: { inputTokens: 300, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 100 },
            message: { content: [{ type: "text", text: "Checking..." }] },
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: { sessionId: sid, event: { type: "tool/call", time: t0 + 1_150, data: { callId: "tool-1", name: "read" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: { sessionId: sid, event: { type: "tool/result", time: t0 + 1_250, data: { toolCallId: "tool-1", output: "ok" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: {
        sessionId: sid,
        event: {
          type: "paseo/assistant-delta",
          data: { turn: 1, step: 2, startedAt: t0 + 1_300, firstTextAt: t0 + 1_500, text: "Done" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: {
        sessionId: sid,
        event: {
          type: "assistant/message",
          time: t0 + 2_500,
          data: {
            turn: 1,
            step: 2,
            usage: { inputTokens: 200, cacheReadTokens: 1_800, cacheWriteTokens: 0, outputTokens: 200 },
            message: { content: [{ type: "text", text: "Done" }] },
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: { sessionId: sid, event: { type: "turn/end", time: t0 + 2_520, data: { turn: 1, reason: { kind: "completed" } } } },
    });
    send({ jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } });
    return;
  }
  send({ jsonrpc: "2.0", id: r.id, result });
  if (r.method === "shutdown") process.exit(0);
});
`,
  );
  fs.chmodSync(cli, 0o755);

  const prev = {
    DSH_BINARY: process.env.DSH_BINARY,
    DSH_HOME: process.env.DSH_HOME,
    DSH_PASEO_PROFILE: process.env.DSH_PASEO_PROFILE,
  };
  process.env.DSH_BINARY = cli;
  process.env.DSH_HOME = home;
  delete process.env.DSH_PASEO_PROFILE;

  const events = [];
  const conn = await createDshProvider().connect({
    versions: [1],
    capabilities,
  });
  conn.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  t.after(async () => {
    await conn.close().catch(() => {});
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  return { conn, events, dir };
}

test("dsh provider negotiates session.metrics and emits valid live turn and session metrics", async (t) => {
  assert.ok(PROVIDER_CAPABILITIES.includes("session.metrics"));
  const { conn, events, dir } = await withFakeDsh(t, {
    capabilities: [...PROVIDER_CAPABILITIES],
  });
  assert.ok(conn.capabilities.includes("session.metrics"));

  await conn.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "root",
    history: "skip",
    config: { cwd: dir, env: {}, persist: true, settings: {} },
  });
  await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root", "session.ready");

  await conn.send({
    type: "session.prompt",
    sessionId: "root",
    prompt: {
      clientMessageId: "msg-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    },
  });

  const completedTurn = await waitForEvent(
    events,
    (e) => e.type === "session.turn" && e.sessionId === "root" && e.state === "completed",
    "session.turn:completed",
  );
  assert.ok(Array.isArray(completedTurn.metrics), "completed turn should carry native metrics");
  const L = metricsLabels(LOCALE);
  const turnMap = metricMap(completedTurn.metrics);
  assert.equal(turnMap[L.model].value, "fixture-model");
  assert.equal(turnMap[L.speed].value, "~150 tok/s");
  assert.equal(turnMap[L.modelTime].value, "2.3s");
  assert.equal(turnMap[L.averageTtft].value, "0.2s");
  assert.equal(turnMap[L.steps].value, "2");
  assert.equal(turnMap[L.toolCalls].value, "1");
  assert.equal(turnMap[L.tokens].value, "500 ↑ · 300 ↓");
  assert.equal(turnMap[L.cache].value, "84%");
  assert.equal(turnMap[L.cache].tone, "ok");

  const sessionMetricsEvents = events.filter((e) => e.type === "session.metrics");
  assert.ok(sessionMetricsEvents.length >= 1, "expected session.metrics emission");
  const latestSession = metricMap(sessionMetricsEvents.at(-1).metrics);
  assert.equal(latestSession[L.tokens].value, "500 ↑ · 300 ↓");
  assert.equal(latestSession[L.cacheLastReply].value, "90%");
  assert.equal(latestSession[L.cacheLastReply].tone, "ok");
  assert.equal(latestSession[L.turns].value, "1");
  assert.equal(latestSession[L.steps].value, "2");
});

test("dsh provider replays turn metrics for completed historical turns and emits session.metrics once", async (t) => {
  const historyEvents = [
    { type: "turn/start", seq: 1, time: 10_000, data: { turn: 1 } },
    {
      type: "user/message",
      seq: 2,
      time: 10_010,
      data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "hello" }] },
    },
    {
      type: "assistant/message",
      seq: 3,
      time: 12_000,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 1_000, cacheReadTokens: 3_000, cacheWriteTokens: 0, outputTokens: 200 },
        stream: [{ type: "chunk", time: 11_000, chunk: { type: "text-delta", text: "hi" } }],
        message: { content: [{ type: "text", text: "hi" }] },
      },
    },
    { type: "tool/call", seq: 4, time: 12_100, data: { callId: "t1", name: "read" } },
    { type: "tool/result", seq: 5, time: 12_700, data: { toolCallId: "t1", output: "ok" } },
    {
      type: "assistant/message",
      seq: 6,
      time: 14_000,
      data: {
        turn: 1,
        step: 2,
        usage: { inputTokens: 500, cacheReadTokens: 4_500, cacheWriteTokens: 0, outputTokens: 100 },
        stream: [{ type: "chunk", time: 13_000, chunk: { type: "text-delta", text: "done" } }],
        message: { content: [{ type: "text", text: "done" }] },
      },
    },
    { type: "turn/end", seq: 7, time: 14_200, data: { turn: 1, reason: { kind: "completed" } } },
    // Second turn was canceled: must not carry turn metrics.
    { type: "turn/start", seq: 8, time: 20_000, data: { turn: 2 } },
    {
      type: "user/message",
      seq: 9,
      time: 20_010,
      data: { id: "u2", source: { kind: "user" }, content: [{ type: "text", text: "stop me" }] },
    },
    { type: "turn/end", seq: 10, time: 21_000, data: { turn: 2, reason: { kind: "aborted" } } },
  ];

  const { conn, events, dir } = await withFakeDsh(t, {
    capabilities: [...PROVIDER_CAPABILITIES],
    historyEvents,
  });
  await conn.send({
    type: "session.open",
    requestId: "open-replay",
    sessionId: "root",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "dsh-hist-1" } },
    config: { cwd: dir, env: {}, persist: true, settings: {} },
  });
  await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root", "session.ready");

  const turns = events.filter((e) => e.type === "session.turn");
  const completed = turns.find((e) => e.state === "completed");
  const canceled = turns.find((e) => e.state === "canceled");
  assert.ok(completed);
  assert.ok(canceled);
  assert.equal(canceled.metrics, undefined);

  const L = metricsLabels(LOCALE);
  const map = metricMap(completed.metrics);
  assert.equal(map[L.model], undefined, "replayed turn without recorded model must not guess current model");
  assert.equal(map[L.elapsed].value, "4.2s");
  assert.equal(map[L.speed].value, "~150 tok/s");
  assert.equal(map[L.toolTime].value, "0.6s");
  assert.equal(map[L.steps].value, "2");
  assert.equal(map[L.toolCalls].value, "1");
  assert.equal(map[L.tokens].value, "1.5K ↑ · 300 ↓");
  assert.equal(map[L.cache].value, "83%");
  assert.equal(map[L.cache].tone, "ok");

  const sessionMetricsEvents = events.filter((e) => e.type === "session.metrics");
  assert.equal(sessionMetricsEvents.length, 1, "replay should publish session.metrics once after folding history");
  const sMap = metricMap(sessionMetricsEvents[0].metrics);
  assert.equal(sMap[L.tokens].value, "1.5K ↑ · 300 ↓");
  assert.equal(sMap[L.cacheLastReply].value, "90%");
});

test("dsh provider omits session.metrics and turn metrics when host did not negotiate session.metrics", async (t) => {
  const { conn, events, dir } = await withFakeDsh(t, {
    capabilities: ["prompt.message", "session.configure", "session.persistence"],
  });
  assert.equal(conn.capabilities.includes("session.metrics"), false);

  await conn.send({
    type: "session.open",
    requestId: "open-legacy",
    sessionId: "root",
    history: "skip",
    config: { cwd: dir, env: {}, persist: true, settings: {} },
  });
  await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root", "session.ready");

  await conn.send({
    type: "session.prompt",
    sessionId: "root",
    prompt: {
      clientMessageId: "msg-legacy",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    },
  });

  const completedTurn = await waitForEvent(
    events,
    (e) => e.type === "session.turn" && e.sessionId === "root" && e.state === "completed",
    "session.turn:completed",
  );
  assert.equal(completedTurn.metrics, undefined);
  assert.equal(
    events.some((e) => e.type === "session.metrics"),
    false,
    "must never emit session.metrics when capability was not negotiated",
  );
});

test("DshTurnMeter accumulates retried attempts without duplicating step counts and replaces same-step updates", () => {
  const meter = new DshTurnMeter();

  // Retried step: attempt (100/8/12) + llm/retry-started + final (40/10) -> 1 step, 140 in / 18 out.
  meter.begin(1_000);
  meter.recordAttempt({ turn: 1, step: 1 }, { input: 100, output: 8, cacheRead: 12, cacheWrite: 0 });
  meter.recordRetryStarted({ turn: 1, step: 1 });
  meter.recordStep({
    turn: 1,
    step: 1,
    model: "fixture-model",
    tokens: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 },
    modelMs: 500,
    ttftMs: 100,
    decodeMs: 200,
  });
  const retried = metricMap(meter.finish(2_000, null, "en"));
  assert.equal(retried.Steps, undefined);
  assert.equal(retried.Tokens.value, "140 ↑ · 18 ↓");

  // Same-step replacement without llm/retry-started: attempt (100/8/12) replaced by final (40/10),
  // and duplicate step record does not double-count Steps or Tokens.
  meter.begin(3_000);
  meter.recordAttempt({ turn: 1, step: 1 }, { input: 100, output: 8, cacheRead: 12, cacheWrite: 0 });
  meter.recordStep({
    turn: 1,
    step: 1,
    model: "fixture-model",
    tokens: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 },
    modelMs: 400,
    ttftMs: 100,
    decodeMs: 200,
  });
  meter.recordStep({
    turn: 1,
    step: 1,
    model: "fixture-model",
    tokens: { input: 45, output: 12, cacheRead: 0, cacheWrite: 0 },
    modelMs: 420,
    ttftMs: 100,
    decodeMs: 200,
  });
  const replaced = metricMap(meter.finish(4_000, null, "en"));
  assert.equal(replaced.Steps, undefined);
  assert.equal(replaced.Tokens.value, "45 ↑ · 12 ↓");

  // DSH token-meter v3 (0.4.0-rc.1+): an assistant/attempt whose stream reached
  // a `finish` chunk closes the replacement slot even without llm/retry-started.
  meter.begin(5_000);
  meter.recordAttempt(
    {
      turn: 1,
      step: 1,
      stream: [{ type: "chunk", chunk: { type: "finish" } }],
    },
    { input: 60, output: 5, cacheRead: 0, cacheWrite: 0 },
  );
  meter.recordStep({
    turn: 1,
    step: 1,
    model: "fixture-model",
    tokens: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 },
    modelMs: 300,
    ttftMs: 100,
    decodeMs: 150,
  });
  const finishedAttempt = metricMap(meter.finish(6_000, null, "en"));
  assert.equal(finishedAttempt.Tokens.value, "100 ↑ · 15 ↓");
});
