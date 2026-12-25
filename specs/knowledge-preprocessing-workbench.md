# Retrieval-preprocessing experiment workbench

## Goal

Before indexing a user's documents, a user (or agent) can compare alternative preprocessing recipes
on the same local corpus and see which retrieves best, without touching the live index.

## Product rules

- A **recipe** has an id and three parts: *cleaning* (none, collapse whitespace, strip Markdown
  syntax and link targets), *chunking* (fixed windows of N characters with an overlap, paragraph
  packing up to N characters, or the production `chunkText` rules) and *embedding text* (chunk
  text only, or file name and heading prefixed to the chunk).
- A **question set** is a list of `{question, relevant}` where `relevant` names the files (and
  optionally a text marker that the retrieved chunk must contain) that answer it. Questions come
  from the user; the workbench never invents them.
- The workbench indexes the same documents once per recipe, in memory, and ranks each question with the production
  keyword ranking (BM25) over the recipe's embedding text. When a local encoder is supplied
  (`KnowledgeEmbeddingProvider` on this Mac) chunk and query vectors are added and fused with the
  production reciprocal-rank fusion; otherwise the lexical baseline alone ranks and the report
  says `method: "bm25"`. No network access, download or model start is made by the workbench itself.
- **Metrics** per recipe: recall@k (fraction of questions with a relevant chunk in the top k),
  MRR (mean of 1/rank of the first relevant chunk, 0 when none), chunk count and mean chunk size.
  k defaults to 3, range 1–20. A chunk is relevant when its file is listed and, if a marker is
  given, its text contains the marker (case-insensitive, after the recipe's cleaning is also applied
  to the marker).
- The **report** is JSON plus a Markdown table (recipes side by side, best value per metric
  marked, ties all marked) with the corpus size, question count, k, method and run date. It can be saved to a file the
  user chooses with `saveWorkbenchReport`, which writes atomically and refuses an existing file
  unless `overwrite` is set. Corpus content is never copied into the report, only counts and ids.
- Bounds: at most 500 documents, 5 MiB per document, 200 questions, 12 recipes.

## State ownership

The workbench owns nothing persistent. Results exist in the caller's memory until the user saves a
report. The live knowledge index and settings are never read or changed.

## Acceptance scenarios

1. Three recipes over the fixture corpus and 10 fixture questions yield different recall@3 and
   MRR values and a Markdown table naming the best per metric.
2. A recipe that splits answers across chunk boundaries scores lower than one with overlap on
   questions built for that case.
3. With a scripted local encoder the method is `hybrid`; without one it is `bm25`.
4. Saving writes the report to the chosen path, refuses to overwrite by default and leaves no temp file.
5. More than the bounds is refused with a clear message.

## Collection wiring (row 2001)

Settings -> Knowledge -> **Compare chunking** (`KnowledgeRecipeWorkbench.tsx`) calls `IKnowledgeService.compareRecipes`
(`knowledgeService.ts` -> `knowledgeWorkbenchCollection.ts`). The Host reads the collection's own indexed text files through
the guarded `readKnowledgeDocument` (secret-looking files are left out, as the indexer leaves them out), runs four default
recipes with the keyword ranking and returns the report plus its Markdown table. The user's questions are typed one per
line as `question => file | optional marker`. Read-only: nothing is indexed, saved or sent; no encoder, so `method` is `bm25`.
Contract: `packages/shared/src/knowledge-workbench.ts`. Tests: `tests/knowledge-workbench-collection.row2001.test.ts`.
Real app: `tests/fixtures/knowledge-subquery-workbench-real-app.row1999-2001.mjs`.
