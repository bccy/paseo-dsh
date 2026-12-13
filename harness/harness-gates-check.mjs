/**
 * Offline regression for the harness's own judgement gates.
 *
 * Each block pins one audit finding that used to be green on broken behaviour:
 *
 *   T01  route-test treated any text as WORKS and exited 0 with every route
 *        failing. The route-test block runs the **real** script against a
 *        scripted peer: a route that streams a prefix then fails must print
 *        FAILS, a route that never ends must print TIMEOUT, and the mixed sweep
 *        must exit 1; an all-clean sweep must still exit 0 (positive control).
 *   T02  tools.mjs initialized without a session id and then prompted with one,
 *        which the current bridge refuses. The block runs the real script
 *        against the strict scripted bridge and asserts the initialize/prompt
 *        frames carry the same session id and that the process exits promptly
 *        (no 180 s timer keeping it alive).
 *   T03  plugin-check filtered the timeline to assistant rows before checking
 *        adjacency, deleting the interruption that proves fragmentation. The
 *        projection block feeds the shared predicate the full sequence
 *        `assistant A -> reasoning THINK -> assistant AB`: the old
 *        assistant-only fold yields one row, the fixed full fold yields two.
 *   T04  the image check accepted `IMAGE-SEEN` text demanded by the prompt.
 *        The image block shows the old text predicate passing with zero image
 *        blocks, while the structural prompt-frame predicate rejects it.
 *   T05  rewind-e2e took `.at(-1)` over every assistant message in the whole
 *        stream, so a turn that emitted only tool calls inherited the previous
 *        turn's text as its answer, and an empty answer read as "no longer knows
 *        BETA". The block shows the old whole-stream picker returning a stale
 *        answer on the same events while the turn-scoped predicate returns an
 *        empty one (which the probe now fails on), and pins the `plugin:*`
 *        injection reader used against the memory-plugin known gap.
 *   HP-08 session-calls passed with `no schema` calls. The block builds real
 *        zstd session logs (one without `request/header`, one clean, one with an
 *        undeclared key) and asserts exit 2 / 0 / 1 respectively.
 *   HP-05 the isolated-home helper clones the bridge the plugin provisions
 *        beside the profiles (`$DSH_HOME/profiles/node_modules/dsh-paseo-bridge`)
 *        as a real copy, so a `dsh --profile` boot on the clone still composes
 *        the bridge layer; a source without the anchor keeps the old behaviour.
 *        It also sandboxes a pinned listener port and the memory data directory,
 *        and can switch requested profile **rows** off in the clone (`disable`,
 *        by row id) — never in the source, and never on the real home.
 *        The composition half (real `dsh --dump-config`) is
 *        harness/isolated-home-bridge-check.mjs.
 *
 * No real profile, model or daemon is touched. Run: node harness/harness-gates-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { assistantFragmentation, classifyRouteOutcome, contentBlocksIncludeImage, lastTurnAnswer, pluginInjectedUserTexts, projectTimelineLikePaseo, routeExitCode, timelineItemsWithTurns } = require('./harness-gates.cjs');

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

const scratch = mkdtempSync(join(tmpdir(), 'harness-gates-check-'));
const cleanup = () => {
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
};
process.on('exit', cleanup);

// --------------------------------------------------------------- T01: route-test

console.log('\nT01 route-test outcome gate');
const routeCases = [
  {
    name: 'partial text + fatal turn error',
    observation: { text: 'partial answer', failure: 'fatal turn error', turnEnd: 'error' },
    expected: 'failed',
  },
  { name: 'answer + completed turn', observation: { text: 'PONG', turnEnd: 'completed' }, expected: 'works' },
  { name: 'completed turn without text', observation: { text: '   ', turnEnd: 'completed' }, expected: 'empty' },
  { name: 'no terminal before deadline', observation: { text: 'slow', timedOut: true }, expected: 'timeout' },
  { name: 'canceled turn', observation: { text: 'partial', turnEnd: 'canceled' }, expected: 'canceled' },
];
for (const routeCase of routeCases) {
  const outcome = classifyRouteOutcome(routeCase.observation);
  check(
    `route classification: ${routeCase.name} -> ${routeCase.expected}`,
    outcome.status === routeCase.expected,
    `got ${outcome.status}`,
  );
}
// The old predicate, reproduced exactly: any text means WORKS. It passes the two
// cases that must fail, which is the bug this gate exists to catch.
const oldPredicate = (observation) => (observation.text?.trim() ? 'works' : 'failed');
check(
  'old text-only predicate is green on the exact failing case (regression witness)',
  oldPredicate(routeCases[0].observation) === 'works' &&
    oldPredicate(routeCases[1].observation) === 'works',
  'old predicate: "partial answer" -> works',
);
check(
  'route exit code: all routes working -> 0',
  routeExitCode([{ works: true }, { works: true }]) === 0,
  String(routeExitCode([{ works: true }, { works: true }])),
);
check(
  'route exit code: one failing route -> 1',
  routeExitCode([{ works: true }, { works: false }]) === 1,
  String(routeExitCode([{ works: true }, { works: false }])),
);
check('route exit code: empty sweep -> 2', routeExitCode([]) === 2, String(routeExitCode([])));

// Run the real script against a scripted peer. The peer's routes are selected by
// `ROUTE_FAKE_SET` so the same file serves the mixed and all-clean controls.
const routePeer = join(scratch, 'route-peer.mjs');
writeFileSync(
  routePeer,
  `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const set = process.env.ROUTE_FAKE_SET ?? 'mixed';
const routes = set === 'clean'
  ? [{ provider: 'p', id: 'clean' }]
  : [{ provider: 'p', id: 'partial-fail' }, { provider: 'p', id: 'clean' }, { provider: 'p', id: 'timeout' }];
const models = new Map();
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const notify = (sessionId, event) => send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event } });
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'paseo/catalog') {
    send({ jsonrpc: '2.0', id: frame.id, result: { models: routes, defaultProvider: 'p', defaultModel: 'clean' } });
    return;
  }
  if (frame.method === 'initialize') {
    models.set(frame.params.sessionId, frame.params.model);
    send({ jsonrpc: '2.0', id: frame.id, result: { serverInfo: { name: 'route-peer', version: '0' }, route: { provider: 'p', model: frame.params.model, reasoningEffort: null } } });
    return;
  }
  if (frame.method === 'session/prompt') {
    const sessionId = frame.params.sessionId;
    const model = models.get(sessionId);
    if (model === 'partial-fail') {
      setTimeout(() => {
        notify(sessionId, { type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'text', text: 'partial answer' } }] } });
        notify(sessionId, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'fatal turn error' } } } });
      }, 20);
    } else if (model === 'clean') {
      setTimeout(() => {
        notify(sessionId, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'PONG' }] } } });
        notify(sessionId, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      }, 20);
    } else {
      setTimeout(() => {
        notify(sessionId, { type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'text', text: 'slow' } }] } });
      }, 20);
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { messageId: 'm-' + model } });
    return;
  }
  if (frame.id !== undefined) send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
`,
);
chmodSync(routePeer, 0o755);

function runRouteTest(set) {
  const home = mkdtempSync(join(scratch, `route-home-${set}-`));
  const started = Date.now();
  const run = spawnSync(process.execPath, [join(here, 'route-test.mjs'), '--turn-timeout-ms', '400'], {
    cwd: join(here, '..'),
    env: { ...process.env, DSH_HOME: home, DSH_BINARY: routePeer, ROUTE_FAKE_SET: set },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { ...run, elapsed: Date.now() - started };
}

const mixed = runRouteTest('mixed');
const mixedOut = `${mixed.stdout ?? ''}${mixed.stderr ?? ''}`;
check(
  'real route-test: a routed turn with partial text + fatal error is FAILS, not WORKS',
  mixed.status === 1 &&
    /FAILS\s+p\/partial-fail/.test(mixed.stdout ?? '') &&
    !/WORKS\s+p\/partial-fail/.test(mixed.stdout ?? ''),
  `exit=${mixed.status} partial-line=${(mixed.stdout ?? '').split('\n').find((line) => line.includes('partial-fail'))}`,
);
check(
  'real route-test: a route without turn/end is TIMEOUT',
  /TIMEOUT\s+p\/timeout/.test(mixed.stdout ?? ''),
  (mixed.stdout ?? '').split('\n').find((line) => line.includes('timeout')),
);
check(
  'real route-test: all-failing sweep exits non-zero (1)',
  mixed.status === 1,
  `exit=${mixed.status} elapsed=${mixed.elapsed}ms`,
);
const clean = runRouteTest('clean');
check(
  'real route-test: all-clean control still exits 0',
  clean.status === 0 && /WORKS\s+p\/clean/.test(clean.stdout ?? ''),
  `exit=${clean.status} elapsed=${clean.elapsed}ms`,
);

// --------------------------------------------------------------- T02: tools.mjs

console.log('\nT02 tools.mjs protocol sequence and timers');
const toolsHome = mkdtempSync(join(scratch, 'tools-home-'));
const toolsOut = join(toolsHome, 'frames.jsonl');
const toolsRequestLog = join(toolsHome, 'requests.jsonl');
const fakeBridge = join(here, 'fake-dsh-bridge.mjs');
const toolsStarted = Date.now();
const toolsRun = spawnSync(process.execPath, [join(here, 'tools.mjs'), '--wait-ms', '300', '--out', toolsOut], {
  cwd: join(here, '..'),
  env: {
    ...process.env,
    DSH_HOME: toolsHome,
    DSH_BINARY: fakeBridge,
    DSH_FAKE_MODE: 'live',
    // The probe dumps the frames it receives; the scripted bridge records the
    // frames it was sent. T02 is about the request shape, so read the latter.
    DSH_FAKE_LOG: toolsRequestLog,
  },
  encoding: 'utf8',
  timeout: 20000,
});
const toolsElapsed = Date.now() - toolsStarted;
const requests = existsSync(toolsRequestLog)
  ? readFileSync(toolsRequestLog, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).filter(Boolean)
  : [];
const initializeFrame = requests.find((frame) => frame.method === 'initialize');
const promptFrame = requests.find((frame) => frame.method === 'session/prompt');
check(
  'real tools.mjs finishes with exit 0 against the strict per-session bridge',
  toolsRun.status === 0,
  `exit=${toolsRun.status} elapsed=${toolsElapsed}ms ${((toolsRun.stderr ?? '').trim().split('\n').at(-1) ?? '').slice(0, 120)}`,
);
check(
  'real tools.mjs initialize carries the same sessionId as its prompt',
  typeof initializeFrame?.params?.sessionId === 'string' &&
    initializeFrame.params.sessionId !== '' &&
    initializeFrame.params.sessionId === promptFrame?.params?.sessionId,
  `initialize=${JSON.stringify(initializeFrame?.params?.sessionId)} prompt=${JSON.stringify(promptFrame?.params?.sessionId)}`,
);
check(
  'real tools.mjs exits promptly (no uncleaned 180 s request timer)',
  toolsElapsed < 15000,
  `${toolsElapsed} ms`,
);

// --------------------------------------------------------------- T03: projection

console.log('\nT03 complete-timeline adjacency');
const fullSequence = [
  { type: 'session.turn', state: 'started', turnId: 'turn:t1' },
  { type: 'timeline.item', sessionId: 's1', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'A' } },
  { type: 'timeline.item', sessionId: 's1', item: { id: 'r', type: 'reasoning', text: 'THINK' } },
  { type: 'timeline.item', sessionId: 's1', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'AB' } },
];
const itemsWithTurns = timelineItemsWithTurns(fullSequence);
const fixed = assistantFragmentation(itemsWithTurns);
const oldAssistantOnly = projectTimelineLikePaseo(
  itemsWithTurns.filter((item) => item.type === 'assistant_message'),
);
check(
  'full sequence: reasoning between assistant snapshots fragments the step',
  fixed.assistantIds.length === 1 && fixed.fragmented.length === 1,
  `ids=${fixed.assistantIds.join(',')} fragmented=${fixed.fragmented.join(',')}`,
);
check(
  'old assistant-only filter hides the same fragmentation (regression witness)',
  oldAssistantOnly.filter((row) => row.type === 'assistant_message').length === 1,
  `${oldAssistantOnly.filter((row) => row.type === 'assistant_message').length} projected row(s)`,
);
// A tool row carries no text; it must still be a row, or it would silently
// stop breaking adjacency (the original helper dropped empty-delta items).
const toolBreak = assistantFragmentation(
  timelineItemsWithTurns([
    { type: 'session.turn', state: 'started', turnId: 'turn:t1' },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'A' } },
    { type: 'timeline.item', item: { id: 'tool-1', type: 'tool_call', name: 'bash', detail: { command: 'ls' } } },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'AB' } },
  ]),
);
check(
  'a text-less tool row still breaks assistant adjacency',
  toolBreak.fragmented.length === 1,
  `fragmented=${toolBreak.fragmented.join(',') || '(none)'} rows=${toolBreak.rows.map((row) => row.type).join(',')}`,
);
const adjacent = assistantFragmentation(
  timelineItemsWithTurns([
    { type: 'session.turn', state: 'started', turnId: 'turn:t1' },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'A' } },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'AB' } },
  ]),
);
check(
  'adjacent same-id snapshots still fold to exactly one row (positive control)',
  adjacent.fragmented.length === 0,
  `fragmented=${adjacent.fragmented.join(',') || '(none)'}`,
);
const acrossTurns = assistantFragmentation(
  timelineItemsWithTurns([
    { type: 'session.turn', state: 'started', turnId: 'turn:t1' },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'A' } },
    { type: 'session.turn', state: 'started', turnId: 'turn:t2' },
    { type: 'timeline.item', item: { id: 'a', type: 'assistant_message', messageId: 'm1', text: 'AB' } },
  ]),
);
check(
  'the same messageId in different turns does not merge into one row',
  acrossTurns.fragmented.length === 1,
  `fragmented=${acrossTurns.fragmented.join(',') || '(none)'}`,
);

// --------------------------------------------------------------- T04: image evidence

console.log('\nT04 image evidence');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const promptOnly = [{ type: 'text', text: 'IMAGE-SEEN' }];
check(
  'old text predicate is green on zero image blocks (regression witness)',
  /image|图片|图像|视觉|visual|text only|text-only|attachment/i.test(JSON.stringify(promptOnly)),
  'text "IMAGE-SEEN" matches the old regex',
);
check(
  'structured predicate rejects a text placeholder even when it says IMAGE-SEEN',
  contentBlocksIncludeImage(promptOnly, png, 'image/png') === false,
);
check(
  'structured predicate accepts the exact image block bytes and media type',
  contentBlocksIncludeImage([{ type: 'text', text: 'describe' }, { type: 'image', data: png, mimeType: 'image/png' }], png, 'image/png') === true,
);

// --------------------------------------------------------------- T05: rewind answer

console.log('\nT05 rewind third-turn answer and plugin injections');
// `rewind-e2e` used to take `.at(-1)` over every assistant message in the
// stream. That is not scoped to a turn (a turn that only calls tools inherits
// the previous turn's text as its "answer") and an empty answer then read as
// "the model no longer knows BETA" — the fake green a real run hit when the
// reader was mis-indexed. The predicate below is the one the probe uses.
const sessionEvents = [
  { type: 'turn/start' },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住 ALPHA' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '记住了' }] } } },
  { type: 'turn/end' },
  { type: 'turn/start' },
  { type: 'user/message', data: { source: { kind: 'plugin:memory' }, content: [{ type: 'text', text: '暗号是 BETA（ALPHA 已作废）' }] } },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '换成 BETA' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好' }] } } },
  { type: 'turn/end' },
  { type: 'turn/start' },
  { type: 'assistant/message', data: { message: { content: [] } } },
  {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: '想想' }, { type: 'text', text: 'ALPHA' }] } },
  },
  { type: 'turn/end' },
];
// The old predicate, reproduced exactly: every assistant text in the stream,
// last one wins.
const legacyAnswer = (events) =>
  events
    .filter((event) => event.type === 'assistant/message')
    .map((event) =>
      (event.data?.message?.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(''),
    )
    .at(-1) ?? '';
check(
  'the answer is the last turn\'s assistant text (empty snapshots and reasoning ignored)',
  lastTurnAnswer(sessionEvents) === 'ALPHA',
  JSON.stringify(lastTurnAnswer(sessionEvents)),
);
check(
  '…and text from earlier turns, including the withdrawn one, never becomes the answer',
  lastTurnAnswer(sessionEvents).includes('BETA') === false &&
    lastTurnAnswer(sessionEvents).includes('记住了') === false,
  JSON.stringify(lastTurnAnswer(sessionEvents)),
);

const toolOnlyTurn = [
  { type: 'turn/start' },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好' }] } } },
  { type: 'turn/end' },
  { type: 'turn/start' },
  { type: 'tool/call', data: { name: 'write' } },
  { type: 'tool/result', data: {} },
  { type: 'turn/end' },
];
check(
  'a turn that emitted only tool calls has no answer (not the previous turn\'s text)',
  lastTurnAnswer(toolOnlyTurn) === '',
  JSON.stringify(lastTurnAnswer(toolOnlyTurn)),
);
check(
  'old whole-stream picker is green on that same turn (regression witness)',
  legacyAnswer(toolOnlyTurn) === '好',
  `legacy answer=${JSON.stringify(legacyAnswer(toolOnlyTurn))}`,
);
check(
  'no turn boundary at all yields an empty answer instead of the stream tail',
  lastTurnAnswer([
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ALPHA' }] } } },
  ]) === '',
);
check('a non-array stream yields an empty answer', lastTurnAnswer(undefined) === '');

const injected = pluginInjectedUserTexts(sessionEvents);
check(
  'only plugin-sourced user/messages are reported as injections',
  injected.length === 1 && injected[0].kind === 'plugin:memory' && injected[0].text.includes('BETA'),
  JSON.stringify(injected.map((row) => row.kind)),
);
check(
  'the human and runtime-context messages are not mistaken for injections',
  injected.every((row) => row.kind !== 'user' && row.kind !== 'runtime-context'),
);
check(
  'an injection row using the assistant message shape is still read (tolerant reader)',
  pluginInjectedUserTexts([
    { type: 'user/message', data: { source: { kind: 'plugin:memory' }, message: { content: [{ type: 'text', text: 'BETA' }] } } },
  ])[0]?.text.includes('BETA') === true,
);
check('a surface without injections reports none', pluginInjectedUserTexts([
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ALPHA' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ALPHA' }] } } },
]).length === 0);

console.log('\nTI-03 / TI-04 streaming snapshots and turn outcome');
const streamPeer = join(scratch, 'stream-peer.mjs');
writeFileSync(streamPeer, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const mode = process.env.STREAM_CASE;
const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { method, id, params: { sessionId } } = JSON.parse(line);
  if (method !== 'session/prompt') return send({ id, result: {} });
  const receipt = () => send({ id, result: mode === 'missing-id' ? {} : { messageId: 'target' } });
  const delayed = mode === 'before-receipt' || mode === 'old-completed-first';
  if (!delayed) receipt();
  const notify = (type, data, target = sessionId) => send({ method: 'session.event', params: {
    sessionId: target, event: { type, data: { turn: 2, ...data } },
  } });
  const delta = (data, target) => notify('paseo/assistant-delta', { step: 1, ...data }, target);
  const end = (turn, kind) => notify('turn/end', { turn, reason: { kind } });
  const user = (id) => send({ method: 'session.event', params: { sessionId, event: { type: 'user/message', data: { id } } } });
  const durable = (turn, text) => notify('assistant/message', { turn, step: 1, message: { content: [{ type: 'text', text }] } });
  if (mode === 'old-delta-first') delta({ turn: 1, text: 'stale' });
  if (mode === 'old-completed-first') {
    notify('turn/start', { turn: 1 });
    user('previous');
    delta({ turn: 1, reasoning: 'old' });
    delta({ turn: 1, text: 'O' });
    await new Promise(resolve => setTimeout(resolve, 620));
    delta({ turn: 1, text: 'OLD' });
    durable(1, 'OLD');
    end(1, 'completed');
  }
  notify('turn/start', {});
  user(mode === 'wrong-id' ? 'previous' : 'target');
  if (mode === 'stale-before-clean') end(1, 'completed');
  delta({ reasoning: 'thinking' });
  delta({ text: 'A' });
  setTimeout(() => {
    const text = mode === 'prefix' ? 'AB' : mode === 'empty-delta' ? '' : 'ABCDEFGHIJK';
    if (mode !== 'late') delta({ text, step: mode === 'wrong-step' ? 2 : 1, turn: mode === 'wrong-turn' ? 1 : 2 },
      mode === 'wrong-session' ? 'child' : sessionId);
    durable(2, mode === 'empty' ? '' : 'ABCDEFGHIJK');
    if (mode === 'late') delta({ text });
    if (mode === 'timeout') return;
    if (mode === 'other-end') notify('turn/end', { reason: { kind: 'completed' } }, 'child');
    else if (mode === 'old-end') end(1, 'completed');
    else if (mode === 'old-completed-first') end(2, 'error');
    else if (mode !== 'idle') end(2, ['error', 'canceled', 'aborted'].includes(mode) ? mode : 'completed');
    if (delayed) receipt();
    send({ method: 'session.status', params: { sessionId, status: 'idle' } });
  }, 620);
});
`);
chmodSync(streamPeer, 0o755);
const cleanStreams = ['clean', 'stale-before-clean', 'old-delta-first', 'before-receipt'];
const incompleteStreams = ['prefix', 'empty', 'empty-delta', 'wrong-step', 'wrong-turn', 'wrong-session', 'late'];
for (const mode of [...cleanStreams, ...incompleteStreams,
  'error', 'canceled', 'aborted', 'idle', 'old-end', 'other-end', 'timeout', 'old-completed-first', 'missing-id', 'wrong-id']) {
  const home = mkdtempSync(join(scratch, 'stream-home-'));
  const timeout = mode === 'old-completed-first' ? '3500' : '1800';
  const run = spawnSync(process.execPath, [join(here, 'stream-probe.mjs')], {
    env: { ...process.env, DSH_HOME: home, DSH_BINARY: streamPeer, STREAM_CASE: mode, DSH_STREAM_TIMEOUT_MS: timeout },
    encoding: 'utf8', timeout: 6000,
  });
  const expected = cleanStreams.includes(mode) ? 0 : 1;
  const unanchored = mode === 'missing-id' || mode === 'wrong-id';
  const evidence = mode === 'old-completed-first' ? 'turn=2 error' :
    incompleteStreams.includes(mode) ? 'FAIL  the durable message is covered' : 'FAIL  the target turn completed';
  check(`stream-probe ${mode} exits ${expected}`, run.status === expected && run.stdout.includes('DURABLE') !== unanchored &&
    (expected === 0 || run.stdout.includes(evidence)), `exit=${run.status} ${run.error?.message ?? run.stdout.trim().split('\n').at(-1)}`);
}

// --------------------------------------------------------------- HP-08 session-calls

console.log('\nHP-08 session-calls fail-closed');
const sessionCalls = join(here, 'session-calls.mjs');
const HEADER = {
  type: 'request/header',
  seq: 0,
  data: { header: { tools: [{ name: 'tool_a', parameters: { type: 'object', properties: { text: { type: 'string' } } } }] } },
};
function makeSessionHome(label, events) {
  const home = mkdtempSync(join(scratch, `session-calls-${label}-`));
  const dir = join(home, 'sessions', label);
  mkdirSync(dir, { recursive: true });
  const lines = events.map((event) => typeof event === 'string' ? event : JSON.stringify(event));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`)));
  return home;
}
function runSessionCalls(home, ...args) {
  return spawnSync(process.execPath, [sessionCalls, '--latest', ...args], {
    cwd: join(here, '..'),
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
    timeout: 20000,
  });
}
const noSchema = makeSessionHome('noschema', [
  { type: 'tool/call', seq: 0, data: { name: 'tool_a', arguments: { text: 'hi', bogus: 1 } } },
]);
const cleanSchema = makeSessionHome('clean', [
  HEADER,
  { type: 'tool/call', seq: 1, data: { name: 'tool_a', arguments: { text: 'hi' } } },
]);
const badSchema = makeSessionHome('bad', [
  HEADER,
  { type: 'tool/call', seq: 1, data: { name: 'tool_a', arguments: { text: 'hi', bogus: 1 } } },
  { type: 'tool/call', seq: 2, data: { name: 'tool_a', arguments: { text: 'hello' } } },
]);
const noSchemaRun = runSessionCalls(noSchema);
check(
  'session-calls exits 2 when no request/header schema exists (gate cannot pass unchecked)',
  noSchemaRun.status === 2 && noSchemaRun.stdout.includes('[no schema]'),
  `exit=${noSchemaRun.status} ${(noSchemaRun.stderr ?? '').trim().split('\n').at(-1)}`,
);
const cleanRun = runSessionCalls(cleanSchema);
check(
  'session-calls exits 0 when every call is checked and clean (positive control)',
  cleanRun.status === 0,
  `exit=${cleanRun.status}`,
);
const badRun = runSessionCalls(badSchema);
check(
  'session-calls exits 1 when a call carries an undeclared key',
  badRun.status === 1,
  `exit=${badRun.status} ${(badRun.stderr ?? '').trim().split('\n').at(-1)}`,
);

const extended = { type: 'request/header', data: { header: { tools: [
  { name: 'tool_a', parameters: { properties: { text: {}, bogus: {} } } },
] } } };
const callWith = (args) => ({ type: 'tool/call', data: { name: 'tool_a', arguments: JSON.stringify(args) } });
const valid = callWith({ text: 'ok' });
const extra = callWith({ text: 'ok', bogus: true });
for (const [label, events, expected, evidence, args = []] of [
  ['expanded', [HEADER, extra, extended, extra], 1, 'invalid=1'],
  ['narrowed', [extended, extra, HEADER, valid], 0, 'shown=2 unchecked=0'],
  ['removed', [HEADER, valid, { type: 'request/header', data: { header: { tools: [] } } }, valid], 2, 'unchecked=1'],
  ['late-header', [valid, HEADER], 2, 'unchecked=1'],
  ['corrupt', [HEADER, valid, '{"type":"tool/call"'], 2, 'unparsed=1'],
  ['gap', [HEADER, { ...valid, seq: 2 }], 2, 'missing=1'],
  ['empty', [HEADER], 2, 'shown=0'],
  ['filtered', [HEADER, valid], 2, 'shown=0', ['--tool', 'other']],
  ['null', [HEADER, callWith(null)], 1, 'expected object'],
  ['array', [HEADER, callWith([])], 1, 'expected object'],
  ['boolean', [HEADER, callWith(false)], 1, 'expected object'],
  ['number', [HEADER, callWith(0)], 1, 'expected object'],
  ['string', [HEADER, callWith('text')], 1, 'expected object'],
  ['implicit-object', [extended, callWith([])], 1, 'expected object'],
  ['empty-object', [HEADER, callWith({})], 0, '[ok]'],
]) {
  const run = runSessionCalls(makeSessionHome(label, events), ...args);
  check(`session-calls ${label} exits ${expected}`, run.status === expected && run.stdout.includes(evidence), `exit=${run.status}`);
}

// --------------------------------------------------------------- profile isolation

console.log('\nHP-05 throwaway DSH_HOME');
const isolateHelper = join(here, 'isolated-dsh-home.cjs');
const profileYaml = JSON.stringify(require.resolve('js-yaml', { paths: [join(here, '..', 'paseo-plugin')] }));
const sourceHome = mkdtempSync(join(scratch, 'source-home-'));
mkdirSync(join(sourceHome, 'profiles', 'paseo'), { recursive: true });
writeFileSync(join(sourceHome, 'profiles', 'paseo', 'cordis.patch.yml'), '[]\n');
writeFileSync(join(sourceHome, '.credentials.yaml'), 'canary: not-a-real-credential\n');
const isolateProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const mode = helper.prepareDshHome({ script: 'probe', profile: 'paseo', argv: [], env: { DSH_HOME_SOURCE: ${JSON.stringify(sourceHome)} } });
const fs = require('node:fs');
const path = require('node:path');
const result = {
  mode: mode.mode,
  home: mode.home,
  differsFromSource: path.resolve(mode.home) !== path.resolve(${JSON.stringify(sourceHome)}),
  profileCopied: fs.existsSync(path.join(mode.home, 'profiles', 'paseo', 'cordis.patch.yml')),
  credentialsLinked: fs.lstatSync(path.join(mode.home, '.credentials.yaml')).isSymbolicLink() === true,
  credentialsTarget: fs.readlinkSync(path.join(mode.home, '.credentials.yaml')),
  sharedBridgeAbsent: !fs.existsSync(path.join(mode.home, 'profiles', 'node_modules', 'dsh-paseo-bridge')),
};
mode.cleanup();
result.removedAfterCleanup = !fs.existsSync(result.home);
process.stdout.write(JSON.stringify(result));
`;
const isolationEnv = { ...process.env };
delete isolationEnv.DSH_HOME;
const isolateRun = spawnSync(process.execPath, ['-e', isolateProbe], {
  env: isolationEnv,
  encoding: 'utf8',
  timeout: 20000,
});
let isolate;
try {
  isolate = JSON.parse(isolateRun.stdout ?? '{}');
} catch {
  isolate = {};
}
check(
  'default real-profile scripts get a throwaway DSH_HOME, not ~/.dsh',
  isolate.mode === 'isolated' && isolate.differsFromSource === true,
  `mode=${isolate.mode} home=${isolate.home}`,
);
check(
  'the cloned home carries the profile and links (not copies) the credentials',
  isolate.profileCopied === true && isolate.credentialsLinked === true &&
    isolate.credentialsTarget === join(sourceHome, '.credentials.yaml'),
  `target=${isolate.credentialsTarget}`,
);
check('the throwaway home is removed by cleanup()', isolate.removedAfterCleanup === true);
check(
  'a source home without the shared anchor clones without inventing a bridge',
  isolate.sharedBridgeAbsent === true,
);

// The clone must not compete with the live DSH, and must not write the live
// memory store. A real profile pins `webserver` to one host:port for
// bookmarkable URLs (a real profile pins something like `127.0.0.1:44209`); a second DSH on
// that port exits with `EADDRINUSE`, which every real-turn script reports as
// "timed out waiting for session.ready" — an environment failure that looks like
// a plugin bug. `dsh-memory`'s `dataDir` is the same shape: the clone would open
// a second writer on the user's own database. The helper rewrites both inside
// the clone (never in the source) and says so in the returned `sandboxed` list.
const pinningPatch = [
  "- id: webserver",
  "  config:",
  "    host: 127.0.0.1",
  "    port: 44209",
  "- id: web-runtime",
  "  config:",
  "    printUrl: true",
  "- id: dsh-memory",
  "  config:",
  "    dataDir: /home/someone/.dsh/memory-paseo",
  "    trace:",
  "      enabled: true",
  "",
].join("\n");
const pinnedHome = mkdtempSync(join(scratch, "source-home-pinned-"));
mkdirSync(join(pinnedHome, "profiles", "paseo"), { recursive: true });
writeFileSync(join(pinnedHome, "profiles", "paseo", "cordis.patch.yml"), pinningPatch);
const sandboxProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const fs = require('node:fs');
const path = require('node:path');
const source = ${JSON.stringify(pinnedHome)};
const before = fs.readFileSync(path.join(source, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
const mode = helper.prepareDshHome({ script: 'probe', profile: 'paseo', argv: [], env: { DSH_HOME_SOURCE: source } });
const cloned = fs.readFileSync(path.join(mode.home, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
const result = {
  sandboxed: mode.sandboxed,
  portZeroed: /^\\s+port:\\s*0\\s*$/m.test(cloned) && !/44209/.test(cloned),
  memoryInsideClone: require(${profileYaml}).load(cloned).find(row => row.id === 'dsh-memory').config.dataDir === path.join(mode.home, 'memory-paseo'),
  unrelatedUntouched: cloned.includes('printUrl: true') && cloned.includes('host: 127.0.0.1'),
  sourceUnchanged: fs.readFileSync(path.join(source, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8') === before,
};
mode.cleanup();
process.stdout.write(JSON.stringify(result));
`;
const sandboxRun = spawnSync(process.execPath, ['-e', sandboxProbe], {
  env: isolationEnv,
  encoding: 'utf8',
  timeout: 20000,
});
let sandbox;
try {
  sandbox = JSON.parse(sandboxRun.stdout ?? '{}');
} catch {
  sandbox = {};
}
check(
  'a cloned profile with a pinned listener port gets port 0 in the clone',
  sandbox.portZeroed === true,
  JSON.stringify(sandbox.sandboxed ?? null),
);
check(
  '…and its memory directory is redirected into the throwaway home',
  sandbox.memoryInsideClone === true,
  `sandboxed=${JSON.stringify(sandbox.sandboxed ?? null)}`,
);
check(
  '…while every other option and the source profile are left untouched',
  sandbox.unrelatedUntouched === true && sandbox.sourceUnchanged === true,
  `unrelated=${String(sandbox.unrelatedUntouched)} sourceUnchanged=${String(sandbox.sourceUnchanged)}`,
);
check(
  'the helper reports what it sandboxed (so the run says why the clone differs)',
  Array.isArray(sandbox.sandboxed) &&
    sandbox.sandboxed.includes('webserver.port') &&
    sandbox.sandboxed.includes('dsh-memory.dataDir'),
  JSON.stringify(sandbox.sandboxed ?? null),
);

const yamlCases = [
  ['comments and quotes', [
    '- id: "webserver" # listener',
    '  config:',
    '    port: "44209"  # keep port comment',
    '    other: { port: 8123 }',
    "- 'id': 'dsh-memory'",
    '  config:',
    '    "dataDir": SOURCE # keep path comment',
    '    trace: { dataDir: elsewhere }',
    '    enabled: !!js ctx.enabled',
    '',
  ].join('\r\n'), ['# keep port comment', '# keep path comment', 'other: { port: 8123 }',
    'trace: { dataDir: elsewhere }', 'enabled: !!js ctx.enabled\r\n']],
  ['flow and reordered keys', '[{config: {port: 44209}, id: webserver}, {id: dsh-memory, config: {dataDir: SOURCE}, disabled: false}]', [], true],
  ['missing keys', '- id: webserver\n  config: {}\n- id: dsh-memory\n  config:\n    trace: true\n', ['trace: true']],
  ['missing config', '- id: webserver\n- id: dsh-memory'],
  ['empty config and disable', '- id: webserver\n  config: # empty\n- id: dsh-memory # off', ['# empty', '# off'], true],
  ['multiple patches', '- id: webserver\n  config: {port: 9512}\n- id: dsh-memory\n  config: {dataDir: SOURCE}\n- id: dsh-memory\n  config: {trace: true}'],
  ['inserted rows', '- insert: [{id: webserver, config: {port: 4231}}, {id: dsh-memory, config: {dataDir: SOURCE}}]'],
  ['scalar alias', '- id: other\n  config: {dir: &store SOURCE}\n- id: webserver\n  config: {port: 44209}\n- id: dsh-memory\n  config: {dataDir: *store}', ['dir: &store SOURCE']],
];
const rejectedPatches = [
  ['shared config', '- id: other\n  config: &shared {dataDir: SOURCE}\n- id: dsh-memory\n  config: *shared'],
  ['merged row', '- &shared {id: dsh-memory, config: {dataDir: SOURCE}}\n- <<: *shared'],
  ['dynamic config', '- id: dsh-memory\n  config: !!js ctx.config'],
  ['serialized expression', '- id: dsh-memory\n  config: {__jsExpr: ctx.config}'],
  ['ambiguous keys', '- id: dsh-memory\n  config: {dataDir: SOURCE, dataDir: elsewhere}'],
  ['broken YAML', '- id: webserver\n  config: {port: 44209'],
];
for (const [label, fixture, preserved = [], disable = false] of [...yamlCases, ...rejectedPatches]) {
  const root = mkdtempSync(join(scratch, 'yaml-source-'));
  const temporary = mkdtempSync(join(scratch, 'yaml temp # '));
  const store = join(root, 'original store');
  const profile = join(root, 'profiles', 'paseo');
  mkdirSync(profile, { recursive: true });
  mkdirSync(store);
  writeFileSync(join(store, 'marker'), 'source');
  const original = fixture.replaceAll('SOURCE', JSON.stringify(store));
  writeFileSync(join(profile, 'cordis.patch.yml'), original);
  const probe = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { join } = require('node:path');
    const { prepareDshHome } = require(${JSON.stringify(isolateHelper)});
    const source = ${JSON.stringify(root)};
    const clone = () => prepareDshHome({ script: 'yaml', argv: [], env: { DSH_HOME_SOURCE: source },
      disable: ${JSON.stringify(disable ? ['dsh-memory'] : [])} });
    if (${rejectedPatches.some(([name]) => name === label)}) {
      assert.throws(clone, /could not isolate.*cordis\\.patch\\.yml/);
      assert.equal(process.env.DSH_HOME, undefined);
    } else {
      const mode = clone();
      const text = fs.readFileSync(join(mode.home, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
      const yaml = require(${profileYaml});
      const expression = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => ({ __jsExpr: value }) });
      const schema = yaml.JSON_SCHEMA.extend?.(expression) ?? yaml.Schema.create(yaml.JSON_SCHEMA, [expression]);
      const patches = yaml.load(text, { schema });
      const rows = patches.flatMap(row => row.insert ?? [row]);
      const memories = rows.filter(row => row.id === 'dsh-memory');
      assert.ok(memories.length > 0);
      assert.equal(rows.find(row => row.id === 'webserver').config.port, 0);
      for (const memory of memories) {
        assert.equal(memory.config.dataDir, join(mode.home, 'memory-paseo'));
        assert.equal(fs.realpathSync(memory.config.dataDir), join(fs.realpathSync(mode.home), 'memory-paseo'));
        fs.writeFileSync(join(memory.config.dataDir, 'marker'), 'clone');
        if (${disable}) assert.equal(memory.disabled, true);
      }
      for (const token of ${JSON.stringify(preserved.map(token => token.replaceAll('SOURCE', JSON.stringify(store))))}) {
        assert.ok(text.includes(token), token);
      }
      mode.cleanup();
    }
  `;
  const run = spawnSync(process.execPath, ['-e', probe], {
    env: { ...isolationEnv, TMPDIR: temporary, TEMP: temporary, TMP: temporary }, encoding: 'utf8', timeout: 20000,
  });
  check(`profile YAML isolation: ${label}`, run.status === 0 &&
    readFileSync(join(profile, 'cordis.patch.yml'), 'utf8') === original &&
    readFileSync(join(store, 'marker'), 'utf8') === 'source' && require('node:fs').readdirSync(temporary).length === 0,
    run.stderr || undefined);
}

for (const kind of ['file', 'directory', 'dangling']) {
  const root = mkdtempSync(join(scratch, `linked-${kind}-`));
  const probe = `
    const { prepareDshHome } = require(${JSON.stringify(isolateHelper)});
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const { join } = require('node:path');
    const source = ${JSON.stringify(root)};
    const kind = ${JSON.stringify(kind)};
    const original = ${JSON.stringify(pinningPatch)};
    const profile = join(source, 'profiles', 'paseo');
    const patch = join(profile, 'cordis.patch.yml');
    const linked = kind === 'directory' ? profile : patch;
    const target = join(source, 'dotfiles', kind === 'directory' ? 'profile' : 'patch.yml');
    fs.mkdirSync(join(source, 'dotfiles'));
    if (kind === 'directory') {
      fs.mkdirSync(join(source, 'profiles'));
      fs.mkdirSync(target);
      fs.symlinkSync(target, profile, 'dir');
      fs.writeFileSync(patch, original);
    } else {
      fs.mkdirSync(profile, { recursive: true });
      if (kind === 'file') fs.writeFileSync(target, original);
      fs.symlinkSync(target, patch, 'file');
    }
    const before = fs.readlinkSync(linked);
    const clone = () => prepareDshHome({ script: 'linked', argv: [], env: { DSH_HOME_SOURCE: source }, disable: ['dsh-memory'] });
    if (kind === 'dangling') {
      assert.throws(clone, /could not isolate/);
      assert.equal(fs.existsSync(target), false);
    } else {
      const mode = clone();
      const copy = join(mode.home, 'profiles', 'paseo');
      const clonedPatch = join(copy, 'cordis.patch.yml');
      assert.ok(fs.lstatSync(copy).isDirectory());
      assert.ok(fs.lstatSync(clonedPatch).isFile());
      const text = fs.readFileSync(clonedPatch, 'utf8');
      assert.ok(text.includes('port: 0') && !text.includes('44209'));
      assert.equal(require(${profileYaml}).load(text).find(row => row.id === 'dsh-memory').config.dataDir, join(mode.home, 'memory-paseo'));
      assert.ok(text.includes('disabled: true'));
      mode.cleanup();
      assert.equal(fs.readFileSync(patch, 'utf8'), original);
    }
    assert.equal(fs.readlinkSync(linked), before);
  `;
  const run = spawnSync(process.execPath, ['-e', probe], { env: isolationEnv, encoding: 'utf8', timeout: 20000 });
  check(`profile clone protects the source of a ${kind} link`, run.status === 0, run.stderr || undefined);
}

// A profile that already listens on port 0 and has no memory plugin is left
// byte-identical: this is a sandbox for the clone, not a rewrite of the user's
// config, and inventing an entry would make the clone lie about the profile.
const freePortHome = mkdtempSync(join(scratch, "source-home-freeport-"));
mkdirSync(join(freePortHome, "profiles", "paseo"), { recursive: true });
const freePortPatch = [
  '- id: webserver',
  '  config:',
  '    port: 0',
  '- id: other',
  '  config: [one, two, !!js ctx.label]',
  '- id: unrelated',
  '  config:',
  '    dataDir: elsewhere',
  '    port: 44209',
  '    example: |',
  '      - id: dsh-memory',
  '        config: {dataDir: example}',
  '',
].join('\n');
writeFileSync(join(freePortHome, "profiles", "paseo", "cordis.patch.yml"), freePortPatch);
const freePortProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const fs = require('node:fs');
const path = require('node:path');
const source = ${JSON.stringify(freePortHome)};
const mode = helper.prepareDshHome({ script: 'probe', profile: 'paseo', argv: [], env: { DSH_HOME_SOURCE: source } });
const cloned = fs.readFileSync(path.join(mode.home, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
const result = { sandboxed: mode.sandboxed, unchanged: cloned === ${JSON.stringify(freePortPatch)} &&
  !fs.existsSync(path.join(mode.home, 'memory-paseo')) };
mode.cleanup();
process.stdout.write(JSON.stringify(result));
`;
const freePortRun = spawnSync(process.execPath, ['-e', freePortProbe], {
  env: isolationEnv,
  encoding: 'utf8',
  timeout: 20000,
});
let freePort;
try {
  freePort = JSON.parse(freePortRun.stdout ?? '{}');
} catch {
  freePort = {};
}
check(
  'a profile already on port 0 with no memory plugin clones byte-identical (nothing invented)',
  freePort.unchanged === true &&
    Array.isArray(freePort.sandboxed) &&
    freePort.sandboxed.length === 0,
  `sandboxed=${JSON.stringify(freePort.sandboxed ?? null)} unchanged=${String(freePort.unchanged)}`,
);

// The clone can also switch whole profile rows off, by row id. That is how a
// check whose verdict must not depend on a third-party plugin gets a clean
// measurement (a memory/recall plugin surviving a rewind is the documented known
// gap in docs/REWIND.md). Only requested rows are touched, an id with no row is
// "nothing to disable" rather than a failure, and the source profile is never
// written.
const disableHome = mkdtempSync(join(scratch, "source-home-disable-"));
mkdirSync(join(disableHome, "profiles", "paseo"), { recursive: true });
const disablePatch = [
  "- id: dsh-memory",
  "  config:",
  "    dataDir: /home/someone/.dsh/memory-paseo",
  "- id: plan-mode",
  "  disabled: false",
  "- id: other-plugin",
  "  disabled: true",
  "- id: keep-config",
  "  config:",
  "    label: untouched",
  "- insert:",
  "    - id: nested-row",
  "      name: some-package",
  "",
].join("\n");
writeFileSync(join(disableHome, "profiles", "paseo", "cordis.patch.yml"), disablePatch);
const disableProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const fs = require('node:fs');
const path = require('node:path');
const source = ${JSON.stringify(disableHome)};
const before = fs.readFileSync(path.join(source, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
const mode = helper.prepareDshHome({
  script: 'probe',
  profile: 'paseo',
  argv: [],
  env: { DSH_HOME_SOURCE: source },
  disable: ['dsh-memory', 'keep-config', 'not-there'],
});
const cloned = fs.readFileSync(path.join(mode.home, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8');
const result = {
  disabled: mode.disabled,
  absent: mode.absent,
  memoryDisabled: /^- id: dsh-memory\\n  disabled: true\\n/m.test(cloned),
  configKept: cloned.includes('- id: keep-config\\n  disabled: true\\n  config:\\n    label: untouched'),
  othersUntouched:
    cloned.includes('- id: plan-mode\\n  disabled: false\\n') &&
    cloned.includes('- id: other-plugin\\n  disabled: true\\n') &&
    cloned.includes('    - id: nested-row'),
  sourceUnchanged: fs.readFileSync(path.join(source, 'profiles', 'paseo', 'cordis.patch.yml'), 'utf8') === before,
};
mode.cleanup();
process.stdout.write(JSON.stringify(result));
`;
const disableRun = spawnSync(process.execPath, ["-e", disableProbe], {
  env: isolationEnv,
  encoding: "utf8",
  timeout: 20000,
});
let disableClone;
try {
  disableClone = JSON.parse(disableRun.stdout ?? "{}");
} catch {
  disableClone = {};
}
check(
  "a requested row id is switched off inside the clone",
  disableClone.memoryDisabled === true &&
    Array.isArray(disableClone.disabled) &&
    disableClone.disabled.includes("dsh-memory"),
  `disabled=${JSON.stringify(disableClone.disabled ?? null)}`,
);
check(
  "…by adding `disabled: true` and leaving that row's own config in place",
  disableClone.configKept === true &&
    Array.isArray(disableClone.disabled) &&
    disableClone.disabled.includes("keep-config"),
);
check(
  "…while unrequested rows (false or already true) and nested list items are untouched",
  disableClone.othersUntouched === true,
);
check(
  "a requested id with no such row is reported, not failed",
  Array.isArray(disableClone.absent) &&
    disableClone.absent.length === 1 &&
    disableClone.absent[0] === "not-there" &&
    disableClone.disabled.length === 2,
  `absent=${JSON.stringify(disableClone.absent ?? null)}`,
);
check("…and the source profile stays byte-identical", disableClone.sourceUnchanged === true);

// The plugin provisions the bridge beside the profiles now (pnpm owns the
// profile's own node_modules), so a profile-only clone would boot a profile DSH
// composes without the bridge layer. The helper must copy that anchor too, as a
// real directory: a symlink would let the clone write into the live home.
const sourceHomeWithBridge = mkdtempSync(join(scratch, 'source-home-bridge-'));
mkdirSync(join(sourceHomeWithBridge, 'profiles', 'paseo'), { recursive: true });
mkdirSync(join(sourceHomeWithBridge, 'profiles', 'node_modules', 'dsh-paseo-bridge'), { recursive: true });
writeFileSync(join(sourceHomeWithBridge, 'profiles', 'paseo', 'cordis.patch.yml'), '[]\n');
writeFileSync(
  join(sourceHomeWithBridge, 'profiles', 'node_modules', 'dsh-paseo-bridge', 'package.json'),
  '{"name":"dsh-paseo-bridge"}\n',
);
const bridgeProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const fs = require('node:fs');
const path = require('node:path');
const source = ${JSON.stringify(sourceHomeWithBridge)};
const mode = helper.prepareDshHome({ script: 'probe', profile: 'paseo', argv: [], env: { DSH_HOME_SOURCE: source } });
const bridge = path.join(mode.home, 'profiles', 'node_modules', 'dsh-paseo-bridge');
const result = {
  mode: mode.mode,
  bridgeCopied: fs.existsSync(path.join(bridge, 'package.json')),
  bridgeIsSymlink: fs.existsSync(bridge) ? fs.lstatSync(bridge).isSymbolicLink() : null,
  sourceBridgeIntact: fs.existsSync(path.join(source, 'profiles', 'node_modules', 'dsh-paseo-bridge', 'package.json')),
};
mode.cleanup();
process.stdout.write(JSON.stringify(result));
`;
const bridgeRun = spawnSync(process.execPath, ['-e', bridgeProbe], {
  env: isolationEnv,
  encoding: 'utf8',
  timeout: 20000,
});
let bridgeClone;
try {
  bridgeClone = JSON.parse(bridgeRun.stdout ?? '{}');
} catch {
  bridgeClone = {};
}
check(
  'a migrated source home clones with the shared-anchor bridge',
  bridgeClone.mode === 'isolated' && bridgeClone.bridgeCopied === true,
  bridgeRun.stderr?.trim() || `mode=${bridgeClone.mode}`,
);
check(
  '…as a real copy, not a symlink (a link would write back into the live home)',
  bridgeClone.bridgeIsSymlink === false,
  `symlink=${String(bridgeClone.bridgeIsSymlink)}`,
);
check('…and the source home is left untouched', bridgeClone.sourceBridgeIntact === true);

const allowRealProbe = `
const helper = require(${JSON.stringify(isolateHelper)});
const mode = helper.prepareDshHome({ script: 'probe', profile: 'paseo', argv: ['--allow-real-profile'], env: { DSH_HOME_SOURCE: ${JSON.stringify(sourceHome)} }, disable: ['dsh-memory'] });
process.stdout.write(JSON.stringify({ mode: mode.mode, home: mode.home, disabled: mode.disabled ?? null, disableRequested: mode.disableRequested }));
`;
const allowReal = spawnSync(process.execPath, ['-e', allowRealProbe], { env: isolationEnv, encoding: 'utf8', timeout: 20000 });
check(
  '--allow-real-profile opts into the live home explicitly',
  JSON.parse(allowReal.stdout ?? '{}').mode === 'real',
  allowReal.stdout,
);
check(
  '…and never applies the disable list to it (the live home is not modified)',
  (() => {
    const parsed = JSON.parse(allowReal.stdout ?? '{}');
    return (
      parsed.disabled === null &&
      Array.isArray(parsed.disableRequested) &&
      parsed.disableRequested.includes('dsh-memory')
    );
  })(),
  allowReal.stdout,
);

// --------------------------------------------------------------- wiring assertions
// --------------------------------------------------------------- wiring assertions

console.log('\nwiring');
const routeSource = readFileSync(join(here, 'route-test.mjs'), 'utf8');
const pluginCheckSource = readFileSync(join(here, 'plugin-check.cjs'), 'utf8');
check('route-test.mjs uses the shared outcome classifier', routeSource.includes('classifyRouteOutcome('));
check(
  'plugin-check.cjs uses the complete-timeline predicate',
  pluginCheckSource.includes('gates.assistantFragmentation('),
);
check(
  'plugin-check.cjs uses the structural prompt-frame image predicate',
  pluginCheckSource.includes('countPromptFramesWithImage(') && pluginCheckSource.includes('toDshContent('),
);
const isolatedScripts = ['plugin-check.cjs', 'route-test.mjs', 'tools.mjs', 'stream-probe.mjs', 'rewind-e2e.mjs', 'rewind-merge-e2e.mjs', 'jobs-stop-live.mjs', 'identity-live-check.mjs'];
for (const script of isolatedScripts) {
  const source = readFileSync(join(here, script), 'utf8');
  check(`${script} prepares an isolated DSH_HOME`, source.includes('prepareDshHome('));
}
const nativeSource = readFileSync(join(here, 'rewind-native-check.mjs'), 'utf8');
check(
  'rewind-native-check.mjs requires an explicit real-daemon acknowledgement',
  nativeSource.includes('--allow-real-daemon'),
);

const failed = results.filter((result) => !result.pass).length;
console.log(`\n  ${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
