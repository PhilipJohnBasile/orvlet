// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Slash-command catalog, local composer command handlers, slash-opened dialog
// flags, and external-agent switching coordination for SessionPane (row 3494).

import { useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { GitChangeSourceId } from "@orvlet/shared";
import type { SessionAi } from "@orvlet/shared/ai-participants";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { useCollabCommand } from "@/collab/CollabSessionBar.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useServices } from "@/hooks/useServices.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { OpenSelectionSideChatRequest } from "@/lib/workspaceSidePane.js";
import { usePluginPanelCommands } from "@/plugin-surfaces/usePluginPanelCommands.js";
import { useLearnCommand } from "@/project-authoring/useLearnCommand.js";
import { useReviewSlashCommands } from "@/review/useReviewSlashCommands.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import type { DraftExternalAgentChoice } from "@/store/draftExternalAgentStore.js";
import { useTaskCostRefreshStore } from "@/task-cost/taskCostRefreshStore.js";
import { useTaskLoopCommands } from "@/task-loops/useTaskLoopCommands.js";
import { usePhoneControlCommand } from "../usePhoneControlCommand.js";
import { useSessionContinuationCommands } from "../useSessionContinuationCommands.js";
import { resolveResumeSlashCommandAvailable } from "../resumeSlashCommandAvailable.js";
import { resolveSessionHasActiveWork } from "../sessionHasActiveWork.js";
import { resolveSessionUsageCumulative } from "../sessionUsageCumulative.js";
import { resolveSlashCommandAvailability } from "../slashCommandAvailability.js";
import { resolveVoiceSlashCommandAvailable } from "../voiceSlashCommandAvailable.js";
import { useSessionPaneApplyComposerModeForLoop } from "../useSessionPaneApplyComposerModeForLoop.js";
import { useSessionPaneAvailableSelectionSideSlashCommandNames } from "../useSessionPaneAvailableSelectionSideSlashCommandNames.js";
import { useSessionPaneCliSlashCommandNames } from "../useSessionPaneCliSlashCommandNames.js";
import { useSessionPaneCollabInput } from "../useSessionPaneCollabInput.js";
import { useSessionPaneManageSlashCommands } from "../useSessionPaneManageSlashCommands.js";
import {
  useSessionPaneSideAppSlashCommands,
  type SessionPaneSideAppSlashCommandsInput,
} from "../useSessionPaneSideAppSlashCommands.js";
import { useSessionPaneSlashDialogOpeners } from "../useSessionPaneSlashDialogOpeners.js";
import { buildAppSlashCommands } from "./buildAppSlashCommands.js";
import { useSessionPaneExternalAgents } from "./useSessionPaneExternalAgents.js";
import { useSessionPaneLocalSlashSuite } from "./useSessionPaneLocalSlashSuite.js";
import type { SessionPaneDispatchCommand } from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type PlatformShape = ReturnType<typeof useOptionalPlatform>;

export interface SessionPaneSlashAndAgentCommandsInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  isDesktop: boolean | undefined;
  readOnly: boolean;
  selectionSideChat: boolean;
  focused: boolean;
  temporarySession: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  sessionAi: SessionAi;
  draftExternalAgentChoice: DraftExternalAgentChoice | undefined;
  composerDraftText: string;
  contextPinCount: number;
  intl: IntlInstance;
  platform: PlatformShape;
  orvletTaskService: ServicesShape["orvletTaskService"];
  openSettingsTab: ((section?: string) => void) | undefined;
  requestOnboardingDialog: () => void;
  onOpenGitReview: ((sourceId?: GitChangeSourceId) => void) | undefined;
  onOpenSelectionSideChat: ((request: OpenSelectionSideChatRequest) => void) | undefined;
  handleOpenSelectionSideConversation: SessionPaneSideAppSlashCommandsInput["handleOpenSelectionSideConversation"];
  handleExternalTextInsertApplied: (requestId: number) => void;
  dispatchCommand: SessionPaneDispatchCommand;
  sendCompressionCommandRef: MutableRefObject<(command: "/compact" | "/clear") => void>;
}

export function useSessionPaneSlashAndAgentCommands(
  input: SessionPaneSlashAndAgentCommandsInput,
) {
  const {
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    readOnly,
    selectionSideChat,
    temporarySession,
    snapshot,
    intl,
    platform,
    openSettingsTab,
    requestOnboardingDialog,
    sendCompressionCommandRef,
  } = input;

  const slashCommands = useSlashCommands(workspacePath, workspaceIdentity);
  const { cliSlashCommandNames } = useSessionPaneCliSlashCommandNames({ slashCommands });
  const { availableSelectionSideSlashCommandNames } =
    useSessionPaneAvailableSelectionSideSlashCommandNames({ cliSlashCommandNames });
  const { sideAppSlashCommands } = useSessionPaneSideAppSlashCommands({
    sessionId,
    onOpenSelectionSideChat: input.onOpenSelectionSideChat,
    selectionSideChat,
    readOnly,
    handleOpenSelectionSideConversation: input.handleOpenSelectionSideConversation,
    intl,
    cliSlashCommandNames,
  });

  const [costDialogOpen, setCostDialogOpen] = useState(false);
  const [sessionInfoDialogOpen, setSessionInfoDialogOpen] = useState(false);
  const [resumeDialogOpen, setResumeDialogOpen] = useState(false);
  const [contextDialogOpen, setContextDialogOpen] = useState(false);
  const [doctorDialogOpen, setDoctorDialogOpen] = useState(false);

  const { sessionUsageCumulative } = resolveSessionUsageCumulative({ snapshot });
  const { sessionHasActiveWork } = resolveSessionHasActiveWork({ snapshot });
  useEffect(() => {
    if (sessionId && sessionUsageCumulative) useTaskCostRefreshStore.getState().bump(sessionId);
  }, [sessionId, sessionUsageCumulative, sessionHasActiveWork]);

  const { costSlashCommandAvailable, sessionInfoSlashCommandAvailable } =
    resolveSlashCommandAvailability({ sessionId, cliSlashCommandNames });
  const { resumeSlashCommandAvailable } = resolveResumeSlashCommandAvailable({
    cliSlashCommandNames,
  });

  const localSuite = useSessionPaneLocalSlashSuite({
    ...input,
    cliSlashCommandNames,
    setContextDialogOpen,
  });

  const { openLastModelRequest, openProviderRateLimits } = useSessionPaneSlashDialogOpeners({
    sessionId,
    intl,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  });
  const sharedCommandScope = {
    sessionId,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    remoteSessionId,
    cliSlashCommandNames,
    temporary: temporarySession,
    activeWork: sessionHasActiveWork,
  };
  const continuationCommands = useSessionContinuationCommands(sharedCommandScope);
  const { gitService: handoffGitService, fileService: handoffFileService } = useWorkspaceServices(
    workspacePath,
    remoteSessionId,
    workspaceIdentity,
  );
  const applyComposerModeRef = useRef<(() => Promise<void>) | null>(null);
  const { applyComposerModeForLoop } = useSessionPaneApplyComposerModeForLoop({
    applyComposerModeRef,
  });
  const taskLoopCommands = useTaskLoopCommands({
    ...sharedCommandScope,
    applyComposerMode: applyComposerModeForLoop,
  });
  const learnCommand = useLearnCommand(sharedCommandScope);
  const phoneControlCommand = usePhoneControlCommand(sharedCommandScope);
  const { collabInput } = useSessionPaneCollabInput({
    sessionId,
    snapshot,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    temporarySession,
    cliSlashCommandNames,
  });
  const collabCommands = useCollabCommand(collabInput);
  const reviewSlashCommands = useReviewSlashCommands({
    sessionId,
    cliSlashCommandNames,
    workspaceKey,
  });
  const pluginPanelCommands = usePluginPanelCommands({ sessionId, cliSlashCommandNames });
  const externalAgents = useSessionPaneExternalAgents({
    sessionId,
    workspacePath,
    workspaceIdentity,
    snapshot,
    sessionAi: input.sessionAi,
    draftExternalAgentChoice: input.draftExternalAgentChoice,
    cliSlashCommandNames,
    dispatchCommand: input.dispatchCommand,
  });

  const voiceToggleRef = useRef<() => void>(() => undefined);
  const { voiceSlashCommandAvailable } = resolveVoiceSlashCommandAvailable({
    sessionId,
    platform,
    readOnly,
    cliSlashCommandNames,
  });
  const { manageSlashCommands } = useSessionPaneManageSlashCommands({
    cliSlashCommandNames,
    openSettingsTab,
  });

  const appSlashCommands = useMemo<AppSlashCommand[] | undefined>(
    () =>
      buildAppSlashCommands({
        sessionId,
        intl,
        cliSlashCommandNames,
        manageSlashCommands,
        sideAppSlashCommands,
        continuationAppCommands: continuationCommands.appCommands,
        taskLoopAppCommands: taskLoopCommands.appCommands,
        learnAppCommands: learnCommand.appCommands,
        phoneControlAppCommands: phoneControlCommand.appCommands,
        collabCommands,
        reviewSlashAppCommands: reviewSlashCommands.appCommands,
        agentSwitchAppCommands: externalAgents.agentSwitchCommands.appCommands,
        pluginPanelAppCommands: pluginPanelCommands.appCommands,
        coreSlashAppCommands: localSuite.coreSlashCommands.appCommands,
        presetAppCommands: localSuite.presetCommands.appCommands,
        promptTemplateAppCommands: localSuite.promptTemplateCommands.appCommands,
        sessionRecapAppCommands: localSuite.sessionRecap.appCommands,
        taskColorAppCommands: localSuite.taskColorCommand.appCommands,
        taskNameAppCommands: localSuite.taskNameCommand.appCommands,
        councilSlashCommandAvailable: localSuite.councilSlashCommandAvailable,
        voiceSlashCommandAvailable,
        costSlashCommandAvailable,
        sessionInfoSlashCommandAvailable,
        resumeSlashCommandAvailable,
        voiceToggleRef,
        sendCompressionCommandRef,
        requestOnboardingDialog,
        setContextDialogOpen,
        setDoctorDialogOpen,
        setCostDialogOpen,
        setSessionInfoDialogOpen,
        setResumeDialogOpen,
        openLastModelRequest,
        openProviderRateLimits,
      }),
    [
      cliSlashCommandNames,
      localSuite.coreSlashCommands.appCommands,
      localSuite.presetCommands.appCommands,
      localSuite.promptTemplateCommands.appCommands,
      localSuite.sessionRecap.appCommands,
      localSuite.taskColorCommand.appCommands,
      localSuite.taskNameCommand.appCommands,
      localSuite.councilSlashCommandAvailable,
      collabCommands,
      continuationCommands.appCommands,
      costSlashCommandAvailable,
      sessionInfoSlashCommandAvailable,
      resumeSlashCommandAvailable,
      intl,
      learnCommand.appCommands,
      phoneControlCommand.appCommands,
      openLastModelRequest,
      openProviderRateLimits,
      requestOnboardingDialog,
      reviewSlashCommands.appCommands,
      externalAgents.agentSwitchCommands.appCommands,
      manageSlashCommands,
      pluginPanelCommands.appCommands,
      sendCompressionCommandRef,
      sessionId,
      sideAppSlashCommands,
      taskLoopCommands.appCommands,
      voiceSlashCommandAvailable,
    ],
  );

  return {
    cliSlashCommandNames,
    availableSelectionSideSlashCommandNames,
    sideAppSlashCommands,
    costDialogOpen,
    setCostDialogOpen,
    sessionInfoDialogOpen,
    setSessionInfoDialogOpen,
    resumeDialogOpen,
    setResumeDialogOpen,
    contextDialogOpen,
    setContextDialogOpen,
    doctorDialogOpen,
    setDoctorDialogOpen,
    costSlashCommandAvailable,
    sessionInfoSlashCommandAvailable,
    resumeSlashCommandAvailable,
    openLastModelRequest,
    openProviderRateLimits,
    continuationCommands,
    handoffGitService,
    handoffFileService,
    applyComposerModeRef,
    taskLoopCommands,
    learnCommand,
    phoneControlCommand,
    collabInput,
    collabCommands,
    reviewSlashCommands,
    pluginPanelCommands,
    voiceToggleRef,
    appSlashCommands,
    ...localSuite,
    ...externalAgents,
  };
}
