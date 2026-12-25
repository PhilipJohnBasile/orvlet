// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Send-pipeline concern controller for SessionPane (row 3494).
// Owns slash/input send coordination, external-agent sends, recent-model
// recording, timeline focus-to-latest on send, and submission error capture.
// SessionPane remains the single owner of dispatchCommand, snapshotRef, and
// sendSubmissionError state.

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SessionCreateSource } from "@orvlet/shared";
import { resolveSessionAi } from "@orvlet/shared/ai-participants";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { readDraftExternalAgent } from "@/store/draftExternalAgentStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { useServices } from "@/hooks/useServices.js";
import type { useSettings } from "@/hooks/useSettingService.js";
import type { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import type { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import {
  designSelectionRefusalMessage,
  runPolicyRefusalMessage,
} from "@/v4/composer/designImplementationRefusal.js";
import { recordRecentModelConfiguration } from "@/v4/composer/recentModelConfigurations.js";
import { shouldFocusTimelineAfterComposerSend } from "@/v4/promptScrollFocusPolicy.js";
import { useSessionPaneDispatchSlashCommand } from "../useSessionPaneDispatchSlashCommand.js";
import { useSessionPaneFocusTimelineToLatest } from "../useSessionPaneFocusTimelineToLatest.js";
import { useSessionPaneSettleCurrentQueueInputs } from "../useSessionPaneSettleCurrentQueueInputs.js";
import { dispatchExternalAgentSend } from "./dispatchExternalAgentSend.js";
import { dispatchLocalSendSlashCommand } from "./dispatchLocalSendSlashCommand.js";
import { dispatchSessionInputSend } from "./dispatchSessionInputSend.js";
import type {
  SessionPaneAttachmentAwareSlashCommandHandler,
  SessionPaneConfigCommandBarrier,
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneDraftCreatedHandler,
  SessionPaneDraftSwitchMode,
  SessionPaneFollowupMode,
  SessionPaneModelSelectionView,
  SessionPanePrewarmBindingLike,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type WorkspaceServicesShape = ReturnType<typeof useWorkspaceServices>;
type SharedSettingsShape = ReturnType<typeof useSettings>["settings"];
type ArtifactOpenerShape = ReturnType<typeof useArtifactOpener>;
type ExternalAgentCatalogShape = ReturnType<typeof useExternalAgentCatalog>;

export interface SessionPaneSendControllerInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  intl: IntlInstance;
  appFollowupMode: SessionPaneFollowupMode;
  modelSelectionView: SessionPaneModelSelectionView;
  sharedSettings: SharedSettingsShape;
  gitService: ServicesShape["gitService"];
  artifactService: ServicesShape["artifactService"];
  orvletAgentService: ServicesShape["orvletAgentService"];
  handoffGitService: WorkspaceServicesShape["gitService"];
  handoffFileService: WorkspaceServicesShape["fileService"];
  designOpener: ArtifactOpenerShape;
  agentCatalog: ExternalAgentCatalogShape;
  externalTaskOptionsExecutionTransport: string | undefined;
  cliSlashCommandNames: ReadonlySet<string>;
  sideAppSlashCommands: readonly AppSlashCommand[] | undefined;
  availableSelectionSideSlashCommandNames: readonly string[];
  costSlashCommandAvailable: boolean;
  resumeSlashCommandAvailable: boolean;
  sessionInfoSlashCommandAvailable: boolean;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  draftConfigRef: RefObject<SessionPaneDraftConfig>;
  temporaryDraftRef: RefObject<boolean>;
  prewarmBindingRef: RefObject<SessionPanePrewarmBindingLike | null>;
  ensureDraftPrewarmConfigBeforeSendRef: MutableRefObject<(targetSessionId: string) => Promise<void>>;
  voiceToggleRef: MutableRefObject<() => void>;
  backgroundSendRef: MutableRefObject<boolean>;
  sendTextRef: MutableRefObject<((text: string) => Promise<unknown>) | null>;
  timelineScrollToBottomRef: RefObject<(() => void) | null>;
  configCommandBarrier: SessionPaneConfigCommandBarrier;
  coreSlashCommands: { handleCommandText: (text: string) => unknown };
  continuationCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  taskLoopCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  learnCommand: SessionPaneAttachmentAwareSlashCommandHandler;
  phoneControlCommand: SessionPaneAttachmentAwareSlashCommandHandler;
  reviewSlashCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  agentSwitchCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  pluginPanelCommands: SessionPaneAttachmentAwareSlashCommandHandler;
  collabCommands: readonly AppSlashCommand[];
  handleCouncilSlashCommand: (
    text: string,
    attachmentCount: number,
  ) => "blocked" | { run: () => void } | null;
  setContextDialogOpen: Dispatch<SetStateAction<boolean>>;
  setDoctorDialogOpen: Dispatch<SetStateAction<boolean>>;
  setCostDialogOpen: Dispatch<SetStateAction<boolean>>;
  setResumeDialogOpen: Dispatch<SetStateAction<boolean>>;
  setSessionInfoDialogOpen: Dispatch<SetStateAction<boolean>>;
  setSendSubmissionError: Dispatch<SetStateAction<OrvletUiError | null>>;
  openLastModelRequest: () => void;
  openProviderRateLimits: () => void;
  handleDraftSwitchMode: SessionPaneDraftSwitchMode;
  ensureDraftModelReadyForSend: () => Promise<boolean>;
  markDraftProviderNotReady: () => void;
  expandPinnedContext: (text: string) => Promise<string>;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  handleOpenSelectionSideConversationWithPrompt: (prompt: string) => Promise<boolean>;
  dispatchCommand: SessionPaneDispatchCommand;
  handleDraftSessionCreated: SessionPaneDraftCreatedHandler;
  switchTaskAgent: (target: { id: string; worktree: boolean } | null) => Promise<void>;
}

export function useSessionPaneSendController(input: SessionPaneSendControllerInput) {
  // Keep latest input in a ref so send callbacks stay identity-stable across high-frequency renders.
  const inputRef = useRef(input);
  inputRef.current = input;

  const { settleCurrentQueueInputs } = useSessionPaneSettleCurrentQueueInputs({
    snapshotRef: input.snapshotRef,
  });
  const { dispatchSlashCommand } = useSessionPaneDispatchSlashCommand({
    snapshotRef: input.snapshotRef,
    dispatchCommand: input.dispatchCommand,
    intl: input.intl,
    settleCurrentQueueInputs,
  });

  const dispatchSendTextAfterConfig = useCallback(
    async (
      text: string,
      options: ConversationComposerSendOptions | undefined,
      createSourceAtSend: SessionCreateSource,
    ) => {
      const current = inputRef.current;
      const localOutcome = await dispatchLocalSendSlashCommand({
        ...current,
        text,
        options,
      });
      if (localOutcome.handled) {
        return localOutcome.result;
      }
      return dispatchSessionInputSend({
        ...current,
        text,
        options,
        createSourceAtSend,
        submission: localOutcome.submission,
        slashCommand: localOutcome.slashCommand,
        readyAttachments: localOutcome.readyAttachments,
        contextAttachmentCount: localOutcome.contextAttachmentCount,
        designModeText: localOutcome.designModeText,
        dispatchSlashCommand,
        settleCurrentQueueInputs,
      });
    },
    [dispatchSlashCommand, settleCurrentQueueInputs],
  );

  const dispatchSendText = useCallback(
    (text: string, options?: ConversationComposerSendOptions) => {
      const current = inputRef.current;
      const { sessionId, workspacePath, workspaceIdentity, workspaceKey, snapshotRef } = current;
      const council = current.handleCouncilSlashCommand(
        text,
        (options?.attachments?.length ?? 0) + (options?.contextAttachmentCount ?? 0),
      );
      if (council === "blocked") return Promise.resolve("blocked" as const);
      if (council) {
        council.run();
        return Promise.resolve("sent" as const);
      }
      if (
        !options?.heldQueueDisposition &&
        snapshotRef.current?.queue.autoDrain === false &&
        snapshotRef.current?.control.phase !== "running" &&
        options?.requestedDelivery !== "guide" &&
        options?.requestedDelivery !== "queue"
      ) {
        options = { ...options, heldQueueDisposition: "resumeQueueAndSend" };
      }
      const createSource = useOrvletSessionStore
        .getState()
        .getWorkspaceState(workspacePath, workspaceIdentity).draftCreateSource;
      const externalDraft = sessionId === null ? readDraftExternalAgent(workspaceKey) : undefined;
      if (
        externalDraft ||
        (sessionId !== null &&
          (snapshotRef.current?.config.externalAgent ||
            !resolveSessionAi(snapshotRef.current?.config).capabilities.session.modelSwitch))
      ) {
        return dispatchExternalAgentSend({
          ...current,
          text,
          options,
          createSource,
          externalDraft,
          settleCurrentQueueInputs,
        });
      }
      const submissionOptions = {
        ...options,
        submission:
          options?.submission === undefined
            ? current.createSubmissionFromComposer()
            : options.submission,
      };
      return current.configCommandBarrier.enqueue(async () => {
        try {
          return await dispatchSendTextAfterConfig(text, submissionOptions, createSource);
        } catch (error) {
          if (sessionId === null && isProviderNotReadyError(error)) {
            current.markDraftProviderNotReady();
            return "blocked" as const;
          }
          throw error;
        }
      });
    },
    [dispatchSendTextAfterConfig, settleCurrentQueueInputs],
  );

  const { focusTimelineToLatest } = useSessionPaneFocusTimelineToLatest({
    timelineScrollToBottomRef: input.timelineScrollToBottomRef,
  });

  const handleSendText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const current = inputRef.current;
      const { sessionId, snapshotRef, backgroundSendRef } = current;
      const shouldFocusLatest = shouldFocusTimelineAfterComposerSend({
        draftMode: sessionId === null,
        inputRoutingMode: snapshotRef.current?.inputRouting.mode ?? null,
        heldQueueDisposition: options?.heldQueueDisposition,
      });
      const submissionForRecent =
        options?.submission === undefined
          ? current.createSubmissionFromComposer()
          : options.submission;
      backgroundSendRef.current = sessionId === null && options?.background === true;
      try {
        const sendResult = await dispatchSendText(text, options);
        if (sendResult === "blocked" || sendResult === "confirmationRequired") {
          return sendResult;
        }
        if (submissionForRecent?.modelSelection) {
          recordRecentModelConfiguration({
            providerId: submissionForRecent.modelSelection.providerId,
            modelId: submissionForRecent.modelSelection.modelId,
            reasoningLevel: submissionForRecent.modelSelection.options?.reasoningLevel,
          });
        }
        current.setSendSubmissionError(null);
        if (shouldFocusLatest) {
          focusTimelineToLatest();
        }
        return "sent";
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const runtimeModelUnavailable = detail.includes("provider.notInRegistry");
        const designRefusal = designSelectionRefusalMessage(error);
        const policyRefusal = runPolicyRefusalMessage(error);
        current.setSendSubmissionError({
          code: runtimeModelUnavailable
            ? "ORVLET_RUNTIME_MODEL_UNAVAILABLE"
            : designRefusal
              ? "DESIGN_SELECTION_REFUSED"
              : policyRefusal
                ? "RUN_POLICY_REFUSED"
                : "SEND_FAILED",
          message: runtimeModelUnavailable
            ? detail
            : (designRefusal ??
              policyRefusal ??
              current.intl.formatMessage({ id: "chat.error.sendFailed" })),
          detail,
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        throw error;
      } finally {
        backgroundSendRef.current = false;
      }
    },
    [dispatchSendText, focusTimelineToLatest],
  );
  input.sendTextRef.current = handleSendText;

  return {
    dispatchSlashCommand,
    focusTimelineToLatest,
    handleSendText,
  };
}
