require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  GENUI_BLOCK_MARGIN_VERTICAL,
  GENUI_BODY_FONT_SIZE,
  GENUI_BODY_LINE_HEIGHT,
  GENUI_CARD_RADIUS,
  GENUI_CODE_FONT_SIZE,
  GENUI_CODE_LINE_HEIGHT,
  GENUI_FADE_IN_DURATION_MS,
  GENUI_INNER_RADIUS,
  GENUI_STATUS_FONT_SIZE,
  GENUI_STATUS_LINE_HEIGHT,
  GENUI_STATUS_ROW_HEIGHT,
  genUiBlockWrapperStyle,
  genUiBuildStatusLabel,
  genUiBuildStatusRowStyle,
  genUiBuildStatusTextStyle,
  genUiCardContainerStyle,
  genUiCardSurfaceColor,
  genUiMarkdownBodyStyle,
  genUiMarkdownCodeStyle,
  shouldAnimateGenUiFadeIn,
  shouldCompileGenUiBlock,
} = require("../client/genui/theme.ts");
const { compile, evaluate, initialState } = require("../shared/genui/core/index.ts");

const DARK_THEME = {
  surface0: "#0f1115",
  surface1: "#171a21",
  surface2: "#1f242e",
  border: "#2c3240",
  foreground: "#eceff4",
  foregroundMuted: "#9aa4b2",
  accent: "#5e81ac",
  statusSuccess: "#a3be8c",
  statusWarning: "#ebcb8b",
  statusDanger: "#bf616a",
};

const LIGHT_ZAYNE_THEME = {
  surface0: "#faf9f5",
  surface1: "#f3f1ea",
  surface2: "#ebe8de",
  border: "#dedad0",
  foreground: "#1f1d1a",
  foregroundMuted: "#6b665d",
  accent: "#3b6df6",
  statusSuccess: "#2e7d32",
  statusWarning: "#b26a00",
  statusDanger: "#c62828",
};

test("GenUI typography and noise-reduced card tokens align with dsh-assistant-stream", () => {
  assert.equal(GENUI_BODY_FONT_SIZE, 15);
  assert.equal(GENUI_BODY_LINE_HEIGHT, 21);
  assert.equal(GENUI_CODE_FONT_SIZE, 12);
  assert.equal(GENUI_CODE_LINE_HEIGHT, 19);
  assert.equal(GENUI_CARD_RADIUS, 10);
  assert.equal(GENUI_INNER_RADIUS, 8);
  assert.equal(GENUI_BLOCK_MARGIN_VERTICAL, 8);
  assert.equal(GENUI_FADE_IN_DURATION_MS, 280);

  for (const colors of [DARK_THEME, LIGHT_ZAYNE_THEME]) {
    const body = genUiMarkdownBodyStyle(colors);
    assert.deepEqual(body, { color: colors.foreground, fontSize: 15, lineHeight: 21 });

    const code = genUiMarkdownCodeStyle(colors);
    assert.deepEqual(code, {
      color: colors.foreground,
      fontFamily: "monospace",
      fontSize: 12,
      lineHeight: 19,
    });

    const outer = genUiCardContainerStyle(colors, { depth: 0, compact: false, hairline: 0.5 });
    assert.equal(outer.borderRadius, 10);
    assert.equal(outer.borderWidth, 0.5);
    assert.equal(outer.borderColor, colors.border);
    assert.match(outer.backgroundColor, /^rgba\(/);
    assert.equal(outer.backgroundColor, genUiCardSurfaceColor(colors, 0));

    const nested = genUiCardContainerStyle(colors, { depth: 1, compact: false, hairline: 0.5 });
    assert.equal(nested.borderRadius, 8);
    assert.equal(nested.backgroundColor, colors.surface2);
  }

  assert.deepEqual(genUiBlockWrapperStyle(), { gap: 6, marginVertical: 8 });
});

test("streaming build status row mirrors thinking/tool row metrics and localized copy", () => {
  assert.equal(GENUI_STATUS_ROW_HEIGHT, 24);
  assert.equal(GENUI_STATUS_FONT_SIZE, 13);
  assert.equal(GENUI_STATUS_LINE_HEIGHT, 24);

  const row = genUiBuildStatusRowStyle();
  assert.deepEqual(row, { flexDirection: "row", alignItems: "center", gap: 6, height: 24 });

  const textStyle = genUiBuildStatusTextStyle(DARK_THEME);
  assert.deepEqual(textStyle, {
    color: DARK_THEME.foregroundMuted,
    fontSize: 13,
    lineHeight: 24,
  });

  const highlightText = genUiBuildStatusTextStyle(DARK_THEME, DARK_THEME.foreground);
  assert.equal(highlightText.color, DARK_THEME.foreground);

  assert.equal(genUiBuildStatusLabel("ui"), "正在构建视图…");
  assert.equal(genUiBuildStatusLabel("app"), "正在构建交互应用…");
});

test("compile gate blocks open streaming fences and runs once after closure; fade-in skips historic blocks", () => {
  // Open streaming fence: never compile, never fade-in
  assert.equal(shouldCompileGenUiBlock(false), false);
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: true, complete: false, phase: "streaming" }),
    false,
  );

  // Fence closed during live streaming: compile once and animate fade-in
  assert.equal(shouldCompileGenUiBlock(true), true);
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: true, complete: true, phase: "streaming" }),
    true,
  );
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: true, complete: true, phase: "complete" }),
    true,
  );
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: false, complete: true, phase: "streaming" }),
    true,
  );

  // Historic/replayed message: static render with zero entrance flash
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: false, complete: true, phase: "complete" }),
    false,
  );
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: false, complete: true, phase: undefined }),
    false,
  );

  // One-shot compile + evaluate sanity check on closed spec
  const spec = `$n = 3\nCard("Summary", [Metric("Items", fmt($n)), Text("Ready")])`;
  const compiled = compile(spec);
  assert.ok(compiled.program);
  assert.equal(compiled.diagnostics.length, 0);
  const evaluated = evaluate(compiled.program, initialState(compiled.program));
  assert.equal(evaluated.diagnostics.length, 0);
  assert.equal(evaluated.roots.length, 1);
  assert.equal(evaluated.roots[0].type, "Card");
});

test("client GenUI source guardrails: no per-chunk compileStreaming, native fade-in, app-active Timer, no deprecated RN SDK", () => {
  const genuiClientDir = path.join(__dirname, "..", "client", "genui");
  const liveUiSource = fs.readFileSync(path.join(genuiClientDir, "live-ui.tsx"), "utf8");
  assert.equal(/\bcompileStreaming\s*\(/.test(liveUiSource), false, "live-ui must not invoke compileStreaming per chunk");
  assert.equal(/\bimport\s+[^;]*\bcompileStreaming\b/.test(liveUiSource), false, "live-ui must not import compileStreaming");
  assert.ok(liveUiSource.includes("Animated.timing("), "live-ui must animate opacity via Animated.timing");
  assert.ok(liveUiSource.includes("useNativeDriver: true"), "fade-in animation must use native driver");
  assert.ok(liveUiSource.includes("TextShimmer"), "streaming building row must reuse TextShimmer");
  assert.ok(liveUiSource.includes("useAppActive"), "streaming building row must gate shimmer with useAppActive");

  const widgetsSource = fs.readFileSync(path.join(genuiClientDir, "components", "widgets.tsx"), "utf8");
  assert.ok(widgetsSource.includes("useAppActive("), "Timer widget must gate setInterval via useAppActive");

  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  for (const file of walk(genuiClientDir)) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      content.includes("@getpaseo/plugin/client/react-native"),
      false,
      `${path.relative(genuiClientDir, file)} must not import deprecated @getpaseo/plugin/client/react-native`,
    );
  }
});
