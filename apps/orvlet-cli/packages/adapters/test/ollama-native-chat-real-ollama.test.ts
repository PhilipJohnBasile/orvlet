// Real Ollama acceptance for per-request num_ctx (specs/ollama-per-request-context.md, acceptance 4).
// Opt-in: needs a running Ollama and an already-installed model. Nothing is pulled or created.
//   ORVLET_OLLAMA_TEST_BASE_URL=http://127.0.0.1:<port> ORVLET_OLLAMA_TEST_MODEL=qwen3:0.6b \
//   [ORVLET_OLLAMA_TEST_RECEIPT=<file.json>] \
//   pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/ollama-native-chat-real-ollama.test.ts
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { generateText, streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";

const origin = process.env.ORVLET_OLLAMA_TEST_BASE_URL?.replace(/\/+$/, "");
const modelId = process.env.ORVLET_OLLAMA_TEST_MODEL;
const receiptPath = process.env.ORVLET_OLLAMA_TEST_RECEIPT;
const skip = !origin || !modelId ? "set ORVLET_OLLAMA_TEST_BASE_URL and ORVLET_OLLAMA_TEST_MODEL" : false;

const SMALL = 2048;
const LARGE = 8192;
const CODE = "4417";
// About 3,500 tokens: longer than the small context, well inside the large one. The fact is at the
// start, so a prompt cut to the small context loses it.
const FILLER = "The river flows past the old mill, and the miller counts the sacks of grain by lamplight. ".repeat(180);
const PROMPT = `Remember this: the vault code is ${CODE}.\n\n${FILLER}\n\nWhat is the vault code? Answer with the number only.`;

interface Running {
  name: string;
  model: string;
  context_length?: number;
}

function bind(numCtx?: number) {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "ollama" }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `${origin}/v1` }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return new AiSdkModelExecution({ env: {} }, {})
    .bindModel({
      providerId: "ollama-acceptance",
      providerTemplateId: "ollama",
      modelId: modelId!,
      providerConfig: result.config,
      ...(numCtx === undefined ? {} : { ollamaNumCtx: numCtx }),
      supportsJsonSchemaOutput: true,
      // "off" reaches Ollama as `think: false`, so short answers are not spent on reasoning.
      optionSpecs: {
        reasoningLevel: { values: ["off"], map: '{"reasoning_effort": reasoningLevel}' },
        maxOutputTokens: { map: "{}" },
      },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 24 } }).model;
}

async function running(): Promise<Running | undefined> {
  const reply = (await (await fetch(`${origin}/api/ps`)).json()) as { models?: Running[] };
  return reply.models?.find((entry) => entry.name === modelId || entry.model === modelId);
}

async function unload(): Promise<void> {
  await fetch(`${origin}/api/generate`, { method: "POST", body: JSON.stringify({ model: modelId, keep_alive: 0 }) });
  for (let i = 0; i < 50 && (await running()); i++) await new Promise((done) => setTimeout(done, 200));
}

test("a real Ollama serves the num_ctx that Orvlet sends on native /api/chat", { skip, timeout: 600_000 }, async () => {
  const receipt: Record<string, unknown> = { model: modelId, origin, promptCharacters: PROMPT.length };
  try {
    await unload();

    const small = await generateText({ model: bind(SMALL), prompt: PROMPT, temperature: 0, maxOutputTokens: 24, maxRetries: 0 });
    const smallRunning = await running();
    receipt.small = {
      numCtx: SMALL,
      servedContextLength: smallRunning?.context_length ?? null,
      promptTokens: small.usage.inputTokens,
      text: small.text,
      finishReason: small.finishReason,
    };
    assert.equal(smallRunning?.context_length, SMALL, "Ollama loaded the model with the small requested context");
    assert.ok((small.usage.inputTokens ?? Infinity) <= SMALL, "the prompt was cut to the small context");

    const large = await generateText({ model: bind(LARGE), prompt: PROMPT, temperature: 0, maxOutputTokens: 24, maxRetries: 0 });
    const largeRunning = await running();
    receipt.large = {
      numCtx: LARGE,
      servedContextLength: largeRunning?.context_length ?? null,
      promptTokens: large.usage.inputTokens,
      text: large.text,
      finishReason: large.finishReason,
    };
    assert.equal(largeRunning?.context_length, LARGE, "Ollama reloaded the model with the large requested context");
    assert.ok((large.usage.inputTokens ?? 0) > SMALL, "the whole prompt fit the large context");
    assert.ok(large.text.includes(CODE), "with the whole prompt in context the model recalls the fact at its start");
    assert.ok(!small.text.includes(CODE), "with the prompt cut to the small context the fact at its start is gone");

    const streamed = streamText({ model: bind(SMALL), prompt: "Say ok.", temperature: 0, maxOutputTokens: 24, maxRetries: 0 });
    const streamedText = await streamed.text;
    const streamedRunning = await running();
    receipt.streamed = { numCtx: SMALL, servedContextLength: streamedRunning?.context_length ?? null, text: streamedText };
    assert.ok(streamedText.length > 0);
    assert.equal(streamedRunning?.context_length, SMALL, "a streamed request switches the served context too");
  } finally {
    if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    await unload().catch(() => undefined);
  }
});
