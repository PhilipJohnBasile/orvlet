// Fixture MCP servers: real JSON-RPC over HTTP, bound to 127.0.0.1 on an ephemeral port.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpPort } from "./types.js";

const COMPONENTS = ["api", "ui", "db", "auth"];
const TICKETS = Array.from({ length: 40 }, (_, i) => ({ id: `T-${i + 1}`, component: COMPONENTS[i % COMPONENTS.length], status: i % 5 === 0 ? "closed" : "open" }));
const METRICS: Record<string, number> = { error_rate: 0.031, latency_p95_ms: 412 };
const PAGES = [
  { title: "Data retention policy", body: "retention of logs" },
  { title: "Install guide", body: "steps" },
  { title: "Backup and retention", body: "retention windows" },
];

type Handler = (args: Record<string, unknown>) => unknown;
const SERVERS: Record<string, Record<string, Handler>> = {
  tickets: {
    list_tickets: () => TICKETS.filter((t) => t.status === "open"),
    get_ticket: (a) => TICKETS.find((t) => t.id === a.id) ?? { error: "not found" },
  },
  metrics: {
    list_metrics: () => Object.entries(METRICS).map(([name, value]) => ({ name, value })),
    get_metric: (a) => ({ name: a.name, value: METRICS[String(a.name)] ?? null }),
  },
  docs: {
    search_docs: (a) => PAGES.filter((p) => p.body.includes(String(a.query ?? "\u0000"))),
  },
};

function rpc(server: string, body: unknown): unknown {
  const req = body as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  const tools = SERVERS[server] ?? {};
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
  if (req.method === "initialize") return ok({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: `fixture-${server}`, version: "1" } });
  if (req.method === "tools/list") return ok({ tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: "object" } })) });
  if (req.method === "tools/call") {
    const handler = tools[req.params?.name ?? ""];
    if (!handler) return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "unknown tool" } };
    return ok({ content: [{ type: "text", text: JSON.stringify(handler(req.params?.arguments ?? {})) }] });
  }
  return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "method not found" } };
}

export interface FixtureMcp extends McpPort {
  urls: Record<string, string>;
  close(): Promise<void>;
}

export async function startFixtureMcpServers(): Promise<FixtureMcp> {
  const servers: Server[] = [];
  const urls: Record<string, string> = {};
  try {
    for (const name of Object.keys(SERVERS)) {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          let out: unknown;
          try {
            out = rpc(name, JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            out = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } };
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        });
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      urls[name] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    }
  } catch (error) {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    throw error;
  }
  let id = 0;
  return {
    urls,
    async call(server, tool, args) {
      const url = urls[server];
      if (!url) throw new Error(`Unknown fixture MCP server ${server}.`);
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await response.json()) as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
      if (json.error) throw new Error(`MCP ${server}/${tool} failed: ${json.error.message ?? "error"}`);
      return json.result?.content?.[0]?.text ?? "";
    },
    async close() {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}

const BRIEF_CALL = /mcp:(\w+)\/(\w+)\s*(\{[^}]*\})?/gu;

/** The scripted subagent: runs every `mcp:<server>/<tool> {args}` in the brief and condenses. */
export async function scriptedSubagent(subagent: string, brief: string, mcp: McpPort): Promise<string> {
  const lines: string[] = [];
  for (const match of brief.matchAll(BRIEF_CALL)) {
    const text = await mcp.call(match[1] ?? "", match[2] ?? "", match[3] ? (JSON.parse(match[3]) as Record<string, unknown>) : {});
    const parsed = JSON.parse(text) as unknown;
    lines.push(`${match[1]}/${match[2]} returned ${Array.isArray(parsed) ? parsed.length : 1} item(s)`);
  }
  if (lines.length === 0) return `[${subagent}] The brief named no MCP call.`;
  return [`[${subagent}]`, ...lines.map((l) => `FACT: ${l}`)].join("\n");
}
