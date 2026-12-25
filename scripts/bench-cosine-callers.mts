// Row 2836: times a real caller (searchKnowledgeCollections) with and without the native cosine helper, end to end:
// run: ORVLET_COSINE_TOPK_HELPER_PATH=<helper> pnpm exec tsx scripts/bench-cosine-callers.mts [--count 100000] [--dim 768] [--out file.json]
// Vectors are random (not text embeddings): it times and compares the scoring path, not an embedding model.
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { searchKnowledgeCollections, type KnowledgeSearchEntry } from "../packages/services/src/knowledge/knowledgeSearch.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1]! : fallback);
const count = Number(flag("count", "100000"));
const dim = Number(flag("dim", "768"));
const helper = process.env["ORVLET_COSINE_TOPK_HELPER_PATH"];
delete process.env["ORVLET_COSINE_TOPK_HELPER_PATH"];

let seed = 11;
const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296) - 0.5;
const document = { termFrequencies: new Map([["zzz", 1]]), length: 1 };
const entries: KnowledgeSearchEntry[] = Array.from({ length: count }, (_, i) => ({
  path: `doc${i}.md`,
  chunk: { vectorIdentity: "bench", startLine: 1, endLine: 1, text: `chunk ${i}` } as never,
  document,
  vector: Float32Array.from({ length: dim }, next),
}));
const query = Float32Array.from({ length: dim }, next);
const search = async () =>
  searchKnowledgeCollections({
    visible: [{ id: "c", name: "bench", description: "" }],
    query: "vector only benchmark",
    limit: 10,
    loadEntries: async () => entries,
    embedder: { identity: "bench", embed: async () => [query] } as never,
    retrieval: { mode: "vector", metric: "cosine", topN: 10, minSimilarity: 0 } as never,
  });
async function median(runs: number): Promise<{ ms: number[]; ids: string[]; scores: number[] }> {
  const ms: number[] = [];
  let last = await search();
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    last = await search();
    ms.push(performance.now() - start);
  }
  ms.sort((a, b) => a - b);
  return { ms, ids: last.results.map((r) => r.path), scores: last.results.map((r) => r.score) };
}
const stat = (ms: number[]) => ({ min: +ms[0]!.toFixed(2), median: +ms[Math.floor(ms.length / 2)]!.toFixed(2), max: +ms.at(-1)!.toFixed(2) });

const js = await median(7);
console.log(`JS caller: ${JSON.stringify(stat(js.ms))}`);
let native: Awaited<ReturnType<typeof median>> | undefined;
let firstCallMs = 0;
if (helper) {
  process.env["ORVLET_COSINE_TOPK_HELPER_PATH"] = helper;
  const start = performance.now();
  await search(); // JS answer while the corpus uploads in the background
  firstCallMs = performance.now() - start;
  for (let waited = 0; waited < 60_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const probe = performance.now();
    await search();
    if (performance.now() - probe < js.ms[0]! * 0.8) break;
  }
  native = await median(7);
  console.log(`native caller (resident): ${JSON.stringify(stat(native.ms))}; first call (JS + background upload) ${firstCallMs.toFixed(1)} ms`);
  console.log(`same ids: ${JSON.stringify(js.ids) === JSON.stringify(native.ids)}; scores equal to 1e-4 rounding: ${js.scores.every((s, i) => Math.abs(s - native!.scores[i]!) <= 1.5e-4)}`);
}
const out = flag("out", "");
const result = { count, dim, js: stat(js.ms), native: native ? stat(native.ms) : null, firstCallMs: +firstCallMs.toFixed(1), sameIds: native ? JSON.stringify(js.ids) === JSON.stringify(native.ids) : null, ids: js.ids };
if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
process.exit(0);
