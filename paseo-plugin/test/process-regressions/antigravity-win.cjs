/**
 * Windows-adaptation regressions for the Antigravity console.
 *
 * Three branches are invisible on Linux/macOS and used to be untestable without a Windows host:
 *
 *  - agy discovery on win32: `;` PATH lists, PATHEXT-style `.exe/.cmd/.bat` completion, quoted
 *    PATH entries, backslash configured paths and `%LOCALAPPDATA%\agy\bin\agy.exe`;
 *  - directory links as junctions plus the EPERM/EACCES file-symlink degrade (pure helpers —
 *    nothing here creates a link or mirrors a profile);
 *  - the per-account session environment: `USERPROFILE` must follow `HOME` on Windows.
 *
 * The platform is always an explicit argument, so this runs unchanged in POSIX CI. Every fixture
 * is a throwaway `mkdtemp` directory; no real `$DSH_HOME` / `~/.dsh` is read or written.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

module.exports = function register({ test, assert }) {
  const paths = require("../../server/antigravity/paths.ts");
  const profile = require("../../server/antigravity/profile.ts");
  const agy = require("../../server/antigravity/agy.ts");
  const { SYSTEM_ACCOUNT_ID } = require("../../shared/antigravity/contracts.ts");

  function fixture(t, prefix = "paseo-antigravity-win-") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function makeExecutable(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(filePath, 0o755);
    return filePath;
  }

  function writeJson(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
  }

  // -------------------------------------------------------------------------
  // agy candidate construction
  // -------------------------------------------------------------------------

  test("buildAgyCandidates splits win32 PATH on ';' and tries .exe before .cmd before .bat", () => {
    const home = path.join(path.sep, "users", "tester");
    const candidates = paths.buildAgyCandidates("agy", home, "C:\\first;C:\\second", [], "win32");
    assert.deepEqual(candidates, [
      path.join("C:\\first", "agy.exe"),
      path.join("C:\\first", "agy.cmd"),
      path.join("C:\\first", "agy.bat"),
      path.join("C:\\second", "agy.exe"),
      path.join("C:\\second", "agy.cmd"),
      path.join("C:\\second", "agy.bat"),
      path.join(home, ".local", "bin", "agy.exe"),
    ]);
    assert.ok(
      candidates.indexOf(path.join("C:\\first", "agy.exe")) <
        candidates.indexOf(path.join("C:\\first", "agy.cmd")),
      "agy.exe must be tried before agy.cmd",
    );
  });

  test("buildAgyCandidates strips quotes from win32 PATH entries", () => {
    const home = path.join(path.sep, "users", "tester");
    const candidates = paths.buildAgyCandidates(
      null,
      home,
      '"C:\\Program Files\\agy";"C:\\tools";',
      [],
      "win32",
    );
    assert.deepEqual(candidates, [
      path.join("C:\\Program Files\\agy", "agy.exe"),
      path.join("C:\\Program Files\\agy", "agy.cmd"),
      path.join("C:\\Program Files\\agy", "agy.bat"),
      path.join("C:\\tools", "agy.exe"),
      path.join("C:\\tools", "agy.cmd"),
      path.join("C:\\tools", "agy.bat"),
      path.join(home, ".local", "bin", "agy.exe"),
    ]);
    assert.ok(
      candidates.every((candidate) => !candidate.includes('"')),
      "quoted PATH entries must not leak quotes into candidates",
    );
  });

  test("buildAgyCandidates treats configured backslash commands as paths on win32", () => {
    const home = path.join(path.sep, "users", "tester");
    const absoluteWindowsPath = "C:\\tools\\agy.exe";
    const fromAbsolute = paths.buildAgyCandidates(absoluteWindowsPath, home, "", [], "win32");
    assert.equal(fromAbsolute[0], absoluteWindowsPath, "an absolute configured path is used as-is");

    const relativeWindowsPath = "tools\\agy.exe";
    const fromRelative = paths.buildAgyCandidates(relativeWindowsPath, home, "", [], "win32");
    assert.equal(fromRelative[0], path.resolve(home, relativeWindowsPath));
    assert.equal(
      fromRelative.length,
      2,
      "a configured path must not be expanded through PATH-style executable names",
    );
  });

  test("buildAgyCandidates keeps the POSIX order and does not append Windows extensions", () => {
    const home = "/home/tester";
    const pathEnv = ["/usr/bin", "/opt/bin", "/usr/local/bin"].join(path.delimiter);
    const candidates = paths.buildAgyCandidates(null, home, pathEnv, [], "linux");
    assert.deepEqual(candidates, [
      path.join("/usr/bin", "agy"),
      path.join("/opt/bin", "agy"),
      path.join("/usr/local/bin", "agy"),
      path.join(home, ".local", "bin", "agy"),
    ]);

    const configured = paths.buildAgyCandidates("/opt/agy/bin/agy", home, pathEnv, [], "linux");
    assert.equal(configured[0], "/opt/agy/bin/agy");
    assert.deepEqual(
      configured.slice(1),
      candidates,
      "after a configured path the ordinary PATH lookup still applies",
    );

    const defaults = paths.buildAgyCandidates(null, home, "", undefined, "linux");
    assert.deepEqual(defaults.slice(-2), ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"]);
  });

  test("defaultAgySystemCandidates uses %LOCALAPPDATA% on win32 and classic paths on POSIX", () => {
    const home = path.join(path.sep, "users", "tester");
    assert.deepEqual(
      paths.defaultAgySystemCandidates(home, "win32", {
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      }),
      [path.join("C:\\Users\\tester\\AppData\\Local", "agy", "bin", "agy.exe")],
    );
    assert.deepEqual(paths.defaultAgySystemCandidates(home, "win32", { LOCALAPPDATA: "  " }), [
      path.join(home, "AppData", "Local", "agy", "bin", "agy.exe"),
    ]);
    assert.deepEqual(paths.defaultAgySystemCandidates(home, "linux", {}), [
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]);

    // An explicit list always wins over the win32 default.
    const explicit = paths.buildAgyCandidates(null, home, "", ["C:\\custom\\agy.exe"], "win32");
    assert.equal(explicit.at(-1), "C:\\custom\\agy.exe");
    assert.ok(!explicit.includes(path.join(home, "AppData", "Local", "agy", "bin", "agy.exe")));
  });

  // -------------------------------------------------------------------------
  // resolveAgySync on a simulated win32 host
  // -------------------------------------------------------------------------

  test("resolveAgySync finds agy.exe on a win32 PATH before .cmd, home and %LOCALAPPDATA%", (t) => {
    const root = fixture(t);
    const paseoHomeDir = path.join(root, "paseo-home");
    const homeDir = path.join(root, "home");
    const pathDir = path.join(root, "windows-path");
    fs.mkdirSync(paseoHomeDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const exe = makeExecutable(path.join(pathDir, "agy.exe"));
    const cmd = makeExecutable(path.join(pathDir, "agy.cmd"));
    const localAppData = path.join(root, "local-appdata");
    const systemAgy = makeExecutable(path.join(localAppData, "agy", "bin", "agy.exe"));
    const homeAgy = makeExecutable(path.join(homeDir, ".local", "bin", "agy.exe"));

    const base = {
      paseoHome: paseoHomeDir,
      homeDir,
      pathEnv: pathDir,
      platform: "win32",
      env: { LOCALAPPDATA: localAppData },
    };

    // Both agy.exe and agy.cmd are on PATH: the .exe wins.
    assert.equal(paths.resolveAgySync(base), exe);
    // PATH wins over the ~/.local/bin and %LOCALAPPDATA% fallbacks.
    assert.notEqual(paths.resolveAgySync(base), homeAgy);

    // Without PATH, ~/.local/bin/agy.exe comes before %LOCALAPPDATA%.
    assert.equal(paths.resolveAgySync({ ...base, pathEnv: "" }), homeAgy);

    // %LOCALAPPDATA%\agy\bin\agy.exe is the last fallback.
    fs.rmSync(path.join(homeDir, ".local", "bin", "agy.exe"));
    assert.equal(paths.resolveAgySync({ ...base, pathEnv: "" }), systemAgy);

    // A directory containing only the .cmd shim still resolves.
    fs.rmSync(exe);
    assert.equal(paths.resolveAgySync(base), cmd);

    // A configured command from config.json is tried before PATH.
    writeJson(path.join(paseoHomeDir, "config.json"), {
      agents: { providers: { antigravity: { command: [systemAgy, "acp"] } } },
    });
    assert.equal(paths.resolveAgySync(base), systemAgy);
  });

  test("resolveAgySync keeps POSIX behavior on POSIX hosts and under explicit linux platform", (t) => {
    const root = fixture(t);
    const paseoHomeDir = path.join(root, "paseo-home");
    const homeDir = path.join(root, "home");
    fs.mkdirSync(paseoHomeDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const bin = path.join(root, "posix-bin");
    const agyPath = makeExecutable(path.join(bin, "agy"));

    const posixOptions = {
      paseoHome: paseoHomeDir,
      homeDir,
      pathEnv: bin,
      systemCandidates: [],
      platform: "linux",
    };
    assert.equal(paths.resolveAgySync(posixOptions), agyPath);
    if (process.platform !== "win32") {
      const defaultOptions = {
        paseoHome: paseoHomeDir,
        homeDir,
        pathEnv: bin,
        systemCandidates: [],
      };
      assert.equal(paths.resolveAgySync(defaultOptions), agyPath);
    }

    // A win32-only agy.exe must not be discovered on POSIX.
    fs.rmSync(agyPath);
    makeExecutable(path.join(bin, "agy.exe"));
    assert.equal(paths.resolveAgySync(posixOptions), null);
    if (process.platform !== "win32") {
      assert.equal(
        paths.resolveAgySync({
          paseoHome: paseoHomeDir,
          homeDir,
          pathEnv: bin,
          systemCandidates: [],
        }),
        null,
      );
    }
  });

  // -------------------------------------------------------------------------
  // Junction selection and the file-symlink privilege degrade
  // -------------------------------------------------------------------------

  test("linkModeForTarget selects junctions only for win32 directories", () => {
    assert.equal(profile.linkModeForTarget(true, "win32"), "junction");
    assert.equal(profile.linkModeForTarget(false, "win32"), undefined);
    assert.equal(profile.linkModeForTarget(true, "linux"), undefined);
    assert.equal(profile.linkModeForTarget(false, "linux"), undefined);
    assert.equal(profile.linkModeForTarget(true, "darwin"), undefined);
    assert.equal(profile.linkModeForTarget(false, "darwin"), undefined);
  });

  test("isWindowsLinkPrivilegeError only degrades Windows EPERM/EACCES link failures", () => {
    const withCode = (code) => Object.assign(new Error(code), { code });
    assert.equal(profile.isWindowsLinkPrivilegeError(withCode("EPERM"), "win32"), true);
    assert.equal(profile.isWindowsLinkPrivilegeError(withCode("EACCES"), "win32"), true);
    for (const code of ["EEXIST", "ENOENT", "EXDEV", "EINVAL", "ENOTDIR", "UNKNOWN"]) {
      assert.equal(profile.isWindowsLinkPrivilegeError(withCode(code), "win32"), false, code);
    }
    assert.equal(profile.isWindowsLinkPrivilegeError(withCode("EPERM"), "linux"), false);
    assert.equal(profile.isWindowsLinkPrivilegeError(withCode("EACCES"), "darwin"), false);
    assert.equal(profile.isWindowsLinkPrivilegeError(new Error("no code"), "win32"), false);
    assert.equal(profile.isWindowsLinkPrivilegeError(null, "win32"), false);
    assert.equal(profile.isWindowsLinkPrivilegeError(undefined, "win32"), false);
  });

  // -------------------------------------------------------------------------
  // USERPROFILE isolation
  // -------------------------------------------------------------------------

  test("sessionEnv syncs USERPROFILE and disables auto-update on win32 while keeping POSIX output unchanged", () => {
    const accountId = "a1234567";
    const home = paths.profileHome(accountId);
    const cliDir = paths.profileCliDir(accountId);

    const posix = agy.sessionEnv(accountId, {}, "linux");
    assert.deepEqual(posix, {
      HOME: home,
      SSH_CONNECTION: agy.FAKE_SSH_CONNECTION,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      ANTIGRAVITY_HOME: cliDir,
    });
    assert.deepEqual(Object.keys(posix).sort(), [
      "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
      "ANTIGRAVITY_HOME",
      "HOME",
      "SSH_CONNECTION",
    ]);

    const win32 = agy.sessionEnv(accountId, {}, "win32");
    assert.equal(win32.HOME, home);
    assert.equal(win32.USERPROFILE, home, "Windows native tools read USERPROFILE, not HOME");
    assert.equal(
      win32.AGY_CLI_DISABLE_AUTO_UPDATE,
      "true",
      "win32 disables agy auto_updater with strict \"true\" so --bg-updater cannot flash a console",
    );
    const { USERPROFILE, AGY_CLI_DISABLE_AUTO_UPDATE, ...withoutWin32Only } = win32;
    assert.equal(USERPROFILE, home);
    assert.equal(AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.deepEqual(withoutWin32Only, posix, "win32 adds USERPROFILE and AGY_CLI_DISABLE_AUTO_UPDATE only");

    // An inherited SSH_CONNECTION is kept on both platforms.
    const inherited = { SSH_CONNECTION: "10.0.0.5 1234 10.0.0.5 5678" };
    assert.equal(agy.sessionEnv(accountId, inherited, "win32").SSH_CONNECTION, inherited.SSH_CONNECTION);
    assert.equal(agy.sessionEnv(accountId, inherited, "linux").SSH_CONNECTION, inherited.SSH_CONNECTION);

    // SYSTEM_ACCOUNT_ID keeps the real HOME/USERPROFILE on both platforms, and only disables auto-update on win32.
    assert.deepEqual(agy.sessionEnv(SYSTEM_ACCOUNT_ID, {}, "win32"), {
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    assert.deepEqual(agy.sessionEnv(SYSTEM_ACCOUNT_ID, {}, "linux"), {});

    // commandEnv always sets AGY_CLI_DISABLE_AUTO_UPDATE="true" (not "1") on every platform.
    assert.equal(agy.commandEnv(accountId).AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.equal(agy.commandEnv(SYSTEM_ACCOUNT_ID).AGY_CLI_DISABLE_AUTO_UPDATE, "true");

    // The default platform is this host's platform.
    const hostDefault = agy.sessionEnv(accountId, {});
    if (process.platform === "win32") {
      assert.equal(hostDefault.USERPROFILE, home);
      assert.equal(hostDefault.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    } else {
      assert.equal("USERPROFILE" in hostDefault, false);
      assert.equal("AGY_CLI_DISABLE_AUTO_UPDATE" in hostDefault, false);
    }
  });
};
