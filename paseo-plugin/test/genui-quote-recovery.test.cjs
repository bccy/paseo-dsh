require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  compile,
  compileStreaming,
  evaluate,
  initialState,
  repairMalformedObjectKeyQuotes,
  summarizeDisplayDiagnostics,
} = require("../shared/genui/core/index.ts");
const { specProblems } = require("../shared/genui/fallback.ts");

test("recovers multi-item Findings specs with extra leading quote on object keys (c6cc9423 regression)", async () => {
  const twoItems =
    'Findings([{severity:"medium",title:"P2-01 · 兼容旧服务端",file:"a.tsx",line:318,detail:"说明 A",fix:"修复 A"},{"severity:"low",title:"P3-01 · 弹窗刷新完成通知存在乱序遗漏",file:"b.tsx",line:314,detail:"说明 B",fix:"修复 B"}],title:"账号刷新 · 2 项")';

  const compiled = compile(twoItems);
  assert.notEqual(compiled.program, null);
  assert.deepEqual(compiled.diagnostics, []);

  const evaluated = evaluate(compiled.program, initialState(compiled.program));
  assert.deepEqual(evaluated.diagnostics, []);
  assert.equal(evaluated.roots.length, 1);
  assert.equal(evaluated.roots[0].type, "Findings");
  assert.equal(evaluated.roots[0].props.title, "账号刷新 · 2 项");
  assert.equal(evaluated.roots[0].props.items.length, 2);
  assert.equal(evaluated.roots[0].props.items[1].severity, "low");
  assert.equal(evaluated.roots[0].props.items[1].title, "P3-01 · 弹窗刷新完成通知存在乱序遗漏");

  // 10-item array where items #2..#10 all have `{"severity:"...`
  const entries = [
    '{severity:"medium",title:"P2-03 · 第一项",file:"f0.ts",line:1,detail:"正常项",fix:"修复 0"}',
  ];
  for (let i = 1; i < 10; i++) {
    entries.push(
      `{"severity:"${i < 7 ? "medium" : "low"}",title:"第 ${i + 1} 项 · 中文标题",file:"f${i}.ts",line:${100 + i},detail:"详情 ${i}",fix:"修复 ${i}"}`,
    );
  }
  const tenItems = `Findings([${entries.join(",")}],title:"未提交改动 · 10 项")`;

  const compiledTen = compile(tenItems);
  assert.notEqual(compiledTen.program, null);
  assert.deepEqual(compiledTen.diagnostics, []);
  const evalTen = evaluate(compiledTen.program, initialState(compiledTen.program));
  assert.equal(evalTen.roots[0].props.items.length, 10);
  assert.equal(evalTen.roots[0].props.items[9].severity, "low");
  assert.equal(evalTen.roots[0].props.items[9].title, "第 10 项 · 中文标题");

  // Streaming & server fallback (`specProblems`) share the same recovery.
  const streamed = compileStreaming(tenItems);
  assert.equal(streamed.complete, true);
  assert.notEqual(streamed.program, null);

  const check = await specProblems(tenItems, async () => ({ ok: false, error: "unused" }));
  assert.deepEqual(check.problems, []);
  assert.equal(check.roots?.length, 1);
});

test("recovers symmetric key-quote typos: single quotes, trailing quote, spaced colon, and later keys", () => {
  const cases = [
    "Findings([{'severity:'low',title:'单引号键'}])",
    'Findings([{severity:"medium","title:"后续字段多了前引号"}])',
    'Findings([{severity:"medium"},{"severity: "low",title:"冒号后带空格"}])',
    'Findings([{severity":"medium",title:"键尾多了引号",line":42}])',
  ];

  for (const spec of cases) {
    const compiled = compile(spec);
    assert.notEqual(compiled.program, null, `expected recovery for: ${spec}`);
    assert.deepEqual(compiled.diagnostics, []);
  }
});

test("does not alter valid specs or mask unrelated syntax errors", () => {
  // Valid quoted key containing a colon must not be modified.
  const validColonKey = 'KeyValue({"severity:": "low"})';
  assert.equal(repairMalformedObjectKeyQuotes(validColonKey), null);
  assert.notEqual(compile(validColonKey).program, null);

  // String values containing literal `{"severity:"low"}` must remain untouched.
  const literalInString = 'Findings([{severity:"low",title:"包含样本",detail:\'example {"severity:"low"}\'}])';
  assert.equal(repairMalformedObjectKeyQuotes(literalInString), null);
  const compiledLiteral = compile(literalInString);
  assert.notEqual(compiledLiteral.program, null);
  const evaluated = evaluate(compiledLiteral.program, initialState(compiledLiteral.program));
  assert.equal(evaluated.roots[0].props.items[0].detail, 'example {"severity:"low"}');

  // Array string elements with colon must remain untouched.
  const arrayWithColon = 'List(["x", "a:" + "b"])';
  assert.equal(repairMalformedObjectKeyQuotes(arrayWithColon), null);
  assert.notEqual(compile(arrayWithColon).program, null);

  // If another real error remains after repair, compile() discards recovery and returns original errors.
  const stillBroken = 'Findings([{"severity:"low",title:"缺闭合括号"])';
  const brokenResult = compile(stillBroken);
  assert.equal(brokenResult.program, null);
  assert.ok(brokenResult.diagnostics.length > 0);
});

test("summarizeDisplayDiagnostics collapses noisy unexpected-character cascades and preserves normal errors", () => {
  const small = [
    { severity: "error", line: 1, column: 2, message: "unexpected character `@`" },
    { severity: "error", line: 1, column: 5, message: "expected `)`" },
  ];
  const smallSummary = summarizeDisplayDiagnostics(small);
  assert.deepEqual(smallSummary.visible, small);
  assert.equal(smallSummary.collapsedUnexpected, 0);
  assert.equal(smallSummary.likelyUnmatchedQuote, false);

  // Real unmatched quote exposing Chinese characters outside strings.
  const brokenChinese = 'Text("前半句" 中文测试标题内容一直继续触发大量词法报错")';
  const compiled = compile(brokenChinese);
  assert.equal(compiled.program, null);
  assert.ok(compiled.diagnostics.length >= 10);

  const summary = summarizeDisplayDiagnostics(compiled.diagnostics);
  assert.equal(summary.likelyUnmatchedQuote, true);
  assert.ok(summary.collapsedUnexpected >= 10);
  const unexpectedVisible = summary.visible.filter((d) => d.message.startsWith("unexpected character "));
  assert.equal(unexpectedVisible.length, 1);
  assert.equal(unexpectedVisible[0].line, compiled.diagnostics.find((d) => d.message.startsWith("unexpected character ")).line);
  assert.equal(unexpectedVisible[0].column, compiled.diagnostics.find((d) => d.message.startsWith("unexpected character ")).column);
});

test("client live-ui wires summarizeDisplayDiagnostics into error card and SourceFooter", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "client", "genui", "live-ui.tsx"), "utf8");
  assert.match(src, /summarizeDisplayDiagnostics/);
  assert.match(src, /可能存在引号未配对，已折叠其余/);
  assert.match(src, /Likely unmatched quote/);
});
