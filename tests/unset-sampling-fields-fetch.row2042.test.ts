// Row 2042: a null sampling field or an empty stop list never reaches a strict OpenAI-compatible server (rec).
import assert from "node:assert/strict";
import test from "node:test";
import { createUnsetSamplingFieldsFetch } from "../apps/orvlet-cli/packages/adapters/src/model/unset-sampling-fields-fetch.ts";

async function sent(body: unknown): Promise<Record<string, unknown>> {
  let seen = "";
  const fetcher = createUnsetSamplingFieldsFetch((async (_request, init) => {
    seen = String(init?.body);
    return new Response("{}");
  }) as typeof fetch);
  await fetcher("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  return JSON.parse(seen);
}

test("null sampling fields and an empty stop list are omitted, real values and other nulls stay", async () => {
  const out = await sent({ model: "m", temperature: null, top_p: null, stop: [], tools: [], seed: 0, top_k: null, temperature2: null, response_format: null });
  assert.deepEqual(out, { model: "m", tools: [], seed: 0, temperature2: null, response_format: null });
  assert.deepEqual(await sent({ temperature: 0.2, top_p: 0.9, stop: ["x"] }), { temperature: 0.2, top_p: 0.9, stop: ["x"] });
});

test("non-JSON and non-object bodies pass through untouched", async () => {
  let seen: unknown;
  const fetcher = createUnsetSamplingFieldsFetch((async (_r, init) => { seen = init?.body; return new Response("{}"); }) as typeof fetch);
  await fetcher("http://127.0.0.1:1/x", { method: "POST", body: "not json" });
  assert.equal(seen, "not json");
  await fetcher("http://127.0.0.1:1/x", { method: "POST", body: "[1,2]" });
  assert.equal(seen, "[1,2]");
});
