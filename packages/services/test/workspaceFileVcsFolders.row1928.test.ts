// Run with: pnpm exec tsx --test packages/services/test/workspaceFileVcsFolders.row1928.test.ts
// Ledger row 1928 (specs/workspace-vcs-awareness.md): the desktop's file suggestions and file search skip the
// Jujutsu, Sapling and Bazaar metadata folders next to Git, Mercurial and Subversion.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultWorkspaceFileSearchFilter } from "../src/file/workspaceFileMentionFilter.js";
import { isWorkspaceFileSearchPathIgnored, loadWorkspaceFileSearchIgnoreRules } from "../src/file/workspaceFileIgnore.js";

test("the default file filter neither lists nor enters VCS metadata folders", () => {
  for (const name of [".git", ".hg", ".svn", ".bzr", ".jj", ".sl"]) {
    assert.deepEqual(
      defaultWorkspaceFileSearchFilter.evaluate({ type: "directory", name, relativePath: name } as never),
      { include: false, traverse: false },
      name,
    );
  }
  const source = defaultWorkspaceFileSearchFilter.evaluate({ type: "directory", name: "src", relativePath: "src" } as never);
  assert.equal(source.include, true);
});

test("the built-in .orvletignore rules exclude the same folders and their files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-1928-ignore-"));
  try {
    const rules = await loadWorkspaceFileSearchIgnoreRules(root);
    for (const dir of [".git", ".hg", ".svn", ".bzr", ".jj", ".sl"]) {
      assert.equal(isWorkspaceFileSearchPathIgnored(rules, dir, "directory"), true, dir);
      assert.equal(isWorkspaceFileSearchPathIgnored(rules, `${dir}/store/x`, "file"), true, `${dir}/store/x`);
    }
    assert.equal(isWorkspaceFileSearchPathIgnored(rules, "src/index.ts", "file"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
