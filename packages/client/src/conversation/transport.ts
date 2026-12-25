// V4 The transmission connector of the session data layer (depend on the injection).
// desktop go to preload/MessagePort, web go to ws relay — the data layer of zero perception of both,
// This is “dependent injection solution.” desktop/web The principle of compatibility v4 The data layer.
import type {
  CommandAck,
  CommandEnvelope,
  CommandsQueryParams,
  CommandsQueryResult,
  ConversationRowTarget,
  ConversationTopicFrame,
  TopicFrameDeliveryKind,
  SubscribeParams,
  V4AttachmentPutParams,
  V4AttachmentPutResult,
  V4ConversationFileChangesParams,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewParams,
  V4ConversationFileRewindPreviewResult,
  V4ConversationCheckpointsParams,
  V4ConversationCheckpointsResult,
  V4ConversationCheckpointFileStateParams,
  V4ConversationCheckpointFileStateResult,
  V4ConversationCheckpointRestorePreviewParams,
  V4ConversationCheckpointRestorePreviewResult,
  V4ConversationPlansParams,
  V4ConversationPlansResult,
  V4ConversationRowsRangeParams,
  V4ConversationRowsRangeResult,
  V4ConversationWorkflowRunArtifactDataParams,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadParams,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsParams,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunNodeResultParams,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceParams,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunEventsParams,
  V4ConversationWorkflowRunsParams,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunsResult,
  ConversationResyncParams,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { AttachmentUploadOptions } from "./attachmentUploadTransaction.js";

export interface ConversationFrameDeliveryContext {
  deliveryKind: TopicFrameDeliveryKind;
}

/**
 * one one host on connection v4 conversation the transmission.
 * by trans workspace Divided screen = UI shell holding Map<workspaceKey, ConversationTransport>,
 * Each connection is one SessionDataLayer.
 */
export interface ConversationTransport {
  /** v4/conversation/subscribe. connectionId Transmission is completed, not entered UI the layer. */
  subscribe(params: SubscribeParams): Promise<V4ConversationSubscribeResult>;
  /** store Writing ACK subscriptionId Activate and release according to the original order ACK Previous notification. */
  activate(subscriptionId: string): void;
  /** Active subscription same-sub recovery; topic/connection/profile by host owned registry to re-check. */
  resync(params: ConversationResyncParams): Promise<V4ConversationResyncResult>;
  /** v4/conversation/unsubscribe. */
  unsubscribe(subscriptionId: string): Promise<void>;
  /** v4/command. */
  sendCommand(envelope: CommandEnvelope): Promise<CommandAck>;
  /** v4/commands/query: Reconnect after commandId and take CLI authority facts into account. */
  queryCommands(params: CommandsQueryParams): Promise<CommandsQueryResult>;
  /** v4/conversation/rowsRange (loadOlder): Load a history window up to the top. */
  rowsRange(params: V4ConversationRowsRangeParams): Promise<V4ConversationRowsRangeResult>;
  /** v4/conversation/plans: The complete final plan on the currently effective branch. */
  plans(params: V4ConversationPlansParams): Promise<V4ConversationPlansResult>;
  /** v4/conversation/workflowRunEvents: workflow run page of the event log (cursor = journal sequence). */
  workflowRunEvents(
    params: V4ConversationWorkflowRunEventsParams,
  ): Promise<V4ConversationWorkflowRunEventsResult>;
  /** v4/conversation/workflowRuns: workflow run point (journal-backed, after re-establishment). */
  workflowRuns(params: V4ConversationWorkflowRunsParams): Promise<V4ConversationWorkflowRunsResult>;
  /**
   * v4/conversation/workflowRunArtifacts: durable list of a workflow run's **user-facing products** (cold recovery reads this log).
   *
   * ⚠ Note: an artifact is the `artifact.*` file published to user-visible products (documents / markdown / preset signs),
   * not the run's top-level return value.
   */
  workflowRunArtifacts(
    params: V4ConversationWorkflowRunArtifactsParams,
  ): Promise<V4ConversationWorkflowRunArtifactsResult>;
  /** v4/conversation/workflowRunArtifactData: paged posts of the prefix (cursor = journal sequence). */
  workflowRunArtifactData(
    params: V4ConversationWorkflowRunArtifactDataParams,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult>;
  /** v4/conversation/workflowRunArtifactRead: The content of the product byte, once a piece (≤ 512 KiB). */
  workflowRunArtifactRead(
    params: V4ConversationWorkflowRunArtifactReadParams,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult>;
  /**
   * v4/conversation/workflowRunWorkspace: workflow run The script transcript List of
   * (files.* / git.* / world.run of journal And not with the original text).
   */
  workflowRunWorkspace(
    params: V4ConversationWorkflowRunWorkspaceParams,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult>;
  /** v4/conversation/workflowRunNodeResult: A workspace node has a cross text (to be taken when it is expanded). */
  workflowRunNodeResult(
    params: V4ConversationWorkflowRunNodeResultParams,
  ): Promise<V4ConversationWorkflowRunNodeResultResult>;
  /** v4/conversation/fileChanges: by turn row Expand document summary details and read-only diff. */
  fileChanges(params: V4ConversationFileChangesParams): Promise<V4ConversationFileChangesResult>;
  /** v4/conversation/fileRewindPreview: by turn row Preview workspace-only The document was cancelled. */
  fileRewindPreview(
    params: V4ConversationFileRewindPreviewParams,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  /** v4/conversation/checkpoints: the task's checkpoint tree (specs/checkpoints.md). */
  checkpoints(params: V4ConversationCheckpointsParams): Promise<V4ConversationCheckpointsResult>;
  /** v4/conversation/checkpointRestorePreview: what a restore to one checkpoint would change. */
  checkpointRestorePreview(
    params: V4ConversationCheckpointRestorePreviewParams,
  ): Promise<V4ConversationCheckpointRestorePreviewResult>;
  /** v4/conversation/checkpointFileState: file state at a checkpoint (row 3408); absent in older transports. */
  checkpointFileState?(
    params: V4ConversationCheckpointFileStateParams,
  ): Promise<V4ConversationCheckpointFileStateResult>;
  /** UI High level attachment upload; production wire for begin/chunk/commit/abort. */
  attachmentPut(
    params: V4AttachmentPutParams,
    options?: AttachmentUploadOptions,
  ): Promise<V4AttachmentPutResult>;
  /** has been sent image/video High level reading; Desktop Local video can be returned authorized URL, The rest of the cycle is small. */
  attachmentRead(
    params: ConversationAttachmentReadParams,
  ): Promise<{ bytes: Uint8Array; mediaType: string } | { url: string; mediaType: string }>;
  /** has been sent PDF The authorization range Read; not to read the full document first renderer. */
  attachmentReadRange(
    params: ConversationAttachmentReadParams & { offset: number; limit: number },
  ): Promise<{
    bytes: Uint8Array;
    mediaType: string;
    totalBytes: number;
    binding?: string;
    nextOffset: number | null;
  }>;
  /** Registered to the following ( v4/conversation/frame), Return the discharge function. */
  onFrame(
    listener: (
      frame: ConversationTopicFrame,
      context?: ConversationFrameDeliveryContext,
    ) => void,
  ): () => void;
  /** physical assembly atomic failure; projection No change, by store Started single-flight resync. */
  onAssemblyFault(
    listener: (fault: {
      topic: string;
      subscriptionId: string;
      reasonCode?: string;
      deliveryKind?: TopicFrameDeliveryKind;
    }) => void,
  ): () => void;
  /** CLI runtime or carry proxy to change the generation; transport It is cleared ownership/barrier/assembler. */
  onRuntimeRestart(listener: (reason?: "runtimeRestart" | "transportReplaced") => void): () => void;
  /**
   * CLI runtime to survive. unavailable in workspace-dispose Now arrived (now new) runtime It does not exist,
   * not to be re-abonned); available in the new process spawn The time arrived, and onRuntimeRestart Simultaneous at the same time.
   *
   * onRuntimeRestart Only in the new process spawn It was time, and agent It is a lazy start: a runtime
   * dispose with no one restarting the agent means the change notification never arrives, the draft pre-heating session is not rebuilt, the attachment card is
   * waitingSession, Until the user hand-to-hand point is sent once, it will be shut up. dispose Only this incident can be observed.
   *
   * Consumer by sessionsIndexStore The default mode is a subscription (with this method not subscribe) onRuntimeRestart),
   * Avoid the same change of generations being processed by both channels each once runtime lifecycle This method does not exist.
   */
  onRuntimeLifecycle?(listener: (state: "available" | "unavailable") => void): () => void;
}

export interface ConversationAttachmentReadParams {
  /** Read-only links use the existing generic, row-authorized attachment route. */
  readOnlyShare?: boolean;
  binding?: string;
  sessionId: string;
  ref: string;
  /** Only to decide whether to be consulted Desktop local video source; final MIME Still by CLI Authority is back. */
  mediaType?: string;
  /** New row is stable identity; previous snapshot Keep in the absence ref-only and compatible. */
  target?: ConversationRowTarget;
  attachmentIndex?: number;
  /** Dialog Stop the follow-up block request when closing, switching or deleting. */
  signal?: AbortSignal;
}

/** conversation topic key (and CLI Side of parseConversationTopic Export from the package again. */
export { conversationTopic } from "@orvlet/shared/orvlet-protocol-v4";
