// The unified-memory lease broker (specs/unified-memory-lease-broker.md, ledger row 1628).
// Main owns it: it is the single owner of lease state. Hosts ask for leases over the engine bridge
// and windows read status over IPC; nothing else keeps a second copy. Decisions run one at a time
// on one promise chain; drains run beside it and report back through it.
import { randomUUID } from "node:crypto";
import {
  MEMORY_LEASE_HOLD_ENGINE_ID,
  MEMORY_LEASE_ORVLET_ENGINE_ID,
  memoryLeaseHostRequestSchema,
  memoryLeasePriorityRank,
  normalizeMemoryLeaseBaseUrl,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEvent,
  type MemoryLeaseHostResult,
  type MemoryLeaseRequestPriority,
  type MemoryLeaseSettings,
  type MemoryLeaseStatus,
  type MemoryLeaseUnleasedHolderView,
} from "@orvlet/shared/memory-lease-broker";
import { createEnrollmentCommands, createMemoryLeaseCounts, type HoldWaiter } from "./memoryLeaseCommands.js";
import { drainLease, type DrainContext, type StartedEngineProcess } from "./memoryLeaseDrain.js";
import type { LeaseEngineAdapter } from "./memoryLeaseEngines.js";
import { decide, type PolicyLease } from "./memoryLeasePolicy.js";
import type { MemoryLeaseProbe } from "./memoryLeaseProbe.js";
import { createSampler, engineFootprint, type MemorySample } from "./memoryLeaseSampling.js";
import { buildMemoryLeaseStatus, toPersistedLease, type BrokerLease, type BrokerWaiter } from "./memoryLeaseStatusView.js";
import type { MemoryLeaseEventLog, MemoryLeaseStore } from "./memoryLeaseStore.js";
import { runLeaseUpkeep } from "./memoryLeaseUpkeep.js";

const DEFAULT_ESTIMATE_BYTES = 4 * 1024 ** 3;
const BUSY_GRACE_MS = 10_000;
const WAIT_TIMEOUT_MS = 150_000;
const TICK_MS = 1_000;
const IDLE_TICK_MS = 30_000;

export interface MemoryLeaseBrokerOptions {
  readonly store: MemoryLeaseStore;
  readonly log: MemoryLeaseEventLog;
  readonly probe: MemoryLeaseProbe;
  readonly orvletEngine?: LeaseEngineAdapter;
  adapterFor(enrollment: MemoryLeaseEnrollment): LeaseEngineAdapter;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onStatus?: (status: MemoryLeaseStatus) => void;
  readonly waitTimeoutMs?: number;
  readonly busyGraceMs?: number;
  /** Starts an enrolled engine's user-supplied start command (explicit user action only). */
  readonly spawnEngine?: (argv: readonly string[]) => import("./memoryLeaseSpawn.js").SpawnedEngine | Promise<import("./memoryLeaseSpawn.js").SpawnedEngine>;
  readonly startCommandUnavailableReason?: (argv: readonly string[]) => Promise<string | undefined>;
  /** PIDs the unleased-holder report skips (Orvlet's own processes). */
  readonly ownPids?: () => ReadonlySet<number>;
  /** Automatic ticks; tests drive `evaluate()` directly with `false`. */
  readonly autoTick?: boolean;
}

export type MemoryLeaseBroker = ReturnType<typeof createMemoryLeaseBroker>;

export function createMemoryLeaseBroker(options: MemoryLeaseBrokerOptions) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const busyGraceMs = options.busyGraceMs ?? BUSY_GRACE_MS;
  const sampler = createSampler(options.probe, now);
  const disposed = new AbortController();
  const adapters = new Map<string, LeaseEngineAdapter>();
  const started = new Map<string, StartedEngineProcess>();
  const leases: BrokerLease[] = [];
  const waiters: BrokerWaiter[] = [];
  const firstSeen = new Map<string, number>();
  const counts = createMemoryLeaseCounts();
  const view = {
    unleased: [] as MemoryLeaseUnleasedHolderView[],
    resident: new Map<string, readonly string[] | undefined>(),
    busy: new Set<string>(),
    lastSample: undefined as MemorySample | undefined,
    settlingUntil: undefined as number | undefined,
    error: undefined as string | undefined,
  };
  let settings!: MemoryLeaseSettings;
  let enrollments: MemoryLeaseEnrollment[] = [];
  let ready = false;
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let statusRevision = 0;

  const log = (event: Omit<MemoryLeaseEvent, "seq" | "at">) => options.log.append(event);
  const label = (engineId: string): string =>
    engineId === MEMORY_LEASE_ORVLET_ENGINE_ID ? "Orvlet Engine" : engineId === MEMORY_LEASE_HOLD_ENGINE_ID ? "Hold" : enrollments.find((entry) => entry.id === engineId)?.label ?? engineId;
  const engineRank = (engineId: string): number =>
    engineId === MEMORY_LEASE_ORVLET_ENGINE_ID ? settings.orvletEngineRank : enrollments.find((entry) => entry.id === engineId)?.rank ?? 1000;
  const adapter = (engineId: string): LeaseEngineAdapter | undefined =>
    engineId === MEMORY_LEASE_ORVLET_ENGINE_ID ? options.orvletEngine : adapters.get(engineId);
  /** The broker engages once an external engine is enrolled or a Hold exists; before that it never samples. */
  const engaged = () => enrollments.length > 0 || leases.length > 0 || waiters.length > 0;

  const persist = () => options.store.save({ settings, enrollments, leases: leases.map(toPersistedLease) });
  const status = async (): Promise<MemoryLeaseStatus> => {
    const revision = statusRevision;
    const selected = enrollments;
    const startCommandReasons = new Map<string, string>();
    for (const enrollment of selected) {
      if (!enrollment.startCommand || !options.startCommandUnavailableReason) continue;
      try {
        const reason = await options.startCommandUnavailableReason(enrollment.startCommand);
        if (reason) startCommandReasons.set(enrollment.id, reason);
      } catch {
        startCommandReasons.set(enrollment.id, "The saved start command could not be verified.");
      }
    }
    if (selected !== enrollments || revision !== statusRevision) return status();
    return buildMemoryLeaseStatus({
      ready, settings, enrollments, startCommandReasons, adapters, started, resident: view.resident, leases, waiters, unleased: view.unleased, counts,
      events: options.log.recent(), now: now(), busy: view.busy, label,
      ...(options.orvletEngine ? { orvletEngine: options.orvletEngine } : {}),
      ...(view.lastSample ? { lastSample: view.lastSample } : {}),
      ...(view.settlingUntil !== undefined ? { settlingUntil: view.settlingUntil } : {}),
      ...(view.error ? { error: view.error } : {}),
    });
  };
  const publish = () => {
    ++statusRevision;
    if (!options.onStatus || publishTimer) return;
    publishTimer = setTimeout(() => {
      publishTimer = undefined;
      const revision = statusRevision;
      void status().then((next) => { if (!disposed.signal.aborted && revision === statusRevision) options.onStatus?.(next); }).catch((error: unknown) => {
        view.error = error instanceof Error ? error.message : String(error);
      });
    }, 100);
    publishTimer.unref?.();
  };

  const isBusy = async (lease: BrokerLease): Promise<boolean> => {
    const engine = adapter(lease.engineId);
    if ((engine ? await engine.busy().catch(() => undefined) : undefined) === true) return true;
    const grace = engine?.boundary === "grace-period" ? Math.max(settings.drainGraceMs, busyGraceMs) : busyGraceMs;
    return now() - lease.lastUsedAt < grace;
  };
  const drainContext = (lease: BrokerLease, engine: LeaseEngineAdapter): DrainContext => ({
    adapter: engine, now, sleep, settings: () => settings, sample: (fresh) => sampler.sample(fresh), log,
    busy: () => isBusy(lease), engineLabel: label(lease.engineId), started: () => started.get(lease.engineId), signal: disposed.signal,
  });
  const removeLease = (lease: BrokerLease) => {
    const index = leases.indexOf(lease);
    if (index >= 0) leases.splice(index, 1);
  };

  const startDrain = (lease: BrokerLease, reason: string) => {
    const engine = adapter(lease.engineId);
    if (!engine || lease.state !== "active") return;
    lease.state = "draining";
    lease.reason = reason;
    counts.drains += 1;
    void log({ type: "drain", leaseId: lease.id, engineId: lease.engineId, engineLabel: label(lease.engineId), model: lease.model, priority: lease.priority, sizeBytes: lease.sizeBytes, method: engine.unloadMethod, reason: `${reason}; boundary: ${engine.boundary === "grace-period" ? `${Math.round(settings.drainGraceMs / 1000)} s grace after its last request` : engine.boundary}` });
    void drainLease(lease, drainContext(lease, engine))
      .then((outcome) => {
        if (outcome === "released") {
          removeLease(lease);
          counts.releasedForHandoff += 1;
        } else counts.stuck += 1;
      })
      .catch((error: unknown) => {
        lease.state = "stuck";
        lease.reason = `drain failed: ${error instanceof Error ? error.message : String(error)}`;
        counts.stuck += 1;
      })
      .finally(() => {
        void persist();
        schedule();
      });
  };

  const policyLease = (lease: BrokerLease, busy: boolean): PolicyLease => ({
    id: lease.id, engineId: lease.engineId, engineLabel: lease.label ?? label(lease.engineId), model: lease.model, priority: lease.priority,
    sizeBytes: lease.sizeBytes, sizeSource: lease.sizeSource, state: lease.state, grantedAt: lease.grantedAt, lastUsedAt: lease.lastUsedAt,
    busy, pendingLoad: lease.priority !== "hold" && !lease.seenResident, engineRank: engineRank(lease.engineId),
    ...(lease.label ? { label: lease.label } : {}), ...(lease.reason ? { reason: lease.reason } : {}),
  });

  const grant = async (waiter: BrokerWaiter, sample: MemorySample, roots: Map<string, number | undefined>, contested: boolean, reason?: string, replaces?: string) => {
    const index = waiters.indexOf(waiter);
    if (index < 0) return; // It timed out while this decision ran.
    waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    const replaced = replaces ? leases.find((lease) => lease.id === replaces) : undefined;
    if (replaced) removeLease(replaced);
    const engine = adapter(waiter.engineId);
    const footprint = engineFootprint(sample, roots.get(waiter.engineId) ?? (await engine?.rootPid().catch(() => undefined)));
    const at = now();
    const keepsBoth = replaced !== undefined && waiter.engineId !== MEMORY_LEASE_ORVLET_ENGINE_ID;
    const lease: BrokerLease = {
      id: waiter.id, engineId: waiter.engineId, model: waiter.model, priority: waiter.priority,
      sizeBytes: waiter.sizeBytes + (keepsBoth ? replaced.sizeBytes : 0), sizeSource: waiter.sizeSource,
      grantedAt: at, lastUsedAt: at, state: "active", contested, seenResident: false,
      ...(footprint ? { baselineFootprintBytes: footprint.bytes, process: footprint.identity } : {}),
      ...(waiter.expiresAt !== undefined ? { expiresAt: waiter.expiresAt } : {}),
      ...(waiter.label ? { label: waiter.label } : {}),
      ...(waiter.holdProcess ? { holdProcess: waiter.holdProcess } : {}),
      ...(reason ? { reason } : {}),
    };
    leases.push(lease);
    counts.grants += 1;
    const handoff = counts.releasedForHandoff > 0;
    if (handoff) {
      counts.handoffs += 1;
      counts.releasedForHandoff = 0;
    }
    const unleasedBytes = view.unleased.reduce((sum, holder) => sum + holder.footprintBytes, 0);
    await log({
      type: waiter.priority === "hold" ? "hold" : "grant", leaseId: lease.id, engineId: lease.engineId, engineLabel: waiter.label ?? label(lease.engineId),
      model: lease.model, priority: lease.priority, sizeBytes: lease.sizeBytes, availableBytes: sample.memory.availableBytes, unleasedBytes, contested,
      waitedMs: at - waiter.requestedAt, measurement: "phys_footprint",
      ...(footprint ? { footprintBeforeBytes: footprint.bytes, pid: footprint.identity.pid } : {}),
      ...(reason ? { reason } : handoff ? { reason: "handoff after measured release" } : {}),
    });
    void persist();
    waiter.resolve({ outcome: "granted", leaseId: lease.id, contested, waitedMs: at - waiter.requestedAt, ...(reason ? { reason } : {}) });
  };

  const upkeep = (sample: MemorySample) =>
    runLeaseUpkeep({
      sample, leases, enrollments, adapter, label, log, now, busyGraceMs, settings, firstSeen, view, uid: options.probe.uid,
      isBusy, removeLease, drainContext, ...(options.ownPids ? { ownPids: options.ownPids } : {}),
    });

  const evaluateOnce = async () => {
    if (!ready || disposed.signal.aborted || !engaged()) return;
    const sample = await sampler.sample(true);
    view.lastSample = sample;
    const roots = await upkeep(sample);
    waiters.sort((a, b) => b.rank - a.rank || engineRank(a.engineId) - engineRank(b.engineId) || a.requestedAt - b.requestedAt);
    while (waiters.length > 0) {
      const head = waiters[0]!;
      const busyFlags = await Promise.all(leases.map((lease) => isBusy(lease)));
      view.busy = new Set(leases.filter((_, index) => busyFlags[index]).map((lease) => lease.id));
      const decision = decide({
        now: now(), leases: leases.map((lease, index) => policyLease(lease, busyFlags[index]!)),
        request: { engineId: head.engineId, engineLabel: head.label ?? label(head.engineId), model: head.model, priority: head.priority, sizeBytes: head.sizeBytes, engineRank: engineRank(head.engineId), replacesOwnModel: head.engineId === MEMORY_LEASE_ORVLET_ENGINE_ID },
        availableBytes: sample.memory.availableBytes, headroomBytes: settings.headroomBytes, pingPongWindowMs: settings.pingPongWindowMs,
        unleasedBytes: view.unleased.reduce((sum, holder) => sum + holder.footprintBytes, 0), settling: view.settlingUntil !== undefined,
      });
      if (decision.kind === "grant") {
        await grant(head, sample, roots, decision.contested, decision.reason, decision.replaces);
        continue;
      }
      if (decision.kind === "drain") {
        for (const id of decision.leaseIds) startDrain(leases.find((lease) => lease.id === id)!, `for ${head.label ?? label(head.engineId)} (${head.priority}, ${head.model})`);
      }
      if (head.reason !== decision.reason) {
        head.reason = decision.reason;
        await log({ type: "wait", leaseId: head.id, engineId: head.engineId, engineLabel: head.label ?? label(head.engineId), model: head.model, priority: head.priority, sizeBytes: head.sizeBytes, availableBytes: sample.memory.availableBytes, reason: decision.reason });
      }
      for (const waiter of waiters.slice(1)) waiter.reason = `Queued behind ${head.label ?? label(head.engineId)} (${head.priority}).`;
      break;
    }
  };

  const evaluate = (): Promise<void> => {
    chain = chain
      .then(evaluateOnce)
      .catch((error: unknown) => {
        view.error = error instanceof Error ? error.message : String(error);
      })
      .finally(publish);
    return chain;
  };

  function schedule(delay = 0) {
    if (options.autoTick === false || disposed.signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void evaluate().then(() => {
        const active = waiters.length > 0 || leases.some((lease) => lease.state !== "active" || lease.dueBack || lease.priority === "hold");
        if (active) schedule(TICK_MS);
        else if (leases.length > 0) schedule(IDLE_TICK_MS);
      });
    }, delay);
    timer.unref?.();
  }

  const enqueue = (waiter: HoldWaiter): Promise<MemoryLeaseHostResult> =>
    new Promise((resolve) => {
      const entry: BrokerWaiter = { ...waiter, reason: "Deciding…", rank: memoryLeasePriorityRank(waiter.priority), resolve, timer: undefined };
      entry.timer = setTimeout(() => {
        if (!waiters.includes(entry)) return;
        waiters.splice(waiters.indexOf(entry), 1);
        counts.refusals += 1;
        const waitedMs = now() - entry.requestedAt;
        void log({ type: "refusal", leaseId: entry.id, engineId: entry.engineId, engineLabel: entry.label ?? label(entry.engineId), model: entry.model, priority: entry.priority, waitedMs, reason: entry.reason });
        resolve({ outcome: "refused", reason: entry.reason, waitedMs });
        publish();
      }, waiter.priority === "hold" ? Math.max(options.waitTimeoutMs ?? WAIT_TIMEOUT_MS, (waiter.expiresAt ?? 0) - now()) : options.waitTimeoutMs ?? WAIT_TIMEOUT_MS);
      entry.timer.unref?.();
      waiters.push(entry);
      void evaluate();
      schedule(TICK_MS);
    });

  /** A workload's request before a model request: the engine's own lease, renewed or decided. */
  const acquire = async (request: { engineId: string; model: string; priority: MemoryLeaseRequestPriority }): Promise<MemoryLeaseHostResult> => {
    const engine = adapter(request.engineId);
    if (!engine) return { outcome: "not-enrolled" };
    if (!engaged()) return { outcome: "not-enrolled", reason: "No external engine is enrolled; the Orvlet Engine admits under its own governor." };
    counts.requests += 1;
    const own = leases.find((lease) => lease.engineId === request.engineId && lease.state === "active" && !lease.dueBack);
    if (own && engine.sameModel(own.model, request.model) && !waiters.some((waiter) => waiter.engineId === request.engineId)) {
      // The engine already holds this model under a lease: renew it without a new decision.
      own.lastUsedAt = now();
      own.priority = request.priority;
      publish();
      return { outcome: "granted", leaseId: own.id, contested: own.contested, waitedMs: 0 };
    }
    const estimate = await engine.estimate(request.model).catch(() => undefined);
    const id = randomUUID();
    const sizeBytes = estimate?.sizeBytes ?? DEFAULT_ESTIMATE_BYTES;
    await log({ type: "request", leaseId: id, engineId: request.engineId, engineLabel: label(request.engineId), model: request.model, priority: request.priority, sizeBytes, reason: `size from ${estimate?.source === "engine-claim" ? "the engine's own report" : estimate ? "the model's file size" : "the default estimate"}` });
    return enqueue({ id, engineId: request.engineId, model: request.model, priority: request.priority, sizeBytes, sizeSource: estimate?.source ?? "estimate", requestedAt: now() });
  };

  const commands = createEnrollmentCommands({
    now, log, persist, publish, schedule: () => schedule(), counts, leases, started, spawnEngine: options.spawnEngine,
    getSettings: () => settings,
    setSettings: (next) => {
      settings = next;
    },
    getEnrollments: () => enrollments,
    setEnrollments: (next) => {
      enrollments = next;
      adapters.clear();
      for (const enrollment of enrollments) adapters.set(enrollment.id, options.adapterFor(enrollment));
    },
    sample: () => sampler.sample(true),
    enqueueHold: (waiter) => {
      counts.requests += 1;
      void log({ type: "request", leaseId: waiter.id, engineId: MEMORY_LEASE_HOLD_ENGINE_ID, engineLabel: waiter.label ?? "Hold", priority: "hold", sizeBytes: waiter.sizeBytes, reason: "Hold requested by the user" });
      void enqueue(waiter);
    },
  });
  const command = <A extends unknown[]>(run: (...args: A) => Promise<void>) => async (...args: A): Promise<MemoryLeaseStatus> => {
    await run(...args);
    return status();
  };

  return {
    async start() {
      const loaded = await options.store.load();
      settings = loaded.settings;
      enrollments = loaded.enrollments;
      for (const enrollment of enrollments) adapters.set(enrollment.id, options.adapterFor(enrollment));
      for (const persisted of loaded.leases) {
        const isHold = persisted.priority === "hold";
        if (isHold ? persisted.expiresAt !== undefined && persisted.expiresAt <= now() : !adapter(persisted.engineId)) continue;
        leases.push({ ...persisted, lastUsedAt: persisted.grantedAt, state: "active", contested: false, seenResident: isHold, ...(isHold ? { reattached: true } : { dueBack: true, persisted }) });
      }
      if (leases.some((lease) => lease.dueBack)) view.settlingUntil = now() + settings.settleWindowMs;
      ready = true;
      await evaluate();
      if (leases.length > 0) schedule(TICK_MS);
    },
    /** A window Host's request before a model request; never throws (fails open as unprotected). */
    async acquireForHost(raw: unknown): Promise<MemoryLeaseHostResult> {
      const parsed = memoryLeaseHostRequestSchema.safeParse(raw);
      if (!parsed.success) return { outcome: "unprotected", reason: "The lease request was not valid." };
      const request = parsed.data;
      if (!ready) {
        counts.unprotected += 1;
        return { outcome: "unprotected", reason: "The memory lease broker is not running." };
      }
      let engineId = MEMORY_LEASE_ORVLET_ENGINE_ID;
      if (request.engine.kind === "endpoint") {
        const baseUrl = normalizeMemoryLeaseBaseUrl(request.engine.baseUrl);
        const enrollment = baseUrl ? enrollments.find((entry) => entry.baseUrl === baseUrl) : undefined;
        if (!enrollment) return { outcome: "not-enrolled" };
        engineId = enrollment.id;
      }
      try {
        return await acquire({ engineId, model: request.model, priority: request.priority });
      } catch (error) {
        counts.unprotected += 1;
        const reason = `The broker could not decide: ${error instanceof Error ? error.message : String(error)}`;
        await log({ type: "unprotected", engineId, engineLabel: label(engineId), model: request.model, priority: request.priority, reason });
        return { outcome: "unprotected", reason };
      }
    },
    acquire,
    enroll: command(commands.enroll),
    updateEnrollment: command(commands.updateEnrollment),
    unenroll: command(commands.unenroll),
    updateSettings: command(commands.updateSettings),
    hold: command(commands.hold),
    release: command(commands.release),
    startEngine: command(commands.startEngine),
    /** A fresh sample for the Resources view, taken on the decision chain. */
    async status(): Promise<MemoryLeaseStatus> {
      if (ready) {
        chain = chain
          .then(async () => {
            view.lastSample = await sampler.sample();
            await upkeep(view.lastSample);
          })
          .catch((error: unknown) => {
            view.error = error instanceof Error ? error.message : String(error);
          });
        await chain;
      }
      return status();
    },
    evaluate,
    /** Manager admission changes invalidate only the derived launch availability projection. */
    refreshStartCommands() { publish(); },
    /** Main quits: persist leases for re-attach and end waits as unprotected; nothing is unloaded. */
    async dispose() {
      disposed.abort();
      if (timer) clearTimeout(timer);
      if (publishTimer) clearTimeout(publishTimer);
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve({ outcome: "unprotected", reason: "Orvlet is quitting." });
      }
      await chain.catch(() => undefined);
      await persist();
    },
  };
}
