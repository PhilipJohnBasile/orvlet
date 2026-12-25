// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-hybrid-recall.test.ts
// specs/agent-memory.md, "Hybrid ranking with embeddings": reciprocal-rank fusion, the vector cache
// on a real folder and keyword-only fallback. The encoder is a deterministic topic encoder standing
// in for the Host's knowledge encoder (the Host side is tests/knowledge-embed-for-agent.test.ts).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KnowledgeEmbedResult } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import {
  MEMORY_VECTOR_FILE_NAME,
  cosineSimilarity,
  fuseMemoryRanks,
  memorySimilarities,
  MEMORY_ENCODE_MAX_PER_RECALL,
} from "../src/memory/hybrid-recall.ts";
import { rankMemories } from "../src/memory/ranking.ts";
import type { MemoryRecord } from "../src/memory/record.ts";

const NOW = Date.UTC(2026, 8, 29);
function record(partial: Partial<MemoryRecord> & { name: string }): MemoryRecord {
  return { description: "", layer: "semantic", layerExplicit: false, salience: 0.5, body: "", updatedAtMs: NOW, author: "user", pinApprovedByUser: false, ...partial };
}

// Topics a text is "about"; synonyms map to the same axis, as a real encoder would place them close.
const TOPICS: Array<RegExp> = [/deploy|release|ship|rollout/u, /database|postgres|sql|migration/u, /test|spec|coverage/u];
function topicEncoder(identity = "local-embed@127.0.0.1") {
  const calls: string[][] = [];
  const embed = async (texts: readonly string[]): Promise<KnowledgeEmbedResult> => {
    calls.push([...texts]);
    return {
      ok: true,
      identity,
      vectors: texts.map((text) => TOPICS.map((topic) => (topic.test(text.toLowerCase()) ? 1 : 0) + 0.01)),
    };
  };
  return { embed, calls };
}

const records = [
  record({ name: "release-checklist", description: "How we ship", body: "Roll out to staging first, then production." }),
  record({ name: "postgres-migrations", description: "Schema changes", body: "Run migrations before starting the app." }),
  record({ name: "deploy-freeze", description: "Friday rule", body: "No deploy on Fridays." }),
];

test("fusion recalls a memory by meaning and ranks a double match first", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  // "deploy" matches deploy-freeze by keyword; release-checklist only by meaning.
  assert.deepEqual(
    rankMemories({ records, query: "deploy", usage: {}, nowMs: NOW, limit: 5 }).map((entry) => entry.record.name),
    ["deploy-freeze"],
  );
  const similarities = new Map([
    ["release-checklist", 0.99],
    ["postgres-migrations", 0.02],
    ["deploy-freeze", 0.97],
  ]);
  const fused = fuseMemoryRanks({ records, query: "deploy", similarities, usage: {}, nowMs: NOW, limit: 5 });
  assert.deepEqual(fused.map((entry) => entry.record.name), ["deploy-freeze", "release-checklist"], "the floor leaves out the database memory");
});

test("vectors are cached by identity and text hash, re-encoded after a change, and a refusal means keywords only", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-memory-vectors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fileSystem = new NodeFileSystemAdapter();
  const encoder = topicEncoder();
  const first = await memorySimilarities({ fileSystem, memoryRoot: root, records, query: "how do we release", embed: encoder.embed });
  assert.ok(first);
  assert.ok(first.get("release-checklist")! > 0.9 && first.get("postgres-migrations")! < 0.35);
  assert.deepEqual(encoder.calls.map((call) => call.length), [1, 3], "the query, then every memory once");
  const stored = JSON.parse(await readFile(join(root, MEMORY_VECTOR_FILE_NAME), "utf8")) as { identity: string; entries: Record<string, unknown> };
  assert.equal(stored.identity, "local-embed@127.0.0.1");
  assert.deepEqual(Object.keys(stored.entries).sort(), ["deploy-freeze", "postgres-migrations", "release-checklist"]);

  // Cached: only the query is encoded again; a changed memory is re-encoded; a removed one is dropped.
  await memorySimilarities({ fileSystem, memoryRoot: root, records, query: "deploy", embed: encoder.embed });
  assert.deepEqual(encoder.calls.at(-1), ["deploy"]);
  const changed = [{ ...records[0]!, body: "Ship on Tuesdays." }, records[1]!];
  await memorySimilarities({ fileSystem, memoryRoot: root, records: changed, query: "deploy", embed: encoder.embed });
  assert.equal(encoder.calls.at(-1)!.length, 1, "only the changed memory");
  const after = JSON.parse(await readFile(join(root, MEMORY_VECTOR_FILE_NAME), "utf8")) as { entries: Record<string, unknown> };
  assert.deepEqual(Object.keys(after.entries).sort(), ["postgres-migrations", "release-checklist"]);

  // Another encoder: everything is encoded again under its identity.
  const other = topicEncoder("engine:minilm");
  await memorySimilarities({ fileSystem, memoryRoot: root, records: changed, query: "deploy", embed: other.embed });
  assert.deepEqual(other.calls.map((call) => call.length), [1, 2]);

  // No encoder on this Mac: no similarities, so MemoryRecall ranks by keywords.
  const refused = await memorySimilarities({
    fileSystem,
    memoryRoot: root,
    records,
    query: "deploy",
    embed: async () => ({ ok: false, reason: "notLocal", errorMessage: "not on this Mac" }),
  });
  assert.equal(refused, null);
});

test("one recall encodes at most maxEncode memories, newest first; the rest follow on later recalls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-memory-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fileSystem = new NodeFileSystemAdapter();
  const encoder = topicEncoder();
  const dated = records.map((record, index) => ({ ...record, updatedAtMs: NOW - index * 1_000 }));
  const newestFirst = dated.map((record) => record.name);
  const first = await memorySimilarities({ fileSystem, memoryRoot: root, records: [...dated].reverse(), query: "deploy", embed: encoder.embed, maxEncode: 2 });
  assert.ok(first);
  assert.deepEqual([...first.keys()].sort(), newestFirst.slice(0, 2).sort(), "the two newest are encoded");
  assert.deepEqual(encoder.calls.map((call) => call.length), [1, 2]);
  const second = await memorySimilarities({ fileSystem, memoryRoot: root, records: dated, query: "deploy", embed: encoder.embed, maxEncode: 2 });
  assert.equal(second?.size, 3, "the next recall encodes the rest");
  assert.deepEqual(encoder.calls.at(-1)!.length, 1);
  assert.equal(MEMORY_ENCODE_MAX_PER_RECALL, 64);
});
