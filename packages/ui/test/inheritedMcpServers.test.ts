// specs/config-inheritance.md "Interface": the MCP settings page lists inherited servers read-only
// with their source and approval state.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConfigInheritanceSnapshot, InheritedItemView } from "@orvlet/shared/config-inheritance";
import { buildInheritedMcpServerRows } from "../src/settings/inheritedMcpServers.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function item(overrides: Partial<InheritedItemView>): InheritedItemView {
  return {
    id: "claude:project:mcpServer:.mcp.json#docs",
    tool: "claude",
    scope: "project",
    kind: "mcpServer",
    name: "docs",
    path: "/repo/.mcp.json",
    displayPath: ".mcp.json",
    status: "needsApproval",
    enabled: false,
    toggleable: true,
    sizeBytes: 10,
    truncated: false,
    findings: [],
    mcp: { transport: "stdio", command: "npx", args: ["docs"], envKeys: ["TOKEN"], headerKeys: [], sourceHash: HASH_A },
    ...overrides,
  };
}

function snapshot(items: InheritedItemView[]): ConfigInheritanceSnapshot {
  return {
    workspaceKey: "/repo",
    sources: [],
    items,
    diagnostics: [],
    settingsPath: "/home/.orvlet/cli/config-inheritance.json",
    folderTrusted: true,
  } as ConfigInheritanceSnapshot;
}

test("inherited MCP rows carry source, status and approval state, and skip other kinds", () => {
  const rows = buildInheritedMcpServerRows(
    snapshot([
      item({}),
      item({
        id: "cursor:project:mcpServer:.cursor/mcp.json#web",
        tool: "cursor",
        name: "web",
        displayPath: ".cursor/mcp.json",
        status: "active",
        enabled: true,
        mcp: { transport: "http", url: "https://example.test/mcp", args: [], envKeys: [], headerKeys: ["Authorization"], sourceHash: HASH_A, approvedHash: HASH_A },
      }),
      item({
        id: "claude:user:mcpServer:~/.claude.json#old",
        scope: "user",
        name: "old",
        status: "needsApproval",
        statusReason: "The source file changed.",
        mcp: { transport: "stdio", command: "old", args: [], envKeys: [], headerKeys: [], sourceHash: HASH_B, approvedHash: HASH_A },
      }),
      item({ id: "claude:project:instructions:CLAUDE.md", kind: "instructions", name: "CLAUDE.md", mcp: undefined }),
    ]),
  );
  assert.deepEqual(
    rows.map((row) => [row.name, row.tool, row.scope, row.displayPath, row.status, row.approval, row.target]),
    [
      ["docs", "claude", "project", ".mcp.json", "needsApproval", "notApproved", "npx"],
      ["web", "cursor", "project", ".cursor/mcp.json", "active", "approved", "https://example.test/mcp"],
      ["old", "claude", "user", ".mcp.json", "needsApproval", "changed", "old"],
    ],
  );
  assert.equal(rows[2]?.statusReason, "The source file changed.");
  // Values are never part of a row.
  assert.ok(!JSON.stringify(rows).includes("TOKEN"));
});

test("the search filters inherited MCP rows by name or path", () => {
  const rows = buildInheritedMcpServerRows(snapshot([item({}), item({ id: "x", name: "other", displayPath: ".cursor/mcp.json" })]), "cursor");
  assert.deepEqual(rows.map((row) => row.name), ["other"]);
});

test("the approval dialog lists which environment variable names go into which keys", async () => {
  const { formatInheritedMcpValueReferences } = await import("../src/settings/inheritedMcpServers.js");
  assert.deepEqual(
    formatInheritedMcpValueReferences([
      { key: "Authorization", variables: ["GH_TOKEN"] },
      { key: "X-Both", variables: ["A", "B"] },
    ]),
    ["Authorization ← $GH_TOKEN", "X-Both ← $A, $B"],
  );
  assert.deepEqual(formatInheritedMcpValueReferences(undefined), []);
});
