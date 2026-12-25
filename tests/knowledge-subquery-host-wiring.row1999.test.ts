// Run with: pnpm exec tsx --test tests/knowledge-subquery-host-wiring.row1999.test.ts
// specs/knowledge-subquery-retrieval.md "Agent tool wiring": the Host-side KnowledgeSearch path splits a compound
// question into parallel sub-searches and merges; a single question is searched once.
import assert from "node:assert/strict";
import test from "node:test";
import type { KnowledgeSearchResult } from "@orvlet/shared";
import { searchKnowledgeWithSubQueries } from "../packages/services/src/knowledge/knowledgeSubQueries.ts";

const hit = (path: string): KnowledgeSearchResult =>
  ({ collectionId: "c", collectionName: "C", path, startLine: 1, endLine: 2, text: path, score: 1 }) as unknown as KnowledgeSearchResult;

test("a compound question runs parallel sub-searches and merges, keeping the first response's metadata", async () => {
  const seen: string[] = [];
  let live = 0;
  let peak = 0;
  const search = async (query: string) => {
    seen.push(query);
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 10));
    live -= 1;
    return { method: "bm25" as const, collections: [], results: [hit(`${query.split(" ")[0]}.md`), hit("shared.md")] };
  };
  const response = await searchKnowledgeWithSubQueries(search, { query: "What is the pump pressure limit? Where is the spare filter stored?", limit: 5 });
  assert.equal(seen.length, 2);
  assert.ok(peak >= 2, "sub-searches overlap");
  assert.equal(response.method, "bm25");
  assert.equal(response.results.filter((r) => r.path === "shared.md").length, 1, "duplicates merged");
  assert.match(response.embeddingNote ?? "", /Searched 2 sub-questions in parallel/u);
  assert.ok(response.results.every((r) => !("foundBy" in r)), "wire-safe results");
});

test("a single question is searched once, unchanged", async () => {
  const seen: string[] = [];
  const response = await searchKnowledgeWithSubQueries(
    async (q) => { seen.push(q); return { method: "bm25" as const, collections: [], results: [hit("a.md")] }; },
    { query: "pump pressure limit", limit: 5 },
  );
  assert.deepEqual(seen, ["pump pressure limit"]);
  assert.equal(response.results.length, 1);
});
