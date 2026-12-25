// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Skill loading mode (specs/skill-on-demand-loading.md, row 2423): in `inline` mode the instructions of the
// skills that are not selected for on-demand loading are placed in the request; selected skills (and every
// skill in the default `on_demand` mode) load only when the model asks. Sizes of selected skills are read
// without their text so the saved context can be shown.
import {
  formatInlineSkills,
  isSkillSelectedOnDemand,
  normalizeSkillLoading,
  planSkillLoading,
  type SkillLoadingCandidate,
} from "@orvlet/shared/skill-loading";
import type { SkillMetadata, TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

/** Reads the sizes (and, for inline skills, the text) once when the task's context starts. A failed read leaves the skill on demand. */
export async function resolveSkillLoadingPlan(runtime: AgentRuntimeInternal, traceContext: TraceContext): Promise<void> {
  const config = normalizeSkillLoading(runtime.config.skillLoading);
  runtime.skillLoadingPlan = undefined;
  runtime.skillInlineText = undefined;
  const skills = runtime.skillLoadOutcome?.skills ?? [];
  const port = runtime.skillPort;
  if (!port || skills.length === 0) return;
  if (config.mode === "on_demand" && config.onDemand.length === 0) return;
  // Subagents and workflow actors keep the plain catalog.
  if (runtime.config.subagentContext || runtime.config.workflowActor) return;

  const relevant = skills.filter((skill) => config.mode === "inline" || isSkillSelectedOnDemand(skill, config));
  const bodies = new Map<string, string>();
  const candidates: SkillLoadingCandidate[] = [];
  for (const skill of relevant) {
    try {
      const wantsBody = config.mode === "inline" && !isSkillSelectedOnDemand(skill, config);
      const content = await port.loadSkill(
        {
          name: skill.qualifiedName ?? skill.name,
          workingDirectory: runtime.workingDirectory,
          // Inline text is cut to the per-skill cap; a selected skill only needs its size.
          maxBytes: wantsBody ? 24_000 : 1,
          trace: traceContext,
        },
        {},
      );
      candidates.push({ name: skill.name, ...(skill.qualifiedName ? { qualifiedName: skill.qualifiedName } : {}), path: skill.path, sizeBytes: content.sizeBytes });
      if (wantsBody) bodies.set(skill.name, content.content);
    } catch (error) {
      runtime.logger?.warn("Skill instructions could not be read for the loading plan; the skill stays on demand", {
        event: "skills.loading_plan_read_failed",
        module: "core.runtime",
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  const plan = planSkillLoading(candidates, config);
  runtime.skillLoadingPlan = plan;
  if (plan.inline.length > 0) {
    runtime.skillInlineText = formatInlineSkills(
      plan.inline.map((entry) => ({ name: entry.name, path: entry.path, content: bodies.get(entry.name) ?? "" })),
    );
  }
}

/** What a skill's row in the context report says about how it loads. */
export function skillLoadState(runtime: AgentRuntimeInternal, skill: SkillMetadata): { loadMode: "inline" | "on_demand"; instructionTokens?: number; savedTokens?: number } {
  const plan = runtime.skillLoadingPlan;
  const inline = plan?.inline.find((entry) => entry.name === skill.name);
  if (inline) return { loadMode: "inline", instructionTokens: inline.tokens };
  const selected = plan?.selected.find((entry) => entry.name === skill.name);
  if (selected) return { loadMode: "on_demand", instructionTokens: selected.tokens, savedTokens: selected.tokens };
  return { loadMode: "on_demand" };
}
