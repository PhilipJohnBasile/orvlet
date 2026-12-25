// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution, isLocalNetworkBaseURL } from "../src/model/model-execution.ts";

const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * A transport whose SSE body releases its first chunk immediately and everything after it only
 * when `release()` is called, so a test can check what reached the consumer before the rest.
 */
function gatedTransport(first: string, rest: string[]) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const encoder = new TextEncoder();
  const transport: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(sse({ content: first })));
          await released;
          for (const content of rest) controller.enqueue(encoder.encode(sse({ content })));
          controller.enqueue(encoder.encode(sse({}, "stop")));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  return { transport, release };
}

function streamFrom(baseUrl: string, transport: typeof fetch) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "fixture-key" }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const { model } = new AiSdkModelExecution({ env: {} }, { transport })
    .bindModel({
      providerId: "fixture",
      modelId: "fixture-model",
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 64 } });
  return streamText({ model, prompt: "hi", maxRetries: 0 });
}

async function firstTextBeforeRelease(
  result: ReturnType<typeof streamText>,
  release: () => void,
): Promise<string | undefined> {
  const iterator = result.fullStream[Symbol.asyncIterator]();
  const timeout = setTimeout(release, 500);
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return undefined;
      if (next.value.type === "text-delta") return next.value.text;
      if (next.value.type === "reasoning-delta") return undefined;
    }
  } finally {
    clearTimeout(timeout);
    release();
    // Drain the rest so the stream finishes cleanly.
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      // discard
    }
  }
}

test("endpoint locality follows the provider configuration rule", () => {
  for (const url of [
    "http://127.0.0.1:1234/v1",
    "http://localhost:11434/v1",
    "http://192.168.1.20:8080/v1",
    "http://studio.local:1234/v1",
    "http://[::1]:8000/v1",
  ]) {
    assert.equal(isLocalNetworkBaseURL(url), true, url);
  }
  for (const url of [
    "https://api.groq.com/openai/v1",
    "https://openrouter.ai/api/v1",
    "https://localhost.example.com/v1",
    "not a url",
    undefined,
  ]) {
    assert.equal(isLocalNetworkBaseURL(url), false, String(url));
  }
});

test("a cloud endpoint streams text without buffering and leaves tags untouched", async () => {
  const { transport, release } = gatedTransport("Hi", [" there <think>literal</think>"]);
  const result = streamFrom("https://api.example.com/v1", transport);
  // The first chunk reaches the consumer while the provider is still holding back the rest.
  assert.equal(await firstTextBeforeRelease(result, release), "Hi");
  assert.equal(await result.text, "Hi there <think>literal</think>");
  assert.equal(await result.reasoningText, undefined);
});

test("a local endpoint moves think tags into reasoning", async () => {
  const { transport, release } = gatedTransport("<think>plan", ["ning</think>", "Answer"]);
  release();
  const result = streamFrom("http://127.0.0.1:1234/v1", transport);
  assert.equal(await result.text, "Answer");
  assert.equal(await result.reasoningText, "planning");
});

test("a local endpoint holds a tagless start back only up to the lookahead", async () => {
  const { transport, release } = gatedTransport("x".repeat(300), ["tail"]);
  const result = streamFrom("http://127.0.0.1:1234/v1", transport);
  assert.equal(await firstTextBeforeRelease(result, release), "x".repeat(300));
  assert.equal(await result.text, "x".repeat(300) + "tail");
});
