// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-auto-background-row1794.test.ts
// The threshold rule of ledger row 1794 (specs/background-tasks.md "Long MCP calls"): the default is
// two minutes, a configured value replaces it, and 0 (or less) turns the automatic move off.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MCP_AUTO_BACKGROUND_MS, prepareMcpJoin, resolveMcpAutoBackgroundMs } from "../src/mcp/join-background.js";
import { McpBackgroundCalls } from "../src/tool/mcp-background-calls.js";

test("the threshold defaults to two minutes and 0 turns it off", () => {
  assert.equal(DEFAULT_MCP_AUTO_BACKGROUND_MS, 120_000);
  assert.equal(resolveMcpAutoBackgroundMs(undefined), 120_000);
  assert.equal(resolveMcpAutoBackgroundMs(5_000), 5_000);
  assert.equal(resolveMcpAutoBackgroundMs(0), undefined);
  assert.equal(resolveMcpAutoBackgroundMs(-1), undefined);
  assert.equal(resolveMcpAutoBackgroundMs(Number.NaN), undefined);
});

function join(autoMs: number | undefined) {
  const calls = new McpBackgroundCalls();
  const abort = new AbortController();
  return { calls, abort, join: prepareMcpJoin({ abortSignal: abort.signal, mcpBackgroundCalls: calls, mcpAutoBackgroundMs: autoMs }) };
}

test("a call that outlives the threshold is adopted by the registry and keeps running", async () => {
  const { calls, join: mcpJoin } = join(30);
  let finish!: (value: { text: string }) => void;
  const call = new Promise<{ text: string }>((resolve) => (finish = resolve));
  const settled = await mcpJoin.settle(call, async (r) => ({ text: r.text, isError: false }), "slow/lookup", (o) => o.text);
  assert.equal((settled as { status?: string }).status, "backgrounded");
  const taskId = (settled as { backgroundTaskId: string }).backgroundTaskId;
  assert.match(taskId, /^mcp_/u);
  assert.match((settled as { content: Array<{ text: string }> }).content[0]!.text, /ran longer than 0 seconds|moved to the background/u);
  assert.equal(calls.get(taskId)?.status, "running");
  finish({ text: "the result" });
  const terminal = await calls.waitForTerminal(taskId);
  assert.equal(terminal?.status, "completed");
  assert.equal(terminal?.resultText, "the result");
});

test("a call that settles before the threshold returns its own result", async () => {
  const { calls, join: mcpJoin } = join(5_000);
  const out = await mcpJoin.settle(Promise.resolve({ text: "quick" }), async (r) => ({ text: r.text, isError: false }), "slow/lookup", (o) => o.text);
  assert.deepEqual(out, { text: "quick", isError: false });
  assert.equal(calls.has("anything"), false);
});

test("0 never moves the call", async () => {
  const { join: mcpJoin } = join(0);
  const slow = new Promise<{ text: string }>((resolve) => setTimeout(() => resolve({ text: "late" }), 80));
  const out = await mcpJoin.settle(slow, async (r) => ({ text: r.text, isError: false }), "slow/lookup", (o) => o.text);
  assert.deepEqual(out, { text: "late", isError: false });
});

test("the user's Send now still moves a call before the threshold", async () => {
  const calls = new McpBackgroundCalls();
  const abort = new AbortController();
  const moveNow = new AbortController();
  const mcpJoin = prepareMcpJoin({ abortSignal: abort.signal, backgroundSignal: moveNow.signal, mcpBackgroundCalls: calls, mcpAutoBackgroundMs: 60_000 });
  const pending = mcpJoin.settle(new Promise<{ text: string }>(() => undefined), async (r) => ({ text: r.text, isError: false }), "slow/lookup", (o) => o.text);
  moveNow.abort();
  const out = (await pending) as { content: Array<{ text: string }> };
  assert.match(out.content[0]!.text, /Send now \(Join\)/u);
});
