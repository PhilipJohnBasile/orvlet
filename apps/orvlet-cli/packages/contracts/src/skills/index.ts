// ============================================================
// Skill Contracts - reusable local instruction packs
// ============================================================

import type { ExecutionContext, TraceContext } from "../tracing/tracer.js";

export type SkillScope = "project" | "user" | "system" | "admin";

/** `sdk`: an in-code skill of an SDK session; it has no folder (specs/sdk-inline-skills.md). */
export type SkillSource = "agents" | "orvlet" | "bundled" | "plugin" | "remote" | "sdk";

export type SkillDiagnosticSeverity = "warning" | "error";

export type SkillDiagnosticCode =
  | "skill_root_not_found"
  | "skill_scan_failed"
  | "skill_read_failed"
  | "skill_missing_frontmatter"
  | "skill_invalid_frontmatter"
  | "skill_missing_name"
  | "skill_invalid_name"
  | "skill_missing_description"
  | "skill_description_too_long"
  | "skill_unknown_frontmatter"
  | "skill_duplicate_name"
  | "skill_too_large"
  | "skill_not_found";

export interface SkillRoot {
  path: string;
  scope: SkillScope;
  source: SkillSource;
  priority: number;
  /** which belongs plugin The Complete id; only plugin root Available . */
  pluginId?: string;
}

export interface SkillPolicy {
  allowImplicitInvocation?: boolean;
}

/** Display data from `agents/orvlet.json` (specs/skill-run-settings.md, "Skill metadata file"). */
export interface SkillInterfaceMetadata {
  displayName?: string;
  shortDescription?: string;
  icon?: string;
  brandColor?: string;
  defaultPrompt?: string;
}

export interface SkillMetadata {
  name: string;
  description: string;
  whenToUse?: string;
  pluginName?: string;
  /** which belongs plugin The Complete id; non- plugin skill not set up. */
  pluginId?: string;
  qualifiedName?: string;
  path: string;
  directory: string;
  rootPath: string;
  scope: SkillScope;
  source: SkillSource;
  safeToAutoLoad: boolean;
  frontmatterKeys: string[];
  policy?: SkillPolicy;
  /** `effort:` reasoning level the skill asks for while it is active (row 1834). */
  effort?: string;
  /** `disallowed-tools:` tools removed while the skill is active (row 1834). */
  disallowedTools?: string[];
  /** `memory:` the skill's own persistent memory scope (row 1834). */
  memory?: "user" | "project" | "local";
  /** The skill's metadata file for pickers (row 1888). */
  interface?: SkillInterfaceMetadata;
}

/** Skill tool result The minimum allowable cross-border spread metadata; Not containing original or description. */
export interface SkillTelemetryMetadata {
  qualifiedName?: string;
  pluginId?: string;
  source?: SkillSource;
}

export interface SkillDiagnostic {
  code: SkillDiagnosticCode;
  severity: SkillDiagnosticSeverity;
  message: string;
  path?: string;
  skillName?: string;
}

export interface SkillLoadOutcome {
  skills: SkillMetadata[];
  diagnostics: SkillDiagnostic[];
  totalDiscovered: number;
}

export interface SkillContent {
  metadata: SkillMetadata;
  content: string;
  baseDirectory: string;
  bytesRead: number;
  sizeBytes: number;
  truncated: boolean;
}

export interface SkillDiscoverRequest {
  workingDirectory: string;
  roots?: SkillRoot[];
  /**
   * Roots searched after `roots` (or the default roots), for skills inherited from other agent
   * tools (specs/config-inheritance.md). A skill whose name is already taken is skipped.
   */
  additionalRoots?: SkillRoot[];
  trace?: TraceContext;
}

export interface SkillLoadRequest {
  name: string;
  workingDirectory: string;
  roots?: SkillRoot[];
  /** See `SkillDiscoverRequest.additionalRoots`. */
  additionalRoots?: SkillRoot[];
  maxBytes?: number;
  trace?: TraceContext;
}

export interface SkillOperationOptions {
  signal?: AbortSignal;
  context?: ExecutionContext;
}

export interface SkillPort {
  discoverSkills(
    request: SkillDiscoverRequest,
    options?: SkillOperationOptions,
  ): Promise<SkillLoadOutcome>;
  loadSkill(request: SkillLoadRequest, options?: SkillOperationOptions): Promise<SkillContent>;
}

export interface SkillConfig {
  enabled: boolean;
  includeInstructions: boolean;
  metadataBudget: number;
  roots: string[];
}
