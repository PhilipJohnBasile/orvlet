// Composer wiring of /loop, /heartbeat, /ralph and /repair (specs/task-loops.md "Commands").
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { parseTaskLoopCommand } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";
import { RalphStartDialog, type RalphStartRequest } from "./RalphStartDialog.js";
import { describeTaskLoopStart } from "./taskLoopModel.js";
import { useTaskLoopService } from "./useTaskLoop.js";

export const TASK_LOOP_APP_COMMANDS = [
  {
    value: "loop",
    insertText: "/loop 5m ",
    description: "Repeat a prompt in this task at an interval until stopped · /loop <interval> [--times N] <prompt>",
    keywords: ["loop", "repeat", "interval", "every", "poll"],
  },
  {
    value: "heartbeat",
    insertText: "/heartbeat ",
    description: "Let the agent check in on this task at a pace it picks · /heartbeat [--min 1m] [--max 1h] [prompt]",
    keywords: ["heartbeat", "check in", "self-paced", "repeat"],
  },
  {
    value: "ralph",
    insertText: '/ralph --check "npm test" ',
    description: 'Repeat until a check command passes · /ralph --check "<command>" [--times N] <prompt>',
    keywords: ["ralph", "until", "check", "tests pass", "verify", "repeat"],
  },
  {
    value: "repair",
    insertText: '/repair --check "npm test" ',
    description: 'Run the exact check first, then repair its observed failure in this task · /repair --check "<command>" [--times N] <prompt>',
    keywords: ["repair", "failure", "check", "verify", "tests"],
  },
] as const;

export interface TaskLoopCommandsInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
  temporary: boolean;
  activeWork: boolean;
  /**
   * Applies the composer's mode to the task before the loop starts. A loop command is sent from the
   * composer like a message, but its turns carry no mode, so without this the loop would run in the
   * mode of the last message instead of the one the composer shows (specs/task-loops.md, "Permissions").
   */
  applyComposerMode?: () => Promise<void>;
}

export function useTaskLoopCommands(input: TaskLoopCommandsInput): {
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null;
  dialog: ReactNode;
} {
  const { sessionId, workspacePath, workspaceIdentity, remoteSessionId, cliSlashCommandNames, temporary, activeWork, applyComposerMode } = input;
  const service = useTaskLoopService({ ...(workspaceIdentity ? { workspaceIdentity } : {}), remoteSessionId: remoteSessionId ?? null });
  const [ralphRequest, setRalphRequest] = useState<RalphStartRequest | null>(null);

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      const parsed = parseTaskLoopCommand(text);
      if (!parsed || cliSlashCommandNames.has(parsed.name)) return null;
      const name = `/${parsed.name}`;
      if (temporary) {
        toast("Loops are not available in temporary chats.");
        return "blocked";
      }
      // A loop needs an existing task. In a draft the command is refused rather than creating a task
      // and sending the command text to the model as a prompt.
      if (!sessionId) {
        toast(`Start the task first, then use ${name}.`);
        return "blocked";
      }
      if (attachments > 0) {
        toast(`${name} does not take attachments.`);
        return "blocked";
      }
      if (!service) {
        toast("Loops need a local project.");
        return "blocked";
      }
      if (!parsed.ok) {
        toast(parsed.message);
        return "blocked";
      }
      if (activeWork) {
        toast(`Wait for this task to finish or stop it before ${name}.`);
        return "blocked";
      }
      const target = {
        taskId: sessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      };
      const command = parsed.command;
      const applyMode = async () => {
        try {
          await applyComposerMode?.();
        } catch (error) {
          throw new Error(`the task's mode could not be applied (${errorText(error)})`);
        }
      };
      if (command.kind === "ralph") {
        void applyMode()
          .then(() => setRalphRequest({ service, ...target, command }))
          .catch((error: unknown) => toast(`${name} did not start: ${errorText(error)}`, { variant: "warning" }));
        return "sent";
      }
      void applyMode()
        .then(() => service.startLoop({ ...target, command }))
        .then(() => toast(describeTaskLoopStart(command)))
        .catch((error: unknown) => toast(`${name} did not start: ${errorText(error)}`, { variant: "warning" }));
      return "sent";
    },
    [activeWork, applyComposerMode, cliSlashCommandNames, service, sessionId, temporary, workspaceIdentity, workspacePath],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    if (!sessionId || !service || temporary) return [];
    return TASK_LOOP_APP_COMMANDS.filter((command) => !cliSlashCommandNames.has(command.value)).map((command) => ({
      value: command.value,
      description: command.description,
      keywords: command.keywords,
      insertText: command.insertText,
      run: () => {},
    }));
  }, [cliSlashCommandNames, service, sessionId, temporary]);

  const dialog = ralphRequest ? (
    <RalphStartDialog
      request={ralphRequest}
      onClose={() => setRalphRequest(null)}
      onStarted={(message) => {
        setRalphRequest(null);
        toast(message);
      }}
    />
  ) : null;

  return { appCommands, handleCommandText, dialog };
}
