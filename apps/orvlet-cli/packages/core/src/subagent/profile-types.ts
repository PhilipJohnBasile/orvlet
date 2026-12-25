// Agent profile types (specs/agent-profiles.md), kept apart from profile.ts so the built-in
// profiles it assembles (fork-profile.ts) import them without an import cycle.
import type { AgentAutoCompactThreshold, AgentGenerationDefaults, ModelSelection } from "@orvlet/shared";

export type AgentPermissionMode = "auto" | "plan";

/** `sdk`: declared in code by an SDK program for one open session (specs/sdk-inline-skills.md). */
export type AgentProfileSource = "built-in" | "project" | "user" | "sdk";
export type AgentMemoryScope = "user" | "project" | "local";

/** Main-agent task defaults (specs/agent-profiles.md); ignored when the profile runs as a subagent. */
export type AgentProfilePromptProfile = "full" | "compact" | "minimal";
export type AgentProfilePermissionDefault = "ask" | "edit" | "full";

export interface AgentProfile {
  /** `delegation: false`: never listed in the orchestrator's "Available agent types" (still callable by exact name). */
  delegation?: boolean;
  background?: boolean;
  /** The installed plugin (`name@marketplace`) a plugin agent comes from; keys its data (specs/agent-data.md). */
  pluginId?: string;
  /** Composer permission default of a main-agent profile; never reaches the runtime. */
  defaultPermissionMode?: AgentProfilePermissionDefault;
  /** Prompt size of a main-agent task. */
  promptProfile?: AgentProfilePromptProfile;
  /** Main-agent provider configuration scope; absent preserves shared configuration. */
  providerIsolation?: "profile";
  color?: "red" | "blue" | "green" | "yellow" | "purple" | "orange" | "pink" | "cyan";
  description: string;
  disallowedTools?: readonly string[];
  injectAgentsMd?: boolean;
  maxTurns?: number;
  /**
   * The agent's own automatic compaction threshold (`autoCompact: 60%` or `autoCompact: 40000`);
   * applies only to this agent's runs, absent uses the global setting (specs/agent-profiles.md).
   */
  autoCompact?: AgentAutoCompactThreshold;
  mcpServers?: readonly string[];
  memory?: AgentMemoryScope;
  /**
   * Reasoning effort the subagent runs with (`effort: high`); used when its model offers that level
   * (specs/subagent-delegation-controls.md, "Effort").
   */
  effort?: string;
  modelSelection?: ModelSelection;
  /** Sampling, output and speculation defaults of this agent's runs (specs/agent-profiles.md). */
  generationDefaults?: AgentGenerationDefaults;
  /** Default advisor model of a main-agent task (specs/advisor-model.md). */
  advisorModel?: ModelSelection;
  name: string;
  path?: string;
  permissionMode?: AgentPermissionMode;
  skills?: readonly string[];
  /** `none`: the subagent gets no skills and no Skill tool (specs/sdk-inline-skills.md). */
  skillInheritance?: "none";
  source: AgentProfileSource;
  systemPrompt: string;
  tools?: readonly string[];
  /**
   * `clone`: the subagent works in its own copy-on-write clone of the project, removed when its run
   * ends, with sandboxed commands (specs/subagent-isolation.md).
   */
  isolation?: "clone";
  /** `fork: true`: the subagent starts from its parent's last request (specs/forked-subagents.md). */
  fork?: boolean;
  /** Environment variables (patterns) an isolated subagent's commands inherit besides the core ones. */
  environment?: readonly string[];
}
