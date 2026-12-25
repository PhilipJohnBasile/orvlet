// Ledger row 2042: a local rec server (Recursive Flint) on 127.0.0.1:11500 is detected without its
// token, and used only with the key the user supplies (specs/flint-model-library.md, "rec server").
// The server below speaks rec's documented HTTP behaviour: every route answers 401 without the bearer
// token, and /v1/models lists the model "flint" with it.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  LOCAL_RUNTIME_CANDIDATES,
  detectLocalRuntimes,
  type LocalRuntimeCandidate,
} from "../src/model-provider/providerLocalRuntimeDetection.js";
import { discoverProviderModels } from "../src/model-provider/providerModelDiscovery.js";

const TOKEN = "rec-test-token-0123456789abcdef";

async function withRec(run: (origin: string, seen: Array<{ url: string; authorization: string | undefined }>) => Promise<void>) {
  const seen: Array<{ url: string; authorization: string | undefined }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "Invalid or missing bearer token" }));
      return;
    }
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ object: "list", data: [{ id: "flint", object: "model", owned_by: "recursive" }] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("rec's default port 11500 is a detection candidate with its own template", () => {
  assert.deepEqual(LOCAL_RUNTIME_CANDIDATES.find((candidate) => candidate.templateId === "rec"), {
    templateId: "rec",
    name: "rec (Recursive Flint)",
    baseUrl: "http://127.0.0.1:11500/v1",
    apiType: "openai-chat-completions",
  });
});

test("detection reports rec as running and needing a key, and sends no credential", async () => {
  await withRec(async (origin, seen) => {
    const candidate: LocalRuntimeCandidate = {
      templateId: "rec",
      name: "rec (Recursive Flint)",
      baseUrl: `${origin}/v1`,
      apiType: "openai-chat-completions",
    };
    const runtimes = await detectLocalRuntimes({ candidates: [candidate] });
    assert.equal(runtimes.length, 1);
    assert.equal(runtimes[0]?.templateId, "rec");
    assert.equal(runtimes[0]?.requiresApiKey, true);
    assert.deepEqual(runtimes[0]?.modelIds, []);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((request) => request.authorization === undefined), "the keyless probe never carries a token");
  });
});

test("with the user's key the model list names flint, and a wrong key fails without echoing it", async () => {
  await withRec(async (origin) => {
    const listed = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1`, apiKey: TOKEN });
    assert.deepEqual(listed.models.map((model) => model.modelId), ["flint"]);
    const wrong = "not-the-token-9876543210";
    await assert.rejects(
      () => discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1`, apiKey: wrong }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes(wrong) && !error.message.includes(TOKEN), "the error never repeats a token");
        return true;
      },
    );
  });
});
