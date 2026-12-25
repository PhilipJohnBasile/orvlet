// Live refresh of a task profile's generation defaults (specs/agent-profiles.md, "Live refresh of
// generation defaults"). Only the generation defaults change; tools, read-only, memory and every other
// profile field stay as the task's snapshot set them, so a refresh can never loosen a task.
import type { AgentGenerationDefaults } from "@orvlet/shared";
import type { AgentRuntimeInternal } from "../internal.js";

export function getAgentProfileGenerationDefaults(
  this: AgentRuntimeInternal,
): AgentGenerationDefaults | undefined {
  return this.config.agentProfile?.generationDefaults;
}

/** Applies from the task's next model request. A task without a profile ignores the call. */
export function setAgentProfileGenerationDefaults(
  this: AgentRuntimeInternal,
  defaults: AgentGenerationDefaults | undefined,
): void {
  const profile = this.config.agentProfile;
  if (!profile) return;
  const { generationDefaults: _previous, ...rest } = profile;
  this.config.agentProfile = defaults ? { ...rest, generationDefaults: defaults } : rest;
}
