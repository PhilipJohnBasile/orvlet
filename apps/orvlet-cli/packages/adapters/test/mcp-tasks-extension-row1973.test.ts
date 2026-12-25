// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-tasks-extension-row1973.test.ts
// specs/mcp-tasks-extension.md acceptance scenarios 1-9. Loopback fixture only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";
import { clampMcpTaskPollInterval, pollMcpTask } from "../src/mcp/task-poller.js";
import { startTasksFixture, type TaskScript } from "./mcp-tasks-fixture-row1973.js";

const OK = { status: "completed", result: { content: [{ type: "text", text: "done" }] } };
const WORKING = { status: "working" };

async function withFixture<T>(script: TaskScript, run: (ctx: { adapter: ReturnType<typeof createMcpAdapter>; fixture: Awaited<ReturnType<typeof startTasksFixture>> }) => Promise<T>, config: Record<string, unknown> = {}): Promise<T> {
  const fixture = await startTasksFixture(script);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("fake", { type: "http", url: fixture.url, ...config } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    return await run({ adapter, fixture });
  } finally {
    await adapter.close();
    fixture.server.close();
  }
}
const methods = (seen: Array<{ method: string }>, name: string): number => seen.filter((entry) => entry.method === name).length;

test("a task handle is polled with tasks/get until completed and returns the result", async () => {
  await withFixture({ gets: [WORKING, WORKING, OK] }, async ({ adapter, fixture }) => {
    const result = await adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
    assert.equal(methods(fixture.seen, "tasks/get"), 3);
    assert.equal(methods(fixture.seen, "tasks/cancel"), 0);
    const call = fixture.seen.find((entry) => entry.method === "tools/call")!;
    const capabilities = (call.params._meta as Record<string, { extensions?: Record<string, unknown> }>)["io.modelcontextprotocol/clientCapabilities"];
    assert.ok(capabilities?.extensions && "io.modelcontextprotocol/tasks" in capabilities.extensions);
    const get = fixture.seen.find((entry) => entry.method === "tasks/get")!;
    assert.equal((get.params._meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  });
});

test("poll intervals are clamped to the fixed bounds and spaced by them", async () => {
  assert.equal(clampMcpTaskPollInterval(0), 250);
  assert.equal(clampMcpTaskPollInterval(600_000), 30_000);
  assert.equal(clampMcpTaskPollInterval(undefined), 1_000);
  await withFixture({ gets: [WORKING, OK], pollIntervalMs: 0 }, async ({ adapter, fixture }) => {
    await adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} });
    const gets = fixture.seen.filter((entry) => entry.method === "tasks/get");
    assert.ok(gets[1]!.at - gets[0]!.at >= 200, "second poll must wait about the minimum interval");
  });
});

test("input_required elicitation is answered through the router and sent with tasks/update", async () => {
  const script = { gets: [{ status: "input_required", inputRequests: { q1: { method: "elicitation/create", params: { mode: "form", message: "Name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } } } }, OK] };
  await withFixture(script, async ({ adapter, fixture }) => {
    const asked: string[] = [];
    await adapter.callTool(
      { serverName: "fake", toolName: "slow", arguments: {} },
      { elicitation: { taskKey: "t", handler: async (request) => (asked.push(request.message), { action: "accept", content: { name: "Ada" } }) } },
    );
    assert.deepEqual(asked, ["Name?"]);
    const update = fixture.seen.find((entry) => entry.method === "tasks/update")!;
    assert.deepEqual(update.params.inputResponses, { q1: { action: "accept", content: { name: "Ada" } } });
  });
});

test("input_required without an elicitation handler cancels the task and fails the call", async () => {
  const script = { gets: [{ status: "input_required", inputRequests: { q1: { method: "sampling/createMessage", params: {} } } }] };
  await withFixture(script, async ({ adapter, fixture }) => {
    await assert.rejects(adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }), /needs input Orvlet cannot provide/);
    assert.equal(methods(fixture.seen, "tasks/cancel"), 1);
    assert.equal(methods(fixture.seen, "tasks/update"), 0);
  });
});

test("aborting mid-poll sends exactly one tasks/cancel and ends the call", async () => {
  await withFixture({ gets: [WORKING], pollIntervalMs: 400 }, async ({ adapter, fixture }) => {
    const controller = new AbortController();
    const call = adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("stopped by user")), 500);
    await assert.rejects(call, /stopped by user/);
    assert.equal(methods(fixture.seen, "tasks/cancel"), 1);
    const getsAtAbort = methods(fixture.seen, "tasks/get");
    await new Promise((done) => setTimeout(done, 700));
    assert.equal(methods(fixture.seen, "tasks/get"), getsAtAbort, "no polling after the abort");
  });
});

test("a failing tasks/get is not retried and names the task", async () => {
  await withFixture({ gets: [WORKING], getHttpStatus: 500 }, async ({ adapter, fixture }) => {
    await assert.rejects(adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }), /task-1/);
    assert.equal(methods(fixture.seen, "tasks/get"), 1);
  });
});

test("the tool timeout ends polling and cancels the task once", async () => {
  await withFixture({ gets: [WORKING], pollIntervalMs: 300 }, async ({ adapter, fixture }) => {
    await assert.rejects(adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }, { timeoutMs: 1000 }), /timed out after/);
    assert.equal(methods(fixture.seen, "tasks/cancel"), 1);
    assert.ok(methods(fixture.seen, "tasks/get") <= 4);
  });
});

test("failed and cancelled tasks fail the call", async () => {
  await withFixture({ gets: [{ status: "failed", error: { code: -32000, message: "boom" } }] }, async ({ adapter }) => {
    await assert.rejects(adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }), /failed: boom/);
  });
  await withFixture({ gets: [{ status: "cancelled", statusMessage: "by operator" }] }, async ({ adapter }) => {
    await assert.rejects(adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} }), /was cancelled: by operator/);
  });
});

test("legacy-pinned and SSE connections take no part in tasks; stateless-era ones do", async () => {
  const { mcpTasksEnabled } = await import("../src/mcp/task-session.js");
  assert.equal(mcpTasksEnabled({ type: "http", url: "http://127.0.0.1:1", protocolVersion: "legacy" } as never), false);
  assert.equal(mcpTasksEnabled({ type: "sse", url: "http://127.0.0.1:1" } as never), false);
  assert.equal(mcpTasksEnabled({ type: "http", url: "http://127.0.0.1:1" } as never), true);
});

test("pollMcpTask: a task notification wakes the poller early but never before the minimum interval", async () => {
  const listeners = new Set<() => void>();
  const times: number[] = [];
  const channel = {
    async request(method: string) {
      times.push(Date.now());
      setTimeout(() => listeners.forEach((listener) => listener()), 10);
      return method === "tasks/get" ? (times.length === 1 ? WORKING : { ...OK }) : {};
    },
    onTaskNotification(_id: string, listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const startedAt = Date.now();
  setTimeout(() => listeners.forEach((listener) => listener()), 10);
  const result = await pollMcpTask({
    handle: { taskId: "task-1", pollIntervalMs: 20_000 },
    channel,
    deadlineAt: Date.now() + 10_000,
    timeoutMessage: "t",
    bounds: { minMs: 100, maxMs: 30_000 },
    async answerInput() {
      return {};
    },
  });
  assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
  const elapsed = times[0]! - startedAt;
  assert.ok(elapsed >= 90 && elapsed < 2_000, `first poll after ${elapsed}ms`);
});

test("the task notification stream: one listen request filtered to the task wakes the poller early", async () => {
  await withFixture({ gets: [OK], pollIntervalMs: 20_000, listen: "sse" }, async ({ adapter, fixture }) => {
    const startedAt = Date.now();
    const call = adapter.callTool({ serverName: "fake", toolName: "slow", arguments: {} });
    await new Promise((done) => setTimeout(done, 500));
    fixture.notify();
    const result = await call;
    assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
    assert.ok(Date.now() - startedAt < 5_000, "the poll must not wait for the 20 s interval");
    const listens = fixture.seen.filter((entry) => entry.method === "subscriptions/listen");
    assert.equal(listens.length, 1);
    assert.deepEqual((listens[0]!.params.notifications as { taskIds?: string[] }).taskIds, ["task-1"]);
    assert.equal(methods(fixture.seen, "tasks/get"), 1);
  });
});
