// The members of a kept agent's process group, found by group and start time
// (specs/external-agents.md, "Keep external agents running after quit"). Used by the keeper when the
// agent has exited and by End all for an orphan keeper: a reused group can only start after the
// agent exited, so members are bounded by the agent's start and exit times.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parsePsStartTimeUtc, psStartTimeEnv } from "../process-start.js";

const execFileAsync = promisify(execFile);

export interface ProcessEntry {
  pid: number;
  pgid: number;
  startMs: number;
}

/** Every process with its group and start time (`ps` lstart, second resolution). */
async function listProcesses(): Promise<ProcessEntry[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,pgid=,lstart="], { env: psStartTimeEnv() });
    const entries: ProcessEntry[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line);
      if (!match) continue;
      const startMs = parsePsStartTimeUtc(match[3]!);
      if (startMs !== null) entries.push({ pid: Number(match[1]), pgid: Number(match[2]), startMs });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * The surviving members of the agent's process group once the agent itself is gone: processes in
 * group `agentPid` that started between the agent's start and its exit (to the second resolution of
 * `ps`); a reused group can only start after the exit. When a process with the agent's PID is alive
 * again (a reused PID leading a reused group), nothing is returned.
 */
export async function survivingAgentGroupMembers(
  agentPid: number,
  agentStartedAtMs: number,
  agentExitedAtMs: number,
  list: () => Promise<ProcessEntry[]> = listProcesses,
): Promise<number[]> {
  const entries = await list();
  if (entries.some((entry) => entry.pid === agentPid)) return [];
  const earliest = Math.floor(agentStartedAtMs / 1000) * 1000 - 1000;
  const latest = Math.floor(agentExitedAtMs / 1000) * 1000;
  return entries
    .filter(
      (entry) => entry.pgid === agentPid && entry.pid !== process.pid && entry.startMs >= earliest && entry.startMs <= latest,
    )
    .map((entry) => entry.pid);
}


/** Test seam: the process listing used for group membership. */
export const listProcessesForTest = listProcesses;
