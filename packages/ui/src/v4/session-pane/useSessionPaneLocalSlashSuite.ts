// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Local composer slash command suite (core, presets, templates, recap, color,
// name, council) for SessionPane (row 3494).

import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { GitChangeSourceId } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useServices } from "@/hooks/useServices.js";
import { usePromptPresetCommands } from "@/prompt-presets/usePromptPresetCommands.js";
import { usePromptTemplateCommands } from "@/prompt-templates/usePromptTemplateCommands.js";
import { useSessionRecap } from "@/session-recap/useSessionRecap.js";
import { useTaskColorCommand } from "@/sidebar-tasks/useTaskColorCommand.js";
import { useTaskNameCommand } from "@/sidebar-tasks/useTaskNameCommand.js";
import { resolveAlignTranscriptFile } from "../alignTranscriptFile.js";
import { resolveCouncilSlashCommandAvailable } from "../councilSlashCommandAvailable.js";
import { useCoreSlashCommands } from "../useCoreSlashCommands.js";
import { useSessionPaneAlignTranscript } from "../useSessionPaneAlignTranscript.js";
import { useSessionPaneComposerInsertApplied } from "../useSessionPaneComposerInsertApplied.js";
import { useSessionPaneCouncilSlashCommand } from "../useSessionPaneCouncilSlashCommand.js";
import { useSessionPaneLocalComposerCommands } from "../useSessionPaneLocalComposerCommands.js";
import { useSessionPaneOpenContext } from "../useSessionPaneOpenContext.js";
import { useSessionPanePresetComposerText } from "../useSessionPanePresetComposerText.js";

type ServicesShape = ReturnType<typeof useServices>;
type PlatformShape = ReturnType<typeof useOptionalPlatform>;

export interface SessionPaneLocalSlashSuiteInput {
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
  composerDraftText: string;
  contextPinCount: number;
  cliSlashCommandNames: ReadonlySet<string>;
  platform: PlatformShape;
  orvletTaskService: ServicesShape["orvletTaskService"];
  openSettingsTab: ((section?: string) => void) | undefined;
  onOpenGitReview: ((sourceId?: GitChangeSourceId) => void) | undefined;
  handleExternalTextInsertApplied: (requestId: number) => void;
  setContextDialogOpen: Dispatch<SetStateAction<boolean>>;
}

export function useSessionPaneLocalSlashSuite(input: SessionPaneLocalSlashSuiteInput) {
  const {
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    cliSlashCommandNames,
    temporarySession,
    snapshot,
  } = input;

  const { openContext } = useSessionPaneOpenContext({
    setContextDialogOpen: input.setContextDialogOpen,
  });
  const { alignTranscriptFile } = resolveAlignTranscriptFile({ platform: input.platform });
  const { alignTranscript } = useSessionPaneAlignTranscript({
    alignTranscriptFile,
    remoteSessionId,
  });
  const coreSlashCommands = useCoreSlashCommands({
    cliSlashCommandNames,
    workspacePath,
    workspaceIdentity,
    sessionId,
    openContext,
    openGitReview: input.onOpenGitReview,
    ...(alignTranscript ? { alignTranscript } : {}),
  });

  const presetInsertIdRef = useRef(0);
  const [presetInsertRequest, setPresetInsertRequest] = useState<{
    requestId: number;
    text: string;
  } | null>(null);
  const { setComposerTextFromPreset } = useSessionPanePresetComposerText({
    presetInsertIdRef,
    setPresetInsertRequest,
  });
  const presetCommands = usePromptPresetCommands({
    cliSlashCommandNames,
    externalCommands:
      snapshot?.sessionId === sessionId ? snapshot?.config.externalAgent?.commands : undefined,
    draftText: input.composerDraftText,
    setComposerText: setComposerTextFromPreset,
  });
  const promptTemplateCommands = usePromptTemplateCommands({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    cliSlashCommandNames,
    openSettingsTab: input.openSettingsTab,
  });
  const { handleComposerInsertApplied } = useSessionPaneComposerInsertApplied({
    setPresetInsertRequest,
    handleExternalTextInsertApplied: input.handleExternalTextInsertApplied,
  });

  const persistentTaskId = sessionId && !temporarySession ? sessionId : null;
  const sessionRecap = useSessionRecap({
    workspaceKey,
    taskId: persistentTaskId,
    active: input.focused,
    snapshot,
    cliSlashCommandNames,
  });
  const taskColorCommand = useTaskColorCommand({
    taskId: persistentTaskId,
    workspacePath,
    workspaceIdentity,
    cliSlashCommandNames,
  });
  const taskNameCommand = useTaskNameCommand({
    taskId: persistentTaskId,
    workspacePath,
    workspaceIdentity,
    cliSlashCommandNames,
    renameTask: (args) => input.orvletTaskService.renameTask(args),
  });
  const { councilSlashCommandAvailable } = resolveCouncilSlashCommandAvailable({
    isDesktop: input.isDesktop,
    readOnly: input.readOnly,
    selectionSideChat: input.selectionSideChat,
    cliSlashCommandNames,
  });
  const { readCouncilSlashCommand, handleCouncilSlashCommand } = useSessionPaneCouncilSlashCommand({
    councilSlashCommandAvailable,
    contextPinCount: input.contextPinCount,
    remoteSessionId,
    sessionId,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
    snapshotRef: input.snapshotRef,
  });
  const { isLocalComposerCommand, handleLocalComposerCommand } =
    useSessionPaneLocalComposerCommands({
      coreSlashCommands,
      presetCommands,
      readCouncilSlashCommand,
      handleCouncilSlashCommand,
      sessionRecap,
      taskColorCommand,
      taskNameCommand,
    });

  return {
    coreSlashCommands,
    presetInsertRequest,
    presetCommands,
    promptTemplateCommands,
    handleComposerInsertApplied,
    sessionRecap,
    taskColorCommand,
    taskNameCommand,
    councilSlashCommandAvailable,
    handleCouncilSlashCommand,
    isLocalComposerCommand,
    handleLocalComposerCommand,
  };
}
