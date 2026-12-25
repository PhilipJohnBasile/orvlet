/* eslint-disable max-lines -- orvletSessionService brings together desktop-continuous session operations, draft lifecycle and task index synchronization boundaries; splitting them needs to be designed separately. */
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { OrvletTaskIndexSyncer } from "#src/orvlet-agent/orvletTaskIndexSyncer.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createSessionTraceId,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceTaskListChanged,
} from "@orvlet/shared";
import type {
  IOrvletSessionService,
  OrvletSessionCreateParams,
  OrvletSessionEventsParams,
  OrvletSessionListParams,
  OrvletSessionMessagesParams,
  OrvletSessionReadParams,
  OrvletSessionReadWorkspacePresentationParams,
  OrvletSessionResumeParams,
  OrvletSessionSetModeParams,
  OrvletSessionSetModelParams,
  OrvletSessionSetThoughtLevelParams,
  OrvletTaskTarget,
  OrvletSessionWorkspaceTarget,
} from "#src/orvlet-session/orvletSession.js";
import { formatModelPickerValue } from "#src/orvlet-agent/orvletConfigOptions.js";
import { createOrvletSessionApiRetryRuntimeTracker } from "#src/orvlet-session/orvletSessionApiRetry.js";
import { appendWorkspaceToFilesystemMcpServers } from "#src/session/mcpWorkspaceScope.js";
import { repairEmptyImportedClaudeSessionSnapshot } from "#src/orvlet-session/importedClaudeSessionRepair.js";
import { createOrvletDeferredDraftRegistry } from "#src/orvlet-session/orvletSessionDraftRegistry.js";

const logger = createServiceLogger("orvlet-session-service");

interface CreateOrvletSessionServiceOptions {
  agentService: IOrvletAgentService;
  /**
   * The background task index sqlite synchronizer. After injection, whenever a session is created/resumed/sends a prompt or
   * notifies, it subscribes to an event syncer to maintain a shadow subscription, ensuring that under the desktop-continuous
   * path sqlite can still follow the runtime state; and each time a session-changing operation completes,
   * it fetches the latest snapshot, syncs it to sqlite and broadcasts workspace_task_list_changed,
   * so the sidebar list immediately shows the first_input title and the updatedAt order.
   */
  taskIndexSyncer?: OrvletTaskIndexSyncer;
}

export function createOrvletSessionService({
  agentService,
  taskIndexSyncer,
}: CreateOrvletSessionServiceOptions): IOrvletSessionService {
  const { withApiRetryRuntime } = createOrvletSessionApiRetryRuntimeTracker();
  const deferredDraftSessions = createOrvletDeferredDraftRegistry();

  function notifySyncer(
    target: OrvletTaskTarget,
    options?: {
      includeSnapshot?: boolean;
    },
  ): void {
    if (!taskIndexSyncer) {
      return;
    }
    taskIndexSyncer.ensureSessionSubscription(
      {
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        sessionId: target.sessionId,
      },
      options,
    );
  }

  function getSessionSnapshotDiagnostics(snapshot: OrvletSessionStateSnapshot) {
    // Diagnostics cannot assume that the test mock or a future partial snapshot must carry messages/pendingRequestIds.
    // The reason is that readSession's business results are already scanned by the agent layer; the service layer here only records the observation field; if the log read errors, it will turn off
    // desktop-continuous snapshot recovery. Only empty arrays of diagnostic values are counted here, and no changes are made to the snapshot body returned to the UI.
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const pendingRequestIds = Array.isArray(snapshot.runtime.pendingRequestIds)
      ? snapshot.runtime.pendingRequestIds
      : [];
    return {
      activeTurnId: snapshot.runtime.activeTurnId ?? null,
      eventSeq: snapshot.runtime.eventSeq,
      messageCount: messages.length,
      pendingRequestCount: pendingRequestIds.length,
      sessionStatus: snapshot.session.status,
      stateRevision: snapshot.runtime.stateRevision,
    };
  }

  function readSnapshotAvailableThoughtLevels(
    snapshot: OrvletSessionStateSnapshot,
  ): Set<string> | null {
    const thoughtLevel = snapshot.settings.thoughtLevel;
    if (!thoughtLevel.enabled) {
      return new Set();
    }
    const available = Array.isArray(thoughtLevel.available)
      ? (thoughtLevel.available as readonly unknown[])
      : [];
    if (available.length === 0) {
      return null;
    }
    const values = available
      .map((option) => {
        if (typeof option === "string") {
          return option.trim();
        }
        if (typeof option === "object" && option !== null && "value" in option) {
          const value = (option as { value?: unknown }).value;
          return typeof value === "string" ? value.trim() : "";
        }
        return "";
      })
      .filter((value) => value.length > 0);
    return values.length > 0 ? new Set(values) : null;
  }

  function canReplayThoughtLevelFromResumeSnapshot(params: {
    snapshot: OrvletSessionStateSnapshot;
    thoughtLevel: string;
  }): boolean {
    const availableThoughtLevels = readSnapshotAvailableThoughtLevels(params.snapshot);
    return availableThoughtLevels === null || availableThoughtLevels.has(params.thoughtLevel);
  }

  // orvletSessionService is the main desktop-continuous path; after a state change it must be
  // broadcasting the snapshot, otherwise sqlite stays forever at the "New session" written at createSession time, and the sidebar is unavailable
  // workspace_task_list_changed. The old write path (send/steer/fork/compact/rewind pass-through)
  // Removed; only createSession/resumeSession/setModel lifecycle and configuration ops call this method.
  async function broadcastSnapshot(
    snapshot: OrvletSessionStateSnapshot,
    tag: string,
    options: {
      modelOverride?: string;
      thoughtLevelOverride?: string;
      moveGroupedTaskToTop?: boolean;
      /** Design note: must be filled; the call site must declare a change category. */
      broadcastReason: OrvletWorkspaceTaskListChanged["reason"];
    },
  ): Promise<void> {
    if (!taskIndexSyncer) {
      return;
    }
    try {
      // Check logs (the left lists are updated by input box operations): confirm which lifecycle op (setModel/createSession/resumeSession) triggered the snapshot broadcast.
      logger.debug(
        undefined,
        `[list-refresh-trace] broadcastSnapshot tag=${tag} taskId=${snapshot.session.sessionId}`,
      );
      await taskIndexSyncer.syncSnapshotAndBroadcast(snapshot, options);
    } catch (error) {
      logger.warn(
        undefined,
        `[orvlet-session-service] ${tag} syncSnapshotAndBroadcast failed taskId=${snapshot.session.sessionId}`,
        error,
      );
    }
  }

  async function repairEmptyImportedClaudeSession(
    snapshot: OrvletSessionStateSnapshot,
    params: OrvletSessionResumeParams | OrvletSessionReadParams,
  ): Promise<OrvletSessionStateSnapshot> {
    return withApiRetryRuntime(
      await repairEmptyImportedClaudeSessionSnapshot({
        agentService,
        snapshot,
        target: params,
      }),
    );
  }

  async function withResolvedMcpServers<
    T extends OrvletSessionCreateParams | OrvletSessionResumeParams,
  >(params: T): Promise<T> {
    const mcpServers = appendWorkspaceToFilesystemMcpServers(
      params.mcpServers,
      params.workspacePath,
    );
    if (mcpServers === params.mcpServers) {
      return params;
    }
    // desktop-continuous session The road surrounded legacy task adapter, Not implemented before
    // filesystem MCP of workspace Injection, resulting in the same MCP in direct session At the start there was no license for the project.
    // Only shift to here runtime temporary parameters, not rewrite user configuration, avoid pollution through workspace of MCP the setting.
    return { ...params, mcpServers };
  }

  return {
    async initializeWorkspace(params: OrvletSessionWorkspaceTarget) {
      const result = await agentService.initialize(params);
      // task index of v4 The consumption ( sessions-index/workspace-config)is
      // workspace level persistent subscription. v4 The order path ( createSession/sendText go to v4/command)
      // No more by Ben service of session The entrance operation must be workspace Pre-heat point to create subscriptions,
      // Otherwise pure v4 End of Session/The title/The directory can never enter sqlite and workspace The radio.
      if (result.available && taskIndexSyncer) {
        taskIndexSyncer.ensureWorkspaceSubscription({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
        });
      }
      return result;
    },

    getWorkspaceRuntimeIdentity(params: OrvletSessionWorkspaceTarget) {
      return agentService.getWorkspaceRuntimeIdentity(params);
    },

    readWorkspacePresentation(params: OrvletSessionReadWorkspacePresentationParams) {
      return agentService.readWorkspacePresentation(params);
    },

    async createSession(params: OrvletSessionCreateParams) {
      const startedAt = Date.now();
      const sessionTraceId = params.sessionTraceId ?? createSessionTraceId();
      const agentParams = await withResolvedMcpServers({ ...params, sessionTraceId });
      logger.info(sessionTraceId, "[orvlet-session-service] createSession Distribution session trace", {
        persistence: agentParams.persistence,
        workspaceIdentity: agentParams.workspaceIdentity,
        workspacePath: agentParams.workspacePath,
      });
      const snapshot = await agentService.createSession(agentParams);
      logger.info(sessionTraceId, "[orvlet-session-service] createSession agent return", {
        durationMs: Date.now() - startedAt,
        mcpServerCount: agentParams.mcpServers?.length ?? 0,
        persistence: agentParams.persistence,
        snapshotTraceId: snapshot.session.traceId ?? null,
        sessionId: snapshot.session.sessionId,
        workspaceIdentity: agentParams.workspaceIdentity,
        workspacePath: agentParams.workspacePath,
      });
      if (agentParams.persistence === "deferred") {
        // Untold before submitted session It is only used to toolbar and agent runtime Sharing the same status.
        // This type of empty session cannot enter app of task index sqlite, Otherwise the side bar/Search will appear in sessions without users entering.
        // At the same time, record this draft, and follow setModel The change of state must also be stopped task index Outside of.
        deferredDraftSessions.remember(agentParams, snapshot);
        return snapshot;
      }
      // desktop-continuous The road will not pass Orvlet task adapter, sqlite of task index relies entirely on
      // syncer of shadow subscription refresh. createSession Success immediately ensure, guaranteed follow-up runtime
      // The subscription is ready before the first event arrives.
      notifySyncer({
        workspacePath: snapshot.session.workspace.workspacePath,
        workspaceIdentity: snapshot.session.workspace.workspaceIdentity,
        sessionId: snapshot.session.sessionId,
      });
      // Start immediately snapshot Also synchronized sqlite + Broadcasting and JAN UI Lists see new session line at the first time.
      // desktop-continuous The first will not pass legacy createTask, It must be synchronized here grouped The top order.
      const snapshotWithRuntime = withApiRetryRuntime(snapshot);
      const broadcastStartedAt = Date.now();
      await broadcastSnapshot(snapshotWithRuntime, "createSession", {
        moveGroupedTaskToTop: true,
        // First broadcasting task_meta_changed Old vocabulary (low frequency, one task once);
        // The word becomes task_created (insert-active)We need to change with optimism.
        broadcastReason: "task_meta_changed",
      });
      logger.info(sessionTraceId, "[orvlet-session-service] createSession task index Synchronization is completed", {
        broadcastDurationMs: Date.now() - broadcastStartedAt,
        durationMs: Date.now() - startedAt,
        sessionId: snapshot.session.sessionId,
        workspaceIdentity: params.workspaceIdentity,
        workspacePath: params.workspacePath,
      });
      return snapshotWithRuntime;
    },

    async resumeSession(params: OrvletSessionResumeParams) {
      const startedAt = Date.now();
      const { broadcastSnapshot: shouldBroadcastSnapshot = true, ...resumeParams } = params;
      const agentParams = await withResolvedMcpServers(resumeParams);
      let snapshot = await repairEmptyImportedClaudeSession(
        withApiRetryRuntime(await agentService.resumeSession(agentParams)),
        agentParams,
      );
      const requestedThoughtLevelOverride = agentParams.thoughtLevel?.trim();
      let thoughtLevelOverride = requestedThoughtLevelOverride;
      if (
        requestedThoughtLevelOverride &&
        snapshot.settings.thoughtLevel.current !== requestedThoughtLevelOverride
      ) {
        if (
          !canReplayThoughtLevelFromResumeSnapshot({
            snapshot,
            thoughtLevel: requestedThoughtLevelOverride,
          })
        ) {
          // Restoring a historical task switches back to its task-local model, but the old task config may still hold
          // a thoughtLevel from a previous model (for example "max" on a model that has no such level).
          // snapshot.settings.thoughtLevel.available is the source of truth for the current model; unsupported values are not re-sent to the agent.
          thoughtLevelOverride = undefined;
          logger.warn(
            undefined,
            "[orvlet-session-service] resumeSession Going beyond supporting task Thinking for intensity",
            {
              availableThoughtLevels: Array.from(
                readSnapshotAvailableThoughtLevels(snapshot) ?? [],
              ),
              requestedThoughtLevel: requestedThoughtLevelOverride,
              sessionId: agentParams.sessionId,
              snapshotThoughtLevel: snapshot.settings.thoughtLevel.current ?? null,
              workspaceIdentity: agentParams.workspaceIdentity ?? null,
              workspacePath: agentParams.workspacePath,
            },
          );
        }
      }
      if (thoughtLevelOverride && snapshot.settings.thoughtLevel.current !== thoughtLevelOverride) {
        logger.info(undefined, "[orvlet-session-service] resumeSession Recovered task Thinking for intensity", {
          requestedThoughtLevel: thoughtLevelOverride,
          sessionId: agentParams.sessionId,
          snapshotThoughtLevel: snapshot.settings.thoughtLevel.current ?? null,
          workspaceIdentity: agentParams.workspaceIdentity ?? null,
          workspacePath: agentParams.workspacePath,
        });
        // Open the history task The time, resume Returned snapshot may be brought with workspace The latest intensity of thought of the draft.
        // Here for the same session The obvious repair task-local thoughtLevel, After the correction snapshot Broadcasting out;
        // otherwise syncer/UI They will make the draft high Write back the original max of active task.
        snapshot = await repairEmptyImportedClaudeSession(
          withApiRetryRuntime(
            await agentService.setThoughtLevel({
              workspacePath: agentParams.workspacePath,
              workspaceIdentity: agentParams.workspaceIdentity,
              sessionId: agentParams.sessionId,
              thoughtLevel: thoughtLevelOverride,
            }),
          ),
          agentParams,
        );
      }
      const agentDurationMs = Date.now() - startedAt;
      notifySyncer(agentParams, { includeSnapshot: shouldBroadcastSnapshot });
      const broadcastStartedAt = Date.now();
      const modelOverride = agentParams.model
        ? formatModelPickerValue(agentParams.model)
        : undefined;
      const syncOptions =
        modelOverride || thoughtLevelOverride
          ? {
              ...(modelOverride ? { modelOverride } : {}),
              ...(thoughtLevelOverride ? { thoughtLevelOverride } : {}),
            }
          : undefined;
      if (shouldBroadcastSnapshot) {
        // opened/The restoration task is fast-paced, not changing pin/archive/unread to be affiliated;
        // Lack of province task_meta_changed will give"Every time opening a task"All triggered the whole membership to regain.
        await broadcastSnapshot(snapshot, "resumeSession", {
          ...syncOptions,
          broadcastReason: "task_status_changed",
        });
      } else if (modelOverride && taskIndexSyncer) {
        await taskIndexSyncer.syncTaskModel(
          {
            workspacePath: agentParams.workspacePath,
            workspaceIdentity: agentParams.workspaceIdentity,
            sessionId: agentParams.sessionId,
          },
          modelOverride,
        );
      }
      logger.info(undefined, "[orvlet-session-service] resumeSession The history is restored", {
        agentDurationMs,
        broadcastDurationMs: shouldBroadcastSnapshot ? Date.now() - broadcastStartedAt : 0,
        broadcastSnapshot: shouldBroadcastSnapshot,
        durationMs: Date.now() - startedAt,
        mcpServerCount: agentParams.mcpServers?.length ?? 0,
        sessionId: agentParams.sessionId,
        snapshot: getSessionSnapshotDiagnostics(snapshot),
        workspaceIdentity: agentParams.workspaceIdentity ?? null,
        workspacePath: agentParams.workspacePath,
      });
      return snapshot;
    },

    listSessions(params: OrvletSessionListParams) {
      return agentService.listSessions(params);
    },

    async readSession(params: OrvletSessionReadParams) {
      const startedAt = Date.now();
      const snapshot = await repairEmptyImportedClaudeSession(
        withApiRetryRuntime(await agentService.readSession(params)),
        params,
      );
      logger.info(undefined, "[orvlet-session-service] readSession History is read and finished", {
        deliveryKind: params.deliveryKind,
        durationMs: Date.now() - startedAt,
        messageLimit: params.messageLimit ?? null,
        sessionId: params.sessionId,
        snapshot: getSessionSnapshotDiagnostics(snapshot),
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
      return snapshot;
    },

    readSessionMessages(params: OrvletSessionMessagesParams) {
      return agentService.readSessionMessages(params);
    },

    readSessionEvents(params: OrvletSessionEventsParams) {
      return agentService.readSessionEvents(params);
    },

    promoteDeferredDraftSession(params: OrvletTaskTarget) {
      const wasDeferredDraft = deferredDraftSessions.has(params);
      deferredDraftSessions.forget(params);
      if (!wasDeferredDraft) {
        return Promise.resolve();
      }
      // The Phone replayable The first by task facade consumption deferred draft, It is necessary to clear the draft label here
      // and notification task index Sync, to avoid the desktop follow-up control of the same task The time is still deferred Rules are over synchronization.
      notifySyncer(params);
      logger.info(undefined, "[orvlet-session-service] deferred draft session has been raised to task", {
        sessionId: params.sessionId,
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
      return Promise.resolve();
    },

    closeSession(params: OrvletTaskTarget) {
      deferredDraftSessions.forget(params);
      return agentService.closeSession(params).then(() => undefined);
    },

    async closeDeferredDraftSession(params: OrvletTaskTarget) {
      try {
        const closed = await agentService.closeSession({
          ...params,
          expectedPersistence: "deferred",
        });
        if (closed) {
          deferredDraftSessions.forget(params);
        }
        return closed;
      } catch (error) {
        // previous Agent will refuse expectedPersistence. The safety level is to keep the old session and creating a new draft,
        // I can’t return to unconditional close, Otherwise, it may be closed by the newly enhanced client active task.
        logger.warn(
          undefined,
          "[orvlet-session-service] Conditions are closed deferred draft Failure, keep the old session",
          {
            error: error instanceof Error ? error.message : String(error),
            sessionId: params.sessionId,
            workspaceIdentity: params.workspaceIdentity ?? null,
            workspacePath: params.workspacePath,
          },
        );
        return false;
      }
    },

    async setModel(params: OrvletSessionSetModelParams) {
      const isDeferredDraft = deferredDraftSessions.has(params);
      if (!isDeferredDraft) {
        notifySyncer(params);
      }
      const snapshot = withApiRetryRuntime(await agentService.setModel(params));
      if (isDeferredDraft) {
        // deferred draft It exists only in runtime in the memory, setModel Returning is no news.
        // If you subscribe here/Writing task index, After the process is restarted the list will remain unable resume of "Session not found" Dirty session.
        return snapshot;
      }
      await broadcastSnapshot(snapshot, "setModel", {
        modelOverride: formatModelPickerValue(params.model),
        // Cutting model is a pure configuration change, broadcast must be used task_model_changed;
        // Before the lack of district task_meta_changed, UI It will be misleading as related changes,
        // Provoking the whole membership to regain + All lists on the left side.
        broadcastReason: "task_model_changed",
      });
      return snapshot;
    },

    async setThoughtLevel(params: OrvletSessionSetThoughtLevelParams) {
      return withApiRetryRuntime(await agentService.setThoughtLevel(params));
    },

    async setMode(params: OrvletSessionSetModeParams) {
      return withApiRetryRuntime(await agentService.setMode(params));
    },

    // onDynamicSessionEvent (renderer Old side session/subscribe The subscription is deleted.
    // v4 UI The session incident goes away agentService of conversation The Canyon, Ben service No more to
    // agentService.onDynamicSessionEvent establish any subscription.
  };
}
