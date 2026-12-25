// Project menu entries for local projects: Instructions & knowledge (specs/project-knowledge.md),
// New task from recipe (specs/recipes.md), Import task (specs/task-bundles.md), Check out pull
// request (specs/github.md) and Runner tasks (specs/cloud-runner-sessions.md). Remote projects show
// none of them.
import { BookOpenText, FileInput, GitPullRequest, ScrollText, Server, Wallet, Workflow } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import {
  isLocalAuthoringTarget,
  requestProjectAuthoring,
  type ProjectAuthoringRequest,
} from "@/project-authoring/projectAuthoringRequests.js";

export function ProjectAuthoringMenuItems({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  hasRemoteTarget = false,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  hasRemoteTarget?: boolean;
}) {
  if (hasRemoteTarget || !isLocalAuthoringTarget({ workspaceIdentity, remoteSessionId: remoteSessionId ?? null })) {
    return null;
  }
  const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const open = (request: ProjectAuthoringRequest) => {
    if (!requestProjectAuthoring(request)) toast("Open a project window to use this.", { variant: "warning" });
  };
  return (
    <>
      <DropdownMenuItem data-testid="project-menu-knowledge" onSelect={() => open({ kind: "knowledge", target })}>
        <BookOpenText className="h-3.5 w-3.5" />
        Instructions &amp; knowledge…
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="project-menu-recipe" onSelect={() => open({ kind: "recipe-launch", target })}>
        <ScrollText className="h-3.5 w-3.5" />
        New task from recipe…
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="project-menu-import-task" onSelect={() => open({ kind: "import-task", target })}>
        <FileInput className="h-3.5 w-3.5" />
        Import task…
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="project-menu-checkout-pr" onSelect={() => open({ kind: "checkout-pr", target })}>
        <GitPullRequest className="h-3.5 w-3.5" />
        Check out pull request…
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="project-menu-multi-repository-migration"
        onSelect={() => open({ kind: "multi-repository-migration", target, ...(remoteSessionId ? { remoteSessionId } : {}) })}
      >
        <Workflow className="h-3.5 w-3.5" />
        Multi-repository migration…
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="project-menu-runner-tasks" onSelect={() => open({ kind: "runner-tasks", target })}>
        <Server className="h-3.5 w-3.5" />
        Runner tasks…
      </DropdownMenuItem>
      {/* specs/personal-finance-workspace.md "Desktop dashboard"; the data is not the project's. */}
      <DropdownMenuItem data-testid="project-menu-finance-dashboard" onSelect={() => open({ kind: "finance-dashboard", target })}>
        <Wallet className="h-3.5 w-3.5" />
        Finances…
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}
