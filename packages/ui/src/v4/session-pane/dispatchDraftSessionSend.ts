// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Draft session creation and prewarm-promotion send path for SessionPane (row 3494).
// Handles first-turn slash commands and first-turn text/attachment submissions
// when sessionId is null, preserving single-admission semantics (no automatic retry).

import type { RefObject } from "react";
import type { SessionCreateSource } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { buildDraftCreateConfigPayload } from "@/v4/composer/useDraftConfigControl.js";
import type { V4VisibleSlashCommand } from "@/v4/slashCommands.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneDraftCreatedHandler,
  SessionPaneFollowupMode,
  SessionPanePrewarmBindingLike,
  SessionPaneSendSubmission,
} from "./types.js";

export interface DispatchDraftSessionSendInput {
  effectiveText: string;
  createSourceAtSend: SessionCreateSource;
  submission: SessionPaneSendSubmission;
  slashCommand: V4VisibleSlashCommand | null;
  readyAttachments: NonNullable<ConversationComposerSendOptions["attachments"]>;
  heldQueueDisposition:
    | "clearQueueAndSend"
    | "keepQueueAndSend"
    | "resumeQueueAndSend"
    | undefined;
  expectedHeldQueueItemIds: readonly string[] | undefined;
  groupedDraftTaskAtSend: GroupedDraftTaskState | null;
  workspaceKey: string;
  appFollowupMode: SessionPaneFollowupMode;
  draftConfigRef: RefObject<SessionPaneDraftConfig>;
  temporaryDraftRef: RefObject<boolean>;
  prewarmBindingRef: RefObject<SessionPanePrewarmBindingLike | null>;
  withTurnToolWithholding: <T extends object>(payload: T) => T;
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
}

export async function dispatchDraftSessionSend(
  input: DispatchDraftSessionSendInput,
): Promise<"confirmationRequired" | undefined> {
  const {
    effectiveText,
    createSourceAtSend,
    submission,
    slashCommand,
    readyAttachments,
    heldQueueDisposition,
    expectedHeldQueueItemIds,
    groupedDraftTaskAtSend,
    workspaceKey,
    appFollowupMode,
    draftConfigRef,
    temporaryDraftRef,
    prewarmBindingRef,
    withTurnToolWithholding,
    dispatchSlashCommand,
    dispatchCommand,
    handleDraftSessionCreated,
  } = input;

  const draftSlashCommand =
    slashCommand?.kind === "sendGoalCommand" ||
    slashCommand?.kind === "resumeGoal" ||
    slashCommand?.kind === "emptyGoal" ||
    slashCommand?.kind === "unsupportedGoal"
      ? slashCommand
      : null;

  if (draftSlashCommand) {
    if (
      draftSlashCommand.kind === "emptyGoal" ||
      draftSlashCommand.kind === "unsupportedGoal"
    ) {
      await dispatchSlashCommand(
        draftSlashCommand,
        prewarmBindingRef.current?.sessionId ?? "__draft__",
        undefined,
        heldQueueDisposition,
        expectedHeldQueueItemIds,
        submission,
      );
      return undefined;
    }
    const prewarm = temporaryDraftRef.current ? null : prewarmBindingRef.current;
    if (prewarm?.beginPromotion()) {
      try {
        const consumed = await dispatchSlashCommand(
          draftSlashCommand,
          prewarm.sessionId,
          0,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired") return consumed;
        if (consumed) {
          prewarm.promote();
          handleDraftSessionCreated(
            prewarm.sessionId,
            groupedDraftTaskAtSend,
            createSourceAtSend,
          );
          return undefined;
        }
      } catch (error) {
        if (isProviderNotReadyError(error)) throw error;
        logger.warn(
          `[v4-draft-prewarm] Could not confirm the slash command. No automatic retry.`,
        );
        throw error;
      }
    }
    const draftConfigPayload = buildDraftCreateConfigPayload(
      { ...draftConfigRef.current, modelSelection: submission.modelSelection },
      appFollowupMode,
    );
    const createAck = await dispatchCommand(
      "createSession",
      { workspaceId: workspaceKey, ...draftConfigPayload },
      null,
    );
    if (createAck.status !== "accepted") {
      throw new Error(
        createAck.reasonCode ??
          "Orvlet could not confirm task creation. Check the task list before sending again.",
      );
    }
    const createResult = createAck.result;
    if (!createResult || createResult.type !== "createSession") {
      throw new Error(
        "Orvlet accepted the request but could not identify the task. Check the task list before sending again.",
      );
    }
    const newSessionId = createResult.sessionId;
    handleDraftSessionCreated(newSessionId, groupedDraftTaskAtSend, createSourceAtSend);
    await dispatchSlashCommand(
      draftSlashCommand,
      newSessionId,
      0,
      heldQueueDisposition,
      expectedHeldQueueItemIds,
      submission,
    );
    return undefined;
  }

  // First-turn text / attachments: promote prewarmed draft session when available.
  const prewarm = temporaryDraftRef.current ? null : prewarmBindingRef.current;
  if (prewarm?.beginPromotion()) {
    try {
      const ack = await dispatchCommand(
        "sendText",
        withTurnToolWithholding({
          text: effectiveText,
          ...submission,
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
        }),
        prewarm.sessionId,
      );
      if (ack.status === "accepted") {
        prewarm.promote();
        handleDraftSessionCreated(
          prewarm.sessionId,
          groupedDraftTaskAtSend,
          createSourceAtSend,
          ack.commandId,
        );
        return undefined;
      }
      logger.warn(
        `[v4-draft-prewarm] Task start was not confirmed (${ack.reasonCode ?? ack.status}). No automatic retry.`,
      );
      throw new Error(
        ack.reasonCode ??
          "Orvlet could not confirm that the task started. Check the task before sending again.",
      );
    } catch (error) {
      if (isProviderNotReadyError(error)) throw error;
      if (readyAttachments.length > 0) throw error;
      logger.warn(`[v4-draft-prewarm] Could not confirm the first message. No automatic retry.`);
      throw error;
    }
  }

  const draftConfigPayload = buildDraftCreateConfigPayload(
    { ...draftConfigRef.current, modelSelection: submission.modelSelection },
    appFollowupMode,
  );
  if (readyAttachments.length === 0) {
    const ack = await dispatchCommand(
      "createSession",
      {
        workspaceId: workspaceKey,
        firstInput: withTurnToolWithholding({ text: effectiveText, ...submission }),
        ...draftConfigPayload,
      },
      null,
      undefined,
      undefined,
      undefined,
      createSourceAtSend,
    );
    if (ack.status !== "accepted") {
      throw new Error(
        ack.reasonCode ??
          "Orvlet could not confirm task creation. Check the task list before sending again.",
      );
    }
    const result = ack.result;
    if (!result || result.type !== "createSession") {
      throw new Error(
        "Orvlet accepted the request but could not identify the task. Check the task list before sending again.",
      );
    }
    handleDraftSessionCreated(
      result.sessionId,
      groupedDraftTaskAtSend,
      createSourceAtSend,
      ack.commandId,
    );
    return undefined;
  }

  const createAck = await dispatchCommand(
    "createSession",
    { workspaceId: workspaceKey, ...draftConfigPayload },
    null,
  );
  if (createAck.status !== "accepted") {
    throw new Error(
      createAck.reasonCode ??
        "Orvlet could not confirm task creation. Check the task list before sending again.",
    );
  }
  const createResult = createAck.result;
  if (!createResult || createResult.type !== "createSession") {
    throw new Error(
      "Orvlet accepted the request but could not identify the task. Check the task list before sending again.",
    );
  }
  const newSessionId = createResult.sessionId;
  const sendAck = await dispatchCommand(
    "sendText",
    withTurnToolWithholding({
      text: effectiveText,
      attachments: readyAttachments,
      ...submission,
    }),
    newSessionId,
  );
  if (sendAck.status !== "accepted") {
    throw new Error(
      sendAck.reasonCode ??
        "Orvlet could not confirm delivery. Check the task before sending again.",
    );
  }
  handleDraftSessionCreated(
    newSessionId,
    groupedDraftTaskAtSend,
    createSourceAtSend,
    sendAck.commandId,
  );
  return undefined;
}
