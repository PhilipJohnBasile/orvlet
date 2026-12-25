// Web search / web fetch tool cards (specs/conversation-actions.md "Web search and web fetch results").
import { GlobeIcon, SearchIcon } from "lucide-react";
import { memo, useCallback, useMemo, type MouseEvent } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useWebLinkRouting } from "@/hooks/useWebLinkRouting.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import {
  isOpenableWebUrl,
  parseWebFetchOutput,
  parseWebSearchOutput,
  readUrlHost,
  resolveWebToolKind,
} from "./webResults.js";

const SEARCH_ICON = <SearchIcon className="size-4 shrink-0 text-foreground-subtle" />;
const FETCH_ICON = <GlobeIcon className="size-4 shrink-0 text-foreground-subtle" />;

/** Opens a web URL the way message links open (specs/browser-use.md, "Opening links from conversations"). */
export function useOpenWebLink(onOpenInAppBrowser?: (url: string) => void) {
  const open = useWebLinkRouting(onOpenInAppBrowser);
  return useCallback(
    (url: string, forceExternal = false) => {
      if (!isOpenableWebUrl(url)) return;
      void open(url, { forceExternal });
    },
    [open],
  );
}

/** A link-styled button that opens through useOpenWebLink; non-web URLs render as text. */
export const WebLink = memo(function WebLink({
  url,
  children,
  className,
  onOpen,
}: {
  url: string;
  children: React.ReactNode;
  className?: string;
  onOpen: (url: string, forceExternal?: boolean) => void;
}) {
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      onOpen(url, event.metaKey || event.ctrlKey);
    },
    [onOpen, url],
  );
  if (!isOpenableWebUrl(url)) return <span className={className}>{children}</span>;
  return (
    <button
      type="button"
      title={url}
      onClick={handleClick}
      className={
        className ??
        "min-w-0 cursor-pointer truncate bg-transparent p-0 text-left text-icon-blue hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
      }
    >
      {children}
    </button>
  );
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function WebSearchCard(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;
  const openLink = useOpenWebLink();
  const view = useMemo(
    () => parseWebSearchOutput(toolCall.input, toolCall.output),
    [toolCall.input, toolCall.output],
  );
  const query = view?.query ?? "";
  const results = view?.results ?? [];
  const backend = view?.backend;
  const content =
    results.length > 0 || view?.summary ? (
      <div className="flex flex-col gap-2 pl-6" data-testid="web-search-results">
        {results.length > 0 ? (
          <ul className="flex flex-col gap-1.5">
            {results.map((result) => (
              <li key={result.url} className="flex min-w-0 flex-col text-ui-sm">
                <div className="flex min-w-0 items-center gap-1.5">
                  <GlobeIcon aria-hidden className="size-3 shrink-0 text-foreground-subtlest" />
                  <WebLink url={result.url} onOpen={openLink}>
                    {result.title ?? result.url}
                  </WebLink>
                  {result.host ? (
                    <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                      {result.host}
                    </span>
                  ) : null}
                  {result.pageAge ? (
                    <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                      {result.pageAge}
                    </span>
                  ) : null}
                </div>
                {result.snippet ? (
                  <p className="line-clamp-2 pl-4.5 text-ui-sm text-foreground-subtle">
                    {result.snippet}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {results.length === 0 && view?.summary ? (
          <p className="whitespace-pre-wrap text-ui-sm text-foreground-subtle">{view.summary}</p>
        ) : null}
      </div>
    ) : null;
  const primaryText = (
    <span className="truncate">
      {query
        ? intl.formatMessage({ id: "chat.toolCall.web.searchQuery" }, { query })
        : intl.formatMessage({ id: "chat.toolCall.web.searchNoQuery" })}
      {!context.isRunning && results.length > 0 ? (
        <span className="text-foreground-subtlest">
          {" · "}
          {intl.formatMessage(
            {
              id:
                results.length === 1
                  ? "chat.toolCall.web.resultCount.one"
                  : "chat.toolCall.web.resultCount.other",
            },
            { count: String(results.length) },
          )}
        </span>
      ) : null}
      {backend ? (
        <span className="text-foreground-subtlest" data-testid="web-search-backend">
          {" · "}
          {intl.formatMessage({ id: "chat.toolCall.web.searchBackend" }, { backend })}
        </span>
      ) : null}
    </span>
  );
  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={SEARCH_ICON}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen}
      kindLabel={
        context.kindLabelOverride ??
        intl.formatMessage({
          id: context.isRunning ? "chat.toolCall.web.searching" : "chat.toolCall.web.searched",
        })
      }
      sourceLabel={context.sourceLabel}
      primaryText={primaryText}
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}

function WebFetchCard(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;
  const openLink = useOpenWebLink();
  const view = useMemo(
    () =>
      parseWebFetchOutput(
        toolCall.input,
        toolCall.status === "completed" ? toolCall.output : undefined,
      ),
    [toolCall.input, toolCall.output, toolCall.status],
  );
  const url = view.finalUrl ?? view.url ?? "";
  const host = view.host ?? readUrlHost(url) ?? url;
  const label = context.isRunning
    ? intl.formatMessage({ id: "chat.toolCall.web.fetching" }, { target: host })
    : intl.formatMessage({ id: "chat.toolCall.web.fetched" }, { target: view.title ?? host });
  const facts = [
    view.status !== undefined ? `HTTP ${view.status}` : null,
    view.contentType ?? null,
    view.bytes !== undefined ? formatBytes(view.bytes) : null,
  ].filter((fact): fact is string => fact !== null);
  const content =
    url || view.excerpt ? (
      <div className="flex flex-col gap-1.5 pl-6 text-ui-sm" data-testid="web-fetch-details">
        {url ? (
          <WebLink url={url} onOpen={openLink}>
            {url}
          </WebLink>
        ) : null}
        {facts.length > 0 ? (
          <span className="text-ui-xs text-foreground-subtlest">{facts.join(" · ")}</span>
        ) : null}
        {view.excerpt ? (
          <p className="line-clamp-6 whitespace-pre-wrap break-words text-foreground-subtle">
            {view.excerpt}
          </p>
        ) : null}
      </div>
    ) : null;
  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={FETCH_ICON}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen}
      kindLabel={context.kindLabelOverride ?? label}
      sourceLabel={context.sourceLabel}
      primaryText={
        view.title && host ? <span className="truncate text-foreground-subtlest">{host}</span> : ""
      }
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}

export function WebToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const kind = resolveWebToolKind(toolCall.toolName ?? toolCall.kind);
  return (
    <>
      {kind === "fetch" ? <WebFetchCard {...context} /> : <WebSearchCard {...context} />}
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
