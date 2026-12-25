// specs/files-folder.md. Run: node --import tsx --test packages/services/test/filesFolder.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ensureFilesFolder, isInsideFilesFolder, listFilesFolder, normalizeFilesFolderSetting, resolveAndListFilesFolder, resolveFilesFolder,
} from "../src/files-folder/filesFolder.js";

test("setting normalizes and defaults", () => {
  assert.equal(normalizeFilesFolderSetting("~/Out", "/h"), "/h/Out");
  assert.equal(normalizeFilesFolderSetting("rel/x", "/h"), undefined);
  assert.equal(normalizeFilesFolderSetting(5, "/h"), undefined);
  assert.equal(resolveFilesFolder("  ", "/h"), "/h/Documents/Orvlet Files");
  assert.equal(resolveFilesFolder("/data/f", "/h"), "/data/f");
});

test("lists files in place, newest first, skipping hidden and symlinks", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "ff-")));
  try {
    const folder = await ensureFilesFolder(join(base, "Files"));
    await mkdir(join(folder, "sub"));
    await writeFile(join(folder, "old.txt"), "a");
    await writeFile(join(folder, "sub", "new.md"), "bb");
    await writeFile(join(folder, ".hidden"), "x");
    await symlink(join(base), join(folder, "link"));
    await utimes(join(folder, "old.txt"), 1000, 1000);
    const list = await listFilesFolder(folder);
    assert.deepEqual(list.map((e) => e.relativePath), ["sub/new.md", "old.txt"]);
    assert.equal(list[0]!.size, 2);
    assert.equal(isInsideFilesFolder(list[0]!.path, folder), true);
    assert.equal(isInsideFilesFolder(join(base, "x"), folder), false);
    assert.deepEqual(await listFilesFolder(join(base, "missing")), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the host operation creates the chosen folder and lists it in place", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "ff-")));
  try {
    const chosen = join(base, "Chosen Files");
    const first = await resolveAndListFilesFolder(chosen, base);
    assert.equal(first.folder, chosen);
    assert.deepEqual(first.files, []);
    await writeFile(join(chosen, "made.txt"), "agent output");
    const second = await resolveAndListFilesFolder(chosen, base);
    assert.deepEqual(second.files.map((entry) => entry.relativePath), ["made.txt"]);
    const fallback = await resolveAndListFilesFolder("", base);
    assert.equal(fallback.folder, join(base, "Documents", "Orvlet Files"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
