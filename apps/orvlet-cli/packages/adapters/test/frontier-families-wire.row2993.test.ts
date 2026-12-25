// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/frontier-families-wire.row2993.test.ts
// Row 2993 (specs/frontier-family-parameters.md): for each current closed model family, the request the real model adapter
// sends through a user-configured provider carries the family's reasoning-effort setting and its tools in the right wire
// shape, and a vendor error reaches the user plainly. A recording transport stands in for the network: no key, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig, type ProviderApiType } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

const TOOLS = [
  {
    name: "Read",
    description: "Reads a file.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"], additionalProperties: false },
  },
];

interface Family {
  readonly family: string;
  readonly modelId: string;
  readonly apiType: ProviderApiType;
  readonly baseUrl: string;
  /** The option map a user writes for this family's reasoning effort (specs/frontier-family-parameters.md). */
  readonly map: string;
  readonly level: string;
  /** Reads the effort the request carries. */
  readonly effort: (body: Record<string, unknown>) => unknown;
}

const record = (value: unknown) => value as Record<string, unknown>;

const FAMILIES: readonly Family[] = [
  { family: "GPT-5.x and 6.x", modelId: "gpt-5.5", apiType: "openai-responses", baseUrl: "https://api.openai.example/v1",
    map: '{"reasoning": {"effort": reasoningLevel}}', level: "high", effort: (b) => record(b.reasoning).effort },
  { family: "Claude 4.x and 5.x including Fable", modelId: "claude-fable-5-1", apiType: "anthropic-messages", baseUrl: "https://api.anthropic.example/v1",
    map: '{"thinking": {"type": "adaptive"}, "output_config": {"effort": reasoningLevel}}', level: "high", effort: (b) => record(b.output_config).effort },
  { family: "Gemini 3.x and 4", modelId: "gemini-3-pro", apiType: "openai-chat-completions", baseUrl: "https://gemini.example/v1beta/openai",
    map: '{"reasoning_effort": reasoningLevel}', level: "high", effort: (b) => b.reasoning_effort },
  { family: "Kimi K3.x", modelId: "kimi-k3", apiType: "openai-chat-completions", baseUrl: "https://kimi.example/v1",
    map: '{"thinking": {"type": reasoningLevel}}', level: "enabled", effort: (b) => record(b.thinking).type },
  { family: "Qwen Max and Plus", modelId: "qwen-max", apiType: "openai-chat-completions", baseUrl: "https://qwen.example/compatible-mode/v1",
    map: '{"enable_thinking": reasoningLevel}', level: "true", effort: (b) => b.enable_thinking },
  { family: "Mistral Large 4 and Medium 3.5", modelId: "mistral-large-4", apiType: "openai-chat-completions", baseUrl: "https://mistral.example/v1",
    map: '{"reasoning_effort": reasoningLevel}', level: "high", effort: (b) => b.reasoning_effort },
  { family: "Meta Muse", modelId: "muse-1", apiType: "openai-chat-completions", baseUrl: "https://muse.example/v1",
    map: '{"reasoning_effort": reasoningLevel}', level: "medium", effort: (b) => b.reasoning_effort },
];

function modelConfig(family: Family) {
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
      reasoningLevel: { values: [family.level], map: family.map },
    },
  } as never;
}

function provider(family: Family) {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "synthetic-row2993-key" }),
      api: new ProviderApiConfig({ type: family.apiType, baseUrl: family.baseUrl }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}

async function turn(family: Family, reply: () => Response) {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input instanceof Request ? input.url : input));
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return reply();
  }) as typeof globalThis.fetch;
  const adapter = new AiSdkModelAdapter({ env: {}, transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const model = adapter.createModel({
    providerId: `provider-${family.modelId}`,
    modelId: family.modelId,
    providerConfig: provider(family),
    modelConfig: modelConfig(family),
    options: { maxOutputTokens: 64, reasoningLevel: family.level },
  });
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: `s-${family.modelId}` } }, async () => {
    try {
      for await (const _event of model.streamText({ messages: [{ role: "user", content: "Read package.json." }], tools: TOOLS } as never)) {
        // Drain: the recording transport answers with the scripted reply.
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { bodies, urls, error };
}

const refuse = (status: number, message: string) => () =>
  new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), { status, headers: { "content-type": "application/json" } });

for (const family of FAMILIES) {
  test(`${family.family}: the request carries the family's effort setting and the tool in its wire shape`, async () => {
    const run = await turn(family, refuse(400, "recorded"));
    assert.equal(run.bodies.length >= 1, true, "a request was sent");
    const body = run.bodies[0]!;
    assert.equal(body.model, family.modelId);
    assert.equal(String(family.effort(body)), family.level, `${family.family}: ${JSON.stringify(body)}`);
    const tools = body.tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 1);
    if (family.apiType === "anthropic-messages") {
      assert.equal(tools[0]!.name, "Read");
      assert.ok(record(tools[0]!.input_schema).properties, "Anthropic tools carry input_schema");
    } else if (family.apiType === "openai-responses") {
      assert.equal(tools[0]!.type, "function");
      assert.equal(tools[0]!.name, "Read");
      assert.ok(record(tools[0]!.parameters).properties, "Responses tools carry parameters");
    } else {
      assert.equal(tools[0]!.type, "function");
      assert.equal(record(tools[0]!.function).name, "Read");
      assert.ok(record(record(tools[0]!.function).parameters).properties, "Chat Completions tools carry function.parameters");
    }
    assert.match(run.urls[0]!, family.apiType === "openai-responses" ? /\/responses$/u : family.apiType === "anthropic-messages" ? /\/messages$/u : /\/chat\/completions$/u);
  });
}

for (const family of [FAMILIES[0]!, FAMILIES[1]!, FAMILIES[2]!]) {
  test(`${family.family}: a vendor error is shown plainly`, async () => {
    const run = await turn(family, refuse(401, "Incorrect API key provided: sk-...abcd"));
    const text = run.error instanceof Error ? run.error.message : String(run.error);
    assert.notEqual(run.error, undefined, "the failed request surfaces as an error");
    assert.doesNotMatch(text, /\[object Object\]|undefined/u, text);
    assert.match(text, /authentication failed/iu, text);
    assert.doesNotMatch(text, /sk-/u, "the key text is not echoed");
    const limited = await turn(family, refuse(429, "Rate limit reached for requests"));
    const limitedText = limited.error instanceof Error ? limited.error.message : String(limited.error);
    assert.match(limitedText, /rate limit|too many|limit/iu, limitedText);
  });
}
