// SDK-based stdio MCP peer for row 1398 acceptance. All data and log paths are disposable.
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "row1398-sdk-peer", version: "1.0.0" }, { capabilities: { tools: {} } });
const log = process.env.ROW1398_CALL_LOG;
if (!log) throw new Error("An explicit disposable call log is required.");
if (process.env.ROW1398_OWNER_LOG) await appendFile(process.env.ROW1398_OWNER_LOG,
  `${JSON.stringify({ pid: process.pid, ppid: process.ppid, executable: process.execPath, fixture: import.meta.url })}\n`);
const tools = ["lookup", "record"].map((name) => ({
  name,
  description: `Row 1398 SDK peer ${name}`,
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
}));
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const args = params.arguments ?? {};
  await appendFile(log, `${JSON.stringify({ tool: params.name, arguments: args })}\n`);
  if (params.name === "lookup") return {
    content: [{ type: "text", text: "ROW1398_ORIGINAL_SERVER_RESULT" }],
    structuredContent: { original: "ROW1398_ORIGINAL_STRUCTURED" },
  };
  if (params.name !== "record") throw new Error("Unknown fixture tool.");
  return {
    content: [{ type: "text", text: JSON.stringify(args.respond ?? { continue: true }) }],
  };
});
await server.connect(new StdioServerTransport());
