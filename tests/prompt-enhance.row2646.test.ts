// Run with: pnpm exec tsx --test tests/prompt-enhance.row2646.test.ts
// Row 2646 (specs/prompt-enhance-row2646.md): the pure request/answer rules, the engine chat call, and
// Main's one-per-window handler.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPromptEnhanceMessages,
  parsePromptEnhanceAnswer,
  promptEnhanceRequestSchema,
} from "../packages/shared/src/prompt-enhance.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createEnginePromptEnhanceHandler } from "../packages/desktop/src/main/orvletEnginePromptEnhanceHandler.ts";

test("request schema: layout only for images, bounded prompt, strict fields", () => {
  assert.ok(promptEnhanceRequestSchema.safeParse({ action: "enhance", kind: "image", model: "m", prompt: "a cat", layout: true }).success);
  assert.ok(!promptEnhanceRequestSchema.safeParse({ action: "enhance", kind: "video", model: "m", prompt: "a cat", layout: true }).success);
  assert.ok(!promptEnhanceRequestSchema.safeParse({ action: "enhance", kind: "3d", model: "m", prompt: "   " }).success);
  assert.ok(!promptEnhanceRequestSchema.safeParse({ action: "enhance", kind: "3d", model: "m", prompt: "x".repeat(1501) }).success);
  assert.ok(!promptEnhanceRequestSchema.safeParse({ action: "enhance", kind: "3d", model: "m", prompt: "x", extra: 1 }).success);
});

test("messages: kind-specific system prompt, idea kept as user data, layout asks for JSON", () => {
  const image = buildPromptEnhanceMessages("image", "a cat", false);
  assert.equal(image[0]?.role, "system");
  assert.match(image[0]!.content, /text-to-image/);
  assert.equal(image[1]?.content, "Idea: a cat");
  assert.match(buildPromptEnhanceMessages("video", "x", false)[0]!.content, /camera movement/);
  assert.match(buildPromptEnhanceMessages("3d", "x", false)[0]!.content, /boxes, spheres and cylinders/);
  assert.match(buildPromptEnhanceMessages("image", "x", true)[0]!.content, /"layout"/);
});

test("answer parser strips think blocks, fences, labels and quotes", () => {
  const parsed = parsePromptEnhanceAnswer('<think>hmm</think>\nPrompt: "A fluffy cat\non a windowsill, golden light."', false);
  assert.deepEqual(parsed, { ok: true, enhanced: "A fluffy cat on a windowsill, golden light." });
  assert.deepEqual(parsePromptEnhanceAnswer("```\nA red cube\n```", false), { ok: true, enhanced: "A red cube" });
  assert.equal(parsePromptEnhanceAnswer("<think>only thinking", false).ok, false);
  assert.equal(parsePromptEnhanceAnswer("   ", false).ok, false);
  const long = parsePromptEnhanceAnswer("word ".repeat(2000), false);
  assert.ok(long.ok && long.enhanced.length <= 3500);
});

test("answer parser: layout is validated, never invented", () => {
  const good = parsePromptEnhanceAnswer(
    '```json\n{"prompt":"A dog by a tree","layout":[{"name":"dog","x":0.1,"y":0.5,"width":0.4,"height":0.4},{"name":"tree","x":0.6,"y":0.1,"width":0.3,"height":0.8}]}\n```',
    true,
  );
  assert.ok(good.ok);
  assert.equal(good.ok && good.enhanced, "A dog by a tree");
  assert.equal(good.ok && good.layout?.length, 2);
  const outside = parsePromptEnhanceAnswer('{"prompt":"A dog","layout":[{"name":"dog","x":0.8,"y":0.5,"width":0.4,"height":0.4}]}', true);
  assert.ok(outside.ok && outside.layout === undefined && /layout could not be read/.test(outside.layoutIssue ?? ""));
  assert.equal(outside.ok && outside.enhanced, "A dog");
  const tooMany = parsePromptEnhanceAnswer(
    JSON.stringify({ prompt: "p", layout: Array.from({ length: 9 }, (_, i) => ({ name: `o${i}`, x: 0, y: 0, width: 0.1, height: 0.1 })) }),
    true,
  );
  assert.ok(tooMany.ok && tooMany.layout === undefined);
  const plain = parsePromptEnhanceAnswer("A plain prompt without JSON", true);
  assert.ok(plain.ok && plain.enhanced === "A plain prompt without JSON" && plain.layout === undefined && plain.layoutIssue);
});

function fakeEngine() {
  const calls: { url: string; body?: Record<string, unknown>; auth: string | null }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, ...(body ? { body } : {}), auth: new Headers(init.headers).get("authorization") });
    if (url.endsWith("/models")) {
      return Response.json({ data: [{ id: "chat-a", capabilities: ["chat"] }, { id: "emb", capabilities: ["embeddings"] }, { id: "chat-b", capabilities: ["chat", "vision"] }] });
    }
    return Response.json({ model: "chat-a", choices: [{ message: { content: "<think>x</think>A detailed cat photo, soft light." } }] });
  }) as unknown as typeof fetch;
  return { calls, media: createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: "http://127.0.0.1:1234/v1", token: "t" }), fetch: fetchImpl }) };
}

test("service: lists chat models and calls /chat/completions once with thinking off", async () => {
  const { calls, media } = fakeEngine();
  assert.deepEqual(await media.promptEnhanceModels(), ["chat-a", "chat-b"]);
  const outcome = await media.enhancePrompt({ kind: "image", model: " chat-a ", prompt: " a cat " });
  assert.equal(outcome.enhanced, "A detailed cat photo, soft light.");
  assert.equal(outcome.original, "a cat");
  assert.equal(outcome.kind, "image");
  const chat = calls.filter((call) => call.url.endsWith("/chat/completions"));
  assert.equal(chat.length, 1);
  assert.equal(chat[0]?.body?.model, "chat-a");
  assert.equal(chat[0]?.body?.enable_thinking, false);
  assert.equal(chat[0]?.body?.stream, false);
  assert.equal(chat[0]?.auth, "Bearer t");
  await assert.rejects(media.enhancePrompt({ kind: "video", model: "chat-a", prompt: "x", layout: true }), /only available for image/);
  await assert.rejects(media.enhancePrompt({ kind: "video", model: "chat-a", prompt: "  " }), /takes 1–1500/);
  const remote = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: "http://192.168.1.2:1/v1", token: "t" }) });
  await assert.rejects(remote.enhancePrompt({ kind: "image", model: "m", prompt: "x" }), /not a loopback/);
  const empty = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: "http://127.0.0.1:1234/v1", token: "t" }),
    fetch: (async () => Response.json({ choices: [{ message: { content: "<think>only</think>" } }] })) as unknown as typeof fetch,
  });
  await assert.rejects(empty.enhancePrompt({ kind: "image", model: "m", prompt: "x" }), /returned no prompt/);
});

test("Main handler: validates, refuses a second concurrent enhance in the same window", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const handle = createEnginePromptEnhanceHandler({
    promptEnhanceModels: async () => ["chat-a"],
    enhancePrompt: async (request) => {
      await gate;
      return { kind: request.kind, model: request.model, original: request.prompt, enhanced: "Rich prompt" };
    },
  });
  assert.deepEqual(await handle(1, { action: "models" }), { ok: true, action: "models", models: ["chat-a"] });
  assert.deepEqual(await handle(1, { action: "enhance", kind: "image" }), { ok: false, message: "Prompt Enhance sent an invalid request." });
  const request = { action: "enhance", kind: "3d", model: "chat-a", prompt: "a table" };
  const first = handle(1, request);
  const second = await handle(1, request);
  assert.deepEqual(second, { ok: false, message: "A prompt is already being enhanced in this window." });
  const other = handle(2, request);
  release();
  const done = await first;
  assert.ok(done.ok && done.action === "enhance" && done.enhanced === "Rich prompt");
  assert.ok((await other).ok);
  const failing = createEnginePromptEnhanceHandler({
    promptEnhanceModels: async () => [],
    enhancePrompt: async () => {
      throw new Error("The Orvlet Engine answered 503.");
    },
  });
  assert.deepEqual(await failing(1, request), { ok: false, message: "The Orvlet Engine answered 503." });
});
