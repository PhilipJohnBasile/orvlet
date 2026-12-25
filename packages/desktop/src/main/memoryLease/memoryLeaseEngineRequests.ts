// The engine bridge's lease answers (specs/unified-memory-lease-broker.md, "Host path"): a Host's
// `memoryLease` request, and the interactive lease Settings → Local models → Load takes first.
import type { MemoryLeaseHostResult } from "@orvlet/shared/memory-lease-broker";

export interface MemoryLeaseHostPort {
  acquireForHost(request: unknown): Promise<MemoryLeaseHostResult>;
}

/** Fail-open: without a broker the request runs unprotected under the engine's own governor. */
export function answerMemoryLease(broker: MemoryLeaseHostPort | undefined, request: unknown): Promise<MemoryLeaseHostResult> {
  return broker ? broker.acquireForHost(request) : Promise.resolve({ outcome: "unprotected", reason: "The memory lease broker is not running." });
}

/** A user-started load: throws the plain refusal when it could not get memory (the bridge answers it). */
export async function requireLoadLease(broker: MemoryLeaseHostPort | undefined, model: string): Promise<void> {
  const lease = await broker?.acquireForHost({ engine: { kind: "orvlet-engine" }, model, priority: "interactive" });
  if (lease?.outcome === "refused") throw new Error(`Not enough memory to load this model now. ${lease.reason ?? ""}`.trim());
}
