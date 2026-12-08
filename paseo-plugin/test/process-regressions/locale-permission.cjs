/**
 * Locale resolution and permission-preset display labels.
 *
 * Two behaviours are invisible in the UI and are therefore pinned here:
 *
 * 1. **Locale resolution.** `DSH_PASEO_LANG` > `LC_ALL` > `LC_MESSAGES` > `LANG`
 *    > the host's own locale. A wrong precedence looks like "the setting does
 *    nothing" — exactly the failure the client-side `harness/locale-check.cjs`
 *    exists to catch for its own copy. The last step is new (Windows daemons
 *    usually inherit no POSIX locale variable), and its compatibility rule is
 *    the sharp edge: an explicitly supplied env map must *not* read the host, so
 *    `resolveLocale({})` keeps answering `"en"` — every offline check is written
 *    against that.
 * 2. **Permission labels.** The composer's permission row used to show the raw
 *    preset key (`read-only`); the built-in presets are now localized while a
 *    deployment's own configured name still wins verbatim, and the wire `value`
 *    is never translated. The wiring in `server/session.ts` is covered by
 *    `tsc` and review, not by asserting source text here.
 *
 * The modules are required from source through `register-typescript.cjs`, which
 * `test/process.test.cjs` registers before loading this directory, so these
 * assertions run the real code rather than a second build tree.
 */
// NB: the regression modules live one level below `test/`, so the source tree is
// two levels up — `test/process-regressions/` + `../..` reaches `paseo-plugin/`.
const {
  LOCALE,
  detectSystemLocale,
  localeFromSystemLocale,
  permissionLabel,
  resolveLocale,
} = require("../../server/locale.ts");

module.exports = function register({ test, assert }) {
  // ---- locale resolution: the environment chain ---------------------------

  test("locale: DSH_PASEO_LANG wins over every LC/LANG variable", () => {
    assert.equal(
      resolveLocale({
        DSH_PASEO_LANG: "en",
        LC_ALL: "zh_CN.UTF-8",
        LC_MESSAGES: "zh_CN.UTF-8",
        LANG: "zh_CN.UTF-8",
      }),
      "en",
    );
    assert.equal(
      resolveLocale({ DSH_PASEO_LANG: "zh", LC_ALL: "en_US.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" }),
      "zh-CN",
    );
    assert.equal(resolveLocale({ DSH_PASEO_LANG: "EN_us.UTF8", LANG: "zh_CN.UTF-8" }), "en");
    assert.equal(resolveLocale({ DSH_PASEO_LANG: "Zh-Hans", LANG: "en_US.UTF-8" }), "zh-CN");
  });

  test("locale: LC_ALL wins over LC_MESSAGES and LANG, LC_MESSAGES over LANG", () => {
    assert.equal(
      resolveLocale({ LC_ALL: "zh_CN.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" }),
      "zh-CN",
    );
    assert.equal(
      resolveLocale({ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" }),
      "en",
    );
    assert.equal(resolveLocale({ LC_MESSAGES: "zh_CN.UTF-8", LANG: "en_US.UTF-8" }), "zh-CN");
    assert.equal(resolveLocale({ LC_MESSAGES: "en_US.UTF-8", LANG: "zh_CN.UTF-8" }), "en");
    assert.equal(resolveLocale({ LANG: "zh_CN.UTF-8" }), "zh-CN");
  });

  test("locale: blank values are ignored down the chain", () => {
    assert.equal(
      resolveLocale({
        DSH_PASEO_LANG: "   ",
        LC_ALL: " ",
        LC_MESSAGES: "\t",
        LANG: "zh_CN.UTF-8",
      }),
      "zh-CN",
    );
    assert.equal(resolveLocale({ DSH_PASEO_LANG: "", LC_ALL: "  ", LANG: "en_US.UTF-8" }), "en");
    assert.equal(resolveLocale({ DSH_PASEO_LANG: "\t", LC_ALL: "\n", LC_MESSAGES: "" }), "en");
  });

  test("locale: zh prefixes are Chinese, POSIX C/POSIX are English", () => {
    assert.equal(resolveLocale({ LANG: "zh_CN.UTF-8" }), "zh-CN");
    assert.equal(resolveLocale({ LANG: "zh-Hans-CN" }), "zh-CN");
    assert.equal(resolveLocale({ LANG: "zh-TW" }), "zh-CN");
    assert.equal(resolveLocale({ LC_ALL: "ZH_CN.UTF-8" }), "zh-CN");
    assert.equal(resolveLocale({ LANG: "en_US.UTF-8" }), "en");
    assert.equal(resolveLocale({ LANG: "C" }), "en");
    assert.equal(resolveLocale({ LANG: "POSIX" }), "en");
    assert.equal(resolveLocale({ LC_ALL: "C", LANG: "zh_CN.UTF-8" }), "en");
  });

  // ---- locale resolution: the system fallback and its compatibility rule ---

  test("locale: an explicit env map never reads the host system locale", () => {
    // The compatibility guarantee: offline checks run `resolveLocale({})` and
    // expect English regardless of the machine. (This host may well be zh-CN.)
    assert.equal(resolveLocale({}), "en");
    // An explicit `undefined` for the system locale must also not trigger the
    // host detection: only `env === process.env` may reach `detectSystemLocale`.
    assert.equal(resolveLocale({}, undefined), "en");
    assert.equal(resolveLocale({}, ""), "en");
    assert.equal(resolveLocale({}, "en-US"), "en");
    assert.equal(resolveLocale({}, "C"), "en");
    assert.equal(resolveLocale({}, "POSIX"), "en");
  });

  test("locale: a supplied system locale is consulted only after the env chain", () => {
    // The second parameter is how a caller (or a test) states the host locale;
    // it is the same fallback the no-argument call detects for itself.
    assert.equal(resolveLocale({}, "zh-CN"), "zh-CN");
    assert.equal(resolveLocale({}, "zh-TW"), "zh-CN");
    assert.equal(resolveLocale({}, "zh_CN.UTF-8"), "zh-CN");
    assert.equal(resolveLocale({}, "zh-Hans"), "zh-CN");
    assert.equal(resolveLocale({}, "ZH"), "zh-CN");
    // Any set environment variable still beats it.
    assert.equal(resolveLocale({ LANG: "en_US.UTF-8" }, "zh-CN"), "en");
    assert.equal(resolveLocale({ LC_ALL: "zh_CN.UTF-8" }, "en-US"), "zh-CN");
    assert.equal(resolveLocale({ DSH_PASEO_LANG: "en" }, "zh-CN"), "en");
  });

  test("locale: the no-argument call detects the host only when the chain is empty", () => {
    const keys = ["DSH_PASEO_LANG", "LC_ALL", "LC_MESSAGES", "LANG"];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      for (const key of keys) delete process.env[key];
      // `env === process.env` is the only path allowed to read the system
      // locale; compare against the mapping of what the runtime reports.
      const host = localeFromSystemLocale(detectSystemLocale());
      assert.equal(resolveLocale(), host);
      assert.equal(resolveLocale(process.env), host);
      // Restored environment variables keep winning over the detected host.
      process.env.LANG = "C";
      assert.equal(resolveLocale(), "en");
      process.env.LANG = "zh_CN.UTF-8";
      assert.equal(resolveLocale(), "zh-CN");
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("locale: localeFromSystemLocale maps every host tag form", () => {
    const cases = [
      ["zh-CN", "zh-CN"],
      ["zh-TW", "zh-CN"],
      ["zh_CN.UTF-8", "zh-CN"],
      ["zh-Hans", "zh-CN"],
      ["zh-Hant-TW", "zh-CN"],
      ["zh", "zh-CN"],
      ["ZH", "zh-CN"],
      ["zh-cn", "zh-CN"],
      ["en-US", "en"],
      ["en", "en"],
      ["C", "en"],
      ["POSIX", "en"],
      ["ja-JP", "en"],
      ["", "en"],
      ["   ", "en"],
      [undefined, "en"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(localeFromSystemLocale(input), expected, `localeFromSystemLocale(${JSON.stringify(input)})`);
    }
  });

  test("locale: detectSystemLocale answers a string (or an empty one), never throws", () => {
    const detected = detectSystemLocale();
    assert.equal(typeof detected, "string");
    // A runtime that cannot answer degrades to "", which maps to English.
    assert.ok(["en", "zh-CN"].includes(localeFromSystemLocale(detected)));
    assert.equal(localeFromSystemLocale(""), "en");
  });

  // ---- permission labels --------------------------------------------------

  test("permission labels: the built-in presets are localized in both locales", () => {
    const presets = [
      ["read-only", "Read-only", "只读"],
      ["workspace-write", "Workspace write", "工作区可写"],
      ["danger-full-access", "Full access", "完全访问"],
    ];
    for (const [value, en, zh] of presets) {
      assert.equal(permissionLabel(value, undefined, "en"), en, value);
      assert.equal(permissionLabel(value, undefined, "zh-CN"), zh, value);
      // DSH reports a built-in preset's `name` as its key when nothing is
      // configured; that is "no name", not a custom label, so the table applies.
      assert.equal(permissionLabel(value, value, "en"), en, value);
      assert.equal(permissionLabel(value, value, "zh-CN"), zh, value);
    }
  });

  test("permission labels: a custom reported name wins verbatim", () => {
    assert.equal(permissionLabel("read-only", "YOLO mode", "zh-CN"), "YOLO mode");
    assert.equal(permissionLabel("danger-full-access", "Full send", "zh-CN"), "Full send");
    assert.equal(permissionLabel("workspace-write", "编辑模式", "en"), "编辑模式");
    // The wording belongs to the deployment that configured it, so surrounding
    // spaces are kept too — only the non-empty/identity check trims.
    assert.equal(permissionLabel("read-only", "  YOLO mode  ", "en"), "  YOLO mode  ");
  });

  test("permission labels: a blank reported name falls through to the table", () => {
    assert.equal(permissionLabel("read-only", "", "zh-CN"), "只读");
    assert.equal(permissionLabel("read-only", "   ", "zh-CN"), "只读");
    assert.equal(permissionLabel("workspace-write", "\t", "en"), "Workspace write");
    assert.equal(permissionLabel("danger-full-access", undefined, "zh-CN"), "完全访问");
  });

  test("permission labels: an unknown key falls back to reported || value", () => {
    assert.equal(permissionLabel("custom-tier", undefined, "zh-CN"), "custom-tier");
    assert.equal(permissionLabel("custom-tier", "", "en"), "custom-tier");
    assert.equal(permissionLabel("custom-tier", "My tier", "en"), "My tier");
    assert.equal(permissionLabel("custom-tier", "custom-tier", "zh-CN"), "custom-tier");
  });

  test("permission labels: the locale parameter selects the table, default is the process locale", () => {
    assert.equal(permissionLabel("read-only", undefined, "en"), "Read-only");
    assert.equal(permissionLabel("read-only", undefined, "zh-CN"), "只读");
    // No locale argument means the process locale resolved at module load.
    assert.equal(permissionLabel("read-only"), LOCALE === "zh-CN" ? "只读" : "Read-only");
    // The wire value itself is never localized or rewritten: a key no table
    // knows survives as-is, left for the caller to send back unchanged.
    assert.equal(permissionLabel("unknown-wire-key", undefined, "en"), "unknown-wire-key");
    assert.equal(permissionLabel("unknown-wire-key", "unknown-wire-key", "zh-CN"), "unknown-wire-key");
  });
};
