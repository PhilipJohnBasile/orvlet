/**
 * workflow run progress events → the parent session's supplement to create-app's `onRunEvent` (that is all it is).
 *
 * Kept separate and not inside create-app, so that the three items below — **the down-path** — can be tested directly:
 * they all belong to the "run in flight, observation hit a problem" category; any one letting an exception escape would hang a running run,
 * whereas the run's truth is the journal — progress is only an observation and must never be able to end it.
 */

import type { DynamicWorkflowRunProgressPayload, Logger, SessionId } from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";

interface DynamicWorkflowRunProgressSinkDeps {
  /** Inertia to take runtime: run service in runtime The construction**beforehand**It is built (it is runtime one of the dependencies). */
  getRuntime: () => AgentRuntime;
  /** this app The session to which it belongs. run of parentSessionId It must be equal to it, see the identity gate below. */
  sessionId: SessionId;
  logger?: Logger;
}

/**
 * Create a progressive shift. return function**Never leave unusual, never return rejected promise**.
 *
 * ## The identity gate ( load-bearing)
 *
 * The incident must fall**Start this run The session**Today, it is based on the structure 1:1:
 *
 *   OrvletApp ──1:1── AgentRuntime ──1:1── sessionId        (create-app: `new AgentRuntime(sessionId, …)`)
 *        └──1:1── run service (this app The port is not borrowed
 *   CreateWorkflow handler The time of submission `parentSessionId = context.sessionId`
 *
 * while**only** app The top runtime can get `dynamicWorkflowRunPort`: subagent The child runtime The Dependency Objects
 * (`core/src/runtime/methods/subagent.ts` of `new AgentRuntime(...)`)and workflow actor runtime
 * (`script-workflow-child-runtime.ts`)All of**Not included**The port (verified verbatim), so the subsession could not walk
 * submit — their CreateWorkflow returning to the port → this is the path of diagnosis.
 *
 * So the `getRuntime()` It is the right one runtime.**But this unchanged form will not be written and will be changed by the future people**:
 * If someone puts the port in runtime , subsession started run It will put the incident into**Father**session
 * transcript — one does not report mistakes, only makes the event appear in the wrong dialogue bug. This is more obvious than identity
 * When not equal**Not adding**and log guidance: prefer a missing projection over contaminating another session's transcript.
 * (I really want to support the start of the meeting run, it is necessary to sessionId find out runtime the registration, and bootstrap no side —
 * The child runtime live in core It was a change with its own design.)
 */
export function createDynamicWorkflowRunProgressSink(
  deps: DynamicWorkflowRunProgressSinkDeps,
): (progress: DynamicWorkflowRunProgressPayload, routing?: { parentSessionId?: string }) => void {
  const warn = (message: string, runId: string, extra: Record<string, unknown> = {}): void => {
    deps.logger?.warn?.(message, {
      event: "dynamic_workflow.run_progress.append_failed",
      module: "bootstrap.app",
      runId,
      ...extra,
    });
  };

  return (progress, routing) => {
    const parentSessionId = routing?.parentSessionId;
    // The absence is legal submit not brought parentSessionId): this app The port may only be touched by Ben session,
    // The absence is equal to"This meeting". only**Clearly not waiting**It is a link error.
    if (parentSessionId !== undefined && parentSessionId !== deps.sessionId) {
      warn("Dynamic workflow run progress dropped: parent session is not this app", progress.runId, {
        event: "dynamic_workflow.run_progress.session_mismatch",
        expectedSessionId: deps.sessionId,
        parentSessionId,
        reason: "run_parent_session_not_owned_by_this_app",
      });
      return;
    }

    // getRuntime() in runtime Not yet built**Synchronize the mistake**; in closed runtime It may also be append linked
    // (The event book / persistence / sink The two must be degraded"Write a journal no-op".
    let appended: Promise<void>;
    try {
      appended = deps.getRuntime().recordDynamicWorkflowRunProgress(progress);
    } catch (error) {
      warn("Dynamic workflow run progress append failed", progress.runId, {
        errorMessage: error instanceof Error ? error.message : String(error),
        reason: "runtime_unavailable",
      });
      return;
    }
    void appended.catch((error: unknown) => {
      warn("Dynamic workflow run progress append failed", progress.runId, {
        errorMessage: error instanceof Error ? error.message : String(error),
        reason: "append_rejected",
      });
    });
  };
}
