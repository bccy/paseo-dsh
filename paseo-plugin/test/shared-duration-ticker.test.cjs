"use strict";

/** Offline assertions for the one app-wide 100ms duration ticker. */

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

require("./register-typescript.cjs");

const tickerPath = path.resolve(__dirname, "../client/shared-duration-ticker.ts");

test("one interval for all subscribers, cleared with the last one", () => {
  // The module calls the global `setInterval` at subscribe time, so the counting
  // stub has to stay installed for the whole test (and be restored in `finally`).
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const callbacks = new Map();
  let created = 0;
  let cleared = 0;
  let nextId = 0;
  global.setInterval = (callback) => {
    nextId += 1;
    created += 1;
    callbacks.set(nextId, callback);
    return nextId;
  };
  global.clearInterval = (id) => {
    cleared += 1;
    callbacks.delete(id);
  };
  for (const key of Object.keys(require.cache)) {
    if (key === tickerPath) delete require.cache[key];
  }
  const mod = require(tickerPath);
  try {
    mod.resetDurationTickerForTests();
    let first = 0;
    let second = 0;
    const unsubscribeFirst = mod.subscribeDurationTick(() => {
      first += 1;
    });
    assert.equal(created, 1, "first subscriber creates the single interval");
    const unsubscribeSecond = mod.subscribeDurationTick(() => {
      second += 1;
    });
    assert.equal(created, 1, "second subscriber shares the interval");
    assert.equal(mod.durationTickListenerCount(), 2);
    for (const callback of Array.from(callbacks.values())) callback();
    assert.deepEqual([first, second], [1, 1]);
    unsubscribeFirst();
    for (const callback of Array.from(callbacks.values())) callback();
    assert.deepEqual([first, second], [1, 2]);
    unsubscribeSecond();
    assert.equal(cleared, 1, "last unsubscribe clears the interval");
    assert.equal(mod.durationTickListenerCount(), 0);
    const unsubscribeAgain = mod.subscribeDurationTick(() => {});
    assert.equal(created, 2, "a later subscriber gets a fresh interval");
    unsubscribeAgain();
    mod.resetDurationTickerForTests();
  } finally {
    mod.resetDurationTickerForTests();
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  }
});
