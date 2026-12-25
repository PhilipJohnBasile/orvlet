// Run with (opt-in; needs the built CLI, a built engine and two cached MLX models):
//   ORVLET_ROW1500_REAL_ENGINE=1 ORVLET_ENGINE_TEST_MODEL_HOME=<home with .orvlet/models> \
//   [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] [ORVLET_ROW1500_EVIDENCE=<file>] \
//   pnpm exec tsx --test tests/provider-cache-controls-real-engine-row1500.test.ts
// Row 1500 (specs/provider-cache-controls.md) on the real path: the built agent
// (`orvlet.cjs app-server --stdio --surface desktop`, the desktop Local Host's process) runs turns
// against the real Orvlet Engine serving Qwen3-0.6B-4bit and Llama-3.2-1B-Instruct-4bit (MLX) through a loopback
// relay that records each wire request and the engine's own reply. Every cache count asserted here
// is the one the engine reported; nothing is scripted except a second provider that reports no cache
// use at all. Checked: repeat (hit), another task with the identical prompt (partitioned: no hit),
// clear then warm (warming restores the hit), Plan mode (tools change), model change, compaction
// (same partition key), retention not sent to the engine, completed-response ids, unknown counts.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { lastModelRequestResultSchema } from "../packages/shared/src/last-model-request.ts";
import { promptCacheWarmResultSchema } from "../packages/shared/src/provider-cache-controls.ts";
import type { SessionDebugRound } from "../packages/shared/src/session-debug.ts";
import { requestCacheControlLines } from "../packages/ui/src/session-diagnostics/RequestCacheControls.tsx";
import { agentEnv, CLI, REPO_ROOT, renderCacheMissUi, startAgent, type BuiltAgent } from "./fixtures/row1386-built-agent.ts";

const MODEL_HOME = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const BINARY =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(REPO_ROOT, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const skip =
  process.env.ORVLET_ROW1500_REAL_ENGINE !== "1"
    ? "opt-in: set ORVLET_ROW1500_REAL_ENGINE=1"
    : !MODEL_HOME
      ? "set ORVLET_ENGINE_TEST_MODEL_HOME"
      : !existsSync(BINARY)
        ? `no engine binary at ${BINARY}`
        : !existsSync(CLI)
          ? "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)"
          : false;

const SMALL = "Qwen3-0.6B-4bit";
const LARGER = process.env.ORVLET_ROW1500_SECOND_MODEL ?? "Llama-3.2-1B-Instruct-4bit";
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 16);

interface RelayRecord {
  index: number;
  path: string;
  status: number;
  model?: string;
  promptCacheKey?: string;
  promptCacheRetention?: unknown;
  stream: boolean;
  toolNames: string[];
  toolsDigest: string;
  systemDigest: string;
  messageCount: number;
  lastUser: string;
  fields: string[];
  maxTokens?: unknown;
  requestId?: string;
  usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } & Record<string, unknown>;
  warmReceipt?: Record<string, unknown>;
}

/** Loopback relay agent → engine: forwards the agent's request unchanged and records both sides. */
async function startRelay(enginePort: number) {
  const records: RelayRecord[] = [];
  let inflight = 0;
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    assert.equal(request.socket.remoteAddress, "127.0.0.1");
    inflight += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(bodyText || "{}") as Record<string, unknown>;
    } catch {
      body = {};
    }
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : [];
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const record: RelayRecord = {
      index: records.length,
      path: request.url ?? "",
      status: 0,
      ...(typeof body.model === "string" ? { model: body.model } : {}),
      ...(typeof body.prompt_cache_key === "string" ? { promptCacheKey: body.prompt_cache_key } : {}),
      ...("prompt_cache_retention" in body ? { promptCacheRetention: body.prompt_cache_retention } : {}),
      stream: body.stream === true,
      toolNames: tools.map((tool) => tool.function?.name ?? "").sort(),
      toolsDigest: digest(body.tools),
      systemDigest: digest(messages.filter((message) => message.role === "system" || message.role === "developer")),
      messageCount: messages.length,
      lastUser: (typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "")).slice(0, 160),
      fields: Object.keys(body).sort(),
      ...("max_tokens" in body ? { maxTokens: body.max_tokens } : {}),
    };
    records.push(record);
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: enginePort,
        path: request.url,
        method: request.method,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(bodyText),
          // The agent's own credential, as the desktop Host handed it over (never added here).
          ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
          ...(request.headers.accept ? { accept: request.headers.accept } : {}),
        },
      },
      (reply) => {
        record.status = reply.statusCode ?? 0;
        const requestId = reply.headers["x-request-id"];
        if (typeof requestId === "string") record.requestId = requestId;
        const headers = { ...reply.headers };
        response.writeHead(reply.statusCode ?? 502, headers);
        const replyChunks: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => {
          replyChunks.push(chunk);
          response.write(chunk);
        });
        reply.on("end", () => {
          const text = Buffer.concat(replyChunks).toString("utf8");
          if (record.path.endsWith("/orvlet/cache/warm")) {
            try {
              record.warmReceipt = JSON.parse(text) as Record<string, unknown>;
            } catch {
              // Not JSON.
            }
          } else if (record.stream) {
            for (const line of text.split("\n")) {
              if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
              try {
                const chunk = JSON.parse(line.slice(6)) as { usage?: RelayRecord["usage"] };
                if (chunk.usage) record.usage = chunk.usage;
              } catch {
                // Partial or non-JSON line.
              }
            }
          } else {
            try {
              const parsed = JSON.parse(text) as { usage?: RelayRecord["usage"] };
              if (parsed.usage) record.usage = parsed.usage;
            } catch {
              // Not JSON.
            }
          }
          response.end();
          inflight -= 1;
        });
      },
    );
    upstream.on("error", () => {
      inflight -= 1;
      response.destroy();
    });
    upstream.end(bodyText);
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no relay port");
  return {
    port: address.port,
    records,
    idle: () => inflight === 0,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** A scripted OpenAI-compatible provider that never reports cache use (no prompt_tokens_details). */
async function startPlainModel() {
  let requests = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { stream?: boolean; model?: string };
      requests += 1;
      const base = { id: `plain-${requests}`, created: 1, model: body.model, object: "chat.completion.chunk" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Plain title" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (value: Record<string, unknown>) => response.write(`data: ${JSON.stringify({ ...base, ...value })}\n\n`);
      send({ choices: [{ index: 0, delta: { role: "assistant", content: "PLAIN-OK" }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      send({ choices: [], usage: { prompt_tokens: 4321, completion_tokens: 2, total_tokens: 4323 } });
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { port: address.port, requests: () => requests, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  } };
}

async function createHome(relayPort: number, plainPort: number, small: string, larger: string) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1500-"));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  const properties = { contextWindow: 32_768 };
  await writeFile(
    personal,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "orvlet-engine",
              templateId: "orvlet-engine",
              providerName: "Orvlet Engine (relay)",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: {
                  type: "openai-chat-completions",
                  baseUrl: `http://127.0.0.1:${relayPort}/v1`,
                  promptCacheKey: "prompt_cache_key",
                  requestOptions: { promptCacheRetention: "extended" },
                },
                personalModelIds: [small, larger],
              },
            },
            {
              providerId: "plain",
              templateId: "local-openai-compatible",
              providerName: "Plain",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${plainPort}/v1` },
                personalModelIds: ["plain-model"],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            { providerId: "orvlet-engine", modelId: small, config: { properties } },
            { providerId: "orvlet-engine", modelId: larger, config: { properties } },
            { providerId: "plain", modelId: "plain-model", config: { properties } },
          ],
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId: "orvlet-engine", modelId: small },
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  return { home, workspace, env, cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("row 1500 on the real engine: provider-reported cache hits, partitions, warming and unknown counts", { skip, timeout: 1_200_000 }, async (t) => {
  const evidence: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    cli: CLI,
    cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex"),
    engineBinary: BINARY,
    engineSHA256: createHash("sha256").update(await readFile(BINARY)).digest("hex"),
  };
  const token = randomBytes(32).toString("hex");
  const engineHome = await mkdtemp(join(tmpdir(), "orvlet-row1500-engine-"));
  t.after(() => rm(engineHome, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: BINARY,
    token,
    env: { PATH: process.env.PATH, HOME: engineHome, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    engineOptions: {
      home: MODEL_HOME!,
      stateDirectory: join(engineHome, "engine"),
      promptReuse: true,
      idleUnloadSeconds: 0,
      automaticPromptCachePersistence: false,
    },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  evidence.enginePid = engine.pid;
  const listing = (await engine.request("listModels")) as Array<{ id: string }>;
  const small = listing.find((entry) => entry.id.endsWith(SMALL))?.id;
  const larger = listing.find((entry) => entry.id.endsWith(LARGER))?.id;
  assert.ok(small && larger, `cached models required: ${listing.map((entry) => entry.id).join(", ")}`);
  evidence.models = { small, larger };

  const relay = await startRelay(engine.port);
  t.after(() => relay.close());
  const plain = await startPlainModel();
  t.after(() => plain.close());
  const home = await createHome(relay.port, plain.port, small, larger);
  t.after(() => home.cleanup());
  const env = { ...agentEnv(home), ORVLET_LOCAL_RUNTIME_DETECTION: "off" };
  const agent: BuiltAgent = startAgent(env, home.workspace);
  // The desktop Host answers the engine provider's request-auth with the running engine's token
  // (specs/orvlet-engine.md, "Provider binding"); this test Host does the same.
  let authRequests = 0;
  agent.host.serverResponders.set("interaction/requestProviderRuntimeHeaders", () => {
    authRequests += 1;
    return { headersApplied: true, requestAuth: { apiKey: token } };
  });
  t.after(async () => {
    await agent.close().catch(() => undefined);
  });
  evidence.agentPid = agent.pid;

  /** A row-targeting command with the latest revision the Host saw; a stale answer waits for frames and retries. */
  const commandCas = async (type: string, sessionId: string, payload: Record<string, unknown>) => {
    await agent.host.waitFor(() => agent.host.casBase(sessionId).baseLogEpoch.length > 0, 30_000, "a conversation snapshot");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const result = await agent.host.command(type, sessionId, payload, agent.host.casBase(sessionId));
      if (result.status !== "stale") return result;
      await sleep(250);
    }
    throw new Error(`${type} stayed stale`);
  };
  const createTask = async () => {
    const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await agent.host.subscribe(sessionId);
    return sessionId;
  };
  /** Agent-step requests: streamed, with tools, keyed with this task's partition. */
  const agentSteps = () => relay.records.filter((record) => record.path.endsWith("/chat/completions") && record.stream && record.toolNames.length > 0);
  const turn = async (sessionId: string, text: string, timeoutMs = 240_000) => {
    const before = agentSteps().length;
    const ack = await agent.host.command("sendText", sessionId, { text });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    try {
      await agent.host.waitFor(
        () => agentSteps().length > before && relay.idle() && agent.host.control(sessionId)?.canStop === false,
        timeoutMs,
        `turn "${text}"`,
      );
    } catch (error) {
      const relaySummary = relay.records.map(({ promptCacheKey: _key, ...record }) => record);
      throw new Error(`${String(error)}\nrelay: ${JSON.stringify(relaySummary).slice(-6000)}\ncontrol: ${JSON.stringify(agent.host.control(sessionId))}\nrows: ${JSON.stringify(agent.host.rows(sessionId)).slice(-3000)}\nstderr: ${agent.stderr().slice(-4000)}`);
    }
    await sleep(300);
    const step = agentSteps().at(-1)!;
    assert.equal(step.status, 200, `engine answered turn "${text}"`);
    assert.ok(step.usage, `the engine reported usage for "${text}"`);
    return step;
  };
  const cached = (record: RelayRecord) => record.usage?.prompt_tokens_details?.cached_tokens;
  const debug = (sessionId: string) => agent.debug(sessionId);

  // ── Task A: first request, then a repeat of the stable prefix ──
  const taskA = await createTask();
  const a1 = await turn(taskA, "ROW1500 first question. Reply with the single word OK. /no_think");
  const a2 = await turn(taskA, "ROW1500 second question. Reply with the single word OK. /no_think");
  const keyA = a1.promptCacheKey;
  assert.match(keyA ?? "", /^orvlet-[0-9a-f]{32}$/u);
  assert.equal(a2.promptCacheKey, keyA, "the task keeps one partition key");
  assert.equal(cached(a1), 0, "a fresh partition reports no cached tokens");
  assert.ok((cached(a2) ?? 0) > 0, `the engine reported a hit on the repeat (${JSON.stringify(a2.usage)})`);
  for (const step of [a1, a2]) {
    assert.equal(step.promptCacheRetention, undefined, "retention is never sent to the engine");
    assert.equal(step.model, small);
  }

  // ── Task B: another task (another partition) with the identical first prompt ──
  const taskB = await createTask();
  const b1 = await turn(taskB, "ROW1500 first question. Reply with the single word OK. /no_think");
  assert.notEqual(b1.promptCacheKey, keyA, "another task uses another partition");
  assert.equal(b1.systemDigest, a1.systemDigest, "same system prompt");
  assert.equal(b1.toolsDigest, a1.toolsDigest, "same tools");
  assert.equal(cached(b1), 0, "an identical prompt in another partition is not a hit");

  // ── Task A: a cleared cache is a reported miss; warming restores the hit without generating ──
  await engine.request("clearCache", {});
  const a3 = await turn(taskA, "ROW1500 third question. Reply with the single word OK. /no_think");
  assert.equal(cached(a3), 0, "after a clear the engine reports 0, and the diagnostics show 0 (reported), not unknown");
  await engine.request("clearCache", {});
  const warmRaw = await agent.host.call("session/warmPromptCache", { sessionId: taskA }, 120_000);
  assert.equal(warmRaw.error, undefined, JSON.stringify(warmRaw.error));
  const warm = promptCacheWarmResultSchema.parse(warmRaw.result);
  assert.equal(warm.outcome, "warmed", JSON.stringify(warm));
  const warmRecord = relay.records.findLast((record) => record.path.endsWith("/orvlet/cache/warm"))!;
  assert.ok(warmRecord, "the warm request reached the engine");
  assert.equal(warmRecord.promptCacheKey, keyA, "warming used the task's own partition key");
  assert.equal(warmRecord.maxTokens, undefined, "no max_tokens: the route never generates");
  assert.ok(warmRecord.fields.every((field) => ["chat_template_kwargs", "cache_salt", "messages", "model", "prompt_cache_key", "tool_choice", "tools"].includes(field)), warmRecord.fields.join(","));
  assert.equal(warm.outcome === "warmed" && warm.receipt.outputTokens, 0);
  assert.ok(warm.outcome === "warmed" && warm.receipt.keptTokens > 0);
  const a4 = await turn(taskA, "ROW1500 fourth question. Reply with the single word OK. /no_think");
  assert.ok((cached(a4) ?? 0) > 0, `warming restored the hit (${JSON.stringify(a4.usage)})`);

  // ── Task A: Plan mode changes the submitted tools ──
  const planned = await commandCas("switchCollaborationMode", taskA, { mode: "plan" });
  assert.equal(planned.status, "accepted", JSON.stringify(planned));
  const a5 = await turn(taskA, "ROW1500 fifth question. Reply with the single word OK. /no_think");
  assert.ok(a5.toolsDigest !== a4.toolsDigest || a5.systemDigest !== a4.systemDigest, "plan mode changed the submitted prefix");
  const backToDefault = await commandCas("switchCollaborationMode", taskA, { mode: "build" });
  assert.equal(backToDefault.status, "accepted", JSON.stringify(backToDefault));

  // ── Task A: the serving model changes ──
  const switched = await commandCas("switchModelConfig", taskA, { provider: "orvlet-engine", model: larger, thought: "default" });
  assert.equal(switched.status, "accepted", JSON.stringify(switched));
  const a6 = await turn(taskA, "ROW1500 sixth question. Reply with the single word OK. /no_think");
  assert.equal(a6.model, larger);
  assert.equal(cached(a6), 0, "a model change starts from an empty cache");

  // ── Task A: compaction keeps the partition key ──
  const compactBefore = relay.records.length;
  const compactAck = await agent.host.command("sendText", taskA, { text: "/compact" });
  assert.equal(compactAck.status, "accepted", JSON.stringify(compactAck));
  await agent.host.waitFor(
    () => relay.records.length > compactBefore && relay.idle() && agent.host.control(taskA)?.canStop === false,
    300_000,
    "compaction",
  );
  await sleep(500);
  const compactionRequests = relay.records.slice(compactBefore).filter((record) => record.path.endsWith("/chat/completions"));
  assert.ok(compactionRequests.length > 0, "compaction sent a model request");
  assert.ok(compactionRequests.every((record) => record.promptCacheKey === keyA), "compaction used the task's own partition key");
  const a7 = await turn(taskA, "ROW1500 seventh question. Reply with the single word OK. /no_think");
  assert.equal(a7.promptCacheKey, keyA);
  assert.equal(typeof cached(a7), "number", "after compaction the engine still reports its own count");

  // ── Diagnostics: session/debug rounds match the engine's replies, request by request ──
  const roundsA = (await debug(taskA)).rounds;
  // Main-turn requests only: the compaction request shares the key and the tools but is not a turn round.
  const compactionIndexes = new Set(compactionRequests.map((record) => record.index));
  const stepsA = agentSteps().filter((record) => record.promptCacheKey === keyA && !compactionIndexes.has(record.index));
  assert.equal(roundsA.length, stepsA.length, `${roundsA.length} rounds for ${stepsA.length} agent steps`);
  roundsA.forEach((round: SessionDebugRound, index: number) => {
    const step = stepsA[index]!;
    assert.equal(round.usage.inputTokens, step.usage?.prompt_tokens, `round ${index} input`);
    assert.equal(round.usage.cachedInputTokens, cached(step), `round ${index} cached tokens are the engine's`);
    assert.equal(round.providerRequestId, step.requestId, `round ${index} names the engine's response id`);
    assert.equal(round.cacheControls?.surface, "orvlet-engine");
    assert.deepEqual(round.cacheControls?.partition, { state: "sent", carrier: "prompt_cache_key", fingerprint: fingerprint(keyA!) });
    assert.equal(round.cacheControls?.retention.state, "not_sent");
    assert.match(round.cacheControls?.retention.message ?? "", /only OpenAI's API/u);
    assert.equal(round.cacheControls?.warming, "available");
  });
  const causes = roundsA.map((round) => round.cacheMissCause ?? null);
  const roundsB = (await debug(taskB)).rounds;
  assert.equal(roundsB[0]?.usage.cachedInputTokens, 0);
  assert.notEqual(roundsB[0]?.cacheControls?.partition.state === "sent" && roundsB[0].cacheControls.partition.fingerprint, fingerprint(keyA!));

  // ── The inspector record of the last request carries the same report ──
  const lastRaw = await agent.host.call("session/lastModelRequest", { sessionId: taskA });
  const last = lastModelRequestResultSchema.parse(lastRaw.result);
  assert.ok(last.request?.cacheControls, "the inspector record carries the cache controls");
  const lines = requestCacheControlLines(last.request.cacheControls).map((line) => line.text);
  assert.ok(lines.some((line) => line.startsWith("Retention: Not sent: only OpenAI's API")), lines.join("\n"));
  assert.ok(lines.includes("Warming: available for this task's engine partition (Warm cache in Developer tools, /warm-cache in the CLI)."), lines.join("\n"));
  // The account scope the request went out under: the engine provider, no saved credential.
  assert.deepEqual(last.request.cacheControls.account, { providerId: "orvlet-engine" });
  assert.ok(last.request.requestControls?.notSent.some((item) => item.option === "promptCacheRetention"));

  // ── Task C: a provider that never reports cache use stays unknown; warming is unsupported ──
  const taskC = await createTask();
  const plainSwitch = await commandCas("switchModelConfig", taskC, { provider: "plain", model: "plain-model", thought: "default" });
  assert.equal(plainSwitch.status, "accepted", JSON.stringify(plainSwitch));
  const plainBefore = plain.requests();
  const plainAck = await agent.host.command("sendText", taskC, { text: "ROW1500 plain question" });
  assert.equal(plainAck.status, "accepted");
  await agent.host.waitFor(
    () => plain.requests() > plainBefore && agent.host.rows(taskC).some((row) => row.kind === "assistantText" && row.text === "PLAIN-OK") && agent.host.control(taskC)?.canStop === false,
    60_000,
    "plain turn",
  );
  const roundsC = (await debug(taskC)).rounds.filter((round) => round.usage.inputTokens === 4321);
  assert.equal(roundsC.length, 1);
  assert.equal(roundsC[0]!.usage.cachedInputTokens, undefined, "not reported is unknown, not zero");
  assert.equal(roundsC[0]!.hitRate, null);
  assert.equal(roundsC[0]!.cacheControls?.surface, "other");
  const plainWarm = promptCacheWarmResultSchema.parse((await agent.host.call("session/warmPromptCache", { sessionId: taskC })).result);
  assert.equal(plainWarm.outcome, "unsupported");
  const relayCountBeforeNoRequest = relay.records.length;
  const taskD = await createTask();
  const noRequest = promptCacheWarmResultSchema.parse((await agent.host.call("session/warmPromptCache", { sessionId: taskD })).result);
  assert.equal(noRequest.outcome, "no_request");
  assert.equal(relay.records.length, relayCountBeforeNoRequest, "a refused warm sends nothing");

  // ── The actual UI sections render the captured responses ──
  const debugA = await debug(taskA);
  const usageA = await agent.usage(taskA);
  const renderedA = await renderCacheMissUi(join(home.home, "row1500-a.json"), { usage: usageA, debug: debugA }, home.home);
  assert.match(renderedA.timeline, /Provider reported [\d,]+ of [\d,]+ prompt tokens read from cache\./u);
  assert.match(renderedA.timeline, /Sent: partition key \([0-9a-f]{12}\)\./u);
  assert.doesNotMatch(renderedA.timeline, /did not report cache use/u);
  const renderedC = await renderCacheMissUi(join(home.home, "row1500-c.json"), { usage: await agent.usage(taskC), debug: await debug(taskC) }, home.home);
  assert.match(renderedC.timeline, /Cache use not reported by the provider \(unknown\)\./u);
  const stats = await fetch(`http://127.0.0.1:${engine.port}/v1/cache/stats`, { headers: { authorization: `Bearer ${token}` } })
    .then((response) => response.json())
    .catch((error: unknown) => ({ error: String(error) }));

  evidence.relay = relay.records.map(({ promptCacheKey, ...record }) => ({
    ...record,
    ...(promptCacheKey ? { partitionFingerprint: fingerprint(promptCacheKey) } : {}),
  }));
  evidence.turns = Object.fromEntries(
    Object.entries({ a1, a2, b1, a3, a4, a5, a6, a7 }).map(([name, record]) => [
      name,
      { relayIndex: record.index, model: record.model, partition: fingerprint(record.promptCacheKey ?? ""), promptTokens: record.usage?.prompt_tokens, cachedTokens: cached(record), engineRequestId: record.requestId, toolsDigest: record.toolsDigest },
    ]),
  );
  evidence.warm = { result: warm, relay: { fields: warmRecord.fields, maxTokens: warmRecord.maxTokens, receipt: warmRecord.warmReceipt } };
  evidence.compaction = compactionRequests.map((record) => ({ relayIndex: record.index, partition: fingerprint(record.promptCacheKey ?? ""), toolNames: record.toolNames.length }));
  evidence.roundsA = roundsA.map((round) => ({ requestId: round.requestId, providerRequestId: round.providerRequestId, inputTokens: round.usage.inputTokens, cachedInputTokens: round.usage.cachedInputTokens ?? null, hitRate: round.hitRate, cacheMissCause: round.cacheMissCause ?? null, cacheControls: round.cacheControls }));
  evidence.likelyCauses = causes;
  evidence.roundsB = roundsB.map((round) => ({ inputTokens: round.usage.inputTokens, cachedInputTokens: round.usage.cachedInputTokens ?? null, partition: round.cacheControls?.partition }));
  evidence.roundsC = roundsC.map((round) => ({ inputTokens: round.usage.inputTokens, cachedInputTokens: round.usage.cachedInputTokens ?? null, hitRate: round.hitRate, cacheControls: round.cacheControls }));
  evidence.warmRefusals = { plain: plainWarm, noRequest };
  evidence.inspectorLines = lines;
  evidence.renderedTimelineNotes = {
    a: [...renderedA.timeline.matchAll(/(Provider reported[^<]+|Cache use not reported[^<]+|Likely cause: [^<]+)/gu)].map((match) => match[1]),
    c: [...renderedC.timeline.matchAll(/(Provider reported[^<]+|Cache use not reported[^<]+|This provider did not report[^<]+)/gu)].map((match) => match[1]),
  };
  evidence.engineCacheStats = stats;
  evidence.hostAuthRequests = authRequests;
  evidence.agentExit = await agent.close();
  evidence.finishedAt = new Date().toISOString();
  if (process.env.ORVLET_ROW1500_EVIDENCE) await writeFile(process.env.ORVLET_ROW1500_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`);
});
