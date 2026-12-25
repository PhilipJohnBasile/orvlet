import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { TID_CHAT_TOOL_CALL_BLOCK, testId } from "@orvlet/shared";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { mapToolStatus } from "@/lib/mapToolStatus.js";
import { buildToolDisplayModel } from "@/lib/toolDisplay.js";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import { getToolCallErrorText, isPermissionDeniedToolCall } from "@/lib/toolError.js";
import { getCompactToolCallStatusMessageId, isCompactToolCallRunningState } from "@/lib/toolCallSummary.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { CuaGroupToolCallBlock } from "@/ToolCallBlocks/renderers/cua-group.js";
import { resolveToolCallRenderer } from "@/ToolCallBlocks/resolveRenderer.js";
import { SecretMaskNotice, useSecretReveal } from "@/ToolCallBlocks/secretReveal.js";
import { readBrowserVerificationEvidence } from "@/browser-use/browserVerificationEvidence.js";
import { projectToolCallNodeForDisplay } from "@/ToolCallBlocks/secretMasking.js";
import { ToolResultExtras } from "@/ToolCallBlocks/ToolResultExtras.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import { readRawToolCallFileSummaries, type ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { ConversationCuaGroupEvent } from "@/v4/conversationCuaGroups.js";

const NESTED_TOOLCALL_CONTAINER_CLASS =
  "ml-2 space-y-2 border-border border-l pl-3.5 border-border";
const MAX_TOOL_ENTRANCE_ANIMATION_KEYS = 800;
const TOOL_ENTRANCE_ANIMATION_CLEANUP_MS = 1000;
const toolEntranceAnimationKeys = new Map<string, number>();

function pruneToolEntranceAnimationKeys() {
  if (toolEntranceAnimationKeys.size <= MAX_TOOL_ENTRANCE_ANIMATION_KEYS) {
    return;
  }

  const staleKeys = Array.from(toolEntranceAnimationKeys.entries())
    .sort(([, left], [, right]) => left - right)
    .slice(0, toolEntranceAnimationKeys.size - MAX_TOOL_ENTRANCE_ANIMATION_KEYS)
    .map(([key]) => key);

  for (const key of staleKeys) {
    toolEntranceAnimationKeys.delete(key);
  }
}

function normalizeToolEntranceAnimationKey(key: string) {
  const normalizedKey = key.trim();
  return normalizedKey.length > 0 ? normalizedKey : null;
}

function hasPlayedToolEntranceAnimation(key: string) {
  const normalizedKey = normalizeToolEntranceAnimationKey(key);
  return normalizedKey === null || toolEntranceAnimationKeys.has(normalizedKey);
}

function recordToolEntranceAnimation(key: string) {
  const normalizedKey = normalizeToolEntranceAnimationKey(key);
  if (normalizedKey === null) {
    return;
  }

  toolEntranceAnimationKeys.set(normalizedKey, Date.now());
  pruneToolEntranceAnimationKeys();
}

function canPlayToolEntranceAnimation(key: string, active: boolean) {
  return active && !hasPlayedToolEntranceAnimation(key);
}

function isAgentToolCall(toolCall: TaskChatToolCallTreeNode["toolCall"]): boolean {
  return resolveToolCallIdentity(toolCall).family === "agent";
}

function ToolCallBlockComponent({
  toolCallNode,
  depth = 0,
  workspacePath,
  recordingScope,
  theme,
  codePreviewSettings,
  showIcon = true,
  workspaceIsLocal = false,
  cuaAppIconClassName,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenInBackgroundTasks,
  onOpenPlanDetail,
  onOpenWorkflowRun,
  onResumeWorkflowRun,
  onOpenWorkflowActor,
  onOpenWorkflowWorkspace,
  onOpenWorkflowArtifact,
  workflowRun,
  workflowDraft,
  onLoadFullToolCallFields,
  suppressSourceLabel = false,
  showTodoToolCalls = true,
  disableSummaryContentAnimation = false,
  animateDiffCountOnMount = false,
  agentSummaryAction,
  authoritativeAgentType,
  authoritativeAgentModel,
  subagentMemoryWaitStartedAt,
  subagentSlotWaitStartedAt,
  streamingEntranceActive = false,
  streamingEntranceKeyPrefix = "tool",
  cuaGroupEvents,
  renderCuaAssistantMessage,
  renderCuaReasoning,
}: {
  toolCallNode: TaskChatToolCallTreeNode;
  depth?: number;
  workspacePath: string;
  recordingScope?: string;
  /**
   * This task's workspace is a local project (no workspace identity and no remote session). Absent
   * means unknown and is treated as not local (fail closed; specs/office-document-bridge.md).
   */
  workspaceIsLocal?: boolean;
  /** Theme state is stored by the host (v4 SessionPane input; there is no entry point to access "system"). */
  theme?: ToolCallBlockRenderContext["theme"];
  /** Preview code setup (storage and closing are separate: passed in by the host, and the reference is kept stable). */
  codePreviewSettings?: ToolCallBlockRenderContext["codePreviewSettings"];
  showIcon?: boolean;
  cuaAppIconClassName?: ToolCallBlockRenderContext["cuaAppIconClassName"];
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: (automationId?: string) => void;
  onOpenInBackgroundTasks?: ToolCallBlockRenderContext["onOpenInBackgroundTasks"];
  onOpenPlanDetail?: ToolCallBlockRenderContext["onOpenPlanDetail"];
  onOpenWorkflowRun?: ToolCallBlockRenderContext["onOpenWorkflowRun"];
  /** The tool card footer is preserved; workflowRun is also not passed down to the sub-tool cartridge. */
  onResumeWorkflowRun?: ToolCallBlockRenderContext["onResumeWorkflowRun"];
  /** The pill → child agent transcript; it is also not passed down to the sub-tool cartridge. */
  onOpenWorkflowActor?: ToolCallBlockRenderContext["onOpenWorkflowActor"];
  /** Screenshot pill → script transcript; it is also not passed down to the sub-tool cartridge. */
  onOpenWorkflowWorkspace?: ToolCallBlockRenderContext["onOpenWorkflowWorkspace"];
  /** Product pill → Products tab; it is also not passed down to the sub-tool cartridge. */
  onOpenWorkflowArtifact?: ToolCallBlockRenderContext["onOpenWorkflowArtifact"];
  /**
   * The tool connects to the workflowRun host (toolCallId from the workflowRuns projection analysis).
   * Intentionally **not** passed to the sub-tool cartridge: the summary is joined by toolCallId, bringing the parent run's summary
   * to a different toolCallId, so the child card drawn from it belongs to something else.
   */
  workflowRun?: ToolCallBlockRenderContext["workflowRun"];
  /** Compilation of feedback at the draft location (host toolCallId joined from the window; like workflowRun, not passed to the sub-tool cartridge). */
  workflowDraft?: ToolCallBlockRenderContext["workflowDraft"];
  onLoadFullToolCallFields?: (toolId: string) => Promise<boolean | void> | boolean | void;
  suppressSourceLabel?: boolean;
  showTodoToolCalls?: boolean;
  disableSummaryContentAnimation?: boolean;
  animateDiffCountOnMount?: boolean;
  agentSummaryAction?: ToolCallBlockRenderContext["agentSummaryAction"];
  authoritativeAgentType?: ToolCallBlockRenderContext["authoritativeAgentType"];
  authoritativeAgentModel?: ToolCallBlockRenderContext["authoritativeAgentModel"];
  subagentMemoryWaitStartedAt?: ToolCallBlockRenderContext["subagentMemoryWaitStartedAt"];
  subagentSlotWaitStartedAt?: ToolCallBlockRenderContext["subagentSlotWaitStartedAt"];
  streamingEntranceActive?: boolean;
  streamingEntranceKeyPrefix?: string;
  cuaGroupEvents?: readonly ConversationCuaGroupEvent[];
  renderCuaAssistantMessage?: (
    event: Extract<ConversationCuaGroupEvent, { kind: "assistantMessage" }>,
  ) => ReactNode;
  renderCuaReasoning?: (
    event: Extract<ConversationCuaGroupEvent, { kind: "reasoning" }>,
  ) => ReactNode;
}) {
  const sourceToolCallNode = toolCallNode;
  const sourceIdentity = resolveToolCallIdentity(sourceToolCallNode.toolCall);
  const browserVerificationActionReceipts = useMemo(
    () => readBrowserVerificationEvidence(sourceToolCallNode.toolCall),
    [sourceToolCallNode],
  );
  // Shell cards own a more focused reveal path that separately counts command, title and output
  // surfaces. Other tool cards use the shared projection so generic and specialized renderers get
  // the same display-only masking before they format their fields.
  const shellOwnsSecretDisplay = sourceIdentity.family === "shell";
  const secretReveal = useSecretReveal();
  const secretProjection = useMemo(
    () => projectToolCallNodeForDisplay(sourceToolCallNode),
    [sourceToolCallNode],
  );
  const displayToolCallNode =
    shellOwnsSecretDisplay || secretReveal.revealed ? sourceToolCallNode : secretProjection.node;
  const { toolCall, childToolCalls } = displayToolCallNode;
  const maskedCount = shellOwnsSecretDisplay ? 0 : secretProjection.maskedCount;
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const toolEntranceAnimationKey = `${streamingEntranceKeyPrefix}:${toolCall.toolId}`;
  // tool When newly appearing in the flow dialogue, if there is no discharge, the progressive pace of the same text section will be broken.
  // here to toolId The record has been shown tool, It is not repeated when switching tasks or virtual lists are hanging.
  // Recording the action effect Delayed execution, avoid React The development style rehearsed the first animation.
  const [shouldPlayEntranceAnimation, setShouldPlayEntranceAnimation] = useState(() =>
    canPlayToolEntranceAnimation(toolEntranceAnimationKey, streamingEntranceActive),
  );
  useEffect(() => {
    if (!streamingEntranceActive || shouldPlayEntranceAnimation) {
      return;
    }

    if (canPlayToolEntranceAnimation(toolEntranceAnimationKey, streamingEntranceActive)) {
      setShouldPlayEntranceAnimation(true);
    }
  }, [shouldPlayEntranceAnimation, streamingEntranceActive, toolEntranceAnimationKey]);

  useEffect(() => {
    if (!shouldPlayEntranceAnimation) {
      return;
    }

    const markAnimatedTimer = window.setTimeout(() => {
      recordToolEntranceAnimation(toolEntranceAnimationKey);
    }, 0);
    const cleanupTimer = window.setTimeout(() => {
      setShouldPlayEntranceAnimation(false);
    }, TOOL_ENTRANCE_ANIMATION_CLEANUP_MS);

    return () => {
      window.clearTimeout(markAnimatedTimer);
      window.clearTimeout(cleanupTimer);
    };
  }, [shouldPlayEntranceAnimation, toolEntranceAnimationKey]);
  // Note: below early return Must be placed in all hook after the call.
  // Before here useMemo Before that `return null`, Caused by some toolCall of
  // family in todo and not todo change between (or showTodoToolCalls When the change,
  // This component is rendered hook The number is not the same as last time React will throw out
  // "Rendered fewer hooks than expected" And resulted in the entire chat page funny screen collapses.
  // Method of repair: take early return Moving to all hook Afterwards, guarantee hook The call order is stable.
  const identity = sourceIdentity;
  const toolState = mapToolStatus(toolCall.status);
  const displayModel = useMemo(
    () => buildToolDisplayModel(toolCall, workspacePath),
    [toolCall, workspacePath],
  );
  const rawFileSummaries = useMemo(
    () =>
      readRawToolCallFileSummaries(toolCall.raw, {
        toolName: toolCall.toolName,
        kind: toolCall.kind,
        title: toolCall.title,
        input: toolCall.input,
        output: toolCall.output,
        raw: toolCall.raw,
      }),
    [
      toolCall.input,
      toolCall.kind,
      toolCall.output,
      toolCall.raw,
      toolCall.title,
      toolCall.toolName,
    ],
  );
  const isRunning = isCompactToolCallRunningState(toolState);
  // A call a rule, the mode or the shell policy refused keeps the failure layout (so its reason is
  // shown) but is labeled "Denied" (specs/approval-reviewer.md, "Shell policy").
  const statusLabel = intl.formatMessage({
    id: isPermissionDeniedToolCall(toolCall)
      ? "chat.toolCall.status.denied"
      : getCompactToolCallStatusMessageId(toolState, toolCall.status),
  });
  const errorText = getToolCallErrorText(toolCall);
  const isCurrentAgentToolCall = isAgentToolCall(toolCall);
  const isSubAgentToolCall = !isCurrentAgentToolCall && (depth > 0 || toolCall.parentToolUseId);
  const sourceLabel =
    !suppressSourceLabel && isSubAgentToolCall
      ? intl.formatMessage({ id: "chat.toolCall.source.subAgent" })
      : undefined;
  // Retain onOpenCodeViewer so edit/read file summaries remain clickable.
  // Suppressing it entirely would leave file names visible without the ability to click and open them.
  const toolPreviewCodeViewer: ToolCallBlockRenderContext["onOpenCodeViewer"] = onOpenCodeViewer;

  const childToolList = useMemo(
    () =>
      childToolCalls.length > 0 ? (
        <div className={NESTED_TOOLCALL_CONTAINER_CLASS}>
          {childToolCalls.map((childToolCallNode) => (
            <ToolCallBlock
              key={childToolCallNode.toolCall.toolId}
              toolCallNode={childToolCallNode}
              depth={depth + 1}
              workspacePath={workspacePath}
              recordingScope={recordingScope}
              theme={theme}
              codePreviewSettings={codePreviewSettings}
              showIcon={showIcon}
              onOpenCodeViewer={toolPreviewCodeViewer}
              onOpenFileLink={onOpenFileLink}
              onOpenBrowserUrl={onOpenBrowserUrl}
              onOpenAutomationsMain={onOpenAutomationsMain}
              onOpenInBackgroundTasks={onOpenInBackgroundTasks}
              onOpenPlanDetail={onOpenPlanDetail}
              onOpenWorkflowRun={onOpenWorkflowRun}
              onLoadFullToolCallFields={onLoadFullToolCallFields}
              suppressSourceLabel={suppressSourceLabel}
              showTodoToolCalls={showTodoToolCalls}
              disableSummaryContentAnimation={disableSummaryContentAnimation}
              animateDiffCountOnMount={animateDiffCountOnMount}
              streamingEntranceActive={streamingEntranceActive}
              streamingEntranceKeyPrefix={streamingEntranceKeyPrefix}
            />
          ))}
        </div>
      ) : null,
    [
      childToolCalls,
      depth,
      onLoadFullToolCallFields,
      onOpenAutomationsMain,
      onOpenBrowserUrl,
      onOpenInBackgroundTasks,
      onOpenPlanDetail,
      onOpenFileLink,
      showIcon,
      showTodoToolCalls,
      streamingEntranceActive,
      streamingEntranceKeyPrefix,
      suppressSourceLabel,
      theme,
      codePreviewSettings,
      toolPreviewCodeViewer,
      workspacePath,
      recordingScope,
    ],
  );

  const renderContext: ToolCallBlockRenderContext = useMemo(
    () => ({
      isOfficeMode,
      toolCallNode: displayToolCallNode,
      browserVerificationActionReceipts,
      workspacePath,
      recordingScope,
      workspaceIsLocal,
      theme,
      codePreviewSettings,
      displayModel,
      viewerSource: displayModel.viewerSource,
      rawFileSummaries,
      isRunning,
      statusLabel,
      sourceLabel,
      errorText,
      childToolList,
      showIcon,
      cuaAppIconClassName,
      showTodoToolCalls,
      disableSummaryContentAnimation,
      animateDiffCountOnMount,
      agentSummaryAction,
      authoritativeAgentType,
      authoritativeAgentModel,
      subagentMemoryWaitStartedAt,
      subagentSlotWaitStartedAt,
      onOpenCodeViewer: toolPreviewCodeViewer,
      onOpenFileLink,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenInBackgroundTasks,
      onOpenPlanDetail,
      // onOpenWorkflowRun It was only transferred to the sub-tool card, never entered renderContext,
      // So the CreateWorkflow renderer I will never receive it — "the entry
      // point for opening details is not merely buried deeper,
      // It was not rendered at all. run The compact card is hanging on this turnover, so it must be here.
      onOpenWorkflowRun,
      onResumeWorkflowRun,
      onOpenWorkflowActor,
      onOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      workflowRun,
      workflowDraft,
      onLoadFullToolCallFields,
    }),
    [
      workspaceIsLocal,
      isOfficeMode,
      agentSummaryAction,
      authoritativeAgentType,
      authoritativeAgentModel,
      subagentMemoryWaitStartedAt,
      subagentSlotWaitStartedAt,
      childToolList,
      codePreviewSettings,
      cuaAppIconClassName,
      displayModel,
      disableSummaryContentAnimation,
      animateDiffCountOnMount,
      errorText,
      isRunning,
      onLoadFullToolCallFields,
      onOpenAutomationsMain,
      onOpenBrowserUrl,
      onOpenInBackgroundTasks,
      onOpenPlanDetail,
      onOpenWorkflowRun,
      onResumeWorkflowRun,
      onOpenWorkflowActor,
      onOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      onOpenFileLink,
      rawFileSummaries,
      showIcon,
      showTodoToolCalls,
      sourceLabel,
      statusLabel,
      suppressSourceLabel,
      theme,
      displayToolCallNode,
      browserVerificationActionReceipts,
      toolPreviewCodeViewer,
      workflowRun,
      workflowDraft,
      workspacePath,
      recordingScope,
    ],
  );

  const ToolCallRenderer = useMemo(() => resolveToolCallRenderer(renderContext), [renderContext]);
  // early return Must be in all hook After (see the note above describing the cause of collapse)
  if (!showTodoToolCalls && identity.family === "todo") {
    return null;
  }
  return (
    <div
      className="w-full"
      data-testid={testId(TID_CHAT_TOOL_CALL_BLOCK, toolCall.toolId)}
      data-tool-call-id={toolCall.toolId}
      data-tool-name={toolCall.toolName ?? toolCall.kind ?? ""}
      data-status={toolCall.status}
      data-orvlet-tool-stream-animate={shouldPlayEntranceAnimation ? "true" : undefined}
    >
      {toolCall.kind === "cuaGroup" ? (
        <CuaGroupToolCallBlock
          {...renderContext}
          events={cuaGroupEvents}
          renderAssistantMessage={renderCuaAssistantMessage}
          renderReasoning={renderCuaReasoning}
        />
      ) : (
        <ToolCallRenderer {...renderContext} />
      )}
      {!shellOwnsSecretDisplay ? <SecretMaskNotice masked={maskedCount} reveal={secretReveal} /> : null}
      <ToolResultExtras
        toolCall={toolCall}
        theme={theme}
        onOpenCodeViewer={toolPreviewCodeViewer}
      />
    </div>
  );
}

export const ToolCallBlock = memo(ToolCallBlockComponent);
ToolCallBlock.displayName = "ToolCallBlock";
