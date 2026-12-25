// Header control for the task's linked pull requests (row 3048): the summary (`#12`, `#12 +2`,
// `Stack of 3`) opens the panel. Reads the Host's list when the task changes; GitHub is read only when
// the panel's Refresh is used.
import { GitPullRequestIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { summarizeLinkedPullRequests, type LinkedPullRequestsView, type PullRequestLink } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Button } from "@/components/ui/button.js";
import { useGitWorkbenchResource } from "@/git-graph/useGitWorkbenchResource.js";
import { LinkedPullRequestsPanel } from "./LinkedPullRequestsPanel.js";

export function LinkedPullRequestsControl({
  workspacePath,
  workspaceIdentity,
  taskId,
  detected,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  taskId: string;
  detected?: readonly PullRequestLink[];
}) {
  const identity = workspaceIdentity ?? undefined;
  const load = useCallback(
    (service: IGitService, path: string, id?: string): Promise<LinkedPullRequestsView> =>
      service
        .listLinkedPullRequests({ workspacePath: path, taskId, ...(id ? { workspaceIdentity: id } : {}), ...(detected ? { detected } : {}) })
        .then((result) => {
          if (!result.ok) throw new Error(result.error.message);
          return result.value;
        }),
    [detected, taskId],
  );
  const resource = useGitWorkbenchResource<LinkedPullRequestsView>(workspacePath, load, identity);
  const [errors, setErrors] = useState<string[]>([]);
  const view = { ...(resource.data ?? { links: [], stacks: [], singles: [], allEnded: false }), errors };
  const target = (id?: string) => ({ taskId, ...(id ? { workspaceIdentity: id } : {}) });
  const act = async (call: (service: IGitService, path: string, id?: string) => ReturnType<IGitService["linkPullRequest"]>) => {
    const next = await resource.run(
      async (service, path, id) => {
        const result = await call(service, path, id);
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      },
      () => "",
    );
    // The reload that follows a change re-reads the saved list; the read errors belong to this refresh only.
    setErrors(next?.errors ?? []);
    return Boolean(next);
  };
  const summary = summarizeLinkedPullRequests(view.links);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost-muted"
          size="sm"
          data-testid="linked-pull-requests-button"
          aria-label={summary ? `Linked pull requests: ${summary}` : "Linked pull requests"}
          title="Linked pull requests"
          className={summary ? "gap-1 px-1.5" : "hidden gap-1 px-1.5 @min-[1160px]/workspace-header:inline-flex"}
        >
          <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
          <span className="text-ui-sm">{summary || "PRs"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto">
        <LinkedPullRequestsPanel
          view={view}
          busy={resource.busy || resource.loading}
          error={resource.error}
          onLink={(reference) =>
            act((service, path, id) => service.linkPullRequest({ workspacePath: path, ...target(id), reference }))
          }
          onUnlink={(key) => void act((service, path, id) => service.unlinkPullRequest({ workspacePath: path, ...target(id), key }))}
          onRefresh={() =>
            void act((service, path, id) => service.refreshLinkedPullRequests({ workspacePath: path, ...target(id), trigger: "manual" }))
          }
        />
      </PopoverContent>
    </Popover>
  );
}
