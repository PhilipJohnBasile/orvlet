import type { RegionKind } from "./constants.js";
import type { OrderKind } from "./causality-reduce.js";
import type { SiteLoc, NamePattern } from "./types.js";

// Split out of causality-graph.ts to stay under the oxlint max-lines limit (400); holds the causality-graph types.
// (Step / Region / OrderEdge / Lane / Phase / CausalityGraph) with the three-lane internals and constants
// In fact this file is internal; the public API is still exported from causality-graph.ts (the original exports). This file does not import anything.
// From `typescript`, the browser side can safely import `./projections`.

export type StepKind = "ask" | "world-read";
export type Certainty = "always" | "maybe";

/** The single lane every `files.*` read runs in. */
export const WORKSPACE_LANE = "workspace";
/** Lane of an ask whose receiver the analysis could not resolve to any actor site. */
export const UNKNOWN_LANE = "unknown";
/** The terminal marker: the artifact the script returns. */
export const SINK_ID = "sink";

export interface Step {
  /** A site id (`ask#3`, `world-read#1`); it is also the runtime instance's key. */
  id: string;
  kind: StepKind;
  label: string;
  /** `label`, present only when the bottom line is reached: the internal `agent()` receiver's template form. */
  labelPattern?: NamePattern;
  loc: SiteLoc;
  /** Actor site id, or `workspace` / `unknown`. For an unexpanded may-set, `lanes[0]`. */
  lane: string;
  /** Present only when the ask receiver is dynamically selected: the candidate lanes. */
  lanes?: string[];
  /**
   * The step this one was expanded from, emitted only on a may-set copy (see
   * `expandMaySetLanes` in causality-graph-lanes.ts). It is the site id a runtime instance
   * actually reports, which is what makes it the live overlay's join key (`source ?? id`
   * against `node.siteId`, narrowed by `node.actorSiteId === lane`).
   *
   * This composes with future per-callsite specialization rather than competing with it. Once
   * specialization lands, the expanded-from id IS the specialized site id —
   * `ask#3/2~actor#1` carries source `ask#3/2` — so the join stays stable under both
   * features. On a copy the field means "the site the runtime reports", NOT "the site
   * before specialization".
   */
  source?: string;
  /** Innermost enclosing region id. */
  region: string;
  certainty: Certainty;
  /**
   * The author-declared phase this step belongs to (`phase#2`, or the reserved
   * `unphased`). Present only when the script declares at least one `phase()` marker, in
   * which case EVERY step carries one — a step claimed by k>1 phases is expanded into k
   * copies to keep the partition total (see phase-graph.ts).
   */
  phase?: string;
  /**
   * How this step's instances relate when an enclosing region repeats:
   *   `stack`  — they coexist, which is the one multiplicity cue (stacked cards);
   *   `serial` — they follow one another, already visible as the cycle-closing arrow.
   * Absent when the step runs at most once. Finding: the cue splits on
   * CONCURRENCY, not cardinality — a step is `serial` exactly when a barrier inside
   * the repeating region settles it, or when a fixed actor's mailbox serializes it.
   */
  repeat?: "stack" | "serial";
}

export interface Region {
  id: string;
  kind: RegionKind;
  parent?: string;
  loc?: SiteLoc;
  /** Derivable literal round count of a `for`; model-only, never displayed. */
  bound?: number;
  label?: string;
}

export interface OrderEdge {
  from: string;
  to: string;
  kind: OrderKind;
  certainty: Certainty;
  /** `data` edges only: the taint witness path's exactness bit. Model-only. */
  exact?: boolean;
}

export interface Lane {
  id: string;
  /** The author's verbatim word, when `agent()` was given a literal. Never a reconstruction. */
  name?: string;
  /**
   * `name` The absence `agent()` The first sign is a hole-bound template string when the name is static shape. the unknown number is added only when rendering.
   */
  namePattern?: NamePattern;
  loc?: SiteLoc;
  /**
   * Enclosing iteration regions of the `agent()` call, outermost first. A non-empty
   * list makes the lane a family — one fresh actor per element — and nested iterations
   * MULTIPLY, so multiplicity is the product and a single id cannot express it.
   */
  families?: string[];
}

/**
 * An author-declared phase: a name for a group of steps, and the position of the marker
 * that opened it. The synthetic fallback `unphased` carries neither — the UI shows a
 * localized word for it, exactly as it does for the `workspace` / `unknown` lanes.
 */
export interface Phase {
  id: string;
  name?: string;
  loc?: SiteLoc;
}

export interface CausalityGraph {
  steps: Step[];
  regions: Region[];
  lanes: Lane[];
  edges: OrderEdge[];
  /** Step ids whose artifacts reach the script's return; absent when it returns nothing. */
  sink?: { fedBy: string[] };
  /**
   * The phase vocabulary, present TOGETHER WITH `phaseEdges` and `Step.phase` or not at
   * all: a script with no `phase()` markers gets none of the three and its graph is
   * byte-identical to what it was before the feature. `unphased` first when it has
   * members, then the author's phases in first-reach order.
   */
  phases?: Phase[];
  /** The quotient of `edges` by the phase partition. Never carries `exact`. */
  phaseEdges?: OrderEdge[];
}

/** Organized facts inside the projection (weight, reverse-type, assignment input); not on the open side of the package. */
export interface Fact {
  from: string;
  to: string;
  kind: OrderKind;
  certainty: Certainty;
  exact?: boolean;
  /** The kind carried from the lower side (the kind that changes in advance). */
  carryOf?: Exclude<OrderKind, "carry">;
  /**
   * The phases this fact spans. Only `await` barriers create seq facts. Step copying
   * on the shrinking head side can lose the source: the design puts the same site on
   * different call points multiple times, synthesizing one step, so this source will
   * be lost. The bench gate must settle before sending `cargo test`, and when it
   * becomes the bench preflight it is also established — one direction is a wrong-time
   * confirmation (multi-series are permitted, error-series are not).
   *
   * Absence means no source information: the first part is opened (data/control/fifo
   * repeat facts with the region are completed according to the contract).
   *
   * Source information is not comparable to the end (`settle` is not a stage, but the
   * back is no longer a gap): time-of-copy judgment is possible (see `admits` in
   * phase-graph.ts) according to location at **both ends** — the same as the same, so
   * "copy line". The step that produces it itself was removed from that rule, not
   * based on the source information here.
   */
  toPhases?: Set<string>;
  /**
   * This one `seq` Facts are only based**The next round**established :`from` In one of `continue` emit from the terminating branch arm,
   * `to` In the same circle, the linear time is closer may The word will continue to complete the cycle, so
   * Give the “ fixer@k First of all juries@k+1"recorded in the same round of forward order; control flow projections are given to the same place
   * `loop via=continue`. The fact that this sign is back on the side of the sign carry All the facts (in the case of the facts) are all the facts
   * see `dedupeFacts`, causality-graph-lanes.ts). using `break` The end of the arm is stronger: in which step Basically
   * It is not possible to go back in the same circle step, Such facts are not directly revealed.
   */
  viaJump?: true;
}
