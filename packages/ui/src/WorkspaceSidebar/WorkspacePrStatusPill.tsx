import { memo } from "react";
import { GitPullRequestIcon } from "lucide-react";
import { resolvePullRequestWatchWorkspaceKey } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { resolveWorkspacePrStatusPill } from "@/WorkspaceSidebar/prStatusPillModel.js";

function WorkspacePrStatusPillImpl({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
}) {
  const watches = usePullRequestWatchStore((state) => state.watches);
  const workspaceKey = resolvePullRequestWatchWorkspaceKey({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });
  const pill = resolveWorkspacePrStatusPill(watches, workspaceKey);
  if (!pill) return null;

  return (
    <span
      data-testid="workspace-pr-status-pill"
      data-pr-tone={pill.tone}
      title={`PR #${pill.prNumber}: ${pill.label}`}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-ui-xs font-medium leading-none",
        pill.tone === "ready" && "bg-success/15 text-success",
        pill.tone === "failing" && "bg-destructive/15 text-destructive",
        pill.tone === "waiting" && "bg-surface-hover text-foreground-subtle",
      )}
    >
      <GitPullRequestIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span>{pill.label}</span>
    </span>
  );
}

export const WorkspacePrStatusPill = memo(WorkspacePrStatusPillImpl);
