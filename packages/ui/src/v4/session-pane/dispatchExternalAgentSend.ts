// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// External-agent send path for SessionPane (row 3494).
// Keeps external-agent drafts and tasks on their own model/permissions while
// allowing local desktop slash commands (/agent, /design, /comments, /codesearch, /panel).

import type { RefObject } from "react";
import type { SessionCreateSource } from "@orvlet/shared";
import {
  DesignImplementationScopeError,
  matchesDesignImplementationScope,
} from "@orvlet/shared/design-canvas";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { DraftExternalAgentChoice } from "@/store/draftExternalAgentStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { sendExternalAgentText } from "@/v4/externalAgentSend.js";
import type {
  SessionPaneAttachmentAwareSlashCommandHandler,
  SessionPaneConfigCommandBarrier,
  SessionPaneDispatchCommand,
  SessionPaneDraftCreatedHandler,
} from "./types.js";

type ExternalAgentCatalogShape = ReturnType<typeof useExternalAgentCatalog>;

export interface DispatchExternalAgentSendInput {
  text: string;
  options: ConversationComposerSendOptions | undefined;
  createSource: SessionCreateSource;
  externalDraft: DraftExternalAgentChoice | undefined;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  agentCatalog: ExternalAgentCatalogShape;
  externalTaskOptionsExecutionTransport: string | undefined;
  configCommandBarrier: SessionPaneConfigCommandBarrier;
  agentSwitchCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  reviewSlashCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  pluginPanelCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  dispatchCommand: SessionPaneDispatchCommand;
  handleDraftSessionCreated: SessionPaneDraftCreatedHandler;
  settleCurrentQueueInputs: (targetSessionId: string) => void;
}

export function dispatchExternalAgentSend(
  input: DispatchExternalAgentSendInput,
): Promise<"sent" | "blocked" | "confirmationRequired" | undefined> {
  const {
    text,
    options,
    createSource,
    externalDraft,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    snapshotRef,
    agentCatalog,
    externalTaskOptionsExecutionTransport,
    configCommandBarrier,
    agentSwitchCommands,
    reviewSlashCommands,
    pluginPanelCommands,
    createSubmissionFromComposer,
    dispatchCommand,
    handleDraftSessionCreated,
    settleCurrentQueueInputs,
  } = input;

  if (options?.outputSchema) {
    toast("Output schemas require an Orvlet agent.");
    return Promise.resolve("blocked");
  }
  const attachmentCount =
    (options?.attachments?.length ?? 0) + (options?.contextAttachmentCount ?? 0);
  const localResult =
    agentSwitchCommands.handleCommandText(text, attachmentCount) ??
    reviewSlashCommands.handleCommandText(text, attachmentCount) ??
    pluginPanelCommands.handleCommandText(text, attachmentCount);
  if (localResult) return Promise.resolve(localResult);
  if (
    sessionId !== null &&
    snapshotRef.current?.inputRouting.mode === "choice" &&
    !options?.heldQueueDisposition
  ) {
    return Promise.resolve("confirmationRequired");
  }

  const groupedDraftTaskAtSend =
    sessionId === null
      ? useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
          .groupedDraftTask
      : null;
  const frozenSubmission =
    options?.submission === undefined ? createSubmissionFromComposer() : options.submission;
  const execution =
    externalTaskOptionsExecutionTransport === "opencode-http" && frozenSubmission
      ? { planEnabled: frozenSubmission.planEnabled }
      : undefined;

  return configCommandBarrier.enqueue(async () => {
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
    const draftTaskOptionsServer =
      !sessionId && externalDraft
        ? agentCatalog.result?.agents.find(
            (a) => a.id === externalDraft.agentId && a.openCodeServer?.configured,
          )
        : undefined;
    if (draftTaskOptionsServer) {
      throw new Error(
        `Create the ${draftTaskOptionsServer.title} task with the task options button, then choose a model before sending.`,
      );
    }
    const activeExternalAgentId =
      externalDraft?.agentId ?? snapshotRef.current?.config.externalAgent?.id;
    const result = await sendExternalAgentText({
      text,
      ...(activeExternalAgentId &&
      agentCatalog.modeApprovals[activeExternalAgentId] === true &&
      frozenSubmission?.mode
        ? { mode: frozenSubmission.mode }
        : {}),
      ...(execution ? { execution } : {}),
      ...(selectedDesign ? { selectedDesign } : {}),
      attachments: options?.attachments ?? [],
      ...(options?.requestedDelivery ? { requestedDelivery: options.requestedDelivery } : {}),
      ...(options?.heldQueueDisposition
        ? { heldQueueDisposition: options.heldQueueDisposition }
        : {}),
      ...(options?.expectedHeldQueueItemIds
        ? { expectedHeldQueueItemIds: options.expectedHeldQueueItemIds }
        : {}),
      sessionId,
      workspaceKey,
      ...(externalDraft ? { draftChoice: externalDraft } : {}),
      dispatchCommand: (type, payload, target) =>
        dispatchCommand(type, payload, target, undefined, undefined, undefined, createSource),
      onDraftCreated: (createdSessionId, commandId) => {
        if (externalDraft?.nativeSessionId) {
          void agentCatalog
            .recordSessionImport({
              id: externalDraft.agentId,
              nativeSessionId: externalDraft.nativeSessionId,
              workspacePath,
              taskId: createdSessionId,
            })
            .catch(() => undefined);
        }
        handleDraftSessionCreated(
          createdSessionId,
          groupedDraftTaskAtSend,
          createSource,
          commandId,
        );
      },
    });
    if (result === "sent" && options?.heldQueueDisposition === "clearQueueAndSend" && sessionId) {
      settleCurrentQueueInputs(sessionId);
    }
    return result === "confirmationRequired" ? result : undefined;
  });
}
