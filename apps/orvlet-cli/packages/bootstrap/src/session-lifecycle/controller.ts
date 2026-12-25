import type { OrvletWorkspaceRef } from "@orvlet/shared";

export type SessionLifecycleState = "unloaded" | "starting" | "ready" | "stopping" | "faulted";
export type SessionLifecycleOperation = "ensureReady" | "stop" | "restart";

export interface SessionLifecycleFailure {
  operation: SessionLifecycleOperation;
  code: string;
  message: string;
}

export interface SessionLifecycleSnapshot {
  sessionId: string;
  state: SessionLifecycleState;
  generation: number;
  revision: number;
  lastError: SessionLifecycleFailure | null;
  faultedAt?: number;
}

export interface SessionLifecycleResetFaultOptions {
  /** Immediately start the session after clearing the fault latch. */
  restart?: boolean;
  workspace?: OrvletWorkspaceRef;
}

/** Manages in-process runtime instances for sessions without creating or deleting durable sessions. */
export interface SessionLifecycle {
  getState(sessionId: string): Promise<SessionLifecycleSnapshot>;
  ensureReady(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void>;
  stop(sessionId: string): Promise<void>;
  restart(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void>;
  resetFault(sessionId: string, options?: SessionLifecycleResetFaultOptions): Promise<void>;
}

/** Host side effects injected into the lifecycle state machine. */
export interface SessionLifecycleHost {
  exists(sessionId: string): Promise<boolean>;
  hasRuntime(sessionId: string): boolean;
  validateActivation(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void>;
  activate(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void>;
  assertCanStop(sessionId: string): void;
  /** Optional drain hook run before release so subagents, workflows, and scoped resources settle before store close. */
  drain?(sessionId: string, options?: { initializationFailed?: boolean }): Promise<void>;
  release(sessionId: string, initializationFailed?: boolean): Promise<void>;
  /** Optional host cleanup invoked during explicit fault recovery before clearing the faulted latch. */
  recoverFault?(sessionId: string): Promise<void>;
  onOperationSettled?(sessionId: string): void;
  onChange?(snapshot: SessionLifecycleSnapshot): void;
  now?(): number;
}

export class SessionLifecycleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SessionLifecycleError";
  }
}

interface LifecycleFlight {
  operation: SessionLifecycleOperation;
  promise: Promise<void>;
  workspace?: OrvletWorkspaceRef;
}

export interface SessionCloseGuard {
  waitForIdle(): Promise<void>;
  assertIdle(): void;
}

interface LifecycleEntry {
  recovering?: boolean;
  snapshot: SessionLifecycleSnapshot;
  flight?: LifecycleFlight;
  restartWorkspace?: OrvletWorkspaceRef;
  restartAfterStartup?: Promise<void>;
  idleRestart?: Promise<void>;
}

const canonicalWorkspaceKey = (workspace: OrvletWorkspaceRef): string =>
  workspace.workspaceIdentity?.trim() || workspace.workspaceKey || workspace.workspacePath;

function workspacesConflict(a: OrvletWorkspaceRef, b: OrvletWorkspaceRef): boolean {
  return (
    canonicalWorkspaceKey(a) !== canonicalWorkspaceKey(b) ||
    a.workspacePath !== b.workspacePath ||
    (a.workspaceIdentity?.trim() || "") !== (b.workspaceIdentity?.trim() || "") ||
    (a.remoteSessionId ?? "") !== (b.remoteSessionId ?? "")
  );
}

/**
 * Single lifecycle owner per session across activation, partial-failure cleanup, true drain,
 * full restarts, and fault-latch isolation.
 */
export class SessionLifecycleController implements SessionLifecycle {
  private readonly entries = new Map<string, LifecycleEntry>();

  constructor(private readonly host: SessionLifecycleHost) {}

  isStopping(sessionId: string): boolean {
    return this.entries.get(sessionId)?.snapshot.state === "stopping";
  }

  async waitForStop(sessionId: string): Promise<void> {
    const flight = this.entries.get(sessionId)?.flight;
    if (flight?.operation === "stop") await flight.promise;
    if (this.isFaulted(sessionId)) {
      throw new SessionLifecycleError("recoveryRequired", "Session runtime is faulted and requires explicit resetFault recovery");
    }
  }

  isFaulted(sessionId: string): boolean {
    return this.entries.get(sessionId)?.snapshot.state === "faulted";
  }

  /** Synchronous readiness check for residency/protocol adapters; never queries or starts durable sessions. */
  isReady(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    if (entry?.idleRestart || entry?.restartAfterStartup) return false;
    return (entry?.snapshot.state ?? this.initialSnapshot(sessionId).state) === "ready";
  }

  /** Reconciles an externally attached runtime (`create`/`resume`/`fork`) from `unloaded` back to `ready` without clearing faults or active flights. */
  syncAttachedRuntime(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.flight || entry.restartAfterStartup || entry.idleRestart) return;
    if (entry.snapshot.state === "unloaded" && this.host.hasRuntime(sessionId)) {
      entry.snapshot.generation += 1;
      this.transition(sessionId, "ready");
    }
  }

  /** Non-mutating synchronous snapshot read for diagnostics and residency guards. */
  getSnapshotSync(sessionId: string): SessionLifecycleSnapshot {
    const snapshot = this.entries.get(sessionId)?.snapshot ?? this.initialSnapshot(sessionId);
    return { ...snapshot, lastError: snapshot.lastError ? { ...snapshot.lastError } : null };
  }

  /** Claims an automatic idle restart only while ready and idle; no await between check and flight reservation. */
  restartIdle(sessionId: string): Promise<void> | undefined {
    const entry = this.entry(sessionId);
    if (entry.flight || !this.isReady(sessionId)) return undefined;
    const flight = this.restart(sessionId).finally(() => {
      entry.idleRestart = undefined;
    });
    entry.idleRestart = flight;
    return flight;
  }

  idleRestartInProgress(sessionId: string): Promise<void> | undefined {
    return this.entries.get(sessionId)?.idleRestart;
  }

  async getState(sessionId: string): Promise<SessionLifecycleSnapshot> {
    await this.assertExists(sessionId);
    return this.getSnapshotSync(sessionId);
  }

  ensureReady(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void> {
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    if (entry.restartAfterStartup) {
      return this.join(sessionId, entry.restartAfterStartup, entry.restartWorkspace, workspace);
    }
    if (entry.flight?.operation === "stop") {
      return entry.flight.promise.then(() => this.ensureReady(sessionId, workspace));
    }
    return this.run(
      sessionId,
      "ensureReady",
      async () => {
        await this.assertExists(sessionId);
        await this.host.validateActivation(sessionId, workspace);
        if (entry.snapshot.state !== "ready") {
          await this.activate(sessionId, () => this.host.activate(sessionId, workspace));
        }
      },
      workspace,
    );
  }

  /** Internal initialization path for create/fork/resume where the caller owns existence semantics. */
  initialize(
    sessionId: string,
    activate: () => Promise<void>,
    workspace?: OrvletWorkspaceRef,
    kind: "create" | "restore" = "restore",
  ): Promise<void> {
    const entry = this.entry(sessionId);
    if (entry.flight?.operation === "stop") {
      return entry.flight.promise.then(() => this.initialize(sessionId, activate, workspace, kind));
    }
    return this.run(
      sessionId,
      "ensureReady",
      async () => {
        if (workspace && kind === "restore") await this.host.validateActivation(sessionId, workspace);
        if (entry.snapshot.state !== "ready") await this.activate(sessionId, activate);
      },
      workspace,
    );
  }

  stop(sessionId: string): Promise<void> {
    return this.run(sessionId, "stop", async () => {
      await this.assertExists(sessionId);
      this.host.assertCanStop(sessionId);
      await this.drainAndRelease(sessionId, () => this.host.release(sessionId), false);
    });
  }

  restart(sessionId: string, workspace?: OrvletWorkspaceRef): Promise<void> {
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    if (entry.restartAfterStartup) {
      return this.join(sessionId, entry.restartAfterStartup, entry.restartWorkspace, workspace);
    }
    if (entry.flight?.operation === "ensureReady") {
      const afterStartup = () => {
        entry.restartAfterStartup = undefined;
        entry.restartWorkspace = undefined;
        return this.restart(sessionId, workspace);
      };
      entry.restartWorkspace = workspace;
      entry.restartAfterStartup = entry.flight.promise.then(afterStartup, afterStartup);
      return entry.restartAfterStartup;
    }
    if (entry.flight?.operation === "stop") {
      return entry.flight.promise.then(() => this.ensureReady(sessionId, workspace));
    }
    return this.run(
      sessionId,
      "restart",
      async () => {
        await this.assertExists(sessionId);
        await this.host.validateActivation(sessionId, workspace);
        this.host.assertCanStop(sessionId);
        await this.drainAndRelease(sessionId, () => this.host.release(sessionId), false);
        await this.activate(sessionId, () => this.host.activate(sessionId, workspace));
      },
      workspace,
    );
  }

  /** Internal teardown entry used by close/delete/shutdown; callers enforce product prechecks first. */
  dispose(sessionId: string, release = () => this.host.release(sessionId), guard?: SessionCloseGuard): Promise<void> {
    return this.run(sessionId, "stop", async () => {
      if (this.entry(sessionId).snapshot.state === "unloaded") return;
      await this.drainAndRelease(sessionId, release, false, guard);
    });
  }

  /**
   * Explicit recovery from a `faulted` latch. Refuses while another lifecycle flight is active or
   * if the host still holds an attached runtime after recovery cleanup, preventing duplicate runtimes.
   */
  async resetFault(sessionId: string, options: SessionLifecycleResetFaultOptions = {}): Promise<void> {
    const entry = this.entry(sessionId);
    if (entry.flight || entry.restartAfterStartup || entry.recovering) {
      throw new SessionLifecycleError("conflict", "Cannot reset session lifecycle fault while an operation is in progress");
    }
    if (entry.snapshot.state !== "faulted") {
      if (options.restart) await this.restart(sessionId, options.workspace);
      return;
    }
    entry.recovering = true;
    try {
      await this.host.recoverFault?.(sessionId);
    } finally {
      entry.recovering = false;
    }
    if (this.host.hasRuntime(sessionId)) {
      throw new SessionLifecycleError("recoveryRequired", `Cannot clear fault for session ${sessionId}: a runtime instance is still attached`);
    }
    entry.snapshot.lastError = null;
    delete entry.snapshot.faultedAt;
    this.transition(sessionId, "unloaded");
    if (options.restart) await this.ensureReady(sessionId, options.workspace);
  }

  private run(
    sessionId: string,
    operation: SessionLifecycleOperation,
    work: () => Promise<void>,
    workspace?: OrvletWorkspaceRef,
  ): Promise<void> {
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    if (entry.restartAfterStartup && operation === "stop") {
      return Promise.reject(new SessionLifecycleError("conflict", "Session lifecycle restart is pending"));
    }
    if (entry.flight) {
      if (entry.flight.operation === operation || (operation === "ensureReady" && entry.flight.operation === "restart")) {
        return this.join(sessionId, entry.flight.promise, entry.flight.workspace, workspace);
      }
      return Promise.reject(new SessionLifecycleError("conflict", `Session lifecycle ${entry.flight.operation} is in progress`));
    }
    if (entry.snapshot.state === "faulted") {
      return Promise.reject(new SessionLifecycleError("recoveryRequired", "Session runtime is faulted and requires explicit resetFault recovery"));
    }
    let resolvePromise!: () => void;
    let rejectPromise!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    entry.flight = { operation, promise, workspace };
    entry.snapshot.lastError = null;
    void work().then(
      () => {
        entry.flight = undefined;
        resolvePromise();
        this.host.onOperationSettled?.(sessionId);
      },
      (error: unknown) => {
        entry.snapshot.lastError = {
          operation,
          code: error instanceof SessionLifecycleError ? error.code : entry.snapshot.state === "faulted" ? "resourceReleaseFailed" : "operationFailed",
          message: error instanceof Error ? error.message : String(error),
        };
        entry.flight = undefined;
        this.publish(entry);
        rejectPromise(error);
        this.host.onOperationSettled?.(sessionId);
      },
    );
    return promise;
  }

  private join(
    sessionId: string,
    promise: Promise<void>,
    ownerWorkspace?: OrvletWorkspaceRef,
    workspace?: OrvletWorkspaceRef,
  ): Promise<void> {
    return workspace && !ownerWorkspace ? promise.then(() => this.host.validateActivation(sessionId, workspace)) : promise;
  }

  private workspaceConflict(entry: LifecycleEntry, workspace?: OrvletWorkspaceRef): SessionLifecycleError | undefined {
    if (!workspace) return undefined;
    const activeRefs = [entry.flight?.workspace, entry.restartWorkspace].filter(
      (candidate): candidate is OrvletWorkspaceRef => candidate !== undefined,
    );
    return activeRefs.some((active) => workspacesConflict(workspace, active))
      ? new SessionLifecycleError("conflict", "Session activation workspace conflicts with the current operation")
      : undefined;
  }

  private async activate(sessionId: string, activate: () => Promise<void>): Promise<void> {
    this.entry(sessionId).snapshot.generation += 1;
    this.transition(sessionId, "starting");
    try {
      await activate();
      this.transition(sessionId, "ready");
    } catch (error) {
      try {
        await this.drainAndRelease(sessionId, () => this.host.release(sessionId, true), true);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Session initialization and cleanup failed");
      }
      throw error;
    }
  }

  private async drainAndRelease(
    sessionId: string,
    release: () => Promise<void>,
    initializationFailed: boolean,
    guard?: SessionCloseGuard,
  ): Promise<void> {
    this.transition(sessionId, "stopping");
    const errors: unknown[] = [];
    if (guard) {
      // Explicit close includes the protocol leases in its bounded wait. A busy refusal
      // must leave the attached runtime usable and must not latch a teardown fault.
      try {
        await guard.waitForIdle();
        guard.assertIdle();
      } catch (error) {
        this.transition(sessionId, this.host.hasRuntime(sessionId) ? "ready" : "unloaded");
        throw error;
      }
    }
    if (this.host.drain) {
      try {
        await this.host.drain(sessionId, { initializationFailed });
      } catch (drainError) {
        errors.push(drainError);
      }
    }
    // A queue item or a replacement may have arrived while the host was draining.
    if (guard && errors.length === 0) {
      try {
        guard.assertIdle();
      } catch (error) {
        this.transition(sessionId, this.host.hasRuntime(sessionId) ? "ready" : "unloaded");
        throw error;
      }
    }
    try {
      await release();
    } catch (releaseError) {
      errors.push(releaseError);
    }
    if (errors.length > 0) {
      this.entry(sessionId).snapshot.faultedAt = this.host.now?.() ?? Date.now();
      this.transition(sessionId, "faulted");
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, "Session drain and release failed");
    }
    this.transition(sessionId, "unloaded");
  }

  private transition(sessionId: string, state: SessionLifecycleState): void {
    const entry = this.entry(sessionId);
    entry.snapshot.state = state;
    this.publish(entry);
  }

  private publish(entry: LifecycleEntry): void {
    entry.snapshot.revision += 1;
    this.host.onChange?.({
      ...entry.snapshot,
      lastError: entry.snapshot.lastError ? { ...entry.snapshot.lastError } : null,
    });
  }

  private initialSnapshot(sessionId: string): SessionLifecycleSnapshot {
    return { sessionId, state: this.host.hasRuntime(sessionId) ? "ready" : "unloaded", generation: 0, revision: 0, lastError: null };
  }

  private entry(sessionId: string): LifecycleEntry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = { snapshot: this.initialSnapshot(sessionId) };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  private async assertExists(sessionId: string): Promise<void> {
    if (!(await this.host.exists(sessionId))) {
      throw new SessionLifecycleError("sessionNotFound", `Session not found: ${sessionId}`);
    }
  }
}
