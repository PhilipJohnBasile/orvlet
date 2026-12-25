import { readRepairReceipts, readRepairBoundary } from "./repair-receipt-persistence.js";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import { V4_NOTIFICATIONS } from "@orvlet/shared/orvlet-protocol-v4";
import type { SessionId } from "@orvlet/contracts";
import { activateSessionForResume } from "./server-operations.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayLifecycleHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "readRepairReceipts"
  | "readRepairBoundary"
  | "sessionExists"
  | "onDebug"
  | "onTargetCompleted"
  | "onSessionResumed"
  | "resumePersistedSession"
  | "emitWireFrame"
> {
  const { context, log, autoDrainV4QueueIfReady } = deps;
  return {
    readRepairReceipts: (params) => readRepairReceipts(context, params),
    readRepairBoundary: (params) => readRepairBoundary(context, params),
    sessionExists: (sessionId) => context.sessions.has(sessionId),
    onDebug: (message) => log?.debug(message),
    onTargetCompleted: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return;
      // background task-notification of goal verifier not passed v4 prompt of
      // finally/afterLegacyStateMutation; TargetChanged(complete) Although submitted, future queue
      // There is no next time mutation Reply here. only here detached There is a provokation gate, It cannot be blocked by the projection.
      void Promise.resolve()
        .then(() => autoDrainV4QueueIfReady(record))
        .catch((error: unknown) => {
          context.logger?.warn("v4 auto-drain reevaluation after target completion failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        });
    },
    onSessionResumed: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return;
      // A restored queue (specs/session-auto-reconnect.md, row 2555) has no live mutation to
      // re-evaluate its auto-drain gate; do it once here, detached like onTargetCompleted. The
      // drain itself goes through the normal sendQueuedNow admission path.
      void Promise.resolve()
        .then(() => {
          if (context.sessions.get(sessionId) !== record) return;
          return autoDrainV4QueueIfReady(record);
        })
        .catch((error: unknown) => {
          context.logger?.warn("v4 auto-drain reevaluation after session resume failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        });
    },
    // Gateway of one READY promise Responsible for the water level; binder Only recovering runtime.
    resumePersistedSession: async (
      sessionId,
      resumeThoughtLevel,
      workspace?: OrvletWorkspaceRef,
    ) => {
      const persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      if (!persisted) {
        context.logger?.warn("Orvlet Protocol v4 cold resume has no persisted session", {
          activeSessionCount: context.sessions.size,
          event: "orvlet_protocol.v4.resume_persisted_missing",
          module: "bootstrap.orvlet_protocol",
          sessionId,
        });
        return { status: "notFound" };
      }
      const activated = await activateSessionForResume(
        context,
        {
          sessionId,
          // session.path It may be normalized cwd, Not covered by the present attachment
          // known workspace The identity. old session no attachment The background is still the same as the pre-existing persistence.
          ...(workspace ? { workspace } : {}),
          ...(resumeThoughtLevel ? { thoughtLevel: resumeThoughtLevel } : {}),
        },
        { reusePersistedMessages: true },
      );
      return {
        status: "resumed",
        persistedMessages: activated.persistedMessages,
      };
    },
    emitWireFrame: (wire) =>
      context.notify({
        method: V4_NOTIFICATIONS.conversationFrame,
        params: wire,
      }),
    // ── config Seed: Preliminary Value of Projection = runtime Real value ─────────────
    // The three seeds sources are covered: Starting the lack of province ( Workspace Preference of model + The project is sustainable mode),
    // createSession.config (handler Apply first runtime Replanting, History session resume
    // (App Recovery results can only be model identity, and cannot be linked to the semi-final execution model for projections).
  };
}
