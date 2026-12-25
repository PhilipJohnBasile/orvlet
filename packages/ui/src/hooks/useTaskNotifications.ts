import { useEffect, useMemo, useRef, useState } from "react";
import type { IPlatformService, TaskNotificationPayload } from "@orvlet/shared";
import type { ConversationSnapshot, SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { useServices } from "@/hooks/useServices.js";
import type { IntlInstance } from "@/i18n/index.js";
import {
  createNotificationBatcher,
  createPendingRequestTracker,
} from "@/notification-center/notificationBatcher.js";
import { deliverTaskNotification } from "@/notification-center/taskNotificationDelivery.js";
import { coalesceWorkerNotification } from "@/project-overview/projectOverviewModel.js";
import { readProjectNotificationContext } from "@/project-overview/useProjectOverview.js";
import {
  collectBackgroundPermissionNotificationPayloads,
  collectPendingInteractionNotificationPayloads,
  collectTerminalTaskNotificationPayloads,
} from "@/lib/taskNotificationOrchestrator.js";
import {
  acquireSessionsIndex,
  releaseSessionsIndex,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";
import type { SessionsIndexStoreStatus } from "@/v4/sessionsIndexStore.js";

type FormatMessage = IntlInstance["formatMessage"];
type TaskNotificationPlatform = Pick<IPlatformService, "showTaskNotification" | "triggerHapticFeedback">;

interface WorkspaceTerminalTaskNotificationsParams {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string | null;
  enabled: boolean;
  rpcReady: boolean;
  platform: TaskNotificationPlatform | null | undefined;
  formatMessage: FormatMessage;
}

interface PendingInteractionTaskNotificationsParams {
  snapshot: ConversationSnapshot | null;
  enabled: boolean;
  platform: TaskNotificationPlatform | null | undefined;
  formatMessage: FormatMessage;
}

interface SessionsIndexNotificationState {
  signature: string;
  sessions: readonly SessionSummary[];
  status: SessionsIndexStoreStatus;
}

function trimOptional(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildWorkspaceNotificationSignature(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
}): string {
  return [
    params.endpointKey ?? "__base__",
    params.workspaceIdentity ?? "",
    params.workspacePath,
  ].join("\0");
}

function toSessionMap(sessions: readonly SessionSummary[]): Map<string, SessionSummary> {
  return new Map(sessions.map((session) => [session.sessionId, session]));
}

// Attention edges collect for one second (specs/notification-center.md "One-second collection window"):
// the latest event per task wins and an interaction answered before the flush is dropped.
const pendingRequests = createPendingRequestTracker();
const platformByBatcher = { current: null as TaskNotificationPlatform | null };
const notificationBatcher = createNotificationBatcher<TaskNotificationPayload>({
  stillLit: (payload) => pendingRequests.isStillLit(payload),
  deliver: (batch) => {
    const platform = platformByBatcher.current;
    if (!platform) return;
    if (batch.some((payload) => payload.status === "completed")) platform.triggerHapticFeedback?.("levelChange");
    for (const payload of batch) deliverTaskNotification(platform, payload, { source: "task" });
  },
});

function queueAttentionNotification(
  platform: TaskNotificationPlatform,
  payload: TaskNotificationPayload,
): void {
  platformByBatcher.current = platform;
  // A worker thread's notification is replaced by its project's: one notification for the lead that
  // says how many threads need the user and why (ledger row 1837, specs/lead-worker-orchestration.md).
  notificationBatcher.push(coalesceWorkerNotification(payload, readProjectNotificationContext()));
}

/**
 * v4 orchestration of terminal task notifications.
 *
 * After v4 removed the old renderer background monitor, platform notification channels are still available,
 * but sessions-index facts are no longer translated into display commands, so task completion/failure produces no system notification.
 * Here the renderer only intends to emit the "observed border" notification, while the fact still comes from sessions-index;
 * whether the window being active suppresses further notification delivery is decided at the desktop/web platform level.
 */
export function useWorkspaceTerminalTaskNotifications({
  workspacePath,
  workspaceIdentity: rawWorkspaceIdentity,
  endpointKey: rawEndpointKey,
  enabled,
  rpcReady,
  platform,
  formatMessage,
}: WorkspaceTerminalTaskNotificationsParams): void {
  const { orvletAgentService } = useServices();
  const workspaceIdentity = trimOptional(rawWorkspaceIdentity);
  const endpointKey = trimOptional(rawEndpointKey);
  const workspaceKey = workspaceIdentity ?? workspacePath;
  const signature = useMemo(
    () =>
      buildWorkspaceNotificationSignature({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(endpointKey ? { endpointKey } : {}),
      }),
    [endpointKey, workspaceIdentity, workspacePath],
  );
  const [indexState, setIndexState] = useState<SessionsIndexNotificationState>({
    signature,
    sessions: [],
    status: "idle",
  });
  const previousBySessionIdRef = useRef<Map<string, SessionSummary> | null>(null);

  useEffect(() => {
    previousBySessionIdRef.current = null;
    setIndexState({ signature, sessions: [], status: "idle" });
  }, [signature]);

  useEffect(() => {
    if (!enabled || !rpcReady || !platform) {
      // Legacy notification hook from before the App Shell remote attachment is ready
      // Only subscribe to sessions-index when the user views it, and bypass the conversation readiness gate
      // Handles the Closed Agent. It shares workspace.rpcReady here; for a local workspace it is always true.
      previousBySessionIdRef.current = null;
      setIndexState({ signature, sessions: [], status: "idle" });
      return;
    }

    const registryScope: SessionsIndexScope = {
      workspaceKey,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(endpointKey ? { endpointKey } : {}),
    };
    const store = acquireSessionsIndex(registryScope, orvletAgentService);
    const syncState = () => {
      setIndexState({
        signature,
        sessions: store.getSessions(),
        status: store.getStatus(),
      });
    };
    const unsubscribe = store.subscribe(syncState);
    syncState();

    return () => {
      unsubscribe();
      releaseSessionsIndex(registryScope, store);
    };
  }, [
    enabled,
    endpointKey,
    platform,
    rpcReady,
    signature,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
    orvletAgentService,
  ]);

  useEffect(() => {
    if (
      !enabled ||
      !platform ||
      indexState.signature !== signature ||
      indexState.status !== "live"
    ) {
      return;
    }

    // Feed the batcher's still-lit recheck from the index, so background approvals survive it.
    for (const session of indexState.sessions) {
      pendingRequests.note(
        session.sessionId,
        session.pendingInteraction ? [session.pendingInteraction.interactionId] : [],
      );
    }
    const previousBySessionId = previousBySessionIdRef.current;
    const nextBySessionId = toSessionMap(indexState.sessions);
    if (!previousBySessionId) {
      previousBySessionIdRef.current = nextBySessionId;
      return;
    }
    for (const sessionId of previousBySessionId.keys()) {
      if (!nextBySessionId.has(sessionId)) pendingRequests.forget(sessionId);
    }

    const payloads = [
      ...collectTerminalTaskNotificationPayloads({
        previousBySessionId,
        sessions: indexState.sessions,
        formatMessage,
      }),
      ...collectBackgroundPermissionNotificationPayloads({
        previousBySessionId,
        sessions: indexState.sessions,
        formatMessage,
      }),
    ];
    for (const payload of payloads) {
      queueAttentionNotification(platform, payload);
    }
    previousBySessionIdRef.current = nextBySessionId;
  }, [enabled, formatMessage, indexState, platform, signature]);
}

/**
 * Interaction gating for the current conversation snapshot.
 *
 * The first snapshot serves only as a baseline, avoiding re-emitting old permission-window notifications when the subscription history/replay snapshot is restored;
 * later ones add an interactionId notification, while repeated pending entries produce no snapshots.
 */
export function usePendingInteractionTaskNotifications({
  snapshot,
  enabled,
  platform,
  formatMessage,
}: PendingInteractionTaskNotificationsParams): void {
  const seenRef = useRef<{ sessionId: string; seenRequestIds: Set<string> } | null>(null);

  useEffect(() => {
    if (!enabled || !snapshot) {
      seenRef.current = null;
      return;
    }

    const currentRequestIds = snapshot.pendingInteractions.map(
      (interaction) => interaction.interactionId,
    );
    const currentSeen = seenRef.current;
    if (!currentSeen || currentSeen.sessionId !== snapshot.sessionId) {
      seenRef.current = {
        sessionId: snapshot.sessionId,
        seenRequestIds: new Set(currentRequestIds),
      };
      return;
    }

    pendingRequests.note(snapshot.sessionId, currentRequestIds);
    if (platform) {
      const payloads = collectPendingInteractionNotificationPayloads({
        snapshot,
        seenRequestIds: currentSeen.seenRequestIds,
        formatMessage,
      });
      for (const payload of payloads) {
        queueAttentionNotification(platform, payload);
      }
    }

    for (const requestId of currentRequestIds) {
      currentSeen.seenRequestIds.add(requestId);
    }
  }, [enabled, formatMessage, platform, snapshot]);
}
