import { CREATE_WORKFLOW_TOOL_NAME, type TraceContext } from "@orvlet/contracts";
import type { ExecutableToolCall } from "../../tool/types.js";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * Reinsert a **recovered** dwf run back into tracking.
 *
 * The submit-tracking route tool executor in CreateWorkflow returns when backgrounding completes automatically; resume
 * is a v4 command with no tool call in flight, so four things have nobody to do them: runtime-task registry registration (**session
 * reclamation**—if it missed a running run, it is recovered when idle; the completion notification has nowhere to submit; BackgroundTaskStarted
 * (backgroundWorks panel + cancellable flag and queries/final waiter). This method synthesizes them into one
 * tool-description executor, the same as trackBackgroundTask; the four things are changed at once.
 *
 * Field descriptions:
 *   - `id` uses **the original toolCallId** (restored from dwf_run.tool_call_id)—it is the key linking the tool card to the details page
 *     and to the registry parentToolCallId; an old run has no resume preview id (observable,
 *     no real tool is used).
 *   - `name` same as CreateWorkflow: the per-tool lifecycle division (photo/waiting/cancel/notification format) is all looked up in tables by it.
 *   - `input.name` shows the chain name (workflowTaskSubject)—the resume command can carry it; when absent,
 *     the tracker falls back to taskId; the UI uses fallbackName (same as the submit path).
 *
 * turnId is intentionally absent: resume is started by a UI command and does not belong to any model round (and the run progress event
 * rootTraceContext source, see dynamic-workflow-run-progress.ts).
 */
export async function trackResumedDynamicWorkflowRun(
  this: AgentRuntimeInternal,
  input: { runId: string; toolCallId?: string; name?: string; traceContext?: TraceContext },
): Promise<void> {
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const toolCall: ExecutableToolCall = {
    id: input.toolCallId ?? `resume-${input.runId}`,
    name: CREATE_WORKFLOW_TOOL_NAME,
    input: input.name === undefined ? {} : { name: input.name },
  };
  await this.executor.trackExternalBackgroundTask(
    toolCall,
    { backgroundTaskId: input.runId, status: "backgrounded" },
    traceContext,
    undefined,
  );
}
