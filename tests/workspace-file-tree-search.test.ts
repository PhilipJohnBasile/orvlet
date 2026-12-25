// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/workspace-file-tree-search.test.ts
// The Files pane's data on a real Git repository: the Host file service lists a folder for the lazy
// tree and builds the workspace file index (Git-ignored folders left out); the renderer fetches the
// index in chunks, and the pane's file-name search ranks the matches, shows them as rows with their
// relative paths and reveals a directory's ancestors; Git status marks modified and untracked files
// and folders that contain changes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createFileService } from "../packages/services/src/file/fileService.ts";
import { createGitService } from "../packages/services/src/git/gitService.ts";
import { unpackWorkspaceFileEntries } from "../packages/shared/src/workspaceFileEntriesCodec.ts";
import { filterWorkspaceFileSearchCandidates, mapWorkspaceFileEntriesToSearchCandidates } from "../packages/shared/src/workspaceFileSearch.ts";
import { fetchWorkspaceFileEntriesPacked } from "../packages/ui/src/workspace-file-search/fetchWorkspaceFileEntries.ts";
import { createWorkspaceFileTreeRowsFromSearchEntries, getWorkspaceFileSearchDirectoryRevealPaths } from "../packages/ui/src/workspace-file-tree/searchRows.ts";
import { loadWorkspaceFileTreeGitStatus } from "../packages/ui/src/workspace-file-tree/gitStatus.ts";
import { getWorkspaceDirectoryGitStatuses, getWorkspaceFileGitStatus } from "../packages/ui/src/workspace-file-tree/model.ts";

const exec = promisify(execFile);

async function write(root: string, relativePath: string, content: string) {
  const path = join(root, relativePath);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

test("the file tree and file search work on a real repository", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-file-tree-")));
  const fileService = createFileService();
  try {
    await write(root, ".gitignore", "node_modules/\ndist/\n");
    await write(root, "README.md", "# App\n");
    await write(root, "src/components/UserProfile.tsx", "export const UserProfile = 1;\n");
    await write(root, "src/components/UserList.tsx", "export const UserList = 1;\n");
    await write(root, "src/utils/format.ts", "export const format = 1;\n");
    await write(root, "node_modules/left-pad/index.js", "module.exports = 1;\n");
    await write(root, "dist/app.js", "built\n");
    const git = (...args: string[]) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root });
    await git("init", "-q", "-b", "main");
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    await write(root, "README.md", "# App\n\nChanged.\n");
    await write(root, "src/utils/new-helper.ts", "export const helper = 1;\n");

    // The lazy tree lists one folder at a time.
    const top = await fileService.readdir({ path: root });
    const byName = new Map(top.map((entry) => [entry.name, entry]));
    for (const name of ["README.md", "src", "node_modules", "dist"]) assert.ok(byName.has(name), `${name} is listed`);
    assert.equal(byName.get("src")!.type, "directory");
    assert.equal(byName.get("README.md")!.type, "file");
    const components = await fileService.readdir({ path: join(root, "src", "components") });
    assert.deepEqual(components.map((entry) => entry.name).sort(), ["UserList.tsx", "UserProfile.tsx"]);

    // The search index, fetched in chunks like the renderer does.
    const packed = await fetchWorkspaceFileEntriesPacked(fileService, root);
    const entries = unpackWorkspaceFileEntries(packed, root);
    const relativePaths = entries.map((entry) => entry.relativePath);
    for (const path of ["README.md", "src/components/UserProfile.tsx", "src/utils/format.ts", "src/utils/new-helper.ts"]) {
      assert.ok(relativePaths.includes(path), `${path} is indexed: ${relativePaths.join(",")}`);
    }
    assert.ok(!relativePaths.some((path) => path.startsWith("node_modules/") || path.startsWith("dist/")), "Git-ignored folders are not indexed");

    const candidates = mapWorkspaceFileEntriesToSearchCandidates(entries);
    const top1 = (query: string) => filterWorkspaceFileSearchCandidates(candidates, query, { requireQuery: true })[0]?.relativePath;
    assert.equal(top1("UserProfile"), "src/components/UserProfile.tsx");
    assert.equal(top1("usrprof"), "src/components/UserProfile.tsx", "fuzzy");
    assert.equal(top1("utils/format"), "src/utils/format.ts", "path queries");
    assert.deepEqual(filterWorkspaceFileSearchCandidates(candidates, "zzzz", { requireQuery: true }), []);
    assert.deepEqual(filterWorkspaceFileSearchCandidates(candidates, "", { requireQuery: true }), []);
    const users = filterWorkspaceFileSearchCandidates(candidates, "User", { requireQuery: true }).map((candidate) => candidate.relativePath);
    assert.ok(users.includes("src/components/UserList.tsx") && users.includes("src/components/UserProfile.tsx"));

    const matchedEntries = entries.filter((entry) => users.includes(entry.relativePath));
    const rows = createWorkspaceFileTreeRowsFromSearchEntries(matchedEntries);
    assert.ok(rows.every((row) => row.depth === 0 && row.name === row.path.slice(root.length + 1)), "search rows show relative paths");
    assert.deepEqual(getWorkspaceFileSearchDirectoryRevealPaths({ workspacePath: root, directoryPath: join(root, "src", "components") }), [
      join(root, "src"),
      join(root, "src", "components"),
    ]);
    assert.deepEqual(getWorkspaceFileSearchDirectoryRevealPaths({ workspacePath: root, directoryPath: "/elsewhere" }), []);

    // Git status in the tree.
    const status = await loadWorkspaceFileTreeGitStatus({ gitService: createGitService(), workspacePath: root });
    assert.equal(status.available, true);
    assert.equal(getWorkspaceFileGitStatus(status.statusByPath, join(root, "README.md") ), "modified");
    assert.equal(getWorkspaceFileGitStatus(status.statusByPath, join(root, "src", "utils", "new-helper.ts") ), "untracked");
    assert.equal(getWorkspaceFileGitStatus(status.statusByPath, join(root, "src", "utils", "format.ts") ), null);
    assert.deepEqual(getWorkspaceDirectoryGitStatuses(status.statusByPath, join(root, "src")), ["untracked"], "a folder with a new file");
    assert.deepEqual(getWorkspaceDirectoryGitStatuses(status.statusByPath, join(root, "src", "components")), []);
    assert.deepEqual(getWorkspaceDirectoryGitStatuses(status.statusByPath, root), ["modified", "untracked"], "modified is shown first");
  } finally {
    fileService.disposeAll();
    await rm(root, { recursive: true, force: true });
  }
});
