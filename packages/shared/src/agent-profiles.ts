/**
 * Main-agent profiles (specs/agent-profiles.md): ids shared by the composer, the Host and the
 * agent runtime, and the runtime-validated snapshot a session keeps of the profile it was created
 * with. A profile only restricts; nothing here can grant a permission.
 */
import { z } from "zod";
import { COMPUTER_USE_TOOL_NAMES } from "./computerUse.js";
import { modelSelectionSchema } from "./model-selection.js";
import { DOT_MAIN_AGENT_PROFILE_ID, DOT_RESEARCH_AGENT_PROFILE_ID } from "./dots.js";

export const DEFAULT_MAIN_AGENT_PROFILE_ID = "default";
export const REVIEWER_MAIN_AGENT_PROFILE_ID = "reviewer";
export const PLANNER_MAIN_AGENT_PROFILE_ID = "planner";
export const ORCHESTRATOR_MAIN_AGENT_PROFILE_ID = "orchestrator";
export const CUSTOM_MAIN_AGENT_PROFILE_PREFIX = "custom:";
export const AGENT_PROFILE_CREDENTIAL_BINDING_PREFIX = "agent-profile:";
/** A pure request marker; credential stores use their own protected backing namespace. */
export function agentProfileCredentialBindingRef(profileHomeKey: string, reference: string): string {
  if (!/^[a-f0-9]{32}$/u.test(profileHomeKey) || !/^provider:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(reference)) throw new Error("Invalid profile credential binding.");
  return `${AGENT_PROFILE_CREDENTIAL_BINDING_PREFIX}${profileHomeKey}:${reference}`;
}
/** The user's dot and its read-only research profile (specs/dots.md). */
export { DOT_MAIN_AGENT_PROFILE_ID, DOT_RESEARCH_AGENT_PROFILE_ID };

/** Most characters of profile instructions sent to the model. */
export const MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS = 8_000;

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/u;

export const mainAgentProfileIdSchema = z.union([
  z.literal(DEFAULT_MAIN_AGENT_PROFILE_ID),
  z.literal(REVIEWER_MAIN_AGENT_PROFILE_ID),
  z.literal(PLANNER_MAIN_AGENT_PROFILE_ID),
  z.literal(ORCHESTRATOR_MAIN_AGENT_PROFILE_ID),
  z.literal(DOT_MAIN_AGENT_PROFILE_ID),
  z.literal(DOT_RESEARCH_AGENT_PROFILE_ID),
  z
    .string()
    .refine(
      (value) =>
        value.startsWith(CUSTOM_MAIN_AGENT_PROFILE_PREFIX) &&
        PROFILE_NAME_PATTERN.test(value.slice(CUSTOM_MAIN_AGENT_PROFILE_PREFIX.length)),
      "A custom profile id is custom:<name>.",
    ),
]);
export type MainAgentProfileId = z.infer<typeof mainAgentProfileIdSchema>;

export function customMainAgentProfileId(name: string): string {
  return `${CUSTOM_MAIN_AGENT_PROFILE_PREFIX}${name}`;
}

/** The profile name of a `custom:<name>` id, or null for built-in ids. */
export function customMainAgentProfileName(id: string): string | null {
  return id.startsWith(CUSTOM_MAIN_AGENT_PROFILE_PREFIX)
    ? id.slice(CUSTOM_MAIN_AGENT_PROFILE_PREFIX.length)
    : null;
}

/** Tools a Reviewer task is never offered (specs/agent-profiles.md). */
export const REVIEWER_HIDDEN_TOOL_NAMES: readonly string[] = [
  "Edit",
  "Write",
  "MultiEdit",
  "ApplyPatch",
  "HashlineEdit",
  "ast_edit",
  "NotebookEdit",
  "EditDocumentElements",
  "js",
  "CronCreate",
  "CronUpdate",
  "CronDelete",
  "CreateWorkflow",
  "AmendWorkflow",
  "SaveWorkflow",
  "ResumeWorkflowRun",
  ...Object.values(COMPUTER_USE_TOOL_NAMES),
];

/** Prompt sizes a profile may set for its task (specs/agent-profiles.md). */
export const MAIN_AGENT_PROFILE_PROMPT_PROFILES = ["full", "compact", "minimal"] as const;
export type MainAgentProfilePromptProfile = (typeof MAIN_AGENT_PROFILE_PROMPT_PROFILES)[number];

/** Composer permission defaults a profile may declare: Ask before changes, Edit automatically, Full access. */
export const MAIN_AGENT_PROFILE_PERMISSION_DEFAULTS = ["ask", "edit", "full"] as const;
export type MainAgentProfilePermissionDefault =
  (typeof MAIN_AGENT_PROFILE_PERMISSION_DEFAULTS)[number];

/**
 * Names of Orvlet's built-in MCP servers. A name alone never exempts a server from a profile's
 * `mcpServers` list: only servers the Host supplied as built-in (`mcp.builtInServerNames` in the
 * agent's runtime configuration) are exempt, so a user or project server with one of these names
 * follows the list like any other.
 */
export const BUILT_IN_MCP_SERVER_NAMES: readonly string[] = [
  "node_repl",
  "apple_data",
  "computer-use",
  "computer_use",
];

/** What a session keeps of its profile; applied again on resume instead of re-reading the file. */
/** Upper bound of a profile's `maxToolSteps`. */
export const MAIN_AGENT_PROFILE_MAX_TOOL_STEPS = 200;

export const AGENT_SPECULATION_MODES = ["auto", "off", "mtp", "dflash2", "dspark", "self"] as const;
export type AgentSpeculationMode = (typeof AGENT_SPECULATION_MODES)[number];

/**
 * Per-agent generation defaults (specs/agent-profiles.md, "Generation defaults"): every field is
 * optional; absent inherits the model family's default (sampling) or the engine's load-time choice
 * (speculation). The values only ever set request sampling, never permissions.
 */
export const agentGenerationDefaultsSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(0).max(500).optional(),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
    speculation: z.enum(AGENT_SPECULATION_MODES).optional(),
  })
  .strict();
export type AgentGenerationDefaults = z.infer<typeof agentGenerationDefaultsSchema>;

/**
 * The speculation mode a measured draft acceptance supports (specs/orvlet-engine-adaptive-draft-width-row-2436.md).
 * A higher accepted share pays for a deeper draft; below a quarter the draft costs more than it saves.
 * Null acceptance means no measurement, so the safe default is off.
 */
export function adaptiveSpeculationDefault(acceptance: number | null | undefined): AgentSpeculationMode {
  if (acceptance === null || acceptance === undefined || !Number.isFinite(acceptance)) return "off";
  if (acceptance >= 0.7) return "self";
  if (acceptance >= 0.55) return "dspark";
  if (acceptance >= 0.4) return "dflash2";
  if (acceptance >= 0.25) return "mtp";
  return "off";
}

const SPECULATION_LABEL: Record<AgentSpeculationMode, string> = {
  auto: "automatic from measured acceptance",
  off: "off",
  mtp: "MTP",
  dflash2: "DFlash2",
  dspark: "DSpark",
  self: "self-speculation",
};

/** The short label the chat shows for a saved speculation setting. */
export function agentSpeculationLabel(mode: AgentSpeculationMode): string {
  return SPECULATION_LABEL[mode];
}

/**
 * The value an agent's saved speculation setting sends with each Orvlet Engine request (row 2585).
 * `auto` keeps the engine's load-time choice; `off` disables speculation for the request; `self`
 * asks for GGUF n-gram self-speculation. A strategy whose weights belong to the load (a draft model,
 * MTP, DFlash2, DSpark) keeps the load's choice and is reported as `auto`.
 */
export function engineSpeculationRequest(mode: AgentSpeculationMode | undefined): "auto" | "off" | "self" | undefined {
  if (mode === undefined) return undefined;
  if (mode === "off") return "off";
  if (mode === "self") return "self";
  return "auto";
}

/** One compact line for the chat: what this agent's requests use. */
export function describeAgentGenerationDefaults(defaults: AgentGenerationDefaults): string {
  return [
    defaults.temperature !== undefined ? `temperature ${defaults.temperature}` : null,
    defaults.topP !== undefined ? `top-p ${defaults.topP}` : null,
    defaults.topK !== undefined ? `top-k ${defaults.topK}` : null,
    defaults.maxOutputTokens !== undefined ? `max ${defaults.maxOutputTokens} tokens` : null,
    defaults.speculation !== undefined ? `speculation ${SPECULATION_LABEL[defaults.speculation]}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export const mainAgentProfileSnapshotSchema = z
  .object({
    version: z.literal(1),
    id: mainAgentProfileIdSchema,
    name: z.string().min(1).max(64),
    instructions: z.string().max(MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS),
    /** Visibility allowlist; absent keeps every tool. Never an approval list. */
    toolAllowlist: z.array(z.string().min(1)).max(256).optional(),
    toolDisallowlist: z.array(z.string().min(1)).max(256),
    readOnly: z.boolean(),
    planOnStart: z.boolean(),
    /** Where a custom profile came from (additive); keys its private database (specs/agent-data.md). */
    source: z.enum(["user", "project"]).optional(),
    /** A plugin agent's installed plugin id (`name@marketplace`); keys its private database. */
    pluginId: z.string().min(1).max(400).optional(),
    /** Opaque local home key for a custom profile's own skills and memory namespace. */
    profileHomeKey: z
      .string()
      .regex(/^[a-f0-9]{32}$/u)
      .optional(),
    /** Opt-in private provider configuration and Host credential namespace; never a permission grant. */
    providerIsolation: z.literal("profile").optional(),
    /** Workspace key for the profile's project/local memory scope. It contains no path or identity. */
    profileWorkspaceKey: z
      .string()
      .regex(/^[a-f0-9]{32}$/u)
      .optional(),
    /** Existing subagent memory scope, also applied to custom main-agent profiles. */
    memory: z.enum(["user", "project", "local"]).optional(),
    /** Skill names/qualified names allowed for this custom main-agent profile. Empty means none. */
    skills: z.array(z.string().min(1).max(128)).max(128).optional(),
    modelSelection: modelSelectionSchema.optional(),
    /** Sampling, output and speculation defaults of this agent's task. */
    generationDefaults: agentGenerationDefaultsSchema.optional(),
    /** Prompt size of the task's main agent for every model it uses. */
    promptProfile: z.enum(MAIN_AGENT_PROFILE_PROMPT_PROFILES).optional(),
    /** MCP servers whose tools the task may use; built-in servers are never hidden. */
    mcpServers: z.array(z.string().min(1).max(128)).max(64).optional(),
    /** Built-in servers this profile hides too (specs/dots.md: node_repl, apple_data). Only narrows. */
    hiddenBuiltInMcpServers: z.array(z.string().min(1).max(128)).max(16).optional(),
    /** false: extension tools are not registered for the task (specs/dots.md). */
    extensionTools: z.literal(false).optional(),
    /**
     * Model steps per turn that may call tools (specs/dots.md, "Bounded runs"). After that many, one
     * more step is offered no tools and its text ends the turn. Only narrows.
     */
    maxToolSteps: z.number().int().min(1).max(MAIN_AGENT_PROFILE_MAX_TOOL_STEPS).optional(),
    /**
     * Opt-in re-anchor of the original request after a long tool trajectory
     * (specs/agent-loop-reanchor.md). Absent means off.
     */
    reanchor: z
      .object({
        afterToolSteps: z.number().int().min(1).max(MAIN_AGENT_PROFILE_MAX_TOOL_STEPS),
        afterToolOutputTokens: z.number().int().min(1).max(2_000_000).optional(),
        maxAnchors: z.number().int().min(1).max(3).optional(),
        /** Quote the exact request instead of the neutral frame (measured worse; see the spec). */
        quoteRequest: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** Default advisor model of the task (specs/advisor-model.md); grants nothing. */
    advisorModel: z
      .object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(400) })
      .strict()
      .optional(),
  })
  .strict();
export type MainAgentProfileSnapshot = z.infer<typeof mainAgentProfileSnapshotSchema>;

/** The conversation snapshot's `config.agentProfile` (additive). */
export const sessionAgentProfileStateSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    /** Additive: what the task's requests use, so the chat can show it. */
    generationDefaults: agentGenerationDefaultsSchema.optional(),
  })
  .strict();
export type SessionAgentProfileState = z.infer<typeof sessionAgentProfileStateSchema>;

/**
 * Settings → Agent behavior → Default agent for new tasks (specs/agent-profiles.md): the profile a
 * new-task draft starts with. These built-ins may be chosen; anything else reads as Default.
 * Dot remains a valid saved value while it is off, but profile creation still fails closed then.
 */
export const DEFAULT_AGENT_PROFILE_SETTING_VALUES = [
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  DOT_MAIN_AGENT_PROFILE_ID,
] as const;
export type DefaultAgentProfileSetting = (typeof DEFAULT_AGENT_PROFILE_SETTING_VALUES)[number];

export function resolveDefaultAgentProfileSetting(value: unknown): DefaultAgentProfileSetting {
  return value === ORCHESTRATOR_MAIN_AGENT_PROFILE_ID || value === DOT_MAIN_AGENT_PROFILE_ID
    ? value
    : DEFAULT_MAIN_AGENT_PROFILE_ID;
}
