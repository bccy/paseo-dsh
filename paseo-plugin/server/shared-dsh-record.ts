/**
 * The shared `dsh` child outlives the plugin process that spawned it, briefly.
 *
 * Paseo's host stops a plugin process with a **2 s** soft budget and then SIGTERMs
 * it (`@getpaseo/server` `plugins/runtime.js`: `SOFT_SHUTDOWN_TIMEOUT_MS = 2000`,
 * `stopPlugin`), while this plugin's own teardown is bounded by
 * `SESSION_CLOSE_TIMEOUT_MS` (10 s, `dsh-process.ts`) + `RELEASE_TIMEOUT_MS`
 * (5 s, `provider.ts`). A reload can therefore land while the old plugin process
 * is still inside `close()`, killed before its `#shutdownPool()` ever reached the
 * shared child. The child is then orphaned — DSH's `exitOnStdinEnd` makes it exit
 * on the closed stdin pipe, but only after the running agents are disposed, and
 * DSH's profile-level `webserver` keeps the profile's **fixed** listener port
 * bound for that whole window.
 *
 * A successor spawned into that window dies at profile boot with
 * `listen EADDRINUSE … webserver (required)`, which the user sees as "the first
 * session open after a reload fails, and works seconds later".
 *
 * The pool's in-process accounting cannot see this: the orphan's owner is a
 * different OS process. So the owner records the child in `$DSH_HOME/paseo/`
 * (not `/tmp`: it must survive the plugin process and be per-DSH-home), and a
 * spawn first waits — **bounded** — for that recorded child to exit.
 *
 * Three rules keep the record from becoming a lock or a lie:
 *
 * 1. **A record is only trusted when it provably names a live `dsh` of this
 *    profile.** `pid` alone is not identity: pids are reused. The record carries
 *    the process's own start identity (Linux `/proc/<pid>/stat` field 22, macOS
 *    `ps -o lstart=`, Windows `Win32_Process.CreationDate`) and its command
 *    line, and a pid whose identity disagrees is a reused pid, not our child.
 * 2. **Timing out is a loud failure, never a silent kill.** The wait never
 *    signals a process it does not own: the recorded pid may belong to another
 *    user's or another home's daemon. The caller turns the result into an error
 *    naming the pid, and the user decides.
 * 3. **Clearing is pid-guarded.** A successor that spawned its own child owns the
 *    same path, so an old owner waking up must not delete the successor's record.
 *
 * Windows has neither `/proc` nor `ps`: the start identity and the command line
 * are read through a shell (`Get-CimInstance Win32_Process`, see
 * {@link observeWindows}), which is a cold .NET start per invocation. Because the
 * reclaim wait polls `inspect` every 100 ms, the Windows probe answers liveness
 * with the cheap `kill(pid, 0)` first and caches one observation per pid for a
 * couple of seconds — that caching is what keeps a reload from spawning dozens of
 * PowerShell processes (see {@link systemProcessProbe}).
 *
 * @module dsh-paso/server/shared-dsh-record
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateProfileName } from "./bootstrap";

/** Subdirectory of `$DSH_HOME` this plugin owns (`bootstrap.ts` writes the profile elsewhere). */
const STATE_DIR = "paseo";

/** File-name stem of the record, under {@link STATE_DIR}; the profile name is appended. */
const RECORD_FILE_STEM = "shared-dsh";

/** Format version of the record; a record of another version is read as unknown. */
const RECORD_VERSION = 1;

/**
 * How long a spawn waits for the previous plugin process's shared child to exit.
 *
 * Bounded on purpose: a successor must not hang forever behind a wedged child.
 * 10 s covers DSH's own bounded teardown by a wide margin (measured: an idle
 * child is gone ~230 ms after SIGTERM/EOF; a child with live agents is bound by
 * the same 10 s `SESSION_CLOSE_TIMEOUT_MS` the plugin uses per session) while
 * still being finite. Override with `DSH_PASEO_SHARED_DSH_WAIT_MS`; a value that
 * is not a positive integer is ignored (a bad override must not disable the
 * wait by accident).
 */
export const SHARED_DSH_WAIT_MS = 10_000;

/** Poll interval while waiting; short enough that a fast exit costs no visible time. */
const WAIT_POLL_MS = 100;

/**
 * How long a **verified orphan** gets to exit on its own before it is signalled.
 *
 * The common reload case is a child finishing its in-flight turns after stdin EOF
 * (measured 2.29 s), so most reloads never reach the signal path at all: wait a
 * little, then get out of the way. Signalling earlier would turn a clean
 * shutdown into a kill in the user's daemon log.
 */
export const RECLAIM_SELF_EXIT_MS = 3_000;

/**
 * How long SIGTERM gets before SIGKILL.
 *
 * SIGTERM is DSH's own exit path (`exitOnStdinEnd` → `disposeAndExit(0)`): the
 * sessions flush their logs on the way out, which is what keeps the reclaimed
 * conversation readable afterwards. Killing harder first would leave the
 * successor with logs whose write lease was never released.
 */
export const RECLAIM_TERM_WAIT_MS = 2_000;

/** How long SIGKILL gets to be reaped; only a process stuck in the kernel survives it. */
export const RECLAIM_KILL_WAIT_MS = 3_000;

/**
 * What one probe of a pid observed.
 *
 * `alive` is the existence answer; `identity` and `commandLine` are best-effort
 * (a permission failure on `/proc/<pid>/cmdline`, or a Windows shell that cannot
 * be run, must not read as "process gone"). `identity` is opaque to callers and
 * only ever compared for equality. `commandLine` is already split into argv the
 * way the platform reports it (Windows: `CommandLineToArgvW` rules, see
 * {@link splitWindowsCommandLine}).
 */
export interface ProcessObservation {
  alive: boolean;
  identity?: string;
  commandLine?: readonly string[];
}

/** How the module looks at another pid; injectable so a check can fake pid reuse. */
export interface ProcessProbe {
  inspect(pid: number): ProcessObservation;
}

/** The on-disk record of the shared child one plugin process spawned. */
export interface SharedDshRecord {
  version: number;
  pid: number;
  /** The child's start identity at spawn time (see {@link ProcessObservation.identity}). */
  identity: string;
  /** The command line's first element, as spawned (used to recognise the process). */
  command: string;
  /** `$DSH_HOME` the child was spawned against. */
  home: string;
  /** DSH profile name the child serves (`--profile <name>`). */
  profile: string;
  /** Pid of the plugin process that spawned it (diagnostics only, never trusted). */
  ownerPid: number;
}

/**
 * Make a profile name safe as one path segment.
 *
 * Profile names are directory names under `profiles/`, so they are already
 * filesystem-friendly, but the record file is created by this plugin and must not
 * be steerable into another directory by a name like `../../x`. Anything outside
 * `[A-Za-z0-9._-]` becomes `_`; a name that sanitizes to nothing (or to `.`/`..`)
 * becomes `default`.
 *
 * @param profile - the DSH profile name.
 */
function legacyRecordFileProfile(profile: string): string {
  const cleaned = profile.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\..*/, "_").slice(0, 64);
  return cleaned === "" || cleaned === "_" ? "default" : cleaned;
}

export function recordFileProfile(profile: string): string {
  return `${legacyRecordFileProfile(profile)}~${createHash("sha256").update(profile).digest("hex")}`;
}

/**
 * Absolute path of the record file for one DSH home **and profile**.
 *
 * The profile belongs in the file name: two profiles under one `$DSH_HOME` are two
 * independent DSH runtimes (their own bundles, sessions and listener ports), so a
 * record written for one is not a claim the other may wait on or reclaim —
 * `reclaimPreviousSharedDsh` treats a record whose profile does not match as
 * foreign (no wait, no signal).
 *
 * `home` must already be resolved the way `bootstrap.dshHome()` resolves it; the
 * two must agree or two plugin processes would wait on different files and the
 * race would come back.
 *
 * @param home - absolute `$DSH_HOME`.
 * @param profile - the DSH profile this record is about.
 */
export function sharedDshRecordPath(home: string, profile: string): string {
  return join(home, STATE_DIR, `${RECORD_FILE_STEM}.${recordFileProfile(validateProfileName(profile))}.json`);
}

/** The wait bound in force, honouring a valid `DSH_PASEO_SHARED_DSH_WAIT_MS` override. */
export function sharedDshWaitMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env["DSH_PASEO_SHARED_DSH_WAIT_MS"];
  if (raw === undefined || raw.trim() === "") return SHARED_DSH_WAIT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : SHARED_DSH_WAIT_MS;
}

/**
 * Read one record, tolerating every kind of damage.
 *
 * A missing file, a partial write, another format version or a record missing a
 * field all answer `undefined` — "no claim", which is the state a spawn proceeds
 * from. Refusing to spawn because a diagnostics file is corrupt would turn a
 * harmless leftover into a permanent startup failure.
 *
 * @param path - record path from {@link sharedDshRecordPath}.
 */
export function readSharedDshRecord(path: string): SharedDshRecord | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Partial<SharedDshRecord>;
  if (record.version !== RECORD_VERSION) return undefined;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return undefined;
  if (typeof record.identity !== "string" || record.identity === "") return undefined;
  if (typeof record.command !== "string") return undefined;
  if (typeof record.home !== "string" || typeof record.profile !== "string") return undefined;
  return {
    version: RECORD_VERSION,
    pid: record.pid,
    identity: record.identity,
    command: record.command,
    home: record.home,
    profile: record.profile,
    ownerPid: typeof record.ownerPid === "number" ? record.ownerPid : 0,
  };
}

/**
 * Write the record atomically (temp file + rename in the same directory).
 *
 * Synchronous by contract: this runs from `DshProcess`'s spawn callback, in the
 * same tick as the `spawn()` that produced the pid. A record written after
 * `start()` resolved would leave exactly the window this module exists to close
 * — the child is listening, the record does not say so yet.
 *
 * The format version is stamped here, so callers cannot write a record of a
 * version this module would refuse to read back.
 *
 * @param path - record path.
 * @param record - the child to record (without the format version).
 * @returns whether the file could be written; a failure is reported, never thrown,
 *   because losing the record must not fail the open that is already succeeding.
 */
export function writeSharedDshRecord(
  path: string,
  record: Omit<SharedDshRecord, "version">,
): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    /* reported through the return value below */
  }
  const temp = `${path}.${String(process.pid)}.tmp`;
  try {
    const stamped: SharedDshRecord = { version: RECORD_VERSION, ...record };
    writeFileSync(temp, `${JSON.stringify(stamped, null, 2)}\n`, "utf8");
    renameSync(temp, path);
    return true;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}

/**
 * Remove the record **only if it still names `pid`**.
 *
 * The pid guard is the whole point: two plugin processes share one path, and an
 * old owner that finally reaped its child must not delete the record of the
 * child the new owner is serving.
 *
 * @param path - record path.
 * @param pid - the pid whose record may be removed.
 * @returns whether a record was removed.
 */
export function clearSharedDshRecord(path: string, pid: number): boolean {
  const record = readSharedDshRecord(path);
  if (record === undefined || record.pid !== pid) return false;
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * `execFileSync` that answers `undefined` instead of throwing.
 *
 * @param timeoutMs - how long the command may take. POSIX callers keep the 1 s
 *   default; the Windows probe passes its own budget because a shell start is
 *   much slower than `ps`.
 */
function runQuietly(command: string, args: readonly string[], timeoutMs = 1_000): string | undefined {
  try {
    return execFileSync(command, [...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

/**
 * Linux `/proc` inspection.
 *
 * `stat`'s 22nd field is `starttime` in clock ticks since boot: stable for the
 * life of the process, different for a reused pid, and readable without any
 * extra dependency (`/proc/<pid>/stat` is world-readable).
 */
function observeLinux(pid: number): ProcessObservation | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  } catch (error) {
    // ENOENT is "not running"; EPERM (another user's pid) means it *is* running
    // but we cannot identify it — which must not read as "gone".
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { alive: false };
    return { alive: true };
  }
  // The comm field is parenthesised and may contain spaces: split after the last ')'.
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  const starttime = fields[19];
  let commandLine: string[] | undefined;
  try {
    commandLine = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0").filter((part) => part !== "");
  } catch {
    commandLine = undefined;
  }
  return {
    alive: true,
    ...(starttime === undefined ? {} : { identity: `linux:${starttime}` }),
    ...(commandLine === undefined ? {} : { commandLine }),
  };
}

/** POSIX `ps` inspection, used where `/proc` does not exist (macOS, BSDs). */
function observePs(pid: number, exec = runQuietly): ProcessObservation | undefined {
  const text = exec("ps", ["-p", String(pid), "-o", "lstart="]);
  const start = text?.trim().match(/^\S+\s+\S+\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}\b/);
  if (!start) return undefined;
  return { alive: true, identity: `ps:${start[0].replace(/\s+/g, " ")}` };
}

/* ------------------------------------------------------------------------- */
/* Windows: `Win32_Process` through PowerShell                               */
/* ------------------------------------------------------------------------- */

/**
 * Timeout for one Windows probe.
 *
 * `Win32_Process` is only reachable through a shell: `powershell.exe` (present on
 * every supported Windows) or `pwsh.exe` (PowerShell 7, when installed), each a
 * cold .NET start of a few hundred milliseconds to about a second. The POSIX
 * budget (1 s, {@link runQuietly}) would answer "unknown" on a busy machine, so
 * Windows gets its own. A *timeout* still degrades to `unknown` — alive, no
 * identity, see {@link observeWindows} — never to "gone".
 */
const WINDOWS_PROBE_TIMEOUT_MS = 2_000;

/**
 * How long one Windows observation is reused, failures included.
 *
 * Windows has no `/proc`, so reading a start identity or command line costs a
 * shell round trip. `reclaimPreviousSharedDsh` polls `inspect` every 100 ms for
 * up to 10 s ({@link SHARED_DSH_WAIT_MS}): without a cache one reload would spawn
 * dozens to hundreds of PowerShell processes, and the probe could cost more than
 * the wait it is supposed to hide. A 2 s TTL keeps a 10 s wait to roughly five
 * probes per pid, while the fresh `kill(pid, 0)` check in front of every cached
 * read still turns "it exited" into an immediate answer.
 *
 * Caching the **identity** is safe because a Windows process's identity is its
 * creation time: it cannot change for as long as that pid names that process.
 * The one stale case is a pid that exits and is reused inside the TTL, so the
 * reused process would have to start within 2 s of the original's exit. Modern
 * Windows allocates pids from a large space, so the window is bounded by the TTL
 * rather than eliminated; that is the same "the OS answered at that moment"
 * trust the wait loop already needs, and the TTL is the bound placed on it.
 *
 * A **failed** read is cached too: on a machine where PowerShell is blocked by
 * policy or CIM is unavailable, paying the full timeout on every poll would make
 * the reload slower than the bug this module exists to fix. A cached failure is
 * still `{ alive: true }` — "cannot tell" — so it can delay a wait but can never
 * authorise a signal.
 */
const WINDOWS_PROBE_CACHE_TTL_MS = 2_000;

/**
 * Cap on cached pids, least recently written evicted first.
 *
 * A connection probes a handful of pids (its own child, a previous owner, a
 * recorded pid). The cap is far above that, and the cache lives in one probe
 * instance's closure, so a pathological caller can neither grow it without bound
 * nor leak it into process-global state.
 */
const WINDOWS_PROBE_CACHE_MAX = 32;

/** True for the characters Windows' own command-line parser treats as separators. */
function isWindowsSeparator(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/**
 * Split a Windows command line into argv, the way `CreateProcess` consumers do.
 *
 * This is the `CommandLineToArgvW`/CRT convention (also what Node's `spawn`
 * writes when it builds a command line), needed because
 * `Win32_Process.CommandLine` is one string while
 * {@link classifyRecordedChild} looks for a separate `--profile` argument and
 * an executable path may itself contain spaces:
 *
 * - whitespace separates arguments, except inside double quotes;
 * - `2n` backslashes followed by `"` produce `n` backslashes and the quote is a
 *   delimiter; `2n+1` backslashes followed by `"` produce `n` backslashes and a
 *   literal quote; backslashes not followed by a quote are literal;
 * - inside a quoted run, `""` is a literal quote (the `CommandLineToArgvW`
 *   escape);
 * - an unterminated quote is tolerated: the rest of the line is the argument.
 *
 * @param commandLine - the command line as reported by the OS.
 * @returns the argv; `[]` for an empty or blank string.
 */
export function splitWindowsCommandLine(commandLine: string): string[] {
  const argv: string[] = [];
  const length = commandLine.length;
  let index = 0;
  while (index < length) {
    while (index < length && isWindowsSeparator(commandLine[index] ?? "")) index += 1;
    if (index >= length) break;
    let argument = "";
    let quoted = false;
    while (index < length) {
      const ch = commandLine[index] ?? "";
      if (!quoted && isWindowsSeparator(ch)) break;
      if (ch === "\\") {
        let backslashes = 0;
        while (index < length && commandLine[index] === "\\") {
          backslashes += 1;
          index += 1;
        }
        if (index < length && commandLine[index] === '"') {
          argument += "\\".repeat(Math.floor(backslashes / 2));
          if (backslashes % 2 === 1) {
            // 2n+1: the quote is literal, the backslashes collapse to n.
            argument += '"';
          } else {
            // 2n: the quote is a delimiter. Toggle here rather than falling
            // through, so the doubled-quote escape cannot reinterpret a
            // backslash-escaped delimiter.
            quoted = !quoted;
          }
          index += 1;
          continue;
        }
        argument += "\\".repeat(backslashes);
        continue;
      }
      if (ch === '"') {
        if (quoted && commandLine[index + 1] === '"') {
          argument += '"';
          index += 2;
          continue;
        }
        quoted = !quoted;
        index += 1;
        continue;
      }
      argument += ch;
      index += 1;
    }
    argv.push(argument);
  }
  return argv;
}

/**
 * `CreationDate.ToUniversalTime().ToString("o")`, e.g.
 * `2025-11-13T10:41:02.1234567Z`.
 *
 * Pinned as a pattern instead of accepting any second line: a shell that printed
 * a warning or an error on stdout must fall through to "unknown", not become an
 * identity that can never match a record.
 */
const WINDOWS_CREATION_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/;

/**
 * Parse the fixed protocol {@link observeWindows} asks PowerShell for.
 *
 * The shell writes three lines for a process that exists:
 *
 *     OBS
 *     2025-11-13T10:41:02.1234567Z            ← CreationDate, UTC, round-trip format
 *     "C:\Program Files\nodejs\node.exe" ...  ← the full command line
 *
 * and **nothing** for a process that does not exist. Only the empty answer may
 * read as "gone": a shell that failed (missing executable, timeout, CIM denied)
 * also prints nothing, but it is caught one layer up as `undefined` (exec threw /
 * exited non-zero → no protocol line), which callers must treat as "cannot tell".
 * That distinction is the point of the module's identity rules; treating a failed
 * shell as "gone" would silently turn the port wait off on Windows.
 *
 * The third line is optional: a process whose `CommandLine` is null (some
 * protected processes) answers with only `OBS` and the creation time, and the
 * observation then carries the identity alone.
 *
 * @param text - the shell's stdout, or `undefined` when it could not be run.
 * @returns `undefined` when the text is not the protocol, `{ alive: false }` for
 *   an empty answer, otherwise the observation.
 */
export function parseWindowsProcessOutput(text: string | undefined): ProcessObservation | undefined {
  if (text === undefined) return undefined;
  // Windows PowerShell may prefix redirected output with a BOM.
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (normalized.trim() === "") return { alive: false };
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "OBS") return undefined;
  const creationDate = lines[1]?.trim();
  if (creationDate === undefined || !WINDOWS_CREATION_DATE.test(creationDate)) return undefined;
  const identity = `win:${creationDate}`;
  // Everything after the second line is the command line; a trailing newline is
  // the shell's, not part of it.
  const commandLineText = lines.slice(2).join("\n").replace(/\n+$/, "");
  if (commandLineText === "") return { alive: true, identity };
  const commandLine = splitWindowsCommandLine(commandLineText);
  return commandLine.length === 0 ? { alive: true, identity } : { alive: true, identity, commandLine };
}

/**
 * The one PowerShell script a Windows observation runs.
 *
 * `pid` is interpolated only after {@link observeWindows} has validated it as a
 * positive integer, so no caller input reaches the script (no quoting/injection
 * surface). Both shells understand it: `Get-CimInstance` exists in Windows
 * PowerShell 5.1 and in PowerShell 7, and CIM's `Win32_Process` is the documented
 * way to read another process's `CreationDate` (a start identity, the Windows
 * counterpart of `/proc/<pid>/stat` field 22) and `CommandLine`.
 *
 * Failure handling is deliberate:
 *
 * - `$ErrorActionPreference = 'Stop'` with no `catch` around the query turns a
 *   CIM error (WMI denied, service down) into a non-zero exit, which the exec
 *   layer answers as `undefined` = "unknown". Without it, a failed query prints
 *   nothing and looks exactly like "no such process" — the one misreading this
 *   module must never make.
 * - `[Console]::OutputEncoding` is forced to UTF-8 because redirected
 *   `powershell.exe` stdout otherwise uses the console code page and would mangle
 *   a non-ASCII command line. A host without a console may refuse the
 *   assignment; that must not fail the probe.
 */
function windowsProcessScript(pid: number): string {
  return [
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }",
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${String(pid)}'`,
    "if ($null -ne $p) { Write-Output 'OBS'; Write-Output $p.CreationDate.ToUniversalTime().ToString('o'); Write-Output ([string]$p.CommandLine) }",
  ].join("; ");
}

/** The real Windows exec: {@link runQuietly} with the Windows probe budget. */
function runWindowsProbe(command: string, args: readonly string[]): string | undefined {
  return runQuietly(command, args, WINDOWS_PROBE_TIMEOUT_MS);
}

/**
 * Read one Windows process through PowerShell, PowerShell 7 as the fallback.
 *
 * Windows PowerShell (`powershell.exe`) is present on every supported Windows;
 * PowerShell 7 (`pwsh.exe`) has to be installed, and on a machine where Windows
 * PowerShell is removed or blocked by policy it is the only shell left. The
 * second name is tried only when the first produced **no protocol answer at all**
 * (exec failed, timed out, or printed something unrecognised); a valid "the
 * process does not exist" answer is final.
 *
 * @param pid - the process to read; must be a positive integer.
 * @param exec - injectable runner (the checks pass a fake; never spawns a shell).
 * @returns the observation, or `undefined` when neither shell could be read.
 *   `undefined` is "unknown": callers must treat it as alive-but-unidentified,
 *   never as gone.
 */
export function observeWindows(
  pid: number,
  exec: (command: string, args: readonly string[]) => string | undefined = runWindowsProbe,
): ProcessObservation | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const args = ["-NoProfile", "-NonInteractive", "-Command", windowsProcessScript(pid)];
  for (const shell of ["powershell.exe", "pwsh.exe"] as const) {
    let text: string | undefined;
    try {
      text = exec(shell, args);
    } catch {
      // An injected runner that throws is a failed observation, not a dead pid.
      text = undefined;
    }
    if (text === undefined) continue;
    const observed = parseWindowsProcessOutput(text);
    if (observed !== undefined) return observed;
  }
  return undefined;
}

/** True when `pid` exists (signal 0), including when we may not signal it. */
function existsBySignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Optional injection points for {@link systemProcessProbe}. */
export interface SystemProcessProbeOptions {
  /** Platform to behave as; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  psExec?: (command: string, args: readonly string[]) => string | undefined;
  /**
   * Windows command runner; defaults to `execFileSync` with the Windows probe
   * budget. The checks pass a fake so the Windows branch runs on any host.
   */
  windowsExec?: (command: string, args: readonly string[]) => string | undefined;
}

/** One cached observation; `readAt` is the completion time of the probe. */
interface WindowsProbeCacheEntry {
  observed: ProcessObservation;
  readAt: number;
}

/** Remember one Windows observation, evicting the least recently written pid. */
function rememberWindowsObservation(
  cache: Map<number, WindowsProbeCacheEntry>,
  pid: number,
  observed: ProcessObservation,
  readAt: number,
): void {
  // Re-insert so Map order stays "least recently written first".
  cache.delete(pid);
  cache.set(pid, { observed, readAt });
  while (cache.size > WINDOWS_PROBE_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done === true) break;
    cache.delete(oldest.value);
  }
}

/**
 * The Windows probe: `kill(pid, 0)` for existence, PowerShell for identity.
 *
 * Two reasons it is not just {@link observeWindows}:
 *
 * 1. **The reclaim wait polls every 100 ms.** A cold PowerShell start per poll
 *    would cost more than the wait it hides, so liveness is answered by the cheap
 *    `kill(pid, 0)` first — a pid that is gone costs no shell at all — and the
 *    identity/command line, which are immutable while the process is alive, are
 *    reused from {@link WINDOWS_PROBE_CACHE_TTL_MS}.
 * 2. **A failed read must stay "unknown".** With the liveness answer in hand, a
 *    failed shell read becomes `{ alive: true }` (alive, no identity) instead of
 *    "gone", and that answer is cached too: a broken PowerShell is probed once
 *    per TTL rather than once per poll, but can never be mistaken for an exited
 *    process. `classifyRecordedChild` turns it into `unknown` — the wait then
 *    waits and never signals.
 */
function windowsProcessProbe(
  exec: ((command: string, args: readonly string[]) => string | undefined) | undefined,
): ProcessProbe {
  const cache = new Map<number, WindowsProbeCacheEntry>();
  return {
    inspect(pid: number): ProcessObservation {
      // Cheap liveness first, and never cached: "it exited" must be visible on the
      // very next poll, while "it exists" still needs the shell to be identified.
      if (!existsBySignal(pid)) {
        cache.delete(pid);
        return { alive: false };
      }
      const cached = cache.get(pid);
      if (cached !== undefined && Date.now() - cached.readAt < WINDOWS_PROBE_CACHE_TTL_MS) {
        return { ...cached.observed, alive: true };
      }
      const observed = observeWindows(pid, exec);
      const readAt = Date.now();
      if (observed === undefined) {
        const unverified: ProcessObservation = { alive: true };
        rememberWindowsObservation(cache, pid, unverified, readAt);
        return unverified;
      }
      if (!observed.alive) {
        cache.delete(pid);
        return { alive: false };
      }
      rememberWindowsObservation(cache, pid, observed, readAt);
      return observed;
    },
  };
}

/**
 * The real probe: `/proc` first, `ps` second, `kill(pid, 0)` as the existence
 * fallback when neither can identify the process.
 *
 * On Windows neither `/proc` nor `ps` exists, so `Win32_Process` through
 * PowerShell stands in; that probe checks liveness cheaply and caches one
 * observation per pid (see {@link windowsProcessProbe}). This is what lets
 * `provider.#onSharedDshSpawned` record a start identity on Windows instead of
 * logging "could not read its start identity" for every shared child.
 *
 * Linux/macOS behaviour is unchanged (same `observeLinux`/`observePs` path as
 * before); the options exist so a check can drive the Windows branch on any host.
 *
 * @param options - platform override and Windows exec injection (checks only).
 */
export function systemProcessProbe(options: SystemProcessProbeOptions = {}): ProcessProbe {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return windowsProcessProbe(options.windowsExec);
  return {
    inspect(pid: number): ProcessObservation {
      const observed = platform === "linux" ? observeLinux(pid) : observePs(pid, options.psExec);
      if (observed !== undefined) return observed;
      return { alive: existsBySignal(pid) };
    },
  };
}

/**
 * Does the observed process look like the `dsh` this record names?
 *
 * Two independent facts have to agree:
 *
 * 1. the start identity (the authoritative pid-reuse check — pids are recycled,
 *    start times are not), and
 * 2. when the command line is readable, that it is a `--profile <record.profile>`
 *    invocation.
 *
 * The executable's *name* is deliberately not compared: the real `dsh` is a
 * shebang script, so the kernel reports `node /path/to/dsh …` (and a test
 * harness reports `bash wrapper.sh …`). Comparing the first argv element would
 * read every real child as foreign and turn the wait off exactly where it is
 * needed. The profile flag is what distinguishes "our profile's dsh" from an
 * unrelated process, and the identity distinguishes a reused pid from our child.
 * An unreadable command line (permission) is not evidence against: the identity
 * already pinned the process.
 */
export type RecordedChildMatch = "match" | "mismatch" | "unknown";

/**
 * Does the observed process look like the `dsh` this record names?
 *
 * Three answers, not two: **`unknown` is a real outcome.** When neither the start
 * identity nor the command line can be read (another user's proc on Linux, a
 * platform without `/proc`, a `ps` that failed), there is no evidence either way —
 * and the difference between "not ours" and "cannot tell" decides whether the
 * successor may signal the pid. Treating `unknown` as `match` would let this
 * module kill a process it cannot identify; treating it as `mismatch` would make a
 * live child's record look dead and let a second `dsh` spawn beside it. So the
 * callers: wait on `unknown`, never signal it, and report it as unverified.
 */
export function classifyRecordedChild(
  record: SharedDshRecord,
  observed: ProcessObservation,
): RecordedChildMatch {
  const identityKnown = observed.identity !== undefined;
  const identityMatches = identityKnown && observed.identity === record.identity;
  const commandLine = observed.commandLine;
  const commandKnown = commandLine !== undefined && commandLine.length > 0;
  let profileMatches: boolean | undefined;
  if (commandKnown) {
    const profileIndex = commandLine.indexOf("--profile");
    profileMatches = profileIndex !== -1 && commandLine[profileIndex + 1] === record.profile;
  }
  // Any known field that disagrees is proof this is not our child.
  if (identityKnown && !identityMatches) return "mismatch";
  if (profileMatches === false) return "mismatch";
  if (identityMatches || profileMatches === true) return "match";
  return "unknown";
}

/** Sleep helper kept out of the wait loop so a check can drive it directly. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a spawn does about the previous plugin process's child. */
export type ReclaimResult =
  | { state: "absent" }
  | { state: "gone"; pid: number }
  | { state: "reused"; pid: number; reason: string }
  /** The record names a child of **another** profile: not ours to wait for or signal. */
  | { state: "foreign"; pid: number; profile: string }
  /** It exited without being signalled (the common reload case). */
  | { state: "waited"; pid: number; waitedMs: number }
  /** SIGTERM did it: DSH's own exit path, so the session logs were flushed. */
  | { state: "terminated"; pid: number; waitedMs: number }
  /** SIGKILL did it; DSH did not flush the logs on the way out. */
  | { state: "killed"; pid: number; waitedMs: number }
  /** Still alive at the end. `ownerAlive`/`verified` say why nothing was signalled. */
  | { state: "timed-out"; pid: number; waitedMs: number; ownerAlive: boolean; verified: boolean };

/**
 * Take back a verified orphan: wait for it, then SIGTERM, then SIGKILL.
 *
 * This is what keeps a reload from costing the user a ten-second stall. The old
 * plugin process is stopped on a 2 s host budget (see the module header), so its
 * child is usually already on its way out when the successor starts: the first
 * window ({@link RECLAIM_SELF_EXIT_MS}) catches that case and the open proceeds
 * without ever signalling anything. Only a child that outlives it is signalled,
 * in the order that lets DSH flush its session logs:
 *
 *   1. wait {@link RECLAIM_SELF_EXIT_MS} for a self exit;
 *   2. SIGTERM — DSH's `exitOnStdinEnd`/`disposeAndExit` path, which is what
 *      releases the session logs' write leases cleanly; wait {@link RECLAIM_TERM_WAIT_MS};
 *   3. SIGKILL; wait {@link RECLAIM_KILL_WAIT_MS};
 *   4. still there → `timed-out`, and the caller fails loudly with the pid.
 *
 * **Only a verified orphan is signalled.** Verified means all of: the record
 * names a live pid whose start identity matches, whose command line is this
 * profile's `--profile` invocation, whose `home`/`profile` are the ones being
 * opened, and whose **owner plugin process is gone**. A record whose owner is
 * still alive belongs to another live connection of this process (or to this
 * process's own retiring child): that child is the pool's to close, not the
 * successor's to kill, so it is only waited for — and the same holds when the
 * identity cannot be confirmed at all. Signalling a pid that is not provably ours
 * is the one thing this module never does.
 *
 * Every step writes one log line naming the pid and the level it reached, so a
 * reload that had to signal the old child is visible in the daemon log instead of
 * looking like a slow start.
 *
 * @param options.path - record path.
 * @param options.home - the `$DSH_HOME` this spawn is for (must equal the record's).
 * @param options.profile - the profile this spawn is for (must equal the record's).
 * @param options.probe - process probe (injected by the checks).
 * @param options.waitMs - bound for the wait-only paths (owner alive / unverified).
 * @param options.selfPid - this plugin process; a record it owns is never signalled.
 * @param options.signal - signal sender (injected by the checks).
 * @param options.sleep - sleep function (injected by the checks).
 * @param options.log - one stderr line per step.
 */
export async function reclaimPreviousSharedDsh(options: {
  path: string;
  home: string;
  profile: string;
  probe: ProcessProbe;
  waitMs: number;
  selfPid?: number;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<ReclaimResult> {
  const { home, profile, probe, waitMs } = options;
  const pause = options.sleep ?? sleep;
  const log = options.log ?? ((line: string): void => { process.stderr.write(`${line}\n`); });
  const send = options.signal ?? ((pid: number, signal: NodeJS.Signals): void => {
    process.kill(pid, signal);
  });
  const selfPid = options.selfPid ?? process.pid;

  let path = options.path;
  let initial = readSharedDshRecord(path);
  if (initial === undefined && path === sharedDshRecordPath(home, profile)) {
    path = join(home, STATE_DIR, `${RECORD_FILE_STEM}.${legacyRecordFileProfile(profile)}.json`);
    initial = readSharedDshRecord(path);
    if (initial?.home !== home) return { state: "absent" };
  }
  if (initial === undefined) return { state: "absent" };
  // A record is about one profile. Another profile's child is a different DSH
  // runtime (own bundles, own sessions, own port): not a claim on this spawn.
  if (initial.profile !== profile) {
    return { state: "foreign", pid: initial.pid, profile: initial.profile };
  }
  const first = probe.inspect(initial.pid);
  if (!first.alive) return { state: "gone", pid: initial.pid };
  const firstMatch = classifyRecordedChild(initial, first);
  if (firstMatch === "mismatch") {
    clearSharedDshRecord(path, initial.pid);
    return { state: "reused", pid: initial.pid, reason: describeMismatch(initial, first) };
  }

  // "unknown" cannot be confirmed as ours, so it is never signalled (only waited
  // for) — see {@link classifyRecordedChild}.
  const ownerPid = initial.ownerPid;
  // A record written by this very process describes a child this process owns: the
  // pool closes it (and has already waited for it), so it is never signalled here —
  // that is the "same plugin process, retiring child" case. An owner pid that is
  // still running is the same story one process over.
  const ownerAlive = ownerPid === selfPid || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 || probe.inspect(ownerPid).alive;
  const verified = !ownerAlive && initial.home === home && firstMatch === "match" && first.identity === initial.identity;

  /** Wait up to `ms` for the recorded child to be gone; `true` when it is. */
  const waitGone = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms;
    for (;;) {
      const record = readSharedDshRecord(path);
      // Cleared, or a successor owns the path now: either way this pid is not ours
      // to wait for any more.
      if (record === undefined || record.pid !== initial.pid || record.identity !== initial.identity
        || record.profile !== initial.profile || record.home !== initial.home || record.ownerPid !== initial.ownerPid) return true;
      const observed = probe.inspect(initial.pid);
      if (!observed.alive) {
        clearSharedDshRecord(path, initial.pid);
        return true;
      }
      if (classifyRecordedChild(record, observed) === "mismatch") {
        // The pid now belongs to something else: the child is gone and the record
        // is stale. `unknown` keeps the wait going instead — an unreadable identity
        // is not evidence that the child exited.
        clearSharedDshRecord(path, initial.pid);
        return true;
      }
      if (Date.now() >= until) return false;
      await pause(WAIT_POLL_MS);
    }
  };

  const startedAt = Date.now();
  if (!verified) {
    // Owner alive (a sibling connection's child, or this process's own retiring
    // child) or the record is not provably ours: wait, never signal.
    if (await waitGone(waitMs)) return { state: "waited", pid: initial.pid, waitedMs: Date.now() - startedAt };
    return {
      state: "timed-out",
      pid: initial.pid,
      waitedMs: Date.now() - startedAt,
      ownerAlive,
      verified: false,
    };
  }

  if (await waitGone(RECLAIM_SELF_EXIT_MS)) {
    return { state: "waited", pid: initial.pid, waitedMs: Date.now() - startedAt };
  }

  // Re-verified immediately before each signal: the pid may have exited and been
  // reused while the wait ran, and a reused pid is not ours to signal.
  const beforeTerm = probe.inspect(initial.pid);
  if (!beforeTerm.alive) {
    clearSharedDshRecord(path, initial.pid);
    return { state: "waited", pid: initial.pid, waitedMs: Date.now() - startedAt };
  }
  const beforeTermMatch = classifyRecordedChild(initial, beforeTerm);
  if (beforeTermMatch === "mismatch") {
    clearSharedDshRecord(path, initial.pid);
    return { state: "reused", pid: initial.pid, reason: describeMismatch(initial, beforeTerm) };
  }
  if (beforeTermMatch === "unknown" || beforeTerm.identity === undefined) {
    // No evidence either way about the process the pid now names: report it as
    // unverified instead of signalling it (the caller fails loudly with the pid).
    return {
      state: "timed-out",
      pid: initial.pid,
      waitedMs: Date.now() - startedAt,
      ownerAlive: false,
      verified: false,
    };
  }
  log(
    `[dsh-paseo] the previous plugin process is gone (owner pid ${String(ownerPid)}); its shared dsh `
      + `(pid ${String(initial.pid)}) is still running after ${String(Date.now() - startedAt)} ms — `
      + "sending SIGTERM so DSH can flush its session logs",
  );
  send(initial.pid, "SIGTERM");
  const termAt = Date.now();
  if (await waitGone(RECLAIM_TERM_WAIT_MS)) {
    log(
      `[dsh-paseo] the shared dsh (pid ${String(initial.pid)}) exited ${String(Date.now() - termAt)} ms after SIGTERM`
        + " — its own shutdown path ran, so the new child can take the port",
    );
    return { state: "terminated", pid: initial.pid, waitedMs: Date.now() - startedAt };
  }
  const beforeKill = probe.inspect(initial.pid);
  if (!beforeKill.alive) {
    clearSharedDshRecord(path, initial.pid);
    return { state: "terminated", pid: initial.pid, waitedMs: Date.now() - startedAt };
  }
  const beforeKillMatch = classifyRecordedChild(initial, beforeKill);
  if (beforeKillMatch === "mismatch") {
    clearSharedDshRecord(path, initial.pid);
    return { state: "reused", pid: initial.pid, reason: describeMismatch(initial, beforeKill) };
  }
  if (beforeKillMatch === "unknown" || beforeKill.identity === undefined) {
    // No evidence either way about the process the pid now names: report it as
    // unverified instead of signalling it (the caller fails loudly with the pid).
    return {
      state: "timed-out",
      pid: initial.pid,
      waitedMs: Date.now() - startedAt,
      ownerAlive: false,
      verified: false,
    };
  }
  log(
    `[dsh-paseo] the shared dsh (pid ${String(initial.pid)}) ignored SIGTERM for `
      + `${String(Date.now() - termAt)} ms — sending SIGKILL (its session logs may need a replay)`,
  );
  send(initial.pid, "SIGKILL");
  const killAt = Date.now();
  if (await waitGone(RECLAIM_KILL_WAIT_MS)) {
    log(
      `[dsh-paseo] the shared dsh (pid ${String(initial.pid)}) exited ${String(Date.now() - killAt)} ms after SIGKILL`,
    );
    return { state: "killed", pid: initial.pid, waitedMs: Date.now() - startedAt };
  }
  return { state: "timed-out", pid: initial.pid, waitedMs: Date.now() - startedAt, ownerAlive: false, verified: true };
}


/** One sentence naming why a live pid is not the recorded child (for the log). */
function describeMismatch(record: SharedDshRecord, observed: ProcessObservation): string {
  if (observed.identity !== undefined && observed.identity !== record.identity) {
    return `the pid now has start identity ${observed.identity} (recorded ${record.identity})`;
  }
  const commandLine = observed.commandLine;
  if (commandLine !== undefined) return `the pid now runs ${commandLine.join(" ").slice(0, 160)}`;
  return "the pid no longer matches the recorded command line";
}

/**
 * The message a spawn fails with when the previous child would not go away.
 *
 * Loud by contract: it names the pid, the profile, how long it waited, and what
 * the user can do about it. It also says what this plugin did **not** do, because
 * that is the surprising part: a child whose owner is still alive (another live
 * or still-retiring connection of this process) is never signalled by the
 * successor, and neither is a pid whose identity could not be confirmed.
 *
 * @param options - the record, the wait outcome, and why nothing was signalled.
 */
export function sharedDshStillRunningMessage(options: {
  record: SharedDshRecord;
  waitedMs: number;
  ownerAlive?: boolean;
  verified?: boolean;
}): string {
  const { record, waitedMs, ownerAlive = false, verified = true } = options;
  const why = ownerAlive
    ? `it is still owned by a running plugin process (pid ${String(record.ownerPid)}), so this open did not signal it`
    : verified
      ? "it did not exit on its own, and SIGTERM then SIGKILL did not reclaim it"
      : "its record could not be confirmed as this DSH home's child, so this open only waited";
  return (
    `the shared dsh from the previous plugin process is still running and holds the `
    + `"${record.profile}" profile's listener port (pid ${String(record.pid)}, started ${record.identity}); `
    + `waited ${String(waitedMs)} ms for it to exit before spawning another one, and ${why}. `
    + `Refusing to start a second dsh beside it: two DSH processes on one profile race each other `
    + `for the session logs and the fixed web port. Wait for that process to finish (or stop it with `
    + `\`kill ${String(record.pid)}\` after checking it is this DSH home's) and reopen the session.`
  );
}
