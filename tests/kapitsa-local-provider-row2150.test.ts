// Run with: pnpm exec tsx --test tests/kapitsa-local-provider-row2150.test.ts
// specs/kapitsa-local-provider-row-2150.md: Kapitsa is a local Anthropic Messages provider on
// loopback 8000, always behind the key it was started with. No Kapitsa binary exists in this
// repository, so the fake server below reproduces the wire as read from the Kapitsa 0.2.26 source
// (keyless GET /health {"status":"ok"} and GET /cluster, GET /v1/models with
// active/context_length/context_fit as an integer, streamed POST /v1/messages with a tool call;
// Kapitsa sends no Server header). The real Orvlet provider adapter and model-discovery code are
// the code under test.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
} from "../packages/provider/src/index.ts";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.ts";
import { probeLocalRuntimes } from "../packages/services/src/model-provider/providerLocalRuntimeDetection.ts";

const KEY = "kapitsa-test-key-5f3c9a";
const MODEL = "Qwen3.8-27B-4bit";
const PROVIDER = "kapitsa-local";

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

async function withKapitsa(
  run: (origin: string, requests: Captured[], logs: string[]) => Promise<void>,
): Promise<void> {
  const requests: Captured[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
      const key = request.headers["x-api-key"];
      if (request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (request.url === "/cluster") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            proto: 1,
            id: "a1b2c3",
            name: "Test Mac",
            chip: "Apple M5 Max",
            ram_gb: 128,
            budget_gb: 100.5,
            free_gb: 100.5,
            model: MODEL,
            whole: true,
            tok_s: 0,
            version: "0.2.26",
            port: 8000,
            host: "127.0.0.1",
            routes_to: "",
            since: 1793740000,
            stage_port: 0,
            stage_of: "",
            rtt_ms: 0,
            link: "",
          }),
        );
        return;
      }
      if (key !== KEY) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      if (request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            data: [
              {
                id: MODEL,
                type: "model",
                display_name: "Qwen3.8 27B",
                active: true,
                downloaded: true,
                context_fit: 262_144,
                slots: 4,
                context_length: 1_048_576,
              },
            ],
            has_more: false,
          }),
        );
        return;
      }
      if (request.url === "/v1/messages") {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.write(
          [
            ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
            ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
            ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I will read it." } }],
            ["content_block_stop", { type: "content_block_stop", index: 0 }],
            ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} } }],
            ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"file_path\":" } }],
            ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"/a\"}" } }],
            ["content_block_stop", { type: "content_block_stop", index: 1 }],
            ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 9 } }],
            ["message_stop", { type: "message_stop" }],
          ]
            .map(([event, data]) => `event: ${String(event)}\ndata: ${JSON.stringify(data)}\n\n`)
            .join(""),
        );
        response.end();
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await run(origin, requests, []);
  } finally {
    server.close();
    await once(server, "close");
  }
}

function providerFor(apiType: ProviderApiType, baseUrl: string) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: KEY }),
      api: new ProviderApiConfig({ type: apiType, baseUrl }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return created.config;
}

function createModel(providerConfig: ReturnType<typeof providerFor>, logs: string[]) {
  const logger = {
    debug: (message: unknown) => logs.push(String(message)),
    info: (message: unknown) => logs.push(String(message)),
    warn: (message: unknown) => logs.push(String(message)),
    error: (message: unknown) => logs.push(String(message)),
  };
  const adapter = new AiSdkModelAdapter({ env: {}, logger: logger as never, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: PROVIDER,
    modelId: MODEL,
    providerConfig,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 262_144,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: { maxOutputTokens: { max: 512, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

test("the bundled catalog offers Kapitsa as a key-protected Anthropic provider on loopback 8000", async () => {
  const release = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8")) as {
    config: { providerConfigRules: { templateRules: Array<{ templateId: string; templateNameMap: Record<string, string>; config: Record<string, unknown> }> } };
  };
  const template = release.config.providerConfigRules.templateRules.find((entry) => entry.templateId === "kapitsa");
  assert.ok(template, "the built-in catalog has a kapitsa template");
  assert.equal(template.templateNameMap["en-US"], "Kapitsa (on this Mac)");
  const api = template.config.api as { type: string; baseUrl: string };
  assert.equal(api.type, "anthropic-messages");
  assert.equal(api.baseUrl, "http://127.0.0.1:8000");
  const access = template.config.access as { type: string; apiKeyRequired?: boolean; apiKeyHint?: string };
  assert.equal(access.type, "api-key");
  assert.equal(access.apiKeyRequired, true);
  assert.match(access.apiKeyHint ?? "", /--private/);
  assert.match(access.apiKeyHint ?? "", /KAPITSA_NO_AUTO_UPDATE=1/);
});

test("Kapitsa's Anthropic listing is read with its serving context, resident model and tool support", async () => {
  await withKapitsa(async (origin) => {
    const discovered = await discoverProviderModels({ apiType: "anthropic-messages", baseUrl: origin, apiKey: KEY });
    assert.equal(discovered.runtime, "kapitsa");
    assert.equal(discovered.models.length, 1);
    const model = discovered.models[0]!;
    assert.equal(model.modelId, MODEL);
    assert.equal(model.contextWindow, 262_144);
    assert.equal(model.loaded, true);
    assert.equal(model.supportsToolCall, true);
    // The key is not returned in the discovery result.
    assert.equal(JSON.stringify(discovered).includes(KEY), false);

    const keyless = await probeLocalRuntimes({
      candidates: [{ templateId: "kapitsa", name: "Kapitsa", baseUrl: origin, apiType: "anthropic-messages", requiresIdentification: true }],
    });
    assert.equal(keyless.length, 1);
    assert.equal(keyless[0]!.runtime.templateId, "kapitsa");
    assert.equal(keyless[0]!.runtime.runtime, "kapitsa");
    assert.equal(keyless[0]!.runtime.requiresApiKey, true);
    assert.deepEqual(keyless[0]!.runtime.modelIds, []);
  });
});

test("the real provider adapter streams a Messages turn with a tool call and never logs the key", async () => {
  await withKapitsa(async (origin, requests, logs) => {
    const model = createModel(providerFor("anthropic-messages", origin), logs);
    const events: Array<{ type: string; text?: string; toolCall?: { id: string; name: string; input: unknown } }> = [];
    await runWithModelInvocationContext({ metadata: { sessionId: "kapitsa-row-2150" } } as never, async () => {
      for await (const event of model.streamText({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Read /a" },
        ],
        tools: [
          {
            name: "Read",
            description: "Reads a file.",
            inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
          },
        ],
      } as never)) {
        events.push(event as (typeof events)[number]);
      }
    });
    const text = events.filter((event) => event.type === "text_delta").map((event) => event.text).join("");
    const toolCalls = events.filter((event) => event.type === "tool_call").map((event) => event.toolCall!);
    assert.equal(text, "I will read it.");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0]!.name, "Read");
    assert.deepEqual(toolCalls[0]!.input, { file_path: "/a" });

    const messages = requests.filter((request) => request.url === "/v1/messages");
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.method, "POST");
    assert.equal(messages[0]!.headers["x-api-key"], KEY);
    const body = JSON.parse(messages[0]!.body) as { stream?: boolean; tools?: Array<{ name: string }> };
    assert.equal(body.stream, true);
    assert.equal(body.tools?.[0]?.name, "Read");

    assert.equal(
      logs.some((line) => line.includes(KEY)),
      false,
      `the API key reached a log line: ${logs.filter((line) => line.includes(KEY)).join(" | ")}`,
    );
  });
});

test("unrelated server with explicit non-Kapitsa owned_by or single active/downloaded boolean is not classified as Kapitsa", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "other-model",
              object: "model",
              owned_by: "different-runtime",
              downloaded: false,
              active: false,
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const openaiResult = await discoverProviderModels({
      apiType: "openai-chat-completions",
      baseUrl: `${origin}/v1`,
    });
    assert.equal(openaiResult.runtime, "openai-compatible");
    assert.equal(openaiResult.models[0]?.supportsToolCall, undefined);
    assert.equal(openaiResult.models[0]?.supportsToolImageUrl, undefined);

    const anthropicResult = await discoverProviderModels({
      apiType: "anthropic-messages",
      baseUrl: origin,
    });
    assert.equal(anthropicResult.runtime, "anthropic-compatible");
    assert.equal(anthropicResult.models[0]?.supportsToolCall, undefined);
    assert.equal(anthropicResult.models[0]?.supportsToolImageUrl, undefined);
  } finally {
    server.close();
    await once(server, "close");
  }
});
