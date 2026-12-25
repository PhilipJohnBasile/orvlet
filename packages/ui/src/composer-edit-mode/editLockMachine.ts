// Authoritative queue item editLock state machine: tracks acquire/confirm/release transitions,
// detects orphaned locks after reload, retries failed releases, and guarantees unmount cleanup.
import { uuidv7 } from "@orvlet/shared";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import type { QueueItemEditLock, QueueItemWithEditLock } from "./contract.js";

export type QueueEditLockState =
  | "unlocked"
  | "acquiring"
  | "locked_local"
  | "locked_remote"
  | "releasing";

export interface DerivedQueueEditLock {
  state: QueueEditLockState;
  owner: "none" | "self" | "other";
  locked: boolean;
  canEdit: boolean;
  canRelease: boolean;
  editorId?: string;
}

export function deriveQueueItemLockState(input: {
  lock: QueueItemEditLock | null;
  localEditorId: string;
  pendingAction?: "acquiring" | "releasing" | null;
}): DerivedQueueEditLock {
  const { lock, localEditorId, pendingAction = null } = input;
  if (pendingAction === "releasing") {
    return {
      state: "releasing",
      owner: lock?.editorId === localEditorId ? "self" : lock ? "other" : "none",
      locked: true,
      canEdit: false,
      canRelease: false,
      ...(lock?.editorId ? { editorId: lock.editorId } : {}),
    };
  }
  if (pendingAction === "acquiring") {
    return {
      state: "acquiring",
      owner: "self",
      locked: true,
      canEdit: false,
      canRelease: false,
      editorId: localEditorId,
    };
  }
  if (!lock) {
    return {
      state: "unlocked",
      owner: "none",
      locked: false,
      canEdit: true,
      canRelease: false,
    };
  }
  if (lock.editorId === localEditorId) {
    return {
      state: "locked_local",
      owner: "self",
      locked: true,
      canEdit: false,
      canRelease: true,
      editorId: lock.editorId,
    };
  }
  return {
    state: "locked_remote",
    owner: "other",
    locked: true,
    canEdit: false,
    canRelease: false,
    editorId: lock.editorId,
  };
}

export type QueueEditLockCommandDispatcher = (
  type: "lockQueueItemEdit" | "releaseQueueItemEdit",
  payload: Record<string, unknown>,
  sessionId: string,
) => Promise<CommandAck>;

/**
 * Coordinates authoritative queue editLock lifecycles for one editor instance:
 * - Prevents duplicate concurrent acquire calls.
 * - Tracks locally held locks so unmount/refresh cleanly releases every held lock.
 * - Self-heals orphaned locks belonging to this editorId when no active edit session matches,
 *   retrying on transient release failure rather than abandoning the frozen queue head.
 */
export class QueueEditLockCoordinator {
  private readonly acquiring = new Set<string>();
  private readonly releasing = new Set<string>();
  private readonly leases = new Map<string, { editorId: string; leaseId: string; leaseProof: string }>();
  private readonly heldBySession = new Map<string, Set<string>>();
  private readonly orphanReleaseAttempted = new Set<string>();

  constructor(private readonly dispatch: QueueEditLockCommandDispatcher) {}

  isAcquiring(queueItemId: string): boolean {
    return this.acquiring.has(queueItemId);
  }

  isReleasing(queueItemId: string): boolean {
    return this.releasing.has(queueItemId);
  }

  listHeld(sessionId: string): string[] {
    return [...(this.heldBySession.get(sessionId) ?? [])];
  }

  async acquire(params: {
    sessionId: string;
    queueItemId: string;
    editorId: string;
  }): Promise<{ ok: true; ack: CommandAck; leaseId: string; leaseProof: string } | { ok: false; reason: "reserved" | "locked" | "busy" | "generic"; ack?: CommandAck }> {
    const { sessionId, queueItemId, editorId } = params;
    if (this.acquiring.has(queueItemId) || this.releasing.has(queueItemId)) {
      return { ok: false, reason: "busy" };
    }
    this.acquiring.add(queueItemId);
    try {
      const leaseId = uuidv7();
      const leaseProof = crypto.randomUUID();
      rememberProof(leaseId, leaseProof);
      const ack = await this.dispatch("lockQueueItemEdit", { queueItemId, editorId, leaseId, leaseProof }, sessionId);
      if (ack.status === "accepted" || ack.status === "duplicate") {
        let held = this.heldBySession.get(sessionId);
        if (!held) {
          held = new Set();
          this.heldBySession.set(sessionId, held);
        }
        held.add(queueItemId);
        this.leases.set(orphanKey(sessionId, queueItemId), { editorId, leaseId, leaseProof });
        return { ok: true, ack, leaseId, leaseProof };
      }
      rememberProof(leaseId, null);
      const reason =
        ack.reasonCode === "guard.queueItemReserved"
          ? "reserved"
          : ack.reasonCode === "guard.queueItemEditLocked"
            ? "locked"
            : "generic";
      return { ok: false, reason, ack };
    } catch {
      return { ok: false, reason: "generic" };
    } finally {
      this.acquiring.delete(queueItemId);
    }
  }

  /** Marks a lock released by an atomic editQueueItem submission without sending a redundant release command. */
  markReleasedByCommit(sessionId: string, queueItemId: string): void {
    const lease = this.leases.get(orphanKey(sessionId, queueItemId));
    if (lease) rememberProof(lease.leaseId, null);
    this.leases.delete(orphanKey(sessionId, queueItemId));
    const held = this.heldBySession.get(sessionId);
    if (!held) return;
    held.delete(queueItemId);
    if (held.size === 0) this.heldBySession.delete(sessionId);
  }

  async release(sessionId: string, queueItemId: string, orphan?: QueueItemEditLock): Promise<boolean> {
    const held = this.leases.get(orphanKey(sessionId, queueItemId));
    const owner = orphan ?? held;
    if (!owner?.leaseId || this.releasing.has(queueItemId)) return false;
    const leaseProof = held?.leaseId === owner.leaseId ? held.leaseProof : reloadProof(owner.leaseId);
    if (!leaseProof) return false;
    this.releasing.add(queueItemId);
    try {
      const ack = await this.dispatch("releaseQueueItemEdit", { queueItemId, editorId: owner.editorId, leaseId: owner.leaseId, leaseProof }, sessionId);
      const settled = ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate";
      if (settled) rememberProof(owner.leaseId, null);
      if (settled && this.leases.get(orphanKey(sessionId, queueItemId))?.leaseId === owner.leaseId) {
        this.markReleasedByCommit(sessionId, queueItemId);
      }
      return settled;
    } catch {
      return false;
    } finally {
      this.releasing.delete(queueItemId);
    }
  }

  /** Releases orphaned locks owned by this editorId that have no matching active edit session. */
  async healOrphanLocks(params: {
    sessionId: string;
    editorId: string;
    items: readonly QueueItemWithEditLock[];
    activeEditQueueItemId?: string | null;
  }): Promise<string[]> {
    const { sessionId, editorId, items, activeEditQueueItemId } = params;
    const releasedIds: string[] = [];
    for (const item of items) {
      if (item.editLock?.editorId !== editorId) continue;
      if (this.acquiring.has(item.queueItemId)) continue;
      if (activeEditQueueItemId === item.queueItemId) continue;
      const key = orphanKey(sessionId, item.queueItemId) + "\0" + item.editLock.leaseId;
      if (this.orphanReleaseAttempted.has(key)) continue;
      this.orphanReleaseAttempted.add(key);
      const ok = await this.release(sessionId, item.queueItemId, item.editLock);
      if (ok) {
        releasedIds.push(item.queueItemId);
      } else {
        // Clear marker on failure so the next projection refresh can retry instead of leaving the queue frozen.
        this.orphanReleaseAttempted.delete(key);
      }
    }
    return releasedIds;
  }

  /** Releases every lock currently held by this editor across one or all sessions (e.g. unmount). */
  async releaseAll(sessionId?: string): Promise<void> {
    const targets: Array<[string, string]> = [];
    if (sessionId !== undefined) {
      for (const queueItemId of this.listHeld(sessionId)) {
        targets.push([sessionId, queueItemId]);
      }
    } else {
      for (const [sid, ids] of this.heldBySession) {
        for (const queueItemId of ids) targets.push([sid, queueItemId]);
      }
    }
    await Promise.all(targets.map(([sid, qid]) => this.release(sid, qid)));
  }
}

function orphanKey(sessionId: string, queueItemId: string): string {
  return `${sessionId}\0${queueItemId}`;
}

// Only the random nonce goes into tab storage. No prompt, workspace or session data is stored.
function rememberProof(leaseId: string, proof: string | null) {
  try {
    const key = "orvlet-queue-edit:" + leaseId;
    if (proof) window.sessionStorage.setItem(key, proof);
    else window.sessionStorage.removeItem(key);
  } catch {
    // With storage disabled the live coordinator can release, and abandoned leases expire.
  }
}

function reloadProof(leaseId: string) {
  try {
    return window.sessionStorage.getItem("orvlet-queue-edit:" + leaseId);
  } catch {
    return null;
  }
}
