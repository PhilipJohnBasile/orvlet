import { SearchIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

// SearchSessions (specs/session-search.md): the query, how many earlier tasks matched and, when
// expanded, each task with its date and snippets. The rows are information, not controls.

const RESULT_DATE_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

const SEARCH_SESSIONS_TOOL_ICON = <SearchIcon className="size-4 shrink-0 text-foreground-subtle" />;

interface SearchSessionsResultView {
  sessionId: string;
  title: string;
  updatedAt: string | undefined;
  archived: boolean;
  snippets: string[];
}

interface SearchSessionsView {
  status: string;
  total: number;
  results: SearchSessionsResultView[];
  error: string | undefined;
}

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCandidate(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function readView(value: unknown): SearchSessionsView | null {
  const record = parseJsonCandidate(value);
  if (!isPlainRecord(record) || !Array.isArray(record.results)) return null;
  const results: SearchSessionsResultView[] = [];
  for (const entry of record.results) {
    if (!isPlainRecord(entry) || typeof entry.sessionId !== "string") continue;
    results.push({
      sessionId: entry.sessionId,
      title: typeof entry.title === "string" ? entry.title : "",
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : undefined,
      archived: entry.archived === true,
      snippets: Array.isArray(entry.snippets)
        ? entry.snippets.filter((snippet): snippet is string => typeof snippet === "string")
        : [],
    });
  }
  return {
    status: typeof record.status === "string" ? record.status : "success",
    total: typeof record.total === "number" ? record.total : results.length,
    results,
    error: typeof record.error === "string" ? record.error : undefined,
  };
}

function readSearchSessionsView(toolCall: ToolCall): SearchSessionsView | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    const view = readView(candidate);
    if (view) return view;
  }
  return null;
}

function readQuery(toolCall: ToolCall): string | undefined {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.input, raw?.rawInput, raw?.input]) {
    const record = parseJsonCandidate(candidate);
    if (isPlainRecord(record) && typeof record.query === "string" && record.query.trim()) {
      return record.query.trim();
    }
  }
  return undefined;
}

function readOutputText(toolCall: ToolCall): string | undefined {
  return typeof toolCall.output === "string" && toolCall.output.trim()
    ? toolCall.output
    : undefined;
}

export function SearchSessionsToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const query = readQuery(toolCall);
  const view = readSearchSessionsView(toolCall);
  const outputText = view ? undefined : readOutputText(toolCall);
  const failureText =
    toolCall.status === "failed"
      ? errorText
      : view && view.status !== "success"
        ? (view.error ?? intl.formatMessage({ id: "agentLayer.searchSessions.unavailable" }))
        : undefined;

  const primaryText = useMemo(
    () => (
      <span className="min-w-0 truncate">
        {query ?? intl.formatMessage({ id: "agentLayer.searchSessions.title" })}
      </span>
    ),
    [intl, query],
  );
  const secondaryText = useMemo(
    () =>
      view && view.status === "success" ? (
        <span className="min-w-0 truncate text-foreground-subtle">
          {intl.formatMessage({ id: "agentLayer.searchSessions.count" }, { count: view.total })}
        </span>
      ) : undefined,
    [intl, view],
  );
  const renderContent = useCallback(
    () => (
      <div className="space-y-2 rounded-xl border border-border bg-panel px-4 py-3">
        {failureText ? (
          <p className="text-ui-base text-foreground-subtle">{failureText}</p>
        ) : view && view.results.length > 0 ? (
          <ul className="space-y-3">
            {view.results.map((result) => (
              <li key={result.sessionId} className="min-w-0 space-y-1">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
                    {result.title.trim() ||
                      intl.formatMessage({ id: "agentLayer.searchSessions.untitled" })}
                  </span>
                  {result.updatedAt ? (
                    <span className="shrink-0 text-ui-sm text-foreground-subtle">
                      {RESULT_DATE_FORMAT.format(new Date(result.updatedAt))}
                    </span>
                  ) : null}
                  {result.archived ? (
                    <span className="shrink-0 text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({ id: "agentLayer.searchSessions.archived" })}
                    </span>
                  ) : null}
                </div>
                {result.snippets.slice(0, 2).map((snippet, index) => (
                  <p
                    key={`${result.sessionId}:${index}`}
                    className="line-clamp-2 break-words text-ui-sm text-foreground-subtle"
                  >
                    {snippet}
                  </p>
                ))}
                <code className="block truncate font-mono text-ui-sm text-foreground-subtle">
                  {result.sessionId}
                </code>
              </li>
            ))}
          </ul>
        ) : outputText ? (
          <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">
            {outputText}
          </p>
        ) : (
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "agentLayer.searchSessions.noResults" })}
          </p>
        )}
      </div>
    ),
    [failureText, intl, outputText, view],
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={SEARCH_SESSIONS_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={context.canToggle ?? true}
        forceOpen={context.forceOpen ?? false}
        hideSecondaryTextWhenOpen
        kindLabel={intl.formatMessage({
          id: isRunning ? "agentLayer.searchSessions.running" : "agentLayer.searchSessions.kind",
        })}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        secondaryText={secondaryText}
        statusLabel={statusLabel}
        statusTooltip={toolCall.status === "failed" ? errorText : undefined}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={isRunning}
        title={toolCall.title}
        renderContent={renderContent}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
