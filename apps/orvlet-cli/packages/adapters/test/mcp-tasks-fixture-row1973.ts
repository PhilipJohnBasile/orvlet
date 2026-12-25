// Loopback HTTP fixture for specs/mcp-tasks-extension.md: a stateless-era server that answers
// tools/call with a task handle and then serves tasks/get, tasks/update, tasks/cancel from a script.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface TaskScript {
  /** `tasks/get` answers in order; the last one repeats. */
  gets: Array<Record<string, unknown>>;
  pollIntervalMs?: number;
  /** HTTP status for every tasks/get instead of an answer. */
  getHttpStatus?: number;
  /** Answer to the listen request: "sse" holds a stream open, otherwise method-not-found. */
  listen?: "sse";
}

export interface SeenRequest {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

export async function startTasksFixture(script: TaskScript): Promise<{ url: string; seen: SeenRequest[]; server: Server; notify(): void }> {
  const seen: SeenRequest[] = [];
  let getIndex = 0;
  let listenResponse: ServerResponse | undefined;
  let listenId: unknown;
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const message = JSON.parse(body) as { id?: unknown; method: string; params?: Record<string, unknown> };
    seen.push({ method: message.method, params: message.params ?? {}, at: Date.now() });
    const json = (value: unknown): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const complete = (result: object): void => json({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } });
    switch (message.method) {
      case "server/discover":
        return complete({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, ttlMs: 0, cacheScope: "private" });
      case "tools/list":
        return complete({ tools: [{ name: "slow", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
      case "tools/call":
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: { resultType: "task", taskId: "task-1", status: "working", createdAt: "2026-10-29T00:00:00Z", lastUpdatedAt: "2026-10-29T00:00:00Z", ttlMs: 60_000, pollIntervalMs: script.pollIntervalMs ?? 1 },
        });
      case "tasks/get": {
        if (script.getHttpStatus) return void response.writeHead(script.getHttpStatus).end();
        const entry = script.gets[Math.min(getIndex++, script.gets.length - 1)]!;
        return complete({ taskId: "task-1", createdAt: "2026-10-29T00:00:00Z", lastUpdatedAt: "2026-10-29T00:00:01Z", ttlMs: 60_000, ...entry });
      }
      case "tasks/update":
      case "tasks/cancel":
        return complete({});
      case "subscriptions/listen":
        if (script.listen !== "sse") return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        listenResponse = response;
        listenId = message.id;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: message.params?.notifications ?? {}, _meta: { "io.modelcontextprotocol/subscriptionId": message.id } } })}\n\n`);
        return;
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    seen,
    server,
    notify() {
      listenResponse?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tasks", params: { taskId: "task-1", status: "working", createdAt: "x", lastUpdatedAt: "y", ttlMs: null, _meta: { "io.modelcontextprotocol/subscriptionId": listenId } } })}\n\n`);
    },
  };
}
