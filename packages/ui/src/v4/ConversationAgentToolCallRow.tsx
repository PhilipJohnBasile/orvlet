import { toolRecordingScope } from "@/terminal/toolRecordingScope.js";
import { useCallback, useMemo } from "react";
import { TID_V4_ROW, TID_V4_SUBAGENT_OPEN_SIDE_PANE, testId } from "@orvlet/shared";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import { getAgentPrimaryText } from "@/ToolCallBlocks/renderers/agentHelpers.js";
import type { ConversationAssistantWorkRenderItem } from "@/v4/conversationAssistantWorkItems.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

function openSubagentSessionFromSummary({
  backgrounded: _backgrounded = false,
  childSessionId,
  context,
  subagentType,
  title,
}: {
  backgrounded?: boolean;
  childSessionId?: string;
  context: ConversationRowRenderContext;
  subagentType: string;
  title: string;
}): boolean {
  const parentSessionId = context.sessionId;
  const onOpenSubagentSession = context.onOpenSubagentSession;
  if (!childSessionId || !parentSessionId || !onOpenSubagentSession) {
    return false;
  }

  onOpenSubagentSession({
    rootSessionId: context.rootSessionId ?? parentSessionId,
    parentSessionId,
    childSessionId,
    subagentType,
    title,
  });
  return true;
}

const SUBAGENT_MODE_LABELS: Record<string, string> = {
  plan: "plan mode (read-only)",
  build: "Ask before changes",
  edit: "Accept edits",
  yolo: "Full access",
  turbo: "Full access",
  auto: "no tool access (auto mode is not available)",
};
const subagentModeLabel = (mode: string): string => SUBAGENT_MODE_LABELS[mode] ?? mode;

export function ConversationAgentToolCallRow({
  item,
  context,
}: {
  item: Extract<ConversationAssistantWorkRenderItem, { kind: "agentToolCall" }>;
  context: ConversationRowRenderContext;
}) {
  const toolCallNode = useMemo(() => toolCallRowToLegacyNode(item.row), [item.row]);
  const childSessionId = item.subagentRow.childSessionId;
  const subagentType = item.subagentRow.subagentType;
  // Use the same title resolver as Agent to ensure the visible title on the right-side tab corresponds exactly to what the user clicked.
  const title = getAgentPrimaryText(toolCallNode.toolCall, "");
  const canOpenChildSession = Boolean(
    childSessionId && context.sessionId && context.onOpenSubagentSession,
  );
  const handleOpenChildSession = useCallback(() => {
    (() =>
        openSubagentSessionFromSummary({ childSessionId, context, subagentType, title }))();
  }, [childSessionId, context, subagentType, title]);
  const agentSummaryAction = useMemo(
    () =>
      canOpenChildSession && childSessionId
        ? {
            onActivate: handleOpenChildSession,
            testId: testId(TID_V4_SUBAGENT_OPEN_SIDE_PANE, childSessionId),
          }
        : undefined,
    [canOpenChildSession, childSessionId, handleOpenChildSession],
  );

  // The Agent toolbar and the ordinary toolbar share the same workflow; do not add px-4 to the matched shell,
  // Otherwise, incompatible toolCall rows will produce a difference to the right.
  return (
    <div
      data-row-id={item.row.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.row.rowId))}
    >
      <ToolCallBlock
        toolCallNode={toolCallNode}
        workspacePath={context.workspacePath}
          recordingScope={toolRecordingScope(context)}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        showTodoToolCalls={context.messageStreamShowTodos === true}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
        agentSummaryAction={agentSummaryAction}
        authoritativeAgentType={subagentType}
        authoritativeAgentModel={item.subagentRow.model}
        subagentMemoryWaitStartedAt={item.subagentRow.memoryWait?.startedAt}
        subagentSlotWaitStartedAt={item.subagentRow.slotWait?.startedAt}
      />
      {item.subagentRow.permissionMode ? (
        <div data-testid="v4-subagent-effective-profile" data-permission-mode={item.subagentRow.permissionMode} className="px-1 text-ui-sm text-foreground-subtle">
          {`Runs with ${subagentModeLabel(item.subagentRow.permissionMode)}, never more than this task.`}
        </div>
      ) : null}
    </div>
  );
}
