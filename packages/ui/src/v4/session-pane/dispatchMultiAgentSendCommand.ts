// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pre-send multi-agent slash command interception (/moa, /boost, /review)
// for SessionPane (row 3494).

import { resolveWorktreePreferences } from "@orvlet/shared";
import { parseMoaSlashCommand } from "@orvlet/shared/mixture-of-agents";
import { toast } from "@/components/ui/toast.js";
import { requestEvidence } from "@/attempts/evidenceRequests.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import {
  moaModelRefs,
  parseBoostSlashCommand,
  parseReviewSlashCommand,
} from "@/v4/multiAgentSlashCommands.js";
import { deliverReviewCommand } from "@/v4/reviewDelivery.js";
import type { useServices } from "@/hooks/useServices.js";
import type { useSettings } from "@/hooks/useSettingService.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneModelSelectionView,
  SessionPaneSendSubmission,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type SharedSettingsShape = ReturnType<typeof useSettings>["settings"];

export interface DispatchMultiAgentSendCommandInput {
  text: string;
  hasAttachments: boolean;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  cliSlashCommandNames: ReadonlySet<string>;
  modelSelectionView: SessionPaneModelSelectionView;
  sharedSettings: SharedSettingsShape;
  gitService: ServicesShape["gitService"];
  submission: SessionPaneSendSubmission | null;
  dispatchCommand: SessionPaneDispatchCommand;
}

export async function dispatchMultiAgentSendCommand(
  input: DispatchMultiAgentSendCommandInput,
): Promise<"sent" | "blocked" | null> {
  const {
    text,
    hasAttachments,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    cliSlashCommandNames,
    modelSelectionView,
    sharedSettings,
    gitService,
    submission,
    dispatchCommand,
  } = input;

  // `/moa <prompt>` (specs/mixture-of-agents.md): a local dialog; nothing is sent to the task.
  const moaCommand = cliSlashCommandNames.has("moa")
    ? null
    : parseMoaSlashCommand(text, moaModelRefs(modelSelectionView));
  if (moaCommand) {
    if (hasAttachments) {
      toast("/moa does not take attachments.");
      return "blocked";
    }
    if (!moaCommand.ok) {
      toast(moaCommand.message);
      return "blocked";
    }
    const opened = requestEvidence({
      kind: "mixture-of-agents",
      target: {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      },
      prompt: moaCommand.prompt,
      ...(moaCommand.proposers ? { proposers: moaCommand.proposers } : {}),
      ...(moaCommand.aggregator ? { aggregator: moaCommand.aggregator } : {}),
      ...(submission?.modelSelection
        ? {
            currentModel: {
              providerId: submission.modelSelection.providerId,
              modelId: submission.modelSelection.modelId,
            },
          }
        : {}),
    });
    if (!opened) toast("Mixture of agents is not available in this window.");
    return opened ? "sent" : "blocked";
  }

  // `/boost <task>` and `/review [target]` (specs/multi-agent-commands.md): local dialogs; nothing
  // is sent to the model. A CLI or custom command of the same name wins.
  const boostCommand = cliSlashCommandNames.has("boost") ? null : parseBoostSlashCommand(text);
  const reviewCommand = cliSlashCommandNames.has("review")
    ? null
    : parseReviewSlashCommand(text, moaModelRefs(modelSelectionView));
  if (!boostCommand && !reviewCommand) {
    return null;
  }

  const name = boostCommand ? "/boost" : "/review";
  if (hasAttachments) {
    toast(`${name} does not take attachments.`);
    return "blocked";
  }
  const evidenceTarget = {
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
  if (boostCommand) {
    if (!boostCommand.ok) {
      toast(boostCommand.message);
      return "blocked";
    }
    if (
      !isLocalAuthoringTarget({
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        remoteSessionId: remoteSessionId ?? null,
      })
    ) {
      toast("Boost needs a local Git project.");
      return "blocked";
    }
    const opened = requestEvidence({
      kind: "run-attempts",
      target: evidenceTarget,
      prompt: boostCommand.task,
      boost: { attempts: boostCommand.attempts },
    });
    if (!opened) toast("Boost is not available in this window.");
    return opened ? "sent" : "blocked";
  }
  if (reviewCommand && !reviewCommand.ok) {
    toast(reviewCommand.message);
    return "blocked";
  }
  // Review delivery (specs/multi-agent-commands.md): the dialog, a turn here, or its own task.
  // `--parallel` and `--models` always use the dialog, which runs the parallel reviewers.
  const reviewPreferences = resolveWorktreePreferences(sharedSettings?.gitWorkflow);
  const reviewModel = reviewPreferences.reviewModel;
  if (
    reviewCommand?.ok &&
    !reviewCommand.reviewers &&
    reviewPreferences.reviewDelivery !== "dialog"
  ) {
    const delivered = await deliverReviewCommand({
      delivery: reviewPreferences.reviewDelivery,
      revision: reviewCommand.target,
      reviewModel,
      sessionId,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      workspaceKey,
      gitService,
      dispatchCommand: (type, payload, target) => dispatchCommand(type, payload, target),
      submission,
    });
    if (!delivered.ok) {
      toast(delivered.message);
      return "blocked";
    }
    if (delivered.delivery === "detached") {
      requestOpenTaskForApproval({
        taskId: delivered.taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
      toast("Started a separate review task.");
    }
    return "sent";
  }
  const opened = requestEvidence({
    kind: "review-revision",
    target: evidenceTarget,
    revision: reviewCommand?.ok ? reviewCommand.target : "",
    ...(reviewCommand?.ok && reviewCommand.reviewers
      ? { reviewers: reviewCommand.reviewers }
      : reviewModel
        ? { reviewModel }
        : {}),
    ...(sessionId ? { taskId: sessionId } : {}),
  });
  if (!opened) toast("Review is not available in this window.");
  return opened ? "sent" : "blocked";
}
