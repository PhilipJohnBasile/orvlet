// The broker's decision rules, pure (specs/unified-memory-lease-broker.md, "Leases and
// priorities"): given the current leases, one waiting request and a memory sample, decide whether
// to grant, which holders to drain, or why the request waits. No I/O and no clock reads.
import {
  formatMemoryLeaseBytes,
  memoryLeasePriorityRank,
  type MemoryLeasePriority,
  type MemoryLeaseSizeSource,
  type MemoryLeaseState,
} from "@orvlet/shared/memory-lease-broker";

export interface PolicyLease {
  readonly id: string;
  readonly engineId: string;
  readonly engineLabel: string;
  readonly model: string;
  readonly priority: MemoryLeasePriority;
  readonly sizeBytes: number;
  readonly sizeSource: MemoryLeaseSizeSource;
  readonly state: MemoryLeaseState;
  readonly grantedAt: number;
  readonly lastUsedAt: number;
  readonly busy: boolean;
  /** Granted, but its model has not been seen resident yet: its size is still reserved. */
  readonly pendingLoad: boolean;
  readonly engineRank: number;
  readonly label?: string;
  readonly reason?: string;
}

export interface PolicyRequest {
  readonly engineId: string;
  readonly engineLabel: string;
  readonly model: string;
  readonly priority: MemoryLeasePriority;
  readonly sizeBytes: number;
  readonly engineRank: number;
  /** The Orvlet Engine replaces its loaded model on a new load; other engines may keep both. */
  readonly replacesOwnModel: boolean;
}

export interface PolicyInput {
  readonly now: number;
  readonly leases: readonly PolicyLease[];
  readonly request: PolicyRequest;
  readonly availableBytes: number;
  readonly headroomBytes: number;
  readonly pingPongWindowMs: number;
  readonly unleasedBytes: number;
  readonly settling: boolean;
}

export type PolicyDecision =
  | { readonly kind: "grant"; readonly contested: boolean; readonly reason?: string; readonly replaces?: string }
  | { readonly kind: "drain"; readonly leaseIds: readonly string[]; readonly reason: string }
  | { readonly kind: "wait"; readonly reason: string };

/** An idle holder ranks 0, below every request; a busy one keeps its priority's rank. */
export function effectiveRank(lease: PolicyLease): number {
  return lease.busy || lease.priority === "hold" ? memoryLeasePriorityRank(lease.priority) : 0;
}

function holderName(lease: PolicyLease): string {
  return lease.priority === "hold" ? `the Hold "${lease.label ?? lease.engineLabel}"` : `${lease.engineLabel} (${lease.model})`;
}

/** Whether the request may drain this holder, or why not. */
export function drainVerdict(lease: PolicyLease, input: PolicyInput): { readonly drainable: true } | { readonly drainable: false; readonly reason: string } {
  const { request } = input;
  if (lease.priority === "hold") return { drainable: false, reason: `Memory is held by ${holderName(lease)} until it is released or times out.` };
  const holderRank = effectiveRank(lease);
  const requestRank = memoryLeasePriorityRank(request.priority);
  if (holderRank > requestRank) {
    return { drainable: false, reason: `Waiting for ${holderName(lease)}, which is busy with ${lease.priority} work.` };
  }
  if (lease.busy && holderRank === requestRank && input.now - lease.grantedAt < input.pingPongWindowMs) {
    // Anti-ping-pong: inside the window a busy holder keeps the memory unless the user ranked the
    // requesting engine first.
    if (request.engineRank >= lease.engineRank) {
      const seconds = Math.ceil((input.pingPongWindowMs - (input.now - lease.grantedAt)) / 1000);
      return { drainable: false, reason: `${holderName(lease)} keeps the memory for ${seconds} s more so the engines do not take turns back and forth.` };
    }
  }
  return { drainable: true };
}

export function decide(input: PolicyInput): PolicyDecision {
  const { request, leases } = input;
  if (input.settling) return { kind: "wait", reason: "Orvlet restarted; waiting for engines that held memory to re-attach." };
  const stuck = leases.find((lease) => lease.state === "stuck");
  if (stuck) return { kind: "wait", reason: `${holderName(stuck)} did not free its memory: ${stuck.reason ?? "release was not measured"}.` };
  const releasing = leases.find((lease) => lease.state === "draining" || lease.state === "releasing");
  if (releasing) return { kind: "wait", reason: `Waiting for ${holderName(releasing)} to finish releasing its memory.` };

  const own = leases.find((lease) => lease.engineId === request.engineId && lease.priority !== "hold");
  // The engine's own lease: its memory is replaced (Orvlet Engine) or kept beside the new model.
  const replacing = own !== undefined && request.replacesOwnModel;
  // Reserved: a Hold keeps its size free for the user's own work, and a granted lease whose model
  // has not loaded yet keeps its size for that load.
  const reserved = leases
    .filter((lease) => (lease.priority === "hold" || lease.pendingLoad) && !(replacing && lease.id === own.id))
    .reduce((sum, lease) => sum + lease.sizeBytes, 0);
  const available = input.availableBytes - reserved + (replacing && !own.pendingLoad ? own.sizeBytes : 0);
  const need = request.sizeBytes + input.headroomBytes;
  const contested = input.unleasedBytes > 0;
  const replaces = own ? { replaces: own.id } : {};
  if (available >= need) return { kind: "grant", contested, ...replaces };

  const others = leases.filter((lease) => lease.id !== own?.id && lease.state === "active");
  const drainable: PolicyLease[] = [];
  const blockers: string[] = [];
  for (const lease of others) {
    const verdict = drainVerdict(lease, input);
    if (verdict.drainable) drainable.push(lease);
    else blockers.push(verdict.reason);
  }
  drainable.sort((a, b) => effectiveRank(a) - effectiveRank(b) || a.lastUsedAt - b.lastUsedAt);
  const chosen: string[] = [];
  let freed = 0;
  for (const lease of drainable) {
    if (available + freed >= need) break;
    chosen.push(lease.id);
    // A resident lease frees its memory; a pending-load lease frees its reservation.
    freed += lease.sizeBytes;
  }
  if (chosen.length > 0 && available + freed >= need) {
    const names = drainable.filter((lease) => chosen.includes(lease.id)).map(holderName).join(", ");
    return { kind: "drain", leaseIds: chosen, reason: `Draining ${names} to make room.` };
  }
  if (blockers.length > 0) return { kind: "wait", reason: blockers[0]! };
  const shortfall = `needs ${formatMemoryLeaseBytes(request.sizeBytes)} plus ${formatMemoryLeaseBytes(input.headroomBytes)} headroom; ${formatMemoryLeaseBytes(Math.max(0, available))} is available`;
  const unleased = contested ? ` (${formatMemoryLeaseBytes(input.unleasedBytes)} is held without a lease)` : "";
  if (request.priority === "foreground") {
    // Nothing the broker controls is in the way: the Orvlet Engine's own governor still decides.
    return { kind: "grant", contested: true, reason: `Granted over budget: ${shortfall}${unleased}; nothing can be drained.`, ...replaces };
  }
  return { kind: "wait", reason: `Not enough memory: ${shortfall}${unleased}.` };
}
