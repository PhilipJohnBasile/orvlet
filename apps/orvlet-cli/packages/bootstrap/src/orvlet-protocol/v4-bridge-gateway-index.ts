import { parseRemoteWorkspaceIdentity } from "@orvlet/shared";
import { isTaskListSessionType } from "../orvlet-protocol-v4/task-list-session-membership.js";
import { buildLiveWorkspaceConfigStateV4 } from "./v4-workspace-config.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayIndexHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "getSessionWorkspaceId"
  | "getSessionIndexMeta"
  | "listWorkspaceSessionIds"
  | "isDraftSession"
  | "getWorkspaceConfig"
  | "getStoredSessionSummaries"
  | "onSessionPhase"
  | "refreshLegacySessionSummaries"
> {
  const { context, sessionPhaseRecorder, loadStoredSessionSummaries } = deps;
  return {
    getSessionWorkspaceId: (sessionId) => {
      const record = context.sessions.get(sessionId);
      return !record || !isTaskListSessionType(record.taskType)
        ? null
        : record.workspace.workspaceKey;
    },
    getSessionIndexMeta: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      return {
        createdAt: record.app.runtime?.isSessionPersisted?.() === false ? 0 : record.createdAt,
        lastActivityAt: record.updatedAt,
        ...(record.parentSessionId ? { parentSessionId: String(record.parentSessionId) } : {}),
      };
    },
    listWorkspaceSessionIds: (workspaceId) =>
      [...context.sessions.values()]
        .filter(
          (record) =>
            isTaskListSessionType(record.taskType) && record.workspace.workspaceKey === workspaceId,
        )
        .map((record) => record.app.sessionId),
    // Deferred sessions are excluded from sidebar until first user message.
    // Temporary chats stay out of the sessions index for their whole life (specs/temporary-chat.md), so
    // the Desktop task index, sidebar and search never see them.
    isDraftSession: (sessionId) => {
      const record = context.sessions.get(sessionId);
      return record?.persistence === "deferred" || record?.temporary === true;
    },
    // ── workspace-config hook (Configurate the catalogue to subscribe to seeds; live session A quick way, avoiding temporary app)──
    getWorkspaceConfig: (workspaceId) => buildLiveWorkspaceConfigStateV4(context, workspaceId),
    getStoredSessionSummaries: loadStoredSessionSummaries,
    // Persist each listed session's phase for cold-start summaries (specs/dots.md, "Terminal status
    // after a relaunch"); temporary chats are never listed or persisted.
    onSessionPhase: (sessionId, phase) => {
      if (context.sessions.get(sessionId)?.temporary) return;
      sessionPhaseRecorder.record(sessionId, phase);
    },
    refreshLegacySessionSummaries: (workspaceId, legacyTaskIds) =>
      parseRemoteWorkspaceIdentity(workspaceId)
        ? loadStoredSessionSummaries(workspaceId, legacyTaskIds)
        : null,
    // It is back to zero ( 20 Command All Origins: supports Unknown Command (Unknown Commands)→
    // notImplemented → ACK failed fault.command.notImplemented.
  };
}
