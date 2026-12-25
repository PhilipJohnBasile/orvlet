// specs/tree-of-thought-explorer.md: the branch tree model and dialog. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/branchTreeModel.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { V4ConversationCheckpointsResult } from "@orvlet/shared/orvlet-protocol-v4";
import { BranchTreeDialog } from "../src/v4/BranchTreeDialog.js";
import { BRANCH_TREE_MAX_TASKS, branchTreeKey, flattenBranchTree, loadBranchTree } from "../src/v4/branchTreeModel.js";

function result(input: { forks?: Array<[string, string]>; forkedFrom?: [string, string]; turns?: string[]; undoneAfterTurn?: number }): V4ConversationCheckpointsResult {
  const turns = (input.turns ?? []).map((preview, index) => ({
    kind: "turn" as const,
    id: `turn:u${index + 1}`,
    depth: 0 as const,
    turnIndex: index + 1,
    preview,
    createdAt: 1_000 + index,
    files: [],
    unreadableFileCount: 0,
    latest: index === (input.turns?.length ?? 0) - 1,
  }));
  return {
    items: [
      { kind: "start", id: "start", depth: 0 },
      ...turns,
      { kind: "step", id: "step:c1", depth: 1, turnIndex: 1, stepIndex: 1, createdAt: 1_000, toolNames: ["Write"], files: [{ path: "a.ts" }], unreadableFileCount: 0 },
      ...(input.undoneAfterTurn !== undefined
        ? [
            {
              kind: "branch" as const,
              id: "restore:r1",
              depth: 1 as const,
              restoredAt: 2_000,
              targetId: input.undoneAfterTurn === 0 ? "start" : input.undoneAfterTurn === -1 ? "step:c1" : `turn:u${input.undoneAfterTurn}`,
              mode: "conversation" as const,
              undoneTurns: [{ turnIndex: 2, preview: "the undone idea" }],
              files: [],
              conversationChanged: true,
            },
          ]
        : []),
      ...(input.forks ?? []).map(([sessionId, title], index) => ({ kind: "fork" as const, id: `fork:${sessionId}`, depth: 1 as const, sessionId, title, createdAt: 3_000 + index })),
    ],
    ...(input.forkedFrom ? { forkedFrom: { sessionId: input.forkedFrom[0], title: input.forkedFrom[1] } } : {}),
    running: false,
  };
}

test("walks up to the family's root and down through forks; failures and cycles stay contained", async () => {
  const sessions: Record<string, V4ConversationCheckpointsResult | Error> = {
    root: result({ turns: ["plan it"], forks: [["a", "Try A"], ["b", "Try B"]], undoneAfterTurn: 1 }),
    a: result({ forkedFrom: ["root", "Root"], turns: ["plan it", "do A"], forks: [["a2", "Refine A"], ["root", "Loop"]] }),
    b: new Error("session was deleted"),
    a2: result({ forkedFrom: ["a", "Try A"], turns: ["plan it", "do A", "polish"], undoneAfterTurn: -1 }),
  };
  const calls: string[] = [];
  const tree = await loadBranchTree({
    sessionId: "a2",
    title: "Refine A",
    load: async (id) => {
      calls.push(id);
      const value = sessions[id];
      if (!value || value instanceof Error) throw value ?? new Error("unknown");
      return value;
    },
  });
  assert.equal(tree.root.sessionId, "root");
  assert.equal(tree.root.title, "Root");
  assert.deepEqual(calls.sort(), ["a", "a2", "b", "root"], "each session read once; the loop back to root is not followed");
  assert.deepEqual(tree.root.children.map((child) => [child.sessionId, child.error ?? null]), [
    ["a", null],
    ["b", "session was deleted"],
  ]);
  assert.deepEqual(tree.root.turns[0]!.undone.map((branch) => branch.undoneTurns[0]!.preview), ["the undone idea"]);
  // A restore to a step lands under that step's turn.
  const a2 = tree.root.children[0]!.children[0]!;
  assert.equal(a2.turns[0]!.undone.length, 1);
  const rows = flattenBranchTree(tree, new Set());
  assert.deepEqual(rows.map((row) => [row.node.sessionId, row.level]), [["root", 1], ["a", 2], ["a2", 3], ["b", 2]]);
  assert.deepEqual(branchTreeKey(rows, 0, "ArrowDown"), { kind: "select", index: 1 });
  assert.deepEqual(branchTreeKey(rows, 1, "ArrowLeft"), { kind: "collapse", sessionId: "a" });
  assert.deepEqual(branchTreeKey(rows, 2, "ArrowLeft"), { kind: "select", index: 1 });
  const collapsed = flattenBranchTree(tree, new Set(["a"]));
  assert.deepEqual(collapsed.map((row) => row.node.sessionId), ["root", "a", "b"]);
  assert.deepEqual(branchTreeKey(collapsed, 1, "ArrowRight"), { kind: "expand", sessionId: "a" });
});

test("the open task's own read failing rejects; the family is capped", async () => {
  await assert.rejects(loadBranchTree({ sessionId: "x", title: "X", load: async () => Promise.reject(new Error("offline")) }), /offline/);
  const forks = Array.from({ length: BRANCH_TREE_MAX_TASKS + 5 }, (_, index): [string, string] => [`f${index}`, `Fork ${index}`]);
  const tree = await loadBranchTree({ sessionId: "r", title: "R", load: async (id) => (id === "r" ? result({ forks }) : result({ forkedFrom: ["r", "R"] })) });
  assert.equal(tree.root.children.length, BRANCH_TREE_MAX_TASKS - 1);
  assert.equal(tree.truncated, true);
});

test("the dialog selects the open task, moves with the keyboard, and opens or compares another", async () => {
  const opened: string[] = [];
  const compared: string[] = [];
  const sessions: Record<string, V4ConversationCheckpointsResult> = {
    root: result({ turns: ["plan it"], forks: [["a", "Try A"]] }),
    a: result({ forkedFrom: ["root", "Root"], turns: ["plan it", "do A"] }),
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <BranchTreeDialog
        open
        onOpenChange={() => {}}
        sessionId="a"
        title="Try A"
        loadCheckpoints={async (id) => sessions[id]!}
        onOpenTask={(id) => opened.push(id)}
        onCompare={(other) => compared.push(other.sessionId)}
      />,
    ),
  );
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  const document = testDom.window.document;
  const items = [...document.querySelectorAll('[data-testid="branch-tree-item"]')];
  assert.deepEqual(items.map((item) => [item.getAttribute("data-session-id"), item.getAttribute("aria-level"), item.getAttribute("aria-selected")]), [
    ["root", "1", "false"],
    ["a", "2", "true"],
  ]);
  assert.match(document.querySelector('[data-testid="branch-tree-details"]')?.textContent ?? "", /This task/);
  assert.equal(document.querySelector('[data-testid="branch-tree-open"]'), null, "the open task has no Open");
  const tree = document.querySelector('[data-testid="branch-tree"]') as HTMLElement;
  await act(async () => {
    tree.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  assert.match(document.querySelector('[data-testid="branch-tree-details"]')?.textContent ?? "", /Where this family started/);
  await act(async () => {
    (document.querySelector('[data-testid="branch-tree-compare"]') as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
  await act(async () => {
    (document.querySelector('[data-testid="branch-tree-open"]') as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
  assert.deepEqual(compared, ["root"]);
  assert.deepEqual(opened, ["root"]);
  await act(async () => root.unmount());
});
