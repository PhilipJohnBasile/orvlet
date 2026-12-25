// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU verification for Wave 2 Qwen3.8, Kapitsa 0.2.40, and ACP compaction/steering
// (`specs/qwen-execution-hardening.md` §15–§16).

import assert from "node:assert/strict";
import test from "node:test";
import { compileModelOptionMaps } from "@orvlet/model-option-map";
import {
  applyQwen38WireDefaults,
  buildKapitsaVisionServeArgs,
  getKapitsaFastProfileDisclosure,
  isQwen38ModelId,
  KAPITSA_RECOMMENDED_IMAGE_MAX_PIXELS,
  normalizeQwen38ReasoningEffort,
  validateQwenMoESharedExpertFormat,
} from "../src/model/qwen38-kapitsa-compat.js";
import { createQwenWireCompatFetch } from "../src/model/qwen-wire-compat.js";
import { createModelOptionMapFetch } from "../src/model/model-option-map-fetch.js";
import {
  createAcpSteeringQueue,
  requestSessionCompactWithFallback,
} from "../src/external-agent/acp-compact.js";
import { JsonRpcResponseError, type JsonRpcPeer } from "../src/external-agent/json-rpc-peer.js";
import { withRuntimeFacts } from "../../../../../packages/services/src/model-provider/providerModelDiscoveryRuntimeFacts.js";
import { qwenReasoningSpecForEndpoint } from "../../../../../packages/services/src/model-provider/providerModelDiscoveryReasoning.js";

test("W2 §15 Qwen3.8 defaults preserve_thinking, normalizes reasoning_effort, and guards empty tool arguments", async () => {
  assert.equal(isQwen38ModelId("qwen/qwen3.8-27b"), true);
  assert.equal(isQwen38ModelId("qwen3.8-max"), true);
  assert.equal(isQwen38ModelId("qwen3.6-35b"), false);
  assert.equal(normalizeQwen38ReasoningEffort("high"), "xhigh");
  assert.equal(normalizeQwen38ReasoningEffort(undefined), "medium");

  const defaulted = applyQwen38WireDefaults({
    model: "qwen3.8-27b",
    messages: [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "tc_1", type: "function", function: { name: "list_workspaces", arguments: "   " } },
          { id: "tc_2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } },
        ],
      },
    ],
  });
  assert.equal(defaulted.preserve_thinking, true);
  assert.equal(defaulted.reasoning_effort, "medium");
  const calls = ((defaulted.messages as Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>)[0]?.tool_calls) ?? [];
  assert.equal(calls[0]?.function.arguments, "{}");
  assert.equal(calls[1]?.function.arguments, "{\"path\":\"a.ts\"}");

  // Respects explicit opt-out when enable_thinking is false.
  const disabled = applyQwen38WireDefaults({
    model: "qwen3.8-27b",
    enable_thinking: false,
    messages: [],
  });
  assert.equal(disabled.preserve_thinking, undefined);
  assert.equal(disabled.reasoning_effort, undefined);

  // Wire fetch applies Qwen3.8 defaults end-to-end without emitting vendor fingerprinting headers.
  let capturedBody: Record<string, unknown> | undefined;
  let capturedHeaders: Headers | undefined;
  const compatFetch = createQwenWireCompatFetch({
    modelId: "qwen3.8-27b",
    fetch: async (_req, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedHeaders = new Headers(init?.headers);
      return new Response("{}", { status: 200 });
    },
  });
  await compatFetch("http://127.0.0.1:8000/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "qwen3.8-27b",
      reasoning_effort: "high",
      messages: [{ role: "assistant", reasoning_content: "step 1", tool_calls: [{ id: "1", type: "function", function: { name: "ping", arguments: "" } }] }],
    }),
  });
  assert.equal(capturedBody?.preserve_thinking, true);
  assert.equal(capturedBody?.reasoning_effort, "xhigh");
  assert.equal(capturedHeaders?.has("X-DashScope-UserAgent"), false);
  assert.equal(capturedHeaders?.has("X-DashScope-AuthType"), false);

  // Model option map fetch automatically preserves thinking on Qwen3.8 unless disabled.
  const compiled = compileModelOptionMaps({
    reasoningLevel: { map: "{}" },
    maxOutputTokens: { map: "{}" },
  });
  const capture: { body?: Record<string, unknown> } = {};
  const mappedFetch = createModelOptionMapFetch({
    capture: capture as { body?: Record<string, never> },
    maps: compiled,
    values: { reasoningLevel: "medium", maxOutputTokens: 4096 },
    fetch: async () => new Response("{}", { status: 200 }),
  });
  await mappedFetch("http://127.0.0.1:8000/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen3.8-27b", messages: [] }),
  });
  assert.equal(capture.body?.preserve_thinking, true);
});

test("W2 §15 Kapitsa 0.2.40 vision max_pixels, tool image_url runtime facts, and MoE shared_expert invariants", () => {
  const args = buildKapitsaVisionServeArgs({ existingArgs: ["--port", "8000"] });
  assert.deepEqual(args, ["--port", "8000", "--image-max-pixels", String(KAPITSA_RECOMMENDED_IMAGE_MAX_PIXELS)]);
  // Existing caller flag is preserved unchanged.
  assert.deepEqual(
    buildKapitsaVisionServeArgs({ existingArgs: ["--image-max-pixels=2097152"] }),
    ["--image-max-pixels=2097152"],
  );

  // Q4 routed x Q8-g64 uniform shared_expert is admitted.
  const ok = validateQwenMoESharedExpertFormat({
    modelType: "qwen3_5_moe",
    routedFormat: "Q4",
    sharedGateFormat: "Q8-g64",
    sharedUpFormat: "Q8-g64",
    sharedDownFormat: "Q8-g64",
  });
  assert.equal(ok.ok, true);

  // Q4 routed x BF16 shared_expert fails closed (fatal fused kernel crash).
  const bf16 = validateQwenMoESharedExpertFormat({
    modelType: "qwen3_6_moe",
    routedFormat: "Q4",
    sharedGateFormat: "BF16",
    sharedUpFormat: "BF16",
    sharedDownFormat: "BF16",
  });
  assert.equal(bf16.ok, false);
  if (!bf16.ok) assert.equal(bf16.code, "unsupported_q4_bf16_fused_shared_expert");

  // Non-uniform shared_expert.{gate,up,down} fails closed.
  const mismatch = validateQwenMoESharedExpertFormat({
    modelType: "qwen3_5_moe",
    routedFormat: "Q4",
    sharedGateFormat: "Q8-g64",
    sharedUpFormat: "Q4",
    sharedDownFormat: "Q8-g64",
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "mismatched_shared_expert_format");

  // --profile fast no-op disclosure on Qwen3.5/3.6 MoE.
  assert.ok(getKapitsaFastProfileDisclosure("qwen3_5_moe", "fast")?.includes("no-op"));
  assert.equal(getKapitsaFastProfileDisclosure("qwen3_5", "fast"), undefined);

  // Kapitsa runtime facts advertise tool image_url support and 4 MP vision default.
  const discovered = withRuntimeFacts([{ modelId: "qwen3.8-27b", kind: "chat" }], "kapitsa");
  assert.equal(discovered[0]?.supportsToolCall, true);
  assert.equal(discovered[0]?.supportsToolImageUrl, true);
  assert.equal(discovered[0]?.recommendedImageMaxPixels, 4_194_304);

  // Discovery reasoning spec for Qwen3.8 exposes low/medium/xhigh + preserve_thinking.
  const spec = qwenReasoningSpecForEndpoint({ localChatCompletions: true, modelId: "qwen3.8-27b" });
  assert.deepEqual(spec.values, ["disabled", "low", "medium", "xhigh"]);
  assert.ok(spec.map.includes("preserve_thinking"));
});

test("W2 §16 ACP multi-backend compact fallback and steering queue", async () => {
  const attempted: string[] = [];
  const fakePeer = {
    async request(method: string) {
      attempted.push(method);
      if (method === "session/compact") {
        throw new JsonRpcResponseError(-32601, "Method not found");
      }
      return { summary: "Compacted via kiro fallback" };
    },
  } as unknown as JsonRpcPeer;

  const outcome = await requestSessionCompactWithFallback({
    peer: fakePeer,
    sessionId: "sess-1",
    timeoutMs: 5_000,
    translateError: async (e) => (e instanceof Error ? e : new Error(String(e))),
  });
  assert.deepEqual(attempted, ["session/compact", "_kiro/session/compact"]);
  assert.equal(outcome.supported, true);
  assert.equal(outcome.methodUsed, "_kiro/session/compact");
  assert.equal(outcome.summary, "Compacted via kiro fallback");

  const queue = createAcpSteeringQueue({ maxPending: 2, now: () => 1_700_000_000_000 });
  assert.equal(queue.enqueue("   "), null);
  queue.enqueue("focus on unit tests");
  queue.enqueue("keep diff small", { requiresPermissionCheck: true });
  queue.enqueue("prefer pure CPU");
  assert.equal(queue.peekCount(), 2);
  const drained = queue.drainAfterToolCall();
  assert.equal(drained.length, 2);
  assert.equal(drained[0]?.text, "keep diff small");
  assert.equal(drained[0]?.requiresPermissionCheck, true);
  assert.equal(drained[1]?.text, "prefer pure CPU");
  assert.equal(queue.peekCount(), 0);
});
