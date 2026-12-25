// Run with: pnpm exec tsx --test tests/meta-muse-provider.row2617.test.ts
// Row 2617 (specs/provider-neutral-models.md, "Meta Muse"): the user-keyed Meta Muse template, its model limits, and the
// wire format against a loopback stub (no real key, nothing contacts api.meta.ai).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, tool } from "ai";
import { z } from "zod";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.js";

const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);

test("the Meta Muse template is key-based on the documented Responses endpoint", () => {
  const template = providerTemplates.get("meta-muse");
  assert.ok(template);
  assert.equal(template.templateNameMap["en-US"], "Meta Muse");
  const config = template.config.toJSON();
  assert.equal(config.api?.type, "openai-responses");
  assert.equal(config.api?.baseUrl, "https://api.meta.ai/v1");
  assert.equal(config.access?.type, "api-key");
  assert.deepEqual(config.builtinModelIds, ["muse-wonder-1.0"]);
});

test("the model rule carries the documented 1,048,576-token context and tool calling", () => {
  // Rules apply in order and later matches override earlier ones (the first rule is the catch-all default).
  const properties = catalog.config.modelConfigRules.modelRules
    .filter((entry: { modelMatch: string }) => new RegExp(`^${entry.modelMatch}$`, "u").test("muse-wonder-1.0"))
    .reduce((merged: Record<string, unknown>, entry: { config: { properties?: Record<string, unknown> } }) => ({ ...merged, ...entry.config.properties }), {});
  assert.equal(properties.contextWindow, 1_048_576);
  assert.equal(properties.supportsToolCall, true);
});

test("against a loopback stub: bearer key, model listing and a tool-calling Responses turn", async () => {
  const seen: Array<{ url: string; auth: string | undefined; body?: Record<string, unknown> }> = [];
  const stub = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      seen.push({ url: request.url ?? "", auth: request.headers.authorization, body });
      response.setHeader("content-type", "application/json");
      if ((request.url ?? "").endsWith("/models")) {
        response.end(JSON.stringify({ object: "list", data: [{ id: "muse-wonder-1.0", object: "model", owned_by: "meta" }] }));
        return;
      }
      const hasToolResult = JSON.stringify(body?.input ?? "").includes("function_call_output");
      const output = hasToolResult
        ? [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Wrote hello.txt.", annotations: [] }] }]
        : [{ type: "function_call", id: "fc1", call_id: "call_1", name: "write_file", arguments: JSON.stringify({ path: "hello.txt", text: "hi" }), status: "completed" }];
      response.end(JSON.stringify({ id: "resp_1", object: "response", created_at: 1, status: "completed", model: "muse-wonder-1.0", output, usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;
  try {
    const listing = await discoverProviderModels({ apiType: "openai-responses", baseUrl, apiKey: "test-key-not-real" });
    assert.ok(listing.models.some((model) => model.modelId === "muse-wonder-1.0"));
    const written: unknown[] = [];
    const provider = createOpenAI({ baseURL: baseUrl, apiKey: "test-key-not-real" });
    const result = await generateText({
      model: provider.responses("muse-wonder-1.0"),
      prompt: "Create hello.txt containing hi.",
      stopWhen: ({ steps }) => steps.length >= 3,
      tools: { write_file: tool({ description: "Write a file", inputSchema: z.object({ path: z.string(), text: z.string() }), execute: async (input) => (written.push(input), "ok") }) },
    });
    assert.equal(result.text, "Wrote hello.txt.");
    assert.deepEqual(written, [{ path: "hello.txt", text: "hi" }]);
    const posts = seen.filter((entry) => entry.url.endsWith("/responses"));
    assert.equal(posts.length, 2, "one request for the tool call, one with its result");
    assert.ok(seen.every((entry) => entry.auth === "Bearer test-key-not-real"), "every request carries the bearer key");
    assert.equal(posts[0]!.body?.model, "muse-wonder-1.0");
    assert.ok(Array.isArray(posts[0]!.body?.tools) && (posts[0]!.body!.tools as unknown[]).length === 1);
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }
});
