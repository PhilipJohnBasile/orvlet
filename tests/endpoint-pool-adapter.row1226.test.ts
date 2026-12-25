// Run with: pnpm exec tsx --test tests/endpoint-pool-adapter.row1226.test.ts
// specs/ollama-endpoint-pools.md "Pool routing" through the real model adapter: two loopback
// OpenAI-compatible servers, the real Host resolver and the real pool state. The agent follows the
// pooled endpoint, keeps a request's endpoint across its own retries, reports one outcome per lease
// and never replays a failed prompt on another endpoint.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { ModelRetryBudget, runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { createEndpointLeaseScope } from "../apps/orvlet-cli/packages/adapters/src/model/endpoint-lease-scope.ts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { ProviderEndpointPoolState } from "../packages/services/src/model-provider/providerEndpointPool.v153Row1226.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletProviderEndpointLeaseReleasedSchema,
  type OrvletProviderEndpointLeaseReleased,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";

const REF_A = "provider:33333333-3333-4333-8333-333333333333";
const REF_B = "provider:44444444-4444-4444-8444-444444444444";
const KEY_A = "synthetic-pool-key-A-000000000001";
const KEY_B = "synthetic-pool-key-B-000000000002";

interface Hit { authorization?: string; model: string; prompt: string }
interface Endpoint { baseUrl: string; hits: Hit[]; server: Server; mode: { status: number; holdMs: number } }

async function startEndpoint(): Promise<Endpoint> {
  const hits: Hit[] = [];
  const mode = { status: 200, holdMs: 0 };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { model?: string; messages?: Array<{ content?: string }> };
    hits.push({ authorization: request.headers.authorization, model: body.model ?? "", prompt: body.messages?.at(-1)?.content ?? "" });
    // A held answer ends early when the test closes the connection, so no timer outlives the server.
    if (mode.holdMs) {
      await new Promise<void>((resolve) => {
        const hold = setTimeout(resolve, mode.holdMs);
        request.socket.once("close", () => (clearTimeout(hold), resolve()));
      });
      if (request.socket.destroyed) return;
    }
    if (mode.status !== 200) {
      response.writeHead(mode.status, { "content-type": "application/json", ...(mode.status === 429 ? { "retry-after": "3" } : {}) });
      response.end(JSON.stringify({ error: { message: "synthetic failure" } }));
      return;
    }
    const base = { id: "chatcmpl-fixture", model: "pool-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: `ok:${request.socket.localPort}` }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, hits, server, mode };
}

function host(a: Endpoint, b: Endpoint) {
  const providers: Record<string, unknown> = {
    a: { config: { access: { credentialRef: REF_A, endpointPool: { providerIds: ["b"] } }, api: { type: "openai-chat-completions", baseUrl: a.baseUrl } } },
    b: { config: { access: { credentialRef: REF_B }, api: { type: "openai-chat-completions", baseUrl: b.baseUrl } } },
  };
  const pools = new ProviderEndpointPoolState();
  const modelA = { config: { enabled: true } };
  const modelB = { config: { enabled: true } };
  const requests: OrvletProviderRuntimeHeadersRequestParams[] = [];
  const releases: OrvletProviderEndpointLeaseReleased[] = [];
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => providers[id],
      getModel: (providerId: string, modelId: string) =>
        modelId !== "pool-model" ? undefined : providerId === "a" ? modelA : providerId === "b" ? modelB : undefined,
    } as never,
    credentialStore: {
      load: async (ref: string) =>
        ref === REF_A ? JSON.stringify({ schemaVersion: 1, providerId: "a", apiKey: KEY_A })
          : ref === REF_B ? JSON.stringify({ schemaVersion: 1, providerId: "b", apiKey: KEY_B }) : null,
    },
    endpointPools: pools,
  });
  const workspace = { workspaceKey: "/qa", workspacePath: "/qa" };
  const refreshRuntimeHeadersBeforeAttempt = async (input: {
    credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"];
    endpointLease?: { leaseId: string };
    providerId: string; modelId: string;
  }) => {
    const request = orvletProviderRuntimeHeadersRequestParamsSchema.parse({
      requestId: `r${requests.length}`, sessionId: "s", reason: "model-request", workspace,
      providerId: input.providerId, modelSelection: { providerId: input.providerId, modelId: input.modelId },
      ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
      ...(input.endpointLease ? { endpointLease: input.endpointLease } : {}),
    });
    requests.push(request);
    const response = await resolve(request);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
    return response;
  };
  // The agent's notification, validated like orvletAgentService does, applied to the real pool.
  const releaseEndpointLease = async (input: { providerId: string; leaseId: string; outcome: string; retryAfterMs?: number }) => {
    const released = orvletProviderEndpointLeaseReleasedSchema.parse({ sessionId: "s", workspace, ...input });
    releases.push(released);
    pools.release({ poolId: released.providerId, leaseId: released.leaseId, outcome: released.outcome, ...(released.retryAfterMs === undefined ? {} : { retryAfterMs: released.retryAfterMs }) });
  };
  return { pools, requests, releases, context: { refreshRuntimeHeadersBeforeAttempt, releaseEndpointLease } };
}

function createModel(baseUrl: string, maxAttempts = 1) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ credentialRef: REF_A, hasApiKey: true, endpointPool: { providerIds: ["b"] } }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: "a", modelId: "pool-model", providerConfig: registry.config,
    modelConfig: {
      enabled: true,
      properties: { contextWindow: 8192, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
      optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

async function drain(model: ReturnType<typeof createModel>, context: Record<string, unknown>, prompt: string, signal?: AbortSignal) {
  let text = "";
  await runWithModelInvocationContext({ modelRetryBudget: ModelRetryBudget.Single, ...context } as never, async () => {
    for await (const event of model.streamText({ messages: [{ role: "user", content: prompt }], abortSignal: signal } as never)) {
      const e = event as { type?: string; text?: string; delta?: string };
      if (e.type === "text-delta") text += e.text ?? e.delta ?? "";
    }
  });
  return text;
}

test("concurrent requests go to the least-busy endpoint with that endpoint's own key, and each lease is released once", { timeout: 30_000 }, async () => {
  const a = await startEndpoint();
  const b = await startEndpoint();
  try {
    const h = host(a, b);
    const model = createModel(a.baseUrl);
    a.mode.holdMs = 1_500;
    const first = drain(model, h.context, "first");
    await new Promise((resolve) => setTimeout(resolve, 400));
    const second = await drain(model, h.context, "second");
    await first;
    assert.deepEqual(a.hits.map((hit) => hit.prompt), ["first"]);
    assert.deepEqual(b.hits.map((hit) => hit.prompt), ["second"]);
    assert.equal(a.hits[0]!.authorization, `Bearer ${KEY_A}`);
    assert.equal(b.hits[0]!.authorization, `Bearer ${KEY_B}`);
    assert.equal(b.hits[0]!.model, "pool-model", "the same model identifier");
    assert.equal(typeof second, "string");
    assert.deepEqual(h.releases.map((release) => [release.providerId, release.outcome]), [["a", "success"], ["a", "success"]]);
    assert.equal(new Set(h.releases.map((release) => release.leaseId)).size, 2);
    assert.equal(h.pools.inFlightCount("a", "a"), 0);
    assert.equal(h.pools.inFlightCount("a", "b"), 0);
    // Both endpoints idle: the next request takes the primary again (stable configured order).
    await drain(model, h.context, "third");
    assert.deepEqual(a.hits.map((hit) => hit.prompt), ["first", "third"]);
  } finally {
    a.server.closeAllConnections(); a.server.close(); b.server.closeAllConnections(); b.server.close();
  }
});

test("a later attempt of the same logical request names the lease it holds; a new request does not", async () => {
  const seen: Array<{ leaseId?: string }> = [];
  let attempts = 0;
  const releases: unknown[] = [];
  const request = {
    messages: [],
    refreshRuntimeHeadersBeforeAttempt: async (input: { endpointLease?: { leaseId: string } }) => {
      seen.push((input.endpointLease ? { leaseId: input.endpointLease.leaseId } : {}));
      attempts += 1;
      return { headersApplied: true, requestAuth: {}, endpointLease: { leaseId: "lease-x", endpointId: "b", poolSize: 2 } };
    },
    releaseEndpointLease: async (input: unknown) => { releases.push(input); },
  } as never;
  const scope = createEndpointLeaseScope(request, "a");
  await scope.request.refreshRuntimeHeadersBeforeAttempt!({ attempt: 1, providerId: "a", modelId: "pool-model" });
  await scope.request.refreshRuntimeHeadersBeforeAttempt!({ attempt: 2, providerId: "a", modelId: "pool-model" });
  assert.deepEqual(seen, [{}, { leaseId: "lease-x" }]);
  await scope.finish(Object.assign(new Error("boom"), { statusCode: 503 }));
  await scope.finish();
  assert.deepEqual(releases, [{ providerId: "a", leaseId: "lease-x", outcome: "transient-failure" }]);
  assert.equal(attempts, 2);
  // A fresh logical request starts without a lease.
  const next = createEndpointLeaseScope(request, "a");
  await next.request.refreshRuntimeHeadersBeforeAttempt!({ attempt: 1, providerId: "a", modelId: "pool-model" });
  assert.deepEqual(seen.at(-1), {});
});

test("a failing endpoint fails the request without a replay elsewhere, and the outcome cools it down", { timeout: 30_000 }, async () => {
  const a = await startEndpoint();
  const b = await startEndpoint();
  try {
    const h = host(a, b);
    const model = createModel(a.baseUrl);
    a.mode.holdMs = 1_500;
    const busy = drain(model, h.context, "busy");
    await new Promise((resolve) => setTimeout(resolve, 400));
    b.mode.status = 500;
    await assert.rejects(drain(model, h.context, "doomed"));
    await busy;
    // b failed the request; a never saw "doomed".
    assert.deepEqual(b.hits.map((hit) => hit.prompt), ["doomed"]);
    assert.deepEqual(a.hits.map((hit) => hit.prompt), ["busy"]);
    const failed = h.releases.find((release) => release.outcome !== "success");
    assert.equal(failed?.outcome, "transient-failure");
    assert.equal(h.releases.filter((release) => release.leaseId === failed!.leaseId).length, 1, "released exactly once");
    assert.equal(h.pools.isHealthy("a", "b"), false, "b is cooling down");
    // A later, distinct request avoids b while it cools down.
    b.mode.status = 200;
    await drain(model, h.context, "after");
    assert.deepEqual(a.hits.map((hit) => hit.prompt), ["busy", "after"]);
  } finally {
    a.server.closeAllConnections(); a.server.close(); b.server.closeAllConnections(); b.server.close();
  }
});

test("a cancelled stream releases its lease as cancelled and leaves the endpoint healthy", { timeout: 30_000 }, async () => {
  const a = await startEndpoint();
  const b = await startEndpoint();
  try {
    const h = host(a, b);
    const model = createModel(a.baseUrl);
    a.mode.holdMs = 5_000;
    const controller = new AbortController();
    const pending = drain(model, h.context, "cancel-me", controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    await assert.rejects(pending);
    assert.deepEqual(h.releases.map((release) => release.outcome), ["cancelled"]);
    assert.equal(h.pools.inFlightCount("a", "a"), 0);
    assert.equal(h.pools.isHealthy("a", "a"), true);
  } finally {
    a.server.closeAllConnections(); a.server.close(); b.server.closeAllConnections(); b.server.close();
  }
});
