// Lease upkeep from one memory sample (specs/unified-memory-lease-broker.md): re-attach after a
// restart by PID plus start time, end holds, notice engines that unloaded on their own, replace
// estimated sizes with measured ones, re-check stuck releases and report unleased holders.
import {
  MEMORY_LEASE_HOLD_ENGINE_ID,
  MEMORY_LEASE_ORVLET_ENGINE_ID,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEvent,
  type MemoryLeaseSettings,
  type MemoryLeaseUnleasedHolderView,
} from "@orvlet/shared/memory-lease-broker";
import { recheckStuck, type DrainContext } from "./memoryLeaseDrain.js";
import type { LeaseEngineAdapter, ResidentModel } from "./memoryLeaseEngines.js";
import { engineFootprint, identityOf, sameIdentity, scanUnleased, type MemorySample } from "./memoryLeaseSampling.js";
import type { BrokerLease } from "./memoryLeaseStatusView.js";

const MEASURED_GROWTH_MIN_BYTES = 256 * 1024 ** 2;

export interface UpkeepInput {
  readonly sample: MemorySample;
  readonly leases: BrokerLease[];
  readonly enrollments: readonly MemoryLeaseEnrollment[];
  adapter(engineId: string): LeaseEngineAdapter | undefined;
  label(engineId: string): string;
  log(event: Omit<MemoryLeaseEvent, "seq" | "at">): Promise<unknown>;
  now(): number;
  readonly busyGraceMs: number;
  readonly settings: MemoryLeaseSettings;
  readonly firstSeen: Map<string, number>;
  readonly uid: number;
  readonly view: {
    unleased: MemoryLeaseUnleasedHolderView[];
    resident: Map<string, readonly string[] | undefined>;
    settlingUntil: number | undefined;
  };
  isBusy(lease: BrokerLease): Promise<boolean>;
  removeLease(lease: BrokerLease): void;
  drainContext(lease: BrokerLease, engine: LeaseEngineAdapter): DrainContext;
  ownPids?: () => ReadonlySet<number>;
}

async function upkeepHold(lease: BrokerLease, input: UpkeepInput, at: number): Promise<void> {
  const timedOut = lease.expiresAt !== undefined && lease.expiresAt <= at;
  const exited = lease.holdProcess !== undefined && !sameIdentity(identityOf(input.sample, lease.holdProcess.pid), lease.holdProcess);
  if (!timedOut && !exited) return;
  input.removeLease(lease);
  await input.log({ type: "release", leaseId: lease.id, engineId: MEMORY_LEASE_HOLD_ENGINE_ID, engineLabel: lease.label ?? "Hold", priority: "hold", sizeBytes: lease.sizeBytes, reason: timedOut ? "the hold timed out" : "the holding process exited" });
}

async function upkeepDueBack(lease: BrokerLease, input: UpkeepInput, at: number, root: number | undefined, holds: boolean): Promise<void> {
  const footprint = engineFootprint(input.sample, root);
  const otherProcess = footprint !== undefined && lease.process !== undefined && !sameIdentity(footprint.identity, lease.process);
  if (footprint && lease.process && !otherProcess && holds) {
    lease.dueBack = false;
    lease.reattached = true;
    lease.seenResident = true;
    lease.lastUsedAt = at - input.busyGraceMs;
    lease.footprintBytes = footprint.bytes;
    delete lease.persisted;
    await input.log({ type: "reattach", leaseId: lease.id, engineId: lease.engineId, engineLabel: input.label(lease.engineId), model: lease.model, pid: lease.process.pid, processName: lease.process.name, footprintAfterBytes: footprint.bytes, measurement: "phys_footprint", reason: "same PID and start time, model still resident" });
    return;
  }
  const settled = input.view.settlingUntil === undefined || at >= input.view.settlingUntil;
  if (otherProcess || settled) {
    input.removeLease(lease);
    await input.log({ type: "reattach-expired", leaseId: lease.id, engineId: lease.engineId, engineLabel: input.label(lease.engineId), model: lease.model, reason: otherProcess ? "a different process now serves this engine (PID plus start time differ)" : "the engine did not come back within the settle window" });
  }
}

async function upkeepActive(lease: BrokerLease, input: UpkeepInput, root: number | undefined, resident: readonly ResidentModel[] | undefined, engine: LeaseEngineAdapter): Promise<void> {
  const footprint = engineFootprint(input.sample, root);
  const entry = resident?.find((candidate) => engine.sameModel(candidate.model, lease.model));
  lease.footprintBytes = footprint?.bytes;
  if (entry && !lease.seenResident) {
    lease.seenResident = true;
    const growth = footprint && lease.baselineFootprintBytes !== undefined ? footprint.bytes - lease.baselineFootprintBytes : 0;
    // phys_footprint misses weights an engine maps from the model file (llama.cpp/Ollama mmap the
    // GGUF and hand those pages to Metal): an 18.6 GB Ollama model measured as 0.5 GB of growth on
    // the row 1628 run, so a drain planned on it freed "too little" and nothing was drained. When
    // the engine's own resident report is larger, the lease uses it, labelled as the engine's claim.
    if (entry.sizeBytes && entry.sizeBytes > growth) {
      lease.sizeBytes = entry.sizeBytes;
      lease.sizeSource = "engine-claim";
    } else if (growth > MEASURED_GROWTH_MIN_BYTES) {
      lease.sizeBytes = growth;
      lease.sizeSource = "measured";
    } else if (entry.sizeBytes) {
      lease.sizeBytes = entry.sizeBytes;
      lease.sizeSource = "engine-claim";
    }
    if (footprint) lease.process = footprint.identity;
    return;
  }
  if (lease.seenResident && resident !== undefined && !entry && !(await input.isBusy(lease))) {
    input.removeLease(lease);
    await input.log({ type: "release", leaseId: lease.id, engineId: lease.engineId, engineLabel: input.label(lease.engineId), model: lease.model, footprintAfterBytes: footprint?.bytes ?? 0, availableBytes: input.sample.memory.availableBytes, measurement: "phys_footprint", reason: "the engine unloaded the model on its own" });
  }
}

/**
 * Models a leased engine lists beside its leased ones were loaded outside the broker: they are
 * unleased too. Their size is the engine's own report when it gives one (labelled its claim),
 * otherwise the engine's measured footprint beyond its leases.
 */
function extraModels(
  input: UpkeepInput,
  engineIds: readonly string[],
  roots: ReadonlyMap<string, number | undefined>,
  residentBy: ReadonlyMap<string, readonly ResidentModel[] | undefined>,
  at: number,
): MemoryLeaseUnleasedHolderView[] {
  return engineIds.flatMap((engineId) => {
    const engine = input.adapter(engineId);
    const leased = input.leases.filter((lease) => lease.engineId === engineId && !lease.dueBack);
    if (!engine || leased.length === 0) return [];
    const extra = (residentBy.get(engineId) ?? []).filter((entry) => !leased.some((lease) => engine.sameModel(entry.model, lease.model)));
    const footprint = engineFootprint(input.sample, roots.get(engineId));
    if (extra.length === 0 || !footprint) return [];
    const claimed = extra.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
    const beyond = Math.max(0, footprint.bytes - leased.reduce((sum, lease) => sum + lease.sizeBytes, 0));
    const key = `${engineId}:${extra.map((entry) => entry.model).join(",")}`;
    const firstSeenAt = input.firstSeen.get(key) ?? at;
    input.firstSeen.set(key, firstSeenAt);
    return [{
      pid: footprint.identity.pid,
      name: footprint.identity.name ?? input.label(engineId),
      footprintBytes: claimed > 0 ? claimed : beyond,
      firstSeenAt,
      engineId,
      models: extra.map((entry) => entry.model),
      measurement: claimed > 0 ? ("engine-claim" as const) : ("phys_footprint" as const),
    }];
  });
}

/** Returns each engine's root PID from this round, for the decisions that follow. */
export async function runLeaseUpkeep(input: UpkeepInput): Promise<Map<string, number | undefined>> {
  const at = input.now();
  const roots = new Map<string, number | undefined>();
  const residentBy = new Map<string, readonly ResidentModel[] | undefined>();
  const engineIds = [MEMORY_LEASE_ORVLET_ENGINE_ID, ...input.enrollments.map((entry) => entry.id)];
  await Promise.all(engineIds.map(async (engineId) => {
    const engine = input.adapter(engineId);
    if (!engine) return;
    const [root, resident] = await Promise.all([engine.rootPid().catch(() => undefined), engine.resident().catch(() => undefined)]);
    roots.set(engineId, root);
    residentBy.set(engineId, resident);
  }));
  input.view.resident = new Map([...residentBy].map(([id, models]) => [id, models?.map((entry) => entry.model)]));
  for (const lease of input.leases.slice()) {
    if (lease.priority === "hold") {
      await upkeepHold(lease, input, at);
      continue;
    }
    const engine = input.adapter(lease.engineId);
    if (!engine) continue;
    const resident = residentBy.get(lease.engineId);
    if (lease.dueBack) {
      await upkeepDueBack(lease, input, at, roots.get(lease.engineId), resident?.some((entry) => engine.sameModel(entry.model, lease.model)) ?? false);
    } else if (lease.state === "stuck") {
      if (await recheckStuck(lease, input.drainContext(lease, engine))) input.removeLease(lease);
    } else if (lease.state === "active") {
      await upkeepActive(lease, input, roots.get(lease.engineId), resident, engine);
    }
  }
  if (input.view.settlingUntil !== undefined && (at >= input.view.settlingUntil || !input.leases.some((lease) => lease.dueBack))) {
    input.view.settlingUntil = undefined;
  }
  const leasedPids = new Set<number>();
  for (const lease of input.leases) {
    for (const pid of engineFootprint(input.sample, roots.get(lease.engineId))?.pids ?? []) leasedPids.add(pid);
  }
  const unleasedEngines = engineIds.flatMap((engineId) => {
    const models = residentBy.get(engineId) ?? [];
    const root = roots.get(engineId);
    const leased = input.leases.some((lease) => lease.engineId === engineId);
    return models.length > 0 && root !== undefined && !leased ? [{ engineId, rootPid: root, models: models.map((entry) => entry.model) }] : [];
  });
  const next = scanUnleased({
    sample: input.sample, uid: input.uid, thresholdBytes: input.settings.unleasedThresholdBytes, leasedPids, unleasedEngines,
    firstSeen: input.firstSeen, now: at, ...(input.ownPids ? { excludePids: input.ownPids() } : {}),
  });
  next.push(...extraModels(input, engineIds, roots, residentBy, at));
  next.sort((a, b) => b.footprintBytes - a.footprintBytes);
  for (const holder of next) {
    if (input.view.unleased.some((known) => known.pid === holder.pid && String(known.models) === String(holder.models))) continue;
    await input.log({
      type: "unleased", pid: holder.pid, processName: holder.name, footprintAfterBytes: holder.footprintBytes, measurement: holder.measurement ?? "phys_footprint",
      ...(holder.engineId ? { engineId: holder.engineId, engineLabel: input.label(holder.engineId) } : {}),
      ...(holder.models?.[0] ? { model: holder.models[0] } : {}),
      reason: "report only; Orvlet never stops it, and its memory counts against what can be granted",
    });
  }
  input.view.unleased = next;
  return roots;
}
