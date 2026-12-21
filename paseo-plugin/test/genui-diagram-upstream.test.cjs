require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { arrowheadStyle } = require("../shared/genui/diagram/arrowhead.ts");
const { parseFlowchart } = require("../shared/genui/diagram/flowchart.ts");
const {
  EDGE_LABEL_FONT,
  EDGE_LABEL_PADDING,
  SEQUENCE_MARKER_SIZE,
  layoutFlowchart,
  layoutSequence,
  measureEdgeLabel,
  measureNode,
  nodeLineLimit,
  separateLabels,
  textWidth,
} = require("../shared/genui/diagram/layout.ts");
const { parseInline } = require("../shared/genui/diagram/markdown.ts");
const { parseSequence } = require("../shared/genui/diagram/sequence.ts");
const { drawingHeight, fitBothScale, popOutScale } = require("../shared/genui/diagram/zoom.ts");

function drawFlow(source) {
  const chart = parseFlowchart(source);
  assert.ok(chart, "Expected a flowchart");
  assert.deepEqual(chart.skipped, []);
  const layout = layoutFlowchart(chart);
  for (const edge of layout.edges) {
    for (const segment of edge.segments) {
      const context = `${edge.from} -> ${edge.to}`;
      assert.ok(segment.x >= 0, `${context}: segment.x >= 0`);
      assert.ok(segment.y >= 0, `${context}: segment.y >= 0`);
      assert.ok(segment.x + segment.width <= layout.width, `${context}: right <= width`);
      assert.ok(segment.y + segment.height <= layout.height, `${context}: bottom <= height`);
    }
  }
  return layout;
}

test("#50: parseInline keeps __init__.py and __main__.run as plain text", () => {
  for (const input of ["edit __init__.py now", "__init__.py", "see foo__bar__baz", "run __main__.run"]) {
    const spans = parseInline(input);
    assert.equal(
      spans.every((span) => span.kind === "text"),
      true,
      `expected all text spans for ${input}`,
    );
    assert.equal(
      spans.map((span) => span.text).join(""),
      input,
    );
  }
  assert.deepEqual(parseInline("an _important_ step")[1], { kind: "italic", text: "important" });
  assert.deepEqual(parseInline("a __bold__ word")[1], { kind: "bold", text: "bold" });
});

test("#61: arrowheadStyle draws directional triangle in one border color", () => {
  const cases = [
    ["down", "borderTopColor"],
    ["up", "borderBottomColor"],
    ["right", "borderLeftColor"],
    ["left", "borderRightColor"],
  ];
  for (const [direction, solid] of cases) {
    const style = arrowheadStyle({ x: 20, y: 20, direction }, "#fff", 4);
    assert.equal(style[solid], "#fff");
    const colors = Object.entries(style).filter(([k]) => k.endsWith("Color"));
    assert.equal(colors.filter(([, v]) => v === "#fff").length, 1);
  }
});

test("#82: flowchart lane placement, wide shortcut labels, and larger sibling clearance", () => {
  const chatLayout = drawFlow(`flowchart TD
 A[用户] --> B[Chat Client]
 B --> C[Application server]
 P[UI 组件协议与提示词] --> C
 C --> D[LLM Provider]
 D --> E[Streaming Response]
 E --> B
 B --> F[Message Parser]
 F --> G[Markdown Renderer]
 F --> H[UI Runtime]
 H --> I[组件库]
 I --> J[交互事件]
 J -->|本地计算| H
 J -->|提交结果| C`);
  assert.equal(chatLayout.nodes.length, 11);
  assert.equal(chatLayout.edges.length, 13);
  const right = Math.max(...chatLayout.nodes.map((node) => node.x + node.width));
  const lanes = chatLayout.edges
    .filter((edge) => edge.segments.length === 5)
    .map((edge) => edge.segments[2].x)
    .sort((a, b) => a - b);
  assert.equal(new Set(lanes).size, 4);
  assert.ok(lanes[0] > right);
  assert.ok(lanes[0] - right <= lanes[1] - lanes[0]);

  const dirs = [
    ["TD", "down", "up"],
    ["TB", "down", "up"],
    ["BT", "up", "down"],
    ["LR", "right", "left"],
    ["RL", "left", "right"],
  ];
  for (const [dir, forward, backward] of dirs) {
    const layout = drawFlow(`flowchart ${dir}\n A --> B\n B --> C\n A --> C\n C --> A`);
    assert.equal(layout.edges.length, 4);
    for (const [index, direction] of [
      [2, forward],
      [3, backward],
    ]) {
      const edge = layout.edges[index];
      const target = layout.nodes.find((node) => node.id === edge.to);
      assert.ok(target);
      assert.equal(edge.segments.length, 5);
      assert.deepEqual(edge.arrowAt, {
        direction,
        x: target.x + (direction === "left" ? target.width : direction === "right" ? 0 : target.width / 2),
        y: target.y + (direction === "up" ? target.height : direction === "down" ? 0 : target.height / 2),
      });
    }
  }

  const shortcut = drawFlow(`flowchart TD
 A --> B
 B --> C
 A -->|a reasonably long shortcut label| C`);
  const label = shortcut.edges[2].labelAt;
  const middle = shortcut.nodes.find((node) => node.id === "B");
  assert.ok(label && middle);
  assert.ok(label.x - label.width / 2 > middle.x + middle.width);
  assert.ok(label.x + label.width / 2 <= shortcut.width);

  for (const dir of ["BT", "RL"]) {
    const layout = drawFlow(`flowchart ${dir}
 A --> B
 B --> C
 C --> D
 A --> D
 D --> A
 X[wide sibling<br>line2<br>line3<br>line4] --> B`);
    const sibling = layout.nodes.find((node) => node.id === "X");
    assert.ok(sibling);
    const bypasses = layout.edges.filter((edge) => edge.segments.length === 5);
    assert.equal(bypasses.length, 2);
    for (const edge of bypasses) {
      for (const s of edge.segments) {
        const intersects =
          s.x < sibling.x + sibling.width &&
          s.x + s.width > sibling.x &&
          s.y < sibling.y + sibling.height &&
          s.y + s.height > sibling.y;
        assert.equal(intersects, false, `${dir} ${edge.from} -> ${edge.to} intersects sibling`);
      }
    }
  }
});

test("#81: multi-line nodeLineLimit, CJK full-width dashes/ellipses, and EDGE_LABEL_SLACK", () => {
  const EM = 12;
  const NODE_TEXT_INSET = 16;
  const box = (label) => measureNode({ id: "n", label, shape: "rect" });
  const textRoom = (label) => box(label).width - NODE_TEXT_INSET;

  const dashedLine = "中文——破折号……省略号";
  assert.ok(textRoom(dashedLine) >= [...dashedLine].length * EM);
  assert.ok(textRoom("一―二") >= 3 * EM);

  assert.equal(nodeLineLimit("one"), 2);
  assert.equal(nodeLineLimit("1 分拣\n去掉误报、文档、风格\n缺陷类按根因合并"), 4);

  for (const label of ["实际看到被挡住", "全角記号：（括弧）「引用」", "中英混排 mixed label", "ok"]) {
    const room = measureEdgeLabel(label).width - EDGE_LABEL_PADDING * 2;
    assert.ok(room > textWidth(label, EDGE_LABEL_FONT), `expected slack for ${label}`);
  }

  const chart = parseFlowchart(
    [
      "flowchart TD",
      '  A["所有来源的发现<br/>OCR、内审、Copilot、人工"] --> B["1 分拣<br/>去掉误报、文档、风格<br/>缺陷类按根因合并"]',
      '  B --> C{"2 核实<br/>会不会真的发生"}',
      '  C -->|复现了| D{"3 值不值得改"}',
      '  C -->|实际看到被挡住| N["不修<br/>附证据"]',
      '  C -->|证明不了| U["没证实<br/>不修也不驳回"]',
      '  D -->|值得| F["4 修<br/>先有会失败的用例<br/>按根因整体改"]',
      "  D -->|不值得| N",
    ].join("\n"),
  );
  assert.ok(chart);
  const layout = layoutFlowchart(chart);
  for (const node of layout.nodes) {
    const lines = node.label.split("\n");
    assert.ok(node.height >= lines.length * 17, node.id);
    for (const line of lines) {
      assert.ok(node.width - NODE_TEXT_INSET >= textWidth(line, EM), `${node.id}: ${line}`);
    }
  }
  const blocked = layout.edges.find((edge) => edge.label === "实际看到被挡住");
  assert.ok(blocked?.labelAt);
  assert.ok(blocked.labelAt.width > textWidth("实际看到被挡住", EDGE_LABEL_FONT) + EDGE_LABEL_PADDING * 2);
});

test("#90: separateLabels separates opposite and sibling edge labels without moving lone labels", () => {
  const overlaps = (a, b) =>
    Math.abs(a.x - b.x) < (a.width + b.width) / 2 && Math.abs(a.y - b.y) < (a.height + b.height) / 2;
  const labels = (source) => {
    const chart = parseFlowchart(source);
    assert.ok(chart);
    return layoutFlowchart(chart).edges.flatMap((e) => (e.labelAt ? [e.labelAt] : []));
  };
  const clear = (list) => list.every((a, i) => list.every((b, j) => i === j || !overlaps(a, b)));

  const opposite = labels("flowchart TD\n A -->|going out| B\n B -.->|coming back| A");
  assert.equal(opposite.length, 2);
  assert.equal(clear(opposite), true);

  const body = " D -->|first label here| W\n W -->|second label here| D\n D -->|third label here| P";
  assert.equal(clear(labels(`flowchart TD\n${body}`)), true);
  assert.equal(clear(labels(`flowchart LR\n${body}`)), true);

  const [only] = labels("flowchart TD\n A -->|x| B");
  const chart = parseFlowchart("flowchart TD\n A --> B");
  const nodes = layoutFlowchart(chart).nodes;
  assert.ok(Math.abs(only.y - (nodes[0].y + nodes[0].height + nodes[1].y) / 2) < 1e-6);

  assert.equal(typeof separateLabels, "function");
});

test("#74: sequence layout handles self-messages, dashed lines, directional arrows and cross markers", () => {
  const selfCases = [
    ["A->>A: 保存当前设备和会话状态", 0],
    ["A->>B: Connect\nB->>B: Save session state", 1],
    ["A->>B: Connect\nA->>A: Save", 0],
  ];
  for (const [source, index] of selfCases) {
    const seq = parseSequence(`sequenceDiagram\n${source}`);
    assert.ok(seq);
    const { columns, rows, width } = layoutSequence(seq);
    const row = rows[rows.length - 1];
    assert.equal(row.kind, "message");
    assert.equal(row.self, true);
    assert.ok(row.width >= columns[index].width);
    assert.ok(row.left >= 0);
    assert.ok(row.left + row.width <= width);
    assert.equal(row.left + row.lineLeft, columns[index].centerX);
    assert.ok(row.lineLeft + row.lineWidth <= row.width);
  }

  const arrowCases = [
    ["A->>B", "solid", "filled", true],
    ["B-->>A", "dashed", "filled", false],
    ["A->>A", "solid", "filled", false],
    ["B-)A", "solid", "async", false],
    ["A--)B", "dashed", "async", true],
    ["A-xB", "solid", "cross", true],
    ["B--xA", "dashed", "cross", false],
    ["A->B", "solid", "none", true],
    ["B-->A", "dashed", "none", false],
  ];
  for (const [message, style, arrow, pointsRight] of arrowCases) {
    const diagram = parseSequence(`sequenceDiagram\nparticipant A\nparticipant B\n${message}: test`);
    assert.ok(diagram);
    const { rows, columns } = layoutSequence(diagram);
    const row = rows[0];
    assert.equal(row.kind, "message");
    assert.equal(row.style, style);
    assert.equal(row.arrow, arrow);
    assert.equal(row.pointsRight, pointsRight);
    const endpoint = row.left + row.lineLeft + (row.pointsRight ? row.lineWidth : 0);
    const target = columns.find((column) => column.id === message.slice(-1));
    assert.equal(endpoint, target.centerX);
  }

  const alignCases = [
    ["A-xB", 1],
    ["B--xA", 0],
    ["A-xA", 0],
    ["B--xB", 1],
    ["A->>B", 1],
    ["B-->>A", 0],
  ];
  for (const [message, receiver] of alignCases) {
    const diagram = parseSequence(`sequenceDiagram\nparticipant A\nparticipant B\n${message}: test`);
    assert.ok(diagram);
    const { rows, columns } = layoutSequence(diagram);
    const row = rows[0];
    assert.equal(row.kind, "message");
    const left = row.left + row.lineLeft + row.markerLeft;
    const target = columns[receiver].centerX;
    if (message.includes("x")) {
      assert.equal(left + SEQUENCE_MARKER_SIZE / 2, target);
    } else {
      assert.equal(receiver === 1 ? left + SEQUENCE_MARKER_SIZE : left, target);
    }
  }

  const cjk = layoutSequence({
    participants: [
      { id: "a", label: "客户端", actor: false },
      { id: "b", label: "支付网关服务器集群节点", actor: false },
    ],
    events: [],
    skipped: [],
  });
  assert.ok(cjk.columns[1].width >= 11 * 12);
});

test("#93: popOutScale and drawingHeight fit window stages and measured sequence height", () => {
  const stage = { width: 1000, height: 600 };

  assert.equal(popOutScale({ width: 200, height: 100 }, stage, 1, 0), 5);
  assert.equal(popOutScale({ width: 2000, height: 300 }, stage, 1, 0), 0.5);
  assert.equal(popOutScale({ width: 500, height: 1200 }, stage, 1, 0), 0.5);

  const fit = fitBothScale({ width: 400, height: 400 }, stage, 20);
  assert.equal(fit, 560 / 400);
  assert.ok(Math.abs(popOutScale({ width: 400, height: 400 }, stage, 1.25, 20) - fit * 1.25) < 1e-9);
  assert.equal(popOutScale({ width: 400, height: 400 }, { width: 0, height: 0 }, 1, 16), 1);

  assert.equal(drawingHeight(300, 420), 420);
  assert.equal(drawingHeight(300), 300);
  assert.equal(drawingHeight(300, 0), 300);
});

test("guardrails: diagram.tsx and shared/genui/diagram obey import, typography, i18n, and Hermes rules", () => {
  const root = path.resolve(__dirname, "..");
  const diagramTsx = fs.readFileSync(path.join(root, "client/genui/components/diagram.tsx"), "utf8");

  assert.equal(diagramTsx.includes("@getpaseo/plugin/client/react-native"), false, "must not import deprecated react-native subpath");
  assert.ok(diagramTsx.includes('from "@getpaseo/plugin/client/ui"'), "must import Icon/ScrollView from @getpaseo/plugin/client/ui");
  assert.equal(diagramTsx.includes("typography"), false, "must not import #91 typography");
  assert.equal(diagramTsx.includes("useTypography"), false, "must not call #91 useTypography");
  assert.equal(diagramTsx.includes("fontScale"), false, "must not use #91 fontScale");
  assert.equal(diagramTsx.includes("monoFont"), false, "must not use #91 monoFont");

  // #86 layered rendering + #81 allowFontScaling={false} + #93 PopOut + zh-CN labels
  assert.ok(diagramTsx.includes('part="line"'));
  assert.ok(diagramTsx.includes('part="marker"'));
  assert.ok(diagramTsx.includes('part="label"'));
  assert.ok(diagramTsx.includes("allowFontScaling={false}"));
  assert.ok(diagramTsx.includes("function PopOut("));
  assert.ok(diagramTsx.includes('locale === "zh-CN"'));
  assert.ok(diagramTsx.includes("适应窗口"));
  assert.ok(diagramTsx.includes("关闭"));

  // Hermes iOS compatibility: no regex lookbehind in any modified diagram file
  const filesToScan = [
    "shared/genui/diagram/arrowhead.ts",
    "shared/genui/diagram/layout.ts",
    "shared/genui/diagram/markdown.ts",
    "shared/genui/diagram/sequence.ts",
    "shared/genui/diagram/zoom.ts",
    "client/genui/components/diagram.tsx",
  ];
  for (const rel of filesToScan) {
    const content = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(/\(\?<[=!]/.test(content), false, `regex lookbehind found in ${rel}`);
  }
});
