import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
