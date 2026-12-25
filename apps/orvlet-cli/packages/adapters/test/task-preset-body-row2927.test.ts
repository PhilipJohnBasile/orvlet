// Row 2927: task-preset fields fill only missing keys on an Orvlet Engine JSON body.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { createOrvletPromptCacheEligibilityFetch } from "../src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts";

const ENGINE = "http://127.0.0.1:43123/v1";

async function sent(body: Record<string, unknown>, fields?: Record<string, string | number | boolean>, providerId = "orvlet-engine") {
  let parsed: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (request, init) => {
    const text = typeof init?.body === "string" ? init.body : request instanceof Request ? await request.text() : "{}";
    parsed = JSON.parse(text) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestFetch = createOrvletPromptCacheEligibilityFetch({ fetch, providerId, baseURL: providerId === "orvlet-engine" ? ENGINE : "http://127.0.0.1:9/v1" });
  const request = new Request(`${ENGINE}/chat/completions`, { method: "POST", body: JSON.stringify(body) });
  await runWithModelInvocationContext(fields ? { taskPresetRequestFields: fields } : {}, () => requestFetch(request));
  return parsed!;
}

test("missing preset fields are added and fields the request already set stay", async () => {
  const body = await sent(
    { model: "m", ttl: 12, temperature: 0.9 },
    { context_length: 8192, ttl: 3600, prompt_cache_retention: "1h", min_p: 0.05, draft_depth: 2, draft_width: 1 },
  );
  assert.equal(body.context_length, 8192);
  assert.equal(body.ttl, 12);
  assert.equal(body.temperature, 0.9);
  assert.equal(body.prompt_cache_retention, "1h");
  assert.equal(body.min_p, 0.05);
  assert.equal(body.draft_depth, 2);
  assert.equal(body.draft_width, 1);
});

test("preset fields stay off other providers", async () => {
  const body = await sent({ model: "m" }, { context_length: 8192 }, "fixture");
  assert.equal("context_length" in body, false);
});

test("vision-perception auto-nothink and max_image_tokens reach Orvlet Engine JSON body without overriding explicit fields", async () => {
  const body = await sent(
    { model: "vlm" },
    { enable_thinking: false, reasoning_effort: "none", max_image_tokens: 1024 },
  );
  assert.equal(body.enable_thinking, false);
  assert.equal(body.reasoning_effort, "none");
  assert.equal(body.max_image_tokens, 1024);

  const explicit = await sent(
    { model: "vlm", enable_thinking: true, reasoning_effort: "high", max_image_tokens: 2048 },
    { enable_thinking: false, reasoning_effort: "none", max_image_tokens: 1024 },
  );
  assert.equal(explicit.enable_thinking, true);
  assert.equal(explicit.reasoning_effort, "high");
  assert.equal(explicit.max_image_tokens, 2048);
});
