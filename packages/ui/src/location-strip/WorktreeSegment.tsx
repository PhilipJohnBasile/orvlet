// The always-visible worktree segment of the location strip (row 2488, specs/location-strip.md "Worktree list").
// Shown only when Appearance → "Worktree list in the header" is "Always visible". It reads the list once when it
// appears and on a click of the caption; there is no polling.
import { useState } from "react";
import { canOpenWorktreeTasks } from "@/GitPaneWorktrees.js";
import { requestOpenWorktreeTask } from "@/git-action-menu/worktreeTaskEvents.js";
import { useGitWorktrees } from "@/git-action-menu/useGitWorktrees.js";
import { buildWorktreeSegment } from "@/location-strip/worktreeSegmentModel.js";

export function WorktreeSegment({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const worktrees = useGitWorktrees({ workspacePath, workspaceIdentity, enabled: true });
  const [open, setOpen] = useState(false);
  const view = worktrees.data ? buildWorktreeSegment(worktrees.data.worktrees) : null;
  if (!view) return null;
  const canOpenTask = canOpenWorktreeTasks(workspaceIdentity);
  return (
    <div data-location-segment="worktree" className="relative flex min-w-0 flex-col justify-center leading-none">
      <span className="truncate text-ui-sm text-foreground-subtle">Worktree</span>
      <button
        type="button"
        data-testid="location-worktree-toggle"
        aria-expanded={open}
        title={`${view.current} at ${view.currentPath}`}
        className="[app-region:no-drag] flex min-w-0 items-center gap-1 text-left text-ui-sm text-foreground-muted"
        onClick={() => {
          setOpen((value) => !value);
          if (!open) void worktrees.refresh();
        }}
      >
        <span className="truncate">{view.current}</span>
        {view.count ? <span className="shrink-0 text-foreground-subtle">· {view.count}</span> : null}
      </button>
      {open ? (
        <ul
          data-testid="location-worktree-list"
          className="[app-region:no-drag] absolute top-full left-0 z-20 mt-1 flex min-w-56 flex-col gap-1 rounded-md border border-border bg-background p-1 shadow-md"
        >
          {view.rows.map((row) => (
            <li key={row.path} data-testid="location-worktree-row" className="flex items-center gap-2 px-1.5 py-1 text-ui-sm">
              <span className="min-w-0 flex-1 truncate" title={row.path}>
                {row.label}
                {row.folder ? <span className="text-foreground-subtle"> · {row.folder}</span> : null}
              </span>
              {row.isCurrent ? <span className="text-foreground-subtle">This project</span> : null}
              {canOpenTask && row.canOpen ? (
                <button type="button" className="rounded-sm border border-border/60 px-1.5" onClick={() => { setOpen(false); requestOpenWorktreeTask({ worktreePath: row.path, fromWorkspaceKey: workspaceIdentity?.trim() || workspacePath }); }}>
                  Open
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
