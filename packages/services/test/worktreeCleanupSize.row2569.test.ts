import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measureDirectoryBytes } from "../src/git/worktreeCleanup.js";

test("measureDirectoryBytes sums file sizes in nested folders and does not follow links", async () => {
  const root = await mkdtemp(join(tmpdir(), "worktree-size-"));
  const outside = await mkdtemp(join(tmpdir(), "worktree-size-outside-"));
  try {
    await mkdir(join(root, "a", "b"), { recursive: true });
    await writeFile(join(root, "one.txt"), Buffer.alloc(1000));
    await writeFile(join(root, "a", "two.txt"), Buffer.alloc(2000));
    await writeFile(join(root, "a", "b", "three.txt"), Buffer.alloc(3000));
    await writeFile(join(outside, "big.bin"), Buffer.alloc(50_000));
    await symlink(outside, join(root, "link-to-outside"));
    assert.equal(await measureDirectoryBytes(root), 6000);
    assert.equal(await measureDirectoryBytes(join(root, "missing")), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
