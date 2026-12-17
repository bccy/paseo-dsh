import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { collectLoads, dataKey, type DataRequest, type LoadedData, type Program } from "../../shared/genui/core";
import type { EnvironmentDetailResult } from "../../shared/genui/core/environments";
import type {
  ChangesResult,
  CommitsResult,
  EnvironmentsResult,
  PatchesResult,
  PullRequestResult,
  ThreadsResult,
} from "../../shared/genui/core/project";
import {
  galleryAudioRpc,
  galleryDataRpc,
  galleryImageRpc,
  loadAudioRpc,
  loadDataRpc,
  loadImageRpc,
  projectChangesRpc,
  projectCommitsRpc,
  projectEnvironmentRpc,
  projectEnvironmentsRpc,
  projectPatchesRpc,
  projectPullRequestRpc,
  projectThreadsRpc,
  webGeocodeRpc,
  webImageRpc,
  webSearchRpc,
  webTileRpc,
  type FoundImage,
  type Located,
} from "../../shared/genui/rpc";
import { BUILTIN_GALLERY_FILES, BUILTIN_GALLERY_IMAGES } from "./catalog-demos";
import type { ImageUrl, TextFile } from "./runtime";

export type FileScope = { readonly agentId: string } | "gallery";

type LoadedMedia =
  | { ok: true; dataUrl: string; width?: number; height?: number }
  | { ok: false; error: string; off?: boolean };

interface Loaders {
  data(path: string, raw: boolean | undefined): Promise<LoadedData>;
  image(path: string): Promise<LoadedMedia>;
  audio(path: string): Promise<LoadedMedia>;
}

interface CachedLoadedEntry {
  readonly data: LoadedData;
  readonly bytes: number;
}

interface InFlightLoadEntry {
  readonly promise: Promise<LoadedData>;
  subscribers: number;
}

const LOADED_CACHE = new Map<string, CachedLoadedEntry>();
const IN_FLIGHT_LOADS = new Map<string, InFlightLoadEntry>();
const MAX_LOADED = 200;
export const MAX_LOADED_BYTES = 16 * 1024 * 1024;
let loadedBytes = 0;

function normalizeBlockScope(blockKey?: string | null): string {
  return typeof blockKey === "string" && blockKey.length > 0 ? blockKey : "default";
}

export function loadedCacheKey(
  scopeKey: string,
  blockKey: string | null | undefined,
  requestKey: string,
): string {
  return `${scopeKey}|${normalizeBlockScope(blockKey)}|${requestKey}`;
}

function estimateLoadedBytes(loaded: LoadedData): number {
  if (!loaded.ok) return 0;
  if (typeof loaded.value === "string") return loaded.value.length * 2;
  try {
    return JSON.stringify(loaded.value).length * 2;
  } catch {
    return 4096;
  }
}

function readCachedLoaded(key: string): LoadedData | undefined {
  const hit = LOADED_CACHE.get(key);
  if (hit === undefined) return undefined;
  LOADED_CACHE.delete(key);
  LOADED_CACHE.set(key, hit);
  return hit.data;
}

function rememberLoaded(key: string, loaded: LoadedData): void {
  if (!loaded.ok) return;
  const existing = LOADED_CACHE.get(key);
  if (existing !== undefined) {
    LOADED_CACHE.delete(key);
    loadedBytes = Math.max(0, loadedBytes - existing.bytes);
  }
  const bytes = estimateLoadedBytes(loaded);
  if (bytes > MAX_LOADED_BYTES) return;
  LOADED_CACHE.set(key, { data: loaded, bytes });
  loadedBytes += bytes;
  while (LOADED_CACHE.size > MAX_LOADED || loadedBytes > MAX_LOADED_BYTES) {
    const oldest = LOADED_CACHE.entries().next().value;
    if (oldest === undefined) break;
    const [oldestKey, oldestEntry] = oldest;
    LOADED_CACHE.delete(oldestKey);
    loadedBytes = Math.max(0, loadedBytes - oldestEntry.bytes);
  }
}

function acquireSharedLoad(
  cacheKey: string,
  fetcher: () => Promise<LoadedData>,
): { readonly promise: Promise<LoadedData>; readonly release: () => void } {
  const existing = IN_FLIGHT_LOADS.get(cacheKey);
  if (existing !== undefined) {
    existing.subscribers += 1;
    let released = false;
    return {
      promise: existing.promise,
      release: () => {
        if (released) return;
        released = true;
        existing.subscribers = Math.max(0, existing.subscribers - 1);
        if (existing.subscribers === 0 && IN_FLIGHT_LOADS.get(cacheKey) === existing) {
          IN_FLIGHT_LOADS.delete(cacheKey);
        }
      },
    };
  }

  let entry!: InFlightLoadEntry;
  const promise = fetcher().then(
    (loaded) => {
      const isLatest = IN_FLIGHT_LOADS.get(cacheKey) === entry;
      if (isLatest) {
        IN_FLIGHT_LOADS.delete(cacheKey);
      }
      if (isLatest && entry.subscribers > 0) {
        rememberLoaded(cacheKey, loaded);
      }
      return loaded;
    },
    (cause: unknown) => {
      if (IN_FLIGHT_LOADS.get(cacheKey) === entry) {
        IN_FLIGHT_LOADS.delete(cacheKey);
      }
      throw cause;
    },
  );
  entry = { promise, subscribers: 1 };
  IN_FLIGHT_LOADS.set(cacheKey, entry);

  let released = false;
  return {
    promise,
    release: () => {
      if (released) return;
      released = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && IN_FLIGHT_LOADS.get(cacheKey) === entry) {
        IN_FLIGHT_LOADS.delete(cacheKey);
      }
    },
  };
}

export function clearLoadedCacheForTests(): void {
  LOADED_CACHE.clear();
  IN_FLIGHT_LOADS.clear();
  loadedBytes = 0;
}

export function getLoadedCacheStatsForTests(): { readonly count: number; readonly bytes: number } {
  return { count: LOADED_CACHE.size, bytes: loadedBytes };
}

export function useLoaders(scope: FileScope): Loaders {
  const loadData = useRpc(loadDataRpc);
  const loadImage = useRpc(loadImageRpc);
  const loadAudio = useRpc(loadAudioRpc);
  const galleryData = useRpc(galleryDataRpc);
  const galleryImage = useRpc(galleryImageRpc);
  const galleryAudio = useRpc(galleryAudioRpc);
  const webImage = useRpc(webImageRpc);

  const agentId = scope === "gallery" ? null : scope.agentId;

  return useMemo(() => {
    const fileImage: Loaders["image"] =
      agentId === null
        ? (path) => {
            const builtin = BUILTIN_GALLERY_IMAGES[path];
            if (builtin) {
              return Promise.resolve({
                ok: true as const,
                dataUrl: builtin.dataUrl,
                width: builtin.width,
                height: builtin.height,
              });
            }
            return galleryImage({ path });
          }
        : (path) => loadImage({ agentId, path });
    return {
      data:
        agentId === null
          ? (path, raw) => {
              const builtin = BUILTIN_GALLERY_FILES[path];
              if (builtin !== undefined) {
                return Promise.resolve({ ok: true as const, value: builtin });
              }
              return galleryData({ path, raw });
            }
          : (path, raw) => loadData({ agentId, path, raw }),
      image: (src) => (/^https?:\/\//i.test(src) ? webImage({ url: src }) : fileImage(src)),
      audio:
        agentId === null
          ? (path) => galleryAudio({ path })
          : (path) => loadAudio({ agentId, path }),
    };
  }, [agentId, galleryAudio, galleryData, galleryImage, loadAudio, loadData, loadImage, webImage]);
}

function readSeedFromCache(
  scopeKey: string,
  blockScope: string,
  requests: readonly DataRequest[],
): Map<string, LoadedData> {
  const found = new Map<string, LoadedData>();
  for (const request of requests) {
    const reqKey = dataKey(request);
    const hit = readCachedLoaded(loadedCacheKey(scopeKey, blockScope, reqKey));
    if (hit !== undefined) found.set(reqKey, hit);
  }
  return found;
}

export function useLoadedData(
  scope: FileScope,
  program: Program | null,
  blockKey?: string | null,
): ReadonlyMap<string, LoadedData> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.agentId;
  const blockScope = normalizeBlockScope(blockKey);
  const scopeBlockId = `${scopeKey}|${blockScope}`;
  const requestsKey = useMemo(
    () => (program === null ? "[]" : JSON.stringify(collectLoads(program))),
    [program],
  );
  const [dataState, setDataState] = useState<{
    readonly scopeBlockId: string;
    readonly map: ReadonlyMap<string, LoadedData>;
  }>(() => ({
    scopeBlockId,
    map: readSeedFromCache(scopeKey, blockScope, JSON.parse(requestsKey) as DataRequest[]),
  }));
  const latestStateRef = useRef(dataState);
  latestStateRef.current = dataState;

  useEffect(() => {
    const requests = JSON.parse(requestsKey) as DataRequest[];
    const scopeChanged = latestStateRef.current.scopeBlockId !== scopeBlockId;
    const base = new Map<string, LoadedData>();
    if (scopeChanged) {
      for (const [reqKey, hit] of readSeedFromCache(scopeKey, blockScope, requests)) {
        base.set(reqKey, hit);
      }
    } else {
      for (const request of requests) {
        const reqKey = dataKey(request);
        const existing = latestStateRef.current.map.get(reqKey);
        if (existing !== undefined) {
          base.set(reqKey, existing);
          continue;
        }
        const hit = readCachedLoaded(loadedCacheKey(scopeKey, blockScope, reqKey));
        if (hit !== undefined) base.set(reqKey, hit);
      }
    }

    const keysChanged =
      scopeChanged ||
      base.size !== latestStateRef.current.map.size ||
      [...base.keys()].some((k) => !latestStateRef.current.map.has(k));
    if (keysChanged) {
      const next = { scopeBlockId, map: base };
      latestStateRef.current = next;
      setDataState(next);
    }

    const missing = requests.filter((request) => !base.has(dataKey(request)));
    if (missing.length === 0) return;

    let live = true;
    const releases: Array<() => void> = [];
    for (const request of missing) {
      const key = dataKey(request);
      const cacheKey = loadedCacheKey(scopeKey, blockScope, key);
      const shared = acquireSharedLoad(cacheKey, () => loaders.data(request.path, request.raw));
      releases.push(shared.release);
      shared.promise.then(
        (loaded) => {
          if (!live) return;
          setDataState((previous) => {
            const nextMap = previous.scopeBlockId === scopeBlockId ? new Map(previous.map) : new Map<string, LoadedData>();
            nextMap.set(key, loaded);
            return { scopeBlockId, map: nextMap };
          });
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause.message : String(cause);
          if (!live) return;
          setDataState((previous) => {
            const nextMap = previous.scopeBlockId === scopeBlockId ? new Map(previous.map) : new Map<string, LoadedData>();
            nextMap.set(key, { ok: false, error });
            return { scopeBlockId, map: nextMap };
          });
        },
      );
    }
    return () => {
      live = false;
      for (const release of releases) release();
    };
  }, [loaders, requestsKey, scopeKey, blockScope, scopeBlockId]);

  return dataState.scopeBlockId === scopeBlockId ? dataState.map : readSeedFromCache(scopeKey, blockScope, JSON.parse(requestsKey) as DataRequest[]);
}

const MAX_MEDIA_PROMISE_CACHE = 64;

export function useImageLoader(scope: FileScope): (src: string) => Promise<ImageUrl> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.agentId;
  const cacheRef = useRef<{ scopeKey: string; entries: Map<string, Promise<ImageUrl>> }>({
    scopeKey,
    entries: new Map(),
  });
  if (cacheRef.current.scopeKey !== scopeKey) {
    cacheRef.current = { scopeKey, entries: new Map() };
  }
  return useCallback(
    (src: string) => {
      const cache = cacheRef.current.entries;
      const cached = cache.get(src);
      if (cached !== undefined) return cached;
      const pending = loaders.image(src).then(
        (loaded): ImageUrl =>
          loaded.ok ? { ok: true, url: loaded.dataUrl, width: loaded.width, height: loaded.height } : loaded,
        (cause: unknown): ImageUrl => ({
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      if (cache.size >= MAX_MEDIA_PROMISE_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(src, pending);
      void pending.then((image) => {
        if (!image.ok && cache.get(src) === pending) cache.delete(src);
      });
      return pending;
    },
    [loaders, scopeKey],
  );
}

export function useAudioLoader(scope: FileScope): (src: string) => Promise<ImageUrl> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.agentId;
  const cacheRef = useRef<{ scopeKey: string; entries: Map<string, Promise<ImageUrl>> }>({
    scopeKey,
    entries: new Map(),
  });
  if (cacheRef.current.scopeKey !== scopeKey) {
    cacheRef.current = { scopeKey, entries: new Map() };
  }
  return useCallback(
    (src: string) => {
      const cache = cacheRef.current.entries;
      const cached = cache.get(src);
      if (cached !== undefined) return cached;
      const pending = loaders.audio(src).then(
        (loaded): ImageUrl => (loaded.ok ? { ok: true, url: loaded.dataUrl } : loaded),
        (cause: unknown): ImageUrl => ({
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      if (cache.size >= MAX_MEDIA_PROMISE_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(src, pending);
      void pending.then((audio) => {
        if (!audio.ok && cache.get(src) === pending) cache.delete(src);
      });
      return pending;
    },
    [loaders, scopeKey],
  );
}

export function useTextLoader(
  scope: FileScope,
  blockKey?: string | null,
): (path: string) => Promise<TextFile> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.agentId;
  const blockScope = normalizeBlockScope(blockKey);
  return useCallback(
    async (path: string): Promise<TextFile> => {
      const key = loadedCacheKey(scopeKey, blockScope, dataKey({ path, raw: true }));
      const toText = (loaded: LoadedData): TextFile =>
        !loaded.ok
          ? loaded
          : typeof loaded.value === "string"
            ? { ok: true, text: loaded.value }
            : { ok: false, error: `${path} is not a text file` };
      const cached = readCachedLoaded(key);
      if (cached !== undefined) return toText(cached);
      const shared = acquireSharedLoad(key, () => loaders.data(path, true));
      try {
        const loaded = await shared.promise;
        return toText(loaded);
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      } finally {
        shared.release();
      }
    },
    [loaders, scopeKey, blockScope],
  );
}

export type SearchResult =
  | { readonly ok: true; readonly image: FoundImage }
  | { readonly ok: false; readonly error: string; readonly off?: boolean };

const searchCache = new Map<string, Promise<SearchResult>>();

export function useImageSearch(query: string): SearchResult | null {
  const webSearch = useRpc(webSearchRpc);
  const key = query.trim().replace(/\s+/g, " ").toLowerCase();
  const [result, setResult] = useState<{ readonly key: string; readonly result: SearchResult } | null>(null);

  useEffect(() => {
    if (key === "") return;
    let live = true;
    let pending = searchCache.get(key);
    if (!pending) {
      pending = webSearch({ query: key }).catch((cause: unknown) => ({
        ok: false as const,
        error: cause instanceof Error ? cause.message : String(cause),
      }));
      searchCache.set(key, pending);
      void pending.then((res) => {
        if (!res.ok) searchCache.delete(key);
      });
    }
    void pending.then((found) => {
      if (live) setResult({ key, result: found });
    });
    return () => {
      live = false;
    };
  }, [webSearch, key]);

  return result !== null && result.key === key ? result.result : null;
}

export type PlaceResult =
  | { readonly ok: true; readonly lat: number; readonly lng: number }
  | { readonly ok: false; readonly error: string; readonly off?: boolean };

const placeCache = new Map<string, Promise<PlaceResult>>();

export function useGeocodePlace() {
  const webGeocode = useRpc(webGeocodeRpc);
  return useCallback(
    (name: string, near: Located | null): Promise<PlaceResult> => {
      const bias = near === null ? "" : `${near.lat.toFixed(1)},${near.lng.toFixed(1)}`;
      const key = `${name.trim().toLowerCase()}|${bias}`;
      const existing = placeCache.get(key);
      if (existing !== undefined) return existing;
      const pending = webGeocode({ name: name.trim(), near }).catch((cause: unknown) => ({
        ok: false as const,
        error: cause instanceof Error ? cause.message : String(cause),
      }));
      placeCache.set(key, pending);
      void pending.then((res) => {
        if (!res.ok) placeCache.delete(key);
      });
      return pending;
    },
    [webGeocode],
  );
}

const tileCache = new Map<string, string>();
const tileRequests = new Map<string, Promise<{ readonly ok: true; readonly dataUrl: string } | { readonly ok: false; readonly error: string; readonly off?: boolean }>>();

export function useMapTileLoader() {
  const webTile = useRpc(webTileRpc);
  return useCallback(
    async (z: number, x: number, y: number) => {
      const key = `${z}/${x}/${y}`;
      const known = tileCache.get(key);
      if (known !== undefined) return { ok: true as const, dataUrl: known };
      let pending = tileRequests.get(key);
      if (!pending) {
        pending = webTile({ z, x, y }).catch((cause: unknown) => ({
          ok: false as const,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
        tileRequests.set(key, pending);
      }
      const res = await pending;
      tileRequests.delete(key);
      if (res.ok) {
        tileCache.set(key, res.dataUrl);
        if (tileCache.size > 400) {
          const oldest = tileCache.keys().next().value;
          if (oldest !== undefined) tileCache.delete(oldest);
        }
      }
      return res;
    },
    [webTile],
  );
}

export function useProjectRpc() {
  const changes = useRpc(projectChangesRpc);
  const patches = useRpc(projectPatchesRpc);
  const commits = useRpc(projectCommitsRpc);
  const pullRequest = useRpc(projectPullRequestRpc);
  const threads = useRpc(projectThreadsRpc);
  const environments = useRpc(projectEnvironmentsRpc);
  const environment = useRpc(projectEnvironmentRpc);

  return useMemo(
    () => ({
      changes: (input: {
        agentId: string;
        target: string | null;
        paths: string[] | null;
        blockKey: string | null;
        refresh: boolean;
      }): Promise<ChangesResult> => changes(input),
      patches: (input: {
        agentId: string;
        target: string | null;
        paths: string[];
      }): Promise<PatchesResult> => patches(input),
      commits: (input: {
        agentId: string;
        blockKey: string | null;
        refresh: boolean;
      }): Promise<CommitsResult> => commits(input),
      pullRequest: (input: { agentId: string; target: string | null }): Promise<PullRequestResult> => pullRequest(input),
      threads: (input: { agentId: string; ids: string[] | null }): Promise<ThreadsResult> =>
        threads(input),
      environments: (input: { agentId: string }): Promise<EnvironmentsResult> =>
        environments(input),
      environment: (input: {
        agentId: string;
        environmentId: string;
      }): Promise<EnvironmentDetailResult> => environment(input),
    }),
    [changes, commits, environment, environments, patches, pullRequest, threads],
  );
}
