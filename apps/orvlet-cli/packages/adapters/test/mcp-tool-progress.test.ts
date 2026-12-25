// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-tool-progress.test.ts
// MCP tool progress in the adapter (specs/mcp-tool-progress.md), against a real local stdio server:
// every call carries a progressToken, progress resets the idle timeout, a hard total limit still
// ends a call that reports progress forever, and a call without progress still times out.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { McpPort, McpToolProgress } from "@orvlet/contracts";
import { createMcpAdapter } from "../src/mcp/index.js";
import { parseMcpToolProgress } from "../src/mcp/tool-progress.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-progress-fixture-server.mjs");
// Every test spawns a stdio server; a hang must fail the test, not stall the suite.
const TEST_TIMEOUT_MS = 30_000;

async function withServer(run: (adapter: McpPort) => Promise<void>): Promise<void> {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("progress", {
      type: "stdio",
      command: process.execPath,
      args: [FIXTURE],
    });
    assert.equal(status.status, "connected");
    await run(adapter);
  } finally {
    await adapter.close();
  }
}

function textOf(result: { content: unknown[] }): string {
  return (result.content[0] as { text?: string }).text ?? "";
}

test("a call that reports progress outlives its idle timeout and delivers the reports", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const seen: McpToolProgress[] = [];
    const startedAt = Date.now();
    const result = await adapter.callTool(
      { serverName: "progress", toolName: "slow", arguments: { steps: 6, intervalMs: 100 } },
      { timeoutMs: 300, onProgress: (report) => seen.push(report) },
    );
    assert.deepEqual(JSON.parse(textOf(result)), { gotToken: true });
    // The call ran for about 650 ms against a 300 ms idle timeout, so the reports reset it.
    assert.ok(Date.now() - startedAt > 300, "the call outlived its idle timeout");
    assert.equal(seen.length, 6);
    assert.deepEqual(seen.at(-1), { progress: 6, total: 6, message: "step 6" });
  });
});

test("the adapter keeps only finite progress numbers and a string message", { timeout: TEST_TIMEOUT_MS }, () => {
  // JSON cannot carry NaN or Infinity, so these reach the adapter only from a non-JSON transport or
  // a future SDK; the adapter's own Number.isFinite checks are the boundary (specs/mcp-tool-progress.md).
  assert.equal(parseMcpToolProgress({ progress: Number.NaN }), undefined);
  assert.equal(parseMcpToolProgress({ progress: Number.POSITIVE_INFINITY, total: 4 }), undefined);
  assert.equal(parseMcpToolProgress({ progress: "3" }), undefined);
  assert.equal(parseMcpToolProgress(null), undefined);
  assert.equal(parseMcpToolProgress(7), undefined);
  assert.deepEqual(parseMcpToolProgress({ progress: 2, total: Number.NaN, message: 5 }), { progress: 2 });
  assert.deepEqual(parseMcpToolProgress({ progress: 2, total: Number.NEGATIVE_INFINITY }), { progress: 2 });
  assert.deepEqual(parseMcpToolProgress({ progress: 1, total: 4, message: "step 1" }), {
    progress: 1,
    total: 4,
    message: "step 1",
  });
});

test("a call sends a progressToken even when nobody listens to the reports", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const result = await adapter.callTool(
      { serverName: "progress", toolName: "slow", arguments: { steps: 4, intervalMs: 100 } },
      { timeoutMs: 250 },
    );
    assert.deepEqual(JSON.parse(textOf(result)), { gotToken: true });
  });
});

test("the hard total limit ends a call that reports progress forever", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const startedAt = Date.now();
    await assert.rejects(
      adapter.callTool(
        { serverName: "progress", toolName: "endless", arguments: { intervalMs: 50 } },
        { timeoutMs: 200, maxTotalTimeoutMs: 700 },
      ),
      /time(d)?\s*out|timeout/i,
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 650, `ended too early: ${elapsed}ms`);
    assert.ok(elapsed < 2_500, `ended too late: ${elapsed}ms`);
  });
});

test("the hard total limit is never shorter than the idle timeout", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const result = await adapter.callTool(
      { serverName: "progress", toolName: "slow", arguments: { steps: 3, intervalMs: 100 } },
      { timeoutMs: 1_000, maxTotalTimeoutMs: 50 },
    );
    assert.deepEqual(JSON.parse(textOf(result)), { gotToken: true });
  });
});

test("invalid progress reports are dropped", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const seen: McpToolProgress[] = [];
    await adapter.callTool(
      { serverName: "progress", toolName: "bad_progress", arguments: {} },
      { timeoutMs: 1_000, onProgress: (report) => seen.push(report) },
    );
    // The SDK may already drop a malformed notification; whatever reaches the caller is clean.
    assert.ok(seen.length >= 1 && seen.length <= 2);
    for (const report of seen) {
      assert.equal(typeof report.progress, "number");
      assert.ok(report.message === undefined || typeof report.message === "string");
    }
    assert.deepEqual(seen.at(-1), { progress: 2, total: 2, message: "done" });
  });
});

test("a call without progress still times out after its idle timeout", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withServer(async (adapter) => {
    const startedAt = Date.now();
    await assert.rejects(
      adapter.callTool(
        { serverName: "progress", toolName: "slow", arguments: { steps: 10, intervalMs: 100, silent: true } },
        { timeoutMs: 300 },
      ),
      /time(d)?\s*out|timeout/i,
    );
    assert.ok(Date.now() - startedAt < 900);
  });
});
