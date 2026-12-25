// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/workspace-vcs-awareness.row1928.test.ts
// Perforce, Jujutsu and Sapling awareness (specs/workspace-vcs-awareness.md; ledger row 1928): in a Perforce
// workspace a write to a read-only file fails with a `p4 edit` hint and changes nothing, including the file's
// permissions; the Jujutsu and Sapling metadata folders are left out of text search, file search and the
// directory walk the agent's Grep and Glob use.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../src/fs/index.ts";
import { assertPerforceFileEditable, findPerforceWorkspaceRoot, perforceConfigFileNames } from "../src/fs/perforce-workspace.ts";

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-1928-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readOnlyFile(path: string, content = "depot content\n") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  await chmod(path, 0o444);
}

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

test("a Perforce workspace is found by its config file, whatever P4CONFIG names it", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, ".p4config"), "P4CLIENT=ws\n");
    await mkdir(join(root, "deep", "er"), { recursive: true });
    assert.equal(await findPerforceWorkspaceRoot(join(root, "deep", "er", "a.txt"), {}), root);
    assert.equal(await findPerforceWorkspaceRoot(join(tmpdir(), "no-such-workspace", "a.txt"), {}), undefined);
    assert.deepEqual(perforceConfigFileNames({ P4CONFIG: "p4.cfg" }), ["p4.cfg", ".p4config"]);
    assert.deepEqual(perforceConfigFileNames({ P4CONFIG: "../evil" }), [".p4config"], "a path is not a file name");
    await writeFile(join(root, "deep", "p4.cfg"), "");
    assert.equal(await findPerforceWorkspaceRoot(join(root, "deep", "er", "a.txt"), { P4CONFIG: "p4.cfg" }), join(root, "deep"));
  });
});

test("a read-only file in a Perforce workspace is refused with the p4 edit hint and nothing changes", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, ".p4config"), "P4CLIENT=ws\n");
    const file = join(root, "src", "synced.txt");
    await readOnlyFile(file);
    const adapter = new NodeFileSystemAdapter();
    for (const write of [
      () => adapter.writeTextFile({ path: file, content: "agent edit\n" }),
      () => adapter.writeTextFile({ path: file, content: "agent edit\n", atomic: false }),
      () => adapter.writeBinaryFile({ path: file, content: new TextEncoder().encode("agent edit\n") }),
    ]) {
      await assert.rejects(write(), (error: unknown) => {
        const message = (error as Error).message;
        assert.match(message, /read-only because it is not opened for edit in this Perforce workspace/u);
        assert.ok(message.includes(`p4 edit "${file}"`), message);
        assert.match(message, /does not change file permissions/u);
        assert.equal((error as { code?: string }).code, "permission_denied");
        return true;
      });
    }
    assert.equal(await readFile(file, "utf8"), "depot content\n", "content is untouched");
    assert.equal(await modeOf(file), 0o444, "permissions are untouched");
    // No temporary file is left behind.
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(join(root, "src")), ["synced.txt"]);
  });
});

test("after p4 edit (the file is writable) the write goes through", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, ".p4config"), "P4CLIENT=ws\n");
    const file = join(root, "opened.txt");
    await readOnlyFile(file);
    const adapter = new NodeFileSystemAdapter();
    await assert.rejects(adapter.writeTextFile({ path: file, content: "x\n" }));
    await chmod(file, 0o644); // what `p4 edit` does
    await adapter.writeTextFile({ path: file, content: "edited\n" });
    assert.equal(await readFile(file, "utf8"), "edited\n");
    assert.equal(await modeOf(file), 0o644);
  });
});

test("outside a Perforce workspace nothing changes: a read-only file is written as before, new files are created", async () => {
  await withRoot(async (root) => {
    const file = join(root, "plain.txt");
    await readOnlyFile(file);
    const adapter = new NodeFileSystemAdapter();
    await adapter.writeTextFile({ path: file, content: "git user edit\n" });
    assert.equal(await readFile(file, "utf8"), "git user edit\n");
    assert.equal(await modeOf(file), 0o444, "the mode is kept, as before");
    // In a Perforce workspace a new file and a writable file are still fine.
    await writeFile(join(root, ".p4config"), "P4CLIENT=ws\n");
    await adapter.writeTextFile({ path: join(root, "new.txt"), content: "new\n" });
    assert.equal(await readFile(join(root, "new.txt"), "utf8"), "new\n");
    await assertPerforceFileEditable(join(root, "new.txt"));
    await assertPerforceFileEditable(join(root, "missing.txt"));
  });
});

test("Jujutsu and Sapling metadata folders are excluded from text search and file search", async () => {
  await withRoot(async (root) => {
    const needle = "needle_for_row_1928";
    for (const dir of [".jj", ".sl", ".git", ".hg", ".bzr", "src"]) {
      await mkdir(join(root, dir, "store"), { recursive: true });
      await writeFile(join(root, dir, "store", "data.txt"), `${needle}\n`);
    }
    await writeFile(join(root, "top.txt"), `${needle}\n`);
    for (const engine of ["ripgrep", "javascript"] as const) {
      const adapter = new NodeFileSystemAdapter(engine === "javascript" ? { textSearchEngine: "javascript" } : {});
      const result = await adapter.searchText({ path: root, pattern: needle, outputMode: "files_with_matches" });
      const found = result.files.map((file) => file.slice(root.length + 1)).sort();
      assert.deepEqual(found, ["src/store/data.txt", "top.txt"], engine);
    }
    const adapter = new NodeFileSystemAdapter();
    const files = (await adapter.searchFiles({ path: root, pattern: "**/*.txt" })).files.map((file) => file.slice(root.length + 1)).sort();
    assert.deepEqual(files, ["src/store/data.txt", "top.txt"]);
  });
});
