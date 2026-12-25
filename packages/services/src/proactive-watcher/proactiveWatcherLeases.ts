// Cross-process live-PID lease files for proactive watcher action dispatches and morning brief
// deliveries (specs/proactive-watcher.md, row 1757).
import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import type { ProactiveWatcherPendingAction } from "@orvlet/shared/proactive-watcher";

const ACTIVE_DISPATCH_TOKENS = new Map<string, string>();
const ACTIVE_BRIEF_TOKENS = new Map<string, string>();

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function createProactiveWatcherLeaseCoordinator(resolvedPath: string) {
  const dispatchKey = (actionId: string) => `${resolvedPath}\u0000${actionId}`;
  const dispatchLeasePath = (actionId: string) =>
    `${resolvedPath}.dispatch-${createHash("sha256").update(actionId).digest("hex").slice(0, 24)}.lease`;
  const briefLeasePath = `${resolvedPath}.brief.lease`;

  async function writeDispatchLease(actionId: string, ownerToken: string, startedAt: number): Promise<void> {
    await atomicWritePrivateTextFile(
      dispatchLeasePath(actionId),
      `${JSON.stringify({ pid: process.pid, token: ownerToken, actionId, startedAt })}\n`,
    );
    ACTIVE_DISPATCH_TOKENS.set(dispatchKey(actionId), ownerToken);
  }

  async function clearDispatchLease(actionId: string, ownerToken: string): Promise<void> {
    if (ACTIVE_DISPATCH_TOKENS.get(dispatchKey(actionId)) === ownerToken) {
      ACTIVE_DISPATCH_TOKENS.delete(dispatchKey(actionId));
    }
    try {
      const raw = JSON.parse(await readFile(dispatchLeasePath(actionId), "utf8")) as { pid?: number; token?: string };
      if (raw.pid === process.pid && raw.token === ownerToken) {
        await unlink(dispatchLeasePath(actionId)).catch(() => undefined);
      }
    } catch {
      // Lease already removed or never written.
    }
  }

  async function removeOrphanDispatchLease(actionId: string): Promise<void> {
    await unlink(dispatchLeasePath(actionId)).catch(() => undefined);
  }

  async function isEntryActivelyDispatching(entry: ProactiveWatcherPendingAction): Promise<boolean> {
    if (entry.dispatch?.state !== "in_flight") return false;
    const key = dispatchKey(entry.id);
    const { ownerPid, ownerToken } = entry.dispatch;
    if (ownerPid === process.pid) {
      return ownerToken ? ACTIVE_DISPATCH_TOKENS.get(key) === ownerToken : ACTIVE_DISPATCH_TOKENS.has(key);
    }
    if (ownerPid !== undefined) {
      if (!isPidAlive(ownerPid)) return false;
      try {
        const raw = JSON.parse(await readFile(dispatchLeasePath(entry.id), "utf8")) as { pid?: number; token?: string };
        return raw.pid === ownerPid && (!ownerToken || raw.token === ownerToken);
      } catch {
        return false;
      }
    }
    if (ACTIVE_DISPATCH_TOKENS.has(key)) return true;
    try {
      const raw = JSON.parse(await readFile(dispatchLeasePath(entry.id), "utf8")) as { pid?: number };
      return typeof raw.pid === "number" && raw.pid !== process.pid && isPidAlive(raw.pid);
    } catch {
      return false;
    }
  }

  /** Must be called inside `withFileLock`: claims the brief delivery lease if no live owner holds it. */
  async function claimBriefLeaseLocked(localDate: string, startedAt: number): Promise<string | null> {
    if (ACTIVE_BRIEF_TOKENS.has(resolvedPath)) return null;
    try {
      const raw = JSON.parse(await readFile(briefLeasePath, "utf8")) as {
        pid?: number;
        token?: string;
      };
      if (typeof raw.pid === "number") {
        if (raw.pid === process.pid && raw.token && ACTIVE_BRIEF_TOKENS.get(resolvedPath) === raw.token) {
          return null;
        }
        if (raw.pid !== process.pid && isPidAlive(raw.pid)) {
          return null;
        }
      }
    } catch {
      // Missing or unreadable lease file: proceed to claim under the state file lock.
    }
    const token = randomUUID();
    await atomicWritePrivateTextFile(
      briefLeasePath,
      `${JSON.stringify({ pid: process.pid, token, localDate, startedAt })}\n`,
    );
    ACTIVE_BRIEF_TOKENS.set(resolvedPath, token);
    return token;
  }

  async function releaseBriefLease(token: string): Promise<void> {
    if (ACTIVE_BRIEF_TOKENS.get(resolvedPath) === token) {
      ACTIVE_BRIEF_TOKENS.delete(resolvedPath);
    }
    try {
      const raw = JSON.parse(await readFile(briefLeasePath, "utf8")) as { pid?: number; token?: string };
      if (raw.pid === process.pid && raw.token === token) {
        await unlink(briefLeasePath).catch(() => undefined);
      }
    } catch {
      // Already removed.
    }
  }

  async function hasActiveBriefLease(): Promise<boolean> {
    if (ACTIVE_BRIEF_TOKENS.has(resolvedPath)) return true;
    try {
      const raw = JSON.parse(await readFile(briefLeasePath, "utf8")) as {
        pid?: number;
        token?: string;
      };
      if (typeof raw.pid !== "number") return false;
      if (raw.pid === process.pid) {
        return Boolean(raw.token && ACTIVE_BRIEF_TOKENS.get(resolvedPath) === raw.token);
      }
      return isPidAlive(raw.pid);
    } catch {
      return false;
    }
  }

  return {
    dispatchKey,
    writeDispatchLease,
    clearDispatchLease,
    removeOrphanDispatchLease,
    isEntryActivelyDispatching,
    claimBriefLeaseLocked,
    releaseBriefLease,
    hasActiveBriefLease,
  };
}
