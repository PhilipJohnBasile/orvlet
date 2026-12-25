// Topic discovery for the code map (specs/code-map.md, "Topics"): k-means over per-file mean
// embeddings of the current provider, labelled by distinctive words. Pure and deterministic.
import { tokenizeKnowledgeText } from "../knowledge/knowledgeRanking.js";
import type { StoredCodeChunk, StoredCodeFile } from "./codeMapModel.js";

const MAX_TOPICS = 12;
const ITERATIONS = 25;
const LABEL_WORDS = 5;
const STOP_WORDS = new Set(["src", "lib", "test", "tests", "index", "ts", "tsx", "js", "py", "the", "and", "of", "to"]);

export interface CodeTopic {
  label: string[];
  files: string[];
}

function normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  return vector.map((value) => value * scale);
}

function dot(left: Float32Array, right: Float32Array): number {
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += left[index]! * right[index]!;
  return total;
}

/** Mean of each file's chunk vectors of `identity` (normalized); files without one are left out. */
export function fileVectors(
  chunks: readonly StoredCodeChunk[],
  identity: string,
  decode: (encoded: string) => Float32Array | undefined,
): Map<string, Float32Array> {
  const sums = new Map<string, { sum: Float32Array; count: number }>();
  for (const chunk of chunks) {
    if (chunk.vectorIdentity !== identity || !chunk.vector) continue;
    const vector = decode(chunk.vector);
    if (!vector) continue;
    const entry = sums.get(chunk.path);
    if (!entry) sums.set(chunk.path, { sum: Float32Array.from(vector), count: 1 });
    else if (entry.sum.length === vector.length) {
      for (let index = 0; index < vector.length; index += 1) entry.sum[index] = entry.sum[index]! + vector[index]!;
      entry.count += 1;
    }
  }
  return new Map([...sums].map(([path, entry]) => [path, normalize(entry.sum)]));
}

/** Deterministic k-means++ seeding (farthest-first from the first file) and spherical k-means. */
export function clusterVectors(vectors: readonly Float32Array[], k: number): number[] {
  if (vectors.length === 0) return [];
  const centers: Float32Array[] = [vectors[0]!];
  while (centers.length < k) {
    let farthest = 0;
    let farthestDistance = -1;
    vectors.forEach((vector, index) => {
      const distance = Math.min(...centers.map((center) => 1 - dot(vector, center)));
      if (distance > farthestDistance) {
        farthest = index;
        farthestDistance = distance;
      }
    });
    if (farthestDistance <= 1e-9) break;
    centers.push(vectors[farthest]!);
  }
  let assignment = vectors.map(() => 0);
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const next = vectors.map((vector) => {
      let best = 0;
      let bestScore = -Infinity;
      centers.forEach((center, index) => {
        const score = dot(vector, center);
        if (score > bestScore) {
          best = index;
          bestScore = score;
        }
      });
      return best;
    });
    const changed = next.some((value, index) => value !== assignment[index]);
    assignment = next;
    centers.forEach((center, index) => {
      const sum = new Float32Array(center.length);
      let members = 0;
      vectors.forEach((vector, position) => {
        if (assignment[position] !== index) return;
        members += 1;
        for (let dimension = 0; dimension < sum.length; dimension += 1) sum[dimension] = sum[dimension]! + vector[dimension]!;
      });
      if (members > 0) centers[index] = normalize(sum);
    });
    if (!changed && iteration > 0) break;
  }
  return assignment;
}

function wordsOf(file: StoredCodeFile | undefined, path: string): string[] {
  const text = [path.replaceAll("/", " "), ...(file?.definitions.map((definition) => definition.name) ?? [])].join(" ");
  return tokenizeKnowledgeText(text).filter((word) => word.length >= 3 && !STOP_WORDS.has(word) && !/^\d+$/u.test(word));
}

/** Topics of the project's files; undefined when fewer than two files have vectors. */
export function discoverTopics(input: {
  files: readonly StoredCodeFile[];
  chunks: readonly StoredCodeChunk[];
  identity: string;
  decode: (encoded: string) => Float32Array | undefined;
}): CodeTopic[] | undefined {
  const vectors = fileVectors(input.chunks, input.identity, input.decode);
  const paths = [...vectors.keys()].sort();
  if (paths.length < 2) return undefined;
  const k = Math.max(2, Math.min(MAX_TOPICS, Math.round(Math.sqrt(paths.length / 2))));
  const assignment = clusterVectors(paths.map((path) => vectors.get(path)!), k);
  const byPath = new Map(input.files.map((file) => [file.path, file]));
  // Label words: frequent in the topic, rare across topics (TF-IDF over topics).
  const groups = new Map<number, string[]>();
  paths.forEach((path, index) => groups.set(assignment[index]!, [...(groups.get(assignment[index]!) ?? []), path]));
  const termCounts = new Map<number, Map<string, number>>();
  const topicFrequency = new Map<string, number>();
  for (const [topic, members] of groups) {
    const counts = new Map<string, number>();
    for (const path of members) for (const word of new Set(wordsOf(byPath.get(path), path))) counts.set(word, (counts.get(word) ?? 0) + 1);
    termCounts.set(topic, counts);
    for (const word of counts.keys()) topicFrequency.set(word, (topicFrequency.get(word) ?? 0) + 1);
  }
  return [...groups.entries()]
    .map(([topic, members]) => {
      const counts = termCounts.get(topic)!;
      const label = [...counts.entries()]
        .map(([word, count]) => ({ word, score: count * Math.log(1 + groups.size / (topicFrequency.get(word) ?? 1)) }))
        .sort((left, right) => right.score - left.score || left.word.localeCompare(right.word))
        .slice(0, LABEL_WORDS)
        .map((entry) => entry.word);
      return { label, files: members };
    })
    .sort((left, right) => right.files.length - left.files.length || left.files[0]!.localeCompare(right.files[0]!));
}
