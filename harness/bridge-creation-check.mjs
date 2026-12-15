import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PaseoTransport } from '../dsh-bridge/lib/transport.js';

const packages = process.env.DSH_PACKAGES_DIR ?? join(homedir(), '.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
const install = process.env.DSH_INSTALL_DIR ?? resolve(packages, '..', '..');
const parentURL = pathToFileURL(join(install, 'package.json')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith('@deepseek-ai/') ||
      (context.parentURL !== import.meta.url && !context.parentURL?.includes('/dsh-bridge/lib/'))) {
      return next(specifier, context);
    }
    return next(specifier, { ...context, parentURL });
  },
});
const { PaseoHarnessServer } = await import('../dsh-bridge/lib/server.js');
const { Context } = await import('@deepseek-ai/cordis');
const { AgentRegistry } = await import('@deepseek-ai/dsh-agent');
const { SessionStore } = await import('@deepseek-ai/dsh-session-store');
const { PersistedSessionDataService } = await import('@deepseek-ai/dsh-session-data-persisted');
const nativeToolRegistryPkg = await import('@deepseek-ai/dsh-tool-registry-native');
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection');
const { AgentLoop } = await import('@deepseek-ai/dsh-agent-loop');
const { AgentPresetRegistry } = await import('@deepseek-ai/dsh-agent-preset-registry');
const { ToolsService } = await import('@deepseek-ai/dsh-tools');
const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope');
const persistence = await import('@deepseek-ai/dsh-session-persistence-jsonl');

const sessionId = 'creation-check';
const params = { sessionId };

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-creation-'));
  const ctx = new Context();
  let server;
  const releases = [];
  context.after(async () => {
    for (const release of releases) release();
    await server?.shutdown();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  new SessionStore(ctx);
  new PersistedSessionDataService(ctx);
  new SessionProjectionRegistry(ctx);
  await ctx.plugin(AgentRegistry);
  ctx.provide('loader', { async await() {} });
  ctx.provide('systemPrompt', {
    variable: () => () => {}, tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0,
  });
  ctx.provide('llm', {
    listProviders: () => [{ id: 'fixture' }],
    async resolveCallConfig() {},
    async resolveModelInfo(provider, model) {
      return { context: { contextWindow: provider === 'alternate' && model === 'beta' ? 8192 : 4096 } };
    },
  });
  await ctx.plugin(ToolsService);
  await ctx.plugin(nativeToolRegistryPkg);
  await ctx.plugin(persistence, { root, compression: 'none' });
  await ctx.plugin(AgentLoop, { maxParallelToolCalls: 1 });
  await ctx.plugin(AgentPresetRegistry, { default: 'A' });
  const presets = ctx.agentPresets;
  const remove = new Map();
  const ids = ['A', 'B', 'C'];
  for (const id of ids) {
    remove.set(id, await presets.register({ id, plugins: [] }));
    const lease = await presets.acquireScope(id);
    const scope = createScope(ctx, lease.key);
    scope.ctx.get('tools').register({
      name: `fixture_${id}`,
      output: { schema: { type: 'string' }, render: (value) => value },
    });
    await lease[Symbol.asyncDispose]();
  }
  server = new PaseoHarnessServer(ctx, { notify() {} });
  const open = () => server.initialize({ sessionId, cwd: root, provider: 'fixture', model: 'fixture' });
  const create = () => server.getOrCreateSession(sessionId);
  const close = () => server.closeSession(params);
  const choose = async (preset) => {
    const receipt = await server.handleRequest('paseo/config/set', { sessionId, preset });
    assert.equal(receipt.preset, preset);
  };
  const check = async (expected) => {
    const agent = ctx.agents.get(sessionId);
    assert.equal(presets.composedPreset(agent.ctx), expected);
    const visible = ids.filter((id) => ctx.tools.get(`fixture_${id}`, scopeOf(agent.ctx)) !== undefined);
    assert.deepEqual(visible, [expected]);
    assert.equal(presets.presetForSession(agent.session), expected);
    assert.equal((await server.presets(params)).current, expected);
  };
  const pauseCreation = () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    releases.push(release.resolve);
    ctx.on('agent/created', async ({ agent }) => {
      entered.resolve(agent);
      await release.promise;
    }, { global: true });
    return { entered: entered.promise, release: release.resolve };
  };
  await open();
  return { root, ctx, server, presets, remove, open, create, close, choose, check, pauseCreation, releases };
}

test('BC-C01: a failed commands request leaves a ready session with usage creation in flight', async (context) => {
  const { root, ctx, server, pauseCreation } = await fixture(context);
  const require = createRequire(import.meta.url);
  const { PLUGIN_DIR, buildDirFromEnv, buildPlugin } = require('./plugin-build.cjs');
  let build = buildDirFromEnv();
  if (!build) {
    const dir = await mkdtemp(join(PLUGIN_DIR, '.dbg-bridge-route-'));
    context.after(() => rm(dir, { recursive: true, force: true }));
    build = buildPlugin({ dir: basename(dir), quiet: true });
  }
  const events = [];
  const polls = [];
  ctx.provide('tokenMeter', {
    measure(session, header) {
      const route = header?.config;
      return { totalTokens: route?.provider === 'alternate' && route.model === 'beta' ? 512 : 256 };
    },
  });
  const processModule = require(join(build, 'server/dsh-process.js'));
  const original = processModule.DshProcess;
  const home = process.env.DSH_HOME;
  context.after(() => {
    processModule.DshProcess = original;
    if (home === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = home;
  });
  process.env.DSH_HOME = join(root, 'home');
  const pause = pauseCreation();
  let connection;
  try {
    processModule.DshProcess = class {
      running = true;
      async start() {}
      async pinRoute() {}
      async shutdown() { this.running = false; }
      kill() { this.running = false; }
      async waitForExit() { return true; }
      async catalog() {
        return { providers: [{ id: 'fixture' }, { id: 'alternate' }], planMode: false,
          models: [{ provider: 'fixture', id: 'fixture' }, { provider: 'alternate', id: 'beta' }] };
      }
      async attachSession(id, handlers, options) {
        await server.initialize({ sessionId: id, cwd: options.cwd, ...options.route });
      }
      async commands(id) { return (await server.handleRequest('paseo/commands', { sessionId: id })).commands; }
      async subagents() { return { subagents: [] }; }
      async closeSession(id) { return server.closeSession({ sessionId: id }); }
      setConfig(id, changes) { return server.handleRequest('paseo/config/set', { sessionId: id, ...changes }); }
      usage(id) {
        const query = server.handleRequest('paseo/usage', { sessionId: id });
        polls.push(query);
        return query;
      }
    };
    const { createDshProvider } = require(join(build, 'server/provider.js'));
    connection = await createDshProvider().connect({ capabilities: ['session.configure'] });
    connection.onEvent((event) => events.push(event));
    context.mock.method(AgentRegistry.prototype, 'create', async () => {
      throw new Error('transient commands creation failure');
    }, { times: 1 });
    await connection.send({ type: 'session.open', requestId: 'open', sessionId, history: 'skip',
      config: { cwd: root, model: 'fixture/fixture' } });
    assert.ok(events.some((event) => event.type === 'session.ready'), JSON.stringify(events));
    assert.match(JSON.stringify(events), /transient commands creation failure/);
    assert.equal(polls.length, 1);
    const agent = await Promise.race([pause.entered, polls[0]]);
    assert.deepEqual(agent.model.current(), { provider: 'fixture', model: 'fixture' });
    await connection.send({ type: 'session.configure', requestId: 'switch', sessionId,
      changes: { model: 'alternate/beta' } });
    assert.ok(events.some((event) => event.type === 'request.completed' && event.requestId === 'switch'));
    assert.equal(events.filter((event) => event.type === 'session.config').at(-1).config.model, 'alternate/beta');
    assert.equal(server.sessions.has(sessionId), false);
    assert.equal(polls.length, 2);
    pause.release();
    const results = await Promise.all(polls);
    const expected = { provider: 'alternate', model: 'beta' };
    assert.equal(ctx.agents.get(sessionId), agent);
    assert.deepEqual(agent.model.current(), expected);
    assert.deepEqual(server.controls.get(sessionId).selection.current, expected);
    assert.deepEqual(results.map((result) => result.contextWindow), [8192, 8192]);
    assert.deepEqual(results.map((result) => result.usedTokens), [512, 512]);
    const usage = events.filter((event) => event.type === 'session.usage').at(-1).usage;
    assert.equal(usage.contextWindowMaxTokens, 8192);
    assert.equal(usage.contextWindowUsedTokens, 512);
  } finally {
    pause.release();
    await connection?.close();
  }
});

test('BC-C01: a new route queued during selection wins before publication', async (context) => {
  const { server, create, pauseCreation } = await fixture(context);
  const pause = pauseCreation();
  const pending = create();
  const agent = await pause.entered;
  const select = agent.model.select.bind(agent.model);
  let lastChange;
  context.mock.method(agent.model, 'select', (selection) => {
    select(selection);
    lastChange = server.configSet({ sessionId, model: 'gamma', reasoningEffort: 'high' });
  }, { times: 1 });
  await server.configSet({ sessionId, provider: 'alternate', model: 'beta' });
  pause.release();
  const record = await pending;
  const expected = { provider: 'alternate', model: 'gamma', reasoningEffort: 'high' };
  assert.deepEqual(await lastChange, { ...expected, preset: 'A' });
  assert.deepEqual(agent.model.current(), expected);
  assert.deepEqual(record.control.selection.current, expected);
});

test('BC-C01: resume merges late partial changes, clears effort and keeps maxTokens out of selection', async (context) => {
  const { server, root, create, close, pauseCreation } = await fixture(context);
  await create();
  await close();
  const initial = { provider: 'fixture', model: 'fixture', reasoningEffort: 'high' };
  await server.initialize({ sessionId, cwd: root, ...initial, maxTokens: 1024 });
  const pause = pauseCreation();
  const pending = create();
  const agent = await pause.entered;
  assert.deepEqual(agent.model.current(), initial);
  const select = context.mock.method(agent.model, 'select');
  await server.configSet({ sessionId, provider: 'alternate', model: 'beta' });
  const receipt = await server.configSet({ sessionId, reasoningEffort: null });
  const expected = { provider: 'alternate', model: 'beta' };
  assert.deepEqual(receipt, { ...expected, reasoningEffort: null, preset: 'A' });
  pause.release();
  const record = await pending;
  assert.deepEqual(select.mock.calls.map((call) => call.arguments[0]), [expected]);
  assert.deepEqual(agent.model.current(), expected);
  assert.deepEqual(record.control.selection.current, expected);
  assert.deepEqual(server.sessionRoutes.get(sessionId), { ...expected, reasoningEffort: null, maxTokens: 1024 });
  assert.equal((await server.usage(params)).contextWindow, 8192);
});

for (const failure of ['throw', 'ignore']) {
  test(`BC-C01: ${failure} on an effort-only switch releases the unpublished agent for retry`, async (context) => {
    const { ctx, server, create, pauseCreation } = await fixture(context);
    const pause = pauseCreation();
    const pending = create();
    const agent = await pause.entered;
    context.mock.method(agent.model, 'select', () => {
      if (failure === 'throw') throw new Error('selection rejected');
    });
    await server.configSet({ sessionId, reasoningEffort: 'low' });
    pause.release();
    await assert.rejects(pending, failure === 'throw' ? /selection rejected/ : /model selection did not apply/);
    assert.equal(ctx.agents.get(sessionId), undefined);
    assert.equal(server.sessions.has(sessionId), false);
    assert.equal(server.controls.has(sessionId), false);
    assert.equal(server.sessionCreations.has(sessionId), false);
    assert.equal(server.sessionRoutes.get(sessionId).reasoningEffort, 'low');
    const retry = await create();
    const expected = { provider: 'fixture', model: 'fixture', reasoningEffort: 'low' };
    assert.deepEqual(retry.handle.agent.model.current(), expected);
    assert.deepEqual(retry.control.selection.current, expected);
  });
}

async function selections(ctx) {
  const handle = await ctx.sessionPersistence.open(sessionId, 'read');
  try {
    const { events } = await handle.read(0);
    return events.filter((event) => event.type === 'agent-preset/selected').map((event) => event.data.agentPreset);
  } finally {
    await handle.close();
  }
}

test('BC-01: resume honors the latest committed selection and an explicit override', async (context) => {
  const { ctx, open, create, close, choose, check } = await fixture(context);
  await create();
  await check('A');
  await choose('B');
  await check('B');
  await close();
  assert.equal((await ctx.sessionPersistence.stat(sessionId)).header.agentPreset, 'A');
  await open();
  await create();
  await check('B');
  await close();
  await open();
  await choose('C');
  await create();
  await check('C');
  await close();
  await open();
  await create();
  await check('C');
  await close();
  assert.deepEqual(await selections(ctx), ['B', 'C']);
});

test('BC-01: a deleted projected preset falls back loudly and repairs the projection once', async (context) => {
  const { open, create, close, choose, check, remove } = await fixture(context);
  await create();
  await choose('B');
  await close();
  await remove.get('B')();
  const warnings = [];
  context.mock.method(process.stderr, 'write', (text) => warnings.push(String(text)) > 0);
  for (const attempt of [1, 2]) {
    await open();
    await create();
    await check('A');
    await close();
    assert.equal(warnings.filter((line) => /preset B.*default preset/.test(line)).length, 1, `attempt ${attempt}`);
  }
});

test('BC-01: transient resolution failure does not overwrite the stored choice', async (context) => {
  const { open, create, close, choose, check } = await fixture(context);
  await create();
  await choose('B');
  await close();
  await open();
  const resolvePreset = AgentPresetRegistry.prototype.resolve;
  const mock = context.mock.method(AgentPresetRegistry.prototype, 'resolve', async function (id) {
    if (id === 'B') throw new Error('transient failure');
    return resolvePreset.call(this, id);
  });
  await assert.rejects(create(), /transient failure/);
  mock.mock.restore();
  await create();
  await check('B');
});

for (const resume of [false, true]) {
  test(`BC-K01: ${resume ? 'resume' : 'create'} applies the last valid choice even during select`, async (context) => {
    const { ctx, server, presets, create, choose, open, close, check, pauseCreation, releases } = await fixture(context);
    if (resume) {
      await create();
      await close();
      await open();
    }
    const pause = pauseCreation();
    const selecting = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    releases.push(proceed.resolve);
    const select = AgentPresetRegistry.prototype.select;
    context.mock.method(AgentPresetRegistry.prototype, 'select', async function (agent, id) {
      if (id === 'B') {
        selecting.resolve();
        await proceed.promise;
      }
      return select.call(this, agent, id);
    });
    const pending = create();
    const agent = await pause.entered;
    assert.equal(presets.composedPreset(agent.ctx), 'A');
    await choose('B');
    pause.release();
    await Promise.race([selecting.promise, pending]);
    assert.equal(server.sessions.has(sessionId), false, 'must not publish before select settles');
    await choose('C');
    await assert.rejects(choose('missing'), /Unknown agent preset/);
    proceed.resolve();
    await pending;
    await check('C');
    await close();
    assert.deepEqual(await selections(ctx), ['B', 'C']);
    await open();
    await create();
    await check('C');
  });
}

test('BC-K01: rejected late selection releases the write lease and preserves the choice for retry', async (context) => {
  const { ctx, server, create, choose, check, pauseCreation } = await fixture(context);
  const pause = pauseCreation();
  context.mock.method(AgentPresetRegistry.prototype, 'select', async () => { throw new Error('select failure'); }, { times: 1 });
  const pending = create();
  await pause.entered;
  await choose('B');
  pause.release();
  await assert.rejects(pending, /select failure/);
  assert.equal(ctx.agents.get(sessionId), undefined);
  assert.equal(server.owns(sessionId), false);
  assert.equal(server.controls.has(sessionId), false);
  assert.equal(server.pendingPresets.get(sessionId), 'B');
  await create();
  await check('B');
});

function pauseValidation(context, releases) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  releases.push(release.resolve);
  const resolvePreset = AgentPresetRegistry.prototype.resolve;
  context.mock.method(AgentPresetRegistry.prototype, 'resolve', async function (id) {
    if (id === 'B') {
      entered.resolve();
      await release.promise;
    }
    return resolvePreset.call(this, id);
  });
  return { entered: entered.promise, release: release.resolve };
}

test('BC-K01: usage materialization waits for validation in request order', async (context) => {
  const { server, choose, check, pauseCreation, releases } = await fixture(context);
  const pause = pauseCreation();
  const usage = server.handleRequest('paseo/usage', params);
  await pause.entered;
  const validation = pauseValidation(context, releases);
  const first = choose('B');
  await validation.entered;
  const second = choose('C');
  pause.release();
  await new Promise((done) => setImmediate(done));
  assert.equal(server.sessions.has(sessionId), false);
  validation.release();
  await Promise.all([first, second]);
  assert.equal((await usage).available, true);
  await check('C');
});

test('BC-02: late validation from a closed session cannot replace a reopened choice', async (context) => {
  const { server, choose, open, create, close, check, releases } = await fixture(context);
  const pause = pauseValidation(context, releases);
  const stale = choose('B');
  await pause.entered;
  await close();
  await open();
  await choose('C');
  pause.release();
  await assert.rejects(stale, /closed/);
  await create();
  assert.equal(server.presetChanges.size, 0);
  await check('C');
});

test('BC-02: one transport chunk with commands followed by close cannot resurrect the agent', async (context) => {
  const { ctx, server, open, create, check } = await fixture(context);
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new PaseoTransport(input, output);
  context.after(() => transport.close());
  transport.onRequest(async (method, request) => {
    await ctx.get('loader')?.await();
    return server.handleRequest(method, request);
  });
  const replies = new Map();
  const received = Promise.withResolvers();
  output.on('data', (chunk) => {
    const frame = JSON.parse(chunk);
    replies.set(frame.id, frame);
    if (replies.size === 2) received.resolve();
  });
  transport.start();
  input.write(['paseo/commands', 'session/close'].map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n').join(''));
  await received.promise;
  assert.deepEqual(replies.get(1).result, { closed: true });
  assert.equal(server.owns(sessionId), false);
  assert.equal(ctx.agents.get(sessionId), undefined);
  assert.equal(server.controls.has(sessionId), false);
  assert.match(replies.get(0).error.message, /closed/);
  await open();
  await create();
  await check('A');
});

test('BC-02: close invalidates a mounted creation and immediate reopen waits for its lease', async (context) => {
  const { ctx, server, create, choose, open, close, check, pauseCreation } = await fixture(context);
  const pause = pauseCreation();
  const old = create();
  const agent = await pause.entered;
  const closing = close();
  await open();
  await choose('C');
  const first = create();
  const second = create();
  const rejected = assert.rejects(old, /closed/);
  pause.release();
  const [, , left, right] = await Promise.all([rejected, closing, first, second]);
  assert.equal(left, right);
  assert.notEqual(ctx.agents.get(sessionId), agent);
  assert.equal(server.sessions.get(sessionId), left);
  assert.equal(server.sessionCreations.size, 0);
  assert.equal(server.teardowns.size, 0);
  await check('C');
});

test('BC-02: closing a reopen blocked behind an older teardown invalidates only that reopen', async (context) => {
  const { server, create, close, open, check, releases } = await fixture(context);
  const { handle } = await create();
  const release = Promise.withResolvers();
  releases.push(release.resolve);
  const dispose = handle.dispose.bind(handle);
  context.mock.method(handle, 'dispose', async () => {
    await release.promise;
    await dispose();
  });
  const firstClose = close();
  await open();
  const blocked = create();
  const registered = server.sessionCreations.get(sessionId);
  const secondClose = close();
  const rejected = assert.rejects(blocked, /closed/);
  await open();
  const latest = create();
  assert.ok(registered);
  assert.notEqual(server.sessionCreations.get(sessionId), registered);
  release.resolve();
  await Promise.all([firstClose, secondClose, rejected, latest]);
  assert.equal(server.sessionCreations.size, 0);
  assert.equal(server.teardowns.size, 0);
  await check('A');
});

function makeLightweightServer(context, extra = {}) {
  const listeners = new Map();
  const agents = new Map();
  const ctx = {
    on(event, handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
    agents: { get: (id) => agents.get(id) },
    llm: { listProviders: () => [{ id: 'fixture' }], resolveCallConfig: async () => {} },
    get(name) { return this[name]; },
    ...extra.services,
  };
  const wire = extra.transport ?? { notify() {} };
  const server = new PaseoHarnessServer(ctx, wire, extra.options);
  context.after(() => server.shutdown());
  return { ctx, server, agents };
}

test('BL-01: concurrent adapter load failure emits no unhandled rejection, isolates routes, and retries cleanly', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-adapter-'));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  context.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    await rm(root, { recursive: true, force: true });
  });

  // 1. Missing adapter module over PaseoTransport: concurrent failures leave healthy routes alive.
  const input = new PassThrough();
  const output = new PassThrough();
  const wire = new PaseoTransport(input, output);
  context.after(() => wire.close());
  const { server } = makeLightweightServer(context, {
    transport: wire,
    options: { adapters: { missing: './intentionally-missing-adapter-for-bridge-test.mjs' } },
  });
  wire.onRequest((method, request) => server.handleRequest(method, request));
  wire.start();

  const replies = new Map();
  let buf = '';
  output.on('data', (chunk) => {
    buf += String(chunk);
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        const frame = JSON.parse(line);
        replies.set(frame.id, frame);
      }
    }
  });
  const waitReply = async (id) => {
    while (!replies.has(id)) await once(output, 'data');
    return replies.get(id);
  };
  const sendInit = (id, session, provider) => input.write(`${JSON.stringify({
    jsonrpc: '2.0', id, method: 'initialize', params: { cwd: root, sessionId: session, provider, model: 'fixture' },
  })}\n`);

  sendInit(1, 'ok-1', 'fixture');
  assert.ok((await waitReply(1)).result);
  sendInit(2, 'miss-1', 'missing');
  sendInit(3, 'miss-2', 'missing');
  const [r2, r3] = await Promise.all([waitReply(2), waitReply(3)]);
  assert.equal(r2.error?.code, -32603);
  assert.equal(r3.error?.code, -32603);
  await new Promise((done) => setImmediate(done));
  assert.equal(unhandled.length, 0);
  assert.equal(server.llmFiberLoads.size, 0);
  sendInit(4, 'ok-2', 'fixture');
  assert.ok((await waitReply(4)).result);

  // 2. Transient plugin mount failure deduplicates concurrent loads and allows retry.
  const adapterFile = join(root, 'flaky-adapter.mjs');
  await writeFile(adapterFile, 'export const name = "flaky-adapter"; export function apply() {}\n', 'utf8');
  const providers = new Set(['fixture']);
  let attempts = 0;
  let disposed = 0;
  let gate = Promise.withResolvers();
  const { server: retryServer } = makeLightweightServer(context, {
    services: {
      llm: { listProviders: () => [...providers].map((id) => ({ id })), resolveCallConfig: async () => {} },
      async plugin() {
        const current = ++attempts;
        await gate.promise;
        if (current === 1) throw new Error('transient adapter mount failure');
        providers.add('flaky');
        return { dispose() { disposed += 1; } };
      },
    },
    options: { adapters: { flaky: pathToFileURL(adapterFile).href } },
  });
  const firstWave = Promise.allSettled([
    retryServer.initialize({ cwd: root, sessionId: 'flaky-1', provider: 'flaky', model: 'm1' }),
    retryServer.initialize({ cwd: root, sessionId: 'flaky-2', provider: 'flaky', model: 'm1' }),
  ]);
  gate.resolve();
  const [firstA, firstB] = await firstWave;
  assert.equal(firstA.status, 'rejected');
  assert.equal(firstB.status, 'rejected');
  assert.match(String(firstA.reason), /transient adapter mount failure/);
  assert.equal(attempts, 1);
  await new Promise((done) => setImmediate(done));
  assert.equal(unhandled.length, 0);
  assert.equal(retryServer.llmFiberLoads.size, 0);

  gate = Promise.withResolvers();
  const secondWave = Promise.all([
    retryServer.initialize({ cwd: root, sessionId: 'flaky-3', provider: 'flaky', model: 'm1' }),
    retryServer.initialize({ cwd: root, sessionId: 'flaky-4', provider: 'flaky', model: 'm1' }),
  ]);
  gate.resolve();
  const [retryA, retryB] = await secondWave;
  assert.equal(retryA.route.provider, 'flaky');
  assert.equal(retryB.route.provider, 'flaky');
  assert.equal(attempts, 2);
  assert.equal(retryServer.llmFiberLoads.size, 0);
  assert.equal(retryServer.llmFibers.has('flaky'), true);
  assert.equal(unhandled.length, 0);
  await retryServer.shutdown();
  assert.equal(disposed, 1);
});

test('BL-02: apply_patch tickets scope fs/observed, preserve partial writes, and release on commit, cancel, duplicate end, and close', async (context) => {
  const workDir = await mkdtemp(join(tmpdir(), 'bridge-observed-work-'));
  const snapDir = await mkdtemp(join(tmpdir(), 'bridge-observed-snap-'));
  context.after(async () => {
    await rm(workDir, { recursive: true, force: true });
    await rm(snapDir, { recursive: true, force: true });
  });

  const rootSession = {
    id: 'obs-root',
    header: { id: 'obs-root', origin: 'user' },
    surface: { nodes: [1] },
    eventAt: (seq) => (seq === 1 ? { seq: 1, type: 'user/message', data: { id: 'u1', source: { kind: 'user' } } } : undefined),
  };
  const childSession = { id: 'obs-child', header: { id: 'obs-child', origin: 'subagent', parentSession: 'obs-root' }, surface: { nodes: [1] }, eventAt: () => undefined };
  const { server } = makeLightweightServer(context, {
    services: {
      sessions: { get: (id) => (id === rootSession.id ? rootSession : id === childSession.id ? childSession : undefined) },
      workingDirectory: { ensure: async () => workDir },
      fs: { processPath: (target) => target.processPath },
    },
  });
  server.fileSnapshots.rootDir = snapDir;
  await server.initialize({ sessionId: rootSession.id, cwd: workDir, provider: 'fixture', model: 'fixture' });

  const targetOf = (name) => ({ displayPath: name, processPath: join(workDir, name) });
  const ticketOf = (session, callId) => server.fileMutationTickets.get(`${session.id}:${callId}`);
  const twoFilePatch = ['*** Begin Patch', '*** Add File: first.txt', '+first', '*** Add File: second.txt', '+second', '*** End Patch'].join('\n');

  // 1. Reads, non-patch tracked tools, malformed patch, and unadmitted patch never attach observedPaths.
  for (let i = 0; i < 1000; i++) {
    server.recordObservedFsMutation(targetOf('read.txt'), { name: 'read', callId: `r-${i}`, token: Symbol('r'), agent: { session: rootSession } });
  }
  assert.equal(server.fileMutationTickets.size, 0);
  for (const [name, args] of [['write', { file_path: 'w.txt' }], ['edit', { file_path: 'e.txt' }], ['str_replace_editor', { command: 'str_replace', path: 's.txt' }]]) {
    const exec = { name, callId: `call-${name}`, token: Symbol(name), arguments: args, agent: { session: rootSession } };
    await server.beginFileMutation(exec);
    server.recordObservedFsMutation(targetOf(`${name}.txt`), exec);
    assert.equal(ticketOf(rootSession, exec.callId)?.observedPaths, undefined);
    server.finishFileMutation(exec);
  }
  const badPatch = { name: 'apply_patch', callId: 'bad', token: Symbol('bad'), arguments: { input: 'invalid' }, agent: { session: rootSession } };
  await server.beginFileMutation(badPatch);
  server.recordObservedFsMutation(targetOf('bad.txt'), badPatch);
  assert.equal(server.fileMutationTickets.size, 0);

  const unfreeze = await server.fileMutationGate.freeze(rootSession.id, undefined, 500);
  const abort = new AbortController();
  const blocked = { name: 'apply_patch', callId: 'blocked', token: Symbol('blocked'), arguments: { input: twoFilePatch }, signal: abort.signal, agent: { session: rootSession } };
  const entering = server.beginFileMutation(blocked);
  server.recordObservedFsMutation(targetOf('first.txt'), blocked);
  assert.equal(ticketOf(rootSession, 'blocked')?.observedPaths, undefined);
  abort.abort(new Error('cancelled while waiting'));
  await assert.rejects(entering, /cancelled while waiting/);
  unfreeze();
  assert.equal(server.fileMutationTickets.size, 0);

  // 2. Partial-success apply_patch without operations preserves observed write evidence and cleans up on duplicate end.
  const partial = { name: 'apply_patch', callId: 'partial', token: Symbol('partial'), arguments: { input: twoFilePatch }, agent: { session: rootSession } };
  await server.beginFileMutation(partial);
  await server.captureFileBeforeTool(partial);
  await writeFile(join(workDir, 'first.txt'), 'first\n', 'utf8');
  server.recordObservedFsMutation(targetOf('first.txt'), partial);
  server.recordObservedFsMutation(targetOf('second.txt'), { ...partial, token: Symbol('forged') });
  assert.deepEqual([...ticketOf(rootSession, 'partial').observedPaths], [join(workDir, 'first.txt')]);
  await server.commitFileTool(partial, { isError: true });
  assert.equal(ticketOf(rootSession, 'partial')?.observedPaths, undefined);
  assert.equal(server.finishFileMutation(partial), true);
  assert.equal(server.finishFileMutation(partial), false);
  server.recordObservedFsMutation(targetOf('second.txt'), partial);
  assert.equal(server.fileMutationTickets.size, 0);
  assert.deepEqual((await server.fileSnapshots.planRestore(rootSession.id, 1)).actions.map((a) => a.path), [join(workDir, 'first.txt')]);

  // 3. Cancel/drop and direct finish both release ticket and observedPaths.
  for (const useDrop of [true, false]) {
    const cancelExec = { name: 'apply_patch', callId: `cancel-${useDrop}`, token: Symbol('cancel'), arguments: { input: twoFilePatch }, agent: { session: rootSession } };
    await server.beginFileMutation(cancelExec);
    server.recordObservedFsMutation(targetOf('first.txt'), cancelExec);
    assert.equal(ticketOf(rootSession, cancelExec.callId)?.observedPaths?.size, 1);
    if (useDrop) server.dropFileTool(cancelExec);
    assert.equal(server.finishFileMutation(cancelExec), true);
    assert.equal(server.fileMutationTickets.size, 0);
  }

  // 4. Close releases root & child tickets while settleAbandoned still journals landed writes.
  const closePatch = ['*** Begin Patch', '*** Add File: landed.txt', '+landed', '*** End Patch'].join('\n');
  const rootExec = { name: 'apply_patch', callId: 'close-root', token: Symbol('cr'), arguments: { input: closePatch }, agent: { session: rootSession } };
  const childExec = { name: 'apply_patch', callId: 'close-child', token: Symbol('cc'), arguments: { input: twoFilePatch }, agent: { session: childSession } };
  await server.beginFileMutation(rootExec);
  await server.captureFileBeforeTool(rootExec);
  await writeFile(join(workDir, 'landed.txt'), 'landed\n', 'utf8');
  server.recordObservedFsMutation(targetOf('landed.txt'), rootExec);
  await server.beginFileMutation(childExec);
  server.recordObservedFsMutation(targetOf('first.txt'), childExec);
  assert.equal(server.fileMutationTickets.size, 2);
  server.sessions.set(rootSession.id, { handle: { agent: { id: rootSession.id, session: rootSession }, async dispose() {} } });
  await server.closeSession({ sessionId: rootSession.id });
  assert.equal(server.fileMutationTickets.size, 0);
  assert.equal(server.fileMutationGate.size, 0);
  server.recordObservedFsMutation(targetOf('landed.txt'), rootExec);
  server.recordObservedFsMutation(targetOf('first.txt'), childExec);
  assert.equal(server.fileMutationTickets.size, 0);
  assert.ok((await server.fileSnapshots.planRestore(rootSession.id, 1)).actions.some((a) => a.path === join(workDir, 'landed.txt')));
});

test('BL-03: lastUsageState reuses assistantUsage, evicts with routes, drops unrouted children, and isolates fast reopen before and after creation', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-usage-state-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { ctx, server, agents } = makeLightweightServer(context);

  const usageEvent = (provider = 'fixture', model = 'fixture') => ({
    type: 'assistant/message',
    seq: 1,
    time: Date.now(),
    data: { usage: { inputTokens: 2, outputTokens: 1 }, message: { role: 'assistant', source: { provider, model }, content: [] } },
  });
  const streamOnlyMessage = (provider, model) => ({
    type: 'assistant/message',
    seq: 2,
    time: Date.now(),
    data: {
      message: { role: 'assistant', source: { provider, model }, content: [] },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } } }],
    },
  });
  const attemptWithStreamUsage = () => ({
    type: 'assistant/attempt',
    seq: 3,
    time: Date.now(),
    data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 20, outputTokens: 5 } } }] },
  });
  const rewindEvent = () => ({
    type: 'user/message',
    seq: 4,
    time: Date.now(),
    data: { id: 'rw', role: 'user', content: [], source: { kind: 'paseo-rewind' } },
  });

  // 1. Stream-only assistant/message and assistant/attempt both update lastUsageState; usage-less attempts do not.
  const streamId = 'stream-usage';
  await server.initialize({ sessionId: streamId, cwd: root, provider: 'fixture', model: 'm1' });
  const streamSession = { id: streamId, header: { id: streamId }, events: [], requestContext: () => ({ provider: 'fixture', model: 'm-attempt' }) };
  ctx.emit('session/event', streamSession, streamOnlyMessage('fixture', 'm-stream'));
  assert.deepEqual(server.lastUsageState.get(streamId), { provider: 'fixture', model: 'm-stream', rewoundSinceUsage: false });
  ctx.emit('session/event', streamSession, rewindEvent());
  ctx.emit('session/event', streamSession, { type: 'assistant/attempt', seq: 5, time: Date.now(), data: { turn: 1, step: 2, stream: [] } });
  assert.equal(server.lastUsageState.get(streamId)?.rewoundSinceUsage, true);
  ctx.emit('session/event', streamSession, attemptWithStreamUsage());
  assert.deepEqual(server.lastUsageState.get(streamId), { provider: 'fixture', model: 'm-attempt', rewoundSinceUsage: false });
  await server.closeSession({ sessionId: streamId });

  // 2. Evicts with sessionRoutes once cap (500) is exceeded, and ignores late events for evicted ids.
  for (let i = 0; i < 506; i++) {
    const id = `evict-${i}`;
    await server.initialize({ sessionId: id, cwd: root, provider: 'fixture', model: 'fixture' });
    ctx.emit('session/event', { id, header: { id }, events: [] }, usageEvent());
    await server.closeSession({ sessionId: id });
  }
  assert.equal(server.sessionRoutes.size, 500);
  assert.equal(server.lastUsageState.size, 500);
  assert.equal(server.lastUsageState.has(streamId), false);
  ctx.emit('session/event', { id: streamId, header: { id: streamId }, events: [] }, usageEvent());
  assert.equal(server.lastUsageState.has(streamId), false);

  // 3. Unrouted children never leak; unrouted live sessions drop on close; initialized child ignores late events after parent close.
  const parentId = 'parent-u';
  await server.initialize({ sessionId: parentId, cwd: root, provider: 'fixture', model: 'fixture' });
  ctx.emit('session/event', { id: 'child-u', header: { id: 'child-u', origin: 'subagent', parentSession: parentId }, events: [] }, usageEvent());
  assert.equal(server.lastUsageState.has('child-u'), false);

  const directSession = { id: 'direct-live', header: { id: 'direct-live' }, events: [] };
  const directAgent = { id: 'direct-live', session: directSession };
  agents.set('direct-live', directAgent);
  server.sessions.set('direct-live', { handle: { agent: directAgent, async dispose() {} } });
  ctx.emit('session/event', directSession, usageEvent());
  assert.equal(server.lastUsageState.has('direct-live'), true);
  await server.closeSession({ sessionId: 'direct-live' });
  assert.equal(server.lastUsageState.has('direct-live'), false);
  ctx.emit('session/event', directSession, usageEvent());
  assert.equal(server.lastUsageState.has('direct-live'), false);

  const initChildId = 'init-child-u';
  await server.initialize({ sessionId: initChildId, cwd: root, provider: 'fixture', model: 'fixture' });
  const initChildSession = { id: initChildId, header: { id: initChildId, origin: 'subagent', parentSession: parentId }, events: [] };
  ctx.emit('session/event', initChildSession, usageEvent('fixture', 'm1'));
  await server.closeSession({ sessionId: parentId });
  ctx.emit('session/event', initChildSession, usageEvent('fixture', 'm2'));
  assert.equal(server.lastUsageState.get(initChildId)?.model, 'm1');

  // 4. Same-id fast reopen preserves lastUsageState and rejects late events from oldSession
  //    during teardown, AFTER teardown BEFORE first creation, and AFTER mounting newSession.
  const reopenId = 'reopen-u';
  await server.initialize({ sessionId: reopenId, cwd: root, provider: 'fixture', model: 'm1' });
  const oldSession = { id: reopenId, header: { id: reopenId }, events: [] };
  const oldAgent = { id: reopenId, session: oldSession };
  agents.set(reopenId, oldAgent);
  const finishDispose = Promise.withResolvers();
  server.sessions.set(reopenId, { handle: { agent: oldAgent, dispose: () => finishDispose.promise } });
  ctx.emit('session/event', oldSession, usageEvent('fixture', 'm1'));
  ctx.emit('session/event', oldSession, rewindEvent());

  const closing = server.closeSession({ sessionId: reopenId });
  await server.initialize({ sessionId: reopenId, cwd: root, provider: 'fixture', model: 'm1' });
  // Window A: during old teardown after fast reopen initialize.
  ctx.emit('session/event', oldSession, usageEvent('fixture', 'm1'));
  assert.equal(server.lastUsageState.get(reopenId)?.rewoundSinceUsage, true);

  finishDispose.resolve();
  await closing;
  // Window B: after teardown finished, BEFORE new agent is created.
  assert.equal(server.teardowns.has(reopenId), false);
  assert.equal(server.sessions.has(reopenId), false);
  ctx.emit('session/event', oldSession, usageEvent('fixture', 'm1'));
  assert.equal(server.lastUsageState.get(reopenId)?.rewoundSinceUsage, true);

  // Window C: after new agent is mounted (and a live entry lacking handle.agent.session rejects stray objects).
  server.sessions.set(reopenId, { handle: {} });
  ctx.emit('session/event', { id: reopenId, header: { id: reopenId }, events: [] }, usageEvent('fixture', 'm-stray'));
  assert.equal(server.lastUsageState.get(reopenId)?.rewoundSinceUsage, true);
  const newSession = { id: reopenId, header: { id: reopenId }, events: [] };
  const newAgent = { id: reopenId, session: newSession };
  agents.set(reopenId, newAgent);
  server.sessions.set(reopenId, { handle: { agent: newAgent, async dispose() {} } });
  ctx.emit('session/event', oldSession, usageEvent('fixture', 'm1'));
  assert.equal(server.lastUsageState.get(reopenId)?.rewoundSinceUsage, true);
  ctx.emit('session/event', newSession, usageEvent('fixture', 'm2'));
  assert.deepEqual(server.lastUsageState.get(reopenId), { provider: 'fixture', model: 'm2', rewoundSinceUsage: false });
});
