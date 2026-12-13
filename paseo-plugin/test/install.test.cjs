"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const script = path.resolve(__dirname, "../../install.sh");
const skip = process.platform === "win32" || fs.existsSync("/Applications/Paseo.app/Contents/Resources/bin/paseo");

test("install normalizes checkout paths before creating links or registering the plugin", { skip }, (context) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "install-test-")));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout with spaces");
  const bin = path.join(root, "bin");
  const plugin = path.join(checkout, "paseo-plugin");
  const bridge = path.join(checkout, "dsh-bridge");
  for (const dir of [bin, plugin, bridge, path.join(checkout, "templates")]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(checkout, "templates/cordis.patch.yml"), "[]\n");
  fs.writeFileSync(path.join(bin, "dsh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "paseo"), '#!/bin/sh\n[ "$1 $2" = "plugin install" ] && printf %s "$3" > "$HOME/registered"\n', { mode: 0o755 });
  for (const [cwd, repo] of [[checkout, "."], [bin, "../checkout with spaces"], [root, checkout], [root, "missing"]]) {
    const home = fs.mkdtempSync(path.join(root, "home-"));
    const dshHome = path.join(home, "dsh");
    const paseoHome = path.join(home, "paseo");
    fs.mkdirSync(paseoHome);
    const config = path.join(paseoHome, "config.json");
    fs.writeFileSync(config, "{}");
    const result = spawnSync("bash", [script, "--repo", repo, "--yes"], {
      cwd, encoding: "utf8", timeout: 10000,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, DSH_HOME: dshHome, PASEO_HOME: paseoHome, TMPDIR: home },
    });
    if (repo === "missing") {
      assert.equal(result.status, 1);
      assert.deepEqual(fs.readdirSync(home), ["paseo"]);
      assert.deepEqual(fs.readdirSync(paseoHome), ["config.json"]);
      assert.equal(fs.readFileSync(config, "utf8"), "{}");
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    const link = path.join(dshHome, "profiles/node_modules/dsh-paseo-bridge");
    assert.equal(fs.readlinkSync(link), bridge);
    assert.equal(fs.realpathSync(link), bridge);
    assert.equal(fs.readFileSync(path.join(home, "registered"), "utf8"), plugin);
    assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).plugins["dsh-paseo"].path, plugin);
  }
});
