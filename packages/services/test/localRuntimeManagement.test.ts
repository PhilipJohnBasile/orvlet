// Local models management beyond Ollama, runtime identification by response, and the facts behind
// the "Fits this Mac" badge (specs/provider-neutral-models.md, "Local models page"). Every runtime
// here is a fake HTTP server on 127.0.0.1; nothing reaches a real runtime.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { detectLocalRuntimes, type LocalRuntimeCandidate } from "../src/model-provider/providerLocalRuntimeDetection.js";
import {
  contextCopyName,
  createLocalRuntimeOperations,
  type LocalModelPullState,
} from "../src/model-provider/providerLocalRuntimeOperations.js";
import { discoverProviderModels } from "../src/model-provider/providerModelDiscovery.js";
import { SERVER_CLI_MANAGEMENT_NOTE } from "../src/model-provider/providerLocalRuntimeDetails.js";

type Route = (request: IncomingMessage, body: string) => { status?: number; json?: unknown } | undefined;

async function withServer(route: Route, run: (origin: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push(`${request.method} ${request.url}${body ? ` ${body}` : ""}`);
      const answer = route(request, body) ?? { status: 404, json: { error: "not found" } };
      response.statusCode = answer.status ?? 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer.json ?? {}));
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

const candidate = (origin: string, templateId = "local-openai-compatible", name = "Local server"): LocalRuntimeCandidate => ({
  templateId,
  name,
  baseUrl: `${origin}/v1`,
  apiType: "openai-chat-completions",
});

function waitFor(states: LocalModelPullState[], done: (state: LocalModelPullState) => boolean): Promise<LocalModelPullState> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = states.find(done);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > 10_000) {
        clearInterval(timer);
        reject(new Error(`no matching state in ${JSON.stringify(states)}`));
      }
    }, 20);
  });
}

function waitForStateCount(states: LocalModelPullState[], count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (states.length >= count) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 10_000) {
        clearInterval(timer);
        reject(new Error(`expected ${count} states, received ${JSON.stringify(states)}`));
      }
    }, 20);
  });
}

function waitForRequestCount(seen: string[], request: string, count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (seen.filter((line) => line === request).length >= count) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 10_000) {
        clearInterval(timer);
        reject(new Error(`expected ${count} ${request} requests, received ${JSON.stringify(seen)}`));
      }
    }, 20);
  });
}

/* ---------------------------------------------------------------- identification */

test("MTPLX on port 8000 is identified by its capabilities endpoint, not the port", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { json: { data: [{ id: "qwen", object: "model" }] } };
      if (request.url === "/v1/mtplx/app/capabilities") return { json: { features: { ram_session_cache_controls: true } } };
      return undefined;
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({ candidates: [candidate(origin)] });
      assert.equal(runtime?.runtime, "mtplx");
      assert.equal(runtime?.name, "MTPLX");
      assert.equal(runtime?.templateId, "mtplx");
    },
  );
});

test("Atomic Chat and Osaurus on port 1337 are told apart by their answers", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { json: { object: "list", data: [{ id: "gemma", owned_by: "llama.cpp" }] } };
      if (request.url === "/muse-code/models") return { json: { object: "list", data: [] } };
      return undefined;
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({ candidates: [candidate(origin, "osaurus", "Osaurus or Atomic Chat")] });
      assert.equal(runtime?.runtime, "atomic-chat");
      assert.equal(runtime?.name, "Atomic Chat");
    },
  );
  await withServer(
    (request) => (request.url === "/v1/models" ? { json: { data: [{ id: "foundation", owned_by: "osaurus" }] } } : undefined),
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({ candidates: [candidate(origin, "osaurus", "Osaurus or Atomic Chat")] });
      assert.equal(runtime?.runtime, "osaurus");
      assert.equal(runtime?.name, "Osaurus");
    },
  );
  await withServer(
    (request) => (request.url === "/v1/models" ? { json: { data: [{ id: "m" }] } } : undefined),
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({ candidates: [candidate(origin, "osaurus", "Osaurus or Atomic Chat")] });
      assert.equal(runtime?.runtime, "openai-compatible");
      assert.equal(runtime?.name, "Osaurus or Atomic Chat");
    },
  );
});

test("mlx-serve answers Ollama's API but is identified by owned_by", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "1.2.0" } };
      if (request.url === "/api/tags") return { json: { models: [{ name: "gemma4", size: 3_000_000_000 }] } };
      if (request.url === "/api/ps") return { json: { models: [] } };
      if (request.url === "/v1/models") return { json: { data: [{ id: "gemma4", owned_by: "mlx-serve" }] } };
      return undefined;
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({ candidates: [candidate(origin, "mlx-serve", "mlx-serve")] });
      assert.equal(runtime?.runtime, "mlx-serve");
      const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "mlx-serve", "mlx-serve")] });
      const [status] = await operations.listLocalRuntimes();
      assert.deepEqual(
        { pull: status?.management?.pull, load: status?.management?.load, delete: status?.management?.delete },
        { pull: true, load: false, delete: false },
      );
    },
  );
});

test("vMLX 1.6.82 answers Ollama's /api/version too and stays vMLX, not Ollama", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "0.12.6" } };
      if (request.url === "/api/tags") return { json: { models: [{ name: "model-a", size: 300_000_000 }] } };
      if (request.url === "/api/ps") return { json: { models: [{ name: "model-a", size: 335_000_000 }] } };
      if (request.url === "/api/show") return { json: { capabilities: ["completion"] } };
      if (request.url === "/v1/models")
        return { json: { object: "list", data: [{ id: "model-a", object: "model", owned_by: "vmlx-engine" }] } };
      return undefined;
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({
        candidates: [candidate(origin, "local-openai-compatible", "vLLM, oMLX, MTPLX, Rapid-MLX, vMLX or Inco Splash")],
      });
      assert.equal(runtime?.runtime, "vmlx");
      assert.equal(runtime?.templateId, "vmlx");
      assert.equal(runtime?.name, "vMLX");
      // Fetch models must name vMLX rather than claiming the Ollama-shaped answer.
      const listing = await discoverProviderModels({
        apiType: "openai-chat-completions",
        baseUrl: `${origin}/v1`,
      });
      assert.equal(listing.runtime, "vmlx");
      assert.deepEqual(
        listing.models.map((model) => [model.modelId, model.defaultServingContext]),
        [["model-a", undefined]],
      );
    },
  );
});

test("mlx-serve: list with name:tag from /api/tags, and pull a name:tag through Ollama's /api/pull", async () => {
  await withServer(
    (request, body) => {
      if (request.url === "/api/version") return { json: { version: "26.9.6" } };
      if (request.url === "/api/tags") return { json: { models: [{ name: "gemma4:e4b", size: 3_000_000_000 }] } };
      if (request.url === "/api/ps") return { json: { models: [{ name: "gemma4:e4b", size: 3_000_000_000 }] } };
      if (request.url === "/v1/models") return { json: { data: [{ id: "gemma4:e4b", owned_by: "mlx-serve" }] } };
      if (request.url === "/api/pull" && request.method === "POST") {
        assert.deepEqual(JSON.parse(body), { model: "qwen3:4b", stream: true });
        return { json: { status: "success" } };
      }
      return undefined;
    },
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "mlx-serve", "mlx-serve")] });
      const [status] = await operations.listLocalRuntimes();
      assert.equal(status?.runtime, "mlx-serve");
      assert.equal(status?.version, "26.9.6");
      assert.deepEqual(status?.models.map((model) => [model.modelId, model.loaded]), [["gemma4:e4b", true]]);
      const states: LocalModelPullState[] = [];
      operations.onDidChangeLocalModelPull((state) => states.push(state));
      await operations.pullLocalModel({ baseUrl: `${origin}/v1`, model: "qwen3:4b", runtime: "mlx-serve" });
      const finished = await waitFor(states, (state) => state.state !== "running");
      assert.equal(finished.state, "succeeded");
      assert.ok(seen.some((line) => line.startsWith("POST /api/pull")));
    },
  );
});

test("a vLLM-lineage or unidentified server names its own CLI for pull, remove and alias", async () => {
  await withServer(
    (request) => (request.url === "/v1/models" ? { json: { data: [{ id: "mlx-community/Qwen3-8B-4bit", owned_by: "vllm" }] } } : undefined),
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "local-openai-compatible", "vLLM, oMLX, MTPLX or Rapid-MLX")] });
      const [status] = await operations.listLocalRuntimes();
      assert.equal(status?.runtime, "vllm");
      assert.deepEqual(status?.models.map((model) => model.modelId), ["mlx-community/Qwen3-8B-4bit"]);
      assert.equal(status?.manageable, false);
      assert.ok(status?.notes.includes(SERVER_CLI_MANAGEMENT_NOTE));
      assert.match(SERVER_CLI_MANAGEMENT_NOTE, /rapid-mlx ps, ls, pull, rm and alias/u);
      assert.ok(seen.every((line) => line.startsWith("GET ")), "listing sends GET requests only");
    },
  );
});

/* ---------------------------------------------------------------- fit facts */

test("Ollama discovery reports size and a KV cache estimate from model_info", async () => {
  await withServer(
    (request) => {
      if (request.url === "/api/version") return { json: { version: "0.34.0" } };
      if (request.url === "/api/tags") return { json: { models: [{ name: "qwen3:8b", size: 5_200_000_000 }] } };
      if (request.url === "/api/ps") return { json: { models: [] } };
      if (request.url === "/api/show") {
        return {
          json: {
            capabilities: ["completion", "tools"],
            parameters: "num_ctx 32768",
            model_info: {
              "general.architecture": "qwen3",
              "qwen3.block_count": 36,
              "qwen3.attention.head_count": 32,
              "qwen3.attention.head_count_kv": 8,
              "qwen3.attention.key_length": 128,
              "qwen3.attention.value_length": 128,
              "qwen3.context_length": 40960,
            },
          },
        };
      }
      return undefined;
    },
    async (origin) => {
      const result = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      const [model] = result.models;
      assert.equal(result.runtime, "ollama");
      assert.equal(model?.sizeBytes, 5_200_000_000);
      // 36 layers × 8 KV heads × (128 + 128) × 2 bytes
      assert.equal(model?.kvCacheBytesPerToken, 36 * 8 * 256 * 2);
      assert.equal(model?.contextWindow, 32768);
    },
  );
});

/* ---------------------------------------------------------------- LM Studio */

function lmStudioRoute(loaded: boolean): Route {
  return (request, body) => {
    if (request.url === "/api/v0/models") {
      return { json: { data: [{ id: "qwen3-8b", type: "llm", state: loaded ? "loaded" : "not-loaded", max_context_length: 32768 }] } };
    }
    if (request.url === "/api/v1/models") {
      return {
        json: {
          models: [
            {
              type: "llm",
              key: "qwen/qwen3-8b",
              size_bytes: 4_600_000_000,
              params_string: "8B",
              quantization: { name: "Q4_K_M", bits_per_weight: 4 },
              loaded_instances: loaded ? [{ id: "qwen/qwen3-8b", config: { context_length: 8192, parallel: 4 } }] : [],
            },
          ],
        },
      };
    }
    if (request.url === "/api/v1/models/load") return { json: { type: "llm", instance_id: JSON.parse(body).model, status: "loaded" } };
    if (request.url === "/api/v1/models/unload") return { json: { instance_id: JSON.parse(body).instance_id } };
    if (request.url === "/api/v1/models/download") return { json: { job_id: "job_1", status: "downloading", total_size_bytes: 1000 } };
    if (request.url === "/api/v1/models/download/status/job_1") {
      return { json: { job_id: "job_1", status: "completed", total_size_bytes: 1000, downloaded_bytes: 1000 } };
    }
    return undefined;
  };
}

test("LM Studio lists sizes and parallel slots and loads, unloads and downloads through REST v1", async () => {
  await withServer(lmStudioRoute(true), async (origin, seen) => {
    const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "lm-studio", "LM Studio")] });
    const [status] = await operations.listLocalRuntimes();
    assert.equal(status?.runtime, "lm-studio");
    assert.equal(status?.parallelSlots, 4);
    assert.equal(status?.management?.load, true);
    assert.equal(status?.management?.delete, false);
    assert.equal(status?.management?.cancelPull, false);
    assert.equal(status?.models[0]?.sizeBytes, 4_600_000_000);
    assert.equal(status?.models[0]?.quantization, "Q4_K_M");

    const target = { baseUrl: `${origin}/v1`, model: "qwen3-8b", runtime: "lm-studio" as const };
    await operations.unloadLocalModel(target);
    await operations.loadLocalModel(target);
    assert.ok(seen.includes(`POST /api/v1/models/unload {"instance_id":"qwen/qwen3-8b"}`), seen.join("\n"));
    assert.ok(seen.includes(`POST /api/v1/models/load {"model":"qwen/qwen3-8b"}`), seen.join("\n"));
    await assert.rejects(operations.deleteLocalModel(target), /cannot delete models/);

    const states: LocalModelPullState[] = [];
    const subscription = operations.onDidChangeLocalModelPull((state) => states.push(state));
    const started = await operations.pullLocalModel({ ...target, model: "qwen/qwen3-4b" });
    assert.equal(started.cancellable, false);
    const finished = await waitFor(states, (state) => state.state !== "running");
    assert.equal(finished.state, "succeeded");
    subscription.dispose();
  });
});

test("an LM Studio without the v1 API is read-only", async () => {
  await withServer(
    (request) => (request.url === "/api/v0/models" ? { json: { data: [{ id: "m", type: "llm", state: "loaded" }] } } : undefined),
    async (origin) => {
      const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "lm-studio", "LM Studio")] });
      const [status] = await operations.listLocalRuntimes();
      assert.equal(status?.manageable, false);
      assert.ok(status?.notes.some((note) => /read-only/.test(note)));
    },
  );
});

/* ---------------------------------------------------------------- llama.cpp router */

test("a llama.cpp router loads, unloads, downloads with progress, cancels and deletes", async () => {
  let downloading = true;
  let polls = 0;
  await withServer(
    (request) => {
      if (request.url === "/v1/models" || request.url === "/models") {
        polls += request.url === "/models" ? 1 : 0;
        const status = downloading
          ? { value: "downloading", progress: { "https://x/model.gguf": { done: 50, total: 100 } } }
          : { value: "unloaded", args: ["llama-server", "--ctx-size", "8192"] };
        return {
          json: {
            data: [
              { id: "ggml-org/a-GGUF:Q4_K_M", status: { value: "loaded", args: ["llama-server", "-c", "4096"] } },
              { id: "ggml-org/b-GGUF:Q4_K_M", status },
            ],
          },
        };
      }
      if (request.url === "/props") return { json: { role: "router", default_generation_settings: { n_ctx: 0 } } };
      if (request.url?.startsWith("/models")) return { json: { success: true } };
      return undefined;
    },
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations({
        candidates: [candidate(origin, "llama-cpp", "llama.cpp or MLX LM server")],
      });
      const [status] = await operations.listLocalRuntimes();
      assert.equal(status?.runtime, "llama.cpp");
      assert.equal(status?.management?.load, true);
      assert.equal(status?.management?.delete, true);
      const target = { baseUrl: `${origin}/v1`, model: "ggml-org/a-GGUF:Q4_K_M", runtime: "llama.cpp" as const };
      await operations.unloadLocalModel(target);
      await operations.loadLocalModel(target);
      await operations.deleteLocalModel(target);
      assert.ok(seen.includes(`POST /models/unload {"model":"ggml-org/a-GGUF:Q4_K_M"}`));
      assert.ok(seen.includes(`POST /models/load {"model":"ggml-org/a-GGUF:Q4_K_M"}`));
      assert.ok(seen.some((line) => line.startsWith("DELETE /models?model=ggml-org%2Fa-GGUF%3AQ4_K_M")));

      const states: LocalModelPullState[] = [];
      const subscription = operations.onDidChangeLocalModelPull((state) => states.push(state));
      const pull = await operations.pullLocalModel({ ...target, model: "ggml-org/b-GGUF:Q4_K_M" });
      const progress = await waitFor(states, (state) => state.completedBytes === 50);
      assert.equal(progress.totalBytes, 100);
      await operations.cancelLocalModelPull(pull.pullId);
      const cancelled = await waitFor(states, (state) => state.state === "cancelled");
      assert.equal(cancelled.model, "ggml-org/b-GGUF:Q4_K_M");
      assert.ok(seen.includes(`POST /models/unload {"model":"ggml-org/b-GGUF:Q4_K_M"}`), "cancel unloads the download");
      assert.ok(polls >= 1);
      downloading = false;
      subscription.dispose();
    },
  );
});

test("a llama.cpp router pull remains active through loading and downloading states", async () => {
  const model = "ggml-org/new-GGUF:Q4_K_M";
  let statusValue: "unknown" | "loading" | "downloading" | "unloaded" = "unknown";
  await withServer(
    (request, body) => {
      if (request.method === "POST" && request.url === "/models") {
        assert.deepEqual(JSON.parse(body), { model });
        return { json: { success: true } };
      }
      if (request.method === "GET" && request.url === "/models") {
        return {
          json: {
            data: [
              {
                id: model,
                status: {
                  value: statusValue,
                  ...(statusValue === "downloading"
                    ? { progress: { "https://x/model.gguf": { done: 50, total: 100 } } }
                    : {}),
                },
              },
            ],
          },
        };
      }
      return undefined;
    },
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations({ candidates: [] });
      const states: LocalModelPullState[] = [];
      const subscription = operations.onDidChangeLocalModelPull((state) => states.push(state));
      try {
        const pull = await operations.pullLocalModel({ baseUrl: `${origin}/v1`, model, runtime: "llama.cpp" });
        assert.equal(pull.state, "running");
        await waitForRequestCount(seen, "GET /models", 1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(states.at(-1)?.state, "running", "an unrecognized router state cannot mean success");

        statusValue = "loading";
        await waitForStateCount(states, 3);
        assert.equal(states.at(-1)?.state, "running", "loading is not a completed download");

        statusValue = "downloading";
        await waitForStateCount(states, 4);
        assert.deepEqual(
          { state: states.at(-1)?.state, completedBytes: states.at(-1)?.completedBytes, totalBytes: states.at(-1)?.totalBytes },
          { state: "running", completedBytes: 50, totalBytes: 100 },
        );

        statusValue = "unloaded";
        const finished = await waitFor(states, (state) => state.state !== "running");
        assert.equal(finished.state, "succeeded");
        assert.ok(seen.includes(`POST /models {"model":"${model}"}`));
        assert.ok(seen.filter((line) => line === "GET /models").length >= 4);
      } finally {
        subscription.dispose();
      }
    },
  );
});

test("a failed llama.cpp router download does not become a success", async () => {
  const model = "ggml-org/failed-GGUF:Q4_K_M";
  await withServer(
    (request, body) => {
      if (request.method === "POST" && request.url === "/models") {
        assert.deepEqual(JSON.parse(body), { model });
        return { json: { success: true } };
      }
      if (request.method === "GET" && request.url === "/models") {
        return { json: { data: [{ id: model, status: { value: "unloaded", failed: true } }] } };
      }
      return undefined;
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({ candidates: [] });
      const states: LocalModelPullState[] = [];
      const subscription = operations.onDidChangeLocalModelPull((state) => states.push(state));
      try {
        await operations.pullLocalModel({ baseUrl: `${origin}/v1`, model, runtime: "llama.cpp" });
        const failed = await waitFor(states, (state) => state.state !== "running");
        assert.equal(failed.state, "failed");
        assert.match(failed.error ?? "", /llama\.cpp reported that the download failed/u);
      } finally {
        subscription.dispose();
      }
    },
  );
});

test("a single-model llama-server reports its slots and offers no management", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { json: { data: [{ id: "/models/q.gguf" }] } };
      if (request.url === "/props") {
        return { json: { total_slots: 4, chat_template: "x", default_generation_settings: { n_ctx: 8192 } } };
      }
      return undefined;
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({ candidates: [candidate(origin, "llama-cpp", "llama.cpp")] });
      const [status] = await operations.listLocalRuntimes();
      assert.equal(status?.parallelSlots, 4);
      assert.equal(status?.manageable, false);
      const reading = await operations.readProviderParallelSlots(`${origin}/v1`);
      assert.equal(reading.slots, 4);
    },
  );
});

/* ---------------------------------------------------------------- Ollama additions */

test("an Ollama copy with a larger context uses /api/create and never changes the original", async () => {
  await withServer(
    (request) => (request.url === "/api/create" ? { json: { status: "success" } } : undefined),
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations({ candidates: [] });
      const created = await operations.createLocalModelContextCopy({
        baseUrl: `${origin}/v1`,
        model: "qwen3:8b",
        contextTokens: 65_536,
      });
      assert.equal(created.model, "qwen3:8b-ctx64k");
      assert.deepEqual(seen, [
        `POST /api/create {"model":"qwen3:8b-ctx64k","from":"qwen3:8b","parameters":{"num_ctx":65536},"stream":false}`,
      ]);
      await assert.rejects(
        operations.createLocalModelContextCopy({ baseUrl: `${origin}/v1`, model: "m", contextTokens: 64, runtime: "ollama" }),
        /between 2K and 1M/,
      );
    },
  );
  assert.equal(contextCopyName("llama3.2", 32_768), "llama3.2:latest-ctx32k");
  assert.equal(contextCopyName("hf.co/owner/repo:Q4_K_M", 131_072), "hf.co/owner/repo:Q4_K_M-ctx128k");
});

test("Ollama's parallel setting is reported as unknown, with the reason", async () => {
  await withServer(
    (request) => (request.url === "/api/version" ? { json: { version: "0.34.0" } } : undefined),
    async (origin) => {
      const reading = await createLocalRuntimeOperations({ candidates: [] }).readProviderParallelSlots(`${origin}/v1`);
      assert.equal(reading.slots, undefined);
      assert.match(reading.message, /OLLAMA_NUM_PARALLEL/);
    },
  );
});

test("a cloud base URL is never asked for its slots and memory comes from this Mac", async () => {
  const operations = createLocalRuntimeOperations({
    candidates: [],
    fetchImpl: () => Promise.reject(new Error("no network expected")),
  });
  const reading = await operations.readProviderParallelSlots("https://api.example.com/v1");
  assert.equal(reading.slots, undefined);
  const memory = await operations.getLocalMachineMemory();
  assert.ok(memory.totalBytes > 0);
});
