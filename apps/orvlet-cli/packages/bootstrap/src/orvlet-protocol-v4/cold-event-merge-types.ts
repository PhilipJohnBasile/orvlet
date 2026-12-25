import { type MessageWithParts, type SessionEntryInfo, type SessionEvent, type SessionGoal, type TurnFileChangeSummary } from "@orvlet/contracts";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { type HydratedGoalVerificationEntry } from "./transcript-hydration.js";


export interface ConversationMaterializationSource {
  contextCapacityNoticeEntries?: SessionEntryInfo[];
  turnBriefEntries?: SessionEntryInfo[];
  goalVerificationEntries: HydratedGoalVerificationEntry[];
  memoryEvents: SessionEvent[];
  messages: MessageWithParts[];
  /** shared_context is still provider-only; it is only sanitized handover metadata. */
  sharedContextImport?: ConversationSnapshot["sharedContextImport"];
  /** session_target exists only on a successful read; an explicit null is also permanent authority. */
  target?: SessionGoal | null;
  /**
   * Turn ids of stored messages that are not on the active branch (cut by a rewind or a checkpoint
   * restore, specs/checkpoints.md). Their memory events must not bring the rows back.
   */
  inactiveTurnIds?: string[];
}

export interface PersistedConversationMaterializationStore {
  getSession(sessionId: import("@orvlet/contracts").SessionId): Promise<{
    title?: string;
    revert?: {
      branchCutAfterMessageID?: import("@orvlet/contracts").MessageId;
      branchGeneration?: number;
      createdMessageID?: import("@orvlet/contracts").MessageId;
      keptMessageIDs?: import("@orvlet/contracts").MessageId[];
      targetMessageID?: import("@orvlet/contracts").MessageId;
    };
  } | null>;
  messages(input: { sessionID: import("@orvlet/contracts").SessionId }): Promise<MessageWithParts[]>;
  readTarget(input: {
    sessionID: import("@orvlet/contracts").SessionId;
  }): Promise<SessionGoal | null>;
  sessionEntries?(input: {
    sessionID: import("@orvlet/contracts").SessionId;
    type?: string;
  }): Promise<SessionEntryInfo[]>;
}

export interface ColdEventMergeDiagnostic {
  code:
    | "cold_merge.durable_event_suppressed"
    | "cold_merge.ambiguous_legacy_turn_preserved"
    | "cold_merge.settled_queue_event_suppressed"
    | "cold_merge.memory_boundary_preserved"
    | "cold_merge.non_product_event_suppressed"
    | "cold_merge.inactive_branch_event_suppressed"
    | "cold_merge.unclassified_event_preserved";
  count: number;
  eventTypes: Record<string, number>;
}

export interface ColdEventMergeResult {
  diagnostics: ColdEventMergeDiagnostic[];
  events: SessionEvent[];
  usedDurableTranscript: boolean;
}

export interface MergeInput {
  contextCapacityNoticeEntries?: readonly SessionEntryInfo[];
  contextWindow?: number;
  fileChangeSummariesByMessageId?: ReadonlyMap<string, TurnFileChangeSummary>;
  goalVerificationEntries?: readonly HydratedGoalVerificationEntry[];
  memoryEvents: readonly SessionEvent[];
  messages: readonly MessageWithParts[];
  sessionId: string;
  target?: SessionGoal | null;
  /** Finished turns of stored messages outside the active branch; their memory events are dropped. */
  inactiveTurnIds?: readonly string[];
}

export interface DurableBoundaryKeys {
  compact: Set<string>;
  fork: Set<string>;
  goal: Set<string>;
}
