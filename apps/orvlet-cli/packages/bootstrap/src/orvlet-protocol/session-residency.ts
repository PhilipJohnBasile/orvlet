// Session residency pool facts, true-drain finalization, and SessionLifecycleController wiring.

import { forgetOrvletEngineSessions } from "@orvlet/adapters/model";
import type { SessionId } from "@orvlet/contracts";
import { NON_RESUME_IDLE_EVICT_MS } from "@orvlet/shared/external-agents-node";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import { SessionLifecycleController, type SessionCloseGuard } from "../session-lifecycle/controller.js";
import type {
  SessionDeactivationDecision,
  SessionResidentPoolHost,
} from "./session-resident-pool.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

interface FailedClose {
  workspace: OrvletWorkspaceRef;
  remaining: Map<string, () => void | Promise<unknown>>;
}

// Keep only failed release actions. The lifecycle controller owns the fault and its recovery flight.
const failedCloses = new WeakMap<OrvletProtocolAgentServerContext, Map<string, FailedClose>>();

export function pendingCloseWorkspace(context: OrvletProtocolAgentServerContext, sessionId: string) {
  return failedCloses.get(context)?.get(sessionId)?.workspace;
}

export interface SessionResidencyFinalizationOwner {
  residencyFinalizationCount?: number;
}

const finalizationWaiters = new WeakMap<SessionResidencyFinalizationOwner, Set<() => void>>();
const lifecyclesByContext = new WeakMap<
  OrvletProtocolAgentServerContext,
  SessionLifecycleController
>();

/**
 * Acquires a residency finalization lease covering the detached runner's completion window so the
 * pool or lifecycle teardown waits for in-flight finalization before closing session resources.
 */
export function acquireSessionResidencyFinalization(
  record: SessionResidencyFinalizationOwner,
): () => void {
  record.residencyFinalizationCount = (record.residencyFinalizationCount ?? 0) + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (record.residencyFinalizationCount ?? 1) - 1);
    record.residencyFinalizationCount = next;
    if (next === 0) {
      const waiters = finalizationWaiters.get(record);
      if (waiters) {
        finalizationWaiters.delete(record);
        for (const resolve of waiters) resolve();
      }
    }
  };
}

/** Resolves once every active residency finalization lease on the record has released. */
export function waitForSessionResidencyFinalization(
  record: SessionResidencyFinalizationOwner,
): Promise<void> {
  if ((record.residencyFinalizationCount ?? 0) <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let waiters = finalizationWaiters.get(record);
    if (!waiters) {
      waiters = new Set();
      finalizationWaiters.set(record, waiters);
    }
    waiters.add(resolve);
  });
}

/** Synchronously registers the finalization lease and guarantees release on sync or async failure. */
export function runWithSessionResidencyFinalization<T>(
  record: SessionResidencyFinalizationOwner,
  run: () => Promise<T>,
): Promise<T> {
  const release = acquireSessionResidencyFinalization(record);
  try {
    return run().finally(release);
  } catch (error) {
    release();
    return Promise.reject(error);
  }
}

export interface SessionLifecycleBindings {
  validateActivation?: (sessionId: string, workspace?: OrvletWorkspaceRef) => Promise<void>;
  activate?: (sessionId: string, workspace?: OrvletWorkspaceRef) => Promise<void>;
}

/**
 * Returns the single SessionLifecycleController bound to this protocol server context.
 * Uses a WeakMap so context ownership stays singular without altering shared server-type structs.
 */
export function getSessionLifecycle(
  context: OrvletProtocolAgentServerContext,
  bindings?: SessionLifecycleBindings,
): SessionLifecycleController {
  const existing = lifecyclesByContext.get(context);
  if (existing) return existing;
  const controller = new SessionLifecycleController({
    exists: async (sessionId) => {
      if (context.sessions.has(sessionId)) return true;
      const persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      return Boolean(persisted);
    },
    hasRuntime: (sessionId) => context.sessions.has(sessionId),
    validateActivation: async (sessionId, workspace) => {
      await bindings?.validateActivation?.(sessionId, workspace);
    },
    activate: async (sessionId, workspace) => {
      if (!bindings?.activate) {
        throw new Error(`No activation binding registered for session ${sessionId}`);
      }
      await bindings.activate(sessionId, workspace);
    },
    assertCanStop: () => {
      // Explicit stop does not inherit TTL/LRU busy guards; idle recycling checks residency facts.
    },
    drain: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return;
      await waitForSessionResidencyFinalization(record);
    },
    release: (sessionId, initializationFailed) =>
      releaseSessionRecord(context, sessionId, initializationFailed ? "discard" : "close"),
    recoverFault: async (sessionId) => {
      const pending = failedCloses.get(context)?.get(sessionId);
      if (pending) {
        for (const [stage, retry] of pending.remaining) {
          if (context.sessions.has(sessionId)) throw new Error("Another runtime owns the session.");
          await retry();
          if (context.sessions.has(sessionId)) throw new Error("Another runtime owns the session.");
          pending.remaining.delete(stage);
        }
        failedCloses.get(context)?.delete(sessionId);
        return;
      }
      const record = context.sessions.get(sessionId);
      if (!record) return;
      record.unsubscribe?.();
      context.v4Gateway?.disposeSession(sessionId);
      context.sessions.delete(sessionId);
      await record.app.close?.();
    },
    onChange: (snapshot) => {
      context.logger?.info("Session runtime lifecycle changed", {
        event: "orvlet_protocol.session.lifecycle_changed",
        ...snapshot,
      });
    },
  });
  lifecyclesByContext.set(context, controller);
  return controller;
}

export function markSessionRuntimeReady(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): void {
  lifecyclesByContext.get(context)?.syncAttachedRuntime(sessionId);
}

export function closeSessionRuntime(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  deleted = false,
  guard?: SessionCloseGuard,
): Promise<void> {
  return getSessionLifecycle(context).dispose(
    sessionId,
    () => releaseSessionRecord(context, sessionId, deleted ? "delete" : "close"),
    guard,
  );
}

export function discardSessionRuntime(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  return getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, "discard"),
  );
}

export function shutdownSessionRuntime(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  return getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, "shutdown"),
  );
}

/**
 * Releases only the resident runtime without deleting durable session/task facts.
 * Runs through SessionLifecycleController so synchronous registry removal and async teardown
 * compose into one atomic transition; a teardown error latches `faulted`.
 */
export async function deactivateSessionRecord(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  const record = context.sessions.get(sessionId);
  if (!record) return;
  // All pre-checked refusals (e.g., CommandInbox pins) must occur before the first side effect.
  context.v4Gateway?.assertSessionRuntimeDeactivatable(sessionId);
  await getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, "deactivate"),
  );
}

async function releaseSessionRecord(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  mode: "close" | "deactivate" | "discard" | "delete" | "shutdown",
): Promise<void> {
  const record = context.sessions.get(sessionId);
  if (!record) {
    if (mode !== "discard" && mode !== "shutdown") {
      context.v4Gateway?.disposeSession(sessionId);
    }
    return;
  }
  const errors: Error[] = [];
  const remaining: FailedClose["remaining"] = new Map();
  const recordStageError = (stage: string, cause: unknown, retry?: () => void | Promise<unknown>) => {
    if (mode === "close" && retry) remaining.set(stage, retry);
    const error = new Error(`${stage}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    errors.push(error);
    context.logger?.warn("Session release stage failed", {
      event: "orvlet_protocol.session.release_stage_failed",
      sessionId,
      mode,
      stage,
      error: error.message,
    });
  };

  if (mode === "close" || mode === "delete") {
    try {
      record.activeAbortController?.abort(new Error("Session runtime stopping"));
    } catch (error) {
      recordStageError("cancel_execution", error, () => record.activeAbortController?.abort(new Error("Session runtime stopping")));
    }
  }
  try {
    record.unsubscribe?.();
  } catch (error) {
    recordStageError("unsubscribe", error, () => record.unsubscribe?.());
  }
  try {
    if (mode === "deactivate") {
      context.v4Gateway?.deactivateSession(sessionId);
    } else if (mode !== "discard" && mode !== "shutdown") {
      context.v4Gateway?.disposeSession(sessionId);
    }
  } catch (error) {
    recordStageError("projection_release", error, () => context.v4Gateway?.disposeSession(sessionId));
  }
  // Remove from the active registry before awaiting async close so no new command enters a closing runtime.
  context.sessions.delete(sessionId);
  try {
    context.idleCacheCompaction?.clear(sessionId);
  } catch (error) {
    recordStageError("idle_cache", error, () => context.idleCacheCompaction?.clear(sessionId));
  }

  try {
    await record.app.close?.();
  } catch (error) {
    recordStageError("runtime_close", error, () => record.app.close?.());
  }
  try {
    await waitForSessionResidencyFinalization(record);
  } catch (error) {
    recordStageError("execution_finalization", error, () => waitForSessionResidencyFinalization(record));
  }
  try {
    if (mode !== "shutdown") {
      await record.eventStore.deleteSession(sessionId as SessionId);
    }
  } catch (error) {
    if (mode === "close") {
      recordStageError("event_cache", error, () => record.eventStore.deleteSession(sessionId as SessionId));
    } else {
      context.logger?.warn("Session event cache cleanup failed", {
        event: "orvlet_protocol.session.event_cache_cleanup_failed",
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A temporary chat keeps its engine binding until its owner purges the chat.
  if (mode === "close" && record.temporary !== true) forgetOrvletEngineSessions([sessionId]);
  if (remaining.size > 0) {
    const pending = failedCloses.get(context) ?? new Map<string, FailedClose>();
    pending.set(sessionId, { workspace: { ...record.workspace }, remaining });
    failedCloses.set(context, pending);
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `Session runtime release failed: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
}

/**
 * Reports whether a loaded session currently has blocking work, pending interactions, or queued
 * commands; returns null when not loaded in memory.
 */
export function readSessionBusyState(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): "busy" | "idle" | null {
  const facts = createSessionResidentPoolHost(context).readResidencyFacts(sessionId);
  if (!facts) return null;
  return facts.hasResidencyBlockingWork || facts.hasPendingInteractions || facts.hasQueuedCommands
    ? "busy"
    : "idle";
}

export function createSessionResidentPoolHost(
  context: OrvletProtocolAgentServerContext,
): SessionResidentPoolHost {
  return {
    deactivate: (sessionId) => deactivateSessionRecord(context, sessionId),
    listSessionIds: () => [...context.sessions.keys()],
    readResidencyFacts: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      const lifecycle = lifecyclesByContext.get(context);
      const lifecycleNotReady = lifecycle !== undefined && !lifecycle.isReady(sessionId);
      const agent = record.app.externalAgent;
      // Keep the general ten-minute residency timer from shortening the provider's warm window.
      const binding = agent?.binding();
      const keepWarm = binding && binding.active !== false && !binding.aguiThreadId &&
        !binding.openCodeTarget && !binding.openCodeServerUrl &&
        !(agent?.capabilities?.().session.resume && binding.acpSessionId);
      return {
        ...(keepWarm ? { minimumIdleMs: NON_RESUME_IDLE_EVICT_MS } : {}),
        hasPendingInteractions: context.v4Interactions.hasPendingForSession(sessionId),
        hasQueuedCommands: context.v4Gateway?.hasResidencyBlockingCommands(sessionId) ?? false,
        hasLegacySubscriber: record.legacyStreamSubscribed === true,
        hasResidencyBlockingWork:
          lifecycleNotReady ||
          record.activeAbortController !== undefined ||
          (record.residencyFinalizationCount ?? 0) > 0 ||
          record.app.runtime.hasResidencyBlockingWork(),
        hasSubscribers: context.v4Gateway?.hasConversationSubscribers(sessionId) ?? false,
        lastActivityAt: record.updatedAt,
        persisted: record.persistence === "immediate",
      };
    },
    onDeactivated: (sessionId, decision) => {
      context.logger?.info("Session resident runtime deactivated", {
        ...deactivationLogContext(decision),
        event: "orvlet_protocol.session.resident_deactivated",
        sessionId,
      });
    },
    onError: (sessionId, error, decision) => {
      context.logger?.warn("Session resident deactivation failed", {
        ...deactivationLogContext(decision),
        error: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.session.resident_deactivation_failed",
        sessionId,
      });
    },
  };
}

function deactivationLogContext(
  decision: SessionDeactivationDecision,
): Record<string, number | string> {
  return {
    highWaterCount: decision.highWaterCount,
    idleMs: decision.idleMs,
    idleTimeoutMs: decision.idleTimeoutMs,
    reason: decision.reason,
    residentCountBefore: decision.residentCountBefore,
    targetCount: decision.targetCount,
  };
}
