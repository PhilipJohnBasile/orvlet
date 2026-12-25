// Run with (opt-in; needs a built engine and a cached MLX model):
//   ORVLET_ROW1498_REAL_ENGINE=1 ORVLET_ENGINE_TEST_MODEL_HOME=<home with .orvlet/models> \
//   [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] [ORVLET_ROW1498_EVIDENCE=<file>] \
//   pnpm exec tsx --test tests/responses-websocket-real-engine.row1498.test.ts
// Row 1498 (specs/openai-responses-websocket.md) against a real WebSocket peer: the model adapter's
// outbound Responses WebSocket transport talks to the real Orvlet Engine's inbound WebSocket mode
// (specs/orvlet-engine-runtime-parity.md, "WebSocket mode") serving Qwen3-0.6B-4bit. Checked: real
// answers over one connection, continuation with previous_response_id that the engine accepts,
// cancellation mid-answer (the next request starts a new connection with the full input), and a
// stateless (store: false) follow-up after a new connection. This is not a live OpenAI account.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runWithModelInvocationContext, type Logger, type ModelInputMessage } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "../packages/provider/src/index.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const MODEL_HOME = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const BINARY = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(REPO_ROOT, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const SMALL = "Qwen3-0.6B-4bit";
const skip =
  process.env.ORVLET_ROW1498_REAL_ENGINE !== "1"
    ? "opt-in: set ORVLET_ROW1498_REAL_ENGINE=1"
    : !MODEL_HOME
      ? "set ORVLET_ENGINE_TEST_MODEL_HOME"
      : !existsSync(BINARY)
        ? `no engine binary at ${BINARY}`
        : false;

function modelFor(baseUrl: string, token: string, modelId: string, stateless: boolean, logger: Logger) {
  const config = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: token }),
      api: new ProviderApiConfig({ type: "openai-responses", baseUrl, requestOptions: { responsesTransport: "websocket", ...(stateless ? { responseStorage: "off" } : {}) } }),
    }),
  );
  if (!config.ok) throw new Error(JSON.stringify(config.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, logger, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: "engine-ws",
    modelId,
    providerConfig: config.config,
    modelConfig: {
      enabled: true,
      properties: { contextWindow: 8192, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
      optionSpecs: { maxOutputTokens: { max: 512, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 48, reasoningLevel: "default" },
  });
}

async function turn(model: ReturnType<typeof modelFor>, messages: ModelInputMessage[], options: { signal?: AbortSignal; onText?: () => void; maxOutputTokens?: number } = {}) {
  let text = "";
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: "row1498-engine" } }, async () => {
    try {
      for await (const event of model.streamText({ messages, abortSignal: options.signal, ...(options.maxOutputTokens ? { options: { maxOutputTokens: options.maxOutputTokens } } : {}) } as never)) {
        if ((event as { type: string }).type === "text_delta") {
          text += (event as { text: string }).text;
          options.onText?.();
        }
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { text, error };
}

test("row 1498 against the real Orvlet Engine WebSocket: continuation, cancellation and a stateless follow-up", { skip, timeout: 900_000 }, async (t) => {
  const token = randomBytes(32).toString("hex");
  const engineHome = await mkdtemp(join(tmpdir(), "orvlet-row1498-engine-"));
  t.after(() => rm(engineHome, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: BINARY,
    token,
    env: { PATH: process.env.PATH, HOME: engineHome, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    engineOptions: { home: MODEL_HOME!, stateDirectory: join(engineHome, "engine"), promptReuse: true, idleUnloadSeconds: 0, automaticPromptCachePersistence: false },
    logger: { info: (...args: unknown[]) => console.log("engine", ...args), warn: (...args: unknown[]) => console.log("engine", ...args) },
    startTimeoutMs: 60_000,
  } as never);
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels")) as Array<{ id: string }>;
  const modelId = listing.find((entry) => entry.id.endsWith(SMALL))?.id;
  assert.ok(modelId, `cached model required: ${listing.map((entry) => entry.id).join(", ")}`);
  const baseUrl = `http://127.0.0.1:${engine.port}/v1`;
  const logs: Array<Record<string, unknown>> = [];
  const push = (_message: string, details?: Record<string, unknown>) => logs.push(details ?? {});
  const logger = { info: push, warn: push, error: push, debug: () => undefined, child: () => logger } as unknown as Logger;
  const sends = () => logs.filter((entry) => entry.event === "model.responses_ws.create").map((entry) => String(entry.continuation));
  const evidence: Record<string, unknown> = { model: modelId, enginePid: engine.pid, startedAt: new Date().toISOString() };

  // 1. Stored responses (the engine's default): a new response, then a continuation.
  const stored = modelFor(baseUrl, token, modelId, false, logger);
  const user1: ModelInputMessage = { role: "user", content: "Reply with one word: the colour of the sky on a clear day." };
  const first = await turn(stored, [user1]);
  assert.equal(first.error, undefined, String(first.error));
  assert.ok(first.text.trim().length > 0, "a real answer");
  const history: ModelInputMessage[] = [user1, { role: "assistant", content: first.text }, { role: "user", content: "Now reply with one word: the colour of grass." }];
  const second = await turn(stored, history);
  assert.equal(second.error, undefined, `${String(second.error)} sends=${JSON.stringify(sends())} logs=${JSON.stringify(logs.slice(-6))}`);
  assert.ok(second.text.trim().length > 0);
  assert.deepEqual(sends().slice(0, 2), ["full:no-previous-response", "previous_response_id"], "the engine accepted the continuation");
  evidence.continuation = { first: first.text.slice(0, 80), second: second.text.slice(0, 80), sends: sends() };

  // 2. Cancellation mid-answer closes the socket; the next request is a new response on a new connection.
  const controller = new AbortController();
  const long = [...history, { role: "assistant", content: second.text }, { role: "user", content: "Count from 1 to 300, one number per line." }] as ModelInputMessage[];
  const cancelled = await turn(stored, long, { signal: controller.signal, maxOutputTokens: 400, onText: () => controller.abort() });
  assert.ok(cancelled.error, "the cancelled answer ends with an error");
  const after = await turn(stored, [...history, { role: "assistant", content: second.text }, { role: "user", content: "Reply with one word: yes." }]);
  assert.equal(after.error, undefined, String(after.error));
  assert.equal(sends().at(-1), "full:no-previous-response", "after a cancellation the next request starts a new response");
  evidence.cancellation = { textBeforeCancel: cancelled.text.length, after: after.text.slice(0, 40), sends: sends() };

  // 3. Stateless (store: false) on a separate provider instance: two turns on one connection.
  const stateless = modelFor(baseUrl, token, modelId, true, logger);
  const s1 = await turn(stateless, [user1]);
  assert.equal(s1.error, undefined, String(s1.error));
  const s2 = await turn(stateless, [user1, { role: "assistant", content: s1.text }, { role: "user", content: "Reply with one word: no." }]);
  assert.equal(s2.error, undefined, String(s2.error));
  evidence.stateless = { sends: sends().slice(-2), recoveries: logs.filter((entry) => entry.event === "model.responses_ws.recover") };
  assert.ok(!JSON.stringify(logs).includes(token), "the engine token never reaches the log");
  evidence.finishedAt = new Date().toISOString();
  const path = process.env.ORVLET_ROW1498_EVIDENCE;
  if (path) {
    await mkdir(resolve(path, ".."), { recursive: true });
    await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`);
  }
});
