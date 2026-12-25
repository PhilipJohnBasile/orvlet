import type { TuiPromptInput } from "@orvlet/tui";
import type { SlashCommand } from "./slash-command-types.js";
import type { CommandCenterDeps } from "./types.js";

export async function recordSlashCommandInHistory(
  deps: CommandCenterDeps,
  input: TuiPromptInput,
  command: SlashCommand,
): Promise<void> {
  if (!deps.recordInputHistory || !shouldRecordSlashCommand(command)) return;
  try {
    await deps.recordInputHistory(input, "slash_command");
  } catch {
    // Input history is recall UX; command execution must not depend on it.
  }
}

function shouldRecordSlashCommand(command: SlashCommand): boolean {
  // Old login commands may contain secrets. Keep them out of history even though
  // they are no longer built-in commands (or a user defines a custom /login).
  if (command.rawName.toLowerCase() === "login") return false;
  // MCP wizard answers can hold env values and headers.
  return !(command.type === "known" && command.name === "mcp" && /^wizard(-secret)?\b/iu.test(command.args.trim()));
}
