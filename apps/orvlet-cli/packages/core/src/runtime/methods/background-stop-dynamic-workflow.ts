// ============================================================
// Background-stop branch of the workflow run (the local_dynamic_workflow branch of runtime.stopBackgroundTask)
// ============================================================
//
// This is **the only cancellation route**. Both entries lead to the same implementation:
//   1. GUI: v4 `cancelBackgroundWork {workId}` → `app.cancelBackgroundTask`
//      → `runtime.cancelBackgroundTask` → `runtime.stopBackgroundTask` (lenient)
//   2. The model: `TaskStop` tool → `backgroundTaskControlPort.stopBackgroundTask`
//      (runtime-tools.ts wires it to the same `runtime.stopBackgroundTask`, strict: true)
// The two differ only in `strict` (strict returns not_running for a finished task and not a reward,
// which is fully consistent with the behavior that follows in this module — there is no second cancellation path.
//
// This module exists to limit the size of background.ts and avoid ever-increasing branch complexity.
// The background.ts side only retains one import and one branch.

import type { AgentRuntimeInternal } from "../internal.js";
import type {
  RuntimeBackgroundStopInitiator,
  RuntimeBackgroundStopResult,
  TypedRuntimeBackgroundStopTarget,
} from "./background-stop-types.js";

/**
 * Stop one workflow run: the taskId (≡ runId ≡ workId, no identity recorded)
 * `DynamicWorkflowRunPort.cancel`.
 *
 * Inside the port, abort the registered AbortController: stop the request in flight, kill the sandbox processes, and let the engine raise
 * `stop(initiator)`; the run becomes `stopped(user | model)` (**not** `errored` — the journal is the app's
 * permanent record, and the two states differ in semantics and resume UX; the harness must not mistake a stop for a failure.)
 *
 * Both failure modes return structured results rather than pretending to succeed:
 *   - The entire port is absent (non-connected hosts) → capability is not supported;
 *   - The port returns false for an unknown/already-computed run → not_found.
 */
export async function stopDynamicWorkflowBackgroundTask(
  this: AgentRuntimeInternal,
  target: TypedRuntimeBackgroundStopTarget,
  unsupported: (target: TypedRuntimeBackgroundStopTarget) => RuntimeBackgroundStopResult,
  initiator?: RuntimeBackgroundStopInitiator,
): Promise<RuntimeBackgroundStopResult> {
  const port = this.dynamicWorkflowRunPort;
  if (!port) {
    return unsupported(target);
  }
  // "Who stops" also aborts: the final notification is made later, and the waiter registry entry sits in between the two
  // The only shared state, written before the abort
  // Otherwise, the settlement may take a step forward to reading the empty value.
  if (initiator !== undefined && target.registryTask !== undefined) {
    this.runtimeTaskRegistry.update(target.taskId, (current) => ({
      ...current,
      stopInitiator: initiator,
    }));
  }
  // The reason cancel The Lack: run Financing is `stopped(user|model)`,
  // The final notification and GetWorkflowRun from journal Read “Who stops” and not just the one above registry to the bottom.
  // The user stops it themselves — AmendWorkflow is the one that read the rule without confirmation: the user merely expressed "stop", and the model then modifying should be asked again.
  const cancelled = await port.cancel(target.taskId, initiator);
  if (!cancelled) {
    return {
      ok: false,
      reason: "background_task_not_found",
      status: "lost",
      taskId: target.taskId,
      type: "local_dynamic_workflow",
    };
  }
  return {
    ok: true,
    status: "cancelled",
    taskId: target.taskId,
    type: "local_dynamic_workflow",
  };
}
