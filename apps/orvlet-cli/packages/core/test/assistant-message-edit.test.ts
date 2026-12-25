// Row 2677 (specs/assistant-message-edit.md): editing the answer and thinking text of a finished
// assistant message persists them, announces the edit and rebuilds the model history.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemorySessionEventStore, SessionEventType } from "@orvlet/contracts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { editAssistantMessage } from "../src/runtime/methods/assistant-message-edit.js";

const trace = {} as never;

async function fixture(t: TestContext, options: { reasoningMetadata?: Record<string, unknown>; secondTextPart?: boolean; error?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row2677-"));
  const db = await SqliteSessionStore.openStartup({ dbPath: join(dir, "session.sqlite") });
  await db.createSession({ id: "root", projectID: "synthetic", slug: "root", directory: dir, title: "Edit test", version: "test" } as never);
  const eventStore = new InMemorySessionEventStore();
  const runtime = new AgentRuntime("root" as never, { mcp: { enabled: false }, promptProfile: "full", workingDirectory: dir } as never, {
    eventStore,
    sessionStore: db,
    modelFactory: () => {
      throw new Error("No model in this fixture");
    },
  }) as unknown as AgentRuntimeInternal;
  t.after(() => {
    (runtime as unknown as AgentRuntime).beginShutdown();
    db.close();
  });
  const base = { sessionID: "root", agent: "test", mode: "test", path: { cwd: dir, root: dir }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } };
  await db.saveMessage({ ...base, id: "u1", role: "user", time: { created: 100 } } as never);
  await db.savePart({ id: "p-u1", sessionID: "root", messageID: "u1", type: "text", text: "Question one" } as never);
  await db.saveMessage({ ...base, id: "a1", role: "assistant", parentID: "u1", time: { created: 101, completed: 102 }, ...(options.error ? { error: { name: "Boom" } } : {}) } as never);
  await db.savePart({ id: "p-r1", sessionID: "root", messageID: "a1", type: "reasoning", text: "Original thinking", time: { start: 101, end: 102 }, ...(options.reasoningMetadata ? { metadata: options.reasoningMetadata } : {}) } as never);
  await db.savePart({ id: "p-t1", sessionID: "root", messageID: "a1", type: "text", text: "Original answer" } as never);
  if (options.secondTextPart) await db.savePart({ id: "p-t2", sessionID: "root", messageID: "a1", type: "text", text: "Second block" } as never);
  const edit = (input: { text?: string; reasoning?: string; messageId?: string }) =>
    editAssistantMessage.call(runtime, { messageId: (input.messageId ?? "a1") as never, ...(input.text !== undefined ? { text: input.text } : {}), ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}), traceContext: trace });
  const parts = async () => (await db.messages({ sessionID: "root" as never })).find((m) => m.info.id === "a1")!.parts;
  const historyText = () => JSON.stringify(runtime.messageHistory.toRuntimeEntries());
  return { db, runtime, eventStore, edit, parts, historyText };
}

test("editing answer and thinking persists both, announces the edit and rebuilds the history", async (t) => {
  const f = await fixture(t, { reasoningMetadata: { signature: "sig-1" } });
  const result = await f.edit({ text: "Edited answer", reasoning: "Edited thinking" });
  assert.deepEqual(result, { ok: true, changed: true });
  const parts = await f.parts();
  assert.equal((parts.find((p) => p.type === "text") as { text: string }).text, "Edited answer");
  const reasoning = parts.find((p) => p.type === "reasoning") as { text: string; metadata?: unknown };
  assert.equal(reasoning.text, "Edited thinking");
  assert.equal(reasoning.metadata, undefined, "a provider signature binds the old thinking text");
  const events = (await f.eventStore.getEvents("root" as never)).filter((e) => e.type === SessionEventType.AssistantMessageEdited);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.payload, { entityId: "a1", text: "Edited answer", reasoning: "Edited thinking" });
  const history = f.historyText();
  assert.match(history, /Edited answer/);
  assert.match(history, /Edited thinking/);
  assert.doesNotMatch(history, /Original answer|Original thinking/);
});

test("editing only the thinking leaves the answer and sends only that field", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.edit({ reasoning: "Only thinking" }), { ok: true, changed: true });
  const parts = await f.parts();
  assert.equal((parts.find((p) => p.type === "text") as { text: string }).text, "Original answer");
  const event = (await f.eventStore.getEvents("root" as never)).find((e) => e.type === SessionEventType.AssistantMessageEdited)!;
  assert.deepEqual(event.payload, { entityId: "a1", reasoning: "Only thinking" });
  assert.match(f.historyText(), /Only thinking/);
});

test("an unchanged edit writes nothing", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.edit({ text: "Original answer", reasoning: "Original thinking" }), { ok: true, changed: false });
  assert.equal((await f.eventStore.getEvents("root" as never)).filter((e) => e.type === SessionEventType.AssistantMessageEdited).length, 0);
});

test("rejections leave the transcript untouched", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.edit({ text: "   " }), { ok: false, reasonCode: "guard.assistantEditEmpty" });
  assert.deepEqual(await f.edit({ messageId: "u1", text: "x" }), { ok: false, reasonCode: "guard.assistantEditTargetMissing" });
  assert.deepEqual(await f.edit({ messageId: "nope", text: "x" }), { ok: false, reasonCode: "guard.assistantEditTargetMissing" });
  assert.deepEqual(await f.edit({}), { ok: false, reasonCode: "guard.assistantEditNothingToEdit" });
  f.runtime.activeTurn = {} as never;
  assert.deepEqual(await f.edit({ text: "x" }), { ok: false, reasonCode: "guard.assistantEditTurnActive" });
  f.runtime.activeTurn = undefined;
  assert.equal((await f.parts()).filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(), "Original answer");
});

test("a message with two answer blocks or an error is not editable", async (t) => {
  const two = await fixture(t, { secondTextPart: true });
  assert.deepEqual(await two.edit({ text: "x" }), { ok: false, reasonCode: "guard.assistantEditUnsupportedShape" });
  const errored = await fixture(t, { error: true });
  assert.deepEqual(await errored.edit({ text: "x" }), { ok: false, reasonCode: "guard.assistantEditTargetMissing" });
});

test("a failed event append puts the previous parts back", async (t) => {
  const f = await fixture(t, { reasoningMetadata: { signature: "sig-1" } });
  (f.runtime as unknown as { appendEvent: () => Promise<never> }).appendEvent = async () => {
    throw new Error("append failed");
  };
  await assert.rejects(f.edit({ text: "Edited answer", reasoning: "Edited thinking" }), /append failed/);
  const parts = await f.parts();
  assert.equal((parts.find((p) => p.type === "text") as { text: string }).text, "Original answer");
  const reasoning = parts.find((p) => p.type === "reasoning") as { text: string; metadata?: Record<string, unknown> };
  assert.equal(reasoning.text, "Original thinking");
  assert.equal(reasoning.metadata?.signature, "sig-1");
});
