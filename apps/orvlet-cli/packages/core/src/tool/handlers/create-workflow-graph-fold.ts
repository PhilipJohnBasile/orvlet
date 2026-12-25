// ============================================================
// Fold stage and conversion stage — showing the only deletion point of the graph stage layer
// ============================================================
// Split out from create-workflow-graph-bounds.ts: the split itself is purely graphical (regular with respect to the splits) +
// Strong connections + the analyzer's assignment runs at the cut point), while the rest of the cut layer refers to integrity and upper bounds
// This logic can be read separately, attached separately, and also given bounds; the docs leave max-lines for the excess.

import {
  reduceOrdering,
  type ReducibleEdge,
  // Same reason as bounds: take the /projections paths and not the bars; the bars will be compiled by the TypeScript compiler
  // Pull them together into the browser bundle (work set back to the browser to copy this link).
} from "@orvlet/dynamic-workflow/projections";

/** One side before the clinging: the kinds have been shrunk to "not back side". */
export interface RawEdge {
  from: string;
  to: string;
  back: boolean;
}

/**
 * Same-stage side merge (the merge side is produced by the analyst with the same algorithm; it is no longer touched here):
 *
 * First, order it consistently (initial order): `back` is a back edge only when it is dominated by **all** the edges before it—
 * and for any edge handled before it, it is better to have one ordering constraint too many than one too few; the cycle is discarded.
 *
 * Second, run on the **cut point**, not on the original graph. Take forward edges (not back edges): an edge within the same point is
 * unconditionally kept; the cross quantity (size, kind) fed greedily to the analyzer later is not optional
 * (kind, fall back to carry (`carryOf: "seq"`), which degrades to an untyped association), and then it is expanded by the surviving percentage back to the
 * original. Output keeps the entry order.
 *
 * It is wrong to feed the original graph directly to the contract: a witness path can go around
 * the two groups that do not interact with each other; if/else using the same stage name — the branch graph→B and B→ are all on the ordinary side,
 * and the choice→A chosen→by B→A contains and deletes; the graph becomes "the conditional branch always goes to B, A is B's path."
 * —a lie: the path through the nodes of the coincident endpoint asserts nothing about "control can get there", so
 * the witness only short-circuits at the point where the DAG is established.
 */
export function foldPhaseEdges(raw: readonly RawEdge[]): RawEdge[] {
  const folded = foldPairs(raw);
  const componentOf = componentsOf(folded);
  const component = (id: string): string => componentOf.get(id) ?? id;
  const keyOf = (from: string, to: string, back: boolean): string => `${from} ${to} ${back}`;

  // Transcendent quantity (the size of, kind) weight, first-looking order; the same part of the percentage does not enter the agreement at all — it is in the shrinking point,
  // Yes DAG The relationship with COD has nothing to say.
  const order: string[] = [];
  const byKey = new Map<string, ReducibleEdge>();
  for (const edge of folded) {
    const from = component(edge.from);
    const to = component(edge.to);
    if (from === to) continue;
    const key = keyOf(from, to, edge.back);
    if (byKey.has(key)) continue;
    order.push(key);
    byKey.set(
      key,
      edge.back ? { carryOf: "seq", from, kind: "carry", to } : { from, kind: "seq", to },
    );
  }
  const condensed = order.map((key) => byKey.get(key) as ReducibleEdge);
  const kept = new Set(
    reduceOrdering(condensed).map((edge) => keyOf(edge.from, edge.to, edge.kind === "carry")),
  );
  return folded.filter((edge) => {
    const from = component(edge.from);
    const to = component(edge.to);
    return from === to || kept.has(keyOf(from, to, edge.back));
  });
}

/** the same orderly to the fold into one, first-looking order;`back` It is the collusion of the overlap members; the self-ringe is thrown away. */
function foldPairs(raw: readonly RawEdge[]): RawEdge[] {
  const order: string[] = [];
  const byKey = new Map<string, RawEdge>();
  for (const edge of raw) {
    if (edge.from === edge.to) continue;
    const key = `${edge.from} ${edge.to}`;
    const seen = byKey.get(key);
    if (seen === undefined) {
      order.push(key);
      byKey.set(key, { ...edge });
    } else {
      seen.back = seen.back && edge.back;
    }
  }
  return order.map((key) => byKey.get(key) as RawEdge);
}

/**
 * Each nodes → It is a representative of the strength-connected score (the nodes that appear for the first time in the score)
 * "The next round, counting it into the scale, will make the whole cycle shrink into one point, and the true remaining side inside the cycle will never be removed.
 *
 * It’s not like we’re going to have to use each other Tarjan: Stage of upper world 32 The Node (`CREATE_WORKFLOW_GRAPH_MAX_PHASES`),
 * Costs are not important, but a to b and b to a"It is the definition of the scale itself, and it does not need to be read again.
 */
function componentsOf(folded: readonly RawEdge[]): Map<string, string> {
  const nodes: string[] = [];
  const seen = new Set<string>();
  const next = new Map<string, string[]>();
  for (const edge of folded) {
    for (const id of [edge.from, edge.to]) {
      if (seen.has(id)) continue;
      seen.add(id);
      nodes.push(id);
    }
    if (edge.back) continue;
    const list = next.get(edge.from);
    if (list === undefined) next.set(edge.from, [edge.to]);
    else list.push(edge.to);
  }

  const reach = new Map<string, Set<string>>();
  for (const start of nodes) {
    const reached = new Set<string>();
    const stack = [...(next.get(start) ?? [])];
    while (stack.length > 0) {
      const node = stack.pop() as string;
      if (reached.has(node)) continue;
      reached.add(node);
      stack.push(...(next.get(node) ?? []));
    }
    reach.set(start, reached);
  }

  const componentOf = new Map<string, string>();
  for (const node of nodes) {
    if (componentOf.has(node)) continue;
    componentOf.set(node, node);
    for (const other of reach.get(node) ?? []) {
      if (componentOf.has(other)) continue;
      if (reach.get(other)?.has(node) === true) componentOf.set(other, node);
    }
  }
  return componentOf;
}
