import { isConversationRealUserTurnStarter, modelVisibleMessages } from "@orvlet/shared";
import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import { resolveStableForkTargetFromTranscript } from "../orvlet-protocol-v4/stable-fork-target.js";
import { persistAssistantFeedback } from "../orvlet-protocol-v4/assistant-feedback-persistence.js";
import type { SessionId } from "@orvlet/contracts";
import { activeSessionMessages } from "@orvlet/core";
import {
  publishTurnInterruption,
  refreshSessionTurnInterruption,
  saveTurnInterruptionEntry,
} from "./turn-interruption-host.js";
import { releaseWorkspaceSnapshot, restoreInterruptedTurnFiles } from "./interrupted-files.js";
import type { V4CoreBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4CoreRowActionMethods(deps: V4CoreBridgeReferences): Pick<V4CommandCoreHost,
  | "getMessageIdForRow"
  | "resolveRowActionTarget"
  | "getMessageIdsForTurnRow"
  | "getMessageIdsFromTurnRow"
  | "isLatestAssistantSegmentRow"
  | "resolveStableForkTarget"
  | "isLatestRetryAssistantRow"
  | "isLatestEditableUserRow"
  | "getTurnInterruption"
  | "resolveTurnInterruption"
  | "restoreTurnInterruptionFiles"
  | "getTurnIdForRow"
  | "hasUsableRuntimeModelTarget"
  | "getTurnRewindAnchor"
  | "resolveUnstartedTurnForReclaim"
  | "resolveUserMessageIdForRow"
  | "resolveTurnUserPrompt"
  | "setAssistantFeedback"
> {
  const { context } = deps;
  return {
    getMessageIdForRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdForRow(sessionId, rowId) ?? null,
    resolveRowActionTarget: (sessionId, target, action) =>
      context.v4Gateway?.resolveRowActionTarget(sessionId, target, action) ?? null,
    getMessageIdsForTurnRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdsForTurnRow(sessionId, rowId) ?? [],
    getMessageIdsFromTurnRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdsFromTurnRow(sessionId, rowId) ?? [],
    isLatestAssistantSegmentRow: (sessionId, rowId) =>
      context.v4Gateway?.isLatestAssistantSegmentRow(sessionId, rowId) ?? null,
    resolveStableForkTarget: async (sessionId, rowId) => {
      const candidate = context.v4Gateway?.resolveStableForkCandidate(sessionId, rowId) ?? null;
      if (!candidate) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
      if (!candidate.ok) return candidate;
      const store = context.deps.sessionStore;
      if (!store) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
      const messages = await store.messages({ sessionID: sessionId as SessionId });
      return await resolveStableForkTargetFromTranscript({
        candidate: candidate.candidate,
        messages,
        store,
      });
    },
    isLatestRetryAssistantRow: (sessionId, rowId) =>
      context.v4Gateway?.isLatestRetryAssistantRow(sessionId, rowId) ?? null,
    isLatestEditableUserRow: (sessionId, rowId) =>
      context.v4Gateway?.isLatestEditableUserRow(sessionId, rowId) ?? null,
    // Interrupted turns (specs/interrupted-turns.md).
    getTurnInterruption: (sessionId) => context.v4Gateway?.getTurnInterruption(sessionId) ?? null,
    resolveTurnInterruption: async (sessionId, anchorMessageId, resolution) => {
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error(`fault.interruption.sessionNotFound: ${sessionId}`);
      await saveTurnInterruptionEntry(context.deps.sessionStore, sessionId, {
        kind: "resolution",
        anchorMessageId,
        resolution,
      });
      await publishTurnInterruption(context, record, null);
      // Resume or Discard ends the chance to restore files: the snapshot refs go.
      await releaseWorkspaceSnapshot(context, sessionId);
    },
    restoreTurnInterruptionFiles: async (sessionId, anchorMessageId, target) => {
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error(`fault.interruption.sessionNotFound: ${sessionId}`);
      const result = await restoreInterruptedTurnFiles(context, sessionId, anchorMessageId, target);
      await refreshSessionTurnInterruption(context, sessionId);
      return result;
    },
    getTurnIdForRow: (sessionId, rowId) =>
      context.v4Gateway?.getTurnIdForRow(sessionId, rowId) ?? null,
    // restoreWarning The time of recovery: App The model view is directly from the process Registry.
    hasUsableRuntimeModelTarget: (record) => record.app.listModels().length > 0,
    getTurnRewindAnchor: (sessionId, rowId) =>
      context.v4Gateway?.getTurnRewindAnchor(sessionId, rowId) ?? null,
    // Row #3402: resolves the latest real-user turn only when zero assistant text/reasoning/tool activity arrived.
    resolveUnstartedTurnForReclaim: async (sessionId, expectedTurnId) => {
      const sessionStore = context.deps.sessionStore;
      if (!sessionStore) return null;
      const session = await sessionStore.getSession(sessionId as SessionId);
      const persisted = await sessionStore.messages({ sessionID: sessionId as SessionId });
      const active = activeSessionMessages(persisted, {
        branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
        rewindCreatedMessageId: session?.revert?.createdMessageID,
        rewindKeptMessageIds: session?.revert?.keptMessageIDs,
        rewindTargetMessageId: session?.revert?.targetMessageID,
      });
      let lastUserIndex = -1;
      for (let idx = active.length - 1; idx >= 0; idx -= 1) {
        const candidate = active[idx]!;
        if (candidate.info.role === "user" && isConversationRealUserTurnStarter(candidate)) {
          lastUserIndex = idx;
          break;
        }
      }
      if (lastUserIndex < 0) return null;
      const userMessage = active[lastUserIndex]!;
      const turnId = String(userMessage.info.anchor?.turnId ?? "");
      if (!turnId) return null;
      if (expectedTurnId !== undefined && turnId !== expectedTurnId) return null;
      for (const trailing of active.slice(lastUserIndex + 1)) {
        if (trailing.info.role !== "assistant") continue;
        const hasAssistantPart = trailing.parts.some(
          (part) =>
            (part.type === "text" && part.text.length > 0) ||
            (part.type === "reasoning" && part.text.length > 0) ||
            part.type === "tool",
        );
        if (hasAssistantPart) return null;
      }
      // Projection rows are keyed by the permanent product turn id (the user message id), never by the
      // runtime turn id the session store anchors on. Looking up the runtime id returns nothing, which
      // silently drops the recovered attachments and hides streaming assistant activity from the guard.
      const projected = context.v4Gateway?.getProjectedTurnReclaimState(sessionId, String(userMessage.info.id))
        ?? context.v4Gateway?.getProjectedTurnReclaimState(sessionId, turnId)
        ?? null;
      if (projected?.hasAssistantActivity) return null;
      const storedText = userMessage.parts
        .filter(
          (part): part is Extract<(typeof userMessage.parts)[number], { type: "text" }> =>
            part.type === "text" && part.ignored !== true,
        )
        .map((part) => part.text)
        .join("");
      const text = projected?.text ?? storedText;
      const attachments = projected?.attachments ? [...projected.attachments] : [];
      if (text.trim().length === 0 && attachments.length === 0) return null;
      return {
        transcriptMessageId: String(userMessage.info.id),
        turnId,
        inputKind: "sendText",
        text,
        attachments,
      };
    },
    resolveUserMessageIdForRow: async (sessionId, rowId) => {
      const turnId = context.v4Gateway?.getTurnIdForRow(sessionId, rowId) ?? null;
      const sessionStore = context.deps.sessionStore;
      if (!turnId || !sessionStore) return null;
      const messages = await sessionStore.messages({
        sessionID: sessionId as SessionId,
      });
      const user = messages
        .filter(
          (message) =>
            message.info.role === "user" &&
            String(message.info.anchor?.turnId ?? "") === turnId &&
            isConversationRealUserTurnStarter(message),
        )
        .at(-1);
      return user ? String(user.info.id) : null;
    },
    // retryTurn The original prompt The analysis: assistant messageId → parentID (user The news)→ The text.
    // Source of data = core sessionStore (transcript Authority; implementation of binder Only because deps Injection point
    // The host (with host I can’t find any return null → handler Not to be repeated.
    resolveTurnUserPrompt: async (sessionId, assistantMessageId) => {
      const sessionStore = context.deps.sessionStore;
      if (!sessionStore) return null;
      const messages = modelVisibleMessages(await sessionStore.messages({
        sessionID: sessionId as SessionId,
      }));
      const assistantInfo = messages.find(
        (message) => message.info.id === assistantMessageId,
      )?.info;
      if (assistantInfo?.role !== "assistant") return null;
      const user = messages.find((message) => message.info.id === assistantInfo.parentID);
      if (!user || user.info.role !== "user") return null;
      const text = user.parts
        .filter(
          (part): part is Extract<(typeof user.parts)[number], { type: "text" }> =>
            part.type === "text" && part.ignored !== true,
        )
        .map((part) => part.text)
        .join("");
      return text.length > 0 ? text : null;
    },
    setAssistantFeedback: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      const sessionStore = context.deps.sessionStore;
      if (!record || !sessionStore) throw new Error("proto.sessionNotFound");
      // Reasons: Reactions must be first transcript, CLI After reboot, it can be cold hydration to recover;
      // eventStore/Projects are then advanced, and failure re-examination can still be supplemented with the same permanent fact.
      await persistAssistantFeedback({
        sessionStore,
        eventStore: record.eventStore,
        sessionId,
        messageId: input.messageId,
        entityId: input.entityId,
        feedback: input.feedback,
        traceId: String(record.traceContext.traceId),
        onPersistedEvent: (persisted) => context.v4Gateway?.ingest(sessionId, persisted),
        onLiveProjectionError: (error) =>
          context.logger?.warn("v4 assistant feedback live projection failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          }),
      });
    },
  };
}
