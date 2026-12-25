// Session driver lease (specs/terminal-handoff.md): the file that says a task is driven from the
// terminal. Every runtime reads it before loading a task or executing a v4 command for it; only a
// process that presents the lease's token may claim it. The token is never logged.
import { randomBytes } from "node:crypto";
import { acquireFileLock } from "@orvlet/shared/node";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLeaseLive, readProcessStart, recordedProcessRuns, type LeaseProcessCheck } from "./session-driver-identity.js";
import {
  SESSION_DRIVEN_FROM_TERMINAL_MESSAGE,
  SESSION_DRIVEN_FROM_TERMINAL_REASON,
  sessionDriverLeaseSchema,
  type SessionDriverLease,
} from "@orvlet/shared/terminal-handoff";

const LEASE_FOLDER = "session-drivers";
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u;

export class SessionDrivenElsewhereError extends Error {
  readonly reasonCode = SESSION_DRIVEN_FROM_TERMINAL_REASON;
  constructor(message = SESSION_DRIVEN_FROM_TERMINAL_MESSAGE) {
    super(message);
    this.name = "SessionDrivenElsewhereError";
  }
}

export interface SessionDriverLeaseOptions {
  /** Folder that holds the session database; leases live in its `session-drivers` subfolder. */
  storeDirectory: string;
  isAlive?: (pid: number) => boolean;
  /** Process start time (session-driver-identity.ts); tests may replace it. */
  processStart?: (pid: number) => Promise<string | null>;
  now?: () => number;
  pid?: number;
}

function processCheck(options: SessionDriverLeaseOptions): LeaseProcessCheck {
  return { isAlive: options.isAlive ?? isProcessAlive, processStart: options.processStart ?? readProcessStart };
}

/** `{ [key]: start }` when the start time can be read, else nothing (older behavior). */
async function startField<K extends string>(options: SessionDriverLeaseOptions, key: K, pid: number): Promise<Partial<Record<K, string>>> {
  const start = await processCheck(options).processStart(pid);
  return start ? ({ [key]: start } as Record<K, string>) : {};
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sessionDriverLeaseDirectory(dbPath: string): string {
  return join(dirname(dbPath), LEASE_FOLDER);
}

function leasePath(options: SessionDriverLeaseOptions, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("The task id is not valid.");
  return join(options.storeDirectory, LEASE_FOLDER, `${sessionId}.json`);
}

const LEASE_LOCK_RETRY_MS = [5, 10, 20, 40, 80, 120] as const;
const LEASE_LOCK_OWNERLESS_GRACE_MS = 2_000;
const LEASE_LOCK_MAX_WAIT_MS = 5_000;
const LEASE_LOCK_MAX_HOLD_MS = 30_000;

/**
 * Runs one lease change under the lease's file lock (specs/terminal-handoff-after-quit.md), so a
 * runtime's bind and a terminal program's claim cannot overwrite each other's fields. The body
 * must re-read the lease itself.
 */
async function withLeaseLock<T>(options: SessionDriverLeaseOptions, sessionId: string, body: () => Promise<T>): Promise<T> {
  const path = leasePath(options, sessionId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // A lease change takes milliseconds: an older lock owner is a crashed holder even if its pid was reused.
  const release = await acquireFileLock(path, LEASE_LOCK_RETRY_MS, LEASE_LOCK_OWNERLESS_GRACE_MS, LEASE_LOCK_MAX_WAIT_MS, {
    maxHoldMs: LEASE_LOCK_MAX_HOLD_MS,
  });
  try {
    return await body();
  } finally {
    await release();
  }
}

export async function readSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
): Promise<SessionDriverLease | null> {
  let text: string;
  try {
    text = await readFile(leasePath(options, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed = sessionDriverLeaseSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The live lease of a task, or null (a stale or unreadable file counts as no lease). */
export async function readLiveSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
): Promise<SessionDriverLease | null> {
  const lease = await readSessionDriverLease(options, sessionId);
  if (!lease) return null;
  return (await isLeaseLive(lease, processCheck(options))) ? lease : null;
}

async function writeLeaseFile(path: string, lease: SessionDriverLease, exclusive: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (exclusive) {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(lease));
    } finally {
      await handle.close();
    }
    return;
  }
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(lease));
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

/**
 * Grants the terminal a lease. Fails when a live lease exists; replaces a stale one. The exclusive
 * create makes two concurrent grants impossible.
 */
export async function grantSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
): Promise<SessionDriverLease> {
  return withLeaseLock(options, sessionId, () => grantUnlocked(options, sessionId));
}

async function grantUnlocked(options: SessionDriverLeaseOptions, sessionId: string): Promise<SessionDriverLease> {
  const path = leasePath(options, sessionId);
  const existing = await readSessionDriverLease(options, sessionId);
  if (existing && (await isLeaseLive(existing, processCheck(options)))) {
    throw new Error("This task is already open in a terminal.");
  }
  if (existing) await rm(path, { force: true });
  const lease: SessionDriverLease = {
    version: 1,
    sessionId,
    driver: "terminal",
    token: randomBytes(32).toString("base64url"),
    grantedAt: (options.now ?? Date.now)(),
    grantedByPid: options.pid ?? process.pid,
    ...(await startField(options, "grantedByStart", options.pid ?? process.pid)),
  };
  try {
    await writeLeaseFile(path, lease, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("This task is already open in a terminal.");
    throw error;
  }
  return lease;
}

/**
 * Binds a granted lease to its handoff and the terminal program's process (token-checked), so the
 * lease stays live while that process runs even when the grantor exits before the program claims it.
 * Returns false when the lease is gone or holds another token.
 */
export async function bindSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
  token: string,
  binding: { handoffId: string; ownerPid: number },
): Promise<boolean> {
  return withLeaseLock(options, sessionId, async () => {
    const lease = await readSessionDriverLease(options, sessionId);
    if (!lease || lease.token !== token) return false;
    if (lease.handoffId !== undefined && lease.handoffId !== binding.handoffId) return false;
    await writeLeaseFile(
      leasePath(options, sessionId),
      { ...lease, handoffId: binding.handoffId, ownerPid: binding.ownerPid, ...(await startField(options, "ownerStart", binding.ownerPid)) },
      false,
    );
    return true;
  });
}

/**
 * Removes a lease without its token, only when it names exactly this handoff and owner process and
 * nothing that drives it is still running (a later Host taking back a detached handoff,
 * specs/terminal-handoff-after-quit.md).
 */
export async function removeRecoveredSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
  binding: { handoffId: string; ownerPid: number },
): Promise<"released" | "stale" | "stillRunning"> {
  const check = processCheck(options);
  return withLeaseLock(options, sessionId, async () => {
    const lease = await readSessionDriverLease(options, sessionId);
    if (!lease || lease.handoffId !== binding.handoffId || lease.ownerPid !== binding.ownerPid) return "stale";
    if (
      (await recordedProcessRuns(binding.ownerPid, lease.ownerStart, check)) ||
      (lease.claimedByPid !== undefined && (await recordedProcessRuns(lease.claimedByPid, lease.claimedByStart, check)))
    ) {
      return "stillRunning";
    }
    return (await removeUnlocked(options, sessionId, lease.token)) ? "released" : "stale";
  });
}

/** Removes the lease when it still holds `token`; returns whether it did. */
export async function removeSessionDriverLease(
  options: SessionDriverLeaseOptions,
  sessionId: string,
  token: string,
): Promise<boolean> {
  return withLeaseLock(options, sessionId, () => removeUnlocked(options, sessionId, token));
}

async function removeUnlocked(options: SessionDriverLeaseOptions, sessionId: string, token: string): Promise<boolean> {
  const lease = await readSessionDriverLease(options, sessionId);
  if (!lease || lease.token !== token) return false;
  await rm(leasePath(options, sessionId), { force: true });
  return true;
}

export type SessionDriverClaim = { release(): Promise<void> } | null;

/**
 * Called before a runtime loads an existing task. Without a live lease nothing happens. With one,
 * the load is refused unless `token` matches and the lease is unclaimed or claimed by a dead
 * process; then this process claims it and gets a release for when the task is closed.
 */
export async function claimSessionDriverLeaseForLoad(
  options: SessionDriverLeaseOptions,
  sessionId: string,
  token: string | undefined,
): Promise<SessionDriverClaim> {
  const check = processCheck(options);
  const pid = options.pid ?? process.pid;
  // Unlocked first look: without a lease, nothing to claim and no lock folder to create.
  if (!(await readSessionDriverLease(options, sessionId))) return null;
  const lease = await withLeaseLock(options, sessionId, async () => {
    const current = await readSessionDriverLease(options, sessionId);
    if (!current) return null;
    if (!token || current.token !== token) {
      if (await isLeaseLive(current, check)) throw new SessionDrivenElsewhereError();
      return null;
    }
    if (
      current.claimedByPid !== undefined &&
      current.claimedByPid !== pid &&
      (await recordedProcessRuns(current.claimedByPid, current.claimedByStart, check))
    ) {
      throw new SessionDrivenElsewhereError("This task is already open in another terminal.");
    }
    await writeLeaseFile(
      leasePath(options, sessionId),
      { ...current, claimedAt: (options.now ?? Date.now)(), claimedByPid: pid, ...(await startField(options, "claimedByStart", pid)) },
      false,
    );
    return current;
  });
  if (!lease) return null;
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await removeSessionDriverLease(options, sessionId, lease.token).catch(() => false);
    },
  };
}

/** Throws `SessionDrivenElsewhereError` while the terminal drives the task. */
export async function assertSessionNotDrivenElsewhere(
  options: SessionDriverLeaseOptions,
  sessionId: string,
): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  if (await readLiveSessionDriverLease(options, sessionId)) throw new SessionDrivenElsewhereError();
}
