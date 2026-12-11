const test = require("node:test");
const assert = require("node:assert/strict");
const {
  INDICATOR_STEP_MS,
  MAX_60HZ_FRAME_INTERVAL_MS,
  advanceFrameBudget,
  getIndicatorSteps,
} = require("../client/stream-reveal.ts");

const {
  INK_CALM_FRAME_INTERVAL_MS,
  INK_FAST_FRAME_INTERVAL_MS,
  INK_FRAME_INTERVAL_MS,
  INK_LOOKAHEAD_CHARS,
  INK_WAVE_MAX_WIDTH,
  INK_WAVE_MIN_WIDTH,
  INK_WAVE_WIDTH,
  applyInlineStylesToRuns,
  buildWaveInkRuns,
  computeBreathingFrameIntervalMs,
  createLiveStreamTracker,
  dynamicLookaheadForWave,
  hasGenUiFence,
  inkChromeAlpha,
  isStandaloneMarkdownImage,
  parseInkBlock,
  parseSimpleInlineSpans,
  sanitizeStreamingMarkdownPrefix,
  selectVisibleWaveBlocks,
  shouldStreamAssistantMessage,
  snapUtf16GraphemeBoundary,
  splitStreamingMarkdownBlocks,
  stepDynamicWaveWidth,
  stepRevealPacer,
  stepSmoothHeight,
  updateStreamingMarkdownBlocks,
} = require("../client/assistant-stream-blocks.ts");

test("hasGenUiFence detects ui/app fences (closed or streaming) and ignores normal code fences", () => {
  assert.equal(hasGenUiFence("Plain prose response"), false);
  assert.equal(hasGenUiFence("```ts\nconst x = 1;\n```"), false);
  assert.equal(hasGenUiFence("```ui\nCard(\"Hi\", [])\n```"), true);
  assert.equal(hasGenUiFence("Opening sentence\n\n```app\n<html>"), true);
  assert.equal(hasGenUiFence("~~~UI\nCard(\"Hi\", [])"), true);
  assert.equal(hasGenUiFence("````md\n```ui\nCard(\"demo\", [])\n```\n````"), false);
});

test("isStandaloneMarkdownImage matches only standalone markdown images", () => {
  assert.equal(isStandaloneMarkdownImage("![alt](https://example.com/a.png)"), true);
  assert.equal(isStandaloneMarkdownImage("  ![chart](/tmp/a.png \"title\")  "), true);
  assert.equal(isStandaloneMarkdownImage("See ![alt](https://example.com/a.png)"), false);
});

test("shouldStreamAssistantMessage gates live and settled-from-live replies while leaving history native", () => {
  assert.equal(shouldStreamAssistantMessage("Hello world", "streaming"), true);
  assert.equal(shouldStreamAssistantMessage("Hello world", "complete"), false);
  assert.equal(shouldStreamAssistantMessage("Hello world", "complete", true), true);
  assert.equal(shouldStreamAssistantMessage("   \n  ", "streaming"), false);
  assert.equal(shouldStreamAssistantMessage("```ui\nCard(\"x\", [])", "streaming"), false);
  assert.equal(shouldStreamAssistantMessage("```ui\nCard(\"x\", [])", "complete", true), false);
  assert.equal(shouldStreamAssistantMessage("![img](/tmp/a.png)", "streaming"), false);

  const tracker = createLiveStreamTracker();
  tracker.remember("msg-1", "这是一段正在实时流式输出的中文回复内容。");
  assert.equal(tracker.has("msg-1", "这是一段正在实时流式输出的中文回复内容。完整版"), true);
  assert.equal(tracker.has(undefined, "这是一段正在实时流式输出的中文回复内容。完整版"), true);
  assert.equal(tracker.has("msg-old", "历史消息从未流式出现过的内容"), false);
  tracker.clear();
  assert.equal(tracker.has("msg-1", "这是一段正在实时流式输出的中文回复内容。"), false);
});

test("parseInkBlock tracks exact bodyStart/bodyEnd for headings, lists, blockquotes, and code fences", () => {
  const h = parseInkBlock("### 标题文字", 10);
  assert.deepEqual(h, {
    kind: "heading",
    level: 3,
    text: "标题文字",
    bodyStart: 14,
    bodyEnd: 18,
  });

  const b = parseInkBlock("- 列表内容", 20);
  assert.deepEqual(b, {
    kind: "bullet",
    marker: "•",
    text: "列表内容",
    bodyStart: 22,
    bodyEnd: 26,
  });

  const c = parseInkBlock("```ts\nconst x = 1;\n```", 30);
  assert.deepEqual(c, {
    kind: "code",
    text: "const x = 1;",
    bodyStart: 36,
    bodyEnd: 48,
  });

  const boldLine = parseInkBlock("包含 **加粗** 和 `code` 的行", 0);
  assert.deepEqual(boldLine, {
    kind: "paragraph",
    text: "包含 加粗 和 code 的行",
    bodyStart: 0,
    bodyEnd: 15,
    spans: [
      { text: "包含 ", style: "plain", start: 0, end: 3 },
      { text: "加粗", style: "bold", start: 3, end: 5 },
      { text: " 和 ", style: "plain", start: 5, end: 8 },
      { text: "code", style: "code", start: 8, end: 12 },
      { text: " 的行", style: "plain", start: 12, end: 15 },
    ],
  });
  assert.equal(parseInkBlock("包含 [链接](https://example.com) 的行", 0), null);
  assert.equal(parseInkBlock("| a | b |", 0), null);
});

test("buildWaveInkRuns produces 0->1 smoothstep gradient plus bounded ~1-line transparent lookahead", () => {
  const line = "这是一段用来测试单行透明预排版占位和连续零到一墨水晕染效果的中文段落，行高步进柔和。";
  const runs = buildWaveInkRuns(line, 0, 12, 0, 16, INK_LOOKAHEAD_CHARS);
  assert.ok(runs.length >= 3, `expected gradient + transparent lookahead, got ${runs.length}`);
  // Bounded ~1-line lookahead stays well shorter than full multi-line paragraph so new blocks never jump +79pt.
  const reconstructed = runs.map((r) => r.text).join("");
  assert.ok(
    reconstructed.length > 12 && reconstructed.length <= 12 + INK_LOOKAHEAD_CHARS + 6,
    `expected bounded ~1-line lookahead, got len=${reconstructed.length}`,
  );
  assert.equal(line.startsWith(reconstructed), true);
  // Last run must be pure transparent pre-layout lookahead (`alpha === 0`).
  assert.equal(runs[runs.length - 1].alpha, 0);
  // Opacities strictly decrease across the wave front into transparent lookahead.
  for (let i = 1; i < runs.length; i += 1) {
    assert.ok(runs[i].alpha < runs[i - 1].alpha, `expected monotonic alpha drop at ${i}`);
  }
  // Once settled past wave width, collapses into a single plain string (`alpha === 1`).
  const settled = buildWaveInkRuns(line, 0, line.length + 16, 0, 16, INK_LOOKAHEAD_CHARS);
  assert.deepEqual(settled, [{ text: line, alpha: 1 }]);
  // `settledFloor` protects already-revealed prefix from dimming back after a pause.
  const protectedRuns = buildWaveInkRuns(line, 0, 10, 10, 16, INK_LOOKAHEAD_CHARS);
  assert.equal(protectedRuns[0].alpha, 1);
  assert.equal(protectedRuns[0].text, line.slice(0, 10));
});

test("snapUtf16GraphemeBoundary never splits surrogate pairs, ZWJ emoji sequences, or flag pairs", () => {
  assert.equal("A🚀B".slice(0, snapUtf16GraphemeBoundary("A🚀B", 2)), "A🚀");
  const family = "Hi 👨‍👩‍👧!";
  assert.equal(family.slice(0, snapUtf16GraphemeBoundary(family, 4)), "Hi 👨‍👩‍👧");
  const flag = "Go 🇨🇳 now";
  assert.equal(snapUtf16GraphemeBoundary(flag, 5), 7);
  assert.equal(flag.slice(0, snapUtf16GraphemeBoundary(flag, 5)), "Go 🇨🇳");
});

test("sanitizeStreamingMarkdownPrefix withholds partial closing fences and bare heading hashes", () => {
  assert.equal(
    sanitizeStreamingMarkdownPrefix("```ts\nconst x = 1;\n``"),
    "```ts\nconst x = 1;",
  );
  assert.equal(sanitizeStreamingMarkdownPrefix("Intro\n\n###"), "Intro\n");
  assert.equal(sanitizeStreamingMarkdownPrefix("Intro\n\n### 标题"), "Intro\n\n### 标题");
});

test("stepRevealPacer self-regulates speed from backlog without caps and is frame-rate invariant", () => {
  assert.equal(INK_FRAME_INTERVAL_MS, 28);
  // Calm opening chunk starts smoothly without jumping.
  const firstCalm = stepRevealPacer(0, 0, 20, 33, false, INK_WAVE_WIDTH);
  assert.ok(firstCalm.rateCps >= 40 && firstCalm.rateCps <= 70, `expected calm opening ramp, got ${firstCalm.rateCps}`);

  // Huge burst has no artificial speed cap: scales cleanly past 1500 cps proportional to backlog.
  let burstRate = 0;
  for (let i = 0; i < 20; i += 1) {
    burstRate = stepRevealPacer(0, burstRate, 800, 33, false, INK_WAVE_WIDTH).rateCps;
  }
  assert.ok(burstRate > 2500, `expected uncapped backlog-proportional burst rate, got ${burstRate}`);

  // Frame-rate invariance: two 16.5ms steps match one 33ms step closely.
  const oneStep = stepRevealPacer(100, 120, 400, 33, false, INK_WAVE_WIDTH);
  const half1 = stepRevealPacer(100, 120, 400, 16.5, false, INK_WAVE_WIDTH);
  const half2 = stepRevealPacer(half1.cursorUtf16, half1.rateCps, 400, 16.5, false, INK_WAVE_WIDTH);
  assert.ok(
    Math.abs(oneStep.rateCps - half2.rateCps) < 25,
    `expected frame-rate invariant rate (${oneStep.rateCps} vs ${half2.rateCps})`,
  );

  // A 300-char remaining tail after `isComplete` finishes in <= 0.6s (<= 18 frames at 33ms).
  let tailCursor = 900;
  let tailRate = 300;
  let tailFrames = 0;
  for (let i = 0; i < 40; i += 1) {
    const next = stepRevealPacer(tailCursor, tailRate, 1200, 33, true, INK_WAVE_WIDTH);
    tailCursor = next.cursorUtf16;
    tailRate = next.rateCps;
    tailFrames += 1;
    if (tailCursor >= 1200 + INK_WAVE_WIDTH) break;
  }
  assert.equal(tailCursor, 1200 + INK_WAVE_WIDTH);
  assert.ok(tailFrames <= 18, `expected prompt <=0.6s post-complete settle, got ${tailFrames} frames`);

  assert.equal(inkChromeAlpha(10, 10), 0);
  assert.equal(inkChromeAlpha(22, 10, 12), 1);

  let cursor = 0;
  let rate = 0;
  const target = 200;
  for (let i = 0; i < 200; i += 1) {
    const next = stepRevealPacer(cursor, rate, target, 33, false, INK_WAVE_WIDTH);
    assert.ok(next.cursorUtf16 >= cursor, "cursor must be monotonic");
    cursor = next.cursorUtf16;
    rate = next.rateCps;
    if (cursor >= target + INK_WAVE_WIDTH) break;
  }
  assert.equal(cursor, target + INK_WAVE_WIDTH);
  assert.equal(rate, 0);
});

test("splitStreamingMarkdownBlocks and selectVisibleWaveBlocks reuse prefix references O(log N)", () => {
  const md = "# Title\n\nPlain line\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
  const blocks = splitStreamingMarkdownBlocks(md);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].ink?.kind, "heading");
  assert.equal(blocks[1].ink?.kind, "paragraph");
  assert.equal(blocks[2].ink?.kind, "code");
  assert.equal(blocks[3].ink, null);

  assert.equal(selectVisibleWaveBlocks(blocks, 0, md.length).length, 0);
  const firstOnly = selectVisibleWaveBlocks(blocks, blocks[0].ink.bodyStart + 1, md.length);
  assert.equal(firstOnly.length, 1);
  assert.equal(firstOnly[0], blocks[0]);

  const upToCode = selectVisibleWaveBlocks(blocks, blocks[2].ink.bodyStart + 1, md.length);
  assert.equal(upToCode.length, 3);
  assert.equal(upToCode[0], blocks[0]);
  assert.equal(upToCode[1], blocks[1]);
  assert.equal(upToCode[2], blocks[2]);

  assert.equal(selectVisibleWaveBlocks(blocks, md.length, md.length), blocks);
});

test("updateStreamingMarkdownBlocks matches full splitStreamingMarkdownBlocks across every prefix and reuses settled block references", () => {
  const richDoc = [
    "# 标题一",
    "",
    "普通段落第一行，包含中文与 English。",
    "紧贴的下一行",
    "",
    "- 列表项一",
    "  列表续行一",
    "- 列表项二",
    "",
    "> 引用第一行",
    "> 引用第二行",
    "",
    "ColA | ColB",
    "| --- | --- |",
    "| 1 | 2 |",
    "| 3 | 4 |",
    "",
    "```ts",
    "const a = 1;",
    "",
    "function add(x: number, y: number) {",
    "  return x + y;",
    "}",
    "```",
    "",
    "$$",
    "E = mc^2",
    "$$",
    "",
    "收尾总结。",
  ].join("\n");

  let prevText = "";
  let prevBlocks = [];
  let referenceReuseCount = 0;

  for (let len = 1; len <= richDoc.length; len += 1) {
    const nextText = richDoc.slice(0, len);
    const nextBlocks = updateStreamingMarkdownBlocks(prevText, prevBlocks, nextText);
    const fullBlocks = splitStreamingMarkdownBlocks(nextText);
    assert.deepEqual(nextBlocks, fullBlocks, `mismatch at prefix len=${len}`);
    if (prevBlocks.length >= 3 && nextBlocks.length >= prevBlocks.length) {
      if (nextBlocks[0] === prevBlocks[0]) referenceReuseCount += 1;
    }
    prevText = nextText;
    prevBlocks = nextBlocks;
  }

  assert.ok(referenceReuseCount > 100, `expected settled prefix references to be reused, got ${referenceReuseCount}`);

  // Shrinking or unrelated text safely falls back to a full split.
  const shrunk = updateStreamingMarkdownBlocks(prevText, prevBlocks, "# 标题一\n\n新内容");
  assert.deepEqual(shrunk, splitStreamingMarkdownBlocks("# 标题一\n\n新内容"));

  // Pipe-containing paragraph directly followed by a table separator exercises the step-back path.
  const stepBackDoc = "# Head\n\nA | B\n| --- | --- |\n| x | y |";
  let sbText = "";
  let sbBlocks = [];
  for (let len = 1; len <= stepBackDoc.length; len += 1) {
    const next = stepBackDoc.slice(0, len);
    sbBlocks = updateStreamingMarkdownBlocks(sbText, sbBlocks, next);
    assert.deepEqual(sbBlocks, splitStreamingMarkdownBlocks(next), `step-back mismatch at len=${len}`);
    sbText = next;
  }

  // CRLF inputs safely fall back to full normalization.
  const crlf = "First\r\n\r\nSecond\r\nThird";
  assert.deepEqual(
    updateStreamingMarkdownBlocks("First\r\n", splitStreamingMarkdownBlocks("First\r\n"), crlf),
    splitStreamingMarkdownBlocks(crlf),
  );
});

test("parseSimpleInlineSpans and applyInlineStylesToRuns stream bold/code spans without falling back to whole-block jumps", () => {
  // Unclosed mid-stream bold/code still streams smoothly instead of flipping to RichMarkdownBlock.
  const midBold = parseSimpleInlineSpans("前面 **正在输");
  assert.deepEqual(midBold, {
    text: "前面 正在输",
    spans: [
      { text: "前面 ", style: "plain", start: 0, end: 3 },
      { text: "正在输", style: "bold", start: 3, end: 6 },
    ],
  });
  const midCode = parseSimpleInlineSpans("查看 `assistant-str");
  assert.deepEqual(midCode, {
    text: "查看 assistant-str",
    spans: [
      { text: "查看 ", style: "plain", start: 0, end: 3 },
      { text: "assistant-str", style: "code", start: 3, end: 16 },
    ],
  });

  // Backticked identifiers with underscores, JSX tags, pipes, or tildes + range tildes stay on ink wave.
  const techLine = parseSimpleInlineSpans(
    "调用 `read_file` 与 `INK_WAVE_WIDTH`（约 300ms ~ 1s），在 `<View>` 下处理 `|` 符号。",
  );
  assert.ok(techLine !== null, "technical inline code and range tildes must stay on smooth ink-wave path");
  assert.equal(techLine.spans.filter((s) => s.style === "code").length, 4);

  // Complex inline Markdown outside backticks (links, math, strikethrough, HTML) delegates to host Markdown.
  assert.equal(parseSimpleInlineSpans("看 [文档](https://a.b)"), null);
  assert.equal(parseSimpleInlineSpans("公式 $x+1$"), null);
  assert.equal(parseSimpleInlineSpans("删除 ~~旧文案~~ 内容"), null);
  assert.equal(parseSimpleInlineSpans("斜体 _emphasis_ 文本"), null);

  // Applying inline styles onto alpha runs preserves exact text and monotonic alphas.
  const parsed = parseSimpleInlineSpans("这是 **重点强调** 与 `code` 示例段落");
  assert.ok(parsed);
  const rawRuns = buildWaveInkRuns(parsed.text, 0, 10, 0, 12, INK_LOOKAHEAD_CHARS);
  const styledRuns = applyInlineStylesToRuns(rawRuns, parsed.spans);
  assert.equal(
    styledRuns.map((r) => r.text).join(""),
    rawRuns.map((r) => r.text).join(""),
  );
  assert.ok(styledRuns.some((r) => r.style === "bold"));
  assert.ok(styledRuns.some((r) => r.style === "code"));
});

test("stepSmoothHeight chases line/block growth monotonically without overshoot and settles smoothly", () => {
  let h = 42;
  let v = 0;
  const target = 63; // +21pt line wrap
  let frames = 0;
  for (let i = 0; i < 40; i += 1) {
    const step = stepSmoothHeight(h, v, target, 33);
    assert.ok(step.height >= h, `height must be monotonic at frame ${i}`);
    assert.ok(step.height <= target, `height must never overshoot target at frame ${i}`);
    if (i === 0) {
      // First frame should ease in smoothly instead of jumping +21pt at once.
      assert.ok(step.height - h > 0.5 && step.height - h < 6, `unexpected first-frame delta=${step.height - h}`);
    }
    h = step.height;
    v = step.velocity;
    frames += 1;
    if (step.settled) break;
  }
  assert.equal(h, target);
  assert.equal(v, 0);
  assert.ok(frames >= 5 && frames <= 20, `expected smooth ~0.2-0.6s settle, got ${frames} frames`);

  // Shrink or zero-delta snaps immediately without lingering.
  const shrunk = stepSmoothHeight(120, 40, 80, 33);
  assert.deepEqual(shrunk, { height: 80, velocity: 0, settled: true });
});

test("stepDynamicWaveWidth and computeBreathingFrameIntervalMs self-regulate wave lines and cadence", () => {
  // Slow streaming converges to a compact ~1.4-1.7 line wave.
  let slowW = INK_WAVE_WIDTH;
  for (let i = 0; i < 40; i += 1) slowW = stepDynamicWaveWidth(slowW, 40, 33);
  assert.ok(slowW >= INK_WAVE_MIN_WIDTH && slowW <= 44, `expected compact slow wave, got ${slowW}`);

  // Fast streaming (~240-380 cps) smoothly blooms to ~3.8-5.5 lines via tanh soft knee.
  let fastW = slowW;
  for (let i = 0; i < 30; i += 1) fastW = stepDynamicWaveWidth(fastW, 380, 33);
  assert.ok(fastW >= 120 && fastW <= INK_WAVE_MAX_WIDTH, `expected wide burst wave, got ${fastW}`);

  // Extreme burst approaches asymptotic ceiling without blurring the whole screen.
  let extremeW = fastW;
  for (let i = 0; i < 40; i += 1) extremeW = stepDynamicWaveWidth(extremeW, 3000, 33);
  assert.ok(extremeW <= INK_WAVE_MAX_WIDTH && extremeW >= 155, `expected soft ceiling, got ${extremeW}`);

  // Stationary horizontal ink breathes down to battery-friendly 22..30fps.
  const calmMs = computeBreathingFrameIntervalMs({
    rateCps: 30,
    waveWidth: slowW,
    heightVelPtPerSec: 0,
    heightGapPt: 0,
  });
  assert.ok(
    calmMs >= 34 && calmMs <= INK_CALM_FRAME_INTERVAL_MS,
    `expected slow stationary ink to breathe down to ~22-29fps, got ${calmMs}ms`,
  );

  const normalHorizontalMs = computeBreathingFrameIntervalMs({
    rateCps: 180,
    waveWidth: 80,
    heightVelPtPerSec: 0,
    heightGapPt: 0,
  });
  assert.equal(normalHorizontalMs, INK_FRAME_INTERVAL_MS);

  // Active vertical height glide (new line wrap or upward velocity) automatically wakes 60fps.
  const wrapWakeMs = computeBreathingFrameIntervalMs({
    rateCps: 80,
    waveWidth: 50,
    heightVelPtPerSec: 0,
    heightGapPt: 21,
  });
  assert.equal(wrapWakeMs, INK_FAST_FRAME_INTERVAL_MS);

  const glideMs = computeBreathingFrameIntervalMs({
    rateCps: 120,
    waveWidth: 66,
    heightVelPtPerSec: 120,
    heightGapPt: 10,
  });
  assert.equal(glideMs, INK_FAST_FRAME_INTERVAL_MS);

  // Lookahead scales cleanly within bounds.
  assert.ok(dynamicLookaheadForWave(slowW) < dynamicLookaheadForWave(fastW));
  assert.ok(dynamicLookaheadForWave(fastW) <= 44);
});

test("advanceFrameBudget strictly caps all display refresh rates at <= 60Hz without 60Hz jitter drops", () => {
  // Across 60/70/90/120/144/240Hz displays, 1 second of vsync ticks emits <= 61 frames (t=0..1000ms inclusive -> <=60 intervals/sec).
  for (const hz of [60, 70, 90, 120, 144, 240]) {
    const stepMs = 1000 / hz;
    let lastEmit = null;
    let emitted = 0;
    for (let t = 0; t < 1000; t += stepMs) {
      const frame = advanceFrameBudget(lastEmit, t, 8); // even an aggressive 8ms caller is capped to 60Hz
      if (frame) {
        lastEmit = frame.frameAtMs;
        emitted += 1;
      }
    }
    assert.ok(
      emitted >= 55 && emitted <= 61,
      `expected 60Hz cap on ${hz}Hz display, got ${emitted} frames/sec`,
    );
  }

  // Standard 60Hz display with minor -0.4ms vsync jitter must not drop frames.
  let jitterEmit = null;
  let jitterCount = 0;
  const jitterStep = MAX_60HZ_FRAME_INTERVAL_MS - 0.35;
  for (let i = 0; i < 30; i += 1) {
    const frame = advanceFrameBudget(jitterEmit, i * jitterStep, MAX_60HZ_FRAME_INTERVAL_MS);
    if (frame) {
      jitterEmit = frame.frameAtMs;
      jitterCount += 1;
    }
  }
  assert.equal(jitterCount, 30, "minor 60Hz vsync jitter must not drop frames");

  // 30Hz indicator cadence emits ~30 frames/sec on a 120Hz ProMotion display.
  let calmEmit = null;
  let calmCount = 0;
  for (let t = 0; t < 1000; t += 1000 / 120) {
    const frame = advanceFrameBudget(calmEmit, t, INDICATOR_STEP_MS);
    if (frame) {
      calmEmit = frame.frameAtMs;
      calmCount += 1;
    }
  }
  assert.ok(calmCount >= 29 && calmCount <= 31, `expected 30Hz cadence on 120Hz screen, got ${calmCount}`);
  assert.equal(getIndicatorSteps(900), 27);
  assert.equal(getIndicatorSteps(1500), 45);
});
