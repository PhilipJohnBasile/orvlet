import type {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  SessionEvent,
  TraceContext,
  Model,
} from "../deps.js";
import type { getRuntimeEntriesToSummarize, selectCompactEntries } from "../helpers/index.js";
import type { CompactTimelineContext, RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { CompactAttemptOutcome } from "./turn-loop-state.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { CompactPreservedSegment, MessageId } from "@orvlet/contracts";

type ActiveCompactOptions = {
    abortSignal?: AbortSignal;
    compactContextTelemetry?: {
      inputTokens: number;
      policyContextWindowTokens: number;
      thresholdTokens?: number;
      tokenSource: "estimate" | "provider_usage";
    };
    autoCompactThreshold?: number;
    compactReason?: CompactReason;
    initialPromptTooLongCause?: unknown;
    phase?: CompactPhase;
    sourceCommandId?: string;
    trigger?: CompactTrigger;
    model?: Model;
    activeEntries?: readonly RuntimeMessageEntry[];
    /** "Summarize up to here": keep this user message and everything after it (specs/partial-compaction.md). */
    preserveFromMessageId?: MessageId;
  };

export type ActiveCompactSelection = {
  currentSelection: ReturnType<typeof selectCompactEntries>;
  preservedEntries: ReturnType<typeof selectCompactEntries>["preservedEntries"];
  entriesForSummary: ReturnType<typeof selectCompactEntries>["entriesForSummary"];
  entriesToSummarize: ReturnType<typeof getRuntimeEntriesToSummarize>;
  /** "Summarize up to here": the stored messages kept verbatim (specs/partial-compaction.md). */
  upTo?: { preservedSegment: Omit<CompactPreservedSegment, "anchorMessageId">; keptMessageCount: number };
};
export type ActiveCompactModelInput = {
  options: ActiveCompactOptions;
  customInstructions: string | undefined;
  turnTraceContext: TraceContext;
  events: SessionEvent[];
  compactModel: Model;
  activeEntries: RuntimeMessageEntry[];
  trigger: CompactTrigger;
  useMidConversationSystem: boolean | undefined;
  selection: ActiveCompactSelection;
  attempt: number;
  compactTimeline: CompactTimelineContext;
  preCompactTokenCount: number;
};
export type ActiveCompactResult = {
  displayText: string;
  entries: readonly RuntimeMessageEntry[];
  outcome: Extract<CompactAttemptOutcome, "compacted" | "skipped">;
  tokenCount: number;
};
export type ActiveCompactSummary = {
  summary: string;
  summaryTraceContext: TraceContext;
  modelResult: RuntimeModelTextResult | undefined;
  providerPostCompactTokenCount: number | undefined;
};
export type ActiveCompactCommitInput = ActiveCompactModelInput & ActiveCompactSummary & {
  maxAttempts: number;
  compactReason: CompactReason;
  phase: CompactPhase;
  lastSummarizedMessageId: AgentRuntimeInternal["latestConversationMessageId"];
};
