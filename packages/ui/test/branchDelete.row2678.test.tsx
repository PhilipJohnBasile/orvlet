// specs/tree-of-thought-explorer.md "Delete this branch" (row 2678). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/branchDelete.row2678.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { V4ConversationCheckpointsResult } from "@orvlet/shared/orvlet-protocol-v4";
import { BranchTreeDialog } from "../src/v4/BranchTreeDialog.js";
import { branchDeleteBlocker, loadBranchTree } from "../src/v4/branchTreeModel.js";
import { branchDeleteTarget } from "../src/v4/branchDelete.js";

type Family = Record<string, V4ConversationCheckpointsResult>;
const fork = (sessionId: string, title: string) => ({ kind: "fork" as const, id: `fork:${sessionId}`, depth: 0 as const, sessionId, title, createdAt: 5_000 });
const family = (deleted: readonly string[] = []): Family => {
  const all: Family = {
    root: { items: [{ kind: "start", id: "start", depth: 0 }, fork("a", "Open task"), fork("b", "Branch with a fork"), fork("c", "Leaf of b")] },
    a: { items: [{ kind: "start", id: "start", depth: 0 }], forkedFrom: { sessionId: "root", title: "Start" } },
    b: { items: [{ kind: "start", id: "start", depth: 0 }, fork("d", "Leaf of b")], forkedFrom: { sessionId: "root", title: "Start" } },
    d: { items: [{ kind: "start", id: "start", depth: 0 }], forkedFrom: { sessionId: "b", title: "Branch with a fork" } },
  };
  // `c` in the root's items is dropped to keep the shape simple: the family is root -> a, b -> d.
  all.root = { items: [{ kind: "start", id: "start", depth: 0 }, fork("a", "Open task"), fork("b", "Branch with a fork")] };
  for (const id of deleted) {
    delete all[id];
    for (const result of Object.values(all)) result.items = result.items.filter((item) => !(item.kind === "fork" && item.sessionId === id));
  }
  return all;
};

test("branchDeleteBlocker keeps the open task, the family start and a task with forks", async () => {
  const sessions = family();
  const tree = await loadBranchTree({ sessionId: "a", title: "Open task", load: async (id) => sessions[id]! });
  const node = (id: string) => {
    const visit = (n: typeof tree.root): typeof tree.root | undefined => (n.sessionId === id ? n : n.children.map(visit).find(Boolean));
    return visit(tree.root)!;
  };
  assert.match(branchDeleteBlocker(tree, node("a")) ?? "", /open task/);
  assert.match(branchDeleteBlocker(tree, node("root")) ?? "", /family started/);
  assert.match(branchDeleteBlocker(tree, node("b")) ?? "", /branches of its own/);
  assert.equal(branchDeleteBlocker(tree, node("d")), null);
});

test("branchDeleteTarget carries the branch id, title and the workspace route", () => {
  const target = branchDeleteTarget({ sessionId: "d", title: "Leaf" }, { workspacePath: "/w", workspaceIdentity: "ssh://h/w", remoteSessionId: "r1" });
  assert.equal(target.task.taskId, "d");
  assert.equal(target.task.workspacePath, "/w");
  assert.equal(target.task.workspaceIdentity, "ssh://h/w");
  assert.equal(target.remoteSessionId, "r1");
  assert.equal("workspaceIdentity" in branchDeleteTarget({ sessionId: "d", title: "Leaf" }, { workspacePath: "/w" }).task, false);
});

async function mount(onDeleteBranch: (b: { sessionId: string; title: string }) => Promise<void>, getFamily: () => Family) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <BranchTreeDialog open onOpenChange={() => {}} sessionId="a" title="Open task" loadCheckpoints={async (id) => getFamily()[id]!} onOpenTask={() => {}} onDeleteBranch={onDeleteBranch} />,
    ),
  );
  const settle = async () => {
    for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  await settle();
  const doc = testDom.window.document;
  const click = async (selector: string) => {
    await act(async () => {
      (doc.querySelector(selector) as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    });
  };
  return { doc, click, settle, unmount: () => act(async () => root.unmount()) };
}

test("the dialog deletes a leaf branch only after the confirmation and then reads the tree again", async () => {
  let deleted: string[] = [];
  const calls: string[] = [];
  const view = await mount(async (branch) => { calls.push(branch.sessionId); deleted = [...deleted, branch.sessionId]; }, () => family(deleted));
  // Open task: blocked.
  assert.ok(view.doc.querySelector('[data-testid="branch-tree-delete-blocked"]'));
  assert.equal(view.doc.querySelector('[data-testid="branch-tree-delete-start"]'), null);
  // A branch with forks: blocked.
  await view.click('[data-session-id="b"]');
  assert.match(view.doc.querySelector('[data-testid="branch-tree-delete-blocked"]')?.textContent ?? "", /branches of its own/);
  // The leaf: button, then confirmation.
  await view.click('[data-session-id="d"]');
  await view.click('[data-testid="branch-tree-delete-start"]');
  assert.deepEqual(calls, [], "nothing is deleted before the confirmation");
  assert.match(view.doc.querySelector('[data-testid="branch-tree-delete"]')?.textContent ?? "", /Delete “Leaf of b”\?/);
  await view.click('[data-testid="branch-tree-delete-confirm"]');
  await view.settle();
  assert.deepEqual(calls, ["d"]);
  const ids = [...view.doc.querySelectorAll('[data-testid="branch-tree-item"]')].map((item) => item.getAttribute("data-session-id"));
  assert.deepEqual(ids, ["root", "a", "b"], "the tree was read again without the deleted branch");
  await view.unmount();
});

test("a failed delete keeps the tree and shows the reason", async () => {
  const view = await mount(async () => { throw new Error("The task's workspace is not connected."); }, () => family());
  await view.click('[data-session-id="d"]');
  await view.click('[data-testid="branch-tree-delete-start"]');
  await view.click('[data-testid="branch-tree-delete-confirm"]');
  await view.settle();
  assert.match(view.doc.querySelector('[data-testid="branch-tree-delete-error"]')?.textContent ?? "", /workspace is not connected/);
  assert.equal(view.doc.querySelectorAll('[data-testid="branch-tree-item"]').length, 4);
  await view.unmount();
});
