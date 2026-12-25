// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Foreground process of a terminal (specs/terminal-close-confirmation.md): whether the shell has a foreground
// child, and its name. Uses `ps` with argument arrays: the foreground process group of the shell's terminal
// (`tpgid`) differs from the shell's own process group exactly when a child is running in the foreground.
import { execFile } from "node:child_process";

export interface ForegroundProcessInfo {
  /** A foreground child (not the idle shell) is running. */
  busy: boolean;
  /** Name of that child (the program, not its arguments); null when idle or unknown. */
  name: string | null;
}

export type ProcessTableReader = (args: string[]) => Promise<string>;

const defaultReader: ProcessTableReader = (args) =>
  new Promise((resolve) => {
    execFile("/bin/ps", args, { timeout: 3_000 }, (error, stdout) => resolve(error ? "" : stdout));
  });

/** Pure: interprets `ps -o pgid=,tpgid= -p <shell>` and `ps -o comm= -g <tpgid>` output. */
export function interpretForeground(shellTable: string, groupTable: string): ForegroundProcessInfo {
  const [pgid, tpgid] = shellTable.trim().split(/\s+/u).map((value) => Number.parseInt(value, 10));
  if (pgid === undefined || tpgid === undefined || !Number.isInteger(pgid) || !Number.isInteger(tpgid) || tpgid <= 0 || tpgid === pgid) return { busy: false, name: null };
  const first = groupTable.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "";
  const name = first.split("/").at(-1)?.trim() || null;
  return { busy: true, name };
}

/** Reads the foreground state of the terminal whose shell has process id `shellPid`. */
export async function readForegroundProcess(shellPid: number, read: ProcessTableReader = defaultReader): Promise<ForegroundProcessInfo> {
  if (!Number.isInteger(shellPid) || shellPid <= 0) return { busy: false, name: null };
  const shell = await read(["-o", "pgid=,tpgid=", "-p", String(shellPid)]);
  const [, tpgid] = shell.trim().split(/\s+/u).map((value) => Number.parseInt(value, 10));
  if (tpgid === undefined || !Number.isInteger(tpgid) || tpgid <= 0) return { busy: false, name: null };
  const group = await read(["-o", "comm=", "-g", String(tpgid)]);
  return interpretForeground(shell, group);
}

export interface ProcessMetadata {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly sess: string;
  readonly tpgid: number;
  readonly tty: string;
  readonly lstart: string;
}

export interface TerminateLocalPtyOptions {
  /** Skip teardown when the PTY has already exited/been reaped. */
  alreadyExited?: boolean;
  /** Override Orvlet's own PID (defaults to `process.pid`; primarily for deterministic tests). */
  ownPid?: number;
  /** Override Orvlet's own PGID when not present in a mocked process table. */
  ownPgid?: number;
  /** Maximum grace window before escalating survivors to `SIGKILL` (defaults to 300 ms). */
  graceMs?: number;
  /** Early-exit polling interval during the grace window (defaults to 30 ms). */
  pollIntervalMs?: number;
  /** Whether to `unref()` the grace polling timer (defaults to `true`; pass `false` during shutdown). */
  unrefTimer?: boolean;
  /** Injectable signal sender for deterministic tests (defaults to `process.kill`). */
  signal?: (targetPid: number, sig: NodeJS.Signals | 0) => void;
}

const PROCESS_TABLE_ARGS = ["-A", "-o", "pid=,ppid=,pgid=,sess=,tpgid=,tty=,lstart="];
const PROCESS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/u;

const defaultSignal = (targetPid: number, sig: NodeJS.Signals | 0): void => {
  process.kill(targetPid, sig);
};

async function safeRead(read: ProcessTableReader, args: string[]): Promise<string> {
  try {
    const out = await read(args);
    return typeof out === "string" ? out : "";
  } catch {
    return "";
  }
}

function safeSignal(
  targetPid: number,
  sig: NodeJS.Signals,
  signalFn: (targetPid: number, sig: NodeJS.Signals | 0) => void = defaultSignal,
): void {
  if (!Number.isInteger(targetPid) || targetPid === 0 || targetPid === 1 || targetPid === -1) return;
  try {
    signalFn(targetPid, sig);
  } catch {
    // Already exited or inaccessible.
  }
}

function isProcessAlive(
  pid: number,
  signalFn: (targetPid: number, sig: NodeJS.Signals | 0) => void = defaultSignal,
): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    signalFn(pid, 0);
    return true;
  } catch {
    // Both ESRCH (exited) and EPERM (inaccessible / recycled PID owned by another user) must not
    // be treated as a confirmed live child owned by this process.
    return false;
  }
}

function isRealTty(tty: string | undefined): boolean {
  if (!tty) return false;
  const trimmed = tty.trim();
  return trimmed.length > 0 && trimmed !== "?" && trimmed !== "??" && trimmed !== "-";
}

/** Pure: parses `ps -A -o pid=,ppid=,pgid=,sess=,tpgid=,tty=,lstart=` into per-PID metadata. */
export function parseProcessMetadataTable(table: string): Map<number, ProcessMetadata> {
  const byPid = new Map<number, ProcessMetadata>();
  for (const line of table.split(/\r?\n/u)) {
    const match = PROCESS_LINE_RE.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const pgid = Number.parseInt(match[3]!, 10);
    const sess = match[4]!;
    const sid = /^\d+$/u.test(sess) ? Number.parseInt(sess, 10) : 0;
    const tpgid = Number.parseInt(match[5]!, 10);
    const tty = match[6]!;
    const lstart = match[7]!.trim();
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !Number.isInteger(pgid) || !lstart) {
      continue;
    }
    byPid.set(pid, { pid, ppid, pgid, sid, sess, tpgid, tty, lstart });
  }
  return byPid;
}

/** Pure: cycle-guarded descendant traversal from `rootPid`. */
export function listDescendantPidsFromTable(
  rootPid: number,
  table: ReadonlyMap<number, Pick<ProcessMetadata, "pid" | "ppid">>,
): number[] {
  const children = new Map<number, number[]>();
  for (const row of table.values()) {
    if (row.pid <= 1 || row.pid === row.ppid) continue;
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  const visited = new Set<number>([rootPid]);
  const result: number[] = [];
  const stack: number[] = [];
  for (const child of children.get(rootPid) ?? []) {
    if (!visited.has(child)) {
      visited.add(child);
      stack.push(child);
    }
  }
  while (stack.length > 0) {
    const pid = stack.pop()!;
    result.push(pid);
    for (const child of children.get(pid) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        stack.push(child);
      }
    }
  }
  return result;
}

/** Cycle-guarded ancestor set for `pid` so self/ancestors are never targeted as descendants. */
function ancestorPids(pid: number, table: ReadonlyMap<number, Pick<ProcessMetadata, "pid" | "ppid">>): Set<number> {
  const ancestors = new Set<number>([pid]);
  let current = table.get(pid);
  while (current && current.ppid > 1 && !ancestors.has(current.ppid)) {
    ancestors.add(current.ppid);
    current = table.get(current.ppid);
  }
  return ancestors;
}

function belongsToShellSession(candidate: ProcessMetadata, shell: ProcessMetadata): boolean {
  if (shell.sid > 0 && candidate.sid > 0) {
    if (candidate.sid !== shell.sid) return false;
    if (isRealTty(shell.tty) && isRealTty(candidate.tty) && candidate.tty !== shell.tty) return false;
    return true;
  }
  return isRealTty(shell.tty) && candidate.tty === shell.tty;
}

function sameProcessIdentity(before: ProcessMetadata, after: ProcessMetadata | undefined): boolean {
  return (
    after !== undefined &&
    after.pid === before.pid &&
    after.lstart === before.lstart &&
    after.sess === before.sess &&
    after.tty === before.tty
  );
}

const LOCAL_PTY_KILL_GRACE_MS = 300;
const LOCAL_PTY_POLL_INTERVAL_MS = 30;

/**
 * Terminates a direct local PTY shell along with its verified foreground process group and
 * descendants on POSIX platforms without risking process-group self-kill or PID/PGID-reuse kills.
 */
export async function terminateLocalPtyProcessTree(
  pty: { pid?: number; kill(signal?: string): void },
  read: ProcessTableReader = defaultReader,
  options: TerminateLocalPtyOptions = {},
): Promise<void> {
  if (options.alreadyExited) return;
  const ownPid = options.ownPid ?? process.pid;
  const signalFn = options.signal ?? defaultSignal;
  const shellPid = pty.pid;

  if (shellPid === ownPid || (Number.isInteger(shellPid) && shellPid! <= 1)) {
    return;
  }
  if (process.platform === "win32" || !Number.isInteger(shellPid) || !shellPid) {
    try {
      pty.kill();
    } catch {
      // Already exited.
    }
    return;
  }

  const initialTable = parseProcessMetadataTable(await safeRead(read, PROCESS_TABLE_ARGS));
  const ownMeta = initialTable.get(ownPid);
  const ownPgid = options.ownPgid ?? ownMeta?.pgid;
  const ownTty = ownMeta?.tty;
  const shellMeta = initialTable.get(shellPid);

  // If `ps` returned a populated table and the shell PID is absent, the PTY has already exited/reaped.
  if (initialTable.size > 0 && !shellMeta) {
    return;
  }

  // If `ps` failed or produced no usable metadata, only attempt graceful PTY SIGHUP without sending
  // unverified negative-PGID or PID-reuse-prone SIGKILL signals.
  if (!shellMeta) {
    if (isProcessAlive(shellPid, signalFn)) {
      try {
        pty.kill("SIGHUP");
      } catch {
        // Already exited.
      }
    }
    return;
  }

  const protectedPids = ancestorPids(ownPid, initialTable);
  if (protectedPids.has(shellPid)) {
    return;
  }

  const sharesOwnTty = isRealTty(ownTty) && isRealTty(shellMeta.tty) && shellMeta.tty === ownTty;
  const sharesOwnSid = shellMeta.sid > 0 && (ownMeta?.sid ?? 0) > 0 && shellMeta.sid === ownMeta!.sid;
  const shellIsGroupLeader = shellMeta.pgid === shellPid && shellMeta.pgid > 1;
  const shellIsSessionLeader = shellMeta.sid === 0 || shellMeta.sid === shellPid;
  const canSignalShellGroup =
    shellIsGroupLeader &&
    (shellIsSessionLeader || !sharesOwnSid) &&
    ownPgid !== undefined &&
    shellMeta.pgid !== ownPgid &&
    !sharesOwnTty;

  let fgGroup: number | null = null;
  let fgMembers: ProcessMetadata[] = [];
  if (
    canSignalShellGroup &&
    Number.isInteger(shellMeta.tpgid) &&
    shellMeta.tpgid > 1 &&
    shellMeta.tpgid !== shellMeta.pgid &&
    shellMeta.tpgid !== ownPgid &&
    !protectedPids.has(shellMeta.tpgid)
  ) {
    const members = [...initialTable.values()].filter((row) => row.pgid === shellMeta.tpgid);
    const validGroup =
      members.length > 0 &&
      members.every(
        (member) =>
          member.pid > 1 &&
          !protectedPids.has(member.pid) &&
          member.pgid !== ownPgid &&
          belongsToShellSession(member, shellMeta),
      );
    if (validGroup) {
      fgGroup = shellMeta.tpgid;
      fgMembers = members;
    }
  }

  const descendants = listDescendantPidsFromTable(shellPid, initialTable).filter(
    (pid) => pid > 1 && !protectedPids.has(pid),
  );

  // Capture per-PID identity (`lstart`, `sess`, `pgid`, `tty`) BEFORE sending SIGHUP.
  const captured = new Map<number, ProcessMetadata>();
  captured.set(shellMeta.pid, shellMeta);
  for (const pid of descendants) {
    const meta = initialTable.get(pid);
    if (meta) captured.set(pid, meta);
  }
  for (const member of fgMembers) {
    captured.set(member.pid, member);
  }

  try {
    pty.kill("SIGHUP");
  } catch {
    // Already exited.
  }
  if (fgGroup !== null) safeSignal(-fgGroup, "SIGHUP", signalFn);
  if (canSignalShellGroup) safeSignal(-shellPid, "SIGHUP", signalFn);
  else safeSignal(shellPid, "SIGHUP", signalFn);
  for (const pid of descendants) safeSignal(pid, "SIGHUP", signalFn);

  const graceMs = Math.max(0, options.graceMs ?? LOCAL_PTY_KILL_GRACE_MS);
  const pollIntervalMs = Math.max(5, Math.min(options.pollIntervalMs ?? LOCAL_PTY_POLL_INTERVAL_MS, graceMs || LOCAL_PTY_POLL_INTERVAL_MS));
  const deadline = Date.now() + graceMs;
  const anyAlive = (): boolean => {
    for (const pid of captured.keys()) {
      if (isProcessAlive(pid, signalFn)) return true;
    }
    return false;
  };

  while (anyAlive()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollIntervalMs, remaining));
      if (options.unrefTimer !== false) timer.unref?.();
    });
  }

  if (!anyAlive()) return;

  // Re-read process metadata before escalating to SIGKILL so recycled PIDs/PGIDs are never signalled.
  const freshTable = parseProcessMetadataTable(await safeRead(read, PROCESS_TABLE_ARGS));
  const freshOwnPgid = options.ownPgid ?? freshTable.get(ownPid)?.pgid ?? ownPgid;
  const surviving: ProcessMetadata[] = [];
  for (const before of captured.values()) {
    const after = freshTable.get(before.pid);
    if (sameProcessIdentity(before, after)) {
      surviving.push(before);
    }
  }
  if (surviving.length === 0) return;

  const canSafelyKillGroup = (pgid: number): boolean => {
    if (!Number.isInteger(pgid) || pgid <= 1 || pgid === freshOwnPgid || protectedPids.has(pgid)) return false;
    const currentMembers = [...freshTable.values()].filter((row) => row.pgid === pgid);
    if (currentMembers.length === 0) return false;
    const hasVerifiedSurvivor = surviving.some((before) => freshTable.get(before.pid)?.pgid === pgid);
    if (!hasVerifiedSurvivor) return false;
    return currentMembers.every((member) => {
      if (member.pid <= 1 || protectedPids.has(member.pid)) return false;
      const before = captured.get(member.pid);
      if (before) return sameProcessIdentity(before, member) && member.pgid === before.pgid;
      return belongsToShellSession(member, shellMeta);
    });
  };

  if (fgGroup !== null && canSafelyKillGroup(fgGroup)) {
    safeSignal(-fgGroup, "SIGKILL", signalFn);
  }
  if (canSignalShellGroup && sameProcessIdentity(shellMeta, freshTable.get(shellPid)) && freshTable.get(shellPid)?.pgid === shellPid && canSafelyKillGroup(shellPid)) {
    safeSignal(-shellPid, "SIGKILL", signalFn);
  }
  for (const before of surviving) {
    if (before.pid > 1 && !protectedPids.has(before.pid) && isProcessAlive(before.pid, signalFn)) {
      safeSignal(before.pid, "SIGKILL", signalFn);
    }
  }
}
