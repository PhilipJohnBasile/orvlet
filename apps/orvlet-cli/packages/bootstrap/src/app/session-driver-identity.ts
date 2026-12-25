// Process identity for session driver leases (specs/terminal-handoff-after-quit.md, "Process
// identity"): a process id plus that process's start time, so a reused process id never counts as
// the process the lease recorded. Start times come from /proc on Linux and `ps -o lstart=` elsewhere.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { SessionDriverLease } from "@orvlet/shared/terminal-handoff";
import { psStartTimeEnv } from "@orvlet/shared/process-start";

const run = promisify(execFile);
const PS_TIMEOUT_MS = 2_000;

export interface LeaseProcessCheck {
  isAlive: (pid: number) => boolean;
  /** The process's start time as an opaque string, or null when it cannot be read now. */
  processStart: (pid: number) => Promise<string | null>;
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot), after the command name. */
function procStartTicks(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(" ");
  return fields[19] ?? null;
}

export async function readProcessStart(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (platform === "linux") {
      const ticks = procStartTicks(await readFile(`/proc/${pid}/stat`, "utf8"));
      return ticks ? `proc:${ticks}` : null;
    }
    // A fixed locale and time zone: the same process must always read back the same start time,
    // whatever the caller's TZ or LC_* (a writer and a checker may run with different ones).
    const { stdout } = await run("ps", ["-o", "lstart=", "-p", String(pid)], {
      timeout: PS_TIMEOUT_MS,
      env: psStartTimeEnv(),
    });
    const value = stdout.trim().replace(/\s+/gu, " ");
    return value ? `ps:${value}` : null;
  } catch {
    return null;
  }
}

/**
 * Whether the recorded process still runs: its id is alive and, when a start time was recorded and
 * can be read now, the current start time is the recorded one.
 */
export async function recordedProcessRuns(
  pid: number,
  recordedStart: string | undefined,
  check: LeaseProcessCheck,
): Promise<boolean> {
  if (!check.isAlive(pid)) return false;
  if (recordedStart === undefined) return true;
  const current = await check.processStart(pid);
  return current === null || current === recordedStart;
}

/** Whether a lease still binds its task (the claimant, else the bound owner or the grantor). */
export async function isLeaseLive(lease: SessionDriverLease, check: LeaseProcessCheck): Promise<boolean> {
  if (lease.claimedByPid !== undefined) return recordedProcessRuns(lease.claimedByPid, lease.claimedByStart, check);
  if (lease.ownerPid !== undefined && (await recordedProcessRuns(lease.ownerPid, lease.ownerStart, check))) return true;
  return recordedProcessRuns(lease.grantedByPid, lease.grantedByStart, check);
}

/** The recorded process that drives the task under this lease, with its start time. */
export function leaseDriver(lease: SessionDriverLease): { pid: number; start: string | undefined } | null {
  if (lease.claimedByPid !== undefined) return { pid: lease.claimedByPid, start: lease.claimedByStart };
  if (lease.ownerPid !== undefined) return { pid: lease.ownerPid, start: lease.ownerStart };
  return null;
}
