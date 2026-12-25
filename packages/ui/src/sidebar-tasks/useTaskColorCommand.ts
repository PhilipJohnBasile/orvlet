// `/color <name>` in the composer (specs/app-ui-refresh-2026-10.md §5, ledger row 1899): sets or
// clears the open task's color tag, the same preference the task menu writes.
import { useCallback, useMemo } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { parseTaskColorCommand, useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import type { LocalComposerCommandResult } from "@/v4/useCoreSlashCommands.js";

export function useTaskColorCommand(input: {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  cliSlashCommandNames: ReadonlySet<string>;
}): { appCommands: AppSlashCommand[]; handleCommandText: (text: string) => LocalComposerCommandResult } {
  const { intl } = useOrvletIntl();
  const setTaskColor = useTaskDecorationsStore((state) => state.setTaskColor);
  const { taskId, workspacePath, workspaceIdentity } = input;
  const available = Boolean(taskId) && !input.cliSlashCommandNames.has("color");
  const taskKey = taskId
    ? buildTaskEntityKey({ taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
    : null;
  const handleCommandText = useCallback(
    (text: string): LocalComposerCommandResult => {
      if (!available || !taskKey) return null;
      const command = parseTaskColorCommand(text);
      if (!command) return null;
      return {
        kind: "local",
        run: () => {
          if (command.kind === "invalid") {
            toast(intl.formatMessage({ id: "taskList.colorCommandInvalid" }, { colors: command.valid.join(", ") }));
            return;
          }
          setTaskColor(taskKey, command.kind === "set" ? command.color : null);
          toast(
            intl.formatMessage({
              id: command.kind === "set" ? "taskList.colorCommandSet" : "taskList.colorCommandCleared",
            }),
          );
        },
      };
    },
    [available, intl, setTaskColor, taskKey],
  );
  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      available
        ? [
            {
              value: "color",
              description: intl.formatMessage({ id: "taskList.colorCommandDescription" }),
              keywords: ["color", "colour", "tag", "tint", "label"],
              insertText: "/color ",
              run: () => {},
            },
          ]
        : [],
    [available, intl],
  );
  return { appCommands, handleCommandText };
}
