/**
 * Offline assertions for `TimelineBuilder`'s tool-call state machine.
 *
 * The builder turns DSH session events into Paseo timeline items, and every
 * branch here was once silently wrong in a way the UI cannot show:
 *
 * - A tool call that never gets a result (an aborted turn takes the process with
 *   it) stayed `running` forever. The client pulses a running row with no time
 *   window, so that row blinked for the rest of the session and on every replay.
 *   Both closures are asserted: `turn/end` (any reason) and `settleRunningTools`,
 *   the replay path for a log that simply stops with no terminal at all.
 * - A repeated `tool/call` rebuilt the row from its input alone, which reset a
 *   finished tool to `running` and dropped the output it already carried.
 * - `tool/result` → `data.meta` (DSH's `presentationMeta`) was never read, so
 *   every structured row was rendered from the lossy result text. The meta
 *   pass-through and the protocol fields it fills are asserted here, as are the
 *   nine detail branches that had no assertion at all. It rides on the item's
 *   `metadata`, **not** on the detail: `ProviderEventSchema.parse` strips every
 *   unknown detail field before the event leaves the plugin process, and the
 *   last section of this file runs that parse for real so the boundary cannot
 *   silently swallow the field again.
 * - DSH's `compaction/*` bracket was dropped by `consume()`, so a compaction was
 *   invisible while it ran. Paseo has a native `compaction` marker, and the
 *   host's own reducer merges a `completed` payload into the first row that is
 *   still `loading` — in place, found by `kind`/`status` over the whole table.
 *   The bracket therefore emits exactly two items (loading, then one completed),
 *   both triggers and the failed-close path are asserted here, **and so is the
 *   invariant that a second `completed` never goes out**: with no loading row
 *   left the host *appends*, which is what printed a compaction twice. A
 *   successful `/compact` command row is dropped because the marker is that
 *   row; a failed one is not, because the marker cannot carry a failure.
 * - A detail type the plugin's *client* cannot draw renders as an icon over
 *   nothing (`{summary:"",headline:"",body:"",hasDetail:false}`), and
 *   `worktree_setup` was the protocol type that did it. The invariant — the
 *   server only emits detail types `client/tool-call-data.ts` draws — is
 *   asserted for every branch.
 * - The resolved locale must ride on *every* tool-call item's `metadata`: the
 *   client cannot read the daemon's environment, and React never re-renders a
 *   row that already transformed, so a hint on the first row only is a hint
 *   nobody sees.
 * - An image content block in a `tool/result` was dropped by `textOf()`, so a
 *   `read_image` result showed its text and nothing else. The bridge stamps each
 *   image attachment with its durable host path (the source path DSH reports may
 *   be long gone) and this builder turns a stamped block into its own
 *   `assistant_message` — a markdown image with the host's own `file://` source
 *   shape — while an unstamped block must add no row at all.
 * - A `/command` row printed its own name twice (`/compact · /compact`): the
 *   head already carries `item.name`, so `detail.label` now holds the command's
 *   arguments, the one part of the line the head does not already show.
 * - The team roster (`metadata.teamRoster`) had no live source on DSH 0.2.2-rc.3:
 *   the old `spawn_teammate` / `list_agents` JSON is gone (rc.3's `list_agents`
 *   answers plain text, and the parse failure returned silently), so every
 *   `send_message` row fell back to its English wire target. The durable
 *   `subagent/catalog` v3 fact — `{version:3, name, label}` in the **parent's**
 *   log — is the source now, live, on replay through the bridge whitelist, and
 *   mirrored into a child's own builder. Malformed facts must write nothing.
 *
 * `harness/plugin-check.cjs` drives the plugin end to end; this drives the
 * builder directly, which is the only way to stage those orderings.
 *
 * Run (from paseo-plugin):
 *   npx tsc server/timeline.ts server/session.ts client/team-roster.ts \
 *     --outDir .dbg --rootDir . --module commonjs --moduleResolution node \
 *     --target ES2022 --skipLibCheck
 *   # `server/locale.ts` / `server/dsh-process.ts` come along transitively; the
 *   # roster tests also require the real `DshSession` and the client parser.
 *   echo '{"type":"commonjs"}' > .dbg/package.json
 *   cp ../harness/timeline-check.cjs .dbg/
 *   cd .dbg && node timeline-check.cjs
 *
 * The `@getpaseo/plugin/server/provider` type errors tsc prints under
 * `--moduleResolution node` are expected; the emitted JavaScript is what runs.
 */
"use strict";

const { TimelineBuilder } = require("./server/timeline.js");
const { rosterFromMetadata, labelFor } = require("./client/team-roster.js");
/** The same module the builder reads, so the relay can be compared to its source. */
const { LOCALE } = require("./server/locale.js");
/**
 * The schema the plugin subprocess parses every outgoing event with
 * (`@getpaseo/plugin/dist/server/plugin-process.js`). Imported here rather than
 * assumed: the last section feeds a real builder item through it, because the
 * one thing that must be true is that the structured meta still exists *after*
 * the process boundary.
 */
const { ProviderEventSchema } = require("@getpaseo/plugin/server/provider");

/** DSH's raw result meta, wherever the item carries it. */
function itemMeta(item) {
  return item?.metadata?.presentationMeta;
}

let passed = 0;
let failed = 0;

/** Every warning the builders reported, so "loud" can be asserted, not assumed. */
const warnings = [];

function check(label, condition, detail) {
  if (condition === true) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label} — ${detail === undefined ? String(condition) : detail}`);
  }
}

const call = (builder, callId = "c1", command = "ls") =>
  builder.consume({ type: "tool/call", seq: 1, data: { callId, name: "bash", arguments: { command } } });
const result = (builder, callId = "c1", output = "file.txt") =>
  builder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: callId, message: { content: [{ type: "text", text: output }] } },
  });
const turnEnd = (builder, reason) =>
  builder.consume({ type: "turn/end", seq: 3, data: { turn: 1, reason } });

/** One tool call followed by its result, returning the tool-call snapshot. */
function runTool(name, args, output, meta) {
  const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  builder.consume({ type: "tool/call", seq: 1, data: { callId: "t1", name, arguments: args } });
  const items = builder.consume({
    type: "tool/result",
    seq: 2,
    data: {
      toolCallId: "t1",
      message: { content: [{ type: "text", text: output }] },
      ...(meta === undefined ? {} : { meta }),
    },
  });
  // `todo_write` also emits Paseo's native todo item first.
  return items.find((item) => item.type === "tool_call");
}

console.log("tool call lifecycle");
{
  const builder = new TimelineBuilder();
  const started = call(builder);
  check("a tool call starts running", started[0]?.status === "running", JSON.stringify(started[0]));

  const finished = result(builder);
  check("a result completes it", finished[0]?.status === "completed");
  check(
    "and carries the output",
    finished[0]?.detail?.output === "file.txt",
    JSON.stringify(finished[0]?.detail),
  );
}

console.log("a todo_write row carries the item statuses");
{
  // The native todo card used to receive only `completed`, so an in-progress
  // item was drawn identically to a pending one — the card could not show what
  // the model was actually on. Paseo's `AgentTaskItem` has carried `status`
  // (`pending | in_progress | completed`) all along; the plugin just dropped it.
  const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  builder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "todo-1",
      name: "todo_write",
      arguments: {
        todos: [
          { content: "done item", status: "completed" },
          { content: "current item", status: "in_progress" },
          { content: "later item", status: "pending" },
        ],
      },
    },
  });
  const items = builder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "todo-1", message: { content: [{ type: "text", text: "ok" }] } },
  });
  const todo = items.find((item) => item.type === "todo");
  check("a todo_write result emits the native todo row", todo !== undefined, JSON.stringify(items.map((item) => item.type)));
  check(
    "todo items keep the protocol status",
    JSON.stringify(todo?.items?.map((item) => item.status)) === JSON.stringify(["completed", "in_progress", "pending"]),
    JSON.stringify(todo?.items),
  );
  // `completed` stays for older Paseo hosts, derived from the same status so the
  // two fields cannot disagree.
  check(
    "todo items keep `completed` in step with the status",
    JSON.stringify(todo?.items?.map((item) => item.completed)) === JSON.stringify([true, false, false]),
    JSON.stringify(todo?.items),
  );
  check(
    "todo text is the item content",
    JSON.stringify(todo?.items?.map((item) => item.text)) === JSON.stringify(["done item", "current item", "later item"]),
    JSON.stringify(todo?.items),
  );

  // An unknown status (a DSH value this plugin does not know) must normalise to
  // `pending`, never to `completed` — a row that silently looks finished is the
  // silent downgrade this repo keeps finding.
  const unknownBuilder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  unknownBuilder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "todo-2",
      name: "todo_write",
      arguments: { todos: [{ content: "future status", status: "deferred" }] },
    },
  });
  const unknownItems = unknownBuilder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "todo-2", message: { content: [{ type: "text", text: "ok" }] } },
  });
  const unknownTodo = unknownItems.find((item) => item.type === "todo");
  check(
    "an unknown todo status normalises to pending",
    unknownTodo?.items?.[0]?.status === "pending" && unknownTodo?.items?.[0]?.completed === false,
    JSON.stringify(unknownTodo?.items),
  );
}

console.log("an empty todo_write clears the native task list");
{
  // The model clears its task list with `todo_write(todos: [])`. Paseo's host
  // deletes the agent's tasks when it receives a `todo` item whose `items` is
  // empty, so a dropped event left the native task list / todo pill showing the
  // previous items forever — a silent downgrade (FIELD-NOTES #94). The bug was
  // `todoItems()` returning `null` for an empty filtered list and the caller
  // skipping `null`.
  const clearBuilder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  clearBuilder.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "todo-clear", name: "todo_write", arguments: { todos: [] } },
  });
  const cleared = clearBuilder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "todo-clear", message: { content: [{ type: "text", text: "ok" }] } },
  });
  const clearItem = cleared.find((item) => item.type === "todo");
  check(
    "an empty todo_write emits the native todo row with no items (the clear signal)",
    clearItem !== undefined && Array.isArray(clearItem.items) && clearItem.items.length === 0,
    JSON.stringify(cleared.map((item) => ({ type: item.type, items: item.items }))),
  );
  check(
    "the clear row keeps the call-scoped todo id",
    clearItem?.id === "todo:todo-clear",
    JSON.stringify(clearItem),
  );

  // A shape that never meant "clear" must stay silent: a non-array `todos`
  // (malformed call, or a different input shape) answered `null` before this fix
  // and must keep doing so.
  const malformedBuilder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  malformedBuilder.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "todo-bad", name: "todo_write", arguments: { todos: "not-a-list" } },
  });
  const malformed = malformedBuilder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "todo-bad", message: { content: [{ type: "text", text: "ok" }] } },
  });
  check(
    "a todo_write whose todos is not an array still emits no todo row",
    malformed.every((item) => item.type !== "todo"),
    JSON.stringify(malformed.map((item) => item.type)),
  );

  // The non-empty path is unchanged; this assertion exists so the clear-signal
  // fix cannot be "achieved" by suppressing rows for every todo_write.
  const keptBuilder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  keptBuilder.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "todo-keep", name: "todo_write", arguments: { todos: [{ content: "keep me", status: "pending" }] } },
  });
  const kept = keptBuilder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "todo-keep", message: { content: [{ type: "text", text: "ok" }] } },
  }).find((item) => item.type === "todo");
  check(
    "a non-empty todo_write still emits its items",
    kept?.items?.length === 1 && kept?.items?.[0]?.text === "keep me",
    JSON.stringify(kept?.items),
  );
}

console.log("a repeated tool/call must not undo a finished row");
{
  const builder = new TimelineBuilder();
  call(builder);
  result(builder, "c1", "kept");
  const again = call(builder);
  check("no item is emitted", again.length === 0, JSON.stringify(again));
  check(
    "the finished row still carries its output",
    builder.consume({ type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } }).length === 0,
  );
  const reread = call(builder, "c2");
  check("a different call still starts", reread[0]?.status === "running");
}

console.log("an unnamed tool never becomes a bare `tool` row");
{
  // DSH reuses a real callId in later turns, and a `tool/result` can arrive with
  // no recorded call at all (a replay window). Inventing a row for it printed the
  // literal wire placeholder `tool` next to a wrench: a row that looks like a
  // working tool, cannot be acted on, and tells the user nothing.
  const warned = [];
  const builder = new TimelineBuilder({ warn: (line) => warned.push(line) });
  const orphan = builder.consume({
    type: "tool/result",
    seq: 1,
    data: {
      turn: 7,
      step: 3,
      toolCallId: "call_orphan",
      message: { content: [{ type: "text", text: "orphan output" }] },
    },
  });
  check("a result with no recorded call emits no row", orphan.length === 0, JSON.stringify(orphan));
  check(
    "and warns with the callId and the event position",
    warned.some((line) => line.includes("call_orphan") && line.includes("turn 7") && line.includes("step 3")),
    JSON.stringify(warned),
  );

  const unnamed = builder.consume({
    type: "tool/call",
    seq: 2,
    data: { turn: 7, step: 4, callId: "call_late", arguments: { command: "ls" } },
  });
  check("a name-less call emits no row either", unnamed.length === 0, JSON.stringify(unnamed));
  check(
    "and is reported too",
    warned.some((line) => line.includes("call_late") && line.includes("no name")),
    JSON.stringify(warned),
  );
  const named = builder.consume({
    type: "tool/call",
    seq: 3,
    data: { turn: 7, step: 4, callId: "call_late", name: "bash", arguments: { command: "ls" } },
  });
  check(
    "the named event that follows draws the row",
    named[0]?.name === "bash" && named[0]?.status === "running",
    JSON.stringify(named[0]),
  );
}

console.log("a name-less durable block cannot overwrite a known name");
{
  // `assistant/message` carries the same tool-call blocks as the call events, and
  // a block without `name` used to write the `tool` placeholder into the shared
  // table — so the real row, and its result, came out named `tool`.
  const builder = new TimelineBuilder({ warn: () => {} });
  call(builder, "c-keep");
  const block = builder.consume({
    type: "assistant/message",
    seq: 3,
    data: {
      turn: 2,
      step: 1,
      message: { content: [{ type: "tool-call", id: "c-keep", arguments: { command: "ls" } }] },
    },
  });
  check(
    "the block reuses the known name instead of the placeholder",
    block.length === 0 || block.every((item) => item.name === "bash"),
    JSON.stringify(block),
  );
  check(
    "and nothing it emits is named `tool`",
    block.every((item) => item.name !== "tool"),
    JSON.stringify(block),
  );
  const finished = result(builder, "c-keep", "kept");
  check("the completed row keeps the real name", finished[0]?.name === "bash", JSON.stringify(finished[0]));
  check("and is not the placeholder", finished[0]?.name !== "tool");

  // A block whose callId nobody knows has no name to borrow: it must not invent
  // one (that is exactly the row that showed the bare `tool`).
  const warned = [];
  const unknown = new TimelineBuilder({ warn: (line) => warned.push(line) });
  const skipped = unknown.consume({
    type: "assistant/message",
    seq: 1,
    data: {
      turn: 1,
      step: 1,
      message: { content: [{ type: "tool-call", id: "c-unknown", arguments: { command: "ls" } }] },
    },
  });
  check("a block with no name and no recorded call emits nothing", skipped.length === 0, JSON.stringify(skipped));
  check(
    "and is reported",
    warned.some((line) => line.includes("c-unknown") && line.includes("no name")),
    JSON.stringify(warned),
  );
}

console.log("a call-less result recovers the name from its existing row");
{
  // This is the compaction/prune replacement shape: DSH rewrites a durable
  // `tool/result` node outside its original call, and this builder clears the
  // turn-scoped name table at `turn/end`. The row itself is still in the
  // timeline, so the replacement must recover its name from there and update
  // that row — not warn about a phantom orphan and leave the row's text stale.
  const warned = [];
  const builder = new TimelineBuilder({ warn: (line) => warned.push(line) });
  call(builder, "call_reused");
  const first = result(builder, "call_reused", "first turn output");
  check("the first result builds the row", first[0]?.name === "bash", JSON.stringify(first[0]));
  turnEnd(builder, { kind: "completed" });

  const replacement = builder.consume({
    type: "tool/result",
    seq: 4,
    data: {
      turn: 2,
      step: 1,
      toolCallId: "call_reused",
      message: { content: [{ type: "text", text: "second turn output" }] },
    },
  });
  check(
    "the replacement still emits the row, under the row's own name",
    replacement.length === 1 && replacement[0]?.name === "bash",
    JSON.stringify(replacement),
  );
  check(
    "and updates the row's text",
    replacement[0]?.detail?.output === "second turn output",
    JSON.stringify(replacement[0]?.detail),
  );
  check(
    "recovering the name from the row is not a warning",
    warned.length === 0,
    JSON.stringify(warned),
  );
  check(
    "the recovered row keeps the command it was built with",
    replacement[0]?.detail?.command === "ls",
    JSON.stringify(replacement[0]?.detail),
  );

  // A named call in the new turn still supplies the new turn's name.
  builder.consume({
    type: "tool/call",
    seq: 5,
    data: { turn: 2, step: 1, callId: "call_reused", name: "grep", arguments: { pattern: "x" } },
  });
  const fresh = builder.consume({
    type: "tool/result",
    seq: 6,
    data: { turn: 2, toolCallId: "call_reused", message: { content: [{ type: "text", text: "fresh" }] } },
  });
  check("a named call in the new turn names its row", fresh[0]?.name === "grep", JSON.stringify(fresh[0]));
}

console.log("long history keeps the inputs needed to rebuild a pruned tool result");
{
  const content = "text".repeat(2560);
  const history = [
    { type: "tool/call", data: { callId: "job", name: "job_output", jobTitle: "Compile", arguments: { job_id: "compile" } } },
    { type: "tool/result", data: { message: { toolCallId: "job", content: [{ type: "text", text: "done" }] } } },
  ];
  for (let turn = 1; turn <= 100; turn++) {
    const callId = `write-${turn}`;
    const args = JSON.stringify({ file_path: `out/${turn}`, content });
    history.push(
      { type: "tool/call", time: turn * 100, data: { turn, callId, name: "write", arguments: args } },
      { type: "tool/result", data: { turn, message: { toolCallId: callId, content: [{ type: "text", text: "saved" }] } } },
      { type: "turn/end", data: { turn, reason: { kind: "completed" } } },
    );
  }
  const replay = () => {
    const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
    for (const event of history) builder.consume(event);
    builder.settleRunningTools();
    const replace = (toolCallId) => builder.consume({
      type: "tool/result",
      data: { turn: 101, message: { toolCallId, content: [{ type: "text", text: "pruned" }] } },
    })[0];
    return [replace("write-1"), replace("job")];
  };
  const rows = replay();
  check("a late write replacement preserves the original path and entire body",
    rows[0]?.detail.filePath === "out/1" && rows[0]?.detail.content === content);
  check("a late job replacement preserves the title", rows[1]?.metadata?.jobTitle === "Compile");
  check("replaying the entire history reproduces both replacement rows", JSON.stringify(replay()) === JSON.stringify(rows));
}

console.log("a truly orphan result drops the tool row but keeps its pictures");
{
  // No call this turn and no row to recover a name from. The tool row must not be
  // invented (that is the bare `tool` row), but an image the model was given is
  // not a tool row and must still reach the timeline.
  const warned = [];
  const builder = new TimelineBuilder({ warn: (line) => warned.push(line) });
  const orphan = builder.consume({
    type: "tool/result",
    seq: 1,
    data: {
      turn: 9,
      step: 2,
      toolCallId: "call_orphan_image",
      message: {
        content: [
          { type: "text", text: "image/png 100x100" },
          {
            type: "image",
            attachment: { attachmentId: "sha256:0f1e", mediaType: "image/png", bytes: 12, name: "shot.png" },
            hostPath: "/tmp/orphan dir/shot.png",
          },
        ],
      },
    },
  });
  check(
    "only the picture row goes out",
    orphan.length === 1 && orphan[0]?.type === "assistant_message",
    JSON.stringify(orphan.map((item) => item.type)),
  );
  check(
    "with the host path as its markdown source",
    orphan[0]?.text === "![shot.png](file:///tmp/orphan%20dir/shot.png)",
    JSON.stringify(orphan[0]?.text),
  );
  check(
    "and no tool row is invented",
    !orphan.some((item) => item.type === "tool_call"),
    JSON.stringify(orphan),
  );
  check(
    "the orphan is still reported, with its position",
    warned.some(
      (line) => line.includes("call_orphan_image") && line.includes("turn 9") && line.includes("step 2"),
    ),
    JSON.stringify(warned),
  );
}

console.log("a repeated tool/call while running");
{
  const builder = new TimelineBuilder();
  call(builder);
  const again = call(builder);
  check("it stays running", again[0]?.status === "running");
  const out = turnEnd(builder, { kind: "aborted" });
  check("and is still cancellable", out[0]?.status === "canceled");
}

console.log("an interrupted turn closes out what never finished");
{
  // DSH cancels a turn with `reason.kind === "aborted"`, and the in-flight tool
  // never gets a result.
  const builder = new TimelineBuilder();
  call(builder);
  const out = turnEnd(builder, { kind: "aborted" });
  check("the running tool becomes canceled", out[0]?.status === "canceled", JSON.stringify(out[0]));
  check("and stops being running", out[0]?.error === null);
}

console.log("turn end variants");
{
  const clean = new TimelineBuilder();
  call(clean);
  result(clean);
  check(
    "a completed turn emits nothing",
    turnEnd(clean, { kind: "completed" }).length === 0,
  );

  const nothingRunning = new TimelineBuilder();
  check(
    "an aborted turn with no running tool emits nothing",
    turnEnd(nothingRunning, { kind: "aborted" }).length === 0,
  );

  const failed = new TimelineBuilder();
  call(failed);
  const out = turnEnd(failed, { kind: "error", error: { message: "boom" } });
  check("an errored turn cancels the tool too", out[0]?.status === "canceled");
  check("and reports the error", out[1]?.type === "error" && out[1]?.message === "boom", JSON.stringify(out[1]));

  const noReason = new TimelineBuilder();
  call(noReason);
  check(
    "a turn end with no reason still cancels",
    turnEnd(noReason, undefined)[0]?.status === "canceled",
  );
}

console.log("replay of an interrupted session");
{
  // Replaying the same event log must reach the same terminal state, or opening
  // the session again revives the forever-pulsing row.
  const builder = new TimelineBuilder();
  call(builder, "c9");
  turnEnd(builder, { kind: "aborted" });
  const replayed = new TimelineBuilder();
  call(replayed, "c9");
  const out = turnEnd(replayed, { kind: "aborted" });
  check("replay reaches canceled too", out[0]?.status === "canceled");
}

console.log("a log that simply stops closes its unfinished tools");
{
  // A killed process never appends `turn/end`, so the replay that folds its log
  // has to settle the rows whose `tool/result` can never arrive — otherwise the
  // client pulses them with no time window for the rest of the session.
  const builder = new TimelineBuilder();
  call(builder, "k1");
  const out = builder.settleRunningTools();
  check("the unfinished tool becomes canceled", out[0]?.status === "canceled" && out[0]?.error === null, JSON.stringify(out[0]));
  check("the row keeps its call id and detail", out[0]?.callId === "k1" && out[0]?.detail !== undefined);
  check("settling twice emits nothing the second time", builder.settleRunningTools().length === 0);

  const finished = new TimelineBuilder();
  call(finished, "k2");
  result(finished, "k2");
  check("a tool that already has its result is untouched", finished.settleRunningTools().length === 0);
}

console.log("the description rides on provider metadata");
{
  // Paseo's `shell` detail has no field for DSH's model-written description, so
  // it travels on the item's provider-owned `metadata`. The client reads it back
  // to title the row the way DSH's own UI does.
  const builder = new TimelineBuilder();
  const started = builder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "d1",
      name: "bash",
      arguments: { command: "pwd", description: "List DSH checkout root" },
    },
  });
  check(
    "a described call carries it",
    started[0]?.metadata?.description === "List DSH checkout root",
    JSON.stringify(started[0]?.metadata),
  );
  const done = builder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "d1", message: { content: [{ type: "text", text: "/tmp" }] } },
  });
  check(
    "and the finished row still carries it",
    done[0]?.metadata?.description === "List DSH checkout root",
    JSON.stringify(done[0]?.metadata),
  );

  const bare = new TimelineBuilder();
  const plain = bare.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "d2", name: "bash", arguments: { command: "pwd" } },
  });
  check("a call with no description still carries metadata", plain[0]?.metadata !== undefined);
  check(
    "and that metadata has no description to confuse the title",
    plain[0]?.metadata?.description === undefined,
    JSON.stringify(plain[0]?.metadata),
  );
}

console.log("every detail branch carries what it claims");
{
  // These branches had no assertion at all, so a renamed or dropped field
  // changed what the row renders without failing anything.
  const read = runTool("read", { file_path: "/repo/src/app.ts", offset: 2, limit: 5 }, "content").detail;
  check("read: type", read.type === "read");
  check("read: path", read.filePath === "/repo/src/app.ts");
  check("read: content is the result text", read.content === "content");
  check("read: window from the arguments", read.offset === 2 && read.limit === 5);

  const write = runTool("write", { file_path: "/repo/src/new.ts", content: "hello" }, "Created").detail;
  check("write: type", write.type === "write");
  check("write: path", write.filePath === "/repo/src/new.ts");
  check("write: content", write.content === "hello");

  const edit = runTool("edit", { file_path: "/repo/src/app.ts", old_string: "a", new_string: "b" }, "Edited").detail;
  check("edit: type", edit.type === "edit");
  check("edit: path", edit.filePath === "/repo/src/app.ts");
  check("edit: replacement", edit.oldString === "a" && edit.newString === "b");

  const search = runTool("grep", { pattern: "needle" }, "hit").detail;
  check("search: type", search.type === "search");
  check("search: query from pattern", search.query === "needle");
  check("search: toolName", search.toolName === "grep");
  check("search: content", search.content === "hit");

  const fetch = runTool("web_fetch", { url: "https://example.com" }, "body").detail;
  check("fetch: type", fetch.type === "fetch");
  check("fetch: url", fetch.url === "https://example.com");
  check("fetch: result", fetch.result === "body");

  const plain = runTool("todo_write", { todos: [{ content: "Task", status: "pending" }] }, "ok").detail;
  check("plain_text: type", plain.type === "plain_text");
  // DSH's own wording, from the `TOOL_TITLE_KEYS` table in
  // `@deepseek-ai/dsh-client-ui-tool`: `todo_write` → `todo.rowTitle`,
  // `ask_user_question` → `ask.rowTitle`. Pinned per locale because the server's
  // `toolLabels` is the only copy of it ("更新任务" without 清单, and "已询问用户"
  // for a row DSH titles "提问", were both Phase 3 audit findings), and read
  // through `LOCALE` so the assertion does not depend on this machine's `LANG`.
  const DSH_TOOL_TITLES = {
    "zh-CN": { todoWrite: "更新任务清单", askUser: "提问" },
    en: { todoWrite: "Update to-do list", askUser: "Ask question" },
  }[LOCALE];
  check("plain_text: label is DSH's todo.rowTitle", plain.label === DSH_TOOL_TITLES.todoWrite, plain.label);
  check("plain_text: icon key", plain.icon === "sparkles");

  const asked = runTool("ask_user_question", { questions: [] }, "answered").detail;
  check("ask_user_question: type", asked.type === "plain_text");
  // No questions means no derived title: fall back to DSH's own row title, which
  // the client dedupes with the identity label (head = just 「提问」).
  check("ask_user_question: no questions falls back to DSH's ask.rowTitle", asked.label === DSH_TOOL_TITLES.askUser, asked.label);
  check("ask_user_question: a call with no questions has no body", asked.text === "", JSON.stringify(asked.text));

  // Paseo's own Codex adapter writes the prompts *and* the answers into this
  // row's text. Without them the row expands onto nothing, and because the
  // permission card is transient and never replayed, a reopened session could
  // not say what was asked or what was chosen.
  const askedDetailed = runTool(
    "ask_user_question",
    {
      questions: [
        { id: "q1", header: "Pick", question: "Which one?", options: [{ label: "yes" }, { label: "no" }] },
        { id: "q2", header: "Note", question: "Anything else?" },
      ],
    },
    JSON.stringify({ answers: [{ id: "q1", selected: ["yes"] }, { id: "q2", selected: [], custom: "a note" }] }),
  ).detail;
  check(
    "ask_user_question: the row carries what was asked and what was chosen",
    askedDetailed.text ===
      "Pick: Which one?\nOptions: yes, no\n\nNote: Anything else?\n\nAnswers:\nq1: yes\nq2: a note",
    JSON.stringify(askedDetailed.text),
  );
  check(
    "ask_user_question: the head's second half is the first question's prompt",
    askedDetailed.label === "Which one?",
    askedDetailed.label,
  );
  const askedHeaderOnly = runTool(
    "ask_user_question",
    { questions: [{ id: "q1", header: "Pick" }] },
    "ok",
  ).detail;
  check(
    "ask_user_question: a prompt-less question falls back to its header",
    askedHeaderOnly.label === "Pick",
    askedHeaderOnly.label,
  );
  const askedNoHeader = runTool(
    "ask_user_question",
    { questions: [{ id: "q1", question: "Which one?" }] },
    "not json at all",
  ).detail;
  check(
    "ask_user_question: a headerless question titles the row with its prompt",
    askedNoHeader.label === "Which one?",
    askedNoHeader.label,
  );
  const longQuestion = "x".repeat(200);
  const askedLong = runTool("ask_user_question", { questions: [{ question: longQuestion }] }, "ok").detail;
  check(
    "ask_user_question: a long prompt is cut to a readable title",
    askedLong.label.length === 81 && askedLong.label.endsWith("…"),
    `${askedLong.label.length} chars`,
  );
  const askedUnanswered = runTool(
    "ask_user_question",
    { questions: [{ id: "q1", header: "Pick", question: "Which one?" }] },
    "not json at all",
  ).detail;
  check(
    "ask_user_question: a result that is not an answer batch still shows the question",
    askedUnanswered.text === "Pick: Which one?",
    JSON.stringify(askedUnanswered.text),
  );

  const plan = runTool("exit_plan_mode", { plan: "## Plan" }, "ok").detail;
  check("plan: type", plan.type === "plan");
  check("plan: text", plan.text === "## Plan");

  const sub = runTool("subagent", { description: "Explore" }, "log text").detail;
  check("sub_agent: type", sub.type === "sub_agent");
  check("sub_agent: description", sub.description === "Explore");
  check("sub_agent: log", sub.log === "log text");

  const unknown = runTool("mcp__x__y", { a: 1 }, "result text").detail;
  check("unknown: type", unknown.type === "unknown");
  check("unknown: input", JSON.stringify(unknown.input) === '{"a":1}', JSON.stringify(unknown.input));
  check("unknown: output", unknown.output === "result text");
}

console.log("DSH's presentationMeta reaches the item's metadata");
{
  // The bridge forwards `tool/result` verbatim, `data.meta` included; the server
  // used to take `textOf(message.content)` and throw the rest away. Every
  // structured row in the plan — line numbers, hunk diffs, grouped matches, web
  // sources — hangs on this pass-through, and it has to land on `metadata`:
  // `detail` is schema-stripped at the process boundary (asserted at the end of
  // this file).
  const readItem = runTool("read", { file_path: "/repo/src/app.ts" }, "1: const a = 1;", {
    path: "/repo/src/app.ts",
    offset: 1,
    lines: [{ number: 1, text: "const a = 1;" }],
    totalLines: 40,
    lang: "typescript",
  });
  const read = readItem.detail;
  check("read: meta is verbatim", itemMeta(readItem)?.lines?.[0]?.text === "const a = 1;", JSON.stringify(itemMeta(readItem)));
  check("read: the protocol offset is filled on the detail", read.offset === 1);
  check("read: lang is kept (no protocol field for it)", itemMeta(readItem)?.lang === "typescript");
  check("read: and nothing rides on the detail itself", !("meta" in read), JSON.stringify(Object.keys(read)));

  const editItem = runTool("edit", { file_path: "app.ts" }, "Edited", {
    diffs: [{ path: "app.ts", oldText: "a", newText: "b" }],
  });
  check("edit: hunk diffs are kept", itemMeta(editItem)?.diffs?.[0]?.newText === "b", JSON.stringify(itemMeta(editItem)));

  const warningsBeforeWrite = warnings.length;
  const writeItem = runTool("write", { file_path: "new.ts" }, "Created", { operation: "create", diffs: [] });
  check("write: the operation is kept", itemMeta(writeItem)?.operation === "create");
  check("write: and it is not on the detail", !("meta" in writeItem.detail));
  check(
    "write: an empty diff list is a valid create, not a mismatch",
    warnings.length === warningsBeforeWrite,
    JSON.stringify(warnings.slice(warningsBeforeWrite)),
  );

  const grepItem = runTool("grep", { pattern: "needle" }, "app.ts:3:hit", {
    shape: "matches",
    files: [
      { path: "app.ts", matches: [{ lineNumber: 3, line: "hit" }] },
      { path: "b.ts", matches: [{ lineNumber: 9, line: "hit2" }, { lineNumber: 10, line: "hit3" }] },
    ],
    truncated: true,
    total: 90,
  });
  const grep = grepItem.detail;
  check("grep: filePaths are filled", JSON.stringify(grep.filePaths) === '["app.ts","b.ts"]', JSON.stringify(grep.filePaths));
  check("grep: numFiles is filled", grep.numFiles === 2);
  check("grep: numMatches counts what the groups hold", grep.numMatches === 3);
  check("grep: mode is filled", grep.mode === "content");
  check("grep: truncated is filled", grep.truncated === true);
  check("grep: the pre-cap total stays in the metadata", itemMeta(grepItem)?.total === 90);
  check(
    "grep: the grouped matches stay in the metadata",
    itemMeta(grepItem)?.files?.[1]?.matches?.length === 2,
    JSON.stringify(itemMeta(grepItem).files),
  );

  const glob = runTool("glob", { pattern: "**/*.ts" }, "a.ts", {
    shape: "paths",
    paths: ["a.ts", "b.ts"],
    truncated: false,
    total: 2,
  }).detail;
  check("glob: filePaths are filled", JSON.stringify(glob.filePaths) === '["a.ts","b.ts"]', JSON.stringify(glob.filePaths));
  check("glob: numFiles is filled", glob.numFiles === 2);
  check("glob: mode is filled", glob.mode === "files_with_matches");
  check("glob: truncated is filled", glob.truncated === false);

  const webItem = runTool("web_search", { queries: ["one", "two"] }, "sources", {
    sources: [{ url: "https://a.example", title: "A" }, { url: "https://b.example" }],
    truncated: false,
  });
  const web = webItem.detail;
  check(
    "web_search: webResults are filled, an untitled source falls back to its URL",
    JSON.stringify(web.webResults) ===
      '[{"title":"A","url":"https://a.example"},{"title":"https://b.example","url":"https://b.example"}]',
    JSON.stringify(web.webResults),
  );
  check("web_search: truncated is filled", web.truncated === false);
  check("web_search: the raw sources stay in the metadata", itemMeta(webItem)?.sources?.[0]?.title === "A");

  const fetchedItem = runTool("web_fetch", { url: "https://start.example" }, "body", {
    url: "https://final.example",
    statusCode: 200,
    truncated: true,
  });
  const fetched = fetchedItem.detail;
  check("web_fetch: the final URL comes from meta", fetched.url === "https://final.example");
  check("web_fetch: the status code is filled", fetched.code === 200);
  check("web_fetch: truncation is kept (no protocol field for it)", itemMeta(fetchedItem)?.truncated === true);

  const imageItem = runTool("read_image", { file_path: "/tmp/shot.png" }, "image/png 100x100", {
    path: "/tmp/shot.png",
  });
  check("read_image: stays an unknown detail", imageItem.detail.type === "unknown");
  check("read_image: its path is kept", itemMeta(imageItem)?.path === "/tmp/shot.png");

  const bashItem = runTool("bash", { command: "ls" }, "file.txt");
  const bash = bashItem.detail;
  check("bash: no meta to pass through", itemMeta(bashItem) === undefined, JSON.stringify(bashItem.metadata));
  check("bash: and still no exit code (DSH declares none)", bash.exitCode === undefined);
}

console.log("an unrecognized meta shape is reported, not swallowed");
{
  const before = warnings.length;
  const readItem = runTool("read", { file_path: "a.ts" }, "1: const a = 1;", {
    lines: "not-an-array",
    totalLines: 3,
  });
  const read = readItem.detail;
  check("a mismatched shape warns", warnings.length === before + 1, JSON.stringify(warnings.slice(before)));
  check("the warning names the tool", warnings[before].includes("read"), warnings[before]);
  check("the row keeps the plain result text", read.content === "1: const a = 1;");
  check("and the raw meta still travels for a human", itemMeta(readItem)?.lines === "not-an-array");

  const beforeScalar = warnings.length;
  const scalarItem = runTool("bash", { command: "ls" }, "out", "not-an-object");
  check(
    "a non-object meta warns too",
    warnings.length === beforeScalar + 1,
    JSON.stringify(warnings.slice(beforeScalar)),
  );
  check("and is not attached as a detail field", !("meta" in scalarItem.detail));
  check("nor as an item metadata field", itemMeta(scalarItem) === undefined);

  const beforeWrite = warnings.length;
  const badWriteItem = runTool("write", { file_path: "new.ts" }, "Created", {
    operation: "create",
    diffs: [{ path: "new.ts", oldText: 1, newText: "b" }],
  });
  check(
    "a malformed diff entry warns",
    warnings.length === beforeWrite + 1,
    JSON.stringify(warnings.slice(beforeWrite)),
  );
  check("and the raw meta is still there", itemMeta(badWriteItem)?.diffs?.[0]?.oldText === 1);

  const beforeAbsent = warnings.length;
  const absentItem = runTool("bash", { command: "ls" }, "out");
  check(
    "an absent meta is the normal case, not a mismatch",
    warnings.length === beforeAbsent && !("meta" in absentItem.detail) && itemMeta(absentItem) === undefined,
    JSON.stringify(warnings.slice(beforeAbsent)),
  );
}

console.log("web_search's query list");
{
  // DSH's `web_search` takes `queries: string[]`; the server only read string
  // fields, so every real call produced a row with an empty query.
  check(
    "an array of queries joins with the separator DSH uses",
    runTool("web_search", { queries: ["a", "b"] }, "x").detail.query === "a, b",
  );
  check(
    "a multi-line query contributes its first line",
    runTool("web_search", { queries: ["first\nsecond", "third"] }, "x").detail.query === "first, third",
  );
  check(
    "a plain string query keeps working",
    runTool("web_search", { query: "solo" }, "x").detail.query === "solo",
  );
  check(
    "pattern still wins over the other candidates",
    runTool("grep", { pattern: "p", query: "q" }, "x").detail.query === "p",
  );
  check(
    "an empty list falls through to the next candidate",
    runTool("web_search", { queries: [] }, "x").detail.query === "",
  );
}

console.log("\ncompaction: loading, then exactly one completed (the host merges in place)");
{
  // DSH brackets every compaction with `compaction/start` … `compaction/summary`
  // + `compaction/end`, and none of it reaches its own surface. Paseo has the
  // marker as a first-class item, which is what its own omp/pi adapters emit.
  //
  // The host merges the two states itself. Its web bundle's compaction reducer
  // (decompiled from `@getpaseo/server/dist/server/web-ui/.../index-*.js`) does,
  // on a `completed` payload:
  //
  //   const at = rows.findIndex((row) => row.kind === "compaction" && row.status === "loading");
  //   if (at >= 0) return [ ...rows.slice(0, at), { ...rows[at], status: "completed", trigger }, ...rows.slice(at + 1) ];
  //   return [ ...rows, { kind: "compaction", …, status: "completed", trigger } ];
  //
  // So the lookup is by `kind` + `status` over the whole table — never by id and
  // never by adjacency — and a `completed` with no loading row left is
  // **appended**. That last line is the bug this block pins: emitting both the
  // summary and the closing `end` as `completed` merged the first into the
  // loading row and appended the second (the user saw two rows; the activity
  // feed listed three, including the raw event).
  const at = (id, phase, extra = {}) => ({
    type: `compaction/${phase}`,
    seq: 1,
    data: { compactionId: id, turn: 4, ...extra },
  });
  const run = (events, options = {}) => {
    const builder = new TimelineBuilder(options);
    return { builder, items: events.flatMap((event) => builder.consume(event)) };
  };

  // ---- a complete bracket --------------------------------------------------
  const summary = (id, extra = {}) =>
    at(id, "summary", { summary: [{ type: "text", text: "…" }], shadowedTokenCount: 12345, ...extra });
  const bracketEvents = [at("cmp-1", "start"), summary("cmp-1"), at("cmp-1", "end")];
  const bracket = run(bracketEvents, { warn: (line) => warnings.push(line) }).items;
  check(
    "a complete bracket is exactly two items (loading, then completed)",
    bracket.length === 2,
    JSON.stringify(bracket),
  );
  check(
    "the first is Paseo's loading marker",
    bracket[0]?.type === "compaction" && bracket[0]?.status === "loading",
    JSON.stringify(bracket[0]),
  );
  check("the second is the completed state", bracket[1]?.status === "completed", JSON.stringify(bracket[1]));
  check(
    "both carry the same id, namespaced by compactionId",
    bracket[0]?.id === "compaction:cmp-1" && bracket[1]?.id === "compaction:cmp-1",
    JSON.stringify(bracket.map((item) => item.id)),
  );
  check(
    "the closing end draws no second completed (the host would append it)",
    bracket.filter((item) => item.status === "completed").length === 1,
    JSON.stringify(bracket.map((item) => item.status)),
  );
  check("an enclosed compaction is the automatic one", bracket[1]?.trigger === "auto", bracket[1]?.trigger);
  check(
    "preTokens is left unset (DSH has no tokens-before number)",
    bracket.every((item) => !("preTokens" in item)),
    JSON.stringify(bracket),
  );

  // ---- the same log again through one builder, as a reopen replays it ------
  const one = new TimelineBuilder({ warn: () => {} });
  const firstPass = bracketEvents.flatMap((event) => one.consume(event));
  const secondPass = bracketEvents.flatMap((event) => one.consume(event));
  check(
    "replaying the same bracket emits loading+completed again (the end handshake forgets its id)",
    firstPass.length === 2 &&
      secondPass.length === 2 &&
      secondPass[0]?.status === "loading" &&
      secondPass[1]?.status === "completed",
    JSON.stringify(secondPass.map((item) => item.status)),
  );
  check(
    "each pass has exactly one completed",
    firstPass.filter((item) => item.status === "completed").length === 1 &&
      secondPass.filter((item) => item.status === "completed").length === 1,
  );

  // ---- start + summary, no end --------------------------------------------
  const noEnd = run([at("cmp-2", "start", { sourceCommandId: "cmd-7", turn: null }), summary("cmp-2", { sourceCommandId: "cmd-7", turn: null })], { warn: () => {} }).items;
  check(
    "a log that stops after the summary still has both states",
    noEnd.length === 2 && noEnd[0]?.status === "loading" && noEnd[1]?.status === "completed",
    JSON.stringify(noEnd.map((item) => item.status)),
  );
  check(
    "a /compact marker says manual in both states",
    noEnd[0]?.trigger === "manual" && noEnd[1]?.trigger === "manual",
    JSON.stringify(noEnd.map((item) => item.trigger)),
  );

  // ---- start + end, no summary: the end draws the one completed ------------
  const noSummary = run(
    [
      at("cmp-3", "start", { sourceCommandId: "cmd-7", turn: null }),
      at("cmp-3", "end", { sourceCommandId: "cmd-7", turn: null }),
    ],
    { warn: () => {} },
  ).items;
  check(
    "a bracket whose summary never landed is still two items (loading + one completed)",
    noSummary.length === 2 &&
      noSummary[0]?.status === "loading" &&
      noSummary[1]?.status === "completed",
    JSON.stringify(noSummary.map((item) => item.status)),
  );
  check("turn: null alone is enough to call it manual", noSummary[1]?.trigger === "manual", JSON.stringify(noSummary[1]));

  // ---- a failed end still closes the marker, and reports why ---------------
  const failedStart = warnings.length;
  const failed = run(
    [
      at("cmp-4", "start"),
      at("cmp-4", "end", { error: "summary is not smaller" }),
    ],
    { warn: (line) => warnings.push(line) },
  ).items;
  check(
    "a failed compaction still closes the marker (loading + completed) and emits a visible error item",
    failed.length === 3 &&
      failed[0]?.status === "loading" &&
      failed[1]?.status === "completed" &&
      failed[2]?.type === "error" &&
      String(failed[2]?.message ?? "").includes("summary is not smaller"),
    JSON.stringify(failed.map((item) => ({ type: item.type, status: item.status, message: item.message }))),
  );
  check(
    "and the failure is reported, not swallowed",
    warnings.length === failedStart + 1 && warnings[failedStart].includes("summary is not smaller"),
    JSON.stringify(warnings.slice(failedStart)),
  );

  // ---- an end with no start: one completed row (the host appends it) -------
  const orphan = run([at("cmp-5", "end", { turn: null })], { warn: () => {} }).items;
  check(
    "an end whose start is not in the log still draws one completed marker",
    orphan.length === 1 && orphan[0]?.status === "completed" && orphan[0]?.trigger === "manual",
    JSON.stringify(orphan),
  );

  // ---- events that are not a marker ---------------------------------------
  const ignored = run(
    [
      { type: "compaction/prune", seq: 16, data: { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], shadowedTokenCount: 40 } },
      { type: "compaction/summary", seq: 17, data: { turn: 4 } },
    ],
    { warn: () => {} },
  ).items;
  check(
    "compaction/prune and an id-less compaction event emit nothing",
    ignored.length === 0,
    JSON.stringify(ignored),
  );

  // ---- a log that stops on start: settled at replay end --------------------
  // Paseo's client pulses a loading marker with no time window, so a process
  // killed mid-compaction would blink on every reopen. There is no canceled
  // compaction in the protocol, so the settle closes it and says so.
  const stuck = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  stuck.consume(at("cmp-9", "start", { sourceCommandId: "cmd-9", turn: null }));
  const beforeSettle = warnings.length;
  const settled = stuck.settleLoadingCompactions();
  check(
    "a log that stops on start is settled to one completed marker",
    settled.length === 1 && settled[0]?.status === "completed" && settled[0]?.id === "compaction:cmp-9",
    JSON.stringify(settled),
  );
  check(
    "the settle keeps the trigger the loading marker carried",
    settled[0]?.trigger === "manual",
    JSON.stringify(settled[0]),
  );
  check(
    "and reports that it invented the close",
    warnings.length === beforeSettle + 1 && warnings[beforeSettle].includes("cmp-9"),
    JSON.stringify(warnings.slice(beforeSettle)),
  );
  check("settling is idempotent", stuck.settleLoadingCompactions().length === 0);
  const completed = new TimelineBuilder({ warn: () => {} });
  for (const event of bracketEvents) completed.consume(event);
  check(
    "a bracket that did complete leaves nothing to settle",
    completed.settleLoadingCompactions().length === 0,
  );
}

console.log("\na /compact command row steps aside for the compaction marker");
{
  // One keystroke used to draw two rows: the command row and the marker. The
  // link is DSH's own ids — `compaction.sourceCommandId === command.commandId`
  // (a real sample: both `cmd-e0bf8ecc-1`) — never the command name, so a
  // renamed or aliased compact command still maps.
  const log = (kind) => [
    { type: "command/run", seq: 1, data: { commandId: "cmd-e0bf8ecc-1", name: "compact", args: "", source: { kind: "user" } } },
    { type: "compaction/start", seq: 2, data: { compactionId: "cmp-c1", sourceCommandId: "cmd-e0bf8ecc-1", turn: null } },
    { type: "compaction/summary", seq: 3, data: { compactionId: "cmp-c1", sourceCommandId: "cmd-e0bf8ecc-1", turn: null, summary: [{ type: "text", text: "…" }] } },
    { type: "command/done", seq: 4, data: { commandId: "cmd-e0bf8ecc-1", name: "compact", kind, text: kind === "error" ? "compaction failed" : "Compacted 3 history items." } },
  ];
  const run = (events) => {
    const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
    return events.flatMap((event) => builder.consume(event));
  };

  const succeeded = run(log("success"));
  check(
    "a successful /compact produces no command row",
    succeeded.filter((item) => item.type === "tool_call").length === 0,
    JSON.stringify(succeeded.filter((item) => item.type === "tool_call")),
  );
  const markers = succeeded.filter((item) => item.type === "compaction");
  check(
    "the compaction marker is its row (loading + one completed)",
    markers.length === 2 &&
      markers[0]?.status === "loading" &&
      markers[1]?.status === "completed",
    JSON.stringify(markers.map((item) => item.status)),
  );

  const failedItems = run(log("error"));
  const failedRow = failedItems.find((item) => item.type === "tool_call");
  check(
    "a failed /compact still gets its failed row (the marker cannot carry a failure)",
    failedRow?.status === "failed" && failedRow?.name === "/compact",
    JSON.stringify(failedRow),
  );
  check(
    "and the row carries the command's own error text",
    failedRow?.error?.message === "compaction failed",
    JSON.stringify(failedRow?.error),
  );

  for (const kind of ["success", "error"]) {
    const commandId = "cmd-e0bf8ecc-1";
    const next = run([
      ...log(kind),
      { type: "compaction/end", seq: 5, data: { compactionId: "cmp-c1", sourceCommandId: commandId, turn: null } },
      { type: "command/run", seq: 6, data: { commandId, name: "status" } },
      { type: "command/done", seq: 7, data: { commandId, kind: "success", text: "ready" } },
    ]);
    check(`a completed ${kind} compaction cannot claim a later command with the same id`, next.at(-1)?.name === "/status");
    check(`a late end after ${kind} does not duplicate the completed marker`,
      next.filter(item => item.type === "compaction" && item.status === "completed").length === 1);
  }

  // A command no compaction claimed is untouched, and its arguments remain the
  // head's second half (see the section above).
  const goal = run([
    { type: "command/run", seq: 1, data: { commandId: "cmd-g1", name: "goal", args: "  ship it  " } },
    { type: "command/done", seq: 2, data: { commandId: "cmd-g1", kind: "success", text: "goal set" } },
  ]);
  check(
    "a command with no compaction still gets its row",
    goal.length === 1 && goal[0]?.name === "/goal",
    JSON.stringify(goal),
  );
  check("and its arguments are the label", goal[0]?.detail?.label === "ship it", JSON.stringify(goal[0]?.detail));
}

console.log("\nthe resolved locale rides on every item the client transforms");
{
  // The client half cannot resolve a locale for itself — the bundle is built for
  // a neutral platform with no `define`, so `process.env` is unreachable. The
  // protocol's free-form `metadata` is the passthrough, and *every* tool-call
  // item has to carry it: the client adopts the locale while transforming a row,
  // and React never re-renders a row that already transformed.
  const builder = new TimelineBuilder();
  const started = builder.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "l1", name: "bash", arguments: { command: "pwd", description: "Where am I" } },
  });
  check(
    "a running call relays the locale the server resolved",
    started[0]?.metadata?.locale === LOCALE,
    JSON.stringify(started[0]?.metadata),
  );
  check(
    "alongside the description it already carried",
    started[0]?.metadata?.description === "Where am I",
    JSON.stringify(started[0]?.metadata),
  );

  const done = builder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "l1", message: { content: [{ type: "text", text: "/tmp" }] } },
  });
  check(
    "the finished row still relays it",
    done[0]?.metadata?.locale === LOCALE,
    JSON.stringify(done[0]?.metadata),
  );

  // A `/command` row goes through the same client transformer, so it needs the
  // hint too: a session whose first row is `/compact` must not be the one that
  // misses it.
  const second = new TimelineBuilder();
  second.consume({ type: "command/run", seq: 1, data: { commandId: "cmd-1", name: "compact" } });
  const command = second.consume({
    type: "command/done",
    seq: 2,
    data: { commandId: "cmd-1", kind: "success", text: "Compacted 3 history items." },
  });
  check(
    "a /command row relays it too",
    command[0]?.metadata?.locale === LOCALE,
    JSON.stringify(command[0]?.metadata),
  );

  // Canceling keeps the row it was built from, metadata included.
  const canceled = new TimelineBuilder();
  canceled.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "l2", name: "bash", arguments: { command: "sleep 9" } },
  });
  const closed = canceled.consume({ type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "aborted" } } });
  check(
    "a canceled row keeps the hint",
    closed[0]?.metadata?.locale === LOCALE,
    JSON.stringify(closed[0]?.metadata),
  );
}

console.log("\nworktree_setup cannot render as an icon over nothing");
{
  // Paseo's protocol has a typed `worktree_setup` detail, but this plugin's own
  // client half replaces the drawing of *every* tool row, and its switch has no
  // case for that type: an unhandled detail type falls to a `default` that
  // leaves the summary, headline and body empty (measured
  // `{summary:"",headline:"",body:"",hasDetail:false}`), because the
  // raw-argument fallback is gated on `type === "unknown"`. So the server must
  // never emit it.
  const setup = runTool(
    "worktree_setup",
    { worktreePath: "/tmp/wt", branchName: "paseo/x", commands: [] },
    "created /tmp/wt",
  ).detail;
  check("it is not the type the client cannot draw", setup.type !== "worktree_setup", setup.type);
  check("it is the raw-argument detail instead", setup.type === "unknown", setup.type);
  check(
    "the call's arguments survive",
    JSON.stringify(setup.input) === '{"worktreePath":"/tmp/wt","branchName":"paseo/x","commands":[]}',
    JSON.stringify(setup.input),
  );
  check("so does its output", setup.output === "created /tmp/wt", JSON.stringify(setup.output));
  // Blank, in the client's own terms: every one of input/output empty. A
  // `worktree_setup` call always carries required arguments, so this holds.
  check(
    "nothing the row draws is empty",
    setup.input !== null &&
      typeof setup.input === "object" &&
      Object.keys(setup.input).length > 0 &&
      setup.output !== null &&
      setup.output !== "",
    JSON.stringify({ input: setup.input, output: setup.output }),
  );

  const withMeta = runTool(
    "worktree_setup",
    { worktreePath: "/tmp/wt" },
    "log",
    { branchName: "paseo/x" },
  );
  check(
    "a presentationMeta still rides along for a client that learns the shape",
    itemMeta(withMeta)?.branchName === "paseo/x",
    JSON.stringify(itemMeta(withMeta)),
  );
}

console.log("\nevery detail type the server can emit is one the client draws");
{
  // A copy of the `switch (type)` in `client/tool-call-data.ts`, on purpose: that
  // switch is the contract, and a provider-side type outside it is a blank row
  // waiting to happen (which is how `worktree_setup` was found). If the client
  // gains a branch, add it here; nothing else in this file has to change.
  const DRAWABLE = new Set([
    "shell",
    "read",
    "write",
    "edit",
    "search",
    "fetch",
    "sub_agent",
    "plain_text",
    "plan",
    "unknown",
  ]);
  const names = [
    "bash",
    "pwsh",
    "read",
    "write",
    "edit",
    "grep",
    "glob",
    "web_search",
    "web_fetch",
    "todo_write",
    "ask_user_question",
    "exit_plan_mode",
    "subagent",
    "worktree_setup",
    "read_image",
    "job_kill",
    "skill",
    "mcp__paseo__list_workspaces",
  ];
  for (const name of names) {
    const detail = runTool(name, { a: 1 }, "out").detail;
    check(`${name}: ${detail.type} is drawable`, DRAWABLE.has(detail.type), detail.type);
  }
}

console.log("\na /command row's second half is its arguments");
{
  // The head reads `label · summary`, and `item.name` is already `/name`: the
  // old `detail.label = "/name"` printed the command twice (`/compact ·
  // /compact`). The arguments are the one part of the line the head does not
  // already show, and `/compact` has none.
  const builder = new TimelineBuilder();
  builder.consume({ type: "command/run", seq: 1, data: { commandId: "cmd-1", name: "compact", args: "" } });
  const done = builder.consume({
    type: "command/done",
    seq: 2,
    data: { commandId: "cmd-1", kind: "success", text: "Compacted 3 history items." },
  });
  check(
    "an argument-less command labels its row with an empty string",
    done[0]?.detail?.label === "",
    JSON.stringify(done[0]?.detail),
  );
  check("the command itself is still the row's name", done[0]?.name === "/compact", JSON.stringify(done[0]?.name));
  check(
    "and the output is still carried",
    done[0]?.detail?.text === "Compacted 3 history items.",
    JSON.stringify(done[0]?.detail),
  );

  const withArgs = new TimelineBuilder();
  withArgs.consume({ type: "command/run", seq: 1, data: { commandId: "cmd-2", name: "goal", args: "  ship the renderer  " } });
  const goal = withArgs.consume({
    type: "command/done",
    seq: 2,
    data: { commandId: "cmd-2", kind: "success", text: "goal set" },
  });
  check(
    "a command's arguments are trimmed into the label",
    goal[0]?.detail?.label === "ship the renderer",
    JSON.stringify(goal[0]?.detail),
  );

  const odd = new TimelineBuilder();
  odd.consume({ type: "command/run", seq: 1, data: { commandId: "cmd-3", name: "compact", args: { nope: true } } });
  const oddDone = odd.consume({
    type: "command/done",
    seq: 2,
    data: { commandId: "cmd-3", kind: "success", text: "x" },
  });
  check(
    "a non-string args field degrades to empty, never back to the command",
    oddDone[0]?.detail?.label === "",
    JSON.stringify(oddDone[0]?.detail),
  );

  // A `command/done` whose `command/run` was never seen (a log that starts
  // mid-bracket) still gets a row: the fallback title, and no arguments.
  const orphan = new TimelineBuilder();
  const orphanRow = orphan.consume({
    type: "command/done",
    seq: 1,
    data: { commandId: "cmd-4", kind: "success", text: "x" },
  });
  check(
    "a command whose run event is missing keeps the fallback title and an empty label",
    orphanRow[0]?.name === "/command" && orphanRow[0]?.detail?.label === "",
    JSON.stringify(orphanRow[0]),
  );
}

console.log("\nan image block the bridge stamped becomes its own markdown row");
{
  const imageResult = (callId, blocks, isError) => ({
    type: "tool/result",
    seq: 2,
    data: {
      toolCallId: callId,
      meta: { path: "/tmp/paseo-01.png" },
      message: { content: blocks, ...(isError === true ? { isError: true } : {}) },
    },
  });
  const attachment = (name) => ({
    attachmentId: "sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    mediaType: "image/png",
    bytes: 12344,
    width: 1600,
    height: 1000,
    ...(name === undefined ? {} : { name }),
  });
  /** One `read_image` call plus its result, as the builder sees them. */
  const run = (callId, blocks, isError) => {
    const builder = new TimelineBuilder();
    builder.consume({
      type: "tool/call",
      seq: 1,
      data: { callId, name: "read_image", arguments: { file_path: "/tmp/paseo-01.png" } },
    });
    return builder.consume(imageResult(callId, blocks, isError));
  };

  const out = run("i1", [
    { type: "text", text: "<type>image</type>" },
    { type: "image", attachment: attachment("paseo-01.png"), hostPath: "/tmp/paseo dir/01 image.png" },
  ]);
  const image = out.find((item) => item.type === "assistant_message");
  check(
    "the picture row and the tool row are both there, picture first",
    out.length === 2 && out[0]?.type === "assistant_message" && out[1]?.type === "tool_call",
    JSON.stringify(out.map((item) => item.type)),
  );
  check(
    "the picture row's id is the call plus the block's position, and is its messageId too",
    image?.id === "image:i1:1" && image?.messageId === "image:i1:1",
    JSON.stringify(image),
  );
  check(
    "its text is a markdown image with the path encoded segment by segment",
    image?.text === "![paseo-01.png](file:///tmp/paseo%20dir/01%20image.png)",
    JSON.stringify(image?.text),
  );
  check(
    "the image block's own fields are not carried onto the row",
    image !== undefined && !("attachment" in image) && !("hostPath" in image),
    JSON.stringify(Object.keys(image ?? {})),
  );

  // The schema the plugin subprocess parses every outgoing event with: an
  // `assistant_message` needs a non-empty id/messageId/text, so the row has to
  // survive the boundary rather than only exist in this process.
  const parsed = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s1", item: image });
  check(
    "the picture row survives ProviderEventSchema.parse",
    parsed.item.type === "assistant_message" &&
      parsed.item.text === "![paseo-01.png](file:///tmp/paseo%20dir/01%20image.png)" &&
      parsed.item.messageId === "image:i1:1",
    JSON.stringify(parsed.item),
  );

  // A block the bridge could not stamp — an unresolvable reference — produces no
  // row at all, rather than an empty line or a picture with no source.
  const unstamped = run("i2", [
    { type: "text", text: "<type>image</type>" },
    { type: "image", attachment: attachment("gone.png") },
  ]);
  check(
    "a block with no hostPath adds no row (and no empty line)",
    unstamped.length === 1 && unstamped[0]?.type === "tool_call",
    JSON.stringify(unstamped.map((item) => item.type)),
  );
  check(
    "a result with no image block adds no row",
    run("i3", [{ type: "text", text: "plain output" }]).length === 1,
  );

  // The alt text is the attachment's own name, escaped the way the host escapes
  // it; DSH does not always record a name.
  const alt = run("i4", [
    { type: "image", attachment: { attachmentId: "sha256:x", mediaType: "image/png" }, hostPath: "/tmp/a.png" },
    { type: "image", attachment: attachment("a]b\\c.png"), hostPath: "/tmp/b.png" },
  ]).filter((item) => item.type === "assistant_message");
  check(
    "a nameless attachment is alt-texted Image",
    alt[0]?.text === "![Image](file:///tmp/a.png)",
    JSON.stringify(alt[0]?.text),
  );
  check(
    "a name's ] and \\ are escaped the way the host escapes them",
    alt[1]?.text === "![a\\]b\\\\c.png](file:///tmp/b.png)",
    JSON.stringify(alt[1]?.text),
  );
  check(
    "a second image gets its own block index in the id",
    alt[1]?.id === "image:i4:1",
    JSON.stringify(alt.map((item) => item.id)),
  );

  // The source shape is the host's, byte for byte: percent-encoding per segment
  // (a space or a CJK character would otherwise break the destination) and a
  // `)` escaped so it cannot close the markdown destination early.
  const encoded = run("i5", [
    { type: "image", attachment: attachment("图 片.png"), hostPath: "/tmp/图 片/x.png" },
    { type: "image", attachment: attachment("weird.png"), hostPath: "/tmp/a(b)/c.png" },
  ]).filter((item) => item.type === "assistant_message");
  check(
    "a CJK/space path is percent-encoded segment by segment",
    encoded[0]?.text === "![图 片.png](file:///tmp/%E5%9B%BE%20%E7%89%87/x.png)",
    JSON.stringify(encoded[0]?.text),
  );
  check(
    "a ')' in the path is escaped so the destination does not end early",
    encoded[1]?.text === "![weird.png](file:///tmp/a(b\\)/c.png)",
    JSON.stringify(encoded[1]?.text),
  );

  // A failed result whose content still carries a stamped image keeps it: the
  // block is evidence, not decoration, and the alternative is a silent drop.
  const failedOut = run(
    "i6",
    [{ type: "image", attachment: attachment("kept.png"), hostPath: "/tmp/kept.png" }],
    true,
  );
  check(
    "a failed result with a stamped image still gets its picture row",
    failedOut.length === 2 && failedOut[0]?.text === "![kept.png](file:///tmp/kept.png)",
    JSON.stringify(failedOut.map((item) => item.type)),
  );

  // Replay stability: the same log through two fresh builders produces the same
  // id and the same text, which is what lets Paseo fold/dedup instead of
  // stacking a second copy. Randomizing the id would break exactly that.
  const replayed = run("i7", [
    { type: "image", attachment: attachment("again.png"), hostPath: "/tmp/again.png" },
  ]);
  const replayedAgain = run("i7", [
    { type: "image", attachment: attachment("again.png"), hostPath: "/tmp/again.png" },
  ]);
  check(
    "replaying the same log emits the same id and text (the host then drops the repeat)",
    JSON.stringify(replayed) === JSON.stringify(replayedAgain),
    JSON.stringify(replayed[1]),
  );
}

console.log("an automatic goal round is one compact row, never a user message");
{
  // DSH's round driver queues its continuation prompt as a `user/message`
  // attributed to the goal (`GoalMessageSource`: kind/goalId/revision/round). It
  // must not print as a question nobody asked, and Paseo must not offer to rewind
  // from it: the builder draws one completed row per round instead, with the round
  // in it and the `<goal_round>` prompt text nowhere.
  //
  // The round half of the head is the *server's* copy (`server/locale.ts`), so it
  // is pinned per locale and read through `LOCALE` — the same rule the DSH tool
  // titles above keep.
  const ROUND = {
    "zh-CN": (round) => `第 ${round} 轮`,
    en: (round) => String(round),
  }[LOCALE];
  const prompt = '<goal_round>\nObjective: "SHIP-THE-RENDERER"\nRound: 2/3\n</goal_round>';
  const goalRound = (round = 2, goalId = "goal-1") => ({
    type: "user/message",
    seq: 4,
    data: {
      id: `msg-round-${String(round)}`,
      source: { kind: "goal", goalId, revision: 1, round },
      content: [{ type: "text", text: prompt }],
    },
  });

  const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  const rows = builder.consume(goalRound());
  check("a goal round draws exactly one row", rows.length === 1, JSON.stringify(rows));
  const row = rows[0];
  check(
    "it is a completed tool_call",
    row?.type === "tool_call" && row.status === "completed",
    JSON.stringify(row),
  );
  check("named for the client's label table", row?.name === "goal_round", row?.name);
  check("the id is per goal and round", row?.id === "tool:goal:round:goal-1:2", row?.id);
  check("the callId is per round too", row?.callId === "goal:round:goal-1:2", row?.callId);
  check("the head's summary half is the round", row?.detail?.label === ROUND(2), JSON.stringify(row?.detail));
  // No `icon` key on purpose: the client draws a `plain_text` row that names no
  // glyph with the tool's own (Target, same as `get_goal` and the goal pill).
  // The rendered glyph is pinned by `harness/tool-call-check.cjs`.
  check(
    "it names no protocol icon key (the client draws the tool's own Target)",
    row?.detail?.icon === undefined,
    row?.detail?.icon,
  );
  check(
    "no body: the <goal_round> prompt is not shown",
    row?.detail?.text === undefined,
    JSON.stringify(row?.detail),
  );
  check(
    "the prompt's own text is nowhere in the row",
    !JSON.stringify(row).includes("SHIP-THE-RENDERER") && !JSON.stringify(row).includes("<goal_round>"),
    JSON.stringify(row),
  );
  check("it is not a user message", row?.type !== "user_message");
  check("it carries the locale relay", row?.metadata?.locale === LOCALE, JSON.stringify(row?.metadata));
  check("it has no revert token", row?.revertToken === undefined);

  // The same round is the same row; a new round or a new goal is a new one. This
  // is what lets a reopen rebuild the live rows instead of stacking copies.
  const again = builder.consume(goalRound());
  check(
    "the same round rebuilds the identical row",
    JSON.stringify(again[0]) === JSON.stringify(row),
    JSON.stringify(again[0]),
  );
  const next = builder.consume(goalRound(3));
  check("the next round is a different id", next[0]?.id === "tool:goal:round:goal-1:3", next[0]?.id);
  const otherGoal = builder.consume(goalRound(2, "goal-2"));
  check(
    "a new goal's round 2 never collides with the old goal's",
    otherGoal[0]?.id === "tool:goal:round:goal-2:2",
    otherGoal[0]?.id,
  );

  // What must not become a row: a human prompt (the live path emits its own user
  // row), a round-zero attribution, a missing round, and any other source kind.
  const human = builder.consume({
    type: "user/message",
    seq: 5,
    data: { id: "m-human", source: { kind: "user" }, content: [{ type: "text", text: "hi" }] },
  });
  check("a human message draws no tool row", human.length === 0, JSON.stringify(human));
  for (const source of [
    { kind: "goal", goalId: "goal-1", revision: 1, round: 0 },
    { kind: "goal", goalId: "goal-1", revision: 1 },
    { kind: "paseo" },
    { kind: "skill" },
  ]) {
    const skipped = builder.consume({
      type: "user/message",
      seq: 6,
      data: { id: "m-x", source, content: [{ type: "text", text: "x" }] },
    });
    check(`no row for source ${JSON.stringify(source)}`, skipped.length === 0, JSON.stringify(skipped));
  }

  // A malformed attribution is loud: the builder's own error row, never a silent
  // drop — the round is real, so a row that cannot name it is a bug worth seeing.
  const malformed = builder.consume({
    type: "user/message",
    seq: 7,
    data: { id: "m-bad", source: { kind: "goal", revision: 1, round: 1 }, content: [] },
  });
  check(
    "a goal round without a goal id is a visible error",
    malformed[0]?.type === "error" && /goalId/.test(malformed[0].message),
    JSON.stringify(malformed[0]),
  );

  // A goal phase is durable state, not an in-flight tool: ending the turn must
  // not cancel the round row (the same rule the goal state row keeps).
  const ended = turnEnd(builder, { kind: "aborted" });
  check(
    "turn/end leaves the completed round row alone",
    ended.every((item) => item.id !== "tool:goal:round:goal-1:2"),
    JSON.stringify(ended),
  );
}

console.log("a job_output row carries the background task's title");
{
  const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  builder.consume({
    type: "tool/call",
    seq: 1,
    data: {
      callId: "j1",
      name: "job_output",
      arguments: { job_id: "bash-70c2a55dab7444e6" },
      jobTitle: "查看构建是否已开跑",
    },
  });
  const titled = builder.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "j1", message: { content: [{ type: "text", text: "log\n[status: running]" }] } },
  }).find((item) => item.type === "tool_call");
  check(
    "the task title rides on the row's metadata",
    titled?.metadata?.jobTitle === "查看构建是否已开跑",
    JSON.stringify(titled?.metadata),
  );
  // The boundary: `metadata` is a JSON object in the provider schema, so the key
  // must survive the parse the plugin applies to every outgoing event.
  const parsed = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s1", item: titled });
  check(
    "…and survives ProviderEventSchema.parse",
    parsed.item.metadata?.jobTitle === "查看构建是否已开跑",
    JSON.stringify(parsed.item.metadata),
  );
  // No title is not a title: an id-only row must not invent the key, or the
  // client would read an empty string as a real title.
  const bare = new TimelineBuilder({ warn: (line) => warnings.push(line) });
  bare.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "j2", name: "job_output", arguments: { job_id: "bash-1" } },
  });
  const untitled = bare.consume({
    type: "tool/result",
    seq: 2,
    data: { toolCallId: "j2", message: { content: [{ type: "text", text: "log\n[status: running]" }] } },
  }).find((item) => item.type === "tool_call");
  check(
    "a missing title leaves the key away",
    untitled !== undefined && !("jobTitle" in untitled.metadata),
    JSON.stringify(untitled?.metadata),
  );
}

console.log("the meta survives the plugin's own event schema");
{
  // The plugin subprocess parses every outgoing event with `ProviderEventSchema`
  // before it leaves the process, and `toolCallDetailSchema`'s members are all
  // `.strip()` — a field on `detail` that the schema does not name is deleted,
  // with no error anywhere. That is exactly how the first version of this
  // pass-through was lost: the builder attached `detail.meta`, the parse dropped
  // it, and the client rendered every structured row from the lossy text. So the
  // boundary itself is exercised here, not assumed.
  const item = runTool("read", { file_path: "/repo/src/app.ts" }, "1: const a = 1;", {
    path: "/repo/src/app.ts",
    offset: 1,
    lines: [{ number: 1, text: "const a = 1;" }],
    totalLines: 40,
    lang: "typescript",
  });
  const parsed = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s1", item });

  check(
    "the raw meta is still there after ProviderEventSchema.parse",
    parsed.item.metadata?.presentationMeta?.lines?.[0]?.text === "const a = 1;",
    JSON.stringify(parsed.item.metadata),
  );
  check(
    "the language survives too",
    parsed.item.metadata?.presentationMeta?.lang === "typescript",
    JSON.stringify(parsed.item.metadata?.presentationMeta),
  );
  check(
    "the description and locale keys are not clobbered by it",
    parsed.item.metadata?.locale === LOCALE,
    JSON.stringify(parsed.item.metadata),
  );
  check(
    "the detail arrives without a meta field",
    !("meta" in parsed.item.detail),
    JSON.stringify(Object.keys(parsed.item.detail)),
  );

  // And the pitfall itself, so a future "just put it back on the detail" change
  // fails here rather than silently on a device.
  const withDetailMeta = ProviderEventSchema.parse({
    type: "timeline.item",
    sessionId: "s1",
    item: { ...item, detail: { ...item.detail, meta: { probe: true } } },
  });
  check(
    "a detail-level meta is still stripped (why it lives on metadata)",
    !("meta" in withDetailMeta.item.detail),
    JSON.stringify(Object.keys(withDetailMeta.item.detail)),
  );
}

console.log("\nteam roster metadata (server side)");
{
  const sendCall = (builder) =>
    builder.consume({
      type: "tool/call",
      seq: 1,
      data: { callId: "c1", name: "send_message", arguments: { target: "reviewer", message: "m" } },
    })[0];
  const a = new TimelineBuilder({ teamRoster: new Map([["reviewer", "审查支付"]]) });
  const b = new TimelineBuilder({ teamRoster: new Map([["reviewer", "审查结算"]]) });
  check(
    "two builders keep same-named members apart",
    sendCall(a).metadata?.teamRoster?.reviewer === "审查支付"
      && sendCall(b).metadata?.teamRoster?.reviewer === "审查结算",
    JSON.stringify([sendCall(a).metadata, sendCall(b).metadata]),
  );
  check(
    "the server key and the client parser agree",
    rosterFromMetadata(sendCall(a).metadata)?.get("reviewer") === "审查支付",
    JSON.stringify(sendCall(a).metadata),
  );

  const seeded = new TimelineBuilder({ teamRoster: new Map([["reviewer", "审查支付"]]) });
  seeded.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "s1", name: "spawn_teammate", arguments: { name: "reviewer", prompt: "p" } },
  });
  check(
    "a spawn with a missing description keeps the seeded value",
    sendCall(seeded).metadata?.teamRoster?.reviewer === "审查支付",
    JSON.stringify(sendCall(seeded).metadata),
  );
  seeded.consume({
    type: "tool/call",
    seq: 2,
    data: { callId: "s2", name: "spawn_teammate", arguments: { name: "reviewer", prompt: "p", description: "" } },
  });
  check(
    "an explicit empty description deletes the value",
    sendCall(seeded).metadata?.teamRoster?.reviewer === undefined,
    JSON.stringify(sendCall(seeded).metadata),
  );

  // Only the team tool rows pay for the roster; a bash/command/activity row must
  // not carry it.
  const plain = new TimelineBuilder({ teamRoster: new Map([["reviewer", "审查支付"]]) });
  const bash = plain.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "b1", name: "bash", arguments: { command: "pwd" } },
  })[0];
  check(
    "a non-team row carries no roster",
    !("teamRoster" in (bash.metadata ?? {})),
    JSON.stringify(bash.metadata),
  );

  // The late-sequence case: the row was created while the roster was empty, the
  // roster arrived afterwards, and only `settleRunningTools` gets a chance to
  // stamp it. An existing empty `teamRoster` must be replaced, not treated as
  // "already labelled".
  const running = new TimelineBuilder();
  const started = running.consume({
    type: "tool/call",
    seq: 1,
    data: { callId: "r1", name: "send_message", arguments: { target: "reviewer", message: "m" } },
  })[0];
  check(
    "a send row created with no roster starts with an empty snapshot",
    started?.metadata?.teamRoster !== undefined && Object.keys(started.metadata.teamRoster).length === 0,
    JSON.stringify(started?.metadata),
  );
  running.setTeamRoster(new Map([["reviewer", "审查支付"]]));
  const settled = running.settleRunningTools()[0];
  check(
    "settleRunningTools replaces an empty snapshot with the late roster",
    settled?.metadata?.teamRoster?.reviewer === "审查支付" && settled?.status === "canceled",
    JSON.stringify(settled),
  );
}

console.log("\nteam roster on a child session row");
{
  const { DshChildSession } = require("./server/session.js");
  const emitted = [];
  const child = new DshChildSession({
    id: "roster-child",
    nativeId: "roster-child-native",
    subsession: true,
    cwd: process.cwd(),
    closed: () => false,
    emit: (event) => emitted.push(event),
    log() {},
    resolvePermission() {},
  });
  child.setTeamRoster(new Map([["reviewer", "子会话名册"]]));
  // The parent sync fires on every tool row and may carry an empty snapshot.
  // That is "unknown", not "child has no members": the child's own label stays.
  child.mergeTeamRoster(new Map());
  child.event({
    type: "tool/call",
    data: { callId: "cm1", name: "send_message", arguments: { target: "reviewer", message: "m" } },
  });
  const row = emitted.find((event) => event.type === "timeline.item" && event.item.name === "send_message")?.item;
  check(
    "a child keeps its own roster when the parent sync is empty",
    row?.metadata?.teamRoster?.reviewer === "子会话名册",
    JSON.stringify(row?.metadata),
  );
  // A non-empty parent roster merges: it adds its own entries and must not
  // delete a child-only entry.
  child.mergeTeamRoster(new Map([["parent-only", "父会话说明"]]));
  child.event({
    type: "tool/call",
    data: { callId: "cm2", name: "send_message", arguments: { target: "parent-only", message: "m" } },
  });
  const merged = emitted.filter((event) => event.type === "timeline.item" && event.item.name === "send_message").at(-1)?.item;
  check(
    "a non-empty parent merge adds entries without deleting the child's",
    merged?.metadata?.teamRoster?.reviewer === "子会话名册"
      && merged?.metadata?.teamRoster?.["parent-only"] === "父会话说明",
    JSON.stringify(merged?.metadata),
  );
}

(async () => {
  console.log("\nteam roster: projection without descriptions does not clear live state");
  {
    const dshProcessModule = require("./server/dsh-process.js");
    class FakeRosterProcess {
      constructor() {
        this.events = [];
        this.handlers = undefined;
        this.teamResult = {
          available: true,
          team: { members: [{ name: "reviewer", role: "teammate", phase: "active" }], tasks: [] },
        };
      }
      async start() {}
      async shutdown() {}
      async attachSession(_sessionId, handlers) { this.handlers = handlers; }
      async closeSession() {}
      async usage() { return { available: false }; }
      async history() { return { available: true, events: this.events }; }
      async team() { return this.teamResult; }
      emit(event) { this.handlers.onEvent({ sessionId: "roster-projection", event }); }
    }
    dshProcessModule.DshProcess = FakeRosterProcess;
    const { DshSession } = require("./server/session.js");
    const options = (fakeProcess) => ({
      sessionId: "roster-projection",
      cwd: process.cwd(),
      env: {},
      route: { provider: "fixture", model: "alpha" },
      mode: "build",
      modes: [],
      models: [],
      thinkingOptions: [],
      emit: () => {},
      log() {},
      acquireProcess: async () => ({ process: fakeProcess, reused: false }),
      releaseProcess: () => {},
    });
    const fake = new FakeRosterProcess();
    const collected = [];
    const live = new DshSession({
      ...options(fake),
      emit: (event) => collected.push(event),
    });
    await live.open();
    // A live `list_agents` result is the description source on this path.
    fake.emit({ type: "tool/call", seq: 1, data: { callId: "l1", name: "list_agents", arguments: {} } });
    fake.emit({
      type: "tool/result",
      seq: 2,
      data: { toolCallId: "l1", message: { content: [{ type: "text", text: JSON.stringify([
        { target: "reviewer", role: "teammate", status: "inactive", description: "审查支付" },
      ]) }] } },
    });
    // The real `agentTeam` projection has no description. Calling `team()` must
    // not clear the description the live builder just learned.
    const team = await live.team();
    check(
      "a projection without descriptions leaves the live roster intact",
      Array.isArray(team.team?.members)
        && !("description" in team.team.members[0]),
      JSON.stringify(team.team),
    );
    fake.emit({ type: "tool/call", seq: 3, data: { callId: "m1", name: "send_message", arguments: { target: "reviewer", message: "m" } } });
    fake.emit({
      type: "tool/result",
      seq: 4,
      data: { toolCallId: "m1", message: { content: [{ type: "text", text: '{"sent":true}' }] } },
    });
    const row = collected
      .filter((event) => event.type === "timeline.item" && event.item?.name === "send_message")
      .map((event) => event.item)
      .at(-1);
    check(
      "the send row still carries the live description after the projection read",
      row?.metadata?.teamRoster?.reviewer === "审查支付",
      JSON.stringify(row?.metadata),
    );
  }

  console.log("\nreopen: replayHistory merges historical spawn/list rows into the live builder");
  {
    const dshProcessModule = require("./server/dsh-process.js");
    class FakeRosterProcess {
      constructor() {
        this.events = [];
        this.handlers = undefined;
      }
      async start() {}
      async shutdown() {}
      async attachSession(_sessionId, handlers) { this.handlers = handlers; }
      async closeSession() {}
      async usage() { return { available: false }; }
      async history() { return { available: true, events: this.events }; }
      async team() { return { available: true, team: { members: [{ name: "reviewer", role: "teammate", phase: "active" }], tasks: [] } }; }
      emit(event) { this.handlers.onEvent({ sessionId: "roster-replay", event }); }
    }
    dshProcessModule.DshProcess = FakeRosterProcess;
    const { DshSession } = require("./server/session.js");
    const fake = new FakeRosterProcess();
    fake.events = [
      { type: "turn/start", seq: 1, data: { turn: 1 } },
      { type: "tool/call", seq: 2, data: { callId: "s1", name: "spawn_teammate", arguments: {
        name: "reviewer", description: "审查支付", prompt: "p",
      } } },
      { type: "tool/call", seq: 3, data: { callId: "l1", name: "list_agents", arguments: {} } },
      { type: "tool/result", seq: 4, data: { toolCallId: "l1", message: { content: [{ type: "text", text: JSON.stringify([
        { target: "reviewer", role: "teammate", status: "inactive", description: "审查支付（list）" },
        { target: "observer", role: "teammate", status: "inactive", description: "观察员" },
      ]) }] } } },
      { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "completed" } } },
    ];
    const collected = [];
    const live = new DshSession({
      sessionId: "roster-replay",
      cwd: process.cwd(),
      env: {},
      route: { provider: "fixture", model: "alpha" },
      mode: "build",
      modes: [],
      models: [],
      thinkingOptions: [],
      emit: (event) => collected.push(event),
      log() {},
      acquireProcess: async () => ({ process: fake, reused: false }),
      releaseProcess: () => {},
    });
    await live.open();
    await live.replayHistory();
    // A live row after the replay must read the historical roster merged from
    // the replay builder, even though this live event has no spawn/list row.
    fake.emit({ type: "tool/call", seq: 6, data: { callId: "m2", name: "send_message", arguments: { target: "reviewer", message: "m" } } });
    fake.emit({
      type: "tool/result",
      seq: 7,
      data: { toolCallId: "m2", message: { content: [{ type: "text", text: '{"sent":true}' }] } },
    });
    const row = collected
      .filter((event) => event.type === "timeline.item" && event.item?.name === "send_message")
      .map((event) => event.item)
      .at(-1);
    check(
      "a live send after replay carries the historical spawn/list roster",
      row?.metadata?.teamRoster?.reviewer === "审查支付（list）"
        && row?.metadata?.teamRoster?.observer === "观察员",
      JSON.stringify(row?.metadata),
    );
  }

  console.log("\nteam roster: DSH 0.2.2-rc.3's `subagent/catalog` v3 is the label source");
  {
    // The shape measured on rc.3 (session `829f05cd`; one fact per child, all
    // version 3). `name` is the wire target `send_message` / `interrupt_agent`
    // address, `label` is the Chinese description the row must show. The old
    // `spawn_teammate` / `list_agents` JSON path is gone on rc.3 (its
    // `list_agents` answers plain text lines), so without this fact the roster
    // stays empty and every row falls back to the English target — silently.
    //
    // `drop` removes a key outright, so "absent" is asserted rather than
    // "present but undefined"; a JSON round trip never produces the latter.
    const catalog = (overrides = {}, drop = [], seq = 1) => {
      const data = {
        version: 3,
        childId: "a10482c8-d1e6-418a-8325-0c2cb29fcc49",
        childCreatedAt: 1794682647233,
        mode: "continuable",
        label: "删除子代理行第二行短名",
        name: "impl-oneshot",
        ...overrides,
      };
      for (const key of drop) delete data[key];
      return { type: "subagent/catalog", seq, data };
    };
    const sendRow = (builder, target = "impl-oneshot", seq = 9) =>
      builder.consume({
        type: "tool/call",
        seq,
        data: { callId: `s-${target}-${seq}`, name: "send_message", arguments: { target, message: "m" } },
      })[0];
    const labels = (row) => row?.metadata?.teamRoster;

    // 1. The fact itself is not a row; the next send row carries the label.
    const live = new TimelineBuilder();
    const drawn = live.consume(catalog());
    const row = sendRow(live);
    check(
      "a v3 catalog fact draws no row and labels the next send_message row",
      drawn.length === 0 && labels(row)?.["impl-oneshot"] === "删除子代理行第二行短名",
      JSON.stringify({ drawn, metadata: row?.metadata }),
    );
    // ...and the client's own reader — the half that actually decides the row's
    // title — resolves the target to it, while an unknown target still degrades
    // to itself.
    const roster = rosterFromMetadata(row.metadata);
    check(
      "the client reader turns the rc.3 target into its Chinese label",
      labelFor(roster, "impl-oneshot") === "删除子代理行第二行短名"
        && labelFor(roster, "row-probe") === "row-probe",
      JSON.stringify({ known: labelFor(roster, "impl-oneshot"), unknown: labelFor(roster, "row-probe") }),
    );

    // 2. A fact without a label writes nothing — the target stays the label. The
    // *with*-label half is the positive control: it is what makes this assertion
    // fail on the pre-fix builder instead of passing because nothing ever wrote.
    const withLabel = new TimelineBuilder();
    withLabel.consume(catalog({}, [], 1));
    const withoutLabel = new TimelineBuilder();
    withoutLabel.consume(catalog({}, ["label"], 1));
    const missingRow = sendRow(withoutLabel);
    check(
      "a v3 fact with no label writes no entry (the target stays the label)",
      labels(sendRow(withLabel))?.["impl-oneshot"] === "删除子代理行第二行短名"
        && labels(missingRow)?.["impl-oneshot"] === undefined
        && labelFor(rosterFromMetadata(missingRow.metadata), "impl-oneshot") === "impl-oneshot",
      JSON.stringify({ withLabel: labels(sendRow(withLabel)), withoutLabel: labels(missingRow) }),
    );

    // ...and an *explicit* empty string is DSH saying "no description", so a
    // learned label is dropped (`#absorbRosterEntry`'s existing split) and the
    // row falls back to the target rather than keeping a stale description.
    const emptied = new TimelineBuilder();
    emptied.consume(catalog({}, [], 1));
    const before = labels(sendRow(emptied, "impl-oneshot", 9));
    emptied.consume(catalog({ label: "" }, [], 2));
    const afterRow = sendRow(emptied, "impl-oneshot", 10);
    check(
      "an explicitly empty catalog label drops a learned one, back to the target",
      before?.["impl-oneshot"] === "删除子代理行第二行短名"
        && labels(afterRow)?.["impl-oneshot"] === undefined
        && labelFor(rosterFromMetadata(afterRow.metadata), "impl-oneshot") === "impl-oneshot",
      JSON.stringify({ before, after: labels(afterRow) }),
    );

    // 3. A same-name fact may arrive again (the catalog is versioned); the
    // newest non-empty label wins and the map is not duplicated. The valid fact
    // is the positive control for the malformed ones that follow it.
    const versions = new TimelineBuilder();
    versions.consume(catalog({}, [], 1));
    versions.consume(catalog({ label: "修中文名册失效" }, [], 2));
    const versioned = sendRow(versions, "impl-oneshot", 11);
    const entries = Object.entries(labels(versioned) ?? {}).filter(([name]) => name === "impl-oneshot");
    check(
      "a repeated catalog fact keeps one entry and takes the newest label",
      entries.length === 1 && entries[0][1] === "修中文名册失效",
      JSON.stringify(labels(versioned)),
    );

    // 4. Unknown versions and malformed fields are ignored: no throw, no row, no
    // dirty entry. `version: 2` is DSH's older shape (`label` there is the
    // *name* side of an experimental field set) and `version: "3"` is a string —
    // neither may be trusted; a non-string `name` must not create a `String()`
    // target, and a non-string label must not be coerced.
    const bad = [
      catalog({ version: 2 }, [], 1),
      catalog({ version: "3" }, [], 1),
      catalog({}, ["version"], 1),
      catalog({ name: 42 }, [], 1),
      catalog({}, ["name"], 1),
      catalog({ name: "" }, [], 1),
      catalog({ label: 7 }, [], 1),
      catalog({ label: ["x"] }, [], 1),
    ];
    let threw = null;
    let badDrawn = 0;
    const dirty = [];
    for (const event of bad) {
      try {
        badDrawn += new TimelineBuilder().consume(event).length;
        const builder = new TimelineBuilder();
        builder.consume(event);
        const badRow = sendRow(builder, "impl-oneshot", 1);
        const entriesHere = Object.keys(labels(badRow) ?? {});
        if (entriesHere.length > 0) dirty.push({ event: event.data.version, entriesHere });
        // A taken-over target must still render itself, never a blank head.
        if (labelFor(rosterFromMetadata(badRow.metadata), "impl-oneshot") !== "impl-oneshot") {
          dirty.push({ event: event.data.version, label: labelFor(rosterFromMetadata(badRow.metadata), "impl-oneshot") });
        }
      } catch (error) {
        threw = error instanceof Error ? error.message : String(error);
        break;
      }
    }
    const validControl = new TimelineBuilder();
    validControl.consume(catalog({}, [], 1));
    check(
      "a non-v3 or malformed catalog fact is ignored: no row, no throw, no dirty entry",
      threw === null && badDrawn === 0 && dirty.length === 0
        && labels(sendRow(validControl))?.["impl-oneshot"] === "删除子代理行第二行短名",
      JSON.stringify({ threw, badDrawn, dirty }),
    );
  }

  console.log("\nreopen: rc.3 catalog facts in the stored log restore the labels");
  {
    const dshProcessModule = require("./server/dsh-process.js");
    class FakeCatalogProcess {
      constructor() {
        this.events = [];
        this.handlers = undefined;
      }
      async start() {}
      async shutdown() {}
      async attachSession(_sessionId, handlers) { this.handlers = handlers; }
      async closeSession() {}
      async usage() { return { available: false }; }
      async history() { return { available: true, events: this.events }; }
      async team() { return { available: false }; }
      emit(event, sessionId = "roster-catalog-replay") {
        this.handlers.onEvent({ sessionId, event });
      }
    }
    dshProcessModule.DshProcess = FakeCatalogProcess;
    const { DshSession } = require("./server/session.js");
    const fake = new FakeCatalogProcess();
    // A stored log from rc.3: the catalog fact sits between the turn bracket and
    // the `send_message` row it labels. This is the path a plugin reload takes
    // (the fact is durable in the *parent's* log), so it is the regression
    // sentinel for "the roster survives a restart".
    fake.events = [
      { type: "turn/start", seq: 1, data: { turn: 1 } },
      { type: "subagent/catalog", seq: 2, data: {
        version: 3,
        childId: "a10482c8-d1e6-418a-8325-0c2cb29fcc49",
        childCreatedAt: 1794682647233,
        mode: "continuable",
        label: "删除子代理行第二行短名",
        name: "impl-oneshot",
      } },
      { type: "tool/call", seq: 3, data: { callId: "h1", name: "send_message", arguments: { target: "impl-oneshot", message: "m" } } },
      { type: "tool/result", seq: 4, data: { toolCallId: "h1", message: { content: [{ type: "text", text: '{"sent":true}' }] } } },
      { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "completed" } } },
    ];
    const collected = [];
    const live = new DshSession({
      sessionId: "roster-catalog-replay",
      cwd: process.cwd(),
      env: {},
      route: { provider: "fixture", model: "alpha" },
      mode: "build",
      modes: [],
      models: [],
      thinkingOptions: [],
      emit: (event) => collected.push(event),
      log() {},
      acquireProcess: async () => ({ process: fake, reused: false }),
      releaseProcess: () => {},
    });
    await live.open();
    await live.replayHistory();
    const sendRows = () =>
      collected
        .filter((event) => event.type === "timeline.item" && event.item?.name === "send_message")
        .map((event) => event.item);
    const replayed = sendRows().at(-1);
    check(
      "a reopened session's replayed send_message row carries the rc.3 label",
      replayed?.metadata?.teamRoster?.["impl-oneshot"] === "删除子代理行第二行短名"
        && labelFor(rosterFromMetadata(replayed.metadata), "impl-oneshot") === "删除子代理行第二行短名",
      JSON.stringify(replayed?.metadata),
    );
    // The replay builder's roster is merged into the live one, so a row built
    // *after* the replay (no catalog of its own) still reads it.
    fake.emit({ type: "tool/call", seq: 6, data: { callId: "h2", name: "send_message", arguments: { target: "impl-oneshot", message: "m" } } });
    const afterReplay = sendRows().at(-1);
    check(
      "a live send after the replay keeps the rc.3 label",
      afterReplay?.metadata?.teamRoster?.["impl-oneshot"] === "删除子代理行第二行短名",
      JSON.stringify(afterReplay?.metadata),
    );
  }

  console.log("\nlive catalog fact: a child builder follows the parent roster");
  {
    // The catalog is written to the *parent's* log, so a child's own
    // `send_message` row never sees the event. `#syncChildRosters()` is what
    // mirrors it — and it used to fire only for `tool/call` / `tool/result`,
    // which left a subagent's own rows on the English target.
    const dshProcessModule = require("./server/dsh-process.js");
    class FakeChildProcess {
      constructor() {
        this.handlers = undefined;
      }
      async start() {}
      async shutdown() {}
      async attachSession(_sessionId, handlers) { this.handlers = handlers; }
      async closeSession() {}
      async usage() { return { available: false }; }
      async history() { return { available: false }; }
      async team() { return { available: false }; }
      emit(event, sessionId = "roster-child-sync") {
        this.handlers.onEvent({ sessionId, event });
      }
      openChild(payload) {
        this.handlers.onChildOpened(payload);
      }
    }
    dshProcessModule.DshProcess = FakeChildProcess;
    const { DshSession } = require("./server/session.js");
    const fake = new FakeChildProcess();
    const collected = [];
    const live = new DshSession({
      sessionId: "roster-child-sync",
      cwd: process.cwd(),
      env: {},
      route: { provider: "fixture", model: "alpha" },
      mode: "build",
      modes: [],
      models: [],
      thinkingOptions: [],
      subsession: true,
      emit: (event) => collected.push(event),
      log() {},
      acquireProcess: async () => ({ process: fake, reused: false }),
      releaseProcess: () => {},
    });
    await live.open();
    // The provider marks the root ready once Paseo's session is open; without it
    // every native child notice is buffered (`#onChildOpened`'s gate).
    live.markRootReady();
    fake.openChild({ sessionId: "child-native-1", parentSessionId: "roster-child-sync", mode: "continuable", label: "子代理任务" });
    const childRow = (target) => {
      fake.emit({ type: "tool/call", data: {
        callId: `child-${target}-${collected.length}`,
        name: "send_message",
        arguments: { target, message: "m" },
      } }, "child-native-1");
      return collected
        .filter((event) => event.type === "timeline.item" && event.item?.name === "send_message")
        .map((event) => event.item)
        .at(-1);
    };
    // Before the catalog the child only knows the target…
    const unlabelled = childRow("impl-oneshot");
    // …then the parent's rc.3 fact arrives and the next child row carries it.
    fake.emit({ type: "subagent/catalog", data: {
      version: 3,
      childId: "a10482c8-d1e6-418a-8325-0c2cb29fcc49",
      childCreatedAt: 1794682647233,
      mode: "continuable",
      label: "删除子代理行第二行短名",
      name: "impl-oneshot",
    } });
    const labelled = childRow("impl-oneshot");
    check(
      "a live catalog fact reaches the child's send_message row",
      labelFor(rosterFromMetadata(unlabelled?.metadata), "impl-oneshot") === "impl-oneshot"
        && labelled?.metadata?.teamRoster?.["impl-oneshot"] === "删除子代理行第二行短名"
        && labelFor(rosterFromMetadata(labelled.metadata), "impl-oneshot") === "删除子代理行第二行短名",
      JSON.stringify({ unlabelled: unlabelled?.metadata, labelled: labelled?.metadata }),
    );
  }

  console.log("a failed tool's error identity rides on metadata, only when DSH sends it");
  {
    // DSH's `tool/result` carries `error?: {name, code, reason?}` — the same
    // shape on rc.1 and rc.3. The row must relay it on `metadata`, not on the
    // detail: `ProviderEventSchema.parse` strips unknown detail fields at the
    // plugin process boundary (asserted below), so a detail copy would never
    // reach Paseo. `reason` is DSH's raw user-facing detail, which the client
    // only prints when the result text is empty.
    const fail = (error, isError = true) => {
      const builder = new TimelineBuilder({ warn: (line) => warnings.push(line) });
      builder.consume({
        type: "tool/call",
        seq: 1,
        data: { callId: "f1", name: "bash", arguments: { command: "ls" } },
      });
      return builder
        .consume({
          type: "tool/result",
          seq: 2,
          data: {
            toolCallId: "f1",
            message: { content: [{ type: "text", text: "Error: tool failed" }], ...(isError ? { isError: true } : {}) },
            ...(error === undefined ? {} : { error }),
          },
        })
        .find((item) => item.type === "tool_call");
    };

    const row = fail({ name: "ApprovalError", code: "APPROVAL_REJECTED", reason: 'the user rejected tool "bash"' });
    check("the code lands on metadata", row?.metadata?.errorCode === "APPROVAL_REJECTED", JSON.stringify(row?.metadata));
    check("the error class lands on metadata", row?.metadata?.errorName === "ApprovalError", JSON.stringify(row?.metadata));
    check(
      "the raw reason lands on metadata",
      row?.metadata?.errorReason === 'the user rejected tool "bash"',
      JSON.stringify(row?.metadata),
    );
    check("the row still fails", row?.status === "failed");
    check(
      "and the identity is not on the detail",
      row?.detail !== null && !("code" in row.detail) && !("name" in row.detail) && !("reason" in row.detail),
      JSON.stringify(row?.detail),
    );

    // Empty values are omitted keys, not empty strings: the client's "no
    // identity" state is the missing key, so a daemon that sends fewer fields
    // cannot look like it sent empty ones.
    const codeOnly = fail({ code: "UNKNOWN_TOOL" });
    check("no name → no errorName key", !("errorName" in (codeOnly?.metadata ?? {})), JSON.stringify(codeOnly?.metadata));
    check("no reason → no errorReason key", !("errorReason" in (codeOnly?.metadata ?? {})), JSON.stringify(codeOnly?.metadata));
    check("…the code is still there", codeOnly?.metadata?.errorCode === "UNKNOWN_TOOL");
    const allEmpty = fail({ code: "", name: "", reason: "" });
    check(
      "empty strings add no identity keys at all",
      !("errorCode" in allEmpty.metadata) && !("errorName" in allEmpty.metadata) && !("errorReason" in allEmpty.metadata),
      JSON.stringify(allEmpty.metadata),
    );
    // Only a failed row gets the identity, even if a dirty payload sends one:
    // a completed item must never be dressed up as a failure.
    const successWithError = fail({ code: "APPROVAL_REJECTED" }, false);
    check(
      "a completed row carries no identity",
      !("errorCode" in successWithError.metadata),
      JSON.stringify(successWithError.metadata),
    );

    const parsed = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s1", item: row });
    check(
      "the identity survives ProviderEventSchema.parse",
      parsed.item.metadata?.errorCode === "APPROVAL_REJECTED" && parsed.item.metadata?.errorName === "ApprovalError",
      JSON.stringify(parsed.item.metadata),
    );
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
