import type {
  createPartId,
  MessageId,
  ModelToolCall,
  ToolCallId,
  TraceContext,
  ToolCall,
  ToolExecutionResult,
} from "../deps.js";
import type { RuntimeModelTextResult, StreamedToolExecutionResult } from "../types.js";

export type ModelToolStepOptions = {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    modelTraceContext: TraceContext;
    result: RuntimeModelTextResult;
    streamedToolResults?: StreamedToolExecutionResult[];
    toolCalls: ModelToolCall[];
};
export type ModelToolStepProjection = {
  streamedResultsById: Map<ToolCallId, StreamedToolExecutionResult>;
  toolCallById: Map<string, ToolCall>;
  toolParts: Map<string, {
    partID: ReturnType<typeof createPartId>;
    blockIndex?: number;
    declarationIndex: number;
    input: Record<string, unknown>;
    startedAt: number;
  }>;
  results: ToolExecutionResult[];
};
