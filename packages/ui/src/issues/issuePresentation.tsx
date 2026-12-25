// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Presentation helpers for the Unified Issues Hub obeying DESIGN.md typography & color tokens.
import type {
  IssueScopeRole,
  IssueState,
  IssueTrackerKind,
} from "@orvlet/shared/unified-issues";
import { CircleCheckIcon, CircleDotIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";

const TRACKER_NAMES: Record<IssueTrackerKind, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  forgejo: "Forgejo",
  gitea: "Gitea",
  "azure-devops": "Azure DevOps",
  linear: "Linear",
};

export function issueTrackerLabel(tracker: IssueTrackerKind): string {
  return TRACKER_NAMES[tracker] ?? tracker;
}

export function issueScopeRoleLabel(role?: IssueScopeRole): string | null {
  switch (role) {
    case "upstream":
      return "Upstream";
    case "fork":
      return "Fork";
    case "standalone":
      return "Linear";
    case "external":
      return "External";
    default:
      return null;
  }
}

export function issueStateLabel(state: IssueState): string {
  const trimmed = state.name.trim();
  if (!trimmed) return state.category === "closed" ? "Closed" : "Open";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function issueReadOnlyNotice(role?: IssueScopeRole): string {
  if (role === "upstream") {
    return "Read-only upstream repository. You can inspect this issue, but comments and state changes are disabled.";
  }
  return "Read-only external repository. This issue is outside the project's writable scopes.";
}

export function IssueStateIndicator({
  state,
  className,
}: {
  state: IssueState;
  className?: string;
}) {
  const closed = state.category === "closed";
  const Icon = closed ? CircleCheckIcon : CircleDotIcon;
  return (
    <span
      data-issue-state-category={state.category}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-ui-sm font-medium",
        closed ? "text-foreground-subtle" : "text-success",
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{issueStateLabel(state)}</span>
    </span>
  );
}
