import type { AnalysisCore } from "./core.js";
import type { CausalityGraph, Step } from "./causality-graph.js";
import { UNKNOWN_LANE, WORKSPACE_LANE } from "./causality-graph.js";
import { reduceOrdering, type ReducibleEdge } from "./causality-reduce.js";
import type { SiteGraph } from "./types.js";

/** Board layer two: one participant card per phase/lane (subagent, workspace or unresolved) with steps; known fan-out families expand to member cards. Quotient type-reduced intra-phase causal edges by card, remove self-loops, then perform greedy untyped irreducible reduction. Every arrow means runs after.
 * This pure projection reads core fan-out cardinalities and actors' within chains, causal step/lane/phase/kind data, and site-graph artifact types for the inspector. It does not import TypeScript. */

export interface HandoffParticipant {
  /** ${phase}:${lane}, or ${phase}:${lane}[${index}] for a family member. */
  id: string;
  /** Phase ID; unphased when no phase is declared. */
  phase: string;
  /** Lane ID: actor site ID, workspace or unknown. */
  lane: string;
  /** At least one phase/lane step ID, in source order. */
  steps: string[];
  /** Family member expanded from literal cardinality. */
  member?: { index: number; of: number };
  /** One card represents the family when cardinality is unknown or over the limit. */
  many?: true;
}

export interface Handoff {
  from: string;
  to: string;
  /** Every contributing edge is carry, a loop back edge. */
  back?: true;
  /** Deduplicated data-edge artifact types between these cards in this phase, in contribution order. */
  types?: string[];
}

export interface HandoffGraph {
  participants: HandoffParticipant[];
  handoffs: Handoff[];
}

/** Sole phase ID without declarations; matches causal graph fallback. */
export const UNPHASED = "unphased";
/** Maximum expanded family size; larger sizes use many. */
export const FANOUT_EXPAND_CAP = 8;

interface Card {
  participant: HandoffParticipant;
  /** Earliest card step index in causal steps; secondary sort key for equal ranks. */
  firstStep: number;
}

/** Project the hand-off graph off the core, the causality graph and the site graph. */
export function projectHandoffGraph(core: AnalysisCore, causality: CausalityGraph, sites: SiteGraph): HandoffGraph {
  const phaseIds = causality.phases === undefined ? [UNPHASED] : causality.phases.map((phase) => phase.id);
  const stepIndex = new Map(causality.steps.map((step, index) => [step.id, index]));
  const stepById = new Map(causality.steps.map((step) => [step.id, step]));
  const phaseOf = (step: Step): string => step.phase ?? UNPHASED;

  // 1. First-seen phase/lane participants, with families expanded by cardinality.
  const cardsByPhase = new Map<string, Card[]>();
  const cardsOfStep = new Map<string, string[]>();
  for (const phase of phaseIds) cardsByPhase.set(phase, []);
  for (const step of causality.steps) {
    const phase = phaseOf(step);
    const cards = cardsByPhase.get(phase);
    if (cards === undefined) continue;
    const lane = step.lane;
    const existing = cards.filter((card) => card.participant.lane === lane);
    if (existing.length > 0) {
      for (const card of existing) card.participant.steps.push(step.id);
      cardsOfStep.set(step.id, existing.map((card) => card.participant.id));
      continue;
    }
    const multiplicity = familyMultiplicity(core, lane);
    const firstStep = stepIndex.get(step.id) ?? 0;
    const fresh: Card[] = [];
    if (multiplicity.kind === "members") {
      for (let index = 0; index < multiplicity.of; index += 1) {
        fresh.push({
          firstStep,
          participant: { id: `${phase}:${lane}[${index}]`, lane, member: { index, of: multiplicity.of }, phase, steps: [step.id] },
        });
      }
    } else {
      fresh.push({
        firstStep,
        participant: { id: `${phase}:${lane}`, lane, phase, steps: [step.id], ...(multiplicity.kind === "many" ? { many: true } : {}) },
      });
    }
    cards.push(...fresh);
    cardsOfStep.set(step.id, fresh.map((card) => card.participant.id));
  }

  // 2. Quotient intra-phase edges by card, remove self-loops and merge pairs. An
  // edge is back only if every contribution is carry. Detect self-loops by lane,
  // not card: family expansion must not invent handoffs between its own members.
  interface Pair extends ReducibleEdge {
    allCarry: boolean;
  }
  const pairs = new Map<string, Pair>();
  for (const edge of causality.edges) {
    const from = stepById.get(edge.from);
    const to = stepById.get(edge.to);
    if (from === undefined || to === undefined || phaseOf(from) !== phaseOf(to)) continue;
    if (from.lane === to.lane) continue;
    const isCarry = edge.kind === "carry";
    for (const a of cardsOfStep.get(from.id) ?? []) {
      for (const b of cardsOfStep.get(to.id) ?? []) {
        if (a === b) continue;
        const key = `${a}\u0000${b}`;
        const pair = pairs.get(key);
        if (pair === undefined) pairs.set(key, { allCarry: isCarry, from: a, kind: "seq", to: b });
        else pair.allCarry = pair.allCarry && isCarry;
      }
    }
  }
  const reducible: Pair[] = [...pairs.values()].map((pair) =>
    pair.allCarry ? { ...pair, carryOf: "seq", kind: "carry" } : pair,
  );
  const reduced = reduceOrdering(reducible);

  // 3. Collect intra-phase source-card -> target-card data artifact types.
  const siteOf = (stepId: string): string => stepById.get(stepId)?.source ?? stepId;
  const sitesOfCard = new Map<string, Set<string>>();
  for (const cards of cardsByPhase.values()) {
    for (const card of cards) sitesOfCard.set(card.participant.id, new Set(card.participant.steps.map(siteOf)));
  }
  const typesBetween = (from: string, to: string): string[] => {
    const fromSites = sitesOfCard.get(from);
    const toSites = sitesOfCard.get(to);
    if (fromSites === undefined || toSites === undefined) return [];
    const types: string[] = [];
    for (const edge of sites.edges) {
      if (edge.kind !== "data" || edge.type === undefined) continue;
      if (!fromSites.has(edge.from) || !toSites.has(edge.to)) continue;
      if (!types.includes(edge.type)) types.push(edge.type);
    }
    return types;
  };

  // 4. Sort by first-seen phase, longest forward path rank, earliest step and member index.
  const forwardOut = new Map<string, string[]>();
  for (const edge of reduced) {
    if (edge.kind === "carry") continue;
    const list = forwardOut.get(edge.from);
    if (list === undefined) forwardOut.set(edge.from, [edge.to]);
    else list.push(edge.to);
  }
  const participants: HandoffParticipant[] = [];
  const position = new Map<string, number>();
  for (const phase of phaseIds) {
    const cards = cardsByPhase.get(phase) ?? [];
    const rank = longestPathRanks(cards.map((card) => card.participant.id), forwardOut);
    const sorted = [...cards].sort((a, b) => {
      const byRank = (rank.get(a.participant.id) ?? 0) - (rank.get(b.participant.id) ?? 0);
      if (byRank !== 0) return byRank;
      const byStep = a.firstStep - b.firstStep;
      if (byStep !== 0) return byStep;
      return (a.participant.member?.index ?? 0) - (b.participant.member?.index ?? 0);
    });
    for (const card of sorted) {
      position.set(card.participant.id, participants.length);
      participants.push(card.participant);
    }
  }

  const handoffs: Handoff[] = reduced
    .map((edge) => {
      const types = typesBetween(edge.from, edge.to);
      return {
        from: edge.from,
        to: edge.to,
        ...(edge.kind === "carry" ? { back: true as const } : {}),
        ...(types.length > 0 ? { types } : {}),
      };
    })
    .sort((a, b) => (position.get(a.from) ?? 0) - (position.get(b.from) ?? 0) || (position.get(a.to) ?? 0) - (position.get(b.to) ?? 0));

  return { handoffs, participants };
}

type Multiplicity = { kind: "single" } | { kind: "members"; of: number } | { kind: "many" };

/** Multiply known enclosing promoted fan-out cardinalities in each actor's within chain. Any unknown or over-FANOUT_EXPAND_CAP result yields many. Synthetic lanes have one card. */
function familyMultiplicity(core: AnalysisCore, lane: string): Multiplicity {
  if (lane === WORKSPACE_LANE || lane === UNKNOWN_LANE) return { kind: "single" };
  const actor = core.sites.actors.find((site) => site.id === lane);
  if (actor === undefined || actor.within === undefined) return { kind: "single" };
  const fanoutById = new Map(core.sites.fanouts.map((site) => [site.id, site]));
  let product = 1;
  let within: string | undefined = actor.within;
  while (within !== undefined) {
    const fanout = fanoutById.get(within);
    if (fanout === undefined || fanout.cardinality === undefined) return { kind: "many" };
    product *= fanout.cardinality;
    if (product > FANOUT_EXPAND_CAP) return { kind: "many" };
    within = fanout.within;
  }
  return { kind: "members", of: product };
}

/** Cycle-safe longest-path ranks over forward edges. Input-order DFS ignores cycle-closing edges; shared helpers can leave cycles after reduction. */
function longestPathRanks(ids: readonly string[], out: Map<string, string[]>): Map<string, number> {
  const members = new Set(ids);
  // First pass: input-order DFS ignoring edges to nodes still on the stack.
  const state = new Map<string, "open" | "done">();
  const closing = new Set<string>();
  const mark = (id: string): void => {
    state.set(id, "open");
    for (const next of out.get(id) ?? []) {
      if (!members.has(next)) continue;
      const s = state.get(next);
      if (s === "open") closing.add(`${id} ${next}`);
      else if (s === undefined) mark(next);
    }
    state.set(id, "done");
  };
  for (const id of ids) if (state.get(id) === undefined) mark(id);
  // Second pass: longest-path accumulation in postorder over the remaining DAG.
  const rank = new Map<string, number>();
  const postorder: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string): void => {
    seen.add(id);
    for (const next of out.get(id) ?? []) {
      if (members.has(next) && !closing.has(`${id} ${next}`) && !seen.has(next)) walk(next);
    }
    postorder.push(id);
  };
  for (const id of ids) if (!seen.has(id)) walk(id);
  for (const id of ids) rank.set(id, 0);
  for (const id of postorder.reverse()) {
    const here = rank.get(id) ?? 0;
    for (const next of out.get(id) ?? []) {
      if (!members.has(next) || closing.has(`${id} ${next}`)) continue;
      rank.set(next, Math.max(rank.get(next) ?? 0, here + 1));
    }
  }
  return rank;
}
