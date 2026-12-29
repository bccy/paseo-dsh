import { constants, existsSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { collectLoads, compile, parseDataFile, type LoadedData } from "../../shared/genui/core";
import { COMPONENTS, componentSignature, type ComponentName } from "../../shared/genui/core/catalog";
import { fileMimeType } from "../../shared/genui/logic/file-card";
import { imageSize } from "./web/image";

type PaseoApi = PluginHandlerContext["paseo"];

export const MAX_DATA_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

const BB_STORAGE_PREFIXES = ["$BB_THREAD_STORAGE/", "$BB_THREAD_STORAGE\\"] as const;
const PASEO_STORAGE_PREFIXES = ["$PASEO_THREAD_STORAGE/", "$PASEO_THREAD_STORAGE\\"] as const;

function stripPrefix(requested: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (requested.startsWith(prefix)) return requested.slice(prefix.length);
  }
  return null;
}

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

const AUDIO_TYPES: Readonly<Record<string, string>> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  webm: "audio/webm",
  caf: "audio/x-caf",
};

export type LoadedImage =
  | { readonly ok: true; readonly dataUrl: string; readonly width?: number; readonly height?: number }
  | { readonly ok: false; readonly error: string; readonly off?: boolean };

type FileContent =
  | { ok: true; content: string; encoding: "utf8" | "base64"; size: number; resolvedPath: string }
  | { ok: false; error: string };

/** `auto` picks base64 for images and audio; `base64` always; `stat` reads nothing. */
type ReadMode = "auto" | "base64" | "stat";

type FileReader = (requested: string, maxBytes: number) => Promise<FileContent>;

const AGENT_REFUSAL =
  "only files in this agent's workspace, its thread storage, /tmp or a folder added in Generative UI settings can be loaded; copy the file to $BB_THREAD_STORAGE to show it";

let extraRoots: readonly string[] = [];

/** Folders, besides the workspace, thread storage and /tmp, that agents may load files from. */
export function setExtraLoadFolders(folders: readonly string[]): void {
  extraRoots = folders.map(expandHome).filter((folder) => path.isAbsolute(folder));
}

export function expandHome(requested: string): string {
  if (requested === "~") return os.homedir();
  if (requested.startsWith("~/") || requested.startsWith("~\\")) {
    return path.join(os.homedir(), requested.slice(2));
  }
  return requested;
}

const GALLERY_REFUSAL = "gallery specs can only load files in gallery/";

function contains(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedRoot === resolvedTarget) return false;
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function agentStorageDir(agentId: string, platform: NodeJS.Platform = process.platform): string {
  const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (platform === "win32") {
    return path.resolve(os.tmpdir(), "opencode", "genui-storage", safeId);
  }
  // resolve: on Windows a bare "/tmp/..." has no drive and binds to each process's own current drive.
  return path.resolve("/tmp/opencode/genui-storage", safeId);
}

const cwdCache = new Map<string, { at: number; cwd: string | null }>();
const CWD_CACHE_MS = 60_000;

export async function resolveAgentCwd(paseo: PaseoApi, agentId: string): Promise<string | null> {
  const cached = cwdCache.get(agentId);
  if (cached !== undefined && Date.now() - cached.at < CWD_CACHE_MS) return cached.cwd;
  try {
    const handle = paseo.agents.ref(agentId);
    const current = handle.current();
    if (current?.cwd) {
      cwdCache.set(agentId, { at: Date.now(), cwd: current.cwd });
      return current.cwd;
    }
    const refreshed = await handle.refresh();
    const cwd = refreshed?.agent.cwd ?? null;
    cwdCache.set(agentId, { at: Date.now(), cwd });
    return cwd;
  } catch {
    return null;
  }
}

interface Attempt {
  readonly root: string;
  readonly target: string;
}

type AttemptOutcome =
  | { ok: true; content: string; encoding: "utf8" | "base64"; size: number; resolvedPath: string }
  | { ok: false; error: string; outsideRoot?: boolean };

/**
 * Resolves both `root` and `target` with `realpath` before checking containment,
 * rejects any symlink or intermediate directory link that escapes `realRoot`,
 * and reads from the validated canonical path with `O_NOFOLLOW`.
 */
async function readConfinedFile(
  root: string,
  target: string,
  requested: string,
  maxBytes: number,
  refusalError: string,
  mode: ReadMode = "auto",
): Promise<AttemptOutcome> {
  if (!contains(root, target)) {
    return { ok: false, error: refusalError, outsideRoot: true };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, error: refusalError };
  }

  let realTarget: string;
  try {
    realTarget = await realpath(target);
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, error: "file not found" };
    }
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }

  if (!contains(realRoot, realTarget)) {
    return { ok: false, error: refusalError, outsideRoot: true };
  }

  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let handle;
  try {
    handle = await open(realTarget, openFlags);
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, error: "not a regular file" };
    if (mode === "stat") {
      return { ok: true, content: "", encoding: "utf8", size: info.size, resolvedPath: realTarget };
    }
    if (info.size > maxBytes) {
      return { ok: false, error: `${info.size} bytes is over the ${maxBytes}-byte limit` };
    }
    const extension = /\.([^./\\]+)$/.exec(requested)?.[1]?.toLowerCase() ?? "";
    const binary =
      mode === "base64" ||
      (Object.hasOwn(IMAGE_TYPES, extension) && extension !== "svg") ||
      Object.hasOwn(AUDIO_TYPES, extension);
    const content = await handle.readFile();
    return binary
      ? { ok: true, content: content.toString("base64"), encoding: "base64", size: content.length, resolvedPath: realTarget }
      : { ok: true, content: content.toString("utf8"), encoding: "utf8", size: content.length, resolvedPath: realTarget };
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
    return {
      ok: false,
      error: code === "ENOENT" ? "file not found" : cause instanceof Error ? cause.message : String(cause),
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function tempAttempts(target: string): Attempt[] {
  if (contains("/private/tmp", target)) return [{ root: "/private/tmp", target }];
  if (contains("/tmp", target)) {
    return [
      { root: "/private/tmp", target: path.join("/private", target) },
      { root: "/tmp", target },
    ];
  }
  const sysTmp = path.resolve(os.tmpdir());
  if (contains(sysTmp, target)) return [{ root: sysTmp, target }];
  return [];
}

async function readAgentFile(
  paseo: PaseoApi,
  agentId: string,
  requested: string,
  maxBytes: number,
  mode: ReadMode = "auto",
): Promise<FileContent> {
  const storageRoot = agentStorageDir(agentId);
  await mkdir(storageRoot, { recursive: true }).catch(() => undefined);
  const workspaceCwd = await resolveAgentCwd(paseo, agentId);

  const inside = (root: string | null, target: string): Attempt[] =>
    root !== null && contains(root, target) ? [{ root, target }] : [];

  let attempts: Attempt[];
  const bbRel = stripPrefix(requested, BB_STORAGE_PREFIXES);
  const paseoRel = bbRel === null ? stripPrefix(requested, PASEO_STORAGE_PREFIXES) : null;
  if (bbRel !== null) {
    attempts = inside(storageRoot, path.resolve(storageRoot, bbRel));
  } else if (paseoRel !== null) {
    attempts = inside(storageRoot, path.resolve(storageRoot, paseoRel));
  } else if (path.isAbsolute(expandHome(requested))) {
    const target = path.resolve(expandHome(requested));
    attempts = [...inside(storageRoot, target), ...inside(workspaceCwd, target)].slice(0, 1);
    if (attempts.length === 0) attempts = tempAttempts(target);
    if (attempts.length === 0) attempts = extraRoots.flatMap((root) => inside(root, target)).slice(0, 1);
  } else {
    attempts = [
      ...inside(workspaceCwd, workspaceCwd !== null ? path.resolve(workspaceCwd, requested) : ""),
      ...inside(storageRoot, path.resolve(storageRoot, requested)),
    ];
  }

  if (attempts.length === 0) {
    return { ok: false, error: AGENT_REFUSAL };
  }

  let firstFailure: FileContent | undefined;
  for (const attempt of attempts) {
    const result = await readConfinedFile(attempt.root, attempt.target, requested, maxBytes, AGENT_REFUSAL, mode);
    if (result.ok) return result;
    if (result.outsideRoot) return { ok: false, error: AGENT_REFUSAL };
    firstFailure ??= { ok: false, error: result.error };
  }
  return firstFailure!;
}

async function loadWith(read: FileReader, requested: string, raw: boolean): Promise<LoadedData> {
  const file = await read(requested, MAX_DATA_BYTES);
  if (!file.ok) return file;
  if (file.encoding !== "utf8") return { ok: false, error: "not a text file" };
  if (!raw) return parseDataFile(requested, file.content);
  return { ok: true, value: file.content.startsWith("\uFEFF") ? file.content.slice(1) : file.content };
}

async function loadMediaWith(
  read: FileReader,
  requested: string,
  types: Readonly<Record<string, string>>,
  maxBytes: number,
  noun: string,
): Promise<LoadedImage> {
  const extension = /\.([^./\\]+)$/.exec(requested)?.[1]?.toLowerCase();
  if (extension === undefined || !Object.hasOwn(types, extension)) {
    return { ok: false, error: `only ${Object.keys(types).join(", ")} ${noun} can be shown` };
  }
  const file = await read(requested, maxBytes);
  if (!file.ok) return file;
  const base64 =
    file.encoding === "base64" ? file.content : Buffer.from(file.content, "utf8").toString("base64");
  const mime = types[extension]!;
  const size = mime.startsWith("image/") ? imageSize(Buffer.from(base64, "base64")) : undefined;
  return { ok: true, dataUrl: `data:${mime};base64,${base64}`, ...size };
}

export function loadAgentFile(
  paseo: PaseoApi,
  agentId: string,
  requested: string,
  { raw = false }: { raw?: boolean } = {},
): Promise<LoadedData> {
  return loadWith((target, maxBytes) => readAgentFile(paseo, agentId, target, maxBytes), requested, raw);
}

export type AgentFileInfo =
  | { readonly ok: true; readonly size: number; readonly resolvedPath: string }
  | { readonly ok: false; readonly error: string };

/** Size and canonical host path of a file the agent may load, under the same confinement as `Load`; reads no content. */
export async function statAgentFile(paseo: PaseoApi, agentId: string, requested: string): Promise<AgentFileInfo> {
  const file = await readAgentFile(paseo, agentId, requested, Number.POSITIVE_INFINITY, "stat");
  return file.ok ? { ok: true, size: file.size, resolvedPath: file.resolvedPath } : file;
}

/** The file as a base64 data URL for the File card's download button, same confinement as `Load`. */
export async function downloadAgentFile(paseo: PaseoApi, agentId: string, requested: string): Promise<LoadedImage> {
  const file = await readAgentFile(paseo, agentId, requested, MAX_DOWNLOAD_BYTES, "base64");
  if (!file.ok) return file;
  return { ok: true, dataUrl: `data:${fileMimeType(requested)};base64,${file.content}` };
}

export function loadAgentImage(
  paseo: PaseoApi,
  agentId: string,
  requested: string,
): Promise<LoadedImage> {
  return loadMediaWith(
    (target, maxBytes) => readAgentFile(paseo, agentId, target, maxBytes),
    requested,
    IMAGE_TYPES,
    MAX_IMAGE_BYTES,
    "images",
  );
}

export function loadAgentAudio(
  paseo: PaseoApi,
  agentId: string,
  requested: string,
): Promise<LoadedImage> {
  return loadMediaWith(
    (target, maxBytes) => readAgentFile(paseo, agentId, target, maxBytes),
    requested,
    AUDIO_TYPES,
    MAX_AUDIO_BYTES,
    "recordings",
  );
}

let cachedPluginRoot: string | null = null;
let pluginRootResolved = false;

function resolvePluginRoot(): string {
  if (pluginRootResolved) return cachedPluginRoot ?? process.cwd();

  const hasGallery = (dir: string): boolean => {
    try {
      return existsSync(path.join(dir, "gallery", "Card.ui"));
    } catch {
      return false;
    }
  };

  try {
    if (typeof __dirname === "string" && __dirname.length > 0) {
      let current = __dirname;
      for (let depth = 0; depth < 4; depth += 1) {
        if (hasGallery(current)) {
          cachedPluginRoot = current;
          pluginRootResolved = true;
          return current;
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
  } catch {
    // Compiled bundle without __dirname falls through to cwd / PASEO_HOME discovery.
  }

  if (hasGallery(process.cwd())) {
    cachedPluginRoot = process.cwd();
    pluginRootResolved = true;
    return cachedPluginRoot;
  }

  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  try {
    const raw = readFileSync(path.join(paseoHome, "config.json"), "utf8");
    const cfg = JSON.parse(raw) as { plugins?: Record<string, { path?: string }> };
    const ownEntry = cfg.plugins?.["dsh-paseo"];
    if (typeof ownEntry?.path === "string" && hasGallery(ownEntry.path)) {
      cachedPluginRoot = ownEntry.path;
      pluginRootResolved = true;
      return ownEntry.path;
    }
  } catch {
    // Ignore config read failure
  }

  pluginRootResolved = true;
  cachedPluginRoot = null;
  return process.cwd();
}

/** Test-only reset for `resolvePluginRoot()` memoization. */
export function resetPluginRootCacheForTests(): void {
  cachedPluginRoot = null;
  pluginRootResolved = false;
}

export function packagePath(...parts: string[]): string {
  return path.join(resolvePluginRoot(), ...parts);
}

export function galleryDir(): string {
  return packagePath("gallery");
}

let sketchFont: Promise<string> | null = null;

export function sketchFontDataUrl(): Promise<string> {
  sketchFont ??= readFile(packagePath("assets", "fonts", "Excalifont-Regular-latin.woff2"))
    .then((bytes) => `data:font/woff2;base64,${bytes.toString("base64")}`)
    .catch(() => "");
  return sketchFont;
}

const GALLERY_SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ui$/;

export async function listGallery(): Promise<string[]> {
  const entries = await readdir(galleryDir(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && GALLERY_SPEC.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function readGallerySpec(name: string): Promise<string> {
  const normalized = name.endsWith(".ui") ? name : `${name}.ui`;
  if (!GALLERY_SPEC.test(normalized)) throw new Error(`not a gallery spec: ${name}`);
  return readFile(path.join(galleryDir(), normalized), "utf8");
}

async function readGalleryFile(requested: string, maxBytes: number): Promise<FileContent> {
  const root = galleryDir();
  const clean = stripPrefix(requested, BB_STORAGE_PREFIXES) ?? requested;
  const target = path.resolve(root, clean);
  if (path.isAbsolute(clean) || !contains(root, target)) {
    return { ok: false, error: GALLERY_REFUSAL };
  }
  const result = await readConfinedFile(root, target, clean, maxBytes, GALLERY_REFUSAL);
  return result.ok ? result : { ok: false, error: result.error };
}

export function loadGalleryFile(requested: string, { raw = false }: { raw?: boolean } = {}): Promise<LoadedData> {
  return loadWith(readGalleryFile, requested, raw);
}

export function loadGalleryImage(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
}

export function loadGalleryAudio(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, AUDIO_TYPES, MAX_AUDIO_BYTES, "recordings");
}

const DATA_PREVIEW_CHARS = 600;

function isComponentName(name: string): name is ComponentName {
  return Object.hasOwn(COMPONENTS, name);
}

function examplesOf(names: readonly string[], component: string): string[] {
  return names
    .filter((name) => name === `${component}.ui` || name.startsWith(`${component}-`))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

async function describeExample(name: string): Promise<string> {
  const source = (await readGallerySpec(name)).trimEnd();
  const parts = [`\`\`\`ui\n${source}\n\`\`\``];
  const program = compile(source).program;
  for (const request of program === null ? [] : collectLoads(program)) {
    const loaded = await loadGalleryFile(request.path, { raw: true });
    if (!loaded.ok || typeof loaded.value !== "string") continue;
    const text = loaded.value.trim();
    const shown = text.length > DATA_PREVIEW_CHARS ? `${text.slice(0, DATA_PREVIEW_CHARS)}…` : text;
    parts.push(`"${request.path}" in this example holds:\n${shown}`);
  }
  return parts.join("\n");
}

export async function examplesReport(components: readonly string[]): Promise<{ ok: boolean; text: string }> {
  const names = await listGallery();
  const sections: string[] = [];
  let ok = true;
  for (const component of components) {
    if (!isComponentName(component)) {
      ok = false;
      sections.push(`${component}: not a component.`);
      continue;
    }
    const examples = examplesOf(names, component).slice(0, 3);
    const described = await Promise.all(examples.map(describeExample));
    sections.push(
      [
        `## ${componentSignature(component)}`,
        ...(described.length > 0 ? described : ["No example yet."]),
      ].join("\n"),
    );
  }
  return { ok, text: sections.join("\n\n") };
}
