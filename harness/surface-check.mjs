/**
 * Offline check for the bridge's replay fold (`dsh-bridge/lib/surface.js`).
 *
 * A rewind appends a replace operation instead of deleting events, so replaying
 * the raw log after a rewind resurrects exactly what the user just removed —
 * which is what Paseo's post-rewind re-hydrate was showing. But DSH's surface is
 * the *model-visible* surface, not the human transcript: folding compaction
 * ranges as well would delete conversation the user already read (measured on a
 * real session: 205 user messages would replay as 60). The contract pinned here:
 *
 * - this bridge's rewind seam (empty `system/message` replacement over content)
 *   drops its whole span, including the withdrawn turn's trailing log events;
 * - compaction checkpoints (`user/message` replacements) drop nothing;
 * - DSH's own system-prompt maintenance (single system node -> system node)
 *   drops nothing;
 * - a replacement that cannot be resolved against the current surface changes
 *   nothing (never guess).
 *
 * Usage: node harness/surface-check.mjs
 */
import { isRewindMarker, visibleEvents } from '../dsh-bridge/lib/surface.js';

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

const userMessage = (seq, sourceKind = 'user') => ({ seq, type: 'user/message', surfaceOp: 'append', data: { id: `u${seq}`, source: { kind: sourceKind }, content: [{ type: 'text', text: `u${seq}` }] } });
const assistantMessage = (seq) => ({ seq, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text: `a${seq}` }] } } });
const systemMessage = (seq, text = 'SYS') => ({ seq, type: 'system/message', surfaceOp: 'append', data: { message: { id: `s${seq}`, role: 'system', content: text === '' ? [] : [{ type: 'text', text }], source: { kind: 'system-prompt' } } } });
const toolResult = (seq) => ({ seq, type: 'tool/result', surfaceOp: 'append', data: { callId: `c${seq}`, content: `out-${seq}` } });
const prunedToolResult = (seq, targetSeq) => ({
  seq,
  type: 'tool/result',
  surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
  data: { callId: `c${targetSeq}`, content: '[pruned]' },
});
const logOnly = (seq, type) => ({ seq, type, data: {} });

/** The rewind marker this bridge appends (source kind is the durable identity). */
const rewindSeam = (seq, start, end, shadowed) => ({
  seq,
  type: 'user/message',
  surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: { id: `mark${seq}`, role: 'user', content: [{ type: 'text', text: '(empty message)' }], source: { kind: 'paseo-rewind' } },
});

/** DSH's own system-prompt maintenance: a system node replaced by an empty one. */
const systemReplace = (seq, start, end, shadowed) => ({
  seq,
  type: 'system/message',
  surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: { turn: 1, step: 1, message: { id: `sys${seq}`, role: 'system', content: [], source: { kind: 'system-prompt' } } },
});

/** A compaction checkpoint (DSH's own replacement carrier). */
const compactionCheckpoint = (seq, start, end, shadowed) => ({
  seq,
  type: 'user/message',
  surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: { id: `cp${seq}`, source: { kind: 'model' }, content: [{ type: 'text', text: 'summary' }] },
});

const seqs = (events) => events.map((event) => event.seq);

console.log('marker recognition');
{
  check('the paseo-rewind user message is a marker', isRewindMarker(rewindSeam(1, 0, 0, [0])));
  check('a human user message is not', isRewindMarker(userMessage(1)) === false);
  check('a dsh-rewind legacy marker is not', isRewindMarker({ seq: 1, type: 'user/message', data: { id: 'x', source: { kind: 'dsh-rewind' }, content: [] } }) === false);
  check('a compaction checkpoint is not', isRewindMarker(compactionCheckpoint(1, 0, 0, [0])) === false);
  check('an empty system message is not', isRewindMarker(systemMessage(1, '')) === false);
}

console.log('a rewind seam drops its whole span (trailing log events included)');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    userMessage(3),
    assistantMessage(4),
    logOnly(5, 'step/end'),
    logOnly(6, 'turn/end'),
    rewindSeam(7, 3, 4, [3, 4]),
    // A later, kept turn:
    userMessage(8),
    assistantMessage(9),
    logOnly(10, 'turn/end'),
  ];
  const kept = visibleEvents(events);
  check('the withdrawn span is gone', JSON.stringify(seqs(kept)) === JSON.stringify([0, 1, 2, 7, 8, 9, 10]), JSON.stringify(seqs(kept)));
  check('the withdrawn turn footer is gone too', seqs(kept).includes(5) === false && seqs(kept).includes(6) === false);
  check('the marker itself is still in the log (surface node)', seqs(kept).includes(7));
}

console.log('a compaction replacement keeps the conversation it hid from the model');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    userMessage(3),
    assistantMessage(4),
    logOnly(5, 'compaction/start'),
    logOnly(6, 'compaction/summary'),
    compactionCheckpoint(7, 1, 4, [1, 2, 3, 4]),
    userMessage(8),
    assistantMessage(9),
  ];
  const kept = visibleEvents(events);
  check('every event survives a compaction fold', kept.length === events.length, `${kept.length}/${events.length}`);
  check('the pre-compaction user messages still replay', seqs(kept).includes(1) && seqs(kept).includes(3));
}

console.log('DSH system-prompt maintenance is not a rewind');
{
  const events = [
    systemMessage(0),
    systemMessage(1, 'extra'),
    userMessage(2),
    assistantMessage(3),
    // Replace one non-head system node with an empty system message: DSH's own
    // SystemPromptProjection does this, and it must not fold the transcript.
    systemReplace(4, 1, 1, [1]),
  ];
  const kept = visibleEvents(events);
  check('a single system->system replacement drops nothing', kept.length === events.length, `${kept.length}/${events.length}`);
}

console.log('rewind after compaction folds only the rewind span');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    compactionCheckpoint(3, 1, 2, [1, 2]),
    userMessage(4),
    assistantMessage(5),
    logOnly(6, 'turn/end'),
    rewindSeam(7, 4, 5, [4, 5]),
  ];
  const kept = visibleEvents(events);
  check('the pre-compaction history survives', seqs(kept).includes(1) && seqs(kept).includes(2));
  check('the rewind span is gone', seqs(kept).includes(4) === false && seqs(kept).includes(5) === false && seqs(kept).includes(6) === false);
  check('the compaction checkpoint stays', seqs(kept).includes(3) && seqs(kept).includes(7));
}

console.log('multiple rewinds');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    rewindSeam(3, 1, 2, [1, 2]),
    userMessage(4),
    assistantMessage(5),
    rewindSeam(6, 4, 5, [4, 5]),
  ];
  const kept = visibleEvents(events);
  check('each rewind drops its own span', JSON.stringify(seqs(kept)) === JSON.stringify([0, 3, 6]), JSON.stringify(seqs(kept)));
}

console.log('unresolvable replacements never guess');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    // The start seq is not a current surface node: a corrupt/partial log.
    rewindSeam(2, 99, 1, [99, 1]),
  ];
  const kept = visibleEvents(events);
  check('the log is left untouched', kept.length === events.length, `${kept.length}/${events.length}`);
}

console.log('a non-bridge user/message replacement is not a rewind seam');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    // dsh-rewind-plugin's own marker from older sessions.
    { seq: 3, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2], data: { id: 'm', source: { kind: 'dsh-rewind' }, content: [{ type: 'text', text: '(empty message)' }] } },
  ];
  const kept = visibleEvents(events);
  check('legacy markers do not fold the transcript', kept.length === events.length, `${kept.length}/${events.length}`);
}

console.log('an empty system replacement is not a rewind seam any more');
{
  const events = [
    systemMessage(0),
    userMessage(1),
    assistantMessage(2),
    {
      seq: 3,
      type: 'system/message',
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
      sourceEventSeqs: [1, 2],
      data: { message: { id: 'm', role: 'system', content: [], source: { kind: 'system-prompt' } } },
    },
  ];
  const kept = visibleEvents(events);
  check('the empty system replacement folds nothing', kept.length === events.length, `${kept.length}/${events.length}`);
}

{
  const events = [
    userMessage(0), assistantMessage(1), compactionCheckpoint(2, 0, 1, [0, 1]),
    userMessage(3), userMessage(4), logOnly(5, 'turn/end'), rewindSeam(6, 4, 4, [4]),
    rewindSeam(7, 6, 6, [6]), userMessage(8), logOnly(9, 'step/end'),
    rewindSeam(10, 3, 8, [3, 7, 8]), userMessage(11), userMessage(12),
    logOnly(13, 'turn/end'), rewindSeam(14, 12, 12, [12]), rewindSeam(15, 3, 14, []),
  ];
  const sameEvents = (input, expected) => {
    const actual = visibleEvents(input);
    return actual.length === expected.length && actual.every((event, index) => event === expected[index]);
  };
  check('adjacent rewinds drop a previous marker and preserve the new one',
    sameEvents(events.slice(0, 8), [...events.slice(0, 4), events[7]]));
  check('overlapping and disjoint seams retain every compaction event, gap and unresolved marker',
    sameEvents(events, [events[0], events[1], events[2], events[10], events[11], events[14], events[15]]));
  const irregular = [null, {}, logOnly('4', 'string'), logOnly(NaN, 'unknown'), logOnly(5.5, 'fraction')];
  check('missing, nonnumeric and fractional seqs survive while out-of-order covered integers still drop',
    sameEvents([...events, ...irregular, logOnly(4, 'late'), logOnly(12, 'late')],
      [events[0], events[1], events[2], events[10], events[11], events[14], events[15], ...irregular]));
}

console.log('single-node lazy index: pruning, range invalidation, duplicates and batch');
{
  const sameEvents = (input, expected) => {
    const actual = visibleEvents(input);
    return actual.length === expected.length && actual.every((event, index) => event === expected[index]);
  };

  // Interleaved single-node prunes, compaction range replace (index invalidation),
  // subsequent single-node prune (lazy rebuild), and rewind across pruned nodes.
  const mixed = [
    systemMessage(0),
    userMessage(1),
    toolResult(2),
    assistantMessage(3),
    prunedToolResult(4, 2),
    compactionCheckpoint(5, 1, 3, [1, 4, 3]),
    userMessage(6),
    toolResult(7),
    prunedToolResult(8, 7),
    assistantMessage(9),
    logOnly(10, 'turn/end'),
    // Rewind targeting node 6..9 (node 7 was replaced by 8 on the surface).
    rewindSeam(11, 6, 9, [6, 8, 9]),
    userMessage(12),
    toolResult(13),
    // Unresolvable single-node and range replaces must leave index intact.
    prunedToolResult(14, 999),
    rewindSeam(15, 999, 12, []),
    rewindSeam(16, 13, 12, []),
    rewindSeam(17, NaN, NaN, []),
    prunedToolResult(18, 13),
  ];
  check('mixed tool pruning, range invalidation, rebuild and rewind keep exact rows',
    JSON.stringify(seqs(visibleEvents(mixed))) === JSON.stringify([0, 1, 2, 3, 5, 11, 12, 13, 14, 15, 16, 17]),
    JSON.stringify(seqs(visibleEvents(mixed))));

  // Duplicate seqs and self-replaces preserve first-occurrence indexOf semantics.
  const duplicates = [
    toolResult(1),
    toolResult(1),
    prunedToolResult(2, 1),
    prunedToolResult(3, 1),
    userMessage(4),
    { seq: 4, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, data: {} },
    rewindSeam(5, 4, 4, [4]),
  ];
  check('duplicate appended seqs and self-replaces preserve first-occurrence semantics',
    sameEvents(duplicates, [duplicates[0], duplicates[1], duplicates[6]]));

  // Single-node replace introducing a duplicate seq falls back cleanly.
  const introducedDup = [
    toolResult(1),
    toolResult(2),
    prunedToolResult(2, 1),
    prunedToolResult(3, 2),
    prunedToolResult(4, 2),
  ];
  check('single-node replace introducing duplicate seq drops every pruned copy',
    sameEvents(introducedDup, [introducedDup[0]]));

  // Negative zero and NaN surface nodes.
  const specialNumbers = [
    toolResult(-0),
    userMessage(NaN),
    prunedToolResult(1, 0),
    prunedToolResult(2, NaN),
    rewindSeam(3, NaN, 1, []),
    rewindSeam(4, 1, 1, [1]),
  ];
  check('-0 and NaN surface nodes keep exact surviving rows',
    sameEvents(specialNumbers, [specialNumbers[0], specialNumbers[1], specialNumbers[5]]));

  // Above-threshold (>64) indexed path: build index, maintain on append,
  // invalidate & reset on compaction range replace, rebuild after another >64
  // single-node prunes, then rewind across indexed pruned nodes.
  {
    const run = [];
    const expected = [];
    for (let i = 0; i < 70; i++) {
      const ev = toolResult(i);
      run.push(ev);
      expected.push(ev);
    }
    for (let i = 0; i < 70; i++) run.push(prunedToolResult(70 + i, i));
    const u140 = userMessage(140);
    const a141 = assistantMessage(141);
    const cp142 = compactionCheckpoint(142, 70, 141, []);
    run.push(u140, a141, cp142);
    expected.push(u140, a141, cp142);
    for (let i = 0; i < 70; i++) {
      const ev = toolResult(143 + i);
      run.push(ev);
      expected.push(ev);
    }
    for (let i = 0; i < 70; i++) run.push(prunedToolResult(213 + i, 143 + i));
    const rw288 = rewindSeam(288, 283, 286, [283, 285, 286]);
    run.push(userMessage(283), toolResult(284), prunedToolResult(285, 284), assistantMessage(286), logOnly(287, 'turn/end'), rw288);
    expected.push(rw288);
    check('above-threshold (>64) indexing, range invalidation, rebuild and rewind keep exact rows',
      sameEvents(run, expected));
  }

  // Above-threshold (>64) duplicate-seq fallback across build, append, and single-replace.
  {
    // A: duplicate already in nodes when lookup 64 triggers buildNodePositions.
    const dupOnBuild = [toolResult(0), toolResult(0)];
    const expBuild = [dupOnBuild[0], dupOnBuild[1]];
    for (let i = 1; i <= 65; i++) {
      const ev = toolResult(i);
      dupOnBuild.push(ev);
      expBuild.push(ev);
    }
    for (let i = 1; i <= 64; i++) dupOnBuild.push(prunedToolResult(100 + i, i));
    dupOnBuild.push(prunedToolResult(200, 0), prunedToolResult(201, 0));
    check('duplicate seq present when crossing the 64-lookup threshold falls back cleanly',
      sameEvents(dupOnBuild, expBuild));

    // B: duplicate introduced via append while the index is active (>64).
    const dupOnAppend = [];
    const expAppend = [];
    for (let i = 0; i < 70; i++) {
      const ev = toolResult(i);
      dupOnAppend.push(ev);
      expAppend.push(ev);
    }
    for (let i = 0; i < 66; i++) dupOnAppend.push(prunedToolResult(100 + i, i));
    const dupNode = toolResult(69);
    dupOnAppend.push(dupNode);
    expAppend.push(dupNode);
    dupOnAppend.push(prunedToolResult(200, 69), prunedToolResult(201, 69));
    check('duplicate seq appended while indexed (>64) falls back to first-occurrence semantics',
      sameEvents(dupOnAppend, expAppend));

    // C: duplicate introduced via single-node replace while the index is active (>64).
    const dupOnReplace = [];
    const expReplace = [];
    for (let i = 0; i < 70; i++) {
      const ev = toolResult(i);
      dupOnReplace.push(ev);
      if (i !== 69) expReplace.push(ev);
    }
    for (let i = 0; i < 65; i++) dupOnReplace.push(prunedToolResult(100 + i, i));
    // Replace node 66 with seq 69 -> surface now has two 69s and seq 69 enters prunedToolResults.
    dupOnReplace.push(prunedToolResult(69, 66), prunedToolResult(200, 69), prunedToolResult(201, 69));
    check('duplicate seq introduced by indexed single-node replace (>64) falls back cleanly',
      sameEvents(dupOnReplace, expReplace));
  }

  // Batch pruning sanity (10,000 single-node prunes).
  const batchSize = 10_000;
  const batch = [];
  for (let i = 0; i < batchSize; i++) batch.push(toolResult(i));
  for (let i = 0; i < batchSize; i++) {
    batch.push(logOnly(batch.length, 'compaction/prune'));
    batch.push(prunedToolResult(batch.length, i));
  }
  const keptBatch = visibleEvents(batch);
  check(
    '10,000 single-node tool prunes retain all originals and drop all pruned copies',
    keptBatch.length === 2 * batchSize
      && keptBatch[0].seq === 0
      && keptBatch[batchSize - 1].seq === batchSize - 1
      && keptBatch[batchSize].type === 'compaction/prune'
      && keptBatch.every((event) => event.type !== 'tool/result' || event.surfaceOp === 'append'),
    `len=${keptBatch.length}`,
  );
}

const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
