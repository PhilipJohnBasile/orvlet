import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
// permissions/background command group: resolveInteraction / cancelBackgroundWork.
// - resolveInteraction: responds to the request (permission/AskUserQuestion), by
//   submitting to host.interactions (V4InteractionRegistry); the broker side awaits the deferred.
// - cancelBackgroundWork: the direct-drive core's optional capability cancelBackgroundTask (workId ≡ taskId).
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
  SavedWorkflowStartRejectionReason,
  WorkflowRunSettingsRejectionReason,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX,
  SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX,
  WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX,
  WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX,
} from "@orvlet/shared/orvlet-protocol-v4";
import { V4CommandNoopError } from "../../v4-gateway-leaf-errors.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

/**
 * Capability unsupported error: session runtime does not throw the optional capability error (unlike the old
 * server-operations.ts cancelBackgroundTask's ProtocolRequestError -32031). v4 no longer uses JSON-RPC
 * error codes; instead it carries a structured Error with reasonCode (fault namespace), and the network ACKs based on this.
 */
export class V4CapabilityUnsupportedError extends Error {
  readonly reasonCode = "fault.command.capabilityUnsupported";

  constructor(capability: string, sessionId: string) {
    super(`capability not supported by this session runtime: ${capability} (session ${sessionId})`);
    this.name = "V4CapabilityUnsupportedError";
  }
}

/**
 * resolveInteraction: Reply to the request in attendance ( interaction-broker of race deferred).
 *
 * Undelivered answers are noops, not newly accepted decisions. A still-registered request can
 * be blocked by a Full access grant; distinguish it so the caller can explicitly retry.
 * No session record is required: a late answer remains harmless after session deletion.
 */
async function resolveInteraction(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["resolveInteraction"];
  const delivered =
    payload.answer.optionId === PERMISSION_FULL_ACCESS_OPTION_ID
      ? ((await host.interactions?.resolveFullAccess(payload.interactionId, envelope.sessionId!)) ??
        false)
      : (host.interactions?.resolve(payload.interactionId, payload.answer) ?? false);
  if (!delivered) {
    host.logger?.info?.("v4 resolveInteraction no pending interaction (idempotent)", {
      event: "orvlet_protocol.v4.interaction_already_resolved",
      interactionId: payload.interactionId,
      sessionId: envelope.sessionId,
    });
    throw new V4CommandNoopError(
      host.interactions?.has(payload.interactionId) ? "proto.interactionPending" : "proto.alreadyResolved",
    );
  }
  return undefined;
}

async function snoozeInteractionAutoResolution(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["snoozeInteractionAutoResolution"];
  const snoozed = (await host.interactions?.snoozeAutoResolution(payload.interactionId)) ?? false;
  if (!snoozed) {
    host.logger?.info?.("v4 snoozeInteractionAutoResolution no active countdown (idempotent)", {
      event: "orvlet_protocol.v4.interaction_auto_resolution_already_snoozed",
      interactionId: payload.interactionId,
      sessionId: envelope.sessionId,
    });
  }
  return undefined;
}

class V4WorkspaceHookReviewRejectedError extends Error {
  constructor(readonly reasonCode: string) {
    super(`Workspace Hook review command rejected: ${reasonCode}`);
    this.name = "V4WorkspaceHookReviewRejectedError";
  }
}

async function respondWorkspaceHookReview(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["respondWorkspaceHookReview"];
  const record = requireWorkspaceHookReviewRecord(host, envelope, payload.sessionId);
  const result = await record.app.respondWorkspaceHookReview(payload);
  if (!result.accepted) throw new V4WorkspaceHookReviewRejectedError(result.reasonCode);
  return undefined;
}

async function toggleWorkspaceHookReviewItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["toggleWorkspaceHookReviewItem"];
  const record = requireWorkspaceHookReviewRecord(host, envelope, payload.sessionId);
  const result = await record.app.toggleWorkspaceHookReviewItem(payload);
  if (!result.accepted) throw new V4WorkspaceHookReviewRejectedError(result.reasonCode);
  return undefined;
}

async function revokeWorkspaceHookTrust(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["revokeWorkspaceHookTrust"];
  const record = requireWorkspaceHookReviewRecord(host, envelope, payload.sessionId);
  const result = await record.app.revokeWorkspaceHookTrust(payload);
  if (!result.accepted) throw new V4WorkspaceHookReviewRejectedError(result.reasonCode);
  return undefined;
}

/**
 * The soft door prohibited:Audit according to need flow.
 *
 * The user calls when clicking on “Go to review” controller.requestReview → openOrReuseFlow +
 * superviseFlow. already active flow Time is reused. no pending The time for safety no-op.
 */
async function requestWorkspaceHookReview(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["requestWorkspaceHookReview"];
  const record = requireWorkspaceHookReviewRecord(host, envelope, payload.sessionId);
  const result = await record.app.requestWorkspaceHookReview({
    workspaceIdentity: payload.workspaceIdentity,
    bundleDigest: payload.bundleDigest,
  });
  if (!result.accepted) throw new V4WorkspaceHookReviewRejectedError(result.reasonCode);
  return undefined;
}

function requireWorkspaceHookReviewRecord(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
  payloadSessionId: string,
) {
  if (envelope.sessionId !== payloadSessionId) {
    throw new V4WorkspaceHookReviewRejectedError("workspace_hooks_snapshot_mismatch");
  }
  return requireRecord(host, envelope.sessionId);
}

/**
 * cancelBackgroundWork The business refuses: core It is clear that “there is nothing to be canceled.” reason in the present).
 *
 * old run Cold back to mistake running The time, the detail page Cancel can be,
 * Command to Direct core This is not a task (`background_task_not_found`); previous handler Losing the entire structural result
 * Back to accepted, The user is “no reaction”. core of reason It is the only authority, here it is only done by the prefix.
 */
class V4BackgroundWorkCancelRejectedError extends Error {
  readonly reasonCode: string;
  constructor(reason: string, workId: string) {
    super(`background work ${workId} was not cancelled: ${reason}`);
    this.name = "V4BackgroundWorkCancelRejectedError";
    this.reasonCode = `${BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX}${reason.replace(/^background_task_/, "")}`;
  }
}

/**
 * cancelBackgroundWork: workId ≡ previous taskId directed core.
 * - cancelBackgroundTask is OrvletApp Optional capacity: There is no → The ability to throw is not supported (see above).
 * - core Back to `reason`(There is no / has ended / Type is not supported)→ using `fault.command.backgroundWorkCancelRejected.<reason>`
 *   of reasonCode Back to ACK; Really cancelled or returned value absent ( stub The host is accepted.
 * - No need legacy by radio: BackgroundTask*(Started/Updated/Completed)Life cycle events
 *   by core directly emit, v4 the project (product-projection backgroundWorks) by receipt —
 *   Compared to old op of afterStateMutation("background_task_cancelled"), v4 There is no obligation.
 */
async function cancelBackgroundWork(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["cancelBackgroundWork"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.cancelBackgroundTask) {
    throw new V4CapabilityUnsupportedError("cancelBackgroundTask", record.app.sessionId);
  }
  // Note: The method must be app call (do not destructure it; the implementation may depend on this and connected).
  const result = await record.app.cancelBackgroundTask(payload.workId);
  if (result?.reason !== undefined) {
    throw new V4BackgroundWorkCancelRejectedError(result.reason, payload.workId);
  }
  return undefined;
}

/**
 * resumeWorkflowRun: workId ≡ runId directed app The ability.
 * - Absence of ability ( journal Unavailable / Ports No resume)→ Capabilities do not support errors (same as cancel of the word).
 * - The business refuses ( not_found / not_resumable / already_running / script_missing /
 *   script_mismatch / compile_failed)using `fault.command.workflowRunResumeRejected.<reason>` of reasonCode
 *   Back to ACK — the network is carrying reasonCode the area is wrong, UI distributed according to the dictionary; not to make judgments in the wrong text.
 *   compile_failed There is a diagnosis `error.message` Recovered `ack.message`(and startSavedWorkflow The same agreement).
 */
class V4WorkflowRunResumeRejectedError extends Error {
  readonly reasonCode: string;
  constructor(reason: string, message?: string) {
    super(message ?? `workflow run resume rejected: ${reason}`);
    this.name = "V4WorkflowRunResumeRejectedError";
    this.reasonCode = `${WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX}${reason}`;
  }
}

async function resumeWorkflowRun(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["resumeWorkflowRun"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.resumeWorkflowRun) {
    throw new V4CapabilityUnsupportedError("resumeWorkflowRun", record.app.sessionId);
  }
  // Note: The method must be app call (do not destructure it; the implementation may depend on this and connected).
  const result = await record.app.resumeWorkflowRun({
    workId: payload.workId,
    ...(payload.name === undefined ? {} : { name: payload.name }),
    // A relayed command (the web connection) keeps its origin for the run's actors (row #3453).
    ...(envelope.turnOrigin === undefined ? {} : { turnOrigin: envelope.turnOrigin }),
  });
  if (!result.ok) throw new V4WorkflowRunResumeRejectedError(result.reason, result.message);
  return undefined;
}

/**
 * startSavedWorkflow: The center directly starts a saved workflow.
 * - Absence of capacity (no) dwf The port / stub The host)→ Capacity does not support errors (and resume The same family, GUI display unchanged
 *   "current agent It does not support direct launch” and recover the free session.
 * - The business refuses ( invalid_name / not_found / invalid_args / compile_failed / session_busy / start_failed)
 *   using `fault.command.savedWorkflowStartRejected.<reason>` of reasonCode Back to ACK; `message` carrying
 *   People can read the diagnosis (compilation diagnosis after the merger has a border cut), to provide the display within the window line reasonCode Errors in the field
 *   Go up and take `error.message` recovered `ack.message`, UI distributed according to the dictionary — do not make the process judgment with the wrong text.
 * - Successful to `{ type: "startSavedWorkflow", runId, toolCallId }` Back to ACK.result (The tool card → The detailed page).
 * Notes: Non-input class commands (not in line, not with baseRevision), and resume / cancel Similarly, registered in interaction-background The group.
 */
class V4SavedWorkflowStartRejectedError extends Error {
  readonly reasonCode: string;
  constructor(reason: SavedWorkflowStartRejectionReason, message?: string) {
    // message Directly in ack.message (The network agreed: error.message Accepted to ACK), The absence is read at the bottom.
    super(message ?? `saved workflow start rejected: ${reason}`);
    this.name = "V4SavedWorkflowStartRejectedError";
    this.reasonCode = `${SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX}${reason}`;
  }
}

async function startSavedWorkflow(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["startSavedWorkflow"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.startSavedWorkflow) {
    throw new V4CapabilityUnsupportedError("startSavedWorkflow", record.app.sessionId);
  }
  // Note: The method must be app call (do not destructure it; the implementation may depend on this and connected).
  const result = await record.app.startSavedWorkflow({
    name: payload.name,
    ...(payload.scope === undefined ? {} : { scope: payload.scope }),
    ...(payload.args === undefined ? {} : { args: payload.args }),
    ...(envelope.turnOrigin === undefined ? {} : { turnOrigin: envelope.turnOrigin }),
  });
  if (!result.ok) throw new V4SavedWorkflowStartRejectedError(result.reason, result.message);
  return { type: "startSavedWorkflow", runId: result.runId, toolCallId: result.toolCallId };
}

/**
 * amendWorkflowRunSettings: run by Car / The “configuration” of the detailed page. workId ≡ runId; The two set-up treasures are presented runtime.
 * Reports capability unsupported error if port lacks amend/getScript support.
 * - The business refuses to `fault.command.workflowRunSettingsRejected.<reason>` Back to ACK, `message` carry the diagnosis
 *   (Compilation of Diagnosis / Model analysis diagnosis / Start the cause of failure; reject the old time run as usual running.
 * - Successful to `{ type, runId, toolCallId, supersededRunId? }` back to ACK.result — new run the two connectors,
 *   The detailed page is given tab Change to new run.
 */
class V4WorkflowRunSettingsRejectedError extends Error {
  readonly reasonCode: string;
  constructor(reason: WorkflowRunSettingsRejectionReason, message?: string) {
    super(message ?? `workflow run settings rejected: ${reason}`);
    this.name = "V4WorkflowRunSettingsRejectedError";
    this.reasonCode = `${WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX}${reason}`;
  }
}

async function amendWorkflowRunSettings(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["amendWorkflowRunSettings"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.amendWorkflowRunSettings) {
    throw new V4CapabilityUnsupportedError("amendWorkflowRunSettings", record.app.sessionId);
  }
  // Note: The method must be app call (do not destructure it; the implementation may depend on this and connected).
  const result = await record.app.amendWorkflowRunSettings({
    runId: payload.workId,
    ...(payload.subagentModel === undefined ? {} : { subagentModel: payload.subagentModel }),
    ...(payload.maxConcurrency === undefined ? {} : { maxConcurrency: payload.maxConcurrency }),
    ...(envelope.turnOrigin === undefined ? {} : { turnOrigin: envelope.turnOrigin }),
  });
  if (!result.ok) throw new V4WorkflowRunSettingsRejectedError(result.reason, result.message);
  return {
    type: "amendWorkflowRunSettings",
    runId: result.runId,
    toolCallId: result.toolCallId,
    ...(result.supersededRunId === undefined ? {} : { supersededRunId: result.supersededRunId }),
  };
}

export const interactionBackgroundHandlers = {
  resolveInteraction,
  respondWorkspaceHookReview,
  toggleWorkspaceHookReviewItem,
  revokeWorkspaceHookTrust,
  requestWorkspaceHookReview,
  snoozeInteractionAutoResolution,
  cancelBackgroundWork,
  resumeWorkflowRun,
  startSavedWorkflow,
  amendWorkflowRunSettings,
};
