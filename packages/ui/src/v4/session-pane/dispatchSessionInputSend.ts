// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Post-readiness session input dispatch for SessionPane (row 3494).
// Coordinates tool withholding, handoff drift, context pins, draft promotion,
// idle resume cost warnings, one-turn agent overrides, and live session send.

import type { MutableRefObject, RefObject } from "react";
import type { SessionCreateSource } from "@orvlet/shared";
import { buildTaskLink } from "@orvlet/shared/shortcuts-spotlight";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { nextTurnSubmissionFields, useNextTurnAiStore } from "@/store/nextTurnAiStore.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import type { useServices } from "@/hooks/useServices.js";
import type { useSettings } from "@/hooks/useSettingService.js";
import type { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { takeTurnToolWithholding } from "@/v4/composer/turnToolWithholdingStore.js";
import { commandRefusedError } from "@/v4/composer/designImplementationRefusal.js";
import { checkHandoffDriftBeforeSend } from "@/v4/handoffWorkspaceMarker.js";
import {
  parseSelectionSideSlashCommand,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import {
  ResumeNotChosenError,
  resumePrefillNoticeText,
  resumeWarningText,
  startFreshDraftText,
  useStartFreshTaskBridge,
} from "@/v4/resumeCostWarning.js";
import { dispatchDraftSessionSend } from "./dispatchDraftSessionSend.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneDraftCreatedHandler,
  SessionPaneFollowupMode,
  SessionPaneModelSelectionView,
  SessionPanePrewarmBindingLike,
  SessionPaneSendSubmission,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type WorkspaceServicesShape = ReturnType<typeof useWorkspaceServices>;
type SharedSettingsShape = ReturnType<typeof useSettings>["settings"];

export interface DispatchSessionInputSendInput {
  text: string;
  options: ConversationComposerSendOptions | undefined;
  createSourceAtSend: SessionCreateSource;
  submission: SessionPaneSendSubmission | null;
  slashCommand: V4VisibleSlashCommand | null;
  readyAttachments: NonNullable<ConversationComposerSendOptions["attachments"]>;
  contextAttachmentCount: number;
  designModeText: string | null;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  intl: IntlInstance;
  appFollowupMode: SessionPaneFollowupMode;
  modelSelectionView: SessionPaneModelSelectionView;
  sharedSettings: SharedSettingsShape;
  orvletAgentService: ServicesShape["orvletAgentService"];
  handoffGitService: WorkspaceServicesShape["gitService"];
  handoffFileService: WorkspaceServicesShape["fileService"];
  sideAppSlashCommands: readonly AppSlashCommand[] | undefined;
  availableSelectionSideSlashCommandNames: readonly string[];
  snapshotRef: RefObject<ConversationSnapshot | null>;
  draftConfigRef: RefObject<SessionPaneDraftConfig>;
  temporaryDraftRef: RefObject<boolean>;
  prewarmBindingRef: RefObject<SessionPanePrewarmBindingLike | null>;
  ensureDraftPrewarmConfigBeforeSendRef: MutableRefObject<(targetSessionId: string) => Promise<void>>;
  ensureDraftModelReadyForSend: () => Promise<boolean>;
  expandPinnedContext: (text: string) => Promise<string>;
  handleOpenSelectionSideConversationWithPrompt: (prompt: string) => Promise<boolean>;
  dispatchSlashCommand: (
    command: V4VisibleSlashCommand,
    targetSessionId: string,
    baseRevision: number | undefined,
    heldQueueDisposition:
      | "clearQueueAndSend"
      | "keepQueueAndSend"
      | "resumeQueueAndSend"
      | undefined,
    expectedHeldQueueItemIds?: readonly string[],
    submission?: ComposerSubmissionConfig,
  ) => Promise<boolean | "confirmationRequired">;
  dispatchCommand: SessionPaneDispatchCommand;
  handleDraftSessionCreated: SessionPaneDraftCreatedHandler;
  switchTaskAgent: (target: { id: string; worktree: boolean } | null) => Promise<void>;
  settleCurrentQueueInputs: (targetSessionId: string) => void;
}

export async function dispatchSessionInputSend(
  input: DispatchSessionInputSendInput,
): Promise<"sent" | "blocked" | "confirmationRequired" | undefined> {
  const {
    text,
    options,
    submission,
    readyAttachments,
    contextAttachmentCount,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    snapshotRef,
    draftConfigRef,
  } = input;

  let slashCommand = input.slashCommand;
  const heldQueueDisposition = options?.heldQueueDisposition;
  const expectedHeldQueueItemIds = options?.expectedHeldQueueItemIds;
  const selectedDesign = options?.selectedDesign;

  if (!(await input.ensureDraftModelReadyForSend())) {
    return "blocked";
  }

  // Row 2519 (specs/turn-tool-withholding.md): the tools the user withheld for this one message
  // travel with its command and are cleared now, so the next turn offers them again.
  const turnToolDisallowlist = takeTurnToolWithholding(workspaceKey);
  const withTurnToolWithholding = <T extends object>(payload: T): T =>
    turnToolDisallowlist.length > 0
      ? { ...payload, toolDisallowlist: [...turnToolDisallowlist] }
      : payload;

  let effectiveText = input.designModeText ?? text;
  // A handoff brief reports workspace drift (or "unknown") before it reaches the model (row 1698).
  effectiveText = (
    await checkHandoffDriftBeforeSend(
      effectiveText,
      { gitService: input.handoffGitService, fileService: input.handoffFileService },
      workspacePath,
      (message) => toast(message),
    )
  ).text;
  if (slashCommand?.kind === "planShortcut") {
    effectiveText = slashCommand.task;
    slashCommand = null;
  }
  if (!/^\s*[/!]/u.test(effectiveText)) {
    effectiveText = await input.expandPinnedContext(effectiveText);
  }
  const groupedDraftTaskAtSend =
    sessionId === null
      ? useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
          .groupedDraftTask
      : null;
  const selectionSideSlashCommand =
    sessionId && (input.sideAppSlashCommands?.length ?? 0) > 0
      ? parseSelectionSideSlashCommand(text, readyAttachments, {
          contextAttachmentCount,
          enabledCommandNames: input.availableSelectionSideSlashCommandNames,
        })
      : null;
  if (sessionId && selectionSideSlashCommand) {
    const created = await input.handleOpenSelectionSideConversationWithPrompt(
      selectionSideSlashCommand.text,
    );
    return created ? "sent" : "blocked";
  }
  if (
    submission?.planEnabled &&
    slashCommand !== null &&
    (slashCommand.kind === "sendGoalCommand" ||
      slashCommand.kind === "resumeGoal" ||
      slashCommand.kind === "emptyGoal" ||
      slashCommand.kind === "unsupportedGoal")
  ) {
    toast(input.intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
    return "blocked";
  }
  if (!submission) {
    logger.warn("[v4-pane] Submission blocked because the model or its configuration is missing");
    return "blocked";
  }
  const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
  if (
    currentRoutingMode === "choice" &&
    !heldQueueDisposition &&
    (slashCommand === null || slashCommand.kind === "sendGoalCommand")
  ) {
    return "confirmationRequired";
  }

  const prewarmTargetBeforeSend =
    sessionId === null ? input.prewarmBindingRef.current?.sessionId : null;
  if (prewarmTargetBeforeSend) {
    await input.ensureDraftPrewarmConfigBeforeSendRef.current(prewarmTargetBeforeSend);
  }

  if (sessionId && slashCommand) {
    const consumed = await input.dispatchSlashCommand(
      slashCommand,
      sessionId,
      snapshotRef.current?.revision,
      heldQueueDisposition,
      expectedHeldQueueItemIds,
      submission,
    );
    if (consumed === "confirmationRequired") return consumed;
    if (consumed) return undefined;
  }

  if (!sessionId) {
    return dispatchDraftSessionSend({
      effectiveText,
      createSourceAtSend: input.createSourceAtSend,
      submission,
      slashCommand,
      readyAttachments,
      heldQueueDisposition,
      expectedHeldQueueItemIds,
      groupedDraftTaskAtSend,
      workspaceKey,
      appFollowupMode: input.appFollowupMode,
      draftConfigRef,
      temporaryDraftRef: input.temporaryDraftRef,
      prewarmBindingRef: input.prewarmBindingRef,
      withTurnToolWithholding,
      dispatchSlashCommand: input.dispatchSlashCommand,
      dispatchCommand: input.dispatchCommand,
      handleDraftSessionCreated: input.handleDraftSessionCreated,
    });
  }

  // The resume warning (specs/prompt-cache-idle.md): an idle task whose prompt cache has likely
  // expired asks before resending its whole prompt uncached. A failed estimate never blocks.
  if (
    !options?.requestedDelivery &&
    snapshotRef.current?.control?.phase !== "running" &&
    input.orvletAgentService.estimateResume
  ) {
    const selection = draftConfigRef.current;
    const price = input.modelSelectionView?.providers
      .find((candidate) => candidate.providerId === selection.provider)
      ?.models.find((candidate) => candidate.modelId === selection.model)?.config.properties?.price
      ?.inputPerMillion;
    const estimate = await input.orvletAgentService
      .estimateResume({
        workspacePath,
        ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId,
        ...(typeof price === "number" ? { inputPerMillionUsd: price } : {}),
      })
      .catch(() => undefined);
    const warning = estimate ? resumeWarningText(estimate.estimate) : undefined;
    const prefillNotice =
      estimate && !warning ? resumePrefillNoticeText(estimate.estimate) : undefined;
    if (prefillNotice) {
      logger.info("[v4-pane] resume prefill notice", { sessionId });
      toast(prefillNotice, { durationMs: 10_000, dedupeKey: `resume-prefill:${sessionId}` });
    }
    if (warning) {
      const choice = await useConfirmDialogStore.getState().requestChoice({
        testId: "resume-cost-dialog",
        title: warning.title,
        description: warning.description,
        confirmLabel: "Resume anyway",
        cancelLabel: "Start fresh",
        showCloseButton: true,
        showKeyboardHints: false,
      });
      logger.info("[v4-pane] resume warning", { choice, sessionId });
      if (choice === "cancel") {
        useStartFreshTaskBridge.getState().request({
          initialPrompt: startFreshDraftText(
            buildTaskLink({
              taskId: sessionId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            }),
            text,
          ),
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        });
        throw new ResumeNotChosenError("Not sent here: a new task was opened with your message.");
      }
      if (choice !== "confirm") throw new ResumeNotChosenError();
    }
  }

  // Row 3226: one-turn external agent override.
  const oneTurnAgent = useNextTurnAiStore.getState().agentBySessionId[sessionId];
  if (oneTurnAgent) {
    if (submission.outputSchema) {
      toast("Remove the external agent override to send this output schema.");
      return "blocked";
    }
    const current = snapshotRef.current?.config.externalAgent?.id ?? null;
    if (oneTurnAgent.id !== current) {
      await input.switchTaskAgent({ id: oneTurnAgent.id, worktree: false });
      useNextTurnAiStore.getState().setReturnTo(sessionId, current);
    }
    useNextTurnAiStore.getState().clear(sessionId);
  }

  const ack = await input.dispatchCommand(
    selectedDesign ? "sendDesignImplementation" : "sendText",
    withTurnToolWithholding({
      text: effectiveText,
      ...(selectedDesign ? { selectedDesign } : {}),
      ...submission,
      ...nextTurnSubmissionFields(useNextTurnAiStore.getState().bySessionId[sessionId]),
      ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      ...(options?.requestedDelivery
        ? {
            requestedDelivery: options.requestedDelivery,
            ...(options.requestedDelivery === "startNow" &&
            input.sharedSettings?.orvletSendNowMode === "join"
              ? { sendNowMode: "join" as const }
              : {}),
          }
        : {}),
      ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
      ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
    }),
    sessionId,
  );
  if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
    return "confirmationRequired";
  }
  if (ack.status !== "accepted") {
    throw commandRefusedError(
      ack.reasonCode,
      ack.message ?? ack.reasonCode ?? "The task refused the request.",
    );
  }
  useNextTurnAiStore.getState().clear(sessionId);
  if (heldQueueDisposition === "clearQueueAndSend") {
    input.settleCurrentQueueInputs(sessionId);
  }
  return undefined;
}
