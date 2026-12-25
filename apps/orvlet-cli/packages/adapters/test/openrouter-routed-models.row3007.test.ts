// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openrouter-routed-models.row3007.test.ts
// Row 3007 (specs/openrouter-provider.md): OpenRouter works as a user-configured provider on the Chat Completions format. The
// model id the user chooses reaches the wire unchanged, the reasoning effort goes out in OpenRouter's `reasoning` object, tools
// keep the function shape, nothing but the user's own key is sent, and its refusals read plainly. A recording transport stands
// in for the network: no key, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

const BASE_URL = "https://openrouter.ai/api/v1";
// The routed and preview models the row names; the ids are what a user pastes from OpenRouter's model page.
const MODELS = [
  "openrouter/fusion",
  "sakana/fugu",
  "openrouter/ox-alpha",
  "openrouter/hunter-alpha",
  "openrouter/healer-alpha",
  "openrouter/pony-alpha",
  "openrouter/aurora-alpha",
  "openrouter/sherlock-dash-alpha",
  "openrouter/polaris-alpha:free",
];
const TOOLS = [
  {
    name: "Read",
    description: "Reads a file.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"], additionalProperties: false },
  },
];

function modelConfig() {
  return {
    enabled: true,
    properties: {
      contextWindow: 200_000,
      requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
    },
    optionSpecs: {
      maxOutputTokens: { max: 4096, map: "{}" },
      reasoningLevel: { values: ["high"], map: '{"reasoning": {"effort": reasoningLevel}}' },
    },
  } as never;
}

function provider() {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "synthetic-row3007-key" }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: BASE_URL }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}

async function turn(modelId: string, reply: () => Response) {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((value, key) => (headers[key.toLowerCase()] = value));
    seen.push({ url: String(input instanceof Request ? input.url : input), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return reply();
  }) as typeof globalThis.fetch;
  const adapter = new AiSdkModelAdapter({ env: {}, transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const model = adapter.createModel({
    providerId: "openrouter-user",
    modelId,
    providerConfig: provider(),
    modelConfig: modelConfig(),
    options: { maxOutputTokens: 64, reasoningLevel: "high" },
  });
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: `s-${modelId}` } }, async () => {
    try {
      for await (const _event of model.streamText({ messages: [{ role: "user", content: "Read package.json." }], tools: TOOLS } as never)) {
        // Drain: the recording transport answers with the scripted reply.
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { seen, error };
}

const refuse = (status: number, message: string) => () =>
  new Response(JSON.stringify({ error: { message, code: status } }), { status, headers: { "content-type": "application/json" } });

for (const modelId of MODELS) {
  test(`${modelId}: the chosen id, the reasoning effort and the tool reach OpenRouter unchanged`, async () => {
    const { seen } = await turn(modelId, refuse(400, "recorded"));
    assert.ok(seen.length >= 1, "a request was sent");
    const request = seen[0]!;
    assert.equal(request.url, `${BASE_URL}/chat/completions`);
    assert.equal(request.body.model, modelId, "the id the user chose is sent as written");
    assert.deepEqual(request.body.reasoning, { effort: "high" });
    const tools = request.body.tools as Array<{ type: string; function: { name: string; parameters: { properties: unknown } } }>;
    assert.equal(tools[0]!.type, "function");
    assert.equal(tools[0]!.function.name, "Read");
    assert.ok(tools[0]!.function.parameters.properties);
    assert.equal(request.headers.authorization, "Bearer synthetic-row3007-key");
    for (const name of ["http-referer", "x-title", "x-openrouter-title"]) {
      assert.equal(request.headers[name], undefined, `${name} is not sent: nothing goes out beyond the user's setup`);
    }
  });
}

for (const [status, vendorMessage, expected] of [
  [401, "No auth credentials found", /auth|credentials/iu],
  [402, "Insufficient credits. Add more using https://openrouter.ai/credits", /credit|payment|quota|billing|insufficient/iu],
  [404, "No endpoints found for openrouter/ox-alpha", /not found|no endpoints|404|unknown model|unavailable/iu],
  [429, "Rate limit exceeded: free-models-per-day", /rate limit|too many|limit/iu],
] as const) {
  test(`an OpenRouter ${status} reads plainly`, async () => {
    const { error } = await turn("openrouter/ox-alpha", refuse(status, vendorMessage));
    assert.notEqual(error, undefined, "the refused request surfaces as an error");
    const text = error instanceof Error ? error.message : String(error);
    assert.doesNotMatch(text, /\[object Object\]|undefined|synthetic-row3007-key/u, text);
    assert.match(text, expected, text);
  });
}
