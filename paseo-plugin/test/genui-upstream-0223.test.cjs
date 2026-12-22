require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { compile, evaluate, initialState, specToMarkdown } = require("../shared/genui/core/index.ts");
const { splitTimelineMessage } = require("../shared/genui/segment.ts");
const { parseInline } = require("../shared/genui/diagram/markdown.ts");
const { isOpenableUrl, isSafePaseoLink } = require("../shared/genui/logic/paseo-link.ts");
const { sourceLinks } = require("../shared/genui/logic/references-model.ts");
const { monthAgenda, parseEvents } = require("../shared/genui/logic/explain-logic.ts");

test("PR #95: indented ui fences inside list items are detected and dedented", () => {
  const SPEC = 'Card("a", [Text("x")])';
  const block = (text) =>
    splitTimelineMessage(text, "complete")?.items.find((item) => item.kind === "genui-block")?.data;

  const listIndented = ["- Results", "", "    ```ui", `    ${SPEC}`, "    ```", "", "Done."].join("\n");
  const data = block(listIndented);
  assert.equal(data?.code, SPEC);
  assert.equal(data?.complete, true);
  assert.notEqual(compile(data.code).program, null);

  const tabIndented = ["\t```ui", `\t${SPEC}`, "\t```"].join("\n");
  assert.equal(block(tabIndented)?.code, SPEC);

  const nestedBody = ["  ```ui", '  Card("a", [', '    Text("x")', "  ])", "  ```"].join("\n");
  assert.equal(block(nestedBody)?.code, 'Card("a", [\n  Text("x")\n])');

  assert.equal(block(`Hi\r\n\`\`\`ui\r\n${SPEC}\r\n\`\`\`\r\n`)?.complete, true);
  assert.equal(
    splitTimelineMessage(["    ```ts", "    const x = 1;", "    ```"].join("\n"), "complete"),
    undefined,
  );
});

test("PR #98: paseo:// link allowlist and integration across OpenUrl, markdown, Sources, and diagram inline links", () => {
  const allowed = [
    "paseo://h/srv_1/agent/a1",
    "paseo://h/srv-1/workspace/ws.2",
    "paseo://settings",
    "paseo://settings/providers",
    "paseo://settings/providers/",
  ];
  for (const url of allowed) {
    assert.equal(isSafePaseoLink(url), true, `should allow ${url}`);
    assert.equal(isOpenableUrl(url), true, `should open ${url}`);
  }

  const refused = [
    "paseo://app/anything",
    "paseo://pair#offer=abc",
    "paseo://pair?offer=abc",
    "paseo://h/srv_1/agent/a1?x=1",
    "paseo://h/srv_1/agent/a1#frag",
    "paseo://user@h/srv_1/agent/a1",
    "paseo://h:80/srv_1/agent/a1",
    "paseo://h/srv_1/terminal/t1",
    "paseo://h/srv_1/agent",
    "paseo://h/srv_1/agent/a1/extra",
    "paseo://h/../agent/a1",
    "paseo://h/srv_1/agent/..",
    "paseo://settings/../app",
    "paseo://settings?x=1",
    "paseo:///h/srv_1/agent/a1",
    "paseo://h/srv 1/agent/a1",
    "PASEO://h/srv_1/agent/a1",
    "javascript:alert(1)",
    "",
  ];
  for (const url of refused) {
    assert.equal(isSafePaseoLink(url), false, `should refuse ${url}`);
  }

  const runOpenUrl = (url) => {
    const compiled = compile(`Button("Go", OpenUrl("${url}"))`);
    return evaluate(compiled.program, initialState(compiled.program)).diagnostics;
  };
  assert.deepEqual(runOpenUrl("paseo://h/srv_1/agent/a1"), []);
  assert.ok(runOpenUrl("javascript:alert(1)").length > 0);
  assert.ok(runOpenUrl("file:///etc/passwd").length > 0);
  assert.ok(runOpenUrl("paseo://pair#offer=abc").length > 0);
  assert.ok(runOpenUrl("paseo://h/srv_1/agent/a1?x=1").length > 0);

  const bareCompiled = compile('Row([OpenUrl("paseo://h/srv_1/agent/a1")])');
  const bareEval = evaluate(bareCompiled.program, initialState(bareCompiled.program));
  assert.equal(bareEval.roots[0].props.children[0].props.label, "Open in Paseo");

  assert.equal(
    specToMarkdown('List([{title: "Agent", action: OpenUrl("paseo://h/srv_1/agent/a1")}])'),
    "- [Agent](paseo://h/srv_1/agent/a1)",
  );

  const sourcesMd = specToMarkdown(
    'Sources(["paseo://h/srv_1/agent/a1", "paseo://h/srv_1/agent/a2", {url: "paseo://h/srv_1/agent/a3", title: "Reviewer"}, "javascript:alert(1)"])',
  );
  assert.ok(sourcesMd.includes("1. [h/srv_1/agent/a1](paseo://h/srv_1/agent/a1)"));
  assert.ok(sourcesMd.includes("2. [h/srv_1/agent/a2](paseo://h/srv_1/agent/a2)"));
  assert.ok(sourcesMd.includes("3. [Reviewer](paseo://h/srv_1/agent/a3) — Paseo"));
  assert.ok(sourcesMd.includes("4. javascript:alert(1) _(not an http(s) or paseo link)_"));

  const parsedSources = sourceLinks([
    "paseo://h/srv_1/agent/a1",
    { url: "paseo://h/srv_1/agent/a3", title: "Reviewer" },
    "https://docs.example.com/intro",
  ]);
  assert.deepEqual(parsedSources, [
    {
      ok: true,
      number: 1,
      href: "paseo://h/srv_1/agent/a1",
      title: "h/srv_1/agent/a1",
      domain: "Paseo",
      path: "srv_1/agent/a1",
      note: null,
    },
    {
      ok: true,
      number: 2,
      href: "paseo://h/srv_1/agent/a3",
      title: "Reviewer",
      domain: "Paseo",
      path: null,
      note: null,
    },
    {
      ok: true,
      number: 3,
      href: "https://docs.example.com/intro",
      title: "docs.example.com",
      domain: "docs.example.com",
      path: "intro",
      note: null,
    },
  ]);

  assert.deepEqual(parseInline("[Open agent](paseo://h/srv_1/agent/a1)"), [
    { kind: "link", text: "Open agent", url: "paseo://h/srv_1/agent/a1" },
  ]);
  assert.deepEqual(parseInline("[x](paseo://pair#offer=abc)"), [{ kind: "text", text: "x" }]);
});

test("PR #99: monthAgenda groups one month events by day in date order", () => {
  const { events } = parseEvents([
    { date: "2026-05-09", title: "B" },
    { date: "2026-05-02", title: "A" },
    { date: "2026-05-09", title: "C" },
    { date: "2026-06-01", title: "Other month" },
  ]);
  assert.deepEqual(
    monthAgenda(events, { year: 2026, month: 5 }).map((d) => [d.day, d.events.map((e) => e.title)]),
    [
      [2, ["A"]],
      [9, ["B", "C"]],
    ],
  );
});

test("PR #94/#96/#97/#99 client guards and GenUI redline checks", () => {
  const clientRoot = path.join(__dirname, "../client/genui");
  const contentSrc = fs.readFileSync(path.join(clientRoot, "components/content.tsx"), "utf8");
  assert.ok(contentSrc.includes("if (onWeb) event.preventDefault();"), "File web press must prevent default navigation");

  const diagramSrc = fs.readFileSync(path.join(clientRoot, "components/diagram.tsx"), "utf8");
  assert.ok(diagramSrc.includes('e.key === "Escape"'), "Diagram PopOut must close on Escape");
  assert.ok(diagramSrc.includes("wheelFactor("), "Diagram PopOut must support ctrl/meta wheel zoom");

  const lightboxSrc = fs.readFileSync(path.join(clientRoot, "components/image-lightbox.tsx"), "utf8");
  assert.ok(lightboxSrc.includes('Platform.OS === "android"'), "ImageLightbox must branch for Android pinch zoom");
  assert.ok(lightboxSrc.includes("PanResponder.create("), "ImageLightbox must use PanResponder on Android");

  const dataSrc = fs.readFileSync(path.join(clientRoot, "components/data.tsx"), "utf8");
  assert.ok(dataSrc.includes("monthAgenda(events, month)"), "Calendar must render compact agenda view");
  assert.ok(dataSrc.includes("本月暂无日程"), "Calendar agenda must preserve zh-CN empty state");

  const inputsSrc = fs.readFileSync(path.join(clientRoot, "components/inputs.tsx"), "utf8");
  assert.ok(inputsSrc.includes("ActionSheetIOS.showActionSheetWithOptions"), "Select must use iOS ActionSheetIOS");
  assert.ok(inputsSrc.includes('"select"'), "Select must render native <select> on compact web");

  const mediaSrc = fs.readFileSync(path.join(clientRoot, "components/media.tsx"), "utf8");
  assert.ok(mediaSrc.includes("width: 44,") && mediaSrc.includes("height: 44,"), "MapView zoom controls must be 44px");

  const checkedFiles = [
    path.join(clientRoot, "components/diagram.tsx"),
    path.join(clientRoot, "components/image-lightbox.tsx"),
    path.join(clientRoot, "components/data.tsx"),
    path.join(clientRoot, "components/inputs.tsx"),
    path.join(clientRoot, "components/media.tsx"),
    path.join(clientRoot, "live-ui.tsx"),
    path.join(__dirname, "../shared/genui/logic/paseo-link.ts"),
    path.join(__dirname, "../shared/genui/fallback.ts"),
    path.join(__dirname, "../shared/genui/segment.ts"),
  ];
  for (const file of checkedFiles) {
    const src = fs.readFileSync(file, "utf8");
    assert.ok(!src.includes("@getpaseo/plugin/client/react-native"), `${file} must not import deprecated react-native subpath`);
    assert.ok(!/\(\?<[=!]/.test(src), `${file} must not use regex lookbehind`);
  }
});
