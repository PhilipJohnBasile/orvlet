// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Execution controls for SessionPane (row 3494): stop + Escape-to-stop
// shortcut, goal pause/resume, interrupted/stopped-run recovery, task memory,
// external-agent compaction, routing/advisor/delegation, and live agent
// profile refresh.

import {
  useCallback,
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import { shouldIgnoreEscapeForStopGeneration } from "@/v4/composer/escapeStop.js";
import { useExternalAgentCompactControl } from "../useExternalAgentCompactControl.js";
import { useLiveAgentProfileRefresh } from "../useLiveAgentProfileRefresh.js";
import { useTaskMemoryControl } from "../useTaskMemoryControl.js";
import { useV4StopRequest } from "../useV4StopRequest.js";
import { resolveContinueAfterFailureAvailable } from "../continueAfterFailureAvailable.js";
import { useSessionPaneHandleContinueStoppedRun } from "../useSessionPaneHandleContinueStoppedRun.js";
import { useSessionPaneHandleInterruptionCommand } from "../useSessionPaneHandleInterruptionCommand.js";
import { useSessionPaneHandlePauseGoal } from "../useSessionPaneHandlePauseGoal.js";
import { useSessionPaneHandleRestoreInterruptedFiles } from "../useSessionPaneHandleRestoreInterruptedFiles.js";
import { useSessionPaneHandleResumeGoal } from "../useSessionPaneHandleResumeGoal.js";
import { useSessionPaneHandleSetAdvisorModel } from "../useSessionPaneHandleSetAdvisorModel.js";
import { useSessionPaneHandleSetSubagentDelegation } from "../useSessionPaneHandleSetSubagentDelegation.js";
import { useSessionPaneHandleSetTaskRouting } from "../useSessionPaneHandleSetTaskRouting.js";
import { useSessionPaneHandleStop } from "../useSessionPaneHandleStop.js";
import { useSessionPaneHandleStopFromButton } from "../useSessionPaneHandleStopFromButton.js";
import { useSessionPaneInterruptedTurnHandlers } from "../useSessionPaneInterruptedTurnHandlers.js";
import { useSessionPaneLatestFailureNoticeShows } from "../useSessionPaneLatestFailureNoticeShows.js";
import { useSessionPaneRefreshAgentProfile } from "../useSessionPaneRefreshAgentProfile.js";
import { useSessionPaneTurnFailureContinueAction } from "../useSessionPaneTurnFailureContinueAction.js";
import type { SessionPaneDispatchCommand } from "./types.js";

export interface SessionPaneExecutionControlsInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  workspaceKey: string;
  readOnly: boolean;
  focused: boolean;
  composerHasContent: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  composerDraftStateRef: RefObject<{ hasContent: boolean; busy: boolean }>;
  setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  nextComposerRestoreRequestIdRef: MutableRefObject<number>;
  intl: IntlInstance;
  dispatchCommand: SessionPaneDispatchCommand;
}

export function useSessionPaneExecutionControls(input: SessionPaneExecutionControlsInput) {
  const {
    sessionId,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    readOnly,
    focused,
    composerHasContent,
    snapshot,
    snapshotRef,
    intl,
    dispatchCommand,
  } = input;

  const { stopRequested, requestStop } = useV4StopRequest({
    sessionId,
    canStop: Boolean(snapshot?.control.canStop),
    foregroundExecutionId: snapshot?.control.activeWorks.find((work) => work.foregroundExecutionId)
      ?.foregroundExecutionId,
    projectedStopping: snapshot?.control.stopState === "stopping",
    onFailure: (message) =>
      toast(message ?? intl.formatMessage({ id: "chat.stop.failed" }), { variant: "warning" }),
  });
  const { handleStop } = useSessionPaneHandleStop({
    snapshotRef,
    sessionId,
    composerDraftStateRef: input.composerDraftStateRef,
    requestStop,
    dispatchCommand,
    workspaceKey,
    setComposerRestoreRequest: input.setComposerRestoreRequest,
    nextComposerRestoreRequestIdRef: input.nextComposerRestoreRequestIdRef,
  });

  // Escape-to-stop shortcut: active only on the focused editable pane when generation can stop.
  useEffect(() => {
    if (!focused || readOnly) return;
    if (!sessionId || !snapshot?.control.canStop) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (shouldIgnoreEscapeForStopGeneration(event)) return;
      event.preventDefault();
      handleStop("escape");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focused, handleStop, readOnly, sessionId, snapshot?.control.canStop]);

  const { handleStopFromButton } = useSessionPaneHandleStopFromButton({ handleStop });
  const { handlePauseGoal } = useSessionPaneHandlePauseGoal({
    snapshotRef,
    sessionId,
    dispatchCommand,
  });
  const { handleResumeGoal } = useSessionPaneHandleResumeGoal({
    snapshotRef,
    sessionId,
    dispatchCommand,
  });

  const { handleInterruptionCommand, interruptionCommandPending, setInterruptionCommandPending } =
    useSessionPaneHandleInterruptionCommand({
      snapshotRef,
      sessionId,
      dispatchCommand,
      intl,
    });
  const { handleContinueStoppedRun, continuePending } = useSessionPaneHandleContinueStoppedRun({
    snapshotRef,
    sessionId,
    readOnly,
    composerHasContent,
    dispatchCommand,
    intl,
  });
  const { latestFailureNoticeShows } = useSessionPaneLatestFailureNoticeShows({ snapshot });
  const { continueAfterFailureAvailable } = resolveContinueAfterFailureAvailable({
    sessionId,
    readOnly,
    composerHasContent,
    snapshot,
  });
  const { turnFailureContinueAction } = useSessionPaneTurnFailureContinueAction({
    continueAfterFailureAvailable,
    continuePending,
    handleContinueStoppedRun,
  });
  const { handleResumeInterruptedTurn, handleDiscardInterruptedTurn } =
    useSessionPaneInterruptedTurnHandlers({ handleInterruptionCommand });
  const { handleRestoreInterruptedFiles } = useSessionPaneHandleRestoreInterruptedFiles({
    snapshotRef,
    sessionId,
    dispatchCommand,
    intl,
    setInterruptionCommandPending,
  });

  useTaskMemoryControl({
    workspacePath,
    workspaceIdentity,
    sessionId,
    enabled: snapshot?.config.taskMemory?.enabled,
    dispatchCommand,
  });

  const { requestCompact, keepForPrompt, requestRestart } = useExternalAgentCompactControl({
    workspacePath,
    workspaceIdentity,
    sessionId,
    agentTitle: snapshot?.config.externalAgent?.title,
    dispatchCompact: useCallback(
      (taskId: string) => dispatchCommand("compactExternalAgent", {}, taskId),
      [dispatchCommand],
    ),
    dispatchKeep: useCallback(
      (taskId: string, lastPromptAt: number) =>
        dispatchCommand("dismissExternalAgentCompaction", { lastPromptAt }, taskId),
      [dispatchCommand],
    ),
    dispatchRestart: useCallback(
      (taskId: string) => dispatchCommand("restartExternalAgent", {}, taskId),
      [dispatchCommand],
    ),
  });

  const { handleSetTaskRouting } = useSessionPaneHandleSetTaskRouting({
    dispatchCommand,
    intl,
    sessionId,
  });
  const { handleSetAdvisorModel } = useSessionPaneHandleSetAdvisorModel({
    dispatchCommand,
    intl,
    sessionId,
  });
  const { handleSetSubagentDelegation } = useSessionPaneHandleSetSubagentDelegation({
    dispatchCommand,
    intl,
    sessionId,
  });
  const { refreshAgentProfile } = useSessionPaneRefreshAgentProfile({
    dispatchCommand,
    sessionId,
  });
  useLiveAgentProfileRefresh({
    sessionId,
    profile: snapshot?.config.agentProfile,
    refresh: refreshAgentProfile,
  });

  return {
    stopRequested,
    handleStop,
    handleStopFromButton,
    handlePauseGoal,
    handleResumeGoal,
    interruptionCommandPending,
    handleContinueStoppedRun,
    continuePending,
    latestFailureNoticeShows,
    turnFailureContinueAction,
    handleResumeInterruptedTurn,
    handleDiscardInterruptedTurn,
    handleRestoreInterruptedFiles,
    requestCompact,
    keepForPrompt,
    requestRestart,
    handleSetTaskRouting,
    handleSetAdvisorModel,
    handleSetSubagentDelegation,
  };
}
