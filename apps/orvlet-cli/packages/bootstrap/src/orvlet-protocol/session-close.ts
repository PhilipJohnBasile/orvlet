import { setTimeout as delay } from "node:timers/promises";
import type { OrvletSessionPersistence, OrvletWorkspaceRef } from "@orvlet/shared";
import { closeSessionRuntime, getSessionLifecycle, pendingCloseWorkspace } from "./session-residency.js";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext, type OrvletProtocolSessionRecord } from "./server-types.js";

// Keep the serial request lane bounded. The turn's Stop and host replies still run out of band.
const CLOSE_WAIT_MS = 5_000;

export async function closeProtocolSession(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  record: OrvletProtocolSessionRecord,
  expectedPersistence?: OrvletSessionPersistence,
): Promise<{ closed: boolean }> {
  if (expectedPersistence && record.persistence !== expectedPersistence) return { closed: false };
  const busy = () =>
    (record.residencyFinalizationCount ?? 0) > 0 ||
    record.activeAbortController !== undefined ||
    record.app.runtime.hasResidencyBlockingWork();

  function assertOwner() {
    context.assertServing?.();
    if (context.sessions.get(sessionId) !== record) {
      throw new ProtocolRequestError(-32010, "The session owner changed during close.");
    }
    if (expectedPersistence && record.persistence !== expectedPersistence) {
      throw new ProtocolRequestError(-32010, "Session persistence changed during close.");
    }
    if (context.v4Interactions.hasPendingForSession(sessionId)) {
      throw new ProtocolRequestError(-32010, "The session has a pending interaction.");
    }
    if (context.v4Gateway?.hasResidencyBlockingCommands(sessionId)) {
      throw new ProtocolRequestError(-32010, "The session still has pending commands.");
    }
  }

  await closeSessionRuntime(context, sessionId, false, {
    async waitForIdle() {
      const deadline = performance.now() + CLOSE_WAIT_MS;
      while (busy()) {
        assertOwner();
        if (performance.now() >= deadline) throw new ProtocolRequestError(-32010, "The session is still busy.");
        await delay(20);
      }
    },
    assertIdle() {
      assertOwner();
      if (busy()) throw new ProtocolRequestError(-32010, "The session is still busy.");
    },
  });
  return { closed: true };
}

export async function resetProtocolCloseFault(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  workspace: OrvletWorkspaceRef,
): Promise<void> {
  context.assertServing?.();
  const lifecycle = getSessionLifecycle(context);
  const original = pendingCloseWorkspace(context, sessionId);
  if (!lifecycle.isFaulted(sessionId) || !original || context.sessions.has(sessionId)) {
    throw new ProtocolRequestError(-32010, "No detached session close is eligible for recovery.");
  }
  if (
    original.workspacePath !== workspace.workspacePath ||
    original.workspaceKey !== workspace.workspaceKey ||
    (original.workspaceIdentity?.trim() || "") !== (workspace.workspaceIdentity?.trim() || "") ||
    (original.remoteSessionId ?? "") !== (workspace.remoteSessionId ?? "") ||
    workspace.workspaceKey !== (original.workspaceIdentity?.trim() || original.workspacePath)
  ) {
    throw new ProtocolRequestError(-32602, "Session close recovery requires the original workspace.");
  }
  await lifecycle.resetFault(sessionId);
}
