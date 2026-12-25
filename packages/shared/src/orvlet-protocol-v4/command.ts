import { scheduledRunOperationSchema } from "../scheduled-delivery.js";
import { externalAgentSessionOptionsSchema } from "../external-agents.js";
/* oxlint-disable eslint(max-lines) -- The closed command envelope and every payload schema are one runtime-validated protocol contract. */
import { designImplementationSelectionSchema } from "../design-canvas.js";
import { asyncQuestionAnswerSchema } from "./async-question.js";
export * from "./async-question.js";
// Command categories: coverage / ACK / command total payload.
// Conversation rewind has no independent command (decision := the UI entry point for editUserQuery);
// The workspace-only document cancellation applyFileRewind does not truncate chat history.
import { z } from "zod";
import { repairReceiptSchema, repairPromptOwnerSchema } from "../repair-receipts.js";
import { conversationRowTargetSchema, timestampSchema } from "./core.js";
import { attachmentRefSchema } from "./attachment-ref.js";
import { createSessionCommandPayloadSchema } from "./create-session-command.js";
import { v4ConversationFileRewindPreviewResultSchema } from "./transport.js";
import { modelSelectionSchema } from "../model-selection.js";
import { modelExecutionSchema } from "../model-execution.js";
import { taskRoutingSchema } from "../task-routing.js";
import { submissionModeSchema } from "./submission.js";
import {
  amendWorkflowRunSettingsPayloadSchema,
  amendWorkflowRunSettingsResultSchema,
} from "./workflow-run-settings-command.js";
import {
  workspaceHookReviewCommandTargetSchema,
  workspaceHookReviewDecisionSchema,
  workspaceHookTrustRevokeTargetSchema,
  requestWorkspaceHookReviewTargetSchema,
} from "./workspace-hook-review.js";
import { orvletBrowserAmbientContextSchema } from "../orvlet-protocol/index.js";
import { sharedContextRefSchema } from "./shared-context-ref.js";
import { restoreCheckpointPayloadSchema, restoreCheckpointResultSchema } from "./checkpoints.js";
import { taskServiceTierSelectionSchema } from "./session-config.js";
import { outputSchemaProblem } from "../run-output.js";
export { taskServiceTierSelectionSchema } from "./session-config.js";
export type { TaskServiceTierSelection } from "./session-config.js";
/** Longest message the user can send to a subagent from the roster (specs/agent-teams.md). */
export const SUBAGENT_MESSAGE_MAX_CHARS = 8000;

export type { SharedContextRef } from "./shared-context-ref.js";

// ── Command payload: the complete set ──
const externalAgentChoiceSchema = z
  .object({ id: z.string().trim().min(1).max(40), worktree: z.boolean() })
  .strict();
const sendTextPayloadSchema = z.object({
  scheduledOperation: scheduledRunOperationSchema.optional(),
  freshProviderSession: z.literal(true).optional(),
  repairOwner: repairPromptOwnerSchema.optional(),
  text: z.string(),
  asyncQuestionAnswer: asyncQuestionAnswerSchema.optional(),
  attachments: z.array(attachmentRefSchema).optional(),
  // Desktop Cmd/Ctrl+Enter Cover this time busy input, not changed session followupMode.
  // startNow by CLI Atoms occupy the present turn, not passed queue admission.
  requestedDelivery: z.enum(["startNow", "queue", "guide"]).optional(),
  // Send now while a turn runs (specs/queued-prompts.md, "Send now: Interrupt or Join"): `join` keeps
  // the turn's running commands and agents going in the background and adds the message to it.
  sendNowMode: z.enum(["interrupt", "join"]).optional(),
  browserAmbientContext: orvletBrowserAmbientContextSchema.optional(),
  // Share handover Only the present session One of them has been introduced; the full original text is runtime from
  // persistence provenance Analysis cannot be done command from renderer to enter.
  context_refs: z.array(sharedContextRefSchema).max(1).optional(),
  heldQueueDisposition: z.enum(["clearQueueAndSend", "keepQueueAndSend", "resumeQueueAndSend"]).optional(),
  // What you see when the confirmation box is opened queueItemId and gathering. CLI in implementation clear/keep The previous exam,
  // Prevent the table/The phone and add-on deletion after deleting the new team that the user has not confirmed.
  expectedHeldQueueItemIds: z.array(z.string().min(1)).optional(),
  // The transfer period allows the old shipping end absence; CLI admission It will be present Session Selection Fixed in
  // canonical intent. Renderer After the switch is completed, the first-party user submitted always clearly carrying both.
  modelSelection: modelSelectionSchema.optional(),
  mode: submissionModeSchema.optional(),
  planEnabled: z.boolean().optional(),
  // This message uses the model card instead of its saved task preset (row 2927). Absent applies the preset.
  useModelCardDefaults: z.boolean().optional(),
  // This implementation still uses the above standards Selection; Only non-persistence semantic, dynamic forensics child The strategy.
  // only idle startNow Accepting and Preventing Secret/Ticket to normal CommandInbox.
  modelExecution: modelExecutionSchema.optional(),
  automationId: z.string().min(1).optional(),
  // The follow-up user input of the timely task session must also be kept turn-scoped The tool is isolated; cannot be borrowed
  // automationId, Otherwise, the usual user will enter the error in one time automation to send.
  toolDisallowlist: z.array(z.string().min(1)).optional(),
  // Set by the Host window that relays a message from outside this Mac's own window (messaging
  // channels, project sharing, collaboration guests, the MCP bridge, remote control): the turn is an
  // unattended remote-bridge turn (specs/dec-2026-audit-council-upgrades.md, "Remote entry points").
  turnOrigin: z.literal("remote-bridge").optional(),
  // The policy person a relayed member message runs for (specs/role-budget-administration.md, "Run
  // admission"). Set only by the Host window that relays a bound member's message; the agent's
  // CommandInbox asks the Local Host to admit it against that person's role and run budgets.
  runPrincipal: z
    .object({ personId: z.string().trim().min(1).max(200) })
    .strict()
    .optional(),
  // Caller-supplied JSON Schema requiring `submit_output` on this turn (specs/typed-turn-outputs.md).
  outputSchema: z
    .record(z.string(), z.unknown())
    .superRefine((value, ctx) => {
      const problem = outputSchemaProblem(value);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    })
    .optional(),
});

const queueEditOwnerSchema = z.object({
  editorId: z.string().trim().min(1).max(128),
  leaseId: z.string().trim().min(1).max(128),
  leaseProof: z.string().trim().min(1).max(128),
}).strict();
const queueEditTargetSchema = queueEditOwnerSchema.extend({ queueItemId: z.string().min(1) });

export const commandPayloadSchemas = {
  recoverWorkerAssignment: z.object({ parentSessionId: z.string().min(1).max(256), assignmentCommandId: z.string().min(1).max(256), parentBranchGeneration: z.number().int().nonnegative() }).strict(),
  workerParentBranch: z.object({}).strict(),
  deliverWorkerCompletion: z.object({ childSessionId: z.string().min(1).max(256), assignmentCommandId: z.string().min(1).max(256), parentBranchGeneration: z.number().int().nonnegative() }).strict(),
  fenceScheduledInput: z.object({operation:scheduledRunOperationSchema}).strict(),
  appendRepairReceipt: z.object({ receipt: repairReceiptSchema }).strict(),
  // When firstInput is absent → phase=draft empty session; when present → directly turnHeader+userInput rows.
  createSession: createSessionCommandPayloadSchema,
  // For the parent session, the service reads the complete runtime configuration from the parent record via envelope.sessionId.
  // When firstInput is present, the child starts the first ordinary input immediately after creation completes; when absent, the side screen stays empty.
  createSelectionSideSession: z.object({
    firstInput: z
      .object({
        text: z.string().trim().min(1),
        // Submitted recommendations only cover the complete choices for a new child; when absent, the parent runtime and inheritance apply.
        modelSelection: modelSelectionSchema.optional(),
        // A relayed first message runs as a remote-bridge turn (row #3453).
        turnOrigin: z.literal("remote-bridge").optional(),
      })
      .optional(),
  }),
  // Determined by inputRouting: startNow / enqueue / guide / choice.
  // heldQueueDisposition: only included in the held state (inputRouting.mode=choice);
  // clear→clear queue after startNow, keep→retain queue immediately startNow.
  sendText: sendTextPayloadSchema.superRefine((payload, context) => {
    if (payload.modelExecution && !payload.modelSelection) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "modelExecution requires modelSelection",
        path: ["modelExecution"],
      });
    }
  }),
  sendDesignImplementation: sendTextPayloadSchema
    .extend({
      selectedDesign: designImplementationSelectionSchema,
    })
    .superRefine((payload, context) => {
      if (payload.modelExecution && !payload.modelSelection) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "modelExecution requires modelSelection",
          path: ["modelExecution"],
        });
      }
    }),
  sendGoalCommand: z.object({
    text: z.string(),
    displayText: z.string().optional(),
    modelSelection: modelSelectionSchema.optional(),
    mode: submissionModeSchema.optional(),
    planEnabled: z.boolean().optional(),
    heldQueueDisposition: z.enum(["clearQueueAndSend", "keepQueueAndSend", "resumeQueueAndSend"]).optional(),
    expectedHeldQueueItemIds: z.array(z.string().min(1)).optional(),
  }),
  stop: z.object({
    // from activeWorks; CLI With it rejection will be wrong to kill the follow-up unrelated implementation delay Stop.
    expectedForegroundExecutionId: z.string().min(1).optional(),
    // Row #3402: when pressing Esc with an empty composer before assistant output/tool calls arrive,
    // remove the just-sent turn and return its text and attachments to the composer for editing.
    reclaimIfUnstarted: z.boolean().optional(),
  }),
  // compact It is the input maintenance command: idle Immediately implemented, busy/held time to enter FIFO.
  // because admission with the present revision No matter, don’t go CAS; sourceCommandId Provide the boundaries.
  // upTo: "Summarize up to here" (specs/partial-compaction.md): a real user row; that message and
  // everything after it stay verbatim. Absent compacts the whole conversation.
  // mode: "clear" performs an in-place fresh provider context cut (/clear; specs/composer-and-thread-ergonomics.md).
  compact: z.object({
    upTo: conversationRowTargetSchema.optional(),
    mode: z.enum(["summarize", "clear"]).optional(),
  }),
  // running Time for stability assistant row Available .
  forkAssistant: z.object({ target: conversationRowTargetSchema }),
  applyFileRewind: z.object({ target: conversationRowTargetSchema }),
  // Checkpoint tree restore or redo (specs/checkpoints.md). CAS: the plan is re-built at execution.
  restoreCheckpoint: restoreCheckpointPayloadSchema,
  editUserQuery: z.object({
    target: conversationRowTargetSchema,
    newText: z.string(),
    attachments: z.array(attachmentRefSchema).optional(),
    // Lack of province preserve: Only CET conversation branch; rewind The document will be safely restored first.
    workspaceMode: z.enum(["preserve", "rewind"]).optional(),
  }),
  retryTurn: z.object({
    target: conversationRowTargetSchema,
    // Retry with another model after a refusal (specs/model-routing-and-review-loops.md). Additive.
    modelSelection: z
      .object({ providerId: z.string().trim().min(1), modelId: z.string().trim().min(1) })
      .strict()
      .optional(),
  }),
  setAssistantFeedback: z.object({
    target: conversationRowTargetSchema,
    feedback: z.enum(["like", "dislike"]).nullable(),
  }),
  // Replace the answer and/or thinking text of a finished assistant message (specs/assistant-message-edit.md).
  editAssistantMessage: z
    .object({
      target: conversationRowTargetSchema,
      text: z.string().optional(),
      reasoning: z.string().optional(),
    })
    .strict(),
  // One fresh retry of a tool call the user denied (specs/denied-action-retry.md). The target is the
  // denied tool row (entityId = its call id); actionDigest is the digest the row offered.
  retryDeniedToolCall: z
    .object({
      target: conversationRowTargetSchema,
      actionDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .strict(),
  sendQueuedNow: z.object({
    queueItemId: z.string(),
    sendNowMode: z.enum(["interrupt", "join"]).optional(),
  }),
  lockQueueItemEdit: queueEditTargetSchema,
  releaseQueueItemEdit: queueEditTargetSchema,
  editQueueItem: z.object({ queueItemId: z.string(), newText: z.string(), editLock: queueEditOwnerSchema.optional() }),
  // beforeQueueItemId = null → Moving to the end of the team.
  reorderQueueItem: z.object({
    queueItemId: z.string(),
    beforeQueueItemId: z.string().nullable(),
  }),
  deleteQueueItem: z.object({ queueItemId: z.string() }),
  setAutoDrain: z.object({ autoDrain: z.boolean() }),
  // Come first, come late noop (reasonCode=proto.alreadyResolved).
  resolveInteraction: z.object({
    interactionId: z.string(),
    answer: z.object({
      optionId: z.string().optional(),
      freeText: z.string().optional(),
      // (elicitation Returns to: AskUserQuestion/plan-approval of
      // Multiple questions and comments are no damage. action when there is CLI broker by accept/decline/cancel
      // The exact shot ( content directed old userInput response Linguistic; lack of district
      // optionId/freeText Compatibility path, old client behaviour remains unchanged.
      action: z.enum(["accept", "decline", "cancel"]).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
      secretReferences: z.record(z.string(), z.string()).optional(),
    }),
  }),
  respondWorkspaceHookReview: workspaceHookReviewCommandTargetSchema.extend({
    decision: workspaceHookReviewDecisionSchema,
  }),
  toggleWorkspaceHookReviewItem: workspaceHookReviewCommandTargetSchema.extend({
    reviewItemId: z.string().trim().min(1),
    enabled: z.boolean(),
  }),
  revokeWorkspaceHookTrust: z.union([
    workspaceHookReviewCommandTargetSchema.extend({
      reviewItemIds: z.array(z.string().trim().min(1)).min(1),
    }),
    workspaceHookTrustRevokeTargetSchema,
  ]),
  // Opening: checking as required flow,Cloning revoke non-flow target But not carrying hookDeclarationDigests.
  requestWorkspaceHookReview: requestWorkspaceHookReviewTargetSchema,
  // AskUserQuestion First effective operation permanent suspension of this automatic end; repeat/Late calling for the noop.
  snoozeInteractionAutoResolution: z.object({
    interactionId: z.string(),
  }),
  switchModelConfig: z.object({
    provider: z.string(),
    model: z.string(),
    thought: z.string(),
  }),
  // additive (The frozen face evolves according to the gold test backbook): agent Change of cooperation model.
  // The Values = core CollaborationMode The can be replaced ( auto Not user, not entering UI The command).
  switchCollaborationMode: z.object({
    mode: z.enum(["build", "edit", "plan", "yolo", "turbo"]),
  }),
  // Context size of this task (specs/composer-controls.md, row 2624): `tokens` caps the context the task may use, `null`
  // returns to the model's own window. Allowed while a turn runs; applies from the next model step; no baseRevision.
  switchContextLimit: z
    .object({ tokens: z.number().int().min(512).max(10_000_000).nullable() })
    .strict(),
  setFollowupMode: z.object({ mode: z.enum(["queue", "guide"]) }),
  // Connectors for this task (specs/composer-controls.md): turns one MCP server on or off for this
  // task only. No baseRevision: the runtime owns the set and the change applies at the next step.
  setTaskMcpServerEnabled: z.object({
    server: z.string().trim().min(1).max(200),
    enabled: z.boolean(),
  }),
  // Switching agents in a task (specs/external-agents.md): null is Orvlet. The runtime validates the
  // id on its machine and refuses while a turn runs; no baseRevision.
  switchAgent: z.object({ externalAgent: externalAgentChoiceSchema.nullable() }).strict(),
  // Context compaction for the task's external agent (specs/external-agents.md). The runtime refuses
  // while a turn runs and for an Orvlet task; the answer is shown as a local notice row.
  compactExternalAgent: z.object({}).strict(),
  // Restarts the task's external agent session cleanly while preserving transcript and options (row 3109).
  restartExternalAgent: z.object({}).strict(),
  discoverExternalAgentOptions: z.object({ agentId: z.string().min(1) }).strict(),
  setExternalAgentOption: z.object({ agentId: z.string().min(1), optionId: z.string().min(1), value: z.string().max(8192) }).strict(),
  // Keep the current external-agent context; the prompt timestamp rejects stale UI actions.
  dismissExternalAgentCompaction: z
    .object({ lastPromptAt: z.number().finite().positive() })
    .strict(),
  pauseGoal: z.object({}),
  resumeGoal: z.object({}),
  cancelBackgroundWork: z.object({ workId: z.string() }),
  // Roster steer/revive (specs/agent-teams.md): the user's message to one of this task's subagents.
  // Steers a running subagent or resumes a finished one; no baseRevision (like cancelBackgroundWork).
  // Rejections return fault.command.subagentMessageRejected.<reason>.
  messageSubagent: z
    .object({
      childSessionId: z.string().trim().min(1).max(300),
      message: z.string().trim().min(1).max(SUBAGENT_MESSAGE_MAX_CHARS),
    })
    .strict(),
  // cancel & resume: Restore one cancelled / Death by the process
  // interrupted dwf run. workId ≡ runId (and cancelBackgroundWork the same identity equality;`name` is optional,
  // Subject after completion of the notification (reboot back) CreateWorkflow tool input It is intentionally not to carry
  // baseRevision: and cancelBackgroundWork The same ( workflowRuns faced revision, Fake CAS failed
  // Rejections return fault.command.workflowRunResumeRejected.<reason> via ACK.
  resumeWorkflowRun: z.object({ workId: z.string(), name: z.string().optional() }),
  // startSavedWorkflow: Starts a stored workflow directly from the UI without model turn synthesis.
  // Like cancelBackgroundWork and resumeWorkflowRun, does not require baseRevision.
  // Rejections return fault.command.savedWorkflowStartRejected.<reason> via ACK;
  // unsupported capability throws V4CapabilityUnsupportedError.
  startSavedWorkflow: z.object({
    name: z.string().min(1),
    scope: z.enum(["project", "global"]).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  // amendWorkflowRunSettings: Modifies workflow run settings from the run detail pane without model interaction.
  // See workflow-run-settings-command.ts; unsupported capabilities return V4CapabilityUnsupportedError.
  amendWorkflowRunSettings: amendWorkflowRunSettingsPayloadSchema,
  renameSession: z.object({ title: z.string() }),
  deleteSession: z.object({}),
  discardSharedContext: z.object({ contextId: z.string().trim().min(1) }).strict(),
  // Interrupted turns (specs/interrupted-turns.md): the anchor is the compare-and-set key, so no
  // baseRevision; a missing or different interruption is a noop (guard.interruptionChanged).
  resumeInterruptedTurn: z.object({ anchorMessageId: z.string().trim().min(1) }).strict(),
  discardInterruptedTurn: z.object({ anchorMessageId: z.string().trim().min(1) }).strict(),
  // Puts the files back to the turn's start ("turnStart") or undoes that restore ("undo").
  restoreInterruptedFiles: z
    .object({ anchorMessageId: z.string().trim().min(1), target: z.enum(["turnStart", "undo"]) })
    .strict(),
  // Per-task memory switch (specs/instruction-controls.md). No baseRevision; last write wins. It can
  // only turn memory off for the task, never on where Settings or the task type turned it off.
  setTaskMemory: z.object({ enabled: z.boolean() }).strict(),
  // Per-task subagent delegation mode (specs/subagent-delegation-controls.md): off, only when the
  // user asks, or proactively. Applies from the task's next model request; last write wins.
  setSubagentDelegation: z.object({ mode: z.enum(["off", "on_request", "proactive"]) }).strict(),
  // Live refresh of the task's profile generation defaults after the profile was saved (specs/agent-profiles.md,
  // "Live refresh of generation defaults"). The Host re-reads the profile itself; no values travel in the command.
  refreshAgentProfile: z.object({}).strict(),
  // Undo one memory change shown in the conversation (specs/agent-memory.md).
  undoMemoryChange: z.object({ changeId: z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}$/u) }).strict(),
  setTurnBriefs: z.object({ enabled: z.boolean() }).strict(),
  generateTurnBrief: z
    .object({
      target: conversationRowTargetSchema,
      modelSource: z.enum(["recorded", "task"]).default("recorded"),
    })
    .strict(),
  cancelTurnBrief: z.object({ attemptId: z.string().min(1).max(300) }).strict(),
  // The task's advisor model (specs/advisor-model.md); null turns it off. Idempotent, last write wins.
  setAdvisorModel: z
    .object({
      modelSelection: z
        .object({ providerId: z.string().trim().min(1), modelId: z.string().trim().min(1) })
        .strict()
        .nullable(),
    })
    .strict(),
  // Per-task model routing and review loops (specs/model-routing-and-review-loops.md); null turns
  // everything off. Idempotent, last write wins.
  // Per-task service tier request (specs/session-fast-mode.md); last write wins.
  setTaskRouting: z.object({ routing: taskRoutingSchema.nullable() }).strict(),
  // A budget on the task across every AI and child (row 3231); null removes it.
  setTaskBudget: z
    .object({
      budget: z
        .object({
          maxTotalTokens: z.number().int().positive().optional(),
          maxCostUsd: z.number().positive().optional(),
          maxDurationMs: z.number().int().positive().optional(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  // Suggestions of an AI for the next turn, per task (row 3233); they never switch by themselves.
  setTaskAiSuggestions: z.object({ enabled: z.boolean() }).strict(),
  setTaskFastMode: z.object({ enabled: z.boolean() }).strict(),
  setTaskServiceTier: z.object({ selection: taskServiceTierSelectionSchema }).strict(),
} as const;

export type CommandType = keyof typeof commandPayloadSchemas;
export type CommandPayloadMap = {
  [T in CommandType]: T extends "sendText" | "sendDesignImplementation"
    ? z.infer<(typeof commandPayloadSchemas)[T]> &
        import("../orvlet-task-types-core.js").OrvletBackgroundTurnAttribution
    : z.infer<(typeof commandPayloadSchemas)[T]>;
};

export const commandTypeSchema = z.enum(
  Object.keys(commandPayloadSchemas) as [CommandType, ...CommandType[]],
);

// startSavedWorkflow rejection reasons:
// Shared between bootstrap handler fault codes and UI launcher error messages.
// invalid_name / not_found: analysis phase; invalid_args: schema validation; compile_failed: analyzeScript error;
// session_busy: active model turn in progress; start_failed: port.submit failed.
export const savedWorkflowStartRejectionReasonSchema = z.enum([
  "invalid_name",
  "not_found",
  "invalid_args",
  "compile_failed",
  "session_busy",
  "start_failed",
]);
export type SavedWorkflowStartRejectionReason = z.infer<
  typeof savedWorkflowStartRejectionReasonSchema
>;

// Complete fault code = prefix + reason (e.g. fault.command.savedWorkflowStartRejected.not_found).
export const SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX =
  "fault.command.savedWorkflowStartRejected." as const;

// resumeWorkflowRun rejection: prefix + port reason (not_found / not_resumable / superseded /
// already_running / script_missing / script_mismatch / compile_failed); ack.message carries diagnostic.
export const WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX =
  "fault.command.workflowRunResumeRejected." as const;

// messageSubagent rejection: prefix + reason (empty_message / message_too_long / not_found /
// unsupported / delivery_failed); ack.message carries the readable reason.
export const SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX =
  "fault.command.subagentMessageRejected." as const;

// cancelBackgroundWork rejection: core reports rejection when background work cannot be canceled
// (e.g. not found, already finished, or unsupported type) instead of emitting a misleading success ACK.
// Rejection reasons map from core stopBackgroundTask reasons without the background_task_ prefix.
export const BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX =
  "fault.command.backgroundWorkCancelRejected." as const;

// CAS ✓ Command: The cover must be carried baseRevision.
export const COMMANDS_REQUIRING_BASE_REVISION: ReadonlySet<CommandType> = new Set([
  "applyFileRewind",
  "restoreCheckpoint",
  "forkAssistant",
  "editUserQuery",
  "retryTurn",
  "setAssistantFeedback",
  "editAssistantMessage",
  "sendQueuedNow",
  "lockQueueItemEdit",
  "editQueueItem",
  "reorderQueueItem",
  "deleteQueueItem",
  "setAutoDrain",
  "switchModelConfig",
  "switchCollaborationMode",
  "setFollowupMode",
  "pauseGoal",
  "resumeGoal",
]);

export const ROW_TARGETING_COMMANDS: ReadonlySet<CommandType> = new Set([
  "applyFileRewind",
  "forkAssistant",
  "editUserQuery",
  "retryTurn",
  "setAssistantFeedback",
  "editAssistantMessage",
  // Not compare-and-set (the revision moves while a turn runs): the log epoch fences the owner.
  "retryDeniedToolCall",
]);

// ── Closed ──
export const commandEnvelopeSchema = z.object({
  // uuid v7, The client is created and re-tested without change.
  commandId: z.string(),
  clientId: z.string(),
  // createSession Time for null.
  sessionId: z.string().nullable(),
  baseRevision: z.number().optional(),
  baseLogEpoch: z.string().trim().min(1).optional(),
  type: commandTypeSchema,
  payload: z.unknown(),
  // Set by the Host for a command from a connection that is not this Mac's own window (the web
  // connection): every turn the command starts is a remote-bridge turn (row #3453).
  turnOrigin: z.literal("remote-bridge").optional(),
  // client clock, telemetry only;server is not used for any award.
  issuedAt: timestampSchema,
});
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;

/** Tested and covered type validate payload (Closed schema Not static connections payload, The receipt is here). */
export function parseCommandEnvelope(
  value: unknown,
): { ok: true; envelope: CommandEnvelope } | { ok: false; error: z.ZodError } {
  const envelope = commandEnvelopeSchema.safeParse(value);
  if (!envelope.success) return { ok: false, error: envelope.error };
  const payload = commandPayloadSchemas[envelope.data.type].safeParse(envelope.data.payload);
  if (!payload.success) return { ok: false, error: payload.error };
  if (
    (COMMANDS_REQUIRING_BASE_REVISION.has(envelope.data.type) &&
      envelope.data.baseRevision === undefined) ||
    (ROW_TARGETING_COMMANDS.has(envelope.data.type) && envelope.data.baseLogEpoch === undefined)
  ) {
    return {
      ok: false,
      error: new z.ZodError([
        {
          code: "custom",
          path: [envelope.data.baseRevision === undefined ? "baseRevision" : "baseLogEpoch"],
          message: "CAS commands require baseRevision and baseLogEpoch",
        },
      ]),
    };
  }
  return {
    ok: true,
    envelope: { ...envelope.data, payload: payload.data },
  };
}

// ── ACK ──
export const commandResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("externalAgentOptions"), agentId: z.string(), options: externalAgentSessionOptionsSchema }),
  z
    .object({
      type: z.literal("repairReceiptAppended"),
      receiptId: z.string().min(1),
      inserted: z.boolean(),
    })
    .strict(),
  z.object({
    type: z.enum(["createSession", "createSelectionSideSession", "forkAssistant"]),
    sessionId: z.string(),
    input: z
      .object({
        delivery: z.enum(["startNow", "queue", "guide"]),
        inputId: z.string(),
        // Core admission ACK not waiting TurnStarted; messageId It may be supplemented by subsequent events.
        messageId: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("resolveInteraction"),
    resolvedBy: z.object({
      clientId: z.string(),
      optionId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("applyFileRewind"),
    applied: z.boolean(),
    preview: v4ConversationFileRewindPreviewResultSchema,
    response: z.string(),
  }),
  restoreCheckpointResultSchema,
  z.object({
    type: z.literal("editUserQuery"),
    // fork Only the old ACK Compatible with the code; new editUserQuery No more generated child session.
    disposition: z.enum(["rewind", "fork", "blocked"]),
    sessionId: z.string().min(1),
    reasonCode: z.string().min(1).optional(),
    preview: v4ConversationFileRewindPreviewResultSchema.optional(),
  }),
  z.object({
    // startSavedWorkflow accepted ACK:
    // runId Connecting the wheel run The card state / Notification / the side; toolCallId = launch-<uuid>, Connected to synthesis CreateWorkflow The wheel.
    type: z.literal("startSavedWorkflow"),
    runId: z.string().min(1),
    toolCallId: z.string().min(1),
  }),
  amendWorkflowRunSettingsResultSchema,
  z.object({
    type: z.literal("workerParentBranch"), branchGeneration: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("deliverWorkerCompletion"), disposition: z.enum(["pending", "admitted", "already_admitted"]) }),
  z.object({
    type: z.literal("messageSubagent"),
    delivery: z.enum(["queued", "steered", "resumed_background"]),
    agentId: z.string().min(1),
    childSessionId: z.string().min(1),
  }),
  z.object({
    // messageId only when TurnStarted afterward, as a sideway to be completed; Core admission ACK not waiting
    // projection commit, must not treat messageId as an input accepted the necessary conditions.
    type: z.literal("inputAccepted"),
    delivery: z.enum(["startNow", "queue", "guide"]),
    inputId: z.string(),
    messageId: z.string().optional(),
  }),
  z.object({
    // Row #3402: Esc-to-reclaim returned the cancelled unstarted user turn to the composer.
    type: z.literal("stopReclaimed"),
    reclaimedTurnId: z.string().min(1),
    inputKind: z.enum(["sendText", "sendGoalCommand"]),
    text: z.string(),
    attachments: z.array(attachmentRefSchema).optional(),
  }),
  z.object({
    // restart discarded The past only returns to an undifference fault, renderer cannot be distinguished
    // runtime-local queue It is still artificial confirmation startNow. delivery from session_input
    // Lasting facts, cannot be pressed by client UI phase to guess.
    type: z.literal("inputDisposition"),
    delivery: z.enum(["startNow", "queue", "guide"]),
  }),
]);
export type CommandResult = z.infer<typeof commandResultSchema>;

export const commandAckSchema = z.object({
  /** The session was created App Memory Opening; the old shipping end missing said unknown. */
  memoryEnabled: z.boolean().optional(),
  commandId: z.string(),
  // accepted No promise over CLI The process survives; the final receipt of authorized data ( sourceCommandId)for the appropriate.
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  // rejected/stale/noop/failed It will be brought;= guard id or fault code (The name of space).
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  revisionAtDecision: z.number(),
  // duplicate Replay cache results; accepted It can be taken immediately ( fork).
  result: commandResultSchema.optional(),
});
export type CommandAck = z.infer<typeof commandAckSchema>;

// ── commands/query ──
export const commandKeySchema = z
  .object({
    // null It belongs to the whole/createSession and the bar; session Command must be carried sessionId.
    sessionId: z.string().nullable(),
    commandId: z.string().min(1),
  })
  .strict();
export type CommandKey = z.infer<typeof commandKeySchema>;

export const commandsQueryParamsSchema = z
  .object({
    commands: z.array(commandKeySchema).min(1).max(64),
  })
  .strict();
export type CommandsQueryParams = z.infer<typeof commandsQueryParamsSchema>;

export const commandQueryItemSchema = z
  .object({
    key: commandKeySchema,
    result: z.union([commandAckSchema, z.literal("unknown")]),
  })
  .strict();
export type CommandQueryItem = z.infer<typeof commandQueryItemSchema>;

export const commandsQueryResultSchema = z
  .object({
    results: z.array(commandQueryItemSchema).min(1).max(64),
  })
  .strict();
export type CommandsQueryResult = z.infer<typeof commandsQueryResultSchema>;
