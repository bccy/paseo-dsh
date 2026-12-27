/**
 * Per-agent tab visibility tracking built strictly on Paseo's public
 * `workspaceLayout` API.
 *
 * Why this exists:
 * Paseo keeps recent workspace tabs mounted inside `<RetainedPanel active={false}>`
 * (`display: "none"`) and freezes their stream props at the moment the user
 * switches away (`useRetainedValue`). Without tab-level visibility, timeline
 * rows frozen mid-stream (`phase: "streaming"`) keep driving `requestAnimationFrame`
 * loops, 100 ms duration ticks, native shared clocks, translation requests, and
 * 1.5–3 s RPC polls for an off-screen tab that the user cannot see.
 *
 * Design invariants:
 * - **Zero `@getpaseo/plugin`, `zod`, `react-native`, or `./app-active` imports**:
 *   safe under every isolated offline Node harness (including tests that load
 *   `agent-activity-monitor.ts` without stubbing `react-native`, and tests that
 *   mock `./app-active` with only `{ useAppActive }`).
 * - **One shared layout subscription per active workspace**: ref-counted and
 *   released immediately when the last live row/poller in that workspace
 *   settles or unmounts.
 * - **Conservative fallback (zero false pauses / zero lock-to-false)**: when no
 *   host is registered, an agent's workspace is unknown, layout is empty,
 *   `layout.subscribe` is missing/throws, or the agent is not in the workspace's
 *   open tab list, visibility defaults to `true`.
 * - **Multi-pane & sheet aware**: desktop split panes keep every pane's
 *   `activeTabId` visible; phone modal sheets (`paneId === null`) focus only
 *   the top sheet tab so covered background tabs pause immediately and resume
 *   the instant the sheet closes.
 * - **Known host boundaries (0.22.4)**: `workspaceLayout(wsId)` only reports
 *   state internal to that workspace; web/desktop multi-workspace deck retention,
 *   desktop split-pane maximize/focus mode, and distinguishing compact overlay
 *   vs desktop dock explorer are not exposed on public SDK yet and conservatively
 *   stay `true`. Plugin screens (`addScreen`, e.g. the subagents screen) are not
 *   layout tabs and receive no focus prop, so they are gated by app state only.
 *
 * @module dsh-paseo/client/agent-visibility
 */
import { useEffect, useRef, useState } from "react";

export interface VisibilityLayoutPane {
  readonly id: string;
  readonly kind: string;
  readonly activeTabId: string | null;
}

export interface VisibilityLayoutTab {
  readonly id: string;
  readonly paneId: string | null;
  readonly panelId: string;
  readonly params: Readonly<Record<string, string | number | undefined>>;
}

export interface VisibilityLayoutState {
  readonly panes: readonly VisibilityLayoutPane[];
  readonly tabs: readonly VisibilityLayoutTab[];
  readonly focusedPaneId: string | null;
  readonly focusedTabId: string | null;
}

export interface VisibilityWorkspaceLayout {
  get(): VisibilityLayoutState;
  subscribe(listener: () => void): () => void;
}

export interface AgentVisibilityHost {
  getWorkspaceLayout(workspaceId: string): VisibilityWorkspaceLayout | null | undefined;
}

export interface AppActiveSource {
  isAppActiveNow(): boolean;
  subscribeAppActive(listener: (active: boolean) => void): () => void;
}

export interface CombinedAgentVisibilityBridge {
  isAppActiveNow(agentId?: string): boolean;
  subscribeAgentActive(agentId: string, listener: (active: boolean) => void): () => void;
}

interface WorkspaceSubscription {
  readonly workspaceId: string;
  layout: VisibilityWorkspaceLayout;
  unsubscribe: () => void;
  state: VisibilityLayoutState | null;
}

interface SubscriberRecord {
  readonly agentId: string | undefined;
  readonly listener: (visible: boolean) => void;
  lastVisible: boolean;
}

const PROVIDER_SUBAGENT_PREFIX = "provider:";
const MAX_AGENT_WORKSPACES = 2_000;
const FAILED_SUBSCRIBE_RETRY_MS = 15_000;

let activeHost: AgentVisibilityHost | null = null;
let hostRegistrationToken = 0;
const agentWorkspaceById = new Map<string, string>();
const workspaceSubs = new Map<string, WorkspaceSubscription>();
/** Workspaces whose layout object lacks a usable `subscribe` contract (until host re-registration). */
const unsupportedSubscribeWorkspaces = new Set<string>();
/** Transient `getWorkspaceLayout`/`subscribe` throw backoff deadlines (`Date.now() + ms`). */
const failedSubscribeRetryAt = new Map<string, number>();
const subscribers = new Set<SubscriberRecord>();
/**
 * Layout reads for workspaces nobody subscribes to, shared by every row asking
 * in the same render pass (the host rebuilds the whole snapshot per `get()`).
 */
const oneShotStates = new Map<string, VisibilityLayoutState | null>();

function readOnce(workspaceId: string): VisibilityLayoutState | null {
  const cached = oneShotStates.get(workspaceId);
  if (cached !== undefined) return cached;
  let state: VisibilityLayoutState | null = null;
  try {
    const layout = activeHost?.getWorkspaceLayout(workspaceId);
    if (layout && typeof layout.subscribe === "function") state = safeReadLayoutState(layout);
  } catch {
    /* unavailable layouts count as visible */
  }
  if (oneShotStates.size === 0) queueMicrotask(() => oneShotStates.clear());
  oneShotStates.set(workspaceId, state);
  return state;
}

function hasSubscriberInWorkspace(workspaceId: string): boolean {
  for (const record of subscribers) {
    if (resolveWorkspaceId(record.agentId) === workspaceId) return true;
  }
  return false;
}

function isWorkspaceSubscribeBlocked(workspaceId: string): boolean {
  if (unsupportedSubscribeWorkspaces.has(workspaceId)) return true;
  const retryAt = failedSubscribeRetryAt.get(workspaceId);
  if (retryAt === undefined) return false;
  if (Date.now() < retryAt) return true;
  failedSubscribeRetryAt.delete(workspaceId);
  return false;
}

/**
 * Decode Paseo's synthetic provider subagent stream id
 * (`provider:${encodeURIComponent(parentAgentId)}:${encodeURIComponent(subagentId)}`).
 */
export function parseProviderSubagentStreamId(
  agentId: string,
): { readonly parentAgentId: string; readonly subagentId: string } | null {
  if (!agentId.startsWith(PROVIDER_SUBAGENT_PREFIX)) return null;
  const rest = agentId.slice(PROVIDER_SUBAGENT_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const rawParent = rest.slice(0, sep);
  const rawSub = rest.slice(sep + 1);
  if (rawSub.includes(":")) return null;
  try {
    const parentAgentId = decodeURIComponent(rawParent);
    const subagentId = decodeURIComponent(rawSub);
    if (!parentAgentId || !subagentId) return null;
    return { parentAgentId, subagentId };
  } catch {
    return null;
  }
}

export function formatProviderSubagentStreamId(parentAgentId: string, subagentId: string): string {
  return `${PROVIDER_SUBAGENT_PREFIX}${encodeURIComponent(parentAgentId)}:${encodeURIComponent(subagentId)}`;
}

/** Whether a public `PluginLayoutTab` renders the timeline for `agentId`. */
export function tabMatchesAgentId(tab: VisibilityLayoutTab, agentId: string): boolean {
  if (!agentId) return false;
  if (tab.panelId === "paseo/agent") {
    return tab.params.agentId === agentId;
  }
  if (tab.panelId === "paseo/subagent") {
    const parentAgentId = tab.params.parentAgentId;
    const subagentId = tab.params.subagentId;
    if (typeof parentAgentId !== "string" || typeof subagentId !== "string") return false;
    const parsed = parseProviderSubagentStreamId(agentId);
    if (parsed !== null) {
      return parsed.parentAgentId === parentAgentId && parsed.subagentId === subagentId;
    }
    return formatProviderSubagentStreamId(parentAgentId, subagentId) === agentId;
  }
  return false;
}

/**
 * Pure visibility predicate for `agentId` inside a workspace layout snapshot.
 *
 * Returns `false` ONLY when `agentId` is explicitly present among the open tabs
 * of this workspace AND none of its matching tabs is currently shown (neither
 * the focused sheet nor any visible pane's `activeTabId`).
 */
export function isAgentVisibleInLayout(
  agentId: string,
  state: VisibilityLayoutState | null | undefined,
): boolean {
  if (!agentId || !state || !Array.isArray(state.tabs) || state.tabs.length === 0) {
    return true;
  }

  let matchedAny = false;
  const matchingTabIds: string[] = [];
  for (let i = 0; i < state.tabs.length; i += 1) {
    const tab = state.tabs[i]!;
    if (tabMatchesAgentId(tab, agentId)) {
      matchedAny = true;
      matchingTabIds.push(tab.id);
    }
  }
  if (!matchedAny) return true;

  const focusedTabId = state.focusedTabId;
  const focusedTab =
    typeof focusedTabId === "string" && focusedTabId !== ""
      ? state.tabs.find((candidate) => candidate.id === focusedTabId)
      : undefined;

  const visibleTabIds = new Set<string>();
  if (focusedTab !== undefined && focusedTab.paneId === null) {
    // Compact modal sheet covers the underlying workspace panes until closed.
    visibleTabIds.add(focusedTab.id);
  } else {
    if (Array.isArray(state.panes)) {
      for (let i = 0; i < state.panes.length; i += 1) {
        const activeTabId = state.panes[i]?.activeTabId;
        if (typeof activeTabId === "string" && activeTabId !== "") {
          visibleTabIds.add(activeTabId);
        }
      }
    }
    if (typeof focusedTabId === "string" && focusedTabId !== "") {
      visibleTabIds.add(focusedTabId);
    }
  }

  if (visibleTabIds.size === 0) return true;
  for (let i = 0; i < matchingTabIds.length; i += 1) {
    if (visibleTabIds.has(matchingTabIds[i]!)) return true;
  }
  return false;
}

function resolveWorkspaceId(agentId: string | undefined): string | null {
  if (!agentId) return null;
  const direct = agentWorkspaceById.get(agentId);
  if (direct !== undefined) return direct;
  const parsed = parseProviderSubagentStreamId(agentId);
  if (parsed !== null) {
    return agentWorkspaceById.get(parsed.parentAgentId) ?? null;
  }
  return null;
}

function subscriberMatchesAffectedAgent(
  subscriberAgentId: string | undefined,
  affectedAgentId: string,
): boolean {
  if (!subscriberAgentId) return false;
  if (subscriberAgentId === affectedAgentId) return true;
  const parsed = parseProviderSubagentStreamId(subscriberAgentId);
  return parsed !== null && parsed.parentAgentId === affectedAgentId;
}

function collectPinnedWorkspaceKeys(): Set<string> {
  const pinned = new Set<string>();
  for (const record of subscribers) {
    if (!record.agentId) continue;
    pinned.add(record.agentId);
    const parsed = parseProviderSubagentStreamId(record.agentId);
    if (parsed !== null) pinned.add(parsed.parentAgentId);
  }
  return pinned;
}

function safeReadLayoutState(layout: VisibilityWorkspaceLayout | null | undefined): VisibilityLayoutState | null {
  if (!layout || typeof layout.get !== "function") return null;
  try {
    return layout.get();
  } catch {
    return null;
  }
}

function detachWorkspaceSub(workspaceId: string): void {
  const existing = workspaceSubs.get(workspaceId);
  if (!existing) return;
  workspaceSubs.delete(workspaceId);
  try {
    existing.unsubscribe();
  } catch {
    /* host already disposed */
  }
}

function detachAllWorkspaceSubs(): void {
  for (const workspaceId of Array.from(workspaceSubs.keys())) {
    detachWorkspaceSub(workspaceId);
  }
}

function refreshSubscribers(filter?: {
  readonly workspaceId?: string;
  readonly agentId?: string;
}): void {
  for (const record of Array.from(subscribers)) {
    // Guard against an earlier listener unsubscribing a later record mid-broadcast.
    if (!subscribers.has(record)) continue;
    if (filter?.workspaceId !== undefined) {
      const wsId = resolveWorkspaceId(record.agentId);
      if (wsId !== filter.workspaceId) continue;
    }
    if (filter?.agentId !== undefined) {
      if (!subscriberMatchesAffectedAgent(record.agentId, filter.agentId)) continue;
    }
    const next = isAgentTabVisibleNow(record.agentId);
    if (next === record.lastVisible) continue;
    record.lastVisible = next;
    try {
      record.listener(next);
    } catch {
      /* isolate individual listener failures */
    }
  }
}

function ensureWorkspaceSub(workspaceId: string): WorkspaceSubscription | null {
  const existing = workspaceSubs.get(workspaceId);
  if (existing) return existing;
  if (!activeHost || isWorkspaceSubscribeBlocked(workspaceId)) return null;

  let layout: VisibilityWorkspaceLayout | null | undefined;
  try {
    layout = activeHost.getWorkspaceLayout(workspaceId);
  } catch {
    failedSubscribeRetryAt.set(workspaceId, Date.now() + FAILED_SUBSCRIBE_RETRY_MS);
    return null;
  }
  if (!layout || typeof layout.get !== "function" || typeof layout.subscribe !== "function") {
    unsupportedSubscribeWorkspaces.add(workspaceId);
    return null;
  }

  let detachedDuringSubscribe = false;
  const sub: WorkspaceSubscription = {
    workspaceId,
    layout,
    unsubscribe: () => {
      detachedDuringSubscribe = true;
    },
    state: safeReadLayoutState(layout),
  };
  workspaceSubs.set(workspaceId, sub);
  try {
    const rawUnsub = layout.subscribe(() => {
      const current = workspaceSubs.get(workspaceId);
      if (current !== sub) return;
      current.state = safeReadLayoutState(current.layout);
      refreshSubscribers({ workspaceId });
    });
    if (typeof rawUnsub !== "function") {
      workspaceSubs.delete(workspaceId);
      unsupportedSubscribeWorkspaces.add(workspaceId);
      return null;
    }
    if (detachedDuringSubscribe || workspaceSubs.get(workspaceId) !== sub) {
      try {
        rawUnsub();
      } catch {
        /* already disposed */
      }
      return null;
    }
    failedSubscribeRetryAt.delete(workspaceId);
    sub.unsubscribe = rawUnsub;
  } catch {
    workspaceSubs.delete(workspaceId);
    failedSubscribeRetryAt.set(workspaceId, Date.now() + FAILED_SUBSCRIBE_RETRY_MS);
    return null;
  }
  return sub;
}

function syncWorkspaceSubscriptions(): void {
  if (!activeHost || subscribers.size === 0) {
    detachAllWorkspaceSubs();
    return;
  }
  const needed = new Set<string>();
  for (const record of subscribers) {
    const wsId = resolveWorkspaceId(record.agentId);
    if (wsId !== null) needed.add(wsId);
  }
  for (const workspaceId of Array.from(workspaceSubs.keys())) {
    if (!needed.has(workspaceId)) detachWorkspaceSub(workspaceId);
  }
  for (const workspaceId of needed) {
    ensureWorkspaceSub(workspaceId);
  }
}

/**
 * Bind the host `workspaceLayout` provider once from `index.client.tsx`.
 * Returns a cleanup keyed by registration token that detaches all layout
 * listeners and restores default `true` visibility.
 */
export function registerAgentVisibilityHost(host: AgentVisibilityHost): () => void {
  const token = ++hostRegistrationToken;
  activeHost = host;
  oneShotStates.clear();
  unsupportedSubscribeWorkspaces.clear();
  failedSubscribeRetryAt.clear();
  detachAllWorkspaceSubs();
  syncWorkspaceSubscriptions();
  refreshSubscribers();
  return () => {
    if (hostRegistrationToken !== token) return;
    activeHost = null;
    oneShotStates.clear();
    unsupportedSubscribeWorkspaces.clear();
    failedSubscribeRetryAt.clear();
    detachAllWorkspaceSubs();
    refreshSubscribers();
  };
}

/**
 * Record an agent's workspace mapping from the shared agent directory.
 *
 * Passing `undefined` (an optional field omitted on partial upserts) is a
 * no-op so existing known mappings are never silently erased; explicit `null`
 * or empty string removes the mapping.
 */
export function recordAgentWorkspace(agentId: string, workspaceId: string | null | undefined): void {
  if (!agentId || workspaceId === undefined) return;
  const normalized = typeof workspaceId === "string" && workspaceId.trim() !== "" ? workspaceId : null;
  const prev = agentWorkspaceById.get(agentId) ?? null;
  if (prev === normalized) return;
  if (normalized === null) {
    agentWorkspaceById.delete(agentId);
  } else {
    agentWorkspaceById.delete(agentId);
    agentWorkspaceById.set(agentId, normalized);
    if (agentWorkspaceById.size > MAX_AGENT_WORKSPACES) {
      const pinned = subscribers.size > 0 ? collectPinnedWorkspaceKeys() : null;
      for (const candidateId of Array.from(agentWorkspaceById.keys())) {
        if (agentWorkspaceById.size <= MAX_AGENT_WORKSPACES) break;
        if (candidateId === agentId) continue;
        if (pinned !== null && pinned.has(candidateId)) continue;
        agentWorkspaceById.delete(candidateId);
      }
    }
  }
  if (subscribers.size > 0) {
    let affectsAny = false;
    for (const record of subscribers) {
      if (subscriberMatchesAffectedAgent(record.agentId, agentId)) {
        affectsAny = true;
        break;
      }
    }
    if (affectsAny) {
      syncWorkspaceSubscriptions();
      refreshSubscribers({ agentId });
    }
  }
}

/** Drop an agent's workspace mapping when the agent disappears from the directory. */
export function removeAgentWorkspace(agentId: string): void {
  if (!agentId || !agentWorkspaceById.has(agentId)) return;
  agentWorkspaceById.delete(agentId);
  if (subscribers.size > 0) {
    let affectsAny = false;
    for (const record of subscribers) {
      if (subscriberMatchesAffectedAgent(record.agentId, agentId)) {
        affectsAny = true;
        break;
      }
    }
    if (affectsAny) {
      syncWorkspaceSubscriptions();
      refreshSubscribers({ agentId });
    }
  }
}

/**
 * Synchronously check whether `agentId`'s tab is visible (ignoring AppState).
 *
 * Conservative guarantee: never returns `false` when the workspace's layout
 * lacks a usable `subscribe` function or previously failed to subscribe, so
 * callers can never be locked into `false` without a wakeup signal.
 */
export function isAgentTabVisibleNow(agentId?: string): boolean {
  if (!agentId || !activeHost) return true;
  const workspaceId = resolveWorkspaceId(agentId);
  if (workspaceId === null || isWorkspaceSubscribeBlocked(workspaceId)) return true;
  let existing = workspaceSubs.get(workspaceId) ?? null;
  // Retries a transiently failed subscription, only on behalf of a real subscriber.
  if (existing === null && hasSubscriberInWorkspace(workspaceId)) {
    existing = ensureWorkspaceSub(workspaceId);
    if (existing === null) return true;
  }
  return isAgentVisibleInLayout(agentId, existing ? existing.state : readOnce(workspaceId));
}

/**
 * Subscribe to workspace tab-visibility changes for `agentId`.
 * Releases the workspace layout subscription once the last subscriber detaches.
 */
export function subscribeAgentTabVisible(
  agentId: string | undefined,
  listener: (visible: boolean) => void,
): () => void {
  const normalizedAgentId = typeof agentId === "string" && agentId !== "" ? agentId : undefined;
  if (normalizedAgentId !== undefined) {
    const wsId = resolveWorkspaceId(normalizedAgentId);
    if (wsId !== null) ensureWorkspaceSub(wsId);
  }
  const initialVisible = isAgentTabVisibleNow(normalizedAgentId);
  const record: SubscriberRecord = {
    agentId: normalizedAgentId,
    listener,
    lastVisible: initialVisible,
  };
  subscribers.add(record);

  return () => {
    if (!subscribers.delete(record)) return;
    syncWorkspaceSubscriptions();
  };
}

/**
 * React hook returning whether `agentId`'s tab is currently visible.
 * Pairs with `useAppActive(enabled)` so tests mocking `./app-active` continue
 * working unmodified while production builds pause hidden retained tabs.
 *
 * When `enabled` is `false`, incurs zero subscriptions.
 */
export function useAgentTabVisible(agentId: string | undefined, enabled = true): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    enabled ? isAgentTabVisibleNow(agentId) : true,
  );
  const subscribedRef = useRef(false);
  const subscribedAgentIdRef = useRef<string | undefined>(agentId);

  useEffect(() => {
    if (!enabled) {
      subscribedRef.current = false;
      subscribedAgentIdRef.current = agentId;
      return;
    }
    const unsubscribe = subscribeAgentTabVisible(agentId, setVisible);
    subscribedRef.current = true;
    subscribedAgentIdRef.current = agentId;
    setVisible(isAgentTabVisibleNow(agentId));
    return () => {
      subscribedRef.current = false;
      unsubscribe();
    };
  }, [agentId, enabled]);

  if (!enabled) return true;
  if (subscribedRef.current && subscribedAgentIdRef.current === agentId) {
    return visible;
  }
  return isAgentTabVisibleNow(agentId);
}

/**
 * Combine an injected `app-active` source with per-agent tab visibility for
 * non-React polling bridges (`tool-summaries`, `claude-tool-summaries`,
 * `background-tasks`) without coupling this module to `react-native`.
 */
export function createCombinedAgentVisibilityBridge(
  appActive: AppActiveSource,
): CombinedAgentVisibilityBridge {
  const isAgentActiveNow = (agentId?: string): boolean =>
    appActive.isAppActiveNow() && isAgentTabVisibleNow(agentId);

  return {
    isAppActiveNow: isAgentActiveNow,
    subscribeAgentActive(agentId: string, listener: (active: boolean) => void): () => void {
      let last = isAgentActiveNow(agentId);
      const notify = () => {
        const next = isAgentActiveNow(agentId);
        if (next === last) return;
        last = next;
        try {
          listener(next);
        } catch {
          /* isolate consumer callback failures from shared app-active broadcast */
        }
      };
      const unsubApp = appActive.subscribeAppActive(notify);
      const unsubTab = subscribeAgentTabVisible(agentId, notify);
      return () => {
        unsubTab();
        unsubApp();
      };
    },
  };
}

/** Test-only helper to clear all host bindings, workspace maps, and subscriptions. */
export function resetAgentVisibilityForTests(): void {
  activeHost = null;
  hostRegistrationToken += 1;
  subscribers.clear();
  agentWorkspaceById.clear();
  oneShotStates.clear();
  unsupportedSubscribeWorkspaces.clear();
  failedSubscribeRetryAt.clear();
  detachAllWorkspaceSubs();
}
