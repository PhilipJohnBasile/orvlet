// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-mrtr-row1964.test.ts
// specs/mcp-multi-round-trip.md acceptance scenarios 1-6. Loopback fixture only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";
import { MCP_MRTR_MAX_ROUNDS } from "../src/mcp/adapter-policy.js";
import { askName, done, startMrtrFixture, type MrtrScript } from "./mcp-mrtr-fixture-row1964.js";

async function withFixture<T>(script: MrtrScript, run: (ctx: { adapter: ReturnType<typeof createMcpAdapter>; fixture: Awaited<ReturnType<typeof startMrtrFixture>> }) => Promise<T>): Promise<T> {
  const fixture = await startMrtrFixture(script);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("fake", { type: "http", url: fixture.url } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    return await run({ adapter, fixture });
  } finally {
    await adapter.close();
    fixture.server.close();
  }
}
const calls = (seen: Array<{ method: string }>): number => seen.filter((entry) => entry.method === "tools/call").length;
const call = { serverName: "fake", toolName: "ask", arguments: {} };
const answer = (name: string, asked: string[] = []) => ({
  elicitation: { taskKey: "t", handler: async (request: { message: string }) => (asked.push(request.message), { action: "accept" as const, content: { name } }) },
});

test("input_required is answered through the elicitation handler and the call is retried with inputResponses", async () => {
  await withFixture({ legs: [askName(), done("hello Ada")] }, async ({ adapter, fixture }) => {
    const asked: string[] = [];
    const result = await adapter.callTool(call, answer("Ada", asked));
    assert.deepEqual(result.content, [{ type: "text", text: "hello Ada" }]);
    assert.deepEqual(asked, ["Name?"]);
    const legs = fixture.seen.filter((entry) => entry.method === "tools/call");
    assert.equal(legs.length, 2);
    assert.equal(legs[0]!.params.inputResponses, undefined);
    assert.deepEqual(legs[1]!.params.inputResponses, { q1: { action: "accept", content: { name: "Ada" } } });
    assert.equal(legs[1]!.params.requestState, "state-1");
    assert.equal(legs[1]!.params.name, "ask");
    assert.equal(fixture.seen.some((entry) => entry.method === "initialize"), false);
  });
});

test("successive rounds are each answered", async () => {
  await withFixture({ legs: [askName("a", "s1"), askName("b", "s2"), done()] }, async ({ adapter, fixture }) => {
    const asked: string[] = [];
    await adapter.callTool(call, answer("Ada", asked));
    assert.equal(asked.length, 2);
    assert.equal(calls(fixture.seen), 3);
    assert.equal(fixture.seen.filter((entry) => entry.method === "tools/call")[2]!.params.requestState, "s2");
  });
});

test("a server that always asks again is cut off at the round cap", async () => {
  await withFixture({ legs: [askName()] }, async ({ adapter, fixture }) => {
    await assert.rejects(adapter.callTool(call, answer("Ada")), new RegExp(`after ${MCP_MRTR_MAX_ROUNDS} rounds`));
    assert.equal(calls(fixture.seen), MCP_MRTR_MAX_ROUNDS + 1, "first leg plus the capped retries");
  });
});

test("aborting while the elicitation is open ends the call without another leg", async () => {
  await withFixture({ legs: [askName(), done()] }, async ({ adapter, fixture }) => {
    const controller = new AbortController();
    const pending = adapter.callTool(call, {
      signal: controller.signal,
      elicitation: {
        taskKey: "t",
        handler: (request) =>
          new Promise((resolve) => {
            request.signal.addEventListener("abort", () => resolve({ action: "cancel" }), { once: true });
            setTimeout(() => controller.abort(new Error("stopped by user")), 50);
          }),
      },
    });
    await assert.rejects(pending, /stopped by user/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(calls(fixture.seen), 1);
  });
});

test("a decline is sent as the response; no handler declines instead of hanging", async () => {
  await withFixture({ legs: [askName(), done("ok")] }, async ({ adapter, fixture }) => {
    await adapter.callTool(call, { elicitation: { taskKey: "t", handler: async () => ({ action: "decline" }) } });
    assert.deepEqual(fixture.seen.filter((entry) => entry.method === "tools/call")[1]!.params.inputResponses, { q1: { action: "decline" } });
  });
  await withFixture({ legs: [askName(), done("ok")] }, async ({ adapter, fixture }) => {
    await adapter.callTool(call);
    assert.deepEqual(fixture.seen.filter((entry) => entry.method === "tools/call")[1]!.params.inputResponses, { q1: { action: "decline" } });
  });
});

test("an unsupported sampling request fails the call and sends no retry", async () => {
  const sampling = { resultType: "input_required", inputRequests: { s: { method: "sampling/createMessage", params: { messages: [], maxTokens: 1 } } } };
  await withFixture({ legs: [sampling, done()] }, async ({ adapter, fixture }) => {
    await assert.rejects(adapter.callTool(call, answer("Ada")));
    assert.equal(calls(fixture.seen), 1);
  });
});
