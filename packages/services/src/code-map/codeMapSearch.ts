// Syntax-aware chunks and hybrid code search for the code map (specs/code-map.md, "Hybrid code
// search"). Pure functions; the service owns the index, embeddings and caching.
import { createHash } from "node:crypto";
import { CODE_MAP_CHUNK_MAX_CHARS, type CodeMapSearchSignal } from "@orvlet/shared";
import { bm25Scores, cosineSimilarity, knowledgeQueryTerms, toBm25Document, type Bm25Document } from "../knowledge/knowledgeRanking.js";
import { qualifiedName, type StoredCodeChunk, type StoredCodeFile } from "./codeMapModel.js";

const RRF_K = 60;
const MODULE_GAP_MIN_LINES = 3;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Whole lines from `start` to `end` (1-based, inclusive), cut at the chunk limit. */
function sliceLines(lines: readonly string[], start: number, end: number): { text: string; endLine: number } {
  const parts: string[] = [];
  let length = 0;
  let last = start;
  for (let line = start; line <= end && line <= lines.length; line += 1) {
    const text = lines[line - 1] ?? "";
    if (length + text.length + 1 > CODE_MAP_CHUNK_MAX_CHARS && parts.length > 0) break;
    parts.push(text.length > CODE_MAP_CHUNK_MAX_CHARS ? text.slice(0, CODE_MAP_CHUNK_MAX_CHARS) : text);
    length += text.length + 1;
    last = line;
  }
  return { text: parts.join("\n"), endLine: Math.max(last, start) };
}

function chunk(path: string, lines: readonly string[], start: number, end: number, symbol?: string): StoredCodeChunk | undefined {
  const { text } = sliceLines(lines, start, end);
  if (text.trim() === "") return undefined;
  // The line range is the scope's, even when its text was cut at the limit.
  return { path, startLine: start, endLine: Math.max(start, Math.min(end, lines.length)), ...(symbol ? { symbol } : {}), text, sha256: sha256(text) };
}

function scopeLength(lines: readonly string[], start: number, end: number): number {
  let total = 0;
  for (let line = start; line <= end && line <= lines.length; line += 1) total += (lines[line - 1]?.length ?? 0) + 1;
  return total;
}

/**
 * One chunk per top-level definition; a class longer than the chunk limit becomes a header chunk and
 * one chunk per member; module code between definitions (at least three lines) becomes its own chunk.
 */
export function chunkCodeFile(file: Pick<StoredCodeFile, "path" | "definitions">, text: string): StoredCodeChunk[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const chunks: StoredCodeChunk[] = [];
  const topLevel = file.definitions
    .map((definition, position) => ({ definition, position }))
    .filter((entry) => entry.definition.parent === undefined)
    .sort((left, right) => left.definition.line - right.definition.line);
  let covered = 0;
  const addGap = (from: number, to: number): void => {
    let nonBlank = 0;
    for (let line = from; line <= to; line += 1) if ((lines[line - 1] ?? "").trim()) nonBlank += 1;
    if (nonBlank < MODULE_GAP_MIN_LINES) return;
    const piece = chunk(file.path, lines, from, to);
    if (piece) chunks.push(piece);
  };
  for (const { definition, position } of topLevel) {
    if (definition.line <= covered) continue;
    if (definition.line > covered + 1) addGap(covered + 1, definition.line - 1);
    const name = qualifiedName(file, position);
    const members = file.definitions
      .map((member, index) => ({ member, index }))
      .filter((entry) => entry.member.parent === position)
      .sort((left, right) => left.member.line - right.member.line);
    if (definition.kind === "class" && members.length > 0 && scopeLength(lines, definition.line, definition.endLine) > CODE_MAP_CHUNK_MAX_CHARS) {
      const header = chunk(file.path, lines, definition.line, Math.max(definition.line, members[0]!.member.line - 1), name);
      if (header) chunks.push(header);
      for (const { member, index } of members) {
        const piece = chunk(file.path, lines, member.line, member.endLine, qualifiedName(file, index));
        if (piece) chunks.push(piece);
      }
    } else {
      const piece = chunk(file.path, lines, definition.line, definition.endLine, name);
      if (piece) chunks.push(piece);
    }
    covered = Math.max(covered, definition.endLine);
  }
  if (covered < lines.length) addGap(covered + 1, lines.length);
  return chunks;
}

export function chunkSearchText(chunk: Pick<StoredCodeChunk, "path" | "symbol" | "text">): string {
  return [chunk.path, chunk.symbol, chunk.text].filter(Boolean).join("\n");
}

export function prepareCodeSearchDocuments(chunks: readonly StoredCodeChunk[]): Bm25Document[] {
  return chunks.map((entry) => toBm25Document(chunkSearchText(entry)));
}

function occurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

/** 1-based ranks of the positive scores (ties share the better rank); 0 = not ranked. */
function ranksOf(scores: readonly number[]): number[] {
  const order = scores
    .map((score, index) => ({ score, index }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const ranks = scores.map(() => 0);
  let previous: number | undefined;
  let rank = 0;
  order.forEach((entry, position) => {
    if (entry.score !== previous) rank = position + 1;
    previous = entry.score;
    ranks[entry.index] = rank;
  });
  return ranks;
}

/** Reciprocal-rank fusion of any number of score lists (`1 / (60 + rank)` per list). */
export function fuseRankLists(lists: readonly (readonly number[])[]): number[] {
  const length = lists[0]?.length ?? 0;
  const fused = Array.from({ length }, () => 0);
  for (const list of lists) {
    const ranks = ranksOf(list);
    ranks.forEach((rank, index) => {
      if (rank > 0) fused[index] = fused[index]! + 1 / (RRF_K + rank);
    });
  }
  return fused;
}

export interface CodeSearchHit {
  chunk: number;
  score: number;
}

export interface CodeSearchResult {
  hits: CodeSearchHit[];
  signals: CodeMapSearchSignal[];
}

export function searchCodeChunks(input: {
  chunks: readonly StoredCodeChunk[];
  documents: readonly Bm25Document[];
  query: string;
  limit: number;
  queryVector?: Float32Array;
  vectorIdentity?: string;
  decode: (encoded: string) => Float32Array | undefined;
  /** Cosine of each chunk from the native client (specs/native-cosine-topk-row2836.md); computed here when absent. */
  vectorSimilarities?: readonly number[];
}): CodeSearchResult {
  const { chunks, query } = input;
  const signals: CodeMapSearchSignal[] = [];
  const lists: number[][] = [];
  // Exact: the whole query as a literal, case-sensitive first (what a ripgrep literal search finds).
  let exact = chunks.map((entry) => occurrences(chunkSearchText(entry), query));
  if (!exact.some((value) => value > 0)) {
    const lower = query.toLowerCase();
    exact = chunks.map((entry) => occurrences(chunkSearchText(entry).toLowerCase(), lower));
  }
  if (exact.some((value) => value > 0)) {
    signals.push("exact");
    lists.push(exact);
  }
  const terms = knowledgeQueryTerms(query);
  const keyword = bm25Scores(terms, input.documents);
  if (keyword.some((value) => value > 0)) {
    signals.push("bm25");
    lists.push(keyword);
  }
  if (input.queryVector && input.vectorIdentity) {
    const precomputed = input.vectorSimilarities?.length === chunks.length ? input.vectorSimilarities : undefined;
    const vectorScores = chunks.map((entry, position) => {
      if (precomputed) return Math.max(0, precomputed[position]!);
      if (entry.vectorIdentity !== input.vectorIdentity || !entry.vector) return 0;
      const vector = input.decode(entry.vector);
      return vector ? Math.max(0, cosineSimilarity(input.queryVector!, vector)) : 0;
    });
    if (vectorScores.some((value) => value > 0)) {
      signals.push("vector");
      lists.push(vectorScores);
    }
  }
  if (lists.length === 0) return { hits: [], signals };
  const fused = fuseRankLists(lists);
  const hits = fused
    .map((score, chunk) => ({ chunk, score }))
    .filter((hit) => hit.score > 0)
    .sort((left, right) => right.score - left.score || left.chunk - right.chunk)
    .slice(0, input.limit);
  return { hits, signals };
}
