import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isHumanUserMessage } from '../dsh-bridge/lib/revert.js';

const modules = join(homedir(), '.npm-global/lib/node_modules');
const packages = process.env.DSH_PACKAGES_DIR
  ?? join(process.env.DSH_INSTALL_DIR ?? join(modules, '@deepseek-ai/dsh'), 'node_modules/@deepseek-ai');
const requireDsh = createRequire(resolve(packages, '../../package.json'));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.includes('/dsh-bridge/lib/')) {
      return { url: pathToFileURL(requireDsh.resolve(specifier)).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { WorkspaceRegistry } = requireDsh('@deepseek-ai/dsh-workspace');
const { installSubagentArchiveAdmission } = await import(join(packages, 'dsh-subagent/lib/types/archive-admission.js'));
const { installJobArchiveAdmission } = await import(join(packages, 'dsh-jobs/lib/types/archive-admission.js'));
const { registerSubagentArchiveTool } = await import('../dsh-bridge/lib/subagent-archive.js');
const { PaseoHarnessServer } = await import('../dsh-bridge/lib/server.js');

function archiveFixture(rows) {
  const stops = [];
  const agents = new Map(rows.map(({ id, parentId = 'root' }) => [id, {
    id, status: 'idle', cancel: () => stops.push(id),
    session: { id, header: { id, origin: 'subagent', parentSession: parentId } },
  }]));
  const listeners = new Map();
  let state = { archivedSessionIds: [], pinnedSessionIds: [] };
  let tool;
  const ctx = {
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    subagents: { listDescendants: async () => rows },
    tools: { register(definition) { tool = definition; } },
    logger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    get(name) { return this[name]; },
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(handler);
      return () => {};
    },
    waterfall(name, request, next) {
      return (listeners.get(name) ?? []).reduceRight(
        (tail, handler) => () => handler(request, tail), next,
      )();
    },
    parallel(name, request) {
      return Promise.all((listeners.get(name) ?? []).map((handler) => handler(request)));
    },
  };
  ctx.workspaceRegistry = {
    ctx,
    get archivedSessionIds() { return state.archivedSessionIds; },
    listStoredHeaders: async () => ctx.agents.list().map((agent) => agent.session.header),
    archiveSession: WorkspaceRegistry.prototype.archiveSession,
    stopSessionActivity: WorkspaceRegistry.prototype.stopSessionActivity,
    admitArchiveFollowUp: WorkspaceRegistry.prototype.admitArchiveFollowUp,
    requireState: () => state,
    setState: async (updated) => { state = updated; },
    sessionKnown: async (id) => agents.has(id),
    enqueueOperation: async (operation) => operation(),
  };
  installSubagentArchiveAdmission(ctx, () => undefined, () => undefined);
  installJobArchiveAdmission(ctx, {
    list: () => [{ owner: 'jobs', id: 'worker', status: 'running' }],
    kill: (id) => stops.push(id),
  });
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const rest = await next();
    if (agents.get(sessionId)?.status === 'running') return [{ kind: 'agent' }, ...rest];
    return sessionId === 'timer' ? [{ kind: 'schedule' }, ...rest] : rest;
  });
  ctx.on('workspace/session-stop', ({ sessionIds, sessionId }) => {
    for (const id of Array.isArray(sessionIds) ? sessionIds : [sessionId]) {
      if (id !== undefined) stops.push(`stop ${id}`);
    }
  });
  registerSubagentArchiveTool(ctx);
  assert.equal(tool.host, 'independent', 'archive_subagents must declare host: independent');
  const run = (args, extraExec = {}) => tool.execute(args, { agent: { session: { header: { id: 'root' } } }, ...extraExec });
  return { ctx, stops, run, tool };
}

test('archive_subagents honors exec.signal cancellation and skips external subagents', async () => {
  const { ctx, run } = archiveFixture([
    { kind: 'child', id: 'ext-1', mode: 'external' },
    { kind: 'child', id: 'local-1', mode: 'one-shot' },
  ]);
  const preview = await run({ scope: 'session', dryRun: true });
  assert.deepEqual(preview.archived, ['local-1']);
  assert.equal(preview.total, 1);

  const ac = new AbortController();
  ac.abort(new Error('cancelled-by-test'));
  await assert.rejects(
    run({ scope: 'session', dryRun: false }, { signal: ac.signal }),
    /cancelled-by-test|abort/i,
  );
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
});

for (const scope of ['session', 'all']) {
  test(`archive_subagents ${scope} respects descendant, job and schedule activity`, async () => {
    const { ctx, stops, run } = archiveFixture([
      { kind: 'child', id: 'parent' }, { kind: 'child', id: 'grandchild', parentId: 'parent' },
      { kind: 'child', id: 'jobs' }, { kind: 'child', id: 'timer' }, { kind: 'child', id: 'idle' },
    ]);
    ctx.agents.get('grandchild').status = 'running';
    const preview = await run({ scope });
    assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
    const result = await run({ scope, dryRun: false });
    assert.deepEqual(stops, []);
    assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['idle']);
    for (const report of [preview, result]) {
      assert.deepEqual(report.archived, ['idle']);
      assert.deepEqual(report.running, ['parent', 'grandchild', 'jobs', 'timer']);
      assert.deepEqual(report.failed, []);
    }
    assert.deepEqual((await run({ scope })).alreadyArchived, ['idle']);
  });
}

test('registry admission rechecks work starting during an earlier archive', async () => {
  const { ctx, run, stops } = archiveFixture(['first', 'later'].map((id) => ({ id, kind: 'child' })));
  assert.deepEqual((await run({})).archived, ['first', 'later']);
  ctx.on('workspace/session-archived', () => { ctx.agents.get('later').status = 'running'; });
  const result = await run({ dryRun: false });
  assert.deepEqual(stops, []);
  assert.deepEqual(result.archived, ['first']);
  assert.deepEqual(result.running, ['later']);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['first']);
});

test('a session that becomes active inside the registry operation is still refused', async () => {
  const { ctx, run, stops } = archiveFixture([{ id: 'later', kind: 'child' }]);
  ctx.workspaceRegistry.sessionKnown = async (id) => {
    ctx.agents.get(id).status = 'running';
    return true;
  };
  assert.deepEqual((await run({})).archived, ['later']);
  assert.deepEqual((await run({ dryRun: false })).running, ['later']);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
  assert.deepEqual(stops, []);
});

test('cyclic and unreadable branches fail closed while duplicate siblings are counted once', async () => {
  const { run, ctx } = archiveFixture([
    { id: 'cycle-one', kind: 'child', parentId: 'cycle-two' },
    { id: 'cycle-two', kind: 'child', parentId: 'cycle-one' },
    { id: 'parent', kind: 'child' }, { id: 'broken', kind: 'diagnostic', reason: 'corrupt', parentId: 'parent' },
    { id: 'sibling', kind: 'child' }, { id: 'sibling', kind: 'child' },
  ]);
  const result = await run({ dryRun: false });
  assert.equal(result.total, 4);
  assert.deepEqual(result.archived, ['sibling']);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['sibling']);
  assert.deepEqual(result.failed.map((entry) => entry.sessionId).sort(), ['broken', 'cycle-one', 'cycle-two', 'parent']);
});

test('an idle descendant owning a job or schedule protects its ancestors', async () => {
  for (const scope of ['all', 'session']) {
    const { ctx, run, stops } = archiveFixture([
      { id: 'parent', kind: 'child' }, { id: 'middle', kind: 'child', parentId: 'parent' },
      { id: 'jobs', kind: 'child', parentId: 'middle' }, { id: 'timer', kind: 'child', parentId: 'parent' },
    ]);
    for (const dryRun of [true, false]) {
      const result = await run({ scope, dryRun });
      assert.deepEqual(result.archived, []);
      assert.deepEqual(result.running, ['parent', 'middle', 'jobs', 'timer']);
      assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
      assert.deepEqual(stops, []);
    }
  }
});

test('activity read failure does not archive the affected branch or hide a usable sibling', async () => {
  const { ctx, run } = archiveFixture([
    { id: 'parent', kind: 'child' }, { id: 'uncertain', kind: 'child', parentId: 'parent' },
    { id: 'idle', kind: 'child' },
  ]);
  ctx.on('workspace/session-activity', ({ sessionId }, next) => {
    if (sessionId === 'uncertain') throw new Error('activity unavailable');
    return next();
  });
  for (const dryRun of [true, false]) {
    const result = await run({ dryRun });
    assert.deepEqual(result.archived, ['idle']);
    assert.ok(result.failed.some((entry) => entry.sessionId === 'uncertain' && /activity unavailable/.test(entry.error)));
    assert.ok(result.failed.some((entry) => entry.sessionId === 'parent' && /uncertain/.test(entry.error)));
  }
});

test('ordinary bridge archive refuses active sessions without stopping them', async () => {
  const { ctx, stops } = archiveFixture([{ kind: 'child', id: 'jobs' }]);
  const server = new PaseoHarnessServer(ctx, {}, {});
  const result = await server.applyArchived({ sessionId: 'jobs' }, true);
  assert.deepEqual(stops, []);
  assert.equal(result.available, false);
  assert.match(result.error.message, /active.*job/);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
});

test('catalog diagnostics survive preview, execution and rendering', async () => {
  const diagnostics = ['corrupt', 'unavailable', 'unsupported'].map((reason) => ({
    kind: 'diagnostic', id: `branch-${reason}`, reason,
  }));
  for (const ids of [[], ['ok']]) {
    const { run, tool, ctx } = archiveFixture([...diagnostics, ...ids.map((id) => ({ kind: 'child', id }))]);
    for (const dryRun of [true, false]) {
      const result = await run({ dryRun });
      assert.equal(result.total, ids.length);
      assert.deepEqual(result.archived, ids);
      assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, dryRun ? [] : ids);
      assert.equal(result.failed.length, diagnostics.length);
      const rendered = tool.output.render({}, result)[0].text;
      for (const { id, reason } of diagnostics) {
        assert.ok(result.failed.some((entry) => entry.sessionId === id && entry.error.includes(reason)));
        assert.ok(rendered.includes(id));
      }
    }
  }
});

test('Paseo formatter and parser agree with bridge prompt receipts, DSH messages and rewind eligibility', async () => {
  const cli = process.env.PASEO_CLI_ROOT ?? join(modules, '@getpaseo/cli');
  const host = await import(join(cli, 'node_modules/@getpaseo/server/dist/server/server/agent/agent-messages/envelope.js'));
  const sessionId = 'fixture';
  let delivered;
  const agent = { id: sessionId, followup(message) { delivered = message; } };
  const server = new PaseoHarnessServer({ agents: { get: () => agent }, on: () => () => {} }, {}, {});
  server.initializedSessions.add(sessionId);
  server.getOrCreateSession = async () => ({ handle: { agent } });
  const text = (value) => ({ type: 'text', text: value });
  const image = { type: 'image', attachment: 'fixture' };
  const schedule = host.formatSystemNotificationPrompt('  定时提醒🌐\n');
  const peer = { kind: 'agent-message', agentId: 'a&b', title: '"<peer>"', serverId: 'local' };
  const messages = [schedule, ...[
    peer,
    { ...peer, kind: 'agent-notification', event: 'finished' },
    { kind: 'change-request-update', url: 'https://example.org/change?one=1&two=2' },
  ].map((source) => host.formatAgentMessage({ id: source.kind, source, text: `🧭\n${schedule}` }))];
  const quoted = host.prepareAgentMessage(schedule, undefined, 'human').prompt;
  const legacy = '<paseo-system version="1" kind="agent-message" message-id="a" source-agent-id="b">\nHi\n</paseo-system>';
  const cases = [
    ...messages.map((message) => [text(message)]),
    host.envelopeMessage([text('with image'), image], peer, 'media').prompt,
    [text(messages.join('\n\n'))], [text(schedule), image, text(messages[1])],
    [text(legacy)], [text(legacy), text(legacy)], [text(quoted)], [text(quoted), image, text(schedule)],
    [text(schedule), text(quoted)], [text('please explain'), text(schedule)],
    [text(schedule.replace(/length="\d+"/, 'length="1"'))], [image],
  ];
  for (const contentBlocks of cases) {
    const submitted = contentBlocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const parsed = host.parseAgentMessages(submitted);
    const expected = parsed?.every((message) => message.source !== null) ? 'paseo' : 'user';
    const receipt = await server.prompt({ sessionId, contentBlocks });
    assert.equal(receipt.sourceKind, expected, submitted);
    assert.equal(delivered.source.kind, expected);
    assert.deepEqual(delivered.content, contentBlocks);
    assert.equal(isHumanUserMessage({ type: 'user/message', data: delivered }), expected === 'user');
  }
});
