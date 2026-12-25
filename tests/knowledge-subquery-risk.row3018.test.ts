// Run with: pnpm exec tsx --test tests/knowledge-subquery-risk.row3018.test.ts
// specs/knowledge-subquery-retrieval.md, row 3018: VRisk/VRisker selection over parallel sub-queries.
import assert from "node:assert/strict";
import test from "node:test";
import type { KnowledgeSearchResult } from "@orvlet/shared";
import {
  KNOWLEDGE_SUBQUERY_CONCURRENCY,
  retrieveWithSubQueries,
} from "../packages/services/src/knowledge/knowledgeSubQueries.ts";
import {
  computeVRisk,
  selectRiskMinimizing,
} from "../packages/services/src/knowledge/knowledgeRiskSelection.ts";

const hit = (path: string): KnowledgeSearchResult => ({
  collectionId: "kc_fixture",
  collectionName: "Fixture",
  path,
  startLine: 1,
  endLine: 3,
  score: 1,
  text: path,
});

const QUESTION = "What does the alpha runbook say? What does the beta runbook say? What does the gamma runbook say?";
const ALPHA = ["alpha-1", "alpha-2", "alpha-3"];
const BETA = ["beta-1", "beta-2", "beta-3"];
const GAMMA = ["gamma-1", "gamma-2", "gamma-3"];
const SHARED = ["shared-1", "shared-2", "shared-3", "shared-4", "shared-5"];

/**
 * Deliberately skewed. Alpha returns 10 passages, beta returns 8 and gamma 3. Five passages are
 * returned by both alpha and beta, so reciprocal-rank fusion boosts them above the intents' own
 * gold: the RRF top-8 is one gold passage per intent plus five shared passages. Beta's second and
 * third gold and gamma's second and third gold are crowded out even though each is rank 1-2 in its
 * own sub-query. This is the paper's failure mode in the rank-score proxy Orvlet can compute.
 */
const SEARCH = async (query: string): Promise<KnowledgeSearchResult[]> => {
  if (query.includes("alpha")) {
    return [ALPHA[0]!, ALPHA[1]!, ALPHA[2]!, BETA[0]!, GAMMA[0]!, ...SHARED].map(hit);
  }
  if (query.includes("beta")) return [BETA[0]!, BETA[1]!, BETA[2]!, ALPHA[0]!, ...SHARED].map(hit);
  return GAMMA.map(hit);
};

const recall = (results: readonly KnowledgeSearchResult[], gold: readonly string[]): number =>
  gold.filter((path) => results.some((result) => result.path === path)).length / gold.length;

const overall = (results: readonly KnowledgeSearchResult[]): number =>
  (recall(results, ALPHA) + recall(results, BETA) + recall(results, GAMMA)) / 3;

test("VRisk is the expected loss of the worst beta fraction of intents", () => {
  assert.equal(computeVRisk([0.1, 0.2, 0.3], [1 / 3, 1 / 3, 1 / 3], 0.1), 0.3);
  // beta = 1 is the weighted average loss.
  assert.ok(Math.abs(computeVRisk([0, 0.3], [0.5, 0.5], 1) - 0.15) < 1e-12);
  const zero = { index: 0, query: "q", weight: 1, relevance: new Map(), target: 1, failed: false, listed: 0 };
  const one = { ...zero, index: 1 };
  const candidate = { key: "only", value: "only", fused: 1, order: 0 };
  const selection = selectRiskMinimizing([candidate], [zero, one], 1, 0.1);
  assert.equal(selection.selected.length, 1);
});

test("row 3018: at k=8 the least-served intent gains recall while overall recall does not drop", async () => {
  const baseline = await retrieveWithSubQueries({ question: QUESTION, limit: 8, search: SEARCH, riskSelection: false });
  const selected = await retrieveWithSubQueries({ question: QUESTION, limit: 8, search: SEARCH });

  const baselineRecalls = [recall(baseline.results, ALPHA), recall(baseline.results, BETA), recall(baseline.results, GAMMA)];
  const selectedRecalls = [recall(selected.results, ALPHA), recall(selected.results, BETA), recall(selected.results, GAMMA)];
  const baselineWorst = Math.min(...baselineRecalls);
  const selectedWorst = Math.min(...selectedRecalls);
  const baselineOverall = overall(baseline.results);
  const selectedOverall = overall(selected.results);
  const relativeWorst = (selectedWorst - baselineWorst) / baselineWorst;
  const relativeOverall = (selectedOverall - baselineOverall) / baselineOverall;

  console.log(JSON.stringify({
    baseline: { paths: baseline.results.map((r) => r.path), recalls: baselineRecalls, worst: baselineWorst, overall: baselineOverall },
    selected: { paths: selected.results.map((r) => r.path), recalls: selectedRecalls, worst: selectedWorst, overall: selectedOverall },
    relativeWorst,
    relativeOverall,
    risk: selected.risk,
  }));

  // One dominant sub-query (plus its consensus passages) crowds out the other intents under RRF.
  assert.deepEqual(baselineRecalls.map((value) => Math.round(value * 1000) / 1000), [0.333, 0.333, 0.333]);
  assert.ok(baseline.results.filter((r) => r.path.startsWith("shared")).length >= 5);
  assert.ok(baselineWorst > 0, "the fixture has a non-zero baseline so the relative gate is defined");
  assert.ok(relativeWorst >= 0.15, `least-served recall gain ${relativeWorst} is at least 15% relative`);
  assert.ok(relativeOverall >= -0.02, `overall recall change ${relativeOverall} is at most a 2% drop`);
  assert.equal(selected.results.length, 8);
  assert.equal(new Set(selected.results.map((r) => r.path)).size, 8, "no duplicates after selection");

  // Per-sub-query coverage and the worst-served name are exposed for diagnostics.
  assert.equal(selected.risk?.coverage.length, 3);
  assert.ok(selected.risk!.coverage.every((entry) => entry.coverage >= 0 && entry.coverage <= 1));
  assert.ok(selected.risk!.coverage.some((entry) => entry.selected > 0));
  assert.ok(selected.risk!.worstServed);
  assert.equal(baseline.risk, undefined, "the baseline keeps the RRF merge with no risk report");
});

test("a single-intent question returns exactly the current result", async () => {
  const question = "How is a bad release rolled back?";
  const response = await retrieveWithSubQueries({ question, limit: 5, search: SEARCH });
  assert.deepEqual(response.subQueries, [question]);
  const direct = await SEARCH(question);
  assert.deepEqual(response.results.map((result) => result.path), direct.map((result) => result.path));
  assert.equal(response.risk, undefined);
});

test("six sub-queries, concurrency 3 and one failing sub-search keep the existing behavior", async () => {
  const question = "alpha one? beta two? gamma three? delta four? epsilon five? zeta six?";
  let active = 0;
  let peak = 0;
  const search = async (query: string) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    if (query.startsWith("zeta")) throw new Error("zeta unavailable");
    return [hit(query.replaceAll(" ", "-"))];
  };
  const response = await retrieveWithSubQueries({ question, limit: 4, search });
  const baseline = await retrieveWithSubQueries({ question, limit: 4, search, riskSelection: false });
  assert.equal(response.stats.searches, 6);
  assert.equal(peak, KNOWLEDGE_SUBQUERY_CONCURRENCY);
  assert.deepEqual(response.failures, [{ query: "zeta six", error: "zeta unavailable" }]);
  assert.equal(response.results.length, 4);
  assert.deepEqual(response.results.map((entry) => entry.path), baseline.results.map((entry) => entry.path));
  assert.equal(response.risk?.coverage.filter((entry) => entry.failed).length, 1);
  assert.notEqual(response.risk?.worstServed, "zeta six");
});

test("optional intent weights are recorded and change the selection", async () => {
  const weighted = await retrieveWithSubQueries({
    question: QUESTION,
    limit: 8,
    search: SEARCH,
    intentWeights: [10, 1, 1],
  });
  assert.deepEqual(weighted.risk?.coverage.map((entry) => Math.round(entry.weight * 100) / 100), [0.83, 0.08, 0.08]);
  assert.equal(weighted.risk!.coverage.reduce((sum, entry) => sum + entry.weight, 0).toFixed(2), "1.00");
  const uniform = await retrieveWithSubQueries({ question: QUESTION, limit: 8, search: SEARCH });
  assert.notDeepEqual(weighted.results.map((entry) => entry.path), uniform.results.map((entry) => entry.path));
});
