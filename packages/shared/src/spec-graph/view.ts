// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The read-only Specs tree (specs/spec-graph.md, "Specs tree"): the view the Local Host sends and the
// rows the pane draws from it. Pure and free of the YAML parser, so the renderer can import it.

export interface SpecGraphWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Set for a runtime of a remote session; such a workspace is remote whatever its path or identity. */
  remoteSessionId?: string;
}

export type SpecProblemKind = "dangling-link" | "duplicate-id" | "parent-cycle";

export interface SpecProblem {
  kind: SpecProblemKind;
  /** The link kind and target, the other paths, or the cycle members. */
  detail: string;
}

export interface SpecGraphNodeView {
  id: string;
  type: string;
  title: string;
  path: string;
  implicit: boolean;
  status?: string;
  parent?: string;
  problems: SpecProblem[];
}

export interface SpecGraphView {
  nodes: SpecGraphNodeView[];
  nodeCount: number;
  implicitCount: number;
  counts: { danglingLinks: number; duplicateIds: number; parentCycles: number };
  /** The node list was cut at SPEC_GRAPH_VIEW_MAX_NODES. */
  truncated: boolean;
}

export type SpecGraphResult =
  | { state: "ready"; view: SpecGraphView }
  | { state: "unavailable"; reason: "remote" | "no-workspace" | "failed"; message: string };

export const SPEC_GRAPH_VIEW_MAX_NODES = 5_000;
export const SPEC_GRAPH_REMOTE_UNSUPPORTED = "Specs for remote projects are not shown here.";

export interface SpecTreeRow {
  node: SpecGraphNodeView;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

function compareNodes(a: SpecGraphNodeView, b: SpecGraphNodeView): number {
  const x = a.title.toLowerCase();
  const y = b.title.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The visible rows of the parent tree. A spec without a parent, or whose parent is not in the view, is a
 * root; members of a parent cycle are shown as roots too so nothing is hidden. With a filter the tree
 * collapses to the matching specs (by id, title, type or path), listed flat.
 */
export function buildSpecTreeRows(
  view: Pick<SpecGraphView, "nodes">,
  expanded: ReadonlySet<string>,
  filter = "",
): SpecTreeRow[] {
  const needle = filter.trim().toLowerCase();
  if (needle !== "") {
    return view.nodes
      .filter((node) => `${node.id}\n${node.title}\n${node.type}\n${node.path}`.toLowerCase().includes(needle))
      .sort(compareNodes)
      .map((node) => ({ node, depth: 0, hasChildren: false, expanded: false }));
  }
  const byId = new Map(view.nodes.map((node) => [node.id, node]));
  const children = new Map<string, SpecGraphNodeView[]>();
  const roots: SpecGraphNodeView[] = [];
  for (const node of view.nodes) {
    if (node.parent !== undefined && node.parent !== node.id && byId.has(node.parent)) {
      const list = children.get(node.parent);
      if (list) list.push(node);
      else children.set(node.parent, [node]);
    } else {
      roots.push(node);
    }
  }
  const rows: SpecTreeRow[] = [];
  const visited = new Set<string>();
  const visit = (node: SpecGraphNodeView, depth: number): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const kids = (children.get(node.id) ?? []).sort(compareNodes);
    const open = expanded.has(node.id);
    rows.push({ node, depth, hasChildren: kids.length > 0, expanded: open });
    if (open) for (const kid of kids) visit(kid, depth + 1);
  };
  for (const root of roots.sort(compareNodes)) visit(root, 0);
  // Members of a parent cycle have no root above them.
  const reachable = (id: string, seen: Set<string>): void => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const kid of children.get(id) ?? []) reachable(kid.id, seen);
  };
  const reached = new Set<string>();
  for (const root of roots) reachable(root.id, reached);
  for (const node of [...view.nodes].sort(compareNodes)) {
    if (!reached.has(node.id)) {
      reachable(node.id, reached);
      visit(node, 0);
    }
  }
  return rows;
}
