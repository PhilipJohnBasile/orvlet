// Run with (opt-in; a REAL model runs tasks A–D, takes minutes; skipped without the variables):
//   Orvlet Engine with a cached model (nothing is downloaded):
//     ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>]
//     [ORVLET_MEMORY_RAG_MODEL=mlx-community/Qwen3-8B-4bit]
//   or an OpenAI-compatible server already running on a loopback address (Ollama, LM Studio,
//   llama-server, the Apple Foundation helper):
//     ORVLET_MEMORY_RAG_BASE_URL=http://127.0.0.1:11434/v1 ORVLET_MEMORY_RAG_MODEL=<model id>
//     [ORVLET_MEMORY_RAG_API_KEY=<that local server's key>]
//   Optional: ORVLET_MEMORY_RAG_PROMPT_PROFILE=full|compact (default: automatic),
//   ORVLET_MEMORY_RAG_CONTEXT_WINDOW=<tokens>, ORVLET_MEMORY_RAG_TURN_TIMEOUT_SECONDS=600,
//   ORVLET_MEMORY_RAG_RECEIPT_DIR=<directory for receipt.json and exchanges.jsonl>
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/memory-rag-real-model.test.ts
// specs/agent-memory.md, "Real-model acceptance: cross-session memory and folder RAG": the real desktop
// agent with a real model saves a fact in task A, recalls it in task B after an agent restart, keeps it
// out of another project (task C), and answers a folder RAG question with a citation that the citation
// check verifies (task D). The test passes only when every check passes. Non-loopback endpoints are refused.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import {
  createScenarioEnvironment,
  isLoopbackHost,
  runMemoryRagScenario,
  startRecordingRelay,
  writeScenarioReceipt,
} from "./memory-rag-acceptance-runner.ts";

const env = process.env;
const repo = resolve(import.meta.dirname, "../../../../..");
const engineHome = env.ORVLET_ENGINE_TEST_MODEL_HOME;
const engineExecutable =
  env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const baseUrl = env.ORVLET_MEMORY_RAG_BASE_URL;
const requestedModel = env.ORVLET_MEMORY_RAG_MODEL ?? (baseUrl ? undefined : "mlx-community/Qwen3-8B-4bit");
const profile = env.ORVLET_MEMORY_RAG_PROMPT_PROFILE;
const contextWindow = env.ORVLET_MEMORY_RAG_CONTEXT_WINDOW ? Number(env.ORVLET_MEMORY_RAG_CONTEXT_WINDOW) : undefined;
const turnMs = Number(env.ORVLET_MEMORY_RAG_TURN_TIMEOUT_SECONDS ?? 600) * 1000;

function skipReason(): string | false {
  if (profile !== undefined && profile !== "full" && profile !== "compact") return "the prompt profile must be full or compact";
  if (contextWindow !== undefined && !(Number.isInteger(contextWindow) && contextWindow > 0)) return "the context window must be a positive integer";
  if (!(turnMs > 0)) return "the turn timeout must be a positive number of seconds";
  if (baseUrl) return requestedModel ? false : "set ORVLET_MEMORY_RAG_MODEL to the server's model id";
  if (!engineHome) return "set ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_MEMORY_RAG_BASE_URL";
  return existsSync(engineExecutable) ? false : `no engine at ${engineExecutable}`;
}

test("a real model saves, recalls after a restart, isolates and cites (row 566)", { skip: skipReason(), timeout: 2 * 60 * 60_000 }, async (t) => {
  const teardown: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  });
  let upstream: URL;
  let token: string | undefined;
  let model: string;
  let endpoint: string;
  if (baseUrl) {
    upstream = new URL(baseUrl);
    assert.ok(isLoopbackHost(upstream.hostname), "Only a server on this Mac's loopback address is qualified here.");
    token = env.ORVLET_MEMORY_RAG_API_KEY || undefined;
    model = requestedModel!;
    endpoint = "existing loopback OpenAI-compatible server";
  } else {
    const state = await mkdtemp(join(tmpdir(), "orvlet-memory-rag-real-"));
    teardown.push(() => rm(state, { recursive: true, force: true }));
    token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: engineExecutable,
      token,
      engineOptions: { home: engineHome!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
      logger: { info() {}, warn() {} } as never,
      startTimeoutMs: 30_000,
    });
    teardown.push(() => engine.stop());
    const models = (await engine.request("listModels")) as { id: string }[];
    const found = models.find((candidate) => candidate.id === requestedModel || candidate.id.startsWith(`${requestedModel}/`))?.id;
    assert.ok(found, `cached model ${requestedModel} is required; nothing is downloaded`);
    await engine.request("load", { model: found });
    upstream = new URL(`http://127.0.0.1:${engine.port}/v1`);
    model = found;
    endpoint = "orvlet-engine (native MLX), loopback";
  }
  const relay = await startRecordingRelay(upstream, token);
  teardown.push(() => relay.close());
  const modelProperties = {
    ...(profile ? { promptProfile: profile } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
  const scenario = await createScenarioEnvironment({
    relayPort: relay.port,
    modelId: model,
    ...(Object.keys(modelProperties).length ? { modelProperties } : {}),
  });
  teardown.push(() => scenario.close());

  const started = Date.now();
  const result = await runMemoryRagScenario(scenario, relay, { turnMs, memoryMs: turnMs, quietMs: 5_000 });
  const seconds = Math.round((Date.now() - started) / 1000);
  for (const check of result.checks) t.diagnostic(`${check.id}: ${check.passed ? "passed" : "FAILED"} ${JSON.stringify(check.details)}`);
  if (env.ORVLET_MEMORY_RAG_RECEIPT_DIR) {
    const path = await writeScenarioReceipt(resolve(env.ORVLET_MEMORY_RAG_RECEIPT_DIR), {
      scope: "Real model through the real desktop protocol agent (orvlet_desktop surface), production knowledge service, recording loopback relay, disposable home; read-only approvals allowed once, all others denied.",
      model,
      endpoint,
      seconds,
      result,
      relay,
    });
    t.diagnostic(`receipt: ${path}`);
  }
  assert.ok(relay.exchanges.length > 0, "the agent's model calls reached the model");
  for (const check of result.checks) assert.ok(check.passed, `${check.id} (${check.acceptance}): ${JSON.stringify(check.details)}`);
});
