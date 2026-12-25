// The broker's internal records and the status view built from them (specs/unified-memory-lease-broker.md,
// "Restart, failure and visibility"). Pure: no I/O.
import {
  MEMORY_LEASE_MEASUREMENT_NOTE,
  MEMORY_LEASE_ORVLET_ENGINE_ID,
  type MemoryLeaseCounts,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEvent,
  type MemoryLeaseHostResult,
  type MemoryLeasePriority,
  type MemoryLeaseProcessIdentity,
  type MemoryLeaseSettings,
  type MemoryLeaseSizeSource,
  type MemoryLeaseState,
  type MemoryLeaseStatus,
  type MemoryLeaseUnleasedHolderView,
} from "@orvlet/shared/memory-lease-broker";
import type { StartedEngineProcess } from "./memoryLeaseDrain.js";
import type { LeaseEngineAdapter } from "./memoryLeaseEngines.js";
import type { MemorySample } from "./memoryLeaseSampling.js";
import type { PersistedLease } from "./memoryLeaseStore.js";

export interface BrokerLease {
  readonly id: string;
  readonly engineId: string;
  model: string;
  priority: MemoryLeasePriority;
  sizeBytes: number;
  sizeSource: MemoryLeaseSizeSource;
  readonly grantedAt: number;
  lastUsedAt: number;
  state: MemoryLeaseState;
  contested: boolean;
  seenResident: boolean;
  process?: MemoryLeaseProcessIdentity;
  baselineFootprintBytes?: number;
  footprintBytes?: number;
  reason?: string;
  expiresAt?: number;
  label?: string;
  holdProcess?: { pid: number; startTime: string };
  /** Restored after a Main restart and not yet seen again (PID plus start time and the model). */
  dueBack?: boolean;
  reattached?: boolean;
  persisted?: PersistedLease;
}

export interface BrokerWaiter {
  readonly id: string;
  readonly engineId: string;
  readonly model: string;
  readonly priority: MemoryLeasePriority;
  readonly rank: number;
  readonly sizeBytes: number;
  readonly sizeSource: MemoryLeaseSizeSource;
  readonly requestedAt: number;
  readonly label?: string;
  readonly expiresAt?: number;
  readonly holdProcess?: { pid: number; startTime: string };
  reason: string;
  resolve(result: MemoryLeaseHostResult): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface BrokerCounts extends MemoryLeaseCounts {
  requests: number;
  grants: number;
  handoffs: number;
  drains: number;
  stuck: number;
  refusals: number;
  unprotected: number;
  signals: number;
  /** Internal: a drain released since the last grant (the next grant is a handoff). */
  releasedForHandoff: number;
}

export function toPersistedLease(lease: BrokerLease): PersistedLease {
  if (lease.dueBack && lease.persisted) return lease.persisted;
  return {
    id: lease.id,
    engineId: lease.engineId,
    model: lease.model,
    priority: lease.priority,
    sizeBytes: lease.sizeBytes,
    sizeSource: lease.sizeSource,
    grantedAt: lease.grantedAt,
    ...(lease.expiresAt !== undefined ? { expiresAt: lease.expiresAt } : {}),
    ...(lease.label ? { label: lease.label } : {}),
    ...(lease.process ? { process: lease.process } : {}),
    ...(lease.holdProcess ? { holdProcess: lease.holdProcess } : {}),
  };
}

export function buildMemoryLeaseStatus(input: {
  ready: boolean;
  startCommandReasons?: ReadonlyMap<string, string>;
  settings: MemoryLeaseSettings;
  enrollments: readonly MemoryLeaseEnrollment[];
  adapters: ReadonlyMap<string, LeaseEngineAdapter>;
  orvletEngine?: LeaseEngineAdapter;
  started: ReadonlyMap<string, StartedEngineProcess>;
  resident: ReadonlyMap<string, readonly string[] | undefined>;
  leases: readonly BrokerLease[];
  waiters: readonly BrokerWaiter[];
  unleased: readonly MemoryLeaseUnleasedHolderView[];
  counts: BrokerCounts;
  lastSample?: MemorySample;
  settlingUntil?: number;
  events: readonly MemoryLeaseEvent[];
  now: number;
  busy: ReadonlySet<string>;
  error?: string;
  label(engineId: string): string;
}): MemoryLeaseStatus {
  const { releasedForHandoff: _internal, ...counts } = input.counts;
  const engines: MemoryLeaseStatus["engines"] = [
    ...(input.orvletEngine
      ? [{
          id: MEMORY_LEASE_ORVLET_ENGINE_ID,
          label: "Orvlet Engine",
          runtime: "orvlet-engine" as const,
          unloadMethod: "orvlet-engine-unload" as const,
          hasStartCommand: false,
          startedByOrvlet: false,
          rank: input.settings.orvletEngineRank,
          boundary: "engine-turn" as const,
          ...(input.resident.get(MEMORY_LEASE_ORVLET_ENGINE_ID) ? { residentModels: input.resident.get(MEMORY_LEASE_ORVLET_ENGINE_ID)! } : {}),
        }]
      : []),
    ...input.enrollments.map((enrollment) => {
      const resident = input.resident.get(enrollment.id);
      return {
        id: enrollment.id,
        label: enrollment.label,
        runtime: enrollment.runtime,
        baseUrl: enrollment.baseUrl,
        unloadMethod: enrollment.unloadMethod,
        hasStartCommand: Boolean(enrollment.startCommand) && !input.startCommandReasons?.has(enrollment.id),
        ...(input.startCommandReasons?.has(enrollment.id) ? { startCommandUnavailableReason: input.startCommandReasons.get(enrollment.id)! } : {}),
        startedByOrvlet: input.started.has(enrollment.id),
        rank: enrollment.rank,
        boundary: input.adapters.get(enrollment.id)?.boundary ?? ("grace-period" as const),
        ...(input.resident.has(enrollment.id) ? { reachable: resident !== undefined } : {}),
        ...(resident ? { residentModels: resident } : {}),
      };
    }),
  ];
  return {
    available: input.ready,
    settings: input.settings,
    engines: [...engines].sort((a, b) => a.rank - b.rank),
    leases: input.leases.map((lease) => ({
      id: lease.id,
      engineId: lease.engineId,
      engineLabel: lease.label ?? input.label(lease.engineId),
      model: lease.model,
      priority: lease.priority,
      sizeBytes: lease.sizeBytes,
      sizeSource: lease.sizeSource,
      state: lease.state,
      busy: input.busy.has(lease.id),
      contested: lease.contested,
      grantedAt: lease.grantedAt,
      lastUsedAt: lease.lastUsedAt,
      ...(lease.expiresAt !== undefined ? { expiresAt: lease.expiresAt } : {}),
      ...(lease.process ? { process: lease.process } : {}),
      ...(lease.footprintBytes !== undefined ? { footprintBytes: lease.footprintBytes } : {}),
      ...(lease.reason ? { reason: lease.reason } : lease.dueBack ? { reason: "Waiting to re-attach after a restart." } : {}),
      ...(lease.reattached ? { reattached: true } : {}),
    })),
    waiters: input.waiters.map((waiter) => ({
      id: waiter.id,
      engineId: waiter.engineId,
      engineLabel: waiter.label ?? input.label(waiter.engineId),
      model: waiter.model,
      priority: waiter.priority,
      sizeBytes: waiter.sizeBytes,
      requestedAt: waiter.requestedAt,
      reason: waiter.reason,
    })),
    unleased: input.unleased,
    counts,
    ...(input.settlingUntil !== undefined && input.settlingUntil > input.now ? { settlingUntil: input.settlingUntil } : {}),
    ...(input.lastSample
      ? { memory: { sampledAt: input.lastSample.at, availableBytes: input.lastSample.memory.availableBytes, totalBytes: input.lastSample.memory.totalBytes } }
      : {}),
    recentEvents: input.events.slice(-30),
    measurementNote: MEMORY_LEASE_MEASUREMENT_NOTE,
    ...(input.error ? { error: input.error } : {}),
  };
}
