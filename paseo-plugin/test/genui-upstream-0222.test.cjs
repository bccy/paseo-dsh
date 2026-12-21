require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { sniffImage, imageSize } = require("../server/genui/web/image.ts");
const { appTitle } = require("../shared/genui/logic/app-title.ts");
const {
  actionsCarryNote,
  appendNote,
  buttonSendState,
  groupWantsNote,
} = require("../shared/genui/logic/button-state.ts");
const { cellKeyboardType, sliderValueAt } = require("../shared/genui/logic/fieldLogic.ts");
const {
  axis,
  axisLabel,
  bands,
  numberLabel,
  pickRow,
  plot,
  samples,
  zoomRange,
} = require("../shared/genui/logic/plot.ts");
const { buildGenUiInstructions, CODE_WORK_INSTRUCTIONS } = require("../shared/genui/instructions.ts");
const { COMPONENTS } = require("../shared/genui/core/catalog.ts");

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const be16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const le32 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const bytes = (...parts) => Uint8Array.from(parts.flat());

test("PR #63 hardening: SVG prolog linear scan, PIs, PNG IHDR bounds, VP8X EXIF deferral", () => {
  const manyComments = Buffer.from("<!--a-->".repeat(500) + "<div>not svg</div>", "utf8");
  const start = Date.now();
  assert.equal(sniffImage(manyComments), null);
  assert.ok(Date.now() - start < 200, "SVG prolog sniff must stay linear");

  const withPi = Buffer.from('<?xml version="1.0"?><?xml-stylesheet href="a>b"?><svg></svg>', "utf8");
  assert.equal(sniffImage(withPi), "image/svg+xml");

  const unterminatedPi = Buffer.from('<?xml version="1.0"><svg></svg>', "utf8");
  assert.equal(sniffImage(unterminatedPi), null);

  // PNG with truncated IHDR (<29 bytes) or bad IHDR length must return undefined
  const shortPng = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], be32(13), ascii("IHDR"), be32(10), be32(20));
  assert.equal(imageSize(shortPng), undefined);
  const fullPng = bytes([...shortPng], [8, 6, 0, 0, 0]);
  assert.deepEqual(imageSize(fullPng), { width: 10, height: 20 });

  // WebP VP8X with EXIF bit (0x08) set defers size to client
  const vp8xWithExif = bytes(ascii("RIFF"), le32(22), ascii("WEBP"), ascii("VP8X"), le32(10), [0x08, 0, 0, 0, 99, 0, 0, 49, 0, 0]);
  assert.equal(imageSize(vp8xWithExif), undefined);
  const vp8xPlain = bytes(ascii("RIFF"), le32(22), ascii("WEBP"), ascii("VP8X"), le32(10), [0x00, 0, 0, 0, 99, 0, 0, 49, 0, 0]);
  assert.deepEqual(imageSize(vp8xPlain), { width: 100, height: 50 });
});

test("PR #88 appTitle extracts title, h1, strips entities, and falls back", () => {
  assert.equal(appTitle("<html><head><title> Budget &amp; Tax </title></head></html>"), "Budget & Tax");
  assert.equal(appTitle("<body><h1><span>Live</span> Counter</h1></body>"), "Live Counter");
  assert.equal(appTitle("<div>no heading</div>"), "Interactive app");
});

test("PR #76 button note state & catalog params", () => {
  assert.ok(COMPONENTS.Button.params.some((p) => p.name === "note" && p.kind === "boolean"));
  assert.ok(COMPONENTS.FollowUps.params.some((p) => p.name === "note" && p.kind === "boolean"));

  const sendAction = [{ kind: "action", type: "send", text: "Approve" }];
  const queueAction = [{ kind: "action", type: "queue", text: "Add tests" }];
  const copyAction = [{ kind: "action", type: "copy", text: "foo" }];

  assert.equal(buttonSendState(sendAction, "Approve\n\nWith extra context"), "chosen");
  assert.equal(buttonSendState(sendAction, "ApproveExtra"), "locked");
  assert.deepEqual(appendNote(sendAction, "  note text  "), {
    actions: [{ kind: "action", type: "send", text: "Approve\n\nnote text" }],
    mode: "send",
  });
  assert.deepEqual(appendNote(queueAction, "keep separate"), {
    actions: queueAction,
    mode: "queue",
  });
  assert.deepEqual(appendNote(copyAction, "ignored"), {
    actions: copyAction,
    mode: null,
  });
  assert.equal(actionsCarryNote(sendAction), true);
  assert.equal(actionsCarryNote(copyAction), false);

  const actionsOf = (p) => p.actions;
  assert.equal(groupWantsNote([{ type: "Button", props: { note: true, actions: sendAction } }], actionsOf), true);
  assert.equal(
    groupWantsNote(
      [
        { type: "Button", props: { note: true, actions: sendAction } },
        { type: "Other", props: { actions: [] } },
      ],
      actionsOf,
    ),
    false,
  );
});

test("PR #89 sliderValueAt & cellKeyboardType", () => {
  assert.equal(sliderValueAt(50, 100, 0, 10, 1), 5);
  assert.equal(sliderValueAt(-20, 100, 0, 10, 1), 0);
  assert.equal(sliderValueAt(120, 100, 0, 10, 0.5), 10);
  assert.equal(sliderValueAt(33, 0, 5, 10, 1), 5);
  assert.equal(cellKeyboardType("number"), "decimal-pad");
  assert.equal(cellKeyboardType("text"), "default");
});

test("PR #79 plot math: samples, zoomRange, numberLabel, axisLabel, plot, pickRow, bands", () => {
  const scatterRows = samples("scatter", ["10", "bad", "2", "5"], [[1, 2, 3, 4]]);
  assert.deepEqual(scatterRows, [
    { index: 2, x: 2 },
    { index: 3, x: 5 },
    { index: 0, x: 10 },
  ]);
  assert.deepEqual(zoomRange(10, 4, 5), { start: 3, end: 7 });
  assert.equal(numberLabel(12500), "12,500");
  assert.equal(axisLabel(12500), "12.5K");
  assert.ok(axis(5, 5, false) !== null);

  const lineRows = samples("line", ["A", "B", "C"], [[10, 20, 15]]);
  const m = plot("line", lineRows, [[10, 20, 15]], ["#0af"], false, 300, 150);
  assert.ok(m !== null);
  assert.equal(m.xs.length, 3);
  assert.equal(pickRow(m.xs, m.positions, m.xs[1], 50, false), 1);

  const barRects = bands([
    [10, 100],
    [10, 20],
    [30, 20],
    [30, 100],
  ]);
  assert.deepEqual(barRects, [{ left: 10, top: 20, width: 20, height: 80 }]);
});

test("PR #85 proposed_plan instruction & redline checks on modified client files", () => {
  assert.match(CODE_WORK_INSTRUCTIONS, /<proposed_plan>/);
  assert.match(buildGenUiInstructions({ profile: "compact" }), /<proposed_plan>/);

  const clientRoot = path.join(__dirname, "../client/genui");
  const files = [
    path.join(clientRoot, "web.ts"),
    path.join(clientRoot, "runtime.ts"),
    path.join(clientRoot, "live-ui.tsx"),
    path.join(clientRoot, "queue-pill.tsx"),
    path.join(clientRoot, "components/plots.tsx"),
    path.join(clientRoot, "components/inputs.tsx"),
    path.join(clientRoot, "components/data.tsx"),
    path.join(clientRoot, "components/image-lightbox.tsx"),
    path.join(clientRoot, "components/layout.tsx"),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    assert.ok(!src.includes("@getpaseo/plugin/client/react-native"), `${file} must not import deprecated react-native subpath`);
    assert.ok(!/\(\?<[=!]/.test(src), `${file} must not use regex lookbehind`);
  }
});
