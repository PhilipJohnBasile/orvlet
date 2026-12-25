// The user's explicit commands to the lease broker (specs/unified-memory-lease-broker.md):
// enroll an engine, change or remove an enrollment, change settings, Hold, Release and Start.
// Every request is validated here, in Main, whatever the renderer sent.
import { randomBytes, randomUUID } from "node:crypto";
import {
  MEMORY_LEASE_HOLD_ENGINE_ID,
  defaultMemoryLeaseUnloadMethod,
  memoryLeaseEnrollRequestSchema,
  memoryLeaseHoldRequestSchema,
  memoryLeaseIdRequestSchema,
  memoryLeaseReleaseRequestSchema,
  memoryLeaseSettingsSchema,
  memoryLeaseUpdateEnrollmentRequestSchema,
  memoryLeaseUpdateSettingsRequestSchema,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEvent,
  type MemoryLeaseSettings,
} from "@orvlet/shared/memory-lease-broker";
import type { StartedEngineProcess } from "./memoryLeaseDrain.js";
import { identityOf, type MemorySample } from "./memoryLeaseSampling.js";
import type { BrokerCounts, BrokerLease, BrokerWaiter } from "./memoryLeaseStatusView.js";

export function createMemoryLeaseCounts(): BrokerCounts {
  return { requests: 0, grants: 0, handoffs: 0, drains: 0, stuck: 0, refusals: 0, unprotected: 0, signals: 0, releasedForHandoff: 0 };
}

export type HoldWaiter = Omit<BrokerWaiter, "resolve" | "timer" | "reason" | "rank">;

export interface EnrollmentCommandDeps {
  now(): number;
  log(event: Omit<MemoryLeaseEvent, "seq" | "at">): Promise<unknown>;
  persist(): Promise<void>;
  publish(): void;
  schedule(): void;
  getSettings(): MemoryLeaseSettings;
  setSettings(next: MemoryLeaseSettings): void;
  getEnrollments(): readonly MemoryLeaseEnrollment[];
  setEnrollments(next: MemoryLeaseEnrollment[]): void;
  readonly leases: BrokerLease[];
  readonly started: Map<string, StartedEngineProcess>;
  readonly counts: BrokerCounts;
  spawnEngine?: ((argv: readonly string[]) => import("./memoryLeaseSpawn.js").SpawnedEngine | Promise<import("./memoryLeaseSpawn.js").SpawnedEngine>) | undefined;
  sample(): Promise<MemorySample>;
  enqueueHold(waiter: HoldWaiter): void;
}

export type EnrollmentCommands = ReturnType<typeof createEnrollmentCommands>;

export function createEnrollmentCommands(deps: EnrollmentCommandDeps) {
  const changed = async () => {
    await deps.persist();
    deps.publish();
    deps.schedule();
  };
  const find = (id: string): MemoryLeaseEnrollment => {
    const enrollment = deps.getEnrollments().find((entry) => entry.id === id);
    if (!enrollment) throw new Error("That engine is not enrolled.");
    return enrollment;
  };
  return {
    async enroll(raw: unknown): Promise<void> {
      const request = memoryLeaseEnrollRequestSchema.parse(raw);
      const current = deps.getEnrollments();
      if (current.some((entry) => entry.baseUrl === request.baseUrl)) throw new Error("An engine at this address is already enrolled.");
      if (current.length >= 32) throw new Error("At most 32 engines can be enrolled.");
      const enrollment: MemoryLeaseEnrollment = {
        id: `ext-${randomBytes(6).toString("hex")}`,
        label: request.label,
        runtime: request.runtime,
        baseUrl: request.baseUrl,
        unloadMethod: request.unloadMethod ?? defaultMemoryLeaseUnloadMethod(request.runtime),
        ...(request.startCommand ? { startCommand: request.startCommand } : {}),
        rank: Math.max(deps.getSettings().orvletEngineRank, ...current.map((entry) => entry.rank)) + 1,
        enrolledAt: deps.now(),
      };
      deps.setEnrollments([...current, enrollment]);
      await deps.log({ type: "enroll", engineId: enrollment.id, engineLabel: enrollment.label, method: enrollment.unloadMethod, reason: `${enrollment.runtime} at ${enrollment.baseUrl}` });
      await changed();
    },
    async updateEnrollment(raw: unknown): Promise<void> {
      const request = memoryLeaseUpdateEnrollmentRequestSchema.parse(raw);
      const existing = find(request.id);
      const { startCommand: _start, ...rest } = existing;
      const next: MemoryLeaseEnrollment = {
        ...rest,
        ...(request.label ? { label: request.label } : {}),
        ...(request.unloadMethod ? { unloadMethod: request.unloadMethod } : {}),
        ...(request.rank !== undefined ? { rank: request.rank } : {}),
        ...(request.startCommand === null ? {} : request.startCommand ? { startCommand: request.startCommand } : existing.startCommand ? { startCommand: existing.startCommand } : {}),
      };
      deps.setEnrollments(deps.getEnrollments().map((entry) => (entry.id === next.id ? next : entry)));
      await deps.log({ type: "enroll", engineId: next.id, engineLabel: next.label, method: next.unloadMethod, reason: "enrollment changed" });
      await changed();
    },
    async unenroll(raw: unknown): Promise<void> {
      const { id } = memoryLeaseIdRequestSchema.parse(raw);
      const enrollment = find(id);
      if (deps.leases.some((lease) => lease.engineId === id && lease.state !== "active")) {
        throw new Error("This engine is releasing memory now; remove it when the release finishes.");
      }
      // Its leases end without an unload: removing an enrollment never touches the engine.
      for (const lease of deps.leases.filter((entry) => entry.engineId === id)) deps.leases.splice(deps.leases.indexOf(lease), 1);
      deps.started.delete(id);
      deps.setEnrollments(deps.getEnrollments().filter((entry) => entry.id !== id));
      await deps.log({ type: "unenroll", engineId: id, engineLabel: enrollment.label });
      await changed();
    },
    async updateSettings(raw: unknown): Promise<void> {
      const patch = memoryLeaseUpdateSettingsRequestSchema.parse(raw);
      const next = memoryLeaseSettingsSchema.parse({ ...deps.getSettings(), ...patch });
      deps.setSettings(next);
      await deps.log({ type: "settings", reason: Object.keys(patch).join(", ") || "no change" });
      await changed();
    },
    async hold(raw: unknown): Promise<void> {
      const request = memoryLeaseHoldRequestSchema.parse(raw);
      let holdProcess: { pid: number; startTime: string } | undefined;
      if (request.pid !== undefined) {
        const identity = identityOf(await deps.sample(), request.pid);
        if (!identity) throw new Error(`No process with PID ${request.pid} is running.`);
        holdProcess = { pid: identity.pid, startTime: identity.startTime };
      }
      const at = deps.now();
      deps.enqueueHold({
        id: randomUUID(),
        engineId: MEMORY_LEASE_HOLD_ENGINE_ID,
        model: request.label,
        priority: "hold",
        sizeBytes: request.sizeBytes,
        sizeSource: "requested",
        requestedAt: at,
        label: request.label,
        expiresAt: at + request.timeoutMs,
        ...(holdProcess ? { holdProcess } : {}),
      });
      deps.publish();
    },
    async release(raw: unknown): Promise<void> {
      const { leaseId } = memoryLeaseReleaseRequestSchema.parse(raw);
      const lease = deps.leases.find((entry) => entry.id === leaseId);
      if (!lease || lease.priority !== "hold") throw new Error("Only a Hold can be released here.");
      deps.leases.splice(deps.leases.indexOf(lease), 1);
      await deps.log({ type: "release", leaseId, engineId: MEMORY_LEASE_HOLD_ENGINE_ID, engineLabel: lease.label ?? "Hold", priority: "hold", sizeBytes: lease.sizeBytes, reason: "released by the user" });
      await changed();
    },
    /** Runs the user's own start command for an enrolled engine; only such a process may later be signalled. */
    async startEngine(raw: unknown): Promise<void> {
      const { id } = memoryLeaseIdRequestSchema.parse(raw);
      const enrollment = find(id);
      if (!enrollment.startCommand) throw new Error("This engine has no start command.");
      if (!deps.spawnEngine) throw new Error("Starting engines is not available here.");
      if (deps.started.has(id)) throw new Error("Orvlet already started this engine.");
      const child = await deps.spawnEngine(enrollment.startCommand);
      let exited = false;
      let record: StartedEngineProcess | undefined;
      child.onExit(() => {
        exited = true;
        if (record && deps.started.get(id) === record) deps.started.delete(id);
        deps.publish();
      });
      deps.publish();
      const identity = identityOf(await deps.sample(), child.pid);
      if (!identity || exited) throw new Error("The engine exited right after it started.");
      record = {
        identity,
        signal: (signal) => {
          deps.counts.signals += 1;
          return child.signal(signal);
        },
      };
      deps.started.set(id, record);
      await deps.log({ type: "engine-start", engineId: id, engineLabel: enrollment.label, pid: identity.pid, processName: identity.name, reason: "started from the user's start command" });
      await changed();
    },
  };
}
