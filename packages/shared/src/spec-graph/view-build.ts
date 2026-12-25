// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Builds the Specs tree view from a graph and its validation report (specs/spec-graph.md).
import type { SpecGraph } from "./graph.js";
import { FIELDS, scalar } from "./parse.js";
import type { ValidationReport } from "./validate.js";
import {
  SPEC_GRAPH_VIEW_MAX_NODES,
  type SpecGraphNodeView,
  type SpecGraphView,
  type SpecProblem,
} from "./view.js";

export function buildSpecGraphView(graph: SpecGraph, report: ValidationReport): SpecGraphView {
  const problems = new Map<string, SpecProblem[]>();
  const add = (id: string, problem: SpecProblem): void => {
    const list = problems.get(id);
    if (list) list.push(problem);
    else problems.set(id, [problem]);
  };
  for (const dangling of report.danglingLinks) add(dangling.from, { kind: "dangling-link", detail: `${dangling.kind} ${dangling.target}` });
  for (const duplicate of report.duplicateIds) add(duplicate.id, { kind: "duplicate-id", detail: duplicate.paths.join(", ") });
  for (const cycle of report.parentCycles) for (const id of cycle.ids) add(id, { kind: "parent-cycle", detail: cycle.ids.join(" -> ") });

  const all: SpecGraphNodeView[] = [];
  for (const node of graph.nodes.values()) {
    const status = scalar(node.frontmatter, FIELDS.status);
    const parent = scalar(node.frontmatter, FIELDS.parent);
    all.push({
      id: node.id,
      type: node.type,
      title: node.title ?? node.id,
      path: node.path,
      implicit: node.implicit,
      ...(status ? { status } : {}),
      ...(parent ? { parent } : {}),
      problems: problems.get(node.id) ?? [],
    });
  }
  all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    nodes: all.slice(0, SPEC_GRAPH_VIEW_MAX_NODES),
    nodeCount: all.length,
    implicitCount: all.filter((node) => node.implicit).length,
    counts: {
      danglingLinks: report.danglingLinks.length,
      duplicateIds: report.duplicateIds.length,
      parentCycles: report.parentCycles.length,
    },
    truncated: all.length > SPEC_GRAPH_VIEW_MAX_NODES,
  };
}
