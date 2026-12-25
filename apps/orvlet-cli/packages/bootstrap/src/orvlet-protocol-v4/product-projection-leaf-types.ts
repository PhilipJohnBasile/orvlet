import type { CanonicalUserIntentFact } from "./event-normalizer.js";
import type {
  ModelSelectedPayload,
  SessionEvent,
  TaskServiceTierSelection,
  TurnInputIntentMetadata,
} from "@orvlet/contracts";
import type {
  ConversationRow,
  HookInvocationRow,
  RunningSubagentSummary,
  SessionUsageState,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { TaskRoutingState } from "@orvlet/shared/task-routing";

// ProductProjection — CLI Authority Projects' second reducer.
// Entry point: the CLI event journal (SessionEvent, source of Authority Facts); output: ConversationDelta[].
// Improvement of the reuse convention apply (applyConversationDeltas) — projects and delta flow
// Bit consistency is guaranteed at build time; the golden test independently reruns and cross-confirms it.
//
// covered by: session/turn lifecycle, streamed text/Thinking → tool call state machine,
// interaction capability, turn-steer queue, usage, retry through final rejection,
// compact marker, goal state machine, fork marker. Exported below (TopicFrame/subscribe).
// review is a single source of judgment; the projection implements the "application strategy" (advance/no_current to accept,
// the rest is ignored; the flow waits for onSessionResumed to be empty).
// (keeps the link monotonicity subpath; the discovery barrel should re-export
// will be packages/ui's Desktop Build Chain Analysis Failure App. It cannot be opened after reboot.)

export type HookInvocationRowContent = Omit<
  HookInvocationRow,
  | "actions"
  | "createdAt"
  | "createdAtSeq"
  | "entityId"
  | "productTurnId"
  | "rowId"
  | "turnId"
  | "visibility"
>;

export interface PendingSessionHookInvocation {
  firstEvent: SessionEvent;
  content: HookInvocationRowContent;
}

/**
 * config Seed: Initial projection/Cold recovery after runtime The real value of the injection.
 * In the course of the event ( ModelSelected / SessionModeChanged)Relationship: Seeds Only Fill “The Event Is Not
 * The field to touch — the priority is always the priority ("the final value is based on the log").
 */
export interface SessionConfigSeed {
  turnBriefs?: { enabled: boolean };
  permissionGrant?: { interactionId: string };
  planEnabled?: boolean;
  modelSelection?: ModelSelectedPayload["modelSelection"];
  provider?: string;
  model?: string;
  thought?: string;
  thoughtLevels?: readonly string[];
  mode?: string;
  /** Main-agent profile (specs/agent-profiles.md); fixed for the session, never changed by events. */
  agentProfile?: { id: string; name: string; generationDefaults?: import("@orvlet/shared").AgentGenerationDefaults };
  /** External ACP agent (specs/external-agents.md); binding, idle mode and prompt time follow runtime events. */
  externalAgent?: {
    executionRole?: "text-only" | "read-only";
    id: string;
    title: string;
    worktree?: { path: string; branch: string };
    idleCompactionMode?: import("@orvlet/contracts").ExternalAgentIdleCompactionMode;
    lastPromptAt?: number;
    lastTurnEndedAt?: number;
    compactionHandledForPromptAt?: number;
    options?: import("@orvlet/shared/external-agents").ExternalAgentOptionView[];
    selectedOptions?: Record<string, string>;
  };
  /** The task's advisor model (specs/advisor-model.md); null = off. Later AdvisorModelChanged events win. */
  advisorModel?: { providerId: string; modelId: string } | null;
  /** The task's subagent delegation mode (specs/subagent-delegation-controls.md); runtime state read at each seed. */
  subagentDelegation?: "off" | "on_request" | "proactive";
  /** Model routing and review loops (specs/model-routing-and-review-loops.md); null = off. Later events win. */
  taskRouting?: TaskRoutingState | null;
  /** Permission profile (specs/permission-profiles.md); fixed for the session. */
  permissionProfile?: { id: string; name: string };
  /**
   * Per-task memory switch (specs/instruction-controls.md); null = memory is not available to the
   * task. Later TaskMemoryChanged events win.
   */
  taskMemory?: { enabled: boolean } | null;
  /** Legacy per-task priority alias (specs/session-fast-mode.md). Later events win. */
  fastMode?: boolean;
  /** Per-task processing tier; absent seeds from the legacy fast-mode alias when available. */
  serviceTierSelection?: TaskServiceTierSelection;
}

export interface SessionUsageSeed {
  contextWindow: Omit<NonNullable<SessionUsageState["contextWindow"]>, "maxTokens"> & {
    maxTokens: number | null;
  };
  cumulative?: Partial<SessionUsageState["cumulative"]>;
}

export interface ContextWindowProjectionState {
  maxTokens: number | null;
  touchedByEvent: boolean;
  usedTokens: number;
}

export interface SessionSubagentsSeed {
  revision: number;
  childSessionIds: string[];
  running: RunningSubagentSummary[];
}

export interface StableForkCandidate {
  productTurnId: string;
  transcriptTurnId: string;
  startMessageId: string | null;
  boundaryMessageId: string;
}

export type StableForkCandidateResolution =
  | { ok: true; candidate: StableForkCandidate }
  | {
      ok: false;
      reasonCode:
        | "guard.forkAssistantOnly"
        | "guard.forkTargetNotStable"
        | "guard.forkTargetAmbiguous"
        | "guard.compactOperationLock";
    };

export interface ConversationEditTarget {
  entityId: string;
  productTurnId: string;
  transcriptMessageId: string;
  coveredByStableCompact: boolean;
  intent: {
    kind: "sendText" | "sendGoalCommand";
    text: string;
    sourceCommandId?: string;
    clientId?: string;
    attachments?: CanonicalUserIntentFact["attachments"];
    queueItemId?: string;
    admissionSeq?: number;
    admittedAt?: number;
    requestedDelivery?: "auto" | "startNow" | "queue" | "guide";
    admittedDelivery?: "startNow" | "queue" | "guide";
    fallbackReasonCode?: string;
    modelSelection?: TurnInputIntentMetadata["modelSelection"];
    mode?: TurnInputIntentMetadata["mode"];
    planEnabled?: boolean;
    useModelCardDefaults?: boolean;
    turnOrigin?: "remote-bridge";
    provenance?: CanonicalUserIntentFact["provenance"];
  };
}

export type ConversationRowTargetAction =
  | "forkAssistant"
  | "editUserQuery"
  | "retryTurn"
  | "applyFileRewind"
  | "fileChanges"
  | "fileRewindPreview"
  | "setAssistantFeedback"
  | "editAssistantMessage"
  | "retryDeniedToolCall"
  | "generateTurnBrief"
  | "summarizeUpTo";

export type ConversationRowTargetResolution =
  | {
      ok: true;
      action: ConversationRowTargetAction;
      row: ConversationRow;
      editTarget?: ConversationEditTarget;
      messageId?: string;
      messageIds?: string[];
    }
  | {
      ok: false;
      status: "stale" | "rejected";
      reasonCode: "proto.staleTarget" | "guard.actionUnavailable" | "guard.retryUnavailable";
    };

export interface FileToolInputPreviewState {
  lastPublishedAt: number | null;
  pendingAppend: string;
}

export type TurnModelBaseline =
  | { kind: "silentInitial" }
  | { kind: "sourceLess" }
  | { kind: "known"; provider: string; model: string; thought: string; mode?: string };
