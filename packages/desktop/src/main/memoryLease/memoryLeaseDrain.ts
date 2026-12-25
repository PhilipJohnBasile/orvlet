// Drain and measured release (specs/unified-memory-lease-broker.md): wait for the holder's
// request boundary, unload through the engine's own API, then measure. Only a process the broker
// started from the user's start command may receive SIGTERM and then SIGKILL; nothing else is ever
// signalled. Answering an unload call or exiting is not proof of release: the footprint must drop.
import type { MemoryLeaseEvent, MemoryLeaseProcessIdentity, MemoryLeaseSettings } from "@orvlet/shared/memory-lease-broker";
import type { LeaseEngineAdapter } from "./memoryLeaseEngines.js";
import { engineFootprint, identityOf, sameIdentity, type MemorySample } from "./memoryLeaseSampling.js";

const POLL_MS = 500;
/** The longest a drain waits for a busy holder's request boundary before it unloads anyway. */
const BOUNDARY_LIMIT_MS = 10 * 60_000;
const MIN_DROP_BYTES = 256 * 1024 ** 2;
const SIGTERM_GRACE_MS = 5_000;
const SIGKILL_GRACE_MS = 3_000;

export interface DrainableLease {
  readonly id: string;
  readonly engineId: string;
  readonly model: string;
  readonly sizeBytes: number;
  lastUsedAt: number;
  seenResident: boolean;
  state: "active" | "draining" | "releasing" | "stuck";
  reason?: string;
  process?: MemoryLeaseProcessIdentity;
  footprintBytes?: number;
}

/** A process the broker started from the user's start command. */
export interface StartedEngineProcess {
  readonly identity: MemoryLeaseProcessIdentity;
  signal(signal: "SIGTERM" | "SIGKILL"): boolean;
}

export interface DrainContext {
  readonly adapter: LeaseEngineAdapter;
  now(): number;
  sleep(ms: number): Promise<void>;
  settings(): MemoryLeaseSettings;
  sample(fresh?: boolean): Promise<MemorySample>;
  log(event: Omit<MemoryLeaseEvent, "seq" | "at">): Promise<unknown>;
  busy(): Promise<boolean>;
  readonly engineLabel: string;
  started(): StartedEngineProcess | undefined;
  /** Cancelled when the broker is disposed. */
  readonly signal: AbortSignal;
}

export type DrainOutcome = "released" | "stuck";

async function measure(lease: DrainableLease, ctx: DrainContext): Promise<{ bytes: number; gone: boolean; sample: MemorySample }> {
  const sample = await ctx.sample(true);
  const root = await ctx.adapter.rootPid();
  const footprint = engineFootprint(sample, root);
  // The engine process is gone (or a different process now has the port): it holds nothing of ours.
  const gone = !footprint || (lease.process !== undefined && !sameIdentity(footprint.identity, lease.process));
  return { bytes: gone ? 0 : footprint!.bytes, gone, sample };
}

function dropped(before: number, after: number, size: number): boolean {
  const threshold = Math.max(MIN_DROP_BYTES, 0.5 * Math.min(size, before));
  return before - after >= threshold;
}

async function stillResident(lease: DrainableLease, ctx: DrainContext): Promise<boolean | undefined> {
  const resident = await ctx.adapter.resident();
  return resident === undefined ? undefined : resident.some((entry) => ctx.adapter.sameModel(entry.model, lease.model));
}

async function waitForBoundary(lease: DrainableLease, ctx: DrainContext): Promise<void> {
  const started = ctx.now();
  while (!ctx.signal.aborted && ctx.now() - started < BOUNDARY_LIMIT_MS) {
    if (!(await ctx.busy())) return;
    await ctx.sleep(POLL_MS);
  }
}

async function waitForRelease(lease: DrainableLease, ctx: DrainContext, before: number, limitMs: number): Promise<{ released: boolean; after: number }> {
  const started = ctx.now();
  let after = before;
  while (!ctx.signal.aborted) {
    const reading = await measure(lease, ctx);
    after = reading.bytes;
    const resident = reading.gone ? false : await stillResident(lease, ctx);
    if (resident !== true && dropped(before, after, lease.sizeBytes)) return { released: true, after };
    if (ctx.now() - started >= limitMs) return { released: false, after };
    await ctx.sleep(POLL_MS);
  }
  return { released: false, after };
}

/** Escalation for a process the broker started; refuses any other process. */
async function escalate(lease: DrainableLease, ctx: DrainContext, before: number): Promise<{ released: boolean; after: number }> {
  const child = ctx.started();
  const sample = await ctx.sample(true);
  const root = await ctx.adapter.rootPid();
  const current = root === undefined ? undefined : identityOf(sample, root);
  if (!child || !sameIdentity(child.identity, current)) return { released: false, after: before };
  for (const [signal, grace] of [["SIGTERM", SIGTERM_GRACE_MS], ["SIGKILL", SIGKILL_GRACE_MS]] as const) {
    if (!child.signal(signal)) break;
    await ctx.log({ type: "signal", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, pid: child.identity.pid, processName: child.identity.name, signal, reason: "the unload did not free memory; this process was started by Orvlet from the user's start command" });
    const result = await waitForRelease(lease, ctx, before, grace);
    if (result.released) return result;
  }
  return { released: false, after: before };
}

export async function drainLease(lease: DrainableLease, ctx: DrainContext): Promise<DrainOutcome> {
  lease.state = "draining";
  await waitForBoundary(lease, ctx);
  const first = await measure(lease, ctx);
  const before = first.bytes;
  const resident = first.gone ? false : await stillResident(lease, ctx);
  lease.state = "releasing";
  // Granted but never loaded (or already gone): nothing to unload, release is the measured state.
  if (!lease.seenResident && resident !== true) {
    await ctx.log({ type: "release", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, footprintBeforeBytes: before, footprintAfterBytes: before, availableBytes: first.sample.memory.availableBytes, measurement: "phys_footprint", reason: "the model was never loaded" });
    return "released";
  }
  let result: { released: boolean; after: number };
  try {
    await ctx.adapter.unload(lease.model);
    await ctx.log({ type: "unload", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, method: ctx.adapter.unloadMethod, footprintBeforeBytes: before, measurement: "phys_footprint" });
    result = await waitForRelease(lease, ctx, before, ctx.settings().releaseTimeoutMs);
  } catch (error) {
    await ctx.log({ type: "unload", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, method: ctx.adapter.unloadMethod, reason: `unload failed: ${error instanceof Error ? error.message : String(error)}` });
    result = { released: false, after: before };
  }
  if (!result.released) result = await escalate(lease, ctx, before);
  const after = await measure(lease, ctx);
  if (result.released) {
    await ctx.log({ type: "release", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, footprintBeforeBytes: before, footprintAfterBytes: after.bytes, availableBytes: after.sample.memory.availableBytes, measurement: "phys_footprint", ...(lease.process ? { pid: lease.process.pid } : {}) });
    return "released";
  }
  lease.state = "stuck";
  lease.footprintBytes = after.bytes;
  const who = lease.process ? `pid ${lease.process.pid} (${lease.process.name ?? "engine"})` : ctx.engineLabel;
  lease.reason = `${who} still holds ${(after.bytes / 1024 ** 3).toFixed(1)} GB after the unload`;
  await ctx.log({ type: "stuck", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, footprintBeforeBytes: before, footprintAfterBytes: after.bytes, availableBytes: after.sample.memory.availableBytes, measurement: "phys_footprint", ...(lease.process ? { pid: lease.process.pid, processName: lease.process.name } : {}), reason: lease.reason });
  return "stuck";
}

/** A stuck lease frees itself when a later measurement shows the memory came back. */
export async function recheckStuck(lease: DrainableLease, ctx: DrainContext): Promise<boolean> {
  const reading = await measure(lease, ctx);
  const before = lease.footprintBytes ?? 0;
  // A process that exited holds nothing; the grant still waits for available memory to recover.
  if (reading.gone || dropped(before, reading.bytes, lease.sizeBytes)) {
    await ctx.log({ type: "release", leaseId: lease.id, engineId: lease.engineId, engineLabel: ctx.engineLabel, model: lease.model, footprintBeforeBytes: before, footprintAfterBytes: reading.bytes, availableBytes: reading.sample.memory.availableBytes, measurement: "phys_footprint", reason: reading.gone ? "the stuck process exited" : "the memory was freed late" });
    return true;
  }
  return false;
}
