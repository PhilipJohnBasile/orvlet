// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/workspaceSidebarDrag.test.ts
// Row 2242 — menu Move up / Move down swaps a project with its project neighbour (conversation
// workspaces in between are skipped), and reports null at the ends so the menu can disable.
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { resolveProjectReorderStep } from "../workspaceSidebarDrag.js";

function tab(id: string): WorkspaceTabState {
  return { id } as WorkspaceTabState;
}

const p1 = tab("p1");
const c1 = tab("c1");
const p2 = tab("p2");
const p3 = tab("p3");
const workspaceTabs = [p1, c1, p2, p3];
const projectTabs = [p1, p2, p3];

test("move down targets the next project, skipping conversation workspaces", () => {
  assert.deepEqual(
    resolveProjectReorderStep({ tabId: "p1", direction: "down", projectTabs, workspaceTabs }),
    { fromIndex: 0, toIndex: 2 },
  );
});

test("move up targets the previous project", () => {
  assert.deepEqual(
    resolveProjectReorderStep({ tabId: "p3", direction: "up", projectTabs, workspaceTabs }),
    { fromIndex: 3, toIndex: 2 },
  );
  assert.deepEqual(
    resolveProjectReorderStep({ tabId: "p2", direction: "up", projectTabs, workspaceTabs }),
    { fromIndex: 2, toIndex: 0 },
  );
});

test("the ends and unknown rows are null", () => {
  assert.equal(
    resolveProjectReorderStep({ tabId: "p1", direction: "up", projectTabs, workspaceTabs }),
    null,
  );
  assert.equal(
    resolveProjectReorderStep({ tabId: "p3", direction: "down", projectTabs, workspaceTabs }),
    null,
  );
  assert.equal(
    resolveProjectReorderStep({ tabId: "c1", direction: "down", projectTabs, workspaceTabs }),
    null,
  );
  assert.equal(
    resolveProjectReorderStep({ tabId: "nope", direction: "up", projectTabs, workspaceTabs }),
    null,
  );
});
