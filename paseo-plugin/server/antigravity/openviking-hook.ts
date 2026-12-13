import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_OPENVIKING_POLICY_BASE64, OPENVIKING_HOOK_SOURCE_BASE64 } from "./openviking-hook-asset";
import { REAL_GEMINI, REAL_HOME } from "./paths";

const HOOK_ENTRY_KEY = "openviking-memory";
const HOOK_FILENAME = "openviking-hook.mjs";
const POLICY_FILENAME = "openviking-recall-policy.json";

export interface SyncOpenVikingHookOptions {
  /** Override real user home directory (defaults to `REAL_HOME`, primarily for tests). */
  realHome?: string;
  /** Override real `.gemini` directory (defaults to `REAL_GEMINI`, primarily for tests). */
  realGemini?: string;
  /** Override embedded hook source content (primarily for tests). */
  hookSource?: string;
  /** Override embedded default policy JSON string (primarily for tests). */
  defaultPolicyJson?: string;
  /** Override `ovcli.conf` detection path (defaults to `OPENVIKING_CLI_CONFIG_FILE` or `<realHome>/.openviking/ovcli.conf`). */
  ovcliConfPath?: string;
  /** Override `process.env` for tests. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Override `process.platform` for tests. */
  platform?: NodeJS.Platform;
}

export interface SyncOpenVikingHookResult {
  status: "synced" | "up-to-date" | "skipped";
  reason?: "no_ovcli_conf" | "disabled_by_env";
  scriptUpdated: boolean;
  policyCreated: boolean;
  hooksUpdated: boolean;
  scriptPath?: string;
  policyPath?: string;
  hooksPath?: string;
}

export function bundledOpenVikingHookSource(): string {
  return Buffer.from(OPENVIKING_HOOK_SOURCE_BASE64, "base64").toString("utf8");
}

export function bundledOpenVikingPolicyJson(): string {
  return Buffer.from(DEFAULT_OPENVIKING_POLICY_BASE64, "base64").toString("utf8");
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function atomicWriteUtf8(target: string, content: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.paseo-${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(temp, target);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err && typeof err === "object" ? (err as { code?: string }).code : "";
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function quoteCommandPath(filePath: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    if (!/[\s"&|<>^()%!]/.test(filePath)) return filePath;
    return `"${filePath.replace(/"/g, '\\"')}"`;
  }
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

export function buildOpenVikingHooksEntry(
  scriptPath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, Array<{ type: "command"; command: string; timeout: number }>> {
  const quoted = quoteCommandPath(scriptPath, platform);
  const loader = platform !== "win32" && scriptPath.includes("\\")
    ? ` --input-type=module -e 'import fs from "node:fs";await import("data:text/javascript;base64,"+fs.readFileSync(process.argv[1]).toString("base64"))' --`
    : "";
  const command = `node${loader} ${quoted}`;
  return {
    SessionStart: [{ type: "command", command: `${command} SessionStart`, timeout: 4 }],
    PreInvocation: [{ type: "command", command: `${command} PreInvocation`, timeout: 3 }],
    Stop: [{ type: "command", command: `${command} Stop`, timeout: 3 }],
  };
}

/**
 * Opt-in synchronization of the unified cross-platform OpenViking Antigravity hook:
 * - Zero writes when the host has no OpenViking configuration (`ovcli.conf`), keeping non-OpenViking
 *   users completely untouched.
 * - When `ovcli.conf` is present (and not explicitly disabled via `DSH_PASEO_DISABLE_OPENVIKING_HOOK=1`):
 *   1. Keeps `<realGemini>/config/scripts/openviking-hook.mjs` byte-identical to the embedded `lib/openviking-hook.mjs`.
 *   2. Seeds `<realGemini>/config/openviking-recall-policy.json` from `DEFAULT_POLICY` ONLY if absent
 *      (never overwrites user customizations).
 *   3. Ensures `<realGemini>/config/hooks.json` points `openviking-memory` at the unified Node hook,
 *      preserving all other hook groups untouched.
 */
export async function syncAntigravityOpenVikingHook(
  opts: SyncOpenVikingHookOptions = {},
): Promise<SyncOpenVikingHookResult> {
  const env = opts.env ?? process.env;
  if (env.DSH_PASEO_DISABLE_OPENVIKING_HOOK === "1" || env.DSH_PASEO_DISABLE_OPENVIKING_HOOK === "true") {
    return { status: "skipped", reason: "disabled_by_env", scriptUpdated: false, policyCreated: false, hooksUpdated: false };
  }

  const realHome = opts.realHome ?? REAL_HOME;
  const realGemini = opts.realGemini ?? REAL_GEMINI;
  const platform = opts.platform ?? process.platform;
  const confCandidates = [
    opts.ovcliConfPath,
    env.OPENVIKING_CLI_CONFIG_FILE?.trim(),
    path.join(realHome, ".openviking", "ovcli.conf"),
  ].filter((p): p is string => Boolean(p));

  let hasConf = false;
  for (const candidate of confCandidates) {
    if (await fileExists(candidate)) {
      hasConf = true;
      break;
    }
  }
  if (!hasConf) {
    return { status: "skipped", reason: "no_ovcli_conf", scriptUpdated: false, policyCreated: false, hooksUpdated: false };
  }

  const sourceBody = opts.hookSource ?? bundledOpenVikingHookSource();
  const policyBody = opts.defaultPolicyJson ?? bundledOpenVikingPolicyJson();

  const configDir = path.join(realGemini, "config");
  const scriptsDir = path.join(configDir, "scripts");
  const scriptPath = path.join(scriptsDir, HOOK_FILENAME);
  const policyPath = path.join(configDir, POLICY_FILENAME);
  const hooksPath = path.join(configDir, "hooks.json");

  let scriptUpdated = false;
  const existingScript = await fs.readFile(scriptPath, "utf8").catch(() => null);
  if (existingScript !== sourceBody) {
    await atomicWriteUtf8(scriptPath, sourceBody, platform === "win32" ? undefined : 0o755);
    scriptUpdated = true;
  }

  let policyCreated = false;
  if (!(await fileExists(policyPath))) {
    await atomicWriteUtf8(policyPath, policyBody);
    policyCreated = true;
  }

  let hooksUpdated = false;
  const desiredEntry = buildOpenVikingHooksEntry(scriptPath, platform);
  let hooksDoc: Record<string, unknown> = {};
  const existingHooksRaw = await fs.readFile(hooksPath, "utf8").catch(() => null);
  if (existingHooksRaw !== null) {
    const cleaned = existingHooksRaw.charCodeAt(0) === 0xfeff ? existingHooksRaw.slice(1) : existingHooksRaw;
    try {
      const parsed = JSON.parse(cleaned);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        // Non-object JSON root (e.g. [], null): do not clobber user file
        return {
          status: scriptUpdated || policyCreated ? "synced" : "up-to-date",
          scriptUpdated,
          policyCreated,
          hooksUpdated: false,
          scriptPath,
          policyPath,
          hooksPath,
        };
      }
      hooksDoc = parsed as Record<string, unknown>;
    } catch {
      // Malformed hooks.json: do not clobber user file
      return {
        status: scriptUpdated || policyCreated ? "synced" : "up-to-date",
        scriptUpdated,
        policyCreated,
        hooksUpdated: false,
        scriptPath,
        policyPath,
        hooksPath,
      };
    }
  }

  const prevGroup =
    hooksDoc[HOOK_ENTRY_KEY] && typeof hooksDoc[HOOK_ENTRY_KEY] === "object" && !Array.isArray(hooksDoc[HOOK_ENTRY_KEY])
      ? (hooksDoc[HOOK_ENTRY_KEY] as Record<string, unknown>)
      : {};
  const mergedEntry: Record<string, unknown> = { ...prevGroup, ...desiredEntry };

  if (JSON.stringify(hooksDoc[HOOK_ENTRY_KEY]) !== JSON.stringify(mergedEntry)) {
    hooksDoc[HOOK_ENTRY_KEY] = mergedEntry;
    await atomicWriteUtf8(hooksPath, `${JSON.stringify(hooksDoc, null, 2)}\n`);
    hooksUpdated = true;
  }

  return {
    status: scriptUpdated || policyCreated || hooksUpdated ? "synced" : "up-to-date",
    scriptUpdated,
    policyCreated,
    hooksUpdated,
    scriptPath,
    policyPath,
    hooksPath,
  };
}
