export type SkillScope = "workspace" | "user" | "plugin";

export interface SkillMetadata {
  slug?: string;
  version?: string;
  ownerId?: string;
  publishedAt?: number;
}

/** Display data from a skill's metadata file (specs/skill-run-settings.md, "Skill metadata file"). */
export type { SkillInterface } from "./skill-interface.js";
import type { SkillInterface } from "./skill-interface.js";

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  body: string;
  path: string;
  /**
   * Discover the primary phase of life SKILL.md The road (not passed) realpath to analyze).
   * The soft chain skills `path` is realpath The target document,`sourcePath` It is directed `~/.orvlet/skills/<name>` The link below,
   * You must use it to delete only the link and not the target `path` the same.
   */
  sourcePath?: string;
  scope: SkillScope;
  enabled: boolean;
  /** plugin scope The source is the plugin name; other scope Stay empty. */
  pluginName?: string;
  /** plugin scope The source is complete ID (name@marketplace); previous payload The province is missing. */
  pluginId?: string;
  metadata?: SkillMetadata;
  /** Display name, short description, icon, brand colour and default prompt for the skill picker. */
  interface?: SkillInterface;
}

export interface SkillsCapability {
  userScopeAvailable: boolean;
  userScopeReason?: "desktop_only";
}

export type SkillDiagnosticSeverity = "warning" | "error";

/** and orvlet-cli `SkillDiagnosticCode` Synchronizes. Change with changes apps/orvlet-cli/packages/contracts/src/skills/index.ts. */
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

export interface SkillDiagnostic {
  code: SkillDiagnosticCode;
  severity: SkillDiagnosticSeverity;
  message: string;
  path?: string;
  skillName?: string;
}

export interface SkillsListResult {
  skills: SkillSummary[];
  capability: SkillsCapability;
  diagnostics: SkillDiagnostic[];
}

export interface SkillsPromptContext {
  prompt: string;
  activatedSkillNames: string[];
}
