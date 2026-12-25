import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  discoverProviderModels,
  isLocalNetworkHost,
  ProviderModelDiscoveryError,
} from "../src/model-provider/providerModelDiscovery.js";

type Route = (request: IncomingMessage, body: string) => { status?: number; json: unknown } | undefined;

async function withServer(route: Route, run: (origin: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push(`${request.method} ${request.url} auth=${request.headers.authorization ?? "-"}`);
      const answer = route(request, body);
      response.statusCode = answer?.status ?? (answer ? 200 : 404);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer?.json ?? { error: "not found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Ollama: reads serving context, capabilities and loaded state from the native API", async () => {
  await withServer(
    (request, body) => {
      if (request.url === "/api/version") return { json: { version: "0.13.0" } };
      if (request.url === "/api/tags")
        return {
          json: {
            models: [{ name: "qwen3:8b" }, { name: "llama3.2:1b" }, { name: "nomic-embed-text:latest" }],
          },
        };
      if (request.url === "/api/ps")
        return { json: { models: [{ name: "qwen3:8b", context_length: 32768 }] } };
      if (request.url === "/api/show") {
        const { model } = JSON.parse(body) as { model: string };
        if (model === "qwen3:8b")
          return {
            json: {
              model_info: { "qwen3.context_length": 40960 },
              capabilities: ["completion", "tools", "thinking"],
              parameters: "temperature 0.6",
            },
          };
        if (model === "llama3.2:1b")
          return {
            json: {
              model_info: { "llama.context_length": 131072 },
              capabilities: ["completion", "tools"],
              parameters: "num_ctx 8192\nstop \"<|eot_id|>\"",
            },
          };
        return { json: { model_info: { "nomic-bert.context_length": 2048 }, capabilities: ["embedding"] } };
      }
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "ollama");
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      assert.deepEqual(byId.get("qwen3:8b"), {
        modelId: "qwen3:8b",
        contextWindow: 32768,
        maxContextWindow: 40960,
        supportsImage: false,
        supportsToolCall: true,
        supportsReasoning: true,
        loaded: true,
        kind: "chat",
      });
      assert.equal(byId.get("llama3.2:1b")?.contextWindow, 8192);
      assert.equal(byId.get("llama3.2:1b")?.maxContextWindow, 131072);
      assert.equal(byId.get("nomic-embed-text:latest")?.kind, "embedding");
      // Loaded chat models first, embeddings last.
      assert.equal(result.models[0]?.modelId, "qwen3:8b");
      assert.equal(result.models.at(-1)?.modelId, "nomic-embed-text:latest");
    },
  );
});

test("Ollama: remote provenance and loaded VRAM are reported as facts (0.40 listing shapes)", async () => {
  await withServer(
    (request, body) => {
      if (request.url === "/api/version") return { json: { version: "0.40.11" } };
      if (request.url === "/api/tags")
        return {
          json: {
            models: [
              { name: "qwen3:8b", size: 5_000_000_000 },
              { name: "cpu-only:7b", size: 4_683_087_561 },
              {
                name: "gpt-oss:120b-cloud",
                remote_model: "gpt-oss:120b",
                remote_host: "https://ollama.com",
                size: 0,
              },
            ],
          },
        };
      if (request.url === "/api/ps")
        return {
          json: {
            models: [
              { name: "qwen3:8b", context_length: 40960, size: 6_000_000_000, size_vram: 5_333_539_264 },
              // Loaded entirely in system memory (an Ollama server with no usable GPU).
              { name: "cpu-only:7b", context_length: 4096, size: 5_069_917_388, size_vram: 0 },
            ],
          },
        };
      if (request.url === "/api/show") {
        JSON.parse(body);
        return {
          json: {
            model_info: { "qwen3.context_length": 40960 },
            capabilities: ["completion", "tools"],
          },
        };
      }
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      const local = byId.get("qwen3:8b");
      assert.equal(local?.vramBytes, 5_333_539_264);
      assert.equal(local?.modelMemoryBytes, 6_000_000_000);
      assert.equal(local?.remoteModel, undefined);
      assert.equal(local?.remoteHost, undefined);
      // Loaded with no VRAM: 0, distinct from the loaded size, not an absent value.
      const cpuOnly = byId.get("cpu-only:7b");
      assert.equal(cpuOnly?.loaded, true);
      assert.equal(cpuOnly?.vramBytes, 0);
      assert.equal(cpuOnly?.modelMemoryBytes, 5_069_917_388);
      const remote = byId.get("gpt-oss:120b-cloud");
      assert.equal(remote?.remoteModel, "gpt-oss:120b");
      // The reported host is reduced to its hostname at the discovery boundary.
      assert.equal(remote?.remoteHost, "ollama.com");
      assert.equal(remote?.vramBytes, undefined);
      assert.ok(
        result.notes.some((note) => note.includes("gpt-oss:120b-cloud") && note.includes("ollama.com")),
        `expected a remote-model note, got: ${JSON.stringify(result.notes)}`,
      );
    },
  );
});

test("Ollama: an unloaded model without num_ctx carries the server default, not its trained maximum, for the fit estimate", async () => {
  const run = async (loaded: boolean) => {
    let models: Awaited<ReturnType<typeof discoverProviderModels>>["models"] = [];
    await withServer(
      (request, body) => {
        if (request.url === "/api/version") return { json: { version: "0.34.1" } };
        if (request.url === "/api/tags")
          return { json: { models: [{ name: "qwen3.6:35b", size: 20e9 }, { name: "small:1b", size: 1e9 }] } };
        if (request.url === "/api/ps")
          return { json: { models: loaded ? [{ name: "small:1b", context_length: 32768 }] : [] } };
        if (request.url === "/api/show") {
          const { model } = JSON.parse(body) as { model: string };
          return {
            json: {
              model_info:
                model === "small:1b"
                  ? { "llama.context_length": 131072 }
                  : {
                      "qwen3moe.context_length": 262144,
                      "qwen3moe.block_count": 48,
                      "qwen3moe.attention.head_count_kv": 4,
                      "qwen3moe.attention.key_length": 128,
                    },
              capabilities: ["completion"],
            },
          };
        }
        return undefined;
      },
      async (origin) => {
        models = (await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` })).models;
      },
    );
    return new Map(models.map((model) => [model.modelId, model]));
  };
  const cold = (await run(false)).get("qwen3.6:35b");
  assert.equal(cold?.contextWindow, 262144, "the configured window is unchanged");
  assert.deepEqual(cold?.defaultServingContext, { runtime: "ollama", runtimeVersion: "0.34.1" });
  // A loaded model without num_ctx, served below its trained maximum, shows the server's default.
  const warm = await run(true);
  assert.deepEqual(warm.get("qwen3.6:35b")?.defaultServingContext, {
    runtime: "ollama",
    tokens: 32768,
    runtimeVersion: "0.34.1",
  });
  assert.equal(warm.get("small:1b")?.defaultServingContext, undefined, "a loaded model is measured");
});

test("Ollama: capabilities listed by /api/tags stand in when /api/show fails", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "0.34.1" } };
      if (request.url === "/api/tags")
        return {
          json: {
            models: [
              { name: "qwen3.8:27b", capabilities: ["completion", "vision", "tools", "thinking"] },
              { name: "plain:1b", capabilities: ["completion"] },
              { name: "legacy:1b" },
            ],
          },
        };
      if (request.url === "/api/ps") return { json: { models: [] } };
      if (request.url === "/api/show") return { status: 500, json: { error: "boom" } };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      const rich = byId.get("qwen3.8:27b");
      assert.equal(rich?.supportsToolCall, true);
      assert.equal(rich?.supportsImage, true);
      assert.equal(rich?.supportsReasoning, true);
      const plain = byId.get("plain:1b");
      assert.equal(plain?.supportsToolCall, false);
      assert.equal(plain?.supportsImage, false);
      assert.equal(plain?.supportsReasoning, false);
      // Neither source reported capabilities: nothing is claimed.
      assert.equal(byId.get("legacy:1b")?.supportsToolCall, undefined);
    },
  );
});

test("LM Studio: loaded context length wins over the model maximum", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/v0/models")
        return {
          json: {
            object: "list",
            data: [
              {
                id: "qwen/qwen3-coder-30b",
                type: "llm",
                state: "loaded",
                max_context_length: 262144,
                loaded_context_length: 65536,
                capabilities: ["tool_use"],
              },
              {
                id: "qwen/qwen3-8b",
                type: "llm",
                state: "loaded",
                max_context_length: 40960,
                loaded_context_length: 32768,
                capabilities: ["tool_use", "reasoning"],
              },
              {
                id: "deepseek/deepseek-r1-0528-qwen3-8b",
                type: "llm",
                state: "not-loaded",
                max_context_length: 131072,
                capabilities: ["thinking"],
              },
              { id: "google/gemma-3-12b", type: "vlm", state: "not-loaded", max_context_length: 131072 },
              { id: "text-embedding-nomic-embed-text-v1.5", type: "embeddings", state: "not-loaded" },
            ],
          },
        };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "lm-studio");
      const coder = result.models.find((model) => model.modelId === "qwen/qwen3-coder-30b");
      assert.equal(coder?.contextWindow, 65536);
      assert.equal(coder?.maxContextWindow, 262144);
      assert.equal(coder?.supportsToolCall, true);
      // The capabilities array is read for reasoning as it is for tool_use: a listed
      // reasoning/thinking capability counts, an array without either is an explicit no,
      // and no array at all stays unknown.
      assert.equal(coder?.supportsReasoning, false);
      assert.equal(result.models.find((model) => model.modelId === "qwen/qwen3-8b")?.supportsReasoning, true);
      assert.equal(
        result.models.find((model) => model.modelId === "deepseek/deepseek-r1-0528-qwen3-8b")?.supportsReasoning,
        true,
      );
      assert.equal(result.models.find((model) => model.modelId === "google/gemma-3-12b")?.supportsReasoning, undefined);
      assert.equal(result.models.find((model) => model.modelId === "google/gemma-3-12b")?.supportsImage, true);
      assert.equal(result.models.at(-1)?.kind, "embedding");
    },
  );
});

test("llama.cpp: the serving n_ctx from /props replaces the trained context", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models")
        return {
          json: {
            object: "list",
            data: [{ id: "Llama-3.2-1B-Instruct-Q4_K_M.gguf", meta: { n_ctx_train: 131072 } }],
          },
        };
      if (request.url === "/props")
        return {
          json: {
            default_generation_settings: { n_ctx: 16384 },
            modalities: { vision: false },
            chat_template: "{{ messages }}",
          },
        };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "llama.cpp");
      assert.deepEqual(result.models, [
        {
          modelId: "Llama-3.2-1B-Instruct-Q4_K_M.gguf",
          contextWindow: 16384,
          maxContextWindow: 131072,
          supportsImage: false,
          loaded: true,
          kind: "chat",
        },
      ]);
    },
  );
});

test("llama.cpp router: cache removability is preserved per model and remains unknown when absent", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models")
        return {
          json: {
            data: [
              { id: "owner/cache-model", source: "cache", can_remove: true },
              { id: "owner/preset-model", source: "preset", can_remove: false },
              { id: "owner/models-dir-model", source: "models_dir", can_remove: false },
              { id: "owner/legacy-model", source: "future-source" },
              { id: "owner/invalid-removability", source: "cache", can_remove: "true" },
            ],
          },
        };
      if (request.url === "/props")
        return { json: { role: "router", default_generation_settings: {} } };
      return undefined;
    },
    async (origin, seen) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "llama.cpp");
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      assert.equal(byId.get("owner/cache-model")?.llamaCppSource, "cache");
      assert.equal(byId.get("owner/cache-model")?.deletable, true);
      assert.equal(byId.get("owner/preset-model")?.llamaCppSource, "preset");
      assert.equal(byId.get("owner/preset-model")?.deletable, false);
      assert.equal(byId.get("owner/models-dir-model")?.llamaCppSource, "models_dir");
      assert.equal(byId.get("owner/models-dir-model")?.deletable, false);
      assert.equal(byId.get("owner/legacy-model")?.llamaCppSource, undefined);
      assert.equal(byId.get("owner/legacy-model")?.deletable, undefined);
      assert.equal(byId.get("owner/invalid-removability")?.llamaCppSource, "cache");
      assert.equal(byId.get("owner/invalid-removability")?.deletable, undefined);
      assert.ok(seen.every((line) => line.startsWith("GET ")), "discovery does not mutate the router");
    },
  );
});

test("a keyless local endpoint sends no Authorization header; a key is sent as a bearer token", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models" ? { json: { data: [{ id: "local-model", owned_by: "vllm", max_model_len: 32768 }] } } : undefined,
    async (origin, seen) => {
      const keyless = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(keyless.runtime, "vllm");
      assert.equal(keyless.models[0]?.contextWindow, 32768);
      assert.ok(seen.filter((line) => line.startsWith("GET /v1/models")).every((line) => line.endsWith("auth=-")));
      seen.length = 0;
      await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1`, apiKey: "sk-test" });
      assert.ok(seen.some((line) => line === "GET /v1/models auth=Bearer sk-test"));
    },
  );
});

test("a keyed OpenAI-compatible endpoint fails with unauthorized until its key is provided", async () => {
  await withServer(
    (request) => {
      if (request.url !== "/v1/models") return undefined;
      if (request.headers.authorization !== "Bearer local-key") return { status: 401, json: { error: "unauthorized" } };
      return { json: { object: "list", data: [{ id: "mlx-community/Qwen3-8B-4bit", object: "model", owned_by: "custom-local" }] } };
    },
    async (origin) => {
      await assert.rejects(
        discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` }),
        (error: unknown) => error instanceof ProviderModelDiscoveryError && error.code === "unauthorized",
      );
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
        apiKey: "local-key",
      });
      assert.equal(result.runtime, "openai-compatible");
      assert.deepEqual(result.models.map((model) => model.modelId), ["mlx-community/Qwen3-8B-4bit"]);
    },
  );
});

test("oMLX is identified by owned_by, keeps exposed profiles and omits MarkItDown", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                { id: "mlx-community/Qwen3-8B-4bit", object: "model", owned_by: "omlx", max_model_len: 262144 },
                { id: "mlx-community/Qwen3-8B-4bit:coding", object: "model", owned_by: "omlx", max_model_len: 262144 },
                { id: "MarkItDown", object: "model", owned_by: "omlx" },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "omlx");
      assert.deepEqual(result.models.map((model) => model.modelId), [
        "mlx-community/Qwen3-8B-4bit",
        "mlx-community/Qwen3-8B-4bit:coding",
      ]);
      assert.equal(result.models[0]?.contextWindow, 262144);
    },
  );
});

test("Magnitude is identified by owned_by magnitude with its reported facts (0.2.11 listing shape)", async () => {
  await withServer(
    (request) =>
      request.url === "/inference/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "minicpm5-2b:gguf:q8",
                  object: "model",
                  created: 0,
                  owned_by: "magnitude",
                  name: "MiniCPM5 2B (Q8)",
                  context_length: 131072,
                  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
                  supported_parameters: ["max_tokens", "tools", "tool_choice", "structured_outputs", "response_format", "reasoning"],
                  top_provider: { context_length: 131072, max_completion_tokens: 32768 },
                },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/inference/v1`,
      });
      assert.equal(result.runtime, "magnitude");
      assert.equal(result.models.length, 1);
      const model = result.models[0]!;
      assert.equal(model.modelId, "minicpm5-2b:gguf:q8");
      assert.equal(model.displayName, "MiniCPM5 2B (Q8)");
      assert.equal(model.contextWindow, 131072);
      assert.equal(model.maxOutputTokens, 32768);
      assert.equal(model.supportsToolCall, true);
      assert.equal(model.supportsReasoning, true);
      assert.equal(model.supportsImage, false);
    },
  );
});

test("TensorFold is identified by owned_by tensorfold with its reported context (native 1.1.0 listing shape)", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "local-model",
                  object: "model",
                  created: 1793127809,
                  owned_by: "tensorfold",
                  context_length: 8192,
                  max_model_len: 8192,
                  reasoning: { default_enabled: false, supported_efforts: ["xhigh", "medium", "low", "none"] },
                },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "tensorfold");
      assert.deepEqual(result.models.map((model) => model.modelId), ["local-model"]);
      assert.equal(result.models[0]?.contextWindow, 8192);
    },
  );
});

test("Unsloth is identified by owned_by unsloth-studio with resident facts and the loaded flag (0.1.911-beta listing shape)", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "Qwen3-8B",
                  object: "model",
                  created: 1793127809,
                  owned_by: "unsloth-studio",
                  display_name: "Qwen3 8B",
                  quant: "Q4_K_M",
                  context_length: 40960,
                  max_context_length: 262144,
                  loaded: true,
                },
                {
                  id: "gemma-3-4b-it",
                  object: "model",
                  created: 1793127809,
                  owned_by: "unsloth-studio",
                  display_name: "Gemma 3 4B",
                  loaded: false,
                },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "unsloth");
      assert.deepEqual(result.models.map((model) => model.modelId), ["Qwen3-8B", "gemma-3-4b-it"]);
      assert.equal(result.models[0]?.contextWindow, 40960);
      assert.equal(result.models[0]?.displayName, "Qwen3 8B");
      assert.equal(result.models[0]?.loaded, true);
      assert.equal(result.models[1]?.loaded, false);
    },
  );
});

test("Rapid-MLX is identified by owned_by rapid-mlx with its reported facts (0.12.4 listing shape)", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "mlx-community/Qwen3-8B-4bit",
                  object: "model",
                  created: 1793127734,
                  owned_by: "rapid-mlx",
                  tool_call_parser: "hermes",
                  reasoning_parser: "qwen3",
                  context_window: 40960,
                  capabilities: ["text", "tools"],
                },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "rapid-mlx");
      assert.deepEqual(result.models.map((model) => model.modelId), ["mlx-community/Qwen3-8B-4bit"]);
      assert.equal(result.models[0]?.contextWindow, 40960);
      assert.equal(result.models[0]?.supportsToolCall, true);
    },
  );
});

test("vMLX is identified by owned_by vmlx-engine (its models-response schema)", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [{ id: "mlx-community/Llama-3.2-3B-Instruct-4bit", object: "model", created: 0, owned_by: "vmlx-engine" }],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(result.runtime, "vmlx");
      assert.deepEqual(result.models.map((model) => model.modelId), ["mlx-community/Llama-3.2-3B-Instruct-4bit"]);
    },
  );
});

test("remote OpenAI-style listings expose context, output limit, vision and tools where reported", async () => {
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requested.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
    return Response.json({
      data: [
        {
          id: "anthropic/claude-sonnet-5",
          name: "Claude Sonnet 5",
          context_length: 1000000,
          architecture: { input_modalities: ["text", "image"] },
          top_provider: { max_completion_tokens: 64000 },
          supported_parameters: ["tools", "reasoning", "max_tokens"],
        },
        { id: "some/text-only", context_length: 32768, supported_parameters: ["max_tokens"] },
      ],
    });
  };
  const result = await discoverProviderModels({
    apiType: "openai-chat-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or",
    fetchImpl,
  });
  assert.deepEqual(requested, ["https://openrouter.ai/api/v1/models Bearer sk-or"]);
  assert.equal(result.runtime, "openai-compatible");
  const sonnet = result.models.find((model) => model.modelId === "anthropic/claude-sonnet-5");
  assert.equal(sonnet?.contextWindow, 1000000);
  assert.equal(sonnet?.maxOutputTokens, 64000);
  assert.equal(sonnet?.supportsImage, true);
  assert.equal(sonnet?.supportsToolCall, true);
  assert.equal(sonnet?.supportsReasoning, true);
  const plain = result.models.find((model) => model.modelId === "some/text-only");
  assert.equal(plain?.supportsToolCall, false);
});

test("Anthropic listings use x-api-key and fall back to /v1/models for a version-less base", async () => {
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    requested.push(`${String(input)} key=${headers.get("x-api-key")} version=${headers.get("anthropic-version")} bearer=${headers.get("authorization")}`);
    if (String(input) === "https://example.test/api/models") return new Response("{}", { status: 404 });
    return Response.json({ data: [{ id: "claude-opus-5", display_name: "Claude Opus 5", type: "model" }] });
  };
  const result = await discoverProviderModels({
    apiType: "anthropic-messages",
    baseUrl: "https://example.test/api",
    apiKey: "sk-ant",
    fetchImpl,
  });
  assert.deepEqual(requested, [
    "https://example.test/api/models key=sk-ant version=2023-06-01 bearer=null",
    "https://example.test/api/v1/models key=sk-ant version=2023-06-01 bearer=null",
  ]);
  assert.equal(result.runtime, "anthropic-compatible");
  assert.deepEqual(result.models, [{ modelId: "claude-opus-5", displayName: "Claude Opus 5", kind: "chat" }]);
});

test("errors are classified with actionable messages", async () => {
  const unauthorized: typeof fetch = async () => new Response("{}", { status: 401 });
  await assert.rejects(
    discoverProviderModels({ apiType: "openai-responses", baseUrl: "https://api.example.test/v1", fetchImpl: unauthorized }),
    (error: unknown) => error instanceof ProviderModelDiscoveryError && error.code === "unauthorized",
  );
  const refused: typeof fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    discoverProviderModels({ apiType: "openai-responses", baseUrl: "https://api.example.test/v1", fetchImpl: refused }),
    (error: unknown) =>
      error instanceof ProviderModelDiscoveryError &&
      error.code === "unreachable" &&
      error.message.includes("https://api.example.test"),
  );
  await assert.rejects(
    discoverProviderModels({ apiType: "openai-responses", baseUrl: "ftp://nope" }),
    (error: unknown) => error instanceof ProviderModelDiscoveryError && error.code === "invalid-base-url",
  );
});

test("local network hosts are recognized without matching public addresses", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]", "10.0.0.5", "192.168.1.20", "172.20.1.1", "mac-studio.local", "100.101.1.2"]) {
    assert.equal(isLocalNetworkHost(host), true, host);
  }
  for (const host of ["api.openai.com", "8.8.8.8", "172.32.0.1", "192.169.0.1", "localhost.example.com"]) {
    assert.equal(isLocalNetworkHost(host), false, host);
  }
});

test("IPv4-mapped IPv6 addresses are judged by their IPv4 address, in every spelling", () => {
  const mappedLoopback = new URL("http://[::ffff:127.0.0.1]:11434/v1").hostname;
  assert.equal(mappedLoopback, "[::ffff:7f00:1]");
  for (const host of [
    mappedLoopback,
    "[::ffff:127.0.0.1]",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "[::ffff:c0a8:114]",
    new URL("http://[::ffff:10.1.2.3]/").hostname,
    "[0:0:0:0:0:0:0:1]",
    "[fd12:3456::1]",
    "[fe80::1%en0]",
  ]) {
    assert.equal(isLocalNetworkHost(host), true, host);
  }
  for (const host of [
    new URL("http://[::ffff:8.8.8.8]/").hostname,
    "[::ffff:808:808]",
    "[::]",
    "[2001:4860:4860::8888]",
    "[::ffff:127.0.0.1.5]",
    "[1::2::3]",
  ]) {
    assert.equal(isLocalNetworkHost(host), false, host);
  }
});

test("discovered facts become a manual model configuration; bare ids keep the recommended one", async () => {
  const { discoveredModelConfig } = await import("../src/model-provider/providerModelDiscoveryService.js");
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 200000,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: {
      maxOutputTokens: { max: 32000, map: "{}" },
      reasoningLevel: { values: ["default"], map: "{}" },
    },
  };
  const local = discoveredModelConfig(
    inherited,
    { modelId: "qwen3:8b", contextWindow: 16384, supportsImage: false, supportsReasoning: true, kind: "chat" },
    { localChatCompletions: true, runtime: "ollama" },
  ) as { properties: { contextWindow: number }; optionSpecs: { maxOutputTokens: { max: number }; reasoningLevel: { values: string[]; map: string } } };
  assert.equal(local.properties.contextWindow, 16384);
  // The reply limit leaves room for the prompt.
  assert.equal(local.optionSpecs.maxOutputTokens.max, 8192);
  assert.deepEqual(local.optionSpecs.reasoningLevel.values, ["disabled", "enabled"]);
  assert.match(local.optionSpecs.reasoningLevel.map, /enable_thinking/);
  assert.match(local.optionSpecs.reasoningLevel.map, /reasoning_effort/);

  // A cloud upgrade keeps the resolved map, so it attaches only when that map writes a real
  // reasoning field (the catalog catch-alls do). This replaces the old expectation that pinned
  // ["disabled", "enabled"] on an empty "{}" map — a fake control (thinking-audit F2).
  const conditionalMap = `{"reasoning_effort": reasoningLevel == "disabled" ? "none" : "high"}`;
  const cloudInherited = {
    ...inherited,
    optionSpecs: { ...inherited.optionSpecs, reasoningLevel: { values: ["default"], map: conditionalMap } },
  };
  const cloudModel = { modelId: "vendor/model", contextWindow: 1000000, maxOutputTokens: 64000, supportsReasoning: true, kind: "chat" } as const;
  const cloud = discoveredModelConfig(
    cloudInherited,
    cloudModel,
    { localChatCompletions: false, runtime: "openai-compatible", apiType: "openai-chat-completions" },
  ) as { optionSpecs: { maxOutputTokens: { max: number }; reasoningLevel: { values: string[]; map: string } } };
  assert.equal(cloud.optionSpecs.maxOutputTokens.max, 64000);
  assert.deepEqual(cloud.optionSpecs.reasoningLevel.values, ["disabled", "enabled"]);
  assert.equal(cloud.optionSpecs.reasoningLevel.map, conditionalMap);

  // Bedrock Converse drops standard reasoning fields, so discovery never attaches levels there.
  const bedrock = discoveredModelConfig(
    cloudInherited,
    cloudModel,
    { localChatCompletions: false, runtime: "openai-compatible", apiType: "bedrock-converse" },
  ) as { optionSpecs: { reasoningLevel: { values: string[]; map: string } } };
  assert.deepEqual(bedrock.optionSpecs.reasoningLevel.values, ["default"]);

  // An empty resolved map would make the extra levels send nothing, on any API format.
  const emptyMap = discoveredModelConfig(
    inherited,
    cloudModel,
    { localChatCompletions: false, runtime: "openai-compatible", apiType: "openai-chat-completions" },
  ) as { optionSpecs: { reasoningLevel: { values: string[]; map: string } } };
  assert.deepEqual(emptyMap.optionSpecs.reasoningLevel.values, ["default"]);
  assert.equal(emptyMap.optionSpecs.reasoningLevel.map, "{}");

  assert.equal(
    discoveredModelConfig(inherited, { modelId: "gpt-x", kind: "chat" }, { localChatCompletions: false, runtime: "openai-compatible" }),
    undefined,
  );
});

test("discovery never attaches reasoning levels on bedrock-converse or over an empty map", async () => {
  const { discoveredReasoningSpec } = await import("../src/model-provider/providerModelDiscoveryReasoning.js");
  const discovered = { supportsReasoning: true } as const;
  const writable = { values: ["default"], map: `{"reasoning_effort": reasoningLevel}` };
  assert.deepEqual(discoveredReasoningSpec(writable, discovered, false, "openai-chat-completions")?.values, ["disabled", "enabled"]);
  assert.equal(discoveredReasoningSpec(writable, discovered, false, "bedrock-converse"), undefined);
  assert.equal(discoveredReasoningSpec(writable, discovered, true, "bedrock-converse"), undefined);
  // A non-local upgrade keeps the resolved map; an empty one would offer levels that send nothing.
  assert.equal(discoveredReasoningSpec({ values: ["default"], map: "{}" }, discovered, false, "anthropic-messages"), undefined);
  // Local models get a real map instead, so an empty resolved map does not block them.
  assert.match(discoveredReasoningSpec({ values: ["default"], map: "{}" }, discovered, true, "openai-chat-completions")?.map ?? "", /enable_thinking/);
});

test("Ollama: model memory comes from /api/ps when loaded, else the size on disk, and is stored", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "0.13.0" } };
      if (request.url === "/api/tags")
        return {
          json: {
            models: [
              { name: "qwen3:8b", size: 5_200_000_000 },
              { name: "llama3.2:1b", size: 1_300_000_000 },
            ],
          },
        };
      if (request.url === "/api/ps")
        return { json: { models: [{ name: "qwen3:8b", size: 6_100_000_000, context_length: 8192 }] } };
      if (request.url === "/api/show") return { json: { capabilities: ["completion"] } };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      assert.equal(byId.get("qwen3:8b")?.modelMemoryBytes, 6_100_000_000);
      assert.equal(byId.get("llama3.2:1b")?.modelMemoryBytes, 1_300_000_000);
    },
  );
  const { discoveredModelConfig } = await import("../src/model-provider/providerModelDiscoveryService.js");
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 8192,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: { maxOutputTokens: { max: 4096, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
  };
  const config = discoveredModelConfig(
    inherited,
    { modelId: "llama3.2:1b", modelMemoryBytes: 1_300_000_000, kind: "chat" },
    { localChatCompletions: true, runtime: "ollama" },
  ) as { properties: { memoryBytes?: number } };
  assert.equal(config.properties.memoryBytes, 1_300_000_000);
});

test("a model entry's own supports_tools decides its tool calling, false included", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models")
        return {
          json: {
            object: "list",
            data: [
              // The Orvlet Engine: a template without tools (Gemma 3) and one with tools (Qwen3).
              { id: "gemma-3-1b", owned_by: "orvlet-engine", capabilities: ["chat"], supports_tools: false },
              { id: "qwen3-0.6b", owned_by: "orvlet-engine", capabilities: ["chat"], supports_tools: true },
              // The explicit flag wins over supported_parameters.
              { id: "explicit", supports_tools: false, supported_parameters: ["tools"] },
              { id: "unreported", capabilities: ["chat"] },
            ],
          },
        };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      const tools = Object.fromEntries(result.models.map((model) => [model.modelId, model.supportsToolCall]));
      assert.deepEqual(tools, { "gemma-3-1b": false, "qwen3-0.6b": true, explicit: false, unreported: undefined });
    },
  );
});

test("array-form capabilities name reasoning in a standard listing, as the Orvlet Engine sends them", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models")
        return {
          json: {
            object: "list",
            data: [
              // The Orvlet Engine's own /v1/models shape for a reasoning-tagged model.
              {
                id: "qwen3-8b",
                owned_by: "orvlet-engine",
                capabilities: ["chat", "reasoning", "3d_generation"],
                supports_tools: true,
              },
              { id: "gemma-3-1b", owned_by: "orvlet-engine", capabilities: ["chat", "3d_generation"], supports_tools: false },
              // Ollama's spelling of the same fact.
              { id: "ollama-spelled", capabilities: ["completion", "thinking"] },
              // The record form keeps working and keeps its explicit false.
              { id: "record-yes", capabilities: { reasoning: true } },
              { id: "record-no", capabilities: { reasoning: false } },
              // supported_parameters stays the first signal read.
              { id: "params-first", supported_parameters: ["max_tokens"], capabilities: ["reasoning"] },
            ],
          },
        };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      const reasoning = Object.fromEntries(result.models.map((model) => [model.modelId, model.supportsReasoning]));
      assert.deepEqual(reasoning, {
        "qwen3-8b": true,
        // An array without either spelling claims nothing, as for vision and tools.
        "gemma-3-1b": undefined,
        "ollama-spelled": true,
        "record-yes": true,
        "record-no": false,
        "params-first": false,
      });
    },
  );
});

test("Inco Splash (owned_by splash, as Splash 1.3.2 lists): its chat models can reason", async () => {
  const recorded = JSON.parse(
    readFileSync(new URL("../../../tests/fixtures/inco-splash-1.3.2-status.json", import.meta.url), "utf8"),
  ) as { models: unknown };
  await withServer(
    (request) => (request.url === "/v1/models" ? { json: recorded.models } : undefined),
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "inco-splash");
      assert.deepEqual(result.models.map((model) => [model.modelId, model.supportsReasoning, model.contextWindow]), [
        ["unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL", true, 262144],
      ]);
    },
  );
  // Another runtime's listing without reasoning facts stays unknown.
  await withServer(
    (request) => (request.url === "/v1/models" ? { json: { data: [{ id: "local-model", owned_by: "vllm" }] } } : undefined),
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.models[0]?.supportsReasoning, undefined);
    },
  );
});

test("a discovered Flint model gets the coding-agent tool set and compact prompt as its defaults", async () => {
  const { discoveredModelConfig } = await import("../src/model-provider/providerModelDiscoveryService.js");
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 200000,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: { maxOutputTokens: { max: 32000, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
  };
  const context = { localChatCompletions: true, runtime: "orvlet-engine" } as const;
  // Even a bare id (nothing else reported) gets the defaults for Flint.
  const flint = discoveredModelConfig(inherited, { modelId: "library/owner-models/RecursiveSI--flint-int4", kind: "chat" }, context) as { properties: { toolProfile?: string; promptProfile?: string } };
  assert.equal(flint.properties.toolProfile, "coding-agent");
  assert.equal(flint.properties.promptProfile, "compact");
  const other = discoveredModelConfig(inherited, { modelId: "qwen3:8b", contextWindow: 16384, kind: "chat" }, context) as { properties: { toolProfile?: string; promptProfile?: string } };
  assert.equal(other.properties.toolProfile, undefined);
  assert.equal(other.properties.promptProfile, undefined);
  // Row 1983: a small local model starts with the bash-only tool set; larger, remote and already-profiled ones do not.
  const small = discoveredModelConfig(inherited, { modelId: "tiny:1b", contextWindow: 4096, kind: "chat" }, context) as { properties: { toolProfile?: string } };
  assert.equal(small.properties.toolProfile, "bash-only");
  const remote = discoveredModelConfig(inherited, { modelId: "tiny:1b", contextWindow: 4096, kind: "chat" }, { ...context, localChatCompletions: false }) as { properties: { toolProfile?: string } };
  assert.equal(remote.properties.toolProfile, undefined);
  const kept = discoveredModelConfig(
    { ...inherited, properties: { ...inherited.properties, toolProfile: "all" } } as never,
    { modelId: "tiny:1b", contextWindow: 4096, kind: "chat" },
    context,
  ) as { properties: { toolProfile?: string } };
  assert.equal(kept.properties.toolProfile, "all");
});

test("Unsloth Studio proxying llama-server /props is not relabelled llama.cpp and does not mark every entry loaded (row 2335, live Studio)", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models")
        return {
          json: {
            object: "list",
            data: [
              { id: "Qwen3-8B-Q8_0", object: "model", owned_by: "unsloth-studio", context_length: 8192, loaded: true, status: { value: "loaded" } },
              { id: "other/cached-model", object: "model", owned_by: "unsloth-studio", loaded: false, status: { value: "unloaded" } },
            ],
          },
        };
      if (request.url === "/props") return { json: { default_generation_settings: { n_ctx: 8192 }, chat_template: "{{ x }}", jinja: true } };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "unsloth");
      const byId = new Map(result.models.map((model) => [model.modelId, model]));
      assert.equal(byId.get("Qwen3-8B-Q8_0")?.loaded, true);
      assert.notEqual(byId.get("other/cached-model")?.loaded, true);
    },
  );
});

test("ASTRA-15: unrelated listings with explicit non-Kapitsa owned_by or single active/downloaded boolean are not classified as Kapitsa", async () => {
  // Explicit non-Kapitsa owned_by + downloaded: false (and even active/context_fit) stays generic.
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "custom-model",
                  object: "model",
                  owned_by: "different-runtime",
                  downloaded: false,
                  active: false,
                  context_fit: 32768,
                },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "openai-compatible");
      assert.equal(result.models[0]?.supportsToolCall, undefined);
      assert.equal(result.models[0]?.supportsToolImageUrl, undefined);
    },
  );

  // Single generic active: false or downloaded: false without owned_by is not Kapitsa.
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                { id: "model-a", active: false },
                { id: "model-b", downloaded: false },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "openai-compatible");
      assert.equal(result.models[0]?.supportsToolCall, undefined);
      assert.equal(result.models[0]?.supportsToolImageUrl, undefined);
    },
  );

  // Explicit owned_by: "kapitsa" or local /health + /cluster signature IS classified as Kapitsa.
  await withServer(
    (request) => {
      if (request.url === "/v1/models") {
        return { json: { data: [{ id: "kapitsa-model", active: false, downloaded: true }] } };
      }
      if (request.url === "/health") return { json: { status: "ok" } };
      if (request.url === "/cluster") {
        return { json: { proto: 1, chip: "Apple M4 Max", budget_gb: 64, tok_s: 200 } };
      }
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "kapitsa");
      assert.equal(result.models[0]?.supportsToolCall, true);
      assert.equal(result.models[0]?.supportsToolImageUrl, true);
    },
  );
});

test("row 2150: Kapitsa 0.2.40, which also answers Ollama's /api/version and /api/tags, stays classified as kapitsa", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "0.2.40" } };
      if (request.url === "/api/tags") return { json: { models: [{ name: "Qwen--Qwen3.5-0.8B", model: "Qwen--Qwen3.5-0.8B", size: 0 }] } };
      if (request.url === "/v1/models") {
        return { json: { object: "list", data: [{ id: "Qwen--Qwen3.5-0.8B", owned_by: "nace", active: true, downloaded: true, context_length: 262144, context_fit: 262144 }] } };
      }
      if (request.url === "/health") return { json: { status: "ok" } };
      if (request.url === "/cluster") return { json: { proto: 1, chip: "Apple M5 Max", budget_gb: 122.8, tok_s: 0, version: "0.2.40" } };
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "anthropic-messages", baseUrl: origin });
      assert.equal(result.runtime, "kapitsa");
      assert.equal(result.models[0]?.modelId, "Qwen--Qwen3.5-0.8B");
    },
  );
});

test("ASTRA-16: Wisp Gateway tier: fim aliases without -fim suffix and wisp-fim models are classified as kind: completion without tool/reasoning flags", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            json: {
              object: "list",
              data: [
                {
                  id: "completion-alias",
                  object: "model",
                  owned_by: "wisp-local",
                  tier: "fim",
                  supports_tools: true,
                  capabilities: ["reasoning"],
                },
                { id: "wisp-local-fast", object: "model", owned_by: "wisp-local", tier: "fast" },
              ],
            },
          }
        : undefined,
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(result.runtime, "wisp-gateway");
      const alias = result.models.find((m) => m.modelId === "completion-alias");
      const fast = result.models.find((m) => m.modelId === "wisp-local-fast");
      assert.equal(alias?.kind, "completion");
      assert.equal(alias?.tier, "fim");
      assert.equal(alias?.supportsToolCall, undefined);
      assert.equal(alias?.supportsReasoning, undefined);
      assert.equal(fast?.kind, "chat");
      assert.equal(fast?.supportsToolCall, true);
      assert.equal(fast?.supportsReasoning, true);
      // Chat models sort ahead of completion models.
      assert.equal(result.models[0]?.modelId, "wisp-local-fast");
      assert.equal(result.models[1]?.modelId, "completion-alias");
    },
  );

  // Adding a completion-only model succeeds for editor completions without adopting it as chat default.
  const { createProviderModelDiscoveryOperations } = await import(
    "../src/model-provider/providerModelDiscoveryService.js"
  );
  const added: Array<{ modelId: string; adopt?: boolean }> = [];
  const facade = {
    getView: () => ({
      providers: [
        {
          providerId: "wisp-fim",
          effectiveConfig: {
            api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8092/v1" },
          },
          models: [],
        },
      ],
    }),
    resolveModelConfig: () => ({
      inheritedConfig: {
        enabled: true,
        properties: {
          contextWindow: 32_768,
          inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: false,
          requiresMfjsToolSchema: false,
        },
        optionSpecs: { maxOutputTokens: { max: 4096, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
      },
    }),
    addPersonalModel: async (
      _providerId: unknown,
      modelId: string,
      _config: unknown,
      _useRecommended: unknown,
      options?: { adoptAsDefaultWhenUnset?: boolean },
    ) => {
      added.push({ modelId, adopt: options?.adoptAsDefaultWhenUnset });
      return facade.getView();
    },
  };
  const operations = createProviderModelDiscoveryOperations(facade as never, async () => {});
  await operations.addDiscoveredModels("wisp-fim" as never, "wisp-fim", [
    { modelId: "Wisp-2.1-1.5B-Pro-MLX", kind: "completion" },
    { modelId: "text-embedding-3-small", kind: "embedding" },
  ]);
  assert.deepEqual(added, [{ modelId: "Wisp-2.1-1.5B-Pro-MLX", adopt: false }]);
});
