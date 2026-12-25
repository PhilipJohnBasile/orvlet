// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-command-hidden-tools.test.ts
// specs/mcp-tool-filters-and-timeouts.md (row 1790): /mcp shows how many tools the allow and deny
// lists hide.
import assert from "node:assert/strict";
import test from "node:test";
import { handleMcpCommand } from "../src/command-center/handlers/mcp.js";

test("/mcp list reports the hidden tool count", async () => {
  const deps = {
    getApp: async () => ({
      listMcpServers: async () => ({
        docs: { status: "connected", transport: "stdio", toolCount: 2, hiddenToolCount: 3, updatedAt: "now" },
        plain: { status: "connected", transport: "stdio", toolCount: 1, updatedAt: "now" },
      }),
    }),
    getMode: () => undefined,
  };
  const result = await handleMcpCommand("list", deps as never);
  assert.match(String(result.response), /docs: connected via stdio; 2 tools, 3 hidden by enabledTools\/disabledTools/u);
  assert.match(String(result.response), /plain: connected via stdio; 1 tool$/mu);
});
