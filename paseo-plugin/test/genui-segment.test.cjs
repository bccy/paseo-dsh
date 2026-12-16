require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DSH_ASSISTANT_STREAM_KIND,
  GENUI_BLOCK_KIND,
  GENUI_TEXT_KIND,
  hasGenUiFenceCandidate,
  splitAssistantGenUiSegments,
  splitAssistantGenUiTimeline,
  splitTimelineMessage,
} = require("../shared/genui/segment.ts");
const {
  genuiBlockDataSchema,
  genuiTextDataSchema,
} = require("../shared/genui/rpc.ts");

const TIMELINE_KIND_RE = /^[a-z][a-z0-9-]*$/;

test("GenUI timeline kinds satisfy Paseo timeline-kind-check and preserve historic replay IDs", () => {
  assert.equal(GENUI_BLOCK_KIND, "genui-block");
  assert.equal(GENUI_TEXT_KIND, "genui-text");
  assert.match(GENUI_BLOCK_KIND, TIMELINE_KIND_RE);
  assert.match(GENUI_TEXT_KIND, TIMELINE_KIND_RE);
  assert.match(DSH_ASSISTANT_STREAM_KIND, TIMELINE_KIND_RE);
});

test("pure-text messages and non-GenUI code fences short-circuit with zero split overhead", () => {
  const cases = [
    "",
    "hi",
    "这是一段纯中文回答，不包含任何 GenUI 代码块。",
    "```ts\nconst answer = 42;\n```",
    "```markdown\n# Heading\n- item\n```",
    "````md\n```ui\nCard(\"Nested doc\", [])\n```\n````",
  ];
  for (const text of cases) {
    assert.equal(splitAssistantGenUiSegments(text, "streaming", "msg-1"), null);
    assert.equal(splitAssistantGenUiTimeline(text, "streaming", { messageId: "msg-1" }), undefined);
    assert.equal(splitAssistantGenUiTimeline(text, "complete", { messageId: "msg-1" }), undefined);
  }
  assert.equal(hasGenUiFenceCandidate("Pure text without any fence markers"), false);
  assert.equal(hasGenUiFenceCandidate("```ts\nconsole.log('ui')\n```"), false);
});

test("splitAssistantGenUiTimeline routes prose to dsh-assistant-stream and ui/app fences to genui-block", () => {
  const reply = [
    "先给结论：以下是方案对比。",
    "",
    "```ui",
    'Card("Comparison", [Text("Option A wins")])',
    "```",
    "",
    "接下来看交互演示：",
    "",
    "```app",
    "<html><body><button>Go</button></body></html>",
    "```",
    "",
    "需要我继续细化吗？",
  ].join("\n");

  const projected = splitAssistantGenUiTimeline(reply, "complete", { messageId: "m-42" });
  assert.ok(projected, "expected GenUI projection");
  assert.equal(projected.items.length, 5);

  assert.equal(projected.items[0].kind, DSH_ASSISTANT_STREAM_KIND);
  assert.deepEqual(projected.items[0].data, {
    text: "先给结论：以下是方案对比。",
    phase: "complete",
    messageId: "m-42:t0",
  });

  assert.equal(projected.items[1].kind, GENUI_BLOCK_KIND);
  const uiBlock = genuiBlockDataSchema.parse(projected.items[1].data);
  assert.deepEqual(uiBlock, {
    language: "ui",
    code: 'Card("Comparison", [Text("Option A wins")])',
    complete: true,
    fenceIndex: 0,
    messageId: "m-42",
    phase: "complete",
  });

  assert.equal(projected.items[2].kind, DSH_ASSISTANT_STREAM_KIND);
  assert.deepEqual(projected.items[2].data, {
    text: "接下来看交互演示：",
    phase: "complete",
    messageId: "m-42:t2",
  });

  assert.equal(projected.items[3].kind, GENUI_BLOCK_KIND);
  const appBlock = genuiBlockDataSchema.parse(projected.items[3].data);
  assert.deepEqual(appBlock, {
    language: "app",
    code: "<html><body><button>Go</button></body></html>",
    complete: true,
    fenceIndex: 1,
    messageId: "m-42",
    phase: "complete",
  });

  assert.equal(projected.items[4].kind, DSH_ASSISTANT_STREAM_KIND);
  assert.deepEqual(projected.items[4].data, {
    text: "需要我继续细化吗？",
    phase: "complete",
    messageId: "m-42:t4",
  });
});

test("streaming unclosed ui/app fences emit complete=false until closing fence arrives", () => {
  const streamingOpen = '正在准备图表：\n\n```ui\nCard("Stats", [\n  Metric("QPS", "12k")';
  const openRes = splitAssistantGenUiTimeline(streamingOpen, "streaming", { messageId: "m-live" });
  assert.ok(openRes);
  assert.equal(openRes.items.length, 2);
  assert.equal(openRes.items[0].kind, DSH_ASSISTANT_STREAM_KIND);
  assert.equal(openRes.items[0].data.phase, "streaming");

  const openBlock = genuiBlockDataSchema.parse(openRes.items[1].data);
  assert.equal(openBlock.language, "ui");
  assert.equal(openBlock.complete, false);
  assert.equal(openBlock.phase, "streaming");

  const streamingClosed = `${streamingOpen}\n])\n\`\`\`\n\n图表已就绪。`;
  const closedRes = splitAssistantGenUiTimeline(streamingClosed, "streaming", { messageId: "m-live" });
  assert.ok(closedRes);
  assert.equal(closedRes.items.length, 3);
  const closedBlock = genuiBlockDataSchema.parse(closedRes.items[1].data);
  assert.equal(closedBlock.complete, true);
  assert.equal(closedBlock.phase, "streaming");
});

test("historic genui-block and genui-text payloads without phase remain 100% schema-compatible", () => {
  const legacyBlock = genuiBlockDataSchema.parse({
    language: "ui",
    code: 'Card("Legacy", [Text("OK")])',
    complete: true,
    fenceIndex: 0,
    messageId: "genui-render-1",
  });
  assert.equal(legacyBlock.phase, undefined);
  assert.equal(legacyBlock.complete, true);

  const legacyText = genuiTextDataSchema.parse({
    text: "One plain sentence above the card.",
  });
  assert.equal(legacyText.text, "One plain sentence above the card.");

  const legacySplit = splitTimelineMessage('Intro\n\n```ui\nCard("A", [])\n```', "complete", "m-leg");
  assert.ok(legacySplit);
  assert.equal(legacySplit.items[0].kind, GENUI_TEXT_KIND);
  assert.equal(legacySplit.items[1].kind, GENUI_BLOCK_KIND);
});
