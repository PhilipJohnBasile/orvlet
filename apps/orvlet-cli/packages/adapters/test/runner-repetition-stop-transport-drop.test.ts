// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/runner-repetition-stop-transport-drop.test.ts
// When the repetition guard stops a stream, the runner ends the provider request itself and the
// stream ends promptly, even when the server then drops the connection
// (specs/provider-neutral-models.md "Repetition guard").
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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

async function runAgainstDroppingServer(content: string, options: { drop?: boolean } = {}) {
  const responses: ServerResponse[] = [];
  let clientClosed = false;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Read the request body before answering.
    }
    responses.push(response);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "c1",
      object: "chat.completion.chunk",
      created: 0,
      model: "local-model",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    response.on("close", () => {
      clientClosed = true;
    });
    if (options.drop !== false) setTimeout(() => response.socket?.destroy(), 50);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  // Model-I/O records go to a temporary directory, never the user's ~/.orvlet.
  const debugDir = await mkdtemp(join(tmpdir(), "orvlet-repetition-stop-"));
  const warnings: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn(message: string) {
      warnings.push(message);
    },
    error() {},
    child() {
      return logger;
    },
  };
  try {
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const adapter = new AiSdkModelAdapter({
      debugDir,
      env: {},
      logger: logger as never,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    });
    const model = adapter.createModel({
      providerId: "local",
      modelId: "local-model",
      providerConfig: created.config,
      modelConfig: MODEL_CONFIG,
      options: { maxOutputTokens: 32, reasoningLevel: "default" },
    });
    const events: Array<{ type: string }> = [];
    let error: unknown;
    const iterate = (async () => {
      try {
        for await (const event of model.streamText({ messages: [{ role: "user", content: "hi" }] } as never)) {
          events.push(event as { type: string });
        }
      } catch (caught) {
        error = caught;
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      iterate.then(() => "ended" as const),
      new Promise<"hung">((resolve) => {
        timer = setTimeout(() => resolve("hung"), 5_000);
      }),
    ]);
    clearTimeout(timer);
    // The runner's abort reaches the server's socket asynchronously.
    for (let waited = 0; !clientClosed && waited < 1_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { clientClosed, events, error, outcome, warnings };
  } finally {
    for (const response of responses) response.socket?.destroy();
    server.close();
    await rm(debugDir, { force: true, recursive: true });
  }
}

test("a repetition stop ends the stream although the server then drops the connection", async () => {
  const result = await runAgainstDroppingServer("x".repeat(380));
  assert.equal(result.outcome, "ended");
  assert.ok(result.warnings.includes("model stream stopped: the model repeated itself"));
  assert.equal(result.error, undefined);
});

test("a repetition stop ends the provider request when the server keeps it open", async () => {
  const result = await runAgainstDroppingServer("x".repeat(380), { drop: false });
  assert.equal(result.outcome, "ended");
  assert.equal(result.error, undefined);
  assert.ok(result.clientClosed);
});

test("a dropped connection without repetition still fails promptly", async () => {
  const result = await runAgainstDroppingServer("A short distinct answer.");
  assert.equal(result.outcome, "ended");
  assert.ok(result.error instanceof Error);
});
