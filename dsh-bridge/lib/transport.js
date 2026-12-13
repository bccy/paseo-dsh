/**
 * Newline-delimited JSON-RPC 2.0 over byte streams.
 *
 * This is deliberately modelled on the shipped `dsh-sdk-protocol` transport,
 * but it exists as a local copy for two reasons:
 *
 * 1. `@deepseek-ai/dsh-sdk-protocol` / `dsh-sdk-jsonrpc-server` are not
 *    published at the runtime version and are not resolvable from a profile,
 *    so importing them would drag an unresolvable dependency into the profile.
 * 2. The Paseo bridge needs the *server -> client request* direction, which the
 *    shipped SDK transport supports but never exercises.
 *
 * @module dsh-paseo-bridge/transport
 */
import { StringDecoder } from 'node:string_decoder';

/**
 * Default cap on one unterminated inbound frame: 256 MiB.
 *
 * The same bound the plugin's side of this pipe has enforced since its frame
 * reader was split out (`DEFAULT_MAX_PENDING_BYTES` in
 * `paseo-plugin/server/frame-reader.ts`). It matters more here: this process is
 * shared by every session, so one frame that never terminates — malformed
 * output, or a peer killed mid-write — growing the retained buffer without a
 * limit is an OOM that ends all of them. Both defaults are pinned by their
 * offline checks at 256 MiB so the two ends cannot drift apart again.
 *
 * Counted with `String#length` — the unit the retained chunks are stored in.
 * V8 keeps ASCII text at one byte per code unit and everything else at two, so
 * the real footprint is within a factor of two of this number; the point is that
 * it is a bound, not an exact byte count.
 */
export const DEFAULT_MAX_PENDING_BYTES = 256 * 1024 * 1024;
const CONTROL_RESERVE_BYTES = 1024 * 1024;
const MAX_RESERVED_RECEIPT_BYTES = 16 * 1024;
const RESERVED_RECEIPTS = new Set([
  'initialize', 'session/prompt', 'session/cancel', 'session/close', 'shutdown',
  'paseo/command/run', 'paseo/revert', 'paseo/permission/set', 'paseo/jobs/stop',
  'paseo/archive', 'paseo/unarchive', 'paseo/plan/set', 'paseo/config/set',
  'paseo/mcp/set', 'paseo/settings/set',
]);
const MAX_QUEUED_FRAMES = 65536;

function boundedChildAnnouncement(frame, limit) {
  const { sessionId, parentSessionId, label, mode, cwd } = frame.params;
  const params = { sessionId, parentSessionId };
  const bytes = () => Buffer.byteLength(JSON.stringify({ ...frame, params })) + 1;
  if (typeof label === 'string') {
    if (label.length <= limit) params.label = label;
    if (label.length > limit || bytes() > limit) {
      params.label = '…';
      const room = limit - bytes();
      if (room < 0) delete params.label;
      else params.label = label.slice(0, Math.floor(room / 6)).toWellFormed() + '…';
    }
  }
  for (const [key, value] of [['mode', mode], ['cwd', cwd]]) {
    if (typeof value !== 'string' || value.length > limit) continue;
    params[key] = value;
    if (bytes() > limit) delete params[key];
  }
  return { ...frame, params };
}

/**
 * A JSON-RPC error response, preserving the wire `code` and optional `data`.
 *
 * Internal on purpose: it is the rejection value for a failed server -> client
 * request (`paseo/question`), and no consumer outside this module catches it by
 * class — the caller only sees an Error, so exporting the type would advertise a
 * contract nobody reads.
 */
class JsonRpcResponseError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'JsonRpcResponseError';
    this.code = code;
    this.data = data;
  }
}

export class PaseoTransport {
  #input;
  #output;
  #decoder = new StringDecoder('utf8');
  /**
   * The chunks of the one inbound line currently being received, in order.
   *
   * Invariant: their concatenation contains no `\n`, so a new chunk is the only
   * place a terminator can be hiding. The line is joined exactly once, when it
   * completes.
   *
   * Two mechanics, and both are needed — this is the same defect
   * `paseo-plugin/server/frame-reader.ts` fixes on the plugin's side of the
   * same pipe, where it cost 56 s for one 39 MB frame:
   *
   * 1. **Scan only the new chunk.** The old reader re-`split('\n')` the whole
   *    accumulated buffer on every `data` event, so a frame that arrived in
   *    thousands of 16 KB chunks scanned its own length thousands of times. An
   *    inbound `session/prompt` carrying a phone photo is ~13 MiB of base64, and
   *    this process serves every session: 2.2 s of blocked event loop stalled
   *    all of them.
   * 2. **Accumulate into an array, never a growing string.** `buffer += chunk`
   *    plus `indexOf` on the result looks linear and is not: `+=` builds a V8
   *    rope and every `indexOf` starts by flattening the whole thing back into a
   *    string, which is the same O(n²) with a smaller constant.
   *
   * Behavior is unchanged, including the details that are easy to "improve"
   * into a regression: a blank line is skipped, a `\r` before the `\n` is kept
   * in the line (the caller's `trim()` is what removes it, exactly as before),
   * a trailing line without a newline stays pending, and an unparsable line is
   * reported on stderr instead of being swallowed.
   *
   * "Pending" is bounded, and that bound is the one thing added here: past
   * {@link DEFAULT_MAX_PENDING_BYTES} the frame is discarded whole — up to and
   * including its terminator, so its tail cannot be glued onto the next frame —
   * reported once on stderr (or through `options.onOverflow`), and parsing
   * resumes at the next newline. Without it, a single malformed frame was an
   * unbounded buffer in the one process every session shares.
   */
  #partial = [];
  #started = false;
  #closed = false;
  #failure;
  #onFailure;
  #maxPendingRequests;
  #maxOutboundQueueBytes;
  #flushTimeoutMs;
  #barriers = new Set();
  #queue = new Set();
  #queuedBytes = 0;
  #overloaded = new Map();
  #draining = false;
  #writing = false;
  #awaitingStreamError = false;
  #requestHandler;
  #pending = new Map();
  #nextId = 1;
  #maxPendingBytes;
  #onOverflow;
  /** Characters retained in {@link #partial}, maintained incrementally. */
  #pendingBytes = 0;
  /**
   * Set when the frame in flight was discarded for exceeding the limit.
   *
   * While set, bytes are dropped until the next newline — that newline ends the
   * *discarded* frame, so it is not a line of its own and the frames after it
   * parse normally.
   */
  #discarding = false;

  /**
   * @param input - inbound byte stream (Paseo -> bridge).
   * @param output - outbound byte stream (bridge -> Paseo).
   * @param options - the unterminated-frame bound and its report callback.
   */
  constructor(input, output, options = {}) {
    this.#input = input;
    this.#output = output;
    this.#maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
    this.#onOverflow = options.onOverflow;
    this.#onFailure = options.onFailure;
    this.#maxPendingRequests = options.maxPendingRequests ?? 256;
    this.#maxOutboundQueueBytes = options.maxOutboundQueueBytes ?? 64 * 1024 * 1024;
    this.#flushTimeoutMs = options.flushTimeoutMs ?? 2000;
    output.on?.('error', this.#onError);
    output.on?.('close', this.#onOutputClose);
    output.on?.('finish', this.#onOutputClose);
  }

  /** Attach stream listeners and begin reading frames. Idempotent. */
  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#input.on('data', this.#onData);
    this.#input.on('error', this.#onError);
    this.#input.on('end', this.#onEnd);
    this.#input.on('close', this.#onEnd);
    if (this.#input.readableEnded || this.#input.destroyed) this.#onEnd();
  }

  /**
   * Detach listeners, mark the transport closed, and reject pending requests
   * without destroying streams.
   *
   * `#closed` used to be declared and checked but never set, so every "closed"
   * guard below was dead. Closing is final here: a later write would target a
   * surface the peer may already have torn down (the point of the flag), and
   * nothing restarts a closed transport. Idempotent, and safe before `start()`:
   * `off()` on streams that never got the listeners is a no-op, while the
   * pending-request drain still matters.
   */
  close() {
    this.#stop(new Error('paseo bridge transport closed'));
  }

  #stop(error) {
    if (this.#closed) return;
    this.#failure = error;
    this.#closed = true;
    this.#started = false;
    this.#input.off('data', this.#onData);
    this.#input.off('error', this.#onError);
    this.#input.off('end', this.#onEnd);
    this.#input.off('close', this.#onEnd);
    this.#output.off?.('drain', this.#onDrain);
    this.#output.off?.('finish', this.#onOutputClose);
    this.#output.off?.('close', this.#onOutputClose);
    if (!this.#awaitingStreamError) this.#output.off?.('error', this.#onError);
    this.#partial = [];
    this.#queue.clear();
    this.#queuedBytes = 0;
    this.#overloaded.clear();
    for (const barrier of this.#barriers) {
      clearTimeout(barrier.timer);
      barrier.reject(error);
    }
    this.#barriers.clear();
    this.#failPending(error);
  }

  /** Install the handler for client -> server requests, replacing any prior one. */
  onRequest(handler) {
    this.#requestHandler = handler;
  }

  /** Wait for prior frame write callbacks; the empty barrier emits no bytes. */
  flush() {
    if (this.#closed) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#onError(new Error('paseo bridge flush timed out')), this.#flushTimeoutMs);
      const barrier = { resolve, reject, timer };
      this.#barriers.add(barrier);
      this.#enqueue('', barrier);
    });
  }

  /** Send a notification; omitted params produce no `params` member. */
  notify(method, params) {
    if (this.#closed) return false;
    const frame = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    const sessionId = params?.sessionId;
    const eventType = method === 'session.event' ? params?.event?.type : undefined;
    if (eventType === 'turn/start' || eventType === 'turn/end') {
      return this.#turnBoundary(frame);
    }
    const control = method === 'session.status' || method === 'paseo/permission-cancelled'
      || method === 'paseo/question-cancelled' || method === 'paseo/settings/changed';
    const error = method === 'session.child-opened' && params != null
      ? this.#write(boundedChildAnnouncement(frame, Math.min(MAX_RESERVED_RECEIPT_BYTES, this.#maxOutboundQueueBytes)), 'receipt')
      : this.#write(frame, control ? 'control' : 'ordinary');
    if (this.#closed) return false;
    if (!error) {
      if (method === 'session.status' && params?.status !== 'running') this.#overloaded.delete(sessionId);
      return true;
    }
    this.#reportOutputError(method, sessionId, error.message);
    return false;
  }

  #turnBoundary(frame) {
    const { sessionId, event } = frame.params;
    const starting = event.type === 'turn/start';
    if (starting) this.#overloaded.delete(sessionId);
    const error = this.#write(frame, 'receipt');
    if (this.#closed) return false;
    if (error) {
      const message = `Incomplete ${event.type}: ${String(error.message).slice(0, 256)}`;
      const data = {};
      if (Number.isSafeInteger(event.data?.turn)) data.turn = event.data.turn;
      if (!starting) {
        this.#reportOutputError(event.type, sessionId, message);
        const kind = event.data?.reason?.kind;
        data.reason = kind === 'aborted' || kind === 'abandoned'
          ? { kind } : { kind: 'error', error: { code: 'UNKNOWN', message: 'Incomplete turn/end' } };
      }
      const boundary = { type: event.type, data };
      if (Number.isSafeInteger(event.seq)) boundary.seq = event.seq;
      if (Number.isFinite(event.time)) boundary.time = event.time;
      const rejected = this.#write({ ...frame, params: { sessionId, event: boundary } }, 'control');
      if (rejected) this.#onError(rejected);
      if (this.#closed) return false;
      if (starting) this.#reportOutputError(event.type, sessionId, message);
    }
    if (!starting) this.#overloaded.delete(sessionId);
    return !this.#closed;
  }

  #reportOutputError(method, sessionId, message) {
    if (this.#overloaded.has(sessionId)) return;
    process.stderr.write(`[bridge] ${method} unavailable: ${message}\n`);
    if (typeof sessionId !== 'string' || !sessionId || Buffer.byteLength(sessionId) > 4096) return;
    const marker = Symbol();
    this.#overloaded.set(sessionId, marker);
    this.#write({
      jsonrpc: '2.0',
      method: 'paseo/output-error',
      params: { sessionId, message },
    }, 'control', () => {
      if (this.#overloaded.get(sessionId) === marker) this.#overloaded.delete(sessionId);
    });
  }

  /**
   * Send a server -> client request and await its response.
   * @param method - JSON-RPC method name.
   * @param params - request parameters.
   * @param signal - optional abandonment signal; aborting drops the pending entry.
   */
  request(method, params, signal) {
    if (this.#closed) return Promise.reject(this.#failure);
    if (signal?.aborted === true) return Promise.reject(signal.reason ?? new Error('aborted'));
    if (this.#pending.size >= this.#maxPendingRequests) {
      return Promise.reject(new Error(`paseo bridge pending request limit ${this.#maxPendingRequests} reached`));
    }
    const id = this.#nextId++;
    const question = method === 'paseo/question';
    const requestId = String(id);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: undefined };
      if (signal !== undefined) {
        entry.onAbort = () => {
          if (!this.#pending.delete(id)) return;
          this.#release(entry);
          reject(signal.reason ?? new Error('aborted'));
          if (question) this.notify('paseo/question-cancelled', { sessionId: params?.sessionId, requestId });
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.#pending.set(id, entry);
      const error = this.#write({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params: question ? { ...params, requestId } : params }),
      });
      if (error && this.#pending.delete(id)) {
        this.#release(entry);
        reject(error);
      }
    });
  }

  #release(entry) {
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = undefined;
    }
  }

  #failPending(error) {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) {
      this.#release(entry);
      entry.reject(error);
    }
  }

  #write(frame, budget = 'ordinary', onSent) {
    if (this.#closed) return;
    try {
      return this.#enqueue(`${JSON.stringify(frame)}\n`, undefined, budget, onSent);
    } catch (error) {
      return error;
    }
  }

  #enqueue(text, barrier, budget = 'ordinary', onSent) {
    const bytes = Buffer.byteLength(text);
    const control = budget === 'control' || (budget === 'receipt'
      && bytes <= MAX_RESERVED_RECEIPT_BYTES && bytes <= this.#maxOutboundQueueBytes);
    const waiting = this.#queuedBytes + (this.#output.writableLength ?? 0);
    if (control && bytes > CONTROL_RESERVE_BYTES) return new Error('paseo bridge oversized control frame');
    if (!control && !barrier && (waiting + bytes > this.#maxOutboundQueueBytes || this.#queue.size >= MAX_QUEUED_FRAMES)) {
      return new Error(`paseo bridge outbound queue full (${waiting} + ${bytes} bytes, limit ${this.#maxOutboundQueueBytes}, ${this.#queue.size} frames)`);
    }
    if (waiting + bytes > this.#maxOutboundQueueBytes + CONTROL_RESERVE_BYTES || this.#queue.size >= MAX_QUEUED_FRAMES + 4096) {
      this.#onError(new Error('paseo bridge cannot deliver control frames: output reserve exhausted'));
      return;
    }
    this.#queue.add({ text, bytes, barrier, onSent });
    this.#queuedBytes += bytes;
    this.#pump();
  }

  #onDrain = () => {
    this.#draining = false;
    this.#pump();
  };

  #pump() {
    if (this.#writing || this.#closed) return;
    this.#writing = true;
    try {
      for (const item of this.#queue) {
        if (this.#output.destroyed || this.#output.writableEnded || this.#output.writable === false) {
          this.#onOutputClose();
          return;
        }
        if (this.#draining) return;
        this.#queue.delete(item);
        this.#queuedBytes -= item.bytes;
        const { barrier, onSent } = item;
        const ready = this.#output.write(item.text, error => {
          if (error) {
            if (!this.#awaitingStreamError) {
              this.#awaitingStreamError = true;
              if (this.#closed) this.#output.on?.('error', this.#onError);
              setImmediate(() => this.#output.off?.('error', this.#onError));
            }
            this.#onError(error);
          } else {
            onSent?.();
            if (barrier && this.#barriers.delete(barrier)) {
              clearTimeout(barrier.timer);
              barrier.resolve();
            }
          }
        });
        if (this.#closed) return;
        if (ready === false) {
          this.#draining = true;
          this.#output.once('drain', this.#onDrain);
          return;
        }
      }
    } catch (error) {
      this.#onError(error);
    } finally {
      this.#writing = false;
    }
  }

  #onData = (chunk) => {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    // `start` is the offset just past the last terminator found in THIS chunk;
    // the loop only ever looks forward, so no byte is scanned twice.
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline === -1) break;
      if (this.#discarding) {
        // The terminator of the dropped frame. Consume it, resume after it, and
        // do not count it: it was the end of a frame that never became a line.
        this.#discarding = false;
        start = newline + 1;
        continue;
      }
      const piece = text.slice(start, newline);
      let line;
      if (this.#partial.length === 0) {
        // The common case: the whole frame was inside this one chunk.
        line = piece;
      } else {
        this.#partial.push(piece);
        this.#pendingBytes += piece.length;
        line = this.#partial.join('');
        this.#partial = [];
        this.#pendingBytes = 0;
      }
      start = newline + 1;
      this.#dispatchLine(line);
      if (this.#closed) return;
    }
    // Whatever follows the last newline starts the next frame. Deliberately no
    // trailing-`\r` strip: `trim()` in `#dispatchLine` covers it, and stripping
    // here would change the text logged for a malformed line.
    if (!this.#discarding && start < text.length) {
      const tail = text.slice(start);
      this.#partial.push(tail);
      this.#pendingBytes += tail.length;
      if (this.#maxPendingBytes >= 0 && this.#pendingBytes > this.#maxPendingBytes) {
        // A frame that never terminates keeps growing for as long as the peer
        // writes; in a process every session shares that is an OOM. Discard it
        // whole — up to and including its terminator — so the tail cannot be
        // glued onto the next frame, then report once and skip to the newline.
        const dropped = this.#pendingBytes;
        this.#partial = [];
        this.#pendingBytes = 0;
        this.#discarding = true;
        this.#reportOverflow(dropped);
      }
    }
  };

  /**
   * Report one frame discarded for exceeding {@link #maxPendingBytes}.
   *
   * Default sink is stderr, the same place malformed lines go: the two are the
   * same user-visible event (bytes that cannot become a frame). `onOverflow`
   * exists for the offline check, which drives this path with a tiny limit
   * instead of allocating 256 MB. A throwing reporter must not take down the
   * process it is reporting for.
   *
   * @param dropped - characters discarded.
   */
  #reportOverflow(dropped) {
    try {
      if (this.#onOverflow !== undefined) {
        this.#onOverflow({ dropped, limit: this.#maxPendingBytes });
        return;
      }
      process.stderr.write(
        `[bridge] dropped an oversized JSON-RPC frame: ${String(dropped)} characters with no `
          + `newline before the ${String(this.#maxPendingBytes)}-character bound; `
          + 'skipping to the next newline\n',
      );
    } catch (error) {
      process.stderr.write(
        `[bridge] reporting an oversized frame failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  /** Route one complete, terminator-free line to the frame handlers. */
  #dispatchLine(line) {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      // A frame the peer means us to act on is JSON by contract (one
      // JSON-RPC message per line). A torn or non-JSON line is therefore a
      // protocol bug, and dropping it silently turns a bug into a timeout on
      // the other side. Say so; never guess at a repair.
      process.stderr.write(`[bridge] dropped an unparseable JSON-RPC frame: ${trimmed.slice(0, 120)}\n`);
      return;
    }
    void this.#handleFrame(frame);
  }

  #onError = (error) => {
    if (this.#closed) return;
    this.#stop(error);
    process.stderr.write(`[bridge] transport failed: ${error instanceof Error ? error.message : String(error)}\n`);
    this.#onFailure?.(error);
  };

  #onOutputClose = () => this.#onError(new Error('paseo bridge output closed'));

  #onEnd = () => {
    this.#stop(new Error('paseo bridge input ended'));
  };

  async #handleFrame(frame) {
    if (frame === null || typeof frame !== 'object') return;
    const hasMethod = typeof frame.method === 'string';
    const hasId = frame.id !== undefined && frame.id !== null;
    if (hasMethod && hasId) return this.#handleIncomingRequest(frame);
    if (hasMethod) {
      // A notification (a method without an id) is legitimate JSON-RPC but has
      // no consumer on this side: Paseo's plugin sends every frame as a request
      // (`DshProcess` mints an id for each), and the protocol this repository
      // defines has no server-bound notifications. Tolerated and dropped — it
      // must never be answered, since that would send a response to a request
      // that never had an id.
      return;
    }
    if (hasId) return this.#handleIncomingResponse(frame);
  }

  async #handleIncomingRequest(frame) {
    try {
      if (this.#requestHandler === undefined) {
        throw new Error(`no request handler for ${frame.method}`);
      }
      const result = await this.#requestHandler(frame.method, frame.params ?? {});
      const error = this.#write({ jsonrpc: '2.0', id: frame.id, result: result === undefined ? null : result },
        RESERVED_RECEIPTS.has(frame.method) ? 'receipt' : 'ordinary');
      if (error) throw error;
    } catch (error) {
      const rejected = this.#write({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
      if (rejected) this.#write({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: rejected.message } }, 'control');
    }
  }

  #handleIncomingResponse(frame) {
    const entry = this.#pending.get(frame.id);
    if (entry === undefined) return;
    this.#pending.delete(frame.id);
    this.#release(entry);
    if (frame.error !== undefined) {
      entry.reject(
        new JsonRpcResponseError(frame.error?.code, frame.error?.message ?? 'request failed', frame.error?.data),
      );
    } else {
      entry.resolve(frame.result);
    }
  }
}
