require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { resolveLocale } = require("../server/locale.ts");

test("server resolveLocale falls back to host OS locale on Windows when POSIX env vars are unset", () => {
  assert.equal(resolveLocale({}, "win32", "zh-CN"), "zh-CN");
  assert.equal(resolveLocale({}, "win32", "zh-Hans-CN"), "zh-CN");
  assert.equal(resolveLocale({}, "win32", "en-US"), "en");
  // Explicit DSH_PASEO_LANG still overrides Windows host locale
  assert.equal(resolveLocale({ DSH_PASEO_LANG: "en" }, "win32", "zh-CN"), "en");
  assert.equal(resolveLocale({ DSH_PASEO_LANG: "zh-CN" }, "win32", "en-US"), "zh-CN");
  // Non-Windows keeps strict POSIX env fallback to English
  assert.equal(resolveLocale({}, "linux", "zh-CN"), "en");
  assert.equal(resolveLocale({ LANG: "zh_CN.UTF-8" }, "linux", "en-US"), "zh-CN");
});
