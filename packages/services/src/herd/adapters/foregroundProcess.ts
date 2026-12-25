// The foreground program of a terminal (specs/herd.md, "Status"): the process group that owns the
// terminal (`tpgid`) and its command name. Linux reads /proc; other platforms ask `ps`. Asynchronous,
// and null whenever it cannot be known.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Fields of /proc/<pid>/stat after the parenthesized command name (which may contain spaces). */
export function parseProcStatTpgid(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  // After ")": state ppid pgrp session tty_nr tpgid ...
  const fields = stat.slice(close + 2).split(" ");
  const tpgid = Number(fields[5]);
  return Number.isSafeInteger(tpgid) && tpgid > 0 ? tpgid : null;
}

async function linuxForeground(pid: number): Promise<string | null> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  const tpgid = stat ? parseProcStatTpgid(stat) : null;
  if (!tpgid) return null;
  const comm = await readFile(`/proc/${tpgid}/comm`, "utf8").catch(() => null);
  return comm?.trim() || null;
}

async function psForeground(pid: number): Promise<string | null> {
  try {
    const { stdout: tpgidOut } = await run("ps", ["-o", "tpgid=", "-p", String(pid)], { timeout: 2_000 });
    const tpgid = Number(tpgidOut.trim());
    if (!Number.isSafeInteger(tpgid) || tpgid <= 0) return null;
    const { stdout } = await run("ps", ["-o", "comm=", "-p", String(tpgid)], { timeout: 2_000 });
    return stdout.trim().split("/").pop() || null;
  } catch {
    return null;
  }
}

export function foregroundCommand(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(null);
  return platform === "linux" ? linuxForeground(pid) : psForeground(pid);
}
