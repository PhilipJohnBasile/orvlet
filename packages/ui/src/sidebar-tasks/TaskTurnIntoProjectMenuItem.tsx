// "Turn into project" for a task without a project (specs/turn-into-project.md).
import { FolderPlus } from "lucide-react";
import { ContextMenuItem } from "@/components/ui/context-menu.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";

export async function turnNoProjectFolderIntoProject(options: {
  workspacePath: string;
  initializeGit: boolean;
  services: ReturnType<typeof useServices>;
  promoteTab: (workspacePath: string) => boolean;
}): Promise<{ promoted: boolean; gitMessage?: string }> {
  const { workspacePath, initializeGit, services, promoteTab } = options;
  await services.fileService.promoteConversationWorkspace({ path: workspacePath });
  const promoted = promoteTab(workspacePath);
  if (!initializeGit) return { promoted };
  const result = await services.gitService.initializeRepository({ workspacePath });
  return { promoted, gitMessage: result.message };
}

export function TaskTurnIntoProjectMenuItem({ workspacePath }: { workspacePath: string }) {
  const { intl } = useOrvletIntl();
  const services = useServices();
  const tabStore = useTabStoreApi();
  const onSelect = async () => {
    let initializeGit = false;
    const confirmed = await useConfirmDialogStore.getState().requestConfirmation({
      title: intl.formatMessage({ id: "taskList.turnIntoProject.title" }),
      description: intl.formatMessage({ id: "taskList.turnIntoProject.description" }),
      confirmLabel: intl.formatMessage({ id: "taskList.turnIntoProject.confirm" }),
      testId: "turn-into-project-dialog",
      checkbox: {
        label: intl.formatMessage({ id: "taskList.turnIntoProject.initializeGit" }),
        onCheckedChange: (checked) => {
          initializeGit = checked;
        },
      },
    });
    if (!confirmed) return;
    try {
      await turnNoProjectFolderIntoProject({
        workspacePath,
        initializeGit,
        services,
        promoteTab: tabStore.getState().promoteConversationWorkspace,
      });
    } catch (error) {
      logger.error("[TaskTurnIntoProject] failed", { error });
    }
  };
  return (
    <ContextMenuItem data-testid="task-turn-into-project" onSelect={() => void onSelect()}>
      <FolderPlus className="size-4" />
      {intl.formatMessage({ id: "taskList.turnIntoProject" })}
    </ContextMenuItem>
  );
}
