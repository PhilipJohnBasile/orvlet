// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-serve-parity-ledger-tools.row3433.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createStandaloneParityLedgerService } from "@orvlet/services/node";
import { createOrvletMcpServer, type McpBridgeCaller, type OrvletMcpServerDeps } from "../src/mcp-serve/server.js";

class MemoryClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const msg = this.buffer.readMessage();
        if (!msg) break;
        this.onmessage?.(msg);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.output.end();
    this.onclose?.();
  }
}

const dummyBridge: McpBridgeCaller = (async (method: string) => {
  if (method === "capabilities") return { knowledgeSearch: false };
  if (method === "workspaces.list") return { workspaces: [] };
  throw new Error(`Unexpected bridge call: ${method}`);
}) as McpBridgeCaller;

async function startHarness(overrides: Partial<OrvletMcpServerDeps> = {}) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const server = createOrvletMcpServer({
    bridge: dummyBridge,
    version: "1.0.0-test",
    ...overrides,
  });
  await server.connect(new StdioServerTransport(c2s, s2c));
  const client = new Client({ name: "parity-ledger-mcp-test", version: "1.0.0" });
  await client.connect(new MemoryClientTransport(s2c, c2s));
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test("Parity Ledger MCP tools expose read/write annotations and progressive tool_search discovery", async () => {
  const harness = await startHarness({ progressive: true });
  try {
    const initial = await harness.client.listTools();
    assert.ok(!initial.tools.some((tool) => tool.name.startsWith("parity_ledger_")));

    const searchRes = await harness.client.callTool({
      name: "tool_search",
      arguments: { query: "parity ledger", category: "projects" },
    });
    assert.equal(searchRes.isError, undefined);
    const payload = searchRes.structuredContent as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    const names = payload.tools.map((item) => item.name);
    assert.ok(names.includes("parity_ledger_query"));
    assert.ok(names.includes("parity_ledger_verify_hashes"));
    assert.ok(names.includes("parity_ledger_append_version"));
    assert.ok(names.includes("parity_ledger_export"));

    const byName = new Map(payload.tools.map((item) => [item.name, item]));
    assert.equal(byName.get("parity_ledger_query")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("parity_ledger_verify_hashes")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("parity_ledger_append_version")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("parity_ledger_export")?.annotations?.readOnlyHint, false);
  } finally {
    await harness.close();
  }
});

test("parity_ledger_query, verify_hashes, append_version, and export work end-to-end through IParityLedgerService", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-parity-mcp-ws-"));
  const cacheDir = await mkdtemp(join(tmpdir(), "orvlet-parity-mcp-cache-"));
  const service = createStandaloneParityLedgerService({ cacheDir });
  try {
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src/auth.ts"), "export const authOk = true;\n", "utf8");
    await writeFile(join(workspace, "src/sync.ts"), "export const syncOk = true;\n", "utf8");

    await service.createLedger({
      workspace: { workspacePath: workspace },
      projectName: "Demo Workbench",
      templateId: "competitive-parity",
    });
    await service.recordSourceAudit({
      workspace: { workspacePath: workspace },
      summary: "Initial source audit",
      rowIds: [0],
      state: "Fully integrated",
      basis: "Verified on CPU",
      checks: ["unit-test: 1/1"],
      sourceFiles: ["src/auth.ts", "src/sync.ts"],
    });

    const harness = await startHarness({ parityLedger: service, defaultWorkspace: workspace, callerMode: "default" });
    try {
      // 1. Query with open_only filter
      const queryRes = await harness.client.callTool({
        name: "parity_ledger_query",
        arguments: { open_only: true },
      });
      assert.equal(queryRes.isError, undefined);
      const queried = queryRes.structuredContent as {
        project_name: string;
        latest_version: string;
        counts: { total: number; Have: number; Partial: number; Missing: number };
        rows: Array<{ id: number; status: string }>;
      };
      assert.equal(queried.project_name, "Demo Workbench");
      assert.equal(queried.latest_version, "v1");
      assert.ok(queried.rows.length > 0);
      assert.ok(queried.rows.every((row) => row.status !== "Have" && row.status !== "Out of scope"));

      // 2. Live SHA-256 hash verification: verified -> drifted -> missing
      const verifiedRes = await harness.client.callTool({
        name: "parity_ledger_verify_hashes",
        arguments: {},
      });
      assert.equal(verifiedRes.isError, undefined);
      const verified = verifiedRes.structuredContent as { verifiedCount: number; driftedCount: number; missingCount: number };
      assert.equal(verified.verifiedCount, 2);
      assert.equal(verified.driftedCount, 0);
      assert.equal(verified.missingCount, 0);

      await writeFile(join(workspace, "src/auth.ts"), "export const authOk = false;\n", "utf8");
      await unlink(join(workspace, "src/sync.ts"));

      const driftedRes = await harness.client.callTool({
        name: "parity_ledger_verify_hashes",
        arguments: {},
      });
      assert.equal(driftedRes.isError, undefined);
      const drifted = driftedRes.structuredContent as { verifiedCount: number; driftedCount: number; missingCount: number };
      assert.equal(drifted.verifiedCount, 0);
      assert.equal(drifted.driftedCount, 1);
      assert.equal(drifted.missingCount, 1);

      // 3. Append v2 without mutating v1
      const appendRes = await harness.client.callTool({
        name: "parity_ledger_append_version",
        arguments: {
          title: "Promote row 1 and add MCP check",
          notes: ["Verified via pure CPU unit test."],
          added: [
            {
              app: "Demo",
              g: "group1",
              feature: "MCP parity ledger tools",
              what: "Query, verify, append, and export workspace ledgers via MCP",
              status: "Have",
              evidence: "mcp-serve-parity-ledger-tools.row3433.test.ts",
            },
          ],
          changes: [{ i: 1, status: "Have", evidence: "Promoted in v2" }],
        },
      });
      assert.equal(appendRes.isError, undefined);
      const appended = appendRes.structuredContent as { version_id: string; added_count: number; changes_count: number };
      assert.equal(appended.version_id, "v2");
      assert.equal(appended.added_count, 1);
      assert.equal(appended.changes_count, 1);

      // Replay v1 still shows historical state untouched
      const v1Res = await harness.client.callTool({
        name: "parity_ledger_query",
        arguments: { version_id: "v1", row_id: 1 },
      });
      assert.equal(v1Res.isError, undefined);
      const v1Payload = v1Res.structuredContent as { rows: Array<{ status: string }> };
      assert.notEqual(v1Payload.rows[0]?.status, "Have");

      // 4. Export standalone offline HTML + JSON bundle
      const exportRes = await harness.client.callTool({
        name: "parity_ledger_export",
        arguments: { output_dir: ".orvlet/parity-export-check" },
      });
      assert.equal(exportRes.isError, undefined);
      const exported = exportRes.structuredContent as { htmlPath: string; versionId: string };
      assert.equal(exported.versionId, "v2");
      const html = await readFile(join(workspace, exported.htmlPath), "utf8");
      assert.match(html, /Demo Workbench/u);

      // 5. Path traversal escape is rejected
      const escapeRes = await harness.client.callTool({
        name: "parity_ledger_export",
        arguments: { output_dir: "../escaped-export" },
      });
      assert.equal(escapeRes.isError, true);

      // 6. Remote workspace identity is refused cleanly
      const remoteRes = await harness.client.callTool({
        name: "parity_ledger_query",
        arguments: { workspace_path: workspace, workspace_identity: "remote:ssh:prod:22:ubuntu:/srv/demo" },
      });
      assert.equal(remoteRes.isError, true);
    } finally {
      await harness.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("parity_ledger_append_version and parity_ledger_export refuse subagents and plan/read-only callers", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-parity-mcp-auth-"));
  const cacheDir = await mkdtemp(join(tmpdir(), "orvlet-parity-mcp-auth-cache-"));
  const service = createStandaloneParityLedgerService({ cacheDir });
  try {
    await service.createLedger({
      workspace: { workspacePath: workspace },
      projectName: "Auth Check",
      templateId: "blank",
    });

    for (const [label, opts] of [
      ["subagent", { isSubagent: true, callerMode: "full-access" as const }],
      ["plan caller", { callerMode: "plan" as const }],
      ["read-only caller", { callerMode: "read-only" as const }],
    ] as const) {
      const harness = await startHarness({ parityLedger: service, defaultWorkspace: workspace, ...opts });
      try {
        // Read queries remain allowed
        const readRes = await harness.client.callTool({ name: "parity_ledger_query", arguments: {} });
        assert.equal(readRes.isError, undefined, `${label} should be allowed to query`);

        // Writes and exports are refused
        const appendRes = await harness.client.callTool({
          name: "parity_ledger_append_version",
          arguments: {
            title: "Blocked write",
            added: [{ app: "App", g: "group1", feature: "F", what: "W", status: "Partial", evidence: "" }],
          },
        });
        assert.equal(appendRes.isError, true, `${label} must be refused append_version`);

        const exportRes = await harness.client.callTool({
          name: "parity_ledger_export",
          arguments: { output_dir: ".orvlet/should-not-write" },
        });
        assert.equal(exportRes.isError, true, `${label} must be refused export`);
      } finally {
        await harness.close();
      }
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});
