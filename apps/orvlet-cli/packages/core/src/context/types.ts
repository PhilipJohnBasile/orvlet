// ============================================================
// Context Builder Types
// ============================================================

import type {
  EnvInfo,
  Model,
  ModelInputMessage,
  ProjectContext,
  PromptProfile,
  ResolvedUserInstructions,
  SkillLoadOutcome,
  UserInstructionsOptions,
  PromotedHarnessContext,
} from "@orvlet/contracts";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import type { PromptTemplateOverrides } from "@orvlet/shared/prompt-templates";
import type { AutoCompactPolicyConfig } from "../compact/index.js";
import type { AgentProfile } from "../subagent/profile.js";

export type {
  EnvInfo,
  PackageManager,
  ProjectContext,
  ProjectType,
  ResolvedUserInstructionSource,
  ResolvedUserInstructions,
  UserInstructionsOptions,
} from "@orvlet/contracts";

// -----------------------------------------------
// Context Source
// -----------------------------------------------

export type ContextSource =
  | "cli_prefix" // CLI / Product Identity Preview
  | "identity" // Agent Basic description
  | "env_info" // Environmental information (cwd, platform, git repo boolean)
  | "system_context" // git snapshot context
  | "skills" // Available skills
  | "tools" // Definition of tools
  | "request_user_context" // Request-level user context: provider-visible combined blocks
  | "workspace_instructions" // Host-composed per-workspace instructions (runtime preferences)
  | "promoted_harness" // Harness text promoted after diff review (row 1596)
  | "extension_context" // Extension context providers (specs/extensions.md)
  | "agent_profile" // Main-agent profile instructions (specs/agent-profiles.md)
  | "inherited_instructions" // Instructions inherited from other agent tools (specs/config-inheritance.md)
  | "memory" // Long-term memory read path
  | "current_date" // Current date
  | "custom_system_prompt" // Customized stable system body
  | "workflow_actor_identity" // Dynamic workflow agent identity: contract + persona overrides
  | "subagent_agent_prompt" // Child agent's dedicated identity/task prompt
  | "subagent_notes" // Child agent general operations reminders
  | "subagent_environment" // Child agent environment and model
  | "working_method" // Default working method
  | "dynamic_behavior" // The dynamic boundaries
  | "session_guidance" // Currently available built-in capabilities
  | "output_style" // The output style
  | "context_management" // Text management advice below
  | "desktop_context"; // Orvlet Desktop Rendering and Interaction Agreements

export type ContextInjectionTarget = "system" | "meta_user";

export type ContextCacheHint = "stable" | "dynamic";

export type PresentationSurface = "terminal" | "orvlet_desktop";

// -----------------------------------------------
// Context Section
// -----------------------------------------------

export interface ContextSection {
  name: string; // Human can read section name
  source: ContextSource; // Identification of source
  injectionTarget: ContextInjectionTarget; // Injection of location
  cacheHint: ContextCacheHint; // Cache Stability Tips
  chars: number; // Number of characters
  tokens: number; // The estimate token Number of
  content: string; // The full content
  preview: string; // Previous 100 Preview of characters
  /**
   * Characters of a combined section that belong to instructions or memory, for `/context`
   * (specs/context-and-doctor.md). Measurement only; the prompt text is unchanged.
   */
  parts?: readonly { kind: "instructions" | "memory"; chars: number }[];
  /**
   * The files a combined section holds (instruction files and the memory index), for the Session
   * info pane (specs/session-info-panel.md). Measurement only; the prompt text is unchanged.
   */
  files?: readonly { kind: "instructions" | "memory"; path: string; chars: number; tokens: number }[];
}

export type ContextMetaUserAttachmentSource = "skills_listing" | "context_prefix";

export interface ContextMetaUserAttachment {
  source: ContextMetaUserAttachmentSource;
  content: string;
}

// -----------------------------------------------
// Context Build Result
// -----------------------------------------------

export interface ContextBuildResult {
  sections: ContextSection[];
  totalChars: number;
  totalTokens: number;
  systemMessages: ModelInputMessage[]; // ContextBuilder Only assembled system messages
  metaUserAttachments: ContextMetaUserAttachment[]; // not packed <system-reminder> of meta user body
}

export interface OutputStylePromptConfig {
  name: string;
  prompt: string;
  keepCodingInstructions?: boolean;
  /** Added to the per-turn reminder (the Study style's learner corrections, specs/guided-study.md). */
  reminder?: string;
}

// -----------------------------------------------
// Context Builder Config
// -----------------------------------------------

export interface ContextBuilderConfig {
  workingDirectory: string;
  envInfo: EnvInfo;
  /** The objects of the current steps, not entering Context Source Or a snapshot of the environment of the persistence. */
  model?: Model;
  presentationSurface?: PresentationSurface;
  currentDate?: string;
  userInstructions?: ResolvedUserInstructions;
  projectContext?: ProjectContext;
  memoryRoot?: string;
  memoryIndexContent?: string;
  /** Pinned memories (specs/agent-memory.md, "Layers"); shown after the memory index. */
  memoryPinnedContent?: string;
  /** Host-composed workspace instructions; absent or blank emits no section. */
  workspaceInstructions?: string;
  /** The harness promoted after diff review (row 1596), from the context source snapshot. */
  promotedHarness?: PromotedHarnessContext;
  /** Text from extension context providers (specs/extensions.md); not sent in Minimal. */
  extensionContext?: string;
  /** Main-agent profile instructions (specs/agent-profiles.md); absent or blank emits no section. */
  agentProfile?: { name: string; instructions: string };
  /** Config inherited from other agent tools (specs/config-inheritance.md); absent emits nothing. */
  inheritedContext?: InheritedContextBundle;
  skills?: SkillLoadOutcome;
  agentProfiles?: readonly AgentProfile[];
  embeddedSearchEnabled?: boolean;
  /** Include automatic skill catalog/guidance; explicit Skill calls remain available. Defaults to true. */
  skillInstructionsEnabled?: boolean;
  skillMetadataBudget?: number;
  /** Full instructions of the inline skills, appended to the skills section (specs/skill-on-demand-loading.md). */
  skillInlineText?: string;
  /** The design gate rule is added when the bundled workflow skills are listed (specs/design-gate.md); on unless false. */
  designGateEnabled?: boolean;
  /** The default working method section (row 2966); on unless false. */
  workingMethodEnabled?: boolean;
  customSystemPrompt?: string;
  /**
   * The Dynamic Workflow Agent ( workflow child)The identity enters. there is going builder The third path:
   * The Basic ( CLI prefix, the safety, Harness, memory)+ Workflow Agents Agreement + persona and overloaded,
   * Not like `customSystemPrompt` The whole process is replaced. and `customSystemPrompt` and the opposite.
   */
  workflowActor?: WorkflowActorContext;
  language?: string;
  outputStyle?: OutputStylePromptConfig;
  compact?: AutoCompactPolicyConfig;
  guidanceToolNames?: readonly string[];
  /**
   * Resolved prompt size of the model step (specs/provider-neutral-models.md "Prompt size").
   * Absent means full.
   */
  promptProfile?: PromptProfile;
  /** Explicit model-tier system-prompt verbosity profile (specs/compact-prompt-profiles-and-state-handoff.md, row #3280). */
  systemPromptProfile?: import("@orvlet/shared/system-prompt-profiles").SystemPromptProfileId;
  /**
   * User overrides of editable prompt sections (specs/prompt-templates.md), already resolved for
   * the task's profile. Locked sections are never read from here.
   */
  promptTemplates?: PromptTemplateOverrides;
}

/**
 * ID of the workflow agent: valid name (anonymous absence), written by the author persona system prompt (may be absent).
 * No tool archive: Each sub-agent has a complete work tool set, the contract has only one text.
 */
export interface WorkflowActorContext {
  name?: string;
  persona?: string;
}

export type ContextUserInstructionsRequest = UserInstructionsOptions;
