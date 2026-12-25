import { readFile } from "node:fs/promises";
import type { rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { uptime } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkspaceHookTrustRecord } from "@orvlet/contracts";
import { parsePsStartTimeUtc, psStartTimeEnv } from "@orvlet/shared/process-start";

const PROC_CLOCK_TICKS_PER_SECOND = 100;
const execFileAsync = promisify(execFile);

/**
 * Query the start time of the current process instance for the given pid (wall-clock milliseconds); return null when unknown.
 * Used to distinguish stale cases: "the original owner instance is still alive" vs. "the pid has been reused by an unrelated process".
 * (A bare pid only identifies a process table entry and is not unique over time.)
 * - linux: /proc/<pid>/stat field 22 (ticks since boot)
 * - darwin: ps -o lstart= under the fixed environment from @orvlet/shared/process-start
 * - failure/unsupported → null; conservatively treated as the original owner still alive (not reclaimed)
 */
export async function probeWorkspaceHookProcessStartTime(
  pid: number,
  currentProcessStartTimeMs: () => number,
): Promise<number | null> {
  if (pid === process.pid) return currentProcessStartTimeMs();
  try {
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return null;
      // ')' afterward token[0] is state (field 3); starttime It is field 22 → token[19].
      const tokens = stat.slice(close + 2).split(" ");
      const ticks = Number(tokens[19]);
      if (!Number.isFinite(ticks)) return null;
      const bootMs = Date.now() - uptime() * 1_000;
      return Math.round(bootMs + (ticks * 1_000) / PROC_CLOCK_TICKS_PER_SECOND);
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { env: psStartTimeEnv() });
      return parsePsStartTimeUtc(stdout);
    }
    return null;
  } catch {
    return null;
  }
}

export async function renameWithRetry(
  renameFile: typeof rename,
  tempPath: string,
  filePath: string,
  retryDelaysMs: readonly number[],
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFile(tempPath, filePath);
      return;
    } catch (error) {
      const delayMs = retryDelaysMs[attempt];
      if (delayMs === undefined || !isRetryableRenameError(error)) throw error;
      // Windows Killing soft/The indexers may occupy the target file for a short time, one time rename It will be finished
      // fsync of Trust mutation Failure report: only a limited-out trial of known short-term occupation errors.
      await sleep(delayMs);
    }
  }
}

function isRetryableRenameError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

export async function readUserConfig(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return {};
    throw new Error(`Unable to read trusted user config for Workspace Hook Trust store: ${path}`, {
      cause: error,
    });
  }
}

export function resolveTrustedUserPath(path: string, home: string): string {
  if (path.startsWith("~/")) return join(home, path.slice(2));
  if (isAbsolute(path)) return resolve(path);
  // The safety reasons: user config The relative storage.dir Connect the user directory, not to follow workspace cwd to move.
  return resolve(home, path);
}

export function trustKey(record: { workspaceIdentity: string; hookDeclarationDigest: string }): string {
  return `${record.workspaceIdentity}\u0000${record.hookDeclarationDigest}`;
}

export function recordTimestamp(record: WorkspaceHookTrustRecord): number {
  return Date.parse(record.lastUsedAt ?? record.grantedAt);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
