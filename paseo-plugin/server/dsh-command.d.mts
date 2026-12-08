import type { ProcessEnv } from "node:process";

export function resolveDshCommand(
  binary: string,
  env?: ProcessEnv,
  cwd?: string,
): { command: string; args: string[] };

export function windowsDshFallbackDirs(env?: ProcessEnv): string[];

export interface WindowsDshLookup {
  /** Existing launcher files found through PATH, in PATH order. */
  pathHits: string[];
  /** Existing launcher files found in the common install directories. */
  fallbackHits: string[];
  /** The common install directories that were probed. */
  fallbackDirs: string[];
}

export function windowsDshLookup(env?: ProcessEnv, cwd?: string): WindowsDshLookup;
