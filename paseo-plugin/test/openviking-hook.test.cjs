"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

require("./register-typescript.cjs");

const HOOK_MODULE_PATH = path.resolve(__dirname, "../lib/openviking-hook.mjs");
const BRIDGE_SESSION_HEADERS_PATH = path.resolve(__dirname, "../../dsh-bridge/lib/session-headers.js");
const {
  syncAntigravityOpenVikingHook,
  buildOpenVikingHooksEntry,
  bundledOpenVikingHookSource,
  bundledOpenVikingPolicyJson,
} = require("../server/antigravity/openviking-hook.ts");

function fmtPaseo(kind, id, text, extra = "") {
  return `${text}\n\n<paseo-message kind="${kind}" message-id="${id}"${extra} length="${text.length}"/>`;
}

test("OpenViking hook commands preserve literal POSIX filenames and event arguments", { skip: process.platform === "win32" }, (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-shell-"));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "hookX.mjs"), "process.exit(3)");
  for (const name of ["hook?.mjs", "hook\\name.mjs", "hook*.mjs", "hook[X].mjs", "a 'quote' $HOME.mjs"]) {
    const script = path.join(dir, name);
    fs.writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(1)))");
    for (const [event, commands] of Object.entries(buildOpenVikingHooksEntry(script))) {
      const output = execSync(commands[0].command, { shell: "/bin/sh", encoding: "utf8" });
      assert.deepEqual(JSON.parse(output), [script, event]);
    }
  }
});

test("OpenViking hook Windows command keeps backslashes and quotes spaces", () => {
  const script = String.raw`C:\Fake Home\app\hook.mjs`;
  assert.equal(buildOpenVikingHooksEntry(script, "win32").Stop[0].command, `node "${script}" Stop`);
});

test("openviking-hook: resolveRealHome ignores Paseo profile-isolated HOME", async () => {
  const hook = await import(pathToFileURL(HOOK_MODULE_PATH).href);
  const fakeProfileHome = path.join(
    os.tmpdir(),
    "user-a",
    ".paseo",
    "plugin-data",
    "dsh-paseo",
    "antigravity",
    "profiles",
    "afbd62f31",
    "home",
  );
  assert.equal(hook.isProfileHomePath(fakeProfileHome), true);

  const realRoot = path.join(os.tmpdir(), "user-a");
  const resolved = hook.resolveRealHome({
    env: {},
    scriptPath: path.join(os.tmpdir(), "unrelated-dir", "hook.mjs"),
    homeDir: fakeProfileHome,
    passwdHome: realRoot,
  });
  assert.equal(resolved, path.resolve(realRoot));

  const explicit = hook.resolveRealHome({
    env: { OPENVIKING_REAL_HOME: realRoot },
    homeDir: fakeProfileHome,
    passwdHome: fakeProfileHome,
  });
  assert.equal(explicit, path.resolve(realRoot));
});

test("openviking-hook: Paseo UTF-16 framing handles emoji, mixed batches, closed events, and legacy envelopes", async () => {
  const hook = await import(pathToFileURL(HOOK_MODULE_PATH).href);
  const policy = hook.DEFAULT_POLICY;

  // 1. Notification with emoji -> pure_machine
  const notifEmoji = fmtPaseo(
    "agent-notification",
    "n1",
    "Agent 12345678-1234-1234-1234-1234567890ab (🎉 搞定) finished.\n\n<agent-response>\nOK 🎉\n</agent-response>",
    ' source-agent-id="12345678" event="finished"',
  );
  assert.equal(hook.classifyAndCleanInput(notifEmoji, policy).kind, "pure_machine");

  // 2. Notification with closed event -> pure_machine
  const notifClosed = fmtPaseo(
    "agent-notification",
    "n2",
    "Agent 12345678-1234-1234-1234-1234567890ab closed.",
    ' source-agent-id="12345678" event="closed"',
  );
  assert.equal(hook.classifyAndCleanInput(notifClosed, policy).kind, "pure_machine");

  // 3. Mixed batch (notification first + human second, both with emoji) -> keep human ONLY
  const mix1 = `${notifEmoji}\n\n${fmtPaseo("user-message", "u1", "🙏 帮我查 PVE 备份 🎉")}`;
  const r1 = hook.classifyAndCleanInput(mix1, policy);
  assert.equal(r1.kind, "human");
  assert.equal(r1.text, "🙏 帮我查 PVE 备份 🎉");

  // 4. Mixed batch (human first + notification second) -> keep human ONLY
  const mix2 = `${fmtPaseo("user-message", "u2", "看下 Magpie 路由")}\n\n${notifClosed}`;
  const r2 = hook.classifyAndCleanInput(mix2, policy);
  assert.equal(r2.kind, "human");
  assert.equal(r2.text, "看下 Magpie 路由");

  // 5. Human quoting <paseo-message/> inside a user-message -> tag preserved verbatim
  const quoteBody = '看这个 <paseo-message kind="agent-notification"/> 为什么触发？';
  const r3 = hook.classifyAndCleanInput(fmtPaseo("user-message", "u3", quoteBody), policy);
  assert.equal(r3.kind, "human");
  assert.equal(r3.text, quoteBody);

  // 6. Legacy <paseo-system> envelopes + delegated agent-message & process reminder filtering
  const legNotif =
    '<paseo-system version="1" kind="agent-notification" message-id="m1" source-agent-id="a1" event="finished">\nAgent a1 finished.\n</paseo-system>';
  assert.equal(hook.classifyAndCleanInput(legNotif, policy).kind, "pure_machine");
  const legMix = `${legNotif}\n\n<paseo-system version="1" kind="user-message" message-id="m2">\n帮我查 NAS\n</paseo-system>`;
  const r4 = hook.classifyAndCleanInput(legMix, policy);
  assert.equal(r4.kind, "human");
  assert.equal(r4.text, "帮我查 NAS");

  // 6b. Delegated Paseo agent-message (including leading space in body), embedded reminders, and subagent env
  const agentMsg = fmtPaseo("agent-message", "am1", "你是独立只读审查人，请检查代码契约。");
  assert.equal(hook.classifyAndCleanInput(agentMsg, policy).kind, "pure_machine");
  const leadingSpaceAgent = fmtPaseo("agent-message", "am2", " 你是带前导空格的委派任务");
  assert.equal(hook.classifyAndCleanInput(leadingSpaceAgent, policy).kind, "pure_machine");
  const mixAgentAndHuman = `${agentMsg}\n\n${fmtPaseo("user-message", "u4", "先查下日志")}`;
  assert.deepEqual(hook.classifyAndCleanInput(mixAgentAndHuman, policy), { kind: "human", text: "先查下日志" });
  const userWithEmbeddedReminder = fmtPaseo(
    "user-message",
    "u5",
    "<system-reminder>internal</system-reminder>\n（过程纪律提醒）你已连续 10 轮只调用工具，请同步进展。\n请顺便看下端口",
  );
  assert.deepEqual(hook.classifyAndCleanInput(userWithEmbeddedReminder, policy), { kind: "human", text: "请顺便看下端口" });
  assert.equal(hook.classifyAndCleanInput("（过程纪律提醒）你已连续 10 轮只调用工具，请同步进展。", policy).kind, "pure_machine");
  const real3LineNudge = "【进度提醒续 · 来自 Harness 的自动提醒，不是用户的新指令】\r\n你刚才只写了进度汇报，当前任务还没有完成，这一轮不会因为这次汇报而结束。\r\n请继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停下来等用户确认。";
  assert.equal(hook.classifyAndCleanInput(real3LineNudge, policy).kind, "pure_machine");
  assert.deepEqual(hook.classifyAndCleanInput(`${real3LineNudge}\n顺便看下磁盘空间`, policy), { kind: "human", text: "顺便看下磁盘空间" });
  const wrappedLeadingSpaceAgent = `<USER_REQUEST>\n${leadingSpaceAgent}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  assert.equal(hook.classifyAndCleanInput(hook.extractTranscriptUserContent(wrappedLeadingSpaceAgent), policy).kind, "pure_machine");
  assert.equal(hook.isDelegatedSubagentEnv({ ANTIGRAVITY_CONVERSATION_ID: "sub-1", ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-1" }), true);
  assert.equal(hook.isDelegatedSubagentEnv({ ANTIGRAVITY_CONVERSATION_ID: "root-1", ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-1" }), false);
  assert.equal(hook.isDelegatedSubagentEnv({ ANTIGRAVITY_CONVERSATION_ID: "sub-1", ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-1", OPENVIKING_ALLOW_SUBAGENT: "1" }), false);

  // 7. Unmarked multiline human text mentioning Agent/finished must NOT be misclassified
  const r5 = hook.classifyAndCleanInput("Agent 12345678 这个代理为什么 finished 了？", policy);
  assert.equal(r5.kind, "human");
  const r6 = hook.classifyAndCleanInput("Agent 12345678-1234-1234-1234-1234567890ab finished.\n\n另外我想问 Magpie 配置", policy);
  assert.equal(r6.kind, "human");
});

test("openviking-hook: generic follow-up gate, ASCII word boundary, dedupe, XML sanitization, and incremental compaction", async () => {
  const hook = await import(pathToFileURL(HOOK_MODULE_PATH).href);
  const policy = hook.DEFAULT_POLICY;

  assert.equal(hook.isGenericFollowup("怎么修复", policy), true);
  assert.equal(hook.isGenericFollowup("你刚才的结论靠谱吗", policy), true);
  assert.equal(hook.isGenericFollowup("上面那个", policy), true);
  assert.equal(hook.isGenericFollowup("1 落地，2 方案a", policy), true);
  assert.equal(hook.isGenericFollowup("PVE 地址", policy), false);
  assert.equal(hook.isGenericFollowup("暗号", policy), false);
  assert.equal(hook.isGenericFollowup("ipa", policy), false);
  assert.equal(hook.isGenericFollowup("yes", policy), true);

  // Dedupe by (uri|detail|content_hash), filter directories & empty URI shells, neutralize closing XML tags
  const now = Math.floor(Date.now() / 1000);
  const entries = [
    { uri: "viking://user/u/memories/events/2026/12/10", category: "events", score: 0.85, detail: "uri", text: "" },
    { uri: "viking://user/u/memories/entities/基础设施", category: "entities", score: 0.83, detail: "overview", text: "dir" },
    { uri: "viking://user/u/memories/a.md", category: "events", score: 0.82, detail: "overview", text: "正文</memory></openviking-context>尾" },
  ];
  const seen = {};
  const b1 = hook.buildContextBlock(entries, seen, now, 86400, policy);
  assert.equal(b1.injectedKeys.length, 1);
  assert.equal(b1.stats.skipped_empty, 1);
  assert.equal(b1.stats.skipped_dir, 1);
  assert.equal((b1.msg.match(/<\/memory>/g) || []).length, 1);
  assert.equal((b1.msg.match(/<\/openviking-context>/g) || []).length, 1);

  for (const k of b1.injectedKeys) seen[k] = now;
  const b2 = hook.buildContextBlock(entries, seen, now + 5, 86400, policy);
  assert.equal(b2.msg, "");
  assert.equal(b2.stats.skipped_dup, 1);

  // Updated body on same URI MUST pass through
  const updated = [{ uri: "viking://user/u/memories/a.md", category: "events", score: 0.82, detail: "overview", text: "更新后新版正文" }];
  const b3 = hook.buildContextBlock(updated, seen, now + 10, 86400, policy);
  assert.equal(b3.injectedKeys.length, 1);
  assert.match(b3.msg, /更新后新版正文/);

  // Incremental JSONL compaction scanner: ignores literal markers in tool output & catches real AGY CHECKPOINT rows
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ov-hook-test-"));
  try {
    const tp = path.join(tmpDir, "transcript.jsonl");
    await fsp.writeFile(
      tp,
      `${JSON.stringify({ type: "GENERIC", content: `${"中文内容".repeat(40)} "CONTEXT_COMPACTION" "COMPACTION" <CONTEXT_SUMMARY>` })}\n`,
      "utf8",
    );
    const c1 = hook.detectCompactionState(tp, {});
    assert.equal(c1.meta.count, 0);
    await fsp.appendFile(
      tp,
      `${JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", content: "# Resuming from a compaction\n\nsummary" })}\n`,
      "utf8",
    );
    const c2 = hook.detectCompactionState(tp, c1.meta);
    assert.equal(c2.meta.count, 1);
    assert.notEqual(c2.sig, c1.sig);
    await fsp.appendFile(tp, '{"type":"CONTEXT_COMPACTION","content":"<CONTEXT_SUMMARY>ok</CONTEXT_SUMMARY>"}\n', "utf8");
    const c3 = hook.detectCompactionState(tp, c2.meta);
    assert.equal(c3.meta.count, 2);
    assert.notEqual(c3.sig, c2.sig);
    const c4 = hook.detectCompactionState(tp, c3.meta);
    assert.equal(c4.sig, c3.sig);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("syncAntigravityOpenVikingHook: opt-in only when ovcli.conf exists, idempotent, preserves other hooks & custom policy", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ov-sync-test-"));
  try {
    const fakeHome = path.join(tmpDir, "home");
    const fakeGemini = path.join(fakeHome, ".gemini");
    await fsp.mkdir(fakeHome, { recursive: true });

    // 1. Without ovcli.conf -> zero writes, skipped cleanly
    const r0 = await syncAntigravityOpenVikingHook({
      realHome: fakeHome,
      realGemini: fakeGemini,
      env: {},
    });
    assert.equal(r0.status, "skipped");
    assert.equal(r0.reason, "no_ovcli_conf");
    assert.equal(fs.existsSync(fakeGemini), false);

    // 2. Create ovcli.conf + existing hooks.json with unrelated hook group
    await fsp.mkdir(path.join(fakeHome, ".openviking"), { recursive: true });
    await fsp.writeFile(path.join(fakeHome, ".openviking", "ovcli.conf"), '{"url":"http://127.0.0.1:1933","api_key":"k"}\n');
    await fsp.mkdir(path.join(fakeGemini, "config"), { recursive: true });
    await fsp.writeFile(
      path.join(fakeGemini, "config", "hooks.json"),
      JSON.stringify({ "orca-status": { Stop: [{ type: "command", command: "echo ok", timeout: 5 }] } }, null, 2),
    );

    const r1 = await syncAntigravityOpenVikingHook({
      realHome: fakeHome,
      realGemini: fakeGemini,
      env: {},
    });
    assert.equal(r1.status, "synced");
    assert.equal(r1.scriptUpdated, true);
    assert.equal(r1.policyCreated, true);
    assert.equal(r1.hooksUpdated, true);

    const hooksDoc = JSON.parse(await fsp.readFile(path.join(fakeGemini, "config", "hooks.json"), "utf8"));
    assert.ok(hooksDoc["orca-status"], "unrelated hook group must be preserved");
    assert.deepEqual(
      hooksDoc["openviking-memory"],
      buildOpenVikingHooksEntry(path.join(fakeGemini, "config", "scripts", "openviking-hook.mjs")),
    );

    // 3. Second call is idempotent & preserves custom policy edits
    const customPolicyPath = path.join(fakeGemini, "config", "openviking-recall-policy.json");
    await fsp.writeFile(customPolicyPath, '{"version":1,"recall":{"limit":3}}\n');
    const r2 = await syncAntigravityOpenVikingHook({
      realHome: fakeHome,
      realGemini: fakeGemini,
      env: {},
    });
    assert.equal(r2.status, "up-to-date");
    assert.equal(r2.scriptUpdated, false);
    assert.equal(r2.policyCreated, false);
    assert.equal(r2.hooksUpdated, false);
    assert.equal(await fsp.readFile(customPolicyPath, "utf8"), '{"version":1,"recall":{"limit":3}}\n');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("dsh-bridge registerSessionHeader: forwards real DSH sessionId as X-Session-Id without clobbering explicit headers", async () => {
  const { registerSessionHeader } = await import(pathToFileURL(BRIDGE_SESSION_HEADERS_PATH).href);
  let listener = null;
  const fakeCtx = {
    on(event, fn) {
      assert.equal(event, "llm-pi-ai/request-headers");
      listener = fn;
      return () => {};
    },
  };
  registerSessionHeader(fakeCtx);
  assert.equal(typeof listener, "function");

  // 1. Normal native session -> injects x-session-id
  const h1 = new Headers();
  const out1 = listener({ provider: "magpie", model: "deepseek-flash", sessionId: "0f3a6589-9109-4a80-83f8-9b0c85ace806" }, h1, () => h1);
  assert.equal(out1.get("x-session-id"), "0f3a6589-9109-4a80-83f8-9b0c85ace806");

  // 2. Placeholder prewarm id -> NOT forwarded
  const h2 = new Headers();
  listener({ sessionId: "__paseo_shared_process__" }, h2, () => h2);
  assert.equal(h2.has("x-session-id"), false);

  // 3. Explicit header already set -> respected, NOT overwritten
  const h3 = new Headers({ "X-Session-Id": "custom-session-123" });
  listener({ sessionId: "0f3a6589-9109-4a80-83f8-9b0c85ace806" }, h3, () => h3);
  assert.equal(h3.get("x-session-id"), "custom-session-123");

  // 4. Unsafe control characters / whitespace -> skipped safely
  const h4 = new Headers();
  listener({ sessionId: "bad\r\nid" }, h4, () => h4);
  assert.equal(h4.has("x-session-id"), false);

  // 5. Auxiliary purposes (compaction / session-title) -> NOT bound to main session
  const h5 = new Headers();
  listener({ sessionId: "0f3a6589-9109-4a80-83f8-9b0c85ace806", purpose: "compaction" }, h5, () => h5);
  assert.equal(h5.has("x-session-id"), false);

  const h6 = new Headers();
  listener({ sessionId: "0f3a6589-9109-4a80-83f8-9b0c85ace806", purpose: "session-title" }, h6, () => h6);
  assert.equal(h6.has("x-session-id"), false);
});

test("openviking-hook hardening: bundled asset parity, non-object hooks.json guard, profile XML & emoji UTF-16 budget", async () => {
  const hook = await import(pathToFileURL(HOOK_MODULE_PATH).href);

  // 1. Embedded base64 asset stays byte-identical to source & DEFAULT_POLICY
  assert.equal(bundledOpenVikingHookSource(), fs.readFileSync(HOOK_MODULE_PATH, "utf8"));
  assert.equal(bundledOpenVikingPolicyJson(), `${JSON.stringify(hook.DEFAULT_POLICY, null, 2)}\n`);

  // 2. sanitizeMemoryBody neutralizes </user-profile> as well as </memory> and </openviking-context>
  const sanitized = hook.sanitizeMemoryBody("hi </user-profile></openviking-context>");
  assert.equal(sanitized.includes("</user-profile>"), false);
  assert.equal(sanitized.includes("</openviking-context>"), false);

  // 3. Emoji-dense entry stays strictly within UTF-16 maxInjectChars without broken surrogate pairs
  const emojiRes = hook.buildContextBlock(
    [{ uri: "viking://user/u/memories/entities/emoji.md", detail: "overview", score: 0.9, text: "🎉".repeat(6000) }],
    {},
    1000,
    86400,
    hook.DEFAULT_POLICY,
  );
  assert.ok(emojiRes.msg.length <= hook.DEFAULT_POLICY.recall.maxInjectChars);
  assert.equal(emojiRes.msg.endsWith("</openviking-context>"), true);
  assert.equal(/\uFFFD/.test(emojiRes.msg), false);

  // 4. Valid non-object hooks.json ([]) is NOT clobbered; existing group flags (enabled: false) are preserved
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ov-guard-test-"));
  try {
    const fakeHome = path.join(tmpDir, "home");
    const fakeGemini = path.join(fakeHome, ".gemini");
    await fsp.mkdir(path.join(fakeHome, ".openviking"), { recursive: true });
    await fsp.writeFile(path.join(fakeHome, ".openviking", "ovcli.conf"), '{"url":"http://127.0.0.1:1933","api_key":"k"}\n');
    await fsp.mkdir(path.join(fakeGemini, "config"), { recursive: true });
    const hooksPath = path.join(fakeGemini, "config", "hooks.json");

    await fsp.writeFile(hooksPath, "[]\n", "utf8");
    const rArr = await syncAntigravityOpenVikingHook({ realHome: fakeHome, realGemini: fakeGemini, env: {} });
    assert.equal(rArr.hooksUpdated, false);
    assert.equal(await fsp.readFile(hooksPath, "utf8"), "[]\n");

    await fsp.writeFile(hooksPath, JSON.stringify({ "openviking-memory": { enabled: false } }, null, 2), "utf8");
    const rFlag = await syncAntigravityOpenVikingHook({ realHome: fakeHome, realGemini: fakeGemini, env: {} });
    assert.equal(rFlag.hooksUpdated, true);
    const merged = JSON.parse(await fsp.readFile(hooksPath, "utf8"));
    assert.equal(merged["openviking-memory"].enabled, false);
    assert.ok(Array.isArray(merged["openviking-memory"].PreInvocation));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R4 regression: oversized escaped Unicode CONTEXT_SUMMARY across 64KiB chunk boundary & incremental >16MiB turn cache", async () => {
  const hook = await import(pathToFileURL(HOOK_MODULE_PATH).href);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ov-r4-hook-"));
  try {
    // 1. P2-D: >512KiB SYSTEM_MESSAGE with \u003cCONTEXT_SUMMARY\u003e split right across 64KiB chunk boundary
    const tf1 = path.join(tmpDir, "escaped-compaction.jsonl");
    const prefix = '{"type":"SYSTEM_MESSAGE","source":"SYSTEM","content":"';
    const padLen = 65536 - prefix.length - 3; // splits \u003c across the 65536-byte boundary
    const line = prefix + "x".repeat(padLen) + "\\u003cCONTEXT_SUMMARY\\u003e" + "y".repeat(600 * 1024) + '"}\n';
    fs.writeFileSync(tf1, line);
    const comp = hook.detectCompactionState(tf1, {});
    assert.equal(comp.meta.count, 1);

    // 2. P2-B: cachedTurn uses incremental delta scan and NEVER reuses old offset across >16MiB gap
    const tf2 = path.join(tmpDir, "turn-cache.jsonl");
    const uLine = JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\n重复问题\n</USER_REQUEST>" }) + "\n";
    fs.writeFileSync(tf2, uLine + JSON.stringify({ type: "GENERIC", content: "small" }) + "\n");
    const first = hook.readLatestUserTurn(tf2, "重复问题", null);
    assert.equal(first?.start, 0);
    assert.ok(first?.verifiedEnd > 0);

    // Append small tool row -> incremental cache hit preserves start=0 and advances verifiedEnd
    fs.appendFileSync(tf2, JSON.stringify({ type: "GENERIC", content: "more" }) + "\n");
    const second = hook.readLatestUserTurn(tf2, "重复问题", first);
    assert.equal(second?.start, 0);
    assert.equal(second?.key, first.key);
    assert.ok(second.verifiedEnd > first.verifiedEnd);

    // Append a NEW identical USER_INPUT followed by >16.5MiB padding so new USER_INPUT falls beyond 16MiB window
    fs.appendFileSync(tf2, uLine);
    const bigLine = JSON.stringify({ type: "GENERIC", content: "z".repeat(1024 * 1024) }) + "\n";
    for (let i = 0; i < 17; i++) fs.appendFileSync(tf2, bigLine);
    const third = hook.readLatestUserTurn(tf2, "重复问题", second);
    assert.equal(third, null);

    // 3. P2-3: Exact 65536-byte / 131072-byte delta alignment & trailing partial USER_INPUT completion
    for (const targetDelta of [65535, 65536, 65537, 131072]) {
      const tfAlign = path.join(tmpDir, `align-${targetDelta}.jsonl`);
      fs.writeFileSync(tfAlign, uLine);
      const t0 = hook.readLatestUserTurn(tfAlign, "重复问题", null);
      assert.equal(t0?.start, 0);
      const newU = uLine;
      const padNeed = targetDelta - Buffer.byteLength(newU);
      const padPrefix = '{"type":"GENERIC","content":"';
      const padSuffix = '"}\n';
      const filler = "a".repeat(padNeed - padPrefix.length - padSuffix.length);
      fs.appendFileSync(tfAlign, newU + padPrefix + filler + padSuffix);
      assert.equal(fs.statSync(tfAlign).size - t0.verifiedEnd, targetDelta);
      const t1 = hook.readLatestUserTurn(tfAlign, "重复问题", t0);
      assert.equal(t1?.start, t0.verifiedEnd, `exact delta=${targetDelta} must locate new USER_INPUT`);
      assert.notEqual(t1?.key, t0.key);
    }

    // Trailing partial line before completion must not hide newly completed USER_INPUT
    const tfPartial = path.join(tmpDir, "partial-end.jsonl");
    const halfA = uLine.slice(0, 20);
    const halfB = uLine.slice(20);
    fs.writeFileSync(tfPartial, uLine + halfA);
    const p0 = hook.readLatestUserTurn(tfPartial, "重复问题", null);
    assert.equal(p0?.start, 0);
    assert.equal(p0?.verifiedEnd, Buffer.byteLength(uLine));
    fs.appendFileSync(tfPartial, halfB);
    const p1 = hook.readLatestUserTurn(tfPartial, "重复问题", p0);
    assert.equal(p1?.start, Buffer.byteLength(uLine));
    assert.notEqual(p1?.key, p0.key);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
