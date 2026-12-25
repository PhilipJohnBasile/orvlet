import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../src/fs/index.ts";

async function withRoot(
  run: (root: string, fs: NodeFileSystemAdapter) => Promise<void>,
  createAdapter: () => NodeFileSystemAdapter = () => new NodeFileSystemAdapter(),
) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row-1165-fs-"));
  const previousStorageDir = process.env.ORVLET_STORAGE_DIR;
  process.env.ORVLET_STORAGE_DIR = root;
  const fs = createAdapter();
  try {
    await run(root, fs);
  } finally {
    if (previousStorageDir === undefined) delete process.env.ORVLET_STORAGE_DIR;
    else process.env.ORVLET_STORAGE_DIR = previousStorageDir;
    await rm(root, { recursive: true, force: true });
  }
}

function hasFileSystemErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

test("exclusive text write creates a missing file and preserves an existing file", async () => {
  await withRoot(async (root, fs) => {
    const existing = join(root, "existing.txt");
    await writeFile(existing, "user data\n");
    await assert.rejects(fs.writeTextFile({ path: existing, content: "replacement\n", exclusive: true }));
    assert.equal(await readFile(existing, "utf8"), "user data\n");

    const created = join(root, "created.txt");
    await fs.writeTextFile({ path: created, content: "created\n", exclusive: true, atomic: true });
    assert.equal(await readFile(created, "utf8"), "created\n");
  });
});

test("conditional remove rejects a stale revision and removes the exact revision", async () => {
  await withRoot(async (root, fs) => {
    const path = join(root, "file.txt");
    await writeFile(path, "before\n");
    const before = await fs.readTextFile({ path });
    assert.ok(before.revision);
    await fs.writeTextFile({ path, content: "after\n", atomic: true });

    await assert.rejects(
      fs.removeFile({ path, expectedRevision: before.revision }),
      (error: unknown) => hasFileSystemErrorCode(error, "stale_write"),
    );
    assert.equal(await readFile(path, "utf8"), "after\n");

    const current = await fs.readTextFile({ path });
    assert.ok(current.revision);
    await fs.removeFile({ path, expectedRevision: current.revision });
    await assert.rejects(readFile(path, "utf8"));
  });
});

test("conditional write preserves an edit made after the original read", async () => {
  await withRoot(async (root, fs) => {
    const path = join(root, "file.txt");
    await writeFile(path, "before\n");
    const before = await fs.readTextFile({ path });
    assert.ok(before.revision);
    await writeFile(path, "external edit\n");

    await assert.rejects(
      fs.writeTextFile({ path, content: "agent rollback\n", atomic: true, expectedRevision: before.revision }),
      (error: unknown) => hasFileSystemErrorCode(error, "stale_write"),
    );
    assert.equal(await readFile(path, "utf8"), "external edit\n");
  });
});

test("conditional remove preserves a file swapped in at its final mutation boundary", async () => {
  class FinalBoundaryRaceAdapter extends NodeFileSystemAdapter {
    protected override async beforeConditionalRemoveCommit(path: string): Promise<void> {
      await writeFile(path, "external replacement\n");
    }
  }

  await withRoot(async (root, fs) => {
    const path = join(root, "file.txt");
    await writeFile(path, "agent-created\n");
    const before = await fs.readTextFile({ path });
    assert.ok(before.revision);

    await fs.removeFile({ path, expectedRevision: before.revision });
    assert.equal(await readFile(path, "utf8"), "external replacement\n");
  }, () => new FinalBoundaryRaceAdapter());
});
