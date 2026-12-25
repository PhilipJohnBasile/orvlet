// Disposable SQLite + production timeline/projection. No application or provider startup.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEventType, type MessageInfo, type SessionEvent, type MessagePart } from "@orvlet/contracts";
import { parseExternalAgentChildRecord } from "@orvlet/shared/external-agent-children";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { ExternalAgentTimeline } from "../../core/src/runtime/methods/external-agent-timeline.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { AcpAgentConnection } from "../../adapters/src/external-agent/acp-connection.ts";
import { fileURLToPath } from "node:url";

for (const interrupted of [false, true]) test(`wire -> timeline -> SQLite reopen -> hydration (interrupted=${interrupted})`, { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "row3103-sqlite-"));
  const dbPath = join(dir, "sessions.db");
  let store = await SqliteSessionStore.openStartup({ dbPath });
  let connection: AcpAgentConnection | undefined;
  try {
    const sessionId = "sess_children" as never;
    await store.createSession({ id: sessionId, projectID: "project" as never, slug: "children", directory: dir, title: "Synthetic", version: "test" });
    await store.saveMessage({ id: "user-1", sessionID: sessionId, role: "user", time: { created: 1 } } as MessageInfo);
    await store.savePart({ id: "up1", sessionID: sessionId, messageID: "user-1", type: "text", text: "Synthetic delegation" } as MessagePart);
    const live = new ProductProjection(sessionId, "live");
    let sequence = 0;
    const event = (type: SessionEventType, payload: unknown) => ({ id: `e${++sequence}`, sessionId, turnId: "turn1", type, payload, timestamp: new Date(), traceId: "trace", sequenceNumber: sequence }) as SessionEvent;
    live.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "Synthetic delegation", messageId: "user-1" }));
    const runtime = {
      sessionId, createEvent: event,
      appendEvent: async (e: SessionEvent) => { live.applyEvent(e); },
      persistPart: (part: MessagePart) => store.savePart(part),
      persistAssistantMessage: (id: string, parentID: string, created: number) => store.saveMessage({
        id, parentID, sessionID: sessionId, role: "assistant", time: { created }, mode: "build", agent: "orvlet", path: { cwd: dir, root: dir }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      } as MessageInfo),
    };
    const timeline = new ExternalAgentTimeline(runtime as never, { turnId: "turn1" as never, userMessageId: "user-1" as never, traceContext: { traceId: "trace", spanId: "span" } as never, ai: { runner: "external", id: "fixture", title: "Fixture", location: "agent", integration: "acp" }, agentTitle: "Fixture", events: [] });
    connection = await AcpAgentConnection.start({ agentId: "fixture", title: "Fixture", command: process.execPath, args: [fileURLToPath(new URL("../../adapters/test/fixtures/fake-subagent-acp.mjs", import.meta.url))], cwd: dir, env: { HOME: dir }, installHint: "Synthetic only", clientVersion: "test" });
    const nativeSession = await connection.newSession(dir);
    await connection.prompt({ sessionId: nativeSession, prompt: [{ type: "text", text: interrupted ? "delegate-edge-cases" : "delegate-complete" }], signal: new AbortController().signal, handlers: { onUpdate: (u) => timeline.onUpdate(u), onNotice() {}, requestPermission: async () => "reject" } });
    await timeline.drain();
    if (!interrupted) await timeline.finish("success");
    const expected = live.getSnapshot().rows.window.filter((r) => r.kind === "toolCall" && r.toolName === "Subagent");
    assert.ok(expected.length >= 3);
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    const cold = new ProductProjection(sessionId, "cold");
    for (const e of synthesizeEventsFromMessages(await store.messages({ sessionID: sessionId }), { sessionId })) cold.applyEvent(e);
    const children = cold.getSnapshot().rows.window.filter((r) => r.kind === "toolCall" && r.toolName === "Subagent");
    assert.equal(children.length, expected.length);
    assert.equal(cold.getSnapshot().rows.window.some((r) => r.kind === "subagent"), false);
    assert.equal((await store.listSessions()).length, 1, "native children never become routable sessions");
    const records = children.map((r) => parseExternalAgentChildRecord(r.input, r.output?.text, r.status));
    assert.ok(records.every(Boolean));
    if (interrupted) {
      assert.equal(records.find((r) => r?.rawChildId === "child_unfinished")?.status, "incomplete");
      assert.equal(records.find((r) => r?.rawChildId === "child_stale_fenced")?.result, "Verified v1.");
    } else {
      assert.equal(records.find((r) => r?.rawChildId === "sub_native")?.nativeSessionId, "native-sess-42");
      assert.equal(records.find((r) => r?.rawChildId === "batch_child_b")?.result, "Headings match policy.");
    }
  } finally { await connection?.close(); store.close(); await rm(dir, { recursive: true, force: true }); }
});
