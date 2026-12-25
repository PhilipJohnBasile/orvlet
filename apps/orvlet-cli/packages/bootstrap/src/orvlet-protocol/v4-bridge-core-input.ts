import {
  asyncQuestionCommandId,
  conversationInputIntentSchema,
  type CommandPayloadMap,
} from "@orvlet/shared/orvlet-protocol-v4";
import { persistScheduledAdmission, persistScheduledRejection } from "./scheduled-admission.js";
import { validateAsyncQuestionAnswer } from "./async-question-answer.js";
import { validateDesignImplementationSelection } from "../orvlet-protocol-v4/commands/design-implementation.js";
import { requireRecord } from "../orvlet-protocol-v4/commands/record-access.js";
import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import type { SessionId } from "@orvlet/contracts";
import { resolveInputCommandForAdmission } from "./v4-bridge-input-admission.js";
import type { V4CoreBridgeReferences } from "./v4-bridge-reference-contracts.js";
import { UNSTARTED_RUN_RETRY_PAYLOAD_KEY, unstartedRunRetryCandidate } from "@orvlet/core";
import { unstartedRunRetrySnapshot } from "../orvlet-protocol-v4/command-inbox-unstarted-retry.js";

export function createV4CoreInputMethods(deps: V4CoreBridgeReferences): Pick<V4CommandCoreHost,
  | "persistScheduledAdmission"
  | "rejectScheduledAdmission"
  | "admitInputCommand"
> {
  const { context, getCoreHost } = deps;
  return {
    rejectScheduledAdmission: async(operation)=>{
      const taskId=operation.reservation.taskId,record=requireRecord(getCoreHost(),taskId);
      await getCoreHost().assertSessionNotDrivenElsewhere?.(taskId);
      await persistScheduledRejection(context.deps.sessionStore,operation,()=>{
        context.assertServing?.();if(context.sessions.get(taskId)!==record)throw new Error("The scheduled session owner changed before rejection.");
      });
    },
    persistScheduledAdmission: async (operation) => {
      const taskId=operation.reservation.taskId,record=requireRecord(getCoreHost(),taskId);
      await getCoreHost().assertSessionNotDrivenElsewhere?.(taskId);
      return persistScheduledAdmission(context.deps.sessionStore, operation,()=>{
        context.assertServing?.();
        if (context.sessions.get(taskId)!==record) throw new Error("The scheduled session owner changed before admission.");
      });
    },
    admitInputCommand: async (envelope, sessionId, admission) => {
      if (envelope.type === "sendDesignImplementation") {
        const record = requireRecord(getCoreHost(), sessionId);
        const payload = envelope.payload as CommandPayloadMap["sendDesignImplementation"];
        await validateDesignImplementationSelection(payload.selectedDesign, {
          taskId: record.app.sessionId,
          ...record.workspace,
        });
      }
      if (!context.deps.sessionStore?.saveSessionInput) return null;
      const input = resolveInputCommandForAdmission(
        envelope,
        sessionId,
        (sourceSessionId, target, action) =>
          context.v4Gateway?.resolveRowActionTarget(sourceSessionId, target, action) ?? null,
      );
      if (!input) return null;
      if (input.asyncQuestionAnswer) {
        await validateAsyncQuestionAnswer(context.deps.sessionStore, sessionId as SessionId, input.asyncQuestionAnswer);
        if (envelope.commandId !== asyncQuestionCommandId(input.asyncQuestionAnswer)) {
          throw Object.assign(new Error("The question answer has an invalid command identity."), { reasonCode: "guard.asyncQuestion.identity" });
        }
      }
      const kind = input.kind;
      const record = context.sessions.get(sessionId);
      if (record?.persistence === "deferred") {
        // session_input There is session the external key; draft to arrive startPromptTurn The latter stage is permanent
        // If you write first ledger will be directly FK and failure, accepted There is no authority record before admission
        // Go first runtime Unanimous launch of the boundary between the persistence, again ledger, afterwards handler Only responsible for execution.
        await record.app.runtime.ensureSessionPersistedForExternalActivity(input.text ?? "", {
          traceContext: record.traceContext,
        });
        record.persistence = "immediate";
      }
      const routingMode = context.v4Gateway?.getInputRoutingMode(sessionId) ?? null;
      // This is the “probably submitted border” of the executive pre-register; TurnSteerQueued It will be practical delivery/Reason of Return
      // Update the same record. startNow cannot be concealed queue, Otherwise restart discarded The diagnosis is false.
      const requestedDelivery =
        input.requestedDelivery ??
        (kind === "compact" && routingMode !== null && routingMode !== "startNow"
          ? "queue"
          : routingMode === "enqueue"
            ? "queue"
            : routingMode === "guide" && kind === "sendText"
              ? "guide"
              : "startNow");
      const attachmentRefs = input.attachments;
      const fallbackReasonCode =
        input.fallbackReasonCode ??
        (requestedDelivery === "guide" && attachmentRefs.length > 0
          ? "guide.attachmentsUnsupported"
          : undefined);
      const admittedDelivery =
        input.admittedDelivery ??
        (fallbackReasonCode
          ? "queue"
          : requestedDelivery === "auto"
            ? "startNow"
            : requestedDelivery);
      const conversationInputIntent = conversationInputIntentSchema.parse({
        sourceCommandId: envelope.commandId,
        queueItemId: admission.queueItemId,
        clientId: envelope.clientId || "cli",
        kind,
        text: input.text ?? "",
        attachments: attachmentRefs,
        ...(input.sharedContextRefs ? { sharedContextRefs: input.sharedContextRefs } : {}),
        ...(input.asyncQuestionAnswer ? { asyncQuestionAnswer: input.asyncQuestionAnswer } : {}),
        delivery: {
          requested: requestedDelivery,
          admitted: admittedDelivery,
          ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
        },
        order: { admissionSeq: admission.admissionSeq },
        steer: fallbackReasonCode
          ? { state: "fellBack", reasonCode: fallbackReasonCode }
          : requestedDelivery === "guide"
            ? { state: "submitting" }
            : { state: "notRequested" },
        dispatch: { state: "admitted" },
        admittedAt: admission.admittedAt,
        ...(input.provenance ? { provenance: input.provenance } : {}),
      });
      // A start-now message the record can reproduce exactly carries its retry snapshot: if the
      // agent ends before the turn starts, the next owner retries it once
      // (specs/interrupted-turns.md, "Accepted runs that never started", row 3177).
      const retryWorkspace = context.sessions.get(sessionId)?.workspace;
      const retrySnapshot =
        conversationInputIntent.delivery.admitted === "startNow" && retryWorkspace
          ? unstartedRunRetrySnapshot(envelope, {
              branchGeneration:
                (await context.deps.sessionStore.getSession(sessionId as SessionId))?.revert?.branchGeneration ?? 0,
              workspaceKey: retryWorkspace.workspaceIdentity?.trim() || retryWorkspace.workspacePath,
            })
          : null;
      // The retry of a first input is admitted as a message to the task; its record keeps naming
      // the command that created it, so the lookup of that createSession command still finds it.
      const retried = retrySnapshot
        ? await context.deps.sessionStore.getSessionInputById?.(admission.queueItemId)
        : null;
      const sourceCommandType =
        retried && retried.sessionID === sessionId && unstartedRunRetryCandidate(retried)
          ? String(retried.payload.sourceCommandType)
          : envelope.type;
      await context.deps.sessionStore.saveSessionInput({
        id: admission.queueItemId,
        sessionID: sessionId as SessionId,
        kind,
        delivery: conversationInputIntent.delivery.admitted,
        payload: {
          text: conversationInputIntent.text,
          intent: {
            sourceCommandId: conversationInputIntent.sourceCommandId,
            queueItemId: conversationInputIntent.queueItemId,
            clientId: conversationInputIntent.clientId,
            kind: conversationInputIntent.kind,
            admissionSeq: admission.admissionSeq,
            admittedAt: admission.admittedAt,
            requestedDelivery: conversationInputIntent.delivery.requested,
            admittedDelivery: conversationInputIntent.delivery.admitted,
            ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
            attachmentRefs,
            ...(conversationInputIntent.sharedContextRefs
              ? { sharedContextRefs: conversationInputIntent.sharedContextRefs }
              : {}),
          },
          conversationInputIntent,
          attachments: attachmentRefs,
          ...(conversationInputIntent.sharedContextRefs
            ? { sharedContextRefs: conversationInputIntent.sharedContextRefs }
            : {}),
          sourceCommandType,
          ...(retrySnapshot ? { [UNSTARTED_RUN_RETRY_PAYLOAD_KEY]: retrySnapshot } : {}),
        },
      });
      if (
        conversationInputIntent.sharedContextRefs?.length &&
        conversationInputIntent.delivery.admitted !== "startNow"
      ) {
        const reference = conversationInputIntent.sharedContextRefs[0]!;
        const reserved = await context.deps.sessionStore.transitionSharedContextImport?.({
          sessionID: sessionId as SessionId,
          contextId: reference.context_id,
          expectedStatus: "pending",
          status: "reserved",
          sourceId: admission.queueItemId,
        });
        if (!reserved) {
          await context.deps.sessionStore.settleSessionInput?.({
            id: admission.queueItemId,
            sessionID: sessionId as SessionId,
            status: "failed",
            reason: "shared_context_not_attachable",
          });
          throw new Error("fault.command.sharedContextNotAttachable");
        }
        const entry = (
          await context.deps.sessionStore.sessionEntries?.({
            sessionID: sessionId as SessionId,
            type: "v4/shared_context_import",
          })
        )?.find((candidate) => {
          const data = candidate.data;
          return Boolean(
            data &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            (data as Record<string, unknown>).contextId === reference.context_id,
          );
        });
        const data = entry?.data;
        const session = await context.deps.sessionStore.getSession(sessionId as SessionId);
        if (
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          typeof (data as Record<string, unknown>).shareUrl === "string" &&
          session?.title
        ) {
          context.v4Gateway?.updateSharedContextImport(sessionId, {
            contextId: reference.context_id,
            title: session.title,
            shareUrl: String((data as Record<string, unknown>).shareUrl),
            status: "reserved",
          });
        }
      }
      return conversationInputIntent;
    },
  };
}
