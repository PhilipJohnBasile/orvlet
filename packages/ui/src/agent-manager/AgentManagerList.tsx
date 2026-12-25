// Agent Manager task list (specs/agent-manager.md): one listbox, grouped by project. Keyboard
// handling lives in the view; this component only renders and reports pointer selection.
import type { KeyboardEvent, Ref } from "react";
import type { AgentManagerGroupBy } from "@/agent-manager/agentManagerGrouping.js";
import {
  CircleCheck,
  CircleStop,
  ChevronRight,
  CircleX,
  GitBranch,
  LoaderCircle,
  MessageCircleQuestion,
  ShieldAlert,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import {
  formatAgentManagerDuration,
  type AgentManagerEntry,
  type AgentManagerGroup,
  type AgentManagerStatus,
} from "@/agent-manager/agentManagerModel.js";
import {
  agentManagerAccessibleLabel,
  agentManagerMetaParts,
  agentManagerStatusLabel,
  agentManagerTitle,
  type AgentManagerFormat,
} from "@/agent-manager/agentManagerText.js";

export function agentManagerOptionId(entryKey: string): string {
  // Entry keys contain NUL separators and paths; ids must be plain tokens.
  let hash = 0;
  for (let index = 0; index < entryKey.length; index += 1) {
    hash = (hash * 31 + entryKey.charCodeAt(index)) | 0;
  }
  return `agent-manager-entry-${(hash >>> 0).toString(36)}-${entryKey.length}`;
}

const STATUS_ICON: Record<AgentManagerStatus, typeof CircleCheck> = {
  approval: ShieldAlert,
  question: MessageCircleQuestion,
  running: LoaderCircle,
  failed: CircleX,
  stopped: CircleStop,
  done: CircleCheck,
};

const STATUS_COLOR: Record<AgentManagerStatus, string> = {
  approval: "text-interaction-confirmation-foreground",
  question: "text-interaction-confirmation-foreground",
  running: "text-foreground-subtle",
  failed: "text-destructive",
  stopped: "text-foreground-subtlest",
  done: "text-success",
};

export function AgentManagerStatusIcon({ status }: { status: AgentManagerStatus }) {
  const Icon = STATUS_ICON[status];
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-4 shrink-0",
        STATUS_COLOR[status],
        status === "running" && "animate-spin [animation-duration:2s]",
      )}
    />
  );
}

function EntryDetails({ entry, format, now }: { entry: AgentManagerEntry; format: AgentManagerFormat; now: number }) {
  const liveRuns = entry.workflowRuns.filter((run) => run.status === "running" || run.status === "pending");
  if (entry.subagents.length === 0 && liveRuns.length === 0) return null;
  return (
    <ul aria-hidden className="mt-1 flex flex-col gap-0.5 border-l border-border pl-2">
      {entry.subagents.map((subagent) => (
        <li key={subagent.childSessionId} className="flex min-w-0 gap-1.5 text-ui-sm text-foreground-subtle">
          <span className="shrink-0 font-medium text-foreground">{subagent.subagentType}</span>
          <span className="min-w-0 truncate">{subagent.title}</span>
          <span className="shrink-0 text-foreground-subtlest">
            {format(`agentManager.subagent.status.${subagent.status}`)}
            {subagent.startedAt ? ` · ${formatAgentManagerDuration(now - subagent.startedAt)}` : ""}
          </span>
        </li>
      ))}
      {liveRuns.map((run) => (
        <li key={run.runId} className="flex min-w-0 gap-1.5 text-ui-sm text-foreground-subtle">
          <span className="shrink-0 font-medium text-foreground">
            {run.name ?? format("agentManager.workflow.untitled")}
          </span>
          {run.currentPhase ? <span className="min-w-0 truncate">{run.currentPhase}</span> : null}
          <span className="shrink-0 text-foreground-subtlest">
            {format("agentManager.workflow.agentsWorking", { count: run.agentsWorking })}
          </span>
        </li>
      ))}
    </ul>
  );
}

function EntryRow({
  entry,
  projectLabel,
  groupBy,
  selected,
  format,
  now,
  onSelect,
  onOpen,
}: {
  entry: AgentManagerEntry;
  projectLabel: string;
  groupBy: AgentManagerGroupBy;
  selected: boolean;
  format: AgentManagerFormat;
  now: number;
  onSelect: (key: string) => void;
  onOpen: (entry: AgentManagerEntry) => void;
}) {
  // Row 3076: the header already names the project or provider, so the row does not repeat it.
  const meta = agentManagerMetaParts(format, entry, now, { hideProvider: groupBy === "provider" });
  const waiting = entry.status === "approval" || entry.status === "question";
  return (
    <div
      role="option"
      id={agentManagerOptionId(entry.key)}
      aria-selected={selected}
      aria-label={agentManagerAccessibleLabel(format, entry, projectLabel, now)}
      data-testid="agent-manager-entry"
      data-status={entry.status}
      onClick={() => onSelect(entry.key)}
      onDoubleClick={() => onOpen(entry)}
      className={cn(
        "flex cursor-default gap-2 rounded-lg px-2 py-1.5",
        selected ? "bg-selected ring-1 ring-border/70 dark:ring-0" : "hover:bg-hover",
      )}
    >
      <span className="pt-0.5">
        <AgentManagerStatusIcon status={entry.status} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
            {agentManagerTitle(format, entry)}
          </span>
          {groupBy !== "project" && entry.projectLabel ? (
            <span data-testid="agent-manager-entry-project" className="shrink-0 rounded-md bg-tag px-1.5 text-ui-xs text-foreground-subtle">
              {entry.projectLabel}
            </span>
          ) : null}
          <span
            className={cn(
              "inline-flex h-5 shrink-0 items-center rounded-full px-2 text-ui-xs font-medium",
              waiting
                ? "bg-interaction-confirmation-surface text-interaction-confirmation-foreground"
                : entry.status === "failed"
                  ? "bg-destructive/10 text-destructive"
                  : "bg-tag text-foreground-subtle",
            )}
          >
            {agentManagerStatusLabel(format, entry.status)}
          </span>
        </div>
        {meta.length > 0 ? (
          <div className="truncate text-ui-sm text-foreground-subtle">{meta.join(" · ")}</div>
        ) : null}
        <EntryDetails entry={entry} format={format} now={now} />
      </div>
    </div>
  );
}

export function AgentManagerList({
  groups,
  selectedKey,
  format,
  now,
  listRef,
  onSelect,
  onOpen,
  onKeyDown,
  groupBy = "project",
  collapsedKeys,
  onToggleGroup,
}: {
  groupBy?: AgentManagerGroupBy;
  /** Keys of the collapsed groups; their entries are not drawn. */
  collapsedKeys?: ReadonlySet<string>;
  onToggleGroup?: (key: string) => void;
  groups: readonly AgentManagerGroup[];
  selectedKey: string | null;
  format: AgentManagerFormat;
  now: number;
  listRef: Ref<HTMLDivElement>;
  onSelect: (key: string) => void;
  onOpen: (entry: AgentManagerEntry) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={listRef}
      role="listbox"
      tabIndex={0}
      aria-label={format("agentManager.listLabel")}
      aria-activedescendant={selectedKey ? agentManagerOptionId(selectedKey) : undefined}
      data-testid="agent-manager-list"
      onKeyDown={onKeyDown}
      className="flex flex-col gap-3 rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-ring"
    >
      {groups.map((group) => {
        const headingId = `${agentManagerOptionId(group.key)}-heading`;
        const collapsed = collapsedKeys?.has(group.key) === true;
        return (
          <div
            key={group.key}
            role="group"
            aria-labelledby={headingId}
            data-testid="agent-manager-group"
            data-group-by={groupBy}
            data-collapsed={String(collapsed)}
            data-count={String(group.entries.length)}
            className="flex flex-col gap-0.5"
          >
            <div id={headingId} className="flex min-w-0 items-center gap-2 px-2 py-1">
              <button
                type="button"
                tabIndex={-1}
                aria-expanded={!collapsed}
                aria-label={format("agentManager.group.toggle", { group: group.label, count: group.entries.length })}
                data-testid="agent-manager-group-toggle"
                onClick={() => onToggleGroup?.(group.key)}
                className="flex min-w-0 items-center gap-1 rounded text-left hover:text-foreground"
              >
                <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform", !collapsed && "rotate-90")} />
                <span data-testid="agent-manager-group-label" className="min-w-0 truncate text-ui-sm font-medium text-foreground-subtle">{group.label}</span>
              </button>
              <span data-testid="agent-manager-group-count" className="shrink-0 rounded-md bg-tag px-1.5 text-ui-xs text-foreground-subtle">
                {group.entries.length}
              </span>
              {group.isRemote ? (
                <span className="shrink-0 rounded-md bg-tag px-1.5 text-ui-xs text-foreground-subtle">
                  {format("agentManager.project.remote")}
                </span>
              ) : null}
              {group.branch ? (
                <span className="flex min-w-0 items-center gap-1 text-ui-xs text-foreground-subtlest">
                  <GitBranch aria-hidden className="size-3 shrink-0" />
                  <span className="truncate font-mono">{group.branch}</span>
                </span>
              ) : null}
            </div>
            {(collapsed ? [] : group.entries).map((entry) => (
              <EntryRow
                key={entry.key}
                entry={entry}
                projectLabel={entry.projectLabel ?? group.label}
                groupBy={groupBy}
                selected={entry.key === selectedKey}
                format={format}
                now={now}
                onSelect={onSelect}
                onOpen={onOpen}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}
