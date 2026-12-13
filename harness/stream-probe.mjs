#!/usr/bin/env node
/**
 * End-to-end streaming probe for `dsh --profile paseo`.
 *
 * Drives the installed bridge directly, without Paseo in the loop, and records
 * when live assistant snapshots arrive relative to the durable
 * `assistant/message`. This is the check that the bridge really subscribes to
 * DSH's transient `agent/assistant-stream` frames: the plugin-level check can
 * only prove the folding once a snapshot exists.
 *
 * Usage: node harness/stream-probe.mjs ["prompt text"]
 *
 * Profile isolation: by default the probe clones the profile named by
 * DSH_PASEO_PROFILE (default `paseo`) into a throwaway DSH_HOME, so the live
 * `~/.dsh` is never written. Pass `--allow-real-profile` to use the live home
 * instead; an explicit `DSH_HOME=<dir>` is used as-is. The first output line
 * names the mode.
 *
 * It asserts:
 *   1. several `paseo/assistant-delta` frames arrive before the durable message
 *   2. the snapshots grow monotonically and the last one covers the durable text
 *   3. the first snapshot arrives well before the durable one (not one lump)
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { resolveDshCommand } from "../paseo-plugin/server/dsh-command.mjs";

const require = createRequire(import.meta.url);
const { announceDshHome, prepareDshHome } = require("./isolated-dsh-home.cjs");
const { classifyRouteOutcome, projectTimelineLikePaseo } = require("./harness-gates.cjs");

const PROFILE = process.env.DSH_PASEO_PROFILE ?? "paseo";
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const PROMPT =
  positional[0] ??
  "Explain how a hash table handles collisions, in about 150 words. Do not use any tools.";

let runMode;
try {
  runMode = prepareDshHome({ script: "stream-probe", profile: PROFILE });
} catch (error) {
  console.error(`stream-probe: ${error.message}`);
  process.exit(2);
}
announceDshHome(runMode);

const launch = resolveDshCommand(process.env.DSH_BINARY ?? "dsh", process.env, process.cwd());
const child = spawn(launch.command, [...launch.args, "--profile", PROFILE], {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
  windowsHide: true,
});

const pending = new Map();
let nextId = 1;
let buffer = "";
const startedAt = Date.now();
const snapshots = new Map();
let deltas = [];
let durable = null;
let durableAt = -1;
let prompting = false;
const beforeReceipt = [];
let promptMessageId = null;
let openTurn = null;
let targetTurn = null;
let turnEnd = null;
let deadline = Infinity;
let failed = null;

const at = (elapsed = Date.now() - startedAt) => (elapsed / 1000).toFixed(2).padStart(6);

function send(frame) {
  child.stdin.write(`${JSON.stringify(frame)}\n`);
}

function request(method, params, timeoutMs = 180000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout: ${method}`));
    }, timeoutMs).unref();
  });
}

function observe(event, elapsed) {
  if (turnEnd !== null) return;
  const { turn, step } = event?.data ?? {};
  if (targetTurn === null) {
    if (event?.type === "turn/start") openTurn = Number.isSafeInteger(turn) ? turn : null;
    if (event?.type === "turn/end" && turn === openTurn) openTurn = null;
    if (event?.type === "user/message" && event.data?.id === promptMessageId) {
      if (openTurn === null) failed = "prompt user/message outside an open turn";
      else targetTurn = openTurn;
    }
    return;
  }
  if (turn === targetTurn) {
    if (event.type === "turn/end") {
      const reason = event.data.reason;
      turnEnd = reason?.kind ?? "unknown";
      if (turnEnd === "error") failed = reason.error?.message ?? "turn error";
      return;
    }
    if (!Number.isSafeInteger(step)) return;
    if (event.type === "assistant/attempt") {
      snapshots.delete(step);
      return;
    }
    if (event.type === "paseo/assistant-delta") {
      const { text = "", reasoning = "" } = event.data;
      if (typeof text !== "string" || typeof reasoning !== "string") {
        failed = "invalid assistant snapshot";
        return;
      }
      if (event.data.text === "" && snapshots.get(step)?.some((delta) => delta.text)) {
        failed = "assistant text reset to empty";
      }
      const fields = `${reasoning !== "" ? "r" : ""}${text !== "" ? "t" : ""}` || "-";
      if (fields === "-") return;
      if (!snapshots.has(step)) snapshots.set(step, []);
      snapshots.get(step).push({ at: elapsed, text, reasoning, turn, step, fields });
      console.log(
        `  ${at(elapsed)}s  delta[${fields}]  r=${String(reasoning.length).padStart(5)} t=${String(text.length).padStart(5)}  ${JSON.stringify(text.slice(-30))}`,
      );
      return;
    }
    if (event.type === "assistant/message") {
      deltas = snapshots.get(step) ?? [];
      snapshots.delete(step);
      if (event.data.interrupted) failed = "interrupted assistant message";
      durable = (event.data?.message?.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      durableAt = elapsed;
      console.log(`  ${at(elapsed)}s  DURABLE assistant/message (${durable.length} chars)`);
      return;
    }
  }
}

function handleFrame(frame) {
  if (frame.method === "session.event") {
    const now = Date.now();
    if (!prompting || frame.params?.sessionId !== sessionId || now >= deadline) return;
    const { event } = frame.params;
    if (promptMessageId === null) beforeReceipt.push({ event, elapsed: now - startedAt });
    else observe(event, now - startedAt);
    return;
  }
  if (frame.id !== undefined && typeof frame.id === "number") {
    const entry = pending.get(frame.id);
    if (entry === undefined) return;
    pending.delete(frame.id);
    if (frame.error !== undefined) entry.reject(new Error(frame.error.message ?? "request failed"));
    else entry.resolve(frame.result);
  }
}

function failBridge(error) {
  failed = error.message;
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
}
child.on("error", failBridge);
child.stdin.on("error", failBridge);
child.on("close", (code) => {
  if (turnEnd === null || pending.size > 0) failBridge(new Error(`bridge closed (exit ${code})`));
});

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    handleFrame(frame);
  }
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  for (const line of chunk.split("\n")) if (line.trim() !== "") console.log(`  [dsh] ${line}`);
});

const sessionId = `stream-probe-${Date.now()}`;
const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

/**
 * The plugin folds each delta into items (reasoning when present, assistant
 * when present, both under stable ids and `messageId === id`), and Paseo turns
 * a same-id snapshot into the prefix delta of a row, concatenating only
 * adjacent same-type rows. Replaying those two rules answers the only question
 * that matters: does the user see one growing message per type, or fragments?
 */
function projectLikePaseo(deltas, turnId) {
  const items = [];
  for (const d of deltas) {
    if (d.reasoning !== "") items.push({ type: "reasoning", id: `reasoning:${d.turn}:${d.step}`, text: d.reasoning });
    if (d.text !== "") {
      const id = `assistant:${d.turn}:${d.step}`;
      items.push({ type: "assistant_message", id, messageId: id, text: d.text });
    }
  }
  return projectTimelineLikePaseo(items, turnId);
}

try {
  console.log(`  ${at()}s  initialize`);
  // `sessionId` is required: `initialize` pins cwd/route FOR ONE session, and the
  // shared-process bridge refuses a prompt from a session it never initialized.
  await request("initialize", { cwd: process.cwd(), sessionId });
  console.log(`  ${at()}s  prompt (${JSON.stringify(PROMPT.slice(0, 60))}...)`);
  prompting = true;
  const timeoutMs = Number(process.env.DSH_STREAM_TIMEOUT_MS ?? 180000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("invalid DSH_STREAM_TIMEOUT_MS");
  deadline = Date.now() + timeoutMs;
  const receipt = await request("session/prompt", {
    sessionId,
    contentBlocks: [{ type: "text", text: PROMPT }],
  }, timeoutMs);
  if (typeof receipt?.messageId !== "string" || !receipt.messageId.trim()) {
    failed = "session/prompt returned no messageId";
  } else {
    promptMessageId = receipt.messageId;
    for (const { event, elapsed } of beforeReceipt) observe(event, elapsed);
  }
  beforeReceipt.length = 0;

  while (turnEnd === null && failed === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  if (targetTurn === null) failed ??= "no matching prompt user/message in an open turn";
  const outcome = classifyRouteOutcome({ text: durable, failure: failed, turnEnd, timedOut: turnEnd === null });
  const texts = deltas.map((delta) => delta.text).filter((text) => text !== "");
  const nonDecreasing = texts.every((text, index) => index === 0 || text.startsWith(texts[index - 1]));
  const firstAt = deltas[0]?.at ?? -1;

  console.log("");
  check("the target turn completed successfully", outcome.works, `turn=${targetTurn} ${turnEnd ?? outcome.status} ${outcome.error ?? ""}`);
  check(
    "several live snapshots arrived before the durable message",
    deltas.length >= 3,
    `${deltas.length} delta frame(s)`,
  );
  check(
    "snapshots grow monotonically by prefix",
    nonDecreasing && texts.length >= 2,
    texts.length >= 2 ? `${texts[0].length} -> ${texts[texts.length - 1].length} chars` : "(too few)",
  );
  check(
    "the durable message is covered by the last snapshot",
    Boolean(durable?.trim()) && durable === texts.at(-1),
    durable === null ? "(no durable message)" : `durable=${durable.length} last=${texts[texts.length - 1]?.length ?? 0}`,
  );
  check(
    "streaming started well before the step settled",
    deltas.length > 0 && durableAt > firstAt && durableAt - firstAt > 500,
    `first delta at ${(firstAt / 1000).toFixed(2)}s, durable at ${(durableAt / 1000).toFixed(2)}s`,
  );

  // Paseo merges only *adjacent* same-type rows, so the projected result must
  // be one row per type. A frame carrying both halves is fine as long as it is
  // the single transition point; repeated alternation would fragment the answer.
  const projected = projectLikePaseo(deltas, `turn:${targetTurn}`);
  const assistantRows = projected.filter((r) => r.type === "assistant_message");
  const reasoningRows = projected.filter((r) => r.type === "reasoning");
  const both = deltas.filter((d) => d.fields === "rt").length;
  check(
    "Paseo's fold yields one assistant row and one reasoning row",
    assistantRows.length === 1 && reasoningRows.length === 1,
    `${assistantRows.length} assistant row(s), ${reasoningRows.length} reasoning row(s), ${both} transition frame(s)`,
  );
} catch (error) {
  console.error(`  threw: ${error.message}`);
  results.push({ name: "probe ran", pass: false });
} finally {
  child.kill("SIGTERM");
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n  ${results.length - failedCount}/${results.length} passed`);
process.exit(failedCount === 0 ? 0 : 1);
