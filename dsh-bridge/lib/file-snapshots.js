/**
 * File snapshots for a rewind's file rollback: write-ahead backups of the files
 * the agent's **editing tools** touch.
 *
 * The rewind contract here is "undo what the agent changed in the workspace",
 * not "restore the whole working tree": the user's own edits, bash side effects
 * and files nobody touched must stay exactly as they are. That is the same
 * semantic Claude Code checkpointing and `dsh-rewind-plugin` use, and it works in
 * non-git directories and on dirty worktrees (where a git snapshot approach
 * would either refuse or destroy uncommitted work).
 *
 * How it works:
 *
 * - Before a tracked tool (`write`, `edit`) executes, the current file content is
 *   read and stored by content hash under the session's `objects/` directory. A
 *   missing file is recorded as `backup: null` (the rewind deletes it).
 * - After the tool succeeds, one line is appended to the session journal:
 *   `{anchorSeq, captureSeq, captureOrderVersion, commitThrough, callId, path, backup, mode,
 *   dirPath, dirReal, dirId}`. `anchorSeq` is the delegated turn's dispatch anchor or,
 *   for the root session, the newest human user message seq at execution time.
 *   `captureSeq` resumes the retained journal's high-water mark, so concurrent
 *   parent/child edits of one path restore the state before the *first* touch,
 *   not the first *commit*, and the order survives a restart. Allocation is
 *   serialized per path and happens after the bytes are read: the number ranks
 *   the state that was actually observed, so a capture whose read is delayed
 *   cannot outrank a later one that read the file first (BF-02).
 * - A capture that cannot be taken (non-regular file, over the cap, an I/O
 *   failure) commits a line carrying `skip` instead of `backup`. A rewind that
 *   selects it cannot restore that path, so it reports the path as
 *   `unrecoverable` instead of silently claiming the tree came back. That also
 *   covers a failure **after** the bytes were read (the object store could not
 *   be created or written, the parent identity could not be resolved): the tool
 *   still runs, so the path must be journaled as a skip even though there is no
 *   object. A journal append that fails cannot be journaled at all; that fact is
 *   kept in a best-effort failure ledger with an in-memory fallback.
 *   It protects the backup from garbage collection (BF-01).
 *
 *   The order is only provable **per path**: a line written before this build
 *   carries no `captureOrderVersion`, and a process-local counter that restarted
 *   from zero is indistinguishable from a valid reverse commit within one path.
 *   `planRestore` therefore refuses a journal whose old lines cannot be ordered
 *   *for that path*, and keeps the journal and its backups as evidence. Two
 *   different paths that disagree are not evidence of a reset — their relative
 *   order was never recorded and no restore decision depends on it — so they are
 *   not refused. That boundary is what the code proves, not "no old journal can
 *   ever be ambiguous".
 * - A rewind marks restore actions: for each path, the earliest capture after T
 *   decides — restore that `before` content, or delete the file if it did not
 *   exist yet. A file touched several times after T is still restored once.
 * - Before overwriting a file during restore, the current content is copied into
 *   `rescue/` so a failed or regretted restore can be recovered by hand; the
 *   rescue path is reported in the receipt and the plugin log. That copy is the
 *   content the rewind is about to replace (already including agent edits), not
 *   the pre-edit backup — the backup stays in the journal until a rewind with no
 *   failures prunes it.
 * - On every human message boundary the bridge re-checks the paths the journal
 *   has ever recorded ({@link FileSnapshots.reconcileTracked}). A tracked file
 *   changed by bash or another process since its latest record gets a boundary
 *   snapshot anchored to that message: the pre-image is the file as it is *now*,
 *   so a rewind to that message keeps the external change instead of restoring
 *   over it. Only recorded paths are re-checked; a file no editing tool ever
 *   touched is still out of scope.
 *
 * Trust boundaries: the journal is local state, but a rewind writes and deletes
 * paths it names, so `readJournal` only accepts absolute paths and content
 * hashes, and `restore` refuses symlinks and non-regular files instead of
 * following them out of the workspace. It also records the canonical identity
 * (`dirPath`/`dirReal`) of the deepest directory that existed when the file was
 * captured and re-checks it before writing: a parent directory that was moved
 * and replaced by a symlink no longer matches, so the path is skipped instead
 * of writing through the link into another tree. Journals written before that
 * field existed carry no identity and keep the old leaf-only check — the
 * recorded path is all they have to go on.
 *
 * Deliberately out of scope (documented): files no editing tool ever touched
 * (their pure-bash changes have no journal entry to anchor a boundary snapshot
 * to), edits made by the user or another process *between* message boundaries
 * that outlive the session, symlinked targets, and files above the size cap.
 * A tracked file above the cap or no longer a regular file is reported as a
 * boundary `skip` and surfaces as `unrecoverable` on a rewind.
 *
 * @module dsh-bridge/file-snapshots
 */

import { createHash, randomUUID } from 'node:crypto';
import * as syncFs from 'node:fs';
const fsConstants = syncFs.constants;
const realpathSync = typeof syncFs.realpathSync === 'function' ? syncFs.realpathSync : undefined;
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';

/**
 * Tools whose file mutations are checkpointed.
 *
 * These two are DSH's own filesystem tools and name the file with `file_path`.
 * A profile may also compose a third one, `str_replace_editor`, which is
 * tracked separately below because it names the file differently.
 */
const TRACKED_TOOLS = new Set(['write', 'edit']);

/**
 * `@deepseek-ai/dsh-tool-str-replace-editor`'s model-facing tool.
 *
 * A first-party 0.2.1-rc.2 package: the base/web bundles do not mount it, but a
 * deployment can, and its tool name is `str_replace_editor` (not a client-UI
 * artifact — an earlier comment here claimed DSH had no such tool and dropped
 * tracking, which would have let a `both` rewind report success while leaving
 * every file that tool touched modified). Its commands name the file with
 * `path`, never `file_path`, which is why it cannot share {@link TRACKED_TOOLS}.
 */
const STR_REPLACE_EDITOR = 'str_replace_editor';

/**
 * The `str_replace_editor` commands that write.
 *
 * `view` is read-only: journaling it would record a read as "the edit that
 * announces this file's latest state", so a rewind could rewrite a file that
 * nothing had changed. An unknown command is treated the same way (not a write).
 */
const STR_REPLACE_EDITOR_WRITES = new Set(['create', 'str_replace', 'insert']);

/**
 * `@deepseek-ai/dsh-tool-fs`'s multi-file patch tool (enabled by default from
 * DSH 0.3.0 / 0.2.3-alpha.2 whenever `edit` is enabled). Its sole required
 * argument is `input` (Codex-style `*** Begin Patch` … `*** End Patch` text),
 * which can create, update, delete, or move multiple files in one call.
 */
const APPLY_PATCH = 'apply_patch';
const PATCH_BEGIN = '*** Begin Patch';
const PATCH_END = '*** End Patch';
const PATCH_ADD = '*** Add File: ';
const PATCH_DELETE = '*** Delete File: ';
const PATCH_UPDATE = '*** Update File: ';
const PATCH_MOVE = '*** Move to: ';
const PATCH_EOF = '*** End of File';
const PATCH_ENV_ID = '*** Environment ID:';
const PATCH_HEREDOC_OPEN = new Set(['<<EOF', "<<'EOF'", '<<"EOF"']);
/** Match `@deepseek-ai/dsh-fs-patch` (Unicode White_Space, not JS trim's BOM stripping). */
const PATCH_WHITE_SPACE = /\p{White_Space}/u;

function patchTrimEnd(value) {
  let end = value.length;
  while (end > 0 && PATCH_WHITE_SPACE.test(value.charAt(end - 1))) end -= 1;
  return value.slice(0, end);
}

function patchTrim(value) {
  let start = 0;
  while (start < value.length && PATCH_WHITE_SPACE.test(value.charAt(start))) start += 1;
  return patchTrimEnd(value.slice(start));
}

function isEmptyPatchHunk(hunk) {
  return hunk.oldLines.length === 0 && hunk.newLines.length === 0;
}

function validateFinishedUpdate(operation) {
  if (operation?.kind !== 'update') return true;
  const last = operation.hunks.at(-1);
  return last !== undefined && !isEmptyPatchHunk(last);
}

/**
 * Extract every target file path from an `apply_patch` text payload.
 *
 * Follows `@deepseek-ai/dsh-fs-patch`'s complete grammar and Unicode
 * `White_Space` trimming without importing the package, keeping
 * `file-snapshots.js` dependency-free for offline checks. Any syntax error
 * (including malformed hunks, trailing content after `*** End Patch`, or
 * unsupported `*** Environment ID:` headers) returns `[]` so the bridge never
 * reads or snapshots files before `apply_patch` rejects with `PATCH_SYNTAX`.
 *
 * @param {unknown} input
 * @returns {string[]}
 */
export function parseApplyPatchPaths(input) {
  if (typeof input !== 'string') return [];
  const trimmed = patchTrim(input);
  if (trimmed === '') return [];
  let lines = trimmed.split(/\r?\n/u);
  if (lines.length >= 4 && PATCH_HEREDOC_OPEN.has(lines[0]) && lines[lines.length - 1].endsWith('EOF')) {
    lines = lines.slice(1, -1);
  }
  if (lines.length < 2 || patchTrim(lines[0]) !== PATCH_BEGIN || patchTrim(lines[lines.length - 1]) !== PATCH_END) {
    return [];
  }
  lines = lines.map((line, index) => (index < lines.length - 1 ? line.replace(/\r$/u, '') : line));
  const operations = [];
  let ended = false;
  for (let i = 1; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const isLast = i === lines.length - 1;
    const operation = operations.at(-1);
    const header = operation?.kind === 'update' && !isLast ? patchTrimEnd(rawLine) : patchTrim(rawLine);
    if (ended && !isLast) {
      if (patchTrim(rawLine) !== '') return [];
      continue;
    }
    if (header === PATCH_END) {
      if (!validateFinishedUpdate(operation)) return [];
      ended = true;
      continue;
    }
    if (header.startsWith(PATCH_ADD)) {
      if (!validateFinishedUpdate(operation)) return [];
      operations.push({ kind: 'add', path: header.slice(PATCH_ADD.length) });
      continue;
    }
    if (header.startsWith(PATCH_DELETE)) {
      if (!validateFinishedUpdate(operation)) return [];
      operations.push({ kind: 'delete', path: header.slice(PATCH_DELETE.length) });
      continue;
    }
    if (header.startsWith(PATCH_UPDATE)) {
      if (!validateFinishedUpdate(operation)) return [];
      operations.push({ kind: 'update', path: header.slice(PATCH_UPDATE.length), moveTo: undefined, hunks: [] });
      continue;
    }
    if (operations.length === 0 && header.startsWith(PATCH_ENV_ID)) return [];
    if (operation?.kind === 'add' && rawLine.startsWith('+')) continue;
    if (operation?.kind === 'update') {
      const text = patchTrimEnd(rawLine);
      const previous = operation.hunks.at(-1);
      const marker = text === '@@' || text.startsWith('@@ ');
      if (previous?.isEndOfFile) {
        if (text === '') continue;
        if (!marker) return [];
      }
      if (previous === undefined && operation.moveTo === undefined && text.startsWith(PATCH_MOVE)) {
        operation.moveTo = text.slice(PATCH_MOVE.length);
        continue;
      }
      if (marker) {
        if (previous !== undefined && isEmptyPatchHunk(previous)) return [];
        operation.hunks.push({ oldLines: [], newLines: [], isEndOfFile: false });
        continue;
      }
      if (text === PATCH_EOF) {
        if (previous !== undefined) {
          if (isEmptyPatchHunk(previous)) return [];
          previous.isEndOfFile = true;
        }
        continue;
      }
      const prefix = rawLine[0];
      if (rawLine !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') return [];
      const hunk = previous ?? { oldLines: [], newLines: [], isEndOfFile: false };
      if (previous === undefined) operation.hunks.push(hunk);
      const content = rawLine.slice(1);
      if (prefix === '+') hunk.newLines.push(content);
      else if (prefix === '-') hunk.oldLines.push(content);
      else {
        hunk.oldLines.push(content);
        hunk.newLines.push(content);
      }
      continue;
    }
    return [];
  }
  if (!ended) return [];
  const paths = [];
  const seen = new Set();
  const push = (raw) => {
    if (typeof raw !== 'string' || raw === '' || seen.has(raw)) return;
    seen.add(raw);
    paths.push(raw);
  };
  for (const op of operations) {
    push(op.path);
    if (op.moveTo !== undefined) push(op.moveTo);
  }
  return paths;
}

/** Default cap for one snapshot; larger files are skipped and reported. */
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * `readFile` flags for the boundary re-check.
 *
 * The re-check decides "regular file" with `lstat`, but the path can be swapped
 * for a symlink between that check and the read. Adding `O_NOFOLLOW` makes the
 * read itself fail (`ELOOP`) instead of reading a link target outside the
 * workspace into `objects/`; a platform without the flag keeps the plain read.
 */
const BOUNDARY_READ_FLAGS = fsConstants.O_NOFOLLOW === undefined
  ? undefined
  : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

/**
 * Marker written on every journal line whose `captureSeq` was allocated above
 * the durable high water.
 *
 * A line without it was written by a build whose counter started at 0 in every
 * process, so its number cannot be compared with this build's numbers — see
 * `planRestore`, which refuses to guess between different pre-images.
 */
const CAPTURE_ORDER_VERSION = 1;

/**
 * Bound on journals whose high water this process has already folded in.
 *
 * The counter never decreases, so an evicted journal only costs one re-read; the
 * bound exists so a long-lived process serving hundreds of sessions does not
 * keep a growing set of ids.
 */
const SEQUENCE_ROOTS_MAX = 512;

/**
 * Hard cap on distinct journal anchors.
 *
 * It is a safety bound, not the semantic cutoff: `trim` already drops entries
 * that no future rewind can reach (below the oldest rewindable human message).
 * A session that exceeds this many *reachable* anchors keeps the newest ones and
 * warns — the trimmed range becomes unrecoverable, which is loudly reported
 * rather than silently losing a restore.
 */
const MAX_ANCHORS = 1000;

/**
 * Minimum age before an unreferenced object may be garbage-collected.
 *
 * A capture writes its object before the tool commits the journal line, so a
 * rewind racing a still-running edit could GC an object whose journal line does
 * not exist yet. The grace period (plus excluding pending snapshots) closes that
 * window; five minutes is far longer than any capture-to-commit gap.
 */
const GC_GRACE_MS = 5 * 60 * 1000;

/**
 * Cap on the in-memory "unrecorded change" ledger, per session.
 *
 * An entry is only created when the journal append itself failed, which is a
 * broken-disk condition rather than a normal path. The bound exists so a
 * permanently unwritable session cannot grow the process's memory without limit;
 * dropping the oldest entry costs one path's report, the same boundary the
 * journal's own `MAX_ANCHORS` accepts.
 */
const MAX_UNRECORDED = 1000;

/**
 * Process-wide monotonic counter that keeps rescue copy names unique.
 *
 * A rescue copy is the *manual-recovery material*: it holds the content the rewind
 * is about to replace, and nothing else on disk keeps it. A later rewind that
 * overwrote it would destroy the only copy of what the user had — silently, since
 * the receipt only reports the directory. The name therefore has to be unique per
 * copy, and `Date.now()` alone is not enough: two rewinds of one path inside the
 * same millisecond get the same stamp. A counter *inside* `restore` does not fix
 * it either — it restarts at 1 on every call, so the two names come out identical
 * (this is what the old code did while its comment claimed the opposite).
 *
 * This counter is module-level, so it is strictly increasing for the whole
 * process and the second field differs even when the stamp repeats. The stamp
 * stays in the name so a human can still tell *when* the copy was taken; the
 * sequence tells the copies of one millisecond apart.
 *
 * Why not `copyFile` with `COPYFILE_EXCL` + retry: that replaces a naming
 * invariant with an extra failure path inside the one copy whose purpose is not
 * to lose data — a rescue that throws is reported as a failed restore. A counter
 * that cannot repeat is the simpler contract, and it leaves the `COPYFILE_FICLONE`
 * fast path untouched.
 *
 * Known boundary (accepted): uniqueness *across processes* still rests on the
 * timestamp, because a restarted bridge starts this counter at 1 again. Reusing a
 * name that way needs a restart **and** a backwards clock step landing in the same
 * millisecond, and a rescue directory belongs to one session, which one bridge
 * process owns at a time.
 */
let rescueSeq = 0;

/**
 * All paths a tracked tool is about to mutate, in first-seen order.
 *
 * DSH's `write`/`edit` take `file_path`; `str_replace_editor` takes `path` and
 * only its three writing commands count; `apply_patch` takes `input` and can
 * touch multiple files (including both source and destination of a move).
 * Anything else returns `[]`, which the caller treats as "nothing to snapshot".
 *
 * @param {{name?: string, arguments?: unknown}} exec
 * @returns {string[]}
 */
export function mutationPathsOf(exec) {
  const args = exec?.arguments;
  if (typeof args !== 'object' || args === null) return [];
  if (exec?.name === APPLY_PATCH) {
    return parseApplyPatchPaths(/** @type {{input?: unknown}} */ (args).input);
  }
  if (exec?.name === STR_REPLACE_EDITOR) {
    const command = /** @type {{command?: unknown}} */ (args).command;
    if (typeof command !== 'string' || !STR_REPLACE_EDITOR_WRITES.has(command)) return [];
    const editorPath = /** @type {{path?: unknown}} */ (args).path;
    return typeof editorPath === 'string' && editorPath !== '' ? [editorPath] : [];
  }
  if (!TRACKED_TOOLS.has(exec?.name)) return [];
  const path = /** @type {{file_path?: unknown}} */ (args).file_path;
  return typeof path === 'string' && path !== '' ? [path] : [];
}

/**
 * The primary path a tracked tool is about to mutate, or `undefined`.
 *
 * Kept for single-path callers and tests; multi-file tools (`apply_patch`)
 * expose their full list via {@link mutationPathsOf}.
 *
 * @param {{name?: string, arguments?: unknown}} exec
 * @returns {string | undefined}
 */
export function mutationPathOf(exec) {
  return mutationPathsOf(exec)[0];
}

/**
 * Whether one tool *name* is one whose mutations a rewind restores.
 *
 * Name-level only: the argument-level check (which command of
 * `str_replace_editor`, whether `apply_patch` carries valid file headers,
 * whether the path is present at all) lives in {@link mutationPathsOf}, and a
 * tracked name with no usable path simply yields no snapshot.
 *
 * @param {{name?: string}} exec
 * @returns {boolean}
 */
export function isTrackedTool(exec) {
  return TRACKED_TOOLS.has(exec?.name) || exec?.name === STR_REPLACE_EDITOR || exec?.name === APPLY_PATCH;
}

/**
 * Whether a tool execution targets a non-local execution host.
 *
 * In DSH 0.3.x (`dsh-tool-exec-host`), local executions leave `exec.host`
 * undefined while remote executions populate `exec.host` with the bound
 * execution-host target. Local filesystem snapshots must never touch local
 * `node:fs` paths or schedule local deletes for remote-host writes.
 *
 * @param {{host?: unknown}} exec
 * @returns {boolean}
 */
export function isRemoteExecutionHost(exec) {
  const host = exec?.host;
  if (host === undefined || host === null) return false;
  if (typeof host === 'object') {
    if (/** @type {{isLocal?: unknown, kind?: unknown}} */ (host).isLocal === true) return false;
    if (/** @type {{kind?: unknown}} */ (host).kind === 'local') return false;
  }
  return true;
}

/**
 * Human-readable label for a non-local execution host.
 *
 * @param {{host?: unknown}} exec
 * @returns {string}
 */
export function remoteHostLabel(exec) {
  const host = exec?.host;
  if (typeof host === 'string' && host.trim() !== '') return host.trim();
  if (host !== null && typeof host === 'object') {
    for (const key of ['alias', 'name', 'label', 'id', 'hostId']) {
      const value = /** @type {Record<string, unknown>} */ (host)[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
    const nested = /** @type {{host?: Record<string, unknown>}} */ (host).host;
    if (nested !== null && typeof nested === 'object') {
      for (const key of ['alias', 'name', 'label', 'id']) {
        const value = nested[key];
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
      }
    }
  }
  return 'remote';
}

/** Expand leading `~` / `~/` / `~\` consistently with `dsh-fs-local`. */
function expandHomePrefix(filePath) {
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolve intermediate symlinks along a POSIX-style path before folding `..`,
 * matching `dsh-fs-local` / OS path resolution (`link/../name` resolves against
 * `realpath(link)`'s parent rather than lexically collapsing `link/..`).
 * The final path component itself is preserved so symlink targets are not
 * silently swapped out from under `lstat`/`O_NOFOLLOW` safety checks.
 */
function resolveSymlinkAwarePath(baseCwd, rawPath) {
  const expanded = expandHomePrefix(rawPath);
  const absolute = isAbsolute(expanded);
  const segments = expanded.split(/[\\/]+/u).filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) return absolute ? resolvePath(expanded) : resolvePath(baseCwd);
  let current = absolute ? (expanded.startsWith('/') ? '/' : resolvePath(expanded.slice(0, expanded.indexOf(sep) + 1) || '/')) : resolvePath(baseCwd);
  try {
    if (realpathSync !== undefined) current = realpathSync(current);
  } catch {
    /* keep lexical base when cwd itself is absent */
  }
  const lastIndex = segments.length - 1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '..') {
      try {
        if (realpathSync !== undefined) current = realpathSync(current);
      } catch {
        /* parent may not exist yet */
      }
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    if (i < lastIndex) {
      try {
        current = realpathSync !== undefined ? realpathSync(next) : next;
      } catch {
        current = next;
      }
    } else {
      current = next;
    }
  }
  return current;
}

/**
 * Resolve a tool's `file_path` against the session cwd, expanding `~` and
 * following intermediate directory symlinks before folding `..`.
 *
 * @param {string} cwd
 * @param {string} filePath
 * @returns {string}
 */
export function resolveMutationPath(cwd, filePath) {
  return resolveSymlinkAwarePath(cwd, filePath);
}

/** @returns {string} the per-tool-operation pending key. */
function pendingKey(sessionId, callId) {
  return `${sessionId}:${callId}`;
}

/**
 * The in-memory key of one pending snapshot.
 *
 * The key must identify the *executing* session, not the session whose journal
 * receives the entry: a parent and a delegated child both journal into the root
 * session while the same callId namespace is provider-minted, so keying by the
 * owner alone would let one capture overwrite the other's pending state.
 *
 * @param {{sessionId: string, callId: string, pendingKey?: string}} input
 * @returns {string}
 */
function pendingKeyOf(input) {
  return typeof input?.pendingKey === 'string' && input.pendingKey !== ''
    ? input.pendingKey
    : pendingKey(input.sessionId, input.callId);
}

/** Content-addressed object name, so identical snapshots share one file. */
function objectKey(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Short stable hash used only to keep one boundary call id per path readable. */
function shortHash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * The `callId` of a boundary re-check record.
 *
 * It is an internal label, never matched against a provider tool call, so it
 * only has to be stable and short enough to read in the journal.
 *
 * @param {number} anchorSeq
 * @param {string} path
 * @returns {string}
 */
function boundaryCallId(anchorSeq, path) {
  return `recheck-${anchorSeq}-${shortHash(path)}`;
}

/**
 * Whether `candidate` is the newer journal record for its path.
 *
 * Only a line carrying `captureOrderVersion === 1` has a comparable
 * `captureSeq` (the order its read observed the bytes). A middle-generation
 * line that happens to carry a number but no version marker is exactly the
 * shape `planRestore` refuses to order — ranking it by that number here would
 * disagree with the fail-closed plan. Such lines rank below every numbered
 * capture written by this build; among themselves, file order decides.
 *
 * @param {{captureSeq?: number, captureOrderVersion?: number}} candidate
 * @param {{captureSeq?: number, captureOrderVersion?: number}} [current]
 * @returns {boolean}
 */
function isNewerJournalRecord(candidate, current) {
  if (current === undefined) return true;
  const candidateRank = candidate.captureOrderVersion === CAPTURE_ORDER_VERSION
    ? candidate.captureSeq
    : undefined;
  const currentRank = current.captureOrderVersion === CAPTURE_ORDER_VERSION
    ? current.captureSeq
    : undefined;
  if (candidateRank === undefined) return currentRank === undefined;
  if (currentRank === undefined) return true;
  return candidateRank >= currentRank;
}

/** One-line text for a caught value, without repeating the ternary everywhere. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

class FileIdentityError extends Error {}

function identityOf(info, subject) {
  const validId = (value) => typeof value === 'bigint' || Number.isSafeInteger(value);
  if (!validId(info?.dev) || info.dev < 0 || !validId(info.ino) || info.ino <= 0) {
    throw new FileIdentityError(`${subject}缺少可靠的设备号或文件编号（dev/ino），无法确认身份`);
  }
  return `${info.dev}:${info.ino}`;
}

function sameRevision(before, after) {
  return before.size === after.size
    && (before.mtimeNs ?? before.mtimeMs) === (after.mtimeNs ?? after.mtimeMs)
    && (before.ctimeNs ?? before.ctimeMs) === (after.ctimeNs ?? after.ctimeMs);
}

async function journalSeparator(path) {
  const handle = await open(path, 'r').catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    if (size === 0) return '';
    const tail = Buffer.alloc(1);
    const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
    if (bytesRead !== 1) throw new Error('could not read the end of the snapshot journal');
    return tail[0] === 10 ? '' : '\n';
  } finally {
    await handle.close();
  }
}

/** Serialise one journal entry, preserving every field the reader understands. */
function journalLine(entry) {
  return `${JSON.stringify({
    anchorSeq: entry.anchorSeq,
    ...(entry.captureSeq === undefined ? {} : { captureSeq: entry.captureSeq }),
    ...(entry.intentId === undefined ? {} : { intentId: entry.intentId }),
    ...(entry.commitThrough === undefined ? {} : { commitThrough: entry.commitThrough }),
    ...(entry.overlapAnchor === undefined ? {} : { overlapAnchor: entry.overlapAnchor }),
    ...(entry.captureOrderVersion === undefined ? {} : { captureOrderVersion: entry.captureOrderVersion }),
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.origin === undefined ? {} : { origin: entry.origin }),
    path: entry.path,
    ...(typeof entry.remoteHost === 'string' && entry.remoteHost !== '' ? { remoteHost: entry.remoteHost } : {}),
    ...(entry.skip === undefined
      ? {
          backup: entry.backup,
          mode: entry.mode,
          // The captured byte length, so a restore can reject a truncated
          // content object before writing it back (BF-03). Optional: lines
          // written before this field existed restore with the hash check only.
          ...(entry.size === undefined ? {} : { size: entry.size }),
          ...(entry.dirPath === undefined ? {} : { dirPath: entry.dirPath, dirReal: entry.dirReal }),
          ...(entry.dirId === undefined ? {} : { dirId: entry.dirId }),
        }
      : { skip: entry.skip }),
    time: new Date().toISOString(),
  })}\n`;
}

/**
 * The file state a capture keeps for the later "did the write land" check.
 *
 * A capture that fails after `stat` has no captured bytes to compare against, so
 * `commit` on an `isError` result compares this fingerprint instead. `contentHash`
 * is added when the bytes *were* read (the object store failed afterwards), which
 * makes the comparison exact; without it the stat fields are the best evidence
 * available (BF-02).
 *
 * @param {import('node:fs').BigIntStats} info
 */
function fingerprintOf(info) {
  return {
    exists: true,
    size: Number(info.size),
    mtimeNs: info.mtimeNs ?? info.mtimeMs,
    ctimeNs: info.ctimeNs ?? info.ctimeMs,
    dev: info.dev,
    ino: info.ino,
    mode: Number(info.mode),
  };
}

/**
 * Write-ahead backups for one bridge process.
 *
 * All sessions of one bridge share one root; each session owns a directory with
 * a journal, content-addressed objects and rescue copies.
 */
export class FileSnapshots {
  #writeQueues = new Map();

  /**
   * Path -> tail of the chain that serialises captures of that one path.
   *
   * Capture order has to rank the state each capture *observed*, and reading a
   * file is asynchronous: two captures of one path must not interleave
   * stat/read with sequence allocation, or an early number can carry a later
   * read (the parent/child race behind BF-02). Serialising per path closes that
   * window without serialising unrelated files or journal commits.
   *
   * Entries are deleted when the chain drains, so the map stays bounded by the
   * captures currently in flight rather than by every path ever edited.
   */
  #pathQueues = new Map();
  #observations = new Map();
  #activeCaptures = new Map();

  /**
   * Session id -> tail of the chain that serialises boundary re-checks.
   *
   * Two human messages can arrive back-to-back while the first re-check is
   * still scanning. Without this chain both would read the same "latest record"
   * and record the same unchanged state twice (and they would interleave one
   * path's sequence allocation with another's). Entries are deleted when the
   * chain drains, like {@link #pathQueues}.
   */
  #reconcileQueues = new Map();

  /**
   * Monotonic capture order for journal entries.
   *
   * Journal lines are appended in *commit* order, which a parallel parent/child
   * edit can invert: both capture the same path, the child commits first. The
   * rewind wants the state before the earliest *capture* after the target, so
   * the order has to travel with the entry.
   */
  #captureSequence = 0;

  /**
   * Journals already folded into {@link #captureSequence} in this process.
   *
   * Bounded: the high water only ever moves forward, so a journal folded once
   * never needs folding again until a new writer epoch begins
   * ({@link beginOwner}). Evicting the oldest entry only costs a re-read.
   */
  #sequenceRoots = new Set();

  #unrecorded = new Map();

  /**
   * Pending snapshots of sessions that are closing, keyed like {@link pending}.
   *
   * A close clears the bridge's tables before disposing the agent, so an edit
   * still in flight loses its owner entry and its `post-execute` commit never
   * journals anything. The entries are parked here and settled **after** the
   * dispose ({@link settleAbandoned}): DSH's editing tools publish atomically, so
   * the rename may already be on disk and dropping the entry would lose the only
   * pre-image (BF-02).
   */
  #abandoned = new Map();

  /**
   * {@link settleAbandoned} removes an entry from {@link #abandoned} before its
   * first `await`, so two callers cannot settle the same entry twice. That means
   * a concurrent caller (a rewind planning while a session teardown is
   * journalling) may find the parked map empty and must still wait for these
   * claims — otherwise it reads the journal before their lines land and plans an
   * empty restore (R4).
   */
  #settling = new Map();

  /**
   * @param {object} [options]
   * @param {string} [options.rootDir] - override for tests.
   * @param {number} [options.maxFileBytes] - override for tests.
   * @param {number} [options.gcGraceMs] - override for tests.
   * @param {(line: string) => void} [options.warn] - override for tests.
   */
  constructor(options = {}) {
    // Follow DSH_HOME like the rest of the plugin/bootstrap chain: a deployment
    // that relocates its DSH home must not have rewind state written to the
    // default one (possibly unwritable, possibly another user's).
    this.rootDir = options.rootDir
      ?? process.env.DSH_PASEO_REWIND_DIR
      ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'paseo-rewind');
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.gcGraceMs = options.gcGraceMs ?? GC_GRACE_MS;
    /** Pending key (see `pendingKeyOf`) -> snapshot entry between execute and post-execute. */
    this.pending = new Map();
    this.warn = options.warn ?? ((line) => process.stderr.write(`[bridge] ${line}\n`));
  }

  /** Run one journal mutation after the previous one has settled. */
  #enqueue(sessionId, task) {
    return this.#serialize(this.#writeQueues, sessionId, task);
  }

  #observe(sessionId, path, task) {
    return this.#serialize(this.#pathQueues, path, async () => {
      const observation = { sessionId };
      this.#observations.set(path, observation);
      try {
        return await task(observation);
      } finally {
        this.#observations.delete(path);
      }
    });
  }

  #serialize(queues, key, task) {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, tail);
    return run.finally(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
  }

  /**
   * Allocate the next capture order, resuming the durable high water first.
   *
   * `captureSeq` used to be a plain process-local counter starting at 0, so a
   * restart rewound it: the second process's captures looked *earlier* than the
   * first process's, `planRestore` picked the wrong pre-image for a path touched
   * in both, and a rewind could restore an intermediate version while reporting
   * success.
   *
   * The retained journal and failed writes are read once per session per writer
   * epoch. Their highest capture or commit watermark becomes the floor.
   *
   * - DSH's session write lease admits one bridge writer per session at a time,
   *   so no other process is allocating for this journal while this one reads it.
   * - The read happens **inside** the journal-write queue, so it cannot interleave
   *   with this process's own appends, and it counts pending captures too
   *   (their numbers are already allocated, only not yet written).
   *
   * @param {string} sessionId
   * @returns {Promise<number>}
   */
  #nextCaptureSequence(sessionId) {
    return this.#enqueue(sessionId, async () => {
      if (!this.#sequenceRoots.has(sessionId)) {
        const { entries, skippedLines } = await this.readJournal(sessionId);
        if (skippedLines > 0) {
          this.warn(`capture order read skipped ${skippedLines} damaged journal line(s) for ${sessionId}`);
        }
        const failures = await this.#restoreEvidence(sessionId, entries);
        for (const records of [entries, failures.values()]) {
          for (const entry of records) {
            this.#captureSequence = Math.max(this.#captureSequence, entry.captureSeq ?? 0, entry.commitThrough ?? 0);
          }
        }
        if (this.#sequenceRoots.size >= SEQUENCE_ROOTS_MAX) {
          this.#sequenceRoots.delete(this.#sequenceRoots.values().next().value);
        }
        this.#sequenceRoots.add(sessionId);
      }
      if (!Number.isSafeInteger(this.#captureSequence + 1)) {
        throw new Error('file snapshot capture order exhausted');
      }
      return ++this.#captureSequence;
    });
  }

  /**
   * Await journal writes already submitted by tools that have settled.
   *
   * A restore plan must see the lines of every tool that has finished. Without
   * this, a commit still queued behind a slow append would be missing from the
   * plan — the file it names would not be restored, and its entry would then be
   * pruned as if it had been.
   *
   * Closing sessions are included: their pending snapshots are settled after the
   * agent is disposed, which may happen while a rewind is already planning.
   *
   * @param {string} [sessionId] - wait only for this session's boundary
   *   re-check; omitted waits for every session (the legacy behaviour).
   */
  async settle(sessionId) {
    if (sessionId === undefined) await Promise.all(this.#writeQueues.values());
    else await this.#writeQueues.get(sessionId);
    // A boundary re-check that is still reading files may be about to append a
    // line the plan needs: a rewind that starts right after the human message
    // must not restore over the external change the re-check is recording.
    // Only the rewind's own session is relevant; waiting on every session's
    // scan would let a slow tree elsewhere block this rewind.
    const pending = sessionId === undefined
      ? [...this.#reconcileQueues.values()]
      : [this.#reconcileQueues.get(String(sessionId))].filter((task) => task !== undefined);
    await Promise.allSettled(pending);
    await this.settleAbandoned(sessionId);
  }

  /**
   * Forget this session's cached high water because a new writer epoch began.
   *
   * The next capture re-reads the journal, which is what lets a process that
   * lost and regained ownership follow another process's allocations. Called
   * from the agent factory's setup hook: at that point this process holds the
   * session's write lease and no capture can have run for it yet.
   *
   * @param {string} sessionId
   */
  beginOwner(sessionId) {
    this.#sequenceRoots.delete(sessionId);
  }

  /** @param {string} sessionId */
  sessionDir(sessionId) {
    return join(this.rootDir, encodeURIComponent(sessionId));
  }

  /** @param {string} sessionId */
  journalPath(sessionId) {
    return join(this.sessionDir(sessionId), 'journal.jsonl');
  }

  /** @param {string} sessionId */
  objectsDir(sessionId) {
    return join(this.sessionDir(sessionId), 'objects');
  }

  /** @param {string} sessionId */
  rescueDir(sessionId) {
    return join(this.sessionDir(sessionId), 'rescue');
  }

  /**
   * Snapshot one file before the tool mutates it.
   *
   * Never throws: a rewind must not break the agent's turn. A capture that could
   * not be taken returns `ok: true` with a `skipped` reason, so `commit` can turn
   * it into a durable `skip` line when the tool succeeds — including failures
   * **after** the bytes were read (object store, parent identity), which used to
   * be a bare stderr line and let a rewind report "no files changed" (BF-01).
   * If neither durable record can be created, `ok: false` blocks dispatch.
   *
   * When `remoteHost` is set, local `node:fs` is never consulted: the path is
   * staged directly as a durable `skip` so a later rewind reports it as
   * unrecoverable rather than mutating or deleting a local file of the same name.
   *
   * @param {{sessionId: string, anchorSeq: number, callId: string, path: string, pendingKey?: string, remoteHost?: string}} input
   * @returns {Promise<{ok: true, skipped?: string} | {ok: false, error: string}>}
   */
  async capture(input) {
    const key = pendingKeyOf(input);
    if (typeof input.remoteHost === 'string' && input.remoteHost !== '') {
      const displayPath = `[${input.remoteHost}] ${input.path}`;
      return this.#observe(input.sessionId, displayPath, async () =>
        this.#recordSkippedCapture(
          key,
          { ...input, path: displayPath },
          `remote execution host (${input.remoteHost}) is not restored locally`,
        ));
    }
    try {
      // Serialised per path, and the number is allocated *after* the bytes were
      // read: two captures of one path must rank the state each actually
      // observed. Allocating before the read let a delayed read carry an early
      // number, so `planRestore` picked a pre-image that was newer than the one
      // it claimed to restore (BF-02).
      return await this.#observe(input.sessionId, input.path, async (observation) => {
        // A capture that fails once the bytes were read still has to leave a
        // trace: the tool is going to run anyway. The order allocated before the
        // failure travels with the skip so the ranking stays honest, and the
        // bytes' hash (when they were read) becomes the "did the write land"
        // evidence `commit` uses for an `isError` result (BF-02).
        let captureSeq;
        let fingerprint;
        try {
          let info;
          try {
            info = await stat(input.path, { bigint: true });
          } catch (error) {
            if (error?.code === 'ENOENT') {
              // The tool is about to create the file: the rewind deletes it. The
              // parent identity is recorded too, so the delete cannot be
              // redirected through an ancestor symlink.
              fingerprint = { exists: false };
              captureSeq = await this.#nextCaptureSequence(input.sessionId);
              return await this.#stageCapture(key, {
                ownerSessionId: input.sessionId,
                overlapAnchor: observation.overlapAnchor,
                anchorSeq: input.anchorSeq,
                captureSeq,
                callId: input.callId,
                path: input.path,
                backup: null,
                mode: null,
                ...(await this.#captureIdentity(input.path)),
              });
            }
            return await this.#recordSkippedCapture(key, input, `stat failed: ${errorMessage(error)}`);
          }
          fingerprint = fingerprintOf(info);
          if (!info.isFile()) {
            return await this.#recordSkippedCapture(key, input, 'not-a-regular-file', undefined, fingerprint);
          }
          if (info.size > this.maxFileBytes) {
            return await this.#recordSkippedCapture(
              key,
              input,
              `larger than ${this.maxFileBytes} bytes`,
              undefined,
              fingerprint,
            );
          }
          let bytes;
          try {
            bytes = await readFile(input.path);
          } catch (error) {
            return await this.#recordSkippedCapture(key, input, `read failed: ${errorMessage(error)}`, undefined, fingerprint);
          }
          const backup = objectKey(bytes);
          fingerprint = { ...fingerprint, contentHash: backup };
          captureSeq = await this.#nextCaptureSequence(input.sessionId);
          await this.#storeObject(input.sessionId, bytes, backup);
          return await this.#stageCapture(key, {
            ownerSessionId: input.sessionId,
            overlapAnchor: observation.overlapAnchor,
            anchorSeq: input.anchorSeq,
            captureSeq,
            callId: input.callId,
            path: input.path,
            backup,
            fingerprint,
            size: bytes.length,
            mode: fingerprint.mode & 0o777,
            ...(await this.#captureIdentity(input.path)),
          });
        } catch (error) {
          // The read may have succeeded before the object store or the identity
          // check failed. Record the skip here (inside the per-path chain) so the
          // capture order stays honest even when the journal queue is what failed.
          return await this.#recordSkippedCapture(
            key,
            input,
            `capture failed: ${errorMessage(error)}`,
            captureSeq,
            fingerprint,
          );
        }
      });
    } catch (error) {
      this.pending.delete(key);
      return { ok: false, error: errorMessage(error) };
    }
  }

  /**
   * Remember a capture that could not be taken, so a later rewind can say so.
   *
   * The tool may still succeed and change the file; without a line in the
   * journal the rewind would plan nothing for that path and report a clean
   * success while the file stays modified (BF-03). `commit` turns this pending
   * entry into a `skip` line only when the tool actually succeeded (or provably
   * changed the file despite reporting an error).
   *
   * A capture order is optional: when even allocating one fails (the journal
   * could not be read), the entry is still kept and `commit` writes a line
   * without it. `planRestore` cannot rank a `skip` line without a number, so it
   * treats it as the earliest post-target capture — the loud direction, since
   * restoring a later pre-image over an uncaptured change would be wrong.
   *
   * @param {string} key
   * @param {{sessionId: string, anchorSeq: number, callId: string, path: string}} input
   * @param {string} reason
   * @param {number} [captureSeq] - an order already allocated by the failed attempt.
   * @param {{exists: boolean, size?: number, mtimeMs?: number, ino?: number, mode?: number, contentHash?: string}} [fingerprint]
   * @returns {Promise<{ok: true, skipped: string} | {ok: false, error: string}>}
   */
  async #recordSkippedCapture(key, input, reason, captureSeq, fingerprint) {
    let sequence = captureSeq;
    if (sequence === undefined) {
      try {
        sequence = await this.#nextCaptureSequence(input.sessionId);
      } catch (error) {
        this.warn(
          `could not allocate a capture order for the skipped snapshot of ${input.path}: ${errorMessage(error)}`,
        );
        sequence = undefined;
      }
    }
    return this.#stageCapture(key, {
      ownerSessionId: input.sessionId,
      anchorSeq: input.anchorSeq,
      ...(sequence === undefined ? {} : { captureSeq: sequence }),
      callId: input.callId,
      path: input.path,
      skip: reason,
      ...(typeof input.remoteHost === 'string' && input.remoteHost !== '' ? { remoteHost: input.remoteHost } : {}),
      ...(fingerprint === undefined ? {} : { fingerprint }),
    });
  }

  #intentPath(sessionId, intentId) {
    return join(this.sessionDir(sessionId), `pending-${intentId}.json`);
  }

  async #stageCapture(key, pending) {
    const { ownerSessionId, path, anchorSeq, captureSeq, callId, backup, remoteHost } = pending;
    const intentId = randomUUID();
    const record = {
      intentId,
      path,
      ...(typeof remoteHost === 'string' && remoteHost !== '' ? { remoteHost } : {}),
      anchorSeq,
      captureSeq,
      callId,
      backup,
      origin: 'tool',
    };
    return this.#enqueue(ownerSessionId, async () => {
      try {
        await mkdir(this.sessionDir(ownerSessionId), { recursive: true });
        await this.#replaceIndex(this.#intentPath(ownerSessionId, intentId), Buffer.from(JSON.stringify(record)));
      } catch (error) {
        const reason = `could not persist pending snapshot for ${path}: ${errorMessage(error)}`;
        this.warn(reason);
        try {
          const ledger = await this.#readFailures(ownerSessionId);
          ledger.set(intentId, { ...record, unresolved: true, reason });
          await this.#saveFailures(ownerSessionId, ledger);
          pending.ledgerIntent = true;
        } catch (failure) {
          return { ok: false, error: `${reason}; failure ledger unavailable: ${errorMessage(failure)}` };
        }
      }
      pending.intentId = intentId;
      const active = this.#activeCaptures.get(path) ?? new Set();
      active.add(pending);
      this.#activeCaptures.set(path, active);
      pending.overlapAnchor = this.#observations.get(path)?.overlapAnchor;
      this.pending.set(key, pending);
      return pending.skip === undefined ? { ok: true } : { ok: true, skipped: pending.skip };
    });
  }

  #retireCapture(pending) {
    const active = this.#activeCaptures.get(pending.path);
    active?.delete(pending);
    if (active?.size === 0) this.#activeCaptures.delete(pending.path);
  }

  async #finishCapture(pending, retries = 0) {
    if (!pending?.intentId) return;
    this.#retireCapture(pending);
    try {
      if (pending.ledgerIntent) {
        const ledger = await this.#readFailures(pending.ownerSessionId);
        if (ledger.get(pending.intentId)?.unresolved) {
          ledger.delete(pending.intentId);
          await this.#saveFailures(pending.ownerSessionId, ledger);
        }
      } else {
        await unlink(this.#intentPath(pending.ownerSessionId, pending.intentId));
      }
    } catch (error) {
      if (!pending.ledgerIntent && error?.code === 'ENOENT') return;
      if (retries > 0) return this.#finishCapture(pending, retries - 1);
      this.warn(`could not clear pending snapshot for ${pending.path}: ${errorMessage(error)}`);
    }
  }

  async #restoreEvidence(sessionId, entries, beforeRewrite = false) {
    const failures = await this.#readFailures(sessionId);
    const names = await readdir(this.sessionDir(sessionId)).catch((error) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    const intents = names.filter(name => name.startsWith('pending-') && name.endsWith('.json'));
    if (!intents.length && !failures.size) return failures;
    const journaled = new Map();
    for (const entry of entries) {
      if (entry.intentId && entry.origin !== 'boundary') journaled.set(entry.intentId, entry);
    }
    const isJournaled = record => {
      const entry = journaled.get(record.intentId);
      return entry && entry.path === record.path && entry.anchorSeq === record.anchorSeq;
    };
    let ledgerChanged = false;
    for (const [key, failure] of failures) {
      if (failure.unresolved && isJournaled(failure)) {
        failures.delete(key);
        ledgerChanged = true;
      }
    }
    if (beforeRewrite && ledgerChanged) await this.#saveFailures(sessionId, failures);
    for (const name of intents) {
      const marker = join(this.sessionDir(sessionId), name);
      const record = JSON.parse(await readFile(marker, 'utf8'));
      const isRemotePending = typeof record?.remoteHost === 'string' && record.remoteHost !== '';
      if (typeof record?.intentId !== 'string' || name !== `pending-${record.intentId}.json`
        || typeof record.path !== 'string' || (!isAbsolute(record.path) && !isRemotePending) || record.origin !== 'tool'
        || !Number.isSafeInteger(record.anchorSeq) || record.anchorSeq < 0
        || (record.captureSeq !== undefined && (!Number.isSafeInteger(record.captureSeq) || record.captureSeq < 1))
        || (record.backup != null && !/^[0-9a-f]{64}$/.test(record.backup))) {
        throw new Error(`invalid pending snapshot: ${name}`);
      }
      if (isJournaled(record)) {
        if (beforeRewrite) await unlink(marker);
        continue;
      }
      const failure = failures.get(record.intentId);
      if (failure && !failure.unresolved && failure.path === record.path && failure.anchorSeq === record.anchorSeq) continue;
      failures.set(record.intentId, { ...record, unresolved: true, reason: '文件写入尚未确认结算，已保留快照并跳过恢复' });
    }
    return failures;
  }

  /**
   * The canonical identity of the deepest directory that exists above `path`.
   *
   * `path` itself may not exist yet (a creation), so the nearest existing
   * ancestor is recorded. `dirPath` is the lexical path at capture time and
   * `dirReal` its resolved canonical path; re-running this at restore and
   * comparing both detects an ancestor that was moved or replaced by a symlink.
   * Two different lexical paths can resolve to the same directory, which is why
   * both halves are recorded.
   *
   * @param {string} path
   * @returns {Promise<{dirPath: string, dirReal: string, dirId: string} | undefined>}
   */
  async #captureIdentity(path) {
    let dir = dirname(path);
    for (;;) {
      try {
        const real = await realpath(dir);
        const info = await stat(dir, { bigint: true });
        if (!info.isDirectory()) throw new Error(`cannot identify parent directory ${dir}`);
        const dirId = identityOf(info, '父目录');
        return { dirPath: dir, dirReal: real, dirId };
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
      }
    }
  }

  /**
   * Whether the path's directory identity no longer matches the captured one.
   *
   * The recorded anchor is the deepest directory that existed at capture time.
   * It must still resolve to the same canonical path (`realpath(anchor) ===
   * dirReal`), and no component that was created below it since then may be a
   * symlink: the normal case is directories the tool created laying out a new
   * file, which are real directories. A parent that was moved and replaced by a
   * symlink fails the canonical comparison; a symlink inserted halfway down
   * fails the component walk.
   *
   * Legacy lines carry no identity and return `false` (the leaf `lstat` check
   * is all they support). A failure to resolve the identity counts as a
   * mismatch: the restore cannot prove it would write the object it captured.
   *
   * @param {{path: string, dirPath?: string, dirReal?: string, dirId?: string}} action
   * @returns {Promise<boolean>}
   */
  async #pathIdentityChanged(action) {
    if (action.dirPath === undefined || action.dirReal === undefined) return false;
    try {
      const real = await realpath(action.dirPath);
      if (real !== action.dirReal) {
        this.warn(
          `file restore skipped: the parent directory of ${action.path} was moved or replaced since the file was captured`,
        );
        return true;
      }
      const info = await stat(action.dirPath, { bigint: true });
      const dirId = identityOf(info, '父目录');
      if (!info.isDirectory() || (action.dirId !== undefined && dirId !== action.dirId)) {
        this.warn(`file restore skipped: cannot confirm the captured parent of ${action.path}`);
        return true;
      }
      const parent = dirname(action.path);
      const below = relative(action.dirPath, parent);
      if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) return true;
      if (below !== '' && below !== '.') {
        let cursor = action.dirPath;
        for (const part of below.split(sep)) {
          if (part === '') continue;
          cursor = join(cursor, part);
          let entry;
          try {
            entry = await lstat(cursor);
          } catch (error) {
            if (error?.code === 'ENOENT') break; // the tool may create it later; mkdir does the rest
            throw error;
          }
          if (!entry.isDirectory() || entry.isSymbolicLink()) {
            this.warn(
              `file restore skipped: a component below the captured parent of ${action.path} is not a real directory`,
            );
            return true;
          }
        }
      }
    } catch (error) {
      if (error instanceof FileIdentityError) throw error;
      this.warn(`file restore skipped: cannot verify the parent directory of ${action.path}: ${errorMessage(error)}`);
      return true;
    }
    return false;
  }

  /**
   * Turn a tool call's pending snapshot into a durable journal line.
   *
   * A successful tool commits unconditionally. A failed one commits only when
   * the file provably changed: DSH can report a completed atomic write as
   * ABORTED (the caller's cancellation is applied after the body finished), and
   * that pre-image is the only retry material a later rewind has (BF-02).
   *
   * A failure to *write* the line is logged and folded into the in-memory
   * ledger, so a rewind still reports the path as unrecoverable instead of "no
   * files changed" (BF-01).
   *
   * @param {{sessionId: string, callId: string, pendingKey?: string}} input
   * @param {{isError?: boolean}} [result]
   * @returns {Promise<void>}
   */
  async commit(input, result) {
    const key = pendingKeyOf(input);
    const pending = this.pending.get(key);
    this.pending.delete(key);
    if (pending === undefined) return;
    if (result?.isError === true) {
      let changed;
      try {
        changed = await this.#pendingChanged(pending);
      } catch (error) {
        // Cannot prove the file is unchanged: keep the pre-image rather than
        // losing the only copy of what it held before the call.
        this.warn(`could not verify whether ${String(pending.path ?? '')} changed: ${errorMessage(error)}`);
        changed = true;
      }
      if (!changed) return this.#enqueue(input.sessionId, () => this.#finishCapture(pending, 2));
    }
    if (pending.skip !== undefined) {
      // The tool still succeeded (or provably wrote), so the file may have
      // changed. Keep the reason in the durable journal: a later rewind has to
      // be able to report that it cannot restore this path (BF-03), and an
      // in-memory log line would be gone by then.
      this.warn(`file snapshot skipped for ${String(pending.path ?? '')}: ${pending.skip}`);
    }
    await this.#appendJournalLine(input.sessionId, pending);
  }

  /**
   * Append one pending snapshot as a durable journal line.
   *
   * Serialised on the journal queue, and version-marked like every other line
   * this build writes — also when it is a `skip`, whose capture order is
   * comparable with this build's numbers.
   *
   * @param {string} sessionId
   * @param {object} pending
   * @returns {Promise<void>}
   */
  async #appendJournalLine(sessionId, pending) {
    const observation = this.#observations.get(pending.path);
    if (pending.origin !== 'boundary') {
      this.#retireCapture(pending);
      if (observation?.sessionId === sessionId) {
        observation.overlapAnchor = Math.min(observation.overlapAnchor ?? Infinity, pending.anchorSeq);
      }
      for (const other of this.#activeCaptures.get(pending.path) ?? []) {
        if (other.ownerSessionId === sessionId && other.anchorSeq !== pending.anchorSeq) other.overlappingWrite = true;
      }
    }
    await this.#enqueue(sessionId, async () => {
      const entry = { ...pending, captureOrderVersion: CAPTURE_ORDER_VERSION };
      if (entry.origin !== 'boundary') entry.commitThrough = this.#captureSequence;
      try {
        await mkdir(this.sessionDir(sessionId), { recursive: true });
        const journal = this.journalPath(sessionId);
        const separator = await journalSeparator(journal);
        await appendFile(journal, separator + journalLine(entry), { encoding: 'utf8', flush: true });
      } catch (error) {
        if (entry.origin === 'boundary') throw error;
        this.warn(`could not record a file snapshot for ${sessionId}: ${errorMessage(error)}`);
        const saved = await this.#noteUnrecorded(sessionId, entry, `snapshot not recorded: ${errorMessage(error)}`);
        if (!saved || pending.ledgerIntent) return;
      }
      await this.#finishCapture(pending);
    });
  }

  /**
   * Whether the file this pending snapshot describes actually changed.
   *
   * `commit` used to drop every pending entry when the tool reported an error, on
   * the assumption that "a failed write did not change the file". DSH's editing
   * tools publish atomically and only then let the caller's cancellation rewrite
   * the completed body to ABORTED, so the rename can be on disk while the result
   * says `isError` (BF-02). Equal bytes may also follow a replacement or an
   * overlapping edit that restored the captured content.
   *
   * A capture that failed has no backup to compare against. When it got as far as
   * reading the bytes their hash was kept for this check; when it did not, the
   * recorded stat fingerprint is the best available evidence, and an inconclusive
   * answer keeps the record (loud beats silent).
   *
   * **Cost (R1).** Comparing content needs the bytes, so this reads the file *as
   * it is now* — not the captured pre-image, whose size `capture` capped at
   * `maxFileBytes`. The tool may have replaced a small file with a huge one (that
   * is exactly the isError-after-rename shape this method exists for), so an
   * unconditional read would let one cancelled write block the whole bridge
   * process on a multi-hundred-MB read + hash. A different byte length already
   * proves the content changed, so the full read only happens when the lengths
   * match — i.e. it is bounded by the captured size. A size *cap* instead would
   * have to answer "cannot prove unchanged" as changed and journal a phantom line
   * for a file that never changed; the length comparison keeps the answer exact.
   *
   * @param {object} pending
   * @returns {Promise<boolean>}
   */
  async #pendingChanged(pending) {
    if (pending.overlappingWrite || (pending.overlapAnchor !== undefined && pending.overlapAnchor !== pending.anchorSeq)) return true;
    if (pending.backup === null) {
      // Captured as absent: it changed iff the file exists now.
      try {
        await lstat(pending.path);
        return true;
      } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
    }
    const before = pending.fingerprint;
    if (!before) return true;
    const matches = observed => observed.exists && identityOf(before, '捕获文件') === identityOf(observed, '当前文件')
      && sameRevision(before, observed) && before.mode === observed.mode;
    const current = await this.#statFingerprint(pending.path);
    if (!current.exists || !before.exists) return current.exists !== before.exists;
    if (current.size !== before.size) return true;
    if (before.contentHash !== undefined) {
      const bytes = await readFile(pending.path);
      if (objectKey(bytes) !== before.contentHash) return true;
      if (!matches(await this.#statFingerprint(pending.path))) return true;
    }
    return pending.overlappingWrite === true || !matches(current);
  }

  /**
   * The current stat fingerprint of `path`, or `{exists:false}` when it is gone.
   *
   * @param {string} path
   * @returns {Promise<{exists: boolean, size?: number, mtimeMs?: number, ino?: number, mode?: number}>}
   */
  async #statFingerprint(path) {
    try {
      return fingerprintOf(await stat(path, { bigint: true }));
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false };
      throw error;
    }
  }

  #failurePath(sessionId) {
    return join(this.sessionDir(sessionId), 'unrecorded.json');
  }

  async #readFailures(sessionId) {
    const text = await readFile(this.#failurePath(sessionId), 'utf8').catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
    const failures = new Map();
    if (text !== undefined) {
      const records = JSON.parse(text);
      if (!Array.isArray(records)) throw new Error('invalid file snapshot failure ledger');
      for (const record of records) {
        if (typeof record?.path !== 'string' || !isAbsolute(record.path)
          || !Number.isSafeInteger(record.anchorSeq) || record.anchorSeq < 0
          || !['tool', 'boundary'].includes(record.origin) || typeof record.reason !== 'string'
          || (record.intentId !== undefined && (typeof record.intentId !== 'string' || !record.intentId))
          || (record.unresolved !== undefined && (record.unresolved !== true || !record.intentId || record.origin !== 'tool'))
          || (record.captureSeq !== undefined && (!Number.isSafeInteger(record.captureSeq) || record.captureSeq < 1))
          || (record.commitThrough !== undefined && (!Number.isSafeInteger(record.commitThrough) || record.commitThrough < 0))) {
          throw new Error('invalid file snapshot failure record');
        }
        failures.set(this.#failureKey(record), record);
      }
    }
    for (const [key, entry] of this.#unrecorded.get(sessionId) ?? []) failures.set(key, entry);
    return failures;
  }

  #failureKey(entry) {
    return entry.intentId ?? `${entry.anchorSeq}:${entry.origin}:${entry.captureSeq ?? ''}:${entry.backup ?? ''}:${entry.path}`;
  }

  async #saveFailures(sessionId, failures) {
    const records = [...failures.values()];
    const unresolved = records.filter(record => record.unresolved);
    const settled = records.filter(record => !record.unresolved).slice(-MAX_UNRECORDED);
    await this.#replaceIndex(this.#failurePath(sessionId), Buffer.from(JSON.stringify([...unresolved, ...settled])));
  }

  async #noteUnrecorded(sessionId, entry, reason) {
    let failures = this.#unrecorded.get(sessionId);
    if (failures === undefined) {
      failures = new Map();
      if (this.#unrecorded.size >= SEQUENCE_ROOTS_MAX) {
        this.#unrecorded.delete(this.#unrecorded.keys().next().value);
      }
      this.#unrecorded.set(sessionId, failures);
    }
    const { path, anchorSeq, backup, captureSeq, callId, commitThrough, intentId, origin = 'tool' } = entry;
    const record = { path, anchorSeq, reason, backup, captureSeq, commitThrough, callId, intentId, origin };
    failures.set(this.#failureKey(record), record);
    if (failures.size > MAX_UNRECORDED) failures.delete(failures.keys().next().value);
    try {
      const all = await this.#readFailures(sessionId);
      await this.#saveFailures(sessionId, all);
      return true;
    } catch (error) {
      this.warn(`could not persist snapshot failure details for ${path}: ${errorMessage(error)}`);
      return false;
    }
  }

  /**
   * Park a closing session's pending snapshots for a last change check.
   *
   * A close clears the bridge's tables before disposing the agent, so a tracked
   * edit still in flight loses its owner entry and its `tools/post-execute`
   * commit never journals anything. But DSH's editing tools publish atomically:
   * the rename may already be on disk, and dropping the entry unconditionally is
   * what loses the pre-image (BF-02). The entries are parked here and settled by
   * {@link settleAbandoned} **after** the dispose, so a write that lands while
   * the agent is being torn down is still seen.
   *
   * @param {string} sessionId - the executing session whose entries are closing.
   */
  abandonSession(sessionId) {
    const prefix = `${sessionId}:`;
    for (const [key, pending] of [...this.pending]) {
      if (!key.startsWith(prefix)) continue;
      this.pending.delete(key);
      this.#abandoned.set(key, { sessionId, pending });
    }
  }

  /**
   * Settle every parked closing snapshot: journal the ones whose file changed.
   *
   * Awaited from the session teardown (so a reopen cannot plan before these lines
   * land) and from {@link settle} (so a plan never races one).
   *
   * The parked map can look empty to a second caller because the first one has
   * already claimed the entries and is awaiting their change checks / journal
   * appends. Those claims are tracked in {@link #settling} and awaited here too:
   * removing the entry before its await (which is what keeps two callers from
   * settling it twice) must not make a concurrent planner think there is nothing
   * left to wait for (R4).
   *
   * @returns {Promise<void>}
   */
  async settleAbandoned(ownerId) {
    for (;;) {
      const claims = new Set();
      for (const claim of this.#settling.values()) {
        if (ownerId === undefined || claim.owner === ownerId) claims.add(claim.task);
      }
      for (const [key, entry] of [...this.#abandoned]) {
        const owner = entry.pending.ownerSessionId ?? entry.sessionId;
        if (ownerId !== undefined && owner !== ownerId) continue;
        const active = this.#settling.get(key);
        if (active !== undefined) {
          claims.add(active.task);
          continue;
        }
        const task = this.#settleOneAbandoned(key, entry);
        claims.add(task);
        this.#settling.set(key, { owner, task, pending: entry.pending });
        task.then(
          () => this.#forgetSettling(key, task),
          () => this.#forgetSettling(key, task),
        );
      }
      if (claims.size === 0) return;
      await Promise.allSettled(claims);
      // Loop again: an entry may have been parked while the claims above ran.
    }
  }

  /**
   * Drop one finished claim from {@link #settling}.
   *
   * Identity-guarded: a later close of the same key (a reused call id) may have
   * registered its own task by the time this one finishes.
   *
   * @param {string} key
   * @param {Promise<void>} task
   */
  #forgetSettling(key, task) {
    if (this.#settling.get(key)?.task === task) this.#settling.delete(key);
  }

  /**
   * Journal one parked snapshot when its file provably changed, then forget it.
   *
   * @param {string} key
   * @param {{sessionId: string, pending: object}} entry
   * @returns {Promise<void>}
   */
  async #settleOneAbandoned(key, entry) {
    this.#abandoned.delete(key);
    const { sessionId, pending } = entry;
    const owner = typeof pending.ownerSessionId === 'string' ? pending.ownerSessionId : sessionId;
    let changed;
    try {
      changed = await this.#pendingChanged(pending);
    } catch (error) {
      this.warn(
        `could not verify whether ${String(pending.path ?? '')} changed before its session closed: ${errorMessage(error)}`,
      );
      changed = true;
    }
    if (!changed) return this.#enqueue(owner, () => this.#finishCapture(pending, 2));
    await this.#appendJournalLine(owner, pending);
  }

  /**
   * Drop a pending snapshot (tool failed, was cancelled, or never committed).
   *
   * Only for a caller that has proven the file did not change; a close must use
   * {@link abandonSession} instead, because it cannot prove that (BF-02).
   *
   * @param {{sessionId: string, callId: string, pendingKey?: string}} input
   */
  discard(input) {
    const key = pendingKeyOf(input);
    const pending = this.pending.get(key);
    this.pending.delete(key);
    if (pending) void this.#enqueue(pending.ownerSessionId, () => this.#finishCapture(pending, 2));
    return pending;
  }

  /**
   * Read one session's journal, skipping (and reporting) unusable lines.
   *
   * The journal is local state, but a rewind writes and deletes every path it
   * names, so a line is only accepted when it is an absolute path and carries
   * either a content hash (or an explicit `null` for "did not exist") or a
   * `skip` reason recorded when no backup could be taken. Anything else — a
   * relative path, a traversal-prone `backup`, a truncated tail — is skipped and
   * counted, never acted on.
   *
   * @param {string} sessionId
   * @returns {Promise<{entries: Array<{anchorSeq: number, captureSeq?: number, captureOrderVersion?: number, callId?: string, origin?: string, path: string, backup?: string | null, mode?: number | null, size?: number, skip?: string, dirPath?: string, dirReal?: string, dirId?: string}>, skippedLines: number}>}
   */
  async readJournal(sessionId) {
    let text;
    try {
      text = await readFile(this.journalPath(sessionId), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { entries: [], skippedLines: 0 };
      throw error;
    }
    const entries = [];
    let skippedLines = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        skippedLines += 1; // a truncated tail must not invalidate earlier snapshots
        continue;
      }
      const backupValid = parsed?.backup === null
        || (typeof parsed?.backup === 'string' && /^[0-9a-f]{64}$/.test(parsed.backup));
      const skipValid = typeof parsed?.skip === 'string' && parsed.skip !== '';
      // Exactly one of the two: a line is either a backup to restore or a
      // recorded reason it could not be taken. A made-up shape is skipped, not
      // guessed at.
      const kindValid = backupValid !== skipValid;
      const hasDirPath = parsed?.dirPath !== undefined;
      const hasDirReal = parsed?.dirReal !== undefined;
      const dirValid = hasDirPath === hasDirReal
        && (parsed?.dirId === undefined || (hasDirPath && typeof parsed.dirId === 'string' && /^\d+:\d+$/.test(parsed.dirId)))
        && (!hasDirPath
          || (typeof parsed.dirPath === 'string' && isAbsolute(parsed.dirPath)
            && typeof parsed.dirReal === 'string' && isAbsolute(parsed.dirReal)));
      // The captured byte length is optional (lines written before it existed
      // have none), but a malformed one is a corrupt line, not a guess.
      const sizeValid = parsed?.size === undefined
        || (Number.isSafeInteger(parsed.size) && parsed.size >= 0);
      const isRemoteSkip = skipValid && typeof parsed?.remoteHost === 'string' && parsed.remoteHost !== '';
      if (typeof parsed?.anchorSeq !== 'number'
        || !Number.isSafeInteger(parsed.anchorSeq) || parsed.anchorSeq < 0
        || typeof parsed?.path !== 'string'
        || (!isAbsolute(parsed.path) && !isRemoteSkip)
        || !kindValid
        || !dirValid
        || !sizeValid
        || (parsed.overlapAnchor !== undefined
          && (!Number.isSafeInteger(parsed.overlapAnchor) || parsed.overlapAnchor < 0))
        || (parsed.commitThrough !== undefined
          && (!Number.isSafeInteger(parsed.commitThrough) || parsed.commitThrough < 0))
        || (parsed.captureSeq !== undefined
          && (!Number.isSafeInteger(parsed.captureSeq) || parsed.captureSeq <= 0))) {
        skippedLines += 1;
        continue;
      }
      entries.push({
        anchorSeq: parsed.anchorSeq,
        ...(typeof parsed.intentId === 'string' ? { intentId: parsed.intentId } : {}),
        captureSeq: typeof parsed.captureSeq === 'number' ? parsed.captureSeq : undefined,
        ...(parsed.commitThrough === undefined ? {} : { commitThrough: parsed.commitThrough }),
        ...(parsed.overlapAnchor === undefined ? {} : { overlapAnchor: parsed.overlapAnchor }),
        captureOrderVersion: parsed.captureOrderVersion === CAPTURE_ORDER_VERSION
          ? CAPTURE_ORDER_VERSION
          : undefined,
        callId: typeof parsed.callId === 'string' ? parsed.callId : undefined,
        // Optional provenance marker; unknown values are ignored, but a string
        // is preserved so prune/trim rewrites and tests can see it.
        origin: typeof parsed.origin === 'string' ? parsed.origin : undefined,
        path: parsed.path,
        ...(isRemoteSkip ? { remoteHost: parsed.remoteHost } : {}),
        ...(skipValid
          ? { skip: parsed.skip }
          : {
              backup: parsed.backup,
              mode: typeof parsed.mode === 'number' ? parsed.mode : null,
              ...(typeof parsed.size === 'number' ? { size: parsed.size } : {}),
            }),
        ...(hasDirPath ? { dirPath: parsed.dirPath, dirReal: parsed.dirReal } : {}),
        ...(parsed.dirId === undefined ? {} : { dirId: parsed.dirId }),
      });
    }
    return { entries, skippedLines };
  }

  /**
   * Every distinct path this session's journal has ever recorded.
   *
   * The boundary re-check only re-scans files a tracked editing tool (or an
   * earlier boundary) has already journaled — that is the whole difference from
   * a tree snapshot: a file no editing tool ever touched stays out of scope. A
   * path first seen through a `skip` line is included too, because a rewind may
   * still have to report that path as unrecoverable.
   *
   * @param {string} sessionId
   * @returns {Promise<Set<string>>}
   */
  async trackedPaths(sessionId) {
    const { entries } = await this.readJournal(sessionId);
    return new Set(entries.map((entry) => entry.path));
  }

  /**
   * Re-check every tracked file against the disk at one human message boundary.
   *
   * Purpose: a tracked file may be changed by bash or another external process
   * between two editing-tool calls. Those changes are invisible to the
   * write-ahead journal, so a later rewind would restore the tool's pre-image
   * over them. At a `user/message` boundary the current bytes are compared with
   * the newest journal record for each tracked path; when they differ, a
   * boundary snapshot is recorded with the *current* content as its pre-image,
   * anchored to that message. Rewinding to that message then keeps the external
   * change; rewinding to an earlier message still restores the tool's own
   * pre-image as before.
   *
   * A path whose current state cannot be snapshotted (non-regular file, over
   * the size cap, read or write failure) gets a `skip` boundary line, which
   * `planRestore` reports as `unrecoverable` — never a silent success.
   *
   * Never throws: a failure to re-check is written to stderr and counted, so a
   * boundary scan can never break the arriving turn.
   *
   * @param {string} sessionId
   * @param {number} anchorSeq - the human message seq this boundary belongs to.
   * @returns {Promise<{tracked: number, recorded: number, unchanged: number, skipped: number, failed: number}>}
   */
  async reconcileTracked(sessionId, anchorSeq) {
    const stats = { tracked: 0, recorded: 0, unchanged: 0, skipped: 0, failed: 0 };
    if (typeof anchorSeq !== 'number' || !Number.isSafeInteger(anchorSeq) || anchorSeq < 0) {
      this.warn(`boundary re-check skipped for ${sessionId}: invalid anchor ${String(anchorSeq)}`);
      stats.failed = 1;
      return stats;
    }
    try {
      return await this.#serialize(this.#reconcileQueues, sessionId, async () => {
        // See every journal line already submitted by a settled tool before
        // deciding what the newest record for each path is.
        await this.#writeQueues.get(sessionId);
        const { entries, skippedLines } = await this.readJournal(sessionId);
        if (skippedLines > 0) {
          this.warn(`boundary re-check skipped ${skippedLines} damaged journal line(s) for ${sessionId}`);
        }
        /** @type {Map<string, object>} path -> newest journal record */
        const latestByPath = new Map();
        for (const entry of entries) {
          if (isNewerJournalRecord(entry, latestByPath.get(entry.path))) {
            latestByPath.set(entry.path, entry);
          }
        }
        stats.tracked = latestByPath.size;
        for (const [path, latest] of latestByPath) {
          try {
            // Same per-path lock the tool capture uses: the comparison/read and
            // the record must not interleave with a capture of this path.
            const outcome = await this.#observe(
              sessionId,
              path,
              async () => this.#reconcileOnePath(sessionId, anchorSeq, path, latest),
            );
            if (outcome === 'recorded') {
              stats.recorded += 1;
            } else if (outcome === 'skip-recorded') {
              stats.recorded += 1;
              stats.skipped += 1;
            } else {
              stats.unchanged += 1;
            }
          } catch (error) {
            stats.failed += 1;
            this.warn(`boundary re-check failed for ${path}: ${errorMessage(error)}`);
          }
        }
        return stats;
      });
    } catch (error) {
      this.warn(`boundary re-check failed for ${sessionId}: ${errorMessage(error)}`);
      stats.failed += 1;
      return stats;
    }
  }

  /**
   * Compare one tracked path with its newest journal record and record the
   * difference as a boundary snapshot.
   *
   * The path is examined with `lstat`: a symlink or any other non-regular file
   * is reported as a `skip` and its target is never read into the object store.
   *
   * `latest` is the newest record as of the journal read this re-check started
   * from. Compatibility: journal lines written before capture ordering existed
   * carry no `captureSeq`/`captureOrderVersion` (and no stat fingerprint), so
   * they are compared by their recorded content hash exactly like current
   * lines — the hash is the content fingerprint.
   *
   * @param {string} sessionId
   * @param {number} anchorSeq
   * @param {string} path
   * @param {{backup?: string | null, skip?: string}} [latest]
   * @returns {Promise<'recorded' | 'skip-recorded' | 'unchanged'>}
   */
  async #reconcileOnePath(sessionId, anchorSeq, path, latest) {
    let info;
    try {
      // `lstat`, not `stat`: a tracked path replaced by a symlink must be
      // reported as not-a-regular-file and never read through to its target —
      // the rewind refuses to restore a symlink, so snapshotting target bytes
      // would only put unrelated content into `objects/`.
      info = await lstat(path);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return this.#recordBoundarySkip(sessionId, anchorSeq, path, `stat failed: ${errorMessage(error)}`, latest);
      }
      // The file is gone. "Gone then and gone now" is not a change; a file that
      // had content (or was only ever a skip) was deleted externally.
      if (latest?.skip === undefined && latest?.backup === null) return 'unchanged';
      return await this.#recordBoundary(sessionId, anchorSeq, path, null);
    }
    if (!info.isFile()) {
      return await this.#recordBoundarySkip(sessionId, anchorSeq, path, 'not-a-regular-file', latest);
    }
    if (info.size > this.maxFileBytes) {
      return await this.#recordBoundarySkip(
        sessionId,
        anchorSeq,
        path,
        `larger than ${this.maxFileBytes} bytes`,
        latest,
      );
    }
    let bytes;
    try {
      bytes = await readFile(path, BOUNDARY_READ_FLAGS === undefined ? undefined : { flag: BOUNDARY_READ_FLAGS });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (latest?.skip === undefined && latest?.backup === null) return 'unchanged';
        return await this.#recordBoundary(sessionId, anchorSeq, path, null);
      }
      return await this.#recordBoundarySkip(sessionId, anchorSeq, path, `read failed: ${errorMessage(error)}`, latest);
    }
    // A race can grow the file after `lstat`; the cap is a contract, not an
    // estimate, so re-check the real byte count before hashing/storing it.
    if (bytes.length > this.maxFileBytes) {
      return await this.#recordBoundarySkip(
        sessionId,
        anchorSeq,
        path,
        `larger than ${this.maxFileBytes} bytes`,
        latest,
      );
    }
    const backup = objectKey(bytes);
    // The recorded hash is the content fingerprint every journal generation has:
    // a legacy line without capture metadata still compares correctly here.
    if (latest?.skip === undefined && latest?.backup === backup) return 'unchanged';
    return await this.#recordBoundary(sessionId, anchorSeq, path, backup, { bytes, info });
  }

  /**
   * Record one boundary snapshot (content hash or `backup: null`).
   *
   * The content object is stored before the journal line that names it, its
   * order comes from {@link #nextCaptureSequence}, and the append goes through
   * {@link #enqueue}. A failure to store/record is turned into a durable skip
   * line where possible, so a later rewind reports the path instead of silently
   * restoring over the external change.
   *
   * @param {string} sessionId
   * @param {number} anchorSeq
   * @param {string} path
   * @param {string | null} backup
   * @param {{bytes: Buffer, info: import('node:fs').Stats}} [details]
   * @returns {Promise<'recorded' | 'skip-recorded'>}
   */
  async #recordBoundary(sessionId, anchorSeq, path, backup, details) {
    let captureSeq;
    try {
      captureSeq = await this.#nextCaptureSequence(sessionId);
    } catch (error) {
      return this.#recordBoundarySkip(sessionId, anchorSeq, path, `capture order failed: ${errorMessage(error)}`);
    }
    const base = {
      anchorSeq,
      captureSeq,
      overlapAnchor: this.#observations.get(path)?.overlapAnchor,
      captureOrderVersion: CAPTURE_ORDER_VERSION,
      callId: boundaryCallId(anchorSeq, path),
      origin: 'boundary',
      path,
    };
    try {
      const identity = await this.#captureIdentity(path);
      if (backup !== null) {
        await this.#storeObject(sessionId, details.bytes, backup);
        await this.#appendJournalLine(sessionId, {
          ...base,
          backup,
          mode: details.info.mode & 0o777,
          size: details.bytes.length,
          ...(identity === undefined ? {} : identity),
        });
      } else {
        await this.#appendJournalLine(sessionId, {
          ...base,
          backup: null,
          mode: null,
          ...(identity === undefined ? {} : identity),
        });
      }
      return 'recorded';
    } catch (error) {
      const reason = `boundary capture failed: ${errorMessage(error)}`;
      try {
        await this.#appendJournalLine(sessionId, { ...base, skip: reason });
        return 'skip-recorded';
      } catch (lineError) {
        await this.#enqueue(sessionId, () => this.#noteUnrecorded(
          sessionId, { ...base, backup },
          `boundary re-check not recorded: ${errorMessage(lineError)}`,
        ));
        throw error;
      }
    }
  }

  /**
   * Record one boundary `skip` line (non-regular file, over the cap, read error).
   *
   * Consecutive boundaries that observe the same un-snapshottable state record
   * it once: the state did not change, so there is nothing new to remember.
   *
   * @param {string} sessionId
   * @param {number} anchorSeq
   * @param {string} path
   * @param {string} reason
   * @param {{skip?: string}} [latest]
   * @returns {Promise<'skip-recorded' | 'unchanged'>}
   */
  async #recordBoundarySkip(sessionId, anchorSeq, path, reason, latest) {
    if (latest?.anchorSeq === anchorSeq && latest.skip === reason) return 'unchanged';
    let captureSeq;
    try {
      captureSeq = await this.#nextCaptureSequence(sessionId);
    } catch (error) {
      reason = `${reason} (capture order failed: ${errorMessage(error)})`;
    }
    try {
      await this.#appendJournalLine(sessionId, {
        anchorSeq,
        captureSeq,
        captureOrderVersion: CAPTURE_ORDER_VERSION,
        callId: boundaryCallId(anchorSeq, path),
        origin: 'boundary',
        path,
        skip: reason,
      });
      return 'skip-recorded';
    } catch (error) {
      // A boundary that cannot even record why it cannot snapshot still has to
      // make the later rewind loud: the ledger makes `planRestore` report the
      // path unrecoverable instead of restoring an older pre-image silently.
      await this.#enqueue(sessionId, () => this.#noteUnrecorded(
        sessionId, { anchorSeq, captureSeq, origin: 'boundary', path },
        `${reason} (boundary re-check not recorded: ${errorMessage(error)})`,
      ));
      throw error;
    }
  }

  /**
   * Store one content-addressed object, returning its name.
   *
   * Identical content is written once; a concurrent capture that wins the
   * `wx` race is accepted (`EEXIST`).
   *
   * @param {string} sessionId
   * @param {Buffer} bytes
   * @param {string} [name] - the object key, when the caller already computed it.
   * @returns {Promise<string>}
   */
  async #storeObject(sessionId, bytes, name = objectKey(bytes)) {
    const objects = this.objectsDir(sessionId);
    await mkdir(objects, { recursive: true });
    const target = join(objects, name);
    try {
      await stat(target);
    } catch {
      await writeFile(target, bytes, { flag: 'wx' }).catch((error) => {
        // A concurrent capture of identical content may have won the race.
        if (error?.code !== 'EEXIST') throw error;
      });
    }
    return name;
  }

  /**
   * Compute the files a rewind to `targetSeq` must restore or delete.
   *
   * Per path the earliest *capture* at or after `targetSeq` decides. Journal
   * lines are appended in commit order, and a parallel parent/child edit can
   * commit in the opposite order from its captures, so the recorded
   * `captureSeq` is authoritative; legacy lines without one keep the old
   * first-in-file behavior (they predate the sequence and are effectively
   * earlier than any numbered capture).
   *
   * A path whose earliest post-target capture is a `skip` line cannot be
   * restored to its true pre-target state; it is returned in `unrecoverable`
   * (with the recorded reason) instead of `actions`, so the caller can tell the
   * user rather than prune the only evidence away. The same applies to a path
   * whose journal line could not be written at all: it is read from the
   * in-memory ledger, so a rewind still reports it instead of "no files changed"
   * (BF-01).
   *
   * @param {string} sessionId
   * @param {number} targetSeq
   * @returns {Promise<{actions: Array<{path: string, backup: string | null, mode: number | null, size?: number, dirPath?: string, dirReal?: string, dirId?: string}>, unrecoverable: Array<{path: string, reason: string}>, skippedLines: number, conflicts: string[]}>}
   */
  async planRestore(sessionId, targetSeq) {
    // A tool that has settled may still have its journal line queued behind a
    // slow append. Planning without it would silently drop that path from the
    // restore and then prune its entry as if it had been handled.
    await this.settle(sessionId);
    const { entries, skippedLines } = await this.readJournal(sessionId);
    /** @type {Map<string, {path: string, backup?: string | null, mode?: number | null, skip?: string, dirPath?: string, dirReal?: string, dirId?: string, rank: number, ordered: boolean}>} */
    const byPath = new Map();
    /** Per path, the distinct pre-images recorded by numbered (post-migration) lines. */
    const orderedPreimages = new Map();
    /** Per path, the single pre-image recorded by pre-migration lines. */
    const legacyPreimages = new Map();
    const lastKeptEdit = new Map();
    const rememberKeptEdit = (entry, afterTargetCommit) => {
      if (entry.origin === 'boundary') return;
      const through = afterTargetCommit || entry.captureSeq === undefined
        ? Infinity
        : Math.max(entry.captureSeq, entry.commitThrough ?? 0);
      lastKeptEdit.set(entry.path, Math.max(lastKeptEdit.get(entry.path) ?? 0, through));
    };
    for (const entry of entries) {
      if (entry.anchorSeq < targetSeq) {
        rememberKeptEdit(entry, byPath.has(entry.path));
        continue;
      }
      if (entry.overlapAnchor < targetSeq) lastKeptEdit.set(entry.path, Infinity);
      const identity = `${String(entry.backup)}:${String(entry.mode)}`;
      // `skip` lines carry no pre-image, so they cannot make an old journal's
      // ordering ambiguous; only real backups participate in that judgement.
      if (entry.captureOrderVersion === CAPTURE_ORDER_VERSION && entry.skip === undefined) {
        const images = orderedPreimages.get(entry.path) ?? new Set();
        images.add(identity);
        orderedPreimages.set(entry.path, images);
      }
      if (entry.captureOrderVersion === undefined && entry.skip === undefined) {
        // A pre-migration line carries a number from a counter that started at 0
        // in every process, so within one path it is indistinguishable from a
        // valid reverse commit. Refuse to guess between different pre-images and
        // keep the journal plus its backups so the operator can recover them.
        //
        // The judgement is per path on purpose: only one path's restore decision
        // depends on one path's order, so two paths whose numbers disagree are
        // not evidence of a reset. A single old pre-image for a path stays
        // usable — there is nothing to choose between.
        const numberedAfter = orderedPreimages.get(entry.path);
        const followsNewWriter = numberedAfter !== undefined && [...numberedAfter].some((image) => image !== identity);
        const previous = legacyPreimages.get(entry.path);
        if (followsNewWriter || (previous !== undefined && previous !== identity)) {
          throw new Error(
            `cannot prove file snapshot capture order for ${entry.path}; journal and backups retained`,
          );
        }
        legacyPreimages.set(entry.path, identity);
      }
      // Legacy lines have no capture order; they are older than any numbered
      // capture written by this build, so they rank first.
      const rank = typeof entry.captureSeq === 'number' ? entry.captureSeq : Number.NEGATIVE_INFINITY;
      const current = byPath.get(entry.path);
      if (current !== undefined && current.rank <= rank) continue;
      byPath.set(entry.path, {
        path: entry.path,
        ...(entry.skip === undefined
          ? {
              backup: entry.backup,
              mode: entry.mode ?? null,
              ...(entry.size === undefined ? {} : { size: entry.size }),
            }
          : { skip: entry.skip }),
        ...(entry.dirPath === undefined ? {} : { dirPath: entry.dirPath, dirReal: entry.dirReal }),
        ...(entry.dirId === undefined ? {} : { dirId: entry.dirId }),
        ordered: entry.captureOrderVersion === CAPTURE_ORDER_VERSION && entry.captureSeq !== undefined,
        rank,
      });
    }
    // A change whose journal line could not be written has no entry above at
    // all. Fold the in-memory ledger in: the path cannot be restored to the
    // target state even when a *later* journal line exists, because that line's
    // pre-image already includes the unrecorded change (BF-01).
    const unrecorded = await this.#restoreEvidence(sessionId, entries);
    /** @type {Map<string, string>} path -> reason it cannot be restored. */
    const unrecoverableByPath = new Map();
    for (const entry of unrecorded.values()) {
      if (entry.anchorSeq < targetSeq) {
        rememberKeptEdit(entry, entry.unresolved);
      } else if (!unrecoverableByPath.has(entry.path)) {
        unrecoverableByPath.set(entry.path, entry.reason);
      }
    }
    const actions = [];
    const conflicts = [];
    for (const entry of byPath.values()) {
      if (unrecoverableByPath.has(entry.path)) continue; // ledger reason already recorded
      if (entry.skip !== undefined) {
        // The earliest capture after the target could not be taken, so there is
        // no pre-image that would be correct to write. Report it instead of
        // restoring a later (wrong) one or silently succeeding (BF-03).
        unrecoverableByPath.set(entry.path, entry.skip);
        continue;
      }
      if (lastKeptEdit.has(entry.path) && (!entry.ordered || lastKeptEdit.get(entry.path) >= entry.rank)) {
        conflicts.push(entry.path);
        continue;
      }
      actions.push({
        path: entry.path,
        backup: entry.backup,
        mode: entry.mode,
        ...(entry.size === undefined ? {} : { size: entry.size }),
        ...(entry.dirPath === undefined ? {} : { dirPath: entry.dirPath, dirReal: entry.dirReal }),
        ...(entry.dirId === undefined ? {} : { dirId: entry.dirId }),
      });
    }
    const unrecoverable = [...unrecoverableByPath].map(([path, reason]) => ({ path, reason }));
    return { actions, unrecoverable, skippedLines, conflicts };
  }

  /**
   * Apply restore actions, keeping a rescue copy of every file about to change.
   *
   * A single failed path does not stop the others; the caller reports the whole
   * outcome (the conversation rewind already happened).
   *
   * A rewind must not be a way around the sandbox: a symlink or special file is
   * skipped, never followed, so a journal entry (or the tool path it recorded)
   * cannot make the restore write through a link into something else. When the
   * journal recorded the parent's canonical identity, it is re-checked first: a
   * parent that was moved and replaced by a symlink points at a different
   * directory now, and the path is skipped instead of writing into it. The
   * content object itself is verified against its name (length and hash) before
   * it is written back, so a corrupt object fails the path instead of corrupting
   * the file (BF-03).
   *
   * @param {string} sessionId
   * @param {Array<{path: string, backup: string | null, mode: number | null, size?: number, dirPath?: string, dirReal?: string, dirId?: string}>} actions
   * @returns {Promise<{restored: string[], deleted: string[], skipped: string[], alreadyAbsent: string[], failed: Array<{path: string, error: string}>, rescue: string[], rescueDir: string}>}
   */
  async restore(sessionId, actions) {
    const rescueDir = this.rescueDir(sessionId);
    const outcome = { restored: [], deleted: [], skipped: [], alreadyAbsent: [], failed: [], rescue: [], rescueDir };
    for (const action of actions) {
      try {
        if (await this.#pathIdentityChanged(action)) {
          this.warn(`file restore skipped: cannot verify the target of ${action.path}`);
          outcome.skipped.push(action.path);
          continue;
        }
        let info;
        try {
          info = await lstat(action.path, { bigint: true });
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            this.warn(`file restore skipped: cannot inspect ${action.path}: ${errorMessage(error)}`);
            outcome.skipped.push(action.path);
            continue;
          }
          info = undefined;
        }
        if (info !== undefined && !info.isFile()) {
          // Symlink (lstat never follows), directory, socket …: the rewind does
          // not touch it. Reported so the receipt is not a silent claim.
          outcome.skipped.push(action.path);
          continue;
        }
        if (action.backup === null && info === undefined) {
          outcome.alreadyAbsent.push(action.path);
          continue;
        }
        const bytes = action.backup === null ? null : await this.#readBackup(sessionId, action);
        if (info === undefined) {
          if (await this.#pathIdentityChanged(action)) {
            outcome.skipped.push(action.path);
            continue;
          }
          await mkdir(dirname(action.path), { recursive: true });
        }
        if (!await this.#restoreVerified(action, info, bytes, outcome)) {
          this.warn(`file restore skipped: cannot confirm the identity of ${action.path}`);
          outcome.skipped.push(action.path);
          continue;
        }
        if (bytes === null) outcome.deleted.push(action.path);
        else outcome.restored.push(action.path);
      } catch (error) {
        outcome.failed.push({ path: action.path, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return outcome;
  }

  async #readBackup(sessionId, action) {
    const bytes = await readFile(join(this.objectsDir(sessionId), action.backup));
    if (action.size !== undefined && bytes.length !== action.size) {
      throw new Error(
        `snapshot object ${action.backup} is corrupt (${String(bytes.length)} bytes, expected ${String(action.size)}); refusing to write it back`,
      );
    }
    const actual = objectKey(bytes);
    if (actual !== action.backup) {
      throw new Error(
        `snapshot object ${action.backup} is corrupt (content hash ${actual}); refusing to write it back`,
      );
    }
    return bytes;
  }

  async #restoreVerified(action, info, bytes, outcome) {
    const { path } = action;
    const parent = dirname(path);
    const originalId = info === undefined ? undefined : identityOf(info, '文件路径');
    const directory = await stat(parent, { bigint: true });
    const directoryId = identityOf(directory, '父目录');
    if (!directory.isDirectory() || await this.#pathIdentityChanged(action)) return false;
    const matchesLeaf = async (expected, revision) => {
      const leaf = await lstat(path, { bigint: true }).catch((error) => {
        if (error?.code !== 'ENOENT') throw error;
      });
      return leaf?.isFile() && !leaf.isSymbolicLink() && identityOf(leaf, '文件路径') === expected
        && (revision === undefined || sameRevision(revision, leaf));
    };
    if (fsConstants.O_NOFOLLOW === undefined && originalId !== undefined && !await matchesLeaf(originalId)) return false;
    const access = info === undefined
      ? fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY
      : bytes === null ? fsConstants.O_RDONLY : fsConstants.O_RDWR;
    const flags = access | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let handle;
    try {
      handle = await open(path, flags, 0o600);
    } catch (error) {
      if (['ENOENT', 'EEXIST', 'ELOOP', 'EISDIR', 'ENOTDIR', 'ENXIO'].includes(error?.code)) return false;
      throw error;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) return false;
      const fileId = identityOf(opened, '文件句柄');
      if (originalId !== undefined && (originalId !== fileId || !sameRevision(info, opened))) return false;
      const stillVerified = async (revision) => {
        if (await this.#pathIdentityChanged(action)) return false;
        const current = await stat(parent, { bigint: true });
        if (!current.isDirectory() || identityOf(current, '父目录') !== directoryId) return false;
        const handleInfo = await handle.stat({ bigint: true });
        if (!handleInfo.isFile() || identityOf(handleInfo, '文件句柄') !== fileId) return false;
        if (revision !== undefined && !sameRevision(revision, handleInfo)) return false;
        return matchesLeaf(fileId, revision);
      };
      if (!await stillVerified(opened)) return false;
      if (info !== undefined) {
        const rescue = await this.#rescue(outcome.rescueDir, path, handle);
        outcome.rescue.push(rescue.target);
        if (!await stillVerified(opened)) return false;
        const currentHash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) currentHash.update(chunk);
        if (currentHash.digest('hex') !== rescue.hash) return false;
        if (!await stillVerified(opened)) return false;
      }
      if (bytes === null) {
        await unlink(path);
        return true;
      }
      await handle.writeFile(bytes);
      await handle.truncate(bytes.length);
      if (action.mode !== null) {
        await handle.chmod(action.mode).catch((error) => {
          this.warn(`file content restored but chmod failed for ${path}: ${errorMessage(error)}`);
        });
      }
      return await stillVerified();
    } finally {
      await handle.close();
    }
  }

  /**
   * Copy a file's current content into the rescue directory.
   *
   * The name is bounded on purpose. It used to be the URI-encoded absolute path,
   * which for any path over roughly 240 characters produced a file name past
   * NAME_MAX (255 bytes on Linux/macOS): `copyFile` then failed with
   * ENAMETOOLONG and took the restore of that path down with it (the file stayed
   * modified and the receipt reported the whole path as failed). A sha256 prefix
   * keeps the name short and unique per path; a truncated, sanitised basename
   * keeps it recognisable by eye.
   *
   * This only changes how recovery copies are *named*: rescue files are
   * write-only material (nothing reads them back, and the journal/objects
   * formats are untouched), so journals written by earlier builds still restore
   * unchanged.
   *
   * @param {string} rescueDir
   * @param {string} path
   * @returns {Promise<{target: string, hash: string}>}
   */
  async #rescue(rescueDir, path, handle) {
    await mkdir(rescueDir, { recursive: true });
    // Timestamp + process-wide sequence: two rewinds restoring the same path must
    // not overwrite the earlier rescue copy (it is the manual-recovery material).
    // The sequence is module-level on purpose — a counter local to `restore()`
    // restarts at 1 per call, so two rewinds in the same millisecond produced the
    // same name and the second `copyFile` silently replaced the first copy.
    const digest = createHash('sha256').update(path).digest('hex').slice(0, 16);
    const readable = basename(path).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'file';
    const name = `${Date.now()}-${++rescueSeq}-${digest}-${readable}`;
    const target = join(rescueDir, name);
    const stream = handle.createReadStream({ start: 0, autoClose: false });
    const hash = createHash('sha256');
    async function* chunks() {
      for await (const chunk of stream) {
        hash.update(chunk);
        yield chunk;
      }
    }
    await writeFile(target, chunks(), { flag: 'wx', mode: 0o600 });
    return { target, hash: hash.digest('hex') };
  }

  /**
   * Keep journal entries that can still matter for a future rewind.
   *
   * Entries **after** the target belong to turns that were just withdrawn and
   * are dropped. Entries at the target stay: their backup is the state before
   * the target turn, which a later rewind to an earlier message may still need
   * as the earliest post-target state for that path (`file-snapshot-check`
   * asserts this cutoff explicitly). Rewriting the journal is serialised with
   * the appends so a concurrent tool commit cannot interleave.
   *
   * @param {string} sessionId
   * @param {number} targetSeq
   * @returns {Promise<{kept: number, dropped: number}>}
   */
  async prune(sessionId, targetSeq, keepFromAnchor) {
    const { kept, dropped } = await this.#rewriteJournal(sessionId, targetSeq, keepFromAnchor);
    return { kept, dropped };
  }

  async #maintenanceEntries(sessionId) {
    const { entries, skippedLines } = await this.readJournal(sessionId);
    if (skippedLines > 0) throw new Error(`快照索引存在 ${skippedLines} 行损坏记录`);
    return entries;
  }

  async #replaceIndex(journal, bytes) {
    const temporary = `${journal}.${randomUUID()}.tmp`;
    let staged = false;
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
      staged = true;
      if ((await stat(temporary)).size !== bytes.length) throw new Error('快照索引写入不完整');
      await rename(temporary, journal);
    } catch (error) {
      if (staged || error?.code !== 'EEXIST') {
        await unlink(temporary).catch((cleanupError) => {
          if (cleanupError?.code !== 'ENOENT') this.warn(errorMessage(cleanupError));
        });
      }
      throw error;
    }
  }

  /**
   * Trim journal entries no future rewind can reach, with a hard safety cap.
   *
   * `MAX_ANCHORS` is a hard bound on the reachable set, not the semantic cutoff:
   * beyond it the oldest reachable entries are dropped **and warned about**, so a
   * later rewind that would have needed them is loudly limited instead of
   * silently missing part of its restore.
   *
   * @param {string} sessionId
   * @param {number} [keepFromAnchor] - oldest seq a future rewind can target;
   *   omitted preserves the legacy cap-only behavior (bridge callers pass it).
   * @returns {Promise<{dropped: number, capped: boolean}>}
   */
  async trim(sessionId, keepFromAnchor) {
    const { dropped, capped } = await this.#rewriteJournal(sessionId, Infinity, keepFromAnchor ?? -Infinity);
    return { dropped, capped };
  }

  async #rewriteJournal(sessionId, targetSeq, keepFromAnchor) {
    return this.#enqueue(sessionId, async () => {
      const entries = await this.#maintenanceEntries(sessionId);
      // A caller may pass `Infinity` (no future rewind target exists), which must
      // drop everything; only a missing/NaN argument falls back to legacy keep-all.
      const reachableFloor = typeof keepFromAnchor === 'number' && !Number.isNaN(keepFromAnchor)
        ? keepFromAnchor
        : Number.NEGATIVE_INFINITY;
      let kept = entries.filter((entry) => entry.anchorSeq >= reachableFloor && entry.anchorSeq <= targetSeq);
      const anchors = keepFromAnchor === undefined ? [] : [...new Set(kept.map((entry) => entry.anchorSeq))];
      let cutoff;
      if (anchors.length > MAX_ANCHORS) {
        anchors.sort((left, right) => left - right);
        cutoff = anchors[anchors.length - MAX_ANCHORS];
        kept = kept.filter((entry) => entry.anchorSeq >= cutoff);
      }
      if (kept.length !== entries.length) {
        if (entries.some(entry => entry.intentId)) await this.#restoreEvidence(sessionId, entries, true);
        await this.#replaceIndex(this.journalPath(sessionId), Buffer.from(kept.map(journalLine).join('')));
      }
      if (cutoff !== undefined) {
        this.warn(
          `file-snapshot journal capped at ${MAX_ANCHORS} anchors; entries anchored below ${cutoff} are no longer restorable`,
        );
      }
      return { kept: kept.length, dropped: entries.length - kept.length, capped: cutoff !== undefined };
    });
  }

  /**
   * Delete content objects the journal no longer references.
   *
   * Pruning/trimming only rewrites the index; without this the `objects/`
   * directory grew forever (each edit stored a full before-image).
   *
   * Two guards keep a concurrent capture alive: an object whose hash is in the
   * in-memory pending map is never removed (its journal line may still be on its
   * way), and objects younger than `GC_GRACE_MS` are kept (covers the window
   * between writing the object and registering the pending entry). A third
   * source keeps the retry material of a failed journal append: the in-memory
   * ledger names its object, so it must not be swept while that report can still
   * be made (BF-01).
   *
   * @param {string} sessionId
   * @returns {Promise<{removed: number, keptRecent: number}>}
   */
  async collectGarbage(sessionId) {
    return this.#enqueue(sessionId, async () => {
      const entries = await this.#maintenanceEntries(sessionId);
      const referenced = new Set(entries.map((entry) => entry.backup).filter((backup) => typeof backup === 'string'));
      // Captures that have not committed yet: the object is written before the
      // journal line exists, so a rewind racing a still-running edit would
      // otherwise delete a backup the tool is about to reference.
      for (const pending of this.pending.values()) {
        if (typeof pending?.backup === 'string') referenced.add(pending.backup);
      }
      for (const entries of [this.#abandoned, this.#settling]) {
        for (const { pending } of entries.values()) {
          if (pending.ownerSessionId === sessionId && typeof pending.backup === 'string') referenced.add(pending.backup);
        }
      }
      // Paths whose journal line could not be written: their object is the only
      // retry material left while the process can still report the path.
      for (const entry of (await this.#restoreEvidence(sessionId, entries)).values()) {
        if (typeof entry.backup === 'string') referenced.add(entry.backup);
      }
      let names;
      try {
        names = await readdir(this.objectsDir(sessionId));
      } catch (error) {
        if (error?.code === 'ENOENT') return { removed: 0, keptRecent: 0 };
        throw error;
      }
      let removed = 0;
      let keptRecent = 0;
      for (const name of names) {
        if (referenced.has(name)) continue;
        const target = join(this.objectsDir(sessionId), name);
        try {
          const info = await stat(target);
          if (Date.now() - info.mtimeMs < this.gcGraceMs) {
            keptRecent += 1;
            continue;
          }
          await unlink(target);
          removed += 1;
        } catch (error) {
          throw new Error(`could not remove unreferenced snapshot object ${name}: ${errorMessage(error)}`);
        }
      }
      return { removed, keptRecent };
    });
  }
}
