// Temp SQLite close/reopen verifies the actual durable path, independently of a live projection.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { persistExternalAgentElicitation } from "../../core/src/runtime/methods/external-agent-elicitation-persistence.ts";
import { loadPersistedConversationMaterialization, mergeColdConversationEvents } from "../src/orvlet-protocol-v4/cold-event-merge.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";

const SESSION = "sess_acp_disk";

test("an unanswered ACP form survives SQLite close/reopen; stale IDs refuse an answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-acp-pending-"));
  const dbPath = join(dir, "session.sqlite");
  let store = await SqliteSessionStore.openStartup({ dbPath });
  const context = { turnId: "turn_disk", userMessageId: "msg_disk", agentTitle: "Fake Agent" };
  const input = { requestId: "acp_disk_request", toolCallId: "acp_disk_tool", created: Date.now(), input: { mcpElicitation: { source: "agent", serverName: "Fake Agent", message: "Choose a strategy", fields: [{ name: "strategy", title: "Strategy", kind: "text", required: true }] } } };
  try {
    await store.createSession({ id: SESSION, projectID: "project", slug: "acp", directory: dir, title: "ACP pending", version: "test" } as never);
    await store.saveMessage({ id: "msg_disk", sessionID: SESSION, role: "user", anchor: { turnId: "turn_disk" }, time: { created: Date.now() } } as never);
    await store.savePart({ id: "part_disk", sessionID: SESSION, messageID: "msg_disk", type: "text", text: "Ask me", time: { start: Date.now(), end: Date.now() } } as never);
    await persistExternalAgentElicitation({ sessionId: SESSION, sessionStore: store } as never, context as never, { ...input, pending: true });
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    const source = await loadPersistedConversationMaterialization({ sessionId: SESSION, memoryEvents: [], store });
    const merged = mergeColdConversationEvents({ ...source, sessionId: SESSION });
    const projection = new ProductProjection(SESSION, "restarted");
    for (const event of merged.events) projection.applyEvent(event);
    const pending = projection.getSnapshot().pendingInteractions;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.interactionId, "acp_disk_request");
    const registry = new V4InteractionRegistry();
    assert.equal(registry.resolve("acp_disk_request", { action: "accept", content: { strategy: "stale" } }), false);
    await persistExternalAgentElicitation({ sessionId: SESSION, sessionStore: store } as never, context as never, { ...input, pending: false });
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    const settled = await loadPersistedConversationMaterialization({ sessionId: SESSION, memoryEvents: [], store });
    assert.equal(settled.memoryEvents.length, 0);
    assert.doesNotMatch(JSON.stringify(await store.sessionEntries({ sessionID: SESSION as never })), /stale/u);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Stable provider identities, not matching prose, determine whether a retained question is superseded.
test("SQLite reissue correlation refuses other tools, sessions, agents, generations and ambiguous history", async () => {
  const { supersedeExternalAgentElicitation } = await import("../../core/src/runtime/methods/external-agent-elicitation-persistence.ts");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-acp-correlation-"));
  const store = await SqliteSessionStore.openStartup({ dbPath: join(dir, "sessions.db") });
  const runtime = { sessionId: SESSION, sessionStore: store, externalAgent: { agentId: "peer" } };
  const context = { turnId: "turn_old", userMessageId: "msg_old", agentTitle: "Peer" };
  const form = { mode: "form", elicitationId: "native", message: "Identical question text", requestedSchema: { type: "object", properties: {} }, correlation: { connectionId: "old-process", rpcId: 10, sessionId: "native", toolCallId: "tool-exact" } };
  const pendingInput = { mcpElicitation: { source: "agent", serverName: "Peer", message: "Identical question text", fields: [] } };
  const save = (id: string, request: unknown = form) => persistExternalAgentElicitation(runtime as never, context as never, { requestId: id, toolCallId: id, input: pendingInput, created: Date.now(), pending: true, request: request as never });
  try {
    await store.createSession({ id: SESSION, projectID: "project", slug: "acp", directory: dir, title: "ACP", version: "test" } as never);
    await store.saveMessage({ id: context.userMessageId, sessionID: SESSION, role: "user", anchor: { turnId: context.turnId }, time: { created: Date.now() } } as never);
    await save("old");
    const reissue = { ...form, message: "Different wording", correlation: { ...form.correlation, connectionId: "replacement-process", rpcId: "new-rpc" } };
    for (const correlation of [
      { ...reissue.correlation, sessionId: "different-session" },
      { ...reissue.correlation, toolCallId: "different-tool" },
      { ...reissue.correlation, connectionId: "old-process" },
      { ...reissue.correlation, toolCallId: undefined },
    ]) assert.deepEqual(await supersedeExternalAgentElicitation(runtime as never, { ...reissue, correlation } as never), []);
    assert.deepEqual(await supersedeExternalAgentElicitation({ ...runtime, externalAgent: { agentId: "other-agent" } } as never, reissue as never), []);
    await save("ambiguous");
    assert.deepEqual(await supersedeExternalAgentElicitation(runtime as never, reissue as never), []);
    await persistExternalAgentElicitation(runtime as never, context as never, { requestId: "ambiguous", toolCallId: "ambiguous", input: pendingInput, created: Date.now(), pending: false, request: form as never });
    assert.deepEqual(await supersedeExternalAgentElicitation(runtime as never, reissue as never), ["old"], "same native session/tool ID matches even when wording and RPC ID change");
    assert.deepEqual(await supersedeExternalAgentElicitation(runtime as never, reissue as never), [], "supersession is idempotent");
    await save("bad-anchor");
    // The session entry exists, but a question from a missing branch anchor is not live history.
    const bad = (await store.sessionEntries({ sessionID: SESSION as never })).find((entry) => entry.id === "bad-anchor")!;
    await store.saveSessionEntry({ ...bad, data: { ...(bad.data as object), anchorMessageId: "missing" } });
    assert.deepEqual(await supersedeExternalAgentElicitation(runtime as never, reissue as never), []);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
