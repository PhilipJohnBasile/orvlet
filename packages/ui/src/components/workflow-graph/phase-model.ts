import { collapseStatuses, hasPhaseVocabulary } from "./participant-model.js";
import type {
  StepRunStatus,
  StepStatusTable,
  WorkflowCausalityGraphData,
  WorkflowPhaseData,
  WorkflowStepData,
} from "./types.js";

/**
 * The purely selector of the stage layer. the stage is the picture**The top business**:
 * One word does not change the picture itself, but just `Step.phase` the step The second layer (participant with transmission) selector in
 * participant-model.ts; The old subcutaneous filter (`filterGraphToPhase`)and the list (`phaseActors`)by
 * step Rendering of grade.
 *
 * none React, none DOM.
 */

export { hasPhaseVocabulary };

/**
 * The stage id → Members step, by `phases` The order of the bar (the order of the stage table is the latter meaning on the picture).
 * Each copy is based on the members of the phase in which it is located.
 */
export function phaseMembers(graph: WorkflowCausalityGraphData): Map<string, WorkflowStepData[]> {
  const members = new Map<string, WorkflowStepData[]>(
    (graph.phases ?? []).map((phase) => [phase.id, []]),
  );
  for (const step of graph.steps) {
    if (step.phase === undefined) continue;
    members.get(step.phase)?.push(step);
  }
  return members;
}

/**
 * Members step The state of rebounding (see `aggregateRunStatuses`): No members of the article are not involved, one article is
 * no = Statistical rendering or whole station not observed, return undefined.
 */
export function collapsePhaseStatus(
  members: readonly WorkflowStepData[],
  statuses: StepStatusTable | undefined,
): StepRunStatus | undefined {
  return collapseStatuses(
    members.map((step) => step.id),
    statuses,
  );
}

/** by id Take the stage; the inspector and the host mainly use it to show the name material. */
export function findPhase(
  graph: WorkflowCausalityGraphData,
  phaseId: string,
): WorkflowPhaseData | undefined {
  return (graph.phases ?? []).find((phase) => phase.id === phaseId);
}
