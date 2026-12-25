// ============================================================
// Structured interpretation of Cancel / Resume rejection on the detail page
// ============================================================
// When an old run is still incorrectly running, pressing Cancel goes to a CLI that no longer has this task,
// Resume refers to an old script that no longer compiles — both commands only emit a console-line warning, so the user "sees no reaction".
// Now the ACK's reasonCode is looked up in the two dictionaries into a single word, shown under the status heading; anything outside the dictionaries is a generic text banner.

import {
  BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX,
  WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX,
  type CommandAck,
} from "@orvlet/shared/orvlet-protocol-v4";

export type WorkflowRunAction = "cancel" | "resume";

/** Same capability failure as useSavedWorkflowLauncher (the wire reasonCode is V4CapabilityUnsupportedError). */
const CAPABILITY_UNSUPPORTED_FAULT = "fault.command.capabilityUnsupported";

/** Closed set of core stopBackgroundTask reasons starting with `background_task_` (the bootstrap handler produces them too). */
const CANCEL_REASONS: ReadonlySet<string> = new Set([
  "not_found",
  "not_running",
  "cancel_not_supported",
]);
/** The port's closed set of DynamicWorkflowRunResumeErrorReason. */
const RESUME_REASONS: ReadonlySet<string> = new Set([
  "not_found",
  "not_resumable",
  "superseded",
  "already_running",
  "script_missing",
  "script_mismatch",
  "compile_failed",
]);

export interface WorkflowRunActionRejection {
  action: WorkflowRunAction;
  /** A reason within the dictionary, or `unsupported` (missing capability) / `generic` (outside the dictionary, falls back to a text banner). */
  reason: string;
  /** The raw reasonCode (defaults to ack.status); it is shown in the generic document and is also in the journal. */
  code: string;
  /** The ACK exposes readable details ( compile_failed has a diagnosis). */
  message?: string;
}

/** accepted / noop are not rejections → undefined; the rest is resolved by the word. */
export function describeWorkflowRunActionRejection(
  action: WorkflowRunAction,
  ack: Pick<CommandAck, "status" | "reasonCode" | "message">,
): WorkflowRunActionRejection | undefined {
  if (ack.status === "accepted" || ack.status === "noop") return undefined;
  const code = ack.reasonCode ?? ack.status;
  const prefix =
    action === "cancel"
      ? BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX
      : WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX;
  const known = action === "cancel" ? CANCEL_REASONS : RESUME_REASONS;
  let reason = "generic";
  if (ack.reasonCode === CAPABILITY_UNSUPPORTED_FAULT) reason = "unsupported";
  else if (ack.reasonCode?.startsWith(prefix)) {
    const suffix = ack.reasonCode.slice(prefix.length);
    if (known.has(suffix)) reason = suffix;
  }
  return { action, reason, code, ...(ack.message ? { message: ack.message } : {}) };
}

/** The document key: `chat.toolCall.workflow.run.rejection.<action>.<reason>`, two words plus unsupported plus generic. All are locale and R. */
export function workflowRunActionRejectionMessageId(rejection: WorkflowRunActionRejection): string {
  return `chat.toolCall.workflow.run.rejection.${rejection.action}.${rejection.reason}`;
}
