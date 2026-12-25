import { BookmarkIcon, ListPlusIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { FallbackToolCallBlock } from "@/ToolCallBlocks/renderers/fallback.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

// MarkChapter renders as a chapter divider (specs/session-chapters.md); SuggestTask and
// DismissSuggestedTask as one-line cards (specs/suggested-tasks.md). The chip with Start task and
// Dismiss is drawn under the turn, not here.

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

const SUGGESTED_TASK_ICON = <ListPlusIcon className="size-4 shrink-0 text-foreground-subtle" />;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCandidate(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function readRecord(toolCall: ToolCall, kind: "input" | "output"): Record<string, unknown> | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  const candidates =
    kind === "input"
      ? [toolCall.input, raw?.rawInput, raw?.input]
      : [toolCall.output, raw?.rawOutput, raw?.output, raw?.result];
  for (const candidate of candidates) {
    const record = parseJsonCandidate(candidate);
    if (isPlainRecord(record)) return record;
  }
  return null;
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const TOOL_TOKENS: Record<string, "chapter" | "suggest" | "dismiss"> = {
  markchapter: "chapter",
  suggesttask: "suggest",
  dismisssuggestedtask: "dismiss",
};

export function resolveSessionAnnotationToolKind(
  toolCall: Pick<ToolCall, "toolName" | "kind">,
): "chapter" | "suggest" | "dismiss" | null {
  for (const value of [toolCall.toolName, toolCall.kind]) {
    const token = typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]/gu, "") : "";
    const kind = TOOL_TOKENS[token];
    if (kind) return kind;
  }
  return null;
}

export function ChapterMarkerToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;
  const input = readRecord(toolCall, "input");
  const title = readString(input, "title");
  const summary = readString(input, "summary");
  if (!title || toolCall.status === "failed") return <FallbackToolCallBlock {...context} />;
  return (
    <div
      role="separator"
      aria-label={intl.formatMessage({ id: "sessionChapters.divider" }, { title })}
      data-testid={`v4-chapter-divider-${toolCall.toolId}`}
      className="my-2 flex items-center gap-3"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="flex min-w-0 max-w-[80%] flex-col items-center text-center">
        <span className="flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-foreground-subtle">
          <BookmarkIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{title}</span>
        </span>
        {summary ? (
          <span className="line-clamp-2 text-ui-xs text-foreground-subtlest">{summary}</span>
        ) : null}
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}

export function SuggestedTaskToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const kind = resolveSessionAnnotationToolKind(toolCall) === "dismiss" ? "dismiss" : "suggest";
  const input = readRecord(toolCall, "input");
  const output = readRecord(toolCall, "output");
  const status = readString(output, "status");
  const failed =
    toolCall.status === "failed" ||
    (status !== undefined && !["suggested", "dismissed", "already_closed"].includes(status));
  const failureText = failed ? (readString(output, "error") ?? errorText) : undefined;
  const primary =
    kind === "suggest"
      ? (readString(input, "title") ?? intl.formatMessage({ id: "suggestedTasks.tool.suggest" }))
      : intl.formatMessage({ id: "suggestedTasks.tool.dismiss" });

  const primaryText = useMemo(
    () => <span className="min-w-0 truncate">{primary}</span>,
    [primary],
  );
  const renderContent = useCallback(
    () => (
      <div className="space-y-1 rounded-xl border border-border bg-panel px-4 py-3">
        {failureText ? (
          <p className="text-ui-base text-foreground-subtle">{failureText}</p>
        ) : kind === "suggest" ? (
          <>
            <p className="text-ui-base text-foreground">{readString(input, "reason") ?? ""}</p>
            <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
              {readString(input, "prompt") ?? ""}
            </p>
          </>
        ) : (
          <p className="text-ui-base text-foreground-subtle">
            {readString(input, "reason") ??
              intl.formatMessage({ id: "suggestedTasks.tool.dismissedNoReason" })}
          </p>
        )}
      </div>
    ),
    [failureText, input, intl, kind],
  );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={SUGGESTED_TASK_ICON}
      showIcon={context.showIcon !== false}
      canToggle={context.canToggle ?? true}
      forceOpen={context.forceOpen ?? false}
      hideSecondaryTextWhenOpen
      kindLabel={intl.formatMessage({
        id: kind === "suggest" ? "suggestedTasks.tool.kind" : "suggestedTasks.tool.dismissKind",
      })}
      sourceLabel={context.sourceLabel}
      primaryText={primaryText}
      statusLabel={statusLabel}
      statusTooltip={failed ? failureText : undefined}
      showFailureStatus={failed}
      isRunning={isRunning}
      title={toolCall.title}
      renderContent={renderContent}
    />
  );
}
