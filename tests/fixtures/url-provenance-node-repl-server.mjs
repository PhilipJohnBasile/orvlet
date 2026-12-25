// Stand-in stdio "node_repl" MCP peer for row 1495 (specs/url-provenance-admission.md). It never
// runs the cell: it records each js call it receives, so a test proves which Browser Use cells
// reached the runtime (where the real node_repl would have opened, fetched or typed) and which a
// denied prompt stopped before anything left the agent.
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const log = process.env.ROW1495_NODE_REPL_LOG;
if (!log) throw new Error("An explicit disposable call log is required.");
const server = new Server({ name: "row1495-node-repl", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: "js",
    description: "Runs a JavaScript cell (row 1495 recorder).",
    inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  }],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  await appendFile(log, `${JSON.stringify({ tool: params.name, arguments: params.arguments ?? {} })}\n`);
  return { content: [{ type: "text", text: "cell recorded" }] };
});
await server.connect(new StdioServerTransport());
