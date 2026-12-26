require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { test } = require("node:test");

const {
  DAILY_HISTORY_DAYS,
  UNPRICED_PRICER,
  convertUsageCurrency,
  deriveUsageMetrics,
  normalizeUsagePricingKey,
  usageDailyRpc,
  usageDailySchema,
  usageStatsInputSchema,
  usageStatsRpc,
  usageStatsSchema,
} = require("../shared/usage.ts");
const {
  UsageStatsEngine,
  buildCalendarBins,
  localDayKey,
  parseSessionJsonl,
  registerUsageStatsRpc,
  usageCachePath,
} = require("../server/usage-stats.ts");

function makeTempDir(prefix = "paseo-usage-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function encodeZstd(text) {
  if (typeof zlib.zstdCompressSync === "function") {
    return zlib.zstdCompressSync(Buffer.from(text, "utf8"));
  }
  const { execFileSync } = require("node:child_process");
  return execFileSync("zstd", ["-q", "-c"], { input: Buffer.from(text, "utf8") });
}

function writeSessionFile(sessionsDir, relPath, lines, { zstd = false, mtimeMs } = {}) {
  const abs = path.join(sessionsDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const text = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  fs.writeFileSync(abs, zstd ? encodeZstd(text) : text);
  if (typeof mtimeMs === "number") {
    const sec = mtimeMs / 1000;
    fs.utimesSync(abs, sec, sec);
  }
  return abs;
}

function sessionHeader({ id = "sess-1", origin, delegationDepth = 0, isSeeded = false } = {}) {
  return {
    type: "session",
    version: 4,
    id,
    createdAt: 1_750_000_000_000,
    cwd: "/workspace/demo",
    isSeeded,
    ...(origin ? { origin } : {}),
    delegationDepth,
  };
}

function makeCallLines({
  turn = 1,
  step = 1,
  stepStartMs,
  firstTokenMs,
  finishMs,
  eventMs,
  provider,
  model,
  includeFinishResponse = true,
  packedStream = false,
  inputTokens = 1000,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  outputTokens = 200,
}) {
  const lines = [];
  if (stepStartMs !== undefined) {
    lines.push({ type: "step/start", seq: step * 10, time: stepStartMs, data: { turn, step } });
  }
  const stream = [];
  if (firstTokenMs !== undefined) {
    if (packedStream) {
      stream.push({
        type: "reasoning-chunks",
        time0: firstTokenMs,
        dt: [20, 20],
        texts: ["step", "1", "2"],
      });
    } else {
      stream.push({
        type: "chunk",
        time: firstTokenMs,
        chunk: { type: "text-delta", text: "hi" },
      });
    }
  }
  if (finishMs !== undefined || includeFinishResponse) {
    const chunk = { type: "finish", reason: "stop" };
    if (includeFinishResponse && (provider || model)) {
      chunk.replayState = {
        response: {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        },
      };
    }
    stream.push({
      type: "chunk",
      time: finishMs ?? eventMs,
      chunk,
    });
  }
  const usage = {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  };
  lines.push({
    type: "assistant/message",
    seq: step * 10 + 5,
    time: eventMs ?? finishMs,
    data: {
      turn,
      step,
      message: { role: "assistant", content: "ok" },
      usage,
      stream,
    },
  });
  return lines;
}

function makeMixedCurrencyPricer({ displayCurrency = "USD", usdToCnyRate = 7.2, hasCustomPricing = true } = {}) {
  // Matches `PricingStore` / `PricingResolver` from `shared/pricing.ts` 1:1.
  // Synthetic generic rates (per 1M tokens):
  // - "model-usd": $2 input, $0.20 cached, $0.50 cacheWrite, $10 output (USD)
  // - "model-cny": ¥7.2 input, ¥0.72 cached, ¥14.4 output (CNY -> exactly $1/$0.10/$2 at 7.2)
  // - anything else: unpriced
  const table = {
    "model-usd": { currency: "USD", input: 2.0, cached: 0.2, cacheWrite: 0.5, output: 10.0 },
    "model-cny": { currency: "CNY", input: 7.2, cached: 0.72, cacheWrite: 0, output: 14.4 },
  };
  return {
    async resolver() {
      return {
        displayCurrency,
        usdToCnyRate,
        hasCustomPricing,
        resolveKey(model) {
          return normalizeUsagePricingKey(model);
        },
        priceCall(input) {
          const pricingKey = normalizeUsagePricingKey(input.model);
          const rate = table[pricingKey];
          if (!rate) {
            return {
              priced: false,
              nativeCost: null,
              nativeCurrency: null,
              cost: null,
              displayCurrency,
              pricingKey,
              longContext: false,
              source: null,
            };
          }
          const cacheWrite = input.tokens.cacheWrite ?? 0;
          const nativeCost =
            (input.tokens.input * rate.input +
              input.tokens.cached * rate.cached +
              cacheWrite * rate.cacheWrite +
              input.tokens.output * rate.output) /
            1_000_000;
          const cost = convertUsageCurrency(nativeCost, rate.currency, displayCurrency, usdToCnyRate);
          return {
            priced: true,
            nativeCost,
            nativeCurrency: rate.currency,
            cost,
            displayCurrency,
            pricingKey,
            longContext: false,
            source: "reference",
          };
        },
      };
    },
  };
}

test("parseSessionJsonl handles subagent detection, provider/model fallback, packed runs, and timing bounds", () => {
  const base = 1_760_000_000_000;
  const lines = [
    sessionHeader({ id: "sub-1", origin: "subagent", delegationDepth: 1 }),
    { type: "request/context", seq: 2, time: base, data: { provider: "ctx-prov", model: "ctx-model", contextWindow: 128_000 } },
    // Noise line that should be skipped cheaply
    { type: "tool/result", seq: 3, time: base + 10, data: { output: "contains \"assistant/message\" in text" } },
    // Call 1: finish replayState wins over request/context; normal TTFT (2.5s) and speed (100 tok/s)
    ...makeCallLines({
      turn: 1,
      step: 1,
      stepStartMs: base + 1_000,
      firstTokenMs: base + 3_500,
      finishMs: base + 5_500,
      eventMs: base + 5_510,
      provider: "finish-prov",
      model: "finish-model",
      packedStream: true,
      inputTokens: 1_000,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 500,
      outputTokens: 200,
    }),
    // Call 2: no finish replayState -> falls back to request/context; TTFT > 300s clamped to 300; burst speed > 3000 tok/s filtered out
    ...makeCallLines({
      turn: 1,
      step: 2,
      stepStartMs: base + 10_000,
      firstTokenMs: base + 500_000, // 490s -> clamped to 300s
      finishMs: base + 500_050, // 0.05s for 500 output -> 10,000 tok/s -> filtered
      eventMs: base + 500_055,
      includeFinishResponse: false,
      inputTokens: 400,
      cacheReadTokens: 0,
      outputTokens: 500,
    }),
    // Call 3: negative TTFT clamped to 0; exact 3000 tok/s boundary preserved
    ...makeCallLines({
      turn: 1,
      step: 3,
      stepStartMs: base + 600_000,
      firstTokenMs: base + 599_500, // -0.5s -> clamped to 0
      finishMs: base + 600_500, // 1.0s for 3000 output -> 3000 tok/s -> kept
      eventMs: base + 600_505,
      provider: "finish-prov",
      model: "finish-model",
      inputTokens: 200,
      outputTokens: 3_000,
    }),
    // Call 4: missing step/start -> firstTokenSec omitted; missing usage -> skipped
    ...makeCallLines({
      turn: 2,
      step: 1,
      stepStartMs: undefined,
      firstTokenMs: base + 700_000,
      finishMs: base + 702_000,
      eventMs: base + 702_010,
      provider: "finish-prov",
      model: "finish-model",
      inputTokens: 100,
      outputTokens: 100,
    }),
    { type: "assistant/message", seq: 99, time: base + 800_000, data: { turn: 2, step: 2, stream: [] } },
    "{corrupt truncated trailing json line",
  ];

  const text = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  const parsed = parseSessionJsonl(text, base);

  assert.equal(parsed.isSubagent, true);
  assert.equal(parsed.calls.length, 4);

  assert.equal(parsed.calls[0].provider, "finish-prov");
  assert.equal(parsed.calls[0].model, "finish-model");
  assert.equal(parsed.calls[0].contextWindow, 128_000);
  assert.equal(parsed.calls[0].cacheWrite, 500);
  assert.equal(parsed.calls[0].firstTokenSec, 2.5);
  assert.equal(parsed.calls[0].generationSec, 2);

  assert.equal(parsed.calls[1].provider, "ctx-prov");
  assert.equal(parsed.calls[1].model, "ctx-model");
  assert.equal(parsed.calls[1].firstTokenSec, 300);
  assert.equal(parsed.calls[1].generationSec, undefined);

  assert.equal(parsed.calls[2].firstTokenSec, 0);
  assert.equal(parsed.calls[2].generationSec, 1);

  assert.equal(parsed.calls[3].firstTokenSec, undefined);
  assert.equal(parsed.calls[3].generationSec, 2);
});

test("parseSessionJsonl skips the fork-inherited prefix of seeded sessions", () => {
  const base = 1_760_000_000_000;
  const finishStream = (atMs, provider, model) => [
    { type: "chunk", time: atMs - 2_000, chunk: { type: "text-delta", text: "ok" } },
    {
      type: "chunk",
      time: atMs,
      chunk: { type: "finish", reason: "stop", replayState: { response: { provider, model } } },
    },
  ];
  const usageCall = (seq, turn, step, eventMs, inputTokens, outputTokens, provider, model) => ({
    type: "assistant/message",
    seq,
    time: eventMs,
    data: {
      turn,
      step,
      message: { role: "assistant", content: "ok" },
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      stream: finishStream(eventMs, provider, model),
    },
  });

  const lines = [
    sessionHeader({ id: "seeded-child", origin: "subagent", delegationDepth: 1, isSeeded: true }),
    // Inherited parent setup. Text that merely quotes the marker must not become a cut.
    { type: "request/context", seq: 0, time: base - 90_000, data: { provider: "parent-prov", model: "parent-model", contextWindow: 200_000 } },
    { type: "user/message", seq: 1, time: base - 85_000, data: { text: 'history mentions "session/end-seed" in prose' } },
    usageCall(2, 1, 1, base - 80_000, 9_000, 1_000, "parent-prov", "parent-model"),
    // An ancestor cut inside the inherited prefix (fork of a fork)...
    { type: "session/end-seed", seq: 3, time: base - 75_000, data: { inherited: true } },
    // ...followed by the immediate parent's own inherited call.
    usageCall(4, 2, 1, base - 70_000, 4_000, 500, "parent-prov", "parent-model"),
    // This file's inherited cut: the FINAL inherited marker wins. Reordered keys exercise the tolerant pre-scan.
    JSON.stringify({ seq: 5, time: base - 65_000, data: { inherited: true }, type: "session/end-seed" }),
    // Child-owned history starts here.
    { type: "step/start", seq: 6, time: base - 10_000, data: { turn: 3, step: 1 } },
    usageCall(7, 3, 1, base - 5_000, 100, 50, "child-prov", "child-model"),
    // Ordinary resume marker (`data.inherited` absent) must not move the cut.
    { type: "session/end-seed", seq: 8, time: base - 4_000, data: {} },
  ];

  const parsed = parseSessionJsonl(lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"), base);
  assert.equal(parsed.isSubagent, true);
  // Only the child-owned call after the final inherited marker is counted; the
  // 13,000 inherited input tokens never reach the child's usage totals.
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].input, 100);
  assert.equal(parsed.calls[0].output, 50);
  assert.equal(parsed.calls[0].provider, "child-prov");
  assert.equal(parsed.calls[0].model, "child-model");
  assert.equal(parsed.calls[0].firstTokenSec, 3);

  // A seeded header whose log has no inherited cut is structurally corrupt (DSH v4 requires one).
  const brokenSeed = [
    sessionHeader({ id: "seeded-broken", isSeeded: true, delegationDepth: 1 }),
    { type: "session/end-seed", seq: 0, time: base, data: {} },
    usageCall(1, 1, 1, base - 5_000, 100, 50, "child-prov", "child-model"),
  ];
  assert.throws(
    () => parseSessionJsonl(brokenSeed.map((line) => JSON.stringify(line)).join("\n"), base),
    /missing its inherited session\/end-seed marker/,
  );

  // Only a seeded header opts into cut handling; unseeded logs keep every call.
  const unseeded = [
    sessionHeader({ id: "plain" }),
    { type: "session/end-seed", seq: 0, time: base, data: { inherited: true } },
    usageCall(1, 1, 1, base - 5_000, 100, 50, "child-prov", "child-model"),
  ];
  assert.equal(parseSessionJsonl(unseeded.map((line) => JSON.stringify(line)).join("\n"), base).calls.length, 1);
});

test("engine counts only fork-owned events in seeded files and caches seeded files without an inherited cut as corrupt", async () => {
  const dir = makeTempDir();
  try {
    const sessionsDir = path.join(dir, "sessions");
    const cachePath = usageCachePath(dir);
    const fixedNow = new Date(2026, 10, 20, 14, 30, 0, 0).getTime();

    // 1. Seeded subagent session: inherited prefix (2 parent calls) + cut + 1 child-owned call.
    writeSessionFile(
      sessionsDir,
      "proj-a/sess-seeded/session.v4.jsonl.zstd",
      [
        sessionHeader({ id: "sess-seeded", origin: "subagent", delegationDepth: 1, isSeeded: true }),
        ...makeCallLines({
          turn: 1,
          step: 1,
          stepStartMs: fixedNow - 60_000,
          firstTokenMs: fixedNow - 58_000,
          finishMs: fixedNow - 56_000,
          eventMs: fixedNow - 56_000,
          provider: "route-parent",
          model: "model-usd",
          inputTokens: 1_000_000,
          outputTokens: 200_000,
        }),
        ...makeCallLines({
          turn: 2,
          step: 2,
          stepStartMs: fixedNow - 55_000,
          firstTokenMs: fixedNow - 54_000,
          finishMs: fixedNow - 53_000,
          eventMs: fixedNow - 53_000,
          provider: "route-parent",
          model: "model-usd",
          inputTokens: 500_000,
          outputTokens: 100_000,
        }),
        // Inherited cut: makeCallLines emits seq 30/35 for turn 3 step 3 below, so 26 lands right before it.
        { type: "session/end-seed", seq: 26, time: fixedNow - 50_000, data: { inherited: true } },
        ...makeCallLines({
          turn: 3,
          step: 3,
          stepStartMs: fixedNow - 12_000,
          firstTokenMs: fixedNow - 11_000,
          finishMs: fixedNow - 9_000,
          eventMs: fixedNow - 9_000,
          provider: "route-child",
          model: "model-cny",
          inputTokens: 2_000,
          outputTokens: 400,
        }),
      ],
      { zstd: true, mtimeMs: fixedNow - 60_000 },
    );

    // 2. Seeded header whose log lost its inherited marker -> corrupt (old enough to be cached as corrupt).
    writeSessionFile(
      sessionsDir,
      "proj-b/sess-seeded-broken/session.v4.jsonl.zstd",
      [
        sessionHeader({ id: "sess-seeded-broken", origin: "subagent", delegationDepth: 1, isSeeded: true }),
        ...makeCallLines({
          turn: 1,
          step: 1,
          stepStartMs: fixedNow - 40_000,
          firstTokenMs: fixedNow - 39_000,
          finishMs: fixedNow - 37_000,
          eventMs: fixedNow - 37_000,
          provider: "route-parent",
          model: "model-usd",
          inputTokens: 700_000,
          outputTokens: 70_000,
        }),
      ],
      { zstd: true, mtimeMs: fixedNow - 300_000 },
    );

    // 3. Ordinary unseeded main session.
    writeSessionFile(sessionsDir, "proj-c/sess-main/session.jsonl", [
      sessionHeader({ id: "sess-main", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        stepStartMs: fixedNow - 20_000,
        firstTokenMs: fixedNow - 19_000,
        finishMs: fixedNow - 17_000,
        eventMs: fixedNow - 17_000,
        provider: "route-main",
        model: "model-usd",
        inputTokens: 1_000,
        outputTokens: 100,
      }),
    ], { mtimeMs: fixedNow - 60_000 });

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: UNPRICED_PRICER,
      now: () => fixedNow,
    });

    const report = await engine.refresh();
    assert.equal(report.scanned, 3);
    assert.equal(report.parsed, 3);
    assert.equal(report.corrupt, 1);

    // Bumped cache version invalidates older caches and records the seeded outcome.
    const diskCache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(diskCache.version, 3);
    const seededEntry = diskCache.files["proj-a/sess-seeded/session.v4.jsonl.zstd"];
    assert.equal(seededEntry.isSubagent, true);
    assert.equal(seededEntry.calls.length, 1);
    assert.equal(seededEntry.calls[0].input, 2_000);
    assert.equal(seededEntry.calls[0].output, 400);
    const brokenEntry = diskCache.files["proj-b/sess-seeded-broken/session.v4.jsonl.zstd"];
    assert.equal(brokenEntry.corrupt, true);
    assert.deepEqual(brokenEntry.calls, []);

    const stats = await engine.stats({ range: "today" });
    usageStatsSchema.parse(stats);
    // Main 1 call + child-owned 1 call. The 1.5M inherited prefix tokens are not counted again.
    assert.equal(stats.totals.requests, 2);
    assert.equal(stats.totals.input, 3_000);
    assert.equal(stats.totals.output, 500);
    assert.equal(stats.sessions, 2);
    assert.equal(stats.hasSubagents, true);
    assert.equal(stats.breakdown.main.requests, 1);
    assert.equal(stats.breakdown.subagent.requests, 1);

    // The 53-week rollup follows the same own-events-only rule.
    const daily = await engine.daily();
    usageDailySchema.parse(daily);
    assert.equal(daily.summary.totalRequests, 2);
    assert.equal(daily.summary.totalTokens, 3_500);

    engine.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("engine parses zstd + jsonl, caches incrementally, invalidates on edit, prunes deleted, and tolerates corrupt files", async () => {
  const dir = makeTempDir();
  try {
    const sessionsDir = path.join(dir, "sessions");
    const cachePath = usageCachePath(dir);
    const fixedNow = new Date(2026, 10, 20, 14, 30, 0, 0).getTime();

    // 1. Compressed .v4.jsonl.zstd main session
    writeSessionFile(
      sessionsDir,
      "proj-a/sess-main/session.v4.jsonl.zstd",
      [
        sessionHeader({ id: "sess-main", delegationDepth: 0 }),
        ...makeCallLines({
          turn: 1,
          step: 1,
          stepStartMs: fixedNow - 10_000,
          firstTokenMs: fixedNow - 8_000,
          finishMs: fixedNow - 4_000,
          eventMs: fixedNow - 4_000,
          provider: "route-alpha",
          model: "model-usd",
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 100_000,
        }),
      ],
      { zstd: true, mtimeMs: fixedNow - 60_000 },
    );

    // 2. Uncompressed .jsonl subagent session (delegationDepth > 0 without origin)
    const subFile = writeSessionFile(
      sessionsDir,
      "proj-a/sess-sub/session.jsonl",
      [
        sessionHeader({ id: "sess-sub", delegationDepth: 1 }),
        ...makeCallLines({
          turn: 1,
          step: 1,
          stepStartMs: fixedNow - 20_000,
          firstTokenMs: fixedNow - 19_000,
          finishMs: fixedNow - 17_000,
          eventMs: fixedNow - 17_000,
          provider: "route-beta",
          model: "model-cny",
          inputTokens: 500_000,
          cacheReadTokens: 0,
          outputTokens: 50_000,
        }),
      ],
      { zstd: false, mtimeMs: fixedNow - 60_000 },
    );

    // 3. Corrupt zstd file (old enough to be cached as corrupt)
    const corruptPath = path.join(sessionsDir, "proj-a/sess-corrupt/session.v4.jsonl.zstd");
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, Buffer.from("not-valid-zstd-bytes-at-all"));
    const oldSec = (fixedNow - 120_000) / 1000;
    fs.utimesSync(corruptPath, oldSec, oldSec);

    // 4. Ignored lock and backup files
    fs.writeFileSync(path.join(sessionsDir, "proj-a/sess-main/session.lock"), "pid=123");
    fs.writeFileSync(path.join(sessionsDir, "proj-a/sess-main/session.v4.jsonl.zstd.bak-rewind"), "ignored");

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer(),
      now: () => fixedNow,
    });

    const first = await engine.refresh();
    assert.equal(first.scanned, 3);
    assert.equal(first.parsed, 3);
    assert.equal(first.corrupt, 1);
    assert.equal(first.pruned, 0);

    // Cache file exists with current schema version and no leftover .tmp files
    assert.equal(fs.existsSync(cachePath), true);
    const cacheDirFiles = fs.readdirSync(path.dirname(cachePath));
    assert.deepEqual(cacheDirFiles, ["paseo-dsh-usage-v1.json"]);
    const diskCache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(diskCache.version, 3);
    assert.equal(Object.keys(diskCache.files).length, 3);
    assert.equal(diskCache.files["proj-a/sess-main/session.v4.jsonl.zstd"].isSubagent, false);
    assert.equal(diskCache.files["proj-a/sess-sub/session.jsonl"].isSubagent, true);
    assert.equal(diskCache.files["proj-a/sess-corrupt/session.v4.jsonl.zstd"].corrupt, true);

    // Warm refresh on a brand-new engine instance hits disk cache with 0 files re-parsed!
    const engine2 = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer(),
      now: () => fixedNow,
    });
    const warm = await engine2.refresh();
    assert.equal(warm.scanned, 3);
    assert.equal(warm.parsed, 0);
    assert.equal(warm.pruned, 0);

    // Modify subagent file -> only that 1 file is re-parsed
    writeSessionFile(
      sessionsDir,
      "proj-a/sess-sub/session.jsonl",
      [
        sessionHeader({ id: "sess-sub", delegationDepth: 1 }),
        ...makeCallLines({
          turn: 1,
          step: 1,
          stepStartMs: fixedNow - 20_000,
          firstTokenMs: fixedNow - 19_000,
          finishMs: fixedNow - 17_000,
          eventMs: fixedNow - 17_000,
          provider: "route-beta",
          model: "model-cny",
          inputTokens: 500_000,
          outputTokens: 50_000,
        }),
        ...makeCallLines({
          turn: 1,
          step: 2,
          stepStartMs: fixedNow - 15_000,
          firstTokenMs: fixedNow - 14_000,
          finishMs: fixedNow - 13_000,
          eventMs: fixedNow - 13_000,
          provider: "route-beta",
          model: "model-cny",
          inputTokens: 250_000,
          outputTokens: 25_000,
        }),
      ],
      { zstd: false, mtimeMs: fixedNow - 5_000 },
    );

    const afterEdit = await engine2.refresh();
    assert.equal(afterEdit.scanned, 3);
    assert.equal(afterEdit.parsed, 1);
    assert.equal(afterEdit.pruned, 0);

    const statsAfterEdit = await engine2.stats({ range: "today" });
    assert.equal(statsAfterEdit.totals.requests, 3);

    // Delete subagent file -> auto-pruned from cache and stats
    fs.unlinkSync(subFile);
    const afterDelete = await engine2.refresh();
    assert.equal(afterDelete.scanned, 2);
    assert.equal(afterDelete.parsed, 0);
    assert.equal(afterDelete.pruned, 1);

    const statsAfterDelete = await engine2.stats({ range: "today" });
    assert.equal(statsAfterDelete.totals.requests, 1);
    assert.equal(statsAfterDelete.hasSubagents, false);

    // Corrupt disk cache file is ignored and rebuilt cleanly on restart
    fs.writeFileSync(cachePath, "{not valid json");
    const engine3 = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer(),
      now: () => fixedNow,
    });
    const rebuilt = await engine3.refresh();
    assert.equal(rebuilt.scanned, 2);
    assert.equal(rebuilt.parsed, 2);

    engine.dispose();
    engine2.dispose();
    engine3.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid cached token counts and TTFT invalidate only the affected sessions before aggregation", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const options = { dshHome: root, now: () => now };
  const fields = ["input", "cached", "cacheWrite", "output", "firstTokenSec", "generationSec"];
  for (const [index, field] of [...fields, "normal"].entries()) {
    writeSessionFile(path.join(root, "sessions"), `${field}.jsonl`, [
      sessionHeader(),
      ...makeCallLines({
        eventMs: now - 1000, stepStartMs: now - 4000, firstTokenMs: now - 3000,
        cacheWriteTokens: 2, inputTokens: 1000 + index,
      }),
    ]);
  }
  const baseline = new UsageStatsEngine(options);
  const expectedStats = await baseline.stats({ range: "7d" });
  const expectedDaily = await baseline.daily();
  baseline.dispose();
  const cache = JSON.parse(fs.readFileSync(baseline.cachePath));
  for (const field of fields) cache.files[`${field}.jsonl`].calls[0][field] = -1;
  fs.writeFileSync(baseline.cachePath, JSON.stringify(cache));
  const reader = new UsageStatsEngine(options);
  context.after(() => reader.dispose());
  const report = await reader.refresh();
  assert.equal(report.parsed, fields.length);
  assert.deepEqual(await reader.stats({ range: "7d" }), expectedStats);
  assert.deepEqual(await reader.daily(), expectedDaily);
  assert.equal((await reader.refresh()).parsed, 0);
});

test("failed subtree and file discovery retain only affected entries until deletion is confirmed", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessions = path.join(root, "sessions");
  const now = Date.now();
  const lines = [sessionHeader(), ...makeCallLines({ eventMs: now - 1000 })];
  const nested = writeSessionFile(sessions, "branch/nested/session.jsonl", lines);
  const single = writeSessionFile(sessions, "single.jsonl", lines);
  const sibling = writeSessionFile(sessions, "branch-other/session.jsonl", lines);
  const engine = new UsageStatsEngine({ dshHome: root, now: () => now });
  context.after(() => engine.dispose());
  assert.equal((await engine.refresh()).parsed, 3);
  const failures = new Set([path.join(sessions, "branch"), single]);
  for (const method of ["readdir", "stat"]) {
    const original = fs.promises[method];
    context.mock.method(fs.promises, method, async (target, ...args) => {
      if (failures.has(target)) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return original(target, ...args);
    });
  }
  fs.unlinkSync(sibling);
  assert.equal((await engine.refresh()).pruned, 1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(engine.cachePath)).files).sort(),
    ["branch/nested/session.jsonl", "single.jsonl"]);
  const stats = usageStatsSchema.parse(await engine.stats({ range: "7d" }));
  assert.equal(stats.totals.requests, 2);
  assert.deepEqual(stats.indexing.incomplete, { directories: 1, staleFiles: 2, missingFiles: 0 });
  failures.add(sessions);
  const restarted = new UsageStatsEngine({ dshHome: root, now: () => now });
  context.after(() => restarted.dispose());
  const daily = usageDailySchema.parse(await restarted.daily());
  assert.equal(daily.summary.totalRequests, 2);
  assert.deepEqual(daily.indexing.incomplete, stats.indexing.incomplete);
  failures.clear();
  assert.equal((await restarted.refresh()).parsed, 0);
  assert.equal(restarted.getIndexingStatus().incomplete, undefined);
  fs.unlinkSync(nested);
  fs.unlinkSync(single);
  assert.equal((await restarted.refresh()).pruned, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(engine.cachePath)).files, {});
});

test("transient file read errors retry without a metadata change and malformed JSONL is reported", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sessions = path.join(root, "sessions");
  const options = { mtimeMs: now - 60_000 };
  const lines = [sessionHeader(), ...makeCallLines({ eventMs: now - 1000 })];
  const first = writeSessionFile(sessions, "existing.jsonl", lines, options);
  const engine = new UsageStatsEngine({ dshHome: root, now: () => now });
  context.after(() => engine.dispose());
  assert.equal((await engine.daily()).summary.totalRequests, 1);
  writeSessionFile(sessions, "existing.jsonl", [...lines, ...makeCallLines({ eventMs: now, step: 2 })], options);
  const second = writeSessionFile(sessions, "new.jsonl", lines, options);
  writeSessionFile(sessions, "bad.jsonl", ["not json"], options);
  const readFile = fs.promises.readFile;
  const failing = context.mock.method(fs.promises, "readFile", async (target, ...args) => {
    if (target === first || target === second) throw Object.assign(new Error("read error"), { code: "EIO" });
    return readFile(target, ...args);
  });
  const partial = await engine.daily();
  assert.equal(partial.summary.totalRequests, 1);
  assert.deepEqual(partial.indexing.incomplete, { directories: 0, staleFiles: 1, missingFiles: 2 });
  failing.mock.restore();
  const restored = await engine.daily();
  assert.equal(restored.summary.totalRequests, 3);
  assert.deepEqual(restored.indexing.incomplete, { directories: 0, staleFiles: 0, missingFiles: 1 });
  writeSessionFile(sessions, "bad.jsonl", [sessionHeader()], options);
  assert.equal((await engine.daily()).indexing.incomplete, undefined);
});

test("truncated assistant messages after a valid header preserve good cache entries until repair", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sessions = path.join(root, "sessions");
  const options = { mtimeMs: now - 60_000 };
  const settings = { dshHome: root, now: () => now };
  const valid = [sessionHeader(), ...makeCallLines({ eventMs: now - 1000 })];
  writeSessionFile(sessions, "existing.jsonl", valid, options);
  writeSessionFile(sessions, "zero.jsonl", [sessionHeader()], options);
  const engine = new UsageStatsEngine(settings);
  context.after(() => engine.dispose());
  const initial = await engine.stats({ range: "7d" });
  assert.equal(initial.totals.requests, 1);
  assert.equal(initial.indexing.incomplete, undefined);
  const original = JSON.stringify(valid[1]);
  const truncated = original.slice(0, -1).padEnd(original.length);
  const existing = writeSessionFile(sessions, "existing.jsonl", [sessionHeader(), truncated], options);
  const stat = fs.statSync(existing);
  const cached = JSON.parse(fs.readFileSync(engine.cachePath)).files["existing.jsonl"];
  assert.equal(stat.size, cached.size);
  assert.equal(stat.mtimeMs, cached.mtimeMs);
  writeSessionFile(sessions, "new.v4.jsonl.zstd", [sessionHeader(), '{"type":"assistant/message","data":{"usage":'],
    { ...options, zstd: true });
  const partial = await engine.stats({ range: "7d" });
  assert.deepEqual(partial.totals, initial.totals);
  assert.deepEqual(partial.indexing.incomplete, { directories: 0, staleFiles: 1, missingFiles: 1 });
  const restarted = new UsageStatsEngine(settings);
  context.after(() => restarted.dispose());
  const warm = await restarted.daily();
  assert.equal(warm.summary.totalRequests, 1);
  assert.deepEqual(warm.indexing.incomplete, partial.indexing.incomplete);
  writeSessionFile(sessions, "existing.jsonl", [...valid, ...makeCallLines({ eventMs: now, step: 2 })], options);
  writeSessionFile(sessions, "new.v4.jsonl.zstd", valid, { ...options, zstd: true });
  const restored = await restarted.daily();
  assert.equal(restored.summary.totalRequests, 3);
  assert.equal(restored.indexing.incomplete, undefined);
  assert.equal((await restarted.refresh()).parsed, 0);
});

for (const compressed of [false, true]) {
  test(`same-stat rewrites preserve valid usage through damage and recover after reopen (${compressed ? "zstd" : "jsonl"})`, async context => {
    const root = makeTempDir();
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sessions = path.join(root, "sessions");
    const now = Date.now();
    const settings = { dshHome: root, now: () => now };
    const filename = compressed ? "same.v4.jsonl.zstd" : "same.jsonl";
    const samples = new Map();
    let before;
    let after;
    for (let input = 1000; input < 1100; input++) {
      const rows = [sessionHeader(), ...makeCallLines({ eventMs: now - 1000, inputTokens: input })];
      const text = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
      const bytes = compressed ? encodeZstd(text) : Buffer.from(text);
      before = samples.get(bytes.length);
      after = { input, bytes };
      if (before) break;
      samples.set(bytes.length, after);
    }
    assert.ok(before);
    assert.notEqual(before.input, after.input);
    fs.mkdirSync(sessions);
    const file = path.join(sessions, filename);
    fs.writeFileSync(file, before.bytes);
    const stat = fs.promises.stat;
    const frozen = await stat(file);
    let wallClock = Math.ceil(frozen.ctimeMs);
    context.mock.method(Date, "now", () => wallClock);
    context.mock.method(fs.promises, "stat", async (target, ...args) => {
      if (target !== file) return stat(target, ...args);
      assert.equal(fs.statSync(file).size, frozen.size);
      return frozen;
    });
    const engine = new UsageStatsEngine(settings);
    context.after(() => engine.dispose());
    const first = await engine.stats({ range: "7d" });
    assert.equal(first.totals.input, before.input);
    assert.equal((await engine.refresh()).parsed, 0);
    const broken = Buffer.from(before.bytes);
    broken[compressed ? 0 : broken.length - 2] = 32;
    fs.writeFileSync(file, broken);
    const partial = await engine.stats({ range: "7d" });
    assert.deepEqual(partial.totals, first.totals);
    assert.deepEqual(partial.indexing.incomplete, { directories: 0, staleFiles: 1, missingFiles: 0 });
    const restarted = new UsageStatsEngine(settings);
    context.after(() => restarted.dispose());
    const warm = await restarted.daily();
    assert.deepEqual(warm.indexing.incomplete, partial.indexing.incomplete);
    assert.equal(warm.summary.totalRequests, 1);
    fs.writeFileSync(file, after.bytes);
    const repaired = await restarted.stats({ range: "7d" });
    assert.equal(repaired.totals.input, after.input);
    assert.equal(repaired.indexing.incomplete, undefined);
    const readFile = fs.promises.readFile;
    let reads = 0;
    context.mock.method(fs.promises, "readFile", async (target, ...args) => {
      if (target === file) reads++;
      return readFile(target, ...args);
    });
    wallClock += 60_000;
    assert.equal((await restarted.refresh()).parsed, 0);
    assert.equal(reads, 1);
    assert.equal((await restarted.refresh()).parsed, 0);
    const settled = new UsageStatsEngine(settings);
    context.after(() => settled.dispose());
    assert.equal((await settled.stats({ range: "7d" })).totals.input, after.input);
    assert.equal(reads, 1);
  });
}

test("legacy empty cache entries are rechecked for partial messages before reporting zero usage", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sessions = path.join(root, "sessions");
  const pathToLog = writeSessionFile(sessions, "legacy.jsonl", [sessionHeader(), '{"type":"assistant/mes'],
    { mtimeMs: now - 60_000 });
  const { mtimeMs, size } = fs.statSync(pathToLog);
  const engine = new UsageStatsEngine({ dshHome: root, now: () => now });
  context.after(() => engine.dispose());
  fs.mkdirSync(path.dirname(engine.cachePath), { recursive: true });
  fs.writeFileSync(engine.cachePath, JSON.stringify({
    version: 3, files: { "legacy.jsonl": { mtimeMs, size, isSubagent: false, calls: [] } },
  }));
  const partial = await engine.daily();
  assert.deepEqual(partial.indexing.incomplete, { directories: 0, staleFiles: 1, missingFiles: 0 });
  writeSessionFile(sessions, "legacy.jsonl", [sessionHeader(), "  ", '{"type":"assistant/message","data":{}}  ']);
  const restored = await engine.daily();
  assert.equal(restored.indexing.incomplete, undefined);
  assert.equal(restored.summary.totalRequests, 0);
});

test("unreadable logs distinguish stale, missing and zero usage through warm RPC reads and repair", async (context) => {
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sessions = path.join(root, "sessions");
  const options = { zstd: true, mtimeMs: now - 60_000 };
  const valid = [sessionHeader(), ...makeCallLines({ eventMs: now - 1000 })];
  const first = writeSessionFile(sessions, "first.v4.jsonl.zstd", valid, options);
  writeSessionFile(sessions, "zero.v4.jsonl.zstd", [sessionHeader()], options);
  const engine = new UsageStatsEngine({ dshHome: root, now: () => now, rpcWaitMs: 5000 });
  const handlers = new Map();
  context.after(registerUsageStatsRpc({ handle: (rpc, handler) => handlers.set(rpc, handler) }, engine, { startPrewarm: false }));
  const stats = async () => usageStatsSchema.parse(await handlers.get(usageStatsRpc)({ range: "7d" }));
  const daily = async () => usageDailySchema.parse(await handlers.get(usageDailyRpc)({}));
  assert.equal((await stats()).indexing.incomplete, undefined);
  for (const file of [first, path.join(sessions, "missing.v4.jsonl.zstd")]) {
    fs.writeFileSync(file, "bad-zstd");
    fs.utimesSync(file, options.mtimeMs / 1000, options.mtimeMs / 1000);
  }
  const partial = await stats();
  assert.equal(partial.totals.requests, 1);
  assert.deepEqual(partial.indexing.incomplete, { directories: 0, staleFiles: 1, missingFiles: 1 });
  assert.deepEqual((await daily()).indexing.incomplete, partial.indexing.incomplete);
  assert.equal((await engine.refresh()).corrupt, 2);
  const restarted = new UsageStatsEngine({ dshHome: root, now: () => now });
  context.after(() => restarted.dispose());
  const warm = await restarted.daily();
  assert.equal(warm.summary.totalRequests, 1);
  assert.deepEqual(warm.indexing.incomplete, partial.indexing.incomplete);
  writeSessionFile(sessions, "first.v4.jsonl.zstd", [sessionHeader()], options);
  writeSessionFile(sessions, "missing.v4.jsonl.zstd", [sessionHeader()], options);
  const zero = await stats();
  assert.equal(zero.totals.requests, 0);
  assert.equal(zero.indexing.incomplete, undefined);
  writeSessionFile(sessions, "missing.v4.jsonl.zstd", valid, options);
  assert.equal((await daily()).summary.totalRequests, 1);
});

test("mixed-currency pricer aggregation, unpriced exclusion, scope/provider/model filtering, and schema validation", async () => {
  const dir = makeTempDir();
  try {
    const sessionsDir = path.join(dir, "sessions");
    const fixedNow = new Date(2026, 10, 20, 15, 0, 0, 0).getTime();

    // Main session on route-alpha with model-usd + model-unpriced
    // model-usd cost in USD: (1M*2 + 1M*0.2 + 0.5M*0.5 + 0.1M*10)/1M = 2 + 0.2 + 0.25 + 1.0 = $3.45
    writeSessionFile(sessionsDir, "main-1.jsonl", [
      sessionHeader({ id: "main-1", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        stepStartMs: fixedNow - 30_000,
        firstTokenMs: fixedNow - 28_000, // TTFT = 2s
        finishMs: fixedNow - 24_000, // gen = 4s, output = 100k -> >3000 tok/s (filtered!)
        eventMs: fixedNow - 24_000,
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 500_000,
        outputTokens: 100_000,
      }),
      ...makeCallLines({
        turn: 1,
        step: 2,
        stepStartMs: fixedNow - 20_000,
        firstTokenMs: fixedNow - 16_000, // TTFT = 4s
        finishMs: fixedNow - 14_000, // gen = 2s, output = 400 -> 200 tok/s (valid!)
        eventMs: fixedNow - 14_000,
        provider: "route-alpha",
        model: "model-unpriced",
        inputTokens: 2_000,
        cacheReadTokens: 8_000,
        outputTokens: 400,
      }),
    ]);

    // Subagent session on route-beta with model-cny
    // model-cny cost in CNY: (1M*7.2 + 1M*0.72 + 0.5M*14.4)/1M = 7.2 + 0.72 + 7.2 = ¥15.12 -> $2.10 USD
    writeSessionFile(sessionsDir, "sub-1.jsonl", [
      sessionHeader({ id: "sub-1", origin: "subagent", delegationDepth: 1 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        stepStartMs: fixedNow - 10_000,
        firstTokenMs: fixedNow - 9_000, // TTFT = 1s
        finishMs: fixedNow - 4_000, // gen = 5s, output = 500 -> 100 tok/s (valid!)
        eventMs: fixedNow - 4_000,
        provider: "route-beta",
        model: "model-cny",
        inputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        outputTokens: 500_000,
      }),
    ]);

    // Wait: 500,000 output over 5s is 100,000 tok/s (>3000), let's add a realistic speed call on route-beta too
    writeSessionFile(sessionsDir, "sub-2.jsonl", [
      sessionHeader({ id: "sub-2", origin: "subagent", delegationDepth: 1 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        stepStartMs: fixedNow - 5_000,
        firstTokenMs: fixedNow - 4_000, // TTFT = 1s
        finishMs: fixedNow - 2_000, // gen = 2s, output = 200 -> 100 tok/s (valid!)
        eventMs: fixedNow - 2_000,
        provider: "route-beta",
        model: "model-unpriced",
        inputTokens: 500,
        outputTokens: 200,
      }),
    ]);

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer({ displayCurrency: "USD", usdToCnyRate: 7.2 }),
      now: () => fixedNow,
    });

    // Default USD query
    const statsUsd = await engine.stats({ range: "today" });
    usageStatsSchema.parse(statsUsd);

    assert.equal(statsUsd.bins.length, 24);
    assert.equal(statsUsd.binMs, 3_600_000);
    assert.equal(statsUsd.sparklines.tokens.length, 24);
    assert.equal(statsUsd.sparklines.cost.length, 24);
    assert.equal(statsUsd.sparklines.requests.length, 24);
    assert.equal(statsUsd.sparklines.tps.length, 24);
    assert.equal(statsUsd.sparklines.cacheHitRate.length, 24);
    assert.equal(statsUsd.sparklines.firstTokenSec.length, 24);

    assert.equal(statsUsd.displayCurrency, "USD");
    assert.equal(statsUsd.hasCustomPricing, true);
    assert.equal(statsUsd.hasSubagents, true);
    assert.equal(statsUsd.sessions, 3);
    assert.equal(statsUsd.totals.requests, 4);
    assert.equal(statsUsd.totals.pricedRequests, 2); // model-usd + model-cny only!
    assert.ok(Math.abs(statsUsd.totals.cost - (3.45 + 2.10)) < 1e-9, `expected 5.55, got ${statsUsd.totals.cost}`);

    // Verify TPS excludes burst calls (>3000 tok/s): only 400/2s and 200/2s are valid -> 600 / 4s = 150 tok/s
    const derived = deriveUsageMetrics(statsUsd.totals);
    assert.equal(statsUsd.totals.generationSeconds, 4);
    assert.equal(statsUsd.totals.generationOutput, 600);
    assert.equal(derived.tps, 150);
    // Mean TTFT: (2 + 4 + 1 + 1) / 4 = 2s
    assert.equal(derived.firstTokenSec, 2);

    // Provider chips have both providers with converted costs
    assert.equal(statsUsd.providers.length, 2);
    const provAlpha = statsUsd.providers.find((p) => p.provider === "route-alpha");
    const provBeta = statsUsd.providers.find((p) => p.provider === "route-beta");
    assert.ok(provAlpha && provBeta);
    assert.equal(provAlpha.requests, 2);
    assert.equal(provAlpha.pricedRequests, 1);
    assert.ok(Math.abs(provAlpha.cost - 3.45) < 1e-9);
    assert.equal(provBeta.requests, 2);
    assert.equal(provBeta.pricedRequests, 1);
    assert.ok(Math.abs(provBeta.cost - 2.10) < 1e-9);

    // Model rows show priced state & shares summing to 1
    assert.equal(statsUsd.models.length, 4);
    const shareSum = statsUsd.models.reduce((acc, m) => acc + m.share, 0);
    assert.ok(Math.abs(shareSum - 1) < 1e-9);
    const rowUsd = statsUsd.models.find((m) => m.id === "route-alpha/model-usd");
    const rowUnpriced = statsUsd.models.find((m) => m.id === "route-alpha/model-unpriced");
    assert.equal(rowUsd.priced, "full");
    assert.equal(rowUnpriced.priced, "none");
    assert.equal(rowUnpriced.cost, 0);
    assert.equal(rowUnpriced.pricedRequests, 0);

    // Currency override to CNY: $3.45 * 7.2 + ¥15.12 = ¥24.84 + ¥15.12 = ¥39.96
    const statsCny = await engine.stats({ range: "today", currency: "CNY" });
    assert.equal(statsCny.displayCurrency, "CNY");
    assert.ok(Math.abs(statsCny.totals.cost - (3.45 * 7.2 + 15.12)) < 1e-9);

    // Scope filtering
    const mainOnly = await engine.stats({ range: "today", scope: "main" });
    assert.equal(mainOnly.totals.requests, 2);
    assert.equal(mainOnly.breakdown.main.requests, 2);
    assert.equal(mainOnly.breakdown.subagent.requests, 2);

    const subOnly = await engine.stats({ range: "today", scope: "subagent" });
    assert.equal(subOnly.totals.requests, 2);
    assert.equal(subOnly.sessions, 2);

    // Provider filter narrows totals/models while keeping both providers in provider chips
    const betaOnly = await engine.stats({ range: "today", provider: "route-beta" });
    assert.equal(betaOnly.totals.requests, 2);
    assert.equal(betaOnly.providers.length, 2);
    assert.equal(betaOnly.models.length, 2);

    // Model filter matches both bare model name and composite provider/model, keeping table intact
    const bareModel = await engine.stats({ range: "today", model: "model-unpriced" });
    assert.equal(bareModel.totals.requests, 2);
    assert.equal(bareModel.models.length, 4);

    const compositeModel = await engine.stats({ range: "today", model: "route-alpha/model-unpriced" });
    assert.equal(compositeModel.totals.requests, 1);
    assert.equal(compositeModel.models.length, 4);

    // 7d and 30d bin counts
    const stats7d = await engine.stats({ range: "7d" });
    assert.equal(stats7d.bins.length, 28);
    assert.equal(stats7d.binMs, 6 * 3_600_000);

    const stats30d = await engine.stats({ range: "30d" });
    assert.equal(stats30d.bins.length, 30);
    assert.equal(stats30d.binMs, 86_400_000);

    engine.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("365-day (371-day) daily rollups compute activeDays, maxDay, activeDailyAvg, streak, and window cutoffs", async () => {
  const dir = makeTempDir();
  try {
    const sessionsDir = path.join(dir, "sessions");
    const fixedNow = new Date(2026, 10, 20, 12, 0, 0, 0).getTime();
    const dayAt = (daysAgo) => new Date(2026, 10, 20 - daysAgo, 10, 0, 0, 0).getTime();

    // Activity on yesterday (1d ago), 2d ago, 3d ago -> 3-day active streak even when today has 0 calls!
    // Plus activity 10d ago (busiest day!) and 400d ago (outside 371-day window, must be excluded).
    writeSessionFile(sessionsDir, "history.jsonl", [
      sessionHeader({ id: "hist-1", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        eventMs: dayAt(400),
        finishMs: dayAt(400),
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 999_999,
        outputTokens: 1,
      }),
      ...makeCallLines({
        turn: 1,
        step: 2,
        eventMs: dayAt(10),
        finishMs: dayAt(10),
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 50_000,
        outputTokens: 10_000,
      }),
      ...makeCallLines({
        turn: 1,
        step: 3,
        eventMs: dayAt(3),
        finishMs: dayAt(3),
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 5_000,
        outputTokens: 1_000,
      }),
      ...makeCallLines({
        turn: 1,
        step: 4,
        eventMs: dayAt(2),
        finishMs: dayAt(2),
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 8_000,
        outputTokens: 2_000,
      }),
      ...makeCallLines({
        turn: 1,
        step: 5,
        eventMs: dayAt(1),
        finishMs: dayAt(1),
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 4_000,
        outputTokens: 1_000,
      }),
    ]);

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer(),
      now: () => fixedNow,
    });

    const daily = await engine.daily({});
    usageDailySchema.parse(daily);

    assert.equal(daily.today, localDayKey(fixedNow));
    assert.equal(daily.days.length, 4);
    assert.equal(daily.summary.activeDays, 4);
    assert.equal(daily.summary.totalRequests, 4);
    assert.equal(daily.summary.totalTokens, 60_000 + 6_000 + 10_000 + 5_000);
    assert.equal(daily.summary.activeDailyAvgTokens, 81_000 / 4);
    assert.equal(daily.summary.streak, 3);
    assert.equal(daily.summary.maxDay.date, localDayKey(dayAt(10)));
    assert.equal(daily.summary.maxDay.tokens, 60_000);
    assert.equal(daily.summary.maxDay.requests, 1);
    assert.ok(daily.summary.maxDay.cost > 0);
    assert.equal(DAILY_HISTORY_DAYS, 371);

    // Adding a call today bumps streak to 4
    writeSessionFile(sessionsDir, "today.jsonl", [
      sessionHeader({ id: "today-1", origin: "subagent", delegationDepth: 1 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        eventMs: fixedNow - 1_000,
        finishMs: fixedNow - 1_000,
        provider: "route-alpha",
        model: "model-usd",
        inputTokens: 2_000,
        outputTokens: 500,
      }),
    ]);

    const dailyWithToday = await engine.daily({});
    assert.equal(dailyWithToday.summary.activeDays, 5);
    assert.equal(dailyWithToday.summary.streak, 4);
    assert.equal(dailyWithToday.hasSubagents, true);

    // Filter to main only -> today's subagent excluded, streak returns to 3
    const mainDaily = await engine.daily({ scope: "main" });
    assert.equal(mainDaily.summary.activeDays, 4);
    assert.equal(mainDaily.summary.streak, 3);

    engine.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("background prewarm, registerUsageStatsRpc, buildCalendarBins, and UNPRICED_PRICER work cleanly", async () => {
  const dir = makeTempDir();
  try {
    const sessionsDir = path.join(dir, "sessions");
    const fixedNow = new Date(2026, 10, 20, 16, 15, 0, 0).getTime();
    writeSessionFile(sessionsDir, "solo.jsonl", [
      sessionHeader({ id: "solo", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        stepStartMs: fixedNow - 5_000,
        firstTokenMs: fixedNow - 4_000,
        finishMs: fixedNow - 3_000,
        eventMs: fixedNow - 3_000,
        provider: "route-alpha",
        model: "unknown-family-x",
        inputTokens: 1_000,
        outputTokens: 500,
      }),
    ]);

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: UNPRICED_PRICER,
      prewarmDelayMs: 25,
      now: () => fixedNow,
    });

    const handlers = new Map();
    const mockServer = {
      handle(rpc, fn) {
        handlers.set(rpc.name, fn);
      },
    };

    const contextsSeen = [];
    const dispose = registerUsageStatsRpc(mockServer, engine, {
      startPrewarm: true,
      prewarmDelayMs: 25,
      onContext: (ctx) => contextsSeen.push(ctx),
    });
    assert.equal(handlers.has(usageStatsRpc.name), true);
    assert.equal(handlers.has(usageDailyRpc.name), true);
    assert.equal(usageStatsRpc.name, "dsh.usage.stats");
    assert.equal(usageDailyRpc.name, "dsh.usage.daily");

    // Wait briefly for prewarm timer to fire and populate disk cache
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(fs.existsSync(engine.cachePath), true);
    assert.deepEqual(engine.getIndexingStatus(), { active: false, done: 1, total: 1 });

    const rpcStats = await handlers.get("dsh.usage.stats")({ range: "today" }, { tag: "ctx-1" });
    usageStatsSchema.parse(rpcStats);
    assert.equal(rpcStats.range, "today");
    assert.equal(rpcStats.totals.requests, 1);
    assert.equal(rpcStats.totals.pricedRequests, 0);
    assert.equal(rpcStats.totals.cost, 0);
    assert.equal(rpcStats.models[0].priced, "none");

    // Legacy "24h" alias normalizes cleanly to "today" via RPC input schema & handler
    const parsedLegacy = usageStatsInputSchema.parse({ range: "24h" });
    assert.equal(parsedLegacy.range, "today");
    const legacyRpcStats = await handlers.get("dsh.usage.stats")({ range: "24h" }, { tag: "ctx-1b" });
    usageStatsSchema.parse(legacyRpcStats);
    assert.equal(legacyRpcStats.range, "today");
    assert.equal(legacyRpcStats.totals.requests, 1);

    const rpcDaily = await handlers.get("dsh.usage.daily")({}, { tag: "ctx-2" });
    usageDailySchema.parse(rpcDaily);
    assert.equal(rpcDaily.summary.totalCost, null);
    assert.equal(rpcDaily.summary.activeDays, 1);
    assert.deepEqual(contextsSeen, [{ tag: "ctx-1" }, { tag: "ctx-1b" }, { tag: "ctx-2" }]);

    const seen = await engine.seenModels();
    assert.deepEqual(seen, [{ provider: "route-alpha", model: "unknown-family-x", pricingKey: "unknown-family-x" }]);
    const seenMap = await engine.seenPricingModels();
    assert.equal(seenMap.get("unknown-family-x"), "unknown-family-x");

    // Non-canonical JSON key order (type not first) still parses accurately
    const reordered = parseSessionJsonl(
      [
        JSON.stringify(sessionHeader({ id: "reord", delegationDepth: 0 })),
        JSON.stringify({ seq: 2, time: fixedNow - 3_000, type: "step/start", data: { turn: 1, step: 1 } }),
        JSON.stringify({
          seq: 3,
          time: fixedNow - 1_000,
          type: "assistant/message",
          data: {
            turn: 1,
            step: 1,
            usage: { inputTokens: 100, outputTokens: 50 },
            stream: [
              { type: "chunk", time: fixedNow - 2_000, chunk: { type: "text-delta", text: "ok" } },
              {
                type: "chunk",
                time: fixedNow - 1_000,
                chunk: { type: "finish", replayState: { response: { provider: "reord-prov", model: "reord-model" } } },
              },
            ],
          },
        }),
      ].join("\n"),
      fixedNow,
    );
    assert.equal(reordered.calls.length, 1);
    assert.equal(reordered.calls[0].provider, "reord-prov");
    assert.equal(reordered.calls[0].model, "reord-model");
    assert.equal(reordered.calls[0].firstTokenSec, 1);
    assert.equal(reordered.calls[0].generationSec, 1);

    // Live indexing progress reporting during multi-batch refresh (concurrency: 1)
    const batchDir = makeTempDir("paseo-usage-batch-");
    try {
      const batchSessions = path.join(batchDir, "sessions");
      for (let i = 0; i < 6; i += 1) {
        writeSessionFile(
          batchSessions,
          `sess-${i}.v4.jsonl.zstd`,
          [
            sessionHeader({ id: `s-${i}`, delegationDepth: 0 }),
            ...makeCallLines({
              turn: 1,
              step: 1,
              eventMs: fixedNow - 1_000 * (i + 1),
              finishMs: fixedNow - 1_000 * (i + 1),
              provider: "route-alpha",
              model: "model-usd",
              inputTokens: 100,
              outputTokens: 50,
            }),
          ],
          { zstd: true },
        );
      }
      const batchEngine = new UsageStatsEngine({
        dshHome: batchDir,
        concurrency: 1,
        now: () => fixedNow,
      });
      const refreshPromise = batchEngine.refresh();
      // Poll immediately with waitMs: 0 while discovery/batched indexing is active
      const midStats = await batchEngine.stats({ range: "today" }, { waitMs: 0 });
      usageStatsSchema.parse(midStats);
      assert.equal(midStats.indexing.active, true);
      await refreshPromise;
      const doneStats = await batchEngine.stats({ range: "today" });
      assert.deepEqual(doneStats.indexing, { active: false, done: 6, total: 6 });
      assert.equal(doneStats.totals.requests, 6);
      batchEngine.dispose();
    } finally {
      fs.rmSync(batchDir, { recursive: true, force: true });
    }

    // Verify monotonic calendar bins
    for (const range of ["today", "7d", "30d"]) {
      const bins = buildCalendarBins(fixedNow, range);
      for (let i = 1; i < bins.length; i += 1) {
        assert.equal(bins[i].start, bins[i - 1].end);
      }
    }

    dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("range 'today' anchors at local midnight 00:00 and strictly excludes yesterday even within 24 hours", async () => {
  const dir = makeTempDir("paseo-usage-today-");
  try {
    const sessionsDir = path.join(dir, "sessions");
    const fixedNow = new Date(2026, 10, 26, 5, 30, 0, 0).getTime();
    const localMidnight = new Date(2026, 10, 26, 0, 0, 0, 0).getTime();
    const nextMidnight = new Date(2026, 10, 27, 0, 0, 0, 0).getTime();

    const yesterday2330 = new Date(2026, 10, 25, 23, 30, 0, 0).getTime();
    const yesterdayLastMs = localMidnight - 1;
    const today0005 = new Date(2026, 10, 26, 0, 5, 0, 0).getTime();
    const today0500 = new Date(2026, 10, 26, 5, 0, 0, 0).getTime();

    // Yesterday session (only 6 hours ago at 05:30 AM, plus 1ms before midnight!)
    writeSessionFile(sessionsDir, "yesterday.jsonl", [
      sessionHeader({ id: "sess-yesterday", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        eventMs: yesterday2330,
        finishMs: yesterday2330,
        provider: "route-yesterday",
        model: "model-usd",
        inputTokens: 900_000,
        outputTokens: 100_000,
      }),
      ...makeCallLines({
        turn: 1,
        step: 2,
        eventMs: yesterdayLastMs,
        finishMs: yesterdayLastMs,
        provider: "route-yesterday",
        model: "model-usd",
        inputTokens: 50_000,
        outputTokens: 5_000,
      }),
    ]);

    // Today session (00:05 and 05:00) plus a boundary timestamp at tomorrow 00:00:00.000
    writeSessionFile(sessionsDir, "today.jsonl", [
      sessionHeader({ id: "sess-today", delegationDepth: 0 }),
      ...makeCallLines({
        turn: 1,
        step: 1,
        eventMs: today0005,
        finishMs: today0005,
        provider: "route-today",
        model: "model-usd",
        inputTokens: 1_000,
        outputTokens: 200,
      }),
      ...makeCallLines({
        turn: 1,
        step: 2,
        eventMs: today0500,
        finishMs: today0500,
        provider: "route-today",
        model: "model-cny",
        inputTokens: 2_000,
        outputTokens: 300,
      }),
      ...makeCallLines({
        turn: 1,
        step: 3,
        eventMs: nextMidnight,
        finishMs: nextMidnight,
        provider: "route-tomorrow",
        model: "model-usd",
        inputTokens: 9_000,
        outputTokens: 1_000,
      }),
    ]);

    const engine = new UsageStatsEngine({
      dshHome: dir,
      pricer: makeMixedCurrencyPricer(),
      now: () => fixedNow,
    });

    const todayStats = await engine.stats({ range: "today" });
    usageStatsSchema.parse(todayStats);

    assert.equal(todayStats.range, "today");
    assert.equal(todayStats.bins.length, 24);
    assert.equal(todayStats.bins[0].start, localMidnight);
    assert.equal(todayStats.bins[23].end, nextMidnight);

    // Only today's 2 calls (00:05 and 05:00) are included; yesterday 23:30 / 23:59:59.999 and tomorrow 00:00 are excluded
    assert.equal(todayStats.totals.requests, 2);
    assert.equal(todayStats.totals.input, 3_000);
    assert.equal(todayStats.totals.output, 500);
    assert.equal(todayStats.sessions, 1);
    assert.deepEqual(
      todayStats.providers.map((p) => p.provider),
      ["route-today"],
    );
    assert.deepEqual(
      todayStats.models.map((m) => m.id).sort(),
      ["route-today/model-cny", "route-today/model-usd"],
    );

    // Verify exact hourly bin placement: hour 0 (00:05) and hour 5 (05:00)
    assert.equal(todayStats.bins[0].requests, 1);
    assert.equal(todayStats.bins[0].input, 1_000);
    assert.equal(todayStats.bins[5].requests, 1);
    assert.equal(todayStats.bins[5].input, 2_000);
    for (let h = 0; h < 24; h += 1) {
      if (h !== 0 && h !== 5) {
        assert.equal(todayStats.bins[h].requests, 0, `expected hour ${h} to have 0 requests`);
      }
    }

    // Legacy "24h" input alias parses to "today" and produces identical today-only stats
    const parsedAlias = usageStatsInputSchema.parse({ range: "24h" });
    assert.equal(parsedAlias.range, "today");
    const aliasStats = await engine.stats(parsedAlias);
    assert.equal(aliasStats.range, "today");
    assert.equal(aliasStats.totals.requests, 2);
    assert.equal(aliasStats.bins[0].start, localMidnight);

    // Invalid range is still rejected
    assert.throws(() => usageStatsInputSchema.parse({ range: "48h" }));

    // Confirm yesterday's calls ARE still present in the cache and visible in "7d"
    const weekStats = await engine.stats({ range: "7d" });
    assert.equal(weekStats.totals.requests, 4);
    assert.equal(weekStats.sessions, 2);

    engine.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stats-bins preserves local calendar alignment across DST spring-forward and fall-back transitions", () => {
  const { execFileSync } = require("node:child_process");
  const script = `
    require(${JSON.stringify(path.join(__dirname, "register-typescript.cjs"))});
    const assert = require("node:assert/strict");
    const { buildCalendarBins, findBinIndex, localDayKey } = require(${JSON.stringify(path.join(__dirname, "../server/stats-bins.ts"))});

    // Spring-forward (2026-03-08, 23h day) and fall-back (2026-11-01, 25h day) in America/New_York
    const anchors = [
      new Date(2026, 2, 8, 15, 30, 0, 0).getTime(),
      new Date(2026, 10, 1, 15, 30, 0, 0).getTime(),
    ];
    for (const now of anchors) {
      for (const range of ["today", "24h", "7d", "30d"]) {
        const bins = buildCalendarBins(now, range);
        assert.ok(bins.length > 0);
        for (let i = 0; i < bins.length; i += 1) {
          if (i > 0) assert.equal(bins[i].start, bins[i - 1].end, range + " bin " + i + " must be contiguous");
          assert.ok(bins[i].end >= bins[i].start, range + " bin " + i + " must be monotonic");
        }
        if (range === "30d") {
          for (const bin of bins) {
            const d = new Date(bin.start);
            assert.equal(d.getHours(), 0, "30d bin start must stay at local 00:00 across DST");
            assert.equal(d.getMinutes(), 0);
          }
        }
        if (range === "7d") {
          for (const bin of bins) {
            const d = new Date(bin.start);
            assert.equal(d.getHours() % 6, 0, "7d bin start must stay on 6h local boundary across DST");
            assert.equal(d.getMinutes(), 0);
          }
        }
        if (range === "24h") {
          assert.equal(bins.length, 24);
          for (const bin of bins) {
            assert.equal(bin.end - bin.start, 3_600_000, "24h bins must stay 1 real hour each across DST");
          }
        }
        const idx = findBinIndex(bins, now);
        assert.ok(idx >= 0 && idx < bins.length, range + " must locate anchor timestamp");
        assert.equal(findBinIndex(bins, bins[0].start - 1), -1);
        assert.equal(findBinIndex(bins, bins[bins.length - 1].end), -1);
      }
    }
    assert.equal(localDayKey(anchors[0]), "2026-03-08");
    assert.equal(localDayKey(anchors[1]), "2026-11-01");
  `;
  execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    stdio: "pipe",
  });
});

// ---- [v0.4.2] unified usage engine: weekly quota window + Google email identities ----

const {
  usageRangeSchema,
  usageDailyInputSchema,
} = require("../shared/usage.ts");

/** Build one normalized Antigravity usage record consumed through a fake `AntigravityStatsAdapter`. */
function makeAgUsageRecord({
  at,
  conversationId,
  accountId = null,
  isSubagent = false,
  title = null,
  workspaceName = null,
  modelId = "gemini-pro",
  label = "Gemini Pro",
  pricingKey = "gemini-pro",
  input = 1_000,
  cached = 0,
  output = 100,
  firstToken = 1,
  generation = 2,
}) {
  return {
    at,
    conversationId,
    isSubagent,
    accountId,
    title,
    workspaceName,
    modelId,
    label,
    pricingKey,
    input,
    cached,
    output,
    firstToken,
    generation,
  };
}

/** Build a handcrafted WeeklyWindow matching `weeklyWindowSchema` from shared/antigravity/contracts. */
function makeWeeklyWindowFixture({ accountId, windowStart, windowEnd }) {
  const end = windowEnd ?? windowStart + 7 * 86_400_000;
  return {
    accountId,
    status: "active",
    windowStart,
    windowEnd: end,
    resetAt: end,
    pools: [
      { key: "gemini", label: "Gemini", status: "active", start: windowStart, resetAt: end },
      { key: "third-party", label: "Third-party", status: "unstarted", start: windowStart, resetAt: null },
    ],
  };
}

/** Fake `AntigravityStatsAdapter` that records every optional-method call the engine makes. */
function makeFakeAgAdapter({ records, calls, weekly, activeEmail, labels }) {
  const derivedLabels = {};
  for (const record of records) {
    if (record.accountId && !derivedLabels[record.accountId]) {
      derivedLabels[record.accountId] = record.accountId.split("@")[0];
    }
  }
  const adapter = {
    async allRecords() {
      calls.records += 1;
      return records;
    },
    accountLabels() {
      return labels ?? derivedLabels;
    },
  };
  if (weekly !== undefined) {
    adapter.weeklyWindow = (account, model, now) => {
      calls.weekly.push({ account, model, now });
      return weekly;
    };
  }
  if (activeEmail !== undefined) {
    adapter.activeAccountEmail = () => {
      calls.activeEmail += 1;
      return activeEmail;
    };
  }
  return adapter;
}

function makeAgAdapterCalls() {
  return { records: 0, weekly: [], activeEmail: 0 };
}

test("stats and daily share call prices across filters and refresh only changed data or pricing", async (context) => {
  const { PricingStore } = require("../server/pricing.ts");
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = new Date(2026, 4, 6, 12).getTime();
  const sessions = path.join(root, "sessions");
  const writeCall = (inputTokens) => writeSessionFile(sessions, "main.jsonl", [sessionHeader(), ...makeCallLines({
    eventMs: now - 1000, provider: "fixture", model: "fixture-rate", inputTokens, outputTokens: 0,
  })], { mtimeMs: now - inputTokens });
  writeCall(100);
  writeSessionFile(sessions, "child.jsonl", [sessionHeader({ delegationDepth: 1 }), ...makeCallLines({
    eventMs: now - 2000, provider: "other", model: "fixture-unpriced", inputTokens: 50,
  })]);
  const record = makeAgUsageRecord({
    at: now - 1000, conversationId: "conversation", accountId: "first", pricingKey: "fixture-rate",
    modelId: "fixture-rate", label: "Fixture", input: 101, output: 0,
  });
  const store = new PricingStore({ dshHome: root });
  context.after(() => store.dispose());
  const rates = { currency: "USD", input: 2, cached: 0, output: 0, longContextThreshold: 100, longInput: 4 };
  await store.update({ key: "fixture-rate", rates, usdToCnyRate: 7, displayCurrency: "USD" });
  let count = 0;
  const create = store.createResolver.bind(store);
  context.mock.method(store, "createResolver", () => {
    const resolver = create();
    return { ...resolver, priceCall(input) { count += 1; return resolver.priceCall(input); } };
  });
  const options = { dshHome: root, now: () => now, antigravityStats: { async allRecords() { return [{ ...record }]; } } };
  const engine = new UsageStatsEngine({ ...options, pricer: store });
  context.after(() => engine.dispose());
  const query = async (target, filters = {}, range = "7d") => Promise.all([
    target.stats({ range, ...filters }), target.daily(filters),
  ]);
  const [stats, daily] = await query(engine);
  assert.equal(stats.totals.pricedRequests, 2);
  assert.ok(Math.abs(stats.totals.cost - 604 / 1e6) < 1e-12);
  assert.equal(daily.summary.totalCost, stats.totals.cost);
  assert.equal(count, 3);
  for (const filters of [{}, { source: "dsh" }, { source: "antigravity", account: "first" },
    { scope: "subagent" }, { scope: "main", provider: "fixture" }, { model: "fixture-rate" },
    { source: "all", provider: "antigravity", model: "fixture-rate", account: "first" }]) {
    const reference = new UsageStatsEngine({ ...options, pricer: () => create() });
    assert.deepEqual(await query(engine, filters), await query(reference, filters));
    reference.dispose();
  }
  assert.equal(count, 3);
  record.accountId = "second";
  const [moved] = await query(engine, { account: "first" });
  assert.equal(moved.totals.requests, 0);
  assert.equal(count, 4);
  writeCall(102);
  const [edited] = await query(engine);
  assert.ok(Math.abs(edited.totals.cost - 812 / 1e6) < 1e-12);
  assert.equal(count, 5);
  await store.update({ key: "fixture-rate", rates: { ...rates, longInput: 8 } });
  const [, converted] = await query(engine, { currency: "CNY" });
  assert.ok(Math.abs(converted.summary.totalCost - 203 * 8 * 7 / 1e6) < 1e-12);
  assert.equal(count, 8);
  await store.update({ usdToCnyRate: 8 });
  const [updated] = await query(engine, { currency: "CNY" });
  assert.ok(Math.abs(updated.totals.cost - 203 * 8 * 8 / 1e6) < 1e-12);
  assert.equal(count, 11);
  now += 86_400_000;
  const [tomorrow, history] = await query(engine, { currency: "CNY" }, "today");
  assert.equal(tomorrow.totals.requests, 0);
  assert.equal(history.summary.totalCost, updated.totals.cost);
  assert.equal(count, 14);
});

test("same-ID regional prices stay distinct in usage rows, filters and locally seen pricing keys", async (context) => {
  const { createPricingResolver, OFFICIAL_PROVIDER_PRIORITY, parseModelsDevCatalog } = require("../shared/pricing.ts");
  const providers = OFFICIAL_PROVIDER_PRIORITY.slice(0, 2);
  const model = "fixture-2.1";
  const keys = providers.map((provider) => `${provider}/${model}`);
  const catalog = parseModelsDevCatalog(Object.fromEntries(providers.map((provider, index) => [provider, {
    models: { [model]: { cost: { input: index + 1, output: 1 } } },
  }])));
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  writeSessionFile(path.join(root, "sessions"), "regions.jsonl", [sessionHeader(),
    ...providers.flatMap((provider, index) => makeCallLines({
      provider, model, step: index + 1, eventMs: now - 1000, inputTokens: 1_000_000, outputTokens: 0,
    })),
  ]);
  const engine = new UsageStatsEngine({
    dshHome: root, now: () => now, pricer: createPricingResolver({ displayCurrency: "USD" }, catalog),
  });
  context.after(() => engine.dispose());
  const stats = await engine.stats({ range: "7d" });
  assert.equal(stats.totals.cost, 3);
  assert.equal(stats.models.length, 2);
  assert.deepEqual(new Set((await engine.seenPricingModels()).keys()), new Set(keys));
  for (const [index, key] of keys.entries()) {
    const row = stats.models.find((item) => item.id === key);
    assert.equal(row.pricingKey, key);
    assert.equal(row.cost, index + 1);
    assert.equal((await engine.daily({ model: key })).summary.totalCost, row.cost);
  }
});

test("Antigravity pricing keeps distinct variants separate from effort and worker aliases", () => {
  const { resolvePricingKey } = require("../shared/antigravity/pricing-defaults.ts");
  const { createPricingResolver } = require("../shared/pricing.ts");
  const resolver = createPricingResolver({ displayCurrency: "USD" });
  const base = "gemini-4-hydrogen";
  for (const suffix of ["audio", "realtime", "pro", "v2"]) {
    const model = `${base}-${suffix}`;
    assert.equal(resolvePricingKey(model, "Gemini 4 Hydrogen"), model);
    assert.equal(resolver.resolveRates(model, "antigravity"), null);
  }
  assert.notEqual(resolvePricingKey(null, "Gemini 4 Hydrogen (Audio)"), base);
  for (const alias of [`antigravity/${base}-xhigh`, "Gemini 4 Hydrogen (High)", "gemini-flash-worker-agy"]) {
    assert.equal(resolvePricingKey(alias), base);
    assert.equal(resolver.resolveRates(alias, "antigravity")?.pricingKey, base);
  }
  assert.equal(resolvePricingKey("gemini-pro-orchestrator-neon"), "gemini-4-neon");
  assert.equal(resolvePricingKey(null, "Orchestrator (Argon)"), "gemini-4-argon");
});

test("Antigravity stats, daily and seen models price the raw ID even with a collapsed pricing key", async (context) => {
  const { createPricingResolver } = require("../shared/pricing.ts");
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const base = "gemini-4-hydrogen";
  const audio = `${base}-audio`;
  const record = makeAgUsageRecord({
    conversationId: "fixture", at: now - 1000, modelId: `${base}-high`, label: "Gemini 4 Hydrogen",
    pricingKey: base, input: 1_000_000, output: 0,
  });
  const engine = new UsageStatsEngine({
    dshHome: root, now: () => now, pricer: createPricingResolver({ displayCurrency: "USD" }),
    antigravityStats: { async allRecords() { return [record]; } },
  });
  context.after(() => engine.dispose());
  assert.equal((await engine.stats({ range: "7d" })).totals.pricedRequests, 1);
  record.modelId = audio;
  assert.equal((await engine.daily()).summary.totalCost, null);
  const stats = await engine.stats({ range: "7d" });
  assert.equal(stats.totals.requests, 1);
  assert.equal(stats.totals.pricedRequests, 0);
  assert.equal(stats.models[0].pricingKey, audio);
  assert.deepEqual([...(await engine.seenPricingModels()).keys()], [audio]);
  engine.setPricer(createPricingResolver({ displayCurrency: "USD", overrides: {
    [audio]: { currency: "USD", input: 17, cached: 0, output: 0 },
  } }));
  assert.equal((await engine.daily()).summary.totalCost, 17);
  record.modelId = "gemini-flash-worker-agy";
  assert.equal((await engine.stats({ range: "7d" })).models[0].pricingKey, base);
});

test("Antigravity rows split identical labels by price and merge aliases in either input order", async (context) => {
  const { createPricingResolver } = require("../shared/pricing.ts");
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const base = "gemini-4-hydrogen";
  const audio = `${base}-audio`;
  const label = "Gemini 4 Hydrogen";
  const records = [`${base}-high`, "gemini-flash-worker-agy", audio].map((modelId, index) => makeAgUsageRecord({
    conversationId: `fixture-${index}`, at: now - 1000, modelId, label, pricingKey: base,
    input: 1_000_000, output: 0,
  }));
  const engine = new UsageStatsEngine({
    dshHome: root, now: () => now, pricer: createPricingResolver({ displayCurrency: "USD" }),
    antigravityStats: { async allRecords() { return records; } },
  });
  context.after(() => engine.dispose());
  const stats = async (model) => usageStatsSchema.parse(await engine.stats({ range: "7d", model }));
  const checkFilter = async (model, requests, cost) => {
    const filtered = await stats(model);
    const daily = await engine.daily({ model });
    assert.equal(filtered.totals.requests, requests, model);
    assert.equal(filtered.totals.cost, cost ?? 0, model);
    assert.equal(daily.summary.totalRequests, requests, model);
    assert.equal(daily.summary.totalCost, cost, model);
  };
  const initial = await stats();
  assert.equal(initial.totals.requests, 3);
  assert.equal(initial.totals.pricedRequests, 2);
  assert.equal(initial.models.length, 2);
  const [effortRow, audioRow] = initial.models;
  assert.notEqual(effortRow.id, audioRow.id);
  assert.equal(effortRow.pricingKey, base);
  assert.equal(effortRow.priced, "full");
  assert.equal(effortRow.requests, 2);
  assert.equal(audioRow.pricingKey, audio);
  assert.equal(audioRow.priced, "none");
  assert.equal(audioRow.requests, 1);
  await checkFilter(effortRow.id, 2, 3);
  await checkFilter(audioRow.id, 1, null);
  records.reverse();
  assert.deepEqual((await stats()).models, initial.models);
  engine.setPricer(createPricingResolver({ displayCurrency: "USD", overrides: {
    [audio]: { currency: "USD", input: 17, cached: 0, output: 0 },
  } }));
  const priced = await stats();
  assert.equal(priced.totals.cost, 20);
  assert.deepEqual(priced.models.map(row => [row.id, row.pricingKey, row.cost]), [
    [effortRow.id, base, 3], [audioRow.id, audio, 17],
  ]);
  await checkFilter(effortRow.id, 2, 3);
  await checkFilter(audioRow.id, 1, 17);
  await checkFilter(label, 3, 20);
  await checkFilter(`antigravity/${label}`, 3, 20);
  await checkFilter(`${base}-high`, 1, 1.5);
  await checkFilter(`antigravity/${audio}`, 1, 17);
  records[1].label = "Worker";
  assert.deepEqual((await stats()).models, priced.models);
  records.reverse();
  assert.deepEqual((await stats()).models, priced.models);
});

test("scheduled rates use each call timestamp when a step crosses the effective boundary", async (context) => {
  const { createPricingResolver } = require("../shared/pricing.ts");
  const { ANTIGRAVITY_DEFAULT_PRICING } = require("../shared/antigravity/pricing-defaults.ts");
  const scheduled = ANTIGRAVITY_DEFAULT_PRICING.find((entry) => entry.scheduled?.length);
  const change = scheduled.scheduled[0];
  const boundary = Date.parse(change.effectiveFrom);
  const records = [boundary - 1, boundary].map((at, index) => makeAgUsageRecord({
    conversationId: `fixture-${index}`, at, modelId: scheduled.key, pricingKey: scheduled.key, input: 1_000_000, output: 0,
  }));
  const root = makeTempDir();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const estimates = [];
  const engine = new UsageStatsEngine({
    dshHome: root, now: () => boundary + 1000, pricer: createPricingResolver({ displayCurrency: "USD" }),
    antigravityStats: {
      async allRecords() { return records; },
      weeklyEstimates(account, price) {
        for (const record of records) {
          estimates.push(price(record.pricingKey, record.input, record.cached, record.output, record.at));
        }
        return [];
      },
    },
  });
  context.after(() => engine.dispose());
  assert.equal((await engine.stats({ range: "7d" })).totals.cost, scheduled.rates.input + change.rates.input);
  assert.equal((await engine.stats({ range: "weekly" })).totals.cost, scheduled.rates.input + change.rates.input);
  assert.deepEqual(estimates, [
    { cost: scheduled.rates.input, priced: true },
    { cost: change.rates.input, priced: true },
  ]);
  records[0].at = boundary;
  assert.equal((await engine.daily()).summary.totalCost, 2 * change.rates.input);
});

test("[v0.4.2] usage contracts accept the weekly range and email-length account identities", () => {
  assert.equal(usageRangeSchema.parse("weekly"), "weekly");
  assert.throws(() => usageRangeSchema.parse("48h"));

  // Longest legal identity: exactly 254 characters (`usageIdentitySchema` max).
  const maxEmail = "a" + "x".repeat(240) + "@example.test";
  assert.equal(maxEmail.length, 254);
  const parsedWeekly = usageStatsInputSchema.parse({ range: "weekly", account: maxEmail });
  assert.equal(parsedWeekly.range, "weekly");
  assert.equal(parsedWeekly.account, maxEmail);

  // 255 characters and empty identities are rejected.
  const tooLong = "a" + "x".repeat(241) + "@example.test";
  assert.equal(tooLong.length, 255);
  assert.throws(() => usageStatsInputSchema.parse({ range: "weekly", account: tooLong }));
  assert.throws(() => usageStatsInputSchema.parse({ range: "weekly", account: "" }));

  // `usageDailyInputSchema` widens `account` to the same email capability.
  const parsedDaily = usageDailyInputSchema.parse({ account: maxEmail });
  assert.equal(parsedDaily.account, maxEmail);
  assert.throws(() => usageDailyInputSchema.parse({ account: tooLong }));
});

test("[v0.4.2] unified engine weekly range follows the adapter quota window and bins inside it", async () => {
  const dir = makeTempDir("paseo-usage-weekly-");
  try {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
    // 69.5h span -> 12 six-hour bins, so the trailing bucket is deliberately short.
    const windowStart = fixedNow - 3 * 86_400_000 + 90 * 60_000;
    const accountEmail = "alice@example.test";
    const handcraftedWindow = makeWeeklyWindowFixture({ accountId: accountEmail, windowStart });
    const inside = [
      makeAgUsageRecord({ at: windowStart, conversationId: "conv-weekly-a", accountId: accountEmail, input: 1_000, output: 100 }),
      makeAgUsageRecord({ at: windowStart + 2 * 3_600_000, conversationId: "conv-weekly-a", accountId: accountEmail, input: 2_000, output: 200 }),
      makeAgUsageRecord({ at: fixedNow - 3_600_000, conversationId: "conv-weekly-b", accountId: accountEmail, input: 3_000, output: 300 }),
    ];
    const outside = [
      makeAgUsageRecord({ at: windowStart - 1, conversationId: "conv-weekly-old", accountId: accountEmail, input: 900_000, output: 90_000 }),
      makeAgUsageRecord({ at: fixedNow + 1, conversationId: "conv-weekly-future", accountId: accountEmail, input: 800_000, output: 80_000 }),
    ];
    const calls = makeAgAdapterCalls();
    const adapter = makeFakeAgAdapter({ records: [...inside, ...outside], calls, weekly: handcraftedWindow, activeEmail: accountEmail });
    const engine = new UsageStatsEngine({ dshHome: dir, antigravityStats: adapter, now: () => fixedNow });
    try {
      const result = await engine.stats({ range: "weekly", source: "antigravity" });
      usageStatsSchema.parse(result);

      // Quota window + active identity pass through unchanged, with the injected clock forwarded.
      assert.deepEqual(result.weeklyWindow, handcraftedWindow);
      assert.equal(result.activeAccountEmail, accountEmail);
      assert.equal(calls.weekly.length, 1);
      assert.equal(calls.weekly[0].now, fixedNow);
      assert.equal(calls.activeEmail, 1);

      // The rolling axis is anchored at the quota window start and ends at `now`.
      assert.equal(result.range, "weekly");
      assert.ok(result.binMs > 0);
      assert.ok(result.bins.length > 0 && result.bins.length <= 33);
      assert.equal(result.bins[0].start, windowStart);
      assert.equal(result.bins[result.bins.length - 1].end, fixedNow);
      for (let i = 1; i < result.bins.length; i += 1) {
        assert.equal(result.bins[i].start, result.bins[i - 1].end, `weekly bin ${i} must be contiguous`);
      }

      // Only records inside [windowStart, now] count; both ends are inclusive.
      assert.equal(result.totals.requests, 3);
      assert.equal(result.totals.input, 6_000);
      assert.equal(result.totals.output, 600);
      assert.equal(result.sessions, 2);
      assert.deepEqual(result.accounts.map((account) => account.id), [accountEmail]);
      assert.equal(result.bins.reduce((sum, bin) => sum + bin.requests, 0), 3);
      assert.equal(result.bins[0].requests, 2);
      assert.equal(result.bins[result.bins.length - 1].requests, 1);
      assert.deepEqual(result.topConversations.map((conv) => conv.id).sort(), ["conv-weekly-a", "conv-weekly-b"]);
      assert.ok(result.topConversations.every((conv) => conv.accounts !== undefined));
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[v0.4.2] unified engine weekly range falls back to the trailing 7 days without a quota window", async () => {
  const dir = makeTempDir("paseo-usage-weekly-fallback-");
  try {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
    const accountEmail = "bob@example.test";
    const records = [
      makeAgUsageRecord({ at: fixedNow - 3_600_000, conversationId: "conv-fallback-recent", accountId: accountEmail }),
      makeAgUsageRecord({ at: fixedNow - 6 * 86_400_000, conversationId: "conv-fallback-six-days", accountId: accountEmail }),
      makeAgUsageRecord({ at: fixedNow - 8 * 86_400_000, conversationId: "conv-fallback-too-old", accountId: accountEmail }),
    ];
    const calls = makeAgAdapterCalls();
    // No weeklyWindow / activeAccountEmail: the engine must degrade gracefully.
    const adapter = makeFakeAgAdapter({ records, calls });
    const engine = new UsageStatsEngine({ dshHome: dir, antigravityStats: adapter, now: () => fixedNow });
    try {
      const result = await engine.stats({ range: "weekly", source: "antigravity" });
      usageStatsSchema.parse(result);

      const fallbackStart = fixedNow - 7 * 86_400_000;
      assert.ok(Math.abs(result.bins[0].start - fallbackStart) <= result.binMs, "fallback window must start about 7 days back");
      assert.equal(result.bins[result.bins.length - 1].end, fixedNow);
      assert.ok(result.bins.length > 0 && result.bins.length <= 33);
      assert.equal(result.weeklyWindow, null);
      assert.equal(result.activeAccountEmail, undefined);

      // The 8-day-old record falls outside the fallback window.
      assert.equal(result.totals.requests, 2);
      assert.deepEqual(
        result.topConversations.map((conv) => conv.id).sort(),
        ["conv-fallback-recent", "conv-fallback-six-days"],
      );
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[v0.4.2] unified engine filters antigravity rows by account email and reports conversation identities", async () => {
  const dir = makeTempDir("paseo-usage-ag-accounts-");
  try {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
    const emailA = "alice@example.test";
    const emailB = "bob@example.test";
    const records = [
      makeAgUsageRecord({ at: fixedNow - 3_600_000, conversationId: "conv-a", accountId: emailA, input: 1_000, output: 100 }),
      makeAgUsageRecord({ at: fixedNow - 2 * 3_600_000, conversationId: "conv-shared", accountId: emailA, input: 2_000, output: 200 }),
      makeAgUsageRecord({ at: fixedNow - 3 * 3_600_000, conversationId: "conv-b", accountId: emailB, input: 3_000, output: 300 }),
      makeAgUsageRecord({ at: fixedNow - 4 * 3_600_000, conversationId: "conv-shared", accountId: emailB, input: 4_000, output: 400 }),
    ];
    const calls = makeAgAdapterCalls();
    const adapter = makeFakeAgAdapter({
      records,
      calls,
      labels: { [emailA]: "Alice", [emailB]: "Bob" },
    });
    const engine = new UsageStatsEngine({ dshHome: dir, antigravityStats: adapter, now: () => fixedNow });
    try {
      const filtered = await engine.stats({ range: "7d", account: emailA, source: "antigravity" });
      usageStatsSchema.parse(filtered);

      // Only alice's calls contribute to the filtered totals.
      assert.equal(filtered.totals.requests, 2);
      assert.equal(filtered.totals.input, 3_000);
      assert.equal(filtered.totals.output, 300);
      assert.equal(filtered.sessions, 2);

      // Account chips are built before the account filter, so both identities stay switchable.
      assert.deepEqual(filtered.accounts.map((account) => account.id).sort(), [emailA, emailB]);
      assert.equal(filtered.accounts.find((account) => account.id === emailA).label, "Alice");

      // Conversations that no longer contribute are dropped...
      assert.deepEqual(filtered.topConversations.map((conv) => conv.id).sort(), ["conv-a", "conv-shared"]);
      // ...but a conversation that ran under both identities reports both (sorted, stable).
      const shared = filtered.topConversations.find((conv) => conv.id === "conv-shared");
      assert.deepEqual(shared.accounts, [emailA, emailB]);
      assert.deepEqual(shared.accounts, [...shared.accounts].sort());
      const solo = filtered.topConversations.find((conv) => conv.id === "conv-a");
      assert.deepEqual(solo.accounts, [emailA]);

      // Unfiltered stats keep every record and the same multi-identity attribution.
      const all = await engine.stats({ range: "7d", source: "antigravity" });
      usageStatsSchema.parse(all);
      assert.equal(all.totals.requests, 4);
      assert.equal(all.sessions, 3);
      assert.deepEqual(
        all.topConversations.find((conv) => conv.id === "conv-shared").accounts,
        [emailA, emailB],
      );
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[v0.4.2] usageDaily filters antigravity records by account email", async () => {
  const dir = makeTempDir("paseo-usage-ag-daily-");
  try {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
    const emailA = "alice@example.test";
    const emailB = "bob@example.test";
    const records = [
      makeAgUsageRecord({ at: fixedNow - 3_600_000, conversationId: "conv-daily-a1", accountId: emailA, input: 1_000, output: 100 }),
      makeAgUsageRecord({ at: fixedNow - 2 * 3_600_000, conversationId: "conv-daily-a2", accountId: emailA, input: 2_000, output: 200 }),
      makeAgUsageRecord({ at: fixedNow - 3 * 3_600_000, conversationId: "conv-daily-b1", accountId: emailB, input: 9_000, output: 900 }),
    ];
    const calls = makeAgAdapterCalls();
    const adapter = makeFakeAgAdapter({ records, calls });
    const engine = new UsageStatsEngine({ dshHome: dir, antigravityStats: adapter, now: () => fixedNow });
    try {
      const filtered = await engine.daily({ source: "antigravity", account: emailA });
      usageDailySchema.parse(filtered);
      assert.equal(filtered.summary.totalRequests, 2);
      assert.equal(filtered.summary.totalTokens, 1_100 + 2_200);
      assert.equal(filtered.summary.activeDays, 1);
      assert.deepEqual(filtered.days.map((day) => day.date), [localDayKey(fixedNow)]);
      assert.equal(filtered.days[0].requests, 2);
      assert.equal(filtered.days[0].input, 3_000);
      assert.equal(filtered.days[0].output, 300);

      // Control: without the account filter every record is aggregated.
      const all = await engine.daily({ source: "antigravity" });
      usageDailySchema.parse(all);
      assert.equal(all.summary.totalRequests, 3);
      assert.equal(all.summary.totalTokens, 3_300 + 9_900);

      // Unknown identities yield an empty (but schema-valid) rollup.
      const unknown = await engine.daily({ source: "antigravity", account: "nobody@example.test" });
      usageDailySchema.parse(unknown);
      assert.equal(unknown.summary.totalRequests, 0);
      assert.deepEqual(unknown.days, []);
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[v0.4.2] top conversation attribution ignores filtered-out accounts for accountId and lastAt", async () => {
  const dir = makeTempDir("paseo-usage-ag-top-attribution-");
  try {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
    const emailA = "alice@example.test";
    const emailB = "bob@example.test";
    const t1 = fixedNow - 2 * 3_600_000; // A record: earlier, smaller token count.
    const t2 = fixedNow - 3_600_000; // B record: later, larger token count.
    const records = [
      makeAgUsageRecord({ at: t1, conversationId: "conv-shared", accountId: emailA, input: 1_000, output: 100 }),
      makeAgUsageRecord({ at: t2, conversationId: "conv-shared", accountId: emailB, input: 9_000, output: 900 }),
      makeAgUsageRecord({ at: fixedNow - 4 * 3_600_000, conversationId: "conv-a-only", accountId: emailA, input: 2_000, output: 200 }),
    ];
    const calls = makeAgAdapterCalls();
    const adapter = makeFakeAgAdapter({ records, calls, labels: { [emailA]: emailA, [emailB]: emailB } });
    const engine = new UsageStatsEngine({ dshHome: dir, antigravityStats: adapter, now: () => fixedNow });
    try {
      // Filtered to alice: bob's later record must not leak its accountId or advance `lastAt`.
      const filtered = await engine.stats({ range: "7d", source: "antigravity", account: emailA });
      usageStatsSchema.parse(filtered);
      assert.equal(filtered.totals.requests, 2);
      const sharedFiltered = filtered.topConversations.find((conv) => conv.id === "conv-shared");
      assert.equal(sharedFiltered.accountId, emailA);
      assert.equal(sharedFiltered.accountLabel, emailA);
      assert.equal(sharedFiltered.lastAt, new Date(t1).toISOString());
      assert.deepEqual(sharedFiltered.accounts, [emailA, emailB]);
      assert.equal(sharedFiltered.requests, 1);

      // Unfiltered: the first passing record wins the identity, the latest record advances `lastAt`.
      const all = await engine.stats({ range: "7d", source: "antigravity" });
      usageStatsSchema.parse(all);
      assert.equal(all.totals.requests, 3);
      const sharedAll = all.topConversations.find((conv) => conv.id === "conv-shared");
      assert.equal(sharedAll.accountId, emailA);
      assert.equal(sharedAll.accountLabel, emailA);
      assert.equal(sharedAll.lastAt, new Date(t2).toISOString());
      assert.deepEqual(sharedAll.accounts, [emailA, emailB]);
      assert.equal(sharedAll.requests, 2);
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSessionJsonl aligns assistant/attempt, retry boundaries, same-step replacement, stream fallback and legacy formats with DSH token-meter", () => {
  const base = 1_760_100_000_000;
  const textChunk = (time, text) => ({ type: "chunk", time, chunk: { type: "text-delta", text } });
  const usageChunk = (time, usage) => ({ type: "chunk", time, chunk: { type: "usage", usage } });
  const sumTokens = (calls) =>
    calls.reduce((acc, c) => acc + c.input + c.cached + (c.cacheWrite ?? 0) + c.output, 0);

  // 1. Retried step: attempt stream usage (last usage chunk wins) + llm/retry-started + final message = 120 + 50 = 170.
  const attemptUsage = { inputTokens: 100, outputTokens: 8, cacheReadTokens: 12, totalTokens: 120 };
  const finalUsage = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
  const retriedLines = [
    sessionHeader({ id: "retry-1" }),
    { type: "step/start", seq: 0, time: base, data: { turn: 1, step: 1 } },
    { type: "request/context", seq: 1, time: base + 10, data: { provider: "configured", model: "requested-model" } },
    // Non-canonical key order exercises `lineMayBeRelevant` fallback for `assistant/attempt`.
    JSON.stringify({
      seq: 2,
      time: base + 1_000,
      data: {
        turn: 1,
        step: 1,
        stream: [
          textChunk(base + 500, "partial"),
          usageChunk(base + 800, { inputTokens: 10, outputTokens: 1 }),
          usageChunk(base + 1_000, attemptUsage),
        ],
      },
      type: "assistant/attempt",
    }),
    { type: "llm/retry", seq: 3, time: base + 1_010, data: { turn: 1, step: 1, retryId: "r1", retry: 1 } },
    // Non-canonical key order for `llm/retry-started` as well.
    JSON.stringify({ seq: 4, time: base + 2_000, data: { turn: 1, step: 1, retryId: "r1", retry: 1 }, type: "llm/retry-started" }),
    {
      type: "assistant/message",
      seq: 5,
      time: base + 3_500,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", id: "a1", source: { provider: "configured", model: "requested-model" }, content: [{ type: "text", text: "OK" }] },
        stream: [textChunk(base + 2_500, "OK"), usageChunk(base + 3_500, finalUsage)],
        usage: finalUsage,
      },
    },
  ];
  const retried = parseSessionJsonl(
    retriedLines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"),
    base,
  );
  assert.equal(retried.calls.length, 2);
  assert.equal(sumTokens(retried.calls), 170);
  assert.equal(retried.calls[0].provider, "configured");
  assert.equal(retried.calls[0].model, "requested-model");
  assert.equal(retried.calls[0].input, 100);
  assert.equal(retried.calls[0].cached, 12);
  assert.equal(retried.calls[0].output, 8);
  assert.equal(retried.calls[0].firstTokenSec, 0.5);
  assert.equal(retried.calls[1].input, 40);
  assert.equal(retried.calls[1].output, 10);
  // Retried call TTFT is measured from `llm/retry-started` (base + 2000 -> base + 2500 = 0.5s), not initial step/start.
  assert.equal(retried.calls[1].firstTokenSec, 0.5);

  // 2. Same-step replacement (no `llm/retry-started` or mismatched step): final replaces attempt -> 1 call, 50 tokens.
  const sameStep = parseSessionJsonl(
    retriedLines
      .filter((l) => {
        const s = typeof l === "string" ? l : JSON.stringify(l);
        return !s.includes('"llm/retry');
      })
      .map((l) => (typeof l === "string" ? l : JSON.stringify(l)))
      .join("\n"),
    base,
  );
  assert.equal(sameStep.calls.length, 1);
  assert.equal(sumTokens(sameStep.calls), 50);

  const mismatchedRetry = parseSessionJsonl(
    retriedLines
      .map((l) => {
        if (typeof l === "string" && l.includes("llm/retry-started")) {
          return JSON.stringify({ type: "llm/retry-started", seq: 4, time: base + 2_000, data: { turn: 1, step: 2, retryId: "r1", retry: 1 } });
        }
        return typeof l === "string" ? l : JSON.stringify(l);
      })
      .join("\n"),
    base,
  );
  assert.equal(mismatchedRetry.calls.length, 1);
  assert.equal(sumTokens(mismatchedRetry.calls), 50);

  // 2b. DSH token-meter v3 (0.4.0-rc.1+): an assistant/attempt with a `finish` chunk
  // closes the replacement slot even without `llm/retry-started`, so the next message adds.
  const finishedAttemptLines = [
    sessionHeader({ id: "retry-finished-attempt" }),
    { type: "request/context", seq: 0, time: base, data: { provider: "configured", model: "requested-model" } },
    {
      type: "assistant/attempt",
      seq: 1,
      time: base + 1_000,
      data: {
        turn: 1,
        step: 1,
        stream: [
          textChunk(base + 500, "partial"),
          usageChunk(base + 900, attemptUsage),
          { type: "chunk", time: base + 1_000, chunk: { type: "finish" } },
        ],
      },
    },
    {
      type: "assistant/message",
      seq: 2,
      time: base + 2_000,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", id: "a2", source: { provider: "configured", model: "requested-model" }, content: [{ type: "text", text: "OK" }] },
        usage: finalUsage,
      },
    },
  ];
  const finishedAttempt = parseSessionJsonl(
    finishedAttemptLines.map((l) => JSON.stringify(l)).join("\n"),
    base,
  );
  assert.equal(finishedAttempt.calls.length, 2);
  assert.equal(sumTokens(finishedAttempt.calls), 170);

  // 3. Multiple retries, no-usage attempt, legacy attempt top-level usage, and message stream usage fallback.
  const multiLines = [
    sessionHeader({ id: "retry-multi" }),
    { type: "request/context", seq: 0, time: base, data: { provider: "prov-a", model: "model-a" } },
    { type: "assistant/attempt", seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, { inputTokens: 100, outputTokens: 10 })] } },
    { type: "llm/retry-started", seq: 2, time: base + 110, data: { turn: 1, step: 1, retryId: "r1", retry: 1 } },
    { type: "assistant/attempt", seq: 3, time: base + 150, data: { turn: 1, step: 1, stream: [textChunk(base + 140, "no usage")] } },
    { type: "llm/retry-started", seq: 4, time: base + 160, data: { turn: 1, step: 1, retryId: "r1", retry: 2 } },
    { type: "assistant/attempt", seq: 5, time: base + 200, data: { turn: 1, step: 1, usage: { inputTokens: 60, outputTokens: 5 } } },
    { type: "llm/retry-started", seq: 6, time: base + 210, data: { turn: 1, step: 1, retryId: "r1", retry: 3 } },
    {
      type: "assistant/message",
      seq: 7,
      time: base + 300,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        stream: [
          textChunk(base + 250, "ok"),
          usageChunk(base + 270, { inputTokens: 1, outputTokens: 1 }),
          usageChunk(base + 300, { inputTokens: 40, outputTokens: 15 }),
        ],
      },
    },
  ];
  const multi = parseSessionJsonl(multiLines.map((l) => JSON.stringify(l)).join("\n"), base);
  assert.equal(multi.calls.length, 3);
  assert.equal(sumTokens(multi.calls), 230);

  // 4. Same-step edge cases: no-usage message preserves attempt; zero-usage message clears attempt;
  // identical usage message upgrades metadata without duplicating; unkeyed legacy messages append independently.
  const edgeLines = [
    sessionHeader({ id: "retry-edges" }),
    { type: "request/context", seq: 0, time: base, data: { provider: "ctx-p", model: "ctx-m" } },
    // Step 1: attempt 120, then no-usage message -> preserves 120.
    { type: "assistant/attempt", seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, attemptUsage)] } },
    { type: "assistant/message", seq: 2, time: base + 150, data: { turn: 1, step: 1, message: { role: "assistant", content: [] }, stream: [] } },
    // Step 2: attempt 120, then explicit zero-usage message -> cleared (0 calls for step 2).
    { type: "assistant/attempt", seq: 3, time: base + 200, data: { turn: 1, step: 2, stream: [usageChunk(base + 200, attemptUsage)] } },
    { type: "assistant/message", seq: 4, time: base + 250, data: { turn: 1, step: 2, usage: { inputTokens: 0, outputTokens: 0 }, stream: [] } },
    // Step 3: attempt 50, then identical-usage message with finish response -> still 1 call, upgraded provider/model.
    { type: "assistant/attempt", seq: 5, time: base + 300, data: { turn: 1, step: 3, stream: [usageChunk(base + 300, finalUsage)] } },
    {
      type: "assistant/message",
      seq: 6,
      time: base + 350,
      data: {
        turn: 1,
        step: 3,
        usage: finalUsage,
        stream: [
          { type: "chunk", time: base + 350, chunk: { type: "finish", replayState: { response: { provider: "fin-p", model: "fin-m" } } } },
        ],
      },
    },
    // Legacy unkeyed messages (no turn/step): each appends independently without overwriting step 3 or each other.
    { type: "assistant/message", seq: 7, time: base + 400, data: { usage: { inputTokens: 10, outputTokens: 5 }, stream: [] } },
    { type: "assistant/message", seq: 8, time: base + 450, data: { usage: { inputTokens: 20, outputTokens: 5 }, stream: [] } },
  ];
  const edges = parseSessionJsonl(edgeLines.map((l) => JSON.stringify(l)).join("\n"), base);
  assert.equal(edges.calls.length, 4);
  assert.equal(edges.calls[0].input, 100); // step 1 preserved
  assert.equal(edges.calls[1].provider, "fin-p"); // step 3 upgraded without duplicating
  assert.equal(edges.calls[1].model, "fin-m");
  assert.equal(edges.calls[1].input, 40);
  assert.equal(edges.calls[2].input, 10); // legacy unkeyed 1
  assert.equal(edges.calls[3].input, 20); // legacy unkeyed 2
  assert.equal(sumTokens(edges.calls), 120 + 50 + 15 + 25);
});

test("seeded fork session isolates retry/replacement state from inherited prefix while inheriting route metadata", () => {
  const base = 1_760_200_000_000;
  const usageChunk = (time, usage) => ({ type: "chunk", time, chunk: { type: "usage", usage } });
  const lines = [
    sessionHeader({ id: "fork-retry", origin: "subagent", delegationDepth: 1, isSeeded: true }),
    { type: "request/context", seq: 0, time: base - 10_000, data: { provider: "inherited-prov", model: "inherited-model", contextWindow: 128_000 } },
    // Parent prefix has a retry attempt & message on (turn: 1, step: 1) that must NOT count or affect child's (1, 1).
    { type: "assistant/attempt", seq: 1, time: base - 9_000, data: { turn: 1, step: 1, stream: [usageChunk(base - 9_000, { inputTokens: 9000, outputTokens: 900 })] } },
    { type: "llm/retry-started", seq: 2, time: base - 8_500, data: { turn: 1, step: 1, retryId: "p1", retry: 1 } },
    { type: "assistant/message", seq: 3, time: base - 8_000, data: { turn: 1, step: 1, usage: { inputTokens: 8000, outputTokens: 800 }, stream: [] } },
    { type: "session/end-seed", seq: 4, time: base - 7_000, data: { inherited: true } },
    // Child-owned retry on same (turn: 1, step: 1) without a fresh request/context.
    { type: "assistant/attempt", seq: 5, time: base - 2_000, data: { turn: 1, step: 1, stream: [usageChunk(base - 2_000, { inputTokens: 100, outputTokens: 10 })] } },
    { type: "llm/retry-started", seq: 6, time: base - 1_500, data: { turn: 1, step: 1, retryId: "c1", retry: 1 } },
    { type: "assistant/message", seq: 7, time: base - 1_000, data: { turn: 1, step: 1, usage: { inputTokens: 40, outputTokens: 5 }, stream: [] } },
  ];
  const parsed = parseSessionJsonl(lines.map((l) => JSON.stringify(l)).join("\n"), base);
  assert.equal(parsed.isSubagent, true);
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0].provider, "inherited-prov");
  assert.equal(parsed.calls[0].model, "inherited-model");
  assert.equal(parsed.calls[0].input, 100);
  assert.equal(parsed.calls[1].input, 40);
  assert.equal(parsed.calls.reduce((n, c) => n + c.input + c.output, 0), 155);
});

test("engine invalidates stale v2 cache and re-indexes retried attempts into v3", async (context) => {
  const dir = makeTempDir();
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionsDir = path.join(dir, "sessions");
  const cachePath = usageCachePath(dir);
  const fixedNow = new Date(2026, 10, 20, 14, 30, 0, 0).getTime();
  const relPath = "proj-r/sess-retry/session.jsonl";
  const filePath = writeSessionFile(
    sessionsDir,
    relPath,
    [
      sessionHeader({ id: "sess-retry" }),
      { type: "request/context", seq: 0, time: fixedNow - 10_000, data: { provider: "configured", model: "requested-model" } },
      {
        type: "assistant/attempt",
        seq: 1,
        time: fixedNow - 9_000,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: "chunk", time: fixedNow - 9_000, chunk: { type: "usage", usage: { inputTokens: 100, outputTokens: 8, cacheReadTokens: 12 } } }],
        },
      },
      { type: "llm/retry-started", seq: 2, time: fixedNow - 8_500, data: { turn: 1, step: 1, retryId: "r1", retry: 1 } },
      {
        type: "assistant/message",
        seq: 3,
        time: fixedNow - 8_000,
        data: { turn: 1, step: 1, usage: { inputTokens: 40, outputTokens: 10 }, stream: [] },
      },
    ],
    { mtimeMs: fixedNow - 60_000 },
  );
  const stat = fs.statSync(filePath);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  // Pre-seed a stale v2 cache with matching mtime/size that missed the failed attempt (only 50 tokens).
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      version: 2,
      files: {
        [relPath]: {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          isSubagent: false,
          calls: [{ at: fixedNow - 8_000, provider: "configured", model: "requested-model", input: 40, cached: 0, output: 10 }],
        },
      },
    }),
  );

  const engine = new UsageStatsEngine({ dshHome: dir, pricer: UNPRICED_PRICER, now: () => fixedNow });
  context.after(() => engine.dispose());
  const report = await engine.refresh();
  assert.equal(report.parsed, 1);
  const stats = await engine.stats({ range: "today" });
  assert.equal(stats.totals.requests, 2);
  assert.equal(stats.totals.totalTokens, 170);
  const upgraded = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  assert.equal(upgraded.version, 3);
});

test("parseSessionJsonl keeps keyed slot across unkeyed rows, enforces safe-int buckets, and guards per-call retry TTFT", () => {
  const base = 1_760_300_000_000;
  const textChunk = (time, text) => ({ type: "chunk", time, chunk: { type: "text-delta", text } });
  const usageChunk = (time, usage) => ({ type: "chunk", time, chunk: { type: "usage", usage } });

  // 1. keyed(1,1) -> unkeyed -> same keyed(1,1) replacement: preserves replacement slot and orders calls by final settlement time.
  const interleavedReplace = parseSessionJsonl(
    [
      sessionHeader({ id: "interleaved-replace" }),
      { type: "request/context", seq: 0, time: base, data: { provider: "p", model: "m" } },
      { type: "assistant/attempt", seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, { inputTokens: 100, outputTokens: 20 })] } },
      { type: "assistant/message", seq: 2, time: base + 200, data: { usage: { inputTokens: 25, outputTokens: 5 }, stream: [] } },
      { type: "assistant/message", seq: 3, time: base + 300, data: { turn: 1, step: 1, usage: { inputTokens: 40, outputTokens: 10 }, stream: [] } },
    ].map((e) => JSON.stringify(e)).join("\n"),
    base,
  );
  assert.equal(interleavedReplace.calls.length, 2);
  assert.deepEqual(
    interleavedReplace.calls.map((c) => ({ at: c.at, input: c.input, output: c.output })),
    [
      { at: base + 200, input: 25, output: 5 },
      { at: base + 300, input: 40, output: 10 },
    ],
  );

  // 2. keyed(1,1) -> unkeyed -> same keyed(1,1) zero-usage replacement: removes keyed call, keeps unkeyed.
  const interleavedZero = parseSessionJsonl(
    [
      sessionHeader({ id: "interleaved-zero" }),
      { type: "assistant/attempt", seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, { inputTokens: 100, outputTokens: 20 })] } },
      { type: "assistant/message", seq: 2, time: base + 200, data: { usage: { inputTokens: 25, outputTokens: 5 }, stream: [] } },
      { type: "assistant/message", seq: 3, time: base + 300, data: { turn: 1, step: 1, usage: { inputTokens: 0, outputTokens: 0 }, stream: [] } },
    ].map((e) => JSON.stringify(e)).join("\n"),
    base,
  );
  assert.equal(interleavedZero.calls.length, 1);
  assert.equal(interleavedZero.calls[0].at, base + 200);
  assert.equal(interleavedZero.calls[0].input, 25);

  // 3. Safe non-negative integer bucket validation + legacy partial-field compatibility:
  // malformed samples (negative, fractional, non-safe integer) must not pollute or zero out valid usage.
  const validated = parseSessionJsonl(
    [
      sessionHeader({ id: "safe-int" }),
      { type: "assistant/attempt", seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, { inputTokens: 80, outputTokens: 20 })] } },
      { type: "assistant/message", seq: 2, time: base + 110, data: { turn: 1, step: 1, usage: { inputTokens: -1, outputTokens: 0 }, stream: [] } },
      { type: "assistant/message", seq: 3, time: base + 120, data: { turn: 1, step: 1, usage: { inputTokens: 1.5, outputTokens: 10 }, stream: [] } },
      { type: "assistant/message", seq: 4, time: base + 130, data: { turn: 1, step: 1, usage: { inputTokens: Number.MAX_SAFE_INTEGER + 2, outputTokens: 10 }, stream: [] } },
      // Legacy partial-field logs (only inputTokens or only outputTokens present) stay accepted.
      { type: "assistant/message", seq: 5, time: base + 200, data: { turn: 1, step: 2, usage: { inputTokens: 15 }, stream: [] } },
      { type: "assistant/message", seq: 6, time: base + 300, data: { turn: 1, step: 3, usage: { outputTokens: 9 }, stream: [] } },
    ].map((e) => JSON.stringify(e)).join("\n"),
    base,
  );
  assert.deepEqual(
    validated.calls.map((c) => ({ input: c.input, output: c.output })),
    [
      { input: 80, output: 20 },
      { input: 15, output: 0 },
      { input: 0, output: 9 },
    ],
  );

  // 4. Per-call retry TTFT: active-step retry after a no-usage failure excludes backoff wait,
  // while stray/mismatched/backwards llm/retry-started events cannot overwrite stepStarts.
  const ttft = parseSessionJsonl(
    [
      sessionHeader({ id: "retry-ttft" }),
      // Stray retry-started for a step that never had step/start must not invent a start time.
      { type: "llm/retry-started", seq: 0, time: base - 5_000, data: { turn: 9, step: 9, retryId: "stray", retry: 1 } },
      { type: "step/start", seq: 1, time: base, data: { turn: 1, step: 1 } },
      // First attempt fails with no usage, then waits 5s backoff before retry-started at base + 5000.
      { type: "assistant/attempt", seq: 2, time: base + 500, data: { turn: 1, step: 1, stream: [] } },
      { type: "llm/retry-started", seq: 3, time: base + 5_000, data: { turn: 1, step: 1, retryId: "r1", retry: 1 } },
      // Backwards timestamp and mismatched step retry-started must be ignored.
      { type: "llm/retry-started", seq: 4, time: base + 1_000, data: { turn: 1, step: 1, retryId: "r-back", retry: 2 } },
      { type: "llm/retry-started", seq: 5, time: base + 5_200, data: { turn: 1, step: 2, retryId: "r-other", retry: 1 } },
      {
        type: "assistant/message",
        seq: 6,
        time: base + 6_500,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 30, outputTokens: 10 },
          stream: [textChunk(base + 5_400, "ok")],
        },
      },
      // Step 9:9 never had step/start, so its firstTokenSec stays undefined despite the stray retry-started above.
      {
        type: "assistant/message",
        seq: 7,
        time: base + 7_000,
        data: {
          turn: 9,
          step: 9,
          usage: { inputTokens: 10, outputTokens: 5 },
          stream: [textChunk(base + 6_900, "x")],
        },
      },
    ].map((e) => JSON.stringify(e)).join("\n"),
    base,
  );
  assert.equal(ttft.calls.length, 2);
  assert.equal(ttft.calls[0].firstTokenSec, 0.4); // (base + 5400 - (base + 5000)) / 1000
  assert.equal(ttft.calls[1].firstTokenSec, undefined);
});
