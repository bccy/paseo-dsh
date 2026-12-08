/**
 * Windows process identity / command-line probe (`server/shared-dsh-record.ts`).
 *
 * Why these exist: Windows has neither `/proc` nor `ps`, so a shared child's start
 * identity (`Win32_Process.CreationDate`) and its command line can only be read
 * through PowerShell + CIM, while `reclaimPreviousSharedDsh` polls the probe every
 * 100 ms. Three things must all hold, and each only shows up wrong on a real
 * Windows host:
 *
 *   1. strict protocol parsing — only an empty answer may read as "process gone";
 *      a failed shell or garbage output is `undefined` ("cannot tell") and must
 *      never become gone or mismatch;
 *   2. the command line split into argv by Windows' own rules — otherwise the
 *      `--profile <name>` match fails whenever a path contains spaces;
 *   3. caching — otherwise one reload spawns dozens/hundreds of PowerShell
 *      processes.
 *
 * Everything is driven through injected fake execs via
 * `systemProcessProbe({ platform: "win32", windowsExec })`: no real Windows host
 * and no real PowerShell. The module lives in `test/process-regressions/` and is
 * registered by `test/process.test.cjs`, so it runs with `npm run test:process`.
 */
const record = require("../../server/shared-dsh-record.ts");

/** `CreationDate.ToUniversalTime().ToString("o")` from the PowerShell probe. */
const CREATED = "2026-12-08T12:34:56.7890123Z";

/** A real dsh child's Windows command line (paths with spaces, profile flag). */
const PROFILE_ARGV = [
  "C:\\Program Files\\nodejs\\node.exe",
  "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\cli.cjs",
  "--profile",
  "paseo",
];
const PROFILE_LINE = `"${PROFILE_ARGV[0]}" "${PROFILE_ARGV[1]}" --profile paseo`;

/**
 * The probe's fixed protocol. CRLF is what redirected `powershell.exe` output
 * actually looks like; an empty third line means the process exists but its
 * `CommandLine` is null (some protected processes).
 */
function protocol(commandLine) {
  const lines = ["OBS", CREATED];
  if (commandLine !== undefined) lines.push(commandLine);
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * A fake exec: answers per command name and records the call sequence. `answers`
 * is mutable, which is how "gone is not cached" is exercised. An `undefined`
 * answer means "this shell failed to run"; an `Error` answer means exec threw.
 */
function fakeExec(answers = {}) {
  const calls = [];
  return {
    answers,
    calls,
    exec(command, args) {
      calls.push({ command, args });
      const answer = answers[command];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

// ---------------------------------------------------------------------------
// splitWindowsCommandLine
// ---------------------------------------------------------------------------

module.exports = function register({ test, assert }) {
  test("splitWindowsCommandLine: spaces inside quotes, multiple arguments and the --profile pair", () => {
    assert.deepEqual(record.splitWindowsCommandLine(PROFILE_LINE), PROFILE_ARGV);
    // Every argument quoted (what Node writes when a value contains spaces).
    assert.deepEqual(
      record.splitWindowsCommandLine('"C:\\Program Files\\node.exe" "--profile" "paseo"'),
      ["C:\\Program Files\\node.exe", "--profile", "paseo"],
    );
    // An empty argument (Node represents an empty string with empty quotes).
    assert.deepEqual(record.splitWindowsCommandLine('a "" b'), ["a", "", "b"]);
    // Empty / blank input yields no arguments.
    assert.deepEqual(record.splitWindowsCommandLine(""), []);
    assert.deepEqual(record.splitWindowsCommandLine(" \t  "), []);
  });

  test("splitWindowsCommandLine: a backslash escapes only right before a quote", () => {
    // Backslashes in a bare path are ordinary characters, not escapes.
    assert.deepEqual(record.splitWindowsCommandLine("C:\\tools\\dsh.exe --profile paseo"), [
      "C:\\tools\\dsh.exe",
      "--profile",
      "paseo",
    ]);
    // 2n backslashes + quote => n backslashes + a delimiter (an argument ending in backslash).
    assert.deepEqual(record.splitWindowsCommandLine('"C:\\\\"'), ["C:\\"]);
    // 2n+1 backslashes + quote => n backslashes + a literal quote.
    assert.deepEqual(record.splitWindowsCommandLine('"a\\\\\\"b"'), ['a\\"b']);
    // Node writes \" for a literal quote inside an argument; it must parse back.
    assert.deepEqual(record.splitWindowsCommandLine('"--flag=\\"quoted value\\""'), ['--flag="quoted value"']);
    // "" inside a quoted run is a literal quote (CommandLineToArgvW rule).
    assert.deepEqual(record.splitWindowsCommandLine('"a""b"'), ['a"b']);
    // An unterminated quote is tolerated: the rest of the line is one argument.
    assert.deepEqual(record.splitWindowsCommandLine('"C:\\open path'), ["C:\\open path"]);
  });

  // -------------------------------------------------------------------------
  // parseWindowsProcessOutput
  // -------------------------------------------------------------------------

  test("parseWindowsProcessOutput: only an empty answer is gone; everything else is undefined or parsed", () => {
    // exec could not run: undefined, not gone — the caller degrades to "cannot tell".
    assert.equal(record.parseWindowsProcessOutput(undefined), undefined);
    // The shell ran and the process does not exist => blank output (BOM/newlines too).
    assert.deepEqual(record.parseWindowsProcessOutput(""), { alive: false });
    assert.deepEqual(record.parseWindowsProcessOutput(" \r\n\t\r\n"), { alive: false });
    assert.deepEqual(record.parseWindowsProcessOutput("\uFEFF"), { alive: false });
    // Protocol output => identity + already-split argv (BOM and CRLF tolerated).
    const observed = record.parseWindowsProcessOutput(`\uFEFF${protocol(PROFILE_LINE)}`);
    assert.deepEqual(observed, {
      alive: true,
      identity: `win:${CREATED}`,
      commandLine: PROFILE_ARGV,
    });
    // A null CommandLine: just OBS and the creation date, so identity only.
    assert.deepEqual(record.parseWindowsProcessOutput(protocol("")), { alive: true, identity: `win:${CREATED}` });
    // Missing lines / garbage / a shell error printed to stdout: never an identity,
    // never alive, never gone.
    assert.equal(record.parseWindowsProcessOutput("OBS\r\n"), undefined);
    assert.equal(record.parseWindowsProcessOutput(`${CREATED}\r\n${PROFILE_LINE}\r\n`), undefined);
    assert.equal(record.parseWindowsProcessOutput(`OBS\r\nnot-a-date\r\n${PROFILE_LINE}\r\n`), undefined);
    assert.equal(record.parseWindowsProcessOutput("Get-CimInstance : Access denied\r\n"), undefined);
  });

  // -------------------------------------------------------------------------
  // observeWindows
  // -------------------------------------------------------------------------

  test("observeWindows: protocol, failure degradation, pwsh fallback and the call sequence", () => {
    const ok = fakeExec({ "powershell.exe": protocol(PROFILE_LINE) });
    assert.deepEqual(record.observeWindows(4321, ok.exec), {
      alive: true,
      identity: `win:${CREATED}`,
      commandLine: PROFILE_ARGV,
    });
    // The pid goes into the script as a number (no injection surface) and the
    // script is passed as the documented -NoProfile -NonInteractive -Command argv.
    assert.deepEqual(ok.calls[0].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.ok(ok.calls[0].args[3].includes("ProcessId = 4321"), ok.calls[0].args[3]);
    assert.ok(!ok.calls[0].args[3].includes('"'), "the script itself has no double quotes, so no double escaping");

    // Both shells fail => undefined ("cannot tell"), never gone.
    const failing = fakeExec({ "powershell.exe": undefined, "pwsh.exe": undefined });
    assert.equal(record.observeWindows(4321, failing.exec), undefined);
    assert.deepEqual(failing.calls.map((call) => call.command), ["powershell.exe", "pwsh.exe"]);

    // The first shell throws (cannot start) => fall back to pwsh.
    const fallback = fakeExec({
      "powershell.exe": new Error("spawn powershell.exe ENOENT"),
      "pwsh.exe": protocol(PROFILE_LINE),
    });
    assert.equal(record.observeWindows(4321, fallback.exec)?.identity, `win:${CREATED}`);
    assert.deepEqual(fallback.calls.map((call) => call.command), ["powershell.exe", "pwsh.exe"]);

    // A valid "does not exist" answer from the first shell is final: no pwsh retry.
    const blank = fakeExec({ "powershell.exe": " \r\n", "pwsh.exe": protocol(PROFILE_LINE) });
    assert.deepEqual(record.observeWindows(4321, blank.exec), { alive: false });
    assert.deepEqual(blank.calls.map((call) => call.command), ["powershell.exe"]);

    // An invalid pid never reaches a shell: no such process can be identified.
    const never = fakeExec({});
    assert.equal(record.observeWindows(0, never.exec), undefined);
    assert.equal(record.observeWindows(-1, never.exec), undefined);
    assert.equal(record.observeWindows(4321.5, never.exec), undefined);
    assert.equal(record.observeWindows("4321; Remove-Item C:\\ -Recurse", never.exec), undefined);
    assert.equal(never.calls.length, 0);
  });

  // -------------------------------------------------------------------------
  // systemProcessProbe({ platform: "win32" })
  // -------------------------------------------------------------------------

  test("systemProcessProbe(win32): liveness first, identity cached for the TTL per probe instance", () => {
    const fake = fakeExec({ "powershell.exe": protocol(PROFILE_LINE) });
    const probe = record.systemProcessProbe({ platform: "win32", windowsExec: fake.exec });
    const first = probe.inspect(process.pid);
    assert.deepEqual(first, { alive: true, identity: `win:${CREATED}`, commandLine: PROFILE_ARGV });
    // The second inspect is inside the TTL: no second PowerShell (the wait loop
    // polls every 100 ms).
    assert.deepEqual(probe.inspect(process.pid), first);
    assert.equal(fake.calls.length, 1, "identity/command line are reused inside the TTL");

    // The cache is one probe instance's closure, not process-global: another probe
    // has to run its own observation.
    const other = fakeExec({ "powershell.exe": protocol(PROFILE_LINE) });
    const otherProbe = record.systemProcessProbe({ platform: "win32", windowsExec: other.exec });
    otherProbe.inspect(process.pid);
    assert.equal(other.calls.length, 1, "two probe instances do not share the cache");
  });

  test("systemProcessProbe(win32): a failed probe is unverified-alive (and cached), never gone", () => {
    // Both shells unreadable (PowerShell blocked by policy / timeout): alive but no
    // identity = "cannot tell", which classifyRecordedChild maps to `unknown`.
    const failing = fakeExec({ "powershell.exe": undefined, "pwsh.exe": undefined });
    const probe = record.systemProcessProbe({ platform: "win32", windowsExec: failing.exec });
    assert.deepEqual(probe.inspect(process.pid), { alive: true });
    assert.deepEqual(probe.inspect(process.pid), { alive: true });
    // One failed observation = powershell + pwsh; the second inspect hits the cached
    // failure, so a broken shell is not spawned on every poll.
    assert.equal(failing.calls.length, 2, "the failed observation is cached too");

    // A throwing exec is a failed observation, not a dead process.
    const thrown = [];
    const throwing = record.systemProcessProbe({
      platform: "win32",
      windowsExec: () => {
        thrown.push("called");
        throw new Error("spawn failed");
      },
    });
    assert.deepEqual(throwing.inspect(process.pid), { alive: true });
    assert.deepEqual(throwing.inspect(process.pid), { alive: true });
    assert.equal(thrown.length, 2);

    // A confirmed "gone" (blank output) is not cached: the next inspect probes again.
    const flaky = fakeExec({ "powershell.exe": " \r\n" });
    const goneThenAlive = record.systemProcessProbe({ platform: "win32", windowsExec: flaky.exec });
    assert.deepEqual(goneThenAlive.inspect(process.pid), { alive: false });
    flaky.answers["powershell.exe"] = protocol(PROFILE_LINE);
    assert.deepEqual(goneThenAlive.inspect(process.pid), {
      alive: true,
      identity: `win:${CREATED}`,
      commandLine: PROFILE_ARGV,
    });
    assert.equal(flaky.calls.length, 2);
  });

  test("systemProcessProbe(win32): an exited pid costs no shell (cheap liveness check first)", () => {
    const { spawnSync } = require("node:child_process");
    const shortLived = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof shortLived.pid, "number");
    const fake = fakeExec({ "powershell.exe": protocol(PROFILE_LINE) });
    const probe = record.systemProcessProbe({ platform: "win32", windowsExec: fake.exec });
    assert.deepEqual(probe.inspect(shortLived.pid), { alive: false });
    assert.equal(fake.calls.length, 0, "a gone pid must not spawn a shell");
  });

  // -------------------------------------------------------------------------
  // classifyRecordedChild (the consumer contract)
  // -------------------------------------------------------------------------

  test("classifyRecordedChild: a Windows observation classifies by creation time / --profile", () => {
    const identity = `win:${CREATED}`;
    const recorded = {
      version: 1,
      pid: 4321,
      identity,
      command: "node.exe",
      home: "C:\\dsh-home",
      profile: "paseo",
      ownerPid: 999,
    };
    const argv = record.splitWindowsCommandLine(PROFILE_LINE);
    // Identity equal + command line carries --profile paseo => our child.
    assert.equal(record.classifyRecordedChild(recorded, { alive: true, identity, commandLine: argv }), "match");
    // Same pid, different creation time => pid reused, not our child.
    assert.equal(
      record.classifyRecordedChild(recorded, {
        alive: true,
        identity: "win:2026-12-08T12:34:57.0000000Z",
        commandLine: argv,
      }),
      "mismatch",
    );
    // Identity unreadable but the profile matches => still a match (same as /proc).
    assert.equal(
      record.classifyRecordedChild(recorded, {
        alive: true,
        commandLine: ["node.exe", "cli.cjs", "--profile", "paseo"],
      }),
      "match",
    );
    // A different profile is proof it is not our child.
    assert.equal(
      record.classifyRecordedChild(recorded, {
        alive: true,
        identity,
        commandLine: ["node.exe", "cli.cjs", "--profile", "other"],
      }),
      "mismatch",
    );
    // Nothing readable => unknown: wait, but never signal.
    assert.equal(record.classifyRecordedChild(recorded, { alive: true }), "unknown");
  });

  // -------------------------------------------------------------------------
  // The non-Windows path stays as it was
  // -------------------------------------------------------------------------

  test("the default probe keeps the existing POSIX observation on this host (Linux/macOS unchanged)", () => {
    // A real Windows host would spawn a real PowerShell; the Windows branch is
    // covered by the injected cases above.
    if (process.platform === "win32") return;
    const observed = record.systemProcessProbe().inspect(process.pid);
    assert.equal(observed.alive, true);
    assert.match(observed.identity ?? "", /^(linux|ps):/);
    // An explicit current-platform override takes the same path and observes the same.
    assert.deepEqual(record.systemProcessProbe({ platform: process.platform }).inspect(process.pid), observed);
  });
};
