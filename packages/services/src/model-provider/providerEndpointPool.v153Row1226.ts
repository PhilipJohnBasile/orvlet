import { randomUUID } from "node:crypto";
import { isLocalNetworkHost } from "@orvlet/provider";

export const PROVIDER_ENDPOINT_HEALTH_COOLDOWN_MS = 15_000;
export const PROVIDER_ENDPOINT_HEALTH_COOLDOWN_MAX_MS = 86_400_000;

export interface ProviderEndpointCandidate {
  readonly endpointId: string;
  readonly baseUrl: string;
  readonly modelIds: readonly string[];
  readonly configuredOrder: number;
}

export interface ProviderEndpointLease {
  readonly endpointId: string;
  readonly baseUrl: string;
  readonly leaseId: string;
  readonly requestId: string;
}

export type ProviderEndpointOutcome =
  | "success"
  | "transient-failure"
  | "rate-limited"
  | "authentication-failure"
  | "cancelled"
  /** The upstream failed after the stream had delivered content; the turn is not replayed elsewhere. */
  | "partial-stream-failure";

/** Health-based admission of one endpoint (specs/ollama-endpoint-pools.md, "Circuit and canary"). */
export type ProviderEndpointCircuit = "closed" | "open" | "half-open";

/** An explicitly selected pool member that receives a bounded share of new requests. */
export interface ProviderEndpointCanaryConfig {
  readonly endpointId: string;
  /** Share of new requests, 1–50. */
  readonly percent: number;
}

export interface ProviderEndpointCanaryStatus {
  readonly endpointId: string;
  /** The exact backend the canary requests went to. */
  readonly baseUrl: string;
  readonly percent: number;
  readonly admitted: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly partialStreamFailures: number;
  readonly cancelled: number;
  readonly circuit: ProviderEndpointCircuit;
  /** A failure opened the canary's circuit; the user reviews and rolls back (nothing is changed here). */
  readonly rollbackRecommended: boolean;
}

export interface ProviderEndpointStatus {
  readonly endpointId: string;
  readonly inFlight: number;
  readonly healthy: boolean;
  readonly circuit: ProviderEndpointCircuit;
  /** Epoch milliseconds; set while the endpoint is in a cooldown. */
  readonly unavailableUntil?: number;
}

interface ActiveLease extends ProviderEndpointLease {
  readonly poolId: string;
  readonly selectionKey: string;
  /** Who holds the lease (one agent process); its leases are released when it goes away. */
  readonly ownerKey: string;
  /** The single half-open trial of its endpoint. */
  readonly trial: boolean;
  /** Admitted as the pool's canary: the canary selection it was counted under. */
  readonly canary?: string;
}

interface EndpointHealth {
  unavailableUntil: number;
  /** Consecutive failed outcomes; the cooldown doubles with each, up to the maximum. */
  failures: number;
  /** The lease holding the one half-open trial, while it runs. */
  trialLeaseId?: string;
}

interface CanaryState {
  readonly configKey: string;
  baseUrl: string;
  admitted: number;
  total: number;
  succeeded: number;
  failed: number;
  partialStreamFailures: number;
  cancelled: number;
}

/**
 * Host-owned, in-memory endpoint admission (specs/ollama-endpoint-pools.md, "Pool routing").
 * Candidates are already explicitly configured by the user; only their exact model id, safe local
 * URL and current health affect eligibility. Selection is synchronous, so concurrent Host requests
 * observe each other's reservations before yielding. Nothing here is persisted.
 */
export class ProviderEndpointPoolState {
  private readonly active = new Map<string, ActiveLease>();
  private readonly health = new Map<string, EndpointHealth>();
  private readonly canaries = new Map<string, CanaryState>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly createLeaseId: () => string = randomUUID,
    private readonly defaultCooldownMs = PROVIDER_ENDPOINT_HEALTH_COOLDOWN_MS,
  ) {}

  select(input: {
    readonly poolId: string;
    readonly requestId: string;
    readonly modelId: string;
    readonly candidates: readonly ProviderEndpointCandidate[];
    /** Defaults to the request id; a Host passes its agent/session identity. */
    readonly ownerKey?: string;
    /** The pool's explicitly selected canary, if any; it must be one of the candidates. */
    readonly canary?: ProviderEndpointCanaryConfig;
  }): ProviderEndpointLease | undefined {
    if (!input.poolId.trim() || !input.requestId.trim() || !input.modelId.trim()) return undefined;
    const selectionKey = candidateSelectionKey(input.modelId, input.candidates);
    const existing = this.active.get(leaseKey(input.poolId, input.requestId));
    if (existing) return existing.selectionKey === selectionKey ? publicLease(existing) : undefined;

    const eligible = input.candidates
      .map((candidate, index) => ({ candidate, index }))
      .filter(({ candidate }) =>
        candidate.modelIds.includes(input.modelId) &&
        isSafeLocalEndpoint(candidate.baseUrl) &&
        this.admits(input.poolId, candidate.endpointId),
      )
      .sort((left, right) =>
        this.inFlightCount(input.poolId, left.candidate.endpointId) -
          this.inFlightCount(input.poolId, right.candidate.endpointId) ||
        left.candidate.configuredOrder - right.candidate.configuredOrder ||
        left.index - right.index,
      );
    const canary = this.canaryFor(input.poolId, input.canary, input.candidates);
    const canaryCandidate = canary ? eligible.find(({ candidate }) => candidate.endpointId === input.canary!.endpointId) : undefined;
    // The canary gets new requests only up to its share; it never absorbs the others' traffic.
    const canaryTurn = canary !== undefined && canary.admitted * 100 < input.canary!.percent * (canary.total + 1);
    const selected = canaryCandidate && canaryTurn
      ? canaryCandidate.candidate
      : eligible.find(({ candidate }) => !canary || candidate.endpointId !== input.canary!.endpointId)?.candidate;
    if (!selected) return undefined;

    const health = this.health.get(endpointKey(input.poolId, selected.endpointId));
    const lease: ActiveLease = {
      poolId: input.poolId,
      requestId: input.requestId,
      endpointId: selected.endpointId,
      baseUrl: selected.baseUrl,
      leaseId: this.createLeaseId(),
      selectionKey,
      ownerKey: input.ownerKey ?? input.requestId,
      trial: health !== undefined,
      ...(canary !== undefined && selected.endpointId === input.canary!.endpointId ? { canary: canary.configKey } : {}),
    };
    if (health) health.trialLeaseId = lease.leaseId;
    if (canary) {
      canary.total += 1;
      if (lease.canary) {
        canary.admitted += 1;
        canary.baseUrl = selected.baseUrl;
      }
    }
    this.active.set(leaseKey(input.poolId, input.requestId), lease);
    return publicLease(lease);
  }

  /**
   * A later attempt of the same logical request: the lease it already holds, only while that
   * endpoint still serves the exact model and is healthy. A released, unknown or foreign lease
   * yields nothing; the request is never re-placed on another endpoint.
   */
  lookup(input: {
    readonly poolId: string;
    readonly leaseId: string;
    readonly modelId: string;
    readonly candidates: readonly ProviderEndpointCandidate[];
    readonly ownerKey?: string;
  }): ProviderEndpointLease | undefined {
    const lease = this.find(input.poolId, input.leaseId);
    if (!lease) return undefined;
    if (input.ownerKey !== undefined && lease.ownerKey !== input.ownerKey) return undefined;
    const candidate = input.candidates.find((entry) => entry.endpointId === lease.endpointId);
    if (
      !candidate ||
      candidate.baseUrl !== lease.baseUrl ||
      !candidate.modelIds.includes(input.modelId) ||
      !this.admits(input.poolId, lease.endpointId, lease.leaseId)
    ) {
      return undefined;
    }
    return publicLease(lease);
  }

  /**
   * Completes one reservation exactly once. Unknown, stale, or duplicate lease
   * ids leave both concurrency and health state untouched.
   */
  release(input: {
    readonly poolId: string;
    readonly leaseId: string;
    readonly outcome: ProviderEndpointOutcome;
    readonly retryAfterMs?: number;
    readonly ownerKey?: string;
  }): boolean {
    const entry = [...this.active.entries()].find(([, lease]) =>
      lease.poolId === input.poolId && lease.leaseId === input.leaseId,
    );
    if (!entry) return false;
    const [key, lease] = entry;
    if (input.ownerKey !== undefined && lease.ownerKey !== input.ownerKey) return false;
    this.active.delete(key);
    const healthKey = endpointKey(lease.poolId, lease.endpointId);
    const now = this.now();
    const health = this.health.get(healthKey);
    if (input.outcome === "success") {
      this.health.delete(healthKey);
    } else if (
      input.outcome === "transient-failure" ||
      input.outcome === "rate-limited" ||
      input.outcome === "partial-stream-failure"
    ) {
      const failures = (health?.failures ?? 0) + 1;
      // A server's Retry-After is used as given; otherwise each consecutive failure doubles the wait.
      const requested = input.retryAfterMs ?? this.defaultCooldownMs * 2 ** Math.min(failures - 1, 16);
      const cooldown = Math.min(
        PROVIDER_ENDPOINT_HEALTH_COOLDOWN_MAX_MS,
        Math.max(1, Math.floor(requested)),
      );
      this.health.set(healthKey, { unavailableUntil: now + cooldown, failures });
    } else if (health?.trialLeaseId === lease.leaseId) {
      // A cancelled or refused trial says nothing about the endpoint: the next request tries again.
      delete health.trialLeaseId;
    }
    if (lease.canary) this.countCanary(lease, input.outcome);
    return true;
  }

  /** The agent process that held these leases is gone; its in-flight counts must not linger. */
  releaseOwner(ownerKey: string): number {
    let released = 0;
    for (const [key, lease] of this.active) {
      if (lease.ownerKey === ownerKey) {
        this.active.delete(key);
        released += 1;
      }
    }
    return released;
  }

  inFlightCount(poolId: string, endpointId: string): number {
    let count = 0;
    for (const lease of this.active.values()) {
      if (lease.poolId === poolId && lease.endpointId === endpointId) count += 1;
    }
    return count;
  }

  /** Closed, or half-open with its one trial still free. */
  isHealthy(poolId: string, endpointId: string): boolean {
    return this.admits(poolId, endpointId);
  }

  circuit(poolId: string, endpointId: string): ProviderEndpointCircuit {
    const health = this.health.get(endpointKey(poolId, endpointId));
    if (!health) return "closed";
    return health.unavailableUntil > this.now() ? "open" : "half-open";
  }

  /** Ephemeral view for Settings; it names endpoint ids and counts, never a credential or prompt. */
  status(poolId: string, endpointIds: readonly string[]): ProviderEndpointStatus[] {
    return endpointIds.map((endpointId) => {
      const until = this.health.get(endpointKey(poolId, endpointId))?.unavailableUntil;
      const circuit = this.circuit(poolId, endpointId);
      return {
        endpointId,
        inFlight: this.inFlightCount(poolId, endpointId),
        healthy: this.admits(poolId, endpointId),
        circuit,
        ...(circuit === "open" && until !== undefined ? { unavailableUntil: until } : {}),
      };
    });
  }

  /** The canary's record since it was selected (a changed selection starts a new record). */
  canaryStatus(poolId: string, canary: ProviderEndpointCanaryConfig | undefined): ProviderEndpointCanaryStatus | undefined {
    if (!canary) return undefined;
    const state = this.canaries.get(poolId);
    if (!state || state.configKey !== canaryConfigKey(canary)) return undefined;
    const circuit = this.circuit(poolId, canary.endpointId);
    return {
      endpointId: canary.endpointId,
      baseUrl: state.baseUrl,
      percent: canary.percent,
      admitted: state.admitted,
      succeeded: state.succeeded,
      failed: state.failed,
      partialStreamFailures: state.partialStreamFailures,
      cancelled: state.cancelled,
      circuit,
      rollbackRecommended: state.failed + state.partialStreamFailures > 0 && circuit !== "closed",
    };
  }

  private admits(poolId: string, endpointId: string, leaseId?: string): boolean {
    const health = this.health.get(endpointKey(poolId, endpointId));
    if (!health) return true;
    if (health.unavailableUntil > this.now()) return false;
    return health.trialLeaseId === undefined || health.trialLeaseId === leaseId;
  }

  private canaryFor(
    poolId: string,
    canary: ProviderEndpointCanaryConfig | undefined,
    candidates: readonly ProviderEndpointCandidate[],
  ): CanaryState | undefined {
    if (!canary || !candidates.some((candidate) => candidate.endpointId === canary.endpointId)) return undefined;
    const configKey = canaryConfigKey(canary);
    const current = this.canaries.get(poolId);
    if (current?.configKey === configKey) return current;
    // A new or changed selection (a config reload) starts a new record; in-flight leases keep theirs.
    const state: CanaryState = { configKey, baseUrl: "", admitted: 0, total: 0, succeeded: 0, failed: 0, partialStreamFailures: 0, cancelled: 0 };
    this.canaries.set(poolId, state);
    return state;
  }

  private countCanary(lease: ActiveLease, outcome: ProviderEndpointOutcome): void {
    const state = this.canaries.get(lease.poolId);
    // A lease admitted under an earlier selection (before a config reload) is not counted in the new record.
    if (!state || state.configKey !== lease.canary) return;
    if (outcome === "success") state.succeeded += 1;
    else if (outcome === "partial-stream-failure") state.partialStreamFailures += 1;
    else if (outcome === "cancelled") state.cancelled += 1;
    else if (outcome !== "authentication-failure") state.failed += 1;
  }

  private find(poolId: string, leaseId: string): ActiveLease | undefined {
    for (const lease of this.active.values()) {
      if (lease.poolId === poolId && lease.leaseId === leaseId) return lease;
    }
    return undefined;
  }
}

export function isSafeLocalEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      isLocalNetworkHost(url.hostname)
    );
  } catch {
    return false;
  }
}

function candidateSelectionKey(modelId: string, candidates: readonly ProviderEndpointCandidate[]): string {
  return JSON.stringify([
    modelId,
    candidates.map((candidate) => [
      candidate.endpointId,
      candidate.baseUrl,
      candidate.modelIds,
      candidate.configuredOrder,
    ]),
  ]);
}

function publicLease(lease: ActiveLease): ProviderEndpointLease {
  return {
    endpointId: lease.endpointId,
    baseUrl: lease.baseUrl,
    leaseId: lease.leaseId,
    requestId: lease.requestId,
  };
}

function canaryConfigKey(canary: ProviderEndpointCanaryConfig): string {
  return `${canary.endpointId}\u0000${canary.percent}`;
}

function leaseKey(poolId: string, requestId: string): string {
  return `${poolId}\u0000${requestId}`;
}

function endpointKey(poolId: string, endpointId: string): string {
  return `${poolId}\u0000${endpointId}`;
}
