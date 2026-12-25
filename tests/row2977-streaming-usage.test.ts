import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { runKeeperChat } from "../packages/shared/src/provider-host/keeper-chat.ts";

// Row 2977 `runKeeperChat` Node client parser test: it proves the keeper's streaming parser records
// the `usage` chunk that follows the finish chunk in an OpenAI SSE stream. It is NOT an OrvletEngine
// proof; the engine-side fix (the usage chunk emitted before a post-generation tool-validation error)
// is tested in Swift by `Row2977StreamingUsageTests`.
test("row 2977: runKeeperChat parser records the final usage chunk that follows the finish chunk", async (t) => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 2 } } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const result = await runKeeperChat({
    port,
    token: "f".repeat(64),
    params: { model: "m", messages: [{ role: "user", content: "hi" }] },
    signal: new AbortController().signal,
    onEvent: () => {},
  });
  assert.equal(result.usage?.promptTokens, 7);
  assert.equal(result.usage?.completionTokens, 3);
  assert.equal(result.usage?.cachedPromptTokens, 2);
});
