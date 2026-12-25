import type { OrvletProvider, SkillsPromptContext, SkillsListResult } from "@orvlet/shared";
import type { SkillMcpDependencyReadRequest, SkillMcpDependencySnapshot } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import type { SkillImportInspection, SkillImportSource } from "@orvlet/shared/skill-import";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISkillsService {
  getMcpDependencies(params: SkillMcpDependencyReadRequest): Promise<SkillMcpDependencySnapshot>;
  /**
   * The folders skills are read from on this Host (workspace `.orvlet/skills` and user `~/.orvlet/skills`), so the
   * UI can watch them for changes (specs/skill-catalog-idle-refresh.md, "Skills badge"). Optional for older Hosts.
   */
  roots?(params: { workspacePath: string }): Promise<{ workspaceRoot: string; userRoot: string }>;
  list(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
  }): Promise<SkillsListResult>;
  setEnabled(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    scope?: "workspace" | "user" | "plugin";
    skillId: string;
    enabled: boolean;
  }): Promise<void>;
  buildPromptContext(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    prompt: string;
  }): Promise<SkillsPromptContext>;
  /** Copies the specified skill to the general directory (.orvlet/skills); returns the skill path on success. */
  copyToCommon(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    skillId: string;
  }): Promise<{ newPath: string }>;
  /** Removes the specified skill from the general directory (only effective when the skill is located in .orvlet/skills). */
  removeFromCommon(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    skillId: string;
  }): Promise<void>;
  /**
   * Removes local skills (only within the workspace/user scope; plugin scope is rejected).
   * Removes skills from the directory; only paths under the .orvlet/skills or .agents/skills roots are permitted; out-of-bounds paths are rejected.
   */
  deleteSkill(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    skillId: string;
  }): Promise<void>;
  /** Stages a skill from a folder, zip or URL and lists its files and commands; writes nothing to the skills folder (specs/skill-import.md). */
  inspectSkillImport?(params: { source: SkillImportSource }): Promise<SkillImportInspection>;
  /** Installs a reviewed skill into the user skills folder; refuses an existing name unless `replace`. */
  installSkillImport?(params: { inspectionId: string; replace?: boolean }): Promise<{ path: string }>;
  /** Drops a staged review. */
  discardSkillImport?(params: { inspectionId: string }): Promise<void>;
}

export const ISkillsService = createServiceDescriptor<ISkillsService>(ServiceChannels.Skills);
