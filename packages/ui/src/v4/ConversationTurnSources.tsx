// Per-turn "Sources" footer: the URLs the turn's web searches returned or fetched
// (specs/conversation-actions.md "Web search and web fetch results"). No favicon is downloaded.
import { GlobeIcon } from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { collectTurnWebSources, type WebSource } from "@/ToolCallBlocks/renderers/webResults.js";
import { useOpenWebLink, WebLink } from "@/ToolCallBlocks/renderers/web.js";

const COLLAPSED_SOURCE_COUNT = 4;

/** Sources of a turn's rows (tool call rows only). */
export function collectConversationTurnSources(rows: readonly ConversationRow[]): WebSource[] {
  return collectTurnWebSources(
    rows.flatMap((row) =>
      row.kind === "toolCall"
        ? [
            {
              toolName: row.toolName,
              input: row.input,
              output: row.output?.text,
              status: row.status,
            },
          ]
        : [],
    ),
  );
}

export const ConversationTurnSources = memo(function ConversationTurnSources({
  rows,
  turnId,
  onOpenBrowserUrl,
}: {
  rows: readonly ConversationRow[];
  turnId: string;
  onOpenBrowserUrl?: (url: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const [expanded, setExpanded] = useState(false);
  const sources = useMemo(() => collectConversationTurnSources(rows), [rows]);
  const openLink = useOpenWebLink(onOpenBrowserUrl);
  if (sources.length === 0) return null;
  const visible = expanded ? sources : sources.slice(0, COLLAPSED_SOURCE_COUNT);
  const hiddenCount = sources.length - visible.length;
  return (
    <section
      aria-label={intl.formatMessage({ id: "chat.sources.title" })}
      data-testid={`v4-turn-sources-${turnId}`}
      className="flex flex-col gap-1.5"
    >
      <h4 className="text-ui-sm font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "chat.sources.title" })}
      </h4>
      <ol className="flex flex-wrap gap-1.5">
        {visible.map((source, index) => (
          <li
            key={source.url}
            className="flex min-w-0 max-w-72 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-ui-sm"
          >
            <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
              {index + 1}
            </span>
            <GlobeIcon aria-hidden className="size-3 shrink-0 text-foreground-subtlest" />
            <WebLink url={source.url} onOpen={openLink}>
              {source.title ?? source.host ?? source.url}
            </WebLink>
            {source.title && source.host ? (
              <span className="shrink-0 truncate text-ui-xs text-foreground-subtlest">
                {source.host}
              </span>
            ) : null}
          </li>
        ))}
        {hiddenCount > 0 ? (
          <li>
            <button
              type="button"
              className="rounded-md px-2 py-1 text-ui-sm text-foreground-subtle hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              onClick={() => setExpanded(true)}
            >
              {intl.formatMessage({ id: "chat.sources.more" }, { count: String(hiddenCount) })}
            </button>
          </li>
        ) : null}
      </ol>
    </section>
  );
});
