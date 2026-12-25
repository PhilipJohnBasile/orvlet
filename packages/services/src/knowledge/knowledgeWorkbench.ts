// Retrieval-preprocessing workbench (specs/knowledge-preprocessing-workbench.md): runs recipes over
// one in-memory corpus and scores retrieval. Local only; never touches the live index.
import { randomUUID } from "node:crypto";
import { rename, stat, unlink, writeFile } from "node:fs/promises";
import {
  bm25Scores,
  cosineSimilarity,
  fuseReciprocalRanks,
  knowledgeQueryTerms,
  toBm25Document,
} from "./knowledgeRanking.js";
import type { KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import { chunkDocument, cleanText, embeddingTextOf, type RecipeChunk } from "./knowledgeWorkbenchRecipes.js";
import {
  WORKBENCH_DEFAULT_K,
  WORKBENCH_MAX_DOCUMENTS,
  WORKBENCH_MAX_DOCUMENT_BYTES,
  WORKBENCH_MAX_K,
  WORKBENCH_MAX_QUESTIONS,
  WORKBENCH_MAX_RECIPES,
  type WorkbenchDocument,
  type WorkbenchQuestion,
  type WorkbenchRecipe,
  type WorkbenchRecipeResult,
  type WorkbenchReport,
} from "./knowledgeWorkbenchTypes.js";

export * from "./knowledgeWorkbenchTypes.js";

export class WorkbenchRequestError extends Error {}

export interface RunWorkbenchInput {
  documents: readonly WorkbenchDocument[];
  questions: readonly WorkbenchQuestion[];
  recipes: readonly WorkbenchRecipe[];
  k?: number;
  /** A local encoder; without one the lexical baseline ranks. */
  embedder?: KnowledgeEmbeddingProvider;
  now?: () => Date;
}

function validate(input: RunWorkbenchInput): number {
  const k = Math.trunc(input.k ?? WORKBENCH_DEFAULT_K);
  if (!(k >= 1 && k <= WORKBENCH_MAX_K)) throw new WorkbenchRequestError(`k must be between 1 and ${WORKBENCH_MAX_K}.`);
  if (input.documents.length === 0) throw new WorkbenchRequestError("Add at least one document.");
  if (input.documents.length > WORKBENCH_MAX_DOCUMENTS) throw new WorkbenchRequestError(`At most ${WORKBENCH_MAX_DOCUMENTS} documents.`);
  for (const document of input.documents) {
    if (Buffer.byteLength(document.text) > WORKBENCH_MAX_DOCUMENT_BYTES) {
      throw new WorkbenchRequestError(`${document.path} is larger than ${WORKBENCH_MAX_DOCUMENT_BYTES} bytes.`);
    }
  }
  if (input.questions.length === 0) throw new WorkbenchRequestError("Add at least one question.");
  if (input.questions.length > WORKBENCH_MAX_QUESTIONS) throw new WorkbenchRequestError(`At most ${WORKBENCH_MAX_QUESTIONS} questions.`);
  if (input.recipes.length === 0) throw new WorkbenchRequestError("Add at least one recipe.");
  if (input.recipes.length > WORKBENCH_MAX_RECIPES) throw new WorkbenchRequestError(`At most ${WORKBENCH_MAX_RECIPES} recipes.`);
  if (new Set(input.recipes.map((recipe) => recipe.id)).size !== input.recipes.length) throw new WorkbenchRequestError("Recipe ids must be unique.");
  return k;
}

function isRelevant(chunk: RecipeChunk, question: WorkbenchQuestion, recipe: WorkbenchRecipe): boolean {
  return question.relevant.some((target) => {
    if (target.path !== chunk.path) return false;
    if (!target.marker) return true;
    const marker = cleanText(target.marker, recipe.cleaning).toLowerCase();
    return chunk.text.toLowerCase().includes(marker);
  });
}

async function runRecipe(
  recipe: WorkbenchRecipe,
  input: RunWorkbenchInput,
  k: number,
): Promise<{ result: WorkbenchRecipeResult; hybrid: boolean }> {
  const chunks = input.documents.flatMap((document) => chunkDocument(document.path, document.text, recipe));
  const texts = chunks.map((chunk) => embeddingTextOf(chunk, recipe));
  const documents = texts.map(toBm25Document);
  let vectors: Float32Array[] | undefined;
  let queryVectors: Float32Array[] | undefined;
  if (input.embedder && chunks.length > 0) {
    vectors = await input.embedder.embed(texts);
    queryVectors = await input.embedder.embed(input.questions.map((entry) => entry.question));
  }
  let hits = 0;
  let reciprocal = 0;
  for (const [index, question] of input.questions.entries()) {
    const keyword = bm25Scores(knowledgeQueryTerms(question.question), documents);
    let scores = keyword;
    const queryVector = queryVectors?.[index];
    if (vectors && queryVector) {
      scores = fuseReciprocalRanks(keyword, vectors.map((vector) => Math.max(0, cosineSimilarity(queryVector, vector))));
    }
    const top = scores
      .map((score, position) => ({ score, position }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.position - b.position)
      .slice(0, k);
    const rank = top.findIndex((entry) => isRelevant(chunks[entry.position]!, question, recipe));
    if (rank >= 0) {
      hits += 1;
      reciprocal += 1 / (rank + 1);
    }
  }
  const characters = chunks.reduce((total, chunk) => total + chunk.text.length, 0);
  return {
    hybrid: vectors !== undefined,
    result: {
      recipeId: recipe.id,
      recallAtK: round(hits / input.questions.length),
      mrr: round(reciprocal / input.questions.length),
      chunkCount: chunks.length,
      meanChunkChars: chunks.length ? Math.round(characters / chunks.length) : 0,
    },
  };
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000;

function bestOf(results: readonly WorkbenchRecipeResult[], pick: (result: WorkbenchRecipeResult) => number): string[] {
  const top = Math.max(...results.map(pick));
  return results.filter((result) => pick(result) === top).map((result) => result.recipeId);
}

export async function runPreprocessingWorkbench(input: RunWorkbenchInput): Promise<WorkbenchReport> {
  const k = validate(input);
  const results: WorkbenchRecipeResult[] = [];
  let hybrid = false;
  for (const recipe of input.recipes) {
    const run = await runRecipe(recipe, input, k);
    results.push(run.result);
    hybrid ||= run.hybrid;
  }
  return {
    generatedAt: (input.now?.() ?? new Date()).toISOString(),
    method: hybrid ? "hybrid" : "bm25",
    k,
    documents: input.documents.length,
    questions: input.questions.length,
    recipes: results,
    best: { recallAtK: bestOf(results, (r) => r.recallAtK), mrr: bestOf(results, (r) => r.mrr) },
  };
}

export function renderWorkbenchMarkdown(report: WorkbenchReport): string {
  const mark = (value: string, best: readonly string[], id: string): string => (best.includes(id) ? `**${value}**` : value);
  const rows = report.recipes.map(
    (r) =>
      `| ${r.recipeId} | ${mark(r.recallAtK.toFixed(3), report.best.recallAtK, r.recipeId)} | ${mark(r.mrr.toFixed(3), report.best.mrr, r.recipeId)} | ${r.chunkCount} | ${r.meanChunkChars} |`,
  );
  return [
    "# Retrieval preprocessing report",
    "",
    `Generated ${report.generatedAt}. Method: ${report.method}. ${report.documents} documents, ${report.questions} questions, k = ${report.k}.`,
    "",
    `| Recipe | recall@${report.k} | MRR | Chunks | Mean chunk chars |`,
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

/** Writes the Markdown report (JSON beside it as `<path>.json`) atomically; refuses to replace by default. */
export async function saveWorkbenchReport(report: WorkbenchReport, path: string, options: { overwrite?: boolean } = {}): Promise<void> {
  if (!options.overwrite) {
    const existing = await stat(path).then(() => true, () => false);
    if (existing) throw new WorkbenchRequestError(`${path} already exists.`);
  }
  for (const [target, body] of [[path, renderWorkbenchMarkdown(report)], [`${path}.json`, `${JSON.stringify(report, null, 2)}\n`]] as const) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, body, { flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
