/**
 * Minimal MCP client for the stdio transport.
 *
 * `mcp-http.js` covers the gateway's HTTP servers; this is its mirror for servers
 * that speak JSON-RPC over a child process's stdin/stdout. The one that matters
 * here is Paseo's Server Browser bridge: it is stdio-only, declares 25 tool
 * schemas (~20 KB of every request) that a session rarely calls, and so belongs
 * behind the gateway's three meta-tools instead of being mounted as
 * `@deepseek-ai/dsh-mcp-client` on every turn.
 *
 * Written by hand for the same reason as the HTTP client: the bridge is
 * materialized from base64 into a profile that runs no install step, so
 * `@modelcontextprotocol/client` cannot be a dependency. What the gateway needs
 * is the wire protocol, and that is a spawn plus a pending-id map — a few hundred
 * lines instead of a package the profile could not resolve anyway.
 *
 * Protocol facts this implements (MCP stdio transport):
 *   - one JSON-RPC message per line on stdin/stdout; stderr is diagnostics, not
 *     protocol, and is forwarded to our own stderr unfiltered;
 *   - `initialize` + `notifications/initialized` must precede `tools/*`;
 *   - servers also print their own warnings to stdout (Playwright's bridge does),
 *     so a line that is not JSON is dropped instead of failing the connection;
 *   - answers can arrive in any order and long after the request, so every
 *     request owns a pending entry with its own timeout.
 *
 * Pure module on purpose: `harness/mcp-stdio-check.mjs` drives it against a
 * scripted fake server without a DSH profile.
 */
import { spawn } from 'node:child_process';
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess';
import { MAX_MCP_BYTES, serverReply, ToolCatalog, waitForShared } from './mcp-common.js';

/**
 * Default per-request budget for one JSON-RPC round trip.
 *
 * Deliberately the same number as `mcp-http.js` (which exports its own): the two
 * transports serve the same gateway config, and the bridge embeds modules
 * independently, so each keeps its own copy rather than importing the other.
 */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;

/** Protocol revision this client speaks; the server may answer with its own. */
const PROTOCOL_VERSION = '2025-06-18';

/**
 * How long the server gets to exit after its stdin is closed.
 *
 * Every MCP stdio server is expected to exit on EOF; this is the grace period
 * before escalating, not the normal path.
 */
const DISPOSE_GRACE_MS = 2_000;

/** How long each signal gets before escalating (SIGTERM -> SIGKILL). */
const KILL_GRACE_MS = 1_000;

/** Resolve true when `promise` settles within `ms`; never rejects. */
function settledWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(true); },
    );
  });
}

const MAX_ENVELOPE_BYTES = 4096;
const MAX_ENVELOPE_DEPTH = 256;
const MAX_ENVELOPE_STRING = 128;

function oversizedEnvelope() {
  const closers = [];
  let header = '';
  let fields = 1;
  let quoted = false;
  let token = '';
  let escaped = false;
  let invalid = false;
  return {
    push(part) {
      for (let offset = 0; offset < part.length && !invalid; offset++) {
        const char = String.fromCharCode(part[offset]);
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') quoted = false;
          if (closers.length > 1) continue;
          if (quoted) {
            if (token.length <= MAX_ENVELOPE_STRING) token += char;
            continue;
          }
          header += token.length > MAX_ENVELOPE_STRING ? '"..."' : `"${token}"`;
        } else if (char === '"') {
          quoted = true;
          token = '';
        } else if (char === '{' || char === '[') {
          if (closers.length <= 1) header += char;
          closers.push(char === '{' ? '}' : ']');
          if (closers.length > MAX_ENVELOPE_DEPTH) invalid = true;
        } else if (char === '}' || char === ']') {
          if (closers.pop() !== char) invalid = true;
          if (closers.length <= 1) header += char;
        } else if (closers.length <= 1) {
          if (char === ',') fields++;
          if (char === ' ' || char === '\t' || char === '\r') {
            if (!header.endsWith(' ')) header += ' ';
          } else header += char;
        }
        if (header.length > MAX_ENVELOPE_BYTES) invalid = true;
      }
    },
    finish() {
      if (invalid || quoted || closers.length) return;
      try {
        const frame = JSON.parse(header);
        if (frame?.jsonrpc === '2.0' && Object.keys(frame).length === fields) return frame;
      } catch {
        return undefined;
      }
    },
  };
}

function lineReader(onLine, onOverflow) {
  let parts = [];
  let bytes = 0;
  let overflow;
  return chunk => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      if (!overflow && bytes + part.length > MAX_MCP_BYTES) {
        overflow = onOverflow();
        for (const buffered of parts) overflow.push(buffered);
        parts = [];
      }
      if (overflow) overflow.push(part);
      else {
        bytes += part.length;
        parts.push(part);
      }
      if (newline < 0) return;
      if (overflow) overflow.finish();
      else onLine(Buffer.concat(parts, bytes).toString('utf8'));
      overflow = undefined;
      parts = [];
      bytes = 0;
      start = newline + 1;
    }
  };
}

/**
 * One MCP server process: initialize once, then list and call tools.
 *
 * The process is spawned on first use rather than in the constructor, so a
 * configured-but-unused server costs nothing and a client that is never called
 * leaves no child behind. A server that failed to start, exited, or was disposed
 * stays failed: respawning on every tool call would turn one broken binary into
 * a restart loop, and the gateway already reports the error to the model.
 *
 * `tools/list` is fetched once and reused by default, for the same reason as the
 * HTTP client: what a server exposes is the payload the gateway exists to keep
 * out of the context, and the Server Browser bridge's 25 schemas are not worth a
 * round trip per listing. `listTools({ refresh: true })` re-reads on demand, and
 * `cacheTools: false` opts a server that rewrites its catalog out of the cache.
 */
export class McpStdioClient {
  #child;
  #label;
  #pending = new Map();
  #nextId = 0;
  #uncertainThrough = 0;
  #initialized;
  #catalog = new ToolCatalog();
  #failure;
  #exit;
  #resolveExit;
  #disposed = false;

  constructor({
    command,
    args = [],
    env = {},
    cwd,
    timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
    clientInfo = { name: 'paseo-mcp-gateway', version: '0.1.0' },
    cacheTools = true,
  }) {
    if (typeof command !== 'string' || command === '') throw new Error('mcp: stdio server command is required');
    this.command = command;
    this.args = Array.isArray(args) ? args.map(String) : [];
    this.env = env ?? {};
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.clientInfo = clientInfo;
    // Same option and same default as `mcp-http.js`: the two transports serve one
    // gateway config, so a server must not behave differently depending on which
    // one it happens to speak.
    this.cacheTools = cacheTools;
    // Errors have to name the server: the gateway talks to several, and a bare
    // "tools/call failed" would not say which one broke.
    this.#label = [this.command, ...this.args].join(' ').slice(0, 120);
  }

  /** Process id of the server once spawned; undefined before that. */
  get pid() {
    return this.#child?.pid;
  }

  /**
   * Launch the server on first use.
   *
   * The environment is the harness's own child-environment policy, not the
   * daemon's ambient one: `scrubbedParentEnv()` is the single definition every
   * harness spawner uses (it drops credential-shaped names and all `DSH_*` facts,
   * keeping `PATH`, `HOME`, locale and proxy routing). Importing it rather than
   * copying it is deliberate — a second copy of that regex would drift, and the
   * official `@deepseek-ai/dsh-mcp-client` already routes its MCP children
   * through the same function. This client spawns the Server Browser bridge
   * itself, so handing that child the daemon's credentials is this repository's
   * decision to make and to get wrong; the configured `env` layers on top, which
   * is what keeps a deliberately supplied value working.
   */
  #start() {
    if (this.#failure !== undefined) throw new Error(`mcp: ${this.#label}: ${this.#failure}`);
    if (this.#child !== undefined) return this.#child;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...scrubbedParentEnv(), ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child = child;
    this.#exit = new Promise((resolve) => { this.#resolveExit = resolve; });
    child.stdout.on('data', lineReader(line => this.#onLine(line), () => this.#beginOverflow()));
    child.stdout.on('error', error => this.#fail(`stdout read failed: ${error.message}`));
    // Server diagnostics belong to whoever is reading the bridge's log, verbatim.
    child.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
    child.stdin.on('error', (error) => { this.#fail(`stdin write failed: ${error.message}`); });
    child.on('error', (error) => {
      // A missing binary never emits `exit`, so both the pending drain and the
      // dispose wait hang on this event unless it is handled here.
      this.#fail(`failed to start: ${error.message}`);
      this.#resolveExit?.();
    });
    child.on('exit', (code, signal) => {
      child.stdout?.destroy();
      this.#fail(signal === null ? `stdio server exited with code ${code}` : `stdio server killed by ${signal}`);
      this.#resolveExit?.();
    });
    return child;
  }

  /**
   * Refuse to answer from state that a dead connection makes untrustworthy.
   *
   * `#start()` is the only place that inspects `#failure`, and it runs on the
   * request path — which a cache hit never takes. So without this gate a server
   * that exited, or a client that was disposed, still hands back the catalog it
   * read while alive, and "the connection is gone" is reported as "the catalog
   * did not change". The gateway would list tools that cannot be called, and the
   * model would learn the server died only when the call it planned fails — the
   * silent degradation this repository bans. Caching is untouched: the catalog
   * is still reused, but only while the premise that produced it holds.
   */
  #assertUsable() {
    if (this.#failure !== undefined) throw new Error(`mcp: ${this.#label}: ${this.#failure}`);
  }

  /**
   * Reject everything in flight and make later calls fail with `reason`.
   *
   * Rejection is per request so the message still names the method that was
   * waiting; a caller must never be left hanging on a process we know is gone.
   */
  #fail(reason) {
    this.#failure ??= reason;
    for (const [id, entry] of this.#pending) {
      entry.cleanup();
      entry.reject(new Error(`mcp: ${this.#label}: ${entry.method} failed: ${reason}${this.#uncertainty(id)}`));
    }
    this.#pending.clear();
  }

  #uncertainty(id) {
    return id <= this.#uncertainThrough ? `; stdio frame exceeds ${MAX_MCP_BYTES} bytes, result unknown` : '';
  }

  #beginOverflow() {
    const envelope = oversizedEnvelope();
    const previous = this.#uncertainThrough;
    const through = this.#nextId;
    this.#uncertainThrough = through;
    return {
      push: envelope.push,
      finish: () => {
        const frame = envelope.finish();
        if (typeof frame?.method === 'string') {
          this.#uncertainThrough = previous;
          if (frame.method === 'notifications/tools/list_changed') this.#catalog.invalidate();
          return;
        }
        if (Number.isSafeInteger(frame?.id) && frame.id > 0 && frame.id <= through && frame.method === undefined
            && (Object.hasOwn(frame, 'result') !== Object.hasOwn(frame, 'error'))) {
          this.#uncertainThrough = previous;
          const entry = this.#pending.get(frame.id);
          if (!entry) return;
          this.#pending.delete(frame.id);
          entry.cleanup();
          entry.reject(new Error(`mcp: ${this.#label}: ${entry.method} failed: stdio frame exceeds ${MAX_MCP_BYTES} bytes; result unknown`));
          return;
        }
        this.#catalog.invalidate();
      },
    };
  }

  /** Consume one stdout line: a JSON-RPC response, or server noise to ignore. */
  #onLine(line) {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      // Servers legitimately log to stdout (Playwright's bridge prints startup
      // warnings there). Dropping the line is the difference between "works" and
      // "the handshake never completes", and there is nothing to repair.
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    // A frame with a `method` is something the *server* is saying, never an answer
    // to what we asked. Two shapes arrive here:
    //
    //   - a notification (no `id`): nothing to reply to, nothing to resolve;
    //   - a request (with `id`): JSON-RPC 2.0 §5 **requires** a reply, and MCP
    //     servers send `ping`, `roots/list`, `sampling/createMessage` and
    //     `elicitation/create` this way. Matching on `id` alone resolved our own
    //     in-flight call with `undefined` instead — an empty catalog, or a tool
    //     call reporting success with no content — because both sides number from
    //     1 and the collision is the ordinary case. Dropping the frame instead
    //     leaves the server's handler waiting to its own timeout.
    if (frame.method !== undefined) {
      if (frame.id === undefined || frame.id === null) {
        if (frame.method === 'notifications/tools/list_changed') this.#catalog.invalidate();
        return;
      }
      try {
        this.#child.stdin.write(`${JSON.stringify(serverReply(frame))}\n`);
      } catch (error) {
        this.#fail(`could not answer server request: ${error.message}`);
      }
      return;
    }
    if (frame.id === undefined || frame.id === null) return;
    const entry = this.#pending.get(frame.id);
    // A late answer to a request that already timed out: the caller is gone.
    if (entry === undefined) return;
    this.#pending.delete(frame.id);
    entry.cleanup();
    if (frame.error !== undefined && frame.error !== null) {
      const message = typeof frame.error.message === 'string' ? frame.error.message : JSON.stringify(frame.error);
      const code = typeof frame.error.code === 'number' ? ` (${frame.error.code})` : '';
      entry.reject(new Error(`mcp: ${this.#label}: ${entry.method} failed: ${message}${code}`));
      return;
    }
    entry.resolve(frame.result);
  }

  /**
   * Tell the server a request is no longer wanted.
   *
   * MCP's `notifications/cancelled` is the protocol-level way to withdraw one
   * request without touching the shared process. Writing is best-effort: if the
   * child is already gone, `#start()` has already failed every pending entry and
   * a failed courtesy write must not become an unhandled rejection on the stdout
   * path.
   */
  #notifyCancelled(requestId, method) {
    try {
      this.#notify('notifications/cancelled', { requestId, reason: `canceled ${method}` });
    } catch (error) {
      process.stderr.write(`mcp: ${this.#label}: could not send cancellation for "${method}": ${error.message}\n`);
    }
  }

  /**
   * One JSON-RPC request; `params` is omitted when undefined, like the HTTP client.
   *
   * A caller's `signal` removes only this request's pending entry (and tells the
   * server); the child process and every other in-flight call keep running. The
   * pending entry owns its timer and abort listener so all four exits — response,
   * timeout, cancellation, process failure — clean up exactly once.
   */
  #request(method, params, { signal } = {}) {
    if (this.#disposed) return Promise.reject(new Error(`mcp: ${this.#label}: client disposed`));
    if (signal?.aborted) return Promise.reject(new Error(`mcp: ${this.#label}: ${method} canceled before the request was sent`));
    const id = (this.#nextId += 1);
    return new Promise((resolve, reject) => {
      const entry = { method, resolve, reject, timer: undefined, onAbort: undefined, cleanup: undefined };
      entry.cleanup = () => {
        clearTimeout(entry.timer);
        if (entry.onAbort !== undefined) signal?.removeEventListener('abort', entry.onAbort);
      };
      let sent = false;
      const withdraw = reason => {
        if (this.#pending.get(id) !== entry) return;
        this.#pending.delete(id);
        entry.cleanup();
        if (sent && method !== 'initialize') this.#notifyCancelled(id, method);
        reject(new Error(`mcp: ${this.#label}: ${method} ${reason}${this.#uncertainty(id)}`));
      };
      const timeoutMs = this.timeoutMs;
      entry.timer = setTimeout(() => withdraw(`timed out after ${timeoutMs}ms`), timeoutMs);
      entry.onAbort = () => withdraw('canceled');
      if (signal !== undefined) signal.addEventListener('abort', entry.onAbort, { once: true });
      this.#pending.set(id, entry);
      try {
        const frame = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
        const line = `${JSON.stringify(frame)}\n`;
        if (this.#pending.get(id) !== entry) return;
        this.#start().stdin.write(line);
        sent = true;
      } catch (error) {
        if (this.#pending.get(id) === entry) this.#pending.delete(id);
        entry.cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** One JSON-RPC notification (no id, no reply). */
  #notify(method, params) {
    const frame = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this.#start().stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Handshake once; a failed handshake is retried on the next call. */
  async ensureInitialized(signal) {
    if (signal?.aborted) throw new Error(`mcp: ${this.#label}: initialize canceled before the request was sent`);
    this.#initialized ??= (async () => {
      // The handshake itself is not passed the caller's signal: it is shared
      // child state, and one cancelled caller must not tear it down for others.
      await this.#request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo });
      this.#notify('notifications/initialized');
    })().catch((error) => {
      this.#initialized = undefined;
      throw error;
    });
    return waitForShared(this.#initialized, signal, `mcp: ${this.#label}: initialize`);
  }

  /**
   * Every tool the server currently exposes; cached unless `cacheTools: false`.
   *
   * `tools/list` is the one MCP method with standard cursor pagination, so the
   * whole catalog means every page. Reading page one alone reported it as the
   * catalog, and the symptom was not "there is more" but "the page-two tool does
   * not exist" — `mcp_tool_schema` answered `exposes no tool`, naming a missing
   * tool instead of a fetch that never happened.
   */
  async listTools({ refresh = false, signal } = {}) {
    await this.ensureInitialized(signal);
    this.#assertUsable();
    return this.#catalog.read((params, sharedSignal) => this.#request('tools/list', params, { signal: sharedSignal }),
      { refresh, signal, cacheTools: this.cacheTools, label: `mcp: ${this.#label}: tools/list` });
  }

  /** Invoke one tool by its server-side name. */
  async callTool(name, args = {}, { signal } = {}) {
    await this.ensureInitialized(signal);
    return this.#request('tools/call', { name, arguments: args ?? {} }, { signal });
  }

  /**
   * Stop the server: close its stdin first (an MCP stdio server exits on EOF),
   * then escalate to SIGTERM and finally SIGKILL if it lingers.
   *
   * Requests still in flight are rejected up front — their callers must not wait
   * on a process that is being torn down. Idempotent.
   */
  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#fail('client disposed');
    const child = this.#child;
    if (child === undefined) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin?.end();
    } catch {
      /* stdin already gone; the escalation below is what matters */
    }
    if (await settledWithin(this.#exit, DISPOSE_GRACE_MS)) return;
    child.kill('SIGTERM');
    if (await settledWithin(this.#exit, KILL_GRACE_MS)) return;
    child.kill('SIGKILL');
    await settledWithin(this.#exit, KILL_GRACE_MS);
  }
}
