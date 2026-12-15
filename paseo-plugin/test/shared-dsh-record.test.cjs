require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  classifyRecordedChild,
  readSharedDshRecord,
  reclaimPreviousSharedDsh,
  sharedDshRecordPath,
  systemProcessProbe,
  writeSharedDshRecord,
} = require("../server/shared-dsh-record.ts");

function fixture(t, profile = "profile with space") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "shared-record-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const record = {
    home, profile, command: "fixture", pid: process.pid, ownerPid: process.ppid,
    identity: "ps:Thu Nov 13 10:41:02 2025",
  };
  const file = sharedDshRecordPath(home, profile);
  const signals = [];
  const reclaim = (probe) => reclaimPreviousSharedDsh({
    home, profile, path: file, probe, selfPid: 0, waitMs: 0,
    signal: (pid, signal) => signals.push([pid, signal]),
    sleep: async () => assert.fail("unverified child entered signal escalation"),
  });
  return { record, file, reclaim, signals };
}

test("POSIX start identity is independent of a profile's spaces and ps display text", (t) => {
  const { record } = fixture(t);
  for (const platform of ["darwin", "freebsd"]) {
    const probe = systemProcessProbe({
      platform,
      psExec: () => " Thu Nov 13 10:41:02 2025   node fixture --profile profile with space\n",
    });
    const observed = probe.inspect(record.pid);
    assert.deepEqual(observed, { alive: true, identity: record.identity });
    assert.equal(classifyRecordedChild(record, observed), "match");
    assert.equal(classifyRecordedChild({ ...record, identity: "ps:another" }, observed), "mismatch");
    assert.equal(classifyRecordedChild(record, { ...observed, commandLine: ["--profile", "other"] }), "mismatch");
  }
});

test("failed ps inspection keeps a live child or owner unverified, then permits confirmed exit", async (t) => {
  const { record, file, signals, reclaim } = fixture(t);
  assert(writeSharedDshRecord(file, record));
  for (const output of [undefined, "", "invalid", "ps: permission denied"]) {
    const probe = systemProcessProbe({ platform: "darwin", psExec: () => output });
    assert.deepEqual(probe.inspect(process.pid), { alive: true });
    const childUnknown = await reclaim({ inspect: (pid) => pid === record.pid ? probe.inspect(pid) : { alive: false } });
    assert.equal(childUnknown.state, "timed-out");
    assert.equal(childUnknown.verified, false);
    const ownerUnknown = await reclaim({
      inspect: (pid) => pid === record.pid ? { alive: true, identity: record.identity } : probe.inspect(pid),
    });
    assert.equal(ownerUnknown.state, "timed-out");
    assert.equal(ownerUnknown.ownerAlive, true);
    assert.deepEqual(signals, []);
  }
  assert.equal((await reclaim({ inspect: () => ({ alive: false }) })).state, "gone");
});

test("shared records preserve distinct Unicode, truncated and sanitized profile names", (t) => {
  const { record } = fixture(t);
  const prefix = "a".repeat(64);
  for (const invalid of ["../escape", ".", "..", "", "node_modules", "desktop", "Desktop"]) {
    assert.throws(() => sharedDshRecordPath(record.home, invalid), /invalid or reserved profile name/);
  }
  const names = ["记忆", "模型", "__", "a b", "a_b", `${prefix}a`, `${prefix}b`, ".hidden", "default"];
  const files = names.map((profile) => sharedDshRecordPath(record.home, profile));
  assert.equal(new Set(files).size, names.length);
  for (const [index, file] of files.entries()) {
    assert.equal(path.dirname(file), path.join(record.home, "paseo"));
    assert(writeSharedDshRecord(file, { ...record, profile: names[index] }));
  }
  assert.deepEqual(names.map((profile) => readSharedDshRecord(sharedDshRecordPath(record.home, profile)).profile), names);
});

test("legacy records protect the original home and profile only", async (t) => {
  const { record, file, reclaim, signals } = fixture(t, "记忆");
  const legacy = path.join(record.home, "paseo", "shared-dsh.__.json");
  assert.notEqual(file, legacy);
  assert(writeSharedDshRecord(legacy, record));
  const live = { inspect: () => ({ alive: true, identity: record.identity }) };
  assert.equal((await reclaim(live)).state, "timed-out");
  for (const foreign of [{ profile: "模型" }, { home: path.join(record.home, "other") }]) {
    assert(writeSharedDshRecord(legacy, { ...record, ...foreign }));
    const result = await reclaim({ inspect: () => assert.fail("inspected a foreign record") });
    assert(["foreign", "absent"].includes(result.state));
    assert.equal(readSharedDshRecord(legacy).pid, record.pid);
  }
  assert.deepEqual(signals, []);
});
