import type { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import type { SessionUsageSeed } from "./product-projection-leaf-types.js";
import type { SessionsIndexPublisher } from "./sessions-index-publisher.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import { ConversationV4GatewayPublicMethodContract } from "./v4-gateway-leaf-method-contract-public.js";
import type {
  FlushState,
  HydrationBuffer,
  RawSequenceState,
  V4SubscribeDispatchResult,
} from "./v4-gateway-leaf-types.js";
import type { WorkspaceConfigPublisher } from "./workspace-config-publisher.js";
import type { MessageWithParts, SessionEvent } from "@orvlet/contracts";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type {
  AttachmentRef,
  ConversationRowTarget,
  RoutedTopicFrame,
  SubscribeAck,
  WorkspaceConfigState,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayHelpersMethodContract extends ConversationV4GatewayPublicMethodContract {
  protected abstract clearConnectionFlushTimers(connectionId: string): void;

  protected abstract flushConnection(connectionId: string): void;

  protected abstract ingestNormalizedEvent(sessionId: string, event: SessionEvent): void;

  protected abstract releaseDetachedChild(childId: string): void;

  protected abstract fanOutToIndex(sessionId: string, event: SessionEvent): void;

  protected abstract publishCurrentSummaryToIndex(sessionId: string): void;

  protected abstract resolveIndexMeta(sessionId: string): {
    createdAt: number;
    lastActivityAt: number;
    parentSessionId?: string;
  };

  protected abstract flushIndex(workspaceId: string, onlyConnectionId?: string): void;

  protected abstract ensureIndexPublisher(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher>;

  protected abstract ensureIndexPublisherExclusive(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher>;

  protected abstract pullWorkspaceConfig(workspaceId: string): Promise<WorkspaceConfigState | null>;

  protected abstract ensureConfigPublisher(workspaceId: string): Promise<WorkspaceConfigPublisher>;

  protected abstract flushConfig(workspaceId: string, onlyConnectionId?: string): void;

  protected abstract readWorkflowArtifactPayload(params: {
    sessionId: string;
    runId: string;
    artifactId: string;
    version: number;
  }): Promise<{ bytes: Uint8Array; mediaType: string }>;

  protected abstract ensureHostRecordForJournalRead(sessionId: string): Promise<void>;

  protected abstract resolveQueryRowTarget(
    publisher: ConversationTopicPublisher,
    params: {
      target: ConversationRowTarget;
      baseRevision: number;
      baseLogEpoch: string;
    },
    action: "fileChanges" | "fileRewindPreview",
  ): Extract<ReturnType<ConversationTopicPublisher["resolveRowActionTarget"]>, { ok: true }>;

  protected abstract resolveReadableMediaAttachment(
    publisher: ConversationTopicPublisher,
    sessionId: string,
    ref: string,
    target?: { rowId: number; entityId: string },
    attachmentIndex?: number,
  ): { attachment: AttachmentRef; messageId?: string; attachmentIndex?: number } | null;

  protected abstract readAttachmentPayload(
    sessionId: string,
    ref: string,
    mime: string,
    messageId?: string,
    attachmentIndex?: number,
    allowGeneric?: boolean,
  ): Promise<{ bytes: Uint8Array; mediaType: string }>;

  protected abstract pruneBinaryReadCache(now?: number): void;

  protected abstract deleteBinaryReadCacheEntry(key: string): void;

  protected abstract cleanupSessionRuntime(
    sessionId: string,
    options: { clearCommandInbox: boolean; notifyIndexRemoved: boolean },
  ): void;

  protected abstract ensurePublisher(sessionId: string): ConversationTopicPublisher;

  protected abstract seedPublisherConfig(sessionId: string, publisher: ConversationTopicPublisher): void;

  protected abstract ensureColdReadyPublisher(
    sessionId: string,
    resumeThoughtLevel?: string,
    workspace?: OrvletWorkspaceRef,
  ): Promise<ConversationTopicPublisher>;

  protected abstract hydratePublisher(
    sessionId: string,
    persistedMessages?: MessageWithParts[],
    forceRebuild?: boolean,
  ): Promise<ConversationTopicPublisher>;

  /**
   * The one retry of each accepted run of a task that never started (specs/interrupted-turns.md,
   * "Accepted runs that never started", row 3177). Runs at most once per task in this process.
   */
  protected abstract retryUnstartedRuns(sessionId: string): Promise<void>;

  protected abstract performHydration(
    sessionId: string,
    buffer: HydrationBuffer,
    persistedMessages?: MessageWithParts[],
    forceRebuild?: boolean,
  ): Promise<ConversationTopicPublisher>;

  protected abstract normalizeRuntimeEventSequence(sessionId: string, event: SessionEvent): SessionEvent[];

  protected abstract getOrCreateRawSequenceState(sessionId: string): RawSequenceState;

  protected abstract resolveProjectionEventCommit(sessionId: string, eventId: string): void;

  protected abstract rejectProjectionEventCommit(sessionId: string, eventId: string, error: Error): void;

  protected abstract rejectProjectionEventWaiters(sessionId: string, error: Error): void;

  protected abstract hasLiveConversation(sessionId: string): boolean;

  protected abstract seedPublisherUsage(
    sessionId: string,
    publisher: ConversationTopicPublisher,
    persistedMessages?: MessageWithParts[],
    loadedSeed?: SessionUsageSeed | null,
  ): Promise<void>;

  protected abstract scheduleFlush(
    routeKey: string,
    state: FlushState,
    publisher: ConversationTopicPublisher,
  ): void;

  protected abstract emitReservation<F extends RoutedTopicFrame>(
    reservation: TopicFrameReservation<F>,
  ): boolean;

  protected abstract subscribeDispatch<F extends RoutedTopicFrame>(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<F> | null,
    afterCommit?: () => void,
  ): V4SubscribeDispatchResult<F>;
}
