// Run with: pnpm exec tsx --test tests/doctor-runtime-hardware.test.ts
// specs/context-and-doctor.md, Local runtimes and This Mac: the runtime behind a local provider is
// identified by scripted servers on 127.0.0.1 (Ollama, llama.cpp loading, LM Studio without REST v1,
// MTPLX, a vLLM-lineage server, an unknown server, a server that answers nothing); only GET requests
// without credentials are sent. Hardware facts are parsed and turned into findings, and the real
// reader runs on this machine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { inspectLocalRuntime } from "../packages/shared/src/local-runtime-inspection.ts";
import { parseLowPowerMode, parseSwapUsed, readDoctorHardwareFacts } from "../packages/shared/src/doctor-hardware.ts";
import { checkHardware, checkLocalRuntime, engineMemoryBudgetBytes, runDoctorChecks } from "../packages/shared/src/session-diagnostics.ts";

const GIB = 1024 ** 3;
type Route = { status: number; body?: unknown };

async function serve(t: TestContext, routes: Record<string, Route>) {
  const seen: Array<{ method: string; url: string; authorization?: string }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    seen.push({ method: request.method ?? "", url: request.url ?? "", ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
    const route = routes[request.url ?? ""];
    response.writeHead(route?.status ?? 404, { "content-type": "application/json" });
    response.end(route?.body === undefined ? JSON.stringify({ error: "not found" }) : JSON.stringify(route.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}

test("Ollama: version from /api/version, healthy without a /health route; GET only, no credential", async (t) => {
  const { baseUrl, seen } = await serve(t, {
    "/api/version": { status: 200, body: { version: "0.34.4" } },
    "/v1/models": { status: 200, body: { data: [{ id: "qwen3:8b", owned_by: "library" }] } },
  });
  const inspection = await inspectLocalRuntime(baseUrl);
  assert.equal(inspection?.kind, "ollama");
  assert.equal(inspection?.version, "0.34.4");
  assert.equal(inspection?.health, "ok");
  assert.deepEqual(inspection?.problems, []);
  assert.ok(seen.every((request) => request.method === "GET" && !request.authorization));
  const check = checkLocalRuntime({ id: "ollama", name: "Ollama", baseUrl, local: true }, inspection);
  assert.equal(check?.status, "ok");
  assert.equal(check?.detail, `Ollama 0.34.4 at ${baseUrl}, healthy.`);
});

test("llama.cpp: build and slots from /props, a 503 loading /health is a warning", async (t) => {
  const { baseUrl } = await serve(t, {
    "/props": { status: 200, body: { total_slots: 4, build_info: "b6512-07fc586", default_generation_settings: {} } },
    "/health": { status: 503, body: { error: { code: 503, message: "Loading model", type: "unavailable_error" } } },
  });
  const inspection = await inspectLocalRuntime(baseUrl);
  assert.equal(inspection?.kind, "llama.cpp");
  assert.equal(inspection?.version, "b6512-07fc586");
  assert.equal(inspection?.health, "loading");
  const check = checkLocalRuntime({ id: "llama", name: "llama.cpp", baseUrl, local: true }, inspection);
  assert.equal(check?.status, "warn");
  assert.match(check?.detail ?? "", /loading a model\. The server is still loading a model; requests wait until it is ready\. 4 parallel slots\./u);
  assert.match(check?.fix ?? "", /run \/doctor again/u);
});

test("LM Studio without REST v1 is older than 0.4: models read-only, update hint", async (t) => {
  const { baseUrl } = await serve(t, {
    "/api/v0/models": { status: 200, body: { data: [{ id: "qwen", state: "loaded" }] } },
    "/v1/models": { status: 200, body: { data: [{ id: "qwen", owned_by: "organization_owner" }] } },
  });
  const inspection = await inspectLocalRuntime(baseUrl);
  assert.equal(inspection?.kind, "lm-studio");
  const check = checkLocalRuntime({ id: "lms", name: "LM Studio", baseUrl, local: true }, inspection);
  assert.equal(check?.status, "warn");
  assert.match(check?.detail ?? "", /older than 0\.4/u);
  assert.match(check?.fix ?? "", /Update LM Studio to 0\.4 or later/u);

  const current = await serve(t, { "/api/v1/models": { status: 200, body: { models: [] } } });
  assert.deepEqual((await inspectLocalRuntime(current.baseUrl))?.problems, []);
});

test("MTPLX features, a vLLM-lineage server's /version, an unhealthy server and an unknown one", async (t) => {
  const mtplx = await serve(t, {
    "/v1/mtplx/app/capabilities": { status: 200, body: { version: "2.12.0", features: { ram_session_cache_controls: true, native_mtp: true, off: false } } },
    "/health": { status: 200, body: { status: "ok" } },
  });
  const inspected = await inspectLocalRuntime(mtplx.baseUrl);
  assert.equal(inspected?.kind, "mtplx");
  assert.equal(inspected?.version, "2.12.0");
  assert.deepEqual(inspected?.notes, ["MTPLX features: ram_session_cache_controls, native_mtp."]);

  const vllm = await serve(t, { "/version": { status: 200, body: { version: "0.15.2" } }, "/health": { status: 500, body: { detail: "engine dead" } } });
  const lineage = await inspectLocalRuntime(vllm.baseUrl);
  assert.equal(lineage?.kind, "vllm");
  assert.equal(lineage?.version, "0.15.2");
  assert.equal(lineage?.health, "unhealthy");
  assert.match(checkLocalRuntime({ id: "v", name: "Rapid-MLX", baseUrl: vllm.baseUrl, local: true }, lineage)?.detail ?? "", /vLLM-compatible server \(vLLM, Rapid-MLX or another of its lineage\) 0\.15\.2/u);

  const unknown = await serve(t, { "/v1/models": { status: 200, body: { data: [] } } });
  const other = await inspectLocalRuntime(unknown.baseUrl);
  assert.equal(other?.kind, "openai-compatible");
  assert.equal(other?.health, "not-reported");
  assert.equal(checkLocalRuntime({ id: "u", name: "U", baseUrl: unknown.baseUrl, local: true }, other)?.status, "ok");

  // A closed port answers nothing: no runtime check (the provider check reports it).
  const closed = await serve(t, {});
  const closedUrl = closed.baseUrl;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(checkLocalRuntime({ id: "c", name: "C", baseUrl: closedUrl, local: true }, undefined), undefined);
  assert.equal(await inspectLocalRuntime("http://127.0.0.1:1/v1", { timeoutMs: 500 }), undefined);
});

test("runDoctorChecks inspects only local providers and adds This Mac", async () => {
  const inspected: string[] = [];
  const report = await runDoctorChecks({
    platform: "darwin",
    listProviders: async () => [
      { id: "local", name: "Local", baseUrl: "http://127.0.0.1:9/v1", local: true },
      { id: "cloud", name: "Cloud", baseUrl: "https://api.example.com/v1", local: false },
    ],
    probeProvider: async () => ({ ok: true }),
    inspectRuntime: async (provider) => {
      inspected.push(provider.id);
      return { kind: "ollama", name: "Ollama", version: "0.34.4", health: "ok", problems: [], notes: [] };
    },
    readHardware: async () => ({ platform: "darwin", chip: "Apple M2", memoryBytes: 8 * GIB, appleSilicon: true, lowPowerMode: true }),
  });
  assert.deepEqual(inspected, ["local"]);
  const hardware = report.checks.find((check) => check.id === "hardware");
  assert.equal(hardware?.status, "warn");
  assert.match(hardware?.detail ?? "", /only small local models/u);
  assert.match(hardware?.detail ?? "", /Low Power Mode slows generation/u);
});

test("hardware facts: parsers, the engine budget, warnings and the real reader on this machine", async () => {
  assert.equal(parseSwapUsed("total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)"), Math.round(1024.5 * 1024 ** 2));
  assert.equal(parseSwapUsed("total = 0.00M  used = 0.00M  free = 0.00M"), 0);
  assert.equal(parseSwapUsed(undefined), undefined);
  assert.equal(parseLowPowerMode("System-wide power settings:\n lowpowermode         1\n"), true);
  assert.equal(parseLowPowerMode(" lowpowermode 0"), false);
  assert.equal(parseLowPowerMode("nothing"), undefined);
  assert.equal(engineMemoryBudgetBytes(128 * GIB), 112 * GIB);
  assert.equal(engineMemoryBudgetBytes(16 * GIB), 12 * GIB);

  const roomy = checkHardware({ platform: "darwin", chip: "Apple M3 Max", memoryBytes: 128 * GIB, appleSilicon: true, osVersion: "macOS 27.0", memoryFreePercent: 60, swapUsedBytes: 0, lowPowerMode: false });
  assert.equal(roomy.status, "ok");
  assert.equal(
    roomy.detail,
    "Apple M3 Max, 128 GB unified memory, macOS 27.0. The Orvlet Engine may use up to 112 GB for models. GPU and CPU share this memory, so there is no GPU split to tune. 60% of memory is free. No swap in use.",
  );
  const tight = checkHardware({ platform: "darwin", memoryBytes: 32 * GIB, appleSilicon: true, memoryFreePercent: 8, swapUsedBytes: 3 * GIB });
  assert.equal(tight.status, "warn");
  assert.match(tight.detail, /macOS is swapping/u);
  assert.equal(checkHardware({ platform: "linux", chip: "Neoverse", memoryBytes: 64 * GIB }).status, "info");

  const facts = await readDoctorHardwareFacts();
  assert.ok(facts.memoryBytes > 0);
  if (process.platform === "darwin") {
    assert.match(facts.osVersion ?? "", /^macOS \d+/u);
    assert.equal(typeof facts.appleSilicon, "boolean");
  }
});

test("Inco Splash 1.3.2 (a recorded real /status): the draft/target pair by draft size, ready, healthy", async (t) => {
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/inco-splash-1.3.2-status.json", import.meta.url), "utf8")) as {
    status: Record<string, unknown>;
    models: unknown;
  };
  const splash = await serve(t, {
    "/status": { status: 200, body: recorded.status },
    "/v1/models": { status: 200, body: recorded.models },
    "/health": { status: 200, body: { status: "ok" } },
  });
  const inspected = await inspectLocalRuntime(splash.baseUrl);
  assert.equal(inspected?.kind, "inco-splash");
  assert.equal(inspected?.name, "Inco Splash");
  assert.equal(inspected?.health, "ok");
  assert.deepEqual(inspected?.notes, [
    "Speculative decoding: a 1.3 GB draft model drafts for unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL (Splash reports the draft by size, not by name).",
    "Splash reports status: ready.",
  ]);
  assert.ok(splash.seen.every((request) => request.method === "GET" && !request.authorization));

  // Still loading: ready false, with draft counters once requests ran.
  const loading = await serve(t, {
    "/status": { status: 200, body: { ...recorded.status, ready: false, metrics: { drafted_tokens: 200, draft_acceptance_rate: 0.62 } } },
  });
  const busy = await inspectLocalRuntime(loading.baseUrl);
  assert.equal(busy?.kind, "inco-splash");
  assert.equal(busy?.health, "loading");
  assert.ok(busy?.notes.includes("Draft acceptance: 62% of 200 drafted tokens."));
  assert.ok(busy?.notes.includes("Splash reports status: loading."));

  // The early flat shape still names its draft.
  const early = await serve(t, { "/status": { status: 200, body: { status: "ready", target_model: "Qwen3.5-27B-oQ4", draft_model: "Qwen3.5-0.8B" } } });
  assert.deepEqual((await inspectLocalRuntime(early.baseUrl))?.notes, ["Speculative decoding: Qwen3.5-0.8B drafts for Qwen3.5-27B-oQ4.", "Splash reports status: ready."]);
});


test("Splash 1.7 status extras retain GET-only ready/loading inspection without inventing draft identity", async t => {
  const base = { schema_version: 1, instance: { model: "local/qwen" }, memory_plan: { model: { memory: { draft_weights_bytes: 500 } } }, ready: true, idle_cached_cells: 4, metrics: { drafted_tokens: 100, draft_acceptance_rate: 0.75 } };
  const server = await serve(t, { "/status": { status: 200, body: base }, "/v1/models": { status: 200, body: { data: [{ id: "local/qwen", owned_by: "splash" }] } } });
  const result = await inspectLocalRuntime(server.baseUrl);
  assert.equal(result?.kind, "inco-splash"); assert.equal(result?.health, "ok");
  assert.ok(result?.notes.some(note => note.includes("by size, not by name")));
  assert.ok(result?.notes.includes("Draft acceptance: 75% of 100 drafted tokens."));
  const loading = await serve(t, { "/status": { status: 200, body: { ...base, ready: false } } });
  assert.equal((await inspectLocalRuntime(loading.baseUrl))?.health, "loading");
  assert.ok(server.seen.every(request => request.method === "GET" && !request.authorization));
});

test("/doctor enforces 256 KiB streaming byte limit incrementally (chunked + multibyte UTF-8 + bodyless fallback)", async () => {
  // 1. Chunked stream with no Content-Length: cancels reader immediately once > 256 KiB is read.
  let pulledChunks = 0;
  let cancelled = false;
  const chunkedFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (!url.endsWith("/health")) return new Response("{}", { status: 404 });
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulledChunks += 1;
          if (pulledChunks <= 10) {
            controller.enqueue(new Uint8Array(100 * 1024).fill(0x61));
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  };
  const chunkedResult = await inspectLocalRuntime("http://127.0.0.1:18999/v1", { fetchImpl: chunkedFetch });
  assert.equal(cancelled, true, "stream reader must be cancelled once byte cap is exceeded");
  assert.equal(pulledChunks, 3, "must stop reading after 300 KiB exceeds 256 KiB cap (never pull all 10 chunks)");
  assert.equal(chunkedResult?.health, "ok");

  // 2. Multibyte UTF-8 exceeding 256 KiB bytes even when JS string length < 256 KiB (90,000 * 3 = 270,000 bytes).
  const multibyteBody = JSON.stringify({ status: "ok", pad: "€".repeat(90_000) });
  assert.ok(multibyteBody.length < 256 * 1024, "UTF-16 length is below 256 KiB");
  assert.ok(Buffer.byteLength(multibyteBody, "utf8") > 256 * 1024, "UTF-8 byte length exceeds 256 KiB");
  let multibyteCancelled = false;
  const multibyteStreamFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (!url.endsWith("/props")) return new Response("{}", { status: 404 });
    const encoded = new TextEncoder().encode(multibyteBody);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset >= encoded.byteLength) {
            controller.close();
            return;
          }
          const slice = encoded.subarray(offset, offset + 65_536);
          offset += slice.byteLength;
          controller.enqueue(slice);
        },
        cancel() {
          multibyteCancelled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  };
  const multibyteInspected = await inspectLocalRuntime("http://127.0.0.1:18999/v1", { fetchImpl: multibyteStreamFetch });
  assert.equal(multibyteCancelled, true);
  assert.equal(multibyteInspected?.kind, "openai-compatible", "oversized multibyte /props body must be dropped");

  // 3. Body-less Response fallback still enforces UTF-8 byte cap.
  const bodylessFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (!url.endsWith("/version")) return new Response("{}", { status: 404 });
    return {
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: null,
      text: async () => JSON.stringify({ version: "1.0.0", pad: "€".repeat(90_000) }),
    } as unknown as Response;
  };
  const bodylessInspected = await inspectLocalRuntime("http://127.0.0.1:18999/v1", { fetchImpl: bodylessFetch });
  assert.equal(bodylessInspected?.kind, "openai-compatible");
  assert.equal(bodylessInspected?.version, undefined);
});

test("/doctor redacts absolute POSIX/Windows paths in health.model and cluster.model while keeping HuggingFace org/repo IDs", async (t) => {
  // Absolute POSIX path in health.model -> basename only.
  const posixFim = await serve(t, {
    "/health": {
      status: 200,
      body: { status: "ok", model: "/foo/bar/Wisp-2.1-1.5B-Pro-MLX", architecture: "qwen2_eagle3_v2" },
    },
  });
  const posixInspected = await inspectLocalRuntime(posixFim.baseUrl);
  const posixCheck = checkLocalRuntime({ id: "wisp-fim", name: "Wisp FIM", baseUrl: posixFim.baseUrl, local: true }, posixInspected);
  assert.match(posixCheck?.detail ?? "", /FIM model: Wisp-2\.1-1\.5B-Pro-MLX\./u);
  assert.equal((posixCheck?.detail ?? "").includes("/foo/bar"), false);

  // Absolute Windows path in cluster.model + attached: false with retained lora_dir.
  const winKapitsa = await serve(t, {
    "/health": { status: 200, body: { status: "ok" } },
    "/cluster": {
      status: 200,
      body: { proto: 1, chip: "Apple M4 Max", budget_gb: 64, tok_s: 210, model: "C:\\foo\\bar\\wisp-local" },
    },
    "/v1/lora/status": {
      status: 200,
      body: { attached: false, lora_dir: "/Users/alice/saved/my-adapter", modules: 64 },
    },
  });
  const winInspected = await inspectLocalRuntime(winKapitsa.baseUrl);
  const winCheck = checkLocalRuntime({ id: "kapitsa", name: "Kapitsa", baseUrl: winKapitsa.baseUrl, local: true }, winInspected);
  assert.match(winCheck?.detail ?? "", /Active model: wisp-local\./u);
  assert.equal((winCheck?.detail ?? "").includes("C:\\foo\\bar"), false);
  assert.match(winCheck?.detail ?? "", /Runtime LoRA: detached \(base weights\)\./u);
  assert.equal((winCheck?.detail ?? "").includes("my-adapter"), false);

  // HuggingFace-style org/repo IDs remain unchanged, and omitted `attached` with `lora_dir` infers attached (basename only).
  const hfKapitsa = await serve(t, {
    "/health": { status: 200, body: { status: "ok" } },
    "/cluster": {
      status: 200,
      body: { proto: 1, chip: "Apple M4 Max", budget_gb: 64, tok_s: 210, model: "example/Local-35B-MLX" },
    },
    "/v1/lora/status": {
      status: 200,
      body: { lora_dir: "/Users/alice/saved/inferred-adapter", modules: 32 },
    },
  });
  const hfInspected = await inspectLocalRuntime(hfKapitsa.baseUrl);
  assert.match(hfInspected?.notes.join(" ") ?? "", /Active model: example\/Local-35B-MLX\./u);
  assert.match(hfInspected?.notes.join(" ") ?? "", /Runtime LoRA: attached \(inferred-adapter, 32 modules\)\./u);
  assert.equal((hfInspected?.notes.join(" ") ?? "").includes("/Users/alice"), false);
});
