// Display order of nested collections (specs/nested-collections.md): a child collection is shown right after its parent,
// indented, instead of at the top level. Pure; the persisted top-level order is untouched.
import type { OrvletGroupedTaskViewNode } from "@orvlet/services";

export interface NestedDisplayNode {
  node: OrvletGroupedTaskViewNode;
  /** 1 for a child collection shown inside its parent, else 0. */
  depth: 0 | 1;
}

/**
 * Parents keep their place; each parent is followed by its children in their original relative order. A child whose
 * parent is not in the list (filtered out, another scope) stays where it was, at depth 0, so no collection disappears.
 */
export function nestCollectionNodes(
  nodes: readonly OrvletGroupedTaskViewNode[],
  parentIdByCollectionId: Readonly<Record<string, string>>,
): NestedDisplayNode[] {
  const present = new Set(nodes.flatMap((node) => (node.type === "group" ? [node.group.id] : [])));
  const childrenByParent = new Map<string, OrvletGroupedTaskViewNode[]>();
  const isNestedHere = (node: OrvletGroupedTaskViewNode): boolean => {
    if (node.type !== "group") return false;
    const parent = parentIdByCollectionId[node.group.id];
    return parent !== undefined && parent !== node.group.id && present.has(parent) && parentIdByCollectionId[parent] === undefined;
  };
  for (const node of nodes) {
    if (node.type !== "group" || !isNestedHere(node)) continue;
    const parent = parentIdByCollectionId[node.group.id] as string;
    childrenByParent.set(parent, [...(childrenByParent.get(parent) ?? []), node]);
  }
  const result: NestedDisplayNode[] = [];
  for (const node of nodes) {
    if (isNestedHere(node)) continue;
    result.push({ node, depth: 0 });
    if (node.type === "group") for (const child of childrenByParent.get(node.group.id) ?? []) result.push({ node: child, depth: 1 });
  }
  return result;
}
