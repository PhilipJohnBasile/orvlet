import { BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES, type OrvletSlashCommand } from "@orvlet/shared";
import {
  listOrvletCustomCommands,
  type ListOrvletCustomCommandsOptions,
} from "../custom-commands.js";
import {
  APP_PROTOCOL_APP_ONLY_BUILTIN_SLASH_COMMANDS,
  APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES,
  isReservedOrvletSlashCommandName,
} from "../slash-command-surface.js";
import { listExtensionSlashCommands } from "../extensions/index.js";
import { resolveOrvletPlugins } from "../plugins.js";

/**
 * `workflow` is a command of the bundled orvlet-guide plugin. While dynamic workflows are disabled it
 * is removed from the catalog by name, with `teamwork` and `research` (workflows too,
 * specs/multi-agent-commands.md).
 */
const DYNAMIC_WORKFLOW_SLASH_COMMAND_NAME = "workflow";
const WORKFLOW_BACKED_SLASH_COMMAND_NAMES: readonly string[] = [DYNAMIC_WORKFLOW_SLASH_COMMAND_NAME, "teamwork", "research"];

export interface ListProtocolSlashCommandsOptions extends ListOrvletCustomCommandsOptions {
  /**
   * Dynamic workflow gating. **Remove `workflow` only when it is explicitly false**:
   * if the CLI's own listing (TUI / callers that do not participate in the grain) lacks the field,
   * the service must retain it as well. The contract servers all come from appRuntimePreferences into the clear bull.
   */
  dynamicWorkflowEnabled?: boolean;
  /** Folder trust key of a remote workspace, for its project extensions (specs/extensions.md). */
  workspaceIdentity?: string;
}

export async function listProtocolSlashCommands(
  options: ListProtocolSlashCommandsOptions = {},
): Promise<OrvletSlashCommand[]> {
  const builtins = listAppProtocolBuiltinSlashCommands();
  let customCommands: Awaited<ReturnType<typeof listOrvletCustomCommands>>["commands"] = [];
  try {
    const outcome = await listOrvletCustomCommands(options);
    customCommands = outcome.commands;
  } catch {
    // Failure to find a custom command should not block the session snapshot; keep the executable built-in protocol commands.
    customCommands = [];
  }

  const extensionCommands = await listExtensionCommandsForMenu(options);
  const takenNames = new Set([...builtins.map((command) => command.name), ...customCommands.map((command) => command.name)]);
  return pinWorkflowAfterGoal([
    ...builtins,
    ...customCommands
      .filter((command) => !command.disableNonInteractive)
      .filter((command) => !isReservedOrvletSlashCommandName(command.name))
      // The grid is closed: the composer's additional menu and the `/` panel are read-only catalogs, and both entry points disappear together; pinWorkflowAfterGoal continues to place it after goal.
      .filter(
        (command) =>
          options.dynamicWorkflowEnabled !== false ||
          !WORKFLOW_BACKED_SLASH_COMMAND_NAMES.includes(command.name),
      )
      .map((command) => ({
        description: command.description,
        inputHint: `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}`,
        name: command.name,
        source: "custom" as const,
      })),
    // Extension commands (specs/extensions.md); built-in and custom commands keep their names.
    ...extensionCommands
      .filter((command) => !takenNames.has(command.name) && !isReservedOrvletSlashCommandName(command.name))
      .map((command) => ({
        description: command.description,
        inputHint: `/${command.name}`,
        name: command.name,
        source: "custom" as const,
      })),
  ]);
}

async function listExtensionCommandsForMenu(options: ListProtocolSlashCommandsOptions) {
  const workspacePath = options.workingDirectory;
  if (!workspacePath) return [];
  try {
    const plugins = resolveOrvletPlugins({
      env: options.env,
      logger: options.logger,
      workingDirectory: workspacePath,
    }).plugins.map((plugin) => ({ id: plugin.id, rootPath: plugin.rootPath, enabled: plugin.enabled }));
    const commands = await listExtensionSlashCommands({
      env: options.env,
      logger: options.logger,
      workspacePath,
      ...(options.workspaceIdentity?.trim() ? { workspaceIdentity: options.workspaceIdentity.trim() } : {}),
      plugins,
    });
    const seen = new Set<string>();
    return commands.filter((command) => (seen.has(command.name) ? false : (seen.add(command.name), true)));
  } catch {
    return [];
  }
}

/**
 * The App's `/` panel is displayed in this directory order, and this function is the only ranking point (the UI must not keep a whitelist).
 * `workflow` is a command of the bundled orvlet-guide plugin, so discovery would put it among
 * the custom commands; it is placed right after `goal`, next to the other way to start a
 * long-running job.
 * Only the order of the source, weight, and reserved rules is unchanged; the order is kept when either party is absent.
 */
export function pinWorkflowAfterGoal(commands: OrvletSlashCommand[]): OrvletSlashCommand[] {
  if (!commands.some((command) => command.name === "goal")) return commands;
  // `/workflow`, then `/teamwork` and `/research`, right after `/goal`, in that order; a missing one
  // is skipped. Only custom (plugin) commands move, never a builtin of the same name.
  const pinned: OrvletSlashCommand[] = [];
  for (const name of WORKFLOW_BACKED_SLASH_COMMAND_NAMES) {
    const index = commands.findIndex((command) => command.name === name && command.source === "custom");
    if (index >= 0) pinned.push(...commands.splice(index, 1));
  }
  if (pinned.length === 0) return commands;
  const goalIndex = commands.findIndex((command) => command.name === "goal");
  commands.splice(goalIndex + 1, 0, ...pinned);
  return commands;
}

function listAppProtocolBuiltinSlashCommands(): OrvletSlashCommand[] {
  const sharedBuiltins = APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES.flatMap((name) => {
    const command = BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES.find((entry) => entry.name === name);
    if (!command) return [];
    return [
      {
        description: command.summary,
        inputHint: command.usage,
        name: command.name,
        source: "builtin" as const,
      },
    ];
  });
  return [...sharedBuiltins, ...APP_PROTOCOL_APP_ONLY_BUILTIN_SLASH_COMMANDS];
}
