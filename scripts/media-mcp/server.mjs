#!/usr/bin/env node
// Local stdio MCP server exposing ffmpeg edit tools with machine-readable contracts and
// ffprobe self-verification (specs/media-edit-mcp.md). Written from scratch against the public MCP SDK.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { listedTools } from "./contracts.mjs";
import { executeTool } from "./execute.mjs";

const server = new Server({ name: "orvlet-media-edit", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools() }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const result = await executeTool(req.params.name, req.params.arguments);
  const summary = result.ok
    ? `OK ${result.tool}: ${result.output} (verified ${result.checks.length} checks)`
    : `FAILED ${result.tool}: ${result.error?.message ?? "verification failed"} ${JSON.stringify({ checks: result.checks.filter((c) => !c.pass), measured: result.measured })}`;
  return { content: [{ type: "text", text: summary }], structuredContent: result, isError: !result.ok };
});

await server.connect(new StdioServerTransport());
