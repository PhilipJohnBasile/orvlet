#!/usr/bin/env node
// Local stdio MCP server for project memory, scars and session checkpoints (specs/orvlet-brain-mcp.md).
// Public MCP protocol only; no network. Build with `node scripts/build-brain-mcp.mjs`.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendAudit } from "@orvlet/shared/memory-lifecycle";
import { brainFilePath, openBrainFile } from "./brain-file.js";
import { BRAIN_TOOLS, resolveOwnerAuthority } from "./tools.js";

const cwd = process.cwd();
const ownerAuthority = resolveOwnerAuthority(process.argv.slice(2), process.env);
const brain = await openBrainFile(brainFilePath(cwd));
const server = new Server({ name: "orvlet-brain", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: BRAIN_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: { readOnlyHint: tool.readOnly } })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = BRAIN_TOOLS.find((candidate) => candidate.name === request.params.name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool ${request.params.name}.` }], isError: true };
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  try {
    if (tool.readOnly) {
      await brain.reload();
      const result = await tool.run(args, { graph: brain.graph, cwd, audit: brain.audit, restorePoints: brain.restorePoints, ownerAuthority });
      return { content: [{ type: "text", text: result.text }], ...(result.data === undefined ? {} : { structuredContent: { result: result.data } }) };
    }
    if (tool.ownerOnly && !ownerAuthority) {
      const refusalMessage = `Refused ${tool.name}: publishing or mounting soul canons requires explicit owner-authority mode (--owner-authority or ORVLET_BRAIN_OWNER_AUTHORITY=1).`;
      await brain.transact(
        ({ audit }) => {
          appendAudit(audit, { actor: "model", action: "owner_authority_refused", subject: tool.name, data: { reason: "owner_authority_required" } });
        },
      ).catch(() => {});
      return { content: [{ type: "text", text: refusalMessage }], isError: true };
    }
    const result = await brain.transact(
      async ({ graph, audit, restorePoints }) => {
        const outcome = await tool.run(args, { graph, cwd, audit, restorePoints, ownerAuthority });
        const id = (outcome.data as { id?: unknown } | undefined)?.id;
        if (!tool.audits) {
          appendAudit(audit, { actor: tool.ownerOnly ? "user" : "model", action: tool.name, subject: typeof id === "string" ? id : null });
        }
        return outcome;
      },
      // A refused write that was itself audited (a forget of verified evidence) is saved so the refusal is on record.
      { commitOnError: () => Boolean(tool.audits) },
    );
    return { content: [{ type: "text", text: result.text }], ...(result.data === undefined ? {} : { structuredContent: { result: result.data } }) };
  } catch (error) {
    return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
