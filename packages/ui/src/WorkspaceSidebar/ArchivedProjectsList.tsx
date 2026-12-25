// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// "Archived projects" under the project list (row 3039): archived projects are hidden from the list
// and every picker, keep all tasks and files, and come back with Restore.
import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import type { WorktreeProjectTabLike } from "@/git-action-menu/worktreeProjectModel.js";

interface ArchivedIntl {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
}

export function ArchivedProjectsList<T extends { tab: WorktreeProjectTabLike }>({
  entries,
  intl,
  onRestore,
}: {
  entries: readonly T[];
  intl: ArchivedIntl;
  onRestore: (tab: T["tab"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const { resolve } = useProjectDisplayNames();
  return (
    <div className="pb-3" data-testid="archived-projects" data-count={String(entries.length)}>
      <button
        type="button"
        className="flex h-6 w-full items-center gap-1.5 rounded-md px-2 text-left text-ui-sm text-foreground-subtle hover:bg-surface-hover"
        aria-expanded={open}
        data-testid="archived-projects-toggle"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{intl.formatMessage({ id: "workspaceSidebar.archivedProjects" })}</span>
        <span>{entries.length}</span>
      </button>
      {open ? (
        <ul className="mt-1 space-y-1">
          {entries.map((entry) => (
            <li
              key={entry.tab.id}
              className="flex items-center gap-2 px-2 text-ui-sm text-foreground-subtle"
              data-testid="archived-project-row"
            >
              <span className="min-w-0 flex-1 truncate" title={entry.tab.workspacePath}>
                {resolve(entry.tab, entry.tab.label)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="archived-project-restore"
                onClick={() => onRestore(entry.tab)}
              >
                {intl.formatMessage({ id: "workspaceSidebar.restoreProject" })}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
