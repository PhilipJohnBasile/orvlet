// A subagent profile's `effort` (specs/subagent-delegation-controls.md, "Effort"): the reasoning
// level the child runs with. It applies only when the child's model lists that level; otherwise the
// model keeps its own level and the caller can log why.
import type { ModelSelection } from "@orvlet/shared";

export interface EffortModelEntry {
  providerId: string;
  modelId: string;
  reasoningLevels: readonly string[];
}

export interface AppliedEffort {
  selection: ModelSelection;
  applied: boolean;
  reason?: "no-model-entry" | "level-not-offered";
}

export function applyProfileEffort(
  selection: ModelSelection,
  effort: string | undefined,
  catalog: readonly EffortModelEntry[] | undefined,
): AppliedEffort {
  if (!effort) return { selection, applied: false };
  const entry = catalog?.find((candidate) => candidate.providerId === selection.providerId && candidate.modelId === selection.modelId);
  if (!entry) return { selection, applied: false, reason: "no-model-entry" };
  if (!entry.reasoningLevels.includes(effort)) return { selection, applied: false, reason: "level-not-offered" };
  return { selection: { ...selection, options: { ...selection.options, reasoningLevel: effort } } as ModelSelection, applied: true };
}

/** The level a subagent is asked to run at: the pinned `subagents.effort` wins over the profile's own `effort`. */
export function requestedSubagentEffort(pinned: string | undefined, profileEffort: string | undefined): string | undefined {
  return pinned?.trim() ? pinned.trim() : profileEffort;
}
