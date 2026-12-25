// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Attention switcher palette (specs/attention-switcher.md): tasks that need input, failed, have an
// unseen result or still run, in every project this window knows, grouped by project.
import { useEffect, useMemo, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { SearchIcon } from "lucide-react";
import { Command, CommandDialog, CommandGroup, CommandItem, CommandList } from "@/components/ui/command.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildAttentionSwitcherGroups,
  listStuckTasks,
  type AttentionSwitcherLevel,
  type AttentionSwitcherTask,
} from "@/lib/attentionSwitcher.js";
import { useAttentionSwitcherStore } from "@/lib/attentionSwitcherStore.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { mapSessionSummaryToTaskMeta } from "@/v4/mapSessionSummaryToTaskMeta.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import type { OrvletTaskMeta } from "@orvlet/shared";

function projectLabelOf(task: { workspacePath: string; workspaceIdentity?: string }): string {
  const path = task.workspacePath.replace(/[\\/]+$/u, "");
  return path.split(/[\\/]/u).at(-1) || task.workspaceIdentity || path;
}

/** Sessions-index rows (running, failed, waiting) merged over the task cache (unread, titles). */
function collectSwitcherTasks(cache: Readonly<Record<string, OrvletTaskMeta>>): OrvletTaskMeta[] {
  const merged = new Map<string, OrvletTaskMeta>();
  for (const task of Object.values(cache)) merged.set(buildTaskEntityKey(task), task);
  for (const index of listLiveSessionsIndexes()) {
    for (const summary of index.sessions) {
      const probe = { taskId: summary.sessionId, workspacePath: index.workspacePath, workspaceIdentity: index.workspaceIdentity };
      const key = buildTaskEntityKey(probe);
      const mapped = mapSessionSummaryToTaskMeta(summary, {
        workspacePath: index.workspacePath,
        ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
        ...(merged.get(key) ? { previous: merged.get(key) as OrvletTaskMeta } : {}),
      });
      merged.set(key, mapped);
    }
  }
  return [...merged.values()];
}

const LEVEL_TONE: Record<AttentionSwitcherLevel, string> = {
  "needs-input": "text-warning",
  error: "text-danger",
  unread: "text-info",
  running: "text-foreground-subtle",
};

export function AttentionSwitcher({
  onSelectTask,
}: {
  onSelectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const open = useAttentionSwitcherStore((state) => state.open);
  const setOpen = useAttentionSwitcherStore((state) => state.setOpen);
  const cache = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    setQuery("");
    return observeAllSessionsIndexes(() => setRevision((value) => value + 1));
  }, [open]);
  const groups = useMemo(
    () => (open ? buildAttentionSwitcherGroups(collectSwitcherTasks(cache), { projectLabel: projectLabelOf, query }) : []),
    // revision: the registry changed; the sessions indexes are read through listLiveSessionsIndexes().
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [cache, open, query, revision],
  );
  const stuckTasks = useMemo(() => listStuckTasks(groups), [groups]);
  const choose = (task: AttentionSwitcherTask) => {
    setOpen(false);
    onSelectTask(task.workspacePath, task.taskId, task.workspaceIdentity);
  };
  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      showCloseButton
      title={intl.formatMessage({ id: "attentionSwitcher.title" })}
      description={intl.formatMessage({ id: "attentionSwitcher.hint" })}
    >
      <Command
        shouldFilter={false}
        loop
        label={intl.formatMessage({ id: "attentionSwitcher.title" })}
        data-testid="attention-switcher"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setOpen(false);
          }
        }}
      >
        <div className="border-b border-border px-2 pt-2 pb-2">
          <div className="flex h-8 items-center gap-2 rounded-lg border border-input-border bg-input px-2.5">
            <SearchIcon className="size-4 shrink-0 text-foreground-subtlest" />
            <CommandPrimitive.Input
              value={query}
              onValueChange={setQuery}
              placeholder={intl.formatMessage({ id: "attentionSwitcher.filter" })}
              className="min-w-0 flex-1 bg-transparent text-ui-base leading-5 text-foreground outline-none placeholder:text-foreground-subtlest"
            />
          </div>
        </div>
        <CommandList className="max-h-96">
          {stuckTasks.length > 0 ? (
            <CommandGroup heading={`Stuck or held (${stuckTasks.length})`} data-testid="attention-switcher-stuck">
              {stuckTasks.map((task) => (
                <CommandItem key={`stuck:${task.key}`} value={`stuck:${task.key}`} onSelect={() => choose(task)}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{task.title || intl.formatMessage({ id: "taskList.untitled" })}</span>
                    <span className="block text-ui-xs text-warning" data-testid="attention-switcher-stuck-note">{task.stuck?.text}</span>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}
          {groups.length === 0 ? (
            <div className="px-4 py-5 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: query.trim() ? "attentionSwitcher.noMatches" : "attentionSwitcher.empty" })}
            </div>
          ) : (
            groups.map((group) => (
              <CommandGroup key={group.projectKey} heading={group.projectLabel}>
                {group.tasks.map((task) => (
                  <CommandItem key={task.key} value={task.key} onSelect={() => choose(task)}>
                    <span className="min-w-0 flex-1 truncate">{task.title || intl.formatMessage({ id: "taskList.untitled" })}</span>
                    {task.stuck ? <span className="shrink-0 text-ui-xs text-warning">{task.stuck.kind === "stuck" ? "STUCK" : "Held"} {task.stuck.minutes} min</span> : null}
                    <span className={`shrink-0 text-ui-xs ${LEVEL_TONE[task.level]}`}>
                      {intl.formatMessage({ id: `attentionSwitcher.level.${task.level}` })}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))
          )}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
