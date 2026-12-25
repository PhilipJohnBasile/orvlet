import type { OrvletProvider } from "./orvlet-task-types-core.js";
import { modelSelectionSchema, type ModelSelection } from "./model-selection.js";
import type { AgentAutoCompactThreshold } from "./auto-compact-preferences.js";
import type { AgentGenerationDefaults } from "./agent-profiles.js";

export type AgentScope = "built-in" | "workspace" | "user";

export type AgentSource = "built-in" | "user" | "plugin";

export type BuiltInSubagentName = "general-purpose" | "Explore" | "Research" | "Review" | "Debug";

export type BuiltInSubagentModelSelectionOverrides = Partial<
  Record<BuiltInSubagentName, ModelSelection>
>;

export type PluginSubagentModelSelectionOverrides = Readonly<Record<string, ModelSelection>>;

/** Official reader only accepts structured coverage; it does not interpret the old pair when reading a map or a reassigned Provider. */
export function parsePluginSubagentModelSelectionOverrides(
  value: unknown,
): PluginSubagentModelSelectionOverrides {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([id, candidate]) => {
      const selection = modelSelectionSchema.safeParse(candidate);
      return id.startsWith("plugin:") && selection.success ? [[id, selection.data]] : [];
    }),
  );
}

export type AgentPermissionMode = "auto" | "plan";

/** Main-agent task defaults (specs/agent-profiles.md); subagents ignore them. */
export type AgentPromptProfile = "full" | "compact" | "minimal";
export type AgentPermissionDefault = "ask" | "edit" | "full";

export type AgentColor =
  | "red"
  | "blue"
  | "green"
  | "yellow"
  | "purple"
  | "orange"
  | "pink"
  | "cyan";

export type SubagentsListMode = "allRuntimeScopes" | "settingsUserOnly";

export interface AgentSummary {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  color?: AgentColor;
  /** Short avatar glyph or initials from the profile's `avatar` frontmatter (at most 8 characters). */
  avatar?: string;
  modelSelection?: ModelSelection;
  defaultModelSelection?: ModelSelection;
  modelSelectionOverride?: ModelSelection;
  /** Sampling, output and speculation defaults of this agent (specs/agent-profiles.md). */
  generationDefaults?: AgentGenerationDefaults;
  tools?: string[];
  disallowedTools?: string[];
  injectAgentsMd?: boolean;
  skills?: string[];
  permissionMode?: AgentPermissionMode;
  /** Prompt size of a main-agent task. */
  promptProfile?: AgentPromptProfile;
  /** Composer permission default of a main-agent profile. */
  defaultPermissionMode?: AgentPermissionDefault;
  maxTurns?: number;
  /** The agent's own automatic compaction threshold (specs/agent-profiles.md). */
  autoCompact?: AgentAutoCompactThreshold;
  background?: boolean;
  /** Per-agent persistent memory of a subagent (specs/agent-profiles.md, "Per-agent memory"). */
  memory?: AgentMemoryScope;
  mcpServers?: unknown[];
  path: string;
  scope: AgentScope;
  source: AgentSource;
  enabled: boolean;
  readOnly?: boolean;
  projectPath?: string;
  pluginId?: string;
  pluginName?: string;
  diagnostics?: AgentDiagnostic[];
}

export interface AgentDiagnostic {
  code: string;
  message: string;
  path?: string;
}

export interface AgentsCapability {
  userScopeAvailable: boolean;
  userScopeReason?: "desktop_only";
}

export interface AgentsListResult {
  agents: AgentSummary[];
  userAgents: AgentSummary[];
  pluginAgents: AgentSummary[];
  capability: AgentsCapability;
  diagnostics?: AgentDiagnostic[];
}

/** Agent configuration used to create/update an agent */
export type AgentMemoryScope = "user" | "project" | "local";

export interface SubAgentConfig {
  name: string;
  description: string;
  systemPrompt: string;
  color?: AgentColor;
  /** Short avatar glyph or initials from the profile's `avatar` frontmatter (at most 8 characters). */
  avatar?: string;
  modelSelection?: ModelSelection;
  generationDefaults?: AgentGenerationDefaults;
  tools?: string[];
  disallowedTools?: string[];
  injectAgentsMd?: boolean;
  skills?: string[];
  permissionMode?: AgentPermissionMode;
  promptProfile?: AgentPromptProfile;
  defaultPermissionMode?: AgentPermissionDefault;
  maxTurns?: number;
  autoCompact?: AgentAutoCompactThreshold;
  background?: boolean;
  memory?: AgentMemoryScope;
  mcpServers?: unknown[];
}

/** Parameters for creating an agent */
export interface AgentCreateParams {
  config: SubAgentConfig;
  provider: OrvletProvider;
  scope?: "user" | "workspace";
  workspacePath?: string;
  workspaceIdentity?: string;
}

/** Parameters for updating an agent */
export interface AgentUpdateParams {
  agentId: string;
  config: SubAgentConfig;
  oldFilePath?: string;
  provider: OrvletProvider;
  scope?: "user" | "workspace";
  workspacePath?: string;
  workspaceIdentity?: string;
}

/** Why a revision of an agent profile file was kept (specs/agent-profiles.md, "Revisions"). */
export type AgentRevisionReason = "edit" | "delete" | "restore" | "rename";

export interface AgentRevisionSummary {
  /** `<savedAt>-<sequence>-<reason>` */
  id: string;
  savedAt: number;
  reason: AgentRevisionReason;
  size: number;
  description?: string;
}

/** Locates a profile file the way Settings edits it: its path and the scope that owns it. */
export interface AgentFileTarget {
  filePath: string;
  scope?: "user" | "workspace";
  workspacePath?: string;
  workspaceIdentity?: string;
}

export interface AgentRevisionRestoreParams extends AgentFileTarget {
  revisionId: string;
  provider: OrvletProvider;
  /** The id of the agent being replaced, when it still exists (keeps its enabled state). */
  agentId?: string;
}

export interface DeletedAgentSummary {
  filePath: string;
  name: string;
  latest: AgentRevisionSummary;
}

/** Remove agent parameters */
export interface AgentDeleteParams {
  agentId: string;
  filePath: string;
  /** A project whose `.orvlet/agents` folder may hold the file (otherwise only the user's folder). */
  workspacePath?: string;
}

export interface BuiltInSubagentModelOverrideParams {
  agentName: BuiltInSubagentName;
  modelSelection?: ModelSelection;
}

export interface PluginSubagentModelOverrideParams {
  agentId: string;
  modelSelection?: ModelSelection;
}

/**
 * Stable id for an additional subagent: `plugin:<pluginId>:<The Naked Writing>`.
 * pluginId is `<name>@<marketplace>` with no version; the id does not change after upgrades and is kept stable.
 * Services and CLI bootstrap all use it; the key in agents-state.json must be shared.
 */
export function createPluginAgentStateId(pluginId: string, agentName: string): string {
  return `plugin:${pluginId}:${agentName.trim().toLowerCase()}`;
}

export function createAgentStateId(input: {
  name: string;
  scope: AgentScope;
  source: AgentSource;
}): string {
  return `${input.source}:${input.scope}:${input.name.trim().toLowerCase()}`;
}
