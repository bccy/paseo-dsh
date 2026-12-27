require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { translateErrorRpc } = require("../shared/translate.ts");
const { splitErrorForTranslation } = require("../shared/error-translate.ts");
const { ThinkingTranslator } = require("../server/translate.ts");
const { assistantErrorNotice, notificationErrorNotice, timelineErrorNotice } = require("../client/error-timeline.ts");
const { setLocale, translateCommonToolError } = require("../client/locale.ts");

function makeTempDir(t, prefix = "paseo-error-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function translationFixture(context, fetchImpl) {
  const home = makeTempDir(context, "paseo-error-translate-");
  const profileDir = path.join(home, "profiles", "paseo");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "cordis.patch.yml"),
    [
      "providers:",
      "  mock:",
      "    api: openai-completions",
      "    apiKey: dummy",
      "    baseURL: https://example.test/v1",
      "    models:",
      "      - id: fast-model",
    ].join("\n"),
  );
  const cacheDir = path.join(home, "cache");
  return {
    dshHomeDir: home,
    profile: "paseo",
    cacheFile: path.join(cacheDir, "thinking.json"),
    toolLabelCacheFile: path.join(cacheDir, "labels.json"),
    commandSummaryCacheFile: path.join(cacheDir, "commands.json"),
    errorCacheFile: path.join(cacheDir, "errors.json"),
    allowPublicFallback: false,
    fetchImpl,
  };
}

function createReactStub() {
  let activeInst = null;
  const stub = {
    useState(init) {
      const inst = activeInst;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const prev = inst.states[idx];
        const value = typeof next === "function" ? next(prev) : next;
        inst.states[idx] = value;
        if (inst.autoRerender && !inst.unmounted && !Object.is(prev, value) && !inst.scheduled) {
          inst.scheduled = true;
          queueMicrotask(() => {
            inst.scheduled = false;
            if (!inst.unmounted) inst.render();
          });
        }
      };
      return [inst.states[idx], setState];
    },
    useMemo(fn, deps) {
      const inst = activeInst;
      const idx = inst.cursor++;
      const prev = inst.memos[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        const value = fn();
        inst.memos[idx] = { deps, value };
        return value;
      }
      return prev.value;
    },
    useEffect(fn, deps) {
      const inst = activeInst;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
      }
    },
  };
  function mount(renderFn, { autoRerender = false } = {}) {
    const inst = {
      cursor: 0,
      states: [],
      memos: [],
      effects: [],
      pendingEffects: [],
      lastResult: undefined,
      autoRerender,
      scheduled: false,
      unmounted: false,
      render: null,
    };
    const render = () => {
      if (inst.unmounted) return inst.lastResult;
      inst.cursor = 0;
      inst.pendingEffects = [];
      activeInst = inst;
      try {
        inst.lastResult = renderFn();
      } finally {
        activeInst = null;
      }
      for (const eff of inst.pendingEffects) {
        eff.prevCleanup?.();
        const cleanup = eff.fn();
        inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
      return inst.lastResult;
    };
    inst.render = render;
    const unmount = () => {
      inst.unmounted = true;
      for (const eff of inst.effects) eff?.cleanup?.();
      inst.effects = [];
    };
    render();
    return { render, unmount, current: () => inst.lastResult };
  }
  return { stub, mount };
}

function loadClientModule(context, moduleName, stub) {
  const originalLoad = Module._load;
  const modPath = require.resolve(moduleName);
  delete require.cache[modPath];
  Module._load = function patchedLoad(id, parent, isMain) {
    if (id === "react") return stub;
    return originalLoad.call(this, id, parent, isMain);
  };
  try {
    return require(modPath);
  } finally {
    Module._load = originalLoad;
  }
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("shared/translate.ts error.translate RPC enforces strict input/output", () => {
  assert.equal(translateErrorRpc.name, "error.translate");
  assert.deepEqual(translateErrorRpc.input.parse({ text: "Error: boom" }), {
    text: "Error: boom",
    target: "zh-CN",
  });
  assert.throws(() => translateErrorRpc.input.parse({ text: "" }));
  assert.throws(() => translateErrorRpc.input.parse({ text: "a".repeat(4001) }));
  assert.throws(() => translateErrorRpc.input.parse({ text: "Error: boom", extra: true }));
  assert.deepEqual(
    translateErrorRpc.output.parse({ translated: "错误", cached: false, provider: "dsh" }),
    { translated: "错误", cached: false, provider: "dsh" },
  );
});

test("ThinkingTranslator.translateError redacts secrets, placeholders paths, caches templates, and restores per call", async (context) => {
  const requests = [];
  const options = translationFixture(context, async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const user = body.messages[1].content;
    const tokens = [...new Set(user.match(/<(?:PATH|URL|UUID|HASH)_\d+>/g) ?? [])];
    const content =
      tokens.length > 0
        ? `无法读取 ${tokens.join(" 与 ")}：找不到目标（token=***）`
        : "操作失败，请检查权限（token=***）";
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  });
  const translator = new ThinkingTranslator(options);
  context.after(() => translator.dispose());

  const rawOne =
    'Error: cannot read "/home/yywl/private/one.txt": permission denied (token=abc123)';
  const rawTwo =
    'Error: cannot read "/home/yywl/other/two.txt": permission denied (token=xyz789)';
  const first = await translator.translateError(rawOne, "zh-CN");
  assert.equal(first.cached, false);
  assert.equal(first.provider, "dsh");
  assert.match(first.translated, /无法读取/);
  assert.ok(first.translated.includes("/home/yywl/private/one.txt"), "restores the first path");
  assert.ok(!first.translated.includes("/home/yywl/other/two.txt"));

  const requestText = JSON.stringify(requests[0]);
  assert.ok(!requestText.includes("/home/yywl/private/one.txt"), "real path never leaves the daemon");
  assert.ok(!requestText.includes("abc123"), "secret never leaves the daemon");
  assert.match(requests[0].messages[0].content, /英文报错翻译为简洁准确的简体中文/);
  assert.match(requests[0].messages[0].content, /<PATH_1>|占位符/);

  const second = await translator.translateError(rawTwo, "zh-CN");
  assert.equal(second.cached, true, "same template hits the error cache");
  assert.equal(second.provider, "cache");
  assert.ok(second.translated.includes("/home/yywl/other/two.txt"), "restores the second path");
  assert.ok(!second.translated.includes("/home/yywl/private/one.txt"));
  assert.equal(requests.length, 1, "second path reused the cached template");

  await translator.flushErrorCache();
  const cacheFile = options.errorCacheFile;
  assert.ok(fs.existsSync(cacheFile), "error cache persisted");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
  }
  const persisted = fs.readFileSync(cacheFile, "utf8");
  assert.ok(!persisted.includes("/home/yywl/private/one.txt"), "cache never stores real paths");
  assert.ok(!persisted.includes("abc123"), "cache never stores secrets");
});

test("ThinkingTranslator.translateError preserves stack tails and rejects invalid model output without caching", async (context) => {
  let calls = 0;
  let mode = "valid";
  const options = translationFixture(context, async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    const token = body.messages[1].content.match(/<(?:PATH|URL|UUID|HASH)_\d+>/)?.[0] ?? "";
    const content =
      mode === "valid"
        ? `无法访问 ${token}：发生异常`
        : mode === "missing-placeholder"
          ? "无法访问：发生异常"
          : `English only output ${token}`;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  });
  const translator = new ThinkingTranslator(options);
  context.after(() => translator.dispose());

  const raw =
    'Error: failed to read "/tmp/a/one.txt": broken pipe\n    at readFile (/tmp/app.js:10:2)\n    at main (/tmp/app.js:30:1)';
  const { head, tail } = splitErrorForTranslation(raw);
  assert.ok(tail.includes("at readFile"), "stack frames stay in the tail");
  const result = await translator.translateError(raw, "zh-CN");
  assert.ok(result.translated.includes("/tmp/a/one.txt"), "restores path in the head");
  assert.equal(
    result.translated,
    `无法访问 /tmp/a/one.txt：发生异常\n${tail}`,
    "head and stack tail stay separated by a newline",
  );
  assert.equal(calls, 1);
  assert.equal(result.translated.split("at main").length - 1, 1, "raw stack tail appears exactly once");

  // Missing placeholder fails closed and never enters the cache.
  mode = "missing-placeholder";
  const rawMissing =
    'Error: failed to open "/tmp/b/two.txt": disk full';
  await assert.rejects(() => translator.translateError(rawMissing, "zh-CN"), /Invalid translated error|placeholder/i);
  // Non-Chinese output fails closed too.
  mode = "english-only";
  await assert.rejects(
    () => translator.translateError('Error: failed to open "/tmp/c/three.txt": disk full', "zh-CN"),
    /Invalid translated error/,
  );
  assert.equal(calls, 3, "invalid outputs were not cached");
});

test("ThinkingTranslator.translateError isolates concurrent same-template requests and shares one model call", async (context) => {
  let calls = 0;
  const options = translationFixture(context, async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    const token = body.messages[1].content.match(/<(?:PATH|URL|UUID|HASH)_\d+>/)?.[0] ?? "";
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: `无法读取 ${token}：没有权限` } }],
    });
  });
  const translator = new ThinkingTranslator(options);
  context.after(() => translator.dispose());
  const rawA = 'Error: cannot read "/tmp/concurrent/a.txt": permission denied';
  const rawB = 'Error: cannot read "/tmp/concurrent/b.txt": permission denied';
  const [resultA, resultB] = await Promise.all([
    translator.translateError(rawA, "zh-CN"),
    translator.translateError(rawB, "zh-CN"),
  ]);
  assert.equal(calls, 1, "same template shares one upstream request");
  assert.ok(resultA.translated.includes("/tmp/concurrent/a.txt"));
  assert.ok(!resultA.translated.includes("/tmp/concurrent/b.txt"), "no cross-request path leak");
  assert.ok(resultB.translated.includes("/tmp/concurrent/b.txt"));
  assert.ok(!resultB.translated.includes("/tmp/concurrent/a.txt"), "no cross-request path leak");
});

test("ThinkingTranslator.translateError skips already-Chinese text and returns raw text", async (context) => {
  let calls = 0;
  const options = translationFixture(context, async () => {
    calls += 1;
    return Response.json({ choices: [{ message: { content: "不应调用" } }] });
  });
  const translator = new ThinkingTranslator(options);
  context.after(() => translator.dispose());
  const raw = "已经是中文的错误信息，不需要翻译。";
  const result = await translator.translateError(raw, "zh-CN");
  assert.equal(result.provider, "skip");
  assert.equal(result.translated, raw);
  assert.equal(calls, 0);
});

test("client error hook uses local rules synchronously and falls back to the fast model for unknown errors", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });

  const calls = [];
  const pending = Promise.withResolvers();
  context.after(
    mod.registerErrorTranslator(async ({ text }) => {
      calls.push(text);
      if (text.includes("frobnicator")) return pending.promise;
      return "未知组件发生了爆炸";
    }),
  );

  // Layer 1: known error renders synchronously with no RPC.
  let raw = "Command exited with code 3";
  let locale = "zh-CN";
  const hook = mount(() => mod.useErrorTranslation(raw, locale), { autoRerender: true });
  context.after(hook.unmount);
  assert.equal(hook.current().local?.short, "命令退出（状态码 3）");
  assert.equal(hook.current().remote, undefined);
  assert.equal(calls.length, 0);

  // Unknown English error: pending placeholder window, then remote translation.
  raw = "The frobnicator subsystem exploded unexpectedly";
  assert.equal(hook.render().local, undefined);
  await nextTurn();
  assert.equal(hook.current().pending, true);
  pending.resolve("frobnicator 子系统意外爆炸");
  await nextTurn();
  assert.equal(hook.current().remote, "frobnicator 子系统意外爆炸");
  assert.equal(hook.current().pending, false);
  assert.deepEqual(calls, [raw]);

  // Cache hit on a fresh mount makes no new RPC.
  const second = mount(() => mod.useErrorTranslation(raw, "zh-CN"), { autoRerender: true });
  context.after(second.unmount);
  assert.equal(second.current().remote, "frobnicator 子系统意外爆炸");
  assert.equal(calls.length, 1);

  // Partial local translation (complete=false with English tail) still asks the fast model.
  const partialRaw =
    "[System Error] API Error: 403 model claude-sonnet-5-5 is not one of the models ticked for Antigravity (local agy CLI) in magpie, so magpie doesn't send it there";
  raw = partialRaw;
  assert.equal(hook.render().local?.complete, false);
  await nextTurn();
  assert.equal(calls.length, 2, "partial local match requested a full translation");
  assert.equal(hook.current().remote, "未知组件发生了爆炸");

  // English mode: no local translation, no RPC.
  locale = "en";
  const before = calls.length;
  assert.equal(hook.render().local, undefined);
  assert.equal(hook.current().remote, undefined);
  await nextTurn();
  assert.equal(calls.length, before);
});

test("client error hook keeps pending true only inside the anti-flash window and falls back after failure cooldown", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });

  const stuck = Promise.withResolvers();
  const second = Promise.withResolvers();
  let calls = 0;
  context.after(
    mod.registerErrorTranslator(async () => {
      calls += 1;
      if (calls === 1) return stuck.promise;
      return second.promise;
    }),
  );
  context.mock.timers.enable({ apis: ["setTimeout"], now: 1_000 });
  let raw = "A unique exploding widget failure that no local rule knows";
  const hook = mount(() => mod.useErrorTranslation(raw, "zh-CN"), { autoRerender: true });
  context.after(hook.unmount);
  await nextTurn();
  assert.equal(hook.current().pending, true);
  context.mock.timers.tick(2_200);
  await nextTurn();
  assert.equal(hook.current().pending, false, "placeholder window ends after 2.2s");
  stuck.resolve(undefined);
  await nextTurn();
  assert.equal(hook.current().remote, undefined, "failed translation stays on raw fallback");

  // A different unique error still reaches the translator.
  raw = "Another unique exploding gadget failure that no local rule knows";
  hook.render();
  await nextTurn();
  assert.equal(hook.current().pending, true);
  second.resolve("第二次翻译成功");
  await nextTurn();
  assert.equal(hook.current().remote, "第二次翻译成功");
});

test("client error-timeline classification covers system errors, notifications and standalone English errors", () => {
  assert.deepEqual(assistantErrorNotice("[System Error] Provider connection closed", "streaming"), {
    level: "error",
    message: "[System Error] Provider connection closed",
    origin: "system",
  });
  assert.deepEqual(assistantErrorNotice("API Error: 502 bad gateway", "complete"), {
    level: "error",
    message: "API Error: 502 bad gateway",
    origin: "system",
  });
  assert.equal(assistantErrorNotice("API Error: 502 bad gateway", "streaming"), undefined);
  assert.equal(assistantErrorNotice("A normal English explanation of an error", "complete"), undefined);
  assert.equal(assistantErrorNotice("```\nError: boom\n```", "complete"), undefined);
  assert.equal(assistantErrorNotice("中文说明里的报错：出错", "complete"), undefined);
  assert.deepEqual(timelineErrorNotice("Compaction failed: boom"), {
    level: "error",
    message: "Compaction failed: boom",
    origin: "error",
  });
  assert.equal(notificationErrorNotice("warning", "撤回已生效")?.origin, undefined);
  assert.deepEqual(notificationErrorNotice("error", "切换预设失败"), {
    level: "error",
    message: "切换预设失败",
    origin: "notification",
  });
  assert.deepEqual(notificationErrorNotice("warning", "Combined user instructions use too many bytes"), {
    level: "warning",
    message: "Combined user instructions use too many bytes",
    origin: "notification",
  });
});

test("client requestErrorTranslation rejects skip echoes and truncated raw echoes", async (context) => {
  const { stub } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  context.after(mod.registerErrorTranslator(async ({ text }) => text));

  const short = "A brand new English error echo from a provider";
  assert.equal(await mod.requestErrorTranslation(short), undefined);
  assert.equal(mod.getCachedErrorTranslation(mod.errorCacheKey(short)), undefined);

  // Long text truncated before the RPC: a server `skip` returns the bounded raw
  // text, which must not be mistaken for a Chinese translation.
  const longWithChinesePath = `Error: cannot read "/home/用户/very/long/path/${"a".repeat(4100)}": not found`;
  assert.equal(await mod.requestErrorTranslation(longWithChinesePath), undefined);
  assert.equal(
    mod.getCachedErrorTranslation(mod.errorCacheKey(longWithChinesePath)),
    undefined,
  );
});

test("translateCommonToolError now covers cross-provider errors while keeping legacy strings", () => {
  try {
    setLocale("zh-CN");
    assert.equal(translateCommonToolError("Exit code 1", "zh-CN"), "命令退出（状态码 1）");
    assert.equal(translateCommonToolError("Tool call failed", "zh-CN"), "工具调用失败");
    const agy = translateCommonToolError(
      "failed to access file: stat /home/yywl/magpie/config.json: no such file or directory",
      "zh-CN",
    );
    assert.match(agy, /无法访问文件/);
    assert.ok(agy.includes("/home/yywl/magpie/config.json"));
    const dsh = translateCommonToolError(
      'Error: cannot read "/home/yywl/apps/paseo-dsh/new-file.txt": not found',
      "zh-CN",
    );
    assert.match(dsh, /无法读取/);
    assert.equal(translateCommonToolError("Something entirely unknown", "en"), undefined);
  } finally {
    setLocale(undefined);
  }
});

test("client hook shows the placeholder from the first frame and never restarts its window", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const slow = "A slow unrecognized demo subsystem failure";
  const fast = "A quick unrecognized demo gadget failure";
  context.after(
    mod.registerErrorTranslator(({ text }) => (text === fast ? Promise.resolve("另一条译文") : new Promise(() => {}))),
  );

  const frames = [];
  const hook = mount(() => {
    const state = mod.useErrorTranslation(slow, "zh-CN");
    frames.push(state.pending);
    return state;
  }, { autoRerender: true });
  context.after(hook.unmount);
  assert.equal(frames[0], true, "no English flash before the effect runs");
  await nextTurn();
  context.mock.timers.tick(2_200);
  await nextTurn();
  assert.equal(hook.current().pending, false);

  await mod.requestErrorTranslation(fast);
  await nextTurn();
  assert.equal(hook.current().pending, false, "another row settling must not bring the placeholder back");
});

test("client keeps stack frames and over-limit text when translating", async (context) => {
  const { stub } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  const sent = [];
  context.after(
    mod.registerErrorTranslator(async ({ text }) => {
      sent.push(text);
      return "演示模块加载失败";
    }),
  );

  const long = `The demo module failed to load\n${"more detail about the demo failure\n".repeat(200)}LAST LINE`;
  const translated = await mod.requestErrorTranslation(long);
  assert.ok(sent[0].length <= 3_900);
  assert.ok(translated.startsWith("演示模块加载失败\n"));
  assert.ok(translated.endsWith("LAST LINE"), "the part over the RPC limit is appended verbatim");

  const stack = "The demo worker crashed unexpectedly\n    at run (/tmp/demo/worker.js:1:1)";
  assert.equal(await mod.requestErrorTranslation(stack), "演示模块加载失败\n    at run (/tmp/demo/worker.js:1:1)");
  assert.equal(sent[1], "The demo worker crashed unexpectedly");
});

test("client hook sends nothing for stack-only errors or a Chinese head over an English stack", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  let calls = 0;
  context.after(mod.registerErrorTranslator(async () => { calls += 1; return "译文"; }));

  for (const raw of [
    'Traceback (most recent call last):\n  File "/tmp/demo/main.py", line 10, in <module>\n    run_worker()',
    "数据库连接超时\n    at open (/tmp/demo/db.js:1:1)\n    at run (/tmp/demo/app.js:2:2)",
  ]) {
    const frames = [];
    const hook = mount(() => {
      const state = mod.useErrorTranslation(raw, "zh-CN");
      frames.push(state.pending);
      return state;
    }, { autoRerender: true });
    context.after(hook.unmount);
    await nextTurn();
    assert.ok(!frames.includes(true), "no placeholder when there is nothing to translate");
  }
  assert.equal(calls, 0);
});

test("client hook keeps the raw text after falling back, even once the cooldown expires", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const old = "An unrecognized demo widget failure happened";
  context.after(
    mod.registerErrorTranslator(async ({ text }) => (text === old ? "not chinese" : "另一条译文")),
  );
  const frames = [];
  const hook = mount(() => {
    const state = mod.useErrorTranslation(old, "zh-CN");
    frames.push(state.pending);
    return state;
  }, { autoRerender: true });
  context.after(hook.unmount);
  await nextTurn();
  await nextTurn();
  context.mock.timers.tick(61_000);
  const seen = frames.length;
  await mod.requestErrorTranslation("A second unrecognized demo gadget failure");
  await nextTurn();
  await nextTurn();
  assert.ok(!frames.slice(seen).includes(true), "a quiet retry must not cover the raw text again");
});

test("client splits an over-limit line at a word and never inside a surrogate pair", async (context) => {
  const { stub } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  const sent = [];
  context.after(mod.registerErrorTranslator(async ({ text }) => { sent.push(text); return "演示失败"; }));

  await mod.requestErrorTranslation(`demo failure ${"y".repeat(3_886)}🔥 tail`);
  await mod.requestErrorTranslation(`demo failure happened ${"word ".repeat(900)}`);
  for (const text of sent) {
    const last = text.charCodeAt(text.length - 1);
    assert.ok(text.length <= 3_900 && !(last >= 0xd800 && last <= 0xdbff), "no dangling surrogate");
  }
  assert.ok(sent[1].endsWith("word"), "cut between words");
});

test("client hook keeps a shown translation when the cache evicts it", async (context) => {
  const { stub, mount } = createReactStub();
  const mod = loadClientModule(context, "../client/error-translate.ts", stub);
  context.after(() => {
    delete require.cache[require.resolve("../client/error-translate.ts")];
  });
  context.after(mod.registerErrorTranslator(async () => "演示译文"));
  const old = "An unrecognized demo widget failure happened";
  const frames = [];
  const hook = mount(() => {
    const state = mod.useErrorTranslation(old, "zh-CN");
    frames.push(state.remote);
    return state;
  }, { autoRerender: true });
  context.after(hook.unmount);
  await nextTurn();
  await nextTurn();
  assert.equal(hook.current().remote, "演示译文");
  const shown = frames.length;
  for (let i = 0; i <= 400; i += 1) await mod.requestErrorTranslation(`Filler demo failure number ${i} happened`);
  await nextTurn();
  assert.ok(frames.length > shown, "the row re-rendered after the eviction");
  assert.ok(frames.slice(shown).every((remote) => remote === "演示译文"), "never back to the raw text");
});
