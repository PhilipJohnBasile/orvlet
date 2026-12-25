// Run with: pnpm exec tsx --test packages/shared/test/ollamaManagedServer.row626.test.ts
// specs/ollama-server-limits-row-626.md: the request contract, Ollama's startup line and Read from
// server for the Ollama server Orvlet started.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isOllamaManagedServerBaseUrl,
  managedOllamaParallelLimit,
  OLLAMA_MANAGED_SERVER_BASE_URL,
  ollamaServerStartRequestSchema,
  ollamaServerStatusRequestSchema,
  parseOllamaServerConfigLine,
  readManagedOllamaParallelSlots,
  readOllamaLimitsFromEnvironment,
  redactUrlCredentials,
  staleOllamaParallelCap,
  type OllamaManagedServerStatus,
} from "../src/ollama-managed-server.ts";

// The shape Ollama 0.3x prints at startup (slog text handler); the models path is private and must not be kept.
const SERVER_CONFIG_LINE =
  'time=2026-10-09T00:00:00.000-04:00 level=INFO source=routes.go:1512 msg="server config" env="map[HTTPS_PROXY: HTTP_PROXY: NO_PROXY: OLLAMA_CONTEXT_LENGTH:4096 OLLAMA_DEBUG:INFO OLLAMA_FLASH_ATTENTION:false OLLAMA_HOST:http://127.0.0.1:11434 OLLAMA_KEEP_ALIVE:5m0s OLLAMA_LOAD_TIMEOUT:5m0s OLLAMA_MAX_LOADED_MODELS:2 OLLAMA_MAX_QUEUE:16 OLLAMA_MODELS:/Users/someone/.ollama/models OLLAMA_NOHISTORY:false OLLAMA_NOPRUNE:false OLLAMA_NUM_PARALLEL:4 OLLAMA_ORIGINS:[http://localhost] OLLAMA_SCHED_SPREAD:false]"';

function running(overrides: Partial<OllamaManagedServerStatus> = {}): OllamaManagedServerStatus {
  return { state: "running", baseUrl: OLLAMA_MANAGED_SERVER_BASE_URL, inherited: {}, ...overrides };
}

test("Ollama's startup line yields exactly the three limits it reports", () => {
  assert.deepEqual(parseOllamaServerConfigLine(SERVER_CONFIG_LINE), { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 });
  assert.deepEqual(
    parseOllamaServerConfigLine(SERVER_CONFIG_LINE.replace("OLLAMA_NUM_PARALLEL:4", "OLLAMA_NUM_PARALLEL:0")),
    { numParallel: 0, maxLoadedModels: 2, maxQueue: 16 },
    "0 is kept: Ollama chooses the value",
  );
  // A line that merely mentions a variable is not Ollama's configuration.
  assert.equal(parseOllamaServerConfigLine("level=INFO msg=\"loading model\" OLLAMA_NUM_PARALLEL:9"), undefined);
  assert.equal(parseOllamaServerConfigLine("[GIN] 200 | GET /api/version"), undefined);
  // OLLAMA_MAX_QUEUED or a prefix of another name must not be read as OLLAMA_MAX_QUEUE.
  assert.deepEqual(
    parseOllamaServerConfigLine('msg="server config" env="map[OLLAMA_MAX_QUEUED:7 XOLLAMA_NUM_PARALLEL:3]"'),
    {},
  );
});

test("inherited limit variables are read only when the dialog would accept them", () => {
  assert.deepEqual(
    readOllamaLimitsFromEnvironment({ OLLAMA_NUM_PARALLEL: "4", OLLAMA_MAX_LOADED_MODELS: " 2 ", OLLAMA_MAX_QUEUE: "16" }),
    { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 },
  );
  assert.deepEqual(
    readOllamaLimitsFromEnvironment({ OLLAMA_NUM_PARALLEL: "0", OLLAMA_MAX_LOADED_MODELS: "abc", OLLAMA_MAX_QUEUE: "100001" }),
    {},
  );
});

test("the start request accepts whole numbers in range and nothing else", () => {
  assert.equal(ollamaServerStartRequestSchema.safeParse({ limits: {} }).success, true);
  assert.equal(
    ollamaServerStartRequestSchema.safeParse({ limits: { numParallel: 64, maxLoadedModels: 32, maxQueue: 100_000 }, replaceRunning: true }).success,
    true,
  );
  for (const bad of [
    { limits: { numParallel: 0 } },
    { limits: { numParallel: 65 } },
    { limits: { maxLoadedModels: 33 } },
    { limits: { maxQueue: 0 } },
    { limits: { numParallel: 1.5 } },
    { limits: { numParallel: "4" } },
    { limits: { OLLAMA_HOST: "0.0.0.0:11434" } },
    { limits: {}, executable: "/tmp/ollama" },
    {},
  ]) {
    assert.equal(ollamaServerStartRequestSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("only loopback 11434 base URLs reach the server Orvlet started", () => {
  for (const url of ["http://127.0.0.1:11434/v1", "http://localhost:11434", "http://127.0.0.1:11434/"]) {
    assert.equal(isOllamaManagedServerBaseUrl(url), true, url);
  }
  for (const url of ["http://127.0.0.1:11435/v1", "https://127.0.0.1:11434/v1", "http://192.168.1.8:11434/v1", "http://[::1]:11434", "", null, "not a url"]) {
    assert.equal(isOllamaManagedServerBaseUrl(url), false, String(url));
  }
});

test("Read from server uses Ollama's reported parallel limit, else the one Orvlet passed", () => {
  const reported = readManagedOllamaParallelSlots(
    running({ limits: { numParallel: 4 }, reported: { numParallel: 4, maxLoadedModels: 0, maxQueue: 512 } }),
    "http://127.0.0.1:11434/v1",
  );
  assert.deepEqual(reported, { slots: 4, message: "Ollama reports OLLAMA_NUM_PARALLEL=4 (requests each loaded model serves at once)." });

  const unreportedButPassed = readManagedOllamaParallelSlots(running({ limits: { numParallel: 3 } }), "http://localhost:11434");
  assert.equal(unreportedButPassed?.slots, 3);
  assert.match(unreportedButPassed?.message ?? "", /Orvlet started this Ollama server with OLLAMA_NUM_PARALLEL=3/u);

  // Ollama's default reported by Ollama itself is a fact; Orvlet's empty field is not a claim.
  assert.equal(readManagedOllamaParallelSlots(running({ limits: {}, reported: { numParallel: 1 } }), "http://127.0.0.1:11434")?.slots, 1);

  const chosenByOllama = readManagedOllamaParallelSlots(running({ limits: {}, reported: { numParallel: 0 } }), "http://127.0.0.1:11434");
  assert.equal(chosenByOllama?.slots, undefined);
  assert.match(chosenByOllama?.message ?? "", /Ollama chooses the value itself/u);

  const unknown = readManagedOllamaParallelSlots(running({ limits: {} }), "http://127.0.0.1:11434");
  assert.equal(unknown?.slots, undefined);
  assert.match(unknown?.message ?? "", /did not report its value/u);

  // Not Orvlet's server (other port), not running, or no status: the Host answers as before.
  assert.equal(readManagedOllamaParallelSlots(running({ limits: { numParallel: 4 } }), "http://127.0.0.1:8080/v1"), undefined);
  assert.equal(readManagedOllamaParallelSlots(running({ state: "failed", limits: { numParallel: 4 } }), "http://127.0.0.1:11434"), undefined);
  assert.equal(readManagedOllamaParallelSlots(null, "http://127.0.0.1:11434"), undefined);
});

test("credentials inside URLs are hidden from kept output, everything else stays readable", () => {
  assert.equal(
    redactUrlCredentials('level=WARN msg="proxy failed" proxy=http://alice:s3cret@proxy.example:3128 next=https://bob@mirror.example/x'),
    'level=WARN msg="proxy failed" proxy=http://***@proxy.example:3128 next=https://***@mirror.example/x',
  );
  const plain = "Error: listen tcp 127.0.0.1:11434: bind: address already in use (see https://ollama.com/docs?a=b@c)";
  assert.equal(redactUrlCredentials(plain), plain, "an @ after the host is not a credential");
  assert.equal(redactUrlCredentials("contact me@example.com"), "contact me@example.com");
});

test("the status request accepts only the Refresh flag", () => {
  assert.equal(ollamaServerStatusRequestSchema.safeParse({}).success, true);
  assert.equal(ollamaServerStatusRequestSchema.safeParse({ refreshEnvironment: true }).success, true);
  for (const bad of [{ refreshEnvironment: "yes" }, { refreshEnvironment: true, path: "/bin/sh" }, null, 1]) {
    assert.equal(ollamaServerStatusRequestSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("a saved provider limit above the running server's parallel limit is flagged, never guessed", () => {
  const server = running({ limits: { numParallel: 8 }, reported: { numParallel: 4 } });
  assert.equal(managedOllamaParallelLimit(server), 4, "Ollama's report wins over what Orvlet passed");
  assert.deepEqual(staleOllamaParallelCap(server, "http://127.0.0.1:11434/v1", 6), { saved: 6, serverLimit: 4 });
  assert.equal(staleOllamaParallelCap(server, "http://127.0.0.1:11434/v1", 4), undefined);
  assert.equal(staleOllamaParallelCap(server, "http://127.0.0.1:11434/v1", 2), undefined, "a lower cap is the user's choice");
  assert.equal(staleOllamaParallelCap(server, "http://127.0.0.1:11434/v1", null), undefined, "no saved limit");
  assert.equal(staleOllamaParallelCap(server, "http://127.0.0.1:8080/v1", 6), undefined, "another server");
  assert.equal(staleOllamaParallelCap(running({ state: "stopped", limits: { numParallel: 2 } }), "http://127.0.0.1:11434", 6), undefined);
  assert.equal(staleOllamaParallelCap(running({ limits: {}, reported: { numParallel: 0 } }), "http://127.0.0.1:11434", 6), undefined);
  assert.equal(managedOllamaParallelLimit(running({ limits: { numParallel: 3 } })), 3, "no report: the value Orvlet passed");
});
