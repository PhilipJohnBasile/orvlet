// Specs tree (specs/spec-graph.md): the read-only view of the graph as a parent tree, drawn from a
// hook result. It reads nothing itself and never writes; selecting a row only asks to open the file.
import { useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, FileTextIcon, RefreshCwIcon } from "lucide-react";
import { buildSpecTreeRows, type SpecGraphNodeView, type SpecGraphView } from "@orvlet/shared/spec-graph-view";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { SpecGraphLoadState } from "./useSpecGraph.js";

export interface SpecsTreeViewProps {
  state: SpecGraphLoadState;
  /** The service is missing on this Host. */
  unsupported?: boolean;
  /** The workspace is remote and not shown. */
  remote?: boolean;
  onReload(): void;
  onOpenFile(path: string): void;
}

const PROBLEM_LABEL = {
  "dangling-link": "specs.badge.dangling",
  "duplicate-id": "specs.badge.duplicate",
  "parent-cycle": "specs.badge.cycle",
} as const;

function SpecRow({
  node,
  depth,
  hasChildren,
  expanded,
  onToggle,
  onOpen,
}: {
  node: SpecGraphNodeView;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  onToggle(): void;
  onOpen(): void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <li
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      data-testid="specs-row"
      data-spec-id={node.id}
      className="flex items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-surface"
      style={{ paddingLeft: `${depth * 16 + 4}px` }}
    >
      {hasChildren ? (
        <button
          type="button"
          className="inline-flex size-5 shrink-0 items-center justify-center text-foreground-subtle"
          aria-label={intl.formatMessage({ id: expanded ? "specs.collapse" : "specs.expand" }, { title: node.title })}
          data-testid="specs-toggle"
          onClick={onToggle}
        >
          {expanded ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
        </button>
      ) : (
        <span className="inline-block size-5 shrink-0" aria-hidden="true" />
      )}
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        title={node.path}
        aria-label={intl.formatMessage({ id: "specs.open" }, { title: node.title })}
        data-testid="specs-open"
        onClick={onOpen}
      >
        <FileTextIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <span className="min-w-0 truncate text-ui-sm text-foreground">{node.title}</span>
        <span className="min-w-0 shrink truncate font-mono text-ui-xs text-foreground-subtle">{node.id}</span>
      </button>
      <Badge variant="outline" data-testid="specs-type">
        {node.type}
      </Badge>
      {node.implicit ? (
        <Badge variant="secondary" data-testid="specs-implicit" title={intl.formatMessage({ id: "specs.implicit" })}>
          {intl.formatMessage({ id: "specs.implicit" })}
        </Badge>
      ) : null}
      {node.problems.map((problem) => (
        <Badge
          key={`${problem.kind}:${problem.detail}`}
          variant="destructive"
          data-testid="specs-problem"
          data-problem={problem.kind}
          title={problem.detail}
        >
          {intl.formatMessage({ id: PROBLEM_LABEL[problem.kind] })}
        </Badge>
      ))}
    </li>
  );
}

function Summary({ view }: { view: SpecGraphView }) {
  const { intl } = useOrvletIntl();
  const { counts } = view;
  const clean = counts.danglingLinks + counts.duplicateIds + counts.parentCycles === 0;
  return (
    <div className="space-y-0.5 border-b border-border px-3 py-2 text-ui-sm text-foreground-subtle" data-testid="specs-summary">
      <div>{intl.formatMessage({ id: "specs.summary" }, { count: view.nodeCount, implicit: view.implicitCount })}</div>
      <div className={cn(!clean && "text-destructive")} data-testid="specs-problem-summary">
        {clean
          ? intl.formatMessage({ id: "specs.problems.valid" })
          : intl.formatMessage(
              { id: "specs.problems.summary" },
              { dangling: counts.danglingLinks, duplicates: counts.duplicateIds, cycles: counts.parentCycles },
            )}
      </div>
      {view.truncated ? <div>{intl.formatMessage({ id: "specs.truncated" }, { shown: view.nodes.length })}</div> : null}
    </div>
  );
}

export function SpecsTreeView({ state, unsupported, remote, onReload, onOpenFile }: SpecsTreeViewProps) {
  const { intl } = useOrvletIntl();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState("");
  const view = state.status === "ready" && state.result.state === "ready" ? state.result.view : null;
  const rows = useMemo(() => (view ? buildSpecTreeRows(view, expanded, filter) : []), [view, expanded, filter]);

  let message: string | null = null;
  if (unsupported) message = intl.formatMessage({ id: "specs.unsupported" });
  else if (remote) message = intl.formatMessage({ id: "specs.remote" });
  else if (state.status === "loading") message = intl.formatMessage({ id: "specs.loading" });
  else if (state.status === "error") message = intl.formatMessage({ id: "specs.failed" });
  else if (state.result.state === "unavailable") {
    message = intl.formatMessage({
      id: state.result.reason === "remote" ? "specs.remote" : state.result.reason === "no-workspace" ? "specs.noWorkspace" : "specs.failed",
    });
  }

  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="specs-pane">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="min-w-0 flex-1 text-ui-base font-semibold text-foreground">{intl.formatMessage({ id: "specs.title" })}</h2>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={intl.formatMessage({ id: "specs.refresh" })}
          data-testid="specs-refresh"
          disabled={Boolean(unsupported || remote) || state.status === "loading"}
          onClick={onReload}
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {message ? (
        <p className="px-3 py-3 text-ui-sm text-foreground-subtle" role={state.status === "error" ? "alert" : "status"} data-testid="specs-message">
          {message}
        </p>
      ) : null}
      {view ? (
        <>
          <Summary view={view} />
          <div className="shrink-0 border-b border-border px-3 py-2">
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder={intl.formatMessage({ id: "specs.filter.placeholder" })}
              aria-label={intl.formatMessage({ id: "specs.filter" })}
              data-testid="specs-filter"
            />
          </div>
          {view.nodes.length === 0 ? (
            <p className="px-3 py-3 text-ui-sm text-foreground-subtle" role="status" data-testid="specs-empty">
              {intl.formatMessage({ id: "specs.empty" })}
            </p>
          ) : rows.length === 0 ? (
            <p className="px-3 py-3 text-ui-sm text-foreground-subtle" role="status" data-testid="specs-no-matches">
              {intl.formatMessage({ id: "specs.noMatches" })}
            </p>
          ) : (
            <ul role="tree" className="min-h-0 flex-1 overflow-auto px-2 py-1" data-testid="specs-tree">
              {rows.map((row) => (
                <SpecRow
                  key={row.node.id}
                  node={row.node}
                  depth={row.depth}
                  hasChildren={row.hasChildren}
                  expanded={row.expanded}
                  onToggle={() => toggle(row.node.id)}
                  onOpen={() => onOpenFile(row.node.path)}
                />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
