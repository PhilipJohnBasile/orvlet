// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Side-tab openers, workflow run projections, text-selection / side-chat
// handlers, background-task opener, and device screen offers for SessionPane
// (row 3494).

import { useEffect } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useServices } from "@/hooks/useServices.js";
import { registerSelectionSideChatOpener } from "@/lib/selectionSideChatRuntime.js";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenSelectionSideChatRequest,
} from "@/lib/workspaceSidePane.js";
import { useDeviceScreenOffers } from "@/v4/useDeviceScreenOffers.js";
import { resolveBackgroundTasksRootSessionId } from "../backgroundTasksRootSessionId.js";
import { resolveCanOpenBackgroundTasks } from "../canOpenBackgroundTasks.js";
import { useSessionPaneBackgroundTasksOpener } from "../useSessionPaneBackgroundTasksOpener.js";
import { useSessionPaneNavigateToRow } from "../useSessionPaneNavigateToRow.js";
import { useSessionPaneSelectionHandlers } from "../useSessionPaneSelectionHandlers.js";
import { useSessionPaneSelectionSideConversation } from "../useSessionPaneSelectionSideConversation.js";
import { useSessionPaneSideTabOpeners } from "../useSessionPaneSideTabOpeners.js";
import { useSessionPaneWorkflowRunPanelOpener } from "../useSessionPaneWorkflowRunPanelOpener.js";
import { useSessionPaneWorkflowRunProjections } from "../useSessionPaneWorkflowRunProjections.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneModelSelectionView,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type PlatformShape = ReturnType<typeof useOptionalPlatform>;

export interface SessionPaneSideNavigationAndSelectionInput {
  sessionId: string | null;
  rootSessionId: string | undefined;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  locale: string;
  readOnly: boolean;
  selectionSideChat: boolean;
  focused: boolean;
  live: boolean;
  snapshot: ConversationSnapshot | null;
  activeSelectionSideChatSessionId: string | null;
  selectionSideChatKey: string | null;
  blockingInteractionId: string | null;
  selectionSideActionBlocked: boolean;
  modelSelectionView: SessionPaneModelSelectionView;
  platform: PlatformShape;
  orvletSessionService: ServicesShape["orvletSessionService"];
  onSessionCreated: ((sessionId: string) => void) | undefined;
  onOpenBackgroundBash: ((request: OpenBackgroundBashSideTabRequest) => void) | undefined;
  onOpenSubagentSession: ((request: OpenScopedSubagentSideTabRequest) => void) | undefined;
  onOpenSubagentDirectory: ((request: OpenScopedSubagentDirectorySideTabRequest) => void) | undefined;
  onOpenSelectionSideChat: ((request: OpenSelectionSideChatRequest) => void) | undefined;
  onOpenPlanDetail: ((request: OpenScopedPlanDetailSideTabRequest) => void) | undefined;
  onOpenWorkflowRun: ((request: OpenScopedWorkflowRunSideTabRequest) => void) | undefined;
  onOpenWorkflowArtifact: ((request: OpenScopedWorkflowArtifactSideTabRequest) => void) | undefined;
  onOpenWorkflowRunDirectory:
    | ((request: OpenScopedWorkflowRunDirectorySideTabRequest) => void)
    | undefined;
  onOpenWorkflowActorSession:
    | ((request: OpenScopedWorkflowActorSessionSideTabRequest) => void)
    | undefined;
  onOpenWorkflowWorkspace:
    | ((request: OpenScopedWorkflowWorkspaceSideTabRequest) => void)
    | undefined;
  dispatchCommand: SessionPaneDispatchCommand;
}

export function useSessionPaneSideNavigationAndSelection(
  input: SessionPaneSideNavigationAndSelectionInput,
) {
  const {
    sessionId,
    rootSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    readOnly,
    selectionSideChat,
    focused,
    snapshot,
    selectionSideChatKey,
    blockingInteractionId,
    selectionSideActionBlocked,
    onOpenSelectionSideChat,
  } = input;

  const { handleNavigateToRow } = useSessionPaneNavigateToRow({
    sessionId,
    onSessionCreated: input.onSessionCreated,
  });

  const sideTabOpeners = useSessionPaneSideTabOpeners({
    rootSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    onOpenSubagentSession: input.onOpenSubagentSession,
    onOpenSubagentDirectory: input.onOpenSubagentDirectory,
    onOpenPlanDetail: input.onOpenPlanDetail,
    onOpenWorkflowRun: input.onOpenWorkflowRun,
    onOpenWorkflowActorSession: input.onOpenWorkflowActorSession,
    onOpenWorkflowWorkspace: input.onOpenWorkflowWorkspace,
    onOpenWorkflowArtifact: input.onOpenWorkflowArtifact,
    onOpenWorkflowRunDirectory: input.onOpenWorkflowRunDirectory,
  });

  const workflowRunProjections = useSessionPaneWorkflowRunProjections({
    sessionId,
    readOnly,
    live: input.live,
    workflowRuns: snapshot?.workflowRuns?.runs,
    rowsWindow: snapshot?.rows.window,
  });

  const { handleOpenWorkflowRunFromPanel } = useSessionPaneWorkflowRunPanelOpener({
    sessionId,
    handleOpenWorkflowRun: sideTabOpeners.handleOpenWorkflowRun,
  });

  const selectionHandlers = useSessionPaneSelectionHandlers({
    sessionId,
    workspaceKey,
    workspacePath,
    locale: input.locale,
  });

  const {
    handleOpenSelectionSideConversation,
    handleOpenSelectionSideConversationWithPrompt,
  } = useSessionPaneSelectionSideConversation({
    sessionId,
    workspaceKey,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    activeSelectionSideChatSessionId: input.activeSelectionSideChatSessionId,
    selectionSideChatKey,
    modelSelectionView: input.modelSelectionView,
    onOpenSelectionSideChat,
    dispatchCommand: input.dispatchCommand,
    orvletSessionService: input.orvletSessionService,
  });

  useEffect(() => {
    if (
      !selectionSideChatKey ||
      !sessionId ||
      readOnly ||
      selectionSideChat ||
      !onOpenSelectionSideChat
    ) {
      return;
    }
    return registerSelectionSideChatOpener(
      selectionSideChatKey,
      (reference) => handleOpenSelectionSideConversation(reference, !reference),
      focused,
      Boolean(blockingInteractionId) || selectionSideActionBlocked,
    );
  }, [
    blockingInteractionId,
    selectionSideActionBlocked,
    focused,
    handleOpenSelectionSideConversation,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    selectionSideChatKey,
    sessionId,
  ]);

  const { backgroundTasksRootSessionId } = resolveBackgroundTasksRootSessionId({
    rootSessionId,
    sessionId,
  });
  const { handleOpenBackgroundTasks } = useSessionPaneBackgroundTasksOpener({
    backgroundTasksRootSessionId,
    remoteSessionId,
    workspaceIdentity,
    workspacePath,
  });
  const { canOpenBackgroundTasks } = resolveCanOpenBackgroundTasks({
    onOpenBackgroundBash: input.onOpenBackgroundBash,
    backgroundTasksRootSessionId,
  });
  useDeviceScreenOffers({
    rows: snapshot?.rows.window,
    enabled:
      canOpenBackgroundTasks &&
      !remoteSessionId &&
      !selectionSideChat &&
      Boolean(input.platform?.captureMobileDeviceScreen),
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    rootSessionId: backgroundTasksRootSessionId,
  });

  return {
    handleNavigateToRow,
    ...sideTabOpeners,
    ...workflowRunProjections,
    handleOpenWorkflowRunFromPanel,
    ...selectionHandlers,
    handleOpenSelectionSideConversation,
    handleOpenSelectionSideConversationWithPrompt,
    backgroundTasksRootSessionId,
    handleOpenBackgroundTasks,
    canOpenBackgroundTasks,
  };
}
