// Lock files of `orvlet routines` (specs/remote-scheduled-routines.md, "Locks"): published whole
// with link(), holding `{ pid, startedAt, nonce }`. A holder is live only when that process exists
// and started when the lock says, so a reused process id does not keep a dead lock. A dead lock is
// removed only by the holder of `<lock>.takeover`, and a lock moved by mistake goes back with
// link(), which never replaces a newer lock.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const START_TOLERANCE_MS = 3_000;
/** An empty lock (left by an older version that wrote after creating) younger than this may still be written. */
export const EMPTY_LOCK_GRACE_MS = 5_000;
const ATTEMPTS = 4;

interface LockHolder {
  pid: number;
  startedAt: number;
}

/** This process's start time in milliseconds since the epoch. */
export function processStartTime(): number {
  return Math.round(Date.now() - process.uptime() * 1_000);
}

/** `[[dd-]hh:]mm:ss` from `ps -o etime=` in milliseconds. */
export function parseElapsed(text: string): number | undefined {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/u.exec(text);
  if (!match) return undefined;
  const [, days, hours, minutes, seconds] = match;
  return (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1_000;
}

function elapsedOf(pid: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }, (error, stdout) => {
      resolve(error ? undefined : parseElapsed(stdout));
    });
  });
}

async function holderIsLive(holder: LockHolder): Promise<boolean> {
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const elapsed = await elapsedOf(holder.pid);
  if (elapsed === undefined) return false;
  // etime has one-second resolution.
  return Math.abs(Date.now() - elapsed - holder.startedAt) <= START_TOLERANCE_MS;
}

function parseHolder(text: string): LockHolder | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockHolder>;
    if (Number.isInteger(value.pid) && Number.isFinite(value.startedAt)) return value as LockHolder;
  } catch {
    // An old plain-pid lock or garbage: not a live holder.
  }
  return undefined;
}

async function readHolder(path: string): Promise<LockHolder | undefined> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  return text === undefined ? undefined : parseHolder(text);
}

/** Whether the lock content `seen` (read from `path`) belongs to no live process. */
async function isDead(path: string, seen: string): Promise<boolean> {
  if (seen === "") {
    const modified = await stat(path).then((facts) => facts.mtimeMs).catch(() => undefined);
    return modified !== undefined && Date.now() - modified > EMPTY_LOCK_GRACE_MS;
  }
  const holder = parseHolder(seen);
  return !(holder && (await holderIsLive(holder)));
}

/** Creates `path` holding `content` only when it does not exist; the file never appears partly written. */
async function publish(path: string, content: string): Promise<boolean> {
  const temp = `${path}.new-${randomBytes(6).toString("hex")}`;
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * Puts a lock that was moved to `aside` back at `path` unless a newer one is there (link never
 * replaces), then removes `aside`. Returns whether it went back.
 */
export async function putBack(aside: string, path: string): Promise<boolean> {
  try {
    await link(aside, path);
    return true;
  } catch {
    return false;
  } finally {
    await rm(aside, { force: true });
  }
}

/** Removes `path` if it still holds `seen`: moved away first, checked, and put back if it changed. */
async function removeIfUnchanged(path: string, seen: string): Promise<void> {
  const aside = `${path}.stale-${randomBytes(4).toString("hex")}`;
  try {
    await rename(path, aside);
  } catch {
    return; // Already gone.
  }
  if ((await readFile(aside, "utf8").catch(() => undefined)) === seen) await rm(aside, { force: true });
  else await putBack(aside, path);
}

/**
 * Removes the dead lock whose content is `seen`, under `<path>.takeover`. Returns false when another
 * process is taking it over.
 */
async function takeOver(path: string, seen: string, mine: string): Promise<boolean> {
  const mutex = `${path}.takeover`;
  if (!(await publish(mutex, mine))) {
    const other = await readFile(mutex, "utf8").catch(() => undefined);
    if (other === undefined) return true; // Finished meanwhile: try again.
    if (!(await isDead(mutex, other))) return false;
    await removeIfUnchanged(mutex, other); // A taker that died while taking over.
    return true;
  }
  try {
    // Nobody else removes the lock while this process holds the mutex, and a lock is only created
    // where none exists, so what is there now is either `seen` or a lock made after it was removed.
    if ((await readFile(path, "utf8").catch(() => undefined)) === seen) await removeIfUnchanged(path, seen);
    return true;
  } finally {
    if ((await readFile(mutex, "utf8").catch(() => undefined)) === mine) await rm(mutex, { force: true });
  }
}

/**
 * Takes the lock for this process. Returns a release function, or undefined when a live process
 * holds it (or is taking a dead one over).
 */
export async function acquireLock(path: string): Promise<(() => Promise<void>) | undefined> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // The nonce tells apart two locks of the same process.
  const mine = JSON.stringify({ pid: process.pid, startedAt: processStartTime(), nonce: randomBytes(6).toString("hex") });
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (await publish(path, mine)) {
      return async () => {
        // Release only our own lock.
        if ((await readFile(path, "utf8").catch(() => "")) === mine) await rm(path, { force: true });
      };
    }
    const seen = await readFile(path, "utf8").catch(() => undefined);
    if (seen === undefined) continue; // Released meanwhile: try again.
    if (!(await isDead(path, seen))) return undefined;
    if (!(await takeOver(path, seen, mine))) return undefined;
  }
  return undefined;
}

/** Whether a live process holds the lock (without taking it). */
export async function lockHeld(path: string): Promise<boolean> {
  const holder = await readHolder(path);
  return holder !== undefined && (await holderIsLive(holder));
}
