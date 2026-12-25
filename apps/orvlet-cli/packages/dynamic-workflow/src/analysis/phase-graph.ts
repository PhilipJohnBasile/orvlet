import { UNPHASED_ID } from "./constants.js";
import type { OrderEvent, PhaseInfo } from "./causality-order.js";
import { KIND_RANK, reduceOrdering, type OrderKind } from "./causality-reduce.js";
import type { CausalityGraph, Certainty, OrderEdge, Phase, Step } from "./causality-graph.js";

/**
 * Stage view: the groups the author labels with `phase("name")`, and how they are **mapped** onto the causal graph
 *
 * Not a single word is changed here — only two things are done, both mechanical rewrites of the completed graph:
 *
 *  - **Phase copies**: a step recognized as a stage by k>1 becomes k copies (`~`-suffixed id + `source` union
 *    key, and possibly-set copies use the same mechanism and the same separator), so that the whole partition
 *    "every step is exactly one phase" is established;
 *  - **stage mapping**: edges between agreed-upon steps are projected onto the stages according to the recognition relation, and the weights then run through the same
 *    {@link reduceOrdering}.
 *
 * The zero-sign case here is an entirely constant function: all three fields are absent, both are fast-pathed and bit-for-bit unchanged
 * contract — the UI view-switching condition is "whether the phase dictionary is present".
 *
 * A separate module instead of stuffing into causality-graph.ts: that file is already at the max-lines limit, and the stage is its
 * layer of view above, just as the causal graph is the layer of view above the site map.
 */

/** Copy of the id distribution: the copy path is the same as may-set (two kinds of opening overlap like `ask#2~actor#1~phase#2`). */
const COPY_SEPARATOR = "~";

/** Identification relationship: who belongs to which phase, and how certain the identification is; keyed by **site id**. */
interface PhaseClaims {
  /** site -> the understood phase, weighted by issue order. */
  bySite: Map<string, string[]>;
  /** `${site}|${phase}` -> the certainty of the internal identification for this phase. */
  certainty: Map<string, Certainty>;
  /** The phase -> the clock location of the first member issue; the ordering key of the facts. */
  position: Map<string, number>;
  /** `${site}|${phase}` -> the first time this site was in this phase / the last occurrence position (time-validity determination). */
  firstIssue: Map<string, number>;
  lastIssue: Map<string, number>;
}

/** Entry point of the phase graph: after the convergence step the sink side (whose sink edge has been removed), certainty is inherited at the end. */
export interface PhaseSourceFact {
  from: string;
  to: string;
  kind: OrderKind;
  certainty: Certainty;
  /** Carries the baseline before the kind change; carries the minimization on which the witness strength is based. */
  carryOf?: Exclude<OrderKind, "carry">;
  /**
   * Witnessing this fact issue The stage of the event (only await The barriers are created seq The truth is that; see it
   * causality-graph.ts of `Fact.toPhases`). The head is shortened {@link headPhasesOf}.
   */
  toPhases?: ReadonlySet<string>;
}

/**
 * Which stages the head end of an edge should fall in: **the sources are aggregated, not all opened up**.
 *
 * Copy rewriting and stage mapping must use the same rule, otherwise `phaseEdges` and the underlying step would tell two different
 * stories — this is the whole reason the two consumers are bound to one function.
 *
 * In practice it equals `toPhases` itself (the witness stage of a blocked fact must be the recognition stage of the host site); spelling out the aggregation
 * guards against a "phase to be discarded" / such a shift upward hanging the edge on a phase that does not exist.
 */
function headPhasesOf(claiming: readonly string[], toPhases: ReadonlySet<string> | undefined): string[] {
  if (toPhases === undefined) return [...claiming];
  const narrowed = claiming.filter((phase) => toPhases.has(phase));
  return narrowed.length > 0 ? narrowed : [...claiming];
}

/**
 * The recognition relationship derived from the fact event. A fact is the identity moment of a step, so this traversal is the entire attribution logic.
 *
 * Each (site, phase) pair guides certainty individually: a chain **existing** within this phase determines the fact, and the
 * step does not control it; the goal literally matched by `certaintyOf` in causality-graph.ts just puts "all
 * facts" instead of "the facts of this phase" — the shared helper in preflight (the top and gate (the loop + the branch within))
 * copies each, so the two copies' certainty can differ, which is why copies are extrapolated separately.
 */
export function collectPhaseClaims(
  events: readonly OrderEvent[],
  steps: ReadonlySet<string>,
  certainChain: (chain: readonly string[]) => boolean,
  controlled: ReadonlySet<string>,
): PhaseClaims {
  const bySite = new Map<string, string[]>();
  const position = new Map<string, number>();
  const firstIssue = new Map<string, number>();
  const lastIssue = new Map<string, number>();
  const certainSeen = new Set<string>();
  // Same clock as causality-graph.ts: each fact event advances, whether or not it falls within the current step.
  let clock = 0;
  for (const event of events) {
    if (event.at !== "issue") continue;
    const at = clock;
    clock += 1;
    if (!steps.has(event.step)) continue;
    const claiming = bySite.get(event.step);
    if (claiming === undefined) bySite.set(event.step, [event.phase]);
    else if (!claiming.includes(event.phase)) claiming.push(event.phase);
    if (!position.has(event.phase)) position.set(event.phase, at);
    const key = `${event.step}|${event.phase}`;
    if (!firstIssue.has(key)) firstIssue.set(key, at);
    lastIssue.set(key, at);
    if (certainChain(event.regions)) certainSeen.add(key);
  }

  const certainty = new Map<string, Certainty>();
  for (const [site, claiming] of bySite) {
    for (const phase of claiming) {
      const key = `${site}|${phase}`;
      certainty.set(key, certainSeen.has(key) && !controlled.has(site) ? "always" : "maybe");
    }
  }
  return { bySite, certainty, firstIssue, lastIssue, position };
}

/**
 * Add the phase vocabulary to the completed causal chart: copy,`Step.phase`, Stage table and stage side.
 *
 * Runs after `expandMaySetLanes` (where lane copies are partially identified)
    * to project phase metadata onto the finished graph.
 */
export function projectPhaseGraph(
  graph: CausalityGraph,
  phases: readonly PhaseInfo[],
  claims: PhaseClaims,
  facts: readonly PhaseSourceFact[],
  sharesIteration: (a: string, b: string) => boolean,
): CausalityGraph {
  if (phases.length === 0) return graph; // 0 markings → Zero wordboard, graph by byte unmoving

  const claimsOf = (siteId: string): string[] => claims.bySite.get(siteId) ?? [UNPHASED_ID];
  const certaintyOfClaim = (siteId: string, phase: string): Certainty =>
    claims.certainty.get(`${siteId}|${phase}`) ?? "maybe";

  /**
   * Time of Execution: One a→b whether the edge can be placed on the copy pair (a@P, b@Q) to the top.
   *
   * Phase copies occupy distinct execution positions in time, unlike may-set lanes.
        * While whole-graph expansion does not declare total ordering, phase copies declare precedence constraints.
   *
   * Two trains or relationships:
   *  - **Location**: b in Q At least once issue falling a in P for the first time issue after that;
   *  - **Duplicate**: Two sites sharing a closed iteration scope must maintain precedence across loop iterations.
   *
   * and causality-graph.ts of `realizableCarry` Sharing the same `sharesIteration`: in the same relationship
   * The same question cannot be answered in both places.
   */
  const admits = (from: string, fromPhase: string, to: string, toPhase: string): boolean => {
    const firstFrom = claims.firstIssue.get(`${from}|${fromPhase}`);
    const lastTo = claims.lastIssue.get(`${to}|${toPhase}`);
    if (firstFrom === undefined || lastTo === undefined) return true; // No location: No stop
    return lastTo > firstFrom || sharesIteration(from, to);
  };
  /**
   * time-limited performance kind.`carry` Not included: its own realizability is `realizableCarry` has been judged,
   * and carry The saying is “the next round”, and the position is no meaning for it.`fifo` Not included: The road rules have been determined
   * It, and two copies of the site share the road, really each other FIFO and order.
   */
  const ADMITTED_KINDS = new Set<OrderKind>(["data", "control", "seq"]);

  // --- 1. Copy of phases ---------------------------------------------------------------
  // The copy is **both-run, not a candidate** — don’t put hands on
  // may-set the copy is changed maybe. The site is from
  // The two parties send each other (shared) helper in preflight and gate Each run one time, two parts are performed; each part is performed
  // certainty Only reflect**It is the stage itself**The recognition of how certain it is, does not mean “one of the two”.
  //
  // `region` and `repeat` is**Facts of site level**(Get from the site for the first time issue), It does not deliberately replace the phase: the copy is
  // The mechanical rewrite of the finished map, the recounting area must be attributed to one part of each stage region The tree, that’s another decision
  // Gate that part bench copy with me preflight the first issue of
  // `region` and `stack` — don’t be without a decision
  // In this case, “reparate” it.
  const copiesOf = new Map<string, (Step & { phase: string })[]>();
  for (const step of graph.steps) {
    const siteId = step.source ?? step.id;
    const claiming = claimsOf(siteId);
    if (claiming.length < 2) continue;
    copiesOf.set(
      step.id,
      claiming.map((phase) => ({
        ...step,
        certainty: weakest([step.certainty, certaintyOfClaim(siteId, phase)]),
        id: `${step.id}${COPY_SEPARATOR}${phase}`,
        phase,
        // `source` It is the site that is actually reported during operation id, **Set only once**: The road copy has been brought, followed.
        source: siteId,
      })),
    );
  }

  const steps: Step[] = graph.steps.flatMap((step) => {
    const copies = copiesOf.get(step.id);
    if (copies !== undefined) return copies;
    // k = 1: It is the only one, and that is the stage certainty and step The same in the same (all) issue All of
    // At this stage, it is not necessary to cover.
    return [{ ...step, phase: claimsOf(step.source ?? step.id)[0] as string }];
  });

  // --- 2. Posts tagged: mirror expandMaySetLanes The mechanism --------------------------------------
  const stepById = new Map(graph.steps.map((step) => [step.id, step]));
  const siteOf = (id: string): string => {
    const step = stepById.get(id);
    return step === undefined ? id : (step.source ?? step.id);
  };
  // The source of information according to**The site is**Index (the fact that two copies exist before, and each is ordered for only one), so
  // The copy of the road is first repaired back to the site for re-check.
  const provenance = new Map<string, ReadonlySet<string>>();
  for (const fact of facts) {
    if (fact.toPhases !== undefined) provenance.set(`${fact.from}|${fact.to}`, fact.toPhases);
  }

  const endpointsOf = (
    id: string,
    toPhases?: ReadonlySet<string>,
  ): { certainty: Certainty; id: string; lane?: string; phase: string }[] => {
    const copies = copiesOf.get(id);
    if (copies !== undefined) {
      const heads = new Set(headPhasesOf(claimsOf(siteOf(id)), toPhases));
      return copies
        .filter((copy) => heads.has(copy.phase))
        .map((copy) => ({
          certainty: copy.certainty,
          id: copy.id,
          lane: copy.lane,
          phase: copy.phase,
        }));
    }
    const step = stepById.get(id);
    return [
      {
        certainty: step?.certainty ?? "maybe",
        id,
        lane: step?.lane,
        phase: claimsOf(siteOf(id))[0] as string,
      },
    ];
  };

  const edges: OrderEdge[] = [];
  for (const edge of graph.edges) {
    // Neither endpoint is a copy: early exit preserves uncopied edges byte-for-byte.
    if (!copiesOf.has(edge.from) && !copiesOf.has(edge.to)) {
      edges.push(edge);
      continue;
    }
    const fromSite = siteOf(edge.from);
    const toSite = siteOf(edge.to);
    // The end is not provenance the closed (settle it is not a stage, but
    // **the end is also limited by time** —
    // This is the back side of the false side (copy line in which it produces itself) ask before the residence.
    const pairs: { certainty: Certainty; from: string; to: string }[] = [];
    const admitted: typeof pairs = [];
    for (const tail of endpointsOf(edge.from)) {
      for (const head of endpointsOf(edge.to, provenance.get(`${fromSite}|${toSite}`))) {
        // fifo According to the road, the same rule to the road. the same stage of the site copies the road to share, so between them
        // Fifo by surviving — it is right: two times one site sends one
        // another FIFO and order.
        if (edge.kind === "fifo" && tail.lane !== head.lane) continue;
        // The same copy goes to myself: only when the original side is self-contained id It cannot be equal,
        // So this is to write the unchanged, not the branch that has arrived in the language.
        if (tail.id === head.id && edge.from !== edge.to) continue;
        const pair = {
          certainty: weakest([edge.certainty, tail.certainty, head.certainty]),
          from: tail.id,
          to: head.id,
        };
        pairs.push(pair);
        if (!ADMITTED_KINDS.has(edge.kind) || admits(fromSite, tail.phase, toSite, head.phase)) {
          admitted.push(pair);
        }
      }
    }
    // All was stopped → Returning to the whole, with {@link headPhasesOf} The same behavior: a real order is nonewhere
    // It is possible to realize that the position judgment misleading us, and silently removing a real order is to create a combination with the air.
    for (const pair of admitted.length > 0 ? admitted : pairs) {
      edges.push({ ...edge, ...pair });
    }
  }

  // --- 3. Stage Table: The Stage of Members unphased The first line -------------------------------------
  const members = new Set<string>(steps.map((step) => step.phase as string));
  const phaseList: Phase[] = [];
  if (members.has(UNPHASED_ID)) phaseList.push({ id: UNPHASED_ID });
  for (const phase of phases) {
    // Members are lost to the zero stage (may-set the shortage may take a
    // whole stage step take it out) — the empty nodes have no home to
    // indicate.
    if (!members.has(phase.id)) continue;
    phaseList.push({ id: phase.id, loc: phase.loc, name: phase.name });
  }
  const live = new Set(phaseList.map((phase) => phase.id));

  // --- 4. Commercial map: in recognition relationships, not depending on copying physics ------------------------------------
  const quotient: PhaseSourceFact[] = [];
  for (const fact of facts) {
    // The same rule with the copy is translated by paragraph: the head end is shortened ({@link headPhasesOf})+ The time is possible ({@link admits}),
    // The same applies only when at least one end is copied: two consumers
    // cannot tell one story each — `phaseEdges` with the bottom
    // step The same thing must be the same.
    const tails = claimsOf(fact.from);
    const heads = headPhasesOf(claimsOf(fact.to), fact.toPhases);
    const copied = tails.length > 1 || claimsOf(fact.to).length > 1;
    const gated = copied && ADMITTED_KINDS.has(fact.kind);
    const pairs: { from: string; to: string }[] = [];
    const admitted: typeof pairs = [];
    for (const from of tails) {
      for (const to of heads) {
        pairs.push({ from, to });
        if (!gated || admits(fact.from, from, fact.to, to)) admitted.push({ from, to });
      }
    }
    for (const { from, to } of admitted.length > 0 ? admitted : pairs) {
      if (!live.has(from) || !live.has(to)) continue;
      // Skip self-edges unless it is a carry dependency representing a loop cycle within a phase.
      if (from === to && fact.kind !== "carry") continue;
      quotient.push({
        certainty: fact.certainty,
        from,
        kind: fact.kind,
        to,
        ...(fact.carryOf === undefined ? {} : { carryOf: fact.carryOf }),
      });
    }
  }

  const position = (id: string): number => claims.position.get(id) ?? 0;
  const deduped = dedupePhaseFacts(quotient).sort(
    (a, b) =>
      position(a.from) - position(b.from) ||
      position(a.to) - position(b.to) ||
      a.kind.localeCompare(b.kind),
  );
  // Not carrying the stage `exact`: that is data on the side taint Witness is not defined in business.
  const phaseEdges: OrderEdge[] = reduceOrdering(deduped).map((fact) => ({
    certainty: fact.certainty,
    from: fact.from,
    kind: fact.kind,
    to: fact.to,
  }));

  const sink = graph.sink;
  return {
    edges,
    lanes: graph.lanes,
    phaseEdges,
    phases: phaseList,
    regions: graph.regions,
    steps,
    // Level of stage sink Not a picture ( UI by fedBy step of phase The guidance, but fedBy I have to follow the copy.
    ...(sink === undefined
      ? {}
      : { sink: { fedBy: sink.fedBy.flatMap((id) => endpointsOf(id).map((end) => end.id)) } }),
  };
}

/**
 * Each orderly stage remains a fact: kind the strongest
 * ({@link KIND_RANK}), certainty maybe-wins —
 * **The mirror image step grade `dedupeFacts`**, The priority of consistency (the one) always The witness always"in the trade
 * more precise semantics).
 */
function dedupePhaseFacts(facts: readonly PhaseSourceFact[]): PhaseSourceFact[] {
  const byPair = new Map<string, PhaseSourceFact>();
  for (const fact of facts) {
    const key = `${fact.from}|${fact.to}`;
    const existing = byPair.get(key);
    if (existing === undefined) {
      byPair.set(key, { ...fact });
      continue;
    }
    if (KIND_RANK[fact.kind] > KIND_RANK[existing.kind]) existing.kind = fact.kind;
    if (existing.carryOf === undefined && fact.carryOf !== undefined) existing.carryOf = fact.carryOf;
    if (fact.certainty === "maybe") existing.certainty = "maybe";
  }
  return [...byPair.values()];
}

function weakest(values: readonly Certainty[]): Certainty {
  return values.includes("maybe") ? "maybe" : "always";
}
