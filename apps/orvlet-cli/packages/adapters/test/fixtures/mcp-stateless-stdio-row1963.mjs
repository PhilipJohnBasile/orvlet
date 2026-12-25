// Loopback-free stdio MCP fixture: stateless era only. Logs each request to the file in argv[2].
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv[2];
const meta = { "io.modelcontextprotocol/serverInfo": { name: "stateless-stdio", version: "1" } };
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  appendFileSync(log, `${JSON.stringify({ method: message.method, meta: message.params?._meta ?? null })}\n`);
  if (message.id === undefined) return;
  const done = (result) => send({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", _meta: meta, ...result } });
  if (message.method === "server/discover") return done({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
  if (message.method === "tools/list") return done({ tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
  if (message.method === "tools/call") return done({ content: [{ type: "text", text: "ok" }] });
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
});
