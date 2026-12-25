// Run with: pnpm exec tsx --test packages/services/test/workspaceTextFileEdit.test.ts
// Editing files in the Files pane (specs/file-editor.md): hash precondition, conflicts,
// containment, text checks, permission bits and no temporary files left behind.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES } from "@orvlet/shared";
import { createWorkspaceTextFileEditor } from "../src/file/workspaceTextFileEdit.js";

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

async function withWorkspace(run: (root: string, outside: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-edit-test-")));
  const root = join(base, "project");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  try {
    await run(root, outside);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("reads and saves with the content hash as precondition", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "a.ts");
    await writeFile(path, "const a = 1;\n");
    const read = await editor.read({ workspaceRoot: root, path });
    assert.equal(read.status, "ok");
    assert.ok(read.status === "ok");
    assert.equal(read.content, "const a = 1;\n");
    assert.equal(read.version.sha256, sha("const a = 1;\n"));

    const saved = await editor.write({
      workspaceRoot: root,
      path,
      content: "const a = 2;\n",
      expectedSha256: read.version.sha256,
    });
    assert.equal(saved.status, "saved");
    assert.ok(saved.status === "saved");
    assert.equal(saved.version.sha256, sha("const a = 2;\n"));
    assert.equal(await readFile(path, "utf8"), "const a = 2;\n");
    assert.deepEqual(await readdir(root), ["a.ts"]);
  });
});

test("a change on disk after opening is a conflict with the current content; overwrite saves", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "a.ts");
    await writeFile(path, "one\n");
    const base = sha("one\n");
    await writeFile(path, "agent wrote this\n");
    const conflict = await editor.write({ workspaceRoot: root, path, content: "mine\n", expectedSha256: base });
    assert.equal(conflict.status, "conflict");
    assert.ok(conflict.status === "conflict");
    assert.equal(conflict.current?.content, "agent wrote this\n");
    assert.equal(conflict.current?.version.sha256, sha("agent wrote this\n"));
    assert.equal(await readFile(path, "utf8"), "agent wrote this\n");

    const overwritten = await editor.write({
      workspaceRoot: root,
      path,
      content: "mine\n",
      expectedSha256: base,
      overwrite: true,
    });
    assert.equal(overwritten.status, "saved");
    assert.equal(await readFile(path, "utf8"), "mine\n");
  });
});

test("a deleted file is a conflict without current content and is not recreated", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "gone.ts");
    await writeFile(path, "x\n");
    await rm(path);
    const result = await editor.write({ workspaceRoot: root, path, content: "y\n", expectedSha256: sha("x\n") });
    assert.deepEqual(result, { status: "conflict", current: null });
    const forced = await editor.write({
      workspaceRoot: root,
      path,
      content: "y\n",
      expectedSha256: sha("x\n"),
      overwrite: true,
    });
    assert.equal(forced.status, "conflict");
    assert.deepEqual(await readdir(root), []);
    assert.equal((await editor.read({ workspaceRoot: root, path })).status, "missing");
  });
});

test("refuses paths outside the workspace, symbolic-link escapes and .git", async () => {
  await withWorkspace(async (root, outside) => {
    const editor = createWorkspaceTextFileEditor();
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "secret\n");
    const outsideRead = await editor.read({ workspaceRoot: root, path: secret });
    assert.equal(outsideRead.status, "refused");
    const traversal = await editor.read({ workspaceRoot: root, path: join(root, "..", "outside", "secret.txt") });
    assert.equal(traversal.status, "refused");

    await symlink(secret, join(root, "link.txt"));
    const viaLink = await editor.write({
      workspaceRoot: root,
      path: join(root, "link.txt"),
      content: "pwned\n",
      expectedSha256: sha("secret\n"),
      overwrite: true,
    });
    assert.equal(viaLink.status, "refused");
    assert.equal(await readFile(secret, "utf8"), "secret\n");

    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "[core]\n");
    assert.equal((await editor.read({ workspaceRoot: root, path: join(root, ".git", "config") })).status, "refused");
    assert.equal((await editor.read({ workspaceRoot: "relative", path: "relative/a" })).status, "refused");
  });
});

test("binary, invalid UTF-8 and oversized files are not editable", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    await writeFile(join(root, "bin.dat"), Buffer.from([1, 2, 0, 3]));
    assert.equal((await editor.read({ workspaceRoot: root, path: join(root, "bin.dat") })).status, "binary");
    await writeFile(join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    assert.equal((await editor.read({ workspaceRoot: root, path: join(root, "latin1.txt") })).status, "binary");
    await writeFile(join(root, "big.txt"), "a".repeat(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES + 1));
    const big = await editor.read({ workspaceRoot: root, path: join(root, "big.txt") });
    assert.equal(big.status, "too-large");
    const tooBigSave = await editor.write({
      workspaceRoot: root,
      path: join(root, "latin1.txt"),
      content: "a".repeat(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES + 1),
      expectedSha256: "x",
    });
    assert.equal(tooBigSave.status, "refused");
  });
});

test("shared undo and redo walk saved versions whoever saved them, guarded by the current hash", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "doc.md");
    await writeFile(path, "v1\n");
    const save = async (content: string, base: string) => {
      const result = await editor.write({ workspaceRoot: root, path, content, expectedSha256: base });
      assert.equal(result.status, "saved");
      assert.ok(result.status === "saved");
      return result.version.sha256;
    };
    // Two saves through the one owner (an editor save and an approved app edit take this path).
    const v2 = await save("v2 user\n", sha("v1\n"));
    const v3 = await save("v3 agent\n", v2);

    const nothingRedo = await editor.redo({ workspaceRoot: root, path, expectedSha256: v3 });
    assert.equal(nothingRedo.status, "nothing");

    const stale = await editor.undo({ workspaceRoot: root, path, expectedSha256: v2 });
    assert.equal(stale.status, "conflict");
    assert.equal(await readFile(path, "utf8"), "v3 agent\n", "a stale undo writes nothing");

    const undone = await editor.undo({ workspaceRoot: root, path, expectedSha256: v3 });
    assert.equal(undone.status, "saved");
    assert.equal(await readFile(path, "utf8"), "v2 user\n", "one step reverses the agent save");
    const undoneAgain = await editor.undo({ workspaceRoot: root, path, expectedSha256: v2 });
    assert.equal(undoneAgain.status, "saved");
    assert.equal(await readFile(path, "utf8"), "v1\n", "the next step reverses the user save");
    assert.equal((await editor.undo({ workspaceRoot: root, path, expectedSha256: sha("v1\n") })).status, "nothing");

    const redone = await editor.redo({ workspaceRoot: root, path, expectedSha256: sha("v1\n") });
    assert.equal(redone.status, "saved");
    assert.equal(await readFile(path, "utf8"), "v2 user\n");

    // A new save clears the redo steps.
    const v4 = await save("v4 new\n", v2);
    assert.equal((await editor.redo({ workspaceRoot: root, path, expectedSha256: v4 })).status, "nothing");
    assert.deepEqual(await readdir(root), ["doc.md"], "no temporary files are left behind");
  });
});

test("export copies to a fresh path and refuses a target or source changed on disk", async () => {
  await withWorkspace(async (root, outside) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "doc.md");
    const target = join(root, "copy.md");
    await writeFile(path, "export me\n");
    const sourceSha = sha("export me\n");

    const fresh = await editor.exportCopy({
      workspaceRoot: root,
      path,
      targetPath: target,
      expectedSha256: sourceSha,
      expectedTargetSha256: null,
    });
    assert.equal(fresh.status, "exported");
    assert.equal(await readFile(target, "utf8"), "export me\n");

    // The target changed externally since it was observed: refused, external bytes kept.
    await writeFile(target, "external edit\n");
    const changedTarget = await editor.exportCopy({
      workspaceRoot: root,
      path,
      targetPath: target,
      expectedSha256: sourceSha,
      expectedTargetSha256: sha("export me\n"),
    });
    assert.deepEqual(
      { status: changedTarget.status, on: changedTarget.status === "conflict" ? changedTarget.conflictOn : null },
      { status: "conflict", on: "target" },
    );
    assert.equal(await readFile(target, "utf8"), "external edit\n", "nothing was written over the changed target");

    // Observed as absent but created meanwhile: also refused.
    const createdMeanwhile = await editor.exportCopy({
      workspaceRoot: root,
      path,
      targetPath: target,
      expectedSha256: sourceSha,
      expectedTargetSha256: null,
    });
    assert.equal(createdMeanwhile.status, "conflict");

    // The source changed since it was read: refused.
    const changedSource = await editor.exportCopy({
      workspaceRoot: root,
      path,
      targetPath: join(root, "other.md"),
      expectedSha256: sha("something else\n"),
      expectedTargetSha256: null,
    });
    assert.deepEqual(
      { status: changedSource.status, on: changedSource.status === "conflict" ? changedSource.conflictOn : null },
      { status: "conflict", on: "source" },
    );

    // An overwrite with the target's current hash is allowed and atomic.
    const overwrite = await editor.exportCopy({
      workspaceRoot: root,
      path,
      targetPath: target,
      expectedSha256: sourceSha,
      expectedTargetSha256: sha("external edit\n"),
    });
    assert.equal(overwrite.status, "exported");
    assert.equal(await readFile(target, "utf8"), "export me\n");

    // Containment and shape refusals write nothing.
    assert.equal(
      (await editor.exportCopy({ workspaceRoot: root, path, targetPath: join(outside, "x.md"), expectedSha256: sourceSha, expectedTargetSha256: null })).status,
      "refused",
    );
    assert.equal(
      (await editor.exportCopy({ workspaceRoot: root, path, targetPath: path, expectedSha256: sourceSha, expectedTargetSha256: sourceSha })).status,
      "refused",
    );
    assert.equal(
      (await editor.exportCopy({ workspaceRoot: root, path, targetPath: join(root, "nope", "x.md"), expectedSha256: sourceSha, expectedTargetSha256: null })).status,
      "refused",
    );
    assert.deepEqual((await readdir(root)).sort(), ["copy.md", "doc.md"]);

    // An export is not an edit: it does not enter the source's undo history.
    assert.equal((await editor.undo({ workspaceRoot: root, path, expectedSha256: sourceSha })).status, "nothing");
  });
});

test("keeps the permission bits and serializes concurrent saves", async () => {
  await withWorkspace(async (root) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, "run.sh");
    await writeFile(path, "#!/bin/sh\necho 1\n");
    await chmod(path, 0o755);
    const base = sha("#!/bin/sh\necho 1\n");
    const [first, second] = await Promise.all([
      editor.write({ workspaceRoot: root, path, content: "#!/bin/sh\necho 2\n", expectedSha256: base }),
      editor.write({ workspaceRoot: root, path, content: "#!/bin/sh\necho 3\n", expectedSha256: base }),
    ]);
    // Both saves were based on the same version. Serialization lets exactly one of them win; which
    // one enters the queue first depends on path resolution, so the test doesn't assume an order.
    assert.deepEqual([first.status, second.status].sort(), ["conflict", "saved"]);
    const winner = first.status === "saved" ? "#!/bin/sh\necho 2\n" : "#!/bin/sh\necho 3\n";
    assert.equal(await readFile(path, "utf8"), winner);
    assert.equal((await stat(path)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(root), ["run.sh"]);
  });
});

test("guarded delete: hash precondition, symlinks, directories and outside paths", async () => {
  await withWorkspace(async (root, outside) => {
    const editor = createWorkspaceTextFileEditor();
    await mkdir(join(root, "design"));
    const path = join(root, "design", "p.variant-a.html");
    await writeFile(path, "<p>a</p>");
    const stale = await editor.remove({ workspaceRoot: root, path, expectedSha256: sha("other") });
    assert.equal(stale.status, "conflict");
    assert.equal(await readFile(path, "utf8"), "<p>a</p>");

    const outFile = join(outside, "x.html");
    await writeFile(outFile, "x");
    assert.equal((await editor.remove({ workspaceRoot: root, path: outFile, expectedSha256: sha("x") })).status, "refused");
    const link = join(root, "design", "link.variant-b.html");
    await symlink(outFile, link);
    assert.equal((await editor.remove({ workspaceRoot: root, path: link, expectedSha256: sha("x") })).status, "refused");
    assert.equal(await readFile(outFile, "utf8"), "x");
    assert.equal((await editor.remove({ workspaceRoot: root, path: join(root, "design"), expectedSha256: "abc" })).status, "refused");

    assert.deepEqual(await editor.remove({ workspaceRoot: root, path, expectedSha256: sha("<p>a</p>") }), { status: "deleted" });
    await assert.rejects(stat(path));
    assert.equal((await editor.remove({ workspaceRoot: root, path, expectedSha256: sha("<p>a</p>") })).status, "conflict");
  });
});

test("create writes a new file and its folders inside the workspace only", async () => {
  await withWorkspace(async (root, outside) => {
    const editor = createWorkspaceTextFileEditor();
    const path = join(root, ".orvlet", "whiteboards", "board.orvlet-whiteboard");
    const created = await editor.write({
      workspaceRoot: root,
      path,
      content: "{\"format\":\"orvlet-whiteboard\"}",
      expectedSha256: "",
      create: true,
    });
    assert.equal(created.status, "saved");
    assert.ok(created.status === "saved");
    assert.equal(created.version.sha256, sha("{\"format\":\"orvlet-whiteboard\"}"));
    assert.equal(await readFile(path, "utf8"), "{\"format\":\"orvlet-whiteboard\"}");
    // A second create with the stale empty hash is a conflict, never an overwrite.
    assert.equal((await editor.write({ workspaceRoot: root, path, content: "x", expectedSha256: "", create: true })).status, "conflict");
    // The new folders are inside the project and remain so.
    assert.equal(await readFile(path, "utf8"), "{\"format\":\"orvlet-whiteboard\"}");

    const escaped = join(outside, "nested", "board.json");
    assert.equal((await editor.write({ workspaceRoot: root, path: escaped, content: "x", expectedSha256: "", create: true })).status, "refused");
    await assert.rejects(stat(join(outside, "nested")));

    // Without create a missing file is still a conflict with no current content.
    const missing = await editor.write({ workspaceRoot: root, path: join(root, "new.md"), content: "x", expectedSha256: "" });
    assert.equal(missing.status, "conflict");
    assert.ok(missing.status === "conflict");
    assert.equal(missing.current, null);
  });
});
