// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Dialogs, checkpoint/branch-diff navigation, and file-change/rewind handlers
// for SessionPane (row 3494).

import { useState, type RefObject } from "react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useTaskOutputsDialog } from "@/deliverables/useTaskOutputsDialog.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useServices } from "@/hooks/useServices.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { usePublishConversation } from "@/publishing/usePublishConversation.js";
import { useReadOnlyTaskShare } from "@/task-share/useReadOnlyTaskShare.js";
import type { BranchDiffTarget } from "@/v4/BranchDiffDialog.js";
import { useConversationExport } from "@/v4/ConversationExportDialog.js";
import { deleteBranchTask } from "@/v4/branchDelete.js";
import { branchMergeMarkdown } from "@/v4/branchDiffModel.js";
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useCheckpointTree } from "@/v4/useCheckpointTree.js";
import { useCopyPicker } from "@/v4/useCopyPicker.js";
import { useEditFromHere } from "@/v4/useEditFromHere.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useSessionPaneExportSettings } from "../useSessionPaneExportSettings.js";
import { useSessionPaneFileChangesHandlers } from "../useSessionPaneFileChangesHandlers.js";
import { useSessionPaneFileChangesRequestCache } from "../useSessionPaneFileChangesRequestCache.js";
import type { SessionPaneDispatchCommand } from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type PlatformShape = ReturnType<typeof useOptionalPlatform>;
type V4ConversationShape = ReturnType<typeof useV4Conversation>;

export interface SessionPaneDialogsInput {
  sessionId: string | null;
  sessionLeaseReady: boolean;
  lease: SessionLease | null;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  readOnly: boolean;
  selectionSideChat: boolean;
  temporarySession: boolean;
  platform: PlatformShape;
  baseServices: ServicesShape;
  fileChanges: V4ConversationShape["fileChanges"];
  fileRewindPreview: V4ConversationShape["fileRewindPreview"];
  onOpenCodeViewer: ((source: CodeViewerSource) => void) | undefined;
  onOpenBrowserUrl: ((url: string) => void) | undefined;
  onSessionCreated: ((sessionId: string) => void) | undefined;
  dispatchCommand: SessionPaneDispatchCommand;
}

export function useSessionPaneDialogs({
  sessionId,
  sessionLeaseReady,
  lease,
  snapshot,
  snapshotRef,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  workspaceKey,
  readOnly,
  selectionSideChat,
  temporarySession,
  platform,
  baseServices,
  fileChanges,
  fileRewindPreview,
  onOpenCodeViewer,
  onOpenBrowserUrl,
  onSessionCreated,
  dispatchCommand,
}: SessionPaneDialogsInput) {
  const { taskOutputService, fileService, publishingService, orvletAgentService } = baseServices;
  const { exportSettings } = useSessionPaneExportSettings({ snapshot });
  const readySessionId = sessionLeaseReady ? (sessionId ?? null) : null;

  const conversationExportDialog = useConversationExport({
    sessionId: readySessionId,
    store: lease?.store ?? null,
    title: snapshot?.meta.title ?? "",
    platform: platform ?? null,
    ...(exportSettings ? { settings: exportSettings } : {}),
    workspaceRoot: workspacePath,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const taskOutputsDialog = useTaskOutputsDialog({
    taskId: readySessionId,
    workspacePath,
    remoteSessionId,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    isRemote: Boolean(remoteSessionId) || isRemoteWorkspaceIdentity(workspaceIdentity ?? ""),
    service: taskOutputService,
    fileService,
    platform: platform ?? null,
    ...(onOpenCodeViewer ? { onOpenCodeViewer } : {}),
    ...(onOpenBrowserUrl ? { onOpenBrowserUrl } : {}),
  });
  const readOnlyShareDialog = useReadOnlyTaskShare({
    sessionId: sessionLeaseReady && !readOnly ? (sessionId ?? null) : null,
    title: snapshot?.meta.title ?? "",
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    platform: platform ?? null,
  });
  const publishConversationDialog = usePublishConversation({
    sessionId: readySessionId,
    store: lease?.store ?? null,
    title: snapshot?.meta.title ?? "",
    service: publishingService,
    platform: platform ?? null,
  });
  const copyPickerDialog = useCopyPicker({
    sessionId: readySessionId,
    store: lease?.store ?? null,
  });

  const { fileChangesRequestCache } = useSessionPaneFileChangesRequestCache({
    fileChanges,
    sessionId,
    snapshot,
  });
  const {
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
    handleRestoreCheckpoint,
  } = useSessionPaneFileChangesHandlers({
    sessionId,
    snapshotRef,
    fileChanges,
    fileRewindPreview,
    fileChangesRequestCache,
    lease,
    dispatchCommand,
  });

  const [branchDiffTarget, setBranchDiffTarget] = useState<BranchDiffTarget | null>(null);
  const editFromHereIsolatedWorktree = useWorktreeProjectStore((state) =>
    Boolean(state.infoByPath[workspacePath]),
  );
  const editFromHereDialog = useEditFromHere({
    sessionId: sessionLeaseReady && !selectionSideChat && !readOnly ? (sessionId ?? null) : null,
    workspaceKey,
    isolatedWorktree: editFromHereIsolatedWorktree,
    restore: handleRestoreCheckpoint,
  });
  const checkpointTreeDialog = useCheckpointTree({
    sessionId: readySessionId,
    restore: handleRestoreCheckpoint,
    ...(!readOnly && !temporarySession && !remoteSessionId && !workspaceIdentity?.trim()
      ? { retryWorkspace: { workspacePath } }
      : {}),
    title: snapshot?.meta.title ?? "",
    onOpenTask: (targetSessionId) => {
      if (targetSessionId && targetSessionId !== sessionId) onSessionCreated?.(targetSessionId);
    },
    onDeleteBranch: (branch) =>
      deleteBranchTask(
        branch,
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
        },
        baseServices,
        platform,
      ),
    onMergeBack: async (branch) => {
      if (!branch.parentSessionId) return;
      try {
        const read = (id: string) =>
          orvletAgentService.readSessionMessages({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            sessionId: id,
          });
        const [parent, fork] = await Promise.all([
          read(branch.parentSessionId),
          read(branch.sessionId),
        ]);
        const markdown = branchMergeMarkdown(branch, parent, fork);
        if (!markdown) {
          toast("This fork has no turns to merge back yet.");
          return;
        }
        toast(
          dispatchComposerAppend({ targetSessionId: branch.parentSessionId, workspaceKey, markdown })
            ? "Merged the fork's turns into the parent's message box. They go out with your next message."
            : "Open the parent task to merge this fork back.",
        );
      } catch (error) {
        toast(error instanceof Error ? error.message : "Could not read the fork result.", {
          variant: "warning",
        });
      }
    },
    onCompareBranch: (other) => {
      if (!sessionId) return;
      setBranchDiffTarget({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        left: { sessionId, title: snapshot?.meta.title || "This task" },
        right: { sessionId: other.sessionId, title: other.title || "Other branch" },
      });
    },
  });

  return {
    conversationExportDialog,
    taskOutputsDialog,
    readOnlyShareDialog,
    publishConversationDialog,
    copyPickerDialog,
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
    branchDiffTarget,
    setBranchDiffTarget,
    editFromHereDialog,
    checkpointTreeDialog,
  };
}
