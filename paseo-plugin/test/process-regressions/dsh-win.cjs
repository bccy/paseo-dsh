/**
 * Windows `dsh` launcher fallback discovery, the split "no launcher vs.
 * unresolvable launcher" spawn explanation, and browser-gap stderr de-duplication.
 *
 * Why these exist:
 *
 * - Desktop Paseo can hand a session a PATH that lacks the directory a per-user
 *   installer chose (npm, fnm, nvm-windows, Volta, pnpm, Scoop). DSH then
 *   "disappears" even though it is installed. `resolveDshCommand` now probes
 *   those fixed directories — but only after PATH found no launcher at all, and
 *   never for an explicit `DSH_BINARY` path (which must fail loudly).
 * - The old single spawn message told a user with a *present but non-official*
 *   `dsh.cmd` to install DSH. The two causes now have separate texts; a test
 *   that only checks one message would let them collapse back together.
 * - A shared `dsh` child serves many sessions, so the per-session browser-gap
 *   stderr line used to repeat once per open; it is now once per distinct reason.
 *
 * Everything runs without a real Windows host: `process.platform` is faked for
 * each assertion and every fixture lives in a `mkdtemp` directory. No real
 * `dsh` is spawned — the spawn-failure cases spawn a bare `.cmd` name, which
 * fails on every platform before any process exists.
 */

const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

module.exports = function register({ test, assert, buildDir, asPlatform, requireBuilt }) {
  // The compiled tree is what the plugin actually runs, and `plugin-build.cjs`
  // copies `server/*.mjs` next to the compiled TypeScript, so the resolver the
  // `DshProcess` below uses and the one asserted here are the same module.
  const {
    resolveDshCommand,
    windowsDshFallbackDirs,
    windowsDshLookup,
  } = requireBuilt("server/dsh-command.mjs");
  const { DshProcess, browserMcpGap, logBrowserGap } = requireBuilt("server/dsh-process.js");

  /** A throwaway directory removed after the test. */
  function scratch(t, name = "dsh-win-") {
    const dir = mkdtempSync(join(tmpdir(), name));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  /** An empty directory to use as a PATH with no launcher on it. */
  function emptyPath(root) {
    const dir = join(root, "empty-path");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * A throwaway official npm layout: `dsh.cmd` beside
   * `node_modules/@deepseek-ai/dsh` whose package.json names `cli.cjs`.
   *
   * @param {string} dir - the directory npm would have created the shim in.
   * @param {{ nodeExe?: boolean }} [options] - also place npm's adjacent node.exe.
   */
  function officialLayout(dir, { nodeExe = false } = {}) {
    const packageDir = join(dir, "node_modules", "@deepseek-ai", "dsh");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", bin: { dsh: "cli.cjs" } }),
    );
    const entry = join(packageDir, "cli.cjs");
    writeFileSync(entry, "// fixture entry: must only ever be named, never run\n");
    writeFileSync(join(dir, "dsh.cmd"), "@echo off\r\n");
    const node = join(dir, "node.exe");
    if (nodeExe) writeFileSync(node, "");
    return { dir, entry, node };
  }

  /**
   * The environment a Windows session would get, with every common install root
   * blanked so the host (Windows CI in particular) cannot leak its real
   * `%APPDATA%`/`%USERPROFILE%` into the fallback probe. `DSH_HOME` is isolated
   * because `DshProcess.start` writes its bash-env script there.
   */
  function windowsSessionEnv(root, overrides = {}) {
    return {
      PATH: emptyPath(root),
      DSH_HOME: join(root, "dsh-home"),
      APPDATA: "",
      FNM_DIR: "",
      NVM_SYMLINK: "",
      LOCALAPPDATA: "",
      USERPROFILE: "",
      ...overrides,
    };
  }

  /** Run one `DshProcess.start()` failure under a faked win32 platform, with DSH_BINARY=dsh.cmd. */
  async function win32StartFailure(t, { env, cwd }) {
    const priorBinary = process.env.DSH_BINARY;
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    let message;
    try {
      process.env.DSH_BINARY = "dsh.cmd";
      Object.defineProperty(process, "platform", { value: "win32" });
      const child = new DshProcess({
        cwd,
        env,
        sessionId: "fixture",
        route: { provider: "test", model: "test" },
        onEvent() {},
        onStatus() {},
        onQuestion: async () => ({ answers: [] }),
        onLog() {},
        onProtocolError() {},
        onExit() {},
      });
      t.after(() => child.kill());
      await assert.rejects(child.start(), (error) => {
        message = error.message;
        return true;
      });
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      if (priorBinary === undefined) delete process.env.DSH_BINARY;
      else process.env.DSH_BINARY = priorBinary;
    }
    return message;
  }

  test("windowsDshFallbackDirs lists the per-user install roots in priority order", (t) => {
    const root = scratch(t);
    const appData = join(root, "AppData", "Roaming");
    // Mixed-case keys are the point: Windows environment variables are
    // case-insensitive, and the synth envs this module receives are plain objects.
    const dirs = windowsDshFallbackDirs({
      AppData: appData,
      fnm_dir: join(root, "fnm"),
      NVM_SYMLINK: join(root, "nvm"),
      localappdata: join(root, "AppData", "Local"),
      UserProfile: join(root, "Users", "fixture"),
    });
    assert.deepEqual(dirs, [
      join(appData, "npm"),
      join(root, "fnm", "aliases", "default"),
      join(appData, "fnm", "aliases", "default"),
      join(root, "nvm"),
      join(root, "AppData", "Local", "Volta", "bin"),
      join(root, "AppData", "Local", "pnpm"),
      join(root, "Users", "fixture", "scoop", "shims"),
    ]);
  });

  test("windowsDshFallbackDirs skips unset/empty roots and removes duplicates", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    // FNM_DIR/LOCALAPPDATA/USERPROFILE unset; the nvm symlink points at the same
    // directory as %APPDATA%\npm (a crude but realistic collision).
    assert.deepEqual(windowsDshFallbackDirs({ APPDATA: appData, FNM_DIR: "", NVM_SYMLINK: join(appData, "npm") }), [
      join(appData, "npm"),
      join(appData, "fnm", "aliases", "default"),
    ]);
    // Windows paths compare case-insensitively, so a differently-cased duplicate
    // keeps the first spelling instead of being probed twice.
    assert.deepEqual(
      windowsDshFallbackDirs({ APPDATA: appData, NVM_SYMLINK: join(appData, "NPM") }),
      [join(appData, "npm"), join(appData, "fnm", "aliases", "default")],
    );
    assert.deepEqual(windowsDshFallbackDirs({}), []);
  });

  test("win32 resolves the official npm layout under %APPDATA%\\npm when PATH has no launcher", (t) => {
    const root = scratch(t);
    const appData = join(root, "AppData", "Roaming");
    const layout = officialLayout(join(appData, "npm"));
    const env = { PATH: emptyPath(root), APPDATA: appData };
    assert.deepEqual(
      asPlatform("win32", () => resolveDshCommand("dsh", env, root)),
      { command: "node.exe", args: [layout.entry] },
    );
    // npm places node.exe beside the shim on Windows; that one is preferred.
    const secondRoot = scratch(t, "dsh-win-node-");
    const secondAppData = join(secondRoot, "Roaming");
    const withNode = officialLayout(join(secondAppData, "npm"), { nodeExe: true });
    assert.deepEqual(
      asPlatform("win32", () =>
        resolveDshCommand("dsh", { PATH: emptyPath(secondRoot), APPDATA: secondAppData }, secondRoot)),
      { command: withNode.node, args: [withNode.entry] },
    );
  });

  test("win32 prefers a PATH launcher over any common install directory", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    const onPath = officialLayout(join(root, "on-path"));
    // A native launcher in the fallback directory would win if the fallback were
    // consulted before PATH; it must not be.
    const fallbackDir = join(appData, "npm");
    mkdirSync(fallbackDir, { recursive: true });
    writeFileSync(join(fallbackDir, "dsh.exe"), "");
    assert.deepEqual(
      asPlatform("win32", () =>
        resolveDshCommand("dsh", { PATH: onPath.dir, APPDATA: appData }, root)),
      { command: "node.exe", args: [onPath.entry] },
    );
  });

  test("win32 prefers a native dsh.exe/dsh.com inside a fallback directory over its dsh.cmd", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    const nativeLayout = officialLayout(join(appData, "npm"));
    writeFileSync(join(nativeLayout.dir, "dsh.exe"), "");
    assert.deepEqual(
      asPlatform("win32", () =>
        resolveDshCommand("dsh", { PATH: emptyPath(root), APPDATA: appData }, root)),
      { command: join(nativeLayout.dir, "dsh.exe"), args: [] },
    );

    // dsh.com is the other native form and also beats the npm shim.
    const comRoot = scratch(t, "dsh-win-com-");
    const comLayout = officialLayout(join(comRoot, "Roaming", "npm"));
    writeFileSync(join(comLayout.dir, "dsh.com"), "");
    assert.deepEqual(
      asPlatform("win32", () =>
        resolveDshCommand("dsh", { PATH: emptyPath(comRoot), APPDATA: join(comRoot, "Roaming") }, comRoot)),
      { command: join(comLayout.dir, "dsh.com"), args: [] },
    );
  });

  test("win32 keeps scanning common install directories after a non-official dsh.cmd", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    // Highest-priority directory has a custom wrapper (unresolvable), the
    // nvm-windows symlink has a real official install: the fallback must keep
    // going instead of giving up on the first dsh.cmd it sees.
    const customDir = join(appData, "npm");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "dsh.cmd"), "@echo off\r\n");
    const nvmDir = join(root, "nvm");
    const nvmLayout = officialLayout(nvmDir);
    assert.deepEqual(
      asPlatform("win32", () =>
        resolveDshCommand(
          "dsh",
          { PATH: emptyPath(root), APPDATA: appData, NVM_SYMLINK: nvmDir },
          root,
        )),
      { command: "node.exe", args: [nvmLayout.entry] },
    );
  });

  test("win32 never falls back to common install directories for an explicit launcher path", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    // A perfectly resolvable install exists in the fallback directory; it must
    // stay invisible to an explicit path, which is the operator's instruction.
    officialLayout(join(appData, "npm"));
    const explicitDir = join(root, "explicit");
    mkdirSync(explicitDir, { recursive: true });
    const explicit = join(explicitDir, "dsh.cmd");
    const env = { PATH: emptyPath(root), APPDATA: appData };
    // Missing explicit path: left for the loud spawn error.
    assert.deepEqual(asPlatform("win32", () => resolveDshCommand(explicit, env, root)), {
      command: explicit,
      args: [],
    });
    // Existing explicit path with a non-official layout: still no fallback.
    writeFileSync(explicit, "@echo off\r\n");
    assert.deepEqual(asPlatform("win32", () => resolveDshCommand(explicit, env, root)), {
      command: explicit,
      args: [],
    });
  });

  test("win32 leaves dsh untouched when neither PATH nor the common directories have a launcher", (t) => {
    const root = scratch(t);
    const env = {
      PATH: emptyPath(root),
      APPDATA: join(root, "Roaming"),
      FNM_DIR: join(root, "fnm"),
      NVM_SYMLINK: join(root, "nvm"),
      LOCALAPPDATA: join(root, "Local"),
      USERPROFILE: join(root, "User"),
    };
    assert.deepEqual(asPlatform("win32", () => resolveDshCommand("dsh", env, root)), {
      command: "dsh",
      args: [],
    });
    // Also for a bare `dsh.cmd`: the command itself is returned so the spawn
    // error names the launcher the operator configured.
    assert.deepEqual(asPlatform("win32", () => resolveDshCommand("dsh.cmd", env, root)), {
      command: "dsh.cmd",
      args: [],
    });
    // POSIX is untouched even with Windows-style install roots in the env.
    assert.deepEqual(asPlatform("linux", () => resolveDshCommand("dsh", env, root)), {
      command: "dsh",
      args: [],
    });
  });

  test("windowsDshLookup reports PATH hits first, fallback hits second, and de-duplicates", (t) => {
    const root = scratch(t);
    const appData = join(root, "Roaming");
    const fallbackDir = join(appData, "npm");
    officialLayout(fallbackDir);
    writeFileSync(join(fallbackDir, "dsh.exe"), "");
    const pathDir = join(root, "on-path");
    mkdirSync(pathDir, { recursive: true });
    writeFileSync(join(pathDir, "dsh.cmd"), "@echo off\r\n");
    const nvmDir = join(root, "nvm");
    mkdirSync(nvmDir, { recursive: true });
    writeFileSync(join(nvmDir, "dsh.com"), "");

    const lookup = windowsDshLookup(
      { PATH: pathDir + ";" + fallbackDir, APPDATA: appData, NVM_SYMLINK: nvmDir },
      root,
    );
    // PATH order first; the fallback directory appears twice on PATH, and its
    // launcher files must not be reported again as fallback hits.
    assert.deepEqual(lookup.pathHits, [
      join(pathDir, "dsh.cmd"),
      join(fallbackDir, "dsh.exe"),
      join(fallbackDir, "dsh.cmd"),
    ]);
    assert.deepEqual(lookup.fallbackHits, [join(nvmDir, "dsh.com")]);
    assert.deepEqual(lookup.fallbackDirs, [
      join(appData, "npm"),
      join(appData, "fnm", "aliases", "default"),
      nvmDir,
    ]);

    // A root with no launcher anywhere: both hit lists are empty, but the probe
    // list still names what was searched (that is what the message relies on).
    const emptyAppData = join(root, "Empty", "Roaming");
    const empty = windowsDshLookup({ PATH: emptyPath(root), APPDATA: emptyAppData }, root);
    assert.deepEqual(empty.pathHits, []);
    assert.deepEqual(empty.fallbackHits, []);
    assert.deepEqual(empty.fallbackDirs, [
      join(emptyAppData, "npm"),
      join(emptyAppData, "fnm", "aliases", "default"),
    ]);
  });

  test("win32 spawn errors separate a missing launcher from an unresolvable one", async (t) => {
    const root = scratch(t);
    const cwd = join(root, "cwd");
    mkdirSync(cwd, { recursive: true });

    const missing = await win32StartFailure(t, {
      env: windowsSessionEnv(root),
      cwd,
    });
    assert.match(missing, /could not find a dsh launcher/);
    assert.match(missing, /DSH_BINARY/);
    assert.match(missing, /docs\/WINDOWS\.md/);
    // "Install it" advice must not be mixed with "fix your launcher" wording.
    assert.doesNotMatch(missing, /official npm/);
    assert.doesNotMatch(missing, /Node entry point/);
    assert.doesNotMatch(missing, /layout/);

    const shimDir = join(root, "custom-shim");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, "dsh.cmd"), "@echo off\r\n");
    const unresolved = await win32StartFailure(t, {
      env: windowsSessionEnv(root, { PATH: shimDir }),
      cwd,
    });
    assert.match(unresolved, /Node entry point/);
    assert.match(unresolved, /official npm/);
    assert.match(unresolved, /DSH_BINARY/);
    assert.match(unresolved, /docs\/WINDOWS\.md/);
    // The launcher that was found is named so the user can go replace it.
    assert.match(unresolved, new RegExp(`\\(found: ${shimDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.doesNotMatch(unresolved, /could not find a dsh launcher/);
  });

  test("browser gap stderr is written once per distinct reason, then stays silent", (t) => {
    const firstRoot = scratch(t, "dsh-win-browser-a-");
    const secondRoot = scratch(t, "dsh-win-browser-b-");
    const prior = {};
    for (const key of [
      "PASEO_SERVER_BROWSER_DATA",
      "PASEO_SERVER_BROWSER_RUNTIME",
      "PASEO_HOME",
    ]) {
      prior[key] = process.env[key];
    }
    const writes = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
      writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    };
    try {
      const banner = /^\[deepseek-harness-native\] no browser MCP server: /;
      process.env.PASEO_SERVER_BROWSER_DATA = firstRoot;
      // The bridge is absent from both roots, as it is for a profile without
      // the Server Browser plugin: no timeline gap, but one stderr line.
      assert.equal(browserMcpGap(process.cwd()), undefined);
      assert.equal(browserMcpGap(process.cwd()), undefined);
      assert.equal(writes.length, 1);
      assert.match(writes[0], banner);
      assert.ok(writes[0].includes(join(firstRoot, "mcp-bridge.mjs")), writes[0]);

      // Another data root is another reason: one more line, still one per reason.
      process.env.PASEO_SERVER_BROWSER_DATA = secondRoot;
      assert.equal(browserMcpGap(process.cwd()), undefined);
      assert.equal(writes.length, 2);
      assert.ok(writes[1].includes(join(secondRoot, "mcp-bridge.mjs")), writes[1]);

      // The exported writer is the same line with the same de-duplication rule.
      const reason = `fixture reason ${firstRoot}`;
      logBrowserGap(reason);
      logBrowserGap(reason);
      assert.equal(writes.length, 3);
      assert.ok(writes[2].startsWith("[deepseek-harness-native] no browser MCP server: "), writes[2]);
      assert.ok(writes[2].includes(reason), writes[2]);
    } finally {
      process.stderr.write = originalWrite;
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
};
