// Row 2215: Files panel view state (expanded folders and scroll) is recalled per workspace, and git
// change paths are matched to the workspace path the tree lists even when Git resolved a physical
// path (for example /private/var for /var).
import assert from "node:assert/strict";
import test from "node:test";
import { workspaceFileTreeChangePath } from "../src/workspace-file-tree/gitStatus.ts";
import {
  parseWorkspaceFileTreeViewState,
  readWorkspaceFileTreeViewState,
  writeWorkspaceFileTreeViewState,
} from "../src/workspace-file-tree/expansionPersistence.ts";
import { filterWorkspaceFileTreeRows, buildWorkspaceFileGitStatusByPath, type WorkspaceFileTreeRow } from "../src/workspace-file-tree/model.ts";

const WS = "/var/folders/t/workspace/project";
const OTHER = "/var/folders/t/workspace/other";

function storage(): Pick<Storage, "getItem" | "setItem"> & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

function row(path: string, type: "file" | "directory", expanded = false): WorkspaceFileTreeRow {
  return { path, name: path.split("/").at(-1) ?? path, type, depth: 0, expanded, loaded: true, loading: false, error: null };
}

test("the view state recalls expansions and scroll for one workspace only", () => {
  const store = storage();
  writeWorkspaceFileTreeViewState(store, WS, undefined, {
    expandedPaths: [`${WS}/src`, `${WS}/src`],
    scrollTop: 412.6,
  });
  assert.deepEqual(readWorkspaceFileTreeViewState(store, WS), { expandedPaths: [`${WS}/src`], scrollTop: 413 });
  assert.deepEqual(readWorkspaceFileTreeViewState(store, OTHER), { expandedPaths: [], scrollTop: 0 });
  writeWorkspaceFileTreeViewState(store, WS, "ssh:host:project", { expandedPaths: [`${WS}/src`], scrollTop: 0 });
  assert.equal(readWorkspaceFileTreeViewState(store, WS, "ssh:host:project").expandedPaths.length, 1, "a remote identity has its own entry");
  assert.deepEqual(readWorkspaceFileTreeViewState(store, WS), { expandedPaths: [`${WS}/src`], scrollTop: 413 }, "the local entry is untouched");
});

test("a stored view state cannot expand outside its workspace or restore an absurd offset", () => {
  assert.deepEqual(
    parseWorkspaceFileTreeViewState({ expandedPaths: [`${WS}/src`, "/etc", "/var/folders/t/workspace/project-other/x"], scrollTop: -4 }, WS),
    { expandedPaths: [`${WS}/src`], scrollTop: 0 },
  );
  assert.deepEqual(parseWorkspaceFileTreeViewState({ expandedPaths: "nope", scrollTop: Number.POSITIVE_INFINITY }, WS), {
    expandedPaths: [],
    scrollTop: 0,
  });
  assert.deepEqual(parseWorkspaceFileTreeViewState(null, WS), { expandedPaths: [], scrollTop: 0 });
  const broken = { getItem: () => "{not json" };
  assert.deepEqual(readWorkspaceFileTreeViewState(broken, WS), { expandedPaths: [], scrollTop: 0 });
});

test("a git change is keyed by the workspace path the tree lists, not its physical path", () => {
  assert.equal(
    workspaceFileTreeChangePath(WS, { path: "/private/var/folders/t/workspace/project/src/dirty.ts", workspaceRelativePath: "src/dirty.ts" }),
    `${WS}/src/dirty.ts`,
  );
  assert.equal(
    workspaceFileTreeChangePath(`${WS}/`, { path: "/private/var/folders/t/workspace/project/src/dirty.ts", workspaceRelativePath: "./src/dirty.ts" }),
    `${WS}/src/dirty.ts`,
  );
  assert.equal(
    workspaceFileTreeChangePath(WS, { path: `${WS}/src/old.ts`, workspaceRelativePath: "" }),
    `${WS}/src/old.ts`,
    "a change without a workspace-relative path keeps its own path",
  );
});

test("Changed mode lists the file rows and their folders for changes keyed by the workspace path", () => {
  const statusByPath = buildWorkspaceFileGitStatusByPath([
    { path: `${WS}/src/dirty.ts`, isUntracked: false, kind: "modified", section: "unstaged" },
    { path: `${WS}/root-change.md`, isUntracked: true, kind: "added", section: "untracked" },
  ]);
  const rows = [
    row(`${WS}/src`, "directory", true),
    row(`${WS}/src/clean.ts`, "file"),
    row(`${WS}/src/dirty.ts`, "file"),
    row(`${WS}/notes.md`, "file"),
    row(`${WS}/root-change.md`, "file"),
  ];
  assert.deepEqual(
    filterWorkspaceFileTreeRows({ rows, searchQuery: "", changedOnly: true, statusByPath }).map((entry) => entry.name),
    ["src", "dirty.ts", "root-change.md"],
  );
  assert.equal(filterWorkspaceFileTreeRows({ rows, searchQuery: "", changedOnly: true, statusByPath }).length, 3);
  assert.equal(statusByPath.size, 2);
});
