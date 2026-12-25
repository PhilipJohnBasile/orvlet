import { forgetOrvletEngineSessions } from "@orvlet/adapters/model";
import { purgeTemporarySession, resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";
import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import { resolveWorkspaceRefFromId } from "./mapper.js";
import { hasSessionModelProvider } from "./workspace-model-runtime.js";
import {
  afterStateMutation,
  createSessionRecordForV4,
  ensureSessionModelAvailableForNextTurn,
} from "./server-operations.js";
import type { OrvletProtocolSessionRecord } from "./server-types.js";
import type { V4CoreBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4CoreLifecycleMethods(deps: V4CoreBridgeReferences): Pick<V4CommandCoreHost,
  | "getWorkspaceSetupReadiness"
  | "watchWorkspaceSetup"
  | "ensureModelReady"
  | "ensureProviderAvailable"
  | "afterLegacyStateMutation"
  | "rebuildConversationProjection"
  | "closeSession"
  | "createSessionRecord"
> {
  const { context, getWorkspaceSetupReadiness, watchWorkspaceSetup, autoDrainV4QueueIfReady } = deps;
  return {
    // ── The transition bond──────────────────────────────
    getWorkspaceSetupReadiness,
    watchWorkspaceSetup,
    ensureModelReady: (record) =>
      ensureSessionModelAvailableForNextTurn(context, record as OrvletProtocolSessionRecord),
    // Confirm the target before the model Provider It exists in the present Environment Registry. The ordinary model command is only submitted
    // Selection; Provider The fact is always Worker own Registry to explain.
    ensureProviderAvailable: async (sessionId, providerId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return { available: false, reason: "session_not_found" };
      if (!hasSessionModelProvider(context, record, providerId)) {
        return { available: false, reason: "provider_not_in_registry" };
      }
      return { available: true };
    },
    afterLegacyStateMutation: async (record, reason) => {
      await afterStateMutation(context, record as OrvletProtocolSessionRecord, reason);
      await autoDrainV4QueueIfReady(record as OrvletProtocolSessionRecord);
    },
    // Checkpoint restore changed the active branch (specs/checkpoints.md): rebuild from the transcript.
    rebuildConversationProjection: async (sessionId) => {
      await context.v4Gateway?.rebuildConversationProjection(sessionId);
    },
    // deleteSession execution of: inner union closeSession op of 4 the step (no) import previous op —
    // Language and server-operations.ts closeSession Align with Session Registration v4 incorporate afterward).
    closeSession: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        // handler The existence has been tested; there is only matching competition (re-re-rejected removal and success).
        return;
      }
      record.unsubscribe?.();
      await record.app.close?.();
      // v4 Channel: Session closes and clears simultaneously publisher / Subscription schedule; reopening session snapshot The cold start.
      // disposeSession it must be called before the registration is deleted —
      // gateway rely on getSessionWorkspaceId (read context.sessions)positioning workspace can be given
      // session.removed to push sessions-index Members; first delete again dispose when workspaceId
      // and constantly null, Remove the page page list item never disappears ( e2e conversation-session-v4-sidebar to catch it).
      context.v4Gateway?.disposeSession(sessionId);
      context.sessions.delete(sessionId);
      // Closing a temporary chat discards it: hard-delete its rows and per-session files.
      if (record.temporary === true) {
        await purgeTemporarySession(
          {
            cliStorageRoot: resolveTemporarySessionStorageRoot(context.deps.env),
            sessionStore: context.deps.sessionStore,
            logger: context.logger,
          },
          sessionId,
        );
      }
      // Whatever the engine wipe did not already forget (an ordinary session, or a temporary one
      // whose purge failed) leaves memory with the session (specs/orvlet-engine-cache-and-reasoning.md).
      forgetOrvletEngineSessions([sessionId]);
    },
    // createSession The Execution: record established/The incident link/catalog synchronous/Failure from cleaning is old
    // createSession op Half the beginning record The recycling order is fixed bug, not to be repeated).
    // Decisions of Law ( draft persistence / firstInput Go to the original prompt turn)in origin handler.
    createSessionRecord: async ({
      workspaceId,
      mcpServers,
      inheritedMcpServers,
      dynamicWorkflowEnabled,
      temporary,
      startedFromDispatch,
      agentProfile,
      permissionProfile,
      externalAgent,
    }) => {
      // workspaceId The two forms ( Workspace Identity The limitation :
      // - Local Workspace = workspacePath (identity Lack of time fallback);
      // - remote pane (by trans workspace The Screen)= remote identity
      //   (remote:ssh/wsl/docker:...:<path>, UI buildRemoteWorkspaceIdentity The construction).
      //   The unified analysis tool returns true workspacePath to do workingDirectory — CLI I was running
      //   on the remote machine, path The route of the plane; identity So kept in workspace ref
      //   (workspaceKey = identity, sessions-index topic / The word is not changed).
      // shared parser Unified compatibility WSL legacy with manifest user identity; Non-distance format continues to
      // local workspacePath to deal.
      const created = await createSessionRecordForV4(context, {
        workspace: resolveWorkspaceRefFromId(workspaceId),
        // All of deferred (draft Not to enter sqlite); The opportunity to get to the original prompt-turn.
        persistence: "deferred",
        // MCP is runtime Creation of time configuration; v4 createSession must be with legacy
        // session/create It is created, otherwise created session Never start these tools.
        mcpServers,
        // Inherited MCP servers (specs/config-inheritance.md) are creation-time configuration too.
        ...(inheritedMcpServers?.length ? { inheritedMcpServers } : {}),
        // The dynamic workflow is the same runtime creation-time configuration:
        // v4 createSession must be with legacy session/create Equivalent pass-through, otherwise there is no interface created session
        // will surround Host The grey is determined, only the process level is missing.
        ...(dynamicWorkflowEnabled === true ? { dynamicWorkflowEnabled: true } : {}),
        ...(temporary === true ? { temporary: true } : {}),
        ...(startedFromDispatch === true ? { startedFromDispatch: true } : {}),
        ...(agentProfile ? { agentProfile } : {}),
        ...(permissionProfile ? { permissionProfile } : {}),
        ...(externalAgent ? { externalAgent } : {}),
      });
      return { sessionId: created.sessionId };
    },
  };
}
