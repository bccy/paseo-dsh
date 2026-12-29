require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { fileBadge, fileBaseName, fileKindLabel, fileMimeType, formatFileSize } = require("../shared/genui/logic/file-card.ts");
const { agentStorageDir, statAgentFile, downloadAgentFile } = require("../server/genui/data-source.ts");

test("File card picks badge, mime type and label from the extension", () => {
  assert.equal(fileBadge("/workspace/个人简介/个人简介.pptx").kind, "presentation");
  assert.equal(fileBadge("DESIGN.md").glyph, "M");
  assert.equal(fileBadge("report.PDF").kind, "pdf");
  assert.equal(fileBadge("Makefile").kind, "other");
  assert.equal(fileKindLabel("presentation", true), "演示文稿");
  assert.equal(fileKindLabel("presentation", false), "Presentation");
  assert.equal(
    fileMimeType("/workspace/个人简介/个人简介.pptx"),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  );
  assert.equal(fileMimeType("report.PDF"), "application/pdf");
  assert.equal(fileMimeType("Makefile"), "application/octet-stream");
  assert.equal(fileBaseName("/workspace/个人简介/个人简介.pptx"), "个人简介.pptx");
  assert.equal(fileBaseName("C:\\x\\a.docx"), "a.docx");
  assert.equal(fileBaseName("dir/"), "dir");
});

test("File card formats sizes like 11.6KB", () => {
  assert.equal(formatFileSize(512), "512B");
  assert.equal(formatFileSize(11.6 * 1024), "11.6KB");
  assert.equal(formatFileSize(2048), "2KB");
  assert.equal(formatFileSize(150 * 1024), "150KB");
  assert.equal(formatFileSize(3.25 * 1024 * 1024), "3.3MB");
  assert.equal(formatFileSize(-1), "");
});

test("statAgentFile and downloadAgentFile keep Load's confinement and resolve host path", async (t) => {
  const agentId = `ag-file-card-${Date.now()}`;
  const storageDir = agentStorageDir(agentId);
  fs.mkdirSync(storageDir, { recursive: true });
  const bytes = Buffer.from([0, 1, 2, 250, 255]);
  const deckPath = path.join(storageDir, "deck.pptx");
  fs.writeFileSync(deckPath, bytes);
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "file-card-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const paseo = { agents: { ref: () => ({ current: () => ({ cwd }), refresh: async () => ({ agent: { cwd } }) }) } };

  const stat = await statAgentFile(paseo, agentId, "$BB_THREAD_STORAGE/deck.pptx");
  assert.deepEqual(stat, { ok: true, size: 5, resolvedPath: fs.realpathSync(deckPath) });
  const dl = await downloadAgentFile(paseo, agentId, "$BB_THREAD_STORAGE/deck.pptx");
  assert.equal(dl.ok, true);
  assert.equal(
    dl.dataUrl,
    `data:application/vnd.openxmlformats-officedocument.presentationml.presentation;base64,${bytes.toString("base64")}`,
  );

  assert.equal((await statAgentFile(paseo, agentId, "$BB_THREAD_STORAGE/missing.pptx")).ok, false);
  const outside = await statAgentFile(paseo, agentId, "/etc/hostname");
  assert.equal(outside.ok, false);
  assert.match(outside.error, /only files in this agent's workspace/);
  assert.equal((await downloadAgentFile(paseo, agentId, "/etc/hostname")).ok, false);
  assert.equal((await statAgentFile(paseo, agentId, "$BB_THREAD_STORAGE/../../../../etc/hostname")).ok, false);
});

test("openWorkspaceFile opens relative, absolute and home paths through workspaceLayout on mobile", (t) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "react-native") return { Platform: { OS: "ios" } };
    return originalLoad.call(this, request, parent, isMain);
  };
  const webModulePath = require.resolve("../client/genui/web.ts");
  delete require.cache[webModulePath];
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[webModulePath];
  });
  const { openWorkspaceFile } = require(webModulePath);

  const opened = [];
  const workspaceLayout = (workspaceId) => ({
    open(target) {
      opened.push({ workspaceId, target });
    },
  });
  const agent = { cwd: "/repo/work", workspaceId: "ws-1" };

  assert.equal(openWorkspaceFile("docs/plan.md", 12, agent, workspaceLayout), true);
  assert.equal(openWorkspaceFile("/tmp/deck.pptx", undefined, agent, workspaceLayout), true);
  assert.equal(openWorkspaceFile("~/notes.md", undefined, agent, workspaceLayout), true);
  assert.equal(openWorkspaceFile("../escape.md", undefined, agent, workspaceLayout), false);

  assert.deepEqual(opened, [
    { workspaceId: "ws-1", target: { panelId: "paseo/file", params: { path: "/repo/work/docs/plan.md", lineStart: 12 } } },
    { workspaceId: "ws-1", target: { panelId: "paseo/file", params: { path: "/tmp/deck.pptx" } } },
    { workspaceId: "ws-1", target: { panelId: "paseo/file", params: { path: "~/notes.md" } } },
  ]);
});

test("contributeDocumentPreview registers native DocumentFrame extensions per platform and excludes spreadsheets", (t) => {
  const originalLoad = Module._load;
  const docPreviewPath = require.resolve("../client/document-preview.tsx");

  function loadForOs(osName) {
    delete require.cache[docPreviewPath];
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === "react-native") return { Platform: { OS: osName }, Text: () => null, View: () => null };
      if (request === "@getpaseo/plugin/client") {
        return { PluginFileDeletedError: Error, useFileUrl: () => ({ status: "loading" }) };
      }
      if (request === "@getpaseo/plugin/client/ui") {
        return { DocumentFrame: () => null, Loading: () => null };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    return require(docPreviewPath);
  }

  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[docPreviewPath];
  });

  const iosPanels = [];
  const iosMod = loadForOs("ios");
  iosMod.contributeDocumentPreview({
    addFilePanel(panel) {
      iosPanels.push(panel);
      return () => {};
    },
  });
  assert.equal(iosPanels.length, 1);
  assert.equal(iosPanels[0].id, "document-preview");
  for (const ext of ["pdf", "pptx", "ppt", "key", "docx", "doc", "pages", "rtf"]) {
    assert.ok(iosPanels[0].files.extensions.includes(ext), `iOS should claim .${ext}`);
  }
  for (const ext of ["xlsx", "xls", "numbers"]) {
    assert.ok(!iosPanels[0].files.extensions.includes(ext), `iOS should not claim .${ext}`);
  }

  const webPanels = [];
  const webMod = loadForOs("web");
  webMod.contributeDocumentPreview({
    addFilePanel(panel) {
      webPanels.push(panel);
      return () => {};
    },
  });
  assert.equal(webPanels.length, 1);
  assert.deepEqual(webPanels[0].files.extensions, ["pdf"]);

  const androidPanels = [];
  const androidMod = loadForOs("android");
  androidMod.contributeDocumentPreview({
    addFilePanel(panel) {
      androidPanels.push(panel);
      return () => {};
    },
  });
  assert.equal(androidPanels.length, 0);
});
