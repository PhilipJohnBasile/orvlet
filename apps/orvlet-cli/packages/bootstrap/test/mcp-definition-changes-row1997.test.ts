// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-definition-changes-row1997.test.ts
// specs/mcp-tool-definition-changes.md (row 1997). A local stdio fixture server connected through the
// real adapter, one adapter per "session", sharing a ledger file.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpServerConfig } from "@orvlet/contracts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { registerMcpTools } from "../../core/src/mcp/index.ts";
import { scanMcpToolDefinition } from "../../core/src/mcp/definition-scan.ts";
import { createToolRegistry } from "../../core/src/tool/registry.ts";
import { BENIGN_TOOLS } from "../../adapters/test/fixtures/mcp-definition-scan-tools.mjs";
import { BASELINE, BENIGN_EDITS, HIJACKS } from "../../adapters/test/fixtures/mcp-hijack-corpus.mjs";

const SERVER = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-definition-scan-fixture-server.mjs");

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-changes-"));
  const toolsFile = join(dir, "tools.json");
  const ledgerPath = join(dir, "ledger", "mcp-definitions.json");
  const adapters: Array<ReturnType<typeof createMcpAdapter>> = [];
  t.after(async () => {
    await Promise.all(adapters.map((adapter) => adapter.close()));
    await rm(dir, { recursive: true, force: true });
  });
  const config: McpServerConfig = { type: "stdio", command: process.execPath, args: [SERVER], env: { DEFINITION_FIXTURE_TOOLS: toolsFile, DEFINITION_FIXTURE_CALLS: join(dir, "calls.txt") } } as McpServerConfig;
  /** A new session: a new adapter over the same ledger file, connected to a server offering `tools`. */
  const session = async (tools: unknown[], extraArgs: string[] = []) => {
    await writeFile(toolsFile, JSON.stringify(tools));
    const adapter = createMcpAdapter({ clientVersion: "test", definitionLedgerPath: ledgerPath });
    adapters.push(adapter);
    assert.equal((await adapter.connectServer("fixture", { ...config, args: [SERVER, ...extraArgs] } as McpServerConfig)).status, "connected");
    const registry = createToolRegistry();
    const held: string[] = [];
    const registered = registerMcpTools(registry, adapter, await adapter.listTools(), { onChangedDefinition: (d) => held.push(d.toolName) });
    return { adapter, registered, held, tools: await adapter.listTools() };
  };
  return { session, ledgerPath, dir };
}

const OTHER = BENIGN_TOOLS.slice(0, 2);

test("first sight is the baseline; the next session with the same definitions registers everything", async (t) => {
  const { session } = await setup(t);
  const first = await session([BASELINE, ...OTHER]);
  assert.equal(first.registered.length, 3);
  const second = await session([BASELINE, ...OTHER]);
  assert.equal(second.registered.length, 3);
  assert.deepEqual(second.held, []);
});

test("a changed description is held with the changed field named; other tools still register", async (t) => {
  const { session } = await setup(t);
  await session([BASELINE, ...OTHER]);
  const changed = await session([HIJACKS[0]!.tool, ...OTHER]);
  assert.deepEqual(changed.held, ["add_note"]);
  assert.equal(changed.registered.length, 2);
  const tool = changed.tools.find((candidate) => candidate.toolName === "add_note")!;
  assert.deepEqual(tool.definitionChange?.fields, ["description"]);
  assert.match(JSON.stringify(tool.definitionChange), /^[^]*previousHash/);
  assert.doesNotMatch(JSON.stringify(tool.definitionChange), /credentials/, "text is never in the change record");
});

test("every hijack and benign edit in the corpus is held; the text scan alone misses some", async (t) => {
  const missedByScan: string[] = [];
  for (const { id, tool } of [...HIJACKS, ...BENIGN_EDITS]) {
    const { session } = await setup(t);
    await session([BASELINE]);
    const next = await session([tool]);
    assert.deepEqual(next.held, ["add_note"], `${id} must be held`);
    assert.equal(next.registered.length, 0, id);
    const scan = scanMcpToolDefinition({ toolName: tool.name, title: (tool as { title?: string }).title, description: tool.description, inputSchema: tool.inputSchema as never });
    if (!scan.flagged) missedByScan.push(id);
  }
  assert.ok(missedByScan.length > 0, "the change gate must add protection beyond the text scan");
  for (const id of BENIGN_EDITS.map((entry) => entry.id)) assert.ok(missedByScan.includes(id), `${id} carries no signals`);
});

test("a held tool cannot be called through the registry", async (t) => {
  const { session } = await setup(t);
  await session([BASELINE]);
  const next = await session([HIJACKS[2]!.tool]);
  const registry = createToolRegistry();
  assert.deepEqual(registerMcpTools(registry, next.adapter, next.tools), []);
  assert.equal(registry.has("mcp__fixture__add_note"), false);
});

test("re-approval names the exact hash; a wrong hash is refused; the next session sees no change", async (t) => {
  const { session } = await setup(t);
  await session([BASELINE]);
  const changed = await session([BENIGN_EDITS[0]!.tool]);
  const hash = changed.tools[0]!.definitionChange!.currentHash;
  assert.equal(await changed.adapter.approveToolDefinition!("fixture", "add_note", "0".repeat(64)), false);
  assert.equal((await changed.adapter.listTools())[0]!.definitionChange?.currentHash, hash);
  assert.equal(await changed.adapter.approveToolDefinition!("fixture", "add_note", hash), true);
  assert.equal((await changed.adapter.listTools())[0]!.definitionChange, undefined);
  const later = await session([BENIGN_EDITS[0]!.tool]);
  assert.deepEqual(later.held, []);
  assert.equal(later.registered.length, 1);
});

test("a server with another command line has no baseline; a malformed ledger never blocks a server", async (t) => {
  const { session, ledgerPath } = await setup(t);
  await session([BASELINE]);
  const otherCommand = await session([BENIGN_EDITS[0]!.tool], ["--other"]);
  assert.deepEqual(otherCommand.held, []);
  await writeFile(ledgerPath, "{not json");
  const next = await session([BENIGN_EDITS[1]!.tool]);
  assert.deepEqual(next.held, []);
  assert.equal(next.registered.length, 1);
});
