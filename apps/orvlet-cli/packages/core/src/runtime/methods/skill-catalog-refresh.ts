// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Skill catalog refresh at the task's idle point (specs/skill-catalog-idle-refresh.md, row 2082): a skill
// turned off or on, added, removed or edited on disk reaches an open task when its next turn starts (the
// previous turn has settled), without /reload and without touching a turn that is running. The catalog is
// only replaced when it differs, so an unchanged catalog keeps the provider's prompt cache.
import type { SkillLoadOutcome, SkillMetadata, TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

function entryOf(skill: SkillMetadata): string {
  return JSON.stringify([
    skill.name,
    skill.qualifiedName ?? "",
    skill.path,
    skill.description,
    skill.whenToUse ?? "",
    skill.safeToAutoLoad,
    skill.policy ?? null,
  ]);
}

/** A stable fingerprint of what the model is told about skills: names, descriptions and policies. */
export function skillCatalogSignature(outcome: SkillLoadOutcome | undefined): string {
  return (outcome?.skills ?? []).map(entryOf).sort().join("\n");
}

export interface SkillCatalogRefreshResult {
  changed: boolean;
  added: string[];
  removed: string[];
}

/**
 * Reads the skill catalog again and replaces the task's when it differs. A failed read keeps the previous
 * catalog (nothing is reported as removed). Only tasks of their own: subagents and workflow actors keep
 * the catalog they started with.
 */
export async function refreshSkillCatalogAtIdle(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SkillCatalogRefreshResult> {
  const unchanged: SkillCatalogRefreshResult = { changed: false, added: [], removed: [] };
  if (!runtime.skillPort || runtime.config.subagentContext || runtime.config.workflowActor) return unchanged;
  let next: SkillLoadOutcome;
  try {
    next = await runtime.skillPort.discoverSkills({ workingDirectory: runtime.workspaceRoot, trace: traceContext });
  } catch (error) {
    runtime.logger?.warn("Skill catalog refresh failed; the previous catalog stays", {
      event: "skills.idle_refresh_failed",
      module: "core.runtime",
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return unchanged;
  }
  const previous = runtime.skillLoadOutcome;
  if (skillCatalogSignature(previous) === skillCatalogSignature(next)) return unchanged;
  runtime.skillLoadOutcome = next;
  const before = new Set((previous?.skills ?? []).map((skill) => skill.name));
  const after = new Set(next.skills.map((skill) => skill.name));
  const result = {
    changed: true,
    added: [...after].filter((name) => !before.has(name)).sort(),
    removed: [...before].filter((name) => !after.has(name)).sort(),
  };
  runtime.logger?.info("Skill catalog refreshed at the task's idle point", {
    event: "skills.idle_refreshed",
    module: "core.runtime",
    skillCount: after.size,
    added: result.added.length,
    removed: result.removed.length,
  });
  return result;
}
