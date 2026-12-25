// `/plugin`, `/mcp` and `/skills` (specs/core-slash-commands.md, row 2567): each opens that management list in Settings,
// where the user enables, disables and installs. A name the agent already provides as its own slash command is left alone.
import type { AppSlashCommand } from "../slashCommandHelpers.js";

export type ManageSettingsSection = "plugin" | "mcp" | "skill";

const MANAGE_COMMANDS: ReadonlyArray<{ value: string; section: ManageSettingsSection; description: string; keywords: readonly string[] }> = [
  { value: "plugin", section: "plugin", description: "Manage plugins: enable, disable and install", keywords: ["plugins", "extension", "install"] },
  { value: "mcp", section: "mcp", description: "Manage MCP servers: enable, disable and add", keywords: ["mcp servers", "tools", "connect"] },
  { value: "skills", section: "skill", description: "Manage skills: enable, disable and install", keywords: ["skill", "instructions"] },
];

export function buildManageSlashCommands(input: {
  cliSlashCommandNames: ReadonlySet<string>;
  openSection: ((section: ManageSettingsSection) => void) | undefined;
}): AppSlashCommand[] {
  const open = input.openSection;
  if (!open) return [];
  return MANAGE_COMMANDS.filter((command) => !input.cliSlashCommandNames.has(command.value)).map((command) => ({
    value: command.value,
    description: command.description,
    keywords: command.keywords,
    run: () => open(command.section),
  }));
}
