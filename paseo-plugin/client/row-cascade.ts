/**
 * Per-agent inter-row visual continuity & cascade scheduler.
 *
 * Coordinates newly arrived live timeline rows (tool calls, thinking rows) so
 * parallel or back-to-back arrivals cascade smoothly down the screen:
 *
 * 1. **Parallel/burst stagger**: when multiple live tool rows arrive together
 *    or back-to-back, each row claims the next rhythmic slot (`110ms` apart,
 *    hard-capped at `460ms` total wait) so they cascade smoothly instead of
 *    colliding or being suppressed to a hard pop.
 * 2. **Row-level idempotency**: `RowEntrance` and `useInkStreamReveal` on the
 *    same row share the exact cached `delayMs` for their `rowKey`, keeping the
 *    icon/container opacity dissolve and the `rgba` text bloom locked in sync.
 *
 * Kept free of React / React Native imports so offline Node harnesses can test
 * the scheduling math directly.
 *
 * @module dsh-paseo/client/row-cascade
 */

/** Stagger step (ms) between consecutive live rows entering in a burst. */
export const ROW_CASCADE_STAGGER_MS = 110;
/** Hard ceiling (ms) on any single row's cascade wait so bursts stay snappy. */
export const ROW_CASCADE_MAX_DELAY_MS = 460;
/** How long a live session stays marked active for parallel-burst recognition. */
const LIVE_ACTIVITY_WINDOW_MS = 15_000;
/** How long a row's claimed cascade slot stays cached for paired hooks. */
const CLAIM_TTL_MS = 2_000;
/** Bounded agent map size. */
const MAX_AGENTS = 200;
/** Bounded per-agent claimed-row cache size. */
const MAX_CLAIMS_PER_AGENT = 64;

interface RowClaim {
  slotAt: number;
  claimedAt: number;
}

interface AgentCascadeState {
  lastLiveAt: number;
  nextSlotAt: number;
  claims: Map<string, RowClaim>;
}

const agents = new Map<string, AgentCascadeState>();

function stateOf(agentId: string): AgentCascadeState {
  const existing = agents.get(agentId);
  if (existing !== undefined) return existing;
  if (agents.size >= MAX_AGENTS) {
    const oldest = agents.keys().next().value;
    if (oldest !== undefined) agents.delete(oldest);
  }
  const created: AgentCascadeState = {
    lastLiveAt: 0,
    nextSlotAt: 0,
    claims: new Map(),
  };
  agents.set(agentId, created);
  return created;
}

/** Record genuine live streaming activity for an agent (assistant reply, thinking, or live tool). */
export function markAgentLiveActivity(agentId: string | undefined, now = Date.now()): void {
  if (agentId === undefined || agentId === "") return;
  const state = stateOf(agentId);
  if (now > state.lastLiveAt) state.lastLiveAt = now;
}

/** Whether the agent has observed live streaming activity recently. */
export function hasRecentLiveActivity(agentId: string | undefined, now = Date.now()): boolean {
  if (agentId === undefined || agentId === "") return false;
  const state = agents.get(agentId);
  if (state === undefined || state.lastLiveAt <= 0) return false;
  return now - state.lastLiveAt < LIVE_ACTIVITY_WINDOW_MS;
}

/**
 * Claim (or read the already-claimed) cascade start delay (ms) for one live
 * timeline row. Calling this from both `RowEntrance` and `useInkStreamReveal`
 * with the same `(agentId, rowKey)` returns the exact same phase-locked delay.
 */
export function claimCascadeDelay(
  agentId: string | undefined,
  rowKey: string,
  now = Date.now(),
): number {
  if (agentId === undefined || agentId === "" || rowKey === "") return 0;
  const state = stateOf(agentId);
  if (now > state.lastLiveAt) state.lastLiveAt = now;

  // Reuse the same slot when the paired hook (`RowEntrance` / `useInkStreamReveal`)
  // on the exact same row asks within the claim TTL.
  const existing = state.claims.get(rowKey);
  if (existing !== undefined && now - existing.claimedAt < CLAIM_TTL_MS) {
    return Math.max(0, Math.round(existing.slotAt - now));
  }

  // Prune expired claims to keep the per-agent map tiny.
  if (state.claims.size >= MAX_CLAIMS_PER_AGENT) {
    for (const [k, v] of state.claims) {
      if (now - v.claimedAt >= CLAIM_TTL_MS) state.claims.delete(k);
    }
    if (state.claims.size >= MAX_CLAIMS_PER_AGENT) {
      const oldestKey = state.claims.keys().next().value;
      if (oldestKey !== undefined) state.claims.delete(oldestKey);
    }
  }

  const rawSlotAt = Math.max(now, state.nextSlotAt);
  const clampedSlotAt = Math.min(now + ROW_CASCADE_MAX_DELAY_MS, rawSlotAt);
  state.nextSlotAt = clampedSlotAt + ROW_CASCADE_STAGGER_MS;
  state.claims.set(rowKey, { slotAt: clampedSlotAt, claimedAt: now });
  return Math.max(0, Math.round(clampedSlotAt - now));
}

/** Clear cascade state for one agent or all agents (for offline tests). */
export function resetRowCascadeForTests(agentId?: string): void {
  if (agentId === undefined) {
    agents.clear();
    return;
  }
  agents.delete(agentId);
}
