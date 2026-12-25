import { BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES, type OrvletSlashCommand } from "@orvlet/shared";

export const APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES = [
  "goal",
  "compact",
  "reload",
  "reset-cache",
  "init",
  // The task's working folder (specs/core-slash-commands.md, "Working folder").
  "cd",
  "pwd",
  // A typed decision with the task's model (specs/typed-decisions.md).
  "decide",
  // Content under a user-defined, versioned policy (specs/content-policy-classification.md).
  "classify",
] as const;

/** Only for the App Composer command; it does not extend the CLI TUI/help surface. */
export const APP_PROTOCOL_APP_ONLY_BUILTIN_SLASH_COMMANDS = [
  {
    description: "Switch to Plan mode and optionally send a task.",
    inputHint: "/plan [task]",
    name: "plan",
    source: "builtin",
  },
  { name: "help", description: "Show desktop slash commands.", source: "builtin" },
  { name: "mode", description: "Open the permission-mode selector.", source: "builtin" },
  { name: "effort", description: "Open the reasoning-effort selector.", source: "builtin" },
  { name: "skill", description: "Open Skills settings.", source: "builtin" },
  { name: "rewind", description: "Open this task’s checkpoints.", source: "builtin" },
  { name: "dwf", description: "List, cancel, or resume this task’s dynamic workflow runs.", inputHint: "/dwf [list|cancel [runId]|resume <runId>]", source: "builtin" },
] as const satisfies readonly OrvletSlashCommand[];

const EXTRA_RESERVED_SLASH_COMMAND_NAMES = ["compress", "plan"] as const;

const RESERVED_SLASH_COMMAND_NAMES = new Set(
  BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES.flatMap((entry) => [
    entry.name,
    ...(entry.aliases ?? []),
  ]).concat([...EXTRA_RESERVED_SLASH_COMMAND_NAMES]),
);

function normalizeOrvletSlashCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

export function isReservedOrvletSlashCommandName(name: string): boolean {
  return RESERVED_SLASH_COMMAND_NAMES.has(normalizeOrvletSlashCommandName(name));
}
