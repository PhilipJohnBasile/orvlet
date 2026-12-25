// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../src/fs/index.ts";

test("trashFile moves a file into the trash folder, keeps its content and never deletes permanently", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-2055-"));
  try {
    const trash = join(root, "trash");
    const fs = new NodeFileSystemAdapter({ trashDirectory: trash });
    const file = join(root, "created.txt");
    await writeFile(file, "agent output\n");
    const result = await fs.trashFile!({ path: file });
    assert.equal(result.path, file);
    assert.equal(await readFile(result.trashPath, "utf8"), "agent output\n");
    assert.deepEqual((await readdir(trash)).length, 1);
    await assert.rejects(stat(file));

    // Same name again gets a distinct trash entry.
    await writeFile(file, "second\n");
    const second = await fs.trashFile!({ path: file });
    assert.notEqual(second.trashPath, result.trashPath);

    // A missing file or a directory fails closed and removes nothing.
    await assert.rejects(fs.trashFile!({ path: join(root, "missing.txt") }));
    const dir = join(root, "dir");
    await mkdir(dir);
    await assert.rejects(fs.trashFile!({ path: dir }));
    assert.equal((await stat(dir)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trashFile without a usable trash folder fails and leaves the file in place", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-2055-"));
  try {
    const blocker = join(root, "blocker");
    await writeFile(blocker, "not a folder");
    const fs = new NodeFileSystemAdapter({ trashDirectory: join(blocker, "trash") });
    const file = join(root, "keep.txt");
    await writeFile(file, "keep\n");
    await assert.rejects(fs.trashFile!({ path: file }));
    assert.equal(await readFile(file, "utf8"), "keep\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
