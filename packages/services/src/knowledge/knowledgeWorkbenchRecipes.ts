// Cleaning, chunking and embedding-text steps of the workbench's recipes (clean-room, pure).
import { chunkText, isMarkdownPath } from "./knowledgeChunking.js";
import type { WorkbenchCleaning, WorkbenchChunking, WorkbenchRecipe } from "./knowledgeWorkbenchTypes.js";

export interface RecipeChunk {
  path: string;
  heading?: string;
  text: string;
}

export function cleanText(text: string, cleaning: WorkbenchCleaning): string {
  const unified = text.replace(/\r\n?/gu, "\n");
  if (cleaning === "none") return unified;
  let value = unified;
  if (cleaning === "strip-markdown") {
    value = value
      .replace(/^ {0,3}#{1,6}\s+/gmu, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/[*_`~]{1,3}/gu, "")
      .replace(/^\s*>\s?/gmu, "");
  }
  return value.replace(/[ \t]+/gu, " ").replace(/\n{3,}/gu, "\n\n").trim();
}

function fixed(text: string, size: number, overlap: number): string[] {
  const step = Math.max(1, size - Math.min(overlap, size - 1));
  const pieces: string[] = [];
  for (let start = 0; start < text.length; start += step) {
    pieces.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return pieces;
}

function paragraphs(text: string, size: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const paragraph of text.split(/\n{2,}/u)) {
    if (current && current.length + paragraph.length + 2 > size) {
      pieces.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  if (current.trim()) pieces.push(current);
  return pieces;
}

function headingBefore(text: string, offset: number): string | undefined {
  let heading: string | undefined;
  for (const match of text.slice(0, offset + 1).matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*$/gmu)) heading = match[1];
  return heading;
}

export function chunkDocument(path: string, raw: string, recipe: WorkbenchRecipe): RecipeChunk[] {
  const cleaned = cleanText(raw, recipe.cleaning);
  const chunking: WorkbenchChunking = recipe.chunking;
  if (chunking.kind === "production") {
    return chunkText(cleaned, { markdown: isMarkdownPath(path) }).map((chunk) => ({
      path,
      text: chunk.text,
      ...(chunk.heading ? { heading: chunk.heading } : {}),
    }));
  }
  const texts = chunking.kind === "fixed" ? fixed(cleaned, chunking.size, chunking.overlap) : paragraphs(cleaned, chunking.size);
  return texts
    .filter((text) => text.trim() !== "")
    .map((text) => {
      const heading = headingBefore(cleaned, Math.max(0, cleaned.indexOf(text)));
      return { path, text, ...(heading ? { heading } : {}) };
    });
}

export function embeddingTextOf(chunk: RecipeChunk, recipe: WorkbenchRecipe): string {
  if (recipe.embeddingText === "chunk") return chunk.text;
  const name = chunk.path.split("/").at(-1) ?? chunk.path;
  return [name, chunk.heading ?? "", chunk.text].filter(Boolean).join("\n");
}
