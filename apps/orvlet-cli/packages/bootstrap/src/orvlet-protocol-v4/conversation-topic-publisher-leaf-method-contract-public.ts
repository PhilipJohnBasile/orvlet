import type { TaskShareCursor } from "@orvlet/shared/taskShare";
import type { ProjectionPayloadTooLargeError } from "./conversation-topic-publisher-leaf-error.js";
import { ConversationTopicPublisherStateContract } from "./conversation-topic-publisher-leaf-state-contract.js";
import type {
  ConversationResyncRequest,
  ConversationSubscribeParams,
  ConversationSubscribeResult,
} from "./conversation-topic-publisher-leaf-types.js";
import type {
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
  StableForkCandidateResolution,
} from "./product-projection.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  CommandEnvelope,
  ConversationRowTarget,
  ConversationSnapshot,
  ConversationTopicFrame,
  DeliveryProfileName,
  V4ConversationPlansResult,
  V4ConversationRowsRangeResult,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherPublicMethodContract extends ConversationTopicPublisherStateContract {
  abstract getSnapshot(): ConversationSnapshot;

  abstract getWireSnapshotLogicalBytes(): number;

  abstract resolveStableForkCandidate(rowId: number): StableForkCandidateResolution;

  abstract seedConfig(seed: SessionConfigSeed): void;

  abstract seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void;

  abstract seedUsage(seed: SessionUsageSeed): void;

  abstract seedInterruption(interruption: ConversationSnapshot["interruption"]): void;

  abstract seedImportSync(importSync: ConversationSnapshot["importSync"]): void;

  abstract seedSubagents(seed: SessionSubagentsSeed): void;

  abstract measureInputAdmissionProjectionBytes(
    envelope: CommandEnvelope,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): number | null;

  abstract getRowsRange(
    params: { beforeRowId?: number; limit: number; sharePage?: { cursor?: TaskShareCursor } },
    deliveryProfile?: DeliveryProfileName,
  ): V4ConversationRowsRangeResult;

  abstract getPlans(): V4ConversationPlansResult;

  abstract getMessageIdForRow(rowId: number): string | null;

  abstract resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution;

  abstract getMessageIdsForTurnRow(rowId: number): string[];

  abstract getMessageIdsFromTurnRow(rowId: number): string[];

  abstract isLatestAssistantSegmentRow(rowId: number): boolean;

  abstract isLatestRetryAssistantRow(rowId: number): boolean;

  abstract isLatestEditableUserRow(rowId: number): boolean;

  abstract getTurnIdForRow(rowId: number): string | null;

  abstract getDroppedContentStreamEventCount(): number;

  abstract getTurnRewindAnchor(rowId: number): string | null;

  abstract ingest(event: SessionEvent): void;

  abstract rehydrate(
    events: readonly SessionEvent[],
    options?: { onPayloadTooLarge?: (error: ProjectionPayloadTooLargeError) => void },
  ): void;

  abstract subscribe(params: ConversationSubscribeParams): ConversationSubscribeResult;

  abstract subscribeReserved(params: ConversationSubscribeParams): ConversationSubscribeResult;

  abstract unsubscribe(subscriptionId: string, connectionId?: string): void;

  abstract hasSubscription(subscriptionId: string, connectionId?: string): boolean;

  abstract hasSubscribers(): boolean;

  abstract connectionIdForSubscription(subscriptionId: string): string | null;

  abstract reserveFlush(subscriptionId: string): TopicFrameReservation<ConversationTopicFrame> | null;

  abstract flush(subscriptionId: string): ConversationTopicFrame | null;

  abstract resyncReserved(
    subscriptionId: string,
    request: ConversationResyncRequest,
  ): ConversationSubscribeResult | null;

  abstract resync(subscriptionId: string): ConversationTopicFrame | null;
}
