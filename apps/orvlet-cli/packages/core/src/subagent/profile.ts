import { basename } from "node:path";
import { GENERAL_PURPOSE_AGENT_TYPE, buildGeneralPurposeSystemPrompt } from "./general-purpose.js";
import { EXPLORE_AGENT_TYPE } from "./explore.js";
import { formatExploreAllowedToolsForAgentDescription } from "./explore-tools.js";
import { parseAgentFrontmatter, splitMarkdownFrontmatter } from "./profile-frontmatter.js";
import { filterSubagentChildToolNames } from "./tool-policy.js";
import type { ModelSelection } from "@orvlet/shared";
import { parseAgentAutoCompactThreshold } from "@orvlet/shared";
import { parseGenerationDefaults } from "./profile-generation-defaults.js";
import { resolveProfileModelSelection } from "./profile-model-selection.js";
import { FORK_AGENT_TYPE, createBuiltInForkAgentProfile } from "./fork-profile.js";
import { SPECIALIST_AGENT_TYPES, createBuiltInSpecialistProfile, type SpecialistAgentType } from "./builtin-specialists.js";

export const DEFAULT_SUBAGENT_TYPE = GENERAL_PURPOSE_AGENT_TYPE;

export type BuiltInSubagentModelSelectionOverrides = Partial<
  Record<typeof DEFAULT_SUBAGENT_TYPE | typeof EXPLORE_AGENT_TYPE | SpecialistAgentType, ModelSelection>
>;

export type {
  AgentMemoryScope,
  AgentPermissionMode,
  AgentProfile,
  AgentProfilePermissionDefault,
  AgentProfilePromptProfile,
  AgentProfileSource,
} from "./profile-types.js";
import type { AgentMemoryScope, AgentPermissionMode, AgentProfile, AgentProfileSource } from "./profile-types.js";

export interface AgentProfileParseDiagnostic {
  code: string;
  message: string;
  path?: string;
}

export interface AgentProfileLoadResult {
  diagnostics: AgentProfileParseDiagnostic[];
  profiles: AgentProfile[];
}

const VALID_COLORS = new Set<NonNullable<AgentProfile["color"]>>([
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
]);

const VALID_PERMISSION_MODES = new Set<AgentPermissionMode>(["auto", "plan"]);

const VALID_MEMORY_SCOPES = new Set<AgentMemoryScope>(["user", "project", "local"]);

export function createBuiltInExploreAgentProfile(
  options: { modelSelection?: ModelSelection } = {},
): AgentProfile {
  return {
    name: EXPLORE_AGENT_TYPE,
    description:
      'Read-only search agent for broad fan-out searches - when answering means sweeping many files, directories, or naming conventions and you only need the conclusion, not the file dumps. It reads excerpts rather than whole files, so it locates code; it doesn\'t review or audit it. Specify search breadth: "medium" for moderate exploration, "very thorough" for multiple locations and naming conventions.',
    color: "cyan",
    injectAgentsMd: false,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    source: "built-in",
    systemPrompt: "",
    tools: ["Bash", "Glob", "Grep", "Read", "WebFetch", "WebSearch", "TodoWrite"],
  };
}

export function isBuiltInExploreAgentProfile(
  profile: Pick<AgentProfile, "name" | "source">,
): boolean {
  // user/The project profile Can be covered by the same name Explore, Integrated behavior cannot be applied only by name.
  return profile.name === EXPLORE_AGENT_TYPE && profile.source === "built-in";
}

export function normalizeAgentProfiles(
  profiles: readonly AgentProfile[],
  options: {
    builtInModelSelectionOverrides?: BuiltInSubagentModelSelectionOverrides;
    /** The user's "General-purpose subagent" prompt template (specs/prompt-templates.md). */
    generalPurposeSystemPrompt?: string;
    /** Built-in subagents the user turned off (Explore, Research, Review, Debug); general-purpose and fork cannot be turned off. */
    disabledBuiltInAgents?: readonly string[];
  } = {},
): AgentProfile[] {
  const overrides = options.builtInModelSelectionOverrides ?? {};
  const active = new Map<string, AgentProfile>();
  active.set(
    DEFAULT_SUBAGENT_TYPE,
    createBuiltInGeneralPurposeAgentProfile({
      modelSelection: overrides[DEFAULT_SUBAGENT_TYPE],
      ...(options.generalPurposeSystemPrompt ? { systemPrompt: options.generalPurposeSystemPrompt } : {}),
    }),
  );
  active.set(
    EXPLORE_AGENT_TYPE,
    createBuiltInExploreAgentProfile({
      modelSelection: overrides[EXPLORE_AGENT_TYPE],
    }),
  );
  for (const specialist of SPECIALIST_AGENT_TYPES) active.set(specialist, createBuiltInSpecialistProfile(specialist, overrides[specialist]));
  active.set(FORK_AGENT_TYPE, createBuiltInForkAgentProfile());
  for (const disabled of options.disabledBuiltInAgents ?? []) {
    if (disabled === EXPLORE_AGENT_TYPE || (SPECIALIST_AGENT_TYPES as readonly string[]).includes(disabled)) active.delete(disabled);
  }
  for (const profile of profiles) {
    active.set(profile.name, profile);
  }
  return Array.from(active.values());
}

export function createBuiltInGeneralPurposeAgentProfile(
  options: { modelSelection?: ModelSelection; systemPrompt?: string } = {},
): AgentProfile {
  return {
    name: DEFAULT_SUBAGENT_TYPE,
    description:
      "Versatile subagent suited for open-ended codebase investigation, cross-file analysis, and multi-step implementation tasks when the target locations are not yet known.",
    // The built-in sub-intelligence body uses clear identity colors, avoiding UI by name hash Then take general-purpose Showed as red.
    color: "blue",
    injectAgentsMd: true,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    source: "built-in",
    systemPrompt: buildGeneralPurposeSystemPrompt(options.systemPrompt),
    tools: ["*"],
  };
}

export function formatAgentProfilesForPrompt(
  profiles: readonly AgentProfile[],
  options: { embeddedSearchEnabled?: boolean; disabledBuiltInAgents?: readonly string[] } = {},
): string | null {
  const active = normalizeAgentProfiles(profiles, {
    ...(options.disabledBuiltInAgents ? { disabledBuiltInAgents: options.disabledBuiltInAgents } : {}),
  }).filter((profile) => profile.delegation !== false);
  if (active.length === 0) return null;

  return [
    "Available agent types and the tools they have access to:",
    ...active.map((profile) => {
      const tools = isBuiltInExploreAgentProfile(profile)
        ? formatExploreAllowedToolsForAgentDescription(options)
        : profile.tools
          ? filterSubagentChildToolNames(profile.tools, profile.disallowedTools)
          : undefined;
      const toolText = typeof tools === "string" ? tools : tools?.join(", ");
      const suffix = toolText ? ` (Tools: ${toolText})` : "";
      return `- ${profile.name}: ${profile.description}${suffix}`;
    }),
  ].join("\n");
}

export function parseAgentProfileFromMarkdown(input: {
  content: string;
  path?: string;
  source: AgentProfileSource;
}): { diagnostic?: AgentProfileParseDiagnostic; profile?: AgentProfile } {
  const parsed = splitMarkdownFrontmatter(input.content);
  if (!parsed.frontmatter) {
    return {
      diagnostic: {
        code: "agent_missing_frontmatter",
        message: `Agent Markdown must include frontmatter: ${input.path ?? "<inline>"}`,
        path: input.path,
      },
    };
  }

  const { mcpServers, values: frontmatter } = parseAgentFrontmatter(parsed.frontmatter);
  const name = scalarString(frontmatter.name);
  const description = scalarString(frontmatter.description)?.replace(/\\n/gu, "\n");
  if (!name) {
    return missingRequiredDiagnostic("name", input.path);
  }
  if (!description) {
    return missingRequiredDiagnostic("description", input.path);
  }

  const modelSelection = resolveProfileModelSelection(frontmatter);
  const color = normalizeColor(scalarString(frontmatter.color));
  const parsedPermissionMode = normalizePermissionMode(scalarString(frontmatter.permissionMode));
  // Level of Project subagent markdown Deposit in the warehouse, not passed frontmatter the
  // child runtime Up to bypass/yolo; The permission mode accepts only the user-level or credited plug-in configuration.
  // `plan` only restricts, so a project file may request it (specs/agent-profiles.md).
  const permissionMode = input.source === "project" && parsedPermissionMode !== "plan" ? undefined : parsedPermissionMode;
  const maxTurns = normalizePositiveInteger(frontmatter.maxTurns);
  const autoCompact = parseAgentAutoCompactThreshold(frontmatter.autoCompact);
  const memory = parseAgentMemoryScope(frontmatter.memory);
  const effort = parseEffortLevel(frontmatter.effort);
  const projectUserMemory = input.source === "project" && memory === "user";
  const effectiveMemory = projectUserMemory ? undefined : memory;
  const memoryDiagnostic =
    frontmatter.memory !== undefined && memory === undefined
      ? {
          code: "agent_invalid_memory_scope",
          message: `Agent frontmatter memory must be user, project, or local: ${input.path ?? "<inline>"}`,
          path: input.path,
        }
      : projectUserMemory
        ? {
            code: "agent_project_user_memory_ignored",
            message: `A project agent profile cannot use user-wide memory: ${input.path ?? "<inline>"}`,
            path: input.path,
          }
        : undefined;
  if (mcpServers === null) {
    return {
      diagnostic: {
        code: "agent_invalid_mcp_servers",
        message: `Agent frontmatter mcpServers must be a list of parent server names: ${input.path ?? "<inline>"}`,
        path: input.path,
      },
    };
  }

  if (frontmatter.providerIsolation !== undefined && frontmatter.providerIsolation !== "profile") {
    return { diagnostic: { code: "agent_invalid_provider_isolation", message: "Agent providerIsolation must be profile.", path: input.path } };
  }

  const promptProfile = normalizeChoice(scalarString(frontmatter.promptProfile), [
    "full",
    "compact",
    "minimal",
  ] as const);
  const advisorModel = parseAdvisorModelRef(scalarString(frontmatter.advisorModel));
  const generationDefaults = parseGenerationDefaults(frontmatter);
  const defaultPermissionMode = normalizeChoice(scalarString(frontmatter.defaultPermissionMode), [
    "ask",
    "edit",
    "full",
  ] as const);

  return {
    ...(memoryDiagnostic ? { diagnostic: memoryDiagnostic } : {}),
    profile: {
      name,
      description,
      source: input.source,
      systemPrompt: parsed.body.trim(),
      ...(input.path ? { path: input.path } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(color ? { color } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(maxTurns ? { maxTurns } : {}),
      ...(autoCompact ? { autoCompact } : {}),
      ...(effectiveMemory ? { memory: effectiveMemory } : {}),
      ...(effort ? { effort } : {}),
      ...optionalList("tools", frontmatter.tools),
      ...optionalList("disallowedTools", frontmatter.disallowedTools),
      ...(Object.hasOwn(frontmatter, "skills")
        ? {
            skills: [
              ...new Set(
                (normalizeStringList(frontmatter.skills) ?? [])
                  .map((name) => name.trim())
                  .filter(Boolean),
              ),
            ],
          }
        : {}),
      ...optionalList("environment", frontmatter.environment),
      ...(scalarString(frontmatter.isolation) === "clone" ? { isolation: "clone" as const } : {}),
      ...optionalBoolean("background", frontmatter.background),
      ...optionalBoolean("fork", frontmatter.fork),
      ...optionalBoolean("delegation", frontmatter.delegation),
      ...optionalBoolean("injectAgentsMd", frontmatter.injectAgentsMd),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(promptProfile ? { promptProfile } : {}),
      ...(frontmatter.providerIsolation === "profile" ? { providerIsolation: "profile" as const } : {}),
      ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
      ...(advisorModel ? { advisorModel } : {}),
      ...(generationDefaults ? { generationDefaults } : {}),
    },
  };
}


/** `advisorModel: <providerId>/<modelId>` (the model id may itself contain `/`). */
export function parseAdvisorModelRef(value: string | undefined): ModelSelection | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return {
    providerId: trimmed.slice(0, slash).trim(),
    modelId: trimmed.slice(slash + 1).trim(),
  } as ModelSelection;
}

function normalizeChoice<T extends string>(value: string | undefined, choices: readonly T[]): T | undefined {
  const lowered = value?.toLowerCase();
  return choices.find((choice) => choice === lowered);
}

/** An effort level name: one lowercase word such as `low`, `medium`, `high`, `xhigh` or `max`. */
export function parseEffortLevel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const level = value.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,23}$/u.test(level) ? level : undefined;
}

function parseAgentMemoryScope(value: unknown): AgentMemoryScope | undefined {
  return typeof value === "string" && VALID_MEMORY_SCOPES.has(value as AgentMemoryScope)
    ? (value as AgentMemoryScope)
    : undefined;
}

function missingRequiredDiagnostic(
  field: string,
  path: string | undefined,
): { diagnostic: AgentProfileParseDiagnostic } {
  return {
    diagnostic: {
      code: "agent_missing_required_frontmatter",
      message: `Agent frontmatter must include ${field}: ${path ?? "<inline>"}`,
      path,
    },
  };
}

function parseToolList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return normalizeToolNames(normalizeStringList(value));
  }
  if (typeof value !== "string") return undefined;
  const result: string[] = [];
  let current = "";
  let parenDepth = 0;
  for (const char of value) {
    if (char === "(") parenDepth += 1;
    if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (parenDepth === 0 && (char === "," || /\s/u.test(char))) {
      if (current.trim()) result.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) result.push(current.trim());
  return normalizeToolNames(result);
}

function optionalList(
  key: "disallowedTools" | "skills" | "tools" | "environment",
  value: unknown,
): Partial<AgentProfile> {
  const list = key === "skills" || key === "environment" ? normalizeStringList(value) : parseToolList(value);
  if (list && list.length > 0) return { [key]: list };
  if (key === "tools" && Array.isArray(value)) {
    return { tools: [] };
  }
  return {};
}

function optionalBoolean(
  key: "background" | "injectAgentsMd" | "fork" | "delegation",
  value: unknown,
): Partial<AgentProfile> {
  if (typeof value === "boolean") return { [key]: value };
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return { [key]: true };
    if (value.toLowerCase() === "false") return { [key]: false };
  }
  return {};
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const list = value.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    return list.length > 0 ? list : undefined;
  }
  if (typeof value !== "string") return undefined;
  const list = value
    .split(/[,\s]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function scalarString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeColor(value: string | undefined): AgentProfile["color"] | undefined {
  if (!value) return undefined;
  return VALID_COLORS.has(value as NonNullable<AgentProfile["color"]>)
    ? (value as NonNullable<AgentProfile["color"]>)
    : undefined;
}

function normalizePermissionMode(value: string | undefined): AgentPermissionMode | undefined {
  if (!value) return undefined;
  return VALID_PERMISSION_MODES.has(value as AgentPermissionMode)
    ? (value as AgentPermissionMode)
    : undefined;
}


function normalizePositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function agentProfileDisplayName(profile: AgentProfile): string {
  return profile.path ? `${profile.name} (${basename(profile.path)})` : profile.name;
}

function normalizeToolNames(values: string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const names = values.map(toolNameFromSpec).filter((item) => item.length > 0);
  return names.length > 0 ? names : undefined;
}

function toolNameFromSpec(value: string): string {
  const trimmed = value.trim();
  const parenIndex = trimmed.indexOf("(");
  if (parenIndex < 0) return trimmed;
  return trimmed.slice(0, parenIndex).trim();
}
