// Context section body of the Session info pane (specs/session-info-panel.md "Context"): the
// runtime's measured total, its breakdown and named contributors, and Compact now.
import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { formatWorkspaceContextPath } from "@/WorkspaceHeaderSections/workspaceContextPathFormat.js";
import {
  SESSION_CONTEXT_CATEGORY_FILL,
  formatPercent,
  formatTokenCount,
  type SessionContextDetailItem,
  type SessionContextView,
} from "./sessionInfoModel.js";

export function ContextSectionBody({
  view,
  compactDisabled,
  compacting,
  homePath,
  onCompact,
}: {
  view: SessionContextView | null;
  compactDisabled: boolean;
  compacting: boolean;
  homePath: string | undefined;
  onCompact: () => void;
}) {
  const [mcpOpen, setMcpOpen] = useState(false);
  const [deferredOpen, setDeferredOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  if (!view) {
    return <p className="text-ui-sm text-foreground-subtle">Context usage appears after the first reply.</p>;
  }
  const barLabel = view.categories.map((category) => `${category.label} ${formatPercent(category.percentOfWindow)}`).join(", ");
  return (
    <div className="flex flex-col gap-3" data-testid="session-info-context">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="text-ui-base font-medium text-foreground" data-testid="session-info-context-percent">
          {formatPercent(view.usedPercent)} used
        </span>
        <span className="ml-auto truncate font-mono text-ui-sm tabular-nums text-foreground-subtle">
          {formatTokenCount(view.usedTokens)} / {formatTokenCount(view.maxTokens)} tokens
        </span>
      </div>
      <div role="img" aria-label={`Context window: ${barLabel}`} className="flex h-2 w-full overflow-hidden rounded-sm bg-surface">
        {view.categories.map((category) => (
          <span
            key={category.id}
            className="h-full"
            style={{ width: `${category.percentOfWindow * 100}%`, backgroundColor: SESSION_CONTEXT_CATEGORY_FILL[category.id] }}
          />
        ))}
      </div>
      <ul className="flex flex-col gap-1" aria-label="Context breakdown" data-testid="session-info-context-breakdown">
        {view.categories.map((category) => (
          <li key={category.id} className="flex min-w-0 items-center gap-2 text-ui-sm" data-category={category.id}>
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-sm border border-border"
              style={{ backgroundColor: SESSION_CONTEXT_CATEGORY_FILL[category.id] }}
            />
            <span className="min-w-0 flex-1 truncate text-foreground-subtle">{category.label}</span>
            <span className="shrink-0 font-mono tabular-nums text-foreground">{formatTokenCount(category.tokens)}</span>
            <span className="w-10 shrink-0 text-right font-mono tabular-nums text-foreground-subtlest">
              {formatPercent(category.percentOfWindow)}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-ui-xs text-foreground-subtlest">
        {view.hasBreakdown
          ? "Parts are an estimated split of the measured total."
          : "The breakdown appears after the next reply."}
      </p>
      {view.mcpTools.length > 0 ? (
        <DetailDisclosure
          id="mcp-tools"
          title={`MCP tools · ${view.mcpTools.length}`}
          open={mcpOpen}
          onToggle={() => setMcpOpen((value) => !value)}
          items={view.mcpTools}
          homePath={homePath}
        />
      ) : null}
      {view.deferredTools.length > 0 ? (
        <DetailDisclosure
          id="deferred-tools"
          title={`Deferred tools · ${view.deferredTools.length}`}
          hint="Loaded on demand through ToolSearch; not in the context."
          open={deferredOpen}
          onToggle={() => setDeferredOpen((value) => !value)}
          items={view.deferredTools}
          homePath={homePath}
        />
      ) : null}
      {view.onDemandSkills.length > 0 ? (
        <DetailDisclosure
          id="on-demand-skills"
          title={`On-demand skills · ${view.onDemandSkills.length} · ${formatTokenCount(view.onDemandSkills.reduce((sum, item) => sum + item.tokens, 0))} tokens kept out`}
          hint="Their full instructions load only when the model asks; these are the tokens they would cost in every request."
          open={skillsOpen}
          onToggle={() => setSkillsOpen((value) => !value)}
          items={view.onDemandSkills}
          homePath={homePath}
        />
      ) : null}
      {view.memoryFiles.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="session-info-memory-files">
          <span className="text-ui-sm font-medium text-foreground-subtle">Memory files</span>
          <DetailList items={view.memoryFiles} homePath={homePath} />
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-2">
        {view.tokensUntilAutoCompact !== null ? (
          <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle" data-testid="session-info-until-compact">
            {formatTokenCount(view.tokensUntilAutoCompact)} tokens until auto-compact
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">Auto-compact is off</span>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="session-info-compact-now"
          disabled={compactDisabled}
          onClick={onCompact}
        >
          {compacting ? "Compacting…" : "Compact now"}
        </Button>
      </div>
    </div>
  );
}

export function DetailList({ items, homePath }: { items: readonly SessionContextDetailItem[]; homePath: string | undefined }) {
  return (
    <ul className="flex flex-col gap-0.5">
      {items.map((item) => (
        <li
          key={`${item.serverName ?? ""}:${item.path ?? ""}:${item.name}`}
          className="flex min-w-0 items-center gap-2 text-ui-sm"
          title={item.path ? formatWorkspaceContextPath(item.path, homePath) : undefined}
        >
          <span className="min-w-0 flex-1 truncate font-mono text-foreground">
            {item.serverName ? <span className="text-foreground-subtle">{item.serverName} · </span> : null}
            {item.path ? formatWorkspaceContextPath(item.path, homePath) : item.name}
          </span>
          <span className="shrink-0 font-mono tabular-nums text-foreground-subtle">{formatTokenCount(item.tokens)}</span>
        </li>
      ))}
    </ul>
  );
}

export function DetailDisclosure({
  id,
  title,
  hint,
  open,
  onToggle,
  items,
  homePath,
}: {
  id: string;
  title: string;
  hint?: string;
  open: boolean;
  onToggle: () => void;
  items: readonly SessionContextDetailItem[];
  homePath: string | undefined;
}) {
  const contentId = `session-info-${id}`;
  return (
    <div className="flex flex-col gap-1" data-testid={contentId}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId + "-list"}
        onClick={onToggle}
        className="flex h-6 items-center gap-1 self-start rounded-md px-1 text-ui-sm font-medium text-foreground-subtle hover:bg-hover"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        {title}
      </button>
      <div id={contentId + "-list"} hidden={!open} className="pl-3">
        {hint ? <p className="pb-1 text-ui-xs text-foreground-subtlest">{hint}</p> : null}
        {open ? <DetailList items={items} homePath={homePath} /> : null}
      </div>
    </div>
  );
}

