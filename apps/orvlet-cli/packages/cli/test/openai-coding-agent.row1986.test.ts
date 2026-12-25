// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/openai-coding-agent.row1986.test.ts
// Wiring test for the real-model arm of row 1986 and 1983: a loopback OpenAI-compatible stub plays a
// fixed model so the tool loop, profile tool lists and workspace bounds are checked without weights.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callTool, createOpenAiCodingAgent, realAgentTools } from "../src/eval-multi-turn/index.ts";

async function stub(replies: Array<Record<string, unknown>>) {
  let index = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain the body */ }
    const reply = replies[Math.min(index++, replies.length - 1)]!;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: reply }], usage: { prompt_tokens: 11, completion_tokens: 7 } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
}

test("bash-only offers exactly the shell; coding-agent offers the file tools too", () => {
  assert.deepEqual(realAgentTools("bash-only").map((tool) => tool.function.name), ["run_command"]);
  assert.deepEqual(realAgentTools("coding-agent").map((tool) => tool.function.name), ["read_file", "write_file", "edit_file", "list_files", "search", "run_command"]);
});

test("the real agent loop writes a file through the tool, counts usage and answers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "real-agent-"));
  const model = await stub([
    { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "slug.js", content: "module.exports = 1;\n" }) } }] },
    { role: "assistant", content: "Implemented the change." },
  ]);
  try {
    const agent = createOpenAiCodingAgent({ endpoint: model.url, model: "stub" });
    const answer = await agent.act("change slug.js", { root: dir, read: async () => undefined, write: async () => undefined });
    assert.equal(answer, "Implemented the change.");
    assert.equal(await readFile(join(dir, "slug.js"), "utf8"), "module.exports = 1;\n");
    assert.deepEqual({ requests: agent.usage.requests, toolCalls: agent.usage.toolCalls, prompt: agent.usage.promptTokens }, { requests: 2, toolCalls: 1, prompt: 22 });
  } finally {
    model.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the tool layer edits, lists, searches, runs a command and refuses an escaping path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "real-agent-tools-"));
  try {
    await callTool(dir, "write_file", { path: "src/a.js", content: "hello world\n" });
    assert.equal(await callTool(dir, "read_file", { path: "src/a.js" }), "hello world\n");
    assert.match(await callTool(dir, "edit_file", { path: "src/a.js", old_text: "world", new_text: "there" }), /edited/u);
    assert.equal(await readFile(join(dir, "src/a.js"), "utf8"), "hello there\n");
    assert.equal(await callTool(dir, "list_files", {}), "src/a.js");
    assert.equal(await callTool(dir, "search", { text: "there" }), "src/a.js");
    assert.match(await callTool(dir, "run_command", { command: "cat src/a.js" }), /exit 0\nhello there/u);
    assert.match(await callTool(dir, "write_file", { path: "../escape.txt", content: "x" }), /leaves the project/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
