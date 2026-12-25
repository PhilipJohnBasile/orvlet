/* eslint-disable max-lines -- Permission, question and elicitation dialogs share one interaction snapshot and selection rule. */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { OrvletElicitationRequest, OrvletPermissionOption, OrvletProvider } from "@orvlet/shared";
import { tasteOutputFromToolInput } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { ElicitationDialog } from "@/ElicitationDialog.js";
import { PermissionDialog } from "@/PermissionDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { usePendingInteractionTaskNotifications } from "@/hooks/useTaskNotifications.js";
import { logger } from "@/logger.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { useWorkspaceHookReviewStore } from "@/store/workspaceHookReviewStore.js";
import {
  getTaskUiState,
  getWorkspaceState,
  useOrvletSessionStore,
} from "@/store/orvletSessionStore.js";
import type { ElicitationFormDraft } from "@/store/orvletSessionStoreTypes.js";
import { sendInteractionAutoResolutionSnooze } from "@/v4/interactionAutoResolutionCommand.js";
import {
  pendingPermissionToLegacyRequest,
  permissionAnswerContent,
  pendingUserInputToElicitationRequest,
  pendingUserInputToViewModel,
} from "@/v4/pendingInteractionAdapter.js";
import { createInteractionAutoResolutionIntentTracker } from "@/v4/interactionAutoResolutionIntentTracker.js";
import { InlineApprovalHost } from "@/v4/InlineApprovalHost.js";
import { approvalToolCallId } from "@/v4/approvalPlacement.js";
import { V4UserInputDialog } from "@/v4/V4UserInputDialog.js";
import { PlanApprovalFrame, freshPlanPrompt, resolvePlanApprovalCommentsKey, startFreshContextTask, withPendingPlanComments, withPlanFreshContext } from "@/v4/PlanApprovalCommentsBar.js";
import { clearPlanComments } from "@/lib/planComments.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { approvalScopeAnswerContent } from "@/lib/approvalScope.js";
import { useApprovalScopeEditor } from "@/v4/useApprovalScopeEditor.js";
import { renderMcpElicitationInteraction } from "@/mcpElicitation/McpElicitationInteraction.js";

import { useRecordTasteSignal } from "@/taste/useTasteSignals.js";
import { getPermissionOptionDisplayKind } from "@/lib/permissionRequest.js";
import { useResolveInteraction } from "@/v4/useResolveInteraction.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { dismissesUnansweredQuestion } from "@/sidebar-tasks/taskRestEvents.js";
import { useTaskRestStore } from "@/sidebar-tasks/taskRest.js";
import { readRawToolCallInput } from "@/ToolCallBlocks/fileSummaryTypes.js";

interface V4InteractionDialogsProps {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  provider?: OrvletProvider;
  snapshot: ConversationSnapshot | null;
  onCommandSettled?: (commandId: string) => void;
  onPlanInteractionAccepted?: (interactionId: string) => void;
}

function getCurrentSessionInteractionSnapshot(
  sessionId: string,
  snapshot: ConversationSnapshot | null,
): ConversationSnapshot | null {
  return snapshot?.sessionId === sessionId ? snapshot : null;
}

function buildV4ElicitationProgressKey(request: OrvletElicitationRequest): string {
  return `${request.requestId}:${request.currentQuestionIndex ?? 0}:${JSON.stringify(request.answerDrafts ?? {})}`;
}

/**
 * Cut: to take projection.pendingInteractions received PermissionDialog / userInput The window.
 * ChatView If no component is removed, take it tool The session of the missions will be permanently blocked.
 */
function V4InteractionDialogsImpl({
  sessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  provider,
  snapshot,
  onCommandSettled,
  onPlanInteractionAccepted,
}: V4InteractionDialogsProps) {
  const { sendCommand } = useV4Conversation();
  const connectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.connect);
  const disconnectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.disconnect);
  const upsertWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.upsert);
  const clearWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.clear);
  const platform = useOptionalPlatform();
  const { intl, locale } = useOrvletIntl();
  // task when the exchange sessionId Updated first, old task snapshot It may be retained again.
  // If you use the old snapshot, It will be present task of renderer-local Questions on the draft erroneously considered expiration and cleansing.
  const currentSnapshot = getCurrentSessionInteractionSnapshot(sessionId, snapshot);
  // Row 3179: a settled task dismisses its unanswered async question from the screen. The question stays
  // with the task (the owner still holds it); waking the task shows it again. A permission request is not a
  // question and is still shown.
  const taskRestKey = buildTaskEntityKey({ taskId: sessionId, workspacePath, workspaceIdentity });
  const dismissQuestion = useTaskRestStore((state) => dismissesUnansweredQuestion(state.entries[taskRestKey]));
  // workspaceHookReview is Settings/Hooks Special interactions cannot be dealt with by general Dialog and rendering;
  // But it can and permission/userInput Continued, fixed reading [0] It will hide the interaction that really needs the shooting window.
  // Here only select the first interaction that this component can render, while retaining permission/userInput The group order.
  const pending =
    currentSnapshot?.pendingInteractions.find(
      (interaction) =>
        interaction.payload.kind === "permission" ||
        (interaction.payload.kind === "userInput" && !dismissQuestion),
    ) ?? null;
  const workspaceHookReview = currentSnapshot?.pendingInteractions.find(
    (interaction) => interaction.payload.kind === "workspaceHookReview",
  );
  const notificationEnabled = useOrvletStoreWithDefault((state) => state.notificationEnabled, true);
  const localElicitationDraft = useOrvletSessionStore((state) => {
    if (!pending || pending.payload.kind !== "userInput") return undefined;
    return getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
      .elicitationFormDraftsByRequestId[pending.interactionId];
  });
  usePendingInteractionTaskNotifications({
    snapshot: currentSnapshot,
    enabled: notificationEnabled,
    platform,
    formatMessage: intl.formatMessage,
  });
  useEffect(() => {
    connectWorkspaceHookCommands(sessionId, {
      sessionId,
      workspacePath,
      workspaceIdentity,
      remoteSessionId,
      sendCommand,
      onCommandSettled,
    });
    return () => disconnectWorkspaceHookCommands(sessionId, sendCommand);
  }, [
    connectWorkspaceHookCommands,
    disconnectWorkspaceHookCommands,
    onCommandSettled,
    sendCommand,
    sessionId,
    workspaceIdentity,
    remoteSessionId,
    workspacePath,
  ]);
  useEffect(() => {
    if (!workspaceHookReview || workspaceHookReview.payload.kind !== "workspaceHookReview") {
      clearWorkspaceHookReview(sessionId);
      return;
    }
    upsertWorkspaceHookReview(sessionId, {
      request: workspaceHookReview.payload,
      workspacePath,
      sendCommand,
      onCommandSettled,
    });
    // Closed door: no longer forced to jump Settings/Hooks.
    // User passed WorkspaceHookPendingBanner of [Go to review] Open the button Hooks The setting.
  }, [
    clearWorkspaceHookReview,
    onCommandSettled,
    sendCommand,
    sessionId,
    upsertWorkspaceHookReview,
    workspaceHookReview,
    workspacePath,
  ]);
  // Editable approval scope (specs/tool-approvals.md).
  const scopeEditor = useApprovalScopeEditor({ snapshot: currentSnapshot, workspacePath, workspaceIdentity, remoteSessionId });
  const autoResolutionIntentRef = useRef(createInteractionAutoResolutionIntentTracker());
  const loggedSnoozeSourceIdsRef = useRef(new Set<string>());
  const [permissionResponse, setPermissionResponse] = useState<{
    interactionId: string;
    pending: boolean;
    failed: boolean;
  } | null>(null);
  const recordTasteSignal = useRecordTasteSignal();
  // A committed route/request generation fences both late verification and late acknowledgements.
  const renderedPermissionIdentity = JSON.stringify([
    workspaceIdentity?.trim() || workspacePath, workspacePath, sessionId, remoteSessionId,
    pending?.payload.kind === "permission" ? [pending.interactionId, pending.payload] : null,
  ]);
  // A missing snapshot is a transport gap, not authoritative interaction removal.
  const lastPermissionIdentity = useRef(renderedPermissionIdentity);
  const permissionIdentity = currentSnapshot ? renderedPermissionIdentity : lastPermissionIdentity.current;
  const currentPermissionAvailable = useRef(false);
  const currentPermissionTransport = useRef(sendCommand);
  useLayoutEffect(() => {
    if (currentSnapshot) lastPermissionIdentity.current = renderedPermissionIdentity;
    currentPermissionAvailable.current = pending?.payload.kind === "permission";
    currentPermissionTransport.current = sendCommand;
  });
  const routeIdentity = JSON.stringify([workspaceIdentity?.trim() || workspacePath, workspacePath, sessionId, remoteSessionId]);
  const routeScope = useRef({ identity: routeIdentity, generation: {} });
  const routeGeneration = routeScope.current.identity === routeIdentity ? routeScope.current.generation : {};
  const currentRouteGeneration = useRef<object | null>(null);
  useLayoutEffect(() => {
    routeScope.current = { identity: routeIdentity, generation: routeGeneration };
    currentRouteGeneration.current = routeGeneration;
    return () => { currentRouteGeneration.current = null; };
  }, [routeGeneration, routeIdentity]);
  const permissionScope = useRef({ identity: permissionIdentity, route: routeGeneration, generation: {} });
  const permissionGeneration = permissionScope.current.identity === permissionIdentity && permissionScope.current.route === routeGeneration
    ? permissionScope.current.generation : {};
  const currentPermissionGeneration = useRef<object | null>(null);
  const permissionResponseFlight = useRef<{ generation: object } | null>(null);
  useLayoutEffect(() => {
    permissionScope.current = { identity: permissionIdentity, route: routeGeneration, generation: permissionGeneration };
    currentPermissionGeneration.current = permissionGeneration;
    permissionResponseFlight.current = null;
    setPermissionResponse(null);
    return () => { currentPermissionGeneration.current = null; };
  }, [permissionGeneration, permissionIdentity, routeGeneration]);

  const { resolveInteractionStatus, resolveInteraction } = useResolveInteraction({ sessionId, sendCommand, onCommandSettled });

  const snoozeAutoResolution = useCallback(
    async (interactionId: string) => {
      return sendInteractionAutoResolutionSnooze({
        sessionId,
        interactionId,
        sendCommand,
        source: "dialog",
        onCommandSettled,
      });
    },
    [onCommandSettled, sendCommand, sessionId],
  );

  const persistElicitationDraft = useCallback(
    (requestId: string, draft: ElicitationFormDraft) => {
      useOrvletSessionStore
        .getState()
        .setTaskElicitationFormDraft(workspacePath, sessionId, requestId, draft, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  const removeElicitationDraft = useCallback(
    (requestId: string) => {
      useOrvletSessionStore
        .getState()
        .removeTaskElicitationFormDraft(workspacePath, sessionId, requestId, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    if (!currentSnapshot) return;
    const activeRequestIds = new Set(
      currentSnapshot.pendingInteractions
        .filter((interaction) => interaction.payload.kind === "userInput")
        .map((interaction) => interaction.interactionId),
    );
    const taskUiState = getTaskUiState(
      getWorkspaceState(useOrvletSessionStore.getState(), workspacePath, workspaceIdentity),
      sessionId,
    );
    for (const requestId of Object.keys(taskUiState.elicitationFormDraftsByRequestId)) {
      if (!activeRequestIds.has(requestId)) {
        // The request may be task may be answered elsewhere or ended automatically while invisible; on returning to that task after that
        // snapshot of pendingInteractions Cleaning for authority renderer The draft.
        removeElicitationDraft(requestId);
      }
    }
  }, [currentSnapshot, removeElicitationDraft, sessionId, workspaceIdentity, workspacePath]);

  const sendSnoozeOnce = useCallback(
    async (interactionId: string, autoResolutionReady: boolean) => {
      // The first userInput and autoResolution durable event They may be close to the two. unprepared
      // tracker Going back to the window false, The following real operations can be re-examined; after prepared effect will be supplemented.
      if (!autoResolutionReady) return false;
      if (!autoResolutionIntentRef.current.consumeSnooze(interactionId, autoResolutionReady)) {
        return true;
      }
      try {
        const accepted = await snoozeAutoResolution(interactionId);
        if (!accepted) autoResolutionIntentRef.current.releaseSnooze(interactionId);
        return accepted;
      } catch {
        autoResolutionIntentRef.current.releaseSnooze(interactionId);
        return false;
      }
    },
    [snoozeAutoResolution],
  );

  useEffect(() => {
    // PermissionRequested Maybe first to go userInput, immediately after autoResolution durable event Just arrived.
    // If the user completes the first subtitle operation between these two rounds, first record the local intention, registry Repeat immediately after preparation.
    if (pending) {
      void sendSnoozeOnce(pending.interactionId, Boolean(pending.autoResolution));
    }
  }, [pending?.autoResolution, pending?.interactionId, sendSnoozeOnce]);

  const pendingInteractionId = pending?.interactionId;
  const handleUserInputSubmit = useCallback(
    (answer: { optionId?: string; freeText?: string }) => {
      if (!pendingInteractionId) return;
      void resolveInteraction(pendingInteractionId, answer);
    },
    [pendingInteractionId, resolveInteraction],
  );

  if (!pending) {
    return null;
  }

  // workspaceHookReview Only by Settings/Hooks within Trust Treatment; never lower to general Dialog.
  if (pending.payload.kind === "workspaceHookReview") {
    return null;
  }

  if (pending.payload.kind === "permission") {
    const request = pendingPermissionToLegacyRequest(sessionId, {
      ...pending,
      payload: pending.payload,
    });
    return (
      <InlineApprovalHost toolCallId={approvalToolCallId(pending)} sessionId={sessionId}>
      {/* continuously permission The input box will be focused, and interaction to rebuild. */}
      <PermissionDialog
        key={pending.interactionId}
        request={request}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        provider={provider}
        {...(snapshot?.config.externalAgent ? { actorName: snapshot.config.externalAgent.title } : {})}
        responding={
          permissionResponse?.interactionId === pending.interactionId && permissionResponse.pending
        }
        responseError={
          permissionResponse?.interactionId === pending.interactionId && permissionResponse.failed
            ? intl.formatMessage({ id: "chat.permission.responseFailed" })
            : undefined
        }
        reviewer={pending.reviewer}
        onPauseReviewer={() => snoozeAutoResolution(pending.interactionId)}
        {...(scopeEditor ? { scopeEditor } : {})}
        onRespond={(requestId, option: OrvletPermissionOption, feedback?: string, approvalScope?: { ruleContent: string }, learnFromDecision = false) => {
          if (!currentPermissionAvailable.current || currentPermissionTransport.current !== sendCommand || requestId !== request.requestId || currentPermissionGeneration.current !== permissionGeneration || permissionResponseFlight.current) return;
          const interactionId = pending.interactionId;
          const flight = { generation: permissionGeneration };
          permissionResponseFlight.current = flight;
          setPermissionResponse({ interactionId, pending: true, failed: false });
          const answerContent = permissionAnswerContent(
            request,
            approvalScope ? approvalScopeAnswerContent(approvalScope.ruleContent) : undefined,
          );
          void resolveInteractionStatus(interactionId, {
            optionId: option.optionId,
            ...(feedback ? { freeText: feedback } : {}),
            ...(answerContent ? { content: answerContent } : {}),
          }).then((result) => {
            const { status } = result;
            const settled = status === "accepted" || status === "duplicate" || (status === "noop" && !("reasonCode" in result && result.reasonCode === "proto.interactionPending"));
            if (currentRouteGeneration.current === routeGeneration && permissionResponseFlight.current === flight && currentPermissionGeneration.current === flight.generation) {
              if (!settled) permissionResponseFlight.current = null;
              setPermissionResponse({ interactionId, pending: settled, failed: !settled });
            }
            if (status !== "accepted" || !learnFromDecision) return;
            const selectedKind = getPermissionOptionDisplayKind(option.kind);
            const proposed = tasteOutputFromToolInput(readRawToolCallInput(request.raw) ?? request.raw);
            if (proposed && (selectedKind === "allowOnce" || selectedKind === "allowAlways" || selectedKind === "rejectOnce" || selectedKind === "rejectAlways")) {
              recordTasteSignal({ kind: selectedKind.startsWith("allow") ? "accept" : "reject", language: proposed.language, text: proposed.text });
            }
          });
        }}
      />
      </InlineApprovalHost>
    );
  }

  // An MCP server's form (specs/mcp-elicitation.md): answered only here, by hand.
  const mcpForm = renderMcpElicitationInteraction(pending, resolveInteraction);
  if (mcpForm) return mcpForm;

  const baseElicitationRequest = pendingUserInputToElicitationRequest(sessionId, {
    ...pending,
    payload: pending.payload,
  }, { displayNativeText: true });
  // The fresh-context plan option shows how full this task's context is (row 1839).
  const elicitationRequest = withPlanFreshContext(baseElicitationRequest, (pending.payload as { toolName?: string }).toolName, snapshot?.usage?.contextWindow ?? undefined, { intl, locale });
  if (elicitationRequest) {
    const isExitPlanMode = pending.payload.toolName?.trim().toLowerCase() === "exitplanmode";
    // Plan block comments (specs/plan-approval.md) travel with every accepted plan answer.
    const planCommentKey = resolvePlanApprovalCommentsKey(sessionId, pending.payload);
    const onPlanAnswerAccepted = () => {
      if (planCommentKey) clearPlanComments(planCommentKey);
      onPlanInteractionAccepted?.(pending.interactionId);
    };
    const isAskUserQuestion =
      pending.payload.toolName?.trim().toLowerCase() === "askuserquestion" ||
      pending.autoResolution !== undefined;
    const dialog = (
      <ElicitationDialog
        key={buildV4ElicitationProgressKey(elicitationRequest)}
        request={elicitationRequest}
        initialFormDraft={localElicitationDraft}
        onFormDraftChange={persistElicitationDraft}
        autoResolution={isAskUserQuestion ? pending.autoResolution : undefined}
        onFirstInteraction={
          isAskUserQuestion
            ? (source) => {
                if (!loggedSnoozeSourceIdsRef.current.has(pending.interactionId)) {
                  loggedSnoozeSourceIdsRef.current.add(pending.interactionId);
                  logger.debug("[v4-interaction] AskUserQuestion The request for suspension ends automatically", {
                    interactionId: pending.interactionId,
                    source,
                  });
                }
                autoResolutionIntentRef.current.markInteracted(pending.interactionId);
                return sendSnoozeOnce(pending.interactionId, Boolean(pending.autoResolution));
              }
            : undefined
        }
        onRespond={(_requestId, action, content) => {
          const answerContent = withPendingPlanComments(planCommentKey, action, content);
          // The new task carries the plan the user approved, including their edits (row 1839).
          const freshPrompt = isExitPlanMode ? freshPlanPrompt(action, answerContent, (pending.payload as { input?: unknown }).input, planCommentKey) : undefined;
          void resolveInteraction(pending.interactionId, {
            action,
            ...(answerContent ? { content: answerContent } : {}),
          }).then((accepted) => {
            if (!accepted) return;
            if (freshPrompt) startFreshContextTask(freshPrompt, { workspacePath, workspaceIdentity, remoteSessionId }, intl);
            removeElicitationDraft(pending.interactionId);
            if (isExitPlanMode) {
              // Plan Returns ACK and replayable pending The road is two distant routes.
              // The report is only accepted Plan interaction, by phone pane The restoration is triggered while still reading the old authority status.
              onPlanAnswerAccepted();
            }
          });
        }}
      />
    );
    return (
      <InlineApprovalHost toolCallId={approvalToolCallId(pending)} sessionId={sessionId}>
      <PlanApprovalFrame
        commentsKey={planCommentKey}
        onRevise={(content) =>
          resolveInteraction(pending.interactionId, { action: "accept", content }).then((ok) => {
            if (ok) removeElicitationDraft(pending.interactionId);
            if (ok) onPlanAnswerAccepted();
            return ok;
          })
        }
      >
        {dialog}
      </PlanApprovalFrame>
      </InlineApprovalHost>
    );
  }

  const model = pendingUserInputToViewModel({
    ...pending,
    payload: pending.payload,
  });
  return (
    <InlineApprovalHost toolCallId={approvalToolCallId(pending)} sessionId={sessionId}>
      <V4UserInputDialog
        model={model}
        onSubmit={handleUserInputSubmit}
      />
    </InlineApprovalHost>
  );
}

/**
 * Custom memo comparator (specs/runtime-and-ui-performance.md §5): ignores ConversationSnapshot
 * reference churn caused by streaming text/row deltas whenever interaction-relevant slices
 * (`pendingInteractions`, `config.externalAgent`, `usage.contextWindow`) are unchanged.
 */
function areV4InteractionDialogsPropsEqual(
  prev: V4InteractionDialogsProps,
  next: V4InteractionDialogsProps,
): boolean {
  if (
    prev.sessionId !== next.sessionId ||
    prev.workspacePath !== next.workspacePath ||
    prev.workspaceIdentity !== next.workspaceIdentity ||
    prev.remoteSessionId !== next.remoteSessionId ||
    prev.provider !== next.provider ||
    prev.onCommandSettled !== next.onCommandSettled ||
    prev.onPlanInteractionAccepted !== next.onPlanInteractionAccepted
  ) {
    return false;
  }
  if (prev.snapshot === next.snapshot) return true;
  if (!prev.snapshot || !next.snapshot) return false;
  return (
    prev.snapshot.sessionId === next.snapshot.sessionId &&
    prev.snapshot.pendingInteractions === next.snapshot.pendingInteractions &&
    prev.snapshot.config.externalAgent === next.snapshot.config.externalAgent &&
    prev.snapshot.usage.contextWindow === next.snapshot.usage.contextWindow
  );
}

export const V4InteractionDialogs = memo(
  V4InteractionDialogsImpl,
  areV4InteractionDialogsPropsEqual,
);
