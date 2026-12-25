import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createLocalRuntimeOperations,
  PullProgressTracker,
  readNdjson,
  type LocalModelPullState,
} from "../src/model-provider/providerLocalRuntimeOperations.js";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;

async function withServer(handler: Handler, run: (origin: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push(`${request.method} ${request.url} ${body}`);
      handler(request, body, response);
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

function json(response: ServerResponse, status: number, value: unknown) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(value));
}

function waitForPull(
  operations: ReturnType<typeof createLocalRuntimeOperations>,
  predicate: (state: LocalModelPullState) => boolean,
): { done: Promise<LocalModelPullState>; events: LocalModelPullState[] } {
  const events: LocalModelPullState[] = [];
  const done = new Promise<LocalModelPullState>((resolve) => {
    const subscription = operations.onDidChangeLocalModelPull((state) => {
      events.push(state);
      if (predicate(state)) {
        subscription.dispose();
        resolve(state);
      }
    });
  });
  return { done, events };
}

test("pull progress sums bytes across layers and recognizes success and errors", () => {
  const tracker = new PullProgressTracker();
  assert.deepEqual(tracker.apply({ status: "pulling manifest" }), { status: "Pulling manifest" });
  tracker.apply({ status: "pulling aaa", digest: "sha256:aaa", total: 100, completed: 40 });
  const both = tracker.apply({ status: "pulling bbb", digest: "sha256:bbb", total: 50, completed: 10 });
  assert.deepEqual(both, { status: "Downloading", totalBytes: 150, completedBytes: 50 });
  // Progress never goes backwards for a layer, and completed is capped at total.
  const later = tracker.apply({ status: "pulling aaa", digest: "sha256:aaa", total: 100, completed: 500 });
  assert.deepEqual(later, { status: "Downloading", totalBytes: 150, completedBytes: 110 });
  tracker.apply({ status: "verifying sha256 digest" });
  assert.equal(tracker.succeeded, false);
  assert.equal(tracker.apply({ status: "success" }).status, "Downloaded");
  assert.equal(tracker.succeeded, true);
  assert.equal(new PullProgressTracker().apply({ error: "pull model manifest: file does not exist" }).error,
    "pull model manifest: file does not exist");
});

test("NDJSON reader handles lines split across chunks and skips malformed lines", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"status":"pulling man'));
      controller.enqueue(encoder.encode('ifest"}\nnot json\n{"status":"su'));
      controller.enqueue(encoder.encode('ccess"}'));
      controller.close();
    },
  });
  const values: unknown[] = [];
  for await (const value of readNdjson(stream)) values.push(value);
  assert.deepEqual(values, [{ status: "pulling manifest" }, undefined, { status: "success" }]);
});

test("pull streams progress events and finishes with success", async () => {
  await withServer(
    (request, body, response) => {
      if (request.url !== "/api/pull") return json(response, 404, { error: "not found" });
      assert.deepEqual(JSON.parse(body), { model: "smollm2:135m", stream: true });
      response.setHeader("content-type", "application/x-ndjson");
      const lines = [
        { status: "pulling manifest" },
        { status: "pulling f1", digest: "sha256:f1", total: 1000, completed: 0 },
        { status: "pulling f1", digest: "sha256:f1", total: 1000, completed: 600 },
        { status: "pulling f1", digest: "sha256:f1", total: 1000, completed: 1000 },
        { status: "verifying sha256 digest" },
        { status: "writing manifest" },
        { status: "success" },
      ];
      for (const line of lines) response.write(`${JSON.stringify(line)}\n`);
      response.end();
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({ progressIntervalMs: 0 });
      const watch = waitForPull(operations, (state) => state.state !== "running");
      const started = await operations.pullLocalModel({ baseUrl: `${origin}/v1`, model: " smollm2:135m " });
      assert.equal(started.state, "running");
      assert.equal(started.model, "smollm2:135m");
      const finished = await watch.done;
      assert.equal(finished.state, "succeeded");
      assert.equal(finished.pullId, started.pullId);
      assert.equal(finished.totalBytes, 1000);
      assert.equal(finished.completedBytes, 1000);
      assert.ok(watch.events.some((event) => event.completedBytes === 600));
      const pulls = await operations.listLocalModelPulls();
      assert.equal(pulls.find((pull) => pull.pullId === started.pullId)?.state, "succeeded");
    },
  );
});

test("pull reports the runtime's error message", async () => {
  await withServer(
    (_request, _body, response) => {
      response.setHeader("content-type", "application/x-ndjson");
      response.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
      response.end(`${JSON.stringify({ error: "pull model manifest: file does not exist" })}\n`);
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({ progressIntervalMs: 0 });
      const watch = waitForPull(operations, (state) => state.state !== "running");
      await operations.pullLocalModel({ baseUrl: origin, model: "no-such-model" });
      const finished = await watch.done;
      assert.equal(finished.state, "failed");
      assert.equal(finished.error, "pull model manifest: file does not exist");
    },
  );
});

test("a cancelled pull stops the stream and reports cancelled", async () => {
  await withServer(
    (_request, _body, response) => {
      response.setHeader("content-type", "application/x-ndjson");
      response.write(`${JSON.stringify({ status: "pulling f1", digest: "sha256:f1", total: 1000, completed: 10 })}\n`);
      // Never ends: the client must abort.
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({ progressIntervalMs: 0 });
      const progressed = waitForPull(operations, (state) => state.completedBytes === 10);
      const finished = waitForPull(operations, (state) => state.state !== "running");
      const started = await operations.pullLocalModel({ baseUrl: origin, model: "big-model:70b" });
      await progressed.done;
      await operations.cancelLocalModelPull(started.pullId);
      assert.equal((await finished.done).state, "cancelled");
    },
  );
});

test("delete, load and unload send Ollama's native requests", async () => {
  await withServer(
    (request, body, response) => {
      const parsed = JSON.parse(body || "{}") as { model?: string };
      if (request.method === "DELETE" && request.url === "/api/delete") {
        return parsed.model === "missing:latest"
          ? json(response, 404, { error: "model 'missing:latest' not found" })
          : json(response, 200, {});
      }
      if (request.method === "POST" && request.url === "/api/generate") {
        return json(response, 200, { model: parsed.model, done: true, done_reason: "load" });
      }
      json(response, 404, { error: "not found" });
    },
    async (origin, seen) => {
      const operations = createLocalRuntimeOperations();
      const baseUrl = `${origin}/v1`;
      await operations.deleteLocalModel({ baseUrl, model: "smollm2:135m" });
      await operations.loadLocalModel({ baseUrl, model: "smollm2:135m", keepAlive: "30m" });
      await operations.loadLocalModel({ baseUrl, model: "smollm2:135m", keepAlive: "-1" });
      await operations.unloadLocalModel({ baseUrl, model: "smollm2:135m" });
      await assert.rejects(
        operations.deleteLocalModel({ baseUrl, model: "missing:latest" }),
        /no model named missing:latest/,
      );
      await assert.rejects(
        operations.loadLocalModel({ baseUrl, model: "smollm2:135m", keepAlive: "forever" }),
        /Keep-alive/,
      );
      assert.deepEqual(seen, [
        'DELETE /api/delete {"model":"smollm2:135m"}',
        'POST /api/generate {"model":"smollm2:135m","stream":false,"keep_alive":"30m"}',
        'POST /api/generate {"model":"smollm2:135m","stream":false,"keep_alive":-1}',
        'POST /api/generate {"model":"smollm2:135m","stream":false,"keep_alive":0}',
        'DELETE /api/delete {"model":"missing:latest"}',
      ]);
    },
  );
});

test("management refuses remote base URLs and invalid model names without sending anything", async () => {
  let called = false;
  const operations = createLocalRuntimeOperations({
    fetchImpl: (async () => {
      called = true;
      throw new Error("unexpected request");
    }) as typeof fetch,
  });
  await assert.rejects(
    operations.deleteLocalModel({ baseUrl: "https://api.example.com/v1", model: "llama3.2:1b" }),
    /this Mac or the local network/,
  );
  await assert.rejects(operations.unloadLocalModel({ baseUrl: "http://127.0.0.1:11434", model: "bad name" }), /model name/);
  await assert.rejects(operations.pullLocalModel({ baseUrl: "http://8.8.8.8:11434", model: "llama3.2:1b" }), /local network/);
  assert.equal(called, false);
});

test("listLocalRuntimes adds size, memory and expiry for Ollama models", async () => {
  await withServer(
    (request, _body, response) => {
      switch (request.url) {
        case "/api/version":
          return json(response, 200, { version: "0.34.2" });
        case "/api/tags":
          return json(response, 200, {
            models: [
              { name: "qwen3:8b", size: 5_200_000_000, details: { parameter_size: "8.2B", quantization_level: "Q4_K_M" } },
              { name: "smollm2:135m", size: 270_000_000, details: { parameter_size: "134.52M", quantization_level: "F16" } },
            ],
          });
        case "/api/ps":
          return json(response, 200, {
            models: [
              { name: "smollm2:135m", size: 600_000_000, size_vram: 550_000_000, context_length: 8192, expires_at: "2026-09-25T12:00:00Z" },
            ],
          });
        case "/api/show":
          return json(response, 200, { model_info: { "llama.context_length": 8192 }, capabilities: ["completion"] });
        default:
          return json(response, 404, { error: "not found" });
      }
    },
    async (origin) => {
      const operations = createLocalRuntimeOperations({
        candidates: [{ templateId: "ollama", name: "Ollama", baseUrl: `${origin}/v1`, apiType: "openai-chat-completions" }],
      });
      const [runtime] = await operations.listLocalRuntimes([`${origin}/v1/`, "https://api.example.com/v1"]);
      assert.ok(runtime);
      assert.equal(runtime.runtime, "ollama");
      assert.equal(runtime.manageable, true);
      assert.equal(runtime.version, "0.34.2");
      const smol = runtime.models.find((model) => model.modelId === "smollm2:135m");
      assert.equal(smol?.loaded, true);
      assert.equal(smol?.memoryBytes, 550_000_000);
      assert.equal(smol?.sizeBytes, 270_000_000);
      assert.equal(smol?.expiresAt, "2026-09-25T12:00:00Z");
      assert.equal(smol?.parameterSize, "134.52M");
      const qwen = runtime.models.find((model) => model.modelId === "qwen3:8b");
      assert.equal(qwen?.loaded, false);
      assert.equal(qwen?.memoryBytes, undefined);
      assert.equal(qwen?.quantization, "Q4_K_M");
    },
  );
});
