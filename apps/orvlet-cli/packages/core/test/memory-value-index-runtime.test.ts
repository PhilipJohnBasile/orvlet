// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-value-index-runtime.test.ts
// specs/agent-memory.md, row 1980: the runtime's consolidation pass opens the Host's deletable
// SQLite value index, rebuilds it from the Markdown source of truth, and uses its ranked candidates.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { MEMORY_VALUE_INDEX_FILE_NAME, SqliteMemoryValueIndex, type MemoryValueRow } from "../../adapters/src/memory/value-index.ts";
import { runIdleMemoryConsolidation } from "../src/memory/idle-consolidation.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import type { MemoryValueIndex } from "../src/memory/value-index-port.ts";

const DAY = 86_400_000;

async function withStore(run: (store: FileMemoryStore, root: string, clock: { now: number }) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-index-runtime-"));
  const root = join(base, "memory");
  await mkdir(root, { recursive: true });
  const clock = { now: Date.now() };
  try {
    await run(new FileMemoryStore({ fileSystem: new NodeFileSystemAdapter(), rootDir: root, now: () => clock.now }), root, clock);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function age(root: string, name: string, days: number, clock: { now: number }) {
  const when = new Date(clock.now - days * DAY);
  await utimes(join(root, `${name}.md`), when, when);
}

test("the idle pass opens the real SQLite index, rebuilds it from Markdown and expires by its values", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain({ name: "stale-fact", description: "About stale", content: "Quarterly widgets are blue.", modelWrite: { sessionId: "s1" } });
    await age(root, "stale-fact", 400, clock);
    const indexPath = join(root, MEMORY_VALUE_INDEX_FILE_NAME);
    const factory = () => new SqliteMemoryValueIndex(indexPath);
    const index = factory();
    try {
      const result = await runIdleMemoryConsolidation(store, { valueIndex: index });
      assert.deepEqual(result?.archivedExpired.map((name) => name.replace(/\.md$/u, "")), ["stale-fact"]);
      assert.ok(!(await readdir(root)).includes("stale-fact.md"));
      await access(indexPath);
    } finally {
      index.close();
    }
    // The cache is deletable and rebuilt from the remaining rows without changing the decision.
    const reopened = new SqliteMemoryValueIndex(indexPath);
    assert.equal(reopened.count(), 0, "archived notes are no longer indexed");
    reopened.rebuild([]);
    assert.equal(reopened.count(), 0);
    reopened.close();
  });
});

test("rebuild from rows matches the Markdown decision; deleting the index loses nothing", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain({ name: "keep-me", description: "About keep", content: "Recent and useful.", modelWrite: { sessionId: "s1" } });
    await store.retain({ name: "old-one", description: "About old", content: "Low value after a year.", modelWrite: { sessionId: "s1" } });
    await age(root, "old-one", 400, clock);
    const indexPath = join(root, MEMORY_VALUE_INDEX_FILE_NAME);
    const first = new SqliteMemoryValueIndex(indexPath);
    const { records, state } = await store.plan({ valueIndex: first });
    assert.equal(records.length, 2);
    assert.ok(state.usage);
    const before = first.lowestValue(10).map((row: MemoryValueRow) => `${row.name}:${row.value < 0.15}`);
    first.close();
    await rm(indexPath);
    await assert.rejects(access(indexPath));
    const second = new SqliteMemoryValueIndex(indexPath);
    await store.plan({ valueIndex: second });
    assert.deepEqual(second.lowestValue(10).map((row) => `${row.name}:${row.value < 0.15}`), before);
    second.close();
  });
});

test("a value index that ranks nothing forgettable gates the expiry decision", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain({ name: "stale-fact", description: "About stale", content: "Quarterly widgets are blue.", modelWrite: { sessionId: "s1" } });
    await age(root, "stale-fact", 400, clock);
    const emptyIndex: MemoryValueIndex = {
      rebuild: () => undefined,
      lowestValue: () => [],
      close: () => undefined,
    };
    const result = await runIdleMemoryConsolidation(store, { valueIndex: emptyIndex });
    assert.equal(result, undefined, "no candidate from the index means no expiry");
    assert.ok((await readdir(root)).includes("stale-fact.md"));
    assert.equal((await store.plan()).plan.expired.length, 1, "the full scan still sees the note");
  });
});
