/**
 * Offline check for the bridge's image `hostPath` injection.
 *
 * A Paseo provider item has no field for binary content: a picture is rendered
 * from markdown (`![alt](file:///absolute/path)`), and the host fetches the bytes
 * over its own file RPC. DSH only gives the bridge an attachment *reference*
 * (`{attachmentId:"sha256:…", mediaType, bytes, …}`), and only the bridge
 * process holds the `ctx` that turns it into the durable absolute path
 * (`attachments.imageHostPath(ref)`). So `dsh-bridge/lib/image-host-path.js`
 * appends `hostPath` to each image block of a `tool/result`, on the live channel
 * and on the `paseo/history` replay channel alike.
 *
 * This is a pure-module check: no DSH profile, no daemon, no model. The rule
 * lives in its own dependency-free module for exactly that reason — `server.js`
 * imports profile-only packages, so it cannot be required offline.
 *
 * What is asserted:
 *   - a resolvable reference gets `hostPath`; every original field survives
 *   - an extensionless store path (today's DSH) is replaced by a deterministic
 *     copy carrying the extension its `mediaType` implies, byte for byte, and
 *     the extension comes from `mediaType` rather than the file's `name`
 *   - a store path that already carries an extension is stamped untouched: the
 *     official answer wins and nothing is copied
 *   - an unknown media type, or a source that has gone, falls back to the
 *     store's own path — the shim can never do worse than no shim
 *   - a missing attachment store, a throwing `imageHostPath` (an invalid
 *     reference throws DSH's `AttachmentError`) and a non-string answer all
 *     leave the event untouched — a lost tool result is never the price of a
 *     missing picture
 *   - anything that is not a `tool/result` with an array `content` is untouched
 *   - the original object is returned when nothing changed, so the hot path
 *     copies nothing
 *   - `historyEvents` projects stored events to the wire shape and stamps them
 *     too, without mutating the log it was given
 *
 * Usage: node harness/image-host-path-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assistantUsage,
  historyEvents,
  isReplayedEventType,
  REPLAYED_EVENT_TYPES,
  withImageHostPaths,
} from '../dsh-bridge/lib/image-host-path.js';

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

/** A context exposing the attachment store under test. */
const ctxWith = (attachments) => ({ get: (name) => (name === 'attachments' ? attachments : undefined) });

/** A store that resolves any reference to a fixed absolute path. */
const resolvingStore = (path) => ({ imageHostPath: () => path });

const REF = { attachmentId: 'sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f0', mediaType: 'image/png', bytes: 12344, name: 'paseo-01.png' };

/** A DSH-shaped `tool/result` with a text block and one image block. */
const toolResult = (imageBlock) => ({
  type: 'tool/result',
  seq: 440,
  time: 1700000000000,
  data: {
    toolCallId: 'call_x',
    message: {
      role: 'tool',
      content: [{ type: 'text', text: '<type>image</type>' }, imageBlock],
    },
    meta: { path: '/tmp/paseo-01.png' },
  },
});

const imageBlock = (attachment = REF) => ({ type: 'image', attachment });

// ---- the extensionless store path is the one the shim exists for ----------
// The bytes are real files on purpose: the copy is the thing under test, and a
// check against a path that does not exist would silently assert the fallback
// branch instead — green, and measuring nothing.
const WORK = mkdtempSync(join(tmpdir(), 'image-host-path-check-'));
const BYTES = Buffer.from('the bytes are the point, not the format');
const DIGEST = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const STORE_PATH = join(WORK, DIGEST);
writeFileSync(STORE_PATH, BYTES);
/** Where the deterministic copy lands, derived the way the module derives it. */
const copyFor = (extension) =>
  join(
    tmpdir(),
    `paseo-dsh-attachments-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
    `${DIGEST}${extension}`,
  );
const copyHolds = (extension) => {
  try {
    return readFileSync(copyFor(extension)).equals(BYTES);
  } catch {
    return false;
  }
};

{
  const event = toolResult(imageBlock());
  const out = withImageHostPaths(ctxWith(resolvingStore(STORE_PATH)), event);
  check(
    'an extensionless store path is replaced by a copy carrying the media type’s extension',
    out.data.message.content[1].hostPath === copyFor('.png'),
    `${out.data.message.content[1].hostPath} (expected ${copyFor('.png')})`,
  );
  check('the copy holds the very bytes the store handed us', copyHolds('.png'));
  // An interrupted write leaves a short file. The old `size > 0` guard served it
  // forever, so the picture stayed broken with nothing to recover it.
  writeFileSync(copyFor('.png'), BYTES.subarray(0, 5));
  const repaired = withImageHostPaths(ctxWith(resolvingStore(STORE_PATH)), toolResult(imageBlock()));
  check(
    'a copy that is not the size of its source is rewritten, not served',
    repaired.data.message.content[1].hostPath === copyFor('.png') && copyHolds('.png'),
  );
  check(
    'the reference itself is untouched (nothing removed or rewritten)',
    JSON.stringify(out.data.message.content[1].attachment) === JSON.stringify(REF) &&
      out.data.message.content[1].type === 'image',
    JSON.stringify(out.data.message.content[1].attachment),
  );
  check(
    'the text block and the event envelope are preserved',
    out.data.message.content[0].text === '<type>image</type>' &&
      out.type === 'tool/result' &&
      out.seq === 440 &&
      out.time === 1700000000000 &&
      out.data.toolCallId === 'call_x' &&
      JSON.stringify(out.data.meta) === JSON.stringify({ path: '/tmp/paseo-01.png' }),
  );
  check('the caller’s original object is not mutated', event.data.message.content[1].hostPath === undefined);
  check('a changed event is a new object (the original is left alone)', out !== event);
}

// ---- the extension comes from mediaType, never from the name --------------
// DSH re-encodes on the way in, so a file called `tool-rows.png` can be a JPEG.
// Writing `.png` over JPEG bytes is the mismatch this shim must not add itself.
{
  const event = toolResult(imageBlock({ ...REF, mediaType: 'image/jpeg', name: 'tool-rows.png' }));
  const out = withImageHostPaths(ctxWith(resolvingStore(STORE_PATH)), event);
  check(
    'a JPEG media type under a .png name is written .jpg',
    out.data.message.content[1].hostPath === copyFor('.jpg') && copyHolds('.jpg'),
    out.data.message.content[1].hostPath,
  );
}

// ---- the official answer wins the moment it carries an extension ----------
{
  const official = join(WORK, 'already-named.png');
  writeFileSync(official, BYTES);
  const event = toolResult(imageBlock());
  const out = withImageHostPaths(ctxWith(resolvingStore(official)), event);
  check(
    'a store path that already has an extension is stamped untouched (no copy)',
    out.data.message.content[1].hostPath === official,
    out.data.message.content[1].hostPath,
  );
}

// ---- the fallbacks: the shim is never worse than no shim ------------------
{
  const gone = join(WORK, 'not-on-disk');
  const missing = withImageHostPaths(ctxWith(resolvingStore(gone)), toolResult(imageBlock()));
  check(
    'a source that has gone falls back to the store’s own path',
    missing.data.message.content[1].hostPath === gone,
    missing.data.message.content[1].hostPath,
  );
  const unknown = withImageHostPaths(
    ctxWith(resolvingStore(STORE_PATH)),
    toolResult(imageBlock({ ...REF, mediaType: 'image/tiff' })),
  );
  check(
    'a media type the host has no image entry for falls back to the store’s own path',
    unknown.data.message.content[1].hostPath === STORE_PATH,
    unknown.data.message.content[1].hostPath,
  );
}

// ---- an already-stamped block is not recomputed ---------------------------
{
  const event = toolResult({ type: 'image', attachment: REF, hostPath: '/already/there.png' });
  const out = withImageHostPaths(ctxWith(resolvingStore('/other.png')), event);
  check('an already-stamped block keeps its first host path', out === event);
}

// ---- no attachment store --------------------------------------------------
{
  const event = toolResult(imageBlock());
  check('a missing attachment store returns the original event', withImageHostPaths(ctxWith(undefined), event) === event);
  check('a context with no get() returns the original event', withImageHostPaths({}, event) === event);
  check(
    'a context whose get() throws returns the original event',
    withImageHostPaths({ get: () => { throw new Error('no such service'); } }, event) === event,
  );
  check(
    'a store without imageHostPath() returns the original event',
    withImageHostPaths(ctxWith({ fileHostPath: () => '/x' }), event) === event,
  );
}

// ---- a reference the store refuses ---------------------------------------
{
  const event = toolResult(imageBlock());
  const throwing = ctxWith({ imageHostPath: () => { throw new Error('Attachment reference is invalid.'); } });
  check('a throwing imageHostPath returns the original event', withImageHostPaths(throwing, event) === event);
  check(
    'a non-string answer returns the original event',
    withImageHostPaths(ctxWith({ imageHostPath: () => undefined }), event) === event &&
      withImageHostPaths(ctxWith({ imageHostPath: () => 42 }), event) === event &&
      withImageHostPaths(ctxWith({ imageHostPath: () => '' }), event) === event,
  );
}

// ---- shapes that are not an image-bearing tool result --------------------
{
  const event = toolResult(imageBlock());
  const nonTool = { ...event, type: 'assistant/message' };
  check('a non-tool/result event returns the original event', withImageHostPaths(ctxWith(resolvingStore('/x.png')), nonTool) === nonTool);
  const nonArray = { type: 'tool/result', data: { message: { content: 'not an array' } } };
  check('a tool result whose content is not an array returns the original event', withImageHostPaths(ctxWith(resolvingStore('/x.png')), nonArray) === nonArray);
  const noMessage = { type: 'tool/result', data: { toolCallId: 'c' } };
  check('a tool result without a message returns the original event', withImageHostPaths(ctxWith(resolvingStore('/x.png')), noMessage) === noMessage);
  const noAttachment = toolResult({ type: 'image' });
  check('an image block without a reference returns the original event', withImageHostPaths(ctxWith(resolvingStore('/x.png')), noAttachment) === noAttachment);
  const textOnly = toolResult({ type: 'text', text: 'no picture' });
  check('a result with no image block returns the original event', withImageHostPaths(ctxWith(resolvingStore('/x.png')), textOnly) === textOnly);
  check('null and primitive events are passed through', withImageHostPaths(ctxWith(resolvingStore('/x.png')), null) === null);
}

// ---- one resolvable image beside an unresolvable one ---------------------
{
  const event = {
    type: 'tool/result',
    seq: 7,
    data: {
      message: {
        content: [
          imageBlock(),
          { type: 'image', attachment: { attachmentId: 'not-a-ref', mediaType: 'image/png' } },
          { type: 'text', text: 'tail' },
        ],
      },
    },
  };
  const store = {
    imageHostPath: (ref) => {
      if (ref.attachmentId === 'not-a-ref') throw new Error('Attachment reference is invalid.');
      return '/ok.png';
    },
  };
  const out = withImageHostPaths(ctxWith(store), event);
  check(
    'only the resolvable image is stamped',
    out.data.message.content[0].hostPath === '/ok.png' && out.data.message.content[1].hostPath === undefined,
    JSON.stringify(out.data.message.content),
  );
  check(
    'the untouched blocks keep their own shape and position',
    out.data.message.content[1].attachment.attachmentId === 'not-a-ref' &&
      out.data.message.content[2].text === 'tail' &&
      out.data.message.content.length === 3,
  );
}

// ---- the history() replay path -------------------------------------------
{
  const log = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    {
      type: 'tool/result',
      seq: 2,
      time: 1700000000000,
      data: { toolCallId: 'call_x', message: { content: [{ type: 'text', text: 't' }, imageBlock()] } },
    },
    { type: 'turn/end', ignorable: true, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const before = JSON.stringify(log);
  const out = historyEvents(ctxWith(resolvingStore('/history/object.png')), log);
  check(
    'historyEvents projects every event to the wire shape',
    out.length === 3 &&
      out[0].type === 'user/message' &&
      out[0].seq === 1 &&
      out[1].seq === 2 &&
      out[1].time === 1700000000000 &&
      out[2].type === 'turn/end',
    JSON.stringify(out.map((event) => ({ type: event.type, seq: event.seq, time: event.time }))),
  );
  check(
    'historyEvents stamps the image block too (the reopen path)',
    out[1].data.message.content[1].hostPath === '/history/object.png',
    JSON.stringify(out[1].data.message.content[1]),
  );
  check('historyEvents does not mutate the stored log', JSON.stringify(log) === before);
  // DSH's contract: an event *without* this marker MUST make a reader refuse to
  // reconstruct rather than drop it silently. Stripping it here left both halves
  // unable to honour that for any event type added later.
  check('the ignorable marker survives the projection', out[2].ignorable === true);
  check('a stored event without seq/time gains neither key', !('seq' in out[2]) && !('time' in out[2]));
  check(
    'a history whose image cannot be resolved is projected unchanged',
    historyEvents(ctxWith(undefined), log)[1].data.message.content[1].hostPath === undefined,
  );
  check('a non-array history is an empty list', historyEvents(ctxWith(resolvingStore('/x.png')), undefined).length === 0);
}

// ---- the replay whitelist is a contract, not an implementation detail -----
// The list is "derived from the consumers": each entry exists because the
// plugin reads it back after a reopen. A missing entry is a row that silently
// disappears from a replayed session — `turn/start` is how a killed child's open
// turn is known to be open (without it the child replays as `completed`),
// `subagent/descriptor` is the child's only durable title (without it the child
// sits on "加载中…" forever). An extra entry is a payload regression that costs
// size and hides the day a new type starts mattering.
//
// Before this block existed, deleting any single member left the whole file
// green: the only fixture types were `user/message`, `tool/result` and
// `turn/end`, so nothing but emptying the list outright changed an outcome. The
// list is written out here as the EXPECTED value, so changing it now requires
// changing this line too — which is exactly the question "why does the plugin
// read this type back?" being asked.
{
  const expected = [
    'tool-workflow/run-start', 'tool-workflow/agent-start',
    'tool-workflow/agent-end', 'tool-workflow/run-end', 'goal/change',
    'assistant/attempt',
    'assistant/message',
    'command/done',
    'command/run',
    'compaction/end',
    'compaction/start',
    'compaction/summary',
    'llm/retry-started',
    'model/selection',
    'agent-preset/selected',
    'subagent/descriptor',
    'subagent/catalog',
    'tool/call',
    'tool/result',
    'turn/end',
    'turn/start',
    'user/message',
  ].sort();
  const actual = [...REPLAYED_EVENT_TYPES].sort();
  check(
    'the replay whitelist is exactly the set of types the plugin reads back',
    JSON.stringify(actual) === JSON.stringify(expected),
    JSON.stringify(actual),
  );

  // The predicate is what the filter actually calls, so it is asserted on its
  // own: an event with no `type` (a corrupt line) must be dropped rather than
  // crash the filter, and membership must be the only criterion.
  check(
    'isReplayedEventType answers membership, and drops a type-less event',
    isReplayedEventType({ type: 'turn/start' }) === true &&
      isReplayedEventType({ type: 'assistant/attempt' }) === true &&
      isReplayedEventType({ type: 'llm/retry-started' }) === true &&
      isReplayedEventType({ type: 'model/selection' }) === true &&
      isReplayedEventType({ type: 'llm/retry' }) === false &&
      isReplayedEventType({ type: 'request/header' }) === false &&
      isReplayedEventType({}) === false &&
      isReplayedEventType(null) === false,
  );

  // Dropping is the behaviour that matters: a whitelist that lets everything
  // through would pass every size claim in the module docs above while shipping
  // the 4.54 MiB the filter exists to remove. These are the biggest real
  // offenders plus the two the fold itself needs but no consumer reads back.
  const keep = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/start', seq: 2, data: { turn: 1 } },
    { type: 'llm/retry-started', seq: 3, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const mixed = [
    ...keep,
    { type: 'llm/retry', seq: 8, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } },
    { type: 'request/header', seq: 9, data: { header: { tools: [] } } },
    { type: 'agent/inbox/spliced', seq: 10, data: { inserted: [] } },
    { type: 'step/start', seq: 11, data: {} },
    { type: 'system/message', seq: 12, data: { message: { role: 'system', content: [] } } },
  ];
  const filtered = historyEvents(ctxWith(resolvingStore('/history/object.png')), mixed);
  check(
    'events the plugin never reads back are dropped, not projected',
    filtered.length === keep.length &&
      filtered.every((event, i) => event.type === keep[i].type && event.seq === keep[i].seq),
    `${filtered.length} of ${mixed.length} kept: ${filtered.map((event) => event.type).join(', ')}`,
  );
}

// ---- withoutAssistantStream: strip one key, keep every other field --------
// `data.stream` is DSH's own typing record (22.7 MB of a 43.4 MB replay on a
// real session), and nothing on the Paseo side reads it. Two ways to break this
// were unasserted before: returning `event` instead of `event.data` (the whole
// timeline goes blank) and over-stripping (the row loses its content). Both are
// pinned here, on a projection and on the original object.
{
  const typing = [{ type: 'text', text: 'x', dt: [1, 2] }];
  const withStream = [
    {
      type: 'assistant/message',
      seq: 3,
      time: 1700000000000,
      data: {
        turn: 1,
        step: 2,
        message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
        usage: { inputTokens: 10 },
        stream: typing,
      },
    },
  ];
  const original = JSON.stringify(withStream);
  const projected = historyEvents(ctxWith(undefined), withStream);
  check(
    'the assistant typing record is dropped',
    projected.length === 1 && !('stream' in projected[0].data),
    JSON.stringify(Object.keys(projected[0]?.data ?? {})),
  );
  check(
    'stripping the typing record leaves every other field untouched',
    projected[0].data.turn === 1 &&
      projected[0].data.step === 2 &&
      projected[0].data.message.role === 'assistant' &&
      projected[0].data.message.content[0].text === 'the answer' &&
      projected[0].data.usage.inputTokens === 10,
    JSON.stringify(projected[0]?.data),
  );
  check('the projection returns data, not the event envelope', projected[0].type === 'assistant/message' && projected[0].seq === 3);
  check('the stored event keeps its typing record (only the projection drops it)', JSON.stringify(withStream) === original);
  // A present-but-undefined key and an explicit null are both "has no chunks";
  // neither may be re-invented as a key by the projection.
  check(
    'an event without a stream is projected unchanged',
    JSON.stringify(historyEvents(ctxWith(undefined), [{ type: 'turn/end', seq: 4, data: { turn: 1 } }])[0].data)
      === JSON.stringify({ turn: 1 }),
  );
  check(
    'a null stream is dropped like a missing one',
    (() => {
      const out = historyEvents(ctxWith(undefined), [
        { type: 'assistant/message', seq: 5, data: { turn: 1, message: { content: [] }, stream: null } },
      ]);
      return !('stream' in out[0].data) && out[0].data.turn === 1;
    })(),
  );

  // assistant/attempt stream trimming: preserve last usage & firstTokenTime before
  // dropping the bulky chunk list, and never mutate frozen originals.
  const frozenAttempt = Object.freeze({
    type: 'assistant/attempt',
    seq: 6,
    time: 1700000000200,
    data: Object.freeze({
      turn: 1,
      step: 1,
      stream: Object.freeze([
        Object.freeze({ type: 'chunk', time: 1700000000050, chunk: Object.freeze({ type: 'text-delta', text: 'partial' }) }),
        Object.freeze({ type: 'chunk', time: 1700000000100, chunk: Object.freeze({ type: 'usage', usage: Object.freeze({ inputTokens: 10, outputTokens: 2 }) }) }),
        Object.freeze({ type: 'chunk', time: 1700000000150, chunk: Object.freeze({ type: 'usage', usage: Object.freeze({ inputTokens: 100, outputTokens: 8, cacheReadTokens: 12 }) }) }),
      ]),
    }),
  });
  const frozenBefore = JSON.stringify(frozenAttempt);
  const attemptOut = historyEvents(ctxWith(undefined), [frozenAttempt]);
  check(
    'assistant/attempt drops stream while preserving last usage and firstTokenTime',
    attemptOut.length === 1 &&
      !('stream' in attemptOut[0].data) &&
      attemptOut[0].data.turn === 1 &&
      attemptOut[0].data.step === 1 &&
      attemptOut[0].data.firstTokenTime === 1700000000050 &&
      attemptOut[0].data.usage?.inputTokens === 100 &&
      attemptOut[0].data.usage?.outputTokens === 8 &&
      attemptOut[0].data.usage?.cacheReadTokens === 12,
    JSON.stringify(attemptOut[0]?.data),
  );
  check(
    'assistant/attempt projection never mutates the original frozen event',
    JSON.stringify(frozenAttempt) === frozenBefore && Array.isArray(frozenAttempt.data.stream),
  );

  // assistant/attempt without any usage in stream must not invent a usage key,
  // while legacy top-level usage survives when stream has no usage chunk.
  const noUsageAttempt = historyEvents(ctxWith(undefined), [
    {
      type: 'assistant/attempt',
      seq: 7,
      data: {
        turn: 1,
        step: 2,
        stream: [{ type: 'chunk', time: 1700000000300, chunk: { type: 'text-delta', text: 'x' } }],
      },
    },
    {
      type: 'assistant/attempt',
      seq: 8,
      data: {
        turn: 1,
        step: 3,
        usage: { inputTokens: 25, outputTokens: 4 },
        stream: [],
      },
    },
  ]);
  check(
    'assistant/attempt omits usage when unmeasured and keeps legacy top-level usage fallback',
    !('stream' in noUsageAttempt[0].data) &&
      !('usage' in noUsageAttempt[0].data) &&
      noUsageAttempt[0].data.firstTokenTime === 1700000000300 &&
      !('stream' in noUsageAttempt[1].data) &&
      noUsageAttempt[1].data.usage?.inputTokens === 25 &&
      noUsageAttempt[1].data.usage?.outputTokens === 4,
    JSON.stringify(noUsageAttempt.map((e) => e.data)),
  );

  // assistant/message without top-level usage falls back to stream's last usage;
  // when top-level usage exists, top-level wins (matching DSH usageOf).
  const msgFallback = historyEvents(ctxWith(undefined), [
    {
      type: 'assistant/message',
      seq: 9,
      data: {
        turn: 1,
        step: 4,
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        stream: [
          { type: 'chunk', time: 1700000000400, chunk: { type: 'text-delta', text: 'ok' } },
          { type: 'chunk', time: 1700000000410, chunk: { type: 'usage', usage: { inputTokens: 11, outputTokens: 1 } } },
          { type: 'chunk', time: 1700000000450, chunk: { type: 'usage', usage: { inputTokens: 44, outputTokens: 6 } } },
        ],
      },
    },
    {
      type: 'assistant/message',
      seq: 10,
      data: {
        turn: 1,
        step: 5,
        message: { role: 'assistant', content: [{ type: 'text', text: 'top' }] },
        usage: { inputTokens: 70, outputTokens: 9 },
        stream: [
          { type: 'chunk', time: 1700000000500, chunk: { type: 'text-delta', text: 'top' } },
          { type: 'chunk', time: 1700000000510, chunk: { type: 'usage', usage: { inputTokens: 999, outputTokens: 999 } } },
        ],
      },
    },
  ]);
  check(
    'assistant/message falls back to stream usage when top-level is absent and prefers top-level when present',
    !('stream' in msgFallback[0].data) &&
      msgFallback[0].data.firstTokenTime === 1700000000400 &&
      msgFallback[0].data.usage?.inputTokens === 44 &&
      msgFallback[0].data.usage?.outputTokens === 6 &&
      !('stream' in msgFallback[1].data) &&
      msgFallback[1].data.firstTokenTime === 1700000000500 &&
      msgFallback[1].data.usage?.inputTokens === 70 &&
      msgFallback[1].data.usage?.outputTokens === 9,
    JSON.stringify(msgFallback.map((e) => e.data)),
  );

  // Large retry stream pressure check (65 x 1 MiB attempt streams must shrink well below 64 MiB).
  const bigChunk = { type: 'chunk', time: 1700000001000, chunk: { type: 'text-delta', text: 'x'.repeat(1024 * 1024) } };
  const bigUsage = { type: 'chunk', time: 1700000001100, chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 8, cacheReadTokens: 12 } } };
  const bigAttempts = Array.from({ length: 65 }, (_, idx) => ({
    type: 'assistant/attempt',
    seq: idx,
    time: 1700000001200 + idx,
    data: { turn: 1, step: idx + 1, stream: [bigChunk, bigUsage] },
  }));
  const trimmedAttempts = historyEvents(ctxWith(undefined), bigAttempts);
  const trimmedBytes = Buffer.byteLength(JSON.stringify(trimmedAttempts));
  check(
    '65 x 1 MiB assistant/attempt streams shrink far below the 64 MiB transport ceiling',
    trimmedAttempts.length === 65 &&
      trimmedBytes < 100_000 &&
      trimmedAttempts.every((e) => !('stream' in e.data) && e.data.usage?.inputTokens === 100 && e.data.firstTokenTime === 1700000001000),
    `bytes=${trimmedBytes}, count=${trimmedAttempts.length}`,
  );

  // assistantUsage(event): reusable helper for bridge server latest-usage routing.
  check(
    'assistantUsage follows DSH usageOf rules without scanning firstTokenTime',
    (() => {
      const fromAttemptStream = assistantUsage(frozenAttempt);
      const fromAttemptLegacy = assistantUsage({ type: 'assistant/attempt', data: { usage: { inputTokens: 12, outputTokens: 3 } } });
      const fromMessageTop = assistantUsage({
        type: 'assistant/message',
        data: {
          usage: { inputTokens: 70, outputTokens: 9 },
          stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 999, outputTokens: 999 } } }],
        },
      });
      const fromMessageStream = assistantUsage({
        type: 'assistant/message',
        data: {
          stream: [
            { type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } } },
            { type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 44, outputTokens: 6 } } },
          ],
        },
      });
      return (
        fromAttemptStream?.inputTokens === 100 &&
        fromAttemptStream?.cacheReadTokens === 12 &&
        fromAttemptLegacy?.inputTokens === 12 &&
        fromMessageTop?.inputTokens === 70 &&
        fromMessageStream?.inputTokens === 44 &&
        assistantUsage({ type: 'assistant/attempt', data: { stream: [] } }) === undefined &&
        assistantUsage({ type: 'tool/result', data: { usage: { inputTokens: 1 } } }) === undefined &&
        assistantUsage(null) === undefined
      );
    })(),
  );
}

// ---- BR-08: the compatibility cache is private, and every reuse is checked ----
// The copy directory lives in the OS temp dir, which is world-writable. A name
// that only contains the uid is not ownership: another local user can create it
// first, and a recursive `mkdir` silently accepts both that directory and a
// symlink to one. The staging name used to be predictable (`<target>.<pid>.tmp`),
// so a pre-placed symlink there was followed by `copyFileSync`; and a target
// symlink of the same size was reused instead of the real copy.
//
// These cases need a module instance whose `tmpdir()` is the scenario root, and
// `COPY_DIRECTORY` is computed at import time, so each scenario runs in a fresh
// child process with its own `TMPDIR`. The assertion is on the bytes a host
// would fetch and on the victim file staying untouched — not on internal
// function names.
const BR08_SCENARIO = `
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostImagePath } from ${JSON.stringify(new URL('../dsh-bridge/lib/image-host-path.js', import.meta.url).href)};

const root = process.env.SCENARIO_ROOT;
const scenario = process.argv[2];
const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
const cache = join(root, 'paseo-dsh-attachments-' + uid);
const storeDir = join(root, 'store');
mkdirSync(storeDir, { recursive: true });
const digest = 'f'.repeat(64);
const source = join(storeDir, digest);
writeFileSync(source, 'SOURCE_BYTES');
const victim = join(root, 'victim');
let victimDir;
if (scenario === 'dir-symlink') {
  victimDir = join(root, 'victim-dir');
  mkdirSync(victimDir);
  symlinkSync(victimDir, cache);
} else if (scenario === 'dir-wide') {
  mkdirSync(cache, { mode: 0o777 });
  chmodSync(cache, 0o777);
} else if (scenario === 'target-symlink') {
  mkdirSync(cache, { mode: 0o700 });
  writeFileSync(victim, 'VICTIM_BYTES');
  symlinkSync(victim, join(cache, digest + '.png'));
} else if (scenario === 'staging-symlink') {
  mkdirSync(cache, { mode: 0o700 });
  writeFileSync(victim, 'VICTIM_BYTES');
  symlinkSync(victim, join(cache, digest + '.png.' + process.pid + '.tmp'));
}
const returned = hostImagePath(source, 'image/png');
let copyBytes;
try { copyBytes = readFileSync(returned, 'utf8'); } catch { copyBytes = undefined; }
let victimBytes;
try { victimBytes = readFileSync(victim, 'utf8'); } catch { victimBytes = undefined; }
let cacheMode;
try { cacheMode = (lstatSync(cache).mode & 0o777).toString(8); } catch { cacheMode = undefined; }
let victimDirFiles = [];
try { victimDirFiles = readdirSync(victimDir); } catch { victimDirFiles = []; }
process.stdout.write(JSON.stringify({ returned, copyBytes, victimBytes, cacheMode, victimDirFiles }));
`;

const BR08_ROOT = mkdtempSync(join(tmpdir(), 'image-host-path-br08-'));
const BR08_SCRIPT = join(BR08_ROOT, 'scenario.mjs');
writeFileSync(BR08_SCRIPT, BR08_SCENARIO);
/** Run one BR-08 scenario in its own process, with a private TMPDIR. */
const runBr08 = (scenario) => {
  const root = join(BR08_ROOT, scenario);
  mkdirSync(root, { recursive: true });
  const child = spawnSync(process.execPath, [BR08_SCRIPT, scenario], {
    env: { ...process.env, TMPDIR: root, SCENARIO_ROOT: root },
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (child.status !== 0) return { error: child.stderr || `exit ${child.status}` };
  try {
    return JSON.parse(child.stdout);
  } catch (error) {
    return { error: `unparseable scenario output: ${child.stdout} (${error.message})` };
  }
};
const br08Cache = (scenario, suffix = '') =>
  join(BR08_ROOT, scenario, `paseo-dsh-attachments-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`, `ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff${suffix}`);
const SOURCE_BYTES = 'SOURCE_BYTES';
{
  // A symlinked cache directory: using it would write inside somebody else's
  // directory. The contract of this module is that a picture that cannot be
  // copied still delivers the store's own path.
  const scenario = 'dir-symlink';
  const out = runBr08(scenario);
  check(
    'a cache directory that is a symlink is refused and the store path is returned',
    out.error === undefined
      && out.returned === join(BR08_ROOT, scenario, 'store', 'f'.repeat(64))
      && Array.isArray(out.victimDirFiles) && out.victimDirFiles.length === 0,
    out.error ?? `returned=${out.returned} victimDirFiles=${JSON.stringify(out.victimDirFiles)}`,
  );
}
{
  // A pre-existing directory owned by this user but left world-writable: the
  // mode must be repaired before anything is written into it.
  const scenario = 'dir-wide';
  const out = runBr08(scenario);
  check(
    'an existing cache directory with group/other permissions is tightened to 0700',
    out.error === undefined
      && out.returned === br08Cache(scenario, '.png')
      && out.copyBytes === SOURCE_BYTES
      && out.cacheMode === '700',
    out.error ?? `returned=${out.returned} mode=${out.cacheMode} bytes=${JSON.stringify(out.copyBytes)}`,
  );
}
{
  // A same-size symlink at the deterministic target: the old size-only guard
  // reused it and the host fetched the victim's bytes. Reuse must require a real
  // regular file; the atomic rename then replaces the link itself.
  const scenario = 'target-symlink';
  const out = runBr08(scenario);
  check(
    'a same-size symlink at the target is never reused; the real copy replaces it',
    out.error === undefined
      && out.returned === br08Cache(scenario, '.png')
      && out.copyBytes === SOURCE_BYTES
      && out.victimBytes === 'VICTIM_BYTES',
    out.error ?? `returned=${out.returned} copy=${JSON.stringify(out.copyBytes)} victim=${JSON.stringify(out.victimBytes)}`,
  );
}
{
  // The old, predictable staging name with a pre-placed symlink. The random
  // exclusive staging file must leave the victim alone.
  const scenario = 'staging-symlink';
  const out = runBr08(scenario);
  check(
    'a symlink at the old predictable staging path is not followed',
    out.error === undefined
      && out.returned === br08Cache(scenario, '.png')
      && out.copyBytes === SOURCE_BYTES
      && out.victimBytes === 'VICTIM_BYTES',
    out.error ?? `returned=${out.returned} copy=${JSON.stringify(out.copyBytes)} victim=${JSON.stringify(out.victimBytes)}`,
  );
}

// The copies are a cache the module reuses, so clear only what this run wrote.
rmSync(WORK, { recursive: true, force: true });
rmSync(BR08_ROOT, { recursive: true, force: true });
for (const extension of ['.png', '.jpg']) rmSync(copyFor(extension), { force: true });

const failed = results.filter((result) => !result.pass).length;
console.log(`\n  ${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
