import assert from "node:assert/strict";
import test from "node:test";
import { readParallelSlots } from "../src/model-provider/providerLocalRuntimeDetails.js";

test("Ollama concurrency settings stay unknown when its API exposes no effective configuration", async () => {
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      input instanceof URL ? input : typeof input === "string" ? new URL(input) : new URL(input.url);
    requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return url.pathname === "/api/version"
      ? new Response(JSON.stringify({ version: "0.34.0" }), { headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };

  const reading = await readParallelSlots(fetchImpl, "http://127.0.0.1:11434/v1");

  assert.equal(reading.slots, undefined);
  for (const setting of ["OLLAMA_NUM_PARALLEL", "OLLAMA_MAX_LOADED_MODELS", "OLLAMA_MAX_QUEUE"]) {
    assert.ok(reading.message.includes(setting), `message names ${setting}`);
  }
  assert.doesNotMatch(reading.message, /unless you changed it|default is/iu);
  assert.deepEqual(requests, ["GET /props", "GET /api/v1/models", "GET /api/version"]);
});

test("the Host names Ollama as the server but does not point to a desktop-only Settings action", async () => {
  // The Host also answers remote workspaces and platforms without Main's Ollama server, so the
  // Start with limits hint belongs to the desktop field (specs/ollama-server-limits-row-626.md).
  const fetchImpl: typeof fetch = async (input) => {
    const url = input instanceof URL ? input : typeof input === "string" ? new URL(input) : new URL(input.url);
    return url.pathname === "/api/version"
      ? new Response(JSON.stringify({ version: "0.35.0" }), { headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };
  const reading = await readParallelSlots(fetchImpl, "http://127.0.0.1:11434/v1");
  assert.equal(reading.runtime, "ollama");
  assert.equal(reading.slots, undefined);
  assert.doesNotMatch(reading.message, /Start with limits|Settings/u);

  const notOllama = await readParallelSlots(async () => new Response("{}", { status: 404 }), "http://127.0.0.1:11434/v1");
  assert.equal(notOllama.runtime, undefined);
});
