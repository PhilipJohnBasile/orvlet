// Types and bounds of the retrieval-preprocessing workbench (specs/knowledge-preprocessing-workbench.md).
export const WORKBENCH_MAX_DOCUMENTS = 500;
export const WORKBENCH_MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const WORKBENCH_MAX_QUESTIONS = 200;
export const WORKBENCH_MAX_RECIPES = 12;
export const WORKBENCH_DEFAULT_K = 3;
export const WORKBENCH_MAX_K = 20;

export type WorkbenchCleaning = "none" | "collapse-whitespace" | "strip-markdown";
export type WorkbenchChunking =
  | { kind: "fixed"; size: number; overlap: number }
  | { kind: "paragraphs"; size: number }
  | { kind: "production" };
export type WorkbenchEmbeddingText = "chunk" | "title-and-heading";

export interface WorkbenchRecipe {
  id: string;
  cleaning: WorkbenchCleaning;
  chunking: WorkbenchChunking;
  embeddingText: WorkbenchEmbeddingText;
}

export interface WorkbenchDocument {
  path: string;
  text: string;
}

export interface WorkbenchQuestion {
  question: string;
  /** Files that answer it; `marker` narrows to chunks containing that text. */
  relevant: { path: string; marker?: string }[];
}

export interface WorkbenchRecipeResult {
  recipeId: string;
  recallAtK: number;
  mrr: number;
  chunkCount: number;
  meanChunkChars: number;
}

export interface WorkbenchReport {
  generatedAt: string;
  method: "bm25" | "hybrid";
  k: number;
  documents: number;
  questions: number;
  recipes: WorkbenchRecipeResult[];
  best: { recallAtK: string[]; mrr: string[] };
}
