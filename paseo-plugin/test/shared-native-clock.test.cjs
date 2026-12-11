"use strict";

/**
 * Offline assertions for `client/shared-native-clock.ts`.
 *
 * The shared clock is the power fix (one native loop per profile instead of one
 * per row), so the things that must not regress are ref-counted start/stop
 * pairing, the delayed first cycle (the sweep's 120ms lead-in) and the resume
 * handover that keeps a paused phase from jumping.
 */

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

require("./register-typescript.cjs");

const clockPath = path.resolve(__dirname, "../client/shared-native-clock.ts");

function createClockHarness() {
  const loops = { starts: 0, stops: 0 };
  const timings = [];
  let now = 1_700_000_000_000;
  let nextTimerId = 0;
  const timers = new Map();

  class FakeValue {
    constructor(value) {
      this.value = value;
    }
    setValue(value) {
      this.value = value;
    }
    interpolate(config) {
      return { config };
    }
  }

  const rnStub = {
    Platform: { OS: "ios" },
    Animated: {
      View: "AnimatedView",
      Value: FakeValue,
      timing: (_value, config) => {
        const entry = {
          config,
          stopped: false,
          start(callback) {
            timings.push(entry);
            this.callback = callback;
          },
          stop() {
            this.stopped = true;
          },
          finish() {
            this.callback?.({ finished: true });
          },
        };
        return entry;
      },
      loop: (animation) => {
        assert.ok(animation !== undefined, "loop must wrap a timing");
        return {
          start() {
            loops.starts += 1;
          },
          stop() {
            loops.stops += 1;
          },
        };
      },
    },
    Easing: { linear: (progress) => progress },
  };

  return {
    loops,
    timings,
    advance(ms) {
      now += ms;
    },
    get now() {
      return now;
    },
    set now(value) {
      now = value;
    },
    /** Capture/patch the globals the clock uses for its delayed start. */
    installTimerStub() {
      const realSetTimeout = global.setTimeout;
      const realClearTimeout = global.clearTimeout;
      const scheduled = new Map();
      global.setTimeout = (callback, delay = 0) => {
        nextTimerId += 1;
        scheduled.set(nextTimerId, { callback, delay });
        return nextTimerId;
      };
      global.clearTimeout = (id) => {
        scheduled.delete(id);
      };
      return {
        scheduled,
        fire() {
          for (const [id, entry] of Array.from(scheduled.entries())) {
            scheduled.delete(id);
            entry.callback();
          }
        },
        restore() {
          global.setTimeout = realSetTimeout;
          global.clearTimeout = realClearTimeout;
        },
      };
    },
    load() {
      const realDateNow = Date.now;
      Date.now = () => now;
      const originalLoad = Module._load;
      for (const key of Object.keys(require.cache)) {
        if (key === clockPath) delete require.cache[key];
      }
      Module._load = function load(request, parent, isMain) {
        if (request === "react") {
          return { useState: () => [null, () => {}], useEffect: () => {}, useRef: (value) => ({ current: value }) };
        }
        if (request === "react-native") return rnStub;
        return originalLoad.call(this, request, parent, isMain);
      };
      let mod;
      try {
        mod = require(clockPath);
      } finally {
        Module._load = originalLoad;
        Date.now = realDateNow;
      }
      const restoreNow = () => {
        Date.now = realDateNow;
      };
      // Tests that want the fake wall clock re-install it explicitly.
      const withFakeNow = () => {
        Date.now = () => now;
      };
      return { mod, restoreNow, withFakeNow };
    },
  };
}

test("one loop per profile, ref-counted start and stop", () => {
  const harness = createClockHarness();
  const { mod, restoreNow, withFakeNow } = harness.load();
  try {
    withFakeNow();
    const first = mod.acquireNativeClock("ring", { periodMs: 900 });
    assert.ok(first !== null, "clock available");
    assert.equal(harness.loops.starts, 1, "first acquire starts one loop");
    const second = mod.acquireNativeClock("ring", { periodMs: 900 });
    assert.equal(harness.loops.starts, 1, "second consumer joins the same loop");
    first.release();
    assert.equal(harness.loops.stops, 0, "loop keeps running while a consumer remains");
    second.release();
    assert.equal(harness.loops.stops, 1, "last release stops the loop");
    // Idempotent release must not double-stop.
    second.release();
    assert.equal(harness.loops.stops, 1);
  } finally {
    mod.resetNativeClocksForTests();
    restoreNow();
  }
});

test("a delayed profile starts its first cycle after the lead-in, resuming without it", () => {
  const harness = createClockHarness();
  const { mod, restoreNow, withFakeNow } = harness.load();
  const timer = harness.installTimerStub();
  try {
    withFakeNow();
    const first = mod.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
    assert.ok(first !== null);
    assert.equal(harness.loops.starts, 0, "fresh sweep cycle waits for the 120ms lead-in");
    assert.equal(timer.scheduled.size, 1);
    assert.equal([...timer.scheduled.values()][0].delay, 120);
    timer.fire();
    assert.equal(harness.loops.starts, 1, "loop starts when the lead-in fires");

    // Pause mid-cycle and resume: the frozen phase is > 0, so resumption is
    // immediate (no second lead-in) and hands over through a partial timing.
    harness.advance(500);
    first.release();
    assert.equal(harness.loops.stops, 1);
    const before = harness.timings.length;
    const resumed = mod.acquireNativeClock("sweep", { periodMs: 1500, startDelayMs: 120 });
    assert.ok(resumed !== null);
    const partial = harness.timings[before];
    assert.ok(partial !== undefined, "resume starts a partial timing");
    assert.equal(partial.config.duration, 1000, "remaining 2/3 of the cycle is finished first");
    partial.finish();
    assert.equal(harness.loops.starts, 2, "native loop takes over after the partial");
    resumed.release();
    assert.equal(harness.loops.stops, 2);
  } finally {
    timer.restore();
    mod.resetNativeClocksForTests();
    restoreNow();
  }
});

test("stop during the lead-in cancels the pending start", () => {
  const harness = createClockHarness();
  const { mod, restoreNow, withFakeNow } = harness.load();
  const timer = harness.installTimerStub();
  try {
    withFakeNow();
    const handle = mod.acquireNativeClock("sweep2", { periodMs: 1500, startDelayMs: 120 });
    assert.ok(handle !== null);
    handle.release();
    assert.equal(timer.scheduled.size, 0, "lead-in timer is cleared on stop");
    timer.fire();
    assert.equal(harness.loops.starts, 0, "a cancelled lead-in never starts a loop");
    assert.equal(harness.loops.stops, 0);
  } finally {
    timer.restore();
    mod.resetNativeClocksForTests();
    restoreNow();
  }
});

test("quantizeIndicatorEasing steps native clocks onto the official 30Hz grid and preserves endpoints", () => {
  const harness = createClockHarness();
  const { mod, restoreNow } = harness.load();
  try {
    // 900ms status ring -> 27 distinct steps @ 30Hz; sampling at 120Hz produces plateaus.
    const ringCurve = mod.quantizeIndicatorEasing(undefined, 900);
    const seen = new Set();
    for (let i = 0; i < 108; i += 1) {
      seen.add(Number(ringCurve(i / 108).toFixed(6)));
    }
    assert.equal(seen.size, 27, "900ms loop must sit on 27 even 30Hz positions");
    assert.equal(ringCurve(0), 0);
    assert.equal(ringCurve(1), 1);

    // Custom symmetric pulse curve keeps 0 -> peak -> 0 loop endpoints intact after 30Hz stepping.
    const pulseBase = (p) => (p < 0.5 ? p * 2 : (1 - p) * 2);
    const pulseCurve = mod.quantizeIndicatorEasing(pulseBase, 1600);
    assert.equal(pulseCurve(0), 0);
    assert.equal(pulseCurve(0.5), 1);
    assert.equal(pulseCurve(1), 0);
  } finally {
    mod.resetNativeClocksForTests();
    restoreNow();
  }
});

test("stale partial callback is ignored and stop during lead-in preserves zero phase", () => {
  const harness = createClockHarness();
  const { mod, restoreNow, withFakeNow } = harness.load();
  const timer = harness.installTimerStub();
  try {
    withFakeNow();
    // 1. Stop during lead-in after advancing wall clock: must NOT freeze a phantom phase.
    const h0 = mod.acquireNativeClock("lead-zero", { periodMs: 1500, startDelayMs: 120 });
    harness.advance(80);
    h0.release();
    assert.equal(timer.scheduled.size, 0);
    const h1 = mod.acquireNativeClock("lead-zero", { periodMs: 1500, startDelayMs: 120 });
    assert.equal(timer.scheduled.size, 1, "re-acquiring after cancelled lead-in must still run fresh lead-in (frozenPhase === 0)");
    timer.fire();
    assert.equal(harness.loops.starts, 1);

    // 2. Pause mid-cycle -> resume (starts partial1) -> pause -> resume (starts partial2):
    // a late finish callback from partial1 must NOT start a loop or clobber partial2.
    harness.advance(500);
    h1.release();
    const beforeP1 = harness.timings.length;
    const h2 = mod.acquireNativeClock("lead-zero", { periodMs: 1500, startDelayMs: 120 });
    const partial1 = harness.timings[beforeP1];
    assert.ok(partial1 !== undefined);
    harness.advance(200);
    h2.release();
    const beforeP2 = harness.timings.length;
    const h3 = mod.acquireNativeClock("lead-zero", { periodMs: 1500, startDelayMs: 120 });
    const partial2 = harness.timings[beforeP2];
    assert.ok(partial2 !== undefined);

    const startsBeforeStale = harness.loops.starts;
    partial1.finish(); // stale callback from replaced partial1
    assert.equal(harness.loops.starts, startsBeforeStale, "stale partial callback must not start a loop");
    partial2.finish(); // active partial2 completes normally
    assert.equal(harness.loops.starts, startsBeforeStale + 1, "active partial callback hands over to loop");
    h3.release();
  } finally {
    timer.restore();
    mod.resetNativeClocksForTests();
    restoreNow();
  }
});
