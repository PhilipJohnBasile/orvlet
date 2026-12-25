import { toolRecordingScope } from "@/terminal/toolRecordingScope.js";
import { TurnCompletionTimestamp } from "./MessageTimestamp.js";
import { TurnFailureNotice } from "./TurnFailureNotice.js";
import { TurnBrief } from "./TurnBrief.js";
/* eslint-disable max-lines -- the turn group must keep the normal assistant response in strict sequence with the background result; splitting it would duplicate the actions/preview/tail logic. */
import type { ConversationRetryHandler } from "@/v4/regenerateTurn.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { Fragment, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  hasIntermediateAssistantText,
  historyAssistantTextRows,
  selectFlowItemsForAnswerMode,
  type CollapsedAnswerMode,
} from "@/v4/conversationTurnFlowItems.js";
import { useRememberedDisclosure } from "@/v4/rememberedDisclosure.js";
import { useConversationFindDisclosure } from "@/v4/useConversationFindDisclosure.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import { ChevronRightIcon, ClockIcon } from "lucide-react";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import {
  TID_CHAT_ASSISTANT_HISTORY_CONTENT,
  TID_CHAT_ASSISTANT_HISTORY_TRIGGER,
  TID_CHAT_BACKGROUND_RESULT_TITLE,
  TID_CHAT_LOADING,
  TID_V4_ROW,
  testId,
  type OrvletApiRetryStatus,
} from "@orvlet/shared";
import type {
  ApiRetryState,
  AttachmentRef,
  CommandAck,
  ConversationRowTarget,
  WorkflowNotificationMeta,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ChatLoading } from "@/components/ai-elements/chat-loading.js";
import { ConversationModelWaitStatus } from "@/v4/ConversationModelWaitStatus.js";
import { ChatApiRetryStatus } from "@/chat-input-toolbar/display.js";
import { cn } from "@/components/lib/utils.js";
import { MessageActions } from "@/components/ai-elements/message.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import {
  CronCreateAutomationCard,
  isCronAutomationCardToolCall,
  readCronCreateAutomationSummary,
  type CronCreateAutomationSummary,
} from "@/ToolCallBlocks/renderers/cron-create.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCard } from "@/lib/assistantPreviewCards.js";
import { useAssistantCodeCommentFeatureEnabled } from "@/AssistantCodeCommentFeatureProvider.js";
import {
  buildAssistantCodeCommentCards,
  projectAssistantCodeComments,
  type AssistantCodeCommentCard,
} from "@/lib/assistantCodeComment.js";
import { useAssistantPreviewCardsForAssistantTextRow } from "@/v4/useAssistantPreviewCardsForRow.js";
import { shouldShowTurnChatLoading } from "@/v4/chatLoadingVisibility.js";
import {
  buildAssistantWorkRenderItems,
  ENABLE_CHANGES_TOOL_CALL_GROUPING,
  ENABLE_CUA_TOOL_CALL_GROUPING,
  ENABLE_EXPLORE_TOOL_CALL_GROUPING,
  ENABLE_TERMINAL_TOOL_CALL_GROUPING,
  type ConversationAssistantWorkRenderItem,
} from "@/v4/conversationAssistantWorkItems.js";
import type { ConversationCuaGroupEvent } from "@/v4/conversationCuaGroups.js";
import { ConversationAgentToolCallRow } from "@/v4/ConversationAgentToolCallRow.js";
import { ExternalChildListCard } from "@/v4/ExternalChildListCard.js";
import { ConversationFileSummaryPanel } from "@/v4/ConversationFileSummaryPanel.js";
import { WorkflowNotificationToolRow } from "@/v4/WorkflowNotificationToolRow.js";
import { ConversationWorkflowDigests } from "@/v4/ConversationWorkflowDigests.js";
import { ConversationWorkflowCompletion } from "@/v4/ConversationWorkflowCompletion.js";
import { resolveWorkflowTurnDigests } from "@/v4/workflowTurnDigests.js";
import { resolveWorkflowTurnCompletion } from "@/v4/workflowTurnCompletion.js";
import { ConversationAssistantTextActions } from "@/v4/ConversationRowView.js";
import { TurnAiLabel } from "@/v4/TurnAiLabel.js";
import { TurnPrivacyShield } from "@/v4/TurnPrivacyShield.js";
import { ConversationTurnSources } from "@/v4/ConversationTurnSources.js";
import { ConversationTurnPastTasks } from "@/v4/ConversationTurnPastTasks.js";
import { readAssistantFeedback } from "@/v4/ConversationRowView.js";
import type {
  AssistantFeedbackHandler,
  EditWorkspaceRewindAvailability,
  EditUserQueryOptions,
} from "@/v4/ConversationRowView.js";
import {
  isConversationReasoningRowVisible,
  type ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import type {
  AssistantWorkRow,
  ConversationTurnFlowItem,
  ConversationTurnRenderUnit,
  ConversationTurnWorkSegment,
} from "@/v4/conversationTurnRenderUnits.js";
import { formatConversationWorkDuration } from "@/v4/conversationWorkDuration.js";
import { ConversationTurnRow, resolveAssistantCopyText } from "@/v4/ConversationTurnRow.js";
import { ConversationHookDetailsAction } from "@/v4/ConversationHookDetailsAction.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";
import { SuggestedTaskChips } from "@/v4/SuggestedTaskChips.js";
import { TurnFollowUpSuggestionsBar } from "@/v4/TurnFollowUpSuggestionsBar.js";
import { TurnBranchStepper } from "@/v4/TurnBranchStepper.js";
import { TaskWalkthroughCard } from "@/walkthrough/TaskWalkthroughCard.js";
import { CitationCheckCard } from "@/citation-check/CitationCheckCard.js";
import {
  resolveEditWorkspaceRewindAvailability,
  type ConversationLaterTurns,
} from "@/v4/editScope.js";
import {
  ToolLayoutDefaultOpenContext,
  WorkHistoryDefaultOpenContext,
} from "@/ToolCallBlocks/toolLayoutDefaultOpen.js";

interface ConversationTurnGroupProps {
  unit: ConversationTurnRenderUnit;
  /** Only the live turn is injected via Timeline; historical turns never carry a retry action. */
  apiRetry?: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onFeedbackChange?: AssistantFeedbackHandler;
  onTeachDotFeedback?: (text: string) => Promise<void>;
  dotProfileId?: string;
  onEdit?: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
    options?: EditUserQueryOptions,
  ) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;
  /** What an edit of this turn's prompt would also remove (specs/conversation-actions.md). */
  laterTurns?: ConversationLaterTurns;
}

export type { ConversationLaterTurns } from "@/v4/editScope.js";

interface CronAutomationTurnCard {
  rowId: number;
  toolCallId: string;
  automation: CronCreateAutomationSummary;
}

const MIN_VISIBLE_API_RETRY_ATTEMPT = 3;

function toRetryStatus(apiRetry: ApiRetryState): OrvletApiRetryStatus {
  const attempt = Math.max(1, Math.floor(apiRetry.attempt));
  // In v4 maxAttempts includes the first request, while the display shows the retry count; showing it directly would
  // The default 10 retries are displayed as 1/11.
  const maxRetries = Math.max(Math.floor(apiRetry.maxAttempts) - 1, attempt);
  return {
    kind: "api_retry",
    attempt,
    maxRetries,
    retryDelayMs: 0,
    errorStatus: null,
    error: apiRetry.reasonCode,
  };
}

function TurnChatLoadingSlot({
  apiRetry,
  eligible,
  modelWaitStartedAt,
  modelWaitProcessed,
  modelWaitTotal,
}: {
  apiRetry: ApiRetryState | null;
  eligible: boolean;
  /** Set while the turn's model request has not streamed its first token. */
  modelWaitStartedAt?: number;
  /** Prompt progress of that request, when the server reports it. */
  modelWaitProcessed?: number;
  modelWaitTotal?: number;
}) {
  const { intl, locale } = useOrvletIntl();
  const retryStatus = useMemo(() => (apiRetry ? toRetryStatus(apiRetry) : null), [apiRetry]);
  // The first two retries cost the user the same as one normal charge; apiRetry runs, but only in
  // After the third re-examination starts, the number must be displayed retry/loading The branch is shrinking before, otherwise it will remain empty slot,
  // Not to return ChatLoading.
  const visibleRetryStatus =
    retryStatus && retryStatus.attempt >= MIN_VISIBLE_API_RETRY_ATTEMPT ? retryStatus : null;
  if (!visibleRetryStatus && !eligible) return null;
  return (
    <div data-orvlet-chat-loading-slot="true" className="min-h-5">
      {visibleRetryStatus ? (
        <ChatApiRetryStatus apiRetry={visibleRetryStatus} intl={intl} locale={locale} />
      ) : modelWaitStartedAt !== undefined ? (
        <ConversationModelWaitStatus
          data-testid={TID_CHAT_LOADING}
          startedAt={modelWaitStartedAt}
          {...(modelWaitProcessed !== undefined && modelWaitTotal !== undefined
            ? { progress: { processed: modelWaitProcessed, total: modelWaitTotal } }
            : {})}
        />
      ) : (
        // running is ChatLoading The authority fact; additional silence will allow projection
        // Updates repeatedly restart visibility and make UI Late than real.
        <ChatLoading loading data-testid={TID_CHAT_LOADING} size="sm" />
      )}
    </div>
  );
}

function ConversationExploreGroupRow({
  item,
  context,
}: {
  item: Extract<ConversationAssistantWorkRenderItem, { kind: "exploreGroup" }>;
  context: ConversationRowRenderContext;
}) {
  // explore The group is already there turn within the unified edge of the container, add separately px-4
  // It will allow the same set of tools to call some intrusion, some not intrusion.
  return (
    <div
      data-row-id={item.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.rowId))}
    >
      <ToolCallBlock
        toolCallNode={item.node}
        workspacePath={context.workspacePath}
          recordingScope={toolRecordingScope(context)}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        showTodoToolCalls={context.messageStreamShowTodos === true}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
      />
    </div>
  );
}

function ConversationToolGroupRow({
  item,
  context,
}: {
  item: Extract<
    ConversationAssistantWorkRenderItem,
    { kind: "cuaGroup" | "executeGroup" | "changesGroup" | "orchestrationGroup" }
  >;
  context: ConversationRowRenderContext;
}) {
  const renderAssistantMessage = useCallback(
    (event: Extract<ConversationCuaGroupEvent, { kind: "assistantMessage" }>) => (
      <ConversationTurnRow
        row={event.row}
        context={context}
        hideAssistantActions
        assistantCodeCommentProjectionEnabled={false}
      />
    ),
    [context],
  );
  const renderReasoning = useCallback(
    (event: Extract<ConversationCuaGroupEvent, { kind: "reasoning" }>) => (
      <ConversationTurnRow row={event.row} context={context} reasoningContentVariant="nested" />
    ),
    [context],
  );
  const visibleCuaEvents = useMemo(
    () =>
      item.kind === "cuaGroup"
        ? item.events.filter(
            (event) =>
              event.kind !== "reasoning" ||
              isConversationReasoningRowVisible(event.row.rowId, context),
          )
        : undefined,
    [context, item],
  );
  return (
    <div
      data-row-id={item.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.rowId))}
    >
      <ToolCallBlock
        toolCallNode={item.node}
        workspacePath={context.workspacePath}
          recordingScope={toolRecordingScope(context)}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        showTodoToolCalls={context.messageStreamShowTodos === true}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
        // history/background Compatible routes only transmitted the virtual father nodes, which have been grouped to project consumption
        // Assistant message / reasoning not delivered renderer, It will be lost permanently after the start.
        cuaGroupEvents={visibleCuaEvents}
        renderCuaAssistantMessage={item.kind === "cuaGroup" ? renderAssistantMessage : undefined}
        renderCuaReasoning={item.kind === "cuaGroup" ? renderReasoning : undefined}
      />
    </div>
  );
}

function ConversationCuaGroupRow({
  item,
  context,
}: {
  item: Extract<ConversationTurnFlowItem, { kind: "cuaGroup" }>;
  context: ConversationRowRenderContext;
}) {
  const renderAssistantMessage = useCallback(
    (event: Extract<(typeof item.events)[number], { kind: "assistantMessage" }>) => (
      <ConversationTurnRow
        row={event.row}
        context={context}
        hideAssistantActions
        assistantCodeCommentProjectionEnabled={false}
      />
    ),
    [context],
  );
  const renderReasoning = useCallback(
    (event: Extract<(typeof item.events)[number], { kind: "reasoning" }>) => (
      <ConversationTurnRow row={event.row} context={context} reasoningContentVariant="nested" />
    ),
    [context],
  );
  const visibleCuaEvents = useMemo(
    () =>
      item.events.filter(
        (event) =>
          event.kind !== "reasoning" || isConversationReasoningRowVisible(event.row.rowId, context),
      ),
    [context, item.events],
  );
  return (
    <div
      data-row-id={item.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.rowId))}
    >
      <ToolCallBlock
        toolCallNode={item.node}
        workspacePath={context.workspacePath}
          recordingScope={toolRecordingScope(context)}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        showTodoToolCalls={context.messageStreamShowTodos === true}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
        cuaGroupEvents={visibleCuaEvents}
        renderCuaAssistantMessage={renderAssistantMessage}
        renderCuaReasoning={renderReasoning}
      />
    </div>
  );
}

function ConversationAssistantWorkItems({
  rows,
  context,
  stageTailIsRunning = false,
  assistantCodeCommentProjectionEnabled = false,
  historyContainer,
}: {
  rows: readonly AssistantWorkRow[];
  context: ConversationRowRenderContext;
  stageTailIsRunning?: boolean;
  /** running turn The text may be temporarily history renderer, The original text of the specialization agreement must still be hidden. */
  assistantCodeCommentProjectionEnabled?: boolean;
  historyContainer?: {
    chunkKey: string;
    open: boolean;
  };
}) {
  const showReasoning = context.messageStreamShowReasoning === true;
  const firstReasoningRowId = context.messageStreamFirstReasoningRowId;
  const items = useMemo(
    () =>
      buildAssistantWorkRenderItems(
        rows,
        {
          messageStreamShowReasoning: showReasoning,
          ...(firstReasoningRowId !== undefined
            ? { messageStreamFirstReasoningRowId: firstReasoningRowId }
            : {}),
          ...(context.reasoningDisplay ? { reasoningDisplay: context.reasoningDisplay } : {}),
        },
        {
          stageTailIsRunning,
          enableCuaGrouping: ENABLE_CUA_TOOL_CALL_GROUPING,
          enableExploreGrouping:
            context.toolGroupingExploreEnabled ?? ENABLE_EXPLORE_TOOL_CALL_GROUPING,
          enableTerminalGrouping:
            context.toolGroupingTerminalEnabled ?? ENABLE_TERMINAL_TOOL_CALL_GROUPING,
          enableChangesGrouping:
            context.toolGroupingChangesEnabled ?? ENABLE_CHANGES_TOOL_CALL_GROUPING,
        },
      ),
    [
      context.reasoningDisplay,
      context.toolGroupingChangesEnabled,
      context.toolGroupingExploreEnabled,
      context.toolGroupingTerminalEnabled,
      stageTailIsRunning,
      firstReasoningRowId,
      rows,
      showReasoning,
    ],
  );

  // Memoize rendered work items so unrelated re-renders (such as toggling history open/closed)
  // reuse the child element tree instead of rebuilding every item and group wrapper.
  const content = useMemo(() => {
    if (items.length === 0) {
      return null;
    }
    return (
      <div className="flex flex-col gap-4" data-conversation-work-items="">
        {items.map((item) =>
          item.kind === "row" ? (
            <ConversationTurnRow
              key={item.key}
              row={item.row}
              context={context}
              hideAssistantActions={item.row.kind === "assistantText"}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          ) : item.kind === "agentToolCall" ? (
            <ConversationAgentToolCallRow key={item.key} item={item} context={context} />
          ) : item.kind === "externalChildList" ? (
            <ExternalChildListCard key={item.key} rows={item.rows} />
          ) : item.kind === "exploreGroup" ? (
            <ConversationExploreGroupRow key={item.key} item={item} context={context} />
          ) : (
            <ConversationToolGroupRow key={item.key} item={item} context={context} />
          ),
        )}
      </div>
    );
  }, [assistantCodeCommentProjectionEnabled, context, items]);

  // Do not mount the history CollapsibleContent shell until there are visible items,
  // avoiding leftover pt-5 padding and empty gap containers when rows are deferred.
  if (content === null) {
    return null;
  }

  if (!historyContainer) {
    return content;
  }

  return (
    <CollapsibleContent
      // One turn can hold several history chunks under one trigger; Radix would give each the
      // same id (duplicate ids) and point aria-controls at it even while it is unmounted.
      id={undefined}
      data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_CONTENT, historyContainer.chunkKey)}
      data-history-open={String(historyContainer.open)}
    >
      <div className="pt-5">{content}</div>
    </CollapsibleContent>
  );
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : null;
}

function readCronDeleteAutomationId(
  row: Extract<AssistantWorkRow, { kind: "toolCall" }>,
): string | undefined {
  for (const candidate of [row.output?.text, row.input, row.inputText]) {
    const record = parseJsonRecord(candidate);
    const id = record?.id;
    if (typeof id === "string" && id.trim()) {
      return id.trim();
    }
  }
  return undefined;
}

function CronAutomationTurnCards({
  cards,
  context,
}: {
  cards: readonly CronAutomationTurnCard[];
  context: ConversationRowRenderContext;
}) {
  if (cards.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {cards.map((card) => (
        <CronCreateAutomationCard
          key={`${card.rowId}:${card.toolCallId}`}
          automation={card.automation}
          onOpenAutomationsMain={context.onOpenAutomationsMain}
        />
      ))}
    </div>
  );
}

function resolveCronAutomationTurnCards(
  rows: readonly AssistantWorkRow[],
): CronAutomationTurnCard[] {
  let cards: CronAutomationTurnCard[] = [];

  for (const row of rows) {
    if (row.kind !== "toolCall" || row.status !== "success") {
      continue;
    }

    const normalizedToolName = row.toolName.toLowerCase().replace(/[^a-z0-9]/gu, "");
    if (normalizedToolName === "crondelete") {
      const deletedAutomationId = readCronDeleteAutomationId(row);
      if (deletedAutomationId) {
        // Only this round of success Create/Update We will ignore the follow-up CronDelete, Caused already
        // The cancelled middle result is still up to a round of successful cards.
        cards = cards.filter((card) => card.automation.automationId !== deletedAutomationId);
      }
      continue;
    }

    const node = toolCallRowToLegacyNode(row);
    if (!isCronAutomationCardToolCall(node.toolCall)) {
      continue;
    }

    const automation = readCronCreateAutomationSummary(node.toolCall);
    if (!automation) {
      continue;
    }

    if (automation.automationId) {
      cards = cards.filter((card) => card.automation.automationId !== automation.automationId);
    }
    cards.push({
      rowId: row.rowId,
      toolCallId: row.toolCallId,
      automation,
    });
  }

  return cards;
}

function AssistantHistoryStatus({
  segment,
  open,
}: {
  segment: ConversationTurnWorkSegment;
  open: boolean;
}) {
  const { intl, locale } = useOrvletIntl();
  const durationLabel = formatConversationWorkDuration(
    segment.workStatus?.durationMs,
    intl,
    locale,
  );
  const label =
    segment.workStatus?.state === "interrupted"
      ? intl.formatMessage({ id: "chat.history.stopped" })
      : segment.workStatus?.state === "running"
        ? intl.formatMessage({ id: "chat.history.workingFor" }, { duration: durationLabel ?? "" })
        : durationLabel
          ? intl.formatMessage({ id: "chat.history.workedFor" }, { duration: durationLabel })
          : intl.formatMessage({ id: "chat.history.worked" });

  return (
    <div className="flex w-full">
      {/* aria-expanded carries the state. No aria-controls: the history chunks mount only while
          open and there can be several (see the history CollapsibleContent). */}
      <CollapsibleTrigger asChild aria-controls={undefined}>
        <button
          type="button"
          data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_TRIGGER, segment.key)}
          data-history-open={String(open)}
          className={cn(quietRowClass, "group/history-message")}
        >
          <ClockIcon aria-hidden className={quietRowIconClass} />
          <span className="truncate">{label}</span>
          {!segment.assistantHistoryDefaultOpen ? (
            <ChevronRightIcon
              aria-hidden
              className={cn(quietRowChevronClass, open ? "rotate-90" : "rotate-0")}
            />
          ) : null}
        </button>
      </CollapsibleTrigger>
    </div>
  );
}

function ConversationWorkSegmentFlow({
  segment,
  context,
  onFork,
  onRetry,
  onEdit,
  editWorkspaceRewindAvailability,
  assistantCopyText,
  assistantPreviewCards,
  assistantPreviewCardsAutoOpenKey,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  canForkLatestAssistant,
  canRetryLatestAssistant,
}: {
  segment: ConversationTurnWorkSegment;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onEdit?: ConversationTurnGroupProps["onEdit"];
  editWorkspaceRewindAvailability: EditWorkspaceRewindAvailability;
  assistantCopyText?: string;
  assistantPreviewCards: AssistantPreviewCard[];
  assistantPreviewCardsAutoOpenKey?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  canForkLatestAssistant: boolean;
  canRetryLatestAssistant: boolean;
}) {
  // Verbose transcript view expands work history too (specs/transcript-views.md).
  const toolCardsOpenByDefault = useContext(ToolLayoutDefaultOpenContext);
  const historyOpenByDefault = useContext(WorkHistoryDefaultOpenContext);
  const expandByDefault = toolCardsOpenByDefault || historyOpenByDefault;
  const annotations = useSessionAnnotations();
  // Remembered across a re-render of the virtualized row (row 1609, rememberedDisclosure.ts).
  const [historyOpen, setHistoryOpen] = useRememberedDisclosure(
    annotations ? `work-history:${annotations.workspaceIdentity ?? annotations.workspacePath}:${annotations.taskId}:${segment.key}` : null,
    segment.assistantHistoryDefaultOpen || expandByDefault,
  );
  const historyDefaultsRef = useRef<string | null>(null);
  useEffect(() => {
    // A change of the default (transcript view) or of the segment resets it; a remount does not.
    const defaults = `${expandByDefault}:${segment.assistantHistoryDefaultOpen}:${segment.key}`;
    if (historyDefaultsRef.current !== null && historyDefaultsRef.current !== defaults) {
      setHistoryOpen(segment.assistantHistoryDefaultOpen || expandByDefault);
    }
    historyDefaultsRef.current = defaults;
  }, [expandByDefault, segment.assistantHistoryDefaultOpen, segment.key, setHistoryOpen]);

  const shouldShowHistoryStatus = segment.workStatus !== undefined;
  let historyChunkIndex = 0;
  const find = useConversationFindDisclosure(({ rowId }) =>
    !segment.assistantHistoryDefaultOpen && !historyOpen &&
    segment.assistantHistoryRows.some((row) => row.rowId === rowId),
  );
  const open = segment.assistantHistoryDefaultOpen || historyOpen || find.revealed;
  // Collapsed turns: standalone intermediate messages are shown by default; ones folded into the work history stay hidden until "Show all messages".
  const standaloneIntermediate = hasIntermediateAssistantText(segment.flowItems);
  const historyIntermediate = historyAssistantTextRows(segment.flowItems);
  const [answerMode, setAnswerMode] = useState<CollapsedAnswerMode>(standaloneIntermediate ? "all" : "final");
  const { intl: toggleIntl } = useOrvletIntl();
  const showAnswerToggle = !open && (standaloneIntermediate || historyIntermediate.length > 0);
  const visibleFlowItems = showAnswerToggle
    ? selectFlowItemsForAnswerMode(segment.flowItems, answerMode)
    : segment.flowItems;
  // Indexes are of what is shown, so the status line and the running tail stay right while only the final answer is selected.
  const firstAssistantFlowItemIndex = visibleFlowItems.findIndex((item) => item.kind !== "userInput");

  // Completed collapsed turns place the quiet "Worked for ..." disclosure under the assistant answer
  // (specs/clean-pro-ui.md Phase 3a) so the answer leads the scan order above secondary inspection rows.
  const deferCollapsedHistoryStatus =
    shouldShowHistoryStatus && !open && segment.workStatus?.state !== "running" && firstAssistantFlowItemIndex >= 0;

  return (
    <Collapsible
      ref={find.ref}
      open={open}
      onOpenChange={segment.assistantHistoryDefaultOpen ? undefined : (next) => {
        find.dismiss();
        setHistoryOpen(next);
      }}
      // The external flex gap Not belonging Radix Measurement content Height, to get 0 Then will
      // display:none Less than the last one 20px. The ordinary brother keeps the original box model with the outside distance history
      // The distance is placed in the animation layer.
      className="history-message flex flex-col [&>*+*:not([data-slot='collapsible-content'])]:mt-3"
    >
      {showAnswerToggle ? (
        <button
          type="button"
          data-testid="chat-collapsed-answer-toggle"
          aria-pressed={answerMode === "final"}
          onClick={() => setAnswerMode((mode) => (mode === "final" ? "all" : "final"))}
          className="self-start rounded-md px-1 text-ui-sm text-foreground-subtle hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {toggleIntl.formatMessage({
            id: answerMode === "final" ? "chat.history.showAllMessages" : "chat.history.showFinalOnly",
          })}
        </button>
      ) : null}
      {showAnswerToggle && answerMode === "all"
        ? historyIntermediate.map((row) => (
            <ConversationTurnRow key={`intermediate:${row.rowId}`} row={row} context={context} hideAssistantActions />
          ))
        : null}
      {visibleFlowItems.map((item, index) => {
        const stageTailIsRunning =
          segment.workStatus?.state === "running" &&
          index === visibleFlowItems.length - 1 &&
          (item.kind === "assistantHistory" || item.kind === "assistantWork");
        const showHistoryStatus =
          shouldShowHistoryStatus && !deferCollapsedHistoryStatus && index === firstAssistantFlowItemIndex;
        const itemKey =
          item.kind === "userInput" || item.kind === "assistantText"
            ? `${item.kind}:${item.row.rowId}`
            : `${item.kind}:${item.rows[0]?.rowId ?? index}`;
        let content: React.ReactNode;

        if (item.kind === "userInput") {
          const userRow = (
            <ConversationTurnRow
              row={item.row}
              context={context}
              onEdit={item.row.actions?.canEdit === true ? onEdit : undefined}
              editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
            />
          );
          content = userRow;
        } else if (item.kind === "cuaGroup") {
          const group = <ConversationCuaGroupRow item={item} context={context} />;
          if (item.flowKind === "assistantHistory") {
            const chunkKey =
              historyChunkIndex === 0 ? segment.key : `${segment.key}:chunk-${historyChunkIndex}`;
            historyChunkIndex += 1;
            content = (
              <CollapsibleContent
                id={undefined}
                data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_CONTENT, chunkKey)}
                data-history-open={String(open)}
              >
                <div className="pt-5">{group}</div>
              </CollapsibleContent>
            );
          } else {
            content = group;
          }
        } else if (item.kind === "assistantHistory") {
          const chunkKey =
            historyChunkIndex === 0 ? segment.key : `${segment.key}:chunk-${historyChunkIndex}`;
          historyChunkIndex += 1;
          content = (
            <ConversationAssistantWorkItems
              rows={item.rows}
              context={context}
              stageTailIsRunning={stageTailIsRunning}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              historyContainer={{ chunkKey, open }}
            />
          );
        } else if (item.kind === "assistantText") {
          content = (
            <ConversationTurnRow
              row={item.row}
              context={context}
              onFork={item.latest && canForkLatestAssistant ? onFork : undefined}
              onRetry={item.latest && canRetryLatestAssistant ? onRetry : undefined}
              hideAssistantActions={!item.latest}
              deferAssistantActions={item.latest}
              assistantCopyText={item.latest ? assistantCopyText : undefined}
              assistantPreviewCards={item.latest ? assistantPreviewCards : undefined}
              assistantPreviewCardsAutoOpenKey={
                item.latest ? assistantPreviewCardsAutoOpenKey : undefined
              }
              assistantCodeCommentCards={item.latest ? assistantCodeCommentCards : undefined}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          );
        } else {
          content = (
            <ConversationAssistantWorkItems
              rows={item.rows}
              context={context}
              stageTailIsRunning={stageTailIsRunning}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          );
        }

        return (
          <Fragment key={itemKey}>
            {showHistoryStatus ? <AssistantHistoryStatus segment={segment} open={open} /> : null}
            {content}
          </Fragment>
        );
      })}
      {(shouldShowHistoryStatus && firstAssistantFlowItemIndex < 0) || deferCollapsedHistoryStatus ? (
        <AssistantHistoryStatus segment={segment} open={open} />
      ) : null}
    </Collapsible>
  );
}

function ConversationTurnFlow({
  unit,
  apiRetry,
  context,
  onFork,
  onRetry,
  onEdit,
  editWorkspaceRewindAvailability,
  assistantCopyText,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  assistantPreviewCardsAutoOpenKey,
}: {
  unit: ConversationTurnRenderUnit;
  apiRetry: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onEdit?: ConversationTurnGroupProps["onEdit"];
  editWorkspaceRewindAvailability: EditWorkspaceRewindAvailability;
  assistantCopyText?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  assistantPreviewCardsAutoOpenKey?: string;
}) {
  // Product meaning: visible original or tool does not mean the main wheel has finished; ChatLoading Follow the last round
  // running Life cycle, but waiting for users to answer/Interacting with permission UI Exclusive progress feedback.
  const showLoading = shouldShowTurnChatLoading({
    blockedByActiveWork: context.chatLoadingBlockedByActiveWork === true,
    blockedByInteraction: context.chatLoadingBlockedByInteraction === true,
    isLastTurn: unit.isLastTurn,
    isRunning: unit.isRunning,
    rows: unit.assistantWorkRows,
  });
  const assistantPreviewCards = useAssistantPreviewCardsForAssistantTextRow({
    row: unit.latestAssistantTextRow,
    assistantTextRows: unit.assistantTextRows,
    latestAssistantTextRow: unit.latestAssistantTextRow,
    workspacePath: context.workspacePath,
    workspaceHomePath: context.workspaceHomePath,
    fileChangesTarget: unit.header?.entityId
      ? { rowId: unit.header.rowId, entityId: unit.header.entityId }
      : null,
    fileChangesState: unit.header?.fileChanges?.state,
    fetchFileChanges: context.fetchFileChanges,
  });

  if (unit.timelineOnly) {
    return (
      <div className="flex flex-col gap-2">
        <ConversationAssistantWorkItems
          rows={unit.assistantWorkRows}
          context={context}
          stageTailIsRunning={unit.isRunning}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
        <TurnChatLoadingSlot
          apiRetry={apiRetry}
          eligible={showLoading}
          modelWaitStartedAt={context.modelWaitStartedAt}
          modelWaitProcessed={context.modelWaitProcessed}
          modelWaitTotal={context.modelWaitTotal}
        />
      </div>
    );
  }

  const projectedWorkSegments = unit.workSegments ?? [];
  const workSegments: ConversationTurnWorkSegment[] =
    projectedWorkSegments.length > 0
      ? projectedWorkSegments.length === 1
        ? [
            {
              ...projectedWorkSegments[0]!,
              // Compatibility continues to be built/covered old render unit The Calling Party; Real guide A lot of people don’t go to this branch.
              assistantHistoryDefaultOpen: unit.assistantHistoryDefaultOpen,
            },
          ]
        : projectedWorkSegments
      : [
          {
            key: unit.key,
            flowItems: unit.flowItems,
            assistantWorkRows: unit.assistantWorkRows,
            assistantHistoryRows: unit.assistantHistoryRows,
            assistantFollowingRows: unit.assistantFollowingRows,
            assistantHistoryDefaultOpen: unit.assistantHistoryDefaultOpen,
            ...(unit.workStatus ? { workStatus: unit.workStatus } : {}),
          },
        ];
  if (
    workSegments.every(
      (segment) => segment.flowItems.length === 0 && segment.workStatus === undefined,
    ) &&
    !showLoading
  ) {
    return null;
  }

  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const canRetryLatestAssistant = latestAssistantTextRow?.actions?.canRetry === true;
  const canForkLatestAssistant = latestAssistantTextRow?.actions?.canFork === true;

  // Even if he has recovered guide of row Not all, and not all history chunk Sharing the same
  // Collapsible. accepted guide Now by CLI workSegments Set up, each component maintain its own overlap state.
  return (
    <div className="flex flex-col gap-3">
      {workSegments.map((segment) => (
        <ConversationWorkSegmentFlow
          key={segment.key}
          segment={segment}
          context={context}
          onFork={onFork}
          onRetry={onRetry}
          onEdit={onEdit}
          editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
          assistantCopyText={assistantCopyText}
          assistantPreviewCards={assistantPreviewCards}
          assistantPreviewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
          canForkLatestAssistant={canForkLatestAssistant}
          canRetryLatestAssistant={canRetryLatestAssistant}
        />
      ))}
      <TurnChatLoadingSlot
        apiRetry={apiRetry}
        eligible={showLoading}
        modelWaitStartedAt={context.modelWaitStartedAt}
        modelWaitProcessed={context.modelWaitProcessed}
        modelWaitTotal={context.modelWaitTotal}
      />
    </div>
  );
}

/**
 * This rendered source white list can support the ”background result head”.
 *
 * It’s still a white list, not a direct trust schema: `originMeta` in userInputRow Up is optional,
 * Transversal version may still appear the fourth value, and the unseen source does not get the appropriate title meaning, returning to the normal assistant
 * A branch is better than a lie to a title.
 *
 * A workflow run's `backgroundSource` is `"workflow"` (CLI side of
 * `background-tasks.ts`, CreateWorkflow's final report, title by
 * `workflowTaskSubject` and creation). It was on the whitelist, so one run
 * after running has **no title, nor degraded into a normal cluster during
 * work assistant paragraphs** — the background result grouping disappears
 * entirely. Titles do not require localization: they are CLI-authoritative,
 * and bash / subagent are also broadcast directly.
 */
const BACKGROUND_RESULT_TITLE_SOURCES: ReadonlySet<string> = new Set([
  "bash",
  "subagent",
  "workflow",
]);

function resolveBackgroundResultTitle(unit: ConversationTurnRenderUnit): string | undefined {
  if (unit.header?.origin !== "backgroundResult") return undefined;
  const originMeta = unit.header.originMeta;
  if (!originMeta?.workId.trim() || !originMeta.title.trim()) return undefined;
  if (!BACKGROUND_RESULT_TITLE_SOURCES.has(originMeta.backgroundSource)) {
    return undefined;
  }
  return originMeta.title.trim();
}

/**
 * The wheel is workflow The notification card ( ToolLayout and the beginning.
 *
 * Used in two places: `ConversationBackgroundResultWork` decides whether
 * to render the notification line or the bare title line; the wheel
 * container decides whether to drop the top `pt-14`. The background result
 * is not a visible user notification card as the first node in the wheel —
 * if the usual row padding is kept, the card is over 56px + the last
 * round's pb-5, a 76px gap the user considers excessive.
 */
function resolveWorkflowNotification(
  unit: ConversationTurnRenderUnit,
): WorkflowNotificationMeta | undefined {
  if (unit.header?.origin !== "backgroundResult") return undefined;
  const originMeta = unit.header.originMeta;
  return originMeta?.backgroundSource === "workflow" ? originMeta.workflowNotification : undefined;
}

function ConversationBackgroundResultWork({
  unit,
  apiRetry,
  context,
  onFork,
  onRetry,
  title,
  assistantCopyText,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  assistantPreviewCardsAutoOpenKey,
}: {
  unit: ConversationTurnRenderUnit;
  apiRetry: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  title: string;
  assistantCopyText?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  assistantPreviewCardsAutoOpenKey?: string;
}) {
  const hasHistory = unit.assistantHistoryRows.length > 0;
  const hasFollowing = unit.assistantFollowingRows.length > 0;
  const showLoading = shouldShowTurnChatLoading({
    blockedByActiveWork: context.chatLoadingBlockedByActiveWork === true,
    blockedByInteraction: context.chatLoadingBlockedByInteraction === true,
    isLastTurn: unit.isLastTurn,
    isRunning: unit.isRunning,
    rows: unit.assistantWorkRows,
  });
  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const assistantPreviewCards = useAssistantPreviewCardsForAssistantTextRow({
    row: latestAssistantTextRow,
    assistantTextRows: unit.assistantTextRows,
    latestAssistantTextRow,
    workspacePath: context.workspacePath,
    workspaceHomePath: context.workspaceHomePath,
    fileChangesTarget: unit.header?.entityId
      ? { rowId: unit.header.rowId, entityId: unit.header.entityId }
      : null,
    fileChangesState: unit.header?.fileChanges?.state,
    fetchFileChanges: context.fetchFileChanges,
  });

  // The background result has been summarized by the independent awakening wheel; re-use normal assistant The working time is overlaped
  // It will show inaccurate sections that take time, and allow a short summary to produce an unreasonable collection state.
  //
  // workflow run of workflow Notification belt structurated load when rendering the notification line of the existing tool card gramatic (replace the naked title line);
  // Lack of load (mass wheels, old transcript, bash/subagent)→ Back to the title line.
  const workflowNotification = resolveWorkflowNotification(unit);
  const workflowRunId = unit.header?.originMeta?.workId;
  // opened run Details: The host injected onOpenWorkflowRun + Connected to toolCallId It is possible; when the cold is not found
  // Open the body without rendering links. toolCallId use the projection path/journal The checklist, and CreateWorkflow The tool card opens the same route.
  const workflowRunSummary =
    workflowNotification && workflowRunId
      ? context.workflowRunByRunId?.get(workflowRunId)
      : undefined;
  const openWorkflowRun =
    workflowNotification &&
    workflowRunId &&
    context.onOpenWorkflowRun &&
    context.sessionId &&
    workflowRunSummary?.toolCallId
      ? () =>
          context.onOpenWorkflowRun?.({
            parentSessionId: context.sessionId!,
            toolCallId: workflowRunSummary.toolCallId!,
            runId: workflowRunId,
            workflowName: title,
          })
      : undefined;
  const workflowPendingQids =
    workflowNotification && workflowRunId
      ? context.workflowRunPendingQuestionsByRunId?.get(workflowRunId)
      : undefined;
  // Artifact chip → open the artifact tab. The `openWorkflowRun` gate is
  // sunset: the artifact tab only needs (parentSessionId, runId,
  // artifactId), **no** toolCallId — it does not paint a causal picture,
  // and cold recovery does not find toolCallId, so the notification line
  // can still open the artifact.
  const openWorkflowArtifact =
    workflowNotification && workflowRunId && context.onOpenWorkflowArtifact && context.sessionId
      ? (artifactId: string) => {
          // The one of Holly `contentType`(The final notification only has a product list): The host is determined by it html Products
          // Open the browser directly tab or opening the product tab, Take it here and take it here.The load is intentionally not brought `sourcePath`
          // (The host is absent when the host is in absence journal to add.
          const contentType =
            workflowNotification.kind === "terminal"
              ? workflowNotification.artifacts?.find((candidate) => candidate.id === artifactId)
                  ?.contentType
              : undefined;
          context.onOpenWorkflowArtifact?.({
            parentSessionId: context.sessionId!,
            runId: workflowRunId,
            artifactId,
            ...(contentType === undefined ? {} : { contentType }),
          });
        }
      : undefined;

  return (
    <div className="flex flex-col gap-3">
      {workflowNotification ? (
        <WorkflowNotificationToolRow
          notification={workflowNotification}
          runName={title}
          testIdKey={unit.key}
          theme={context.theme}
          onOpenRun={openWorkflowRun}
          onOpenArtifact={openWorkflowArtifact}
          pendingQids={workflowPendingQids}
        />
      ) : (
        <div className="flex w-full">
          <div
            data-testid={testId(TID_CHAT_BACKGROUND_RESULT_TITLE, unit.key)}
            className="min-w-0 whitespace-pre-wrap break-words text-left text-ui-base text-[var(--color-foreground-subtle)]"
          >
            {title}
          </div>
        </div>
      )}
      {hasHistory ? (
        <div className="flex flex-col gap-2">
          <ConversationAssistantWorkItems
            rows={unit.assistantHistoryRows}
            context={context}
            assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
          />
        </div>
      ) : null}
      {latestAssistantTextRow ? (
        <ConversationTurnRow
          key={`${latestAssistantTextRow.rowId}:${latestAssistantTextRow.entityId ?? ""}`}
          row={latestAssistantTextRow}
          context={context}
          onFork={latestAssistantTextRow.actions?.canFork === true ? onFork : undefined}
          onRetry={latestAssistantTextRow.actions?.canRetry === true ? onRetry : undefined}
          deferAssistantActions
          assistantCopyText={assistantCopyText}
          assistantPreviewCards={assistantPreviewCards}
          assistantPreviewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      ) : null}
      {hasFollowing ? (
        <ConversationAssistantWorkItems
          rows={unit.assistantFollowingRows}
          context={context}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      ) : null}
      <TurnChatLoadingSlot
        apiRetry={apiRetry}
        eligible={showLoading}
        modelWaitStartedAt={context.modelWaitStartedAt}
        modelWaitProcessed={context.modelWaitProcessed}
        modelWaitTotal={context.modelWaitTotal}
      />
    </div>
  );
}

function ConversationTurnGroupImpl({
  unit,
  apiRetry = null,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  onTeachDotFeedback,
  dotProfileId,
  onEdit,
  laterTurns,
}: ConversationTurnGroupProps) {
  const isOfficeMode = useIsOfficeMode();
  const visibleUserRows = useMemo(() => unit.visibleUserInputs, [unit.visibleUserInputs]);
  const firstReasoningRowId = useMemo(
    () => unit.assistantWorkRows.find((row) => row.kind === "reasoning")?.rowId,
    [unit.assistantWorkRows],
  );
  const assistantRowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      ...context,
      ...(firstReasoningRowId !== undefined
        ? { messageStreamFirstReasoningRowId: firstReasoningRowId }
        : {}),
    }),
    [context, firstReasoningRowId],
  );
  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const assistantPreviewPptxAutoOpenTarget = context.assistantPreviewPptxAutoOpenTarget;
  const codeCommentCardsEnabled = useAssistantCodeCommentFeatureEnabled();
  const assistantCodeCommentProjectionEnabled =
    codeCommentCardsEnabled &&
    (unit.isRunning ||
      latestAssistantTextRow?.state === "complete" ||
      latestAssistantTextRow?.state === "interrupted");
  const assistantRawCopyText = useMemo(
    () => resolveAssistantCopyText(unit),
    [unit.assistantTextRows, unit.assistantWorkRows, unit.latestAssistantTextRow],
  );
  const assistantCopyText = useMemo(
    () =>
      assistantCodeCommentProjectionEnabled && assistantRawCopyText !== undefined
        ? projectAssistantCodeComments(assistantRawCopyText, {
            streaming: unit.isRunning,
          }).visibleText
        : assistantRawCopyText,
    [assistantRawCopyText, assistantCodeCommentProjectionEnabled, unit.isRunning],
  );
  const assistantCodeCommentCards = useMemo(
    () =>
      codeCommentCardsEnabled &&
      assistantRawCopyText !== undefined &&
      // The card and orvlet-file-citation The preview card remains consistent: only the original text is projected during the flow,
      // Only the end row Only generate the card, avoiding the card in running first appearing and rolling back due to the model rewrite.
      (latestAssistantTextRow?.state === "complete" ||
        latestAssistantTextRow?.state === "interrupted")
        ? buildAssistantCodeCommentCards(assistantRawCopyText, context.workspacePath, 50, {
            homePath: context.workspaceHomePath,
          })
        : [],
    [
      assistantRawCopyText,
      codeCommentCardsEnabled,
      context.workspaceHomePath,
      context.workspacePath,
      latestAssistantTextRow?.state,
    ],
  );
  const cronAutomationTurnCards = useMemo(
    () => (unit.isRunning ? [] : resolveCronAutomationTurnCards(unit.assistantWorkRows)),
    [unit.assistantWorkRows, unit.isRunning],
  );
  // The upper is the tool summary; the run card below is connected to run It immediately showed that he could no longer wait for the head agent’s response to the end.
  // Depending on the connectivity tab keeps up-to-date in real time, and by the analyzer runId Start the wheel directly
  // of run The card also comes from here: that round has no user bubble, no assistant content, run The card is its whole presentation.
  const workflowRunByToolCallId = context.workflowRunByToolCallId;
  const workflowRunByRunId = context.workflowRunByRunId;
  const workflowGraphByToolCallId = context.workflowGraphByToolCallId;
  const workflowTurnDigests = useMemo(
    () =>
      resolveWorkflowTurnDigests(unit, {
        byToolCallId: workflowRunByToolCallId,
        byRunId: workflowRunByRunId,
        graphByToolCallId: workflowGraphByToolCallId,
      }),
    [unit, workflowGraphByToolCallId, workflowRunByRunId, workflowRunByToolCallId],
  );
  // Completion card: the main agent's digestion of the completed round,
  // the round of the card. Same gate (finals); the connection only
  // recognizes byRunId — no information on the wheel, CreateWorkflow can
  // be under toolCallId union.
  const workflowTurnCompletion = useMemo(
    () =>
      unit.isRunning
        ? undefined
        : resolveWorkflowTurnCompletion(unit.header, { byRunId: workflowRunByRunId }),
    [unit.header, unit.isRunning, workflowRunByRunId],
  );
  const canRenderAssistantActions =
    !unit.timelineOnly &&
    latestAssistantTextRow?.state === "complete" &&
    assistantCopyText !== undefined;
  const hasHookActions =
    // Hook action and copy/feedback/fork shared turn eligibility;
    // timelineOnly to maintain turn (compact/modelChange marker Even with historical remains
    // didExecute=true Hook row Not to show the symbol, otherwise /compact The round SessionStart
    // Hook would incorrectly display an unexplained action bar.
    !unit.timelineOnly &&
    !unit.isRunning &&
    unit.hookInvocations.some((row) => row.executions.some((execution) => execution.didExecute));
  const canRetryLatestAssistant = latestAssistantTextRow?.actions?.canRetry === true;
  const canForkLatestAssistant = latestAssistantTextRow?.actions?.canFork === true;
  const backgroundResultTitle = resolveBackgroundResultTitle(unit);
  const hasAssistantWorkContent = unit.timelineOnly
    ? unit.assistantWorkRows.length > 0
    : unit.assistantWorkRows.length > 0 ||
      unit.workSegments?.some((segment) => segment.workStatus?.state === "running") === true ||
      unit.workStatus?.state === "running";
  const hasAssistantTurnContent =
    hasAssistantWorkContent ||
    Boolean(unit.header?.fileChanges) ||
    canRenderAssistantActions ||
    hasHookActions ||
    workflowTurnDigests.length > 0;
  // Reset chat + files undoes this turn and every later turn (specs/conversation-actions.md).
  const editWorkspaceRewindAvailability = useMemo<EditWorkspaceRewindAvailability>(
    () => resolveEditWorkspaceRewindAvailability(unit, laterTurns),
    [laterTurns, unit],
  );

  // workflow Notification card starts the round down the row padding: The card is only one round pb-5 The normal internal distance.
  const startsWithWorkflowNotificationCard =
    backgroundResultTitle !== undefined && resolveWorkflowNotification(unit) !== undefined;

  return (
    <section
      data-turn-id={unit.turnId}
      data-turn-key={unit.key}
      className={cn(
        "group/turn relative mx-auto flex w-full flex-col gap-3 px-4 @md/conversation:px-6 pb-2.5",
        startsWithWorkflowNotificationCard ? "pt-0" : "pt-5",
      )}
    >
      {unit.leadingBoundaryRows.map((row) => (
        <ConversationTurnRow
          key={`${row.rowId}:${row.entityId ?? ""}`}
          row={row}
          context={context}
        />
      ))}
      {hasAssistantTurnContent ? (
        // deferAssistantActions The toolbar is transferred to the file summary After that,
        // beforehand hover group Only wraps the toolbar itself, so that it must be suspended to a non-visible button position.
        // here to take assistant work, summary And the toolbar put into the same round hover The container is in the old version.
        <div className="group/assistant-turn flex w-full flex-col gap-3">
          {backgroundResultTitle ? (
            <>
              {visibleUserRows.map((row) => (
                <ConversationTurnRow
                  key={`${row.rowId}:${row.entityId ?? ""}`}
                  row={row}
                  context={context}
                  onEdit={row.actions?.canEdit === true ? onEdit : undefined}
                  editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
                />
              ))}
              <ConversationBackgroundResultWork
                unit={unit}
                apiRetry={apiRetry}
                context={assistantRowContext}
                onFork={canForkLatestAssistant ? onFork : undefined}
                onRetry={onRetry}
                title={backgroundResultTitle}
                assistantCopyText={assistantCopyText}
                assistantCodeCommentCards={assistantCodeCommentCards}
                assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
                assistantPreviewCardsAutoOpenKey={
                  assistantPreviewPptxAutoOpenTarget?.turnId === unit.turnId
                    ? assistantPreviewPptxAutoOpenTarget.key
                    : undefined
                }
              />
            </>
          ) : (
            <ConversationTurnFlow
              unit={unit}
              apiRetry={apiRetry}
              context={assistantRowContext}
              onFork={canForkLatestAssistant ? onFork : undefined}
              onRetry={onRetry}
              onEdit={onEdit}
              editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
              assistantCopyText={assistantCopyText}
              assistantCodeCommentCards={assistantCodeCommentCards}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              assistantPreviewCardsAutoOpenKey={
                assistantPreviewPptxAutoOpenTarget?.turnId === unit.turnId
                  ? assistantPreviewPptxAutoOpenTarget.key
                  : undefined
              }
            />
          )}
          {/* Finished card: that round of digestion run How much, how much, and how much, follow the last letter. */}
          {workflowTurnCompletion === undefined ? null : (
            <ConversationWorkflowCompletion
              completion={workflowTurnCompletion}
              context={context}
              turnKey={unit.key}
            />
          )}
          {/* This round remains running run, Ranked after the card is completed, before the rest of the round end. */}
          <ConversationWorkflowDigests
            context={context}
            digests={workflowTurnDigests}
            turnKey={unit.key}
          />
          {/* CronCreate/CronUpdate The tool itself remains displayed according to the ordinary tool line; the successful card belongs to the whole round
              A summary of the results after completion must be followed when the response is over assistant The original text ended. */}
          <CronAutomationTurnCards cards={cronAutomationTurnCards} context={context} />
          {!isOfficeMode && unit.header?.fileChanges ? (
            <ConversationFileSummaryPanel header={unit.header} context={context} />
          ) : null}
          {unit.browserTurnEndRows.length > 0 ? (
            // Automatic screenshots express the final state of the page at the end of the round; assistant work The Interior
            // to enter Website Preview and file diff It should be the last content block before the operating bar.
            <ConversationAssistantWorkItems
              rows={unit.browserTurnEndRows}
              context={assistantRowContext}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          ) : null}
          {!unit.isRunning && !unit.timelineOnly ? (
            <ConversationTurnSources
              rows={unit.renderRows}
              turnId={unit.turnId}
              onOpenBrowserUrl={context.onOpenBrowserUrl}
            />
          ) : null}
          {!unit.isRunning && !unit.timelineOnly ? (
            <ConversationTurnPastTasks
              rows={unit.renderRows}
              turnId={unit.turnId}
              currentTaskId={context.sessionId}
              workspacePath={context.workspacePath}
              {...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {})}
              {...(context.workspaceRemoteSessionId ? { remoteSessionId: context.workspaceRemoteSessionId } : {})}
              {...(context.onNavigateToRow ? { onOpenTask: (taskId: string) => context.onNavigateToRow?.(taskId, 0) } : {})}
            />
          ) : null}
          <div className="flex flex-wrap items-start gap-x-3 gap-y-1 empty:hidden">
            {unit.header &&
            !unit.isRunning &&
            !unit.timelineOnly &&
            (Boolean(unit.header.brief) ||
              Boolean(unit.header.fileChanges) ||
              unit.renderRows.some((row) => row.kind === "toolCall") ||
              (unit.latestAssistantTextRow?.text.length ?? 0) >= 480) ? (
              <TurnBrief header={unit.header} context={context} showPreference={unit.isLastTurn} />
            ) : null}
            {/* Evidence-based walkthrough of the finished last turn (specs/task-walkthrough.md). */}
            {unit.isLastTurn && !unit.isRunning && !unit.timelineOnly ? <TaskWalkthroughCard turnId={unit.turnId} /> : null}
            {/* The answer's file:line references and quotes against the project (specs/citation-check.md). */}
            {!unit.isRunning && !unit.timelineOnly && unit.latestAssistantTextRow?.state === "complete" ? (
              <CitationCheckCard
                turnId={unit.turnId}
                answerText={unit.latestAssistantTextRow.text}
                messageId={unit.latestAssistantTextRow.assistantResponseId}
                autoCheck={unit.isLastTurn}
                {...(context.onOpenFileLink ? { onOpenFile: context.onOpenFileLink } : {})}
              />
            ) : null}
          </div>
          {unit.timelineOnly ? null : <SuggestedTaskChips turnId={unit.turnId} />}
          {unit.isLastTurn &&
          !unit.isRunning &&
          !unit.timelineOnly &&
          context.onSendSaferFollowUp &&
          latestAssistantTextRow?.state === "complete" ? (
            <TurnFollowUpSuggestionsBar
              turnId={unit.turnId}
              assistantText={latestAssistantTextRow.text}
              hasFileChanges={Boolean(unit.header?.fileChanges)}
              isFailed={unit.header?.state === "failed"}
              onSelectPrompt={context.onSendSaferFollowUp}
            />
          ) : null}
          {/* Always visible, unlike the hover actions: what the privacy filter redacted (specs/privacy-filter.md). */}
          {unit.header?.privacy && !unit.timelineOnly ? (
            <div className="mt-1 flex items-center">
              <TurnPrivacyShield
                privacy={unit.header.privacy}
                target={
                  context.sessionId && context.workspacePath
                    ? {
                        sessionId: context.sessionId,
                        workspacePath: context.workspacePath,
                        ...(context.workspaceIdentity
                          ? { workspaceIdentity: context.workspaceIdentity }
                          : {}),
                      }
                    : null
                }
              />
            </div>
          ) : null}
          {canRenderAssistantActions && latestAssistantTextRow ? (
            // file summary is the result of the aggregation after the whole round is completed; the round tool bar if followed
            // assistant text Inner rendering, it will be inserted summary Before, read like summary Not the round ended.
            <ConversationAssistantTextActions
              rowId={latestAssistantTextRow.rowId}
              entityId={latestAssistantTextRow.entityId}
              text={assistantCopyText}
              editableText={latestAssistantTextRow.text}
              createdAt={latestAssistantTextRow.recordedAt}
              feedback={readAssistantFeedback(latestAssistantTextRow)}
              sessionId={context.sessionId}
              onFork={canForkLatestAssistant ? onFork : undefined}
              onRetry={canRetryLatestAssistant && !unit.isRunning ? onRetry : undefined}
              turnHeader={unit.header}
              rowContext={context}
              onFeedbackChange={onFeedbackChange}
              onTeachDotFeedback={onTeachDotFeedback}
              dotProfileId={dotProfileId}
              turnRunning={unit.isRunning}
              hookInvocations={unit.hookInvocations}
              turnId={unit.turnId}
              performance={unit.header?.performance}
              className="opacity-0 transition-opacity group-hover/assistant-turn:opacity-100 focus-within:opacity-100"
            />
          ) : hasHookActions ? (
            <MessageActions className="opacity-0 transition-opacity group-hover/assistant-turn:opacity-100 focus-within:opacity-100">
              <ConversationHookDetailsAction rows={unit.hookInvocations} turnId={unit.turnId} />
            </MessageActions>
          ) : null}
          {unit.assistantTailRows.length > 0 ? (
            // turnTailBoundary Despite the fact that it has been removed from the work history, it is still flow render within,
            // to make CronCreate, file summary The operating bar looks down fork after the division line. boundary
            // It must be united in all turn-local associated UI After that, it is true logical turn The end.
            <ConversationAssistantWorkItems
              rows={unit.assistantTailRows}
              context={assistantRowContext}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          ) : null}
        </div>
      ) : (
        <ConversationTurnFlow
          unit={unit}
          apiRetry={apiRetry}
          context={assistantRowContext}
          onEdit={onEdit}
          editWorkspaceRewindAvailability={editWorkspaceRewindAvailability}
          assistantCopyText={assistantCopyText}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      )}
      {unit.header?.state === "failed" && !unit.isRunning && !unit.timelineOnly ? (
        <TurnFailureNotice
          canRetry={unit.isLastTurn === true}
          {...(unit.header.failure ? { failure: unit.header.failure } : {})}
          {...(visibleUserRows[0]?.entityId && visibleUserRows[0].actions?.canEdit === true && onEdit
            ? {
                promptTarget: { rowId: visibleUserRows[0].rowId, entityId: visibleUserRows[0].entityId },
                promptText: visibleUserRows[0].text,
                onRetry: (target: ConversationRowTarget, text: string) => onEdit(target, text),
              }
            : {})}
        />
      ) : null}
      {/* One muted meta line: the model attribution and the completion time show on hover or focus once the turn completes. */}
      {!unit.isRunning ? (
        <div
          data-testid="turn-meta-line"
          className="-mt-1 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 empty:hidden"
        >
          {hasAssistantTurnContent && !unit.timelineOnly ? <TurnAiLabel ai={unit.header?.ai} /> : null}
          <TurnCompletionTimestamp header={unit.header} />
          {unit.isLastTurn && !unit.timelineOnly ? (
            <TurnBranchStepper
              sessionId={context.sessionId}
              onNavigateToBranch={
                context.onNavigateToRow
                  ? (targetSessionId) => context.onNavigateToRow?.(targetSessionId, 0)
                  : undefined
              }
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export const ConversationTurnGroup = memo(ConversationTurnGroupImpl);
