// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-stderr-tail-row1677.test.ts
// specs/mcp-fix-with-agent.md (row 1677): a failed stdio server's status carries a sanitized tail of
// its stderr; a missing binary reports its spawn error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { orvletMcpServerStatusSnapshotSchema } from "@orvlet/shared";
import { createMcpAdapter } from "../src/mcp/index.js";

const TEST_TIMEOUT_MS = 30_000;

test("a server that prints a secret and exits reports a sanitized stderr tail", { timeout: TEST_TIMEOUT_MS }, async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const script = [
      "process.stderr.write('Error: cannot open database\\n');",
      "process.stderr.write('connecting with api_key=sk-test-0123456789abcdefSECRET\\n');",
      "process.stderr.write('Authorization: Bearer abc.def.ghi\\n');",
      "setTimeout(() => process.exit(3), 50);",
    ].join("");
    const status = await adapter.connectServer("broken", {
      type: "stdio",
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 5_000,
    });
    assert.equal(status.status, "failed");
    const tail = status.stderrTail ?? "";
    assert.match(tail, /cannot open database/u);
    assert.doesNotMatch(tail, /sk-test-0123456789abcdefSECRET/u);
    assert.doesNotMatch(tail, /abc\.def\.ghi/u);
    assert.ok(tail.length <= 2_000);
    // The status snapshot schema the desktop reads accepts it.
    assert.equal(orvletMcpServerStatusSnapshotSchema.safeParse(JSON.parse(JSON.stringify(status))).success, true);
  } finally {
    await adapter.close();
  }
});

test("a missing binary fails with its spawn error", { timeout: TEST_TIMEOUT_MS }, async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("missing", {
      type: "stdio",
      command: "/nonexistent/orvlet-row1677-server",
      args: [],
      timeoutMs: 5_000,
    });
    assert.equal(status.status, "failed");
    assert.match(status.error ?? "", /ENOENT|not found|spawn/iu);
  } finally {
    await adapter.close();
  }
});
