// The effects of the skills loaded in the current turn (row 1834, specs/skill-run-settings.md):
// removed tools and a reasoning effort apply to the model requests of the rest of the turn and end
// with it. Runtime-only; nothing is persisted.
import type { Model, TraceContext } from "./deps.js";
import type { SkillRunEffects, SkillRunPort } from "../tool/skill-run-port.js";
import { loadPersistentAgentMemory } from "../subagent/persistent-memory.js";
import { recordLoadedSkill } from "./skill-reattach.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { AgentRuntimeDeps } from "./types.js";

const activations = new WeakMap<object, Map<string, SkillRunEffects>>();

export function clearSkillActivations(runtime: object): void {
  activations.delete(runtime);
}

export function activateSkillEffects(runtime: object, effects: SkillRunEffects): void {
  const known = activations.get(runtime) ?? new Map<string, SkillRunEffects>();
  known.set(effects.skill, effects);
  activations.set(runtime, known);
}

/** Tools the active skills remove, for the turn's tool list. */
export function skillDisallowedTools(runtime: object): string[] {
  return [...new Set([...(activations.get(runtime)?.values() ?? [])].flatMap((entry) => [...entry.disallowedTools]))];
}

/** The reasoning effort of the latest activated skill that asked for one. */
export function skillEffort(runtime: object): string | undefined {
  return [...(activations.get(runtime)?.values() ?? [])].reverse().find((entry) => entry.effort)?.effort;
}

/**
 * The model for the next request of a turn with an active skill effort: the same model bound to the
 * skill's level when the model offers it, else the model as it is. A model that does not list the
 * level is never given it.
 */
export function modelWithSkillEffort(runtime: object, model: Model): Model {
  const effort = skillEffort(runtime);
  if (!effort || model.options.reasoningLevel === effort) return model;
  if (!model.optionSpecs.reasoningLevel?.values?.includes(effort)) return model;
  return model.bind({ ...model.options, reasoningLevel: effort });
}

export function createSkillRunPort(runtime: AgentRuntimeInternal, deps: AgentRuntimeDeps): SkillRunPort {
  return {
    activate: (effects) => activateSkillEffects(runtime, effects),
    loaded: (skill) => recordLoadedSkill(runtime, skill),
    async memoryPrompt({ skill, scope }) {
      const memory = await loadPersistentAgentMemory({
        fileSystemPort: deps.fileSystemPort,
        memory: runtime.config.memory,
        ...(runtime.logger ? { logger: runtime.logger } : {}),
        profile: { name: `skill-${skill}`, description: "", systemPrompt: "", source: "user", memory: scope },
        traceContext: runtime.rootTraceContext as TraceContext,
        workspaceRoot: runtime.workspaceRoot,
      });
      return memory?.prompt;
    },
  };
}
