import type {
  ToolExecutionSpanWriter,
  SkillTelemetryMetadata,
  TraceContext,
} from "@orvlet/contracts";
import type { prepareInitialToolExecutionInput } from "../input-normalization.js";
import type {
  ToolExecutionContext,
  ToolExecutionResult,
  ExecutableToolCall,
} from "../types.js";
import type { BackgroundTaskTracker } from "./background-tasks.js";
import type { runPreToolUseHooks } from "./hook-flow.js";
import type { resolveToolPermission } from "./permission-flow.js";
import type { ToolDeadline } from "./timeout.js";
import type { ToolExecuteOptions, ToolExecutorDeps } from "./types.js";
import type { resolveToolEntryModelContract } from "../model-contract.js";
import type { createNestedToolCallPort } from "./nested-tool-calls.js";

export type ToolCallAdmission = {
  episodePermit?: Extract<ReturnType<ReturnType<import("../repository-episode.js").RepositoryToolEpisode["bind"]>>, { status: "admitted" }>;
  sequence?: Awaited<ReturnType<import("../sequence-port.js").ToolSequencePort["admit"]>>;
  deps: ToolExecutorDeps;
  backgroundTasks: BackgroundTaskTracker;
  toolCall: ExecutableToolCall;
  canonicalToolCall: ExecutableToolCall;
  totalStartedAt: number;
  options: ToolExecuteOptions | undefined;
  telemetry: ToolExecutionSpanWriter | undefined;
  model: ToolExecutionContext["model"];
  entry: ReturnType<typeof resolveToolEntryModelContract>;
  mode: ReturnType<ToolExecutorDeps["getMode"]>;
  traceContext: TraceContext;
  traceId: TraceContext["traceId"];
  turnId: ToolExecutionContext["turnId"];
  executeNested: Parameters<typeof createNestedToolCallPort>[0]["execute"];
};
type ToolCallPermissionResult = Extract<Awaited<ReturnType<typeof resolveToolPermission>>, { allowed: true }>;
export type PermittedToolCall = ToolCallAdmission & {
  executionInput: ReturnType<typeof prepareInitialToolExecutionInput>["input"];
  preToolHookResult: Awaited<ReturnType<typeof runPreToolUseHooks>>;
  permissionWaitMs: ToolCallPermissionResult["permissionWaitMs"];
  permissionRuleId: ToolCallPermissionResult["permissionRuleId"];
  workflowActorsFullAccess: ToolCallPermissionResult["workflowActorsFullAccess"];
  externalDirectoryAccess: ToolCallPermissionResult["externalDirectoryAccess"];
};
export type ToolCallHandlerState = {
  readFileStateMetadata: ToolExecutionResult["readFileStateMetadata"];
  failureStage: "handler" | "serialize" | "post_hook";
  skillTelemetryMetadata: SkillTelemetryMetadata | undefined;
};
export type ToolCallHandler = PermittedToolCall & {
  startTime: number;
  deadline: ToolDeadline;
  executionAbortController: AbortController;
  emitEvent: ToolExecutionContext["emitEvent"];
  state: ToolCallHandlerState;
};
