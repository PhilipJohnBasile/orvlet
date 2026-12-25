// Disposable stdio MCP peer for row 1445 real-app acceptance. It returns the provider-neutral
// captured evidence envelope from specs/mcp-apps.md and records every call it receives.
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const log = process.env.ROW1445_CALL_LOG;
if (!log) throw new Error("An explicit disposable call log is required.");
const server = new Server({ name: "row1445-evidence", version: "1.0.0" }, { capabilities: { tools: {} } });
const tools = ["lookup_issue", "lookup_unsupported"].map((name) => ({
  name,
  description: `Row 1445 fixture ${name}`,
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
}));
const issue = {
  schemaVersion: 1,
  kind: "product_evidence",
  domain: "issue",
  title: "Checkout button ignores second click",
  status: "open",
  source: {
    tenant: "fixture-team",
    project: "fixture-shop",
    queriedAt: "2026-10-06T12:00:00.000Z",
    stableId: "ISSUE-1445",
    revision: "rev-7",
  },
  evidence: [
    { id: "report-1", label: "Customer report", text: "ROW1445_SELECTED_EVIDENCE: the second click does nothing." },
    { id: "log-2", label: "Client log", text: "ROW1445_UNSELECTED_EVIDENCE: handler detached after first submit." },
  ],
};
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  await appendFile(log, `${JSON.stringify({ tool: params.name, at: Date.now() })}\n`);
  if (params.name === "lookup_issue")
    return { content: [{ type: "text", text: "Captured issue ISSUE-1445." }], structuredContent: issue };
  if (params.name === "lookup_unsupported")
    return {
      content: [{ type: "text", text: "Captured error with a future schema." }],
      structuredContent: { ...issue, schemaVersion: 2, domain: "error", title: "Future schema error" },
    };
  throw new Error("Unknown fixture tool.");
});
await server.connect(new StdioServerTransport());
