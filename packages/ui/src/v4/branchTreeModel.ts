/**
 * Branch tree explorer model (specs/tree-of-thought-explorer.md): a task's fork family and the turns
 * checkpoint restores undid, built from the read-only `v4/conversation/checkpoints` answers of each
 * session. Pure apart from the injected loader; nothing here sends a command.
 */
import type { CheckpointTreeItem, V4ConversationCheckpointsResult } from "@orvlet/shared/orvlet-protocol-v4";

export const BRANCH_TREE_MAX_ANCESTORS = 16;
export const BRANCH_TREE_MAX_TASKS = 64;

export interface BranchTreeTurn {
  id: string;
  turnIndex: number;
  preview: string;
  createdAt: number;
  fileCount: number;
  /** Undone branches that split off right after this turn. */
  undone: BranchTreeUndone[];
}

export interface BranchTreeUndone {
  id: string;
  restoredAt: number;
  targetId: string;
  undoneTurns: Array<{ turnIndex: number; preview: string }>;
}

export interface BranchTreeNode {
  sessionId: string;
  title: string;
  /** When this task was forked from its parent (absent for the root). */
  forkedAt?: number;
  parentSessionId?: string;
  turns: BranchTreeTurn[];
  /** Undone branches that went back to before the first turn. */
  undoneAtStart: BranchTreeUndone[];
  children: BranchTreeNode[];
  error?: string;
}

export interface BranchTree {
  root: BranchTreeNode;
  currentSessionId: string;
  /** More tasks exist than were read. */
  truncated: boolean;
}

export type LoadCheckpoints = (sessionId: string) => Promise<V4ConversationCheckpointsResult>;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toNode(sessionId: string, title: string, result: V4ConversationCheckpointsResult | null, error?: string): BranchTreeNode {
  const node: BranchTreeNode = { sessionId, title, turns: [], undoneAtStart: [], children: [], ...(error ? { error } : {}) };
  if (!result) return node;
  const turnsById = new Map<string, BranchTreeTurn>();
  const turnByIndex = new Map<number, BranchTreeTurn>();
  const stepTurn = new Map<string, number>();
  for (const item of result.items) {
    if (item.kind === "turn") {
      const turn: BranchTreeTurn = {
        id: item.id,
        turnIndex: item.turnIndex,
        preview: item.preview,
        createdAt: item.createdAt,
        fileCount: item.files.length,
        undone: [],
      };
      node.turns.push(turn);
      turnsById.set(item.id, turn);
      turnByIndex.set(item.turnIndex, turn);
    } else if (item.kind === "step") {
      stepTurn.set(item.id, item.turnIndex);
    }
  }
  for (const item of result.items) {
    if (item.kind !== "branch") continue;
    const undone: BranchTreeUndone = {
      id: item.id,
      restoredAt: item.restoredAt,
      targetId: item.targetId,
      undoneTurns: item.undoneTurns.map((turn) => ({ ...turn })),
    };
    const turn = turnsById.get(item.targetId) ?? turnByIndex.get(stepTurn.get(item.targetId) ?? -1);
    if (turn) turn.undone.push(undone);
    else node.undoneAtStart.push(undone);
  }
  return node;
}

function forkItems(result: V4ConversationCheckpointsResult | null): Array<Extract<CheckpointTreeItem, { kind: "fork" }>> {
  return (result?.items ?? []).filter((item): item is Extract<CheckpointTreeItem, { kind: "fork" }> => item.kind === "fork");
}

/**
 * Walks up from the open task through `forkedFrom`, then down through forks breadth first. The open
 * task's own read failing rejects (the dialog shows Retry); any other failing task is kept with its
 * error and no children.
 */
export async function loadBranchTree(input: {
  sessionId: string;
  title: string;
  load: LoadCheckpoints;
}): Promise<BranchTree> {
  const results = new Map<string, V4ConversationCheckpointsResult | null>();
  const errors = new Map<string, string>();
  const read = async (sessionId: string): Promise<V4ConversationCheckpointsResult | null> => {
    if (results.has(sessionId)) return results.get(sessionId) ?? null;
    try {
      const result = await input.load(sessionId);
      results.set(sessionId, result);
      return result;
    } catch (error) {
      results.set(sessionId, null);
      errors.set(sessionId, describeError(error));
      return null;
    }
  };

  const current = await input.load(input.sessionId);
  results.set(input.sessionId, current);
  // Up: the chain of tasks this one was forked from.
  let rootId = input.sessionId;
  let rootTitle = input.title;
  const seenUp = new Set([input.sessionId]);
  let parent = current.forkedFrom;
  for (let step = 0; parent && step < BRANCH_TREE_MAX_ANCESTORS && !seenUp.has(parent.sessionId); step += 1) {
    seenUp.add(parent.sessionId);
    rootId = parent.sessionId;
    rootTitle = parent.title;
    const parentResult = await read(parent.sessionId);
    parent = parentResult?.forkedFrom;
  }

  // Down: forks, breadth first, each session read once.
  const root = toNode(rootId, rootTitle, results.get(rootId) ?? null, errors.get(rootId));
  const placed = new Set([rootId]);
  const queue: BranchTreeNode[] = [root];
  let truncated = false;
  while (queue.length > 0) {
    const node = queue.shift() as BranchTreeNode;
    for (const fork of forkItems(results.get(node.sessionId) ?? null)) {
      if (placed.has(fork.sessionId)) continue;
      if (placed.size >= BRANCH_TREE_MAX_TASKS) {
        truncated = true;
        break;
      }
      placed.add(fork.sessionId);
      const result = await read(fork.sessionId);
      const child = toNode(fork.sessionId, fork.title || "Untitled branch", result, errors.get(fork.sessionId));
      child.forkedAt = fork.createdAt;
      child.parentSessionId = node.sessionId;
      node.children.push(child);
      queue.push(child);
    }
  }
  return { root, currentSessionId: input.sessionId, truncated };
}

/**
 * Why a branch cannot be deleted from the branch tree, or `null` when it can: the open task, the start
 * of the family and a task that still has forks of its own are kept (row 2678).
 */
export function branchDeleteBlocker(tree: BranchTree, node: BranchTreeNode): string | null {
  if (node.sessionId === tree.currentSessionId) return "This is the open task; open another task to delete it.";
  if (node.sessionId === tree.root.sessionId) return "This is where the family started.";
  if (node.children.length > 0) return "This branch has branches of its own; delete those first.";
  return null;
}

export interface BranchTreeRow {
  node: BranchTreeNode;
  level: number;
  expanded: boolean;
  hasChildren: boolean;
  parentSessionId?: string;
}

/** The visible rows in document order for the collapsed set. */
export function flattenBranchTree(tree: BranchTree, collapsed: ReadonlySet<string>): BranchTreeRow[] {
  const rows: BranchTreeRow[] = [];
  const visit = (node: BranchTreeNode, level: number) => {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && !collapsed.has(node.sessionId);
    rows.push({ node, level, expanded, hasChildren, ...(node.parentSessionId ? { parentSessionId: node.parentSessionId } : {}) });
    if (expanded) for (const child of node.children) visit(child, level + 1);
  };
  visit(tree.root, 1);
  return rows;
}

export type BranchTreeKeyResult =
  | { kind: "select"; index: number }
  | { kind: "expand"; sessionId: string }
  | { kind: "collapse"; sessionId: string }
  | { kind: "none" };

/** Tree keyboard behavior (WAI-ARIA tree view pattern). */
export function branchTreeKey(rows: readonly BranchTreeRow[], index: number, key: string): BranchTreeKeyResult {
  const row = rows[index];
  if (!row) return { kind: "none" };
  switch (key) {
    case "ArrowDown":
      return index + 1 < rows.length ? { kind: "select", index: index + 1 } : { kind: "none" };
    case "ArrowUp":
      return index > 0 ? { kind: "select", index: index - 1 } : { kind: "none" };
    case "Home":
      return { kind: "select", index: 0 };
    case "End":
      return { kind: "select", index: rows.length - 1 };
    case "ArrowRight":
      if (row.hasChildren && !row.expanded) return { kind: "expand", sessionId: row.node.sessionId };
      if (row.expanded) return { kind: "select", index: index + 1 };
      return { kind: "none" };
    case "ArrowLeft": {
      if (row.expanded) return { kind: "collapse", sessionId: row.node.sessionId };
      const parentIndex = rows.findIndex((candidate) => candidate.node.sessionId === row.parentSessionId);
      return parentIndex >= 0 ? { kind: "select", index: parentIndex } : { kind: "none" };
    }
    default:
      return { kind: "none" };
  }
}

export function countBranchTreeTasks(node: BranchTreeNode): number {
  return 1 + node.children.reduce((sum, child) => sum + countBranchTreeTasks(child), 0);
}

const MERGE_MAX_TURNS = 8;
const MERGE_MAX_PREVIEW = 500;

/**
 * Row 3207: a fork can be merged back into its parent as a quoted note in the parent's message box.
 * The parent keeps its task and run identity; nothing is sent by this action. Only turn summaries are
 * available in the branch tree, so the note names the fork and replays the last turns.
 */
export function buildBranchMergeMarkdown(node: Pick<BranchTreeNode, "title" | "turns">, results?: readonly { role: string; text: string }[]): string | null {
  if (results) {
    const answers = results.filter(entry => entry.role === "assistant" && entry.text.trim()).slice(-6);
    if (!answers.length) return null;
    const title = node.title.trim().replace(/\s+/gu, " ").slice(0, 80);
    return [`Merged back from the fork "${title}" (quoted assistant results):`, "",
      ...answers.map(entry => entry.text.trim().slice(0, 8000).split("\n").map(line => `> ${line}`).join("\n")),
    ].join("\n\n");
  }
  const turns = node.turns.filter((turn) => turn.preview.trim().length > 0).slice(-MERGE_MAX_TURNS);
  if (turns.length === 0) return null;
  const title = node.title.trim().replace(/\s+/gu, " ").slice(0, 80);
  return [
    `Merged back from the fork${title ? ` "${title}"` : ""}:`,
    "",
    ...turns.flatMap((turn) => [
      `> **Turn ${turn.turnIndex}:** ${turn.preview.trim().slice(0, MERGE_MAX_PREVIEW).split("\n").join(" ")}`,
      ...(turn.fileCount > 0 ? [`> ${turn.fileCount} file${turn.fileCount === 1 ? "" : "s"} changed`] : []),
    ]),
  ].join("\n");
}
