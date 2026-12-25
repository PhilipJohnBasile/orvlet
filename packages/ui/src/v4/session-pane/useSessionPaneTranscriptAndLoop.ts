// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Transcript view filtering, annotations, summarize-up-to, task loop chip &
// collaboration-mode switching for SessionPane (row 3494).

import {
  useEffect,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { useTaskAnnotations } from "@/hooks/useTaskAnnotations.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { addCycleTranscriptViewListener } from "@/lib/transcriptViewShortcut.js";
import { useChatReadingStore } from "@/store/chatReadingStore.js";
import { useTaskLoop, useTaskLoopService } from "@/task-loops/useTaskLoop.js";
import { useTaskLoopChipVisible } from "@/task-loops/TaskLoopStatus.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import {
  createTranscriptViewRowsFilter,
  nextTranscriptView,
  type TranscriptView,
} from "@/v4/transcriptViews.js";
import { resolvePaneChromeAtTopLeft } from "../paneChromeAtTopLeft.js";
import { resolveRowActionAvailability } from "../rowActionAvailability.js";
import { resolveSummarizeUpToProjections } from "../summarizeUpToProjections.js";
import { resolveTaskLoopActive } from "../taskLoopActive.js";
import { resolveTimelineSnapshot } from "../timelineSnapshot.js";
import { resolveTimelineWindowRows } from "../timelineWindowRows.js";
import { useSessionPaneAnnotationScope } from "../useSessionPaneAnnotationScope.js";
import { useSessionPaneHandleSwitchMode } from "../useSessionPaneHandleSwitchMode.js";
import { useSessionPaneSessionAnnotationsValue } from "../useSessionPaneSessionAnnotationsValue.js";
import { useSessionPaneSuggestionTurnByToolCallId } from "../useSessionPaneSuggestionTurnByToolCallId.js";
import { useSessionPaneSummarizeUpToValue } from "../useSessionPaneSummarizeUpToValue.js";
import { useSessionPaneTranscriptRows } from "../useSessionPaneTranscriptRows.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneDraftSwitchMode,
} from "./types.js";

export interface SessionPaneTranscriptAndLoopInput {
  sessionId: string | null;
  sessionLeaseReady: boolean;
  lease: SessionLease | null;
  snapshot: ConversationSnapshot | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  readOnly: boolean;
  selectionSideChat: boolean;
  annotationTaskId: string | null;
  transcriptView: TranscriptView;
  setTranscriptView: (view: TranscriptView) => void;
  workspaceBadge: PaneWorkspaceBadge | undefined;
  onClosePane: (() => void) | undefined;
  draftConfigRef: RefObject<SessionPaneDraftConfig>;
  handleDraftSwitchMode: SessionPaneDraftSwitchMode;
  applyComposerModeRef: MutableRefObject<(() => Promise<void>) | null>;
  dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
  dispatchCommand: SessionPaneDispatchCommand;
  intl: IntlInstance;
}

export function useSessionPaneTranscriptAndLoop({
  sessionId,
  sessionLeaseReady,
  lease,
  snapshot,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  readOnly,
  selectionSideChat,
  annotationTaskId,
  transcriptView,
  setTranscriptView,
  workspaceBadge,
  onClosePane,
  draftConfigRef,
  handleDraftSwitchMode,
  applyComposerModeRef,
  dispatchConfigCas,
  dispatchCommand,
  intl,
}: SessionPaneTranscriptAndLoopInput) {
  const { retryActionsEnabled, forkActionsEnabled, editActionsEnabled, isDraft } =
    resolveRowActionAvailability({ readOnly, selectionSideChat, sessionId });
  const { timelineSnapshot } = resolveTimelineSnapshot({
    isDraft,
    lease,
    sessionLeaseReady,
    snapshot,
    sessionId,
  });
  const { annotationScope } = useSessionPaneAnnotationScope({
    annotationTaskId,
    workspaceIdentity,
    workspacePath,
  });
  const taskAnnotations = useTaskAnnotations(annotationScope);
  const { timelineWindowRows } = resolveTimelineWindowRows({ timelineSnapshot });
  const { suggestionTurnByToolCallId } = useSessionPaneSuggestionTurnByToolCallId({
    timelineWindowRows,
  });
  const hideToolCalls = useChatReadingStore((store) => store.reading.hideToolCalls === true);
  const [filterTranscriptViewRows] = useState(createTranscriptViewRowsFilter);
  const { transcriptRows } = useSessionPaneTranscriptRows({
    filterTranscriptViewRows,
    hideToolCalls,
    timelineWindowRows,
    transcriptView,
  });

  // specs/task-loops.md: the task's loop is shown in the header with Stop and the next run time.
  const taskLoopService = useTaskLoopService({
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    remoteSessionId: remoteSessionId ?? null,
  });
  const taskLoop = useTaskLoop(taskLoopService, sessionId, { announce: true });
  const taskLoopChipVisible = useTaskLoopChipVisible(taskLoop) && Boolean(taskLoopService);
  const { taskLoopActive } = resolveTaskLoopActive({ taskLoop });

  applyComposerModeRef.current = async () => {
    if (!sessionId) return;
    const draft = draftConfigRef.current;
    const mode = draft.planEnabled
      ? "plan"
      : draft.mode === "edit" || draft.mode === "yolo"
        ? draft.mode
        : "build";
    const ack = await dispatchConfigCas(
      "switchCollaborationMode",
      { mode },
      { targetSessionId: sessionId },
    );
    if (ack && ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
      throw new Error(ack.reasonCode ?? ack.status);
    }
  };

  const { handleSwitchMode } = useSessionPaneHandleSwitchMode({
    taskLoopActive,
    draftConfigRef,
    handleDraftSwitchMode,
    dispatchConfigCas,
    sessionId,
  });

  const { paneChromeAtTopLeft } = resolvePaneChromeAtTopLeft({
    workspaceBadge,
    onClosePane,
    snapshot,
    taskLoopChipVisible,
  });
  const { summarizeUpToRunning, firstLoadedUserRowId } = resolveSummarizeUpToProjections({
    snapshot,
  });
  const { summarizeUpToValue } = useSessionPaneSummarizeUpToValue({
    sessionId,
    readOnly,
    summarizeUpToRunning,
    firstLoadedUserRowId,
    dispatchCommand,
    intl,
  });
  const { sessionAnnotationsValue } = useSessionPaneSessionAnnotationsValue({
    annotationScope,
    remoteSessionId,
    taskAnnotations,
    suggestionTurnByToolCallId,
    transcriptView,
    setTranscriptView,
    paneChromeAtTopLeft,
  });

  // ⇧⌘D cycles this task's transcript view (specs/transcript-views.md).
  useEffect(() => {
    if (!annotationTaskId) return;
    return addCycleTranscriptViewListener(annotationTaskId, () =>
      setTranscriptView(nextTranscriptView(transcriptView)),
    );
  }, [annotationTaskId, setTranscriptView, transcriptView]);

  return {
    retryActionsEnabled,
    forkActionsEnabled,
    editActionsEnabled,
    isDraft,
    timelineSnapshot,
    timelineWindowRows,
    transcriptRows,
    taskLoopService,
    taskLoop,
    taskLoopChipVisible,
    handleSwitchMode,
    summarizeUpToValue,
    sessionAnnotationsValue,
  };
}
