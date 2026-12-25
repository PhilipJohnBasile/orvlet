// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/pendingUserInputCleanup.test.ts
// The Host records an agent's `interaction/requestUserInput` / `interaction/requestPermission`
// reverse requests only to avoid re-announcing them to the UI. The agent answers them through the
// v4 `resolveInteraction` command and abandons the reverse request without telling the Host, so the
// entries were never removed and the `agent.pendingUserInputs` memory metric counted every request
// ever asked. The Host now forgets an entry when it forwards the answer, when the session's turn ends
// or is stopped, and when the session closes; other sessions keep theirs.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletProtocolMessage } from "@orvlet/shared";
import { collectServiceMemoryDiagnostics } from "../src/memoryDiagnostics.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import { forgetPendingInteractionRequests } from "../src/orvlet-agent/pendingInteractionRequests.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";

const workspacePath = "/private/pending-inputs";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const pendingUserInputs = () => collectServiceMemoryDiagnostics()["agent.pendingUserInputs"];
const pendingPermissions = () => collectServiceMemoryDiagnostics()["agent.pendingPermissions"];

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") {
        queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
      }
      if ("method" in message && "id" in message && message.method === "v4/command") {
        const commandId = (message.params as { commandId?: string }).commandId ?? "command";
        queueMicrotask(() => incoming.fire({ id: message.id, result: { commandId, status: "accepted", revisionAtDecision: 1 } }));
      }
    },
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return { client: new OrvletProtocolClient(transport), incoming, sent };
}

const ask = (c: ReturnType<typeof memoryClient>, wireId: string, requestId: string, sessionId = "sess_1") =>
  c.incoming.fire({
    id: wireId,
    method: "interaction/requestUserInput",
    params: { requestId, sessionId, questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", value: "A" }] }] },
  });
const askPermission = (c: ReturnType<typeof memoryClient>, wireId: string, requestId: string, sessionId = "sess_1") =>
  c.incoming.fire({
    id: wireId,
    method: "interaction/requestPermission",
    params: {
      requestId,
      sessionId,
      toolCallId: `tool-${requestId}`,
      toolName: "Bash",
      reason: "Run a command",
      riskLevel: "low",
      input: { command: "ls" },
      options: [{ optionId: "allowOnce", kind: "allow_once", name: "Allow", response: { decision: "allow" } }],
    },
  });
let eventSeq = 0;
const sessionEvent = (c: ReturnType<typeof memoryClient>, type: string, sessionId: string, payload?: Record<string, unknown>) =>
  c.incoming.fire({
    method: "session/event",
    params: { eventId: `event-${++eventSeq}`, sessionId, seq: 0, timestamp: Date.now(), type, ...(payload ? { payload } : {}) },
  });

test("forgetting one request or a whole session leaves other sessions' requests", () => {
  const map = new Map<string, unknown>([
    ["ws\u0000s1\u0000r1", 1],
    ["ws\u0000s1\u0000r2", 1],
    ["ws\u0000s10\u0000r1", 1],
  ]);
  forgetPendingInteractionRequests([map], "ws\u0000s1", "r1");
  assert.deepEqual([...map.keys()], ["ws\u0000s1\u0000r2", "ws\u0000s10\u0000r1"]);
  forgetPendingInteractionRequests([map], "ws\u0000s1");
  assert.deepEqual([...map.keys()], ["ws\u0000s10\u0000r1"], "a session id that only shares a prefix is kept");
});

test("the Host forgets a user input request when it is answered or its turn ends", async () => {
  const c = memoryClient();
  const getExisting = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => c.client);
  const getClient = mock.method(OrvletAgentProcessManager.prototype, "getClient", async () => c.client);
  const service = createOrvletAgentService({
    modelSelectionReadinessSource: {
      getView: async () =>
        ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
    },
  });
  try {
    await service.listSessions({ workspacePath, runtimePolicy: "existing-only" });
    ask(c, "wire-1", "req-1");
    ask(c, "wire-2", "req-2");
    ask(c, "wire-3", "req-3", "sess_2");
    ask(c, "wire-1b", "req-1"); // a re-announcement of the same request is not a new entry
    askPermission(c, "wire-p", "perm-1");
    await tick();
    assert.equal(pendingUserInputs(), 3);
    assert.equal(pendingPermissions(), 1);

    // The user answers req-1: the Host forwards resolveInteraction and forgets that request only.
    await service.sendConversationCommandV4({
      workspacePath,
      envelope: {
        commandId: "cmd-resolve",
        sessionId: "sess_1",
        type: "resolveInteraction",
        payload: { interactionId: "req-1", answer: { action: "accept", content: { answer: "A" } } },
      } as never,
    });
    assert.equal(pendingUserInputs(), 2);

    // The legacy resolution event for a permission forgets it.
    sessionEvent(c, "permission.resolved", "sess_1", { requestId: "perm-1", toolCallId: "tool-perm-1" });
    await tick();
    assert.equal(pendingPermissions(), 0);

    // sess_1's turn ends (cancelled, timed out or auto-resolved without a Host answer): its request goes.
    sessionEvent(c, "turn.completed", "sess_1", { response: "", tokenCount: 0, toolCallCount: 0, duration: 0, resultType: "cancelled" });
    await tick();
    assert.equal(pendingUserInputs(), 1, "the other session's request stays");

    // A stop of sess_2 forgets its request.
    await service.sendConversationCommandV4({
      workspacePath,
      envelope: { commandId: "cmd-stop", sessionId: "sess_2", type: "stop", payload: {} } as never,
    });
    assert.equal(pendingUserInputs(), 0);
  } finally {
    getExisting.mock.restore();
    getClient.mock.restore();
    c.client.dispose();
    await service.disposeAllAndWait();
  }
});
