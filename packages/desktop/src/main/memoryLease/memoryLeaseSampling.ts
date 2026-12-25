// One memory sample for the lease broker (specs/unified-memory-lease-broker.md): the process
// table, this user's physical footprints and system available memory, taken together and reused
// for a short time so one decision never runs the probes twice.
import type { MemoryLeaseProcessIdentity, MemoryLeaseUnleasedHolderView } from "@orvlet/shared/memory-lease-broker";
import { processTree, type MemoryLeaseProbe, type ProbeFootprint, type ProbeProcessRow, type ProbeSystemMemory } from "./memoryLeaseProbe.js";

const SAMPLE_REUSE_MS = 750;

export interface MemorySample {
  readonly at: number;
  readonly table: readonly ProbeProcessRow[];
  readonly footprints: ReadonlyMap<number, ProbeFootprint>;
  readonly memory: ProbeSystemMemory;
}

export interface EngineFootprint {
  readonly bytes: number;
  readonly identity: MemoryLeaseProcessIdentity;
  readonly pids: readonly number[];
}

export function createSampler(probe: MemoryLeaseProbe, now: () => number): { sample(fresh?: boolean): Promise<MemorySample> } {
  let last: MemorySample | undefined;
  let inflight: Promise<MemorySample> | undefined;
  return {
    async sample(fresh = false) {
      if (!fresh && last && now() - last.at < SAMPLE_REUSE_MS) return last;
      if (inflight) return inflight;
      inflight = (async () => {
        const [table, footprints, memory] = await Promise.all([probe.processTable(), probe.footprints(), probe.systemMemory()]);
        last = { at: now(), table, footprints, memory };
        return last;
      })();
      try {
        return await inflight;
      } finally {
        inflight = undefined;
      }
    },
  };
}

export function identityOf(sample: MemorySample, pid: number): MemoryLeaseProcessIdentity | undefined {
  const row = sample.table.find((candidate) => candidate.pid === pid);
  return row ? { pid, startTime: row.startTime, name: basename(row.command) } : undefined;
}

export function sameIdentity(a: MemoryLeaseProcessIdentity | undefined, b: MemoryLeaseProcessIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.pid === b.pid && a.startTime === b.startTime;
}

/** The engine's root process and every descendant, summed: an Ollama server plus its runners. */
export function engineFootprint(sample: MemorySample, rootPid: number | undefined): EngineFootprint | undefined {
  if (rootPid === undefined) return undefined;
  const identity = identityOf(sample, rootPid);
  if (!identity) return undefined;
  const tree = processTree(sample.table, rootPid);
  const bytes = tree.reduce((sum, row) => sum + (sample.footprints.get(row.pid)?.bytes ?? 0), 0);
  return { bytes, identity, pids: tree.map((row) => row.pid) };
}

function basename(command: string): string {
  const slash = command.lastIndexOf("/");
  return (slash >= 0 ? command.slice(slash + 1) : command).slice(0, 128) || command.slice(0, 128);
}

export interface UnleasedScanInput {
  readonly sample: MemorySample;
  readonly uid: number;
  readonly thresholdBytes: number;
  /** PIDs inside a leased engine's tree, never reported. */
  readonly leasedPids: ReadonlySet<number>;
  /** Engines without a lease that hold models now. */
  readonly unleasedEngines: readonly { engineId: string; rootPid: number; models: readonly string[] }[];
  /** First-seen times by PID plus start time, kept by the broker across scans. */
  readonly firstSeen: Map<string, number>;
  readonly now: number;
  /** Processes the scan must not report (Orvlet's own windows and helpers). */
  readonly excludePids?: ReadonlySet<number>;
}

/** Report-only: who holds memory without a lease. Nothing here stops a process. */
export function scanUnleased(input: UnleasedScanInput): MemoryLeaseUnleasedHolderView[] {
  const reported: MemoryLeaseUnleasedHolderView[] = [];
  const covered = new Set<number>(input.leasedPids);
  const seen = (identity: MemoryLeaseProcessIdentity): number => {
    const key = `${identity.pid}@${identity.startTime}`;
    const first = input.firstSeen.get(key) ?? input.now;
    input.firstSeen.set(key, first);
    return first;
  };
  for (const engine of input.unleasedEngines) {
    const footprint = engineFootprint(input.sample, engine.rootPid);
    if (!footprint || footprint.pids.some((pid) => covered.has(pid))) continue;
    for (const pid of footprint.pids) covered.add(pid);
    // Report the largest process of the engine (its runner), with the engine's total.
    const largest = footprint.pids
      .map((pid) => ({ pid, bytes: input.sample.footprints.get(pid)?.bytes ?? 0 }))
      .sort((a, b) => b.bytes - a.bytes)[0];
    const identity = identityOf(input.sample, largest?.pid ?? engine.rootPid) ?? footprint.identity;
    reported.push({
      pid: identity.pid,
      name: identity.name ?? "engine",
      footprintBytes: footprint.bytes,
      firstSeenAt: seen(identity),
      engineId: engine.engineId,
      models: engine.models,
    });
  }
  for (const row of input.sample.table) {
    if (row.uid !== input.uid || covered.has(row.pid) || input.excludePids?.has(row.pid)) continue;
    const footprint = input.sample.footprints.get(row.pid);
    if (!footprint || footprint.bytes < input.thresholdBytes) continue;
    const identity = { pid: row.pid, startTime: row.startTime, name: basename(row.command) };
    reported.push({ pid: row.pid, name: identity.name, footprintBytes: footprint.bytes, firstSeenAt: seen(identity) });
  }
  return reported.sort((a, b) => b.footprintBytes - a.footprintBytes);
}
