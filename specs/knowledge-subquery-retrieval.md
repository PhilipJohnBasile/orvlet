# Parallel sub-query retrieval

## Goal

A compound question ("How do I rotate the signing key, and where are release notes published?")
is answered better by several narrow searches than by one blurred one. Orvlet decomposes the
question into independent sub-queries, searches them concurrently with a fixed bound, and hands the
model one merged, de-duplicated list. The idea is the published pattern of parallel sub-query
retrieval; the implementation is written from the description only (clean-room), with no third-party code.

## Product rules

- **Decomposition** is deterministic and local (`decomposeQuestion`): split at question marks,
  semicolons, line breaks, numbered/bulleted items, "as well as", "and also", "versus"/"vs" and a
  comma or "and" followed by an interrogative word (what, where, how, why, when, who, which).
  Fragments with fewer than two query terms are merged into the previous fragment; fragments whose
  term sets are equal are kept once. At most 6 sub-queries; a question that does not split yields
  itself as the only sub-query, so single questions behave exactly as before.
- **Bounded concurrency**: at most 3 sub-searches in flight (`KNOWLEDGE_SUBQUERY_CONCURRENCY`).
  Results keep the sub-query order regardless of completion order. An aborted signal stops launching
  new searches and rejects with the abort reason.
- **Merge and de-duplicate**: a passage is identified by collection id, path, start line and end
  line. Passages found by several sub-queries appear once, ranked by the sum of reciprocal ranks
  (`1 / (60 + rank)`) over the sub-queries that returned them (ties: first sub-query, then rank),
  and list the sub-queries that found them. The merged list is cut to the requested limit.
- **Risk-minimizing selection (row 3018)**: for a multi-intent question the cut to the limit is made
  by a greedy VRisker instead of the RRF order. Each sub-query is an intent with a weight (uniform
  by default; optional weights are normalized and reported). A passage's relevance to an intent is
  its normalized rank score in that sub-query's list (`1 / (rank + 1)`, zero when that sub-query did
  not return it). The per-intent target is that intent's best average relevance at the cut (its own
  top-k rank scores), and the loss is the gap to that target. VRisk is the Rockafellar-Uryasev CVaR
  form of the worst `beta` fraction of intent losses (default `beta = 0.1`). At each rank VRisker
  adds the candidate that most reduces VRisk; ties go to the higher intent-weighted value, then to
  the RRF order. Single-intent questions, a disabled option, and a merge with no candidates keep
  the RRF result exactly. The result carries per-sub-query coverage and the worst-served sub-query
  for diagnostics; the model-visible note names the least-served sub-question without internal
  scores. Runtime is bounded by the merged candidate pool; no extra search calls.

- A failed sub-search does not fail the others; its error text is reported in `failures` and the
  merged list is built from the rest. If every sub-search fails the first error is thrown.
- The module only orchestrates: it calls the supplied `search` function (the existing
  `searchKnowledgeCollections`), so permissions, collection choice and local-only behavior are unchanged.
- Statistics are returned (`subQueries`, `searches`, `rawResults`, `uniqueResults`,
  `redundantResults`) for diagnostics and the benchmark.

## State ownership

None. Pure orchestration over a caller-supplied search function; nothing is persisted.

## Acceptance scenarios

1. A two-part question splits into two sub-queries; both run, and the merged list holds the best
   passage of each part.
2. With 6 sub-queries and concurrency 3, no more than 3 searches are ever in flight, and the result
   order does not depend on completion order.
3. A passage returned by two sub-queries appears once with both sub-queries listed.
4. One failing sub-search is reported and the others still answer.
5. Benchmark (`tests/knowledge-subquery-benchmark.test.ts`, fixture corpus and 8 fixture questions,
   BM25 only, no network): against the sequential baseline (each follow-up re-asks the full question
   plus its aspect, results concatenated), the parallel path delivers fewer redundant passages and
   no lower recall of the gold passages, and its simulated wall time is lower.
6. Risk fixture (`tests/knowledge-subquery-risk.row3018.test.ts`, deterministic, no model): three
   sub-queries with one dominant list and five consensus passages. At k=8 the RRF merge covers one
   of each intent's three gold passages (worst-served recall 1/3); VRisker covers 2/3, 3/3 and 2/3
   (worst 2/3) with overall recall rising from 1/3 to 7/9. A single-intent question is byte-identical
   to the direct search, and the six-sub-query/failing-search behavior is unchanged.

## Executed (2026-11-02)

- `pnpm exec tsx --test tests/knowledge-subquery-risk.row3018.test.ts`: 5/5 pass. Measurement at
  k=8: RRF per-intent recall `[0.333, 0.333, 0.333]`, worst 0.333, macro overall 0.333; VRisker
  `[0.667, 1.000, 0.667]`, worst 0.667 (relative worst gain +100%), macro overall 0.778 (+133%).
  Paths: RRF `alpha-1, beta-1, gamma-1, shared-1..5`; VRisker
  `alpha-1, beta-1, gamma-1, beta-2, alpha-2, shared-1, gamma-2, beta-3`.
- `pnpm exec tsx --test tests/knowledge-subquery-benchmark.test.ts
  tests/knowledge-subquery-host-wiring.row1999.test.ts tests/knowledge-subquery-risk.row3018.test.ts`:
  11/11 pass; the existing benchmark still reports 0 redundant deliveries and equal gold coverage
  (16/16) with lower simulated wall time (119 ms vs 425 ms).

## Not run

- No real-model or Electron run is needed for this row; the selection is pure orchestration and the
  acceptance is a deterministic fixture. The app's KnowledgeSearch tool uses the default enabled
  path (host wiring test), but no end-to-end app question was re-run for this row.


## Not covered

Wiring into the agent's KnowledgeSearch tool and a real-model comparison are separate steps; this
specification covers the retrieval step and its local benchmark.

## Agent tool wiring (row 1999)

The Host's `interaction/searchKnowledge` handler (`orvletAgentService.ts`) calls `searchKnowledgeWithSubQueries`
(`knowledgeSubQueries.ts`): a compound question from the agent's KnowledgeSearch tool is decomposed, searched as
bounded-concurrency parallel sub-queries through the same Host search, and merged (reciprocal-rank
fusion, de-duplication, then risk-minimizing selection when more than one sub-query succeeds). A
single question is searched once, unchanged. The first successful sub-search supplies `method`,
`collections`, conflicts and Mac-source notes. The wire result is strict, so the merge's `foundBy` is
dropped and the model-visible `embeddingNote` gains "Searched N sub-questions in parallel and merged
the results: ..." plus the least-served sub-question when risk selection ran.
Tests: `tests/knowledge-subquery-host-wiring.row1999.test.ts`. Real app: `tests/fixtures/knowledge-subquery-workbench-real-app.row1999-2001.mjs`.
