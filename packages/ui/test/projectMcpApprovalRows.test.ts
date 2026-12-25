// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/projectMcpApprovalRows.test.ts
// Settings → MCP → Project MCP servers (specs/tool-approvals.md, "Project MCP servers"): rows come
// only from statuses the agent marked as project servers, show the exact command (quoted) or URL and
// only the names of environment variables and headers.
import assert from "node:assert/strict";
import test from "node:test";
import { buildProjectMcpApprovalRows } from "../src/settings/projectMcpApprovalRows.ts";

const base = { transport: "stdio" as const, toolCount: 0, updatedAt: "2026-09-26T00:00:00.000Z" };
const fingerprint = "a".repeat(64);

test("only project servers are listed, with what would start", () => {
  const rows = buildProjectMcpApprovalRows({
    user: { ...base, status: "connected" },
    zeta: {
      ...base,
      status: "untrusted",
      projectApproval: {
        fingerprint,
        approved: false,
        reason: "needs_approval",
        transport: "stdio",
        command: "node",
        args: ["server.js", "--name", "two words", "it's"],
        envNames: ["API_TOKEN"],
        headerNames: [],
      },
    },
    alpha: {
      ...base,
      transport: "http",
      status: "connected",
      projectApproval: { fingerprint, approved: true, transport: "http", url: "https://mcp.example.com/sse", envNames: [], headerNames: ["Authorization"] },
    },
  });
  assert.deepEqual(rows.map((row) => row.name), ["alpha", "zeta"]);
  assert.equal(rows[0]!.launch, "https://mcp.example.com/sse");
  assert.deepEqual(rows[0]!.headerNames, ["Authorization"]);
  assert.equal(rows[1]!.launch, "node server.js --name 'two words' 'it'\\''s'");
  assert.equal(rows[1]!.reason, "needs_approval");
  assert.deepEqual(rows[1]!.envNames, ["API_TOKEN"]);
});
