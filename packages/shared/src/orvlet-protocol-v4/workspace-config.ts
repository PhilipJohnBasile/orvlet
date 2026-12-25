// workspace-config topic (v4 additive addition): active data source for workspace-level configuration directories.
// Background: in the old protocol, the provider registry / catalog is updated per-session via `state.updated` (settings patch)
// When passed down, host-side orvletTaskIndexSyncer transforms workspace_config_options_update and broadcasts it to the UI;
// Previously, the session/subscribe + state.updated dictionary did not carry the configuration directory, so it was unified into this topic.
// Meaning: conflated with the latest sessions-index, it loads the workspace-level configuration catalog + slash command catalog.
// Note: this is workspace-level, not session-level—session-level selection belongs to the conversation topic.
// `config` (sessionConfigStateSchema); this topic's currentValue indicates the workspace default.
// Rule: additive evolution — adding a topic / adding an optional field is allowed, but changing a field's shape is not allowed.
import { z } from "zod";

// Compatible with the structure of host-side OrvletConfigSelectValue (orvlet-task-types-core):
// When syncer transmits workspace_config_options_update, it passes through unchanged; downstream useOrvletConfig consumption does not change.
export const workspaceConfigSelectValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
  // Value source: original model list or session-side injected item (controlled by UI weight and display).
  origin: z.enum(["native", "injected"]).optional(),
  // Provider model options / group id (the group for provider → model selection).
  modelProviderId: z.string().optional(),
  modelProviderName: z.string().optional(),
  // No legacy payload / unknown capability; an empty group means the catalog has no known option entries — reason archived.
  modelThoughtLevels: z.array(z.string()).optional(),
  modelDefaultThoughtLevel: z.string().optional(),
});
export type WorkspaceConfigSelectValue = z.infer<typeof workspaceConfigSelectValueSchema>;

// Host-side OrvletConfigOption structure ( id: model / mode / thought_level / and customized).
export const workspaceConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(["select", "boolean"]),
  currentValue: z.union([z.string(), z.boolean()]),
  options: z.array(workspaceConfigSelectValueSchema).optional(),
});
export type WorkspaceConfigOption = z.infer<typeof workspaceConfigOptionSchema>;

// Slash command list (workspace level; matches the host-side OrvletSlashCommand).
export const workspaceSlashCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputHint: z.string().optional(),
  source: z.enum(["builtin", "custom"]).optional(),
});
export type WorkspaceSlashCommand = z.infer<typeof workspaceSlashCommandSchema>;

// topic substitute of the word (conflated the newest, never deep) — the same discipline.
export const workspaceConfigStateSchema = z.object({
  configOptions: z.array(workspaceConfigOptionSchema),
  slashCommands: z.array(workspaceSlashCommandSchema),
});
export type WorkspaceConfigState = z.infer<typeof workspaceConfigStateSchema>;

export const workspaceConfigSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host The class of the logs (and sessions-index of logEpoch Independence and independence of each other).
  logEpoch: z.string(),
  config: workspaceConfigStateSchema,
});
export type WorkspaceConfigSnapshot = z.infer<typeof workspaceConfigSnapshotSchema>;

// delta It is intentionally only one op: Configuration directory is a small size overall replacement mode, not a field-level increase.
export const workspaceConfigDeltaSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("config.updated"), config: workspaceConfigStateSchema }),
]);
export type WorkspaceConfigDelta = z.infer<typeof workspaceConfigDeltaSchema>;

/** workspace-config topic key Construction ( and parseWorkspaceConfigTopic for the couple). */
export function workspaceConfigTopic(workspaceId: string): string {
  return `workspace-config/${workspaceId}`;
}

/** workspace-config topic key The analysis ("workspace-config/<workspaceId>"). */
export function parseWorkspaceConfigTopic(topic: string): string | null {
  if (!topic.startsWith("workspace-config/")) return null;
  const workspaceId = topic.slice("workspace-config/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}
