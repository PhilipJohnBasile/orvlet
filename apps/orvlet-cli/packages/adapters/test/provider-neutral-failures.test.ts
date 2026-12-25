// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage } from "@orvlet/contracts";
import { APICallError } from "ai";
import { classifyModelFailure } from "../src/model/failure-classifier.ts";
import { ProviderBusinessError } from "../src/model/model-execution.ts";
import { detectProviderBusinessFinishError } from "../src/model/provider-finish-business-error.ts";
import { normalizeReasoningHistory } from "../src/model/reasoning-history-normalization.ts";
import { resolveWorkflowModelFailurePolicy } from "../src/model/workflow-model-failure-policy.ts";

function businessError(options: {
  providerCode?: string;
  statusCode?: number;
  providerMessage?: string;
}): ProviderBusinessError {
  return new ProviderBusinessError({
    providerId: "custom-endpoint",
    providerKind: "openai-compatible",
    ...options,
  });
}

test("unmapped and cloud-account numeric provider codes follow HTTP status, not a hosted plan table", () => {
  const rateLimited = classifyModelFailure(businessError({ providerCode: "3002", statusCode: 429 }));
  assert.equal(rateLimited.reason, "rate_limited");
  assert.equal(rateLimited.retryable, true);

  const serverError = classifyModelFailure(businessError({ providerCode: "9999", statusCode: 502 }));
  assert.equal(serverError.reason, "server_error");
  assert.equal(serverError.retryable, true);

  // Cloud-account plan codes (3002..3010) and unknown numeric codes stay unmapped when bare.
  for (const code of ["3002", "3006", "3007", "3008", "3009", "3010", "9999"]) {
    const bare = classifyModelFailure(businessError({ providerCode: code }));
    assert.equal(bare.reason, "unknown", code);
    assert.equal(bare.retryable, false, code);
  }
});

test("self-describing provider error codes keep their meaning", () => {
  const quota = classifyModelFailure(businessError({ providerCode: "insufficient_quota", statusCode: 429 }));
  assert.equal(quota.reason, "rate_limited");
  assert.equal(quota.retryable, false);

  const overloaded = classifyModelFailure(businessError({ providerCode: "overloaded_error" }));
  assert.equal(overloaded.reason, "provider_overloaded");
  assert.equal(overloaded.retryable, true);
});

test("context overflow wording from local servers is recognised", () => {
  for (const message of [
    // vLLM
    "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (8000 in the messages, 1000 in the completion).",
    // llama.cpp server
    "the request exceeds the available context size, try increasing it",
    // LM Studio
    "The number of tokens to keep from the initial prompt is greater than the context length.",
  ]) {
    const failure = classifyModelFailure(businessError({ providerCode: "E42", providerMessage: message }));
    assert.equal(failure.reason, "context_exceeded", message);
    assert.equal(failure.retryable, false, message);
  }
});

test("the Orvlet engine's context refusal is a context overflow, not a generic rejection", () => {
  // specs/orvlet-engine.md: a chat request whose prompt leaves no room for a response is refused
  // with HTTP 400 (`context_too_large`). The agent must see it as a context overflow so reactive
  // compaction can run and the user is told the window is full.
  for (const message of [
    "The conversation and tool schemas use 41158 tokens of this model's 40960-token context window, leaving no room for a response. Shorten them; tool history was not discarded.",
    "The conversation and tool schemas use at least 33163 tokens of this model's 32768-token window, leaving no room for a response. Shorten them; tool history was not discarded.",
  ]) {
    const refused = new APICallError({
      message,
      url: "http://127.0.0.1:1/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message, type: "invalid_request_error" } }),
      isRetryable: false,
    });
    const failure = classifyModelFailure(refused);
    assert.equal(failure.reason, "context_exceeded", message);
    assert.equal(failure.code, "model_context_exceeded", message);
  }
  const coded = classifyModelFailure(businessError({ providerCode: "context_too_large", statusCode: 400, providerMessage: "too big" }));
  assert.equal(coded.reason, "context_exceeded");
  // A 400 that does not name the context stays an invalid request.
  const other = classifyModelFailure(businessError({ statusCode: 400, providerMessage: "Unknown parameter: foo." }));
  assert.equal(other.reason, "invalid_request");
});

test("strict 4-digit bracketed prefixes parse as business codes while prose prefixes do not", () => {
  const bracketed = detectProviderBusinessFinishError({
    providerId: "custom-endpoint",
    source: { type: "error", message: "[1302][High concurrency][req-1]" },
  });
  assert.equal(bracketed?.providerCode, "1302");

  const prosePrefix = detectProviderBusinessFinishError({
    providerId: "custom-endpoint",
    source: { type: "error", message: "[warn][High concurrency][req-1]" },
  });
  assert.equal(prosePrefix, undefined);

  const structured = detectProviderBusinessFinishError({
    providerId: "custom-endpoint",
    source: { type: "error", error: { code: "rate_limit_error", message: "slow down" } },
  });
  assert.equal(structured?.providerCode, "rate_limit_error");
});

test("workflow stops for quota only on self-describing codes", () => {
  const rateLimited = { code: "model_rate_limited", reason: "rate_limited", retryable: false } as const;
  assert.deepEqual(resolveWorkflowModelFailurePolicy(rateLimited, "insufficient_quota"), {
    decision: "stop",
    kind: "quota",
  });
  assert.deepEqual(resolveWorkflowModelFailurePolicy(rateLimited, "1308"), { decision: "retry" });
});

test("signed reasoning is replayed only to the exact provider and model that produced it", () => {
  const signed = {
    type: "reasoning" as const,
    text: "thinking",
    providerOptions: { anthropic: { signature: "sig" } },
  };
  const history: ModelInputMessage[] = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      providerId: "provider-a",
      modelId: "model-x",
      content: [signed, { type: "text", text: "hello" }],
    } as ModelInputMessage,
    { role: "user", content: "again" },
  ];

  const sameTarget = normalizeReasoningHistory(history, { providerId: "provider-a", modelId: "model-x" } as never);
  assert.equal((sameTarget[1]!.content as unknown[]).length, 2);

  const otherProvider = normalizeReasoningHistory(history, { providerId: "provider-b", modelId: "model-x" } as never);
  assert.deepEqual(otherProvider[1]!.content, [{ type: "text", text: "hello" }]);
});

test("unsigned foreign-provider reasoning is stripped on mid-thread switch into Anthropic", () => {
  const unsignedOpenAiReasoning = {
    type: "reasoning" as const,
    text: "chain of thought from another provider",
  };
  const history: ModelInputMessage[] = [
    { role: "user", content: "solve" },
    {
      role: "assistant",
      providerId: "openai",
      modelId: "gpt-5.4",
      content: [unsignedOpenAiReasoning, { type: "text", text: "answer" }],
    } as ModelInputMessage,
    { role: "user", content: "continue on claude" },
  ];

  const switched = normalizeReasoningHistory(history, {
    providerId: "anthropic",
    modelId: "claude-opus-4-6",
  } as never);
  assert.deepEqual(switched[1]!.content, [{ type: "text", text: "answer" }]);

  // Foreign-provider reasoning-only assistant gets repaired cleanly in place.
  const reasoningOnly: ModelInputMessage[] = [
    { role: "user", content: "solve" },
    {
      role: "assistant",
      providerId: "ollama",
      content: [unsignedOpenAiReasoning],
    } as ModelInputMessage,
    { role: "user", content: "continue" },
  ];
  const repaired = normalizeReasoningHistory(reasoningOnly, {
    providerId: "anthropic",
    modelId: "claude-opus-4-6",
  } as never);
  assert.deepEqual(repaired[1]!.content, [{ type: "text", text: "(no content)" }]);
});
