/**
 * Stamp DSH's image attachments with the host path Paseo's markdown renderer
 * needs, on the way out to the plugin.
 *
 * DSH hands a picture to a model as an attachment *reference*
 * (`{attachmentId: "sha256:…", mediaType, bytes, width, height, name}`). Paseo's
 * provider items have no field for binary content: a provider renders a picture
 * by emitting an `assistant_message` whose text is
 * `![alt](file:///absolute/path)`, and the host fetches the bytes over its own
 * file RPC. Only this process holds DSH's `ctx`, so only this process can turn a
 * reference into the durable absolute path that survives the source file being
 * deleted (`attachments.imageHostPath(ref)` -> `<DSH_HOME>/attachments/v1/
 * objects/<xx>/<sha256>`); the plugin half cannot resolve it at all.
 *
 * The reference's own fields are left exactly as they are — `hostPath` is
 * appended, nothing is removed or rewritten. A picture that cannot be resolved
 * (no attachment store, a throwing `imageHostPath`, a non-string answer) keeps
 * its block untouched and the event is still delivered: a picture the host
 * cannot fetch is a missing row, never a lost tool result.
 *
 * ### Why an extension-bearing copy exists at all
 *
 * The host's file explorer classifies a file as an image by its *extension* and
 * never sniffs the bytes — `IMAGE_MIME_TYPES` is keyed by `.png/.jpg/.jpeg/
 * .gif/.webp/.svg`, and anything else that is not valid UTF-8 falls through to
 * `kind: "binary"` (`@getpaseo/server/dist/server/server/file-explorer/
 * service.js`). DSH's store is content addressed and writes the digest *alone*:
 * `<DSH_HOME>/attachments/v1/objects/<xx>/<sha256>`, no extension. A JPEG
 * therefore resolves to `kind: "binary"`, the host's picture row throws
 * `"image" !== kind` **after** the bytes have crossed the wire, and the user
 * sees "Image preview unavailable" — a row that looks like a rendering bug and
 * is really a naming one.
 *
 * So an extensionless path is replaced by a copy named `<sha256><ext>`, the
 * extension taken from the attachment's `mediaType` and never from its `name`
 * (DSH re-encodes on the way in, so a file called `tool-rows.png` can be
 * `image/jpeg`, and `name` would write the wrong extension). The copy name is
 * deterministic because the plugin's replay dedup depends on it: the same stored
 * log has to rebuild byte-identical markdown, and a random name would emit a
 * second picture row on every reopen.
 *
 * **The official answer wins.** The moment `imageHostPath()` returns a path that
 * already carries an extension, nothing is copied and the store's own path is
 * stamped. That branch is the point of the shim rather than a detail of it: the
 * copy is a compatibility bridge for today's extensionless store, and it must
 * retire itself silently once the store starts naming its own files.
 *
 * This lives in its own dependency-free module, beside `archived-lineage.js`,
 * because `server.js` imports profile-only packages (`@deepseek-ai/dsh-brand`,
 * `dsh-llm`, …) and so cannot be loaded by an offline check. Server tests
 * require this file directly.
 *
 * @module dsh-paseo-bridge/image-host-path
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, constants, lstatSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

/**
 * The media types the host classifies as an image, mapped to the extension it
 * needs to see. The host's own table is keyed by extension, so this is its
 * inverse and has to be kept in step with it.
 */
const EXTENSION_BY_MEDIA_TYPE = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['image/svg+xml', '.svg'],
]);

/**
 * Where the compatibility copies live. Under the OS temp dir on purpose: DSH's
 * attachment store is content addressed and read-only to us, and a copy beside
 * it would be collected by nothing.
 *
 * The name carries the uid, but a uid-bearing name is only a hint, not
 * ownership: `tmpdir()` is world-writable on Linux, so another local user can
 * create this exact path first and then read (the digests enumerate every
 * picture this user has looked at) and write into it. `ensureCopyDirectory()`
 * below therefore verifies the object itself — real directory, owned by this
 * uid, no group/other permissions — before anything is staged there.
 */
const COPY_DIRECTORY = join(
  tmpdir(),
  `paseo-dsh-attachments-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`,
);

/**
 * Make sure the compatibility copy directory is a private directory this
 * process owns.
 *
 * `mkdirSync({ recursive: true, mode: 0o700 })` is not a check: it silently
 * accepts an existing directory (whatever its mode and owner) and a symlink to
 * one. The three properties that make a copy cache safe are therefore asserted
 * explicitly on every use:
 *
 *   - `lstatSync`, so a symlink is not mistaken for a directory;
 *   - the owner is this uid (when the platform has one);
 *   - no group/other permission bits. A directory we already own that is merely
 *     too open is repaired to 0700; one we do not own is refused outright.
 *
 * A false answer means "do not use this cache"; the caller falls back to the
 * store's own path, which is the module's contract for every failure.
 *
 * @returns {boolean} Whether staging into `COPY_DIRECTORY` is safe.
 */
function ensureCopyDirectory() {
  let stats;
  try {
    try {
      mkdirSync(COPY_DIRECTORY, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') return false;
    }
    stats = lstatSync(COPY_DIRECTORY);
  } catch {
    return false;
  }
  if (!stats.isDirectory()) return false;
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) return false;
  if ((stats.mode & 0o077) !== 0) {
    try {
      chmodSync(COPY_DIRECTORY, 0o700);
      stats = lstatSync(COPY_DIRECTORY);
    } catch {
      return false;
    }
    if ((stats.mode & 0o077) !== 0) return false;
  }
  return true;
}

/**
 * Whether the existing target may be reused: a real regular file of the same
 * size. `lstatSync` is the point — `statSync` followed a pre-placed symlink and
 * served bytes from whatever it pointed at, including a same-size substitution.
 * A non-regular target is not an answer; the caller replaces it via `rename`.
 *
 * @param {string} target - the deterministic copy path.
 * @param {number} sourceSize - the store file's size.
 * @returns {boolean}
 */
function reusableCopy(target, sourceSize) {
  let existing;
  try {
    existing = lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return existing.isFile() && existing.size === sourceSize;
}

/**
 * The extension one media type needs, or `undefined` when the host has no image
 * entry for it. Parameters are dropped (`image/svg+xml; charset=utf-8`).
 *
 * @param {unknown} mediaType - the attachment's own media type.
 * @returns {string | undefined} e.g. `.jpg`, or `undefined`.
 */
function extensionFor(mediaType) {
  if (typeof mediaType !== 'string') return undefined;
  return EXTENSION_BY_MEDIA_TYPE.get(mediaType.split(';')[0].trim().toLowerCase());
}

/**
 * Copy one attachment beside its extension, reusing an existing copy.
 *
 * The copy lands by `rename`, never by writing the target in place: a reader can
 * then never catch a half-written file, and a copy interrupted by a kill or a
 * full disk is retried on the next event instead of being served truncated
 * forever.
 *
 * The staging file must not be predictable: the old name (`<target>.<pid>.tmp`)
 * let another local user pre-place a symlink there and `copyFileSync` followed
 * it, overwriting an arbitrary same-permission file. A random name created with
 * `COPYFILE_EXCL` fails instead of following anything already at that path.
 *
 * Every failure is a `undefined` answer rather than a throw: this runs on the
 * event path, and the caller's contract is that a picture which cannot be made
 * renderable still delivers its tool result. The alternative — throwing — would
 * turn a cosmetic gap into a lost tool row.
 *
 * @param {string} source - the store's own absolute path.
 * @param {string} extension - the extension the host needs, with its dot.
 * @returns {string | undefined} the copy's absolute path, or `undefined`.
 */
function copyBeside(source, extension) {
  const name = basename(source);
  if (name === '') return undefined;
  if (!ensureCopyDirectory()) return undefined;
  const target = join(COPY_DIRECTORY, `${name}${extension}`);
  let staging;
  try {
    // Reuse only a real regular file of the same size: a truncated copy left by
    // an interrupted write is not an answer, and neither is a symlink or any
    // other non-file placed at this name. (A same-size *regular* substitution by
    // the same uid is outside the boundary; another user cannot reach a 0700
    // directory owned by us.)
    const sourceSize = statSync(source).size;
    if (sourceSize > 0 && reusableCopy(target, sourceSize)) return target;
    // Stage beside the target, then rename into place. `rename` is atomic within
    // one filesystem, and that is what makes the cache safe on both counts:
    //   - the daemon runs several sessions, and two of them can replay the same
    //     attachment at once; writing straight to `target` lets one read a
    //     half-written file;
    //   - a copy interrupted by a kill or a full disk would leave a *partial*
    //     file at `target`, and the size guard above would then serve that
    //     truncated image forever instead of retrying.
    staging = join(COPY_DIRECTORY, `.${name}${extension}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    copyFileSync(source, staging, constants.COPYFILE_EXCL);
    renameSync(staging, target);
    return target;
  } catch {
    // A leftover `.tmp` is untidy, never wrong — and the caller's answer below
    // is the store's own path either way.
    if (staging !== undefined) {
      try {
        unlinkSync(staging);
      } catch {
        // Nothing staged, or nothing we can do about it.
      }
    }
    return undefined;
  }
}

/**
 * The path the host should fetch for one resolved attachment.
 *
 * The store's own path is returned whenever it already carries an extension —
 * the official answer always wins, and no copy is made. Only an extensionless
 * path is replaced by a copy carrying the extension its `mediaType` implies.
 * When no copy can be made (an unknown media type, a source that is gone, an
 * unwritable temp dir) the store's path comes back unchanged, so the worst case
 * is exactly the row that failed before this shim existed.
 *
 * @param {string} hostPath - what `attachments.imageHostPath()` answered.
 * @param {unknown} mediaType - the attachment's own media type.
 * @returns {string} an absolute path, never empty.
 */
export function hostImagePath(hostPath, mediaType) {
  if (extname(hostPath) !== '') return hostPath;
  const extension = extensionFor(mediaType);
  if (extension === undefined) return hostPath;
  return copyBeside(hostPath, extension) ?? hostPath;
}

/**
 * One event, with `hostPath` appended to each image block of a tool result that
 * can be resolved.
 *
 * Only `tool/result` is touched — that is where DSH puts a tool's content blocks
 * — and only when `data.message.content` really is an array. Every other shape
 * is returned as-is, which is the common case.
 *
 * @param {{get(name: string): unknown}} ctx - the DSH profile context.
 * @param {unknown} event - one session event, `{type, seq?, time?, data}`.
 * @returns {unknown} the same object, or a copy carrying the extra fields. The
 *   original is returned when nothing changed, so callers copy only when there
 *   is something to copy.
 */
export function withImageHostPaths(ctx, event) {
  if (event === null || typeof event !== 'object') return event;
  if (event.type !== 'tool/result') return event;
  const data = event.data;
  if (data === null || typeof data !== 'object') return event;
  const message = data.message;
  if (message === null || typeof message !== 'object') return event;
  const content = message.content;
  if (!Array.isArray(content)) return event;

  let attachments;
  try {
    attachments = ctx?.get?.('attachments');
  } catch {
    // A context that refuses the lookup is the same case as one without the
    // service: no path, no picture, event intact.
    return event;
  }
  if (attachments === null || typeof attachments !== 'object') return event;
  if (typeof attachments.imageHostPath !== 'function') return event;

  let changed = false;
  const next = content.map((block) => {
    if (block === null || typeof block !== 'object') return block;
    if (block.type !== 'image') return block;
    const attachment = block.attachment;
    if (attachment === null || typeof attachment !== 'object') return block;
    // A held child frame is stamped when it is finally flushed, but a frame that
    // was already stamped is never recomputed: the first answer is the one the
    // block keeps.
    if (typeof block.hostPath === 'string' && block.hostPath !== '') return block;
    let hostPath;
    try {
      hostPath = attachments.imageHostPath(attachment);
    } catch {
      // An invalid reference throws DSH's `AttachmentError`; the block keeps its
      // reference and the tool result still reaches Paseo.
      return block;
    }
    if (typeof hostPath !== 'string' || hostPath === '') return block;
    changed = true;
    return { ...block, hostPath: hostImagePath(hostPath, attachment.mediaType) };
  });
  if (!changed) return event;
  return { ...event, data: { ...data, message: { ...message, content: next } } };
}

/** Extract first-token timestamp from compact `data.stream` before dropping chunks. */
function streamFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (const candidate of stream) {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    if (candidate.type === 'chunk') {
      if (typeof candidate.time !== 'number') continue;
      const chunk = candidate.chunk;
      if (chunk !== null && typeof chunk === 'object') {
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text !== '') return candidate.time;
        if (chunk.type === 'tool-call-delta' && (chunk.argumentsDelta !== '' || chunk.name !== undefined)) return candidate.time;
      }
      continue;
    }
    if (typeof candidate.type !== 'string' || typeof candidate.time0 !== 'number' || !Array.isArray(candidate.dt)) continue;
    if (candidate.type === 'tool-call-chunks' && candidate.name !== undefined) return candidate.time0;
    const fragments = candidate.type === 'tool-call-chunks' ? (candidate.args ?? []) : (candidate.texts ?? []);
    let time = candidate.time0;
    for (let index = 0; index < fragments.length; index += 1) {
      if (index > 0) time += candidate.dt[index - 1] ?? 0;
      if (fragments[index] !== '') return time;
    }
  }
  return undefined;
}

/**
 * Extract the last provider usage sample embedded in a compact `data.stream`.
 *
 * Mirrors `@deepseek-ai/dsh-llm`'s `lastAssistantStreamChunk(stream, 'usage')?.usage`
 * so the replay projection preserves usage on `assistant/attempt` (where DSH
 * 0.3.0-rc.2 writes usage only inside `stream`) and `assistant/message` fallback
 * records before dropping the bulky chunk array.
 *
 * @param {unknown} stream - compact stream record array.
 * @returns {Record<string, unknown> | undefined}
 */
function streamLastUsage(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const candidate = stream[index];
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    if (candidate.type !== 'chunk') continue;
    const chunk = candidate.chunk;
    if (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk)) continue;
    if (chunk.type !== 'usage') continue;
    const usage = chunk.usage;
    return usage !== null && typeof usage === 'object' && !Array.isArray(usage) ? usage : undefined;
  }
  return undefined;
}

/**
 * Extract the provider usage record for an `assistant/message` or `assistant/attempt`
 * event without scanning first-token timestamps.
 *
 * Follows DSH `dsh-token-meter`'s `usageOf` rule:
 * - `assistant/message`: prefers top-level `data.usage`, falling back to the last
 *   `usage` chunk in `data.stream`.
 * - `assistant/attempt`: prefers the last `usage` chunk in `data.stream`, falling
 *   back to top-level `data.usage` (bridge-projected replay copies and legacy logs).
 *
 * @param {unknown} event - one session event, `{type, data}`.
 * @returns {Record<string, unknown> | undefined}
 */
export function assistantUsage(event) {
  if (event === null || typeof event !== 'object') return undefined;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const topUsage =
    data.usage !== null && typeof data.usage === 'object' && !Array.isArray(data.usage)
      ? data.usage
      : undefined;
  if (event.type === 'assistant/message') {
    return topUsage ?? streamLastUsage(data.stream);
  }
  return streamLastUsage(data.stream) ?? topUsage;
}

/**
 * Project one `assistant/message` or `assistant/attempt` event's `data` for
 * `paseo/history` replay: preserve resolved `usage` (via {@link assistantUsage})
 * and `firstTokenTime` first, then strip the bulky `data.stream` chunk array.
 *
 * Only the outgoing wire copy is trimmed — the persisted log and the caller's
 * original event object are never mutated, and events without `stream` return
 * `data` unchanged.
 *
 * @param {{type?: string, data?: unknown}} event - one stored event.
 * @returns {unknown} the original `data` reference, or a trimmed copy without `stream`.
 */
export function withoutAssistantStream(event) {
  if (event === null || typeof event !== 'object') return event;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return event.data;
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  // `in` rather than `!== undefined`: a present-but-undefined key would still be
  // a key this projection invented, and a log written by another producer may
  // legitimately carry `stream: null`. Both are "has no stream chunks".
  if (!('stream' in data)) return data;
  const hasFirstTokenTime =
    typeof data.firstTokenTime === 'number' && Number.isFinite(data.firstTokenTime);
  const firstTokenTime = hasFirstTokenTime ? undefined : streamFirstTokenTime(data.stream);
  const resolvedUsage = assistantUsage(event);
  // Copy `usage` onto the projection whenever `assistantUsage` resolved it from
  // `stream` (stream-first on `assistant/attempt`, fallback on `assistant/message`);
  // when `assistantUsage` selected `data.usage` itself, `rest` already carries it.
  const extractedUsage =
    resolvedUsage !== undefined && resolvedUsage !== data.usage ? resolvedUsage : undefined;
  const { stream: _stream, ...rest } = data;
  if (firstTokenTime === undefined && extractedUsage === undefined) return rest;
  return {
    ...rest,
    ...(firstTokenTime === undefined ? {} : { firstTokenTime }),
    ...(extractedUsage === undefined ? {} : { usage: { ...extractedUsage } }),
  };
}

/**
 * The event types the plugin actually reads out of a `paseo/history` replay.
 *
 * Every other type in a stored log is dropped before it reaches the wire, and
 * that is the single largest remaining reduction in the replay payload after
 * `stream` was removed: on a real 9803-event session the `paseo/history` response
 * goes **19.73 MiB -> 15.19 MiB (-23.0%)** and 9803 -> 5753 events, because the
 * dropped events are 4.54 MiB of it — led by `request/header` (71 events,
 * 3.59 MiB, 18.2% of the whole response: one full tool schema list per step) and
 * `agent/inbox/spliced` (527 events, 0.61 MiB), plus the `step/*` bracket pair
 * that fires around every assistant step (3286 events, 0.26 MiB).
 *
 * **Derived from the consumers, not guessed.** Both replay paths take this same
 * response, so the set is the union of what the two of them read:
 *
 * - `TimelineBuilder.consume` (`paseo-plugin/server/timeline.ts`) switches on
 *   `assistant/message`, `tool/call`, `tool/result`, `command/run`,
 *   `command/done`, `compaction/start`, `compaction/summary`, `compaction/end`,
 *   `subagent/catalog` (rc.3's roster fact; it draws no row, it only teaches the
 *   member labels the rows after it read) and `turn/end`; everything else in
 *   its `default:` branch yields zero rows.
 * - `DshSession.replayHistory` reads `user/message` itself (for the human's
 *   turns), plus `assistant/attempt` and `llm/retry-started` to match DSH
 *   `dsh-token-meter`'s retry-aware token accounting (`assistant/attempt`'s
 *   bulky `stream` is stripped after preserving `usage` and `firstTokenTime`).
 * - `DshSession.replaySubagents` and `#seedSubagentReplayState` replay each
 *   native child's log from this same response: `DshChildSession.replay` reads
 *   `turn/start` (so a child killed mid-turn closes as `canceled` rather than
 *   pulsing forever) and `subagent/descriptor` (the child's durable title),
 *   while `extractSubagentTelemetryFromEvents` (`shared/subagent-card.ts`)
 *   reads `model/selection` to restore the child's selected model.
 *
 * `command/*` and `compaction/*` look exotic but are each only a handful of
 * events in a whole session: they are kept because the plugin renders them, not
 * because they matter for size. `turn/end` is load-bearing — it is what closes
 * the replayed turn and cancels tools a killed process left running.
 *
 * **`system/message` is deliberately absent.** It is a surface node (it can
 * carry a `surfaceOp`), so the fold needs it, but no consumer above reads it
 * back; it is dropped only because the fold already ran (see
 * {@link historyEvents}). The same holds for `developer/message`, `llm/retry`
 * (only `llm/retry-started` opens a new billable attempt boundary) and the
 * `step/*`, `request/*` family.
 *
 * A whitelist rather than a blacklist is the point: a type this list has never
 * heard of is dropped, so a future DSH event type that starts mattering shows up
 * as a missing row rather than as an invisible payload regression. The bridge
 * and the plugin ship as one unit (`bridge-assets.ts` embeds this file), so the
 * list can only drift from the consumers in a build that ships both halves
 * together.
 */
export const REPLAYED_EVENT_TYPES = new Set([
  'tool-workflow/run-start',
  'tool-workflow/agent-start',
  'tool-workflow/agent-end',
  'tool-workflow/run-end',
  'goal/change',
  'assistant/message',
  'assistant/attempt',
  'llm/retry-started',
  'model/selection',
  'tool/call',
  'tool/result',
  'command/run',
  'command/done',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'turn/end',
  'turn/start',
  'user/message',
  'agent-preset/selected',
  'subagent/descriptor',
  // DSH 0.2.2-rc.3's member directory: `{version:3, name, label, …}` in the
  // PARENT's log, and the only place a `send_message` target's description can
  // be learned from (the old `spawn_teammate` / `list_agents` JSON does not
  // exist on rc.3). Without it here, a reopened session replays no roster and
  // every member row silently falls back to its English wire target — the
  // replay path is exactly where the plugin gets this fact back after a reload.
  'subagent/catalog',
]);

/**
 * Whether the plugin reads this stored event back after a replay.
 *
 * Separate from {@link REPLAYED_EVENT_TYPES} so the predicate can be asserted on
 * its own, and so an event with no `type` (a corrupt line) is dropped rather
 * than crashing the filter.
 *
 * @param {{type?: unknown}} event - one stored event.
 * @returns {boolean}
 */
export function isReplayedEventType(event) {
  return event !== null && typeof event === 'object' && REPLAYED_EVENT_TYPES.has(event.type);
}

/**
 * Project a stored session log onto the `paseo/history` wire shape, keeping only
 * the events the plugin reads (see {@link REPLAYED_EVENT_TYPES}), stamping every
 * image attachment (see {@link withImageHostPaths}) and dropping the assistant
 * typing record (see {@link withoutAssistantStream}).
 *
 * Reopening a session replays through here, and that is the path an image
 * matters most on: `data.meta.path` is the *source* file, which is typically
 * long gone, while the attachment copy is the durable one. The field projection
 * (`type`, `seq?`, `time?`, `ignorable?`, `data`) is exactly what `history()`
 * used to inline; it lives beside the injection rule so the replay path can be
 * asserted without a DSH profile.
 *
 * `ignorable` rides along even though nothing here reads it: DSH's contract is
 * that an event *without* the marker MUST make a reader refuse to reconstruct
 * the session rather than drop it silently (see the surface node note below).
 * Only *consumed* types are projected, so the marker stays on every frame that
 * survives — this is a renderer's projection, not a session reconstruction.
 *
 * ### Ordering: the filter runs after the surface fold, never before
 *
 * `history()` nests this as `historyEvents(ctx, visibleEvents(...))`, and both
 * halves depend on it:
 *
 * - the fold resolves a rewind's shadowed range against the log's surface node
 *   list, and it needs the events' own `seq`/`surfaceOp` fields — not this wire
 *   shape;
 * - `system/message` is a surface node but is not in {@link REPLAYED_EVENT_TYPES}.
 *   Filtering first would delete it from the fold's node list, and a rewind
 *   range anchored on one would stop resolving — silently, leaving the withdrawn
 *   turns in the replayed transcript.
 *
 * Running the filter here also keeps `seq` untouched, so `user:history:<seq>`
 * item ids and `child.replay`'s `seq < inheritedEventCount` prefix check are
 * exactly what they were before the events were dropped.
 *
 * @param {{get(name: string): unknown}} ctx - the DSH profile context.
 * @param {unknown} events - the stored events, already folded to the surface.
 * @returns {Array<object>} wire frames, image blocks stamped where resolvable.
 */
export function historyEvents(ctx, events) {
  if (!Array.isArray(events)) return [];
  return events.filter(isReplayedEventType).map((event) =>
    withImageHostPaths(ctx, {
      type: event.type,
      ...(event.seq === undefined ? {} : { seq: event.seq }),
      ...(event.time === undefined ? {} : { time: event.time }),
      ...(event.ignorable === undefined ? {} : { ignorable: event.ignorable }),
      data: withoutAssistantStream(event),
    }),
  );
}
