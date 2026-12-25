// Run with: pnpm exec tsx --test tests/provider-host-keeper-chat.test.ts
// The keeper-local `chat` control method and the control allow-list (specs/persistent-provider-hosts.md,
// "CLI parity"): only a fixed request shape reaches the engine, and the body sent is OpenAI-shaped.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { CONTROL_METHODS } from "../packages/shared/src/provider-host/keeper.ts";
import { keeperChatBody, parseKeeperChatParams, runKeeperChat } from "../packages/shared/src/provider-host/keeper-chat.ts";

test("the control allow-list adds loadedModels, and chat stays keeper-local", () => {
  assert.ok(CONTROL_METHODS.has("loadedModels"));
  assert.equal(CONTROL_METHODS.has("chat"), false);
  assert.equal(CONTROL_METHODS.has("startDownload"), false);
});

test("chat params: a fixed shape, bounded values, everything else refused", () => {
  const ok = parseKeeperChatParams({ model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 8, temperature: 0.5, ttl: 60 });
  assert.ok(ok.ok);
  assert.deepEqual(keeperChatBody(ok.value), {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 8,
    temperature: 0.5,
    ttl: 60,
  });
  for (const excludeThinkingBlocks of [false, true]) {
    const messages = [{ role: "assistant", content: "answer", reasoning_content: "earlier reasoning" }];
    const policy = parseKeeperChatParams({ model: "m", messages, excludeThinkingBlocks });
    assert.ok(policy.ok);
    assert.equal(keeperChatBody(policy.value).exclude_thinking_blocks, excludeThinkingBlocks);
    assert.deepEqual(keeperChatBody(policy.value).messages, messages);
  }
  for (const bad of [
    { model: "m", messages: [{ role: "assistant", content: "", reasoning_content: "😀".repeat(262145) }] },
    { model: "m", messages: [{ role: "user", content: "", reasoning_content: "unexpected" }] },
    { model: "m", messages: [{ role: "assistant", content: "" }], excludeThinkingBlocks: "false" },
    undefined,
    { model: "m" },
    { model: "", messages: [{ role: "user", content: "x" }] },
    { model: "m", messages: [] },
    { model: "m", messages: [{ role: "tool", content: "x" }] },
    { model: "m", messages: [{ role: "user", content: 1 }] },
    { model: "m", messages: [{ role: "user", content: "x", name: "n" }] },
    { model: "m", messages: [{ role: "user", content: "x" }], tools: [] },
    { model: "m", messages: [{ role: "user", content: "x" }], url: "http://elsewhere" },
    { model: "m", messages: [{ role: "user", content: "x" }], maxTokens: 0 },
    { model: "m", messages: [{ role: "user", content: "x" }], temperature: 3 },
    { model: "m", messages: [{ role: "user", content: "x" }], ttl: 86_401 },
    { model: "m", messages: [{ role: "user", content: "x".repeat(1024 * 1024 + 1) }] },
    { model: "m", messages: Array.from({ length: 257 }, () => ({ role: "user", content: "x" })) },
  ]) {
    assert.equal(parseKeeperChatParams(bad).ok, false, JSON.stringify(bad)?.slice(0, 80));
  }
});

test("runKeeperChat streams deltas with the engine token, returns usage, and reports engine errors", async (t) => {
  const seen: { authorization?: string; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}), body });
      if ((JSON.parse(body) as { model: string }).model === "bad") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "ttl must be a whole number of seconds from 0 to 86400." } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "A" } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "B" }, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const events: string[] = [];
  const result = await runKeeperChat({
    port,
    token: "f".repeat(64),
    params: { model: "m", messages: [{ role: "user", content: "hi" }] },
    signal: new AbortController().signal,
    onEvent: (event) => events.push(`${event.event}:${event.text}`),
  });
  assert.deepEqual(events, ["reasoning:think", "delta:A", "delta:B"]);
  assert.deepEqual(result, { text: "AB", reasoning: "think", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 1 } });
  assert.equal(seen[0]?.authorization, `Bearer ${"f".repeat(64)}`);
  await assert.rejects(
    runKeeperChat({ port, token: "f".repeat(64), params: { model: "bad", messages: [{ role: "user", content: "hi" }] }, signal: new AbortController().signal, onEvent: () => {} }),
    /ttl must be a whole number/u,
  );
});
