import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../packages/provider/src/index.ts";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "../apps/orvlet-cli/packages/core/src/runtime/methods/model-runtime-headers.ts";
import { createProviderRuntimeHeadersPort } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/provider-runtime-headers.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { orvletProviderRuntimeHeadersRequestParamsSchema } from "../packages/shared/src/index.ts";

test("the actual adapter resolves private credentials per request without publishing them", { timeout: 20_000 }, async () => {
  const seen: Array<{ authorization: string | undefined; custom: string | string[] | undefined }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({ authorization: request.headers.authorization, custom: request.headers["x-custom"] });
    const base = { id: "synthetic-response", model: "qa-model", created: 1 };
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Synthetic streamed answer" }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Synthetic answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const config = createRegistryProviderConfig(new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ credentialRef: "provider:11111111-1111-4111-8111-111111111111", hasApiKey: true }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, headerNames: ["X-Custom"] }),
    }));
    assert.equal(config.ok, true);
    if (!config.ok) throw new Error("Invalid test provider");
    const status: unknown[] = [];
    const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 }, statusSink: { publish: async (event) => { status.push(event); } } });
    const options = {
      providerId: "qa-provider", modelId: "qa-model", providerConfig: config.config,
      modelConfig: {
        enabled: true,
        properties: { contextWindow: 8192, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
        optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
      } as never,
      options: { maxOutputTokens: 64, reasoningLevel: "off" },
    };
    let resolutions = 0;
    const model = adapter.createModel({ ...options, requestDependencies: { requestAuth: { source: {
      resolve: async (input) => {
        assert.equal(input.providerId, "qa-provider");
        assert.equal(input.modelId, "qa-model");
        resolutions++;
        return { apiKey: `synthetic-key-${resolutions}`, headers: { "X-Custom": `synthetic-header-${resolutions}` } };
      },
    } } } });
    const input = { messages: [{ role: "user", content: "Hello" }] } as never;
    await model.generateText(input);
    const events = [];
    for await (const event of model.streamText(input)) events.push(event);
    assert.ok(events.length > 0);
    assert.equal(resolutions, 2);
    assert.deepEqual(seen, [
      { authorization: "Bearer synthetic-key-1", custom: "synthetic-header-1" },
      { authorization: "Bearer synthetic-key-2", custom: "synthetic-header-2" },
    ]);
    const hostProvider = { config: config.config };
    const hostModel = { config: { enabled: true } };
    const hostResolve = createProviderRequestAuthResolver({
      start: async () => {},
      registry: { getProvider: () => hostProvider, getModel: () => hostModel } as never,
      credentialStore: { load: async () => JSON.stringify({ schemaVersion: 1, providerId: "qa-provider", apiKey: "synthetic-key-host", headers: { "X-Custom": "synthetic-header-host", "X-Empty": "" } }) },
    });
    const port = createProviderRuntimeHeadersPort({
      deps: { requiresProviderRequestAuth: () => true },
      requestClient: async (_method: string, params: unknown, schema: { parse(value: unknown): unknown }) => {
        const parsed = orvletProviderRuntimeHeadersRequestParamsSchema.parse(params);
        assert.deepEqual(parsed.credentialBinding, {
          credentialRef: config.config.access.credentialRef,
          apiType: config.config.api.type,
          baseUrl: config.config.api.baseUrl,
        });
        return schema.parse(await hostResolve(parsed));
      },
    } as never, { workspaceKey: "/qa", workspacePath: "/qa" });
    const hostedModel = adapter.createModel(options);
    const refresh = createRefreshRuntimeHeadersBeforeModelAttempt({ providerRuntimeHeadersPort: port, sessionId: "qa-session" } as never, {
      model: hostedModel, traceContext: { traceId: "qa-trace" } as never,
    });
    await runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt: refresh }, () => hostedModel.generateText(input));
    assert.deepEqual(seen[2], { authorization: "Bearer synthetic-key-host", custom: "synthetic-header-host" });
    assert.equal(JSON.stringify(status).includes("synthetic-key-"), false);
    assert.equal(JSON.stringify(status).includes("synthetic-header-"), false);
    assert.equal(config.config.access.apiKey, undefined);
    assert.equal(config.config.api.headers, undefined);
    const missing = adapter.createModel({ ...options, requestDependencies: { requestAuth: {} } });
    await assert.rejects(missing.generateText(input), /authentication is unavailable/);
    await assert.rejects(async () => hostedModel.generateText(input), /authentication is unavailable/);
    const removedProviderRefresh = createRefreshRuntimeHeadersBeforeModelAttempt({
      providerRuntimeHeadersPort: { shouldRefreshBeforeModelRequest: () => false },
    } as never, { model: hostedModel, traceContext: {} as never });
    assert.equal(removedProviderRefresh, undefined);
    await assert.rejects(async () => runWithModelInvocationContext({
      refreshRuntimeHeadersBeforeAttempt: removedProviderRefresh,
    }, () => hostedModel.generateText(input)), /authentication is unavailable/);
    await assert.rejects(async () => runWithModelInvocationContext({
      refreshRuntimeHeadersBeforeAttempt: async () => ({ headersApplied: true }),
    }, () => hostedModel.generateText(input)), /authentication is unavailable/);
    await assert.rejects(async () => {
      for await (const _event of hostedModel.streamText(input)) { /* Drain until the missing credential is rejected. */ }
    }, /authentication is unavailable/);
    assert.equal(seen.length, 3, "Missing credentials must fail before network I/O");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
