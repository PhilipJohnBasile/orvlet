// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-resource-tools.test.ts
// MCP resource tools (specs/mcp-resources.md): registered only with a resources server, listing
// with caps and per-server errors, text and binary reads, the not-connected refusal, the MCP
// permission, and compact profile retention.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpPort, McpResourceListing } from "@orvlet/contracts";
import {
  MCP_RESOURCES_LISTED_PER_SERVER,
  MCP_RESOURCE_TEXT_MAX_CHARS,
  formatMcpResourceContents,
  formatMcpResourceListing,
  registerMcpResourceTools,
} from "../src/mcp/resource-tools.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.js";

function port(options: { resourceServers?: string[]; connected?: string[]; listing?: McpResourceListing } = {}) {
  const reads: string[] = [];
  const mcpPort = {
    listResourceServers: async () => options.resourceServers ?? ["notes"],
    listResources: async () => options.listing ?? { resources: [], templates: [], errors: [] },
    readResource: async (request: { serverName: string; uri: string }) => {
      reads.push(`${request.serverName}:${request.uri}`);
      return { contents: [{ uri: request.uri, mimeType: "text/plain", text: "hello" }] };
    },
    status: async () =>
      Object.fromEntries((options.connected ?? ["notes"]).map((name) => [name, { status: "connected" }])),
  } as unknown as McpPort;
  return { mcpPort, reads };
}

test("registered only when a connected server offers resources, and honoring tool rules", async () => {
  const withResources = createToolRegistry();
  assert.deepEqual(await registerMcpResourceTools(withResources, port().mcpPort), [
    "ListMcpResources",
    "ReadMcpResource",
  ]);
  const read = withResources.get("ReadMcpResource")!;
  assert.equal(read.permission?.permission, "mcp");
  assert.equal(read.permission?.needsApproval, true);
  assert.equal(read.metadata.readOnly, true);

  const without = createToolRegistry();
  assert.deepEqual(await registerMcpResourceTools(without, port({ resourceServers: [] }).mcpPort), []);
  assert.equal(without.get("ListMcpResources"), undefined);

  const denied = createToolRegistry();
  assert.deepEqual(
    await registerMcpResourceTools(denied, port().mcpPort, { disallowedTools: ["ReadMcpResource"] }),
    ["ListMcpResources"],
  );
  const noPort = createToolRegistry();
  assert.deepEqual(await registerMcpResourceTools(noPort, {} as McpPort), []);
});

test("listing shows resources, templates, caps and per-server errors", () => {
  const listing: McpResourceListing = {
    resources: [
      { serverName: "notes", uri: "notes://today", name: "today", mimeType: "text/markdown", description: "Today's\nnotes" },
      ...Array.from({ length: MCP_RESOURCES_LISTED_PER_SERVER + 2 }, (_, index) => ({
        serverName: "bulk",
        uri: `bulk://${index}`,
      })),
    ],
    templates: [{ serverName: "notes", uriTemplate: "notes://day/{date}", name: "day" }],
    errors: [{ serverName: "broken", error: "timed out" }],
  };
  const text = formatMcpResourceListing(listing, ["notes", "bulk"]);
  assert.match(text, /Server notes:\n {2}- notes:\/\/today — today · text\/markdown · Today's notes/u);
  assert.match(text, /Templates \(fill in the \{placeholders\} and read the URI\):\n {2}- notes:\/\/day\/\{date\} — day/u);
  assert.match(text, /\(2 more resources not shown\)/u);
  assert.match(text, /Server broken:\n {2}Could not list resources: timed out/u);
  assert.equal(formatMcpResourceListing({ resources: [], templates: [], errors: [] }, []), "No connected MCP server offers resources.");
});

test("read: text is returned and capped; images become image blocks; other binaries are described", () => {
  const long = "x".repeat(MCP_RESOURCE_TEXT_MAX_CHARS + 5);
  const text = formatMcpResourceContents({
    server: "notes",
    uri: "notes://long",
    contents: [{ uri: "notes://long", mimeType: "text/plain", text: long }],
  });
  assert.equal(typeof text, "string");
  assert.match(String(text), /^Resource notes:\/\/long \(text\/plain\) from notes:\n/u);
  assert.match(String(text), /\[truncated\]$/u);

  const blocks = formatMcpResourceContents({
    server: "files",
    uri: "file:///a.png",
    contents: [
      { uri: "file:///a.png", mimeType: "image/png", blob: "iVBORw0KGgo=" },
      { uri: "file:///b.bin", mimeType: "application/octet-stream", blob: "AAAA" },
    ],
  });
  assert.ok(Array.isArray(blocks));
  const kinds = (blocks as Array<{ type: string; text?: string }>).map((block) => block.type);
  assert.deepEqual(kinds, ["text", "image", "text"]);
  assert.match((blocks as Array<{ text?: string }>)[2]!.text ?? "", /Binary content, 3 bytes, not shown/u);
});

test("read refuses a server that is not connected in this task and never connects one", async () => {
  const registry = createToolRegistry();
  const { mcpPort, reads } = port({ connected: [] });
  await registerMcpResourceTools(registry, mcpPort);
  await assert.rejects(
    registry.get("ReadMcpResource")!.handler({ server: "notes", uri: "notes://x" }, {} as never),
    /not connected in this task/u,
  );
  assert.deepEqual(reads, []);

  const ok = port();
  const okRegistry = createToolRegistry();
  await registerMcpResourceTools(okRegistry, ok.mcpPort);
  const output = await okRegistry.get("ReadMcpResource")!.handler({ server: "notes", uri: "notes://x" }, {} as never);
  assert.equal(
    okRegistry.get("ReadMcpResource")!.formatModelContent!(output),
    "Resource notes://x (text/plain) from notes:\nhello",
  );
});

test("compact keeps the resource tools like connected MCP tools; minimal does not", () => {
  const schema = { type: "object", properties: {} } as const;
  const tools = ["Read", "Agent", "ListMcpResources", "ReadMcpResource"].map((name) => ({
    name,
    description: name,
    inputSchema: schema,
  }));
  assert.deepEqual(
    selectPromptProfileTools(tools, { profile: "compact", planEnabled: false }).map((tool) => tool.name),
    ["Read", "ListMcpResources", "ReadMcpResource"],
  );
  assert.deepEqual(
    selectPromptProfileTools(tools, { profile: "minimal", planEnabled: false }).map((tool) => tool.name),
    ["Read"],
  );
});
