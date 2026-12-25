// Processes around a portable sandbox environment (specs/portable-sandbox-environments.md,
// "Processes a command leaves behind"). Processes a run starts, including ones detached with
// `setsid` or a double fork, are found and ended by the run's containment anchor
// (./containment.ts). This module lists processes and finds processes that use the instance
// folder (a working folder or an open file inside it): those are reported, never killed (it may be
// the user's own shell), and an operation that needs the folder unchanged refuses while any remain.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";

const MAX_OUTPUT = 128 * 1024 * 1024;

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  zombie: boolean;
  /** Command line. */
  line: string;
}

export interface EnvironmentProcess {
  pid: number;
  command: string;
}

export interface TerminationReport {
  /** Processes of the run's sandbox that were stopped and killed after the command ended. */
  killed: number[];
  /** Processes of the run's sandbox still alive after the kill. */
  remaining: EnvironmentProcess[];
  /** Other processes whose working folder or an open file is inside the instance folder. */
  occupants: EnvironmentProcess[];
}

/** Processes that are still running or using the instance: an effect is not finished while any remain. */
export function lingering(report: TerminationReport): EnvironmentProcess[] {
  return [...report.remaining, ...report.occupants];
}

export function describeLingering(processes: readonly EnvironmentProcess[]): string {
  return processes.map((entry) => `${entry.pid} (${entry.command.slice(0, 80)})`).join(", ");
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolveRun, reject) => {
    execFile(file, args, { encoding: "utf8", maxBuffer: MAX_OUTPUT, timeout: 30_000 }, (error, stdout) => {
      // lsof exits 1 when some files could not be inspected; its output is still complete for the
      // rest. A tool that could not start, timed out or overflowed fails the caller (fail closed).
      const code = (error as { code?: unknown } | null)?.code;
      if (error && (typeof code !== "number" || (error as { killed?: boolean }).killed)) {
        reject(new Error(`${file} failed: ${error.message}`, { cause: error }));
      } else resolveRun(stdout);
    });
  });
}

export async function listProcesses(): Promise<ProcessRow[]> {
  const text = await run("/bin/ps", ["-ax", "-ww", "-o", "pid=,ppid=,pgid=,uid=,stat=,command="]);
  const rows: ProcessRow[] = [];
  for (const raw of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/u.exec(raw);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      uid: Number(match[4]),
      zombie: match[5]!.startsWith("Z"),
      line: match[6] ?? "",
    });
  }
  return rows;
}

/** This process and its ancestors: never signalled, never reported. */
export function ownLineage(rows: readonly ProcessRow[]): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const lineage = new Set<number>([process.pid]);
  let current = byPid.get(process.pid)?.ppid;
  while (current && current > 1 && !lineage.has(current)) {
    lineage.add(current);
    current = byPid.get(current)?.ppid;
  }
  return lineage;
}

/** Pids with a working folder or an open file at or below `root` (`lsof`, this user's processes). */
export async function processesUsing(root: string, uid: number | null): Promise<Set<number>> {
  const real = await realpath(root).catch(() => root);
  const prefixes = [...new Set([root, real])].map((path) => path.replace(/\/+$/u, ""));
  const args = ["-n", "-P", "-w", "-F", "pn"];
  if (uid !== null) args.push("-u", String(uid));
  const text = await run("/usr/sbin/lsof", args);
  const users = new Set<number>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid > 0) {
      const name = line.slice(1);
      if (prefixes.some((prefix) => name === prefix || name.startsWith(`${prefix}/`))) users.add(pid);
    }
  }
  return users;
}

/** Processes other than this one and its ancestors that use the instance folder. */
export async function instanceOccupants(instanceRoot: string, uid: number | null): Promise<EnvironmentProcess[]> {
  // Runs are qualified on macOS Seatbelt only; elsewhere there is nothing of ours to find.
  if (process.platform !== "darwin") return [];
  const rows = await listProcesses();
  const excluded = ownLineage(rows);
  const alive = new Map(rows.filter((row) => !row.zombie).map((row) => [row.pid, row]));
  const using = await processesUsing(instanceRoot, uid);
  return [...using]
    .filter((pid) => !excluded.has(pid) && alive.has(pid))
    .sort((a, b) => a - b)
    .map((pid) => ({ pid, command: alive.get(pid)!.line.slice(0, 200) }));
}

/**
 * Refuses (`… Nothing was <verb>.`) while another process uses the instance folder, or when that
 * cannot be checked.
 */
export async function requireInstanceUnused(input: { instanceRoot: string; uid: number | null; verb: string }): Promise<void> {
  const occupants = await instanceOccupants(input.instanceRoot, input.uid).catch((error: unknown) => {
    throw new Error(`Could not check for processes using this environment (${error instanceof Error ? error.message : String(error)}). Nothing was ${input.verb}.`, { cause: error });
  });
  if (occupants.length > 0) {
    throw new Error(`Other processes are using the instance folder: ${describeLingering(occupants)}. End them first. Nothing was ${input.verb}.`);
  }
}
