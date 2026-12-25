import { requestCheckpointTree } from "@/v4/checkpointTreeRequests.js";
import { parseDesktopCatalogCommand } from "@/v4/slashCommands.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { V4ConversationContext } from "@/v4/V4ConversationContext.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { V4ComposerContextLimit } from "@/v4/composer/V4ComposerContextLimit.js";
import { providerSupportsTaskPresets } from "@/lib/modelSelectionGroups.js";
import type { DesignImplementationSelection } from "@orvlet/shared/design-canvas";
import { classifyLargeTask, type LargeTaskClassification } from "@orvlet/shared";
import { LargeTaskProposalBar } from "./LargeTaskProposalBar.js";
import { composerHiddenByPendingPrompt } from "./approvalPlacement.js";
import { useDesignImplementationSelection } from "./composer/useDesignImplementationSelection.js";
import { addTaskWorkbenchActionListener } from "@/task-context/taskWorkbenchActions.js";
import { DesignImplementationChip } from "./composer/DesignImplementationChip.js";
import { ComposerContextUsageBar } from "@/v4/composer/ComposerContextUsageBar.js";
import {
  computeComposerContextUsage,
  resolveInlinePccOptInTarget,
  resolveLargerWindowUpgradeTarget,
} from "@/v4/composer/composerContextUsageModel.js";
import { InlineComposerPromptHost } from "@/v4/composer/InlineComposerPromptHost.js";
import { QuoteReplyChip } from "@/v4/composer/QuoteReplyChip.js";
import { useQuoteReplyContexts } from "@/v4/composer/useQuoteReplyContexts.js";
import { SideChatReferenceChip } from "@/v4/composer/SideChatReferenceChip.js";
import { useSideChatReferences } from "@/v4/composer/useSideChatReferences.js";
import {
  BrowserTabMentionChip,
  useBrowserTabMentions,
} from "@/v4/composer/BrowserTabMentionChip.js";
import { mentionContext } from "@/mentions/userBrowserMentions.js";
import { FilePillDragHandle } from "@/review/FilePillDragHandle.js";
import { ModelOverrideChip } from "@/v4/composer/ModelOverrideChip.js";
import {
  applyComposerModelOverride,
  type ComposerModelOverride,
} from "@/v4/composer/modelMentionOverride.js";
import {
  hasFailedAttachments,
  hasUploadingAttachments,
} from "@/v4/composer/pendingUploadSend.js";
import { usePendingUploadSend } from "@/v4/composer/usePendingUploadSend.js";
import { PendingUploadSendBanner } from "@/v4/composer/PendingUploadSendBanner.js";
import {
  buildComposerClipboardSnapshot,
  restoreComposerSnapshotFiles,
  type ComposerSnapshotBuildInput,
  extractComposerContextsFromSnapshot,
} from "@/v4/composer/copySnapshot.js";
import type { ComposerContextSnapshot } from "@orvlet/shared/composer-context-clipboard";
import { resolveSessionAi } from "@orvlet/shared/ai-participants";
/* oxlint-disable eslint(max-lines) -- Composer entry wiring (attachments, drafts, history, and mentions); pending future decomposition. */
/**
 * v4 session composer.
 *
 * Shell: ChatPromptEditor (Lexical editor, action menu, feedback, and sticky footer styling),
 * attachment previews, media preview dialogs, and error banner.
 *
 * Core v4 wiring:
 * - Reads state from the v4 projected snapshot (`inputRouting`, `control`, `config`, `usage`).
 * - Send/Stop button state machine: `canSend` (text or attachment permitted by routing),
 *   pending spinner, running + empty draft -> Stop (`v4` stop command), and paused-queue confirmation.
 * - Attachments managed via `useComposerAttachments` (sending `AttachmentRef` payloads).
 * - Mentions (`@` files/media, `#` sessions, `$` skills, `/` slash commands) inside `LexicalChatInput`.
 * - Per-session draft persistence (`composerDraftStore`) and prompt history (`promptHistoryStorage`).
 * - Model, reasoning level, mode, and context-usage controls via `V4ComposerToolbar`.
 */
import type { LocalComposerCommandResult } from "./useCoreSlashCommands.js";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { cn } from "@/components/lib/utils.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import { TASK_GROUP_COLOR_CLASS } from "@/workspace-grouped-tasks/types.js";
import { isComposerSendInBackgroundEvent, resolveStreamingSendKeyAction } from "@/shortcuts/composerShortcuts.js";
import {
  ANNOTATE_IMAGE_FOR_CHAT_EVENT,
  type AnnotateImageForChatDetail,
} from "@/lib/taskQuickActionEvents.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import {
  TID_CHAT_ATTACHMENT_BUTTON,
  TID_CHAT_ATTACHMENT_FOLDER_MENU_ITEM,
  TID_CHAT_ATTACHMENT_MENU_ITEM,
  TID_V4_COMPOSER,
  TID_V4_COMPOSER_CLEAR_QUEUE_SEND,
  TID_V4_COMPOSER_INPUT,
  TID_V4_COMPOSER_KEEP_QUEUE_SEND,
  TID_V4_COMPOSER_SEND,
  TID_V4_PAUSED_QUEUE_SEND_DIALOG,
  TID_V4_ATTACHMENT,
  TID_V4_ATTACHMENT_UPLOAD_PROGRESS,
  TID_V4_ATTACHMENT_UPLOAD_RETRY,
  TID_V4_STOP,
  testId,
  type OrvletProvider,
} from "@orvlet/shared";
import type {
  AttachmentRef,
  ConversationSnapshot,
  SessionConfigState,
  TaskServiceTierSelection,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  ArrowUpIcon,
  ClipboardPenLineIcon,
  InfoIcon,
  BlocksIcon,
  FolderOpenIcon,
  PencilIcon,
  RotateCcwIcon,
  SquareIcon,
  StethoscopeIcon,
  TestTubeIcon,
  XIcon,
} from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { V4ComposerAdvisorPicker } from "@/v4/composer/V4ComposerAdvisorPicker.js";
import type { ExternalAgentComposerCatalog } from "@/external-agents/externalAgentComposerCatalog.js";
import { V4ComposerDelegationPicker, type SubagentDelegationMode } from "@/v4/composer/V4ComposerDelegationPicker.js";
import { useInlineApprovalStore } from "@/store/inlineApprovalStore.js";
import { formatShortcutBindingLabelParts } from "@/shortcuts/label.js";
import { StreamingSendMenu } from "@/v4/composer/StreamingSendMenu.js";
import {
  STREAMING_SEND_OPTIONS,
  type StreamingSendAction,
} from "@/v4/composer/streamingSendOptions.js";
import { V4ComposerRoutingControl } from "@/v4/composer/V4ComposerRoutingControl.js";
import type { TaskRouting } from "@orvlet/shared/task-routing";
import { isModelConfigMissingError, shouldSuppressChatErrorBanner } from "@/ChatErrorBanner.js";
import { describeAgentGenerationDefaults, engineSpeculationRequest } from "@orvlet/shared/agent-profiles";
import { ChatErrorBannerWithRequestId } from "@/ChatErrorBannerWithRequestId.js";
import {
  Attachment,
  Attachments,
  AttachmentInfo,
  AttachmentPreview,
} from "@/components/ai-elements/attachments.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import {
  ChatMediaAttachmentPreviewDialog,
  type ChatMediaAttachmentPreviewTarget,
} from "@/ChatMediaAttachmentPreviewDialog.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { ChatPromptEditor } from "@/prompt-editor/ChatPromptEditor.js";
import { usePromptEditorDragState } from "@/prompt-editor/usePromptEditorDragState.js";
import { taskDeletionKey, useTaskDeleting } from "@/lib/taskDeletionGuard.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { advanceComposerDraftRevision } from "@/v4/composer/composerDraftRevision.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  draftConversationMessages,
  useDraftReadAhead,
  type DraftReadAheadService,
} from "@/v4/composer/useDraftReadAhead.js";
import { logger } from "@/logger.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { attachmentPreviewKind, isDialogPreviewKind } from "@orvlet/shared/attachment-preview-kind";
import {
  composerDraftLimitMessage,
  isImageChatComposerAttachment,
  isPdfChatComposerAttachment,
  isMediaChatComposerAttachment,
  isVideoChatComposerAttachment,
  type ChatComposerAttachment,
} from "@/lib/chatAttachments.js";
import {
  attachmentTypeLabel,
  composerAttachmentShowsThumbnail,
} from "@/lib/attachmentChipLabels.js";
import { resolveChatPlaceholderKey } from "@/lib/chatPlaceholder.js";
import { resolveChatEnterShortcut } from "@/lib/mobileTextInput.js";
import { appendPromptHistoryEntry } from "@/lib/promptHistory.js";
import { useComposerV508 } from "@/v4/composer/useComposerV508.js";
import { ComposerStashMenu } from "@/v4/composer/ComposerStashMenu.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { setPendingCapabilitySearch } from "@/lib/capabilitySearchIntent.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import {
  markPromptAwaitingTask,
  persistPromptHistoryEntries,
  readPromptHistoryEntries,
} from "@/lib/promptHistoryStorage.js";
import {
  WORKSPACE_FILE_ADD_TO_CHAT_EVENT,
  readWorkspaceFileDragPayload,
  isWorkspaceFileAddToChatEvent,
} from "@/lib/workspaceFileDrag.js";
import {
  TEXT_ADD_TO_CHAT_EVENT,
  appendComposerText,
  isTextAddToChatEvent,
} from "@/lib/textAddToChat.js";
import { appendContextBlock, buildTerminalContextBlock, hasTerminalTabDragPayload, readTerminalTabDragPayload } from "@/lib/terminalTabDrag.js";
import { appendWorkspaceFileMentionToComposer } from "@/lib/workspaceFileComposer.js";
import { readSessionTabDragPayload, SESSION_TAB_DRAG_MIME, sessionReferenceDropText } from "@/lib/sessionTabDrag.js";
import type { ModelSelectionView } from "@orvlet/services";
import type { ModelSelectionState } from "@/hooks/useModelSelectionView.js";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import {
  resolveComposerAutoFocus,
  type ComposerAutoFocusOptions,
} from "@/v4/composer/composerAutoFocus.js";
import {
  composerDraftRestoreTargetKey,
  shouldApplyScheduledDraftRestore,
  shouldRestoreComposerDraft,
} from "@/v4/composer/composerDraftRestoreTarget.js";
import { V4_DRAFT_SCOPE_ROOT, type V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import {
  resolveOppositeFollowupDelivery,
  resolveFollowupModifierTooltip,
  shouldEnableModifiedEnterSubmit,
  shouldReverseFollowupDeliveryForPointer,
} from "@/v4/composer/followupModeSettings.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { usePrimaryFollowupModifier } from "@/v4/composer/usePrimaryFollowupModifier.js";
import { consumeV4ComposerDraftWorkspaceTransferRequest } from "@/v4/composer/composerDraftWorkspaceTransfer.js";
import { useComposerAttachments } from "@/v4/composer/useComposerAttachments.js";
import { composerImageNotice } from "@/v4/composer/composerImageNotice.js";
import { FailedAttachmentsBanner } from "@/v4/composer/FailedAttachmentsBanner.js";
import { AttachmentPrivacyNotice } from "@/v4/composer/AttachmentPrivacyNotice.js";
import { useWorkflowPromptSizeGate } from "@/v4/composer/useWorkflowPromptSizeGate.js";
import { WorkflowPromptSizeNotice } from "@/v4/composer/WorkflowPromptSizeNotice.js";
import { MagicKeywordChipRow, useMagicKeywords } from "@/v4/composer/MagicKeywordChipRow.js";
import { TurnToolWithholdingChip } from "@/v4/composer/TurnToolWithholdingChip.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import {
  resolveWorkflowPromptSizeNotice,
  WORKFLOW_BACKED_COMMAND_NAMES,
} from "@/v4/workflowPromptSize.js";
import { SketchEditorDialog, type SketchEditorTarget } from "@/v4/composer/SketchEditorDialog.js";
import { resolveFailedAttachmentActions } from "@/v4/composer/failedAttachments.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { CodeCommentAttachmentChip } from "@/v4/composer/CodeCommentAttachmentChip.js";
import { removeCodeCommentPreview } from "@/v4/composer/codeCommentPreviewSync.js";
import {
  countComposerPromptContexts,
  serializeComposerPromptContexts,
} from "@/v4/composer/composerPromptContexts.js";
import { useCodeCommentContexts } from "@/v4/composer/useCodeCommentContexts.js";
import { isWebElementContextCurrent } from "@/lib/webElementContext.js";
import { useWebElementContexts } from "@/v4/composer/useWebElementContexts.js";
import { useAppWindowContexts } from "@/v4/composer/useAppWindowContexts.js";
import { usePptxElementReferences } from "@/v4/composer/usePptxElementReferences.js";
import { PptxElementReferenceChip } from "@/v4/composer/PptxElementReferenceChip.js";
import { useOpenPptxElementReference } from "@/v4/composer/useOpenPptxElementReference.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { pasteConversationSelections } from "@/lib/conversationSelectionReference.js";
import { useConversationSelectionReferences } from "@/v4/composer/useConversationSelectionReferences.js";
import { ConversationBackgroundWorkTrigger } from "@/v4/composer/ConversationBackgroundWorkTrigger.js";
import { V4ComposerToolSettings } from "@/v4/composer/V4ComposerToolSettings.js";
import { V4ComposerComputerUseEntry } from "@/v4/composer/V4ComposerComputerUseEntry.js";
import { V4ComposerDesignEntry, seedDesignCommand } from "@/v4/composer/V4ComposerDesignEntry.js";
import { V4ComposerConnectorsMenu } from "@/v4/composer/V4ComposerConnectorsMenu.js";
import { V4ComposerGoogleFileMenu } from "@/v4/composer/V4ComposerGoogleFileMenu.js";
import { V4ComposerDictationButton } from "@/v4/composer/V4ComposerDictationButton.js";
import { V4ComposerSkillsButton } from "@/v4/composer/V4ComposerSkillsButton.js";
import { V4ComposerVoiceModeButton } from "@/v4/composer/V4ComposerVoiceModeButton.js";
import { useVoiceModeControls } from "@/lib/voiceModeRegistry.js";
import { V4ComposerAgentProfilePicker } from "@/v4/composer/V4ComposerAgentProfilePicker.js";
import { V4ComposerPermissionProfilePicker } from "@/v4/composer/V4ComposerPermissionProfilePicker.js";
import { V4ComposerFolderScope } from "@/v4/composer/V4ComposerFolderScope.js";
import { createComposerFolderScopeTextStore } from "@/v4/composer/composerFolderScopeTextStore.js";

const EMPTY_DISABLED_MCP_SERVERS: readonly string[] = [];
const EMPTY_BACKGROUND_WORKS: readonly never[] = [];
import {
  V4ComposerExternalAgentPicker,
  V4ComposerExternalAgentUsage,
} from "@/v4/composer/V4ComposerExternalAgentPicker.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { toast } from "@/components/ui/toast.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import { getPeerDraftEntry, peerDraftKey } from "@/v4/composer/peerDraftMachine.js";
import { LOCAL_PLACEMENT_ID } from "@orvlet/shared/peer-environments";
import { CommandSandboxStatusChip } from "@/components/CommandSandboxStatusChip.js";
import { AlwaysInstructionsChip } from "@/components/AlwaysInstructionsChip.js";
import {
  V4ComposerModeSwitch,
  V4ComposerModelControls,
  type ModelSelectionSource,
} from "@/v4/composer/V4ComposerToolbar.js";
import {
  resolveV4ComposerConfigPickerState,
  type V4ComposerConfigPicker,
} from "@/v4/composer/configPickerState.js";
import { useComposerMenuShortcuts } from "@/v4/composer/composerMenuShortcuts.js";
import { TOGGLE_COMPOSER_SHELL_MODE_EVENT, useComposerLocationShortcuts } from "@/v4/composer/composerLocationShortcuts.js";
import { V4ComposerShellModeButton } from "@/v4/composer/V4ComposerShellModeButton.js";
import {
  COMPOSER_OPTIONS_TOOLBAR_VARIANT_SLOT,
  ComposerOptionsRow,
  ComposerOptionsSection,
  V4ComposerOptions,
} from "@/v4/composer/V4ComposerOptions.js";
import { WebElementContextAttachmentChip } from "@/v4/composer/WebElementContextAttachmentChip.js";
import { AppWindowContextAttachmentChip } from "@/v4/composer/AppWindowContextAttachmentChip.js";
import { ConversationSelectionReferenceChip } from "@/v4/composer/ConversationSelectionReferenceChip.js";
import { IdeContextChip } from "@/v4/composer/IdeContextChip.js";
import { useComposerIdeContext } from "@/v4/composer/useComposerIdeContext.js";
import { McpAppContextChip } from "@/v4/composer/McpAppContextChip.js";
import {
  mcpAppContextBudgetRefusal,
  useComposerMcpAppContext,
} from "@/v4/composer/useComposerMcpAppContext.js";
import type { AttachmentPutFn } from "@/v4/composer/attachmentUpload.js";
import { isOutputControlCommand, type JsonSchemaObject } from "@orvlet/shared/run-output";
import { ComposerOutputSchemaDialog } from "@/v4/composer/ComposerOutputSchemaDialog.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { ComposerTaskPresetNote } from "@/v4/composer/ComposerTaskPresetNote.js";
import { useComposerTaskPreset } from "@/v4/composer/useComposerTaskPreset.js";
import { useComposerExternalEditor } from "@/v4/composer/useComposerExternalEditor.js";
import { LocalFileActionsMenu } from "@/components/LocalFileActionsMenu.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useScreenRegionAddAction } from "@/v4/composer/useScreenRegionAddAction.js";
import { readDraftAgentProfileId } from "@/store/draftAgentProfileStore.js";
import { readDraftPermissionProfile } from "@/store/draftPermissionProfileStore.js";
import {
  clearTurnToolWithholding,
  readTurnToolWithholding,
  setTurnToolWithholding,
  useTurnToolWithholdingStore,
} from "@/v4/composer/turnToolWithholdingStore.js";
import { TaskFanOutDialog } from "@/v4/fan-out/TaskFanOutDialog.js";
import {
  buildFanOutModelEntries,
  createFanOutBatchId,
  selectedModelsForSend,
  type FanOutDraftSnapshot,
} from "@/v4/fan-out/multiModelSelection.js";
import { useMultiModelSelectionStore } from "@/store/multiModelSelectionStore.js";
import { StaleComposerNotice } from "@/v4/composer/StaleComposerNotice.js";

const MODEL_SELECTION_LOADING_STATE: ModelSelectionState = { status: "loading" };

export interface ConversationComposerSendOptions {
  /** Configuration copied when Send is clicked; null means no selection was made and the host does not have to follow the session. */
  submission?: ComposerSubmissionConfig | null;
  outputSchema?: JsonSchemaObject;
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend";
  /** Send confirmation box shown when the pending thread ID is opened; the CLI uses it to stop cross-session continuation. */
  expectedHeldQueueItemIds?: readonly string[];
  /** Attachment command: the attachment has been referenced (host passed); AttachmentRef is sent via v4 sendText/createSession. */
  attachments?: AttachmentRef[];
  selectedDesign?: DesignImplementationSelection;
  /** Number of attachments in the prompt text; used to block misuse of local /goal commands. */
  contextAttachmentCount?: number;
  /** One-time submit override for this busy input, without changing the session preference. */
  requestedDelivery?: "startNow" | "queue" | "guide";
  /** New-task composer only: start the task without opening it (specs/task-quick-actions.md §9). */
  background?: boolean;
}

export type ConversationComposerSendResult = "sent" | "blocked" | "confirmationRequired";
interface ExternalTextInsertRequest {
  requestId: number;
  text: string;
  mention?: ComposerMentionPrefill;
  mode?: "replace" | "prepend-if-missing";
  /** Quick Entry (specs/desktop-windows.md): send once the composer can send. */
  submit?: boolean;
}

/** How long a Quick Entry text waits for the draft composer to be ready before it is left for the user. */
const EXTERNAL_AUTO_SUBMIT_TIMEOUT_MS = 30_000;

function restorePersistedComposerDraftIntoInput({
  draft,
  inputApi,
  onEditorStateError,
}: {
  draft: Pick<V4ComposerDraft, "editorStateJson" | "mention" | "text">;
  inputApi: Pick<
    LexicalChatInputHandle,
    "getMarkdown" | "setEditorStateJson" | "setMention" | "setText"
  >;
  onEditorStateError?: (error: unknown) => void;
}): string {
  if (draft.editorStateJson) {
    try {
      inputApi.setEditorStateJson(draft.editorStateJson);
      return inputApi.getMarkdown();
    } catch (error) {
      onEditorStateError?.(error);
    }
  }
  if (draft.mention && draft.text.startsWith(draft.mention.markdown)) {
    // Restore structured mentions from shared draft state rather than relying solely on one-time
    // insert events, otherwise re-serializing to canonical form degrades mentions to plain text.
    inputApi.setMention(draft.mention, draft.text.slice(draft.mention.markdown.length));
    return draft.text;
  }
  inputApi.setText(draft.text);
  return draft.text;
}

function applyExternalTextInsertRequestToComposer({
  appliedRequestId,
  inputApi,
  request,
  requestFocus,
  scheduleDraftPersist,
  updateText,
}: {
  appliedRequestId: number | null;
  inputApi: Pick<
    LexicalChatInputHandle,
    | "getMarkdown"
    | "prependMentionIfMissing"
    | "setMention"
    | "setText"
    | "setTextWithPluginMentions"
  > | null;
  request: ExternalTextInsertRequest | null | undefined;
  requestFocus: () => void;
  scheduleDraftPersist: () => void;
  updateText: (text: string) => void;
}): number | null {
  if (!request || request.requestId === appliedRequestId) {
    return appliedRequestId;
  }
  if (!inputApi) {
    return appliedRequestId;
  }
  if (request.mode === "prepend-if-missing" && request.mention) {
    if (!inputApi.prependMentionIfMissing(request.mention)) {
      return request.requestId;
    }
    // Bug cause: if the old stored prompt is restored after installation completes, clicking the prompt will overwrite the user's edits made during installation.
    // Node-level frontend retains the editor's current mentions and section structure, reading the canonical draft from the editor.
    updateText(inputApi.getMarkdown());
    scheduleDraftPersist();
    requestFocus();
    return request.requestId;
  }
  if (request.mention && request.text.startsWith(request.mention.markdown)) {
    // Reason: the store previously had only the canonical text, so Lexical cannot know that the initial link is a structured plugin mention.
    // The request also carries display-only node data; sending and rendering fact sources still use the original request.text.
    inputApi.setMention(request.mention, request.text.slice(request.mention.markdown.length));
  } else if (request.text.includes("](plugin://")) {
    // Recommended tasks can combine multiple plugins in the original text, creating real reference nodes at the original positions.
    inputApi.setTextWithPluginMentions(request.text);
  } else {
    inputApi.setText(request.text);
  }
  updateText(request.text);
  scheduleDraftPersist();
  requestFocus();
  return request.requestId;
}

export interface ComposerRestoreRequest {
  requestId: number;
  sessionId: string;
  workspaceKey: string;
  inputKind: "sendText" | "sendGoalCommand";
  text: string;
  attachments: readonly AttachmentRef[];
  config?: Pick<V4ComposerDraft, "mode" | "planEnabled" | "modelSelection">;
}

function applyComposerRestoreRequestToComposer({
  appliedRequestId,
  currentSessionId,
  currentWorkspaceKey,
  hasDraftContent,
  inputApi,
  request,
  requestFocus,
  restoreSessionOwnedAttachments,
  restoreDraftConfig,
  scheduleDraftPersist,
  updateText,
}: {
  appliedRequestId: number | null;
  currentSessionId: string | null;
  currentWorkspaceKey: string;
  hasDraftContent: boolean;
  inputApi: Pick<LexicalChatInputHandle, "setText"> | null;
  request: ComposerRestoreRequest | null | undefined;
  requestFocus: () => void;
  restoreSessionOwnedAttachments: (attachments: readonly AttachmentRef[]) => boolean;
  restoreDraftConfig?: (config: NonNullable<ComposerRestoreRequest["config"]>) => void;
  scheduleDraftPersist: () => void;
  updateText: (text: string) => void;
}): number | null {
  if (!request || request.requestId === appliedRequestId) {
    return appliedRequestId;
  }
  if (
    request.sessionId !== currentSessionId ||
    request.workspaceKey !== currentWorkspaceKey ||
    hasDraftContent ||
    !inputApi
  ) {
    return appliedRequestId;
  }
  if (!restoreSessionOwnedAttachments(request.attachments)) {
    return appliedRequestId;
  }
  inputApi.setText(request.text);
  updateText(request.text);
  if (request.config) restoreDraftConfig?.(request.config);
  scheduleDraftPersist();
  requestFocus();
  return request.requestId;
}

function arePromptHistoryEntriesEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

export interface ConversationComposerProps {
  snapshot: ConversationSnapshot | null;
  /** Row 1664: the predicted next prompt shown as ghost text while the composer is empty. */
  nextPromptGhost?: { text: string; onAccept: () => void; onDismiss: () => void } | null;
  /** Connectors for this task (specs/composer-controls.md); absent where commands cannot reach a session. */
  onSetTaskMcpServerEnabled?: (server: string, enabled: boolean) => Promise<void>;
  /** Context size of this task (row 2624): tokens, or null for the model's own window. */
  onSetContextLimit?: (tokens: number | null) => Promise<void>;
  /** Session-owned priority service tier (specs/session-fast-mode.md). */
  onSetTaskFastMode?: (enabled: boolean) => void;
  /** Session-owned processing tier (specs/session-fast-mode.md). */
  onSetTaskServiceTier?: (selection: TaskServiceTierSelection) => void;
  /** Draft scope identifier (`sessionId`, or `null` for the `"__draft__"` scope). */
  sessionId?: string | null;
  /** Skill catalog authority (`prewarmSessionId` once prewarm completes) without altering task/draft identity. */
  skillCatalogSessionId?: string | null;
  /** True when composing a new-task draft before `createSession` has produced a live snapshot. */
  draftMode?: boolean;
  /** Renderer-side draft configuration overrides applied only in `draftMode` over late prewarm projections. */
  draftConfig?: Partial<SessionConfigState>;
  /** Draft state injected by SessionPane so production routes never mutate persisted drafts directly from the editor. */
  composerDraft: V4ComposerDraft;
  updateComposerContent: (
    content: Pick<V4ComposerDraft, "text" | "editorStateJson" | "mention">,
  ) => void;
  replaceComposerDraft: (draft: Omit<V4ComposerDraft, "updatedAt">) => void;
  /** Whether the composer can currently assemble a complete submission config (false when model/reasoning is incomplete). */
  submissionReady?: boolean;
  createSubmissionFromComposer?: () => ComposerSubmissionConfig | null;
  externalPlanSupported?: boolean;
  /** A ghost control the host places in the card's toolbar row (the "Ask other AIs" chip). */
  toolbarExtraAction?: ReactNode;
  /**
   * Optional context header (workspace selector and Git branch switcher) rendered above the editor
   * in draft mode; omitted once a session has been created.
   */
  contextHeader?: ReactNode;
  /** Optional content rendered cleanly below the composer card (e.g. draft starter prompt chips). */
  footerContent?: ReactNode;
  /** Legacy centered presentation flag; the surrounding dock owns the shared responsive width. */
  centered?: boolean;
  /**
   * Active v4 bottom-dock blocking interaction ID. When set, the composer stays mounted (visually
   * and accessibly hidden) so the draft, attachments, and editor state are preserved.
   */
  blockingRequestId?: string | null;
  disabled?: boolean;
  /**
   * Automatically focus the input when creating a new task, switching sessions, or dismissing overlays
   * (enabled by default). In split-pane layouts, only the focused pane enables auto-focus.
   */
  autoFocusEnabled?: boolean;
  /** Absolute workspace path for this composer. */
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Model selection view provided by SessionPane from the target host; composer does not resolve hosts directly. */
  modelSelectionView?: ModelSelectionView | null;
  modelSelectionState?: ModelSelectionState;
  /** Retry callback for reloading model selection state after an initial fetch failure. */
  modelSelectionReload?: () => void;
  /** Prewarmed draft session ID used to stage attachment uploads before the task is created. */
  attachmentSessionId?: string | null;
  attachmentPut: AttachmentPutFn;
  onRuntimeRestart?: (listener: () => void) => () => void;
  /** Preferred runtime lifecycle callback exposed by transports, superseding `onRuntimeRestart`. */
  onRuntimeLifecycle?: (listener: (state: "available" | "unavailable") => void) => () => void;
  provider?: OrvletProvider;
  isLocalCommand?: (text: string, hasAttachmentsOrContext: boolean) => boolean;
  onLocalCommand?: (text: string, hasAttachmentsOrContext: boolean) => LocalComposerCommandResult;
  onSendText: (
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult | void>;
  /** Notifies the parent component whenever composer text changes (used by `editUserQuery`). */
  onTextChange?: (text: string) => void;
  /** Reports composer occupancy (text and uploading/ready attachments) to queue withdrawal admission checks. */
  onDraftStateChange?: (state: { hasContent: boolean; busy: boolean }) => void;
  onStop: () => void;
  /** Stop was pressed and the run has not ended yet (specs/stop.md, "Feedback"); shows "Stopping…". */
  stopRequested?: boolean;
  /** Selects a model (`providerId/modelId`) using the host's latest projected configuration. */
  onSelectModel: (
    provider: string,
    model: string,
    sourceModel: ModelSelectionSource | null,
  ) => void;
  /** Selects reasoning depth while passing the visible model context so stale responses do not revert to another model. */
  onSelectThought: (thought: string, modelContext: { provider: string; model: string }) => void;
  /** The task's advisor model (specs/advisor-model.md); absent for drafts and external agents. */
  onSetAdvisorModel?: (choice: { providerId: string; modelId: string } | null) => void;
  /** Subagent delegation mode of the task (row 1787); absent while the task is a draft. */
  onSetSubagentDelegation?: (mode: SubagentDelegationMode) => Promise<boolean>;
  /** Model routing and review loops (specs/model-routing-and-review-loops.md); absent for drafts and external agents. */
  onSetTaskRouting?: (routing: TaskRouting | null) => void;
  onSwitchMode: (mode: string) => void;
  /** Opens the current session's background-work status panel. */
  onOpenRunningBackgroundWorks?: () => void;
  /**
   * Destination when clicking the background-work trigger: `"workflow-run"` navigates directly to
   * the sole running workflow details page; `"panel"` (default) opens the status capsule.
   */
  backgroundWorkOpenTarget?: "panel" | "workflow-run" | "background-tasks";
  runningSubagentCount?: number;
  /** Workspace recovery handler invoked when choosing a custom provider after `prepare`/`configOptions` fails. */
  onRecoverCustomModelSelection?: (
    value: string,
    sourceModel: ModelSelectionSource | null,
  ) => Promise<void> | void;
  /** Dispatches a `/compact` command from the context-usage panel to the host. */
  onSendCompressionCommand?: (command: string) => void;
  /** Session-level v4 error (`snapshot.control.lastError`) displayed above the composer. */
  error?: OrvletUiError | null;
  onDismissError?: () => void;
  /** Navigates to model settings when no model is available; injected by SessionPane to avoid direct tab mutations. */
  onOpenModelSettings?: () => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  /**
   * Whether this composer listens to global add-to-chat events (such as workspace file-tree actions).
   * Only the focused pane should enable this in split-screen mode so one action never targets two panes.
   */
  listenAddToChatEvents?: boolean;
  /**
   * External one-time text insertion request (for example, example prompts).
   * `requestId` ensures identical text requested twice in succession still triggers insertion.
   */
  externalTextInsertRequest?: ExternalTextInsertRequest | null;
  onExternalTextInsertApplied?: (requestId: number) => void;
  /**
   * Restores a reclaimed or edited prompt into the composer after a delete ACK.
   * `requestId` plus session/workspace binding ensures idempotent restoration into the intended task only.
   */
  composerRestoreRequest?: ComposerRestoreRequest | null;
  onComposerRestoreApplied?: (requestId: number) => void;
  /** Disables `/goal` commands in side/subscreen sessions (also rejected at the protocol layer). */
  suppressGoalCommands?: boolean;
  /** App-local slash commands (such as `/side`) injected by SessionPane. */
  appSlashCommands?: readonly AppSlashCommand[];
  /** Add the workspace diagnostics pin from the composer's + menu (specs/composer-context-pins.md). */
  onPinDiagnostics?: () => void;
  /** Add a test-log pin from the composer's + menu; present only while a test run exists. */
  onPinTestLog?: () => void;
  /** Exposes the composer's drop-target controller to the surrounding conversation pane and header. */
  onDropTargetControllerChange?: (controller: ConversationDropTargetController | null) => void;
}

function formatAttachmentLineCount(attachment: ChatComposerAttachment, locale: string): string {
  const formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  return formatter.format(typeof attachment.lineCount === "number" ? attachment.lineCount : 0);
}

function ConversationComposerImpl({
  snapshot,
  nextPromptGhost = null,
  onSetTaskMcpServerEnabled,
  onSetContextLimit,
  onSetTaskFastMode,
  onSetTaskServiceTier,
  sessionId = null,
  skillCatalogSessionId = sessionId,
  draftMode = false,
  draftConfig,
  composerDraft,
  updateComposerContent,
  replaceComposerDraft,
  submissionReady = true,
  createSubmissionFromComposer,
  externalPlanSupported = false,
  toolbarExtraAction,
  contextHeader,
  footerContent,
  blockingRequestId = null,
  disabled: disabledProp = false,
  autoFocusEnabled = true,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  modelSelectionView = null,
  modelSelectionState = MODEL_SELECTION_LOADING_STATE,
  modelSelectionReload,
  attachmentSessionId = null,
  attachmentPut,
  onRuntimeRestart,
  onRuntimeLifecycle,
  provider,
  isLocalCommand,
  onLocalCommand,
  onSendText,
  onTextChange,
  onDraftStateChange,
  onStop,
  stopRequested = false,
  onSelectModel,
  onSelectThought,
  onSetAdvisorModel,
  onSetSubagentDelegation,
  onSetTaskRouting,
  onSwitchMode,
  onOpenRunningBackgroundWorks,
  backgroundWorkOpenTarget = "panel",
  runningSubagentCount = 0,
  onRecoverCustomModelSelection,
  onSendCompressionCommand,
  error,
  onDismissError,
  onOpenModelSettings,
  onOpenCodeViewer,
  listenAddToChatEvents = true,
  externalTextInsertRequest = null,
  onExternalTextInsertApplied,
  composerRestoreRequest = null,
  onComposerRestoreApplied,
  suppressGoalCommands = false,
  appSlashCommands,
  onPinDiagnostics,
  onPinTestLog,
  onDropTargetControllerChange,
}: ConversationComposerProps) {
  const { intl, locale } = useOrvletIntl();
  const services = useOptionalServices();
  const draftScopeId = sessionId ?? V4_DRAFT_SCOPE_ROOT;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const draftFocusVersion = useOrvletSessionStore(
    (state) => state.getWorkspaceState(workspacePath, workspaceIdentity).draftFocusVersion,
  );
  const outputSchemaScope = JSON.stringify([workspaceKey, sessionId, remoteSessionId, sessionId === null ? draftFocusVersion : null]);
  const [outputSchemaDraft, setOutputSchemaDraft] = useState<{ scope: string; schema: JsonSchemaObject } | null>(null);
  const [outputSchemaEditorScope, setOutputSchemaEditorScope] = useState<string | null>(null);
  const outputSchema = outputSchemaDraft?.scope === outputSchemaScope ? outputSchemaDraft.schema : null;
  const updateOutputSchema = useCallback((schema: JsonSchemaObject | null) => {
    setOutputSchemaDraft(schema ? { scope: outputSchemaScope, schema } : null);
  }, [outputSchemaScope]);
  useEffect(() => {
    setOutputSchemaDraft((draft) => draft?.scope === outputSchemaScope ? draft : null);
    setOutputSchemaEditorScope((scope) => scope === outputSchemaScope ? scope : null);
  }, [outputSchemaScope]);
  const peerPlatform = useOptionalPlatform();
  // A chat being moved to the Trash takes no input (specs/recoverable-deletes.md).
  const movingToTrash = useTaskDeleting(sessionId ? taskDeletionKey({ workspacePath, workspaceIdentity, taskId: sessionId }) : null);
  const disabled = disabledProp || movingToTrash;
  const [enablingInlinePcc, setEnablingInlinePcc] = useState(false);
  const configPickerScopeKey = `${workspaceKey}\0${draftScopeId}`;
  // An external agent brings its own model and mode (specs/external-agents.md): the draft's choice or
  // the task's binding hides Orvlet's model, mode, profile, Computer Use and sandbox controls.
  const externalAgentDraftChosen = useDraftExternalAgentStore((state) =>
    Boolean(state.byWorkspaceKey[workspaceIdentity?.trim() || workspacePath]),
  );
  const sessionExternalAgent = snapshot?.config.externalAgent;
  const externalAgentActive =
    sessionId === null || sessionId === undefined
      ? externalAgentDraftChosen
      : resolveSessionAi(snapshot?.config).ai.runner !== "orvlet";
  // Row 3098: an agent whose approvals follow the task's permission mode (an opt-in in Settings → Coding agents)
  // gets the permission control back, because the mode now decides what it may do without asking.
  const draftExternalAgentId = useDraftExternalAgentStore((state) => state.byWorkspaceKey[workspaceIdentity?.trim() || workspacePath]?.agentId);
  const modeApprovalCatalog = useExternalAgentCatalog({ workspacePath: workspacePath ?? null, workspaceIdentity: workspaceIdentity ?? null });
  const externalAgentFollowsMode =
    externalAgentActive && modeApprovalCatalog.modeApprovals[sessionExternalAgent?.id ?? draftExternalAgentId ?? ""] === true;
  // Row 3096: the composer's read-only view of the bound agent's current catalog. A binding or
  // generation change replaces it; an empty list removes the agent group and skill entries.
  const externalAgentComposerCatalog = useMemo<ExternalAgentComposerCatalog | undefined>(() => {
    if (!sessionExternalAgent?.commands?.length) return undefined;
    return {
      id: sessionExternalAgent.id,
      title: sessionExternalAgent.title,
      ...(sessionExternalAgent.bindingGeneration !== undefined
        ? { bindingGeneration: sessionExternalAgent.bindingGeneration }
        : {}),
      commands: sessionExternalAgent.commands,
    };
  }, [sessionExternalAgent]);
  const [text, setText] = useState("");
  const [largeTaskOffer, setLargeTaskOffer] = useState<LargeTaskClassification | null>(null);
  const largeTaskChoiceRef = useRef<"plan" | "chat" | null>(null);
  useEffect(() => setLargeTaskOffer(null), [text]);
  const [pending, setPending] = useState(false);
  // Row 2698: shell mode prefixes the next message with `!` at send time (see submit).
  const [shellMode, setShellMode] = useState(false);
  const shellModeRef = useRef(false);
  shellModeRef.current = shellMode;
  // The delegation mode applied from this picker (row 1787): runtime state that no event reports, so the pick is kept here per task.
  const [delegationPick, setDelegationPick] = useState<{ sessionId: string | undefined; mode: SubagentDelegationMode } | null>(null);
  const delegationChosen = delegationPick && delegationPick.sessionId === sessionId ? delegationPick.mode : undefined;
  const [configPickerState, setConfigPickerState] = useState<{
    scopeKey: string;
    activePicker: V4ComposerConfigPicker | null;
  }>(() => ({
    scopeKey: configPickerScopeKey,
    activePicker: null,
  }));
  // SessionPane reuses this composer instance across task/draft switches, so an open picker would
  // carry over into the next scope. Reset picker state synchronously on scope change to prevent a
  // single-frame menu flash, and ignore late close events from the previous Radix portal.
  if (configPickerState.scopeKey !== configPickerScopeKey) {
    setConfigPickerState({
      scopeKey: configPickerScopeKey,
      activePicker: null,
    });
  }
  const activeConfigPicker =
    configPickerState.scopeKey === configPickerScopeKey ? configPickerState.activePicker : null;
  // `/model <text>` (row 2233): the picker's search starts with this text, then it is consumed.
  const [modelPickerInitialSearch, setModelPickerInitialSearch] = useState<string | undefined>(undefined);
  const handleConfigPickerOpenChange = useCallback(
    (picker: V4ComposerConfigPicker, open: boolean) => {
      // Because composer popovers restore pointer-events for the navigation rail, multiple Radix
      // modal pickers can race on the same pointerdown without dismissing the previous layer cleanly.
      // Only allow a closing callback to clear its own picker so a late close cannot dismiss a newly opened sibling.
      setConfigPickerState((current) => {
        if (current.scopeKey !== configPickerScopeKey) {
          return current;
        }
        return {
          scopeKey: current.scopeKey,
          activePicker: resolveV4ComposerConfigPickerState(current.activePicker, picker, open),
        };
      });
    },
    [configPickerScopeKey],
  );
  const [heldQueueConfirmation, setHeldQueueConfirmation] = useState<{
    queueItemIds: readonly string[];
    requestedDelivery?: "startNow" | "queue" | "guide";
  } | null>(null);
  const [sendTooltipOpen, setSendTooltipOpen] = useState(false);
  // Read the latest text and pending flags through refs in `submit` to avoid recreating callbacks on every keystroke.
  const textRef = useRef("");
  const contentRevisionRef = useRef(0);
  const pendingRef = useRef(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const inputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const primaryModifierPressed = usePrimaryFollowupModifier();
  const appleKeyboardPlatform = isAppleKeyboardPlatform();
  const enterSubmits = true;
  const sendShortcut = resolveChatEnterShortcut({ enterSubmits });
  const updateText = useCallback(
    (next: string) => {
      textRef.current = next;
      contentRevisionRef.current += 1;
      advanceComposerDraftRevision(workspacePath, workspaceIdentity);
      setText(next);
      onTextChange?.(next);
    },
    [onTextChange, workspaceIdentity, workspacePath],
  );

  // Row 2142: while the user types, prefill the finished words of this draft through the running
  // engine. It is background work: debounced, never awaited, never surfaced as an error.
  const draftMessages = useMemo(
    () => draftConversationMessages(snapshot?.rows.window ?? []),
    [snapshot],
  );
  // Row 2142: the task's running agent is the only place the exact rendered prefix (system prompt,
  // tools, conversation) exists, so the draft goes through it first; Main's visible-text read-ahead
  // stays as the fallback for a task that has no agent request yet.
  const draftReadAheadService = useMemo<DraftReadAheadService | undefined>(() => {
    const agent = services?.orvletAgentService;
    const fallback = services?.providerSettingsService;
    if (!agent?.draftReadAhead && !fallback) return undefined;
    return {
      draftOrvletEngineReadAhead: async (request) => {
        if (agent?.draftReadAhead) {
          const result = await agent
            .draftReadAhead({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(remoteSessionId ? { remoteSessionId } : {}),
              sessionId: request.sessionId,
              model: request.model,
              draft: request.draft,
            })
            .catch(() => undefined);
          if (result?.outcome === "prefilled") return result.receipt;
        }
        if (!fallback) throw new Error("No draft read-ahead surface is available.");
        return fallback.draftOrvletEngineReadAhead(request);
      },
    };
  }, [services, workspacePath, workspaceIdentity, remoteSessionId]);
  const composerReadAhead = useDraftReadAhead({
    text,
    messages: draftMessages,
    conversationKey: snapshot ? `${snapshot.logEpoch}:${snapshot.seq}` : "",
    model: snapshot?.config.model ?? "",
    sessionId: sessionId ?? "",
    enabled: !disabled && !pending && !externalAgentActive && snapshot !== undefined,
    ...(draftReadAheadService ? { service: draftReadAheadService } : {}),
  });

  // ── Attachments (picker, paste, drag-and-drop, whiteboard, previews, and guards) ──
  const attachmentsApi = useComposerAttachments({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    scopeId: draftScopeId,
    attachmentSessionId,
    attachmentPut,
    onRuntimeRestart,
    onRuntimeLifecycle,
    disabled,
    getDraftLength: () => textRef.current.length,
    listenAddToChatEvents: listenAddToChatEvents && !disabled,
  });
  useEffect(() => {
    if (disabled || !sessionId) return;
    return addTaskWorkbenchActionListener(
      { sessionId, workspacePath, workspaceIdentity, remoteSessionId },
      (action, _mention, source) => {
        if (action === "attach-source") {
          return source ? attachmentsApi.addSessionOwnedAttachment(source) : false;
        }
        if (action !== "attach") return false;
        attachmentsApi.openAttachmentPicker();
        return true;
      },
    );
  }, [
    attachmentsApi.addSessionOwnedAttachment,
    attachmentsApi.openAttachmentPicker,
    disabled,
    remoteSessionId,
    sessionId,
    workspaceIdentity,
    workspacePath,
  ]);
  // Window-level dragover highlights the entire conversation pane and draft header; workspace file
  // payloads take precedence over OS file attachments.
  const { externalFileDragging, workspaceFileDragging } = usePromptEditorDragState({
    enableExternalFileDrop: true,
    enableWorkspaceFileDrop: true,
  });
  const handleConversationDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (
        Array.from(event.dataTransfer.types).includes(SESSION_TAB_DRAG_MIME) || // Row 2371: a dragged session becomes a reference.
        hasTerminalTabDragPayload(event.dataTransfer)
      ) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        return;
      }
      attachmentsApi.handleDragOverComposer(event);
    },
    [attachmentsApi.handleDragOverComposer],
  );
  const handleConversationDragLeave = useCallback(
    (event: DragEvent<HTMLElement>) => {
      attachmentsApi.handleDragLeaveComposer(event);
    },
    [attachmentsApi.handleDragLeaveComposer],
  );
  const handleConversationDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const sessionPayload = readSessionTabDragPayload(event.dataTransfer);
      if (sessionPayload) {
        // Row 2371: insert a task:// reference the agent reads through ReadSessionContext; never an upload.
        event.preventDefault();
        event.stopPropagation();
        const current = inputApiRef.current?.getMarkdown() ?? textRef.current;
        const reference = sessionReferenceDropText(current, sessionPayload, workspaceIdentity?.trim() || workspacePath);
        if (reference === null) {
          toast("That session belongs to another workspace, so it cannot be referenced here.");
          return;
        }
        updateText(`${current}${reference}`);
        inputApiRef.current?.appendText(reference);
        inputApiRef.current?.focus();
        return;
      }
      const terminalPayload = readTerminalTabDragPayload(event.dataTransfer);
      if (terminalPayload) {
        // A terminal tab hands the agent its recent output as context (row 2686); the terminal keeps running.
        event.preventDefault();
        const block = buildTerminalContextBlock(terminalPayload);
        if (block) {
          // Same two steps as the session reference above: the draft state, then the editor itself.
          const current = inputApiRef.current?.getMarkdown() ?? textRef.current;
          const next = appendContextBlock(current, block);
          updateText(next);
          inputApiRef.current?.appendText(next.slice(current.length));
          inputApiRef.current?.focus();
        } else {
          toast("That terminal has no output to share yet.");
        }
        return;
      }
      const workspaceFilePayload = readWorkspaceFileDragPayload(event.dataTransfer);
      if (workspaceFilePayload) {
        // Workspace file-tree drags insert a file mention rather than entering the OS file upload pipeline.
        event.preventDefault();
        attachmentsApi.handleDropComposer(event);
        appendWorkspaceFileMentionToComposer({
          inputApiRef,
          currentMarkdown: inputApiRef.current?.getMarkdown() ?? textRef.current,
          payload: workspaceFilePayload,
          workspacePath,
          workspaceIdentity,
          onTextChange: updateText,
        });
        return;
      }
      attachmentsApi.handleDropComposer(event);
    },
    [attachmentsApi.handleDropComposer, updateText, workspaceIdentity, workspacePath],
  );
  const conversationDragKind = workspaceFileDragging
    ? "workspace"
    : externalFileDragging
      ? "attachment"
      : (attachmentsApi.composerDragKind ??
        (attachmentsApi.isDraggingOverComposer ? "attachment" : null));
  const dropTargetController = useMemo<ConversationDropTargetController>(
    () => ({
      active: conversationDragKind !== null,
      kind: conversationDragKind,
      onDragOver: handleConversationDragOver,
      onDragLeave: handleConversationDragLeave,
      onDrop: handleConversationDrop,
    }),
    [
      conversationDragKind,
      handleConversationDragLeave,
      handleConversationDragOver,
      handleConversationDrop,
    ],
  );
  useEffect(() => {
    onDropTargetControllerChange?.(dropTargetController);
    return () => onDropTargetControllerChange?.(null);
  }, [dropTargetController, onDropTargetControllerChange]);
  const [attachmentPreviewIndex, setAttachmentPreviewIndex] = useState(0);
  const [attachmentPreviewOpen, setAttachmentPreviewOpen] = useState(false);
  const [pdfAttachmentPreview, setPdfAttachmentPreview] =
    useState<ChatMediaAttachmentPreviewTarget | null>(null);
  const [pdfAttachmentPreviewOpen, setPdfAttachmentPreviewOpen] = useState(false);
  const attachmentPreviewTitle = intl.formatMessage({
    id: "chat.attachments.preview.open",
  });
  const videoAttachmentPreviewTitle = intl.formatMessage({
    id: "chat.attachments.preview.openVideo",
  });
  const hasAttachments = attachmentsApi.hasAttachments;
  const {
    contexts: webElementContexts,
    hasContexts: hasWebElementContexts,
    removeContext: removeWebElementContext,
    clearContexts: clearWebElementContexts,
    getContexts: getWebElementContexts,
    replaceContexts: replaceWebElementContexts,
  } = useWebElementContexts({
    workspacePath,
    workspaceIdentity,
    // While waiting for a queue-withdrawal ACK, the composer is disabled; block add-to-chat context
    // writes during that window so a new draft cannot be mutated before withdrawal completes.
    listenAddToChatEvents: listenAddToChatEvents && !disabled,
    scopeId: draftScopeId,
  });
  // Row 3151 (specs/appshots.md, "Include app text"): an Appshot's captured window text arrives as
  // an inspectable chip beside the image; the send serializes it into the prompt.
  const {
    contexts: appWindowContexts,
    removeContext: removeAppWindowContext,
    clearContexts: clearAppWindowContexts,
    getContexts: getAppWindowContexts,
    replaceContexts: replaceAppWindowContexts,
  } = useAppWindowContexts({
    listenAddToChatEvents: listenAddToChatEvents && !disabled,
    scopeId: draftScopeId,
  });
  const {
    references: pptxElementReferences,
    hasReferences: hasPptxElementReferences,
    removeReference: removePptxElementReference,
    clearReferences: clearPptxElementReferences,
  } = usePptxElementReferences({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    listenAddToChatEvents: listenAddToChatEvents && !disabled,
    scopeId: draftScopeId,
  });
  const openPptxElementReference = useOpenPptxElementReference({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    onOpenCodeViewer,
  });
  const {
    references: conversationSelectionReferences,
    limitReason: conversationSelectionLimitReason,
    removeReference: removeConversationSelectionReference,
    clearReferences: clearConversationSelectionReferences,
  } = useConversationSelectionReferences({ sessionId, workspaceKey });
  const hasConversationSelectionReferences = conversationSelectionReferences.length > 0;
  // Context shared by an IDE companion (specs/ide-companion.md); sent only when included.
  const ideContext = useComposerIdeContext({ workspaceKey, remote: Boolean(remoteSessionId) });
  // Context staged by this task's MCP Apps (specs/mcp-apps.md, row 1538); sent only when included.
  const mcpAppContext = useComposerMcpAppContext({ workspaceKey, remoteSessionId, sessionId });
  const hasIncludedIdeContext = ideContext.includedItems.length > 0;
  const hasIncludedMcpAppContext = mcpAppContext.includedItems.length > 0;

  // ── Per-session draft persistence (structured mentions preserved via editorStateJson) ──
  const draftScopeRef = useRef(draftScopeId);
  const draftTargetRef = useRef({
    workspacePath,
    workspaceIdentity,
    scopeId: draftScopeId,
  });
  const ownerDraftRef = useRef({
    draft: composerDraft,
    workspacePath,
    workspaceIdentity,
    scopeId: draftScopeId,
  });
  const draftPersistTimerRef = useRef<number | null>(null);
  const suppressDraftPersistRef = useRef(false);
  /** The workspace and draft scope whose saved draft was last restored into the editor. */
  const restoredDraftTargetRef = useRef<string | null>(null);
  /** Counts applied external text inserts (Move to runner, Quick Entry, suggested tasks). */
  const externalInsertRevisionRef = useRef(0);

  const snapshotDraftOfEditor = useCallback((): {
    text: string;
    editorStateJson?: string;
  } => {
    const currentText = textRef.current;
    let editorStateJson: string | undefined;
    try {
      const editorState = inputApiRef.current?.getEditorState();
      editorStateJson = editorState ? JSON.stringify(editorState.toJSON()) : undefined;
    } catch (error) {
      logger.warn(`[v4-composer] Failed to serialize draft editorState: ${String(error)}`);
    }
    return currentText.trim()
      ? { text: currentText, ...(editorStateJson ? { editorStateJson } : {}) }
      : { text: "" };
  }, []);

  const persistDraftNow = useCallback(
    (scopeId: string) => {
      if (suppressDraftPersistRef.current) return;
      const content = snapshotDraftOfEditor();
      if (scopeId === draftScopeRef.current) {
        updateComposerContent(content);
        return;
      }
    },
    [snapshotDraftOfEditor, updateComposerContent, workspaceIdentity, workspacePath],
  );

  const scheduleDraftPersist = useCallback(() => {
    if (typeof window === "undefined") return;
    if (draftPersistTimerRef.current !== null) {
      window.clearTimeout(draftPersistTimerRef.current);
    }
    draftPersistTimerRef.current = window.setTimeout(() => {
      draftPersistTimerRef.current = null;
      persistDraftNow(draftScopeRef.current);
    }, 350);
  }, [persistDraftNow]);

  // ── Auto-focus (new task, session switch, and mount) ──
  // Triggered by `draftFocusVersion` (Cmd/Ctrl+N and all new-task entry points), `sessionId`/`draftScopeId`
  // switches, and initial mount. When a connecting session temporarily disables the composer, defer
  // focus intent until the composer becomes enabled.
  const pendingFocusRef = useRef(false);
  // Marks programmatic focus (`flushPendingFocus`) so focus handlers can ignore non-user focus events.
  const programmaticFocusRef = useRef(false);
  // Tracks one-shot opposite-delivery submit intent from modified clicks; cleared on submit.
  const reversePointerDeliveryRef = useRef(false);
  const appliedComposerRestoreRequestRef = useRef<number | null>(null);
  const appliedExternalTextInsertRequestRef = useRef<number | null>(null);
  const pendingExternalAutoSubmitRef = useRef<{ text: string; expiresAt: number } | null>(null);
  const [externalAutoSubmitVersion, setExternalAutoSubmitVersion] = useState(0);
  // Read focus policy via ref so changes to `autoFocusEnabled`, `disabled`, or viewport size do not
  // re-run the scope-restore effect and overwrite the active draft.
  const focusOptsRef = useRef<ComposerAutoFocusOptions>({
    autoFocusEnabled,
    disabled,
    isMobileViewport: false,
  });
  focusOptsRef.current = {
    autoFocusEnabled,
    disabled,
    isMobileViewport: false,
  };
  const flushPendingFocus = useCallback(() => {
    if (!pendingFocusRef.current) return;
    if (resolveComposerAutoFocus(focusOptsRef.current) !== "focus-now") return;
    if (!inputApiRef.current) return;
    pendingFocusRef.current = false;
    // Programmatic focus fires the same DOM focus event as a user click; mark it here so
    // `handleEditorFocus` ignores programmatic focus on session switch or mount.
    programmaticFocusRef.current = true;
    // The Lexical root may mount one frame later, so schedule a fallback focus retry on the next frame.
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => inputApiRef.current?.focus());
    } else {
      inputApiRef.current.focus();
    }
  }, []);
  const requestComposerFocus = useCallback(() => {
    if (resolveComposerAutoFocus(focusOptsRef.current) === "skip") return;
    pendingFocusRef.current = true;
    flushPendingFocus();
  }, [flushPendingFocus]);

  // Wave 2D: Hover Reply inset quote cards, ask-first `@side-chat` chips, and `@model` override.
  const {
    quoteReplies,
    addQuoteReply,
    removeQuoteReply,
  } = useQuoteReplyContexts({
    workspaceKey,
    sessionId,
    enabled: listenAddToChatEvents && !disabled,
    onInserted: requestComposerFocus,
  });
  const hasQuoteReplies = quoteReplies.length > 0;
  const {
    sideChatReferences,
    addSideChatReference,
    removeSideChatReference,
  } = useSideChatReferences({
    workspacePath,
    workspaceIdentity,
    sessionId,
    enabled: listenAddToChatEvents && !disabled,
    onAdded: requestComposerFocus,
  });
  const hasSideChatReferences = sideChatReferences.length > 0;
  const {
    browserTabMentions,
    loadingBrowserTabIds,
    browserTabErrorById,
    addBrowserTabMention,
    removeBrowserTabMention,
    includeBrowserTabText,
  } = useBrowserTabMentions({
    workspaceKey,
    sessionId,
  });
  const hasBrowserTabMentions = browserTabMentions.length > 0;
  const [modelOverride, setModelOverride] = useState<ComposerModelOverride | null>(null);
  useEffect(() => {
    setModelOverride(null);
  }, [workspaceKey, sessionId]);

  const handleCodeCommentRemoved = useCallback(
    (comment: Parameters<typeof removeCodeCommentPreview>[0]) => {
      removeCodeCommentPreview(comment, services?.broadcastService);
    },
    [services?.broadcastService],
  );
  const {
    contexts: codeCommentContexts,
    hasContexts: hasCodeCommentContexts,
    removeContext: removeCodeCommentContext,
    clearContexts: clearCodeCommentContexts,
    getContexts: getCodeCommentContexts,
    replaceContexts: replaceCodeCommentContexts,
  } = useCodeCommentContexts({
    // While waiting for a queue-withdrawal ACK, the composer is disabled; apply the same add-to-chat guard.
    listenAddToChatEvents: listenAddToChatEvents && !disabled,
    onContextRemoved: handleCodeCommentRemoved,
    requestFocus: requestComposerFocus,
    scopeKey: `${workspaceKey}\0${draftScopeId}`,
  });

  const { selection: selectedDesign, remove: removeSelectedDesign } =
    useDesignImplementationSelection(
      {
        taskId: sessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      },
      listenAddToChatEvents && !disabled,
      services,
    );

  useEffect(() => {
    if (!composerRestoreRequest) return;
    const applyRequest = () => {
      const nextAppliedRequestId = applyComposerRestoreRequestToComposer({
        appliedRequestId: appliedComposerRestoreRequestRef.current,
        currentSessionId: sessionId,
        currentWorkspaceKey: workspaceKey,
        hasDraftContent:
          textRef.current.length > 0 ||
          attachmentsApi.attachments.length > 0 ||
          Boolean(selectedDesign) ||
          codeCommentContexts.length > 0 ||
          webElementContexts.length > 0 ||
          pptxElementReferences.length > 0 ||
          conversationSelectionReferences.length > 0,
        inputApi: inputApiRef.current,
        request: composerRestoreRequest,
        requestFocus: requestComposerFocus,
        restoreSessionOwnedAttachments: attachmentsApi.restoreSessionOwnedAttachments,
        // Preserve independent submission config alongside the draft owner when restoring a reclaimed turn.
        restoreDraftConfig: (config) =>
          replaceComposerDraft({
            ...ownerDraftRef.current.draft,
            ...config,
            text: composerRestoreRequest.text,
            editorStateJson: undefined,
            mention: undefined,
          }),
        scheduleDraftPersist,
        updateText,
      });
      const appliedNow =
        nextAppliedRequestId === composerRestoreRequest.requestId &&
        appliedComposerRestoreRequestRef.current !== composerRestoreRequest.requestId;
      appliedComposerRestoreRequestRef.current = nextAppliedRequestId;
      if (appliedNow) onComposerRestoreApplied?.(composerRestoreRequest.requestId);
      return nextAppliedRequestId === composerRestoreRequest.requestId;
    };
    if (applyRequest()) return;
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(applyRequest);
    return () => cancelAnimationFrame(frame);
  }, [
    attachmentsApi.attachments.length,
    attachmentsApi.restoreSessionOwnedAttachments,
    codeCommentContexts.length,
    composerRestoreRequest,
    conversationSelectionReferences.length,
    onComposerRestoreApplied,
    replaceComposerDraft,
    requestComposerFocus,
    scheduleDraftPersist,
    sessionId,
    updateText,
    webElementContexts.length,
    pptxElementReferences.length,
    workspaceKey,
  ]);

  // On scope change, save the outgoing draft and restore the incoming scope (`editorStateJson` takes precedence over plain text).
  useEffect(() => {
    const previousTarget = draftTargetRef.current;
    const targetChanged =
      previousTarget.scopeId !== draftScopeId ||
      previousTarget.workspacePath !== workspacePath ||
      previousTarget.workspaceIdentity !== workspaceIdentity;
    const targetKey = composerDraftRestoreTargetKey(workspacePath, workspaceIdentity, draftScopeId);
    // A re-run caused only by new callback identities (a still-connecting remote workspace re-renders
    // its draft composer) must not restore a saved draft over text inserted meanwhile.
    if (
      !shouldRestoreComposerDraft({
        targetChanged,
        targetKey,
        restoredTargetKey: restoredDraftTargetRef.current,
      })
    )
      return undefined;
    let transferredDraft: ReturnType<typeof snapshotDraftOfEditor> | null = null;
    if (targetChanged && !suppressDraftPersistRef.current) {
      if (draftPersistTimerRef.current !== null) {
        window.clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
      const previousDraft = snapshotDraftOfEditor();
      const shouldTransferDraft =
        previousTarget.scopeId === V4_DRAFT_SCOPE_ROOT &&
        draftScopeId === V4_DRAFT_SCOPE_ROOT &&
        consumeV4ComposerDraftWorkspaceTransferRequest({
          sourceWorkspacePath: previousTarget.workspacePath,
          sourceWorkspaceIdentity: previousTarget.workspaceIdentity,
          targetWorkspacePath: workspacePath,
          targetWorkspaceIdentity: workspaceIdentity,
        });
      if (shouldTransferDraft) {
        // Switching project folder in draft mode updates cwd only while preserving the typed draft, editor state, and attachments.
        replaceComposerDraft({ ...ownerDraftRef.current.draft, ...previousDraft });
        transferredDraft = previousDraft;
      }
    }
    draftScopeRef.current = draftScopeId;
    draftTargetRef.current = {
      workspacePath,
      workspaceIdentity,
      scopeId: draftScopeId,
    };

    const draft = transferredDraft ?? composerDraft;
    const restoreDraftInto = (api: LexicalChatInputHandle) => {
      if (!draft) {
        if (textRef.current) {
          api.clear();
          updateText("");
        }
        return;
      }
      updateText(
        restorePersistedComposerDraftIntoInput({
          draft,
          inputApi: api,
          onEditorStateError: (error) => {
            logger.warn(
              `[v4-composer] Failed to restore draft editorState; falling back to plain text: ${String(error)}`,
            );
          },
        }),
      );
    };
    const insertRevisionAtSchedule = externalInsertRevisionRef.current;
    const applyDraft = () => {
      const api = inputApiRef.current;
      if (!api) return;
      // If the editor mounted late, keep edits or insertions made since this snapshot.
      if (
        !shouldApplyScheduledDraftRestore({
          insertRevisionAtSchedule,
          insertRevisionNow: externalInsertRevisionRef.current,
        })
      ) {
        restoredDraftTargetRef.current = targetKey;
        return;
      }
      restoreDraftInto(api);
      restoredDraftTargetRef.current = targetKey;
      // Restore editor focus after loading the draft (new task, session switch, or mount); connecting sessions defer until enabled.
      requestComposerFocus();
    };
    // Restore before the first edit. A late Lexical mount gets one frame to expose its handle.
    if (inputApiRef.current || typeof requestAnimationFrame !== "function") {
      applyDraft();
      return undefined;
    }
    const frame = requestAnimationFrame(applyDraft);
    return () => cancelAnimationFrame(frame);
    // Intentionally keyed by scope/workspace so draft restoration runs only when switching scope or workspace.
  }, [
    draftScopeId,
    persistDraftNow,
    requestComposerFocus,
    snapshotDraftOfEditor,
    updateText,
    updateComposerContent,
    workspaceIdentity,
    workspacePath,
    replaceComposerDraft,
  ]);

  useEffect(() => {
    ownerDraftRef.current = {
      draft: composerDraft,
      workspacePath,
      workspaceIdentity,
      scopeId: draftScopeId,
    };
  }, [composerDraft, draftScopeId, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (disabled || !sessionId) return;
    return addTaskWorkbenchActionListener(
      { sessionId, workspacePath, workspaceIdentity, remoteSessionId },
      (action, mention) => {
        if (action !== "prepare-plugin" || !mention || !inputApiRef.current) return false;
        const requestId = 1;
        return (
          applyExternalTextInsertRequestToComposer({
            appliedRequestId: null,
            inputApi: inputApiRef.current,
            request: { requestId, text: mention.markdown, mention, mode: "prepend-if-missing" },
            requestFocus: requestComposerFocus,
            scheduleDraftPersist,
            updateText,
          }) === requestId
        );
      },
    );
  }, [
    disabled,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    requestComposerFocus,
    scheduleDraftPersist,
    updateText,
  ]);

  // External prefill and scope restoration can happen in the same render pass. Apply external inserts
  // after scope restoration so an old draft never overwrites a requested example prompt.
  useEffect(() => {
    if (!externalTextInsertRequest) return;
    const applyRequest = () => {
      const nextAppliedRequestId = applyExternalTextInsertRequestToComposer({
        appliedRequestId: appliedExternalTextInsertRequestRef.current,
        inputApi: inputApiRef.current,
        request: externalTextInsertRequest,
        requestFocus: requestComposerFocus,
        scheduleDraftPersist,
        updateText,
      });
      const applied = nextAppliedRequestId === externalTextInsertRequest.requestId;
      appliedExternalTextInsertRequestRef.current = nextAppliedRequestId;
      if (applied) externalInsertRevisionRef.current += 1;
      if (applied) {
        if (externalTextInsertRequest.submit) {
          pendingExternalAutoSubmitRef.current = {
            text: externalTextInsertRequest.text,
            expiresAt: Date.now() + EXTERNAL_AUTO_SUBMIT_TIMEOUT_MS,
          };
          setExternalAutoSubmitVersion((version) => version + 1);
        }
        onExternalTextInsertApplied?.(externalTextInsertRequest.requestId);
      }
      return applied;
    };
    if (applyRequest()) return;
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(applyRequest);
    return () => cancelAnimationFrame(frame);
  }, [
    externalTextInsertRequest,
    onExternalTextInsertApplied,
    requestComposerFocus,
    scheduleDraftPersist,
    updateText,
  ]);

  // Repeated new-task triggers (Cmd/Ctrl+N while already in draft mode) leave scope unchanged, so re-focus via `draftFocusVersion`.
  const lastFocusVersionRef = useRef(draftFocusVersion);
  useEffect(() => {
    if (lastFocusVersionRef.current === draftFocusVersion) return;
    lastFocusVersionRef.current = draftFocusVersion;
    requestComposerFocus();
  }, [draftFocusVersion, requestComposerFocus]);

  // When switching to a connecting session (`disabled=true`), fulfill deferred focus once `disabled` turns `false`.
  useEffect(() => {
    flushPendingFocus();
  }, [disabled, flushPendingFocus]);

  // Flush the active draft before page reload or window close.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const flush = () => persistDraftNow(draftScopeRef.current);
    window.addEventListener("pagehide", flush);
    window.addEventListener("blur", flush);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("blur", flush);
      if (draftPersistTimerRef.current !== null) {
        window.clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
    };
  }, [persistDraftNow]);

  // ── Prompt history (per-workspace localStorage, navigated via Up/Down in PromptHistoryPlugin) ──
  const [promptHistory, setPromptHistory] = useState<readonly string[]>(() =>
    readPromptHistoryEntries(workspacePath),
  );
  // Settings → Data & storage → Save prompt history (specs/history-persistence.md).
  const composerSettingsSnapshot = useOptionalSettingsSnapshot();
  const promptHistorySaved = composerSettingsSnapshot?.historyPersistence !== "none";
  const promptHistorySavedRef = useRef(promptHistorySaved);
  promptHistorySavedRef.current = promptHistorySaved;
  useEffect(() => {
    setPromptHistory(readPromptHistoryEntries(workspacePath));
  }, [workspacePath]);

  const mode = snapshot?.inputRouting.mode ?? "startNow";
  const modifiedEnterSubmits = shouldEnableModifiedEnterSubmit({
    inputRoutingMode: mode,
  });
  const canStop = Boolean(snapshot?.control.canStop);
  const modifiedEnterReversesDelivery = modifiedEnterSubmits && canStop;
  const hasText = text.trim().length > 0;
  const hasAttachmentsOrContext =
    hasAttachments ||
    hasCodeCommentContexts ||
    Boolean(selectedDesign) ||
    hasWebElementContexts ||
    hasPptxElementReferences ||
    hasConversationSelectionReferences ||
    hasQuoteReplies ||
    hasSideChatReferences ||
    hasBrowserTabMentions ||
    hasIncludedIdeContext ||
    hasIncludedMcpAppContext;
  const hasDraftToSubmit = hasText || hasAttachmentsOrContext;
  const hasComposerDraftContent =
    text.length > 0 ||
    hasAttachments ||
    hasCodeCommentContexts ||
    Boolean(selectedDesign) ||
    hasWebElementContexts ||
    hasPptxElementReferences ||
    hasConversationSelectionReferences ||
    hasQuoteReplies ||
    hasSideChatReferences ||
    hasBrowserTabMentions;
  useEffect(() => {
    onDraftStateChange?.({
      hasContent: hasComposerDraftContent,
      busy: pending,
    });
  }, [hasComposerDraftContent, onDraftStateChange, pending]);
  // Keep the normal Send button enabled during busy/guide states; SessionPane decides whether a
  // confirmation dialog is required, and the CLI decides whether busy input steers or queues.
  const routingAllowsSend = draftMode || (snapshot !== null && mode !== "reject");
  const attachmentsFailed = hasFailedAttachments(attachmentsApi.attachments);
  // Wave 2D: allow non-blocking send while attachments upload; only failed attachments block Send.
  const attachmentsReady = !attachmentsFailed;
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const catalog = useSlashCommands(workspacePath, workspaceIdentity);
  const conversation = useContext(V4ConversationContext);
  const [catalogDialog, setCatalogDialog] = useState<"help" | "dwf" | null>(null);
  const desktopCatalogCommand = !externalAgentActive && parseDesktopCatalogCommand(text);
  const localCommandDraft = Boolean(desktopCatalogCommand || isLocalCommand?.(text, hasAttachmentsOrContext));
  // The task's color tag tints the composer bar (specs/app-ui-refresh-2026-10.md §5).
  const composerTaskColor = useTaskDecorationsStore((state) =>
    sessionId
      ? state.taskColors[
          buildTaskEntityKey({ taskId: sessionId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
        ]
      : undefined,
  );
  const draftLimitMessage = composerDraftLimitMessage(text.length);
  const draftOverLimit = draftLimitMessage !== null;
  const canSend =
    !disabled &&
    !pending &&
    hasDraftToSubmit &&
    !draftOverLimit &&
    (localCommandDraft || (routingAllowsSend && attachmentsReady && submissionReady));
  // Send/Stop state machine: streaming with an empty draft shows Stop; non-empty draft shows Send.
  const showStopControl = canStop && !hasDraftToSubmit;
  // The projection owns the stop state; the local request only covers the gap until it reports "stopping".
  const stopping = canStop && (stopRequested || snapshot?.control.stopState === "stopping");

  useEffect(() => {
    if (!canSend) setSendTooltipOpen(false);
  }, [canSend]);

  const backgroundSubmitRef = useRef(false);
  // Row 3141: one frozen snapshot per fan-out; Send opens the confirmation and never claims the
  // draft before every task has actually started.
  const [fanOutOpen, setFanOutOpen] = useState(false);
  const [fanOutSnapshot, setFanOutSnapshot] = useState<FanOutDraftSnapshot | null>(null);
  const fanOutSnapshotRef = useRef<FanOutDraftSnapshot | null>(null);
  fanOutSnapshotRef.current = fanOutSnapshot;
  const fanOutCleanupRevisionRef = useRef<number | null>(null);
  const fanOutAttachmentIdsRef = useRef<readonly string[]>([]);
  // The selection belongs to this draft only: opening a task or starting another draft clears it.
  const fanOutDraftFocusRef = useRef<string | null>(null);
  const fanOutDraftKey = `${workspaceKey}\0${draftFocusVersion}`;
  useEffect(() => {
    if (
      sessionId !== null ||
      fanOutDraftFocusRef.current === null ||
      fanOutDraftFocusRef.current !== fanOutDraftKey
    ) {
      fanOutDraftFocusRef.current = fanOutDraftKey;
      fanOutCleanupRevisionRef.current = null;
      fanOutSnapshotRef.current = null;
      setFanOutSnapshot(null);
      setFanOutOpen(false);
      useMultiModelSelectionStore.getState().clear(workspacePath, workspaceIdentity);
    }
  }, [fanOutDraftKey, sessionId, workspaceIdentity, workspacePath]);
  const effectiveComposerBindings = useEffectiveShortcutBindings();
  // Cleared-draft slot, prompt-history search, rich paste and ghost text
  // (specs/composer-v508-draft-history-quote-paste.md).
  const composerV508 = useComposerV508({
    workspacePath,
    workspaceKey,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    scopeId: draftScopeId,
    inputApiRef,
    attachmentsApi,
    bindings: {
      composerClearDraft: effectiveComposerBindings.composerClearDraft ?? [],
      composerSearchPromptHistory: effectiveComposerBindings.composerSearchPromptHistory ?? [],
      composerPastePlainText: effectiveComposerBindings.composerPastePlainText ?? [],
      composerStashDraft: effectiveComposerBindings.composerStashDraft ?? [],
    },
    historySaved: promptHistorySaved,
    ghostSuggestion: nextPromptGhost,
    // Row 3139: stashing keeps the review-comment and picked-element chips with the draft.
    promptContextsApi: {
      takeContexts: () => {
        const codeComments = getCodeCommentContexts().map((context) => ({ ...context }));
        const webElements = getWebElementContexts().map((context) => {
          const { isCurrent: _isCurrent, ...snapshot } = context;
          return { ...snapshot };
        });
        const appWindowContexts = getAppWindowContexts().map((context) => ({ ...context }));
        clearCodeCommentContexts();
        clearWebElementContexts();
        clearAppWindowContexts();
        return { codeComments, webElements, appWindowContexts };
      },
      restoreContexts: (contexts) => {
        replaceCodeCommentContexts(contexts.codeComments as never);
        replaceWebElementContexts(contexts.webElements as never);
        replaceAppWindowContexts((contexts.appWindowContexts ?? []) as never);
      },
    },
  });
  // Cmd/Ctrl+Shift+M, I and E open the permission mode, model and effort menus from the composer (row 1940).
  useComposerMenuShortcuts({
    inputSelector: `[data-testid="${TID_V4_COMPOSER_INPUT}"]`,
    disabled: false,
    onOpenPicker: (picker) => handleConfigPickerOpenChange(picker, true),
  });
  // Row 2698: worktree picker, base-branch picker and shell mode from the composer.
  useComposerLocationShortcuts({
    inputSelector: `[data-testid="${TID_V4_COMPOSER_INPUT}"]`,
    disabled: false,
    sessionId,
    workspacePath,
  });
  useEffect(() => {
    const onToggle = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string | null }>).detail;
      if (!detail || (detail.sessionId ?? null) !== (sessionId ?? null)) return;
      event.preventDefault();
      setShellMode((value) => !value);
      requestComposerFocus();
    };
    window.addEventListener(TOGGLE_COMPOSER_SHELL_MODE_EVENT, onToggle);
    return () => window.removeEventListener(TOGGLE_COMPOSER_SHELL_MODE_EVENT, onToggle);
  }, [sessionId]);
  const composerV508Ref = useRef(composerV508);
  composerV508Ref.current = composerV508;
  // `/workflow` with a Compact model (specs/dynamic-workflows.md, "Compact prompt size").
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();
  const excludedSlashCommandNames = useMemo(() => {
    const names = [
      ...(suppressGoalCommands ? ["goal"] : []),
      ...(dynamicWorkflowEnabled ? [] : WORKFLOW_BACKED_COMMAND_NAMES),
    ];
    return names.length > 0 ? names : undefined;
  }, [dynamicWorkflowEnabled, suppressGoalCommands]);
  const {
    state: workflowPromptSizeState,
    show: showWorkflowPromptSizeNotice,
    dismiss: dismissWorkflowPromptSizeNotice,
    switchToFull: switchWorkflowModelToFullPrompt,
  } = useWorkflowPromptSizeGate();
  const skipWorkflowPromptSizeCheckRef = useRef(false);
  // Magic keywords (specs/magic-keywords.md): chips before sending, applied to the submission.
  const magicKeywords = useMagicKeywords({
    text,
    modelSelectionView,
    previewSubmission: useCallback(
      () => createSubmissionFromComposer?.() ?? null,
      [createSubmissionFromComposer],
    ),
  });
  const submitRef = useRef<
    | ((
        heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend",
        expectedHeldQueueItemIds?: readonly string[],
        requestedDelivery?: "startNow" | "queue" | "guide",
        stagedOutputSchema?: JsonSchemaObject | null,
      ) => Promise<void>)
    | null
  >(null);
  const pendingUploadSend = usePendingUploadSend({
    attachments: attachmentsApi.attachments,
    scopeKey: outputSchemaScope,
    onDispatchReady: (request) => {
      void submitRef.current?.(
        request.heldQueueDisposition,
        request.expectedHeldQueueItemIds,
        request.requestedDelivery,
        request.outputSchema,
      );
    },
  });
  const withheldToolsForDraft = useTurnToolWithholdingStore((state) => state.byWorkspaceKey[workspaceKey]);
  const selectedPresetProviderId = draftMode
    ? (draftConfig?.modelSelection?.providerId ?? modelSelectionView?.effectiveSelection?.providerId ?? undefined)
    : (snapshot?.config.modelSelection?.providerId ?? snapshot?.config.provider ?? modelSelectionView?.effectiveSelection?.providerId ?? undefined);
  const taskPreset = useComposerTaskPreset({
    supportsTaskPresets: providerSupportsTaskPresets(modelSelectionView, selectedPresetProviderId),
    selectionScopeKey: selectedPresetProviderId,
    modelId: draftMode
      ? (draftConfig?.modelSelection?.modelId ?? modelSelectionView?.effectiveSelection?.modelId ?? undefined)
      : (snapshot?.config.modelSelection?.modelId ?? snapshot?.config.model ?? modelSelectionView?.effectiveSelection?.modelId ?? undefined),
    mode: draftMode ? draftConfig?.mode : snapshot?.config.mode,
    text,
    attachmentBytes: attachmentsApi.attachments.reduce((sum, item) => {
      const size = "sizeBytes" in item && typeof item.sizeBytes === "number" ? item.sizeBytes : 0;
      return sum + size;
    }, 0),
    attachmentNames: attachmentsApi.attachments.flatMap((item) =>
      "filename" in item && typeof item.filename === "string" ? [item.filename] : [],
    ),
    reasoningLevel: draftMode
      ? (draftConfig?.modelSelection?.options?.reasoningLevel ?? draftConfig?.thought)
      : (snapshot?.config.modelSelection?.options?.reasoningLevel ?? snapshot?.config.thought),
    withheldTools: withheldToolsForDraft,
  });
  const taskPresetChoiceRef = taskPreset.useModelCardDefaultsRef;
  const resetTaskPresetChoice = taskPreset.resetChoice;
  const chooseTaskPresetDefaults = taskPreset.chooseDefaults;
  const chooseTunedTaskPreset = taskPreset.choosePreset;
  const taskPresetNote = taskPreset.note;

  const runCatalogCommand = useCallback((text: string): LocalComposerCommandResult => {
    const command = !externalAgentActive && parseDesktopCatalogCommand(text);
    if (!command) return null;
    if (!command.valid) {
      toast(command.name === "dwf" ? "Use /dwf list, /dwf cancel [run ID], or /dwf resume <run ID>." : `Use /${command.name} to open its desktop control.`);
      return "blocked";
    }
    switch (command.name) {
      case "help":
        setCatalogDialog("help");
        break;
      case "mode":
        handleConfigPickerOpenChange("mode", true);
        break;
      case "effort":
        handleConfigPickerOpenChange("thought", true);
        break;
      case "skill":
        setPendingSettingsSectionIntent("skill");
        openSettingsTab();
        break;
      case "rewind":
        if (!sessionId || !requestCheckpointTree({ taskId: sessionId })) {
          toast("Checkpoints are unavailable for this task.");
          return "blocked";
        }
        break;
      case "dwf":
        if (!sessionId || !conversation) {
          toast("Open a task to see its workflow runs.");
          return "blocked";
        }
        if (command.workflow) {
          void runWorkflowCatalogAction(conversation, sessionId, command.workflow);
        } else {
          setCatalogDialog("dwf");
        }
        break;
    }
    return "handled";
  }, [conversation, externalAgentActive, handleConfigPickerOpenChange, openSettingsTab, sessionId]);

  const submit = useCallback(
    async (
      heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend",
      expectedHeldQueueItemIds?: readonly string[],
      requestedDelivery?: "startNow" | "queue" | "guide",
      stagedOutputSchema?: JsonSchemaObject | null,
    ) => {
      // Row 2142: send wins; a read-ahead that has not started is dropped at once.
      composerReadAhead.cancel();
      // Read once: a later submit must never inherit a background request.
      const background = backgroundSubmitRef.current;
      backgroundSubmitRef.current = false;
      // Read once, like the background flag: only the notice's own resubmission skips the check.
      const skipWorkflowPromptSizeCheck = skipWorkflowPromptSizeCheckRef.current;
      skipWorkflowPromptSizeCheckRef.current = false;
      const largeTaskChoice = largeTaskChoiceRef.current;
      largeTaskChoiceRef.current = null;
      // Row 2698: shell mode sends the same text as a `!command` message; a slash command and an
      // already-prefixed message keep their own meaning. Nothing is hidden: the model sees `!cmd`.
      const rawTrimmed = textRef.current.trim();
      const trimmed =
        shellModeRef.current && rawTrimmed && !rawTrimmed.startsWith("!") && !rawTrimmed.startsWith("/")
          ? `!${rawTrimmed}`
          : rawTrimmed;
      const submittedOutputSchema = stagedOutputSchema === undefined ? outputSchema : stagedOutputSchema;
      if (submittedOutputSchema && trimmed && (
        isOutputControlCommand(trimmed, attachmentsApi.attachments.length) ||
        shellModeRef.current ||
        (trimmed.startsWith("/") && !/^\/plan\s+\S/iu.test(trimmed))
      )) {
        toast("Send a regular prompt to use the attached output schema.");
        return;
      }
      if (submittedOutputSchema && externalAgentActive) {
        toast("Output schemas require an Orvlet agent.");
        return;
      }
      // Admit local commands before attachment serialization or provider-dependent submission.
      if (!pendingRef.current) {
        const localCommand = runCatalogCommand(trimmed) ?? onLocalCommand?.(
          trimmed,
          hasAttachmentsOrContext || getAppWindowContexts().length > 0,
        );
        if (localCommand) {
          const modelCommand =
            typeof localCommand === "object" && localCommand.kind === "model" ? localCommand : null;
          if (modelCommand && externalAgentActive) {
            toast("This external agent manages its own model.");
            return;
          }
          if (localCommand !== "blocked") {
            const nextText = localCommand === "mention" ? "@" : "";
            inputApiRef.current?.setText(nextText);
            updateText(nextText);
            updateComposerContent({ text: nextText });
            scheduleDraftPersist();
            if (localCommand === "mention") requestComposerFocus();
            if (modelCommand) {
              setModelPickerInitialSearch(modelCommand.filter);
              handleConfigPickerOpenChange("model", true);
            } else if (typeof localCommand === "object" && "run" in localCommand) {
              // Commit Lexical's selection before navigation so it cannot refocus the old pane afterward.
              inputApiRef.current?.getLexicalEditor?.().update(() => {}, { discrete: true });
              localCommand.run();
            }
          }
          return;
        }
      }
      // One fan-out confirmation at a time; the draft stays editable behind it.
      if (fanOutSnapshotRef.current) {
        setFanOutOpen(true);
        return;
      }
      const submittedQueueItemIds =
        snapshotRef.current?.queue.items.map((item) => item.queueItemId) ?? [];
      const hasPendingAttachments = attachmentsApi.attachments.length > 0;
      const submittedDesign = selectedDesign;
      const currentCodeCommentContexts = getCodeCommentContexts();
      const hasPendingCodeCommentContexts = currentCodeCommentContexts.length > 0;
      const currentWebElementContexts = webElementContexts.filter(isWebElementContextCurrent);
      const hasPendingWebElementContexts = currentWebElementContexts.length > 0;
      const currentPptxElementReferences = pptxElementReferences;
      const hasPendingPptxElementReferences = currentPptxElementReferences.length > 0;
      const currentAppWindowContexts = getAppWindowContexts();
      const hasPendingAppWindowContexts = currentAppWindowContexts.length > 0;
      const currentConversationSelections = conversationSelectionReferences;
      const hasPendingConversationSelections = currentConversationSelections.length > 0;
      const currentQuoteReplies = quoteReplies;
      const hasPendingQuoteReplies = currentQuoteReplies.length > 0;
      const currentSideChatReferences = sideChatReferences;
      const hasPendingSideChatReferences = currentSideChatReferences.length > 0;
      const currentBrowserTabMentions = browserTabMentions;
      const hasPendingBrowserTabMentions = currentBrowserTabMentions.length > 0;
      const activeModelOverride = modelOverride;
      const currentIdeContextSequence = ideContext.entry?.included
        ? ideContext.entry.sequence
        : null;
      const currentIdeContextItems = ideContext.includedItems;
      // Frozen at send start: only these exact staged versions are consumed after a successful send.
      const currentMcpAppContextItems = mcpAppContext.includedItems;
      const currentMcpAppContextSent = mcpAppContext.includedSequences;
      // Freeze the submitting scope at send start: promoting a first draft from `__draft__` to a
      // live session changes the live ref, so clearing against the frozen scope ensures `__draft__`
      // is cleared cleanly and is never restored on the next new task.
      const submittedDraft = snapshotDraftOfEditor();
      let cleanupRevision = contentRevisionRef.current;
      const baseSubmission = createSubmissionFromComposer?.() ?? null;
      const fanOutPermissions = {
        agentProfile: readDraftAgentProfileId(workspaceKey),
        permissionProfile: readDraftPermissionProfile(workspaceKey),
        toolDenylist: [...readTurnToolWithholding(workspaceKey)],
      };
      let submission = baseSubmission ? magicKeywords.apply(baseSubmission, trimmed) : null;
      if (activeModelOverride && submission) {
        submission = applyComposerModelOverride(submission, activeModelOverride);
      }
      if (largeTaskChoice === "plan" && submission) submission = { ...submission, planEnabled: true };
      if (taskPresetChoiceRef.current && submission) submission = { ...submission, useModelCardDefaults: true };
      const submittedAttachmentIds = attachmentsApi.attachments.map((item) => item.id);
      if (
        (!trimmed &&
          !hasPendingAttachments &&
          !submittedDesign &&
          !hasPendingCodeCommentContexts &&
          !hasPendingWebElementContexts &&
          !hasPendingPptxElementReferences &&
          !hasPendingAppWindowContexts &&
          !hasPendingConversationSelections &&
          !hasPendingQuoteReplies &&
          !hasPendingSideChatReferences &&
          !hasPendingBrowserTabMentions &&
          currentIdeContextItems.length === 0 &&
          currentMcpAppContextItems.length === 0) ||
        pendingRef.current ||
        !submissionReady ||
        (createSubmissionFromComposer !== undefined && submission === null) ||
        hasFailedAttachments(attachmentsApi.attachments)
      ) {
        return;
      }
      if (hasUploadingAttachments(attachmentsApi.attachments)) {
        pendingUploadSend.stageSend({
          attachmentIds: submittedAttachmentIds,
          outputSchema: submittedOutputSchema,
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(requestedDelivery ? { requestedDelivery } : {}),
        });
        return;
      }
      // Included MCP App context shares the `# userselect:` block's joint bounds (row 1538). Not
      // sent when over them: the draft and every context stay for the user to exclude or remove.
      const mcpAppBudgetRefusal = mcpAppContextBudgetRefusal(
        [...currentConversationSelections, ...currentIdeContextItems],
        currentMcpAppContextItems,
      );
      if (mcpAppBudgetRefusal) {
        toast(mcpAppBudgetRefusal);
        return;
      }
      const workflowPromptSizeNotice = skipWorkflowPromptSizeCheck
        ? null
        : resolveWorkflowPromptSizeNotice({
            text: trimmed,
            dynamicWorkflowEnabled,
            view: modelSelectionView,
            selection: submission?.modelSelection,
          });
      if (workflowPromptSizeNotice) {
        // Not sent: the draft stays; the notice's action switches the model and submits again.
        showWorkflowPromptSizeNotice(workflowPromptSizeNotice, () => {
          skipWorkflowPromptSizeCheckRef.current = true;
          void submitRef.current?.(
            heldQueueDisposition,
            expectedHeldQueueItemIds,
            requestedDelivery,
          );
        });
        return;
      }
      dismissWorkflowPromptSizeNotice();
      if (
        !largeTaskChoice &&
        !background &&
        !submittedDesign &&
        trimmed &&
        !trimmed.startsWith("/") &&
        submission &&
        !submission.planEnabled
      ) {
        const classification = classifyLargeTask(trimmed);
        if (classification.kind === "task") {
          // Row 2770/2777: offer the mode; nothing is sent until the user picks one.
          setLargeTaskOffer(classification);
          return;
        }
      }
      pendingRef.current = true;
      setPending(true);
      // The draft intent only stores the user's visible changes; the inherited model lives in the frozen initial config.
      // If the prewarm snapshot has not arrived yet, reading only draftConfig would make send use the wrong model.
      let promptHistoryBeforeSend: readonly string[] | null = null;
      let promptHistoryAfterAppend: readonly string[] | null = null;
      let promptHistoryWasPersisted = false;
      let draftSubmissionClaimed = false;
      let editorClearedOptimistically = false;
      const claimSubmittedDraft = () => {
        if (draftPersistTimerRef.current !== null) {
          window.clearTimeout(draftPersistTimerRef.current);
          draftPersistTimerRef.current = null;
        }
        // First-message promotion may switch scope or remount the composer before `onSendText` resolves.
        // Clear and hide the draft upfront and restore it on failure so scope teardown cannot resurrect the sent draft.
        suppressDraftPersistRef.current = true;
        updateComposerContent({ text: "" });
        draftSubmissionClaimed = true;
      };
      const restoreSubmittedDraft = () => {
        if (!draftSubmissionClaimed) return;
        // If the user started typing a new draft while the previous send was awaiting, keep their new text on rollback.
        if (contentRevisionRef.current === cleanupRevision) {
          updateComposerContent(submittedDraft);
        }
        suppressDraftPersistRef.current = false;
        draftSubmissionClaimed = false;
        if (editorClearedOptimistically && contentRevisionRef.current === cleanupRevision) {
          if (submittedDraft.editorStateJson) {
            inputApiRef.current?.setEditorStateJson(submittedDraft.editorStateJson);
          } else {
            inputApiRef.current?.setText(submittedDraft.text);
          }
          updateText(submittedDraft.text);
          editorClearedOptimistically = false;
        }
      };
      const finalizeSubmittedDraft = () => {
        if (!draftSubmissionClaimed) return;
        suppressDraftPersistRef.current = false;
        draftSubmissionClaimed = false;
      };
      const rollbackPromptHistory = () => {
        if (!promptHistoryWasPersisted || !promptHistoryBeforeSend || !promptHistoryAfterAppend) {
          return;
        }
        const currentPromptHistory = readPromptHistoryEntries(workspacePath);
        if (arePromptHistoryEntriesEqual(currentPromptHistory, promptHistoryAfterAppend)) {
          persistPromptHistoryEntries(workspacePath, promptHistoryBeforeSend);
          setPromptHistory(promptHistoryBeforeSend);
          return;
        }
        setPromptHistory(currentPromptHistory);
      };
      try {
        // Only consume attachments already frozen as ready at submit start; never upload lazily on Send.
        const readyAttachmentRefs = await attachmentsApi.prepareForSend();
        if (readyAttachmentRefs === null) return;
        // A document can be replaced while attachment preparation is awaiting. Preserve the draft.
        if (currentWebElementContexts.some((context) => !isWebElementContextCurrent(context)))
          return;
        // Serialize structured context blocks in fixed order (selection -> code comment -> web -> PPTX)
        // so history rendering can strip them in reverse order without damaging the user's message text.
        //
        // Behavior keywords (specs/magic-keywords.md) add their instruction to the message, visibly.
        const browserTabContextText =
          currentBrowserTabMentions.length > 0
            ? currentBrowserTabMentions.map(mentionContext).join("\n\n")
            : "";
        const basePromptBody = browserTabContextText
          ? [magicKeywords.withInstructions(trimmed), browserTabContextText]
              .filter((part) => part.trim().length > 0)
              .join("\n\n")
          : magicKeywords.withInstructions(trimmed);
        const promptText = serializeComposerPromptContexts(
          basePromptBody,
          {
            codeComments: currentCodeCommentContexts,
            conversationSelections: [
              ...currentConversationSelections,
              ...currentIdeContextItems,
              ...currentMcpAppContextItems,
            ],
            webElements: currentWebElementContexts,
            pptxElements: currentPptxElementReferences,
            appWindowContexts: currentAppWindowContexts,
            quoteReplies: currentQuoteReplies,
            sideChatReferences: currentSideChatReferences,
          },
        );
        const contextAttachmentCount =
          Number(Boolean(submittedDesign)) +
          currentBrowserTabMentions.length +
          countComposerPromptContexts({
            codeComments: currentCodeCommentContexts,
            conversationSelections: [
              ...currentConversationSelections,
              ...currentIdeContextItems,
              ...currentMcpAppContextItems,
            ],
            webElements: currentWebElementContexts,
            pptxElements: currentPptxElementReferences,
            appWindowContexts: currentAppWindowContexts,
            quoteReplies: currentQuoteReplies,
            sideChatReferences: currentSideChatReferences,
          });
        // Row 3141 (specs/task-fan-out-row3141.md): Send with several Shift-selected models freezes
        // one snapshot and opens the confirmation; the draft is never claimed here.
        const fanOutValues =
          sessionId === null && !externalAgentActive
            ? selectedModelsForSend(
                useMultiModelSelectionStore
                  .getState()
                  .selectionFor(workspacePath, workspaceIdentity),
              )
            : [];
        if (fanOutValues.length >= 2) {
          if (submittedOutputSchema) {
            toast("Choose one model to send this output schema.");
            return;
          }
          if (submittedDesign) {
            toast("Remove the task-scoped design before starting new tasks for several models.");
            return;
          }
          const frozenMode = submission?.planEnabled ? "plan" : submission?.mode;
          if (!frozenMode) return;
          const built = buildFanOutModelEntries(modelSelectionView, fanOutValues);
          // The current model keeps the exact frozen submission (including its reasoning level);
          // other models get the provider's default level.
          const currentSelection = submission?.modelSelection;
          if (currentSelection) {
            for (const entry of built.entries) {
              if (
                entry.modelSelection.providerId === currentSelection.providerId &&
                entry.modelSelection.modelId === currentSelection.modelId
              ) {
                entry.modelSelection = currentSelection;
              }
            }
          }
          if (built.entries.length < 2) {
            toast("Choose at least two available models to start one task for each.");
            return;
          }
          const snapshot: FanOutDraftSnapshot = {
            ...fanOutPermissions,
            batchId: createFanOutBatchId(),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            prompt: promptText,
            mode: frozenMode,
            attachments: readyAttachmentRefs.map((attachment) => ({
              ref: attachment.ref,
              fileName: attachment.fileName,
              mime: attachment.mime,
              bytes: attachment.bytes,
            })),
            entries: built.entries,
            unavailable: built.unavailable,
            createdAt: Date.now(),
          };
          fanOutCleanupRevisionRef.current = contentRevisionRef.current;
          fanOutAttachmentIdsRef.current = submittedAttachmentIds;
          fanOutSnapshotRef.current = snapshot;
          setFanOutSnapshot(snapshot);
          setFanOutOpen(true);
          return;
        }
        // Rows 3025 and 3065: a new-task draft placed on another machine starts there (a delegated thread in the project
        // with this name); a draft that must choose a machine is not sent until the person does. Existing threads never move.
        if (!sessionId) {
          const placement = getPeerDraftEntry(peerDraftKey(workspaceKey));
          if (placement?.mustChoose) {
            toast("Choose which machine this thread runs on first.", { variant: "warning" });
            return;
          }
          const remote = placement?.machine && placement.machine.environmentId !== LOCAL_PLACEMENT_ID ? placement.machine : null;
          if (remote && peerPlatform?.peerEnvironmentsAct) {
            if (submittedOutputSchema) {
              toast("Choose This Mac to send this output schema.");
              return;
            }
            if (submittedAttachmentIds.length > 0) {
              toast("Attachments cannot be sent to another machine yet. Remove them or choose This Mac.", { variant: "warning" });
              return;
            }
            try {
              await peerPlatform.peerEnvironmentsAct({ type: "delegate", environmentId: remote.environmentId, projectName: (useWorktreeProjectStore.getState().infoByPath[workspacePath]?.parentWorkspacePath ?? workspacePath).split("/").filter(Boolean).pop() ?? "project", prompt: trimmed });
              inputApiRef.current?.clear();
              updateText("");
              toast(`Started on ${remote.name}. Its result appears in Settings → Environments.`);
            } catch (error) {
              toast(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "Could not start the thread on that machine.", { variant: "warning" });
            }
            return;
          }
        }
        if (trimmed && promptHistorySavedRef.current) {
          promptHistoryBeforeSend = readPromptHistoryEntries(workspacePath);
          promptHistoryAfterAppend = appendPromptHistoryEntry(promptHistoryBeforeSend, trimmed);
          if (!arePromptHistoryEntriesEqual(promptHistoryBeforeSend, promptHistoryAfterAppend)) {
            // Once the first prewarmed draft is accepted, SessionPane immediately promotes it to a real
            // session and may unmount the draft composer before await finishes. Sync prompt history to
            // localStorage upfront and roll back to the pre-send snapshot if delivery fails.
            // Tagged with the task it goes to (a draft sends to its prewarmed session), so deleting
            // that task removes it from recall (specs/task-history-deletion.md).
            const promptTaskId = sessionId ?? skillCatalogSessionId;
            persistPromptHistoryEntries(workspacePath, promptHistoryAfterAppend, undefined, promptTaskId);
            // A draft without a session yet: tagged when it becomes a task (SessionPane).
            if (!promptTaskId) markPromptAwaitingTask(workspacePath, trimmed);
            promptHistoryWasPersisted = true;
            setPromptHistory(promptHistoryAfterAppend);
          }
        }
        claimSubmittedDraft();
        // Sending empties the cleared-draft slot and records the prompt for this run's search.
        composerV508Ref.current.markSent(trimmed);
        if (requestedDelivery === "startNow") {
          // Clear the editor immediately on submit so waiting for the prior turn/ACK does not feel
          // unresponsive; restore the frozen editor state if the command is rejected.
          inputApiRef.current?.clear();
          updateText("");
          cleanupRevision = contentRevisionRef.current;
          editorClearedOptimistically = true;
        }
        const sendResult = await onSendText(promptText, {
          ...(submittedOutputSchema ? { outputSchema: submittedOutputSchema } : {}),
          ...(submittedDesign ? { selectedDesign: submittedDesign } : {}),
          submission,
          ...(requestedDelivery ? { requestedDelivery } : {}),
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(readyAttachmentRefs.length > 0 ? { attachments: readyAttachmentRefs } : {}),
          ...(contextAttachmentCount > 0 ? { contextAttachmentCount } : {}),
          ...(background ? { background: true } : {}),
        });
        if (sendResult === "blocked") {
          // A product-level block is an expected rejection, not an exception: roll back prompt history
          // and keep the draft/attachments intact so the user can retry after adjusting settings.
          rollbackPromptHistory();
          restoreSubmittedDraft();
          return;
        }
        if (sendResult === "confirmationRequired") {
          rollbackPromptHistory();
          restoreSubmittedDraft();
          const latestQueueItemIds =
            snapshotRef.current?.queue.items.map((item) => item.queueItemId) ?? [];
          // Freeze the held queue IDs on the first attempt; if the queue changes meanwhile, re-prompt with the latest projection.
          setHeldQueueConfirmation({
            ...(requestedDelivery ? { requestedDelivery } : {}),
            queueItemIds:
              latestQueueItemIds.length > 0 ? latestQueueItemIds : submittedQueueItemIds,
          });
          return;
        }
        setHeldQueueConfirmation(null);
        // Adopt staged attachments only after confirmed delivery; failures preserve the draft for retry.
        await attachmentsApi.adoptSentAttachments(submittedAttachmentIds);
        // Keep any new text typed while awaiting the ACK; it belongs to the next submission.
        if (contentRevisionRef.current === cleanupRevision) {
          inputApiRef.current?.clear();
          updateText("");
        }
        attachmentsApi.clearAttachments(submittedAttachmentIds);
        // Similarly, clear only the context references frozen at submit start; newly added ones stay for the next message.
        if (submittedDesign) removeSelectedDesign(submittedDesign);
        currentCodeCommentContexts.forEach(removeCodeCommentContext);
        currentWebElementContexts.forEach((context) => removeWebElementContext(context.id));
        currentPptxElementReferences.forEach((reference) =>
          removePptxElementReference(reference.id),
        );
        currentConversationSelections.forEach((reference) =>
          removeConversationSelectionReference(reference.id),
        );
        currentQuoteReplies.forEach((quote) => removeQuoteReply(quote.id));
        currentSideChatReferences.forEach((ref) => removeSideChatReference(ref.id));
        currentBrowserTabMentions.forEach((tab) => removeBrowserTabMention(tab.tabId));
        if (activeModelOverride) setModelOverride(null);
        if (submittedOutputSchema) {
          setOutputSchemaDraft((draft) => draft?.schema === submittedOutputSchema ? null : draft);
        }
        if (currentIdeContextSequence !== null) ideContext.consume(currentIdeContextSequence);
        mcpAppContext.consume(currentMcpAppContextSent);
        magicKeywords.resetIgnored();
        resetTaskPresetChoice();
        // Delivery succeeded: finalize the frozen scope's draft (prompt history was already synced before
        // dispatch so first-message promotion cannot lose or misattribute it to the next scope).
        finalizeSubmittedDraft();
      } catch (error) {
        rollbackPromptHistory();
        restoreSubmittedDraft();
        // Keep the draft intact in the input box on send failure and log the error.
        logger.warn(`[v4-composer] Failed to send message: ${String(error)}`);
        // Expected ACK rejections are handled by SessionPane; exceptions here indicate an unexpected composer error.
      } finally {
        pendingRef.current = false;
        setPending(false);
      }
    },
    [
      attachmentsApi,
      composerReadAhead.cancel,
      outputSchema,
      conversationSelectionReferences,
      ideContext,
      mcpAppContext,
      draftConfig,
      createSubmissionFromComposer,
      magicKeywords,
      submissionReady,
      getCodeCommentContexts,
      selectedDesign,
      removeSelectedDesign,
      dismissWorkflowPromptSizeNotice,
      dynamicWorkflowEnabled,
      showWorkflowPromptSizeNotice,
      modelSelectionView,
      onLocalCommand,
      hasAttachmentsOrContext,
      runCatalogCommand,
      externalAgentActive,
      handleConfigPickerOpenChange,
      onSendText,
      requestComposerFocus,
      scheduleDraftPersist,
      provider,
      remoteSessionId,
      removeCodeCommentContext,
      removeConversationSelectionReference,
      removePptxElementReference,
      removeWebElementContext,
      quoteReplies,
      removeQuoteReply,
      sideChatReferences,
      removeSideChatReference,
      browserTabMentions,
      removeBrowserTabMention,
      modelOverride,
      pendingUploadSend,
      sessionId,
      skillCatalogSessionId,
      snapshotDraftOfEditor,
      updateText,
      updateComposerContent,
      webElementContexts,
      pptxElementReferences,
      workspaceIdentity,
      workspaceKey,
      taskPresetChoiceRef,
      resetTaskPresetChoice,
      workspacePath,
    ],
  );
  submitRef.current = submit;

  // Every entry started: clear the frozen draft and its attachments, unless the user made a new
  // edit while the dialog was open. A partial batch keeps the draft for Retry.
  const handleFanOutStarted = useCallback(async () => {
    if (fanOutCleanupRevisionRef.current === null) return;
    useMultiModelSelectionStore.getState().clear(workspacePath, workspaceIdentity);
    const withheld = fanOutSnapshotRef.current?.toolDenylist ?? [];
    if (JSON.stringify(readTurnToolWithholding(workspaceKey)) === JSON.stringify(withheld)) {
      clearTurnToolWithholding(workspaceKey);
    }
    fanOutSnapshotRef.current = null;
    setFanOutSnapshot(null);
    setFanOutOpen(false);
    const cleanupRevision = fanOutCleanupRevisionRef.current;
    const attachmentIds = fanOutAttachmentIdsRef.current;
    fanOutCleanupRevisionRef.current = null;
    fanOutAttachmentIdsRef.current = [];
    await attachmentsApi.adoptSentAttachments(attachmentIds);
    if (fanOutDraftFocusRef.current !== fanOutDraftKey) return;
    if (cleanupRevision !== null && contentRevisionRef.current === cleanupRevision) {
      inputApiRef.current?.clear();
      updateText("");
      updateComposerContent({ text: "" });
      attachmentsApi.clearAttachments(attachmentIds);
      scheduleDraftPersist();
    }
  }, [
    attachmentsApi,
    fanOutDraftKey,
    workspaceKey,
    scheduleDraftPersist,
    updateComposerContent,
    updateText,
    workspaceIdentity,
    workspacePath,
  ]);

  // Lexical onChange callback (fires with initial content; see LexicalChatInput.TextContentPlugin).
  const handleEditorChange = useCallback(
    (value: string) => {
      externalInsertRevisionRef.current += 1;
      updateText(value);
      // Keep text in sync with the shared draft state and attach the latest serialized Lexical JSON.
      updateComposerContent({ text: value });
      scheduleDraftPersist();
    },
    [scheduleDraftPersist, updateComposerContent, updateText],
  );

  const handleEditorFocus = useCallback(() => {
    composerV508Ref.current.markFocused();
    // Programmatic focus is not a user click in the input box; consume the one-time flag.
    if (programmaticFocusRef.current) {
      programmaticFocusRef.current = false;
    }
  }, []);

  // Form/Enter submission returns `false` so Lexical does not clear itself prematurely;
  // `submit()` calls `inputApiRef.clear()` on success and preserves the draft on failure.
  const handleEditorSubmit = useCallback(
    (value: string) => {
      textRef.current = value;
      const reverseDelivery = reversePointerDeliveryRef.current;
      reversePointerDeliveryRef.current = false;
      const followupMode = snapshotRef.current?.config.followupMode;
      void submit(
        undefined,
        undefined,
        reverseDelivery && followupMode ? resolveOppositeFollowupDelivery(followupMode) : undefined,
      );
      return false;
    },
    [submit],
  );

  // Quick Entry: the text was typed and confirmed in the Quick Entry panel, so it is sent as soon as
  // this draft composer can send it, exactly like Return here. It is dropped (left in the composer)
  // when the user edits it first or the composer is not ready within the timeout.
  useEffect(() => {
    const pendingAutoSubmit = pendingExternalAutoSubmitRef.current;
    if (!pendingAutoSubmit) return;
    if (
      Date.now() > pendingAutoSubmit.expiresAt ||
      textRef.current.trim() !== pendingAutoSubmit.text.trim()
    ) {
      pendingExternalAutoSubmitRef.current = null;
      return;
    }
    if (!canSend) return;
    pendingExternalAutoSubmitRef.current = null;
    void submit();
  }, [canSend, externalAutoSubmitVersion, submit]);

  const handleModifiedEditorSubmit = useCallback(
    (value: string) => {
      const followupMode = snapshotRef.current?.config.followupMode;
      textRef.current = value;
      // While idle, `inputRouting` is `startNow`, so only apply a one-shot opposite-delivery override when busy.
      void submit(
        undefined,
        undefined,
        followupMode ? resolveOppositeFollowupDelivery(followupMode) : undefined,
      );
      return false;
    },
    [submit],
  );

  // Send in background from the new-task composer (specs/task-quick-actions.md §9). Runs in the
  // capture phase, before the editor's own Enter handling; an existing task never consumes it.
  const handleBackgroundSendKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!draftMode || event.nativeEvent.isComposing || event.repeat) return;
      if (!isComposerSendInBackgroundEvent(event, effectiveComposerBindings)) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('[contenteditable="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (!canSend) return;
      backgroundSubmitRef.current = true;
      void submit();
    },
    [canSend, draftMode, effectiveComposerBindings, submit],
  );

  // ⌃G: edit the draft in the external editor (specs/external-editor.md).
  const externalEditorPlatform = useOptionalPlatform();
  const externalEditor = useComposerExternalEditor({
    platform: externalEditorPlatform,
    inputApiRef,
    bindings: effectiveComposerBindings.composerOpenExternalEditor,
    disabled,
  });
  // Failed attachments: Retry all / Send without files (specs/conversation-actions.md).
  const failedAttachmentActions = useMemo(
    () => resolveFailedAttachmentActions(attachmentsApi.attachments),
    [attachmentsApi.attachments],
  );
  const [sendWithoutFailedRequested, setSendWithoutFailedRequested] = useState(false);
  const handleRetryFailedAttachments = useCallback(() => {
    for (const id of failedAttachmentActions.failedIds) attachmentsApi.retryAttachment(id);
  }, [attachmentsApi, failedAttachmentActions.failedIds]);
  const handleSendWithoutFailedAttachments = useCallback(() => {
    if (!failedAttachmentActions.canSendWithoutFailed) return;
    for (const id of failedAttachmentActions.failedIds) attachmentsApi.removeAttachment(id);
    setSendWithoutFailedRequested(true);
  }, [attachmentsApi, failedAttachmentActions]);
  useEffect(() => {
    // Sends once the failed attachments are gone from the composer state, so submit reads the
    // remaining (ready) attachments only.
    if (!sendWithoutFailedRequested || failedAttachmentActions.failedIds.length > 0) return;
    setSendWithoutFailedRequested(false);
    if (!attachmentsApi.hasUnreadyAttachments) void submit();
  }, [
    attachmentsApi.hasUnreadyAttachments,
    failedAttachmentActions.failedIds.length,
    sendWithoutFailedRequested,
    submit,
  ]);

  const handleClearQueueSend = useCallback(() => {
    if (!heldQueueConfirmation) return;
    void submit(
      "clearQueueAndSend",
      heldQueueConfirmation.queueItemIds,
      heldQueueConfirmation.requestedDelivery,
    );
  }, [heldQueueConfirmation, submit]);

  const handleKeepQueueSend = useCallback(() => {
    if (!heldQueueConfirmation) return;
    void submit(
      "keepQueueAndSend",
      heldQueueConfirmation.queueItemIds,
      heldQueueConfirmation.requestedDelivery,
    );
  }, [heldQueueConfirmation, submit]);

  const handleStopClick = useCallback(() => {
    onStop();
  }, [onStop]);

  // Row 2102: acts on the current draft once and never changes a sticky mode.
  const handleStreamingSendOption = useCallback(
    (action: StreamingSendAction) => {
      const option = STREAMING_SEND_OPTIONS.find((candidate) => candidate.action === action);
      if (!option) return;
      if (option.stopFirst) onStop();
      void submit(undefined, undefined, option.delivery);
    },
    [onStop, submit],
  );

  const streamingSendShortcuts = useMemo(() => {
    const label = (bindings: readonly string[] | undefined) =>
      bindings?.[0] ? formatShortcutBindingLabelParts(bindings[0]).join(" ") : undefined;
    return {
      steer: label(effectiveComposerBindings.composerSteer),
      queue: label(effectiveComposerBindings.composerQueueFollowup),
      interrupt: label(effectiveComposerBindings.composerInterruptSend),
    };
  }, [effectiveComposerBindings]);
  // Streaming send keys: Enter steers, Mod+Enter queues, Mod+Shift+Enter interrupts and sends (rebindable).
  const handleStreamingSendKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!canStop || !hasDraftToSubmit || event.nativeEvent.isComposing || event.repeat) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('[contenteditable="true"]')) return;
      const action = resolveStreamingSendKeyAction(event, effectiveComposerBindings);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (canSend) handleStreamingSendOption(action);
    },
    [canSend, canStop, effectiveComposerBindings, handleStreamingSendOption, hasDraftToSubmit],
  );
  const handleComposerKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (externalEditor.handleKeyDownCapture(event)) return;
      handleStreamingSendKeyDown(event);
      if (event.isPropagationStopped()) return;
      handleBackgroundSendKeyDown(event);
    },
    [externalEditor, handleBackgroundSendKeyDown, handleStreamingSendKeyDown],
  );

  // The send button is type="submit" and shares handleEditorSubmit with Enter; DOM event order guarantees
  // click fires before submit, so this only records the pointer's reverse-delivery intent for submit() to consume.
  const handleSendButtonClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      reversePointerDeliveryRef.current = shouldReverseFollowupDeliveryForPointer({
        enabled: modifiedEnterReversesDelivery,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        isApplePlatform: appleKeyboardPlatform,
      });
    },
    [appleKeyboardPlatform, modifiedEnterReversesDelivery],
  );

  // ── Global add-to-chat event (workspace file-tree context menu / action) -> insert file mention ──
  useEffect(() => {
    if (!listenAddToChatEvents || typeof window === "undefined") {
      return;
    }
    const handleWorkspaceFileAddToChat = (event: Event) => {
      if (!isWorkspaceFileAddToChatEvent(event)) {
        return;
      }
      event.preventDefault();
      appendWorkspaceFileMentionToComposer({
        inputApiRef,
        currentMarkdown: inputApiRef.current?.getMarkdown() ?? textRef.current,
        payload: event.detail,
        workspacePath,
        workspaceIdentity,
        onTextChange: updateText,
      });
    };
    window.addEventListener(WORKSPACE_FILE_ADD_TO_CHAT_EVENT, handleWorkspaceFileAddToChat);
    return () => {
      window.removeEventListener(WORKSPACE_FILE_ADD_TO_CHAT_EVENT, handleWorkspaceFileAddToChat);
    };
  }, [listenAddToChatEvents, updateText, workspaceIdentity, workspacePath]);

  // Text from the terminal's Ask Orvlet (specs/terminal-workbench.md): appended for review, never sent.
  useEffect(() => {
    if (!listenAddToChatEvents || disabled || typeof window === "undefined") return;
    const handleTextAddToChat = (event: Event) => {
      if (!isTextAddToChatEvent(event) || event.defaultPrevented) return;
      if (event.detail.workspaceKey !== (workspaceIdentity?.trim() || workspacePath)) return;
      const inputApi = inputApiRef.current;
      if (!inputApi) return;
      event.preventDefault();
      const next = appendComposerText(inputApi.getMarkdown(), event.detail.text);
      inputApi.setText(next);
      updateText(next);
      inputApi.focus();
    };
    window.addEventListener(TEXT_ADD_TO_CHAT_EVENT, handleTextAddToChat);
    return () => window.removeEventListener(TEXT_ADD_TO_CHAT_EVENT, handleTextAddToChat);
  }, [disabled, listenAddToChatEvents, updateText, workspaceIdentity, workspacePath]);

  // Dynamic placeholder: no history -> newTask; idle with history -> followUpAsk; running with history -> followUpQueue.
  const placeholder = intl.formatMessage({
    id: resolveChatPlaceholderKey({
      hasHistoryMessages: (snapshot?.rows.totalCount ?? 0) > 0,
      isTaskProcessing: canStop,
      compactNewTask: false,
    }),
  });
  const sendTooltipTitle = intl.formatMessage({
    id: mode === "enqueue" ? "chat.queue.enqueue" : "chat.send",
  });
  const modifierTooltip = resolveFollowupModifierTooltip({
    enabled: modifiedEnterReversesDelivery,
    canSend,
    modifierPressed: primaryModifierPressed,
    followupMode: snapshot?.config.followupMode,
    isApplePlatform: appleKeyboardPlatform,
  });
  const resolvedSendTooltipTitle = modifierTooltip
    ? intl.formatMessage({ id: modifierTooltip.titleId })
    : sendTooltipTitle;
  const resolvedSendTooltipShortcut = modifierTooltip?.shortcut ?? sendShortcut;
  const stopTooltipTitle = intl.formatMessage({ id: "chat.stop" });
  const stoppingLabel = intl.formatMessage({ id: "chat.stop.stopping" });
  const visibleError = error && !shouldSuppressChatErrorBanner(error) ? error : null;
  const modelSetupBannerVisible = Boolean(
    visibleError && isModelConfigMissingError(visibleError) && onOpenModelSettings,
  );

  // Sketch / annotate before attaching (specs/conversation-actions.md).
  const [sketchTarget, setSketchTarget] = useState<
    (SketchEditorTarget & { replaceAttachmentId?: string }) | null
  >(null);
  // Annotate page (specs/task-quick-actions.md §10): the Browser or Preview pane's capture opens the
  // sketch editor of the focused composer of the same project; the capture's object URL is revoked
  // when the editor closes.
  const annotateObjectUrlRef = useRef<string | null>(null);
  const releaseAnnotateObjectUrl = useCallback(() => {
    if (annotateObjectUrlRef.current) URL.revokeObjectURL(annotateObjectUrlRef.current);
    annotateObjectUrlRef.current = null;
  }, []);
  useEffect(() => {
    if (!listenAddToChatEvents || disabled || typeof window === "undefined") return;
    const handleAnnotate = (event: Event) => {
      const detail = (event as CustomEvent<AnnotateImageForChatDetail>).detail;
      if (!detail || event.defaultPrevented) return;
      if (detail.workspaceKey !== (workspaceIdentity?.trim() || workspacePath)) return;
      event.preventDefault();
      releaseAnnotateObjectUrl();
      annotateObjectUrlRef.current = detail.imageUrl;
      setSketchTarget({ imageUrl: detail.imageUrl, imageName: detail.imageName });
    };
    window.addEventListener(ANNOTATE_IMAGE_FOR_CHAT_EVENT, handleAnnotate);
    return () => window.removeEventListener(ANNOTATE_IMAGE_FOR_CHAT_EVENT, handleAnnotate);
  }, [disabled, listenAddToChatEvents, releaseAnnotateObjectUrl, workspaceIdentity, workspacePath]);
  useEffect(() => releaseAnnotateObjectUrl, [releaseAnnotateObjectUrl]);
  const handleSketchAttach = useCallback(
    (file: File) => {
      const replaceId = sketchTarget?.replaceAttachmentId;
      setSketchTarget(null);
      releaseAnnotateObjectUrl();
      if (replaceId) attachmentsApi.removeAttachment(replaceId);
      attachmentsApi.addAttachmentFiles([file]);
    },
    [attachmentsApi, releaseAnnotateObjectUrl, sketchTarget?.replaceAttachmentId],
  );
  const sketchAddActions = useMemo(
    () => [
      {
        id: "draw-sketch",
        label: intl.formatMessage({ id: "chat.sketch.drawSketch" }),
        icon: <PencilIcon className="size-4 shrink-0" />,
        menuItemTestId: "v4-composer-draw-sketch",
        onSelect: () => setSketchTarget({}),
      },
    ],
    [intl],
  );
  const regionAddActions = useScreenRegionAddAction((file) => attachmentsApi.addAttachmentFiles([file]));
  // Row P3-3: in the new layout the "+" menu ends with a link into the Capabilities sheet.
  const capabilitiesAddActions = useMemo(
    () =>
      [
            {
              id: "manage-capabilities",
              label: intl.formatMessage({ id: "chat.composer.manageCapabilities" }),
              icon: <BlocksIcon className="size-4 shrink-0" />,
              menuItemTestId: "v4-composer-manage-capabilities",
              onSelect: () => {
                setPendingSettingsSectionIntent("plugin");
                openSettingsTab();
              },
            },
          ],
    [intl, openSettingsTab],
  );
  // Row P3-3: the "/" list ends with the same link (an app command: it opens the sheet, it inserts no text).
  const slashCommandsWithCapabilities = useMemo<readonly AppSlashCommand[] | undefined>(
    () =>
      [
            ...(appSlashCommands ?? []),
            {
              value: "capabilities",
              description: intl.formatMessage({ id: "chat.composer.manageCapabilities" }),
              keywords: ["manage", "add", "plugins", "skills", "mcp", "connectors", "commands", "extensions"],
              run: () => {
                setPendingSettingsSectionIntent("plugin");
                openSettingsTab();
              },
              queryDescription: (query: string) => `Find "${query}" in capabilities…`,
              runWithQuery: (query: string) => {
                setPendingCapabilitySearch(query);
                setPendingSettingsSectionIntent("plugin");
                openSettingsTab();
              },
            },
          ],
    [appSlashCommands, intl, openSettingsTab],
  );
  const composerAddActions = useMemo(
    () => [
      ...sketchAddActions,
      ...regionAddActions,
      ...capabilitiesAddActions,
      ...(onPinDiagnostics
        ? [
            {
              id: "pin-diagnostics",
              label: intl.formatMessage({ id: "composerPins.pinDiagnostics" }),
              icon: <StethoscopeIcon className="size-4 shrink-0" />,
              menuItemTestId: "context-pin-add-diagnostics",
              onSelect: onPinDiagnostics,
            },
          ]
        : []),
      ...(onPinTestLog
        ? [
            {
              id: "pin-test-log",
              label: intl.formatMessage({ id: "composerPins.pinTestLog" }),
              icon: <TestTubeIcon className="size-4 shrink-0" />,
              menuItemTestId: "context-pin-add-test-log",
              onSelect: onPinTestLog,
            },
          ]
        : []),
      {
        id: "attach-folder",
        label: intl.formatMessage({ id: "chat.composer.attachmentFolder" }),
        icon: <FolderOpenIcon className="size-4 shrink-0" />,
        menuItemTestId: TID_CHAT_ATTACHMENT_FOLDER_MENU_ITEM,
        onSelect: () => attachmentsApi.openFolderPicker(),
      },
    ],
    [
      attachmentsApi.openFolderPicker,
      capabilitiesAddActions,
      intl,
      onPinDiagnostics,
      onPinTestLog,
      regionAddActions,
      sketchAddActions,
    ],
  );
  const attachmentAction = useMemo(
    () => ({
      label: intl.formatMessage({ id: "chat.composer.attachment" }),
      menuItemTestId: TID_CHAT_ATTACHMENT_MENU_ITEM,
      onSelect: () => attachmentsApi.openAttachmentPicker(),
      testId: TID_CHAT_ATTACHMENT_BUTTON,
    }),
    [intl, attachmentsApi.openAttachmentPicker],
  );

  // ── Attachment previews ──
  const composerAttachments = attachmentsApi.attachments;
  const orderedComposerAttachments = useMemo(() => {
    // Group media attachments (images/videos) ahead of regular files while preserving insertion order within each group.
    const media: (typeof composerAttachments)[number][] = [];
    const files: (typeof composerAttachments)[number][] = [];
    for (const attachment of composerAttachments) {
      (isMediaChatComposerAttachment(attachment) ? media : files).push(attachment);
    }
    return [...media, ...files];
  }, [composerAttachments]);
  const imageNotice = composerImageNotice({
    attachments: composerAttachments,
    provider: draftMode ? draftConfig?.modelSelection?.providerId : snapshot?.config.provider,
    model: draftMode ? draftConfig?.modelSelection?.modelId : snapshot?.config.model,
    view: modelSelectionView,
  });
  const composerMediaPreviewItems = useMemo(
    () =>
      composerAttachments.flatMap((attachment) =>
        attachment.objectUrl && isMediaChatComposerAttachment(attachment)
          ? [
              {
                alt: attachment.filename,
                filename: attachment.filename,
                mediaType: attachment.mimeType,
                src: attachment.objectUrl,
              },
            ]
          : [],
      ),
    [composerAttachments],
  );
  const handleBuildCopySnapshot = useCallback(
    (selectedMarkdown: string, filePaths: ComposerSnapshotBuildInput["filePaths"]) =>
      buildComposerClipboardSnapshot({
        text: selectedMarkdown,
        filePaths: [
          ...(filePaths ?? []),
          ...composerAttachments.flatMap((attachment) => attachment.localPath
            ? [{ path: attachment.localPath, label: attachment.filename }]
            : []),
        ],
        workspaceKey,
        conversationSelections: conversationSelectionReferences,
        quoteReplies,
        sideChatReferences,
        codeComments: getCodeCommentContexts(),
      }),
    [
      composerAttachments,
      conversationSelectionReferences,
      getCodeCommentContexts,
      quoteReplies,
      sideChatReferences,
      workspaceKey,
    ],
  );

  const handlePasteSnapshot = useCallback(
    (snapshot: ComposerContextSnapshot) => {
      const restored = extractComposerContextsFromSnapshot(snapshot, {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId,
      });
      pasteConversationSelections({ sessionId, workspaceKey }, restored.conversationSelections);
      for (const quote of restored.quoteReplies) addQuoteReply(quote);
      for (const sideChat of restored.sideChatReferences) addSideChatReference(sideChat);
      if (restored.codeComments.length > 0) {
        const comments = [...getCodeCommentContexts()];
        for (const comment of restored.codeComments) {
          if (comments.some((current) =>
            current.sourcePath === comment.sourcePath &&
            current.startLine === comment.startLine &&
            current.endLine === comment.endLine &&
            current.comment === comment.comment &&
            current.selectedText === comment.selectedText,
          )) continue;
          comments.push(comment);
        }
        replaceCodeCommentContexts(comments);
      }
      const input = inputApiRef.current;
      if (input) restoreComposerSnapshotFiles(input, restored.fileMentions, workspacePath);
      return restored.chipCount > 0;
    },
    [
      addQuoteReply,
      addSideChatReference,
      getCodeCommentContexts,
      replaceCodeCommentContexts,
      sessionId,
      workspaceKey,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const topContentNode = useMemo(() => {
    if (
      composerAttachments.length === 0 &&
      !selectedDesign &&
      codeCommentContexts.length === 0 &&
      webElementContexts.length === 0 &&
      pptxElementReferences.length === 0 &&
      conversationSelectionReferences.length === 0 &&
      quoteReplies.length === 0 &&
      sideChatReferences.length === 0 &&
      browserTabMentions.length === 0 &&
      !modelOverride &&
      !outputSchema &&
      !ideContext.entry &&
      mcpAppContext.entries.length === 0
    ) {
      return null;
    }
    return (
      <div className="flex max-w-full flex-col items-start gap-2">
        {composerAttachments.length > 0 ? (
          <Attachments
            variant="inline"
            className="flex max-w-full flex-wrap gap-2"
            data-composer-file-attachments-row="true"
          >
            {orderedComposerAttachments.map((attachment) => {
              const isClipboardTextAttachment = attachment.sourceKind === "clipboard-text";
              const isMediaAttachment = isMediaChatComposerAttachment(attachment);
              // A path-only image or video has no thumbnail to show, so it is laid out as a labeled
              // file chip with its name (specs/conversation-actions.md, "Attachment chip labels").
              const isMediaTile = composerAttachmentShowsThumbnail(attachment);
              const isVideoAttachment = isVideoChatComposerAttachment(attachment);
              const isPdfAttachment = isPdfChatComposerAttachment(attachment);
              const mediaType = attachment.objectUrl
                ? attachment.mimeType
                : attachment.mimeType.startsWith("image/")
                  ? "application/octet-stream"
                  : attachment.mimeType;
              const canPreviewImageAttachment =
                Boolean(attachment.objectUrl) && isImageChatComposerAttachment(attachment);
              const canPreviewVideoAttachment = Boolean(attachment.objectUrl) && isVideoAttachment;
              const canPreviewPdfAttachment = Boolean(attachment.objectUrl) && isPdfAttachment;
              const canPreviewDialogAttachment =
                Boolean(attachment.objectUrl) &&
                isDialogPreviewKind(attachmentPreviewKind(attachment.mimeType, attachment.filename));
              const fileDisplayDescriptor = resolveFileDisplayDescriptor(
                attachment.localPath ?? attachment.filename,
              );
              const uploadStatusLabel =
                attachment.uploadStatus === "uploading"
                  ? intl.formatMessage(
                      { id: "chat.attachments.upload.uploading" },
                      { progress: String(attachment.uploadProgress) },
                    )
                  : attachment.uploadStatus === "failed"
                    ? intl.formatMessage(
                        { id: "chat.attachments.upload.failed" },
                        { message: attachment.uploadError ?? "unknown" },
                      )
                    : intl.formatMessage({
                        id: `chat.attachments.upload.${attachment.uploadStatus}`,
                      });
              const showUploadStatus =
                !attachment.localZeroCopy &&
                (attachment.uploadStatus !== "ready" || attachment.showComplete);
              return (
                <Attachment
                  key={attachment.id}
                  variant={isMediaTile ? "grid" : "inline"}
                  title={isMediaTile ? attachment.filename : undefined}
                  data-composer-attachment-kind={
                    isVideoAttachment
                      ? "video"
                      : isMediaAttachment
                        ? "image"
                        : isPdfAttachment
                          ? "pdf"
                          : "file"
                  }
                  data-testid={testId(TID_V4_ATTACHMENT, attachment.id)}
                  data-upload-status={attachment.uploadStatus}
                  className={
                    isMediaTile
                      ? "relative size-12 overflow-hidden rounded-lg bg-surface after:pointer-events-none after:absolute after:inset-0 after:rounded-lg after:border after:border-border after:content-['']"
                      : "h-12 w-fit max-w-full min-w-0 gap-2 rounded-lg border border-border bg-surface p-1.5 pr-6 [--attachment-bg:var(--color-surface)] hover:bg-surface-hover"
                  }
                  data={{
                    id: attachment.id,
                    type: "file",
                    filename: attachment.filename,
                    ...(isClipboardTextAttachment
                      ? {
                          description: intl.formatMessage(
                            {
                              id: "chat.attachments.clipboardText.description",
                            },
                            {
                              lineCount: formatAttachmentLineCount(attachment, locale),
                            },
                          ),
                          displayName: intl.formatMessage({
                            id: "chat.attachments.clipboardText",
                          }),
                          sourceKind: "clipboard-text" as const,
                        }
                      : {}),
                    mediaType,
                    url: attachment.objectUrl ?? "",
                  }}
                  onRemove={() => attachmentsApi.removeAttachment(attachment.id)}
                  // Route PDFs to the dedicated PdfViewer, show file-type icons for non-media files so
                  // ordinary documents are never rendered as broken images, and keep images/videos in one
                  // ordered gallery for continuous navigation.
                  onOpen={
                    canPreviewImageAttachment || canPreviewVideoAttachment
                      ? () => {
                          const previewIndex = composerMediaPreviewItems.findIndex(
                            (item) => item.src === attachment.objectUrl,
                          );
                          if (previewIndex < 0) return;
                          setAttachmentPreviewIndex(previewIndex);
                          setAttachmentPreviewOpen(true);
                        }
                      : canPreviewDialogAttachment
                        ? () => {
                            setPdfAttachmentPreview({
                              filename: attachment.filename,
                              mediaType: attachment.mimeType,
                              url: attachment.objectUrl,
                            });
                            setPdfAttachmentPreviewOpen(true);
                          }
                      : canPreviewPdfAttachment
                        ? () => {
                            setPdfAttachmentPreview({
                              filename: attachment.filename,
                              mediaType: "application/pdf",
                              url: attachment.objectUrl,
                            });
                            setPdfAttachmentPreviewOpen(true);
                          }
                        : undefined
                  }
                  openLabel={
                    canPreviewVideoAttachment
                      ? videoAttachmentPreviewTitle
                      : canPreviewImageAttachment
                        ? attachmentPreviewTitle
                        : canPreviewPdfAttachment
                          ? intl.formatMessage({ id: "chat.attachments.preview.openPdf" })
                          : canPreviewDialogAttachment
                            ? intl.formatMessage({
                                id:
                                  attachmentPreviewKind(attachment.mimeType, attachment.filename) === "audio"
                                    ? "chat.attachments.preview.openAudio"
                                    : "chat.attachments.preview.openText",
                              })
                            : undefined
                  }
                >
                  <div
                    className={cn(
                      "relative shrink-0",
                      isMediaTile ? "size-full" : "size-9 rounded-md bg-background",
                    )}
                  >
                    <AttachmentPreview
                      className={cn(
                        isMediaTile ? "size-full rounded-none" : "size-9 rounded-md",
                      )}
                      fallbackIcon={
                        isClipboardTextAttachment ? (
                          <ClipboardPenLineIcon className="size-3.5 text-muted-foreground" />
                        ) : (
                          <FileDisplayIcon
                            src={fileDisplayDescriptor.fileIconSrc}
                            size={16}
                            className="size-4 shrink-0"
                          />
                        )
                      }
                    />
                    {showUploadStatus && isMediaTile ? (
                      <span
                        data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_PROGRESS, attachment.id)}
                        role={attachment.uploadStatus === "failed" ? "alert" : "status"}
                        aria-label={uploadStatusLabel}
                        className="absolute inset-0 grid place-items-center rounded-lg bg-background/85 text-ui-xs font-semibold text-foreground"
                      >
                        <svg
                          aria-hidden="true"
                          className="absolute inset-0 size-full -rotate-90 text-brand"
                          viewBox="0 0 24 24"
                        >
                          <circle
                            className="stroke-border"
                            cx="12"
                            cy="12"
                            fill="none"
                            pathLength="100"
                            r="9"
                            strokeWidth="2"
                          />
                          <circle
                            className={
                              attachment.uploadStatus === "failed"
                                ? "stroke-destructive"
                                : "stroke-current"
                            }
                            cx="12"
                            cy="12"
                            fill="none"
                            pathLength="100"
                            r="9"
                            strokeDasharray={`${attachment.uploadProgress} 100`}
                            strokeLinecap="round"
                            strokeWidth="2"
                          />
                        </svg>
                        <span className="relative">
                          {attachment.uploadStatus === "failed"
                            ? "!"
                            : `${attachment.uploadProgress}%`}
                        </span>
                      </span>
                    ) : null}
                  </div>
                  {!isMediaTile ? (
                    isClipboardTextAttachment ? (
                      <AttachmentInfo className="max-w-48 text-ui-base text-foreground" />
                    ) : attachment.localPath ? (
                      <FilePillDragHandle
                        filePath={attachment.localPath}
                        label={attachment.filename}
                        workspacePath={workspacePath}
                        workspaceIdentity={workspaceIdentity}
                        remoteSessionId={remoteSessionId}
                        platform={peerPlatform}
                        className="min-w-0 max-w-44 flex-1 border-0 bg-transparent px-0 py-0 hover:bg-transparent"
                      >
                        <div className="min-w-0 flex-1">
                          <span
                            className="block truncate text-ui-base font-medium text-foreground"
                            title={attachment.filename}
                          >
                            {attachment.filename}
                          </span>
                          <span className="block truncate text-ui-sm font-normal text-foreground-subtle">
                            {attachmentTypeLabel(attachment.filename, attachment.mimeType)}
                          </span>
                        </div>
                      </FilePillDragHandle>
                    ) : (
                      <div className="min-w-0 max-w-40 flex-1">
                        <span
                          className="block truncate text-ui-base font-medium text-foreground"
                          title={attachment.filename}
                        >
                          {attachment.filename}
                        </span>
                        <span className="block truncate text-ui-sm font-normal text-foreground-subtle">
                          {attachmentTypeLabel(attachment.filename, attachment.mimeType)}
                        </span>
                      </div>
                    )
                  ) : null}
                  {showUploadStatus && !isMediaTile ? (
                    <span
                      data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_PROGRESS, attachment.id)}
                      role={attachment.uploadStatus === "failed" ? "alert" : "status"}
                      title={uploadStatusLabel}
                      className={cn(
                        "max-w-28 truncate text-ui-sm font-normal text-foreground-subtle",
                        attachment.uploadStatus === "failed" && "text-destructive",
                      )}
                    >
                      {attachment.uploadStatus === "uploading"
                        ? `${attachment.uploadProgress}%`
                        : uploadStatusLabel}
                    </span>
                  ) : null}
                  {attachment.uploadStatus === "failed" ? (
                    <button
                      type="button"
                      data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_RETRY, attachment.id)}
                      aria-label={intl.formatMessage(
                        { id: "chat.attachments.upload.retryNamed" },
                        { name: attachment.filename },
                      )}
                      title={uploadStatusLabel}
                      className="grid size-5 shrink-0 place-items-center rounded-md text-destructive hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        attachmentsApi.retryAttachment(attachment.id);
                      }}
                    >
                      <RotateCcwIcon className="size-3" />
                    </button>
                  ) : null}
                  {canPreviewImageAttachment ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-composer-attachment-annotate={attachment.id}
                      aria-label={intl.formatMessage(
                        { id: "chat.sketch.annotate" },
                        { name: attachment.filename },
                      )}
                      className="absolute left-0.5 top-0.5 z-20 size-3.5 rounded-full bg-primary p-0 text-primary-foreground opacity-0 transition-opacity hover:bg-primary/80 hover:text-primary-foreground group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setSketchTarget({
                          imageUrl: attachment.objectUrl,
                          imageName: attachment.filename,
                          replaceAttachmentId: attachment.id,
                        });
                      }}
                    >
                      <PencilIcon className="size-2.5" />
                    </Button>
                  ) : null}
                  {attachment.localPath ? (
                    <LocalFileActionsMenu path={attachment.localPath} platform={peerPlatform}
                      {...(isMediaTile ? { className: "absolute bottom-0.5 left-0.5 z-20 bg-surface" } : {})} />
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-composer-attachment-remove={attachment.id}
                    aria-label={intl.formatMessage({
                      id: "chat.attachments.remove",
                    })}
                    className="absolute right-0.5 top-0.5 z-20 size-3.5 rounded-full bg-primary p-0 text-primary-foreground opacity-0 transition-opacity hover:bg-primary/80 hover:text-primary-foreground group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      attachmentsApi.removeAttachment(attachment.id);
                    }}
                  >
                    <XIcon className="size-2.5" />
                  </Button>
                </Attachment>
              );
            })}
          </Attachments>
        ) : null}
        {imageNotice ? (
          <p role="note" className="px-1 text-ui-sm text-warning" data-testid="composer-image-unavailable">
            {imageNotice}
          </p>
        ) : null}
        {selectedDesign ||
        codeCommentContexts.length > 0 ||
        webElementContexts.length > 0 ||
        pptxElementReferences.length > 0 ||
        conversationSelectionReferences.length > 0 ||
        quoteReplies.length > 0 ||
        sideChatReferences.length > 0 ||
        browserTabMentions.length > 0 ||
        modelOverride ||
        outputSchema ||
        ideContext.entry ||
        mcpAppContext.entries.length > 0 ? (
          <div
            className="flex max-w-full flex-wrap items-center gap-2"
            data-composer-context-attachments-row="true"
          >
            {outputSchema ? (
              <span className="inline-flex h-6 items-center gap-1 rounded-lg border border-border bg-surface pl-2 text-ui-sm" data-testid="composer-output-schema-chip">
                Output schema
                <Button type="button" variant="ghost" size="xs" className="size-6 p-0" aria-label="Remove output schema"
                  disabled={disabled || pendingUploadSend.isWaitingForUploads} onClick={() => updateOutputSchema(null)}>
                  <XIcon className="size-3" aria-hidden />
                </Button>
              </span>
            ) : null}
            {modelOverride ? (
              <ModelOverrideChip
                override={modelOverride}
                onClear={() => setModelOverride(null)}
              />
            ) : null}
            {quoteReplies.map((quote) => (
              <QuoteReplyChip
                key={quote.id}
                quote={quote}
                onRemove={removeQuoteReply}
              />
            ))}
            {sideChatReferences.map((reference) => (
              <SideChatReferenceChip
                key={reference.id}
                reference={reference}
                onRemove={removeSideChatReference}
              />
            ))}
            {browserTabMentions.map((mention) => (
              <BrowserTabMentionChip
                key={mention.tabId}
                mention={mention}
                loading={Boolean(loadingBrowserTabIds[mention.tabId])}
                error={browserTabErrorById[mention.tabId]}
                onIncludePageText={(tabId) => void includeBrowserTabText(tabId)}
                onRemove={removeBrowserTabMention}
              />
            ))}
            {selectedDesign ? (
              <DesignImplementationChip
                selection={selectedDesign}
                onRemove={() => removeSelectedDesign()}
              />
            ) : null}
            <CodeCommentAttachmentChip
              comments={codeCommentContexts}
              onRemove={removeCodeCommentContext}
              onRemoveAll={clearCodeCommentContexts}
            />
            <WebElementContextAttachmentChip
              contexts={webElementContexts}
              onRemove={removeWebElementContext}
              onRemoveAll={clearWebElementContexts}
            />
            <AppWindowContextAttachmentChip
              contexts={appWindowContexts}
              onRemove={removeAppWindowContext}
              onRemoveAll={clearAppWindowContexts}
            />
            <PptxElementReferenceChip
              references={pptxElementReferences}
              onOpen={onOpenCodeViewer ? openPptxElementReference : undefined}
              onRemove={removePptxElementReference}
              onRemoveAll={clearPptxElementReferences}
            />
            <ConversationSelectionReferenceChip
              references={conversationSelectionReferences}
              onRemove={removeConversationSelectionReference}
              onRemoveAll={clearConversationSelectionReferences}
            />
            {ideContext.entry ? (
              <IdeContextChip
                entry={ideContext.entry}
                onIncludedChange={ideContext.setIncluded}
                onRemove={ideContext.remove}
              />
            ) : null}
            {mcpAppContext.entries.map((entry) => (
              <McpAppContextChip
                key={entry.instanceKey}
                entry={entry}
                onIncludedChange={(included) =>
                  mcpAppContext.setIncluded(entry.instanceKey, included)
                }
                onRemove={() => mcpAppContext.remove(entry.instanceKey)}
              />
            ))}
          </div>
        ) : null}
      </div>
    );
  }, [
    attachmentPreviewTitle,
    attachmentsApi,
    clearCodeCommentContexts,
    clearConversationSelectionReferences,
    clearWebElementContexts,
    clearPptxElementReferences,
    clearAppWindowContexts,
    codeCommentContexts,
    selectedDesign,
    removeSelectedDesign,
    composerAttachments,
    composerMediaPreviewItems,
    orderedComposerAttachments,
    intl,
    locale,
    removeCodeCommentContext,
    removeConversationSelectionReference,
    removeWebElementContext,
    removePptxElementReference,
    removeAppWindowContext,
    conversationSelectionReferences,
    quoteReplies,
    removeQuoteReply,
    sideChatReferences,
    removeSideChatReference,
    browserTabMentions,
    loadingBrowserTabIds,
    browserTabErrorById,
    includeBrowserTabText,
    removeBrowserTabMention,
    peerPlatform,
    remoteSessionId,
    workspaceIdentity,
    workspacePath,
    modelOverride,
    outputSchema,
    updateOutputSchema,
    disabled,
    pendingUploadSend.isWaitingForUploads,
    ideContext,
    mcpAppContext,
    webElementContexts,
    pptxElementReferences,
    appWindowContexts,
    onOpenCodeViewer,
    openPptxElementReference,
  ]);

  // Send/Stop footer controls (model/thought/usage on the left, Stop or Send on the right).
  // Memoized so high-frequency streaming snapshot updates do not rebuild Tooltip/Select subtrees on every token.
  const composerUsage = snapshot?.usage ?? null;
  const composerPhase = snapshot?.control.phase ?? null;
  const handleSelectModelTrace = useCallback(
    (nextProvider: string, nextModel: string, sourceModel: ModelSelectionSource | null) =>
      (() => onSelectModel(nextProvider, nextModel, sourceModel))(),
    [onSelectModel],
  );
  // Google file menu (specs/google-workspace-in-place-edit.md): the reference is added for review, never sent.
  const insertGoogleFileReference = useCallback(
    (addition: string) => {
      const inputApi = inputApiRef.current;
      if (!inputApi) return;
      const next = appendComposerText(inputApi.getMarkdown(), addition);
      inputApi.setText(next);
      updateText(next);
      inputApi.focus();
    },
    [updateText],
  );

  // Design entry (specs/design-mode.md, row 2888b): seeds "/design " for the user to finish; never sends.
  const seedDesignEntry = useCallback(() => {
    const inputApi = inputApiRef.current;
    if (!inputApi) return;
    const next = seedDesignCommand(inputApi.getMarkdown());
    inputApi.setText(next);
    updateText(next);
    inputApi.focus();
  }, [updateText]);

  // Isolate draft `text` from composerOptionsControlsNode so keystrokes do not invalidate
  // V4ComposerOptions or V4ComposerModelControls (specs/runtime-and-ui-performance.md §5).
  const [folderScopeTextStore] = useState(() => createComposerFolderScopeTextStore(""));
  useEffect(() => {
    folderScopeTextStore.setText(text);
  }, [folderScopeTextStore, text]);
  const handleToggleShellMode = useCallback(() => {
    setShellMode((value) => !value);
  }, []);
  const handleSubagentDelegationChange = useCallback(
    (nextMode: Parameters<NonNullable<typeof onSetSubagentDelegation>>[0]) => {
      if (!onSetSubagentDelegation) return;
      void onSetSubagentDelegation(nextMode).then(
        (applied) => applied && setDelegationPick({ sessionId: sessionId ?? undefined, mode: nextMode }),
      );
    },
    [onSetSubagentDelegation, sessionId],
  );
  const handleServiceTierSelectionChange = useMemo(
    () =>
      onSetTaskServiceTier ??
      (onSetTaskFastMode
        ? (selection: TaskServiceTierSelection) => onSetTaskFastMode(selection === "priority")
        : undefined),
    [onSetTaskFastMode, onSetTaskServiceTier],
  );

  // Control grouping (specs/composer-controls.md): every composer control outside the primary
  // set (attach, permission, model, thinking, voice, Send/Stop) as one labelled row of the
  // Options popover. Same components, owners and command paths as before; only their place in
  // the footer changes. Passed to V4ComposerModelControls, which adds its own secondaries.
  // Live voice sits in Options at rest; while it runs, its button returns to the primary row so
  // "End live voice" stays one click away (specs/composer-controls.md, "Control grouping").
  const voiceModeControls = useVoiceModeControls(sessionId ?? null);
  const voiceModeRunning =
    voiceModeControls !== null && voiceModeControls.phase !== "off" && voiceModeControls.phase !== "error";
  const composerOptionsControlsNode = useMemo(
    () => (
      <>
        <ComposerOptionsSection title="Agent">
        <ComposerOptionsRow label="Agent">
          <V4ComposerExternalAgentPicker
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            sessionId={sessionId ?? null}
            sessionExternalAgent={sessionExternalAgent}
            disabled={disabled}
          />
        </ComposerOptionsRow>
        {externalAgentActive ? null : (
          <>
            <ComposerOptionsRow label="Agent profile">
              <V4ComposerAgentProfilePicker
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                sessionId={sessionId}
                sessionAgentProfile={snapshot?.config.agentProfile}
                disabled={disabled}
                draftPlanEnabled={draftConfig?.planEnabled ?? false}
                draftMode={draftConfig?.mode}
                modelSelectionView={modelSelectionView}
                onSelectModel={onSelectModel}
                onSelectThought={onSelectThought}
                onSwitchMode={onSwitchMode}
              />
            </ComposerOptionsRow>
            {/* specs/permission-profiles.md: the draft's permission profile, or the task's chip. */}
            <ComposerOptionsRow label="Permission profile">
              <V4ComposerPermissionProfilePicker
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                sessionId={sessionId ?? null}
                sessionPermissionProfile={snapshot?.config.permissionProfile}
                disabled={disabled}
                draftMode={draftConfig?.mode}
                onSwitchMode={onSwitchMode}
              />
            </ComposerOptionsRow>
            {sessionId === null || sessionId === undefined ? (
              // specs/scoped-models.md: folder models apply to the new-task draft only.
              <ComposerOptionsRow label="Folder model">
                <V4ComposerFolderScope
                  textStore={folderScopeTextStore}
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  draftMode={draftConfig?.mode}
                  draftPlanEnabled={draftConfig?.planEnabled ?? false}
                  modelSelectionView={modelSelectionView}
                  onSelectModel={onSelectModel}
                  onSelectThought={onSelectThought}
                  onSwitchMode={onSwitchMode}
                />
              </ComposerOptionsRow>
            ) : null}
            <ComposerOptionsRow label="Computer Use">
              <V4ComposerComputerUseEntry workspaceIdentity={workspaceIdentity} />
            </ComposerOptionsRow>
          </>
        )}
        </ComposerOptionsSection>
        {externalAgentActive ? null : (
          <>
            <ComposerOptionsSection title="Task">
            <ComposerOptionsRow label="Output schema" detail={outputSchema ? "Attached" : undefined}>
              <Button type="button" size="xs" variant="ghost" disabled={disabled || pendingUploadSend.isWaitingForUploads}
                data-testid="composer-output-schema-trigger" aria-label={outputSchema ? "Edit output schema" : "Add output schema"}
                onClick={() => setOutputSchemaEditorScope(outputSchemaScope)}>
                {outputSchema ? "Edit" : "Add"}
              </Button>
            </ComposerOptionsRow>
            <ComposerOptionsRow label="Tool settings">
              <V4ComposerToolSettings workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
            </ComposerOptionsRow>
            <ComposerOptionsRow label="Design">
              <V4ComposerDesignEntry sessionId={sessionId} disabled={disabled} onSeed={seedDesignEntry} />
            </ComposerOptionsRow>
            {sessionId && onSetTaskMcpServerEnabled ? (
              <ComposerOptionsRow
                label="Connectors"
                detail={snapshot?.config.disabledMcpServers?.length ? `${snapshot.config.disabledMcpServers.length} off` : "All on"}
              >
                <V4ComposerConnectorsMenu
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  disabledServers={snapshot?.config.disabledMcpServers ?? EMPTY_DISABLED_MCP_SERVERS}
                  disabled={disabled}
                  onToggle={onSetTaskMcpServerEnabled}
                />
              </ComposerOptionsRow>
            ) : null}
            {sessionId && onSetContextLimit ? (
              <ComposerOptionsRow
                label="Context size"
                detail={snapshot?.config.contextLimit ? `${Math.round(snapshot.config.contextLimit / 1024)}k` : "Auto"}
              >
                <V4ComposerContextLimit
                  limit={snapshot?.config.contextLimit}
                  modelWindow={snapshot?.config.contextLimit === undefined ? snapshot?.usage.contextWindow?.maxTokens : undefined}
                  disabled={disabled}
                  onChange={onSetContextLimit}
                />
              </ComposerOptionsRow>
            ) : null}
            <ComposerOptionsRow label="Google Drive file">
              <V4ComposerGoogleFileMenu
                workspaceIdentity={workspaceIdentity}
                disabled={disabled}
                onInsertText={insertGoogleFileReference}
              />
            </ComposerOptionsRow>
            <ComposerOptionsRow label="Command sandbox">
              <CommandSandboxStatusChip
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
              />
            </ComposerOptionsRow>
            <ComposerOptionsRow label="Always instructions">
              <AlwaysInstructionsChip
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
              />
            </ComposerOptionsRow>
            </ComposerOptionsSection>
            <ComposerOptionsSection title="Models">
            {onSetAdvisorModel ? (
              <ComposerOptionsRow label="Advisor model" detail={snapshot?.config.advisorModel?.modelId ?? "None"}>
                <V4ComposerAdvisorPicker
                  modelSelectionView={modelSelectionView}
                  advisorModel={snapshot?.config.advisorModel}
                  disabled={disabled}
                  onChange={onSetAdvisorModel}
                />
              </ComposerOptionsRow>
            ) : null}
            {onSetSubagentDelegation ? (
              <ComposerOptionsRow
                label="Subagents"
                detail={
                  (delegationChosen ?? snapshot?.config.subagentDelegation) === "off"
                    ? "Off"
                    : (delegationChosen ?? snapshot?.config.subagentDelegation) === "proactive"
                      ? "Proactive"
                      : "On request"
                }
              >
                <V4ComposerDelegationPicker
                  mode={delegationChosen ?? snapshot?.config.subagentDelegation}
                  disabled={disabled}
                  onChange={handleSubagentDelegationChange}
                />
              </ComposerOptionsRow>
            ) : null}
            {onSetTaskRouting ? (
              <ComposerOptionsRow label="Task routing" detail={snapshot?.config.taskRouting ? "Configured" : "Off"}>
                <V4ComposerRoutingControl
                  modelSelectionView={modelSelectionView}
                  taskRouting={snapshot?.config.taskRouting}
                  hasAdvisor={Boolean(snapshot?.config.advisorModel)}
                  disabled={disabled}
                  onSave={onSetTaskRouting}
                />
              </ComposerOptionsRow>
            ) : null}
            {snapshot?.config.agentProfile?.generationDefaults ? (
              <ComposerOptionsRow label="Generation defaults">
                <span
                  data-testid="composer-generation-defaults"
                  title={`${snapshot.config.agentProfile.name} generation defaults`}
                  className="max-w-44 truncate text-ui-sm text-foreground-subtle"
                >
                  {describeAgentGenerationDefaults(snapshot.config.agentProfile.generationDefaults)}
                </span>
              </ComposerOptionsRow>
            ) : null}
            {taskPresetNote ? (
              <ComposerOptionsRow label="Task preset">
                <ComposerTaskPresetNote
                  presetName={taskPresetNote.presetName}
                  knobs={taskPresetNote.knobs}
                  usingDefaults={taskPresetNote.usingDefaults}
                  onUseModelDefaults={chooseTaskPresetDefaults}
                  onUseTunedPreset={chooseTunedTaskPreset}
                />
              </ComposerOptionsRow>
            ) : null}
            {/* Row 2585: the saved per-agent speculation setting travels with each request; say so. */}
            {snapshot?.config.agentProfile?.generationDefaults?.speculation ? (
              <ComposerOptionsRow label="Speculation">
                <span
                  data-testid="composer-speculation"
                  data-speculation={engineSpeculationRequest(snapshot.config.agentProfile.generationDefaults.speculation)}
                  title="Sent with every request of this conversation; the Orvlet Engine applies it per request."
                  className="max-w-44 truncate text-ui-sm text-foreground-subtle"
                >
                  {snapshot.config.agentProfile.generationDefaults.speculation} · per request
                </span>
              </ComposerOptionsRow>
            ) : null}
            </ComposerOptionsSection>
          </>
        )}
        <ComposerOptionsSection title="Workspace">
        {voiceModeRunning ? null : (
          <ComposerOptionsRow label="Voice conversation">
            <V4ComposerVoiceModeButton sessionId={sessionId ?? null} disabled={disabled} />
          </ComposerOptionsRow>
        )}
        <ComposerOptionsRow label="Background work">
          <ConversationBackgroundWorkTrigger
            backgroundWorks={snapshot?.backgroundWorks ?? EMPTY_BACKGROUND_WORKS}
            runningSubagentCount={runningSubagentCount}
            onOpen={onOpenRunningBackgroundWorks}
            openTarget={backgroundWorkOpenTarget}
          />
        </ComposerOptionsRow>
        <ComposerOptionsRow label="Skills">
          <V4ComposerSkillsButton workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} disabled={disabled} />
        </ComposerOptionsRow>
        <ComposerOptionsRow label="Shell mode" detail={shellMode ? "On" : "Off"}>
          <V4ComposerShellModeButton active={shellMode} disabled={disabled} onToggle={handleToggleShellMode} />
        </ComposerOptionsRow>
        </ComposerOptionsSection>
      </>
    ),
    [
      chooseTaskPresetDefaults,
      chooseTunedTaskPreset,
      taskPresetNote,
      voiceModeRunning,
      disabled,
      draftConfig,
      externalAgentActive,
      sessionExternalAgent,
      folderScopeTextStore,
      outputSchema,
      outputSchemaScope,
      pendingUploadSend.isWaitingForUploads,
      handleSubagentDelegationChange,
      handleToggleShellMode,
      insertGoogleFileReference,
      seedDesignEntry,
      modelSelectionView,
      onSelectModel,
      onSelectThought,
      onSwitchMode,
      onSetAdvisorModel,
      onSetSubagentDelegation,
      onSetTaskRouting,
      onSetTaskMcpServerEnabled,
      onSetContextLimit,
      onOpenRunningBackgroundWorks,
      backgroundWorkOpenTarget,
      runningSubagentCount,
      sessionId,
      shellMode,
      delegationChosen,
      snapshot?.backgroundWorks,
      snapshot?.config.advisorModel,
      snapshot?.config.agentProfile,
      snapshot?.config.contextLimit,
      snapshot?.config.disabledMcpServers,
      snapshot?.config.permissionProfile,
      snapshot?.config.subagentDelegation,
      snapshot?.config.taskRouting,
      snapshot?.usage.contextWindow?.maxTokens,
      workspaceIdentity,
      workspacePath,
    ],
  );
  // Stabilize ComposerContextUsageBar derived inputs and callbacks so typing in the composer
  // never defeats memo(ComposerContextUsageBar) (specs/runtime-and-ui-performance.md §5).
  const composerActiveModelId =
    draftConfig?.modelSelection?.modelId ??
    snapshot?.config.modelSelection?.modelId ??
    snapshot?.config.model ??
    modelSelectionView?.effectiveSelection?.modelId;
  const composerActiveProviderId =
    draftConfig?.modelSelection?.providerId ??
    snapshot?.config.modelSelection?.providerId ??
    snapshot?.config.provider ??
    modelSelectionView?.effectiveSelection?.providerId;
  const composerOfflineMode = composerSettingsSnapshot?.offlineMode === true;
  const contextUsageTargets = useMemo(() => {
    const computed = computeComposerContextUsage(composerUsage);
    if (!computed) return { largerWindowTarget: null, inlinePccOptIn: null };
    return {
      largerWindowTarget: resolveLargerWindowUpgradeTarget({
        activeModelId: composerActiveModelId,
        activeProviderId: composerActiveProviderId,
        currentMaxTokens: computed.maxTokens,
        offlineMode: composerOfflineMode,
        percent: computed.percent,
        providers: modelSelectionView?.providers,
      }),
      inlinePccOptIn: resolveInlinePccOptInTarget({
        activeModelId: composerActiveModelId,
        activeProviderId: composerActiveProviderId,
        currentMaxTokens: computed.maxTokens,
        offlineMode: composerOfflineMode,
        providers: modelSelectionView?.providers,
      }),
    };
  }, [
    composerActiveModelId,
    composerActiveProviderId,
    composerOfflineMode,
    composerUsage,
    modelSelectionView?.providers,
  ]);
  const allToolsWithheld = Boolean(withheldToolsForDraft?.includes("*"));
  const handleCompactContextUsage = useMemo(
    () => (onSendCompressionCommand ? () => onSendCompressionCommand("/compact") : undefined),
    [onSendCompressionCommand],
  );
  const handleSwitchToLargerWindow = useMemo(
    () =>
      contextUsageTargets.largerWindowTarget
        ? () =>
            handleSelectModelTrace(
              contextUsageTargets.largerWindowTarget!.providerId,
              contextUsageTargets.largerWindowTarget!.modelId,
              null,
            )
        : undefined,
    [contextUsageTargets.largerWindowTarget, handleSelectModelTrace],
  );
  const handleToggleWithholdAllTools = useCallback(() => {
    if (allToolsWithheld) clearTurnToolWithholding(workspaceKey);
    else setTurnToolWithholding(workspaceKey, ["*"]);
  }, [allToolsWithheld, workspaceKey]);
  const handleEnableInlinePcc = useMemo(
    () =>
      contextUsageTargets.inlinePccOptIn && services?.providerSettingsService
        ? () => {
            const target = contextUsageTargets.inlinePccOptIn!;
            setEnablingInlinePcc(true);
            void services.providerSettingsService
              .setPersonalModelEnabled(target.providerId, target.modelId, true)
              .then(() => {
                modelSelectionReload?.();
                handleSelectModelTrace(target.providerId, target.modelId, null);
              })
              .catch((err: unknown) => {
                toast(
                  err instanceof Error
                    ? err.message
                    : "Could not enable Apple Private Cloud Compute.",
                );
              })
              .finally(() => {
                setEnablingInlinePcc(false);
              });
          }
        : undefined,
    [
      contextUsageTargets.inlinePccOptIn,
      handleSelectModelTrace,
      modelSelectionReload,
      services?.providerSettingsService,
    ],
  );
  // Composer declutter (specs/composer-controls.md, "Control grouping"): the normal-headroom
  // context meter is an Options row, not a toolbar item. It keeps the inline variant (which
  // renders nothing at amber/critical headroom, where the footer bar takes over, so its row hides).
  const contextWindowMeterNode = useMemo(
    () => (
      <ComposerContextUsageBar
        inline
        usage={composerUsage}
        disabled={disabled || pending}
        onCompact={handleCompactContextUsage}
        largerWindowLabel={contextUsageTargets.largerWindowTarget?.label}
        largerWindowTitle={contextUsageTargets.largerWindowTarget?.title}
        largerWindowIsLocal={contextUsageTargets.largerWindowTarget?.isLocal}
        onSwitchToLargerWindow={handleSwitchToLargerWindow}
        allToolsWithheld={allToolsWithheld}
        onToggleWithholdAllTools={handleToggleWithholdAllTools}
        inlinePccOptInLabel={contextUsageTargets.inlinePccOptIn?.label}
        inlinePccOptInBusy={enablingInlinePcc}
        onEnableInlinePcc={handleEnableInlinePcc}
      />
    ),
    [
      allToolsWithheld,
      composerUsage,
      contextUsageTargets.inlinePccOptIn?.label,
      contextUsageTargets.largerWindowTarget?.isLocal,
      contextUsageTargets.largerWindowTarget?.label,
      contextUsageTargets.largerWindowTarget?.title,
      disabled,
      enablingInlinePcc,
      handleCompactContextUsage,
      handleEnableInlinePcc,
      handleSwitchToLargerWindow,
      handleToggleWithholdAllTools,
      pending,
    ],
  );
  // Isolate static/slowly-changing model + options footer controls from typing-frequency props
  // (`canSend`, `hasDraftToSubmit`, `showStopControl`) so keystrokes never re-render model controls.
  const modelControlsSectionNode = useMemo(
    () => (
      <span className="flex min-w-0 max-w-full shrink items-center gap-1 empty:hidden group-data-[composer-stacked=true]/toolbar:flex-1">
        {externalAgentActive ? (
          <>
            <V4ComposerExternalAgentUsage usage={composerUsage} />
            <V4ComposerOptions disabled={disabled}>
              {composerOptionsControlsNode}
              <ComposerOptionsSection title="Context & account">
                <ComposerOptionsRow label="Context window" slotClassName={COMPOSER_OPTIONS_TOOLBAR_VARIANT_SLOT}>
                  {contextWindowMeterNode}
                </ComposerOptionsRow>
              </ComposerOptionsSection>
            </V4ComposerOptions>
          </>
        ) : (
          <V4ComposerModelControls
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            modelSelectionView={modelSelectionView}
            modelSelectionState={modelSelectionState}
            modelSelectionReload={modelSelectionReload}
            sessionId={sessionId ?? null}
            phase={composerPhase}
            provider={provider}
            draftMode={draftMode}
            draftConfig={draftConfig}
            serviceTierSelection={
              (draftMode
                ? draftConfig?.serviceTierSelection
                : snapshot?.config.serviceTierSelection) ??
              ((draftMode ? draftConfig?.fastMode : snapshot?.config.fastMode) === true
                ? "priority"
                : "inherit")
            }
            onServiceTierSelectionChange={handleServiceTierSelectionChange}
            usage={composerUsage}
            disabled={disabled}
            activeConfigPicker={activeConfigPicker}
            modelPickerInitialSearch={modelPickerInitialSearch}
            onConfigPickerOpenChange={handleConfigPickerOpenChange}
            onSelectModel={handleSelectModelTrace}
            onSelectThought={onSelectThought}
            onSwitchMode={onSwitchMode}
            onRecoverCustomModelSelection={onRecoverCustomModelSelection}
            onSendCompressionCommand={onSendCompressionCommand}
            optionsControls={composerOptionsControlsNode}
            contextWindowControl={contextWindowMeterNode}
            modelSetupBannerVisible={modelSetupBannerVisible}
          />
        )}
      </span>
    ),
    [
      activeConfigPicker,
      composerOptionsControlsNode,
      composerPhase,
      composerUsage,
      disabled,
      draftConfig,
      draftMode,
      externalAgentActive,
      handleConfigPickerOpenChange,
      handleSelectModelTrace,
      handleServiceTierSelectionChange,
      modelPickerInitialSearch,
      modelSelectionReload,
      modelSelectionState,
      modelSelectionView,
      modelSetupBannerVisible,
      onRecoverCustomModelSelection,
      onSelectThought,
      onSendCompressionCommand,
      onSwitchMode,
      provider,
      sessionId,
      contextWindowMeterNode,
      snapshot?.config.fastMode,
      snapshot?.config.serviceTierSelection,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const submitControlNode = useMemo(
    () => (
      <div className="flex min-w-0 max-w-full items-center gap-1 group-data-[composer-stacked=true]/toolbar:w-full group-data-[composer-stacked=true]/toolbar:items-center group-data-[composer-stacked=true]/toolbar:justify-between">
        {modelControlsSectionNode}
        <span className="ml-1 inline-flex shrink-0 items-center gap-1 group-data-[composer-stacked=true]/toolbar:ml-auto">
          <V4ComposerDictationButton inputApiRef={inputApiRef} taskId={sessionId ?? null} disabled={disabled} />
          {voiceModeRunning ? <V4ComposerVoiceModeButton sessionId={sessionId ?? null} disabled={disabled} /> : null}
        </span>
        {showStopControl ? (
          <ControlHintTooltip title={stopTooltipTitle} shortcut="Esc">
            <Button
              type="button"
              variant="secondary"
              size="icon-md"
              className={cn("ml-0.5 rounded-lg", stopping && "w-auto gap-1 px-2")}
              onClick={handleStopClick}
              data-testid={TID_V4_STOP}
              data-stopping={stopping ? "true" : "false"}
              aria-label={stopping ? stoppingLabel : stopTooltipTitle}
              aria-busy={stopping || undefined}
            >
              {stopping ? (
                <>
                  <Spinner className="size-4" />
                  <span className="text-ui-sm">{stoppingLabel}</span>
                </>
              ) : (
                <>
                  <SquareIcon className="size-4 fill-current" />
                  <span className="sr-only">{stopTooltipTitle}</span>
                </>
              )}
            </Button>
          </ControlHintTooltip>
        ) : (
          <>
          {canStop && hasDraftToSubmit ? (
            <StreamingSendMenu disabled={!canSend} onChoose={handleStreamingSendOption} shortcuts={streamingSendShortcuts} />
          ) : null}
          <ControlHintTooltip
            title={resolvedSendTooltipTitle}
            shortcut={resolvedSendTooltipShortcut}
            open={Boolean(modifierTooltip) || sendTooltipOpen}
            onOpenChange={setSendTooltipOpen}
          >
            <Button
              type="submit"
              size="icon-md"
              disabled={!canSend}
              onClick={handleSendButtonClick}
              data-testid={TID_V4_COMPOSER_SEND}
              aria-label={canStop && hasDraftToSubmit ? "Steer" : resolvedSendTooltipTitle}
              className={cn(
                // Disabled steps down cleanly below adjacent enabled actions in Light, Dim, and Dark while clearing contrast.
                "ml-0.5 cursor-pointer gap-1 rounded-lg bg-primary text-ui-base text-primary-foreground hover:bg-primary/90 focus-visible:outline-offset-2 disabled:border disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
                canStop && hasDraftToSubmit && "w-auto px-2",
              )}
            >
              {pending ? <Spinner className="size-4" /> : <ArrowUpIcon className="size-4" strokeWidth={canSend ? 2.25 : 1.75} />}
              {canStop && hasDraftToSubmit ? <span>Steer</span> : <span className="sr-only">{resolvedSendTooltipTitle}</span>}
            </Button>
          </ControlHintTooltip>
          </>
        )}
      </div>
    ),
    [
      canSend,
      canStop,
      disabled,
      handleSendButtonClick,
      handleStopClick,
      handleStreamingSendOption,
      stopping,
      stoppingLabel,
      hasDraftToSubmit,
      modelControlsSectionNode,
      modifierTooltip,
      pending,
      resolvedSendTooltipShortcut,
      resolvedSendTooltipTitle,
      sendTooltipOpen,
      sessionId,
      showStopControl,
      stopTooltipTitle,
      streamingSendShortcuts,
      voiceModeRunning,
    ],
  );

  // Primary row, leading side (specs/composer-controls.md, "Control grouping"): the attach (+)
  // menu is rendered by ChatPromptEditor before this node; the permission control is the only
  // other leading primary. Everything else that used to sit here is in the Options popover.
  // Clean-pro phase 3b: the permission chip and the host's extra chip live inside the card's
  // toolbar row (specs/clean-pro-ui.md); nothing sits above or below the card.
  const leadingActionsNode = useMemo(
    () => (
      <>
        {externalAgentActive && !externalPlanSupported && !externalAgentFollowsMode ? null : (
          <span data-testid="composer-context-strip" className="flex min-w-0 items-center">
            <V4ComposerModeSwitch
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              provider={provider}
              externalPlanOnly={externalAgentActive && !externalAgentFollowsMode}
              taskPermissionModes={externalAgentFollowsMode ? snapshot?.config.ai?.capabilities.approvals.taskModes : undefined}
              draftConfig={draftConfig}
              disabled={disabled}
              activeConfigPicker={activeConfigPicker}
              onConfigPickerOpenChange={handleConfigPickerOpenChange}
              onSwitchMode={onSwitchMode}
            />
          </span>
        )}
        <span className="hidden shrink-0 items-center gap-1 has-[button]:flex group-data-[composer-stacked=true]/toolbar:ml-auto">
          {toolbarExtraAction}
        </span>
      </>
    ),
    [
      activeConfigPicker,
      disabled,
      draftConfig,
      externalAgentActive,
      externalAgentFollowsMode,
      snapshot?.config.ai?.capabilities.approvals.taskModes,
      externalPlanSupported,
      handleConfigPickerOpenChange,
      onSwitchMode,
      provider,
      toolbarExtraAction,
      workspaceIdentity,
      workspacePath,
    ],
  );
  // A prompt shown inline under its tool call leaves the composer visible (specs/tool-approvals.md).
  const promptIsInline = useInlineApprovalStore((state) => Boolean(sessionId && state.inlineBySession[sessionId]));
  const isBlockedByInteraction = composerHiddenByPendingPrompt({ blockingRequestId, promptIsInline });

  // Keep the composer mounted while a v4 bottom-dock blocking interaction is open (visually and
  // accessibly hidden) so drafts, attachments, and editor state survive permission/question prompts.
  return (
    // The outer bottom dock owns sticky positioning and the shared conversation width (including the
    // saved width preference); the composer lays out its error banner and input shell inside it.
    // Keep the error banner visually outside the rounded input surface (even when `contextHeader` is
    // present in draft mode) so errors are never mistaken for part of the input card header.
    <div
      data-testid={TID_V4_COMPOSER}
      data-focus-area="composer"
      data-input-routing={mode}
      onKeyDownCapture={handleComposerKeyDownCapture}
      aria-hidden={isBlockedByInteraction ? true : undefined}
      style={isBlockedByInteraction ? { display: "none" } : undefined}
      className={cn("chat-composer-region z-20 w-full shrink-0 @container/composer")}
    >
      {/* Hidden file input fallback for web and platforms without a native file picker. */}
      <input
        ref={attachmentsApi.attachmentInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={attachmentsApi.handleAttachmentInputChange}
      />
      {/* Row 2503: Chromium's directory picker, which hands the composer every file's relative path and size. */}
      <input
        ref={attachmentsApi.folderInputRef}
        type="file"
        multiple
        className="hidden"
        data-testid="composer-folder-input"
        {...({ webkitdirectory: "" } as Record<string, string>)}
        onChange={attachmentsApi.handleFolderInputChange}
      />
      {externalEditor.editingIn ? (
        <div
          role="status"
          data-testid="composer-external-editor-status"
          className="mb-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle"
        >
          Editing the draft in your external editor. Close the editor tab or window to continue.
        </div>
      ) : null}
      {visibleError ? (
        // Show attachment errors only when no session-level `lastError` is active so task failures stay visible above the composer.
        // Keep the error banner visually separate from the input card across desktop and mobile layouts.
        <div className="mb-6 w-full shrink-0">
          <ChatErrorBannerWithRequestId
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            sessionId={sessionId}
            error={visibleError}
            onDismiss={onDismissError}
            onOpenModelSettings={onOpenModelSettings}
          />
        </div>
      ) : null}
      {outputSchemaEditorScope === outputSchemaScope && !externalAgentActive ? (
        <ComposerOutputSchemaDialog
          schema={outputSchema}
          onApply={(schema) => {
            updateOutputSchema(schema);
            setOutputSchemaEditorScope(null);
          }}
          onClose={() => setOutputSchemaEditorScope(null)}
        />
      ) : null}
      <ComposerStashMenu stash={composerV508.stash} />
      {draftLimitMessage ? (
        <div
          role="alert"
          data-testid="composer-draft-limit"
          className="mx-3 mb-1 rounded-md border border-warning bg-warning/10 px-3 py-1.5 text-ui-sm text-foreground"
        >
          {draftLimitMessage}
        </div>
      ) : null}
      {largeTaskOffer ? (
        <LargeTaskProposalBar
          classification={largeTaskOffer}
          onPlan={() => {
            largeTaskChoiceRef.current = "plan";
            setLargeTaskOffer(null);
            void submitRef.current?.();
          }}
          onAnswer={() => {
            largeTaskChoiceRef.current = "chat";
            setLargeTaskOffer(null);
            void submitRef.current?.();
          }}
          onDismiss={() => setLargeTaskOffer(null)}
        />
      ) : null}
      {snapshot?.sharedContextImport ? (
        <ImportedSharedContextBanner
          key={JSON.stringify([workspaceKey, snapshot.sessionId, snapshot.sharedContextImport])}
          snapshot={snapshot}
          disabled={disabled || draftMode || sessionId !== snapshot.sessionId}
        />
      ) : null}
      <StaleComposerNotice
        workspacePath={workspacePath}
        sessionKey={sessionId ?? "draft"}
        turnActivityToken={snapshot?.revision ?? 0}
      />
      <InlineComposerPromptHost sessionKey={sessionId ?? "draft"} />
      {composerTaskColor ? (
        <div
          aria-hidden="true"
          data-composer-task-color={composerTaskColor}
          className={cn("mb-1 h-0.5 w-full shrink-0 rounded-full", TASK_GROUP_COLOR_CLASS[composerTaskColor])}
        />
      ) : null}
      <div
        className={cn(
          "chat-composer-input-surface w-full",
          contextHeader &&
            "rounded-2xl border border-control-border bg-card shadow-sm transition-colors hover:border-control-border-hover has-[[contenteditable=true]:focus-visible]:border-input-border has-[[contenteditable=true]:focus-visible]:outline-2 has-[[contenteditable=true]:focus-visible]:outline-offset-1 has-[[contenteditable=true]:focus-visible]:outline-ring",
        )}
      >
        {contextHeader ? (
          // Context header wrapper (workspace selector and Git branch switcher in draft mode).
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-2 pt-2.5 pb-1.5">
            {contextHeader}
          </div>
        ) : null}
        {conversationSelectionLimitReason ? (
          <div
            role="alert"
            className="mb-2 w-full rounded-lg border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-3 py-2 text-ui-base text-foreground"
          >
            {intl.formatMessage({
              id: `chat.selections.limit.${conversationSelectionLimitReason}`,
            })}
          </div>
        ) : null}
        <ChatPromptEditor
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          taskId={sessionId}
          skillCatalogSessionId={skillCatalogSessionId}
          placeholder={placeholder}
          disabled={disabled || mode === "reject"}
          submitting={pending}
          submitDisabled={
            pending ||
            (!localCommandDraft && (!routingAllowsSend || !attachmentsReady || !submissionReady))
          }
          allowSubmitWhenEmpty={
            // Treat attached code comments as submittable content on Enter as well as on the Send button so empty text with a code comment can submit cleanly.
            hasCodeCommentContexts ||
            Boolean(selectedDesign) ||
            hasAttachments ||
            hasWebElementContexts ||
            hasPptxElementReferences ||
            hasConversationSelectionReferences ||
            hasQuoteReplies ||
            hasSideChatReferences ||
            hasBrowserTabMentions ||
            hasIncludedIdeContext ||
            hasIncludedMcpAppContext
          }
          enterSubmits={enterSubmits}
          onModifiedSubmit={modifiedEnterSubmits ? handleModifiedEditorSubmit : undefined}
          submitLabel={sendTooltipTitle}
          showSlashButton
          // `@` triggers plugins, files, conversations, and mentions; `#` (sessions) and `$` (skills)
          // remain handled by MentionPlugin without duplicating them in the `+` menu.
          showMentionButton
          topContent={topContentNode}
          footerContent={
            <ComposerContextUsageBar
              embedded
              elevatedOnly
              usage={composerUsage}
              disabled={disabled || pending}
              onCompact={handleCompactContextUsage}
              largerWindowLabel={contextUsageTargets.largerWindowTarget?.label}
              largerWindowTitle={contextUsageTargets.largerWindowTarget?.title}
              largerWindowIsLocal={contextUsageTargets.largerWindowTarget?.isLocal}
              onSwitchToLargerWindow={handleSwitchToLargerWindow}
              allToolsWithheld={allToolsWithheld}
              onToggleWithholdAllTools={handleToggleWithholdAllTools}
              inlinePccOptInLabel={contextUsageTargets.inlinePccOptIn?.label}
              inlinePccOptInBusy={enablingInlinePcc}
              onEnableInlinePcc={handleEnableInlinePcc}
            />
          }
          attachmentAction={attachmentAction}
          extraAddActions={composerAddActions}
          inputTestId={TID_V4_COMPOSER_INPUT}
          inputApiRef={inputApiRef}
          promptHistory={promptHistory}
          // Slash command list comes from the CLI workspace slash catalog; secondary panes hide `/goal`
          // without injecting ad-hoc built-in commands here.
          // `/workflow` follows "Allow dynamic workflows" at once, although the prepared workspace
          // catalog is only re-read on the next prepare (specs/dynamic-workflows.md).
          excludedSlashCommandNames={excludedSlashCommandNames}
          appSlashCommands={slashCommandsWithCapabilities}
          externalAgent={externalAgentComposerCatalog}
          enableMentionPanel
          selectedModelId={draftConfig?.modelSelection?.modelId ?? modelSelectionView?.effectiveSelection?.modelId ?? undefined}
          modelSelectionView={modelSelectionView}
          onModelOverrideSelected={setModelOverride}
          onSideChatReferenceSelected={addSideChatReference}
          onBrowserTabSelected={addBrowserTabMention}
          onBuildCopySnapshot={handleBuildCopySnapshot}
          onPasteSnapshot={handlePasteSnapshot}
          leadingActions={leadingActionsNode}
          submitControl={submitControlNode}
          className="p-0"
          shellClassName={cn(
            // The outer card owns the quiet perimeter and the focus outline; the editor shell keeps only a decorative hairline
            // under the project/branch header (specs/composer-controls.md "Composer visual hierarchy").
            contextHeader &&
              "rounded-t-none border-0 border-t border-border shadow-none hover:border-border has-[[contenteditable=true]:focus-visible]:border-border has-[[contenteditable=true]:focus-visible]:shadow-none has-[[contenteditable=true]:focus-visible]:outline-0",
          )}
          onChange={handleEditorChange}
          onFocus={handleEditorFocus}
          onSubmit={handleEditorSubmit}
          onWhiteboardMentionSelected={attachmentsApi.handleWhiteboardMentionSelected}
          onPaste={attachmentsApi.handlePaste}
          v508={composerV508.extensions}
        />
        <PendingUploadSendBanner
          waiting={pendingUploadSend.isWaitingForUploads}
          remainingCount={pendingUploadSend.remainingUploadCount}
          failureError={pendingUploadSend.failureError}
          onCancelPendingSend={pendingUploadSend.cancelPendingSend}
          onDismissError={pendingUploadSend.clearFailureError}
          className="mt-2"
        />
        <MagicKeywordChipRow controls={magicKeywords} />
        <TurnToolWithholdingChip workspaceKey={workspaceKey} />
        <WorkflowPromptSizeNotice
          state={workflowPromptSizeState}
          onUseFull={() => void switchWorkflowModelToFullPrompt()}
          onDismiss={() => {
            dismissWorkflowPromptSizeNotice();
            inputApiRef.current?.focus();
          }}
        />
        <FailedAttachmentsBanner
          actions={failedAttachmentActions}
          sendDisabled={disabled || pending || !routingAllowsSend || !submissionReady}
          onRetryAll={handleRetryFailedAttachments}
          onSendWithoutFailed={handleSendWithoutFailedAttachments}
        />
        <AttachmentPrivacyNotice
          notice={attachmentsApi.attachmentPrivacyNotice}
          onDismiss={attachmentsApi.dismissAttachmentPrivacyNotice}
        />
        {attachmentsApi.attachmentError ? (
          <p className="flex items-start gap-2 p-3 text-ui-base text-warning">
            <InfoIcon className="mt-0.5 size-4 shrink-0" />
            <span>{attachmentsApi.attachmentError}</span>
          </p>
        ) : null}
      </div>
      {footerContent ? (
        <div className="mt-2.5 flex w-full flex-col gap-1.5">{footerContent}</div>
      ) : null}
      <SketchEditorDialog
        target={sketchTarget}
        onCancel={() => {
          setSketchTarget(null);
          releaseAnnotateObjectUrl();
        }}
        onAttach={handleSketchAttach}
      />
      <ImagePreviewDialog
        initialIndex={attachmentPreviewIndex}
        items={composerMediaPreviewItems}
        onOpenChange={setAttachmentPreviewOpen}
        open={attachmentPreviewOpen}
      />
      <ChatMediaAttachmentPreviewDialog
        attachment={pdfAttachmentPreview}
        open={pdfAttachmentPreviewOpen}
        onOpenChange={(open) => {
          setPdfAttachmentPreviewOpen(open);
          if (!open) setPdfAttachmentPreview(null);
        }}
      />
      <Dialog open={catalogDialog !== null} onOpenChange={(open) => { if (!open) setCatalogDialog(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{catalogDialog === "dwf" ? "Dynamic workflow runs" : "Slash commands"}</DialogTitle>
            <DialogDescription>{catalogDialog === "dwf" ? "Recent runs for this task." : "Commands available in this workspace."}</DialogDescription>
          </DialogHeader>
          {catalogDialog === "help" ? (
            <dl className="max-h-96 space-y-2 overflow-y-auto text-ui-sm">
              {catalog.map((command) => (
                <div key={command.name}>
                  <dt className="font-mono">{command.inputHint ?? `/${command.name}`}</dt>
                  <dd className="text-foreground-subtle">{command.description}</dd>
                </div>
              ))}
              {slashCommandsWithCapabilities?.filter((command) => !catalog.some(({ name }) => name === command.value)).map((command) => (
                <div key={command.value}>
                  <dt className="font-mono">/{command.value}</dt>
                  <dd className="text-foreground-subtle">{command.description}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {catalogDialog === "dwf" && conversation && sessionId ? (
            <ComposerWorkflowRuns key={sessionId} sessionId={sessionId} transport={conversation} />
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog
        open={heldQueueConfirmation !== null}
        onOpenChange={(open) => {
          if (!open && !pendingRef.current) {
            setHeldQueueConfirmation(null);
          }
        }}
      >
        <DialogContent
          data-testid={TID_V4_PAUSED_QUEUE_SEND_DIALOG}
          showCloseButton={false}
          className="max-w-xl gap-6 p-6 sm:p-8"
        >
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              disabled={pending}
              aria-label={intl.formatMessage({ id: "common.close" })}
              className="absolute top-4 right-4"
            >
              <XIcon className="size-5" />
            </Button>
          </DialogClose>
          <DialogHeader className="gap-3 pr-8">
            <DialogTitle className="text-ui-xl font-semibold">
              {intl.formatMessage({ id: "chat.queue.sendConfirm.title" })}
            </DialogTitle>
            <DialogDescription className="text-ui-base sm:text-ui-lg">
              {intl.formatMessage(
                { id: "chat.queue.sendConfirm.description" },
                {
                  count: String(heldQueueConfirmation?.queueItemIds.length ?? 0),
                },
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-3 sm:gap-3">
            <Button
              type="button"
              variant="destructive"
              size="lg"
              data-testid={TID_V4_COMPOSER_CLEAR_QUEUE_SEND}
              disabled={pending}
              className="min-w-32"
              onClick={handleClearQueueSend}
            >
              {intl.formatMessage({ id: "chat.queue.sendConfirm.clear" })}
            </Button>
            <Button
              type="button"
              size="lg"
              data-testid={TID_V4_COMPOSER_KEEP_QUEUE_SEND}
              disabled={pending}
              className="min-w-32"
              onClick={handleKeepQueueSend}
            >
              {pending ? <Spinner className="size-4" /> : null}
              {intl.formatMessage({ id: "chat.queue.sendConfirm.keep" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <TaskFanOutDialog
        open={fanOutOpen}
        snapshot={fanOutSnapshot}
        onOpenChange={(open, retainBatch) => {
          setFanOutOpen(open);
          if (!open && !retainBatch) {
            fanOutSnapshotRef.current = null;
            setFanOutSnapshot(null);
            fanOutCleanupRevisionRef.current = null;
          }
        }}
        onRetainAttachments={() => attachmentsApi.adoptSentAttachments(fanOutAttachmentIdsRef.current)}
        onStarted={handleFanOutStarted}
      />
    </div>
  );
}

export const ConversationComposer = memo(ConversationComposerImpl);


export function ImportedSharedContextBanner({
  snapshot,
  disabled,
}: {
  snapshot: ConversationSnapshot;
  disabled: boolean;
}) {
  const transport = useContext(V4ConversationContext);
  const [state, setState] = useState<"idle" | "discarding" | "accepted" | "error">("idle");
  const context = snapshot.sharedContextImport;
  if (!context || ("status" in context && context.status === "discarded")) return null;
  const pendingId = "contextId" in context && context.status === "pending" ? context.contextId : null;

  const discard = async () => {
    if (!transport || !pendingId || disabled || state === "discarding" || state === "accepted") return;
    setState("discarding");
    try {
      const ack = await transport.sendCommand(createCommandEnvelope({
        type: "discardSharedContext",
        sessionId: snapshot.sessionId,
        payload: { contextId: pendingId },
      }));
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        setState("error");
        return;
      }
      setState("accepted");
    } catch {
      setState("error");
    }
  };

  return (
    <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-card px-3 py-2 text-ui-sm">
      <div className="min-w-0 flex-1">
        <p className="font-medium">Imported shared context</p>
        <p className="break-words text-foreground-subtle">{context.title}</p>
        {state === "error" ? (
          <p role="alert" className="text-destructive">Could not discard shared context. Try again if it is still pending.</p>
        ) : null}
      </div>
      {pendingId && transport ? (
        <Button type="button" size="sm" variant="outline"
          disabled={disabled || state === "discarding" || state === "accepted"}
          onClick={() => void discard()}>
          {state === "discarding" || state === "accepted" ? "Discarding…" : "Discard context"}
        </Button>
      ) : null}
    </div>
  );
}

function ComposerWorkflowRuns({
  sessionId,
  transport,
}: {
  sessionId: string;
  transport: NonNullable<React.ContextType<typeof V4ConversationContext>>;
}) {
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof transport.workflowRuns>>["runs"]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void transport.workflowRuns({ sessionId, limit: 32 }).then((result) => {
      if (current) setRuns(result.runs);
    }).catch(() => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [sessionId, transport]);
  if (failed) return <p role="alert" className="text-ui-sm text-destructive">Could not list workflow runs.</p>;
  if (!runs) return <p role="status" className="text-ui-sm text-foreground-subtle">Loading workflow runs…</p>;
  if (runs.length === 0) return <p className="text-ui-sm text-foreground-subtle">This task has no workflow runs.</p>;
  return (
    <ul className="max-h-96 divide-y divide-border overflow-y-auto text-ui-sm">
      {runs.map((run) => (
        <li key={run.runId} className="space-y-0.5 py-2">
          <p className="break-words font-medium">{run.label ?? run.runId}</p>
          <p className="text-foreground-subtle capitalize">{run.status}{run.resumable ? " · Can resume" : ""}</p>
          {run.label && run.label !== run.runId ? <code className="break-all text-foreground-subtle">{run.runId}</code> : null}
        </li>
      ))}
    </ul>
  );
}

async function runWorkflowCatalogAction(
  transport: NonNullable<React.ContextType<typeof V4ConversationContext>>,
  sessionId: string,
  workflow: { action: "cancel" | "resume"; runId?: string },
) {
  try {
    const { runs } = await transport.workflowRuns({ sessionId, limit: 64 });
    const candidates = runs.filter((run) => workflow.action === "resume"
      ? run.resumable
      : run.status === "running" || run.status === "pending");
    const target = workflow.runId
      ? candidates.find(({ runId }) => runId === workflow.runId)
      : candidates.length === 1 ? candidates[0] : undefined;
    if (!target) {
      toast(!workflow.runId && candidates.length > 1
        ? "Several workflow runs are active. Use /dwf list and specify a run ID."
        : `No matching workflow run can be ${workflow.action === "resume" ? "resumed" : "cancelled"}.`);
      return;
    }
    const ack = await transport.sendCommand(createCommandEnvelope({
      type: workflow.action === "resume" ? "resumeWorkflowRun" : "cancelBackgroundWork",
      sessionId,
      payload: { workId: target.runId },
    }));
    toast(ack.status === "accepted" || ack.status === "duplicate"
      ? workflow.action === "resume" ? "Workflow resumption requested." : "Workflow cancellation requested."
      : "The Host declined the workflow request.");
  } catch {
    toast("Could not complete the workflow request.", { variant: "warning" });
  }
}
