// Run with: pnpm exec tsx --test tests/knowledge-embed-for-agent.test.ts
// specs/agent-memory.md, "Hybrid ranking with embeddings": the Host encodes memory texts with the
// knowledge encoder only when it runs on this Mac. The encoder here is a scripted
// OpenAI-compatible embeddings server on 127.0.0.1.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKnowledgeService } from "../packages/services/src/knowledge/knowledgeService.ts";
import { createKnowledgeStore } from "../packages/services/src/knowledge/knowledgeStore.ts";
import { isLoopbackEmbeddingEndpoint } from "../packages/services/src/knowledge/knowledgeEmbeddings.ts";
import { embedTextsForAgent } from "../packages/services/src/knowledge/knowledgeAgentEmbeddings.ts";

test("the Host encodes texts only with an encoder on this Mac", async (t) => {
  const inputs: string[][] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as { input: string[] };
      inputs.push(parsed.input);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: parsed.input.map((text, index) => ({ index, embedding: [text.length, 1] })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const data = await mkdtemp(join(tmpdir(), "orvlet-embed-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const saved = new Map<string, string>();
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: {
      load: async (key: string) => saved.get(key) ?? null,
      save: async (key: string, value: string) => void saved.set(key, value),
      delete: async (key: string) => void saved.delete(key),
    } as never,
    fetch,
    resolvePdfExtractor: async () => undefined,
  });
  t.after(() => service.disposeAll());

  assert.deepEqual(await service.embedForAgent({ texts: ["a"] }), {
    ok: false,
    reason: "notConfigured",
    errorMessage: "No embeddings are chosen on this Mac.",
  });

  const port = (server.address() as AddressInfo).port;
  await service.setEmbeddingConfig({ config: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "local-embed" } });
  const result = await service.embedForAgent({ texts: ["short", "a longer text"] });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.vectors, [[5, 1], [13, 1]]);
    assert.match(result.identity, /local-embed/u);
  }
  assert.deepEqual(inputs, [["short", "a longer text"]]);

  // A remote endpoint is refused before any request: memory text never leaves the Mac this way.
  await service.setEmbeddingConfig({ config: { baseUrl: "https://embeddings.example.com/v1", model: "m" } });
  const remote = await service.embedForAgent({ texts: ["private memory"] });
  assert.equal(remote.ok, false);
  if (!remote.ok) assert.equal(remote.reason, "notLocal");
  assert.equal(inputs.length, 1);

  assert.equal(isLoopbackEmbeddingEndpoint("http://localhost:11434/v1"), true);
  assert.equal(isLoopbackEmbeddingEndpoint("http://[::1]:8080/v1"), true);
  assert.equal(isLoopbackEmbeddingEndpoint("http://127.0.0.2/v1"), true);
  assert.equal(isLoopbackEmbeddingEndpoint("http://192.168.1.5:11434/v1"), false, "the local network is not this Mac");
});

// specs/memory-auto-recall.md, "Query and document forms": the Host, which knows the chosen
// model, adds the family's documented query/passage instruction and marks the identity, so prefixed
// and unprefixed vectors of one model are never compared. Other models get the texts unchanged.
test("the Host adds a model family's query and document instruction and marks the identity", async () => {
  const seen: Array<{ texts: readonly string[]; signal: AbortSignal | undefined }> = [];
  const providerFor = (model: string) => async () => ({
    identity: `openai-compatible|http://127.0.0.1:11434/v1|${model}`,
    embed: async (texts: readonly string[], signal?: AbortSignal) => {
      seen.push({ texts, signal });
      return texts.map(() => Float32Array.from([1, 0]));
    },
  });
  const setting = { baseUrl: "http://127.0.0.1:11434/v1", model: "unused" };
  const cases: Array<[string, string, string]> = [
    ["nomic-embed-text:v1.5", "search_query: ", "search_document: "],
    ["intfloat/multilingual-e5-small", "query: ", "passage: "],
    ["bge-small-en-v1.5", "Represent this sentence for searching relevant passages: ", ""],
    ["mxbai-embed-large", "Represent this sentence for searching relevant passages: ", ""],
  ];
  for (const [model, queryPrefix, documentPrefix] of cases) {
    seen.length = 0;
    const query = await embedTextsForAgent(setting, providerFor(model), { texts: ["how do we ship"], purpose: "query" });
    const document = await embedTextsForAgent(setting, providerFor(model), { texts: ["Roll out to staging first."], purpose: "document" });
    assert.deepEqual(seen.map((call) => call.texts), [[`${queryPrefix}how do we ship`], [`${documentPrefix}Roll out to staging first.`]], model);
    assert.equal(query.ok && query.identity, `openai-compatible|http://127.0.0.1:11434/v1|${model}|purpose-v1`, model);
    assert.equal(document.ok && document.identity, query.ok && query.identity, `${model}: one identity for both forms`);
  }
  // Other models, and requests without a purpose, are unchanged.
  for (const [model, purpose] of [["all-minilm", "query"], ["bge-m3", "query"], ["e5-mistral-7b-instruct", "query"], ["nomic-embed-text", undefined]] as const) {
    seen.length = 0;
    const result = await embedTextsForAgent(setting, providerFor(model), { texts: ["plain"], ...(purpose ? { purpose } : {}) });
    assert.deepEqual(seen.map((call) => call.texts), [["plain"]], model);
    assert.equal(result.ok && result.identity, `openai-compatible|http://127.0.0.1:11434/v1|${model}`, model);
  }
  // The engine's identity names its model the same way.
  seen.length = 0;
  const engine = await embedTextsForAgent({ provider: "orvlet-engine" }, async () => ({
    identity: "orvlet-engine|nomic-embed-text-v1.5",
    embed: async (texts: readonly string[]) => {
      seen.push({ texts, signal: undefined });
      return texts.map(() => Float32Array.from([1, 0]));
    },
  }), { texts: ["x"], purpose: "document" });
  assert.deepEqual(seen.map((call) => call.texts), [["search_document: x"]]);
  assert.equal(engine.ok && engine.identity, "orvlet-engine|nomic-embed-text-v1.5|purpose-v1");
  // The bound native identity follows the model name and never hides it.
  seen.length = 0;
  const bound = await embedTextsForAgent({ provider: "orvlet-engine" }, async () => ({
    identity: "orvlet-engine|nomic-embed-text-v1.5|v1|mlx-swift-embedding-v1|abc|und|1|768|mlx|mean|l2-v1|dense",
    embed: async (texts: readonly string[]) => {
      seen.push({ texts, signal: undefined });
      return texts.map(() => Float32Array.from([1, 0]));
    },
  }), { texts: ["x"], purpose: "query" });
  assert.deepEqual(seen.map((call) => call.texts), [["search_query: x"]]);
  assert.equal(bound.ok && bound.identity, "orvlet-engine|nomic-embed-text-v1.5|v1|mlx-swift-embedding-v1|abc|und|1|768|mlx|mean|l2-v1|dense|purpose-v1");

  // The abort signal reaches the encoder.
  const controller = new AbortController();
  seen.length = 0;
  await embedTextsForAgent(setting, providerFor("all-minilm"), { texts: ["x"], signal: controller.signal });
  assert.equal(seen[0]?.signal, controller.signal);
});
