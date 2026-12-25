import type { ModelToolContract } from "../deps.js";
import { registerBuiltInTools } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import {
  resolveBuiltInToolAllowlist,
  resolveRuntimeDynamicWorkflowToolsIncluded,
} from "../helpers/tool-allowlist.js";
import { isToolNameDisallowed } from "../../tool/tool-visibility.js";

export function resolveRuntimeEmbeddedSearchEnabled(runtime: AgentRuntimeInternal): boolean {
  const builtInToolAllowlist = resolveBuiltInToolAllowlist(runtime.config);
  const decision = resolveEmbeddedSearchBranchCapability({
    bashAvailable:
      (builtInToolAllowlist === undefined || builtInToolAllowlist.includes("Bash")) &&
      !isToolNameDisallowed("Bash", runtime.config.toolDisallowlist),
  });
  return decision.useEmbeddedSearchBranch;
}

export function refreshBranchAwareBuiltInTools(runtime: AgentRuntimeInternal): void {
  const embeddedSearchEnabled = resolveRuntimeEmbeddedSearchEnabled(runtime);
  if (embeddedSearchEnabled) {
    runtime.registry.unregister("Glob");
    runtime.registry.unregister("Grep");
  }

  registerBuiltInTools(runtime.registry, {
    bashTimeoutPolicy: runtime.config.bashTimeoutPolicy,
    includeSkill: Boolean(runtime.skillPort),
    includeAgent: Boolean(runtime.subagentPort),
    embeddedSearchEnabled,
    // Keeps the lsp_* tools and the Edit/Write post-edit diagnostics wrapper (specs/lsp.md).
    ...(runtime.lspPort ? { lsp: runtime.lspPort } : {}),
    // Keeps the format-after-edits wrapper (specs/auto-format.md).
    ...(runtime.formatterPort ? { formatter: runtime.formatterPort } : {}),
    ...(runtime.structuralSearchPort ? { structuralSearch: runtime.structuralSearchPort } : {}),
    // This function is**The second**
    // Ignorsing is safe; but the polarity of the dynamic work flow of the gray door is the opposite — "the absence is opened,” the ignorance is equal to the first installed shaving
    // Ten tools in shell The first time it was added ( registry.register It will cover the same name
    // silentDuplicateWarnings It is also the case that the police have to go away, so the whole process is silent runtime-tools.ts
    // Sharing the same helper, You cannot rewrite the judgment here.
    includeDynamicWorkflow: resolveRuntimeDynamicWorkflowToolsIncluded(runtime.config),
    agentProfiles: runtime.config.subagents?.profiles,
    ...(runtime.config.subagents?.disabledBuiltInAgents
      ? { disabledBuiltInAgents: runtime.config.subagents.disabledBuiltInAgents }
      : {}),
    allowedTools: resolveBuiltInToolAllowlist(runtime.config),
    disallowedTools: runtime.config.toolDisallowlist,
    silentDuplicateWarnings: true,
  });
  runtime.cachedTools = null;
}

export function filterEmbeddedSearchRuntimeVisibleTools(
  runtime: AgentRuntimeInternal,
  tools: ModelToolContract[],
): ModelToolContract[] {
  if (!resolveRuntimeEmbeddedSearchEnabled(runtime)) return tools;
  return tools.filter((tool) => tool.name !== "Glob" && tool.name !== "Grep");
}
