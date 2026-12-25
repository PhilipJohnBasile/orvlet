// The settings page's access to the agent customization files of the local Host
// (specs/prompt-templates.md, specs/stream-rules.md, specs/skill-curator.md). Types only; the
// node implementation is agentCustomizationService.ts.
import { ServiceChannels } from "@orvlet/shared";
import type { PromptTemplatesFile, PromptTemplatesSave } from "@orvlet/shared/prompt-templates";
import type { StreamRuleIssue, StreamRulesFile } from "@orvlet/shared/stream-rules";
import type { SkillUsageFile } from "@orvlet/shared/skill-curator";
import type { DesignGateView } from "@orvlet/shared/design-gate";
import type { ResolvedSubagentPolicy, SubagentLimitsFile, SubagentLimitsSave } from "@orvlet/shared/subagent-limits";
import type { WorkspaceProvidersView } from "@orvlet/shared/workspace-model-providers";
import { createServiceDescriptor } from "../descriptors.js";

export interface StreamRulesScopeView {
  path: string;
  exists: boolean;
  file: StreamRulesFile;
  issues: StreamRuleIssue[];
}

export interface StreamRulesView {
  user: StreamRulesScopeView;
  /** Present when a local project folder was given. */
  project?: StreamRulesScopeView & { trusted: boolean };
}

export interface WorkspaceCustomizationTarget {
  workspacePath?: string;
  workspaceIdentity?: string;
}

export interface IAgentCustomizationService {
  getPromptTemplates(): Promise<{ path: string; file: PromptTemplatesFile }>;
  /** Saves one section's override for one scope; locked sections are refused. */
  savePromptTemplate(save: PromptTemplatesSave): Promise<{ path: string; file: PromptTemplatesFile }>;
  getStreamRules(target: WorkspaceCustomizationTarget): Promise<StreamRulesView>;
  /** Replaces a scope's rules. Invalid rules are refused with the first reason. */
  saveStreamRules(
    params: WorkspaceCustomizationTarget & { scope: "user" | "project"; file: StreamRulesFile },
  ): Promise<StreamRulesView>;
  getSkillUsage(): Promise<SkillUsageFile>;
  /** Subagent limits (specs/subagent-limits.md): the file, the project's key and its effective policy. */
  getSubagentLimits(target: WorkspaceCustomizationTarget): Promise<SubagentLimitsView>;
  /** The design gate setting (specs/design-gate.md): on unless the user turned it off. */
  getDesignGate(): Promise<DesignGateView>;
  saveDesignGate(params: { enabled: boolean }): Promise<DesignGateView>;
  /** Sets or clears the global default or one project's override; an invalid count is refused. */
  saveSubagentLimits(params: WorkspaceCustomizationTarget & { save: SubagentLimitsSave }): Promise<SubagentLimitsView>;
  /** Per-workspace provider switches (specs/workspace-model-provider-switch.md, row 3182). */
  getWorkspaceProviders(target: WorkspaceCustomizationTarget): Promise<WorkspaceProvidersView>;
  /** Turns one provider off or back on for this project only; the last one on clears the entry. */
  setWorkspaceProvider(
    params: WorkspaceCustomizationTarget & { providerId: string; enabled: boolean },
  ): Promise<WorkspaceProvidersView>;
  /** Drops this project's switches so it follows the global provider settings again. */
  resetWorkspaceProviders(target: WorkspaceCustomizationTarget): Promise<WorkspaceProvidersView>;
}

export interface SubagentLimitsView {
  path: string;
  file: SubagentLimitsFile;
  /** True when the stored file was unreadable and the empty one is shown. */
  invalid: boolean;
  /** `workspaceIdentity?.trim() || workspacePath`, or undefined without a project. */
  projectKey?: string;
  effective: ResolvedSubagentPolicy;
}

export const IAgentCustomizationService = createServiceDescriptor<IAgentCustomizationService>(
  ServiceChannels.AgentCustomization,
);
