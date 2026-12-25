// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The header of a project's Settled shelf in the sidebar (specs/worktrees.md, "Settled shelf"). The settled
// rows follow it when it is expanded; collapsing hides them without closing or deleting anything.
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";

export function SettledShelfHeader({
  parentLabel,
  count,
  expanded,
  onToggle,
}: {
  parentLabel: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <li className="ml-4" data-testid="workspace-settled-shelf" data-expanded={String(expanded)} data-count={String(count)}>
      <button
        type="button"
        className="flex h-6 w-full items-center gap-1.5 rounded-md px-2 text-left text-ui-sm text-foreground-subtle hover:bg-surface-hover"
        aria-expanded={expanded}
        aria-label={`Settled workspaces of ${parentLabel}: ${count}`}
        onClick={onToggle}
        data-testid="workspace-settled-shelf-toggle"
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} aria-hidden />
        <span className="min-w-0 flex-1 truncate">Settled</span>
        <span className="shrink-0 tabular-nums">{count}</span>
      </button>
    </li>
  );
}
