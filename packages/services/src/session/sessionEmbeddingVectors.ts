import { createHash } from "node:crypto";
import { buildSessionEmbeddingText } from "./sessionEmbeddingText.js";

export const SESSION_SEARCH_EMBEDDING_BACKFILL_LIMIT = 31;
export const SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE = 64;
export const SESSION_SEARCH_SEMANTIC_FLOOR = 0.35;
export const SESSION_SEARCH_RRF_CONSTANT = 60;
const SESSION_SEARCH_EMBEDDING_MAX_DIMENSIONS = 4_096;

export interface StoredSessionEmbedding {
  sourceDigest: string;
  vector: number[];
}

export function buildSessionEmbeddingSource(
  title: string,
  transcript: string,
): {
  text: string;
  sourceDigest: string;
} {
  const text = buildSessionEmbeddingText(title, transcript);
  return { text, sourceDigest: hashSessionEmbeddingSource(text) };
}

export function hashSessionEmbeddingSource(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function encodeSessionEmbedding(
  vector: readonly number[],
  sourceDigest: string,
): string | null {
  if (!isUsableEmbedding(vector)) return null;
  const bytes = new Uint8Array(vector.length * Float32Array.BYTES_PER_ELEMENT);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < vector.length; index += 1) {
    view.setFloat32(index * Float32Array.BYTES_PER_ELEMENT, vector[index]!, true);
  }
  return JSON.stringify({ sourceDigest, vector: Buffer.from(bytes).toString("base64") });
}

export function decodeSessionEmbedding(value: string): StoredSessionEmbedding | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { sourceDigest?: unknown }).sourceDigest !== "string" ||
    typeof (parsed as { vector?: unknown }).vector !== "string"
  )
    return null;

  const bytes = Buffer.from((parsed as { vector: string }).vector, "base64");
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > SESSION_SEARCH_EMBEDDING_MAX_DIMENSIONS * Float32Array.BYTES_PER_ELEMENT ||
    bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0
  )
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = Array.from(
    { length: bytes.byteLength / Float32Array.BYTES_PER_ELEMENT },
    (_, index) => view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true),
  );
  if (!isUsableEmbedding(vector)) return null;
  return { sourceDigest: (parsed as { sourceDigest: string }).sourceDigest, vector };
}

export function isUsableEmbedding(vector: readonly number[]): boolean {
  return (
    vector.length > 0 &&
    vector.length <= SESSION_SEARCH_EMBEDDING_MAX_DIMENSIONS &&
    vector.every((value) => Number.isFinite(value))
  );
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number | null {
  if (left.length === 0 || left.length !== right.length) return null;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return null;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

export function reciprocalRankFusionScore(lexicalRank?: number, semanticRank?: number): number {
  return (
    (lexicalRank ? 1 / (SESSION_SEARCH_RRF_CONSTANT + lexicalRank) : 0) +
    (semanticRank ? 1 / (SESSION_SEARCH_RRF_CONSTANT + semanticRank) : 0)
  );
}
