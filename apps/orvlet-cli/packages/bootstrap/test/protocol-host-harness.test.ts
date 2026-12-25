// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/protocol-host-harness.test.ts
// The scripted model must record every streamed request, including one without tools: the compaction
// summary request drops its tools when the agent has more than 100 (compact-active-model.ts). The
// harness once treated "no tools" as a title request, which hid the compaction request and made
// agent-customization-e2e time out once the built-in tool set grew past 100 (2026-10-20).
import assert from "node:assert/strict";
import test from "node:test";
import { startModel } from "./protocol-host-harness.ts";

async function post(port: number, body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.text();
}

test("a streamed request without tools is a recorded step; a non-streamed one is a title", async () => {
  const model = await startModel();
  try {
    model.script.push({ kind: "deltas", parts: ["<summary>s</summary>"] });
    const streamed = await post(model.port, { stream: true, messages: [{ role: "user", content: "summarize" }] });
    assert.match(streamed, /<summary>s<\/summary>/u);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(model.requests[0]!.tools, []);
    assert.equal(model.script.length, 0, "the scripted step was consumed");

    const title = await post(model.port, { messages: [{ role: "user", content: "title" }] });
    assert.match(title, /Fixture title/u);
    assert.equal(model.requests.length, 1, "a title request is not recorded");
  } finally {
    await model.close();
  }
});
