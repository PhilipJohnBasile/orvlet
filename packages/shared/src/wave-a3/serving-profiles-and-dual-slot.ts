export function isCount(value: number, min = 0): boolean {
  return Number.isSafeInteger(value) && value >= min;
}

const kernels = [
  "exact", "speculative", "quantized", "fused", "approximate", "nax-tf32",
  "qmv-wide", "fused-masked-verify",
] as const;
type Kernel = typeof kernels[number];

export function servingProfile(input: {
  profile?: "strict" | "fast";
  allowNondeterminism?: boolean;
  kernels?: readonly Kernel[];
} = {}) {
  const { profile = "strict", allowNondeterminism, kernels: requested = ["exact"] } = input;
  if (profile !== "strict" && profile !== "fast") throw new Error("Unknown serving profile");
  if (profile === "fast" && allowNondeterminism !== true) {
    throw new Error("Fast serving requires explicit nondeterminism consent");
  }
  if (requested.length === 0 || requested.some((kernel) => !kernels.includes(kernel))) {
    throw new Error("Invalid serving kernel list");
  }
  if (profile === "strict" && requested.some((kernel) => kernel !== "exact")) {
    throw new Error("Strict serving requires exact kernels");
  }
  return {
    profile,
    kernels: kernels.filter((kernel) => requested.includes(kernel)),
    provenance: profile === "strict" ? "strict-bit-exact-policy" : "fast-nondeterministic-opt-in",
  } as const;
}

interface SlotBudget {
  weightsBytes: number;
  kvBytes: number;
  wiredLimitBytes: number;
}

type Slot = "primary" | "fimSidecar";

export function planDualSlot(input: {
  primary: SlotBudget;
  fimSidecar: SlotBudget;
  unifiedBytes: number;
  osReserveBytes: number;
  recommendedWorkingSetBytes: number;
  metalBytes: number;
  prefillChunk: number;
}) {
  const { primary, fimSidecar, unifiedBytes, osReserveBytes, recommendedWorkingSetBytes,
    metalBytes, prefillChunk } = input;
  if (![unifiedBytes, osReserveBytes, recommendedWorkingSetBytes, metalBytes].every((n) => isCount(n))
      || !isCount(prefillChunk, 1) || prefillChunk > 512) {
    throw new Error("Invalid dual-slot budget or cooperative prefill chunk");
  }
  const primaryBytes = slotBytes(primary);
  const fimBytes = slotBytes(fimSidecar);
  const totalBytes = primaryBytes + fimBytes + metalBytes;
  const limitBytes = Math.min(
    unifiedBytes - osReserveBytes,
    Number(BigInt(recommendedWorkingSetBytes) * 4n / 5n),
  );
  if (!isCount(totalBytes) || totalBytes > limitBytes) {
    throw new Error("Combined slots exceed available wired headroom");
  }
  return { primaryBytes, fimBytes, totalBytes, limitBytes, prefillChunk, pinned: "fimSidecar" } as const;
}

function slotBytes({ weightsBytes, kvBytes, wiredLimitBytes }: SlotBudget): number {
  const bytes = weightsBytes + kvBytes;
  if (!isCount(weightsBytes, 1) || !isCount(kvBytes) || !isCount(wiredLimitBytes)
      || !isCount(bytes) || bytes > wiredLimitBytes) {
    throw new Error("Slot exceeds its wired limit or has invalid accounting");
  }
  return bytes;
}

interface DecodeLease {
  readonly slot: Slot;
  readonly request: symbol;
}

export class DualSlotScheduler {
  readonly budget: ReturnType<typeof planDualSlot>;
  #running: DecodeLease | undefined;
  #pending: DecodeLease[] = [];
  #primaryResident = true;

  constructor(input: Parameters<typeof planDualSlot>[0]) {
    this.budget = Object.freeze(planDualSlot(input));
  }

  enqueue(slot: Slot): DecodeLease {
    if (slot !== "fimSidecar" && (slot !== "primary" || !this.#primaryResident)) {
      throw new Error("Decode slot is unavailable");
    }
    const lease = Object.freeze({ slot, request: Symbol(slot) });
    this.#pending.push(lease);
    return lease;
  }

  dispatch(): DecodeLease | undefined {
    if (this.#running) return undefined;
    const interactive = this.#pending.findIndex((lease) => lease.slot === "fimSidecar");
    [this.#running] = this.#pending.splice(Math.max(0, interactive), 1);
    return this.#running;
  }

  cooperativeBoundary(lease: DecodeLease): boolean {
    this.#assertCurrent(lease);
    if (lease.slot !== "primary" || !this.#pending.some((job) => job.slot === "fimSidecar")) {
      return false;
    }
    this.#running = undefined;
    this.#pending.unshift(Object.freeze({ ...lease }));
    return true;
  }

  complete(lease: DecodeLease) {
    this.#assertCurrent(lease);
    this.#running = undefined;
  }

  evict(slot: Slot) {
    if (slot === "fimSidecar") throw new Error("The FIM sidecar is pinned");
    if (slot !== "primary") throw new Error("Unknown decode slot");
    if (this.#running?.slot === slot || this.#pending.some((job) => job.slot === slot)) {
      throw new Error("The primary slot has outstanding work");
    }
    this.#primaryResident = false;
  }

  #assertCurrent(lease: DecodeLease) {
    if (!this.#running || lease !== this.#running) throw new Error("Stale decode lease");
  }
}
