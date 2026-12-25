// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
import type { ModelSelection, TurnFileChangeSummary } from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import { type ErrorAttribution } from "@orvlet/shared/orvlet-protocol-v4";


export type PushEvent = (
  type: SessionEventType,
  payload: unknown,
  turnId?: string,
  sourceTimestampMs?: number,
  recordedTimestampMs?: number,
) => void;

export type TurnResultForHydration = "success" | "cancelled" | "error_during_execution";

export interface AssistantSynthesisState {
  toolCallCount: number;
  resultType: TurnResultForHydration;
}

export interface ParsedSubagentOutput {
  agentId?: string;
  agentType?: string;
  childSessionId?: string;
  description?: string;
  parentToolCallId?: string;
  prompt?: string;
  summaryText?: string;
}

export interface SynthesizeOptions {
  sessionId: string;
  /**
   * current session The authoritate of the actual model is selected in the bottom window.
   * transcript Only sustainable token Use, no persistence model capability, must be current workspace registry to inject.
   */
  contextWindow?: number;
  /** Synthesized Standard Time Sign (Curability: No) Date.now, by the calling party to the first message time). */
  baseTimestampMs?: number;
  /**
   * session_entry legacy The source goal verify The fact:
   * There is anchor by the anchorAssistantMessageId fall to match assistant After that,
   * none anchor/anchor The disadvantage falls to the end of the known time line; and timeline part by key Go to Weight.
   */
  goalVerificationEntries?: readonly HydratedGoalVerificationEntry[];
  /**
   * workspace checkpoint artifact as true user messageId The rebuilt single round summary.
   * transcript Without this field, it must be graphically injected ModelComplete can be kept live/cold The equal price.
   */
  fileChangeSummariesByMessageId?: ReadonlyMap<string, TurnFileChangeSummary>;
}

/** goal verify The facts are in a form: timeline part (The new contract and session_entry (legacy The subject is shared. */
export interface GoalVerificationFact {
  key: string;
  targetId: string;
  verificationId: string;
  goalIteration?: number;
  anchorAssistantMessageId?: string;
  anchorTurnId?: string;
  status?: string;
  verification?: unknown;
}

// ── session_entry legacy The source──
// in history goal verify The main persistence is session_entry (The observation 1,402 to vs timeline part
// only 10 and the entry.data Preserve the original event payload. Read the source targetId_goalIteration
// Weight to: timeline part and entry The same fact is expressed only once (for the first to the first, anchor The word is consistent).
export interface HydratedGoalVerificationEntry {
  payload: {
    targetId: string;
    status?: string;
    verificationId: string;
    verification?: unknown;
    goalIteration?: number;
    anchorAssistantMessageId?: string;
    anchorTurnId?: string;
  };
  sequenceNumber?: number;
  timeCreated: number;
}

// ── Roundly Selected Facts──
// modelChange marker by projected TurnStarted time comparison lastTurnModel and config produced by;
// No cold recovery ModelSelected Event, here recreates the persistence version of each turn.
// Source of priority: user prompt of model Presentation and presentation (with presentation and submission) config of consensus;
// preface The Wheel (No) user)take assistant Facts of Synthesis timeline Host News
// (semantics.kind=timeline_event)of model It is the host compatible occupation, not the real fact.
export interface HydratedTimelineModel {
  modelSelection: ModelSelection;
  previousModelSelection?: ModelSelection | null;
}

export interface TurnOutputCollection {
  failure?: {
    type: string;
    message: string;
    attribution?: ErrorAttribution;
    retryable?: boolean;
    data?: unknown;
  };
  nextIndex: number;
  resultType: TurnResultForHydration;
  toolCallCount: number;
  historyRoundCount: number;
  turnEndedAtMs: number;
  output?: unknown;
}
