require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_GENUI_TYPOGRAPHY,
  GENUI_BADGE_DOT_SIZE,
  GENUI_BADGE_RADIUS,
  GENUI_BLOCK_MARGIN_VERTICAL,
  GENUI_BODY_FONT_SIZE,
  GENUI_BODY_LINE_HEIGHT,
  GENUI_CARD_RADIUS,
  GENUI_CODE_FONT_SIZE,
  GENUI_CODE_LINE_HEIGHT,
  GENUI_DEFAULT_UI_FONT_SIZE,
  GENUI_FADE_IN_DURATION_MS,
  GENUI_INNER_RADIUS,
  GENUI_STATUS_FONT_SIZE,
  GENUI_STATUS_LINE_HEIGHT,
  GENUI_STATUS_ROW_HEIGHT,
  GENUI_STREAM_COMPILE_THROTTLE_MS,
  GENUI_TABLE_DEFAULT_VIEW,
  canTableToggleToCards,
  genUiBadgeStyle,
  genUiBlockWrapperStyle,
  genUiBuildStatusLabel,
  genUiBuildStatusRowStyle,
  genUiBuildStatusTextStyle,
  genUiCardContainerStyle,
  genUiCardSurfaceColor,
  genUiMarkdownBodyStyle,
  genUiMarkdownCodeStyle,
  hasRenderableGenUiContent,
  latchGenUiFadeInWrapper,
  resolveGenUiTypography,
  resolveGridColumns,
  resolveKeyValueRowStacked,
  resolveRowItemLayout,
  scaleGenUiFontSize,
  scaleGenUiLineHeight,
  shouldAnimateGenUiFadeIn,
  shouldAnimateGenUiReveal,
  shouldCompileGenUiBlock,
  shouldStreamCompileGenUi,
  shouldTableDefaultToCards,
} = require("../client/genui/theme.ts");
const { compile, compileStreaming, evaluate, initialState } = require("../shared/genui/core/index.ts");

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

test("GenUI host-driven typography and container-width adaptive layout tokens", () => {
  assert.equal(GENUI_BODY_FONT_SIZE, 15);
  assert.equal(GENUI_BODY_LINE_HEIGHT, 21);
  assert.equal(GENUI_DEFAULT_UI_FONT_SIZE, 14);
  assert.equal(GENUI_CODE_FONT_SIZE, 12);
  assert.equal(GENUI_CODE_LINE_HEIGHT, 19);
  assert.equal(GENUI_CARD_RADIUS, 10);
  assert.equal(GENUI_INNER_RADIUS, 8);
  assert.equal(GENUI_BLOCK_MARGIN_VERTICAL, 6);
  assert.equal(GENUI_FADE_IN_DURATION_MS, 280);
  assert.equal(GENUI_STREAM_COMPILE_THROTTLE_MS, 200);

  // Default host fontSize (15/14/12) resolves to scale=1 without double-scaling
  assert.deepEqual(resolveGenUiTypography(null), DEFAULT_GENUI_TYPOGRAPHY);
  assert.deepEqual(
    resolveGenUiTypography({ fontSize: { base: 14, content: 15, code: 12 } }),
    DEFAULT_GENUI_TYPOGRAPHY,
  );

  // Host Settings > Appearance > Interface / Content / Code size scales dynamically
  const enlarged = resolveGenUiTypography({ fontSize: { base: 18, content: 20, code: 16 } });
  assert.equal(enlarged.contentFontSize, 20);
  assert.equal(enlarged.contentLineHeight, 28);
  assert.equal(enlarged.codeFontSize, 16);
  assert.equal(enlarged.codeLineHeight, 25);
  assert.ok(Math.abs(enlarged.uiScale - 18 / 14) < 1e-6);
  assert.ok(Math.abs(enlarged.contentScale - 20 / 15) < 1e-6);
  assert.ok(Math.abs(enlarged.codeScale - 16 / 12) < 1e-6);
  assert.equal(scaleGenUiFontSize(12, enlarged.uiScale), 15.5);
  assert.equal(scaleGenUiLineHeight(18, enlarged.uiScale, 15.5), 23);

  for (const colors of [DARK_THEME, LIGHT_ZAYNE_THEME]) {
    const body = genUiMarkdownBodyStyle(colors);
    assert.deepEqual(body, { color: colors.foreground, fontSize: 15, lineHeight: 21 });

    const scaledBody = genUiMarkdownBodyStyle(colors, undefined, { fontSize: { content: 20 } });
    assert.deepEqual(scaledBody, { color: colors.foreground, fontSize: 20, lineHeight: 28 });

    const code = genUiMarkdownCodeStyle(colors);
    assert.deepEqual(code, {
      color: colors.foreground,
      fontFamily: "monospace",
      fontSize: 12,
      lineHeight: 19,
    });

    const scaledCode = genUiMarkdownCodeStyle(colors, { fontSize: { code: 16 } });
    assert.deepEqual(scaledCode, {
      color: colors.foreground,
      fontFamily: "monospace",
      fontSize: 16,
      lineHeight: 25,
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

    const mobileCard = genUiCardContainerStyle(colors, { depth: 0, compact: true, hairline: 0.5 });
    assert.equal(mobileCard.padding, 10);
    assert.equal(mobileCard.gap, 6);
  }

  assert.deepEqual(genUiBlockWrapperStyle(), { gap: 6, marginVertical: 6 });

  // Row adapts smoothly by measured container width + live uiScale (no fixed compact percentages)
  const metricTile = resolveRowItemLayout({
    containerWidth: 360,
    childType: "Metric",
    childCount: 3,
    compact: true,
    uiScale: 1,
  });
  assert.equal(metricTile.minWidth, 112);
  assert.equal(metricTile.flexBasis, 112);
  const metricLargeFont = resolveRowItemLayout({
    containerWidth: 360,
    childType: "Metric",
    childCount: 3,
    compact: true,
    uiScale: 1.35,
  });
  assert.ok(metricLargeFont.minWidth > metricTile.minWidth, "tile minWidth grows with host font scale");
  const wideBlockPhone = resolveRowItemLayout({
    containerWidth: 340,
    childType: "Card",
    childCount: 2,
    compact: true,
    uiScale: 1,
  });
  assert.equal(wideBlockPhone.minWidth, 240);
  const narrowClamp = resolveRowItemLayout({
    containerWidth: 200,
    childType: "Card",
    childCount: 2,
    compact: true,
    uiScale: 1,
  });
  assert.equal(narrowClamp.minWidth, 200, "minWidth never overflows measured containerWidth");

  // Grid flows by real container width rather than hard-locking compact to 1 column
  assert.equal(resolveGridColumns(320, 2, true, 1), 1);
  assert.equal(resolveGridColumns(400, 2, true, 1), 2);
  assert.equal(resolveGridColumns(400, 2, true, 1.35), 1);
  assert.equal(resolveGridColumns(760, 4, false, 1), 4);
  assert.equal(resolveGridColumns(0, 3, true, 1), 1);
  assert.equal(resolveGridColumns(0, 3, false, 1), 3);

  // KeyValue stacks per row from actual pixel width and scaled font size (no 22/32 char hard limits)
  assert.equal(
    resolveKeyValueRowStacked({
      containerWidth: 320,
      compact: true,
      key: "版本",
      valueText: "0.22.2",
      fontSize: 12.5,
    }),
    false,
  );
  assert.equal(
    resolveKeyValueRowStacked({
      containerWidth: 320,
      compact: true,
      key: "行内 Markdown",
      valueText: "支持 **加粗**、`行内代码` 与超长自适应说明文本",
      fontSize: 12.5,
    }),
    true,
  );
  assert.equal(
    resolveKeyValueRowStacked({
      containerWidth: 680,
      compact: false,
      key: "行内 Markdown",
      valueText: "支持 **加粗**、`行内代码` 与链接",
      fontSize: 12.5,
    }),
    false,
  );
  assert.equal(
    resolveKeyValueRowStacked({
      containerWidth: 280,
      compact: false,
      key: "长路径配置项",
      valueText: "/home/yywl/apps/paseo-dsh/paseo-plugin/client/genui/theme.ts",
      fontSize: 12.5,
    }),
    true,
  );
  assert.equal(
    resolveKeyValueRowStacked({
      containerWidth: 320,
      compact: true,
      key: "状态",
      valueText: null,
      fontSize: 12.5,
    }),
    false,
  );

  // Compact wide tables default to "table" view and expose an inline 表格 | 卡片 toggle; badges use borderless soft tint.
  assert.equal(GENUI_TABLE_DEFAULT_VIEW, "table");
  assert.equal(GENUI_BADGE_RADIUS, 6);
  assert.equal(GENUI_BADGE_DOT_SIZE, 5.5);
  assert.equal(canTableToggleToCards(true, 3, 1), true);
  assert.equal(shouldTableDefaultToCards(true, 3, 1), true);
  assert.equal(canTableToggleToCards(true, 5, 4), true);
  assert.equal(canTableToggleToCards(true, 2, 4), false);
  assert.equal(canTableToggleToCards(true, 3, 0), false);
  assert.equal(canTableToggleToCards(false, 4, 3), false);

  for (const colors of [DARK_THEME, LIGHT_ZAYNE_THEME]) {
    const neutral = genUiBadgeStyle(colors, "neutral", false);
    assert.equal(neutral.color, colors.foregroundMuted);
    assert.equal(neutral.borderWidth, 0);
    assert.equal(neutral.borderRadius, 6);
    assert.equal(neutral.dotSize, 5.5);
    assert.equal(neutral.paddingHorizontal, 7);
    assert.equal(neutral.paddingVertical, 2);
    assert.match(neutral.backgroundColor, /^rgba\(.*,\s*0\.07\)$/);

    const goodTable = genUiBadgeStyle(colors, "good", true);
    assert.equal(goodTable.color, colors.statusSuccess);
    assert.equal(goodTable.borderWidth, 0);
    assert.equal(goodTable.borderRadius, 6);
    assert.equal(goodTable.paddingHorizontal, 6);
    assert.match(goodTable.backgroundColor, /^rgba\(.*,\s*0\.13\)$/);

    const warn = genUiBadgeStyle(colors, "warn");
    assert.equal(warn.color, colors.statusWarning);
    assert.match(warn.backgroundColor, /^rgba\(.*,\s*0\.13\)$/);

    const bad = genUiBadgeStyle(colors, "bad");
    assert.equal(bad.color, colors.statusDanger);
    assert.match(bad.backgroundColor, /^rgba\(.*,\s*0\.13\)$/);

    const info = genUiBadgeStyle(colors, "info");
    assert.equal(info.color, colors.accent);
    assert.match(info.backgroundColor, /^rgba\(.*,\s*0\.13\)$/);
  }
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

test("progressive streaming compile gate, renderable-content guard, and reveal animation rules", () => {
  // Open streaming fence: throttled progressive compile enabled only when non-empty; final compile waits for closure
  assert.equal(shouldCompileGenUiBlock(false), false);
  assert.equal(shouldStreamCompileGenUi(false, ""), false);
  assert.equal(shouldStreamCompileGenUi(false, "   \n "), false);
  assert.equal(shouldStreamCompileGenUi(false, 'Card("Summary", [Metric("A", "1")])'), true);
  assert.equal(shouldStreamCompileGenUi(true, 'Card("Summary", [Metric("A", "1")])'), false);
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: true, complete: false, phase: "streaming" }),
    false,
  );
  assert.equal(
    shouldAnimateGenUiReveal({ wasIncomplete: true, complete: false, phase: "streaming" }),
    true,
  );

  // Empty Card shell during early streaming is NOT promoted to a card yet
  const emptyCard = compileStreaming('Card("Summary", [');
  assert.equal(hasRenderableGenUiContent(emptyCard.program), false);
  const partialCard = compileStreaming('Card("Summary", [Metric("Items", "3"),');
  assert.ok(partialCard.program);
  assert.equal(hasRenderableGenUiContent(partialCard.program), true);

  // Fence closed during live streaming: compile once and animate reveal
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

  // Historic/replayed message: static render with zero entrance flash or height clipping
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: false, complete: true, phase: "complete" }),
    false,
  );
  assert.equal(
    shouldAnimateGenUiFadeIn({ wasIncomplete: false, complete: true, phase: undefined }),
    false,
  );
  assert.equal(
    shouldAnimateGenUiReveal({ wasIncomplete: false, complete: true, phase: "complete" }),
    false,
  );
  assert.equal(
    shouldAnimateGenUiReveal({ wasIncomplete: false, complete: true, phase: undefined }),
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

test("client GenUI source guardrails: throttled compileStreaming, 60Hz linear unfold, native fade-in, app-active gates", () => {
  const genuiClientDir = path.join(__dirname, "..", "client", "genui");
  const liveUiSource = fs.readFileSync(path.join(genuiClientDir, "live-ui.tsx"), "utf8");
  assert.ok(liveUiSource.includes("GENUI_STREAM_COMPILE_THROTTLE_MS"), "streaming compile must be throttled");
  assert.ok(liveUiSource.includes("compileStreaming("), "streaming fences must progressively compile when throttled");
  assert.ok(liveUiSource.includes("stepLinearHeight("), "live GenUI reveal must unfold via 60Hz stepLinearHeight");
  assert.ok(liveUiSource.includes("quantizeNativeScrollHeight("), "live GenUI reveal must quantize native height commits");
  assert.ok(liveUiSource.includes("Animated.timing("), "live-ui must animate opacity via Animated.timing");
  assert.ok(liveUiSource.includes("useNativeDriver: true"), "fade-in animation must use native driver");
  assert.ok(liveUiSource.includes("TextShimmer"), "streaming building row must reuse TextShimmer");
  assert.ok(liveUiSource.includes("useAppActive"), "streaming animations & throttled compile must gate via useAppActive");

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

/**
 * Minimal deterministic React hooks harness to drive `GenUiFadeIn` across
 * mount -> re-render -> unmount without needing React Native runtime.
 */
function loadGenUiFadeInWithStubs(rnStub) {
  const Module = require("node:module");
  const hooks = [];
  let hookIdx = 0;
  const pendingEffects = [];
  const cleanups = new Map();

  const reactStub = {
    Fragment: Symbol.for("react.fragment"),
    useRef(initial) {
      const idx = hookIdx++;
      if (hooks.length <= idx) hooks.push({ current: initial });
      return hooks[idx];
    },
    useEffect(fn, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      const changed =
        prev === undefined ||
        deps === undefined ||
        prev.deps === undefined ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      hooks[idx] = { deps };
      if (changed) pendingEffects.push({ idx, fn });
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  };

  const jsxRuntimeStub = {
    Fragment: reactStub.Fragment,
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  };

  const origLoad = Module._load;
  const liveUiPath = require.resolve("../client/genui/live-ui.tsx");
  delete require.cache[liveUiPath];

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "react") return reactStub;
    if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") return jsxRuntimeStub;
    if (request === "react-native") return rnStub;
    if (request === "@getpaseo/plugin/client" || request === "@getpaseo/plugin/client/ui") {
      return new Proxy({}, { get: () => () => null });
    }
    if (request === "../app-active") return { useAppActive: () => true };
    if (request === "../text-shimmer") return { TextShimmer: () => null };
    if (
      request === "./loaders" ||
      request === "./render" ||
      request === "./reply-queue" ||
      request === "./runtime" ||
      request === "./typography" ||
      request === "./web"
    ) {
      return new Proxy({}, { get: () => () => null });
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let GenUiFadeIn;
  try {
    ({ GenUiFadeIn } = require(liveUiPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[liveUiPath];
  }

  function flushEffects() {
    while (pendingEffects.length > 0) {
      const { idx, fn } = pendingEffects.shift();
      const prevCleanup = cleanups.get(idx);
      if (typeof prevCleanup === "function") prevCleanup();
      const nextCleanup = fn();
      if (typeof nextCleanup === "function") cleanups.set(idx, nextCleanup);
      else cleanups.delete(idx);
    }
  }

  return {
    Fragment: reactStub.Fragment,
    render(props) {
      hookIdx = 0;
      const tree = GenUiFadeIn(props);
      flushEffects();
      return tree;
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    },
  };
}

test("GenUiFadeIn latches Animated.View wrapper and never aborts fade-in across streaming -> complete phase flip", () => {
  assert.equal(latchGenUiFadeInWrapper(false, false, true), false);
  assert.equal(latchGenUiFadeInWrapper(false, true, true), true);
  assert.equal(latchGenUiFadeInWrapper(true, false, true), true);
  assert.equal(latchGenUiFadeInWrapper(false, true, false), false);

  const AnimatedView = Symbol("Animated.View");
  const timingCalls = [];
  let stopCount = 0;
  let startCount = 0;

  class FakeAnimatedValue {
    constructor(v) {
      this.value = v;
    }
  }

  const harness = loadGenUiFadeInWithStubs({
    Animated: {
      Value: FakeAnimatedValue,
      View: AnimatedView,
      timing(val, cfg) {
        timingCalls.push({ val, cfg });
        return {
          start() {
            startCount += 1;
          },
          stop() {
            stopCount += 1;
          },
        };
      },
    },
    Easing: {
      cubic: (t) => t * t * t,
      out: (fn) => (t) => 1 - fn(1 - t),
    },
    Pressable: "Pressable",
    StyleSheet: { hairlineWidth: 0.5 },
    Text: "Text",
    View: "View",
  });

  const child = { kind: "live-ui-child" };
  // 1. Single-chunk closed fence arrives during streaming: animate=true
  const firstTree = harness.render({ animate: true, children: child });
  assert.equal(firstTree.type, AnimatedView, "must mount Animated.View on live fade-in");
  assert.equal(timingCalls.length, 1);
  assert.equal(timingCalls[0].cfg.duration, GENUI_FADE_IN_DURATION_MS);
  assert.equal(timingCalls[0].cfg.useNativeDriver, true);
  assert.equal(startCount, 1);
  assert.equal(stopCount, 0);

  // 2. Turn settles a few ms later: phase flips streaming -> complete so animate becomes false.
  // Wrapper MUST stay AnimatedView (no subtree unmount/remount) and fade-in MUST NOT be stopped.
  const secondTree = harness.render({ animate: false, children: child });
  assert.equal(secondTree.type, AnimatedView, "must keep Animated.View wrapper across phase flip");
  assert.equal(timingCalls.length, 1, "must not restart animation");
  assert.equal(stopCount, 0, "must not abort in-flight fade-in on phase flip");

  // 3. Real unmount cleans up the in-flight animation
  harness.unmount();
  assert.equal(stopCount, 1, "must stop in-flight animation on unmount");

  // 4. Historic block (animate=false on initial mount) stays unwrapped with zero animation
  const historicTimingCalls = [];
  const historicHarness = loadGenUiFadeInWithStubs({
    Animated: {
      Value: FakeAnimatedValue,
      View: AnimatedView,
      timing(val, cfg) {
        historicTimingCalls.push({ val, cfg });
        return { start() {}, stop() {} };
      },
    },
    Easing: { cubic: (t) => t, out: (fn) => fn },
    StyleSheet: { hairlineWidth: 0.5 },
  });
  const historicTree = historicHarness.render({ animate: false, children: child });
  assert.equal(historicTree.type, historicHarness.Fragment, "historic block renders plain Fragment");
  assert.equal(historicTimingCalls.length, 0);
  historicHarness.unmount();
});

test("GenUiFadeIn degrades safely to plain children under minimal RN test stubs without Animated.timing/Easing", () => {
  const minimalStub = loadGenUiFadeInWithStubs({
    Animated: { Value: function FakeVal() {} },
    Easing: {},
    StyleSheet: { hairlineWidth: 0.5 },
  });
  const child = { kind: "stub-child" };
  const tree = minimalStub.render({ animate: true, children: child });
  assert.equal(tree.type, minimalStub.Fragment);
  assert.equal(tree.props.children, child);
  minimalStub.unmount();
});

test("GenUiSmoothReveal unfolds live cards monotonically at <=60Hz, releases height on settle, and bypasses historic blocks", (context) => {
  const Module = require("node:module");
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const rafQueue = new Map();
  let nextRafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  context.after(() => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
  });

  function mountReveal() {
    const hooks = [];
    let hookIdx = 0;
    const pendingEffects = [];
    const cleanups = new Map();
    const reactStub = {
      Fragment: Symbol.for("react.fragment"),
      useRef(initial) {
        const idx = hookIdx++;
        if (hooks.length <= idx) hooks.push({ current: initial });
        return hooks[idx];
      },
      useState(initial) {
        const idx = hookIdx++;
        if (hooks.length <= idx) {
          hooks.push({ value: typeof initial === "function" ? initial() : initial });
        }
        return [
          hooks[idx].value,
          (next) => {
            hooks[idx].value = typeof next === "function" ? next(hooks[idx].value) : next;
          },
        ];
      },
      useEffect(fn, deps) {
        const idx = hookIdx++;
        const prev = hooks[idx];
        const changed =
          prev === undefined ||
          deps === undefined ||
          prev.deps === undefined ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        hooks[idx] = { deps };
        if (changed) pendingEffects.push({ idx, fn });
      },
      useCallback(fn, deps) {
        const idx = hookIdx++;
        const prev = hooks[idx];
        const changed =
          prev === undefined ||
          deps === undefined ||
          prev.deps === undefined ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) hooks[idx] = { fn, deps };
        return hooks[idx].fn;
      },
      useMemo: (fn) => fn(),
    };
    const jsxRuntimeStub = {
      Fragment: reactStub.Fragment,
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    };
    const origLoad = Module._load;
    const liveUiPath = require.resolve("../client/genui/live-ui.tsx");
    delete require.cache[liveUiPath];
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "react") return reactStub;
      if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") return jsxRuntimeStub;
      if (request === "react-native") {
        return {
          Animated: { Value: function FakeVal() {} },
          Easing: {},
          PixelRatio: { roundToNearestPixel: (pt) => Math.round(pt * 2) / 2 },
          Platform: { OS: "ios" },
          Pressable: "Pressable",
          StyleSheet: { hairlineWidth: 0.5 },
          Text: "Text",
          View: "View",
        };
      }
      if (request === "@getpaseo/plugin/client" || request === "@getpaseo/plugin/client/ui") {
        return new Proxy({}, { get: () => () => null });
      }
      if (request === "../app-active") return { useAppActive: () => true };
      if (request === "../text-shimmer") return { TextShimmer: () => null };
      if (
        request === "./loaders" ||
        request === "./render" ||
        request === "./reply-queue" ||
        request === "./runtime" ||
        request === "./typography" ||
        request === "./web"
      ) {
        return new Proxy({}, { get: () => () => null });
      }
      return origLoad.call(this, request, parent, isMain);
    };
    let GenUiSmoothReveal;
    try {
      ({ GenUiSmoothReveal } = require(liveUiPath));
    } finally {
      Module._load = origLoad;
      delete require.cache[liveUiPath];
    }
    const flushEffects = () => {
      while (pendingEffects.length > 0) {
        const { idx, fn } = pendingEffects.shift();
        const prevCleanup = cleanups.get(idx);
        if (typeof prevCleanup === "function") prevCleanup();
        const nextCleanup = fn();
        if (typeof nextCleanup === "function") cleanups.set(idx, nextCleanup);
        else cleanups.delete(idx);
      }
    };
    return {
      Fragment: reactStub.Fragment,
      render(props) {
        hookIdx = 0;
        const tree = GenUiSmoothReveal(props);
        flushEffects();
        return tree;
      },
      unmount() {
        for (const cleanup of cleanups.values()) cleanup();
        cleanups.clear();
      },
    };
  }

  const child = { kind: "card-tree" };
  // 1. Historic block: plain Fragment, zero rAF scheduled
  const historic = mountReveal();
  const historicTree = historic.render({ live: false, complete: true, children: child });
  assert.equal(historicTree.type, historic.Fragment);
  assert.equal(rafQueue.size, 0);
  historic.unmount();

  // 2. Live streaming block: starts at 24pt, smoothly grows toward 220pt, then releases on complete
  const live = mountReveal();
  const initialTree = live.render({ live: true, complete: false, children: child });
  const outer0 = initialTree.props.children;
  assert.equal(outer0.type, "View");
  assert.equal(outer0.props.style.height, GENUI_STATUS_ROW_HEIGHT);
  assert.equal(outer0.props.style.overflow, "hidden");
  const inner0 = outer0.props.children;
  assert.equal(inner0.props.style.position, "absolute");

  // Layout reports 220pt card height while streaming
  inner0.props.onLayout({ nativeEvent: { layout: { width: 340, height: 220 } } });
  assert.equal(rafQueue.size, 1, "60Hz height glide loop scheduled after layout");

  // Advance 3 frames at 16.7ms: must grow smoothly, never snap straight to 220pt in 1 frame
  const heights = [GENUI_STATUS_ROW_HEIGHT];
  let now = 1000;
  for (let i = 0; i < 3; i += 1) {
    const [id, cb] = rafQueue.entries().next().value;
    rafQueue.delete(id);
    cb(now);
    now += 16.7;
    const t = live.render({ live: true, complete: false, children: child });
    heights.push(t.props.children.props.style.height);
  }
  assert.ok(heights[1] > heights[0] && heights[1] < 220, `frame 1 should glide smoothly, got ${heights[1]}`);
  assert.ok(heights[3] >= heights[1] && heights[3] < 220, `still smoothly unfolding at frame 3: ${heights.join(" -> ")}`);

  // Fence closes (complete=true), advance until settled: must release outer height to undefined
  let finalTree = live.render({ live: true, complete: true, children: child });
  for (let i = 0; i < 90 && rafQueue.size > 0; i += 1) {
    const [id, cb] = rafQueue.entries().next().value;
    rafQueue.delete(id);
    cb(now);
    now += 16.7;
    finalTree = live.render({ live: true, complete: true, children: child });
  }
  assert.equal(rafQueue.size, 0, "rAF loop stops cleanly once settled");
  assert.equal(finalTree.props.children.type, "View", "keeps same outer View tree identity");
  assert.equal(finalTree.props.children.props.style, undefined, "releases clipped height after settle");
  assert.equal(finalTree.props.children.props.children.props.style, undefined, "releases absolute positioning after settle");
  live.unmount();
});
