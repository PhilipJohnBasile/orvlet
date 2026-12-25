// KnowledgeSearch tool card (specs/knowledge-collections.md, "Transcript card"): the cited passages
// as a readable list instead of the raw tool record.
import { FileTextIcon, LibraryIcon } from "lucide-react";
import { useMemo } from "react";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import {
  formatKnowledgeLocation,
  parseKnowledgeSearchOutput,
  type KnowledgeResultView,
} from "./knowledgeResults.js";

const KNOWLEDGE_ICON = <LibraryIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />;

function fileName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function KnowledgeResultItem({ result }: { result: KnowledgeResultView }) {
  const location = formatKnowledgeLocation(result);
  const title = result.heading ?? fileName(result.path);
  return (
    <li className="flex min-w-0 flex-col text-ui-sm" data-testid="knowledge-search-result">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0 font-mono text-ui-xs text-foreground-subtlest">[{result.index}]</span>
        <FileTextIcon aria-hidden="true" className="size-3 shrink-0 text-foreground-subtlest" />
        <span className="min-w-0 truncate font-medium text-foreground" title={result.path}>
          {title}
        </span>
        {location ? (
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">{location}</span>
        ) : null}
      </div>
      <div className="min-w-0 truncate pl-4.5 text-ui-xs text-foreground-subtlest" title={result.path}>
        {result.collection ? `${result.collection} · ${result.path}` : result.path}
      </div>
      {result.snippet ? (
        <p className="line-clamp-3 whitespace-pre-wrap break-words pl-4.5 text-ui-sm text-foreground-subtle">
          {result.snippet}
        </p>
      ) : null}
    </li>
  );
}

export function KnowledgeSearchToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const view = useMemo(
    () => parseKnowledgeSearchOutput(toolCall.input, toolCall.output),
    [toolCall.input, toolCall.output],
  );
  const query = view?.query ?? "";
  const results = view?.results ?? [];
  const problem = view?.status === "failed" || view?.status === "unavailable" ? view.error : undefined;
  const emptyText =
    !context.isRunning && view?.status === "success" && results.length === 0
      ? view.collections.length === 0
        ? "There are no knowledge collections for this project."
        : `No passages matched in ${view.collections.join(", ")}.`
      : undefined;
  const content =
    results.length > 0 || problem || emptyText || view?.note ? (
      <div className="flex flex-col gap-2 pl-6" data-testid="knowledge-search-results">
        {results.length > 0 ? (
          <ol className="flex flex-col gap-2" aria-label="Cited passages">
            {results.map((result) => (
              <KnowledgeResultItem key={`${result.index}:${result.path}`} result={result} />
            ))}
          </ol>
        ) : null}
        {problem ? <p className="text-ui-sm text-foreground-subtle">{problem}</p> : null}
        {emptyText ? <p className="text-ui-sm text-foreground-subtle">{emptyText}</p> : null}
        {view?.note ? <p className="text-ui-xs text-foreground-subtlest">{view.note}</p> : null}
      </div>
    ) : null;
  const countText =
    !context.isRunning && results.length > 0
      ? ` · ${results.length} ${results.length === 1 ? "passage" : "passages"}`
      : "";
  const primaryText = (
    <span className="truncate">
      {query ? `“${query}”` : ""}
      {countText ? <span className="text-foreground-subtlest">{countText}</span> : null}
    </span>
  );
  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={KNOWLEDGE_ICON}
        showIcon={context.showIcon !== false}
        canToggle={content !== null && (context.canToggle ?? true)}
        forceOpen={context.forceOpen}
        kindLabel={context.kindLabelOverride ?? (context.isRunning ? "Searching knowledge" : "Searched knowledge")}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        statusLabel={context.statusLabel}
        statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={context.isRunning}
        title={toolCall.title}
        content={content}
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
