import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { serveMcp } from "../src/game-studio/mcpStdioServer.js";

function createLineReader(stream: PassThrough): () => Promise<Record<string, unknown>> {
  const queue: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else queue.push(line);
    }
  });
  return async () => {
    const raw = queue.shift() ?? (await new Promise<string>((resolve) => waiters.push(resolve)));
    return JSON.parse(raw) as Record<string, unknown>;
  };
}

test("Game Studio stdio MCP server speaks MCP 2026-07-28 and keeps legacy initialize compatible", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const nextLine = createLineReader(output);
  let toolCalls = 0;

  const done = serveMcp({
    name: "orvlet-game-tools",
    version: "2.4.0",
    tools: [
      {
        name: "step_frame",
        description: "Step one emulator frame",
        inputSchema: { type: "object", properties: { frames: { type: "integer" } } },
        async run(args) {
          toolCalls += 1;
          return { text: `stepped ${String(args.frames ?? 1)}`, structured: { frames: args.frames ?? 1 } };
        },
      },
    ],
    input,
    output,
  });

  const send = (message: Record<string, unknown>) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  // Modern 2026-07-28 discovery + list caching + tool call.
  send({
    id: 1,
    method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  });
  const discovered = (await nextLine()) as { result: Record<string, unknown> };
  assert.equal(discovered.result.resultType, "complete");
  assert.equal(discovered.result.cacheScope, "private");
  assert.ok((discovered.result.supportedVersions as string[]).includes("2026-07-28"));

  send({
    id: 2,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  });
  const listed = (await nextLine()) as { result: Record<string, unknown> };
  assert.equal(listed.result.resultType, "complete");
  assert.equal(listed.result.ttlMs, 300_000);
  assert.equal(listed.result.cacheScope, "private");

  send({
    id: 3,
    method: "tools/call",
    params: {
      name: "step_frame",
      arguments: { frames: 2 },
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    },
  });
  const called = (await nextLine()) as { result: Record<string, unknown> };
  assert.equal(called.result.resultType, "complete");
  assert.equal(called.result.isError, false);
  assert.equal(toolCalls, 1);

  // Unknown modern protocol version returns -32022 with supportedVersions.
  send({
    id: 4,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
  });
  const badVer = (await nextLine()) as { error: { code: number; data?: { supportedVersions?: string[] } } };
  assert.equal(badVer.error.code, -32022);
  assert.ok(badVer.error.data?.supportedVersions?.includes("2026-07-28"));

  // Oversized argument tree rejected with -32602 before calling tool.
  send({
    id: 5,
    method: "tools/call",
    params: {
      name: "step_frame",
      arguments: { payload: Array.from({ length: 10_005 }, (_, i) => i) },
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    },
  });
  const huge = (await nextLine()) as { error: { code: number; message: string } };
  assert.equal(huge.error.code, -32602);
  assert.match(huge.error.message, /10000 elements/u);
  assert.equal(toolCalls, 1);

  // Legacy initialize still negotiates 2025-06-18 cleanly.
  send({ id: 6, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const init = (await nextLine()) as { result: Record<string, unknown> };
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.resultType, undefined);

  input.end();
  await done;
});
