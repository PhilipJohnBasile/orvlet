// Run with: pnpm exec tsx --test tests/engine-build-provider-serving-row1627.test.ts
// Row 1627 (specs/agent-built-inference-engines.md, "Structured output and engine switching through the
// provider"): a served engine registered by the Host's provider registration is an ordinary personal
// OpenAI-compatible provider. Its model, built by the production adapter from the provider settings
// registry, refuses structured output before any request, and re-serving switches the same provider
// to the new endpoint. A scripted loopback server stands in for the engine; the real-engine part runs
// only with ORVLET_ENGINE_TEST_BINARY and ORVLET_ENGINE_TEST_QWEN3_DIR.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { ProviderCredentialStore } from "@orvlet/provider-node";
// The built contracts, the same module instance the adapter resolves for its invocation context.
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { orvletProviderRuntimeHeadersRequestParamsSchema } from "../packages/shared/src/orvlet-protocol/index.ts";
import { resolveWorkspaceKey } from "../packages/shared/src/task-realtime-core.ts";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/index.ts";
import { createEngineBuildProviders } from "../packages/services/src/engine-builds/adapters/engineBuildProviderRegistration.ts";
import { createEngineBuildService } from "../packages/services/src/engine-builds/adapters/createEngineBuildService.ts";
import { createProviderConfigRuntime } from "../packages/services/src/model-provider/providerConfigRuntime.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { ProviderRuntime } from "../packages/services/src/model-provider/providerRuntime.ts";

const builtin = join(process.cwd(), "config/provider/orvlet-builtin.json");
const PROVIDER_NAME = "Engine build run-abc";

interface Hit { path: string; authorization: string | undefined; body: Record<string, unknown> }

async function scriptedEngine(reply: string) {
  const hits: Hit[] = [];
  const server: Server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
    request.on("end", () => {
      const body = JSON.parse(text || "{}") as Record<string, unknown>;
      hits.push({ path: request.url ?? "", authorization: request.headers.authorization, body });
      const base = { id: "scripted", created: 1, model: String(body.model ?? "m") };
      if (body.stream) {
        const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(chunk({ role: "assistant", content: reply }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: reply } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const close = () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  return { baseUrl, hits, close };
}

async function openProviders() {
  const dir = await mkdtemp(join(tmpdir(), "engine-build-provider-"));
  // An in-memory credential store stands in for the operating system keychain.
  const secrets = new Map<string, string>();
  const credentialStore: ProviderCredentialStore = {
    async load(key) { return secrets.get(key) ?? null; },
    async save(key, value) { secrets.set(key, value); },
    async delete(key) { secrets.delete(key); },
  };
  const runtime = new ProviderRuntime({
    configRuntime: createProviderConfigRuntime({ credentialStore, orvletBuiltinFilePath: builtin, personalFilePath: join(dir, "provider_config.json"), personalPollingIntervalMs: false, watch: false }),
  });
  await runtime.start();
  const providers = createEngineBuildProviders(runtime.providerSettings);
  const resolveAuth = createProviderRequestAuthResolver({ start: () => runtime.start(), registry: runtime.registryService, credentialStore });
  return { runtime, providers, resolveAuth, dispose: async () => { runtime.dispose(); await rm(dir, { recursive: true, force: true }); } };
}

/** The model the agent runtime builds for a provider/model pair: the production adapter over the live registry. */
async function agentModel(env: { runtime: ProviderRuntime; resolveAuth: ReturnType<typeof createProviderRequestAuthResolver> }, providerId: string, modelId: string) {
  const { runtime } = env;
  await runtime.registryService.refresh();
  const provider = runtime.registryService.getProvider(providerId);
  const registryModel = runtime.registryService.getModel(providerId, modelId);
  assert.ok(provider && registryModel, "the registered provider and model are in the registry");
  const adapter = new AiSdkModelAdapter({ retry: { maxAttempts: 1 } });
  const workspacePath = process.cwd();
  const workspace = { workspacePath, workspaceKey: resolveWorkspaceKey({ workspacePath }) };
  const model = adapter.createModel({
    providerId: provider.providerId, providerTemplateId: provider.templateId, modelId: registryModel.modelId,
    providerConfig: provider.config, modelConfig: registryModel.config, options: { reasoningLevel: "default" },
  } as never);
  // The production request-auth path: the Host resolver supplies the saved key as request-local auth.
  const refreshRuntimeHeadersBeforeAttempt = async (input: { credentialBinding?: unknown; providerId: string; modelId: string }) =>
    env.resolveAuth(orvletProviderRuntimeHeadersRequestParamsSchema.parse({
      requestId: "engine-build-provider", sessionId: "engine-build-session", workspace,
      modelSelection: { providerId: input.providerId, modelId: input.modelId }, providerId: input.providerId,
      credentialBinding: input.credentialBinding, reason: "model-request",
    }));
  return {
    generateText: (request: never) => runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt } as never, () => model.generateText(request)),
  };
}

const ask = (model: { generateText(request: never): Promise<{ text?: string }> }, extra: Record<string, unknown> = {}) =>
  model.generateText({ messages: [{ role: "user", content: "Say hello." }], options: { maxOutputTokens: 64 }, ...extra } as never);

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

async function exercise(label: string, env: Parameters<typeof agentModel>[0], providerId: string, modelId: string, engine: { baseUrl: string; hits: Hit[] }, apiKey: string) {
  const model = await agentModel(env, providerId, modelId);
  const before = engine.hits.length;
  await assert.rejects(() => ask(model as never, { responseJsonSchema: SCHEMA }), /Model does not support structured output/, `${label}: structured output refused`);
  assert.equal(engine.hits.length, before, `${label}: the refusal sends nothing to the engine`);
  const result = await ask(model as never);
  assert.ok(result, `${label}: plain request answered`);
  assert.equal(engine.hits.length, before + 1, `${label}: one plain request reached the engine`);
  const hit = engine.hits[engine.hits.length - 1]!;
  assert.equal(hit.path, new URL(`${engine.baseUrl}/chat/completions`).pathname);
  assert.equal(hit.authorization, `Bearer ${apiKey}`);
  assert.equal(hit.body.model, modelId);
  return result;
}

test("a registered engine provider refuses structured output and answers plain requests", async () => {
  const env = await openProviders();
  const engine = await scriptedEngine("hello from the engine");
  try {
    const registered = await env.providers.register({ providerName: PROVIDER_NAME, baseUrl: engine.baseUrl, apiKey: "token-one", modelId: "served-model", contextTokens: 4096, createIfMissing: true });
    assert.ok(registered);
    const result = await exercise("scripted", env, registered.providerId, "served-model", engine, "token-one");
    assert.match(JSON.stringify(result), /hello from the engine/);
  } finally { await engine.close(); await env.dispose(); }
});

test("serving again switches the same provider to the new endpoint", async () => {
  const env = await openProviders();
  const first = await scriptedEngine("first engine");
  const second = await scriptedEngine("second engine");
  try {
    const one = await env.providers.register({ providerName: PROVIDER_NAME, baseUrl: first.baseUrl, apiKey: "token-one", modelId: "served-model", contextTokens: 4096, createIfMissing: true });
    assert.ok(one);
    await exercise("first", env, one.providerId, "served-model", first, "token-one");
    assert.equal(await env.providers.register({ providerName: "Engine build other", baseUrl: second.baseUrl, apiKey: "x", modelId: "m", createIfMissing: false }), null);

    const two = await env.providers.register({ providerName: PROVIDER_NAME, baseUrl: second.baseUrl, apiKey: "token-two", modelId: "served-model-2", contextTokens: 4096, createIfMissing: false });
    assert.deepEqual(two, one, "the same providerId is returned");
    assert.deepEqual(await env.providers.find(PROVIDER_NAME), one);
    const firstCount = first.hits.length;
    await exercise("second", env, one.providerId, "served-model-2", second, "token-two");
    assert.equal(first.hits.length, firstCount, "the first engine receives nothing after switching");

    await first.close();
    await exercise("second after first closed", env, one.providerId, "served-model-2", second, "token-two");
    assert.equal(first.hits.length, firstCount);
  } finally { await first.close().catch(() => undefined); await second.close(); await env.dispose(); }
});

const execFileAsync = promisify(execFile);
const realBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const realModel = process.env.ORVLET_ENGINE_TEST_QWEN3_DIR?.trim();

test("real Orvlet Engine: provider refuses structured output, answers, and switches engines", { timeout: 1_800_000 }, async (t) => {
  if (!realBinary || !realModel) { t.skip("Set ORVLET_ENGINE_TEST_BINARY and ORVLET_ENGINE_TEST_QWEN3_DIR to run against a real engine."); return; }
  const store = await mkdtemp(join(tmpdir(), "engine-build-real-store-"));
  const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), engineBinary: realBinary, model: realModel };
  const env = await openProviders();
  let served: Awaited<ReturnType<Awaited<ReturnType<typeof createEngineBuildService>>["serveSelected"]>> | undefined;
  try {
    const service = await createEngineBuildService({ root: store });
    const created = await service.createRun({
      workspacePath: process.cwd(), modelPath: realModel, engineBinary: realBinary, requestedBy: "user",
      workloads: [{ id: "short", prompt: "Name one primary color. /no_think", maxTokens: 16, repetitions: 2, warmups: 0, concurrency: 1, mode: "resident" }],
      criteria: { exactness: "drift", maxDriftFraction: 1, requireRepeatable: false, maxPeakMemoryBytes: 512 * 2 ** 30, minDecodeFractionOfBaseline: 0 },
      budgets: { maxCandidates: 3, maxAttempts: 8, attemptDeadlineSeconds: 600, allowDownloads: false, allowPaidModels: false },
      baselineProfile: {},
    } as never);
    const runId = created.run.runId;
    const baseline = await service.evaluate(runId, "baseline");
    assert.equal(baseline.attempt.status, "passed");
    const second = await service.proposeCandidate(runId, { author: "agent:claude", rationale: "Chunked prefill.", profile: { prefillChunk: 256 }, techniques: ["chunked-prefill"], rejectedAlternatives: [] } as never);
    assert.equal((await service.evaluate(runId, second.candidateId)).attempt.status, "passed");
    for (const id of ["baseline", second.candidateId]) await service.seal(runId, id);

    const serveAndRegister = async (candidateId: string, createIfMissing: boolean) => {
      await service.select(runId, candidateId, "user");
      const handle = await service.serveSelected(runId);
      const registered = await env.providers.register({ providerName: PROVIDER_NAME, baseUrl: handle.baseUrl, apiKey: handle.token, modelId: handle.modelId, createIfMissing });
      assert.ok(registered);
      return { handle, registered };
    };
    const probe = async (providerId: string, handle: { modelId: string }) => {
      const model = await agentModel(env, providerId, handle.modelId);
      await assert.rejects(() => ask(model as never, { responseJsonSchema: SCHEMA }), /Model does not support structured output/);
      const answer = await ask(model as never);
      assert.ok(answer);
      return answer;
    };

    const one = await serveAndRegister("baseline", true);
    served = one.handle;
    const firstAnswer = await probe(one.registered.providerId, one.handle);
    evidence.first = { candidateId: "baseline", baseUrl: one.handle.baseUrl, modelId: one.handle.modelId, providerId: one.registered.providerId,
      structuredOutput: "refused: Model does not support structured output", answer: String(JSON.stringify(firstAnswer)).slice(0, 400) };
    const oldBase = one.handle.baseUrl;
    await one.handle.stop();
    served = undefined;

    const two = await serveAndRegister(second.candidateId, false);
    served = two.handle;
    assert.equal(two.registered.providerId, one.registered.providerId);
    assert.notEqual(two.handle.baseUrl, oldBase);
    const secondAnswer = await probe(two.registered.providerId, two.handle);
    await assert.rejects(() => fetch(`${oldBase}/models`), "the old endpoint refuses connections");
    evidence.second = { candidateId: second.candidateId, profile: second.profile, baseUrl: two.handle.baseUrl, modelId: two.handle.modelId,
      providerId: two.registered.providerId, sameProvider: two.registered.providerId === one.registered.providerId,
      structuredOutput: "refused: Model does not support structured output", answer: String(JSON.stringify(secondAnswer)).slice(0, 400),
      previousEndpointRefusesConnections: true };
    await two.handle.stop();
    served = undefined;
    evidence.passed = true;
  } finally {
    await served?.stop().catch(() => undefined);
    await env.dispose();
    // Sealed packages are read-only by design; make them writable only to delete this disposable store.
    await execFileAsync("/bin/chmod", ["-R", "u+w", store]).catch(() => undefined);
    await rm(store, { recursive: true, force: true });
    if (process.env.ORVLET_RECEIPT_OUT) {
      evidence.finishedAt = new Date().toISOString();
      await writeFile(process.env.ORVLET_RECEIPT_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
    }
  }
});
