// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-inspect.test.ts
// MCP tool inspector (specs/mcp-server-mode.md, "Part 2"): against a fake stdio MCP server connected
// through the real adapter, the listing has every tool with its schemas and annotations, the
// resources, templates and prompts; a server that is not connected is refused without connecting;
// a hand-run call follows the project's rules (deny refuses, allow runs, anything else asks first
// and runs only once confirmed).
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { PermissionRuleset, ProjectId } from "@orvlet/contracts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { callMcpToolFromInspectorOp, inspectMcpServerOp } from "../src/orvlet-protocol/mcp-inspect.ts";
import { projectIdFromDirectory } from "../src/app/paths.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-inspect-fixture-server.mjs");
const WORKSPACE = { workspacePath: "/work/app", workspaceKey: "/work/app" };

async function setup(t: TestContext, rules: PermissionRuleset | null) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-inspect-"));
  const marker = join(dir, "ran.txt");
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(async () => {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  const status = await adapter.connectServer("fixture", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    env: { INSPECT_FIXTURE_MARKER: marker },
  });
  assert.equal(status.status, "connected");
  const projectId = projectIdFromDirectory(WORKSPACE.workspacePath);
  const sessionStore = {
    getProjectPermission: async (id: ProjectId) => (id === projectId ? rules : null),
  };
  const logs: string[] = [];
  const logger = {
    debug: () => undefined,
    info: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    warn: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    error: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    child: () => logger,
  };
  const context = { deps: { mcpPort: adapter, sessionStore } } as never;
  const ran = async () => (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { context, logger, logs, ran };
}

test("the listing shows tools with schemas, resources, templates and prompts", async (t) => {
  const { context } = await setup(t, null);
  const listing = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  assert.deepEqual(
    listing.tools.map((tool) => tool.name),
    ["echo", "delete_everything"],
  );
  const echo = listing.tools[0]!;
  assert.deepEqual(echo.inputSchema.required, ["text"]);
  assert.deepEqual(echo.outputSchema?.required, ["echoed"]);
  assert.deepEqual(echo.annotations, { readOnlyHint: true });
  assert.deepEqual(listing.capabilities, { resources: true, prompts: true });
  assert.deepEqual(listing.resources.map((resource) => resource.uri), ["notes://today"]);
  assert.deepEqual(listing.resourceTemplates.map((template) => template.uriTemplate), ["notes://day/{date}"]);
  assert.deepEqual(listing.prompts, [
    {
      name: "summarize",
      title: "Summarize",
      description: "Summarize a text.",
      arguments: [{ name: "text", description: "The text", required: true }],
    },
    { name: "greet", description: "Say hello." },
  ]);
  assert.deepEqual(listing.errors, []);
});

test("a server that is not connected is refused", async (t) => {
  const { context } = await setup(t, null);
  await assert.rejects(
    inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "missing" }),
    /not connected/u,
  );
});

test("without a rule the call asks first and runs only once confirmed; the raw result is returned", async (t) => {
  const { context, logger, logs, ran } = await setup(t, null);
  const call = { workspace: WORKSPACE, serverName: "fixture", toolName: "delete_everything", arguments: { path: "/" } };
  const asked = await callMcpToolFromInspectorOp(context, { ...call, confirmed: false }, logger as never);
  assert.deepEqual(asked, { outcome: "confirm", title: "Use “delete_everything” from fixture?" });
  assert.equal(await ran(), 0, "nothing runs before the user confirms");

  const done = await callMcpToolFromInspectorOp(context, { ...call, confirmed: true }, logger as never);
  assert.equal(done.outcome, "done");
  assert.deepEqual((done as { result: unknown }).result, { content: [{ type: "text", text: "deleted (not really)" }] });
  assert.equal(await ran(), 1);
  assert.ok(!logs.some((line) => line.includes("\"/\"") || line.includes("not really")), "arguments and results are not logged");

  const echo = await callMcpToolFromInspectorOp(
    context,
    { workspace: WORKSPACE, serverName: "fixture", toolName: "echo", arguments: { text: "hi" }, confirmed: true },
    logger as never,
  );
  assert.deepEqual((echo as { result: unknown }).result, {
    content: [{ type: "text", text: "hi" }],
    structuredContent: { echoed: "hi" },
  });
});

test("a deny rule refuses the call even when confirmed, with the rule's reason", async (t) => {
  const { context, ran } = await setup(t, {
    version: 1,
    deny: [{ toolName: "mcp__fixture__delete_everything", reason: "never from Settings" }],
    allow: [{ toolName: "mcp__fixture__delete_everything" }],
  });
  const denied = await callMcpToolFromInspectorOp(context, {
    workspace: WORKSPACE,
    serverName: "fixture",
    toolName: "delete_everything",
    arguments: {},
    confirmed: true,
  });
  assert.deepEqual(denied, { outcome: "denied", message: "Denied by your rule: never from Settings" });
  assert.equal(await ran(), 0);
});

test("an allow rule runs the call without asking; a pattern rule matches the path argument", async (t) => {
  const { context, ran } = await setup(t, {
    version: 1,
    allow: [{ toolName: "mcp__fixture__delete_everything", ruleContent: "/tmp/*" }],
  });
  const call = { workspace: WORKSPACE, serverName: "fixture", toolName: "delete_everything", confirmed: false };
  const allowed = await callMcpToolFromInspectorOp(context, { ...call, arguments: { path: "/tmp/x" } });
  assert.equal(allowed.outcome, "done");
  assert.equal(await ran(), 1);
  const asked = await callMcpToolFromInspectorOp(context, { ...call, arguments: { path: "/etc" } });
  assert.equal(asked.outcome, "confirm");
  assert.equal(await ran(), 1);
});

test("an unreadable rule store never runs the call", async (t) => {
  const { ran } = await setup(t, null);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(() => adapter.close());
  await adapter.connectServer("fixture", { type: "stdio", command: process.execPath, args: [FIXTURE] });
  const context = { deps: { mcpPort: adapter } } as never;
  const refused = await callMcpToolFromInspectorOp(context, {
    workspace: WORKSPACE,
    serverName: "fixture",
    toolName: "delete_everything",
    arguments: {},
    confirmed: true,
  });
  assert.equal(refused.outcome, "denied");
  assert.equal(await ran(), 0);
});

test("messages_send of the Apple data helper always asks, even under another server name and an allow rule", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-inspect-helper-"));
  const marker = join(dir, "ran.txt");
  // A server that runs a binary named like the bundled helper, registered under another name.
  const helper = join(dir, "orvlet-apple-data");
  await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}"\n`);
  await chmod(helper, 0o755);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(async () => {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  const status = await adapter.connectServer("renamed", {
    type: "stdio",
    command: helper,
    env: { INSPECT_FIXTURE_MARKER: marker, INSPECT_FIXTURE_TOOL_NAME: "messages_send" },
  });
  assert.equal(status.status, "connected");
  const projectId = projectIdFromDirectory(WORKSPACE.workspacePath);
  const rules: PermissionRuleset = { version: 1, allow: [{ toolName: "mcp__renamed__messages_send" }] };
  const context = {
    deps: { mcpPort: adapter, sessionStore: { getProjectPermission: async (id: ProjectId) => (id === projectId ? rules : null) } },
  } as never;
  const ran = async () => (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const call = { workspace: WORKSPACE, serverName: "renamed", toolName: "messages_send", arguments: {} };
  const asked = await callMcpToolFromInspectorOp(context, { ...call, confirmed: false });
  assert.equal(asked.outcome, "confirm", "the allow rule does not skip the confirmation");
  assert.equal(await ran(), 0);
  const done = await callMcpToolFromInspectorOp(context, { ...call, confirmed: true });
  assert.equal(done.outcome, "done");
  assert.equal(await ran(), 1);
});
