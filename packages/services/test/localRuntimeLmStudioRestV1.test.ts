// LM Studio REST v1 load, unload and download (specs/provider-neutral-models.md, "Local models
// page"). Run: pnpm exec tsx --test packages/services/test/localRuntimeLmStudioRestV1.test.ts
//
// A stateful scripted LM Studio on 127.0.0.1 answers with the shapes LM Studio documents for
// `GET /api/v1/models`, `POST /api/v1/models/load`, `POST /api/v1/models/unload`,
// `POST /api/v1/models/download` and `GET /api/v1/models/download/status/:job_id`
// (lmstudio.ai/docs/developer/rest), plus the `/api/v0/models` listing Orvlet identifies it by.
// Loading and unloading change what the listings report, and a download job moves through
// downloading, paused and completed before the model appears. Nothing reaches a real runtime.
//
// Opt-in live check against a real LM Studio (skipped unless set; nothing else uses these):
//   ORVLET_LIVE_LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1 \
//   ORVLET_LIVE_LMSTUDIO_MODEL=<a downloaded model key> \
//   [ORVLET_LIVE_LMSTUDIO_DOWNLOAD=<a catalog id or Hugging Face link to download>] \
//   pnpm exec tsx --test packages/services/test/localRuntimeLmStudioRestV1.test.ts
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createLocalRuntimeOperations,
  type LocalModelPullState,
} from "../src/model-provider/providerLocalRuntimeOperations.js";

interface ScriptedModel {
  key: string;
  type: "llm" | "embedding";
  displayName: string;
  sizeBytes: number;
  paramsString: string | null;
  quantization: string;
  maxContext: number;
}

interface Instance {
  id: string;
  contextLength: number;
  parallel: number;
}

interface Job {
  id: string;
  model: ScriptedModel;
  /** Status answers in order; the last one repeats. */
  script: Array<{ status: "downloading" | "paused" | "completed" | "failed"; downloaded: number }>;
  polls: number;
}

const CATALOG: Record<string, ScriptedModel> = {
  "qwen/qwen3-4b": {
    key: "qwen/qwen3-4b",
    type: "llm",
    displayName: "Qwen3 4B",
    sizeBytes: 2_500_000_000,
    paramsString: "4B",
    quantization: "Q4_K_M",
    maxContext: 32768,
  },
  "broken/model": {
    key: "broken/model",
    type: "llm",
    displayName: "Broken",
    sizeBytes: 1_000,
    paramsString: "1B",
    quantization: "Q4_K_M",
    maxContext: 4096,
  },
};

function scriptedLmStudio() {
  const downloaded = new Map<string, ScriptedModel>([
    [
      "qwen/qwen3-8b",
      { key: "qwen/qwen3-8b", type: "llm", displayName: "Qwen3 8B", sizeBytes: 4_600_000_000, paramsString: "8B", quantization: "Q4_K_M", maxContext: 40960 },
    ],
    [
      "text-embedding-nomic-embed-text-v1.5",
      {
        key: "text-embedding-nomic-embed-text-v1.5",
        type: "embedding",
        displayName: "Nomic Embed Text v1.5",
        sizeBytes: 274_290_560,
        paramsString: null,
        quantization: "F16",
        maxContext: 2048,
      },
    ],
  ]);
  const instances = new Map<string, Instance[]>();
  const jobs = new Map<string, Job>();
  const seen: string[] = [];
  let jobCounter = 0;

  const error = (status: number, message: string) => ({ status, json: { error: { message, type: "invalid_request_error" } } });

  const v1Entry = (model: ScriptedModel) => ({
    type: model.type,
    publisher: model.key.includes("/") ? model.key.split("/")[0] : "local",
    key: model.key,
    display_name: model.displayName,
    quantization: { name: model.quantization, bits_per_weight: model.quantization === "F16" ? 16 : 4 },
    size_bytes: model.sizeBytes,
    params_string: model.paramsString,
    loaded_instances: (instances.get(model.key) ?? []).map((instance) => ({
      id: instance.id,
      config: { context_length: instance.contextLength, eval_batch_size: 512, parallel: instance.parallel, flash_attention: true, offload_kv_cache_to_gpu: true },
    })),
    max_context_length: model.maxContext,
    format: "gguf",
  });

  const route = (method: string, url: string, body: string): { status: number; json: unknown } => {
    if (method === "GET" && url === "/v1/models") {
      return { status: 200, json: { object: "list", data: [...downloaded.values()].map((model) => ({ id: model.key, object: "model", owned_by: "organization_owner" })) } };
    }
    if (method === "GET" && url === "/api/v0/models") {
      return {
        status: 200,
        json: {
          object: "list",
          data: [...downloaded.values()].map((model) => {
            const loaded = instances.get(model.key)?.[0];
            return {
              id: model.key,
              object: "model",
              type: model.type === "embedding" ? "embeddings" : "llm",
              state: loaded ? "loaded" : "not-loaded",
              max_context_length: model.maxContext,
              ...(loaded ? { loaded_context_length: loaded.contextLength } : {}),
            };
          }),
        },
      };
    }
    if (method === "GET" && url === "/api/v1/models") return { status: 200, json: { models: [...downloaded.values()].map(v1Entry) } };
    if (method === "POST" && url === "/api/v1/models/load") {
      const request = JSON.parse(body) as { model?: string; context_length?: number; echo_load_config?: boolean };
      const model = request.model ? downloaded.get(request.model) : undefined;
      if (!model) return error(404, `Model not found: ${request.model ?? ""}`);
      const list = instances.get(model.key) ?? [];
      const id = list.length === 0 ? model.key : `${model.key}:${list.length + 1}`;
      const contextLength = request.context_length ?? 4096;
      list.push({ id, contextLength, parallel: 4 });
      instances.set(model.key, list);
      return {
        status: 200,
        json: {
          type: model.type,
          instance_id: id,
          load_time_seconds: 1.25,
          status: "loaded",
          ...(request.echo_load_config ? { load_config: { context_length: contextLength, eval_batch_size: 512, flash_attention: true } } : {}),
        },
      };
    }
    if (method === "POST" && url === "/api/v1/models/unload") {
      const request = JSON.parse(body) as { instance_id?: string };
      for (const [key, list] of instances) {
        const index = list.findIndex((instance) => instance.id === request.instance_id);
        if (index < 0) continue;
        list.splice(index, 1);
        if (list.length === 0) instances.delete(key);
        return { status: 200, json: { instance_id: request.instance_id } };
      }
      return error(404, `No loaded instance with id ${request.instance_id ?? ""}`);
    }
    if (method === "POST" && url === "/api/v1/models/download") {
      const request = JSON.parse(body) as { model?: string };
      if (request.model && downloaded.has(request.model)) return { status: 200, json: { status: "already_downloaded" } };
      const model = request.model ? CATALOG[request.model] : undefined;
      if (!model) return error(400, `Could not resolve model: ${request.model ?? ""}`);
      jobCounter += 1;
      const id = `job_${jobCounter.toString(16).padStart(10, "0")}`;
      const half = Math.floor(model.sizeBytes / 2);
      jobs.set(id, {
        id,
        model,
        polls: 0,
        script:
          model.key === "broken/model"
            ? [{ status: "downloading", downloaded: half }, { status: "failed", downloaded: half }]
            : [
                { status: "downloading", downloaded: Math.floor(model.sizeBytes / 4) },
                { status: "paused", downloaded: Math.floor(model.sizeBytes / 4) },
                { status: "downloading", downloaded: half },
                { status: "completed", downloaded: model.sizeBytes },
              ],
      });
      return { status: 200, json: { job_id: id, status: "downloading", total_size_bytes: model.sizeBytes, started_at: "2026-10-06T12:00:00.000Z" } };
    }
    const statusMatch = /^\/api\/v1\/models\/download\/status\/([^/]+)$/.exec(url);
    if (method === "GET" && statusMatch) {
      const job = jobs.get(decodeURIComponent(statusMatch[1]!));
      if (!job) return error(404, "Unknown job");
      const step = job.script[Math.min(job.polls, job.script.length - 1)]!;
      job.polls += 1;
      if (step.status === "completed") downloaded.set(job.model.key, job.model);
      return {
        status: 200,
        json: {
          job_id: job.id,
          status: step.status,
          total_size_bytes: job.model.sizeBytes,
          downloaded_bytes: step.downloaded,
          started_at: "2026-10-06T12:00:00.000Z",
          ...(step.status === "downloading" ? { bytes_per_second: 50_000_000, estimated_completion: "2026-10-06T12:01:00.000Z" } : {}),
          ...(step.status === "completed" ? { completed_at: "2026-10-06T12:01:00.000Z" } : {}),
        },
      };
    }
    return { status: 404, json: { error: { message: `Unexpected endpoint or method. (${method} ${url})` } } };
  };

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const method = request.method ?? "GET";
      const url = request.url ?? "/";
      seen.push(`${method} ${url}${body ? ` ${body}` : ""}`);
      const answer = route(method, url, body);
      response.statusCode = answer.status;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify(answer.json));
    });
  });
  return { server, seen, instances, downloaded };
}

async function withScriptedLmStudio(run: (context: { baseUrl: string } & ReturnType<typeof scriptedLmStudio>) => Promise<void>) {
  const scripted = scriptedLmStudio();
  await new Promise<void>((resolve) => scripted.server.listen(0, "127.0.0.1", resolve));
  const { port } = scripted.server.address() as AddressInfo;
  try {
    await run({ baseUrl: `http://127.0.0.1:${port}/v1`, ...scripted });
  } finally {
    scripted.server.closeAllConnections();
    await new Promise((resolve) => scripted.server.close(resolve));
  }
}

function operationsFor(baseUrl: string) {
  return createLocalRuntimeOperations({
    candidates: [{ templateId: "lm-studio", name: "LM Studio", baseUrl, apiType: "openai-chat-completions" }],
  });
}

function waitForFinal(states: LocalModelPullState[], timeoutMs = 20_000): Promise<LocalModelPullState> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const final = states.find((state) => state.state !== "running");
      if (final) {
        clearInterval(timer);
        resolve(final);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`no final state in ${JSON.stringify(states)}`));
      }
    }, 25);
  });
}

test("LM Studio REST v1: load and unload change what LM Studio reports, and the page sees it", async () => {
  await withScriptedLmStudio(async ({ baseUrl, seen, instances }) => {
    const operations = operationsFor(baseUrl);
    const [before] = await operations.listLocalRuntimes();
    assert.equal(before?.runtime, "lm-studio");
    assert.equal(before?.manageable, true);
    assert.deepEqual(
      { pull: before?.management?.pull, load: before?.management?.load, unload: before?.management?.unload, cancelPull: before?.management?.cancelPull, delete: before?.management?.delete },
      { pull: true, load: true, unload: true, cancelPull: false, delete: false },
    );
    const qwen = before?.models.find((model) => model.modelId === "qwen/qwen3-8b");
    assert.equal(qwen?.loaded, false);
    assert.equal(qwen?.sizeBytes, 4_600_000_000);
    assert.equal(qwen?.parameterSize, "8B");
    assert.equal(qwen?.quantization, "Q4_K_M");
    const embedding = before?.models.find((model) => model.modelId === "text-embedding-nomic-embed-text-v1.5");
    assert.equal(embedding?.kind, "embedding");
    assert.equal(embedding?.parameterSize, undefined, "params_string null is not shown");
    assert.equal(before?.parallelSlots, undefined, "nothing loaded, no parallel reading");

    const target = { baseUrl, model: "qwen/qwen3-8b", runtime: "lm-studio" as const };
    await operations.loadLocalModel({ ...target, lmStudioLoadOptions: { contextLength: 16384 } });
    assert.ok(seen.includes(`POST /api/v1/models/load {"model":"qwen/qwen3-8b","context_length":16384,"echo_load_config":true}`), seen.join("\n"));
    assert.equal(instances.get("qwen/qwen3-8b")?.[0]?.contextLength, 16384);

    const [loaded] = await operations.listLocalRuntimes();
    const loadedQwen = loaded?.models.find((model) => model.modelId === "qwen/qwen3-8b");
    assert.equal(loadedQwen?.loaded, true);
    assert.equal(loadedQwen?.contextWindow, 16384);
    assert.equal(loaded?.parallelSlots, 4);

    // A second load makes a second instance; unload removes every instance of the model.
    await operations.loadLocalModel(target);
    assert.deepEqual(instances.get("qwen/qwen3-8b")?.map((instance) => instance.id), ["qwen/qwen3-8b", "qwen/qwen3-8b:2"]);
    await operations.unloadLocalModel(target);
    assert.ok(seen.includes(`POST /api/v1/models/unload {"instance_id":"qwen/qwen3-8b"}`));
    assert.ok(seen.includes(`POST /api/v1/models/unload {"instance_id":"qwen/qwen3-8b:2"}`));
    assert.equal(instances.has("qwen/qwen3-8b"), false);
    const [after] = await operations.listLocalRuntimes();
    assert.equal(after?.models.find((model) => model.modelId === "qwen/qwen3-8b")?.loaded, false);
  });
});

test("LM Studio REST v1: errors are shown with LM Studio's message and nothing is retried", async () => {
  await withScriptedLmStudio(async ({ baseUrl, seen }) => {
    const operations = operationsFor(baseUrl);
    await assert.rejects(
      operations.loadLocalModel({ baseUrl, model: "missing/model", runtime: "lm-studio" }),
      /Could not load missing\/model: HTTP 404 \(Model not found: missing\/model\)\./,
    );
    assert.equal(seen.filter((line) => line.startsWith("POST /api/v1/models/load")).length, 1, "one attempt");
    await assert.rejects(
      operations.loadLocalModel({ baseUrl, model: "qwen/qwen3-8b", runtime: "lm-studio", lmStudioLoadOptions: { parallel: 2 } }),
      /Main-owned LM Studio CLI/,
    );
    assert.equal(seen.filter((line) => line.startsWith("POST /api/v1/models/load")).length, 1, "CLI-only options never reach the REST API");
  });
});

test("LM Studio REST v1: a download is followed through downloading, paused and completed", async () => {
  await withScriptedLmStudio(async ({ baseUrl, seen }) => {
    const operations = operationsFor(baseUrl);
    const states: LocalModelPullState[] = [];
    const subscription = operations.onDidChangeLocalModelPull((state) => states.push({ ...state }));
    try {
      const started = await operations.pullLocalModel({ baseUrl, model: "qwen/qwen3-4b", runtime: "lm-studio" });
      assert.equal(started.cancellable, false, "LM Studio's API cannot cancel a download");
      await operations.cancelLocalModelPull(started.pullId);
      const final = await waitForFinal(states);
      assert.equal(final.state, "succeeded");
      assert.equal(final.status, "Downloaded");
      assert.equal(final.completedBytes, 2_500_000_000);
      assert.equal(final.totalBytes, 2_500_000_000);
      assert.ok(states.some((state) => state.status === "Paused in LM Studio"), JSON.stringify(states.map((state) => state.status)));
      assert.ok(states.some((state) => state.state === "running" && state.completedBytes === 1_250_000_000));
      assert.equal(seen.filter((line) => line.startsWith("POST /api/v1/models/download")).length, 1);
      assert.ok(seen.some((line) => line.startsWith("GET /api/v1/models/download/status/job_")));
      const [after] = await operations.listLocalRuntimes();
      assert.ok(after?.models.some((model) => model.modelId === "qwen/qwen3-4b"), "the downloaded model is listed");

      states.length = 0;
      await operations.pullLocalModel({ baseUrl, model: "qwen/qwen3-8b", runtime: "lm-studio" });
      const already = await waitForFinal(states);
      assert.equal(already.state, "succeeded");
      assert.equal(already.status, "Already downloaded");
    } finally {
      subscription.dispose();
    }
  });
});

test("LM Studio REST v1: a failed or refused download ends as failed, with LM Studio's reason", async () => {
  await withScriptedLmStudio(async ({ baseUrl }) => {
    const operations = operationsFor(baseUrl);
    const states: LocalModelPullState[] = [];
    const subscription = operations.onDidChangeLocalModelPull((state) => states.push({ ...state }));
    try {
      await operations.pullLocalModel({ baseUrl, model: "broken/model", runtime: "lm-studio" });
      const failed = await waitForFinal(states);
      assert.equal(failed.state, "failed");
      assert.match(failed.error ?? "", /download failed/);

      states.length = 0;
      await operations.pullLocalModel({ baseUrl, model: "nobody/nothing", runtime: "lm-studio" });
      const refused = await waitForFinal(states);
      assert.equal(refused.state, "failed");
      assert.match(refused.error ?? "", /HTTP 400 \(Could not resolve model: nobody\/nothing\)/);
    } finally {
      subscription.dispose();
    }
  });
});

const liveBaseUrl = process.env.ORVLET_LIVE_LMSTUDIO_BASE_URL?.trim();
const liveModel = process.env.ORVLET_LIVE_LMSTUDIO_MODEL?.trim();
const liveDownload = process.env.ORVLET_LIVE_LMSTUDIO_DOWNLOAD?.trim();

test(
  "live LM Studio: load, unload and (optionally) download through REST v1",
  { skip: !(liveBaseUrl && liveModel) && "set ORVLET_LIVE_LMSTUDIO_BASE_URL and ORVLET_LIVE_LMSTUDIO_MODEL to run against a real LM Studio" },
  async () => {
    const baseUrl = liveBaseUrl!;
    const host = new URL(baseUrl).hostname;
    assert.ok(host === "127.0.0.1" || host === "localhost" || host === "::1", "the live check only talks to LM Studio on this Mac");
    const operations = operationsFor(baseUrl);
    const [status] = await operations.listLocalRuntimes();
    assert.equal(status?.runtime, "lm-studio", "the server answers as LM Studio");
    assert.equal(status?.management?.load, true, "this LM Studio has the REST v1 API (0.4 or later)");
    const target = { baseUrl, model: liveModel!, runtime: "lm-studio" as const };
    const find = (runtime: typeof status) => runtime?.models.find((model) => model.modelId === liveModel || model.modelId.endsWith(`/${liveModel}`));
    assert.ok(find(status), `LM Studio lists ${liveModel}`);

    await operations.loadLocalModel(target);
    const [loaded] = await operations.listLocalRuntimes();
    assert.equal(find(loaded)?.loaded, true, "LM Studio reports the model loaded");
    await operations.unloadLocalModel(target);
    const [unloaded] = await operations.listLocalRuntimes();
    assert.equal(find(unloaded)?.loaded, false, "LM Studio reports the model unloaded");

    if (liveDownload) {
      const states: LocalModelPullState[] = [];
      const subscription = operations.onDidChangeLocalModelPull((state) => states.push({ ...state }));
      try {
        await operations.pullLocalModel({ baseUrl, model: liveDownload, runtime: "lm-studio" });
        const final = await waitForFinal(states, 60 * 60_000);
        assert.equal(final.state, "succeeded", JSON.stringify(final));
      } finally {
        subscription.dispose();
      }
    }
  },
);
