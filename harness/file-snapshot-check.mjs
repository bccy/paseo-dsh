/**
 * Offline check for the rewind's file layer (`dsh-bridge/lib/file-snapshots.js`).
 *
 * The contract this pins: a rewind restores exactly the files the agent's
 * editing tools touched after the target message, and nothing else.
 *
 * - write-before state is captured per tool call and committed only on success;
 * - a file created after the target is deleted, an edited one gets its earliest
 *   post-target content back, and a file untouched since the target is left alone;
 * - bash side effects and the user's own edits are never recorded (they never go
 *   through the tracked tools);
 * - `write`/`edit` are not the only tracked tools: `str_replace_editor` names the
 *   file with `path` and only its writing commands (`create`/`str_replace`/
 *   `insert`) count — `view`, an unknown command or a missing path are not edits;
 * - the current content is rescued before restore overwrites it, and one failed
 *   path does not abort the rest;
 * - the order of two captures of one path is the order their reads observed the
 *   bytes, including while the first read is held open (BF-02);
 * - a capture that could not be taken (too large, not a regular file, read
 *   failure) is journaled as a `skip` and reported as `unrecoverable` by the
 *   next rewind instead of becoming a silent success (BF-03);
 * - a restore refuses a path whose parent directory was moved or replaced by a
 *   symlink since capture — including the creation case, whose delete must not
 *   follow the link (BR-04 / H-02);
 * - a capture that fails **after** the bytes were read (object store unwritable,
 *   identity resolution failed) is journaled as a `skip` too, and a journal
 *   append failure still reaches `planRestore` through the in-memory ledger —
 *   the rewind must never answer "no files changed" for a path it cannot
 *   restore (BF-01);
 * - a write that provably landed before its result was judged `isError` keeps
 *   its pre-image line (BF-02);
 * - a corrupt/truncated content object is reported as a failed restore instead
 *   of being written back over the user's file (BF-03).
 *
 * Uses a real temp directory, so the journal/objects/rescue layout is exercised
 * as written, not mocked.
 *
 * Usage: node harness/file-snapshot-check.mjs
 *
 * **动了 `file-snapshots.js` 的 `capture` 读/序号绑定、`skip` 载入、`planRestore`
 * 的 `unrecoverable`、`restore` 的目录身份复核，或 `server.js` 的撤回回执字段必跑。**
 */
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  FileSnapshots,
  isTrackedTool,
  mutationPathOf,
  mutationPathsOf,
  parseApplyPatchPaths,
  resolveMutationPath,
} from '../dsh-bridge/lib/file-snapshots.js';

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`);
};

const root = await mkdtemp(join(tmpdir(), 'paseo-rewind-check-'));
const warnings = [];
const snapshots = new FileSnapshots({ rootDir: root, warn: (line) => warnings.push(line) });

const tool = (name, filePath, callId) => ({ name, callId, arguments: { file_path: filePath } });

async function captureAndCommit(exec, anchorSeq, { isError = false } = {}) {
  await snapshots.capture({
    sessionId: SESSION,
    anchorSeq,
    callId: String(exec.callId),
    path: exec._resolvedPath,
  });
  await snapshots.commit({ sessionId: SESSION, callId: String(exec.callId) }, { isError });
}

const SESSION = 'sess-file-check';

console.log('tracked tools and path extraction');
{
  check('write is tracked', isTrackedTool({ name: 'write' }) === true);
  check('edit is tracked', isTrackedTool({ name: 'edit' }) === true);
  check('read is not', isTrackedTool({ name: 'read' }) === false);
  check('bash is not', isTrackedTool({ name: 'bash' }) === false);
  check('write exposes file_path', mutationPathOf(tool('write', 'a.txt', 'c1')) === 'a.txt');
  check('another key is ignored', mutationPathOf({ name: 'write', arguments: { path: 'a.txt' } }) === undefined);
  check('relative paths resolve against cwd', resolveMutationPath('/w', 'a.txt') === '/w/a.txt');
  check('absolute paths stay absolute', resolveMutationPath('/w', '/tmp/a.txt') === '/tmp/a.txt');

  // `str_replace_editor` names the file with `path` and only three of its
  // commands write. Getting this wrong is silent in both directions: a missing
  // entry lets a `both` rewind report success while the file stays modified, and
  // a read command would journal an edit that never happened. Driven through the
  // real bridge module (`mutationPathOf`), not the source text.
  const editor = (command, path) => ({ name: 'str_replace_editor', arguments: { command, path } });
  check("str_replace_editor 'create' takes path as the edit", mutationPathOf(editor('create', 'new.txt')) === 'new.txt');
  check(
    "str_replace_editor 'str_replace' takes path as the edit",
    mutationPathOf(editor('str_replace', 'a.txt')) === 'a.txt',
  );
  check("str_replace_editor 'insert' takes path as the edit", mutationPathOf(editor('insert', 'a.txt')) === 'a.txt');
  check("str_replace_editor 'view' is not an edit", mutationPathOf(editor('view', 'a.txt')) === undefined);
  check(
    'an unrecognized command or a missing path is not an edit',
    mutationPathOf(editor('undo_edit', 'a.txt')) === undefined &&
      mutationPathOf({ name: 'str_replace_editor', arguments: { command: 'str_replace' } }) === undefined,
    'unknown command and missing path both yield no mutation',
  );

  // DSH 0.3.0+ enables `apply_patch` by default alongside `edit`.
  check('apply_patch is tracked', isTrackedTool({ name: 'apply_patch' }) === true);
  const multiPatch = [
    '<<\'EOF\'',
    '*** Begin Patch',
    '*** Add File: added.txt',
    '+hello',
    '+*** Update File: fake-inside-add.txt',
    '*** Update File: src/old.ts',
    '*** Move to: src/new.ts',
    '@@',
    '-a',
    '+b',
    '*** Delete File: gone.txt',
    '*** Update File: added.txt',
    '@@',
    '-hello',
    '+world',
    '*** End Patch',
    'EOF',
  ].join('\n');
  const extracted = mutationPathsOf({ name: 'apply_patch', arguments: { input: multiPatch } });
  check(
    'apply_patch extracts add, update, move destination, and delete paths in first-seen order without duplicates or body lines',
    JSON.stringify(extracted) === JSON.stringify(['added.txt', 'src/old.ts', 'src/new.ts', 'gone.txt']),
    JSON.stringify(extracted),
  );
  check(
    'apply_patch ignores malformed patches without Begin/End envelope',
    parseApplyPatchPaths('*** Update File: rogue.txt\n@@\n-a\n+b').length === 0,
  );
  check(
    'apply_patch rejects valid headers with malformed hunk before reading disk (F05)',
    parseApplyPatchPaths('*** Begin Patch\n*** Update File: rogue.txt\nNOT_A_VALID_HUNK_LINE\n*** End Patch').length === 0,
  );
  check(
    'apply_patch matches DSH Unicode White_Space (U+0085 trimmed, U+FEFF preserved) (F25)',
    JSON.stringify(parseApplyPatchPaths('\u0085*** Begin Patch\n*** Add File: a.txt\u0085\n+x\n*** End Patch\u0085')) === JSON.stringify(['a.txt'])
      && parseApplyPatchPaths('\uFEFF*** Begin Patch\n*** Add File: b.txt\n+x\n*** End Patch').length === 0,
  );
  check(
    'resolveMutationPath expands ~ to homedir (F02/DS-05)',
    resolveMutationPath(root, '~/demo.txt').startsWith(homedir()) && resolveMutationPath(root, '~/demo.txt').endsWith('demo.txt'),
    resolveMutationPath(root, '~/demo.txt'),
  );
  {
    const symBase = join(root, 'sym-resolve-test');
    const realSub = join(symBase, 'sub', 'dir');
    await mkdir(realSub, { recursive: true });
    await symlink(realSub, join(symBase, 'link'));
    const viaLink = resolveMutationPath(symBase, 'link/../target.txt');
    check(
      'resolveMutationPath resolves symlink/../name via real parent instead of lexical collapse (F02)',
      viaLink === join(await realpath(join(symBase, 'sub')), 'target.txt'),
      viaLink,
    );
  }
  {
    const remoteMgr = new FileSnapshots({ rootDir: join(root, 'remote-host-snap'), warn: () => {} });
    const localTouch = join(root, 'local-same-name.txt');
    const rcap = await remoteMgr.capture({
      sessionId: 'remote-sess',
      anchorSeq: 3,
      callId: 'remote-1',
      path: 'local-same-name.txt',
      remoteHost: 'devbox',
    });
    await remoteMgr.commit({ sessionId: 'remote-sess', callId: 'remote-1' }, { isError: false });
    await writeFile(localTouch, 'LOCAL_SAFE', 'utf8');
    const plan = await remoteMgr.planRestore('remote-sess', 3);
    check(
      'remote execution host writes record unrecoverable skip and never schedule local file deletes (F03)',
      rcap.ok === true && plan.actions.length === 0 && plan.unrecoverable.some((u) => u.path.includes('[devbox]')),
      JSON.stringify({ rcap, plan }),
    );
  }
}

console.log('before-content is captured only on success');
{
  const file = join(root, 'edit-me.txt');
  await writeFile(file, 'v0', 'utf8');
  const exec = tool('edit', file, 'call-1');
  exec._resolvedPath = file;
  await snapshots.capture({ sessionId: SESSION, anchorSeq: 10, callId: 'call-1', path: file });
  await snapshots.commit({ sessionId: SESSION, callId: 'call-1' }, { isError: true });
  let journal = await snapshots.readJournal(SESSION);
  check('a failed tool records nothing', journal.entries.length === 0, `${journal.entries.length} entries`);

  await writeFile(file, 'v1', 'utf8');
  await captureAndCommit(exec, 10);
  journal = await snapshots.readJournal(SESSION);
  check('a successful tool records one entry', journal.entries.length === 1, `${journal.entries.length} entries`);
  check('and stores the before content', journal.entries[0]?.backup !== null);
}

console.log('rewind to an anchor restores the earliest post-target state');
{
  const file = join(root, 'multi.txt');
  await writeFile(file, 'A', 'utf8');
  const exec = tool('write', file, 'call-2');
  exec._resolvedPath = file;
  await captureAndCommit(exec, 20);
  await writeFile(file, 'B', 'utf8');
  exec.callId = 'call-3';
  await captureAndCommit(exec, 20);
  await writeFile(file, 'C', 'utf8');

  const { actions } = await snapshots.planRestore(SESSION, 15);
  const action = actions.find((entry) => entry.path === file);
  check('one action per path', actions.filter((entry) => entry.path === file).length === 1);
  const outcome = await snapshots.restore(SESSION, [action]);
  check('restore succeeded', outcome.failed.length === 0, JSON.stringify(outcome.failed));
  check('the earliest post-target content is back', (await readFile(file, 'utf8')) === 'A', await readFile(file, 'utf8'));
  const rescueFiles = await readdir(join(root, encodeURIComponent(SESSION), 'rescue'));
  check('the pre-restore content is rescued', rescueFiles.length === 1, JSON.stringify(rescueFiles));
  const rescueBody = await readFile(join(root, encodeURIComponent(SESSION), 'rescue', rescueFiles[0]), 'utf8');
  check('the rescue copy is the content that was overwritten', rescueBody === 'C', rescueBody);
}

console.log('a file created after the target is deleted');
{
  const file = join(root, 'created-later.txt');
  const exec = tool('write', file, 'call-4');
  exec._resolvedPath = file;
  await captureAndCommit(exec, 30);
  await writeFile(file, 'new file', 'utf8');
  const { actions } = await snapshots.planRestore(SESSION, 25);
  const action = actions.find((entry) => entry.path === file);
  check('the action deletes it', action !== undefined && action.backup === null, JSON.stringify(action));
  const outcome = await snapshots.restore(SESSION, [action]);
  check('the file is gone', existsSync(file) === false, JSON.stringify(outcome));
}

console.log('files touched by an earlier turn are left alone');
{
  const file = join(root, 'old-change.txt');
  await writeFile(file, 'before', 'utf8');
  const exec = tool('write', file, 'call-5');
  exec._resolvedPath = file;
  await captureAndCommit(exec, 4);
  await writeFile(file, 'after', 'utf8');
  const { actions } = await snapshots.planRestore(SESSION, 5);
  check('no action is planned for them', actions.some((entry) => entry.path === file) === false, JSON.stringify(actions.map((entry) => entry.path)));
  const atTarget = await snapshots.planRestore(SESSION, 4);
  check('but a file touched by the target turn itself is restored', atTarget.actions.some((entry) => entry.path === file) === true, JSON.stringify(atTarget.actions.map((entry) => entry.path)));
}

console.log('missing objects and failures are reported, not fatal');
{
  const ghost = join(root, 'ghost.txt');
  const ghostEntry = { path: ghost, backup: 'does-not-exist', mode: null };
  const live = join(root, 'live.txt');
  await writeFile(join(root, 'object-source.txt'), 'x', 'utf8');
  const journal = await snapshots.readJournal(SESSION);
  const source = journal.entries.find((entry) => entry.backup !== null);
  const liveEntry = { path: live, backup: source.backup, mode: 0o644 };
  const outcome = await snapshots.restore(SESSION, [ghostEntry, liveEntry]);
  check('the missing object is reported as failed', outcome.failed.length === 1 && outcome.failed[0].path === ghost, JSON.stringify(outcome.failed));
  check('the other path still restores', outcome.restored.includes(live), JSON.stringify(outcome.restored));
}

console.log('size cap, directories and corrupt journal lines');
{
  const big = join(root, 'big.bin');
  await writeFile(big, Buffer.alloc(64), 'utf8');
  const tight = new FileSnapshots({ rootDir: join(root, 'tight'), maxFileBytes: 8 });
  const captured = await tight.capture({ sessionId: SESSION, anchorSeq: 1, callId: 'big', path: big });
  check('an oversized file is skipped', captured.ok === true && captured.skipped !== undefined, JSON.stringify(captured));
  await tight.commit({ sessionId: SESSION, callId: 'big' }, { isError: false });
  const tightJournal = await tight.readJournal(SESSION);
  check(
    'a skipped capture still reaches the journal (with its reason)',
    tightJournal.entries.length === 1 && typeof tightJournal.entries[0]?.skip === 'string',
    JSON.stringify(tightJournal.entries),
  );
  const tightPlan = await tight.planRestore(SESSION, 1);
  check(
    'and a rewind reports it as unrecoverable instead of restoring a wrong pre-image',
    tightPlan.actions.length === 0
      && (tightPlan.unrecoverable ?? []).some((entry) => entry.path === big && /larger than/.test(entry.reason)),
    JSON.stringify(tightPlan),
  );

  const dir = join(root, 'a-directory');
  await mkdir(dir, { recursive: true });
  const dirCapture = await tight.capture({ sessionId: SESSION, anchorSeq: 1, callId: 'dir', path: dir });
  check('a directory is skipped', dirCapture.ok === true && dirCapture.skipped !== undefined);
  await tight.commit({ sessionId: SESSION, callId: 'dir' }, { isError: false });
  const dirPlan = await tight.planRestore(SESSION, 1);
  check(
    'and it too is reported as unrecoverable, not as a clean success',
    (dirPlan.unrecoverable ?? []).some((entry) => entry.path === dir && entry.reason === 'not-a-regular-file'),
    JSON.stringify(dirPlan.unrecoverable ?? null),
  );

  const journalPath = join(root, encodeURIComponent(SESSION), 'journal.jsonl');
  const existing = await readFile(journalPath, 'utf8');
  await writeFile(journalPath, `${existing}{not json\n`, 'utf8');
  const readBack = await snapshots.readJournal(SESSION);
  check('a corrupt line is skipped and reported', readBack.skippedLines === 1, `${readBack.skippedLines} skipped`);
  check('earlier entries survive the corrupt tail', readBack.entries.length === existing.split('\n').filter((line) => line.trim() !== '').length);
  for (const operation of ['prune', 'trim', 'collectGarbage']) {
    const rejected = await snapshots[operation](SESSION, 20).then(() => false, () => true);
    check(`${operation} refuses a damaged journal`, rejected && await readFile(journalPath, 'utf8') === `${existing}{not json\n`);
  }
  await writeFile(journalPath, existing);
}

console.log('prune drops entries the rewind already applied');
{
  const before = await snapshots.readJournal(SESSION);
  const { kept, dropped } = await snapshots.prune(SESSION, 20);
  check('entries after the target are dropped', dropped > 0, `kept ${kept}, dropped ${dropped}`);
  const after = await snapshots.readJournal(SESSION);
  check('and only entries at or before the target remain', after.entries.every((entry) => entry.anchorSeq <= 20));
  check('the journal is not empty for the kept entries', after.entries.length > 0, `${after.entries.length} entries`);
  check('before count matches', before.entries.length === kept + dropped);
}

console.log('journal trimming drops only unreachable anchors');
{
  const trimRoot = join(root, 'trim');
  const trimmer = new FileSnapshots({ rootDir: trimRoot, warn: (line) => warnings.push(line) });
  const file = join(trimRoot, 'x.txt');
  await mkdir(trimRoot, { recursive: true });
  await writeFile(file, 'x', 'utf8');
  for (let anchor = 0; anchor < 102; anchor += 1) {
    await trimmer.capture({ sessionId: SESSION, anchorSeq: anchor, callId: `c${anchor}`, path: file });
    await trimmer.commit({ sessionId: SESSION, callId: `c${anchor}` }, { isError: false });
  }
  const reachable = await trimmer.trim(SESSION, 60);
  const after = await trimmer.readJournal(SESSION);
  check('entries below the oldest rewindable anchor are dropped', reachable.dropped === 60, `dropped ${reachable.dropped}`);
  check('and every reachable entry stays', after.entries.length === 42 && after.entries.every((entry) => entry.anchorSeq >= 60), `${after.entries.length} entries`);
  await trimmer.trim(SESSION, Number.POSITIVE_INFINITY);
  check('no visible rewind target drops the whole journal', (await trimmer.readJournal(SESSION)).entries.length === 0);

  const capRoot = join(root, 'trim-cap');
  const capWarnings = [];
  const capped = new FileSnapshots({ rootDir: capRoot, warn: (line) => capWarnings.push(line) });
  const capFile = join(capRoot, 'y.txt');
  await mkdir(capRoot, { recursive: true });
  await writeFile(capFile, 'y', 'utf8');
  for (let anchor = 0; anchor < 1002; anchor += 1) {
    await capped.capture({ sessionId: SESSION, anchorSeq: anchor, callId: `k${anchor}`, path: capFile });
    await capped.commit({ sessionId: SESSION, callId: `k${anchor}` }, { isError: false });
  }
  const capResult = await capped.trim(SESSION, 0);
  const capAnchors = new Set((await capped.readJournal(SESSION)).entries.map((entry) => entry.anchorSeq));
  check('the hard cap keeps the newest anchors', capAnchors.size === 1000 && capAnchors.has(1001) && !capAnchors.has(0), `${capAnchors.size} anchors`);
  check(
    'and reports the cap loudly',
    capResult.capped === true && capWarnings.some((line) => line.includes('capped at')),
    JSON.stringify(capWarnings.slice(-1)),
  );
}

console.log('a delegated edit and a root edit with the same callId stay separate');
{
  const session = 'pending-scope';
  const firstFile = join(root, 'pending-root.txt');
  const secondFile = join(root, 'pending-child.txt');
  await writeFile(firstFile, 'ROOT', 'utf8');
  await writeFile(secondFile, 'CHILD', 'utf8');
  const scoped = new FileSnapshots({ rootDir: join(root, 'pending'), warn: (line) => warnings.push(line) });
  // Same provider-minted callId, different executing sessions: an owner-scoped
  // key alone would let the second capture overwrite the first pending entry.
  await scoped.capture({ sessionId: session, pendingKey: 'root:call_0', anchorSeq: 5, callId: 'call_0', path: firstFile });
  await scoped.capture({ sessionId: session, pendingKey: 'child:call_0', anchorSeq: 5, callId: 'call_0', path: secondFile });
  await Promise.all([
    scoped.commit({ sessionId: session, pendingKey: 'root:call_0', callId: 'call_0' }, { isError: false }),
    scoped.commit({ sessionId: session, pendingKey: 'child:call_0', callId: 'call_0' }, { isError: false }),
  ]);
  const journal = await scoped.readJournal(session);
  const paths = journal.entries.map((entry) => entry.path);
  check(
    'both pending entries commit under their own key',
    journal.entries.length === 2 && paths.includes(firstFile) && paths.includes(secondFile),
    JSON.stringify(paths),
  );
}

console.log('a rewind restores the state before the earliest capture');
{
  const session = 'capture-order';
  const file = join(root, 'capture-order.txt');
  await writeFile(file, 'BASE', 'utf8');
  const ordered = new FileSnapshots({ rootDir: join(root, 'order'), warn: (line) => warnings.push(line) });
  // Parent captures first, then the child captures; the child commits first
  // (parallel tool calls can finish out of order).
  await ordered.capture({ sessionId: session, pendingKey: 'p1', anchorSeq: 5, callId: 'c1', path: file });
  await writeFile(file, 'PARENT', 'utf8');
  await ordered.capture({ sessionId: session, pendingKey: 'p2', anchorSeq: 5, callId: 'c2', path: file });
  await writeFile(file, 'CHILD', 'utf8');
  await ordered.commit({ sessionId: session, pendingKey: 'p2', callId: 'c2' }, { isError: false });
  await ordered.commit({ sessionId: session, pendingKey: 'p1', callId: 'c1' }, { isError: false });
  const plan = await ordered.planRestore(session, 5);
  await ordered.restore(session, plan.actions);
  check('the earliest captured pre-image wins over commit order', (await readFile(file, 'utf8')) === 'BASE');
}

console.log('a hostile journal cannot make the rewind escape the session');
{
  const session = 'guard';
  const sessionDir = join(root, encodeURIComponent(session));
  await mkdir(sessionDir, { recursive: true });
  const outside = join(root, 'guard-outside.txt');
  await writeFile(outside, 'SAFE', 'utf8');
  const link = join(root, 'guard-link.txt');
  await rm(link, { force: true });
  await symlink(outside, link);
  const lines = [
    JSON.stringify({ anchorSeq: 5, path: 'relative.txt', backup: null }),
    JSON.stringify({ anchorSeq: 5, path: join(root, 'guard-escape.txt'), backup: '../../../../etc/passwd' }),
    JSON.stringify({ anchorSeq: 5, path: link, backup: null }),
  ].join('\n');
  await writeFile(join(sessionDir, 'journal.jsonl'), `${lines}\n`, 'utf8');
  const read = await snapshots.readJournal(session);
  check('relative paths and traversal-prone backups are skipped', read.entries.length === 1 && read.skippedLines === 2, JSON.stringify(read));
  const plan = await snapshots.planRestore(session, 5);
  const outcome = await snapshots.restore(session, plan.actions);
  check(
    'a symlinked target is skipped, never deleted',
    outcome.skipped.includes(link) && existsSync(link) && (await readFile(outside, 'utf8')) === 'SAFE',
    JSON.stringify(outcome.skipped),
  );
}

console.log('an ancestor directory that changed cannot redirect a restore (BR-04/H-02)');
{
  const session = 'ancestor-guard';
  const outside = join(root, 'ancestor-outside');
  const work = join(root, 'ancestor-work');
  await mkdir(outside, { recursive: true });
  await mkdir(work, { recursive: true });
  const target = join(work, 'a.txt');
  await writeFile(target, 'ORIGINAL', 'utf8');
  const guard = new FileSnapshots({ rootDir: join(root, 'ancestor-state'), warn: (line) => warnings.push(line) });
  await guard.capture({ sessionId: session, anchorSeq: 5, callId: 'ancestor-edit', path: target });
  await guard.commit({ sessionId: session, callId: 'ancestor-edit' }, { isError: false });
  await writeFile(target, 'CHANGED', 'utf8');
  // The BR-04 shape: move the captured file's parent away, then put a symlink to
  // another directory in its place. Only the final component was ever checked,
  // so the old restore wrote the backup through the link and reported success.
  const moved = join(root, 'ancestor-work-moved');
  await rename(work, moved);
  await symlink(outside, work);
  await writeFile(join(outside, 'a.txt'), 'UNRELATED', 'utf8');
  const plan = await guard.planRestore(session, 5);
  const outcome = await guard.restore(session, plan.actions);
  check(
    'a restore whose parent was replaced by a symlink is skipped, not reported restored',
    outcome.skipped.includes(target) && outcome.restored.length === 0,
    JSON.stringify(outcome),
  );
  check(
    'the symlink target is untouched',
    (await readFile(join(outside, 'a.txt'), 'utf8')) === 'UNRELATED',
    await readFile(join(outside, 'a.txt'), 'utf8'),
  );
  check(
    'and the moved original keeps the agent-written content',
    (await readFile(join(moved, 'a.txt'), 'utf8')) === 'CHANGED',
    await readFile(join(moved, 'a.txt'), 'utf8'),
  );

  // The same shape for a file that did not exist when the tool ran: the restore
  // would delete through the replaced parent, which must be refused too.
  const newWork = join(root, 'ancestor-new-work');
  const newOutside = join(root, 'ancestor-new-outside');
  await mkdir(newWork, { recursive: true });
  await mkdir(newOutside, { recursive: true });
  const created = join(newWork, 'created.txt');
  const createSession = 'ancestor-new';
  await guard.capture({ sessionId: createSession, anchorSeq: 5, callId: 'ancestor-create', path: created });
  await guard.commit({ sessionId: createSession, callId: 'ancestor-create' }, { isError: false });
  await writeFile(created, 'AGENT_CREATED', 'utf8');
  const newMoved = join(root, 'ancestor-new-work-moved');
  await rename(newWork, newMoved);
  await symlink(newOutside, newWork);
  await writeFile(join(newOutside, 'created.txt'), 'SOMEONE_ELSE', 'utf8');
  const newPlan = await guard.planRestore(createSession, 5);
  const newOutcome = await guard.restore(createSession, newPlan.actions);
  check(
    'a delete through a replaced parent is skipped',
    newOutcome.skipped.includes(created) && newOutcome.deleted.length === 0,
    JSON.stringify(newOutcome),
  );
  const otherBody = await readFile(join(newOutside, 'created.txt'), 'utf8').catch((error) =>
    error?.code === 'ENOENT' ? 'MISSING' : Promise.reject(error),
  );
  check('and the other directory keeps its file', otherBody === 'SOMEONE_ELSE', otherBody);
}

console.log('restore verifies the open file and its parent (RF-04)');
async function snapshotsWithoutNoFollow() {
  const url = new URL('../dsh-bridge/lib/file-snapshots.js?no-follow-unavailable', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'node:fs' || context.parentURL !== url) return next(specifier, context);
      const source = `import fs from 'node:fs';
        export const { O_NOFOLLOW, O_NONBLOCK, ...constants } = fs.constants;`;
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    },
  });
  try {
    return (await import(url)).FileSnapshots;
  } finally {
    hooks.deregister();
  }
}

for (const [platform, Store] of [['native', FileSnapshots], ['without O_NOFOLLOW', await snapshotsWithoutNoFollow()]]) {
  const manager = new Store({ rootDir: root, warn: (line) => warnings.push(line) });
  const session = `restore-handle-${platform}`;
  const file = join(root, `${session}.txt`);
  await writeFile(file, 'ORIGINAL');
  await manager.capture({ sessionId: session, anchorSeq: 8, callId: 'before', path: file });
  await manager.commit({ sessionId: session, callId: 'before' }, {});
  await writeFile(file, 'LONGER AFTER EDIT');
  const { actions } = await manager.planRestore(session, 8);
  const index = manager.journalPath(session);
  const journal = await readFile(index);
  const backup = join(manager.objectsDir(session), actions[0].backup);
  const original = { ...fs.promises };
  const missingIdentity = new Map([['leaf-no-ino', '文件路径'], ['handle-no-ino', '文件句柄'], ['directory-no-ino', '父目录']]);
  for (const kind of ['opened-file', 'after-rescue', 'handle-after-rescue', 'directory', 'non-file', 'create-race', 'delete-race', 'link-after-open', ...missingIdentity.keys()]) {
    let opened = false;
    let rescued = false;
    let mutations = 0;
    const different = (info) => Object.assign(Object.create(info), { ino: typeof info.ino === 'bigint' ? info.ino + 1n : info.ino + 1 });
    fs.promises.lstat = async (path, ...args) => {
      const info = await original.lstat(path, ...args);
      if (path !== file) return info;
      if (kind === 'non-file') return { isFile: () => false };
      if (kind === 'link-after-open' && opened) return { isFile: () => false, isSymbolicLink: () => true };
      if (kind === 'leaf-no-ino') return Object.assign(Object.create(info), { ino: 0n });
      if (kind === 'create-race') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return rescued && ['after-rescue', 'delete-race'].includes(kind) ? different(info) : info;
    };
    fs.promises.stat = async (path, ...args) => {
      const info = await original.stat(path, ...args);
      if (kind === 'directory-no-ino' && path === dirname(file)) return Object.assign(Object.create(info), { ino: 0n });
      return kind === 'directory' && opened && path === dirname(file) ? different(info) : info;
    };
    fs.promises.open = async (path, flags, ...args) => {
      if (path !== file) return original.open(path, flags, ...args);
      opened = true;
      const expectedNoFollow = platform === 'native' ? fs.constants.O_NOFOLLOW ?? 0 : 0;
      if ((flags & fs.constants.O_TRUNC) || (flags & fs.constants.O_NOFOLLOW) !== expectedNoFollow) mutations += 1;
      if (kind === 'create-race') {
        if (!(flags & fs.constants.O_EXCL) || !(flags & fs.constants.O_CREAT)) mutations += 1;
        throw Object.assign(new Error('appeared'), { code: 'EEXIST' });
      }
      const handle = await original.open(path, fs.constants.O_RDONLY);
      const inspect = handle.stat.bind(handle);
      handle.stat = async (...options) => {
        const info = await inspect(...options);
        if (kind === 'handle-no-ino') return Object.assign(Object.create(info), { ino: 0n });
        return kind === 'opened-file' || (kind === 'handle-after-rescue' && rescued) ? different(info) : info;
      };
      for (const method of ['write', 'writeFile', 'truncate', 'chmod']) handle[method] = async () => { mutations += 1; };
      return handle;
    };
    for (const method of ['writeFile', 'unlink', 'chmod']) {
      fs.promises[method] = async (path, ...args) => {
        if (path === file) {
          mutations += 1;
          return;
        }
        const result = await original[method](path, ...args);
        if (method === 'writeFile' && dirname(path) === manager.rescueDir(session)) rescued = true;
        return result;
      };
    }
    syncBuiltinESMExports();
    try {
      const outcome = await manager.restore(session, kind === 'delete-race' ? [{ ...actions[0], backup: null }] : actions);
      const safe = mutations === 0 && !outcome.restored.length && !outcome.deleted.length;
      if (missingIdentity.has(kind)) {
        const failure = outcome.failed[0];
        check(`${platform}: ${kind} names the unreliable identity and keeps retry material`, safe
          && failure?.path === file && failure.error.includes(missingIdentity.get(kind)) && failure.error.includes('ino')
          && await readFile(file, 'utf8') === 'LONGER AFTER EDIT'
          && (await readFile(index)).equals(journal) && await readFile(backup, 'utf8') === 'ORIGINAL', JSON.stringify(outcome));
      } else {
        check(`${platform}: ${kind} is skipped without a mutation`, safe && outcome.skipped.includes(file)
          && (kind === 'non-file' ? !opened : opened)
          && (!['after-rescue', 'handle-after-rescue', 'delete-race'].includes(kind) || rescued)
          && !outcome.failed.length, JSON.stringify(outcome));
      }
    } finally {
      for (const method of ['lstat', 'stat', 'open', 'writeFile', 'unlink', 'chmod']) fs.promises[method] = original[method];
      syncBuiltinESMExports();
    }
  }
  for (const change of ['larger', 'same-size', 'same-timestamps']) {
    const remove = change === 'same-size';
    const revised = change === 'larger' ? 'NEWER AND LONGER AFTER EDIT' : 'NEWER AFTER EDIT!';
    if (change === 'same-timestamps') {
      const frozen = await original.lstat(file, { bigint: true });
      fs.promises.lstat = async (target, ...args) => target === file ? frozen : original.lstat(target, ...args);
      fs.promises.open = async (target, ...args) => {
        const handle = await original.open(target, ...args);
        if (target === file) handle.stat = async () => frozen;
        return handle;
      };
    }
    fs.promises.writeFile = async (path, ...args) => {
      await original.writeFile(path, ...args);
      if (dirname(path) !== manager.rescueDir(session)) return;
      await original.writeFile(file, revised);
      if (remove) await utimes(file, new Date(1000), new Date(1000));
    };
    syncBuiltinESMExports();
    try {
      const outcome = await manager.restore(session, remove ? [{ ...actions[0], backup: null }] : actions);
      check(`${platform}: in-place edit during rescue blocks ${remove ? 'deletion' : 'overwrite'} (${change})`,
        outcome.skipped.includes(file) && !outcome.failed.length && !outcome.restored.length && !outcome.deleted.length
        && await readFile(file, 'utf8') === revised && await readFile(outcome.rescue[0], 'utf8') === 'LONGER AFTER EDIT'
        && (await readFile(index)).equals(journal) && await readFile(backup, 'utf8') === 'ORIGINAL', JSON.stringify(outcome));
    } finally {
      for (const method of ['lstat', 'open', 'writeFile']) fs.promises[method] = original[method];
      syncBuiltinESMExports();
      await writeFile(file, 'LONGER AFTER EDIT');
    }
  }
  const result = await manager.restore(session, actions);
  check(`${platform}: regular handle restores and truncates, rescuing the complete edit`, result.restored.includes(file)
    && await readFile(file, 'utf8') === 'ORIGINAL' && await readFile(result.rescue[0], 'utf8') === 'LONGER AFTER EDIT');
  await rm(file);
  const recreated = await manager.restore(session, actions);
  check(`${platform}: exclusively recreates a missing regular file`, recreated.restored.includes(file)
    && await readFile(file, 'utf8') === 'ORIGINAL');
  const removed = await manager.restore(session, [{ ...actions[0], backup: null }]);
  check(`${platform}: rescues a regular file before deleting it`, removed.deleted.includes(file)
    && !existsSync(file) && await readFile(removed.rescue[0], 'utf8') === 'ORIGINAL');
}

console.log('directories the tool created below the captured anchor are not a change');
{
  // Positive control for the identity check above: a file created in a brand-new
  // subdirectory has its capture anchored one level up, and the restore must
  // still delete it — refusing every deeper directory would be a regression.
  const session = 'new-directory';
  const base = join(root, 'new-directory-base');
  await mkdir(base, { recursive: true });
  const created = join(base, 'sub', 'file.txt');
  const manager = new FileSnapshots({ rootDir: join(root, 'new-directory-state'), warn: (line) => warnings.push(line) });
  await manager.capture({ sessionId: session, anchorSeq: 5, callId: 'created-under-new-dir', path: created });
  await manager.commit({ sessionId: session, callId: 'created-under-new-dir' }, { isError: false });
  await mkdir(dirname(created), { recursive: true });
  await writeFile(created, 'AGENT_CREATED', 'utf8');
  const plan = await manager.planRestore(session, 5);
  const outcome = await manager.restore(session, plan.actions);
  check(
    'a file created under a new directory is still deleted',
    !existsSync(created) && outcome.deleted.includes(created) && outcome.skipped.length === 0,
    JSON.stringify(outcome),
  );
}

console.log('a capture that could not be read is journaled as a skip (BF-03)');
{
  const session = 'capture-failure';
  const file = join(root, 'capture-failure.txt');
  await writeFile(file, 'BASE', 'utf8');
  const failing = new FileSnapshots({ rootDir: join(root, 'capture-failure-state'), warn: (line) => warnings.push(line) });
  const realReadFile = fs.promises.readFile;
  fs.promises.readFile = async (path, ...args) => {
    if (String(path) === file) {
      const error = new Error('injected read failure');
      error.code = 'EIO';
      throw error;
    }
    return realReadFile.call(fs.promises, path, ...args);
  };
  syncBuiltinESMExports();
  let captured;
  try {
    captured = await failing.capture({ sessionId: session, anchorSeq: 5, callId: 'read-fail', path: file });
  } finally {
    fs.promises.readFile = realReadFile;
    syncBuiltinESMExports();
  }
  check(
    'the capture reports the failure instead of claiming a backup',
    captured.ok === true && /read failed/.test(captured.skipped ?? ''),
    JSON.stringify(captured),
  );
  await failing.commit({ sessionId: session, callId: 'read-fail' }, { isError: false });
  const plan = await failing.planRestore(session, 5);
  check(
    'and a rewind reports the path unrecoverable with that reason',
    plan.actions.length === 0
      && (plan.unrecoverable ?? []).some((entry) => entry.path === file && /read failed/.test(entry.reason)),
    JSON.stringify(plan),
  );
}

console.log('capture order is bound to the bytes that were read (BF-02)');
{
  const session = 'read-order';
  const file = join(root, 'read-order.txt');
  await writeFile(file, 'BASE', 'utf8');
  const ordered = new FileSnapshots({ rootDir: join(root, 'read-order-state'), warn: (line) => warnings.push(line) });
  const realReadFile = fs.promises.readFile;
  let reads = 0;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  let releaseFirst;
  const release = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  fs.promises.readFile = async (path, ...args) => {
    if (String(path) === file) {
      reads += 1;
      if (reads === 1) {
        markStarted();
        await release;
      }
    }
    return realReadFile.call(fs.promises, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    // The first capture's read is held open, like a slow read in the real race.
    const first = ordered
      .capture({ sessionId: session, pendingKey: 'p1', anchorSeq: 5, callId: 'c1', path: file })
      .then(async () => {
        await writeFile(file, 'AFTER_FIRST', 'utf8');
      });
    await started;
    const second = ordered
      .capture({ sessionId: session, pendingKey: 'p2', anchorSeq: 5, callId: 'c2', path: file })
      .then(async () => {
        await writeFile(file, 'AFTER_SECOND', 'utf8');
      });
    // A real delay, not a microtask: without per-path serialisation the second
    // capture reads the file immediately even though the first number is in
    // flight — the shape that made `planRestore` pick a newer pre-image (BF-02).
    await new Promise((resolve) => setTimeout(resolve, 50));
    check('a second capture of one path does not read while the first read is in flight', reads === 1, `${reads} read(s)`);
    releaseFirst();
    await Promise.all([first, second]);
  } finally {
    fs.promises.readFile = realReadFile;
    syncBuiltinESMExports();
  }
  await ordered.commit({ sessionId: session, pendingKey: 'p1', callId: 'c1' }, { isError: false });
  await ordered.commit({ sessionId: session, pendingKey: 'p2', callId: 'c2' }, { isError: false });
  const plan = await ordered.planRestore(session, 5);
  await ordered.restore(session, plan.actions);
  check('the earliest capture (the one that read first) wins', (await readFile(file, 'utf8')) === 'BASE', await readFile(file, 'utf8'));
}

console.log('a delete of a file that never appeared is not a partial restore');
{
  const session = 'already-absent';
  const outcome = await snapshots.restore(session, [{ path: join(root, 'never-created.txt'), backup: null, mode: null }]);
  check(
    'an already-absent delete is a no-op, not a skipped restore',
    outcome.skipped.length === 0 && (outcome.alreadyAbsent ?? []).length === 1 && outcome.failed.length === 0,
    JSON.stringify(outcome),
  );
}

console.log('deduplicated objects');
{
  const a = join(root, 'same-a.txt');
  const b = join(root, 'same-b.txt');
  await writeFile(a, 'identical', 'utf8');
  await writeFile(b, 'identical', 'utf8');
  const dedupe = new FileSnapshots({ rootDir: join(root, 'dedupe') });
  await dedupe.capture({ sessionId: 's', anchorSeq: 1, callId: 'a', path: a });
  await dedupe.commit({ sessionId: 's', callId: 'a' }, { isError: false });
  await dedupe.capture({ sessionId: 's', anchorSeq: 1, callId: 'b', path: b });
  await dedupe.commit({ sessionId: 's', callId: 'b' }, { isError: false });
  const journal = await dedupe.readJournal('s');
  check('two records share one object', journal.entries.length === 2 && journal.entries[0].backup === journal.entries[1].backup);
  const objects = await readdir(join(root, 'dedupe', encodeURIComponent('s'), 'objects'));
  check('only one object file exists', objects.length === 1, JSON.stringify(objects));
}

console.log('rescue copies from separate rewinds are not overwritten');
{
  const session = 'rescue-check';
  const file = join(root, 'rescue-target.txt');
  await writeFile(file, 'A', 'utf8');
  await snapshots.capture({ sessionId: session, anchorSeq: 5, callId: 'c1', path: file });
  await snapshots.commit({ sessionId: session, callId: 'c1' }, { isError: false });
  await writeFile(file, 'B', 'utf8');
  const first = await snapshots.planRestore(session, 5);
  await snapshots.restore(session, first.actions);
  await writeFile(file, 'C', 'utf8');
  const second = await snapshots.planRestore(session, 5);
  await snapshots.restore(session, second.actions);
  const rescues = await readdir(join(root, encodeURIComponent(session), 'rescue'));
  check('two rewinds produce two rescue copies', rescues.length === 2, JSON.stringify(rescues));
  const rescueBodies = await Promise.all(
    rescues.map((name) => readFile(join(root, encodeURIComponent(session), 'rescue', name), 'utf8')),
  );
  check(
    'and both contain real pre-restore content',
    rescueBodies.includes('B') && rescueBodies.includes('C'),
    JSON.stringify(rescueBodies),
  );
}

console.log('rescue copies are unique even inside one millisecond');
{
  const session = 'rescue-same-ms';
  const file = join(root, 'rescue-same-ms.txt');
  await writeFile(file, 'A', 'utf8');
  await snapshots.capture({ sessionId: session, anchorSeq: 5, callId: 'ms1', path: file });
  await snapshots.commit({ sessionId: session, callId: 'ms1' }, { isError: false });
  await writeFile(file, 'B', 'utf8');
  // Pin the clock so both rewinds provably land in the same millisecond: that is
  // the window the old name format collided in, and leaving it to chance made this
  // a 1-in-10 flake instead of a test. Restored in `finally` so the checks below
  // still see the real clock.
  //
  // This is the assertion that catches the original defect: with a counter local to
  // `restore()` the second copy is named `<ts>-1-…` again and overwrites the first,
  // leaving one file holding 'C' and 'B' gone forever.
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const firstMs = await snapshots.planRestore(session, 5);
    await snapshots.restore(session, firstMs.actions);
    await writeFile(file, 'C', 'utf8');
    const secondMs = await snapshots.planRestore(session, 5);
    await snapshots.restore(session, secondMs.actions);
  } finally {
    Date.now = realNow;
  }
  const msDir = join(root, encodeURIComponent(session), 'rescue');
  const msFiles = (await readdir(msDir)).sort();
  check('same-millisecond rewinds produce two rescue copies', msFiles.length === 2, JSON.stringify(msFiles));
  const msBodies = await Promise.all(msFiles.map((name) => readFile(join(msDir, name), 'utf8')));
  check(
    'both same-millisecond copies keep their own pre-restore content',
    msBodies.includes('B') && msBodies.includes('C'),
    JSON.stringify(msBodies),
  );
}

console.log('journal writes are serialised under parallel tool commits');
{
  const session = 'queue-check';
  const firstFile = join(root, 'queue-a.txt');
  const secondFile = join(root, 'queue-b.txt');
  await writeFile(firstFile, 'one', 'utf8');
  await writeFile(secondFile, 'two', 'utf8');
  await snapshots.capture({ sessionId: session, anchorSeq: 7, callId: 'q1', path: firstFile });
  await snapshots.capture({ sessionId: session, anchorSeq: 7, callId: 'q2', path: secondFile });
  // Both commits race, like two editing tools finishing in the same instant.
  await Promise.all([
    snapshots.commit({ sessionId: session, callId: 'q1' }, { isError: false }),
    snapshots.commit({ sessionId: session, callId: 'q2' }, { isError: false }),
  ]);
  const journal = await snapshots.readJournal(session);
  check('parallel commits produce two readable journal lines', journal.entries.length === 2 && journal.skippedLines === 0, JSON.stringify(journal));
}

console.log('a slow owner does not stall an independent restore (O-RF-01)');
for (const stage of ['append', 'abandoned']) {
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const slow = { sessionId: `slow-${stage}`, callId: 'slow', anchorSeq: 10, path: join(root, `${stage}-slow`) };
  const fast = { sessionId: `fast-${stage}`, callId: 'fast', anchorSeq: 20, path: join(root, `${stage}-fast`) };
  await writeFile(slow.path, 'before');
  await manager.capture(slow);
  await writeFile(slow.path, 'edited');
  await writeFile(fast.path, 'fast');
  const method = stage === 'append' ? 'appendFile' : 'readFile';
  const original = fs.promises[method];
  let start;
  let release;
  const started = new Promise((resolve) => { start = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  fs.promises[method] = async (path, ...args) => {
    if (path === (stage === 'append' ? manager.journalPath(slow.sessionId) : slow.path)) {
      start();
      await blocked;
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  if (stage === 'abandoned') manager.abandonSession(slow.sessionId);
  const work = stage === 'append' ? manager.commit(slow, {}) : manager.settleAbandoned();
  let timer;
  try {
    await Promise.race([started, work.then(() => { throw new Error(`did not intercept ${stage}`); })]);
    let sameOwnerDone = false;
    const sameOwner = manager.planRestore(slow.sessionId, 10).then((plan) => {
      sameOwnerDone = true;
      return plan;
    });
    const independent = (async () => {
      await manager.capture(fast);
      await manager.commit(fast, {});
      return manager.planRestore(fast.sessionId, 20);
    })();
    const result = await Promise.race([independent, new Promise((resolve) => { timer = setTimeout(resolve, 2000); })]);
    check(`independent capture, commit and plan finish during ${stage}`, result?.actions[0]?.path === fast.path);
    check(`same owner still waits for ${stage}`, !sameOwnerDone);
    release();
    const [waiting, other] = await Promise.all([sameOwner, independent]);
    check(`both plans keep their own path after ${stage}`, waiting.actions[0]?.path === slow.path && other.actions[0]?.path === fast.path);
  } finally {
    clearTimeout(timer);
    release();
    await work;
    fs.promises[method] = original;
    syncBuiltinESMExports();
  }
}

console.log('unreferenced objects are collected');
{
  const session = 'gc-check';
  const file = join(root, 'gc-target.txt');
  await writeFile(file, 'keep-me', 'utf8');
  const gc = new FileSnapshots({ rootDir: root, warn: (line) => warnings.push(line), gcGraceMs: 0 });
  await gc.capture({ sessionId: session, anchorSeq: 9, callId: 'g1', path: file });
  await gc.commit({ sessionId: session, callId: 'g1' }, { isError: false });
  const objectsDir = join(root, encodeURIComponent(session), 'objects');
  await writeFile(join(objectsDir, 'deadbeefdeadbeef'), 'orphan', 'utf8');
  // Age the orphan explicitly rather than assuming a just-written file has
  // `mtime <= Date.now()`. The GC keeps any object whose mtime is inside the
  // grace window (`Date.now() - mtimeMs < gcGraceMs`), which is the safe
  // direction — but a CI runner whose clock steps back (NTP correction) or a
  // filesystem whose timestamps run slightly ahead makes a fresh file compare
  // as recent even with `gcGraceMs: 0`, so this case failed over collection it
  // never exercised: 2026-10-27 Sync upstream gate, 54/56,
  // `{"removed":0,"keptRecent":1}` and `["c1a66b9d…","deadbeefdeadbeef"]`.
  // The case is "an unreferenced object *verified old* is removed", so make it
  // old. (The grace-period case below still covers the fresh-file guard.)
  const old = new Date(Date.now() - 60_000);
  await utimes(join(objectsDir, 'deadbeefdeadbeef'), old, old);
  const collected = await gc.collectGarbage(session);
  const left = await readdir(objectsDir);
  check('one unreferenced object is removed', collected.removed === 1, JSON.stringify(collected));
  check('the referenced object is kept', left.length === 1, JSON.stringify(left));

  // A capture whose journal line is still in flight must survive GC.
  const pendingFile = join(root, 'gc-pending.txt');
  await writeFile(pendingFile, 'not-committed-yet', 'utf8');
  await gc.capture({ sessionId: session, anchorSeq: 10, callId: 'g2', path: pendingFile });
  const pendingBackup = [...gc.pending.values()].find((entry) => typeof entry?.backup === 'string')?.backup;
  await gc.collectGarbage(session);
  check(
    'an uncommitted capture protects its object',
    typeof pendingBackup === 'string' && existsSync(join(objectsDir, pendingBackup)),
    String(pendingBackup),
  );
  gc.discard({ sessionId: session, callId: 'g2' });

  // A just-written unreferenced object is protected by the grace period.
  const young = new FileSnapshots({ rootDir: root, warn: (line) => warnings.push(line) });
  await writeFile(join(objectsDir, 'feedfacefeedface'), 'young', 'utf8');
  const swept = await young.collectGarbage(session);
  check(
    'a freshly written unreferenced object is kept (race guard)',
    swept.keptRecent >= 1 && existsSync(join(objectsDir, 'feedfacefeedface')),
    JSON.stringify(swept),
  );
}

console.log('a capture that fails after the read still reaches the rewind (BF-01)');
{
  // The tool has already read the bytes when the object store fails, but it is
  // still going to run and change the file. The old catch-all returned
  // `ok:false`, dropped the pending entry and wrote only stderr: no journal
  // line, so a rewind planned nothing and told the user "no files changed".
  // Each case below fails at a different post-read step.
  const cases = [
    {
      label: 'the object directory cannot be created',
      session: 'post-read-mkdir',
      prepare: async (stateRoot, sessionDir) => {
        await mkdir(sessionDir, { recursive: true });
        await writeFile(join(sessionDir, 'objects'), 'occupied by a file', 'utf8');
      },
      reason: /capture failed.*EEXIST/,
    },
    {
      label: 'the object cannot be written (read-only store)',
      session: 'post-read-write',
      prepare: async (stateRoot, sessionDir) => {
        await mkdir(join(sessionDir, 'objects'), { recursive: true });
        await chmod(join(sessionDir, 'objects'), 0o500);
      },
      cleanup: async (stateRoot, sessionDir) => {
        await chmod(join(sessionDir, 'objects'), 0o700);
      },
      reason: /capture failed.*EACCES/,
    },
  ];
  for (const testCase of cases) {
    const stateRoot = join(root, `post-read-${testCase.session}`);
    const file = join(root, `post-read-${testCase.session}.txt`);
    await writeFile(file, 'ORIGINAL', 'utf8');
    const failing = new FileSnapshots({ rootDir: stateRoot, warn: (line) => warnings.push(line) });
    const sessionDir = join(stateRoot, encodeURIComponent(testCase.session));
    await testCase.prepare(stateRoot, sessionDir);
    let captured;
    try {
      captured = await failing.capture({ sessionId: testCase.session, anchorSeq: 5, callId: 'c1', path: file });
    } finally {
      await testCase.cleanup?.(stateRoot, sessionDir);
    }
    check(
      `a capture where ${testCase.label} reports a skip`,
      captured.ok === true && testCase.reason.test(captured.skipped ?? ''),
      JSON.stringify(captured),
    );
    // The tool succeeded anyway and the file really changed.
    await writeFile(file, 'CHANGED', 'utf8');
    await failing.commit({ sessionId: testCase.session, callId: 'c1' }, { isError: false });
    const journal = await failing.readJournal(testCase.session);
    check(
      `…and the skip is durable in the journal (${testCase.label})`,
      journal.entries.length === 1 && typeof journal.entries[0]?.skip === 'string',
      JSON.stringify(journal.entries),
    );
    const plan = await failing.planRestore(testCase.session, 5);
    check(
      `…and the rewind reports it unrecoverable instead of "no files changed" (${testCase.label})`,
      plan.actions.length === 0
        && plan.unrecoverable.some((entry) => entry.path === file && testCase.reason.test(entry.reason)),
      JSON.stringify(plan),
    );
  }

  // The third post-read step: the parent identity cannot be resolved. Its
  // failure is injected at `realpath` (used only by `#captureIdentity`).
  {
    const session = 'post-read-identity';
    const stateRoot = join(root, 'post-read-identity');
    const dir = join(root, 'post-read-identity-dir');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'file.txt');
    await writeFile(file, 'ORIGINAL', 'utf8');
    const failing = new FileSnapshots({ rootDir: stateRoot, warn: (line) => warnings.push(line) });
    const realRealpath = fs.promises.realpath;
    fs.promises.realpath = async (path, ...args) => {
      if (String(path) === dir) {
        const error = new Error('injected realpath failure');
        error.code = 'EIO';
        throw error;
      }
      return realRealpath.call(fs.promises, path, ...args);
    };
    syncBuiltinESMExports();
    let captured;
    try {
      captured = await failing.capture({ sessionId: session, anchorSeq: 5, callId: 'identity', path: file });
    } finally {
      fs.promises.realpath = realRealpath;
      syncBuiltinESMExports();
    }
    check(
      'a capture whose parent identity cannot be resolved reports a skip',
      captured.ok === true && /capture failed.*injected realpath failure/.test(captured.skipped ?? ''),
      JSON.stringify(captured),
    );
    await writeFile(file, 'CHANGED', 'utf8');
    await failing.commit({ sessionId: session, callId: 'identity' }, { isError: false });
    const plan = await failing.planRestore(session, 5);
    check(
      'and the rewind reports the path unrecoverable',
      plan.actions.length === 0 && plan.unrecoverable.some((entry) => entry.path === file),
      JSON.stringify(plan),
    );
  }

  // A journal append that fails has nowhere durable to put the line. The
  // in-memory ledger is the last resort, and it must also protect the object:
  // that object is the only retry material left while the process lives.
  {
    const session = 'journal-append-failure';
    const stateRoot = join(root, 'journal-append-failure-state');
    const file = join(root, 'journal-append-failure.txt');
    await writeFile(file, 'ORIGINAL', 'utf8');
    const failing = new FileSnapshots({ rootDir: stateRoot, warn: (line) => warnings.push(line) });
    const realAppendFile = fs.promises.appendFile;
    fs.promises.appendFile = async (path, ...args) => {
      if (String(path).endsWith('journal.jsonl')) {
        const error = new Error('injected ENOSPC');
        error.code = 'ENOSPC';
        throw error;
      }
      return realAppendFile.call(fs.promises, path, ...args);
    };
    syncBuiltinESMExports();
    try {
      await failing.capture({ sessionId: session, anchorSeq: 5, callId: 'append-fail', path: file });
      await writeFile(file, 'CHANGED', 'utf8');
      await failing.commit({ sessionId: session, callId: 'append-fail' }, { isError: false });
    } finally {
      fs.promises.appendFile = realAppendFile;
      syncBuiltinESMExports();
    }
    const journal = await failing.readJournal(session);
    check('a journal append failure leaves no durable line', journal.entries.length === 0, JSON.stringify(journal.entries));
    check(
      '…but it is reported on stderr',
      warnings.some((line) => /could not record a file snapshot/.test(line)),
      JSON.stringify(warnings.slice(-2)),
    );
    const plan = await failing.planRestore(session, 5);
    check(
      '…and the rewind still reports the path unrecoverable (in-memory ledger)',
      plan.actions.length === 0
        && plan.unrecoverable.some((entry) => entry.path === file && /not recorded/.test(entry.reason)),
      JSON.stringify(plan),
    );
    const objectsDir = join(stateRoot, encodeURIComponent(session), 'objects');
    const objectName = (await readdir(objectsDir))[0];
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(join(objectsDir, objectName), old, old);
    const collected = await failing.collectGarbage(session);
    check(
      '…and the unrecorded object is kept as retry material',
      collected.removed === 0 && existsSync(join(objectsDir, objectName)),
      JSON.stringify(collected),
    );
  }
}

console.log('partial journal writes do not absorb the next record');
for (const next of ['tool', 'boundary', 'boundary-skip']) {
  const sessionId = `partial-${next}`;
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const path = join(root, `${sessionId}.txt`);
  const journal = manager.journalPath(sessionId);
  const initial = { path, sessionId, anchorSeq: 10, callId: 'initial' };
  await writeFile(path, 'before');
  await manager.capture(initial);
  await writeFile(path, 'edited');
  await manager.commit(initial, {});
  const failed = { ...initial, anchorSeq: 15, callId: 'partial' };
  await manager.capture(failed);
  await writeFile(path, 'after partial');
  const { appendFile } = fs.promises;
  fs.promises.appendFile = async (file, line, ...options) => {
    if (file !== journal) return appendFile(file, line, ...options);
    await appendFile(file, line.slice(0, 13), ...options);
    throw new Error('partial append');
  };
  syncBuiltinESMExports();
  try {
    await manager.commit(failed, {});
  } finally {
    fs.promises.appendFile = appendFile;
    syncBuiltinESMExports();
  }
  const damaged = await readFile(journal, 'utf8');
  const writer = next === 'tool' ? manager : new FileSnapshots({ rootDir: root, warn() {}, maxFileBytes: next === 'boundary-skip' ? 1 : 64 });
  if (next === 'tool') {
    const later = { ...initial, anchorSeq: 20, callId: 'later' };
    await writer.capture(later);
    await writer.commit(later, {});
  } else {
    await writer.reconcileTracked(sessionId, 20);
  }
  await writeFile(path, 'latest');
  const reader = new FileSnapshots({ rootDir: root });
  const { entries, skippedLines } = await reader.readJournal(sessionId);
  const plan = await reader.planRestore(sessionId, 20);
  check(`${next} preserves a partial line and isolates the next entry after reopen`, skippedLines === 1
    && !damaged.endsWith('\n') && (await readFile(journal, 'utf8')).startsWith(`${damaged}\n`)
    && entries.length === 2 && entries[1].anchorSeq === 20 && (entries[1].origin === 'boundary') === (next !== 'tool'));
  if (next === 'boundary-skip') {
    check('the isolated skip remains visible', !plan.actions.length && plan.unrecoverable[0]?.path === path);
  } else {
    const result = await reader.restore(sessionId, plan.actions);
    check(`${next} restores the next good pre-image`, result.restored.includes(path) && await readFile(path, 'utf8') === 'after partial');
  }
  check(`${next} still blocks GC`, await reader.collectGarbage(sessionId).then(() => false, () => true));
}

console.log('unrecorded changes at multiple anchors (RF-03)');
for (const failures of [1, 2]) {
  const session = `unrecorded-${failures}`;
  const file = join(root, `${session}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  await writeFile(file, 'v0');
  const realAppend = fs.promises.appendFile;
  fs.promises.appendFile = async (path, line, ...args) => {
    const anchor = JSON.parse(line).anchorSeq;
    if (anchor <= failures * 10) throw new Error(`failed at ${anchor}`);
    return realAppend(path, line, ...args);
  };
  syncBuiltinESMExports();
  try {
    for (const anchorSeq of [10, 20]) {
      const callId = `edit-${anchorSeq}`;
      await manager.capture({ sessionId: session, anchorSeq, callId, path: file });
      await writeFile(file, `v${anchorSeq / 10}`);
      await manager.commit({ sessionId: session, callId }, {});
    }
  } finally {
    fs.promises.appendFile = realAppend;
    syncBuiltinESMExports();
  }
  const early = await manager.planRestore(session, 10);
  const late = await manager.planRestore(session, 20);
  check(`early failure reported once (${failures} failures)`, early.actions.length === 0
    && early.unrecoverable.length === 1 && early.unrecoverable[0].path === file && early.unrecoverable[0].reason.includes('failed at 10'));
  if (failures === 2) {
    check('late failure has its own reason', late.actions.length === 0 && late.unrecoverable.length === 1
      && late.unrecoverable[0].path === file && late.unrecoverable[0].reason.includes('failed at 20'));
  } else {
    const result = await manager.restore(session, late.actions);
    check('a later successful capture is still usable', !late.unrecoverable.length && result.restored.includes(file)
      && await readFile(file, 'utf8') === 'v1');
  }
  const objects = manager.objectsDir(session);
  const old = new Date(Date.now() - 600_000);
  for (const name of await readdir(objects)) await utimes(join(objects, name), old, old);
  const reopened = new FileSnapshots({ rootDir: root });
  const replayed = await reopened.planRestore(session, 20);
  check(`failure order survives reopen (${failures} failures)`, JSON.stringify(replayed) === JSON.stringify(late));
  await reopened.collectGarbage(session);
  check(`both aged backups retained (${failures} failures)`, (await readdir(objects)).length === 2);
}

console.log('a retained write commits while the next capture is reading');
{
  const sessionId = 'commit-during-read';
  const path = join(root, `${sessionId}.txt`);
  const manager = new FileSnapshots({ rootDir: root });
  const kept = { sessionId, path, anchorSeq: 10, callId: 'first' };
  const target = { sessionId, path, anchorSeq: 20, callId: 'second' };
  await writeFile(path, 'original');
  await manager.capture(kept);
  const { readFile: read } = fs.promises;
  fs.promises.readFile = async (file, ...args) => {
    const bytes = await read(file, ...args);
    if (file === path) {
      await writeFile(path, 'retained');
      await manager.commit(kept, {});
    }
    return bytes;
  };
  syncBuiltinESMExports();
  try {
    await manager.capture(target);
  } finally {
    fs.promises.readFile = read;
    syncBuiltinESMExports();
  }
  await writeFile(path, 'withdrawn');
  await manager.commit(target, {});
  const reopened = new FileSnapshots({ rootDir: root });
  const plan = await reopened.planRestore(sessionId, 20);
  check('a write during the target read prevents a stale restore', plan.conflicts[0] === path && !plan.actions.length);
}

console.log('a failed kept edit remains a conflict even if its ledger cannot be saved');
{
  const sessionId = 'failed-kept-edit';
  const path = join(root, `${sessionId}.txt`);
  const messages = [];
  const manager = new FileSnapshots({ rootDir: root, warn: line => messages.push(line) });
  const kept = { sessionId, path, anchorSeq: 10, callId: 'kept' };
  const target = { sessionId, path, anchorSeq: 20, callId: 'target' };
  await manager.capture(kept);
  await manager.capture(target);
  await writeFile(path, 'withdrawn');
  await manager.commit(target, {});
  await writeFile(path, 'preserved');
  manager.abandonSession(sessionId);
  const { appendFile, rename } = fs.promises;
  fs.promises.appendFile = async () => { throw new Error('append failed'); };
  fs.promises.rename = async () => { throw new Error('ledger failed'); };
  syncBuiltinESMExports();
  try {
    await manager.settleAbandoned(sessionId);
  } finally {
    Object.assign(fs.promises, { appendFile, rename });
    syncBuiltinESMExports();
  }
  const plan = await manager.planRestore(sessionId, 20);
  check('a failed sidecar write warns and keeps the parked edit in memory', messages.some(line => /ledger failed/.test(line))
    && !plan.actions.length && plan.conflicts[0] === path && await readFile(path, 'utf8') === 'preserved');
  const reopened = new FileSnapshots({ rootDir: root });
  const replay = await reopened.planRestore(sessionId, 20);
  const outcome = await reopened.restore(sessionId, replay.actions);
  check('double failure survives reopening and cannot delete the retained creation', !replay.actions.length
    && replay.conflicts[0] === path && !outcome.deleted.length && await readFile(path, 'utf8') === 'preserved', JSON.stringify(replay));
  const earlier = await reopened.planRestore(sessionId, 10);
  check('the unresolved target itself is visible after reopening', !earlier.actions.length
    && earlier.unrecoverable[0]?.path === path && !!earlier.unrecoverable[0].reason);
}

console.log('reopening unresolved writes protects only the affected path');
for (const order of ['kept-first', 'target-first', 'boundary']) {
  const sessionId = `unsettled-${order}`;
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const path = join(root, `${sessionId}.txt`);
  const kept = { sessionId, path, anchorSeq: 10, callId: 'same', pendingKey: 'child:same' };
  const target = { sessionId, path, anchorSeq: 20, callId: 'same' };
  const independent = { ...target, path: `${path}-independent`, callId: 'independent' };
  await writeFile(path, 'initial');
  if (order === 'boundary') {
    const seed = { ...target, anchorSeq: 5, callId: 'seed' };
    await manager.capture(seed);
    await writeFile(path, 'tracked');
    await manager.commit(seed, {});
  }
  if (order !== 'target-first') await manager.capture(kept);
  if (order === 'boundary') {
    await writeFile(path, 'external');
    await manager.reconcileTracked(sessionId, 20);
  } else {
    if (order === 'kept-first') await writeFile(path, 'intermediate');
    await manager.capture(target);
    await writeFile(path, 'withdrawn');
    await manager.commit(target, {});
  }
  if (order === 'target-first') await manager.capture(kept);
  const beforeWrite = new FileSnapshots({ rootDir: root });
  const unresolved = await beforeWrite.planRestore(sessionId, 20);
  check(`${order} has durable evidence before the kept tool writes`, !unresolved.actions.length && unresolved.conflicts[0] === path);
  const pending = manager.pending.get(kept.pendingKey);
  const backup = join(manager.objectsDir(sessionId), pending.backup);
  const original = await readFile(backup);
  await writeFile(path, 'preserved');
  const { appendFile, rename } = fs.promises;
  fs.promises.appendFile = async () => { throw new Error('no journal'); };
  fs.promises.rename = async () => { throw new Error('no ledger'); };
  syncBuiltinESMExports();
  try {
    await manager.commit(kept, {});
  } finally {
    Object.assign(fs.promises, { appendFile, rename });
    syncBuiltinESMExports();
  }
  const restarted = new FileSnapshots({ rootDir: root, gcGraceMs: 0 });
  const old = new Date(Date.now() - 600_000);
  await utimes(backup, old, old);
  await restarted.collectGarbage(sessionId);
  check(`${order} protects the unresolved backup during GC`, existsSync(backup) && (await readFile(backup)).equals(original));
  await writeFile(independent.path, 'before');
  await restarted.capture(independent);
  await writeFile(independent.path, 'after');
  await restarted.commit(independent, {});
  const journal = await restarted.readJournal(sessionId);
  check(`${order} resumes above the pending capture`, journal.entries.at(-1).captureSeq > pending.captureSeq);
  const reopened = new FileSnapshots({ rootDir: root });
  const plan = await reopened.planRestore(sessionId, 20);
  const result = await reopened.restore(sessionId, plan.actions);
  check(`${order} skips only the retained edit after another restart`, plan.conflicts.length === 1 && plan.conflicts[0] === path
    && result.restored.length === 1 && result.restored[0] === independent.path
    && await readFile(independent.path, 'utf8') === 'before' && await readFile(path, 'utf8') === 'preserved');
}

console.log('same-byte writes from a retained task survive ambiguous settlement');
for (const finish of ['error', 'abandoned']) {
  for (const change of ['atomic', 'in-place', 'frozen-stat', 'inode-only', 'ctime-only', 'during-read', 'unchanged']) {
    const sessionId = `same-bytes-${finish}-${change}`;
    const path = join(root, `${sessionId}.txt`);
    const manager = new FileSnapshots({ rootDir: root });
    const first = { sessionId, path, anchorSeq: 20, callId: 'create' };
    const kept = { ...first, anchorSeq: 10, callId: 'kept', pendingKey: 'child:kept' };
    const later = { ...first, callId: 'later' };
    await manager.capture(first);
    await writeFile(path, 'B');
    await manager.commit(first, {});
    await manager.capture(kept);
    const { stat, readFile: read } = fs.promises;
    const before = await stat(path, { bigint: true });
    const beforeNumeric = await stat(path);
    if (['atomic', 'frozen-stat'].includes(change)) {
      await manager.capture(later);
      await writeFile(path, 'C');
      await manager.commit(later, {});
    }
    if (change === 'in-place') {
      await writeFile(path, 'B');
      await utimes(path, new Date(1000), new Date(1000));
    } else if (change === 'unchanged') {
      await manager.reconcileTracked(sessionId, 15);
      const other = { ...later, path: `${path}.other` };
      await manager.capture(other);
      await writeFile(other.path, 'independent');
      await manager.commit(other, {});
    } else if (change !== 'during-read') {
      await writeFile(`${path}.new`, 'B');
      await rename(`${path}.new`, path);
    }
    try {
      if (change === 'during-read') {
        fs.promises.readFile = async (file, ...args) => {
          const bytes = await read(file, ...args);
          if (file === path) {
            await writeFile(`${path}.new`, 'B');
            await rename(`${path}.new`, path);
          }
          return bytes;
        };
        syncBuiltinESMExports();
      }
      if (['frozen-stat', 'inode-only', 'ctime-only'].includes(change)) {
        fs.promises.stat = async (file, options) => {
          if (file !== path) return stat(file, options);
          const current = await stat(path, options);
          const frozen = options?.bigint ? before : beforeNumeric;
          if (change === 'ctime-only') return Object.assign(Object.create(frozen), options?.bigint
            ? { ctimeNs: frozen.ctimeNs + 1n } : { ctimeMs: frozen.ctimeMs + 1 });
          return Object.assign(Object.create(frozen), { ino: change === 'inode-only' ? current.ino : frozen.ino });
        };
        syncBuiltinESMExports();
      }
      if (finish === 'error') await manager.commit(kept, { isError: true });
      else {
        manager.abandonSession('child');
        await manager.settleAbandoned(sessionId);
      }
    } finally {
      Object.assign(fs.promises, { stat, readFile: read });
      syncBuiltinESMExports();
    }
    const reopened = new FileSnapshots({ rootDir: root });
    const plan = await reopened.planRestore(sessionId, 20);
    const result = await reopened.restore(sessionId, plan.actions);
    if (change === 'unchanged') {
      const { entries } = await reopened.readJournal(sessionId);
      check(`${finish} leaves a genuinely unchanged capture out of the journal`, !plan.conflicts.length
        && result.deleted.includes(path) && entries.some(entry => entry.origin === 'boundary')
        && !entries.some(entry => entry.callId === kept.callId));
    } else {
      check(`${finish} protects identical bytes after ${change}`, !plan.actions.length && plan.conflicts[0] === path
        && !result.deleted.length && !result.restored.length && await readFile(path, 'utf8') === 'B', JSON.stringify(plan));
    }
  }
}

console.log('transient cleanup failures cannot revive a proven non-write');
for (const marker of ['file', 'ledger']) {
  for (const finish of ['error', 'abandoned', 'discard']) {
    const sessionId = `no-write-${finish}-${marker}`;
    const path = join(root, `${sessionId}.txt`);
    const manager = new FileSnapshots({ rootDir: root, warn() {} });
    const kept = { sessionId, path, anchorSeq: 10, callId: 'kept' };
    const later = { ...kept, anchorSeq: 20, callId: 'later' };
    await writeFile(path, 'original');
    const { unlink, rename } = fs.promises;
    let failures = 0;
    let settling = false;
    try {
      fs.promises.unlink = async file => {
        if (marker === 'file' && file.includes('pending-') && !failures) {
          failures += 1;
          throw new Error('transient unlink failure');
        }
        return unlink(file);
      };
      fs.promises.rename = async (source, destination) => {
        if (marker === 'ledger' && destination.includes('pending-')) throw new Error('use ledger');
        if (settling && destination.endsWith('unrecorded.json') && !failures) {
          failures += 1;
          throw new Error('transient ledger failure');
        }
        return rename(source, destination);
      };
      syncBuiltinESMExports();
      await manager.capture(kept);
      settling = true;
      if (finish === 'error') await manager.commit(kept, { isError: true });
      else if (finish === 'abandoned') {
        manager.abandonSession(sessionId);
        await manager.settleAbandoned(sessionId);
      } else {
        manager.discard(kept);
        await manager.settle(sessionId);
      }
    } finally {
      Object.assign(fs.promises, { unlink, rename });
      syncBuiltinESMExports();
    }
    await manager.capture(later);
    await writeFile(path, 'later');
    await manager.commit(later, {});
    const reopened = new FileSnapshots({ rootDir: root });
    const plan = await reopened.planRestore(sessionId, 20);
    const result = await reopened.restore(sessionId, plan.actions);
    check(`${finish} survives one failed ${marker} cleanup`, failures === 1 && !plan.conflicts.length
      && !plan.unrecoverable.length && result.restored[0] === path && await readFile(path, 'utf8') === 'original');
  }
}

console.log('settled captures never prevent safe recovery on reopen');
for (const finish of ['commit', 'discard', 'error', 'abandoned', 'cleanup-failed', 'legacy']) {
  const sessionId = `settled-${finish}`;
  const path = join(root, `${sessionId}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const kept = { sessionId, path, anchorSeq: 10, callId: 'reused' };
  const target = { ...kept, anchorSeq: 20 };
  await writeFile(path, 'before');
  await manager.capture(kept);
  if (finish === 'discard') {
    manager.discard(kept);
    await manager.settle(sessionId);
  } else if (finish === 'abandoned') {
    manager.abandonSession(sessionId);
    await manager.settleAbandoned(sessionId);
  } else if (finish === 'error') {
    await manager.commit(kept, { isError: true });
  } else {
    await writeFile(path, 'retained');
    const { unlink } = fs.promises;
    try {
      if (finish === 'cleanup-failed') {
        fs.promises.unlink = async () => { throw new Error('cleanup failed'); };
        syncBuiltinESMExports();
      }
      await manager.commit(kept, {});
    } finally {
      fs.promises.unlink = unlink;
      syncBuiltinESMExports();
    }
  }
  const expected = await readFile(path);
  await manager.capture(target);
  await writeFile(path, 'withdrawn');
  await manager.commit(target, {});
  if (finish === 'legacy') {
    const journal = manager.journalPath(sessionId);
    const lines = (await readFile(journal, 'utf8')).trim().split('\n').map(line => {
      const entry = JSON.parse(line);
      delete entry.intentId;
      return JSON.stringify(entry);
    });
    await writeFile(journal, `${lines.join('\n')}\n`);
  }
  const reopened = new FileSnapshots({ rootDir: root });
  const plan = await reopened.planRestore(sessionId, 20);
  const result = await reopened.restore(sessionId, plan.actions);
  check(`${finish} allows a later recovery with the same call id`, !plan.conflicts.length && !plan.unrecoverable.length
    && result.restored[0] === path && (await readFile(path)).equals(expected));
}

for (const operation of ['prune', 'trim']) {
  for (const marker of ['file', 'ledger']) {
    const sessionId = `cleanup-${operation}-${marker}`;
    const path = join(root, `${sessionId}.txt`);
    const session = () => new FileSnapshots({ rootDir: root, warn() {} });
    const manager = session();
    const input = { sessionId, path, anchorSeq: 20, callId: 'old' };
    const { unlink, rename } = fs.promises;
    const rewrite = () => operation === 'prune' ? session().prune(sessionId, 10, 0) : session().trim(sessionId, 30);
    let committing = false;
    try {
      fs.promises.unlink = async file => {
        if (marker === 'file' && file.includes('pending-')) throw new Error('cleanup refused');
        return unlink(file);
      };
      fs.promises.rename = async (source, destination) => {
        if (marker === 'ledger' && destination.includes('pending-')) throw new Error('no sidecar');
        if (committing && destination.endsWith('unrecorded.json')) throw new Error('cleanup refused');
        return rename(source, destination);
      };
      syncBuiltinESMExports();
      check(`${operation} ${marker} can register a write`, (await manager.capture(input)).ok);
      committing = true;
      await writeFile(path, 'committed');
      await manager.commit(input, {});
      const original = await readFile(manager.journalPath(sessionId));
      const rejected = await rewrite().then(() => false, () => true);
      check(`${operation} ${marker} preserves the settlement if cleanup still fails`, rejected
        && original.equals(await readFile(manager.journalPath(sessionId))));
    } finally {
      Object.assign(fs.promises, { unlink, rename });
      syncBuiltinESMExports();
    }
    const report = await rewrite();
    const reopened = session();
    const later = { ...input, anchorSeq: 40, callId: 'later' };
    await reopened.capture(later);
    await writeFile(path, 'later');
    await reopened.commit(later, {});
    const plan = await session().planRestore(sessionId, 40);
    const result = await session().restore(sessionId, plan.actions);
    check(`${operation} ${marker} cannot turn a settled edit into a conflict on restart`, report.dropped === 1
      && !plan.conflicts.length && !plan.unrecoverable.length && result.restored[0] === path
      && await readFile(path, 'utf8') === 'committed');
  }
}

console.log('tool admission requires durable evidence');
for (const mode of ['blocked', 'blocked-skip', 'fallback', 'fallback-failed', 'fallback-discard']) {
  const sessionId = `admission-${mode}`;
  const path = join(root, `${sessionId}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const kept = { sessionId, path, anchorSeq: 10, callId: 'kept' };
  const target = { ...kept, anchorSeq: 20, callId: 'target' };
  await writeFile(path, 'before');
  await manager.capture(target);
  await writeFile(path, 'withdrawn');
  await manager.commit(target, {});
  if (mode === 'blocked-skip') manager.maxFileBytes = 1;
  const { rename, appendFile } = fs.promises;
  fs.promises.rename = async (source, destination) => {
    if (mode.startsWith('blocked') || destination.includes('pending-')) throw new Error('pending write refused');
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  try {
    const capture = await manager.capture(kept);
    if (mode.startsWith('blocked')) {
      check(`${mode} refuses execution without a pending record or ledger`, !capture.ok && !!capture.error && !manager.pending.size);
    } else {
      const provisional = await new FileSnapshots({ rootDir: root }).planRestore(sessionId, 20);
      check(`${mode} admits a write only with durable fallback`, capture.ok && provisional.conflicts[0] === path && !provisional.actions.length);
      if (mode === 'fallback-discard') {
        manager.discard(kept);
        await manager.settle(sessionId);
      } else {
        await writeFile(path, 'preserved');
        if (mode === 'fallback-failed') {
          fs.promises.rename = async () => { throw new Error('ledger failed'); };
          fs.promises.appendFile = async () => { throw new Error('journal failed'); };
          syncBuiltinESMExports();
        }
        await manager.commit(kept, {});
      }
    }
  } finally {
    Object.assign(fs.promises, { rename, appendFile });
    syncBuiltinESMExports();
  }
  const reopened = new FileSnapshots({ rootDir: root });
  const plan = await reopened.planRestore(sessionId, 20);
  const full = await reopened.planRestore(sessionId, 10);
  if (mode.startsWith('blocked') || mode === 'fallback-discard') {
    check(`${mode} leaves no phantom conflict`, plan.actions[0]?.path === path && !plan.conflicts.length && !full.unrecoverable.length);
  } else {
    check(`${mode} preserves the later edit across restart`, !plan.actions.length && plan.conflicts[0] === path
      && (mode === 'fallback-failed' ? full.unrecoverable[0]?.path === path : full.actions[0]?.path === path));
  }
}

{
  const sessionId = 'admission-skipped-fallback';
  const path = join(root, `${sessionId}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const toolInput = { sessionId, path, anchorSeq: 10, callId: 'read-failed' };
  await writeFile(path, 'before');
  const { readFile: read, rename } = fs.promises;
  fs.promises.readFile = async (file, ...args) => {
    if (file === path) throw new Error('cannot read pre-image');
    return read(file, ...args);
  };
  fs.promises.rename = async (source, destination) => {
    if (destination.includes('pending-')) throw new Error('cannot persist marker');
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  let capture;
  try {
    capture = await manager.capture(toolInput);
  } finally {
    Object.assign(fs.promises, { readFile: read, rename });
    syncBuiltinESMExports();
  }
  const pending = await new FileSnapshots({ rootDir: root }).planRestore(sessionId, 10);
  check('a durable ledger permits a skipped capture with no pre-image', capture.ok && /cannot read pre-image/.test(capture.skipped)
    && pending.unrecoverable[0]?.path === path && !pending.actions.length);
  await writeFile(path, 'permitted');
  await manager.commit(toolInput, {});
  const reopened = await new FileSnapshots({ rootDir: root }).planRestore(sessionId, 10);
  check('the settled skip preserves its capture error after reopen', !reopened.actions.length
    && /cannot read pre-image/.test(reopened.unrecoverable[0]?.reason) && await readFile(path, 'utf8') === 'permitted');
}

console.log('failed boundary observations reach the restore plan (O-RF-03)');
for (const failed of [false, true]) {
  const sessionId = `kept-boundary-${failed}`;
  const path = join(root, `${sessionId}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  const target = { sessionId, path, anchorSeq: 20, callId: 'withdrawn' };
  await writeFile(path, 'before');
  await manager.capture(target);
  await writeFile(path, 'after');
  await manager.commit(target, {});
  const { appendFile } = fs.promises;
  try {
    if (failed) {
      fs.promises.appendFile = async () => { throw new Error('boundary append failed'); };
      syncBuiltinESMExports();
    }
    const stats = await manager.reconcileTracked(sessionId, 10);
    check(`later boundary observation was exercised (failed=${failed})`, failed ? stats.failed === 1 : stats.recorded === 1);
  } finally {
    fs.promises.appendFile = appendFile;
    syncBuiltinESMExports();
  }
  const reopened = new FileSnapshots({ rootDir: root });
  const plan = await reopened.planRestore(sessionId, 20);
  const result = await reopened.restore(sessionId, plan.actions);
  check(`later boundary observation does not block restore (failed=${failed})`, !plan.conflicts.length
    && result.restored.includes(path) && await readFile(path, 'utf8') === 'before');
}

for (const fault of ['lstat', 'sequence', 'lstat-and-append']) {
  const session = `boundary-${fault}`;
  const path = join(root, `${session}.txt`);
  const manager = new FileSnapshots({ rootDir: root, warn() {} });
  await writeFile(path, 'original');
  await manager.capture({ sessionId: session, path, anchorSeq: 10, callId: 'edit' });
  await writeFile(path, 'edited');
  await manager.commit({ sessionId: session, callId: 'edit' }, {});
  const { lstat, appendFile } = fs.promises;
  if (fault === 'sequence') {
    manager.beginOwner(session);
    const read = manager.readJournal.bind(manager);
    let reads = 0;
    manager.readJournal = async (...args) => {
      if (++reads === 2) throw new Error('sequence failure');
      return read(...args);
    };
  } else {
    fs.promises.lstat = async (file, ...args) => {
      if (file === path) throw new Error('lstat failure');
      return lstat(file, ...args);
    };
    if (fault === 'lstat-and-append') fs.promises.appendFile = async () => { throw new Error('append failure'); };
  }
  syncBuiltinESMExports();
  try {
    await manager.reconcileTracked(session, 20);
  } finally {
    Object.assign(fs.promises, { lstat, appendFile });
    syncBuiltinESMExports();
  }
  const reader = fault === 'lstat-and-append' ? manager : new FileSnapshots({ rootDir: root });
  const plan = await reader.planRestore(session, 20);
  check(`${fault} is reported for the known path`, plan.actions.length === 0 && plan.unrecoverable.length === 1
    && plan.unrecoverable[0].path === path && /failure/.test(plan.unrecoverable[0].reason), JSON.stringify(plan));
  const next = await reader.planRestore(session, 30);
  check(`${fault} does not leak into the next target`, !next.actions.length && !next.unrecoverable.length);
  if (fault === 'lstat-and-append') {
    const reopened = new FileSnapshots({ rootDir: root });
    const persisted = await reopened.planRestore(session, 20);
    check('a failed boundary remains visible on reopen', persisted.unrecoverable[0]?.path === path);
  }
}

console.log('a write that landed before its result was an error keeps its pre-image (BF-02)');
{
  // DSH's editing tools publish atomically, then the caller's cancellation can
  // rewrite the completed body to ABORTED. `commit` used to drop every pending
  // entry on `isError`, so that pre-image was lost and a later rewind silently
  // left the file modified.
  const session = 'is-error-after-write';
  const file = join(root, 'is-error-after-write.txt');
  await writeFile(file, 'ORIGINAL', 'utf8');
  const snap = new FileSnapshots({ rootDir: join(root, 'is-error-after-write-state'), warn: (line) => warnings.push(line) });
  await snap.capture({ sessionId: session, anchorSeq: 5, callId: 'late-error', path: file });
  await writeFile(file, 'CHANGED', 'utf8');
  await snap.commit({ sessionId: session, callId: 'late-error' }, { isError: true });
  const journal = await snap.readJournal(session);
  check(
    'a write that landed before the error result is still journaled',
    journal.entries.length === 1 && journal.entries[0].backup !== null,
    JSON.stringify(journal.entries),
  );
  const plan = await snap.planRestore(session, 5);
  const outcome = await snap.restore(session, plan.actions);
  check(
    '…and the rewind restores the pre-write content',
    outcome.failed.length === 0 && (await readFile(file, 'utf8')) === 'ORIGINAL',
    JSON.stringify(outcome),
  );

  // The creation shape: the capture recorded "absent", the file appeared anyway.
  const createSession = 'is-error-after-create';
  const created = join(root, 'is-error-after-create.txt');
  const creator = new FileSnapshots({ rootDir: join(root, 'is-error-after-create-state'), warn: (line) => warnings.push(line) });
  await creator.capture({ sessionId: createSession, anchorSeq: 5, callId: 'late-create', path: created });
  await writeFile(created, 'CREATED', 'utf8');
  await creator.commit({ sessionId: createSession, callId: 'late-create' }, { isError: true });
  const createJournal = await creator.readJournal(createSession);
  check(
    'a creation that landed before the error result is journaled as absent',
    createJournal.entries.length === 1 && createJournal.entries[0].backup === null,
    JSON.stringify(createJournal.entries),
  );
  const createPlan = await creator.planRestore(createSession, 5);
  await creator.restore(createSession, createPlan.actions);
  check('…and the rewind deletes it', existsSync(created) === false);
}

console.log('a corrupt content object is never written back (BF-03)');
{
  const session = 'corrupt-object';
  const stateRoot = join(root, 'corrupt-object-state');
  const file = join(root, 'corrupt-object.txt');
  await writeFile(file, 'ORIGINAL-CONTENT', 'utf8');
  const snap = new FileSnapshots({ rootDir: stateRoot, warn: (line) => warnings.push(line) });
  await snap.capture({ sessionId: session, anchorSeq: 5, callId: 'corrupt', path: file });
  await snap.commit({ sessionId: session, callId: 'corrupt' }, { isError: false });
  await writeFile(file, 'AGENT-WROTE-THIS', 'utf8');
  const journal = await snap.readJournal(session);
  const backup = journal.entries[0]?.backup;
  // A half-written object from an ENOSPC/crash (or external corruption): it
  // exists under the right name but its bytes are not the captured content.
  await writeFile(join(stateRoot, encodeURIComponent(session), 'objects', backup), 'ORIG', 'utf8');
  const plan = await snap.planRestore(session, 5);
  const outcome = await snap.restore(session, plan.actions);
  check(
    'a truncated snapshot object is reported as a failed restore',
    outcome.failed.length === 1 && outcome.failed[0].path === file && /corrupt/.test(outcome.failed[0].error),
    JSON.stringify(outcome),
  );
  check(
    'and the user file keeps its current content',
    (await readFile(file, 'utf8')) === 'AGENT-WROTE-THIS',
    await readFile(file, 'utf8'),
  );
  check(
    'and no rescue copy is claimed for a restore that never wrote',
    outcome.rescue.length === 0,
    JSON.stringify(outcome.rescue),
  );

  // The length check above only covers the truncated shape. A same-length object
  // with different bytes passes it and can only be caught by the content hash —
  // the branch this case exists to pin (the mutation that disables the hash check
  // must turn this red, which the truncated fixture alone did not do).
  const hashSession = 'corrupt-object-same-size';
  const hashStateRoot = join(root, 'corrupt-object-same-size-state');
  const hashFile = join(root, 'corrupt-object-same-size.txt');
  await writeFile(hashFile, 'ORIGINAL-CONTENT', 'utf8');
  const hashSnap = new FileSnapshots({ rootDir: hashStateRoot, warn: (line) => warnings.push(line) });
  await hashSnap.capture({ sessionId: hashSession, anchorSeq: 5, callId: 'corrupt-hash', path: hashFile });
  await hashSnap.commit({ sessionId: hashSession, callId: 'corrupt-hash' }, { isError: false });
  await writeFile(hashFile, 'AGENT-WROTE-THIS', 'utf8');
  const hashJournal = await hashSnap.readJournal(hashSession);
  const hashBackup = hashJournal.entries[0]?.backup;
  const hashObject = join(hashStateRoot, encodeURIComponent(hashSession), 'objects', hashBackup);
  // Same byte length (16), different bytes: the truncated fixture above cannot
  // reach the hash branch.
  await writeFile(hashObject, 'XXXXXXXXXXXXXXXX', 'utf8');
  const hashPlan = await hashSnap.planRestore(hashSession, 5);
  const hashOutcome = await hashSnap.restore(hashSession, hashPlan.actions);
  check(
    'a same-length tampered object is reported as a failed restore (content hash)',
    hashOutcome.failed.length === 1
      && hashOutcome.failed[0].path === hashFile
      && /corrupt \(content hash/.test(hashOutcome.failed[0].error),
    JSON.stringify(hashOutcome.failed),
  );
  check(
    'and the user file is not overwritten with the tampered bytes',
    (await readFile(hashFile, 'utf8')) === 'AGENT-WROTE-THIS',
    await readFile(hashFile, 'utf8'),
  );
  check(
    'and no rescue copy is claimed for the tampered object',
    hashOutcome.rescue.length === 0 && hashOutcome.restored.length === 0,
    JSON.stringify({ rescue: hashOutcome.rescue, restored: hashOutcome.restored }),
  );
}

console.log('a size change is detected without re-reading the file (R1)');
{
  // `#pendingChanged` used to read and hash the *current* file for every isError
  // result. The captured pre-image is capped at `maxFileBytes`, but the tool may
  // have replaced it with a much larger file, so that read is unbounded. A length
  // difference already proves the content changed; the full read is only needed
  // when the lengths match. Assert the cheap path is actually taken.
  const session = 'is-error-size-change';
  const file = join(root, 'is-error-size-change.txt');
  await writeFile(file, 'SMALL', 'utf8');
  const snap = new FileSnapshots({ rootDir: join(root, 'is-error-size-change-state'), warn: (line) => warnings.push(line) });
  await snap.capture({ sessionId: session, anchorSeq: 5, callId: 'size-change', path: file });
  await writeFile(file, 'MUCH-LARGER-CONTENT-THAN-BEFORE', 'utf8');
  const realReadFile = fs.promises.readFile;
  let reads = 0;
  fs.promises.readFile = async (path, ...args) => {
    if (String(path) === file) reads += 1;
    return realReadFile.call(fs.promises, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    await snap.commit({ sessionId: session, callId: 'size-change' }, { isError: true });
  } finally {
    fs.promises.readFile = realReadFile;
    syncBuiltinESMExports();
  }
  check('a different byte length is detected without reading the file', reads === 0, `${reads} read(s)`);
  const journal = await snap.readJournal(session);
  check(
    '…and the landed write is still journaled',
    journal.entries.length === 1 && journal.entries[0].backup !== null,
    JSON.stringify(journal.entries),
  );
}

console.log('a plan waits for a closing snapshot another caller is settling (R4)');
{
  // The teardown path claims a parked snapshot and journals it asynchronously. A
  // rewind planning at that moment must not read the journal before that line
  // lands: the old `settleAbandoned` deleted the entry from the parked map before
  // awaiting, so a concurrent `settle()` saw an empty map and returned early —
  // `planRestore` then produced an empty plan while the line landed just after.
  const session = 'abandon-race';
  const file = join(root, 'abandon-race.txt');
  // Same length on purpose: a length difference is now decided by the cheap stat
  // path (R1), and this case needs the change check to reach its `readFile` so the
  // in-flight window is deterministic.
  await writeFile(file, 'BEFORE', 'utf8');
  const racing = new FileSnapshots({ rootDir: join(root, 'abandon-race-state'), warn: (line) => warnings.push(line) });
  await racing.capture({ sessionId: session, anchorSeq: 5, callId: 'race', path: file });
  await writeFile(file, 'AFTERX', 'utf8');
  racing.abandonSession(session);
  const realReadFile = fs.promises.readFile;
  let releaseRead;
  let markReadStarted;
  const readStarted = new Promise((resolve) => {
    markReadStarted = resolve;
  });
  const readRelease = new Promise((resolve) => {
    releaseRead = resolve;
  });
  fs.promises.readFile = async (path, ...args) => {
    if (String(path) === file) {
      markReadStarted();
      await readRelease;
    }
    return realReadFile.call(fs.promises, path, ...args);
  };
  syncBuiltinESMExports();
  let planDuring;
  try {
    // Teardown side claims the parked entry and blocks inside the change check.
    const settling = racing.settleAbandoned();
    await readStarted;
    // A rewind plans while that claim is in flight.
    const planning = racing.planRestore(session, 5);
    // Give the unfixed implementation time to return early (it would see an
    // empty parked map); the fixed one must stay blocked on the in-flight claim.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseRead();
    planDuring = await planning;
    await settling;
  } finally {
    fs.promises.readFile = realReadFile;
    syncBuiltinESMExports();
  }
  check(
    'a plan made while a closing snapshot is settling still sees the path',
    planDuring.actions.length === 1 && planDuring.unrecoverable.length === 0,
    JSON.stringify(planDuring),
  );
  const journal = await racing.readJournal(session);
  check('and the line is durable afterwards', journal.entries.length === 1, JSON.stringify(journal.entries));
}

console.log('human-message boundaries preserve external changes to tracked files (plan B)');
{
  // (a) The tool edits A at anchor 1, then bash rewrites it before anchor 2.
  // Rewinding to 2 must keep the bash content; rewinding to 1 must still bring
  // back the tool's pre-image.
  const session = 'boundary-keep-bash';
  const stateRoot = join(root, 'boundary-keep-bash-state');
  const file = join(root, 'boundary-keep-bash.txt');
  await writeFile(file, 'TOOL-PRE', 'utf8');
  const snap = new FileSnapshots({ rootDir: stateRoot, warn: (line) => warnings.push(line) });
  await snap.capture({ sessionId: session, anchorSeq: 1, callId: 'tool-1', path: file });
  await writeFile(file, 'TOOL-POST', 'utf8');
  await snap.commit({ sessionId: session, callId: 'tool-1' }, { isError: false });
  await writeFile(file, 'BASH-EDIT', 'utf8');
  const stats = await snap.reconcileTracked(session, 2);
  const journalAfterBoundary = await snap.readJournal(session);
  const boundary = journalAfterBoundary.entries.find((entry) => entry.anchorSeq === 2 && entry.path === file);
  check(
    'a boundary re-check records the external change once',
    stats.recorded === 1 && stats.failed === 0 && stats.skipped === 0,
    JSON.stringify(stats),
  );
  check(
    'and the record is marked origin=boundary with a recheck callId',
    boundary?.origin === 'boundary' && /^recheck-2-/.test(boundary?.callId ?? ''),
    JSON.stringify(boundary),
  );
  const boundaryObject = boundary === undefined
    ? undefined
    : join(stateRoot, encodeURIComponent(session), 'objects', boundary.backup);
  check(
    'the boundary record stores the bash edit as its pre-image',
    boundaryObject !== undefined && (await readFile(boundaryObject, 'utf8')) === 'BASH-EDIT',
    String(boundaryObject),
  );
  const planEarly = await snap.planRestore(session, 1);
  const earlyObject = planEarly.actions.find((entry) => entry.path === file)?.backup;
  check(
    'rewinding to the tool anchor still restores the tool pre-image',
    earlyObject !== undefined
      && (await readFile(join(stateRoot, encodeURIComponent(session), 'objects', earlyObject), 'utf8')) === 'TOOL-PRE',
    String(earlyObject),
  );
  // (e) Same disk state on the next boundary is not recorded again.
  const again = await snap.reconcileTracked(session, 3);
  check(
    'a boundary with no change records nothing (recorded 0)',
    again.recorded === 0 && again.unchanged >= 1 && (await snap.readJournal(session)).entries.length === journalAfterBoundary.entries.length,
    JSON.stringify(again),
  );
  // (P3-4) The boundary pre-image must actually be selected by planRestore
  // even when a later external change is on disk. Without the boundary record
  // the target-2 plan would be empty for this path, so this fails if the record
  // is missing; the body check also rejects picking the later bash content
  // ('BASH-AFTER-BOUNDARY') or the tool pre-image ('TOOL-PRE').
  await writeFile(file, 'BASH-AFTER-BOUNDARY', 'utf8');
  const planBoundary = await snap.planRestore(session, 2);
  const boundaryAction = planBoundary.actions.find((entry) => entry.path === file);
  const boundaryActionBody = boundaryAction === undefined
    ? undefined
    : await readFile(join(stateRoot, encodeURIComponent(session), 'objects', boundaryAction.backup), 'utf8');
  check(
    'planRestore(boundary) selects the boundary pre-image after a later external change',
    boundaryAction?.backup === boundary?.backup && boundaryActionBody === 'BASH-EDIT',
    JSON.stringify({ action: boundaryAction, body: boundaryActionBody }),
  );
  // Restore the disk state so the later "unchanged" case below is measured on
  // the same content the boundary recorded (the assertion above already proved
  // a later write is not selected by planRestore).
  await writeFile(file, 'BASH-EDIT', 'utf8');

  // (b) A file no editing tool ever touched is never tracked, no matter how
  // often an external process rewrites it.
  const untouched = join(root, 'boundary-untouched.txt');
  await writeFile(untouched, 'ORIGINAL', 'utf8');
  await writeFile(untouched, 'EXTERNAL', 'utf8');
  const beforeUntouched = (await snap.readJournal(session)).entries.length;
  const untouchedStats = await snap.reconcileTracked(session, 2);
  const untouchedPlan = await snap.planRestore(session, 2);
  check(
    'a file no editing tool ever touched never becomes a tracked path',
    (await snap.trackedPaths(session)).has(untouched) === false
      && untouchedStats.recorded === 0
      && untouchedPlan.actions.every((entry) => entry.path !== untouched),
    JSON.stringify({ stats: untouchedStats, actions: untouchedPlan.actions.map((entry) => entry.path) }),
  );
  check(
    'and re-checking an unchanged tracked file adds no line',
    (await snap.readJournal(session)).entries.length === beforeUntouched,
    `${beforeUntouched} entries`,
  );

  // (c) A tracked file deleted by an external process gets a backup:null
  // boundary; rewinding to it asks for a delete and finds nothing to delete.
  const deleteSession = 'boundary-external-delete';
  const deleteFile = join(root, 'boundary-external-delete.txt');
  await writeFile(deleteFile, 'PRE', 'utf8');
  const deleted = new FileSnapshots({ rootDir: join(root, 'boundary-external-delete-state'), warn: (line) => warnings.push(line) });
  await deleted.capture({ sessionId: deleteSession, anchorSeq: 1, callId: 'tool-del', path: deleteFile });
  await writeFile(deleteFile, 'POST', 'utf8');
  await deleted.commit({ sessionId: deleteSession, callId: 'tool-del' }, { isError: false });
  await rm(deleteFile, { force: true });
  const deleteStats = await deleted.reconcileTracked(deleteSession, 2);
  const deletePlan = await deleted.planRestore(deleteSession, 2);
  const deleteAction = deletePlan.actions.find((entry) => entry.path === deleteFile);
  check(
    'an externally deleted tracked file records a backup:null boundary',
    deleteStats.recorded === 1 && deleteAction !== undefined && deleteAction.backup === null,
    JSON.stringify({ stats: deleteStats, plan: deletePlan }),
  );
  const deleteOutcome = await deleted.restore(deleteSession, deletePlan.actions);
  check(
    'and the rewind reports it as already absent, not as a failed restore',
    deleteOutcome.alreadyAbsent.includes(deleteFile) && deleteOutcome.failed.length === 0,
    JSON.stringify(deleteOutcome),
  );

  // (d) An external change that cannot be snapshotted is a boundary skip, and
  // planRestore must report the path instead of restoring a wrong pre-image.
  const bigSession = 'boundary-oversize';
  const bigFile = join(root, 'boundary-oversize.txt');
  await writeFile(bigFile, 'PRE', 'utf8');
  const tight = new FileSnapshots({ rootDir: join(root, 'boundary-oversize-state'), maxFileBytes: 8, warn: (line) => warnings.push(line) });
  await tight.capture({ sessionId: bigSession, anchorSeq: 1, callId: 'tool-big', path: bigFile });
  await writeFile(bigFile, 'POST', 'utf8');
  await tight.commit({ sessionId: bigSession, callId: 'tool-big' }, { isError: false });
  await writeFile(bigFile, 'X'.repeat(64), 'utf8');
  const bigStats = await tight.reconcileTracked(bigSession, 2);
  const bigPlan = await tight.planRestore(bigSession, 2);
  check(
    'an external change over the size cap is a boundary skip',
    bigStats.recorded === 1 && bigStats.skipped === 1 && (await tight.trackedPaths(bigSession)).has(bigFile),
    JSON.stringify(bigStats),
  );
  check(
    'and planRestore reports that path unrecoverable',
    bigPlan.actions.length === 0
      && bigPlan.unrecoverable.some((entry) => entry.path === bigFile && /larger than/.test(entry.reason)),
    JSON.stringify(bigPlan),
  );

  const dirSession = 'boundary-non-regular';
  const dirFile = join(root, 'boundary-non-regular.txt');
  await writeFile(dirFile, 'PRE', 'utf8');
  const dirSnap = new FileSnapshots({ rootDir: join(root, 'boundary-non-regular-state'), warn: (line) => warnings.push(line) });
  await dirSnap.capture({ sessionId: dirSession, anchorSeq: 1, callId: 'tool-dir', path: dirFile });
  await writeFile(dirFile, 'POST', 'utf8');
  await dirSnap.commit({ sessionId: dirSession, callId: 'tool-dir' }, { isError: false });
  await rm(dirFile, { force: true });
  await mkdir(dirFile);
  const dirStats = await dirSnap.reconcileTracked(dirSession, 2);
  const dirPlan = await dirSnap.planRestore(dirSession, 2);
  check(
    'a tracked path turned into a non-regular file is a boundary skip',
    dirStats.recorded === 1 && dirStats.skipped === 1,
    JSON.stringify(dirStats),
  );
  check(
    'and planRestore reports not-a-regular-file unrecoverable',
    dirPlan.actions.length === 0
      && dirPlan.unrecoverable.some((entry) => entry.path === dirFile && entry.reason === 'not-a-regular-file'),
    JSON.stringify(dirPlan),
  );

  // (P3-1) A tracked file replaced by a symlink must never be read through: the
  // boundary re-check records a durable skip and `objects/` stays free of the
  // link target's contents (which could be outside the workspace).
  const linkSession = 'boundary-symlink';
  const linkRoot = join(root, 'boundary-symlink-state');
  const secret = join(root, 'boundary-symlink-secret.txt');
  const linkFile = join(root, 'boundary-symlink.txt');
  await writeFile(secret, 'SECRET', 'utf8');
  await writeFile(linkFile, 'PRE', 'utf8');
  const linkSnap = new FileSnapshots({ rootDir: linkRoot, warn: (line) => warnings.push(line) });
  await linkSnap.capture({ sessionId: linkSession, anchorSeq: 1, callId: 'tool-link', path: linkFile });
  await writeFile(linkFile, 'POST', 'utf8');
  await linkSnap.commit({ sessionId: linkSession, callId: 'tool-link' }, { isError: false });
  await rm(linkFile, { force: true });
  await symlink(secret, linkFile);
  const linkStats = await linkSnap.reconcileTracked(linkSession, 2);
  const linkJournal = await linkSnap.readJournal(linkSession);
  const linkBoundary = linkJournal.entries.find((entry) => entry.anchorSeq === 2 && entry.path === linkFile);
  const secretHash = createHash('sha256').update('SECRET').digest('hex');
  const objectNames = await readdir(join(linkRoot, encodeURIComponent(linkSession), 'objects'));
  check(
    'a tracked path replaced by a symlink is a boundary skip with no object for the link target',
    linkStats.recorded === 1 && linkStats.skipped === 1
      && linkBoundary?.skip === 'not-a-regular-file'
      && linkBoundary?.backup === undefined
      && objectNames.includes(secretHash) === false,
    JSON.stringify({ stats: linkStats, boundary: linkBoundary, objectNames }),
  );
  const linkPlan = await linkSnap.planRestore(linkSession, 2);
  check(
    'and planRestore reports the symlink path unrecoverable',
    linkPlan.actions.length === 0
      && linkPlan.unrecoverable.some((entry) => entry.path === linkFile && entry.reason === 'not-a-regular-file'),
    JSON.stringify(linkPlan),
  );

  // (P3-2) A middle-generation row that carries captureSeq but no
  // captureOrderVersion has no provable order: it must rank below a versioned
  // capture instead of being trusted by its (larger) number. The disk matches
  // the versioned row, so a correct comparison records nothing; the old
  // number-first comparison picked the unversioned row and recorded a spurious
  // boundary.
  const orderSession = 'boundary-order-version';
  const orderRoot = join(root, 'boundary-order-version-state');
  const orderDir = join(orderRoot, encodeURIComponent(orderSession));
  await mkdir(orderDir, { recursive: true });
  const orderFile = join(root, 'boundary-order-version.txt');
  await writeFile(orderFile, 'VERSIONED', 'utf8');
  const versionedHash = createHash('sha256').update('VERSIONED').digest('hex');
  const middleHash = createHash('sha256').update('MIDDLE').digest('hex');
  const orderLines = [
    JSON.stringify({
      anchorSeq: 1,
      captureSeq: 1,
      captureOrderVersion: 1,
      path: orderFile,
      backup: versionedHash,
      mode: 0o644,
    }),
    JSON.stringify({
      anchorSeq: 2,
      captureSeq: 99,
      path: orderFile,
      backup: middleHash,
      mode: 0o644,
    }),
  ].join('\n');
  await writeFile(join(orderDir, 'journal.jsonl'), `${orderLines}\n`, 'utf8');
  const orderSnap = new FileSnapshots({ rootDir: orderRoot, warn: (line) => warnings.push(line) });
  const orderStats = await orderSnap.reconcileTracked(orderSession, 3);
  check(
    'a captureSeq without captureOrderVersion is not trusted; the versioned capture stays newest',
    orderStats.recorded === 0 && orderStats.unchanged === 1,
    JSON.stringify(orderStats),
  );

  // (f) A journal written before capture ordering existed has no
  // captureSeq/captureOrderVersion: it must still compare by the recorded
  // backup hash and record a proper numbered boundary line.
  const legacySession = 'boundary-legacy';
  const legacyRoot = join(root, 'boundary-legacy-state');
  const legacyDir = join(legacyRoot, encodeURIComponent(legacySession));
  await mkdir(legacyDir, { recursive: true });
  const legacyFile = join(root, 'boundary-legacy.txt');
  await writeFile(legacyFile, 'LEGACY-OLD', 'utf8');
  const legacyHash = createHash('sha256').update('LEGACY-OLD').digest('hex');
  await writeFile(
    join(legacyDir, 'journal.jsonl'),
    `${JSON.stringify({ anchorSeq: 1, path: legacyFile, backup: legacyHash, mode: 0o644 })}\n`,
    'utf8',
  );
  await writeFile(legacyFile, 'LEGACY-NEW', 'utf8');
  const legacy = new FileSnapshots({ rootDir: legacyRoot, warn: (line) => warnings.push(line) });
  const legacyStats = await legacy.reconcileTracked(legacySession, 2);
  const legacyJournal = await legacy.readJournal(legacySession);
  const legacyBoundary = legacyJournal.entries.find((entry) => entry.anchorSeq === 2 && entry.path === legacyFile);
  check(
    'a legacy journal line (no captureSeq/captureOrderVersion) is compared by its backup hash',
    legacyStats.recorded === 1 && legacyJournal.entries.length === 2 && legacyBoundary?.origin === 'boundary',
    JSON.stringify({ stats: legacyStats, entries: legacyJournal.entries }),
  );
  const legacyObject = legacyBoundary === undefined
    ? undefined
    : join(legacyRoot, encodeURIComponent(legacySession), 'objects', legacyBoundary.backup);
  check(
    'and its boundary pre-image is the current disk content',
    legacyObject !== undefined && (await readFile(legacyObject, 'utf8')) === 'LEGACY-NEW',
    String(legacyObject),
  );
}

await rm(root, { recursive: true, force: true });
const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
