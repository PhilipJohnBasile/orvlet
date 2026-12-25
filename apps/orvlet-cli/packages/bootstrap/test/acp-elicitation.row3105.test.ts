// Row 3105 (specs/external-agents.md): an external agent's elicitation uses the desktop's existing
// form/URL interaction, carries the agent as its source, and answers only the originating request.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ACP_ELICITATION_TOOL_NAME } from "@orvlet/shared/mcp-elicitation";
import { createProtocolInteractionBroker } from "../src/orvlet-protocol/interaction-broker.ts";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_acp_elicitation";

function formInput() {
  return {
    mcpElicitation: {
      serverName: "Claude Code",
      message: "How should I approach this?",
      source: "agent",
      fields: [
        { name: "strategy", title: "Strategy", kind: "choice", required: true, options: [{ value: "conservative", label: "Conservative" }, { value: "balanced", label: "Balanced" }] },
      ],
    },
  };
}

function event(payload: Record<string, unknown>, sequenceNumber = 1): SessionEvent {
  return {
    id: `evt_${sequenceNumber}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type: SessionEventType.PermissionRequested,
    timestamp: new Date(1_790_000_000_000),
    traceId: "trace",
    sequenceNumber,
    payload: {
      requestId: "acp_1",
      toolCallId: "acp-elicitation-1",
      toolName: ACP_ELICITATION_TOOL_NAME,
      riskLevel: "low",
      reason: "Claude Code asks you a question.",
      input: formInput(),
      ...payload,
    },
  } as unknown as SessionEvent;
}

test("the projection renders an ACP form in the existing question panel with the agent as source", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event({}));
  const pending = projection
    .getSnapshot()
    .pendingInteractions.find(
      (item) => item.payload.kind === "userInput" && item.payload.toolName === ACP_ELICITATION_TOOL_NAME,
    );
  assert.ok(pending);
  if (pending.payload.kind !== "userInput") throw new Error("unexpected payload");
  assert.equal(pending.payload.freeText, false);
  assert.equal(pending.payload.autoResolution, undefined);
  assert.equal(pending.payload.mcpElicitation?.source, "agent");
  assert.equal(pending.payload.mcpElicitation?.serverName, "Claude Code");
  assert.equal(pending.payload.mcpElicitation?.fields[0]?.kind, "choice");
});

test("an in-memory replay preserves an unanswered request", () => {
  const first = new ProductProjection(SESSION, "epoch");
  first.applyEvent(event({}));
  const rebuilt = new ProductProjection(SESSION, "epoch");
  rebuilt.applyEvent(event({}));
  for (const projection of [first, rebuilt]) {
    assert.ok(
      projection
        .getSnapshot()
        .pendingInteractions.some(
          (item) => item.payload.kind === "userInput" && item.payload.toolName === ACP_ELICITATION_TOOL_NAME,
        ),
    );
  }
});

test("the broker answers the accepted form and explicit protocol cancellation carries no content", async () => {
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
  const broker = createProtocolInteractionBroker(context as never);
  const request = {
    requestId: "acp_broker_1",
    sessionId: SESSION,
    turnId: "turn_1",
    traceId: "trace",
    toolCallId: "acp-elicitation-1",
    toolName: ACP_ELICITATION_TOOL_NAME,
    input: formInput(),
    mode: "build",
    ruleId: "external-agent-elicitation",
    reason: "Claude Code asks you a question.",
    riskLevel: "low",
    suggestedPermissionUpdates: [],
    optionsPolicy: "no-always-allow",
    requestedAt: new Date(),
  };
  const accepted = broker.requestPermission(request as never);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(registry.resolve("acp_broker_1", { action: "accept", content: { strategy: "balanced" } }), true);
  const result = await accepted;
  assert.equal(result.decision, "modify");
  assert.deepEqual(result.modifiedInput, { action: "accept", content: { strategy: "balanced" } });

  const dismissed = broker.requestPermission({ ...request, requestId: "acp_broker_2" } as never);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(registry.resolve("acp_broker_2", { action: "cancel" }), true);
  const dismissedResult = await dismissed;
  assert.equal(dismissedResult.decision, "modify");
  assert.deepEqual(dismissedResult.modifiedInput, { action: "cancel" });
  assert.deepEqual(clientRequests, [], "no legacy reverse request can answer it");
});

test("a URL request accepts only explicit consent and never carries content", async () => {
  const registry = new V4InteractionRegistry();
  const context = { v4Interactions: registry, sessions: new Map(), deps: {}, requestClient: () => new Promise(() => undefined) };
  const broker = createProtocolInteractionBroker(context as never);
  const request = {
    requestId: "acp_url_1",
    sessionId: SESSION,
    turnId: "turn_1",
    traceId: "trace",
    toolCallId: "acp-elicitation-url-1",
    toolName: ACP_ELICITATION_TOOL_NAME,
    input: {
      mcpElicitationUrl: {
        serverName: "Claude Code",
        message: "Please authorize access.",
        source: "agent",
        url: "https://example.com/connect",
      },
    },
    mode: "build",
    ruleId: "external-agent-elicitation",
    reason: "Claude Code asks you to open a link.",
    riskLevel: "low",
    suggestedPermissionUpdates: [],
    optionsPolicy: "no-always-allow",
    requestedAt: new Date(),
  };
  const accepted = broker.requestPermission(request as never);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(registry.resolve("acp_url_1", { action: "accept" }), true);
  const result = await accepted;
  assert.equal(result.decision, "modify");
  assert.deepEqual(result.modifiedInput, { action: "accept" });
});

test("admission refuses an invalid agent-form answer and keeps the live question answerable", async () => {
  const registry = new V4InteractionRegistry();
  const context = { v4Interactions: registry, sessions: new Map(), deps: {}, requestClient: () => new Promise(() => undefined) };
  const broker = createProtocolInteractionBroker(context as never);
  const result = broker.requestPermission({
    requestId: "acp_invalid_1", sessionId: SESSION, turnId: "turn_1", traceId: "trace", toolCallId: "acp-elicitation-1",
    toolName: ACP_ELICITATION_TOOL_NAME, input: formInput(), mode: "build", ruleId: "external-agent-elicitation",
    reason: "Claude Code asks you a question.", riskLevel: "low", suggestedPermissionUpdates: [], optionsPolicy: "no-always-allow", requestedAt: new Date(),
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(registry.resolve("acp_invalid_1", { action: "accept", content: { strategy: "invented" } }), false);
  assert.equal(registry.resolve("acp_invalid_1", { action: "accept", content: {} }), false, "a required answer is missing");
  assert.equal(registry.has("acp_invalid_1"), true);
  assert.equal(registry.resolve("acp_invalid_1", { action: "accept", content: { strategy: "conservative" } }), true);
  assert.deepEqual((await result).modifiedInput, { action: "accept", content: { strategy: "conservative" } });
});
