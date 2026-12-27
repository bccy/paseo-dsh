const test = require("node:test");
const assert = require("node:assert/strict");
const {
  INDICATOR_STEP_MS,
  MAX_60HZ_FRAME_INTERVAL_MS,
  advanceFrameBudget,
  buildInkTrailSegments,
  getIndicatorSteps,
  splitRowStreamProgress,
  visibleSummaryCodePoints,
} = require("../client/stream-reveal.ts");

const {
  INK_ALPHA_MERGE_TOLERANCE,
  INK_CALM_FRAME_INTERVAL_MS,
  INK_FAST_FRAME_INTERVAL_MS,
  INK_FRAME_INTERVAL_MS,
  INK_GRID_CELL_CHARS,
  INK_LOOKAHEAD_CHARS,
  INK_LOOKAHEAD_GRID_CHARS,
  INK_LOOKAHEAD_MAX_CHARS,
  INK_LOOKAHEAD_MIN_CHARS,
  INK_WAVE_MAX_WIDTH,
  INK_WAVE_MIN_WIDTH,
  INK_WAVE_WIDTH,
  NATIVE_SCROLL_MIN_STEP_PT,
  PARAGRAPH_LOOKAHEAD_MAX_CHARS,
  PARAGRAPH_LOOKAHEAD_MIN_CHARS,
  SUBLINE_LEAD_LINES,
  applyInlineStylesToRuns,
  buildWaveInkRuns,
  commonDisplayPrefixLen,
  computeNativeLineFloorTargets,
  countVisibleWaveBlocks,
  createLiveStreamTracker,
  dynamicLookaheadForWave,
  dynamicParagraphLookaheadForWave,
  hasGenUiFence,
  inkChromeAlpha,
  isStandaloneMarkdownImage,
  parseInkBlock,
  parseSimpleInlineSpans,
  quantizeInkAlpha,
  quantizeNativeScrollHeight,
  recordPauseTailWave,
  resolveBlockLookaheadChars,
  retainedDisplayPrefixAfterMarkupStrip,
  sanitizeStreamingMarkdownPrefix,
  shouldStreamAssistantMessage,
  snapUtf16GraphemeBoundary,
  splitStreamingMarkdownBlocks,
  stepDynamicWaveWidth,
  stepHeightWithFloor,
  stepLinearHeight,
  stepRevealPacer,
  stepSmoothHeight,
  stepTailWaves,
  totalBlockDisplayLength,
  updateStreamingMarkdownBlocks,
} = require("../client/assistant-stream-blocks.ts");

test("long summaries retain the original Unicode reveal, visible budget and full handoff", () => {
  for (const prefix of ["a", "🚀", "字🐱‍👤🇨🇳", "Z".repeat(95) + "🌙"]) {
    const text = prefix.repeat(60) + "后续内容".repeat(1000);
    const chars = Array.from(text);
    assert.deepEqual(visibleSummaryCodePoints(text), chars.slice(0, 48));
    for (const cursor of [0, 0.1, 10, 47.5, 48, 51, 55, 90, Infinity]) {
      const progress = splitRowStreamProgress("运行", text, cursor);
      assert.deepEqual(progress, splitRowStreamProgress("运行", chars.slice(0, 48).join(""), cursor));
      const segments = buildInkTrailSegments(text, progress.summaryProgress);
      if (Number.isFinite(progress.summaryProgress)) {
        assert.deepEqual(segments, buildInkTrailSegments(chars.slice(0, 100).join(""), progress.summaryProgress));
      } else {
        assert.equal(segments[0].text, text);
      }
    }
  }
});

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
  // Plain inline links stream on ink wave (link style), then hand off to host Markdown when complete.
  assert.deepEqual(parseInkBlock("包含 [链接](https://example.com) 的行", 0, true), {
    kind: "paragraph",
    text: "包含 链接 的行",
    bodyStart: 0,
    bodyEnd: 8,
    spans: [
      { text: "包含 ", style: "plain", start: 0, end: 3 },
      { text: "链接", style: "link", start: 3, end: 5 },
      { text: " 的行", style: "plain", start: 5, end: 8 },
    ],
  });
  assert.equal(parseInkBlock("包含 [链接](https://example.com) 的行", 0, false), null);
  assert.equal(parseInkBlock("包含 [**链接**](https://example.com) 的行", 0, true), null);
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
  assert.equal(INK_FRAME_INTERVAL_MS, 1000 / 60);
  // Calm opening chunk starts smoothly without jumping.
  const firstCalm = stepRevealPacer(0, 0, 20, 33, false, INK_WAVE_WIDTH);
  assert.ok(firstCalm.rateCps >= 40 && firstCalm.rateCps <= 70, `expected calm opening ramp, got ${firstCalm.rateCps}`);

  // Huge burst has no artificial speed cap: scales cleanly proportional to backlog.
  let burstRate = 0;
  for (let i = 0; i < 20; i += 1) {
    burstRate = stepRevealPacer(0, burstRate, 800, 33, false, INK_WAVE_WIDTH).rateCps;
  }
  assert.ok(burstRate > 2000, `expected uncapped backlog-proportional burst rate at 800 backlog, got ${burstRate}`);
  let largerBurstRate = burstRate;
  for (let i = 0; i < 20; i += 1) {
    largerBurstRate = stepRevealPacer(0, largerBurstRate, 1200, 33, false, INK_WAVE_WIDTH).rateCps;
  }
  assert.ok(
    largerBurstRate > 3000,
    `expected uncapped backlog-proportional burst rate at 1200 backlog, got ${largerBurstRate}`,
  );

  // Frame-rate invariance: two 16.5ms steps match one 33ms step closely.
  const oneStep = stepRevealPacer(100, 120, 400, 33, false, INK_WAVE_WIDTH);
  const half1 = stepRevealPacer(100, 120, 400, 16.5, false, INK_WAVE_WIDTH);
  const half2 = stepRevealPacer(half1.cursorUtf16, half1.rateCps, 400, 16.5, false, INK_WAVE_WIDTH);
  assert.ok(
    Math.abs(oneStep.rateCps - half2.rateCps) < 25,
    `expected frame-rate invariant rate (${oneStep.rateCps} vs ${half2.rateCps})`,
  );

  // A 300-char remaining tail after `isComplete` glides smoothly to finish in <= 1.2s (<= 36 frames at 33ms)
  // without slamming straight to the bottom in 0.2s.
  let tailCursor = 900;
  let tailRate = 300;
  let tailFrames = 0;
  for (let i = 0; i < 45; i += 1) {
    const next = stepRevealPacer(tailCursor, tailRate, 1200, 33, true, INK_WAVE_WIDTH);
    tailCursor = next.cursorUtf16;
    tailRate = next.rateCps;
    tailFrames += 1;
    if (tailCursor >= 1200 + INK_WAVE_WIDTH) break;
  }
  assert.equal(tailCursor, 1200 + INK_WAVE_WIDTH);
  assert.ok(tailFrames >= 12 && tailFrames <= 36, `expected smooth ~0.4-1.2s post-complete glide, got ${tailFrames} frames`);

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

test("splitStreamingMarkdownBlocks and countVisibleWaveBlocks track prefix counts O(log N)", () => {
  const md = "# Title\n\nPlain line\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
  const blocks = splitStreamingMarkdownBlocks(md);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].ink?.kind, "heading");
  assert.equal(blocks[1].ink?.kind, "paragraph");
  assert.equal(blocks[2].ink?.kind, "code");
  assert.equal(blocks[3].ink, null);

  const totalDisp = totalBlockDisplayLength(blocks);
  assert.equal(countVisibleWaveBlocks(blocks, 0, totalDisp), 0);
  assert.equal(countVisibleWaveBlocks(blocks, blocks[0].displayStart + 1, totalDisp), 1);
  assert.equal(countVisibleWaveBlocks(blocks, blocks[2].displayStart + 1, totalDisp), 3);
  assert.equal(countVisibleWaveBlocks(blocks, totalDisp, totalDisp), blocks.length);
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

  // Complex inline Markdown outside backticks (formatted links, completed links, math, strikethrough, HTML) delegates to host Markdown.
  assert.equal(parseSimpleInlineSpans("看 [文档](https://a.b)", false), null);
  assert.equal(parseSimpleInlineSpans("看 [**文档**](https://a.b)", true), null);
  assert.equal(parseSimpleInlineSpans("公式 $x+1$"), null);
  assert.equal(parseSimpleInlineSpans("删除 ~~旧文案~~ 内容"), null);
  assert.equal(parseSimpleInlineSpans("斜体 _emphasis_ 文本"), null);

  // Bold inline code (**`code`**) and strict CommonMark *italic* stay on smooth ink-wave path.
  const boldCode = parseSimpleInlineSpans("专为 **`efe8886`** 与 **混合 `x ** 2` 运算** 准备的 *丝滑* 段落", true);
  assert.ok(boldCode !== null, "bold inline code and *italic* must stay on ink-wave path");
  assert.equal(boldCode.text, "专为 efe8886 与 混合 x ** 2 运算 准备的 丝滑 段落");
  assert.deepEqual(
    boldCode.spans.filter((s) => s.style !== "plain").map((s) => [s.style, s.text]),
    [
      ["bold-code", "efe8886"],
      ["bold", "混合 "],
      ["bold-code", "x ** 2"],
      ["bold", " 运算"],
      ["italic", "丝滑"],
    ],
  );
  // Mid-stream unclosed **`code` and mid-stream [label](partial-url never flip to RichMarkdownBlock or leak raw URLs.
  assert.equal(parseSimpleInlineSpans("专为 **`efe", true)?.text, "专为 efe");
  const partialLink = parseSimpleInlineSpans("- 入口：[assistant-stream.tsx](file:///workspace/demo/apps", true);
  assert.ok(partialLink !== null && partialLink.text === "- 入口：assistant-stream.tsx");
  assert.deepEqual(partialLink.spans.filter((s) => s.style === "link").map((s) => s.text), ["assistant-stream.tsx"]);
  // Multiplication `a * b`, `a*(b+c)*d`, `x*(-1)*y`, and globs `src/*.ts` stay safely delegated (never drop `*`).
  assert.equal(parseSimpleInlineSpans("计算 a * b * c", true), null);
  assert.equal(parseSimpleInlineSpans("匹配 src/*.ts 文件", false), null);
  assert.equal(parseSimpleInlineSpans("公式 a*(b+c)*d 求值", true), null);
  assert.equal(parseSimpleInlineSpans("公式 a*(b+c)*d 求值", false), null);
  assert.equal(parseSimpleInlineSpans("计算 x*(-1)*y 结果", true), null);
  assert.equal(parseSimpleInlineSpans("计算 x*(-1)*y 结果", false), null);
  // Genuine italics at punctuation/CJK boundaries stay on ink wave.
  assert.equal(parseSimpleInlineSpans("*(重要)* 说明", false)?.text, "(重要) 说明");
  assert.equal(parseSimpleInlineSpans("中文*斜体*测试", false)?.text, "中文斜体测试");
  assert.equal(retainedDisplayPrefixAfterMarkupStrip("A[文档]", "A文档后续"), 3);
  assert.equal(retainedDisplayPrefixAfterMarkupStrip("A[文档]", "A文档新"), 3);
  assert.equal(
    retainedDisplayPrefixAfterMarkupStrip(
      "[文档](https://a.b) 这是已经显示的长段正文 Markdown*斜体",
      "文档 这是已经显示的长段正文 Markdown斜体后续",
    ),
    "文档 这是已经显示的长段正文 Markdown斜体".length,
  );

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
  assert.ok(frames >= 5 && frames <= 28, `expected smooth ~0.2-0.9s settle, got ${frames} frames`);

  // Shrink or zero-delta snaps immediately without lingering.
  const shrunk = stepSmoothHeight(120, 40, 80, 33);
  assert.deepEqual(shrunk, { height: 80, velocity: 0, settled: true });
});

test("stepDynamicWaveWidth and frame budgets self-regulate wave lines and 60/30/20Hz cadence", () => {
  // Slow streaming (40cps) stays around ~1.5 lines with soft visible leading ink.
  let slowW = INK_WAVE_WIDTH;
  for (let i = 0; i < 40; i += 1) slowW = stepDynamicWaveWidth(slowW, 40, 33);
  assert.ok(slowW >= INK_WAVE_MIN_WIDTH && slowW <= 44, `expected compact slow wave, got ${slowW}`);

  // Fast streaming (~380 cps) smoothly blooms to ~5 lines via tanh soft knee.
  let fastW = slowW;
  for (let i = 0; i < 30; i += 1) fastW = stepDynamicWaveWidth(fastW, 380, 33);
  assert.ok(fastW >= 120 && fastW <= INK_WAVE_MAX_WIDTH, `expected wide burst wave, got ${fastW}`);

  // Extreme burst approaches asymptotic ceiling without blurring the whole screen.
  let extremeW = fastW;
  for (let i = 0; i < 40; i += 1) extremeW = stepDynamicWaveWidth(extremeW, 3000, 33);
  assert.ok(extremeW <= INK_WAVE_MAX_WIDTH && extremeW >= 155, `expected soft ceiling, got ${extremeW}`);

  // Combined cadence + phase-anchor gate verification: zero 3:2 pulldown alternation
  // on 60Hz (with ±0.8ms jitter) and 120Hz ProMotion displays across 60/30Hz tiers.
  for (const [label, intervalMs, expectedSpacingMs] of [
    ["60Hz height glide", INK_FAST_FRAME_INTERVAL_MS, 1000 / 60],
    ["60Hz horizontal ink", INK_FRAME_INTERVAL_MS, 1000 / 60],
    ["30Hz calm fade", INK_CALM_FRAME_INTERVAL_MS, 1000 / 30],
  ]) {
    for (const refreshHz of [60, 120]) {
      let budget = null;
      const emitTimes = [];
      const vsyncMs = 1000 / refreshHz;
      for (let k = 0; k < refreshHz * 2; k += 1) {
        const jitter = k === 0 ? 0 : (k % 2 === 1 ? -0.6 : 0.6);
        const ts = k * vsyncMs + jitter;
        const step = advanceFrameBudget(budget, ts, intervalMs);
        if (step) {
          budget = step.state;
          emitTimes.push(ts);
        }
      }
      const dts = emitTimes.slice(1).map((t, idx) => t - emitTimes[idx]);
      const pulldownSwitches = dts
        .slice(1)
        .filter((dt, idx) => Math.abs(dt - dts[idx]) >= 6).length;
      assert.equal(
        pulldownSwitches,
        0,
        `${label} on ${refreshHz}Hz must have zero >=6ms pulldown switches, got dts=${JSON.stringify(dts.slice(0, 12))}`,
      );
      const avgDt = dts.reduce((a, b) => a + b, 0) / dts.length;
      assert.ok(
        Math.abs(avgDt - expectedSpacingMs) < 1.0,
        `${label} on ${refreshHz}Hz avg spacing expected ~${expectedSpacingMs.toFixed(2)}ms, got ${avgDt.toFixed(2)}ms`,
      );
    }
  }

  // Short live messages (<12 chars) stay tracked ONLY for exact short matches and
  // MUST NEVER prefix-match unrelated long historical messages sharing a first char.
  const tracker = createLiveStreamTracker();
  tracker.remember(undefined, "我");
  assert.equal(tracker.has("late-short-id", "我"), true);
  assert.equal(tracker.has("late-short-id", "其他"), false);
  assert.equal(
    tracker.has("unrelated-hist-id", "我们之前讨论过很多历史消息，不能因为首字相同就被错误接管"),
    false,
    "short live text must never prefix-match long historical messages",
  );

  // Compact lookahead stays within ~1.2..2.2 lines (`[24, 58]`), while active plain paragraphs
  // get the wider `[56, 96]` budget to cushion 1.5..2.5-line sub-line advance.
  assert.ok(dynamicLookaheadForWave(slowW) < dynamicLookaheadForWave(fastW));
  assert.ok(dynamicLookaheadForWave(slowW) >= INK_LOOKAHEAD_MIN_CHARS);
  assert.ok(dynamicLookaheadForWave(fastW) <= INK_LOOKAHEAD_MAX_CHARS);
  assert.ok(dynamicParagraphLookaheadForWave(slowW) >= PARAGRAPH_LOOKAHEAD_MIN_CHARS);
  assert.ok(dynamicParagraphLookaheadForWave(fastW) <= PARAGRAPH_LOOKAHEAD_MAX_CHARS);

  // Cross-block transparent lookahead: next ink paragraph pre-mounts invisibly (alpha=0)
  // before cursor reaches it so 60Hz height glides smoothly across paragraph breaks, while
  // RichMarkdownBlocks (links/tables) are NEVER pre-mounted ahead of cursor.
  const twoParas = splitStreamingMarkdownBlocks("第一段文字内容。\n\n第二段预排版内容很长足够换行。", true);
  assert.equal(twoParas.length, 2);
  const p1End = twoParas[0].displayEnd;
  assert.equal(countVisibleWaveBlocks(twoParas, p1End - 4, totalBlockDisplayLength(twoParas), 0), 1);
  assert.equal(countVisibleWaveBlocks(twoParas, p1End - 4, totalBlockDisplayLength(twoParas), 24), 2);
  const preRuns = buildWaveInkRuns(twoParas[1].ink.text, twoParas[1].displayStart, p1End - 4, 0, 72, 24);
  assert.equal(preRuns.length, 1, "lookahead-only next block emits a single transparent run");
  assert.equal(preRuns[0].alpha, 0, "lookahead-only next block stays 100% transparent before cursor arrives");

  const paraThenRich = splitStreamingMarkdownBlocks("第一段文字。\n\n[**链接**](https://a.b)", true);
  assert.equal(paraThenRich[1].ink, null);
  assert.equal(
    countVisibleWaveBlocks(paraThenRich, paraThenRich[0].displayEnd - 2, totalBlockDisplayLength(paraThenRich), 24),
    1,
    "RichMarkdownBlock must not pre-mount before cursor reaches it",
  );

  // Adaptive smoothstep spring across 1..3 lines keeps sustained 340px/s lag inside
  // the 2-line transparent cushion (< 40px) while halving 2-line wrap jerk.
  let chaseH = 24;
  let chaseV = 0;
  let targetH = 24;
  let maxLag = 0;
  for (let f = 0; f < 120; f += 1) {
    targetH += 340 / 60;
    const st = stepSmoothHeight(chaseH, chaseV, targetH, 1000 / 60);
    chaseH = st.height;
    chaseV = st.velocity;
    maxLag = Math.max(maxLag, targetH - chaseH);
  }
  assert.ok(maxLag < 40, `adaptive spring steady-state lag at 340px/s should stay < 40px, got ${maxLag.toFixed(1)}px`);
});

test("complete-state Markdown fidelity preserves unmatched syntax and routes formatted links/dunder bold to host", () => {
  // Streaming withholds/previews incomplete markers smoothly, while complete preserves exact source verbatim.
  assert.equal(parseSimpleInlineSpans("src/*", true)?.text, "src/");
  assert.equal(parseSimpleInlineSpans("src/*", false)?.text, "src/*");
  assert.equal(parseSimpleInlineSpans("abc**", true)?.text, "abc");
  assert.equal(parseSimpleInlineSpans("abc**", false)?.text, "abc**");
  assert.equal(parseSimpleInlineSpans("abc`def", false)?.text, "abc`def");

  // Python exponentiation & whitespace-padded pseudo-bold must NOT strip `**` (delegate to host Markdown).
  assert.equal(parseSimpleInlineSpans("x ** 2 + y ** 2", true), null);
  assert.equal(parseSimpleInlineSpans("x ** 2 + y ** 2", false), null);
  assert.equal(parseSimpleInlineSpans("这是 ** foo ** 文本", false), null);
  assert.equal(parseSimpleInlineSpans("这是 **foo ** 文本", false), null);
  // Genuine bold with non-whitespace inner boundaries stays on ink wave.
  const validBold = parseSimpleInlineSpans("这是 **重点** 文本", false);
  assert.ok(validBold !== null && validBold.text === "这是 重点 文本");
  assert.equal(validBold.spans.filter((s) => s.style === "bold").length, 1);

  // Links spanning bold/code spans and `__bold__` MUST delegate to host Markdown (return null).
  assert.equal(parseSimpleInlineSpans("[**文档**](https://a.b)", true), null);
  assert.equal(parseSimpleInlineSpans("[**文档**](https://a.b)", false), null);
  assert.equal(parseSimpleInlineSpans("[`code`](https://a.b)", false), null);
  assert.equal(parseSimpleInlineSpans("请看 __重点__ 说明", true), null);
  assert.equal(parseSimpleInlineSpans("请看 __重点__ 说明", false), null);
  // Intra-word underscores inside identifiers stay on ink wave.
  assert.equal(parseSimpleInlineSpans("变量 foo_bar 与 `a__b` 正常", false)?.text, "变量 foo_bar 与 a__b 正常");

  // Phase transition streaming -> complete invalidates block cache even when text is identical.
  const raw = "测试结尾 abc**";
  const streamingBlocks = splitStreamingMarkdownBlocks(raw, true);
  assert.equal(streamingBlocks[0].ink?.text, "测试结尾 abc");
  const completedBlocks = updateStreamingMarkdownBlocks(raw, streamingBlocks, raw, false, true);
  assert.equal(completedBlocks[0].ink?.text, "测试结尾 abc**");
  const rawGlob = "路径 src/*";
  const streamingGlob = splitStreamingMarkdownBlocks(rawGlob, true);
  assert.equal(streamingGlob[0].ink?.text, "路径 src/");
  const completedGlob = updateStreamingMarkdownBlocks(rawGlob, streamingGlob, rawGlob, false, true);
  assert.equal(completedGlob[0].ink?.text, "路径 src/*");
});

test("unified display coordinates keep newly appended text fading smoothly after bold/code spans", () => {
  const step1 = splitStreamingMarkdownBlocks("**A**", true);
  assert.equal(totalBlockDisplayLength(step1), 1);
  assert.equal(step1[0].displayStart, 0);
  assert.equal(step1[0].displayEnd, 1);

  // Append `B` after `**A**` has settled: display length grows 1 -> 2, common prefix is 1.
  const step2 = updateStreamingMarkdownBlocks("**A**", step1, "**A**B", true, true);
  assert.equal(totalBlockDisplayLength(step2), 2);
  assert.equal(commonDisplayPrefixLen(step1, step2), 1);

  // With settledFloor = 1 and cursor = 1.2, `A` stays solid (alpha=1) while new `B` fades smoothly (< 1).
  const runs = buildWaveInkRuns(step2[0].ink.text, step2[0].displayStart, 1.2, 1, 18, 16);
  assert.equal(runs[0].text, "A");
  assert.equal(runs[0].alpha, 1);
  assert.ok(runs.some((r) => r.text.includes("B") && r.alpha < 0.5), `expected B to fade in, got ${JSON.stringify(runs)}`);

  // Incremental split matches full split when list item absorbs indented math continuation.
  const listPart1 = "- item one\n  $$";
  const listPart2 = "- item one\n  $$x$$";
  const inc1 = splitStreamingMarkdownBlocks(listPart1, true);
  const inc2 = updateStreamingMarkdownBlocks(listPart1, inc1, listPart2, true, true);
  const full2 = splitStreamingMarkdownBlocks(listPart2, true);
  assert.deepEqual(inc2, full2);
});

test("advanceFrameBudget enforces strict <= 60Hz long-term ceiling and handles jitter, duplicates, and clock jumps", () => {
  // Across 60/70/90/120/144/240Hz displays, 2 seconds of ticks never exceeds 60Hz average;
  // exact 60Hz multiples (60/120/240Hz) hold ~120 frames/2s while non-multiples cleanly step under 60Hz.
  for (const [hz, minFrames] of [
    [60, 118],
    [70, 68],
    [90, 115],
    [120, 118],
    [144, 94],
    [240, 118],
  ]) {
    const stepMs = 1000 / hz;
    let budget = null;
    let emitted = 0;
    for (let t = 0; t < 2000; t += stepMs) {
      const frame = advanceFrameBudget(budget, t, 8);
      if (frame) {
        budget = frame.state;
        emitted += 1;
      }
    }
    assert.ok(
      emitted >= minFrames && emitted <= 121,
      `expected strict <= 60Hz over 2s on ${hz}Hz display, got ${emitted} frames`,
    );
  }

  // Continuous negative jitter (-0.35ms every frame -> 61.3Hz source) MUST NOT exceed 60Hz long-term.
  let negBudget = null;
  let negEmitted = 0;
  const fastStep = MAX_60HZ_FRAME_INTERVAL_MS - 0.35;
  for (let i = 0; i < 123; i += 1) {
    const frame = advanceFrameBudget(negBudget, i * fastStep, MAX_60HZ_FRAME_INTERVAL_MS);
    if (frame) {
      negBudget = frame.state;
      negEmitted += 1;
    }
  }
  assert.ok(negEmitted <= 121, `continuous negative jitter must stay <= 60Hz over 2s, got ${negEmitted}`);

  // Genuine 60Hz screen with zero-mean ±0.35ms jitter drops zero frames.
  let zeroMeanBudget = null;
  let zeroMeanEmitted = 0;
  for (let i = 0; i < 60; i += 1) {
    const jitter = i % 2 === 1 ? -0.35 : 0.35;
    const t = i === 0 ? 0 : i * MAX_60HZ_FRAME_INTERVAL_MS + jitter;
    const frame = advanceFrameBudget(zeroMeanBudget, t, MAX_60HZ_FRAME_INTERVAL_MS);
    if (frame) {
      zeroMeanBudget = frame.state;
      zeroMeanEmitted += 1;
    }
  }
  assert.equal(zeroMeanEmitted, 60, "zero-mean ±0.35ms jitter on 60Hz display must not drop frames");

  // Duplicate timestamp is rejected; backwards clock jump recovers immediately without stalling.
  const f0 = advanceFrameBudget(null, 1000, MAX_60HZ_FRAME_INTERVAL_MS);
  assert.ok(f0 !== null);
  assert.equal(advanceFrameBudget(f0.state, 1000, MAX_60HZ_FRAME_INTERVAL_MS), null);
  const fBack = advanceFrameBudget(f0.state, 500, MAX_60HZ_FRAME_INTERVAL_MS);
  assert.ok(fBack !== null && fBack.state.lastActualMs === 500);
  // Long stall (+2000ms) re-anchors cleanly.
  const fStall = advanceFrameBudget(fBack.state, 2500, MAX_60HZ_FRAME_INTERVAL_MS);
  assert.ok(fStall !== null && fStall.state.anchorMs === 2500);

  // 30Hz indicator cadence emits ~30 frames/sec on a 120Hz ProMotion display.
  let calmBudget = null;
  let calmCount = 0;
  for (let t = 0; t < 1000; t += 1000 / 120) {
    const frame = advanceFrameBudget(calmBudget, t, INDICATOR_STEP_MS);
    if (frame) {
      calmBudget = frame.state;
      calmCount += 1;
    }
  }
  assert.ok(calmCount >= 29 && calmCount <= 31, `expected 30Hz cadence on 120Hz screen, got ${calmCount}`);
  assert.equal(getIndicatorSteps(900), 27);
  assert.equal(getIndicatorSteps(1500), 45);
});

test("StreamingAssistantMessage cancels old rAF and starts new loop on same-length messageId swap, and ignores timestamp drift", () => {
  const Module = require("node:module");
  const path = require("node:path");
  require("./register-typescript.cjs");

  const streamPath = path.resolve(__dirname, "../client/assistant-stream.tsx");
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  const hooks = {
    memo: (fn) => fn,
    useState(init) {
      const i = stateIdx++;
      if (i >= states.length) states.push(typeof init === "function" ? init() : init);
      return [states[i], (v) => { states[i] = typeof v === "function" ? v(states[i]) : v; }];
    },
    useRef(init) {
      const i = refIdx++;
      if (i >= refs.length) refs.push({ current: init });
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        const value = fn();
        memos[i] = { value, deps: deps ? deps.slice() : [] };
        return value;
      }
      return prev.value;
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        effects[i] = { fn, deps: deps ? deps.slice() : null, cleanup: prev?.cleanup ?? null, pending: true };
      }
    },
  };
  const flushEffects = () => {
    for (const e of effects) {
      if (e && e.pending) {
        e.pending = false;
        if (typeof e.cleanup === "function") e.cleanup();
        e.cleanup = e.fn() ?? null;
      }
    }
  };
  const unmountEffects = () => {
    for (const e of effects) {
      if (e && typeof e.cleanup === "function") {
        e.cleanup();
        e.cleanup = null;
      }
    }
  };

  let nextRafId = 1;
  const activeRafs = new Map();
  const canceledRafs = [];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    activeRafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    canceledRafs.push(id);
    activeRafs.delete(id);
  };

  const originalLoad = Module._load;
  const agentVisPath = path.resolve(__dirname, "../client/agent-visibility.ts");
  delete require.cache[streamPath];
  delete require.cache[agentVisPath];
  Module._load = function load(request, parent, isMain) {
    if (request === "react") return hooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") {
      return {
        Platform: { OS: "ios" },
        View: "View",
        Text: "Text",
        Animated: { View: "Animated.View", Value: class {}, timing: () => ({ start() {}, stop() {} }) },
        Easing: { out: () => () => 1, cubic: () => 1 },
      };
    }
    if (request === "@getpaseo/plugin/client/ui") return { Markdown: "Markdown" };
    if (request === "./app-active") return { useAppActive: () => true };
    if (request === "./row-cascade") return { claimCascadeDelay: () => 0 };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const { StreamingAssistantMessage } = require(streamPath);
    const renderMsg = (props) => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      const tree = StreamingAssistantMessage(props);
      flushEffects();
      return tree;
    };

    const baseProps = {
      agentId: "ag-1",
      timestamp: new Date(1_700_000_000_000),
      theme: { colors: { foreground: "#eee", foregroundMuted: "#999", surface1: "#111", surface2: "#222", border: "#333" } },
      layout: { compact: false },
    };

    // 1. Mount message without messageId -> starts rAF #1, then acquires `msg-A` on same prefix (late arrival).
    renderMsg({ ...baseProps, item: { data: { text: "Hello!", phase: "streaming" } } });
    assert.equal(activeRafs.size, 1, "initial ID-less stream must schedule its rAF loop");
    const rafA = [...activeRafs.keys()][0];

    renderMsg({ ...baseProps, item: { data: { text: "Hello! world", phase: "streaming", messageId: "msg-A" } } });
    assert.equal(canceledRafs.length, 0, "acquiring late messageId on same raw prefix must adopt without snapping");
    assert.ok(activeRafs.has(rafA), "existing rAF stays alive when late messageId arrives");

    // 2. Host merge updates timestamp on same messageId -> must NOT cancel or reset msg-A.
    renderMsg({
      ...baseProps,
      timestamp: new Date(1_700_000_005_000),
      item: { data: { text: "Hello! world", phase: "streaming", messageId: "msg-A" } },
    });
    assert.equal(canceledRafs.length, 0, "timestamp drift on same messageId must not cancel active loop");
    assert.ok(activeRafs.has(rafA), "msg-A rAF must remain active across timestamp update");

    // 2b. Losing messageId on completion with same raw prefix must adopt without snapping,
    //     and regaining the EXACT same messageId (`msg-A -> undefined -> msg-A`) also stays continuous.
    renderMsg({
      ...baseProps,
      item: { data: { text: "Hello! world", phase: "streaming" } },
    });
    assert.equal(canceledRafs.length, 0, "losing messageId on same stream prefix must adopt key without snapping");
    assert.ok(activeRafs.has(rafA), "existing rAF keeps gliding softly through ID-less intermediate");
    renderMsg({
      ...baseProps,
      item: { data: { text: "Hello! world", phase: "complete", messageId: "msg-A" } },
    });
    assert.equal(canceledRafs.length, 0, "regaining exact same msg-A after ID-less intermediate must stay continuous");
    assert.ok(activeRafs.has(rafA), "existing rAF stays alive when msg-A is restored");
    renderMsg({
      ...baseProps,
      item: { data: { text: "Hello! world", phase: "complete" } },
    });
    assert.equal(canceledRafs.length, 0, "dropping back to undefined on same msg-A prefix keeps rAF alive");

    // 2c. A DIFFERENT known messageId arriving after the ID-less intermediate state MUST NOT bridge msg-A -> msg-B,
    //     even if it shares the same leading character ("H")!
    renderMsg({
      ...baseProps,
      item: { data: { text: "Hello! world", phase: "streaming", messageId: "msg-B" } },
    });
    assert.ok(canceledRafs.includes(rafA), "bridging known msg-A -> undefined -> msg-B must reset");
    assert.equal(activeRafs.size, 1, "msg-B must start its own fresh rAF");
    const rafB = [...activeRafs.keys()][0];
    assert.notEqual(rafB, rafA);

    // 2d. Different agent with identical text must NOT adopt previous agent's stream state.
    renderMsg({
      ...baseProps,
      agentId: "ag-2",
      item: { data: { text: "Hello! world", phase: "streaming" } },
    });
    assert.ok(canceledRafs.includes(rafB), "cross-agent switch must cancel previous agent rAF");
    const rafAg2 = [...activeRafs.keys()][0];

    // 2e. Same first char ("H") but different text when acquiring ID must NOT adopt.
    renderMsg({
      ...baseProps,
      agentId: "ag-2",
      item: { data: { text: "Hiya! other?", phase: "streaming", messageId: "msg-C" } },
    });
    assert.ok(canceledRafs.includes(rafAg2), "different text sharing only first char must not adopt old stream");
    const rafC = [...activeRafs.keys()][0];

    // 3. Plain paragraph flipping to RichMarkdown mid-stream via raw append (`[**文档**]` -> `[**文档**](https://a.b)`)
    //    must keep the paragraph visible (`visibleCount >= 1`) instead of vanishing for 1 frame!
    const plainTree = renderMsg({
      ...baseProps,
      agentId: "ag-3",
      item: { data: { text: "请看 [**文档**]", phase: "streaming", messageId: "msg-rich" } },
    });
    assert.ok(canceledRafs.includes(rafC));
    // Advance one rAF tick so cursor > 0 and paragraph is visible.
    const [[richRafId, richRafCb]] = [...activeRafs.entries()];
    activeRafs.delete(richRafId);
    richRafCb(performance.now() + 34);
    const richTree = renderMsg({
      ...baseProps,
      agentId: "ag-3",
      item: { data: { text: "请看 [**文档**](https://a.b)", phase: "streaming", messageId: "msg-rich" } },
    });
    const proseProps = richTree?.props?.children?.props?.children?.props;
    assert.ok(proseProps && proseProps.visibleCount >= 1, `ink->rich append must not hide visible block, got visibleCount=${proseProps?.visibleCount}`);
    assert.equal(proseProps.fullBlocks[0].ink, null, "formatted link block routes to host Markdown");
    void plainTree;

    // 3b. Lockstep 30.000Hz height + prose commit: odd 16.67ms 60Hz VSync ticks
    //     commit NEITHER height NOR prose (eliminating 60Hz/30Hz beat jitter and
    //     halving React/Yoga/ScrollView commits); even 33.33ms ticks advance BOTH
    //     together with per-frame height increments safely above iOS's 0.5pt gate.
    const prevPerfNow = performance.now;
    let fakeNow = 5000;
    performance.now = () => fakeNow;
    const stepRaf = (dtMs = 0) => {
      fakeNow += dtMs;
      const [[id, cb]] = [...activeRafs.entries()];
      activeRafs.delete(id);
      cb(fakeNow);
    };
    const drainRaf = (dtMs, maxSteps, onStep) => {
      for (let step = 0; step < maxSteps && activeRafs.size > 0; step += 1) {
        stepRaf(dtMs);
        if (onStep && onStep(step) === false) break;
      }
    };
    const renderStream = (agentId, text, phase = "streaming", messageId) =>
      renderMsg({ ...baseProps, agentId, item: { data: { text, phase, ...(messageId ? { messageId } : {}) } } });
    try {
      const decTree0 = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const innerOnLayout = decTree0?.props?.children?.props?.onLayout;
      assert.equal(typeof innerOnLayout, "function");
      innerOnLayout({ nativeEvent: { layout: { height: 40 } } });
      innerOnLayout({ nativeEvent: { layout: { height: 120 } } });
      // Frame 1 at t=5000: initializes prose (30Hz) and starts linear height acceleration (60Hz).
      let [[id1, cb1]] = [...activeRafs.entries()];
      activeRafs.delete(id1);
      cb1(fakeNow);
      const t1 = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const h1 = t1?.props?.style?.height;
      const c1 = t1?.props?.children?.props?.children?.props?.effectiveCursor;
      assert.ok(h1 >= 40 && h1 < 120, `expected valid initial height on frame 1, got ${h1}`);
      assert.ok(c1 > 0, `expected prose cursor > 0 on frame 1, got ${c1}`);

      // Frame 2 at t=5016.67 (+16.67ms 60Hz VSync): BOTH linear height AND fixed-grid
      // continuous ink-bloom advance in 60Hz lockstep!
      fakeNow = 5000 + 1000 / 60;
      let [[id2, cb2]] = [...activeRafs.entries()];
      activeRafs.delete(id2);
      cb2(fakeNow);
      const t2 = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const h2 = t2?.props?.style?.height;
      const c2 = t2?.props?.children?.props?.children?.props?.effectiveCursor;
      assert.ok(h2 > h1 && h2 < 120, `expected 60Hz linear height chase on frame 2 (h1=${h1}, h2=${h2})`);
      assert.ok(c2 > c1, `expected 60Hz lockstep prose cursor to advance on frame 2 (c1=${c1}, c2=${c2})`);

      // Frame 3 at t=5033.33 (+33.33ms): BOTH 60Hz height AND 60Hz prose advance again!
      fakeNow = 5000 + 1000 / 30;
      let [[id3, cb3]] = [...activeRafs.entries()];
      activeRafs.delete(id3);
      cb3(fakeNow);
      const t3 = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const h3 = t3?.props?.style?.height;
      const c3 = t3?.props?.children?.props?.children?.props?.effectiveCursor;
      assert.ok(h3 - h2 >= NATIVE_SCROLL_MIN_STEP_PT, `expected 60Hz linear height step >= 0.6pt on frame 3 (h2=${h2}, h3=${h3})`);
      assert.ok(c3 > c2, `expected 60Hz prose cursor to advance on frame 3 (c2=${c2}, c3=${c3})`);

      // Native visible-bottom safety floor (P1-02 + zero-sawtooth smooth pull):
      // report `(blockOffset, bottomPt)` MUST NOT teleport `clippedHeight` synchronously
      // inside the async layout callback, MUST protect the visible floor on the next 30Hz beat,
      // and MUST reject stale callbacks from earlier blocks (`offset < 10`) even when larger (115 > 96).
      const reportVisibleBottom = t3?.props?.children?.props?.children?.props?.onNativeVisibleBottom;
      assert.equal(typeof reportVisibleBottom, "function");
      reportVisibleBottom(10, 96);
      reportVisibleBottom(0, 115); // stale earlier block callback with larger height must be ignored
      const t4Sync = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const h4Sync = t4Sync?.props?.style?.height;
      assert.equal(h4Sync, h3, `async visible-bottom callback must NEVER teleport clippedHeight synchronously (${h3} -> ${h4Sync})`);
      // Advance to the next 30Hz VSync beat: reaches the 96pt visible floor (zero clipping)
      // while rejecting stale 115pt earlier-block callback (lands at 96pt, NOT 115pt).
      fakeNow += 1000 / 30;
      const [[f1Id, f1Cb]] = [...activeRafs.entries()];
      activeRafs.delete(f1Id);
      f1Cb(fakeNow);
      const t4Tick = renderMsg({
        ...baseProps,
        agentId: "ag-decoupled",
        item: { data: { text: "第一段测试文字正在流式输出中，高度将从40增长到120", phase: "streaming", messageId: "msg-dec" } },
      });
      const h4Tick = t4Tick?.props?.style?.height;
      assert.equal(
        h4Tick,
        96,
        `30Hz stepLinearHeight must protect 96pt floor and reject stale 115pt callback, got ${h4Tick}`,
      );

      // P1-01: when text finishes AND height settles between frames (via layout shrink
      // WITHOUT an intervening render), the next rAF tick MUST exit cleanly (`activeRafs.size === 0`)
      // instead of spinning an idle rAF forever.
      const doneTree = renderMsg({
        ...baseProps,
        agentId: "ag-p1-exit",
        item: { data: { text: "短句", phase: "streaming", messageId: "msg-exit" } },
      });
      const exitOnLayout = doneTree?.props?.children?.props?.onLayout;
      exitOnLayout({ nativeEvent: { layout: { height: 40 } } });
      // 1. Let short text finish fading while height stays settled at 40.
      for (let step = 0; step < 40 && activeRafs.size > 0; step += 1) {
        fakeNow += 1000 / 30;
        const [[rid, rcb]] = [...activeRafs.entries()];
        activeRafs.delete(rid);
        rcb(fakeNow);
      }
      assert.equal(activeRafs.size, 0, "short text finishes cleanly before late layout");
      // 2. Late layout reports taller height (400) while text is already done -> restarts rAF for height chase.
      exitOnLayout({ nativeEvent: { layout: { height: 400 } } });
      const chasingTree = renderMsg({
        ...baseProps,
        agentId: "ag-p1-exit",
        item: { data: { text: "短句", phase: "streaming", messageId: "msg-exit" } },
      });
      assert.equal(activeRafs.size, 1, "late layout starts height-only rAF while textAlreadyDone=true");
      // 3. Layout shrinks back to 40 BEFORE next rAF fires (settling height between frames without render).
      exitOnLayout({ nativeEvent: { layout: { height: 40 } } });
      assert.equal(activeRafs.size, 1, "one rAF pending right after mid-frame height settle");
      fakeNow += 1000 / 60;
      const [[finalId, finalCb]] = [...activeRafs.entries()];
      activeRafs.delete(finalId);
      finalCb(fakeNow);
      assert.equal(activeRafs.size, 0, "P1-01: idle dual-budget tick (textDone && !heightActive) must exit instead of spinning");
      void chasingTree;

      // P1-02: InkBlockView pre-mounted as transparent lookahead (`trackNativeGeometry=true`,
      // `onNativeVisibleBottom=undefined`) caches `(blockTop, lines)` from initial layout;
      // when it later becomes the active block WITHOUT `onTextLayout` re-firing (RN 0.86
      // ParagraphEventEmitter skips identical line metrics), advancing `visibleChars` STILL
      // computes and emits the exact visible bottom!
      const p12Reports = [];
      const p12Tree = renderMsg({
        ...baseProps,
        agentId: "ag-p12-cache",
        item: { data: { text: "第一段短文\n\n第二段两行内容测试长度足够换行", phase: "streaming", messageId: "msg-p12" } },
      });
      fakeNow += 1000 / 30;
      const [[p12r1, p12cb1]] = [...activeRafs.entries()];
      activeRafs.delete(p12r1);
      p12cb1(fakeNow);
      const p12Mid = renderMsg({
        ...baseProps,
        agentId: "ag-p12-cache",
        item: { data: { text: "第一段短文\n\n第二段两行内容测试长度足够换行", phase: "streaming", messageId: "msg-p12" } },
      });
      const p12Prose = p12Mid?.props?.children?.props?.children;
      const proseRefIndex = refIdx;
      const p12Children = p12Prose.type(p12Prose.props).props.children;
      assert.equal(p12Children.length, 2, "second paragraph pre-mounted with lookahead");
      assert.equal(p12Children[1].props.trackNativeGeometry, true, "lookahead block enables native geometry caching");
      assert.equal(p12Children[1].props.onNativeVisibleBottom, undefined, "lookahead block does not emit before active");
      const replayProse = (overrides) => {
        refIdx = proseRefIndex;
        return p12Prose.type({ ...p12Prose.props, ...overrides }).props.children[1];
      };
      const ahead = replayProse({ effectiveCursor: p12Prose.props.effectiveCursor + 0.1 });
      assert.equal(ahead, p12Children[1], "fully transparent pre-layout stays mounted without rebuilding");
      assert.ok(ahead.props.runs.every((run) => run.alpha === 0));
      const secondStart = p12Prose.props.fullBlocks[1].displayStart;
      const entered = replayProse({ effectiveCursor: secondStart + 4 });
      assert.notEqual(entered, ahead);
      assert.equal(typeof entered.props.onNativeVisibleBottom, "function");
      const tail = replayProse({ activeTailWaves: [{ start: secondStart, end: secondStart + 3, cursor: secondStart + 10, waveWidth: 8 }] });
      assert.ok(tail.props.runs.some((run) => run.alpha > 0));
      const changedTheme = replayProse({ styleSig: "light", foregroundColor: "#123456" });
      assert.equal(changedTheme.props.foregroundColor, "#123456");
      assert.notEqual(changedTheme, ahead);
      assert.equal(replayProse({ onNativeVisibleBottom: undefined }).props.trackNativeGeometry, false);
      // Mount InkBlockView in isolated hook state to verify cached `(blockTop, lines)` emit on alpha advance.
      const InkBlockFn = p12Children[1].type;
      const savedIdx = { s: stateIdx, r: refIdx, m: memoIdx, e: effectIdx };
      const savedArr = { s: states.slice(), r: refs.slice(), m: memos.slice(), e: effects.slice() };
      states.length = 0; refs.length = 0; memos.length = 0; effects.length = 0;
      const renderInk = (inkProps) => {
        stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
        const out = InkBlockFn(inkProps);
        flushEffects();
        return out;
      };
      const lookEl = renderInk({ ...p12Children[1].props });
      lookEl.props.onLayout({ nativeEvent: { layout: { y: 40 } } });
      lookEl.props.children.props.onTextLayout({
        nativeEvent: {
          lines: [
            { text: "第二段两行内容", y: 0, height: 21 },
            { text: "测试长度足够换行", y: 21, height: 21 },
          ],
        },
      });
      assert.equal(p12Reports.length, 0, "pure lookahead emits nothing before becoming active");
      // Now block becomes active with line 1 visible — WITHOUT re-firing onTextLayout!
      // Cached `(blockTop, lines)` MUST emit line 1 bottom AND predict upcoming line 2 bottom
      // when `visibleChars + predictedAdvanceChars` crosses into line 2.
      renderInk({
        ...p12Children[1].props,
        runs: [
          { text: "第二段两行内容", alpha: 0.6 },
          { text: "测试长度足够换行", alpha: 0 },
        ],
        predictedAdvanceChars: 4,
        onNativeVisibleBottom: (off, btm, pred) => p12Reports.push([off, btm, pred]),
      });
      assert.equal(p12Reports.length, 1, "P1-02: advancing visibleChars emits cached line 1 bottom without new onTextLayout");
      assert.equal(p12Reports[0][1], 40 + 21 + 4, "line 1 bottom = blockTop(40) + line1(21) + safety(4)");
      assert.equal(
        p12Reports[0][2],
        40 + 42 + 4,
        "cached linesRef predicts upcoming line 2 bottom (~80ms ahead) before wave enters line 2",
      );
      // Advance into line 2 — still WITHOUT re-firing onTextLayout!
      renderInk({
        ...p12Children[1].props,
        runs: [
          { text: "第二段两行内容测试", alpha: 0.6 },
          { text: "长度足够换行", alpha: 0 },
        ],
        predictedAdvanceChars: 4,
        onNativeVisibleBottom: (off, btm, pred) => p12Reports.push([off, btm, pred]),
      });
      assert.equal(p12Reports.length, 2, "P1-02: advancing into line 2 recomputes line 2 bottom from cached lines");
      assert.equal(p12Reports[1][1], 40 + 42 + 4, "line 2 bottom = blockTop(40) + line2(42) + safety(4)");
      assert.equal(p12Reports[1][2], 40 + 42 + 4, "predicted bottom stays >= visible bottom on line 2");

      // Short-line code block cap: even with `predictedAdvanceChars=28` spanning 5 short lines,
      // prediction MUST advance at most ONE physical line past the visible line (line 1, never line 4).
      const shortCodeReports = [];
      const shortCodeEl = renderInk({
        ...p12Children[1].props,
        kind: "code",
        runs: [
          { text: "a()\n", alpha: 0.6 },
          { text: "b()\nc()\nd()\ne()", alpha: 0 },
        ],
        predictedAdvanceChars: 28,
        onNativeVisibleBottom: (off, btm, pred) => shortCodeReports.push([off, btm, pred]),
      });
      shortCodeEl.props.onLayout({ nativeEvent: { layout: { y: 20 } } });
      shortCodeEl.props.children.props.onTextLayout({
        nativeEvent: {
          lines: [
            { text: "a()\n", y: 0, height: 19 },
            { text: "b()\n", y: 19, height: 19 },
            { text: "c()\n", y: 38, height: 19 },
            { text: "d()\n", y: 57, height: 19 },
            { text: "e()", y: 76, height: 19 },
          ],
        },
      });
      const lastShortCode = shortCodeReports[shortCodeReports.length - 1];
      assert.ok(lastShortCode, "short-line code block emitted layout prediction");
      assert.equal(lastShortCode[1], 20 + 12 + 19 + 4, "visible bottom is line 0");
      assert.equal(
        lastShortCode[2],
        20 + 12 + 38 + 4,
        "prediction MUST cap at +1 physical line (line 1 = 74pt), never leaping to line 4",
      );
      states.length = 0; states.push(...savedArr.s);
      refs.length = 0; refs.push(...savedArr.r);
      memos.length = 0; memos.push(...savedArr.m);
      effects.length = 0; effects.push(...savedArr.e);
      stateIdx = savedIdx.s; refIdx = savedIdx.r; memoIdx = savedIdx.m; effectIdx = savedIdx.e;
      void p12Tree;

      // P1-02 boundary A: RichMarkdownBlock followed by a pre-mounted lookahead plain paragraph
      // (lastCursorBlockIdx === -1 because block 0 is rich) MUST STILL enable `trackNativeGeometry`.
      renderMsg({
        ...baseProps,
        agentId: "ag-p12-rich-para",
        item: { data: { text: "[**链接**](https://a.b)\n\n第二段预挂载普通正文", phase: "streaming", messageId: "msg-rp" } },
      });
      fakeNow += 1000 / 30;
      const [[rpId, rpCb]] = [...activeRafs.entries()];
      activeRafs.delete(rpId);
      rpCb(fakeNow);
      const rpTree = renderMsg({
        ...baseProps,
        agentId: "ag-p12-rich-para",
        item: { data: { text: "[**链接**](https://a.b)\n\n第二段预挂载普通正文", phase: "streaming", messageId: "msg-rp" } },
      });
      const rpProse = rpTree?.props?.children?.props?.children;
      const rpChildren = rpProse.type(rpProse.props).props.children;
      assert.equal(rpChildren.length, 2, "rich block + pre-mounted lookahead plain paragraph");
      assert.equal(rpChildren[1].props.trackNativeGeometry, true, "lookahead paragraph after RichMarkdownBlock must enable trackNativeGeometry");
      assert.equal(rpChildren[1].props.onNativeVisibleBottom, undefined, "lookahead paragraph after RichMarkdownBlock stays silent until active");

      // P1-02 boundary B: Settled cached prefix followed by newly appended lookahead paragraph
      // (lastCursorBlockIdx === -1 because block 0 is already in `cache.prefixCount`) MUST STILL
      // enable `trackNativeGeometry`.
      renderMsg({
        ...baseProps,
        agentId: "ag-p12-settled-para",
        item: { data: { text: "第一段短文", phase: "streaming", messageId: "msg-sp" } },
      });
      for (let step = 0; step < 30 && activeRafs.size > 0; step += 1) {
        fakeNow += 1000 / 30;
        const [[spId, spCb]] = [...activeRafs.entries()];
        activeRafs.delete(spId);
        spCb(fakeNow);
      }
      // Render once settled so block 0 enters `cache.prefixCount`, then append a new paragraph.
      const spSettled = renderMsg({
        ...baseProps,
        agentId: "ag-p12-settled-para",
        item: { data: { text: "第一段短文", phase: "streaming", messageId: "msg-sp" } },
      });
      const spSettledProse = spSettled?.props?.children?.props?.children;
      spSettledProse.type(spSettledProse.props);
      // Append block 1 (cursor is still at block 0's end -> block 1 is lookahead-only while block 0 is cached!).
      const spAppended = renderMsg({
        ...baseProps,
        agentId: "ag-p12-settled-para",
        item: { data: { text: "第一段短文\n\n第二段新追加正文", phase: "streaming", messageId: "msg-sp" } },
      });
      const spProse = spAppended?.props?.children?.props?.children;
      const spChildren = spProse.type(spProse.props).props.children;
      assert.equal(spChildren.length, 2, "settled block 0 + lookahead-only block 1");
      assert.equal(spChildren[1].props.trackNativeGeometry, true, "lookahead paragraph after settled prefix must enable trackNativeGeometry");
      assert.equal(spChildren[1].props.onNativeVisibleBottom, undefined, "lookahead paragraph stays silent until cursor enters it");

      // P1-03: pre-mounted lookahead-only transparent ink block (`[**文档**]`) MUST NOT consume
      // `seenRich` eligibility if it turns into a RichMarkdownBlock (`[**文档**](https://a.b)`)
      // before cursor actually reaches it.
      const preRich1 = renderMsg({
        ...baseProps,
        agentId: "ag-p1-rich",
        item: { data: { text: "第一段短文\n\n[**文档**]", phase: "streaming", messageId: "msg-pre-rich" } },
      });
      // Advance 1 tick so cursor is inside block 1 while block 2 (`[**文档**]`) is pre-mounted as lookahead.
      fakeNow += 1000 / 30;
      const [[prId1, prCb1]] = [...activeRafs.entries()];
      activeRafs.delete(prId1);
      prCb1(fakeNow);
      const preRichMid = renderMsg({
        ...baseProps,
        agentId: "ag-p1-rich",
        item: { data: { text: "第一段短文\n\n[**文档**]", phase: "streaming", messageId: "msg-pre-rich" } },
      });
      const proseComp = preRichMid?.props?.children?.props?.children;
      const midRendered = proseComp.type(proseComp.props);
      assert.equal(midRendered.props.children.length, 2, "block 2 pre-mounts as transparent lookahead");
      // Now block 2 completes into a formatted Markdown link BEFORE cursor reaches block 2.
      renderMsg({
        ...baseProps,
        agentId: "ag-p1-rich",
        item: { data: { text: "第一段短文\n\n[**文档**](https://a.b)", phase: "streaming", messageId: "msg-pre-rich" } },
      });
      // Advance cursor into block 2 so RichMarkdownBlock mounts.
      let richChildEl = null;
      for (let step = 0; step < 20 && activeRafs.size > 0; step += 1) {
        fakeNow += 1000 / 30;
        const [[rid, rcb]] = [...activeRafs.entries()];
        activeRafs.delete(rid);
        rcb(fakeNow);
        const tNow = renderMsg({
          ...baseProps,
          agentId: "ag-p1-rich",
          item: { data: { text: "第一段短文\n\n[**文档**](https://a.b)", phase: "streaming", messageId: "msg-pre-rich" } },
        });
        const pc = tNow?.props?.children?.props?.children;
        const rendered = pc.type(pc.props);
        if (rendered.props.children.length >= 2) {
          richChildEl = rendered.props.children[1];
          break;
        }
      }
      assert.ok(richChildEl !== null, "RichMarkdownBlock mounted once cursor reached block 2");
      assert.equal(
        richChildEl.props.animate,
        true,
        "P1-03: lookahead-only pre-mount must NOT consume RichMarkdownBlock first-appearance fade-in",
      );
      void preRich1;

      // 3e. Plain link deferred handoff: streams on ink wave (including while completing tail fade),
      //     then cleanly hands off to host RichMarkdownBlock once ink settles with animate=false and 0 new rAFs.
      const linkText = "- 正文入口：[assistant-stream.tsx](file:///workspace/demo/a.tsx) 后续正文";
      renderStream("ag-link-handoff", "- 正文入口：[assistant-stream.tsx](file:///workspace/demo", "streaming", "msg-lh");
      stepRaf(1000 / 30);
      const lhMid = renderStream("ag-link-handoff", linkText, "complete", "msg-lh");
      const lhMidProse = lhMid?.props?.children?.props?.children?.props;
      assert.ok(lhMidProse.fullBlocks[0].ink !== null, "link block stays on ink wave while completion tail is still fading");
      assert.ok(activeRafs.size === 1, "completion tail keeps rAF running until ink finishes");
      drainRaf(1000 / 30, 60);
      assert.equal(activeRafs.size, 0, "rAF stops cleanly once completion ink finishes");
      const lhFinal = renderStream("ag-link-handoff", linkText, "complete", "msg-lh");
      const lhFinalProse = lhFinal?.props?.children?.props?.children;
      assert.equal(lhFinalProse.props.fullBlocks[0].ink, null, "settled completed link block hands off to host Markdown");
      const lhFinalChildren = lhFinalProse.type(lhFinalProse.props).props.children;
      assert.equal(lhFinalChildren[0].props.animate, false, "completed link handoff must not replay mount fade-in");
      assert.equal(activeRafs.size, 0, "completed link handoff must NOT restart rAF loop");

      // P1-01: link + trailing paragraph already settled BEFORE `phase: "complete"` arrives unchanged
      const preSettledLink = "请看 [说明文档](https://example.com/very/long/url/path)\n\n第二段正文内容";
      renderStream("ag-p1-01", preSettledLink, "streaming", "msg-p101");
      drainRaf(1000 / 30, 80);
      assert.equal(activeRafs.size, 0, "P1-01 setup: streaming link + trailing paragraph settled completely");
      const p101Prose = renderStream("ag-p1-01", preSettledLink, "complete", "msg-p101")?.props?.children?.props?.children?.props;
      assert.equal(p101Prose.fullBlocks[0].ink, null, "P1-01: settled link hands off to host Markdown on complete");
      assert.equal(p101Prose.visibleCount, 2, "P1-01: trailing paragraph stays visible without disappearing");
      assert.equal(p101Prose.effectiveCursor, Number.POSITIVE_INFINITY, "P1-01: cursor stays settled (no replay)");
      assert.equal(activeRafs.size, 0, "P1-01: complete handoff must NOT restart rAF");

      // P1-02: cross-packet link formation with equal or shorter display length fades new chars from 0.
      for (const [agId, msgId, nextText, expectedText] of [
        ["ag-p1-02-eq", "msg-p102a", "A[文档](https://a.b)后续", "A文档后续"],
        ["ag-p1-02-sh", "msg-p102b", "A[文档](https://a.b)新", "A文档新"],
      ]) {
        renderStream(agId, "A[文档]", "streaming", msgId);
        drainRaf(1000 / 30, 60);
        assert.equal(activeRafs.size, 0, `${agId} setup settled`);
        const p = renderStream(agId, nextText, "streaming", msgId)?.props?.children?.props?.children?.props;
        assert.equal(p.fullBlocks[0].ink?.text, expectedText);
        assert.equal(p.effectiveCursor, 3, `${agId}: cursor maps to retained prefix 'A文档' (3)`);
        assert.ok(p.effectiveSettled <= 3, `${agId}: settledFloor must not cover new suffix`);
        assert.equal(activeRafs.size, 1, `${agId}: schedules rAF to fade new suffix`);
      }

      // Unclosed `*` after a Latin char stays on Ink from frame 1 while new suffix fades from 0.
      for (const [agKey, msgKey, part1, part2, expectedInkText, expectedRetained] of [
        ["ag-ink-italic-para", "msg-i2i-p", "这是正文 Markdown*斜体", "这是正文 Markdown*斜体*后续", "这是正文 Markdown斜体后续", 15],
        ["ag-ink-italic-bullet", "msg-i2i-b", "- Markdown*斜体", "- Markdown*斜体*后续", "Markdown斜体后续", 10],
        [
          "ag-ink-italic-mixed-link",
          "msg-i2i-ml",
          "[文档](https://a.b) 这是已经显示的长段正文 Markdown*斜体",
          "[文档](https://a.b) 这是已经显示的长段正文 Markdown*斜体*后续",
          "文档 这是已经显示的长段正文 Markdown斜体后续",
          "文档 这是已经显示的长段正文 Markdown斜体".length,
        ],
      ]) {
        const initTree = renderStream(agKey, part1, "streaming", msgKey);
        assert.ok(initTree?.props?.children?.props?.children?.props?.fullBlocks[0].ink !== null, `${agKey}: stays on Ink`);
        drainRaf(1000 / 30, 60);
        const flippedProse = renderStream(agKey, part2, "streaming", msgKey)?.props?.children?.props?.children?.props;
        assert.equal(flippedProse.fullBlocks[0].ink?.text, expectedInkText);
        assert.equal(flippedProse.visibleCount, 1, `${agKey}: closing italic keeps block visible`);
        assert.equal(flippedProse.effectiveCursor, expectedRetained, `${agKey}: retains visible prefix (${expectedRetained})`);
        assert.ok(flippedProse.effectiveSettled <= expectedRetained, `${agKey}: settledFloor does not leak into suffix`);
        assert.equal(activeRafs.size, 1, `${agKey}: schedules rAF for newly appended suffix`);
      }

      // Continuous 3-packet streaming (`prose` -> `+ Markdown*斜体` -> `+ *后续`, ~100ms apart).
      const tri1 = "这是一段已经完全显示的长正文内容，用于验证三连包连续切换，";
      const tri2 = tri1 + "Markdown*斜体";
      const tri3 = tri2 + "*后续";
      const triExpectedRetained = (tri1 + "Markdown斜体").length;
      renderStream("ag-tri-ink", tri1, "streaming", "msg-tri");
      drainRaf(1000 / 30, 80);
      assert.ok(renderStream("ag-tri-ink", tri2, "streaming", "msg-tri")?.props?.children?.props?.children?.props?.fullBlocks[0].ink !== null);
      drainRaf(1000 / 30, 3);
      const triBackProse = renderStream("ag-tri-ink", tri3, "streaming", "msg-tri")?.props?.children?.props?.children?.props;
      assert.equal(triBackProse.fullBlocks[0].ink?.text, tri1 + "Markdown斜体后续");
      assert.ok(triBackProse.effectiveCursor >= tri1.length && triBackProse.effectiveCursor <= triExpectedRetained);
      assert.ok(triBackProse.effectiveSettled >= tri1.length - 1 && triBackProse.effectiveSettled <= triExpectedRetained);
      assert.equal(activeRafs.size, 1, "3-packet stream schedules rAF for trailing '后续'");

      // Multi-paragraph unclosed `*` while paragraph 1 is STILL mid-fade.
      const mp1 = "第一段正在渐显尚未完全落定的中文正文内容用于测试跨段护栏。";
      const mpPart1 = `${mp1}\n\nMarkdown*斜体`;
      const mpPart2 = `${mp1}\n\nMarkdown*斜体*后续`;
      renderStream("ag-mp-ink", mpPart1, "streaming", "msg-mp-ink");
      let mpMidProse = null;
      drainRaf(1000 / 30, 30, () => {
        mpMidProse = renderStream("ag-mp-ink", mpPart1, "streaming", "msg-mp-ink")?.props?.children?.props?.children?.props;
        return !(mpMidProse && mpMidProse.effectiveCursor > mp1.length + 2);
      });
      assert.ok(mpMidProse && mpMidProse.fullBlocks[1].ink !== null, "paragraph 2 stays on Ink from frame 1");
      assert.ok(mpMidProse.effectiveSettled < mp1.length, "setup: paragraph 1 still mid-fade");
      const settledBeforeFlip = mpMidProse.effectiveSettled;
      const mpFlipProse = renderStream("ag-mp-ink", mpPart2, "streaming", "msg-mp-ink")?.props?.children?.props?.children?.props;
      assert.equal(mpFlipProse.effectiveSettled, settledBeforeFlip, "paragraph 1 settledFloor untouched");
      for (const bi of [0, 1]) {
        const b = mpFlipProse.fullBlocks[bi];
        const bRuns = buildWaveInkRuns(
          b.ink.text,
          b.displayStart,
          mpFlipProse.effectiveCursor,
          mpFlipProse.effectiveSettled,
          mpFlipProse.activeWaveWidth,
          mpFlipProse.activeLookahead,
          mpFlipProse.activeTailWaves,
        );
        assert.ok(bRuns.some((r) => r.alpha > 0 && r.alpha < 0.995), `paragraph ${bi + 1} stays mid-fade`);
      }
      drainRaf(1000 / 30, 80);
      assert.equal(activeRafs.size, 0, "multi-paragraph ink stream retires cleanly to idle");

      // P1-02 component regression: resuming +240 chars after `rate = 0` ramps gently from ~42 cps.
      const baseResume = "静止前的已收敛短句。";
      renderStream("ag-zero-resume", baseResume, "streaming", "msg-zr");
      drainRaf(1000 / 30, 60);
      assert.equal(activeRafs.size, 0, "P1-02 setup: short prose settled with rate=0");
      const hugeResume = baseResume + "突发大包续写测试正文内容".repeat(20);
      renderStream("ag-zero-resume", hugeResume, "streaming", "msg-zr");
      assert.equal(activeRafs.size, 1, "P1-02: resuming +240 chars restarts rAF");
      stepRaf(1000 / 30);
      const zrCursor1 = renderStream("ag-zero-resume", hugeResume, "streaming", "msg-zr")?.props?.children?.props?.children?.props?.effectiveCursor;
      assert.ok(
        zrCursor1 - baseResume.length > 0 && zrCursor1 - baseResume.length <= 4,
        `P1-02: frame 1 after rate=0 +240-char burst must advance gently (<= 4 chars), got +${(zrCursor1 - baseResume.length).toFixed(2)}`,
      );

      // 3g. Sub-line continuous target component lifecycle:
      //     (1) stays at active sublineTargetFloor during a streaming pause without prematurely jumping to measuredHeight,
      //     (2) glides monotonically UPWARD to exact natural measuredHeight on complete with 0pt downward rebound,
      //     (3) immediately releases sublineTargetActive when a trailing RichMarkdownBlock or non-paragraph block appears,
      //     (4) resets monotonic sublineTargetFloor cleanly on orientation/width change.
      const subText1 = "这是一段用于测试行内进度提前占位的普通长段落，包含足够文字触发两行排版。";
      renderMsg({
        ...baseProps,
        agentId: "ag-subline-lifecycle",
        item: { data: { text: subText1, phase: "streaming", messageId: "msg-sub-1" } },
      });
      // Advance 1 prose frame so block 0 mounts (`visibleCount === 1`).
      fakeNow += 1000 / 30;
      const [[subInitId, subInitCb]] = [...activeRafs.entries()];
      activeRafs.delete(subInitId);
      subInitCb(fakeNow);
      const subTree0 = renderMsg({
        ...baseProps,
        agentId: "ag-subline-lifecycle",
        item: { data: { text: subText1, phase: "streaming", messageId: "msg-sub-1" } },
      });
      const subInner0 = subTree0?.props?.children;
      // Initial 1-line layout (12 top + 21 line + 12 bottom = 45pt), then 2-line transparent lookahead (66pt).
      subInner0.props.onLayout({ nativeEvent: { layout: { height: 45, width: 340 } } });
      subInner0.props.onLayout({ nativeEvent: { layout: { height: 66, width: 340 } } });
      const subProse0 = subInner0?.props?.children?.props;
      assert.equal(subProse0.allowSublineTarget, true, "streaming plain paragraph enables sub-line target");
      assert.equal(typeof subProse0.onNativeVisibleBottom, "function");
      // Report continuous sub-line targets (52pt -> 61pt < 66pt measuredHeight) while streaming.
      subProse0.onNativeVisibleBottom(0, 37, 58, 52);
      subProse0.onNativeVisibleBottom(0, 58, 58, 61);
      // Run rAF until prose + sub-line height (61pt) settle while still streaming (simulating a pause).
      let prevSubH = 45;
      let maxDownwardBounce = 0;
      drainRaf(1000 / 60, 120, () => {
        const curH = renderStream("ag-subline-lifecycle", subText1, "streaming", "msg-sub-1")?.props?.style?.height;
        if (typeof curH === "number") {
          if (curH < prevSubH) maxDownwardBounce = Math.max(maxDownwardBounce, prevSubH - curH);
          prevSubH = curH;
        }
      });
      assert.equal(activeRafs.size, 0, "sub-line streaming pause retires rAF cleanly once prose + 61pt target settle");
      assert.equal(maxDownwardBounce, 0, "streaming sub-line glide must be strictly monotonic upward (0pt bounce)");
      assert.ok(prevSubH >= 60 && prevSubH <= 62, `streaming pause stays at ~61pt, got ${prevSubH}`);

      const subComplete0 = renderStream("ag-subline-lifecycle", subText1, "complete", "msg-sub-1");
      assert.equal(subComplete0?.props?.children?.props?.children?.props?.allowSublineTarget, false);
      assert.equal(activeRafs.size, 1, "complete at 61pt < 66pt wakes rAF for remaining +5pt upward glide");
      let completeRebound = 0;
      let lastCompleteH = prevSubH;
      let finalCompleteTree = subComplete0;
      drainRaf(1000 / 60, 90, () => {
        finalCompleteTree = renderStream("ag-subline-lifecycle", subText1, "complete", "msg-sub-1");
        const hNow = finalCompleteTree?.props?.style?.height;
        if (typeof hNow === "number") {
          if (hNow < lastCompleteH) completeRebound = Math.max(completeRebound, lastCompleteH - hNow);
          lastCompleteH = hNow;
        }
      });
      assert.equal(completeRebound, 0, "completion must have ZERO downward rebound (0pt)");
      assert.equal(activeRafs.size, 0, "completion glides to natural height and leaves 0 active rAFs");
      assert.equal(finalCompleteTree?.props?.style, undefined, "settled completion releases height clip");

      // Trailing RichMarkdownBlock & orientation width-change boundary:
      const subRichText1 = "普通段落第一行文字内容";
      renderStream("ag-subline-rich-release", subRichText1, "streaming", "msg-sub-rich");
      stepRaf(1000 / 30);
      const subRichInner0 = renderStream("ag-subline-rich-release", subRichText1, "streaming", "msg-sub-rich")?.props?.children;
      subRichInner0.props.onLayout({ nativeEvent: { layout: { height: 45, width: 340 } } });
      subRichInner0.props.onLayout({ nativeEvent: { layout: { height: 140, width: 340 } } });
      subRichInner0.props.children.props.onNativeVisibleBottom(0, 37, 58, 52);
      const subRichFull = `${subRichText1}\n\n[**复杂链接**](https://example.com)`;
      assert.equal(
        renderStream("ag-subline-rich-release", subRichFull, "streaming", "msg-sub-rich")?.props?.children?.props?.children?.props?.visibleCount,
        1,
        "RichMarkdownBlock waits until cursor reaches it",
      );
      let sawRichRelease = false;
      let reachedRichH = 0;
      drainRaf(1000 / 60, 160, () => {
        const t = renderStream("ag-subline-rich-release", subRichFull, "streaming", "msg-sub-rich");
        const p = t?.props?.children?.props?.children?.props;
        if (p && p.visibleCount >= 2) {
          assert.equal(p.allowSublineTarget, false, "trailing RichMarkdownBlock disables sub-line cap once mounted");
          sawRichRelease = true;
        }
        if (typeof t?.props?.style?.height === "number") reachedRichH = t.props.style.height;
      });
      assert.equal(sawRichRelease, true, "cursor reached trailing RichMarkdownBlock");
      assert.ok(reachedRichH >= 139, `trailing RichMarkdownBlock chases to 140pt, got ${reachedRichH}`);

      // Width/orientation change resets monotonic sublineTargetFloor cleanly:
      const subRotText = "用于验证横竖屏宽度变化重置行内占位单调下界的普通段落内容测试文本。";
      renderStream("ag-subline-rotate", subRotText, "streaming", "msg-sub-rot");
      stepRaf(1000 / 30);
      const subRotInner0 = renderStream("ag-subline-rotate", subRotText, "streaming", "msg-sub-rot")?.props?.children;
      subRotInner0.props.onLayout({ nativeEvent: { layout: { height: 66, width: 320 } } });
      subRotInner0.props.onLayout({ nativeEvent: { layout: { height: 108, width: 320 } } });
      subRotInner0.props.children.props.onNativeVisibleBottom(0, 79, 100, 96);
      subRotInner0.props.onLayout({ nativeEvent: { layout: { height: 66, width: 640 } } });
      const subRotAfter = renderStream("ag-subline-rotate", subRotText, "streaming", "msg-sub-rot");
      assert.ok((subRotAfter?.props?.style?.height ?? 66) <= 66, `width rotation resets height <= 66pt, got ${subRotAfter?.props?.style?.height}`);

      // 3h. Adjacent plain paragraph transparent lookahead handoff:
      const adjPara0 = "短段落测试。";
      const adjPara1 = "第二段正文内容，用来验证跨段透明预排版提前吸收段间距与首行高度。";
      const adjFull = `${adjPara0}\n\n${adjPara1}`;
      renderStream("ag-subline-adj-para", adjPara0, "streaming", "msg-adj");
      stepRaf(1000 / 30);
      const adjInner0 = renderStream("ag-subline-adj-para", adjPara0, "streaming", "msg-adj")?.props?.children;
      adjInner0.props.onLayout({ nativeEvent: { layout: { height: 45, width: 340 } } });
      adjInner0.props.children.props.onNativeVisibleBottom(0, 37, 37, 45.4);
      drainRaf(1000 / 60, 80, () => { renderStream("ag-subline-adj-para", adjPara0, "streaming", "msg-adj"); });
      assert.equal(activeRafs.size, 0, "3h setup: short paragraph 0 settled cleanly at 45pt");

      const adjTree1 = renderStream("ag-subline-adj-para", adjFull, "streaming", "msg-adj");
      const adjProse1 = adjTree1?.props?.children?.props?.children?.props;
      assert.equal(adjProse1.visibleCount, 2, "3h: paragraph 1 pre-mounts in lookahead immediately");
      assert.equal(adjProse1.allowSublineTarget, true, "3h: adjacent plain paragraphs keep continuous sub-line handoff");
      adjTree1.props.children.props.onLayout({ nativeEvent: { layout: { height: 103, width: 340 } } });

      let adjPrevH = 45;
      let adjMaxStep = 0;
      let adjMaxBounce = 0;
      let preVisibleH = 45;
      const para1Offset = adjProse1.fullBlocks[1].startOffset;
      drainRaf(1000 / 60, 90, (step) => {
        const curTree = renderStream("ag-subline-adj-para", adjFull, "streaming", "msg-adj");
        const curH = curTree?.props?.style?.height;
        if (typeof curH === "number") {
          adjMaxStep = Math.max(adjMaxStep, curH - adjPrevH);
          if (curH < adjPrevH) adjMaxBounce = Math.max(adjMaxBounce, adjPrevH - curH);
          adjPrevH = curH;
        }
        const curProse = curTree?.props?.children?.props?.children?.props;
        if (step === 0 && curProse?.onNativeVisibleBottom) curProse.onNativeVisibleBottom(para1Offset, 0, 0, 86);
        if (step === 4) preVisibleH = adjPrevH;
        if (step === 5 && curProse?.onNativeVisibleBottom) {
          curProse.onNativeVisibleBottom(0, 37, 37, 45.4); // stale block 0
          curProse.onNativeVisibleBottom(para1Offset, 74, 95, 92); // live block 1
        }
      });
      assert.ok(preVisibleH >= 55, `3h: glider pre-absorbs gap before para 1 floor arrives (got ${preVisibleH}pt)`);
      assert.ok(adjMaxStep <= 20, `3h: cross-paragraph handoff maxStep=${adjMaxStep.toFixed(2)}pt <= 20pt per 30Hz frame`);
      assert.equal(adjMaxBounce, 0, "3h: cross-paragraph streaming glide has 0pt downward bounce");

      let adjCompleteBounce = 0;
      let adjCompleteLastH = adjPrevH;
      let adjFinalTree = renderStream("ag-subline-adj-para", adjFull, "complete", "msg-adj");
      drainRaf(1000 / 60, 90, () => {
        adjFinalTree = renderStream("ag-subline-adj-para", adjFull, "complete", "msg-adj");
        const hNow = adjFinalTree?.props?.style?.height;
        if (typeof hNow === "number") {
          if (hNow < adjCompleteLastH) adjCompleteBounce = Math.max(adjCompleteBounce, adjCompleteLastH - hNow);
          adjCompleteLastH = hNow;
        }
      });
      assert.equal(adjCompleteBounce, 0, "3h: complete after cross-paragraph handoff has 0pt downward rebound");
      assert.equal(activeRafs.size, 0, "3h: complete leaves 0 active rAFs");
      assert.equal(adjFinalTree?.props?.style, undefined, "3h: complete releases height clip cleanly");

      // 3i. Trailing non-paragraph Ink block releases sublineTarget EARLY (empty code block does not).
      const paraCodePrefix = "短段落准备进入代码块。";
      const paraWithEmptyCode = `${paraCodePrefix}\n\n\`\`\`js\n`;
      const paraWithDenseCode = `${paraCodePrefix}\n\n\`\`\`js\n${Array.from({ length: 12 }, (_, i) => `f${i}()`).join("\n")}\n\`\`\``;
      renderStream("ag-subline-code-early", paraWithEmptyCode, "streaming", "msg-sc");
      stepRaf(1000 / 30);
      assert.equal(
        renderStream("ag-subline-code-early", paraWithEmptyCode, "streaming", "msg-sc")?.props?.children?.props?.children?.props?.allowSublineTarget,
        true,
        "3i: empty trailing code fence does NOT prematurely disable paragraph sub-line target",
      );
      const scDenseProse = renderStream("ag-subline-code-early", paraWithDenseCode, "streaming", "msg-sc")?.props?.children?.props?.children?.props;
      assert.equal(scDenseProse.visibleCount, 2, "3i: dense code block pre-mounts in lookahead");
      assert.equal(scDenseProse.allowSublineTarget, false, "3i: non-empty trailing code block releases sub-line cap early");

      // 3j. P1-01 + dense short-paragraph dual-reporter complete-backlog regression:
      //     12 short paragraphs (~8 chars each, total natural height 460pt) mounted inside the
      //     112-char wide paragraph lookahead pool. Drive EVERY frame with real `buildWaveInkRuns`
      //     and production `computeNativeLineFloorTargets` across BOTH separated reporters:
      //     - `lastCursorBlockIdx` reports `sublineTargetPt` (`bottomPt === 0` while still < 0.05 alpha)
      //     - `lastVisibleBlockIdx` (an earlier short paragraph) reports its real `visibleBottomPt`
      //     Verify:
      //     (1) separated reporters BOTH stay wired when cursor front outruns visible alpha >= 0.05,
      //     (2) transparent cursor-front reports NEVER lock out earlier short paragraphs from reporting real floors,
      //     (3) `phase: "complete"` keeps wide pool + sub-line pacing active until cursor reaches end,
      //     (4) ENTIRE completion trajectory (45pt -> 460pt) stays gentle (<= 10pt/60Hz frame), 0pt shrink,
      //         0pt real visible clipping, and finishes with 0 active rAFs and released height clip.
      const shortParasComplete = Array.from({ length: 12 }, (_, i) => `短段落第${i + 1}条。`).join("\n\n");
      renderMsg({
        ...baseProps,
        agentId: "ag-complete-no-shrink",
        item: { data: { text: shortParasComplete, phase: "streaming", messageId: "msg-cns" } },
      });
      fakeNow += 1000 / 30;
      {
        const [[id, cb]] = [...activeRafs.entries()];
        activeRafs.delete(id);
        cb(fakeNow);
      }
      const cnsBefore = renderMsg({
        ...baseProps,
        agentId: "ag-complete-no-shrink",
        item: { data: { text: shortParasComplete, phase: "streaming", messageId: "msg-cns" } },
      });
      const cnsBeforeInner = cnsBefore?.props?.children;
      const cnsBeforeProse = cnsBeforeInner?.props?.children?.props;
      assert.equal(cnsBeforeProse.allowWideParagraphLookahead, true, "3j setup: wide paragraph pool active");
      assert.equal(cnsBeforeProse.allowSublineTarget, true, "3j setup: sub-line pacing active");
      assert.ok(cnsBeforeProse.visibleCount >= 10, `3j setup: wide pool pre-mounted short paragraphs (${cnsBeforeProse.visibleCount})`);
      cnsBeforeInner.props.onLayout({ nativeEvent: { layout: { height: 45, width: 340 } } });
      cnsBeforeInner.props.onLayout({ nativeEvent: { layout: { height: 460, width: 340 } } });
      // Initial streaming geometry report from paragraph 0 before `phase: "complete"` arrives.
      cnsBeforeProse.onNativeVisibleBottom(0, 37, 37, 100);
      const beforeVisCount = cnsBeforeProse.visibleCount;
      const beforeP0Lookahead = resolveBlockLookaheadChars(
        "paragraph",
        0,
        cnsBeforeProse.effectiveCursor,
        cnsBeforeProse.activeWaveWidth,
        cnsBeforeProse.allowWideParagraphLookahead,
      );

      // Now `phase: "complete"` arrives while 11 short paragraphs remain unread (`cursorFloat < targetLen`).
      const cnsAfterComplete = renderMsg({
        ...baseProps,
        agentId: "ag-complete-no-shrink",
        item: { data: { text: shortParasComplete, phase: "complete", messageId: "msg-cns" } },
      });
      const cnsAfterProse = cnsAfterComplete?.props?.children?.props?.children?.props;
      assert.equal(
        cnsAfterProse.allowSublineTarget,
        true,
        "3j: complete with remaining backlog MUST keep sub-line pacing active instead of surging toward 460pt",
      );
      assert.equal(
        cnsAfterProse.allowWideParagraphLookahead,
        true,
        "3j: complete MUST keep wide paragraph lookahead pool alive while prose backlog is still gliding",
      );
      assert.ok(
        cnsAfterProse.visibleCount >= beforeVisCount,
        `3j: visibleCount must never shrink on complete (${beforeVisCount} -> ${cnsAfterProse.visibleCount})`,
      );
      const afterP0Lookahead = resolveBlockLookaheadChars(
        "paragraph",
        0,
        cnsAfterProse.effectiveCursor,
        cnsAfterProse.activeWaveWidth,
        cnsAfterProse.allowWideParagraphLookahead,
      );
      assert.ok(
        afterP0Lookahead >= beforeP0Lookahead,
        `3j: paragraph lookahead budget must never shrink on complete (${beforeP0Lookahead} -> ${afterP0Lookahead})`,
      );

      // Helper: render ProseBlocksContent in isolated hook state to verify BOTH separated reporters
      // (`lastVisibleBlockIdx` and `lastCursorBlockIdx`) and feed real `computeNativeLineFloorTargets`
      // geometry from real `buildWaveInkRuns` into the component every frame!
      const ProseFn = cnsAfterComplete?.props?.children?.props?.children?.type;
      let cnsPrevH = 45;
      let cnsFirstSixMaxStep = 0;
      let cnsAllMaxStep = 0;
      let cnsMaxShrink = 0;
      let cnsMaxClipAfterReport = 0;
      let prevTrueVisBottom = 0;
      let cnsSawSeparatedReporters = false;
      let cnsDistinctVisibleFloorBlocks = new Set();
      let cnsFinal = cnsAfterComplete;
      let cnsCommittedFrames = 0;
      let cnsSkippedVsyncs = 0;
      const cnsBlockTop = (idx) => 12 + idx * (21 + 16);
      for (let step = 0; step < 500 && activeRafs.size > 0; step += 1) {
        fakeNow += 1000 / 60;
        const tickBefore = states[0];
        const [[id, cb]] = [...activeRafs.entries()];
        activeRafs.delete(id);
        cb(fakeNow);
        if (states[0] === tickBefore) {
          cnsSkippedVsyncs += 1;
          continue;
        }
        cnsCommittedFrames += 1;
        cnsFinal = renderMsg({
          ...baseProps,
          agentId: "ag-complete-no-shrink",
          item: { data: { text: shortParasComplete, phase: "complete", messageId: "msg-cns" } },
        });
        const hNow = cnsFinal?.props?.style?.height;
        if (typeof hNow === "number") {
          if (cnsCommittedFrames <= 3) cnsFirstSixMaxStep = Math.max(cnsFirstSixMaxStep, hNow - cnsPrevH);
          cnsAllMaxStep = Math.max(cnsAllMaxStep, hNow - cnsPrevH);
          if (hNow < cnsPrevH) cnsMaxShrink = Math.max(cnsMaxShrink, cnsPrevH - hNow);
          if (prevTrueVisBottom > 0) {
            cnsMaxClipAfterReport = Math.max(
              cnsMaxClipAfterReport,
              Math.max(0, Math.min(460, prevTrueVisBottom) - hNow),
            );
          }
          cnsPrevH = hNow;
        }
        const proseEl = cnsFinal?.props?.children?.props?.children;
        const proseProps = proseEl?.props;
        // Inspect rendered InkBlockView children for real dual-reporter wiring & emit real geometry.
        if (proseProps && typeof proseProps.onNativeVisibleBottom === "function" && Number.isFinite(proseProps.effectiveCursor)) {
          const savedIdx2 = { s: stateIdx, r: refIdx, m: memoIdx, e: effectIdx };
          const savedArr2 = { s: states.slice(), r: refs.slice(), m: memos.slice(), e: effects.slice() };
          states.length = 0; refs.length = 0; memos.length = 0; effects.length = 0;
          stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
          const proseChildren = ProseFn(proseProps).props.children;
          states.length = 0; states.push(...savedArr2.s);
          refs.length = 0; refs.push(...savedArr2.r);
          memos.length = 0; memos.push(...savedArr2.m);
          effects.length = 0; effects.push(...savedArr2.e);
          stateIdx = savedIdx2.s; refIdx = savedIdx2.r; memoIdx = savedIdx2.m; effectIdx = savedIdx2.e;

          const activeReporters = proseChildren
            .map((ch, idx) => ({ ch, idx }))
            .filter(({ ch }) => ch && typeof ch.props?.onNativeVisibleBottom === "function");
          if (activeReporters.length >= 2) {
            cnsSawSeparatedReporters = true;
          }
          // Feed cursor-front reporter FIRST, then earlier visible-floor reporter, to prove
          // transparent leading paragraphs never lock out earlier short paragraphs' visible floor!
          for (let ri = activeReporters.length - 1; ri >= 0; ri -= 1) {
            const { ch, idx } = activeReporters[ri];
            const runs = ch.props.runs;
            if (!Array.isArray(runs)) continue;
            let visChars = 0;
            let laidChars = 0;
            for (const r of runs) {
              laidChars += r.text.length;
              if (r.alpha >= 0.05) visChars += r.text.length;
            }
            const res = computeNativeLineFloorTargets({
              kind: ch.props.kind,
              blockTopPt: cnsBlockTop(idx),
              availableWidthPt: ch.props.allowSublineTarget ? 340 : 0,
              lines: [{ text: ch.props.text, y: 0, width: 120, height: 21 }],
              visibleChars: visChars,
              predictedChars: visChars,
              cursorCharsInBlock: Math.max(visChars, Math.min(laidChars, ch.props.cursorCharsInBlock ?? 0)),
              safetyPx: 4,
            });
            if (res) {
              if (res.visibleBottomPt > 0) cnsDistinctVisibleFloorBlocks.add(idx);
              ch.props.onNativeVisibleBottom(
                ch.props.blockOffset,
                res.visibleBottomPt,
                res.predictedBottomPt,
                res.sublineTargetPt,
              );
            }
          }
          // Independently compute true visible bottom across ALL blocks from real `buildWaveInkRuns`
          // for next-frame clipping verification (after React commit effect reports geometry).
          let trueVisBottom = 0;
          for (let bi = 0; bi < proseProps.fullBlocks.length; bi += 1) {
            const b = proseProps.fullBlocks[bi];
            const bRuns = buildWaveInkRuns(
              b.ink.text,
              b.displayStart,
              proseProps.effectiveCursor,
              proseProps.effectiveSettled,
              proseProps.activeWaveWidth,
              112,
              proseProps.activeTailWaves,
            );
            if (bRuns.some((r) => r.alpha >= 0.05)) {
              trueVisBottom = cnsBlockTop(bi) + 21 + 4;
            }
          }
          prevTrueVisBottom = trueVisBottom;
        }
      }
      assert.equal(
        cnsSawSeparatedReporters,
        true,
        "3j: dense short paragraphs must wire BOTH lastVisibleBlockIdx and lastCursorBlockIdx simultaneously",
      );
      assert.ok(
        cnsDistinctVisibleFloorBlocks.size >= 6,
        `3j: visible bottom must advance progressively across short paragraphs (not jump at last block), saw ${cnsDistinctVisibleFloorBlocks.size} distinct blocks`,
      );
      assert.equal(
        cnsMaxClipAfterReport,
        0,
        "3j: every reported visible bottom across all 12 short paragraphs must have 0pt clipping on the height step",
      );
      assert.ok(
        cnsFirstSixMaxStep <= 16,
        `3j: first 6 frames after complete must stay gentle at 30Hz (no immediate surge), got +${cnsFirstSixMaxStep.toFixed(2)}pt`,
      );
      assert.ok(
        cnsAllMaxStep <= 28,
        `3j: 12-short-paragraph complete glide (45pt -> 460pt in ~460ms at 60Hz) must stay <= 28pt/60Hz frame, got +${cnsAllMaxStep.toFixed(2)}pt`,
      );
      assert.ok(
        cnsCommittedFrames >= 10,
        `3j: 60Hz linear glide must commit smoothly across frames (committed=${cnsCommittedFrames}, skipped=${cnsSkippedVsyncs})`,
      );
      assert.equal(cnsMaxShrink, 0, "3j: zero downward shrink throughout complete glide");
      assert.equal(activeRafs.size, 0, "3j: complete finishes cleanly with 0 active rAFs");
      assert.equal(cnsFinal?.props?.style, undefined, "3j: complete releases height clip cleanly");

      // 3k. P1-02 component check: paragraph -> 5-char short bridge -> dense code block within compact window:
      //     wide pool spans the 5-char bridge AND compact lookahead STILL mounts the dense code block
      //     so `allowSublineTarget` releases early BEFORE cursor enters the bridge!
      const bridgeCodeMd = `第一段正文测试内容。\n\n短过渡段。\n\n\`\`\`js\n${Array.from({ length: 10 }, (_, i) => `f${i}()`).join("\n")}\n\`\`\``;
      renderMsg({
        ...baseProps,
        agentId: "ag-bridge-code-early",
        item: { data: { text: bridgeCodeMd, phase: "streaming", messageId: "msg-bce" } },
      });
      fakeNow += 1000 / 30;
      {
        const [[id, cb]] = [...activeRafs.entries()];
        activeRafs.delete(id);
        cb(fakeNow);
      }
      const bceTree = renderMsg({
        ...baseProps,
        agentId: "ag-bridge-code-early",
        item: { data: { text: bridgeCodeMd, phase: "streaming", messageId: "msg-bce" } },
      });
      const bceProse = bceTree?.props?.children?.props?.children?.props;
      assert.equal(bceProse.visibleCount, 3, "3k: mounts paragraph 0 + 5-char bridge + dense code block within compact window");
      assert.equal(bceProse.allowSublineTarget, false, "3k: trailing dense code block past short bridge releases sub-line cap early");

      // 3f. Mid-stream huge reconnect (>600 chars) skips replaying old text, while a
      //     fresh first streaming packet up to 600 chars starts ink reveal at cursor 0
      //     (also leaves an active streaming rAF for the StrictMode replay check below).
      const hugeReconnect = "中途切回超长会话内容".repeat(75); // 750 chars (> 600 cap)
      const hugeTree = renderMsg({
        ...baseProps,
        agentId: "ag-huge-reconnect",
        item: { data: { text: hugeReconnect, phase: "streaming", messageId: "msg-hr" } },
      });
      const hugeProse = hugeTree?.props?.children?.props?.children?.props;
      assert.equal(hugeProse.effectiveCursor, Number.POSITIVE_INFINITY, "750-char mid-stream reconnect skips replaying old text");
      const bigFirstPacket = "首包长段落测试内容".repeat(28); // 252 chars (> old 120 cap, <= 600)
      const bigTree = renderMsg({
        ...baseProps,
        agentId: "ag-big-first",
        item: { data: { text: bigFirstPacket, phase: "streaming", messageId: "msg-bf" } },
      });
      const bigProse = bigTree?.props?.children?.props?.children?.props;
      assert.equal(bigProse.effectiveCursor, 0, "252-char first streaming packet must start ink reveal at cursor 0");
      assert.equal(activeRafs.size, 1, "252-char first streaming packet schedules rAF loop");
    } finally {
      performance.now = prevPerfNow;
    }

    // 4. React StrictMode effect replay (cleanup -> re-run effects WITHOUT re-render):
    //    newly scheduled rAF must keep running (loopActive restored to true) instead of bailing on frame 1.
    for (const e of effects) {
      if (e && typeof e.cleanup === "function") {
        e.cleanup();
        e.cleanup = null;
      }
    }
    assert.equal(activeRafs.size, 0, "StrictMode cleanup cancels active rAF");
    for (const e of effects) {
      if (e) e.cleanup = e.fn() ?? null;
    }
    assert.equal(activeRafs.size, 1, "StrictMode replay restarts rAF");
    const [[replayedId, replayedCb]] = [...activeRafs.entries()];
    activeRafs.delete(replayedId);
    replayedCb(performance.now());
    assert.equal(activeRafs.size, 1, "replayed rAF frame 1 must advance and schedule next frame (loopActive=true)");

    unmountEffects();
    assert.equal(activeRafs.size, 0, "unmount must cancel active rAF cleanly");
  } finally {
    Module._load = originalLoad;
    delete require.cache[streamPath];
    delete require.cache[agentVisPath];
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("per-glyph alpha zero-pop gate: >220ms pauses and resumed chunks never snap fading chars to 1.0 or dim backwards", () => {
  // Simulate realistic burst-and-pause streaming with 3 pauses (>220ms each, including
  // back-to-back short pauses that overlap multiple TailWaves) on a long Chinese paragraph
  // with **`bold-code`**, *italic*, and a plain [label](url) link.
  const chunks = [
    "这是一段专为 **`efe8886`** 最终定版准备的真实流式测试，第一包到达后故意停顿三百毫秒模拟模型思考间歇。",
    "紧接着第二包继续输出，包含 **`INK_ALPHA_MERGE_TOLERANCE = 0.048`** 以及 *丝滑* 过渡说明，验证之前正在淡入的三行绝不会瞬间变黑。",
    "第三包在短停顿后再续写一小句，测试连续双停顿下多条独立尾波护航互不干扰。",
    "最后第四包补上行内链接 [assistant-stream.tsx](file:///workspace/demo/paseo-plugin/client/assistant-stream.tsx) 与柔和收尾。",
  ];
  // Arrival schedule (ms): 0ms, 850ms (cursor in tail), 1650ms (cursor in tail), 2150ms (back-to-back pause)
  const arrivalMs = [0, 850, 1650, 2150];
  const completeAtMs = 2400;

  let rawText = chunks[0];
  let blocks = splitStreamingMarkdownBlocks(rawText, true);
  let targetLen = totalBlockDisplayLength(blocks);
  let prevTargetLen = targetLen;
  let cursor = 0;
  let settledFloor = 0;
  let tailWaves = [];
  let rate = 0;
  let waveWidth = 24;
  let nextChunkIdx = 1;

  const prevAlphas = new Map();
  let maxSingleFrameJump = 0;
  let pauseResumeEvents = 0;
  const dt = 1000 / 30;

  for (let frame = 0, tMs = 0; frame < 240; frame += 1, tMs += dt) {
    while (nextChunkIdx < chunks.length && tMs >= arrivalMs[nextChunkIdx]) {
      const nextRaw = rawText + chunks[nextChunkIdx];
      blocks = updateStreamingMarkdownBlocks(rawText, blocks, nextRaw, true, true);
      rawText = nextRaw;
      assert.equal(blocks.length, 1);
      assert.ok(blocks[0].ink !== null, `chunk ${nextChunkIdx} must remain on ink-wave path (no RichMarkdownBlock pop)`);
      targetLen = totalBlockDisplayLength(blocks);
      if (targetLen > prevTargetLen && cursor > prevTargetLen) {
        const paused = recordPauseTailWave(tailWaves, settledFloor, prevTargetLen, cursor, waveWidth);
        tailWaves = paused.tailWaves;
        settledFloor = paused.settledFloor;
        cursor = prevTargetLen;
        pauseResumeEvents += 1;
      }
      prevTargetLen = targetLen;
      nextChunkIdx += 1;
    }

    const isComplete = tMs >= completeAtMs;
    const step = stepRevealPacer(cursor, rate, targetLen, dt, isComplete, waveWidth);
    cursor = step.cursorUtf16;
    rate = step.rateCps;
    if (cursor < targetLen) {
      waveWidth = stepDynamicWaveWidth(waveWidth, rate, dt);
    }
    const baseSettled = Math.max(settledFloor, Math.min(targetLen, Math.floor(cursor - waveWidth)));
    const advanced = stepTailWaves(tailWaves, baseSettled, cursor, dt, waveWidth);
    tailWaves = advanced.tailWaves;
    settledFloor = advanced.settledFloor;

    const inkText = blocks[0].ink.text;
    const runs = buildWaveInkRuns(inkText, 0, cursor, settledFloor, waveWidth, 36, tailWaves);
    // Expand per-character alpha map and assert strict monotonicity + bounded per-frame jump.
    let offset = 0;
    for (const run of runs) {
      for (let k = 0; k < run.text.length; k += 1) {
        const idx = offset + k;
        const prevA = prevAlphas.get(idx) ?? 0;
        const nextA = run.alpha;
        // Allow tiny quantization jitter from span merging (0.048 tolerance) and dynamic wave widening,
        // while strictly forbidding any visible dimming backwards (> 0.08) or abrupt pop-in.
        assert.ok(
          nextA >= prevA - 0.08,
          `glyph #${idx} dimmed visibly backwards on frame ${frame}: ${prevA} -> ${nextA}`,
        );
        const delta = nextA - prevA;
        if (delta > maxSingleFrameJump) maxSingleFrameJump = delta;
        assert.ok(
          !(prevA < 0.45 && nextA >= 0.995),
          `glyph #${idx} popped abruptly from ${prevA} to ${nextA} on frame ${frame}`,
        );
        assert.ok(
          delta <= 0.35,
          `glyph #${idx} alpha jump ${delta.toFixed(3)} exceeded 0.35 on frame ${frame} (${prevA} -> ${nextA})`,
        );
        prevAlphas.set(idx, nextA);
      }
      offset += run.text.length;
    }

    if (isComplete && cursor >= targetLen + waveWidth - 0.05 && tailWaves.length === 0) {
      break;
    }
  }

  assert.ok(pauseResumeEvents >= 2, `expected >= 2 pause-resume tail-wave events, got ${pauseResumeEvents}`);
  assert.equal(tailWaves.length, 0, "all pause tail waves must finish cleanly");
  assert.ok(
    maxSingleFrameJump <= 0.35,
    `max single-frame per-glyph alpha delta should stay smooth (<= 0.35), got ${maxSingleFrameJump.toFixed(3)}`,
  );
  // Every single glyph in the final text must settle at full alpha = 1.
  const finalLen = blocks[0].ink.text.length;
  for (let i = 0; i < finalLen; i += 1) {
    assert.equal(prevAlphas.get(i), 1, `glyph #${i} must settle at alpha=1`);
  }

  // P1-03: short opening glyph paused at narrow waveWidth=25 (cursor=19, alpha ~0.85)
  // followed by a sudden 400-char burst widening the main wave must NEVER dim glyph #0 backwards.
  const burstText = "首" + "高速突发长文内容测试段落".repeat(34);
  let twList = [];
  let sFloor = 0;
  let cur = 19;
  let bRate = 24;
  let bWave = 25;
  const beforeRuns = buildWaveInkRuns("首", 0, cur, sFloor, bWave, 36, twList);
  let prevGlyph0Alpha = beforeRuns[0].alpha;
  assert.ok(prevGlyph0Alpha > 0.8, `P1-03 setup: glyph 0 should start near 0.85, got ${prevGlyph0Alpha}`);
  // 400-char burst arrives while cursor > prevEnd (1).
  const pausedBurst = recordPauseTailWave(twList, sFloor, 1, cur, bWave);
  twList = pausedBurst.tailWaves;
  sFloor = pausedBurst.settledFloor;
  cur = 1;
  for (let f = 0; f < 40; f += 1) {
    const step = stepRevealPacer(cur, bRate, burstText.length, dt, false, bWave);
    cur = step.cursorUtf16;
    bRate = step.rateCps;
    bWave = stepDynamicWaveWidth(bWave, bRate, dt);
    const baseS = Math.max(sFloor, Math.min(burstText.length, Math.floor(cur - bWave)));
    const adv = stepTailWaves(twList, baseS, cur, dt, bWave);
    twList = adv.tailWaves;
    sFloor = adv.settledFloor;
    const runsNow = buildWaveInkRuns(burstText, 0, cur, sFloor, bWave, 36, twList);
    const g0Alpha = runsNow[0].alpha;
    assert.ok(
      g0Alpha >= prevGlyph0Alpha - 0.001,
      `P1-03: glyph #0 dimmed backwards during 400-char burst wave widening (frame ${f}, waveWidth=${bWave}): ${prevGlyph0Alpha} -> ${g0Alpha}`,
    );
    prevGlyph0Alpha = g0Alpha;
  }
  assert.equal(prevGlyph0Alpha, 1, "P1-03: glyph #0 finishes cleanly at alpha=1");

  // Piecewise-linear saturation breakpoint check: settledFloor=36, narrow tailWave
  // (end=60, cursor=75, width=25) vs wide main wave (cursor=96, width=60). At both
  // endpoints (36 and 60) main >= tail (1.0 >= 1.0 and 0.6 >= 0.6), yet at interior
  // saturation breakpoint x=50 tail is 1.0 while main is only 0.767. `stepTailWaves`
  // MUST retain the tailWave so every glyph in [36, 60) remains strictly monotonic.
  const satText = "饱和折点追越校验字符".repeat(12); // 120 chars
  let satWaves = [{ end: 60, cursor: 75, waveWidth: 25 }];
  let satFloor = 36;
  let satMainCur = 96;
  const satMainW = 60;
  const expandAlphas = (runs) => {
    const out = [];
    for (const r of runs) {
      for (let k = 0; k < r.text.length; k += 1) out.push(r.alpha);
    }
    return out;
  };
  let prevSatAlphas = expandAlphas(buildWaveInkRuns(satText, 0, satMainCur, satFloor, satMainW, 36, satWaves));
  assert.equal(prevSatAlphas[50], 1, "setup: interior breakpoint x=50 starts at alpha=1.0 via tailWave");
  // Step with dt=0 first (pure eviction check at exact counterexample coordinates).
  const adv0 = stepTailWaves(satWaves, satFloor, satMainCur, 0, satMainW);
  assert.equal(adv0.tailWaves.length, 1, "must NOT evict narrow tailWave while interior breakpoint x=50 > main wave");
  // Now advance both waves to completion and assert zero dimming on every glyph in [0, 60).
  for (let f = 0; f < 30; f += 1) {
    satMainCur += 2.5;
    const adv = stepTailWaves(satWaves, satFloor, satMainCur, dt, satMainW);
    satWaves = adv.tailWaves;
    satFloor = Math.max(adv.settledFloor, Math.floor(satMainCur - satMainW));
    const curAlphas = expandAlphas(buildWaveInkRuns(satText, 0, satMainCur, satFloor, satMainW, 36, satWaves));
    for (let i = 0; i < 60; i += 1) {
      assert.ok(
        (curAlphas[i] ?? 0) >= (prevSatAlphas[i] ?? 0) - 0.001,
        `saturation breakpoint eviction check: glyph #${i} dimmed on frame ${f}: ${prevSatAlphas[i]} -> ${curAlphas[i]}`,
      );
    }
    prevSatAlphas = curAlphas;
  }
  assert.equal(satWaves.length, 0, "tailWave eventually retires cleanly once genuinely overtaken or complete");
});

test("smooth S-curve burst acceleration gate: 30Hz lockstep linear glider stays zero-clip on sudden +240/+400 bursts", () => {
  const dt30 = 1000 / 30;

  // Verify full 16pt pre-chase warning band activates at 8pt above floor (inside 0..16pt).
  const baseGlide = stepLinearHeight(90, 0, 140, dt30).height;
  const preChased = stepLinearHeight(90, 0, 140, dt30, { visibleFloorHeight: 82 }).height;
  assert.ok(
    preChased > baseGlide,
    `16pt warning band must already gently lift when 8pt above floor (base=${baseGlide.toFixed(2)}, lifted=${preChased.toFixed(2)})`,
  );

  for (const [label, initialRate, burstSize, floorDelayFrames, maxStepLimit, maxJerkLimit] of [
    ["cruise-240", 40, 240, 0, 28.0, 9.5],
    ["zero-resume-240", 0, 240, 0, 28.0, 9.5],
    ["delayed-floor-240", 40, 240, 1, 28.0, 9.5],
    ["zero-resume-400", 0, 400, 0, 38.0, 13.0],
  ]) {
    let cur = 40;
    let rate = initialRate;
    let wave = 28;
    const target = 40 + burstSize;
    let h = 42;
    let v = initialRate > 0 ? 30 : 0;
    let targetH = 42;
    let floorH = 42;
    let trueFloorH = 42;
    let predFloorH = 42;
    const floorQueue = [];

    const rates = [];
    const dHs = [];
    let maxClip = 0;

    for (let f = 0; f < 45; f += 1) {
      const st = stepRevealPacer(cur, rate, target, dt30, false, wave);
      cur = st.cursorUtf16;
      rate = st.rateCps;
      wave = stepDynamicWaveWidth(wave, rate, dt30);
      rates.push(rate);
      const lookahead = dynamicLookaheadForWave(wave);
      // Realistic discrete wraps (20 chars/line) + paragraph gaps (+16pt every 80 chars).
      const reached = Math.min(target, cur + lookahead);
      targetH = Math.max(targetH, Math.ceil(reached / 20) * 21 + Math.floor(reached / 80) * 16);
      // Low-alpha visible bottom (`alpha >= 0.05` => `t >= 0.13`) + 4pt descent cushion,
      // plus next-physical-line (+1 line capped) predicted bottom.
      const visChar = Math.max(0, cur - wave * 0.13);
      const visLine = Math.ceil(visChar / 20);
      const rawFloor = visLine * 21 + Math.floor(visChar / 80) * 16 + 4;
      const predChar = Math.min(reached, visChar + Math.max(4, Math.min(28, Math.round((rate * 0.08) / 4) * 4)));
      const predLine = Math.min(Math.ceil(reached / 20), visLine + 1, Math.max(visLine, Math.ceil(predChar / 20)));
      const rawPred = Math.max(rawFloor, predLine * 21 + Math.floor(predChar / 80) * 16 + 4);
      trueFloorH = Math.max(trueFloorH, rawFloor);
      floorQueue.push({ at: f + floorDelayFrames, val: rawFloor, pred: rawPred });
      while (floorQueue.length > 0 && floorQueue[0].at <= f) {
        const item = floorQueue.shift();
        floorH = Math.max(floorH, item.val);
        predFloorH = Math.max(predFloorH, item.pred);
      }
      const trueSafeFloor = Math.min(targetH, trueFloorH);
      const hs = stepLinearHeight(h, v, targetH, dt30, {
        rateCps: rate,
        visibleFloorHeight: floorH,
        predictedFloorHeight: predFloorH,
      });
      dHs.push(hs.height - h);
      h = hs.height;
      v = hs.velocity;
      maxClip = Math.max(maxClip, Math.max(0, trueSafeFloor - h));
    }

    assert.ok(rates[0] <= 80, `${label}: frame 1 must accelerate gently (<= 80 cps), got ${rates[0]}`);
    for (let i = 1; i < 6; i += 1) {
      assert.ok(rates[i] > rates[i - 1], `${label}: burst frame ${i} should ramp smoothly`);
      assert.ok(
        rates[i] / rates[i - 1] <= 1.65,
        `${label}: burst frame ${i} rate ratio ${(rates[i] / rates[i - 1]).toFixed(2)}x too abrupt`,
      );
    }
    if (floorDelayFrames === 0) {
      assert.equal(maxClip, 0, `${label}: production stepLinearHeight must guarantee 0pt visible clipping`);
    } else {
      // With a 1-frame (33ms) async floor-callback delay, the linear glider + 16pt band still keeps
      // transient deficit against the un-delayed floor (+4pt safety pad) within <= 6pt (~2pt glyph).
      assert.ok(
        maxClip <= 6.0,
        `${label}: 33ms delayed floor callback must keep transient deficit <= 6pt, got ${maxClip.toFixed(2)}pt`,
      );
    }
    assert.ok(cur >= target, `${label}: burst must catch up cleanly within 1.5s (${cur}/${target})`);

    const maxStep = Math.max(...dHs);
    let maxJerk = 0;
    for (let i = 1; i < dHs.length; i += 1) {
      maxJerk = Math.max(maxJerk, Math.abs(dHs[i] - dHs[i - 1]));
    }
    assert.ok(maxStep <= maxStepLimit, `${label}: max 30Hz height step ${maxStep.toFixed(2)}pt > ${maxStepLimit}pt`);
    assert.ok(maxJerk <= maxJerkLimit, `${label}: max 30Hz height jerk ${maxJerk.toFixed(2)}pt > ${maxJerkLimit}pt`);
  }

  // Exact ODE + trapezoidal midpoint invariance during burst acceleration (both rate AND cursor).
  const one = stepRevealPacer(24, 40, 270, 33, false, 38);
  const h1 = stepRevealPacer(24, 40, 270, 16.5, false, 38);
  const h2 = stepRevealPacer(h1.cursorUtf16, h1.rateCps, 270, 16.5, false, 38);
  assert.ok(
    Math.abs(one.rateCps - h2.rateCps) < 2,
    `ODE burst rate must be frame-rate invariant (${one.rateCps} vs ${h2.rateCps})`,
  );
  assert.ok(
    Math.abs(one.cursorUtf16 - h2.cursorUtf16) < 0.1,
    `trapezoidal burst cursor must be frame-rate invariant (${one.cursorUtf16.toFixed(3)} vs ${h2.cursorUtf16.toFixed(3)})`,
  );
});

test("native scroll quantization (>0.5pt threshold) and predicted next-line floor keep iOS scroll commits clean", () => {
  assert.ok(NATIVE_SCROLL_MIN_STEP_PT > 0.5, "min native scroll commit must strictly exceed RN 0.5pt threshold");
  const round3x = (pt) => Math.round(pt * 3) / 3;
  const round2x = (pt) => Math.round(pt * 2) / 2;

  // @3x iPhone: a +0.333pt mid-motion step is held back instead of being silently discarded
  // by iOS RCTScrollViewComponentView (`ABS(deltaY) > 0.5`), then commits cleanly at +0.667pt.
  let committed3x = 100;
  committed3x = quantizeNativeScrollHeight(100.33, committed3x, 120, false, true, round3x);
  assert.equal(committed3x, 100, "@3x holds back +0.333pt sub-threshold delta mid-motion");
  committed3x = quantizeNativeScrollHeight(100.67, committed3x, 120, false, true, round3x);
  assert.ok(committed3x - 100 > 0.5, `@3x commits once accumulated >0.5pt, got ${committed3x}`);
  // Final settled frame always commits exact target even if remainder < 0.6pt.
  const settled3x = quantizeNativeScrollHeight(120, 119.67, 120, true, true, round3x);
  assert.equal(settled3x, 120, "settled frame commits exact final target height");

  // @2x iPhone/iPad: +0.5pt mid-motion delta is held back (RN uses strict `> 0.5`), commits at +1.0pt.
  let committed2x = 100;
  committed2x = quantizeNativeScrollHeight(100.5, committed2x, 120, false, true, round2x);
  assert.equal(committed2x, 100, "@2x holds back exact +0.5pt delta (strict > 0.5 in RN)");
  committed2x = quantizeNativeScrollHeight(101.0, committed2x, 120, false, true, round2x);
  assert.equal(committed2x, 101, "@2x commits once accumulated to +1.0pt > 0.5pt");

  // Web commits every physical-pixel step immediately (no RN >0.5pt anchor filter).
  const webStep = quantizeNativeScrollHeight(100.33, 100, 120, false, false, round3x);
  assert.ok(webStep > 100, "Web commits sub-0.5pt pixel steps immediately");

  // Predicted next-line floor softly lifts the spring ahead of the wrap WITHOUT hard-snapping
  // to the predicted line (hard safety floor still applies only to actually-visible `visibleFloor`),
  // AND even a tall predicted floor (`h=69, measured=145, visible=48, predicted=124`) stays
  // strictly bounded per frame instead of jumping +29pt on frame 1.
  const dt60 = 1000 / 60;
  const withoutPred = stepHeightWithFloor(65, 0, 120, 65, dt60, 0);
  const withPred = stepHeightWithFloor(65, 0, 120, 65, dt60, 86);
  assert.ok(
    withPred.height > withoutPred.height,
    `predicted next-line floor (86pt) must softly lift spring ahead of wrap (${withoutPred.height.toFixed(2)} -> ${withPred.height.toFixed(2)})`,
  );
  assert.ok(
    withPred.height < 86,
    `predicted floor must NEVER hard-snap height to 86pt (got ${withPred.height.toFixed(2)})`,
  );
  const tallPredStep = stepHeightWithFloor(69, 0, 145, 48, dt60, 124);
  const tallPredDelta = tallPredStep.height - 69;
  assert.ok(
    tallPredDelta <= 12,
    `tall predicted floor must stay smoothly capped per 60Hz frame (<= 12pt), got +${tallPredDelta.toFixed(2)}pt`,
  );
});

test("computeNativeLineFloorTargets: continuous sub-line target across wraps, short lines, pause width-ratio, and non-paragraph exclusion", () => {
  const availableWidth = 340;
  const blockTop = 12;
  const safety = 4;

  // 1. Multi-line wrap continuity with transparent pre-laid-out next line:
  //    line 0 (full width 340pt, 20 chars) -> line 1 (full width 340pt, 20 chars).
  //    As cursor crosses end of line 0 (`f=1`) into start of line 1 (`f=0`),
  //    `Y0 + 4 + 1.0*21` (58pt) connects seamlessly to `Y1 + 4 + 0.0*21` (58pt) with 0pt step jump!
  const twoFullLines = [
    { text: "第一行满宽文字内容测试长度二十个字左右啊", y: 0, width: 340, height: 21 },
    { text: "第二行透明预排版文字内容测试长度二十个字", y: 21, width: 340, height: 21 },
  ];
  const line0Start = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: twoFullLines,
    visibleChars: 1,
    predictedChars: 5,
    cursorCharsInBlock: 1,
    safetyPx: safety,
  });
  const line0Half = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: twoFullLines,
    visibleChars: 8,
    predictedChars: 12,
    cursorCharsInBlock: 10,
    safetyPx: safety,
  });
  const line0End = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: twoFullLines,
    visibleChars: 18,
    predictedChars: 20,
    cursorCharsInBlock: 20,
    safetyPx: safety,
  });
  const line1Start = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: twoFullLines,
    visibleChars: 20,
    predictedChars: 24,
    cursorCharsInBlock: 20.25,
    safetyPx: safety,
  });
  assert.ok(line0Start && line0Half && line0End && line1Start);
  assert.ok(line0Start.sublineTargetPt < line0Half.sublineTargetPt);
  assert.ok(line0Half.sublineTargetPt < line0End.sublineTargetPt);
  assert.equal(
    line0End.sublineTargetPt,
    12 + 21 + 4 + (SUBLINE_LEAD_LINES + 1) * 21,
    "end of full line 0 reaches exact next-line leading baseline (Y + 4 + (1.5+1)*L)",
  );
  assert.ok(
    Math.abs(line1Start.sublineTargetPt - line0End.sublineTargetPt) < 0.5,
    `wrap boundary must be continuous (line0End=${line0End.sublineTargetPt}, line1Start=${line1Start.sublineTargetPt})`,
  );

  // 2. Early explicit newline / half-line pause (40% width):
  //    Even when cursor reaches the end of the paused 6-char line (or tail wave overshoots),
  //    widthRatio (`136 / 340 = 0.4`) prevents falsely reporting 100% progress.
  const pausedHalfLine = [{ text: "短句暂停示例", y: 0, width: 136, height: 21 }];
  const pausedAtEnd = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: pausedHalfLine,
    visibleChars: 6,
    predictedChars: 6,
    cursorCharsInBlock: 6,
    safetyPx: safety,
  });
  const pausedOvershoot = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: pausedHalfLine,
    visibleChars: 6,
    predictedChars: 6,
    cursorCharsInBlock: 40, // simulated tail-wave overshoot clamped by charRatio
    safetyPx: safety,
  });
  assert.ok(pausedAtEnd && pausedOvershoot);
  assert.equal(
    pausedAtEnd.sublineTargetPt,
    Number((12 + 21 + 4 + (SUBLINE_LEAD_LINES + 0.4) * 21).toFixed(2)),
    "40% half-line uses widthRatio=0.4 plus leading headroom (clamped by measuredHeight in live render)",
  );
  assert.equal(pausedOvershoot.sublineTargetPt, pausedAtEnd.sublineTargetPt, "tail wave cannot fabricate extra progress past laid-out width");

  // 3. Early explicit newline followed by line 2: stays monotonic with no overshoot.
  const explicitBreak = [
    { text: "短行结束\n", y: 0, width: 136, height: 21 },
    { text: "下一行继续写", y: 21, width: 170, height: 21 },
  ];
  const beforeBreak = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: explicitBreak,
    visibleChars: 4,
    predictedChars: 5,
    cursorCharsInBlock: 5,
    safetyPx: safety,
  });
  const afterBreak = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: availableWidth,
    lines: explicitBreak,
    visibleChars: 6,
    predictedChars: 8,
    cursorCharsInBlock: 6,
    safetyPx: safety,
  });
  assert.ok(beforeBreak && afterBreak);
  assert.ok(afterBreak.sublineTargetPt > beforeBreak.sublineTargetPt, "explicit newline advances monotonically without backward jump");

  // 4. Non-paragraph blocks disable sub-line target cleanly.
  for (const kind of ["heading", "code", "blockquote", "bullet", "ordered"]) {
    const res = computeNativeLineFloorTargets({
      kind,
      blockTopPt: blockTop,
      availableWidthPt: availableWidth,
      lines: twoFullLines,
      visibleChars: 10,
      predictedChars: 14,
      cursorCharsInBlock: 12,
      safetyPx: safety,
    });
    assert.ok(res, `${kind} still returns visible/predicted floors`);
    assert.equal(res.sublineTargetPt, undefined, `${kind} must disable sub-line target`);
  }

  // 5. Missing/disabled availableWidthPt (`0`) safely disables sub-line target.
  const disabledWidth = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: blockTop,
    availableWidthPt: 0,
    lines: twoFullLines,
    visibleChars: 10,
    predictedChars: 14,
    cursorCharsInBlock: 12,
    safetyPx: safety,
  });
  assert.equal(disabledWidth?.sublineTargetPt, undefined, "availableWidthPt=0 disables sub-line target");

  // 6. 10-line high-throughput continuous paragraph simulation (60 cps & 120 cps):
  //    With 1.5-line leading headroom + active-paragraph 56..96-char lookahead, the 60Hz spring
  //    has ZERO hard-floor snaps from frame 0 and ZERO cushion-band interventions while cruising.
  for (const speedCps of [60, 120]) {
    const lineChars = 20;
    const totalLines = 10;
    const totalChars = lineChars * totalLines;
    const simLines = Array.from({ length: totalLines }, (_, idx) => ({
      text: "测".repeat(lineChars),
      y: idx * 21,
      width: availableWidth,
      height: 21,
    }));
    let cursor = 1;
    let h = 12 + 21 + 12; // initial 1-line natural height = 45pt
    let v = 0;
    let hardFloorHits = 0;
    let cruiseFloorInterventions = 0;
    const dt60 = 1000 / 60;
    for (let f = 0; f < 240 && cursor < totalChars - lineChars; f += 1) {
      cursor = Math.min(totalChars, cursor + (speedCps * dt60) / 1000);
      const wave = speedCps >= 100 ? 72 : 46;
      const lookahead = resolveBlockLookaheadChars("paragraph", 0, cursor, wave);
      const laidOutLines = Math.min(totalLines, Math.ceil((cursor + lookahead) / lineChars));
      const measuredH = 12 + laidOutLines * 21 + 12;
      const visChars = Math.max(1, Math.floor(cursor - wave * 0.13));
      const geom = computeNativeLineFloorTargets({
        kind: "paragraph",
        blockTopPt: 12,
        availableWidthPt: availableWidth,
        lines: simLines.slice(0, laidOutLines),
        visibleChars: visChars,
        predictedChars: visChars,
        cursorCharsInBlock: cursor,
        safetyPx: 4,
      });
      const targetH = Math.min(measuredH, Math.max(h, geom.sublineTargetPt, geom.visibleBottomPt));
      const pureSpring = stepSmoothHeight(h, v, targetH, dt60);
      const withFloor = stepHeightWithFloor(h, v, targetH, geom.visibleBottomPt, dt60, 0);
      const safeFloor = Math.min(targetH, geom.visibleBottomPt);
      if (pureSpring.height < safeFloor) {
        hardFloorHits += 1;
      }
      if (f >= 6 && Math.abs(withFloor.height - pureSpring.height) > 0.01) {
        cruiseFloorInterventions += 1;
      }
      h = withFloor.height;
      v = withFloor.velocity;
    }
    assert.equal(hardFloorHits, 0, `${speedCps} cps 10-line wrap must have ZERO hard-floor snaps from frame 0`);
    assert.equal(
      cruiseFloorInterventions,
      0,
      `${speedCps} cps 10-line wrap must have ZERO cushion interventions once cruising, got ${cruiseFloorInterventions}`,
    );
  }

  // 7. Cross-block lookahead isolation (P1 regression):
  //    Long paragraph followed by a dense 20-line short code block (`a()\nb()\n...`).
  //    Even at high waveWidth=120 (where active paragraph gets 96 chars), the moment the
  //    code block mounts in cross-block lookahead at distance 43 chars ahead of cursor,
  //    its actual `buildWaveInkRuns` budget MUST stay capped at 44 chars -> only 1 char
  //    pre-laid out (1 line), NEVER 53 chars (~15 lines / +285pt height spike)!
  const longPara = "这是一个较长的普通段落用来验证跨块预算严格隔离不会撑爆下方短行代码块。".repeat(4);
  const denseShortCode = Array.from({ length: 20 }, (_, i) => `f${i}()`).join("\n");
  const paraPlusCode = `${longPara}\n\n\`\`\`js\n${denseShortCode}\n\`\`\``;
  const pcBlocks = splitStreamingMarkdownBlocks(paraPlusCode, true);
  assert.equal(pcBlocks.length, 2);
  assert.equal(pcBlocks[0].ink?.kind, "paragraph");
  assert.equal(pcBlocks[1].ink?.kind, "code");
  const codeBlock = pcBlocks[1];
  const highWave = 120;
  const cursorBeforeCode = codeBlock.displayStart - 43;
  // Mount timing uses compact/44-char cross-block budget -> block 1 just becomes visible at distance 43.
  const visCountAt43 = countVisibleWaveBlocks(
    pcBlocks,
    cursorBeforeCode,
    totalBlockDisplayLength(pcBlocks),
    dynamicLookaheadForWave(highWave),
  );
  assert.equal(visCountAt43, 2, "code block enters lookahead at distance 43 (< 44 cap)");
  // Active paragraph gets wide 96-char budget, whereas pre-mounted code block gets <= 44 chars!
  const activeParaBudget = resolveBlockLookaheadChars("paragraph", pcBlocks[0].displayStart, cursorBeforeCode, highWave);
  const preMountedCodeBudget = resolveBlockLookaheadChars("code", codeBlock.displayStart, cursorBeforeCode, highWave);
  const activeCodeBudget = resolveBlockLookaheadChars("code", codeBlock.displayStart, codeBlock.displayStart + 2, highWave);
  assert.equal(activeParaBudget, 150, "active paragraph keeps wide 150-char intra-paragraph budget at wave=120");
  assert.equal(
    resolveBlockLookaheadChars("paragraph", pcBlocks[0].displayStart, cursorBeforeCode, highWave, false),
    58,
    "Web / non-wide mode stays on compact 58-char paragraph budget",
  );
  // Active code block followed by a plain paragraph MUST NOT use wide paragraph lookahead to pre-mount it early.
  const codeThenPara = splitStreamingMarkdownBlocks(
    "```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n```\n\n下一段普通正文。",
    true,
  );
  assert.equal(codeThenPara.length, 2);
  assert.ok(codeThenPara[1].displayStart > 60, "setup: code block display length > 60");
  assert.equal(
    countVisibleWaveBlocks(
      codeThenPara,
      codeThenPara[1].displayStart - 50,
      totalBlockDisplayLength(codeThenPara),
      dynamicLookaheadForWave(46),
      dynamicParagraphLookaheadForWave(46),
    ),
    1,
    "active code block does NOT pre-mount trailing paragraph 50 chars ahead via wide paragraph budget",
  );
  // Short bridge paragraph between two normal paragraphs: wide paragraph pool spans past the short bridge
  // into the 3rd paragraph so sub-line target never hits a ceiling at the bridge, while stopping at a code block
  // when the code block is outside the compact window, AND still mounting it when inside the compact window (P1-02).
  const bridgeParas = splitStreamingMarkdownBlocks(
    "第一段普通正文内容测试。\n\n短过渡段。\n\n第三段普通正文继续输出足够长超过紧凑窗口限制。\n\n```js\nconst x = 1;\n```",
    true,
  );
  assert.equal(bridgeParas.length, 4);
  assert.equal(
    countVisibleWaveBlocks(
      bridgeParas,
      5,
      totalBlockDisplayLength(bridgeParas),
      dynamicLookaheadForWave(46),
      dynamicParagraphLookaheadForWave(46),
    ),
    3,
    "wide paragraph pool spans short bridge paragraph into paragraph 3 while stopping before far trailing code block",
  );
  // P1-02 exact counterexample: 5 chars left in paragraph 0 + 5-char bridge -> dense code block only 10 chars away (< 24 compact window).
  const tightBridgeCode = splitStreamingMarkdownBlocks(
    "第一段正文末尾五字。\n\n短过渡段。\n\n```js\nf0()\nf1()\nf2()\n```",
    true,
  );
  assert.equal(tightBridgeCode.length, 3);
  const tightCursor = tightBridgeCode[0].displayEnd - 5;
  assert.equal(
    countVisibleWaveBlocks(
      tightBridgeCode,
      tightCursor,
      totalBlockDisplayLength(tightBridgeCode),
      dynamicLookaheadForWave(46),
      dynamicParagraphLookaheadForWave(46),
    ),
    3,
    "P1-02: after spanning a 5-char bridge, code block 10 chars away (< 24 compact window) MUST still pre-mount",
  );
  // Same tight bridge followed by a RichMarkdownBlock: Rich still NEVER pre-mounts ahead of cursor.
  const tightBridgeRich = splitStreamingMarkdownBlocks(
    "第一段正文末尾五字。\n\n短过渡段。\n\n[**复杂链接**](https://example.com)",
    true,
  );
  assert.equal(tightBridgeRich.length, 3);
  assert.equal(
    countVisibleWaveBlocks(
      tightBridgeRich,
      tightBridgeRich[0].displayEnd - 5,
      totalBlockDisplayLength(tightBridgeRich),
      dynamicLookaheadForWave(46),
      dynamicParagraphLookaheadForWave(46),
    ),
    2,
    "P1-02: RichMarkdownBlock after short bridge still NEVER pre-mounts ahead of cursor",
  );
  assert.equal(preMountedCodeBudget, 44, "pre-mounted cross-block code block is strictly capped at 44 chars");
  assert.equal(activeCodeBudget, 58, "entered code block keeps original compact 58-char max budget");
  const codeRunsAtMount = buildWaveInkRuns(
    codeBlock.ink.text,
    codeBlock.displayStart,
    cursorBeforeCode,
    0,
    highWave,
    preMountedCodeBudget,
  );
  const preLaidOutCodeText = codeRunsAtMount.map((r) => r.text).join("");
  const preLaidOutCodeLines = preLaidOutCodeText.length > 0 ? preLaidOutCodeText.split("\n").length : 0;
  assert.ok(
    preLaidOutCodeText.length <= 6 && preLaidOutCodeLines <= 1,
    `newly mounted short-line code block at dist=43 must pre-lay out <= 6 chars (word-snapped) / 1 line (not 53 chars / 10+ lines), got ${preLaidOutCodeText.length} chars / ${preLaidOutCodeLines} lines`,
  );
  // Verify the resulting 60Hz height step across that first-mount boundary stays gentle (no sudden multi-line lurch).
  const beforeMountH = 180;
  const afterMountMeasuredH = beforeMountH + 16 + 24 + preLaidOutCodeLines * 19; // gap + code padding + 1 line
  const firstMountStep = stepSmoothHeight(beforeMountH, 50, afterMountMeasuredH, 1000 / 60);
  assert.ok(
    firstMountStep.height - beforeMountH <= 10,
    `first-mount height step into short-line code block must stay gentle (<= 10pt), got +${(firstMountStep.height - beforeMountH).toFixed(2)}pt`,
  );

  // 8. Early cursor-entry sub-line target (`visibleChars === 0, cursorCharsInBlock > 0`) +
  //    continuous two-paragraph velocity gate (eliminates sudden upward surge across paragraph breaks):
  //    The moment cursor crosses from paragraph 0 into paragraph 1 (even before any char in
  //    paragraph 1 reaches alpha >= 0.05), `computeNativeLineFloorTargets` immediately returns
  //    paragraph 1's sub-line target (`visibleBottomPt === 0`) so the spring glides smoothly
  //    across the 16pt paragraph gap with ZERO sudden speed spike (peak <= 1.35x cruising speed).
  const para2EarlyEntry = computeNativeLineFloorTargets({
    kind: "paragraph",
    blockTopPt: 12 + 5 * 21 + 16, // after a 5-line paragraph + 16pt gap = 133pt
    availableWidthPt: availableWidth,
    lines: twoFullLines,
    visibleChars: 0,
    predictedChars: 0,
    cursorCharsInBlock: 1,
    safetyPx: safety,
  });
  assert.ok(para2EarlyEntry, "cursorCharsInBlock > 0 must immediately produce sub-line target even when visibleChars === 0");
  assert.equal(para2EarlyEntry.visibleBottomPt, 0, "visibleBottomPt stays 0 before any glyph hits alpha >= 0.05");
  assert.equal(
    para2EarlyEntry.sublineTargetPt,
    Number((133 + 21 + 4 + (SUBLINE_LEAD_LINES + 1 / 20) * 21).toFixed(2)),
    "early paragraph-2 entry produces exact continuous sub-line target from cached geometry",
  );

  // Simulate realistic 30Hz lockstep prose + linear height glide across two 8-line paragraphs
  // (covering BOTH 20 chars/line standard iPhone AND 24 chars/line Pro Max widths) using the
  // exact production `countVisibleWaveBlocks`, `resolveBlockLookaheadChars`, and `stepLinearHeight`:
  // verify peak cross-paragraph velocity stays <= 1.25x cruise, ZERO <0.6pt sub-threshold steps,
  // ZERO mid-paragraph ceiling stalls, ZERO floor/cushion interventions, and 0pt clipping across 40 / 60 / 120 cps!
  const dt30 = 1000 / 30;
  for (const lineChars of [20, 24]) {
    const pLinesN = 8;
    const p0Len = pLinesN * lineChars;
    const p0Top = 12;
    const p1Top = p0Top + pLinesN * 21 + 16;
    const p0SimLines = Array.from({ length: pLinesN }, (_, i) => ({
      text: "甲".repeat(lineChars),
      y: i * 21,
      width: availableWidth,
      height: 21,
    }));
    const p1SimLines = Array.from({ length: pLinesN }, (_, i) => ({
      text: "乙".repeat(lineChars),
      y: i * 21,
      width: availableWidth,
      height: 21,
    }));
    const twoParaMd = `${"甲".repeat(p0Len)}\n\n${"乙".repeat(p0Len)}`;
    const twoParaBlocks = splitStreamingMarkdownBlocks(twoParaMd, true);
    const totalTwoParaChars = totalBlockDisplayLength(twoParaBlocks);

    for (const speedCps of [40, 60, 120]) {
      let simCursor = 1;
      let simH = 12 + 21 + 12;
      let simV = 0;
      let simSubFloor = 0;
      let simVisBottom = 0;
      let measuredH = 12 + 5 * 21 + 12;
      let cruiseMaxVel = 0;
      let crossGapMaxVel = 0;
      let floorInterventions = 0;
      let midCapHits = 0;
      let subThresholdSteps = 0;
      const wave = speedCps >= 100 ? 72 : 46;
      const baseLook = dynamicLookaheadForWave(wave);
      const paraLook = dynamicParagraphLookaheadForWave(wave);
      for (let f = 0; f < 240 && simCursor < totalTwoParaChars - lineChars; f += 1) {
        simCursor = Math.min(totalTwoParaChars, simCursor + (speedCps * dt30) / 1000);
        const inPara1 = simCursor >= p0Len;
        const blockCursor = inPara1 ? simCursor - p0Len : simCursor;
        const blockVis = Math.max(0, Math.floor(blockCursor - wave * 0.13));
        const geom = computeNativeLineFloorTargets({
          kind: "paragraph",
          blockTopPt: inPara1 ? p1Top : p0Top,
          availableWidthPt: availableWidth,
          lines: inPara1 ? p1SimLines : p0SimLines,
          visibleChars: blockVis,
          predictedChars: blockVis,
          cursorCharsInBlock: Math.max(0.25, blockCursor),
          safetyPx: 4,
        });
        simSubFloor = Math.max(simSubFloor, simH, geom.sublineTargetPt);
        if (geom.visibleBottomPt > 0) simVisBottom = Math.max(simVisBottom, geom.visibleBottomPt);
        const visBlocks = countVisibleWaveBlocks(twoParaBlocks, simCursor, totalTwoParaChars, baseLook, paraLook);
        const p0Budget = resolveBlockLookaheadChars("paragraph", 0, simCursor, wave, true);
        if (visBlocks >= 2) {
          const p1Budget = resolveBlockLookaheadChars("paragraph", p0Len, simCursor, wave, true);
          const p1LaidChars = Math.min(p0Len, Math.max(1, Math.ceil(simCursor + p1Budget - p0Len)));
          measuredH = p1Top + Math.min(pLinesN, Math.ceil(p1LaidChars / lineChars)) * 21 + 12;
        } else {
          const p0LaidChars = Math.min(p0Len, Math.ceil(simCursor + p0Budget));
          measuredH = p0Top + Math.min(pLinesN, Math.ceil(p0LaidChars / lineChars)) * 21 + 12;
        }
        if (!inPara1 && simCursor > 40 && simCursor < p0Len - 20 && simSubFloor > measuredH) {
          midCapHits += 1;
        }
        const rawTarget = Math.min(measuredH, simSubFloor);
        const pureGlide = stepLinearHeight(simH, simV, rawTarget, dt30, { rateCps: speedCps });
        const hs = stepLinearHeight(simH, simV, rawTarget, dt30, {
          rateCps: speedCps,
          visibleFloorHeight: simVisBottom,
        });
        if (f >= 6 && Math.abs(hs.height - pureGlide.height) > 0.01) {
          floorInterventions += 1;
        }
        if (
          f >= 2 &&
          rawTarget - simH >= 2.0 &&
          hs.height - simH > 0.01 &&
          hs.height - simH < NATIVE_SCROLL_MIN_STEP_PT
        ) {
          subThresholdSteps += 1;
        }
        simH = hs.height;
        simV = hs.velocity;
        if (simCursor >= 48 && simCursor <= p0Len - 60) {
          cruiseMaxVel = Math.max(cruiseMaxVel, simV);
        } else if (simCursor > p0Len - 60 && simCursor <= p0Len + 72) {
          crossGapMaxVel = Math.max(crossGapMaxVel, simV);
        }
      }
      assert.equal(midCapHits, 0, `${lineChars}cpl/${speedCps}cps must have ZERO mid-paragraph ceiling stalls`);
      assert.equal(
        floorInterventions,
        0,
        `${lineChars}cpl/${speedCps}cps two-paragraph handoff must have ZERO floor interventions, got ${floorInterventions}`,
      );
      assert.equal(
        subThresholdSteps,
        0,
        `${lineChars}cpl/${speedCps}cps at 30Hz must have ZERO <0.6pt sub-threshold steps, got ${subThresholdSteps}`,
      );
      assert.ok(
        crossGapMaxVel <= cruiseMaxVel * 1.25,
        `${lineChars}cpl/${speedCps}cps cross-paragraph velocity must stay linear (cruiseMax=${cruiseMaxVel.toFixed(1)}pt/s, crossGapMax=${crossGapMaxVel.toFixed(1)}pt/s)`,
      );
    }
  }
  const lineChars = 20;
  const p0Top = 12;
  const p1Top = 12 + 5 * 21 + 16;
  const p0Len = 5 * lineChars;
  const p0Lines = Array.from({ length: 5 }, (_, i) => ({ text: "甲".repeat(lineChars), y: i * 21, width: availableWidth, height: 21 }));

  // 9. P1-01 high-speed burst gate (30Hz lockstep at 300 & 450 cps):
  //    Unified linear glider tracks high sustained throughput with 0pt visible clipping.
  for (const burstCps of [300, 450]) {
    const burstLines = Array.from({ length: 30 }, (_, i) => ({
      text: "快".repeat(lineChars),
      y: i * 21,
      width: availableWidth,
      height: 21,
    }));
    const totalBurstChars = burstLines.length * lineChars;
    let bCursor = 1;
    let bH = 45;
    let bV = 0;
    let bSubFloor = 0;
    let bVisFloor = 37;
    let bMeasuredH = 12 + 5 * 21 + 12;
    let maxClip = 0;
    const bWave = 140;
    const bLookahead = resolveBlockLookaheadChars("paragraph", 0, 1, bWave);
    for (let f = 0; f < 75 && bCursor < totalBurstChars - lineChars; f += 1) {
      bCursor = Math.min(totalBurstChars, bCursor + (burstCps * dt30) / 1000);
      const visChars = Math.max(1, Math.floor(bCursor - bWave * 0.13));
      const geom = computeNativeLineFloorTargets({
        kind: "paragraph",
        blockTopPt: 12,
        availableWidthPt: availableWidth,
        lines: burstLines,
        visibleChars: visChars,
        predictedChars: visChars,
        cursorCharsInBlock: bCursor,
        safetyPx: 4,
      });
      bSubFloor = Math.max(bSubFloor, bH, geom.sublineTargetPt);
      bVisFloor = Math.max(bVisFloor, geom.visibleBottomPt);
      bMeasuredH = 12 + Math.min(burstLines.length, Math.ceil((bCursor + bLookahead) / lineChars)) * 21 + 12;
      const rawTarget = Math.min(bMeasuredH, bSubFloor);
      const trueSafeFloor = Math.min(bMeasuredH, bVisFloor);
      const hs = stepLinearHeight(bH, bV, rawTarget, dt30, {
        rateCps: burstCps,
        visibleFloorHeight: bVisFloor,
      });
      bH = hs.height;
      bV = hs.velocity;
      maxClip = Math.max(maxClip, Math.max(0, trueSafeFloor - bH));
    }
    assert.equal(maxClip, 0, `${burstCps} cps sustained 30Hz lockstep burst must keep real visible clipping strictly 0pt`);
  }

  // 10. P1-02 paragraph -> dense short-line code block crossing gate (30Hz lockstep):
  //     Releasing sub-line cap early feeds straight into the unified velocity-limited
  //     linear glider with zero mode-switch discontinuity (<= 11pt/30Hz frame, jerk <= 4pt).
  let pcCursor = 1;
  let pcH = 45;
  let pcV = 0;
  let pcSubFloor = 0;
  let pcVisFloor = 37;
  let maxCrossCodeStep = 0;
  let maxCrossCodeJerk = 0;
  let prevCrossDh = 2.1;
  const codeStart = p0Len; // 100
  const codeTop = p1Top; // 133
  const denseLinesCount = 15;
  const charsPerShortCodeLine = 5; // "f0()\n"
  let pcMeasuredH = 12 + 4 * 21 + 12;
  let pcSubActive = true;
  for (let f = 0; f < 85 && pcCursor < codeStart + 40; f += 1) {
    pcCursor += (60 * dt30) / 1000;
    const inCode = pcCursor >= codeStart;
    const codeCrossLook = resolveBlockLookaheadChars("code", codeStart, pcCursor, 46, true);
    const codePreMounted = pcCursor + codeCrossLook > codeStart;
    pcSubActive = !inCode && !codePreMounted;
    if (!inCode) {
      const visChars = Math.max(1, Math.floor(pcCursor - 46 * 0.13));
      const geom = computeNativeLineFloorTargets({
        kind: "paragraph",
        blockTopPt: p0Top,
        availableWidthPt: availableWidth,
        lines: p0Lines,
        visibleChars: visChars,
        predictedChars: visChars,
        cursorCharsInBlock: pcCursor,
        safetyPx: 4,
      });
      pcSubFloor = Math.max(pcSubFloor, pcH, geom.sublineTargetPt);
      pcVisFloor = Math.max(pcVisFloor, geom.visibleBottomPt);
    } else {
      const codeVisChars = Math.max(1, Math.floor(pcCursor - codeStart - 46 * 0.13));
      const codeVisLines = Math.min(denseLinesCount, Math.ceil(codeVisChars / charsPerShortCodeLine));
      pcVisFloor = Math.max(pcVisFloor, codeTop + 12 + codeVisLines * 19 + 4);
    }
    if (codePreMounted) {
      const codeBudgetChars = inCode
        ? Math.max(1, pcCursor - codeStart + resolveBlockLookaheadChars("code", codeStart, pcCursor, 46, true))
        : Math.max(1, pcCursor + codeCrossLook - codeStart);
      const laidOutCodeLines = Math.min(denseLinesCount, Math.ceil(codeBudgetChars / charsPerShortCodeLine));
      pcMeasuredH = codeTop + 24 + laidOutCodeLines * 19 + 12;
    } else {
      pcMeasuredH = p0Top + Math.min(5, Math.ceil((pcCursor + dynamicParagraphLookaheadForWave(46)) / lineChars)) * 21 + 12;
    }
    const stepTarget = pcSubActive ? Math.min(pcMeasuredH, pcSubFloor) : pcMeasuredH;
    const hs = stepLinearHeight(pcH, pcV, stepTarget, dt30, {
      rateCps: 60,
      visibleFloorHeight: pcVisFloor,
    });
    const dh = hs.height - pcH;
    if (pcCursor >= codeStart - 50 && pcCursor <= codeStart + 15) {
      maxCrossCodeStep = Math.max(maxCrossCodeStep, dh);
      maxCrossCodeJerk = Math.max(maxCrossCodeJerk, Math.abs(dh - prevCrossDh));
    }
    prevCrossDh = dh;
    pcH = hs.height;
    pcV = hs.velocity;
  }
  assert.ok(
    maxCrossCodeStep <= 11,
    `paragraph -> dense short-line code block crossing must stay smooth (<= 11pt/30Hz frame), got +${maxCrossCodeStep.toFixed(2)}pt`,
  );
  assert.ok(
    maxCrossCodeJerk <= 4,
    `paragraph -> dense short-line code block crossing must have C1-bounded jerk (<= 4pt/frame), got ${maxCrossCodeJerk.toFixed(2)}pt`,
  );
});

test("fixed-grid continuous ink alpha preserves monotonicity and hits RN TextMeasureCache on >=62% of 60Hz frames", () => {
  assert.equal(INK_GRID_CELL_CHARS, 2);
  assert.equal(INK_LOOKAHEAD_GRID_CHARS, 6);
  assert.equal(INK_ALPHA_MERGE_TOLERANCE, 0.01);

  const distinctLevels = new Set();
  let prev = 0;
  for (let i = 0; i <= 1000; i += 1) {
    const raw = (i / 1000) * (i / 1000) * (3 - 2 * (i / 1000));
    const q = quantizeInkAlpha(raw);
    assert.ok(q >= prev, `quantizeInkAlpha must be strictly monotonic (${prev} -> ${q})`);
    prev = q;
    if (q > 0 && q < 1) distinctLevels.add(q);
  }
  assert.ok(
    distinctLevels.size >= 90,
    `expected continuous 0.01-step alpha resolution (>=90 levels), got ${distinctLevels.size}`,
  );

  // Simulate 120 frames at 60Hz (40 cps = 0.67 chars/frame) across aligned (72),
  // non-aligned (70.4, 50.5), and continuously drifting wave widths with real
  // `settledFloor = Math.floor(cursor - w)`: 2-char fixed grid stays >=62% hit rate.
  const longText = "固定网格分片连续墨晕实测正文内容用于统计片段字符串缓存命中率".repeat(12);
  const totalFrames = 120;
  const scenarios = [
    ["aligned w=72", () => 72],
    ["non-aligned w=70.4", () => 70.4],
    ["non-aligned w=50.5", () => 50.5],
    ["slow-drifting w=58..64", (f) => 58 + (f / totalFrames) * 6],
  ];
  for (const [label, waveAt] of scenarios) {
    let prevSig = "";
    let cacheHits = 0;
    for (let f = 0; f < totalFrames; f += 1) {
      const cursor = 85 + f * (40 / 60);
      const w = waveAt(f);
      const settledFloor = Math.max(0, Math.floor(cursor - w));
      const runs = buildWaveInkRuns(longText, 0, cursor, settledFloor, w, 36);
      const sig = runs.map((r) => r.text).join("\u0000");
      if (f > 0 && sig === prevSig) cacheHits += 1;
      prevSig = sig;
    }
    const hitRate = cacheHits / (totalFrames - 1);
    assert.ok(
      hitRate >= 0.62,
      `expected ${label} fixed-grid fragment cache hit rate >= 62% at 60Hz/40cps, got ${(hitRate * 100).toFixed(1)}%`,
    );
  }
});

test("StreamingProseBody and StreamingAssistantMessage support optional GenUI style overrides with 100% default compatibility", () => {
  const Module = require("node:module");
  const path = require("node:path");
  require("./register-typescript.cjs");

  const streamPath = path.resolve(__dirname, "../client/assistant-stream.tsx");
  const states = [];
  const refs = [];
  const memos = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  const hooks = {
    memo: (fn) => fn,
    useState(init) {
      const i = stateIdx++;
      if (i >= states.length) states.push(typeof init === "function" ? init() : init);
      return [states[i], (v) => { states[i] = typeof v === "function" ? v(states[i]) : v; }];
    },
    useRef(init) {
      const i = refIdx++;
      if (i >= refs.length) refs.push({ current: init });
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        const value = fn();
        memos[i] = { value, deps: deps ? deps.slice() : [] };
        return value;
      }
      return prev.value;
    },
    useCallback(fn) { return fn; },
    useEffect() {},
  };

  const originalLoad = Module._load;
  const agentVisPath = path.resolve(__dirname, "../client/agent-visibility.ts");
  delete require.cache[streamPath];
  delete require.cache[agentVisPath];
  Module._load = function load(request, parent, isMain) {
    if (request === "react") return hooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") {
      return {
        Platform: { OS: "ios" },
        View: "View",
        Text: "Text",
        Animated: { View: "Animated.View", Value: class {}, timing: () => ({ start() {}, stop() {} }) },
        Easing: { out: () => () => 1, cubic: () => 1 },
      };
    }
    if (request === "@getpaseo/plugin/client/ui") return { Markdown: "Markdown" };
    if (request === "./app-active") return { useAppActive: () => true };
    if (request === "./row-cascade") return { claimCascadeDelay: () => 0 };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const { StreamingAssistantMessage, StreamingProseBody } = require(streamPath);
    assert.equal(typeof StreamingProseBody, "function", "StreamingProseBody must be exported");
    const theme = { colors: { foreground: "#eee", foregroundMuted: "#999", surface1: "#111", surface2: "#222", border: "#333" } };
    const run = (fn, props) => {
      states.length = 0; refs.length = 0; memos.length = 0;
      stateIdx = 0; refIdx = 0; memoIdx = 0;
      return fn(props);
    };

    // 1. Default StreamingAssistantMessage stays 100% backwards compatible.
    const defaultTree = run(StreamingAssistantMessage, {
      item: { data: { text: "默认正文段落", phase: "complete", messageId: "m-def" } },
      agentId: "ag-style",
      timestamp: 1_700_000_000_000,
      theme,
      layout: { compact: false },
    });
    assert.equal(defaultTree.props.testID, "assistant-message");
    assert.equal(defaultTree.props.style, undefined);
    assert.deepEqual(defaultTree.props.children.props.style, { paddingVertical: 12 });

    // 2. StreamingAssistantMessage accepts optional paddingVertical / containerStyle / testID overrides.
    const overrideTree = run(StreamingAssistantMessage, {
      item: { data: { text: "混合 GenUI 文本段", phase: "complete", messageId: "m-ov" } },
      agentId: "ag-style",
      timestamp: 1_700_000_000_000,
      theme,
      layout: { compact: false },
      paddingVertical: 0,
      paddingTop: 4,
      containerStyle: { marginBottom: 6 },
      bodyStyle: { paddingHorizontal: 2 },
      testID: "genui-prose-segment",
    });
    assert.equal(overrideTree.props.testID, "genui-prose-segment");
    assert.deepEqual(overrideTree.props.style, { marginBottom: 6 });
    assert.deepEqual(overrideTree.props.children.props.style, {
      paddingHorizontal: 2,
      paddingVertical: 0,
      paddingTop: 4,
    });

    // 3. StreamingProseBody works directly for multi-segment GenUI composition and preserves clipped absolute positioning.
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    try {
      states.length = 0; refs.length = 0; memos.length = 0;
      stateIdx = 0; refIdx = 0; memoIdx = 0;
      const bodyTree0 = StreamingProseBody({
        text: "流式分段正文内容",
        phase: "streaming",
        messageId: "m-seg",
        agentId: "ag-seg",
        timestamp: 1_700_000_000_000,
        theme,
        paddingVertical: 0,
        paddingBottom: 6,
        containerStyle: { marginTop: 4 },
      });
      bodyTree0.props.children.props.onLayout({ nativeEvent: { layout: { height: 42 } } });
      stateIdx = 0; refIdx = 0; memoIdx = 0;
      const bodyTreeClipped = StreamingProseBody({
        text: "流式分段正文内容",
        phase: "streaming",
        messageId: "m-seg",
        agentId: "ag-seg",
        timestamp: 1_700_000_000_000,
        theme,
        paddingVertical: 0,
        paddingBottom: 6,
        containerStyle: { marginTop: 4 },
      });
      assert.equal(bodyTreeClipped.props.testID, undefined);
      assert.deepEqual(bodyTreeClipped.props.style, {
        marginTop: 4,
        position: "relative",
        height: 42,
        overflow: "hidden",
      });
      assert.deepEqual(bodyTreeClipped.props.children.props.style, {
        paddingVertical: 0,
        paddingBottom: 6,
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
      });
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  } finally {
    Module._load = originalLoad;
    delete require.cache[streamPath];
    delete require.cache[agentVisPath];
  }
});

test("StreamingProseBody caps height glide at 60Hz lockstep during fast native bursts to avoid 120Hz LegendList relayout storms", () => {
  const Module = require("node:module");
  const path = require("node:path");
  require("./register-typescript.cjs");

  const streamPath = path.resolve(__dirname, "../client/assistant-stream.tsx");
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let rerenderCount = 0;
  const hooks = {
    memo: (fn) => fn,
    useState(init) {
      const i = stateIdx++;
      if (i >= states.length) states.push(typeof init === "function" ? init() : init);
      return [
        states[i],
        (v) => {
          states[i] = typeof v === "function" ? v(states[i]) : v;
          rerenderCount += 1;
        },
      ];
    },
    useRef(init) {
      const i = refIdx++;
      if (i >= refs.length) refs.push({ current: init });
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        const value = fn();
        memos[i] = { value, deps: deps ? deps.slice() : [] };
        return value;
      }
      return prev.value;
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        effects[i] = { fn, deps: deps ? deps.slice() : null, cleanup: prev?.cleanup ?? null, pending: true };
      }
    },
  };
  const flushEffects = () => {
    for (const e of effects) {
      if (e && e.pending) {
        e.pending = false;
        if (typeof e.cleanup === "function") e.cleanup();
        e.cleanup = e.fn() ?? null;
      }
    }
  };
  const unmountEffects = () => {
    for (const e of effects) {
      if (e && typeof e.cleanup === "function") {
        e.cleanup();
        e.cleanup = null;
      }
    }
  };

  let nextRafId = 1;
  const activeRafs = new Map();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    activeRafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    activeRafs.delete(id);
  };

  const originalLoad = Module._load;
  const agentVisPath = path.resolve(__dirname, "../client/agent-visibility.ts");
  delete require.cache[streamPath];
  delete require.cache[agentVisPath];
  Module._load = function load(request, parent, isMain) {
    if (request === "react") return hooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") {
      return {
        Platform: { OS: "ios" },
        View: "View",
        Text: "Text",
        Animated: { View: "Animated.View", Value: class {}, timing: () => ({ start() {}, stop() {} }) },
        Easing: { out: () => () => 1, cubic: () => 1 },
      };
    }
    if (request === "@getpaseo/plugin/client/ui") return { Markdown: "Markdown" };
    if (request === "./app-active") return { useAppActive: () => true };
    if (request === "./row-cascade") return { claimCascadeDelay: () => 0 };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const { StreamingProseBody } = require(streamPath);
    const theme = { colors: { foreground: "#eee", foregroundMuted: "#999", surface1: "#111", surface2: "#222", border: "#333" } };
    const longText = "这是一段用于测试高速流式高度滑行的中文段落内容。".repeat(30);
    const renderBody = (props) => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      const tree = StreamingProseBody(props);
      flushEffects();
      return tree;
    };

    const openingProps = {
      text: "开场第一句。",
      phase: "streaming",
      messageId: "m-120hz-height",
      agentId: "ag-120hz",
      timestamp: 1_700_000_000_000,
      theme,
    };
    const burstProps = {
      ...openingProps,
      text: "开场第一句。" + longText,
    };

    const tree0 = renderBody(openingProps);
    // Simulate initial 1-line layout followed by a large burst chunk + growth to 640pt.
    tree0.props.children.props.onLayout({ nativeEvent: { layout: { height: 24 } } });
    const tree1 = renderBody(burstProps);
    tree1.props.children.props.onLayout({ nativeEvent: { layout: { height: 640 } } });
    renderBody(burstProps);

    const streamState = refs.find((r) => r.current && typeof r.current === "object" && "displayHeight" in r.current).current;
    let heightChanges = 0;
    let proseChanges = 0;
    let prevHeight = streamState.lastRenderedHeight;
    let prevCursor = streamState.cursorFloat;
    let sawHighSpeedOddTick = false;

    const stepMs = 1000 / 120;
    // Run 60 VSyncs (500ms at 120Hz): both height and prose stay lockstepped at <= 60Hz (~30 updates in 500ms).
    for (let i = 1; i <= 60; i += 1) {
      const pending = [...activeRafs.entries()];
      activeRafs.clear();
      for (const [, cb] of pending) cb(i * stepMs);
      const hChanged = streamState.lastRenderedHeight !== prevHeight;
      const cChanged = streamState.cursorFloat !== prevCursor;
      if (hChanged) heightChanges += 1;
      if (cChanged) proseChanges += 1;
      if (hChanged && !cChanged) sawHighSpeedOddTick = true;
      prevHeight = streamState.lastRenderedHeight;
      prevCursor = streamState.cursorFloat;
    }

    assert.equal(sawHighSpeedOddTick, false, "expected no odd 120Hz height-only relayout ticks while prose runs at 60Hz");
    assert.ok(
      heightChanges >= 24 && heightChanges <= 32,
      `expected height glide to stay capped at 60Hz (~30 updates in 500ms), got ${heightChanges}`,
    );
    assert.ok(
      proseChanges >= 28 && proseChanges <= 32,
      `expected prose to stay anchored at 60Hz (~30 updates in 500ms), got ${proseChanges}`,
    );
    unmountEffects();
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    Module._load = originalLoad;
    delete require.cache[streamPath];
    delete require.cache[agentVisPath];
  }
});

test("StreamingProseBody pauses rAF when agent tab hides and resumes cleanly when tab returns", () => {
  const Module = require("node:module");
  const path = require("node:path");
  require("./register-typescript.cjs");

  const streamPath = path.resolve(__dirname, "../client/assistant-stream.tsx");
  const agentVisPath = path.resolve(__dirname, "../client/agent-visibility.ts");
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderRequested = false;
  const hooks = {
    memo: (fn) => fn,
    useState(init) {
      const i = stateIdx++;
      if (i >= states.length) states.push(typeof init === "function" ? init() : init);
      return [
        states[i],
        (v) => {
          const next = typeof v === "function" ? v(states[i]) : v;
          if (!Object.is(states[i], next)) {
            states[i] = next;
            renderRequested = true;
          }
        },
      ];
    },
    useRef(init) {
      const i = refIdx++;
      if (i >= refs.length) refs.push({ current: init });
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        const value = fn();
        memos[i] = { value, deps: deps ? deps.slice() : [] };
        return value;
      }
      return prev.value;
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        effects[i] = { fn, deps: deps ? deps.slice() : null, cleanup: prev?.cleanup ?? null, pending: true };
      }
    },
  };
  const flushEffects = () => {
    for (const e of effects) {
      if (e && e.pending) {
        e.pending = false;
        if (typeof e.cleanup === "function") e.cleanup();
        e.cleanup = e.fn() ?? null;
      }
    }
  };
  const unmountEffects = () => {
    for (const e of effects) {
      if (e && typeof e.cleanup === "function") {
        e.cleanup();
        e.cleanup = null;
      }
    }
  };

  let nextRafId = 1;
  const activeRafs = new Map();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    activeRafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    activeRafs.delete(id);
  };

  const originalLoad = Module._load;
  delete require.cache[streamPath];
  delete require.cache[agentVisPath];
  Module._load = function load(request, parent, isMain) {
    if (request === "react") return hooks;
    if (request === "react/jsx-runtime") {
      return {
        jsx: (type, props, key) => ({ type, props, key }),
        jsxs: (type, props, key) => ({ type, props, key }),
        Fragment: "Fragment",
      };
    }
    if (request === "react-native") {
      return {
        Platform: { OS: "ios" },
        View: "View",
        Text: "Text",
        Animated: { View: "Animated.View", Value: class {}, timing: () => ({ start() {}, stop() {} }) },
        Easing: { out: () => () => 1, cubic: () => 1 },
      };
    }
    if (request === "@getpaseo/plugin/client/ui") return { Markdown: "Markdown" };
    if (request === "./app-active") return { useAppActive: () => true };
    if (request === "./row-cascade") return { claimCascadeDelay: () => 0 };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const vis = require(agentVisPath);
    const { StreamingProseBody } = require(streamPath);
    let layoutState = {
      panes: [{ id: "p1", kind: "main", activeTabId: "t1" }],
      tabs: [
        { id: "t1", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-tab-a" } },
        { id: "t2", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-tab-b" } },
      ],
      focusedPaneId: "p1",
      focusedTabId: "t1",
    };
    const layoutListeners = new Set();
    const unregisterHost = vis.registerAgentVisibilityHost({
      getWorkspaceLayout: () => ({
        get: () => layoutState,
        subscribe: (fn) => {
          layoutListeners.add(fn);
          return () => layoutListeners.delete(fn);
        },
      }),
    });
    vis.recordAgentWorkspace("ag-tab-a", "ws-stream");
    vis.recordAgentWorkspace("ag-tab-b", "ws-stream");

    const theme = { colors: { foreground: "#eee", foregroundMuted: "#999", surface1: "#111", surface2: "#222", border: "#333" } };
    const props = {
      text: "这是一段用于测试隐藏标签休眠与恢复的长流式中文输出。".repeat(6),
      phase: "streaming",
      messageId: "m-tab-pause",
      agentId: "ag-tab-a",
      timestamp: 1_700_000_000_000,
      theme,
    };
    const renderBody = (nextProps) => {
      let guard = 0;
      let tree;
      do {
        renderRequested = false;
        stateIdx = 0;
        refIdx = 0;
        memoIdx = 0;
        effectIdx = 0;
        tree = StreamingProseBody(nextProps);
        flushEffects();
        guard += 1;
      } while (renderRequested && guard < 6);
      return tree;
    };

    renderBody(props);
    assert.equal(activeRafs.size, 1, "visible tab runs one rAF loop");

    // Switch active tab to ag-tab-b -> ag-tab-a must cancel its rAF loop immediately.
    layoutState = { ...layoutState, panes: [{ id: "p1", kind: "main", activeTabId: "t2" }], focusedTabId: "t2" };
    for (const fn of layoutListeners) fn();
    renderBody(props);
    assert.equal(activeRafs.size, 0, "hidden tab must cancel rAF loop");

    // Switch back to ag-tab-a with fresh streaming chunk -> exactly one rAF loop resumes.
    layoutState = { ...layoutState, panes: [{ id: "p1", kind: "main", activeTabId: "t1" }], focusedTabId: "t1" };
    for (const fn of layoutListeners) fn();
    renderBody({ ...props, text: props.text + "切回标签页后继续流式输出的新段落内容。" });
    assert.equal(activeRafs.size, 1, "returning to tab resumes a single rAF loop");

    unmountEffects();
    unregisterHost();
    vis.resetAgentVisibilityForTests();
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    Module._load = originalLoad;
    delete require.cache[streamPath];
    delete require.cache[agentVisPath];
  }
});
