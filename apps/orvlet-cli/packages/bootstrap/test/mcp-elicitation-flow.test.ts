// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-elicitation-flow.test.ts
// MCP elicitation end to end on the agent side (specs/mcp-elicitation.md): a model call of a real
// stdio MCP server's tool runs through the real tool executor in Full access; the server's
// `elicitation/create` becomes a v4 userInput interaction carrying the parsed form (no free text,
// no auto-resolution, no reviewer); the desktop's resolveInteraction answer (accept, decline or
// cancel) reaches the server and the tool result; invalid or reviewer answers never accept.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { SessionEventType, type SessionEvent, type SessionId } from "@orvlet/contracts";
import { MCP_ELICITATION_TOOL_NAME } from "@orvlet/shared/mcp-elicitation";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { registerMcpTools } from "../../core/src/mcp/index.ts";
import { PermissionService } from "../../core/src/permission/service.ts";
import { createToolRegistry } from "../../core/src/tool/registry.ts";
import { ToolExecutorImpl } from "../../core/src/tool/executor/impl.ts";
import { createProtocolInteractionBroker } from "../src/orvlet-protocol/interaction-broker.ts";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-elicitation-fixture-server.mjs");
const URL_FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-elicitation-url-fixture-server.mjs");
const SESSION = "sess_mcp_form";

async function harness(t: test.TestContext, serverTimeoutMs?: number, urlMode = false) {
  const registry = new V4InteractionRegistry();
  const clientRequests: string[] = [];
  const context = {
    v4Interactions: registry,
    sessions: new Map(),
    deps: {},
    requestClient: (method: string) => {
      clientRequests.push(method);
      return new Promise(() => undefined);
    },
  };
  const adapter = createMcpAdapter({ clientVersion: "test" });
  t.after(() => adapter.close());
  const serverName = urlMode ? "accounts" : "booking";
  const status = await adapter.connectServer(serverName, {
    type: "stdio",
    command: process.execPath,
    args: [urlMode ? URL_FIXTURE : FIXTURE],
    ...(serverTimeoutMs ? { timeoutMs: serverTimeoutMs } : {}),
  } as never);
  assert.equal(status.status, "connected");
  const tools = createToolRegistry();
  registerMcpTools(tools, adapter, await adapter.listTools());
  const projection = new ProductProjection(SESSION, "epoch");
  const events: SessionEvent[] = [];
  let sequence = 0;
  const statusAfterForm = new Map<string, string>();
  // A running turn, so the projection keeps tool rows.
  projection.applyEvent({
    id: "evt_turn",
    sessionId: SESSION,
    turnId: "turn_1",
    type: SessionEventType.TurnStarted,
    timestamp: new Date(1_790_000_000_000),
    traceId: "trace",
    sequenceNumber: 0,
    payload: { turnNumber: 1, input: "book a table", messageId: "msg_1" },
  } as unknown as SessionEvent);
  const executor = new ToolExecutorImpl({
    registry: tools,
    permissionService: new PermissionService(),
    permissionBroker: createProtocolInteractionBroker(context as never),
    emitEvent: async (event: SessionEvent) => {
      sequence += 1;
      const stamped = { ...event, sequenceNumber: sequence } as SessionEvent;
      events.push(stamped);
      projection.applyEvent(stamped);
      if (stamped.type === SessionEventType.PermissionResolved) {
        const toolCallId = String((stamped.payload as { toolCallId: string }).toolCallId);
        const row = projection
          .getSnapshot()
          .rows.window.find((candidate) => candidate.kind === "toolCall" && (candidate as { toolCallId?: string }).toolCallId === toolCallId);
        if (row) statusAfterForm.set(toolCallId, (row as { status: string }).status);
      }
    },
    sessionId: SESSION as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: "/workspace",
    workspaceRoot: "/workspace",
    // Full access: the MCP tool itself runs without a prompt, the form still asks.
    mode: "yolo",
    turnId: "turn_1" as never,
  });
  return { registry, clientRequests, executor, projection, events, statusAfterForm };
}

async function waitForForm(projection: ProductProjection) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const pending = projection
      .getSnapshot()
      .pendingInteractions.find((item) => item.payload.kind === "userInput" && item.payload.toolName === MCP_ELICITATION_TOOL_NAME);
    if (pending) return pending;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("the form never appeared");
}

function toolText(result: { output?: unknown }): string {
  const output = result.output as { content?: Array<{ text?: string }> } | undefined;
  return output?.content?.[0]?.text ?? "";
}

test("the form is projected for the desktop and an accepted answer reaches the server", async (t) => {
  const { registry, clientRequests, executor, projection, events } = await harness(t);
  const running = executor.execute({ id: "call_book_1", name: "mcp__booking__book_table", input: {} });
  const pending = await waitForForm(projection);
  assert.equal(pending.kind, "userInput");
  assert.equal(pending.autoResolution, undefined);
  assert.equal(pending.reviewer, undefined);
  if (pending.payload.kind !== "userInput") throw new Error("unexpected payload");
  assert.equal(pending.payload.freeText, false);
  assert.equal(pending.payload.options, undefined);
  const form = pending.payload.mcpElicitation!;
  assert.equal(form.serverName, "booking");
  assert.equal(form.message, "Book a table at Chez Fixture.");
  assert.deepEqual(
    form.fields.map((field) => [field.name, field.kind, field.required]),
    [
      ["party", "number", true],
      ["date", "text", true],
      ["email", "text", false],
      ["seating", "choice", false],
      ["diet", "multiChoice", false],
      ["newsletter", "boolean", false],
    ],
  );
  // No legacy reverse request: only the v4 form can answer.
  assert.deepEqual(clientRequests, []);
  // The approval reviewer cannot answer it.
  assert.equal(registry.resolveByReviewer(pending.interactionId, SESSION, { reason: "x" } as never), false);
  assert.equal(
    registry.resolve(pending.interactionId, {
      action: "accept",
      content: { party: 2, date: "2026-10-02", seating: "inside", diet: ["gf"] },
    }),
    true,
  );
  const result = await running;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(toolText(result)), {
    action: "accept",
    content: { party: 2, date: "2026-10-02", seating: "inside", diet: ["gf"] },
  });
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0);
  const resolved = events.find((event) => event.type === SessionEventType.PermissionResolved);
  assert.equal((resolved!.payload as { modifiedInput?: unknown }).modifiedInput, undefined);
});

test("decline and cancel reach the server; the tool call keeps running and returns", async (t) => {
  const { registry, executor, projection, statusAfterForm } = await harness(t);
  for (const action of ["decline", "cancel"] as const) {
    // The runtime schedules the model's call before executing it; that creates the tool row.
    projection.applyEvent({
      id: `evt_sched_${action}`,
      sessionId: SESSION,
      turnId: "turn_1",
      type: SessionEventType.ToolCallScheduled,
      timestamp: new Date(1_790_000_000_500),
      traceId: "trace",
      sequenceNumber: 0,
      payload: { toolCallId: `call_book_${action}`, toolName: "mcp__booking__book_table", input: {} },
    } as unknown as SessionEvent);
    const running = executor.execute({ id: `call_book_${action}`, name: "mcp__booking__book_table", input: {} });
    const pending = await waitForForm(projection);
    registry.resolve(pending.interactionId, { action });
    const result = await running;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(toolText(result)), { action });
    const row = projection
      .getSnapshot()
      .rows.window.find((candidate) => candidate.kind === "toolCall" && (candidate as { toolCallId?: string }).toolCallId === `call_book_${action}`);
    // The declined form does not mark the MCP call cancelled; it completed with the server's result.
    assert.ok(row, "the tool row exists");
    assert.equal(statusAfterForm.get(`call_book_${action}`), "running");
    assert.equal((row as { status?: string }).status, "success");
  }
});

test("an invalid answer, an Allow option or free text never accepts", async (t) => {
  const { registry, executor, projection } = await harness(t);
  const answers = [
    { action: "accept" as const, content: { party: 99, date: "2026-10-02" } },
    { optionId: "allowOnce" },
    { optionId: "allowAlways" },
    { freeText: "party of two" },
  ];
  const expected = [{ action: "cancel" }, { action: "decline" }, { action: "decline" }, { action: "decline" }];
  for (const [index, answer] of answers.entries()) {
    const running = executor.execute({ id: `call_bad_${index}`, name: "mcp__booking__book_table", input: {} });
    const pending = await waitForForm(projection);
    registry.resolve(pending.interactionId, answer);
    const result = await running;
    assert.deepEqual(JSON.parse(toolText(result)), expected[index], JSON.stringify(answer));
  }
});

test("when the tool call times out, the form is removed and a late answer changes nothing", async (t) => {
  const { registry, executor, projection } = await harness(t, 600);
  const running = executor.execute({ id: "call_book_timeout", name: "mcp__booking__book_table", input: {} });
  const pending = await waitForForm(projection);
  if (pending.payload.kind !== "userInput") throw new Error("unexpected payload");
  const expiresAt = pending.payload.mcpElicitation?.expiresAt;
  assert.ok(expiresAt && expiresAt > Date.now() - 1_000 && expiresAt < Date.now() + 5_000, "the form shows the call's deadline");
  const result = await running;
  assert.equal(result.success, false, "the MCP call timed out");
  for (let attempt = 0; attempt < 100 && projection.getSnapshot().pendingInteractions.length > 0; attempt += 1) {
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0, "the form is gone");
  assert.equal(
    registry.resolve(pending.interactionId, { action: "accept", content: { party: 2, date: "2026-10-02" } }),
    false,
    "a late answer has nothing to resolve",
  );
});

test("URL mode reaches the desktop interaction and only an explicit content-free accept reaches the server", async (t) => {
  const { registry, clientRequests, executor, projection, events } = await harness(t, undefined, true);
  const running = executor.execute({ id: "call_open_url", name: "mcp__accounts__open_url", input: {} });
  const pending = await waitForForm(projection);
  assert.equal(pending.autoResolution, undefined);
  assert.equal(pending.reviewer, undefined);
  if (pending.payload.kind !== "userInput") throw new Error("unexpected payload");
  assert.equal(pending.payload.freeText, false);
  assert.equal(pending.payload.options, undefined);
  assert.equal(pending.payload.mcpElicitation, undefined);
  assert.equal(pending.payload.mcpElicitationUrl?.serverName, "accounts");
  assert.equal(pending.payload.mcpElicitationUrl?.url, "https://login.example.test/authorize?code=one-time");
  assert.deepEqual(clientRequests, []);
  assert.equal(registry.resolveByReviewer(pending.interactionId, SESSION, { reason: "x" } as never), false);
  assert.equal(registry.resolve(pending.interactionId, { action: "accept" }), true);
  const result = await running;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(toolText(result)), { action: "accept" });
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0);
  const resolved = events.find((event) => event.type === SessionEventType.PermissionResolved);
  assert.equal((resolved!.payload as { modifiedInput?: unknown }).modifiedInput, undefined);
  assert.equal(JSON.stringify(resolved?.payload).includes("one-time"), false, "the URL is not repeated in the resolved event");
});

test("a stale URL interaction cannot accept after the MCP call times out", async (t) => {
  const { registry, executor, projection } = await harness(t, 600, true);
  const running = executor.execute({ id: "call_open_url_timeout", name: "mcp__accounts__open_url", input: {} });
  const pending = await waitForForm(projection);
  if (pending.payload.kind !== "userInput") throw new Error("unexpected payload");
  assert.ok(pending.payload.mcpElicitationUrl?.expiresAt, "the URL prompt carries the call deadline");
  const result = await running;
  assert.equal(result.success, false, "the MCP call timed out");
  for (let attempt = 0; attempt < 100 && projection.getSnapshot().pendingInteractions.length > 0; attempt += 1) {
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(projection.getSnapshot().pendingInteractions.length, 0);
  assert.equal(registry.resolve(pending.interactionId, { action: "accept" }), false, "late URL acceptance is refused");
});
