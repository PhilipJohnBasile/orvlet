// Run with: pnpm exec tsx --test tests/knowledge-preprocessing-workbench.test.ts
// specs/knowledge-preprocessing-workbench.md: local, deterministic, no network.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KnowledgeEmbeddingProvider } from "../packages/services/src/knowledge/knowledgeEmbeddings.ts";
import {
  WorkbenchRequestError,
  renderWorkbenchMarkdown,
  runPreprocessingWorkbench,
  saveWorkbenchReport,
  type WorkbenchRecipe,
} from "../packages/services/src/knowledge/knowledgeWorkbench.ts";
import { DOCS, QUESTIONS } from "./fixtures/knowledge-rag/corpus.ts";

const RECIPES: WorkbenchRecipe[] = [
  { id: "tiny-fixed", cleaning: "none", chunking: { kind: "fixed", size: 60, overlap: 0 }, embeddingText: "chunk" },
  { id: "overlap-fixed", cleaning: "collapse-whitespace", chunking: { kind: "fixed", size: 160, overlap: 80 }, embeddingText: "chunk" },
  { id: "paragraphs-titled", cleaning: "none", chunking: { kind: "paragraphs", size: 400 }, embeddingText: "title-and-heading" },
  { id: "production", cleaning: "strip-markdown", chunking: { kind: "production" }, embeddingText: "title-and-heading" },
];
const NOW = (): Date => new Date("2026-10-29T00:00:00.000Z");

test("recipes differ in recall and MRR on the same corpus and the report names the best", async () => {
  const report = await runPreprocessingWorkbench({ documents: DOCS, questions: QUESTIONS, recipes: RECIPES, k: 3, now: NOW });
  console.log(renderWorkbenchMarkdown(report));
  const byId = new Map(report.recipes.map((r) => [r.recipeId, r]));
  assert.equal(report.method, "bm25");
  assert.equal(report.questions, QUESTIONS.length);
  assert.equal(new Set(report.recipes.map((r) => `${r.recallAtK}/${r.mrr}`)).size > 1, true);
  // 60-character windows cut the answer markers apart; 160/80 windows keep them whole.
  assert.ok(byId.get("tiny-fixed")!.recallAtK < byId.get("overlap-fixed")!.recallAtK);
  assert.ok(byId.get("tiny-fixed")!.chunkCount > byId.get("production")!.chunkCount);
  for (const id of [...report.best.recallAtK, ...report.best.mrr]) assert.ok(byId.has(id));
  const markdown = renderWorkbenchMarkdown(report);
  assert.match(markdown, /\| Recipe \| recall@3 \| MRR \|/u);
  assert.match(markdown, /\*\*/u);
  assert.doesNotMatch(markdown, /lighthouse|Harbor/u, "corpus text is not copied into the report");
});

test("a scripted local encoder switches the method to hybrid; none keeps bm25", async () => {
  const calls: number[] = [];
  const embedder: KnowledgeEmbeddingProvider = {
    identity: "scripted",
    embed: async (texts) => {
      calls.push(texts.length);
      return texts.map((text) => Float32Array.from([text.length % 7, text.split(" ").length % 5, 1]));
    },
  } as KnowledgeEmbeddingProvider;
  const report = await runPreprocessingWorkbench({ documents: DOCS, questions: QUESTIONS, recipes: RECIPES.slice(0, 2), embedder, now: NOW });
  assert.equal(report.method, "hybrid");
  assert.equal(calls.length, 4);
  assert.equal(report.recipes.length, 2);
});

test("bounds and invalid input are refused", async () => {
  const base = { documents: DOCS, questions: QUESTIONS, recipes: RECIPES };
  await assert.rejects(runPreprocessingWorkbench({ ...base, k: 0 }), WorkbenchRequestError);
  await assert.rejects(runPreprocessingWorkbench({ ...base, k: 21 }), /between 1 and 20/u);
  await assert.rejects(runPreprocessingWorkbench({ ...base, documents: [] }), /at least one document/u);
  await assert.rejects(runPreprocessingWorkbench({ ...base, recipes: [RECIPES[0]!, RECIPES[0]!] }), /unique/u);
  await assert.rejects(runPreprocessingWorkbench({ ...base, recipes: Array.from({ length: 13 }, (_, i) => ({ ...RECIPES[0]!, id: `r${i}` })) }), /At most 12/u);
  await assert.rejects(runPreprocessingWorkbench({ ...base, questions: Array.from({ length: 201 }, () => QUESTIONS[0]!) }), /At most 200/u);
});

test("saving writes markdown and json atomically and refuses to overwrite by default", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = await runPreprocessingWorkbench({ documents: DOCS, questions: QUESTIONS, recipes: RECIPES.slice(0, 2), now: NOW });
  const path = join(directory, "report.md");
  await saveWorkbenchReport(report, path);
  assert.equal(await readFile(path, "utf8"), renderWorkbenchMarkdown(report));
  assert.deepEqual(JSON.parse(await readFile(`${path}.json`, "utf8")), report);
  await assert.rejects(saveWorkbenchReport(report, path), /already exists/u);
  await writeFile(path, "old");
  await saveWorkbenchReport(report, path, { overwrite: true });
  assert.match(await readFile(path, "utf8"), /Retrieval preprocessing report/u);
  assert.deepEqual((await readdir(directory)).sort(), ["report.md", "report.md.json"]);
});
