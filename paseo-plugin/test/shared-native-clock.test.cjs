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

function createCoreAnimationHarness(context) {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map();
  const frames = new Map();
  const timingCalls = [];
  const loopCalls = [];
  const sequenceCalls = [];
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
      this._value = initial;
      this.value = initial;
    }
    setValue(value) {
      this._value = value;
      this.value = value;
      this.writes.push({ at: now, value });
    }
  }

  const Animated = {
    View: "Animated.View",
    Value,
    timing(value, config) {
      const record = {
        kind: "timing",
        value,
        config,
        started: 0,
        stopped: 0,
        callback: null,
        start(cb) {
          this.started += 1;
          this.callback = cb ?? null;
        },
        stop() {
          this.stopped += 1;
          const cb = this.callback;
          this.callback = null;
          cb?.({ finished: false });
        },
        complete() {
          value._value = config.toValue;
          value.value = config.toValue;
          const cb = this.callback;
          this.callback = null;
          cb?.({ finished: true });
        },
      };
      timingCalls.push(record);
      return record;
    },
    sequence(children) {
      const record = {
        kind: "sequence",
        children,
        started: 0,
        stopped: 0,
        callback: null,
        start(cb) {
          this.started += 1;
          this.callback = cb ?? null;
        },
        stop() {
          this.stopped += 1;
          const cb = this.callback;
          this.callback = null;
          cb?.({ finished: false });
        },
        complete() {
          const cb = this.callback;
          this.callback = null;
          cb?.({ finished: true });
        },
      };
      sequenceCalls.push(record);
      return record;
    },
    loop(child) {
      const record = {
        kind: "loop",
        child,
        started: 0,
        stopped: 0,
        start() {
          this.started += 1;
        },
        stop() {
          this.stopped += 1;
        },
      };
      loopCalls.push(record);
      return record;
    },
  };
  const Easing = { linear: (t) => t };

  const clockPath = require.resolve("../client/shared-native-clock.ts");
  const framesPath = require.resolve("../client/native-frames.ts");
  delete require.cache[clockPath];
  delete require.cache[framesPath];
  const original = Module._load;
  let clock;
  let nativeFrames;
  try {
    Module._load = function load(request, ...args) {
      if (request === "react-native") return { Animated, Easing };
      return original.call(this, request, ...args);
    };
    nativeFrames = require(framesPath);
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
  function advanceTo(at) {
    now = at;
    for (const [id, timer] of [...scheduled]) {
      if (timer.due > at) continue;
      scheduled.delete(id);
      timer.fn();
    }
  }
  return {
    ...clock,
    ...nativeFrames,
    Value,
    frames,
    scheduled,
    timingCalls,
    loopCalls,
    sequenceCalls,
    advanceTo,
  };
}

test("CoreAnimation path uses Animated.loop + Animated.timing with zero JS rAF ticks and seamless frozen-phase resume", (context) => {
  const rt = createCoreAnimationHarness(context);
  const a = rt.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
  const b = rt.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
  assert.equal(a.value, b.value);
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.loopCalls.length, 0);

  // Fire 120ms lead-in -> starts one shared native loop with linear easing & useNativeDriver: true.
  rt.advanceTo(120);
  assert.equal(rt.frames.size, 0, "native driver must never schedule JS rAF");
  assert.equal(rt.loopCalls.length, 1);
  assert.equal(rt.loopCalls[0].started, 1);
  assert.equal(rt.timingCalls[0].config.useNativeDriver, true);
  assert.equal(rt.timingCalls[0].config.toValue, 1);
  assert.equal(rt.timingCalls[0].config.duration, 1500);
  assert.equal(rt.timingCalls[0].config.easing(0.25), 0.25);

  // Advance 500ms (= 1/3 cycle) and release both consumers -> stops loop and freezes at phase 1/3.
  rt.advanceTo(620);
  a.release();
  assert.equal(rt.loopCalls[0].stopped, 0, "shared loop stays running while second consumer is mounted");
  b.release();
  assert.equal(rt.loopCalls[0].stopped, 1, "shared loop stops immediately when last consumer releases");
  assert.ok(Math.abs(a.value.value - 1 / 3) < 1e-6);
  assert.equal(rt.frames.size, 0);

  // Resume later -> no 120ms lead-in, runs a 1000ms native catch-up timing to 1, then restarts infinite loop.
  rt.advanceTo(4000);
  const resumed = rt.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
  assert.equal(rt.scheduled.size, 0, "resuming from frozen phase skips lead-in");
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.timingCalls.length, 2);
  assert.equal(rt.timingCalls[1].config.duration, 1000);
  assert.equal(rt.timingCalls[1].config.toValue, 1);
  assert.equal(rt.timingCalls[1].config.useNativeDriver, true);
  rt.timingCalls[1].complete();
  assert.equal(rt.loopCalls.length, 2, "infinite native loop resumes after finishing frozen remainder");
  assert.equal(rt.loopCalls[1].started, 1);
  resumed.release();
  assert.equal(rt.loopCalls[1].stopped, 1);
  assert.equal(rt.frames.size, 0);
});

test("CoreAnimation pulse clock splits 0->1->0 into Animated.loop(Animated.sequence([up, down]))", (context) => {
  const rt = createCoreAnimationHarness(context);
  const pulseEasing = (p) => (p < 0.5 ? p * 2 : 2 - p * 2);
  const handle = rt.acquireNativeClock("row-icon-pulse", { periodMs: 1200, easing: pulseEasing });
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.sequenceCalls.length, 1);
  assert.equal(rt.loopCalls.length, 1);
  assert.equal(rt.timingCalls.length, 2);
  assert.equal(rt.timingCalls[0].config.toValue, 1);
  assert.equal(rt.timingCalls[0].config.duration, 600);
  assert.equal(rt.timingCalls[0].config.useNativeDriver, true);
  assert.equal(rt.timingCalls[1].config.toValue, 0);
  assert.equal(rt.timingCalls[1].config.duration, 600);
  assert.equal(rt.timingCalls[1].config.useNativeDriver, true);
  handle.release();
  assert.equal(rt.loopCalls[0].stopped, 1);
});

test("animateNativeValue drives raw Animated.Value and marquee wrapper via native Animated.timing with zero rAF", (context) => {
  const rt = createCoreAnimationHarness(context);
  const opacity = new rt.Value(0, { useNativeDriver: true });
  let finished = 0;
  const cancel = rt.animateNativeValue(opacity, 0, 1, 300, (t) => t * t, () => { finished += 1; }, 140);
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.timingCalls.length, 0, "delayed entrance sleeps before creating native animation");
  cancel();
  rt.advanceTo(200);
  assert.equal(rt.timingCalls.length, 0);
  assert.equal(opacity.writes.length, 0);

  const cancel2 = rt.animateNativeValue(opacity, 0, 1, 300, (t) => t * t, () => { finished += 1; }, 140);
  rt.advanceTo(340);
  assert.equal(rt.timingCalls.length, 1);
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.timingCalls[0].config.useNativeDriver, true);
  assert.equal(rt.timingCalls[0].config.toValue, 1);
  assert.equal(rt.timingCalls[0].config.duration, 300);
  rt.timingCalls[0].complete();
  assert.equal(finished, 1);
  cancel2();

  // Wrapped marquee position object (`{ node, current, setValue }`) syncs `current` on finish & cancel.
  const node = new rt.Value(0, { useNativeDriver: true });
  const wrapper = {
    node,
    current: 0,
    setValue(v) {
      if (v === this.current) return;
      node.setValue(v);
      this.current = v;
    },
  };
  let marqueeDone = 0;
  const stopMarquee = rt.animateNativeValue(wrapper, 0, 400, 1000, undefined, () => { marqueeDone += 1; });
  assert.equal(rt.frames.size, 0);
  assert.equal(rt.timingCalls.length, 2);
  assert.equal(rt.timingCalls[1].value, node);
  assert.equal(rt.timingCalls[1].config.toValue, 400);
  assert.equal(rt.timingCalls[1].config.easing(0.5), 0.5, "default easing must be linear");
  rt.advanceTo(590);
  stopMarquee();
  assert.equal(rt.timingCalls[1].stopped, 1);
  assert.equal(marqueeDone, 0, "cancelled animation never fires onFinish");
  assert.ok(Math.abs(wrapper.current - 100) < 1e-6, `expected wrapper.current=100, got ${wrapper.current}`);

  // Zero-duration snap sets immediately without scheduling frames.
  rt.animateNativeValue(wrapper, wrapper.current, 500, 0, undefined, () => { marqueeDone += 1; });
  assert.equal(wrapper.current, 500);
  assert.equal(node.value, 500);
  assert.equal(marqueeDone, 1);
  assert.equal(rt.frames.size, 0);
});
