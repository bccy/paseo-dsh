/**
 * 会话状态机回归：回合统计、配置提交顺序、modes 单源、子会话标题闸门与
 * prompt 失败后的回合收尾。
 *
 * 运行编译后的真实 `DshSession`，只替换它的进程传输（`acquireProcess` 返回一个
 * 记录调用的假 `DshProcess`），所以断言打在事件/状态层：不 spawn 进程、不连
 * daemon、不读凭据、不写真实 `~/.dsh`。
 *
 * 覆盖 2026-11-02 全量审查登记在 `plugin-session` 的六条（编号按 lane 报告）：
 *
 *   1. S-07 / S02（会话侧）：`configState().modes` 必须来自 catalog 的同一份清单。
 *      构造函数收到 `modes` 后原样回发；profile 不组合 plan-mode 时，持久化的
 *      `mode: "plan"` 不能重新出现在会话配置里，`configure` 也不能乐观地先提交。
 *   2. S-03：`configure` 必须先等后端回执再提交本地状态。先前 mode / effort 都是
 *      先写本地再 await，后端拒绝后 `configState()` 仍报新值；model 分支还会在
 *      await 前清空上下文占用，被拒后界面从有数字变成空。
 *   3. S-04：切模型只换 route，`#thinkingOption` 没跟着回执走。切到不声明思考档位
 *      的模型后后端已清空 effort，`configState()` 仍报旧档位。
 *   4. S-01 / S05：`prompt()` 在发 RPC 前预置 `#turnId`，而 `#onStatus("running")`
 *      只在 `#turnId === null` 时重置工具/统计。第二个回合的 `toolCalls` 于是累加
 *      两个回合，且取消的回合会改写上一回合已经显示的统计行。
 *   5. S-02：prompt RPC 在 running 已发出后失败时，catch 无条件清空 `#turnId`，
 *      已发出的 `session.turn started` 永远等不到终态。只有「started 尚未发出」
 *      时才允许丢弃预置 id；没 start 的失败仍须清掉，否则留下幽灵回合 id。
 *   6. S-06 / S07：`#flushPendingChildren` 缺少 label 条件，任何一次与它无关的
 *      flush（另一个带标题的子会话到达、root ready）都会把还没有标题的子会话
 *      提前打开——而 `session.opened` 是该子会话唯一的标题通道，之后到达的
 *      descriptor 无法更正。
 *
 * 每一条都先失败于未修版本（报告里带修前红日志），修后通过；断言全部读
 * `DshSession` 自己发出的事件或 `configState()`，不读源码文本。
 *
 * 用法：node harness/session-state-check.cjs [编译输出目录]
 *
 * 不给目录时自动编译到 `paseo-plugin/.dbg-session-state`（见
 * `harness/plugin-build.cjs`：产物必须在仓库内，否则 node 从 /tmp 向上找不到
 * `paseo-plugin/node_modules`）。
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolvePluginBuild } = require('./plugin-build.cjs');

const compiled = resolvePluginBuild(process.argv[2], '.dbg-session-state');
const { DshSession } = require(path.join(compiled, 'server/session.js'));
const { ASSISTANT_DELTA_EVENT } = require(path.join(compiled, 'server/timeline.js'));

const MODES_BUILD_ONLY = [{ id: 'build', label: 'Build', description: 'Build' }];
const MODES_BUILD_PLAN = [
  { id: 'build', label: 'Build', description: 'Build' },
  { id: 'plan', label: 'Plan', description: 'Plan' },
];
/** alpha declares two efforts; beta declares none — the S04 model switch target. */
const MODELS = [
  {
    id: 'fixture/alpha',
    label: 'Alpha',
    description: 'fixture',
    thinkingOptions: [
      { id: 'high', label: 'High' },
      { id: 'low', label: 'Low' },
    ],
  },
  { id: 'fixture/beta', label: 'Beta', description: 'fixture' },
];

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${label}`);
    console.log(`        ${String(error?.message ?? error).split('\n').join('\n        ')}`);
  }
}

/**
 * The transport stand-in.
 *
 * Only the methods `DshSession` actually reaches are implemented, each answering
 * the shape `dsh-process.ts` documents. Failures are injectable **once** so a
 * test can prove a refused call commits nothing: `configError` / `planError`
 * throw on the next call, `failPromptAfterRunning` makes `prompt()` emit the
 * running status first and then throw (the real failure shape behind S-02).
 */
class FakeProcess {
  constructor() {
    this.attached = new Map();
    this.planWrites = [];
    this.configWrites = [];
    this.prompts = [];
    this.snapshot = { available: true, contextWindow: 64000, usedTokens: 1024 };
    this.configError = null;
    this.planError = null;
    this.planReceipt = null;
    this.failPromptAfterRunning = false;
    this.failPromptBeforeRunning = false;
  }
  async start() {}
  async shutdown() {}
  kill() {}
  setHandlers() {}
  async attachSession(sessionId, handlers) {
    this.attached.set(sessionId, handlers);
  }
  async closeSession(sessionId) {
    this.attached.delete(sessionId);
  }
  async usage() {
    return this.snapshot;
  }
  async setConfig(_sessionId, changes) {
    this.configWrites.push(changes);
    if (this.configError !== null) {
      const error = this.configError;
      this.configError = null;
      throw error;
    }
    return {
      provider: changes.provider ?? 'fixture',
      model: changes.model ?? 'fixture/alpha',
      reasoningEffort: changes.reasoningEffort ?? null,
      preset: null,
    };
  }
  async setPlan(_sessionId, active) {
    this.planWrites.push(active);
    if (this.planError !== null) {
      const error = this.planError;
      this.planError = null;
      throw error;
    }
    return this.planReceipt ?? { active, pending: false };
  }
  async setPermission() {
    return { available: true, current: null, presets: [] };
  }
  async prompt(sessionId) {
    this.prompts.push(sessionId);
    const handlers = this.attached.get(sessionId);
    if (this.failPromptBeforeRunning) {
      this.failPromptBeforeRunning = false;
      throw new Error('the runtime refused the prompt');
    }
    handlers.onStatus('running', sessionId);
    if (this.failPromptAfterRunning) {
      this.failPromptAfterRunning = false;
      throw new Error('transport request timed out after the turn started');
    }
    return { messageId: `m-${this.prompts.length}` };
  }
  async cancel() {}
  async commands() {
    return [];
  }
  async permission() {
    return { available: false };
  }
  async presets() {
    return { available: false };
  }
  async revert() {
    return undefined;
  }
  async setArchived() {
    return { available: true };
  }
  async runCommand() {
    return { kind: 'success' };
  }
  async waitForExit() {
    return true;
  }
}

let sessionSeq = 0;
/**
 * Build one session over its own recorded transport.
 *
 * `modes` is always passed explicitly: it is the catalog's list, which is the
 * point of the first section (the production caller in `provider.ts` passes the
 * same `display.defaults.modes` it publishes as the catalog).
 */
function makeSession(overrides = {}) {
  sessionSeq += 1;
  const sessionId = overrides.sessionId ?? `state-check-${sessionSeq}`;
  const events = [];
  const logs = [];
  const transport = new FakeProcess();
  const session = new DshSession({
    sessionId,
    cwd: '/work',
    env: {},
    route: overrides.route ?? { provider: 'fixture', model: 'alpha', reasoningEffort: 'high' },
    mode: overrides.mode ?? 'build',
    modes: overrides.modes ?? MODES_BUILD_PLAN,
    models: overrides.models ?? MODELS,
    thinkingOptions: [],
    metrics: overrides.metrics ?? false,
    subsession: overrides.subsession ?? false,
    ...(overrides.agentId === undefined ? {} : { agentId: overrides.agentId }),
    emit: (event) => events.push(event),
    log: (line) => logs.push(line),
    acquireProcess: async () => ({ process: transport, reused: false }),
    releaseProcess: () => {},
  });
  const handlers = () => {
    const set = transport.attached.get(sessionId);
    if (set === undefined) throw new Error(`session ${sessionId} never attached its handlers`);
    return set;
  };
  return { session, transport, events, logs, handlers };
}

/** Emit one DSH session event through the attached handler set. */
function emitEvent(set, event) {
  set.onEvent({ event });
}
/** Emit one event for a native child session (the payload names it). */
function emitChildEvent(set, sessionId, event) {
  set.onEvent({ sessionId, event });
}
/** Emit the transient stream snapshot that starts a step's stats row. */
function emitDelta(set, turn, step) {
  emitEvent(set, {
    type: ASSISTANT_DELTA_EVENT,
    data: { turn, step, startedAt: Date.now() - 200, firstTextAt: Date.now() - 100 },
  });
}
/**
 * Emit the durable assistant message for one step (the stats row is published here).
 *
 * `options.time` is the event envelope's settle timestamp and `options.stream`
 * DSH's compact timed chunk list; the real `assistant/message` carries both. A
 * step whose live frames the plugin never saw (no `emitDelta`) still has a
 * durable first-token time in `stream`, which is exactly the shape the stats row
 * must not be published for.
 */
function emitAssistant(set, turn, step, options = {}) {
  emitEvent(set, {
    type: 'assistant/message',
    ...(options.time === undefined ? {} : { time: options.time }),
    data: {
      turn,
      step,
      message: { id: `am-${turn}-${step}`, content: [{ type: 'text', text: `answer ${turn}.${step}` }] },
      usage: { inputTokens: 10, outputTokens: 5 },
      ...(options.stream === undefined ? {} : { stream: options.stream }),
    },
  });
}
/** One timed text delta, the compact shape `assistantStreamFirstTokenTime` reads. */
function timedStream(firstTokenAt) {
  return [{ type: 'chunk', time: firstTokenAt, chunk: { type: 'text-delta', text: 'hi' } }];
}
function emitToolCall(set, callId) {
  emitEvent(set, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command: 'echo hi' } } });
}
function emitToolResult(set, callId) {
  emitEvent(set, {
    type: 'tool/result',
    data: { toolCallId: callId, message: { content: [{ type: 'text', text: 'hi' }] } },
  });
}
function emitTurnEnd(set, turn, kind) {
  emitEvent(set, { type: 'turn/end', data: { turn, reason: { kind } } });
}

/** The newest plugin item of the collapsed stats row (`stream-stats:<turn>:<step>`). */
function latestStatsRow(events) {
  return events
    .filter((event) => event.type === 'timeline.item' && event.item?.kind === 'dsh-stream-stats')
    .at(-1);
}
/** Every collapsed stats row item published so far. */
function statsRows(events) {
  return events.filter((event) => event.type === 'timeline.item' && event.item?.kind === 'dsh-stream-stats');
}
function statsRowById(events, id) {
  return events
    .filter((event) => event.type === 'timeline.item' && event.item?.id === id)
    .at(-1);
}

const promptInput = (text) => ({
  clientMessageId: `p-${text}`,
  delivery: 'auto',
  input: { type: 'message', content: [{ type: 'text', text }] },
});

(async () => {
  // -------------------------------------------------------------------------
  // 1. S-07 / S02: the catalog is the single source of the advertised modes.
  // -------------------------------------------------------------------------
  console.log('the catalog is the single source of advertised modes (S-07 / S02)');
  {
    const { session, transport, logs } = makeSession({
      sessionId: 'modes-build-only',
      modes: MODES_BUILD_ONLY,
      // Paseo persisted plan from before the profile lost plan-mode.
      mode: 'plan',
    });
    check('a persisted plan mode does not re-advertise a hidden Plan', () => {
      assert.equal(session.configState().mode, 'build');
      assert.deepEqual(session.configState().modes.map((mode) => mode.id), ['build']);
      assert.ok(logs.some((line) => /plan mode is not advertised/.test(line)), `logs=${JSON.stringify(logs)}`);
    });
    await session.open();
    check('open does not ask the runtime for a plan capability it does not advertise', () => {
      assert.deepEqual(transport.planWrites, []);
    });
    check('configure refuses plan with the advertised list instead of committing it', async () => {
      await assert.rejects(session.configure({ mode: 'plan' }), /not available in this profile/);
      assert.equal(session.configState().mode, 'build');
    });
    await session.close();

    const plan = makeSession({ sessionId: 'modes-plan', modes: MODES_BUILD_PLAN, mode: 'plan' });
    await plan.session.open();
    check('an advertised plan mode is reported and reconciled on open', () => {
      assert.deepEqual(plan.session.configState().modes.map((mode) => mode.id), ['build', 'plan']);
      assert.equal(plan.session.configState().mode, 'plan');
      assert.deepEqual(plan.transport.planWrites, [true]);
    });
    // While a turn is open DSH *queues* the switch: `active` still reports the
    // logged state and `pending` carries the accepted selection. The composer
    // must show the accepted pick, not snap back as if it were refused.
    plan.transport.planReceipt = { active: false, pending: true };
    await plan.session.configure({ mode: 'plan' });
    check('a queued plan selection is reported as the accepted mode', () => {
      assert.equal(plan.session.configState().mode, 'plan');
    });
    plan.transport.planReceipt = null;
    await plan.session.configure({ mode: 'build' });
    check('a committed mode switch follows the runtime receipt', () => {
      assert.equal(plan.session.configState().mode, 'build');
    });
    await plan.session.close();
  }

  // -------------------------------------------------------------------------
  // 2. S-03: commit only after the runtime's receipt.
  // -------------------------------------------------------------------------
  console.log('configuration commits only after the runtime confirms it (S-03)');
  {
    const { session, transport, events } = makeSession({ sessionId: 'config-reject' });
    await session.open();
    await session.refreshUsage();
    const usageBefore = events.filter((event) => event.type === 'session.usage').at(-1)?.usage;
    check('precondition: the context readout is populated before a rejected switch', () => {
      assert.equal(usageBefore?.contextWindowUsedTokens, 1024);
    });

    transport.configError = new Error('the runtime refused the route');
    await assert.rejects(session.configure({ model: 'fixture/beta' }));
    check('a refused model switch keeps the previous model', () => {
      assert.equal(session.configState().model, 'fixture/alpha');
    });
    check('a refused model switch does not wipe the known context readout', () => {
      const usageAfter = events.filter((event) => event.type === 'session.usage').at(-1)?.usage;
      assert.deepEqual(usageAfter, usageBefore);
    });

    transport.configError = new Error('the runtime refused the effort');
    await assert.rejects(session.configure({ thinkingOption: 'low' }));
    check('a refused thinking option is not committed locally', () => {
      assert.equal(session.configState().thinkingOption, 'high');
    });

    transport.planError = new Error('plan mode is not mounted in this profile');
    await assert.rejects(session.configure({ mode: 'plan' }));
    check('a refused plan mode is not committed locally', () => {
      assert.equal(session.configState().mode, 'build');
    });
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 3. S-04: switching model re-reads the effort from the receipt.
  // -------------------------------------------------------------------------
  console.log('a model switch takes the thinking option from the receipt (S-04)');
  {
    const { session } = makeSession({ sessionId: 'model-effort' });
    await session.open();
    check('precondition: the fixture session starts with an effort', () => {
      assert.equal(session.configState().thinkingOption, 'high');
    });
    await session.configure({ model: 'fixture/beta' });
    check('switching to a model without efforts clears the advertised thinking option', () => {
      assert.equal(session.configState().model, 'fixture/beta');
      assert.equal(session.configState().thinkingOption, undefined);
      assert.deepEqual(session.configState().thinkingOptions, []);
    });
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 4. S-01 / S05: per-turn counters reset when the turn actually starts.
  // -------------------------------------------------------------------------
  console.log('per-turn tool counters reset on the running status (S-01 / S05)');
  {
    const { session, handlers, events } = makeSession({ sessionId: 'turn-stats' });
    await session.open();
    const set = handlers();

    // Turn 1: no tools, one assistant message -> a stats row with toolCalls 0.
    await session.prompt(promptInput('one'));
    emitDelta(set, 1, 1);
    emitAssistant(set, 1, 1);
    emitTurnEnd(set, 1, 'completed');
    set.onStatus('idle', 'turn-stats');
    const row1 = latestStatsRow(events);
    check('precondition: turn 1 publishes a stats row with no tool calls', () => {
      assert.equal(row1?.item?.data?.toolCalls, 0);
    });

    // Turn 2: one tool, then the turn is cancelled before settling any step. Its
    // tool count must not leak into turn 1's already-shown row.
    await session.prompt(promptInput('two'));
    emitToolCall(set, 'call-2');
    emitToolResult(set, 'call-2');
    emitTurnEnd(set, 2, 'aborted');
    set.onStatus('idle', 'turn-stats');
    check('a cancelled second turn does not rewrite the first turn\'s stats row', () => {
      const rewritten = statsRowById(events, row1.item.id);
      assert.equal(rewritten?.item?.data?.toolCalls, 0);
    });

    // Turn 3: one tool and one settled step. Its own row counts only this turn.
    await session.prompt(promptInput('three'));
    emitToolCall(set, 'call-3');
    emitToolResult(set, 'call-3');
    emitDelta(set, 3, 1);
    emitAssistant(set, 3, 1);
    emitTurnEnd(set, 3, 'completed');
    set.onStatus('idle', 'turn-stats');
    check('the third turn counts only its own tool calls', () => {
      assert.equal(latestStatsRow(events)?.item?.data?.toolCalls, 1);
    });
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 5. S-02: a prompt failure after `started` keeps the turn and closes it.
  // -------------------------------------------------------------------------
  console.log('a prompt that fails after the turn started still ends that turn (S-02)');
  {
    const { session, transport, handlers, events } = makeSession({ sessionId: 'prompt-fail-late' });
    await session.open();
    const set = handlers();
    transport.failPromptAfterRunning = true;
    await session.prompt(promptInput('late-fail'));
    const started = events.filter((event) => event.type === 'session.turn' && event.state === 'started');
    check('precondition: the started turn was announced before the prompt failed', () => {
      assert.equal(started.length, 1);
      assert.ok(
        events.some((event) => event.type === 'session.prompt_result' && event.result?.type === 'failed'),
        'the prompt failure is still reported',
      );
    });
    set.onStatus('idle', 'prompt-fail-late');
    check('the idle status still closes the turn it opened (one terminal, same id)', () => {
      const terminals = events.filter((event) => event.type === 'session.turn' && event.state !== 'started');
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].turnId, started[0].turnId);
    });

    // The other half of the fix: a prompt that failed BEFORE a turn started must
    // still discard the id it issued, or the next successful prompt would inherit
    // a ghost turn id.
    transport.failPromptBeforeRunning = true;
    await session.prompt(promptInput('early-fail'));
    const startedAfterEarlyFailure = events.filter(
      (event) => event.type === 'session.turn' && event.state === 'started',
    );
    check('a prompt that failed before starting announces no turn', () => {
      assert.equal(startedAfterEarlyFailure.length, 1);
    });
    await session.prompt(promptInput('recovered'));
    check('the next successful prompt opens a fresh turn id, not the failed one', () => {
      const starts = events.filter((event) => event.type === 'session.turn' && event.state === 'started');
      assert.equal(starts.length, 2);
      assert.equal(starts[1].turnId, 'turn:p-recovered');
      assert.notEqual(starts[1].turnId, 'turn:p-early-fail');
    });
    set.onStatus('idle', 'prompt-fail-late');
    await session.close();

    // The same failure shape on the slash-skill path: a `command` prompt the
    // catalog did not mark as a runtime command is forwarded as a `/name`
    // message through its own try/catch, and that catch had the same
    // unconditional `#turnId = null`.
    const skill = makeSession({ sessionId: 'prompt-fail-skill' });
    await skill.session.open();
    const skillSet = skill.handlers();
    skill.transport.failPromptAfterRunning = true;
    await skill.session.prompt({
      clientMessageId: 's1',
      delivery: 'auto',
      input: { type: 'command', name: 'skill-x', arguments: '' },
    });
    const skillStarts = skill.events.filter((event) => event.type === 'session.turn' && event.state === 'started');
    check('precondition: the skill prompt started a turn before failing', () => {
      assert.equal(skillStarts.length, 1);
    });
    skillSet.onStatus('idle', 'prompt-fail-skill');
    check('a failed slash-skill prompt still closes the turn it started', () => {
      const terminals = skill.events.filter((event) => event.type === 'session.turn' && event.state !== 'started');
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].turnId, skillStarts[0].turnId);
    });
    await skill.session.close();
  }

  // -------------------------------------------------------------------------
  // 6. S-06 / S07: only a labelled child (or a timed-out wait) opens on flush.
  // -------------------------------------------------------------------------
  console.log('flush keeps a label-less child held for its own descriptor (S-06 / S07)');
  {
    const { session, handlers, events } = makeSession({
      sessionId: 'flush-root',
      subsession: true,
      agentId: 'agent-1',
    });
    await session.open();
    const set = handlers();
    // Root not ready yet: both notices are held on the root gate.
    set.onChildOpened({ sessionId: 'child-labelled', parentSessionId: 'flush-root', label: 'Labelled L' });
    set.onChildOpened({ sessionId: 'child-late', parentSessionId: 'flush-root' });
    // An unrelated flush (the root becoming ready) must not release the untitled
    // child: the only title it will ever have is the one on its own `opened`.
    session.markRootReady();
    const opened = () => events.filter((event) => event.type === 'session.opened');
    check('the labelled child opens on root ready', () => {
      assert.deepEqual(opened().map((event) => event.sessionId), ['agent-1:sub:child-labelled']);
    });
    check('the label-less child is not opened by an unrelated flush', () => {
      assert.equal(
        opened().some((event) => event.sessionId === 'agent-1:sub:child-late'),
        false,
        JSON.stringify(opened().map((event) => event.sessionId)),
      );
    });

    emitChildEvent(set, 'child-late', { type: 'subagent/descriptor', data: { label: 'Late L' } });
    const late = opened().find((event) => event.sessionId === 'agent-1:sub:child-late');
    check('the descriptor opens the held child with its real title', () => {
      assert.ok(late !== undefined, JSON.stringify(opened().map((event) => event.sessionId)));
      assert.equal(late.title, 'Late L');
    });
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 7. the collapsed stats row appears only for a step with a 首字.
  // -------------------------------------------------------------------------
  console.log('the collapsed stats row appears only for a step with a first token');
  {
    const { session, handlers, events } = makeSession({ sessionId: 'stats-first-token' });
    await session.open();
    const set = handlers();
    await session.prompt(promptInput('stats'));

    // Step 1: a live snapshot observed the first token, so the durable message
    // has both ends of the wait. The row exists and carries the measured 首字.
    const startedAt = Date.now();
    emitEvent(set, {
      type: ASSISTANT_DELTA_EVENT,
      data: { turn: 1, step: 1, startedAt, firstTextAt: startedAt + 40 },
    });
    emitAssistant(set, 1, 1, { time: startedAt + 400, stream: timedStream(startedAt + 40) });
    const row1 = latestStatsRow(events);
    check('precondition: a step with a live first token publishes its measured row', () => {
      assert.equal(row1?.item?.id, 'stream-stats:1:1');
      assert.equal(row1?.item?.data?.firstTokenMs, 40);
      assert.equal(statsRows(events).length, 1);
    });

    // Step 2: only the durable message — no live snapshot ever observed this
    // step's first token. The durable stream names the token but the wait has no
    // start, so the row would show no 首字; it must not be published at all.
    const step2At = Date.now();
    emitAssistant(set, 1, 2, { time: step2At, stream: timedStream(step2At - 30) });
    check('a step without a live first token publishes no stats row', () => {
      assert.equal(
        statsRows(events).length,
        1,
        JSON.stringify(statsRows(events).map((event) => event.item.id)),
      );
    });

    // The turn's own settlement republishes the accumulated tool totals on the
    // last row that has a 首字 — never on the unmeasured step.
    emitTurnEnd(set, 1, 'completed');
    check('turn/end republishes the last measured row, not the unmeasured step', () => {
      const latest = latestStatsRow(events);
      assert.equal(
        latest?.item?.id,
        'stream-stats:1:1',
        JSON.stringify(statsRows(events).map((event) => event.item.id)),
      );
      assert.equal(typeof latest?.item?.data?.firstTokenMs, 'number');
      assert.equal(latest?.item?.data?.toolCalls, 0);
    });

    // A context refresh has the same "republish the last row" shape (`:1359`);
    // it must refresh the measured row instead of resurrecting an unmeasured one.
    await session.refreshUsage();
    check('a context refresh keeps republishing the measured row', () => {
      const latest = latestStatsRow(events);
      assert.equal(
        latest?.item?.id,
        'stream-stats:1:1',
        JSON.stringify(statsRows(events).map((event) => event.item.id)),
      );
      assert.equal(latest?.item?.data?.contextUsed, 1024);
    });
    check('every published stats row carries a measured first token', () => {
      const missing = statsRows(events).filter(
        (event) => typeof event.item.data?.firstTokenMs !== 'number',
      );
      assert.equal(missing.length, 0, JSON.stringify(missing.map((event) => event.item.data)));
    });
    set.onStatus('idle', 'stats-first-token');
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 8. a live window from an aborted turn must not time the next turn's step.
  // -------------------------------------------------------------------------
  console.log('a new turn does not inherit the previous turn\'s live first-token window');
  {
    const { session, handlers, events } = makeSession({ sessionId: 'stats-stale-window' });
    await session.open();
    const set = handlers();
    await session.prompt(promptInput('stale-one'));
    // The step's live frames arrive, then the turn is cancelled before its
    // durable `assistant/message` settles — the window stays un-consumed.
    const abortedAt = Date.now();
    emitEvent(set, {
      type: ASSISTANT_DELTA_EVENT,
      data: { turn: 1, step: 1, startedAt: abortedAt, firstTextAt: abortedAt + 40 },
    });
    emitTurnEnd(set, 1, 'aborted');
    set.onStatus('idle', 'stats-stale-window');
    check('precondition: the aborted step published no stats row', () => {
      assert.equal(statsRows(events).length, 0);
    });

    // The next turn's step has a durable first token but no live snapshot of its
    // own. Reusing the previous turn's window would fabricate a 首字, so this
    // step must publish nothing.
    await session.prompt(promptInput('stale-two'));
    const nextAt = Date.now();
    emitAssistant(set, 2, 1, { time: nextAt, stream: timedStream(nextAt - 30) });
    check('a step with no live window of its own publishes no stats row', () => {
      assert.equal(
        statsRows(events).length,
        0,
        JSON.stringify(statsRows(events).map((event) => event.item)),
      );
    });
    set.onStatus('idle', 'stats-stale-window');
    await session.close();
  }

  // -------------------------------------------------------------------------
  // 9. retry and same-step usage accounting match DSH token-meter live & replay.
  // -------------------------------------------------------------------------
  console.log('retry and same-step usage accounting match DSH token-meter live and on replay');
  {
    const { historyEvents } = await import('../dsh-bridge/lib/image-host-path.js');
    const metricVal = (metrics, label) => metrics?.find((entry) => entry.label === label)?.value;
    const textChunk = (time, text) => ({ type: 'chunk', time, chunk: { type: 'text-delta', text } });
    const usageChunk = (time, usage) => ({ type: 'chunk', time, chunk: { type: 'usage', usage } });

    const runLiveAndReplay = async (tag, rows, { emitDeltaOnMessage = true } = {}) => {
      const live = makeSession({ sessionId: `usage-live-${tag}`, metrics: true });
      await live.session.open();
      const set = live.handlers();
      set.onStatus('running', live.session.id);
      for (const row of rows) {
        if (emitDeltaOnMessage && row.type === 'assistant/message') {
          emitDelta(set, row.data.turn ?? 1, row.data.step ?? 1);
        }
        emitEvent(set, row);
      }
      set.onStatus('idle', live.session.id);
      const liveSessionMetrics = live.events.filter((e) => e.type === 'session.metrics').at(-1)?.metrics;
      const liveTurnMetrics = live.events.filter((e) => e.type === 'session.turn' && e.state === 'completed').at(-1)?.metrics;
      const liveUsage = live.events.filter((e) => e.type === 'session.usage').at(-1)?.usage;
      const liveStats = latestStatsRow(live.events)?.item?.data;
      await live.session.close();

      const projected = historyEvents({ get() {} }, rows);
      const replay = makeSession({ sessionId: `usage-replay-${tag}`, metrics: true });
      replay.transport.history = async () => ({ available: true, events: projected });
      await replay.session.open();
      await replay.session.replayHistory();
      const replaySessionMetrics = replay.events.filter((e) => e.type === 'session.metrics').at(-1)?.metrics;
      const replayTurnMetrics = replay.events.filter((e) => e.type === 'session.turn' && e.state === 'completed').at(-1)?.metrics;
      await replay.session.close();

      return { liveSessionMetrics, liveTurnMetrics, liveUsage, liveStats, replaySessionMetrics, replayTurnMetrics, projected };
    };

    const base = Date.now() - 5_000;
    const attemptUsage = { inputTokens: 100, outputTokens: 8, cacheReadTokens: 12, totalTokens: 120 };
    const finalUsage = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };

    // 9a. Retried step (`llm/retry-started` between attempt and final message): 120 + 50 = 170, 1 step.
    const retriedRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: base, data: { turn: 1, step: 1 } },
      {
        type: 'assistant/attempt',
        seq: 2,
        time: base + 100,
        data: {
          turn: 1,
          step: 1,
          stream: [
            textChunk(base + 50, 'partial'),
            usageChunk(base + 80, { inputTokens: 10, outputTokens: 1 }),
            usageChunk(base + 100, attemptUsage),
          ],
        },
      },
      { type: 'llm/retry', seq: 3, time: base + 105, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } },
      { type: 'llm/retry-started', seq: 4, time: base + 110, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } },
      {
        type: 'assistant/message',
        seq: 5,
        time: base + 300,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', id: 'a1', source: { provider: 'fixture', model: 'alpha' }, content: [{ type: 'text', text: 'OK' }] },
          stream: [textChunk(base + 150, 'OK'), usageChunk(base + 300, finalUsage)],
          usage: finalUsage,
        },
      },
      { type: 'turn/end', seq: 6, time: base + 320, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const retried = await runLiveAndReplay('retried', retriedRows);
    check('retried step accumulates attempt + final usage live and on replay without duplicating step count', () => {
      assert.equal(retried.liveStats?.sessionTokens, 170);
      assert.equal(retried.liveStats?.steps, 1);
      assert.equal(metricVal(retried.liveSessionMetrics, 'Tokens'), '140 ↑ · 18 ↓');
      assert.equal(metricVal(retried.replaySessionMetrics, 'Tokens'), '140 ↑ · 18 ↓');
      assert.equal(metricVal(retried.liveTurnMetrics, 'Tokens'), '140 ↑ · 18 ↓');
      assert.equal(metricVal(retried.replayTurnMetrics, 'Tokens'), '140 ↑ · 18 ↓');
      assert.equal(metricVal(retried.liveTurnMetrics, 'Steps'), undefined);
      assert.equal(metricVal(retried.replayTurnMetrics, 'Steps'), undefined);
    });

    // 9b. Same-step replacement (no `llm/retry-started`, or mismatched step): final replaces attempt -> 50.
    const replacedRows = retriedRows.filter((r) => r.type !== 'llm/retry' && r.type !== 'llm/retry-started');
    const replaced = await runLiveAndReplay('replaced', replacedRows);
    check('same-step update without llm/retry-started replaces previous attempt usage', () => {
      assert.equal(replaced.liveStats?.sessionTokens, 50);
      assert.equal(metricVal(replaced.liveSessionMetrics, 'Tokens'), '40 ↑ · 10 ↓');
      assert.equal(metricVal(replaced.replaySessionMetrics, 'Tokens'), '40 ↑ · 10 ↓');
      assert.equal(metricVal(replaced.liveTurnMetrics, 'Tokens'), '40 ↑ · 10 ↓');
      assert.equal(metricVal(replaced.replayTurnMetrics, 'Tokens'), '40 ↑ · 10 ↓');
    });

    const mismatchedRetryRows = retriedRows.map((r) =>
      r.type === 'llm/retry-started' ? { ...r, data: { ...r.data, step: 2 } } : r,
    );
    const mismatched = await runLiveAndReplay('mismatched-retry', mismatchedRetryRows);
    check('mismatched llm/retry-started does not split the active step slot', () => {
      assert.equal(mismatched.liveStats?.sessionTokens, 50);
      assert.equal(metricVal(mismatched.liveSessionMetrics, 'Tokens'), '40 ↑ · 10 ↓');
      assert.equal(metricVal(mismatched.replaySessionMetrics, 'Tokens'), '40 ↑ · 10 ↓');
    });

    // 9c. Multiple retries + no-usage attempt + stream-only usage fallback on assistant/message.
    const multiRetryRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      {
        type: 'assistant/attempt',
        seq: 1,
        time: base + 100,
        data: { turn: 1, step: 1, stream: [usageChunk(base + 100, { inputTokens: 100, outputTokens: 10 })] },
      },
      { type: 'llm/retry-started', seq: 2, time: base + 120, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } },
      {
        type: 'assistant/attempt',
        seq: 3,
        time: base + 150,
        data: { turn: 1, step: 1, stream: [textChunk(base + 140, 'no usage')] },
      },
      { type: 'llm/retry-started', seq: 4, time: base + 180, data: { turn: 1, step: 1, retryId: 'r1', retry: 2 } },
      {
        type: 'assistant/attempt',
        seq: 5,
        time: base + 220,
        data: { turn: 1, step: 1, usage: { inputTokens: 60, outputTokens: 5 } }, // legacy top-level usage on attempt
      },
      { type: 'llm/retry-started', seq: 6, time: base + 250, data: { turn: 1, step: 1, retryId: 'r1', retry: 3 } },
      {
        type: 'assistant/message',
        seq: 7,
        time: base + 400,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', id: 'a-multi', content: [{ type: 'text', text: 'finally ok' }] },
          stream: [textChunk(base + 300, 'finally ok'), usageChunk(base + 400, { inputTokens: 40, outputTokens: 15 })],
        },
      },
      { type: 'turn/end', seq: 8, time: base + 420, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const multi = await runLiveAndReplay('multi-retry', multiRetryRows);
    check('multiple retries, no-usage attempt, legacy attempt usage and message stream fallback agree live and on replay', () => {
      assert.equal(multi.liveStats?.sessionTokens, 230);
      assert.equal(multi.liveStats?.steps, 1);
      assert.equal(multi.liveStats?.inputTokens, 40);
      assert.equal(multi.liveStats?.outputTokens, 15);
      assert.equal(multi.liveUsage?.inputTokens, 40);
      assert.equal(multi.liveUsage?.outputTokens, 15);
      assert.equal(metricVal(multi.liveSessionMetrics, 'Tokens'), '200 ↑ · 30 ↓');
      assert.equal(metricVal(multi.replaySessionMetrics, 'Tokens'), '200 ↑ · 30 ↓');
      assert.equal(metricVal(multi.liveTurnMetrics, 'Tokens'), '200 ↑ · 30 ↓');
      assert.equal(metricVal(multi.replayTurnMetrics, 'Tokens'), '200 ↑ · 30 ↓');
    });

    // 9d. Zero-usage same-step replacement clears previous attempt tokens live and on replay.
    const zeroReplaceRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      {
        type: 'assistant/attempt',
        seq: 1,
        time: base + 100,
        data: { turn: 1, step: 1, stream: [usageChunk(base + 100, attemptUsage)] },
      },
      {
        type: 'assistant/message',
        seq: 2,
        time: base + 200,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', id: 'a-zero', content: [{ type: 'text', text: 'zero' }] },
          stream: [textChunk(base + 150, 'zero')],
          usage: { inputTokens: 0, outputTokens: 0 },
        },
      },
      { type: 'turn/end', seq: 3, time: base + 220, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const zeroReplaced = await runLiveAndReplay('zero-replace', zeroReplaceRows);
    check('same-step zero-usage message replaces previous attempt tokens to zero live and on replay', () => {
      assert.equal(zeroReplaced.liveStats?.sessionTokens, undefined);
      assert.equal(metricVal(zeroReplaced.liveSessionMetrics, 'Tokens'), undefined);
      assert.equal(metricVal(zeroReplaced.replaySessionMetrics, 'Tokens'), undefined);
      assert.equal(metricVal(zeroReplaced.liveTurnMetrics, 'Tokens'), undefined);
      assert.equal(metricVal(zeroReplaced.replayTurnMetrics, 'Tokens'), undefined);
    });

    // 9e. Legacy unkeyed assistant messages (missing turn/step) accumulate independently without overwriting.
    const unkeyedRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      {
        type: 'assistant/message',
        seq: 1,
        time: base + 100,
        data: { message: { role: 'assistant', id: 'u1', content: [{ type: 'text', text: 'one' }] }, usage: { inputTokens: 20, outputTokens: 5 } },
      },
      {
        type: 'assistant/message',
        seq: 2,
        time: base + 200,
        data: { message: { role: 'assistant', id: 'u2', content: [{ type: 'text', text: 'two' }] }, usage: { inputTokens: 30, outputTokens: 7 } },
      },
      { type: 'turn/end', seq: 3, time: base + 220, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const unkeyed = await runLiveAndReplay('unkeyed', unkeyedRows);
    check('legacy assistant messages missing turn/step accumulate independently live and on replay', () => {
      assert.equal(unkeyed.liveStats?.sessionTokens, 62);
      assert.equal(metricVal(unkeyed.liveSessionMetrics, 'Tokens'), '50 ↑ · 12 ↓');
      assert.equal(metricVal(unkeyed.replaySessionMetrics, 'Tokens'), '50 ↑ · 12 ↓');
    });

    // 9f. Failed attempt only (no assistant/message) still reports session.metrics live and on replay.
    const attemptOnlyRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      {
        type: 'assistant/attempt',
        seq: 1,
        time: base + 100,
        data: { turn: 1, step: 1, stream: [usageChunk(base + 100, attemptUsage)] },
      },
      { type: 'turn/end', seq: 2, time: base + 120, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } },
    ];
    const attemptOnly = await runLiveAndReplay('attempt-only', attemptOnlyRows, { emitDeltaOnMessage: false });
    check('attempt-only failed turn still updates session.metrics live and on replay with 0 steps', () => {
      assert.equal(metricVal(attemptOnly.liveSessionMetrics, 'Tokens'), '100 ↑ · 8 ↓');
      assert.equal(metricVal(attemptOnly.replaySessionMetrics, 'Tokens'), '100 ↑ · 8 ↓');
      assert.equal(metricVal(attemptOnly.liveSessionMetrics, 'Steps'), undefined);
      assert.equal(metricVal(attemptOnly.replaySessionMetrics, 'Steps'), undefined);
    });

    // 9g. Interleaved unkeyed legacy usage preserves active keyed slot for both replacement and zero-clear;
    // malformed usage (negative, fractional, non-safe integer) never pollutes or zeros out valid usage.
    const interleavedReplaceRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      { type: 'assistant/attempt', seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, attemptUsage)] } },
      { type: 'assistant/message', seq: 2, time: base + 150, data: { message: { role: 'assistant', id: 'u-mid', content: [{ type: 'text', text: 'legacy' }] }, usage: { inputTokens: 25, outputTokens: 5 } } },
      // Malformed same-step attempt must NOT pollute or zero out the active (1, 1) slot.
      { type: 'assistant/attempt', seq: 3, time: base + 170, data: { turn: 1, step: 1, stream: [usageChunk(base + 170, { inputTokens: -1, outputTokens: 0 })] } },
      { type: 'assistant/attempt', seq: 4, time: base + 180, data: { turn: 1, step: 1, stream: [usageChunk(base + 180, { inputTokens: 1.5, outputTokens: 2 })] } },
      { type: 'assistant/attempt', seq: 5, time: base + 190, data: { turn: 1, step: 1, stream: [usageChunk(base + 190, { inputTokens: Number.MAX_SAFE_INTEGER + 2, outputTokens: 2 })] } },
      { type: 'assistant/message', seq: 6, time: base + 220, data: { turn: 1, step: 1, message: { role: 'assistant', id: 'a-keyed', content: [{ type: 'text', text: 'ok' }] }, usage: finalUsage } },
      { type: 'turn/end', seq: 7, time: base + 240, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const interleavedReplace = await runLiveAndReplay('interleaved-replace', interleavedReplaceRows);
    check('interleaved unkeyed row preserves keyed slot and malformed samples never pollute valid usage', () => {
      assert.equal(interleavedReplace.liveStats?.sessionTokens, 80);
      assert.equal(metricVal(interleavedReplace.liveSessionMetrics, 'Tokens'), '65 ↑ · 15 ↓');
      assert.equal(metricVal(interleavedReplace.replaySessionMetrics, 'Tokens'), '65 ↑ · 15 ↓');
    });

    const interleavedZeroRows = [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      { type: 'assistant/attempt', seq: 1, time: base + 100, data: { turn: 1, step: 1, stream: [usageChunk(base + 100, attemptUsage)] } },
      { type: 'assistant/message', seq: 2, time: base + 150, data: { message: { role: 'assistant', id: 'u-mid', content: [{ type: 'text', text: 'legacy' }] }, usage: { inputTokens: 25, outputTokens: 5 } } },
      { type: 'assistant/message', seq: 3, time: base + 220, data: { turn: 1, step: 1, message: { role: 'assistant', id: 'a-zero', content: [{ type: 'text', text: 'zero' }] }, usage: { inputTokens: 0, outputTokens: 0 } } },
      { type: 'turn/end', seq: 4, time: base + 240, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const interleavedZero = await runLiveAndReplay('interleaved-zero', interleavedZeroRows);
    check('interleaved unkeyed row survives same-step zero-replacement of surrounding keyed slot', () => {
      assert.equal(interleavedZero.liveStats?.sessionTokens, 30);
      assert.equal(metricVal(interleavedZero.liveSessionMetrics, 'Tokens'), '25 ↑ · 5 ↓');
      assert.equal(metricVal(interleavedZero.replaySessionMetrics, 'Tokens'), '25 ↑ · 5 ↓');
    });

    // 9h. Live llm/retry-started clears matching #streamStats so a retry without a new
    // timed text delta cannot borrow the abandoned attempt's startedAt/firstTokenAt.
    const { LOCALE, metricsLabels } = require(path.join(compiled, 'server/locale.js'));
    const L = metricsLabels(LOCALE);

    // Case 1: old delta -> matching retry-started -> no new timed delta on second attempt -> no stats row, no TTFT/Model time.
    {
      const s = makeSession({ sessionId: 'retry-clear-stream-stats', metrics: true });
      await s.session.open();
      const set = s.handlers();
      set.onStatus('running', s.session.id);
      const t0 = Date.now() - 2_000;
      emitEvent(set, { type: ASSISTANT_DELTA_EVENT, data: { turn: 1, step: 1, startedAt: t0, firstTextAt: t0 + 80 } });
      emitEvent(set, { type: 'assistant/attempt', time: t0 + 200, data: { turn: 1, step: 1, stream: [usageChunk(t0 + 200, attemptUsage)] } });
      emitEvent(set, { type: 'llm/retry-started', time: t0 + 500, data: { turn: 1, step: 1, retryId: 'r1', retry: 1 } });
      // Second attempt only produced reasoning/tool (no firstTextAt delta) and settled.
      emitEvent(set, { type: ASSISTANT_DELTA_EVENT, data: { turn: 1, step: 1, startedAt: t0 + 500 } });
      emitAssistant(set, 1, 1, { time: t0 + 900, stream: timedStream(t0 + 600) });
      emitTurnEnd(set, 1, 'completed');
      set.onStatus('idle', s.session.id);
      const turnMetrics = s.events.filter((e) => e.type === 'session.turn' && e.state === 'completed').at(-1)?.metrics;
      check('matching llm/retry-started clears prior #streamStats when next attempt has no timed delta', () => {
        assert.equal(statsRows(s.events).length, 0);
        assert.equal(metricVal(turnMetrics, L.ttft), undefined);
        assert.equal(metricVal(turnMetrics, L.modelTime), undefined);
      });
      await s.session.close();
    }

    // Case 2: mismatched llm/retry-started preserves #streamStats for the active step.
    {
      const s = makeSession({ sessionId: 'retry-mismatch-stream-stats', metrics: true });
      await s.session.open();
      const set = s.handlers();
      set.onStatus('running', s.session.id);
      const t0 = Date.now() - 2_000;
      emitEvent(set, { type: ASSISTANT_DELTA_EVENT, data: { turn: 1, step: 1, startedAt: t0, firstTextAt: t0 + 80 } });
      emitEvent(set, { type: 'llm/retry-started', time: t0 + 200, data: { turn: 1, step: 2, retryId: 'r-other', retry: 1 } });
      emitAssistant(set, 1, 1, { time: t0 + 500, stream: timedStream(t0 + 80) });
      emitTurnEnd(set, 1, 'completed');
      set.onStatus('idle', s.session.id);
      const row = latestStatsRow(s.events);
      const turnMetrics = s.events.filter((e) => e.type === 'session.turn' && e.state === 'completed').at(-1)?.metrics;
      check('mismatched llm/retry-started keeps the active step #streamStats intact', () => {
        assert.equal(row?.item?.data?.firstTokenMs, 80);
        assert.equal(metricVal(turnMetrics, L.modelTime), '0.5s');
      });
      await s.session.close();
    }

    // Case 3: normal second attempt with its own timed delta uses the new window, not the first attempt's.
    {
      const s = makeSession({ sessionId: 'retry-new-window-stream-stats', metrics: true });
      await s.session.open();
      const set = s.handlers();
      set.onStatus('running', s.session.id);
      const t0 = Date.now() - 4_000;
      emitEvent(set, { type: ASSISTANT_DELTA_EVENT, data: { turn: 1, step: 1, startedAt: t0, firstTextAt: t0 + 500 } });
      emitEvent(set, { type: 'assistant/attempt', time: t0 + 800, data: { turn: 1, step: 1, stream: [usageChunk(t0 + 800, attemptUsage)] } });
      emitEvent(set, { type: 'llm/retry-started', time: t0 + 2_000, data: { turn: 1, step: 1, retryId: 'r2', retry: 1 } });
      emitEvent(set, { type: ASSISTANT_DELTA_EVENT, data: { turn: 1, step: 1, startedAt: t0 + 2_000, firstTextAt: t0 + 2_120 } });
      emitAssistant(set, 1, 1, { time: t0 + 2_600, stream: timedStream(t0 + 2_120) });
      emitTurnEnd(set, 1, 'completed');
      set.onStatus('idle', s.session.id);
      const row = latestStatsRow(s.events);
      const turnMetrics = s.events.filter((e) => e.type === 'session.turn' && e.state === 'completed').at(-1)?.metrics;
      check('second attempt with its own timed delta reports the new firstTokenMs and modelTime', () => {
        assert.equal(row?.item?.data?.firstTokenMs, 120);
        assert.equal(metricVal(turnMetrics, L.modelTime), '0.6s');
      });
      await s.session.close();
    }
  }

  console.log(`\n  ${passed}/${passed + failed} passed`);
  if (failed > 0) {
    console.log(`  ${failed} FAILED`);
    process.exitCode = 1;
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
