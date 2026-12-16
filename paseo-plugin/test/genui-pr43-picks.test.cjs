require("./register-typescript.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  classifyFindingFix,
  fixAllMessage,
  looksLikeCode,
  needsFix,
  readFindings,
} = require("../shared/genui/core/findings.ts");
const {
  AGENT_INSTRUCTIONS,
  AGENT_INSTRUCTIONS_WEB_OFF,
  CODE_WORK_INSTRUCTIONS,
  GENUI_MARKER,
  WEB_LOOKUPS_OFF,
  buildFullInstructions,
} = require("../shared/genui/instructions.ts");

test("PR #43: fixAllMessage filters by needsFix and returns empty string when nothing needs fixing", () => {
  const parsed = readFindings([
    { severity: "high", title: "Open bug", file: "src/a.ts", line: 10, status: "open" },
    { severity: "medium", title: "Implicit open bug", file: "src/b.ts", line: 20 },
    { severity: "low", title: "Deferred bug", file: "src/c.ts", line: 30, status: "deferred", owner: "shared kit" },
    { severity: "critical", title: "Owner fixed", file: "src/d.ts", line: 40, status: "fixed" },
    { severity: "high", title: "Reviewer confirmed", file: "src/e.ts", line: 50, status: "confirmed" },
    { severity: "medium", title: "Disputed finding", file: "src/f.ts", line: 60, status: "rejected" },
    { severity: "low", title: "Accepted risk", file: "src/g.ts", line: 70, status: "wontfix" },
  ]);
  assert.equal(parsed.ok, true);
  const { findings, scale } = parsed.report;

  assert.deepEqual(
    findings.filter(needsFix).map((item) => item.title),
    ["Open bug", "Implicit open bug", "Deferred bug"],
  );

  const msg = fixAllMessage(findings, scale);
  assert.ok(msg.startsWith("Fix all 3 open findings (1 high, 1 medium, 1 low):"));
  assert.ok(msg.includes("src/a.ts:10 high: Open bug"));
  assert.ok(msg.includes("src/b.ts:20 medium: Implicit open bug"));
  assert.ok(msg.includes("src/c.ts:30 low: Deferred bug — deferred to shared kit"));
  assert.equal(msg.includes("Owner fixed"), false);
  assert.equal(msg.includes("Reviewer confirmed"), false);
  assert.equal(msg.includes("Disputed finding"), false);
  assert.equal(msg.includes("Accepted risk"), false);

  // Only settled / awaiting-confirmation items -> ""
  const nonActionable = findings.filter((item) => !needsFix(item));
  assert.equal(fixAllMessage(nonActionable, scale), "");
  assert.equal(fixAllMessage([], scale), "");

  // Mixed report where only the statusless item remains open still labels it "open"
  const mixed = readFindings([
    { severity: "high", title: "Still open", file: "src/open.ts", line: 1 },
    { severity: "high", title: "Already done", file: "src/done.ts", line: 2, status: "fixed" },
  ]);
  assert.equal(mixed.ok, true);
  const mixedMsg = fixAllMessage(mixed.report.findings, mixed.report.scale);
  assert.ok(mixedMsg.startsWith("Fix all 1 open finding (1 high):"));
  assert.equal(mixedMsg.includes("Already done"), false);

  // Report without lifecycle omits "open "
  const plain = readFindings([
    { severity: "high", title: "Missing check", file: "src/plain.ts", line: 5 },
  ]);
  assert.equal(plain.ok, true);
  assert.ok(fixAllMessage(plain.report.findings, plain.report.scale).startsWith("Fix all 1 finding (1 high):"));
});

test("PR #43: looksLikeCode and classifyFindingFix accurately distinguish code snippets from prose", () => {
  const codeCases = [
    "await save()",
    "const x = 1",
    "foo.bar(baz)",
    "return null;",
    "requeue(job.id, job.payload)",
    "x = y + 1",
    "(x) => x.trim()",
    "if (!ok) { return; }",
    "for (let i = 0; i < n; i++) run(i)",
    'import { foo } from "./bar"',
    'throw new Error("missing id")',
    'toast.error("保存失败")',
    'const msg = "参数不能为空";',
    "if (err) {\n  return fallback()\n}",
    "def safe_get(d, k):\n    return d.get(k)",
    "await save(\n  payload,\n  options\n)",
    "```ts\nawait save()\n```",
  ];
  for (const sample of codeCases) {
    assert.equal(looksLikeCode(sample), true, `expected code: ${JSON.stringify(sample)}`);
    assert.equal(classifyFindingFix(sample), "code", `expected "code": ${JSON.stringify(sample)}`);
  }

  const proseCases = [
    "",
    "   ",
    "Pass the payload too",
    "Validate input; reject empty payloads",
    "Check user permissions (admin or owner); otherwise return 403.",
    "Retry (up to 3 times) with exponential backoff",
    "先校验参数（避免空指针）；若为空则直接返回错误。",
    "先检查参数; 空值直接返回 (不要抛异常)",
    "在 requeue() 中同时传递 payload（否则重试会丢失数据）",
    "Call save() before closing; otherwise changes are lost.",
    "Use {id, payload} instead of only id",
    "Don't drop the job's payload when retrying",
    "Pass the payload on retry.\nAlso add a regression test.",
  ];
  for (const sample of proseCases) {
    assert.equal(looksLikeCode(sample), false, `expected proposal: ${JSON.stringify(sample)}`);
    assert.equal(classifyFindingFix(sample), "proposal", `expected "proposal": ${JSON.stringify(sample)}`);
  }

  // readFindings integrates looksLikeCode for hand-written findings
  const parsed = readFindings([
    { severity: "high", title: "Dropped payload", fix: "Pass the payload too; otherwise retries fail." },
    { severity: "high", title: "Unawaited save", fix: "await save()" },
    { severity: "medium", title: "Multi-line fix", fix: "if (!ok) {\n  return null\n}" },
    { severity: "low", title: "Unified patch", fix: "@@ -1,1 +1,1 @@\n-old\n+new" },
  ]);
  assert.equal(parsed.ok, true);
  assert.deepEqual(
    parsed.report.findings.map((item) => item.fix?.kind),
    ["proposal", "code", "code", "patch"],
  );
});

test("PR #43: instructions include autonomy-first and anti-redundant-Card guidelines", () => {
  const full = buildFullInstructions(true);
  const fullWebOff = buildFullInstructions(false);

  assert.ok(full.includes(GENUI_MARKER));
  assert.ok(fullWebOff.includes(GENUI_MARKER));
  assert.ok(fullWebOff.includes(WEB_LOOKUPS_OFF));

  // Autonomy-first guidance
  assert.match(AGENT_INSTRUCTIONS, /Autonomy first/i);
  assert.match(AGENT_INSTRUCTIONS, /waiting on CI/i);
  assert.match(AGENT_INSTRUCTIONS, /Send.*Queue.*Form/i);
  assert.match(AGENT_INSTRUCTIONS, /OpenUrl.*Copy/i);

  // Anti-redundant Card nesting guidance
  assert.match(AGENT_INSTRUCTIONS, /Avoid redundant Card nesting/i);
  assert.match(AGENT_INSTRUCTIONS, /Table.*Findings.*Plan.*Decision.*Json.*Calendar/);
  assert.equal(AGENT_INSTRUCTIONS.includes("Wrap each UI in one Card."), false);
  assert.ok(AGENT_INSTRUCTIONS_WEB_OFF.includes("Avoid redundant Card nesting"));

  // Standalone examples are no longer wrapped in redundant Card(...)
  assert.equal(CODE_WORK_INSTRUCTIONS.includes('Card("Review: src/worker/queue.ts"'), false);
  assert.equal(AGENT_INSTRUCTIONS.includes('Card("Launch plan"'), false);
  assert.equal(AGENT_INSTRUCTIONS.includes('Card("GET /repos/acme/api"'), false);
});

test("PR #43: edited shared modules contain no regex lookbehind (Hermes safety)", () => {
  for (const rel of ["../shared/genui/core/findings.ts", "../shared/genui/instructions.ts"]) {
    const source = fs.readFileSync(path.join(__dirname, rel), "utf8");
    assert.equal(/\(\?<[=!]/.test(source), false, `regex lookbehind found in ${rel}`);
  }
});
