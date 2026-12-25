import type { MessageId, ModelToolContract } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type {
  DrainedPendingInputDiagnostics,
  RunModelTextRequestOptions,
  RuntimeModelStreamSnapshot,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { captureAssistantPersistenceAnchor } from "./turn-stop.js";
import type { createStreamingToolCoordinator } from "./streaming-tool-coordinator.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import type { querySourceForTask } from "./turn-model-step-usage.js";
import type { createStepStreamRuleWatch } from "./stream-rules.js";
import type { createStepLoopMonitorWatch } from "./loop-monitor.js";
import type { classifyOutputTokenContinuation } from "./turn-output-token-continuation.js";

export type ModelStepResult = "continue" | "output_continuation" | "break";

export type ModelStepOptions = {
    drainedSteerForNextRequest?: DrainedPendingInputDiagnostics;
    latestRealUserMessageIndex?: number;
    messages: RunModelTextRequestOptions["messages"];
    sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
    recordedMessages: RunModelTextRequestOptions["messages"];
    requestEntries: readonly RuntimeMessageEntry[];
    tools: ModelToolContract[];
  };

export type ModelStepContext = {
  model: RegularTurnLoopState["model"];
  modelStepIndex: number;
  modelStartedAt: number;
  assistantCreatedAt: number;
  assistantMessageId: MessageId;
  assistantPersistenceAnchor: ReturnType<typeof captureAssistantPersistenceAnchor>;
  querySource: ReturnType<typeof querySourceForTask>;
  executionModelSelection: Pick<RegularTurnLoopState["model"], "providerId" | "modelId">;
  executionContextWindow: RegularTurnLoopState["model"]["properties"]["contextWindow"];
  modelTraceContext: RunModelTextRequestOptions["traceContext"];
  streamingToolCoordinator: ReturnType<typeof createStreamingToolCoordinator>;
  networkEventStartIndex: number;
  streamRuleWatch: ReturnType<typeof createStepStreamRuleWatch>;
  loopMonitorWatch: ReturnType<typeof createStepLoopMonitorWatch>;
};
export type ModelStepDiagnostic = {
  toolCalls: ReturnType<AgentRuntimeInternal["extractToolCallsFromResult"]>;
  outputTokenContinuation: ReturnType<typeof classifyOutputTokenContinuation>;
};
export type ModelStepFailureSnapshot = {
  latestStreamSnapshot: RuntimeModelStreamSnapshot;
  latestFailedModelRequestId: string | undefined;
  latestModelRequestId: string | undefined;
};
