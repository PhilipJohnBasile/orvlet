// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/memory-value-index.test.ts
// The memory value index is a deletable cache (specs/agent-memory.md): rebuilt from rows, listed
// lowest value first without pinned or identity notes, and recreated after the file is deleted.
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MEMORY_VALUE_INDEX_FILE_NAME, SqliteMemoryValueIndex, type MemoryValueRow } from "../src/memory/value-index.ts";

const rows: MemoryValueRow[] = [
  { name: "b", layer: "semantic", salience: 0.5, recallCount: 0, updatedAtMs: 1, value: 0.1 },
  { name: "a", layer: "semantic", salience: 0.5, recallCount: 0, updatedAtMs: 1, value: 0.1 },
  { name: "c", layer: "episodic", salience: 0.5, recallCount: 4, updatedAtMs: 1, value: 0.9 },
  { name: "p", layer: "pinned", salience: 0.5, recallCount: 0, updatedAtMs: 1, value: 0.01 },
];

test("rebuild replaces rows; lowestValue skips pinned and orders ties by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-value-index-"));
  try {
    const index = new SqliteMemoryValueIndex(join(dir, MEMORY_VALUE_INDEX_FILE_NAME));
    index.rebuild(rows);
    index.rebuild(rows);
    assert.equal(index.count(), 4);
    assert.deepEqual(index.lowestValue(10).map((row) => row.name), ["a", "b", "c"]);
    assert.equal(index.lowestValue(1).length, 1);
    index.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deleting the index file loses nothing: a new index rebuilds the same answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-value-index-"));
  const path = join(dir, MEMORY_VALUE_INDEX_FILE_NAME);
  try {
    const first = new SqliteMemoryValueIndex(path);
    first.rebuild(rows);
    const before = first.lowestValue(10);
    first.close();
    await rm(path);
    await assert.rejects(access(path));
    const second = new SqliteMemoryValueIndex(path);
    assert.equal(second.count(), 0);
    second.rebuild(rows);
    assert.deepEqual(second.lowestValue(10), before);
    second.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
