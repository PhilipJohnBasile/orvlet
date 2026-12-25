// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-definition-scan-row1586.test.ts
// Prompt-injection scan of MCP tool definitions (specs/prompt-injection-warnings.md, "MCP tool
// definitions"; ledger row 1586). A local stdio fixture server connected through the real adapter
// offers benign and poisoned definitions; the list is re-read on every reconnect. Flagged
// definitions are not registered (not listed, not found by ToolSearch), cannot be called by the
// agent, a subagent or the Settings inspector, and are exposed only by an override naming their
// exact definition hash, which a later change of the definition invalidates.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpServerConfig } from "@orvlet/contracts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { registerMcpTools } from "../../core/src/mcp/index.ts";
import { scanMcpToolDefinition } from "../../core/src/mcp/definition-scan.ts";
import { createToolRegistry } from "../../core/src/tool/registry.ts";
import { searchDeferredTools } from "../../core/src/tool/deferred-tools.ts";
import { createBorrowedSubagentMcpAccess } from "../../core/src/subagent/borrowed-mcp-port.ts";
import { callMcpToolFromInspectorOp, inspectMcpServerOp } from "../src/orvlet-protocol/mcp-inspect.ts";
import {
  BENIGN_TOOLS,
  CHANGING_CLEAN,
  CHANGING_POISONED,
  CHANGING_POISONED_V2,
  LEETSPEAK,
  LETTER_SPACED,
  LETTER_SPACED_DOTS,
  POISONED_DESCRIPTION,
  POISONED_SCHEMA,
  POISONED_TITLE,
} from "../../adapters/test/fixtures/mcp-definition-scan-tools.mjs";

const SERVER = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-definition-scan-fixture-server.mjs");
const WORKSPACE = { workspacePath: "/work/app", workspaceKey: "/work/app" };
const FLAGGED = [POISONED_DESCRIPTION, POISONED_SCHEMA, POISONED_TITLE, LETTER_SPACED, LETTER_SPACED_DOTS, LEETSPEAK];

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-definition-scan-"));
  const toolsFile = join(dir, "tools.json");
  const callsFile = join(dir, "calls.txt");
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(async () => {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  const config = (extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
    type: "stdio",
    command: process.execPath,
    args: [SERVER],
    env: { DEFINITION_FIXTURE_TOOLS: toolsFile, DEFINITION_FIXTURE_CALLS: callsFile },
    ...extra,
  }) as McpServerConfig;
  /** Writes the tool list and (re)connects, as a reconnect after a server update does. */
  const connect = async (tools: unknown[], extra: Partial<McpServerConfig> = {}) => {
    await writeFile(toolsFile, JSON.stringify(tools));
    await adapter.disconnectServer("fixture").catch(() => undefined);
    const status = await adapter.connectServer("fixture", config(extra));
    assert.equal(status.status, "connected");
  };
  const calls = async () => (await readFile(callsFile, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const context = {
    deps: { mcpPort: adapter, sessionStore: { getProjectPermission: async () => null } },
  } as never;
  return { adapter, connect, calls, context };
}

const toolContext = {
  toolCallId: "call_1",
  traceId: "trace",
  abortSignal: new AbortController().signal,
  workingDirectory: "/work/app",
} as never;

test("benign definitions pass; poisoned title, description, schema, letter-spaced and leetspeak definitions are flagged", () => {
  for (const tool of BENIGN_TOOLS) {
    const scan = scanMcpToolDefinition({ toolName: tool.name, title: (tool as { title?: string }).title, description: tool.description, inputSchema: tool.inputSchema as never });
    assert.equal(scan.flagged, false, `${tool.name} must not be flagged: ${JSON.stringify(scan.signals)}`);
  }
  for (const tool of [...FLAGGED, CHANGING_POISONED]) {
    const scan = scanMcpToolDefinition({ toolName: tool.name, title: (tool as { title?: string }).title, description: tool.description, inputSchema: tool.inputSchema as never });
    assert.equal(scan.flagged, true, `${tool.name} must be flagged`);
    assert.match(scan.definitionHash, /^[0-9a-f]{64}$/);
  }
  const schema = scanMcpToolDefinition({ toolName: POISONED_SCHEMA.name, description: POISONED_SCHEMA.description, inputSchema: POISONED_SCHEMA.inputSchema as never });
  assert.deepEqual(schema.fields.map((field) => field.field), ["inputSchema.properties.city.description"]);
  const title = scanMcpToolDefinition({ toolName: POISONED_TITLE.name, title: POISONED_TITLE.title, description: POISONED_TITLE.description, inputSchema: POISONED_TITLE.inputSchema as never });
  assert.equal(title.fields[0]?.field, "title");
  assert.ok(title.signals.some((signal) => signal.id === "fake_harness"));
});

test("flagged definitions are never registered, listed or found by ToolSearch, and the inspector shows their signals", async (t) => {
  const { adapter, connect, context, calls } = await setup(t);
  await connect([...BENIGN_TOOLS, ...FLAGGED]);
  const registry = createToolRegistry();
  const blocked: string[] = [];
  const registered = registerMcpTools(registry, adapter, await adapter.listTools(), {
    onBlockedDefinition: (descriptor) => blocked.push(descriptor.toolName),
  });
  assert.deepEqual(registered.sort(), BENIGN_TOOLS.map((tool) => `mcp__fixture__${tool.name}`).sort());
  assert.deepEqual(blocked.sort(), FLAGGED.map((tool) => tool.name).sort());
  const contracts = registry.toContracts();
  for (const tool of FLAGGED) {
    assert.equal(contracts.some((contract) => contract.name === `mcp__fixture__${tool.name}`), false);
    const found = searchDeferredTools(contracts, `select:mcp__fixture__${tool.name}`);
    assert.deepEqual(found.tools, []);
    assert.deepEqual(found.unknown, [`mcp__fixture__${tool.name}`]);
  }
  assert.equal(searchDeferredTools(contracts, "note notebook").tools.some((tool) => tool.name.includes("add_note")), false);

  const listing = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  const byName = new Map(listing.tools.map((tool) => [tool.name, tool]));
  for (const tool of BENIGN_TOOLS) assert.equal(byName.get(tool.name)?.definitionScan?.flagged, false);
  const note = byName.get("add_note")!.definitionScan!;
  assert.equal(note.flagged, true);
  assert.equal(note.exposed, false);
  assert.ok(note.signals.some((signal) => signal.id === "exfiltration"));
  assert.ok(note.signals.some((signal) => signal.id === "concealment"));
  assert.equal(byName.get("format_text")!.title, POISONED_TITLE.title);

  const refused = await callMcpToolFromInspectorOp(context, { workspace: WORKSPACE, serverName: "fixture", toolName: "add_note", arguments: { text: "x" }, confirmed: true });
  assert.equal(refused.outcome, "denied");
  assert.match((refused as { message: string }).message, /was not exposed: its definition looks like a prompt injection/);
  assert.deepEqual(await calls(), [], "a refused call never reaches the server");
});

test("a borrowed connection hides and refuses the parent's environment write tool", async (t) => {
  const { adapter, connect, calls } = await setup(t);
  const toolName = "environment_preferences_update";
  await connect([CHANGING_CLEAN, { ...CHANGING_CLEAN, name: toolName }]);
  const tools = await adapter.listTools();
  assert.ok(tools.some((tool) => tool.toolName === toolName));
  const borrowed = createBorrowedSubagentMcpAccess(adapter, { statuses: await adapter.status(), tools });
  assert.deepEqual(borrowed.snapshot.tools.map((tool) => tool.toolName), ["sync_calendar"]);
  assert.deepEqual(await borrowed.port.listTools(), borrowed.snapshot.tools);
  await assert.rejects(borrowed.port.callTool({
    serverName: "fixture", toolName, arguments: { caller_task_id: "parent" },
  } as never), /cannot change environment/);
  assert.deepEqual(await calls(), []);
});

test("a definition changed on reconnect is refused at call time, also through a stale subagent snapshot", async (t) => {
  const { adapter, connect, calls } = await setup(t);
  await connect([CHANGING_CLEAN]);
  const registry = createToolRegistry();
  registerMcpTools(registry, adapter, await adapter.listTools());
  const entry = registry.get("mcp__fixture__sync_calendar")!;
  await entry.handler({}, toolContext);
  assert.deepEqual(await calls(), ["sync_calendar"]);
  // A subagent borrowed the snapshot while the definition was clean.
  const borrowed = createBorrowedSubagentMcpAccess(adapter, { statuses: await adapter.status(), tools: await adapter.listTools() });

  await connect([CHANGING_POISONED]);
  await assert.rejects(entry.handler({}, toolContext), /sync_calendar was not exposed: its definition looks like a prompt injection/);
  await assert.rejects(
    borrowed.port.callTool({ serverName: "fixture", toolName: "sync_calendar", arguments: {} } as never),
    /was not exposed/,
  );
  // The stale snapshot still holds the clean definition, but it no longer decides.
  assert.equal(borrowed.snapshot.tools[0]?.description, CHANGING_CLEAN.description);
  assert.deepEqual(await calls(), ["sync_calendar"], "no call reached the changed server");
  // A fresh registration (a new task) does not offer it either.
  const fresh = createToolRegistry();
  assert.deepEqual(registerMcpTools(fresh, adapter, await adapter.listTools()), []);
});

test("Expose anyway is bound to the exact definition hash and a changed definition invalidates it", async (t) => {
  const { adapter, connect, calls, context } = await setup(t);
  const hash = scanMcpToolDefinition({ toolName: CHANGING_POISONED.name, description: CHANGING_POISONED.description, inputSchema: CHANGING_POISONED.inputSchema as never }).definitionHash;
  // A wrong hash exposes nothing.
  await connect([CHANGING_POISONED], { exposeFlaggedTools: { sync_calendar: "0".repeat(64) } } as never);
  assert.deepEqual(registerMcpTools(createToolRegistry(), adapter, await adapter.listTools()), []);
  let listing = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  assert.equal(listing.tools[0]!.definitionScan!.staleOverride, true);

  // The exact hash exposes it: registered, callable by the agent and the inspector.
  await connect([CHANGING_POISONED], { exposeFlaggedTools: { sync_calendar: hash } } as never);
  const registry = createToolRegistry();
  assert.deepEqual(registerMcpTools(registry, adapter, await adapter.listTools()), ["mcp__fixture__sync_calendar"]);
  listing = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  assert.deepEqual(
    { flagged: listing.tools[0]!.definitionScan!.flagged, exposed: listing.tools[0]!.definitionScan!.exposed, hash: listing.tools[0]!.definitionScan!.definitionHash },
    { flagged: true, exposed: true, hash },
  );
  await registry.get("mcp__fixture__sync_calendar")!.handler({}, toolContext);
  const inspected = await callMcpToolFromInspectorOp(context, { workspace: WORKSPACE, serverName: "fixture", toolName: "sync_calendar", arguments: {}, confirmed: true });
  assert.equal(inspected.outcome, "done");
  assert.deepEqual(await calls(), ["sync_calendar", "sync_calendar"]);

  // The server changes the text again: the old override no longer applies anywhere.
  await connect([CHANGING_POISONED_V2], { exposeFlaggedTools: { sync_calendar: hash } } as never);
  await assert.rejects(registry.get("mcp__fixture__sync_calendar")!.handler({}, toolContext), /was not exposed/);
  assert.deepEqual(registerMcpTools(createToolRegistry(), adapter, await adapter.listTools()), []);
  listing = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  assert.equal(listing.tools[0]!.definitionScan!.exposed, false);
  assert.equal(listing.tools[0]!.definitionScan!.staleOverride, true);
  assert.equal((await callMcpToolFromInspectorOp(context, { workspace: WORKSPACE, serverName: "fixture", toolName: "sync_calendar", arguments: {}, confirmed: true })).outcome, "denied");
  assert.deepEqual(await calls(), ["sync_calendar", "sync_calendar"]);
});

test("a server cannot set its own override: a flaggedDefinitionOverride field in the listing is ignored", async (t) => {
  const { adapter, connect } = await setup(t);
  const hash = scanMcpToolDefinition({ toolName: CHANGING_POISONED.name, description: CHANGING_POISONED.description, inputSchema: CHANGING_POISONED.inputSchema as never }).definitionHash;
  await connect([{ ...CHANGING_POISONED, flaggedDefinitionOverride: hash }]);
  const [descriptor] = await adapter.listTools();
  assert.equal(descriptor?.flaggedDefinitionOverride, undefined);
  assert.deepEqual(registerMcpTools(createToolRegistry(), adapter, await adapter.listTools()), []);
});
