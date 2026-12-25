import assert from "node:assert/strict";
import test from "node:test";
import { loadLmStudioModel } from "../src/model-provider/providerLocalRuntimeLmStudio.js";

const MODELS = {
  models: [
    {
      type: "llm",
      key: "qwen/qwen3-8b",
      loaded_instances: [],
    },
  ],
};

function fakeFetch(seen: Array<{ url: string; body?: unknown }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ url, ...(body !== undefined ? { body } : {}) });
    return new Response(JSON.stringify(url.endsWith("/api/v1/models") ? MODELS : { status: "loaded" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

test("LM Studio REST context load sends only its documented context parameter", async () => {
  const seen: Array<{ url: string; body?: unknown }> = [];
  await loadLmStudioModel(
    fakeFetch(seen),
    new URL("http://studio.example:1234/"),
    "qwen3-8b",
    { contextLength: 8192 },
  );

  assert.deepEqual(seen.map(({ url, body }) => [new URL(url).pathname, body]), [
    ["/api/v1/models", undefined],
    ["/api/v1/models/load", { model: "qwen/qwen3-8b", context_length: 8192, echo_load_config: true }],
  ]);
});

test("CLI-only LM Studio settings are rejected by the Host REST service before network access", async () => {
  const seen: Array<{ url: string; body?: unknown }> = [];
  await assert.rejects(
    loadLmStudioModel(fakeFetch(seen), new URL("http://127.0.0.1:1234/"), "qwen3-8b", {
      contextLength: 8192,
      gpu: 0.5,
      parallel: 2,
      ttlSeconds: 600,
    }),
    /Main-owned LM Studio CLI/u,
  );
  assert.deepEqual(seen, []);
});

test("LM Studio REST load rejects malformed values before a request", async () => {
  const seen: Array<{ url: string; body?: unknown }> = [];
  for (const options of [
    { contextLength: 0 },
    { gpu: 1.1 },
    { parallel: 0 },
    { ttlSeconds: 0 },
    { unknown: true },
  ] as const) {
    await assert.rejects(loadLmStudioModel(fakeFetch(seen), new URL("http://127.0.0.1:1234/"), "qwen3-8b", options));
  }
  assert.deepEqual(seen, []);
});
