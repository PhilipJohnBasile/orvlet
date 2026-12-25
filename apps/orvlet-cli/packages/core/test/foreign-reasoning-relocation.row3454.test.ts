// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/foreign-reasoning-relocation.row3454.test.ts
// Row 3454: foreign-provider reasoning is relocated (dropped + omission marker) in the live
// provider-request projection, mirroring `relocateDemotedReasoning` on ModelInputMessage[].
import assert from "node:assert/strict";
import test from "node:test";
import type { Model, ModelInputMessage } from "@orvlet/contracts";
import { relocateForeignReasoningInProviderMessages } from "../src/runtime/helpers/foreign-reasoning-relocation.ts";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.ts";
import { buildRuntimeProviderRequestMessages } from "../src/runtime/helpers/runtime-provider-request-messages.ts";

function foreignAssistant(): ModelInputMessage {
  return {
    role: "assistant",
    providerId: "openai",
    modelId: "gpt-fixture",
    signedReasoningReset: true,
    cacheControl: { type: "ephemeral" },
    toolCalls: [{ id: "call-1", name: "read_file", input: { path: "a.ts" } }],
    content: [
      { type: "reasoning", text: "secret chain of thought", providerOptions: { signature: "sig" } },
      { type: "text", text: "Visible answer." },
      { type: "reasoning", text: "more reasoning" },
    ],
  };
}

test("foreign reasoning blocks are dropped and the first text block is prefixed", () => {
  const [relocated] = relocateForeignReasoningInProviderMessages([foreignAssistant()], "anthropic");
  assert.deepEqual(relocated?.content, [
    {
      type: "text",
      text: "[Prior reasoning from openai omitted for provider compatibility]\nVisible answer.",
    },
  ]);
  assert.equal(relocated?.providerId, "openai");
  assert.equal(relocated?.modelId, "gpt-fixture");
  assert.equal(relocated?.signedReasoningReset, true);
  assert.deepEqual(relocated?.cacheControl, { type: "ephemeral" });
  assert.deepEqual(relocated?.toolCalls, [{ id: "call-1", name: "read_file", input: { path: "a.ts" } }]);
});

test("reasoning-only foreign assistant gains an omission text block", () => {
  const [relocated] = relocateForeignReasoningInProviderMessages(
    [{ role: "assistant", providerId: "google", content: [{ type: "reasoning", text: "hidden" }] }],
    "anthropic",
  );
  assert.deepEqual(relocated?.content, [
    { type: "text", text: "[Prior reasoning from google omitted for provider compatibility]" },
  ]);
});

test("same-provider, provider-less, string-content, and non-assistant messages pass by reference", () => {
  const same: ModelInputMessage = {
    role: "assistant",
    providerId: "Anthropic",
    content: [{ type: "reasoning", text: "keep me" }, { type: "text", text: "hi" }],
  };
  const providerless: ModelInputMessage = {
    role: "assistant",
    content: [{ type: "reasoning", text: "keep me too" }],
  };
  const stringContent: ModelInputMessage = { role: "assistant", providerId: "openai", content: "plain" };
  const user: ModelInputMessage = { role: "user", providerId: "openai", content: "hello" };
  const out = relocateForeignReasoningInProviderMessages([same, providerless, stringContent, user], "anthropic");
  assert.equal(out[0], same);
  assert.equal(out[1], providerless);
  assert.equal(out[2], stringContent);
  assert.equal(out[3], user);
});

test("provider match is case-insensitive and the prefix uses the lowercased source", () => {
  const sameCase: ModelInputMessage = {
    role: "assistant",
    providerId: "OPENAI",
    content: [{ type: "reasoning", text: "keep" }],
  };
  assert.equal(relocateForeignReasoningInProviderMessages([sameCase], "openai")[0], sameCase);
  const [relocated] = relocateForeignReasoningInProviderMessages([sameCase], "Anthropic");
  assert.deepEqual(relocated?.content, [
    { type: "text", text: "[Prior reasoning from openai omitted for provider compatibility]" },
  ]);
});

test("missing or blank target provider leaves messages untouched", () => {
  const message = foreignAssistant();
  assert.deepEqual(relocateForeignReasoningInProviderMessages([message], undefined), [message]);
  assert.deepEqual(relocateForeignReasoningInProviderMessages([message], "  "), [message]);
});

function model(providerId: string): Model {
  return {
    providerId,
    modelId: `${providerId}-model`,
    properties: { contextWindow: 32_768, inputFormat: { supportsImage: false }, supportsMidConversationSystem: true },
    optionSpecs: { maxOutputTokens: { max: 4096 } },
  } as unknown as Model;
}

function entriesWithForeignAssistant() {
  return [
    { message: { role: "user", content: "Hello" }, metadata: { source: "real_user" } },
    { message: foreignAssistant() },
  ] as never;
}

test("buildProviderRequestMessages relocates foreign reasoning only when a target is given", () => {
  const withTarget = buildProviderRequestMessages({
    entries: entriesWithForeignAssistant(),
    targetProviderId: "anthropic",
  }).messages;
  const assistant = withTarget.find((message) => message.role === "assistant");
  assert.deepEqual(assistant?.content, [
    {
      type: "text",
      text: "[Prior reasoning from openai omitted for provider compatibility]\nVisible answer.",
    },
  ]);
  assert.equal(assistant?.providerId, "openai");

  const withoutTarget = buildProviderRequestMessages({ entries: entriesWithForeignAssistant() }).messages;
  const kept = withoutTarget.find((message) => message.role === "assistant");
  assert.ok(kept && Array.isArray(kept.content));
  assert.ok(kept.content.some((block) => block.type === "reasoning"));
});

test("buildRuntimeProviderRequestMessages targets the model's provider", () => {
  const runtime = { config: {} } as never;
  const messages = buildRuntimeProviderRequestMessages(runtime, {
    entries: entriesWithForeignAssistant(),
    model: model("anthropic"),
  }).messages;
  const assistant = messages.find((message) => message.role === "assistant");
  assert.deepEqual(assistant?.content, [
    {
      type: "text",
      text: "[Prior reasoning from openai omitted for provider compatibility]\nVisible answer.",
    },
  ]);
});
