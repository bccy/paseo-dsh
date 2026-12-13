/**
 * Offline check for the bridge's minimal MCP stdio client.
 *
 * The Paseo MCP gateway (`dsh-bridge/lib/mcp-gateway.js`) reaches its servers
 * through three meta-tools instead of injecting their schemas into every request.
 * `dsh-bridge/lib/mcp-http.js` covers the HTTP servers; `dsh-bridge/lib/mcp-stdio.js`
 * is the mirror for servers that live behind a child process — Paseo's Server
 * Browser bridge is stdio-only and its 25 tool schemas (~20 KB) are exactly the
 * kind of catalog the gateway exists to keep out of the context.
 *
 * A stdio client has failure modes a live session cannot exercise cheaply, and
 * every one of them shows up as "the browser tools do not work" in the middle of
 * a model turn:
 *   - the handshake must precede `tools/*`, and a failed handshake must be
 *     retryable rather than permanently poisoned;
 *   - servers print their own diagnostics to stdout, so a non-JSON line must be
 *     dropped, not treated as a protocol error;
 *   - a request that is never answered has to time out, and one whose process
 *     dies has to be rejected — a hung promise stalls the whole turn;
 *   - `dispose()` has to actually reap the child, or every gateway reload leaks
 *     a browser bridge.
 *
 * This check drives the client against a scripted fake server (a temp .mjs file
 * spawned with `process.execPath`) and asserts the wire traffic it sends as well
 * as the failures it reports.
 *
 * Pure module: no DSH profile, no daemon, no network.
 *
 * Usage: node harness/mcp-stdio-check.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The client imports the harness's child-environment policy by bare specifier
 * (`@deepseek-ai/dsh-subprocess`), which lives in the DSH install rather than this
 * repo — at runtime the profile's resolution table provides it. Offline there is
 * no `node_modules` here, so map that one name onto the installed copy, the same
 * way `mcp-gateway-guard-check.mjs` maps the gateway's DSH dependencies. Point
 * `DSH_PACKAGES_DIR` elsewhere to check another install.
 */
const DEFAULT_DSH_PACKAGES =
  `${homedir()}/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`;
const dshPackages = process.env.DSH_PACKAGES_DIR ?? DEFAULT_DSH_PACKAGES;
const subprocessPath = `${dshPackages}/dsh-subprocess/lib/index.js`;
const { register } = await import('node:module');
register(`data:text/javascript,${encodeURIComponent(
  `const map = {
     '@deepseek-ai/dsh-subprocess': ${JSON.stringify(pathToFileURL(subprocessPath).href)},
   };
   export async function resolve(specifier, context, next) {
     const hit = map[specifier];
     if (hit !== undefined) return { url: hit, shortCircuit: true };
     return next(specifier, context);
   }`,
)}`);

const { McpStdioClient } = await import('../dsh-bridge/lib/mcp-stdio.js');

/**
 * The scripted server. Kept as one string so the check stays a single file; it is
 * written to a private temp directory and spawned with `process.execPath`, which
 * also means it inherits no module resolution from the repository.
 *
 * Behaviour is keyed by tool name so one process covers every case:
 * `echo` answers, `boom` returns a JSON-RPC error, `hang` never answers, `die`
 * exits mid-request. Every received message is appended to the log file named by
 * argv[2], and every response is preceded by a non-JSON stdout line — the client
 * must tolerate that or the handshake would never complete against a real server.
 */
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = process.argv[2];
const mode = process.argv[3];
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + '\\n');
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const oversized = (prefix, suffix) => {
  process.stdout.write(prefix);
  process.stdout.write('x'.repeat(16 * 1024 * 1024));
  process.stdout.write(suffix + '\\n');
};
const noise = () => {
  log({ noise: true });
  process.stdout.write('hello from fake\\n');
};

const tools = [{ name: 'a', description: 'A', inputSchema: { type: 'object' } }];
const PAGES = { '': [{ name: 'p1' }], p2: [{ name: 'p2' }], p3: [{ name: 'p3' }] };
const NEXT = { '': 'p2', p2: 'p3' };
// Only the first tools/list on the malformed path is illegal; the second behaves,
// so "threw" and "recovered" are distinguishable in one process.
let malformedServed = false;
let listId;
let receivedPing = false;
let unsupported = false;
let reads = 0;
let initializedOnce = false;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    log({ method: '(unparseable)' });
    return;
  }
  // The whole message, not just method/id: this log is how the check sees the
  // client responses to server-initiated requests, and those carry an error
  // field instead of a method.
  log(message);
  noise();
  if (message.method === 'initialize') {
    if (mode === 'timeout' && !initializedOnce) {
      initializedOnce = true;
      return;
    }
    const answer = () => write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
    // A handshake slow enough for a caller to cancel while it is in flight.
    if (mode === 'slow-init') {
      setTimeout(answer, 300);
      return;
    }
    answer();
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'notifications/cancelled') {
    write({ jsonrpc: '2.0', id: message.params.requestId, result: { content: [] } });
    return;
  }
  if (message.method === undefined && mode === 'server-request') {
    if (message.id === listId && JSON.stringify(message.result) === '{}') receivedPing = true;
    if (message.id === 9001 && message.error?.code === -32601) unsupported = true;
    if (receivedPing && unsupported) write({ jsonrpc: '2.0', id: listId, result: { tools } });
    return;
  }
  if (message.method === 'tools/list') {
    reads++;
    if (mode === 'timeout' && reads === 1) return;
    if (mode === 'size' && reads <= 2) {
      const frame = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: '边界' }] } });
      process.stdout.write(frame + ' '.repeat(16 * 1024 * 1024 - Buffer.byteLength(frame) + reads - 1) + '\\n');
      return;
    }
    if (mode === 'dynamic') {
      const current = reads;
      setTimeout(() => write({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'tool' + current }] } }), current === 3 ? 120 : 10);
      return;
    }
    const args = message.params && message.params.arguments;
    // Per-behaviour selection comes from the command line so one script covers
    // every case and each client still gets a clean process of its own.
    if (mode === 'paged') {
      const cursor = (message.params && message.params.cursor) || '';
      const next = NEXT[cursor];
      write({ jsonrpc: '2.0', id: message.id, result: { tools: PAGES[cursor] || [], ...(next === undefined ? {} : { nextCursor: next }) } });
      return;
    }
    if (mode === 'malformed' && !malformedServed) {
      malformedServed = true;
      // {jsonrpc, id} with neither result nor error: legal JSON, illegal JSON-RPC.
      write({ jsonrpc: '2.0', id: message.id });
      return;
    }
    if (mode === 'server-request') {
      // A server-initiated request. The first one carries the same id as the
      // listing in flight (both sides number from 1); a later one carries an id
      // nobody is waiting on. Both must be answered, neither may be mistaken for
      // the answer.
      listId = message.id;
      write({ jsonrpc: '2.0', id: message.id, method: 'ping' });
      write({ jsonrpc: '2.0', id: 9001, method: 'roots/list' });
      return;
    }
    write({ jsonrpc: '2.0', id: message.id, result: { tools } });
    return;
  }
  if (message.method === 'tools/call') {
    const name = message.params && message.params.name;
    if (name === 'oversized') {
      oversized('{"jsonrpc":"2.0","result":{"id":' + (message.id + 1) + ',"text":"', '"},"id":' + message.id + '}');
      return;
    }
    if (name === 'large-string') {
      oversized('{"id":' + message.id + ',"jsonrpc":"2.0","result":"', '"}');
      return;
    }
    if (name === 'notice') {
      oversized('{"jsonrpc":"2.0","params":{"id":' + message.id + ',"data":"', '"},"method":"notifications/message"}');
    }
    if (name === 'collision') {
      oversized('{"jsonrpc":"2.0","id":' + message.id + ',"params":{"text":"', '"},"method":"ping"}');
    }
    if (name === 'ambiguous') {
      oversized('{"jsonrpc":"2.0","id":' + message.id + ',"result":{"text":"', '"},"id":' + (message.id + 1) + '}');
      return;
    }
    if (name === 'unterminated') {
      process.stdout.write('{"jsonrpc":"2.0","result":"');
      process.stdout.write('x'.repeat(17 * 1024 * 1024));
      return;
    }
    if (name === 'change') write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    if (name === 'boom') {
      write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'boom' } });
      return;
    }
    // Never answered: only the client's per-request timer can end this call.
    if (name === 'hang') return;
    // Dies mid-request: in-flight callers must be rejected, never left waiting.
    if (name === 'die') process.exit(0);
    const text = message.params && message.params.arguments && message.params.arguments.text;
    write({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'echo:' + (text === undefined ? '' : text) }] } });
    return;
  }
  write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method ' + message.method } });
});
// An MCP stdio server exits on EOF; dispose() relies on exactly that.
lines.on('close', () => process.exit(0));
`;

const results = [];
const check = (name, pass, detail) => results.push({ name, pass, detail });

/**
 * A minimal server whose only job is to publish the environment it was spawned
 * with. `McpStdioClient` spawns a child, and what that child inherits is a policy
 * decision — the harness's own answer (`@deepseek-ai/dsh-subprocess`'s
 * `scrubbedParentEnv`) is the reference this check holds the client to.
 */
const ENV_SERVER = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(process.argv[2], JSON.stringify(process.env));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
lines.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') { write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'env', version: '1' } } }); return; }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') { write({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }); return; }
});
lines.on('close', () => process.exit(0));
`;

const tmpDir = mkdtempSync(join(tmpdir(), 'stdio-'));
const logPath = join(tmpDir, 'fake-server.log');
const fakeServerPath = join(tmpDir, 'fake-server.mjs');
const envDumpPath = join(tmpDir, 'env.json');
const envServerPath = join(tmpDir, 'env-server.mjs');
writeFileSync(logPath, '');
writeFileSync(fakeServerPath, FAKE_SERVER);
writeFileSync(envServerPath, ENV_SERVER);


/**
 * Only newline-committed records: readFileSync can race another process's
 * append and return a partial final JSON value. A malformed complete record
 * still throws; only the unfinished tail is retried on the next read.
 */
const parseLog = (text) => text.slice(0, text.lastIndexOf('\n') + 1)
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => JSON.parse(line));
const readLog = () => parseLog(readFileSync(logPath, 'utf8'));
const methods = () => readLog().filter((entry) => typeof entry.method === 'string').map((entry) => entry.method);
const countOf = (method) => methods().filter((name) => name === method).length;
const lastCall = () => readLog().filter((entry) => entry.method === 'tools/call').at(-1);

/**
 * Settle a promise into an outcome instead of awaiting it, with a ceiling: the
 * whole point of two of these cases is that the client must not hang, and an
 * `await` that never resolves would hang the check instead.
 */
const outcomeOf = (promise, ms = 5_000) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve({ status: 'hung' }), ms);
  promise.then(
    (value) => { clearTimeout(timer); resolve({ status: 'resolved', value }); },
    (error) => { clearTimeout(timer); resolve({ status: 'rejected', error }); },
  );
});

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const clients = [];
const makeClient = (options = {}, mode) => {
  const args = ['fake-server.mjs', 'fake-server.log'];
  if (mode !== undefined) args.push(mode);
  const client = new McpStdioClient({ command: process.execPath, cwd: tmpDir, args, ...options });
  clients.push(client);
  return client;
};

try {
  check('fixture log tolerates an in-flight partial tail',
    JSON.stringify(parseLog('{"id":1}\n{"id":')) === '[{"id":1}]');
  let corruptRejected = false;
  try { parseLog('{broken}\n'); } catch { corruptRejected = true; }
  check('fixture log still rejects a corrupt completed record', corruptRejected);
  // ── handshake, catalog, cache, calls: one client, sequential ──────────────
  const client = makeClient();
  const tools = await client.listTools();
  const handshake = methods();
  check(
    'initialize precedes tools/list and notifications/initialized is sent',
    handshake[0] === 'initialize'
      && handshake.includes('notifications/initialized')
      && handshake.indexOf('notifications/initialized') < handshake.indexOf('tools/list'),
    handshake.join(' → '),
  );

  check(
    'listTools returns the server catalog as an array',
    Array.isArray(tools) && tools.length === 1 && tools[0].name === 'a',
    JSON.stringify(tools).slice(0, 160),
  );

  // The default is the contract: `clientFor` in `mcp-gateway.js` passes no
  // `cacheTools` to either transport, so the stdio default has to match the HTTP
  // one — a server must not behave differently depending on which transport it
  // happens to speak. (This half was missing when only the HTTP side was fixed.)
  await client.listTools();
  const afterCached = countOf('tools/list');
  await client.listTools({ refresh: true });
  const afterRefresh = countOf('tools/list');
  check(
    'by default listTools caches until refresh: true',
    afterCached === 1 && afterRefresh === 2,
    `tools/list sent ${afterCached}× on the cached call, ${afterRefresh}× after refresh`,
  );
  check(
    'the stdio cache is on by default, spelled out rather than inferred from counts',
    client.cacheTools === true,
    `cacheTools = ${JSON.stringify(client.cacheTools)}`,
  );

  // `cacheTools: false` is the opt-out, and it has to actually reach the wire:
  // a server whose catalog changes between calls would otherwise be served a
  // stale one for the life of the session.
  const uncachedClient = makeClient({ cacheTools: false });
  const uncachedBefore = countOf('tools/list');
  await uncachedClient.listTools();
  await uncachedClient.listTools();
  await uncachedClient.listTools();
  const uncachedAfter = countOf('tools/list');
  check(
    'with cacheTools: false, every listTools re-reads the catalog',
    uncachedAfter - uncachedBefore === 3,
    `${uncachedAfter - uncachedBefore} tools/list request(s) for 3 calls`,
  );

  const echo = await client.callTool('echo', { text: 'hi' });
  const call = lastCall();
  check(
    'callTool forwards the tool name and arguments verbatim',
    call?.params?.name === 'echo'
      && JSON.stringify(call?.params?.arguments) === JSON.stringify({ text: 'hi' })
      && echo?.content?.[0]?.text === 'echo:hi',
    `params=${JSON.stringify(call?.params)} result=${JSON.stringify(echo).slice(0, 120)}`,
  );

  const boom = await outcomeOf(client.callTool('boom'));
  const boomMessage = boom.error?.message ?? '';
  check(
    'a JSON-RPC error becomes a thrown error naming the server',
    boom.status === 'rejected' && /boom/.test(boomMessage) && /fake-server\.mjs/.test(boomMessage),
    boomMessage,
  );

  // The fake server prints "hello from fake" before every response, so a client
  // that choked on it would have failed the handshake above already; assert the
  // noise really was there and that the connection still answers afterwards.
  const noiseLines = readLog().filter((entry) => entry.noise === true).length;
  const again = await client.callTool('echo', { text: 'again' });
  check(
    'non-JSON stdout lines are ignored instead of breaking the connection',
    noiseLines > 0 && again?.content?.[0]?.text === 'echo:again',
    `${noiseLines} non-JSON line(s) on stdout, later call still answered`,
  );

  // ── a request that is never answered ──────────────────────────────────────
  const hangClient = makeClient({ timeoutMs: 200 }, 'timeout');
  const timeoutStart = readLog().length;
  const initTimeout = await outcomeOf(hangClient.ensureInitialized());
  hangClient.timeoutMs = 2000;
  await hangClient.ensureInitialized();
  hangClient.timeoutMs = 200;
  const lateAbort = new AbortController();
  const [hung, listTimeout, peer] = await Promise.all([
    outcomeOf(hangClient.callTool('hang', {}, { signal: lateAbort.signal })),
    outcomeOf(hangClient.listTools()),
    outcomeOf(hangClient.callTool('echo', { text: 'peer' })),
  ]);
  lateAbort.abort();
  hangClient.timeoutMs = 2000;
  const retryTools = await hangClient.listTools();
  const traffic = readLog().slice(timeoutStart);
  const timeoutNotices = traffic.filter(entry => entry.method === 'notifications/cancelled');
  const expired = [traffic.find(entry => entry.params?.name === 'hang'), traffic.find(entry => entry.method === 'tools/list')];
  check(
    'an unanswered request times out with the budget named',
    hung.status === 'rejected' && /tools\/call timed out after 200ms/.test(hung.error?.message ?? '')
      && /tools\/list timed out after 200ms/.test(listTimeout.error?.message ?? '')
      && !/cancel/i.test(hung.error?.message + listTimeout.error?.message),
    hung.status === 'hung' ? 'the call never settled' : (hung.error?.message ?? ''),
  );
  check('timeouts notify once per sent tool request, excluding initialize and completed calls',
    /initialize timed out/.test(initTimeout.error?.message) && timeoutNotices.length === 2
      && expired.every(request => request && timeoutNotices.some(notice => notice.id === undefined && notice.params?.requestId === request.id)),
    JSON.stringify(timeoutNotices));
  check('late replies after timeout leave concurrent calls and the retried catalog usable',
    peer.value?.content?.[0]?.text === 'echo:peer' && retryTools[0]?.name === 'a'
      && traffic.filter(entry => entry.params?.name === 'hang').length === 1);
  const beforeWrite = new AbortController();
  const serializationStart = readLog().length;
  const unsent = await outcomeOf(hangClient.callTool('never-sent', {
    toJSON() {
      beforeWrite.abort();
      return {};
    },
  }, { signal: beforeWrite.signal }));
  await hangClient.callTool('echo');
  check('abort during serialization writes neither the tool call nor a cancellation',
    /canceled/.test(unsent.error?.message) && !readLog().slice(serializationStart).some(entry =>
      entry.params?.name === 'never-sent' || entry.method === 'notifications/cancelled'));

  // ── caller cancellation ───────────────────────────────────────────────────
  // DSH requires asynchronous tool work to observe or forward `exec.signal`; the
  // stdio transport used to own only its own timeout, so cancelling the turn left
  // the request pending for up to 60 s while the server kept working. The child
  // process is shared, so cancellation must remove only this caller's pending
  // entry and tell the server (`notifications/cancelled`), never kill the child.
  const cancelClient = makeClient();
  await cancelClient.listTools();
  const cancelLogStart = readLog().length;
  const hangAbort = new AbortController();
  const cancelPending = outcomeOf(cancelClient.callTool('hang', {}, { signal: hangAbort.signal }));
  setTimeout(() => hangAbort.abort(), 30);
  const cancelled = await cancelPending;
  // The notification is written as the abort handler runs, but the fake server
  // logs it only when it reads its stdin; wait for the entry instead of assuming
  // the timing.
  const cancelEntries = () => readLog().slice(cancelLogStart);
  for (let waited = 0; waited < 2_000; waited += 20) {
    if (cancelEntries().some((entry) => entry.method === 'notifications/cancelled')) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const added = cancelEntries();
  const hangRequest = added.find((entry) => entry.method === 'tools/call' && entry.params?.name === 'hang');
  const cancelNotice = added.find((entry) => entry.method === 'notifications/cancelled');
  check(
    'cancelling an in-flight stdio call rejects as a cancellation',
    cancelled.status === 'rejected'
      && /canceled/.test(cancelled.error?.message ?? '')
      && !/timed out/.test(cancelled.error?.message ?? ''),
    cancelled.status === 'hung' ? 'the call never settled' : (cancelled.error?.message ?? ''),
  );
  check(
    'and the server is told with notifications/cancelled carrying the request id',
    hangRequest !== undefined && cancelNotice !== undefined && cancelNotice.params?.requestId === hangRequest.id,
    `request=${JSON.stringify(hangRequest?.id)} notice=${JSON.stringify(cancelNotice?.params)}`,
  );
  const afterCancelEcho = await outcomeOf(cancelClient.callTool('echo', { text: 'after-cancel' }));
  check(
    'a cancelled stdio call leaves the shared process usable for later calls',
    afterCancelEcho.status === 'resolved' && afterCancelEcho.value?.content?.[0]?.text === 'echo:after-cancel',
    afterCancelEcho.status === 'hung' ? 'the next call never settled' : (afterCancelEcho.error?.message ?? JSON.stringify(afterCancelEcho.value)),
  );

  // A signal already aborted before the call must stop it before anything is
  // written to the child; a turn can be cancelled between tool dispatch and the
  // request reaching the transport.
  const beforePreCancelled = countOf('tools/call');
  const preAbort = new AbortController();
  preAbort.abort();
  const preCancelled = await outcomeOf(cancelClient.callTool('echo', { text: 'never' }, { signal: preAbort.signal }));
  check(
    'an already-cancelled stdio call sends nothing to the server',
    preCancelled.status === 'rejected'
      && /canceled/.test(preCancelled.error?.message ?? '')
      && countOf('tools/call') === beforePreCancelled,
    preCancelled.status === 'hung' ? 'the call never settled' : (preCancelled.error?.message ?? 'resolved'),
  );

  // Two concurrent calls, only one cancelled: cancellation is caller-scoped.
  const dualClient = makeClient();
  const dualAbort = new AbortController();
  const dualHang = outcomeOf(dualClient.callTool('hang', {}, { signal: dualAbort.signal }));
  const dualEcho = outcomeOf(dualClient.callTool('echo', { text: 'pair' }));
  setTimeout(() => dualAbort.abort(), 30);
  const [dualHangOutcome, dualEchoOutcome] = await Promise.all([dualHang, dualEcho]);
  check(
    'cancelling one of two concurrent stdio calls leaves the other one unaffected',
    dualHangOutcome.status === 'rejected'
      && /canceled/.test(dualHangOutcome.error?.message ?? '')
      && dualEchoOutcome.status === 'resolved'
      && dualEchoOutcome.value?.content?.[0]?.text === 'echo:pair',
    `hang=${dualHangOutcome.status === 'hung' ? 'hung' : (dualHangOutcome.error?.message ?? 'resolved')} `
      + `echo=${dualEchoOutcome.status === 'hung' ? 'hung' : (dualEchoOutcome.error?.message ?? JSON.stringify(dualEchoOutcome.value))}`,
  );

  // The handshake is shared child state: one caller aborting during it must not
  // cancel the handshake later calls depend on.
  const slowClient = makeClient({}, 'slow-init');
  const slowLogStart = readLog().length;
  const slowAbort = new AbortController();
  const slowHandshakePromise = outcomeOf(slowClient.listTools({ signal: slowAbort.signal }));
  setTimeout(() => slowAbort.abort(), 30);
  const slowHandshake = await slowHandshakePromise;
  const recoveredHandshake = await outcomeOf(slowClient.listTools());
  const slowInitializes = readLog().slice(slowLogStart).filter((entry) => entry.method === 'initialize').length;
  check(
    'cancelling one caller during the stdio handshake does not poison the shared handshake',
    slowHandshake.status === 'rejected'
      && /canceled/.test(slowHandshake.error?.message ?? '')
      && recoveredHandshake.status === 'resolved'
      && Array.isArray(recoveredHandshake.value) && recoveredHandshake.value.length === 1
      && slowInitializes === 1,
    `cancelled=${slowHandshake.status === 'hung' ? 'hung' : (slowHandshake.error?.message ?? 'resolved')} `
      + `recovered=${recoveredHandshake.status === 'hung' ? 'hung' : (recoveredHandshake.error?.message ?? JSON.stringify(recoveredHandshake.value))} `
      + `initialize=${slowInitializes}`,
  );

  // ── a server that dies mid-request ────────────────────────────────────────
  const dieClient = makeClient();
  const died = await outcomeOf(dieClient.callTool('die'));
  // The failure is sticky by design: the process is gone, so the next call must
  // reject immediately rather than wait out a timeout or respawn a dead binary.
  // Asserting only the first rejection would pass even if later calls hung.
  const afterDeath = await outcomeOf(dieClient.callTool('echo', { text: 'x' }));
  const diedMessage = died.status === 'hung' ? 'the call never settled' : (died.error?.message ?? '');
  const afterDeathMessage = afterDeath.status === 'hung' ? 'the next call never settled' : (afterDeath.error?.message ?? '');
  check(
    'a server that exits rejects in-flight requests and stays failed',
    died.status === 'rejected' && /exited/.test(diedMessage)
      && afterDeath.status === 'rejected' && /exited/.test(afterDeathMessage),
    `first: ${diedMessage} | next: ${afterDeathMessage}`,
  );

  // ── a catalog cached while the server was alive ───────────────────────────
  // Caching is the default and the reason the gateway exists, but a cache hit
  // sends no request — so nothing on that path would notice the server is gone.
  // `listTools()` would answer from the catalog read before the exit and report
  // "the catalog did not change" for "the connection died", after which the
  // gateway offers tools that cannot be called and the model learns the truth
  // only when its call fails. The health gate has to sit in front of the cache.
  //
  // The cache itself is not this assertion's business: the "caches until
  // refresh: true" case above already fails if the gate is implemented as a
  // refetch, so `tools/list` is only counted for the diagnostic line.
  const staleClient = makeClient();
  const catalogWhileAlive = await staleClient.listTools();
  const listsBeforeDeath = countOf('tools/list');
  await outcomeOf(staleClient.callTool('die'));
  const staleAfterDeath = await outcomeOf(staleClient.listTools());
  const staleMessage = staleAfterDeath.status === 'hung'
    ? 'the call never settled'
    : staleAfterDeath.status === 'resolved'
      ? `stale catalog returned from a dead server: ${JSON.stringify((staleAfterDeath.value ?? []).map((tool) => tool?.name))}`
      : staleAfterDeath.error?.message ?? '';
  check(
    'a cached catalog is not served once the server is dead',
    staleAfterDeath.status === 'rejected'
      && /exited/.test(staleMessage)
      && /fake-server\.mjs/.test(staleMessage)
      && Array.isArray(catalogWhileAlive) && catalogWhileAlive.length === 1,
    `${staleMessage} | tools/list ${listsBeforeDeath} → ${countOf('tools/list')}`,
  );

  // ── server-initiated requests ─────────────────────────────────────────────
  // JSON-RPC 2.0 §5 lets a server send its own requests (`ping`, `roots/list`,
  // `sampling/createMessage`, `elicitation/create`), and MCP servers do. Both
  // sides number from 1, so a server request's id collides with a request of ours
  // as the ordinary case, and matching on `id` alone resolved the call with
  // `undefined` — an empty catalog, or a tool call reporting success with no
  // content. The other half is that JSON-RPC *requires* a reply: silently
  // dropping the request leaves a server handler waiting to its own timeout.
  const requestClient = makeClient({ timeoutMs: 1500 }, 'server-request');
  const replyStart = readLog().length;
  const requestTools = await outcomeOf(requestClient.listTools());
  // The replies are written as the request frames arrive, but the fake server logs
  // them only when it reads its stdin — which can lag the client's resolve by a
  // few milliseconds. Wait for the expected count rather than sleeping a fixed
  // amount, so a slow machine does not turn a correct client red.
  const requestResponses = () => readLog().slice(replyStart).filter((entry) => entry.id !== undefined && entry.method === undefined);
  for (let waited = 0; waited < 2_000 && requestResponses().length < 2; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const answered = requestResponses();
  check(
    'a server request that collides with an in-flight id is not read as the answer',
    requestTools.status === 'resolved'
      && Array.isArray(requestTools.value) && requestTools.value.length === 1 && requestTools.value[0].name === 'a',
    requestTools.status === 'hung'
      ? 'the call never settled'
      : requestTools.status === 'rejected'
        ? requestTools.error.message
        : `catalog=${JSON.stringify((requestTools.value ?? []).map((tool) => tool?.name))}`,
  );
  check(
    'every server request is answered, colliding id included',
    answered.length === 2
      && answered.some((entry) => entry.id === 9001 && entry.error?.code === -32601 && /unsupported/.test(entry.error.message))
      && answered.some((entry) => entry.id === 2 && JSON.stringify(entry.result) === '{}'),
    answered.length === 0
      ? 'no response frame was written: a server awaiting this reply hangs to its own timeout'
      : `responses=${JSON.stringify(answered.map((entry) => ({ id: entry.id, code: entry.error?.code, message: entry.error?.message })))}`,
  );

  const dynamic = makeClient({}, 'dynamic');
  const beforeDynamic = countOf('tools/list');
  const firstReads = await Promise.all(Array.from({ length: 8 }, () => dynamic.listTools()));
  check('eight concurrent cold stdio readers share a single request',
    countOf('tools/list') === beforeDynamic + 1 && firstReads.every(tools => tools[0].name === 'tool1'));
  await dynamic.callTool('change');
  check('stdio list_changed invalidates the cached tools', (await dynamic.listTools())[0].name === 'tool2');
  const stale = dynamic.listTools({ refresh: true });
  await dynamic.callTool('change');
  const fresh = await dynamic.listTools();
  await stale;
  check('list_changed during a pending stdio refresh prevents a late overwrite',
    fresh[0].name === 'tool4' && (await dynamic.listTools())[0].name === 'tool4');
  const abandoned = new AbortController();
  const withdrawn = outcomeOf(dynamic.listTools({ signal: abandoned.signal, refresh: true }));
  const survivor = dynamic.listTools();
  await new Promise(resolve => setImmediate(resolve));
  abandoned.abort();
  const canceledRead = await withdrawn;
  const remainingRead = await survivor;
  check('one canceled stdio reader leaves its peer and the shared catalog intact',
    /canceled/.test(canceledRead.error?.message) && remainingRead[0].name === 'tool5'
      && (await dynamic.listTools())[0].name === 'tool5' && countOf('tools/list') === beforeDynamic + 5);

  const sizeClient = makeClient({}, 'size');
  const atLimit = await sizeClient.listTools();
  const tooLarge = await outcomeOf(sizeClient.listTools({ refresh: true }));
  const recoveredSize = await sizeClient.listTools();
  check('stdio accepts a 16 MiB UTF-8 frame, refuses one byte more and resumes at the next line',
    atLimit[0].name === '边界' && /exceed/.test(tooLarge.error?.message) && recoveredSize[0].name === 'a', tooLarge.error?.message);

  const pair = name => Promise.all([
    outcomeOf(sizeClient.callTool(name, { text: name })),
    outcomeOf(sizeClient.callTool('echo', { text: 'survivor' })),
  ]);
  for (const name of ['oversized', 'large-string']) {
    const [large, survivorCall] = await pair(name);
    check(`a ${name} response rejects only its owner regardless of field order`,
      /exceed/.test(large.error?.message) && !/timed out/.test(large.error?.message)
        && survivorCall.value?.content?.[0]?.text === 'echo:survivor', `${large.error} / ${survivorCall.error}`);
  }
  for (const name of ['notice', 'collision']) {
    const [original, concurrent] = await pair(name);
    check(`an oversized ${name} cannot settle either pending call`,
      original.value?.content?.[0]?.text === 'echo:' + name && concurrent.value?.content?.[0]?.text === 'echo:survivor',
      `${original.error} / ${concurrent.error}`);
  }
  sizeClient.timeoutMs = 1000;
  const [unknown, valid] = await pair('ambiguous');
  check('ambiguous ids leave valid responses intact and report unknown outcome at the original deadline',
    /timed out/.test(unknown.error?.message) && /exceed/.test(unknown.error?.message)
      && /unknown/.test(unknown.error?.message) && valid.value?.content?.[0]?.text === 'echo:survivor',
    `${unknown.error} / ${valid.error}`);
  sizeClient.timeoutMs = 200;
  const independent = await outcomeOf(sizeClient.callTool('hang'));
  check('later timeouts do not inherit uncertainty from a discarded line',
    /timed out/.test(independent.error?.message) && !/exceed|unknown/.test(independent.error?.message), independent.error?.message);
  sizeClient.timeoutMs = 1000;
  const incomplete = await outcomeOf(sizeClient.callTool('unterminated'));
  check('an unfinished oversized line cannot extend the deadline or hide the unknown result',
    /timed out/.test(incomplete.error?.message) && /exceed/.test(incomplete.error?.message)
      && /unknown/.test(incomplete.error?.message), incomplete.error?.message);

  // ── tools/list pagination ─────────────────────────────────────────────────
  // `tools/list` is the one MCP method with standard cursor pagination. Page one
  // read as the whole catalog means a page-two tool "does not exist": the symptom
  // names a missing tool, not a fetch that never happened.
  const pagedClient = makeClient({}, 'paged');
  const pagedBefore = countOf('tools/list');
  const pagedOutcome = await outcomeOf(pagedClient.listTools());
  const pagedNames = pagedOutcome.status === 'resolved' ? (pagedOutcome.value ?? []).map((tool) => tool?.name) : [];
  check(
    'every page of a paginated tools/list is collected',
    pagedOutcome.status === 'resolved' && JSON.stringify(pagedNames) === JSON.stringify(['p1', 'p2', 'p3']),
    pagedOutcome.status === 'rejected' ? pagedOutcome.error.message : `catalog=${JSON.stringify(pagedNames)}`,
  );
  check(
    'and it takes one request per page, no more',
    countOf('tools/list') - pagedBefore === 3,
    `${countOf('tools/list') - pagedBefore} tools/list request(s) for a 3-page catalog`,
  );

  // ── an untrustworthy tools/list must not be cached ────────────────────────
  // `{jsonrpc, id}` with neither `result` nor `error` is legal JSON and illegal
  // JSON-RPC. Reading it as `[]` cached "this server has no tools" and never asked
  // again, so a server that recovered stayed empty for the session.
  const malformedClient = makeClient({}, 'malformed');
  const malformedOutcome = await outcomeOf(malformedClient.listTools());
  check(
    'a tools/list frame with neither result nor error fails loudly',
    malformedOutcome.status === 'rejected' && /tools\/list/.test(malformedOutcome.error.message),
    malformedOutcome.status === 'hung'
      ? 'the call never settled'
      : malformedOutcome.status === 'resolved'
        ? `returned ${JSON.stringify((malformedOutcome.value ?? []).map((tool) => tool?.name))} instead of throwing`
        : malformedOutcome.error.message,
  );
  const recoveredOutcome = await outcomeOf(malformedClient.listTools());
  check(
    'and the empty read is not cached: the next call gets the real catalog',
    recoveredOutcome.status === 'resolved'
      && Array.isArray(recoveredOutcome.value) && recoveredOutcome.value.length === 1 && recoveredOutcome.value[0].name === 'a',
    recoveredOutcome.status === 'rejected'
      ? recoveredOutcome.error.message
      : `catalog=${JSON.stringify((recoveredOutcome.value ?? []).map((tool) => tool?.name))}`,
  );

  // ── the child's environment ───────────────────────────────────────────────
  // This client spawns a process, and what that process inherits is a policy
  // decision, not an accident. Handing over `process.env` verbatim gives every
  // credential-shaped variable (`*_API_KEY`, `*_TOKEN`, `*_PASSWORD`, …) and every
  // `DSH_*` fact to a server the bridge chose to spawn — the Server Browser bridge
  // is spawned by this repository, so this repository decides. The reference is
  // the harness's own policy (`@deepseek-ai/dsh-subprocess`'s `scrubbedParentEnv`),
  // which the official `@deepseek-ai/dsh-mcp-client` already applies to the same
  // kind of child.
  //
  // The configured `env` still layers on top: scrubbing the ambient environment
  // must not break a server that is deliberately given a value (an auth token it
  // needs is exactly that case).
  process.env.X_TOKEN = 'secret-value-for-the-check';
  process.env.DSH_TEST = 'y';
  process.env.X_PLAIN = 'plain-value';
  const envClient = new McpStdioClient({
    command: process.execPath,
    args: [envServerPath, envDumpPath],
    env: { X_EXPLICIT: 'explicit-value' },
  });
  clients.push(envClient);
  const envOutcome = await outcomeOf(envClient.listTools());
  let childEnv;
  try {
    childEnv = JSON.parse(readFileSync(envDumpPath, 'utf8'));
  } catch {
    childEnv = undefined;
  }
  check(
    'the child does not inherit credential-shaped or DSH_* variables',
    envOutcome.status === 'resolved'
      && childEnv !== undefined
      && childEnv.X_TOKEN === undefined
      && childEnv.DSH_TEST === undefined,
    childEnv === undefined
      ? `the child never published its environment (listTools ${envOutcome.status})`
      : `X_TOKEN=${JSON.stringify(childEnv.X_TOKEN)} DSH_TEST=${JSON.stringify(childEnv.DSH_TEST)} (both must be absent)`,
  );
  check(
    'the child still gets PATH, HOME and the ambient non-sensitive variables',
    childEnv !== undefined
      && typeof childEnv.PATH === 'string' && childEnv.PATH !== ''
      && typeof childEnv.HOME === 'string'
      && childEnv.X_PLAIN === 'plain-value',
    childEnv === undefined
      ? 'no environment was published'
      : `PATH=${childEnv.PATH === undefined ? 'absent' : 'present'} HOME=${childEnv.HOME === undefined ? 'absent' : 'present'} X_PLAIN=${JSON.stringify(childEnv.X_PLAIN)}`,
  );
  check(
    'and a value configured for the server survives the scrub',
    childEnv?.X_EXPLICIT === 'explicit-value',
    childEnv === undefined ? 'no environment was published' : `X_EXPLICIT=${JSON.stringify(childEnv.X_EXPLICIT)}`,
  );

  // ── teardown ──────────────────────────────────────────────────────────────
  const disposeClient = makeClient();
  await disposeClient.listTools();
  const pid = disposeClient.pid;
  const aliveBefore = typeof pid === 'number' && isAlive(pid);
  await disposeClient.dispose();
  const aliveAfter = isAlive(pid);
  check(
    'dispose stops the child process',
    aliveBefore && !aliveAfter,
    `pid ${pid}: alive before=${aliveBefore}, alive after=${aliveAfter}`,
  );
  // The same gate covers teardown: `dispose()` marks the client disposed and
  // rejects whatever is in flight, so a cache hit afterwards must not answer
  // either — the catalog belongs to a connection that no longer exists.
  const afterDispose = await outcomeOf(disposeClient.listTools());
  const afterDisposeMessage = afterDispose.status === 'hung'
    ? 'the call never settled'
    : afterDispose.status === 'resolved'
      ? `stale catalog returned after dispose: ${JSON.stringify((afterDispose.value ?? []).map((tool) => tool?.name))}`
      : afterDispose.error?.message ?? '';
  check(
    'a disposed client does not answer from the cached catalog',
    afterDispose.status === 'rejected' && /client disposed/.test(afterDisposeMessage),
    afterDisposeMessage,
  );
} catch (error) {
  check('the check itself did not crash', false, error instanceof Error ? error.message : String(error));
} finally {
  for (const client of clients) await client.dispose();
  rmSync(tmpDir, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.pass);
for (const result of results) {
  console.log(`${result.pass ? 'ok  ' : 'FAIL'} ${result.name}${result.pass ? '' : ` — ${result.detail}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exitCode = 1;
