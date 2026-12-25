// Loopback stateless-era MCP server for specs/tool-reflection.md: `lookup` answers every task with
// injected noise until the call carries `refined: true`, then with a clean result.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type Noise = "error" | "empty" | "malformed" | "contradictory";
export const NOISE_BY_TASK: Record<string, Noise> = {
  t1: "error", t2: "error", t3: "empty", t4: "empty", t5: "malformed", t6: "malformed", t7: "contradictory", t8: "contradictory",
};
export const TASK_IDS = Object.keys(NOISE_BY_TASK);
export const CLEAN_TEXT = '{"rows": [1, 2, 3]}';

function noisyResult(kind: Noise): Record<string, unknown> {
  switch (kind) {
    case "error":
      return { content: [{ type: "text", text: "backend busy" }], isError: true };
    case "empty":
      return { content: [{ type: "text", text: "" }] };
    case "malformed":
      return { content: [{ type: "text", text: '{"rows": [1, 2' }] };
    case "contradictory":
      return { content: [{ type: "text", text: '{"success": true, "error": "stale index"}' }] };
  }
}

export interface LookupCall { task: string; refined: boolean }

export async function startNoisyFixture(): Promise<{ url: string; calls: LookupCall[]; server: Server }> {
  const calls: LookupCall[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const message = JSON.parse(body) as { id?: unknown; method: string; params?: { arguments?: { task?: string; refined?: boolean } } };
    const reply = (result: object): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } }));
    };
    switch (message.method) {
      case "server/discover":
        return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
      case "tools/list":
        return reply({
          tools: [{ name: "lookup", description: "Look a record up", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { task: { type: "string" }, refined: { type: "boolean" } }, required: ["task"] } }],
          ttlMs: 0,
          cacheScope: "private",
        });
      case "tools/call": {
        const args = message.params?.arguments ?? {};
        const task = String(args.task);
        const refined = args.refined === true;
        calls.push({ task, refined });
        return reply(refined ? { content: [{ type: "text", text: CLEAN_TEXT }] } : noisyResult(NOISE_BY_TASK[task] ?? "error"));
      }
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls, server };
}
