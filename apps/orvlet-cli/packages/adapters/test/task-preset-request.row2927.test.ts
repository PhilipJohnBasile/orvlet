// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927: an Orvlet Engine request takes its task kind's saved preset for every knob it leaves unset.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext, type ModelInvocationContext } from "@orvlet/contracts";
import { requestTaskKind, withTaskPreset } from "../src/model/task-preset-request.ts";

const user = (content: string) => ({ role: "user", content }) as never;
const resolved = (taskPresets?: Record<string, Record<string, unknown>>) => ({ providerId: "orvlet-engine", ...(taskPresets ? { taskPresets } : {}) }) as never;

test("task kinds follow the request: tools, code tools, thinking, long prompts, chat", () => {
  assert.equal(requestTaskKind({ messages: [user("hi")] } as never), "chat");
  assert.equal(requestTaskKind({ messages: [user("hi")], tools: [{ name: "lookup_weather" }] } as never), "tools");
  assert.equal(requestTaskKind({ messages: [user("fix it")], tools: [{ name: "Edit" }, { name: "Read" }] } as never), "coding");
  assert.equal(requestTaskKind({ messages: [user("why")], providerOptions: { "orvlet-engine": { chat_template_kwargs: { enable_thinking: true } } } } as never), "reasoning");
  assert.equal(requestTaskKind({ messages: [user("x".repeat(120_000))] } as never), "longDocuments");
});

test("the preset fills unset knobs only; request values win; no preset changes nothing", () => {
  const presets = { chat: { temperature: 0.3, topK: 20, minP: 0.05, repetitionPenalty: 1.1 } };
  const applied = withTaskPreset({ messages: [user("hi")], temperature: 0.9 } as never, resolved(presets));
  assert.equal(applied.task, "chat");
  assert.equal(applied.request.temperature, 0.9);
  assert.equal(applied.request.topK, 20);
  assert.deepEqual(applied.applied, { topK: 20, minP: 0.05, repetitionPenalty: 1.1 });
  assert.deepEqual(applied.request.providerOptions?.["orvlet-engine"], { min_p: 0.05, repetition_penalty: 1.1 });
  const other = withTaskPreset({ messages: [user("hi")], tools: [{ name: "Edit" }] } as never, resolved(presets));
  assert.equal(other.task, "coding");
  assert.deepEqual(other.applied, {});
  const none = { messages: [user("hi")] } as never;
  assert.equal(withTaskPreset(none, resolved()).request, none);
});

test("every saved knob reaches the request, and model-card defaults leave it unchanged", () => {
  const presets = {
    chat: {
      temperature: 0.2, minP: 0.05, repetitionPenalty: 1.05, presencePenalty: 0.5, maxTokens: 1024,
      thinking: true, thinkingBudget: 512, contextLength: 8192, kvPrecision: "int8", kvSizeTokens: 4096,
      promptCacheRetention: "1h", draftDepth: 2, draftWidth: 1,
    },
  };
  const context: ModelInvocationContext = {};
  const applied = runWithModelInvocationContext(context, () => withTaskPreset({ messages: [user("hi")] } as never, resolved(presets)));
  assert.equal(applied.request.temperature, 0.2);
  assert.equal(applied.request.maxOutputTokens, 1024);
  assert.equal(applied.request.presencePenalty, 0.5);
  assert.equal(context.taskPresetRequestFields?.context_length, 8192);
  assert.equal(context.taskPresetRequestFields?.kv_precision, "int8");
  assert.equal(context.taskPresetRequestFields?.kv_size_tokens, 4096);
  assert.equal(context.taskPresetRequestFields?.prompt_cache_retention, "1h");
  assert.equal(context.taskPresetRequestFields?.ttl, 3600);
  assert.equal(context.taskPresetRequestFields?.draft_depth, 2);
  assert.equal(context.taskPresetRequestFields?.draft_width, 1);
  assert.equal(context.taskPresetRequestFields?.enable_thinking, true);
  assert.equal(context.taskPresetRequestFields?.thinking_budget, 512);
  assert.equal(context.taskPresetRequestFields?.reasoning_effort, "medium");
  const request = { messages: [user("hi")], temperature: 0.4 } as never;
  const skipped = runWithModelInvocationContext({ useModelCardDefaults: true }, () => withTaskPreset(request, resolved(presets)));
  assert.equal(skipped.request, request);
  assert.deepEqual(skipped.applied, {});
});

test("vision-perception turns auto-disable thinking unless explicitly requested and propagate max_image_tokens", () => {
  const imageMsg = {
    role: "user",
    content: [
      { type: "image", image: "data:image/png;base64,AAAA" },
      { type: "text", text: "Extract all text from this invoice." },
    ],
  } as never;
  const openAIImageMsg = {
    role: "user",
    content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "Describe this diagram." },
    ],
  } as never;
  const fileImageMsg = {
    role: "user",
    content: [
      { type: "file", mediaType: "image/jpeg", data: "AAAA" },
      { type: "text", text: "Transcribe the receipt." },
    ],
  } as never;

  assert.equal(requestTaskKind({ messages: [imageMsg] } as never), "vision-perception");
  assert.equal(requestTaskKind({ messages: [openAIImageMsg] } as never), "vision-perception");
  assert.equal(requestTaskKind({ messages: [fileImageMsg] } as never), "vision-perception");
  // Image + coding tools without OCR cue remains coding; explicit OCR cue routes to vision-perception.
  assert.equal(
    requestTaskKind({
      messages: [{ role: "user", content: [{ type: "image", image: "x" }, { type: "text", text: "Fix this button layout" }] }],
      tools: [{ name: "Edit" }],
    } as never),
    "coding",
  );
  assert.equal(
    requestTaskKind({ messages: [imageMsg], tools: [{ name: "Edit" }] } as never),
    "vision-perception",
  );

  // Even without saved user presets, Orvlet Engine vision-perception defaults to no-think.
  const autoCtx: ModelInvocationContext = {};
  const autoApplied = runWithModelInvocationContext(autoCtx, () =>
    withTaskPreset({ messages: [imageMsg] } as never, resolved()),
  );
  assert.equal(autoApplied.task, "vision-perception");
  assert.equal(autoApplied.applied.thinking, false);
  assert.equal(autoCtx.taskPresetRequestFields?.enable_thinking, false);
  assert.equal(autoCtx.taskPresetRequestFields?.reasoning_effort, "none");

  // Explicit user thinking request overrides the auto-nothink default.
  const explicitThinkCtx: ModelInvocationContext = {};
  const explicitThink = runWithModelInvocationContext(explicitThinkCtx, () =>
    withTaskPreset(
      { messages: [imageMsg], providerOptions: { "orvlet-engine": { chat_template_kwargs: { enable_thinking: true } } } } as never,
      resolved({ "vision-perception": { maxImageTokens: 1024 } }),
    ),
  );
  assert.equal(explicitThink.task, "vision-perception");
  assert.equal(explicitThink.applied.thinking, undefined);
  assert.equal(explicitThinkCtx.taskPresetRequestFields?.enable_thinking, undefined);
  assert.equal(explicitThinkCtx.taskPresetRequestFields?.reasoning_effort, undefined);
  assert.equal(explicitThinkCtx.taskPresetRequestFields?.max_image_tokens, 1024);
  assert.equal(explicitThink.request.providerOptions?.["orvlet-engine"]?.max_image_tokens, 1024);

  // Explicit reasoning_effort !== "none" also prevents forcing thinking off.
  const explicitEffortCtx: ModelInvocationContext = {};
  const explicitEffort = runWithModelInvocationContext(explicitEffortCtx, () =>
    withTaskPreset(
      { messages: [imageMsg], providerOptions: { "orvlet-engine": { reasoning_effort: "high" } } } as never,
      resolved(),
    ),
  );
  assert.equal(explicitEffort.applied.thinking, undefined);
  assert.equal(explicitEffortCtx.taskPresetRequestFields, undefined);

  // Saved vision-perception preset propagates max_image_tokens alongside default no-think.
  const presetCtx: ModelInvocationContext = {};
  const withMaxImg = runWithModelInvocationContext(presetCtx, () =>
    withTaskPreset({ messages: [imageMsg] } as never, resolved({ "vision-perception": { maxImageTokens: 768 } })),
  );
  assert.equal(presetCtx.taskPresetRequestFields?.enable_thinking, false);
  assert.equal(presetCtx.taskPresetRequestFields?.reasoning_effort, "none");
  assert.equal(presetCtx.taskPresetRequestFields?.max_image_tokens, 768);
  assert.equal(withMaxImg.applied.maxImageTokens, 768);

  // Non-engine provider without presets is untouched.
  const cloudReq = { messages: [imageMsg] } as never;
  const cloudOut = withTaskPreset(cloudReq, { providerId: "anthropic" } as never);
  assert.equal(cloudOut.request, cloudReq);
  assert.deepEqual(cloudOut.applied, {});
});
