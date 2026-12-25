// Tool-ranking benchmark (specs/hybrid-tool-search.md, "Benchmark"): labelled requests over a
// 500+ tool catalog, scored for the word matching ToolSearch used before and for the hybrid ranker
// with the real on-device sentence encoder's vectors recorded in fixtures/tool-ranking/vectors.json.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { KnowledgeEmbedResult, ModelToolContract } from "@orvlet/contracts";
import { searchDeferredTools } from "../../src/tool/deferred-tools.ts";
import { rankToolsHybrid, ToolVectorCache, type ToolEmbed } from "../../src/tool/hybrid-tool-ranking.ts";

const FIXTURES = new URL("../fixtures/tool-ranking/", import.meta.url);

export interface BenchmarkRequest {
  id: string;
  request: string;
  relevant: string[];
}

export interface RankerMetrics {
  requests: number;
  top1: number;
  top5: number;
  /** Mean number of loaded tools per request that do not serve it (ToolSearch's default of 5 results). */
  needlessLoadsPerRequest: number;
  /** Mean number of tools loaded per request. */
  loadedPerRequest: number;
  /** Requests for which no relevant tool was loaded. */
  missed: number;
}

export interface Fixtures {
  tools: ModelToolContract[];
  requests: BenchmarkRequest[];
  encoder: string;
  embed: ToolEmbed;
}

export async function loadFixtures(): Promise<Fixtures> {
  const read = async (name: string) => JSON.parse(await readFile(fileURLToPath(new URL(name, FIXTURES)), "utf8"));
  const tools = (await read("tools.json")).tools as Array<{ name: string; description: string }>;
  const requests = (await read("requests.json")).requests as BenchmarkRequest[];
  const vectorFile = (await read("vectors.json")) as { encoder: string; engineModelId: string; vectors: Record<string, string> };
  const embed: ToolEmbed = async (texts): Promise<KnowledgeEmbedResult> => {
    const vectors: number[][] = [];
    for (const text of texts) {
      const encoded = vectorFile.vectors[createHash("sha256").update(text).digest("hex")];
      if (!encoded) return { ok: false, reason: "failed", errorMessage: `No recorded vector for: ${text.slice(0, 60)}` };
      const bytes = Buffer.from(encoded, "base64");
      vectors.push([...new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)]);
    }
    return { ok: true, identity: vectorFile.engineModelId, vectors };
  };
  return {
    tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: { type: "object", properties: {} } }) as unknown as ModelToolContract),
    requests,
    encoder: vectorFile.encoder,
    embed,
  };
}

export const TOOL_SEARCH_RESULTS = 5;

function score(requests: readonly BenchmarkRequest[], loadedFor: (request: BenchmarkRequest) => Promise<string[]>): Promise<RankerMetrics> {
  return (async () => {
    let top1 = 0;
    let top5 = 0;
    let needless = 0;
    let loaded = 0;
    let missed = 0;
    for (const request of requests) {
      const names = (await loadedFor(request)).slice(0, TOOL_SEARCH_RESULTS);
      const relevant = new Set(request.relevant);
      if (names[0] !== undefined && relevant.has(names[0])) top1 += 1;
      if (names.some((name) => relevant.has(name))) top5 += 1;
      else missed += 1;
      needless += names.filter((name) => !relevant.has(name)).length;
      loaded += names.length;
    }
    const n = requests.length;
    return { requests: n, top1: top1 / n, top5: top5 / n, needlessLoadsPerRequest: needless / n, loadedPerRequest: loaded / n, missed };
  })();
}

export async function evaluateRankers(fixtures: Fixtures, requests: readonly BenchmarkRequest[] = fixtures.requests) {
  const words = await score(requests, async (request) =>
    searchDeferredTools(fixtures.tools, request.request, TOOL_SEARCH_RESULTS).tools.map((tool) => tool.name),
  );
  const cache = new ToolVectorCache();
  const hybrid = await score(requests, async (request) => {
    const ranking = await rankToolsHybrid({ tools: fixtures.tools, query: request.request, embed: fixtures.embed, cache, maxEncode: 10_000 });
    if (ranking && ranking.ranked.length > 0) return ranking.ranked.map((entry) => entry.tool.name);
    return searchDeferredTools(fixtures.tools, request.request, TOOL_SEARCH_RESULTS).tools.map((tool) => tool.name);
  });
  return { words, hybrid };
}
