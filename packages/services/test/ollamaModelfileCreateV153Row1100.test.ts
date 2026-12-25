import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createProviderSettingsService } from "../src/model-provider/providerFacadeServices.js";
import {
  createLocalRuntimeOperations,
  type LocalRuntimeOperations,
} from "../src/model-provider/providerLocalRuntimeOperations.js";

interface RouteAnswer {
  readonly status?: number;
  readonly json: unknown;
}

type Route = (request: IncomingMessage, body: string) => RouteAnswer | undefined;

async function withServer(route: Route, run: (origin: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      seen.push(`${request.method} ${request.url}${body ? ` ${body}` : ""}`);
      const answer = route(request, body) ?? { status: 404, json: { error: "not found" } };
      response.statusCode = answer.status ?? 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const input = (baseUrl: string, outputModel = "qwen3:8b-helper") => ({
  baseUrl,
  model: "qwen3:8b",
  runtime: "ollama" as const,
  outputModel,
  definition: {
    model: "qwen3:8b",
    systemPrompt: "Keep answers concise.",
    stopSequences: ["USER:", "<|end|>"],
    temperature: 0.4,
    topP: 0.9,
    topK: 40,
    minP: 0.05,
    repetitionPenalty: 1.1,
    seed: 42,
    contextTokens: 8192,
    maxTokens: 512,
  },
});

test("custom Modelfile definition maps to one Ollama create call after checking unique name", async () => {
  await withServer((request) => {
    if (request.method === "GET" && request.url === "/api/tags") return { json: { models: [{ name: "qwen3:8b" }] } };
    if (request.method === "POST" && request.url === "/api/create") return { json: { status: "success" } };
    return undefined;
  }, async (origin, seen) => {
    const result = await createLocalRuntimeOperations({ candidates: [] }).createLocalModelFromModelfile(input(origin));
    assert.deepEqual(result, { model: "qwen3:8b-helper" });
    assert.deepEqual(seen, [
      "GET /api/tags",
      `POST /api/create {"model":"qwen3:8b-helper","from":"qwen3:8b","system":"Keep answers concise.","parameters":{"temperature":0.4,"top_p":0.9,"top_k":40,"min_p":0.05,"repeat_penalty":1.1,"seed":42,"num_ctx":8192,"num_predict":512,"stop":["USER:","<|end|>"]},"stream":false}`,
    ]);
  });
});

test("custom model creation refuses an existing Ollama tag without replacing it", async () => {
  await withServer((request) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      return { json: { models: [{ name: "qwen3:8b" }, { name: "qwen3:8b-helper" }] } };
    }
    if (request.method === "POST" && request.url === "/api/create") return { json: { status: "success" } };
    return undefined;
  }, async (origin, seen) => {
    await assert.rejects(
      createLocalRuntimeOperations({ candidates: [] }).createLocalModelFromModelfile(input(origin)),
      /already has a model named qwen3:8b-helper/u,
    );
    assert.deepEqual(seen, ["GET /api/tags"]);
  });
});

test("custom model creation surfaces Ollama's create error instead of reporting success", async () => {
  await withServer((request) => {
    if (request.method === "GET" && request.url === "/api/tags") return { json: { models: [{ name: "qwen3:8b" }] } };
    if (request.method === "POST" && request.url === "/api/create") {
      return { json: { status: "error", error: "insufficient disk space" } };
    }
    return undefined;
  }, async (origin, seen) => {
    await assert.rejects(
      createLocalRuntimeOperations({ candidates: [] }).createLocalModelFromModelfile(input(origin)),
      /Ollama could not create qwen3:8b-helper: insufficient disk space/u,
    );
    assert.deepEqual(seen.map((request) => request.split(" ").slice(0, 2).join(" ")), [
      "GET /api/tags",
      "POST /api/create",
    ]);
  });
});

test("custom model creation fails closed when tags cannot be read and rejects non-Ollama runtimes", async () => {
  await withServer(() => undefined, async (origin, seen) => {
    await assert.rejects(
      createLocalRuntimeOperations({ candidates: [] }).createLocalModelFromModelfile(input(origin)),
      /model list/u,
    );
    await assert.rejects(
      createLocalRuntimeOperations({ candidates: [] }).createLocalModelFromModelfile({
        ...input(origin),
        runtime: "mlx-serve",
      }),
      /cannot create a custom model from a Modelfile on this runtime/u,
    );
    assert.deepEqual(seen, ["GET /api/tags"]);
  });
});

test("provider settings exposes the new action through the existing local-runtime service", async () => {
  const calls: unknown[] = [];
  const localRuntimes = {
    createLocalModelFromModelfile: async (value: unknown) => { calls.push(value); return { model: "qwen3:8b-helper" }; },
    onDidChangeLocalModelPull: () => ({ dispose() {} }),
  } as unknown as LocalRuntimeOperations;
  const service = createProviderSettingsService(
    {} as never,
    undefined,
    undefined,
    undefined,
    localRuntimes,
  );
  const request = input("http://127.0.0.1:11434");
  assert.deepEqual(await service.createLocalModelFromModelfile(request), { model: "qwen3:8b-helper" });
  assert.deepEqual(calls, [request]);
});

test("provider settings rejects model creation when Host local-runtime management is unavailable", async () => {
  const service = createProviderSettingsService({} as never);
  await assert.rejects(
    service.createLocalModelFromModelfile(input("http://127.0.0.1:11434")),
    /Local model management is not available in this environment/u,
  );
});
