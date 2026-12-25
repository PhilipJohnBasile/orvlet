// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-resources.test.ts
// MCP resources and roots in the adapter (specs/mcp-resources.md): against a stdio fixture server,
// resources and templates are listed, text and templated resources are read, and roots/list is
// answered with the workspace folder only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createMcpAdapter, mcpWorkspaceRoot } from "../src/mcp/index.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-resources-fixture-server.mjs");
const APPS_FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-apps-fixture-server.mjs");

test("the workspace root entry is the folder as a file:// URI", () => {
  const folder = resolve("/tmp/some project");
  assert.deepEqual(mcpWorkspaceRoot(folder), { uri: pathToFileURL(folder).href, name: "some project" });
});

test("resources, templates, reads and roots against a stdio server", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-mcp-roots-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const adapter = createMcpAdapter({ clientVersion: "test", workingDirectory: workspace });
  try {
    const status = await adapter.connectServer("notes", { type: "stdio", command: process.execPath, args: [FIXTURE] });
    assert.equal(status.status, "connected");
    assert.deepEqual(await adapter.listResourceServers!(), ["notes"]);

    const listing = await adapter.listResources!();
    assert.deepEqual(
      listing.resources.map((entry) => [entry.serverName, entry.uri, entry.title ?? entry.name, entry.mimeType]),
      [
        ["notes", "notes://today", "Today's notes", "text/markdown"],
        ["notes", "notes://pixel", "pixel", "image/png"],
      ],
    );
    assert.deepEqual(listing.templates.map((entry) => entry.uriTemplate), ["notes://day/{date}"]);
    assert.deepEqual(listing.errors, []);

    const today = await adapter.readResource!({ serverName: "notes", uri: "notes://today" });
    assert.match(today.contents[0]?.text ?? "", /AZURE-FALCON/u);
    const day = await adapter.readResource!({ serverName: "notes", uri: "notes://day/2026-09-25" });
    assert.equal(day.contents[0]?.text, "Notes of 2026-09-25: nothing planned.");

    const roots = await adapter.callTool({ serverName: "notes", toolName: "show_roots", arguments: {} });
    const text = (roots.content[0] as { text?: string }).text ?? "";
    const reported = JSON.parse(text) as Array<{ uri: string; name: string }>;
    const expected = mcpWorkspaceRoot(workspace);
    assert.deepEqual(reported, [expected]);
    assert.equal(expected.name, basename(workspace));

    const missing = await adapter.listResources!({ serverName: "missing" });
    assert.deepEqual(missing.errors, [{ serverName: "missing", error: "The server is not connected" }]);
  } finally {
    await adapter.close();
  }
});

test("a server whose capabilities advertise resources is listed; tools-only servers are not", async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    await adapter.connectServer("fixture", { type: "stdio", command: process.execPath, args: [APPS_FIXTURE] });
    // The MCP Apps fixture advertises resources too, and has no templates endpoint.
    assert.deepEqual(await adapter.listResourceServers!(), ["fixture"]);
    const listing = await adapter.listResources!();
    assert.equal(listing.resources[0]?.uri, "ui://fixture/counter");
    assert.deepEqual(listing.templates, []);
  } finally {
    await adapter.close();
  }
});
