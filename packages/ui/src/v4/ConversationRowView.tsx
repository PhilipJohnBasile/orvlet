import { ReplyTasteAttribution } from "../taste/ReplyTasteAttribution.js";
import { VideoAnalysisRow } from "./VideoAnalysisRow.js";
import { requestEditFromHere } from "@/v4/editFromHere.js";
import { traceNumbers } from "@orvlet/shared/number-trace";
import { NumberTraceStrip } from "@/number-trace/NumberTraceStrip.js";
import { collectNumberSources } from "@/number-trace/turnNumberSources.js";
import { useTaskRows } from "@/number-trace/TurnRowsContext.js";
import { compactMarkerSizeText } from "@/v4/compactMarkerSize.js";
import { CompactSummaryPanel, compactMarkerHasSummary, compactSummaryToggleText } from "@/v4/CompactSummaryPanel.js";
import { toolRecordingScope } from "@/terminal/toolRecordingScope.js";
import { AsyncQuestionCard } from "./AsyncQuestionCard.js";
import { TokenConfidenceStrip } from "./TokenConfidenceStrip.js";
/* oxlint-disable eslint(max-lines) -- v4 gradually splits row rendering into focused components (a memo leaf per row type + timelineMarker separator lines); splitting further would scatter the type contrasts. */
import { HtmlWidgetScopeContext } from "@/visualization/HtmlWidgetBlock.js";
import { AnswerFollowUpTargetContext } from "@/visualization/InteractiveAnswerFollowUp.js";
import { AnswerCardToolRow, isAnswerCardRow } from "./AnswerCardToolRow.js";
import { MockupPreviewToolRow, isMockupPreviewRow } from "./MockupPreviewToolRow.js";
import { VisualReplyToolRow, isVisualReplyToolRow } from "./VisualReplyToolRow.js";
import { McpSignInAction, detectRowMcpSignInPrompt } from "./McpSignInAction.js";
import { QuoteReplyChip } from "@/v4/composer/QuoteReplyChip.js";
import { SideChatReferenceChip } from "@/v4/composer/SideChatReferenceChip.js";
import {
  buildQuoteReplyAttachment,
  requestQuoteReplyInsert,
} from "@/lib/quoteReplyContext.js";
import { SkillToolRow, isSkillToolRow } from "./SkillToolRow.js";
import { ExternalChildListCard, isExternalChildToolRow } from "./ExternalChildListCard.js";
import type { ConversationRetryHandler } from "@/v4/regenerateTurn.js";
import { CompactRetryLabel } from "@/v4/CompactRetryLabel.js";
import {
  formatReasoningLevelLabel,
  resolveConfigChangeNoticeParts,
  resolveModeMessageId,
} from "@/v4/configChangeNotice.js";
import { AssistantMessageEditDialog } from "@/v4/AssistantMessageEditDialog.js";
import { AssistantCopyMenu, AssistantRegenerateMenu } from "@/v4/AssistantTurnActionMenus.js";
import { DotFinishedWorkFeedbackAction } from "@/v4/DotFinishedWorkFeedbackAction.js";
import { ReadAloudAction } from "@/v4/ReadAloudAction.js";
import { StopThinkingButton } from "@/v4/StopThinkingButton.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveIcon,
  ArrowRightLeftIcon,
  RotateCcwIcon,
  CheckIcon,
  CopyIcon,
  FileClockIcon,
  FileIcon,
  GitBranchIcon,
  GoalIcon,
  PencilIcon,
  ReplyIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  TrendingUpDownIcon,
  XIcon,
} from "lucide-react";
import {
  TID_V4_EDIT,
  TID_V4_EDIT_ATTACHMENT_REMOVE,
  TID_V4_EDIT_CANCEL,
  TID_V4_EDIT_INPUT,
  TID_V4_EDIT_SUBMIT,
  TID_V4_EDIT_REWIND_WORKSPACE,
  TID_V4_FEEDBACK_DISLIKE,
  TID_V4_FEEDBACK_LIKE,
  TID_V4_EDIT_ASSISTANT,
  TID_V4_FORK,
  TID_V4_ROW,
  TID_V4_ROW_ATTACHMENTS,
  testId,
} from "@orvlet/shared";
import type {
  AttachmentRef,
  ArtifactRow,
  AssistantTextRow,
  CommandAck,
  ConversationRow,
  ConversationRowTarget,
  HookInvocationRow,
  ReasoningRow,
  SubagentRow,
  TimelineMarkerRow,
  ToolCallRow,
  TurnHeaderRow,
  TurnPerformance,
  UserInputRow,
  V4ConversationFileRewindPreviewResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { AssistantPreviewCards } from "@/AssistantPreviewCards.js";
import { AssistantCodeCommentCards } from "@/AssistantCodeCommentCards.js";
import { useAssistantCodeCommentFeatureEnabled } from "@/AssistantCodeCommentFeatureProvider.js";
import {
  Attachment,
  AttachmentPreview,
  AttachmentRemove,
  Attachments,
} from "@/components/ai-elements/attachments.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { attachmentPreviewKind, isDialogPreviewKind } from "@orvlet/shared/attachment-preview-kind";
import {
  ChatMediaAttachmentPreviewDialog,
  type ChatMediaAttachmentPreviewTarget,
} from "@/ChatMediaAttachmentPreviewDialog.js";
import type { PdfViewerRangeSource } from "@/components/ui/pdf-viewer.js";
import {
  MessageAction,
  MessageActions,
  MessageResponse,
} from "@/components/ai-elements/message.js";
import { LinkPreviewCards } from "@/components/ai-elements/link-preview-cards.js";
import {
  noteToolResultProvenance,
  noteUserInputProvenance,
} from "@/components/ai-elements/link-preview-provenance.js";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { WorkflowToolSummary } from "@/v4/WorkflowToolSummary.js";
import { readWorkflowName } from "@/ToolCallBlocks/renderers/createWorkflowInput.js";
import { isAmendWorkflowToolCall } from "@/lib/workflowToolNames.js";
import { attachmentTypeLabel, sentMediaTileTitle } from "@/lib/attachmentChipLabels.js";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import { resolveWorkflowRunOpenToolCallId } from "@/v4/workflowRunCardJoin.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import {
  editEarlierPromptConfirmationIds,
  editWorkspaceRewindTooltipId,
  type EditWorkspaceRewindAvailability,
} from "@/v4/editScope.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import type { AssistantPreviewCard } from "@/lib/assistantPreviewCards.js";
import {
  FileDisplayIcon,
  FileDisplayInline,
  resolveFileDisplayDescriptor,
} from "@/lib/fileDisplay.js";
import {
  projectAssistantCodeComments,
  type AssistantCodeCommentCard,
} from "@/lib/assistantCodeComment.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { createComposerEditScopeId } from "@/composer-edit-mode/store.js";
import { ChatPromptEditor } from "@/prompt-editor/ChatPromptEditor.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import {
  isConversationReasoningRowVisible,
  type ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";
import { ReviewerApprovalNote, ReviewerDenialNote } from "@/ApprovalReviewerVerdict.js";
import { DeniedActionRetryAction } from "@/v4/DeniedActionRetryAction.js";
import { CodeCommentAttachmentChip } from "@/v4/composer/CodeCommentAttachmentChip.js";
import {
  buildUserMessageCopyMarkdown,
  countComposerPromptContexts,
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
} from "@/v4/composer/composerPromptContexts.js";
import { summarizeReviewDelivery } from "@/lib/reviewComments.js";
import { WebElementContextAttachmentChip } from "@/v4/composer/WebElementContextAttachmentChip.js";
import { AppWindowContextAttachmentChip } from "@/v4/composer/AppWindowContextAttachmentChip.js";
import { ConversationSelectionReferenceChip } from "@/v4/composer/ConversationSelectionReferenceChip.js";
import { TerminalSelectionAttachmentChip } from "@/v4/composer/TerminalSelectionAttachmentChip.js";
import { PptxElementReferenceChip } from "@/v4/composer/PptxElementReferenceChip.js";
import { useOpenPptxElementReference } from "@/v4/composer/useOpenPptxElementReference.js";
import { ConversationFileRewindDialog } from "@/v4/ConversationFileRewindDialog.js";
import { ConversationUserInputBody } from "@/v4/ConversationUserInputBody.js";
import { ConversationUserInputContent } from "@/v4/ConversationUserInputContent.js";
import {
  ConversationUserInputEpilogue,
  splitUserInputEpilogue,
} from "@/v4/ConversationUserInputEpilogue.js";
import { ConversationHookDetailsAction } from "@/v4/ConversationHookDetailsAction.js";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";
import { taskRoutingMarkerLabel } from "@/v4/taskRoutingMarkers.js";
import { MessageTimestamp } from "@/v4/MessageTimestamp.js";
import { formatTurnPerformance } from "@/v4/turnPerformance.js";
import { stripLegacyShareContextMarkup } from "@/lib/legacyShareContextMarkup.js";
import { PinChapterAction } from "@/v4/PinChapterAction.js";
import { SummarizeUpToAction, compactionSavedText } from "@/v4/SummarizeUpToAction.js";
import { memoryRecallReasonMessageId } from "@/v4/memoryRecallMarker.js";
import { useRemoteMessageSender } from "@/remote-control/remoteControlAttribution.js";

function RowShell({
  rowId,
  children,
  className = "",
}: {
  rowId: number;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-row-id={rowId}
      data-testid={testId(TID_V4_ROW, String(rowId))}
      className={cn(className)}
    >
      {children}
    </div>
  );
}

const ArtifactRowView = memo(function ArtifactRowView({ row }: { row: ArtifactRow }) {
  return (
    <RowShell rowId={row.rowId} className="px-4 py-1">
      <div className="flex items-center gap-2 rounded-lg border border-card-border bg-card px-3 py-2">
        <FileIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui-base text-foreground">{row.displayName}</p>
          <p className="text-ui-sm text-foreground-subtle">
            {row.artifactType.toUpperCase()} · {row.sizeBytes} bytes
          </p>
        </div>
      </div>
    </RowShell>
  );
});

/** Copy line text: icon ghost button + a 1200ms copy message.
 *  Label/tooltip must be supplied by the caller via i18n; hard-coded language is forbidden. */
const CopyRowAction = memo(function CopyRowAction({
  text,
  rowId,
  label,
  tooltip = label,
  testId: testIdValue,
}: {
  text: string;
  rowId: number;
  label: string;
  tooltip?: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    if (!text || !navigator.clipboard) return;
    void (() => navigator.clipboard.writeText(text))().then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  }, [text]);
  return (
    <MessageAction
      aria-label={label}
      label={label}
      tooltip={tooltip}
      data-testid={testIdValue ?? `v4-copy-${rowId}`}
      disabled={text.length === 0}
      onClick={handleCopy}
    >
      {copied ? <CheckIcon className="size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
    </MessageAction>
  );
});

/** Options of an edit (specs/conversation-actions.md, "Edit a sent prompt"). */
export interface EditUserQueryOptions {
  /** Fork the task at its latest answer before the edit, so the removed later turns are kept. */
  keepCopy?: boolean;
}

type UserInputEditHandler = (
  target: ConversationRowTarget,
  newText: string,
  attachments?: readonly AttachmentRef[],
  workspaceMode?: "preserve" | "rewind",
  options?: EditUserQueryOptions,
) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;

type AssistantMessageFeedback = "like" | "dislike";

export type AssistantFeedbackHandler = (
  target: ConversationRowTarget,
  feedback: AssistantMessageFeedback | null,
) => Promise<boolean | void> | boolean | void;

export function readAssistantFeedback(row: AssistantTextRow): AssistantMessageFeedback | null {
  // feedback is additive V4 row Field;compatible with old CLI of row Lack of time null.
  const feedback = row.feedback;
  return feedback === "like" || feedback === "dislike" ? feedback : null;
}

export type { EditWorkspaceRewindAvailability } from "@/v4/editScope.js";

interface ConversationRowViewProps {
  row: ConversationRow;
  /** Rendering the following ( theme/codePreviewSettings/workspacePath); The host guarantees the reference stability. */
  context: ConversationRowRenderContext;
  /** The completion assistant to do fork The entrance ( forkAssistant command). */
  onFork?: (target: ConversationRowTarget) => void;
  /** assistant entity The feedback CAS; UI Optimize upgrade first, turn back when the command fails. */
  onFeedbackChange?: AssistantFeedbackHandler;
  /** Protocol compatibility: the top is still available retryTurn capability, but the product UI Not rendering the normal re-test entrance. */
  onRetry?: ConversationRetryHandler;
  /** user to do edit The entrance ( editUserQuery command, Replace the wheel with text editing in the line.) */
  onEdit?: UserInputEditHandler;
  editWorkspaceRewindAvailability?: EditWorkspaceRewindAvailability;
  /** Inserted in the tool Group In time to go Reasoning Repeat the content of the left-wing line and shrinking. */
  reasoningContentVariant?: "default" | "nested";
  /** renderer-only Submitted status; not written in the agreement row, Not to be charged drain The historical facts. */
  userInputStatus?: string;
  /**
   * One round to the user is a response: not the last part text Not showing anything
   * action (copy/fork No), the entrance is only on the round end.
   */
  hideAssistantActions?: boolean;
  /** TurnGroup We need to put the roulette action Delayed to the document summary After rendering. */
  deferAssistantActions?: boolean;
  /** Reproduction of the round = The whole round text Section mixing (not just copy the last section). */
  assistantCopyText?: string;
  /** Assistant Preview Cards Only by TurnGroup for the round terminal assistant text Calculate after it. */
  assistantPreviewCards?: AssistantPreviewCard[];
  /** Only Current renderer observed running -> complete The one-time sex automatically opens the identity. */
  assistantPreviewCardsAutoOpenKey?: string;
  /** Assistant code-comment cards Only by TurnGroup for the end assistant text Calculate after it. */
  assistantCodeCommentCards?: AssistantCodeCommentCard[];
  /** by TurnGroup The whole round of the text is hidden code-comment The original agreement. */
  assistantCodeCommentProjectionEnabled?: boolean;
}

// ── Each line is independent memo Sheets: The virtual list below the father-level rendering, only props A true change in weight rendering;
// Needed hook The type ( assistantText/toolCall)hook They remain within their components, and avoid
// switch Conditions in the distribution component hook.──

/**
 * Additional rendering: row Only preserved AttachmentRef; When the picture is loaded session/ref The block read the short map, after clicking recharge has been loaded URL Enter the shared preview.
 * Non-images and failure images keep pure display, avoiding unbeatable fake handhelds.
 */
const UserInputAttachmentList = memo(function UserInputAttachmentList({
  attachments,
  attachmentIndices,
  entityId,
  attachmentKind = "all",
  directItems = false,
  onRemove,
  rowId,
  sessionId,
  readAttachment,
  readAttachmentRange,
}: {
  attachments: readonly AttachmentRef[] | undefined;
  /** Editor mode keeps it permanent after removing the attachment FilePart The original number in the list. */
  attachmentIndices?: readonly number[];
  entityId?: string;
  attachmentKind?: "all" | "media" | "file";
  directItems?: boolean;
  onRemove?: (index: number) => void;
  rowId: number;
  sessionId?: string;
  readAttachment?: NonNullable<ConversationRowRenderContext["readAttachment"]>;
  readAttachmentRange?: NonNullable<ConversationRowRenderContext["readAttachmentRange"]>;
}) {
  const { intl } = useOrvletIntl();
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [failedRefs, setFailedRefs] = useState<ReadonlySet<string>>(() => new Set());
  const [thumbnailUrls, setThumbnailUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  // View the news image/video Blob: The image directly shows that the video is first displayed by an uncontrolled player;
  // video URL At the same time gallery Repeat, to avoid the user to read the big file again after clicking.
  const [videoPreview, setVideoPreview] = useState<ChatMediaAttachmentPreviewTarget | null>(null);
  const [videoPreviewRef, setVideoPreviewRef] = useState<string | null>(null);
  const [videoPreviewLoading, setVideoPreviewLoading] = useState(false);
  const [videoPreviewError, setVideoPreviewError] = useState(false);
  const [pdfPreview, setPdfPreview] = useState<ChatMediaAttachmentPreviewTarget | null>(null);
  const [pdfPreviewLoading, setPdfPreviewLoading] = useState(false);
  const [pdfPreviewError, setPdfPreviewError] = useState(false);
  const [pdfPreviewRef, setPdfPreviewRef] = useState<string | null>(null);
  const pdfPreviewUrlRef = useRef<string | null>(null);
  const pdfPreviewRequestRef = useRef(0);
  const pdfPreviewAbortRef = useRef<AbortController | null>(null);
  const videoPreviewUrlRef = useRef<string | null>(null);
  const videoPreviewRequestRef = useRef(0);
  const videoPreviewAbortRef = useRef<AbortController | null>(null);
  const thumbnailUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbnailObjectUrlsRef = useRef<Set<string>>(new Set());
  const previewOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.open",
  });
  const previewVideoOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.openVideo",
  });
  const previewAudioOpenLabel = intl.formatMessage({ id: "chat.attachments.preview.openAudio" });
  const previewTextOpenLabel = intl.formatMessage({ id: "chat.attachments.preview.openText" });
  const previewPdfOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.openPdf",
  });
  const previewUnavailableLabel = intl.formatMessage({
    id: "chat.attachments.preview.unavailable",
  });

  useEffect(() => {
    if (attachmentKind === "file" || !attachments || !sessionId || !readAttachment) {
      return;
    }
    let cancelled = false;
    // Only leaving the reading results will not stop the sub-layer block transmission, and the message line can still draw the full video after the removal.
    // The life cycle must be passed AbortSignal through transport, Release documents in time IO and IPC and resources.
    const controller = new AbortController();
    const mediaAttachments = attachments.flatMap((attachment, index) =>
      attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/")
        ? [{ attachment, index }]
        : [],
    );

    // V4 Virtual lists only load visible lines, avoiding scanning the entire history. video is still stable row target,
    // To ensure that the same route is sent multiple times, the graph is shortened from the current news durable artifact.
    void Promise.all(
      mediaAttachments.map(async ({ attachment, index }) => {
        const ref = attachment.previewRef ?? attachment.ref;
        const isVideo = attachment.mime.startsWith("video/");
        try {
          const result = await readAttachment({
            sessionId,
            ref,
            signal: controller.signal,
            ...(isVideo ? { mediaType: attachment.mime } : {}),
            ...(isVideo && entityId
              ? {
                  target: { rowId, entityId },
                  attachmentIndex: attachmentIndices?.[index] ?? index,
                }
              : {}),
          });
          if (cancelled) return;
          const isLocalUrl = "url" in result;
          const url = isLocalUrl
            ? result.url
            : URL.createObjectURL(
                new Blob([Uint8Array.from(result.bytes)], {
                  type: result.mediaType,
                }),
              );
          if (!isLocalUrl) thumbnailObjectUrlsRef.current.add(url);
          if (cancelled) {
            if (!isLocalUrl) {
              thumbnailObjectUrlsRef.current.delete(url);
              URL.revokeObjectURL(url);
            }
            return;
          }
          thumbnailUrlsRef.current.set(ref, url);
          setThumbnailUrls(new Map(thumbnailUrlsRef.current));
        } catch (error) {
          if (cancelled || controller.signal.aborted) return;
          if (!isVideo) setFailedRefs((current) => new Set(current).add(ref));
          logger.warn(
            `[v4-attachment-preview] failed to read sent ${isVideo ? "video" : "image"} thumbnail`,
            error,
          );
        }
      }),
    );

    return () => {
      controller.abort();
      cancelled = true;
      // Desktop local video Return to Customized Agreement URL, not renderer created by Blob;
      // Only release effect created by object URL, Avoid local media URL when it becomes Blob life cycle management.
      for (const url of thumbnailObjectUrlsRef.current) URL.revokeObjectURL(url);
      thumbnailObjectUrlsRef.current.clear();
      thumbnailUrlsRef.current.clear();
    };
  }, [attachmentIndices, attachmentKind, attachments, entityId, readAttachment, rowId, sessionId]);

  // ── sent video Preview to read: staging The language is retained ──
  const releaseVideoPreviewUrl = useCallback(() => {
    if (!videoPreviewUrlRef.current) return;
    URL.revokeObjectURL(videoPreviewUrlRef.current);
    videoPreviewUrlRef.current = null;
  }, []);

  const cancelVideoPreviewRead = useCallback(() => {
    videoPreviewRequestRef.current += 1;
    videoPreviewAbortRef.current?.abort();
    videoPreviewAbortRef.current = null;
  }, []);

  useEffect(
    () => () => {
      cancelVideoPreviewRead();
      releaseVideoPreviewUrl();
    },
    [cancelVideoPreviewRead, releaseVideoPreviewUrl],
  );

  const closeVideoPreview = useCallback(() => {
    cancelVideoPreviewRead();
    releaseVideoPreviewUrl();
    setVideoPreview(null);
    setVideoPreviewRef(null);
    setVideoPreviewLoading(false);
    setVideoPreviewError(false);
  }, [cancelVideoPreviewRead, releaseVideoPreviewUrl]);

  const closePdfPreview = useCallback(() => {
    pdfPreviewRequestRef.current += 1;
    pdfPreviewAbortRef.current?.abort();
    pdfPreviewAbortRef.current = null;
    if (pdfPreviewUrlRef.current) URL.revokeObjectURL(pdfPreviewUrlRef.current);
    pdfPreviewUrlRef.current = null;
    setPdfPreview(null);
    setPdfPreviewRef(null);
    setPdfPreviewLoading(false);
    setPdfPreviewError(false);
  }, []);

  useEffect(
    () => () => {
      closePdfPreview();
    },
    [closePdfPreview],
  );

  const openVideoPreview = useCallback(
    async (attachment: AttachmentRef, attachmentIndex: number, galleryIndex: number) => {
      if (!sessionId || !readAttachment) return;
      const ref = attachment.previewRef ?? attachment.ref;
      cancelVideoPreviewRead();
      const thumbnailUrl = thumbnailUrlsRef.current.get(ref);
      if (thumbnailUrl) {
        releaseVideoPreviewUrl();
        setPreviewIndex(galleryIndex);
        setPreviewOpen(true);
        setVideoPreviewRef(ref);
        setVideoPreview({
          filename: attachment.fileName,
          mediaType: attachment.mime,
          url: thumbnailUrl,
        });
        setVideoPreviewLoading(false);
        setVideoPreviewError(false);
        return;
      }
      const requestId = videoPreviewRequestRef.current;
      const abortController = new AbortController();
      videoPreviewAbortRef.current = abortController;
      releaseVideoPreviewUrl();
      setPreviewIndex(galleryIndex);
      setPreviewOpen(true);
      setVideoPreviewRef(ref);
      setVideoPreview({
        filename: attachment.fileName,
        mediaType: attachment.mime,
      });
      setVideoPreviewLoading(true);
      setVideoPreviewError(false);
      try {
        const result = await readAttachment({
          sessionId,
          ref,
          mediaType: attachment.mime,
          // There is entityId Stable in time row target Read it correctly; otherwise return ref to match.
          ...(entityId ? { target: { rowId, entityId }, attachmentIndex } : {}),
          signal: abortController.signal,
        });
        if (videoPreviewRequestRef.current !== requestId) return;
        const isLocalUrl = "url" in result;
        const url = isLocalUrl
          ? result.url
          : URL.createObjectURL(
              new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
            );
        if (videoPreviewRequestRef.current !== requestId) {
          if (!isLocalUrl) URL.revokeObjectURL(url);
          return;
        }
        videoPreviewUrlRef.current = isLocalUrl ? null : url;
        setVideoPreview({
          filename: attachment.fileName,
          mediaType: result.mediaType,
          url,
        });
      } catch (error) {
        if (videoPreviewRequestRef.current !== requestId) return;
        // once read Failure has permanently banned the accessory entrance, to open whether Dialog Wrong link to the results of reading.
        // Failure belongs only to this preview; retain the entrance, so that each opening is re-read and in Dialog displaying errors.
        setVideoPreviewError(true);
        logger.warn("[v4-attachment-preview] failed to read sent media", error);
      } finally {
        if (videoPreviewRequestRef.current === requestId) {
          videoPreviewAbortRef.current = null;
          setVideoPreviewLoading(false);
        }
      }
    },
    [cancelVideoPreviewRead, entityId, readAttachment, releaseVideoPreviewUrl, rowId, sessionId],
  );

  const openPdfPreview = useCallback(
    async (attachment: AttachmentRef, attachmentIndex: number, kind: "pdf" | "audio" | "text" = "pdf") => {
      if (!sessionId || (!readAttachment && !readAttachmentRange)) return;
      const ref = attachment.previewRef ?? attachment.ref;
      const hintedMediaType = kind === "pdf" ? "application/pdf" : attachment.mime;
      pdfPreviewRequestRef.current += 1;
      const requestId = pdfPreviewRequestRef.current;
      pdfPreviewAbortRef.current?.abort();
      const abortController = new AbortController();
      pdfPreviewAbortRef.current = abortController;
      if (pdfPreviewUrlRef.current) URL.revokeObjectURL(pdfPreviewUrlRef.current);
      pdfPreviewUrlRef.current = null;
      setPdfPreviewRef(ref);
      setPdfPreview({ filename: attachment.fileName, mediaType: hintedMediaType });
      setPdfPreviewLoading(true);
      setPdfPreviewError(false);
      try {
        const target = entityId ? { target: { rowId, entityId }, attachmentIndex } : {};
        if (readAttachmentRange && kind === "pdf") {
          const firstRange = await readAttachmentRange({
            sessionId,
            ref,
            ...target,
            offset: 0,
            limit: 256 * 1024,
            signal: abortController.signal,
          });
          const source: PdfViewerRangeSource = {
            totalBytes: firstRange.totalBytes,
            initialData: firstRange.bytes,
            requestRange: async (offset, limit) => {
              const range = await readAttachmentRange({
                sessionId,
                ref,
                ...target,
                offset,
                limit,
                signal: abortController.signal,
              });
              return range.bytes;
            },
          };
          if (pdfPreviewRequestRef.current !== requestId) return;
          setPdfPreview({
            filename: attachment.fileName,
            mediaType: firstRange.mediaType,
            pdfSource: source,
          });
          return;
        }
        if (!readAttachment) return;
        const result = await readAttachment({
          sessionId,
          ref,
          ...target,
          ...(kind === "pdf" ? {} : { mediaType: attachment.mime }),
          signal: abortController.signal,
        });
        if (pdfPreviewRequestRef.current !== requestId) return;
        const url =
          "url" in result
            ? result.url
            : URL.createObjectURL(
                new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
              );
        if (!("url" in result)) pdfPreviewUrlRef.current = url;
        setPdfPreview({
          filename: attachment.fileName,
          mediaType: result.mediaType,
          url,
        });
      } catch (error) {
        if (pdfPreviewRequestRef.current !== requestId) return;
        setPdfPreviewError(true);
        logger.warn("[v4-attachment-preview] failed to read sent PDF", error);
      } finally {
        if (pdfPreviewRequestRef.current === requestId) {
          pdfPreviewAbortRef.current = null;
          setPdfPreviewLoading(false);
        }
      }
    },
    [entityId, readAttachment, readAttachmentRange, rowId, sessionId],
  );

  const visibleAttachments = (attachments ?? [])
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => {
      if (attachmentKind === "all") return true;
      const isMedia = attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/");
      return attachmentKind === "media" ? isMedia : !isMedia;
    });
  if (attachmentKind === "all") {
    // The list of generic attachments to read-only messages was used by the line interior editor, and no input box was pressed
    // “The media → The file is visually ordered and misused by the sent message pill. Sorting changes only render order,
    // index Still point to the original number group, to avoid submitting the wrong attachments after deletion.
    visibleAttachments.sort(
      ({ attachment: left }, { attachment: right }) =>
        Number(right.mime.startsWith("image/") || right.mime.startsWith("video/")) -
        Number(left.mime.startsWith("image/") || left.mime.startsWith("video/")),
    );
  }
  if (visibleAttachments.length === 0) return null;
  const previewEntries = (attachments ?? []).flatMap((attachment, index) => {
    const isImage = attachment.mime.startsWith("image/");
    const isVideo = attachment.mime.startsWith("video/");
    if (!isImage && !isVideo) return [];
    const ref = attachment.previewRef ?? attachment.ref;
    const src = thumbnailUrls.get(ref);
    if (isImage && !src) return [];
    return [
      {
        attachment,
        index,
        persistedAttachmentIndex: attachmentIndices?.[index] ?? index,
      },
    ];
  });
  const previewItems = previewEntries.map(({ attachment }) => {
    const ref = attachment.previewRef ?? attachment.ref;
    const isVideo = attachment.mime.startsWith("video/");
    return {
      alt: attachment.fileName,
      filename: attachment.fileName,
      mediaType: attachment.mime,
      src: isVideo && videoPreviewRef === ref ? videoPreview?.url : thumbnailUrls.get(ref),
      loading: isVideo && videoPreviewRef === ref && videoPreviewLoading,
      error: isVideo && videoPreviewRef === ref && videoPreviewError,
    };
  });
  const selectPreviewItem = (galleryIndex: number) => {
    const entry = previewEntries[galleryIndex];
    if (!entry) return;
    if (entry.attachment.mime.startsWith("video/")) {
      void openVideoPreview(entry.attachment, entry.persistedAttachmentIndex, galleryIndex);
      return;
    }
    cancelVideoPreviewRead();
    releaseVideoPreviewUrl();
    setVideoPreview(null);
    setVideoPreviewRef(null);
    setVideoPreviewLoading(false);
    setVideoPreviewError(false);
    setPreviewIndex(galleryIndex);
    setPreviewOpen(true);
  };
  const previewIndexByAttachmentIndex = new Map<number, number>();
  for (let i = 0; i < previewEntries.length; i += 1) {
    previewIndexByAttachmentIndex.set(previewEntries[i]!.index, i);
  }
  const items = visibleAttachments.map(({ attachment, index }) => {
    const ref = attachment.previewRef ?? attachment.ref;
    const isImage = attachment.mime.startsWith("image/");
    const isVideo = attachment.mime.startsWith("video/");
    const isPdf = attachment.mime.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
    const isMedia = isImage || isVideo;
    const previewKind = attachmentPreviewKind(attachment.mime, attachment.fileName);
    const dialogKind = isDialogPreviewKind(previewKind) ? previewKind : undefined;
    const isEditingAttachment = attachmentKind === "all";
    const isThumbnail = attachmentKind === "media" || (isEditingAttachment && isMedia);
    const fileDisplayDescriptor = resolveFileDisplayDescriptor(attachment.fileName);
    const isUnavailable = failedRefs.has(ref);
    const thumbnailUrl = thumbnailUrls.get(ref) ?? "";
    const previewItemIndex = previewIndexByAttachmentIndex.get(index) ?? -1;
    // Pictures and videos in the media sharing current news gallery; video First to be active item Time to read again.
    const canOpen =
      (isImage && !isUnavailable && previewItemIndex >= 0) ||
      (isVideo && Boolean(sessionId && readAttachment)) ||
      (isPdf && Boolean(sessionId && (readAttachment || readAttachmentRange))) ||
      (dialogKind !== undefined && Boolean(sessionId && readAttachment));
    return (
      <Attachment
        key={`${attachment.ref}-${index}`}
        variant={isThumbnail ? "grid" : "inline"}
        data-v4-user-edit-attachment-kind={
          isEditingAttachment
            ? isImage
              ? "image"
              : isVideo
                ? "video"
                : isPdf
                  ? "pdf"
                  : "file"
            : undefined
        }
        data-v4-user-input-attachment-pill={isThumbnail ? undefined : "true"}
        data-v4-user-input-media-attachment={isThumbnail ? "true" : undefined}
        className={cn(
          isThumbnail &&
            (isEditingAttachment
              ? "relative size-12 overflow-hidden rounded-lg bg-surface p-0 after:pointer-events-none after:absolute after:inset-0 after:rounded-lg after:border after:border-border after:content-[''] hover:bg-surface-hover"
              : "relative size-20 overflow-hidden rounded-xl bg-surface p-0 after:pointer-events-none after:absolute after:inset-0 after:rounded-xl after:border after:border-border after:content-[''] hover:bg-surface-hover"),
          !isThumbnail &&
            (isEditingAttachment
              ? "h-12 w-fit max-w-full min-w-0 gap-2 rounded-lg border border-border bg-surface p-1.5 pr-6 [--attachment-bg:var(--color-surface)] hover:bg-surface-hover"
              : "rounded-lg border-0 bg-surface px-3 py-1.5 hover:bg-surface-hover"),
        )}
        onRemove={onRemove ? () => onRemove(index) : undefined}
        onOpen={
          canOpen
            ? () =>
                isPdf
                  ? void openPdfPreview(attachment, attachmentIndices?.[index] ?? index)
                  : dialogKind
                    ? void openPdfPreview(attachment, attachmentIndices?.[index] ?? index, dialogKind)
                    : selectPreviewItem(previewItemIndex)
            : undefined
        }
        openLabel={
          canOpen
            ? isVideo
              ? previewVideoOpenLabel
              : isPdf
                ? previewPdfOpenLabel
                : dialogKind === "audio"
                  ? previewAudioOpenLabel
                  : dialogKind === "text"
                    ? previewTextOpenLabel
                    : previewOpenLabel
            : undefined
        }
        // Tiles show no text, so the file name is their tooltip and, when they cannot be opened,
        // their accessible name (specs/conversation-actions.md, "Attachment chip labels").
        title={
          isThumbnail
            ? sentMediaTileTitle(attachment.fileName, isUnavailable ? previewUnavailableLabel : undefined)
            : isUnavailable
              ? previewUnavailableLabel
              : undefined
        }
        aria-label={isThumbnail && !canOpen ? attachment.fileName : undefined}
        data={{
          id: `${rowId}-${index}`,
          type: "file",
          filename: attachment.fileName,
          mediaType: attachment.mime,
          url: thumbnailUrl,
        }}
      >
        {isThumbnail ? (
          <div className="relative size-full">
            <AttachmentPreview className="size-full rounded-none" />
          </div>
        ) : isEditingAttachment ? (
          <>
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-background">
              <FileDisplayIcon
                src={fileDisplayDescriptor.fileIconSrc}
                size={16}
                className="size-4 shrink-0"
              />
            </div>
            <div className="min-w-0 max-w-40 flex-1">
              <span
                className="block truncate text-ui-base font-medium text-foreground"
                title={attachment.fileName}
              >
                {attachment.fileName}
              </span>
              <span className="block truncate text-ui-sm font-normal text-foreground-subtle">
                {attachmentTypeLabel(attachment.fileName, attachment.mime)}
              </span>
            </div>
          </>
        ) : (
          <FileDisplayInline
            path={attachment.fileName}
            options={{
              className: "inline-flex min-w-0 max-w-40 items-center gap-1.5",
              iconSize: 16,
              fileNameClassName: "truncate text-ui-base font-medium text-foreground",
            }}
          />
        )}
        {onRemove && isEditingAttachment ? (
          <AttachmentRemove
            placement="corner"
            size="icon"
            variant="default"
            aria-label={intl.formatMessage({ id: "chat.attachments.remove" })}
            label={intl.formatMessage({ id: "chat.attachments.remove" })}
            data-testid={testId(TID_V4_EDIT_ATTACHMENT_REMOVE, `${rowId}-${index}`)}
            className="absolute top-0.5 right-0.5 z-10 size-3.5 rounded-full p-0 text-primary-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <XIcon className="size-2.5" />
          </AttachmentRemove>
        ) : null}
      </Attachment>
    );
  });
  return (
    <>
      {directItems ? (
        items
      ) : (
        <Attachments
          variant="inline"
          data-testid={testId(TID_V4_ROW_ATTACHMENTS, String(rowId))}
          className="max-w-full gap-2"
        >
          {items}
        </Attachments>
      )}
      <ImagePreviewDialog
        initialIndex={previewIndex}
        items={previewItems}
        onActiveIndexChange={selectPreviewItem}
        onOpenChange={(open) => {
          if (open) {
            setPreviewOpen(true);
            return;
          }
          setPreviewOpen(false);
          closeVideoPreview();
        }}
        open={previewOpen}
      />
      <ChatMediaAttachmentPreviewDialog
        attachment={pdfPreview}
        open={pdfPreviewRef !== null}
        loading={pdfPreviewLoading}
        error={pdfPreviewError}
        onOpenChange={(open) => {
          if (!open) closePdfPreview();
        }}
      />
    </>
  );
});

/**
 * "Sent from iPhone" under a message sent from a paired device, "Started from iPhone" under the
 * first message of a task a paired device started (specs/remote-control.md).
 */
function RemoteSenderCaption({ sourceCommandId }: { sourceCommandId: string | undefined }) {
  const sender = useRemoteMessageSender(sourceCommandId);
  if (!sender) return null;
  return (
    <div
      data-v4-user-input-remote-sender="true"
      data-v4-user-input-remote-started={sender.started ? "true" : undefined}
      className="mt-1 text-right text-ui-sm text-foreground-subtlest"
    >
      {sender.started ? "Started from" : "Sent from"} {sender.device}
    </div>
  );
}

const UserInputRowView = memo(function UserInputRowView({
  row,
  context,
  onEdit,
  editWorkspaceRewindAvailability,
  status,
}: {
  row: UserInputRow;
  context: ConversationRowRenderContext;
  onEdit?: UserInputEditHandler;
  editWorkspaceRewindAvailability?: EditWorkspaceRewindAvailability;
  status?: string;
}) {
  const { intl } = useOrvletIntl();
  // Engine epilogue: the original text only arrives at epilogueStart;
  // later engine text is scattered into the bottom of the bubble
  // disclosure. The tip word above the text analysis also only sees the
  // original text — there is no user reference.
  const { body: bodyText, epilogue } = splitUserInputEpilogue(row.text, row.epilogueStart);
  // Addresses the user typed may be previewed (specs/link-previews.md); engine-added text may not.
  if (row.origin === "realUser") noteUserInputProvenance(context.sessionId ?? undefined, bodyText);
  const parsedPrompt = useMemo(
    () =>
      parseComposerPromptContexts(bodyText, {
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      }),
    [bodyText, context.workspaceIdentity, context.workspacePath],
  );
  // Historic prompts may still contain the retired share-context block; see the reader module.
  const visibleUserText = useMemo(
    () => stripLegacyShareContextMarkup(parsedPrompt.visibleContent),
    [parsedPrompt.visibleContent],
  );
  const editBinding = JSON.stringify([
    context.workspaceIdentity?.trim() || context.workspacePath, context.sessionId, row.rowId, row.entityId,
  ]);
  // Inline turn edits live only for this row and never enter the normal composer draft store.
  const [turnEdit, setTurnEdit] = useState<{ binding: string; scopeId: string; text: string } | null>(null);
  const editing = turnEdit?.binding === editBinding;
  const draft = editing ? turnEdit.text : visibleUserText;
  const [submitting, setSubmitting] = useState(false);
  const [editAttachments, setEditAttachments] = useState<AttachmentRef[]>(() => [
    ...(row.attachments ?? []),
  ]);
  // After removing the attachment, permanent FilePart The list remains all attachments; the series number sets the visible list
  // The shooting back index, avoid video Preview and then attachmentIndex The reading means the wrong section.
  const [editAttachmentIndices, setEditAttachmentIndices] = useState<number[]>(() =>
    (row.attachments ?? []).map((_, index) => index),
  );
  const [editPromptContexts, setEditPromptContexts] = useState(() => parsedPrompt);
  const [conflictPreview, setConflictPreview] =
    useState<V4ConversationFileRewindPreviewResult | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const inputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const editContextCount = countComposerPromptContexts(editPromptContexts);
  const canSubmit = draft.trim().length > 0 || editAttachments.length > 0 || editContextCount > 0;
  const submitLabel = intl.formatMessage({ id: "chat.send" });
  const cancelLabel = intl.formatMessage({ id: "common.cancel" });
  const rewindWorkspaceLabel = intl.formatMessage({
    id: "chat.edit.resetConversationAndFiles",
  });
  const rewindWorkspaceTooltipTitle = intl.formatMessage({
    id: "chat.edit.resetConversationAndFiles.tooltip",
  });
  const laterTurnCount = editWorkspaceRewindAvailability?.laterTurnCount ?? 0;
  const rewindWorkspaceTooltipDescription = intl.formatMessage(
    { id: editWorkspaceRewindTooltipId(editWorkspaceRewindAvailability) },
    { count: laterTurnCount },
  );
  // A review delivery (specs/review-feedback.md, "Sent comments") shows as one compact line, rebuilt from the message.
  const visibleText = summarizeReviewDelivery(bodyText) ?? visibleUserText;
  const codeCommentContexts = parsedPrompt.codeComments;
  const webElementContexts = parsedPrompt.webElements;
  const pptxElementReferences = parsedPrompt.pptxElements;
  const conversationSelections = parsedPrompt.conversationSelections;
  const terminalSelections = parsedPrompt.terminalSelections;
  const appWindowContexts = parsedPrompt.appWindowContexts;
  const quoteReplies = parsedPrompt.quoteReplies;
  const sideChatReferences = parsedPrompt.sideChatReferences;
  const hasAttachments = (row.attachments?.length ?? 0) > 0;
  const hasMediaAttachments =
    row.attachments?.some(
      (attachment) => attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/"),
    ) ?? false;
  const hasFileAttachments =
    row.attachments?.some(
      (attachment) =>
        !attachment.mime.startsWith("image/") && !attachment.mime.startsWith("video/"),
    ) ?? false;
  const hasVisibleText = visibleText.trim().length > 0;
  // nudge The whole line is the engine text: the original text is empty but the air bubble is still to paint, in it only the one disclosure.
  const hasBubble = hasVisibleText || epilogue !== undefined;
  const hasContextReferences =
    codeCommentContexts.length > 0 ||
    webElementContexts.length > 0 ||
    pptxElementReferences.length > 0 ||
    conversationSelections.length > 0 ||
    terminalSelections.length > 0 ||
    appWindowContexts.length > 0 ||
    quoteReplies.length > 0 ||
    sideChatReferences.length > 0;
  const copyWithContexts = useMemo(
    () => buildUserMessageCopyMarkdown(visibleUserText, parsedPrompt),
    [parsedPrompt, visibleUserText],
  );
  const hasAttachmentArea = hasAttachments || hasContextReferences;
  const hasAttachmentPills = hasFileAttachments || hasContextReferences;
  const openPptxElementReference = useOpenPptxElementReference({
    workspacePath: context.workspacePath,
    workspaceIdentity: context.workspaceIdentity,
    remoteSessionId: context.workspaceRemoteSessionId,
    onOpenCodeViewer: context.onOpenCodeViewer,
  });

  useEffect(() => {
    if (!editing) {
      setTurnEdit(null);
      setEditAttachments([...(row.attachments ?? [])]);
      setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
      setEditPromptContexts(parsedPrompt);
      return;
    }
    const focusEditor = () => inputApiRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focusEditor);
      return;
    }
    focusEditor();
  }, [editing, parsedPrompt, row.attachments]);

  useEffect(() => {
    if (!onEdit) {
      setTurnEdit(null);
      setSubmitting(false);
    }
  }, [onEdit]);

  const handleOpenEdit = useCallback(() => {
    // v4 When moving user query Edit error to ”read directly to the master” composer Submitted »
    // The Lord composer Click for free time only warn. Here we restore the old editing.
    setEditAttachments([...(row.attachments ?? [])]);
    setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
    setEditPromptContexts(parsedPrompt);
    setTurnEdit({
      binding: editBinding,
      scopeId: createComposerEditScopeId(context.sessionId ?? String(row.rowId)),
      text: visibleUserText,
    });
  }, [context.sessionId, editBinding, parsedPrompt, row.rowId, visibleUserText, row.attachments]);

  const handleCancelEdit = useCallback(() => {
    setEditAttachments([...(row.attachments ?? [])]);
    setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
    setEditPromptContexts(parsedPrompt);
    setTurnEdit(null);
  }, [parsedPrompt, row.attachments]);

  const handleRemoveEditAttachment = useCallback((index: number) => {
    setEditAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index));
    setEditAttachmentIndices((current) => current.filter((_, itemIndex) => itemIndex !== index));
  }, []);

  const confirmEditDialog = useConfirmDialog();
  const handleSubmitEdit = useCallback(
    async (nextText: string, workspaceMode: "preserve" | "rewind" = "preserve") => {
      if (!onEdit) return;
      if (!nextText.trim() && editAttachments.length === 0 && editContextCount === 0) return;
      // An earlier prompt removes every later turn: say so and keep a copy first.
      const removedTurns = editWorkspaceRewindAvailability?.laterTurnCount ?? 0;
      const keepCopy = removedTurns > 0 && editWorkspaceRewindAvailability?.canKeepCopy === true;
      if (removedTurns > 0) {
        const ids = editEarlierPromptConfirmationIds({
          laterTurnCount: removedTurns,
          workspaceMode,
          laterTurnsChangeFiles: editWorkspaceRewindAvailability?.laterTurnsChangeFiles === true,
          keepCopy,
        });
        const confirmed = await confirmEditDialog({
          title: intl.formatMessage({ id: "chat.edit.earlier.title" }),
          description: ids.lines
            .map((id) => intl.formatMessage({ id }, { count: removedTurns }))
            .join(" "),
          confirmLabel: intl.formatMessage({ id: ids.confirm }, { count: removedTurns }),
          cancelLabel: intl.formatMessage({ id: "common.cancel" }),
          testId: "edit-earlier-prompt",
        });
        if (!confirmed) return;
      }
      setSubmitting(true);
      try {
        const result = await onEdit(
          { rowId: row.rowId, entityId: row.entityId! },
          // No more writing share URL It has no consumer, and it is hand-handed away when editing history messages.
          serializeComposerPromptContexts(nextText, editPromptContexts),
          // The unlocking group will allow CLI by attachments Lack of language recovery canonical The original attachment,
          // Therefore edit You must always submit the current full list, clearly [] It can be expressed as “cover all”.
          editAttachments,
          workspaceMode,
          keepCopy ? { keepCopy: true } : undefined,
        );
        if (
          typeof result === "object" &&
          result !== null &&
          result.result?.type === "editUserQuery" &&
          result.result.disposition === "blocked" &&
          result.result.preview
        ) {
          setConflictPreview(result.result.preview);
          setConflictOpen(true);
          return;
        }
        if (result !== false) {
          setTurnEdit(null);
          setConflictOpen(false);
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      confirmEditDialog,
      editAttachments,
      editContextCount,
      editPromptContexts,
      editWorkspaceRewindAvailability,
      intl,
      onEdit,
      row.entityId,
      row.rowId,
    ],
  );
  const rewindWorkspaceDisabled = submitting || editWorkspaceRewindAvailability?.enabled !== true;
  const rewindWorkspaceButton = (
    <Button
      type="button"
      variant="outline"
      size="icon-md"
      disabled={rewindWorkspaceDisabled}
      data-testid={testId(TID_V4_EDIT_REWIND_WORKSPACE, String(row.rowId))}
      aria-label={rewindWorkspaceLabel}
      onClick={() => {
        void handleSubmitEdit(draft, "rewind");
      }}
    >
      <FileClockIcon className="size-4" />
    </Button>
  );

  if (editing) {
    return (
      <RowShell rowId={row.rowId} className="flex flex-col items-end">
        <ChatPromptEditor
          workspacePath={context.workspacePath}
          taskId={context.sessionId ?? null}
          key={turnEdit.scopeId}
          initialValue={visibleUserText}
          submitting={submitting}
          submitDisabled={!canSubmit || submitting}
          allowSubmitWhenEmpty={editAttachments.length > 0 || editContextCount > 0}
          submitLabel={submitLabel}
          cancelLabel={cancelLabel}
          showMentionButton
          showSlashButton
          enableWorkspaceFileDrop
          topContent={
            editAttachments.length > 0 || editContextCount > 0 ? (
              <div className="flex max-w-full flex-col items-start gap-2">
                {editAttachments.length > 0 ? (
                  <UserInputAttachmentList
                    attachments={editAttachments}
                    attachmentIndices={editAttachmentIndices}
                    entityId={row.entityId}
                    rowId={row.rowId}
                    onRemove={handleRemoveEditAttachment}
                    sessionId={context.sessionId ?? undefined}
                    readAttachment={context.readAttachment}
                    readAttachmentRange={context.readAttachmentRange}
                  />
                ) : null}
                {editContextCount > 0 ? (
                  <div
                    className="flex max-w-full flex-wrap items-center gap-2"
                    data-v4-user-edit-context-attachments-row="true"
                  >
                    <CodeCommentAttachmentChip
                      comments={editPromptContexts.codeComments}
                      onRemove={(comment) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          codeComments: current.codeComments.filter((item) => item !== comment),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          codeComments: [],
                        }))
                      }
                    />
                    <WebElementContextAttachmentChip
                      contexts={editPromptContexts.webElements}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          webElements: current.webElements.filter((item) => item.id !== id),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          webElements: [],
                        }))
                      }
                    />
                    <AppWindowContextAttachmentChip
                      contexts={editPromptContexts.appWindowContexts ?? []}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          appWindowContexts: (current.appWindowContexts ?? []).filter(
                            (item) => item.id !== id,
                          ),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          appWindowContexts: [],
                        }))
                      }
                    />
                    <PptxElementReferenceChip
                      references={editPromptContexts.pptxElements}
                      onOpen={context.onOpenCodeViewer ? openPptxElementReference : undefined}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          pptxElements: current.pptxElements.filter((item) => item.id !== id),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          pptxElements: [],
                        }))
                      }
                    />
                    <ConversationSelectionReferenceChip
                      references={editPromptContexts.conversationSelections}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          conversationSelections: current.conversationSelections.filter(
                            (item) => !("id" in item) || item.id !== id,
                          ),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          conversationSelections: [],
                        }))
                      }
                    />
                    <TerminalSelectionAttachmentChip
                      selections={editPromptContexts.terminalSelections}
                      onRemove={(selection) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          terminalSelections: current.terminalSelections.filter(
                            (item) => item !== selection,
                          ),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          terminalSelections: [],
                        }))
                      }
                    />
                  </div>
                ) : null}
              </div>
            ) : null
          }
          inputApiRef={inputApiRef}
          inputTestId={testId(TID_V4_EDIT_INPUT, String(row.rowId))}
          submitTestId={testId(TID_V4_EDIT_SUBMIT, String(row.rowId))}
          cancelTestId={testId(TID_V4_EDIT_CANCEL, String(row.rowId))}
          betweenCancelAndSubmitAction={
            <ControlHintTooltip
              title={rewindWorkspaceTooltipTitle}
              description={rewindWorkspaceTooltipDescription}
            >
              {rewindWorkspaceDisabled ? (
                // Button disabled will apply pointer-events-none, TooltipTrigger Falling directly
                // Button is not received hover. Forbidden use of external layers span accepted hover, The actual button remains disabled.
                <span className="inline-flex" data-disabled-tooltip-trigger="true">
                  {rewindWorkspaceButton}
                </span>
              ) : (
                rewindWorkspaceButton
              )}
            </ControlHintTooltip>
          }
          className="w-full max-w-xl"
          shellClassName="min-h-32"
          onChange={(text) => setTurnEdit((current) => current?.scopeId === turnEdit.scopeId ? { ...current, text } : current)}
          onSubmit={(nextText) => {
            void handleSubmitEdit(nextText, "preserve");
          }}
          onCancel={handleCancelEdit}
        />
        <ConversationFileRewindDialog
          variant="editConflict"
          open={conflictOpen}
          onOpenChange={setConflictOpen}
          preview={conflictPreview}
          previewLoading={false}
          applying={submitting}
          error={null}
          onApply={() => {}}
          onConversationOnly={() => {
            void handleSubmitEdit(draft, "preserve");
          }}
        />
      </RowShell>
    );
  }

  return (
    <RowShell rowId={row.rowId} className="group/user-row flex flex-col items-end">
      {hasAttachmentArea ? (
        <div
          data-v4-user-input-attachments="true"
          data-testid={testId(TID_V4_ROW_ATTACHMENTS, String(row.rowId))}
          className="mb-2 flex max-w-xl flex-col items-end gap-2"
        >
          {hasMediaAttachments ? (
            <div
              data-v4-user-input-media-attachments="true"
              className="flex max-w-full flex-wrap justify-end gap-2"
            >
              <UserInputAttachmentList
                attachments={row.attachments}
                entityId={row.entityId}
                attachmentKind="media"
                directItems
                rowId={row.rowId}
                sessionId={context.sessionId ?? undefined}
                readAttachment={context.readAttachment}
                readAttachmentRange={context.readAttachmentRange}
              />
            </div>
          ) : null}
          {hasAttachmentPills ? (
            <div
              data-v4-user-input-attachment-pills="true"
              // The non-media file with the above reference must share this layer in order to change the line
              // Keep the “Documents”→The comment→The web page→PPT→The dialogue quotes “the order and the unified right match.
              className="flex max-w-full flex-wrap justify-end gap-2"
            >
              {hasFileAttachments ? (
                <UserInputAttachmentList
                  attachments={row.attachments}
                  entityId={row.entityId}
                  attachmentKind="file"
                  directItems
                  rowId={row.rowId}
                  sessionId={context.sessionId ?? undefined}
                  readAttachment={context.readAttachment}
                  readAttachmentRange={context.readAttachmentRange}
                />
              ) : null}
              <CodeCommentAttachmentChip comments={codeCommentContexts} contentAlign="end" />
              <WebElementContextAttachmentChip contexts={webElementContexts} contentAlign="end" />
              <PptxElementReferenceChip
                references={pptxElementReferences}
                contentAlign="end"
                onOpen={context.onOpenCodeViewer ? openPptxElementReference : undefined}
              />
              <ConversationSelectionReferenceChip
                references={conversationSelections}
                contentAlign="end"
              />
              <TerminalSelectionAttachmentChip selections={terminalSelections} contentAlign="end" />
              <AppWindowContextAttachmentChip contexts={appWindowContexts} contentAlign="end" />
              {quoteReplies.map((quote) => (
                <QuoteReplyChip key={quote.id} quote={quote} className="max-w-md text-left" />
              ))}
              {sideChatReferences.map((reference) => (
                <SideChatReferenceChip key={reference.id} reference={reference} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {hasBubble ? (
        // The attachments and the above references belong only to the message lines, not to the bubble; otherwise only the attachments will leave the air bubble.
        // the same row The meeting will be held at the head and Subagent Side bar, fixed width will ignore the actual host width.
        // The bubble is retained flex item Automatic width; hosts at least 624px time again 36rem Cover and retain 48px The excess.
        <div
          data-v4-user-input-bubble="true"
          className="flex max-w-full flex-col gap-2 rounded-xl border border-card-border bg-card px-4 py-2.5 text-ui-base text-foreground shadow-2xs dark:bg-card dark:shadow-none @min-[624px]/conversation:max-w-xl"
        >
          {hasVisibleText ? (
            <ConversationUserInputBody contentText={visibleText} rowId={row.rowId}>
              <ConversationUserInputContent
                text={visibleText}
                attachments={row.attachments}
                contextAttachmentCount={countComposerPromptContexts(parsedPrompt)}
              />
            </ConversationUserInputBody>
          ) : null}
          {epilogue === undefined ? null : <ConversationUserInputEpilogue text={epilogue} />}
        </div>
      ) : null}
      {status ? (
        <div
          data-v4-user-input-status="true"
          className="mt-1 text-right text-ui-sm text-foreground-subtlest"
          aria-live="polite"
        >
          {status}
        </div>
      ) : null}
      <MessageTimestamp timestamp={row.recordedAt} />
      <RemoteSenderCaption sourceCommandId={row.sourceCommandId} />
      {/* There is no remote control hover, v4 The old was lost during the migration UserMessage The commonly visible branch,
          Caused the copy and editing entrance is uncoverable; remote control shows directly, the desktop end continues to pass through hover/focus to reduce noise. */}
      <MessageActions
        className={cn(
          "mt-0.5 -mb-2",
          "opacity-0 transition-opacity group-hover/user-row:opacity-100 focus-within:opacity-100",
        )}
      >
        <CopyRowAction
          text={row.text}
          rowId={row.rowId}
          label={intl.formatMessage({ id: "chat.message.copy" })}
        />
        {hasContextReferences ? (
          <CopyRowAction
            text={copyWithContexts}
            rowId={row.rowId}
            label="Copy as Markdown"
            tooltip="Copy the message and its inline contexts as Markdown"
            testId={`v4-copy-markdown-${row.rowId}`}
          />
        ) : null}
        <PinChapterAction rowId={row.rowId} entityId={row.entityId} text={row.text} />
        <SummarizeUpToAction row={row} />
        {onEdit && row.entityId && context.sessionId ? (
          <MessageAction
            label="Edit from here"
            tooltip="Edit from here: go back to before this message"
            data-testid={testId("v4-edit-from-here", String(row.rowId))}
            onClick={() => requestEditFromHere({ sessionId: context.sessionId!, rowId: row.rowId, text: row.text, ...(row.attachments?.length ? { attachments: row.attachments } : {}) })}
          >
            <RotateCcwIcon className="size-3.5" />
          </MessageAction>
        ) : null}
        {onEdit && row.entityId ? (
          <MessageAction
            label={intl.formatMessage({ id: "chat.message.edit" })}
            tooltip={intl.formatMessage({ id: "chat.message.edit" })}
            data-testid={testId(TID_V4_EDIT, String(row.rowId))}
            onClick={handleOpenEdit}
          >
            <PencilIcon className="size-3.5" />
          </MessageAction>
        ) : null}
      </MessageActions>
    </RowShell>
  );
});

export const ConversationAssistantTextActions = memo(function ConversationAssistantTextActions({
  rowId,
  entityId,
  text,
  editableText,
  createdAt,
  feedback = null,
  hookInvocations,
  sessionId,
  turnId,
  performance,
  onFork,
  onRetry,
  onFeedbackChange,
  onTeachDotFeedback,
  dotProfileId,
  turnRunning = false,
  turnHeader,
  rowContext,
  className,
}: {
  rowId: number;
  entityId?: string;
  text: string;
  /** The stored text of the row itself (`text` may combine the whole turn); the edit dialog starts from it. */
  editableText?: string;
  createdAt?: number;
  feedback?: AssistantMessageFeedback | null;
  hookInvocations?: readonly HookInvocationRow[];
  sessionId?: string | null;
  turnId?: string;
  /** Profile snapshot resolved for this session by the Local Host. */
  dotProfileId?: string;
  /** The live turn cannot save standing feedback before its work is complete. */
  turnRunning?: boolean;
  /** Local model speed of the turn (specs/provider-neutral-models.md "Turn performance"). */
  performance?: TurnPerformance;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onFeedbackChange?: AssistantFeedbackHandler;
  onTeachDotFeedback?: (text: string) => Promise<void>;
  /** Turn header of the turn, used by Regenerate to ask about file changes. */
  turnHeader?: TurnHeaderRow;
  rowContext?: ConversationRowRenderContext;
  className?: string;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [localFeedback, setLocalFeedback] = useState<AssistantMessageFeedback | null>(feedback);
  const likeLabel = intl.formatMessage({
    id: localFeedback === "like" ? "chat.message.liked" : "chat.message.like",
  });
  const dislikeLabel = intl.formatMessage({
    id: localFeedback === "dislike" ? "chat.message.disliked" : "chat.message.dislike",
  });
  const forkLabel = intl.formatMessage({ id: "chat.message.fork" });
  const [editOpen, setEditOpen] = useState(false);
  const onEditMessage = rowContext?.onEditAssistantMessage;
  const turnCost = turnHeader?.cost;
  const performanceLabel = useMemo(
    () => formatTurnPerformance(performance, turnCost),
    [performance, turnCost],
  );
  const resolveTooltip = (label: string): string | undefined => label;

  useEffect(() => {
    setLocalFeedback(feedback);
  }, [feedback]);

  const handleFeedback = useCallback(
    (nextFeedback: AssistantMessageFeedback) => {
      const previousFeedback = localFeedback;
      const resolvedFeedback = previousFeedback === nextFeedback ? null : nextFeedback;
      setLocalFeedback(resolvedFeedback);
      logger.info("[ConversationRowView] User feedback assistant message", {
        messageId: entityId ?? null,
        reaction: resolvedFeedback ?? "none",
      });
      if (entityId) {
        void Promise.resolve(onFeedbackChange?.({ rowId, entityId }, resolvedFeedback)).then(
          (result) => {
            if (result === false) setLocalFeedback(previousFeedback);
          },
          (error: unknown) => {
            setLocalFeedback(previousFeedback);
            // V4 The original version only changed renderer local state, command After failure, there will be no feedback.
            // Failure must roll back to the pre-click project value, waiting for the subsequent authority row to repair again.
            logger.warn("[ConversationRowView] persistence assistant The failure of feedback", {
              error: error instanceof Error ? error.message : String(error),
              messageId: entityId,
            });
          },
        );
      }
    },
    [entityId, localFeedback, onFeedbackChange, platform, rowId, sessionId],
  );
  const handleFork = useCallback(() => {
    if (entityId) {
      (() => onFork?.({ rowId, entityId }))();
    }
  }, [entityId, onFork, rowId]);
  return (
    <MessageActions className={cn(className)}>
      <AssistantCopyMenu text={text} rowId={rowId} />
      <ReadAloudAction text={text} rowId={rowId} />
      <PinChapterAction rowId={rowId} entityId={entityId} text={text} />
      {onRetry && entityId ? (
        <AssistantRegenerateMenu
          target={{ rowId, entityId }}
          header={turnHeader}
          context={rowContext}
          onRetry={onRetry}
        />
      ) : null}
      {entityId && onFeedbackChange ? (
        <>
          <MessageAction
            aria-label={likeLabel}
            aria-pressed={localFeedback === "like"}
            label={likeLabel}
            tooltip={resolveTooltip(likeLabel)}
            data-testid={testId(TID_V4_FEEDBACK_LIKE, String(rowId))}
            className={localFeedback === "like" ? "!bg-success/10" : undefined}
            onClick={() => handleFeedback("like")}
          >
            <span
              className={cn(
                "relative inline-flex",
                localFeedback === "like" && "orvlet-reaction-burst",
              )}
            >
              <ThumbsUpIcon className="size-3.5" />
            </span>
          </MessageAction>
          <MessageAction
            aria-label={dislikeLabel}
            aria-pressed={localFeedback === "dislike"}
            label={dislikeLabel}
            tooltip={resolveTooltip(dislikeLabel)}
            data-testid={testId(TID_V4_FEEDBACK_DISLIKE, String(rowId))}
            className={localFeedback === "dislike" ? "!bg-warning/10" : undefined}
            onClick={() => handleFeedback("dislike")}
          >
            <span
              className={cn(
                "relative inline-flex",
                localFeedback === "dislike" && "orvlet-reaction-burst",
              )}
            >
              <ThumbsDownIcon className="size-3.5" />
            </span>
          </MessageAction>
        </>
      ) : null}
      {onTeachDotFeedback ? (
        <DotFinishedWorkFeedbackAction
          profileId={dotProfileId}
          turnRunning={turnRunning}
          assistantMessageId={entityId}
          onSave={onTeachDotFeedback}
        />
      ) : null}
      {onEditMessage && entityId && !turnRunning ? (
        <>
          <MessageAction
            aria-label="Edit message"
            label="Edit message"
            tooltip="Edit message"
            data-testid={testId(TID_V4_EDIT_ASSISTANT, String(rowId))}
            onClick={() => setEditOpen(true)}
          >
            <PencilIcon className="size-3.5" />
          </MessageAction>
          {editOpen ? (
            <AssistantMessageEditDialog
              target={{ rowId, entityId }}
              initialText={editableText ?? text}
              initialReasoning={rowContext?.getAssistantReasoningText?.(entityId)}
              open={editOpen}
              onOpenChange={setEditOpen}
              onSave={onEditMessage}
            />
          ) : null}
        </>
      ) : null}
      {onFork && entityId ? (
        <MessageAction
          aria-label={forkLabel}
          label={forkLabel}
          tooltip={resolveTooltip(forkLabel)}
          data-testid={testId(TID_V4_FORK, String(rowId))}
          onClick={handleFork}
        >
          <TrendingUpDownIcon className="size-3.5" />
        </MessageAction>
      ) : null}
      {text.trim() && rowContext ? (
        <MessageAction
          aria-label="Reply with quote"
          label="Reply"
          tooltip="Reply with quote"
          data-testid={testId("v4-reply-quote", String(rowId))}
          onClick={() => {
            const workspaceKey =
              rowContext.workspaceIdentity?.trim() || rowContext.workspacePath;
            const quote = buildQuoteReplyAttachment({
              workspaceKey,
              targetSessionId: sessionId ?? rowContext.sessionId ?? null,
              sourceRowId: rowId,
              authorLabel: "Assistant",
              text,
            });
            if (quote) requestQuoteReplyInsert(quote);
          }}
        >
          <ReplyIcon className="size-3.5" />
        </MessageAction>
      ) : null}
      {turnId && hookInvocations ? (
        <ConversationHookDetailsAction rows={hookInvocations} turnId={turnId} />
      ) : null}
      {/* previous conversation surface After the removal, V4 The action bar loses the time of creation of the message;
          The time is row.createdAt Read-only derivative display, not add renderer The state. */}
      {performanceLabel ? (
        <ControlHintTooltip title={performanceLabel.detail}>
          <span
            tabIndex={0}
            aria-label={performanceLabel.detail}
            className="select-none text-ui-sm tabular-nums text-foreground-subtlest focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]"
          >
            {performanceLabel.summary}
          </span>
        </ControlHintTooltip>
      ) : null}
      <MessageTimestamp timestamp={createdAt} />
    </MessageActions>
  );
});

/** The number trace of a finished answer, from the task's loaded rows (specs/number-trace.md). */
function AssistantNumberTrace({ row }: { row: AssistantTextRow }) {
  const taskRows = useTaskRows();
  const trace = useMemo(
    () =>
      taskRows
        ? traceNumbers(row.text, collectNumberSources(taskRows.rows, row, { olderHistoryUnloaded: taskRows.olderHistoryUnloaded }))
        : null,
    [taskRows, row],
  );
  return trace ? <NumberTraceStrip trace={trace} /> : null;
}

const AssistantTextRowView = memo(function AssistantTextRowView({
  row,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  hideActions,
  deferActions,
  copyText,
  previewCards,
  previewCardsAutoOpenKey,
  codeCommentCards,
  codeCommentProjectionEnabled,
}: {
  row: AssistantTextRow;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onFeedbackChange?: AssistantFeedbackHandler;
  hideActions?: boolean;
  deferActions?: boolean;
  copyText?: string;
  previewCards?: AssistantPreviewCard[];
  previewCardsAutoOpenKey?: string;
  codeCommentCards?: AssistantCodeCommentCard[];
  codeCommentProjectionEnabled?: boolean;
}) {
  const streaming = row.state === "streaming";
  const isOfficeMode = useIsOfficeMode();
  const codeCommentCardsEnabled = useAssistantCodeCommentFeatureEnabled();
  const projectsCodeComments = codeCommentCardsEnabled && codeCommentProjectionEnabled === true;
  const visibleText = useMemo(
    () =>
      projectsCodeComments
        ? projectAssistantCodeComments(row.text, { streaming }).visibleText
        : row.text,
    [projectsCodeComments, row.text, streaming],
  );
  const visiblePreviewCards = previewCards && previewCards.length > 0 ? previewCards : null;
  // Model-authored HTML widgets get their own sandbox origin per task (specs/inline-visualization.md).
  const widgetWorkspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const selection = context.modelSelectionView?.effectiveSelection;
  const answerFollowUp = useContext(AnswerFollowUpTargetContext);
  const sessionId = context.sessionId;
  const htmlWidgetScope = useMemo(
    () =>
      sessionId
        ? {
            workspaceKey: widgetWorkspaceKey,
            taskId: sessionId,
            responseKey: String(row.rowId),
            workspacePath: context.workspacePath,
            ...(context.workspaceIdentity?.trim() ? { workspaceIdentity: context.workspaceIdentity.trim() } : {}),
            ...(context.workspaceRemoteSessionId ? { workspaceRemoteSessionId: context.workspaceRemoteSessionId } : {}),
            ...(selection ? { refusalAttribution: { model: selection.modelId, profile: selection.providerId } } : {}),
            ...(answerFollowUp
              ? {
                  prepareDiagramRepair: (text: string) =>
                    answerFollowUp.prepare({
                      workspaceKey: widgetWorkspaceKey,
                      sessionId,
                      responseKey: String(row.rowId),
                      componentId: "mermaid-diagram",
                      text,
                    }),
                }
              : {}),
          }
        : null,
    [answerFollowUp, context.workspacePath, context.workspaceIdentity, context.workspaceRemoteSessionId, row.rowId, selection?.modelId, selection?.providerId, sessionId, widgetWorkspaceKey],
  );
  return (
    <RowShell rowId={row.rowId} className="group/assistant-row">
      {/* assistant The text goes streamdown (MessageResponse),
          markdown/The code block is rendered; streaming Models are not closed markdown to be wrong. */}
      {/* MessageResponse Consuming only the statement props, Not to take data-* Transmitted to Reality DOM,
          causes assistant The original text is JSX is high selectable,The frame selection logic never finds the area.
          selectable The word must be stable DOM packaging, completion and streaming Sharing the same route. */}
      <div
        data-conversation-selectable="true"
        data-assistant-reply="true"
        className="w-full text-ui-base font-normal"
      >
        <HtmlWidgetScopeContext.Provider value={htmlWidgetScope}>
        <MessageResponse
          renderOrvletFileCitations
          streaming={streaming}
          workspacePath={context.workspacePath}
          workspaceIdentity={context.workspaceIdentity}
          workspaceRemoteSessionId={context.workspaceRemoteSessionId}
          theme={context.theme}
          codePreviewSettings={context.codePreviewSettings}
          forceCodeWrap={isOfficeMode}
          onOpenCodeViewer={context.onOpenCodeViewer}
          onOpenFileLink={context.onOpenFileLink}
          onOpenExternalUrl={context.onOpenBrowserUrl}
          sessionId={context.sessionId ?? undefined}
          readAttachment={context.readAttachment}
        >
          {visibleText}
        </MessageResponse>
        </HtmlWidgetScopeContext.Provider>
      </div>
      {row.tasteAttribution?.preferences.length ? (
        <ReplyTasteAttribution attribution={row.tasteAttribution} />
      ) : null}
      <TokenConfidenceStrip metrics={row.tokenMetrics} />
      {row.state === "complete" ? <AssistantNumberTrace row={row} /> : null}
      {/* specs/link-previews.md: off by default; only for finished messages. */}
      <LinkPreviewCards
        text={visibleText}
        streaming={streaming}
        conversationId={context.sessionId ?? undefined}
        onOpenUrl={context.onOpenBrowserUrl}
      />
      {codeCommentCardsEnabled && codeCommentCards && codeCommentCards.length > 0 ? (
        <div className="mt-3">
          <AssistantCodeCommentCards
            cards={codeCommentCards}
            workspacePath={context.workspacePath}
            workspaceIdentity={context.workspaceIdentity}
            workspaceRemoteSessionId={context.workspaceRemoteSessionId}
            onOpenCodeViewer={context.onOpenCodeViewer}
          />
        </div>
      ) : null}
      {visiblePreviewCards ? (
        <div className="mt-3">
          <AssistantPreviewCards
            cards={visiblePreviewCards}
            workspacePath={context.workspacePath}
            workspaceIdentity={context.workspaceIdentity}
            workspaceRemoteSessionId={context.workspaceRemoteSessionId}
            onOpenBrowserUrl={context.onOpenBrowserUrl}
            onOpenCodeViewer={context.onOpenCodeViewer}
            onOpenFileLink={context.onOpenFileLink}
            autoOpenPptxKey={previewCardsAutoOpenKey}
            onAutoOpenPptx={context.onAutoOpenAssistantPptx}
          />
        </div>
      ) : null}
      {row.state !== "streaming" ? (() => {
        const mcpPrompt = detectRowMcpSignInPrompt(row);
        return mcpPrompt ? <McpSignInAction prompt={mcpPrompt} /> : null;
      })() : null}
      {/* Completed motion line suspension appears (compatible with old) MessageActions): copy + fork (The symbol ghost).
          One round to the user is a response: action At the end of the round ( hideActions by TurnGroup The judgment,
          Copy of content = The whole round text The combination ( copyText and covered). */}
      {row.state === "complete" && !hideActions && !deferActions ? (
        <ConversationAssistantTextActions
          rowId={row.rowId}
          entityId={row.entityId}
          text={copyText ?? row.text}
          createdAt={row.recordedAt}
          feedback={readAssistantFeedback(row)}
          sessionId={context.sessionId}
          rowContext={context}
          onFork={onFork}
          onRetry={onRetry}
          onFeedbackChange={onFeedbackChange}
          className={cn(
            "mt-1",
            "opacity-0 transition-opacity group-hover/assistant-row:opacity-100 focus-within:opacity-100",
          )}
        />
      ) : null}
    </RowShell>
  );
});

const ReasoningRowView = memo(function ReasoningRowView({
  row,
  contentVariant,
  onStopThinking,
  display,
  showSummaryNote = false,
}: {
  row: ReasoningRow;
  contentVariant?: "default" | "nested";
  onStopThinking?: () => Promise<string | null>;
  display?: "expanded" | "collapsed" | "hidden";
  showSummaryNote?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const streaming = row.state === "streaming";
  const expanded = display === "expanded";
  const summary = row.format === "summary";
  // The appearance is old ThoughtBlock (The old version chatMessageParts): ai-elements Reasoning
  // Reasons for interacting adjustment: flowing reasoning The default launch will be continuously pressing tools and original space;
  // now streaming/complete All are defaultly collected, only the operating document is retained, and the user can manually launch it.
  // autoCollapseKey The status boundary will not cover the user interactions that have already occurred.
  const durationSeconds =
    row.durationMs !== undefined ? Math.max(1, Math.ceil(row.durationMs / 1000)) : undefined;
  if (streaming && row.text.length === 0) {
    return null;
  }
  return (
    <RowShell rowId={row.rowId}>
      {showSummaryNote ? (
        <p className="mb-1 text-ui-sm text-foreground-subtle" data-testid="reasoning-summary-note">
          {intl.formatMessage({ id: "reasoningDisplay.summaryNote" })}
        </p>
      ) : null}
      <Reasoning
        // specs/transcript-views.md: Expanded opens every block and keeps it open when it ends.
        key={expanded ? "expanded" : "collapsed"}
        className="w-full"
        isStreaming={streaming}
        defaultOpen={expanded}
        autoCollapseKey={streaming || expanded ? null : row.state}
        data-reasoning-format={summary ? "summary" : "full"}
        {...(durationSeconds !== undefined ? { duration: durationSeconds } : {})}
      >
        {/* The attachment is lost when rebuilt streamingText The link, which leads to the summary component remains but always receives empty text. */}
        <ReasoningTrigger
          streamingText={row.text}
          {...(summary
            ? {
                getThinkingMessage: (isStreaming: boolean, duration?: number) =>
                  isStreaming ? undefined : (
                    <span className="font-medium text-foreground-subtlest">
                      {duration === undefined
                        ? intl.formatMessage({ id: "reasoningDisplay.summaryLabel" })
                        : intl.formatMessage(
                            { id: "reasoningDisplay.summaryLabelWithDuration" },
                            { seconds: duration },
                          )}
                    </span>
                  ),
              }
            : {})}
        />
        <div data-conversation-selectable="true">
          <ReasoningContent variant={contentVariant}>{row.text}</ReasoningContent>
        </div>
      </Reasoning>
      {streaming && onStopThinking ? <StopThinkingButton rowId={row.rowId} onStopThinking={onStopThinking} /> : null}
    </RowShell>
  );
});

const TurnHeaderRowView = memo(function TurnHeaderRowView({ row }: { row: TurnHeaderRow }) {
  return (
    <RowShell
      rowId={row.rowId}
      className="border-b border-[var(--color-border)] py-1 text-ui-sm text-[var(--color-foreground-subtle)]"
    >
      turn · {row.origin} · {row.state}
    </RowShell>
  );
});

/** Separation line icons (compatible with the old version) synthetic-timeline dividers: size-3.5 subtle). */
const MARKER_ARCHIVE_ICON = (
  <ArchiveIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_FORK_ICON = (
  <GitBranchIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_GOAL_ICON = (
  <GoalIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_STREAM_RULE_ICON = (
  <RotateCcwIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_MODEL_ICON = (
  <ArrowRightLeftIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);

/**
 * System Sign Separation Shell: Two Side Thin Horizon + The “Symbol” + The document » pill, Visual version of the old version
 * ChatMessage synthetic-timeline dividers (fork / compaction / goal the same amount).
 * running (Compressed/Closing the symbols, documents go animated-gradient-text The old version (with the old version).
 */
function MarkerDividerRow({
  rowId,
  markerType,
  markerStatus,
  markerOrigin,
  markerSourceCommandId,
  icon,
  label,
  running = false,
  onClick,
  expanded,
}: {
  rowId: number;
  markerType: TimelineMarkerRow["marker"]["type"];
  markerStatus: string;
  markerOrigin?: string;
  markerSourceCommandId?: string;
  icon: React.ReactNode;
  label: React.ReactNode;
  running?: boolean;
  /** It is possible to enter ( fork→Skipping parent session; not passing to static partition lines. */
  onClick?: () => void;
  /** Set on a marker that opens a panel below it (the compaction summary). */
  expanded?: boolean;
}) {
  const clickable = Boolean(onClick);
  const rowClassName =
    "flex w-full items-center gap-3 px-4 py-2 text-ui-base text-[var(--color-foreground-subtle)]";
  const inner = (
    <>
      <div aria-hidden="true" className="h-px min-w-8 flex-1 bg-border/50" />
      <span className="inline-flex min-w-0 shrink items-center justify-center gap-1.5 text-center leading-5">
        {running ? null : icon}
        <span
          className={`min-w-0 break-words${running ? " animated-gradient-text font-medium" : ""}${clickable ? " underline-offset-4 group-hover/marker:underline" : ""}`}
        >
          {label}
        </span>
      </span>
      <div aria-hidden="true" className="h-px min-w-8 flex-1 bg-border/50" />
    </>
  );
  if (onClick) {
    // Complete <button>(The old version fork divider): hover becoming bright + The line of the document is indicative.
    return (
      <button
        type="button"
        data-row-id={rowId}
        data-row-kind="timelineMarker"
        data-marker-type={markerType}
        data-status={markerStatus}
        data-origin={markerOrigin}
        data-source-command-id={markerSourceCommandId}
        data-testid={testId(TID_V4_ROW, String(rowId))}
        onClick={onClick}
        {...(expanded !== undefined ? { "aria-expanded": expanded } : {})}
        className={`group/marker ${rowClassName} text-left transition-colors hover:text-[var(--color-foreground)]`}
      >
        {inner}
      </button>
    );
  }
  return (
    <div
      data-row-id={rowId}
      data-row-kind="timelineMarker"
      data-marker-type={markerType}
      data-status={markerStatus}
      data-origin={markerOrigin}
      data-source-command-id={markerSourceCommandId}
      data-testid={testId(TID_V4_ROW, String(rowId))}
      className={rowClassName}
    >
      {inner}
    </div>
  );
}

/**
 * timelineMarker The rendering: compact / forkNotice / goalVerify / modelChange Painting the component line.
 * modelChange visible = The judgment (the actual wheel sent out after the exchange is separated, including
 * model-only The Riding Wheel; goalSet/forkCreated It has stopped production in the projection layer (invisible line zero),
 * retryNotice·checkpointRestored none UI, default The branch is not rendered.
 */
const TimelineMarkerRowView = memo(function TimelineMarkerRowView({
  row,
  context,
}: {
  row: TimelineMarkerRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const marker = row.marker;
  const [summaryOpen, setSummaryOpen] = useState(false);
  const hasSummary = marker.type === "compact" && compactMarkerHasSummary(marker);
  const modelSelectionView = context.modelSelectionView ?? null;
  const view = useMemo((): {
    icon: React.ReactNode;
    label: React.ReactNode;
    running: boolean;
  } | null => {
    switch (marker.type) {
      case "compact": {
        const running = marker.status === "running";
        const automaticOptimization = isOfficeMode && marker.origin === "auto";
        const scope = automaticOptimization ? "chat.contextOptimization" : "chat.contextCompaction";
        // Local strategies name what happened (specs/model-context-compaction.md, "Compaction strategy").
        const strategyMessage =
          automaticOptimization || !marker.strategy
            ? null
            : marker.strategy === "ask" && marker.status === "noop"
              ? "askNotice"
              : marker.strategy === "truncate" && marker.status === "success"
                ? "truncated"
                : marker.strategy === "clear" && marker.status === "success"
                  ? "cleared"
                  : null;
        const statusMessage =
          strategyMessage ??
          (marker.status === "running"
            ? "started"
            : marker.status === "noop"
              ? "skipped"
              : marker.status === "cancelled"
                ? "interrupted"
                : marker.status === "failed"
                  ? "failed"
                  : marker.origin === "auto" && !automaticOptimization
                    ? "completedAuto"
                    : "completed");
        const statusLabel = intl.formatMessage({ id: `${scope}.${statusMessage}` });
        // Sizes before and after (specs/model-context-compaction.md; row 1648), when both are known.
        const sizes =
          marker.status === "success" && marker.tokensBefore !== undefined && marker.tokensAfter !== undefined
            ? compactMarkerSizeText(marker.tokensBefore, marker.tokensAfter)
            : null;
        // The context saved (specs/partial-compaction.md "Showing the result").
        const saved = compactionSavedText(marker);
        const detail = sizes ?? saved;
        // An automatic attempt failed and the next one waits: say what is retrying, with a countdown.
        if (running && marker.retry) {
          return {
            icon: MARKER_ARCHIVE_ICON,
            label: <CompactRetryLabel attempt={marker.retry.attempt} maxAttempts={marker.retry.maxAttempts} {...(marker.retry.retryAt !== undefined ? { retryAt: marker.retry.retryAt } : {})} />,
            running,
          };
        }
        return {
          icon: MARKER_ARCHIVE_ICON,
          label: [statusLabel, detail, hasSummary ? compactSummaryToggleText(summaryOpen) : null].filter(Boolean).join(" · "),
          running,
        };
      }
      case "forkNotice":
        return {
          icon: MARKER_FORK_ICON,
          label: intl.formatMessage({ id: "chat.message.fork.derivedFrom" }),
          running: false,
        };
      case "modelChange": {
        // marker It has been carried full provider/model Group, old rewrite but read-only take model,
        // and no subscription provider snapshot, This resulted in the same name model without differences, the directory after-water name is not updated.
        // be kept here provider ID fallback, and the existing marker Update the directory.
        // Reasoning-level and mode notices ride on the same marker (specs/conversation-actions.md).
        const parts = resolveConfigChangeNoticeParts(marker, (provider, model) =>
          formatProviderModelLabel(resolveProviderLabel(provider, modelSelectionView), model),
        );
        const labels = parts.map((part) => {
          switch (part.kind) {
            case "using":
              return intl.formatMessage({ id: "chat.modelChange.using" }, { model: part.model });
            case "model":
              return intl.formatMessage(
                { id: "chat.modelChange.switched" },
                { from: part.from, to: part.to },
              );
            case "thought":
              return intl.formatMessage(
                { id: "chat.configChange.reasoning" },
                {
                  from: formatReasoningLevelLabel(part.from),
                  to: formatReasoningLevelLabel(part.to),
                },
              );
            case "mode": {
              const modeLabel = (mode: string) => {
                const id = resolveModeMessageId(mode);
                return id ? intl.formatMessage({ id }) : mode;
              };
              return intl.formatMessage(
                { id: "chat.configChange.mode" },
                { from: modeLabel(part.from), to: modeLabel(part.to) },
              );
            }
          }
        });
        return {
          // source-less The model first used is not a model switch, and therefore does not display the switch of the shell.
          icon: parts[0]?.kind === "using" ? null : MARKER_MODEL_ICON,
          label: labels.join(" · "),
          running: false,
        };
      }
      case "modelFallback": {
        // A mid-turn switch after a rate-limit, overload or server failure
        // (specs/provider-neutral-models.md "Model fallback").
        const label = (provider: string, model: string) =>
          formatProviderModelLabel(resolveProviderLabel(provider, modelSelectionView), model);
        return {
          icon: MARKER_MODEL_ICON,
          label: intl.formatMessage(
            { id: "chat.modelFallback.switched" },
            {
              to: label(marker.toProvider, marker.toModel),
              from: label(marker.fromProvider, marker.fromModel),
              cause: marker.cause,
            },
          ),
          running: false,
        };
      }
      case "resumeFallback": {
        // The stored session of an external agent could not be loaded: a new one started (row 3227).
        return {
          icon: MARKER_MODEL_ICON,
          label: intl.formatMessage({ id: "chat.resumeFallback.notice" }, { agent: marker.agentTitle }),
          running: false,
        };
      }
      case "folderTrust": {
        // The agent ignores (or loads) the folder's own project files until the user decides (row 3115).
        return {
          icon: MARKER_MODEL_ICON,
          label: intl.formatMessage({ id: marker.trusted ? "chat.folderTrust.trusted" : "chat.folderTrust.untrusted" }, { agent: marker.agentTitle }),
          running: false,
        };
      }
      case "imagesOffloaded": {
        // The model rejected the request's images; the step ran again without them
        // (specs/provider-neutral-models.md "Images a model rejects").
        return {
          icon: MARKER_MODEL_ICON,
          label: intl.formatMessage(
            { id: marker.describedCount === undefined ? "chat.imagesOffloaded.notice"
              : marker.describedCount === 0 ? "chat.imagesOffloaded.unread"
              : marker.count > 0 ? "chat.imagesOffloaded.partial" : "chat.imagesOffloaded.described" },
            {
              describedImages: intl.formatMessage({ id: marker.describedCount === 1 ? "chat.imagesOffloaded.one" : "chat.imagesOffloaded.other" }, { count: marker.describedCount ?? 0 }),
              unread: marker.count,
              helper: marker.visionModel ?? "local vision model",
              model: formatProviderModelLabel(
                resolveProviderLabel(marker.provider, modelSelectionView),
                marker.model,
              ),
              images: intl.formatMessage(
                { id: marker.count === 1 ? "chat.imagesOffloaded.one" : "chat.imagesOffloaded.other" },
                { count: marker.count },
              ),
            },
          ),
          running: false,
        };
      }
      case "streamRuleFired": {
        // A stream rule matched and the model step was repeated (specs/stream-rules.md).
        return {
          icon: MARKER_STREAM_RULE_ICON,
          label: intl.formatMessage(
            { id: "chat.streamRule.fired" },
            {
              rule: marker.ruleName,
              attempt: String(marker.attempt),
              max: String(marker.maxRetries),
            },
          ),
          running: false,
        };
      }
      case "memoryChanged": {
        // A memory tool changed the project memory (specs/agent-memory.md); the summary is written
        // by the runtime in English. Undo restores the files unless they changed since.
        const onUndo = context.onUndoMemoryChange;
        return {
          icon: MARKER_ARCHIVE_ICON,
          label: (
            <>
              <span>{marker.summary}</span>
              {marker.undone ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>{intl.formatMessage({ id: "chat.memoryChange.undone" })}</span>
                </>
              ) : onUndo ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <button
                    type="button"
                    className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
                    data-testid={`memory-change-undo-${marker.changeId}`}
                    onClick={() => onUndo(marker.changeId)}
                  >
                    {intl.formatMessage({ id: "chat.memoryChange.undo" })}
                  </button>
                </>
              ) : null}
            </>
          ),
          running: false,
        };
      }
      case "outputLimit": {
        // The reply stopped at the model's maximum output tokens (specs/output-limit-continue.md).
        const onContinue = context.onContinueAfterOutputLimit;
        return {
          icon: MARKER_MODEL_ICON,
          label: (
            <>
              <span>{intl.formatMessage({ id: "chat.outputLimit.notice" })}</span>
              {onContinue ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <button
                    type="button"
                    className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
                    data-testid="output-limit-continue"
                    onClick={onContinue}
                  >
                    {intl.formatMessage({ id: "chat.outputLimit.continue" })}
                  </button>
                </>
              ) : null}
            </>
          ),
          running: false,
        };
      }
      case "taskBudgetStopped": {
        // The task's budget across every AI and child stopped new work (row 3231); the notice is visible without expanding anything.
        const onOpenBudget = context.onOpenTaskBudget;
        const amount = (value: number) => (marker.kind === "cost" ? `$${value.toFixed(2)}` : marker.kind === "time" ? `${value}s` : String(value));
        return {
          icon: MARKER_MODEL_ICON,
          label: (
            <>
              <span data-testid="task-budget-stopped-notice">
                {intl.formatMessage(
                  { id: "chat.taskBudget.stopped" },
                  { kind: intl.formatMessage({ id: `chat.taskBudget.kind.${marker.kind}` }), used: amount(marker.used), limit: amount(marker.limit) },
                )}
              </span>
              {onOpenBudget ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <button
                    type="button"
                    className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
                    data-testid="task-budget-open"
                    onClick={onOpenBudget}
                  >
                    {intl.formatMessage({ id: "chat.taskBudget.open" })}
                  </button>
                </>
              ) : null}
            </>
          ),
          running: false,
        };
      }
      case "memoryRecalled": {
        // Memories recalled into this turn automatically (specs/memory-auto-recall.md); the
        // summary is written by the runtime in English. The suffix says why they were chosen;
        // with mixed reasons the summary names each memory's reason instead.
        const reasonId = memoryRecallReasonMessageId(marker.matchedBy);
        return {
          icon: MARKER_ARCHIVE_ICON,
          label: (
            <>
              <span>{marker.summary}</span>
              {reasonId ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>{intl.formatMessage({ id: reasonId })}</span>
                </>
              ) : null}
            </>
          ),
          running: false,
        };
      }
      case "modelRouted":
      case "modelRefused":
      case "reviewLoop":
        // Model routing and review loops (specs/model-routing-and-review-loops.md).
        return {
          icon: marker.type === "reviewLoop" ? MARKER_GOAL_ICON : MARKER_MODEL_ICON,
          label: taskRoutingMarkerLabel(marker, {
            intl,
            modelLabel: (provider, model) =>
              formatProviderModelLabel(resolveProviderLabel(provider, modelSelectionView), model),
            modelSelectionView,
            ...(context.onRetryWithModel ? { onRetryWithModel: context.onRetryWithModel } : {}),
            explainSafetyBlock: true,
            ...(context.refusedRequestText ? { refusedRequest: context.refusedRequestText } : {}),
            ...(context.onSendSaferFollowUp ? { onSendSaferFollowUp: context.onSendSaferFollowUp } : {}),
          }),
          running: false,
        };
      case "contextReloaded":
        // `/reload`'s local reply (specs/reload-command.md), written by the runtime in English.
        return { icon: MARKER_MODEL_ICON, label: marker.summary, running: false };
      case "workingFolder":
        // `/cd` and `/pwd` (specs/core-slash-commands.md), written by the runtime in English.
        return { icon: MARKER_MODEL_ICON, label: marker.summary, running: false };
      case "decision":
        // `/decide` (specs/typed-decisions.md), written by the runtime in English.
        return { icon: MARKER_MODEL_ICON, label: marker.summary, running: false };
      case "unattendedFullAccess":
        // An unattended turn in Full access ran in Ask before changes (specs/dec-2026-audit-council-upgrades.md).
        return { icon: MARKER_MODEL_ICON, label: marker.summary, running: false };
      case "goalVerify": {
        const running = marker.outcome === "running";
        // pass→to complete; notSatisfied/failed→Not completed (in the old version) failed_closed The processing is “unfinished”.
        const statusId =
          marker.outcome === "running"
            ? "chat.goalVerification.checking"
            : marker.outcome === "pass"
              ? "chat.goalVerification.complete"
              : "chat.goalVerification.incomplete";
        return {
          icon: MARKER_GOAL_ICON,
          running,
          // innerText As if “the 1 Next iteration · Target examination, matching goal-timeline Waiting for life e2e to confirm.
          label: (
            <>
              <span>
                {intl.formatMessage(
                  { id: "chat.summaryPanel.goalIterationValue" },
                  { count: String(marker.iteration) },
                )}
              </span>
              <span aria-hidden="true"> · </span>
              {intl.formatMessage({ id: statusId })}
            </>
          ),
        };
      }
      default:
        return null;
    }
  }, [intl, isOfficeMode, marker, modelSelectionView, context.onUndoMemoryChange, context.onRetryWithModel, context.refusedRequestText, context.onSendSaferFollowUp, context.onContinueAfterOutputLimit, context.onOpenTaskBudget, hasSummary, summaryOpen]);

  // fork Jump Session ( Tier 1): only forkNotice The hosts provide onNavigateToRow Time is time,
  // Cut to marker.parentSessionId (rowId reservation Tier 2 Currently rolled, current 0 and occupation).
  const onNavigate = context.onNavigateToRow;
  const handleClick = useMemo(() => {
    if (hasSummary) return () => setSummaryOpen((open) => !open);
    if (marker.type !== "forkNotice" || !onNavigate) {
      return undefined;
    }
    return () => onNavigate(marker.parentSessionId, marker.parentRowId);
  }, [marker, onNavigate, hasSummary]);

  if (!view) {
    return null;
  }
  if (marker.type === "compact" && marker.strategy === "clear" && marker.status === "success") {
    return (
      <div
        role="separator"
        aria-label="Context cleared — fresh session"
        data-row-id={row.rowId}
        data-row-kind="timelineMarker"
        data-testid="v4-context-clear-divider"
        className="my-3 flex items-center gap-3 px-1 text-ui-xs text-foreground-subtle"
      >
        <div className="h-px flex-1 bg-border" />
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-0.5 font-medium text-foreground-subtle">
          {view.icon}
          <span>Context cleared — fresh session</span>
        </span>
        <div className="h-px flex-1 bg-border" />
      </div>
    );
  }
  return (
    <>
    <MarkerDividerRow
      rowId={row.rowId}
      markerType={marker.type}
      markerStatus={
        marker.type === "compact"
          ? marker.status
          : marker.type === "goalVerify"
            ? marker.outcome
            : marker.type === "forkNotice"
              ? "created"
              : "applied"
      }
      markerOrigin={marker.type === "compact" ? marker.origin : undefined}
      markerSourceCommandId={row.sourceCommandId}
      icon={view.icon}
      label={view.label}
      running={view.running}
      onClick={handleClick}
      {...(hasSummary ? { expanded: summaryOpen } : {})}
    />
    {hasSummary && summaryOpen && marker.type === "compact" && marker.summaryText ? (
      <CompactSummaryPanel rowId={row.rowId} text={marker.summaryText} />
    ) : null}
    </>
  );
});

const ToolCallRowView = memo(function ToolCallRowView({
  row,
  context,
}: {
  row: ToolCallRow;
  context: ConversationRowRenderContext;
}) {
  // toolCall Go back ToolCallBlocks (execute/read/edit/... renderer by
  // tool identity The adjustment memo by row citation of: row.delta/upserted New objects are rebuilt.
  const toolCallNode = useMemo(() => toolCallRowToLegacyNode(row), [row]);
  // Addresses in web results may be previewed (specs/link-previews.md).
  if (row.status === "success") noteToolResultProvenance(context.sessionId ?? undefined, row.toolName, row.output);
  // Workflow run detail entrance: run identity goes through the
  // workflowRuns projection (schema by toolCallId: "the tool card → the
  // link key on the detail page"), not read from the tool output — v4 tool
  // output has only one word left.
  // The summary of the life determines the form of the card at the same time: run It’s just a card, not a card to open.
  const workflowRun =
    context.workflowRunByToolCallId?.get(row.toolCallId) ??
    // ResumeWorkflowRun is connected by runId: display carries the runId
    // (≡ backgroundTaskId), and the projected run.toolCallId follows the
    // original CreateWorkflow through resume — resume's toolCallId is
    // forever not found after the fate; onOpenWorkflowRun shrinks the same
    // path, tab identity keyed by runId.
    (row.display?.kind === "resume_workflow_run"
      ? context.workflowRunByRunId?.get(row.display.runId)
      : undefined);
  // Reason: The tool card that has been launched and the round-out summary repeats the same real-time progress; the top is changed to the ordinary summary entrance.
  // AnswerCard calls show the card they carry (specs/intelligent-answers.md, "Constrained card generation").
  if (isAnswerCardRow(row, context)) {
    return <RowShell rowId={row.rowId} className="py-0"><AnswerCardToolRow row={row} context={context} /></RowShell>;
  }
  // PreviewMockup shows the before/after card (specs/mockup-preview.md).
  if (isMockupPreviewRow(row, context)) {
    return <RowShell rowId={row.rowId} className="py-0"><MockupPreviewToolRow row={row} context={context} /></RowShell>;
  }
  // Inline visual replies render cleanly above the assistant's reply (specs/visual-replies.md, WS-1C).
  if (isVisualReplyToolRow(row, context)) {
    return <RowShell rowId={row.rowId} className="py-0"><VisualReplyToolRow row={row} context={context} /></RowShell>;
  }
  // Skill calls show a collapsed skill card, never the skill body (specs/change-review.md, row 2183).
  if (isSkillToolRow(row)) {
    return <RowShell rowId={row.rowId} className="py-0"><SkillToolRow row={row} context={context} /></RowShell>;
  }
  // External-agent child rows render read-only child views even when displayed outside grouped work items (specs/external-agents.md, row 3103).
  if (isExternalChildToolRow(row)) {
    return <RowShell rowId={row.rowId} className="py-0"><ExternalChildListCard rows={[row]} /></RowShell>;
  }
  if (row.toolName === "AskUserQuestionAsync") {
    return <RowShell rowId={row.rowId} className="py-0"><AsyncQuestionCard row={row} actions={context.asyncQuestionActions} identity={`${context.workspaceIdentity?.trim() || context.workspacePath}:${context.workspaceRemoteSessionId ?? ""}:${context.sessionId ?? ""}:${context.logEpoch ?? ""}`} /></RowShell>;
  }
  // Replacement of successful linked start lines, compilation of diagnoses and Resume Other tools are still rendering.
  if (
    workflowRun &&
    context.workflowRunByToolCallId?.has(row.toolCallId) &&
    row.status !== "error"
  ) {
    const workflowName = readWorkflowName(row.input);
    const sessionId = context.sessionId;
    return (
      <RowShell rowId={row.rowId} className="py-0">
        <WorkflowToolSummary
          toolCallId={row.toolCallId}
          summary={workflowRun}
          amend={isAmendWorkflowToolCall(row)}
          onOpen={
            context.onOpenWorkflowRun && sessionId
              ? () =>
                  context.onOpenWorkflowRun?.({
                    parentSessionId: sessionId,
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                    ...(workflowName === undefined ? {} : { workflowName }),
                  })
              : undefined
          }
        />
      </RowShell>
    );
  }
  // The tool is to remove the vertical inside distance (no matching the old version) per-tool padding); Distance between continuous tools
  // ConversationAssistantWorkItems of gap-4 The container is unified.
  return (
    <RowShell rowId={row.rowId} className="py-0">
      <div data-conversation-selectable="true">
        <ToolCallBlock
          toolCallNode={toolCallNode}
          workspacePath={context.workspacePath}
          recordingScope={toolRecordingScope(context)}
          workspaceIsLocal={!context.workspaceIdentity?.trim() && !context.workspaceRemoteSessionId?.trim()}
          theme={context.theme}
          codePreviewSettings={context.codePreviewSettings}
          showTodoToolCalls={context.messageStreamShowTodos === true}
          onOpenCodeViewer={context.onOpenCodeViewer}
          onOpenFileLink={context.onOpenFileLink}
          onOpenBrowserUrl={context.onOpenBrowserUrl}
          onOpenAutomationsMain={context.onOpenAutomationsMain}
          onOpenInBackgroundTasks={context.onOpenBackgroundTasks}
          onOpenPlanDetail={
            context.onOpenPlanDetail && context.sessionId
              ? (request) =>
                  context.onOpenPlanDetail?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                  })
              : undefined
          }
          onOpenWorkflowRun={
            context.onOpenWorkflowRun && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowRun?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                    // The key to open the request is the start line
                    // (CreateWorkflow) id, not a middle-point id — when a resume
                    // line opens, it differs. See the detail causalityGraph /
                    // script.
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                  })
              : undefined
          }
          onOpenWorkflowActor={
            context.onOpenWorkflowActor && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowActor?.({ ...request, parentSessionId: context.sessionId! })
              : undefined
          }
          // Screenshots of pill → The script transcript: Connected with onOpenWorkflowRun (Started by id + runId).
          onOpenWorkflowWorkspace={
            context.onOpenWorkflowWorkspace && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowWorkspace?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                  })
              : undefined
          }
          onResumeWorkflowRun={
            context.onResumeWorkflowRun && workflowRun?.resumable
              ? (request) => context.onResumeWorkflowRun?.(workflowRun.runId, request.workflowName)
              : undefined
          }
          // The product pill → Products tab: With the notification chips The same open route (without the version number, open the latest version).
          onOpenWorkflowArtifact={
            context.onOpenWorkflowArtifact && context.sessionId && workflowRun
              ? (artifactId) => {
                  // The live-projected product summary with the latest version `contentType`(The host is given html Products are opened directly
                  // browsers tab); `sourcePath` The report was not deliberately taken, while the host was absent, he checked himself journal.
                  const artifact = workflowRun.run?.artifacts?.find(
                    (candidate) => candidate.id === artifactId,
                  );
                  context.onOpenWorkflowArtifact?.({
                    parentSessionId: context.sessionId!,
                    runId: workflowRun.runId,
                    artifactId,
                    ...(artifact?.title === undefined ? {} : { title: artifact.title }),
                    ...(artifact?.contentType === undefined
                      ? {}
                      : { contentType: artifact.contentType }),
                  });
                }
              : undefined
          }
          workflowRun={workflowRun}
          workflowDraft={context.workflowDraftByToolCallId?.get(row.toolCallId)}
        />
        {row.reviewerApproval ? (
          <ReviewerApprovalNote
            approval={{ risk: row.reviewerApproval.risk, reason: row.reviewerApproval.reason }}
            onPause={
              context.onPauseApprovalReviewer && row.reviewerApproval.interactionId
                ? () => context.onPauseApprovalReviewer!(row.reviewerApproval!.interactionId!)
                : undefined
            }
          />
        ) : null}
        {row.reviewerDenial ? (
          <ReviewerDenialNote
            denial={row.reviewerDenial}
            onPause={
              context.onPauseApprovalReviewer && row.reviewerDenial.interactionId
                ? () => context.onPauseApprovalReviewer!(row.reviewerDenial!.interactionId!)
                : undefined
            }
          />
        ) : null}
        {row.userDenied ? <DeniedActionRetryAction row={row} onRetry={context.onRetryDeniedToolCall} /> : null}
        {row.status === "error" || row.error ? (() => {
          const mcpPrompt = detectRowMcpSignInPrompt(row);
          return mcpPrompt ? <McpSignInAction prompt={mcpPrompt} /> : null;
        })() : null}
        {/* Inline approvals and questions for this call render here (specs/tool-approvals.md). */}
        <div data-approval-anchor={row.toolCallId} className="empty:hidden" />
      </div>
    </RowShell>
  );
});

const SubagentRowView = memo(function SubagentRowView({ row }: { row: SubagentRow }) {
  // subagent It is already and Agent/Task The tool line with rendering; the naked line only retains an unusual summary,
  // Avoid re-generating a ”sub-session” card or a second set of the sub-session entrance.
  const summary = (
    <>
      {row.subagentType} · {row.status}
      {row.summaryText ? ` — ${row.summaryText}` : ""}
    </>
  );
  return (
    <RowShell rowId={row.rowId}>
      <div className="text-ui-sm text-[var(--color-foreground-subtle)]">{summary}</div>
    </RowShell>
  );
});

/**
 * v4 row rendering to distribute. memo: The virtual list is rendered gradually, only when the father project changes props The real change is rendering
 * (The condition is onFork/onRetry/onEdit Reference to Stability + context Stability, see SessionPane of
 * useCallback/useMemo).
 */
function ConversationRowViewImpl({
  row,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  onEdit,
  editWorkspaceRewindAvailability,
  hideAssistantActions,
  deferAssistantActions,
  assistantCopyText,
  assistantPreviewCards,
  assistantPreviewCardsAutoOpenKey,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  reasoningContentVariant,
  userInputStatus,
}: ConversationRowViewProps) {
  switch (row.kind) {
    case "userInput":
      return (
        <UserInputRowView
          row={row}
          context={context}
          onEdit={onEdit}
          editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
          status={userInputStatus}
        />
      );
    case "assistantText":
      return (
        <AssistantTextRowView
          row={row}
          context={context}
          onFork={onFork}
          onRetry={onRetry}
          onFeedbackChange={onFeedbackChange}
          hideActions={hideAssistantActions}
          deferActions={deferAssistantActions}
          copyText={assistantCopyText}
          previewCards={assistantPreviewCards}
          previewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          codeCommentCards={assistantCodeCommentCards}
          codeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      );
    case "reasoning":
      // Closing the “Show Thinking Process” only hides every round of followings reasoning; The first article reasoning
      // It is the smallest need to think of the advice, it must be turn The whole order rowId to be retained.
      return isConversationReasoningRowVisible(row.rowId, context) ? (
        <ReasoningRowView
          row={row}
          contentVariant={reasoningContentVariant}
          onStopThinking={context.onStopThinking}
          display={context.reasoningDisplay}
          showSummaryNote={
            context.reasoningSummaryNote === true &&
            row.format === "summary" &&
            context.messageStreamFirstReasoningRowId === row.rowId
          }
        />
      ) : null;
    case "turnHeader":
      return <TurnHeaderRowView row={row} />;
    case "timelineMarker":
      return row.marker.type === "videoAnalysis" ? <VideoAnalysisRow row={row} context={context} /> : <TimelineMarkerRowView row={row} context={context} />;
    case "toolCall":
      // only when ToolCallBlock Returning inside null will be empty RowShell and the excess distance;
      // Cut in the line distribution according to the same tool identity rule, no one is produced when the setting is closed Todo DOM.
      if (
        context.messageStreamShowTodos !== true &&
        resolveToolCallIdentity({ toolName: row.toolName, kind: row.toolName }).family === "todo"
      ) {
        return null;
      }
      return <ToolCallRowView row={row} context={context} />;
    case "subagent":
      return <SubagentRowView row={row} />;
    case "artifact":
      return <ArtifactRowView row={row} />;
    default:
      return null;
  }
}

export const ConversationRowView = memo(ConversationRowViewImpl);
