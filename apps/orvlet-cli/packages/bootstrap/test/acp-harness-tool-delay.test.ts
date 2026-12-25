// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-harness-tool-delay.test.ts
// The scripted model's optional think time before a tool call (acp-harness.ts `delayMs`), used by
// scripts/acceptance/computer-use-real-app.mjs to leave the live preview time to refresh between
// find_text and the click (row 436). Without delayMs a tool call streams at once.
import assert from "node:assert/strict";
import test from "node:test";
import { startFakeModel } from "./acp-harness.ts";

const TOOLS = [{ type: "function", function: { name: "probe", parameters: { type: "object", properties: {} } } }];

async function timeToToolCall(port: number): Promise<{ elapsedMs: number; body: string }> {
  const started = Date.now();
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture-model", stream: true, tools: TOOLS, messages: [{ role: "user", content: "go" }] }),
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let elapsedMs = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    body += decoder.decode(value, { stream: true });
    if (elapsedMs < 0 && body.includes("tool_calls")) elapsedMs = Date.now() - started;
  }
  return { elapsedMs, body };
}

test("a tool call step with delayMs streams after that think time; without it at once", async () => {
  let delayMs: number | undefined = 400;
  const model = await startFakeModel([], {
    respond: () => ({ toolCall: { id: "call_1", name: "probe", arguments: {} }, ...(delayMs ? { delayMs } : {}) }),
  });
  try {
    const slow = await timeToToolCall(model.port);
    assert.ok(slow.elapsedMs >= 380, `the tool call waited for the think time (${slow.elapsedMs} ms)`);
    assert.match(slow.body, /"name":"probe"/u);
    assert.match(slow.body, /\[DONE\]/u);

    delayMs = undefined;
    const fast = await timeToToolCall(model.port);
    assert.ok(fast.elapsedMs >= 0 && fast.elapsedMs < 300, `no think time without delayMs (${fast.elapsedMs} ms)`);
    assert.equal(model.turnRequests.length, 2);
  } finally {
    await model.close();
  }
});

test("a client that disconnects during the think time ends the step without a tool call", async () => {
  const model = await startFakeModel([], {
    respond: () => ({ toolCall: { id: "call_1", name: "probe", arguments: {} }, delayMs: 5_000 }),
  });
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = fetch(`http://127.0.0.1:${model.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture-model", stream: true, tools: TOOLS, messages: [{ role: "user", content: "go" }] }),
      signal: controller.signal,
    }).then((response) => response.text());
    // Leave while the model is still thinking (nothing has been streamed yet).
    await new Promise((done) => setTimeout(done, 300));
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(model.turnRequests.length, 1);
    // close() resolves only after the server dropped the connection: the pending timer did not hold it.
    await model.close();
    assert.ok(Date.now() - started < 4_000, `the think-time timer was cleared when the client left (${Date.now() - started} ms)`);
  } finally {
    await model.close().catch(() => {});
  }
});
