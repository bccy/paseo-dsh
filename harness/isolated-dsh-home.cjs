/**
 * One-time DSH_HOME for the real-profile / real-model harness scripts.
 *
 * Those scripts used to inherit the live `~/.dsh`: `plugin-check` rewrote the
 * installed profile's embedded bridge, and `route-test` / `tools` / `stream-probe`
 * / the rewind e2e probes appended sessions, journals and frame logs to the
 * user's own session store. Running a diagnostic must not mutate the thing it is
 * diagnosing.
 *
 * The default is now a throwaway clone:
 *
 *   1. `mkdtemp()` a private home;
 *   2. copy the source profile (`$DSH_HOME_SOURCE/profiles/<name>`, default
 *      `~/.dsh/profiles/paseo`) into it — the profile is configuration, not
 *      state, and `plugin-check`'s `ensurePaseoProfile()` then rewrites the
 *      bridge **inside the copy**;
 *   3. copy the bridge the plugin provisions beside the profiles
 *      (`$DSH_HOME_SOURCE/profiles/node_modules/dsh-paseo-bridge`) when the
 *      source has it. It lives outside the profile directory, so a profile-only
 *      clone has no bridge at all — and the scripts that start `dsh --profile`
 *      on the clone without running bootstrap first (`route-test`,
 *      `stream-probe`, `tools`, `catalog`, `probe`, `rewind-e2e`,
 *      `rewind-merge-e2e`) would boot a profile DSH composes without the bridge
 *      layer (it only prints `skipping profile bundle "dsh-paseo-bridge"`). The
 *      copy is dereferenced on purpose: a symlink would let the clone write
 *      back into the user's live home. A source without the anchor (a
 *      pre-migration install, or a home that never ran the plugin) keeps the
 *      old behaviour;
 *   4. symlink the credential files (never read or copy their bytes), so the
 *      route can authenticate while the secret stays in the user's own file;
 *   5. sandbox the options in that profile that escape the clone: a fixed
 *      listener port and a data directory under the user's own home. A real
 *      profile commonly pins `webserver` to one host:port for bookmarkable URLs
 *      (a real one commonly pins something like `127.0.0.1:44209`); a second DSH starting on the
 *      same port dies with `EADDRINUSE`, which every script here reads as a
 *      runtime failure. And `dsh-memory`'s `dataDir` often points at the live
 *      store — a clone that keeps it opens a second writer on the user's real
 *      database. See {@link sandboxClonedProfile}.
 *   6. optionally switch whole profile rows **off in the clone** (`disable`),
 *      for a check whose verdict must not depend on a third-party plugin the
 *      user happens to have installed. Only the clone is touched; a real home is
 *      never modified. See {@link sandboxClonedProfile}.
 *
 * Ways to choose a home, in order:
 *
 *   DSH_HOME=<dir>            use that prepared tree as-is (the caller owns it);
 *   --allow-real-profile      use the live home; prints a warning banner;
 *   (default)                 create the private clone described above.
 *
 * The helper is CommonJS on purpose: `plugin-check.cjs` is compiled into
 * `paseo-plugin/.dbg` and loaded with `require()`, while the `.mjs` probes use
 * `createRequire(import.meta.url)`.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/**
 * The bridge bundle `bootstrap.ts` provisions beside the profiles.
 *
 * It must be listed here because it is no longer inside the profile directory:
 * cloning only `profiles/<name>` leaves the clone without a bridge, and a
 * `dsh --profile` boot on it silently composes without the bridge layer.
 */
const SHARED_BRIDGE_NAME = "dsh-paseo-bridge";

/** The home the clone is built from (never written). */
function sourceHome(env = process.env) {
  const configured = env.DSH_HOME_SOURCE;
  return configured !== undefined && configured.trim() !== ""
    ? path.resolve(configured)
    : path.join(os.homedir(), ".dsh");
}

/** Remove a directory the caller owns, ignoring best-effort failures. */
function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover temp tree is not a test failure */
  }
}

function copyPrivateTree(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter(entry) {
      const stats = fs.statSync(entry);
      if (!stats.isFile() && !stats.isDirectory()) {
        throw new Error(`cannot isolate a special file under ${source}`);
      }
      return true;
    },
  });
  if (!fs.lstatSync(destination).isDirectory()) throw new Error("expected a directory");
  for (const entry of fs.readdirSync(destination, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`unresolved link in the private copy of ${source}`);
  }
}

/**
 * Normalise a `disable` list: unique, trimmed, non-empty ids.
 *
 * @param {unknown} disable
 * @returns {string[]}
 */
function normalizeIds(disable) {
  if (!Array.isArray(disable)) return [];
  const ids = [];
  for (const id of disable) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (trimmed !== "" && ids.includes(trimmed) === false) ids.push(trimmed);
  }
  return ids;
}

function profileRows(yaml, text) {
  const document = yaml.parseDocument(text, {
    keepSourceTokens: true,
    prettyErrors: false,
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (value) => value }],
  });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) throw new Error(`cordis.patch.yml: invalid or unsupported YAML (${issue.code})`);
  const rows = [];
  function collect(sequence) {
    if (!yaml.isSeq(sequence) || sequence.tag || sequence.anchor) {
      throw new Error("cordis.patch.yml: expected an independent list of profile entries");
    }
    for (const entry of sequence.items) {
      checkMapping(yaml, entry, "profile entry");
      const id = entry.get("id", true);
      if (id && (!yaml.isScalar(id) || id.tag || typeof id.value !== "string")) {
        throw new Error("cordis.patch.yml: cannot isolate a nonliteral profile id");
      }
      if (entry.has("insert")) {
        collect(entry.get("insert", true));
        continue;
      }
      const config = entry.get("config", true);
      if (entry.get("group") && config !== undefined) collect(config);
      if (id) rows.push({ entry, id: id.value });
    }
  }
  collect(document.contents);
  return rows;
}

function checkMapping(yaml, mapping, label) {
  if (!yaml.isMap(mapping) || mapping.tag || mapping.anchor || mapping.items.some(({ key }) =>
    !yaml.isScalar(key) || key.tag || typeof key.value !== "string" || key.value === "<<" || key.value === "__jsExpr")) {
    throw new Error(`cordis.patch.yml: cannot isolate shared or ambiguous ${label}`);
  }
}

function optionEdit(yaml, text, mapping, key, replacement) {
  const current = mapping.get(key, true);
  if (mapping.has(key)) {
    if ((!yaml.isScalar(current) && !yaml.isAlias(current)) || current.anchor || current.tag ||
        current.type === "BLOCK_LITERAL" || current.type === "BLOCK_FOLDED") {
      throw new Error(`cordis.patch.yml: cannot safely replace ${key}`);
    }
    const [start, end] = current.range;
    return { start, end, value: start === end ? ` ${replacement} ` : replacement };
  }
  let start = mapping.range[0];
  let value = `${key}: ${replacement}`;
  if (mapping.flow) {
    start += 1;
    if (mapping.items.length) value += ", ";
  } else {
    const indent = " ".repeat(mapping.srcToken.indent);
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    if (mapping.items[0].key.value === "id" && key === "disabled") {
      start = mapping.items[0].value.range[2];
      value = text[start - 1] === "\n" ? `${indent}${value}${newline}` : `${newline}${indent}${value}`;
    } else value += newline + indent;
  }
  return { start, end: start, value };
}

/**
 * Point the cloned profile's listener port and memory directory at the clone,
 * and switch the rows named by `disable` off — only inside this clone.
 *
 * Only the options that actually escape a throwaway home are rewritten, and
 * only inside this clone — the source profile is never touched (the clone is a
 * copy, and this runs on the copy). Both are matched by their entry id first, so
 * a `port:` under some other entry is left alone.
 *
 *   `- id: webserver`   `config.port: 4242` → `0`   (the OS picks a free port)
 *   `- id: dsh-memory`  `config.dataDir: /home/…/memory-paseo` → `<clone>/memory-paseo`
 *
 * `disable` is the way out of a structural problem rather than a config leak: a
 * check that measures the bridge must not fail because the *user's* profile
 * ships some third-party plugin whose behaviour is out of that check's scope.
 * The id is a profile row id, not a package name, so nothing here is specific to
 * one vendor's plugin; a caller passes the rows it needs off, and the row is
 * disabled by the same mechanism DSH itself uses in a patch file
 * (`disabled: true` under `- id: …`).
 *
 *   `- id: dsh-memory` (no `disabled:`) → `disabled: true` inserted after the id
 *   `- id: dsh-memory` `disabled: false` → rewritten to `true`
 *   an id with no matching row → reported as `absent`
 *
 * Absence is not a failure: a profile without that plugin has nothing to
 * disable, and a caller that asks for it should still run. The three lists are
 * returned so the caller can print exactly what happened to the clone.
 *
 * @param dir - the cloned profile directory.
 * @param home - the throwaway DSH home that was just created.
 * @param {string[]} [disable] - profile row ids to switch off in this clone.
 * @returns {{sandboxed: string[], disabled: string[], absent: string[]}}
 *   `sandboxed`: the option paths it rewrote, e.g. `["webserver.port", "dsh-memory.dataDir"]`;
 *   `disabled`: the row ids that are off in the clone now (rewritten or already off);
 *   `absent`: the requested ids that have no addressable row in the clone.
 */
function sandboxClonedProfile(dir, home, disable = []) {
  const patchPath = path.join(dir, "cordis.patch.yml");
  let text;
  try {
    text = fs.readFileSync(patchPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { sandboxed: [], disabled: [], absent: normalizeIds(disable) }; // no patch file: nothing to rewrite
  }
  const wanted = normalizeIds(disable);
  const { loadYaml } = require("../paseo-plugin/server/doctor-core.mjs");
  const { resolveDshCommand } = require("../paseo-plugin/server/dsh-command.mjs");
  const yaml = loadYaml(resolveDshCommand(process.env.DSH_BINARY ?? "dsh"))?.module;
  if (!yaml?.parseDocument) throw new Error("cordis.patch.yml: YAML source-range parser unavailable");
  const rows = profileRows(yaml, text);
  const own = path.join(home, "memory-paseo");
  const edits = [];
  const disabled = new Set();
  const sandboxed = new Set();
  for (const { entry, id } of rows) {
    if (wanted.includes(id)) {
      if (entry.get("disabled") !== true) edits.push(optionEdit(yaml, text, entry, "disabled", "true"));
      disabled.add(id);
    }
    if (id !== "webserver" && id !== "dsh-memory") continue;
    const config = entry.get("config", true);
    const key = id === "webserver" ? "port" : "dataDir";
    const value = id === "webserver" ? "0" : /^[\w./-]+$/.test(own) ? own : JSON.stringify(own);
    if (config === undefined || (yaml.isScalar(config) && config.value === null)) {
      edits.push(optionEdit(yaml, text, entry, "config", `{${key}: ${value}}`));
    } else {
      checkMapping(yaml, config, `${id}.config`);
      if (id === "webserver" && config.get(key) === 0 && config.get(key, true).source === "0") continue;
      edits.push(optionEdit(yaml, text, config, key, value));
    }
    sandboxed.add(`${id}.${key}`);
  }
  let next = text;
  for (const { start, end, value } of edits.sort((left, right) => right.start - left.start)) {
    next = next.slice(0, start) + value + next.slice(end);
  }
  const verified = next === text ? rows : profileRows(yaml, next);
  if (verified.length !== rows.length || verified.some(({ entry, id }, index) =>
    id !== rows[index].id || (disabled.has(id) && entry.get("disabled") !== true) ||
    (id === "webserver" && entry.getIn(["config", "port"]) !== 0) ||
    (id === "dsh-memory" && entry.getIn(["config", "dataDir"]) !== own))) {
    throw new Error("cordis.patch.yml: could not verify isolated profile options");
  }
  if (sandboxed.has("dsh-memory.dataDir")) {
    fs.mkdirSync(own, { mode: 0o700 });
    if (fs.realpathSync(own) !== path.join(fs.realpathSync(home), "memory-paseo")) {
      throw new Error("cordis.patch.yml: dataDir is outside the cloned home");
    }
    fs.accessSync(own, fs.constants.W_OK);
  }
  if (next !== text) fs.writeFileSync(patchPath, next);
  return { sandboxed: [...sandboxed], disabled: [...disabled], absent: wanted.filter((id) => !disabled.has(id)) };
}

/**
 * Prepare the DSH home this run will use.
 *
 * `disable` only ever applies to the throwaway clone. A `DSH_HOME` the caller
 * prepared is theirs to shape, and the live `~/.dsh` (or `--allow-real-profile`)
 * must never be modified by a diagnostic — in both modes the requested ids are
 * returned as `disableRequested` and nothing is written, so a caller can say so
 * out loud instead of silently measuring a profile that still has the plugin.
 *
 * @param {{script: string, profile?: string, argv?: string[], env?: NodeJS.ProcessEnv, disable?: string[]}} options
 * @returns {{mode: 'explicit'|'real'|'isolated', home: string, profile: string, cleanup: () => void, sandboxed?: string[], disabled?: string[], absent?: string[], disableRequested?: string[]}}
 */
function prepareDshHome({ script, profile, argv = process.argv.slice(2), env = process.env, disable = [] }) {
  const profileName = env.DSH_PASEO_PROFILE ?? profile ?? "paseo";
  const explicit = env.DSH_HOME;
  const disableRequested = normalizeIds(disable);
  if (explicit !== undefined && explicit.trim() !== "") {
    return {
      mode: "explicit",
      home: path.resolve(explicit),
      profile: profileName,
      cleanup() {},
      disableRequested,
    };
  }
  const allowReal = argv.includes("--allow-real-profile") || env.PASEO_ALLOW_REAL_DSH_HOME === "1";
  if (allowReal) {
    return {
      mode: "real",
      home: path.join(os.homedir(), ".dsh"),
      profile: profileName,
      cleanup() {},
      disableRequested,
    };
  }

  if (!profileName || profileName === "." || profileName === ".." || profileName === "node_modules" || /[/\\\0]/.test(profileName)) {
    throw new Error("isolated DSH profile must be a single directory name");
  }
  const source = sourceHome(env);
  const sourceProfile = path.join(source, "profiles", profileName);
  if (!fs.existsSync(sourceProfile)) {
    throw new Error(
      `no DSH profile "${profileName}" at ${sourceProfile}; ` +
        `set DSH_PASEO_PROFILE, prepare DSH_HOME yourself, or pass --allow-real-profile`,
    );
  }
  const home = fs.mkdtempSync(path.resolve(os.tmpdir(), `dsh-${script}-`));
  const destination = path.join(home, "profiles", profileName);
  let sandbox;
  try {
    fs.mkdirSync(path.join(home, "profiles"));
    copyPrivateTree(sourceProfile, destination);
    sandbox = sandboxClonedProfile(destination, home, disableRequested);
  } catch (error) {
    removeTree(home);
    throw new Error(`could not isolate the DSH profile: ${error.message}`, { cause: error });
  }
  // The bridge is outside the profile directory (see SHARED_BRIDGE_NAME). Copy
  // it only when the source has it: a pre-migration home keeps it inside the
  // profile and a never-provisioned home has none, and inventing one would make
  // the clone lie about what DSH would compose. `dereference: true` here on
  // purpose: if the source anchor is a symlink (install.sh creates one), a
  // copied symlink would point back at the checkout and the clone's writes would
  // land in the live home.
  const sourceBridge = path.join(source, "profiles", "node_modules", SHARED_BRIDGE_NAME);
  if (fs.existsSync(path.join(sourceBridge, "package.json"))) {
    try {
      copyPrivateTree(sourceBridge, path.join(home, "profiles", "node_modules", SHARED_BRIDGE_NAME));
    } catch (error) {
      removeTree(home);
      throw new Error(`could not copy the shared-anchor bridge into the private DSH_HOME: ${error.message}`);
    }
  }
  for (const name of [".credentials.yaml", ".credentials.yml", "credentials.json"]) {
    const from = path.join(source, name);
    if (!fs.existsSync(from)) continue;
    try {
      fs.symlinkSync(from, path.join(home, name));
    } catch (error) {
      removeTree(home);
      throw new Error(`could not link ${name} into the private DSH_HOME: ${error.message}`);
    }
  }
  process.env.DSH_HOME = home;
  const cleanup = () => removeTree(home);
  process.on("exit", cleanup);
  return {
    mode: "isolated",
    home,
    profile: profileName,
    cleanup,
    sandboxed: sandbox.sandboxed,
    disabled: sandbox.disabled,
    absent: sandbox.absent,
    disableRequested,
  };
}

/** Print the first lines that tell the operator which home is in play. */
function announceDshHome(result) {
  const label =
    result.mode === "real"
      ? "REAL ~/.dsh (--allow-real-profile: this run may write sessions and the live profile)"
      : result.mode === "explicit"
        ? "explicit DSH_HOME (caller prepared)"
        : "isolated (throwaway clone; the live ~/.dsh is read-only)";
  const sandboxed =
    result.sandboxed === undefined || result.sandboxed.length === 0
      ? ""
      : `; sandboxed ${result.sandboxed.join(", ")}`;
  console.log(`DSH home: ${label} — ${result.home} (profile ${result.profile}${sandboxed})`);
  // Say what was switched off, not just what was redirected: a check's verdict
  // now depends on which rows are live, so the run has to state that up front.
  const disabled = Array.isArray(result.disabled) ? result.disabled : [];
  if (disabled.length > 0) {
    console.log(`profile rows disabled in the clone (never in the live profile): ${disabled.join(", ")}`);
  }
  const absent = Array.isArray(result.absent) ? result.absent : [];
  if (absent.length > 0) {
    console.log(
      `no row for ${absent.join(", ")} in the cloned profile — nothing to disable, not a failure`,
    );
  }
  const requested = Array.isArray(result.disableRequested) ? result.disableRequested : [];
  if (requested.length > 0 && result.mode !== "isolated") {
    console.log(
      `asked to disable ${requested.join(", ")}, but this run does not use a clone — the rows were left alone`,
    );
  }
}

module.exports = { announceDshHome, prepareDshHome, sourceHome };
