// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-approve-definition-row1997.test.ts
// `mcp/approveToolDefinition` (specs/mcp-tool-definition-changes.md, "Re-approval"): the Settings
// inspector's re-approval of a held tool through the protocol operation, a pool lease (as the
// Settings process uses) and a ledger file shared with a later session.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpServerConfig } from "@orvlet/contracts";
import { createMcpAdapter, createMcpAdapterConnectionPool } from "../../adapters/src/mcp/index.ts";
import { approveMcpToolDefinitionOp } from "../src/orvlet-protocol/mcp-approve-definition.ts";
import { inspectMcpServerOp } from "../src/orvlet-protocol/mcp-inspect.ts";
import { BASELINE, HIJACKS } from "../../adapters/test/fixtures/mcp-hijack-corpus.mjs";

const SERVER = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-definition-scan-fixture-server.mjs");
const WORKSPACE = { workspacePath: "/w", workspaceKey: "/w" };

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-approve-"));
  const toolsFile = join(dir, "tools.json");
  const ledgerPath = join(dir, "mcp-definition-ledger.json");
  const config = { type: "stdio", command: process.execPath, args: [SERVER], env: { DEFINITION_FIXTURE_TOOLS: toolsFile, DEFINITION_FIXTURE_CALLS: join(dir, "calls.txt") } } as McpServerConfig;
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const close of closers) await close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  /** The Settings process: a pool lease over the shared ledger file, connected to a server offering `tools`. */
  const settingsLease = async (tools: unknown[]) => {
    await writeFile(toolsFile, JSON.stringify(tools));
    const pool = createMcpAdapterConnectionPool({ clientVersion: "test", definitionLedgerPath: ledgerPath });
    const lease = pool.acquireLease({ leaseId: "protocol-settings" });
    closers.push(() => lease.close(), () => pool.close());
    assert.equal((await lease.connectServer!("fixture", config)).status, "connected");
    return { context: { deps: { mcpPort: lease } } as never, lease };
  };
  /** A later session: a plain adapter over the same ledger file. */
  const nextSession = async (tools: unknown[]) => {
    await writeFile(toolsFile, JSON.stringify(tools));
    const adapter = createMcpAdapter({ clientVersion: "test", definitionLedgerPath: ledgerPath });
    closers.push(() => adapter.close());
    await adapter.connectServer("fixture", config);
    return adapter.listTools();
  };
  return { settingsLease, nextSession };
}

test("the inspector shows the change; approving through the protocol operation persists across sessions", async (t) => {
  const { settingsLease, nextSession } = await setup(t);
  // Session 1 records the baseline.
  await nextSession([BASELINE]);
  const changedTool = HIJACKS[0]!.tool;
  const { context } = await settingsLease([changedTool]);
  const inspected = await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" });
  const held = inspected.tools.find((tool) => tool.name === "add_note")!;
  assert.deepEqual(held.definitionChange?.fields, ["description"]);
  const { currentHash } = held.definitionChange!;

  assert.deepEqual(
    await approveMcpToolDefinitionOp(context, { workspace: WORKSPACE, serverName: "fixture", toolName: "add_note", definitionHash: "0".repeat(64) }),
    { approved: false },
    "a hash that is not the current definition is refused",
  );
  assert.ok(
    (await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" })).tools.find((tool) => tool.name === "add_note")!.definitionChange,
    "still held after a refusal",
  );

  assert.deepEqual(
    await approveMcpToolDefinitionOp(context, { workspace: WORKSPACE, serverName: "fixture", toolName: "add_note", definitionHash: currentHash }),
    { approved: true },
  );
  assert.equal(
    (await inspectMcpServerOp(context, { workspace: WORKSPACE, serverName: "fixture" })).tools.find((tool) => tool.name === "add_note")!.definitionChange,
    undefined,
    "the inspector no longer reports a change",
  );
  // A later session (new process, same ledger file) sees the approved definition as the baseline.
  const later = await nextSession([changedTool]);
  assert.equal(later.find((tool) => tool.toolName === "add_note")!.definitionChange, undefined);
});

test("the request is validated and needs an MCP port that can approve", async () => {
  await assert.rejects(
    approveMcpToolDefinitionOp({ deps: {} } as never, { workspace: WORKSPACE, serverName: "x", toolName: "y", definitionHash: "short" }),
    /definitionHash|Invalid|invalid/i,
  );
  await assert.rejects(
    approveMcpToolDefinitionOp({ deps: {} } as never, { workspace: WORKSPACE, serverName: "x", toolName: "y", definitionHash: "a".repeat(64) }),
    /not available/,
  );
});
