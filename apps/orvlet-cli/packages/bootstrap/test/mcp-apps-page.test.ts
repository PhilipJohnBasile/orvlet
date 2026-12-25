// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-apps-page.test.ts
// MCP Apps page (specs/mcp-apps.md, "Apps page"): against the MCP Apps fixture server connected
// through the real adapter, the listing has only `ui://` tools of connected servers; the resource
// read has the same checks as in chat; an app's tool call is limited to the same server and to
// app-visible tools, and follows the project's rules (deny refuses, allow runs, otherwise it asks).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { PermissionRuleset, ProjectId } from "@orvlet/contracts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import {
  callMcpAppPageToolOp,
  listMcpAppsOp,
  readMcpAppPageResourceOp,
} from "../src/orvlet-protocol/mcp-inspect.ts";
import { projectIdFromDirectory } from "../src/app/paths.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-apps-fixture-server.mjs");
const WORKSPACE = { workspacePath: "/work/app", workspaceKey: "/work/app" };

async function setup(t: TestContext, rules: PermissionRuleset | null) {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(async () => {
    await adapter.close();
  });
  const status = await adapter.connectServer("apps", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    env: { MCP_APPS_FIXTURE_EXTRA: "1" },
  });
  assert.equal(status.status, "connected");
  const projectId = projectIdFromDirectory(WORKSPACE.workspacePath);
  const sessionStore = {
    getProjectPermission: async (id: ProjectId) => (id === projectId ? rules : null),
  };
  return { context: { deps: { mcpPort: adapter, sessionStore } } as never };
}

test("the listing has one entry per ui:// resource of connected servers", async (t) => {
  const { context } = await setup(t, null);
  const listing = await listMcpAppsOp(context, { workspace: WORKSPACE });
  assert.equal(listing.connectedServers, 1);
  assert.deepEqual(
    listing.apps.map((app) => [app.serverName, app.toolName, app.resourceUri, app.visibility.join("+")]),
    // One entry per resource: the model-visible tool that opens it, not the app-only increment.
    [["apps", "show_counter", "ui://fixture/counter", "model+app"]],
  );
  const empty = await listMcpAppsOp({ deps: {} } as never, { workspace: WORKSPACE });
  assert.deepEqual(empty, { apps: [], connectedServers: 0 });
});

test("the resource read returns the app HTML and meta; other servers and non-ui URIs are refused", async (t) => {
  const { context } = await setup(t, null);
  const resource = await readMcpAppPageResourceOp(context, {
    workspace: WORKSPACE,
    serverName: "apps",
    uri: "ui://fixture/counter",
  });
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.match(resource.html, /Fixture counter/);
  assert.deepEqual(resource.meta.csp?.connectDomains, ["https://example.com"]);
  await assert.rejects(
    readMcpAppPageResourceOp(context, { workspace: WORKSPACE, serverName: "other", uri: "ui://fixture/counter" }),
    /not connected/,
  );
  await assert.rejects(
    readMcpAppPageResourceOp(context, { workspace: WORKSPACE, serverName: "apps", uri: "https://example.com/" }),
  );
});

test("an app's tool call asks without a rule and runs once confirmed", async (t) => {
  const { context } = await setup(t, null);
  const params = { workspace: WORKSPACE, serverName: "apps", toolName: "increment", arguments: { by: 2 } };
  const asked = await callMcpAppPageToolOp(context, { ...params, confirmed: false });
  assert.equal(asked.outcome, "confirm");
  const done = await callMcpAppPageToolOp(context, { ...params, confirmed: true });
  assert.equal(done.outcome, "done");
  assert.deepEqual((done as { result: { structuredContent?: unknown } }).result.structuredContent, { count: 2 });
});

test("model-only tools, unknown tools and other servers are refused", async (t) => {
  const { context } = await setup(t, null);
  const modelOnly = await callMcpAppPageToolOp(context, {
    workspace: WORKSPACE,
    serverName: "apps",
    toolName: "model_only",
    arguments: {},
    confirmed: true,
  });
  assert.deepEqual(modelOnly, { outcome: "denied", message: "This tool is not available to apps." });
  await assert.rejects(
    callMcpAppPageToolOp(context, { workspace: WORKSPACE, serverName: "apps", toolName: "nope", arguments: {}, confirmed: true }),
    /does not offer that tool/,
  );
  await assert.rejects(
    callMcpAppPageToolOp(context, { workspace: WORKSPACE, serverName: "other", toolName: "increment", arguments: {}, confirmed: true }),
    /not connected/,
  );
});

test("project rules apply: deny refuses, allow runs without asking", async (t) => {
  const deny = await setup(t, { version: 1, deny: [{ toolName: "mcp__apps__increment" }] } as unknown as PermissionRuleset);
  const denied = await callMcpAppPageToolOp(deny.context, {
    workspace: WORKSPACE,
    serverName: "apps",
    toolName: "increment",
    arguments: {},
    confirmed: true,
  });
  assert.equal(denied.outcome, "denied");
  const allow = await setup(t, { version: 1, allow: [{ toolName: "mcp__apps__increment" }] } as unknown as PermissionRuleset);
  const allowed = await callMcpAppPageToolOp(allow.context, {
    workspace: WORKSPACE,
    serverName: "apps",
    toolName: "increment",
    arguments: {},
    confirmed: false,
  });
  assert.equal(allowed.outcome, "done");
});
