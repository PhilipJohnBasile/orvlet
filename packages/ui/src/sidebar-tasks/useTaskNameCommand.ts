// `/name <title>` in the composer (specs/core-slash-commands.md, ledger row 2233): renames the
// open task through the same renameTask service as the rename dialog. No agent turn is started.
import { useCallback, useMemo } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { parseTaskNameCommand, TASK_NAME_COMMAND_MAX_TITLE } from "@/sidebar-tasks/taskNameCommand.js";
import type { LocalComposerCommandResult } from "@/v4/useCoreSlashCommands.js";

export function useTaskNameCommand(input: {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  cliSlashCommandNames: ReadonlySet<string>;
  renameTask: (args: {
    taskId: string;
    workspacePath: string;
    title: string;
    workspaceIdentity?: string;
  }) => Promise<unknown>;
}): { appCommands: AppSlashCommand[]; handleCommandText: (text: string) => LocalComposerCommandResult } {
  const { intl } = useOrvletIntl();
  const { renameTask, taskId, workspaceIdentity, workspacePath } = input;
  const available = Boolean(taskId) && !input.cliSlashCommandNames.has("name");
  const handleCommandText = useCallback(
    (text: string): LocalComposerCommandResult => {
      if (!available || !taskId) return null;
      const command = parseTaskNameCommand(text);
      if (!command) return null;
      // Validation errors keep the command in the composer so the user can fix it in place.
      if (command.kind === "invalid") {
        toast(
          intl.formatMessage(
            { id: command.reason === "missing" ? "taskList.nameCommandMissing" : "taskList.nameCommandTooLong" },
            { max: String(TASK_NAME_COMMAND_MAX_TITLE) },
          ),
        );
        return "blocked";
      }
      const { title } = command;
      return {
        kind: "local",
        run: () => {
          void renameTask({
            taskId,
            workspacePath,
            title,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          }).then(
            () => toast(intl.formatMessage({ id: "taskList.renamedOne" }, { title })),
            () => toast(intl.formatMessage({ id: "taskList.renameFailed" })),
          );
        },
      };
    },
    [available, intl, renameTask, taskId, workspaceIdentity, workspacePath],
  );
  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      available
        ? [
            {
              value: "name",
              description: intl.formatMessage({ id: "taskList.nameCommandDescription" }),
              keywords: ["name", "rename", "title"],
              insertText: "/name ",
              run: () => {},
            },
          ]
        : [],
    [available, intl],
  );
  return { appCommands, handleCommandText };
}
