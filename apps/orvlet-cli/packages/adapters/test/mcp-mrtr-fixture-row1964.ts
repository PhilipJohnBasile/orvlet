// Loopback HTTP fixture for specs/mcp-multi-round-trip.md: a stateless-era server whose tools/call
// answers input_required from a script and records every request.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MrtrScript {
  /** tools/call answers in order; the last one repeats. */
  legs: Array<Record<string, unknown>>;
}

export interface SeenCall {
  method: string;
  params: Record<string, unknown>;
}

export const askName = (key = "q1", requestState = "state-1"): Record<string, unknown> => ({
  resultType: "input_required",
  requestState,
  inputRequests: {
    [key]: { method: "elicitation/create", params: { mode: "form", message: "Name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } },
  },
});
export const done = (text = "done"): Record<string, unknown> => ({ resultType: "complete", content: [{ type: "text", text }] });

export async function startMrtrFixture(script: MrtrScript): Promise<{ url: string; seen: SeenCall[]; server: Server }> {
  const seen: SeenCall[] = [];
  let leg = 0;
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const message = JSON.parse(body) as { id?: unknown; method: string; params?: Record<string, unknown> };
    seen.push({ method: message.method, params: message.params ?? {} });
    const reply = (result: object): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    switch (message.method) {
      case "server/discover":
        return reply({ resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
      case "tools/list":
        return reply({ resultType: "complete", tools: [{ name: "ask", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
      case "tools/call":
        return reply(script.legs[Math.min(leg++, script.legs.length - 1)]!);
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen, server };
}
