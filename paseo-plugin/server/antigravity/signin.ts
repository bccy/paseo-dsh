import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { probeCommandEnv, redactDetail } from "./agy";
import { profileCliDir, profileHome } from "./paths";

const URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;
const CALLBACK_ORIGIN = "https://antigravity.google";
const FILE_STORAGE_LOG = /file[- ]based token storage/i;
const PENDING_TTL_MS = 10 * 60 * 1000;
// Stay safely below Paseo daemon's 30s RPC timeout so slow CLI startups return a clean error instead of a generic RPC timeout.
const URL_WAIT_MS = 24_000;
const SUBMIT_WAIT_MS = 90_000;
const FILE_STORAGE_LOG_WAIT_MS = 5_000;
const FILE_STORAGE_LOG_POLL_MS = 50;

/** Prefix used when pasted input is rejected locally so the client knows the sign-in session is still alive. */
export const RETRYABLE_INPUT_PREFIX = "Invalid input: ";

interface PendingSignIn {
  loginId: string;
  accountId: string;
  logFile: string;
  child: ChildProcessWithoutNullStreams;
  output: string;
  url: string;
  state: string | null;
  startedAt: number;
  expiresAt: number;
  expiryTimer: NodeJS.Timeout;
  exited: Promise<number | null>;
  submitting: boolean;
}

export interface SubmitOutcome {
  /** True when agy exited 0 after the code; false when it is still running and was stopped. */
  exitedCleanly: boolean;
  /** Milliseconds since epoch just before the code was sent, for the credential scan. */
  submittedAt: number;
}

function terminateChild(child: ChildProcessWithoutNullStreams, exited: Promise<number | null>): void {
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }, 2000);
  killTimer.unref?.();
  void exited.then(() => clearTimeout(killTimer));
}

function tail(text: string, lines = 6): string {
  return redactDetail(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .join("\n");
}

function inputError(message: string): Error {
  return new Error(`${RETRYABLE_INPUT_PREFIX}${message}`);
}

/**
 * Validates what the user pasted: the code Google's page shows, or the full URL of that page.
 * Rejects anything with line breaks so nothing else can be typed into agy.
 */
export function normalizeSignInResponse(pending: { state: string | null }, raw: string): string {
  const value = raw.trim();
  if (/[\r\n]/.test(value)) throw inputError("Paste a single line: the code or the page URL.");
  // Raw OAuth codes may carry `/`, `+`, `=`, `-`, `_`, `~`, `.` or percent-encoded characters like `%2F`.
  if (/^[\w./~+%=-]{1,2048}$/.test(value) && !/^https?:/i.test(value)) {
    if (value.includes("%")) {
      try {
        const decoded = decodeURIComponent(value);
        if (!/[\r\n]/.test(decoded) && /^[\w./~+=-]{1,2048}$/.test(decoded)) return decoded;
      } catch {
        // Leave as-is if not valid percent-encoding.
      }
    }
    return value;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw inputError("That is neither a sign-in code nor the URL of the Antigravity page.");
  }
  if (url.origin !== CALLBACK_ORIGIN) {
    throw inputError("Paste the URL of the antigravity.google page Google sent you to.");
  }
  if (!url.searchParams.get("code")) throw inputError("That URL carries no code.");
  const state = url.searchParams.get("state");
  if (pending.state && state && state !== pending.state) {
    throw new Error("That URL belongs to a different sign-in. Start again.");
  }
  return value;
}

async function confirmFileStorageLog(logFile: string, inlineOutput: () => string, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + FILE_STORAGE_LOG_WAIT_MS;
  while (true) {
    if (signal.aborted) return false;
    if (FILE_STORAGE_LOG.test(inlineOutput())) return true;
    const startupLog = await fs.readFile(logFile, "utf8").catch(() => "");
    if (FILE_STORAGE_LOG.test(startupLog)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, FILE_STORAGE_LOG_POLL_MS));
  }
}

/** Runs `agy acp --login` per profile and relays the code the user pastes. */
export class SignInManager {
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly starting = new Map<string, { accountId: string; controller: AbortController }>();
  private readonly children = new Map<Promise<number | null>, string>();
  private readonly cancelledIds = new Set<string>();
  private disposed = false;

  async start(
    agyPath: string,
    accountId: string,
    options?: { loginId?: string; timeoutMs?: number },
  ): Promise<{ loginId: string; url: string; expiresAt: string }> {
    // Local compat: a disposed manager never spawns another agy.
    if (this.disposed) throw new Error("Sign-in manager has been disposed.");
    const loginId = options?.loginId ?? randomUUID();
    if (this.cancelledIds.has(loginId)) {
      this.cancelledIds.delete(loginId);
      throw new Error("Sign-in was cancelled.");
    }
    for (const existing of this.pending.values()) {
      if (existing.accountId === accountId) this.cancel(existing.loginId);
    }
    for (const [id, entry] of [...this.starting.entries()]) {
      if (entry.accountId === accountId && id !== loginId) this.cancel(id);
    }
    const controller = new AbortController();
    this.starting.set(loginId, { accountId, controller });
    try {
      return await this.launch(agyPath, accountId, loginId, Math.max(1000, options?.timeoutMs ?? URL_WAIT_MS), controller.signal);
    } finally {
      this.starting.delete(loginId);
    }
  }

  private async launch(agyPath: string, accountId: string, loginId: string, waitMs: number, signal: AbortSignal) {
    const startedAt = Date.now();
    const logDir = path.join(profileCliDir(accountId), "log");
    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    const env = await probeCommandEnv(accountId);
    // Re-check cancellation and disposal after async directory/shim setup so we never spawn an orphaned child process.
    if (this.disposed) {
      throw new Error("Sign-in manager has been disposed.");
    }
    if (signal.aborted) {
      throw new Error("Sign-in was cancelled.");
    }
    const logFile = path.join(logDir, `acp-login-${loginId}.log`);
    const child = spawn(agyPath, ["acp", "--disable-telemetry", "--login", "--log-file", logFile], {
      cwd: profileHome(accountId),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // Prevent unhandled 'error' events (e.g. EPIPE / ERR_STREAM_DESTROYED) from crashing plugin-process.
    child.stdin.on("error", () => undefined);
    let output = "";
    const exited = new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code));
      child.on("error", () => undefined);
    });
    this.children.set(exited, accountId);
    void exited.then(() => this.children.delete(exited));
    const waitForUrl = new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const onData = (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
        // Wait for a complete URL terminated by whitespace or end-of-line so chunk boundaries never truncate it.
        const match = /(https:\/\/accounts\.google\.com\/[^\s"'<>]+)(?=[\s"'<>])/.exec(output);
        if (match) done(() => resolve(match[1]!));
      };
      const onError = (error: Error) => {
        done(() => reject(new Error(`Could not start agy: ${error.message}`)));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", cancelStart);
        child.stdout.off("data", onData);
        child.stderr.off("data", onData);
        child.off("error", onError);
      };
      const done = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const cancelStart = () => done(() => reject(new Error("Sign-in was cancelled.")));
      signal.addEventListener("abort", cancelStart, { once: true });
      timer = setTimeout(() => {
        done(() => {
          reject(new Error(`agy did not print a sign-in link within ${Math.ceil(waitMs / 1000)} seconds. ${tail(output)}`));
        });
      }, waitMs);
      timer.unref?.();
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("error", onError);
      void exited.then((code) => {
        const match = URL_PATTERN.exec(output);
        if (match && !settled) {
          done(() => resolve(match[0]));
          return;
        }
        done(() =>
          reject(new Error(`agy exited (code ${String(code)}) before printing a sign-in link. ${tail(output)}`)),
        );
      });
    });
    // agy logs its token-storage choice before requesting the code. Never expose an OAuth flow
    // that could write into the OS keyring instead of the profile file.
    let url: string;
    try {
      url = await waitForUrl;
      const confirmed = await confirmFileStorageLog(logFile, () => output, signal);
      if (signal.aborted || this.disposed) throw new Error("Sign-in was cancelled.");
      if (!confirmed) {
        throw new Error("agy did not confirm file-backed sign-in. The authorization was stopped before accepting a code.");
      }
    } catch (error) {
      terminateChild(child, exited);
      await exited;
      await fs.rm(logFile, { force: true }).catch(() => undefined);
      throw error;
    }
    let state: string | null = null;
    try {
      state = new URL(url).searchParams.get("state");
    } catch {
      state = null;
    }
    const expiresAt = Date.now() + PENDING_TTL_MS;
    const entry: PendingSignIn = {
      loginId,
      accountId,
      logFile,
      child,
      output,
      url,
      state,
      startedAt,
      expiresAt,
      expiryTimer: setTimeout(() => this.cancel(loginId), PENDING_TTL_MS),
      exited,
      submitting: false,
    };
    entry.expiryTimer.unref?.();
    const keep = (chunk: Buffer) => {
      entry.output += chunk.toString("utf8");
      if (entry.output.length > 64 * 1024) entry.output = entry.output.slice(-32 * 1024);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    void exited.then(() => {
      if (!entry.submitting) this.drop(loginId);
    });
    this.pending.set(loginId, entry);
    this.starting.delete(loginId);
    return { loginId, url, expiresAt: new Date(expiresAt).toISOString() };
  }

  accountOf(loginId: string): string | undefined {
    return this.pending.get(loginId)?.accountId ?? this.starting.get(loginId)?.accountId;
  }

  startedAtOf(loginId: string): number | undefined {
    return this.pending.get(loginId)?.startedAt;
  }

  isSubmitting(loginId: string): boolean {
    return this.pending.get(loginId)?.submitting === true;
  }

  /** Validates pasted sign-in input synchronously without mutating the pending process. */
  validateInput(loginId: string, raw: string): string {
    const entry = this.pending.get(loginId);
    if (!entry) throw new Error("This sign-in expired or was cancelled. Start again.");
    if (entry.submitting) throw new Error("This sign-in is already being completed.");
    return normalizeSignInResponse(entry, raw);
  }

  /**
   * Sends the code. Resolves when agy exits 0, or after SUBMIT_WAIT_MS with exitedCleanly=false so
   * the caller can check the sign-in itself. Rejects with agy's message when it exits non-zero.
   */
  async submit(
    loginId: string,
    raw: string,
    options?: { onCodeWritten?: (submittedAt: number) => void },
  ): Promise<SubmitOutcome> {
    const entry = this.pending.get(loginId);
    if (!entry) throw new Error("This sign-in expired or was cancelled. Start again.");
    if (entry.submitting) throw new Error("This sign-in is already being completed.");
    // Local validation throws before touching the child process so the user can fix a bad paste.
    const response = normalizeSignInResponse(entry, raw);
    entry.submitting = true;
    const before = entry.output.length;
    const submittedAt = Date.now() - 5000;
    let submitTimer: NodeJS.Timeout | undefined;
    try {
      const stdin = entry.child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        throw new Error("Sign-in process is no longer accepting input. Start again.");
      }
      await new Promise<void>((resolve, reject) => {
        stdin.write(`${response}\n`, (err) => {
          if (err) reject(new Error(`Could not send sign-in code to agy: ${err.message}`));
          else resolve();
        });
      });
      // Notify caller immediately once the OAuth code has been written to stdin so any subsequent
      // cancel or signal exit still triggers mandatory post-submit isolation verification.
      options?.onCodeWritten?.(submittedAt);
      const code = await Promise.race([
        entry.exited,
        new Promise<"timeout">((resolve) => {
          submitTimer = setTimeout(() => resolve("timeout"), SUBMIT_WAIT_MS);
          submitTimer.unref?.();
        }),
      ]);
      if (code === "timeout") {
        terminateChild(entry.child, entry.exited);
        await entry.exited;
        return { exitedCleanly: false, submittedAt };
      }
      if (code !== 0) {
        const message = tail(entry.output.slice(before)) || `agy exited with code ${String(code)}`;
        throw new Error(`Sign-in failed: ${message}`);
      }
      return { exitedCleanly: true, submittedAt };
    } finally {
      if (submitTimer) clearTimeout(submitTimer);
      if (this.children.has(entry.exited)) {
        if (!entry.child.killed) terminateChild(entry.child, entry.exited);
        await entry.exited;
      }
      if (this.pending.get(loginId) === entry) this.drop(loginId);
    }
  }

  cancel(loginId: string): void {
    const starting = this.starting.get(loginId);
    if (starting) {
      starting.controller.abort();
      return;
    }
    const entry = this.pending.get(loginId);
    if (!entry) {
      // Remember the explicit cancel so an in-flight start() with this loginId aborts before spawning.
      this.cancelledIds.add(loginId);
      while (this.cancelledIds.size > 64) {
        const oldest = this.cancelledIds.values().next().value;
        if (oldest) this.cancelledIds.delete(oldest);
        else break;
      }
      return;
    }
    terminateChild(entry.child, entry.exited);
    this.drop(loginId);
  }

  async cancelForAccount(accountId: string): Promise<void> {
    for (const [id, entry] of [...this.starting.entries()]) {
      if (entry.accountId === accountId) this.cancel(id);
    }
    for (const entry of [...this.pending.values()]) {
      if (entry.accountId === accountId) this.cancel(entry.loginId);
    }
    await Promise.all([...this.children].filter(([, owner]) => owner === accountId).map(([exited]) => exited));
  }

  async cancelAll(): Promise<void> {
    this.disposed = true;
    for (const id of [...this.starting.keys()]) this.cancel(id);
    for (const loginId of [...this.pending.keys()]) this.cancel(loginId);
    await Promise.all(this.children.keys());
  }

  private drop(loginId: string): void {
    const entry = this.pending.get(loginId);
    if (!entry) return;
    clearTimeout(entry.expiryTimer);
    this.pending.delete(loginId);
    void fs.rm(entry.logFile, { force: true }).catch(() => undefined);
  }
}
