// The Overview of a lead task that runs worker threads (ledger row 1837): the threads waiting on
// approval, blocked, or with a PR to review, each with an Open button. Shown above the composer only
// while the lead has worker threads; the project's notifications (not one per thread) point here.
import { memo } from "react";
import { ClipboardList } from "lucide-react";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import {
  PROJECT_OVERVIEW_REASONS,
  PROJECT_OVERVIEW_REASON_LABEL,
  summarizeProjectOverview,
  type ProjectOverview,
} from "@/project-overview/projectOverviewModel.js";
import { useProjectOverview } from "@/project-overview/useProjectOverview.js";

export const ProjectOverviewPanel = memo(function ProjectOverviewPanel({
  overview,
  onOpenTask,
}: {
  overview: ProjectOverview;
  onOpenTask: (task: { taskId: string; workspacePath: string; workspaceIdentity?: string }) => void;
}) {
  if (overview.workerCount === 0) return null;
  const needing = overview.items.length;
  return (
    <section
      data-testid="project-overview"
      aria-label="Project overview"
      className="mb-3 w-full shrink-0 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground"
    >
      <header className="flex items-center gap-2">
        <ClipboardList className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <h3 className="min-w-0 flex-1 truncate font-medium">Overview</h3>
        <span className="text-ui-sm text-foreground-subtle" data-testid="project-overview-summary">
          {needing === 0
            ? `${overview.workerCount} thread${overview.workerCount === 1 ? "" : "s"}, none need you`
            : summarizeProjectOverview(overview)}
        </span>
      </header>
      {needing > 0 ? (
        <div className="mt-2 space-y-2">
          {PROJECT_OVERVIEW_REASONS.map((reason) =>
            overview.groups[reason].length === 0 ? null : (
              <div key={reason} data-testid="project-overview-group" data-reason={reason}>
                <h4 className="text-ui-sm font-medium text-foreground-subtle">
                  {PROJECT_OVERVIEW_REASON_LABEL[reason]} ({overview.groups[reason].length})
                </h4>
                <ul className="mt-1 space-y-1">
                  {overview.groups[reason].map((item) => (
                    <li key={item.taskId} className="flex items-center gap-2" data-testid="project-overview-item" data-task-id={item.taskId}>
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium">{item.title || "Untitled thread"}</span>
                        <span className="ml-2 text-ui-sm text-foreground-subtle">{item.detail}</span>
                      </span>
                      <button
                        type="button"
                        className="shrink-0 rounded-lg border border-border bg-secondary px-2 py-1 text-ui-sm text-secondary-foreground transition-colors hover:bg-accent"
                        data-testid="project-overview-open"
                        onClick={() =>
                          onOpenTask({
                            taskId: item.taskId,
                            workspacePath: item.workspacePath,
                            ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
                          })
                        }
                      >
                        Open
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      ) : null}
    </section>
  );
});

/** Mounted in the lead task's bottom dock; renders nothing for a task without worker threads. */
export const ProjectOverviewDock = memo(function ProjectOverviewDock({
  leadTaskId,
  workspacePath,
  workspaceIdentity,
}: {
  leadTaskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const overview = useProjectOverview({ leadTaskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
  return <ProjectOverviewPanel overview={overview} onOpenTask={(task) => requestOpenTaskForApproval(task)} />;
});
