"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");
require("./register-typescript.cjs");

function createClockHarness(context) {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map();
  const frames = new Map();
  const saved = {
    performance: globalThis.performance,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.performance = { now: () => now };
  globalThis.requestAnimationFrame = (fn) => {
    frames.set(++nextId, fn);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  globalThis.setTimeout = (fn, delay) => {
    scheduled.set(++nextId, { fn, due: now + delay });
    return nextId;
  };
  globalThis.clearTimeout = (id) => scheduled.delete(id);
  class Value {
    writes = [];
    constructor(initial, config) {
      assert.equal(config.useNativeDriver, true);
      this.value = initial;
    }
    setValue(value) {
      this.value = value;
      this.writes.push(now);
    }
  }
  const clockPath = require.resolve("../client/shared-native-clock.ts");
  const framesPath = require.resolve("../client/native-frames.ts");
  delete require.cache[clockPath];
  delete require.cache[framesPath];
  const original = Module._load;
  let clock;
  try {
    Module._load = function load(request, ...args) {
      if (request === "react-native") return { Animated: { View: "Animated.View", Value } };
      return original.call(this, request, ...args);
    };
    clock = require(clockPath);
  } finally {
    Module._load = original;
  }
  context.after(() => {
    clock.resetNativeClocksForTests();
    Object.assign(globalThis, saved);
    delete require.cache[clockPath];
    delete require.cache[framesPath];
  });
  function tick(at) {
    now = at;
    for (const [id, timer] of [...scheduled]) {
      if (timer.due > at) continue;
      scheduled.delete(id);
      timer.fn();
    }
    assert.ok(frames.size <= 1);
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback(at);
    }
  }
  return { ...clock, ...require(framesPath), tick, frames, scheduled, Value };
}

function checkCap(times) {
  for (let index = 1; index < times.length; index++) {
    assert.ok(times[index] > times[index - 1]);
    if (index >= 60) assert.ok(times[index] - times[index - 60] >= 1000 - 1e-6);
  }
}

for (const hz of [24, 30, 48, 60, 90, 120, 144, 165, 240]) {
  test(`native marquee, sweep, spin and ring share at most 60 updates per second at ${hz} Hz`, (context) => {
    const runtime = createClockHarness(context);
    const sweep = runtime.acquireNativeClock("sweep", { periodMs: 1500 });
    const duplicate = runtime.acquireNativeClock("sweep", { periodMs: 1500 });
    const spin = runtime.acquireNativeClock("spin", { periodMs: 3600 });
    const ring = runtime.acquireNativeClock("ring", { periodMs: 900 });
    const motion = new runtime.Value(0, { useNativeDriver: true });
    const stop = runtime.animateNativeValue(motion, 0, 5000, 5000);
    assert.equal(sweep.value, duplicate.value);
    for (let index = 0; index < hz * 5; index++) {
      runtime.tick(index * 1000 / hz);
      assert.equal(runtime.frames.size, 1);
    }
    const times = motion.writes;
    checkCap(times);
    assert.equal(times.length, Math.min(60, hz) * 5);
    for (const clock of [sweep, spin, ring]) assert.deepEqual(clock.value.writes, times);
    assert.ok(Math.abs(motion.value - times.at(-1)) < 1e-6);
    assert.ok(Math.abs(sweep.value.value - (motion.value % 1500) / 1500) < 1e-6);
    stop();
    spin.release();
    ring.release();
    duplicate.release();
    duplicate.release();
    assert.equal(runtime.frames.size, 1);
    sweep.release();
    assert.equal(runtime.frames.size, 0);
  });
}

test("lead-in cancels cleanly, frozen phase resumes and stale callbacks cannot start another loop", (context) => {
  const runtime = createClockHarness(context);
  const start = () => runtime.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
  const first = start();
  assert.equal(runtime.frames.size, 0);
  const stale = [...runtime.scheduled.values()][0];
  assert.equal(stale.due, 120);
  runtime.tick(80);
  first.release();
  assert.equal(runtime.scheduled.size, 0);
  const next = start();
  stale.fn();
  assert.equal(runtime.frames.size, 0);
  runtime.tick(200);
  runtime.tick(700);
  assert.equal(next.value.value, 1 / 3);
  next.release();
  runtime.tick(4000);
  const resumed = start();
  assert.equal(runtime.scheduled.size, 0);
  assert.equal(resumed.value.value, 1 / 3);
  runtime.tick(4500);
  assert.equal(resumed.value.value, 2 / 3);
  resumed.release();
  assert.equal(runtime.frames.size, 0);
});

test("variable refresh, rapid handoffs and stalls do not burst or replay old frames", (context) => {
  const runtime = createClockHarness(context);
  const value = new runtime.Value(0, { useNativeDriver: true });
  const start = () => runtime.animateNativeValue(value, value.value, 800, 5000);
  let cancel = start();
  let time = 0;
  for (let index = 1; index <= 720; index++) {
    if (index % 17 === 0) {
      cancel();
      cancel = start();
    }
    const hz = [120, 60, 90, 30][Math.floor(index / 80) % 4];
    time += 1000 / hz + Math.sin(index) * 0.5;
    runtime.tick(time);
    runtime.tick(time);
  }
  checkCap(value.writes);
  const before = value.writes.length;
  runtime.tick(time + 6000);
  assert.equal(value.writes.length, before + 1);
  assert.equal(value.value, 800);
  assert.equal(runtime.frames.size, 0);
});

test("delayed entrances sleep until due and cancellation never leaves a frame behind", (context) => {
  const runtime = createClockHarness(context);
  const value = new runtime.Value(0, { useNativeDriver: true });
  const begin = () => runtime.animateNativeValue(value, 0, 1, 300, (progress) => progress ** 2, undefined, 140);
  const cancel = begin();
  assert.equal(runtime.scheduled.size, 1);
  assert.equal(runtime.frames.size, 0);
  cancel();
  runtime.tick(200);
  assert.equal(value.writes.length, 0);
  begin();
  runtime.tick(340);
  runtime.tick(490);
  assert.equal(value.value, 0.25);
  runtime.tick(640);
  assert.equal(value.value, 1);
  assert.equal(runtime.frames.size, 0);
  assert.equal(runtime.scheduled.size, 0);
});
