/**
 * The Paseo bridge profile app: command-line and stdin-lifetime provider for
 * the stdio JSON-RPC surface that Paseo drives.
 *
 * Mirrors the shipped `dsh-sdk-app` bundle so `--help` starts no transport and
 * stdin EOF binds to a bounded shutdown.
 *
 * @module dsh-paseo-bridge
 */
import { Command } from 'commander';
import { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { exitOnStdinEnd, parseCmdline } from '@deepseek-ai/dsh-cmdline';
import { PaseoTransport } from './transport.js';
import { PaseoHarnessServer } from './server.js';
import { registerApprovalAnswerer } from './approval.js';
import { isHumanUserMessage } from './revert.js';
import { isDelegatedSession } from './snapshot-owners.js';
import { registerSessionHeader } from './session-headers.js';

export { registerSessionHeader };

/** Stable Cordis plugin name. */
export const name = 'paseo-bridge';
/** Command-line and agent-factory services this app composes over. */
export const inject = ['cmdlineArgs', 'agents'];
export const Config = Schema.object({
  profile: Schema.string().default('paseo'),
  /**
   * Provider id -> adapter module the bridge loads on demand when the profile
   * composes no adapter for that provider.
   *
   * The default covers a bare `dsh-base` bundle, which ships without the hosted
   * DeepSeek adapter. Override or extend it when your route needs an adapter
   * your bundle does not include; a provider absent from this map fails with an
   * explanation rather than being guessed at.
   */
  adapters: Schema.dict(Schema.string()).default({
    'deepseek-official': '@deepseek-ai/dsh-llm-deepseek-api-key',
  }),
});

function paseoCommand(profile) {
  return new Command()
    .name(`dsh --profile ${profile}`)
    .description('Serve the Paseo bridge over stdio JSON-RPC.')
    .helpOption('-h, --help', 'show this help')
    .addHelpText(
      'after',
      `
Example:
  dsh --profile ${profile}     serve one Paseo bridge runtime until its client disconnects
`,
    );
}

/** Accept a Paseo bridge invocation, bind EOF, and claim stdio. */
export function apply(ctx, config = {}) {
  const program = paseoCommand(config.profile ?? 'paseo');
  program.action(() => {
    exitOnStdinEnd(ctx, 'paseo-bridge.stdin');
    startBridge(ctx, config);
  });
  parseCmdline(ctx, program);
}

function normalizeAnswer(result) {
  if (result !== null && typeof result === 'object' && Array.isArray(result.answers)) {
    return { answers: result.answers };
  }
  throw new Error('paseo bridge: the client returned a malformed question answer');
}

function startBridge(ctx, config = {}) {
  const transport = new PaseoTransport(process.stdin, process.stdout, {
    onFailure: () => { void disposeAndExit(1); },
  });
  const server = new PaseoHarnessServer(ctx, transport, { adapters: config.adapters ?? {} });
  registerSessionHeader(ctx);
  // Per-session Paseo identity as managed `DSH_*` shell facts. `ctx.shellEnv` is
  // DSH's public extension point for this (the web app registers `DSH_WEB_URL`
  // the same way); the resolver reads the identity table by the execution's own
  // DSH session id and answers `{}` when that session has no row, so a session
  // without an identity never sees another one's agent/workspace.
  ctx.inject(['shellEnv'], (scope) => {
    scope.shellEnv.register({
      name: 'paseo-identity',
      variables: {
        DSH_PASEO_AGENT_ID: { description: 'Paseo agent id of the session this shell runs for (per agent).' },
        DSH_PASEO_AGENT_CWD: { description: 'Paseo agent working directory of the session this shell runs for.' },
        DSH_PASEO_WORKSPACE_ID: { description: 'Paseo workspace id of the session this shell runs for, when it belongs to one.' },
        DSH_PASEO_AGENT_PROVIDER: { description: 'Paseo provider id injected per session (e.g. by Paseo Hub).' },
        DSH_PASEO_AGENT_MODE: { description: 'Paseo agent mode injected per session (e.g. by Paseo Hub).' },
        DSH_PASEO_HUB_CONFIG_JSON: { description: 'Paseo Hub trigger/environment configuration JSON for this execution.' },
        DSH_BB_THREAD_STORAGE: { description: 'Per-session thread storage directory injected by Paseo plugins (e.g. genui).' },
        DSH_PASEO_THREAD_STORAGE: { description: 'Per-session Paseo thread storage directory injected by Paseo plugins (e.g. genui).' },
      },
      resolve: (execution) => server.identityEnvForExecution(execution),
    });
  });
  const rootFiber = ctx[Context.root].fiber;

  // File snapshots for the rewind's file rollback. DSH dispatches the tool
  // lifecycle through the same event bus plugins use; these listeners only read
  // the editing tools' arguments/results and never change execution. They are
  // scoped through the `fs` service so the backend is composed before any tool
  // can run, and each listener defers to `next()` exactly as the shipped tool
  // policies do.
  ctx.inject(['fs'], (scope) => {
    scope.on('fs/observed', (target, _state, exec) => {
      server.recordObservedFsMutation(target, exec);
    });
    scope.on('tools/execute', async (exec, next) => {
      // The ticket is taken BEFORE the snapshot so a rewind that starts in this
      // window either waits for this write or refuses to plan without it. Every
      // exit from here must release it: the success path through `post-execute`
      // / `result`, and both failure paths below.
      await server.beginFileMutation(exec);
      try {
        // A freeze that landed while `enter` was waiting leaves this execution
        // cancelled rather than admitted; honour that before touching the file.
        exec.signal?.throwIfAborted();
        await server.captureFileBeforeTool(exec);
        return await next();
      } catch (error) {
        if (server.ownsFileMutation(exec)) server.dropFileTool(exec);
        server.finishFileMutation(exec);
        throw error;
      }
    });
    scope.on('tools/post-execute', async (exec, result, next) => {
      // An execution that was never admitted has no snapshot to commit; it must
      // not run the commit path, which would look for a pending entry nobody made.
      if (!server.ownsFileMutation(exec)) return next();
      try {
        await server.commitFileTool(exec, result);
      } finally {
        // `finally`, not after the await: a throwing commit must not leave the
        // ticket held, or every later rewind on this root would block.
        server.finishFileMutation(exec);
      }
      return next();
    });
    scope.on('tools/result', (exec) => {
      // Fires for failures and cancellations too, and may arrive after
      // `post-execute` already released the ticket — `finishFileMutation` is
      // identity-guarded and idempotent, so calling it unconditionally is right.
      if (server.ownsFileMutation(exec)) server.dropFileTool(exec);
      server.finishFileMutation(exec);
    });
  });
  // The bash call's own `description` titles the jobs pill row. It has to be
  // read here: `exec.arguments` is the only place the pair (command,
  // description) is visible at once, and `JobView` carries no call id to join
  // them later. Scoped to the tool runtime rather than `fs`, because this has
  // nothing to do with file snapshots.
  ctx.inject(['tools'], (scope) => {
    scope.on('tools/execute', async (exec, next) => {
      server.rememberToolDescription(exec);
      return next();
    });
  });
  let exitTask;

  const disposeAndExit = (code) => {
    exitTask ??= (async () => {
      await Promise.allSettled([transport.flush()]);
      await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())]);
      process.exit(code);
    })();
    return exitTask;
  };

  transport.onRequest(async (method, params) => {
    // Every method reads services the profile mounts asynchronously
    // (`workspaceRegistry`, `sessionPersistence`, adapters). Waiting only for
    // `initialize` left every other method racing the loader: a one-shot probe
    // never sends `initialize`, so its `paseo/archive` arrived before
    // `@deepseek-ai/dsh-workspace` was mounted and was answered with "this DSH
    // runtime composes no workspace registry". `loader.await()` is idempotent,
    // so gating every request on it is the honest fix — a method is never
    // answered from a half-composed runtime.
    await ctx.get('loader')?.await();
    const result = await server.handleRequest(method, params);
    if (method === 'shutdown') {
      setImmediate(() => {
        void disposeAndExit(0);
      });
    }
    return result;
  });

  ctx.effect(() => {
    transport.start();
    const offApproval = registerApprovalAnswerer(ctx, server, transport);

    // DSH -> Paseo. A settings document the composer is currently showing
    // changed (the user toggled it here, or another writer — the DSH web UI —
    // touched the same profile patch). The plugin re-reads the runtime value and
    // republishes `session.config` for every open session; the value is global
    // to the profile, so every conversation must show the same switch state.
    // Namespaces this bridge never advertised are filtered out: the settings
    // service emits for all volatile entries, and waking the plugin for a row
    // that was never drawn would be pure churn.
    const offSettings = ctx.on('settings/document-updated', (ns) => {
      if (!server.settingsNamespaceTracked(ns)) return;
      transport.notify('paseo/settings/changed', { ns });
    });

    // DSH -> Paseo. Every human message is a file-layer boundary: a tracked
    // file may have been changed by bash or another external process since its
    // latest journal record, and the rewind must keep that change instead of
    // restoring over it. Injected user-role messages and rewind markers are not
    // human turns, and a delegated session has no message a human can rewind —
    // both are filtered before the async scan is started.
    const offFileBoundary = ctx.on('session/event', (session, event) => {
      if (!isHumanUserMessage(event)) return;
      if (isDelegatedSession(session)) return;
      void server.reconcileFileBoundary(session, event);
    });

    // DSH -> Paseo. Root-context registration matches how the shipped ACP
    // adapter claims `approval/request`; each listener answers only for the
    // sessions this server owns and otherwise delegates down the waterfall.
    // Must win the waterfall before dsh-web-app's `dsh-api-remotes` listener,
    // which is loaded earlier in the paseo profile and enqueues every
    // `user-questions/request` for a DSH Web client. With no such client the
    // queue never settles, so the Paseo provider would never see the question.
    const offQuestions = ctx.on('user-questions/request', (request, next) => {
      const agent = request.agent;
      if (agent === undefined) return next();
      const sessionId = String(agent.session.id);
      if (!server.owns(sessionId)) return next();
      return transport
        .request(
          'paseo/question',
          {
            sessionId,
            callId: request.wait?.callId === undefined ? null : String(request.wait.callId),
            timed: request.wait?.timed === true,
            questions: request.questions,
          },
          request.signal,
        )
        .then(normalizeAnswer);
    }, { prepend: true });

    return async () => {
      offQuestions();
      offApproval();
      offSettings();
      offFileBoundary();
      await server.shutdown();
      transport.close();
    };
  }, 'paseo-bridge.serve');
}
