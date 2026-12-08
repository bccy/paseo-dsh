/**
 * Windows Paseo CLI discovery/safe launch and cross-profile model-route hints.
 *
 * `findPaseoSync`/`findPaseoAsync` used to execute `paseo.cmd` directly, which
 * cannot work on Windows (`spawn`/`execFile` reject it with EINVAL), and doctor
 * therefore reported "paseo CLI not checked" on every Windows desktop install.
 * The fix has two launch shapes — the desktop app's `Paseo.exe` plus the bundled
 * daemon entrypoint with `ELECTRON_RUN_AS_NODE=1`, or a `cmd.exe /d /s /c` call
 * with fixed whitelisted arguments — plus desktop-location and PATH candidate
 * discovery, and a read-only hint that points at a sibling profile's existing
 * model route instead of copying it.
 *
 * Everything here is platform- and host-independent: Windows is simulated with
 * explicit `platform`/`env` arguments and a recording runner, no real `paseo`,
 * `cmd.exe`, Paseo install or `$DSH_HOME` is ever executed or read. Every
 * fixture is a `mkdtemp` directory removed when its test ends.
 *
 * Run with `cd paseo-plugin && npm run test:process` (this module is required by
 * `test/process.test.cjs` after one shared build; see the README in this dir).
 */
"use strict";

const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { pathToFileURL } = require("node:url");

/** A profile patch with both halves of a working route: llm-pi-ai providers + agent-default-model. */
const ROUTE_PATCH = [
  "- id: llm-pi-ai",
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  "  config:",
  "    providers:",
  "      gateway:",
  "        apiKeyEnv: GATEWAY_KEY",
  "        models:",
  "          - id: model-1",
  "- id: agent-default-model",
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  "  config:",
  "    provider: gateway",
  "    model: model-1",
  "",
].join("\n");

const PROFILE = "paseo";

/** The profile manifest `bootstrap.ts` writes, so the profile is a loadable one. */
const PROFILE_MANIFEST = {
  name: `dsh-profile-${PROFILE}`,
  private: true,
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-paseo-bridge"] } },
};

module.exports = function register({ test, assert, buildDir, requireBuilt }) {
  let doctorCorePromise;
  /** The compiled `server/doctor-core.mjs`; ESM, so it is dynamically imported. */
  function loadDoctorCore() {
    doctorCorePromise ??= import(pathToFileURL(join(buildDir, "server", "doctor-core.mjs")).href);
    return doctorCorePromise;
  }

  let yamlParser;
  /** The same `yaml` parser shape `loadYaml()` hands to `inspectInstallFiles()`. */
  function loadYamlParser() {
    yamlParser ??= { name: "yaml", module: require("yaml") };
    return yamlParser;
  }

  function tempDir(t, prefix) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  /**
   * A throwaway DSH home whose current profile has a loadable manifest and
   * bridge plus the given patch. Nothing else under `profiles/` exists here —
   * the route-hint tests add siblings explicitly.
   */
  function makeHome(t, patch = "[]\n") {
    const home = tempDir(t, "paseo-doctor-win-home-");
    const profileDir = join(home, "profiles", PROFILE);
    const bridgeDir = join(profileDir, "node_modules", "dsh-paseo-bridge");
    mkdirSync(join(bridgeDir, "lib"), { recursive: true });
    writeFileSync(join(bridgeDir, "lib", "index.js"), "");
    writeFileSync(join(profileDir, "package.json"), `${JSON.stringify(PROFILE_MANIFEST, null, 2)}\n`);
    const patchPath = join(profileDir, "cordis.patch.yml");
    writeFileSync(patchPath, patch);
    return { home, profileDir, patchPath };
  }

  /** Write one sibling profile's patch. */
  function writeSibling(home, profile, patch) {
    const dir = join(home, "profiles", profile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cordis.patch.yml"), patch);
    return join(dir, "cordis.patch.yml");
  }

  /** A recording stand-in for `runner.exec`: the test decides what each probe answers. */
  function recordingRunner(respond) {
    const calls = [];
    return {
      calls,
      exec(command, args, opts = {}) {
        calls.push({ command, args: [...args], env: opts.env });
        return respond(command, args, opts);
      },
      execAsync: async (command, args, opts = {}) => {
        calls.push({ command, args: [...args], env: opts.env });
        return respond(command, args, opts);
      },
    };
  }

  /** `doctorOptions` minus the fixture-specific parts, shared by every full run. */
  function doctorOptions(home, env, runner, platform = "win32") {
    return {
      dshHome: home,
      profile: PROFILE,
      pluginVersion: "0.2.16",
      launcher: { command: "dsh", args: [] },
      env,
      runner,
      yamlParser: loadYamlParser(),
      // The compiled tree has no .ts assets; an explicit complete list keeps the
      // bridge rows out of these assertions.
      bridgeFiles: ["lib/index.js"],
      checkBundledPaseo: false,
      skipDumpConfig: true,
      platform,
    };
  }

  /**
   * A desktop app layout under a temp root: `<root>/Paseo/{Paseo.exe,
   * resources/bin/paseo.cmd, resources/app.asar, resources/app.asar.unpacked/
   * dist/daemon/node-entrypoint-runner.js}`. Returns the paths the assertions
   * compare to.
   */
  function desktopAppFixture(t) {
    const root = tempDir(t, "paseo-doctor-win-desktop-");
    const app = join(root, "Paseo");
    const bin = join(app, "resources", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "paseo.cmd"), "@echo off\r\n");
    const exe = join(app, "Paseo.exe");
    writeFileSync(exe, "");
    const asar = join(app, "resources", "app.asar");
    writeFileSync(asar, "");
    const cliEntry = join(asar, "node_modules", "@getpaseo", "cli", "dist", "index.js");
    const runner = join(app, "resources", "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
    mkdirSync(dirname(runner), { recursive: true });
    writeFileSync(runner, "");
    return { root, app, bin, cmd: join(bin, "paseo.cmd"), exe, asar, cliEntry, runner };
  }

  /** Probe answers for a win32 doctor run: dsh version + desktop Paseo.exe. */
  function win32Responder(exe) {
    return (command, args) => {
      if (command === "dsh" && args.includes("--version")) return "0.2.2-rc.5";
      if (command === exe && args.includes("--version")) return "0.20.1";
      if (command === exe && args.includes("plugin")) return "dsh-paseo  0.2.16  running";
      return undefined;
    };
  }

  // ---- 1. desktop CLI locations ------------------------------------------

  test("windowsPaseoCandidates lists the desktop CLI locations in priority order and skips missing env entries", async () => {
    const { windowsPaseoCandidates } = await loadDoctorCore();
    // Windows env names are case-insensitive; a daemon can hand over either spelling.
    assert.deepEqual(
      windowsPaseoCandidates({ PROGRAMFILES: "C:\\Program Files", LocalAppData: "C:\\Users\\me\\AppData\\Local" }),
      [
        join("C:\\Program Files", "Paseo", "resources", "bin", "paseo.cmd"),
        join("C:\\Users\\me\\AppData\\Local", "Programs", "Paseo", "resources", "bin", "paseo.cmd"),
      ],
    );
    assert.deepEqual(windowsPaseoCandidates({ ProgramFiles: "D:\\Apps" }), [
      join("D:\\Apps", "Paseo", "resources", "bin", "paseo.cmd"),
    ]);
    assert.deepEqual(windowsPaseoCandidates({ LOCALAPPDATA: "E:\\Local" }), [
      join("E:\\Local", "Programs", "Paseo", "resources", "bin", "paseo.cmd"),
    ]);
    assert.deepEqual(windowsPaseoCandidates({}), []);
    assert.deepEqual(windowsPaseoCandidates({ ProgramFiles: "   ", LOCALAPPDATA: "" }), []);
  });

  // ---- 2. shell-free launches --------------------------------------------

  test("resolvePaseoLaunch keeps POSIX/native launches unchanged and copies args", async () => {
    const { resolvePaseoLaunch } = await loadDoctorCore();
    const env = { PATH: "/usr/bin" };
    const args = ["--version"];
    const launch = resolvePaseoLaunch("/opt/paseo/bin/paseo", args, env, "linux");
    assert.deepEqual(launch, { command: "/opt/paseo/bin/paseo", args: ["--version"], env });
    assert.notEqual(launch.args, args, "the result must own its args so the probe cannot alias them");
    // Off Windows a .cmd is never reinterpreted: the caller's normal error is the answer.
    assert.deepEqual(resolvePaseoLaunch("C:\\tools\\paseo.cmd", ["--version"], env, "darwin"), {
      command: "C:\\tools\\paseo.cmd",
      args: ["--version"],
      env,
    });
  });

  test("resolvePaseoLaunch runs the desktop app's Paseo.exe with the daemon runner and ELECTRON_RUN_AS_NODE", async (t) => {
    const { resolvePaseoLaunch } = await loadDoctorCore();
    const app = desktopAppFixture(t);
    const env = { ProgramFiles: "C:\\Program Files" };
    const launch = resolvePaseoLaunch(app.cmd, ["--version"], env, "win32");
    assert.equal(launch.command, app.exe);
    assert.deepEqual(launch.args, [
      "--disable-warning=DEP0040",
      app.runner,
      "node-script",
      app.cliEntry,
      "--version",
    ]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(launch.env.PASEO_NODE_ENV, "production");
    assert.equal(launch.env.PASEO_CLI, app.cmd);
    assert.equal(launch.env.ProgramFiles, "C:\\Program Files", "the caller's environment must survive");
    // `plugin ls` goes through exactly the same shape.
    const list = resolvePaseoLaunch(app.cmd, ["plugin", "ls"], env, "win32");
    assert.equal(list.command, app.exe);
    assert.deepEqual(list.args, [
      "--disable-warning=DEP0040",
      app.runner,
      "node-script",
      app.cliEntry,
      "plugin",
      "ls",
    ]);
  });

  test("resolvePaseoLaunch falls back to cmd.exe /d /s /c with only whitelisted args", async (t) => {
    const { resolvePaseoLaunch } = await loadDoctorCore();
    const dir = tempDir(t, "paseo-doctor-win-cmd-");
    const cmd = join(dir, "paseo.cmd");
    writeFileSync(cmd, "");
    const bat = join(dir, "paseo.bat");
    writeFileSync(bat, "");
    const env = { ComSpec: "C:\\Windows\\system32\\cmd.exe" };
    assert.deepEqual(resolvePaseoLaunch(cmd, ["--version"], env, "win32"), {
      command: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", `""${cmd}" --version"`],
      env,
      windowsVerbatimArguments: true,
    });
    // `.bat` is handled identically; without ComSpec the fallback is `cmd.exe`.
    assert.deepEqual(resolvePaseoLaunch(bat, ["plugin", "ls"], {}, "win32"), {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `""${bat}" plugin ls"`],
      env: {},
      windowsVerbatimArguments: true,
    });
    // Injection guard: anything cmd.exe could reinterpret must refuse the launch
    // (doctor reports "not found") rather than be spliced into the command line.
    for (const unsafe of ["a&b", "a|b", "a b", "a>b", "a<b", "a^b", 'a"b', "a\nb", "%PATH%", "$(x)", ""]) {
      assert.equal(
        resolvePaseoLaunch(cmd, [unsafe], {}, "win32"),
        undefined,
        `unsafe arg ${JSON.stringify(unsafe)} must not reach cmd.exe`,
      );
    }
    assert.equal(resolvePaseoLaunch(cmd, ["plugin ls"], {}, "win32"), undefined);
    // A path that could break out of quoting or carry cmd metacharacters is refused too.
    for (const badName of ['pass"word.cmd', "a&b.cmd", "a%PATH%.cmd"]) {
      assert.equal(resolvePaseoLaunch(join(dir, badName), ["--version"], {}, "win32"), undefined);
    }
  });

  // ---- 3. sibling model-route discovery ----------------------------------

  test("findReusableRouteProfiles returns only sibling profiles with a non-empty route, in stable order", async (t) => {
    const { findReusableRouteProfiles } = await loadDoctorCore();
    const yaml = loadYamlParser();
    const home = tempDir(t, "paseo-doctor-win-routes-");
    const profiles = join(home, "profiles");
    const writeProfile = (name, text) => {
      mkdirSync(join(profiles, name), { recursive: true });
      writeFileSync(join(profiles, name, "cordis.patch.yml"), text);
    };
    // The current profile already has a route too: it must still be excluded.
    writeProfile(PROFILE, ROUTE_PATCH);
    writeProfile("web", ROUTE_PATCH);
    writeProfile("acp", ROUTE_PATCH);
    writeProfile("broken", "this is: [not, valid yaml\n");
    writeProfile("empty", "[]\n");
    writeProfile("empty-providers", ["- id: llm-pi-ai", "  config:", "    providers: {}", ""].join("\n"));

    const names = [PROFILE, "web", "acp", "broken", "empty", "empty-providers"];
    const before = new Map(names.map((name) => [name, readFileSync(join(profiles, name, "cordis.patch.yml"), "utf8")]));

    const found = findReusableRouteProfiles({ dshHome: home, profile: PROFILE, yaml });
    assert.deepEqual(found, [
      { profile: "web", path: join(profiles, "web", "cordis.patch.yml") },
      { profile: "acp", path: join(profiles, "acp", "cordis.patch.yml") },
    ]);
    for (const [name, text] of before) {
      assert.equal(
        readFileSync(join(profiles, name, "cordis.patch.yml"), "utf8"),
        text,
        `${name}/cordis.patch.yml must not be rewritten by the scan`,
      );
    }
    // Missing dir, missing parser: "no candidates", never a throw.
    assert.deepEqual(findReusableRouteProfiles({ dshHome: join(home, "missing"), profile: PROFILE, yaml }), []);
    assert.deepEqual(findReusableRouteProfiles({ dshHome: home, profile: PROFILE }), []);
  });

  // ---- 4. doctor's route row carries the hint ----------------------------

  test("runDoctorChecks appends the sibling-route hint to a failing model route and leaves a configured one alone", async (t) => {
    const doctor = await loadDoctorCore();
    const yaml = loadYamlParser();
    const webHome = makeHome(t, "[]\n");
    const webPatch = writeSibling(webHome.home, "web", ROUTE_PATCH);
    const makeRunner = () =>
      recordingRunner((command, args) =>
        command === "dsh" && args.includes("--version") ? "0.2.2-rc.5" : undefined,
      );

    const runner = makeRunner();
    const report = doctor.runDoctorChecks(
      doctorOptions(webHome.home, { PATH: "" }, runner, "linux"),
    );
    const route = report.checks.find((check) => check.id === "model-route");
    assert.ok(route, "the model-route row must be present");
    assert.equal(route.level, "fail", "the hint must not change the route's level");
    assert.match(route.detail, /Another profile under this DSH home already has a model route/);
    assert.ok(route.detail.includes(`web (${webPatch})`), route.detail);
    assert.match(route.detail, /Nothing is copied automatically/);
    assert.match(route.fixHint, /llm-pi-ai and agent-default-model/);
    assert.ok(route.fixHint.includes(webHome.patchPath), route.fixHint);

    // The same data at the inspection layer, before evaluation adds its own wording.
    const inspection = doctor.inspectInstallFiles({
      dshHome: webHome.home,
      profile: PROFILE,
      env: { PATH: "" },
      launcher: { command: "dsh", args: [] },
      yamlParser: yaml,
      bridgeFiles: ["lib/index.js"],
      platform: "linux",
    });
    assert.ok(inspection.patch.fixHint.includes(`web (${webPatch})`), inspection.patch.fixHint);

    // Control: when the current profile's route is configured there is no hint.
    const configuredHome = makeHome(t, ROUTE_PATCH);
    writeSibling(configuredHome.home, "web", ROUTE_PATCH);
    const configured = doctor.runDoctorChecks(
      doctorOptions(configuredHome.home, { PATH: "" }, makeRunner(), "linux"),
    );
    const configuredRoute = configured.checks.find((check) => check.id === "model-route");
    assert.ok(configuredRoute);
    assert.equal(configuredRoute.level, "ok");
    assert.ok(!/Another profile/.test(configuredRoute.detail ?? ""), "a configured route must not hint");
  });

  // ---- 5. win32 doctor probing -------------------------------------------

  test("win32 doctor probes the desktop app CLI through Paseo.exe and never executes paseo.cmd", async (t) => {
    const doctor = await loadDoctorCore();
    const home = makeHome(t);
    const app = desktopAppFixture(t);
    const runner = recordingRunner(win32Responder(app.exe));
    const report = doctor.runDoctorChecks(
      doctorOptions(home.home, { ProgramFiles: app.root, PATH: "" }, runner),
    );
    assert.equal(report.paseoVersion, "0.20.1");
    const paseoCli = report.checks.find((check) => check.id === "paseo-cli");
    assert.ok(paseoCli);
    assert.equal(paseoCli.level, "ok");

    const versionCall = runner.calls.find((call) => call.command === app.exe && call.args.at(-1) === "--version");
    assert.ok(versionCall, JSON.stringify(runner.calls));
    assert.deepEqual(versionCall.args, [
      "--disable-warning=DEP0040",
      app.runner,
      "node-script",
      app.cliEntry,
      "--version",
    ]);
    assert.equal(versionCall.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(versionCall.env.PASEO_NODE_ENV, "production");
    const listCall = runner.calls.find((call) => call.command === app.exe && call.args.at(-1) === "ls");
    assert.ok(listCall, "`plugin ls` must go through the same launch");
    assert.deepEqual(listCall.args, [
      "--disable-warning=DEP0040",
      app.runner,
      "node-script",
      app.cliEntry,
      "plugin",
      "ls",
    ]);
    assert.equal(listCall.env.ELECTRON_RUN_AS_NODE, "1");
    assert.ok(
      !runner.calls.some((call) => /paseo\.cmd$/i.test(call.command)),
      "the .cmd must never be the executed command",
    );
  });

  test("win32 async doctor uses the same shell-free launch path", async (t) => {
    const doctor = await loadDoctorCore();
    const home = makeHome(t);
    const app = desktopAppFixture(t);
    const responder = win32Responder(app.exe);
    const calls = [];
    const runner = {
      exec: async (command, args, opts = {}) => {
        calls.push({ command, args: [...args], env: opts.env });
        return responder(command, args, opts);
      },
    };
    const report = await doctor.runDoctorChecksAsync(
      doctorOptions(home.home, { ProgramFiles: app.root, PATH: "" }, runner),
    );
    assert.equal(report.paseoVersion, "0.20.1");
    assert.ok(calls.some((call) => call.command === app.exe && call.args.at(-1) === "ls"));
    assert.ok(!calls.some((call) => /paseo\.cmd$/i.test(call.command)));
  });

  test("win32 doctor launches a bare paseo.cmd through cmd.exe with only fixed probe args", async (t) => {
    const doctor = await loadDoctorCore();
    const home = makeHome(t);
    const dir = tempDir(t, "paseo-doctor-win-cmd-run-");
    const paseoCmd = join(dir, "paseo.cmd");
    writeFileSync(paseoCmd, "");
    const comSpec = join(dir, "cmd.exe");
    const calls = [];
    const respond = (command, args) => {
      if (command === "dsh" && args.includes("--version")) return "0.2.2-rc.5";
      if (args[0] === "/d" && String(args[3]).includes("--version")) return "0.20.1";
      if (args[0] === "/d" && String(args[3]).includes("plugin ls")) return "dsh-paseo  0.2.16  running";
      return undefined;
    };
    const runner = {
      exec: (command, args, opts = {}) => {
        calls.push({ command, args: [...args], env: opts.env, verbatim: opts.windowsVerbatimArguments });
        return respond(command, args);
      },
    };
    const report = doctor.runDoctorChecks(
      doctorOptions(home.home, { PASEO_CLI: paseoCmd, ComSpec: comSpec, PATH: "" }, runner),
    );
    assert.equal(report.paseoVersion, "0.20.1");
    const listCall = calls.find((call) => call.args[0] === "/d" && String(call.args[3]).includes("plugin ls"));
    assert.ok(listCall, JSON.stringify(calls));
    assert.equal(listCall.command, comSpec);
    assert.deepEqual(listCall.args, ["/d", "/s", "/c", `""${paseoCmd}" plugin ls"`]);
    assert.equal(listCall.verbatim, true);
    assert.ok(calls.every((call) => call.command !== paseoCmd), "the .cmd itself is never the child command");
  });

  test("win32 doctor finds paseo.cmd on PATH when the bare command cannot run", async (t) => {
    const doctor = await loadDoctorCore();
    const home = makeHome(t);
    const dir = tempDir(t, "paseo-doctor-win-path-");
    const paseoCmd = join(dir, "paseo.cmd");
    writeFileSync(paseoCmd, "");
    const comSpec = join(dir, "cmd.exe");
    const calls = [];
    const runner = {
      exec: (command, args, opts = {}) => {
        calls.push({ command, args: [...args], env: opts.env, verbatim: opts.windowsVerbatimArguments });
        if (command === "dsh" && args.includes("--version")) return "0.2.2-rc.5";
        if (args[0] === "/d" && String(args[3]).includes("--version")) return "0.20.1";
        if (args[0] === "/d" && String(args[3]).includes("plugin ls")) return "dsh-paseo  0.2.16  running";
        return undefined; // the bare `paseo` probe is the one that must fail
      },
    };
    const report = doctor.runDoctorChecks(
      doctorOptions(home.home, { PATH: dir, ComSpec: comSpec }, runner),
    );
    assert.equal(report.paseoVersion, "0.20.1");
    const versionCall = calls.find((call) => call.args[0] === "/d" && String(call.args[3]).includes("--version"));
    assert.ok(versionCall, JSON.stringify(calls));
    assert.equal(versionCall.args[3], `""${paseoCmd}" --version"`);
    assert.equal(versionCall.verbatim, true);
  });

  test("win32 doctor keeps a missing Paseo CLI a warning, not a blocking failure", async (t) => {
    const doctor = await loadDoctorCore();
    const home = makeHome(t);
    const runner = recordingRunner((command, args) =>
      command === "dsh" && args.includes("--version") ? "0.2.2-rc.5" : undefined,
    );
    const report = doctor.runDoctorChecks(doctorOptions(home.home, { PATH: "" }, runner));
    const paseoCli = report.checks.find((check) => check.id === "paseo-cli");
    assert.ok(paseoCli);
    assert.equal(paseoCli.level, "warn");
    assert.match(paseoCli.detail, /Windows desktop app/);
  });

  // ---- 6. bootstrap's sibling-route hint --------------------------------

  test("findSiblingRouteHints reads sibling patches without copying or executing anything", (t) => {
    const bootstrap = requireBuilt("server/bootstrap.js");
    const home = tempDir(t, "paseo-doctor-win-bootstrap-");
    const webPatch = writeSibling(home, "web", ROUTE_PATCH);
    // The starter template keeps its example commented out: not a configured route.
    writeSibling(
      home,
      "acp",
      ["# - id: llm-pi-ai", "#   config:", "#     providers:", "#       gateway:", "[]", ""].join("\n"),
    );
    // The current profile is never a candidate, even when it has a route.
    writeSibling(home, PROFILE, ROUTE_PATCH);

    const hints = bootstrap.findSiblingRouteHints(home, PROFILE);
    assert.deepEqual(hints, [{ profile: "web", path: webPatch }]);
    assert.equal(readFileSync(webPatch, "utf8"), ROUTE_PATCH, "the sibling patch must be left byte-identical");
    // No profiles dir and no sibling: empty, never a throw.
    assert.deepEqual(bootstrap.findSiblingRouteHints(join(home, "missing"), PROFILE), []);
    const solo = tempDir(t, "paseo-doctor-win-bootstrap-solo-");
    mkdirSync(join(solo, "profiles", PROFILE), { recursive: true });
    assert.deepEqual(bootstrap.findSiblingRouteHints(solo, PROFILE), []);
  });

  test("a fresh profile logs where to copy a route from and copies nothing", (t) => {
    const bootstrap = requireBuilt("server/bootstrap.js");
    const home = tempDir(t, "paseo-doctor-win-bootstrap-log-");
    const webPatch = writeSibling(home, "web", ROUTE_PATCH);
    const priorHome = process.env.DSH_HOME;
    const priorProfile = process.env.DSH_PASEO_PROFILE;
    const stderr = [];
    const originalStderr = process.stderr.write;
    process.env.DSH_HOME = home;
    delete process.env.DSH_PASEO_PROFILE;
    process.stderr.write = (chunk, ...rest) => {
      stderr.push(String(chunk));
      return originalStderr.call(process.stderr, chunk, ...rest);
    };
    try {
      const result = bootstrap.ensurePaseoProfile();
      assert.equal(result.profile, PROFILE);
      assert.equal(result.patchCreated, true, "a fresh profile gets the starter patch");
    } finally {
      process.stderr.write = originalStderr;
      if (priorHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = priorHome;
      if (priorProfile === undefined) delete process.env.DSH_PASEO_PROFILE;
      else process.env.DSH_PASEO_PROFILE = priorProfile;
    }
    const text = stderr.join("");
    assert.match(text, /\[dsh-paseo\] another DSH profile .* has a model route/);
    assert.ok(text.includes(`web (${webPatch})`), text);
    assert.match(text, /Nothing is copied automatically/);
    assert.ok(text.includes(join(home, "profiles", PROFILE, "cordis.patch.yml")), text);
    // The sibling is untouched and the new profile gets the template, not a copy.
    assert.equal(readFileSync(webPatch, "utf8"), ROUTE_PATCH);
    assert.ok(readFileSync(join(home, "profiles", PROFILE, "cordis.patch.yml"), "utf8").includes("Nothing is configured yet"));
  });
};
