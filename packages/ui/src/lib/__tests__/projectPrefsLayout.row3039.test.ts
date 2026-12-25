// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/lib/__tests__/projectPrefsLayout.row3039.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { applyProjectPrefsToLayout } from "../../WorkspaceSidebar/projectPrefsLayout.js";

type Entry = Parameters<typeof applyProjectPrefsToLayout>[0][number];
const project = (id: string, path = `/${id}`): Entry => ({ tab: { id, workspacePath: path, label: id }, worktree: null });
const worktree = (id: string, parentPath: string): Entry => ({
  tab: { id, workspacePath: `/wt-${id}`, label: id },
  worktree: {
    info: { parentProjectIdentity: parentPath, parentWorkspacePath: parentPath, worktreePath: `/wt-${id}`, branch: id } as never,
    label: id,
    nested: true,
  },
});

test("pinned projects lead with their worktrees; the rest keep their order", () => {
  const entries = [project("a"), worktree("a1", "/a"), project("b"), worktree("b1", "/b"), project("c")];
  const { visible } = applyProjectPrefsToLayout(entries, { "/b": { pinned: true } });
  assert.deepEqual(visible.map((e) => e.tab.id), ["b", "b1", "a", "a1", "c"]);
});

test("an archived project and its worktrees leave the list; only the project is offered for Restore", () => {
  const entries = [project("a"), worktree("a1", "/a"), project("b")];
  const { visible, archived } = applyProjectPrefsToLayout(entries, { "/a": { archived: true } });
  assert.deepEqual(visible.map((e) => e.tab.id), ["b"]);
  assert.deepEqual(archived.map((e) => e.tab.id), ["a"]);
});

test("a remote workspace and a local folder at the same path are different projects", () => {
  const local = project("local", "/p");
  const remote: Entry = { tab: { id: "remote", workspacePath: "/p", workspaceIdentity: "ssh://h/p", label: "remote" }, worktree: null };
  const { visible, archived } = applyProjectPrefsToLayout([local, remote], { "ssh://h/p": { archived: true } });
  assert.deepEqual(visible.map((e) => e.tab.id), ["local"]);
  assert.deepEqual(archived.map((e) => e.tab.id), ["remote"]);
});
