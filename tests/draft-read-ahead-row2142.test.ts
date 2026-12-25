// Run with: pnpm exec tsx --test tests/draft-read-ahead-row2142.test.ts
// Row 2142 (specs/orvlet-engine-draft-read-ahead-row-2142.md): the Main-side read-ahead talks only
// to the owned loopback engine, on the conversation's partition key, and validates its receipt.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  orvletEngineDraftRequestSchema,
  orvletEngineDraftReceiptSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  conversationPromptCacheKey,
  draftEngineReadAhead,
} from "../packages/desktop/src/main/orvletEngineDraftReadAhead.ts";

const RECEIPT = {
  object: "orvlet.draft",
  model: "Qwen3-1.7B-4bit",
  partition: "pc-0123456789abcdef",
  prefilled: true,
  draft_characters: 22,
  prompt_tokens: 21,
  cached_tokens: 0,
  kept_tokens: 21,
  output_tokens: 0,
};

test("the read-ahead posts only to the owned loopback engine on the conversation's key", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(RECEIPT), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const receipt = await draftEngineReadAhead(
    43123,
    "engine-token",
    {
      model: "Qwen3-1.7B-4bit",
      messages: [{ role: "user", content: "Earlier question." }],
      draft: "hello world this is a ",
      sessionId: "session-1",
    },
    fetchImpl,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:43123/v1/draft");
  assert.equal(new URL(calls[0]!.url).hostname, "127.0.0.1", "no network beyond loopback");
  assert.equal(calls[0]!.init.method, "POST");
  assert.deepEqual(calls[0]!.init.headers, {
    "Content-Type": "application/json",
    Authorization: "Bearer engine-token",
  });
  const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
  assert.equal(body.draft, "hello world this is a ");
  assert.deepEqual(body.messages, [{ role: "user", content: "Earlier question." }]);
  assert.equal(
    body.prompt_cache_key,
    `orvlet-${createHash("sha256").update("session-1").digest("hex").slice(0, 32)}`,
    "the sent turn's partition key",
  );
  assert.equal(body.prompt_cache_key, conversationPromptCacheKey("session-1"));
  assert.equal(receipt.object, "orvlet.draft");
  assert.equal(receipt.kept_tokens, 21);
});

test("an engine refusal is an error the caller may ignore, not a receipt", async () => {
  const fetchImpl = (async () =>
    new Response("busy", { status: 409 })) as typeof fetch;
  await assert.rejects(
    draftEngineReadAhead(
      43123,
      "engine-token",
      { model: "m", messages: [], draft: "hello there friend", sessionId: "s" },
      fetchImpl,
    ),
    /HTTP 409/u,
  );
});

test("the request and receipt schemas refuse extra fields and invalid values", () => {
  assert.equal(orvletEngineDraftRequestSchema.safeParse({
    model: "m",
    messages: [],
    draft: "hello there friend",
    sessionId: "s",
  }).success, true);
  assert.equal(orvletEngineDraftRequestSchema.safeParse({
    model: "m",
    messages: [],
    draft: "hello there friend",
    sessionId: "s",
    stream: true,
  }).success, false);
  assert.equal(orvletEngineDraftRequestSchema.safeParse({
    model: "m",
    messages: [{ role: "system", content: "no" }],
    draft: "hello there friend",
    sessionId: "s",
  }).success, false);
  assert.equal(orvletEngineDraftReceiptSchema.safeParse({ ...RECEIPT, output_tokens: 1 }).success, false);
});
