// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-auto-recall-concurrency.test.ts
// specs/memory-auto-recall.md, "Concurrent tasks": automatic recall writes `.memory-state.json`
// (usage) and `.memory-vectors.json` (vectors) on the per-turn path, while other tasks of the same
// project recall, consolidate and delete. No usage count or log entry may be lost, a slower recall
// must merge its vectors instead of overwriting newer ones, and a recall that races a permanent
// deletion must never bring the deleted memory's vector back.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KnowledgeEmbedResult } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { MEMORY_VECTOR_FILE_NAME, memorySimilarities, type MemoryEmbed } from "../src/memory/hybrid-recall.ts";
import type { MemoryRecord } from "../src/memory/record.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { deleteMemories } from "../src/memory/store-revisions.ts";

const NOW = Date.UTC(2026, 9, 9);
const fileSystem = new NodeFileSystemAdapter();

function record(name: string, body: string): MemoryRecord {
  return { name, description: `${name} note`, layer: "semantic", layerExplicit: false, salience: 0.5, body, updatedAtMs: NOW, author: "model", pinApprovedByUser: false };
}

async function folder(names: readonly string[]): Promise<{ root: string; close(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-memory-concurrency-"));
  for (const name of names) {
    await writeFile(join(root, `${name}.md`), `---\nname: ${name}\ndescription: ${name} note\n---\n\n${name} body\n`);
  }
  return { root, close: () => rm(root, { recursive: true, force: true }) };
}

function gate(): { open(): void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const vectorOf = (text: string): number[] => [1 + (text.length % 5), 1, text.includes("alpha") ? 1 : 0];
const encoder: MemoryEmbed = async (texts) => ({ ok: true, identity: "local-embed@127.0.0.1", vectors: texts.map(vectorOf) }) satisfies KnowledgeEmbedResult;

/** An encoder whose second request (the memories, after the query) waits for `release`. */
function slowEncoder(release: Promise<void>): MemoryEmbed {
  let calls = 0;
  return async (texts, purpose) => {
    calls += 1;
    if (calls === 2) await release;
    return encoder(texts, purpose);
  };
}

async function cachedNames(root: string): Promise<string[]> {
  const file = JSON.parse(await readFile(join(root, MEMORY_VECTOR_FILE_NAME), "utf8")) as { entries: Record<string, unknown> };
  return Object.keys(file.entries).sort();
}

test("a slower recall merges its vectors into the cache instead of overwriting a newer one", async () => {
  const f = await folder(["alpha-note", "beta-note"]);
  try {
    const slow = gate();
    // Task A listed only alpha-note (before beta-note was saved) and finishes last.
    const taskA = memorySimilarities({ fileSystem, memoryRoot: f.root, records: [record("alpha-note", "alpha")], query: "alpha", embed: slowEncoder(slow.opened) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await memorySimilarities({
      fileSystem,
      memoryRoot: f.root,
      records: [record("alpha-note", "alpha"), record("beta-note", "beta")],
      query: "beta",
      embed: encoder,
    });
    assert.deepEqual(await cachedNames(f.root), ["alpha-note", "beta-note"]);
    slow.open();
    await taskA;
    assert.deepEqual(await cachedNames(f.root), ["alpha-note", "beta-note"], "task B's vector survives task A's write");
  } finally {
    await f.close();
  }
});

test("a recall that races a permanent deletion never brings the deleted memory's vector back", async () => {
  const f = await folder(["alpha-note", "beta-note", "gamma-note"]);
  try {
    const store = new FileMemoryStore({ fileSystem, rootDir: f.root });
    // Earlier recalls cached alpha-note and beta-note.
    await memorySimilarities({ fileSystem, memoryRoot: f.root, records: [record("alpha-note", "alpha"), record("beta-note", "beta")], query: "x", embed: encoder });
    assert.deepEqual(await cachedNames(f.root), ["alpha-note", "beta-note"]);

    // A recall reads the cache, then encodes gamma-note slowly; meanwhile the user deletes beta-note.
    const slow = gate();
    const recall = memorySimilarities({
      fileSystem,
      memoryRoot: f.root,
      records: [record("alpha-note", "alpha"), record("beta-note", "beta"), record("gamma-note", "gamma")],
      query: "y",
      embed: slowEncoder(slow.opened),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const deleted = await deleteMemories(store, ["beta-note"]);
    assert.deepEqual(deleted.deleted, ["beta-note"]);
    assert.deepEqual(await cachedNames(f.root), ["alpha-note"], "deletion dropped its vector");
    slow.open();
    await recall;
    assert.deepEqual(await cachedNames(f.root), ["alpha-note", "gamma-note"], "the racing recall did not restore beta-note");

    // A recall that encoded the deleted memory itself (listed before the deletion) does not write it either.
    const slower = gate();
    await writeFile(join(f.root, "delta-note.md"), "---\nname: delta-note\ndescription: delta-note note\n---\n\ndelta body\n");
    const listedBefore = memorySimilarities({
      fileSystem,
      memoryRoot: f.root,
      records: [record("alpha-note", "alpha"), record("gamma-note", "gamma"), record("delta-note", "delta")],
      query: "z",
      embed: slowEncoder(slower.opened),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await deleteMemories(store, ["delta-note"]);
    slower.open();
    await listedBefore;
    assert.deepEqual(await cachedNames(f.root), ["alpha-note", "gamma-note"]);
  } finally {
    await f.close();
  }
});

test("usage and log entries written by concurrent tasks of one project are all kept", async () => {
  const f = await folder(["alpha-note"]);
  try {
    // Every task builds its own store for the same folder, as automatic recall does per turn.
    const stores = Array.from({ length: 4 }, () => new FileMemoryStore({ fileSystem, rootDir: f.root }));
    await Promise.all([
      ...Array.from({ length: 8 }, (_, index) => stores[index % stores.length]!.recordRecall(["alpha-note"])),
      ...Array.from({ length: 3 }, (_, index) => stores[index]!.appendLog({ at: NOW + index, action: "restore", names: ["alpha-note"] })),
    ]);
    const state = JSON.parse(await readFile(join(f.root, ".memory-state.json"), "utf8")) as {
      usage: Record<string, { recallCount: number }>;
      consolidationLog: unknown[];
    };
    assert.equal(state.usage["alpha-note"]?.recallCount, 8);
    assert.equal(state.consolidationLog.length, 3);
  } finally {
    await f.close();
  }
});

test("a memory deleted between the listing and the encoding never gets a vector written", async () => {
  const f = await folder(["alpha-note", "beta-note"]);
  try {
    const store = new FileMemoryStore({ fileSystem, rootDir: f.root });
    // The recall lists both memories, then the user deletes beta-note before encoding starts.
    const listedAtMs = Date.now();
    const listed = [record("alpha-note", "alpha"), record("beta-note", "beta")];
    await new Promise((resolve) => setTimeout(resolve, 5));
    await deleteMemories(store, ["beta-note"]);
    await memorySimilarities({ fileSystem, memoryRoot: f.root, records: listed, query: "q", embed: encoder, listedAtMs });
    assert.deepEqual(await cachedNames(f.root), ["alpha-note"]);
  } finally {
    await f.close();
  }
});
