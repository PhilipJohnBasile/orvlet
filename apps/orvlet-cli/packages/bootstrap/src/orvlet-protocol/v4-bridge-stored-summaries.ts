import { parseRemoteWorkspaceIdentity } from "@orvlet/shared";
import { listRememberedTemporarySessionIds, resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";
import { withStoredAgentProfiles } from "./session-agent-profile.js";
import { withStoredReplyPreviews } from "./stored-session-preview.js";
import { withStoredSessionPhases } from "./stored-session-phase.js";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { TASK_LIST_SESSION_TYPES } from "../orvlet-protocol-v4/task-list-session-membership.js";
import type { SessionId, WorkspaceId } from "@orvlet/contracts";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

function normalizeStoredTitleSource(
  source: string | undefined,
): NonNullable<SessionSummary["titleSource"]> {
  if (source === "custom") return "custom";
  if (source === "default") return "default";
  return "generated";
}

export function createStoredSessionSummariesReader(context: OrvletProtocolAgentServerContext) {
  return async (
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ) => {
    // No light summary of session loaded: store Former Information → SessionSummary (phase to complete the vacancy,
    // sessionEnded=true “Successful Round” true"Precision after charging
    // phase/preview/backgroundWork by gateway using live covered by the project).
    // workspaceKey The local fallback = workspacePath, Use it to do it listSessions of directory and filtered.
    if (!context.deps.sessionStore) return [];
    try {
      // The Distance sessions-index of workspaceId It is isolation identity, while session store of
      // directory It is a real file path. the query must be carried along the path and identity; Otherwise, the other path
      // authority The session will be mislabelled as the current workspace. legacy empty identity Not just on the road
      // claim, Only allowed to use host task-index Precision given taskId Proof of belonging.
      const parsedRemote = parseRemoteWorkspaceIdentity(workspaceId);
      const persistedWorkspacePath = parsedRemote?.workspacePath ?? workspaceId;
      if (
        parsedRemote &&
        legacyTaskIds &&
        legacyTaskIds.length > 0 &&
        context.deps.sessionStore.claimLegacySessionWorkspace
      ) {
        try {
          const claimedCount = await context.deps.sessionStore.claimLegacySessionWorkspace({
            sessionIDs: legacyTaskIds as SessionId[],
            directory: persistedWorkspacePath,
            workspaceID: workspaceId as WorkspaceId,
          });
          if (claimedCount > 0) {
            context.logger?.info("legacy remote sessions claimed by task-index allowlist", {
              claimedCount,
              event: "orvlet_protocol.v4.sessions_index_legacy_remote_claimed",
              module: "bootstrap.orvlet_protocol",
              workspaceId,
            });
          }
        } catch (error) {
          // claim Only the old data compatibility steps; after failure to still read is already complete identity The session.
          // Following carrying allowlist subscriptions will enter here again; a failed result must not permanently block migration.
          context.logger?.warn("legacy remote sessions claim failed; continuing strict load", {
            error: error instanceof Error ? error.message : String(error),
            event: "orvlet_protocol.v4.sessions_index_legacy_remote_claim_failed",
            module: "bootstrap.orvlet_protocol",
            workspaceId,
          });
        }
      }
      const stored = await context.deps.sessionStore.listSessions({
        directory: persistedWorkspacePath,
        includeArchived: false,
        limit: 200,
        // parentID Explain only the session level, not as a left-side task membership.
        // explicit fork must be brought parentID, After reboot, it should be taskType Projects in sessions-index.
        taskTypes: [...TASK_LIST_SESSION_TYPES],
        workspaceID: parsedRemote ? (workspaceId as WorkspaceId) : null,
      });
      // Temporary chats of this or another window's agent are never listed (specs/temporary-chat.md).
      const cliStorageRoot = resolveTemporarySessionStorageRoot(context.deps.env);
      const temporaryIds = await listRememberedTemporarySessionIds(cliStorageRoot);
      const summaries = stored
        .filter((session) => !temporaryIds.has(String(session.id)))
        .map((session) => ({
        sessionId: String(session.id),
        workspaceId,
        ...(session.parentID ? { parentSessionId: String(session.parentID) } : {}),
        title: session.title ?? "",
        titleSource: normalizeStoredTitleSource(session.titleSource),
        // specs/composer-resume-session.md: stored origin travels to the Host's task index.
        ...(session.origin ? { origin: session.origin } : {}),
        phase: "completedSuccess" as const,
        sessionEnded: true,
        hasBackgroundWork: false,
        lastActivityAt: session.time?.updated ?? 0,
        createdAt: session.time?.created ?? 0,
      }));
      // The profile identity lives in the task's profile snapshot, not the session store.
      const sessionStore = context.deps.sessionStore;
      return await withStoredReplyPreviews(
        await withStoredSessionPhases(
          cliStorageRoot,
          await withStoredAgentProfiles(cliStorageRoot, summaries),
        ),
        (id) => sessionStore.messages({ sessionID: id as SessionId }),
      );
    } catch (error) {
      context.logger?.warn("sessions-index stored summaries failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.v4.sessions_index_stored_failed",
        module: "bootstrap.orvlet_protocol",
      });
      return [];
    }
  };
}
