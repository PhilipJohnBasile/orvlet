// Run with: pnpm exec tsx --test tests/knowledge-subquery-benchmark.test.ts
// specs/knowledge-subquery-retrieval.md: local, deterministic, BM25 only, no network.
import assert from "node:assert/strict";
import test from "node:test";
import type { KnowledgeSearchResult } from "@orvlet/shared";
import { chunkText } from "../packages/services/src/knowledge/knowledgeChunking.ts";
import { rankKnowledge, type KnowledgeSearchEntry } from "../packages/services/src/knowledge/knowledgeSearch.ts";
import { toBm25Document } from "../packages/services/src/knowledge/knowledgeRanking.ts";
import {
  KNOWLEDGE_SUBQUERY_CONCURRENCY,
  decomposeQuestion,
  passageKey,
  retrieveWithSubQueries,
} from "../packages/services/src/knowledge/knowledgeSubQueries.ts";
import { COMPOUND, DOCS } from "./fixtures/knowledge-rag/corpus.ts";

const entries: KnowledgeSearchEntry[] = DOCS.flatMap((document) =>
  chunkText(document.text, { markdown: true }).map((chunk) => ({
    path: document.path,
    chunk,
    document: toBm25Document([document.path, chunk.heading ?? "", chunk.text].join("\n")),
  })),
);
const collections = [{ id: "kc_fixture", name: "Handbook", description: "Harbor handbook", entries }];
const TOP = 3;
const search = async (query: string): Promise<KnowledgeSearchResult[]> =>
  rankKnowledge({ collections, query, limit: TOP, boostMatchingCollections: false }).results;
const covers = (results: readonly KnowledgeSearchResult[], gold: { path: string; marker: string }[]): number =>
  gold.filter((target) => results.some((r) => r.path === target.path && r.text.toLowerCase().includes(target.marker))).length;

test("decomposition splits compound questions and leaves single ones alone", () => {
  assert.deepEqual(decomposeQuestion(COMPOUND[0]!.question), [
    "How often is the signing key rotated",
    "where do release notes get published",
  ]);
  assert.equal(decomposeQuestion(COMPOUND[1]!.question).length, 2);
  assert.deepEqual(decomposeQuestion("How is a bad release rolled back?"), ["How is a bad release rolled back?"]);
  assert.deepEqual(decomposeQuestion("   "), []);
  assert.equal(decomposeQuestion("a1 b1? c2 d2? e3 f3? g4 h4? i5 j5? k6 l6? m7 n7?").length, 6);
});

test("concurrency is bounded and result order is independent of completion order", async () => {
  let active = 0;
  let peak = 0;
  const question = "alpha beta? gamma delta? epsilon zeta? eta theta? iota kappa? lambda mu?";
  const outcome = await retrieveWithSubQueries({
    question,
    limit: 10,
    search: async (query) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, query.startsWith("alpha") ? 30 : 2));
      active -= 1;
      return [{ collectionId: "c", collectionName: "c", path: query, startLine: 1, endLine: 1, score: 1, text: query }];
    },
  });
  assert.equal(outcome.stats.searches, 6);
  assert.equal(peak, KNOWLEDGE_SUBQUERY_CONCURRENCY);
  assert.equal(outcome.results[0]!.path, "alpha beta");
});

test("shared passages merge once with every finder; one failure does not fail the rest", async () => {
  const shared: KnowledgeSearchResult = { collectionId: "c", collectionName: "c", path: "p", startLine: 1, endLine: 4, score: 1, text: "t" };
  const outcome = await retrieveWithSubQueries({
    question: "red green? blue yellow? black white?",
    limit: 5,
    search: async (query) => {
      if (query.startsWith("black")) throw new Error("boom");
      return [shared];
    },
  });
  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.results[0]!.foundBy.length, 2);
  assert.deepEqual(outcome.failures, [{ query: "black white", error: "boom" }]);
  assert.equal(outcome.stats.redundantResults, 1);
  await assert.rejects(retrieveWithSubQueries({ question: "red green? blue yellow?", limit: 3, search: async () => { throw new Error("all"); } }), /all/u);
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(retrieveWithSubQueries({ question: "red green? blue yellow?", limit: 3, search, signal: controller.signal }), /stop/u);
});

test("benchmark: fewer redundant deliveries than sequential querying, no loss of recall, lower wall time", async () => {
  const LATENCY_MS = 12;
  const slow = async (query: string): Promise<KnowledgeSearchResult[]> => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return search(query);
  };
  const totals = { seqDelivered: 0, seqRedundant: 0, parDelivered: 0, parRedundant: 0, seqCovered: 0, parCovered: 0, gold: 0 };
  let seqMs = 0;
  let parMs = 0;
  for (const item of COMPOUND) {
    // Baseline: ask the whole question, then each aspect restated with the whole question; concatenate.
    const aspects = decomposeQuestion(item.question);
    let started = performance.now();
    const sequential: KnowledgeSearchResult[] = [...(await slow(item.question))];
    for (const aspect of aspects) sequential.push(...(await slow(`${item.question} ${aspect}`)));
    seqMs += performance.now() - started;
    started = performance.now();
    const parallel = await retrieveWithSubQueries({ question: item.question, limit: sequential.length, search: slow });
    parMs += performance.now() - started;
    const seqUnique = new Set(sequential.map(passageKey)).size;
    totals.seqDelivered += sequential.length;
    totals.seqRedundant += sequential.length - seqUnique;
    totals.parDelivered += parallel.results.length;
    totals.parRedundant += parallel.results.length - new Set(parallel.results.map(passageKey)).size;
    totals.seqCovered += covers(sequential, item.gold);
    totals.parCovered += covers(parallel.results, item.gold);
    totals.gold += item.gold.length;
  }
  console.log(JSON.stringify({ ...totals, seqMs: Math.round(seqMs), parMs: Math.round(parMs) }));
  assert.ok(totals.parRedundant < totals.seqRedundant, "fewer redundant deliveries");
  assert.equal(totals.parRedundant, 0);
  assert.ok(totals.parDelivered < totals.seqDelivered, "fewer passages delivered");
  assert.ok(totals.parCovered >= totals.seqCovered, "recall of gold passages is not lower");
  assert.ok(parMs < seqMs, "lower wall time");
});
