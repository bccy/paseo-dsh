/**
 * Resolve the official Windows npm launcher to its Node entrypoint, and find a
 * `dsh` launcher the session PATH cannot see but a per-user installer did place.
 * No command shell is inserted, so stdio, argv and child termination stay native.
 *
 * Why this exists: `dsh` installed with `npm -g` on Windows is a `dsh.cmd` shim.
 * Node's `spawn("dsh", ...)` cannot execute it (and `execFile("dsh.cmd", ...)`
 * fails with EINVAL as well), so every caller that launches DSH — the plugin
 * process, the doctor, the harness probes — would start nothing at all. This
 * module is the one place that recognises the official npm layout and rewrites
 * it to `node.exe <package>/<bin entry>`; POSIX and native executables pass
 * through unchanged. It is deliberately dependency-free and side-effect-free so
 * both the TypeScript plugin and the standalone doctor can share it.
 *
 * Recognised case: `binary` is `dsh`, `dsh.cmd` or `dsh.ps1` (a bare name or a
 * path, case-insensitive), the platform is win32, and the directory holding the
 * shim also holds `node_modules/@deepseek-ai/dsh/package.json` naming a `bin`
 * entry that exists inside that package. Anything else — a custom wrapper, a
 * native `dsh.exe`, an install whose package.json is missing or unrecognised —
 * is returned unchanged so the normal spawn error stays loud.
 *
 * **Fallback discovery.** A bare `dsh` normally comes from `PATH`, but desktop
 * Paseo can hand a session a PATH that does not include the per-user directory
 * an installer chose: `fnm` pins `%FNM_DIR%\aliases\default`, nvm-windows
 * exposes `%NVM_SYMLINK%`, Volta/pnpm/Scoop each have their own shim directory,
 * and plain `npm -g` on Windows uses `%APPDATA%\npm`. When the PATH scan finds
 * **no** `dsh.exe`/`dsh.com`/`dsh.cmd` at all, the same official-layout rules
 * are applied to those fixed directories in priority order. This never applies
 * to an explicit `DSH_BINARY` path: an operator-specified path must fail loudly
 * rather than silently start a different `dsh` (see `resolveDshBinary`).
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Launcher file names, in the precedence order this module recognises them. */
const NATIVE_LAUNCHERS = ["dsh.exe", "dsh.com"];
const NPM_LAUNCHER = "dsh.cmd";

/**
 * Read one environment entry case-insensitively, Windows-style.
 *
 * `process.env` on Windows already normalises key lookups, but callers pass
 * plain objects (`{ ...process.env, ...sessionEnv }`) and the harness builds
 * synthetic environments. Empty values count as unset so an installer that
 * defines-but-blanks a variable cannot contribute a bare drive/root path.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name - canonical upper-case name.
 * @returns {string | undefined}
 */
function envValue(env, name) {
  // Same rule as Node on Windows (and as `resolveDshCommand`'s PATH key): the
  // first key in lexicographic order wins, so a session override cannot shadow
  // a differently-cased name nondeterministically.
  const key = Object.keys(env)
    .sort()
    .find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const value = key === undefined ? undefined : env[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The fixed per-user install directories on Windows, in discovery priority.
 *
 * Pure: only joins the environment's values with `node:path`, never touches the
 * filesystem. Missing/empty variables are skipped, duplicate directories (case-
 * insensitive, as Windows paths are) keep their first position.
 *
 * @param {NodeJS.ProcessEnv} [env] - launch environment; defaults to `process.env`.
 * @returns {string[]} absolute directories to probe.
 */
export function windowsDshFallbackDirs(env = process.env) {
  const appData = envValue(env, "APPDATA");
  const fnmDir = envValue(env, "FNM_DIR");
  const nvmSymlink = envValue(env, "NVM_SYMLINK");
  const localAppData = envValue(env, "LOCALAPPDATA");
  const userProfile = envValue(env, "USERPROFILE");

  const directories = [];
  if (appData !== undefined) directories.push(join(appData, "npm"));
  if (fnmDir !== undefined) directories.push(join(fnmDir, "aliases", "default"));
  if (appData !== undefined) directories.push(join(appData, "fnm", "aliases", "default"));
  if (nvmSymlink !== undefined) directories.push(nvmSymlink);
  if (localAppData !== undefined) directories.push(join(localAppData, "Volta", "bin"));
  if (localAppData !== undefined) directories.push(join(localAppData, "pnpm"));
  if (userProfile !== undefined) directories.push(join(userProfile, "scoop", "shims"));

  const seen = new Set();
  return directories.filter((directory) => {
    const identity = directory.toLowerCase();
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

/**
 * The directories a bare `dsh` is looked up in, matching the OS PATH semantics
 * of this module's callers: `;`-separated, relative entries resolved against the
 * spawn cwd, surrounding quotes stripped. An absent PATH yields `[cwd]`, exactly
 * as it always has.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @returns {string[]}
 */
function pathDirectories(env, cwd) {
  // Node uses the first case-insensitive PATH key in lexicographic order.
  const pathKey = Object.keys(env)
    .sort()
    .find((key) => key.toLowerCase() === "path");
  return (env[pathKey] ?? "")
    .split(";")
    .map((value) => resolve(cwd, value.replace(/^"|"$/g, "")));
}

/**
 * Rewrite the official npm layout in `directory` to its Node entrypoint.
 *
 * Same rules as before the fallback existed: the shim directory must hold
 * `node_modules/@deepseek-ai/dsh` with a matching `name` and a `bin` entry that
 * resolves inside the package; `node.exe` beside the shim is preferred over
 * `node.exe` from PATH (matching npm's launcher).
 *
 * @param {string} directory
 * @returns {{ command: string, args: string[] } | undefined}
 */
function resolveNpmLayout(directory) {
  const packageDir = join(directory, "node_modules", "@deepseek-ai", "dsh");
  try {
    const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.dsh;
    if (pkg.name !== "@deepseek-ai/dsh" || typeof bin !== "string") return undefined;
    const entry = resolve(packageDir, bin);
    const local = relative(packageDir, entry);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep) || !existsSync(entry)) {
      return undefined;
    }
    // Match npm's launcher: use node.exe beside the shim, otherwise Node on PATH.
    const node = join(directory, "node.exe");
    return { command: existsSync(node) ? node : "node.exe", args: [entry] };
  } catch {
    return undefined;
  }
}

/**
 * The `dsh` launcher files that actually exist in one directory.
 *
 * Native executables come before the npm shim, mirroring both CMD's own
 * precedence and {@link resolveDshCommand}.
 *
 * @param {string} directory
 * @returns {string[]}
 */
function launchersIn(directory) {
  const found = [];
  for (const name of [...NATIVE_LAUNCHERS, NPM_LAUNCHER]) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * Resolve the `dsh` launcher to spawn.
 *
 * @param {string} binary - configured launcher (`DSH_BINARY` or the default `dsh`).
 * @param {NodeJS.ProcessEnv} [env] - launch environment (its PATH and the
 *   per-user install roots are used).
 * @param {string} [cwd] - base directory for relative PATH entries and paths.
 * @returns {{ command: string, args: string[] }}
 */
export function resolveDshCommand(binary, env = process.env, cwd = process.cwd()) {
  const unchanged = { command: binary, args: [] };
  if (process.platform !== "win32" || !/^dsh(?:\.cmd|\.ps1)?$/i.test(basename(binary))) {
    return unchanged;
  }

  // An explicit path only ever consults itself: it must not be "repaired" by
  // picking a different `dsh` off PATH or out of a common install directory —
  // that would silently run a different runtime than the operator asked for.
  const explicit = /[/\\]/.test(binary);
  if (explicit) {
    const launcher = resolve(cwd, binary);
    if (!existsSync(launcher)) return unchanged;
    return resolveNpmLayout(dirname(launcher)) ?? unchanged;
  }

  // Pass 1 — PATH, with the historical precedence frozen: a native executable
  // in the directory that holds the shim wins (spawn can run it), and the first
  // `dsh.cmd` found decides. An unrecognised layout is returned unchanged (the
  // caller explains it) instead of scanning on and starting another `dsh`.
  for (const directory of pathDirectories(env, cwd)) {
    if (NATIVE_LAUNCHERS.some((name) => existsSync(join(directory, name)))) return unchanged;
    if (existsSync(join(directory, NPM_LAUNCHER))) {
      return resolveNpmLayout(directory) ?? unchanged;
    }
  }

  // Pass 2 — no launcher on PATH at all: probe the fixed per-user install
  // directories. A native executable is returned as its own path (spawn runs it
  // directly); a shim is rewritten like any other npm install, and one whose
  // layout is unrecognised does not veto the remaining candidates.
  for (const directory of windowsDshFallbackDirs(env)) {
    for (const name of NATIVE_LAUNCHERS) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return { command: candidate, args: [] };
    }
    if (existsSync(join(directory, NPM_LAUNCHER))) {
      const resolved = resolveNpmLayout(directory);
      if (resolved !== undefined) return resolved;
    }
  }

  return unchanged;
}

/**
 * Which `dsh` launcher files exist for this environment, for error messages.
 *
 * `resolveDshCommand` is intentionally fail-quiet (it leaves the command alone
 * so `spawn` reports the real failure); the explanation layer needs to know
 * *why* it stayed unresolved: nothing at all was found (install it), or
 * something was found that is not the official npm layout (fix that launcher).
 *
 * Hits are absolute paths to existing `dsh.exe`/`dsh.com`/`dsh.cmd` files, PATH
 * first, common install directories second, duplicates removed (Windows paths
 * compare case-insensitively). `fallbackDirs` is the probe list itself, so a
 * message can name the directories that were searched even on a miss.
 *
 * @param {NodeJS.ProcessEnv} [env] - launch environment; defaults to `process.env`.
 * @param {string} [cwd] - base directory for relative PATH entries.
 * @returns {{ pathHits: string[], fallbackHits: string[], fallbackDirs: string[] }}
 */
export function windowsDshLookup(env = process.env, cwd = process.cwd()) {
  const fallbackDirs = windowsDshFallbackDirs(env);
  const seen = new Set();
  const collect = (directories) => {
    const hits = [];
    for (const directory of directories) {
      for (const hit of launchersIn(directory)) {
        const identity = hit.toLowerCase();
        if (seen.has(identity)) continue;
        seen.add(identity);
        hits.push(hit);
      }
    }
    return hits;
  };
  const pathHits = collect(pathDirectories(env, cwd));
  const fallbackHits = collect(fallbackDirs);
  return { pathHits, fallbackHits, fallbackDirs };
}
