// Skills reload automatically when their files change (specs/reload-command.md, "Automatic skill
// reload"): at the start of every turn of an open task the skill catalog is read again; a change
// (a skill added, removed or edited, a skill file that cannot be read) is used by that turn and
// reported with a notice row. No restart and no `/reload` are needed.

import type { SkillLoadOutcome, SkillMetadata, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

function skillKey(skill: SkillMetadata): string {
  return skill.path;
}

function skillFingerprint(skill: SkillMetadata): string {
  return JSON.stringify(skill);
}

function diagnosticKey(diagnostic: { code: string; path?: string; message: string }): string {
  return `${diagnostic.code}\u0000${diagnostic.path ?? ""}\u0000${diagnostic.message}`;
}

export interface SkillCatalogChange {
  added: string[];
  removed: string[];
  updated: string[];
  /** Skill files that cannot be read and were not reported before. */
  unreadable: string[];
}

/** What differs between two catalogs; empty lists mean nothing to report. */
export function diffSkillCatalogs(
  previous: SkillLoadOutcome | undefined,
  next: SkillLoadOutcome,
): SkillCatalogChange {
  const before = new Map((previous?.skills ?? []).map((skill) => [skillKey(skill), skill]));
  const after = new Map(next.skills.map((skill) => [skillKey(skill), skill]));
  const added = [...after].filter(([key]) => !before.has(key)).map(([, skill]) => skill.name);
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, skill]) => skill.name);
  const updated = [...after]
    .filter(([key, skill]) => before.has(key) && skillFingerprint(before.get(key)!) !== skillFingerprint(skill))
    .map(([, skill]) => skill.name);
  const known = new Set((previous?.diagnostics ?? []).map(diagnosticKey));
  const unreadable = next.diagnostics
    .filter((diagnostic) => diagnostic.code === "skill_read_failed" && !known.has(diagnosticKey(diagnostic)))
    .map((diagnostic) => diagnostic.path ?? diagnostic.message);
  return { added: added.sort(), removed: removed.sort(), updated: updated.sort(), unreadable };
}

export function describeSkillCatalogChange(change: SkillCatalogChange): string | undefined {
  const parts: string[] = [];
  if (change.added.length > 0) parts.push(`${change.added.length} added: ${change.added.join(", ")}`);
  if (change.removed.length > 0) parts.push(`${change.removed.length} removed: ${change.removed.join(", ")}`);
  if (change.updated.length > 0) parts.push(`${change.updated.length} changed: ${change.updated.join(", ")}`);
  const lines: string[] = [];
  if (parts.length > 0) lines.push(`Skills reloaded because files changed on disk (${parts.join("; ")}). This message uses them.`);
  for (const path of change.unreadable) {
    lines.push(`Warning: the skill file ${path} could not be read, so that skill is not available.`);
  }
  return lines.length > 0 ? lines.join(" ") : undefined;
}

/**
 * Reads the skill catalog again and replaces the runtime's copy when it changed. Returns the notice
 * text, or undefined when nothing changed or the task has no skills. A failing read keeps the old
 * catalog (the next turn tries again). `baseline` is the catalog as it was before this turn started: the idle
 * refresh may already have replaced the runtime's copy, and the change is still announced against the old one.
 */
export async function refreshSkillCatalogIfChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  baseline: SkillLoadOutcome | undefined = runtime.skillLoadOutcome,
): Promise<string | undefined> {
  if (!runtime.skillPort || runtime.config.subagentContext || runtime.config.workflowActor) return undefined;
  let next: SkillLoadOutcome;
  try {
    next = await runtime.skillPort.discoverSkills({ workingDirectory: runtime.workspaceRoot, trace: traceContext });
  } catch (error) {
    runtime.logger?.warn("Skill refresh failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "skills.refresh.failed",
      module: "core.runtime",
    });
    return undefined;
  }
  const change = diffSkillCatalogs(baseline, next);
  const notice = describeSkillCatalogChange(change);
  const changed =
    change.added.length + change.removed.length + change.updated.length > 0 || change.unreadable.length > 0;
  if (!changed) return undefined;
  runtime.skillLoadOutcome = next;
  return notice;
}
