import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { phaseNameMatches } from "./phase-name.js";
import type { WorkflowCausalityGraphData } from "./types.js";

/**
 * Phase assignment for participant instances during workflow runs.
 *
 * Maps runtime execution node phases (`phaseName`) to declared workflow phases.
 */

/** Phases this run has: None? actor / closing boots. For the old CLI and previous runs there is no signing script. */
export function runHasPhaseVocabulary(run: WorkflowRunState | undefined): boolean {
  if (run === undefined) return false;
  return (
    run.actors.some((actor) => actor.phaseName !== undefined) ||
    run.nodes.some((node) => node.phaseName !== undefined)
  );
}

/**
 * A set of phase-assignment rules:
 *   - Has a marker → display the phase the name matches (`phaseNameMatches`, truncated below);
 *   - No marker and the run has a name → display the **Unknown** phase (`unphased` / implicit `workflow`): the marker
 *     before the step; the analyzer is unnamed `unphased`; no marker ↔ Unknown are two sides of the same fact
 *   - No marker and the run has no name → the whole phase (today's behavior).
 * An empty result → all phases: it is better to show repetition than to hide a running subagent.
 */
export function phasesOf(
  phaseName: string | undefined,
  graph: WorkflowCausalityGraphData,
  runHasVocabulary: boolean,
): Set<string> {
  const phases = graph.phases ?? [];
  const all = () => new Set(phases.map((phase) => phase.id));
  if (phaseName === undefined && !runHasVocabulary) return all();
  const matched = phases.filter((phase) =>
    phaseName === undefined ? phase.name === undefined : phaseNameMatches(phase.name, phaseName),
  );
  return matched.length === 0 ? all() : new Set(matched.map((phase) => phase.id));
}

/** A view may repeat analysis: the dictionary ensures each point's result is counted only once (every node is asked once). */
export interface PhaseBinder {
  phasesOf(phaseName: string | undefined): ReadonlySet<string>;
  /** Is this part of this stage / this card? */
  has(phaseId: string, phaseName: string | undefined): boolean;
}

export function phaseBinder(
  graph: WorkflowCausalityGraphData,
  run: WorkflowRunState | undefined,
): PhaseBinder {
  const vocabulary = runHasPhaseVocabulary(run);
  // The graph itself has no stage vocabulary yet (the script's original graph is not labeled; the UI predates the synthesized hidden phase: no divisible coordinates,
  // It all belongs — otherwise, "Related to the Collective" will delete all instances of each card.
  const ungrouped = (graph.phases ?? []).length === 0;
  const cache = new Map<string | undefined, ReadonlySet<string>>();
  const resolve = (phaseName: string | undefined): ReadonlySet<string> => {
    const hit = cache.get(phaseName);
    if (hit !== undefined) return hit;
    const phases = phasesOf(phaseName, graph, vocabulary);
    cache.set(phaseName, phases);
    return phases;
  };
  return {
    has: (phaseId, phaseName) => ungrouped || resolve(phaseName).has(phaseId),
    phasesOf: resolve,
  };
}
