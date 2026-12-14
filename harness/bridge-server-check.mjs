/**
 * Offline check for the read-only paths of the bridge server itself.
 *
 * `dsh-bridge/lib/server.js` imports profile-only packages (`@deepseek-ai/dsh-*`),
 * so for a long time nothing could load it outside a real `dsh --profile` — every
 * behavioural claim about the server had to go through a fake bridge, which
 * invents its own answers. That is fine for protocol shapes and useless for
 * claims about the server's own side effects: a fake that returns
 * `{available:false}` because its author wrote it that way says nothing about
 * whether the real `usage()` still materialises a closed session's agent.
 *
 * This file closes that gap: it maps the bare `@deepseek-ai/*` imports onto a DSH
 * installation with a module resolve hook, then drives the real class with a
 * recording context. No profile, no daemon, no model, no child process.
 *
 * What is pinned (each was reported as an audit finding):
 *
 *   1. **`usage()` must not resurrect a closed session.** It is refreshed by a
 *      timer and by turn events, not by the user, so a request can still be in
 *      flight when the session is closed. Landing after `session/close`, the old
 *      code's `getOrCreateSession` resumed the just-disposed agent, which
 *      re-took the session log's write lease and kept its listeners for the life
 *      of the process. A closed id must answer `{available:false}` and create
 *      nothing; a session that was *re-initialized* (a reopen) or a resumed
 *      session on its first composer query must still be created — that is the
 *      behaviour the gate must not take away.
 *   2. **The two archive-state readers must say why they failed.** An empty
 *      archive set means "treat every session as unarchived", so `paseo/subagents`
 *      re-announces archived children and the user sees one come back. The
 *      strategy stays (filtering everything out would be a worse failure) but
 *      the cause is reported, and a *missing service* is reported once per
 *      process — these run on every session listing and every subagent replay,
 *      and a profile without the web bundle legitimately composes no
 *      `workspaceRegistry`, so repeating the line per call is noise. A failure
 *      (a throwing lookup or read) is still reported on every occurrence.
 *   3. **`paseo/permission/set` must reach a real method.** 3047948 deleted
 *      `setPermission` while moving a JSDoc block and left its `case` in
 *      `handleRequest`, so applying Paseo's chosen preset on open threw
 *      `TypeError: this.setPermission is not a function`, became an open
 *      warning, and the session silently ran on the profile default — a
 *      read-only request still ran with write access. The method and its
 *      dispatch are pinned, and the whole switch is scanned for a `case` that
 *      names a method the prototype does not have: that is the exact shape the
 *      regression took, and it is what no behavioural check would have noticed.
 *   4. **`paseo/sessions` must not pre-filter more narrowly than the host.**
 *      The host matches a query against title/preview/cwd-basename after the
 *      provider answers, so the bridge must not filter by session id. `cwd` is
 *      different: the host passes it to the provider *before* its own
 *      realpath-aware filter, and without a provider-side filter the newest rows
 *      from every other workspace crowd the requested one out of the scan
 *      limit. The bridge keeps a cwd pre-filter that is a superset of the host's
 *      (string equality or realpath-equivalent, lexical fallback) and applies it
 *      before truncation. The check pins a title-only query match, a
 *      symlink-equivalent cwd match, exclusion of a different cwd, and an old
 *      same-cwd session surviving a small limit among many newer other-cwd rows.
 *   5. **A timed-out persistence read must cancel the backend and dispose a
 *      late handle.** `SessionPersistence.open` accepts `signal` but only
 *      promises to observe it before backend work starts; a handle that resolves
 *      after the deadline is otherwise never closed (the owning `finally` still
 *      sees `undefined`).
 *   6. **A queued plan intent must be applied in both directions.** Paseo opens
 *      a session to read its composer features and selects build (plan=false)
 *      before the agent exists; applying only `true` left a persisted plan=true
 *      session active after the user chose build. A failing application must
 *      fail the creation loudly, keep the intent for a retry, and not publish a
 *      ready record around an agent that still holds the write lease.
 *   7. **A stop during a cold session's first prompt must stop the turn.** The
 *      agent is created inside the prompt, so a cancel arriving then cannot use
 *      `requireSession`; answering "unknown session" let the prompt's own
 *      followup open the turn. The cancel must be recorded for that delivery and
 *      applied after the followup that opens it (DSH's cancel is a no-op while
 *      idle and does not arm later work).
 *   8. **The rewind's delegated-work join accepts both generations of the
 *      subagent wait.** `dsh-subagent` 0.2.2-rc.2 replaced
 *      `waitForChildren(parent)` with `waitForTreeWork(root)`; the fallback
 *      branch of `settleDelegatedWork` must use whichever exists, and a service
 *      with neither must be **logged** rather than silently return (that branch
 *      is the only join when a profile composes no `agents` service, so a silent
 *      no-op would make a rewind's settle step invisible).
 *   9. **A child row is label-only; the listing's `name` is roster input.** The
 *      second line under the task label was reverted on 2026-11-15
 *      (`docs/FIELD-NOTES.md` 102): the plugin opens every child with
 *      `title = label` and no `description`, so the bridge puts neither `name`
 *      nor `path` on `session.child-opened`. The `paseo/subagents` listing keeps
 *      `name`, because the **team roster** consumes it (`session.ts` `team()`
 *      builds member names from `row.name ?? row.sessionId`, the way DSH's own
 *      subagent catalog panel does) — a different surface from a child row — and
 *      drops `path`, which had no consumer left. A non-string upstream value is
 *      still never coerced into a name.
 *  10. **The parent's `subagent/catalog` fact reaches the plugin unchanged.** The
 *      bridge's own child registry consumes it for the label/mode of a child it
 *      never observed live, and it rides the ordinary `session.event` channel;
 *      nothing in this layer waits for it any more (that wait was deleted with
 *      the second line).
 *
 * Usage:
 *
 *   node harness/bridge-server-check.mjs
 *
 * The DSH packages are read from this machine's installation, resolved exactly
 * like `mcp-gateway-transport-check.mjs`:
 *
 *   DSH_PACKAGES_DIR  the `@deepseek-ai` package directory to resolve from
 *                     (default: this machine's global DSH install)
 *   DSH_INSTALL_DIR   the installation root to anchor resolution at
 *                     (default: two levels above DSH_PACKAGES_DIR)
 *
 * That is a **local** dependency: a machine without a DSH install cannot run this
 * check, which is why it is not part of a CI gate that runs on a bare runner.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PaseoTransport } from '../dsh-bridge/lib/transport.js';

const DEFAULT_DSH_PACKAGES =
  `${homedir()}/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`;
const dshPackages = process.env.DSH_PACKAGES_DIR ?? DEFAULT_DSH_PACKAGES;
const dshRoot = process.env.DSH_INSTALL_DIR ?? resolve(dshPackages, '..', '..');
const dshAnchor = join(dshRoot, 'package.json');

const { register } = await import('node:module');
register(`data:text/javascript,${encodeURIComponent(
  `import { createRequire } from 'node:module';
   import { pathToFileURL } from 'node:url';
   const require = createRequire(${JSON.stringify(dshAnchor)});
   export async function resolve(specifier, context, next) {
     if (specifier.startsWith('@deepseek-ai/')) {
       try {
         return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true };
       } catch {
         /* not a package this install ships: let Node report it */
       }
     }
     return next(specifier, context);
   }`,
)}`);

const serverPath = join(import.meta.dirname, '..', 'dsh-bridge/lib/server.js');
let PaseoHarnessServer;
try {
  ({ PaseoHarnessServer } = await import(pathToFileURL(serverPath).href));
} catch (error) {
  console.error(`could not load ${serverPath} offline.`);
  console.error(`  DSH packages were resolved from ${dshPackages}`);
  console.error(`  (override with DSH_PACKAGES_DIR / DSH_INSTALL_DIR)`);
  console.error(`  ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

/** Run one async call with stderr captured; returns its value plus the lines. */
async function captureStderr(fn) {
  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = (text) => {
    lines.push(String(text));
    return true;
  };
  try {
    return { value: await fn(), lines };
  } finally {
    process.stderr.write = original;
  }
}

const SUBAGENTS = {
  listDescendants: async () => [
    { kind: 'child', id: 'child-1', parentId: 'root-1', label: 'Child', mode: 'continuable' },
  ],
};

/**
 * Build a server whose side effects are observable.
 *
 * `createSession` is the thing under test — it is what materialises an agent and
 * takes the session log's write lease — so it is stubbed by default (a
 * profile-less ctx would otherwise fail deeper in) and every call is recorded.
 * The fake agents it hands back land in `agents`, which is what
 * `assertLiveAgent` checks. Pass `{ stubCreate: false }` to drive the real
 * `createSession` with a ctx that answers `agents.create` itself.
 *
 * `services` maps a ctx service name to the value `ctx.get` should answer; an
 * `Error` value makes the lookup throw, which is the failure path under test.
 */
function makeServer(services = {}, { stubCreate = true } = {}) {
  const created = [];
  const agents = new Map();
  // Every `ctx.on(name, handler)` the server installs, so a check can deliver a
  // DSH event into the real handler instead of guessing what it does.
  const handlers = new Map();
  // Notifications the server would have pushed to Paseo, in order.
  const frames = [];
  const ctx = {
    get(name) {
      if (!(name in services)) return undefined;
      const value = services[name];
      if (value instanceof Error) throw value;
      return value;
    },
    on(name, handler) {
      handlers.set(name, handler);
      return () => {};
    },
    agents: { get: (id) => agents.get(id) },
  };
  const transport = {
    notify(method, params) { frames.push({ method, params }); },
    write() {},
    flush: async () => {},
    request: async () => ({}),
  };
  const server = new PaseoHarnessServer(ctx, transport, {});
  if (stubCreate) {
    server.createSession = async (sessionId) => {
      created.push(sessionId);
      const agent = { id: `agent-${sessionId}`, session: { id: sessionId } };
      agents.set(agent.id, agent);
      return { handle: { agent }, control: { dispose() {} } };
    };
  }
  return { server, created, handlers, frames };
}

/**
 * Run one async call with every `setTimeout` shortened to 0 ms.
 *
 * The bridge's persistence deadlines are 10–15 s, which is fine in production
 * and unusable in a check. Only the bridge's own timers exist in these blocks —
 * the fake persistence resolves on demand — so shortening global timers cannot
 * reorder any real work.
 */
async function withShortTimers(fn) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, _ms, ...args) => original(callback, 0, ...args);
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = original;
  }
}

console.log('bridge server: usage gate and archive-state reporting\n');

{
  const event = { type: 'assistant/message', seq: 1, time: 1, surfaceOp: 'append',
    data: { role: 'assistant', content: [{ type: 'text', text: '界'.repeat(512) }] } };
  const sessions = { get: (id) => id === 'history' ? { snapshotEvents: () => [event] } : undefined };
  const { server, handlers } = makeServer({ sessions });
  const result = await server.history({ sessionId: 'history' });
  const limit = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result }) + '\n');
  const input = new PassThrough();
  const frames = [];
  const callbacks = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, callback) {
      if (chunk.length) frames.push(JSON.parse(chunk));
      callbacks.push(callback);
    },
  });
  const transport = new PaseoTransport(input, output, { maxOutboundQueueBytes: limit });
  server.transport = transport;
  transport.onRequest((method, params) => server.handleRequest(method, params));
  transport.start();
  const rpc = async (id, method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await tick();
  };
  const deliveries = [];
  let disposed = 0;
  const agent = { id: 'busy', session: { id: 'busy' }, followup(message) { deliveries.push(String(message.id)); } };
  server.ctx.agents = { get: (id) => id === agent.id ? agent : undefined };
  server.initializedSessions.add(agent.id);
  server.sessions.set(agent.id, { handle: { agent, dispose() { disposed++; } } });
  await rpc(1, 'paseo/history', { sessionId: 'history' });
  check('a real history reply fills the ordinary output budget', output.writableLength === limit && frames[0].result?.available);
  await rpc(2, 'session/prompt', { sessionId: agent.id, contentBlocks: [{ type: 'text', text: 'hello' }] });
  const session = { id: 'small-child', header: { origin: 'subagent', parentSession: agent.id } };
  handlers.get('agent/status')({ agent: { session }, status: 'running' });
  server.registerCatalogChild(session.id, agent.id, 'Child', 'continuable');
  const largeChild = { id: 'large-child', header: { origin: 'subagent', parentSession: agent.id } };
  handlers.get('agent/status')({ agent: { session: largeChild }, status: 'running' });
  server.registerCatalogChild(largeChild.id, agent.id, 'Large ' + '界'.repeat(65536), 'continuable');
  handlers.get('agent/status')({ agent: { session: largeChild }, status: 'idle' });
  await rpc(3, 'session/close', { sessionId: agent.id });
  check('congested prompt and close execute once while only history is writable',
    deliveries.length === 1 && disposed === 1 && !server.owns(agent.id) && frames.length === 1);
  const flushed = transport.flush();
  while (callbacks.length) {
    callbacks.shift()();
    await tick();
  }
  await flushed;
  transport.close();
  const prompt = frames.find((frame) => frame.id === 2);
  check('the executed prompt keeps its exact message id and source under congestion',
    prompt?.result?.messageId === deliveries[0] && prompt?.result?.sourceKind === 'user', JSON.stringify(prompt));
  const closed = frames.find((frame) => frame.id === 3);
  check('the disposed session keeps its close receipt under congestion', closed?.result?.closed === true, JSON.stringify(closed));
  const order = frames.map((frame) => frame.method ?? frame.id);
  check('child route precedes its parked status and receipts stay in FIFO order',
    order.join(',') === '1,2,session.child-opened,session.status,session.child-opened,session.status,session.status,3'
      && frames[2].params.sessionId === session.id
      && frames[2].params.parentSessionId === agent.id && frames[2].params.label === 'Child'
      && frames[3].params.status === 'running', JSON.stringify(order));
  const largeFrames = frames.filter((frame) => frame.params?.sessionId === largeChild.id);
  check('oversized labels preserve the exact parent edge, short title and ordered child statuses',
    largeFrames[0]?.method === 'session.child-opened' && largeFrames[0].params.parentSessionId === agent.id
      && /^Large .*…$/u.test(largeFrames[0].params.label)
      && largeFrames.slice(1).map((frame) => frame.params.status).join(',') === 'running,idle');
}

{
  const { buildSessionHeader, checkSessionLog } = await import('@deepseek-ai/dsh-session');
  const { Session } = await import('@deepseek-ai/dsh-session-store');
  const { ArraySessionData } = await import('@deepseek-ai/dsh-session-data');
  const header = buildSessionHeader('turn-child');
  const log = checkSessionLog('turn-child', header, [], undefined, 'snapshot');
  const session = Session.fromData(new ArraySessionData(log, {}), { mode: 'create' });
  const { server, handlers } = makeServer();
  const frames = [];
  const callbacks = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, callback) {
      if (chunk.length) frames.push(JSON.parse(chunk));
      callbacks.push(callback);
    },
  });
  const drain = async () => {
    while (callbacks.length) {
      callbacks.shift()();
      await tick();
    }
  };
  server.transport = new PaseoTransport(new PassThrough(), output, { maxOutboundQueueBytes: 512 });
  server.registerCatalogChild(session.id, 'turn-root', 'Worker');
  const forward = (type, data, ...options) => {
    const event = session.append(type, data, ...options);
    handlers.get('session/event')(session, event);
    return event;
  };
  const received = [];
  received.push(forward('turn/start', { turn: 1 }));
  await drain();
  server.transport.notify('session.event', { sessionId: 'other', event: { type: 'step/start', data: 'x'.repeat(380) } });
  forward('assistant/message', { turn: 1, step: 1, message: { id: 'reply', role: 'assistant',
    source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'lost' }] } },
  { surfaceOp: 'append' });
  received.push(forward('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  received.push(forward('turn/start', { turn: 2 }));
  handlers.get('agent/status')({ agent: { session }, status: 'running' });
  received.push(forward('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }));
  await drain();
  received.push(forward('turn/start', { turn: 3 }));
  received.push(forward('turn/end', { turn: 3, reason: { kind: 'completed' } }));
  await drain();
  server.transport.close();
  const child = frames.filter((frame) => frame.params.sessionId === session.id);
  const order = child.map((frame) => frame.params.event?.type ?? frame.method);
  check('real DSH child turn events survive congestion with absent or late status and a clean next turn',
    order.join(',') === 'session.child-opened,turn/start,paseo/output-error,turn/end,turn/start,session.status,turn/end,turn/start,turn/end',
    JSON.stringify(order));
  check('turn boundaries preserve real DSH sequence, time, turn number and cancellation reason',
    JSON.stringify(child.flatMap((frame) => frame.params.event ?? [])) === JSON.stringify(received));
}

{
  const { server, handlers, frames } = makeServer();
  const child = { id: 'retry-child', header: { origin: 'subagent', parentSession: 'root' } };
  server.registerCatalogChild(child.id, 'root', 'Retry');
  const notify = server.transport.notify;
  server.transport.notify = () => false;
  handlers.get('agent/status')({ agent: { session: child }, status: 'running' });
  const state = server.children.get(child.id);
  check('a rejected child announcement stays unopened with its status parked', !state.opened && state.buffered.length === 1);
  server.transport.notify = notify;
  handlers.get('agent/status')({ agent: { session: child }, status: 'idle' });
  check('a void-returning transport can retry the announcement and release held frames once',
    state.opened && state.buffered.length === 0 && frames.map((frame) => frame.params.status ?? frame.method).join(',')
      === 'session.child-opened,running,idle');
}

{
  const { server, handlers } = makeServer();
  const session = { id: 'blocked-child', header: { origin: 'subagent', parentSession: 'root' } };
  server.registerCatalogChild(session.id, 'root', 'Blocked');
  server.transport.notify = () => false;
  for (let count = 0; count < 550; count++) {
    handlers.get('agent/status')({ agent: { session }, status: 'running' });
  }
  const state = server.children.get(session.id);
  check('persistent announcement rejection keeps the child hold bounded', !state.opened && state.buffered.length === 500);
}

// ===== 1. usage() must not resurrect a closed session =====================
{
  const { server, created } = makeServer();
  server.closedSessions.add('closed-1');
  const out = await server.usage({ sessionId: 'closed-1' });
  check('usage() on a closed session answers available:false', out?.available === false, JSON.stringify(out));
  check(
    'usage() on a closed session creates no agent (no write lease taken)',
    created.length === 0,
    `createSession called for ${JSON.stringify(created)}`,
  );
  check('the closed id stays out of the live table', server.sessions.has('closed-1') === false);
}

{
  const { server, created } = makeServer();
  // `initialize` clears the close marker; that is the documented reopen path.
  server.closedSessions.add('reopened-1');
  server.closedSessions.delete('reopened-1');
  server.initializedSessions.add('reopened-1');
  const out = await server.usage({ sessionId: 'reopened-1' });
  check(
    'usage() still materializes a session that was re-initialized after a close',
    out?.available === true && created.length === 1,
    `${JSON.stringify(out)}, created=${JSON.stringify(created)}`,
  );
}

{
  const { server, created } = makeServer();
  server.initializedSessions.add('resumed-1');
  const out = await server.usage({ sessionId: 'resumed-1' });
  check(
    'usage() still materializes a resumed session on its first composer query',
    out?.available === true && created.length === 1,
    `${JSON.stringify(out)}, created=${JSON.stringify(created)}`,
  );
}

{
  const { server, created } = makeServer();
  const agent = { id: 'agent-live', session: { id: 'live-1' } };
  server.ctx.agents = { get: () => agent };
  server.sessions.set('live-1', { handle: { agent } });
  const out = await server.usage({ sessionId: 'live-1' });
  check(
    'usage() on a live session reads it without creating anything',
    out?.available === true && created.length === 0,
    `${JSON.stringify(out)}, created=${JSON.stringify(created)}`,
  );
}

// ===== 2. archive-state reads report their failures =====================
// The report order matters: `#archivedSessionIds` runs before the lazy
// stored-header walk on every call, and the once-per-process latch for a
// missing service is spent by the first assertion that exercises it. Each block
// below therefore leaves the services it is NOT testing present, so its capture
// holds only its own line. The stored-header walk only runs when the archive set
// is non-empty (nothing else needs a header), so the blocks that exercise it
// arm the registry with an archived id.
const present = () => ({
  workspaceRegistry: { archivedSessionIds: new Set() },
  sessionPersistence: {
    list: async () => [],
    stat: async (id) => ({ header: { id, origin: 'user' }, revision: 'rev-1' }),
  },
  sessions: { list: () => [], get: () => undefined },
  subagents: SUBAGENTS,
});

// ---- 2a. a missing registry says so once, not once per call ------------
{
  const services = present();
  delete services.workspaceRegistry;
  const { server } = makeServer(services);
  const { lines: first } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const { lines: second } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const all = [...first, ...second];
  const said = all.filter((line) => line.includes('composes no workspace registry'));
  check(
    'a missing workspace registry is reported exactly once across two calls',
    said.length === 1,
    `${said.length} line(s) in ${all.length} total`,
  );
  check(
    'the missing-service line stays a missing-service line (not a failure)',
    said.every((line) => line.includes('composes no workspace registry') && !line.includes('failed')),
    JSON.stringify(said),
  );
}

// ---- 2b. a missing persistence says so once, not once per call ---------
// Only the archive-lineage walk needs stored headers now, so an archived id has
// to be in the set for a missing persistence to matter at all: with no archived
// session every row is unarchived by definition and no header is read.
{
  const services = {
    ...present(),
    workspaceRegistry: { archivedSessionIds: new Set(['archived-1']) },
  };
  delete services.sessionPersistence;
  const { server } = makeServer(services);
  const { lines: first } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const { lines: second } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const said = [...first, ...second].filter((line) => line.includes('composes no session persistence'));
  check(
    'a missing session persistence is reported exactly once across two calls',
    said.length === 1,
    `${said.length} line(s)`,
  );
}

// ---- 2c. a throwing lookup is reported on every call -------------------
{
  const { server } = makeServer({ ...present(), workspaceRegistry: new Error('registry exploded') });
  const { value: first, lines: firstLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const { lines: secondLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const failed = (lines) => lines.filter((line) => line.includes("looking up DSH's workspace registry failed"));
  check(
    'a throwing registry lookup is reported, naming the lookup and the cause',
    failed(firstLines).length === 1
      && failed(firstLines)[0].includes('registry exploded'),
    JSON.stringify(firstLines),
  );
  check(
    'a throwing lookup is reported on every call, not once per process',
    failed(secondLines).length === 1 && failed(firstLines).length === 1,
    `${failed(firstLines).length} + ${failed(secondLines).length}`,
  );
  check(
    'the strategy is unchanged: subagents still answers available:true, unarchived',
    first?.available === true && first.subagents[0]?.archived === undefined,
    JSON.stringify(first),
  );
}

// ---- 2d. a throwing archive-set read is reported on every call ----------
{
  const registry = {
    get archivedSessionIds() {
      throw new Error('archive set unreadable');
    },
  };
  const { server } = makeServer({ ...present(), workspaceRegistry: registry });
  const { value, lines: firstLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const { lines: secondLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const readFailed = (lines) => lines.filter((line) => line.includes("reading DSH's archived-session set failed"));
  check(
    'a throwing archive-set read is reported, naming the read and the cause',
    readFailed(firstLines).length === 1 && readFailed(firstLines)[0].includes('archive set unreadable'),
    JSON.stringify(firstLines),
  );
  check(
    'a throwing archive-set read is reported on every call',
    readFailed(secondLines).length === 1,
    `${readFailed(firstLines).length} + ${readFailed(secondLines).length}`,
  );
  check(
    'the strategy is unchanged: the child is still reported unarchived',
    value?.available === true && value.subagents[0]?.archived === undefined,
    JSON.stringify(value),
  );
}

// ---- 2e. a throwing stored-header read is reported on every call -------
// The lazy walk resolves the chain above the opened session one header at a
// time through `sessionPersistence.stat()` (header-only; the event log is never
// read). A failure there narrows the walk to "not archived", which must be
// reported every time — a quiet failure here is how an archived subagent comes
// back after a reload.
{
  const persistence = {
    list: async () => [],
    stat: async () => {
      throw new Error('header fault');
    },
  };
  const { server } = makeServer({
    ...present(),
    workspaceRegistry: { archivedSessionIds: new Set(['archived-1']) },
    sessionPersistence: persistence,
  });
  const { value, lines: firstLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const { lines: secondLines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  const readFailed = (lines) => lines.filter((line) => line.includes('reading the stored header of root-1 failed'));
  check(
    'a throwing stored-header read is reported, naming the read and the cause',
    readFailed(firstLines).length === 1 && readFailed(firstLines)[0].includes('header fault'),
    JSON.stringify(firstLines),
  );
  check(
    'a throwing stored-header read is reported on every call',
    readFailed(secondLines).length === 1,
    `${readFailed(firstLines).length} + ${readFailed(secondLines).length}`,
  );
  check('the subagent answer still succeeds', value?.available === true, JSON.stringify(value));
}

// ---- 2f. the reported line is attributed to the right reader -----------
// A capture that holds a persistence line while the persistence service is
// present would mean the latch and the report are wired to different things.
{
  const { server } = makeServer(present());
  const { value, lines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  check(
    'a fully composed profile reports nothing at all',
    lines.length === 0 && value?.available === true,
    `${lines.length} line(s): ${JSON.stringify(lines)}`,
  );
}

// ===== 3. `paseo/permission/set` reaches a real implementation ===========
// The plugin applies Paseo's chosen preset on open (`session.configure` →
// `setPermission`), so a request that exists only as a `case` in the switch is a
// silent capability loss: the TypeError became an open warning and the user ran
// on the profile default even after picking "read-only". Both the method and its
// dispatch are pinned here, plus a scan that no future `case` points at a method
// that is not on the prototype — that is the shape the regression took.
{
  const calls = [];
  const service = {
    set: (session, name) => calls.push({ session, name }),
    current: () => 'restricted',
  };
  const { server, created } = makeServer({ permissionPresets: service });
  check(
    'the server implements setPermission',
    typeof PaseoHarnessServer.prototype.setPermission === 'function',
    typeof PaseoHarnessServer.prototype.setPermission,
  );
  // The dispatch throw is captured rather than allowed to abort the run: on the
  // regressed tree this request throws `this.setPermission is not a function`,
  // and an uncaught throw would end the script before the dispatch scan below
  // gets to report the same defect by name.
  let out;
  let thrown;
  try {
    out = await server.handleRequest('paseo/permission/set', { sessionId: 'perm-1', preset: 'restricted' });
  } catch (error) {
    thrown = error;
  }
  check(
    'paseo/permission/set dispatches without throwing',
    thrown === undefined,
    thrown === undefined ? 'no throw' : `threw: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
  );
  check(
    'paseo/permission/set writes the preset through DSH and answers the result',
    calls.length === 1 && calls[0].name === 'restricted' && out?.current === 'restricted',
    `${JSON.stringify(calls.map((call) => call.name))}, ${JSON.stringify(out)}`,
  );
  check(
    'paseo/permission/set materializes the session it is given',
    created.length === 1 && created[0] === 'perm-1' && calls[0]?.session?.id === 'perm-1',
    `created=${JSON.stringify(created)}`,
  );
}

// Every `case '…': return this.X(...)` in `handleRequest` must name a method that
// exists. This is the anti-regression net for the whole dispatch table: the
// regression that removed `setPermission` left its case standing, and nothing
// caught it because no check ever sent that request.
{
  const dispatch = PaseoHarnessServer.prototype.handleRequest.toString();
  const cases = [...dispatch.matchAll(/case '([^']+)':\s*return this\.([A-Za-z_$][\w$]*)\(/g)];
  const missing = cases.filter(([, , method]) => typeof PaseoHarnessServer.prototype[method] !== 'function');
  check(
    'the dispatch scan found the switch cases',
    cases.length >= 15,
    `${cases.length} case(s) parsed`,
  );
  check(
    'every method the request switch calls exists on the prototype',
    cases.length > 0 && missing.length === 0,
    missing.length === 0 ? `${cases.length} method(s) present` : `missing: ${missing.map(([, , method]) => method).join(', ')}`,
  );
}

// ===== 4. a bash job is titled by the model's own description ===========
// The pill printed shell source because `dsh-tool-bash` registers a job with
// `label: args.command`. Every bash call also carries a mandatory `description`
// that DSH's own row is titled with; the bridge captures it at `tools/execute`
// and joins it to the job through the command text, because `JobView` drops the
// `toolCall.callId` that would be the obvious key.
{
  const COMMAND = "grep -rn 'jobs' paseo-plugin/client";
  const DESCRIPTION = "查 jobs 行如何渲染";
  const jobsService = {
    list: () => [
      { id: 'bash-1', kind: 'bash', label: COMMAND, status: 'running', startedAt: 1 },
      { id: 'bash-2', kind: 'bash', label: 'make -j8', status: 'running', startedAt: 2 },
    ],
  };
  const { server } = makeServer({ jobs: jobsService });
  const session = { id: 'jobs-1' };

  // Nothing captured yet: the row must still answer, with the command as its
  // label and NO description key — an absent key is what tells the client to
  // keep the old rendering, so inventing an empty string would be a silent
  // downgrade dressed as a migration.
  const before = await server.jobs({ sessionId: 'jobs-1' });
  check(
    'a job with no captured description carries no description field',
    before?.available === true
      && before.jobs.length === 2
      && !('description' in before.jobs[0]),
    JSON.stringify(before.jobs[0]),
  );

  server.rememberToolDescription({ name: 'bash', arguments: { command: COMMAND, description: DESCRIPTION }, agent: { session } });
  const after = await server.jobs({ sessionId: 'jobs-1' });
  check(
    'a captured description is attached to the job that ran that command',
    after.jobs[0]?.description === DESCRIPTION,
    JSON.stringify(after.jobs[0]),
  );
  check(
    'the raw command is still on the row',
    after.jobs[0]?.label === COMMAND,
    JSON.stringify(after.jobs[0]),
  );
  check(
    "another job's row is untouched",
    !('description' in after.jobs[1]),
    JSON.stringify(after.jobs[1]),
  );

  // A description is per session: another session's identical command must not
  // inherit this one's words, or two conversations would title each other's
  // jobs.
  const other = await server.jobs({ sessionId: 'jobs-2' });
  check(
    "one session's description does not leak into another session",
    !('description' in (other.jobs[0] ?? {})),
    JSON.stringify(other.jobs[0]),
  );

  // Only bash is captured. The probe deliberately carries BOTH `command` and
  // `description`, because that is what makes it discriminating: a `read` call
  // has no `command` either, so a probe without one would pass on the argument
  // shape alone and never exercise the name check at all.
  server.rememberToolDescription({ name: 'bash', arguments: { command: 'make -j8', description: '编译全部目标' }, agent: { session } });
  server.rememberToolDescription({
    name: 'read',
    arguments: { command: 'make -j8', description: '一个 read 调用不该覆盖它' },
    agent: { session },
  });
  check(
    'a non-bash call records nothing, even when it carries command+description',
    server.toolDescriptionFor('jobs-1', 'make -j8') === '编译全部目标',
    String(server.toolDescriptionFor('jobs-1', 'make -j8')),
  );
  const mixed = await server.jobs({ sessionId: 'jobs-1' });
  check(
    'the job row keeps the bash description after a non-bash call',
    mixed.jobs[1]?.description === '编译全部目标',
    JSON.stringify(mixed.jobs[1]),
  );

  // A blank or missing description must not produce an empty title.
  server.rememberToolDescription({ name: 'bash', arguments: { command: 'echo hi', description: '   ' }, agent: { session } });
  server.rememberToolDescription({ name: 'bash', arguments: { command: 'echo hi' }, agent: { session } });
  check(
    'a blank description is not recorded',
    server.toolDescriptionFor('jobs-1', 'echo hi') === undefined,
    String(server.toolDescriptionFor('jobs-1', 'echo hi')),
  );

  // Closing the session drops the table, the same way the other per-session
  // tables are dropped — a closed session has no jobs left to title. Driven
  // through the public `closeSession` request rather than the private helper,
  // because that is the path a real provider takes.
  server.initializedSessions.add('jobs-1');
  await server.closeSession({ sessionId: 'jobs-1' });
  check(
    'closing a session drops its captured descriptions',
    server.toolDescriptionFor('jobs-1', COMMAND) === undefined,
    String(server.toolDescriptionFor('jobs-1', COMMAND)),
  );
}

// ===== 5. paseo/sessions: query is host-filtered, cwd is a superset filter ===
// The host matches a query against title / firstPromptPreview /
// lastPromptPreview / cwd basename after the provider answers
// (`agent-manager.listImportableSessions`). `cwd` is different: with no query,
// `import-sessions.js:36-57` asks the provider for only `limit + importedCount`
// (about 20) rows and applies its realpath matcher afterwards, so a bridge that
// answers with the newest rows from every workspace can push the requested
// workspace's sessions out of the scan entirely. The bridge therefore filters
// cwd before truncation, but as a superset of the host's match (string equality
// or realpath-equivalent; unresolved paths fall back to `path.resolve`).
{
  const rows = new Map([
    ['session-a', { title: 'Fix login bug', preview: 'the login form loops' }],
    ['session-b', { title: 'Unrelated', preview: 'something else' }],
  ]);
  const persistence = {
    list: async () => [...rows.keys()].map((id) => ({ header: { id, cwd: '/workspace', createdAt: 1 } })),
    open: async (id) => ({
      read: async () => ({
        events: [
          { type: 'session/title', data: { title: rows.get(id)?.title } },
          {
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: rows.get(id)?.preview }],
            },
          },
        ],
      }),
      close: async () => {},
    }),
  };
  const { server } = makeServer({ sessionPersistence: persistence });
  const byTitle = await server.listSessions({ query: 'login', limit: 10 });
  check(
    'a query that matches only the title is still answered (host does the query match)',
    byTitle.available === true && byTitle.sessions.some((row) => row.sessionId === 'session-a'),
    JSON.stringify(byTitle.sessions.map((row) => row.sessionId)),
  );
  const byPreview = await server.listSessions({ query: 'loops', limit: 10 });
  check(
    'a query that matches only the preview is still answered (host does the query match)',
    byPreview.available === true && byPreview.sessions.some((row) => row.sessionId === 'session-a'),
    JSON.stringify(byPreview.sessions.map((row) => row.sessionId)),
  );
}

{
  const root = mkdtempSync(join(tmpdir(), 'bridge-sessions-'));
  const real = join(root, 'real');
  const other = join(root, 'other');
  const link = join(root, 'link');
  mkdirSync(real);
  mkdirSync(other);
  symlinkSync(real, link);
  const emptyHandle = () => ({ read: async () => ({ events: [] }), close: async () => {} });
  try {
    // Symlink equivalence and the negative control: only the requested
    // workspace may survive, even though both rows live in the same store.
    const cwdPersistence = {
      list: async () => [
        { header: { id: 'session-cwd', cwd: real, createdAt: 1 } },
        { header: { id: 'session-other', cwd: other, createdAt: 2 } },
      ],
      open: async () => emptyHandle(),
    };
    const cwdServer = makeServer({ sessionPersistence: cwdPersistence }).server;
    const byCwd = await cwdServer.listSessions({ cwd: link, limit: 10 });
    const cwdIds = byCwd.sessions.map((row) => row.sessionId);
    check(
      'a symlink-equivalent cwd matches the session',
      byCwd.available === true && cwdIds.includes('session-cwd'),
      JSON.stringify(cwdIds),
    );
    check(
      'a different cwd is excluded before the host sees the list',
      cwdIds.includes('session-other') === false,
      JSON.stringify(cwdIds),
    );

    // The filter has to run BEFORE truncation: with a small limit, many newer
    // sessions in other workspaces must not crowd out the only row in this one.
    const crowded = [
      ...Array.from({ length: 30 }, (_, index) => ({
        header: { id: `other-new-${String(index)}`, cwd: join(root, `elsewhere-${String(index)}`), createdAt: 1000 + index },
      })),
      { header: { id: 'session-old-cwd', cwd: real, createdAt: 1 } },
    ];
    const crowdedServer = makeServer({
      sessionPersistence: { list: async () => crowded, open: async () => emptyHandle() },
    }).server;
    const crowdedOut = await crowdedServer.listSessions({ cwd: link, limit: 5 });
    const crowdedIds = crowdedOut.sessions.map((row) => row.sessionId);
    check(
      'a small limit still returns the old session in this cwd among many newer other cwds',
      crowdedIds.length === 1 && crowdedIds[0] === 'session-old-cwd',
      JSON.stringify(crowdedIds),
    );

    // A path that cannot be realpath'd on either side still matches through the
    // lexical fallback (`resolve` strips `./` and the trailing separator).
    const lexicalServer = makeServer({
      sessionPersistence: {
        list: async () => [{ header: { id: 'session-lexical', cwd: '/nonexistent/workspace', createdAt: 1 } }],
        open: async () => emptyHandle(),
      },
    }).server;
    const lexical = await lexicalServer.listSessions({ cwd: '/nonexistent/./workspace/', limit: 5 });
    check(
      'a non-existent cwd still matches through the path.resolve fallback',
      lexical.sessions.some((row) => row.sessionId === 'session-lexical'),
      JSON.stringify(lexical.sessions.map((row) => row.sessionId)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ===== 6. persistence reads carry a signal and dispose late handles ========
// The installed DSH contract: `SessionPersistence.open(id, access, {signal})`
// and `SessionHandle.read(..., {signal})` accept cancellation, but `open` only
// promises to observe it "before backend work starts". A backend may therefore
// still resolve a handle after the bridge's deadline; that handle has no owner
// (`finally` still sees `undefined`) and must be closed by the deadline path.
{
  let summarySignal;
  let releaseSummary;
  const closes = [];
  const persistence = {
    list: async () => [{ header: { id: 'late-1', cwd: '/workspace', createdAt: 1 } }],
    open: (_id, _access, options) => {
      summarySignal = options?.signal;
      return new Promise((resolve) => {
        releaseSummary = () => resolve({
          read: async () => ({ events: [] }),
          close: async () => { closes.push('late-1'); },
        });
      });
    },
  };
  const { server } = makeServer({ sessionPersistence: persistence });
  const listing = await withShortTimers(() => server.listSessions({ limit: 1 }));
  check(
    'a summary open past its deadline still lists the session (row without summary)',
    listing.available === true && listing.sessions.length === 1,
    JSON.stringify(listing.sessions),
  );
  check(
    'summary open passes an AbortSignal to DSH',
    summarySignal instanceof AbortSignal,
    String(summarySignal),
  );
  releaseSummary();
  await new Promise((resolve) => setImmediate(resolve));
  check(
    'a summary handle that resolves after its deadline is closed',
    closes.length === 1,
    JSON.stringify(closes),
  );
}

{
  let historySignal;
  let readSignal;
  let releaseHistory;
  const closes = [];
  const persistence = {
    open: (_id, _access, options) => {
      historySignal = options?.signal;
      return new Promise((resolve) => {
        releaseHistory = () => resolve({
          inheritedEventCount: 0,
          read: async (_offset, _length, readOptions) => {
            readSignal = readOptions?.signal;
            return { events: [] };
          },
          close: async () => { closes.push('late-2'); },
        });
      });
    },
  };
  const { server } = makeServer({ sessionPersistence: persistence });
  const stalled = await withShortTimers(() => server.history({ sessionId: 'late-2' }));
  check(
    'a stalled history open is a loud unavailable, never a blank success',
    stalled.available === false && /timed out opening session history/.test(stalled.error?.message ?? ''),
    JSON.stringify(stalled),
  );
  check('history open passes an AbortSignal to DSH', historySignal instanceof AbortSignal, String(historySignal));
  releaseHistory();
  await new Promise((resolve) => setImmediate(resolve));
  check(
    'a history handle that resolves after its deadline is closed',
    closes.length === 1,
    JSON.stringify(closes),
  );

  const okPersistence = {
    open: async (_id, _access, options) => ({
      inheritedEventCount: 0,
      read: async (_offset, _length, readOptions) => {
        readSignal = readOptions?.signal;
        return { events: [] };
      },
      close: async () => {},
    }),
  };
  const okServer = makeServer({ sessionPersistence: okPersistence }).server;
  const ok = await okServer.history({ sessionId: 'ok-1' });
  check(
    'history read passes an AbortSignal to the handle',
    ok.available === true && readSignal instanceof AbortSignal,
    String(readSignal),
  );
}

// ===== 6b. live history reads the in-memory snapshot, not the log ==========
// A session that is still live owns its log writer. Opening the same file
// read-only through persistence can stall for the full 15s deadline on DSH
// 0.2.2, which is what Paseo reports as "timed out reading session history"
// when a running conversation is reopened. The live session's own snapshot is
// the race-free source; persistence is only the fallback for non-live sessions
// and for a snapshot that throws.
{
  const liveEvents = [
    { type: 'user/message', seq: 7, time: 1, data: { role: 'user', content: [] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 8, time: 2, data: { role: 'assistant', content: [] }, surfaceOp: 'append' },
  ];
  let openCalls = 0;
  const sessions = {
    get: (id) => (id === 'live-history'
      ? { snapshotEvents: () => liveEvents, inheritedEventCount: 3 }
      : undefined),
  };
  const persistence = {
    open: async () => {
      openCalls += 1;
      throw new Error('persistence must not be opened for a live session');
    },
  };
  const { server } = makeServer({ sessions, sessionPersistence: persistence });
  const out = await server.history({ sessionId: 'live-history' });
  check(
    'live history uses the in-memory snapshot and never opens persistence',
    openCalls === 0
      && out.available === true
      && out.inheritedEventCount === 3
      && out.events.length === 2
      && out.events[0].seq === 7
      && out.events[1].seq === 8,
    JSON.stringify({ openCalls, out }),
  );
}

{
  // A live snapshot can contain a rewind seam exactly like a persisted log:
  // `visibleEvents` must fold it before replay, or reopening a live session
  // would resurrect the rows the rewind removed even though persistence was
  // never consulted.
  const liveEvents = [
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'KEPT-USER' }] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'KEPT-ANSWER' }] } } },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'WITHDRAWN-USER' }] } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'a4', role: 'assistant', content: [{ type: 'text', text: 'WITHDRAWN-ANSWER' }] } } },
    {
      seq: 5,
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 },
      sourceEventSeqs: [3, 4],
      data: { id: 'mark5', role: 'user', content: [], source: { kind: 'paseo-rewind' } },
    },
  ];
  const sessions = { get: () => ({ snapshotEvents: () => liveEvents, inheritedEventCount: 0 }) };
  const { server } = makeServer({ sessions });
  const out = await server.history({ sessionId: 'live-rewind' });
  const seqs = out.events.map((event) => event.seq);
  const body = JSON.stringify(out.events);
  check(
    'a live snapshot folds a paseo-rewind replace before replay',
    out.available === true
      && seqs.includes(1)
      && seqs.includes(2)
      && seqs.includes(3) === false
      && seqs.includes(4) === false
      && body.includes('KEPT-USER')
      && body.includes('KEPT-ANSWER')
      && body.includes('WITHDRAWN') === false,
    JSON.stringify({ seqs, events: out.events }),
  );
}

{
  let openCalls = 0;
  const sessions = {
    get: () => ({
      inheritedEventCount: 0,
      snapshotEvents: () => {
        throw new Error('injected snapshot failure');
      },
    }),
  };
  const persistence = {
    open: async () => {
      openCalls += 1;
      return {
        inheritedEventCount: 0,
        read: async () => ({
          events: [{ type: 'user/message', seq: 1, data: { role: 'user', content: [] }, surfaceOp: 'append' }],
        }),
        close: async () => {},
      };
    },
  };
  const { server } = makeServer({ sessions, sessionPersistence: persistence });
  const out = await server.history({ sessionId: 'broken-live' });
  check(
    'a live snapshot failure falls back to the persistence read',
    openCalls === 1 && out.available === true && out.events.length === 1,
    JSON.stringify({ openCalls, out }),
  );
}

{
  let openCalls = 0;
  const sessions = { get: () => undefined };
  const persistence = {
    open: async () => {
      openCalls += 1;
      return { inheritedEventCount: 0, read: async () => ({ events: [] }), close: async () => {} };
    },
  };
  const { server } = makeServer({ sessions, sessionPersistence: persistence });
  const out = await server.history({ sessionId: 'not-live' });
  check(
    'a non-live session still reads through persistence',
    openCalls === 1 && out.available === true && out.events.length === 0,
    JSON.stringify({ openCalls, out }),
  );
}

// ===== 7. queued plan intents are applied in both directions ==============
{
  const planCalls = [];
  const planMode = {
    get: () => ({ active: false }),
    set: (agent, active) => {
      planCalls.push({ id: agent.id, active });
      return 'committed';
    },
  };
  const { server } = makeServer({ planMode }, { stubCreate: false });
  const createdAgents = [];
  server.ctx.agents = {
    create: async (options) => {
      const agent = { id: `agent-${String(options.sessionId)}`, session: { id: options.sessionId } };
      createdAgents.push(agent);
      return { agent };
    },
    get: (id) => createdAgents.find((agent) => agent.id === id),
  };

  server.pendingPlanMode.set('plan-off-1', false);
  await server.createSession('plan-off-1');
  check(
    'a queued plan=false intent is applied when its agent is created',
    planCalls.length === 1 && planCalls[0].active === false,
    JSON.stringify(planCalls),
  );
  check(
    'a queued plan=false intent is consumed after application',
    server.pendingPlanMode.has('plan-off-1') === false,
  );

  const before = planCalls.length;
  server.pendingPlanMode.set('plan-on-1', true);
  await server.createSession('plan-on-1');
  check(
    'a queued plan=true intent is still applied',
    planCalls.length === before + 1 && planCalls.at(-1).active === true,
    JSON.stringify(planCalls.slice(before)),
  );

  // The intent is per session: a second session created in the same process
  // must not inherit it.
  await server.createSession('plan-neutral-1');
  check(
    "one session's queued plan intent does not leak into another session",
    planCalls.length === before + 1,
    JSON.stringify(planCalls.slice(before)),
  );
}

{
  const disposed = [];
  const { server } = makeServer({}, { stubCreate: false });
  const agent = { id: 'agent-plan-no-service', session: { id: 'plan-no-service' } };
  server.ctx.agents = {
    create: async () => ({ agent, dispose: async () => { disposed.push('agent'); } }),
    get: () => agent,
  };
  server.pendingPlanMode.set('plan-no-service', false);
  let failure;
  try {
    await server.createSession('plan-no-service');
  } catch (error) {
    failure = error;
  }
  check(
    'a queued plan intent with no plan service fails the creation loudly',
    failure instanceof Error && /plan mode is not mounted/.test(failure.message),
    failure instanceof Error ? failure.message : String(failure),
  );
  check(
    'a queued plan intent with no plan service disposes the agent it created',
    disposed.length === 1,
    JSON.stringify(disposed),
  );
  check(
    'a queued plan intent with no plan service stays queued',
    server.pendingPlanMode.get('plan-no-service') === false,
    String(server.pendingPlanMode.get('plan-no-service')),
  );
}

{
  const disposed = [];
  const planMode = {
    get: () => ({ active: true }),
    set: () => {
      throw new Error('plan projection unavailable');
    },
  };
  const { server } = makeServer({ planMode }, { stubCreate: false });
  const agent = { id: 'agent-plan-fail', session: { id: 'plan-fail' } };
  server.ctx.agents = {
    create: async () => ({ agent, dispose: async () => { disposed.push('agent'); } }),
    get: () => agent,
  };
  server.pendingPlanMode.set('plan-fail', false);
  let failure;
  try {
    await server.createSession('plan-fail');
  } catch (error) {
    failure = error;
  }
  check(
    'a failing queued plan application fails the creation loudly',
    failure instanceof Error && /plan projection unavailable/.test(failure.message),
    failure instanceof Error ? failure.message : String(failure),
  );
  check(
    'a failed plan application publishes no ready record',
    server.sessions.has('plan-fail') === false && server.controls.has('plan-fail') === false,
    JSON.stringify([...server.sessions.keys()]),
  );
  check(
    'a failed plan application disposes the agent it created',
    disposed.length === 1,
    JSON.stringify(disposed),
  );
  check(
    'a failed plan application keeps the intent queued for the retry',
    server.pendingPlanMode.get('plan-fail') === false,
    String(server.pendingPlanMode.get('plan-fail')),
  );
}

// ===== 8. a stop during a cold session's first prompt stops the turn ======
{
  const calls = [];
  const coldAgent = {
    id: 'agent-cold-1',
    session: { id: 'cold-1' },
    status: 'idle',
    followup(message) { calls.push(`followup:${String(message.id)}`); },
    steer() { calls.push('steer'); },
    cancel(cause) { calls.push(`cancel:${String(cause?.kind)}`); },
  };
  const agents = new Map([[coldAgent.id, coldAgent]]);
  const { server } = makeServer({}, { stubCreate: false });
  server.ctx.agents = { get: (id) => agents.get(id) };
  let releaseCreation;
  server.createSession = () => new Promise((resolve) => {
    releaseCreation = () => resolve({ handle: { agent: coldAgent }, control: { dispose() {} } });
  });
  server.initializedSessions.add('cold-1');

  const prompting = server.prompt({
    sessionId: 'cold-1',
    contentBlocks: [{ type: 'text', text: 'hello' }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  check(
    'the cold-session prompt reached the in-flight agent creation',
    typeof releaseCreation === 'function',
  );

  let cancelError;
  let cancelResult;
  try {
    cancelResult = await server.cancel({ sessionId: 'cold-1' });
  } catch (error) {
    cancelError = error;
  }
  check(
    "cancel during a cold session's agent creation is accepted (not unknown-session)",
    cancelError === undefined && cancelResult?.canceled === true,
    cancelError instanceof Error ? `threw: ${cancelError.message}` : JSON.stringify(cancelResult),
  );
  check(
    'nothing is delivered before the agent exists',
    calls.length === 0,
    JSON.stringify(calls),
  );

  releaseCreation();
  await prompting;
  check(
    'the queued stop cancels the turn after the followup that opens it',
    calls.length === 2 && calls[0].startsWith('followup:') && calls[1] === 'cancel:user',
    JSON.stringify(calls),
  );

  let unknownError;
  try {
    await server.cancel({ sessionId: 'never-seen' });
  } catch (error) {
    unknownError = error;
  }
  check(
    'a cancel with neither a live agent nor an in-flight prompt still fails loudly',
    unknownError instanceof Error && /unknown or not-yet-created/.test(unknownError.message),
    unknownError instanceof Error ? unknownError.message : String(unknownError),
  );

  const liveCalls = [];
  const liveAgent = {
    id: 'agent-live-1',
    session: { id: 'live-1' },
    status: 'running',
    followup() {},
    steer() {},
    cancel(cause) { liveCalls.push(`cancel:${String(cause?.kind)}`); },
  };
  agents.set(liveAgent.id, liveAgent);
  server.sessions.set('live-1', { handle: { agent: liveAgent } });
  await server.cancel({ sessionId: 'live-1' });
  check(
    'a cancel on a live session reaches the agent immediately',
    liveCalls.length === 1 && liveCalls[0] === 'cancel:user',
    JSON.stringify(liveCalls),
  );
}

// ===== 8. an adopted child's live frames must reach Paseo ================
// A plugin reload starts a fresh bridge process while DSH's durable registry
// still holds children created by the previous one. Those "adopted" children
// never re-emit the two live facts the label hold waits for (the child's own
// `subagent/descriptor` and the parent's `subagent/catalog` are stored log
// events), so the pre-fix bridge parked every frame until CHILD_BUFFER_CAP —
// measured on a reload: a pre-existing teammate's reused turn stayed
// `completed` for Paseo throughout. The durable catalog is where the plugin
// already learns the tree, so reading it must also arm live forwarding.
{
  const adoptedRows = [
    { kind: 'child', id: 'adopted-child', parentId: 'adopted-root', label: 'Adopted', mode: 'continuable' },
  ];
  const { server, handlers, frames } = makeServer({
    subagents: { listDescendants: async () => adoptedRows },
  });
  const childSession = {
    id: 'adopted-child',
    header: { origin: 'subagent', parentSession: 'adopted-root', cwd: '/tmp' },
  };
  // The old drop shape: before the durable identity is read the frame is held.
  handlers.get('agent/status')({ agent: { session: childSession }, status: 'running' });
  check(
    'an adopted child frame is parked before its durable identity is read (the old drop shape)',
    frames.length === 0,
    JSON.stringify(frames.map((frame) => frame.method)),
  );

  const listed = await server.subagents({ sessionId: 'adopted-root' });
  const openedFrames = frames.filter((frame) => frame.method === 'session.child-opened');
  check(
    'reading the durable catalog registers the adopted child and releases its parked frames',
    listed.available === true &&
      listed.subagents.length === 1 &&
      openedFrames.length === 1 &&
      openedFrames[0].params.sessionId === 'adopted-child' &&
      openedFrames[0].params.parentSessionId === 'adopted-root' &&
      openedFrames[0].params.label === 'Adopted' &&
      frames.some((frame) => frame.method === 'session.status' &&
        frame.params.sessionId === 'adopted-child' && frame.params.status === 'running'),
    JSON.stringify(frames.map((frame) => `${frame.method}:${String(frame.params?.sessionId ?? '')}`)),
  );

  frames.length = 0;
  handlers.get('session/event')(childSession, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  check(
    "an adopted child's live turn/start is forwarded (and announced only once)",
    frames.some((frame) => frame.method === 'session.event' &&
      frame.params.sessionId === 'adopted-child' && frame.params.event?.type === 'turn/start') &&
      !frames.some((frame) => frame.method === 'session.child-opened'),
    JSON.stringify(frames.map((frame) => `${frame.method}:${String(frame.params?.event?.type ?? '')}`)),
  );

  // Re-reading the catalog must not re-announce the child (it is already open),
  // and a child the catalog never listed keeps the bounded-hold fallback.
  frames.length = 0;
  await server.subagents({ sessionId: 'adopted-root' });
  check(
    'a second catalog read registers nothing twice and announces nothing twice',
    frames.length === 0,
    JSON.stringify(frames.map((frame) => frame.method)),
  );
  check(
    'the catalog registration is idempotent in the children table',
    server.children.has('adopted-child') && server.children.get('adopted-child').opened === true,
  );
}

// ===== 9. catalog registration is metadata-only and honours archived rows ====
// The registration must only arm forwarding: announcing stays the first live
// frame's job (Paseo can never update a title it was given early), the metadata
// the hold needed is carried across, and an archived child must not be re-armed
// through the listing (Paseo drops what the provider stops reporting, so an
// announcement would resurrect a row the user archived).
{
  const rows = [
    { kind: 'child', id: 'quiet-child', parentId: 'quiet-root', label: 'Quiet C', mode: 'continuable' },
    { kind: 'child', id: 'quiet-grand', parentId: 'quiet-child', label: 'Quiet G', mode: 'one-shot' },
  ];
  const { server, frames } = makeServer({ subagents: { listDescendants: async () => rows } });
  await server.subagents({ sessionId: 'quiet-root' });
  const quiet = server.children.get('quiet-child');
  const grand = server.children.get('quiet-grand');
  check(
    'catalog registration alone never announces a child (opened stays false)',
    frames.length === 0 && quiet?.opened === false && grand?.opened === false,
    JSON.stringify({ frames: frames.length, quietOpened: quiet?.opened, grandOpened: grand?.opened }),
  );
  check(
    'catalog registration carries label/mode and resolves cwd down the parent chain',
    quiet?.label === 'Quiet C' && quiet?.mode === 'continuable' && quiet?.parentId === 'quiet-root' &&
      grand?.label === 'Quiet G' && grand?.mode === 'one-shot' && grand?.parentId === 'quiet-child' &&
      // A child of a session the bridge does not own falls back to the server
      // directory; a nested child inherits the directory its parent entry got.
      quiet?.cwd === process.cwd() && grand?.cwd === quiet?.cwd,
    JSON.stringify({ quiet: quiet?.cwd, grand: grand?.cwd, serverCwd: process.cwd() }),
  );
}
{
  const rows = [
    { kind: 'child', id: 'archived-adopted', parentId: 'adopted-root', label: 'Archived A' },
    { kind: 'child', id: 'kept-adopted', parentId: 'adopted-root', label: 'Kept K' },
  ];
  const { server, handlers, frames } = makeServer({
    subagents: { listDescendants: async () => rows },
    workspaceRegistry: { archivedSessionIds: ['archived-adopted'] },
    sessionPersistence: { list: async () => [] },
  });
  await server.subagents({ sessionId: 'adopted-root' });
  check(
    'the catalog registration loop skips archived children',
    server.children.has('archived-adopted') === false &&
      server.children.get('kept-adopted')?.label === 'Kept K',
    JSON.stringify([...server.children.keys()]),
  );
  // Even if that child's own session emits a frame (registered by its header),
  // a later catalog read must not fill the label and release it: archived stays
  // archived.
  const archivedSession = {
    id: 'archived-adopted',
    header: { origin: 'subagent', parentSession: 'adopted-root', cwd: '/tmp' },
  };
  handlers.get('agent/status')({ agent: { session: archivedSession }, status: 'running' });
  await server.subagents({ sessionId: 'adopted-root' });
  check(
    'an archived adopted child is not re-armed by a later catalog read (its frames stay held)',
    frames.length === 0,
    JSON.stringify(frames.map((frame) => `${frame.method}:${String(frame.params?.sessionId ?? '')}`)),
  );
}


// ===== 10. a child row is label-only: no identity on the notice ============
// The second line under the task label was reverted on 2026-11-15
// (`docs/FIELD-NOTES.md` 102): the plugin opens every child with `title = label`
// and no `description`, so the bridge must not put `name`/`path` on
// `session.child-opened` at all. `name` stays in the `paseo/subagents` listing
// because the **team roster** consumes it — a different surface from a child
// row — and `path` had no consumer left.
{
  const rows = [
    { kind: 'child', id: 'named-child', parentId: 'named-root', label: 'Named C', mode: 'continuable', name: 'named-c', path: 'named-c' },
    { kind: 'child', id: 'named-grand', parentId: 'named-child', mode: 'one-shot', label: 'Named G', name: 'named-g', path: 'named-c/named-g' },
  ];
  const { server, handlers, frames } = makeServer({ subagents: { listDescendants: async () => rows } });
  const listed = await server.subagents({ sessionId: 'named-root' });
  const namedRow = listed.subagents.find((row) => row.sessionId === 'named-child');
  const namedGrand = listed.subagents.find((row) => row.sessionId === 'named-grand');
  check(
    "the subagent listing keeps DSH's name and path for the team roster",
    namedRow?.name === 'named-c' && namedRow?.path === 'named-c' &&
      namedGrand?.name === 'named-g' && namedGrand?.path === 'named-c/named-g',
    JSON.stringify({ namedRow, namedGrand }),
  );
  // The child was never observed directly: the catalog registration is what
  // learns its label, so its first live frame is released by it.
  handlers.get('agent/status')({
    agent: { session: { id: 'named-child', header: { origin: 'subagent', parentSession: 'named-root', cwd: '/tmp' } } },
    status: 'running',
  });
  const opened = frames.filter((frame) => frame.method === 'session.child-opened');
  check(
    'the child-opened notice carries no name or path: the row is label-only',
    opened.length === 1 && !('name' in opened[0].params) && !('path' in opened[0].params) &&
      opened[0].params.label === 'Named C',
    JSON.stringify(opened.map((frame) => frame.params)),
  );
}

// ===== 11. an unnamed row gains no identity keys ============================
// DSH <= 0.2.2-rc.1 and historical rows carry no `name`; nothing may fill it from
// the `label` (a creation label is a description, not an identity), and the
// notice stays label-only in both cases.
{
  const rows = [
    { kind: 'child', id: 'legacy-child', parentId: 'legacy-root', label: 'Legacy C', mode: 'continuable' },
  ];
  const { server, handlers, frames } = makeServer({ subagents: { listDescendants: async () => rows } });
  const listed = await server.subagents({ sessionId: 'legacy-root' });
  const row = listed.subagents[0];
  handlers.get('agent/status')({
    agent: { session: { id: 'legacy-child', header: { origin: 'subagent', parentSession: 'legacy-root', cwd: '/tmp' } } },
    status: 'running',
  });
  const opened = frames.filter((frame) => frame.method === 'session.child-opened');
  check(
    'an rc.1-shaped row (no name) gains neither key, in the listing or the notice',
    row !== undefined && !('name' in row) && !('path' in row) &&
      opened.length === 1 && !('name' in opened[0].params) && !('path' in opened[0].params) &&
      opened[0].params.label === 'Legacy C',
    JSON.stringify({ row, params: opened[0]?.params }),
  );
}

// ===== 12. a malformed name is ignored, never coerced ======================
// The listing keeps `name` for the team roster, so a cross-version input still
// has to be type-checked: `String(...)` on a broken upstream field would put a
// plausible-looking member name in the roster. Nothing throws, the key is simply
// absent (the roster falls back to the session id), and the child still opens on
// its label.
{
  const rows = [
    {
      kind: 'child', id: 'bad-identity', parentId: 'bad-root', label: 'Bad B', mode: 'continuable',
      name: 42, path: { segments: ['x'] },
    },
  ];
  const { server, handlers, frames } = makeServer({ subagents: { listDescendants: async () => rows } });
  const listed = await server.subagents({ sessionId: 'bad-root' });
  handlers.get('agent/status')({
    agent: { session: { id: 'bad-identity', header: { origin: 'subagent', parentSession: 'bad-root', cwd: '/tmp' } } },
    status: 'running',
  });
  const row = listed.subagents[0];
  const opened = frames.filter((frame) => frame.method === 'session.child-opened');
  check(
    'a non-string name/path is ignored, never coerced into the listing or the notice',
    row !== undefined && !('name' in row) && !('path' in row) &&
      opened.length === 1 && !('name' in opened[0].params) && !('path' in opened[0].params),
    JSON.stringify({ row, params: opened[0]?.params }),
  );
  check(
    'and the child still opens on its label (a bad identity never costs the row)',
    opened.length === 1 && opened[0].params.label === 'Bad B',
    JSON.stringify(opened.map((frame) => frame.params)),
  );
}


// ===== 13. the parent catalog fact still reaches the plugin unchanged =======
// The bridge's own child registry consumes it for the label/mode of a child it
// never observed live, and it rides the ordinary `session.event` channel.
// Nothing in this layer waits for it any more: the name wait was deleted with
// the second line on 2026-11-15.
{
  const { handlers, frames } = makeServer({ subagents: { listDescendants: async () => [] } });
  handlers.get('session/event')({ id: 'catalog-parent' }, {
    type: 'subagent/catalog',
    seq: 1,
    data: { version: 3, childId: 'catalog-child', childCreatedAt: 1, mode: 'continuable', label: 'Catalog C', name: 'catalog-name' },
  });
  const forwarded = frames.find(
    (frame) => frame.method === 'session.event' && frame.params.sessionId === 'catalog-parent' &&
      frame.params.event?.type === 'subagent/catalog',
  );
  check(
    'the parent catalog fact is forwarded unchanged as an ordinary session event',
    forwarded?.params?.event?.data?.name === 'catalog-name',
    JSON.stringify(forwarded?.params ?? null),
  );
}

console.log("bridge server: a job_output row takes its own background task's title\n");
{
  const { server, handlers, frames } = makeServer();
  const execute = (name, callId, command, description) =>
    server.rememberToolDescription({
      name,
      agent: { session: { id: 's1' } },
      callId,
      arguments: { command, description },
    });
  const register = (jobId, callId) =>
    handlers.get('session/event')(
      { id: 's1' },
      { type: 'job/registered', data: { jobId, kind: 'bash', label: 'npm run build', toolCall: { callId } } },
    );

  // P2-3: the join is by call id, never by the command text. Two runs of the
  // same command are two different jobs with two different descriptions, and the
  // old `label -> last description` table would title the first with the second.
  execute('bash', 'call-a', 'npm run build', '构建 A（旧）');
  execute('bash', 'call-b', 'npm run build', '构建 B（新）');
  register('bash-a', 'call-a');
  register('bash-b', 'call-b');
  check(
    'two jobs running the same command keep their own titles',
    server.jobDescriptionFor('s1', 'bash-a') === '构建 A（旧）'
      && server.jobDescriptionFor('s1', 'bash-b') === '构建 B（新）',
    JSON.stringify([server.jobDescriptionFor('s1', 'bash-a'), server.jobDescriptionFor('s1', 'bash-b')]),
  );
  check(
    "the jobs pill's own table still answers by command (its behaviour is unchanged)",
    server.toolDescriptionFor('s1', 'npm run build') === '构建 B（新）',
    String(server.toolDescriptionFor('s1', 'npm run build')),
  );

  // P3-1: win32 composes `pwsh` and no `bash`, so the capture is not bash-only.
  execute('pwsh', 'call-w', 'Get-ChildItem', '列出目录');
  register('bash-w', 'call-w');
  check(
    'a pwsh job also keeps its description',
    server.jobDescriptionFor('s1', 'bash-w') === '列出目录',
    String(server.jobDescriptionFor('s1', 'bash-w')),
  );

  // P2-3 ordering: the registration can arrive before the execution's
  // description is known (and a replayed log has the registration but never the
  // execute hook). The lookup is lazy, so a late description still lands.
  handlers.get('session/event')(
    { id: 's1' },
    { type: 'job/registered', data: { jobId: 'bash-late', kind: 'bash', label: 'x', toolCall: { callId: 'call-late' } } },
  );
  check(
    'a job registered before its description is no title yet',
    server.jobDescriptionFor('s1', 'bash-late') === undefined,
    String(server.jobDescriptionFor('s1', 'bash-late')),
  );
  execute('bash', 'call-late', 'x', '晚到的描述');
  check(
    '...and resolves once the description is captured',
    server.jobDescriptionFor('s1', 'bash-late') === '晚到的描述',
    String(server.jobDescriptionFor('s1', 'bash-late')),
  );

  // A registration without a call id cannot be joined precisely; falling back to
  // the label is exactly the cross-wiring P2-3 removed.
  handlers.get('session/event')(
    { id: 's1' },
    { type: 'job/registered', data: { jobId: 'bash-nocall', kind: 'bash', label: 'npm run build' } },
  );
  check(
    'a registration with no call id gets no title (never the label fallback)',
    server.jobDescriptionFor('s1', 'bash-nocall') === undefined,
    String(server.jobDescriptionFor('s1', 'bash-nocall')),
  );
  check('an unknown job id has no title', server.jobDescriptionFor('s1', 'bash-nope') === undefined);
  check(
    'a blank description is no title, and keeps out of the command table',
    (() => {
      execute('bash', 'call-blank', 'npm ci', '   ');
      return server.toolDescriptionFor('s1', 'npm ci') === undefined;
    })(),
  );

  // Live forwarding: the event, not the plugin, has to carry the title.
  const live = { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'job_output', arguments: { job_id: 'bash-a' } } };
  handlers.get('session/event')({ id: 's1' }, live);
  const forwarded = frames.at(-1);
  check(
    'the forwarded job_output event carries the title',
    forwarded?.params?.event?.data?.jobTitle === '构建 A（旧）',
    JSON.stringify(forwarded?.params?.event?.data),
  );
  check(
    '...the type and call survive the stamp',
    forwarded?.params?.event?.type === 'tool/call' && forwarded?.params?.event?.data?.callId === 'c1',
    JSON.stringify(forwarded?.params?.event),
  );
  check(
    'the source event is not mutated',
    live.data.jobTitle === undefined && Object.keys(live.data).length === 3,
    JSON.stringify(live.data),
  );

  // An event whose arguments arrived as a JSON string (a replayed or imported
  // log) resolves the same way; malformed JSON is "no id", never a throw.
  handlers.get('session/event')({ id: 's1' }, {
    type: 'tool/call',
    data: { callId: 'c2', name: 'job_output', arguments: '{"job_id":"bash-b"}' },
  });
  check(
    'string-form arguments resolve too',
    frames.at(-1)?.params?.event?.data?.jobTitle === '构建 B（新）',
    JSON.stringify(frames.at(-1)?.params?.event?.data),
  );
  handlers.get('session/event')({ id: 's1' }, {
    type: 'tool/call',
    data: { callId: 'c3', name: 'job_output', arguments: '{not json' },
  });
  check(
    'malformed arguments are forwarded untouched',
    frames.at(-1)?.params?.event?.data?.jobTitle === undefined
      && frames.at(-1)?.params?.event?.data?.arguments === '{not json',
    JSON.stringify(frames.at(-1)?.params?.event?.data),
  );

  // Only the read row is stamped: every other tool keeps its own shape.
  handlers.get('session/event')({ id: 's1' }, {
    type: 'tool/call',
    data: { callId: 'c4', name: 'bash', arguments: { command: 'npm run build', description: '构建 A（旧）' } },
  });
  check(
    'a bash row is not stamped',
    frames.at(-1)?.params?.event?.data?.jobTitle === undefined,
    JSON.stringify(frames.at(-1)?.params?.event?.data),
  );

  // A held child's events are stamped on the way out (the flush path), not on
  // the way in.
  frames.length = 0;
  // Held by session id: the handler that decides "hold or forward" looks up
  // this table with the event's own session id.
  server.children.set('s1', { opened: false, buffered: [], parentId: 'root-1' });
  handlers.get('session/event')({ id: 's1' }, {
    type: 'tool/call',
    data: { callId: 'c5', name: 'job_output', arguments: { job_id: 'bash-b' } },
  });
  check('a held child frame is not forwarded yet', frames.length === 0, JSON.stringify(frames.map((f) => f.method)));
  server.openChild('s1', server.children.get('s1'));
  const flushed = frames.find((frame) => frame.method === 'session.event');
  check(
    "the held child's flushed frame carries the title",
    flushed?.params?.event?.data?.jobTitle === '构建 B（新）',
    JSON.stringify(flushed?.params?.event?.data),
  );
}
{
  // P3-2: a broken lookup is reported once, and the event still reaches Paseo.
  const { server } = makeServer();
  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  let first;
  let second;
  try {
    const evil = () => ({
      get type() {
        throw new Error('broken event');
      },
      data: {},
    });
    first = server.withJobTitle('s1', evil());
    second = server.withJobTitle('s1', evil());
  } finally {
    process.stderr.write = original;
  }
  check(
    'a throwing event is returned untouched',
    first !== undefined && typeof first === 'object' && second !== undefined,
    JSON.stringify([typeof first, typeof second]),
  );
  // Order-independent: an earlier block may already have latched this reason,
  // so the claim is "two calls add at most one line", never "exactly one line".
  // A per-event reporter would add two here.
  check(
    'the lookup failure is latched, not one line per event',
    lines.filter((line) => line.includes('job title')).length <= 1,
    JSON.stringify(lines),
  );
}
{
  // P2-2: the replay path is the one the phone uses after reopening a session.
  const history = (server) => server.history({ sessionId: 's1' });
  const jobEvents = [
    { type: 'job/registered', seq: 1, data: { jobId: 'bash-r', kind: 'bash', label: 'npm run build', toolCall: { callId: 'call-r' } } },
    { type: 'tool/call', seq: 2, data: { callId: 'cr', name: 'job_output', arguments: { job_id: 'bash-r' } } },
  ];
  const persistence = {
    open: async () => ({
      inheritedEventCount: 0,
      read: async () => ({ events: jobEvents }),
      close: async () => {},
    }),
  };

  // Same process: the execute hook ran while the job was live, so the table has
  // the join and the replay frame keeps the title.
  const warm = makeServer({ sessionPersistence: persistence });
  warm.server.rememberToolDescription({
    name: 'bash',
    agent: { session: { id: 's1' } },
    callId: 'call-r',
    arguments: { command: 'npm run build', description: '查看构建是否已开跑' },
  });
  warm.handlers.get('session/event')(
    { id: 's1' },
    { type: 'job/registered', data: { jobId: 'bash-r', kind: 'bash', label: 'npm run build', toolCall: { callId: 'call-r' } } },
  );
  const warmHistory = await history(warm.server);
  const warmFrame = warmHistory.events.find((event) => event.type === 'tool/call' && event.data?.callId === 'cr');
  check(
    'a warm replay stamps the title on the job_output frame',
    warmFrame?.data?.jobTitle === '查看构建是否已开跑',
    JSON.stringify(warmFrame?.data),
  );

  // A fresh process has no execute hook and no capture table; the log's own
  // `job/registered` is not enough to name the job, so the id stays honest.
  const cold = makeServer({ sessionPersistence: persistence });
  const coldHistory = await history(cold.server);
  const coldFrame = coldHistory.events.find((event) => event.type === 'tool/call' && event.data?.callId === 'cr');
  check(
    'a cold replay keeps the bare id instead of inventing a title',
    coldFrame !== undefined && coldFrame.data?.jobTitle === undefined,
    JSON.stringify(coldFrame?.data),
  );
  check(
    'the replay keeps the surface events (a log-only job/registered stays out)',
    coldHistory.events.filter((event) => event.type === 'tool/call').length === 1
      && coldHistory.events.every((event) => event.type !== 'job/registered'),
    JSON.stringify(coldHistory.events.map((event) => event.type)),
  );
}

console.log("bridge server: the job title tables survive a refresh (close -> reopen)\n");
{
  const { server, handlers } = makeServer();
  server.initializedSessions.add('s1');
  server.rememberToolDescription({
    name: 'bash',
    agent: { session: { id: 's1' } },
    callId: 'call-refresh',
    arguments: { command: 'npm run build', description: '构建标题' },
  });
  handlers.get('session/event')(
    { id: 's1' },
    { type: 'job/registered', data: { jobId: 'bash-r1', toolCall: { callId: 'call-refresh' } } },
  );
  const before = server.jobDescriptionFor('s1', 'bash-r1');
  await server.closeSession({ sessionId: 's1' });
  const after = server.jobDescriptionFor('s1', 'bash-r1');
  // P2: Paseo's refresh is close-then-reopen in the same bridge process. The
  // replay that follows reads `history()`, so deleting these tables on close
  // guaranteed every refreshed conversation fell back to the bare id.
  check(
    'a close keeps the join tables for the reopen',
    before === '构建标题' && after === '构建标题',
    JSON.stringify({ before, after }),
  );
  check(
    'the pill table still drops on close (its behaviour is unchanged)',
    server.toolDescriptionFor('s1', 'npm run build') === undefined,
    String(server.toolDescriptionFor('s1', 'npm run build')),
  );
}
{
  // Eviction must not drop a call a live job still points at: the old
  // "count every call, drop the oldest" rule lost titles on any long session.
  const { server } = makeServer();
  server.rememberToolDescription({
    name: 'bash',
    agent: { session: { id: 'one' } },
    callId: 'call-referenced',
    arguments: { command: 'x', description: '被引用的标题' },
  });
  server.observeJobRegistration({ id: 'one' }, {
    type: 'job/registered',
    data: { jobId: 'job-referenced', toolCall: { callId: 'call-referenced' } },
  });
  for (let i = 0; i < 600; i += 1) {
    server.rememberToolDescription({
      name: 'bash',
      agent: { session: { id: 'one' } },
      callId: `call-${i}`,
      arguments: { command: `cmd ${i}`, description: `标题 ${i}` },
    });
  }
  const calls = server.callDescriptions.get('one');
  check(
    'a call still referenced by a registration survives the cap',
    server.jobDescriptionFor('one', 'job-referenced') === '被引用的标题',
    String(server.jobDescriptionFor('one', 'job-referenced')),
  );
  check(
    'callDescriptions is bounded per session',
    calls !== undefined && calls.size <= 500,
    String(calls?.size),
  );
  for (let i = 0; i < 600; i += 1) {
    server.observeJobRegistration({ id: 'one' }, {
      type: 'job/registered',
      data: { jobId: `job-${i}`, toolCall: { callId: `call-${i}` } },
    });
  }
  const jobs = server.jobRegistrations.get('one');
  check(
    'jobRegistrations is bounded per session too',
    jobs !== undefined && jobs.size <= 500,
    String(jobs?.size),
  );
}

{
  // P3: the capture is not bash-only for the title join, but the composer pill
  // keeps its documented bash-only behaviour (HARNESS).
  const { server } = makeServer();
  server.rememberToolDescription({
    name: 'pwsh',
    agent: { session: { id: 's1' } },
    callId: 'call-pwsh',
    arguments: { command: 'Get-ChildItem', description: '列出目录' },
  });
  check(
    'a pwsh description never reaches the pill table',
    server.toolDescriptionFor('s1', 'Get-ChildItem') === undefined,
    String(server.toolDescriptionFor('s1', 'Get-ChildItem')),
  );
  server.observeJobRegistration({ id: 's1' }, {
    type: 'job/registered',
    data: { jobId: 'bash-pw', toolCall: { callId: 'call-pwsh' } },
  });
  check(
    '...but it still titles its own job row',
    server.jobDescriptionFor('s1', 'bash-pw') === '列出目录',
    String(server.jobDescriptionFor('s1', 'bash-pw')),
  );
}
{
  // The live-snapshot outlet is the other copy of the replay stamp.
  const snapshot = [
    { type: 'tool/call', seq: 2, data: { callId: 'cs', name: 'job_output', arguments: { job_id: 'bash-snap' } } },
  ];
  const { server, handlers } = makeServer({
    sessions: { get: () => ({ id: 's1', inheritedEventCount: 0, snapshotEvents: () => snapshot }) },
  });
  server.rememberToolDescription({
    name: 'bash',
    agent: { session: { id: 's1' } },
    callId: 'call-snap',
    arguments: { command: 'x', description: '快照标题' },
  });
  handlers.get('session/event')(
    { id: 's1' },
    { type: 'job/registered', data: { jobId: 'bash-snap', toolCall: { callId: 'call-snap' } } },
  );
  const live = await server.history({ sessionId: 's1' });
  const liveFrame = live.events.find((event) => event.type === 'tool/call');
  check(
    'the live-snapshot replay outlet stamps the title too',
    liveFrame?.data?.jobTitle === '快照标题',
    JSON.stringify(liveFrame?.data),
  );
}

// ===== 8. the delegated-work join accepts both subagent wait generations ====
{
  // No `agents` service: `settleDelegatedWork` falls back to the subagent wait.
  let treeCalls = 0;
  const tree = makeServer({
    subagents: { waitForTreeWork: async () => { treeCalls += 1; } },
  }).server;
  await tree.settleDelegatedWork({ id: 'root-1' }, ['child-1']);
  check(
    'waitForTreeWork (DSH 0.2.2-rc.2+) joins the delegated work',
    treeCalls === 1,
    String(treeCalls),
  );

  let childrenCalled = false;
  const legacyOnly = makeServer({
    subagents: { waitForChildren: async () => { childrenCalled = true; } },
  }).server;
  const legacyStderr = await captureStderr(() => legacyOnly.settleDelegatedWork({ id: 'root-1' }, ['child-1']));
  check(
    'legacy waitForChildren is not called on 0.3.x-only bridge and logs missing waitForTreeWork',
    !childrenCalled && legacyStderr.lines.some((line) => /no waitForTreeWork/.test(line)),
    JSON.stringify({ childrenCalled, lines: legacyStderr.lines }),
  );

  const neither = makeServer({ subagents: {} }).server;
  const { lines } = await captureStderr(() => neither.settleDelegatedWork({ id: 'root-1' }, ['child-1']));
  check(
    'a subagent service without waitForTreeWork is logged, not silently skipped',
    lines.some((line) => /no waitForTreeWork/.test(line)),
    JSON.stringify(lines),
  );
  // A live `agents` service keeps its identity join; the fallback must not be
  // reached at all (the waits are per withdrawn child, `whenIdle`).
  let fallbackCalls = 0;
  let idleResolved = false;
  const live = makeServer({
    agents: { get: (id) => (id === 'child-1' ? { id, status: 'running', whenIdle: async () => { idleResolved = true; } } : undefined) },
    subagents: { waitForTreeWork: async () => { fallbackCalls += 1; } },
  }).server;
  await live.settleDelegatedWork({ id: 'root-1' }, ['child-1']);
  check(
    'a live agents service still joins by identity, not the tree wait',
    idleResolved && fallbackCalls === 0,
    `idle=${String(idleResolved)} tree=${String(fallbackCalls)}`,
  );
}

// ===== 14. a cached subagent listing never goes stale ====================
// `paseo/subagents` runs on **every** open. It used to answer by materializing
// every stored session header (one `sessionPersistence.list()` — a whole-store
// scan that decodes each log's first frame: 747–837 ms measured on a 2.5k
// session profile) and then by re-reading the entire descendant tree on each
// call (one `observeSession` per node, ~0.3 s per child measured). The cache
// added here removes both, and this block pins the invalidation rules that make
// it safe.
//
// Cache building needs pre-read tokens (`#subagentRows`): the ids a root's last
// listing carried are sampled **before** the tree read and again after it, and
// the entry is written only when both samples agree. The first call for a tree
// therefore only learns its node ids (it cannot prove pre == post for ids it has
// never seen), the **second** call builds the cache, and the **third** call is
// the first one served from it. Blocks below state which call they mean.
//
//   * a repeat call with no catalog change is served from the cache and never
//     touches the store listing;
//   * every way the tree can change misses the cache — a new direct child (the
//     parent log gains a `subagent/catalog` fact), a new grandchild (a child's
//     log does), a live `subagent/catalog` event this process observed, or an
//     external writer's append between the read and the token sample (§15);
//   * the archive state is recomputed on every call and never cached, so
//     archiving a root hides its whole tree even on a cache hit. A cache that
//     answered stale rows would re-announce an archived subagent — the defect
//     this repository already fixed once (`docs/FIELD-NOTES.md`).
//
// The fixture keeps every session cold unless a block supplies a live one, so
// `stat()` is the only header/revision source and the recorded calls are the
// evidence: `list` must stay at 0 (S1) and `descendants` must stop growing once
// the tree is cached (S2).
function makeSubagentTree({ archived = [], live = new Map() } = {}) {
  const calls = { list: 0, descendants: 0, stat: [] };
  const state = {
    rows: [],
    archived: new Set(archived),
    revisions: new Map(),
    headers: new Map(),
  };
  const services = {
    workspaceRegistry: {
      get archivedSessionIds() {
        return state.archived;
      },
    },
    sessions: {
      list: () => [...live.values()],
      get: (id) => live.get(id),
    },
    sessionPersistence: {
      list: async () => {
        calls.list += 1;
        return [];
      },
      stat: async (id) => {
        calls.stat.push(id);
        return {
          header: state.headers.get(id) ?? { id, origin: 'user' },
          revision: state.revisions.get(id) ?? 'rev-1',
        };
      },
    },
    subagents: {
      // Fresh row objects per call: the bridge must not mutate what it cached.
      listDescendants: async () => {
        calls.descendants += 1;
        return state.rows.map((row) => ({ ...row }));
      },
    },
  };
  return { calls, state, services };
}

const childRow = (id, parentId, label) => ({ kind: 'child', id, parentId, label, mode: 'continuable' });

// ---- 14a. no whole-store scan; build on the second call, hit on the third
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  tree.state.revisions.set('child-1', 'child-c1');
  const { server } = makeServer(tree.services);
  const first = await server.subagents({ sessionId: 'root-1' });
  check(
    'subagents() lists no stored session headers at all (the whole-store scan is gone)',
    tree.calls.list === 0,
    `${tree.calls.list} sessionPersistence.list() call(s)`,
  );
  check(
    'the first listing reads the descendant tree once',
    tree.calls.descendants === 1 && first?.subagents?.length === 1,
    `descendants=${tree.calls.descendants}, rows=${first?.subagents?.length}`,
  );
  await server.subagents({ sessionId: 'root-1' });
  check(
    'the first repeat learns the node ids and builds the cache',
    tree.calls.descendants === 2,
    `${tree.calls.descendants} tree read(s) before the cache can exist`,
  );
  const statsBeforeThird = tree.calls.stat.length;
  const third = await server.subagents({ sessionId: 'root-1' });
  check(
    'the third listing with no catalog change is answered from the cache (token reads only)',
    tree.calls.descendants === 2 && tree.calls.stat.length - statsBeforeThird === 2,
    `descendants=${tree.calls.descendants}, token reads=${tree.calls.stat.length - statsBeforeThird}`,
  );
  check(
    'the cached listing answers exactly the same rows',
    JSON.stringify(third.subagents) === JSON.stringify(first.subagents),
    JSON.stringify(third.subagents),
  );
}

// ---- 14b. a new direct child is visible on the very next call ----------
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  const { server } = makeServer(tree.services);
  await server.subagents({ sessionId: 'root-1' });
  // Creating a child appends a `subagent/catalog` fact to the parent's log, so
  // the parent's stored revision moves.
  tree.state.rows.push(childRow('child-2', 'root-1', 'Second'));
  tree.state.revisions.set('root-1', 'root-r2');
  const second = await server.subagents({ sessionId: 'root-1' });
  check(
    'a new direct child invalidates the cache and is reported immediately',
    second?.subagents?.length === 2 && tree.calls.descendants === 2,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(second?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ---- 14c. a new grandchild changes only the child's own log ------------
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  tree.state.revisions.set('child-1', 'child-c1');
  const { server } = makeServer(tree.services);
  await server.subagents({ sessionId: 'root-1' });
  tree.state.rows.push(childRow('grand-1', 'child-1', 'Grand'));
  tree.state.revisions.set('child-1', 'child-c2');
  const second = await server.subagents({ sessionId: 'root-1' });
  check(
    'a new grandchild invalidates the cache even when the root log is unchanged',
    second?.subagents?.length === 2 && tree.calls.descendants === 2,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(second?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ---- 14d. archiving a root hides its tree on the cache-hit path --------
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  const { server } = makeServer(tree.services);
  const before = await server.subagents({ sessionId: 'root-1' });
  check(
    'an unarchived listing carries no archived flag',
    before?.subagents?.[0]?.archived === undefined,
    JSON.stringify(before?.subagents),
  );
  await server.subagents({ sessionId: 'root-1' });   // build the cache
  tree.state.archived.add('root-1');
  const archived = await server.subagents({ sessionId: 'root-1' });   // cache hit
  check(
    'archiving the root marks every descendant archived, recomputed on each call',
    archived?.subagents?.every((row) => row.archived === true),
    JSON.stringify(archived?.subagents),
  );
  check(
    'the archive change is answered without re-reading the tree (cache hit)',
    tree.calls.descendants === 2,
    `${tree.calls.descendants} tree read(s)`,
  );
  tree.state.archived.delete('root-1');
  const restored = await server.subagents({ sessionId: 'root-1' });
  check(
    'unarchiving clears the flag on the same cached listing',
    restored?.subagents?.every((row) => row.archived === undefined),
    JSON.stringify(restored?.subagents),
  );
}

// ---- 14e. an archived ancestor above the opened root still wins --------
// The rows carry the subtree's parent edges; the chain **above** the opened
// session is the only thing a durable header is needed for. Opening a subagent
// session directly must still hide it when its own root was archived, and a
// child header that cannot be read must not change that answer: the walk never
// asks the store for a child's header.
{
  const tree = makeSubagentTree({ archived: ['ancestor-1'] });
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.headers.set('root-1', { id: 'root-1', origin: 'subagent', parentSession: 'ancestor-1' });
  const statBelow = tree.services.sessionPersistence.stat;
  tree.services.sessionPersistence.stat = async (id) => {
    if (id === 'child-1') throw new Error('child header unreadable');
    return statBelow(id);
  };
  const { server } = makeServer(tree.services);
  const { value, lines } = await captureStderr(() => server.subagents({ sessionId: 'root-1' }));
  check(
    'a root under an archived ancestor still hides its children',
    value?.subagents?.length === 1 && value.subagents[0]?.archived === true,
    JSON.stringify(value?.subagents),
  );
  check(
    'the lineage walk needed the opened root only (an unreadable child header changed nothing)',
    value?.subagents?.[0]?.archived === true && lines.length === 0,
    `${lines.length} line(s): ${JSON.stringify(lines)}`,
  );
}

// ---- 14f. a live catalog fact invalidates the cache --------------------
// A child created while this process serves the parent is announced by a
// `subagent/catalog` event, not by a stored-revision change (the parent's log is
// live in memory). The bridge must invalidate on that event too, or a running
// teammate's own child would never appear on the next reopen. The event makes the
// re-read carry a *new* node id, so that read cannot cache either (no pre-token
// for the new id): the cache is built by the third call and hit by the fourth.
{
  const liveSession = { id: 'root-1', header: { id: 'root-1', origin: 'user' } };
  const live = new Map([['root-1', liveSession]]);
  const tree = makeSubagentTree({ live });
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  const { server, handlers } = makeServer(tree.services);
  await server.subagents({ sessionId: 'root-1' });
  check(
    'a live session is validated by catalog generation, not a stored revision',
    tree.calls.stat.includes('root-1') === false,
    JSON.stringify(tree.calls.stat),
  );
  tree.state.rows.push(childRow('child-2', 'root-1', 'Second'));
  handlers.get('session/event')(liveSession, { type: 'subagent/catalog', data: { childId: 'child-2' } });
  const afterEvent = await server.subagents({ sessionId: 'root-1' });
  check(
    'a live subagent/catalog event invalidates the cached listing',
    afterEvent?.subagents?.length === 2 && tree.calls.descendants === 2,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(afterEvent?.subagents?.map((row) => row.sessionId))}`,
  );
  await server.subagents({ sessionId: 'root-1' });
  check(
    'with no further catalog change the re-read tree is cached on the third call',
    tree.calls.descendants === 3,
    `descendants=${tree.calls.descendants}`,
  );
  const settled = await server.subagents({ sessionId: 'root-1' });
  check(
    'the fourth call is served from the cache',
    settled?.subagents?.length === 2 && tree.calls.descendants === 3,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(settled?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ---- 14g. a catalog fact during the token sample must not pin old rows ----
// A catalog fact that lands while the tokens are being sampled (after the tree
// read) makes the pair `(rows, tokens)` describe two shapes: the live parent's
// token carries the already-bumped generation while the rows are the pre-event
// tree. Two mechanisms catch it (the second one only where a cache entry was
// already valid): the in-process event guards, and the pre/post token samples in
// `#subagentRows`. The fixture parks the first cold sample taken **after a tree
// read** — on the build path that is a post-read sample on every implementation
// — and makes `child-1` live.
{
  const liveSession = { id: 'child-1', header: { id: 'child-1', origin: 'subagent', parentSession: 'root-1' } };
  const live = new Map([['child-1', liveSession]]);
  const tree = makeSubagentTree({ live });
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  const { server, handlers } = makeServer(tree.services);
  // Warm-up: learn the tree (and, on an implementation that caches on the first
  // call, establish the entry the event could pin).
  const warm = await server.subagents({ sessionId: 'root-1' });
  check('14g setup: the warm-up call answers the tree', warm?.subagents?.length === 1, JSON.stringify(warm?.subagents));
  // Move the root's revision so the next call must take a build/miss path.
  tree.state.revisions.set('root-1', 'root-r2');
  let entered;
  let release;
  const statEntered = new Promise((resolve) => { entered = resolve; });
  const statRelease = new Promise((resolve) => { release = resolve; });
  let parked = false;
  const statBelow = tree.services.sessionPersistence.stat;
  tree.services.sessionPersistence.stat = async (id) => {
    if (id === 'root-1' && tree.calls.descendants >= 2 && !parked) {
      parked = true;
      entered();
      await statRelease;
    }
    return statBelow(id);
  };
  const inFlight = server.subagents({ sessionId: 'root-1' });
  const parkedOrSettled = await Promise.race([statEntered.then(() => true), inFlight.then(() => false)]);
  if (parkedOrSettled) {
    tree.state.rows.push(childRow('grand-1', 'child-1', 'Grand'));
    handlers.get('session/event')(liveSession, { type: 'subagent/catalog', data: { childId: 'grand-1' } });
    release();
  }
  const first = await inFlight;
  check(
    'the in-flight call still answers the rows its own read saw',
    first?.subagents?.length === 1,
    JSON.stringify(first?.subagents?.map((row) => row.sessionId)),
  );
  const next = await server.subagents({ sessionId: 'root-1' });
  check(
    'a catalog fact sampled into the token window is not pinned — the next call sees the new child',
    next?.subagents?.length === 2 && tree.calls.descendants === 3,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(next?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ===== 15. a cached token must not postdate the rows it is stored with =====
// Building the cache reads the tree first and samples revisions/tokens after it.
// A session that is cold in this process can be written by **another OS process**
// (a hand `dsh resume` of one of these subagent sessions): the token then carries
// the post-write revision while `rows` keeps the pre-write shape, both in-process
// guards are blind to it (no event reaches this process), and every later call
// matches its own revision and serves the old rows — a silently missing subagent.
// The invariant pinned here is pre-read tokens == post-read tokens for every id
// the cached rows name; the first call for a tree only learns its ids (nothing
// can be proven yet), the second builds the cache, the third hits it.

// ---- 15a. an external write between read and token sample must not cache
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  tree.state.revisions.set('child-1', 'child-c1');
  const { server } = makeServer(tree.services);
  const first = await server.subagents({ sessionId: 'root-1' });
  check(
    '15a setup: the first call reads the tree (nothing cached yet)',
    first?.subagents?.length === 1 && tree.calls.descendants === 1,
    `descendants=${tree.calls.descendants}`,
  );
  // Force the second call to be a cache miss on every implementation (an
  // unrelated append to the root moves its revision, not the tree shape), so its
  // build path is the one under test.
  tree.state.revisions.set('root-1', 'root-r2');
  // Park the first `child-1` sample taken **after the second tree read** — on
  // every implementation that is a post-read sample of the build path (a
  // validation sample runs before that read).
  let entered;
  let release;
  const statEntered = new Promise((resolve) => { entered = resolve; });
  const statRelease = new Promise((resolve) => { release = resolve; });
  let childStatCalls = 0;
  let parked = false;
  const statBelow = tree.services.sessionPersistence.stat;
  tree.services.sessionPersistence.stat = async (id) => {
    if (id === 'child-1') {
      childStatCalls += 1;
      if (tree.calls.descendants === 2 && !parked) {
        parked = true;
        entered();
        await statRelease;
      }
    }
    return statBelow(id);
  };
  const inFlight = server.subagents({ sessionId: 'root-1' });
  // If an implementation stops sampling after the read, the call settles without
  // reaching the parked stat; the assertions below then fail instead of hanging.
  const parkedOrSettled = await Promise.race([statEntered.then(() => true), inFlight.then(() => false)]);
  if (parkedOrSettled) {
    // The external writer appends a catalog fact to the cold child while this
    // process only holds its pre-write token.
    tree.state.rows.push(childRow('grand-1', 'child-1', 'Grand'));
    tree.state.revisions.set('child-1', 'child-c2');
    release();
  }
  const second = await inFlight;
  check(
    '15a: the in-flight call still answers the rows its own read saw',
    second?.subagents?.length === 1,
    JSON.stringify(second?.subagents?.map((row) => row.sessionId)),
  );
  const third = await server.subagents({ sessionId: 'root-1' });
  check(
    '15a: the external write was not pinned — the next call re-reads and sees the new child',
    third?.subagents?.length === 2 && tree.calls.descendants === 3,
    `descendants=${tree.calls.descendants}, rows=${JSON.stringify(third?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ---- 15b. close → external append → reopen must not reuse the live token
// Paseo's refresh is close followed by an immediate reopen of the same native id;
// the live-catalog generation does not move, so `live:<gen>` from the old entry
// would match again even though another process appended to the log while the
// session was cold in both processes.
{
  const liveRoot = { id: 'root-1', header: { id: 'root-1', origin: 'user' } };
  const live = new Map([['root-1', liveRoot]]);
  const tree = makeSubagentTree({ live });
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('child-1', 'child-c1');
  const { server } = makeServer(tree.services);
  server.initializedSessions.add('root-1');   // closeSession's `known` gate
  await server.subagents({ sessionId: 'root-1' });   // learn ids
  await server.subagents({ sessionId: 'root-1' });   // build the cache
  check(
    '15b setup: the cache exists for the live root',
    tree.calls.descendants === 2,
    `descendants=${tree.calls.descendants}`,
  );
  live.delete('root-1');
  const closed = await server.closeSession({ sessionId: 'root-1' });
  // External writer appends while the session is cold, then the same id reopens
  // (a refreshed conversation). No catalog event reaches this process.
  tree.state.rows.push(childRow('child-2', 'root-1', 'Second'));
  tree.state.revisions.set('root-1', 'root-r2');
  live.set('root-1', { id: 'root-1', header: { id: 'root-1', origin: 'user' } });
  const reopened = await server.subagents({ sessionId: 'root-1' });
  check(
    '15b: a closed/reopened session does not reuse the old live-token entry',
    closed?.closed === true && reopened?.subagents?.length === 2 && tree.calls.descendants === 3,
    `closed=${String(closed?.closed)}, descendants=${tree.calls.descendants}, rows=${JSON.stringify(reopened?.subagents?.map((row) => row.sessionId))}`,
  );
}

// ---- 15c. the normal path still hits the cache on the third call -------
{
  const tree = makeSubagentTree();
  tree.state.rows = [childRow('child-1', 'root-1', 'Child')];
  tree.state.revisions.set('root-1', 'root-r1');
  tree.state.revisions.set('child-1', 'child-c1');
  const { server } = makeServer(tree.services);
  const first = await server.subagents({ sessionId: 'root-1' });
  const second = await server.subagents({ sessionId: 'root-1' });
  const statsBeforeThird = tree.calls.stat.length;
  const third = await server.subagents({ sessionId: 'root-1' });
  check(
    '15c: without external writes the second call builds the cache and the third call hits it',
    tree.calls.descendants === 2
      && tree.calls.stat.length - statsBeforeThird === 2
      && JSON.stringify(third.subagents) === JSON.stringify(first.subagents)
      && second?.subagents?.length === 1,
    `descendants=${tree.calls.descendants}, token reads after the third call start=${tree.calls.stat.length - statsBeforeThird}`,
  );
}

// A transient observation failure is not a cacheable tree. Recovery need not
// append any event, so revision-only validation cannot detect it.
{
  let healthy = false;
  let reads = 0;
  const { server } = makeServer({
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async (id) => ({ revision: 7, header: { id } }) },
    subagents: { listDescendants: async () => {
      reads += 1;
      return healthy
        ? [{ kind: 'child', id: 'recover-child', parentId: 'recover-root', mode: 'continuable', label: 'Recovered' }]
        : [{ kind: 'diagnostic', id: 'recover-child', parentId: 'recover-root', reason: 'unavailable' }];
    } },
  });
  await server.subagents({ sessionId: 'recover-root' });
  const failedRead = await server.subagents({ sessionId: 'recover-root' });
  check('a failed observation remains a visible diagnostic', failedRead.diagnostics?.[0]?.reason === 'unavailable');
  healthy = true;
  const recovered = await server.subagents({ sessionId: 'recover-root' });
  check('unchanged revisions do not pin a transient diagnostic', reads === 3 && recovered.subagents?.[0]?.sessionId === 'recover-child', JSON.stringify({ reads, recovered }));
  await server.subagents({ sessionId: 'recover-root' });
  check('the recovered successful tree is cached normally', reads === 3, String(reads));
}

// F01 + DS-04: apply_patch partial failure discards skipped/failed paths without
// probing disk (preventing deletion of concurrent files created by other
// processes) while preserving `unknown` operations unconditionally.
{
  const { mkdtemp: mkTmp, writeFile: wf, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir: osTmp } = await import('node:os');
  const { join: pathJoin } = await import('node:path');
  const workDir = await mkTmp(pathJoin(osTmp(), 'paseo-f01-check-'));
  const snapDir = await mkTmp(pathJoin(osTmp(), 'paseo-f01-snap-'));
  try {
    const mine = pathJoin(workDir, 'mine.txt');
    const other = pathJoin(workDir, 'other.txt');
    const maybe = pathJoin(workDir, 'maybe.txt');
    await wf(maybe, 'BEFORE_UNKNOWN', 'utf8');
    const sessionObj = {
      id: 'f01-root',
      header: { origin: 'root' },
      surface: { nodes: [1] },
      eventAt: (seq) => (seq === 1 ? { seq: 1, type: 'user/message', data: { id: 'u-1', source: { kind: 'user' } } } : undefined),
    };
    const { server } = makeServer({
      sessions: { get: (id) => (id === 'f01-root' ? sessionObj : undefined) },
      workingDirectory: { ensure: async () => workDir },
    });
    server.fileSnapshots.rootDir = snapDir;
    server.sessionCwd.set('f01-root', workDir);
    const patchInput = [
      '*** Begin Patch',
      '*** Add File: mine.txt',
      '+from patch',
      '*** Update File: maybe.txt',
      '@@',
      '-BEFORE_UNKNOWN',
      '+AFTER_UNKNOWN',
      '*** Add File: other.txt',
      '+skipped op',
      '*** End Patch',
    ].join('\n');
    const exec = {
      name: 'apply_patch',
      callId: 'patch-f01',
      token: Symbol('f01'),
      arguments: { input: patchInput },
      agent: { session: sessionObj },
    };
    await server.captureFileBeforeTool(exec);
    // Simulate: mine.txt was created by patch, maybe.txt is `unknown` (unchanged
    // at stat time, could land later), and other.txt was created by an EXTERNAL
    // process while the patch skipped operation 3.
    await wf(mine, 'from patch', 'utf8');
    await wf(other, 'EXTERNAL_PROCESS_FILE', 'utf8');
    await server.commitFileTool(exec, {
      isError: false,
      value: {
        phase: 'commit',
        cancelled: false,
        affectedPaths: [mine],
        operations: [
          { index: 0, kind: 'add', path: mine, status: 'completed', changes: [{ path: mine }] },
          { index: 1, kind: 'update', path: maybe, status: 'unknown' },
          { index: 2, kind: 'add', path: other, status: 'skipped' },
        ],
      },
    });
    const planned = await server.fileSnapshots.planRestore('f01-root', 1);
    const plannedPaths = planned.actions.map((a) => a.path);
    check(
      'F01: skipped apply_patch path created by external process is NEVER scheduled for deletion',
      !plannedPaths.includes(other) && plannedPaths.includes(mine),
      JSON.stringify(plannedPaths),
    );
    check(
      'DS-04: unknown apply_patch path keeps its pre-image even when disk appears unchanged at commit',
      plannedPaths.includes(maybe),
      JSON.stringify(plannedPaths),
    );
  } finally {
    await rmDir(workDir, { recursive: true, force: true });
    await rmDir(snapDir, { recursive: true, force: true });
  }
}

const failedCount = results.filter((result) => !result.pass).length;
console.log(`\n  ${results.length - failedCount}/${results.length} passed`);
process.exit(failedCount === 0 ? 0 : 1);
