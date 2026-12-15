/**
 * A Paseo-drivable DeepSeek Harness runtime over one JSON-RPC transport peer.
 *
 * The surface is the shipped SDK contract (`initialize`, `session/prompt`,
 * `shutdown` plus the `session.event` / `session.status` notifications) with
 * three additions on top:
 *
 * - `paseo/plan/get` and `paseo/plan/set` drive the mounted plan-mode service.
 * - `paseo/config/set` mutates the live per-agent model selection, which is how
 *   the thinking-effort control takes effect without restarting the runtime.
 * - `paseo/usage` reports the session's current context occupancy from DSH's
 *   own replay-aware token meter, which is what the composer's usage readout
 *   needs to show a context window.
 * - `paseo/settings/list` / `paseo/settings/set` expose the runtime's *simple*
 *   third-party boolean switches (a volatile Config form with exactly one
 *   boolean field) and write them through `settings.mutate`, so a composer
 *   toggle reaches DSH's own profile patch without HMR. The projection is pure
 *   and lives in `settings-discovery.js`.
 * - `paseo/activity` reports the DSH work that releasing a session's runtime
 *   would end, so Paseo's idle cleanup can wait for it (see `activity.js`).
 * - `paseo/question` is a *server -> client request*: the bridge sends it when
 *   the model calls the user-question tool and waits for the answer batch.
 *
 * @module dsh-paseo-bridge/server
 */
import { runtimeActivity } from './activity.js';
import { readSessionProjections } from './session-projections.js';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { brandString } from '@deepseek-ai/dsh-brand';
import Schema from '@deepseek-ai/schemastery';
import { BlockAssembler, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { readPluginInventory } from '@deepseek-ai/dsh-host-plugin-inventory';
import { underArchivedSession } from './archived-lineage.js';
import {
  FileSnapshots,
  isRemoteExecutionHost,
  isTrackedTool,
  mutationPathsOf,
  remoteHostLabel,
  resolveMutationPath,
} from './file-snapshots.js';
import { FileMutationGate } from './file-mutation-gate.js';
import { isDelegatedSession, rootSessionFor as resolveRootSession, snapshotOwnerKey } from './snapshot-owners.js';
import { ChildAnchors } from './child-anchors.js';
import { cancelWithdrawnDelegations as cancelDelegatedWork } from './delegated-cancel.js';
import { isHumanUserMessage, planRewind, restoresFiles, revertScope, successText, tokenMessageId } from './revert.js';
import { visibleEvents } from './surface.js';
import { assistantUsage, historyEvents, withImageHostPaths } from './image-host-path.js';
import { promptSource } from './paseo-system-envelope.js';
import { parseTranslateParams, runTranslate } from './menu-translate.js';
import { registerSubagentArchiveTool } from './subagent-archive.js';
import {
  inventoryEntryMatchesNamespace,
  pluginTitleDictionary,
  simpleToggleItems,
} from './settings-discovery.js';

function encodedImage(block) {
  return block.type === 'image' && 'data' in block;
}

/**
 * Media type read from the raster's own magic bytes, or undefined when the
 * bytes are not one of the formats DSH admits.
 *
 * The prompt's declared `mimeType` is not trustworthy: Paseo derives it from
 * the upload's filename extension, so a JPEG saved as `foo.png` arrives as
 * `{mimeType: "image/png", data: <jpeg>}`. DSH verifies the declared type
 * against the decoded bytes and refuses a mismatch, which would reject a
 * perfectly readable picture. The bytes are the authoritative answer, and this
 * is a trusted translator rather than a caller asserting content, so read the
 * type from them.
 */
function sniffImageMediaType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

async function durablePromptContent(ctx, blocks) {
  const images = blocks.filter(encodedImage);
  if (images.length === 0) return blocks;
  const attachments = ctx.get('attachments');
  if (attachments === undefined) throw new Error('image prompt requires an attachment store');
  const refs = await admitEncodedImages(
    attachments,
    images.map((image) => {
      const bytes = Buffer.from(typeof image.data === 'string' ? image.data : '', 'base64');
      // Prefer the bytes; keep the declared type only when they are unreadable,
      // so an unsupported format still fails loudly with DSH's own error.
      const mediaType = sniffImageMediaType(bytes) ?? image.mimeType;
      return { data: image.data, mediaType };
    }),
  );
  let next = 0;
  return blocks.map((block) =>
    encodedImage(block) ? { type: 'image', attachment: refs[next++] } : block,
  );
}

function effortOf(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return ReasoningEffortId(value);
}

/**
 * Validate the per-session Paseo identity carried by `initialize`.
 *
 * The plugin sends `{ agentId?, agentCwd?, workspaceId? }`, the three values
 * Paseo's daemon injects into every agent open (`agentIdentityEnv` in
 * `agent-manager.js`). They travel per session because a shared process cannot
 * hold them in its environment: all three would be the first session's.
 *
 * Fields are trimmed and empty values are dropped. `undefined` means "this
 * session has no Paseo identity" — resolvers must treat that as empty, never as
 * a licence to reuse another session's row.
 *
 * @param {unknown} value - the `identity` field of one `initialize` frame.
 * @returns {{agentId?: string, agentCwd?: string, workspaceId?: string} | undefined}
 */
function normalizePaseoIdentity(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('initialize identity must be an object');
  }
  const identity = {};
  for (const field of ['agentId', 'agentCwd', 'workspaceId', 'agentProvider', 'agentMode', 'hubConfigJson', 'bbThreadStorage', 'paseoThreadStorage']) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') throw new TypeError(`initialize identity ${field} must be a string`);
    const trimmed = raw.trim();
    if (trimmed !== '') identity[field] = trimmed;
  }
  return Object.keys(identity).length === 0 ? undefined : identity;
}

/** Await a promise, rejecting if it has not settled within `ms`. */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Await one persistence operation under a deadline the backend can observe.
 *
 * `SessionPersistence.open` and `SessionHandle.read` both accept an optional
 * `signal`, but the open contract only promises cancellation "observed before
 * backend work starts" (`dsh-session-persistence` types). A backend may ignore
 * it, or finish between its last abort check and its return, so a bare
 * `Promise.race` has two failure modes: the work keeps running after the caller
 * gave up, and a handle returned by a late `open` has no owner — the caller's
 * `finally` still sees `undefined` — so it stays open for the life of the
 * shared process.
 *
 * `onLate` disposes a value the deadline made unreachable (only `open` produces
 * one). The rejection keeps the `timed out …` marker so callers can still tell
 * a deadline apart from a store that threw.
 *
 * @param {(signal: AbortSignal) => Promise<any>} start
 * @param {number} ms
 * @param {string} label
 * @param {(value: any) => Promise<void>} [onLate]
 */
async function withDeadline(start, ms, label, onLate) {
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`timed out ${label}`));
    }, ms);
  });
  let guarded;
  try {
    guarded = start(controller.signal).then(
      async (value) => {
        if (!timedOut) return value;
        if (onLate !== undefined) {
          try {
            await onLate(value);
          } catch {
            /* the value is already unreachable; closing it is best-effort */
          }
        }
        throw new Error(`timed out ${label}`);
      },
      (error) => {
        if (timedOut) throw new Error(`timed out ${label}`);
        throw error;
      },
    );
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
  try {
    return await Promise.race([guarded, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** A `withTimeout` rejection, as opposed to a lookup that simply found nothing. */
function isTimeout(error) {
  return error instanceof Error && error.message.startsWith('timed out ');
}

/**
 * Canonical form of one path for the importable-session cwd filter.
 *
 * `realpathSync` folds symlinks and separator spelling. When the path cannot be
 * resolved (deleted workspace, a filter for a workspace that no longer exists,
 * or a permissions error), fall back to `resolve`'s lexical normalization. The
 * fallback errs toward matching on purpose: the host filters the returned rows
 * again with its own realpath matcher, so a false positive costs one row the
 * host drops, while a false negative hides a session the user can never find.
 */
function canonicalCwd(value) {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

/**
 * Whether one stored session's cwd belongs to the requested workspace.
 *
 * A superset of the host's `createRealpathAwarePathMatcher`, not a reproduction:
 * direct string equality first (the common case, no syscall), then both sides
 * canonicalized so a symlinked workspace or trailing separator still matches.
 * The result is filtered again by the host, so matching too much is safe while
 * dropping a row here is irreversible. The per-call cache keeps a large
 * `persistence.list()` from paying one `realpath` syscall per snapshot when most
 * sessions share a workspace.
 */
function matchesCwdFilter(candidate, filter, canonicalFilter, cache) {
  if (typeof candidate !== 'string') return false;
  if (candidate === filter) return true;
  let canonical = cache.get(candidate);
  if (canonical === undefined) {
    canonical = canonicalCwd(candidate);
    cache.set(candidate, canonical);
  }
  return canonical === canonicalFilter;
}

/**
 * The loud answer for a stored log that exists but could not be read.
 *
 * `available: false` is the same contract `subagents()` uses next door. The
 * quiet `available: true, events: []` it replaced is indistinguishable from a
 * session that genuinely has no history, and the plugin renders both as a blank
 * timeline — so a replay that timed out on a large log looked to the user like
 * "my history is gone" with nothing anywhere saying otherwise.
 */
function unavailableHistory(error) {
  return {
    available: false,
    inheritedEventCount: 0,
    events: [],
    error: { message: error instanceof Error ? error.message : String(error) },
  };
}

/**
 * Services whose absence has already been reported, so a profile that does not
 * compose one says so once per process instead of once per read.
 *
 * The two readers that use this run on every session listing and on every
 * session open that replays subagents, and a profile without the web bundle
 * legitimately composes no `workspaceRegistry`. Repeating the same line on every
 * call turns stderr into noise, which is how a warning that matters gets ignored.
 *
 * A *failure* is a different fact: it can be intermittent, and it names a
 * different cause each time, so failures are still reported on every occurrence.
 */
const REPORTED_MISSING_SERVICES = new Set();

/**
 * Reasons a `job_output` title lookup failed, reported once per process.
 *
 * "No title" is the normal answer (the job was never registered in this
 * process, a replayed log has no capture table), so it is silent. A *broken*
 * lookup is a different fact and must not hide inside the same silence: the
 * person reading a bare id would never learn the caution line was eaten. Same
 * latch shape as {@link reportMissingService}.
 */
const REPORTED_JOB_TITLE_FAILURES = new Set();

/**
 * Report an optional service this profile does not compose, once per process.
 *
 * @param {string} service - the ctx service name; also the latch key.
 * @param {string} line - the complete message, newline included.
 */
function reportMissingService(service, line) {
  if (REPORTED_MISSING_SERVICES.has(service)) return;
  REPORTED_MISSING_SERVICES.add(service);
  process.stderr.write(line);
}

/**
 * Whether two id -> token maps describe the same state for the same id set.
 *
 * Used by the subagent-listing cache: the pre-read and post-read samples must be
 * identical for the entry to be written, which also means every id the cached
 * rows name had a pre-read token.
 */
function tokensAgree(before, after) {
  if (before.size !== after.size) return false;
  for (const [id, token] of before) {
    if (after.get(id) !== token) return false;
  }
  return true;
}

/** Reporter for {@link REPORTED_JOB_TITLE_FAILURES}, one line per reason. */
function reportJobTitleFailure(reason, error) {
  if (REPORTED_JOB_TITLE_FAILURES.has(reason)) return;
  REPORTED_JOB_TITLE_FAILURES.add(reason);
  process.stderr.write(
    `[bridge] job title ${reason} (a job_output row keeps its bare id): `
    + `${error instanceof Error ? error.message : String(error)}\n`,
  );
}

/**
 * Bound on a child's held frames before it is opened without a label. A child's
 * `subagent/descriptor` normally arrives within its first turn; the cap only
 * guards an anomalous provider so its earliest output is never dropped.
 */
const CHILD_BUFFER_CAP = 500;

/**
 * Cap on the per-session tables that outlive `session/close` (`sessionCwd`,
 * `sessionRoutes`, `initializedSessions`).
 *
 * Those three are kept on close so a parked process can resume the same session
 * on its pinned route. "The ids are bounded, so the tables are bounded" does not
 * hold inside this bridge, though: the key is the DSH session id, and a
 * long-lived shared process is asked to open every Paseo conversation and every
 * imported DSH session it ever serves — an entry per distinct session, and
 * nothing here removes one. (A rewind adds no keys: it no longer reloads at all,
 * and on the reconnect paths that do re-`initialize` a session — a parked resume,
 * a Paseo refresh — the key is the same stable DSH session id, so re-initializing
 * refreshes a row rather than adding one.) The plugin bounds its own
 * provider→DSH id map with `MAX_DSH_ID_MAPPINGS` (500); this is the same bound
 * on the bridge side, least-recently-initialized first. Live and mid-creation
 * sessions are never evicted, so eviction only trims the parked tail (which the
 * plugin re-initializes on its next attach anyway).
 */
const MAX_SESSION_ROUTE_ENTRIES = 500;

/**
 * How many recently read subagent trees the bridge keeps.
 *
 * One entry is the descendant listing of one opened session, kept so opening the
 * same session again does not re-read every child's log (one `observeSession`
 * per node, ~0.3 s per child measured). The key is the DSH session id and the
 * entry is small (catalog rows, never session history), so a handful of slots
 * covers the sessions a user actually moves between while staying bounded.
 */
const SUBAGENT_LISTING_CACHE_LIMIT = 8;

/**
 * How many bash `description`s one session may keep for the jobs pill.
 *
 * A description exists to title a *live* background job. A turn that runs more
 * than this many commands has long since settled the earliest ones, so trimming
 * the oldest entry costs nothing the pill could still draw. The cap exists
 * because the table is otherwise only emptied when the session closes, and a
 * single long turn is exactly when it would grow without bound.
 */
const MAX_TOOL_DESCRIPTIONS = 200;

/**
 * Per-session cap on the two join tables behind a `job_output` title, in
 * **calls** (not commands) and in **jobs**.
 *
 * The command table above is bounded by distinct commands, and a repeated
 * command reuses its one slot; these two grow once per call/per job, so 200
 * would be exhausted by a single long session and start dropping titles that
 * are still on screen (a 40-minute build reads the same job every few steps).
 * 500 leaves room for one heavy session while still bounding a process that
 * serves every conversation forever.
 *
 * Eviction prefers a call no registration points at (see
 * `rememberToolDescription`): a registered job is exactly what a visible row
 * may still name, so it is the last thing to go.
 */
const MAX_CALL_DESCRIPTIONS = 500;
const MAX_JOB_REGISTRATIONS = 500;

/**
 * The `job_id` of a `job_output` call, from its arguments.
 *
 * DSH events carry `arguments` as an object in the live stream, but a replayed
 * or imported log may hold the JSON string form, so both are accepted. Anything
 * else is "no id to look up": the event is forwarded unchanged.
 *
 * @param {unknown} raw
 * @returns {string | undefined}
 */
function jobIdOf(raw) {
  let args = raw;
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (args === null || typeof args !== 'object') return undefined;
  const jobId = /** @type {{job_id?: unknown}} */ (args).job_id;
  return typeof jobId === 'string' && jobId !== '' ? jobId : undefined;
}

/**
 * How many prompt-issued message ids one session may track as "not on the
 * surface yet" (`pendingUserMessages`).
 *
 * The table exists so a rewind can tell a message that never reached the
 * conversation (withdrawn while queued) from one that reached it and was later
 * rewound or compacted away. A message is removed the moment its `user/message`
 * event appears, so the table only holds genuinely in-flight prompts; the cap
 * bounds a pathological session that keeps issuing steers and never lets one
 * land. Oldest first, like the jobs table.
 */
const MAX_PENDING_USER_MESSAGES = 64;

/**
 * How long a session's next creation waits for the previous close's teardown.
 *
 * The teardown — `handle.dispose()` waiting for idle and closing the session log's
 * write handle — has no deadline of its own, and the CALLER of `session/close` has
 * a short one (10 s in `dsh-process.ts`), so a slow dispose regularly outlives the
 * receipt that reported it. A reopen that starts in that window fails with "already
 * owned by an active write handle" and shows up as a session whose first prompt
 * fails. Waiting here is the fix; this bound is what keeps a stuck dispose from
 * turning into a session that can never open at all.
 *
 * Sized from the measurement rather than guessed at: `closeSession` costs ~0.4 ms
 * of bridge bookkeeping plus however long the agent's own idle wait takes, so the
 * only real question is how long a legitimately busy agent takes to go idle. 30 s
 * is well past any interactive turn boundary and still finite.
 */
const TEARDOWN_WAIT_TIMEOUT_MS = 30_000;

/**
 * Minimum spacing between live assistant snapshots forwarded to Paseo.
 *
 * DSH publishes one transient frame per streamed chunk, so forwarding every
 * chunk would put a JSON-RPC frame on stdout per token. Paseo merges successive
 * snapshots of the same timeline item into one growing row, so a ~100ms cadence
 * already reads as continuous typing while keeping the pipe quiet.
 */
const ASSISTANT_STREAM_INTERVAL_MS = 100;

/**
 * The bridge's own transient event type for a growing assistant snapshot.
 *
 * DSH's durable `assistant/message` only exists once a step settles; the
 * per-chunk `agent/assistant-stream` frames are what let Paseo show text while
 * it is produced. This type rides the existing `session.event` envelope so the
 * plugin's session routing (root, child, held-child buffer) applies unchanged.
 * It is never appended to a session log and never seen by history replay.
 *
 * Payload: `{turn, step, attempt?, reasoning?, text?}`. `attempt` is DSH's
 * attempt identity for the step, forwarded so the plugin can keep a retried
 * attempt's text off the row the previous attempt already grew; it is omitted
 * when DSH names no attempt, and a plugin that predates it simply ignores the
 * field (the payload only ever gains keys).
 */
const ASSISTANT_DELTA_EVENT = 'paseo/assistant-delta';

/**
 * Machine prefix on a rewind whose replacement marker cannot become durable.
 *
 * The conversation half of a rewind is only usable when the session log reaches
 * disk: the host rebuilds its timeline from that log right after the receipt, so
 * a buffered marker would let the withdrawn turn come back while the file layer
 * is already rolled back. `SessionStore.flush` resolves to whether at least one
 * durability listener participated, so a profile composing a store without a
 * persistence backend disables `conversation` / `both` outright (`files` writes
 * no marker and needs no flush). This bridge has no locale table (it runs in the
 * DSH child), so all three failure paths answer
 * `rewind-persistence:<code>:<detail>` and the plugin words the refusal in the
 * user's locale — the literal is kept in sync with
 * `paseo-plugin/shared/rewind-notice.ts`, which cannot be imported here. Do not
 * "tidy" the prefix: the plugin matches it verbatim.
 */
const REWIND_PERSISTENCE_PREFIX = 'rewind-persistence:';

export class PaseoHarnessServer {
  constructor(ctx, transport, options = {}) {
    this.ctx = ctx;
    this.transport = transport;
    this.options = options;
    /**
     * Namespaces last projected into the composer by `paseo/settings/list`.
     *
     * `settings/document-updated` fires for every volatile entry, including
     * DSH-internal ones this bridge deliberately does not show (see
     * `settings-discovery.js`). Only a namespace the plugin was actually told
     * about is forwarded as `paseo/settings/changed`, so the plugin is never
     * woken to redraw a row that was never drawn.
     */
    this.settingsNamespaces = new Set();

    this.cwd = process.cwd();
    // Deliberately unset: a hardcoded route would silently pick a provider for a
    // deployment that never configured one. `initialize` falls back to the
    // profile's own default instead, and fails loudly when there is none.
    this.provider = options.provider;
    this.model = options.model;
    this.reasoningEffort = effortOf(options.reasoningEffort);
    this.maxTokens = undefined;
    /**
     * sessionId -> the teardown its last `session/close` started, while it runs.
     *
     * The dispose closes the session log's write handle, so a reopen that starts
     * before it finishes cannot materialize the session. The receipt and the
     * teardown used to be the same await, which broke as soon as the caller had a
     * shorter timeout than the dispose: the caller reopened and lost its first
     * turn. See `#trackTeardown` / `#awaitTeardown`.
     */
    this.teardowns = new Map();

    /**
     * One process serves many Paseo sessions, so `cwd` and the route above are
     * only the PROCESS DEFAULT: what a session gets when nobody told the bridge
     * anything for it. Per-session values live in these two tables, written by
     * `initialize` when it carries a `sessionId` (see `routeFor`).
     *
     * They outlive `session/close` on purpose. A closed session's DSH agent can
     * be resumed in this same process (a parked process is taken back for the
     * same Paseo session), and a route table that was emptied while
     * `initializedSessions` still said "initialized" would make the resumed
     * session silently compose ANOTHER session's process defaults — exactly the
     * cross-talk this refactor removes. Clearing both or neither keeps the pair
     * consistent; `session/close` clears neither.
     *
     * "Kept forever" is not an option either: the process keeps one entry per
     * distinct DSH session id it has ever served, and nothing removes one. All
     * three tables are bounded by {@link MAX_SESSION_ROUTE_ENTRIES} and trimmed
     * together in `#trimSessionRouteTables`.
     */
    this.sessionCwd = new Map();
    /**
     * sessionId -> { provider, model, reasoningEffort: string | null, maxTokens }.
     *
     * `reasoningEffort: null` is an explicit "this session has no thinking
     * level" (written by `configSet`'s clear and by `initialize` when no effort
     * resolved), kept distinct from `undefined` so `routeFor` cannot resurrect
     * the process default behind the user's clear. The rest of the row is
     * complete: only `initialize` (or `configSet` merging into an existing row)
     * writes it.
     */
    this.sessionRoutes = new Map();
    /**
     * sessionId -> the Paseo agent title carried by that session's `initialize`.
     *
     * Paseo names an agent (the label its own UI shows) and hands that name to
     * the provider as `config.title`; the plugin forwards it on the session's
     * `initialize` frame, and the bridge writes it as the DSH session title once
     * the session is live (`applySessionTitle`). DSH's title service never sees
     * a human turn for an agent started by a host envelope, so without this
     * passthrough the session is untitled in DSH's own session list.
     *
     * Kept across `session/close` for the same reason as the route tables: a
     * parked resume must re-apply the name without waiting for a re-initialize
     * (the plugin does re-send it, but the row also survives the bridge's own
     * reconnect paths). Bounded with the route tables — an entry is dropped when
     * its route row is evicted, and a re-initialize re-supplies it.
     */
    this.sessionTitles = new Map();
    /**
     * sessionId -> Paseo's per-agent identity (`{ agentId, agentCwd, workspaceId }`).
     *
     * Written by `initialize` when the frame carries `identity` (see
     * `normalizePaseoIdentity`). A native subagent session is never initialized
     * by the plugin; it inherits the nearest ancestor's row through the
     * `children` parent links (see `identityForSession`). Bounded with the route
     * tables: an evicted row is dropped in `#trimSessionRouteTables`, and the
     * re-initialize that row already owes re-supplies it.
     */
    this.sessionIdentity = new Map();
    this.sessionSystemPrompts = new Map();
    this.systemPromptDisposers = new Map();

    /**
     * Plan-mode intent recorded before a session's agent exists. Paseo opens a
     * session purely to read its composer features and never prompts it, so plan
     * and route changes must be queueable instead of requiring a live agent.
     *
     * sessionId -> boolean, and the key is DELETED once the intent is applied.
     * A single boolean was the bug: nothing ever set it back to `false`, so one
     * queued "plan on" forced plan mode onto every session this process created
     * afterwards while the UI kept showing the real (build) state.
     */
    this.pendingPlanMode = new Map();

    /**
     * sessionId -> preset id chosen before its agent existed. A preset is a
     * creation-time choice (DSH locks it once the session's first turn starts),
     * so a pick made while the composer is still being configured is remembered
     * here and applied when the agent is created.
     */
    this.pendingPresets = new Map();
    this.presetChanges = new Map();

    /**
     * sessionId -> `{ selection, dispose }`. `selection.current` mirrors the
     * route this bridge last applied (read by `paseo/usage`); it is NOT the live
     * controller on DSH 0.2.2 — `agent.model.select` is. `dispose` releases the
     * model-switch notice listener installed per agent.
     */
    this.controls = new Map();
    /** sessionId -> { handle } for agents this server owns. */
    this.sessions = new Map();
    this.sessionCreations = new Map();
    /**
     * sessionId -> the prompt deliveries currently between admission and their
     * `followup`/`steer`, as `{ canceled }` records.
     *
     * A cold session's first prompt creates its agent asynchronously, so a
     * `session/cancel` can arrive before there is any agent on which to call
     * `cancel`. The old code answered "unknown or not-yet-created session" and
     * the prompt's own followup then opened the very turn the user stopped.
     * `cancel` marks these records instead; `prompt` applies the mark right
     * after the delivery that opens its turn, because DSH's cancel is a no-op
     * while idle and does not arm later work.
     */
    this.promptDeliveries = new Map();
    /**
     * sessionId -> ids of messages this bridge handed to a live agent as a
     * steer/followup, until that message's `user/message` event shows up on the
     * session's surface.
     *
     * DSH does not append a queued message immediately: `agent.steer` only puts
     * it in the inbox's next-step list, and the loop claims it at the next step
     * boundary (`session.append('user/message', …)` inside `step()`). A user can
     * click rewind inside that window, and the daemon's own pre-rewind cancel
     * (`agent-manager.rewind` → `session.interrupt` → bridge `session/cancel` →
     * `agent.cancel` without `keepInbox`) clears the inbox, so the message is
     * **discarded, never committed**. Without this table the rewind could only
     * see "no such message on the surface" and reported it as already
     * rewound/compacted — a wrong reason for a message that never arrived.
     *
     * Entries are dropped when the message lands (`#forgetPendingUserMessage`),
     * when the session closes (`#forgetSessionState`), and capped per session
     * (see {@link MAX_PENDING_USER_MESSAGES}).
     */
    this.pendingUserMessages = new Map();
    /**
     * DSH session ids with a rewind currently running. A second rewind would
     * compute its range from the same surface that the first is about to
     * replace, so it is refused instead of serialised — by the time it ran, the
     * conversation it named would no longer exist.
     */
    this.revertInflight = new Set();
    /**
     * Write-ahead file backups for the agent's editing tools, so a rewind can
     * undo exactly the files the agent changed (and nothing else). The hooks
     * that feed it are registered by the bridge entry point, which owns the
     * DSH `fs` service.
     */
    this.fileSnapshots = new FileSnapshots();
    /**
     * Admission for tracked file mutations, keyed by ROOT session.
     *
     * `Agent.runMaintenance` (which a rewind calls) excludes the root agent's own
     * tools but not its independently running descendants, so a native subagent
     * can commit a journal line after the rewind planned its restore. This gate
     * closes only that seam — see `file-mutation-gate.js` for its drop condition.
     */
    this.fileMutationGate = new FileMutationGate();
    /**
     * `sessionId:callId` -> the ticket one tracked execution holds.
     *
     * All three tool hooks (`execute` / `post-execute` / `result`) plus the
     * failure path must agree on which execution they are releasing, and DSH
     * gives no other shared handle. The `identity` field is the execution's own
     * `token` (every real execution has one) so a reused call id cannot release
     * somebody else's ticket. `root` is the gate root whose lease the ticket
     * holds, so a close can release tickets of descendants it never recorded in
     * `children` (a child that has not emitted yet). An `apply_patch` ticket
     * also lazily holds its own `observedPaths` Set (confirmed writes from
     * `fs/observed`), released automatically when the ticket leaves this map.
     */
    this.fileMutationTickets = new Map();
    /**
     * Active `captureFileBeforeTool` promises keyed by owning root session id,
     * so `closeSession` drains in-flight multi-file captures before settling
     * abandoned snapshots and never leaks late pending/owner entries.
     * @type {Map<string, Set<Promise<void>>>}
     */
    this.activeFileCaptures = new Map();
    /**
     * Pending file-snapshot key (`sessionId:callId`) -> the session id its
     * snapshot is journaled under.
     *
     * A subagent's edit is snapshotted under the ROOT session (the one a human
     * can rewind), not under the child that ran the tool, so `commit` and
     * `discard` cannot recompute the owner from `exec.agent.session`. Captured
     * here at `tools/execute` and consumed by `tools/post-execute`/`tools/result`.
     * The key carries the executing session because a call id is only unique
     * within its session (see `snapshot-owners.js`).
     */
    this.snapshotOwners = new Map();
    /**
     * Delegated session id -> the root human-message seq its current turn was
     * dispatched by (see `child-anchors.js`). Two consumers:
     *
     * - file snapshots made by a subagent anchor to the turn that dispatched it,
     *   not to whatever human message happens to be newest at edit time;
     * - a rewind interrupts exactly the children whose dispatch turn it withdraws,
     *   and leaves the others running.
     */
    this.childAnchors = new ChildAnchors();
    /**
     * Native child session id -> { parentId, mode?, label? }. Populated from
     * each child session's own durable header (`origin: 'subagent'`) the moment
     * it first emits, with the parent catalog as a fallback. A child that
     * appears here is reported to Paseo as a provider-owned subsession; the
     * bridge never creates, resumes, or prompts a child to learn this.
     */
    this.children = new Map();
    /**
     * sessionId -> how many `subagent/catalog` facts this process has observed on
     * that session.
     *
     * A cached descendant listing is only reusable while nothing under it gained
     * a child. A persisted parent's catalog change moves its stored revision,
     * which the cache validates; a **live** parent's change reaches this process
     * as an event and its in-memory log revision is the only other signal, so the
     * counter is the live-side invalidation fact (see
     * {@link #subagentListingStillValid}). Only catalog events bump it — ordinary
     * turns on the parent must not throw the tree away.
     */
    this.subagentCatalogGenerations = new Map();
    /**
     * sessionId -> the ids its last descendant listing carried, the root excluded.
     *
     * Cache building samples revisions/generations **before** the tree read and
     * again after it, and only writes an entry when both samples agree (see
     * `#subagentRows`). The pre-read sample can only cover ids that are already
     * known, so this list is what a reopened tree offers on its second open: the
     * first open of a tree learns the ids only, the next one can build the entry.
     * It deliberately survives invalidation — a stale entry is exactly what the
     * next build needs the id set for.
     */
    this.subagentListingNodeIds = new Map();
    /**
     * sessionId -> `{ rows, tokens }`, the last descendant listing the bridge read
     * and the revision/generation tokens its shape was read at.
     *
     * `paseo/subagents` runs on every open, and a reopened conversation usually
     * has the same subagent tree it had a moment ago; re-reading every child log
     * to answer the same rows is what made the plugin's replay budget fire on
     * nearly every reopen. The tokens are re-read on each call
     * ({@link #subagentListingStillValid}) so a new child, a new grandchild, or a
     * live catalog event misses instead of answering stale rows — a stale listing
     * re-announces an archived subagent, which is why the invalidation rules
     * matter more than the hit rate. Archive state is deliberately NOT part of
     * the entry: it is recomputed from the live registry on every call.
     */
    this.subagentListingCache = new Map();
    /**
     * sessionId -> command text -> the model-written `description` of the bash
     * call that ran it.
     *
     * A background job's `label` is the raw command (`args.command`, set by
     * `dsh-tool-bash`'s `startJob`), so the composer pill printed shell source
     * while the tool row right above it already read in Chinese — the same call
     * carries a mandatory one-line `description` that DSH's own UI titles the
     * row with.
     *
     * **Keyed by the command text, not the call id.** The job's registration
     * record does carry `toolCall.callId`, but `JobView` — the projection
     * `registry.list` returns — drops it, so the call id is not reachable from
     * here. `label` *is* the command string, so that is what both sides can
     * agree on. A command run twice in one session resolves to its latest
     * description, which is the right answer for a row that only ever shows one.
     *
     * Dropped when the session closes (`#forgetSessionState`) and capped per
     * session: a description is only useful while its job is listed, and a
     * session that runs thousands of commands must not grow this table for the
     * life of the process.
     */
    this.toolDescriptions = new Map();
    /**
     * sessionId -> callId -> the model's one-line `description` of that call.
     *
     * The exact join key for a `job_output` title. The command table above is
     * for the composer pill and is keyed by command text, which is **not**
     * unique: a command run twice yields two jobs, and the later description
     * overwrote the earlier one, so an early job's read row would wear the
     * newer job's words. `tools/execute` knows the call id (`exec.callId`) and
     * the description at the same moment, so this table keeps that pair.
     *
     * Same lifetime and cap as `toolDescriptions`: only ever read for a row that
     * still exists, dropped when the session closes, bounded per session.
     */
    this.callDescriptions = new Map();
    /**
     * sessionId -> jobId -> `{ callId }`, from DSH's own `job/registered`
     * session event.
     *
     * `dsh-jobs-local` appends that event through `session.append`, so it
     * reaches this bridge as an ordinary session event, and its payload carries
     * `toolCall.callId` — the one stable key shared with `tools/execute`. Chaining
     * `jobId -> callId -> description` gives each job its own title even when two
     * jobs ran the same command. A registration with no call id keeps an empty
     * `callId` (the job exists, it just cannot be named) and resolves to no
     * title: falling back to the command text is the cross-wiring this join
     * exists to prevent.
     *
     * The event's `label` (the raw command) is deliberately **not** stored: it
     * has no consumer, and keeping it beside a table that must never join by
     * command is how a later reader would mistake it for a fallback path.
     */
    this.jobRegistrations = new Map();
    /**
     * sessionId -> live assistant assembly for the attempt in flight. Reset by
     * each attempt's `start`, so the bridge never merges two attempts into one
     * snapshot. (Paseo's timeline is append-only, so a retry that failed
     * mid-stream can still leave its already-sent prefix visible.)
     */
    this.assistantStreams = new Map();
    this.disposers = [];
    /**
     * Whether this process has served ANY `initialize`.
     *
     * DEAD FIELD: written by `initialize` and never read (`grep this.initialized`
     * finds only the assignment below and this initializer). It is kept so the
     * shape of the object does not change under any external probe; every real
     * decision uses {@link initializedSessions}, because a process-wide boolean
     * lets a session that never initialized of its own accord run on whichever
     * route some other session happened to pin.
     */
    this.initialized = false;
    /**
     * sessionId -> the route table's key was filled by an `initialize` that
     * named this session. A prompt from a session absent from this set would
     * silently inherit the process defaults — the P0 this refactor removes —
     * so it is refused instead. The Set is deliberately NOT emptied by
     * `session/close`: a closed session's agent can be resumed in this process,
     * and a resume that had to initialize again would be a protocol regression.
     */
    this.initializedSessions = new Set();
    /**
     * Ids this bridge has seen `session/close` for, and which nothing has
     * re-initialized since. The only eviction candidates for the three route
     * tables (see `#trimSessionRouteTables`).
     *
     * This exists because "not live and not mid-creation" was **not** a safe
     * eviction predicate: a session that has opened (so it initialized) but has
     * not prompted yet owns no agent, so neither table contains it, and it is the
     * oldest row exactly when the cap is hit. Dropping it there was permanent —
     * the plugin's `#initializedSessions` cache meant `initialize` was never
     * re-sent, and `prompt` refused the session forever. An entry is added here
     * by `closeSession` and removed by `initialize` (and by the trim that drops
     * its row), so the cap only ever recycles ids whose owner has walked away.
     */
    this.closedSessions = new Set();
    /**
     * MCP entries Paseo attached to each session, in DSH's own patch-entry
     * shape (`{ name, config }`), queued until the session's agent exists and
     * consumed by `setup`. The bridge mounts them mechanically — it never
     * hardcodes which plugins those are — so the plugin layer keeps owning the
     * translation (gateway vs. native client vs. refusal).
     */
    this.pendingMcpServers = new Map();
    this.shuttingDown = false;
    this.shutdownTask = undefined;
    /**
     * provider -> the adapter fiber this process loaded for it. One value meant
     * a second `initialize` for a DIFFERENT provider overwrote the first, losing
     * the only dispose handle for an adapter that stayed loaded for the life of
     * the process.
     */
    this.llmFibers = new Map();
    /**
     * In-flight dynamic adapter plugin loads keyed by provider so concurrent
     * `initialize` calls for the same provider share one Cordis plugin mount
     * instead of racing and throwing `DUPLICATE_ADAPTER`.
     * @type {Map<string, Promise<unknown>>}
     */
    this.llmFiberLoads = new Map();
    /**
     * Most recent provider/model route that actually produced a usage sample
     * per session, plus whether an unpriced `paseo-rewind` occurred after it.
     * @type {Map<string, {provider?: string, model?: string, rewoundSinceUsage?: boolean}>}
     */
    this.lastUsageState = new Map();
    /**
     * Weak handles to the open `Session` object that last updated each active
     * session's usage state, moved into {@link retiredSessions} on close so late
     * events from a closed `Session` cannot clobber a same-id fast reopen even
     * before the new agent is created.
     * @type {Map<string, WeakRef<object>>}
     */
    this.lastUsageSessions = new Map();
    /** Closed/disposed `Session` objects whose late events must never update `lastUsageState`. */
    this.retiredSessions = new WeakSet();

    this.disposers.push(
      ctx.on('session/event', (session, event) => {
        // `dsh-compaction-tool-result-pruner` appends a `tool/result` with
        // `surfaceOp.op === 'replace'` to shrink oversized output for the model.
        // Do not forward that model-context copy onto the human timeline (it
        // would overwrite the full output and double-count `toolEnded`).
        if (event.type === 'tool/result' && event.surfaceOp !== null && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
          return;
        }
        const sessionId = String(session.id);
        // Track real usage-bearing assistant turns/attempts (including stream-only
        // usage that DSH's `contextPressure` adopts) and unpriced rewinds so
        // `paseo/usage` never pairs stale pressure with a switched model or
        // pre-rewind surface.
        if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
          if (assistantUsage(event) !== undefined && this.#canTrackUsageState(session, sessionId)) {
            const src = event.data?.message?.source ?? event.data?.source;
            const reqCtx = session.requestContext?.();
            this.lastUsageState.set(sessionId, {
              provider: typeof src?.provider === 'string' ? src.provider : reqCtx?.provider,
              model: typeof src?.model === 'string' ? src.model : reqCtx?.model,
              rewoundSinceUsage: false,
            });
            this.#rememberUsageSession(sessionId, session);
          }
        } else if (
          event.type === 'user/message'
          && event.data?.source?.kind === 'paseo-rewind'
          && this.#canTrackUsageState(session, sessionId)
        ) {
          const prev = this.lastUsageState.get(sessionId) ?? {};
          this.lastUsageState.set(sessionId, { ...prev, rewoundSinceUsage: true });
          this.#rememberUsageSession(sessionId, session);
        }
        // Register a child before forwarding its first event, so Paseo has the
        // parent edge by the time the event lands and never misattributes it.
        this.observeChildSession(session);
        this.observeDelegatedTurn(session, event);
        if (event.type === 'subagent/catalog') {
          this.observeCatalogChild(session, event);
          // A catalog fact changes the tree below this session; cached listings
          // for its ancestors must miss rather than answer the old shape.
          this.subagentCatalogGenerations.set(
            sessionId,
            (this.subagentCatalogGenerations.get(sessionId) ?? 0) + 1,
          );
        }
        // `job/registered` is appended by DSH's jobs registry to the session log,
        // so it reaches the bridge as an ordinary event; absorbing it here is
        // what gives a later `job_output` read an exact call-id join.
        this.observeJobRegistration(session, event);
        // A prompt-issued message has now reached the surface: it is a normal
        // conversation row from here on, so a rewind must resolve it through
        // `planRewind` instead of the pending-message shortcut.
        if (event.type === 'user/message' && typeof event.data?.id === 'string') {
          this.#forgetPendingUserMessage(sessionId, event.data.id);
        }
        // The durable settlement is appended only after every chunk, so publish
        // the live snapshot first. Otherwise the durable copy carries a tail
        // Paseo has not seen, lands after the text row, and splits the answer in
        // two (and the same for reasoning).
        if (event.type === 'assistant/message') this.flushAssistantStreamNow(sessionId);
        const child = this.children.get(sessionId);
        // A child's own events are held until its durable label is known (from
        // its `subagent/descriptor` or the parent catalog), so the single
        // `session.child-opened` Paseo attaches already carries the real title.
        if (child !== undefined && !child.opened) {
          this.holdChildFrame(sessionId, child, { kind: 'event', event });
        } else {
          // An image attachment carries only its reference; the host path Paseo's
          // renderer needs can be resolved here and nowhere else. See
          // `image-host-path.js`.
          this.transport.notify('session.event', {
            sessionId,
            event: withImageHostPaths(this.ctx, this.withJobTitle(sessionId, event)),
          });
        }
      }),
    );
    this.disposers.push(
      ctx.on('agent/status', ({ agent, status }) => {
        this.observeChildSession(agent.session);
        const sessionId = String(agent.session.id);
        const child = this.children.get(sessionId);
        if (child !== undefined && !child.opened) {
          this.holdChildFrame(sessionId, child, { kind: 'status', status });
        } else {
          this.transport.notify('session.status', { sessionId, status });
        }
      }),
    );
    // Live text: DSH's durable session events only exist at step boundaries, so
    // without this transient channel Paseo stays empty for the whole model step
    // and then receives the entire answer at once.
    this.disposers.push(
      ctx.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          this.acceptAssistantStream(agent, frame);
        },
        { global: true },
      ),
    );
  }

  /**
   * Record one native subagent child session from its own durable header.
   * `origin: 'subagent'` is written by every subagent provider and the header's
   * `parentSession` is the direct parent. The child is registered here but not
   * yet reported: {@link holdChildFrame} opens it once a durable label is known.
   * Idempotent.
   */
  observeChildSession(session) {
    const id = String(session.id);
    if (this.children.has(id)) return;
    const header = session.header;
    if (header === undefined || header.origin !== 'subagent') return;
    const parentId = header.parentSession === undefined ? undefined : String(header.parentSession);
    if (parentId === undefined || parentId === '') return;
    this.children.set(id, {
      parentId,
      opened: false,
      buffered: [],
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    });
  }

  /**
   * Fallback registration from the parent-owned `subagent/catalog` fact, which
   * also carries the child's creation label and lifecycle mode. Opens the child
   * immediately when its own session was never observed directly.
   */
  observeCatalogChild(session, event) {
    const data = event.data ?? {};
    const childId = data.childId === undefined ? undefined : String(data.childId);
    if (childId === undefined || childId === '') return;
    const parentId = String(session.id);
    let child = this.children.get(childId);
    if (child === undefined) {
      // The parent's own directory, not the process default: a child of the
      // session running in project B must not be reported with project A's cwd.
      child = { parentId, opened: false, buffered: [], cwd: this.sessionDirectoryFor(parentId) };
      this.children.set(childId, child);
    }
    if (child.label === undefined && data.label !== undefined) child.label = String(data.label);
    if (child.mode === undefined && data.mode !== undefined) child.mode = data.mode;
    if (!child.opened) this.openChild(childId, child);
  }

  /**
   * Register one child from DSH's durable catalog so its live frames are forwarded.
   *
   * A bridge restarts with an empty `children` map while DSH's registry still holds
   * children created by the previous process ("adopted" children). Those never
   * re-emit the two live facts the label hold waits for — the child's own
   * `subagent/descriptor` and the parent's `subagent/catalog` are stored log
   * events, not live notifications — so such a child is registered without a
   * label and every frame is parked until `CHILD_BUFFER_CAP` (500). A reused
   * teammate's turn emits far fewer frames than that, so Paseo never received its
   * `session.turn started` / status and its row stayed completed for the whole
   * turn. Measured on a plugin reload: a teammate reused after the reload polled
   * `completed` throughout, while one spawned after it showed `running`.
   *
   * The durable listing the plugin already requests on every open (to rebuild its
   * tree) carries exactly the two facts the hold was waiting for — the parent edge
   * and the creation label — so registering it here arms live forwarding without a
   * re-announcement that will never come.
   *
   * Idempotent and non-opening: a known entry only fills gaps, and `opened` stays
   * false so the child is still announced by its first live frame with the real
   * title. Frames that raced in before this registration are released as soon as
   * the label makes the hold's condition true (a reload while the child was
   * mid-turn is exactly that shape).
   *
   * @param childId - durable child session id.
   * @param parentId - durable direct parent session id.
   * @param label - creation label from the catalog, when it carries one.
   * @param mode - lifecycle mode (`continuable` / `one-shot`), when present.
   */
  registerCatalogChild(childId, parentId, label, mode) {
    const existing = this.children.get(childId);
    if (existing !== undefined) {
      if (existing.label === undefined && label !== undefined) existing.label = String(label);
      if (existing.mode === undefined && mode !== undefined) existing.mode = mode;
      if (!existing.opened && existing.label !== undefined && existing.buffered.length > 0) {
        this.openChild(childId, existing);
      }
      return;
    }
    // A nested child may be listed before its own parent's entry exists; fall back
    // to the parent's pinned directory the same way the catalog fallback does.
    const parent = this.children.get(parentId);
    const child = {
      parentId,
      opened: false,
      buffered: [],
      cwd: parent?.cwd ?? this.sessionDirectoryFor(parentId),
      ...(label === undefined ? {} : { label: String(label) }),
      ...(mode === undefined ? {} : { mode }),
    };
    this.children.set(childId, child);
  }

  /** Hold one child frame until the child is opened, bounded so output is never lost. */
  holdChildFrame(sessionId, child, frame) {
    // A `subagent/descriptor` is the child's own durable identity; its label is
    // the creation label, so opening here is the first chance at a real title.
    if (frame.kind === 'event' && frame.event.type === 'subagent/descriptor') {
      const data = frame.event.data ?? {};
      if (child.label === undefined && data.label !== undefined) child.label = String(data.label);
      if (child.mode === undefined && data.mode !== undefined) child.mode = data.mode;
    }
    if (child.buffered.length >= CHILD_BUFFER_CAP) child.buffered.shift();
    child.buffered.push(frame);
    if (child.label !== undefined || child.buffered.length >= CHILD_BUFFER_CAP) {
      this.openChild(sessionId, child);
    }
  }

  /** Report a child to Paseo and flush every frame held for it, in order. */
  openChild(sessionId, child) {
    if (child.opened) return;
    const accepted = this.transport.notify('session.child-opened', {
      sessionId,
      parentSessionId: child.parentId,
      ...(child.mode === undefined ? {} : { mode: child.mode }),
      ...(child.label === undefined ? {} : { label: child.label }),
      ...(child.cwd === undefined ? {} : { cwd: child.cwd }),
    });
    if (accepted === false) return;
    child.opened = true;
    const buffered = child.buffered;
    child.buffered = [];
    for (const frame of buffered) {
      if (frame.kind === 'event') {
        // Held frames skipped the live stamp above, so they get it here, on the
        // way out, exactly once.
        this.transport.notify('session.event', {
          sessionId,
          event: withImageHostPaths(this.ctx, this.withJobTitle(sessionId, frame.event)),
        });
      } else this.transport.notify('session.status', { sessionId, status: frame.status });
    }
  }

  /** Whether this server owns the live agent behind a session id. */
  owns(sessionId) {
    return this.sessions.has(sessionId) || this.sessionCreations.has(sessionId);
  }

  /**
   * Fold one transient assistant frame into a throttled, growing snapshot.
   *
   * Only sessions this bridge drives are forwarded: a root it owns, or a child
   * it has already announced to Paseo (so a snapshot never arrives before the
   * `session.child-opened` that gives it a home). An internal agent — a title
   * or compaction helper — is not Paseo's to show.
   */
  acceptAssistantStream(agent, frame) {
    if (frame === null || typeof frame !== 'object') return;
    const sessionId = String(agent.session.id);
    if (!this.owns(sessionId) && this.children.get(sessionId)?.opened !== true) return;

    if (frame.type === 'start') {
      if (typeof frame.turn !== 'number' || typeof frame.step !== 'number') return;
      // One turn/step can be attempted more than once: DSH retries a failed
      // request inside the same step, and each attempt starts a fresh frame
      // series with its own `attemptId`. The assembler is reset here (correctly
      // — the plugin must not see attempt 1's text prepended to attempt 2's),
      // but the *item id* the plugin derives from turn/step alone cannot tell
      // the two apart, so a growing snapshot of attempt 2 would be appended to
      // attempt 1's row by Paseo's prefix rule and the answer would read as
      // gibberish. Passing the attempt through is what lets the plugin suffix
      // it; `frame.attemptId` is DSH's own identity for the attempt
      // (`LlmAttemptId`, unique within the agent's lifecycle).
      this.assistantStreams.set(sessionId, {
        assembler: new BlockAssembler(),
        turn: frame.turn,
        step: frame.step,
        ...(typeof frame.attemptId === 'string' ? { attempt: frame.attemptId } : {}),
        lastSentAt: 0,
        reasoning: '',
        text: '',
        // First/last publication times of a *text* chunk, on DSH's own clock.
        // The stats row needs the generation window, and only these frames
        // carry the moment each token was produced; measuring at the plugin
        // instead would stretch it by IPC and throttle latency.
        startedAt: Date.now(),
        firstTextAt: undefined,
        lastTextAt: undefined,
      });
      return;
    }

    const state = this.assistantStreams.get(sessionId);
    // A chunk before `start` carries no turn/step to attach it to; dropping it
    // is honest, and the durable `assistant/message` still carries the step.
    if (state === undefined) return;

    if (frame.type === 'chunk') {
      if (frame.chunk === undefined) return;
      // Only text chunks define the generation window. Reasoning and tool-call
      // deltas have no bearing on output throughput, and counting them would
      // report a speed for tokens that never became the answer.
      if (frame.chunk.type === 'text-delta') {
        const at = typeof frame.time === 'number' ? frame.time : Date.now();
        if (state.firstTextAt === undefined) state.firstTextAt = at;
        state.lastTextAt = at;
      }
      state.assembler.push(frame.chunk);
      this.flushAssistantStream(sessionId, state, false);
      return;
    }
    if (frame.type === 'end') {
      // Force one last snapshot so the final tokens are not left behind by the
      // throttle; the durable message then contributes only the tail (usually
      // nothing, which Paseo drops rather than duplicating).
      this.flushAssistantStream(sessionId, state, true);
      this.assistantStreams.delete(sessionId);
    }
  }

  /**
   * Force the in-flight live snapshot out before its durable settlement.
   *
   * Called from the `session/event` handler when `assistant/message` is about to
   * be forwarded, so the durable copy contributes only an empty tail. Without
   * it a throttled final chunk would make the durable carry text (or reasoning)
   * Paseo had not seen, appended after the growing row, splitting the message.
   */
  flushAssistantStreamNow(sessionId) {
    const state = this.assistantStreams.get(sessionId);
    if (state !== undefined) this.flushAssistantStream(sessionId, state, true);
  }

  /** Publish the current snapshot when it grew and the cadence allows it. */
  flushAssistantStream(sessionId, state, force) {
    const now = Date.now();
    if (!force && now - state.lastSentAt < ASSISTANT_STREAM_INTERVAL_MS) return;

    let blocks;
    try {
      blocks = state.assembler.blocks();
    } catch {
      // An open block the assembler cannot render is not worth a frame; the
      // durable `assistant/message` is still complete.
      return;
    }
    const reasoning = blocks
      .filter((block) => block.type === 'reasoning')
      .map((block) => block.text)
      .join('\n');
    const text = blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    // Send only the half that changed. Paseo merges a snapshot into the previous
    // row only when they are adjacent and of the same type, so re-sending the
    // unchanged half would interleave reasoning and text rows and fragment the
    // answer; omitting it keeps each half's rows contiguous.
    const reasoningChanged = reasoning !== state.reasoning;
    const textChanged = text !== state.text;
    if (!reasoningChanged && !textChanged) return;
    state.lastSentAt = now;
    state.reasoning = reasoning;
    state.text = text;
    if (text === '' && reasoning === '') return;

    this.transport.notify('session.event', {
      sessionId,
      event: {
        type: ASSISTANT_DELTA_EVENT,
        data: {
          turn: state.turn,
          step: state.step,
          // Present only when DSH named the attempt. A bridge that cannot name
          // it must not invent one: the plugin treats an absent field as "the
          // first and only attempt" and keeps its old id, which is what an older
          // bridge means by sending this frame at all.
          ...(state.attempt === undefined ? {} : { attempt: state.attempt }),
          ...(reasoningChanged ? { reasoning } : {}),
          ...(textChanged ? { text } : {}),
          // The step's generation window, measured from DSH's own chunk
          // timestamps. Absent when the route never streamed text, which is how
          // the plugin tells "no measurable window" from "instant".
          ...(state.firstTextAt === undefined ? {} : { startedAt: state.startedAt, firstTextAt: state.firstTextAt }),
          ...(state.lastTextAt === undefined ? {} : { lastTextAt: state.lastTextAt }),
        },
      },
    });
  }

  /**
   * The route the profile itself configured, used when neither the caller nor
   * the constructor named one. Undefined when no default-model service is
   * composed, which callers must treat as an error rather than guess around.
   */
  profileDefault() {
    try {
      const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.();
      if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') return selection;
    } catch {
      /* the deployment composes no default-model service */
    }
    return undefined;
  }

  /**
   * Keep {@link sessionCwd}, {@link sessionRoutes} and
   * {@link initializedSessions} bounded, and keep their key sets identical.
   *
   * {@link sessionTitles} is a fourth, sparser table keyed the same way (only
   * Paseo sessions carry a name). It does not drive the bound, but an evicted
   * route row drops its title with it — the re-initialize that row already owes
   * re-supplies the name.
   *
   * Called with the id `initialize` just wrote. The three tables are re-inserted
   * first so eviction order is least-recently-initialized rather than
   * first-ever-seen: a session re-initialized after a rewind (same DSH id, new
   * provider session id) is exactly the one a parked process is about to resume,
   * and it must not be the entry dropped. Then the oldest keys beyond
   * {@link MAX_SESSION_ROUTE_ENTRIES} are removed from all three at once — a
   * surviving `initializedSessions` entry whose route was evicted would let a
   * prompt run on another session's process defaults, the cross-talk this
   * refactor removes.
   *
   * **Only sessions this bridge has seen close are evicted, and that ordering is
   * the whole point.** The old predicate was "not live and not mid-creation",
   * which looks equivalent and is not: a session that was opened (so it
   * initialized, in the documented order) but has not prompted yet is in neither
   * `sessions` nor `sessionCreations` — its agent does not exist — and it is
   * exactly the *oldest* row once a process has served a few hundred
   * conversations. Evicting it was unrecoverable rather than "re-initialized on
   * next use": the plugin caches "this session is initialized"
   * (`dsh-process.ts` `#initializedSessions`), so it never re-sends `initialize`,
   * `prompt` refused with "not initialized", and the session could not be
   * prompted again until it was closed and reopened. {@link closedSessions} is
   * the missing distinction: an id enters it in `closeSession`, leaves it when it
   * initializes again, and only its members are eligible.
   *
   * The cap still holds unconditionally. When there are not enough closed rows
   * to satisfy it (a client that opened more than the cap and closed none), the
   * overflow is taken from the remaining rows oldest-first — the bound matters
   * more than the preference — and every id dropped that way is named in the log,
   * because those are the ones the plugin must re-initialize to use.
   *
   * @param {string} keep - id of the session just initialized.
   */
  #trimSessionRouteTables(keep) {
    const route = this.sessionRoutes.get(keep);
    if (route !== undefined) {
      this.sessionRoutes.delete(keep);
      this.sessionRoutes.set(keep, route);
    }
    const keepCwd = this.sessionCwd.get(keep);
    if (keepCwd !== undefined) {
      this.sessionCwd.delete(keep);
      this.sessionCwd.set(keep, keepCwd);
    }
    if (this.initializedSessions.has(keep)) {
      this.initializedSessions.delete(keep);
      this.initializedSessions.add(keep);
    }
    // A session that just initialized is in use, so it is no longer a close
    // candidate: leaving it here would let its own close order make it evictable
    // while the caller that just initialized it is about to prompt.
    this.closedSessions.delete(keep);
    let excess = this.sessionRoutes.size - MAX_SESSION_ROUTE_ENTRIES;
    if (excess <= 0) return;

    /** Forget one row from all three tables. @param {string} key */
    const drop = (key) => {
      this.sessionRoutes.delete(key);
      this.sessionCwd.delete(key);
      this.initializedSessions.delete(key);
      // The title table is sparser than these three (only Paseo sessions carry
      // one) and does not drive the bound, but an evicted row must not leave a
      // name behind: the plugin re-sends it on the re-initialize it already owes.
      this.sessionTitles.delete(key);
      // Identity is per session exactly like the route; an evicted route row must
      // not leave a stale identity behind (the re-initialize re-supplies it).
      this.sessionIdentity.delete(key);
      // Job titles are the same kind of row: useless without the session they
      // belong to, and unbounded if a process that outlives every conversation
      // never drops them. They outlive `session/close` (a refresh reopens the
      // same id) and die here with the route row.
      this.callDescriptions.delete(key);
      this.jobRegistrations.delete(key);
      this.lastUsageState.delete(key);
      this.lastUsageSessions.delete(key);
      this.closedSessions.delete(key);
    };

    let droppedClosed = 0;
    for (const key of [...this.closedSessions]) {
      if (droppedClosed >= excess) break;
      if (key === keep) continue;
      // Closed and untouched by a resume since: this is the parked tail the cap
      // exists for, and the plugin re-initializes it on its next attach.
      if (this.sessions.has(key) || this.sessionCreations.has(key)) continue;
      drop(key);
      droppedClosed += 1;
    }
    if (droppedClosed > 0) {
      process.stderr.write(
        `[bridge] dropped ${String(droppedClosed)} closed session route/cwd/initialized entr(y/ies) `
        + `(cap ${String(MAX_SESSION_ROUTE_ENTRIES)})\n`,
      );
    }

    excess = this.sessionRoutes.size - MAX_SESSION_ROUTE_ENTRIES;
    if (excess <= 0) return;
    // Hard bound, softer candidate set. Reaching here means more than the cap is
    // open-but-unclosed, which no well-behaved client does; the alternative
    // (growing without bound in a process that outlives every conversation) is
    // worse. Naming the ids is what makes the consequence — each one must
    // `initialize` again, which the plugin does on the next gate refusal —
    // diagnosable instead of looking like a session that mysteriously will not
    // prompt.
    const overflow = [];
    for (const key of [...this.sessionRoutes.keys()]) {
      if (overflow.length >= excess) break;
      if (key === keep) continue;
      if (this.sessions.has(key) || this.sessionCreations.has(key)) continue;
      overflow.push(key);
    }
    for (const key of overflow) drop(key);
    // Prune close markers whose row is already gone (an id closed twice, or
    // dropped by the pass above): without this the set would keep ids the three
    // tables no longer hold and drift away from them.
    for (const key of [...this.closedSessions]) {
      if (!this.sessionRoutes.has(key)) this.closedSessions.delete(key);
    }
    if (overflow.length > 0) {
      process.stderr.write(
        `[bridge] dropped ${String(overflow.length)} OPEN (unclosed) session route/cwd/initialized entr(y/ies) `
        + `to hold the ${String(MAX_SESSION_ROUTE_ENTRIES)} cap: ${overflow.join(", ")}\n`
        + '[bridge] those sessions must `initialize` again before they can prompt; '
        + 'the plugin re-initializes them when a prompt is refused\n',
      );
    }
  }

  /**
   * The route a session composes with: what `initialize` recorded for it, and
   * the process defaults only as a fallback for the fields it did not pin.
   *
   * A complete object is always returned so `createSession` never has to merge
   * two sources itself — the merge point is here, once.
   *
   * A pinned `reasoningEffort: null` is a DELIBERATE CLEAR (`configSet` with
   * `reasoningEffort: null`), not "nothing pinned": it must answer `undefined`,
   * because falling back to the process default would resurrect the thinking
   * level the user just removed. `undefined` in the row (only pre-marker rows
   * have it) keeps the old inheritance.
   *
   * @param {string | undefined} sessionId
   * @returns {{provider: string | undefined, model: string | undefined,
   *   reasoningEffort: string | undefined, maxTokens: number | undefined}}
   */
  routeFor(sessionId) {
    const pinned = sessionId === undefined ? undefined : this.sessionRoutes.get(sessionId);
    return {
      provider: pinned?.provider ?? this.provider,
      model: pinned?.model ?? this.model,
      reasoningEffort: pinned === undefined
        ? this.reasoningEffort
        : pinned.reasoningEffort === null
          ? undefined
          : pinned.reasoningEffort ?? this.reasoningEffort,
      maxTokens: pinned?.maxTokens ?? this.maxTokens,
    };
  }

  /**
   * The Paseo identity of one DSH session, following subagent parent edges.
   *
   * The plugin initializes only sessions it opens; a native subagent session is
   * created by DSH and never `initialize`s itself. Its identity is its parent's
   * — the `children` table records the direct `parentId` from the child's own
   * durable header / the parent's catalog, and a nested child may point at a
   * parent that is itself a child. Walk until a row is found; no row anywhere
   * means "no identity" (never the process default or the first session).
   *
   * @param {string} sessionId - DSH session id of the executing agent.
   * @returns {{agentId?: string, agentCwd?: string, workspaceId?: string} | undefined}
   */
  identityForSession(sessionId) {
    const direct = this.sessionIdentity.get(sessionId);
    if (direct !== undefined) return direct;
    const seen = new Set([sessionId]);
    let current = this.children.get(sessionId)?.parentId;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const inherited = this.sessionIdentity.get(current);
      if (inherited !== undefined) return inherited;
      current = this.children.get(current)?.parentId;
    }
    return undefined;
  }

  /**
   * The `DSH_PASEO_*` overlay for one shell-tool execution.
   *
   * This is the resolver registered with `ctx.shellEnv`: it reads the execution's
   * own DSH session id (`execution.agent.session.header.id`) and answers only
   * that session's identity. An execution with no agent or no identity row
   * answers `{}` — the shell environment must stay empty rather than inherit a
   * neighbour's values.
   *
   * @param {object | undefined} execution - DSH `ToolExecution`.
   * @returns {Record<string, string>}
   */
  identityEnvForExecution(execution) {
    const sessionId = execution?.agent?.session?.header?.id;
    if (sessionId === undefined || sessionId === null || String(sessionId) === '') return {};
    const identity = this.identityForSession(String(sessionId));
    if (identity === undefined) return {};
    return {
      ...(identity.agentId === undefined ? {} : { DSH_PASEO_AGENT_ID: identity.agentId }),
      ...(identity.agentCwd === undefined ? {} : { DSH_PASEO_AGENT_CWD: identity.agentCwd }),
      ...(identity.workspaceId === undefined ? {} : { DSH_PASEO_WORKSPACE_ID: identity.workspaceId }),
      ...(identity.agentProvider === undefined ? {} : { DSH_PASEO_AGENT_PROVIDER: identity.agentProvider }),
      ...(identity.agentMode === undefined ? {} : { DSH_PASEO_AGENT_MODE: identity.agentMode }),
      ...(identity.hubConfigJson === undefined ? {} : { DSH_PASEO_HUB_CONFIG_JSON: identity.hubConfigJson }),
      ...(identity.bbThreadStorage === undefined ? {} : { DSH_BB_THREAD_STORAGE: identity.bbThreadStorage }),
      ...(identity.paseoThreadStorage === undefined ? {} : { DSH_PASEO_THREAD_STORAGE: identity.paseoThreadStorage }),
    };
  }

  /**
   * Validate the route and record it — for one session when `params.sessionId`
   * is present, as this process's defaults when it is not.
   *
   * The two forms are the same validation; only the destination differs. A
   * session-scoped call resolves against that session's own previously pinned
   * route (falling back to the process defaults), so re-initializing a session
   * with just a `cwd` keeps its route instead of silently adopting whatever
   * another session last pinned process-wide.
   *
   * No idempotence conflict: several sessions each send their own `initialize`
   * with a different `sessionId`, which is how one process serves many Paseo
   * sessions at once.
   *
   * `title` is Paseo's own agent name, forwarded by the plugin from the
   * session's `config.title`. It is remembered for the session and written as
   * the DSH session title when the session goes live (see
   * {@link applySessionTitle}); a non-string or empty value is ignored rather
   * than refused, because the name is a label and an older Paseo build that
   * sends none must not break the open.
   */
  async initialize(params) {
    if (params.cwd === undefined) throw new TypeError('initialize requires cwd');
    if (params.systemPrompt !== undefined && typeof params.systemPrompt !== 'string') {
      throw new TypeError('initialize systemPrompt must be a string');
    }
    if (params.systemPrompt && !params.sessionId) throw new Error('systemPrompt requires sessionId');
    if (params.reasoningEffort !== undefined) effortOf(params.reasoningEffort);
    const cwd = resolve(params.cwd);
    const sessionId = params.sessionId === undefined || params.sessionId === null
      ? undefined
      : String(params.sessionId);
    const title = typeof params.title === 'string' && params.title.trim() !== ''
      ? params.title
      : undefined;
    const identity = normalizePaseoIdentity(params.identity);
    if (identity !== undefined && sessionId === undefined) {
      throw new Error('initialize identity requires sessionId');
    }
    const fallback = this.profileDefault();
    const pinned = sessionId === undefined ? undefined : this.sessionRoutes.get(sessionId);
    // The session's own route outranks the process defaults: they are the
    // values some OTHER session pinned, and inheriting them here is precisely
    // the cross-talk this refactor removes.
    const provider = params.provider ?? pinned?.provider ?? this.provider ?? fallback?.provider;
    const model = params.model ?? pinned?.model ?? this.model ?? fallback?.model;
    if (provider === undefined || model === undefined) {
      throw new Error('no provider/model was given and this profile configures no default model');
    }
    // `null` in the row means "this session explicitly cleared its thinking
    // level" (see `routeFor`); re-inheriting here would undo that clear on the
    // next reconnect, when the plugin re-sends `initialize` without an effort.
    // Only inherit a thinking effort from a route whose provider AND model
    // match the target route: carrying `xhigh` from model A onto model B that
    // only supports `high` would fail `resolveCallConfig` on open.
    const sameTargetRoute = (candidate) =>
      candidate !== undefined && candidate.provider === provider && candidate.model === model;
    let reasoningEffort;
    if (params.reasoningEffort !== undefined) {
      reasoningEffort = effortOf(params.reasoningEffort);
    } else if (sameTargetRoute(pinned) && pinned.reasoningEffort === null) {
      reasoningEffort = undefined;
    } else if (sameTargetRoute(pinned) && pinned.reasoningEffort !== undefined) {
      reasoningEffort = pinned.reasoningEffort;
    } else if (this.provider === provider && this.model === model && this.reasoningEffort !== undefined) {
      reasoningEffort = this.reasoningEffort;
    } else if (sameTargetRoute(fallback) && fallback.reasoningEffort !== undefined) {
      reasoningEffort = effortOf(fallback.reasoningEffort);
    } else {
      reasoningEffort = undefined;
    }

    if (!this.hasAdapterFor(provider)) {
      const adapter = this.options.adapters?.[provider];
      if (adapter === undefined) {
        throw new Error(
          `no adapter registered for provider "${provider}"; declare it in the profile's llm route `
          + 'or list it under the paseo-bridge `adapters` config',
        );
      }
      // Keyed by provider and deduplicated across concurrent `initialize` calls
      // so two sessions never mount the same Cordis adapter plugin twice.
      if (!this.llmFibers.has(provider)) {
        let load = this.llmFiberLoads.get(provider);
        if (load === undefined) {
          const pending = (async () => {
            const mod = await import(adapter);
            const fiber = await this.ctx.plugin(mod);
            this.llmFibers.set(provider, fiber);
            return fiber;
          })().finally(() => {
            if (this.llmFiberLoads.get(provider) === pending) this.llmFiberLoads.delete(provider);
          });
          this.llmFiberLoads.set(provider, pending);
          load = pending;
        }
        await load;
      }
    }

    const maxTokens = params.maxTokens ?? pinned?.maxTokens;
    await this.ctx.get('llm').resolveCallConfig({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    });

    // Dead field, kept only for shape stability (see its declaration).
    this.initialized = true;
    if (sessionId === undefined) {
      this.cwd = cwd;
      this.provider = provider;
      this.model = model;
      this.reasoningEffort = reasoningEffort;
      this.maxTokens = params.maxTokens;
    } else {
      // Unlike route defaults, an omitted prompt clears the previous owner's
      // customization. Never inherit another session's or a prior open's text.
      // Validate the prompt service BEFORE any live switch: a missing service
      // must fail the initialize without applying half of it.
      const prompt = params.systemPrompt ?? '';
      if (prompt && this.ctx.get('systemPrompt') === undefined) {
        throw new Error('systemPrompt service is not mounted in this profile');
      }
      const live = this.sessions.get(sessionId);
      // A reconnect can re-initialize a session whose agent is already live. The
      // route table is what `routeFor` answers with, so leaving the agent on its
      // old selection would make the bridge's own state disagree with the agent
      // it is describing — and `paseo/usage` prices against the selection.
      // Apply the live switch first (0.2.2 `agent.model.select`; 0.2.1 the
      // caller-owned ref): `applyLiveSelection` also re-checks that the agent is
      // still the one this server owns. If it throws, no prompt/route-table
      // state below is written, so a failed initialize cannot leave the bridge
      // claiming a route the agent never took. A retry replays the same switch
      // (a no-op when the recorded selection already matches).
      if (live !== undefined) {
        this.applyLiveSelection(live, sessionId, {
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        });
      }
      this.sessionSystemPrompts.set(sessionId, prompt);
      if (live) this.installSystemPrompt(sessionId, live.handle.agent.ctx);
      this.sessionCwd.set(sessionId, cwd);
      // The current open's identity is authoritative: an open without one clears
      // a previous row, so a stale agent id can never outlive its session.
      if (identity === undefined) this.sessionIdentity.delete(sessionId);
      else this.sessionIdentity.set(sessionId, identity);
      // Remember Paseo's name for this agent; `createSession` applies it once
      // the session is live. A later initialize without a title leaves the
      // known name alone (an omitted title is "no update", not "clear").
      if (title !== undefined) this.sessionTitles.set(sessionId, title);
      // `null` (not `undefined`) records "resolved to no thinking level", so a
      // later `configSet` clear and a merely-unpinned row stay distinguishable.
      this.sessionRoutes.set(sessionId, { provider, model, reasoningEffort: reasoningEffort ?? null, maxTokens });
      this.initializedSessions.add(sessionId);
      this.#trimSessionRouteTables(sessionId);
    }
    return {
      serverInfo: {
        name: 'deepseek-harness-paseo-bridge',
        version: '0.1.0',
      },
      route: { provider, model, reasoningEffort: reasoningEffort ?? null },
    };
  }

  /**
   * Queue one identified prompt for a session, creating its agent on first use.
   *
   * The receipt carries `sourceKind` as an OPTIONAL addition to the SDK-shaped
   * `{ messageId }` reply: the producer kind the `user/message` event for this
   * prompt carries (`{ messageId, sourceKind? }`), so the plugin can report a
   * host-injected message as injected context instead of as a user bubble. It is
   * the same `source` object handed to `createUserMessage`, i.e. exactly
   * `event.data.source.kind` of the DSH event this call appends — today `'user'`
   * for anything the human authored and `'paseo'` for Paseo's own
   * `<paseo-system>` envelopes (see `paseo-system-envelope.js`); Paseo's
   * `kind="user-message"` wrapper quotes human text and stays `'user'`.
   *
   * A consumer that predates the field sees the old reply unchanged, and a
   * consumer reading it treats a missing `sourceKind` as `'user'` — there is no
   * other producer that could have sent the prompt without the bridge seeing it.
   */
  async prompt(params) {
    // Per session, not per process: a process-wide gate let a session that had
    // never initialized run on another session's route without saying so.
    const sessionId = String(params.sessionId);
    if (!this.initializedSessions.has(sessionId)) {
      // The `initialize`-required marker is a stable protocol token, not prose:
      // the route tables are bounded, so an id can legitimately lose its row (see
      // `#trimSessionRouteTables`) while the plugin's own cache still says
      // "initialized". The plugin keys its one-shot self-heal on this substring
      // (`dsh-process.ts` `#isNotInitializedError`), which is what lets a prompt
      // recover without the user closing and reopening the session. Keep the
      // token and the explanation on one line so both readers agree.
      throw new Error(
        `paseo bridge is not initialized for session ${sessionId}; `
        + 'send `initialize` with this sessionId before prompting',
      );
    }
    // Track the delivery before the first await: this is the window in which a
    // `session/cancel` has no agent to aim at yet (cold session) or no turn to
    // cancel yet (attachment admission on a live one). See `cancel`.
    const delivery = this.#beginPromptDelivery(sessionId);
    try {
      const rec = await this.getOrCreateSession(sessionId);
      this.assertLiveAgent(rec, params.sessionId);
      const content = await durablePromptContent(this.ctx, params.contentBlocks ?? []);
      this.assertLiveAgent(rec, params.sessionId);
      // The exact value `append('user/message', …)` will record as its
      // `source.kind` — computed once so the receipt cannot disagree with the log.
      const source = promptSource(content);
      const message = createUserMessage({ content, source });
      // Tracked before delivery, not after: the id is what a rewind matches, and
      // the agent could (in principle) append it before this call returns.
      this.#trackPendingUserMessage(sessionId, String(message.id));
      // A steer belongs inside the turn already running; a plain prompt starts the
      // next one. Without this distinction an interjection queues behind the very
      // turn it was meant to correct.
      try {
        if (params.delivery === 'steer') rec.handle.agent.steer(message);
        else rec.handle.agent.followup(message);
      } catch (error) {
        // The delivery never happened, so this id cannot be waiting on a surface
        // append; leaving it tracked would let a later rewind call it "pending".
        this.#forgetPendingUserMessage(sessionId, String(message.id));
        throw error;
      }
      if (delivery.canceled) {
        // A stop arrived while this delivery was in flight. It could not be
        // applied there: DSH cancels only active work and does not arm later
        // work, so cancelling before this delivery would let the followup open
        // the very turn the user stopped. Apply it after the turn is open.
        rec.handle.agent.cancel({ kind: 'user' });
      }
      return { messageId: String(message.id), sourceKind: String(source.kind) };
    } finally {
      this.#endPromptDelivery(sessionId, delivery);
    }
  }

  /** Track one prompt between admission and the delivery that opens its turn. */
  #beginPromptDelivery(sessionId) {
    let deliveries = this.promptDeliveries.get(sessionId);
    if (deliveries === undefined) {
      deliveries = new Set();
      this.promptDeliveries.set(sessionId, deliveries);
    }
    const delivery = { canceled: false };
    deliveries.add(delivery);
    return delivery;
  }

  /** Drop one finished delivery; the map only holds in-flight deliveries. */
  #endPromptDelivery(sessionId, delivery) {
    const deliveries = this.promptDeliveries.get(sessionId);
    if (deliveries === undefined) return;
    deliveries.delete(delivery);
    if (deliveries.size === 0) this.promptDeliveries.delete(sessionId);
  }

  /**
   * Remember one prompt-issued message id until its `user/message` event lands.
   *
   * Oldest entries are evicted at {@link MAX_PENDING_USER_MESSAGES}: the table is
   * only an identification aid for a rewind, and a session that queues more
   * in-flight prompts than that has bigger problems than a stale entry.
   *
   * @param {string} sessionId - the session the prompt was issued for.
   * @param {string} messageId - the DSH message id the prompt receipt returned.
   */
  #trackPendingUserMessage(sessionId, messageId) {
    let pending = this.pendingUserMessages.get(sessionId);
    if (pending === undefined) {
      pending = new Set();
      this.pendingUserMessages.set(sessionId, pending);
    }
    pending.add(messageId);
    while (pending.size > MAX_PENDING_USER_MESSAGES) {
      const oldest = pending.values().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
  }

  /**
   * Stop tracking one message id (it landed on the surface, or its delivery
   * failed and it will never be queued).
   *
   * @param {string} sessionId - owning session.
   * @param {string} messageId - the id to forget.
   */
  #forgetPendingUserMessage(sessionId, messageId) {
    const pending = this.pendingUserMessages.get(sessionId);
    if (pending === undefined) return;
    pending.delete(messageId);
    if (pending.size === 0) this.pendingUserMessages.delete(sessionId);
  }

  /**
   * The message behind a rewind token never reached the visible conversation.
   *
   * Called only after `planRewind` failed to find the token on the surface. A
   * message this bridge issued that never produced a `user/message` event is
   * still queued (or was discarded with the inbox by the daemon's own
   * pre-rewind cancel) — it is not "already rewound or compacted", which is
   * what the caller would otherwise report.
   *
   * The chosen behaviour is (b) from the P3 brief: withdraw it from the pending
   * queue and answer success. Waiting for it to commit (a) would hold the rewind
   * for a whole model step and, on the daemon path, is impossible: the host
   * cancels the run before calling revert, and that cancel clears the inbox, so
   * the message can never commit. Refusing (c) would leave the message queued
   * and still sendable after the user explicitly withdrew it.
   *
   * Nothing is appended to the log: the message has no surface node, so there is
   * no range to replace, and a `files` rewind has no conversation half at all —
   * for that scope the honest answer is a refusal (a queued message is not a
   * file-restore anchor).
   *
   * @param {object} agent - the live agent the session owns.
   * @param {object} session - that agent's DSH session.
   * @param {unknown} token - the `revertToken` Paseo handed back.
   * @param {"conversation" | "both" | "files"} scope - normalised revert scope.
   * @returns {{kind: 'success', text: string} | undefined} receipt when the
   *   token named a pending message, `undefined` when it did not.
   */
  #withdrawPendingUserMessage(agent, session, token, scope) {
    const messageId = tokenMessageId(token);
    if (messageId === undefined) return undefined;
    const sessionId = String(session.id);
    const inbox = agent.inbox;
    const queued = [ ...(inbox?.nextStep ?? []), ...(inbox?.nextTurn ?? []) ]
      .some((message) => String(message?.id) === messageId);
    const tracked = this.pendingUserMessages.get(sessionId)?.has(messageId) === true;
    if (!queued && !tracked) return undefined;
    if (scope === 'files') {
      // A files-only rewind never withdraws a message, and this one has no
      // surface node to anchor a restore at. Say exactly that instead of the
      // generic "already rewound or compacted" line, which is false here.
      throw new Error('这条消息还没有进入对话，不能作为文件恢复的锚点；如需撤销它请使用对话撤回');
    }
    if (queued) {
      // Still queued (a direct caller's flow; the daemon path already cleared it
      // with the pre-rewind cancel). Remove it so it can never be sent later.
      // This is synchronous with the check above, so the agent loop cannot claim
      // it in between — a claimed message is no longer in the inbox.
      if (typeof inbox?.remove !== 'function') {
        throw new Error('这条消息还在待发队列中，但当前 DSH 不提供从队列移除的能力；请等它发送完成后再撤回');
      }
      inbox.remove(messageId);
    } else if (agent.status !== 'idle') {
      // Tracked, no longer queued, and the agent is still running: the step loop
      // has already claimed the message and is about to append it (`claim()`
      // removes it from the inbox before `session.append`). Answering success
      // here would claim a withdrawal that may not happen — refuse with the
      // transient reason instead, and keep it tracked so a retry works.
      throw new Error('这条消息还在发送中，稍后再撤回');
    }
    // Withdrawn for good: a later rewind naming the same id must be refused as a
    // message that is not in the conversation, not withdrawn twice.
    this.#forgetPendingUserMessage(sessionId, messageId);
    return {
      kind: 'success',
      text: `Withdrawn pending message ${messageId} before it reached the conversation`,
    };
  }

  /**
   * Cancel the running turn while keeping the session and its history alive, so
   * the conversation can continue afterwards.
   */
  async cancel(params) {
    const sessionId = String(params.sessionId);
    // Mark every delivery that has not reached its followup/steer yet. This
    // covers the cold-session window (agent creation in flight) and the shorter
    // one where a live agent is still being prepared: both are "the user pressed
    // stop before the turn opened".
    const deliveries = this.promptDeliveries.get(sessionId);
    if (deliveries !== undefined) {
      for (const delivery of deliveries) delivery.canceled = true;
    }
    const rec = this.sessions.get(sessionId);
    if (rec === undefined) {
      if (deliveries === undefined) {
        // No live agent and no prompt being delivered: there is nothing to
        // stop. Keep the loud refusal instead of answering "canceled".
        throw new Error(`unknown or not-yet-created session: ${sessionId}`);
      }
      // The prompt we just marked is creating the agent. Its delivery applies
      // the stop as soon as the turn is opened, so this receipt is honest.
      return { canceled: true };
    }
    this.assertLiveAgent(rec, sessionId);
    rec.handle.agent.cancel({ kind: 'user' });
    return { canceled: true };
  }

  /**
   * Resolve the `planMode` service for a live agent (preferring preset-scoped
   * services via `agentPresets.serviceFor(agent, 'planMode')`, falling back to
   * the root `ctx.get('planMode')`).
   */
  #planModeFor(agent) {
    if (agent !== undefined) {
      const scoped = this.ctx.get('agentPresets')?.serviceFor?.(agent, 'planMode');
      if (scoped !== undefined) return scoped;
    }
    return this.ctx.get('planMode');
  }

  /** Whether this runtime exposes plan mode either at root or via an agent preset. */
  #hasPlanModeCapability() {
    if (this.ctx.get('planMode') !== undefined) return true;
    const presets = this.ctx.get('agentPresets');
    if (presets === undefined) return false;
    for (const rec of this.sessions.values()) {
      if (presets.serviceFor?.(rec.handle.agent, 'planMode') !== undefined) return true;
    }
    if (typeof presets.list === 'function') {
      try {
        const entries = presets.list();
        if (Array.isArray(entries) && entries.some((entry) => entry?.id === 'standard' || entry?.planMode === true)) {
          return true;
        }
      } catch {
        /* ignore */
      }
    }
    return false;
  }

  /** Report the mounted plan state for one session, or the queued intent before it exists. */
  async planGet(params) {
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      if (!this.#hasPlanModeCapability()) return { available: false, active: false, pending: false };
      // Per session: a single boolean answered "plan is on" for EVERY session
      // in the process as soon as one of them queued it.
      return {
        available: true,
        active: this.pendingPlanMode.get(params.sessionId) === true,
        pending: false,
      };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const planMode = this.#planModeFor(rec.handle.agent);
    if (planMode === undefined) return { available: false, active: false, pending: false };
    const state = planMode.get(rec.handle.agent);
    return { available: true, active: state.active === true, pending: state.pending === true };
  }

  /** Select plan mode for one session, queueing the intent until its agent exists. */
  async planSet(params) {
    const active = params.active === true;
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      if (!this.#hasPlanModeCapability()) throw new Error('plan mode is not mounted in this profile');
      this.pendingPlanMode.set(params.sessionId, active);
      return { available: true, active, pending: false, outcome: 'queued' };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const planMode = this.#planModeFor(rec.handle.agent);
    if (planMode === undefined) throw new Error('plan mode is not mounted in this profile');
    const outcome = planMode.set(rec.handle.agent, active);
    const state = planMode.get(rec.handle.agent);
    return {
      available: true,
      active: state.active === true,
      pending: state.pending === true,
      outcome,
    };
  }

  /**
   * Mutate the per-agent route, or queue the change for a session whose agent
   * does not exist yet.
   *
   * The queued form writes {@link sessionRoutes} for THAT session and never the
   * process defaults: before the split, switching a model on a session that had
   * not created its agent yet rewrote the defaults every later session would
   * inherit, so a pick made in one composer silently re-routed the next one.
   */
  async configSet(params) {
    if (typeof params.preset === 'string' && params.preset !== '') {
      await this.setPreset(params.sessionId, params.preset);
    }
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      // Merge into the route `initialize` pinned for THIS session. A session
      // that never initialized has no route of its own, and `routeFor` would
      // answer with the PROCESS defaults — which are allowed to be empty
      // (`this.provider` / `this.model` are unset until some route is pinned).
      // Writing that answer back as a "complete" row snapshotted values this
      // session never pinned, and the visible damage was the thinking level: an
      // explicit clear (the plugin sends `reasoningEffort: null`) was stored as
      // `undefined`, which `routeFor` then read as "not pinned" and answered
      // with the process default — the clear silently came back. The pinned row
      // is the only place a clear can survive as `null`, so refuse rather than
      // invent a row. `paseo/config/set` from the plugin always follows the
      // session's own `initialize`, so this only fires for a client that skipped
      // the documented order.
      const pinned = this.sessionRoutes.get(params.sessionId);
      if (pinned === undefined) {
        throw new Error(
          `paseo/config/set for session ${params.sessionId} arrived before initialize pinned its route; `
          + 'send initialize with this sessionId before changing its model',
        );
      }
      const next = {
        provider: typeof params.provider === 'string' ? params.provider : pinned.provider,
        model: typeof params.model === 'string' ? params.model : pinned.model,
        // An explicit clear must be stored as `null` (see `routeFor`); only an
        // absent field keeps the pinned value.
        reasoningEffort: params.reasoningEffort !== undefined
          ? effortOf(params.reasoningEffort) ?? null
          : pinned.reasoningEffort,
        maxTokens: pinned.maxTokens,
      };
      this.sessionRoutes.set(params.sessionId, next);
      return {
        provider: next.provider,
        model: next.model,
        reasoningEffort: next.reasoningEffort ?? null,
        preset: this.currentPreset(params.sessionId),
      };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const selection = rec.control.selection;
    const next = { ...(selection.current ?? {}) };
    if (typeof params.provider === 'string') next.provider = params.provider;
    if (typeof params.model === 'string') next.model = params.model;
    if (params.reasoningEffort !== undefined) {
      const effort = effortOf(params.reasoningEffort);
      if (effort === undefined) delete next.reasoningEffort;
      else next.reasoningEffort = effort;
    }
    if (next.provider === undefined || next.model === undefined) {
      throw new Error('model selection requires both provider and model');
    }
    // Apply the real switch first: on 0.2.2 that is `agent.model.select`; on
    // 0.2.1 (no `agent.model`) it is the caller-owned ref the installed
    // listener reads. If the switch throws, the request fails loudly and neither
    // mirror below is written, so a failed change cannot look like a successful
    // one. `maxTokens` is deliberately not part of the selection.
    this.applyLiveSelection(rec, params.sessionId, {
      provider: next.provider,
      model: next.model,
      ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
    });
    // Mirror the selection into the pinned route. `routeFor` and a reconnect's
    // `initialize` answer from that row, so leaving it behind would undo a live
    // clear (and any other switch) the next time the session is re-initialized —
    // after a close, a parked resume, or a daemon restart. `maxTokens` is not
    // part of the live selection and is carried over unchanged.
    const pinned = this.sessionRoutes.get(params.sessionId);
    if (pinned !== undefined) {
      this.sessionRoutes.set(params.sessionId, {
        provider: next.provider,
        model: next.model,
        reasoningEffort: next.reasoningEffort ?? null,
        maxTokens: pinned.maxTokens,
      });
    }
    return {
      ...next,
      reasoningEffort: next.reasoningEffort ?? null,
      preset: this.currentPreset(params.sessionId),
    };
  }

  /**
   * Apply one complete route to a live agent through the installed DSH's own
   * switch.
   *
   * DSH 0.2.2: `agent.model.select()` appends the durable `model/selection`
   * event the agent loop reads when it fixes the next step's route. The
   * bridge's `control.selection` is only a mirror there (`paseo/usage` reads
   * it), so mutating it alone is a silent no-op.
   *
   * DSH 0.2.1: there is no `agent.model`; `installModelSelection(ctx,
   * selection)` installed listeners that read the caller-owned
   * `control.selection` ref at assembly/request time, so updating that ref IS
   * the switch. Feature-detect per agent — `agent.model?.select` is the
   * authoritative marker for the durable API.
   *
   * `selection` is a complete `{ provider, model, reasoningEffort? }`; absence
   * of `reasoningEffort` clears the effort (adapter default), and `maxTokens`
   * never belongs in a model selection.
   *
   * @param {{ handle: { agent: object } }} rec - live session record.
   * @param {string} sessionId - the session whose control mirror to update.
   * @param {{ provider: string, model: string, reasoningEffort?: string }} selection
   */
  applyLiveSelection(rec, sessionId, selection) {
    this.assertLiveAgent(rec, sessionId);
    if (typeof rec.handle.agent.model?.select !== 'function') {
      throw new Error(`agent.model.select is unavailable for live session ${sessionId}`);
    }
    rec.handle.agent.model.select({ ...selection });
    const control = this.controls.get(sessionId) ?? rec.control;
    if (control?.selection !== undefined) control.selection.current = { ...selection };
  }

  /** The preset a session runs (chosen, else the stored projection, else default). */
  currentPreset(sessionId) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) return null;
    // A preset chosen or applied in this process is authoritative: the session
    // projection folds the selection event asynchronously, so reading it right
    // after a switch would still show the previous value.
    const chosen = this.pendingPresets.get(sessionId);
    if (chosen !== undefined) return chosen;
    const rec = this.sessions.get(sessionId);
    if (rec !== undefined) {
      try {
        const stored = this.storedAgentPreset(rec.handle.agent.session);
        if (stored != null) return stored;
      } catch {
        /* projection unavailable; fall through to the default value */
      }
    }
    return service.defaultId ?? null;
  }

  /**
   * Resolve one preset id, dropping a queued choice that can never succeed.
   *
   * `agentPresets.resolve` throws for an unknown id (`agent-preset/not-found`)
   * and reports an unusable declaration through `broken`. A queued id is not
   * validated anywhere else, so a stale one — a preset removed or renamed
   * between the composer's catalog read and the session's creation — used to
   * make every later creation attempt throw the same error: the Paseo session
   * was unopenable for the rest of the process's life. Dropping the queue on the
   * two terminal failures turns that into one readable failure; the next attempt
   * then composes the stored session's preset (or the default) instead of failing
   * forever. A transient failure keeps the choice, because retrying may work.
   *
   * @param {string} sessionId
   * @param {string | undefined} id - requested preset, or undefined for the default.
   * @returns {Promise<string>} the resolved preset id.
   */
  async resolvePreset(sessionId, id, source = 'explicit', assertCurrent = () => {}) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) throw new Error('agent presets are not mounted in this profile');
    let failure;
    try {
      const resolved = await service.resolve(id);
      if (resolved.broken === undefined) return resolved.id;
      failure = new Error(`agent preset "${resolved.id}" cannot be used: ${resolved.broken}`);
    } catch (error) {
      // Only the terminal failure drops the queued choice: retrying an id the
      // registry does not declare can never succeed, while a transient failure
      // (a diagnostic that could not settle yet) must not throw the user's
      // selection away. The code is matched structurally, like DSH's own
      // `remoteErrorOf`, so a cross-bundle copy of the error still counts.
      if (error?.isDSHRemoteError !== true || error.code !== 'agent-preset/not-found') throw error;
      failure = error;
    }
    assertCurrent();
    if (source === 'queued' && this.pendingPresets.get(sessionId) === id) {
      this.pendingPresets.delete(sessionId);
    }
    if (source !== 'stored' || id === undefined) throw failure;
    process.stderr.write(
      `[bridge] session ${sessionId} records agent preset ${String(id)} which this profile cannot compose `
      + `(${failure.message}); composing the default preset instead\n`,
    );
    return this.resolvePreset(sessionId, undefined);
  }

  storedAgentPreset(session) {
    const registry = this.ctx.get('agentPresets');
    if (typeof registry?.presetForSession !== 'function') {
      throw new Error('agentPresets.presetForSession is unavailable');
    }
    return registry.presetForSession(session);
  }

  async #selectPreset(agent, id) {
    const service = this.ctx.get('agentPresets');
    const target = await service.select(agent, id) ?? id;
    if (target !== id) throw new Error(`agent preset "${id}" was not applied (selected "${target}")`);
    if (this.storedAgentPreset(agent.session) !== target) {
      agent.session.append('agent-preset/selected', { agentPreset: target });
    }
  }

  /**
   * Choose a session's agent preset. Before the agent exists the choice is
   * queued (after it has been resolved, so a stale id fails here rather than at
   * every later session creation); once it does, DSH's `select` applies it — and
   * refuses once the session's first turn has started, which is the lock the
   * composer must honor.
   */
  async setPreset(sessionId, id) {
    const changes = this.presetChanges.get(sessionId) ?? { tail: Promise.resolve() };
    this.presetChanges.set(sessionId, changes);
    const assertOpen = () => {
      if (this.presetChanges.get(sessionId) !== changes) throw new Error(`session ${sessionId} closed during preset selection`);
    };
    const change = changes.tail.then(async () => {
      assertOpen();
      const resolved = await this.resolvePreset(sessionId, id);
      assertOpen();
      const rec = this.sessions.get(sessionId);
      if (rec !== undefined) {
        this.assertLiveAgent(rec, sessionId);
        await this.#selectPreset(rec.handle.agent, resolved);
        assertOpen();
      }
      this.pendingPresets.set(sessionId, resolved);
    });
    const tail = change.catch(() => undefined);
    changes.tail = tail;
    try {
      await change;
    } finally {
      if (this.presetChanges.get(sessionId) === changes && changes.tail === tail) this.presetChanges.delete(sessionId);
    }
  }

  /** Report the configured agent presets and the one this session runs. */
  async presets(params) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) return { available: false, presets: [], current: null, default: null };
    const list = await service.list();
    return {
      available: true,
      default: service.defaultId ?? null,
      current: this.currentPreset(params.sessionId),
      presets: list.map((preset) => ({
        id: preset.id,
        ...(preset.name === undefined ? {} : { name: preset.name }),
        ...(preset.description === undefined ? {} : { description: preset.description }),
        ...(preset.broken === undefined ? {} : { broken: preset.broken }),
      })),
    };
  }

  /**
   * DSH's registry-global archive set, as strings. An unreadable registry
   * yields an empty set: callers then filter nothing, which is the honest
   * answer when the state cannot be read.
   *
   * "Honest" is not "silent". An empty set means every session is treated as
   * unarchived, so `paseo/subagents` re-announces archived children, the plugin
   * replays them, and the user sees a subagent they archived come back — with
   * nothing on stderr to explain it. The three ways to get here are different
   * facts and each says so; the *strategy* stays put, because the alternative
   * (treating everything as archived) would empty the session list, a worse
   * failure in the same place. "This profile composes no such service" is a
   * standing property, so it is reported once per process (see
   * {@link reportMissingService}); the two failure paths are events and are
   * reported every time.
   */
  #archivedSessionIds() {
    let registry;
    try {
      registry = this.ctx.get('workspaceRegistry');
    } catch (error) {
      process.stderr.write(
        `[bridge] looking up DSH's workspace registry failed; treating every session as unarchived `
        + `(archived subagents may be re-announced): ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return new Set();
    }
    if (registry === undefined) {
      reportMissingService(
        'workspaceRegistry',
        '[bridge] this DSH profile composes no workspace registry; treating every session as unarchived '
        + '(archived subagents may be re-announced)\n',
      );
      return new Set();
    }
    try {
      return new Set([...registry.archivedSessionIds].map(String));
    } catch (error) {
      process.stderr.write(
        `[bridge] reading DSH's archived-session set failed; treating every session as unarchived `
        + `(archived subagents may be re-announced): ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return new Set();
    }
  }

  /**
   * Durable header for one Session id, read only when the walk needs it.
   *
   * The archive-lineage walk only needs headers for the chain **above** the
   * session Paseo opened: a listing already carries every descendant's catalog
   * parent (see {@link #archivedClassifier}). This used to be answered by
   * materializing every stored header -- `sessionPersistence.list()` walks the
   * whole store and decodes each log's first frame (0.75-0.84 s on the measured
   * 2.5k-session store) on **every open**, including sessions with no subagents
   * at all. The walk now reads only the ids it visits: a live Session's header is
   * already in memory, and a stored one costs a single `stat()` (header only,
   * never the event log).
   *
   * Both sources are optional peers and a missing one only narrows the walk.
   * Missing and unreadable are still reported apart, for the same reason as
   * {@link #archivedSessionIds}: a narrower walk answers "not archived" for
   * sessions whose stored header it never saw, which is indistinguishable from
   * the truth unless someone says otherwise. The standing "not composed" facts
   * go through {@link reportMissingService} (once per process); a throwing
   * lookup or read is reported every time.
   *
   * @param id - Session whose header the lineage walk needs.
   * @param cache - per-call id -> header map; a walk visits shared ancestors.
   */
  async #durableSessionHeader(id, cache) {
    if (cache.has(id)) return cache.get(id);
    let header;
    let sessions;
    try {
      sessions = this.ctx.get('sessions');
    } catch (error) {
      process.stderr.write(
        `[bridge] looking up DSH's live session service failed; the archived-session walk cannot resolve `
        + `${id} from live sessions: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      sessions = undefined;
    }
    const live = sessions?.get?.(id);
    if (live?.header?.id !== undefined) {
      header = live.header;
    } else {
      let persistence;
      try {
        persistence = this.ctx.get('sessionPersistence');
      } catch (error) {
        process.stderr.write(
          `[bridge] looking up DSH's session persistence failed; the archived-session walk cannot resolve `
          + `${id} from stored headers: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        persistence = undefined;
      }
      if (persistence === undefined) {
        reportMissingService(
          'sessionPersistence',
          '[bridge] this DSH profile composes no session persistence; the archived-session walk sees only '
          + 'live sessions (archived subagents may be re-announced)\n',
        );
      } else if (typeof persistence.stat !== 'function') {
        reportMissingService(
          'sessionPersistence.stat',
          '[bridge] this DSH session persistence has no stat(); the archived-session walk sees only live '
          + 'sessions (archived subagents may be re-announced)\n',
        );
      } else {
        try {
          header = (await persistence.stat(id))?.header;
        } catch (error) {
          process.stderr.write(
            `[bridge] reading the stored header of ${id} failed; the archived-session walk stops there `
            + `(archived subagents may be re-announced): ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      }
    }
    cache.set(id, header);
    return header;
  }

  /**
   * Classifier for DSH's archive-lineage rule over one subagent listing.
   *
   * The rule (`archived-lineage.js`) walks a session's `origin: "subagent"` +
   * `parentSession` chain. A listing already carries the whole reachable
   * subtree's catalog parent (`row.parentId`, recorded by the parent in its own
   * `subagent/catalog` fact), and a catalog child is always created as a
   * subagent Session whose durable `parentSession` is that same catalog parent
   * (`dsh-subagent`'s `childSessionMeta`), so the rows ARE the subtree half of
   * the walk. Only the chain **above** the opened session needs a durable header
   * ({@link #durableSessionHeader}).
   *
   * With no archived session the answer is trivially "not archived" for every
   * id, and no header is read at all -- the common case pays nothing.
   *
   * @param archived - DSH's registry-global archive set, as strings.
   * @param rows - the listing's rows (catalog children and diagnostics).
   * @returns async `(sessionId) => boolean`, memoized within the call.
   */
  #archivedClassifier(archived, rows) {
    if (archived.size === 0) return async () => false;
    const parentOf = new Map();
    for (const row of rows) {
      if (row?.id === undefined || row?.parentId === undefined) continue;
      parentOf.set(String(row.id), String(row.parentId));
    }
    const memo = new Map();
    const headers = new Map();
    const classify = async (sessionId) => {
      const start = String(sessionId);
      const chain = [];
      const visited = new Set();
      let current = start;
      let verdict = false;
      for (;;) {
        if (current === '' || visited.has(current)) {
          verdict = false;
          break;
        }
        const known = memo.get(current);
        if (known !== undefined) {
          verdict = known;
          break;
        }
        visited.add(current);
        chain.push(current);
        if (archived.has(current)) {
          verdict = true;
          break;
        }
        const parent = parentOf.get(current);
        if (parent !== undefined) {
          current = parent;
          continue;
        }
        // The row edges end at the opened session; only its own ancestors live in
        // stored headers.
        const header = await this.#durableSessionHeader(current, headers);
        if (header === undefined || header.origin !== 'subagent' || header.parentSession === undefined) {
          verdict = false;
          break;
        }
        current = String(header.parentSession);
      }
      for (const id of chain) memo.set(id, verdict);
      return verdict;
    };
    return classify;
  }

  /**
   * List the DSH sessions a user can import into Paseo. Reads the persistence
   * backend directly: the session-query corpus is not mounted for listing here
   * (`openAt: never`), and it hangs rather than answering. Titles are
   * best-effort; a missing title never hides an importable session.
   *
   * A failed read is `available: false` + `error`, never an empty list: "there
   * are no sessions to import" and "the store could not be read" look identical
   * in the import dialog, and only one of them is true (`history()` and
   * `subagents()` answer the same failure the same way).
   */
  async listSessions(params = {}) {
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) return { available: false, sessions: [] };
    let snapshots;
    try {
      snapshots = await persistence.list();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[bridge] listing stored sessions failed: ${message}\n`);
      return { available: false, sessions: [], error: { message } };
    }
    // `query` is deliberately NOT applied here: the host matches it against
    // title / firstPromptPreview / lastPromptPreview / cwd basename after the
    // provider answers (`agent-manager.listImportableSessions`), and those
    // fields live in the log prefix, so any header-only filter would be narrower
    // than the host's and could never be recovered.
    //
    // `cwd` must be applied — before truncation. Without a query the host asks
    // for only `limit + importedCount` rows (`import-sessions.js:36-57`) and
    // filters cwd itself only afterwards; answering with the newest rows from
    // every workspace pushes the requested workspace out of the scan. The
    // predicate is a superset of the host's realpath matcher (see
    // {@link matchesCwdFilter}), so it can only admit rows the host may keep.
    const cwdFilter = typeof params.cwd === 'string' && params.cwd !== '' ? params.cwd : undefined;
    const canonicalCwdFilter = cwdFilter === undefined ? undefined : canonicalCwd(cwdFilter);
    const canonicalCwdCache = new Map();
    const candidates = [];
    // DSH's archive state is authoritative and Paseo's session summary has no
    // field for it (`ProviderSessionSummary` is persistence/cwd/title/description/
    // updatedAt), so the only honest way to mirror it is to leave archived
    // sessions out — which is also DSH's own default view ("隐藏已归档").
    // The rule is DSH's lineage one, not exact membership: a subagent session
    // whose root is archived is hidden with it, exactly as the gate blocks it.
    const archived = this.#archivedSessionIds();
    const headers = new Map(
      snapshots
        .filter((snapshot) => snapshot?.header?.id !== undefined)
        .map((snapshot) => [String(snapshot.header.id), snapshot.header]),
    );
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id === undefined ? undefined : String(snapshot.header.id);
      if (id === undefined || id === '') continue;
      if (underArchivedSession(headers, archived, id)) continue;
      if (
        cwdFilter !== undefined
        && !matchesCwdFilter(snapshot.header.cwd, cwdFilter, canonicalCwdFilter, canonicalCwdCache)
      ) {
        continue;
      }
      candidates.push(snapshot);
    }
    candidates.sort((a, b) => (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0));
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 40;
    const picked = candidates.slice(0, limit);
    // A title and a first-message preview make sessions distinguishable; both
    // come from the log prefix, read concurrently so a long list stays quick.
    const summaries = await Promise.all(picked.map((snapshot) => this.#sessionSummary(persistence, snapshot)));
    return { available: true, sessions: summaries };
  }

  /** Read one session's log prefix for its title and first user message. */
  async #sessionSummary(persistence, snapshot) {
    const id = String(snapshot.header.id);
    const row = {
      sessionId: id,
      ...(snapshot.header.cwd === undefined ? {} : { cwd: snapshot.header.cwd }),
      ...(snapshot.header.createdAt === undefined
        ? {}
        : { updatedAt: new Date(snapshot.header.createdAt).toISOString() }),
    };
    let handle;
    try {
      handle = await withDeadline(
        (signal) => persistence.open(id, 'read', { signal }),
        10000,
        'opening session summary',
        (late) => late?.close?.(),
      );
      const result = await withDeadline(
        (signal) => handle.read(0, 200, { signal }),
        10000,
        'reading session summary',
      );
      let title;
      let preview;
      for (const event of result.events ?? []) {
        if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title !== '') {
          title = event.data.title;
        }
        if (preview === undefined && event.type === 'user/message' && event.data?.source?.kind === 'user') {
          const text = (event.data.content ?? [])
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (text !== '') preview = text.slice(0, 120);
        }
      }
      if (typeof title === 'string' && title !== '') row.title = title;
      if (typeof preview === 'string' && preview !== '') row.preview = preview;
    } catch {
      /* A session that will not read is still listed, just without a summary. */
    } finally {
      try {
        await handle?.close();
      } catch {
        /* idempotent close */
      }
    }
    return row;
  }

  /**
   * Read one stored session's raw event log, for replay into a Paseo timeline.
   * Read-only, so it works while a live agent still owns the session.
   */
  async history(params = {}) {
    // A session that is still live in this process already holds its log in
    // memory. Opening the persistence backend read-only while the live writer
    // still owns the same file is what stalls a Paseo reopen on DSH 0.2.2: the
    // read path can block for the full 15s deadline ("timed out reading session
    // history"). `snapshotEvents()` is the session's own in-memory snapshot, so
    // this path cannot race its writer.
    let live;
    try {
      live = this.ctx.get('sessions')?.get?.(params.sessionId);
    } catch (error) {
      process.stderr.write(
        `[bridge] live history lookup failed for ${String(params.sessionId)}; falling back to persistence: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    if (this.children.get(String(params.sessionId))?.mode === 'external') {
      return { available: true, external: true, events: [], inheritedEventCount: 0 };
    }
    if (live !== undefined && live !== null) {
      try {
        const snapshot = live.snapshotEvents();
        // Same contract as the persistence handle: a forked child's replayed
        // log starts after the inherited prefix.
        const inheritedEventCount =
          typeof live.inheritedEventCount === 'number' && live.inheritedEventCount > 0
            ? live.inheritedEventCount
            : 0;
        return {
          available: true,
          inheritedEventCount,
          // Replayed frames take the same stamp as live ones: a phone that
          // reopens a session gets its titles back only if the replay path
          // stamps them too (P2-2), and the join table survives in this process.
          events: historyEvents(this.ctx, visibleEvents(snapshot ?? [])).map((event) =>
            this.withJobTitle(String(params.sessionId), event)),
        };
      } catch (error) {
        // A live snapshot is an optimization, never the only source: fall back
        // to the durable read instead of turning the reopen into a failure.
        process.stderr.write(
          `[bridge] live history snapshot failed for ${String(params.sessionId)}; falling back to persistence: `
          + `${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    const query = this.ctx.get('sessionQuery');
    if (typeof query?.observeSession === 'function') {
      let observation;
      try {
        observation = await withDeadline(
          (signal) => query.observeSession(params.sessionId, { signal }),
          15000,
          'observing session history',
          (late) => late?.[Symbol.dispose]?.(),
        );
        const obsSession = observation?.session;
        if (typeof obsSession?.snapshotEvents === 'function') {
          const snapshot = obsSession.snapshotEvents();
          const inheritedEventCount =
            typeof obsSession.inheritedEventCount === 'number' && obsSession.inheritedEventCount > 0
              ? obsSession.inheritedEventCount
              : 0;
          return {
            available: true,
            inheritedEventCount,
            events: historyEvents(this.ctx, visibleEvents(snapshot ?? [])).map((event) =>
              this.withJobTitle(String(params.sessionId), event)),
          };
        }
      } catch (error) {
        if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          return { available: true, events: [], inheritedEventCount: 0 };
        }
        /* fall back to direct persistence handle read below */
      } finally {
        observation?.[Symbol.dispose]?.();
      }
    }
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) return { available: false, events: [], inheritedEventCount: 0 };
    let handle;
    try {
      // A session mid-write can stall a read; bound it so a stuck read never
      // stalls the session open that asked for the replay.
      handle = await withDeadline(
        (signal) => persistence.open(params.sessionId, 'read', { signal }),
        15000,
        'opening session history',
        (late) => late?.close?.(),
      );
    } catch (error) {
      // A session that was never materialized has no history, and an empty list
      // is the honest answer for it. A stalled open is a different fact.
      if (isTimeout(error)) return unavailableHistory(error);
      // A session that never materialized has no history; anything else is a real
      // read failure and must be visible (a silently empty replay is
      // indistinguishable from "the conversation is gone").
      if (error instanceof Error && error.name.includes("NotFound")) {
        return { available: true, events: [], inheritedEventCount: 0 };
      }
      // Failing to open a log that should exist is not "this session has no
      // history": returning an empty list here would replay as a blank
      // conversation with the real reason only in this process's stderr.
      process.stderr.write(`[bridge] history read failed for ${params.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`);
      return unavailableHistory(error);
    }
    try {
      const result = await withDeadline(
        (signal) => handle.read(0, undefined, { signal }),
        15000,
        'reading session history',
      );
      // `inheritedEventCount` is the fork-inherited prefix length: a caller
      // replaying a child must start after it, or a forked child re-shows its
      // parent's conversation as its own.
      const inheritedEventCount =
        typeof handle.inheritedEventCount === 'number' && handle.inheritedEventCount > 0
          ? handle.inheritedEventCount
          : 0;
      return {
        available: true,
        inheritedEventCount,
        // The replay path Paseo rebuilds a reopened session from. Folded to the
        // visible surface first: a rewind appends a replace operation rather than
        // deleting events, so replaying the raw log would resurrect exactly what
        // the user just removed — which is what Paseo's post-rewind re-hydrate
        // showed. Images are stamped here too — the source file a tool read is
        // usually gone by reopen time, and only the attachment's host path still
        // resolves. The job title is stamped here for the same reason (P2-2):
        // without it a reopened conversation falls back to the bare id.
        events: historyEvents(this.ctx, visibleEvents(result.events ?? [])).map((event) =>
          this.withJobTitle(String(params.sessionId), event)),
      };
    } catch (error) {
      // The open succeeded, so this log exists; failing to read it is never
      // "this session has no history".
      return unavailableHistory(error);
    } finally {
      try {
        await handle.close();
      } catch {
        /* handle close is idempotent; a failure here must not mask the read */
      }
    }
  }

  /**
   * List the subagent children reachable from one session, for rebuilding the
   * tree on replay. Reads DSH's own durable catalog through
   * `subagents.listDescendants`, which excludes fork-inherited facts and never
   * loads or resumes a child Agent.
   *
   * Failure is never disguised as an empty tree: a missing service returns
   * `available: false`; a failed read returns `available: false` with `error`;
   * and unreadable catalog branches (unknown modes, corrupt/unavailable child
   * logs) are returned in `diagnostics`.
   */
  /**
   * Archive or unarchive one DSH session in DSH's own registry.
   *
   * Archiving is a first-class DSH concept (`workspaceRegistry.archiveSession`
   * and `archivedSessionIds`), and Paseo maps its archive action onto a
   * provider's *native* archive rather than keeping a private flag — its own
   * opencode adapter does exactly that in `setNativeSessionArchived`. So this is
   * a translation, not a local mark.
   *
   * An active session is refused with `WorkspaceActiveSessionError`.
   * A refusal is reported as `available: false`
   * with the message, never as success — an archive that quietly does nothing is
   * the bug this replaces.
   */
  async applyArchived(params = {}, archived) {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const what = archived ? 'paseo/archive' : 'paseo/unarchive';
    if (sessionId === '') return { available: false, error: { message: `${what} requires a sessionId` } };
    const registry = this.ctx.get('workspaceRegistry');
    if (registry === undefined) {
      return { available: false, error: { message: 'this DSH runtime composes no workspace registry' } };
    }
    try {
      if (archived) await registry.archiveSession(sessionId);
      else await registry.unarchiveSession(sessionId);
    } catch (error) {
      return { available: false, error: { message: error instanceof Error ? error.message : String(error) } };
    }
    return { available: true };
  }

  /**
   * Validation tokens for the tree shape of one cached subagent listing.
   *
   * The shape is a function of every session whose catalog was reachable: the
   * opened session plus every listed row. Each id is reduced to one token -- a
   * live Session is validated by how many `subagent/catalog` facts this process
   * has observed on it, and a cold one by its stored revision (a new child is a
   * new catalog fact in that session's log, which moves its revision). A session
   * that is cold here cannot gain a child behind this process's back: appending
   * needs the log's write lease, which the live owner holds, so the stored
   * revision is exact for the read-only side.
   *
   * `undefined` means "cannot validate", and the caller then neither caches nor
   * reuses. That is deliberately silent: the listing itself is unchanged, only a
   * performance shortcut is skipped, and a profile whose persistence cannot
   * answer `stat()` already reports that where it matters.
   *
   * @param ids - session ids the cached shape depends on.
   * @returns id -> token map, or `undefined` when it cannot be validated.
   */
  async #subagentListingTokens(ids) {
    let sessions;
    try {
      sessions = this.ctx.get('sessions');
    } catch {
      sessions = undefined;
    }
    let persistence;
    try {
      persistence = this.ctx.get('sessionPersistence');
    } catch {
      persistence = undefined;
    }
    const tokens = new Map();
    for (const id of ids) {
      const live = sessions?.get?.(id);
      if (live !== undefined && live !== null) {
        tokens.set(id, `live:${String(this.subagentCatalogGenerations.get(id) ?? 0)}`);
        continue;
      }
      if (typeof persistence?.stat !== 'function') return undefined;
      let snapshot;
      try {
        snapshot = await persistence.stat(id);
      } catch {
        // A read that fails might still be the file the listing came from;
        // without a token there is no way to tell, so do not cache.
        return undefined;
      }
      tokens.set(id, snapshot === undefined ? 'stored:missing' : `stored:${String(snapshot.revision)}`);
    }
    return tokens;
  }

  /** Whether one cached listing's rows still match the current store/catalog. */
  async #subagentListingStillValid(entry) {
    const tokens = await this.#subagentListingTokens([...entry.tokens.keys()]);
    if (tokens === undefined || tokens.size !== entry.tokens.size) return false;
    for (const [id, token] of entry.tokens) {
      if (tokens.get(id) !== token) return false;
    }
    return true;
  }

  /**
   * Read one subagent listing, reusing and refreshing {@link subagentListingCache}.
   *
   * Any failure in the cache layer is reported and downgraded to a fresh read: a
   * broken shortcut must never change the answer.
   *
   * @param rootSessionId - session Paseo opened.
   * @param subagents - DSH's `subagents` service.
   * @returns the descendant rows of that session.
   */
  async #subagentRows(rootSessionId, subagents) {
    const key = String(rootSessionId);
    const cached = this.subagentListingCache.get(key);
    if (cached !== undefined) {
      let valid = false;
      try {
        valid = await this.#subagentListingStillValid(cached);
      } catch (error) {
        process.stderr.write(
          `[bridge] validating the cached subagent listing for ${key} failed; reading the tree again: `
          + `${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      if (valid) {
        // Least-recently-used eviction: move the entry to the tail.
        this.subagentListingCache.delete(key);
        this.subagentListingCache.set(key, cached);
        return cached.rows;
      }
      this.subagentListingCache.delete(key);
    }
    // A cached token must never be newer than the shape it is stored with. The
    // tree read and the token samples are separate awaits, and a node that is
    // cold here can be written by **another OS process** (a hand `dsh resume` of
    // one of these sessions) in between: the token would then describe the
    // post-write log while `rows` kept the pre-write shape, the next call would
    // match its own revision, and the old rows would be served forever. Two
    // samples around the read close that window: only a pair taken from one
    // instant is stored.
    const lastKnownIds = this.subagentListingNodeIds.get(key) ?? [];
    const preTokens = await this.#subagentListingTokens([key, ...lastKnownIds]);
    const rows = await subagents.listDescendants(key);
    const nodeIds = [...new Set([key, ...rows.map((row) => String(row?.id))])];
    this.#rememberSubagentNodeIds(key, nodeIds);
    const postTokens = await this.#subagentListingTokens(nodeIds);
    // `tokensAgree` also requires the same id set, so an id the pre-read sample
    // never saw (a tree opened for the first time, or a just-created child) has
    // no pre-read token and blocks the entry: the next open builds it.
    // Observation failures can recover without a log revision changing. A
    // diagnostic tree is not a successful snapshot and must be retried.
    if (!rows.some((row) => row.kind === 'diagnostic')
      && preTokens !== undefined && postTokens !== undefined && tokensAgree(preTokens, postTokens)) {
      this.subagentListingCache.set(key, { rows, tokens: postTokens });
      while (this.subagentListingCache.size > SUBAGENT_LISTING_CACHE_LIMIT) {
        const oldest = this.subagentListingCache.keys().next();
        if (oldest.done === true) break;
        this.subagentListingCache.delete(oldest.value);
      }
    }
    return rows;
  }

  /** Remember the node ids a listing carried, bounded like the listing cache. */
  #rememberSubagentNodeIds(rootSessionId, ids) {
    this.subagentListingNodeIds.delete(rootSessionId);
    this.subagentListingNodeIds.set(rootSessionId, ids.filter((id) => id !== rootSessionId));
    while (this.subagentListingNodeIds.size > SUBAGENT_LISTING_CACHE_LIMIT) {
      const oldest = this.subagentListingNodeIds.keys().next();
      if (oldest.done === true) break;
      this.subagentListingNodeIds.delete(oldest.value);
    }
  }

  /**
   * Drop every cached listing that mentions one session, plus its live catalog
   * generation.
   *
   * A close ends that id's live event channel, and Paseo's refresh reopens the
   * same id immediately. `live:<gen>` from the old entry would match the reopened
   * session again — the generation cannot move for a catalog fact this process
   * never saw, so an external append while the session was cold would otherwise
   * go unnoticed. Dropping the entry forces the reopen to re-read; dropping the
   * generation row keeps that table bounded by live sessions instead of every
   * session ever observed. The last-known node id list is kept on purpose — see
   * `#subagentRows`.
   */
  #forgetSubagentListings(sessionId) {
    for (const [rootSessionId, entry] of this.subagentListingCache) {
      if (rootSessionId === sessionId || entry.tokens.has(sessionId)) {
        this.subagentListingCache.delete(rootSessionId);
      }
    }
    this.subagentCatalogGenerations.delete(sessionId);
  }

  async subagents(params) {
    const subagents = this.ctx.get('subagents');
    if (subagents === undefined) return { available: false, subagents: [] };
    if (typeof params.sessionId !== 'string' || params.sessionId === '') {
      return { available: false, subagents: [], error: { message: 'subagents requires a sessionId' } };
    }
    // DSH's own archive state, so a replayed child that was archived is not
    // announced again: Paseo drops what the provider stops reporting, and
    // re-announcing it is exactly what resurrected an archived subagent.
    // The lineage rule matters here too — archiving a root archives its whole
    // subagent tree as far as DSH's gate is concerned, so the replay must skip
    // descendants whose own id was never added to the set.
    const archived = this.#archivedSessionIds();
    try {
      const rows = await this.#subagentRows(params.sessionId, subagents);
      const classify = this.#archivedClassifier(archived, rows);
      const children = rows.filter((row) => row.kind === 'child');
      // Register every durable child before answering. The plugin asks for this
      // listing on each open to rebuild the tree; a bridge that restarted after a
      // plugin reload otherwise has an empty `children` map and will hold an
      // adopted child's live frames forever (see `registerCatalogChild`).
      for (const row of children) {
        const childId = String(row.id);
        if (await classify(childId)) continue;
        this.registerCatalogChild(childId, String(row.parentId), row.label, row.mode);
      }
      const listed = [];
      for (const row of children) {
        const childId = String(row.id);
        listed.push({
          sessionId: childId,
          parentSessionId: String(row.parentId),
          ...(row.mode === undefined ? {} : { mode: row.mode }),
          ...(row.label === undefined ? {} : { label: row.label }),
          // Team roster identity: `path` disambiguates same-name members across
          // branches; historical entries without it fall back to `name` then
          // `sessionId`, while `label` stays a description for the child row.
          ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
          ...(typeof row.path === 'string' && row.path !== '' ? { path: row.path } : {}),
          ...(typeof row.depth === 'number' && Number.isSafeInteger(row.depth) ? { depth: row.depth } : {}),
          ...((await classify(childId)) ? { archived: true } : {}),
        });
      }
      return {
        available: true,
        subagents: listed,
        diagnostics: rows
          .filter((row) => row.kind !== 'child')
          .map((row) => ({ sessionId: String(row.id), reason: row.reason })),
      };
    } catch (error) {
      return {
        available: false,
        subagents: [],
        error: { message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  /**
   * The slash-commands the composer may offer for one session: the registered
   * human commands plus every user-invocable skill.
   *
   * Skills ship a `userInvocable` policy precisely so a human-facing catalog can
   * advertise them next to commands, and DSH injects a skill from a bare
   * `/name` token in user input. They are not registered commands, so the two
   * are tagged and handled differently when run.
   */
  async commands(params) {
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const agent = rec.handle.agent;
    const out = [];
    const seen = new Set();
    const commands = this.ctx.get('commands');
    if (commands !== undefined) {
      for (const command of commands.list(agent)) {
        if (seen.has(command.name)) continue;
        seen.add(command.name);
        out.push({
          name: command.name,
          description: command.description,
          ...(command.input?.hint === undefined ? {} : { argumentHint: command.input.hint }),
          kind: 'command',
        });
      }
    }
    const skills = this.ctx.get('agentPresets')?.serviceFor?.(agent, 'skills') ?? this.ctx.get('skills');
    if (skills !== undefined) {
      let list;
      try {
        // The composer's `/` menu is per project: this session's own directory,
        // resolved the same way the tools resolve it. The process default is
        // only the last resort — using it unconditionally listed the skills of
        // whichever session initialized first in every other session's menu.
        list = await skills.list({ cwd: this.sessionDirectoryFor(params.sessionId, agent), scope: agent });
      } catch (error) {
        // A skill source that fails discovery must not take commands down with it,
        // but report the discovery failure loudly rather than pretending none exist.
        process.stderr.write(
          `[bridge] skill discovery failed for session ${params.sessionId}: `
          + `${error instanceof Error ? error.message : String(error)}\n`,
        );
        list = [];
      }
      for (const skill of list) {
        if (skill.invocation?.userInvocable !== true) continue;
        if (seen.has(skill.name)) continue;
        seen.add(skill.name);
        out.push({ name: skill.name, description: skill.description, kind: 'skill' });
      }
    }
    return { commands: out };
  }

  /**
   * Run one registered command for a session. A skill is not handled here: the
   * plugin sends its `/name` line as ordinary user input, which is how DSH's own
   * `skill` tool injects it.
   */
  async runCommand(params) {
    const rec = this.requireSession(params.sessionId);
    if (params.name === 'paseo/goal/clear') {
      const expected = JSON.parse(params.arguments);
      if (typeof expected?.id !== 'string' || !expected.id || !Number.isSafeInteger(expected.revision) || expected.revision < 1) {
        throw new TypeError('Clearing a goal requires its confirmed id and revision.');
      }
      const goals = this.ctx.get('goals');
      if (typeof goals?.clear !== 'function') throw new Error('This DSH runtime cannot clear a confirmed goal.');
      const cleared = await goals.clear(rec.handle.agent, { id: expected.id, revision: expected.revision });
      if (cleared?.id !== expected.id || cleared.revision !== expected.revision + 1) {
        throw new Error('DSH did not acknowledge the confirmed goal revision.');
      }
      return { kind: 'success', text: 'Goal cleared.' };
    }
    const commands = this.ctx.get('commands');
    if (commands === undefined) throw new Error('command registry is not mounted in this profile');
    const line = typeof params.arguments === 'string' && params.arguments.trim() !== ''
      ? `/${params.name} ${params.arguments}`
      : `/${params.name}`;
    const execution = await commands.execute(rec.handle.agent, line, [], new AbortController().signal);
    if (execution === undefined) throw new Error(`unknown command "${params.name}"`);
    return {
      kind: execution.result.kind,
      ...(execution.result.text === undefined ? {} : { text: execution.result.text }),
    };
  }

  /**
   * Settle one agent before a rewind.
   *
   * A surface replacement freezes its range when it is appended. If a turn keeps
   * producing events afterwards, they append *after* the replacement node and
   * stay visible — the withdrawn content "comes back". DSH's own rewind plugin
   * settles the agent the same way: cancel the running turn, wait for idle, then
   * drop the work queued for the withdrawn turn.
   *
   * BOTH inbox lists are dropped, not just steering. A queued follow-up turn
   * (`nextTurn`) wakes the driver the moment the aborted turn reaches idle, so
   * `whenIdle()` would wait for that entire extra turn: a rewind could sit on the
   * 15s bound and then fail *after* already cancelling the user's turn. Those
   * messages are not on the surface yet, i.e. they are after the target by
   * construction, so withdrawing them matches the rewind's scope.
   */
  async settleAgentForRevert(agent) {
    if (agent.status !== 'idle') agent.cancel({ kind: 'user' }, { keepInbox: true });
    // Synchronous, and before the first await: cancellation converges
    // asynchronously, so removing the queued work here is the only way to be sure
    // the driver cannot claim it while we wait for idle.
    for (const pending of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) agent.inbox.remove(pending.id);
    if (agent.status !== 'idle') {
      await withTimeout(
        agent.whenIdle(),
        15000,
        'waiting for the agent to become idle before rewinding',
      );
    }
  }

  /**
   * The newest human user message seq on a session's visible surface.
   *
   * File snapshots are grouped by this anchor: rewinding to message T restores
   * every file the agent first touched after T. Injected user-role messages
   * (Paseo envelopes, compaction checkpoints) are not user turns and must not
   * become anchors themselves.
   *
   * @param {object} session
   * @returns {number | undefined}
   */
  latestHumanAnchor(session) {
    const nodes = session.surface.nodes;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const seq = nodes[index];
      if (isHumanUserMessage(session.eventAt(seq))) return seq;
    }
    return undefined;
  }

  /**
   * Remember which root human message dispatched a delegated session's current
   * turn.
   *
   * Called for every session event; only a child's own `turn/start` matters. The
   * anchor comes from the **direct dispatcher**: a child of the root uses the
   * root's newest human message (the turn that is running the delegation), while
   * a grandchild inherits the anchor its parent child is executing under. The
   * root's latest message is deliberately not consulted for a grandchild — it
   * may belong to an unrelated later turn, and attributing the work to it made a
   * rewind cancel a grandchild the user had kept (BR-03).
   *
   * Fail-open: a dispatcher that is not live in this process, or whose own
   * anchor was never observed, records nothing and leaves a diagnostic — a
   * guessed anchor kills work the user kept.
   *
   * @param {object} session
   * @param {{type?: string}} event
   */
  observeDelegatedTurn(session, event) {
    if (event?.type !== 'turn/start') return;
    if (!isDelegatedSession(session)) return;
    try {
      const root = this.rootSessionFor(session);
      if (root === undefined) return;
      const parentId = session?.header?.parentSession;
      const parent = parentId === undefined ? undefined : this.ctx.get('sessions')?.get(parentId);
      if (parent === undefined) {
        process.stderr.write(
          `[bridge] delegated turn anchor not recorded for ${session.id}: its dispatcher is not a live session\n`,
        );
        return;
      }
      const decision = this.childAnchors.recordDelegatedTurn(session.id, {
        parentId: parent.id,
        rootId: root.id,
        latestRootAnchor: String(parent.id) === String(root.id) ? this.latestHumanAnchor(root) : undefined,
      });
      if (decision.reason !== undefined) {
        process.stderr.write(
          `[bridge] delegated turn anchor not recorded for ${session.id}: ${decision.reason}\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `[bridge] could not record a delegated turn anchor: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  /**
   * The journal anchor for one editing tool call.
   *
   * A root session anchors to its own newest human message at execution time. A
   * delegated session anchors to the turn that dispatched its current run; when
   * this process never observed that turn (a child already running before the
   * bridge started), there is no provable anchor and the caller skips the
   * snapshot. Guessing the root's latest message would file the edit under a
   * turn that did not cause it.
   *
   * @param {object} session - the session that ran the tool.
   * @param {object} root - the root session whose journal receives the snapshot.
   * @returns {number | undefined}
   */
  snapshotAnchorFor(session, root) {
    if (session?.id === undefined || root?.id === undefined) return undefined;
    if (String(session.id) === String(root.id)) return this.latestHumanAnchor(root);
    return this.childAnchors.anchorFor(session.id);
  }

  /**
   * The session a rewind can address for this tool call: the root (non-subagent)
   * ancestor of the executing session.
   *
   * A native subagent edits files from its own session, whose log a parent
   * rewind cannot address; the human rewinds the root session. Recording the
   * edit under the root — anchored to the turn that dispatched the delegated
   * run (see `child-anchors.js`) — is what lets the parent's `both` rewind undo
   * it.
   *
   * Fails open: when the chain cannot be resolved (a parent session is not
   * live, a header lacks `parentSession`, or the chain loops) the edit is not
   * tracked, exactly like the pre-existing subagent skip.
   *
   * @param {object} session
   * @returns {object | undefined}
   */
  rootSessionFor(session) {
    const sessions = this.ctx.get('sessions');
    return resolveRootSession(session, (id) => sessions?.get(id));
  }

  /**
   * The directory a tracked tool's relative path resolves against.
   *
   * `header.cwd` is a session's ORIGINAL project directory, not its current one:
   * `cd`-style changes and a subagent's `cwd` argument move the effective
   * working directory (the `workingDirectory` service owns it). A snapshot must
   * resolve exactly like the tool does, or it records the wrong path — and a
   * wrong path means a rewind could act on a file the tool never touched.
   *
   * DSH's own editing tools call `workingDirectory.ensure(agent, signal)`
   * (`dsh-tool-fs`), which validates the directory and, when it has disappeared,
   * commits the recovery back to the original project before the tool runs. The
   * synchronous `get()` skips both steps, so for a session whose current
   * directory was deleted it returns the vanished path while the tool writes into
   * the recovered one. Use the same call, with the same arguments, as the tool.
   *
   * Fail-open: when resolution fails, the caller skips the snapshot rather than
   * journaling a guessed path — a wrong path is the one thing a rewind must never
   * act on. A snapshot that never starts has no path to record, so this failure
   * is only logged; the receipt can report the paths `capture` did see (including
   * its own failures), not a path the bridge never resolved.
   *
   * @param {{agent?: object, signal?: AbortSignal}} exec - the tool dispatch execution.
   * @returns {Promise<string | undefined>}
   */
  async workingDirectoryFor(exec) {
    const session = exec?.agent?.session;
    const service = this.ctx.get('workingDirectory');
    try {
      const current = await service?.ensure?.(exec.agent, exec.signal);
      if (typeof current === 'string' && current !== '') return current;
    } catch (error) {
      process.stderr.write(
        `[bridge] file snapshot skipped: cannot resolve the working directory: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return undefined;
    }
    try {
      const current = service?.get?.(session);
      if (typeof current === 'string' && current !== '') return current;
    } catch {
      /* fall back to the session's original project directory */
    }
    // Fail open: no process-wide default here. In a one-process-many-sessions
    // runtime `this.cwd` is the directory of whichever session initialized
    // first, so falling back to it would resolve a tool's relative path inside
    // ANOTHER project — and a snapshot recorded under the wrong path lets a
    // rewind act on a file the tool never touched. Like the failure above, the
    // skip is logged only: without a resolved path there is nothing the receipt
    // could name.
    return session?.header?.cwd;
  }

  /**
   * The directory a session's project-scoped catalogs (skills) resolve against.
   *
   * Prefers the authoritative `workingDirectory` projection — the same one the
   * tools use, so `cd`-style moves are honoured — then the session's own
   * recorded cwd, then the process default. Only used for read-only discovery:
   * anything that WRITES a path goes through {@link workingDirectoryFor}, which
   * fails open instead of guessing.
   *
   * @param {string} sessionId
   * @param {object} [agent]
   * @returns {string}
   */
  sessionDirectoryFor(sessionId, agent) {
    if (agent !== undefined) {
      try {
        const current = this.ctx.get('workingDirectory')?.get?.(agent.session);
        if (typeof current === 'string' && current !== '') return current;
      } catch {
        /* the profile composes no working-directory service */
      }
    }
    const pinned = this.sessionCwd.get(sessionId);
    if (pinned !== undefined) return pinned;
    const rec = this.sessions.get(sessionId);
    const headerCwd = rec?.handle?.agent?.session?.header?.cwd;
    if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd;
    return this.cwd;
  }

  /**
   * Remember the model-written `description` of one bash call, keyed by the
   * command it ran, so `jobs()` can title a background job in words instead of
   * shell source.
   *
   * Called from `tools/execute`; never throws. A missing description is not an
   * error — every other tool has none, and an older DSH may drop the field — it
   * only means the pill keeps showing the command.
   *
   * Only `bash` is recorded: it is the producer whose jobs carry a raw command
   * as `label`. Another producer's label is already its own words.
   *
   * @param {{name?: string, arguments?: unknown, agent?: {session?: object}}} exec
   */
  rememberToolDescription(exec) {
    try {
      // Both shells register background jobs: a win32 profile composes `pwsh`
      // and no `bash`, so a bash-only capture would leave every Windows job
      // titled by its raw command.
      if (exec?.name !== 'bash' && exec?.name !== 'pwsh') return;
      const session = exec?.agent?.session;
      if (session === undefined) return;
      const args = exec?.arguments;
      if (typeof args !== 'object' || args === null) return;
      const description = /** @type {{description?: unknown, command?: unknown}} */ (args).description;
      const command = /** @type {{description?: unknown, command?: unknown}} */ (args).command;
      if (typeof description !== 'string' || typeof command !== 'string') return;
      const text = description.trim();
      // `command` is copied verbatim into the job's `label`; keeping the key
      // untrimmed is what makes the lookup in `jobs()` an exact match.
      if (text === '' || command === '') return;
      const sessionId = String(session.id);
      // The command table is the composer pill's, and the pill is documented as
      // bash-only. `pwsh` therefore contributes to the job-title join below
      // without changing what the pill shows (HARNESS: jobs pill behaviour is
      // unchanged).
      if (exec.name === 'bash') {
        let byCommand = this.toolDescriptions.get(sessionId);
        if (byCommand === undefined) {
          byCommand = new Map();
          this.toolDescriptions.set(sessionId, byCommand);
        }
        // Re-inserting an existing command moves it to the end of the insertion
        // order, so the eviction below drops the least recently *run* command
        // rather than the first one this turn happened to use.
        byCommand.delete(command);
        byCommand.set(command, text);
        if (byCommand.size > MAX_TOOL_DESCRIPTIONS) {
          const oldest = byCommand.keys().next();
          if (oldest.done !== true) byCommand.delete(oldest.value);
        }
      }
      // The exact join: `job/registered` names the same call id. Kept apart from
      // the command table so the pill's behaviour cannot drift with this one.
      if (typeof exec.callId === 'string' && exec.callId !== '') {
        let byCall = this.callDescriptions.get(sessionId);
        if (byCall === undefined) {
          byCall = new Map();
          this.callDescriptions.set(sessionId, byCall);
        }
        byCall.delete(exec.callId);
        byCall.set(exec.callId, text);
        if (byCall.size > MAX_CALL_DESCRIPTIONS) {
          // A call whose job registration still exists can be the one a row on
          // screen names; a call nobody registered cannot. Drop the latter
          // first, and only fall back to the oldest when every entry is live.
          const registered = new Set();
          for (const registration of this.jobRegistrations.get(sessionId)?.values() ?? []) {
            if (registration.callId !== '') registered.add(registration.callId);
          }
          let dropped = false;
          for (const key of byCall.keys()) {
            if (registered.has(key)) continue;
            byCall.delete(key);
            dropped = true;
            break;
          }
          if (!dropped) {
            const oldest = byCall.keys().next();
            if (oldest.done !== true) byCall.delete(oldest.value);
          }
        }
      }
    } catch {
      /* a description is a nicety; it must never break the tool call */
    }
  }

  /**
   * Remember one `job/registered` fact for later title lookups.
   *
   * DSH's jobs registry appends this event to the session log itself
   * (`dsh-jobs-local`'s `recordSessionEvent`), which is why no registry call is
   * needed here: the event arrives through the same `session/event` hook the
   * bridge already owns, live and (for the live snapshot path) replayable.
   *
   * Only the pair is stored — the description comes from `tools/execute`, and
   * the two may arrive in either order (a replayed log has registrations but no
   * executions). Resolution is therefore lazy in {@link jobDescriptionFor}.
   *
   * @param {{id: unknown}} session
   * @param {object} event
   */
  observeJobRegistration(session, event) {
    try {
      if (event?.type !== 'job/registered') return;
      const data = event.data;
      if (data === null || typeof data !== 'object') return;
      const jobId = typeof data.jobId === 'string' ? data.jobId : '';
      if (jobId === '') return;
      const toolCall = data.toolCall;
      const callId =
        toolCall !== null && typeof toolCall === 'object' && typeof toolCall.callId === 'string'
          ? toolCall.callId
          : '';
      const sessionId = String(session?.id);
      let byJob = this.jobRegistrations.get(sessionId);
      if (byJob === undefined) {
        byJob = new Map();
        this.jobRegistrations.set(sessionId, byJob);
      }
      byJob.delete(jobId);
      byJob.set(jobId, { callId });
      if (byJob.size > MAX_JOB_REGISTRATIONS) {
        const oldest = byJob.keys().next();
        if (oldest.done !== true) byJob.delete(oldest.value);
      }
    } catch (error) {
      reportJobTitleFailure('registration was unusable', error);
    }
  }

  /**
   * The model-written description of one bash command, if this session still
   * has it. `undefined` means "no better title than the command itself".
   *
   * @param {string} sessionId
   * @param {string} command - the job's `label`, which is `args.command` verbatim
   * @returns {string | undefined}
   */
  toolDescriptionFor(sessionId, command) {
    return this.toolDescriptions.get(sessionId)?.get(command);
  }

  /**
   * The model-written title of one background job, looked up by its id.
   *
   * **Joined by call id, never by command text.** `dsh-jobs-local` appends
   * `job/registered` with `toolCall.callId` (see {@link observeJobRegistration}),
   * and `tools/execute` captures the same call's `description`
   * (see {@link rememberToolDescription}). The chain is
   * `jobId -> callId -> description`, so two jobs that ran the same command
   * still get their own titles. The command-keyed table stays for the composer
   * pill (its own behaviour is unchanged) and is deliberately not consulted
   * here: a label fallback is exactly the cross-wiring this join removes.
   *
   * The lookup is lazy, so either arrival order works: a registration that
   * landed before its execution (or a replayed log, which contains
   * registrations but no executions) resolves once the capture table catches
   * up. A missing registration, or one with no call id, is "no title" — the row
   * keeps its bare id rather than inventing a title from a command.
   *
   * **`sessionId` must be the caller's own.** Every entry is keyed by the
   * session whose event is being stamped; no id taken from the wire is ever
   * forwarded into these tables.
   *
   * @param {string} sessionId
   * @param {string} jobId - the `job_output` call's `job_id` argument
   * @returns {string | undefined}
   */
  jobDescriptionFor(sessionId, jobId) {
    try {
      const registration = this.jobRegistrations.get(sessionId)?.get(jobId);
      if (registration === undefined || registration.callId === '') return undefined;
      const title = this.callDescriptions.get(sessionId)?.get(registration.callId);
      return typeof title === 'string' && title !== '' ? title : undefined;
    } catch (error) {
      // A broken lookup must not read as "this job has no title": say it once.
      reportJobTitleFailure('lookup failed', error);
      return undefined;
    }
  }

  /**
   * Stamp a `job_output` row with the background task's own title.
   *
   * The read row is the only place the join is needed: DSH's own UI and the
   * composer's jobs pill already title the job from `args.description`, but the
   * `job_output` call is made by the model later and carries only `job_id`. The
   * title has to ride on the *event* — the plugin process is a separate child
   * with no access to these tables — so it is added as `data.jobTitle`, a key
   * the other provider adapters never send and the client reads only for this
   * tool.
   *
   * Returns the event untouched (same object) unless a title was found: a row
   * with no title is a row that keeps the id, and copying every event would cost
   * the whole timeline for nothing. The source event is never mutated — a
   * stamped copy is returned instead — because the same event object is also
   * this bridge's own view of the session log.
   *
   * @param {string} sessionId
   * @param {object} event
   * @returns {object}
   */
  withJobTitle(sessionId, event) {
    try {
      if (event === null || typeof event !== 'object') return event;
      if (event.type !== 'tool/call') return event;
      const data = event.data;
      if (data === null || typeof data !== 'object') return event;
      if (data.name !== 'job_output') return event;
      const jobId = jobIdOf(data.arguments);
      if (jobId === undefined) return event;
      const title = this.jobDescriptionFor(sessionId, jobId);
      if (title === undefined) return event;
      return { ...event, data: { ...data, jobTitle: title } };
    } catch (error) {
      // The row still reaches Paseo (untouched); only the title is lost, and the
      // failure is reported once instead of on every frame of the session.
      reportJobTitleFailure('stamping failed', error);
      return event;
    }
  }

  /**
   * Admit one tracked execution and hold its ticket until its own cleanup.
   *
   * Called from `tools/execute` before the snapshot is taken. A non-tracked tool,
   * an execution without a call id, or a session with no root is a no-op: only
   * the tools `FileSnapshots` journals can possibly make a restore wrong.
   *
   * @param {{name?: string, callId?: unknown, arguments?: unknown, token?: unknown, signal?: AbortSignal, agent?: {session?: object}}} exec
   * @returns {Promise<void>}
   */
  async beginFileMutation(exec) {
    const session = exec?.agent?.session;
    if (session === undefined || exec.callId === undefined) return;
    if (!isTrackedTool(exec) || mutationPathsOf(exec).length === 0) return;
    const root = this.rootSessionFor(session);
    if (root === undefined) return;
    const key = snapshotOwnerKey(session, String(exec.callId));
    if (this.fileMutationTickets.has(key)) throw new Error('duplicate file mutation call identity');
    // `exec.token` is the execution's own identity and is what all three hooks
    // share. It is required rather than defaulted to `exec`: a fallback object
    // comparison would only exist to make synthetic fixtures work, and a fixture
    // should carry the token instead of production carrying a branch for it.
    const ticket = {
      identity: exec.token,
      release: undefined,
      root: String(root.id),
      observeWrites: exec.name === 'apply_patch',
      observedPaths: undefined,
    };
    this.fileMutationTickets.set(key, ticket);
    try {
      ticket.release = await this.fileMutationGate.enter(String(root.id), exec.signal);
      // A `tools/result` (or a cancel) can retire the ticket while `enter` was
      // waiting for a freeze to lift. Releasing here is the only way out: the
      // execution must not start writing behind a recovery that has since begun.
      if (this.fileMutationTickets.get(key) !== ticket) {
        ticket.release();
        throw new Error('file mutation was retired before admission');
      }
    } catch (error) {
      if (this.fileMutationTickets.get(key) === ticket) this.fileMutationTickets.delete(key);
      throw error;
    }
  }

  /**
   * Release the ticket one tracked execution holds.
   *
   * Identity-guarded, and safe to call twice / for an execution that never took
   * one, because the three hooks can all fire for the same execution (a failed
   * tool reaches both `post-execute` and `result`).
   *
   * @param {{callId?: unknown, token?: unknown, agent?: {session?: object}}} exec
   * @returns {boolean} whether a ticket was actually released.
   */
  finishFileMutation(exec) {
    const session = exec?.agent?.session;
    if (session === undefined || exec.callId === undefined) return false;
    const key = snapshotOwnerKey(session, String(exec.callId));
    const ticket = this.fileMutationTickets.get(key);
    if (ticket === undefined || ticket.identity !== exec.token) return false;
    this.fileMutationTickets.delete(key);
    ticket.release?.();
    return true;
  }

  /**
   * Whether this execution currently holds a ticket.
   *
   * `tools/post-execute` and `tools/result` use it to stay out of the way of an
   * execution that was never admitted (an untracked tool, or a fixture that
   * never ran `tools/execute`).
   *
   * @param {{callId?: unknown, token?: unknown, agent?: {session?: object}}} exec
   * @returns {boolean}
   */
  ownsFileMutation(exec) {
    const session = exec?.agent?.session;
    if (session === undefined || exec.callId === undefined) return false;
    const ticket = this.fileMutationTickets.get(snapshotOwnerKey(session, String(exec.callId)));
    return ticket !== undefined && ticket.identity === exec.token;
  }

  /**
   * Record a confirmed filesystem write emitted by DSH's `fs/observed` event
   * on the active admitted `apply_patch` file mutation ticket.
   *
   * `fs/observed` also fires for ordinary reads (`read`) and other editing tools
   * whose commit paths never consult observed paths; attaching the Set lazily to
   * the `apply_patch` ticket guarantees it is released with the ticket on commit,
   * cancel, or session close while preserving partial-success evidence.
   *
   * @param {{processPath?: unknown, displayPath?: unknown}} target
   * @param {{name?: string, callId?: unknown, token?: unknown, agent?: {session?: object}}} exec
   */
  recordObservedFsMutation(target, exec) {
    if (exec?.name !== 'apply_patch') return;
    const token = exec?.token;
    if (token === undefined || token === null) return;
    const session = exec?.agent?.session;
    if (session === undefined || exec.callId === undefined) return;
    const ticket = this.fileMutationTickets.get(snapshotOwnerKey(session, String(exec.callId)));
    if (ticket === undefined || ticket.identity !== token || ticket.release === undefined || !ticket.observeWrites) {
      return;
    }
    const fsService = this.ctx.get('fs');
    let path;
    if (typeof fsService?.processPath === 'function') {
      try {
        path = fsService.processPath(target);
      } catch {
        /* fall through */
      }
    }
    if (typeof path !== 'string' || path === '') {
      path = typeof target?.processPath === 'string' && target.processPath !== ''
        ? target.processPath
        : typeof target?.displayPath === 'string' && target.displayPath !== ''
          ? target.displayPath
          : undefined;
    }
    if (path === undefined) return;
    ticket.observedPaths ??= new Set();
    ticket.observedPaths.add(path);
  }

  /** Resolve a local tool path via DSH's `fs.resolve` when available, else symlink-aware fallback. */
  async #resolveLocalMutationPath(cwd, rawPath) {
    const fsService = this.ctx.get('fs');
    if (typeof fsService?.resolve === 'function') {
      try {
        const target = await fsService.resolve(rawPath, { cwd });
        if (typeof fsService.processPath === 'function') {
          const resolved = fsService.processPath(target);
          if (typeof resolved === 'string' && resolved !== '') return resolved;
        }
        if (typeof target?.processPath === 'string' && target.processPath !== '') return target.processPath;
        if (typeof target?.displayPath === 'string' && target.displayPath !== '') return target.displayPath;
      } catch {
        /* fall back to local symlink-aware resolver */
      }
    }
    return resolveMutationPath(cwd, rawPath);
  }

  /** Whether an in-flight capture is still authorized to stage snapshots and owner records. */
  #captureStillAuthorized(ownerId, exec, hadTicket) {
    if (this.closedSessions.has(ownerId)) return false;
    const sessionId = exec?.agent?.session?.id;
    if (sessionId !== undefined && this.closedSessions.has(String(sessionId))) return false;
    if (hadTicket && !this.ownsFileMutation(exec)) return false;
    return true;
  }

  /** Wait for any in-flight `captureFileBeforeTool` calls belonging to `sessionId` to finish. */
  async #drainActiveFileCaptures(sessionId) {
    const active = this.activeFileCaptures.get(sessionId);
    if (active === undefined || active.size === 0) return;
    await Promise.allSettled([...active]);
  }

  /**
   * Snapshot one or more files before a tracked editing tool mutates them.
   *
   * Called from `tools/execute`. A durable skip allows the tool to proceed.
   * Without durable evidence the hook rejects the write before dispatch.
   *
   * Remote execution hosts (`exec.host` set) never touch local `node:fs`: they
   * stage durable `skip` records so rewind reports them as unrecoverable instead
   * of deleting or overwriting local files with the same name.
   *
   * @param {{name?: string, callId?: unknown, token?: unknown, host?: unknown, arguments?: unknown, agent?: {session?: object}}} exec
   */
  async captureFileBeforeTool(exec) {
    const session = exec?.agent?.session;
    if (session === undefined) return;
    if (!isTrackedTool(exec)) return;
    if (exec?.callId === undefined) return;
    const rawPaths = mutationPathsOf(exec);
    if (rawPaths.length === 0) return;
    const owner = this.rootSessionFor(session);
    if (owner === undefined) {
      process.stderr.write('[bridge] file snapshot skipped: no root session for a subagent edit\n');
      return;
    }
    const ownerId = String(owner.id);
    const hadTicket = this.ownsFileMutation(exec);
    if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) return;

    const run = (async () => {
      const staged = [];
      const callId = String(exec.callId);
      const baseKey = snapshotOwnerKey(session, callId);
      const discardStaged = () => {
        for (const pendingKey of staged) {
          this.fileSnapshots.discard({ sessionId: ownerId, callId, pendingKey });
        }
      };
      try {
        const anchorSeq = this.snapshotAnchorFor(session, owner);
        if (anchorSeq === undefined) {
          if (isDelegatedSession(session)) {
            process.stderr.write(
              `[bridge] file snapshot skipped: no observed dispatch turn for delegated session ${session.id}\n`,
            );
          }
          return;
        }

        if (isRemoteExecutionHost(exec)) {
          const remoteHost = remoteHostLabel(exec);
          const entries = [];
          for (let i = 0; i < rawPaths.length; i += 1) {
            if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
              discardStaged();
              return;
            }
            const rawPath = rawPaths[i];
            const pendingKey = rawPaths.length === 1 ? baseKey : `${baseKey}#${i}`;
            const result = await this.fileSnapshots.capture({
              sessionId: ownerId,
              pendingKey,
              anchorSeq,
              callId,
              path: rawPath,
              remoteHost,
            });
            staged.push(pendingKey);
            if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
              discardStaged();
              return;
            }
            if (!result.ok) throw new Error(`无法保存远端文件写入前的撤回记录：${result.error}`);
            entries.push({ pendingKey, path: rawPath, remoteHost });
          }
          if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
            discardStaged();
            return;
          }
          this.snapshotOwners.set(baseKey, { owner: ownerId, cwd: undefined, remoteHost, entries });
          return;
        }

        // Resolve exactly like the editing tool does: `workingDirectory.ensure`
        // (validation + recovery), not the recorded value and not the header.
        const cwd = await this.workingDirectoryFor(exec);
        if (cwd === undefined) return;
        if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) return;

        const resolvedPaths = [];
        const seenPaths = new Set();
        for (const rawPath of rawPaths) {
          const path = await this.#resolveLocalMutationPath(cwd, rawPath);
          if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) return;
          if (seenPaths.has(path)) continue;
          seenPaths.add(path);
          resolvedPaths.push(path);
        }

        const entries = [];
        for (let i = 0; i < resolvedPaths.length; i += 1) {
          if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
            discardStaged();
            return;
          }
          const path = resolvedPaths[i];
          const pendingKey = resolvedPaths.length === 1 ? baseKey : `${baseKey}#${i}`;
          const result = await this.fileSnapshots.capture({
            // The journal/objects belong to the root; the pending entry belongs to
            // the session that ran the tool (a parent and a child share neither the
            // callId namespace nor the commit moment).
            sessionId: ownerId,
            pendingKey,
            anchorSeq,
            callId,
            path,
          });
          staged.push(pendingKey);
          if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
            discardStaged();
            return;
          }
          if (!result.ok) throw new Error(`无法保存文件写入前的撤回记录，已阻止写入 ${path}：${result.error}`);
          entries.push({ pendingKey, path });
          if (result.skipped !== undefined) {
            process.stderr.write(`[bridge] file snapshot skipped for ${path}: ${result.skipped}\n`);
          }
        }
        if (!this.#captureStillAuthorized(ownerId, exec, hadTicket)) {
          discardStaged();
          return;
        }
        this.snapshotOwners.set(baseKey, { owner: ownerId, cwd, entries });
      } catch (error) {
        discardStaged();
        process.stderr.write(`[bridge] file snapshot hook: ${error instanceof Error ? error.message : String(error)}\n`);
        throw error;
      }
    })();

    let active = this.activeFileCaptures.get(ownerId);
    if (active === undefined) {
      active = new Set();
      this.activeFileCaptures.set(ownerId, active);
    }
    active.add(run);
    try {
      await run;
    } finally {
      active.delete(run);
      if (active.size === 0) this.activeFileCaptures.delete(ownerId);
    }
  }

  /** Error codes that DSH `apply_patch` emits strictly before any file write lands. */
  static #PREFLIGHT_PATCH_ERROR_CODES = new Set([
    'PATCH_SYNTAX',
    'PATCH_SYMLINK_SOURCE',
    'INVALID_ARGS',
    'HOST_UNSUPPORTED',
    'HOST_UNAVAILABLE',
    'TOOL_REGISTRY_UNAVAILABLE',
  ]);

  /**
   * Commit a tool call's pending snapshot(s) to the owning journal.
   *
   * For `apply_patch`, DSH 0.3.x returns `value.operations` classifying each
   * operation as `completed`, `failed`, `unknown`, or `skipped`:
   * - `completed`, `affectedPaths`, `op.changes[]`, and `fs/observed` paths
   *   commit unconditionally;
   * - `unknown` operations (e.g. `FS_ABORTED` / in-flight I/O error where a
   *   write may still land asynchronously) commit their pre-image
   *   unconditionally rather than discarding on a racing stat;
   * - explicitly `skipped` or zero-change `failed` paths are **discarded**
   *   without a disk-change probe so concurrent files created by other
   *   processes are never misattributed and deleted on rewind.
   *
   * @param {{name?: string, callId?: unknown, token?: unknown, agent?: {session?: object}}} exec
   * @param {{isError?: boolean, code?: unknown, error?: {code?: unknown}, value?: unknown}} [result]
   */
  async commitFileTool(exec, result) {
    try {
      const session = exec?.agent?.session;
      if (session === undefined || exec?.callId === undefined) return;
      const callId = String(exec.callId);
      const key = snapshotOwnerKey(session, callId);
      const ticket = this.fileMutationTickets.get(key);
      const observed = exec.name === 'apply_patch'
        && ticket !== undefined
        && ticket.identity === exec.token
        && ticket.observeWrites
        ? ticket.observedPaths
        : undefined;
      if (observed !== undefined) ticket.observedPaths = undefined;
      const record = this.snapshotOwners.get(key);
      if (record === undefined) return;
      this.snapshotOwners.delete(key);
      const owner = record.owner;
      const entries = record.entries;

      if (exec.name === 'apply_patch') {
        const value = result?.value !== null && typeof result?.value === 'object'
          ? /** @type {{affectedPaths?: unknown, operations?: unknown, cancelled?: unknown}} */ (result.value)
          : undefined;
        const operations = Array.isArray(value?.operations) ? value.operations : undefined;
        const normalizePath = async (raw) => {
          if (typeof raw !== 'string' || raw === '') return undefined;
          if (record.remoteHost !== undefined) return raw;
          if (record.cwd === undefined) return raw;
          return this.#resolveLocalMutationPath(record.cwd, raw);
        };

        if (operations !== undefined) {
          const confirmedPaths = new Set();
          const unknownPaths = new Set();
          const addTo = async (set, raw) => {
            const normalized = await normalizePath(raw);
            if (normalized !== undefined) set.add(normalized);
          };
          if (observed !== undefined) {
            for (const p of observed) await addTo(confirmedPaths, p);
          }
          if (Array.isArray(value.affectedPaths)) {
            for (const p of value.affectedPaths) await addTo(confirmedPaths, p);
          }
          for (const op of operations) {
            if (op?.status === 'completed') {
              await addTo(confirmedPaths, op.path);
              await addTo(confirmedPaths, op.destination);
            } else if (op?.status === 'unknown') {
              await addTo(unknownPaths, op.path);
              await addTo(unknownPaths, op.destination);
            }
            if (Array.isArray(op?.changes)) {
              for (const change of op.changes) await addTo(confirmedPaths, change?.path);
            }
          }
          for (const entry of entries) {
            if (entry.path !== undefined && (confirmedPaths.has(entry.path) || unknownPaths.has(entry.path))) {
              await this.fileSnapshots.commit(
                { sessionId: owner, callId, pendingKey: entry.pendingKey },
                { isError: false },
              );
            } else {
              // Explicitly skipped or zero-change failed: discard immediately
              // without probing disk, so unrelated concurrent creations are
              // never journaled as backup:null and deleted by rewind.
              this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
            }
          }
          return;
        }

        if (result?.isError === true) {
          const code = typeof result.code === 'string'
            ? result.code
            : typeof result.error?.code === 'string'
              ? result.error.code
              : undefined;
          if (observed !== undefined && observed.size > 0) {
            const confirmedPaths = new Set();
            for (const p of observed) {
              const normalized = await normalizePath(p);
              if (normalized !== undefined) confirmedPaths.add(normalized);
            }
            for (const entry of entries) {
              if (entry.path !== undefined && confirmedPaths.has(entry.path)) {
                await this.fileSnapshots.commit(
                  { sessionId: owner, callId, pendingKey: entry.pendingKey },
                  { isError: false },
                );
              } else {
                this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
              }
            }
            return;
          }
          if (code !== undefined && PaseoHarnessServer.#PREFLIGHT_PATCH_ERROR_CODES.has(code)) {
            for (const entry of entries) {
              this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
            }
            return;
          }
          // Syntax / preflight / first-op zero-change rejections throw before
          // touching disk; only commit if the tool had no structured rejection
          // and disk evidence proves a write landed (handled conservatively
          // below for non-preflight errors when no operations list exists).
          if (record.remoteHost !== undefined) {
            for (const entry of entries) {
              this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
            }
            return;
          }
        }
      }

      if (record.remoteHost !== undefined && result?.isError === true) {
        for (const entry of entries) {
          this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
        }
        return;
      }

      for (const entry of entries) {
        await this.fileSnapshots.commit({
          sessionId: owner,
          callId,
          pendingKey: entry.pendingKey,
        }, result);
      }
    } catch (error) {
      process.stderr.write(`[bridge] file snapshot commit: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /**
   * Drop pending snapshot(s) when a tool fails or is cancelled.
   *
   * @param {{callId?: unknown, token?: unknown, agent?: {session?: object}}} exec
   */
  dropFileTool(exec) {
    try {
      const session = exec?.agent?.session;
      if (session === undefined || exec?.callId === undefined) return;
      const callId = String(exec.callId);
      const key = snapshotOwnerKey(session, callId);
      const record = this.snapshotOwners.get(key);
      this.snapshotOwners.delete(key);
      if (record === undefined) return;
      const owner = record.owner;
      for (const entry of record.entries) {
        this.fileSnapshots.discard({ sessionId: owner, callId, pendingKey: entry.pendingKey });
      }
    } catch {
      /* dropping a pending snapshot cannot fail in a way worth reporting */
    }
  }

  /**
   * Re-check the files this session has already tracked at a human message
   * boundary.
   *
   * bash and other external processes change tracked files without going
   * through the editing tools, so the write-ahead journal never sees them. At
   * every human `user/message` the bridge re-scans the journal's paths and
   * records the current content as a boundary pre-image anchored to that
   * message ({@link FileSnapshots.reconcileTracked}); a later rewind to the
   * message then keeps the external change instead of restoring over it.
   *
   * Only a root conversation is scanned: a native subagent's messages are not
   * rewind targets, and its edits already journal under the root's dispatch
   * anchor. Failures are logged and swallowed — a boundary scan must never
   * break the arriving turn.
   *
   * @param {object} session - the session the event belongs to.
   * @param {{type?: string, seq?: number, data?: {source?: {kind?: string}}}} event
   * @returns {Promise<void>}
   */
  async reconcileFileBoundary(session, event) {
    try {
      if (!isHumanUserMessage(event)) return;
      if (isDelegatedSession(session)) return;
      const root = this.rootSessionFor(session);
      if (root === undefined) return;
      // The user/message event has already entered the surface when listeners
      // run, so its own seq is the newest human anchor. The fallback keeps the
      // boundary honest if a surface projection ever lags that update.
      const anchor = this.latestHumanAnchor(root)
        ?? (typeof event?.seq === 'number' ? event.seq : undefined);
      if (anchor === undefined) return;
      const stats = await this.fileSnapshots.reconcileTracked(String(root.id), anchor);
      if (stats.failed > 0) {
        process.stderr.write(
          `[bridge] file boundary re-check failed for ${stats.failed} path(s) at message ${anchor}\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `[bridge] file boundary re-check: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  /**
   * Interrupt every delegated agent whose current turn this rewind withdraws.
   *
   * A child's dispatch anchor is the root human message whose turn started it
   * (see `child-anchors.js`). `targetSeq` and everything after it is being
   * withdrawn, so a child anchored at or after `targetSeq` is working on
   * instructions the user just removed: interrupt it. Children anchored earlier
   * belong to a conversation that stays, and must keep running.
   *
   * Fail-open by design: no subagent service, an unknown anchor, or a refused
   * interrupt leaves the child alone. Interrupting the wrong child kills work the
   * user kept, which is worse than a child that keeps running.
   *
   * `SubagentRuntime.interrupt` is fire-and-return: the child may still perform a
   * little work before observing the cancel signal.
   *
   * The candidate set is scoped to the root being rewound. `child-anchors.js`
   * keys anchors by (root, seq), and this call passes that root so a rewind in
   * one session cannot interrupt a sibling session's children — with one process
   * serving many sessions, an unscoped scan withdrew every child in the process
   * whose dispatch seq merely fell in range. `delegated-cancel.js` takes an
   * `{ withdrawnSince(seq) }` view, which is how the root binding stays here,
   * where the root is known, instead of being threaded through the policy module.
   *
   * @param {object} agent - the root agent (an exact live ancestor authority).
   * @param {number} targetSeq
   * @returns {string[]} child session ids to join afterwards: every signalled id,
   *   plus the ones whose interrupt was refused (those keep running, so the join
   *   is the only remaining bounded chance to see them stop).
   */
  cancelWithdrawnDelegations(agent, targetSeq) {
    const subagents = this.ctx.get('subagents');
    if (subagents === undefined) return [];
    const rootSessionId = agent?.session?.id === undefined ? undefined : String(agent.session.id);
    const scopedAnchors = {
      withdrawnSince: (seq) => this.childAnchors.withdrawnSince(seq, rootSessionId),
    };
    const result = cancelDelegatedWork(
      scopedAnchors,
      targetSeq,
      (childId) => {
        subagents.interrupt(childId, { kind: 'ancestor', agent });
      },
      (childId, error) => {
        process.stderr.write(
          `[bridge] could not interrupt withdrawn subagent ${childId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      },
    );
    if (result.signalled.length > 0) {
      process.stderr.write(
        `[bridge] interrupted ${result.signalled.length} delegated agent(s) whose dispatch turn was withdrawn\n`,
      );
    }
    return [...result.signalled, ...result.failed.map((entry) => entry.childId)];
  }

  /**
   * Give interrupted delegated work a bounded moment to observe the cancel.
   *
   * `SubagentRuntime.interrupt` is fire-and-return, and the file restore runs
   * right after it. Only the children this rewind withdrew are joined (including
   * the ones whose interrupt was refused): a child anchored before the target
   * keeps running by design, and if it is waiting for the file gate this rewind
   * holds, joining it would deadlock until the three-second cap (the
   * `waitForTreeWork`/`waitForChildren` fallback is based on `whenIdle`). Its
   * writes are anchored before the target, so they are not part of this restore
   * and must not delay it.
   *
   * A signalled id that is not live has nothing left to observe: `interrupt`
   * already accepted it as a no-op. The three-second cap bounds the rewind's
   * latency; a timeout is reported because files restored after it could still
   * be written by a child that had not noticed the cancel.
   *
   * @param {object} agent - the root agent whose descendants were interrupted.
   * @param {string[]} childIds - the ids `cancelWithdrawnDelegations` returned.
   */
  async settleDelegatedWork(agent, childIds) {
    if (childIds.length === 0) return;
    try {
      const agents = this.ctx.get('agents');
      const subagents = this.ctx.get('subagents');
      let waits;
      if (agents !== undefined && typeof agents.get === 'function') {
        waits = [];
        for (const childId of childIds) {
          const child = agents.get(childId);
          if (child === undefined || child.status === 'idle') continue;
          if (typeof child.whenIdle === 'function') waits.push(child.whenIdle());
        }
        if (waits.length === 0) return;
      } else {
        if (subagents === undefined || typeof subagents.waitForTreeWork !== 'function') {
          process.stderr.write(
            '[bridge] settleDelegatedWork: subagents has no waitForTreeWork (DSH 0.3.x contract); '
            + 'delegated work withdrawn by the rewind was not joined\n',
          );
          return;
        }
        waits = [subagents.waitForTreeWork(agent)];
      }
      await withTimeout(
        Promise.all(waits),
        3000,
        'waiting for delegated work to observe the rewind interrupt',
      );
    } catch (error) {
      process.stderr.write(
        `[bridge] delegated work withdrawn by the rewind did not settle after the interrupt: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  /**
   * The oldest seq a future rewind can target in this session, or Infinity.
   *
   * @param {object} session
   * @returns {number}
   */
  minRewindableAnchor(session) {
    for (const seq of session.surface.nodes) {
      if (isHumanUserMessage(session.eventAt(seq))) return seq;
    }
    return Number.POSITIVE_INFINITY;
  }

  /**
   * Rewind one session to just before the user message Paseo named.
   *
   * Paseo's rewind button is capability-gated, and the token it hands back is
   * the `revertToken` our own timeline row carried (`{ messageId }`). The rewind
   * itself is a surface replacement appended to DSH's own log — the same
   * mechanism compaction uses — so the withdrawn turns leave the model's view
   * without any trace of the rewind, and nothing is deleted: the log stays the
   * durable, auditable record.
   *
   * The replacement is a `user/message` whose `source.kind` is `paseo-rewind` and
   * whose content is the literal text `(empty message)` (the marker shape and its
   * two reasons are spelled out where it is built below; note that
   * `deriveEventMessage` DOES surface it to the model as one `(empty message)`
   * user turn — `harness/revert-shape-probe.mjs` asserts exactly that, and it is
   * the accepted cost of a durable marker, not a claim that it is invisible).
   *
   * Three scopes exist. `conversation` replaces the surface only; `both` does
   * that and restores the files the editing tools touched; `files` restores the
   * same files but appends nothing, flushes nothing and keeps the file-snapshot
   * journal, because the conversation (and every row that can anchor a later
   * rewind) is still there. All file-restoring scopes take the same exclusive
   * lane: settle the root turn, freeze tracked writes, cancel/join the delegated
   * turns this rewind covers, then restore.
   */
  async revert(params) {
    const rec = this.requireSession(params.sessionId);
    const agent = rec.handle.agent;
    const session = agent.session;
    const scope = revertScope(params.scope);
    if (scope === undefined) {
      // Never widen an unknown scope into a full rewind: that is the most
      // destructive interpretation of a request we do not understand.
      throw new Error(`不支持的回退范围：${String(params.scope)}`);
    }
    const restores = restoresFiles(scope);
    // `files` restores the working tree only: the conversation is deliberately
    // left byte-for-byte alone, so there is no replacement marker, no flush and
    // no journal pruning. The journal must survive because a later
    // conversation rewind still needs its pre-images.
    const rewindsConversation = scope !== 'files';
    const sessionKey = String(session.id);
    if (this.revertInflight.has(sessionKey)) {
      throw new Error('该会话已有撤回正在进行，请稍候再试');
    }
    this.revertInflight.add(sessionKey);
    try {
      // Plan once before cancelling anything: a request that cannot be honoured
      // (the first human message, a stale or injected row) must not interrupt a
      // running turn. The range may move while the agent settles, so plan again
      // after it is idle and use that. A `files` rewind withdraws no message, so
      // the first-message rule (which protects the conversation from being
      // emptied) is not passed to it (BSR-01).
      const hasEarlierHumanHistoryFor = (token) => {
        const id = tokenMessageId(token);
        if (id === undefined || typeof session.snapshotEvents !== 'function') return false;
        const visible = visibleEvents(session.snapshotEvents() ?? []);
        let seenEarlier = false;
        for (const ev of visible) {
          if (!isHumanUserMessage(ev)) continue;
          if (ev?.data?.id === id) return seenEarlier;
          seenEarlier = true;
        }
        return false;
      };
      const preliminary = planRewind(
        session.surface.nodes,
        (seq) => session.eventAt(seq),
        params.token,
        { rewindsConversation, hasEarlierHumanHistory: hasEarlierHumanHistoryFor(params.token) },
      );
      if (!preliminary.ok) {
        // A token that names a message this bridge issued but that never reached
        // the surface is not "already rewound or compacted": it is still queued
        // (or the daemon's own pre-rewind cancel just discarded it with the
        // inbox). Withdraw that instead — decided before anything is cancelled,
        // which is the same rule this preliminary plan exists for.
        const pendingReceipt = this.#withdrawPendingUserMessage(agent, session, params.token, scope);
        if (pendingReceipt !== undefined) return pendingReceipt;
        throw new Error(preliminary.reason);
      }
      // `runMaintenance` is DSH's own exclusive scope for one agent: while it
      // runs, that agent's tools are held out. It does **not** cover the agent's
      // independently running descendants, so the file gate is taken inside it —
      // together they cover "the root and its children stop mutating files".
      //
      // Only a file restore needs either. A conversation-only rewind changes no
      // file, so making it depend on this internal method (no stability promise
      // from upstream) would turn a DSH rename into "every rewind fails" for no
      // safety gain. Refuse before cancelling the user's turn, not after.
      if (restores && typeof agent.runMaintenance !== 'function') {
        throw new Error('DSH agent has no runMaintenance contract for file recovery');
      }
      await this.settleAgentForRevert(agent);
      const applyRewind = async (signal) => {
      const releaseFiles = restores ? await this.fileMutationGate.freeze(sessionKey, signal) : undefined;
      try {
      const resolved = planRewind(
        session.surface.nodes,
        (seq) => session.eventAt(seq),
        params.token,
        { rewindsConversation, hasEarlierHumanHistory: hasEarlierHumanHistoryFor(params.token) },
      );
      if (!resolved.ok) throw new Error(resolved.reason);
      // Plan the file restore before touching the log: an unreadable journal or
      // a target outside the session must fail while the conversation is still
      // untouched. An empty plan is not an error — the agent may not have edited
      // any file since that message.
      let filePlan;
      let damagedLines = 0;
      let conflicts = [];
      // Paths that changed after the target but whose snapshot could not be
      // taken. They cannot be restored; the receipt must say so (BF-03).
      let unrecoverable = [];
      if (restores) {
        const planned = await this.fileSnapshots.planRestore(sessionKey, resolved.targetSeq);
        damagedLines = planned.skippedLines;
        filePlan = planned.actions;
      }
      // A `files` rewind has no conversation half: it must not append the
      // replacement marker, because that event *is* the conversation rewind
      // (and the host asks the daemon to rebuild the timeline around it).
      const shadowed = resolved.shadowed;
      if (rewindsConversation) {
        // The marker is a `user/message` with a non-`user` source kind:
        //  - the durable v4 log only admits `system`/`developer`/`assistant`
        //    messages inside an open turn+step (a rewind runs while the agent is
        //    idle, so those can never be appended here), while `user/message` has
        //    no such constraint — the same reason dsh-rewind uses one;
        //  - a non-`user` source keeps it out of every human-message path: it is
        //    not a rewind anchor, Paseo's replay skips it, and the memory plugin
        //    ignores it.
        // `deriveEventMessage` does surface it to the model as one "(empty message)"
        // turn among the kept conversation, which is the cost of a durable marker.
        const marker = createUserMessage({
          content: [{ type: 'text', text: '(empty message)' }],
          source: { kind: 'paseo-rewind' },
        });
        session.append(
          'user/message',
          marker,
          {
            surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
            sourceEventSeqs: [...shadowed],
          },
        );
        // Make the replacement durable before answering. The daemon does not reload
        // the session any more: right after this reply it calls
        // `hydrateTimelineFromProvider({ force: true })`, which rebuilds the Paseo
        // timeline from the history it can read — `PluginProviderSession.streamHistory()`
        // / `paseo/history` → this log. A buffered append would let that rebuild read
        // a log that still contains the withdrawn turn, so the reply must not go out
        // before the append is on disk. A failure here must be loud: reporting
        // success would let the force-hydrate restore the withdrawn conversation
        // while the file layer has already been rolled back.
        //
        // `SessionStore.flush` resolves to whether at least ONE durability listener
        // participated, not merely "no error": `false` means nothing actually
        // persisted the append (a profile composing the session store without a
        // persistence backend). Treat that as the same failure — otherwise the
        // receipt claims durability the log does not have.
        const sessions = this.ctx.get('sessions');
        if (sessions === undefined) {
          throw new Error(`${REWIND_PERSISTENCE_PREFIX}no-session-store: this profile composes no sessions service`);
        }
        let durable;
        try {
          durable = await sessions.flush(session);
        } catch (error) {
          throw new Error(`${REWIND_PERSISTENCE_PREFIX}flush-failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (durable !== true) {
          throw new Error(`${REWIND_PERSISTENCE_PREFIX}not-durable: sessions.flush() reported no durability listener`);
        }
      }
      let files;
      // Stop the delegated agents this rewind withdrew before restoring files:
      // a child still working on the withdrawn instruction would otherwise keep
      // writing behind the restore (and anchor those writes to an older message,
      // leaving them impossible to revert). `interrupt` is fire-and-return, so
      // give the children a bounded moment to observe it before touching files.
      const interruptedChildren = this.cancelWithdrawnDelegations(agent, resolved.targetSeq);
      await this.settleDelegatedWork(agent, interruptedChildren);
      if (filePlan !== undefined) {
        try {
          // Re-plan after the conversation half (if any) and the cancellation.
          // The first plan was taken before the log write and before the
          // children were told to stop, so a tracked write that committed in
          // between (the gate now holds new ones out, but a ticket taken earlier
          // still had to drain) would be missing from it — that file would be
          // left modified and its journal line pruned as if it had been handled.
          const finalPlanned = await this.fileSnapshots.planRestore(sessionKey, resolved.targetSeq);
          damagedLines = Math.max(damagedLines, finalPlanned.skippedLines);
          conflicts = finalPlanned.conflicts;
          filePlan = finalPlanned.actions;
          unrecoverable = finalPlanned.unrecoverable;
        } catch (error) {
          // For `both` the conversation rewind already happened, so this cannot
          // be a failure of the whole request. For `files` there is no
          // conversation half, but the same receipt channel keeps the failure
          // user-visible instead of turning it into a generic request failure.
          // It is not a per-file restore failure either: nothing was planned, so
          // nothing was restored and no rescue copy can exist. Reporting it
          // through `failed` would make the provider say the journal "failed to
          // restore" and that its content "was rescued" — both false. `error` is
          // the plan-failure channel; the journal stays named because it is the
          // retry material.
          return {
            kind: 'success',
            text: successText(resolved.targetSeq, scope),
            files: {
              restored: [],
              deleted: [],
              skipped: [],
              rescue: [],
              rescueDir: '',
              failed: [],
              error: `文件恢复计划失败，未执行任何恢复：${error instanceof Error ? error.message : String(error)}；journal 保留为重试材料：${this.fileSnapshots.journalPath(sessionKey)}`,
            },
          };
        }
      }
      if (filePlan !== undefined && filePlan.length > 0) {
        files = await this.fileSnapshots.restore(sessionKey, filePlan);
        // A path that changed after the target but whose pre-image could not be
        // captured is just as unrestored as one the restore skipped; Paseo has one
        // user-visible "skipped" list for that outcome. The detailed reason stays
        // on `unrecoverable` so the notice can say why no backup exists for it.
        files.unrecoverable = unrecoverable;
        if (unrecoverable.length > 0 || conflicts.length > 0) {
          files.skipped = [...new Set([
            ...files.skipped,
            ...conflicts,
            ...unrecoverable.map((entry) => entry.path),
          ])];
        }
        if (files.failed.length > 0 || files.skipped.length > 0) {
          // Do not prune/trim/GC after a partial failure: the failed paths' backup
          // objects and journal lines are the only retry material, and dropping
          // them would make a second rewind silently no-op. The same applies to
          // paths whose snapshot was never taken — their journal line is the
          // only record that they changed and cannot be restored.
          process.stderr.write(
            `[bridge] file restore incomplete (failed: ${files.failed.map((entry) => entry.path).join(', ') || 'none'}; `
            + `skipped: ${files.skipped.join(', ') || 'none'}; `
            + `not captured: ${unrecoverable.map((entry) => entry.path).join(', ') || 'none'}); `
            + `journal kept for retry, rescue copies in ${files.rescueDir}\n`,
          );
        }
      } else if (filePlan !== undefined) {
        files = {
          restored: [],
          deleted: [],
          skipped: [...conflicts, ...unrecoverable.map((entry) => entry.path)],
          unrecoverable,
          failed: [],
          rescue: [],
          rescueDir: this.fileSnapshots.rescueDir(sessionKey),
        };
      }
      if (files !== undefined) {
        const warnings = [];
        if (conflicts.length > 0) {
          files.conflicts = conflicts;
          warnings.push(`文件冲突，恢复可能覆盖保留任务的编辑，已跳过：${conflicts.join('、')}`);
        }
        if (damagedLines > 0) {
          warnings.push(`快照维护已停止，索引有 ${damagedLines} 行损坏，部分改动可能未恢复`);
        } else if (rewindsConversation && filePlan.length > 0 && !files.failed.length && !files.skipped.length) {
          try {
            await this.fileSnapshots.prune(sessionKey, resolved.targetSeq, this.minRewindableAnchor(session));
            await this.fileSnapshots.collectGarbage(sessionKey);
          } catch (error) {
            files.maintenanceFailed = true;
            warnings.push(`快照维护已停止：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (warnings.length > 0) {
          files.error = `已恢复 ${files.restored.length} 个文件，已删除 ${files.deleted.length} 个文件。${warnings.join('。')}。索引：${this.fileSnapshots.journalPath(sessionKey)}`;
          process.stderr.write(`[bridge] ${files.error}\n`);
        }
      }
      return {
        kind: 'success',
        text: successText(resolved.targetSeq, scope),
        ...(files === undefined ? {} : { files }),
      };
      } finally {
        // Release the exclusive side even when the rewind threw part-way: leaving
        // it held would refuse every later tracked edit in this conversation.
        releaseFiles?.();
      }
      };
      if (!restores) return await applyRewind(undefined);
      return await agent.runMaintenance(async (signal) => applyRewind(signal));
    } finally {
      this.revertInflight.delete(sessionKey);
    }
  }

  /**
   * Report the session's permission preset and the switchable ones.
   *
   * Each preset travels as `{ value, name, description? }` rather than a bare
   * name, because the display label belongs to whoever configured the preset:
   * DSH's own `PresetSpec.name` defaults to the raw table key, and a deployment
   * that renames its presets (including into another language) must not be
   * silently shown the key instead. `value` stays the key the `/permission`
   * command accepts, so a renamed preset is still switchable.
   */
  async permission(params) {
    const service = this.ctx.get('permissionPresets');
    if (service === undefined) return { available: false, current: null, presets: [] };
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    return {
      available: true,
      current: service.current(rec.handle.agent.session),
      presets: service.catalog().options.map((option) => ({
        value: option.value,
        name: option.name,
        ...(option.description === undefined ? {} : { description: option.description }),
      })),
    };
  }

  /**
   * Switch one session's permission preset through DSH's own projection API.
   *
   * The slash command `/permission` is a user-visible action: it appends
   * `command/run` and `command/done` events, which then replay as a command row
   * in Paseo's timeline even though the user never typed it. `permissionPresets.set`
   * writes the same durable events (`permission/preset`, `sandbox/mode`,
   * `approval/policy`) without the command lifecycle. The one behavioural
   * difference is that the command path also injects an "approval policy
   * changed" chat notice; the composer shows the current preset itself, so the
   * quieter write is the one this provider uses.
   *
   * @param {{sessionId: string, preset?: unknown}} params
   */
  async setPermission(params) {
    const service = this.ctx.get('permissionPresets');
    if (service === undefined) throw new Error('this DSH profile composes no permission presets');
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const name = typeof params.preset === 'string' ? params.preset : '';
    if (name === '') throw new Error('a permission preset name is required');
    service.set(rec.handle.agent.session, name);
    return { current: service.current(rec.handle.agent.session) };
  }

  /**
   * Report the session's current context occupancy for the composer's usage
   * readout.
   *
   * The figure is DSH's own replay-aware token meter, never a sum of the log:
   * `contextPressure` pairs the newest provider-reported prompt pressure — plus
   * the surface's movement since that sample — with the newest known route
   * capacity, which is exactly what DSH's own context meter displays. Summing
   * the log's `tokenUsage` would instead report cumulative billing: it
   * overstates a compacted session and counts cache reads twice. Capacity is
   * resolved for the session's *current* route, so a model switch cannot leave
   * the previous model's window paired with the new model's pressure. Every
   * unknown field is omitted rather than defaulted, because a fabricated
   * occupancy is worse than none.
   *
   * ### Why this reads a session instead of just reading a number
   *
   * Measuring a resumed session needs its agent, and an agent otherwise only
   * exists after the first prompt. So a session this process has *initialized*
   * but not prompted gets one created here, and the reopened composer shows its
   * stored occupancy before the next turn, like `commands` and `permission`
   * already do. A session this process has never opened resumes from its
   * persistence handle instead of answering "unavailable": the occupancy is
   * stored, so it can be shown before the next turn.
   *
   * ### The one session this must NOT resurrect
   *
   * `usage` is not user-driven: `configure()`, a 75 ms merge timer and
   * `compaction/end` all refresh it, so a request can still be in flight when
   * the user closes the session. Landing after `session/close` had already
   * disposed the agent, `getOrCreateSession` would happily `resume` it — an
   * agent with no owner, re-taking the session log's write lease and keeping its
   * model-selection listeners for the life of the process. That is the resource
   * `closeSession` exists to release. So an id in {@link closedSessions} answers
   * `available: false` and creates nothing; the plugin clears its readout on that
   * answer, and a closed session has no composer to show one in.
   *
   * @param {{sessionId: string}} params
   */
  async usage(params) {
    const sessionId = String(params.sessionId);
    if (this.sessions.get(sessionId) === undefined && this.closedSessions.has(sessionId)) {
      return { available: false };
    }
    const rec = await this.getOrCreateSession(sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const session = rec.handle.agent.session;
    const loggedRoute = session.requestContext?.();
    const selection = this.controls.get(sessionId)?.selection?.current;
    const route = selection ?? loggedRoute;
    const usageState = this.lastUsageState.get(sessionId);
    const usageRouteMatches = usageState === undefined
      || (usageState.provider === route?.provider && usageState.model === route?.model);
    const sameRoute = route?.provider === loggedRoute?.provider
      && route?.model === loggedRoute?.model
      && usageRouteMatches
      && usageState?.rewoundSinceUsage !== true;
    const pressure = this.#contextPressure(session);
    // A prior model's pressure/limit or pre-rewind unpriced replacement must
    // not be presented as a measurement of the active surface/model.
    const usedTokens = sameRoute
      ? pressure?.projectedTokens ?? pressure?.pressureTokens ?? this.#measuredTokens(session, route)
      : this.#measuredTokens(session, route);
    const contextWindow = await this.#routeContextWindow(route);
    return {
      available: true,
      ...(Number.isSafeInteger(usedTokens) && usedTokens >= 0 ? { usedTokens } : {}),
      ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    };
  }

  /**
   * Translate `/` menu descriptions on one session's route (`menu-translate.js`).
   *
   * Only an already-open session is used: the request must not materialize a
   * DSH session, and a session this process does not hold has no route of its
   * own. The answer maps each translated name to its line; a name the model
   * left out is absent, never echoed back as source text.
   *
   * @param {{sessionId: string, locale: string, items: {name: string, text: string}[]}} params
   */
  async translate(params) {
    const request = parseTranslateParams(params);
    if (this.sessions.get(request.sessionId) === undefined) {
      throw new Error(`paseo/translate: session ${request.sessionId} is not open in this bridge`);
    }
    const route = this.routeFor(request.sessionId);
    if (route.provider === undefined || route.model === undefined) {
      throw new Error(`paseo/translate: session ${request.sessionId} has no pinned route`);
    }
    const llm = this.ctx.get('llm');
    if (llm === undefined) throw new Error('paseo/translate: this DSH runtime composes no llm service');
    const translations = await runTranslate(
      llm,
      { provider: route.provider, model: route.model },
      request,
      { BlockAssembler, createUserMessage },
    );
    return { translations };
  }

  /** Non-activating upstream read. Keep its sequenced/migration-required/null
   * distinction; cached migration hints are not exact values. No usage cache. */
  async projections(params) {
    if (typeof params.sessionId !== 'string' || !params.sessionId.trim()) {
      throw new TypeError('paseo/projections requires sessionId');
    }
    if (params.keys !== undefined && (!Array.isArray(params.keys)
      || params.keys.some((key) => typeof key !== 'string' || !key.trim()))) {
      throw new TypeError('paseo/projections keys must be nonempty strings');
    }
    const snapshot = await readSessionProjections(this.ctx, params.sessionId, AbortSignal.timeout(30_000), params.keys);
    if (snapshot === null || params.keys === undefined) return snapshot;
    const values = {};
    for (const key of params.keys) {
      if (!Object.hasOwn(snapshot.values, key)) {
        if (snapshot.kind === 'migration-required') continue;
        throw new Error(`unknown or unavailable projection key: ${key}`);
      }
      Object.defineProperty(values, key, { value: snapshot.values[key], enumerable: true });
    }
    return { ...snapshot, values };
  }

  /**
   * DSH's `contextPressure` projection — the newest pressure sample and route
   * capacity, read through the unit's client view so `projectedTokens` (which
   * folds the surface movement a compaction produces) is present.
   */
  #contextPressure(session) {
    try {
      const projections = this.ctx.get('sessionProjections');
      const result = projections?.getProjections?.(session, ['contextPressure']);
      if (result && typeof result === 'object' && 'error' in result) return undefined;
      return result?.values?.contextPressure;
    } catch {
      return undefined;
    }
  }

  /** Current request pressure straight from the token meter, before any sample exists. */
  #measuredTokens(session, route) {
    try {
      const header = session.requestHeader?.();
      const requestHeader = route?.provider !== undefined && route?.model !== undefined
        ? {
          ...(header?.tools === undefined ? {} : { tools: header.tools }),
          config: {
            ...(header?.config ?? {}),
            provider: route.provider,
            model: route.model,
          },
        }
        : undefined;
      const measured = this.ctx.get('tokenMeter')?.measure(session, requestHeader);
      return typeof measured?.totalTokens === 'number' ? measured.totalTokens : undefined;
    } catch {
      return undefined;
    }
  }

  /** The live route's resolved context capacity, preferring the current selection. */
  async #routeContextWindow(route) {
    if (route?.provider === undefined || route?.model === undefined) return undefined;
    try {
      const info = await this.ctx.get('llm')?.resolveModelInfo(route.provider, route.model);
      const contextWindow = info?.context?.contextWindow;
      return typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The background jobs one session owns, for the composer's jobs pill.
   *
   * **`caller` is an owner-equality filter, not an authorization check.** DSH's
   * registry `list(caller)` selects "unowned jobs plus the ones whose owner is
   * exactly this id", so passing someone else's session id returns *their* jobs.
   * This method is safe only because its one caller (`DshSession.jobs()`) passes
   * its own `#dshSessionId`; a future caller must not forward an id taken from the
   * wire.
   *
   * **It must not materialize the session.** The registry is process-wide and a
   * job's owner is a session id, so reading needs no live agent — and the pill
   * polls this for agents whose session the bridge has not opened. A
   * `getOrCreateSession` here would resume every one of them just to draw a count.
   *
   * A session with no jobs is an empty list, matching DSH's own `job_list`. A
   * missing registry and a registry that throws stay apart from it: both go to
   * stderr and answer `available: false`, never a quiet "no jobs".
   *
   * **`label` prefers the model's own words.** A bash job registers with
   * `label: args.command`, so the pill printed shell source while the tool row
   * above it already read in Chinese. The call's mandatory `description` is what
   * DSH's own UI titles that row with, and {@link rememberToolDescription}
   * captured it at `tools/execute`. The job's registration record carries the
   * call id, but `JobView` does not, so the command text is the only shared key:
   * {@link toolDescriptionFor} looks that command up in the per-session table.
   * A missing entry leaves the command in place — a worse title is not a reason
   * to drop the job.
   *
   * @param {{sessionId: string}} params - must be the caller's own session id.
   */
  async jobs(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (sessionId === '') {
      return { available: false, jobs: [], error: { message: 'paseo/jobs requires a sessionId' } };
    }
    let jobs;
    try {
      jobs = this.ctx.get('jobs');
    } catch (error) {
      const message = `looking up DSH's job registry failed: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[bridge] ${message}\n`);
      return { available: false, jobs: [], error: { message } };
    }
    if (jobs === undefined) {
      reportMissingService(
        'jobs',
        '[bridge] this DSH profile composes no job registry; the composer jobs pill stays hidden\n',
      );
      return { available: false, jobs: [], error: { message: 'this DSH runtime composes no job registry' } };
    }
    try {
      return {
        available: true,
        jobs: jobs.list(sessionId).map((job) => this.jobProjection(sessionId, job)),
      };
    } catch (error) {
      const message = `listing DSH's background jobs failed: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[bridge] ${message}\n`);
      return { available: false, jobs: [], error: { message } };
    }
  }

  /**
   * One DSH `JobView` as the pill's wire row.
   *
   * Shared by `paseo/jobs` and `paseo/jobs/stop` so the row a stop answers with
   * is the row the next poll draws — a second projection would be free to drift
   * in `canStop`, which is exactly the field the button reads.
   *
   * `canStop` is derived from DSH's lifecycle rather than assumed: `kill()`
   * answers `already-finished` for a settled job and a `stopping` job has its
   * cancellation in flight, so only `running` can be stopped. A status this
   * bridge does not know is not stoppable — an unknown state must not offer an
   * action whose effect nobody can predict.
   *
   * @param {string} sessionId - the owner whose table names the job.
   * @param {object} job - one `JobView` from `ctx.jobs.list()` / `get()`.
   */
  jobProjection(sessionId, job) {
    const id = String(job.id);
    const label = String(job.label);
    // Prefer the exact jobId -> callId -> description join recorded on
    // `job/registered`; only fall back to the command text when no exact join
    // was observed so identical commands in one session never collide.
    const description = this.jobDescriptionFor(sessionId, id) ?? this.toolDescriptionFor(sessionId, label);
    return {
      id,
      kind: String(job.kind),
      label,
      status: String(job.status),
      canStop: job.status === 'running',
      startedAt: job.startedAt,
      ...(description === undefined ? {} : { description }),
      ...(job.progress === undefined ? {} : { progress: String(job.progress) }),
      ...(job.detail === undefined ? {} : { detail: String(job.detail) }),
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    };
  }

  /**
   * Stop one background job a session owns.
   *
   * DSH's own `job_kill` tool reaches `ctx.jobs.kill(id, caller, reason)` — the
   * registry's documented control operation, not a process signal — and this
   * method calls the same entry with this session's id as the caller. That is
   * also the authorization fence: `kill()` refuses a job owned by another
   * session, and the registry checks it, so this bridge never repeats the check
   * with its own rules.
   *
   * **The answer is structured, never a quiet success.** Every refusal carries a
   * `code` the plugin maps to the pill's sentence. Throwing instead would cross
   * the transport as a message only, and the plugin would have to parse DSH's
   * prose to tell "already finished" from "no such job" — the string-matching
   * shape this repo's `registry_missing` constant already had to adopt once.
   *
   * **The session must be open.** Unlike {@link jobs} (a read that must not
   * materialize a session), stopping is a control on a live agent: the owner
   * session's job registry entry is what `kill()` fences against, and the job was
   * started by that agent. A session the bridge cannot resolve answers
   * `session_missing` rather than resuming a session just to stop work nobody
   * claims.
   *
   * **Stopping is asynchronous.** `kill()` requests cancellation, flips the
   * record to `stopping`, and returns `requested`; the terminal `killed` state
   * lands whenever the producer actually stops and the pill's poll reports it.
   * Waiting here would block the popover for as long as the command takes to
   * die, so the answer carries the post-request projection and stops there.
   *
   * @param {{sessionId?: unknown, jobId?: unknown}} params
   * @returns {{stopped: true, outcome: 'requested', job: object}
   *   | {stopped: false, code: string, message: string, job?: object}}
   */
  async jobsStop(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    const jobId = typeof params?.jobId === 'string' ? params.jobId : '';
    if (sessionId === '' || jobId === '') {
      throw new TypeError('paseo/jobs/stop requires a sessionId and a jobId');
    }
    // `requireSession` keeps the bridge's single answer for "not open here",
    // which is also what `paseo/goal` reports. It throws for an unknown id and
    // for an agent disposed outside the server; both mean this bridge cannot
    // stop the job, and neither may look like a success.
    try {
      // Called for its two refusals (unknown session, disposed agent); the live
      // record is not needed, only DSH's ownership fence behind it.
      this.requireSession(sessionId);
    } catch (error) {
      return {
        stopped: false,
        code: 'session_missing',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    let jobs;
    try {
      jobs = this.ctx.get('jobs');
    } catch (error) {
      const message = `looking up DSH's job registry failed: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[bridge] ${message}\n`);
      return { stopped: false, code: 'registry_missing', message };
    }
    if (jobs === undefined) {
      reportMissingService(
        'jobs',
        '[bridge] this DSH profile composes no job registry; a job stop has nothing to act on\n',
      );
      return {
        stopped: false,
        code: 'registry_missing',
        message: 'this DSH runtime composes no job registry',
      };
    }
    // Look the job up **through this session's own list** before killing:
    // `list(caller)` is owner-filtered, so "not in it" answers "no such job for
    // this session" (unknown or another session's — the same fact for the user)
    // without parsing the registry's error prose, and without a `get()` that
    // would throw the same way for both cases.
    let job;
    try {
      job = jobs.list(sessionId).find((candidate) => String(candidate.id) === jobId);
    } catch (error) {
      const message = `listing DSH's background jobs failed: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[bridge] ${message}\n`);
      return { stopped: false, code: 'rpc_failed', message };
    }
    if (job === undefined) {
      return {
        stopped: false,
        code: 'job_not_found',
        message: `this session has no background job ${jobId}`,
      };
    }
    if (job.status !== 'running') {
      // Terminal and `stopping` are different answers: the first says the work
      // is over (nothing will change), the second says a cancellation is
      // already in flight. Handing both the same code would let the pill tell
      // the user "it already finished" about a command still shutting down.
      const finished = job.status !== 'stopping';
      return {
        stopped: false,
        code: finished ? 'job_finished' : 'job_not_stoppable',
        message: finished
          ? `background job ${jobId} is ${String(job.status)}; it already finished`
          : `background job ${jobId} is already stopping`,
        job: this.jobProjection(sessionId, job),
      };
    }
    try {
      const outcome = jobs.kill(jobId, sessionId);
      // The job was `running` a moment ago, but it can settle between that list
      // and this call. DSH answers `already-finished` for a terminal record, and
      // reporting THAT as a success would claim a cancellation that never
      // happened — the same lie the pre-check exists to prevent, just reaching
      // through a race. Re-read the record and answer the settled refusal.
      if (outcome !== 'requested') {
        let settled = job;
        try {
          settled = jobs.get(jobId, sessionId);
        } catch {
          // Keep the pre-stop row: the refusal is the fact that matters.
        }
        return {
          stopped: false,
          code: 'job_finished',
          message: `background job ${jobId} is ${String(settled.status)}; it already finished`,
          job: this.jobProjection(sessionId, settled),
        };
      }
      let after = job;
      try {
        after = jobs.get(jobId, sessionId);
      } catch {
        // The projection is a convenience for the client; the stop itself
        // succeeded. Keep the pre-stop row rather than failing the request.
      }
      return { stopped: true, outcome, job: this.jobProjection(sessionId, after) };
    } catch (error) {
      // DSH's `kill()` propagates a producer's cancel throw without changing
      // the record: the job is still running. Reporting success here would tell
      // the user a command stopped that is still alive.
      const message = `stopping DSH's background job ${jobId} failed: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`[bridge] ${message}\n`);
      return { stopped: false, code: 'cancel_failed', message, job: this.jobProjection(sessionId, job) };
    }
  }

  /**
   * The current goal of one live session, including its process-local activation.
   *
   * `activation` (`armed` / `disarmed`) is the one field DSH's `goal` projection
   * deliberately omits: it says whether THIS process may automatically continue
   * the goal, and every session start resets it to `disarmed`. Without it a
   * reopened session's `active` goal renders as "still running" while nothing
   * continues it — the silent degradation the composer's goal pill exists to
   * remove. The durable phase is already readable from `paseo/projections`
   * (`keys: ['goal']`); this method exists for the field the log cannot hold.
   *
   * Read through the mounted `goals` service (`get(agent)`, live agents only).
   * A missing service is an ERROR, never `{goal:null}`: the plugin must keep
   * "this profile cannot report goals" (terminal, hide the pill) apart from "no
   * goal is current" (also hidden, but for the opposite reason). A throwing
   * lookup or read stays loud for the same reason.
   *
   * `requireSession` keeps its existing unknown-session error, and this read
   * must not materialize one: the pill polls agents whose bridge session may not
   * be open, and resuming each of them just to draw a label would take the
   * session log's write lease (the exact regression `usage()` had).
   *
   * @param {{sessionId: string}} params - must be the caller's own session id.
   */
  async goal(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (sessionId === '') throw new TypeError('paseo/goal requires a sessionId');
    const rec = this.requireSession(sessionId);
    let goals;
    try {
      goals = this.ctx.get('goals');
    } catch (error) {
      throw new Error(
        `looking up DSH's goal service failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (goals === undefined) {
      throw new Error('this DSH runtime composes no goal service');
    }
    // `get()` answers undefined when no goal is current — that is `{goal:null}`,
    // a different answer from the missing service above. A throwing read (agent
    // no longer live in the goal registry, corrupt projection) propagates.
    return { goal: goals.get(rec.handle.agent) ?? null };
  }

  /** Report the routes and models the runtime can serve, for the Paseo catalog. */
  async catalog() {
    const llm = this.ctx.get('llm');
    if (llm === undefined) {
      return { providers: [], models: [], planMode: this.#hasPlanModeCapability() };
    }
    // DSH 0.2.1 materializes a provider's model catalog asynchronously after a
    // route resolves. The Paseo catalog probe deliberately skips `initialize`
    // (it must not pin a route), so warm the profile's default and then poll
    // briefly while the adapters finish registering their models.
    const warm = this.profileDefault();
    if (warm !== undefined) {
      try {
        await llm.resolveCallConfig({ provider: warm.provider, model: warm.model });
      } catch {
        /* best-effort: an unresolvable default may still leave other routes */
      }
    }

    const collect = async () => {
      const providers = llm.listProviders().map((entry) => ({ id: entry.id, name: entry.name }));
      const models = [];
      // A provider with no credential, or a model with no resolved capability
      // record, reports nothing; it must not take the whole catalog down.
      for (const provider of providers) {
        try {
          for (const model of await llm.listModels(provider.id)) {
            let reasoning;
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id);
              if (info?.reasoning !== undefined) {
                reasoning = {
                  ...(info.reasoning.defaultEffort === undefined
                    ? {}
                    : { defaultEffort: String(info.reasoning.defaultEffort) }),
                  efforts: (info.reasoning.efforts ?? []).map((effort) => ({
                    id: String(effort.id),
                    name: effort.name,
                    ...(effort.description === undefined ? {} : { description: effort.description }),
                  })),
                };
              }
            } catch {
              /* model declares no reasoning control */
            }
            models.push({
              provider: model.provider,
              id: model.id,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              ...(reasoning === undefined ? {} : { reasoning }),
            });
          }
        } catch {
          /* provider advertises no usable catalog yet */
        }
      }
      return { providers, models };
    };

    // DSH materializes an adapter's model catalog asynchronously after a route
    // resolves. The Paseo catalog probe deliberately skips `initialize`, so the
    // warm-up above is the only resolve that happens; a provider that seeds its
    // models locally (a plugin-owned catalog) answers at once while the rest are
    // still loading. "Some models exist" is therefore not "the catalog is
    // ready": returning at that point reports the one fast provider and hides
    // every other route.
    //
    // Wait for the profile's own default route to show up — that is the single
    // resolve this probe performed, so it is the honest readiness signal — then
    // give the remaining adapters a short settling window. A profile with no
    // configured default keeps the old "wait for any model" behaviour, and the
    // deadline bounds a route that can never resolve.
    const warmRoute = warm === undefined ? undefined : `${warm.provider}/${warm.model}`;
    const deadline = Date.now() + 8000;
    let { providers, models } = await collect();
    while (Date.now() < deadline) {
      const ready = models.length > 0
        && (warmRoute === undefined || models.some((model) => `${model.provider}/${model.id}` === warmRoute));
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
      ({ providers, models } = await collect());
    }
    // One adapter answering is not every adapter answering: a second catalog can
    // land a moment later, which is exactly what a fast plugin catalog masked.
    if (models.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      ({ providers, models } = await collect());
    }

    // A catalog read happens before any session pins a route, so the profile's
    // configured default is the honest answer.
    let defaultProvider = this.provider;
    let defaultModel = this.model;
    let defaultReasoningEffort = this.reasoningEffort ?? null;
    const selection = this.profileDefault();
    if (selection !== undefined) {
      defaultProvider = selection.provider;
      defaultModel = selection.model;
      defaultReasoningEffort = selection.reasoningEffort ?? null;
    }
    return {
      providers,
      models,
      defaultProvider,
      defaultModel,
      defaultReasoningEffort,
      planMode: this.#hasPlanModeCapability(),
    };
  }

  /** Dispose server-owned agents, the fallback adapter and subscriptions. */
  shutdown() {
    this.shutdownTask ??= this.performShutdown();
    return this.shutdownTask;
  }

  async performShutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.sessionCreations.values()]);
    this.sessionCreations.clear();
    const records = [...this.sessions.values()];
    this.sessions.clear();
    for (const dispose of this.systemPromptDisposers.values()) dispose();
    this.systemPromptDisposers.clear();
    this.sessionSystemPrompts.clear();
    const failures = [];
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const rec of records) {
      try {
        rec.control?.dispose?.();
      } catch (error) {
        failures.push(error);
      }
    }
    this.controls.clear();
    for (const [key, ticket] of [...this.fileMutationTickets]) {
      this.fileMutationTickets.delete(key);
      ticket.release?.();
    }
    this.lastUsageState.clear();
    this.lastUsageSessions.clear();
    // Every provider's adapter fiber, not just the last one: with a per-provider
    // map a process that initialized two routes has two loaded adapters, and
    // disposing only the newest leaked the other for the life of the process.
    const adapters = [...this.llmFibers.values()];
    this.llmFibers.clear();
    const teardown = await Promise.allSettled([
      ...records.map((rec) => Promise.resolve().then(() => rec.handle.dispose())),
      ...adapters.map((fiber) => Promise.resolve().then(() => fiber?.dispose())),
    ]);
    failures.push(
      ...teardown.filter((result) => result.status === 'rejected').map((result) => result.reason),
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'paseo bridge teardown failed');
    return {};
  }

  /**
   * The simple third-party toggles Paseo's composer should offer.
   *
   * Reads DSH's own runtime settings surface — `settings.describe()` reports
   * every *active* plugin entry whose Config schema declares a volatile node —
   * and projects it down to one boolean switch per third-party plugin. The
   * selection rule lives in `settings-discovery.js` (pure, and shared with the
   * offline checks): the third-party form's sole boolean field or its
   * explicitly selected main switch.
   *
   * The service is looked up lazily rather than injected: a profile without
   * `profileContext`/`configEditor` legitimately composes no settings service,
   * and the composer must then simply show no DSH rows instead of failing every
   * session open. `available:false` is that state; an empty list with
   * `available:true` means "the service is there, nothing qualifies".
   *
   * @returns `{available, items}` where each item is
   *   `{ns, moduleName, title, field:{path, value, revision}}`.
   */
  async settingsList() {
    const settings = this.ctx.get('settings');
    if (settings === undefined) {
      // Not an error: a profile without `profileContext`/`configEditor`
      // legitimately composes no settings service. The reason is still reported
      // so the plugin can log *why* the menu has no rows (silence here is
      // exactly the silent-degradation shape this repo keeps removing).
      //
      // An unavailable read must also forget what the last successful list
      // advertised: the composer no longer shows those rows, so forwarding a
      // change for an old namespace would wake the plugin for nothing.
      this.settingsNamespaces = new Set();
      return { available: false, reason: 'this profile composes no settings service', items: [] };
    }
    let descriptors;
    try {
      descriptors = settings.describe({ redactSecrets: true });
    } catch (error) {
      // Same reasoning as the no-service branch above: the last advertised set
      // is stale the moment the runtime cannot be read.
      this.settingsNamespaces = new Set();
      return {
        available: false,
        items: [],
        reason: `settings.describe() failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // `describe()` puts schemastery's reference document on the wire
    // (`{uid, refs}`), not a plain `{type, dict}` tree. Reading the wire object
    // directly made `.type` undefined and every real profile produced zero
    // toggles — a silent no-op. Rehydrate exactly the way DSH's own settings UI
    // does (`new Schema(serialized)`), then hand the live nodes to the pure
    // projection. A row whose schema cannot be rebuilt is skipped, not fatal.
    const rehydrated = descriptors.map((row) => {
      if (row === null || typeof row !== 'object') return row;
      const raw = row.schema;
      if (raw === null || typeof raw !== 'object') return { ...row, schema: raw };
      if (typeof raw.uid !== 'number' || raw.refs === null || typeof raw.refs !== 'object') {
        return { ...row, schema: raw };
      }
      try {
        return { ...row, schema: new Schema(raw) };
      } catch {
        return { ...row, schema: undefined };
      }
    });
    const titles = await this.#settingsTitles();
    const titleOf = (ns) => {
      const exact = titles.get(ns);
      if (exact !== undefined) return exact;
      for (const [entryId, title] of titles) {
        if (inventoryEntryMatchesNamespace(entryId, ns)) return title;
      }
      return undefined;
    };
    let moduleNames;
    try {
      moduleNames = this.#settingsModuleNames();
    } catch (error) {
      this.settingsNamespaces = new Set();
      return {
        available: false,
        items: [],
        reason: `configEditor.configuration() failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const items = simpleToggleItems({
      descriptors: rehydrated,
      moduleNameOf: (ns) => moduleNames.get(ns),
      titleOf,
    });
    this.settingsNamespaces = new Set(items.map((item) => item.ns));
    return { available: true, items };
  }

  /**
   * Switch one exposed toggle through DSH's own settings writer.
   *
   * `settings.mutate(ns, ops, revision)` is what persists the value into the
   * profile patch and reconciles the live plugin (through configEditor — it does
   * not need HMR, which the Paseo profile disables). The revision is required:
   * without it a second session's stale click would overwrite a value another
   * session already changed.
   *
   * `expectedValue` is the value-layer precondition on top of that revision:
   * the plugin always sends the value its composer displayed, and a mismatch is
   * refused as `conflict` before the writer runs. Two preconditions are cheap
   * here and catch different stale states — the revision is the settings
   * service's own optimistic lock, the value catches a composer whose displayed
   * state no longer matches the runtime for any reason. Absent for older
   * plugins, which keep the revision check alone.
   *
   * Failures are a value, not a thrown JSON-RPC error, because the plugin maps
   * them onto distinct user-visible wording: `settings_unavailable` (profile has
   * no settings service), `not_found` (the row is gone or was never exposed),
   * `conflict` (another writer moved the revision) and `invalid_request`.
   * A successful write is re-read from `describe()` before answering, so the
   * composer never shows a value the runtime did not commit.
   *
   * @param params - `{ns, path, value, revision, expectedValue?}` from the plugin.
   * @returns `{ok:true, ns, field}` or `{ok:false, error:{code, message}}`.
   */
  async settingsSet(params) {
    const settings = this.ctx.get('settings');
    if (settings === undefined) {
      return {
        ok: false,
        error: { code: 'settings_unavailable', message: 'this profile composes no settings service' },
      };
    }
    const ns = params !== null && typeof params === 'object' && typeof params.ns === 'string' ? params.ns : '';
    const requestedPath = params !== null && typeof params === 'object' && Array.isArray(params.path)
      ? params.path
      : [];
    const path = requestedPath.filter((part) => typeof part === 'string');
    const value = params !== null && typeof params === 'object' ? params.value : undefined;
    const revision = params !== null && typeof params === 'object' ? params.revision : undefined;
    const expectedValue = params !== null && typeof params === 'object' ? params.expectedValue : undefined;
    if (ns === '' || path.length === 0 || path.length !== requestedPath.length) {
      return {
        ok: false,
        error: { code: 'invalid_request', message: 'ns and path must name one setting' },
      };
    }
    if (typeof value !== 'boolean') {
      return { ok: false, error: { code: 'invalid_request', message: 'value must be a boolean' } };
    }
    if (!Number.isInteger(revision)) {
      return {
        ok: false,
        error: { code: 'invalid_request', message: 'revision must be a finite integer' },
      };
    }
    if (expectedValue !== undefined && typeof expectedValue !== 'boolean') {
      return {
        ok: false,
        error: { code: 'invalid_request', message: 'expectedValue must be a boolean when present' },
      };
    }
    const list = await this.settingsList();
    if (!list.available) {
      return {
        ok: false,
        error: {
          code: 'settings_unavailable',
          message: list.reason ?? 'settings.describe() is unavailable in this profile',
        },
      };
    }
    const item = list.items.find((row) => row.ns === ns);
    if (item === undefined) {
      return {
        ok: false,
        error: { code: 'not_found', message: `no simple third-party toggle named "${ns}" is exposed` },
      };
    }
    if (JSON.stringify(item.field.path) !== JSON.stringify(path)) {
      return {
        ok: false,
        error: { code: 'not_found', message: `"${ns}" has no exposed field ${path.join('.')}` },
      };
    }
    // Value precondition, in addition to the revision. The revision is the
    // settings service's own optimistic lock; `expectedValue` is the value the
    // composer showed when the user toggled it. A stale revision is caught by
    // the service, but a composer can also be stale for reasons the revision
    // does not cover (a notification that arrived while the click was in
    // flight), and this comparison costs nothing. Absent for older plugins,
    // which keep the revision check alone.
    if (expectedValue !== undefined && item.field.value !== expectedValue) {
      return {
        ok: false,
        error: {
          code: 'conflict',
          message:
            `the value of "${ns}.${path.join('.')}" changed since it was read `
            + `(expected ${String(expectedValue)}, now ${String(item.field.value)}); reload the composer`,
        },
      };
    }
    try {
      await settings.mutate(ns, [{ op: 'set', path, value }], revision);
    } catch (error) {
      // `SettingsConflictError` carries the code the settings service exports;
      // everything else (a schema refusal, a write failure) is a plain failure.
      const conflict = error !== null && typeof error === 'object' && error.code === 'SETTINGS_CONFLICT';
      return {
        ok: false,
        error: {
          code: conflict ? 'conflict' : 'failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    // Re-read rather than trusting the request: the write goes through
    // configEditor, and the value the composer shows must be the one the
    // runtime committed (a plugin's config setter may normalise it).
    const after = await this.settingsList();
    if (!after.available) {
      return {
        ok: false,
        error: { code: 'settings_unavailable', message: `setting written but verification failed: ${after.reason}` },
      };
    }
    const applied = after.items.find((row) => row.ns === ns);
    if (applied === undefined) {
      return {
        ok: false,
        error: { code: 'failed', message: `"${ns}" is no longer a configurable simple toggle` },
      };
    }
    return { ok: true, ns, field: applied.field };
  }

  /**
   * Whether a settings namespace is one this bridge last advertised.
   *
   * Used by the bridge app to filter `settings/document-updated` before
   * forwarding it as `paseo/settings/changed`; see {@link settingsNamespaces}.
   *
   * @param ns - a profile entry id from the settings event.
   * @returns true when the composer is currently showing that namespace.
   */
  settingsNamespaceTracked(ns) {
    return typeof ns === 'string' && this.settingsNamespaces.has(ns);
  }

  /**
   * The configured module specifiers, keyed by profile entry id.
   *
   * `configEditor.configuration()` composes the whole profile configuration on
   * every call — the README states compositions are not cached between reads —
   * so it is read **once** per list, not once per descriptor. `entry.options.id`
   * is exactly the settings namespace `describe()` reports (the settings service
   * iterates the same rows), so no fuzzy matching is needed here.
   *
   * @returns `ns` -> module specifier map.
   */
  #settingsModuleNames() {
    const names = new Map();
    const editor = this.ctx.get('configEditor');
    if (typeof editor?.configuration !== 'function') throw new Error('configEditor is unavailable');
    const rows = editor.configuration();
    for (const row of rows) {
      const id = row?.entry?.options?.id;
      const name = row?.entry?.options?.name;
      if (typeof id === 'string' && id !== '' && typeof name === 'string' && name !== '') {
        names.set(id, name);
      }
    }
    return names;
  }

  /**
   * Display titles for the entries, keyed by profile entry id.
   *
   * `readPluginInventory(ctx)` reads each package's locale dictionaries without
   * activating it, so `meta.title` is the plugin's own name — as a language
   * dictionary (`{en, zh}`), not a string. The bridge passes the dictionary
   * through untouched; the plugin picks a language with the same `LOCALE` it
   * uses for the rest of the composer (the bridge's own environment is merged
   * when the first session opens and can differ from the daemon's, so resolving
   * here would let one menu mix Chinese and English labels).
   *
   * `readPluginInventory` is a package export rather than the `pluginInventory`
   * service: the service is composed only by the web-app bundle, while a bare
   * `base+bridge` profile (what a new install bootstraps) has none. The function
   * only needs `ctx.loader` and the optional `pluginPackages`, so display names
   * work in every profile. A failure here is never fatal: the plugin falls back
   * to the module specifier.
   *
   * The loader may prefix an id that comes from an `include:` row
   * (`include:unrestricted` vs the settings ns `unrestricted`); the matching
   * rule is `inventoryEntryMatchesNamespace` in the caller.
   *
   * @returns `entryId` -> title dictionary, in Loader order.
   */
  async #settingsTitles() {
    const titles = new Map();
    let snapshot;
    try {
      snapshot = await readPluginInventory(
        this.ctx,
        (spec, parentURL) => this.ctx.get('pluginPackages')?.metaOf(spec, parentURL),
      );
    } catch {
      return titles;
    }
    for (const entry of snapshot?.entries ?? []) {
      if (typeof entry?.entryId !== 'string' || entry.entryId === '') continue;
      const title = pluginTitleDictionary(entry?.meta?.title);
      if (title === undefined) continue;
      titles.set(entry.entryId, title);
    }
    return titles;
  }

  /** Dispatch one incoming JSON-RPC request to its typed handler. */
  async handleRequest(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'session/prompt':
        return this.prompt(params);
      case 'session/cancel':
        return this.cancel(params);
      case 'paseo/catalog':
        return this.catalog();
      case 'paseo/commands':
        return this.commands(params);
      case 'paseo/command/run':
        return this.runCommand(params);
      case 'paseo/revert':
        return this.revert(params);
      case 'paseo/permission':
        return this.permission(params);
      case 'paseo/permission/set':
        return this.setPermission(params);
      case 'paseo/usage':
        return this.usage(params);
      case 'paseo/jobs':
        return this.jobs(params);
      case 'paseo/jobs/stop':
        return this.jobsStop(params);
      case 'paseo/goal':
        return this.goal(params);
      case 'paseo/presets':
        return this.presets(params);
      case 'paseo/sessions':
        return this.listSessions(params);
      case 'paseo/history':
        return this.history(params);
      case 'paseo/subagents':
        return this.subagents(params);
      case 'paseo/archive':
        return this.applyArchived(params, true);
      case 'paseo/unarchive':
        return this.applyArchived(params, false);
      case 'paseo/plan/get':
        return this.planGet(params);
      case 'paseo/plan/set':
        return this.planSet(params);
      case 'paseo/config/set':
        return this.configSet(params);
      case 'paseo/mcp/set':
        return this.setMcpServers(params);
      case 'paseo/settings/list':
        return this.settingsList();
      case 'paseo/settings/set':
        return this.settingsSet(params);
      case 'paseo/projections':
        return this.projections(params);
      case 'paseo/translate':
        return this.translate(params);
      case 'paseo/activity':
        return this.activity(params);
      case 'session/close':
        return this.closeSession(params);
      case 'shutdown':
        return this.shutdown();
      default:
        throw new Error(`unknown paseo bridge method: ${method}`);
    }
  }

  /**
   * Queue the MCP entries Paseo attached to one session.
   *
   * The entries are DSH patch entries (`{ name, config }`): the plugin layer
   * keeps owning the translation (gateway vs. native client vs. refusing a
   * legacy transport) and this bridge only mounts what it is handed, at the
   * agent scope, when the session's agent is created. Queued rather than applied
   * because Paseo configures a session before it ever prompts it.
   *
   * The only window where the entries can be mounted is before the session's
   * agent exists (`setup`/`resumeSetup` read {@link pendingMcpServers}). A set
   * that arrives after that point cannot take effect: the plugin marks the frame
   * as sent (`#mcpSent`) and never re-sends, so answering `mounted: false` with a
   * stderr line meant "this session silently has no MCP tools for its whole
   * life". This throws instead, which the plugin surfaces as a failed session
   * preparation — loud, and retryable by reopening the session. The documented
   * order (`initialize` → `paseo/mcp/set` → prompt) never hits it.
   *
   * @param {{sessionId?: unknown, entries?: unknown}} params
   * @returns {{accepted: true, entries: number, mounted: true}}
   * @throws when the session's agent already exists (or is being created now).
   */
  async setMcpServers(params) {
    const sessionId = String(params.sessionId);
    const entries = params.entries;
    if (!Array.isArray(entries)) {
      throw new Error(`paseo/mcp/set for session ${sessionId} requires an "entries" array`);
    }
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`paseo/mcp/set for session ${sessionId} carries an entry that is not an object`);
      }
      if (typeof entry.name !== 'string' || entry.name === '') {
        throw new Error(`paseo/mcp/set for session ${sessionId} carries an entry without a plugin "name"`);
      }
    }
    // An empty list is meaningful (this session gets no MCP servers) and must
    // override a previously queued set, so it is stored like any other. It is
    // stored BEFORE the refusal below: the entries stay queued, so a later
    // resume/open of this session does mount them.
    this.pendingMcpServers.set(sessionId, entries.map((entry) => ({
      name: entry.name,
      config: entry.config ?? {},
    })));
    if (this.sessions.has(sessionId)) {
      throw new Error(
        `paseo/mcp/set for session ${sessionId} arrived after its agent was created; `
        + `its MCP servers cannot be mounted into a live agent scope. Close and reopen the session `
        + `to mount ${entries.length} entr(y/ies) (they are queued for the next resume).`,
      );
    }
    if (this.sessionCreations.has(sessionId)) {
      // The agent is being built right now. Whether `setup` has already run is
      // not observable from here, so "mounted" cannot be promised — and a false
      // promise is the silent degradation this method must not make.
      throw new Error(
        `paseo/mcp/set for session ${sessionId} raced its agent creation; `
        + `mounted state is unknowable. Close and reopen the session to mount `
        + `${entries.length} entr(y/ies) deterministically.`,
      );
    }
    return { accepted: true, entries: entries.length, mounted: true };
  }

  /**
   * Forget everything this bridge tracks for one Paseo session, and dispose the
   * agent it owns so the session can be opened again.
   *
   * One process serves many sessions, so every per-session table has to be
   * emptied when a session goes away — otherwise `owns()` stays true forever and
   * later `paseo/question` frames keep being routed to a session nobody is
   * listening to. Idempotent: an unknown id answers `{ closed: false }` instead
   * of throwing, because a close racing a process teardown is normal.
   *
   * The agent is disposed. This is NOT the plugin layer's park/shutdown decision
   * — it is what makes "close then reopen the same session id" possible at all.
   * The agent holds the session log's WRITE LEASE (`SessionWriteLease`, acquired
   * by `persistence.open(id, 'write')`), and only its teardown closes that
   * handle; keeping the agent alive across a close left the lease held, so the
   * next `agents.create(sessionId)` failed with "already owned by an active
   * write handle" — an error that does not match the "already exists" resume
   * path, so it surfaced to the user and the session could never be reopened.
   * In a long-lived shared process that is not a transient, it is permanent.
   *
   * Disposing here is safe for the parked-process reuse the plugin layer wants:
   * what a parked process keeps is the DSH runtime (services, adapters), not the
   * agent. Reopening resumes the same persisted session from its durable log,
   * which is exactly what a park/reopen already did before this refactor.
   *
   * The route tables (`sessionCwd` / `sessionRoutes`) and `initializedSessions`
   * are deliberately KEPT. A closed session's DSH agent can be resumed in this
   * same process (a parked process is taken back for the same Paseo session), and
   * a route table emptied while the session still counted as initialized would
   * make that resume silently compose another session's process defaults — the
   * very cross-talk this refactor removes. Clearing both or neither keeps the
   * pair consistent; the contract lists neither, so neither is cleared. They are
   * bounded (least-recently-initialized evicted) by `#trimSessionRouteTables`,
   * because a long-lived process accumulates one entry per distinct session.
   *
   * @param {{sessionId?: unknown}} params
   * @returns {{closed: boolean}}
   */
  async closeSession(params) {
    const sessionId = String(params.sessionId);
    // Every descendant, not just direct children: `children` records the DIRECT
    // parent, so a grandchild is only reachable by walking the chain. A leftover
    // descendant would keep its frames routing to a closed session.
    const descendants = [];
    const pending = [sessionId];
    const seen = new Set(pending);
    while (pending.length > 0) {
      const parent = pending.pop();
      for (const [childId, child] of this.children) {
        if (child.parentId !== parent || seen.has(childId)) continue;
        seen.add(childId);
        descendants.push(childId);
        pending.push(childId);
      }
    }
    const known = this.sessions.has(sessionId)
      || this.sessionCreations.has(sessionId)
      || this.controls.has(sessionId)
      || this.assistantStreams.has(sessionId)
      || this.pendingPresets.has(sessionId)
      || this.presetChanges.has(sessionId)
      || this.pendingPlanMode.has(sessionId)
      || this.pendingMcpServers.has(sessionId)
      || this.children.has(sessionId)
      || this.initializedSessions.has(sessionId)
      || this.sessionCwd.has(sessionId)
      || this.sessionRoutes.has(sessionId);
    if (!known) return { closed: false };

    // Capture the record before the tables are dropped, then dispose it AFTER
    // they are empty: `handle.dispose()` cancels the running turn, waits for
    // idle, unwinds the agent scope and closes the session's write handle, and
    // its teardown may emit events that must no longer find this session in the
    // bridge's tables (a closing session's late `turn/end` is not Paseo's to
    // see). The write handle is the point of the exercise — see the doc comment.
    const rec = this.sessions.get(sessionId);

    // Dispose the model-selection listeners of a live record before dropping the
    // only reference to their disposer: `installModelSelection` installed them on
    // the agent's scope, and `handle.dispose()` tears that scope down, so this is
    // belt-and-braces (and a no-op once the scope is gone) rather than the
    // mechanism.
    const control = this.controls.get(sessionId);
    try {
      control?.dispose?.();
    } catch (error) {
      process.stderr.write(
        `[bridge] disposing the model selection of closed session ${sessionId} failed: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    this.#forgetSessionState(sessionId);
    for (const childId of descendants) {
      this.#forgetSessionState(childId);
      // The anchor table is keyed by child, so a root's `delete` alone does not
      // reach children that were recorded under another parent in the chain.
      this.childAnchors.deleteChild(childId);
    }
    // Root-scoped anchors of this session, plus any unscoped ones a caller
    // recorded without naming a root (those can only belong to a single-session
    // process, and that process is closing this session).
    this.childAnchors.delete(sessionId);
    // This session's OWN anchor when it is itself somebody's child: that entry is
    // keyed by child id with the parent as root, so the root-scoped `delete`
    // above cannot reach it, and it would keep a closed session's dispatch seq
    // alive for a later rewind in the parent.
    this.childAnchors.deleteChild(sessionId);

    // This id's owner has walked away, so its route rows become recyclable — the
    // ONLY rows the cap is allowed to evict (see `#trimSessionRouteTables`). It is
    // recorded here, before the dispose below, so a close the caller abandons at
    // its own timeout still leaves the id recyclable: the tables are already
    // dropped at this point, and a later trim must be able to reclaim them.
    // Descendants go in too — their frames are no longer routed anywhere, and a
    // subagent that is never closed individually would otherwise pin its row for
    // the life of the process.
    this.closedSessions.add(sessionId);
    for (const childId of descendants) this.closedSessions.add(childId);

    const creating = this.sessionCreations.get(sessionId);
    this.sessionCreations.delete(sessionId);
    if (creating !== undefined && rec === undefined) {
      await this.#trackTeardown(sessionId, async () => {
        await creating.catch(() => undefined);
        await this.#drainActiveFileCaptures(sessionId);
        await this.fileSnapshots.settleAbandoned(sessionId);
      });
    }

    if (rec !== undefined) {
      // A close must not be defeated by a teardown that fails: the tables are
      // already cleared, and throwing here would turn a successful close into an
      // error the plugin reports to the user. Report it on stderr instead — a
      // lease that outlived its agent is exactly the thing worth seeing.
      //
      // The dispose is **re-published as a pending teardown** for its whole
      // duration, because the caller may give up waiting first (`DshProcess`
      // bounds `session/close` at 10 s) and reopen the session immediately. The
      // write handle this dispose closes is held until it finishes, and a
      // `agents.create`/`resume` that starts before then fails with "already
      // owned by an active write handle" — which surfaces as a session that
      // opened fine and whose FIRST prompt fails. Recording the promise is what
      // lets the next creation wait for it instead of racing it.
      await this.#trackTeardown(sessionId, async () => {
        try {
          await rec.handle?.dispose?.();
        } catch (error) {
          process.stderr.write(
            `[bridge] disposing the agent of closed session ${sessionId} failed; `
            + `the session may not be reopenable: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
        // Drain any multi-file capture that was still awaiting disk I/O when
        // close started so no late pending/owner entry survives teardown.
        await this.#drainActiveFileCaptures(sessionId);
        // The dispose cancels and drains the in-flight tracked edits; only now is
        // it settled whether their atomic writes landed. Journal those that did,
        // so the pre-image is not lost (BF-02). Inside the teardown record so a
        // reopen cannot plan a rewind before these lines are written.
        await this.fileSnapshots.settleAbandoned(sessionId);
      });
    } else if (this.activeFileCaptures.has(sessionId)) {
      await this.#trackTeardown(sessionId, async () => {
        await this.#drainActiveFileCaptures(sessionId);
        await this.fileSnapshots.settleAbandoned(sessionId);
      });
    }
    return { closed: true };
  }

  /**
   * Run one agent teardown while it is visible to the next creation of the same
   * session id, and clear the record when it settles.
   *
   * The record outlives the `session/close` receipt on purpose: the caller can
   * abandon the request (its own timeout) while `dispose()` is still closing the
   * session log's write handle, and the reopen that follows must wait for that
   * rather than fail its first turn.
   *
   * @param {string} sessionId
   * @param {() => Promise<void>} teardown - never throws; it reports internally.
   */
  async #trackTeardown(sessionId, teardown) {
    const task = teardown();
    this.teardowns.set(sessionId, task);
    try {
      await task;
    } finally {
      // Only clear our own record: a newer close of the same id may already have
      // replaced it, and that one's waiters must not be released early.
      if (this.teardowns.get(sessionId) === task) this.teardowns.delete(sessionId);
    }
  }

  /**
   * Wait (bounded) for a previous close's teardown of this session id to finish.
   *
   * Called before the agent for that id is created or resumed. The bound matters
   * as much as the wait: a dispose that is stuck forever must not turn into a
   * session that can never open, so a timeout is reported and the creation is
   * attempted anyway — racing the lock is bad, hanging forever is worse.
   *
   * @param {string} sessionId
   */
  async #awaitTeardown(sessionId, pending) {
    if (pending === undefined) return;
    let timer;
    const bounded = new Promise((resolve) => {
      timer = setTimeout(resolve, TEARDOWN_WAIT_TIMEOUT_MS);
      timer.unref?.();
    });
    await Promise.race([pending.catch(() => undefined), bounded]);
    clearTimeout(timer);
    if (this.teardowns.get(sessionId) === pending) {
      process.stderr.write(
        `[bridge] the previous close of session ${sessionId} is still disposing its agent after `
        + `${String(TEARDOWN_WAIT_TIMEOUT_MS)}ms; opening anyway — the first turn may fail `
        + 'with "already owned by an active write handle"\n',
      );
    }
  }

  /** Mark a closed/disposed `Session` object so its late events cannot mutate `lastUsageState`. */
  #retireSessionObject(session) {
    if (session !== undefined && session !== null && typeof session === 'object') {
      this.retiredSessions.add(session);
    }
  }

  /** Record the open `Session` object for `sessionId` when it changes, so close can retire it. */
  #rememberUsageSession(sessionId, session) {
    if (typeof session !== 'object') return;
    if (this.lastUsageSessions.get(sessionId)?.deref() !== session) {
      this.lastUsageSessions.set(sessionId, new WeakRef(session));
    }
  }

  /**
   * Whether a usage/rewind `session/event` may update {@link lastUsageState}
   * for `sessionId`.
   *
   * `lastUsageState` is bounded by `#trimSessionRouteTables`, so unrouted or
   * already-closed/evicted sessions must not create orphan entries, and late
   * events from a retired `Session` object cannot overwrite a same-id fast
   * reopen either before or after the new agent is created.
   *
   * @param {object} session
   * @param {string} sessionId
   * @returns {boolean}
   */
  #canTrackUsageState(session, sessionId) {
    if (typeof session === 'object' && this.retiredSessions.has(session)) return false;
    const live = this.sessions.get(sessionId);
    if (live !== undefined) return live.handle?.agent?.session === session;
    if (this.closedSessions.has(sessionId) || this.teardowns.has(sessionId)) return false;
    return this.sessionRoutes.has(sessionId) || this.sessionCreations.has(sessionId);
  }

  /**
   * Drop every per-session entry this bridge keeps for one session id.
   *
   * The single list of "what a close must clear", used by `closeSession`
   * for the session and every descendant,
   * so the two cannot drift apart: a table added to the server but not here
   * survives a close and leaves `owns()` true forever. Route-lifetime tables
   * kept across a close for fast reopen/replay (`sessionCwd`, `sessionRoutes`,
   * `initializedSessions`, `sessionTitles`, `sessionIdentity`,
   * `callDescriptions`, `jobRegistrations`, plus `lastUsageState` for routed
   * sessions) are bounded and evicted together in `#trimSessionRouteTables` —
   * see `closeSession`'s doc.
   *
   * @param {string} sessionId
   */
  #forgetSessionState(sessionId) {
    this.#retireSessionObject(this.sessions.get(sessionId)?.handle?.agent?.session);
    this.#retireSessionObject(this.ctx.agents?.get?.(sessionId)?.session);
    const lastRef = this.lastUsageSessions.get(sessionId);
    this.lastUsageSessions.delete(sessionId);
    this.#retireSessionObject(lastRef?.deref());
    this.systemPromptDisposers.get(sessionId)?.();
    this.systemPromptDisposers.delete(sessionId);
    this.sessionSystemPrompts.delete(sessionId);
    this.sessions.delete(sessionId);
    this.controls.delete(sessionId);
    this.assistantStreams.delete(sessionId);
    this.pendingPresets.delete(sessionId);
    this.presetChanges.delete(sessionId);
    this.pendingPlanMode.delete(sessionId);
    this.pendingMcpServers.delete(sessionId);
    this.promptDeliveries.delete(sessionId);
    this.pendingUserMessages.delete(sessionId);
    this.children.delete(sessionId);
    // A closed session leaves the live catalog event channel; cached listings
    // that name it and its generation row must go too (see
    // `#forgetSubagentListings`).
    this.#forgetSubagentListings(sessionId);
    // The composer pill's command table only exists to title a listed job; a
    // closed session has no jobs left to list, so it goes here.
    //
    // The two **join** tables do not: Paseo's refresh is a close followed by an
    // immediate reopen in this same process, and the reopened conversation is
    // rebuilt from `history()`. Dropping the tables on close deleted exactly the
    // data that replay needs, so every refreshed session lost its titles. They
    // are evicted with the session route tables instead
    // (`#trimSessionRouteTables`, same 500-session bound).
    this.toolDescriptions.delete(sessionId);
    // Usage state for a routed session outlives `session/close` so a same-id
    // fast reopen (refresh or rewind) preserves the last priced route and
    // unpriced rewind flag, and is evicted with the route row in
    // `#trimSessionRouteTables`. An unrouted session (such as a child or direct
    // live session) has no route row to drive eviction, so drop it on close.
    if (!this.sessionRoutes.has(sessionId)) {
      this.lastUsageState.delete(sessionId);
    }
    // A rewind in flight for this session will finish on its own; dropping the
    // marker only stops a later rewind from being refused on behalf of a session
    // that is already gone. (The `finally` in `revert` deletes it again, safely.)
    this.revertInflight.delete(sessionId);
    // Pending file snapshots are keyed `<executing session>:<callId>` (see
    // `captureFileBeforeTool`), so both the owner map and the snapshot's own
    // `pending` entry have to be dealt with. Clearing only `snapshotOwners` left
    // `pending` holding a mid-flight edit's file contents for the life of the
    // process: `pending` only shrinks in capture/commit/discard, never on close.
    const prefix = `${sessionId}:`;
    // File-mutation tickets are keyed the same way. Dropping the map entry
    // without releasing it would leave the gate's active count raised forever,
    // and the closed root's next freeze would wait out its 15s budget and fail
    // the rewind. A ticket still waiting in `gate.enter` has no release yet;
    // deleting it is enough — `beginFileMutation` re-checks identity when the
    // entry resolves and releases/throws rather than admitting a retired write.
    // `ticket.root` covers a descendant that ran a tracked tool before the bridge
    // recorded it in `children`: its key is prefixed by the CHILD id, but the
    // lease it holds belongs to the root being closed.
    for (const [key, ticket] of [...this.fileMutationTickets]) {
      if (!key.startsWith(prefix) && ticket.root !== sessionId) continue;
      this.fileMutationTickets.delete(key);
      ticket.release?.();
    }
    for (const key of [...this.snapshotOwners.keys()]) {
      if (key.startsWith(prefix)) this.snapshotOwners.delete(key);
    }
    // A close must not assume an in-flight write did not land. `handle.dispose()`
    // (which cancels the running turn) happens **after** this clear, so the
    // pending entry's `tools/post-execute` commit will never find its owner — but
    // DSH's editing tools publish atomically and the rename may already be on
    // disk. Park the entries; the session teardown settles them once the agent is
    // quiescent (BF-02). `discard` would throw the only pre-image away.
    this.fileSnapshots.abandonSession(sessionId);
  }

  /**
   * Report the DSH work that releasing one session's runtime would end.
   *
   * Paseo asks this before its idle cleanup closes a session. A child is
   * released by draining its own subtree. One shared process serves every Paseo
   * root session of this connection, so a **root** is released by closing its
   * own agent and the native subagents below it: the process stays up for the
   * other roots, which are therefore not this answer's business. The scope is
   * the session and its subtree either way, and it is computed from native DSH
   * ids (see `activity.js`).
   *
   * An id this bridge does not own — neither an initialized root nor a known
   * native child — fails the request. Paseo keeps the runtime on a failure, as
   * it does on a timeout; answering "nothing" for a session this bridge cannot
   * account for would let it end work it never looked at.
   *
   * @param {{sessionId?: unknown}} params
   * @returns {Promise<{activity: Array<{ sessionId: string, kind: string, items?: Array<{ id: string, label?: string }> }>}>}
   */
  async activity(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('paseo/activity requires sessionId');
    }
    // A root that was only initialized (Paseo opens a session to read its
    // capabilities without ever prompting it) has no `sessions` record; the
    // initialized table is what makes it ours. A closed root keeps that table
    // entry on purpose, and answering "nothing runs" for it is correct: its
    // handle was disposed, so it owns no live work any more.
    if (!this.initializedSessions.has(sessionId) && !this.children.has(sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    const activity = await runtimeActivity(this.ctx, {
      sessionId,
      parentOf: (id) => this.children.get(id)?.parentId,
    });
    return { activity };
  }

  requireSession(sessionId) {
    const rec = this.sessions.get(sessionId);
    if (rec === undefined) throw new Error(`unknown or not-yet-created session: ${sessionId}`);
    this.assertLiveAgent(rec, sessionId);
    return rec;
  }

  assertLiveAgent(rec, sessionId) {
    if (this.ctx.agents.get(rec.handle.agent.id) !== rec.handle.agent) {
      throw new Error(`session agent was disposed outside the server: ${sessionId}`);
    }
  }

  async getOrCreateSession(sessionId) {
    if (this.shuttingDown) throw new Error('paseo bridge is shutting down');
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const pending = this.sessionCreations.get(sessionId);
    if (pending !== undefined) return pending;
    // A close of this same id may still be disposing its agent — see
    // `#awaitTeardown`. This is the reopen path the plugin takes straight after an
    // abandoned close (a Paseo close or refresh, or an open that replaced a stale
    // session instance), so it is exactly where the write-handle race used to land.
    // A rewind no longer comes through here: it reloads nothing.
    const previous = this.teardowns.get(sessionId);
    const assertCurrent = () => {
      if (this.shuttingDown) throw new Error('paseo bridge is shutting down');
      if (this.sessionCreations.get(sessionId) !== creation) {
        throw new Error(`session ${sessionId} closed during creation`);
      }
    };
    const creation = Promise.resolve().then(async () => {
      if (previous !== undefined) await this.#awaitTeardown(sessionId, previous);
      assertCurrent();
      return this.createSession(sessionId, {}, assertCurrent);
    });
    this.sessionCreations.set(sessionId, creation);
    try {
      return await creation;
    } catch (error) {
      if (this.sessionCreations.get(sessionId) === creation) {
        this.systemPromptDisposers.get(sessionId)?.();
        this.systemPromptDisposers.delete(sessionId);
        if (!this.sessionRoutes.has(sessionId) && !this.sessions.has(sessionId)) {
          this.lastUsageState.delete(sessionId);
          this.lastUsageSessions.delete(sessionId);
        }
      }
      throw error;
    } finally {
      if (this.sessionCreations.get(sessionId) === creation) this.sessionCreations.delete(sessionId);
    }
  }

  /**
   * Create (or resume) the DSH agent behind one session.
   *
   * Everything that used to be read off the process — cwd, route, maxTokens —
   * is read for THIS session, falling back to the process defaults only for
   * fields the session never pinned. See {@link routeFor}.
   *
   * @param {string} sessionId
   * @param {{cwd?: string, route?: object}} [options] - explicit overrides, used
   *   by callers that already resolved the values (`initialize` does not, it
   *   writes the tables; this is for tests and future entry points).
   */
  async createSession(sessionId, options = {}, assertCurrent = () => {}) {
    const initialPin = this.sessionRoutes.get(sessionId);
    const route = { ...this.routeFor(sessionId), ...options.route };
    // Mirrors the ACP adapter: the durable option carries the initial route and
    // later switches go through `agent.model.select` (DSH 0.2.2). The mutable
    // `control.selection` is only this bridge's mirror — `paseo/usage` reads it —
    // not the live controller it was up to 0.2.1.
    const selectionOf = ({ provider, model, reasoningEffort }) => ({
      provider,
      model,
      ...(reasoningEffort == null ? {} : { reasoningEffort }),
    });
    const initial = selectionOf(route);
    const control = { selection: { current: initial, assembled: undefined }, dispose: undefined };
    // Model-selection only. The delegation tools need no wrapper here: DSH
    // 0.2.1-rc.2 starts every delegation as an independently managed activation
    // (`startActivation` returns the child id immediately and the runtime
    // notifies the parent on completion), so there is no foreground mode whose
    // child could inherit the parent turn's abort signal. An earlier build
    // injected `run_in_background: true` for that reason; the parameter does not
    // exist on `subagent`/`subagent_fork` (it belongs to bash/workflow), the
    // extra key was ignored, and the re-registration only shadowed the standing
    // tool with an identical definition.
    // DSH 0.2.2 makes `agent.model.select()` the durable switch, but the
    // resume path starts from whatever `model/selection` the previous process
    // recorded — `agentOptions` is only the fallback, so a queued route (one
    // written by `configSet` before the agent existed) would lose to the old
    // persisted selection on the first prompt after a reopen. Pin the bridge's
    // initial route through the same durable API. On 0.2.1 there is no
    // `agent.model`; `agentOptions` + the caller-owned selection ref remain the
    // whole contract, so this is a 0.2.2-only step.
    const matches = (actual, wanted) => actual?.provider === wanted.provider
      && actual?.model === wanted.model && actual?.reasoningEffort === wanted.reasoningEffort;
    const applySelection = (agent, wanted) => {
      if (wanted.provider === undefined || wanted.model === undefined) return;
      if (typeof agent.model?.current !== 'function' || typeof agent.model.select !== 'function') {
        throw new Error(`cannot apply and verify the model selection for session ${sessionId}`);
      }
      if (matches(agent.model.current(), wanted)) return;
      agent.model.select({ ...wanted });
      if (!matches(agent.model.current(), wanted)) {
        throw new Error(`model selection did not apply before publishing session ${sessionId}`);
      }
    };
    const installSelection = (agentCtx, agent) => {
      assertCurrent();
      control.dispose = installModelSelection(agentCtx);
      this.installSystemPrompt(sessionId, agentCtx);
      applySelection(agent, initial);
    };

    const mountMcp = async (agentCtx) => {
      const entries = this.pendingMcpServers.get(sessionId);
      let mountedGateway = false;
      if (entries !== undefined) {
        for (const entry of entries) {
          if (entry === null || typeof entry !== 'object') continue;
          if (typeof entry.name !== 'string' || entry.name === '') {
            throw new Error(`paseo/mcp/set for session ${sessionId} carries an entry without a plugin name`);
          }
          if (entry.name.includes('mcp-gateway')) mountedGateway = true;
          await agentCtx.plugin(await import(entry.name), entry.config ?? {});
        }
      }
      // `archive_subagents` does not depend on MCP servers: register it directly
      // on the agent scope whenever the MCP gateway was not mounted.
      if (!mountedGateway && agentCtx.get('tools') !== undefined) {
        registerSubagentArchiveTool(agentCtx);
      }
    };

    const presets = this.ctx.get('agentPresets');
    let agentPreset;
    const setup = async (agentCtx, agent) => {
      installSelection(agentCtx, agent);
      if (presets !== undefined) await presets.mount(agentCtx, agentPreset);
      assertCurrent();
      await mountMcp(agentCtx);
      this.fileSnapshots.beginOwner(sessionId);
    };

    const agentOptions = {
      ...initial,
      ...(route.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
    };
    const cwd = options.cwd ?? this.sessionCwd.get(sessionId) ?? this.cwd;

    const resumeSetup = async (agentCtx, agent) => {
      if (presets === undefined) return setup(agentCtx, agent);
      assertCurrent();
      // Always compose a resumed session under its persisted preset first so
      // `agent-preset/locked` is honored; any different queued selection is
      // applied afterwards through `presets.select(agent, requested)`.
      const stored = this.storedAgentPreset(agent.session);
      const requested = this.pendingPresets.get(sessionId);
      agentPreset = stored != null
        ? await this.resolvePreset(sessionId, stored, 'stored', assertCurrent)
        : await this.resolvePreset(sessionId, requested, requested === undefined ? 'stored' : 'queued', assertCurrent);
      await setup(agentCtx, agent);
      assertCurrent();
      if (stored !== agentPreset && agentPreset !== undefined) {
        agent.session.append('agent-preset/selected', { agentPreset });
      }
    };

    // Distinguish an already-persisted session before resolving the default
    // preset for creation, so a missing/broken default preset cannot block
    // resuming historical sessions that already recorded a valid preset.
    let existingStored = false;
    const persistence = this.ctx.get('sessionPersistence');
    if (typeof persistence?.stat === 'function') {
      try {
        existingStored = (await persistence.stat(sessionId)) !== undefined;
        assertCurrent();
      } catch {
        existingStored = false;
      }
    }

    let handle;
    if (existingStored) {
      handle = await this.ctx.agents.resume({
        resumeSessionId: brandString(sessionId),
        agentOptions,
        setup: resumeSetup,
      });
    } else {
      if (presets !== undefined) {
        agentPreset = await this.resolvePreset(sessionId, this.pendingPresets.get(sessionId), 'queued', assertCurrent);
        assertCurrent();
      }
      const meta = { cwd, ...(agentPreset === undefined ? {} : { agentPreset }) };
      try {
        handle = await this.ctx.agents.create({
          sessionId: brandString(sessionId),
          meta,
          agentOptions,
          setup,
        });
      } catch (error) {
        if (!/already exists/i.test(String(error?.message ?? error))) throw error;
        assertCurrent();
        handle = await this.ctx.agents.resume({
          resumeSessionId: brandString(sessionId),
          agentOptions,
          setup: resumeSetup,
        });
      }
    }
    try {
      for (;;) {
        assertCurrent();
        const changing = this.presetChanges.get(sessionId);
        if (changing !== undefined) {
          await changing.tail;
          continue;
        }
        const latest = this.pendingPresets.get(sessionId);
        if (latest === undefined || latest === agentPreset) break;
        try {
          await this.#selectPreset(handle.agent, latest);
          agentPreset = latest;
        } catch (error) {
          // On resume, a locked session rejects switching away from its stored
          // preset (`agent-preset/locked`): drop the stale queued preset and
          // keep the session's real persisted composition rather than failing
          // the reopen.
          if (error?.isDSHRemoteError === true && error.code === 'agent-preset/locked') {
            if (this.pendingPresets.get(sessionId) === latest) this.pendingPresets.delete(sessionId);
            process.stderr.write(
              `[bridge] session ${sessionId} preset is locked at "${String(agentPreset)}"; `
              + `discarded queued preset "${String(latest)}"\n`,
            );
            break;
          }
          throw error;
        }
      }
      for (;;) {
        assertCurrent();
        const pinned = this.sessionRoutes.get(sessionId);
        const wanted = pinned === initialPin ? initial : selectionOf(this.routeFor(sessionId));
        if (handle.agent.model !== undefined || pinned !== initialPin) applySelection(handle.agent, wanted);
        if (this.sessionRoutes.get(sessionId) !== pinned) continue;
        control.selection.current = wanted;
        break;
      }
      this.applySessionTitle(sessionId, handle.agent.session);
      this.#applyQueuedPlan(sessionId, handle.agent);
      assertCurrent();
      const rec = { handle, control };
      this.controls.set(sessionId, control);
      this.sessions.set(sessionId, rec);
      return rec;
    } catch (error) {
      this.#retireSessionObject(handle?.agent?.session);
      try {
        control.dispose?.();
      } catch (failure) {
        process.stderr.write(`[bridge] disposing unpublished model selection for ${sessionId} failed: ${String(failure)}\n`);
      }
      try {
        await handle.dispose?.();
      } catch (failure) {
        process.stderr.write(`[bridge] disposing unpublished agent for ${sessionId} failed: ${String(failure)}\n`);
      }
      throw error;
    }
  }

  #applyQueuedPlan(sessionId, agent) {
    // Consume the queued plan intent and DELETE the key. Leaving it in place (or
    // resetting a single process-wide boolean) is what forced plan mode onto
    // every later session in the process after one session asked for it.
    //
    // Applied BEFORE the record is published, and in BOTH directions. Paseo's
    // open selects build (plan=false) as well as plan; reading only the `true`
    // case deleted a `false` intent without applying it, so a persisted
    // plan=true session stayed in plan mode after the user chose build. And
    // publication is the "ready" signal: if the application throws after it,
    // the record claims a live session whose requested mode was dropped.
    if (this.pendingPlanMode.has(sessionId)) {
      const wanted = this.pendingPlanMode.get(sessionId) === true;
      const planMode = this.#planModeFor(agent);
      if (planMode === undefined) {
        if (!this.#hasPlanModeCapability() || wanted) {
          throw new Error(`plan mode is not mounted in this profile (session ${sessionId})`);
        }
        // A preset like Web `chat` intentionally has no plan mode even though
        // another preset (`standard`) advertises it: consume a default `false`.
        this.pendingPlanMode.delete(sessionId);
        return;
      }
      const outcome = planMode.set(agent, wanted);
      // DSH reports `committed` for an immediate log write, `noop` when the
      // state already matches, and `cancelled` when an opposite pending selection
      // was cleared — all leave the logged state equal to `wanted`. `queued`
      // means an open turn held it back; a freshly created agent should not have
      // one, so report it instead of silently pretending the mode changed.
      if (outcome === 'queued') {
        process.stderr.write(
          `[bridge] the queued plan intent for session ${sessionId} is still pending in DSH `
          + `(requested active=${String(wanted)}); it applies at the next accepted step\n`,
        );
      }
      this.pendingPlanMode.delete(sessionId);
    }
  }

  hasAdapterFor(provider) {
    return this.ctx.get('llm')?.listProviders().some((entry) => entry.id === provider) ?? false;
  }

  /**
   * Write Paseo's agent title as this session's DSH title, once it is live.
   *
   * Paseo names an agent itself (that name is what its UI shows) and the plugin
   * forwards it on the session's `initialize`; DSH's title service, by contrast,
   * derives titles only from human `user` messages — a Paseo child agent is
   * started by a host envelope, so without this passthrough its DSH session is
   * untitled and DSH's own session list shows an unnamed row. The Paseo name is
   * the accurate one for such a session, so it replaces whatever DSH derived.
   *
   * Called from `createSession`, so both the fresh-creation and the resume
   * branch get the same treatment. Deliberately best-effort: a missing service,
   * an unreadable title or a refused rename is written to stderr and never fails
   * the open (a conversation is more important than its label). An equal title
   * is skipped, which keeps a Paseo reopen from appending a redundant
   * `session/title` event each time.
   *
   * @param {string} sessionId
   * @param {object} session - the live Session `agents.create`/`agents.resume`
   *   just published.
   */
  applySessionTitle(sessionId, session) {
    const title = this.sessionTitles.get(sessionId);
    if (title === undefined) return;
    let service;
    try {
      service = this.ctx.get('sessionTitle');
    } catch (error) {
      process.stderr.write(
        `[bridge] looking up DSH's session-title service failed; session ${sessionId} keeps its DSH title: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return;
    }
    if (service === undefined) {
      reportMissingService(
        'sessionTitle',
        '[bridge] this DSH profile composes no session-title service; sessions keep their DSH titles\n',
      );
      return;
    }
    try {
      // Explicit rename is the only public way to accept a title, and it pins it
      // (`source.kind: 'user'`) so a later prompt cannot replace the agent's name
      // with a generated one. The comparison uses the raw Paseo title: rename
      // normalizes it, so a title the service truncates never compares equal and
      // is re-applied on the next open — one log-only event per open, bounded.
      if (service.get(session)?.title === title) return;
      service.rename(session, title);
    } catch (error) {
      process.stderr.write(
        `[bridge] adopting Paseo's agent title for session ${sessionId} failed: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  /** Register through the agent's scope (DSH SystemPrompt.section contract).
   * A unique suffix preserves the preset's persona; interpolate:false means
   * user-provided {{literal}} text cannot become an unknown prompt variable. */
  installSystemPrompt(sessionId, agentCtx) {
    this.systemPromptDisposers.get(sessionId)?.();
    this.systemPromptDisposers.delete(sessionId);
    const text = this.sessionSystemPrompts.get(sessionId);
    if (!text) return;
    const service = agentCtx.get('systemPrompt');
    if (!service) throw new Error('systemPrompt service is not mounted in this agent');
    const disposeSection = service.section({
      name: 'paseo:session-system-prompt',
      order: service.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
      text,
      interpolate: false,
    });
    // When a preset mounts a `complete: true` persona (e.g. Web `chat`), DSH's
    // `systemPrompt.assemble` replaces `presentation.sections` with that single
    // complete section. Watch assembly and preserve Paseo's session instructions
    // via a required context fallback (plus a loud stderr notice) so they are
    // never silently dropped.
    let disposeContext;
    const disposeWatch = typeof agentCtx.on === 'function'
      ? agentCtx.on('system-prompt/assemble', (assembly, _context, next) => {
        const hasComplete = Array.isArray(assembly?.sections)
          && assembly.sections.some((section) => section?.complete === true);
        if (hasComplete && disposeContext === undefined) {
          process.stderr.write(
            `[bridge] session ${sessionId} uses a complete persona; preserving Paseo systemPrompt via required context\n`,
          );
          if (typeof service.context === 'function') {
            disposeContext = service.context({
              name: 'paseo:session-system-prompt-context',
              order: 100_000,
              required: true,
              text,
            });
          }
        }
        return next();
      })
      : undefined;
    this.systemPromptDisposers.set(sessionId, () => {
      disposeWatch?.();
      disposeContext?.();
      disposeSection?.();
    });
  }
}
