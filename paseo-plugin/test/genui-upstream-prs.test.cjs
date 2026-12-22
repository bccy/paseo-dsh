require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { compile, evaluate, specToMarkdown } = require("../shared/genui/core/index.ts");
const { COMPONENTS, componentSignature } = require("../shared/genui/core/catalog.ts");
const { checkSpec, renderReplyMarkdown } = require("../shared/genui/fallback.ts");
const { sourceLinks } = require("../shared/genui/logic/references-model.ts");
const { parseFlowchart } = require("../shared/genui/diagram/flowchart.ts");
const { layoutFlowchart } = require("../shared/genui/diagram/layout.ts");
const { parseInline } = require("../shared/genui/diagram/markdown.ts");
const { columnWeights } = require("../shared/genui/logic/table-widths.ts");
const {
  acceptDraftEdit,
  draftScope,
  draftText,
  resolveDraftEdit,
} = require("../shared/genui/logic/reply.ts");
const {
  galleryImageRpc,
  loadImageRpc,
  webImageRpc,
  webTileRpc,
} = require("../shared/genui/rpc.ts");
const { GENUI_MARKER } = require("../shared/genui/instructions.ts");
const { imageSize } = require("../server/genui/web/image.ts");
const { loadAgentImage } = require("../server/genui/data-source.ts");
const {
  GENUI_OFF_MARKER,
  PASEO_BOTS_PERSONA,
  appendGenUiInstructionsToPrompt,
  contributeGenUiServer,
  shouldSkipGenUiInstructions,
} = require("../server/genui/index.ts");

const noLoad = async () => ({ ok: false, error: "no loads in this test" });

const ascii = (text) => [...text].map((char) => char.charCodeAt(0));
const be16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const le16 = (n) => [n & 0xff, (n >> 8) & 0xff];
const le24 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const bytes = (...parts) => Uint8Array.from(parts.flat());

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function png(width, height) {
  return bytes(PNG_SIGNATURE, be32(13), ascii("IHDR"), be32(width), be32(height), [8, 6, 0, 0, 0]);
}

function jpegSegment(marker, payload) {
  return [0xff, marker, ...be16(payload.length + 2), ...payload];
}

function jpeg(sof, width, height) {
  return bytes(
    [0xff, 0xd8],
    jpegSegment(0xe0, [...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    jpegSegment(0xdb, new Array(65).fill(1)),
    jpegSegment(0xc4, new Array(20).fill(0)),
    jpegSegment(sof, [8, ...be16(height), ...be16(width), 1, 1, 0x11, 0]),
    [0xff, 0xd9],
  );
}

function exif(orientation, little) {
  const u16 = little ? le16 : be16;
  const u32 = (n) =>
    little ? [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff] : be32(n);
  return jpegSegment(0xe1, [
    ...ascii("Exif"), 0, 0,
    ...(little ? ascii("II") : ascii("MM")), ...u16(42), ...u32(8),
    ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0,
    ...u32(0),
  ]);
}

function jpegWithExif(orientation, little, width, height) {
  return bytes(
    [0xff, 0xd8],
    exif(orientation, little),
    jpegSegment(0xc0, [8, ...be16(height), ...be16(width), 1, 1, 0x11, 0]),
    [0xff, 0xd9],
  );
}

function webp(chunk, payload) {
  return bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WEBP"), ascii(chunk), [payload.length, 0, 0, 0], payload);
}

function createFakeServer(initialSettings) {
  const hooks = [];
  const handlers = new Map();
  let currentSettings = {
    autoInstructions: true,
    autoRepair: true,
    webLookups: true,
    extraFolders: "",
    sidebarItem: true,
    ...initialSettings,
  };
  const listeners = new Set();
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", revision: "1", values: currentSettings }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    addHook(name, handler) {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const idx = hooks.indexOf(entry);
        if (idx >= 0) hooks.splice(idx, 1);
      };
    },
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
    notifications: {},
  };
  return { server, hooks, handlers };
}

test("PR #54: Chart accepts [{name, values}] / [{name, data, tone?}] and rejects invalid rows", async () => {
  const spec = `Chart("bar", ["a", "b"], [{name: "One", values: [11, null]}, {name: "Two", data: [22, 33], tone: "good"}])`;
  assert.equal((await checkSpec(spec, noLoad)).ok, true);
  const { program } = compile(spec);
  assert.ok(program);
  assert.deepEqual({ ...evaluate(program, {}).roots[0].props.series }, {
    One: [11, null],
    Two: { values: [22, 33], tone: "good" },
  });
  assert.equal(Object.getPrototypeOf(evaluate(program, {}).roots[0].props.series), null);
  assert.equal(
    specToMarkdown(spec),
    specToMarkdown(`Chart("bar", ["a", "b"], {One: [11, null], Two: [22, 33]})`),
  );

  const invalidRows = [
    '[{name: "A", values: [1]}, {name: "A", data: [2]}]',
    '[{name: "A", values: [1], data: [2]}]',
    '[{name: "A", values: ["bad"]}]',
    '[{name: " ", values: [1]}]',
    '[{name: "__proto__", values: [1]}]',
    '[{name: "A", data: [1]}, 2]',
  ];
  for (const rows of invalidRows) {
    const res = await checkSpec(`Chart("bar", ["a"], ${rows})`, noLoad);
    assert.equal(res.ok, false, `expected rejection for ${rows}`);
  }

  const listOfLists = await checkSpec(`Chart("bar", ["a"], [[1]])`, noLoad);
  assert.equal(listOfLists.ok, false);
  assert.match(listOfLists.report, /uniquely named rows/);
});

test("PR #58: Sources accepts http and https URLs in references-model, markdown fallback, and catalog", async () => {
  assert.equal(COMPONENTS.Sources.summary, "http(s) URLs or {url, title?, note?}");

  const links = sourceLinks([
    "http://git.example.com/group/project/-/merge_requests/2",
    "https://example.com/docs",
    {
      url: "http://git.example.com/group/project/-/merge_requests/2",
      title: "Merge request !2",
      note: "Access request custom roles",
    },
  ]);
  assert.equal(links.length, 3);
  assert.equal(links[0].ok, true);
  assert.equal(links[0].href, "http://git.example.com/group/project/-/merge_requests/2");
  assert.equal(links[0].domain, "git.example.com");
  assert.equal(links[1].ok, true);
  assert.equal(links[1].domain, "example.com");
  assert.equal(links[2].ok, true);
  assert.equal(links[2].title, "Merge request !2");
  assert.equal(links[2].note, "Access request custom roles");

  const rejected = sourceLinks(["javascript:alert(1)", "ftp://example.com/file"]);
  assert.equal(rejected[0].ok, false);
  assert.equal(rejected[0].error, "Not an http(s) or paseo link: javascript:alert(1)");
  assert.equal(rejected[1].ok, false);
  assert.equal(rejected[1].error, "Not an http(s) or paseo link: ftp://example.com/file");

  assert.deepEqual(sourceLinks([{ title: "Still writing" }]), []);

  const md = await renderReplyMarkdown(
    ["```ui", 'Sources(["http://git.example.com/group/project/-/merge_requests/2"])', "```"].join("\n"),
    noLoad,
  );
  assert.ok(md.includes("http://git.example.com/group/project/-/merge_requests/2"));
  assert.equal(md.includes("not an https link"), false);
  assert.equal(md.includes("not an http(s) link"), false);
  assert.equal(md.includes("not an http(s) or paseo link"), false);

  const badMd = await renderReplyMarkdown(
    ["```ui", 'Sources(["ftp://example.com/file"])', "```"].join("\n"),
    noLoad,
  );
  assert.ok(badMd.includes("_(not an http(s) or paseo link)_"));
});

test("PR #61: flowchart bypass lane stays outside nodes and inside canvas for all directions", () => {
  const expected = { TD: "down", TB: "down", BT: "up", LR: "right", RL: "left" };
  for (const dir of ["TD", "TB", "BT", "LR", "RL"]) {
    const chart = parseFlowchart(`flowchart ${dir}
      A --> B
      B --> C
      C --> D
      A --> D`);
    assert.ok(chart);
    const { nodes, edges, width, height } = layoutFlowchart(chart);
    const bypass = edges.find((e) => e.from === "A" && e.to === "D");
    assert.ok(bypass);
    assert.equal(bypass.arrowAt?.direction, expected[dir]);
    const lane = bypass.segments[2];
    if (dir === "LR" || dir === "RL") {
      assert.ok(lane.y > Math.max(...nodes.map((n) => n.y + n.height)), `${dir} lane outside nodes`);
      assert.ok(lane.y + lane.height <= height, `${dir} lane inside canvas`);
    } else {
      assert.ok(lane.x > Math.max(...nodes.map((n) => n.x + n.width)), `${dir} lane outside nodes`);
      assert.ok(lane.x + lane.width <= width, `${dir} lane inside canvas`);
    }
  }
});

test("PR #57: skips GenUI instruction injection for paseo-bots persona and [paseo-plugin-genui:off]", async (t) => {
  const botPrompt = "You are Friday, a personal bot running inside Paseo.\n\nBe concise.";
  const optOutPrompt = `Custom system prompt.\n${GENUI_OFF_MARKER}`;
  const normalPrompt = "You are a helpful coding assistant.";

  assert.equal(PASEO_BOTS_PERSONA.test(botPrompt), true);
  assert.equal(shouldSkipGenUiInstructions(botPrompt), true);
  assert.equal(shouldSkipGenUiInstructions(optOutPrompt), true);
  assert.equal(shouldSkipGenUiInstructions(normalPrompt), false);

  const settings = { autoInstructions: true, webLookups: true, extraFolders: "" };
  assert.equal(appendGenUiInstructionsToPrompt(botPrompt, settings), botPrompt);
  assert.equal(appendGenUiInstructionsToPrompt(optOutPrompt, settings), optOutPrompt);
  assert.ok(appendGenUiInstructionsToPrompt(normalPrompt, settings).includes(GENUI_MARKER));

  const fake = createFakeServer();
  const handle = contributeGenUiServer(fake.server);
  t.after(() => handle.dispose());
  assert.deepEqual(fake.hooks, [], "must not register agent.open.before or agent.create.before");

  const agentId = `test-genui-pr57-${Date.now()}`;
  const preparedBot = await handle.prepareDshSession({
    agentId,
    systemPrompt: botPrompt,
    env: {},
  });
  t.after(() => {
    if (preparedBot.storageDir) fs.rmSync(preparedBot.storageDir, { recursive: true, force: true });
  });
  assert.equal(preparedBot.systemPrompt, botPrompt);
  assert.equal(preparedBot.systemPrompt.includes(GENUI_MARKER), false);

  const preparedOptOut = await handle.prepareDshSession({
    agentId,
    systemPrompt: optOutPrompt,
    env: {},
  });
  assert.equal(preparedOptOut.systemPrompt, optOutPrompt);

  const openedBot = await handle.applySessionOpen({
    agentId,
    workspaceId: null,
    provider: "antigravity",
    cwd: os.tmpdir(),
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: { appendSystemPrompt: true, tools: true },
    appendSystemPrompt: [botPrompt],
    tools: [],
    env: {},
  });
  assert.deepEqual(openedBot.appendSystemPrompt, [botPrompt]);
  assert.deepEqual(openedBot.tools, []);

  const openedOptOut = await handle.applySessionOpen({
    agentId,
    workspaceId: null,
    provider: "antigravity",
    cwd: os.tmpdir(),
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: { appendSystemPrompt: true, tools: true },
    appendSystemPrompt: [optOutPrompt],
    tools: [],
    env: {},
  });
  assert.deepEqual(openedOptOut.appendSystemPrompt, [optOutPrompt]);
  assert.deepEqual(openedOptOut.tools, []);

  const openedNormal = await handle.applySessionOpen({
    agentId,
    workspaceId: null,
    provider: "antigravity",
    cwd: os.tmpdir(),
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: { appendSystemPrompt: true, tools: true },
    appendSystemPrompt: [normalPrompt],
    tools: [],
    env: {},
  });
  assert.equal(openedNormal.appendSystemPrompt.some((p) => p.includes(GENUI_MARKER)), true);
  assert.equal(openedNormal.tools.some((tool) => tool.name === "render_ui"), true);
});

test("PR #63: imageSize reads PNG/JPEG+EXIF/GIF/WebP dimensions and RPC/data-source propagate them", async (t) => {
  assert.deepEqual(imageSize(png(1920, 1080)), { width: 1920, height: 1080 });
  assert.deepEqual(imageSize(jpeg(0xc0, 640, 480)), { width: 640, height: 480 });
  assert.deepEqual(imageSize(jpeg(0xc2, 3024, 4032)), { width: 3024, height: 4032 });

  const body = jpeg(0xc0, 10, 20);
  const filled = bytes([...body.subarray(0, 2)], [0xff, 0xff], [...body.subarray(2)]);
  assert.deepEqual(imageSize(filled), { width: 10, height: 20 });

  assert.deepEqual(imageSize(jpegWithExif(6, false, 4032, 3024)), { width: 3024, height: 4032 });
  assert.deepEqual(imageSize(jpegWithExif(8, true, 4032, 3024)), { width: 3024, height: 4032 });
  assert.deepEqual(imageSize(jpegWithExif(1, true, 4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(imageSize(jpegWithExif(3, false, 4032, 3024)), { width: 4032, height: 3024 });

  assert.deepEqual(imageSize(bytes(ascii("GIF89a"), le16(300), le16(200), [0, 0, 0])), { width: 300, height: 200 });

  const vp8 = webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(800), ...le16(600), 0, 0]);
  assert.deepEqual(imageSize(vp8), { width: 800, height: 600 });

  const bits = (1024 - 1) | ((768 - 1) << 14);
  const vp8l = webp("VP8L", [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff]);
  assert.deepEqual(imageSize(vp8l), { width: 1024, height: 768 });

  const vp8x = webp("VP8X", [0x10, 0, 0, 0, ...le24(4000 - 1), ...le24(3000 - 1)]);
  assert.deepEqual(imageSize(vp8x), { width: 4000, height: 3000 });

  assert.equal(imageSize(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')), undefined);
  assert.equal(imageSize(bytes(ascii("hello world, not an image"))), undefined);
  assert.equal(imageSize(new Uint8Array(0)), undefined);
  assert.equal(imageSize(png(10, 10).subarray(0, 20)), undefined);
  assert.equal(imageSize(png(0, 10)), undefined);
  assert.equal(imageSize(bytes([0xff, 0xd8, 0xff, 0xe0, 0x00])), undefined);
  assert.equal(imageSize(bytes([0xff, 0xd8], jpegSegment(0xe0, [0, 0]), [0x00, 0x00])), undefined);
  assert.equal(imageSize(bytes(ascii("GIF89a"), [1])), undefined);
  assert.equal(imageSize(webp("VP8 ", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), undefined);
  assert.equal(imageSize(webp("ALPH", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), undefined);

  // RPC schema validation for loadImageRpc, galleryImageRpc, webImageRpc, webTileRpc
  for (const rpc of [loadImageRpc, galleryImageRpc, webImageRpc, webTileRpc]) {
    const parsedWithSize = rpc.output.parse({ ok: true, dataUrl: "data:image/png;base64,AA==", width: 640, height: 480 });
    assert.deepEqual(parsedWithSize, { ok: true, dataUrl: "data:image/png;base64,AA==", width: 640, height: 480 });
    const parsedWithoutSize = rpc.output.parse({ ok: true, dataUrl: "data:image/svg+xml;base64,AA==" });
    assert.deepEqual(parsedWithoutSize, { ok: true, dataUrl: "data:image/svg+xml;base64,AA==" });
  }

  // End-to-end loadAgentImage returns width & height from real PNG bytes
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-genui-img-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, "sample.png"), png(320, 240));
  fs.writeFileSync(path.join(workDir, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');

  const paseo = {
    agents: {
      ref() {
        return {
          current: () => ({ cwd: workDir }),
          refresh: async () => ({ agent: { cwd: workDir } }),
        };
      },
    },
  };
  const loadedPng = await loadAgentImage(paseo, "ag-img-63", "sample.png");
  assert.equal(loadedPng.ok, true);
  assert.equal(loadedPng.width, 320);
  assert.equal(loadedPng.height, 240);
  assert.ok(loadedPng.dataUrl.startsWith("data:image/png;base64,"));

  const loadedSvg = await loadAgentImage(paseo, "ag-img-63", "vector.svg");
  assert.equal(loadedSvg.ok, true);
  assert.equal(loadedSvg.width, undefined);
  assert.equal(loadedSvg.height, undefined);
});

test("PR #50: parseInline handles balanced link parens, spaced asterisks, and columnWeights measures visible text", () => {
  assert.deepEqual(parseInline("see [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now"), [
    { kind: "text", text: "see " },
    { kind: "link", text: "Foo", url: "https://en.wikipedia.org/wiki/Foo_(bar)" },
    { kind: "text", text: " now" },
  ]);
  assert.deepEqual(parseInline("(see [docs](https://paseo.sh/docs))"), [
    { kind: "text", text: "(see " },
    { kind: "link", text: "docs", url: "https://paseo.sh/docs" },
    { kind: "text", text: ")" },
  ]);

  assert.deepEqual(parseInline("5 * 3 * 2"), [{ kind: "text", text: "5 * 3 * 2" }]);
  assert.deepEqual(parseInline("* 3 *"), [{ kind: "text", text: "* 3 *" }]);
  assert.deepEqual(parseInline("** padded **"), [{ kind: "text", text: "** padded **" }]);
  assert.deepEqual(parseInline("*"), [{ kind: "text", text: "*" }]);
  assert.deepEqual(parseInline("*a* and *important* and **bold**"), [
    { kind: "italic", text: "a" },
    { kind: "text", text: " and " },
    { kind: "italic", text: "important" },
    { kind: "text", text: " and " },
    { kind: "bold", text: "bold" },
  ]);

  const input = `[a](${"a".repeat(20_000)}`;
  const start = Date.now();
  assert.deepEqual(parseInline(input), [{ kind: "text", text: input }]);
  assert.ok(Date.now() - start < 500);

  const wLink = columnWeights(
    ["Link", "Notes"],
    [["[PR #50](https://github.com/anh-chu/paseo-plugin-genui/pull/50)", "A longer plain description"]],
  );
  assert.equal(wLink[0], "PR #50".length);
  assert.ok(wLink[1] > wLink[0]);

  const wNested = columnWeights(["A", "B"], [[[["abcdefghijklmnopqrstuvwx"]], "abcdefgh"]]);
  assert.equal(wNested[0], 4);
  assert.equal(wNested[1], 8);

  const badge = { kind: "node", type: "Badge", key: "b1", props: { text: "ok" } };
  const topLevel = columnWeights(["A", "B"], [[[badge, "hi"], "abcd"]]);
  assert.equal(topLevel[0], 11);

  const codeLine = "[PR #50](https://example.com/a-very-long-path)";
  const wCode = columnWeights(["Code", "Notes"], [[`\`\n${codeLine}\n\``, "x".repeat(20)]]);
  assert.equal(wCode[0], codeLine.length);
});

test("PR #70: File catalog entry documents 1-based line parameter", () => {
  assert.equal(
    COMPONENTS.File.summary,
    "open a workspace file, optionally at a 1-based source line (omit for Markdown preview)",
  );
  assert.ok(componentSignature("File").includes("1-based source line"));
});

test("PR #30: Draft catalog summary and reply draft edit helpers", () => {
  assert.equal(
    COMPONENTS.Draft.summary,
    "text the user approves before it is posted: rendered, with Edit, Source and Copy; an edit comes back with their reply",
  );

  assert.equal(draftText("Issue", "Body\n", "Body"), null);
  assert.equal(
    draftText("Issue", "Body", "New body\n"),
    'Use this edited version of the draft "Issue":\n\nNew body',
  );
  assert.equal(draftText(null, "Body", "New"), "Use this edited version of the draft:\n\nNew");

  const compiled = compile('Stack([Draft("Same", "One"), Draft("Same", "Two")])');
  assert.ok(compiled.program);
  const { roots } = evaluate(compiled.program, {});
  const children = roots[0].props.children;
  assert.equal(children.length, 2);
  assert.notEqual(draftScope(children[0].key), draftScope(children[1].key));
  assert.equal(draftScope(children[0].key), draftScope(children[0].key));

  const saved = acceptDraftEdit({ original: "Old body", edited: "Edited body" });
  assert.deepEqual(saved, { original: "Old body", edited: "Edited body" });
  assert.equal(resolveDraftEdit(saved, "Old body"), "Edited body");
  assert.equal(resolveDraftEdit(saved, "New body"), null);
  assert.equal(resolveDraftEdit(null, "Old body"), null);

  assert.equal(acceptDraftEdit("legacy plain string"), null);
  assert.equal(acceptDraftEdit(null), null);
  assert.equal(acceptDraftEdit({ original: "Only original" }), null);
  assert.equal(acceptDraftEdit(["Original", "Edited"]), null);
});
