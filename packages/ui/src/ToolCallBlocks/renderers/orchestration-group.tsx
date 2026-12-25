// Consecutive orchestration actions (row 3216, specs/activity-log.md): one expandable row that counts
// what the agent did (commands, messages to N threads, threads created). Failed and stopped calls are
// reported separately and never counted as commands.
import { WorkflowIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { summarizeOrchestrationCalls, type OrchestrationGroupSummary } from "@/v4/orchestrationGroups.js";

const ORCHESTRATION_GROUP_ICON = <WorkflowIcon className="size-4 shrink-0 text-foreground-subtle" />;

function formatSummary(intl: ReturnType<typeof useOrvletIntl>["intl"], summary: OrchestrationGroupSummary): string {
  const parts: string[] = [];
  if (summary.commands > 0) {
    parts.push(
      intl.formatMessage(
        { id: summary.commands === 1 ? "chat.toolCall.orchestrationGroup.command.one" : "chat.toolCall.orchestrationGroup.command.other" },
        { count: summary.commands },
      ),
    );
  }
  if (summary.messages > 0) {
    const id =
      summary.messageThreads > 0
        ? summary.messages === 1
          ? "chat.toolCall.orchestrationGroup.messageToOne"
          : "chat.toolCall.orchestrationGroup.messageToOther"
        : summary.messages === 1
          ? "chat.toolCall.orchestrationGroup.message.one"
          : "chat.toolCall.orchestrationGroup.message.other";
    parts.push(intl.formatMessage({ id }, { count: summary.messages, threads: summary.messageThreads }));
  }
  if (summary.threadsCreated > 0) {
    parts.push(
      intl.formatMessage(
        {
          id:
            summary.threadsCreated === 1
              ? "chat.toolCall.orchestrationGroup.created.one"
              : "chat.toolCall.orchestrationGroup.created.other",
        },
        { count: summary.threadsCreated },
      ),
    );
  }
  if (summary.failed > 0) parts.push(intl.formatMessage({ id: "chat.toolCall.orchestrationGroup.failed" }, { count: summary.failed }));
  if (summary.stopped > 0) parts.push(intl.formatMessage({ id: "chat.toolCall.orchestrationGroup.stopped" }, { count: summary.stopped }));
  return parts.join(" · ");
}

export function OrchestrationGroupToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCallNode, isRunning, statusLabel, isOfficeMode = false } = context;
  const { toolCall, childToolCalls } = toolCallNode;
  const summary = useMemo(
    () =>
      summarizeOrchestrationCalls(
        childToolCalls.map((child) => ({
          toolName: child.toolCall.toolName ?? "",
          status: child.toolCall.status,
          input: child.toolCall.input,
        })),
      ),
    [childToolCalls],
  );
  const summaryText = useMemo(() => formatSummary(intl, summary), [intl, summary]);
  const renderContent = useCallback(
    () => (
      <div className="ml-2 space-y-2 border-border border-l pl-3.5">
        {childToolCalls.map((child) => (
          <ToolCallBlock
            key={child.toolCall.toolId}
            toolCallNode={child}
            workspacePath={context.workspacePath}
            recordingScope={context.recordingScope}
            showIcon={false}
            onOpenCodeViewer={context.onOpenCodeViewer}
            onOpenFileLink={context.onOpenFileLink}
            onOpenBrowserUrl={context.onOpenBrowserUrl}
            onOpenAutomationsMain={context.onOpenAutomationsMain}
            onLoadFullToolCallFields={context.onLoadFullToolCallFields}
          />
        ))}
      </div>
    ),
    [
      childToolCalls,
      context.onLoadFullToolCallFields,
      context.onOpenAutomationsMain,
      context.onOpenBrowserUrl,
      context.onOpenCodeViewer,
      context.onOpenFileLink,
      context.workspacePath,
      context.recordingScope,
    ],
  );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      revealToolIds={childToolCalls.map((child) => child.toolCall.toolId)}
      icon={ORCHESTRATION_GROUP_ICON}
      canToggle={!isOfficeMode && (context.canToggle ?? true)}
      forceOpen={!isOfficeMode && (context.forceOpen ?? false)}
      kindLabel={intl.formatMessage({ id: "chat.toolCall.orchestrationGroup.label" })}
      expandedKindLabel={intl.formatMessage({ id: "chat.toolCall.orchestrationGroup.label" })}
      primaryText={summaryText}
      expandedPrimaryText={summaryText}
      expandedSecondaryText={null}
      summaryContentKey={`orchestration:${toolCall.toolId}:${summaryText}`}
      statusLabel={statusLabel}
      isRunning={isRunning}
      title={isOfficeMode ? undefined : toolCall.title}
      expandedTitle={toolCall.title}
      renderContent={renderContent}
    />
  );
}
