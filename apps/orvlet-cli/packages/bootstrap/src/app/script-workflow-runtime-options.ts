import type { TraceContext } from "@orvlet/contracts";
import type { ScriptWorkflowAgentRuntimeDeps } from "./script-workflow-child-runtime.js";
import type { PrepareUserExecutionBoundary } from "./types.js";

export interface ScriptWorkflowRuntimeDeps extends ScriptWorkflowAgentRuntimeDeps {
  prepareUserExecutionBoundary: PrepareUserExecutionBoundary;
  traceContext: TraceContext;
}

export type ScriptWorkflowRunOptions = {
  abortSignal?: AbortSignal;
  onEvent?: (event: unknown) => void | Promise<void>;
} & Parameters<PrepareUserExecutionBoundary>[0];
