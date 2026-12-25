/**
 * Main's client for the device-owner authentication helper used by the app lock
 * (specs/desktop-app-lock-v153-row-1025.md). The helper evaluates LocalAuthentication's
 * biometrics-or-companion policy and the device-owner fallback.
 * macOS shows its own sheet; neither Main nor the helper sees the password or fingerprint.
 */
import type { ChildProcess } from "node:child_process";

export type DeviceOwnerAuthMethod = "biometrics-or-companion" | "device-owner";
export type DeviceOwnerAuthResult = "success" | "cancelled" | "failed" | "unavailable";

export interface DeviceOwnerAuthStatus {
  available: boolean;
  biometry: "touchID" | "none" | "other";
}

export interface DeviceOwnerAuthDependencies {
  /** The helper path, or null when this build has none (non-macOS, or not built). */
  helperPath(): string | null;
  pathExists(path: string): Promise<boolean>;
  spawn(command: string, args: readonly string[]): ChildProcess;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const STATUS_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 4_096;

export class DeviceOwnerAuthError extends Error {
  constructor(readonly result: Exclude<DeviceOwnerAuthResult, "success">) {
    super(`Device-owner authentication ${result}`);
    this.name = "DeviceOwnerAuthError";
  }
}

const RESULT_BY_EXIT_CODE: Record<number, Exclude<DeviceOwnerAuthResult, "success">> = {
  1: "cancelled",
  2: "failed",
  3: "unavailable",
};

function runHelper(
  dependencies: DeviceOwnerAuthDependencies,
  path: string,
  args: readonly string[],
  timeoutMs: number | null,
  onChild?: (child: ChildProcess | null) => void,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = dependencies.spawn(path, args);
    } catch {
      resolve({ code: null, output: "" });
      return;
    }
    onChild?.(child);
    let output = "";
    let settled = false;
    const timer =
      timeoutMs === null ? undefined : dependencies.setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) dependencies.clearTimeout(timer);
      onChild?.(null);
      resolve({ code, output });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT_BYTES) output += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - output.length);
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

function parseStatus(output: string): DeviceOwnerAuthStatus | null {
  try {
    const value: unknown = JSON.parse(output.trim());
    if (!value || typeof value !== "object") return null;
    const { available, biometry } = value as Record<string, unknown>;
    if (typeof available !== "boolean") return null;
    return {
      available,
      biometry: biometry === "touchID" || biometry === "none" ? biometry : "other",
    };
  } catch {
    return null;
  }
}

/** Creates the helper client. At most one prompt is in flight; `cancel` stops it. */
export function createDeviceOwnerAuth(dependencies: DeviceOwnerAuthDependencies) {
  let inFlight: ChildProcess | null = null;
  let cancellationGeneration = 0;

  const existingHelper = async (): Promise<string | null> => {
    const path = dependencies.helperPath();
    if (!path) return null;
    return (await dependencies.pathExists(path).catch(() => false)) ? path : null;
  };

  return {
    async exists(): Promise<boolean> { return (await existingHelper()) !== null; },
    /** Null when the helper is missing or did not answer; then the caller uses its fallback. */
    async status(): Promise<DeviceOwnerAuthStatus | null> {
      const path = await existingHelper();
      if (!path) return null;
      const { code, output } = await runHelper(dependencies, path, ["status"], STATUS_TIMEOUT_MS);
      return code === 0 ? parseStatus(output) : null;
    },
    /** Resolves after success; otherwise rejects with a DeviceOwnerAuthError naming a safe category. */
    async authenticate(reason: string): Promise<DeviceOwnerAuthMethod> {
      const generation = cancellationGeneration;
      const path = await existingHelper();
      if (generation !== cancellationGeneration) throw new DeviceOwnerAuthError("cancelled");
      if (!path) throw new DeviceOwnerAuthError("unavailable");
      if (inFlight) throw new DeviceOwnerAuthError("failed");
      const { code, output } = await runHelper(dependencies, path, ["authenticate", reason], null, (child) => {
        inFlight = child;
      });
      if (generation !== cancellationGeneration) throw new DeviceOwnerAuthError("cancelled");
      if (code === 0) {
        try {
          const response = JSON.parse(output) as { method?: unknown };
          if (response?.method === "biometrics-or-companion") return response.method;
        } catch {
          // Older helpers returned a biometry status only. Exit zero still means success.
        }
        return "device-owner";
      }
      throw new DeviceOwnerAuthError((code !== null && RESULT_BY_EXIT_CODE[code]) || "failed");
    },
    /** Stops a prompt that no longer matters (macOS screen lock, quit). It then reports cancelled. */
    cancel(): void {
      cancellationGeneration += 1;
      inFlight?.kill("SIGTERM");
    },
  };
}
