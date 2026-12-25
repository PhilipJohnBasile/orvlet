// Project-menu entries added by task triage (specs/sidebar-organization.md): Archive all tasks in
// this project, Archive inactive tasks, and the remote host color, plus the host color chip.
import { Archive, ArchiveRestore, Palette } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { INACTIVE_TASK_DAYS } from "@/sidebar-tasks/bulkTaskActions.js";
import { archiveProjectTasks, type ProjectArchiveKind } from "@/sidebar-tasks/projectArchive.js";
import { HOST_COLOR_CHOICES, resolveHostColorKey, useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { TaskGroupColorDot } from "@/workspace-grouped-tasks/colors.js";

interface ProjectScope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: unknown;
  label: string;
}

export function ProjectTriageMenuItems({ project }: { project: ProjectScope }) {
  const { intl } = useOrvletIntl();
  const services = useWorkspaceServices(
    project.workspacePath,
    project.remoteSessionId,
    project.workspaceIdentity,
    project.remoteTarget,
  );
  const actions = useSidebarTaskActions();
  const hostKey = resolveHostColorKey(project.workspaceIdentity);
  const hostColor = useTaskDecorationsStore((state) => (hostKey ? state.hostColors[hostKey] : undefined));
  const setHostColor = useTaskDecorationsStore((state) => state.setHostColor);

  const archiveScope = async (kind: ProjectArchiveKind) => {
    const outcome = await archiveProjectTasks({
      kind,
      project,
      now: Date.now(),
      // The whole project, not only the loaded page; listTasks excludes pinned and archived tasks.
      listTasks: () =>
        services.orvletTaskService
          .listTasks({
            workspacePath: project.workspacePath,
            ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
          })
          .catch((error: unknown) => {
            logger.warn("[SidebarTasks] Could not list project tasks", {
              message: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }),
      archiveTargets: actions.archiveTargets,
      describe: (scopeKind, count, label) => ({
        title: intl.formatMessage(
          { id: scopeKind === "all" ? "workspaceSidebar.archiveAllTitle" : "workspaceSidebar.archiveInactiveTitle" },
          { count: String(count), project: label },
        ),
        description: intl.formatMessage(
          {
            id: scopeKind === "all"
              ? "workspaceSidebar.archiveAllDescription"
              : "workspaceSidebar.archiveInactiveDescription",
          },
          { days: String(INACTIVE_TASK_DAYS) },
        ),
      }),
    });
    if (outcome === "list-failed") {
      toast(intl.formatMessage({ id: "taskList.archiveFailed" }));
    } else if (outcome === "empty") {
      toast(intl.formatMessage({ id: "workspaceSidebar.archiveScopeEmpty" }));
    }
  };

  return (
    <>
      <DropdownMenuItem data-testid="workspace-archive-all" onSelect={() => void archiveScope("all")}>
        <Archive className="h-3.5 w-3.5" />
        {intl.formatMessage({ id: "workspaceSidebar.archiveAllInProject" })}
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="workspace-archive-inactive" onSelect={() => void archiveScope("inactive")}>
        <ArchiveRestore className="h-3.5 w-3.5" />
        {intl.formatMessage({ id: "workspaceSidebar.archiveInactiveInProject" }, { days: String(INACTIVE_TASK_DAYS) })}
      </DropdownMenuItem>
      {hostKey ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="workspace-host-color">
            <Palette className="h-3.5 w-3.5" />
            {intl.formatMessage({ id: "workspaceSidebar.hostColor" })}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-40">
            {HOST_COLOR_CHOICES.map((color) => (
              <DropdownMenuItem key={color} onSelect={() => setHostColor(hostKey, color)}>
                <TaskGroupColorDot color={color} />
                {intl.formatMessage({ id: `taskGroup.color.${color}` })}
                {hostColor === color ? <span className="ml-auto text-foreground-subtle">✓</span> : null}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setHostColor(hostKey, null)}>
              {intl.formatMessage({ id: "workspaceSidebar.hostColorNone" })}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      <DropdownMenuSeparator />
    </>
  );
}
