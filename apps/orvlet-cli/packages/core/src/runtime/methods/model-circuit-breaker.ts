// Per-model circuit breaker (specs/provider-neutral-models.md "Model fallback", row 2359).
//
// Ported from the owner's racecontrol router (router/circuit.py, MIT, sole author Philip John Basile),
// relicensed Apache-2.0 for Orvlet by the owner. Modified by Orvlet contributors, 2026: TypeScript,
// injectable clock, registry keyed by provider and model.
//
// After `failureThreshold` consecutive fallback-eligible failures a model is skipped for `resetAfterMs`,
// then given exactly one half-open trial request; a success closes the circuit, a failure re-opens it
// for another full window.

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitSnapshot {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly openedAt: number | undefined;
}

export class CircuitBreaker {
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt: number | undefined;
  private trialInFlight = false;

  constructor(
    private readonly failureThreshold: number,
    private readonly resetAfterMs: number,
    private readonly now: () => number,
  ) {
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) throw new RangeError("failureThreshold must be an integer >= 1");
    if (!(resetAfterMs > 0)) throw new RangeError("resetAfterMs must be > 0");
  }

  /** Non-mutating peek: would a request be allowed now? It never claims the half-open trial slot. */
  isAvailable(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open") return this.now() - (this.openedAt ?? 0) >= this.resetAfterMs;
    return !this.trialInFlight;
  }

  /** Called right before committing to this model; may move open to half-open and claim the one trial. */
  allowRequest(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (this.now() - (this.openedAt ?? 0) < this.resetAfterMs) return false;
      this.state = "half_open";
      this.trialInFlight = true;
      return true;
    }
    if (this.trialInFlight) return false;
    this.trialInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.openedAt = undefined;
    this.trialInFlight = false;
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    this.trialInFlight = false;
    if (this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = this.now();
    }
  }

  snapshot(): CircuitSnapshot {
    return { state: this.state, consecutiveFailures: this.consecutiveFailures, openedAt: this.openedAt };
  }
}

export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_RESET_AFTER_MS = 60_000;

/** One breaker per model, created lazily: a model that never failed is never excluded. */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly failureThreshold = DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    private readonly resetAfterMs = DEFAULT_CIRCUIT_RESET_AFTER_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get(providerId: unknown, modelId: unknown): CircuitBreaker {
    const key = JSON.stringify([String(providerId), String(modelId)]);
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new CircuitBreaker(this.failureThreshold, this.resetAfterMs, this.now);
      this.breakers.set(key, breaker);
    }
    return breaker;
  }
}

const registries = new WeakMap<object, CircuitBreakerRegistry>();

/** The runtime's registry; tests may install their own through `setModelCircuitRegistry`. */
export function modelCircuitRegistry(runtime: object): CircuitBreakerRegistry {
  let registry = registries.get(runtime);
  if (!registry) {
    registry = new CircuitBreakerRegistry();
    registries.set(runtime, registry);
  }
  return registry;
}

export function setModelCircuitRegistry(runtime: object, registry: CircuitBreakerRegistry): void {
  registries.set(runtime, registry);
}
