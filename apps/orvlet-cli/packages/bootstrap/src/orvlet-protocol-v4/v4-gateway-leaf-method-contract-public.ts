import type { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import type { ConversationRowTargetAction } from "./product-projection-leaf-types.js";
import { ConversationV4GatewayStateContract } from "./v4-gateway-leaf-state-contract.js";
import type { V4SubscribeDispatchResult } from "./v4-gateway-leaf-types.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  BackgroundBashOutputResult,
  CommandAck,
  CommandsQueryResult,
  ConversationRowTarget,
  ConversationSnapshot,
  ConversationTopicFrame,
  QueueItem,
  RoutedTopicFrame,
  SessionsIndexTopicFrame,
  V4AttachmentBeginResult,
  V4AttachmentChunkResult,
  V4AttachmentCommitResult,
  V4AttachmentPreviewSourceResult,
  V4AttachmentReadResult,
  V4ConversationAttachmentReadResult,
  V4ConversationAttachmentStatResult,
  V4ConversationCheckpointFileStateResult,
  V4ConversationCheckpointRestorePreviewResult,
  V4ConversationCheckpointsResult,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
  V4ConversationPlansResult,
  V4ConversationRowsRangeResult,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunsResult,
  WorkspaceConfigState,
  WorkspaceConfigTopicFrame,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayPublicMethodContract extends ConversationV4GatewayStateContract {
  abstract updateSharedContextImport(
    sessionId: string,
    source: ConversationSnapshot["sharedContextImport"],
  ): void;

  abstract setConnectionFlowState(rawParams: unknown): void;

  abstract ingest(sessionId: string, event: SessionEvent): void;

  abstract waitForProjectionEventCommit(
    sessionId: string,
    eventId: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;

  abstract waitForPermissionGrantCommit(sessionId: string, eventId: string): Promise<void>;

  abstract ingestDetachedLiveSession(
    sessionId: string,
    event: SessionEvent,
    parentSessionId?: string,
  ): void;

  abstract pruneDetachedChildPublishers(
    nowMs?: number,
    graceMs?: number,
  ): number;

  abstract subscribeSessionsIndex(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>>;

  abstract subscribeSessionsIndexReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>>;

  abstract subscribeWorkspaceConfig(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>>;

  abstract subscribeWorkspaceConfigReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>>;

  abstract publishWorkspaceConfig(workspaceId: string, state: WorkspaceConfigState): void;

  abstract subscribe(rawParams: unknown): Promise<V4SubscribeDispatchResult<ConversationTopicFrame>>;

  abstract subscribeReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<ConversationTopicFrame>>;

  abstract resyncReserved(rawParams: unknown): V4SubscribeDispatchResult<RoutedTopicFrame>;

  abstract rowsRange(rawParams: unknown): Promise<V4ConversationRowsRangeResult>;

  abstract plans(rawParams: unknown): Promise<V4ConversationPlansResult>;

  abstract workflowRunEvents(rawParams: unknown): Promise<V4ConversationWorkflowRunEventsResult>;

  abstract getRepairLogEpoch(sessionId: string): string;

  abstract repairBoundary(rawParams: unknown): import("@orvlet/shared").RepairBoundaryResult;

  abstract repairReceipts(rawParams: unknown): Promise<import("@orvlet/shared").RepairHistoryResult>;

  abstract workflowRuns(rawParams: unknown): Promise<V4ConversationWorkflowRunsResult>;

  abstract workflowRunArtifacts(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactsResult>;

  abstract workflowRunArtifactData(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult>;

  abstract workflowRunArtifactRead(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult>;

  abstract workflowRunWorkspace(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult>;

  abstract workflowRunNodeResult(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunNodeResultResult>;

  abstract fileChanges(rawParams: unknown): Promise<V4ConversationFileChangesResult>;

  abstract backgroundBashOutput(rawParams: unknown): Promise<BackgroundBashOutputResult>;

  abstract fileRewindPreview(rawParams: unknown): Promise<V4ConversationFileRewindPreviewResult>;

  abstract checkpoints(rawParams: unknown): Promise<V4ConversationCheckpointsResult>;

  abstract checkpointRestorePreview(
    rawParams: unknown,
  ): Promise<V4ConversationCheckpointRestorePreviewResult>;

  abstract checkpointFileState(rawParams: unknown): Promise<V4ConversationCheckpointFileStateResult>;

  abstract rebuildConversationProjection(sessionId: string): Promise<void>;

  abstract attachmentBegin(rawParams: unknown): Promise<V4AttachmentBeginResult>;

  abstract attachmentChunk(rawParams: unknown): Promise<V4AttachmentChunkResult>;

  abstract attachmentCommit(rawParams: unknown): Promise<V4AttachmentCommitResult>;

  abstract attachmentAbort(rawParams: unknown): Promise<void>;

  abstract attachmentRead(rawParams: unknown): Promise<V4AttachmentReadResult>;

  abstract conversationAttachmentRead(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentReadResult>;

  abstract conversationAttachmentStat(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentStatResult>;

  abstract attachmentPreviewSource(rawParams: unknown): Promise<V4AttachmentPreviewSourceResult>;

  abstract unsubscribe(rawParams: unknown): void;

  abstract handleCommand(rawParams: unknown): Promise<CommandAck>;

  abstract queryCommands(rawParams: unknown): Promise<CommandsQueryResult>;

  abstract getQueueItem(sessionId: string, queueItemId: string): QueueItem | null;

  abstract hasQueueItemKind(sessionId: string, kind: QueueItem["kind"]): boolean;

  abstract hasQueuedDelivery(sessionId: string, delivery: "guide" | "queue"): boolean;

  abstract getQueueLength(sessionId: string): number;

  abstract hasResidencyBlockingCommands(sessionId: string): boolean;

  abstract getQueueHead(sessionId: string): {
    autoDrain: boolean;
    dispatchState: QueueItem["dispatch"]["state"];
    kind: QueueItem["kind"];
    queueItemId: string;
    text: string;
  } | null;

  abstract getInputRoutingMode(
    sessionId: string,
  ): "startNow" | "enqueue" | "guide" | "reject" | "choice" | null;

  abstract getSessionFollowupMode(sessionId: string): "queue" | "guide" | null;

  abstract getMessageIdForRow(sessionId: string, rowId: number): string | null;

  abstract resolveRowActionTarget(
    sessionId: string,
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ReturnType<ConversationTopicPublisher["resolveRowActionTarget"]> | null;

  abstract getMessageIdsForTurnRow(sessionId: string, rowId: number): string[];

  abstract getMessageIdsFromTurnRow(sessionId: string, rowId: number): string[];

  abstract isLatestAssistantSegmentRow(sessionId: string, rowId: number): boolean | null;

  abstract resolveStableForkCandidate(sessionId: string, rowId: number): ReturnType<ConversationTopicPublisher["resolveStableForkCandidate"]> | null;

  abstract isLatestRetryAssistantRow(sessionId: string, rowId: number): boolean | null;

  abstract getTurnInterruption(sessionId: string): ConversationSnapshot["interruption"];

  abstract hasRunningToolCall(sessionId: string): boolean;

  abstract isLatestEditableUserRow(sessionId: string, rowId: number): boolean | null;

  abstract getTurnIdForRow(sessionId: string, rowId: number): string | null;

  abstract getTurnRewindAnchor(sessionId: string, rowId: number): string | null;

  abstract getProjectedTurnReclaimState(
    sessionId: string,
    turnId: string,
  ): {
    readonly hasAssistantActivity: boolean;
    readonly text?: string;
    readonly attachments?: ReadonlyArray<{
      ref: string;
      fileName: string;
      mime: string;
      bytes: number;
      previewRef?: string;
    }>;
  } | null;

  abstract removeSessionFromWorkspaceIndex(sessionId: string, workspaceId: string): Promise<void>;

  abstract refreshStoredSessionsInWorkspaceIndex(workspaceId: string, sessionIds: readonly string[]): Promise<void>;

  abstract disposeSession(sessionId: string): void;

  abstract deactivateSession(sessionId: string): void;

  abstract assertSessionRuntimeDeactivatable(sessionId: string): void;

  abstract hasConversationSubscribers(sessionId: string): boolean;

  abstract collectMemoryDiagnostics(): Record<string, number>;

  abstract dispose(): void;

  abstract flushNow(subscriptionId: string): ConversationTopicFrame | null;
}
