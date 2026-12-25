// Measurement for the unified-memory lease broker (specs/unified-memory-lease-broker.md,
// "Drain and measured release"). Every reading is an asynchronous, bounded child process run only
// while the broker needs a sample; nothing here blocks Main or runs in the background on its own.
//
// - Physical footprint: `top -l 1 -stats pid,mem,command -U <user>`. On macOS top's MEM column is
//   the process's phys_footprint (proc_pid_rusage ri_phys_footprint), as Activity Monitor's Memory
//   column. It covers only the current user's processes.
// - Identity: `ps -axo pid=,ppid=,uid=,lstart=,comm=` (PID plus start time).
// - System available memory: `vm_stat` free + inactive + speculative pages.
// - The process behind an enrolled endpoint: `lsof -nP -iTCP:<port> -sTCP:LISTEN -t`.
import { execFile } from "node:child_process";
import os from "node:os";

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BUFFER = 8 * 1024 * 1024;

export interface ProbeProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  /** `ps -o lstart` text, for example "Tue Oct 20 08:47:43 2026". */
  readonly startTime: string;
  readonly command: string;
}

export interface ProbeFootprint {
  readonly bytes: number;
  readonly name: string;
}

export interface ProbeSystemMemory {
  readonly availableBytes: number;
  readonly totalBytes: number;
}

/** The broker's only view of processes and memory; tests pass a fake. */
export interface MemoryLeaseProbe {
  processTable(): Promise<readonly ProbeProcessRow[]>;
  /** phys_footprint of every process of this user, by PID. */
  footprints(): Promise<ReadonlyMap<number, ProbeFootprint>>;
  systemMemory(): Promise<ProbeSystemMemory>;
  listeningPid(port: number): Promise<number | undefined>;
  /** This user's id: unleased-holder reports cover only same-user processes. */
  readonly uid: number;
}

type Exec = (file: string, args: readonly string[]) => Promise<string>;

const defaultExec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER }, (error, stdout) => {
      // lsof exits 1 when nothing listens; its (empty) output is still the answer.
      if (error && !(file.endsWith("lsof") && typeof stdout === "string")) reject(error);
      else resolve(stdout);
    });
  });

/** "5149M", "19M+", "24G", "512K", "120B" → bytes; undefined for anything else. */
export function parseTopMemory(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([BKMGT])[+-]?$/u.exec(text.trim());
  if (!match) return undefined;
  const scale = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[match[2] as "B" | "K" | "M" | "G" | "T"];
  return Math.round(Number(match[1]) * scale);
}

export function parseTopFootprints(stdout: string): Map<number, ProbeFootprint> {
  const result = new Map<number, ProbeFootprint>();
  let inTable = false;
  for (const line of stdout.split("\n")) {
    if (!inTable) {
      if (/^PID\s+MEM\s+COMMAND/u.test(line.trim())) inTable = true;
      continue;
    }
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const bytes = parseTopMemory(match[2]!);
    if (bytes === undefined) continue;
    result.set(Number(match[1]), { bytes, name: match[3]!.trim() });
  }
  return result;
}

const LSTART = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u;

export function parsePsTable(stdout: string): ProbeProcessRow[] {
  const rows: ProbeProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = LSTART.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      startTime: match[4]!.replace(/\s+/gu, " "),
      command: match[5]!.trim(),
    });
  }
  return rows;
}

export function parseVmStat(stdout: string, totalBytes: number): ProbeSystemMemory {
  const pageSize = Number(/page size of (\d+) bytes/u.exec(stdout)?.[1] ?? 16_384);
  const pages = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, "mu").exec(stdout);
    return match ? Number(match[1]) : 0;
  };
  const available = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * pageSize;
  return { availableBytes: available, totalBytes };
}

export function createMemoryLeaseProbe(options: { exec?: Exec; user?: string; uid?: number } = {}): MemoryLeaseProbe {
  const exec = options.exec ?? defaultExec;
  const info = os.userInfo();
  const user = options.user ?? info.username;
  const uid = options.uid ?? info.uid;
  return {
    uid,
    async processTable() {
      return parsePsTable(await exec("/bin/ps", ["-axo", "pid=,ppid=,uid=,lstart=,comm="]));
    },
    async footprints() {
      return parseTopFootprints(await exec("/usr/bin/top", ["-l", "1", "-stats", "pid,mem,command", "-U", user]));
    },
    async systemMemory() {
      return parseVmStat(await exec("/usr/bin/vm_stat", []), os.totalmem());
    },
    async listeningPid(port) {
      const out = await exec("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).catch(() => "");
      const pid = Number(out.split("\n").map((line) => line.trim()).find(Boolean));
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    },
  };
}

/** A process and every descendant in a process table. */
export function processTree(rows: readonly ProbeProcessRow[], rootPid: number): ProbeProcessRow[] {
  const byParent = new Map<number, ProbeProcessRow[]>();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const root = rows.find((row) => row.pid === rootPid);
  if (!root) return [];
  const result: ProbeProcessRow[] = [root];
  for (let index = 0; index < result.length; index += 1) {
    for (const child of byParent.get(result[index]!.pid) ?? []) {
      if (child.pid !== child.ppid) result.push(child);
    }
  }
  return result;
}
