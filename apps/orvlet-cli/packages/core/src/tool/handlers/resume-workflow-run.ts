// ============================================================
// ResumeWorkflowRun Tool Handler
// ============================================================
// Resume a stopped dwf run (model-facing entry; resumable = `stopped`, regardless of reason). See the port contract.
// `DynamicWorkflowRunPort.resume`(contracts/src/interfaces/dynamic-workflow-run.port.ts).
//
// handler intentionally **very thin**: the gate (resumability set check), registry replacement, and compileOnce/scriptHash checks are all handled by
// port.resume. There are only three things to do here: delegate, pass run_id, and project the result as a contract.
// The output is backgrounded in the same form as when the executor runs CreateWorkflow, with the same automatic tracking.
// (call-runner → trackBackgroundTask), so fast/wait/cancel/notify require zero new code.
//
// resume being scriptHash
// The dead submit on the same script is approved, and the UI Resume button is the same risk file; the model calls are executed directly;
// PreToolUse deny and project deny rules can stop it, and there is no prepareApproval: no synchronized methods for runId,
// A bad id returns a run_not_found failure after approval; the fire window can't break anything.

import {
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  ResumeWorkflowRunInputJsonSchema,
  ResumeWorkflowRunInputSchema,
  ResumeWorkflowRunOutputJsonSchema,
  ResumeWorkflowRunOutputSchema,
  type ModelMessageContent,
  type ResumeWorkflowRunInput,
  type ResumeWorkflowRunOutput,
} from "@orvlet/contracts";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
} from "../types.js";
import { workflowRunNotFoundFailure } from "./workflow-run-introspection.js";
import { resolveTraceContext } from "./create-workflow.js";

const RESUME_WORKFLOW_RUN_TIMEOUT_MS = 15_000;
/** Compared to CreateWorkflow: it only outputs one guide document; 24k is enough. */
const RESUME_WORKFLOW_RUN_MODEL_BYTES = 24_000;

/**
 * Local failure code table. The number itself does not enter the model (the executor projects `errorCode` into the string `code: "N"`;
 * the only authority is the message preview) — the two value spaces are documented in the notes:
 *
 *   - `not_found` **duplicates the internal table** (workflow-run-introspection.ts), the RUN_NOT_FOUND code and its
 *     message (same key code), so it is not in this table;
 *   - the remaining four of this table and the number space of the internal table are **independent of one another; cross-table comparisons are prohibited** — deliberately kept apart from 11, avoiding
 *     the internal report's (1/2) visual collapse; but what really prevents confusion is that "number values are just logs; distinguish by the key at the front of the message."
 *     Documenting them rather than joining a shared table: turning the introspection module into dwf's total failure count is the same as a
 *     read-only collection of provincial introspection tools with implementation failure semantics.
 */
const RESUME_WORKFLOW_RUN_ERROR_CODE = {
  RESUME_UNAVAILABLE: 11,
  NOT_RESUMABLE: 12,
  ALREADY_RUNNING: 13,
  SCRIPT_MISSING: 14,
  SCRIPT_MISMATCH: 15,
  SUPERSEDED: 16,
  COMPILE_FAILED: 17,
} as const;

const RESUME_WORKFLOW_RUN_DESCRIPTION = [
  "Resumes a dynamic-workflow run whose status is `stopped` — the user cancelled it, you stopped it with TaskStop, a provider-side error stopped it (expired sign-in, model not in the plan, quota cap), or the process that owned it exited (`interrupted`). The run continues under the same run ID: finished steps are replayed from the journal without spending tokens, unfinished steps are dispatched again. The one stopped run that is NOT resumable is a `superseded` one: an AmendWorkflow replaced it, and its successor is the live run.",
  "",
  "- Takes run_id — from CreateWorkflow's or AmendWorkflow's result, from a completion notification, or from GetWorkflowRun / ListWorkflowRuns.",
  "- The resumed run is backgrounded: you will be notified with the final output when it completes. Do not wait for it or poll it with TaskOutput; continue with other work unless the user asked you to wait.",
  "- An `errored` run (the script itself failed) is NOT resumable — replaying it would fail the same way. Fix the script and submit it with AmendWorkflow instead. A completed run is not resumable either; a `superseded` run is refused with the successor's ID.",
  "- Stop reason `user` means the user stopped it on purpose: resume it only when the user asks you to; never resume a run the user just cancelled on your own initiative. Reason `model` is your own TaskStop. Reason `provider` means a provider-side error stopped it: resolve the cause with the user first (the stop notification names it), then resume. Reason `interrupted` (the process died) is different: continuing it is usually what the user wants.",
].join("\n");

/**
 * When a session has no resume, absence of port (journal unavailable → run service not constructed at all) and method
 * absence (stub does not carry resume) return the same failure: for the model it is the same thing (see) listRuns/getRunDetail's
 * typeof — no silent downgrade — otherwise the model will wait for a notification that can never arrive.
 */
function workflowResumeUnavailableFailure(): ToolHandlerFailure {
  return {
    result: false,
    errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.RESUME_UNAVAILABLE,
    message:
      "workflow_resume_unavailable: this session cannot resume workflow runs — workflow execution is not available here. This is a capability gap, not a status problem.",
  };
}

/** The port reason → structured failure for each accessible document (definition key on the message and predecessor). */
function resumeFailureFor(reason: string, runId: string, detail?: string): ToolHandlerFailure {
  switch (reason) {
    // The saved script may not be suitable for the current facade; If compilation fails, revise the script first; do not replay it directly.
    case "compile_failed":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.COMPILE_FAILED,
        message: `workflow_run_compile_failed: the stored script of run ${runId} no longer compiles against the current workflow facade, so it cannot be replayed as-is. Rewrite it for the current facade and submit it with AmendWorkflow, which keeps the finished work of this run.${detail === undefined ? "" : `\n${detail}`}`,
      };
    case "not_resumable":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.NOT_RESUMABLE,
        message:
          "workflow_run_not_resumable: this run is not in the resumable set — only a `stopped` run can be resumed (any stop reason except `superseded`). An `errored` run needs a corrected script submitted with AmendWorkflow; a completed run has nothing to resume. Check the status with GetWorkflowRun.",
      };
    case "superseded":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.SUPERSEDED,
        message: `workflow_run_superseded: run ${runId} was stopped by an AmendWorkflow and superseded; its unfinished work belongs to the successor run (see GetWorkflowRun's <superseded_by>). Read or amend the successor instead of resuming this run.`,
      };
    // already_running The gate area is**this run service Examples**(per-app/per-session)inside in flight
    // Registration form: cross-session distribution resume the same journal run not stopped — in both open words, this document describes only the meaning of this instance and does not commit to interinstance behavior.
    case "already_running":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.ALREADY_RUNNING,
        message:
          "workflow_run_already_running: this run is already in flight in this session's workflow runtime. Wait for its completion notification instead of resuming it again.",
      };
    case "script_missing":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.SCRIPT_MISSING,
        message:
          "workflow_run_script_missing: this run's journal record has no stored script text (it predates script persistence), so there is nothing to re-run. Start a fresh run with CreateWorkflow instead.",
      };
    case "script_mismatch":
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.SCRIPT_MISMATCH,
        message: `workflow_run_script_mismatch: the stored script hash for run ${runId} no longer matches the stored script text — the journal record was modified by an outside force. Start a fresh run with CreateWorkflow instead.`,
      };
    default:
      // Outside of the port contract reason: restructuring failure (no) throw — this is the link failure channel, not the key
      // Preserve the prefix, the document contains the original word for the log review.
      return {
        result: false,
        errorCode: RESUME_WORKFLOW_RUN_ERROR_CODE.NOT_RESUMABLE,
        message: `workflow_run_not_resumable: the workflow runtime refused to resume run ${runId} (reason: ${reason}).`,
      };
  }
}

const resumeWorkflowRunHandler: ToolHandler = async (input, context: ToolExecutionContext) => {
  const parsed = ResumeWorkflowRunInputSchema.parse(input) as ResumeWorkflowRunInput;

  const port = context.dynamicWorkflowRunPort;
  if (port === undefined || typeof port.resume !== "function") {
    return workflowResumeUnavailableFailure();
  }

  // The resumed run's actors take the origin of the turn that resumes it (row #3453).
  const result = await port.resume(parsed.run_id, { trace: resolveTraceContext(context) });
  if (!result.ok) {
    // not_found Recycling of internal tools run_not_found Key (the same key with the same code) message).
    return result.reason === "not_found"
      ? workflowRunNotFoundFailure(parsed.run_id)
      : resumeFailureFor(result.reason, parsed.run_id, result.message);
  }

  return {
    ok: true,
    runId: result.runId,
    // documentation photo CreateWorkflow of backgrounded The guidance ( create-workflow.ts): Give them id, The explanation is still
    // Running, clear results return in the form of notification, clear incentive default query (examination failure this phrase model will be used immediately)
    // TaskOutput Give the exodus run It becomes a synchronic waiting).
    response: `The workflow run ${result.runId} has been resumed and is running in the background. It is still running — you will be notified with the final output when it completes. Do not wait for it or poll it with TaskOutput; continue with other work unless the user asked you to wait.`,
    status: "backgrounded",
    // backgroundTaskId ≡ runId (and CreateWorkflow of backgrounded Export of the same constant equation:
    // to cancel, TaskOutput Question, end-to-end notification three routes share this key.
    backgroundTaskId: result.runId,
  } satisfies ResumeWorkflowRunOutput;
};

function formatResumeWorkflowRunModelContent(output: unknown): ModelMessageContent {
  const parsed = ResumeWorkflowRunOutputSchema.safeParse(output);
  if (!parsed.success) return "ResumeWorkflowRun returned an invalid result.";
  return parsed.data.response;
}

export const resumeWorkflowRunToolEntry: ToolEntry = {
  capability: "Resume a stopped dynamic-workflow run under the same run ID",
  metadata: {
    name: RESUME_WORKFLOW_RUN_TOOL_NAME,
    description: RESUME_WORKFLOW_RUN_DESCRIPTION,
    // Recovery = Restarting the implementation process and actor Session replay, redispatch of an unfinished task), together with
    // CreateWorkflow Same, read-only declaration not valid.
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: RESUME_WORKFLOW_RUN_TIMEOUT_MS,
    maxOutputBytes: RESUME_WORKFLOW_RUN_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    // Unconfirmed: Dirty on the same approved script, not shaking the window.
    needsApproval: false,
  },
  handler: resumeWorkflowRunHandler,
  inputSchema: ResumeWorkflowRunInputJsonSchema,
  outputSchema: ResumeWorkflowRunOutputJsonSchema,
  runtimeInputSchema: ResumeWorkflowRunInputSchema,
  runtimeOutputSchema: ResumeWorkflowRunOutputSchema,
  formatModelContent: formatResumeWorkflowRunModelContent,
  permission: {
    permission: "resumeWorkflowRun",
    reason: "resumeWorkflowRun.runConfirmation: resuming continues executing a stopped workflow run",
    riskLevel: "low",
    sideEffectScope: "none",
    // resume being
    // scriptHash The dead submit On the same script that has been approved, the complete nodes are pure replay, and UI The same button
    // The risk archive — models calls are performed directly. the blocking side remains: PreToolUse deny (call-runner, before implementation and
    // The project deny The Rules ( denyPriority:"beforeAsk")as normal in effect.
    needsApproval: false,
    // run_id In the model matching (image) TaskOutput of task_id), The project rules can be limited to specific run.
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: RESUME_WORKFLOW_RUN_MODEL_BYTES,
    maxModelBytes: RESUME_WORKFLOW_RUN_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: RESUME_WORKFLOW_RUN_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: RESUME_WORKFLOW_RUN_TIMEOUT_MS,
    maxMs: RESUME_WORKFLOW_RUN_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage: "ResumeWorkflowRun resumes the run synchronously and cannot be cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
