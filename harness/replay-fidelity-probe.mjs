/**
 * Replay-fidelity probe on a real DSH session log.
 *
 * The offline `surface-check.mjs` pins the fold's contract on synthetic events.
 * This probe runs the same fold on a real, multi-frame-zstd session log — the
 * shape that actually matters — and asserts the property that a compaction fold
 * would violate: the human transcript must be preserved (every append-origin
 * user message still replays), while this bridge's rewind seams (if any) drop
 * exactly their span.
 *
 * Usage:
 *   node harness/replay-fidelity-probe.mjs <session.v4.jsonl.zstd>
 *   node harness/replay-fidelity-probe.mjs            # newest log under $DSH_HOME/sessions
 *
 * The log is read-only; nothing is written. A log that cannot be decoded is
 * reported, never silently treated as empty.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { visibleEvents } from '../dsh-bridge/lib/surface.js';

const argv = process.argv.slice(2);

/** Decode every zstd frame: the CLI handles multi-frame logs; zlib is a fallback. */
async function decode(file) {
  const cli = spawnSync('zstd', ['-dc', file], { maxBuffer: 1 << 30 });
  if (cli.error === undefined && cli.status === 0) return cli.stdout.toString('utf8');
  const chunks = [];
  await new Promise((resolve, reject) => {
    const stream = zlib.createZstdDecompress();
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
    fs.createReadStream(file).pipe(stream);
  });
  return Buffer.concat(chunks).toString('utf8');
}

function newestLog() {
  const root = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'sessions');
  let newest;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === 'session.v4.jsonl.zstd') {
        const info = fs.statSync(full);
        if (newest === undefined || info.mtimeMs > newest.mtimeMs) newest = { file: full, mtimeMs: info.mtimeMs };
      }
    }
  }
  return newest?.file;
}

const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);

const isHumanUser = (event) => event?.type === 'user/message' && event?.data?.source?.kind === 'user';
const isAppendOrigin = (event) => isHumanUser(event) && event?.surfaceOp === 'append';
const isAppendToolResult = (event) => event?.type === 'tool/result' && event?.surfaceOp === 'append';
const isRewindSeam = (event) => event?.type === 'user/message'
  && event?.surfaceOp !== undefined
  && typeof event.surfaceOp === 'object'
  && event.surfaceOp !== null
  && event?.data?.source?.kind === 'paseo-rewind';

/**
 * Naive independent oracle for the raw session log: maintains the plain surface
 * node sequence (`nodes`) so real or incomplete logs with prior compaction,
 * valid/invalid `tool/result` pruning, and existing rewind seams can still be
 * checked without duplicating `surface.js`'s index machinery:
 * - only a resolvable `surfaceOp.replace` on `tool/result` records a
 *   model-pruned copy to exclude (unresolvable replaces leave `nodes` intact);
 * - only a resolvable `surfaceOp.replace` on `paseo-rewind` records a withdrawn
 *   span `[startSeq, seam.seq - 1]`, while the seam itself stays retained;
 * - original `tool/result`, compaction checkpoints, header lines (without
 *   safe-integer `seq`), and all other events remain intact.
 */
function buildExpectedReplay(rawEvents) {
  const nodes = [];
  const prunedToolSeqs = new Set();
  const rewindSpans = [];
  for (const event of rawEvents) {
    const seq = event?.seq;
    if (typeof seq !== 'number' || !SURFACE_EVENT_TYPES.has(event?.type)) continue;
    if (event.surfaceOp === 'append') {
      nodes.push(seq);
      continue;
    }
    if (event.surfaceOp?.op !== 'replace') continue;
    const { startSeq, endSeq } = event.surfaceOp;
    if (typeof startSeq !== 'number' || typeof endSeq !== 'number') continue;
    const from = nodes.indexOf(startSeq);
    const to = nodes.indexOf(endSeq);
    if (from === -1 || to === -1 || to < from) continue;
    nodes.splice(from, to - from + 1, seq);
    if (event.type === 'tool/result') {
      prunedToolSeqs.add(seq);
    } else if (
      isRewindSeam(event)
      && Number.isSafeInteger(startSeq)
      && Number.isSafeInteger(seq)
      && startSeq < seq
    ) {
      rewindSpans.push([startSeq, seq - 1]);
    }
  }
  const dropped = (seq) => Number.isSafeInteger(seq)
    && (prunedToolSeqs.has(seq) || rewindSpans.some(([from, to]) => seq >= from && seq <= to));
  const expected = rawEvents.filter((event) => !dropped(event?.seq));
  return { nodes, prunedToolSeqs, rewindSpans, expected };
}

const sameEventOrder = (left, right) =>
  left.length === right.length
  && left.every((event, index) => event === right[index] && Object.is(event?.seq, right[index]?.seq));

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

const file = argv[0] ?? newestLog();
if (file === undefined) {
  console.log('SKIP  no session log found under $DSH_HOME/sessions');
  process.exit(0);
}
console.log(`session log: ${file}`);

let events;
try {
  events = await decode(file)
    .then((text) => text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line)));
} catch (error) {
  console.log(`FAIL  cannot decode/parse the session log: ${error.message}`);
  process.exit(1);
}
console.log(`events: ${events.length}`);

const appendUser = events.filter(isAppendOrigin);
const seams = events.filter(isRewindSeam);
const base = buildExpectedReplay(events);
const kept = visibleEvents(events);
const keptAppendUser = kept.filter(isAppendOrigin);
const expectedAppendUser = base.expected.filter(isAppendOrigin);
const keptAppendTools = kept.filter(isAppendToolResult);
const expectedAppendTools = base.expected.filter(isAppendToolResult);
console.log(
  `human user messages: ${appendUser.length} (append-origin); rewind markers: ${seams.length} (${base.rewindSpans.length} effective); pruned tool copies: ${base.prunedToolSeqs.size}; replayed events: ${kept.length}`,
);

check(
  'replayed events match exact expected events, seqs and order (excluding effective pruned tool copies and rewind spans)',
  sameEventOrder(kept, base.expected),
  `${kept.length} kept vs ${base.expected.length} expected (pruned tools=${base.prunedToolSeqs.size}, effective rewinds=${base.rewindSpans.length})`,
);
check(
  'human user messages match expected transcript (compaction preserves history, effective rewinds drop only withdrawn spans)',
  sameEventOrder(keptAppendUser, expectedAppendUser)
    && (base.rewindSpans.length > 0 || keptAppendUser.length === appendUser.length),
  `${keptAppendUser.length}/${expectedAppendUser.length} expected (${appendUser.length} raw)`,
);
check(
  'original tool/result events are preserved while effective pruned tool copies are excluded',
  sameEventOrder(keptAppendTools, expectedAppendTools)
    && kept.every((event) => !base.prunedToolSeqs.has(event?.seq)),
  `original tool/result ${keptAppendTools.length}/${expectedAppendTools.length}, pruned excluded=${base.prunedToolSeqs.size}`,
);

// The realistic future: append one rewind marker over the tail of this real log,
// then fold. It must drop exactly the tail span it replaced, preserve header
// lines (non-safe-integer seq) and events before target.seq, and retain the
// rewind seam itself — computed directly from `base.expected` and `target.seq`
// rather than running `buildExpectedReplay` a second time.
if (events.length > 10) {
  const maxSeq = events.reduce(
    (max, event) => (Number.isSafeInteger(event?.seq) && (max === undefined || event.seq > max) ? event.seq : max),
    undefined,
  );
  const surfaceNodeSet = new Set(base.nodes);
  const target = (() => {
    // Pick the last human user message that is still a surface node.
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (isHumanUser(event) && surfaceNodeSet.has(event.seq)) return event;
    }
    return undefined;
  })();
  if (target !== undefined && Number.isSafeInteger(target.seq) && maxSeq !== undefined && target.seq <= maxSeq) {
    const targetIndex = base.nodes.indexOf(target.seq);
    const shadowed = base.nodes.slice(targetIndex);
    const marker = {
      seq: maxSeq + 1,
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed.at(-1) },
      sourceEventSeqs: shadowed,
      data: { id: 'probe-marker', role: 'user', content: [{ type: 'text', text: '(empty message)' }], source: { kind: 'paseo-rewind' } },
    };
    const augmented = [...events, marker];
    const folded = visibleEvents(augmented);
    // Independent expectation for the tail rewind: keep header/non-integer-seq
    // lines and surviving base events strictly before `target.seq`, plus the
    // appended rewind seam itself (surface.js retains the seam at seq === end).
    const syntheticExpected = [
      ...base.expected.filter((event) => !Number.isSafeInteger(event?.seq) || event.seq < target.seq),
      marker,
    ];
    check(
      'a synthetic rewind seam drops exactly the tail span and retains prior events, headers and the seam itself',
      sameEventOrder(folded, syntheticExpected) && folded.at(-1) === marker,
      `${folded.length} kept vs ${syntheticExpected.length} expected`,
    );
    const foldedHumans = folded.filter(isHumanUser);
    const expectedHumans = syntheticExpected.filter(isHumanUser);
    check(
      'the human transcript before the synthetic rewind target is untouched',
      sameEventOrder(foldedHumans, expectedHumans),
      `${foldedHumans.length} vs ${expectedHumans.length}`,
    );
    const foldedAppendTools = folded.filter(isAppendToolResult);
    const expectedSyntheticTools = syntheticExpected.filter(isAppendToolResult);
    check(
      'original tool/result before the synthetic rewind survive and pruned tool copies stay excluded',
      sameEventOrder(foldedAppendTools, expectedSyntheticTools)
        && folded.every((event) => !base.prunedToolSeqs.has(event?.seq)),
      `original tool/result ${foldedAppendTools.length}/${expectedSyntheticTools.length}`,
    );
  } else {
    console.log('SKIP  no human user message on the surface to build a probe rewind from');
  }
}

const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
