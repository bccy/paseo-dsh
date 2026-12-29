/** Actual client entry/stream-stats registrations, without mounting React UI. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { resolvePluginBuild } = require('./plugin-build.cjs');
const build = resolvePluginBuild(process.argv[2], '.dbg-timeline-kinds');
const fromBuild = createRequire(path.join(build, 'index.client.js'));
const entrySource = fs.readFileSync(path.join(build, 'index.client.js'), 'utf8');
const noop = () => {};
function evaluate(source, filename, require) {
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + source + '\n})', { console }, { filename })(require, module, module.exports);
  return module.exports;
}
function readKinds(source) {
  const kinds = [];
  const client = {
    addTimelineTransformer() { return noop; },
    addTimelineRenderer(spec) {
      assert.match(spec.kind, /^[a-z][a-z0-9-]*$/, `invalid timeline kind: ${spec.kind}`);
      assert.equal(typeof spec.Component, 'function', `timeline renderer ${spec.kind} Component must be a function (not React.memo object)`);
      kinds.push(spec.kind);
      return noop;
    },
    // The screen and sidebar registrations are not timeline kinds; they only
    // need to be accepted so the entry body runs to the renderer registrations.
    addScreen(spec) {
      assert.equal(typeof spec.Component, 'function', `screen ${spec.id} Component must be a function`);
      return noop;
    },
    addSettingsScreen(spec) {
      assert.equal(typeof spec.Component, 'function', `settings screen ${spec.id} Component must be a function`);
      return noop;
    },
    addSidebarHeaderItem(spec) {
      assert.equal(typeof spec.Component, 'function', `sidebar header item ${spec.id} Component must be a function`);
      return noop;
    },
    addSidebarFooterItem(spec) {
      assert.equal(typeof spec.Component, 'function', `sidebar footer item ${spec.id} Component must be a function`);
      return noop;
    },
    addWorkspaceRowBadgeItem(spec) {
      assert.equal(typeof spec.Component, 'function', `workspace badge ${spec.id} Component must be a function`);
      return noop;
    },
    addWorkspacePanel(spec) {
      assert.equal(typeof spec.Component, 'function', `workspace panel ${spec.id} Component must be a function`);
      return noop;
    },
    addCommandCenterItem() { return noop; },
    addComposerItem() { return noop; },
    addComposerPill() { return { update: noop, remove: noop }; },
    addSlashCommand() { return noop; },
    addChatFooterItem() { return noop; },
    addAttachmentSource() { return noop; },
    addAgentPanel() { return noop; },
    playAudio() { return Promise.resolve(); },
    rpc() { return Promise.resolve({ status: 'ready', values: {} }); },
    i18n: { locale: 'en', t: (_m, key) => key },
    paseo: {},
  };
  const requireClient = (id) => {
    if (id === './client/antigravity') {
      const file = path.join(build, 'client/antigravity/index.js');
      const requireAg = (name) => {
        if (name === '@getpaseo/plugin/client') return { useTranslation: () => ({ t: (k) => k }) };
        if (name === '@getpaseo/plugin/client/ui') return { WorkspaceRowBadge: () => null };
        if (name === 'react-native') return {};
        if (name === './AntigravityTab') return { AntigravityTabContent: () => null };
        if (name === './artifacts') return { ARTIFACTS_PANEL_ID: 'artifacts', artifactsAttachmentSource: {}, createArtifactsView: () => ({ ArtifactsPanel: () => null }) };
        if (name === './backgroundTasksFooter') return { BackgroundTasksFooter: () => null };
        if (name === './compactTool') return { CompactToolRow: () => null };
        if (name === './agents') return { observeAgents: () => ({ stop: noop, useNotifications: noop, subscribe: () => noop, workspaceRunningSubagents: () => new Map(), notify: noop }) };
        if (name === './composer') return { ComposerAccount: () => null };
        if (name === './messages') return { errorMessage: String, messages: { message: (k) => ({ key: k }) } };
        if (name === './sidebar') return { QuotaSidebarItem: () => null };
        if (name === './subagents') return { SUBAGENT_PANEL_ID: 'subagents', SUBAGENT_SCREEN_ID: 'antigravity-subagents', createSubagentViews: () => ({ open: noop, makePopover: () => () => null, SubagentCardRow: () => null, SubagentCheckRow: () => null, SubagentsPanel: () => null, SubagentsScreen: () => null }) };
        if (name === './switchingFooter') return { makeAccountSwitchingFooter: () => () => null };
        if (name === './timeline') return { FallbackNote: () => null };
        if (name === './transform') {
          const txFile = path.join(build, 'client/antigravity/transform.js');
          return fromBuild(txFile);
        }
        return createRequire(file)(name);
      };
      return evaluate(fs.readFileSync(file, 'utf8'), file, requireAg);
    }
    if (id === './client/genui') {
      const file = path.join(build, 'client/genui/index.js');
      const requireGenUi = (name) => {
        if (name === 'react-native') return {};
        if (name === './gallery') {
          return {
            GenUiConsoleTab: () => null,
          };
        }
        if (name === './live-ui') {
          return {
            GenUiBuildingRow: () => null,
            LiveUi: () => null,
            SpecBlockView: () => null,
            TimelineBlockItem: () => null,
            TimelineTextItem: () => null,
          };
        }
        if (name === './queue-pill') return { registerQueuePills: () => noop };
        if (name === './settings') return { GenUiSettingsScreen: () => null };
        if (name === '../console-screen') return { CONSOLE_SCREEN_ID: 'dsh-console', requestConsoleTab: noop };
        return createRequire(file)(name);
      };
      return evaluate(fs.readFileSync(file, 'utf8'), file, requireGenUi);
    }
    if (id === './client/stream-stats') {
      const file = path.join(build, 'client/stream-stats.js');
      const requireStats = createRequire(file);
      return evaluate(fs.readFileSync(file, 'utf8'), file, (name) => {
        if (name === 'react-native') return {};
        if (name === './row-entrance') return { RowEntrance: ({ children }) => children };
        return requireStats(name);
      });
    }
    if (id === './client/rewind-notice-live') return { startRewindLiveMonitor: () => noop };
    if (id === './client/custom-themes') return { contributeCustomThemes: () => noop };
    if (id === './client/document-preview') return { contributeDocumentPreview: () => noop };
    if (id === './client/subagent-live') return { bindSubagentLiveClient: () => noop };
    if (id === './client/timeline-style-store') return { publishTimelineStyle: noop };
    if (id === './client/console-diagnostics') return { ConsoleDiagnosticsSection: () => null };
    if (id === './client/console-usage') return { ConsoleUsageTab: () => null };
    if (id === './client/console-pricing') return { PricingDialog: () => null };
    if (id === './client/console-heatmap') return { ConsoleHeatmap: () => null };
    if (id === './client/console-screen') {
      return {
        CONSOLE_SCREEN_ID: 'dsh-console',
        DshConsoleScreen: () => null,
        defaultConsoleTab: () => 'usage',
        requestConsoleTab: noop,
      };
    }
    if (id === './client/paseo-mark-svg') return { PASEO_MARK_SVG: '<svg/>' };
    if (id === './client/use-locale') {
      return {
        useLocaleText: () => ({ console: { title: 'Console' } }),
        useCurrentLocale: () => 'zh-CN',
      };
    }
    if (id === './client/dsh-plugins-page') return { DshPluginsPage: () => null, DshPluginsContent: () => null };
    if (id === './client/dsh-plugins-icon') return { PluginsIcon: () => null };
    if (id === './client/settings-screen') {
      return {
        DISPLAY_SETTINGS_ID: 'timeline-style',
        contributeDisplaySettingsCommand: () => noop,
        contributeTimelineSettings: () => noop,
        registerWithLiveTitle: (_label, titleOf, register) => register(titleOf()),
      };
    }
    // The entry runs `installFatalGuard()` on load and registers the screen and
    // sidebar item through `guardCleanup`; none of that is a timeline kind, but
    // the module itself imports React Native, which plain node cannot load.
    if (id === './client/dsh-plugins-guard') {
      return {
        installFatalGuard: noop,
        report: noop,
        guardCleanup: (_label, run) => {
          try {
            return run();
          } catch {
            return noop;
          }
        },
      };
    }
    if (id === '@getpaseo/plugin/client/ui') return { SidebarRow: () => null };
    if (/^\.\/client\/(goal-pill|jobs-pill|team-pill|workspace-badges)$/.test(id)) {
      // These register composer/side-bar surfaces, not timeline kinds.
      return new Proxy({}, { get: () => () => noop });
    }
    if (id === './client/newest') return { yieldRowPulse: noop };
    if (id === './client/app-active') return { isAppActiveNow: () => true, subscribeAppActive: () => noop };
    if (id === './client/row-entrance') return { retainRowEntranceObservers: () => noop, disposeRowEntranceObservers: noop };
    if (/^\.\/client\/(assistant-stream|error-notice|inline-thinking|rewind-notice|todo-timeline|tool-call)$/.test(id)) {
      return {
        StreamingAssistantMessage: () => null,
        ErrorNotice: () => null,
        InlineThinking: () => null,
        RewindNotice: () => null,
        TodoTimelineRow: () => null,
        InlineToolCall: () => null,
      };
    }
    return fromBuild(id);
  };
  const cleanup = evaluate(source, path.join(build, 'index.client.js'), requireClient).default(client);
  cleanup();
  return kinds;
}
assert.deepEqual(
  readKinds(entrySource).sort(),
  [
    'dsh-thinking',
    'dsh-assistant-stream',
    'dsh-error-notice',
    'dsh-todo',
    'dsh-tool',
    'dsh-rewind-notice',
    'dsh-stream-stats',
    'antigravity-fallback',
    'antigravity-subagent',
    'antigravity-subagents-check',
    'antigravity-compact-tool',
    'genui-block',
    'genui-text',
  ].sort(),
);
assert(entrySource.includes('dsh-thinking'), 'mutation must reach the actual renderer registration');
assert.throws(() => readKinds(entrySource.replaceAll('dsh-thinking', 'Invalid-kind')), /invalid timeline kind/, 'an invalid registered kind must be rejected');
console.log('timeline kinds: real registrations and invalid-kind mutation passed');
