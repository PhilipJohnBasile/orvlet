// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/automatic-prompt-cache-wire-row-510.test.ts
// Persistence eligibility stays runtime-only and reaches only the built-in Orvlet Engine request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

const MODEL_CONFIG = {
  enabled: true,
  properties: {
    contextWindow: 8192,
    requiresMfjsToolSchema: false,
    inputFormat: { supportsText: true },
    outputFormat: { supportsText: true },
    supportsToolCall: false,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: true,
  },
  optionSpecs: {
    maxOutputTokens: { max: 128, map: "{}" },
    reasoningLevel: { values: ["default"], map: "{}" },
  },
} as never;

async function recordedBody(providerId: string, eligible?: boolean) {
  let body: Record<string, unknown> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "recorded", type: "invalid_request_error" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          promptCacheKey: "prompt_cache_key",
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    });
    const model = adapter.createModel({
      providerId,
      modelId: "local-model",
      providerConfig: created.config,
      modelConfig: MODEL_CONFIG,
      options: { maxOutputTokens: 32, reasoningLevel: "default" },
    });
    const context = {
      promptCacheScope: "session-row-510",
      ...(eligible === undefined ? {} : { cachePersistenceAllowed: eligible }),
    } as never;
    await runWithModelInvocationContext(context, async () => {
      try {
        for await (const _event of model.streamText({
          messages: [{ role: "user", content: "A private cache eligibility fixture." }],
        } as never)) {
          // Drain the deliberately refused fixture request after recording its body.
        }
      } catch {
        // The local fixture server deliberately refuses the request after recording its body.
      }
    });
    assert.ok(body, "the request reached the local fixture endpoint");
    return body;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("only an eligible built-in Orvlet Engine request carries the private persistence signal", async () => {
  const eligibleEngine = await recordedBody("orvlet-engine", true);
  assert.equal(eligibleEngine.orvlet_prompt_cache_eligible, true);
  assert.equal(typeof eligibleEngine.orvlet_prompt_cache_eligible, "boolean");
  assert.equal(typeof eligibleEngine.prompt_cache_key, "string");

  const temporaryEngine = await recordedBody("orvlet-engine", false);
  assert.equal(temporaryEngine.orvlet_prompt_cache_eligible, false);
  const noRuntimeMarker = await recordedBody("orvlet-engine");
  assert.equal(noRuntimeMarker.orvlet_prompt_cache_eligible, false);

  const configuredLocalProvider = await recordedBody("user-local", true);
  assert.equal("orvlet_prompt_cache_eligible" in configuredLocalProvider, false,
    "a private engine flag is never sent to another provider, even at a local endpoint");
});
