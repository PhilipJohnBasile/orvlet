import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { phaseBinder } from "./instance-phases.js";
import { aggregateRunStatuses, statusOfRunNode } from "./run-status.js";
import {
  IMPLICIT_PHASE_ID,
  type StepRunStatus,
  type StepStatusTable,
  type WorkflowCausalityGraphData,
  type WorkflowHandoffData,
  type WorkflowParticipantData,
  type WorkflowPhaseData,
} from "./types.js";

/**
 * Pure selector for the participant level.
 *
 * The loading and analysis of `participants` is already done; **conversation order** (the first is the starter) and `handoffs` are
 * handled in only one place, together with state overriding, numbering, and two things that belong to the UI:
 *   - when there is no script, synthesize a hidden phase (`withImplicitPhase`), so the board has only one way of drawing;
 *   - at runtime, dissolve the `many` card into real instances, cut member cards by ordinal, attach a single card to its unique instance, or use it
 *     the same way in several cases (`liveParticipantView`).
 *
 * No React, no DOM: both the projection layer and the components consume it, so it can be tested directly.
 */

export { IMPLICIT_PHASE_ID };

/** It formerly determined view switching; now it only determines whether this graph should synthesize an implicit stage. */
export function hasPhaseVocabulary(graph: WorkflowCausalityGraphData): boolean {
  return graph.phases !== undefined && graph.phases.length > 0;
}

/**
 * A script with no `phase()` → a hidden module: the phase table is only `workflow` (no name, localized in the UI to
 * "Workflow"); with no phase side, the control flow reaches normal completion when and only when the script returns; each step and each card
 * gets `unphased` from the projector ("No Stage" is a "No Stage" id, unchanged).
 * The projector's original map is returned (reference-equal, memo-friendly).
 */
export function withImplicitPhase(graph: WorkflowCausalityGraphData): WorkflowCausalityGraphData {
  if (hasPhaseVocabulary(graph)) return graph;
  return {
    ...graph,
    exits: graph.sink !== undefined && graph.sink.length > 0 ? [IMPLICIT_PHASE_ID] : [],
    participants: graph.participants.map((participant) => ({
      ...participant,
      phase: IMPLICIT_PHASE_ID,
    })),
    phaseEdges: [],
    phases: [{ id: IMPLICIT_PHASE_ID }],
    steps: graph.steps.map((step) => ({ ...step, phase: IMPLICIT_PHASE_ID })),
  };
}

/** The participants in a stage, in load order (= the conversation order). */
export function participantsOfPhase(
  graph: WorkflowCausalityGraphData,
  phaseId: string,
): WorkflowParticipantData[] {
  return graph.participants.filter((participant) => participant.phase === phaseId);
}

export function participantById(
  graph: WorkflowCausalityGraphData,
  id: string,
): WorkflowParticipantData | undefined {
  return graph.participants.find((participant) => participant.id === id);
}

/** Both endpoints lie on the intersection side within a given collection (the inner side of the stage). */
export function handoffsWithin(
  graph: WorkflowCausalityGraphData,
  ids: ReadonlySet<string>,
): WorkflowHandoffData[] {
  return graph.handoffs.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
}

export function handoffsAround(
  graph: WorkflowCausalityGraphData,
  id: string,
): { incoming: WorkflowHandoffData[]; outgoing: WorkflowHandoffData[] } {
  return {
    incoming: graph.handoffs.filter((edge) => edge.to === id),
    outgoing: graph.handoffs.filter((edge) => edge.from === id),
  };
}

/** Number of card rows: the numbers read from the workspace (a card has only one non-zero). */
export interface ParticipantCounts {
  asks: number;
  reads: number;
}

export function participantCounts(
  graph: WorkflowCausalityGraphData,
  participant: WorkflowParticipantData,
): ParticipantCounts {
  const kinds = new Map(graph.steps.map((step) => [step.id, step.kind]));
  let asks = 0;
  let reads = 0;
  for (const id of participant.steps) {
    if (kinds.get(id) === "world-read") reads += 1;
    else asks += 1;
  }
  return { asks, reads };
}

/** No step has `repeat` ⇒ the card shows the repeat icon (the self-loop disappears on the participant particle, which is the clue it leaves). */
export function participantRepeats(
  graph: WorkflowCausalityGraphData,
  participant: WorkflowParticipantData,
): boolean {
  const repeating = new Set(
    graph.steps.filter((step) => step.repeat !== undefined).map((step) => step.id),
  );
  return participant.steps.some((id) => repeating.has(id));
}

/**
 * Aggregates execution status for participant steps via `aggregateRunStatuses`.
 * Returns undefined if no status is available (e.g. unrun/static phase rendering).
 */
export function collapseStatuses(
  stepIds: readonly string[],
  statuses: StepStatusTable | undefined,
): StepRunStatus | undefined {
  if (statuses === undefined) return undefined;
  const values: StepRunStatus[] = [];
  for (const id of stepIds) {
    const status = statuses[id];
    if (status !== undefined) values.push(status);
  }
  return aggregateRunStatuses(values);
}

/**
 * Status of a card: the live view gives the override value per instance (member card) / the card's distinction,
 * otherwise it comes from its step and its overlaps.
 */
export function participantStatus(
  participant: WorkflowParticipantData,
  statuses: StepStatusTable | undefined,
  participantStatuses?: Record<string, StepRunStatus>,
): StepRunStatus | undefined {
  return participantStatuses?.[participant.id] ?? collapseStatuses(participant.steps, statuses);
}

/** Which other stages the same path also appears in (the inspector included). */
export function participantAlsoIn(
  graph: WorkflowCausalityGraphData,
  participant: WorkflowParticipantData,
): WorkflowPhaseData[] {
  const phases = new Set(
    graph.participants
      .filter((other) => other.lane === participant.lane && other.phase !== participant.phase)
      .map((other) => other.phase),
  );
  return (graph.phases ?? []).filter((phase) => phases.has(phase.id));
}

/** Example card id: `${participant.id}@${ordinal}`. */
export function instanceCardId(participantId: string, ordinal: number): string {
  return `${participantId}@${ordinal}`;
}

/**
 * Examples of a card name:
 * Examples of distribution (`many` card, multi-instance single card) each of them, or the original card**connected**The one
 * (There is a single card, a member card i The name is the valid name issued by the engine, the card page priority read it.
 */
export interface ParticipantInstance {
  /** Participants before the breakdown id (When it comes to the card itself id). */
  participant: string;
  ordinal: number;
  name?: string;
  /**
   * The original card is linked rather than split: the card id does not
   * change, and the label rules do not change (the membership card is still
   * `#i`, not a single card) — runtime is not a visual sign; distinguish the
   * instance card by its `#ordinal` tag.
   */
  bound?: true;
}

export interface LiveParticipantView {
  /** The participant graph divided by runtime instances; returns input graph when unrun. */
  graph: WorkflowCausalityGraphData;
  /** Participant card status table. */
  participantStatuses: Record<string, StepRunStatus>;
  /** Participant card ID -> instance metadata. */
  instances: Record<string, ParticipantInstance>;
}

/**
 * Live participant view during run execution:
 *  - Maps participants to concrete runtime actor instances.
 *  - Computes status based on active execution nodes for each instance.
 */
export function liveParticipantView(
  graph: WorkflowCausalityGraphData,
  run: WorkflowRunState | undefined,
): LiveParticipantView {
  if (run === undefined) return { graph, instances: {}, participantStatuses: {} };
  const siteOf = new Map(graph.steps.map((step) => [step.id, step.source ?? step.id]));
  const binder = phaseBinder(graph, run);
  const sitesOf = (participant: WorkflowParticipantData) =>
    new Set(participant.steps.map((id) => siteOf.get(id) ?? id));
  /**
   * Discovers runtime instances associated with a participant card based on actor ordinal and phase binding.
   */
  const instancesOfCard = (participant: WorkflowParticipantData) => {
    const sites = sitesOf(participant);
    const seen = new Set<number>();
    const here = new Set<number>();
    for (const node of run.nodes) {
      if (node.actorSiteId !== participant.lane || !sites.has(node.siteId)) continue;
      if (node.actorOrdinal === undefined) continue;
      seen.add(node.actorOrdinal);
      if (binder.has(participant.phase, node.phaseName)) here.add(node.actorOrdinal);
    }
    return run.actors
      .filter(
        (actor) =>
          actor.siteId === participant.lane &&
          (here.has(actor.ordinal) ||
            (!seen.has(actor.ordinal) && binder.has(participant.phase, actor.phaseName))),
      )
      .sort((a, b) => a.ordinal - b.ordinal);
  };
  const statusFor = (participant: WorkflowParticipantData, ordinal: number): StepRunStatus => {
    const sites = sitesOf(participant);
    const values = run.nodes
      .filter(
        (node) =>
          sites.has(node.siteId) &&
          node.actorSiteId === participant.lane &&
          node.actorOrdinal === ordinal &&
          binder.has(participant.phase, node.phaseName),
      )
      .map(statusOfRunNode);
    return aggregateRunStatuses(values) ?? "pending";
  };

  const participants: WorkflowParticipantData[] = [];
  const replacements = new Map<string, string[]>();
  const participantStatuses: Record<string, StepRunStatus> = {};
  const instances: Record<string, ParticipantInstance> = {};
  let changed = false;
  for (const participant of graph.participants) {
    const actors = instancesOfCard(participant);
    if (participant.member !== undefined) {
      const actor = actors[participant.member.index];
      participantStatuses[participant.id] =
        actor === undefined ? "pending" : statusFor(participant, actor.ordinal);
      if (actor !== undefined) instances[participant.id] = boundInstance(participant.id, actor);
      participants.push(participant);
      continue;
    }
    if (participant.many !== true && actors.length === 1) {
      instances[participant.id] = boundInstance(participant.id, actors[0]!);
      participants.push(participant);
      continue;
    }
    if (participant.many === true || actors.length > 1) {
      if (actors.length === 0) {
        participants.push(participant);
        continue;
      }
      changed = true;
      const ids: string[] = [];
      for (const actor of actors) {
        const id = instanceCardId(participant.id, actor.ordinal);
        const { many: _many, ...rest } = participant;
        participants.push({ ...rest, id });
        participantStatuses[id] = statusFor(participant, actor.ordinal);
        instances[id] = {
          ordinal: actor.ordinal,
          participant: participant.id,
          ...(actor.name === undefined ? {} : { name: actor.name }),
        };
        ids.push(id);
      }
      replacements.set(participant.id, ids);
      continue;
    }
    participants.push(participant);
  }
  if (!changed) return { graph, instances, participantStatuses };

  const handoffs: WorkflowHandoffData[] = [];
  for (const edge of graph.handoffs) {
    const froms = replacements.get(edge.from) ?? [edge.from];
    const tos = replacements.get(edge.to) ?? [edge.to];
    for (const from of froms) for (const to of tos) handoffs.push({ ...edge, from, to });
  }
  return { graph: { ...graph, handoffs, participants }, instances, participantStatuses };
}

function boundInstance(
  participantId: string,
  actor: WorkflowRunState["actors"][number],
): ParticipantInstance {
  return {
    bound: true,
    ordinal: actor.ordinal,
    participant: participantId,
    ...(actor.name === undefined ? {} : { name: actor.name }),
  };
}
