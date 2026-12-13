/**
 * Offline assertions for the 0.12 agent-to-agent message row.
 *
 * Paseo 0.12 projects an agent message into the timeline as a tool call:
 * `name: "agent_message"`, a `plain_text` detail holding the text, and — the
 * part older rows ignore — an `agentMessage` field with the event, the sender
 * and the authoritative text (`@getpaseo/protocol`'s `projectAgentMessage`).
 * Without this mapping the head reads the wire name `agent_message`, and the
 * event and sender are lost; that looks like a broken tool call rather than a
 * message from another agent, which is exactly the kind of silent degradation
 * this repo asserts against.
 *
 * One degradation used to be a host defect, not a payload one: Paseo 0.12's app
 * dropped `agentMessage` while rebuilding tool-call items for a plugin
 * transformer (FIELD-NOTES #64), so `index.client.tsx` handed those rows back to
 * Paseo's own renderer rather than faking a message out of the `plain_text` echo.
 * Paseo 0.16 forwards the field (upstream PR #8492) and that branch is gone;
 * this check asserts it stays gone, reading `index.client.tsx`'s source text
 * because the transformer imports the host runtime and cannot be `require`d
 * offline. A payload that still lacks the field renders as a plain tool row, and
 * the legacy-shape assertions below pin that.
 *
 * Run (from paseo-plugin):
 *   npx tsc client/tool-call-data.ts client/tokens.ts client/paseo-mark.ts \
 *     --outDir .dbg-am --rootDir . --module node16 --moduleResolution node16 \
 *     --target ES2022 --skipLibCheck
 *   echo '{"type":"commonjs"}' > .dbg-am/package.json
 *   cp ../harness/agent-message-check.cjs .dbg-am/
 *   cd .dbg-am && node agent-message-check.cjs
 *
 * `--module node16` is kept because this harness still `require`s the protocol
 * package at run time (`@getpaseo/protocol/paseo-tool-presentation/index`, for
 * the official display model below), and node16 is the resolution mode that
 * honours its `exports` map while emitting CommonJS for this harness. The
 * `AgentMessage` *type*, however, is no longer read from that package: it is
 * declared locally in `client/agent-message.ts`, because Paseo 0.11 and earlier
 * resolve every type-only import at install time and that module does not exist
 * in the protocol package they ship (`requirements.paseo` was `>=0.9.2` when this was written; the local
 * declaration stays as the pinned shape this harness compiles).
 *
 * Only pure modules are compiled: the React renderer imports the host runtime,
 * which plain `node` resolution cannot see. `index.client.tsx` is therefore read
 * as source, the same way `tool-call-check.cjs` checks its wiring.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * Locate a repo source file from wherever this check runs. The documented
 * compile step copies the check into `paseo-plugin/.dbg-am` (one level below
 * `paseo-plugin`), but a scratch build dir such as `.tmp-test/<name>` sits one
 * level deeper; walking up finds the source either way instead of failing on
 * `__dirname/..`.
 */
function findRepoFile(relative, levels = 4) {
  let dir = __dirname;
  for (let i = 0; i < levels; i += 1) {
    const candidate = path.join(dir, relative);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const { AGENT_MESSAGE_EVENTS, allText, setLocale } = require("./client/locale.js");
const { toolCallData } = require("./client/tool-call-data.js");

/**
 * Load a sibling harness module from wherever this check runs.
 *
 * The documented compile step copies this file into `paseo-plugin/.dbg-am`,
 * where `require("./source-shape.cjs")` would not resolve — the module lives in
 * `harness/`. Walking up finds it whether the check runs in place or from a
 * build dir under `paseo-plugin/`.
 */
function requireHarnessModule(name) {
  let dir = __dirname;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, "harness", name);
    if (fs.existsSync(candidate)) return require(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not find harness/${name} above ${__dirname}`);
}

const { callArguments, ifStatements, mentions, splitArguments } = requireHarnessModule("source-shape.cjs");

let passed = 0;
let failed = 0;

function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

function equal(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}`);
}

/**
 * The protocol's own model, loaded for comparison only.
 *
 * `@getpaseo/protocol` is ESM; Node >= 20.19 can `require` it from this CJS
 * harness (the same way `locale-check.cjs` loads the official catalog). A
 * missing module is a failed assertion, not a crash: the compare blocks below
 * skip when it is absent, and the check that loads it has already failed.
 */
let protocolPresentation = null;
try {
  protocolPresentation = require("@getpaseo/protocol/paseo-tool-presentation/index");
} catch (error) {
  console.log(`  (could not load the protocol presentation model: ${error.message})`);
}
const buildAgentMessageDisplay =
  protocolPresentation === null ? undefined : protocolPresentation.buildAgentMessageDisplay;
const convertNotification = protocolPresentation?.legacyAgentNotificationToolCall;

/** The exact shape 0.12's daemon hands the client (`projectAgentMessage`). */
function agentRow(agentMessage, detail) {
  return {
    name: "agent_message",
    status: "completed",
    error: null,
    // The echo the daemon adds for clients that predate `agentMessage`.
    detail: detail ?? { type: "plain_text", text: "", icon: "bot" },
    agentMessage,
  };
}

/**
 * The Chinese event labels, pinned by hand.
 *
 * English is not pinned here: it is compared against the protocol's own
 * `displayName`, which is the contract this row must follow.
 */
const ZH_EVENT_LABELS = {
  message: "收到消息",
  finished: "智能体已完成",
  errored: "智能体出错",
  "permission-required": "智能体需要授权",
  closed: "智能体已关闭",
};

console.log("the 0.12 projection draws a semantic row, not the wire name");
{
  setLocale(undefined); // the client default (zh-CN)
  const row = toolCallData(
    agentRow(
      { event: "finished", sender: { id: "agent-123", title: "Reviewer" }, text: "Please review the diff." },
      { type: "plain_text", text: "Please review the diff.", icon: "bot" },
    ),
    "complete",
  );
  equal("the head is the event", row.label, "智能体已完成");
  check("…not the wire name", row.label !== "agent_message", row.label);
  equal("the sender is the head's second half", row.summary, "Reviewer");
  equal("the message text is the body", row.body, "Please review the diff.");
  equal("the body caption is the message caption", row.bodyLabel, "消息");
  equal("the daemon's bot hint becomes the glyph", row.icon, "Bot");
  equal("the row draws the generic prose block", row.kind, "generic");
  equal("no structured card can claim it", [row.search, row.read, row.diffBlock, row.web], [null, null, null, null]);
  equal("it is not a diff or a code body", [row.diff, row.code], [false, false]);
  equal("its title is not the block's subject", row.titled, true);
  equal("so there is something to reveal", row.hasDetail, true);
  equal("it is not a failure", row.failed, false);
  equal("the wire name is kept as the row's identity", row.name, "agent_message");
  check("it draws no Paseo mark (the glyph is a bot)", row.paseoMark === false);

  // The renderer's zod schema and `ToolCallData` are asserted equal in
  // `tool-call-check.cjs`; this makes sure the agent-message path did not have
  // to grow a field to work.
  const baseline = toolCallData(
    { name: "bash", status: "completed", detail: { type: "shell", command: "ls", output: "x" } },
    "complete",
  );
  equal("the row's field set is the renderer's, unchanged", Object.keys(row).sort(), Object.keys(baseline).sort());
}

console.log("the five events are labelled from the protocol's own model");
{
  check(
    "the protocol's agent-message presentation is loadable",
    typeof buildAgentMessageDisplay === "function" || typeof convertNotification === "function",
    protocolPresentation === null ? "require failed" : typeof buildAgentMessageDisplay,
  );
  equal(
    "the row ships exactly the protocol's five events",
    [...AGENT_MESSAGE_EVENTS].sort(),
    ["closed", "errored", "finished", "message", "permission-required"],
  );

  const en = allText().en.agentMessageEvents;
  const zh = allText()["zh-CN"].agentMessageEvents;
  equal("both languages ship the same event keys", Object.keys(en).sort(), Object.keys(zh).sort());
  equal(
    "every event has a value in both languages",
    Object.keys(en).filter((event) => en[event].trim() === "" || zh[event].trim() === ""),
    [],
  );

  for (const event of AGENT_MESSAGE_EVENTS) {
    const message = { event, sender: { id: "sender-1", title: "Sender" }, text: "hello" };
    const display =
      typeof buildAgentMessageDisplay === "function"
        ? buildAgentMessageDisplay({ event, sender: { id: "sender-1", title: "Sender" }, text: "hello" })
        : undefined;

    setLocale("en");
    const english = toolCallData(agentRow(message), "complete");
    if (typeof convertNotification === "function") {
      const converted = convertNotification(message);
      if (event === "message") {
        equal("the current protocol preserves peer message metadata", converted, null);
        equal("peer message keeps its sender and text", [english.summary, english.body], [message.sender.title, message.text]);
      } else {
        const current = toolCallData({ ...converted, status: "completed", error: null }, "complete");
        equal(`${event}: legacy and current protocol notifications agree`,
          [current.label, current.summary, current.body],
          [english.label, message.sender.title, message.text]);
      }
    }
    if (display !== undefined) {
      equal(`${event} (en): the protocol's display name`, english.label, display.displayName);
      equal(`${event} (en): the protocol's summary (the sender)`, english.summary, display.summary);
    }
    equal(`${event} (en): the table agrees`, allText().en.agentMessageEvents[event], english.label);

    setLocale("zh-CN");
    const chinese = toolCallData(agentRow(message), "complete");
    equal(`${event} (zh): a pinned Chinese label`, chinese.label, ZH_EVENT_LABELS[event]);
    check(`${event} has a localized label`, chinese.label !== english.label, chinese.label);
  }
  setLocale(undefined);
}

console.log("the sender half degrades gracefully");
{
  setLocale("en");
  const titled = toolCallData(
    agentRow({ event: "finished", sender: { id: "agent-123", title: "Reviewer" }, text: "t" }),
    "complete",
  );
  equal("a sender title wins", titled.summary, "Reviewer");

  const untitled = toolCallData(
    agentRow({ event: "finished", sender: { id: "agent-123" }, text: "t" }),
    "complete",
  );
  equal("without a title the sender's id is shown", untitled.summary, "agent-123");
  equal("and the event still titles the row", untitled.label, "Agent finished");

  const blankTitle = toolCallData(
    agentRow({ event: "finished", sender: { id: "agent-123", title: "   " }, text: "t" }),
    "complete",
  );
  equal("a blank title is not a title", blankTitle.summary, "agent-123");

  const uuidSender = toolCallData(
    agentRow({
      event: "message",
      sender: { id: "c2dd13e4-58d7-4622-96d6-79faa845898b" },
      text: "\nLinux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：\n/tmp/reload.log",
    }),
    "complete",
  );
  equal(
    "an opaque UUID sender promotes the first readable line of text into the head",
    uuidSender.summary,
    "Linux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：",
  );
  equal(
    "…while keeping the full body intact",
    uuidSender.body,
    "\nLinux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：\n/tmp/reload.log",
  );

  const uuidTitle = toolCallData(
    agentRow({
      event: "message",
      sender: {
        id: "c2dd13e4-58d7-4622-96d6-79faa845898b",
        title: "c2dd13e4-58d7-4622-96d6-79faa845898b",
      },
      text: "构建已通过",
    }),
    "complete",
  );
  equal("a UUID duplicated in sender.title also yields to the readable text", uuidTitle.summary, "构建已通过");

  const uuidEmptyText = toolCallData(
    agentRow({ event: "message", sender: { id: "c2dd13e4-58d7-4622-96d6-79faa845898b" }, text: "   " }),
    "complete",
  );
  equal(
    "a UUID sender with empty text falls back to the id instead of blanking out",
    uuidEmptyText.summary,
    "c2dd13e4-58d7-4622-96d6-79faa845898b",
  );

  const noSender = toolCallData(agentRow({ event: "message", text: "t" }), "complete");
  equal("a message without a sender has no second half", noSender.summary, "");
  equal("but still names the event", noSender.label, "Message received");

  const echoLess = toolCallData(
    agentRow({ event: "closed", sender: { id: "a" }, text: "the body" }, { type: "plain_text", icon: "bot" }),
    "complete",
  );
  equal("text is authoritative even with an empty echo", echoLess.body, "the body");

  const textMissing = toolCallData(
    agentRow({ event: "errored", sender: { id: "a" } }, { type: "plain_text", text: "echo only", icon: "bot" }),
    "complete",
  );
  equal("a payload without text keeps the echo", textMissing.body, "echo only");

  const differing = toolCallData(
    agentRow(
      { event: "message", sender: { id: "a" }, text: "authoritative" },
      { type: "plain_text", text: "stale echo", icon: "bot" },
    ),
    "complete",
  );
  equal("the semantic text wins over a differing echo", differing.body, "authoritative");

  const verbatim = toolCallData(
    agentRow({ event: "message", sender: { id: "a" }, text: "line 1\n<paseo-system>x</paseo-system>" }),
    "complete",
  );
  equal("the text is kept verbatim (no trimming, unescaping or XML parsing)", verbatim.body, "line 1\n<paseo-system>x</paseo-system>");
  setLocale(undefined);
}

console.log("a malformed or missing agentMessage degrades instead of throwing");
{
  setLocale(undefined); // zh-CN
  const echo = { type: "plain_text", text: "legacy echo", icon: "bot" };
  const cases = [
    // An item from a pre-0.12 daemon has no `agentMessage` at all: the plain_text
    // path it had before must be exactly what it was.
    [undefined, "agent_message", "legacy echo"],
    [null, "agent_message", "legacy echo"],
    ["not-an-object", "agent_message", "legacy echo"],
    [7, "agent_message", "legacy echo"],
    [[], "agent_message", "legacy echo"],
    [{}, "agent_message", "legacy echo"],
    // A semantic half that arrives with an event we do not know: a generic
    // heading, never the wire name and never a throw.
    [{ event: "bogus" }, "智能体消息", "legacy echo"],
    [{ sender: { id: "agent-9" } }, "智能体消息", "legacy echo"],
    // Nothing usable in it at all: back to the pre-0.12 row.
    [{ text: 42 }, "agent_message", "legacy echo"],
  ];
  for (const [agentMessage, expectedLabel, expectedBody] of cases) {
    const item = agentRow(agentMessage, echo);
    let row = null;
    let thrown = null;
    try {
      row = toolCallData(item, "complete");
    } catch (error) {
      thrown = error;
    }
    check(`agentMessage=${JSON.stringify(agentMessage)} does not throw`, thrown === null, String(thrown));
    if (row === null) continue;
    equal(`agentMessage=${JSON.stringify(agentMessage)}: the head degrades`, row.label, expectedLabel);
    equal(`agentMessage=${JSON.stringify(agentMessage)}: the echo is still the body`, row.body, expectedBody);
    check(`agentMessage=${JSON.stringify(agentMessage)}: it still expands`, row.hasDetail === true);
  }

  // The sender-only payload above is a real message with a missing event: it
  // must still show the sender it has.
  const senderOnly = toolCallData(agentRow({ sender: { id: "agent-9" } }, echo), "complete");
  equal("a sender without an event is still shown", senderOnly.summary, "agent-9");
  equal("and it asks for the generic heading", senderOnly.label, "智能体消息");

  // The daemon always sends `detail.icon: "bot"`, but a payload without that
  // hint must not fall to the wrench: it is still an agent's row.
  const noHint = toolCallData({
    name: "agent_message",
    status: "completed",
    detail: {},
    agentMessage: { event: "finished", sender: { id: "a" }, text: "t" },
  }, "complete");
  equal("a missing bot hint still draws the bot glyph, not the wrench", noHint.icon, "Bot");

  // A detail shape from another daemon (not the documented plain_text echo) is
  // prose too: the tool JSON must not become the message body.
  const oddDetail = toolCallData({
    name: "agent_message",
    status: "completed",
    detail: { type: "unknown", input: { raw: true }, output: { ok: true } },
    agentMessage: { event: "message", sender: { id: "a" }, text: "prose, not JSON" },
  }, "complete");
  equal("an oversized/odd detail shape cannot replace the message", oddDetail.body, "prose, not JSON");
  equal("and the row stays the generic block", oddDetail.kind, "generic");
  equal("no card is invented from that detail", [oddDetail.search, oddDetail.read, oddDetail.diffBlock, oddDetail.web], [null, null, null, null]);
}

console.log("status and size");
{
  setLocale(undefined);
  const failedRow = toolCallData({
    name: "agent_message",
    status: "failed",
    detail: { type: "plain_text", text: "t", icon: "bot" },
    agentMessage: { event: "errored", sender: { id: "a" }, text: "t" },
  }, "complete");
  equal("a failed message row is flagged", failedRow.failed, true);
  equal("…and keeps its semantic head", failedRow.label, "智能体出错");

  const huge = toolCallData(
    agentRow({ event: "message", sender: { id: "a" }, text: "y".repeat(7000) }),
    "complete",
  );
  // CT-01 removed the 6000-char cap from every body a card renders whole inside
  // its own scroll region and copies in full. An `agent_message` row is
  // `kind: "generic"`, and the generic code surface is one of those cards
  // (`.bodyScroll`, 260px), so the message must arrive whole and carry no
  // truncation marker in either locale.
  check(
    "a huge message is kept whole (CT-01: generic card scrolls and copies)",
    huge.body.length === 7000 &&
      !huge.body.endsWith(allText()["zh-CN"].truncated) &&
      !huge.body.endsWith(allText().en.truncated),
    `${huge.body.length} chars`,
  );
  setLocale("en");
  const relayed = toolCallData(
    agentRow({ event: "message", sender: { id: "a" }, text: "y".repeat(7000) }),
    "complete",
  );
  check(
    "and it stays whole after a locale relay (CT-01: generic card scrolls and copies)",
    relayed.body.length === 7000 &&
      !relayed.body.endsWith(allText().en.truncated) &&
      !relayed.body.endsWith(allText()["zh-CN"].truncated),
    `${relayed.body.length} chars`,
  );
  setLocale(undefined);
}

console.log("the transformer maps every tool call, agent messages included");
{
  // Paseo 0.16's app forwards `agentMessage` on the tool-call item it hands to a
  // plugin transformer (`sourceToolCallTimelineItem` in the app's
  // `plugins/timeline/projection.ts`, upstream PR #8492). That is what let the
  // 0.12-era guard go: it returned `undefined` for an `agent_message` row whose
  // field the app had dropped, handing the row back to Paseo's own renderer.
  //
  // Two halves of the remaining contract live in `index.client.tsx`, which
  // imports the renderers (and through them the host runtime) and therefore
  // cannot be `require`d here:
  //
  // 1. No `if` branches on `agentMessage`: a reinstated guard would silently hand
  //    those rows back to the host renderer again, which is exactly the
  //    regression this block now prevents.
  // 2. The mapping forwards the whole item, so `agentMessage` travels with it.
  //    Picking fields would drop the semantic half without failing anything.
  //
  // A payload that still arrives without the field no longer has a special path:
  // `toolCallData` renders it as a plain tool row (the wire name over the echo),
  // and the legacy-shape assertions above pin that degradation.
  const sourcePath = findRepoFile("index.client.tsx");
  check("index.client.tsx is readable", sourcePath !== undefined, path.join(__dirname, "index.client.tsx"));
  const source = sourcePath === undefined ? "" : fs.readFileSync(sourcePath, "utf8");

  const toolTransformer = source.indexOf('id: "dsh-inline-tool"');
  check("the tool transformer was found", toolTransformer >= 0);
  const rendererAfter = source.indexOf("client.addTimelineRenderer", toolTransformer);
  const transformer =
    toolTransformer < 0 ? "" : source.slice(toolTransformer, rendererAfter < 0 ? undefined : rendererAfter);

  // Read the call's **arguments**, not its spelling: the old regexes pinned the
  // whitespace between the parentheses, so wrapping the call across lines failed
  // a check whose subject (what the item is) had not changed.
  const mappingArgs = callArguments(transformer, "toolCallData");
  check(
    "the transformer calls toolCallData(item, phase) with the item itself",
    mappingArgs.some((args) => {
      const parts = splitArguments(args).map((part) => part.trim());
      return parts.length === 2 && mentions(parts[0], "item") && mentions(parts[1], "phase");
    }),
    mappingArgs.map((args) => `toolCallData(${args.trim()})`).join(" | ") || "(no call found)",
  );
  check(
    "it does not build a picked literal (which would drop agentMessage)",
    !mappingArgs.some((args) => splitArguments(args).some((part) => part.trim().startsWith("{"))),
    mappingArgs.map((args) => `toolCallData(${args.trim()})`).join(" | ") || "(no call found)",
  );

  // The old guard must not come back. Read structurally (`ifStatements` returns
  // each `if`'s condition and body text), so a reflowed `if` or a reworded
  // comment cannot make this pass or fail by accident.
  const guards = ifStatements(transformer).filter((statement) =>
    mentions(statement.condition, "agentMessage") && mentions(statement.condition, "agent_message"),
  );
  check(
    "no guard hands agent_message rows back to the host renderer",
    guards.length === 0,
    guards.length === 0
      ? "(no agentMessage branch)"
      : guards.map((statement) => `if (${statement.condition.trim()}) { ${statement.body.trim()} }`).join(" | "),
  );

  // The fallback must not fabricate the message from the echo: this repo reads a
  // document field only from the field the protocol defines as its carrier. Read
  // the code with its comments stripped — the comments above *name* what must not
  // be parsed, and that is not the failure mode.
  //
  // Asserted as "no *read* of the echo", which is the actual claim, instead of
  // "the two spellings appear nowhere": a string that merely mentions
  // `plain_text` (a guard's own message, a comparison against the detail's type)
  // is not parsing it, and the old test could not tell the two apart.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const echoReads = [
    // `detail.text`, `item.detail.text`, `detail?.text`, `detail["text"]`.
    /\.\s*detail\s*(?:\?\.|\.)\s*text\b/,
    /\bdetail\s*\[\s*["'`]text["'`]\s*\]/,
    // `plain_text` used as a *value to read*, i.e. compared for branching.
    /[=!]==?\s*["'`]plain_text["'`]/,
    /["'`]plain_text["'`]\s*[=!]==?/,
  ].filter((pattern) => pattern.test(code));
  check(
    "the fallback does not parse the plain_text payload",
    echoReads.length === 0,
    echoReads.length === 0 ? "" : `code reads the echo: ${echoReads.map(String).join(", ")}`,
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
