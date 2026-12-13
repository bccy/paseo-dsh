/**
 * Minimal MCP client for the streamable-HTTP transport.
 *
 * The gateway replaces Paseo's per-session injection of `@deepseek-ai/dsh-mcp-client`
 * (61 tool schemas, ~32 KB of every request) with three meta-tools that reach the
 * same server on demand. That client is a full plugin with its own retry, cache and
 * image-admission machinery; the gateway only needs the wire protocol, so this module
 * keeps the dependency surface at zero: `fetch` is in Node 22, and SSE framing is a
 * few lines. Being dependency-free is what lets the bridge embed it — the plugin
 * materializes this package into the profile from base64 and runs no install step.
 *
 * Protocol facts this implements (verified against Paseo's own server):
 *   - one JSON-RPC message per POST; the server answers with `text/event-stream`
 *     frames or plain JSON, so both are parsed;
 *   - `Mcp-Session-Id` is echoed back only by stateful servers — tracked when present,
 *     and dropped when the server says it no longer knows the session (HTTP 404),
 *     so a restarted server costs one handshake instead of wedging the client;
 *   - `initialize` + `notifications/initialized` must precede `tools/*`;
 *   - `accept` must list both media types or the server rejects the request.
 *
 * Pure module on purpose: `harness/mcp-gateway-check.mjs` drives it against a local
 * HTTP server without a DSH profile.
 */

import { MAX_MCP_BYTES, serverReply, ToolCatalog, waitForShared } from './mcp-common.js';

/** Default per-request budget for one JSON-RPC round trip. */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;

/** Protocol revision this client speaks; the server may answer with its own. */
const PROTOCOL_VERSION = '2025-06-18';

const CANCEL_TIMEOUT_MS = 1500;
const ERROR_PREFIX_BYTES = 512;

function negotiatedVersion(result) {
  if (typeof result?.protocolVersion !== 'string') throw new Error('mcp: initialize missing protocolVersion');
  if (![PROTOCOL_VERSION, '2025-03-26'].includes(result.protocolVersion)) {
    throw new Error(`mcp: initialize unsupported protocolVersion ${result.protocolVersion}`);
  }
  if (!result.capabilities || typeof result.capabilities !== 'object' || Array.isArray(result.capabilities)
    || typeof result.serverInfo?.name !== 'string' || typeof result.serverInfo.version !== 'string') {
    throw new Error('mcp: initialize requires capabilities and serverInfo with name and version');
  }
  return result.protocolVersion;
}

function sseParser() {
  let previousCR = false;
  let pending = '';
  let data = [];
  return function* feed(chunk) {
    let start = 0;
    for (const match of chunk.matchAll(/[\r\n]/g)) {
      const skip = previousCR && match.index === start && match[0] === '\n';
      previousCR = match[0] === '\r';
      const line = pending + chunk.slice(start, match.index);
      pending = '';
      start = match.index + 1;
      if (skip) continue;
      if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(line[5] === ' ' ? 6 : 5));
      } else if (line === '' && data.length) {
        const payload = data.join('\n');
        data = [];
        if (!payload.trim()) continue;
        try {
          yield JSON.parse(payload);
        } catch {
          throw new Error(`mcp: unparseable SSE data frame: ${payload.slice(0, 120)}`);
        }
      }
    }
    if (start < chunk.length) {
      previousCR = false;
      pending += chunk.slice(start);
    }
  };
}

/**
 * Parse one `text/event-stream` body into its JSON frames.
 *
 * MCP servers answer a POST with the frame that resolves that request, and may
 * prepend notifications; everything that is not a JSON `data:` payload is either
 * a comment or an event name this client does not consume.
 */
export function parseSseFrames(text) {
  const feed = sseParser();
  return [...feed(String(text).replace(/^\uFEFF/, ''))];
}

/** Whether a content type indicates SSE framing. */
export function isEventStream(contentType) {
  return /text\/event-stream/i.test(String(contentType ?? ''));
}

/**
 * Resolve the JSON-RPC message that answers `id` out of a response body.
 *
 * A plain JSON body may be the message or an array of messages (batch-shaped
 * servers); an SSE body carries one frame per message.
 *
 * **A frame with a `method` is a request from the server, never an answer.**
 * JSON-RPC 2.0 §5 lets the server send requests of its own (`ping`, `roots/list`,
 * `sampling/createMessage`, `elicitation/create`) at any point in the stream, and
 * MCP servers do. Matching on `id` alone looked right because responses and
 * requests both carry one — but both sides number from 1, so a server request's
 * id collides with an in-flight request of ours as the *ordinary* case. The
 * collision resolved the call with `undefined`: an empty catalog cached for the
 * session, or a tool call reporting success with no content while the real answer
 * arrived one frame later and was dropped.
 *
 * @param body - The parsed response body.
 * @param id - The request id being awaited.
 * @returns The JSON-RPC `result` of the frame answering `id`.
 */
export function pickResult(body, id) {
  const frames = Array.isArray(body) ? body : [body];
  const match = frames.find((frame) => frame !== null && typeof frame === 'object' && frame.method === undefined && frame.id === id);
  if (match === undefined) throw new Error(`mcp: no JSON-RPC response for request ${id}`);
  if (match.error !== undefined && match.error !== null) {
    const message = typeof match.error.message === 'string' ? match.error.message : JSON.stringify(match.error);
    const code = typeof match.error.code === 'number' ? ` (${match.error.code})` : '';
    throw new Error(`mcp: ${message}${code}`);
  }
  return match.result;
}

function wireHeaders(headers, sessionId, version) {
  const result = new Headers(headers);
  result.set('content-type', 'application/json');
  result.set('accept', 'application/json, text/event-stream');
  result.delete('mcp-session-id');
  result.delete('mcp-protocol-version');
  if (sessionId !== undefined) result.set('mcp-session-id', sessionId);
  if (version !== undefined) result.set('mcp-protocol-version', version);
  return Object.fromEntries(result);
}

async function postControl(fetchImpl, url, headers, message, signal) {
  const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(message), signal });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`mcp: control POST failed with HTTP ${response.status}`);
}

async function readResponse(response, { id, method, reply, onListChanged, signal }) {
  const streaming = response.ok && isEventStream(response.headers.get('content-type')) && id !== undefined;
  const feed = streaming ? sseParser() : undefined;
  const decoder = new TextDecoder('utf-8', { fatal: response.ok });
  let bytes = 0;
  let text = '';
  let answer;
  async function accept(frames) {
    for (const frame of frames) {
      if (frame?.method !== undefined) {
        if (frame.id != null) await reply(serverReply(frame));
        else if (frame.method === 'notifications/tools/list_changed') onListChanged?.();
      } else if (frame?.id === id) {
        answer ??= frame;
      }
    }
  }
  for await (const chunk of response.body ?? []) {
    signal.throwIfAborted();
    const part = response.ok ? chunk : chunk.subarray(0, ERROR_PREFIX_BYTES - bytes);
    bytes += part.byteLength;
    if (bytes > MAX_MCP_BYTES) throw new Error(`mcp: ${method} response exceeds ${MAX_MCP_BYTES} bytes`);
    const decoded = decoder.decode(part, { stream: true });
    text += decoded;
    if (!response.ok && bytes === ERROR_PREFIX_BYTES) break;
    if (streaming) {
      await accept(feed(decoded));
      if (answer !== undefined) return { text, answer };
    }
  }
  text += decoder.decode();
  if (!streaming && response.ok && id !== undefined && text.trim()) {
    const body = JSON.parse(text);
    await accept(Array.isArray(body) ? body : [body]);
  }
  return { text, answer };
}

/**
 * One JSON-RPC round trip over streamable HTTP.
 *
 * @param options.url - MCP endpoint.
 * @param options.headers - Auth headers from the injected session config.
 * @param options.method - JSON-RPC method.
 * @param options.params - Method params, omitted when undefined.
 * @param options.id - Request id; omit for a notification.
 * @param options.sessionId - `Mcp-Session-Id` to echo when the server issued one.
 * @param options.timeoutMs - Budget for the whole round trip.
 * @param options.signal - The caller's cancellation signal, when it has one.
 * @param options.fetchImpl - Injection point for the offline check.
 * @returns The JSON-RPC `result`, the session id the server issued, and the raw response.
 */
export async function mcpRequest({
  url,
  headers = {},
  method,
  params,
  id,
  sessionId,
  protocolVersion,
  onListChanged,
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  signal,
  fetchImpl = fetch,
}) {
  // A call dispatched after its turn was cancelled has no business opening a
  // connection at all. Failure names the cancellation rather than the timeout,
  // because the two are different answers to "why did my call stop".
  if (signal?.aborted) throw new Error(`mcp: ${method} canceled before the request was sent`);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`mcp: ${method} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  // Fuse the caller's signal with this round trip's own timeout instead of
  // replacing either: an abort must reach `fetch` (abandoning the promise alone
  // leaves the request running and the server working), while the timeout keeps
  // its existing budget. `AbortSignal.any` preserves both reasons.
  const requestSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  const message = id === undefined
    ? { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
    : { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
  let pending = false;
  let sentHeaders;
  try {
    sentHeaders = wireHeaders(headers, sessionId, protocolVersion);
    const dispatched = fetchImpl(url, {
      method: 'POST',
      headers: sentHeaders,
      body: JSON.stringify(message),
      signal: requestSignal,
    });
    pending = id != null && method !== 'initialize';
    const response = await dispatched;
    const issuedSession = response.headers?.get?.('mcp-session-id') ?? undefined;
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!response.ok) pending = false;
    const { text, answer } = await readResponse(response, {
      id, method, signal: requestSignal, onListChanged,
      reply: frame => postControl(fetchImpl, url, wireHeaders(headers, sessionId ?? issuedSession, protocolVersion), frame, requestSignal),
    });
    pending = false;
    // A response that arrived while the caller was giving up is a cancellation,
    // not a result: the caller no longer owns this turn's side effects.
    if (signal?.aborted) throw new Error(`mcp: ${method} canceled`);
    if (!response.ok) {
      const error = new Error(`mcp: ${method} failed with HTTP ${response.status}${text === '' ? '' : `: ${text.slice(0, 200)}`}`);
      // The status and body are kept on the error so a caller can tell "the server
      // no longer knows my session" from every other transport failure without
      // parsing the human-readable message back apart.
      error.httpStatus = response.status;
      error.httpBody = text.slice(0, 512);
      throw error;
    }
    // Notifications are acknowledged without a JSON-RPC message. A *request* is
    // not: `202` with no body acknowledges a notification, and a server that
    // answers a request that way has violated the protocol. Reading the empty body
    // as success turned "the server said nothing" into "the server has no tools" —
    // and because the catalog is cached, the emptiness outlived the glitch.
    if (id === undefined) return { result: undefined, sessionId: issuedSession, contentType, text };
    if (text.trim() === '') {
      const error = new Error(
        `mcp: ${method} answered with an empty body (HTTP ${response.status}); `
        + 'a JSON-RPC request must be answered with a message — only a notification may be acknowledged this way',
      );
      error.httpStatus = response.status;
      error.httpBody = '';
      throw error;
    }
    return { result: pickResult(answer, id), sessionId: issuedSession, contentType, text };
  } catch (error) {
    if (pending && requestSignal.aborted) {
      void postControl(fetchImpl, url, sentHeaders, {
        jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: `canceled ${method}` },
      }, AbortSignal.timeout(CANCEL_TIMEOUT_MS)).catch(() => {
        process.stderr.write(`mcp: could not send cancellation for ${method}\n`);
      });
    }
    // Caller cancellation wins over the timer when both fired in the same turn:
    // reporting "timed out" for a call the caller withdrew would name the wrong
    // cause. A bare AbortError with no such flag can only have come from the
    // timeout controller, so it keeps the timeout classification.
    if (signal?.aborted) throw new Error(`mcp: ${method} canceled`);
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      throw new Error(`mcp: ${method} timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a failure means "the server no longer honours my session".
 *
 * A stateful MCP server answers a request that carries a dead `Mcp-Session-Id`
 * with HTTP 404 (streamable-HTTP spec), and that is the only signal it gives:
 * the JSON-RPC body never arrives, so the client has to read the transport.
 * The status is the primary discriminator, but a 404 also covers "no such
 * resource", so the body is inspected too — a 404 that names a session problem
 * (`session not found`, `session expired`, …) is a session loss, and a 404 that
 * talks about anything else is not. A 404 with no body is read as the spec shape
 * (a bare rejection of the session-bearing request) because there is no other
 * reading available; the caller still requires that a session id was actually
 * sent, so a stateless server can never take this path.
 *
 * @param error - A rejection from `mcpRequest`.
 * @returns Whether the session should be dropped and re-established.
 */
export function isSessionGoneError(error) {
  if (!(error instanceof Error) || error.httpStatus !== 404) return false;
  const body = typeof error.httpBody === 'string' ? error.httpBody : '';
  if (body.trim() === '') return true;
  return /session/i.test(body)
    && /(not\s+found|expired|terminated|unknown|invalid|no\s+longer|closed|missing)/i.test(body);
}

/**
 * Whether a probe of the browser tools reported that no desktop browser host is
 * attached.
 *
 * The two servers answer this differently, and only one of them was recognised:
 *
 *   - Paseo's own HTTP server returns an ordinary tool result carrying
 *     `structuredContent.error.code === "browser_no_host"` and the English
 *     sentence "No browser automation host is connected.";
 *   - the Server Browser bridge (stdio) returns `{ isError: true, content: [{
 *     type: 'text', text: <localized sentence> }] }` — `grep -c "browser automation
 *     host"` in its source is 0, and its message is Chinese when the host is not
 *     running.
 *
 * Matching only the English text left `unavailable` permanently empty against the
 * stdio bridge: all 25 browser tools were presented as usable, which is the "dead
 * probe that looks alive" the gateway's own comment set out to avoid. `isError` is
 * the protocol-level signal and does not depend on any wording, so it is checked
 * first and its first text block becomes the reason.
 *
 * A probe that failed for a *transport* reason (timeout, process exit) returns
 * undefined: a transient failure must not be reported as "no browser host".
 *
 * @param outcome - The probe's tool result, or the error it rejected with.
 * @returns The host-gap message when the probe says no host is attached.
 */
export function browserHostGapOf(outcome) {
  if (outcome === undefined || outcome === null) return undefined;
  if (outcome instanceof Error) {
    return /browser automation host/i.test(outcome.message) ? outcome.message : undefined;
  }
  const result = outcome;
  const structured = result?.structuredContent;
  if (structured?.error?.code === 'browser_no_host') {
    return typeof structured.error.message === 'string' ? structured.error.message : 'no browser automation host';
  }
  const content = Array.isArray(result?.content) ? result.content : [];
  // Protocol-level first: an `isError` result is a refusal whatever language it is
  // written in, and the first text block is the server's own explanation of why.
  if (result?.isError === true) {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return block.text;
    }
    return 'the browser probe reported an error with no message';
  }
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && /browser automation host/i.test(block.text)) return block.text;
  }
  return undefined;
}

/**
 * Browser tools whose execution needs a connected desktop browser host.
 *
 * Paseo registers its browser tools in the MCP catalog unconditionally — the
 * broker that knows whether a host is attached is not consulted when the catalog
 * is built — so a listing can offer tools that cannot run right now. The gateway
 * probes once and labels them instead of hiding them: the capability is real,
 * only its reachability is missing, and the next listing re-probes.
 */
export function unavailableBrowserTools(tools, hostGap) {
  if (hostGap === undefined) return [];
  return (Array.isArray(tools) ? tools : [])
    .map((tool) => (tool !== null && typeof tool === 'object' ? tool.name : undefined))
    .filter((name) => typeof name === 'string' && name.startsWith('browser_'));
}

/**
 * One MCP server connection: initialize once, then list and call tools.
 *
 * `tools/list` is fetched once and reused by default (`cacheTools: true`): the
 * catalog is what the gateway exists to keep out of the context — Paseo's server
 * is 61 tools / ~33 KB — so paying a round trip for it on every `mcp_list_tools`
 * would undo the saving this client was written for. A long-lived connection can
 * still ask for a fresh read with `listTools({ refresh: true })`, and a caller
 * that knows its server rewrites the catalog on every request can opt out with
 * `cacheTools: false`.
 */
export class McpHttpClient {
  #id = 0;
  #sessionId;
  #protocolVersion;
  #initialized;
  #catalog = new ToolCatalog();
  /**
   * Bumped every time the session is disowned.
   *
   * A request that was already in flight when the session died still carries the
   * old id, and its answer — a 404, or worse a success that echoes the id — must
   * not be written back over the state of the session that replaced it.
   */
  #epoch = 0;

  constructor({ url, headers = {}, timeoutMs = DEFAULT_MCP_TIMEOUT_MS, fetchImpl = fetch, clientInfo = { name: 'paseo-mcp-gateway', version: '0.1.0' }, cacheTools = true }) {
    if (typeof url !== 'string' || url === '') throw new Error('mcp: server url is required');
    this.url = url;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.clientInfo = clientInfo;
    this.cacheTools = cacheTools;
  }

  #nextId() {
    this.#id += 1;
    return this.#id;
  }

  /**
   * Drop connection state the server has disowned.
   *
   * A stateful server forgets its sessions when it restarts. It then answers
   * every request carrying the old id with 404, and because this client sent
   * `initialize` exactly once, that 404 repeats forever — nothing on the request
   * path would ever handshake again. Clearing the id and the handshake latch
   * makes the next call open a fresh session instead, which is the same recovery
   * a human performs by reloading.
   *
   * The cached catalog goes with it, and that is what keeps a known-dead
   * connection from answering at all: the cache describes a session that no
   * longer exists, so there is no such thing as a valid cache hit until the
   * handshake succeeds again. The next `listTools()` therefore either re-reads
   * from the new session or fails loudly — it can never hand back the catalog of
   * a connection the server has already disowned.
   */
  #forgetSession() {
    this.#sessionId = undefined;
    this.#protocolVersion = undefined;
    this.#initialized = undefined;
    this.#catalog.invalidate();
    this.#epoch += 1;
  }

  /**
   * One JSON-RPC *request* round trip that keeps the session bookkeeping honest.
   *
   * Session loss is only detectable on the response — the server answers 404 and
   * never gets as far as a JSON-RPC frame — so every request this class sends
   * goes through here rather than through `mcpRequest` directly. The guard reads
   * the session id that was actually *sent*: a request without one cannot have
   * lost a session, so a 404 on a stateless server (Paseo's own never issues an
   * id) is left to propagate untouched.
   *
   * Requests only, never notifications. The `id` below is unconditional because a
   * JSON-RPC request always carries one — and that is exactly why a notification
   * must not come through here: with an `id` it stops being a notification and
   * becomes a request for a method the server does not have. Paseo's server
   * answers `-32601 Method not found` to `notifications/initialized` that carries
   * an id, which fails the handshake and takes all 61 of its tools with it.
   * Notifications therefore call `mcpRequest` directly (see `ensureInitialized`),
   * which also keeps them out of the 404 recovery below: only a message carrying
   * a session id can be disowned, and a fire-and-forget notification is not a
   * place to re-handshake from.
   */
  async #request(method, { params, sessionId = this.#sessionId, signal } = {}) {
    const epoch = this.#epoch;
    try {
      const response = await mcpRequest({
        url: this.url,
        headers: this.headers,
        method,
        params,
        id: this.#nextId(),
        sessionId,
        protocolVersion: this.#protocolVersion,
        onListChanged: () => {
          if (this.#epoch === epoch) this.#catalog.invalidate();
        },
        timeoutMs: this.timeoutMs,
        signal,
        fetchImpl: this.fetchImpl,
      });
      if (response.sessionId !== undefined && this.#epoch === epoch) this.#sessionId = response.sessionId;
      return response;
    } catch (error) {
      if (sessionId !== undefined && this.#epoch === epoch && isSessionGoneError(error)) this.#forgetSession();
      throw error;
    }
  }

  async #call(method, params, { signal } = {}) {
    const response = await this.#request(method, { params, signal });
    return response.result;
  }

  /** Handshake once; a failed handshake is retried on the next call. */
  async ensureInitialized(signal) {
    if (signal?.aborted) throw new Error('mcp: initialize canceled before the request was sent');
    this.#initialized ??= (async () => {
      // The handshake itself is not passed the caller's signal: it is shared
      // state, and one cancelled caller must not tear it down for the others.
      const { result } = await this.#request('initialize', {
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo },
      });
      this.#protocolVersion = negotiatedVersion(result);
      // A JSON-RPC *notification*, so it goes to `mcpRequest` directly instead of
      // through `#request` — that helper always attaches an id, and an
      // `id`-bearing notification is not a notification any more: Paseo's server
      // answers `-32601 Method not found` and the handshake fails, which is what
      // makes every gateway tool unreachable. No id, no `#request`, no session
      // recovery: this message carries the id the handshake just opened (adopted
      // by `#request` above), and a fire-and-forget acknowledgement is not where
      // a lost session gets noticed or re-established.
      await mcpRequest({
        url: this.url,
        headers: this.headers,
        method: 'notifications/initialized',
        sessionId: this.#sessionId,
        protocolVersion: this.#protocolVersion,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
    })().catch((error) => {
      this.#forgetSession();
      throw error;
    });
    return waitForShared(this.#initialized, signal, 'mcp: initialize');
  }

  /**
   * Every tool the server currently exposes.
   *
   * Cached across calls by default: the catalog is the payload the gateway was
   * built to stop re-sending, and re-reading it on every listing turns three
   * meta-tools into a per-call round trip for a catalog that changes only when
   * the server is restarted. Pass `{ refresh: true }` to re-read on demand, or
   * construct the client with `cacheTools: false` for a server whose catalog is
   * expected to change between calls.
   *
   * `tools/list` is the one MCP method with standard cursor pagination, so the
   * whole catalog means every page. Reading page one alone reported it as the
   * catalog, and the symptom was not "there is more" but "the page-two tool does
   * not exist" — `mcp_tool_schema` answered `exposes no tool`, naming the missing
   * tool instead of the fetch that never happened. The loop stops on a non-string
   * or empty `nextCursor` (nothing more to ask for), and is bounded in case a
   * server hands back a cursor that keeps naming itself.
   */
  async listTools({ refresh = false, signal } = {}) {
    await this.ensureInitialized(signal);
    const epoch = this.#epoch;
    const tools = await this.#catalog.read((params, sharedSignal) => this.#call('tools/list', params, { signal: sharedSignal }),
      { refresh, signal, cacheTools: this.cacheTools });
    return this.#epoch === epoch ? tools : this.listTools({ signal });
  }

  /** Invoke one tool by its server-side name. */
  async callTool(name, args = {}, { signal } = {}) {
    await this.ensureInitialized(signal);
    return this.#call('tools/call', { name, arguments: args ?? {} }, { signal });
  }
}
