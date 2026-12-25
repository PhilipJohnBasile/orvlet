// The fork/edit/retry command group: forkAssistant / editUserQuery / retryTurn.
// Common point: all map the historical entity {rowId, entityId} to a v4 project transcript messageId through the host
// (the mapping happens at the v4 origin decision point rather than being rejected outright; never silently drop latestCheckpoint — that would be wrong).
// - editUserQuery = change the text and retry the turn: rewind the cut-off turn → replay the original prompt turn with the new text.
// - retryTurn = rewind the cut-off turn + restore the original user prompt (the rewind must happen before the cut, never after).
// - forkAssistant = stable resolver + conversation-only copy; the running parent and workspace are not moved.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  RewindStrategy,
  traceContextToLogContext,
  type MessageId,
  type TurnId,
} from "@orvlet/contracts";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { inputIntentMetadataFromCanonical } from "../input-intent.js";
import { startPromptTurn } from "../prompt-turn.js";
import { commandAdmissionOf } from "../admission.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import {
  hasPromptInput,
  preemptActiveTurnAndWait,
  V4InputAdmissionRejectedError,
} from "./session-flow.js";
import { applyGoalCommand } from "./goal-compact.js";
import type { ConversationEditTarget } from "../../product-projection.js";
export { V4RowTranslationError } from "./row-translation-error.js";

const CONVERSATION_COMMAND_LOG_MODULE = "bootstrap.orvlet_protocol_v4.commands";
const EDIT_USER_QUERY_COMPLETED_EVENT = "conversation.command.edit_user_query.completed";
const FORK_ASSISTANT_COMPLETED_EVENT = "conversation.command.fork_assistant.completed";

/** fork The goal is not the last round assistantText → clearly rejected. */
export class V4ForkTargetNotLatestSegmentError extends Error {
  readonly reasonCode = "fault.command.executionFailed";

  constructor(targetRowId: number) {
    super(
      `forkAssistant targetRowId ${targetRowId} Not the last round assistant (fork Only the wheels)`,
    );
    this.name = "V4ForkTargetNotLatestSegmentError";
  }
}

class V4ForkTargetGuardError extends Error {
  constructor(
    readonly reasonCode: string,
    targetRowId: number,
  ) {
    super(`forkAssistant targetRowId ${targetRowId} Stabilized target analyzer refused: ${reasonCode}`);
    this.name = "V4ForkTargetGuardError";
  }
}

/** Not an editable prompt now (not a real prompt, not projected, or an earlier prompt while work runs): refused, nothing stops. */
class V4EditTargetNotLatestError extends Error {
  readonly reasonCode = "guard.latestQueryEditOnly";

  constructor(targetRowId: number) {
    super(`editUserQuery targetRowId ${targetRowId} Not the last round real user query`);
    this.name = "V4EditTargetNotLatestError";
  }
}

/** latestAssistantRetryOnly: History assistant Reply retry will return active branch, must be rejected. */
class V4RetryTargetNotLatestError extends Error {
  readonly reasonCode = "guard.latestAssistantRetryOnly";

  constructor(targetRowId: number) {
    super(`retryTurn targetRowId ${targetRowId} Not the last round assistant Reply`);
    this.name = "V4RetryTargetNotLatestError";
  }
}

/**
 * rewind Cutting (direct drive) core): edit/retry No more fake `/rewind` slash turn, but
 * Submitted directly same-session active branch cut. workspaceMode=rewind It will be written in all documents
 * After success, the same commit gate Call this primitive.
 *
 * The combination rewind past in file transaction callback calling in app.submitPrompt,
 * It will take `/rewind` Again to enter runtime command queue; current edit The order awaits the return
 * embedded rewind Waiting for the current order to release the line, finally UI Stay in the editorial mode.
 * After completion legacy Broadcasting session_rewound (Transitional coat, old side bar consumer perception; v4 Projects to go
 * RewindTriggered The incident is not dependent on this radio).
 */
async function submitConversationRewind(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  anchorMessageId: string,
): Promise<void> {
  const result = await record.app.runtime.rewindConversationToMessage({
    events: [],
    targetMessageId: anchorMessageId as MessageId,
    traceContext: record.traceContext,
  });
  if (result.strategy !== RewindStrategy.ActiveChain) {
    throw new Error(`conversation rewind unavailable for ${anchorMessageId}: ${result.strategy}`);
  }
  await host.afterLegacyStateMutation?.(record, "session_rewound");
}

/**
 * editUserQuery: target is user The entity, using it canonical transcript messageId to do rewind
 * The Point → The whole section → originally prompt turn Repeated newText.
 * Appendix of the command: attachments (AttachmentRef → TurnAttachment)Submitted by re-sign.
 */
async function editUserQuery(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editUserQuery"];
  const record = requireRecord(host, envelope.sessionId);
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "editUserQuery",
  );
  if (!resolution?.ok || !resolution.editTarget) {
    throw new V4EditTargetNotLatestError(payload.target.rowId);
  }
  const editTarget = resolution.editTarget;
  // An earlier prompt (one with later turns) is edited only while nothing runs
  // (specs/conversation-actions.md): the projection says so too, but it can lag the runtime.
  const ownTurnIds = host.getMessageIdsForTurnRow?.(record.app.sessionId, resolution.row.rowId) ?? [];
  const fromTurnIds = host.getMessageIdsFromTurnRow?.(record.app.sessionId, resolution.row.rowId) ?? [];
  if (fromTurnIds.length > ownTurnIds.length && record.activeAbortController) {
    throw new V4EditTargetNotLatestError(payload.target.rowId);
  }
  const attachmentRefs = payload.attachments ?? stableAttachmentRefs(editTarget);
  // attachments The lack of and [] It is different; it must be based on effective refs the test,
  // It is allowed at the same time attachment-only edit, And when the original text and attachments are empty rewind previously rejected.
  if (!hasPromptInput(payload.newText, attachmentRefs)) {
    throw new V4InputAdmissionRejectedError("proto.invalidPayload", "input must not be empty");
  }
  // The attachment is displayed rewind Before completion: Reference failure should be exposed before the cutting history, avoiding half failure.
  const attachments = await mapAttachmentRefsToTurnAttachments(record.app, attachmentRefs);
  if (record.activeAbortController) {
    await preemptActiveTurnAndWait(host, record, {
      abortMessage: "v4 editUserQuery preempts active turn",
      goalPausedMutationReason: "edit_user_query_goal_paused",
    });
  }
  let conversationRewindCommitted = false;
  if ((payload.workspaceMode ?? "preserve") === "rewind") {
    // The workspace returns to before the edited prompt: its turn and every later turn are undone
    // (for the latest prompt that is its own turn only).
    const turnMessageIds = resolution.messageIds ??
      host.getMessageIdsFromTurnRow?.(record.app.sessionId, resolution.row.rowId) ??
      host.getMessageIdsForTurnRow?.(record.app.sessionId, resolution.row.rowId) ?? [
        editTarget.transcriptMessageId,
      ];
    const fileOptions = {
      targetMessageIds: turnMessageIds as MessageId[],
      // Later turns the timeline has not loaded (or that have no header row) come from storage.
      fromMessageId: editTarget.transcriptMessageId as MessageId,
      targetTurnId: resolution.row.turnId as TurnId,
      traceContext: record.traceContext,
    };
    const preview = await record.app.runtime.previewWorkspaceFileRewind(fileOptions);
    // shell/ignored Changes cannot prove a full rollback. Group mode fail closed, and the latest preview Returning as it was UI.
    if (!preview.canApply || preview.ignoredFiles.length > 0 || preview.safeFiles.length === 0) {
      const reasonCode =
        preview.unsafeFiles.length > 0
          ? "guard.workspaceRewindUnsafeFiles"
          : preview.ignoredFiles.length > 0
            ? "guard.workspaceRewindIgnoredFiles"
            : preview.safeFiles.length === 0
              ? "guard.workspaceRewindUnavailable"
              : "guard.workspaceRewindApplyConflict";
      await host.cancelInputCommand?.(
        record.app.sessionId,
        commandAdmissionOf(envelope).queueItemId,
        reasonCode,
      );
      return {
        type: "editUserQuery",
        disposition: "blocked",
        sessionId: record.app.sessionId,
        reasonCode,
        preview,
      };
    }
    const applied = await record.app.runtime.applyWorkspaceFileRewind({
      ...fileOptions,
      commitAfterApply: async () => {
        await submitConversationRewind(host, record, editTarget.transcriptMessageId);
        conversationRewindCommitted = true;
      },
    });
    if (!applied.applied) {
      await host.cancelInputCommand?.(
        record.app.sessionId,
        commandAdmissionOf(envelope).queueItemId,
        "guard.workspaceRewindApplyConflict",
      );
      return {
        type: "editUserQuery",
        disposition: "blocked",
        sessionId: record.app.sessionId,
        reasonCode: "guard.workspaceRewindApplyConflict",
        preview: applied.preview,
      };
    }
  }
  if (!conversationRewindCommitted) {
    await submitConversationRewind(host, record, editTarget.transcriptMessageId);
  }
  await startCanonicalIntent(
    host,
    record,
    envelope,
    editTarget,
    payload.newText,
    attachmentRefs,
    attachments,
  );
  // Production renderer Not to go down, the past is only from General rewind + send I guess there was an editor
  // cannot with retry Stable distinction. command side effects after completion Agent server Write low frequency info The audit index.
  host.logger?.info?.("v4 editUserQuery completed", {
    ...traceContextToLogContext(record.traceContext),
    attachmentCount: attachmentRefs?.length ?? 0,
    clientId: envelope.clientId,
    commandId: envelope.commandId,
    event: EDIT_USER_QUERY_COMPLETED_EVENT,
    intentKind: editTarget.intent.kind,
    module: CONVERSATION_COMMAND_LOG_MODULE,
    sessionId: record.app.sessionId,
    status: "completed",
    targetEntityId: payload.target.entityId,
    targetRowId: payload.target.rowId,
    workspaceMode: payload.workspaceMode ?? "preserve",
  });
  return {
    type: "editUserQuery",
    disposition: "rewind",
    sessionId: record.app.sessionId,
  };
}

/**
 * retryTurn: assistant target → messageId → rewind Cut off + Repeated
 * canonical user intent. intent in projection resolver The stage, rewind **beforehand**to complete the analysis,
 * No longer read the visible text or transcript parent Predict the original input.
 */
async function retryTurn(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["retryTurn"];
  const record = requireRecord(host, envelope.sessionId);
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "retryTurn",
  );
  if (!resolution?.ok || !resolution.messageId || !resolution.editTarget) {
    throw new V4RetryTargetNotLatestError(payload.target.rowId);
  }
  // Retry with another model (specs/model-routing-and-review-loops.md): the provider must exist
  // before anything is rewound.
  let modelOverride: { providerId: string; modelId: string; options?: { reasoningLevel?: string } } | undefined;
  if (payload.modelSelection) {
    const requested = payload.modelSelection;
    const outcome = await host.ensureProviderAvailable?.(record.app.sessionId, requested.providerId);
    // The registry completes the selection with the model's default reasoning level.
    const completed =
      outcome && !outcome.available
        ? undefined
        : record.app.completeModelSelection?.({
            providerId: requested.providerId,
            modelId: requested.modelId,
          } as Parameters<NonNullable<typeof record.app.completeModelSelection>>[0]);
    if (!completed) throw new V4RetryModelUnavailableError(`${requested.providerId}/${requested.modelId}`);
    modelOverride = {
      providerId: String(completed.providerId),
      modelId: String(completed.modelId),
      ...(completed.options?.reasoningLevel ? { options: { reasoningLevel: completed.options.reasoningLevel } } : {}),
    };
  }
  const attachmentRefs = stableAttachmentRefs(resolution.editTarget);
  const attachments = await mapAttachmentRefsToTurnAttachments(record.app, attachmentRefs);
  await submitConversationRewind(host, record, resolution.messageId);
  await startCanonicalIntent(
    host,
    record,
    envelope,
    resolution.editTarget,
    resolution.editTarget.intent.text,
    attachmentRefs,
    attachments,
    modelOverride,
  );
  return undefined;
}

class V4RetryModelUnavailableError extends Error {
  readonly reasonCode = "fault.retry.modelUnavailable";
  constructor(label: string) {
    super(`${label} is not a configured model in this workspace.`);
  }
}

/**
 * forkAssistant: The only stable resolver fixed logical-turn/message boundary, go again
 * conversation-only fork. This path is not read activeAbortController, No stop parent, Not to enter
 * legacy forkSession (The latter contains ensureNoActiveTurn + workspace rewind).
 */
async function forkAssistant(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["forkAssistant"];
  const record = requireRecord(host, envelope.sessionId);
  // A temporary chat is purged when it closes; a fork of it would outlive it (specs/temporary-chat.md, "Forks").
  if (record.temporary) throw new V4ForkTargetGuardError("guard.forkTemporaryChat", payload.target.rowId);
  const targetResolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "forkAssistant",
  );
  if (!targetResolution?.ok) {
    throw new V4ForkTargetGuardError("guard.forkTargetNotStable", payload.target.rowId);
  }
  if (!host.resolveStableForkTarget) {
    throw new Error("v4 forkAssistant requires host.resolveStableForkTarget capability");
  }
  const resolution = await host.resolveStableForkTarget(record.app.sessionId, payload.target.rowId);
  if (!resolution.ok) {
    throw new V4ForkTargetGuardError(resolution.reasonCode, payload.target.rowId);
  }
  if (!host.forkStableConversation) {
    throw new Error("v4 forkAssistant requires host.forkStableConversation capability");
  }
  const { forkedSessionId } = await host.forkStableConversation(record.app.sessionId, {
    target: resolution.target,
    goalBoundary: resolution.goalBoundary,
    sourceCommandId: envelope.commandId,
    revisionAtDecision: envelope.baseRevision ?? 0,
  });
  // fork Only the facts passed session event/debug Production is default JSONL It cannot be directed.
  // child Created and completed after host registration info, Avoid misrefering rejected or failed requests as successful.
  host.logger?.info?.("v4 forkAssistant completed", {
    ...traceContextToLogContext(record.traceContext),
    childSessionId: forkedSessionId,
    clientId: envelope.clientId,
    commandId: envelope.commandId,
    event: FORK_ASSISTANT_COMPLETED_EVENT,
    module: CONVERSATION_COMMAND_LOG_MODULE,
    parentSessionId: record.app.sessionId,
    revisionAtDecision: envelope.baseRevision ?? 0,
    sessionId: record.app.sessionId,
    status: "completed",
    targetBoundaryMessageId: resolution.target.boundaryMessageId,
    targetEntityId: payload.target.entityId,
    targetRowId: payload.target.rowId,
  });
  const result = { type: "forkAssistant" as const, sessionId: forkedSessionId };
  return result;
}

function stableAttachmentRefs(editTarget: ConversationEditTarget) {
  return editTarget.intent.attachments?.flatMap((attachment) =>
    attachment.ref ? [{ ...attachment, ref: attachment.ref }] : [],
  );
}

async function startCanonicalIntent(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  envelope: CommandEnvelope,
  editTarget: ConversationEditTarget,
  text: string,
  attachmentRefs: ReturnType<typeof stableAttachmentRefs>,
  attachments: Awaited<ReturnType<typeof mapAttachmentRefsToTurnAttachments>>,
  modelSelectionOverride?: { providerId: string; modelId: string; options?: { reasoningLevel?: string } },
): Promise<void> {
  const intent = inputIntentMetadataFromCanonical(
    envelope,
    {
      kind: editTarget.intent.kind,
      text: editTarget.intent.text,
      sourceCommandId: editTarget.intent.sourceCommandId,
      clientId: editTarget.intent.clientId,
      queueItemId: editTarget.intent.queueItemId,
      requestedDelivery: editTarget.intent.requestedDelivery,
      admittedDelivery: editTarget.intent.admittedDelivery,
      fallbackReasonCode: editTarget.intent.fallbackReasonCode,
      modelSelection: modelSelectionOverride ?? editTarget.intent.modelSelection,
      mode: editTarget.intent.mode,
      planEnabled: editTarget.intent.planEnabled,
      useModelCardDefaults: editTarget.intent.useModelCardDefaults,
      attachmentRefs,
      provenance: editTarget.intent.provenance,
    },
    text,
  );
  if (editTarget.intent.kind === "sendGoalCommand") {
    await applyGoalCommand(host, record, {
      inputId: envelope.commandId,
      objective: text,
      intent,
    });
    return;
  }
  await startPromptTurn(host, record, {
    content: text,
    inputId: envelope.commandId,
    intent,
    ...(attachments ? { attachments } : {}),
  });
}

export const forkEditRetryHandlers = {
  forkAssistant,
  editUserQuery,
  retryTurn,
};
