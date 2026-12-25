// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-workspace-paths-vcs.row1928.test.ts
// Ledger row 1928 (specs/workspace-vcs-awareness.md): the TUI's @-file suggestions skip the Jujutsu and
// Sapling metadata folders, even when the typed query starts with a dot, and still offer ordinary folders.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkspacePathSuggestionProvider } from "../src/tui-workspace-paths.ts";

test("@-file suggestions leave out .jj, .sl and the other VCS folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-1928-tui-"));
  try {
    for (const dir of [".jj", ".sl", ".git", ".hg", ".bzr", ".svn", "src", ".config"]) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, "f.txt"), "x\n");
    }
    await writeFile(join(root, "README.md"), "x\n");
    const suggest = createWorkspacePathSuggestionProvider({ workspaceDirectory: root });
    const all = (await suggest({ token: "@", limit: 50 } as never)).items.map((item) => item.path);
    assert.deepEqual(all.sort(), ["README.md", "src/"]);
    const dotted = (await suggest({ token: "@.", limit: 50 } as never)).items.map((item) => item.path);
    assert.ok(dotted.includes(".config/"), "a dot query shows hidden folders");
    assert.deepEqual(dotted.filter((path) => /^\.(jj|sl|git|hg|bzr|svn)\//u.test(path)), [], "but never the VCS ones");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
