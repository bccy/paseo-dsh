const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, delimiter, dirname, join, resolve } = require("node:path");
const { test } = require("node:test");
const build = require("../../harness/plugin-build.cjs");

function observeFixture() {
  const fs = require("node:fs");
  const { basename } = require("node:path");
  const original = { ...process.env };
  process.on("exit", () => {
    require("node:assert/strict").deepEqual({ ...process.env }, original);
    process.stderr.write("caller environment restored\n");
  });
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, data, ...options) {
    const result = write.call(this, file, data, ...options);
    if (typeof file !== "string") return result;
    const name = basename(file);
    if (name.startsWith("identity-") && name.endsWith(".sh")) {
      if (String(data).includes(original.BASH_ENV)) throw new Error("caller hook inherited");
      process.stderr.write("isolated identity hook written\n");
    }
    if (original.FAIL_WRITE && name.startsWith(original.FAIL_WRITE)) throw new Error("injected fixture write failure");
    return result;
  };
  require("node:module").syncBuiltinESMExports();
}

test("offline harnesses leave the caller's environment and directories intact", { skip: process.platform === "win32" }, async context => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "harness-isolation-")));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let compiled = build.buildDirFromEnv();
  if (!compiled) {
    const privateDir = fs.mkdtempSync(join(build.PLUGIN_DIR, ".dbg-harness-isolation-"));
    context.after(() => fs.rmSync(privateDir, { recursive: true, force: true }));
    compiled = build.buildPlugin({ dir: basename(privateDir), quiet: true });
  }
  const harness = resolve(__dirname, "../../harness");
  const jobs = join(root, "jobs-timeout-check.cjs");
  fs.copyFileSync(join(harness, basename(jobs)), jobs);
  fs.symlinkSync(join(compiled, "server"), join(root, "server"), "dir");
  const preload = join(root, "observe.cjs");
  fs.writeFileSync(preload, `(${observeFixture.toString()})();`);

  for (const [name, script, failure] of [
    ["jobs", jobs, "mode"],
    ["doctor", join(harness, "doctor-check.mjs"), "cordis.patch.yml"],
    ["process", join(__dirname, "process.test.cjs"), "identity-"],
  ]) {
    for (const scenario of ["explicit home", "default home", "failure"]) {
      await context.test(`${name} with ${scenario}`, () => {
        const caller = fs.mkdtempSync(join(root, "caller-"));
        const scratch = fs.mkdtempSync(join(root, "scratch-"));
        const env = {
          HOME: join(caller, "home"), PASEO_HOME: join(caller, "paseo"), TMPDIR: scratch,
          PASEO_SERVER_BROWSER_DATA: join(caller, "browser"),
          DSH_BINARY: join(caller, "outer-dsh"), BASH_ENV: join(caller, "outer-bash"),
          PASEO_PLUGIN_BUILD: compiled, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        };
        if (scenario !== "default home") env.DSH_HOME = join(caller, "dsh");
        if (scenario === "failure") env.FAIL_WRITE = failure;
        for (const dir of [env.HOME, env.PASEO_HOME, env.PASEO_SERVER_BROWSER_DATA, env.DSH_HOME].filter(Boolean)) {
          fs.mkdirSync(dir);
        }
        const sentinel = `#!/bin/sh\necho called >> '${caller.replaceAll("'", "'\\''")}/called'\nexit 88\n`;
        for (const file of [env.DSH_BINARY, env.BASH_ENV]) fs.writeFileSync(file, sentinel, { mode: 0o755 });
        const snapshot = () => fs.readdirSync(caller, { recursive: true }).sort().map(entry => {
          const stat = fs.lstatSync(join(caller, entry), { bigint: true });
          return [entry, stat.ino, stat.ctimeNs];
        });
        const before = snapshot();
        const run = spawnSync(process.execPath, ["--require", preload, script], {
          cwd: root, env, encoding: "utf8", timeout: 45000,
        });
        assert.ifError(run.error);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(fs.readdirSync(scratch), []);
        assert.match(run.stderr, /caller environment restored/);
        assert.ok(!run.stderr.includes(env.PASEO_SERVER_BROWSER_DATA), run.stderr);
        if (name !== "doctor") assert.match(run.stderr, /isolated identity hook written/);
        const output = run.stdout + run.stderr;
        if (scenario === "failure") assert.match(output, /injected fixture write failure/);
        assert.equal(run.status, scenario === "failure" ? 1 : 0, output);
      });
    }
  }
});
