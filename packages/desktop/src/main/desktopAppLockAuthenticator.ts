/**
 * macOS authentication for the app lock (specs/desktop-app-lock-v153-row-1025.md, "Authentication";
 * specs/macos-native-helper-consolidation.md).
 * Prefers the consolidated `orvlet-mac-kit auth` helper when present and executable, seamlessly
 * falling back to legacy `orvlet-app-lock` / `orvlet-device-owner-auth` helpers and finally to
 * Electron's Touch ID prompt. Only an explicit success answer from a helper that exits with status
 * 0 resolves `authenticate`; everything else rejects, so the caller stays locked. `cancel()` applies
 * to every prompt already requested, including one still in its availability check, which then never
 * starts the helper's `authenticate`.
 * Electron-free: Main supplies the Electron Touch ID functions.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";

export const APP_LOCK_HELPER_STATUS_TIMEOUT_MS = 10_000;
/** The helper gives up after 120 s; Main waits a little longer before killing it. */
export const APP_LOCK_HELPER_AUTHENTICATE_TIMEOUT_MS = 130_000;
const MAX_ANSWER_BYTES = 4 * 1024;

export type AppLockAuthenticationMethod = "touchID" | "opticID" | "password" | "none";
export type AppLockHelperKind = "mac-kit" | "app-lock" | "device-owner-auth";

export interface ResolvedAppLockHelper {
  kind: AppLockHelperKind;
  path: string;
}

export interface AppLockAvailability {
  available: boolean;
  method: AppLockAuthenticationMethod;
  /** Which path would authenticate: the native helper, Electron's Touch ID, or none. */
  via: "helper" | "electron" | "none";
}

export interface DesktopAppLockAuthenticatorOptions {
  platform: NodeJS.Platform;
  /** Absolute path of `orvlet-app-lock` (or `orvlet-mac-kit` / `orvlet-device-owner-auth`), or null. */
  helperPath: string | null;
  /**
   * Optional explicit path of consolidated `orvlet-mac-kit`. When omitted (`undefined`), a sibling
   * `../mac-kit/orvlet-mac-kit` is checked automatically for standard legacy resource paths. Pass
   * `null` to disable `orvlet-mac-kit` auto-discovery.
   */
  macKitHelperPath?: string | null;
  /** Optional additional legacy fallback helper paths (for example `orvlet-device-owner-auth`). */
  fallbackHelperPaths?: readonly (string | null | undefined)[];
  canPromptTouchID(): boolean;
  promptTouchID(reason: string): Promise<void>;
  statusTimeoutMs?: number;
  authenticateTimeoutMs?: number;
}

export class AppLockAuthenticationError extends Error {
  constructor(readonly code: string) {
    super(`App lock authentication did not succeed (${code}).`);
    this.name = "AppLockAuthenticationError";
  }
}

interface HelperAnswer {
  value: Record<string, unknown>;
  /** The helper's exit status; null when it ended on a signal. */
  exitCode: number | null;
}

interface HelperRun {
  child: ChildProcess;
  answer: Promise<HelperAnswer>;
}

interface ParsedStatus {
  valid: boolean;
  available: boolean;
  method: AppLockAuthenticationMethod;
}

const METHODS = new Set<AppLockAuthenticationMethod>(["touchID", "opticID", "password", "none"]);

export function classifyAppLockHelperPath(helperPath: string): AppLockHelperKind {
  const name = basename(helperPath);
  if (name === "orvlet-mac-kit") return "mac-kit";
  if (name === "orvlet-device-owner-auth") return "device-owner-auth";
  return "app-lock";
}

export function resolveAppLockHelperCandidates(
  options: Pick<DesktopAppLockAuthenticatorOptions, "helperPath" | "macKitHelperPath" | "fallbackHelperPaths">,
): ResolvedAppLockHelper[] {
  const ordered: ResolvedAppLockHelper[] = [];
  const seen = new Set<string>();
  const push = (candidatePath: string | null | undefined, forcedKind?: AppLockHelperKind) => {
    if (!candidatePath) return;
    const trimmed = candidatePath.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push({ kind: forcedKind ?? classifyAppLockHelperPath(trimmed), path: trimmed });
  };

  if (options.macKitHelperPath) {
    push(options.macKitHelperPath, "mac-kit");
  } else if (options.macKitHelperPath === undefined && options.helperPath) {
    const base = basename(options.helperPath);
    if (base === "orvlet-app-lock" || base === "orvlet-device-owner-auth") {
      const resourcesRoot = dirname(dirname(options.helperPath));
      push(join(resourcesRoot, "mac-kit", "orvlet-mac-kit"), "mac-kit");
    }
  }

  push(options.helperPath);
  for (const fallback of options.fallbackHelperPaths ?? []) {
    push(fallback);
  }
  return ordered;
}

function buildHelperArgs(
  helper: ResolvedAppLockHelper,
  command: "status" | "authenticate",
  reason: string,
): string[] {
  if (helper.kind === "mac-kit") {
    return command === "status" ? ["auth", "status"] : ["auth", "authenticate"];
  }
  if (helper.kind === "device-owner-auth") {
    return command === "status" ? ["status"] : ["authenticate", reason];
  }
  return [command];
}

function parseStatusAnswer(kind: AppLockHelperKind, answer: Record<string, unknown>, exitCode: number | null): ParsedStatus {
  if (exitCode !== 0) return { valid: false, available: false, method: "none" };
  if (kind === "device-owner-auth") {
    if (typeof answer.available !== "boolean") return { valid: false, available: false, method: "none" };
    if (!answer.available) return { valid: true, available: false, method: "none" };
    const method: AppLockAuthenticationMethod = answer.biometry === "touchID" ? "touchID" : "password";
    return { valid: true, available: true, method };
  }
  if (answer.ok !== true || typeof answer.available !== "boolean") {
    return { valid: false, available: false, method: "none" };
  }
  const method = METHODS.has(answer.method as AppLockAuthenticationMethod)
    ? (answer.method as AppLockAuthenticationMethod)
    : "none";
  return { valid: true, available: answer.available && method !== "none", method };
}

function validateAuthenticateOutcome(kind: AppLockHelperKind, answer: Record<string, unknown>, exitCode: number | null): void {
  if (kind === "device-owner-auth") {
    if (answer.result === "success") {
      if (exitCode !== 0) throw new AppLockAuthenticationError("exit-status");
      return;
    }
    if (exitCode === 1 || answer.result === "cancelled") throw new AppLockAuthenticationError("cancelled");
    if (exitCode === 3 || answer.result === "unavailable") throw new AppLockAuthenticationError("unavailable");
    const reason = typeof answer.result === "string" ? answer.result.slice(0, 40) : "failed";
    throw new AppLockAuthenticationError(reason);
  }
  if (answer.ok !== true) {
    throw new AppLockAuthenticationError(typeof answer.error === "string" ? answer.error.slice(0, 40) : "failed");
  }
  if (exitCode !== 0) throw new AppLockAuthenticationError("exit-status");
}

function runHelper(
  helper: ResolvedAppLockHelper,
  command: "status" | "authenticate",
  reason: string,
  timeoutMs: number,
): HelperRun {
  const args = buildHelperArgs(helper, command, reason);
  const child = spawn(helper.path, args, { stdio: ["pipe", "pipe", "ignore"] });
  const answer = new Promise<HelperAnswer>((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (value: HelperAnswer | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new AppLockAuthenticationError("timeout"));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_ANSWER_BYTES) child.kill("SIGKILL");
    });
    child.on("error", () => finish(new AppLockAuthenticationError("helper-unavailable")));
    child.on("close", (exitCode: number | null) => {
      const line = output.split("\n").find((candidate) => candidate.trim().length > 0);
      try {
        const parsed: unknown = line ? JSON.parse(line) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          finish({ value: parsed as Record<string, unknown>, exitCode });
        } else finish(new AppLockAuthenticationError("unreadable"));
      } catch {
        finish(new AppLockAuthenticationError("unreadable"));
      }
    });
  });
  // stdin stays open while the helper waits; closing it cancels the prompt.
  child.stdin?.on("error", () => undefined);
  if (command === "status") child.stdin?.end();
  return { child, answer };
}

export function createDesktopAppLockAuthenticator(options: DesktopAppLockAuthenticatorOptions): {
  availability(): Promise<AppLockAvailability>;
  canAuthenticate(): Promise<boolean>;
  authenticate(reason: string): Promise<void>;
  /** Returns the helper binary resolved by the most recent availability check, if any. */
  resolvedHelper(): ResolvedAppLockHelper | null;
  /**
   * Dismisses a helper prompt in flight and cancels any prompt still checking availability (its
   * answer is then a cancellation, even if a success raced the cancel).
   */
  cancel(): void;
} {
  const statusTimeoutMs = options.statusTimeoutMs ?? APP_LOCK_HELPER_STATUS_TIMEOUT_MS;
  const authenticateTimeoutMs = options.authenticateTimeoutMs ?? APP_LOCK_HELPER_AUTHENTICATE_TIMEOUT_MS;
  const candidates = resolveAppLockHelperCandidates(options);
  let inFlight: { child: ChildProcess; kind: AppLockHelperKind } | null = null;
  let lastResolvedHelper: ResolvedAppLockHelper | null = null;
  /** Set from the start of `authenticate` until it settles, so two prompts never overlap. */
  let busy = false;
  /** Bumped by every `cancel()`; a prompt requested before the bump never starts or succeeds. */
  let cancelGeneration = 0;

  const electronTouchID = (): boolean => {
    if (options.platform !== "darwin") return false;
    try {
      return options.canPromptTouchID();
    } catch {
      return false;
    }
  };

  const helperPresent = async (helperPath: string): Promise<boolean> => {
    if (options.platform !== "darwin") return false;
    try {
      await access(helperPath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const probeAvailability = async (): Promise<{ availability: AppLockAvailability; helper: ResolvedAppLockHelper | null }> => {
    if (options.platform !== "darwin") {
      lastResolvedHelper = null;
      return { availability: { available: false, method: "none", via: "none" }, helper: null };
    }

    for (const candidate of candidates) {
      if (!(await helperPresent(candidate.path))) continue;
      try {
        const { value: answer, exitCode } = await runHelper(candidate, "status", "", statusTimeoutMs).answer;
        const parsed = parseStatusAnswer(candidate.kind, answer, exitCode);
        if (parsed.valid && parsed.available && parsed.method !== "none") {
          lastResolvedHelper = candidate;
          return { availability: { available: true, method: parsed.method, via: "helper" }, helper: candidate };
        }
        if (parsed.valid && !parsed.available) {
          lastResolvedHelper = candidate;
          break;
        }
      } catch {
        // A helper that cannot run falls through to the next legacy helper or Electron Touch ID.
      }
    }

    if (electronTouchID()) {
      lastResolvedHelper = null;
      return { availability: { available: true, method: "touchID", via: "electron" }, helper: null };
    }
    return { availability: { available: false, method: "none", via: "none" }, helper: null };
  };

  const availability = async (): Promise<AppLockAvailability> => (await probeAvailability()).availability;

  const authenticate = async (reason: string): Promise<void> => {
    if (busy) throw new AppLockAuthenticationError("busy");
    busy = true;
    const requestedGeneration = cancelGeneration;
    let probe: { availability: AppLockAvailability; helper: ResolvedAppLockHelper | null };
    try {
      probe = await probeAvailability();
    } catch (error) {
      busy = false;
      throw error;
    }
    // A cancel (screen lock, quit) that arrived during the availability check ends this prompt
    // before anything is shown.
    if (requestedGeneration !== cancelGeneration) {
      busy = false;
      throw new AppLockAuthenticationError("cancelled");
    }
    if (probe.availability.via === "electron") {
      // Electron's Touch ID prompt cannot be dismissed from Main, so it does not hold the slot.
      busy = false;
      await options.promptTouchID(reason);
      return;
    }
    if (probe.availability.via !== "helper" || !probe.helper) {
      busy = false;
      throw new AppLockAuthenticationError("unavailable");
    }
    const helper = probe.helper;
    const run = runHelper(helper, "authenticate", reason, authenticateTimeoutMs);
    inFlight = { child: run.child, kind: helper.kind };
    try {
      const { value: answer, exitCode } = await run.answer;
      if (requestedGeneration !== cancelGeneration) throw new AppLockAuthenticationError("cancelled");
      validateAuthenticateOutcome(helper.kind, answer, exitCode);
    } finally {
      if (inFlight?.child === run.child) inFlight = null;
      busy = false;
      run.child.stdin?.destroy();
    }
  };

  return {
    availability,
    canAuthenticate: async () => (await availability()).available,
    authenticate,
    resolvedHelper: () => lastResolvedHelper,
    cancel: () => {
      cancelGeneration += 1;
      const active = inFlight;
      if (!active) return;
      // End of input makes `orvlet-mac-kit` and `orvlet-app-lock` invalidate LAContext and exit;
      // `orvlet-device-owner-auth` watches SIGTERM.
      active.child.stdin?.end();
      if (active.kind === "device-owner-auth") {
        active.child.kill("SIGTERM");
      }
    },
  };
}
