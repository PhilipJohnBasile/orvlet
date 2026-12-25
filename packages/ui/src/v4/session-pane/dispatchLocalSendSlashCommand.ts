// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pre-send local slash-command interception for SessionPane (row 3494).
// Handles local/app slash commands, /withhold, multi-agent commands, /plan
// shortcuts, /design mode setup, and design-implementation scope validation
// before draft model readiness or session send admission.

import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import {
  DesignImplementationScopeError,
  matchesDesignImplementationScope,
} from "@orvlet/shared/design-canvas";
import { parseGoalBudgetFlags } from "@orvlet/shared/model-cost";
import { toast } from "@/components/ui/toast.js";
import { DESIGN_CANVAS_TAB_TITLE } from "@/review/useReviewSlashCommands.js";
import { buildDesignModeBrief, parseDesignModeCommand } from "@/design-canvas/designMode.js";
import { projectRelativePath } from "@/design-canvas/designCanvasModel.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import type { useServices } from "@/hooks/useServices.js";
import type { useSettings } from "@/hooks/useSettingService.js";
import type { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import type { V4VisibleSlashCommand } from "@/v4/slashCommands.js";
import { parseV4VisibleSlashCommand } from "@/v4/slashCommands.js";
import {
  clearTurnToolWithholding,
  parseWithholdCommand,
  setTurnToolWithholding,
} from "@/v4/composer/turnToolWithholdingStore.js";
import { dispatchMultiAgentSendCommand } from "./dispatchMultiAgentSendCommand.js";
import type {
  SessionPaneAttachmentAwareSlashCommandHandler,
  SessionPaneDispatchCommand,
  SessionPaneDraftSwitchMode,
  SessionPaneModelSelectionView,
  SessionPaneSendSubmission,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type SharedSettingsShape = ReturnType<typeof useSettings>["settings"];
type ArtifactOpenerShape = ReturnType<typeof useArtifactOpener>;

export interface DispatchLocalSendSlashCommandInput {
  text: string;
  options: ConversationComposerSendOptions | undefined;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  intl: IntlInstance;
  cliSlashCommandNames: ReadonlySet<string>;
  costSlashCommandAvailable: boolean;
  resumeSlashCommandAvailable: boolean;
  sessionInfoSlashCommandAvailable: boolean;
  modelSelectionView: SessionPaneModelSelectionView;
  sharedSettings: SharedSettingsShape;
  gitService: ServicesShape["gitService"];
  artifactService: ServicesShape["artifactService"];
  designOpener: ArtifactOpenerShape;
  voiceToggleRef: MutableRefObject<() => void>;
  coreSlashCommands: { handleCommandText: (text: string) => unknown };
  continuationCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  taskLoopCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  learnCommand: SessionPaneAttachmentAwareSlashCommandHandler;
  phoneControlCommand: SessionPaneAttachmentAwareSlashCommandHandler;
  reviewSlashCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  agentSwitchCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  pluginPanelCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  collabCommands: readonly AppSlashCommand[];
  setContextDialogOpen: Dispatch<SetStateAction<boolean>>;
  setDoctorDialogOpen: Dispatch<SetStateAction<boolean>>;
  setCostDialogOpen: Dispatch<SetStateAction<boolean>>;
  setResumeDialogOpen: Dispatch<SetStateAction<boolean>>;
  setSessionInfoDialogOpen: Dispatch<SetStateAction<boolean>>;
  openLastModelRequest: () => void;
  openProviderRateLimits: () => void;
  handleDraftSwitchMode: SessionPaneDraftSwitchMode;
  dispatchCommand: SessionPaneDispatchCommand;
}

export type LocalSendSlashCommandOutcome =
  | { handled: true; result: "sent" | "blocked" }
  | {
      handled: false;
      submission: SessionPaneSendSubmission | null;
      slashCommand: V4VisibleSlashCommand | null;
      readyAttachments: NonNullable<ConversationComposerSendOptions["attachments"]>;
      contextAttachmentCount: number;
      designModeText: string | null;
    };

export async function dispatchLocalSendSlashCommand(
  input: DispatchLocalSendSlashCommandInput,
): Promise<LocalSendSlashCommandOutcome> {
  const { text, options, sessionId, workspacePath, workspaceIdentity, remoteSessionId, workspaceKey } =
    input;

  // Freeze before entering the barrier; do not reread Composer or Session while awaiting configuration or attachments.
  if (input.coreSlashCommands.handleCommandText(text)) {
    return { handled: true, result: "blocked" };
  }

  let submission: SessionPaneSendSubmission | null = options?.submission
    ? {
        ...options.submission,
        ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      }
    : null;
  const selectedDesign = options?.selectedDesign;
  if (
    selectedDesign &&
    (!sessionId ||
      !matchesDesignImplementationScope(selectedDesign, {
        taskId: sessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      }))
  ) {
    throw new DesignImplementationScopeError();
  }

  const readyAttachments = options?.attachments ?? [];
  const contextAttachmentCount = options?.contextAttachmentCount ?? 0;
  const hasAttachments = readyAttachments.length > 0 || contextAttachmentCount > 0;
  let slashCommand = parseV4VisibleSlashCommand(text, readyAttachments, {
    contextAttachmentCount,
  });
  // Council is handled on the local composer path, including desktop and catalog gating.
  if (slashCommand?.kind === "council") slashCommand = null;

  if (slashCommand?.kind === "context") {
    input.setContextDialogOpen(true);
    return { handled: true, result: "sent" };
  }
  if (slashCommand?.kind === "doctor") {
    input.setDoctorDialogOpen(true);
    return { handled: true, result: "sent" };
  }
  if (slashCommand?.kind === "request") {
    input.openLastModelRequest();
    return { handled: true, result: "sent" };
  }

  // `/withhold Read, Grep*` (row 2519, specs/turn-tool-withholding.md): removes the named tools
  // from the next message only. Nothing is sent to the model.
  const withholdCommand =
    input.cliSlashCommandNames.has("withhold") || hasAttachments
      ? null
      : parseWithholdCommand(text);
  if (withholdCommand) {
    if ("error" in withholdCommand) {
      toast(withholdCommand.error);
      return { handled: true, result: "blocked" };
    }
    if (withholdCommand.tools.length === 0) clearTurnToolWithholding(workspaceKey);
    else setTurnToolWithholding(workspaceKey, withholdCommand.tools);
    return { handled: true, result: "sent" };
  }
  if (slashCommand?.kind === "limits") {
    input.openProviderRateLimits();
    return { handled: true, result: "sent" };
  }
  // `/voice` (specs/voice-conversation.md): starts or ends voice mode; nothing is sent.
  if (
    !input.cliSlashCommandNames.has("voice") &&
    /^\/voice$/iu.test(text.trim()) &&
    !hasAttachments
  ) {
    input.voiceToggleRef.current();
    return { handled: true, result: "sent" };
  }

  const totalAttachmentCount = readyAttachments.length + contextAttachmentCount;
  for (const handler of [
    input.continuationCommands,
    input.taskLoopCommands,
    input.learnCommand,
    input.phoneControlCommand,
    input.reviewSlashCommands,
    input.agentSwitchCommands,
    input.pluginPanelCommands,
  ]) {
    const handledResult = handler.handleCommandText(text, totalAttachmentCount);
    if (handledResult) {
      return { handled: true, result: await handledResult };
    }
  }

  // `/collab` typed and sent (specs/collab.md): opens the Share dialog; nothing reaches the model.
  const collabCommand = /^\/collab\s*$/u.test(text.trim()) ? input.collabCommands[0] : undefined;
  if (collabCommand) {
    collabCommand.run();
    return { handled: true, result: "sent" };
  }

  const multiAgentResult = await dispatchMultiAgentSendCommand({
    text,
    hasAttachments,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    cliSlashCommandNames: input.cliSlashCommandNames,
    modelSelectionView: input.modelSelectionView,
    sharedSettings: input.sharedSettings,
    gitService: input.gitService,
    submission,
    dispatchCommand: input.dispatchCommand,
  });
  if (multiAgentResult) {
    return { handled: true, result: multiAgentResult };
  }

  if (slashCommand?.kind === "cost") {
    if (input.costSlashCommandAvailable) {
      input.setCostDialogOpen(true);
      return { handled: true, result: "sent" };
    }
    slashCommand = null;
  }
  if (slashCommand?.kind === "resume") {
    if (input.resumeSlashCommandAvailable) {
      input.setResumeDialogOpen(true);
      return { handled: true, result: "sent" };
    }
    slashCommand = null;
  }
  if (slashCommand?.kind === "session") {
    if (input.sessionInfoSlashCommandAvailable) {
      input.setSessionInfoDialogOpen(true);
      return { handled: true, result: "sent" };
    }
    slashCommand = null;
  }

  if (slashCommand?.kind === "sendGoalCommand") {
    const budget = parseGoalBudgetFlags(slashCommand.objective);
    if (!budget.ok) {
      toast(budget.message);
      return { handled: true, result: "blocked" };
    }
  }
  if (slashCommand?.kind === "unsupportedPlanShortcut") {
    toast(input.intl.formatMessage({ id: "chat.plan.attachmentsBlocked" }));
    return { handled: true, result: "blocked" };
  }
  if (slashCommand?.kind === "planShortcut") {
    input.handleDraftSwitchMode("plan");
    if (submission) submission = { ...submission, planEnabled: true };
    if (!slashCommand.task) return { handled: true, result: "sent" };
  }

  // Design mode (specs/design-mode.md, row 2888): `/design <brief>` opens the canvas beside the chat,
  // creates the starter prototype and sends the brief that asks clarifying questions first.
  const designMode = input.cliSlashCommandNames.has("design")
    ? null
    : parseDesignModeCommand(text);
  let designModeText: string | null = null;
  if (designMode) {
    if (
      !sessionId ||
      !input.designOpener?.available ||
      !input.artifactService?.createDesignDocument ||
      hasAttachments
    ) {
      toast("/design with a brief needs an open task in the desktop app, and takes no attachments.");
      return { handled: true, result: "blocked" };
    }
    try {
      const created = await input.artifactService.createDesignDocument({
        taskId: sessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        kind: "prototype",
      });
      input.designOpener.open(
        { kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE },
        { taskId: sessionId },
      );
      designModeText = buildDesignModeBrief({
        brief: designMode.brief,
        relativePath: projectRelativePath(workspacePath, created.path),
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
      return { handled: true, result: "blocked" };
    }
  }

  return {
    handled: false,
    submission,
    slashCommand,
    readyAttachments,
    contextAttachmentCount,
    designModeText,
  };
}
