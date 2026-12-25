import type { TraceContext } from "../tracing/tracer.js";
import type { ToolCallId } from "./shared.js";

export interface CoordinatorResponseRequest {
  childToolCallId: ToolCallId | string;
  summary: string;
  message: string;
  trace: TraceContext;
}

export interface CoordinatorResponseResult {
  status: "success" | "failed";
  responseId: string;
  message: string;
  error?: string;
}

export interface CoordinatorResponsePort {
  // child session/agent/parent identity by port closure Connected, the model cannot cover the route.
  // Synchronize returns to ensure response command After the father’s command, child tool result to be completed.
  respond(request: CoordinatorResponseRequest): CoordinatorResponseResult;
}
