import type { CreateSessionInput, ForkCommandResult } from "./session-store-records.js";
import type { GoalStatus, SessionGoal } from "../tools/target.js";
import type { MessageId, SessionId } from "./shared.js";
import type { MessageInfo } from "./session-store-message-info.js";
import type { MessageWithParts } from "./session-store-message-parts.js";
import type { SessionEntryInfo, SessionInputDelivery } from "./session-store-entries.js";
import type { SessionRevert } from "./session-store-identities.js";

export interface ForkCommitBundle {
  /** Exact scratchpad source guard, compared inside the existing fork transaction after replay admission. */
  scratchpadSource?: { sessionID: SessionId; expectedRevert: SessionRevert | null; entries: SessionEntryInfo[] };
  child: CreateSessionInput;
  messages: MessageWithParts[];
  entries: SessionEntryInfo[];
  /** Storage copy source (target) ID -> parent record ID); keeps only legacy disks and does not take part in model selection. */
  copySources?: { messages: Record<string, string>; parts: Record<string, string> };
  goal?: { source: SessionGoal; status: GoalStatus };
  initialInput?: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  };
  commandFact: {
    parentSessionId: string;
    sourceCommandId: string;
    ack: {
      commandId: string;
      status: "accepted";
      revisionAtDecision: number;
      result: ForkCommandResult;
    };
    metadata: Record<string, unknown>;
  };
}

/** Owner-prepared same-session branch and immutable state; no command or permission admission. */
export interface ConversationBranchCommitBundle {
  sessionID: SessionId;
  /** Preserve a missing legacy boundary only when the guarded scratchpad history is empty; no snapshot is fabricated. */
  legacyAbsentScratchpad?: true;
  /** Complete prior persisted branch; null denotes no revert. */
  expectedRevert: SessionRevert | null;
  /** Complete ordered persisted transcript cut, compared before any write. */
  expectedMessageIds: MessageId[];
  /** Exact rows of both guarded types, including empty sets; compares concurrent actor/redo writes. */
  expectedEntrySets: Array<{
    type: "runtime/pipeline_scratchpad" | "runtime/checkpoint_restore";
    entries: SessionEntryInfo[];
  }>;
  revert: SessionRevert & {
    kind: "conversation_rewind";
    branchGeneration: number;
    branchCutAfterMessageID: MessageId;
    keptMessageIDs: MessageId[];
  };
  /** New immutable scratchpad state and optional redo record; existing IDs cannot be overwritten. */
  entries: SessionEntryInfo[];
}

export interface SharedContextImportCommitBundle {
  session: CreateSessionInput;
  contextMessage: MessageWithParts;
  provenance: SessionEntryInfo;
}

/** A new local task and its transcript are committed atomically; existing identities are refused. */
export interface TaskImportCommitBundle {
  session: CreateSessionInput;
  messages: MessageWithParts[];
}

/** Compare the complete accepted transcript and append inert source rows atomically. */
export interface TaskImportRefreshBundle {
  sessionID: SessionId;
  directory: string;
  expectedMessages: MessageWithParts[];
  provenance: MessageInfo;
  messages: MessageWithParts[];
}

export type SharedContextImportStatus = "pending" | "reserved" | "attached" | "discarded";

export interface SharedContextImportTransition {
  sessionID: SessionId;
  contextId: string;
  expectedStatus: SharedContextImportStatus | readonly SharedContextImportStatus[];
  status: SharedContextImportStatus;
  /** queue/input identity or accepted user message identity for audit/recovery. */
  sourceId?: string;
}
