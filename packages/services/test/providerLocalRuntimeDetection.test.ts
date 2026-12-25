import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  LOCAL_RUNTIME_CANDIDATES,
  detectLocalRuntimes,
  type LocalRuntimeCandidate,
} from "../src/model-provider/providerLocalRuntimeDetection.js";
import { findLocalRuntimeApps, openLocalRuntimeApp } from "../src/model-provider/providerLocalRuntimeApps.js";

type Handler = (request: IncomingMessage) => { status: number; json: unknown };

async function withServer(handler: Handler, run: (origin: string) => Promise<void>) {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const answer = handler(request);
    response.statusCode = answer.status;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(answer.json));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const keyedLocalCandidate = (origin: string): LocalRuntimeCandidate => ({
  templateId: "rec",
  name: "rec (Recursive Flint)",
  baseUrl: `${origin}/v1`,
  apiType: "openai-chat-completions",
});


test("a 401 from a keyed local runtime means running and needing an API key", async () => {
  await withServer(
    () => ({ status: 401, json: { error: { message: "Missing API key" } } }),
    async (origin) => {
      const [runtime, ...rest] = await detectLocalRuntimes({ candidates: [keyedLocalCandidate(origin)] });
      assert.equal(rest.length, 0);
      assert.equal(runtime?.templateId, "rec");
      assert.equal(runtime?.name, "rec (Recursive Flint)");
      assert.equal(runtime?.requiresApiKey, true);
      assert.deepEqual(runtime?.modelIds, []);
    },
  );
});

test("Open runtime app is offered only when the app is installed on macOS", async () => {
  const installed = new Set(["/Users/me/Applications/oMLX.app"]);
  const isDirectory = async (path: string) => installed.has(path);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "omlx", name: "oMLX", appPath: "/Users/me/Applications/oMLX.app" },
  ]);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory: async () => false }), []);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "linux", homeDir: "/home/me", isDirectory: async () => true }), []);
});

test("LM Studio and Ollama apps are found for the Model library's Open actions", async () => {
  const installed = new Set(["/Applications/LM Studio.app", "/Applications/Ollama.app"]);
  const isDirectory = async (path: string) => installed.has(path);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "lm-studio", name: "LM Studio", appPath: "/Applications/LM Studio.app" },
    { templateId: "ollama", name: "Ollama", appPath: "/Applications/Ollama.app" },
  ]);
});

test("oMLX and Atomic Chat apps are found for Open actions", async () => {
  const installed = new Set(["/Applications/oMLX.app", "/Applications/Atomic Chat.app"]);
  const isDirectory = async (path: string) => installed.has(path);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "omlx", name: "oMLX", appPath: "/Applications/oMLX.app" },
    { templateId: "atomic-chat", name: "Atomic Chat", appPath: "/Applications/Atomic Chat.app" },
  ]);
});

test("TensorFold, Rapid-MLX Desktop and vMLX apps are found for Open actions", async () => {
  const installed = new Set(["/Applications/TensorFold.app", "/Applications/Rapid-MLX Desktop.app", "/Applications/vMLX.app"]);
  const isDirectory = async (path: string) => installed.has(path);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "tensorfold", name: "TensorFold", appPath: "/Applications/TensorFold.app" },
    { templateId: "rapid-mlx", name: "Rapid-MLX Desktop", appPath: "/Applications/Rapid-MLX Desktop.app" },
    { templateId: "vmlx", name: "vMLX", appPath: "/Applications/vMLX.app" },
  ]);
});

test("the Unsloth app is found for Open actions", async () => {
  const isDirectory = async (path: string) => path === "/Applications/Unsloth.app";
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "unsloth", name: "Unsloth", appPath: "/Applications/Unsloth.app" },
  ]);
});

test("opening a runtime app re-resolves the path and refuses a missing app", async () => {
  const opened: string[] = [];
  const openApp = async (appPath: string) => {
    opened.push(appPath);
  };
  await openLocalRuntimeApp("omlx", {
    platform: "darwin",
    homeDir: "/Users/me",
    isDirectory: async (path) => path === "/Applications/oMLX.app",
    openApp,
  });
  assert.deepEqual(opened, ["/Applications/oMLX.app"]);
  await assert.rejects(
    openLocalRuntimeApp("omlx", { platform: "darwin", homeDir: "/Users/me", isDirectory: async () => false, openApp }),
    /oMLX is not installed/,
  );
  await assert.rejects(
    openLocalRuntimeApp("llama-cpp", { platform: "darwin", homeDir: "/Users/me", isDirectory: async () => true, openApp }),
    /No app is known/,
  );
  assert.equal(opened.length, 1);
});

test("a /status answer with target_model on the shared 8000 candidate is Inco Splash", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "Qwen3.5-27B-oQ4" }] } };
      if (request.url === "/status") {
        return { status: 200, json: { status: "ready", target_model: "Qwen3.5-27B-oQ4", draft_model: "Qwen3.5-0.8B" } };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8000/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "inco-splash");
      assert.equal(runtime?.templateId, "inco-splash");
      assert.equal(runtime?.name, "Inco Splash");
      assert.deepEqual(runtime?.modelIds, ["Qwen3.5-27B-oQ4"]);
    },
  );
});

test("an owned_by tensorfold answer on the shared 8080 candidate is TensorFold", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            status: 200,
            json: {
              object: "list",
              data: [{ id: "local-model", object: "model", created: 1793127809, owned_by: "tensorfold", context_length: 8192, max_model_len: 8192 }],
            },
          }
        : { status: 404, json: { error: "not found" } },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8080/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "tensorfold");
      assert.equal(runtime?.templateId, "tensorfold");
      assert.equal(runtime?.name, "TensorFold");
      assert.deepEqual(runtime?.modelIds, ["local-model"]);
    },
  );
});

test("an owned_by rapid-mlx answer on the shared 8000 candidate is Rapid-MLX", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            status: 200,
            json: {
              object: "list",
              data: [
                {
                  id: "mlx-community/Qwen3-8B-4bit",
                  object: "model",
                  created: 1793127734,
                  owned_by: "rapid-mlx",
                  context_window: 40960,
                  capabilities: ["text", "tools"],
                },
              ],
            },
          }
        : { status: 404, json: { error: "not found" } },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8000/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "rapid-mlx");
      assert.equal(runtime?.templateId, "rapid-mlx");
      assert.equal(runtime?.name, "Rapid-MLX");
      assert.deepEqual(runtime?.modelIds, ["mlx-community/Qwen3-8B-4bit"]);
    },
  );
});

test("an Atomic Chat listing on the shared 1337 candidate uses its own template", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "atomic-model" }] } };
      if (request.url === "/muse-code/models") return { status: 200, json: { object: "list", data: [{ id: "atomic-model" }] } };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:1337/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "atomic-chat");
      assert.equal(runtime?.templateId, "atomic-chat");
      assert.equal(runtime?.name, "Atomic Chat");
      assert.deepEqual(runtime?.modelIds, ["atomic-model"]);
    },
  );
});

test("oMLX is named by its loading /health shape when its listing needs a key", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 401, json: { detail: "Invalid API key" } };
      if (request.url === "/health") {
        return {
          status: 503,
          json: {
            status: "loading",
            default_model: null,
            engine_pool: {
              model_count: 1,
              loaded_count: 0,
              final_ceiling: 120000000000,
              current_model_memory: 0,
            },
            mcp: null,
          },
        };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8000/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "omlx");
      assert.equal(runtime?.templateId, "omlx");
      assert.equal(runtime?.name, "oMLX");
      assert.equal(runtime?.requiresApiKey, true);
      assert.deepEqual(runtime?.modelIds, []);
    },
  );
});

test("Unsloth is named by its /api/health service when its listing needs a key", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 401, json: { detail: "Invalid API key" } };
      if (request.url === "/api/health") {
        return {
          status: 200,
          json: { status: "healthy", service: "Unsloth UI Backend", desktop_protocol_version: 1 },
        };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8888/v1")!;
      assert.ok(candidate, "the Unsloth candidate is missing");
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "unsloth");
      assert.equal(runtime?.templateId, "unsloth");
      assert.equal(runtime?.name, "Unsloth");
      assert.equal(runtime?.requiresApiKey, true);
      assert.deepEqual(runtime?.modelIds, []);
    },
  );
});

test("an owned_by unsloth-studio answer on its own 8888 candidate is Unsloth", async () => {
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? {
            status: 200,
            json: {
              object: "list",
              data: [
                { id: "Qwen3-8B", object: "model", created: 1793127809, owned_by: "unsloth-studio", context_length: 40960, loaded: true },
                { id: "gemma-3-4b-it", object: "model", created: 1793127809, owned_by: "unsloth-studio", loaded: false },
              ],
            },
          }
        : { status: 404, json: { error: "not found" } },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8888/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "unsloth");
      assert.equal(runtime?.templateId, "unsloth");
      assert.equal(runtime?.name, "Unsloth");
      assert.equal(runtime?.requiresApiKey, undefined);
      assert.deepEqual(runtime?.modelIds, ["Qwen3-8B", "gemma-3-4b-it"]);
    },
  );
});

test("Rapid-MLX fallback ports require identification and suppress a generic answer", async () => {
  const fallbacks = LOCAL_RUNTIME_CANDIDATES.filter(
    (candidate) => candidate.requiresIdentification && candidate.templateId === "local-openai-compatible",
  );
  assert.deepEqual(
    fallbacks.map((candidate) => candidate.baseUrl),
    Array.from({ length: 9 }, (_, index) => `http://127.0.0.1:${8001 + index}/v1`),
  );
  await withServer(
    (request) =>
      request.url === "/v1/models"
        ? { status: 200, json: { data: [{ id: "some-model" }] } }
        : { status: 404, json: { error: "not found" } },
    async (origin) => {
      const candidate = fallbacks[0]!;
      assert.deepEqual(await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] }), []);
    },
  );
});

test("Rapid-MLX is named by its /health shape on an identification-required fallback port", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "rapid-model" }] } };
      if (request.url === "/health") {
        return {
          status: 200,
          json: {
            status: "healthy",
            ready: true,
            model_loaded: true,
            model_name: "rapid-model",
            model_type: "llm",
            engine_type: "batched",
            mcp: null,
          },
        };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8003/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "rapid-mlx");
      assert.equal(runtime?.templateId, "rapid-mlx");
      assert.equal(runtime?.name, "Rapid-MLX");
      assert.equal(runtime?.requiresIdentification, undefined);
      assert.deepEqual(runtime?.modelIds, ["rapid-model"]);
    },
  );
});

test("a /status answer without target_model does not name Splash", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "some-model" }] } };
      if (request.url === "/status") return { status: 200, json: { status: "ok" } };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({
        candidates: [
          { templateId: "local-openai-compatible", name: "Local server", baseUrl: `${origin}/v1`, apiType: "openai-chat-completions" },
        ],
      });
      assert.equal(runtime?.runtime, "openai-compatible");
      assert.equal(runtime?.templateId, "local-openai-compatible");
    },
  );
});

// A real Inco Splash 1.3.2 answer (row 1592): its /status has no top-level target_model (the schema
// is `schema_version` with `instance.model`), and its /v1/models entries say `owned_by: "splash"`.
const splash132 = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/inco-splash-1.3.2-status.json", import.meta.url), "utf8"),
) as { status: Record<string, unknown>; models: Record<string, unknown> };

test("a real Splash 1.3.2 server on the shared 8000 candidate is Inco Splash", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: splash132.models };
      if (request.url === "/status") return { status: 200, json: splash132.status };
      if (request.url === "/health") return { status: 200, json: { status: "ok" } };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.baseUrl === "http://127.0.0.1:8000/v1")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(runtime?.runtime, "inco-splash");
      assert.equal(runtime?.templateId, "inco-splash");
      assert.equal(runtime?.name, "Inco Splash");
      assert.deepEqual(runtime?.modelIds, ["unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL"]);
    },
  );
});

test("Splash 1.3's /status shape alone names Splash when owned_by is missing", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL" }] } };
      if (request.url === "/status") return { status: 200, json: splash132.status };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({
        candidates: [
          { templateId: "local-openai-compatible", name: "Local server", baseUrl: `${origin}/v1`, apiType: "openai-chat-completions" },
        ],
      });
      assert.equal(runtime?.runtime, "inco-splash");
    },
  );
});

test("Magnitude and Llama default bases are probed with their templates", () => {
  assert.deepEqual(LOCAL_RUNTIME_CANDIDATES.find((candidate) => candidate.templateId === "magnitude"), {
    templateId: "magnitude",
    name: "Magnitude",
    baseUrl: "http://127.0.0.1:10100/inference/v1",
    apiType: "openai-chat-completions",
  });
  assert.deepEqual(LOCAL_RUNTIME_CANDIDATES.find((candidate) => candidate.templateId === "llama-app"), {
    templateId: "llama-app",
    name: "Llama",
    baseUrl: "http://127.0.0.1:9931/v1",
    apiType: "openai-chat-completions",
  });
});

test("a /health answer naming magnitude-acn identifies Magnitude and lists its models", async () => {
  await withServer(
    (request) => {
      if (request.url === "/inference/v1/models") return { status: 200, json: { object: "list", data: [{ id: "org/model:Q4" }] } };
      if (request.url === "/health") return { status: 200, json: { service: "magnitude-acn", version: "0.2.11" } };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "magnitude")!;
      const [runtime, ...rest] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/inference/v1` }] });
      assert.equal(rest.length, 0);
      assert.equal(runtime?.runtime, "magnitude");
      assert.equal(runtime?.templateId, "magnitude");
      assert.equal(runtime?.name, "Magnitude");
      assert.deepEqual(runtime?.modelIds, ["org/model:Q4"]);
    },
  );
});

test("a Magnitude listing without the health signature still presents the Magnitude template", async () => {
  await withServer(
    (request) =>
      request.url === "/inference/v1/models"
        ? { status: 200, json: { object: "list", data: [{ id: "org/model:Q4" }] } }
        : { status: 404, json: { error: "not found" } },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "magnitude")!;
      const [runtime] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/inference/v1` }] });
      assert.equal(runtime?.runtime, "openai-compatible");
      assert.equal(runtime?.templateId, "magnitude");
      assert.equal(runtime?.name, "Magnitude");
      assert.deepEqual(runtime?.modelIds, ["org/model:Q4"]);
    },
  );
});

test("a 401 from Magnitude's base means running and needing an API key", async () => {
  await withServer(
    () => ({ status: 401, json: { error: { message: "Missing API key" } } }),
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "magnitude")!;
      const [runtime, ...rest] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/inference/v1` }] });
      assert.equal(rest.length, 0);
      assert.equal(runtime?.templateId, "magnitude");
      assert.equal(runtime?.requiresApiKey, true);
      assert.deepEqual(runtime?.modelIds, []);
    },
  );
});

test("a llama.cpp answer on the Llama candidate is presented as Llama with llama.cpp facts", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "ggml-org/gpt-oss-20b-GGUF:MXFP4" }] } };
      if (request.url === "/props") {
        return { status: 200, json: { default_generation_settings: { n_ctx: 4096 }, chat_template: "test" } };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "llama-app")!;
      const [runtime, ...rest] = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(rest.length, 0);
      // The kind stays llama.cpp so Local-model load/delete operations keep working.
      assert.equal(runtime?.runtime, "llama.cpp");
      assert.equal(runtime?.templateId, "llama-app");
      assert.equal(runtime?.name, "Llama");
      assert.deepEqual(runtime?.modelIds, ["ggml-org/gpt-oss-20b-GGUF:MXFP4"]);
    },
  );
});

test("Magnitude and Llama apps are found for Open actions", async () => {
  const installed = new Set(["/Applications/Magnitude.app", "/Users/me/Applications/Llama.app"]);
  const isDirectory = async (path: string) => installed.has(path);
  assert.deepEqual(await findLocalRuntimeApps({ platform: "darwin", homeDir: "/Users/me", isDirectory }), [
    { templateId: "magnitude", name: "Magnitude", appPath: "/Applications/Magnitude.app" },
    { templateId: "llama-app", name: "Llama", appPath: "/Users/me/Applications/Llama.app" },
  ]);
});

test("a schema_version /status without a model name does not name Splash", async () => {
  await withServer(
    (request) => {
      if (request.url === "/v1/models") return { status: 200, json: { data: [{ id: "some-model" }] } };
      if (request.url === "/status") return { status: 200, json: { schema_version: 6, ready: true } };
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const [runtime] = await detectLocalRuntimes({
        candidates: [
          { templateId: "local-openai-compatible", name: "Local server", baseUrl: `${origin}/v1`, apiType: "openai-chat-completions" },
        ],
      });
      assert.equal(runtime?.runtime, "openai-compatible");
    },
  );
});

test("Kapitsa's identification-only candidate does not re-present a keyed oMLX server", async () => {
  await withServer(
    (request) => {
      if (request.url === "/models" || request.url === "/v1/models") return { status: 401, json: { detail: "Invalid API key" } };
      if (request.url === "/health") {
        return {
          status: 200,
          json: { status: "healthy", default_model: "m", engine_pool: { model_count: 1, loaded_count: 0, final_ceiling: 1, current_model_memory: 0 }, mcp: null },
        };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "kapitsa")!;
      const found = await detectLocalRuntimes({ candidates: [{ ...candidate, baseUrl: origin }] });
      assert.deepEqual(found, []);
    },
  );
});

test("fallback signature probes reject off-origin redirects on both 200 and 401 paths", async () => {
  const targetHits: string[] = [];
  const targetServer = createServer((req, res) => {
    targetHits.push(req.url ?? "");
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          tiers: { fim: "http://127.0.0.1:8092", fast_35b: "http://127.0.0.1:8291" },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  const targetOrigin = `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}`;

  let modelsStatus = 200;
  const redirectingServer = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(modelsStatus, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          modelsStatus === 200 ? { data: [{ id: "generic-model" }] } : { error: "unauthorized" },
        ),
      );
      return;
    }
    if (req.url === "/health") {
      res.writeHead(307, { location: `${targetOrigin}/health` });
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => redirectingServer.listen(0, "127.0.0.1", resolve));
  const sourceOrigin = `http://127.0.0.1:${(redirectingServer.address() as AddressInfo).port}`;
  try {
    const candidate = LOCAL_RUNTIME_CANDIDATES.find((entry) => entry.templateId === "wisp-gateway")!;
    // 1. Generic 200 listing -> fallback /health redirects off-origin -> must reject and not contact target.
    modelsStatus = 200;
    const detected200 = await detectLocalRuntimes({
      candidates: [{ ...candidate, baseUrl: `${sourceOrigin}/v1` }],
    });
    assert.deepEqual(detected200, []);
    assert.deepEqual(targetHits, [], "200 fallback probe must not follow off-origin redirects");

    // 2. 401 unauthorized listing -> fallback /health redirects off-origin -> must reject and not contact target.
    modelsStatus = 401;
    const detected401 = await detectLocalRuntimes({
      candidates: [{ ...candidate, baseUrl: `${sourceOrigin}/v1` }],
    });
    assert.deepEqual(detected401, []);
    assert.deepEqual(targetHits, [], "401 fallback probe must not follow off-origin redirects");
  } finally {
    await new Promise((resolve) => redirectingServer.close(resolve));
    await new Promise((resolve) => targetServer.close(resolve));
  }
});

test("fallback signature probes honor caller AbortSignal cancellation immediately", async () => {
  const controller = new AbortController();
  const seenFallbackSignals: AbortSignal[] = [];
  let fallbackStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    fallbackStarted = resolve;
  });

  const slowFallbackFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/models")) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    if (init?.signal) seenFallbackSignals.push(init.signal);
    fallbackStarted();
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
        once: true,
      });
    });
  };

  const startedAt = Date.now();
  const probePromise = detectLocalRuntimes({
    candidates: [
      {
        templateId: "wisp-gateway",
        name: "Wisp Gateway",
        baseUrl: "http://127.0.0.1:8090/v1",
        apiType: "openai-chat-completions",
        requiresIdentification: true,
      },
    ],
    fetchImpl: slowFallbackFetch,
    timeoutMs: 10_000,
    signal: controller.signal,
  });

  await startedPromise;
  controller.abort();
  const detected = await probePromise;
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(detected, []);
  assert.ok(seenFallbackSignals.length > 0, "fallback probes received an AbortSignal");
  assert.ok(seenFallbackSignals.every((signal) => signal.aborted), "all fallback probe signals were aborted");
  assert.ok(elapsedMs < 2_000, `expected immediate cancellation, took ${elapsedMs}ms`);
});
