// Agent process monitor (specs/process-monitor.md, row 3190). Pure parsing and bookkeeping for the
// processes that tasks and terminals started: which task or terminal owns each, CPU and memory history.
// The service runs `ps`; nothing here touches the system. Environment text is read only to find
// `ORVLET_SESSION_ID` and is never returned.
import { maskSecretsForDisplay } from "./secret-display-mask.js";

export const PROCESS_HISTORY_LENGTH = 60;
export const PROCESS_COMMAND_MAX_CHARS = 240;

export interface PsRow {
  pid: number;
  ppid: number;
  cpuPercent: number;
  rssKb: number;
  /** `lstart` text: with the pid it identifies one process even after the pid is reused. */
  startedAt: string;
  command: string;
  /** The task id from `ORVLET_SESSION_ID` in the process environment, when present. */
  taskId?: string;
}

export interface MonitoredProcess {
  pid: number;
  ppid: number;
  cpuPercent: number;
  rssBytes: number;
  startedAt: string;
  command: string;
  owner: { kind: "task"; taskId: string } | { kind: "terminal"; terminalId: string };
  history: Array<{ cpuPercent: number; rssBytes: number }>;
}

const SESSION_ENV = /(?:^|\s)ORVLET_SESSION_ID=([A-Za-z0-9._:-]{1,128})(?=\s|$)/u;

/** Parses `ps -axwwE -o pid=,ppid=,pcpu=,rss=,lstart=,command=` (macOS: `-E` appends the environment). */
export function parsePsSnapshot(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]{8}\s+\d{4})\s+(.*)$/u.exec(line);
    if (!match) continue;
    const [, pid, ppid, cpu, rss, started, rest] = match;
    const env = SESSION_ENV.exec(rest!);
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      cpuPercent: Number(cpu),
      rssKb: Number(rss),
      startedAt: started!.replace(/\s+/gu, " "),
      command: rest!,
      ...(env ? { taskId: env[1]! } : {}),
    });
  }
  return rows;
}

/** The command as shown: the program and arguments before the environment, masked and shortened. */
export function displayCommand(row: PsRow): string {
  let command = row.command;
  const envStart = command.search(/\s[A-Z_][A-Z0-9_]*=/u);
  // The environment follows the arguments; keep a leading `NAME=value` out of an argument list's tail only.
  if (envStart > 0) command = command.slice(0, envStart);
  const masked = maskSecretsForDisplay(command.trim()).text;
  return masked.length > PROCESS_COMMAND_MAX_CHARS ? `${masked.slice(0, PROCESS_COMMAND_MAX_CHARS)}…` : masked;
}

/**
 * Processes owned by tasks (their environment carries a task id, or an ancestor's does) or by terminals
 * (descendants of a terminal's shell). The shell itself is not listed. `ownPid` is never listed.
 */
export function selectOwnedProcesses(
  rows: readonly PsRow[],
  terminals: ReadonlyArray<{ terminalId: string; shellPid: number }>,
  ownPid: number,
): Array<{ row: PsRow; owner: MonitoredProcess["owner"] }> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const shellOwner = new Map(terminals.map((terminal) => [terminal.shellPid, terminal.terminalId]));
  const owned: Array<{ row: PsRow; owner: MonitoredProcess["owner"] }> = [];
  for (const row of rows) {
    if (row.pid === ownPid || shellOwner.has(row.pid)) continue;
    let owner: MonitoredProcess["owner"] | undefined;
    if (row.taskId) owner = { kind: "task", taskId: row.taskId };
    for (let cursor = row, depth = 0; !owner && depth < 32; depth += 1) {
      const terminalId = shellOwner.get(cursor.ppid);
      if (terminalId) owner = { kind: "terminal", terminalId };
      const parent = byPid.get(cursor.ppid);
      if (!parent || parent.pid === cursor.pid) break;
      if (parent.taskId) owner = { kind: "task", taskId: parent.taskId };
      cursor = parent;
    }
    if (owner) owned.push({ row, owner });
  }
  return owned;
}

/** Keeps the last samples of each process, keyed by pid and start time so a reused pid starts fresh. */
export class ProcessHistory {
  private readonly samples = new Map<string, Array<{ cpuPercent: number; rssBytes: number }>>();

  record(rows: ReadonlyArray<{ pid: number; startedAt: string; cpuPercent: number; rssBytes: number }>): void {
    const live = new Set<string>();
    for (const row of rows) {
      const key = `${row.pid}|${row.startedAt}`;
      live.add(key);
      const list = this.samples.get(key) ?? [];
      list.push({ cpuPercent: row.cpuPercent, rssBytes: row.rssBytes });
      if (list.length > PROCESS_HISTORY_LENGTH) list.shift();
      this.samples.set(key, list);
    }
    for (const key of [...this.samples.keys()]) if (!live.has(key)) this.samples.delete(key);
  }

  get(pid: number, startedAt: string): Array<{ cpuPercent: number; rssBytes: number }> {
    return [...(this.samples.get(`${pid}|${startedAt}`) ?? [])];
  }
}

export function buildMonitoredProcesses(
  rows: readonly PsRow[],
  terminals: ReadonlyArray<{ terminalId: string; shellPid: number }>,
  ownPid: number,
  history: ProcessHistory,
): MonitoredProcess[] {
  const owned = selectOwnedProcesses(rows, terminals, ownPid).map(({ row, owner }) => ({
    pid: row.pid,
    ppid: row.ppid,
    cpuPercent: row.cpuPercent,
    rssBytes: row.rssKb * 1024,
    startedAt: row.startedAt,
    command: displayCommand(row),
    owner,
  }));
  history.record(owned);
  return owned.map((process) => ({ ...process, history: history.get(process.pid, process.startedAt) }));
}
