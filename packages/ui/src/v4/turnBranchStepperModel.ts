import type { BranchTree, BranchTreeNode } from "@/v4/branchTreeModel.js";

export interface TurnSiblingBranchState {
  currentIndex: number;
  total: number;
  prevSessionId: string | null;
  nextSessionId: string | null;
  siblingSessionIds: readonly string[];
}

function findSiblingGroup(
  node: BranchTreeNode,
  targetSessionId: string,
): BranchTreeNode[] | null {
  if (node.sessionId === targetSessionId) {
    if (node.children.length > 0) {
      return [node, ...node.children];
    }
    return null;
  }
  const directMatch = node.children.some((child) => child.sessionId === targetSessionId);
  if (directMatch) {
    return [node, ...node.children];
  }
  for (const child of node.children) {
    const found = findSiblingGroup(child, targetSessionId);
    if (found) return found;
  }
  return null;
}

export function resolveTurnSiblingBranches(
  tree: BranchTree | null,
  currentSessionId: string | null | undefined,
): TurnSiblingBranchState | null {
  if (!tree || !currentSessionId) return null;
  const group = findSiblingGroup(tree.root, currentSessionId);
  if (!group || group.length < 2) return null;
  const currentIndex = group.findIndex((item) => item.sessionId === currentSessionId);
  if (currentIndex < 0) return null;
  return {
    currentIndex,
    total: group.length,
    prevSessionId: currentIndex > 0 ? (group[currentIndex - 1]?.sessionId ?? null) : null,
    nextSessionId:
      currentIndex < group.length - 1 ? (group[currentIndex + 1]?.sessionId ?? null) : null,
    siblingSessionIds: group.map((item) => item.sessionId),
  };
}
